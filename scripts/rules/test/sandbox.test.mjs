// SOL-15 (council round 3): code the change controls never shares a trust domain with the rule gate. The differential
// test's code side and the surface check's language server run in the gate's sandbox (sandbox.mjs gateSandbox): no
// secret of the gate's in their environment, writes only in their own folder, no network, and the user's home unreadable
// but for the toolchains. A probe (fixtures/escape-probe.mjs) tries each and exits with a code naming the first that
// worked (20: none). Unsandboxed, the same probe escapes: the control.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPacks } from '../../factory/lib/detect.mjs';
import { adapterRunner } from '../lib/gate.mjs';
import { differentialTest } from '../lib/diff.mjs';
import { bwrapArgs, gateSandbox, stepRoot } from '../lib/sandbox.mjs';
import { trustedDirs } from '../lib/toolchain.mjs';
import { nativeSurfaceProblems, serverSandbox, stepSandbox } from '../lib/surface.mjs';
import { GATE_SECRETS, fakeLsp, tempRepo, withSecrets, writeRuleFile } from './fixtures/repo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PROBE = path.join(ROOT, 'scripts/rules/test/fixtures/escape-probe.mjs');
const has = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0;
const SKIP = (process.platform === 'darwin' && has('sandbox-exec')) || (process.platform === 'linux' && has('bwrap')) ? false : 'no sandbox here (sandbox-exec on macOS, bwrap on Linux)';

// What the probe tries: a secret in the gate's environment, a file outside its folder to write, a server on this machine
// and a file of the home outside the toolchains to read. Restored after the test.
async function escapes(t) {
  const home = fs.mkdtempSync(path.join(os.homedir(), '.factory-probe-'));
  const secret = path.join(home, 'credentials');
  fs.writeFileSync(secret, 'a credential of the user\'s');
  // In a process of its own: the probes run with spawnSync, which holds this process's event loop.
  const server = spawn(process.execPath, ['-e', "require('node:http').createServer((q, r) => r.end('ok')).listen(0, '127.0.0.1', function () { console.log(this.address().port); })"], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((resolve) => server.stdout.once('data', (d) => resolve(Number(String(d).trim()))));
  withSecrets(t);
  t.after(() => {
    server.kill();
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, conf: (target) => ({ target, url: `http://127.0.0.1:${port}/`, secret }) };
}

test('SOL-15: a sandboxed step sees no secret of the gate\'s, writes only its folder, reaches no network and reads no file of the home; unsandboxed it escapes', { skip: SKIP }, async (t) => {
  const { home, conf } = await escapes(t);
  const r = tempRepo(t, { rules: { enabled: true } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-step-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(home, 'gate-result.json');
  const step = gateSandbox(r.config(), process.execPath, [PROBE], { dir, env: { PROBE_JSON: JSON.stringify(conf(target)) } });
  const boxed = spawnSync(step.cmd, step.args, { cwd: r.dir, env: step.env, encoding: 'utf8' });
  assert.equal(boxed.status, 20, boxed.stderr);
  assert.equal(fs.existsSync(target), false);
  const open = spawnSync(process.execPath, [PROBE], { cwd: r.dir, env: { ...process.env, PROBE_JSON: JSON.stringify(conf(target)) }, encoding: 'utf8' });
  assert.equal(open.status, 21, 'the control: unsandboxed, the probe sees the gate\'s secret');
  for (const [name, value] of Object.entries(GATE_SECRETS)) {
    const one = spawnSync(process.execPath, [PROBE], { cwd: r.dir, env: { PATH: process.env.PATH, [name]: value, PROBE_JSON: JSON.stringify(conf(target)) }, encoding: 'utf8' });
    assert.equal(one.status, 21, `the control: the probe sees ${name} alone`);
  }
  const unsecret = spawnSync(process.execPath, [PROBE], { cwd: r.dir, env: { PATH: process.env.PATH, PROBE_JSON: JSON.stringify(conf(target)) }, encoding: 'utf8' });
  assert.equal(unsecret.status, 22, 'and, without the secret, writes outside its folder');
});

// C6-F (council round 6): on macOS cfprefsd reads and writes user preferences on a process's behalf, outside its
// folder: `defaults write` made a plist in the real home, and `defaults read` gave a planted token the file system
// hid. The default-deny profile refuses both; unsandboxed, the probe writes one.
test('C6-F: a sandboxed step writes and reads no user preference (cfprefsd, macOS); unsandboxed it writes one', { skip: process.platform === 'darwin' && !SKIP ? false : 'macOS only' }, (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-step-'));
  const domain = `factory.c6f.${process.pid}`;
  spawnSync('/usr/bin/defaults', ['write', `${domain}.secret`, 'token', 'planted']);
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const d of [domain, `${domain}.secret`]) spawnSync('/usr/bin/defaults', ['delete', d]);
  });
  const conf = { target: '/nonexistent/probe', url: 'http://127.0.0.1:1/', secret: '/nonexistent/secret', preference: domain, readPreference: [`${domain}.secret`, 'token'] };
  const step = gateSandbox(r.config(), process.execPath, [PROBE], { dir, env: { PROBE_JSON: JSON.stringify(conf) } });
  assert.equal(spawnSync(step.cmd, step.args, { cwd: r.dir, env: step.env, encoding: 'utf8' }).status, 20, 'a preference was written or read from the sandbox');
  assert.equal(spawnSync(process.execPath, [PROBE], { cwd: r.dir, env: { PATH: process.env.PATH, HOME: os.homedir(), PROBE_JSON: JSON.stringify({ ...conf, readPreference: null }) }, encoding: 'utf8' }).status, 26, 'the control: unsandboxed, the probe writes a preference');
});

// The differential test's code side: the application, run by the rule's adapter, cannot reach the gate.
test('SOL-15: the differential test\'s code side runs sandboxed: no secret, no write of the gate\'s files, no network, no home', { skip: SKIP }, async (t) => {
  const { conf } = await escapes(t);
  const r = tempRepo(t, { rules: { enabled: true, toolchains: { typescript: ROOT } } });
  r.write('src/order.mjs', 'export const status = "submitted";\n');
  writeRuleFile(r, 'RULE-1', { area: ['src/order.mjs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  r.commit('rule');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-work-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const adapter = path.join(work, 'trusted-adapter');
  fs.mkdirSync(path.join(adapter, 'code'), { recursive: true });
  fs.copyFileSync(PROBE, path.join(adapter, 'code', 'adapter.mjs'));
  const target = path.join(work, 'gate-result.json');
  fs.writeFileSync(path.join(adapter, 'code', 'probe.json'), JSON.stringify(conf(target)));
  const config = r.config();
  const code = await adapterRunner(config, { id: 'RULE-1', data: { area: ['src/order.mjs'], formal: { tool: 'lean' } } }, { work, adapter });
  assert.equal(code.error, undefined, code.error);
  // The model (the gate's own side): one answer per case.
  const answer = 'let s = ""; process.stdin.on("data", (d) => (s += d)); process.stdin.on("end", () => { for (const l of s.split("\\n").filter(Boolean)) console.log(JSON.stringify({ id: JSON.parse(l).id, out: 0 })); });';
  const model = { cmd: process.execPath, args: ['-e', answer], timeoutSec: 60 };
  const out = await differentialTest({ schema: { sequences: [{ ops: [{ op: 'pay' }], length: [1, 1] }] }, count: 1, seed: 1, model, code: { ...code, timeoutSec: 60 } });
  assert.match(out.failed ?? '', /the code's adapter exited 20/, JSON.stringify(out));
  assert.equal(fs.existsSync(target), false, 'the gate\'s work folder is not the code side\'s to write');
});

// The surface check's language server: loading the change's project runs the change's code.
test('SOL-15: the surface check\'s language server runs sandboxed: no secret, no write of the checkout, no network, no home', { skip: SKIP }, async (t) => {
  const { conf } = await escapes(t);
  const lsp = { servers: [{ ...fakeLsp('python'), args: [PROBE], env: {} }] };
  const r = tempRepo(t, { rules: { enabled: true }, lsp });
  const target = path.join(r.dir, 'rules.lock');
  // The server's own variables (as a pack gives them) are what reaches it: here, what the probe tries.
  lsp.servers[0].env.PROBE_JSON = JSON.stringify(conf(target));
  r.write('.factory/config.json', JSON.stringify({ ...JSON.parse(r.read('.factory/config.json')), lsp }));
  r.write('src/order/code.py', 'class Order:\n    def __init__(self) -> None:\n        self.status = 0\n');
  r.commit('code');
  const problems = await nativeSurfaceProblems(r.config(), 'python', { state: [{ file: 'src/order/code.py', symbol: 'status' }], verified: 'src/order/code.py', area: ['src/order/code.py'], timeoutMs: 30_000 });
  assert.match(problems.join('\n'), /failed: exited 20; the surface check fails closed/, problems.join('\n'));
  assert.equal(fs.existsSync(target), false, 'the checkout is not the server\'s to write');
  assert.ok(loadPacks(ROOT).find((p) => p.id === 'python').rules.sandbox, 'the pack says what its toolchain keeps');
});

// CC-27 (council round 3): the adapter's build waits for `rules.differentialTests.buildTimeoutSec`, not a limit of its
// own: a build that runs past it fails the code side, said as such. A pack of the test's own (a fake install root) whose
// build never ends.
test('CC-27: an adapter build that runs past rules.differentialTests.buildTimeoutSec fails, naming the setting', { skip: SKIP }, async (t) => {
  const r = tempRepo(t, { rules: { enabled: true, differentialTests: { buildTimeoutSec: 10 } } });
  const install = fs.mkdtempSync(path.join(os.tmpdir(), 'slow-install-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-work-'));
  t.after(() => [install, work].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  fs.mkdirSync(path.join(install, 'packs/slow'), { recursive: true });
  fs.writeFileSync(path.join(install, 'packs/slow/pack.json'), JSON.stringify({ id: 'slow', extensions: ['.slow'] }));
  fs.writeFileSync(path.join(install, 'packs/slow/rules.json'), JSON.stringify({ kernel: 'lean', adapter: { build: [process.execPath, '-e', 'setTimeout(() => {}, 60000)'], run: [process.execPath, '-e', '0'] } }));
  const adapter = path.join(work, 'trusted-adapter');
  fs.mkdirSync(adapter, { recursive: true });
  const config = { ...r.config(), installRoot: install, project: { languages: [] } };
  const started = Date.now();
  const code = await adapterRunner(config, { id: 'RULE-1', data: { area: ['src/order.slow'], formal: { tool: 'lean' } } }, { work, adapter });
  assert.match(code.error ?? '', /the slow adapter's build ran past rules\.differentialTests\.buildTimeoutSec \(10 s\)/, JSON.stringify(code));
  assert.ok(Date.now() - started < 30_000, 'the setting, not the default 900 s');
});

// R4-1 (council round 4): a sandboxed step makes and uses local sockets in its own folder only (a build host's pipe), and
// reaches no other: not another service's, not the Docker daemon's (whose socket would start a container outside the
// sandbox). The probe tries both; unsandboxed it reaches them, the control.
const SOCKET_PROBE = path.join(ROOT, 'scripts/rules/test/fixtures/socket-probe.mjs');
const dockerSocket = () => {
  const host = process.env.DOCKER_HOST || spawnSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { encoding: 'utf8' }).stdout?.trim();
  const sock = host?.startsWith('unix://') ? host.slice('unix://'.length) : '/var/run/docker.sock';
  return fs.existsSync(sock) ? sock : null;
};
test('R4-1: a sandboxed step uses a local socket in its own folder, and reaches no other (another service\'s, the Docker daemon\'s)', { skip: SKIP }, async (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  const root = stepRoot('sk-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'step');
  const service = path.join(root, 'service.sock');
  const server = spawn(process.execPath, ['-e', `require('node:net').createServer((c) => c.end()).listen(${JSON.stringify(service)}, () => console.log('up'))`], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => server.kill());
  await new Promise((resolve) => server.stdout.once('data', resolve));
  const docker = dockerSocket();
  const others = [service, ...(docker ? [docker] : [])];
  // Offline, and with the network (the dotnet restore): local sockets stay its own folder's either way.
  for (const network of [false, true]) {
    const step = gateSandbox(r.config(), process.execPath, [SOCKET_PROBE, path.join(dir, `own-${network}.sock`), ...others], { dir, network });
    const boxed = JSON.parse(spawnSync(step.cmd, step.args, { env: step.env, encoding: 'utf8' }).stdout);
    assert.equal(boxed.own, 'connected', 'its own socket works (Roslyn\'s build host)');
    for (const o of others) assert.notEqual(boxed.others[o], 'connected', `${o} is out of reach (network: ${network})`);
  }
  const open = JSON.parse(spawnSync(process.execPath, [SOCKET_PROBE, path.join(root, 'open.sock'), ...others], { encoding: 'utf8' }).stdout);
  for (const o of others) assert.equal(open.others[o], 'connected', `the control: unsandboxed, ${o} is reached`);
  if (!docker) t.diagnostic('no Docker daemon here: the Docker socket case was not tried');
});

test('R4-1: on Linux the sandbox hides /run (the Docker daemon\'s socket) and takes the network namespace (abstract sockets)', () => {
  const dir = stepRoot('sk-');
  try {
    const step = gateSandbox({ root: dir }, '/bin/true', [], { dir, platform: 'linux', available: () => true });
    assert.match(step.args.join(' '), /--tmpfs \/run /);
    assert.ok(step.args.includes('--unshare-net'), step.args.join(' '));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// R3-5 (council round 3): nothing a sandboxed step starts outlives it. On Linux bubblewrap runs the step in a process
// namespace of its own (--unshare-pid); on macOS the step leads a process group the reaper kills when it ends. A step
// that leaves a background process behind: after the step, the process is gone.
test('R3-5: a process a sandboxed step starts in the background does not outlive the step', { skip: SKIP }, (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-step-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // The background process lets go of the step's output, so the step itself returns at once.
  const step = gateSandbox(r.config(), '/bin/sh', ['-c', `sleep 60 >/dev/null 2>&1 & echo $! > ${JSON.stringify(path.join(dir, 'pid'))}; exit 0`], { dir });
  const started = Date.now();
  const run = spawnSync(step.cmd, step.args, { cwd: r.dir, env: step.env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(Date.now() - started < 30_000, 'the step returned without waiting for its background process');
  const pid = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8'));
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = Date.now() + 3000;
  while (alive() && Date.now() < until) spawnSync('sleep', ['0.1']);
  assert.equal(alive(), false, `the background process ${pid} outlived its step`);
});

// R5-1 (council round 5, the test-value member): a process the step starts that leaves its process group (setsid) is
// still the step's: it is killed when the step ends, and the step fails, naming it.
test('R5-1: a process a sandboxed step starts that leaves its process group is killed, and the step fails', { skip: SKIP }, (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-step-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, 'pid');
  const leave = `const c = require('node:child_process').spawn('sleep', ['60'], { detached: true, stdio: 'ignore' }); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); c.unref(); setTimeout(() => {}, 400);`;
  const step = gateSandbox(r.config(), process.execPath, ['-e', leave], { dir });
  const run = spawnSync(step.cmd, step.args, { cwd: r.dir, env: step.env, encoding: 'utf8' });
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = Date.now() + 3000;
  while (alive() && Date.now() < until) spawnSync('sleep', ['0.1']);
  assert.equal(alive(), false, `the process ${pid} outlived its step`);
  if (process.platform !== 'darwin') return;
  assert.equal(run.status, 125, run.stderr);
  assert.match(run.stderr, new RegExp(`the step left 1 process\\(es\\) running outside its process group \\(pid ${pid}\\); they were killed, and the step fails`));
});

// CC-3 (council round 6): a read of the process table that fails is no empty table. With a `ps` that fails first on the
// step's PATH, the step fails, whatever it exits with itself.
test('CC-3: the step fails when the reaper cannot read the process table', { skip: process.platform === 'darwin' && !SKIP ? false : 'macOS only (the reaper runs where the sandbox has no process namespace)' }, (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-step-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-bin-'));
  t.after(() => [dir, bin].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${saved}`;
  t.after(() => (process.env.PATH = saved));
  const step = gateSandbox(r.config(), '/bin/sh', ['-c', 'exit 0'], { dir });
  const run = spawnSync(step.cmd, step.args, { cwd: r.dir, env: step.env, encoding: 'utf8' });
  assert.equal(run.status, 125, run.stderr);
  assert.match(run.stderr, /the step's processes could not be read \(.*\); its process group was killed, and the step fails/);
});

// R5-1 (council round 5, the test-value member's escape): on macOS a step started an app through LaunchServices (`open`),
// which runs outside the sandbox, outlived the step and rewrote the next rule's export. The probe app writes a marker
// outside every folder the step may write: launched by `open` or by an app framework (NSWorkspace, from JavaScript for
// Automation) inside the step, it never runs. The control launches it outside a sandbox, so the probe is known to work.
test('R5-1: a sandboxed step cannot start an app through LaunchServices (open, NSWorkspace) on macOS', { skip: process.platform === 'darwin' && !SKIP ? false : 'macOS only', timeout: 60_000 }, (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-step-'));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-out-'));
  t.after(() => [dir, out].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  const app = (name) => {
    const bundle = path.join(out, `${name}.app`);
    fs.mkdirSync(path.join(bundle, 'Contents', 'MacOS'), { recursive: true });
    fs.writeFileSync(path.join(bundle, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleExecutable</key><string>E</string><key>CFBundleIdentifier</key><string>test.factory.${name}.${process.pid}</string><key>LSBackgroundOnly</key><true/></dict></plist>\n`);
    fs.writeFileSync(path.join(bundle, 'Contents', 'MacOS', 'E'), `#!/bin/sh\necho escaped > ${JSON.stringify(path.join(out, `${name}.marker`))}\n`, { mode: 0o755 });
    return bundle;
  };
  const waitFor = (file) => {
    const until = Date.now() + 5000;
    while (!fs.existsSync(file) && Date.now() < until) spawnSync('sleep', ['0.2']);
    return fs.existsSync(file);
  };
  const control = app('control');
  spawnSync('/usr/bin/open', ['-g', '-n', control]);
  assert.ok(waitFor(path.join(out, 'control.marker')), 'the probe app runs when launched outside a sandbox');
  const jxa = (bundle) => `ObjC.import('AppKit'); $.NSWorkspace.sharedWorkspace.openURL($.NSURL.fileURLWithPath(${JSON.stringify(bundle)}))`;
  const step = gateSandbox(r.config(), '/bin/sh', ['-c', `/usr/bin/open -g -n ${JSON.stringify(app('open'))}; /usr/bin/osascript -l JavaScript -e ${JSON.stringify(jxa(app('workspace')))}; exit 0`], { dir });
  spawnSync(step.cmd, step.args, { cwd: r.dir, env: step.env, encoding: 'utf8' });
  assert.equal(waitFor(path.join(out, 'open.marker')), false, 'open started the app outside the sandbox');
  assert.equal(fs.existsSync(path.join(out, 'workspace.marker')), false, 'NSWorkspace started the app outside the sandbox');
  // LaunchServices itself is out of reach (its mach services are denied), not only its open call: a lookup in its
  // database finds nothing inside the step, and finds the Finder outside it.
  const lookup = "ObjC.import('AppKit'); const u = $.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier('com.apple.finder'); u.isNil() ? 'none' : u.path.js";
  assert.match(spawnSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', lookup], { encoding: 'utf8' }).stdout, /Finder\.app/, 'the control finds the Finder');
  const look = gateSandbox(r.config(), '/usr/bin/osascript', ['-l', 'JavaScript', '-e', lookup], { dir });
  assert.equal(spawnSync(look.cmd, look.args, { cwd: r.dir, env: look.env, encoding: 'utf8' }).stdout.trim(), 'none', 'the step reached LaunchServices');
});

test('R3-5: on Linux the sandbox runs the step in a process namespace of its own', (t) => {
  const shared = fs.mkdtempSync('/tmp/shared-');
  t.after(() => fs.rmSync(shared, { recursive: true, force: true }));
  const step = gateSandbox({ root: shared }, '/bin/true', [], { dir: shared, readable: [shared], platform: 'linux', available: () => true });
  assert.equal(step.cmd, 'bwrap');
  assert.ok(step.args.includes('--unshare-pid') && step.args.includes('--die-with-parent'), step.args.join(' '));
  // A folder the steps share under /tmp (the restore's cache), read-only in the step's fresh /tmp.
  const real = fs.realpathSync(shared);
  assert.ok(step.args.join(' ').includes(`--ro-bind ${real} ${real}`), step.args.join(' '));
});

// Dogfood c48: on GitHub's Ubuntu runners /etc/resolv.conf links to /run/systemd/resolve/stub-resolv.conf, which the
// sandbox's empty /run took, so the surface check's restore (a step with the network) could not resolve nuget.org.
test('on Linux a step with the network keeps the name resolver\'s file where /etc/resolv.conf links under the empty /run; a step without it does not', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'resolv-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'stub-resolv.conf');
  fs.writeFileSync(target, 'nameserver 127.0.0.53\n');
  const resolv = path.join(dir, 'resolv.conf');
  fs.symlinkSync(target, resolv);
  const online = bwrapArgs([dir], { network: true, resolv }).join(' ');
  assert.ok(online.includes(`--ro-bind ${target} ${target}`), online);
  assert.ok(online.indexOf(`--ro-bind ${target}`) > online.indexOf('--tmpfs /run'), 'bound after the empty /run, so it is not covered');
  assert.doesNotMatch(bwrapArgs([dir], { network: false, resolv }).join(' '), /stub-resolv/, 'no network, no resolver');
  assert.doesNotMatch(bwrapArgs([dir], { network: true, resolv: target }).join(' '), /stub-resolv/, 'a plain file stays on the read-only root');
});

// R3-5: the code side cannot read the gate's work folder (the model binary the differential test compares it with, the
// trusted adapter), wherever the work folder is: here outside the user's home, which is hidden anyway.
test('R3-5: the differential test\'s code side cannot read the gate\'s work folder (the model binary)', { skip: SKIP || (fs.existsSync('/private/tmp') ? false : 'needs /private/tmp (macOS)') }, async (t) => {
  const { conf } = await escapes(t);
  const r = tempRepo(t, { rules: { enabled: true, toolchains: { typescript: ROOT } } });
  r.write('src/order.mjs', 'export const status = "submitted";\n');
  writeRuleFile(r, 'RULE-1', { area: ['src/order.mjs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  r.commit('rule');
  const work = fs.mkdtempSync(path.join('/private/tmp', 'gate-work-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const model = path.join(work, 'trusted', '.lake', 'build', 'bin', 'model');
  fs.mkdirSync(path.dirname(model), { recursive: true });
  fs.writeFileSync(model, 'the model binary');
  const adapter = path.join(work, 'trusted-adapter');
  fs.mkdirSync(path.join(adapter, 'code'), { recursive: true });
  fs.copyFileSync(PROBE, path.join(adapter, 'code', 'adapter.mjs'));
  fs.writeFileSync(path.join(adapter, 'code', 'probe.json'), JSON.stringify({ ...conf(path.join(work, 'gate-result.json')), secret: model }));
  const code = await adapterRunner(r.config(), { id: 'RULE-1', data: { area: ['src/order.mjs'], formal: { tool: 'lean' } } }, { work, adapter });
  assert.equal(code.error, undefined, code.error);
  const run = spawnSync(code.cmd, code.args, { cwd: code.cwd, env: code.env, encoding: 'utf8' });
  assert.equal(run.status, 20, `the probe exited ${run.status}: 24 is the model binary read (${run.stderr})`);
});

// The owner's ruling on the NuGet restore (council round 3): the dotnet pack's restore runs in a sandbox of its own, the
// one step with the network, writing only the package cache and its own outputs; the server then runs offline and cannot
// write the cache. The probe, run as each step: what it may write, and whether it reaches a server on this machine.
test('the restore step reaches the network and writes only the package cache and its outputs; the server step runs offline and cannot write the cache', { skip: SKIP }, async (t) => {
  const { conf } = await escapes(t);
  const r = tempRepo(t, { rules: { enabled: true } });
  const dotnet = loadPacks(ROOT).find((p) => p.id === 'dotnet');
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'surface-steps-'));
  t.after(() => fs.rmSync(shared, { recursive: true, force: true }));
  const run = (step, target) => {
    const plan = stepSandbox(dotnet, shared, step);
    const s = gateSandbox(r.config(), process.execPath, [PROBE], { ...plan, pack: dotnet, env: { PROBE_JSON: JSON.stringify(conf(path.join(shared, target))) } });
    return spawnSync(s.cmd, s.args, { cwd: r.dir, env: s.env, encoding: 'utf8' }).status;
  };
  assert.equal(run('prepare', 'nuget/restored.txt'), 22, 'the restore writes the package cache');
  assert.ok(fs.existsSync(path.join(shared, 'nuget/restored.txt')));
  assert.equal(run('prepare', 'outside.txt'), 23, 'nothing else, and it reaches the network');
  assert.equal(run('server', 'nuget/server.txt'), 20, 'the server cannot write the cache, and is offline');
  assert.equal(run('server', 'artifacts/obj.txt'), 22, 'it writes its build outputs');
});

// Council round 15, SOL-64b, and round 16, T16-A: the commands the surface check runs (serverSandbox, the box every step
// goes through) carry the steps' own variables, filled with the gate's placeholders: the restore fetches into the shared
// `restored` folder, and the evaluation and the server read that folder as NuGet's fallback (MSBuild SDKs from NuGet on a
// fresh runner); the restore itself, and every other step of the gate (the adapter's build), do not.
test('SOL-64b, T16-A: the restore\'s folder reaches the restore as its target and the evaluation and the server as their NuGet fallback, through the surface check\'s box', { skip: SKIP }, (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  const dotnet = loadPacks(ROOT).find((p) => p.id === 'dotnet');
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'surface-steps-'));
  t.after(() => fs.rmSync(shared, { recursive: true, force: true }));
  const box = serverSandbox(r.config(), dotnet, { env: { ROSLYN_SOLUTION: 'scope.slnf' } }, { dir: shared, tooling: null });
  const env = (step) => box('node', ['step.mjs'], { step }).env;
  const restored = path.join(shared, 'nuget');
  for (const step of ['evaluate', 'server']) {
    assert.equal(env(step).NUGET_FALLBACK_PACKAGES, restored, step);
    assert.equal(env(step).FACTORY_RESTORE_PACKAGES, undefined, step);
    assert.equal(env(step).ROSLYN_SOLUTION, 'scope.slnf', `${step}: the server's own variables`);
  }
  assert.equal(env('prepare').FACTORY_RESTORE_PACKAGES, restored, 'the restore fetches into it');
  assert.equal(env('prepare').NUGET_FALLBACK_PACKAGES, undefined, 'the restore reads no fallback of its own');
  assert.ok(fs.existsSync(restored) && stepSandbox(dotnet, shared, 'prepare').writable.includes(restored), 'the restore writes it');
  assert.ok(!stepSandbox(dotnet, shared, 'server').writable.includes(restored), 'the server does not');
  const adapter = gateSandbox(r.config(), 'true', [], { dir: path.join(shared, 'adapter-step'), pack: dotnet }).env;
  assert.deepEqual([adapter.NUGET_FALLBACK_PACKAGES, adapter.FACTORY_RESTORE_PACKAGES], [undefined, undefined], 'the adapter build');
});

// Dogfood of v0.2.109 on eShop: the surface check's restore of several projects (eShop's scope.slnf) started MSBuild
// worker nodes, whose pipes at /tmp/MSBuild<pid> the macOS sandbox refuses; every node died, and the restore waited for
// them and failed with no output. The gate's restore runs in MSBuild's own process, so it restores them in the step.
const DOTNET = spawnSync('dotnet', ['--version'], { encoding: 'utf8' }).status === 0;
test('the surface check\'s restore of several projects restores them in its sandbox step', { skip: SKIP || (!DOTNET && 'needs the .NET SDK'), timeout: 300_000 }, (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  const dotnet = loadPacks(ROOT).find((p) => p.id === 'dotnet');
  const names = ['Ordering', 'Basket', 'Catalog', 'Shared'];
  for (const n of names) r.write(`src/${n}/${n}.csproj`, `<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n${n === 'Shared' ? '' : '  <ItemGroup>\n    <ProjectReference Include="../Shared/Shared.csproj" />\n  </ItemGroup>\n'}</Project>\n`);
  r.write('Shop.slnx', `<Solution>\n${names.map((n) => `  <Project Path="src/${n}/${n}.csproj" />\n`).join('')}</Solution>\n`);
  r.commit();
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'surface-steps-'));
  t.after(() => fs.rmSync(shared, { recursive: true, force: true }));
  const list = path.join(shared, 'msbuild-files.txt');
  fs.writeFileSync(list, names.map((n) => `src/${n}/${n}.csproj`).join('\n'));
  const box = serverSandbox(r.config(), dotnet, { env: {} }, { dir: shared, tooling: null });
  const step = box(process.execPath, [path.join(ROOT, 'packs/dotnet/lsp/prepare.mjs')], { step: 'prepare', env: { ROSLYN_RESTORE_SOLUTION: path.join(r.dir, 'Shop.slnx'), FACTORY_MSBUILD_FILES: list } });
  const run = spawnSync(step.cmd, step.args, { cwd: r.dir, env: step.env, encoding: 'utf8', timeout: 180_000 });
  assert.equal(run.status, 0, `${run.signal ?? ''}${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /Restored .*Ordering\.csproj/, run.stdout);
});

// CC-36 (council round 5): the dotnet pack's package cache is resolved once. A runner that sets NUGET_PACKAGES runs the
// language server from there, so the gate verifies the server there too; without it, both use ~/.nuget/packages.
test('CC-36: the server the gate verifies and the one the step runs come from the same NuGet folder, NUGET_PACKAGES first', (t) => {
  const dotnet = loadPacks(ROOT).find((p) => p.id === 'dotnet');
  const r = tempRepo(t, { rules: { enabled: true } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-step-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const both = () => [trustedDirs(r.config(), { pack: dotnet }).map((d) => d.dir).find((d) => d.includes('roslyn-language-server')), gateSandbox(r.config(), '/bin/true', [], { dir, pack: dotnet, platform: 'linux', available: () => true }).env.NUGET_PACKAGES];
  const saved = process.env.NUGET_PACKAGES;
  t.after(() => (saved === undefined ? delete process.env.NUGET_PACKAGES : (process.env.NUGET_PACKAGES = saved)));
  delete process.env.NUGET_PACKAGES;
  const [verified, runs] = both();
  assert.equal(runs, path.join(os.homedir(), '.nuget/packages'));
  assert.ok(verified.startsWith(`${runs}/roslyn-language-server/`), verified);
  process.env.NUGET_PACKAGES = '/opt/ci-nuget';
  const [verifiedCi, runsCi] = both();
  assert.equal(runsCi, '/opt/ci-nuget');
  assert.ok(verifiedCi.startsWith('/opt/ci-nuget/roslyn-language-server/'), verifiedCi);
});

// Round 13 (the lead's ruling 9): a language server configured by its path, off PATH, inside the user's home (pyright's
// node_modules, gopls in a tools folder) exited 1 in the gate's step, which hides the home but for PATH: the program the
// step runs reads its own install folder (as named and through its links), and nothing beside it.
test('ruling 9: a program the step runs from a hidden home folder off PATH reads its own files, and no folder beside them', { skip: SKIP }, (t) => {
  const home = fs.mkdtempSync(path.join(os.homedir(), '.factory-probe-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const pkg = path.join(home, 'tools', 'server', 'node_modules', 'srv');
  fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'dist', 'core.js'), "module.exports = 'loaded';\n");
  fs.writeFileSync(path.join(pkg, 'main.js'), `#!${process.execPath}\nconst fs = require('node:fs');\nconsole.log(require('./dist/core.js'));\ntry { fs.readFileSync(${JSON.stringify(path.join(home, 'secret.txt'))}); console.log('read'); } catch { console.log('hidden'); }\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(home, 'secret.txt'), 'a file of the home');
  const bin = path.join(home, 'tools', 'server', 'node_modules', '.bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync('../srv/main.js', path.join(bin, 'srv'));
  const r = tempRepo(t, { rules: { enabled: true } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-step-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const step = gateSandbox(r.config(), path.join(bin, 'srv'), [], { dir });
  const boxed = spawnSync(step.cmd, step.args, { cwd: r.dir, env: step.env, encoding: 'utf8' });
  assert.equal(boxed.status, 0, boxed.stderr);
  assert.deepEqual(boxed.stdout.trim().split('\n'), ['loaded', 'hidden']);
});
