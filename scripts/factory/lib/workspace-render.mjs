// Workspace mode's render of one member (overlay mode): the factory's files go into the member's checkout untracked
// and excluded from git (`<git common dir>/info/exclude`), so its status, tracked files, HEAD, branch, index and stash
// never change. A path the member tracks is never written, removed or stripped: it is reported. What the member's team
// must review (the e2e fixtures, its own git hooks) is reported, never written.
//
// The settings, the agent addenda and the lessons come from the workspace (factory-workspace.json, then
// members/<name>/ of the workspace, then factory-workspace.local.json), so a member's first render already uses them.
// The pointer (.factory/workspace) counts only while the manifest names it (workspace.mjs memberPointer): render
// writes the manifest first and the pointer after it, and puts the manifest back when the pointer cannot be written.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { memberOverlay, memberRecordProblems } from '../../pipeline/lib/config.mjs';
import { ConfigError } from '../../pipeline/lib/config-error.mjs';
import { git, isUnder, linkOn, trackedOf } from '../../pipeline/lib/git.mjs';
import { baseRefOf, setting } from '../../pipeline/lib/settings.mjs';
import { takeBackRecords } from '../../pipeline/lib/overlay.mjs';
import { realPath } from '../../pipeline/lib/util.mjs';
import { INTERACTIVE_SETTINGS, LOCAL_FILE, POINTER_FILE, WORKSPACE_FILE, readWorkspace } from '../../pipeline/lib/workspace.mjs';
import { vendorSources } from './vendor.mjs';
import { FEATURE_DEFAULTS, MANIFEST, PIN, TOOLS, applyBlock, check, currentHash, expectedHash, extractBlock, instructionsText, outputs, readManifest, render, stripBlock, uninstall } from './render.mjs';

const FACTORY_DIR = '.factory';
const GIT_HOOKS_DIR = '.factory/githooks';
const [SETTINGS, LOCAL_SETTINGS] = INTERACTIVE_SETTINGS;
// Each other agent tool's instruction file (Claude Code reads .claude/rules/ instead).
const INSTRUCTION_FILES = { codex: 'AGENTS.md', copilot: 'AGENTS.md', gemini: 'GEMINI.md' };
const TRACKED = 'tracked by the member';
const EXCLUDE = 'info/exclude';

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const fileOutput = (p, content, extra = {}) => ({ path: p, kind: 'file', content, ...extra });

function memberOf(ws, name) {
  const member = ws.members.find((m) => m.name === name);
  if (!member) throw new ConfigError(`${path.join(ws.root, WORKSPACE_FILE)} lists no member "${name}"`);
  return member;
}

// The member's checkout: its folder, which must be the top of a git repository.
function checkoutOf(member) {
  const where = `members/${member.name}`;
  const hint = `clone ${member.repo} there, or set the member's folder in ${LOCAL_FILE} (members.${member.name}.folder)`;
  if (!fs.existsSync(member.folder)) throw new ConfigError(`${where}: ${member.folder} does not exist; ${hint}`);
  const top = git(member.folder, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0 || realPath(top.stdout.trim()) !== realPath(member.folder)) throw new ConfigError(`${where}: ${member.folder} is not the top of a git repository; ${hint}`);
  return member.folder;
}

const linkWhy = (p, link) => `${p === link ? 'a symbolic link' : `below the symbolic link ${link}`} in the member: render never writes or removes through one`;

// The paths of `paths` render and uninstall leave alone, each with why (undefined: tracked by the member; render.mjs
// says so): at or below a symbolic link, or tracked.
function leftAlone(root, paths, tracked = trackedOf(root, paths).tracked) {
  const out = new Map();
  for (const p of paths) {
    const link = linkOn(root, p);
    if (link) out.set(p, linkWhy(p, link));
    else if (tracked(p)) out.set(p, undefined);
  }
  return out;
}

const commonDir = (root) => git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout.trim();

// Whose git hooks run: `set` when render may point core.hooksPath at the factory's (it is unset and the hooks folder
// holds only git's samples, or it is the factory's already), else `member` and why.
function gitHooksOf(root) {
  const hooksPath = git(root, ['config', 'core.hooksPath']).stdout.trim();
  if (hooksPath === GIT_HOOKS_DIR) return { git: 'set', hooksPath };
  if (hooksPath) return { git: 'member', why: `core.hooksPath is ${hooksPath}` };
  const dir = path.join(commonDir(root), 'hooks');
  const own = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => !f.endsWith('.sample')) : [];
  return own.length ? { git: 'member', why: `its hooks folder holds ${own.join(', ')}` } : { git: 'set', hooksPath: null };
}

// Every file at `rel` under `dir` (`rel` itself when it is a file), as an output at the same relative path; the
// executable bit is kept.
function filesAt(dir, rel = '') {
  const abs = path.join(dir, rel);
  const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (stat?.isFile()) {
    // Text as text; bytes that are not UTF-8 (an image) as a Buffer, written and hashed byte for byte.
    const bytes = fs.readFileSync(abs);
    const text = bytes.toString('utf8');
    const binary = !Buffer.from(text, 'utf8').equals(bytes);
    return [fileOutput(rel, binary ? bytes : text, { ...(binary ? { binary: true } : {}), ...(stat.mode & 0o111 ? { executable: true } : {}) })];
  }
  if (!stat?.isDirectory()) return [];
  return fs.readdirSync(abs).sort((a, b) => a.localeCompare(b)).flatMap((n) => filesAt(dir, rel ? `${rel}/${n}` : n));
}

// The vendored files the member gets (vendor.mjs vendorSources), each with the tree path it comes from.
function vendoredFiles(ws, name) {
  return vendorSources(ws, name).flatMap(({ id, tree, src, dest }) => filesAt(tree, src).map((o) => ({ output: { ...o, path: dest + o.path.slice(src.length) }, from: `vendor/${id}/tree/${o.path}`, id })));
}

// An e2e fixture: render never writes one into a member; its state says what a reviewed pull request should bring.
function seedState(root, o) {
  const current = currentHash(root, o);
  if (current == null) return 'missing';
  if (current === expectedHash(o)) return 'current';
  return o.history.has(current) ? 'older factory version' : "the member's own";
}

// The folders the factory writes at run time outside .factory/ (relative, `/`-separated, no trailing slash).
function runtimeDirs(settings) {
  const dirs = [setting(settings, 'featureVerification.plansDir'), setting(settings, 'teststack.scenariosDir'), setting(settings, 'metricsDir'), setting(settings, 'stateDir'), setting(settings, 'lessonsDir'), setting(settings, 'agentOverlayDir')];
  return [...new Set(dirs.filter((d) => typeof d === 'string').map((d) => d.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')))].filter((d) => d && !path.isAbsolute(d) && !d.startsWith('..') && !isUnder(d, FACTORY_DIR));
}

// graphify's output (render.mjs's .gitignore block, which overlay mode drops): a member never commits it, so all of it
// is excluded, the semantic cache too.
const GRAPHIFY_EXCLUDED = ['/graphify-out/', '*/**/graphify-out/', '*.graphify-bak'];

// A path as an anchored exclude line (gitignore syntax: glob characters escaped).
const excludeLine = (p, dir = false) => `/${p.replace(/[\\*?[]/g, '\\$&')}${dir ? '/' : ''}`;

// The member's pin (factory-workspace.json `factory`, the member's features over it, CI off: the member's own CI is
// the team's) and its merged settings, read with the member's folder of the workspace as its own.
function memberSettings(ws, member) {
  const overlayRoot = path.join(ws.root, 'members', member.name);
  const settings = memberOverlay(ws, member.name);
  const factory = ws.doc.factory ?? {};
  const pin = { version: factory.version, source: factory.source, tools: factory.tools ?? TOOLS, features: { ...FEATURE_DEFAULTS, ...factory.features, ...member.features, ci: false } };
  return { overlayRoot, settings, pin };
}

// Every output overlay mode would write before any is checked against the checkout, by path: render.mjs's without
// blocks and seeds, the instruction files, the member's files of the workspace, the pin, the pointer and, unless
// `vendored` is false, the vendored files. A vendored file at the path of another output is a ConfigError naming both.
function wantedOutputs(ws, name, root, installRoot, { overlayRoot, settings, pin }, { vendored = true } = {}) {
  const generated = outputs(root, installRoot, pin, { settings, overlayRoot }).filter((o) => o.kind !== 'block');
  const byPath = new Map(generated.filter((o) => o.kind !== 'seed').map((o) => [o.path, o]));
  const instructions = instructionsText(installRoot, pin.features);
  if (pin.tools.includes('claude')) byPath.set('.claude/rules/factory.md', fileOutput('.claude/rules/factory.md', `${instructions}\n`));
  const otherInstructions = [...new Set(pin.tools.map((t) => INSTRUCTION_FILES[t]).filter(Boolean))];
  for (const p of otherInstructions) byPath.set(p, fileOutput(p, `# Agent instructions\n\n${instructions}\n`));
  // Where an output that is not one of the factory's own comes from.
  const origin = new Map([[MANIFEST, "the factory's manifest"]]);
  for (const o of filesAt(overlayRoot)) {
    byPath.set(o.path, o);
    origin.set(o.path, `members/${name}/${o.path} of the workspace`);
  }
  byPath.delete(MANIFEST);
  byPath.set(PIN, fileOutput(PIN, json(pin)));
  byPath.set(POINTER_FILE, fileOutput(POINTER_FILE, json({ workspace: ws.root, member: name }), { afterManifest: true }));
  for (const { output, from, id } of vendored ? vendoredFiles(ws, name) : []) {
    const p = output.path;
    if (byPath.has(p) || origin.has(p)) throw new ConfigError(`vendor ${id}: ${from} and ${origin.get(p) ?? `the factory's own ${p}`} both go to ${p} in ${name}; map the vendored one to another path (vendor[].files in ${WORKSPACE_FILE})`);
    byPath.set(p, output);
    origin.set(p, from);
  }
  return { byPath, seeds: generated.filter((o) => o.kind === 'seed') };
}

// Where the interactive settings go: .claude/settings.json, else the local one when the member tracks the first, else
// none (left at the first path, which the tracked check then skips). Moves the output in `byPath`.
function interactiveFile(byPath, tracked) {
  const output = byPath.get(SETTINGS);
  if (!output) return 'none';
  if (!tracked(SETTINGS)) return SETTINGS;
  if (tracked(LOCAL_SETTINGS)) return 'none';
  byPath.delete(SETTINGS);
  byPath.set(LOCAL_SETTINGS, { ...output, path: LOCAL_SETTINGS });
  return LOCAL_SETTINGS;
}

// Everything about the member's render that needs no write: the refusals, the outputs, what is skipped and why.
// `uninstalling`: a checkout that tracks files under .factory/ is not refused (uninstall leaves them alone), and the
// vendored files are left out (uninstall takes back what the manifest lists, so a stale vendor tree never stops it).
function planMember(ws, name, installRoot, { uninstalling = false } = {}) {
  const member = memberOf(ws, name);
  const root = checkoutOf(member);
  const where = `members/${name}`;
  const before = readManifest(root);
  if (fs.existsSync(path.join(root, MANIFEST)) && !before.overlay) throw new ConfigError(`${where}: ${root} holds a render of its own (its ${MANIFEST} has no overlay); run \`factory uninstall\` there first, then render the member again`);
  const own = memberSettings(ws, member);
  // Run records outside .factory/ would show in the member's git status (config.mjs memberRecordDir); uninstall still
  // takes the overlay out.
  const records = uninstalling ? [] : memberRecordProblems(own.settings);
  if (records.length) throw new ConfigError(`${where}: ${records.join('; ')}`);
  const { byPath, seeds } = wantedOutputs(ws, name, root, installRoot, own, { vendored: !uninstalling });
  // The Claude settings output at either path it can have, so a render that moves it can take back the other.
  const claudeSettings = byPath.get(SETTINGS);
  const known = claudeSettings ? [SETTINGS, LOCAL_SETTINGS].map((p) => ({ ...claudeSettings, path: p })) : [];
  const dirs = runtimeDirs(own.settings);
  const { tracked, under } = trackedOf(root, [...new Set([FACTORY_DIR, ...byPath.keys(), SETTINGS, LOCAL_SETTINGS, ...dirs])]);
  const factoryLink = linkOn(root, MANIFEST);
  if (factoryLink) throw new ConfigError(`${where}: ${factoryLink} is a symbolic link in ${root}, and overlay mode keeps its files and state in a folder of the checkout itself`);
  const factoryFiles = under(FACTORY_DIR);
  if (factoryFiles.length && !uninstalling) throw new ConfigError(`${where}: the checkout tracks ${factoryFiles.slice(0, 3).join(', ')}${factoryFiles.length > 3 ? ', ...' : ''}, and overlay mode needs a member without the factory's files committed`);

  const skipped = [];
  const drop = (p, why) => {
    byPath.delete(p);
    skipped.push({ path: p, why });
  };
  const interactive = interactiveFile(byPath, tracked);
  const hooks = own.pin.features.gitHooks ? gitHooksOf(root) : { git: 'off' };
  if (hooks.git === 'member') {
    for (const p of byPath.keys()) if (isUnder(p, GIT_HOOKS_DIR)) byPath.delete(p);
    skipped.push({ path: `${GIT_HOOKS_DIR}/`, why: `the member keeps its own git hooks (${hooks.why})` });
  }
  for (const p of [...byPath.keys()].filter(tracked)) drop(p, TRACKED);
  for (const p of [...byPath.keys()]) {
    const link = linkOn(root, p);
    if (link) drop(p, linkWhy(p, link));
  }
  // A whole file outside .factory/ that the member has (untracked) and the overlay did not write stays the member's: an
  // agent definition, an instruction file. Under .factory/ render saves the file's bytes before replacing it.
  for (const o of [...byPath.values()]) if (o.kind === 'file' && !isUnder(o.path, FACTORY_DIR) && !before.files?.[o.path] && fs.existsSync(path.join(root, o.path))) drop(o.path, 'the member has its own');
  const list = [...byPath.values()];
  const excluded = [excludeLine(FACTORY_DIR, true), ...list.map((o) => o.path).filter((p) => !isUnder(p, FACTORY_DIR)).sort().map((p) => excludeLine(p)), ...dirs.filter((d) => !tracked(d)).map((d) => excludeLine(d, true)), ...(own.pin.features.graphify ? GRAPHIFY_EXCLUDED : [])];
  return {
    root,
    before,
    known,
    outputs: list,
    skipped,
    seeds: seeds.map((o) => ({ path: o.path, state: seedState(root, o) })),
    hooks: { git: hooks.git, interactive },
    hooksWhy: hooks.why,
    settings: own.settings,
    setHooksPath: hooks.git === 'set' && hooks.hooksPath !== GIT_HOOKS_DIR,
    excluded,
  };
}

// The member's overlay outputs (render.mjs outputs, as check and uninstall take them), the Claude settings output at
// each path a render may have written it to (`known`), what is skipped and why, the e2e fixtures' states and whose
// hooks run ({ git: set | member | off, interactive: <settings file> | none }).
export function memberOutputs(ws, name, installRoot) {
  const { outputs: list, known, skipped, seeds, hooks } = planMember(ws, name, installRoot);
  return { outputs: list, known, skipped, seeds, hooks };
}

const excludeFile = (root) => path.join(commonDir(root), EXCLUDE);
const readExclude = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
// A file's new text (the exclude file, the manifest uninstall leaves); an empty one removes the file.
function putText(file, text) {
  if (!text) return fs.rmSync(file, { force: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function writeExclude(root, lines) {
  const file = excludeFile(root);
  const text = readExclude(file);
  const next = applyBlock(text, 'hash', lines.join('\n'));
  if (next !== text) putText(file, next);
}

// Takes the overlay's block out of the exclude file, with the blank line applyBlock put before it, so the developer's
// own lines are left byte for byte as they were. A file that held only the block is removed.
function removeExclude(root) {
  const file = excludeFile(root);
  const text = readExclude(file);
  const content = extractBlock(text, 'hash');
  if (content == null) return;
  const block = applyBlock(null, 'hash', content);
  const at = text.indexOf(block);
  const start = at >= 2 && text.slice(at - 2, at) === '\n\n' ? at - 1 : at;
  putText(file, at < 0 ? stripBlock(text, 'hash') : text.slice(0, start) + text.slice(at + block.length));
}

// The line for an e2e fixture the member's team should bring in through a reviewed pull request, or null.
function seedNotice(name, seed) {
  if (seed.state !== 'missing' && seed.state !== 'older factory version') return null;
  return `${seed.state}; overlay mode never writes the e2e fixtures, so bring the factory's version (templates/e2e/${path.basename(seed.path)}) into ${name} through a reviewed pull request`;
}

// Renders the member `name` of the workspace `ws` (workspace.mjs readWorkspace) into its checkout.
export function renderMember(ws, name, installRoot, { version = null } = {}) {
  const plan = planMember(ws, name, installRoot);
  const { root, excluded, hooks } = plan;
  // Excluded before the first write and until the last removal, so nothing the render touches shows as untracked.
  writeExclude(root, [...new Set([...(plan.before.overlay?.excluded ?? []), ...excluded])]);
  const result = render(root, installRoot, { version, outputs: plan.outputs, overlay: { workspace: ws.root, member: name, hooks, excluded }, keepTracked: (paths) => leftAlone(root, paths), known: plan.known });
  if (plan.setHooksPath) git(root, ['config', 'core.hooksPath', GIT_HOOKS_DIR]);
  writeExclude(root, excluded);
  const notices = plan.seeds.flatMap((s) => (seedNotice(name, s) ? [`${s.path}: ${seedNotice(name, s)}`] : []));
  return { written: result.written, removed: result.removed, kept: result.kept, skipped: plan.skipped, notices, total: result.total, excluded };
}

// Renders every member of the workspace at `wsRoot`, or only `member`: [{ member, ...renderMember }].
export function renderWorkspace(wsRoot, installRoot, { member = null, version = null } = {}) {
  const ws = readWorkspace(wsRoot);
  const names = member ? [memberOf(ws, member).name] : ws.members.map((m) => m.name);
  return names.map((name) => ({ member: name, ...renderMember(ws, name, installRoot, { version }) }));
}

const NOT_EXCLUDED = 'not excluded: it would show in git status';
const TRACKED_NOW = "tracked by the member now: render leaves the team's file alone and takes it out of the overlay";

// The overlay outputs on disk that git does not ignore (the exclude block, or a line of it, is gone).
function notExcluded(root, list) {
  const present = list.map((o) => o.path).filter((p) => fs.existsSync(path.join(root, p)));
  if (!present.length) return [];
  const r = spawnSync('git', ['check-ignore', '--no-index', '--stdin'], { cwd: root, input: present.join('\n'), encoding: 'utf8', timeout: 120_000 });
  if (r.status !== 0 && r.status !== 1) throw new Error(`git check-ignore in ${root} failed: ${r.stderr}`);
  const ignored = new Set(r.stdout.split('\n').filter(Boolean));
  return present.filter((p) => !ignored.has(p));
}

// What is out of step in the member's overlay: render.check with its outputs, plus an output git does not ignore, a
// path the team committed after render wrote it, the exclude block missing or not render's, core.hooksPath changed
// since render pointed it at the factory's hooks, and each e2e fixture to bring in (`notice: true`).
// [{ path, problem, notice? }]
export const checkMember = (ws, name, installRoot) => planProblems(name, installRoot, planMember(ws, name, installRoot));

// checkMember's problems for the member's plan (planMember).
function planProblems(name, installRoot, plan) {
  const { root, before } = plan;
  const { tracked } = trackedOf(root, Object.keys(before.files ?? {}));
  const problems = check(root, installRoot, { outputs: plan.outputs, overlay: true }).map((p) => (before.files?.[p.path] && tracked(p.path) ? { path: p.path, problem: TRACKED_NOW } : p));
  problems.push(...notExcluded(root, plan.outputs).map((p) => ({ path: p, problem: NOT_EXCLUDED })));
  const file = excludeFile(root);
  const block = extractBlock(readExclude(file), 'hash');
  const where = path.relative(root, file).split(path.sep).join('/');
  if (block == null) problems.push({ path: where, problem: "the overlay's exclude block is missing (render writes it)" });
  else if (block !== plan.excluded.join('\n')) problems.push({ path: where, problem: "the overlay's exclude block is not the one render writes" });
  const hooksPath = git(root, ['config', 'core.hooksPath']).stdout.trim();
  if (before.overlay?.hooks?.git === 'set' && hooksPath !== GIT_HOOKS_DIR) problems.push({ path: 'core.hooksPath', problem: `${hooksPath || 'unset'}, not ${GIT_HOOKS_DIR} as render set it (the factory's git hooks do not run)` });
  for (const s of plan.seeds) if (seedNotice(name, s)) problems.push({ path: s.path, problem: seedNotice(name, s), notice: true });
  return problems;
}

const RENDER_HINT = 'run factory render --workspace';

// The branch `ref` names in the checkout at `root` (`origin/develop` and `develop` both name develop), or `ref` itself.
function branchOf(root, ref) {
  const full = git(root, ['rev-parse', '--symbolic-full-name', ref]).stdout.trim();
  if (full.startsWith('refs/remotes/')) return full.split('/').slice(3).join('/');
  return full.startsWith('refs/heads/') ? full.slice('refs/heads/'.length) : ref;
}

// How the member's checkout stands: its branch against the base and its changes to tracked files. Either way the
// factory works from worktrees at the base, so this is never a failure.
function checkoutNote(root, baseRef) {
  const branch = git(root, ['branch', '--show-current']).stdout.trim();
  const onBase = Boolean(branch) && branch === branchOf(root, baseRef);
  // --no-optional-locks: status does not refresh the index, so doctor writes nothing in the checkout.
  const changed = git(root, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no']).stdout.trim() !== '';
  const note = `on ${branch || 'a detached HEAD'}, ${onBase ? 'the' : 'not the'} base ${baseRef}, with ${changed ? 'changes to tracked files' : 'no changes to tracked files'}`;
  return onBase && !changed ? note : `${note}: the factory works from worktrees at ${baseRef} and leaves the checkout alone`;
}

// The overlay's row: checkMember's problems (the notices are the team's to bring in, never a failure).
function overlayRow(name, installRoot, plan) {
  const what = 'the overlay in step with the workspace';
  let all;
  try {
    all = planProblems(name, installRoot, plan);
  } catch (error) {
    return [what, false, `the check could not run: ${error.message}`];
  }
  const problems = all.filter((p) => !p.notice).map((p) => `${p.path}: ${p.problem}`);
  if (problems.length) return [what, false, `${[...problems.slice(0, 3), ...(problems.length > 3 ? [`and ${problems.length - 3} more`] : [])].join('; ')}; ${RENDER_HINT}`];
  const notices = all.length;
  return [what, true, notices ? `${notices} e2e fixture notice(s) for the team: factory check --workspace --member ${name}` : 'every output as render writes it'];
}

// Whether implExclude keeps the member's test folders (project.testRoots, e2e.dir) out of what counts as implementation:
// the review's code hash and diff. A plain repository's `factory init` drafts implExclude from them; a member gets no
// init, so its folders are listed by hand in the workspace.
function implExcludeRow(name, settings) {
  const what = 'implExclude leaves out the test folders';
  const folder = (p) => String(p).replace(/^\.\//, '').replace(/\/+$/, '');
  const excluded = (setting(settings, 'implExclude') ?? []).map(folder);
  const tests = new Map();
  for (const d of setting(settings, 'project.testRoots') ?? []) tests.set(folder(d), 'project.testRoots');
  const e2e = setting(settings, 'e2e.dir');
  if (e2e) tests.set(folder(e2e), 'e2e.dir');
  tests.delete('.');
  tests.delete('');
  const missing = [...tests].filter(([d]) => !excluded.some((e) => isUnder(d, e)));
  if (!missing.length) return [what, true, tests.size ? [...tests.keys()].join(', ') : 'no test folders set'];
  return [what, false, `${missing.map(([d, from]) => `${d} (${from})`).join(', ')} count as implementation (the review's code hash and diff): add them to implExclude in members/${name}/.factory/config.json; a member gets no factory init to draft it`];
}

// Whose git hooks run in the member: the factory's (core.hooksPath set by render), the member's own (a WARN: the
// factory's pre-push check of interactive sessions does not run there), or none (gitHooks off).
function gitHooksRow(root, plan) {
  if (plan.hooks.git === 'off') return { row: ['git hooks', true, 'features.gitHooks is off'] };
  if (plan.hooks.git === 'member') return { warning: ['git hooks', `the member keeps its own git hooks (${plan.hooksWhy}): only the pre-push check of interactive sessions is lost`] };
  const hooksPath = git(root, ['config', 'core.hooksPath']).stdout.trim();
  return { row: ['git hooks', hooksPath === GIT_HOOKS_DIR, hooksPath === GIT_HOOKS_DIR ? `core.hooksPath is ${GIT_HOOKS_DIR}` : `core.hooksPath is ${hooksPath || 'unset'}: ${RENDER_HINT}`] };
}

// factory doctor's rows about the member `name` of the workspace `ws`, every one read-only on its checkout: the folder
// is a repository's top, origin is the member's repo (a WARN otherwise), baseRef resolves, the overlay is in step
// (checkMember), implExclude leaves out the test folders, whose git hooks and interactive hooks run, and how the checkout
// stands.
// { root (null when the folder is no checkout, and then that is the only row), rows: [[what, ok, note]],
// warnings: [[what, note]] }
export function memberDoctor(ws, name, installRoot) {
  const member = memberOf(ws, name);
  const top = 'the folder is the top of a git repository';
  let root;
  try {
    root = checkoutOf(member);
  } catch (error) {
    return { root: null, rows: [[top, false, error.message]], warnings: [] };
  }
  const rows = [[top, true, root]];
  const warnings = [];
  const origin = git(root, ['remote', 'get-url', 'origin']).stdout.trim();
  if (origin && origin.endsWith(member.repo)) rows.push(["origin is the member's repo", true, origin]);
  else warnings.push(["origin is the member's repo", `origin is ${origin || 'not set'}, and ${WORKSPACE_FILE} lists ${member.repo}`]);
  let plan;
  try {
    plan = planMember(ws, name, installRoot);
  } catch (error) {
    // The settings, a vendored tree or the checkout's own render stop the plan: that is the overlay's row.
    rows.push(['the overlay in step with the workspace', false, error.message]);
    return { root, rows, warnings };
  }
  const baseRef = baseRefOf(plan.settings);
  const base = git(root, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]);
  rows.push([`baseRef ${baseRef} resolves`, base.status === 0, base.status === 0 ? base.stdout.trim().slice(0, 12) : `not in ${root}: git fetch there, or set baseRef in the workspace`]);
  rows.push(overlayRow(name, installRoot, plan));
  rows.push(implExcludeRow(name, plan.settings));
  const hooks = gitHooksRow(root, plan);
  if (hooks.row) rows.push(hooks.row);
  else warnings.push(hooks.warning);
  // Interactive hooks: only with Claude among the tools (the settings output exists).
  if (plan.known.length && plan.hooks.interactive === 'none') warnings.push(['interactive hooks', `the member tracks both ${SETTINGS} and ${LOCAL_SETTINGS}, so factory start and factory done sessions get no factory hooks there`]);
  else if (plan.known.length) rows.push(['interactive hooks', true, `in ${plan.hooks.interactive}`]);
  rows.push(['checkout', true, checkoutNote(root, baseRef)]);
  return { root, rows, warnings };
}

const STATE_DIR = `${FACTORY_DIR}/state`;

// Every file under `dir` (relative to `root`, `/`-separated); a symbolic link is a file.
function filesUnder(root, dir) {
  const abs = path.join(root, dir);
  if (!fs.lstatSync(abs, { throwIfNoEntry: false })?.isDirectory()) return [];
  return fs.readdirSync(abs, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(root, `${dir}/${e.name}`) : [`${dir}/${e.name}`]));
}

// Removes every folder under `dir` that is (or is left) empty, `dir` too.
function pruneEmptyDirs(root, dir) {
  const abs = path.join(root, dir);
  if (!fs.lstatSync(abs, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) if (e.isDirectory()) pruneEmptyDirs(root, `${dir}/${e.name}`);
  if (!fs.readdirSync(abs).length) fs.rmdirSync(abs);
}

// Takes the overlay out of the member's checkout: every manifest path the checkout does not track (render.mjs
// uninstall: a JSON file keeps the developer's entries, and gets its original bytes back when they are all that is
// left), core.hooksPath when render set it and it still is the factory's, with `all` the files under .factory/state/
// and the run records (overlay.mjs takeBackRecords: copied to the workspace first, then each one the workspace holds
// the same bytes of), and then the folders under .factory/ left empty. Nothing else under .factory/ is touched: a
// tracked file and a file the developer put there stay. While run records are left (any file under .factory/ without
// `all`, a record the workspace could not take with it), .factory/ stays excluded, with a manifest naming the member
// and no file, so a later uninstall --all from the workspace finishes the job; otherwise the exclude block goes. A
// tracked path is reported in `kept`, never removed or stripped. A checkout without the overlay's manifest is left as
// it is (nothing in it is known to be the factory's).
// { removed, kept, records (the run records removed), left (the files left under .factory/, [] when it is gone),
// excluded (whether .factory/ stays excluded) }; null for a checkout without the overlay
export function uninstallMember(ws, name, installRoot, { all = false, dryRun = false } = {}) {
  const plan = planMember(ws, name, installRoot, { uninstalling: true });
  const { root, before } = plan;
  if (!before.overlay) return null;
  const entries = Object.keys(before.files ?? {});
  const { tracked } = trackedOf(root, [FACTORY_DIR, ...entries]);
  const keepTracked = (paths) => leftAlone(root, paths, tracked);
  const records = all && !dryRun ? takeBackRecords(root, { workspace: ws.root, member: name, settings: plan.settings }) : { removed: [], kept: [] };
  const result = uninstall(root, installRoot, { dryRun, outputs: [...plan.known, ...plan.outputs], keepTracked });
  if (dryRun) return { removed: result.removed, kept: result.kept, records: [], left: [], excluded: false };
  if (before.overlay.hooks?.git === 'set' && git(root, ['config', 'core.hooksPath']).stdout.trim() === GIT_HOOKS_DIR) git(root, ['config', '--unset', 'core.hooksPath']);
  if (all) for (const p of filesUnder(root, STATE_DIR).filter((f) => !tracked(f))) fs.rmSync(path.join(root, p));
  pruneEmptyDirs(root, FACTORY_DIR);
  const left = filesUnder(root, FACTORY_DIR);
  const excluded = all ? records.kept.length > 0 : left.length > 0;
  if (!excluded) removeExclude(root);
  else {
    const factoryLine = excludeLine(FACTORY_DIR, true);
    writeExclude(root, [factoryLine]);
    const { workspace, member } = before.overlay;
    putText(path.join(root, MANIFEST), json({ $comment: 'Left by `factory uninstall`: .factory/ still holds run records, excluded from git. `factory uninstall --workspace --all` in the workspace copies the records to it, removes them and .factory/state/, and then this file.', version: before.version ?? null, overlay: { workspace, member, excluded: [factoryLine] }, files: {} }));
  }
  return { removed: result.removed, kept: result.kept, records: records.removed, left, excluded };
}
