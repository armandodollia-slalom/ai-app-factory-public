// The rules a pull request touches, with their proof and differential-test results, for its description (GEN-26):
// the rule gate's results of the ticket's run, recorded in its state folder by the proof stage.
import fs from 'node:fs';
import path from 'node:path';
import { setting } from '../../pipeline/lib/settings.mjs';
import { writeJson } from '../../pipeline/lib/util.mjs';
import { diffWords } from './diff.mjs';

export const gateFile = (config, key) => path.join(config.root, setting(config, 'stateDir'), 'rules', `${key}-gate.json`);

export function recordGate(config, key, gate) {
  writeJson(gateFile(config, key), gate);
}

const diffText = (d) => (d ? diffWords(d) : 'not a model: no differential test').replace(/\|/g, '\\|');

// The section, or '' when the ticket touched no rule's area (or the rules are off).
export function rulesPrSection(config, key) {
  if (!fs.existsSync(gateFile(config, key))) return '';
  const gate = JSON.parse(fs.readFileSync(gateFile(config, key), 'utf8'));
  if (!gate.results?.length) return '';
  const rows = gate.results.map((r) => `| ${r.rule} | ${r.title} | ${r.proof.status}${r.proof.failed ? ` (${r.proof.failed.step})` : ''} | ${diffText(r.diff)} |`);
  return ['', '### Proven rules this change touches', '', '| Rule | Title | Proof | Differential test |', '| --- | --- | --- | --- |', ...rows, ''].join('\n');
}
