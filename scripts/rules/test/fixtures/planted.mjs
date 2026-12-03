// The planted-bug runner every native kernel's attack suite shares (GEN-29: the hash lock, the cheat list and the
// planted-bug runner are shared, not copied per tool): the baseline passes through the factory's real gate, and each
// attack (a planted bug or cheat) fails the gate at the step it names. A tool's test file gives only its fixture and its
// attacks.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gateReport } from '../../lib/gate.mjs';

// Replaces `from` (a string or a pattern) with `to` in a file of the repository, failing when the attack does not apply.
export function edit(r, rel, from, to) {
  const text = r.read(rel);
  assert.ok(typeof from === 'string' ? text.includes(from) : from.test(text), `${rel}: the attack does not apply`);
  r.write(rel, text.replace(from, to));
}

// Commits the attack on a branch `change`, so the gate lists the change itself (no file list handed to it): what CI
// runs. The suite's gate reads `r.committed`.
export function committedChange(r, message) {
  r.sh('checkout', '-q', '-b', 'change');
  r.commit(message);
  r.committed = true;
}

// The gate's result as the runner reads it: passed, the step that failed (`surface` when only the surface check did),
// and the report.
export const gateRead = (out) => ({ passed: out.status === 'passed', step: out.results[0]?.surface && ['proved', 'not run'].includes(out.results[0].proof.status) ? 'surface' : out.results[0]?.proof.failed?.step, report: gateReport(out) });

// `repo(t)`: a fixture with the tool's rule approved and locked; `gate(r)`: the check on it; `read(out)`: its result as
// { passed, step, report } (gateRead for the rule gate; a kernel's own check gives its own); `attacks`: [name, step,
// (r) => plant, why?]: each must fail at `step`, its report matching `why`, else the tool's `reasons[name]`. Registers the baseline test (unless
// `baseline: false`) and one test per attack.
export function plantedSuite({ label, skip, repo, gate, attacks: rows, reasons = {}, timeout = 900_000, read = gateRead, baseline = true }) {
  const attacks = rows.map(([name, step, attack, why]) => [name, step, attack, why ?? reasons[name]]);
  if (baseline) test(`${label}: the rule gate runs the pack's own verifier on the shipped code; the baseline passes`, { skip, timeout }, async (t) => {
    const out = await gate(repo(t));
    assert.equal(out.status, 'passed', gateReport(out));
    assert.equal(out.results[0].diff, null, 'no differential test: the proof is about the code itself');
  });
  // Council round 6: a row with no reason passes on any failure at its step, an unrelated verifier error included.
  test(`${label}: every planted row names the reason it fails`, () => assert.deepEqual(attacks.filter(([, , , why]) => !(why instanceof RegExp)).map(([name]) => name), []));
  for (const [name, step, attack, why] of attacks) {
    test(`${label}: the gate rejects ${name} (at ${step})`, { skip, timeout }, async (t) => {
      const r = repo(t);
      attack(r);
      const out = read(await gate(r));
      assert.equal(out.passed, false, out.report);
      assert.equal(out.step, step, out.report);
      if (why) assert.match(out.report, why);
    });
  }
}
