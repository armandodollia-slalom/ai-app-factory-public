// The story draft's format check (GEN-28), by the harness, not a model: the draft must parse with the board's ticket
// format (it is published to the issue body between the source markers, and read back exactly) and have the required
// sections of docs/ai-pipeline/writing-stories.md. Each problem is a blocking finding of the council's round, whatever
// the members scored.
import { blockersOf } from '../../implement/lib/batch.mjs';
import { parseBody, renderBody } from '../../board/lib/ticket-format.mjs';

export const REQUIRED_SECTIONS = ['User Story', 'Outputs', 'Acceptance Criteria'];
const H1 = /^#\s+(.+)$/m;
const section = (text, name) => new RegExp(`^##\\s+${name}\\s*$([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, 'm').exec(text)?.[1] ?? null;
const GWT = /\*\*Given\*\*[\s\S]*\*\*When\*\*[\s\S]*\*\*Then\*\*/;

// The numbered criteria of the Acceptance Criteria section: [{ n, text }], a criterion's continuation lines joined.
export function criteria(text) {
  const body = section(text, 'Acceptance Criteria') ?? '';
  const out = [];
  for (const line of body.split('\n')) {
    const m = /^\s*(\d+)\.\s+(.*)$/.exec(line);
    if (m) out.push({ n: Number(m[1]), text: m[2] });
    else if (out.length && line.trim()) out.at(-1).text += ` ${line.trim()}`;
  }
  return out;
}

// The title's problems: the key, and the `[FE ...]` or `[BE ...]` tag.
function titleProblems(text, key) {
  const title = H1.exec(text)?.[1]?.trim();
  if (!title) return ['the draft has no "# <KEY>: [FE ...] <title>" heading'];
  return [...(title.startsWith(`${key}:`) ? [] : [`the title must start with the key: "# ${key}: ..."`]), ...(/\[(FE|BE)\b[^\]]*\]/.test(title) ? [] : ['the title must say [FE ...] or [BE ...]'])];
}

function blockedByProblems(text, key) {
  const line = /^[ \t]*[*-]?[ \t]*\*\*Blocked by:?\*\*:?(.*)$/im.exec(text)?.[1];
  if (line === undefined) return [];
  return /^\s*none\.?\s*$/i.test(line) || blockersOf(text, key).length ? [] : ['the **Blocked by:** line names no ticket key (write keys such as SHOP-1, SHOP-2, or None)'];
}

// Every Open Question must be answered with a recommendation: `(answer: ...)` on its bullet.
function openQuestionProblems(text) {
  const body = section(text, 'Open Questions');
  if (!body) return [];
  return body.split('\n').filter((l) => /^\s*[*-]\s+\S/.test(l) && !/\(answer:\s*\S/.test(l) && !/^\s*[*-]\s+none\.?\s*$/i.test(l)).map((l) => `the open question "${l.replace(/^\s*[*-]\s+/, '').slice(0, 80)}" has no answer with a recommendation ("(answer: ...)")`);
}

// The draft as the board publishes it and reads it back: a draft that does not survive the round trip cannot be the
// issue body.
function ticketFormatProblems(text, key) {
  try {
    const { body } = renderBody({ key, type: 'story', title: H1.exec(text)?.[1]?.trim() ?? key, slug: key, source: null, parent: null, blockedBy: blockersOf(text, key), text }, text);
    return parseBody(body).content === text ? [] : ["the draft does not read back unchanged through the board's ticket format"];
  } catch (error) {
    return [`the draft does not parse with the board's ticket format: ${error.message}`];
  }
}

// Every problem of the draft, each a sentence naming the section or the criterion.
export function formatProblems(text, key) {
  const missing = REQUIRED_SECTIONS.filter((s) => section(text, s) === null).map((s) => `the required section "## ${s}" is missing`);
  const list = criteria(text);
  const notGwt = list.filter((c) => !GWT.test(c.text)).map((c) => `acceptance criterion ${c.n} is not a Given / When / Then: "${c.text.slice(0, 80)}"`);
  const none = section(text, 'Acceptance Criteria') !== null && !list.length ? ['the Acceptance Criteria section has no numbered criterion'] : [];
  return [...titleProblems(text, key), ...missing, ...none, ...notGwt, ...blockedByProblems(text, key), ...openQuestionProblems(text), ...ticketFormatProblems(text, key)];
}
