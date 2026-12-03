// The check of a native verifier kernel (GEN-29): a proof about the shipped code itself, by the language's own verifier
// (Verus for rust, Gobra for go, Nagini for python, OpenJML for java), so there is no model and no differential test;
// the check ties the verified code to the shipped code instead. One check for every such kernel, each described once
// in KERNELS (`native`: the files, the commands, what passes). In the spike's order:
//   1 snapshot   the formal folder's statement, proofs and toolchain pin; any other file there is ignored
//   2 hash       the statement, the pin and the rule's adapter (its locked check and `native.json`) against the approved hash
//   3 toolchain  the verifier in `rules.toolchains.<kernel>` is the pinned version
//   4 shipped    the shipped code (the file `native.json` names) is the only code in the rule's area (any other file of
//                the kernel's language there could write the rule's state unverified), it and the proofs use none of the
//                kernel's escape hatches (the shared cheat list: the verifiers without a no-cheating mode accept
//                `assume`, `trusted`, `skipesc`, `inhale` with exit 0), it has no conditional compilation that could
//                ship another body, and it calls no macro but the kernel's own (Verus: council round 13, SOL-55)
//   5 verify     the rule's own check (never the branch's) with the branch's statement, proofs and the shipped code,
//                each command of the kernel in its isolation (the sandbox, or a container with no network)
import fs from 'node:fs';
import path from 'node:path';
import { hashStep, runSteps, runTool, snapshot, stopped, verifierTimeout } from './check.mjs';
import { repoFiles } from '../../factory/lib/detect.mjs';
import { areaFiles, storePath } from './store.mjs';
import { NATIVE_FILE, STATE_FILE, kernelOf, readNative, runtimeCopyOf, wordsUsed } from './kernels.mjs';
import { ParseError, parseOptions, parsedCheats, pythonOf, trustedTool } from './parsed.mjs';
import { gateEnv, gateSandbox } from './sandbox.mjs';
import { toolchainHome, trustedDirs, untrusted } from './toolchain.mjs';

// One command of the kernel's verifier on the crate, with only the variables the kernel names (`native.sandbox.keep`)
// of the gate's environment, never a token or key of the gate's (CC-29, round 4): in the gate's sandbox, or, for a
// container kernel, through its container CLI (the container has no network and sees the crate only).
// A kernel whose home runs an interpreter installed elsewhere (`sandbox.interpreter`: Nagini's venv, its base Python,
// which may live in the user's home) reads that install too, verified by the record the parsers verify it by.
// Asynchronous, within rules.verifierTimeoutSec.
const run = (c, crate, [cmd, ...args]) => {
  const [exe, ...rest] = [cmd.replace('{home}', c.home), ...args.map((a) => a.replaceAll('{crate}', crate).replaceAll('{home}', c.home))];
  const own = c.k.native.sandbox;
  const timeoutSec = verifierTimeout(c.config);
  if (c.k.native.isolation === 'container') return runTool(exe, rest, { cwd: crate, env: { ...gateEnv(own), TMPDIR: crate }, timeoutSec });
  const interpreter = own.interpreter ? [trustedTool(own.interpreter, { python: pythonOf(c.home), ...parseOptions(c.config) }).root] : [];
  const step = gateSandbox(c.config, exe, rest, { dir: path.join(c.work, 'verifier'), writable: [crate], readable: [c.home, ...interpreter], sandbox: own });
  return runTool(step.cmd, step.args, { cwd: crate, env: step.env, timeoutSec });
};
const textOf = (r) => `${r.stdout ?? ''}${r.stderr ?? ''}`;

// The steps after the snapshot, each on the check's state `c` (runSteps).
const NATIVE_STEPS = [
  hashStep,
  function toolchain(c) {
    const pin = fs.readFileSync(path.join(c.branch, c.k.pin), 'utf8').trim();
    c.home = toolchainHome(c.config, c.tool, undefined, pin);
    // Its content as installed and recorded (content.mjs), never its own word for its version (CC-25, round 3).
    const problem = untrusted(trustedDirs(c.config, { kernel: c.tool, pin }));
    return problem ? ['toolchain', `the ${c.tool} toolchain is not the one recorded: ${problem}`] : null;
  },
  function shipped(c) {
    c.code = readNative(c.adapter);
    if (!c.code) return ['shipped', `the rule's check names no shipped code (${NATIVE_FILE} {"code": "<path>"})`];
    c.shipped = path.join(c.config.root, c.code);
    if (!fs.existsSync(c.shipped)) return ['shipped', `the shipped code ${c.code} is missing`];
    const ext = path.extname(c.k.native.code);
    const area = areaFiles(c.config, c.area);
    // The approved statement beside the verified file is the run-time copy the code imports (`runtime` below).
    c.besideSpec = runtimeCopyOf(c.code, c.tool);
    const unverified = area.files.filter((f) => path.extname(f) === ext && f !== c.code && f !== c.besideSpec);
    if (unverified.length || !area.files.includes(c.code)) return ['shipped', unverified.length ? `${unverified.join(', ')} in the rule's area is code the verifier does not check (it verifies ${c.code} only): narrow the area to the verified code, or verify it` : `the shipped code ${c.code} is outside the rule's area`];
    const instead = loadedInstead(c.config, c.tool, c.code);
    if (instead) return ['shipped', instead];
    const texts = [[c.code, fs.readFileSync(c.shipped, 'utf8'), 'code'], ...[[c.k.spec, 'spec'], [c.k.proofs, 'proofs']].map(([f, role]) => [f, fs.readFileSync(path.join(c.branch, f), 'utf8'), role])];
    const cheat = texts.map(([name, text, role]) => [name, wordsUsed(c.tool, text, undefined, role, texts.filter(([n]) => n !== name).map(([, x]) => x))]).find(([, used]) => used.length);
    if (cheat) return ['shipped', `${cheat[0]} uses ${cheat[1].join(', ')}: an escape hatch the ${c.tool} checker would accept`];
    c.texts = texts;
    const code = c.k.stripComments(texts[0][1]);
    if (c.k.native.conditional?.test(code)) return ['shipped', `${c.code} compiles conditionally: the release build could ship a different body than the one verified`];
    const macros = c.k.native.macros ? [...new Set([...code.matchAll(/\b([A-Za-z_]\w*)!\s*[([{]/g)].map((m) => m[1]).filter((m) => !c.k.native.macros.includes(m)))] : [];
    return macros.length ? ['shipped', `${c.code} calls the macro ${macros.map((m) => `${m}!`).join(', ')}: the verified file calls only ${c.k.native.macrosSaid}, so no build-time value (env!, option_env!) or other file's text enters what the verifier proved`] : null;
  },
  // What the shipped code imports when it runs (council round 5, R5-4): the approved statement beside it, byte for byte
  // (no other module of a name it imports is anywhere in the app's sources: loadedInstead, in the shipped step).
  function runtime(c) {
    const approved = fs.readFileSync(path.join(c.branch, c.k.spec), 'utf8');
    const beside = path.join(c.config.root, c.besideSpec);
    return !fs.existsSync(beside) || fs.readFileSync(beside, 'utf8') !== approved ? ['shipped', `${c.code} runs with ${c.besideSpec}, which must be the approved statement ${c.k.spec} byte for byte (the definitions the verifier checked it with): ${fs.existsSync(beside) ? 'it differs' : 'it is missing'}`] : null;
  },
  // The cheats the language's own parse finds (parsed.mjs): what no word list can, whatever its formatting.
  function parsed(c) {
    const files = c.texts.map(([name, , role]) => ({ name, role, abs: role === 'code' ? c.shipped : path.join(c.branch, name) }));
    try {
      const found = parsedCheats(c.tool, files, { check: c.k.native.adapter.map((f) => path.join(c.adapter, f)), python: pythonOf(c.home), ...parseOptions(c.config) });
      return found.length ? ['shipped', `the ${c.tool} parse finds an escape hatch the checker would accept: ${found.join('; ')}`] : null;
    } catch (error) {
      if (error instanceof ParseError) return ['shipped', error.message];
      throw error;
    }
  },
  async function verify(c) {
    const crate = path.join(c.work, 'crate');
    fs.mkdirSync(crate, { recursive: true });
    for (const f of [c.k.spec, c.k.proofs]) fs.copyFileSync(path.join(c.branch, f), path.join(crate, f));
    fs.copyFileSync(c.shipped, path.join(crate, c.k.native.code));
    for (const f of c.k.native.adapter) fs.copyFileSync(path.join(c.adapter, f), path.join(crate, f));
    for (const command of c.k.native.verify) {
      let r;
      try {
        r = await run(c, crate, command);
      } catch (error) {
        if (error instanceof ParseError) return ['verify', error.message];
        throw error;
      }
      const out = textOf(r);
      // The verifier's own end (it ran past rules.verifierTimeoutSec, it could not start) is the reason.
      if (r.error) return ['verify', `${c.tool} did not finish: ${r.error.message}`, { goals: out.slice(-4000) }];
      if (r.status !== 0 || !c.k.native.ok.test(out)) return ['verify', obligationsOf(c, out) ?? (out.split('\n').filter((l) => /error|Error|fail/i.test(l)).slice(0, 8).join('\n') || out.slice(-1500)), { goals: out.slice(-4000) }];
    }
    return null;
  },
];

// What the app could build or load in place of a native rule's verified file `code` (a checkout path) or its statement,
// which no check reads (council round 5, R5-4; round 8, the owner's ruling: on every change, like the compiled code,
// not only when the rule is proved): a file built with it or beside it (`native.shadows`: Go's assembly, Rust's build
// script), or one the run-time lookup could load as one of the modules it loads (`native.runtimeFiles`), anywhere in the
// app's sources but the rule store. The problem, or null.
export function loadedInstead(config, tool, code) {
  const k = kernelOf(tool);
  const files = repoFiles(config.root);
  const shadows = k.native.shadows?.(code, files) ?? [];
  if (shadows.length) return `${shadows.join(', ')} beside ${code} is built or imported with it or in its place, and the verifier never reads it: remove it`;
  const shipped = path.join(config.root, code);
  const loads = k.native.runtimeFiles?.(code, fs.existsSync(shipped) ? fs.readFileSync(shipped, 'utf8') : '');
  const besideSpec = runtimeCopyOf(code, tool);
  const store = `${storePath(config)}/`;
  const others = loads ? files.filter((f) => f !== code && f !== besideSpec && !f.startsWith(store) && loads.test(f)) : [];
  return others.length ? `${others.join(', ')} could be what ${code} or its statement loads when it runs, in place of the files the gate checked (${code}, ${besideSpec}): the app's sources hold one module of each name the verified code loads; remove it` : null;
}

// The obligations a verifier's output says fail (the kernel's `obligation` pattern), each named by its place in the
// checkout (the shipped code, the rule's statement, proofs or locked check) and its clause, or null when it names none
// (F8, council round 1: a native rule proves the code itself, so a failure names the rule's obligation, not an input).
function obligationsOf(c, out) {
  const place = { [c.k.native.code]: c.code, [c.k.spec]: path.relative(c.config.root, path.join(c.formal, c.k.spec)), [c.k.proofs]: path.relative(c.config.root, path.join(c.formal, c.k.proofs)), ...Object.fromEntries(c.k.native.adapter.map((f) => [f, path.relative(c.config.root, path.join(c.adapter, f))])) };
  const found = [...out.matchAll(c.k.native.obligation)].map((m) => `the obligation ${place[path.basename(m.groups.file)] ?? path.basename(m.groups.file)}:${m.groups.line} fails: ${m.groups.clause.trim()}`);
  return found.length ? [...new Set(found)].slice(0, 8).join('; ') : null;
}

export async function checkNative(config, tool, { formal, adapter, locked, work, spec = kernelOf(tool).spec, area = [] }) {
  const k = kernelOf(tool);
  const { branch, ignored } = snapshot(formal, work, [k.spec, k.proofs, k.pin, STATE_FILE]);
  const c = { config, tool, k, adapter, locked, work, spec, branch, area, formal, steps: [`snapshot (ignored: ${ignored.join(', ') || 'nothing'})`] };
  const stop = await runSteps(NATIVE_STEPS, c, { hashStep: 'hash', verify: `${tool} (${k.native.isolation === 'sandbox' ? 'sandboxed' : k.native.isolation})` });
  if (stop) return stopped(stop, c);
  return { ok: true, failed: null, theorems: [], goals: '', steps: c.steps, verdict: { status: 'proved', refuted: [], open: [] }, modelBinary: null };
}
