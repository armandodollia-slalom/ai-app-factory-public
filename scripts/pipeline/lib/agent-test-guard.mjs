// No test starts a real agent CLI (a paid run), however it is run: the one enforcement (council round 3, CC-24). The
// agent launcher (agents.mjs runAgent, runAgentAsync, the only place an agent CLI starts) asks this guard before it starts
// an agent: under the node test runner it refuses a real CLI unless the test supplies a fake one: a custom command
// (PIPELINE_AGENT_CMD, agent.cmd, a council member's cmd), or a CLI of that name in a test's temp folder or the factory's
// test fixtures, first on PATH. `npm test`'s stand-ins for the CLIs (run.mjs) only answer a version probe ("not
// installed"); a launch there is refused like a real one. A refusal is loud: the error, a line on stderr and a failing
// exit code, naming the test file and the agent.
import os from 'node:os';
import path from 'node:path';
import { INSTALL_ROOT } from './config.mjs';
import { isInside, onPath, realPath } from './util.mjs';

export class RealAgentInTestError extends Error {}

// Whether this process runs under the node test runner: `node --test` sets NODE_TEST_CONTEXT in each test file's
// process, and every process a test starts inherits it; a test file run as a script (`node x.test.mjs`) is one too.
export const underTestRunner = (env = process.env, script = process.argv[1] ?? '') => Boolean(env.NODE_TEST_CONTEXT) || /\.test\.[cm]?[jt]s$/.test(script);

// Where a test keeps a fake CLI: its temp folders, or the factory's own test fixtures (scripts/<tool>/test/); never the
// npm test runner's stand-ins (FACTORY_TEST_STANDINS), which only answer a version probe: a run there is a real call.
function isFake(file, env) {
  if (env.FACTORY_TEST_STANDINS && isInside(file, realPath(env.FACTORY_TEST_STANDINS))) return false;
  const temp = [os.tmpdir(), env.TMPDIR, env.FACTORY_TEST_TMP_PARENT].filter(Boolean).some((dir) => isInside(file, realPath(dir)));
  return temp || (isInside(file, realPath(path.join(INSTALL_ROOT, 'scripts'))) && file.split(path.sep).includes('test'));
}

// Refuses (throws RealAgentInTestError) an invocation that would start a real agent CLI under the test runner. `env` is
// the agent's own environment (its PATH decides which CLI starts).
export function refuseRealAgentInTests(invocation, env, name) {
  if (invocation.cli === 'custom' || !underTestRunner(env)) return;
  const at = onPath(invocation.cmd, env);
  const found = at ? realPath(at) : null;
  if (found && isFake(found, env)) return;
  const test = env.FACTORY_TEST_FILE || process.argv[1] || 'an unknown test file';
  const message = `a test started the real ${invocation.cmd} agent CLI (${found ?? 'not on PATH'}) for the agent ${name}, in ${test}: a test runs every agent through a fake (PIPELINE_AGENT_CMD, agent.cmd, a council member's cmd, or a fake CLI first on PATH in the test's temp folder); the launcher refuses a real one under the test runner`;
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
  throw new RealAgentInTestError(message);
}
