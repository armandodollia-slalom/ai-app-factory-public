// SOL-04: a native verifier's rule through the production path, not handwritten locks: proposed, formalised by the
// formalising step (a fake formaliser writes the statement, open proofs, the rule's check and native.json), shown in a
// story review, approved by the owner (the reviewed hash locked, the check moved into the rule's adapter), proved by a
// fake prover, then checked by the real gate. Each test file passes its kernel's files.
import path from 'node:path';
import assert from 'node:assert/strict';
import { parseEscalationMarker } from '../../../board/lib/escalation.mjs';
import { storyReviewComment } from '../../../story/lib/review.mjs';
import { formalise, readPending } from '../../lib/formalise.mjs';
import { gateReport, rulesGate } from '../../lib/gate.mjs';
import { KERNELS, NATIVE_FILE, STATE_FILE } from '../../lib/kernels.mjs';
import { approveRule } from '../../lib/review.mjs';
import { findRule, readLock, storeProblems } from '../../lib/store.mjs';
import { fakeLsp, tempRepo, writeRuleFile } from './repo.mjs';

// `files`: { code: [path, text], spec, openProofs, proofs, adapter: { name: text } }; `home`: the toolchain folder;
// `pack` and `symbol`: the language server the surface check runs (the fake one) and the state field the rule guards.
export async function nativeChain(t, tool, { home, files, area, pack, symbol }) {
  const k = KERNELS[tool];
  const r = tempRepo(t, { rules: { enabled: true, toolchains: { [tool]: home } }, lsp: { servers: [fakeLsp(pack)] } });
  r.write(files.code[0], files.code[1]);
  writeRuleFile(r, 'RULE-1', { status: 'proposed', area, approvedBy: undefined, approvedAt: undefined }, 'A cancelled order never becomes paid.');
  const config = r.config();
  config.project = { ...config.project, languages: [] };
  const pending = 'rules/RULE-1/pending';
  const run = async () => {
    r.write(`${pending}/${k.spec}`, files.spec);
    r.write(`${pending}/${k.proofs}`, files.openProofs);
    for (const [name, text] of Object.entries(files.adapter)) r.write(`${pending}/adapter/${name}`, text);
    r.write(`${pending}/adapter/${NATIVE_FILE}`, JSON.stringify({ code: files.code[0] }));
    r.write(`${pending}/${STATE_FILE}`, JSON.stringify([{ file: files.code[0], symbol }]));
    r.write(`${pending}/readback.json`, JSON.stringify({ readBack: 'A cancelled order stays cancelled whatever is paid.', assumptions: [] }));
    return { ok: true, output: `AGENT_RESULT: {"spec": "${k.spec}"}` };
  };
  const formal = await formalise(config, findRule(config, 'RULE-1'), { run });
  assert.equal(formal.status, 'formalised', JSON.stringify(formal.problems));
  const rule = findRule(config, 'RULE-1');
  const body = storyReviewComment({ key: 'SHOP-1', round: 1, draft: '# SHOP-1: x\n', summary: 'none', items: [{ id: 'RULE-1', action: 'new', title: rule.data.title, text: rule.text, pending: readPending(config, 'RULE-1'), proof: { status: 'open' } }], questions: [], council: { passed: true, score: 10, rounds: 1, members: [], findings: [] } });
  assert.equal(approveRule(config, parseEscalationMarker(body).rules[0], { by: 'owner', at: '2026-11-25T10:00:00Z', ref: 'SHOP-1' }), null);
  assert.equal(readLock(config)['RULE-1'].hash, formal.pending.hash, 'the reviewed hash is locked');
  assert.equal(r.read(`rules/RULE-1/adapter/${NATIVE_FILE}`), JSON.stringify({ code: files.code[0] }), 'the check is the rule\'s locked adapter');
  assert.equal(r.read(path.posix.join(path.posix.dirname(files.code[0]), k.spec)), files.spec, 'the approval writes the shipped code\'s run-time copy of the statement');
  assert.deepEqual(storeProblems(config), []);
  // The prover's proofs (outside the hash), then a change to the shipped code goes through the real gate.
  r.write(`rules/RULE-1/formal/${k.proofs}`, files.proofs);
  r.commit('rule approved and proved');
  r.sh('checkout', '-q', '-b', 'change');
  r.write(files.code[0], `${r.read(files.code[0])}\n`);
  r.commit('touch');
  const out = await rulesGate(config, { base: 'main' });
  assert.equal(out.status, 'passed', gateReport(out));
  return { r, config, out };
}
