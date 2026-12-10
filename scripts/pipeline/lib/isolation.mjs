// The environment of a child process that runs code the harness does not trust with the developer's credentials: an
// agent, or a command on a repository's code. A credential is what redact.mjs isCredential says it is (the one
// definition); on top go the config's secret sources, `isolation.stripEnv`, and the ssh and git ways to a credential.
import { agentEnv } from './pool.mjs';
import { configSecretNames, credentialNames } from './redact.mjs';
import { READ_ALLOW_ENV, WORKSPACE_ENV } from './workspace.mjs';

// No process may hold a credential in its environment where untrusted code runs (on macOS a step reads the environment
// any process of the user started with). `env` without its credentials, and them alone.
const split = (env, keep) => {
  const held = new Set(credentialNames(env));
  return Object.fromEntries(Object.entries(env).filter(([k]) => held.has(k) === keep));
};
export const withoutCredentials = (env) => split(env, false);
export const credentialsOf = (env) => split(env, true);

// The variables each agent CLI logs in with: the one an agent run of that CLI keeps (`keep`).
export const CLI_LOGIN_ENV = {
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
  codex: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
  copilot: ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'],
};

// Ways to a credential that carry no secret in their name: an ssh agent and the askpass programs.
const CREDENTIAL_PATHS = ['SSH_AUTH_SOCK', 'GIT_ASKPASS', 'SSH_ASKPASS'];
// What the harness alone tells an agent (agents.mjs agentChildEnv): which workspace it works in and what it may read
// outside its checkout. Dropped last, so neither the parent's environment nor a setting can bring them back.
const HARNESS_ONLY = [WORKSPACE_ENV, READ_ALLOW_ENV];

// `base` as the isolated child gets it. git's credential helpers and its `core.askPass` program are cleared with two more
// (empty) pairs of git's environment configuration (appended after the strip, so a stripped set starts again at 0), and git may not ask
// for a username on a terminal: a `git fetch` fails at once instead of waiting for nobody.
export function isolatedEnv(config, base = process.env, { keep = [] } = {}) {
  const isolation = config?.isolation ?? {};
  const drop = new Set([...configSecretNames(config), ...(isolation.stripEnv ?? []), ...CREDENTIAL_PATHS]);
  const env = Object.fromEntries(Object.entries(withoutCredentials(base)).filter(([k]) => !drop.has(k)));
  for (const name of [...(isolation.keepEnv ?? []), ...keep]) if (base[name] !== undefined) env[name] = base[name];
  Object.assign(env, agentEnv(isolation.env, base));
  for (const name of HARNESS_ONLY) delete env[name];
  if (isolation.keepGitCredentials) return env;
  const n = Number(env.GIT_CONFIG_COUNT) || 0;
  return { ...env, GIT_CONFIG_COUNT: String(n + 2), [`GIT_CONFIG_KEY_${n}`]: 'credential.helper', [`GIT_CONFIG_VALUE_${n}`]: '', [`GIT_CONFIG_KEY_${n + 1}`]: 'core.askPass', [`GIT_CONFIG_VALUE_${n + 1}`]: '', GIT_TERMINAL_PROMPT: '0' };
}

// The environment of a harness command on a repository's code, with the command's own variables on top.
export const repoEnv = (config, extra = {}) => ({ ...isolatedEnv(config), ...extra });
