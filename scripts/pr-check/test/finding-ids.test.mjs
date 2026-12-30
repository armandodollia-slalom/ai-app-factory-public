// The ids of a PR check's findings (loop.mjs findingIds): one id, one finding, over all the checks of a ticket.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findingIds, scoreRound } from '../lib/loop.mjs';

test('a new finding is numbered per critic, and names its check from the second check on', () => {
  const first = findingIds({ check: 1, round: 2 });
  assert.deepEqual([first.ofCritic('ACC', {}), first.ofCritic('ACC', {}), first.ofCritic('FLOW', {})], ['ACC-2-1', 'ACC-2-2', 'FLOW-2-1']);
  assert.equal(findingIds({ check: 3, round: 2 }).ofCritic('ACC', {}), 'ACC-C3-2-1');
});

test('a finding upheld before keeps its id once, for the critic that raised it', () => {
  const ids = findingIds({ check: 2, round: 1, earlier: [{ id: 'ACC-1-1', lens: 'acceptance' }, { id: 'FLOW-1-1', lens: 'flow' }] });
  assert.equal(ids.ofCritic('ACC', { id: 'ACC-1-1' }, 'acceptance'), 'ACC-1-1');
  assert.equal(ids.ofCritic('ACC', { id: 'ACC-1-1' }, 'acceptance'), 'ACC-C2-1-1', 'a second finding under that id is another one');
  assert.equal(ids.ofCritic('ACC', { id: 'FLOW-1-1' }, 'acceptance'), 'ACC-C2-1-2', 'the flow critic\'s');
  assert.equal(ids.ofCritic('ACC', { id: 'ACC-9-9' }, 'acceptance'), 'ACC-C2-1-3', 'an id nobody gave');
});

test('a gap the judge or the harness names is told apart by its check and round', () => {
  const name = (check, round) => findingIds({ check, round }).ofGap('flow-coverage-1');
  assert.deepEqual([name(1, 1), name(1, 2), name(2, 1)], ['flow-coverage-C1-1-1', 'flow-coverage-C1-2-1', 'flow-coverage-C2-1-1']);
  assert.equal(findingIds({ check: 2, round: 1 }).ofGap('flow-coverage-retry'), 'flow-coverage-retry-C2-1');
});

test('a gap still open keeps its id: the judge gives it again, the harness knows it by its ticket line', () => {
  const earlier = [{ id: 'flow-coverage-C1-1-1', lens: 'flow' }, { id: 'acceptance-criterion-C1-1-2', requirement: 'AC 2' }];
  const ids = findingIds({ check: 1, round: 2, earlier });
  assert.equal(ids.ofGap('flow-coverage-C1-1-1'), 'flow-coverage-C1-1-1');
  assert.equal(ids.ofGap('acceptance-criterion-1', [(f) => f.requirement === 'AC 2']), 'acceptance-criterion-C1-1-2');
  assert.equal(ids.ofGap('acceptance-criterion-2', [(f) => f.requirement === 'AC 2']), 'acceptance-criterion-C1-2-2', 'once');
});

test('an unmet ticket line keeps its id when the judge dismisses it, and when the critic words it another way', () => {
  const line = { id: 'acceptance-criterion-C1-1-2', lens: 'acceptance', requirement: 'AC 2: an expired coupon is rejected' };
  const openIds = (refs, { findings = [], rulings = [], earlier = [line] } = {}) => {
    const ids = findingIds({ check: 1, round: 2, earlier });
    for (const f of findings) assert.equal(ids.ofCritic('ACC', f, 'acceptance'), f.id);
    const coverage = { acceptance: { score: 6, coverage: refs.map((ref) => ({ ref, status: 'unmet' })) } };
    return scoreRound({ lenses: ['acceptance'], findings, rulings, coverage, judgeScore: 6, gapId: ids.ofGap }).upheld.map((f) => f.id);
  };
  assert.deepEqual(openIds([line.requirement], { findings: [{ ...line, severity: 'major', title: 't' }], rulings: [{ id: line.id, ruling: 'dismissed', reason: 'r' }] }), [line.id]);
  assert.deepEqual(openIds(['Another line', 'AC-2: expired coupons get a 400']), ['acceptance-criterion-C1-2-1', line.id]);
  assert.deepEqual(openIds(['AC 2: a used coupon is rejected', line.requirement]), ['acceptance-criterion-C1-2-1', line.id], 'two lines of one criterion stay apart');
  assert.deepEqual(openIds(['DEMO-4 AC 2: an expired coupon'], { earlier: [{ ...line, requirement: 'DEMO-3 AC 2: an expired coupon' }] }), ['acceptance-criterion-C1-2-1'], 'so do two tickets');
});
