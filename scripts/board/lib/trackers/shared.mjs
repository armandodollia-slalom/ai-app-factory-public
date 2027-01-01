// Shared pieces of the ticket tracker adapters (scripts/board/lib/trackers/): errors, `${ENV}` expansion,
// the factory's vocabulary (lanes, ticket types, triage fields) and how a repository maps it onto its
// tracker (`tracker.lanes`, `tracker.types`, `tracker.fields` in .factory/config.json).
//
// UnsupportedError and `${ENV}` expansion are the ones the code host layer uses
// (scripts/pipeline/lib/hosts/errors.mjs, scripts/pipeline/lib/env.mjs).
import { expandEnv as expandEnvShared } from '../../../pipeline/lib/env.mjs';
import { UnsupportedError } from '../../../pipeline/lib/hosts/errors.mjs';
import { defaultSettings } from '../../../pipeline/lib/settings.mjs';

// A method this tracker cannot support. The message says what to do instead; callers that can degrade
// catch it (`error instanceof UnsupportedError`, `error.name === 'UnsupportedError'` or `error.unsupported`).
export { UnsupportedError };

// A tracker request that failed. `code`: auth | not-found | rate-limit | refused (a content filter on the text) | http | network | config
// | scope (a write to a ticket outside the team's board, which the factory reads but never changes).
export class TrackerError extends Error {
  constructor(code, message, { status = null } = {}) {
    super(message);
    this.name = 'TrackerError';
    this.code = code;
    this.status = status;
  }
}

// "${NAME}" -> process.env.NAME (env.mjs, as in the metrics sink and the host token). A missing or empty
// variable is a TrackerError('config') that names it.
export function expandEnv(text, env = process.env, what = 'the tracker') {
  if (text == null) return text;
  try {
    return expandEnvShared(text, env, what, { emptyIsMissing: true });
  } catch (error) {
    throw new TrackerError('config', error.message);
  }
}

// The factory's lanes in board order, and the default names (board.columns).
export const LANES = ['backlog', 'ready', 'inProgress', 'testing', 'review', 'failed', 'done'];
export const TICKET_TYPES = ['epic', 'story', 'bug', 'spike'];
// Triage fields of the review gate: single-select levels and numbers.
export const SELECT_FIELDS = ['impact', 'complexity', 'fixRisk', 'severity'];
export const NUMBER_FIELDS = ['confidence', 'reopens'];
export const FIELD_DEFAULTS = defaultSettings().board.fields;
export const LEVELS = ['Low', 'Medium', 'High', 'Severe'];

// How a repository names each lane: `tracker.lanes` over `board.columns`. A lane is a status/column name or, on
// Jira, `{ label, status }`: that status with that label on the ticket (failed as In Progress plus a label).
export const isLabelledLane = (spec) => spec != null && typeof spec === 'object';
const statusOf = (spec) => (isLabelledLane(spec) ? spec.status : spec);
const labelOf = (spec) => (isLabelledLane(spec) ? spec.label : null);
function laneSpecs(config) {
  const specs = { ...(config.board?.columns ?? {}), ...(config.tracker?.lanes ?? {}) };
  const missing = LANES.filter((lane) => !specs[lane]);
  if (missing.length) {
    const defaults = defaultSettings().board.columns;
    for (const lane of missing) specs[lane] = defaults[lane];
  }
  return specs;
}

// The tracker's status/column names for the factory's lanes (a labelled lane's status).
export function laneNames(config) {
  return Object.fromEntries(Object.entries(laneSpecs(config)).map(([lane, spec]) => [lane, statusOf(spec)]));
}

// The label a lane adds to its status, or null for a plain status/column.
export const laneLabel = (config, lane) => labelOf(laneSpecs(config)[lane]);

// The factory lane of a tracker status/column name (case-insensitive) and the ticket's labels, or null. A labelled
// lane wins only when its label is on the ticket and its status matches; otherwise the first unlabelled lane whose
// status matches. A caller without the labels gets the unlabelled lane (In Progress, never failed).
export function laneOf(config, name, labels = []) {
  if (name == null) return null;
  const specs = laneSpecs(config);
  const lower = String(name).toLowerCase();
  const onStatus = LANES.filter((l) => String(statusOf(specs[l])).toLowerCase() === lower);
  return onStatus.find((l) => labelOf(specs[l]) && (labels ?? []).includes(labelOf(specs[l]))) ?? onStatus.find((l) => !labelOf(specs[l])) ?? null;
}

// The tracker's names for the factory's ticket types.
export function typeNames(config, defaults) {
  return { ...defaults, ...(config.tracker?.types ?? {}) };
}

// The factory type of a tracker type name.
export function typeOf(config, defaults, name) {
  const names = typeNames(config, defaults);
  const lower = String(name ?? '').toLowerCase();
  return TICKET_TYPES.find((t) => String(names[t]).toLowerCase() === lower) ?? null;
}

// The tracker's ids or names for the triage fields: `tracker.fields` over `board.fields`.
export const fieldNames = (config) => ({ ...FIELD_DEFAULTS, ...(config.board?.fields ?? {}), ...(config.tracker?.fields ?? {}) });

// Labels/tags carry the factory's own key on trackers whose native key differs (`factory-key-SHOP-3`).
export const KEY_LABEL_PREFIX = 'factory-key-';
export const keyLabel = (key) => `${KEY_LABEL_PREFIX}${key}`;
export const keyFromLabels = (labels) => (labels ?? []).find((l) => String(l).startsWith(KEY_LABEL_PREFIX))?.slice(KEY_LABEL_PREFIX.length) ?? null;

// Whether two texts differ in line endings and the blanks around them only.
const trimmed = (text) => String(text ?? '').replace(/\r\n/g, '\n').trim();
export const isSameText = (a, b) => trimmed(a) === trimmed(b);

// A filesystem- and branch-safe key: letters, digits and dashes (`AB#4521` -> `AB-4521`).
export const safeKey = (key) => String(key).replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');

// Factory story keys look like `SHOP-3`; epics and spikes `epic-<slug>` / `spike-<slug>`.
export const STORY_KEY = /^([A-Z][A-Z0-9]*-\d+):/;

// Hidden markers (`<!-- name:... -->`) the factory puts in comments and bodies. Trackers that cannot
// store HTML comments keep them elsewhere (an entity property, a delimited block) and put them back.
export const MARKER_LINE = /<!--[\s\S]*?-->/g;
export function splitMarkers(text) {
  const markers = String(text ?? '').match(MARKER_LINE) ?? [];
  const rest = String(text ?? '').replace(MARKER_LINE, '').replace(/\n{3,}/g, '\n\n').trimEnd();
  return { markers, text: rest };
}
// The lines of a text that are in no code block, and the fence of a block that is still open. A block ends at a fence at least
// as long as the one it began with, so a text with fences of its own (an escalation note) stays one block.
function readCode(text) {
  let open = null;
  const outside = String(text ?? '').replace(/\r\n/g, '\n').split('\n').filter((line) => {
    const [, fence, rest] = /^\s*(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    if (!open) {
      open = fence ?? null;
      return !fence;
    }
    if (fence?.startsWith(open) && !rest.trim()) open = null;
    return false;
  });
  return { outside, open };
}
export const linesOutsideCode = (text) => readCode(text).outside;
// An agent's text for a comment: a block it leaves open would hide all that follows.
export function withClosedCode(text) {
  const { open } = readCode(text);
  return open ? `${text}\n${open}` : text;
}
// A comment without the hidden marker lines it ends with, and those. The end of a marked section is not one of them.
export function splitEnd(body) {
  const lines = String(body ?? '').replace(/\r\n/g, '\n').split('\n');
  const from = lines.findLastIndex((l) => l.trim() && !/^<!-- (?!\S+:end -->).*-->\s*$/.test(l)) + 1;
  return { text: lines.slice(0, from).join('\n'), markers: lines.slice(from).filter((l) => l.trim()) };
}
export const joinMarkers = (text, markers) => (markers?.length ? `${String(text ?? '').trimEnd()}\n\n${markers.join('\n')}` : String(text ?? ''));

// The normalised ticket (contract): fills defaults so adapters stay small.
export function ticket(t) {
  return {
    id: t.id,
    number: t.id,
    key: t.key ?? null,
    type: t.type ?? null,
    title: t.title ?? '',
    body: t.body ?? null,
    state: t.state ?? 'open',
    stateReason: t.stateReason ?? null,
    labels: t.labels ?? [],
    assignees: t.assignees ?? [],
    parent: t.parent ?? null,
    blockedBy: t.blockedBy ?? [],
    url: t.url ?? null,
    updatedAt: t.updatedAt ?? null,
    meta: t.meta ?? null,
    raw: t.raw ?? null,
  };
}

// The flat board item shape the board stage uses (board.mjs listItems), from a normalised ticket. `inScope` is false
// for a ticket outside the team's board (Jira's board scope): the factory leaves it alone. `handsOff` is true for a status that belongs to people (no lane).
// `finished` is true for a status the tracker's own workflow counts as finished (the Done lane's own status too): board sync
// never moves a finished ticket that is outside Done.
export function boardItem(config, t, { itemId = t.id, lane = null, status = null, repo = null, fields = {}, inScope = true, handsOff = false, finished = false } = {}) {
  return {
    itemId,
    column: lane,
    lane,
    status,
    number: t.id,
    id: t.id,
    title: t.title,
    url: t.url,
    state: t.state === 'closed' ? 'CLOSED' : 'OPEN',
    repo,
    key: t.key,
    assignees: t.assignees,
    labels: t.labels,
    parent: t.parent,
    stateReason: t.stateReason,
    severity: fields.severity ?? null,
    fields,
    inScope,
    handsOff,
    finished,
    ticket: t,
  };
}

// A ticket id from the command line, for any tracker: a GitHub issue or Azure Boards work item number
// (`12`, `#12`, `AB#12`) becomes a number; a Jira key (`SHOP-7`) stays a string. null when empty.
export function ticketId(arg) {
  const text = String(arg ?? '').trim();
  if (!text) return null;
  const n = /^(?:#|AB#)?(\d+)$/i.exec(text);
  if (n) return Number(n[1]) || null;
  return /^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(text) ? text.toUpperCase() : null;
}
