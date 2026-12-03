// The rule store (GEN-21): the rules that must always hold, one file per rule under `rules.dir`, in plain words with their
// status, area, source, approver and history. The question round (GEN-22), the codebase pass (GEN-23) and the story
// council (GEN-28) add to it; the formalising step (GEN-24), the proof stage (GEN-25) and the rule gate (GEN-26) read it.
// Business rules are `RULE-<n>`, apart from the clean-code rules `CC-<n>` (epic #35). See docs/ai-pipeline/proven-rules.md.
//
//   <rules.dir>/RULE-<n>.md          front matter (below) and the rule in plain words
//   <rules.dir>/RULE-<n>/formal/     its formal statement and the files it imports (GEN-24), and the prover's proofs (GEN-25)
//   <rules.dir>/RULE-<n>/pending/    a formal statement waiting for the owner's approval, with its read-back (GEN-24)
//   <rules.dir>/RULE-<n>/adapter/    the rule's adapter, written outside a ticket's pull request (GEN-26)
//   <rules.dir>/rules.lock           the approved hash of each formalised rule's closure and adapter (closure.mjs)
//   <rules.dir>/rejected.json        proposals the owner rejected, so they are not proposed again (GEN-23, GEN-28)
//   <rules.dir>/areas.json           the areas the codebase pass marked important (GEN-23), for the question round
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { setting } from '../../pipeline/lib/settings.mjs';
import { writeText } from '../../pipeline/lib/redact.mjs';
import { checkoutPath } from '../../pipeline/lib/util.mjs';
import { repoFiles } from '../../factory/lib/detect.mjs';
import { globsOverlap, matchGlob } from '../../implement/lib/plan.mjs';
import { ClosureError, lockMismatch, ruleHashes } from './closure.mjs';
import { rulesOn } from './enabled.mjs';

export const RULE_ID = /^RULE-([1-9]\d*)$/;
export const STATUSES = ['proposed', 'approved', 'retired'];
export const SOURCES = ['story-writing', 'question-round', 'codebase-pass'];
export const LOCK_FILE = 'rules.lock';
export const REJECTED_FILE = 'rejected.json';
export const AREAS_FILE = 'areas.json';
// The YAML parser, loaded on first use: a stage that only imports the store (the board's review answers) needs no
// dependency until it reads a rule.
const yaml = () => createRequire(import.meta.url)('yaml');
const FRONT = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const DATE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/;

export const rulesDir = (config) => path.resolve(config.root, setting(config, 'rules.dir'));
// The store's folder as a checkout path (posix separators, no trailing slash).
export const storePath = (config) => checkoutPath(config.root, rulesDir(config));
// A rule's own folder (formal files, pending formalisation, adapter) and its parts.
export const ruleFolder = (config, id) => path.join(rulesDir(config), id);
export const formalDir = (config, id) => path.join(ruleFolder(config, id), 'formal');
export const pendingDir = (config, id) => path.join(ruleFolder(config, id), 'pending');
// The name of a rule's adapter folder, beside its formal and pending folders (and in a native formalisation's pending one).
export const ADAPTER = 'adapter';
export const adapterDir = (config, id) => path.join(ruleFolder(config, id), ADAPTER);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const readJsonFile = (file, fallback) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback);

// One rule file's text as { data, text } (front matter and plain words), or { error }.
export function parseRule(source) {
  const m = FRONT.exec(source);
  if (!m) return { error: 'no front matter (--- ... ---) before the rule' };
  try {
    const data = yaml().parse(m[1], { schema: 'core' });
    return isObject(data) ? { data, text: source.slice(m[0].length).trim() } : { error: 'the front matter is not a mapping' };
  } catch (error) {
    return { error: `the front matter is not YAML: ${error.message.split('\n')[0]}` };
  }
}

export const renderRule = ({ data, text }) => `---\n${yaml().stringify(data, { lineWidth: 0 }).trimEnd()}\n---\n\n${String(text).trim()}\n`;

// Every rule file of the store: [{ file (relative to the repository), id, data, text } | { file, error }]. With a git
// `reader` (gitReader), the store of that revision, in its rules folder `dir`.
export function readRules(config, reader = null, dir = setting(config, 'rules.dir')) {
  const abs = path.resolve(config.root, dir);
  const names = reader ? reader.list(dir) : fs.existsSync(abs) ? fs.readdirSync(abs) : [];
  const text = (name) => (reader ? (reader.read(path.posix.join(dir, name)) ?? '') : fs.readFileSync(path.join(abs, name), 'utf8'));
  return names
    .filter((f) => /^RULE-.*\.md$/.test(f))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map((name) => ({ file: path.relative(config.root, path.join(abs, name)), ...parseRule(text(name)) }))
    .map((r) => (r.data ? { ...r, id: r.data.id } : r));
}

export const findRule = (config, id) => readRules(config).find((r) => r.id === id) ?? null;
export const ruleFile = (config, id) => path.join(rulesDir(config), `${id}.md`);
// Every store file is written here: its folder made first (a store's first rule creates it).
function writeStoreFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeText(file, text);
}
export const writeRule = (config, rule) => writeStoreFile(ruleFile(config, rule.data.id), renderRule(rule));

// The next free id: one more than the highest in the store and in the rejected record.
export function nextRuleId(config) {
  const used = [...readRules(config).map((r) => r.id), ...readRejected(config).map((r) => r.id)].map((id) => Number(RULE_ID.exec(String(id))?.[1] ?? 0));
  return `RULE-${Math.max(0, ...used) + 1}`;
}

export const readLock = (config, reader = null, dir = setting(config, 'rules.dir')) => (reader ? JSON.parse(reader.read(path.posix.join(dir, LOCK_FILE)) ?? '{}') : readJsonFile(path.join(rulesDir(config), LOCK_FILE), {}));
export function writeLock(config, lock) {
  const sorted = Object.fromEntries(Object.keys(lock).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).map((k) => [k, lock[k]]));
  writeStoreFile(path.join(rulesDir(config), LOCK_FILE), `${JSON.stringify(sorted, null, 2)}\n`);
}
export const readRejected = (config) => readJsonFile(path.join(rulesDir(config), REJECTED_FILE), []);
export const writeRejected = (config, list) => writeStoreFile(path.join(rulesDir(config), REJECTED_FILE), `${JSON.stringify(list, null, 2)}\n`);
export const readAreas = (config) => readJsonFile(path.join(rulesDir(config), AREAS_FILE), []);
export const writeAreas = (config, list) => writeStoreFile(path.join(rulesDir(config), AREAS_FILE), `${JSON.stringify(list, null, 2)}\n`);

// A rule's hashes as they are now (closure.mjs ruleHashes): its formal closure in `dir` (its formal folder, or its pending
// one) and its adapter.
export const currentHash = (config, rule, dir = formalDir(config, rule.id)) => ruleHashes({ tool: rule.data.formal.tool, formalDir: dir, spec: rule.data.formal.spec, adapterDir: adapterDir(config, rule.id) });

// ---- the schema -----------------------------------------------------------------------------------------------------

const need = (cond, problem) => (cond ? [] : [problem]);
const oneLine = (v) => typeof v === 'string' && v.trim() !== '' && !v.includes('\n');

function historyProblems(history) {
  if (!Array.isArray(history) || !history.length) return ['`history` must list at least one change'];
  return history.flatMap((h, i) => (isObject(h) && DATE.test(String(h.at ?? '')) && oneLine(h.by) && oneLine(h.change) ? [] : [`history entry ${i + 1} needs \`at\` (a date), \`by\` and \`change\``]));
}

function formalProblems(formal) {
  if (formal === undefined) return [];
  if (!isObject(formal)) return ['`formal` must be a mapping with `tool` and `spec`'];
  return [...need(oneLine(formal.tool), '`formal.tool` must name the proof tool'), ...need(oneLine(formal.spec), "`formal.spec` must be the path of the formal statement in the rule's formal folder")];
}

// The problems of one parsed rule, its own fields only (the store-wide checks are below).
export function schemaProblems(rule, fileName) {
  const d = rule.data;
  const id = String(d.id ?? '');
  return [
    ...need(RULE_ID.test(id), `\`id\` must be RULE-<n> (got ${JSON.stringify(d.id ?? null)})`),
    ...need(!RULE_ID.test(id) || fileName === `${id}.md`, `the file must be named ${id}.md`),
    ...need(oneLine(d.title), '`title` must be one line'),
    ...need(Boolean(rule.text), 'the rule in plain words (the text after the front matter) is empty'),
    ...need(STATUSES.includes(d.status), `\`status\` must be one of ${STATUSES.join(', ')}`),
    ...need(Array.isArray(d.area) && d.area.length > 0 && d.area.every(oneLine), '`area` must list the paths or globs the rule covers'),
    ...need(isObject(d.source) && SOURCES.includes(d.source.kind) && oneLine(d.source.ref), `\`source\` needs \`kind\` (${SOURCES.join(', ')}) and \`ref\``),
    ...(d.status === 'approved' ? [...need(oneLine(d.approvedBy), 'an approved rule needs `approvedBy`'), ...need(DATE.test(String(d.approvedAt ?? '')), 'an approved rule needs `approvedAt` (a date)')] : []),
    ...historyProblems(d.history),
    ...formalProblems(d.formal),
    ...need(d.enforcedAt === undefined || (Array.isArray(d.enforcedAt) && d.enforcedAt.every(oneLine)), '`enforcedAt` must list the places (`file:line`) that enforce the rule'),
  ];
}

// An approved, formalised rule's hash against `rules.lock`: unlocked, changed, or a closure that cannot be read.
function lockProblem(config, rule, lock) {
  const locked = lock[rule.id];
  if (!locked) return `${rule.id}: its formal statement has no approved hash in ${LOCK_FILE}; the owner approves it in the rule's review`;
  try {
    const mismatch = lockMismatch(currentHash(config, rule), locked);
    return mismatch ? `${rule.id}: its formal statement no longer matches its approved hash: ${mismatch}` : null;
  } catch (error) {
    if (error instanceof ClosureError) return `${rule.id}: its formal statement cannot be hashed: ${error.message}`;
    throw error;
  }
}

// The checkout's files in a rule's area (paths or globs, as `matchGlob` reads them), and the area entries that name no
// file: a check over an area must fail on those, never pass by having nothing to read.
export function areaFiles(config, area, files = repoFiles(config.root)) {
  const list = Array.isArray(area) ? area : [];
  return { files: files.filter((f) => list.some((glob) => matchGlob(f, glob))), missing: list.filter((glob) => !files.some((f) => matchGlob(f, glob))) };
}

// Every problem of the store, as "<file>: <problem>" lines. Nothing when the rules are off (`on`: the gate's own answer,
// which the base branch's settings may turn on): no rule file is needed then. `hashes: false` leaves out each approved
// statement against the checkout's lock: the rule gate checks every rule it gates against the lock it trusts instead.
export function storeProblems(config, { on = rulesOn(config), hashes = true } = {}) {
  if (!on) return [];
  const rules = readRules(config);
  const files = rules.some((r) => r.data?.status === 'approved') ? repoFiles(config.root) : [];
  const lock = readLock(config);
  const problems = [];
  const seen = new Map();
  for (const r of rules) {
    if (r.error) {
      problems.push(`${r.file}: ${r.error}`);
      continue;
    }
    for (const p of schemaProblems(r, path.basename(r.file))) problems.push(`${r.file}: ${p}`);
    if (seen.has(r.id)) problems.push(`${r.file}: the id ${r.id} is also used by ${seen.get(r.id)}`);
    else seen.set(r.id, r.file);
    if (r.data.status === 'approved') problems.push(...approvedProblems(config, r, { files, lock, hashes }));
  }
  return problems;
}

// An approved rule's problems: an area entry naming no file, and (with `hashes`) its statement against the lock.
function approvedProblems(config, r, { files, lock, hashes }) {
  const problems = areaFiles(config, r.data.area, files).missing.map((glob) => `${r.file}: the area ${glob} names no file in the repository`);
  const lp = hashes && r.data.formal && RULE_ID.test(String(r.id)) ? lockProblem(config, r, lock) : null;
  return lp ? [...problems, `${r.file}: ${lp}`] : problems;
}

// The approved rules whose area any of `files` (paths, or globs such as a ticket's `owns`) touches.
export const rulesForFiles = (config, files, { status = 'approved' } = {}) =>
  readRules(config).filter((r) => r.data?.status === status && (r.data.area ?? []).some((glob) => files.some((f) => globsOverlap(f, glob))));

export const today = () => new Date().toISOString().slice(0, 10);
// One entry of a rule's history: who approved what, when.
export const historyEntry = (by, change, at = today()) => ({ at, by, change });
