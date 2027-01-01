// Human decisions: a human's answers to the escalation questions of a ticket that ended Failed
// (scripts/board/lib/escalation.mjs). They are recorded under `## Decisions` in the issue body; `board fetch`
// writes them next to the cached story as decisions.md, and every agent prompt of a re-run includes them as
// binding requirements. See docs/ai-pipeline/escalations.md.
import fs from 'node:fs';
import path from 'node:path';

export const HUMAN_DECISIONS_FILE = 'decisions.md';
// The approved business rules of the ticket's area (GEN-22, written by the question round): the owner's too, so every
// agent gets them with the decisions, and breaking one is a blocking finding.
export const AREA_RULES_FILE = 'rules.md';
// The files beside a cached ticket that follow the issue and the rule store, refreshed on every run.
export const TICKET_FILES = [HUMAN_DECISIONS_FILE, AREA_RULES_FILE];

const readBeside = (storyFile, name) => {
  try {
    return fs.readFileSync(path.join(path.dirname(storyFile), name), 'utf8').trim();
  } catch {
    return '';
  }
};

// The decisions next to a story file (a cached ticket's story.md), with the area's approved rules, or null.
export function readDecisions(storyFile) {
  if (!storyFile) return null;
  return TICKET_FILES.map((name) => readBeside(storyFile, name)).filter(Boolean).join('\n\n') || null;
}

// The decisions of several tickets, each under its key, for an agent whose work covers them all. `tickets`: [{ key, file }].
export function decisionsOf(tickets) {
  const all = tickets.map(({ key, file }) => [key, readDecisions(file)]).filter(([, text]) => text);
  return all.map(([key, text]) => `#### ${key}\n\n${text}`).join('\n\n') || null;
}

const ROLE = {
  implement: 'Build what they decide. Where a decision and the story differ, the decision wins; say so in your Implementation Notes. Do not reopen or second-guess a decision.',
  verify: 'Hold the work to them: code that contradicts a decision is a blocking finding (quote the decision). Do not reopen a decision or raise a finding that asks for the opposite.',
  fv: 'Test the behavior they decide: a case or test that contradicts a decision is wrong. Report implementation behavior that contradicts a decision as a product bug. Do not reopen a decision.',
};

// The prompt block for a role (implement | verify | fv): an array of lines, empty without decisions.
export function decisionsBlock(text, role = 'implement') {
  if (!text) return [];
  return ['', '### Human decisions (binding requirements)', '', `A human answered the questions of an earlier run of this ticket. These answers are requirements, like the story's acceptance criteria. ${ROLE[role] ?? ROLE.implement}`, '', `\`\`\`\`markdown\n${String(text).trim().replace(/````/g, '` ` ` `')}\n\`\`\`\``];
}
