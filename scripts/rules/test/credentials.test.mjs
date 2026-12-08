// Council round 7, R7-CC-1: one definition of a credential's name (redact.mjs isCredential), shared by redaction,
// the rule gate's refusal to start, `factory rules credentials` and the ticket worker's split of its environment. The
// reviewer's reproducer: the Azure Boards tracker's AZURE_DEVOPS_PAT passed the gate's own pattern, so the gate started
// holding it and `rules credentials` left it in place. A `${NAME}` the config's host or tracker names is one too.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { configSecretNames, isCredential, redactText, registerConfigSecrets } from '../../pipeline/lib/redact.mjs';
import { credentialsOf, withoutCredentials } from '../../pipeline/lib/isolation.mjs';
import { tempRepo } from './fixtures/repo.mjs';

const RULES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../rules.mjs');
// The CLI with no environment but `vars` and what node needs to start.
const cli = (dir, args, vars) => spawnSync(process.execPath, [RULES, ...args], { cwd: dir, env: { PATH: process.env.PATH, HOME: process.env.HOME, FACTORY_TEST_STANDINS: process.env.FACTORY_TEST_STANDINS ?? '', ...vars }, encoding: 'utf8' });

test('R7-CC-1: the tracker tokens redaction knows are credentials for the gate too (AZURE_DEVOPS_PAT, GITHUB_PAT, SYSTEM_ACCESSTOKEN)', () => {
  for (const name of ['AZURE_DEVOPS_PAT', 'AZURE_DEVOPS_EXT_PAT', 'GITHUB_PAT', 'SYSTEM_ACCESSTOKEN', 'GH_TOKEN', 'ACME_SIGNING_KEY', 'NPM_AUTH_TOKEN', 'SSH_AUTH_SOCK', 'DB_PASSWORD', 'CLIENT_SECRET']) assert.equal(isCredential(name), true, name);
  for (const name of ['PATH', 'HOME', 'PATTERN', 'KEYBOARD', 'LANG', 'TMPDIR']) assert.equal(isCredential(name), false, name);
  const env = { AZURE_DEVOPS_PAT: 's3cr3t-value-1', PATH: '/bin' };
  assert.deepEqual(withoutCredentials(env), { PATH: '/bin' }, 'the ticket worker starts without it');
  assert.deepEqual(credentialsOf(env), { AZURE_DEVOPS_PAT: 's3cr3t-value-1' }, 'and hands it to its agent runs only');
  assert.deepEqual(redactText('token s3cr3t-value-1 here', { env }), { text: 'token [redacted:env] here', hits: ['env:AZURE_DEVOPS_PAT'] }, 'redaction reads the same name');
});

// The owner's ruling (round 7): *_PAT, *_PASSWORD, *_SECRET, and any value that is a URL with a password in its
// userinfo (DATABASE_URL style), whatever the variable's name.
test('R7-CC-1: *_PAT, *_PASSWORD, *_SECRET and a URL with a password in it are credentials; a URL without one is not', () => {
  for (const name of ['JIRA_PAT', 'SHOP_PASSWORD', 'SHOP_SECRET']) assert.equal(isCredential(name, 'x'), true, name);
  for (const [name, value] of [['DATABASE_URL', 'postgres://shop:pw-1@db/shop'], ['CACHE', 'redis://:pw-2@cache:6379/0'], ['BROKER', 'amqps://u:p@mq']]) assert.equal(isCredential(name, value), true, `${name}=${value}`);
  for (const [name, value] of [['HOMEPAGE', 'https://example.com/a:b@c'], ['REPO', 'git+ssh://git@github.com/x/y.git'], ['DATABASE_URL', 'postgres://shop@db/shop'], ['NOTE', 'user:pw@host']]) assert.equal(isCredential(name, value), false, `${name}=${value}`);
  const env = { DATABASE_URL: 'postgres://shop:pw-1@db/shop', HOMEPAGE: 'https://example.com' };
  assert.deepEqual(withoutCredentials(env), { HOMEPAGE: 'https://example.com' });
  assert.deepEqual(redactText('dsn postgres://shop:pw-1@db/shop', { env }).hits, ['env:DATABASE_URL']);
});

test('R7-CC-1: every ${NAME} the config\'s host or tracker names is a credential (a name no pattern knows)', () => {
  const config = { tracker: { type: 'jira', token: '${SHOP_JIRA_LOGIN}', url: 'https://jira.example' }, host: { type: 'gitlab', auth: { value: '${SHOP_GL}' } }, project: { name: '${SHOP_TITLE}' } };
  assert.deepEqual(configSecretNames(config).sort(), ['SHOP_GL', 'SHOP_JIRA_LOGIN']);
  assert.equal(isCredential('SHOP_JIRA_LOGIN'), false, 'before the config is loaded, the name is no credential by its spelling');
  registerConfigSecrets(config);
  assert.equal(isCredential('SHOP_JIRA_LOGIN'), true);
  assert.equal(isCredential('SHOP_GL'), true);
  assert.equal(isCredential('SHOP_TITLE'), false, 'only the host and tracker sections name secrets');
});

test('R7-CC-1: the gate refuses to start holding AZURE_DEVOPS_PAT or a token the tracker names, and `rules credentials` removes both', (t) => {
  const r = tempRepo(t, { tracker: { type: 'jira', url: 'https://jira.example', token: '${SHOP_JIRA_LOGIN}' } });
  r.commit('init');
  for (const [name, value] of [['AZURE_DEVOPS_PAT', 's3cr3t'], ['SHOP_JIRA_LOGIN', 'j1ra-s3cr3t'], ['DATABASE_URL', 'postgres://shop:pw-1@db/shop']]) {
    const gate = cli(r.dir, ['gate'], { [name]: value });
    assert.equal(gate.status, 2, `${name}: ${gate.stdout}${gate.stderr}`);
    assert.match(gate.stderr, new RegExp(`the gate runs no step while a process holds a credential \\(${name} in its environment\\)`));
    assert.match(cli(r.dir, ['credentials'], { [name]: value, GH_TOKEN: 'x' }).stdout, new RegExp(`-u ${name}\\b`));
  }
  // The control: without them the gate starts (and finds the rules off).
  const clean = cli(r.dir, ['gate'], {});
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.match(clean.stdout, /rules\.enabled is false/);
});

// The eShop dogfood of v0.2.103: an agent's shell passes git configuration in its environment (GIT_CONFIG_COUNT and
// pairs). GIT_CONFIG_KEY_<n> reads like a credential, and dropping the keys alone left the count, so every git command of
// the gate failed ("missing config key") and the pre-PR CI parity run's rule gate with it. The whole set goes.
test('`rules credentials` drops git\'s environment configuration as one set, so git still runs without it', (t) => {
  const r = tempRepo(t);
  r.commit('init');
  const vars = { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false', GIT_CONFIG_KEY_1: 'http.extraheader', GIT_CONFIG_VALUE_1: 'AUTHORIZATION: basic czNjcjN0' };
  const dropped = cli(r.dir, ['credentials'], vars).stdout.trim().split(/\s+/).filter((w) => w !== '-u').sort();
  assert.deepEqual(dropped, Object.keys(vars).sort());
  assert.deepEqual(withoutCredentials({ ...vars, PATH: '/bin' }), { PATH: '/bin' });
  const outside = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_CONFIG')));
  const env = Object.fromEntries(Object.entries({ ...outside, ...vars }).filter(([k]) => !dropped.includes(k)));
  const git = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: r.dir, env, encoding: 'utf8' });
  assert.equal(git.status, 0, git.stderr);
});

// FU-R8-2 (council round 8): in CI the checkout's config is the change's. A change that drops the tracker's `${NAME}`
// from its own config still leaves that name a credential: `rules credentials` and the gate read the base branch's too.
test('FU-R8-2: a secret the base branch\'s config names stays a credential when the change\'s config drops it', (t) => {
  const r = tempRepo(t, { tracker: { type: 'jira', url: 'https://jira.example', token: '${SHOP_JIRA_LOGIN}' } });
  r.commit('init');
  r.sh('checkout', '-q', '-b', 'change');
  r.write('.factory/config.json', JSON.stringify({ ...JSON.parse(r.read('.factory/config.json')), tracker: { type: 'jira', url: 'https://jira.example', token: '${OTHER_NAME}' } }));
  r.commit('the change names another variable');
  const vars = { SHOP_JIRA_LOGIN: 'j1ra-s3cr3t' };
  assert.match(cli(r.dir, ['credentials', '--base', 'main'], vars).stdout, /-u SHOP_JIRA_LOGIN\b/);
  const gate = cli(r.dir, ['gate', '--base', 'main'], vars);
  assert.equal(gate.status, 2, gate.stdout + gate.stderr);
  assert.match(gate.stderr, /holds a credential \(SHOP_JIRA_LOGIN in its environment\)/);
  // The control: a variable neither config names is left in place.
  assert.doesNotMatch(cli(r.dir, ['credentials', '--base', 'main'], { ...vars, SHOP_TITLE: 'x' }).stdout, /SHOP_TITLE/);
});

// The tests seat's m6 (round 7): the ticket worker started with the pipeline's environment (credentials kept) was caught
// only on macOS. The worker refuses to start holding one, like the gate, on any system.
test('R7-CC-1: the ticket worker refuses to start while its environment holds a credential', (t) => {
  const r = tempRepo(t);
  r.commit('init');
  const held = cli(r.dir, ['ticket-worker', '--story', 'X-1', '--base', 'main'], { AZURE_DEVOPS_PAT: 's3cr3t' });
  assert.equal(held.status, 2, held.stdout + held.stderr);
  assert.match(held.stderr, /the gate runs no step while a process holds a credential \(AZURE_DEVOPS_PAT in its environment\): the pipeline starts the worker without them/);
});
