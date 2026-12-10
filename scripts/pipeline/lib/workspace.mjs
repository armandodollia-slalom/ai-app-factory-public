// Workspace mode: one workspace repository (factory-workspace.json) holds the factory settings its member repositories
// share, and each member's checkout points back at it (.factory/workspace, written by render). The settings loader
// (config.mjs) reads them through here. Imports nothing from config.mjs or state.mjs: both import this module.
import fs from 'node:fs';
import path from 'node:path';
import { ConfigError, readJsonFile } from './config-error.mjs';
import { git, mainCheckoutOf } from './git.mjs';
import { realPath } from './util.mjs';

export const WORKSPACE_FILE = 'factory-workspace.json';
// The developer's own: member folders on this machine and settings that win over every other (ignored by git).
export const LOCAL_FILE = 'factory-workspace.local.json';
// In a member: JSON { "workspace": "<absolute path>", "member": "<name>" }.
export const POINTER_FILE = '.factory/workspace';
// What `factory render` wrote into a checkout; in a member its `overlay` names the workspace and member the pointer may
// name (config.mjs re-exports it).
export const MANIFEST_FILE = '.factory/manifest.json';
// The interactive Claude Code settings files of a checkout. Render writes the factory's hooks into one of them in a
// member; a worktree agents run in gets neither, since pipeline agents get the hooks on the command line.
export const INTERACTIVE_SETTINGS = ['.claude/settings.json', '.claude/settings.local.json'];
// The workspace a pipeline agent works in, set by the harness for every agent (agents.mjs agentChildEnv), never
// inherited (isolation.mjs isolatedEnv).
export const WORKSPACE_ENV = 'FACTORY_WORKSPACE';
// The folders the story stage's agents may read outside their checkout (path.delimiter between them), set and dropped
// the same way.
export const READ_ALLOW_ENV = 'FACTORY_GUARD_READ_ALLOW';
// The workspace root's folder of run records (records/<member>/plans/ and scenarios/, overlay.mjs).
export const RECORDS_DIR = 'records';
// The workspace root's own folders: each member's settings, the vendored sources and the records.
export const ROOT_FOLDERS = ['members', 'vendor', RECORDS_DIR];
// What a member whose pointer no longer leads to its workspace does about it.
export const REPOINT_HINT = 'run `factory render --workspace` in the workspace to point the member at it again';

const NAME = /^[a-z0-9][a-z0-9._-]*$/;
const COMMIT = /^[0-9a-f]{40}$/;
// The keys each part of the two files may hold. Keys starting with `$` ($schema, $comment) are notes, as in the
// settings files.
const KEYS = {
  doc: ['version', 'factory', 'settings', 'members', 'stack', 'vendor'],
  factory: ['version', 'source', 'tools', 'features'],
  member: ['name', 'repo', 'folder', 'role', 'mergeOrder', 'features'],
  stack: ['sources'],
  vendor: ['id', 'repo', 'commit', 'files', 'members'],
  local: ['members', 'settings'],
  localMember: ['folder'],
};

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const at = (where, key) => (where ? `${where}.${key}` : key);

// The nearest folder at or above `dir` holding factory-workspace.json, or null.
export function findWorkspace(dir) {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, WORKSPACE_FILE))) return d;
    if (path.dirname(d) === d) return null;
  }
}

function unknownKeys(value, allowed, where) {
  if (!isObject(value)) return [];
  return Object.keys(value).filter((k) => !k.startsWith('$') && !allowed.includes(k)).map((k) => `"${at(where, k)}" is not a known key (known: ${allowed.join(', ')})`);
}

function objectProblems(value, allowed, where) {
  if (value === undefined) return [];
  if (!isObject(value)) return [`${where} must be an object`];
  return unknownKeys(value, allowed, where);
}

const stringProblem = (value, where, { optional = true } = {}) => ((optional && value === undefined) || typeof value === 'string' ? [] : [`${where} must be a string`]);
// Settings are checked on the merged result by the settings loader; here only that they are an object.
const settingsProblem = (value) => (value === undefined || isObject(value) ? [] : ['settings must be an object']);
const flagsProblem = (value, where) => (value === undefined || (isObject(value) && Object.values(value).every((v) => typeof v === 'boolean')) ? [] : [`${where} must map feature names to true or false`]);

function memberProblems(members) {
  if (!Array.isArray(members) || members.length === 0) return ['members must be a non-empty list'];
  const problems = [];
  const seen = new Set();
  const orders = new Map();
  members.forEach((m, i) => {
    const where = `members[${i}]`;
    if (!isObject(m)) return problems.push(`${where} must be an object`);
    problems.push(...unknownKeys(m, KEYS.member, where));
    if (typeof m.name !== 'string' || !NAME.test(m.name)) problems.push(`${where}.name ${JSON.stringify(m.name)} must match ${NAME.source}`);
    else if (seen.has(m.name)) problems.push(`member "${m.name}" is listed more than once`);
    else seen.add(m.name);
    problems.push(...stringProblem(m.repo, `${where}.repo`, { optional: false }), ...stringProblem(m.folder, `${where}.folder`), ...stringProblem(m.role, `${where}.role`), ...flagsProblem(m.features, `${where}.features`));
    if (m.mergeOrder === undefined) return;
    if (!Number.isInteger(m.mergeOrder)) problems.push(`${where}.mergeOrder must be an integer`);
    else orders.set(m.mergeOrder, [...(orders.get(m.mergeOrder) ?? []), m.name]);
  });
  for (const [order, names] of orders) if (names.length > 1) problems.push(`mergeOrder ${order} is given to more than one member (${names.join(', ')})`);
  return problems;
}

function factoryProblems(factory) {
  if (!isObject(factory)) return objectProblems(factory, KEYS.factory, 'factory');
  const tools = factory.tools === undefined || (Array.isArray(factory.tools) && factory.tools.every((t) => typeof t === 'string')) ? [] : ['factory.tools must be a list of strings'];
  return [...unknownKeys(factory, KEYS.factory, 'factory'), ...stringProblem(factory.version, 'factory.version'), ...stringProblem(factory.source, 'factory.source'), ...tools, ...flagsProblem(factory.features, 'factory.features')];
}

function stackProblems(stack, listed) {
  if (!isObject(stack)) return objectProblems(stack, KEYS.stack, 'stack');
  const problems = unknownKeys(stack, KEYS.stack, 'stack');
  if (stack.sources === undefined) return problems;
  if (!isObject(stack.sources)) return [...problems, 'stack.sources must map each service to a member'];
  for (const [service, member] of Object.entries(stack.sources)) if (!listed.has(member)) problems.push(`stack.sources.${service} ${JSON.stringify(member)} is not a listed member`);
  return problems;
}

// A vendored path (a source path in the vendor repository, a file of its tree, or where it goes in a member) stays
// inside its checkout: relative, `/`-separated, with no empty, `.`, `..` or `.git` part (in any case).
export const insidePath = (p) => !path.isAbsolute(p) && !p.includes('\\') && p.split('/').every((part) => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');

function vendorProblems(vendor, listed) {
  if (vendor === undefined) return [];
  if (!Array.isArray(vendor)) return ['vendor must be a list'];
  const seen = new Set();
  return vendor.flatMap((v, i) => {
    const where = `vendor[${i}]`;
    if (!isObject(v)) return [`${where} must be an object`];
    const problems = [...unknownKeys(v, KEYS.vendor, where), ...stringProblem(v.repo, `${where}.repo`, { optional: false })];
    // The id names the folder vendor/<id>/ of the workspace.
    if (typeof v.id !== 'string' || !NAME.test(v.id)) problems.push(`${where}.id ${JSON.stringify(v.id)} must match ${NAME.source}`);
    else if (seen.has(v.id)) problems.push(`vendor "${v.id}" is listed more than once`);
    else seen.add(v.id);
    if (typeof v.commit !== 'string' || !COMMIT.test(v.commit)) problems.push(`${where}.commit ${JSON.stringify(v.commit)} must be a full commit id (40 hex characters)`);
    if (!isObject(v.files) || !Object.values(v.files).every((p) => typeof p === 'string')) problems.push(`${where}.files must map source paths to member paths (strings)`);
    else for (const p of Object.entries(v.files).flat()) if (!insidePath(p)) problems.push(`${where}.files ${JSON.stringify(p)} must be a relative path inside the repository (no ".." or .git part)`);
    if (!Array.isArray(v.members)) problems.push(`${where}.members must be a list of member names`);
    else for (const name of v.members) if (!listed.has(name)) problems.push(`${where}.members names ${JSON.stringify(name)}, not a listed member`);
    return problems;
  });
}

function localProblems(local, listed) {
  if (local === null || local === undefined) return [];
  if (!isObject(local)) return ['must hold a JSON object'];
  const problems = [...unknownKeys(local, KEYS.local, ''), ...settingsProblem(local.settings)];
  if (local.members === undefined) return problems;
  if (!isObject(local.members)) return [...problems, 'members must map member names to { folder }'];
  for (const [name, m] of Object.entries(local.members)) {
    if (!listed.has(name)) problems.push(`members.${JSON.stringify(name)} is not a listed member`);
    problems.push(...objectProblems(m, KEYS.localMember, `members.${name}`), ...stringProblem(m?.folder, `members.${name}.folder`));
  }
  return problems;
}

// Every problem with factory-workspace.json (`doc`) and factory-workspace.local.json (`local`, null when absent); those of the
// local file start with its name. The settings in both are checked on the merged result, by the settings loader.
export function workspaceProblems(doc, local) {
  if (!isObject(doc)) return ['must hold a JSON object'];
  const listed = new Set(Array.isArray(doc.members) ? doc.members.map((m) => m?.name).filter((n) => typeof n === 'string') : []);
  return [
    ...unknownKeys(doc, KEYS.doc, ''),
    ...(doc.version === 1 ? [] : [`version must be 1 (it is ${JSON.stringify(doc.version)})`]),
    ...factoryProblems(doc.factory),
    ...settingsProblem(doc.settings),
    ...memberProblems(doc.members),
    ...stackProblems(doc.stack, listed),
    ...vendorProblems(doc.vendor, listed),
    ...localProblems(local, listed).map((p) => `${LOCAL_FILE}: ${p}`),
  ];
}

// The workspace at `wsRoot`: both files, each member with its folder resolved to an absolute path (the local file's,
// else factory-workspace.json's, else beside the workspace), and the two settings documents. Throws a ConfigError
// listing every problem.
export function readWorkspace(wsRoot) {
  const root = path.resolve(wsRoot);
  const file = path.join(root, WORKSPACE_FILE);
  const doc = readJsonFile(file, file);
  if (doc === null) throw new ConfigError(`${root} holds no ${WORKSPACE_FILE}`);
  const local = readJsonFile(path.join(root, LOCAL_FILE), path.join(root, LOCAL_FILE));
  const problems = workspaceProblems(doc, local);
  if (problems.length) throw new ConfigError(`${file}: ${problems.join('; ')}`);
  const members = doc.members.map((m) => ({ ...m, folder: path.resolve(root, local?.members?.[m.name]?.folder ?? m.folder ?? `../${m.name}`) }));
  return { root, doc, local, members, settings: doc.settings ?? {}, localSettings: local?.settings ?? {} };
}

// `members` in merge order: those with a mergeOrder by it, then the others as the workspace lists them.
const mergeRank = (member) => member.mergeOrder ?? Number.MAX_SAFE_INTEGER;
export const inMergeOrder = (members) => [...members].sort((a, b) => mergeRank(a) - mergeRank(b));

function pointerProblem(pointer) {
  if (!isObject(pointer)) return 'must hold a JSON object';
  if (typeof pointer.workspace !== 'string' || !path.isAbsolute(pointer.workspace)) return `"workspace" must be the workspace's absolute path (it is ${JSON.stringify(pointer.workspace)})`;
  if (typeof pointer.member !== 'string' || !NAME.test(pointer.member)) return `"member" must be a member name (it is ${JSON.stringify(pointer.member)})`;
  return null;
}

// The member pointer of the checkout at `root` ({ workspace, member }), or null when it has none. It counts only when the
// main checkout's manifest (written by render, which agents may not change) names the same workspace and member: a
// pointer an agent wrote or copied is a ConfigError, never a plain repository.
export function memberPointer(root) {
  const file = path.join(root, POINTER_FILE);
  const label = `${POINTER_FILE} in ${root}`;
  try {
    fs.statSync(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw new ConfigError(`${label} cannot be read: ${error.message}`);
  }
  const doc = readJsonFile(file, label);
  const problem = pointerProblem(doc);
  if (problem) throw new ConfigError(`${label}: ${problem}; ${REPOINT_HINT}`);
  const pointer = { workspace: path.resolve(doc.workspace), member: doc.member };
  const manifestFile = path.join(mainCheckoutOf(root), MANIFEST_FILE);
  const named = readJsonFile(manifestFile, manifestFile)?.overlay;
  if (typeof named?.workspace !== 'string' || path.resolve(named.workspace) !== pointer.workspace || named.member !== pointer.member) {
    throw new ConfigError(`${label} names the member "${pointer.member}" of the workspace ${pointer.workspace}, which ${manifestFile} does not (render writes both); ${REPOINT_HINT}`);
  }
  return pointer;
}

// The workspace member the checkout at `root` (its main checkout or a linked worktree of it) belongs to: { main (the
// main checkout), workspace, member } from the main checkout's pointer, or null outside a member. A pointer that does
// not count is a ConfigError (memberPointer).
export function memberCheckout(root) {
  const main = mainCheckoutOf(root);
  const pointer = memberPointer(main);
  return pointer && { main, ...pointer };
}

// Whether `dir` is a main checkout (not a linked worktree) with factory-workspace.json tracked in the index: the only
// factory-workspace.json the engine trusts. Agents may not write the file (factory-guard.mjs), so one planted
// untracked, or committed in a linked worktree, changes nothing.
function tracksWorkspaceFile(dir) {
  if (!fs.existsSync(path.join(dir, WORKSPACE_FILE))) return false;
  const dirs = git(dir, ['rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir']);
  const [gitDir, commonDir] = dirs.status === 0 ? dirs.stdout.trim().split('\n') : [];
  return Boolean(gitDir) && gitDir === commonDir && git(dir, ['ls-files', '--error-unmatch', WORKSPACE_FILE]).status === 0;
}

// The workspace root the checkout at `root` stands in, or null: `root` itself when factory-workspace.json is tracked
// in its index. A pipeline agent's (PIPELINE_CHILD) is the main checkout of `root` when the file is tracked there, and
// only when the harness named it (FACTORY_WORKSPACE); any other agent there is refused, so its every tool call is
// denied.
function workspaceRoot(root, env) {
  if (env.PIPELINE_CHILD !== '1') return tracksWorkspaceFile(root) ? path.resolve(root) : null;
  const main = mainCheckoutOf(root);
  if (!tracksWorkspaceFile(main)) return null;
  const named = env[WORKSPACE_ENV];
  // Compared as real paths: the harness's root may be reached through a symbolic link, git's never is.
  if (named && realPath(named) === realPath(main)) return main;
  throw new ConfigError(`${main} is a workspace (${WORKSPACE_FILE} is tracked in its index), but this pipeline agent's ${WORKSPACE_ENV} is ${named ? `${named}, not it` : 'not set'}; the harness sets it for every agent it starts there`);
}

// Where the checkout at `root` stands in workspace mode, without reading factory-workspace.json: { root, member } (the
// pointer's workspace and member, or the trusted workspace root with member null), or null. A pointer that does not
// count is a ConfigError (memberPointer), as in workspaceOf.
export function workspaceRootOf(root, env = process.env) {
  const pointer = memberPointer(root);
  if (pointer) return { root: pointer.workspace, member: pointer.member };
  const wsRoot = workspaceRoot(root, env);
  return wsRoot ? { root: wsRoot, member: null } : null;
}

// The workspace the checkout at `root` belongs to, read once: readWorkspace's { root, doc, local, members, settings,
// localSettings } and the checkout's `member` (null at the workspace root), or null for a repository outside workspace
// mode. Every rule about which workspace files count is here: the pointer (memberPointer), the member it names being
// listed, and a factory-workspace.json only where workspaceRoot trusts it, every file read from that root.
export function workspaceOf(root, env = process.env) {
  const where = workspaceRootOf(root, env);
  if (!where?.member) return where ? { ...readWorkspace(where.root), member: null } : null;
  if (!fs.existsSync(path.join(where.root, WORKSPACE_FILE))) throw new ConfigError(`${POINTER_FILE} in ${root} points to the workspace ${where.root}, which holds no ${WORKSPACE_FILE} (moved or deleted); ${REPOINT_HINT}`);
  const workspace = readWorkspace(where.root);
  if (!workspace.members.some((m) => m.name === where.member)) {
    throw new ConfigError(`${POINTER_FILE} in ${root} names the member "${where.member}", which ${path.join(workspace.root, WORKSPACE_FILE)} does not list; ${REPOINT_HINT}`);
  }
  return { ...workspace, member: where.member };
}
