import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { metricsFile } from '../../pipeline/lib/state.mjs';
import { describesUserError } from '../../pipeline/lib/user-errors.mjs';
import { appendJsonl } from '../../pipeline/lib/util.mjs';
import { followUpsGiven } from '../../pipeline/lib/council.mjs';
import { renderReport } from '../lib/report.mjs';
import { leftToPeople, openSetAside, setAsideRulings } from '../../pipeline/lib/set-aside.mjs';
import { scoreRound } from '../lib/loop.mjs';
import { followUpsOf } from '../pr-check.mjs';
import { refreshLeftToPeople } from '../../implement/lib/follow-ups.mjs';
import { followUpsSection, prCheckFollowUps } from '../../implement/lib/implement.mjs';
import { followUpsFromPrBody, handChecksFromPrBody, mergeEpicEvidence, renderEpicEvidence } from '../../board/lib/epics.mjs';

// Council C2: the judge dismissed a real, pre-existing 500 as belonging "in a follow-up bug", and nothing filed it.
const findings = [
  { id: 'FLOW-1-1', lens: 'flow', severity: 'minor', title: 'Pre-existing seed defect' },
  { id: 'FLOW-1-2', lens: 'flow', severity: 'major', title: 'Contract mismatch' },
  { id: 'STY-1-1', lens: 'style', severity: 'minor', title: 'nit' },
];
const rulings = [
  { id: 'FLOW-1-1', ruling: 'dismissed', reason: 'real, but the same on main', followUp: 'Move the id counter past the seeded ids' },
  { id: 'FLOW-1-2', ruling: 'upheld', severity: 'major', reason: 'r', fix: 'f' },
  { id: 'STY-1-1', ruling: 'dismissed', reason: 'not a convention here' },
];

test('a dismissal with a follow-up is kept as a follow-up; a plain dismissal is not', () => {
  const r = scoreRound({ lenses: ['flow', 'style'], findings, rulings });
  assert.deepEqual(r.followUps, [{ id: 'FLOW-1-1', lens: 'flow', title: 'Move the id counter past the seeded ids', reason: 'real, but the same on main' }]);
  assert.deepEqual(r.upheld.map((f) => f.id), ['FLOW-1-2']);
});

test('the PR check summary lists each follow-up once across rounds', () => {
  const u = { id: 'FLOW-1-1', lens: 'flow', title: 't', reason: 'r' };
  assert.deepEqual(followUpsOf([{ followUps: [u] }, { followUps: [u] }, {}]), [u]);
});

test('the PR body gets a Follow-ups section from the implementer and the PR check; the board reads it back', () => {
  const prc = { status: 'done', followUps: [{ id: 'FLOW-1-1', title: 'Move the id counter past the seeded ids', reason: 'same on main' }] };
  const section = followUpsSection([{ title: 'Handle concurrent duplicate creates', reason: 'race' }, ...prCheckFollowUps([prc, prc])]);
  assert.match(section, /^\n<!-- follow-ups:start -->\n## Follow-ups \(not in this PR\)\n\n- Handle concurrent duplicate creates \(race\)\n- Move the id counter past the seeded ids \(PR check before this PR FLOW-1-1: same on main\)\n<!-- follow-ups:end -->\n$/);
  assert.equal(followUpsSection([]), '');
  const body = `Implements B-1.\n${section}\nThe demo video is added below.\n\nCloses #3\n`;
  assert.equal(followUpsFromPrBody(body), '- Handle concurrent duplicate creates (race)\n- Move the id counter past the seeded ids (PR check before this PR FLOW-1-1: same on main)');
  assert.equal(followUpsFromPrBody('Implements B-1.'), '');
});

test('the epic evidence comment lists a group\'s follow-ups under its PR', () => {
  const data = mergeEpicEvidence({}, { group: { id: 'catalog', pr: 'https://x/pull/1', title: 'Catalog', tickets: ['B-1'], followUps: ['B-1: Move the id counter past the seeded ids'] } });
  const text = renderEpicEvidence({ board: { columns: {} } }, data);
  assert.match(text, /- `catalog` Catalog \(B-1\): \[pull request\]\(https:\/\/x\/pull\/1\)\n  - Follow-up to file: B-1: Move the id counter past the seeded ids/);
});

const run = () => {
  const config = { root: fs.mkdtempSync(path.join(os.tmpdir(), 'left-')), stateDir: '.factory/state', metricsDir: '.factory/metrics' };
  const round = (story, rec) => appendJsonl(metricsFile(config, 'council-rounds.jsonl'), [{ ts: new Date().toISOString(), story, stage: 'prCheck', round: 1, ...rec }]);
  return { config, round };
};

test('the body of a ticket\'s PR lists what every check of the run left to people, and what no judge ruled on', () => {
  const { config, round } = run();
  round('A-1', { ruled: { settled: [], upheld: [], followUps: [{ id: 'FLOW-1-1', title: 'Round totals', reason: 'same on main' }], handChecks: ['Open it in Excel.\nThe totals match.'] } });
  round('A-1', { ruled: { settled: [], upheld: [], followUps: [], handChecks: ['Print one'] } });
  round('A-1', { stage: 'testAutomation', setAside: [{ title: 'Seed data is stale', reason: 'seen after the last check', member: 'opus' }] });
  const body = refreshLeftToPeople(config, 'Implements A-1.', ['A-1']);
  assert.match(body, /\n## Check by hand\n\nThe factory could not check these\. A line can hold more than one check: tick it when all of them are done\.\n\n- \[ \] Open it in Excel\. The totals match\.\n- \[ \] Print one\n/);
  assert.match(body, /- Round totals \(PR check before this PR FLOW-1-1: same on main\)/);
  assert.match(body, /- Seed data is stale \(.*seen after the last check; set aside by opus \(testAutomation\), no judge ruled on it\)/);
  assert.equal(handChecksFromPrBody(body), '- [ ] Open it in Excel. The totals match.\n- [ ] Print one');
});

test('a later check brings both lists up to date, and leaves alone what a person ticked and what the writers listed', () => {
  const { config, round } = run();
  const refresh = (text) => refreshLeftToPeople(config, text, ['A-1']);
  round('A-1', { stage: 'pairUiVerify', setAside: [{ title: 'Box stays empty', reason: 'r', member: 'opus' }] });
  round('A-1', { ruled: { settled: [], upheld: [], followUps: [{ id: 'FLOW-1-1', title: 'Round totals', reason: 'old' }], handChecks: ['Print one'] } });
  const body = refresh(`Implements A-1.${followUpsSection([{ title: 'Slow admin page', reason: 'N+1' }])}`).replace('- [ ] Print one', '- [x] Print one');
  assert.match(body, /Box stays empty .*no judge ruled on it/);
  // A CI fixing round's check rules on it and names more.
  const [box] = openSetAside(config, ['A-1']);
  round('A-1', { ruled: { settled: [box.id], upheld: [], followUps: [{ id: 'FLOW-1-10', title: 'Sort by name', reason: 'old' }], handChecks: ['Print one', 'Open it in Excel'] } });
  const next = refresh(body);
  assert.equal(handChecksFromPrBody(next), '- [x] Print one\n- [ ] Open it in Excel');
  assert.deepEqual(followUpsFromPrBody(next).split('\n').map((l) => l.replace(/ \(.*/, '')), ['- Slow admin page', '- Round totals', '- Sort by name']);
  assert.match(next, /^Implements A-1\./);
  assert.equal(refresh(next), next, 'a second time changes nothing');
  assert.equal(refreshLeftToPeople(config, 'Implements B-1.', ['B-1']), 'Implements B-1.', 'nothing left to people: no section');
});

test('a refresh removes only what these records know: another machine\'s line stays, and a line break costs no line', () => {
  const { config, round } = run();
  round('A-1', { ruled: { settled: [], upheld: [], followUps: [], handChecks: [] } });
  const section = followUpsSection([{ title: 'Export hangs', reason: 'PR check before this PR ASIDE-0A1B2C3D:\nsame on main' }, { title: 'Minor finding', reason: 'not fixed' }, { title: 'Fixer note', reason: 'x' }]);
  const kept = followUpsFromPrBody(refreshLeftToPeople(config, `Implements A-1.${section}`, ['A-1'])).split('\n');
  assert.deepEqual(kept, ['- Export hangs (PR check before this PR ASIDE-0A1B2C3D: same on main)', '- Minor finding (not fixed)', '- Fixer note (x)']);
});

test('a line goes when these records settled its problem, whoever set it aside; a line that only mentions the problem stays', () => {
  const { config, round } = run();
  const line = (id) => ({ title: `Box ${id}`, reason: `PR check before this PR ${id}: old` });
  const note = { title: 'Rename the handler', reason: 'PR check STY-2-1: the fixer did not fix it: needs ASIDE-0A1B2C3D decided first' };
  // The round that set the first one aside is an epic journey's, under another key.
  round('A-1', { ruled: { settled: ['ASIDE-0A1B2C3D'], upheld: [], followUps: [], handChecks: [] } });
  round('A-1', { stage: 'pairUiVerify', setAside: [{ title: 'Panel empty', reason: 'r', member: 'opus' }] });
  const [panel] = openSetAside(config, ['A-1']);
  const next = refreshLeftToPeople(config, `Implements A-1.${followUpsSection([line('ASIDE-0A1B2C3D'), { title: 'Panel empty', reason: `PR check before this PR ${panel.id}: said before` }, note])}`, ['A-1']);
  const lines = followUpsFromPrBody(next).split('\n');
  assert.equal(lines.length, 2, next);
  assert.match(lines[0], /^- Rename the handler /);
  assert.match(lines[1], /^- Panel empty .*no judge ruled on it/, 'written again as the records have it');
});

test('a refresh reads a body a person edited: Windows line endings, an id another line mentions, a section of an earlier version', () => {
  const { config, round } = run();
  round('A-1', { ruled: { settled: [], upheld: [], followUps: [{ id: 'FLOW-1-1', title: 'Round totals', reason: 'old' }], handChecks: ['Print one', 'Sign out', 'Open it in Excel'] } });
  const hand = '<!-- check-by-hand:start -->\n## Check by hand\n\nThe factory could not check these.\n\n- [x] Print one\n- [x] Sign out\n<!-- check-by-hand:end -->';
  const old = '## Follow-ups (not in this PR)\n\n- Slow import (old, unlike FLOW-1-1)\n\nCloses #3';
  const next = refreshLeftToPeople(config, `Implements A-1.\n\n${old}\n\n${hand}`.replaceAll('\n', '\r\n'), ['A-1']);
  assert.equal(handChecksFromPrBody(next), '- [x] Print one\n- [x] Sign out\n- [ ] Open it in Excel');
  assert.deepEqual(followUpsFromPrBody(next).split('\n'), ['- Slow import (old, unlike FLOW-1-1)', '- Round totals (PR check before this PR FLOW-1-1: old)']);
  assert.equal(next.match(/## Follow-ups/g).length, 1);
  assert.match(next, /^Implements A-1\.\n\nCloses #3\n/);
  assert.equal(refreshLeftToPeople(config, next, ['A-1']), next);
});

test('follow-ups merged into one line stay one line when the lists are written again', () => {
  const { config, round } = run();
  const followUps = [{ id: 'FLOW-1-1', title: 'Round the totals of the cart', reason: 'old' }, { id: 'STY-1-1', title: 'Totals of the cart round wrong', reason: 'old' }];
  round('A-1', { ruled: { settled: [], upheld: [], followUps, handChecks: [] } });
  const body = `Implements A-1.${followUpsSection(prCheckFollowUps([{ followUps }]))}`;
  assert.match(followUpsFromPrBody(body), /^- Round the totals .*\(also raised as: Totals of the cart round wrong\)$/);
  assert.equal(followUpsFromPrBody(refreshLeftToPeople(config, body, ['A-1'])), followUpsFromPrBody(body));
});

// A real PR's list, before the judge saw what was listed already: four checks, each in up to four wordings.
const OLD_NAME = 'In a deployed environment, open an older or synced Excel document in the drawer and check that its File name ends in .xls or .xlsx. Then click Open in new tab and check that the file downloads under that name.';
const PREVIEW = 'In a deployed environment, open a saved .xlsx and a saved .xls document in the drawer, one of them a document just replaced with an Excel file. The preview should show the workbook and the spinner should clear.';
const DIALOGS = 'On Windows and macOS, click Browse & upload files in the Upload File(s) window, then the replace button in the edit drawer. Both dialogs should let you select .xls and .xlsx files along with jpg, jpeg, png, doc, docx and pdf.';
const DOWNLOAD = "In the drawer of a saved .xlsx document and of a saved .xls document, click 'Open in new tab', then open each downloaded file. Each should keep its original extension and open in Excel with no format warning.";
const TEN = [
  OLD_NAME,
  'In a deployed environment, upload a real report .xlsx file and a real .xls file, and click Open in new tab on each. Each file should download with its original extension and open in Excel.',
  PREVIEW,
  DIALOGS,
  'In a deployed environment, upload a real report file in .xlsx and an .xls file through Upload File(s), then open each saved document. The preview panel should show the spreadsheet, with no error message.',
  "In the Upload File(s) window click 'Browse & upload files', then in the edit drawer of an existing document click 'Replace file'. In both file dialogs, .xls and .xlsx files should be selectable along with jpg, jpeg, png, doc, docx and pdf.",
  DOWNLOAD,
  'In a deployed environment, open a saved .xlsx and a saved .xls document in the drawer and click Open in new tab on each. Each file should download with its original extension and open in Excel.',
  'Click Browse & upload files in the Upload File(s) window, then the replace button in the edit drawer. Both system dialogs should let you select .xls and .xlsx files along with jpg, jpeg, png, doc, docx and pdf.',
  'In a deployed environment, upload a real report .xlsx file and an .xls file in the Upload File(s) window, then open the preview of each. The upload should succeed and the preview should show the workbook.',
];
const handLines = (body) => handChecksFromPrBody(body).split('\n');
const startsWith = (lines, text) => lines.some((l) => l.startsWith(`- [ ] ${text}`));

test('ten checks by hand that say four things become a short list, and no wording is lost', () => {
  const { config, round } = run();
  const all = `Implements A-1.\n\n<!-- check-by-hand:start -->\n## Check by hand\n\n${TEN.map((c) => `- [ ] ${c}`).join('\n')}\n<!-- check-by-hand:end -->`;
  round('A-1', { ruled: { settled: [], upheld: [], followUps: [], handChecks: TEN } });
  for (const [what, body] of [['the records of a new PR', 'Implements A-1.'], ['a body written before', all]]) {
    const next = refreshLeftToPeople(config, body, ['A-1']);
    const lines = handLines(next);
    assert.ok(lines.length >= 4 && lines.length <= 6, `${what}: ${lines.length} lines\n${lines.join('\n')}`);
    for (const check of [OLD_NAME, PREVIEW, DIALOGS, DOWNLOAD]) assert.ok(startsWith(lines, check), `${what}: ${check}`);
    for (const check of TEN) assert.ok(next.includes(check), `${what}: ${check}`);
    assert.equal(refreshLeftToPeople(config, next, ['A-1']), next, `${what}: a second time changes nothing`);
  }
});

test('a check that only sounds like another is still there to be done, and a ticked line stays as the person left it', () => {
  const { config, round } = run();
  round('A-1', { ruled: { settled: [], upheld: [], followUps: [], handChecks: ['Sign in as an admin and open the sales report. The totals should show.', 'Sign in as a guest and open the sales report. The totals should show.'] } });
  const body = refreshLeftToPeople(config, 'Implements A-1.', ['A-1']);
  assert.match(handChecksFromPrBody(body), /^- \[ \] Sign in as an admin .*\(also raised as: Sign in as a guest and open the sales report\. The totals should show\.\)$/);
  const ticked = body.replace('- [ ]', '- [x]');
  round('A-1', { round: 2, ruled: { settled: [], upheld: [], followUps: [], handChecks: ['Sign in as an auditor and open the sales report. The totals should show.'] } });
  const lines = handLines(refreshLeftToPeople(config, ticked, ['A-1']));
  assert.deepEqual(lines, [handChecksFromPrBody(ticked), '- [ ] Sign in as an auditor and open the sales report. The totals should show.']);
});

test('a problem a judge upheld is asked again until a judge finds it fixed; a dismissed one is settled', () => {
  const { config, round } = run();
  const said = [{ title: 'Box stays empty', reason: 'r', member: 'opus' }, { title: 'Old rounding', reason: 'r', member: 'opus' }];
  round('A-1', { stage: 'pairUiVerify', setAside: said });
  const [box, rounding] = openSetAside(config, ['A-1']);
  assert.notEqual(box.id, rounding.id);
  // A check that dies after its ruling and before its fix: the record is all that is left.
  round('A-1', { ruled: { ...setAsideRulings([{ id: box.id, ruling: 'upheld' }, { id: rounding.id, ruling: 'dismissed' }, { id: 'FLOW-1-1', ruling: 'upheld' }]), followUps: [], handChecks: [] } });
  assert.deepEqual(openSetAside(config, ['A-1']).map((x) => [x.id, x.upheld]), [[box.id, true]]);
  assert.match(leftToPeople(config, ['A-1']).followUps[0].reason, /upheld by the PR check and not confirmed fixed/);
  round('A-1', { ruled: { ...setAsideRulings([{ id: box.id, ruling: 'dismissed' }]), followUps: [], handChecks: [] } });
  assert.deepEqual(openSetAside(config, ['A-1']), []);
});

test('a reviewer\'s follow-ups are read whatever shape it gave them', () => {
  assert.deepEqual(followUpsGiven({ followUps: ['The file never opens', { title: 'T', reason: 'why' }, { reason: 'only a reason' }, {}, null, 'none'] }), [{ title: 'The file never opens', reason: '' }, { title: 'T', reason: 'why' }, { title: 'only a reason', reason: '' }]);
  assert.deepEqual(followUpsGiven({ followUps: 'One thing' }), [{ title: 'One thing', reason: '' }]);
  for (const v of [{}, null, { followUps: 'none' }, { followUps: null }]) assert.deepEqual(followUpsGiven(v), []);
});

test('the report of a check lists its follow-ups and checks by hand', () => {
  const entry = { round: 1, score: 10, lensScores: {}, upheld: [], raised: 0, failedLenses: [], followUps: [{ id: 'FLOW-1-1', title: 'Round totals', reason: 'old' }], handChecks: [{ id: 'ASIDE-1', what: 'Print one' }] };
  const text = renderReport({ id: 'A-1', story: { key: 'A-1', title: 'T' }, tickets: [], branch: 'b', baseRef: 'main', baseRev: 'abc', video: { videos: [], unreadable: [] }, lenses: {} }, { verdict: 'PASS', history: [entry] });
  assert.match(text, /## Follow-ups \(not in this PR\)\n\n- FLOW-1-1: Round totals \(old\)[^]*## Check by hand\n\n- Print one/);
});

test('a screen that never stops loading is an error a user hits, whatever its reviewer called it', () => {
  const stuck = { id: 'FLOW-1-3', lens: 'flow', severity: 'minor', title: "The panel stays on 'Loading document...' after a replacement" };
  const r = scoreRound({ lenses: ['flow'], findings: [stuck], rulings: [{ id: 'FLOW-1-3', ruling: 'upheld', severity: 'minor', reason: 'seen in the browser' }] });
  assert.equal(r.upheld[0].severity, 'major');
  for (const stuckIn of ['The panel spins forever', 'The list never finishes loading', 'The row stays in its loading state', 'The page is stuck loading', 'The preview keeps loading forever']) assert.equal(describesUserError(stuckIn), true, stuckIn);
  for (const calm of ['The save button stays disabled while loading', 'The hook keeps two copies of the lazy-loading helper', 'The skeleton remains one pixel off during loading', 'The gallery keeps lazy loading in two places', 'The spec title remains vague about loading states']) assert.equal(describesUserError(calm), false, calm);
});
