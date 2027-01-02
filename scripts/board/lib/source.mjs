// Fetches board tickets (story, bug, epic, spike issues) into the local cache that every story reader
// uses (scripts/pipeline/lib/tickets.mjs):
//
//   .factory/state/board/<KEY>/story.md     the source Markdown, reconstructed from the issue body
//   .factory/state/board/<KEY>/meta.json    the issue (number, url, updatedAt, state), the body metadata
//   .factory/state/board/<KEY>/mockups/     mockups, downloaded from the assets branch at the pinned commit
//   .factory/state/board/<KEY>/files/       other attachments
//   .factory/state/board/<KEY>/history/     every story.md version seen, by story sha (for plan updates)
//   .factory/state/board/index.json         key -> issue number, so epics and spikes are found by key
//
// An unchanged issue (same updatedAt) is not downloaded again. Offline, the cache is used with a warning;
// a ticket that is neither cached nor on the board is a clear error.
import { writeText } from '../../pipeline/lib/redact.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { HUMAN_DECISIONS_FILE } from '../../pipeline/lib/human-decisions.mjs';
import { extractDecisions } from './escalation.mjs';
import { readJson, writeJson, sha, nowIso } from '../../pipeline/lib/util.mjs';
import { exec } from './assets.mjs';
import { legacyRoot, legacyTicket } from './legacy.mjs';
import { metaFor, parseBody, parseLegacyBody, sha256 } from './ticket-format.mjs';
import { notesOf, withNotes, withoutNotes } from '../../pipeline/lib/stories.mjs';
import { resetTrackers, trackerFor } from './trackers/index.mjs';
import { canonical } from './trackers/markdown.mjs';
import { setting } from '../../pipeline/lib/settings.mjs';

export class TicketError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const STORY_KEY = /^([A-Z][A-Z0-9]*-\d+):/;
export const ticketsRoot = (config) => path.resolve(config.root, config.tickets.dir);
export const ticketDir = (config, key) => path.join(ticketsRoot(config), key);
export const ticketFile = (config, key) => path.join(ticketDir(config, key), 'story.md');
export const readMeta = (config, key) => readJson(path.join(ticketDir(config, key), 'meta.json'), null);
const indexFile = (config) => path.join(ticketsRoot(config), 'index.json');
// Story sha used by test plans (`story-sha`): the same function as stories.mjs storySha.
const storySha = (text) => sha(text.replace(/\r\n/g, '\n'));
const ticketSha = (text) => sha(withoutNotes(text));

// A text as the tracker spells it (`*` for `-`, no bold around code): what it makes of it, until that stays the
// same. Blanks at the end of a line say nothing.
function spelledBy(tr, text) {
  const respell = tr.format.respell ?? canonical;
  let spelled = text;
  for (let next = respell(text), tries = 0; next !== spelled && tries < 5; next = respell(next), tries++) spelled = next;
  return spelled.replace(/[ \t]+$/gm, '');
}

// Whether `content`, the source as the tracker gives it back, is the story as it was fetched or published last. A tracker
// with a format of its own gives a text back in its own spelling, which is nobody's change.
export function isKnownSource(config, tr, key, content) {
  if (sha256(Buffer.from(content, 'utf8')) === readMeta(config, key).contentHash) return true;
  const known = knownSource(config, key);
  return !tr.traits?.blockBody && known != null && spelledBy(tr, known) === spelledBy(tr, content);
}

function knownSource(config, key) {
  const file = path.join(ticketDir(config, key), 'history', `${readMeta(config, key).storySha}.md`);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

// `local`, the cached story with notes that are not published yet, on `remote`, the story as the tracker has it now. Null
// when something else changed here, or when somebody changed the notes there. Notes the tracker has already, published from
// another checkout, are no change.
function withLocalNotes(config, tr, key, local, remote) {
  const known = knownSource(config, key);
  const notes = notesOf(local);
  const isSame = (part, a, b) => spelledBy(tr, part(a)) === spelledBy(tr, part(b));
  if (!notes || known == null || !isSame(withoutNotes, local, known)) return null;
  return !notesOf(remote) || [known, local].some((text) => isSame(notesOf, remote, text)) ? withNotes(remote, notes) : null;
}

export function cachedKeys(config) {
  const root = ticketsRoot(config);
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, 'meta.json')) && fs.existsSync(path.join(root, d.name, 'story.md')))
    .map((d) => d.name)
    .sort();
}

// A tracker runner tests inject (a fake gh); null: the configured tracker as it is.
const defaultGh = null;

// The board is reachable for this checkout: the tracker says so (a repository tracker: its repository is origin), and
// nobody switched it off (PIPELINE_BOARD=0, PIPELINE_TICKETS_OFFLINE=1).
export function boardAvailable(config, { run = exec } = {}) {
  return trackerFor(config).available({ run });
}
export const resetAvailability = () => resetTrackers();

const tracker = (config, gh) => (gh ? trackerFor(config, { gh }) : trackerFor(config));
const offline = (fn) => {
  try {
    return fn();
  } catch (error) {
    throw error instanceof TicketError ? error : new TicketError('offline', error.message);
  }
};
const summaryOf = (t) => ({ number: t.id, key: t.key, title: t.title, labels: t.labels, state: t.raw?.state ?? (t.state === 'closed' ? 'CLOSED' : 'OPEN'), updatedAt: t.updatedAt, url: t.url, ...(t.body != null ? { body: t.body, meta: t.meta } : {}) });

// Writes a ticket into the cache. `content`: the source text; `meta`: body metadata; `issue`: the issue
// summary (number, url, updatedAt, state, title, labels) or null for a local import.
export function writeTicket(config, key, { content, meta, issue = null, origin = 'board' }) {
  const dir = ticketDir(config, key);
  fs.mkdirSync(path.join(dir, 'history'), { recursive: true });
  writeText(path.join(dir, 'story.md'), content);
  writeText(path.join(dir, 'history', `${storySha(content)}.md`), content);
  // Plans are stamped with the notes-independent hash (pipeline/lib/stories.mjs ticketSha); keep the version under it too.
  writeText(path.join(dir, 'history', `${ticketSha(content)}.md`), content);
  const contentHash = sha256(Buffer.from(content, 'utf8'));
  writeJson(path.join(dir, 'meta.json'), { ...meta, key, contentHash, storySha: storySha(content), issue, origin, fetchedAt: nowIso() });
  const index = readJson(indexFile(config), { issues: {} });
  if (issue) {
    index.issues[key] = { number: issue.number, url: issue.url, updatedAt: issue.updatedAt };
    writeJson(indexFile(config), index);
  }
  return dir;
}

// Every ticket of the tracker: number (the tracker's id), title, labels, state, updatedAt, url (no bodies).
export function listIssues(config, { gh = defaultGh } = {}) {
  return offline(() => tracker(config, gh).tickets.list()).map((t) => {
    const s = summaryOf(t);
    // A tracker whose keys come from titles and bodies (keyOfIssue) does not name them; the others do.
    if (tracker(config, gh).traits?.keyFromTitle) delete s.key;
    return s;
  });
}

export function viewIssue(config, number, { gh = defaultGh } = {}) {
  const tr = tracker(config, gh);
  const t = offline(() => (tr.tickets.view ?? tr.tickets.get)(number));
  if (!t) throw new TicketError('missing', `ticket ${number} not found`);
  const s = summaryOf(t);
  if (tr.traits?.keyFromTitle) delete s.key;
  return { ...s, body: t.body ?? '', meta: t.meta };
}

// The key an issue stands for: the story key in its title, else the key in its body metadata (epics,
// spikes), else (pre-migration epics) the epic file its body links.
export function keyOfIssue(issue) {
  if (issue.key) return issue.key;
  const fromTitle = STORY_KEY.exec(issue.title ?? '')?.[1];
  if (fromTitle) return fromTitle;
  if (issue.body == null) return null;
  const parsed = safeParse(issue.body);
  if (parsed?.meta?.key) return parsed.meta.key;
  return /\*\*Epic file:\*\*\s*\[`(?:[^`]*\/)?(epic-[\w-]+)\.md`\]/.exec(issue.body)?.[1] ?? null;
}

function safeParse(body) {
  try {
    return parseBody(body);
  } catch {
    return null;
  }
}

// key -> issue summary for every board issue. Story keys come from titles; epics and spikes from their
// bodies (looked up once, then remembered in index.json by issue number).
export function issueIndex(config, { gh = defaultGh } = {}) {
  const saved = readJson(indexFile(config), { issues: {} });
  const byNumber = new Map(Object.entries(saved.issues).map(([k, v]) => [v.number, k]));
  const map = new Map();
  for (const issue of listIssues(config, { gh })) {
    let key = keyOfIssue(issue);
    if (!key && byNumber.has(issue.number)) key = byNumber.get(issue.number);
    if (!key && (issue.labels.includes('epic') || issue.labels.includes('spike'))) {
      const full = viewIssue(config, issue.number, { gh });
      key = keyOfIssue(full);
      if (key) {
        saved.issues[key] = { number: issue.number, url: issue.url, updatedAt: null };
        issue.body = full.body;
      }
    }
    if (key) map.set(key, issue);
  }
  writeJson(indexFile(config), saved);
  return map;
}

// Reconstructs the source of an issue: inline text, a spilled asset, or (before migration) a best-effort
// reading of the old body. Returns { content, meta, legacy, edited }.
export function sourceOfIssue(config, issue, key, { run = exec, gh = defaultGh } = {}) {
  const tr = tracker(config, gh);
  // A tracker with its own body codec (Jira's ADF, Azure Boards' HTML); the block format with spilled assets otherwise.
  if (!tr.traits?.blockBody) {
    const parsed = tr.format.parse({ ...issue, key, id: issue.number });
    if (parsed.legacy) {
      const type = issue.labels.includes(setting(config, 'board.epicLabel')) ? 'epic' : issue.labels.includes(setting(config, 'board.spikeLabel')) ? 'spike' : issue.labels.includes('bug') || key.startsWith('BUG-') ? 'bug' : 'story';
      return { content: parsed.content, meta: { ...metaFor({ key, type, title: issue.title, slug: null }, parsed.content), native: true }, legacy: false, edited: false };
    }
    return { content: parsed.content, meta: parsed.meta, legacy: false, edited: parsed.edited };
  }
  const parsed = parseBody(issue.body);
  if (parsed.legacy) {
    const content = parseLegacyBody(issue.body, issue.title);
    const type = issue.labels.includes('epic') ? 'epic' : issue.labels.includes('spike') ? 'spike' : issue.labels.includes('bug') || key.startsWith('BUG-') ? 'bug' : 'story';
    return { content, meta: { ...metaFor({ key, type, title: issue.title, slug: null }, content), legacy: true }, legacy: true, edited: false };
  }
  if (parsed.spilled) {
    const data = tracker(config, gh).format.assets.read(parsed.meta.assets.commit, parsed.spilled, { run });
    if (sha256(data) !== parsed.meta.sourceHash) throw new TicketError('corrupt', `${key}: spilled source ${parsed.spilled} does not match its sha256`);
    return { content: data.toString('utf8'), meta: parsed.meta, legacy: false, edited: false };
  }
  return { content: parsed.content, meta: parsed.meta, legacy: false, edited: parsed.edited };
}

// The `## Decisions` a human recorded on the issue (escalation.mjs) go next to the cached story as
// decisions.md, which the agents' prompts include as binding requirements; none removes the file.
export function writeDecisionsFile(dir, body) {
  const file = path.join(dir, HUMAN_DECISIONS_FILE);
  const text = extractDecisions(body);
  if (text) writeText(file, `${text}\n`);
  else fs.rmSync(file, { force: true });
}

const issueSummary = (i) => ({ number: i.number, url: i.url, updatedAt: i.updatedAt, state: i.state, ...(i.stateReason ? { stateReason: i.stateReason } : {}), title: i.title, labels: i.labels });

// Fetches tickets by key into the cache. Returns one result per key:
// { key, status: fetched | unchanged | offline-cache | legacy-local | missing | error, message }.
// Options: refresh (ignore updatedAt), gh/run (injected runners), log.
export function fetchTickets(config, keys, { refresh = false, gh = defaultGh, run = exec, log = () => {}, index = null } = {}) {
  const results = [];
  let map = index;
  if (!map) {
    try {
      map = issueIndex(config, { gh });
    } catch (error) {
      for (const key of keys) {
        if (readMeta(config, key) && fs.existsSync(ticketFile(config, key))) {
          log(`warning: ${tracker(config, gh).label} unreachable (${error.message.split('\n')[0]}); using the cached ${key} from ${readMeta(config, key).fetchedAt}`);
          results.push({ key, status: 'offline-cache', message: error.message });
        } else results.push({ key, status: 'error', message: `cannot reach ${tracker(config, gh).label} to fetch ${key} and it is not cached: ${error.message}` });
      }
      return results;
    }
  }
  for (const key of keys) {
    const summary = map.get(key);
    if (!summary) {
      results.push({ key, status: 'missing', message: `${key} has no ${tracker(config, gh).traits?.ticketNoun ?? 'ticket'} on ${config.tickets?.repo ?? config.tracker?.project}. Create it with \`node scripts/board/board.mjs new\`, or migrate the local files with \`board migrate --apply\`.` });
      continue;
    }
    const cached = readMeta(config, key);
    if (!refresh && cached?.issue?.updatedAt === summary.updatedAt && fs.existsSync(ticketFile(config, key)) && !cached.legacy) {
      results.push({ key, status: 'unchanged' });
      continue;
    }
    try {
      const issue = summary.body != null ? summary : viewIssue(config, summary.number, { gh });
      const src = sourceOfIssue(config, issue, key, { run, gh });
      // Before migration, the local legacy file is the better copy of an old-format issue.
      if (src.legacy && legacyRoot(config)) {
        const local = importLegacy(config, key, { issue: issueSummary(issue) });
        if (local) {
          results.push({ key, status: 'legacy-local', message: `${key}: the issue is not migrated yet; using the local file` });
          continue;
        }
      }
      // Local edits to the cached story are never overwritten silently. Notes that are not published yet go on the story as
      // it is now. Any other edit is a conflict when the issue changed too, until someone publishes the local copy or
      // discards it with --refresh.
      const tr = tracker(config, gh);
      const local = fs.existsSync(ticketFile(config, key)) ? fs.readFileSync(ticketFile(config, key), 'utf8') : null;
      const isEdited = local != null && cached && sha256(Buffer.from(local, 'utf8')) !== cached.contentHash;
      // Comments, labels and answers are no change of the story.
      if (isEdited && !refresh && isKnownSource(config, tr, key, src.content)) {
        writeJson(path.join(ticketDir(config, key), 'meta.json'), { ...cached, issue: issueSummary(issue) });
        writeDecisionsFile(ticketDir(config, key), issue.body);
        results.push({ key, status: 'unchanged' });
        continue;
      }
      const noted = isEdited ? withLocalNotes(config, tr, key, local, src.content) : null;
      if (isEdited && noted == null) {
        const file = path.relative(config.root, ticketFile(config, key));
        const message = refresh ? `${key}: ${tr.label}'s text replaces the unpublished local edits in ${file}` : `${key} changed on ${tr.label} and has unpublished local edits in ${file}; keeping the local copy (\`board publish ${key} --force\` overwrites ${tr.label}'s text, --refresh takes it)`;
        log(`warning: ${message}`);
        if (!refresh) {
          results.push({ key, status: 'conflict', message });
          continue;
        }
      }
      writeTicket(config, key, { content: src.content, meta: { ...src.meta, edited: src.edited }, issue: issueSummary(issue) });
      if (noted != null) writeText(ticketFile(config, key), noted);
      const dir = ticketDir(config, key);
      writeDecisionsFile(dir, issue.body);
      // Assets on the repository's assets branch (a tracker with format.assets), or attachments on the ticket.
      if (src.meta.assets?.files?.length && (!tr.format?.assets || (src.meta.assets.tracker && src.meta.assets.tracker !== tr.type))) downloadAttachments(tr, summary.number, src.meta.assets, dir);
      else if (src.meta.assets?.files?.length) {
        tr.format.assets.download(src.meta.assets, path.join(dir, 'mockups'), { run, filter: (f) => f.kind === 'mockup' });
        tr.format.assets.download(src.meta.assets, path.join(dir, 'files'), { run, filter: (f) => f.kind === 'file' });
      }
      results.push({ key, status: 'fetched', message: src.edited ? `edited on ${tracker(config, gh).label ?? 'the tracker'} since migration` : undefined });
    } catch (error) {
      if (cached && fs.existsSync(ticketFile(config, key))) {
        log(`warning: could not refresh ${key} (${error.message.split('\n')[0]}); using the cached copy`);
        results.push({ key, status: 'offline-cache', message: error.message });
      } else results.push({ key, status: 'error', message: error.message });
    }
  }
  return results;
}

// Mockups and files of a ticket on a tracker that keeps them as attachments (Jira, Azure Boards): the
// manifest names each file's attachment; every download is checked by sha256.
export function downloadAttachments(tr, id, assets, dir) {
  const have = tr.tickets.attachments(id);
  for (const f of assets.files) {
    const att = have.find((a) => String(a.id) === String(f.attachment) || a.name === f.attachmentName);
    if (!att) throw new TicketError('corrupt', `attachment ${f.name} is missing on ticket ${id}`);
    const target = path.join(dir, f.kind === 'mockup' ? 'mockups' : 'files', f.name);
    if (fs.existsSync(target) && sha256(fs.readFileSync(target)) === f.sha256) continue;
    const data = tr.tickets.download(att);
    if (f.sha256 && sha256(data) !== f.sha256) throw new TicketError('corrupt', `attachment ${f.name} does not match its sha256`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    writeText(target, data);
  }
}

// The keys of an epic's tickets: its children on the tracker (sub-issues on GitHub).
export function epicChildren(config, epicKey, { gh = defaultGh, index = null } = {}) {
  const map = index ?? issueIndex(config, { gh });
  const epic = map.get(epicKey);
  if (!epic) throw new TicketError('missing', `epic ${epicKey} has no ticket on ${config.tickets?.repo ?? config.tracker?.project}`);
  const numbers = new Set(offline(() => tracker(config, gh).tickets.children(epic.number)).map((n) => n.id));
  return [...map.entries()].filter(([, i]) => numbers.has(i.number)).map(([k]) => k);
}

// Imports a ticket from the legacy folder into the cache (until the folder is deleted).
export function importLegacy(config, key, { issue = null } = {}) {
  const t = legacyTicket(config, key);
  if (!t) return null;
  const meta = metaFor(t, t.text, { assets: { repo: config.tickets.repo, branch: null, commit: null, files: t.assets.map(({ path: p, name, kind, sha256: h, size }) => ({ path: p, name, kind, sha256: h, size })) } });
  const dir = writeTicket(config, key, { content: t.text, meta, issue, origin: 'local' });
  const root = legacyRoot(config);
  for (const a of t.assets) {
    const target = path.join(dir, a.kind === 'mockup' ? 'mockups' : 'files', a.name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, a.source), target);
  }
  return dir;
}

// Previous versions of a story by story sha: the local history first, then the issue's edit history.
export function storyVersion(config, key, storyShaWanted, { gh = defaultGh } = {}) {
  const file = path.join(ticketDir(config, key), 'history', `${storyShaWanted}.md`);
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
  const meta = readMeta(config, key);
  if (!meta?.issue?.number || !boardAvailable(config)) return null;
  try {
    const tr = tracker(config, gh);
    for (const body of tr.tickets.history(meta.issue.number)) {
      const parsed = tr.traits?.blockBody ? safeParse(body) : tr.format.parse({ body, meta, key, title: meta.title });
      if (parsed?.content != null && (storySha(parsed.content) === storyShaWanted || ticketSha(parsed.content) === storyShaWanted)) {
        writeText(file, parsed.content);
        return parsed.content;
      }
    }
  } catch {
    // no edit history available
  }
  return null;
}
