// Run by test-temp.test.mjs through run.mjs with a short FACTORY_TEST_STALL_SECONDS: a test that starts a child and then
// blocks its event loop, so no test timeout can fire. The run's watchdog must end it, naming the file and the child.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { test } from 'node:test';

test('a test that blocks its event loop', { timeout: 1000 }, () => {
  const sleeper = spawn('sleep', ['600'], { stdio: 'ignore' });
  if (process.env.STALL_PIDS) fs.writeFileSync(process.env.STALL_PIDS, `${process.pid} ${sleeper.pid}\n`);
  const end = Date.now() + 120_000;
  while (Date.now() < end);
});
