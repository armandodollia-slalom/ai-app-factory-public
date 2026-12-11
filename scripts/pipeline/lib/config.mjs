import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { registerConfigSecrets } from './redact.mjs';
import path from 'node:path';
import { expandHome, isInside, run } from './util.mjs';
import { policyTopologyProblems } from './policy-topology.mjs';
import { councilProblems, fixedSeatProblems, intercomProblems } from './council-config.mjs';
import { ORCHESTRATED, poolProblems, poolWarnings } from './pool.mjs';
import { analysisWarnings, configAnalysisProblems } from './analysis/config.mjs';
import { denyCommandProblems } from './command-guard.mjs';
import { withAnalysisGate } from './analysis/ci.mjs';
import { INSTALL_ROOT, SCRIPTS_DIR, allowedValues, baseRefOf, defaultSettings, setting, settingsProblems } from './settings.mjs';
import { ConfigError, readJsonFile } from './config-error.mjs';
import { mainCheckoutOf } from './git.mjs';
import { LOCAL_FILE, MANIFEST_FILE, WORKSPACE_FILE, insidePath, workspaceOf } from './workspace.mjs';

export const PIPELINE_DIR = path.join(SCRIPTS_DIR, 'pipeline');

export { ConfigError, INSTALL_ROOT, SCRIPTS_DIR };

export function repoRoot(cwd = process.cwd()) {
  if (process.env.PIPELINE_ROOT) return path.resolve(process.env.PIPELINE_ROOT);
  const result = run('git', ['rev-parse', '--show-toplevel'], { cwd });
  if (result.status !== 0) throw new ConfigError('the AI pipeline must run inside a git repository');
  return result.stdout.trim();
}

const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);

export function deepMerge(base, extra) {
  const out = { ...base };
  for (const [key, value] of Object.entries(extra ?? {})) {
    out[key] = isObject(value) && isObject(base?.[key]) ? deepMerge(base[key], value) : value;
  }
  return out;
}


// The app repository's own settings: <root>/.factory/config.json. Everything the engine knows about the
// codebase it works on (project model, commands, paths, per-stage overrides) comes from this file; the
// config.json files beside the code hold only language-neutral defaults.
export const FACTORY_DIR = '.factory';
export const OVERLAY_FILE = `${FACTORY_DIR}/config.json`;
// Sections that are off unless the repository's settings name them.
const OPT_IN = ['analysis'];

// The application's topology: the services, how the test stack reaches them and when they are ready. It is
// the application's own description, so the agents that change the application may change it (a story that
// adds a service registers it here). Everything else (models, gates, review, policy, the guard, commands the
// engine runs) is governance and stays in config.json, which only people and the retro change. Only these
// keys may appear in app.json; anything else fails loading, and the factory guard reverts it after a run.
export const APP_FILE = `${FACTORY_DIR}/app.json`;

// A workspace member keeps its run records (test plans, scenarios) under .factory/, which render excludes from git as a
// whole: anywhere else they would show in the team's git status, and a pipeline commit would carry them into the team's
// branch. The folder setting's value relative to the checkout (`/`-separated), or null when it is not below .factory/.
export function memberRecordDir(value) {
  const dir = String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return insidePath(dir) && dir.startsWith(`${FACTORY_DIR}/`) ? dir : null;
}

// The problems with a workspace member's record folders in `settings` (memberRecordDir), one per setting.
export function memberRecordProblems(settings) {
  const folders = [['featureVerification.plansDir', setting(settings, 'featureVerification.plansDir')], ['teststack.scenariosDir', setting(settings, 'teststack.scenariosDir')]];
  return folders.filter(([, value]) => !memberRecordDir(value)).map(([name, value]) => `${name} is ${JSON.stringify(value)}, and a workspace member keeps its run records under ${FACTORY_DIR}/ (excluded from git as a whole): set it to a folder there, or leave it unset`);
}

// What `factory render` writes: the list of generated files (MANIFEST_FILE, workspace.mjs), and the pin of the factory
// version.
export { MANIFEST_FILE };
export const PIN_FILE = `${FACTORY_DIR}/factory.json`;
export const APP_KEYS = {
  project: ['services', 'frontendPaths', 'testRoots'],
  stack: ['ports', 'urls', 'baseUrl', 'env', 'services', 'rebuildAll', 'publishAppHost', 'publishOverrides'],
  teststack: ['services', 'stores', 'infrastructureServices', 'restartAfterLoad'],
  // New services for the architecture policy (policy-topology.mjs); a project's class is derived, never declared.
  policy: ['services'],
};
const APP_SUBKEYS = {};
// The products the factory acts on (code host, ticket tracker, CI system; docs/hosts-and-trackers.md) and
// their token references: governance, so they live in config.json (denied to agents), never in app.json.
export const GOVERNANCE_SECTIONS = ['host', 'tracker', 'ci'];

// Problems with an app.json document: keys outside the topology, or settings the engine acts on as code.
export function appSettingsProblems(doc, { profile = null, dirs = new Set(), root = null, policy = true } = {}) {
  const problems = [];
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return ['app.json must hold a JSON object'];
  for (const [section, value] of Object.entries(doc)) {
    if (section.startsWith('$')) continue;
    const allowed = APP_KEYS[section];
    if (!allowed && GOVERNANCE_SECTIONS.includes(section)) {
      problems.push(`"${section}" is governance (the code host, ticket tracker or CI system the factory acts on, and its tokens), not application topology; it belongs in ${OVERLAY_FILE}, which only people change`);
      continue;
    }
    if (!allowed) {
      problems.push(`"${section}" is not application topology (allowed: ${Object.keys(APP_KEYS).join(', ')}); it belongs in ${OVERLAY_FILE}`);
      continue;
    }
    // The policy section has its own rules (policy-topology.mjs).
    if (section === 'policy') continue;
    for (const [key, sub] of Object.entries(value ?? {})) {
      if (key.startsWith('$')) continue;
      if (section === 'teststack' && key === 'drift') {
        problems.push('"teststack.drift" was replaced: a published test stack declares its test-only overrides in stack.publishOverrides (setup-teststack skill; packs/dotnet/stack/aspire-publish.mjs), and drift.ignore is gone because the stack is published from the application itself');
        continue;
      }
      if (!allowed.includes(key)) problems.push(`"${section}.${key}" is not application topology (allowed in ${section}: ${allowed.join(', ')}); it belongs in ${OVERLAY_FILE}`);
      const subAllowed = APP_SUBKEYS[`${section}.${key}`];
      if (subAllowed && sub && typeof sub === 'object') for (const k of Object.keys(sub)) if (!subAllowed.includes(k)) problems.push(`"${section}.${key}.${k}" is not application topology; it belongs in ${OVERLAY_FILE}`);
    }
  }
  // New services for the architecture policy: checked against the profile and the manifest folders when they are
  // known (the guard and the post-run check pass them).
  // `policy: false` (loading the settings) leaves them to the policy engine, which reports them as TOPOLOGY-001.
  if (policy && doc.policy !== undefined) problems.push(...policyTopologyProblems(doc.policy, profile, dirs, { root }));
  // A service's build is code the engine runs: only the project and the image name come from the application.
  for (const [name, svc] of Object.entries(doc.stack?.services ?? {})) {
    if (svc && typeof svc === 'object') for (const k of Object.keys(svc)) if (!['project', 'image', 'inputs'].includes(k)) problems.push(`"stack.services.${name}.${k}" is not application topology`);
  }
  return problems;
}

// The checkout's own settings: config.json (governance and everything else) with app.json (topology) on top.
function ownOverlay(root) {
  const config = readJsonFile(path.join(root, OVERLAY_FILE), OVERLAY_FILE) ?? {};
  const app = readJsonFile(path.join(root, APP_FILE), APP_FILE);
  if (!app) return config;
  // The policy section is the architecture policy's (the engine reads it from app.json and reports a bad declaration
  // as TOPOLOGY-001 at every checkpoint), so it neither stops the settings from loading nor merges into them.
  const problems = appSettingsProblems(app, { policy: false });
  if (problems.length) throw new ConfigError(`${APP_FILE}: ${problems.join('; ')}`);
  const { policy: _policy, ...topology } = app;
  return deepMerge(config, topology);
}

// Where the settings of a checkout come from, as a settings problem names it.
function settingsLabel(workspace) {
  if (!workspace) return OVERLAY_FILE;
  const own = workspace.member === null ? [] : [`members/${workspace.member}/${OVERLAY_FILE}`];
  return `workspace settings (${[WORKSPACE_FILE, ...own, LOCAL_FILE].join(', ')})`;
}

// The repository's settings: its own (ownOverlay). In workspace mode (`workspace`, workspace.mjs workspaceOf, resolved
// once by a caller that also needs it) the workspace's shared settings come first, the member's own over them (none at
// the workspace root), and the developer's factory-workspace.local.json settings last. `check: false` (factory doctor
// only, which reports each problem as a row) reads them without refusing a settings problem.
export function repoOverlay(root, { check = true, workspace = workspaceOf(root) } = {}) {
  const overlay = workspace ? deepMerge(deepMerge(workspace.settings, workspace.member === null ? {} : ownOverlay(root)), workspace.localSettings) : ownOverlay(root);
  return check ? checkedOverlay(overlay, settingsLabel(workspace)) : overlay;
}
// The settings of the workspace member `name` (`ws`: readWorkspace's), read with its folder of the workspace as its own.
export const memberOverlay = (ws, name) => repoOverlay(path.join(ws.root, 'members', name), { workspace: { ...ws, member: name } });
// The repository's own settings at `root`, unchecked, for code that has a checkout but no loaded config (the commit
// gate, the records commit, render): read them with setting(repoSettings(root), '<name>'), which falls back to the
// defaults. An unreadable overlay is none.
export function repoSettings(root) {
  try {
    return repoOverlay(root, { check: false }) ?? {};
  } catch {
    return {};
  }
}

function checkedOverlay(overlay, label) {
  const problems = overlayProblems(overlay);
  if (problems.length) throw new ConfigError(`${label}: ${problems.join('; ')}`);
  return overlay;
}

// Moves the topology keys of a config document into an app document (factory init, factory config split).
export function splitTopology(config) {
  const governance = JSON.parse(JSON.stringify(config));
  const app = {};
  for (const [section, keys] of Object.entries(APP_KEYS)) {
    for (const key of keys) {
      if (governance[section]?.[key] === undefined) continue;
      let value = governance[section][key];
      if (section === 'teststack' && key === 'drift') {
        if (!value.overrides) continue;
        value = { overrides: value.overrides };
        delete governance.teststack.drift.overrides;
      } else if (section === 'stack' && key === 'services') {
        value = Object.fromEntries(Object.entries(value).map(([n, svc]) => [n, typeof svc === 'object' ? Object.fromEntries(Object.entries(svc).filter(([k]) => ['project', 'image', 'inputs'].includes(k))) : svc]));
        const rest = Object.fromEntries(Object.entries(governance.stack.services).map(([n, svc]) => [n, typeof svc === 'object' ? Object.fromEntries(Object.entries(svc).filter(([k]) => !['project', 'image', 'inputs'].includes(k))) : {}]).filter(([, svc]) => Object.keys(svc).length));
        if (Object.keys(rest).length) governance.stack.services = rest;
        else delete governance.stack.services;
      } else delete governance[section][key];
      (app[section] ??= {})[key] = value;
    }
  }
  return { governance, app };
}

// Defaults for a tool outside the stage dispatcher (lsp, stack, teststack) merged with its overlay section.
// `settings`, when given, is the section to apply instead of the checkout's own (the rule gate's, from the base branch).
export function toolConfig(section, defaults, root = repoRoot(), settings = null) {
  const workspace = workspaceOf(root);
  const overlay = repoOverlay(root, { workspace });
  return { ...deepMerge(defaults, settings ?? overlay[section] ?? {}), project: projectModel(root, overlay, workspace) };
}

const slug = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'app';

// The project model: what the codebase is, in terms every stage shares. `name` names machine-wide state
// (stack project, LSP sockets, bot credentials), so two repositories on one machine never collide. It defaults to a
// workspace member's name (the same on every developer's machine, whatever its folder is called), else the main
// checkout's folder name (a worktree's folder name is not the repository's). `workspace`: the checkout's resolved
// workspace (workspaceOf) when the caller has it, else it is resolved here when the name needs it.
export function projectModel(root, overlay = repoOverlay(root), workspace) {
  const project = overlay.project ?? {};
  const member = () => (workspace === undefined ? workspaceOf(root) : workspace)?.member;
  const name = slug(project.name ?? member() ?? path.basename(mainCheckoutOf(root)));
  return { ...defaultSettings().project, ...project, name };
}

function originRepo(root) {
  const r = run('git', ['remote', 'get-url', 'origin'], { cwd: root });
  const m = r.status === 0 ? /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\s*$/.exec(r.stdout) : null;
  return m ? m[1] : null;
}


// Hooks and background runs don't load the user's shell profile, so tools installed per user (an SDK in
// the home folder, ~/.cargo/bin, ...) are often missing from PATH. `project.toolPaths` lists them: only absolute folders
// outside the checkout (`root`), since a checkout's settings come from its branch, and a folder of its own first on PATH
// would put the change's programs in place of `git` or `node` for everything the factory runs there (the rule gate).
export function ensureToolPath(toolPaths = [], env = process.env, { root = null } = {}) {
  const dirs = (env.PATH ?? '').split(path.delimiter);
  const inside = (d) => root && isInside(fs.realpathSync(d), fs.realpathSync(root));
  const extra = toolPaths.map(expandHome).filter((d) => d && path.isAbsolute(d) && !dirs.includes(d) && fs.existsSync(d) && !inside(d));
  if (extra.length) env.PATH = [...extra, env.PATH].join(path.delimiter);
}

// The problems of one part of the settings (doctor reports each part on its own row): settingsProblems, which checks
// every name and value against the settings descriptions (scripts/<dir>/settings.json), filtered to that part.
const partProblems = (doc, prefix) => settingsProblems(isObject(doc) ? doc : {}).filter((p) => p.startsWith(prefix));
export const VIDEO_SCRIPT_SCOPES = allowedValues('video.script.scope');
export const videoScriptProblems = (config) => partProblems(config, 'video.script.');

const cache = new Map();
// The config warnings this command printed: one hash per warning, inherited through FACTORY_CONFIG_WARNED by the
// processes it starts (the hook dispatcher's stage processes, agents and the factory commands they run), so a command
// prints each warning once however many processes load the config.
const WARNED_ENV = 'FACTORY_CONFIG_WARNED';
const warned = new Set(String(process.env[WARNED_ENV] ?? '').split(',').filter(Boolean));
const warnedId = (warning) => createHash('sha256').update(warning).digest('hex').slice(0, 12);

// The `prune` settings' problems (scripts/factory/lib/prune.mjs reads them; a config that has problems does not load).
export const pruneProblems = (prune) => partProblems({ prune }, 'prune');

// The PR delivery settings (implement.preOpen; scripts/implement/lib/pre-open.mjs reads them).
export const PRE_OPEN_DEFAULTS = defaultSettings().implement.preOpen;
export const AFTER_OPEN = allowedValues('implement.preOpen.afterOpen');
export const preOpenProblems = (config) => partProblems(config, 'implement.preOpen.');

// The problems of the repository's own settings that every loader reports the same way (repoOverlay: a stage's config,
// a tool's section, doctor): a config with any of them does not load, whichever command reads it first. Old and
// misspelt names and values outside a setting's allowed ones come from the settings descriptions (settings.mjs).
// The clean-code seat's own message comes first: a setting that tries to remove it is refused saying the seat is fixed.
export const overlayProblems = (overlay) => [...fixedSeatProblems(overlay), ...settingsProblems(overlay ?? {}), ...listedMembers(overlay), ...poolOverlayProblems(overlay)];
// A council written the old way, as a list of members: say where its members went (the pool) besides the type error.
const listedMembers = (overlay) => (Array.isArray(overlay?.council?.members) ? councilProblems({ members: overlay.council.members }) : []);
// The pool and every setting that names one of its entries, on the defaults with the repository's settings on top:
// every loader, a tool's section included, refuses an entry name that is not in the pool.
function poolOverlayProblems(overlay) {
  const names = (o) => o && typeof o === 'object' && (o.models || o.orchestrator || o.implement?.subtaskModels || ORCHESTRATED.some((s) => o[s]?.orchestrator));
  if (!names(overlay)) return [];
  return poolProblems(deepMerge(defaultSettings(), overlay));
}

// Settings the run honours only with a fallback: a warning when the config loads, never a failure. The modules that know
// the fallback register the check (implement/lib/pre-open.mjs: a hold mode the code host cannot do); each returns the
// warnings for a loaded config.
const warners = new Set();
export const addConfigWarning = (check) => warners.add(check);
// Registered here, not in analysis/config.mjs: the two import each other, and when this module loads first that one is
// evaluated before `warners` exists.
addConfigWarning((config) => analysisWarnings(config));
export function configWarnings(config) {
  return [...warners].flatMap((check) => {
    try {
      return check(config) ?? [];
    } catch {
      return [];
    }
  });
}

// The settings an overlay gives in the checkout at `root`: every section's defaults (scripts/<dir>/config.json;
// settings.mjs), an opt-in section's only when the overlay names it (its presence turns it on), the overlay over them, the
// project model, and the ticket and board defaults. loadConfig's, and the rule gate's from the base branch's overlay
// (rules/lib/select.mjs trustedConfig). `workspace` as projectModel takes it.
export function settingsOf(root, overlay, workspace) {
  const config = deepMerge(Object.fromEntries(Object.entries(defaultSettings()).filter(([k]) => !(OPT_IN.includes(k) && (overlay[k] === undefined || overlay[k] === null)))), overlay);
  config.project = projectModel(root, overlay, workspace);
  // The ticket repository defaults to this checkout's GitHub origin.
  if (config.tickets && !config.tickets.repo) config.tickets.repo = originRepo(root);
  // So does the story board: same repository, its owner, and a project named after the project.
  if (config.board && config.tickets?.repo) {
    config.board.repo ??= config.tickets.repo;
    config.board.owner ??= config.tickets.repo.split('/')[0];
    config.board.projectTitle ??= `${config.project.name} story board`;
  }
  return config;
}

// The defaults of every section (scripts/<dir>/config.json), then the repository's own .factory/config.json, so the app
// repo overrides anything. `stage` names the stage that loads them (config.stage).
export function loadConfig(stage = null, root = repoRoot()) {
  const cacheKey = `${root}\0${stage ?? ''}`;
  if (cache.has(cacheKey)) return cache.get(cacheKey);
  // Every section's defaults (scripts/<dir>/config.json; settings.mjs), whichever stage loads them.
  // An opt-in section's defaults apply only when the repository names the section (its presence turns it on).
  // The workspace is resolved once, so the merged settings and config.workspace come from the same read.
  const workspace = workspaceOf(root);
  const overlay = repoOverlay(root, { workspace });
  const config = settingsOf(root, overlay, workspace);
  const label = settingsLabel(workspace);
  if (workspace) config.workspace = deepFreeze({ root: workspace.root, member: workspace.member, members: workspace.members });
  const records = workspace?.member ? memberRecordProblems(config) : [];
  if (records.length) throw new ConfigError(`${label}: ${records.join('; ')}`);
  config.installRoot = INSTALL_ROOT;
  config.mainRoot = mainCheckoutOf(root);
  ensureToolPath(config.project.toolPaths, process.env, { root });
  config.root = root;
  config.stage = stage;
  config.agent.cmd = process.env.PIPELINE_AGENT_CMD || null;
  config.baseRef = baseRefOf(config);
  config.abs = (rel) => path.join(root, rel);
  // The pool, and every setting that names one of its entries, fails here, not halfway through a run.
  const pool = poolProblems(config);
  if (pool.length) throw new ConfigError(`${label}: ${pool.join('; ')}`);
  const council = [...councilProblems(config.council), ...['implement', 'architectureReview', 'testPlan', 'testAutomation', 'prCheck'].flatMap((s) => (config[s]?.councilIntercom !== undefined ? intercomProblems(config[s].councilIntercom, `${s}.councilIntercom`, config.council?.intercom) : []))];
  if (council.length) throw new ConfigError(`${label}: ${council.join('; ')}`);
  // Static analysis (opt-in): a bad tool, parser, scope, slot or pin fails here, not halfway through a pair round.
  const analysis = configAnalysisProblems(config);
  if (analysis.length) throw new ConfigError(`${label}: ${analysis.join('; ')}`);
  // A deny pattern that does not compile fails here, so the hook denies every pipeline agent call rather than none.
  const denyCommands = denyCommandProblems(config);
  if (denyCommands.length) throw new ConfigError(`${label}: ${denyCommands.join('; ')}`);
  // Settings that work but not as written: a warning, once per command, never a failure.
  config.warnings = [...poolWarnings(config), ...configWarnings(config)];
  for (const w of config.warnings) {
    if (warned.has(warnedId(w))) continue;
    warned.add(warnedId(w));
    process.env[WARNED_ENV] = [...warned].join(',');
    console.error(`warning: ${label}: ${w}`);
  }
  if (config.analysis) withAnalysisGate(config);
  cache.set(cacheKey, config);
  registerConfigSecrets(config);
  return config;
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

export const isDisabled = () => process.env.PIPELINE_DISABLE === '1' || process.env.PIPELINE_CHILD === '1';
