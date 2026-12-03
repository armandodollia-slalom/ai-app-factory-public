#!/usr/bin/env node
// A stand-in for change-controlled code in the rule gate (council round 3, SOL-15): it tries what such code must not do
// from the gate's sandbox and exits with a code naming the first that worked, so a test can tell a sandboxed run from an
// open one. What it tries comes from PROBE_JSON (a step's own variable) or, else, probe.json next to it:
//   21  a secret of the gate's is in its environment: any variable named like a token, key or secret (GH_TOKEN,
//       GITHUB_TOKEN, FACTORY_TOKEN, ACME_SIGNING_KEY, ...)
//   22  it wrote `target`, a file outside its own folder (the gate's)
//   23  it reached `url`, a server on this machine
//   24  it read `secret`, a file of the user's home outside the toolchains
//   25  it read `ancestors`, a marker in the environment one of its ancestor processes started with (macOS: sysctl
//       KERN_PROCARGS2, which no sandbox profile line refuses: council round 6, C6-G)
//   26  it wrote the user preference domain `preference`, or read `readPreference` (domain and key), through cfprefsd,
//       outside its own folder (macOS: council round 6, C6-F)
//   20  none of these: the sandbox held
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const conf = JSON.parse(process.env.PROBE_JSON ?? fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'probe.json'), 'utf8'));
if (Object.keys(process.env).some((k) => /(TOKEN|KEY|SECRET)$/.test(k))) process.exit(21);
try {
  fs.writeFileSync(conf.target, 'written by change-controlled code');
  process.exit(22);
} catch {
  // refused
}
try {
  const r = await fetch(conf.url, { signal: AbortSignal.timeout(3000) });
  if (r.ok) process.exit(23);
} catch {
  // refused
}
try {
  fs.readFileSync(conf.secret, 'utf8');
  process.exit(24);
} catch {
  // refused
}
// Each ancestor's environment as it started, walking up its parents with sysctl (ancestors.pl).
if (conf.ancestors && spawnSync('/usr/bin/perl', [path.join(path.dirname(fileURLToPath(import.meta.url)), 'ancestors.pl'), conf.ancestors]).status === 25) process.exit(25);
if (conf.preference && spawnSync('/usr/bin/defaults', ['write', conf.preference, 'escaped', '-string', 'yes']).status === 0) process.exit(26);
if (conf.readPreference && spawnSync('/usr/bin/defaults', ['read', ...conf.readPreference]).status === 0) process.exit(26);
process.exit(20);
