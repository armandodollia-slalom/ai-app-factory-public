// The eShop CI proof (council round 15, SOL-64, C15-RESTORE, acceptance E and F): the dotnet gate's surface check on a
// copy of eShop's real repository in the gate of record's setup, a Linux container (the .NET 10 SDK image with
// bubblewrap and Node: fixtures/eshop-ci/Dockerfile) with an empty NuGet cache and no MAUI workload. Inside,
// fixtures/eshop-ci/run.sh installs the pinned Roslyn server and runs fixtures/eshop-ci/probe.mjs: the fixture's Order.cs
// over eShop's passes, and an Ordering.API writer, an EF Core write there and a flag in an AddDomainEvent argument fail;
// a rule on a small class in PaymentProcessor passes too (council round 16, SOL-65: the NuGet SDKs of the projects its
// restore leaves out are fetched).
// Needs Docker (Colima on macOS: the work folder is under the home folder, which Colima mounts) and FACTORY_TEST_ESHOP, an
// eShop checkout (read only: its HEAD is archived); it skips without them. It reaches nuget.org and npm's registry.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const HERE = path.join(ROOT, 'scripts/rules/test/fixtures/eshop-ci');
const ESHOP = process.env.FACTORY_TEST_ESHOP;
const IMAGE = 'factory-eshop-ci:node20-sdk10';
// The factory folder's own local state, never copied: git's, the installed packages, the tool and output folders.
const LOCAL = new Set(['.git', 'node_modules', '.venv', 'graphify-out', 'artifacts', 'test-results']);
const docker = (args, opts = {}) => spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
const SKIP = !ESHOP || !fs.existsSync(path.join(ESHOP, '.git')) ? 'FACTORY_TEST_ESHOP names no eShop checkout' : docker(['info'], { timeout: 30_000 }).status !== 0 ? 'Docker (Colima on macOS) is not running' : false;

test('eShop CI proof (Linux container): eShop passes with a rule on Order.cs and with one in PaymentProcessor; an Ordering.API writer and a flag in AddDomainEvent fail', { skip: SKIP, timeout: 5_400_000 }, () => {
  const work = fs.mkdtempSync(path.join(process.env.FACTORY_TEST_TMP_PARENT ?? os.homedir(), 'eshop-ci-'));
  try {
    const build = docker(['build', '-q', '-t', IMAGE, HERE], { timeout: 1_800_000 });
    assert.equal(build.status, 0, `${build.stdout}${build.stderr}`);
    // The factory's files as they are in this folder, a checkout or a plain `git archive` export (council round 16: the
    // council's setup has no git), its installed packages and local tool folders aside (the container installs its own);
    // and eShop's HEAD.
    fs.cpSync(ROOT, path.join(work, 'factory'), { recursive: true, filter: (src) => !LOCAL.has(path.relative(ROOT, src)) });
    assert.ok(fs.existsSync(path.join(work, 'factory/scripts/rules/test/fixtures/eshop-ci/run.sh')), 'the factory is copied');
    fs.mkdirSync(path.join(work, 'eshop'));
    const archive = spawnSync('sh', ['-c', `git -C "$1" archive HEAD | tar -x -C "$2"`, 'sh', ESHOP, path.join(work, 'eshop')], { encoding: 'utf8' });
    assert.equal(archive.status, 0, archive.stderr);
    // --privileged: bubblewrap makes its namespaces, as on a CI virtual machine.
    const run = docker(['run', '--rm', '--privileged', '-v', `${work}:/work`, IMAGE, 'bash', '/work/factory/scripts/rules/test/fixtures/eshop-ci/run.sh'], { timeout: 5_000_000 });
    const out = `${run.stdout}${run.stderr}`;
    console.log(out.split('\n').filter((l) => /^(?:dotnet |NuGet cache|ESHOP-CI|[ ]*"|[ ]*\]|[✔✖ℹ]|# )/.test(l)).join('\n'));
    assert.equal(run.status, 0, out.slice(-20_000));
    assert.match(out, /ESHOP-CI clean: \[\]/);
    assert.match(out, /ESHOP-CI payment: \[\]/);
  } finally {
    // The container ran as root: its files are removed from inside it.
    docker(['run', '--rm', '-v', `${work}:/work`, IMAGE, 'sh', '-c', 'rm -rf /work/* /work/.[!.]*'], { timeout: 300_000 });
    fs.rmSync(work, { recursive: true, force: true });
  }
});
