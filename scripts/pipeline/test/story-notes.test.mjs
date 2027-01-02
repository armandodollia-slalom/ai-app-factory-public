// The `## Implementation Notes` of a ticket: where they end, and what stays the ticket's.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NOTES_END, notesOf, ticketSha, withNotes, withoutNotes } from '../lib/stories.mjs';

const STORY = '# SHOP-1: Limit\n\nThe limit is 5.\n';
const NOTES = `## Implementation Notes\n\n- one\n\n${NOTES_END}\n`;

test('the notes end at their last line or at the next heading; what stands below them is the ticket\'s', () => {
  assert.equal(withoutNotes(`${STORY}\n${NOTES}`), STORY);
  assert.equal(ticketSha(`${STORY}\n${NOTES}`), ticketSha(STORY), 'notes do not make a test plan stale');
  assert.equal(withoutNotes(`${STORY}\n${NOTES}\nAnd CSV.\n`), `${STORY}\nAnd CSV.\n`);
  assert.equal(withoutNotes(`${STORY}\n## Implementation Notes\n\n- one\n\n## More\n\nAnd CSV.\n`), `${STORY}\n## More\n\nAnd CSV.\n`);
  assert.equal(withoutNotes(`${STORY}\n${NOTES}\nAnd CSV.\n\n## Implementation Notes\n\n- a second run\n`), `${STORY}\nAnd CSV.\n`);
});

test('what somebody types on the line that ends the notes is the ticket\'s, in italics or not', () => {
  const typed = (line) => `${STORY}\n${NOTES.replace(NOTES_END, line)}`;
  for (const [line, theirs] of [[`${NOTES_END} And CSV.`, 'And CSV.'], [NOTES_END.replace(/_$/, ' And CSV._'), '_And CSV._'], [`${NOTES_END}\n_And CSV._`, '_And CSV._']]) {
    assert.equal(withoutNotes(typed(line)), `${STORY}\n${theirs}\n`, line);
    assert.equal(notesOf(typed(line)), NOTES);
    assert.equal(withNotes(typed(line), NOTES), `${STORY}\n${NOTES}\n${theirs}\n`);
  }
  assert.equal(withoutNotes(typed(NOTES_END.replace(/_$/, ' _'))), STORY, 'only a space is no text');
  assert.match(notesOf(typed(NOTES_END.replace('. ', '. And CSV. '))), /And CSV/, 'words inside the line change the notes');
});

test('notes get the line that ends them, and take the place of the ones a ticket has', () => {
  const open = `${STORY}\n## Implementation Notes\n\n- one\n`;
  assert.equal(notesOf(open), NOTES);
  assert.equal(notesOf(STORY), '');
  assert.equal(withNotes(STORY, NOTES), `${STORY}\n${NOTES}`);
  const two = NOTES.replace('one', 'two');
  assert.equal(withNotes(`${STORY}\n${NOTES}\nAnd CSV.\n\n## More\n\nx\n`, two), `${STORY}\n${two}\nAnd CSV.\n\n## More\n\nx\n`);
  assert.equal(withNotes(`${STORY}\n${NOTES}\nAnd CSV.\n\n${NOTES}`, two), `${STORY}\n${two}\nAnd CSV.\n`, 'two sections become one');
  assert.equal(notesOf(NOTES.replaceAll('_', '*')), NOTES, 'in the other spelling of italics');
  assert.equal(withNotes(withNotes(open, notesOf(open)), NOTES), `${STORY}\n${NOTES}`, 'the line is there once');
  for (const spaced of [`${STORY}\n\n${NOTES}\n## More\n\nx\n`, `${STORY}${NOTES}    indented\n`, `${STORY}${NOTES}\nno line end`]) assert.equal(ticketSha(withNotes(spaced, two)), ticketSha(spaced), 'a publish does not make a test plan stale');
});
