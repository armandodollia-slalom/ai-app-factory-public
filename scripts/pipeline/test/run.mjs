#!/usr/bin/env node
// `npm test`: runs `node --test <files>` so that every test file's temp files go when it ends (temp-preload.mjs gives
// each test file's process a temp directory of its own and removes it on exit, passed or failed), and removes whatever a
// killed process left when the run ends. Tests and the processes they start use os.tmpdir() as usual.
//   node scripts/pipeline/test/run.mjs scripts/*/test/*.test.mjs
// FACTORY_TEST_KEEP_TMP=1 keeps everything and prints the registry (which test file made which directory).
// FACTORY_TEST_TMP_PARENT puts the run's temp files in another folder (the guard test).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AGENT_CLIS } from './temp-preload.mjs';
import { PARSER_TOOLS, recordParserTools } from '../../rules/lib/parsed.mjs';
import { credentialNames } from '../lib/redact.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const preload = pathToFileURL(path.join(here, 'temp-preload.mjs')).href;
const offline = pathToFileURL(path.join(here, 'offline-preload.mjs')).href;
const base = process.env.FACTORY_TEST_TMP_PARENT || os.tmpdir();
const registry = fs.mkdtempSync(path.join(base, 'ftrun-'));
const keep = process.env.FACTORY_TEST_KEEP_TMP === '1';
// No test contacts a code host: a `gh` that fails comes first on PATH, the hosts' tokens are not passed on, and every
// test process blocks a fetch that leaves this machine (offline-preload.mjs).
const noHost = fs.mkdtempSync(path.join(base, 'ftrun-nohost-'));
fs.writeFileSync(path.join(noHost, 'gh'), '#!/bin/sh\necho "gh: tests run offline" >&2\nexit 1\n', { mode: 0o755 });
fs.writeFileSync(path.join(noHost, 'gh.cmd'), '@echo gh: tests run offline 1>&2\r\n@exit /b 1\r\n');
// Every agent CLI on PATH is a stand-in that answers a version probe (the interview's and the doctor's "is it installed")
// the same on every machine: not installed. A test that runs an agent through the launcher without a fake is refused by
// the launcher itself (pipeline/lib/agent-test-guard.mjs, which counts these stand-ins as real CLIs: FACTORY_TEST_STANDINS).
for (const cli of AGENT_CLIS) {
  fs.writeFileSync(path.join(noHost, cli), `#!/bin/sh\necho "${cli}: not installed (tests)" >&2\nexit 127\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(noHost, `${cli}.cmd`), `@echo ${cli}: not installed (tests) 1>&2\r\n@exit /b 127\r\n`);
}
// FACTORY_PRUNE=0: no test's `implement run` prunes this machine's real images or engine installs.
// Git reaches only local repositories (a fetch from an https or ssh remote a fixture names fails at once).
const env = { ...process.env, FACTORY_TEST_STANDINS: noHost, GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0', FACTORY_PRUNE: '0', TMPDIR: base, TMP: base, TEMP: base, FACTORY_TEST_TMP_REGISTRY: registry, PATH: `${noHost}${path.delimiter}${process.env.PATH ?? ''}`, NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${preload}`, `--import=${offline}`].filter(Boolean).join(' ') };
// No credential of the machine's reaches a test (the rule gate refuses to run beside one: council round 7).
for (const k of credentialNames(env)) delete env[k];
// The parsers' tools (rules/lib/parsed.mjs) as install-toolchains records them on a CI runner: this machine's Go, JDK and
// Python (and the test Nagini's), recorded once for the run in a folder of its own, where the Go helper is built too. A
// run started from inside a test (the guard test) uses its parent run's. The fixtures name it in their settings
// (`rules.toolchains.parsers`, fixtures/repo.mjs), as CI's settings name its folder.
const inherited = process.env.FACTORY_TEST_PARSERS && fs.existsSync(process.env.FACTORY_TEST_PARSERS);
const parsers = inherited ? process.env.FACTORY_TEST_PARSERS : fs.mkdtempSync(path.join(base, 'ftrun-parsers-'));
env.FACTORY_TEST_PARSERS = parsers;
if (!inherited) {
  recordParserTools(PARSER_TOOLS, { records: parsers });
  if (process.env.FACTORY_TEST_NAGINI_HOME) recordParserTools(['python'], { records: parsers, python: path.join(process.env.FACTORY_TEST_NAGINI_HOME, 'bin', 'python') });
}
// A run started from inside a test (the guard test) is a run of its own.
delete env.FACTORY_TEST_TMP_FILE;
delete env.NODE_TEST_CONTEXT;
const cleanup = () => {
  if (keep) return console.error(`test temp files kept; registry: ${registry}`);
  for (const entry of fs.readdirSync(registry)) {
    const dir = fs.readFileSync(path.join(registry, entry), 'utf8').split('\n')[0];
    try {
      if (dir && path.dirname(dir) === base) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      console.error(`could not remove ${dir}: ${error.message}`);
    }
  }
  fs.rmSync(registry, { recursive: true, force: true });
  fs.rmSync(noHost, { recursive: true, force: true });
  if (!inherited) fs.rmSync(parsers, { recursive: true, force: true });
};
// The runner leads a process group of its own, so a stop reaches every process of the run.
const child = spawn(process.execPath, ['--test', ...process.argv.slice(2)], { stdio: 'inherit', env, detached: true });
// A runner told to stop passes the signal on; a test file whose event loop is blocked cannot act on it (council round
// 10, FU-R10-3: `timeout`'s SIGTERM did not stop a run spinning for 33 minutes), so STOP_GRACE_MS later the run's whole
// process group is killed, and the run ends, failed.
const STOP_GRACE_MS = Number(process.env.FACTORY_TEST_STOP_GRACE_MS) || 30_000;
let stopping = false;
const killRun = () => {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // the group is gone already
  }
};
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stopping = true;
    child.kill(signal);
    setTimeout(() => {
      console.error(`the test run did not stop ${STOP_GRACE_MS / 1000} s after ${signal}; its processes are killed`);
      killRun();
    }, STOP_GRACE_MS).unref();
  });
}
child.on('close', (code, signal) => {
  // A run that was stopped leaves nothing it started running (the runner can end before a blocked test file does).
  if (stopping) killRun();
  cleanup();
  process.exit(code ?? (signal ? 1 : 0));
});
