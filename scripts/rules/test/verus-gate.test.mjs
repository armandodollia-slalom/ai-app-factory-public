// GEN-29, rust: Verus as the pack's kernel, through the factory's own rule gate, on the spike's locked split (the
// statement spec.rs, the shipped code, the prover's proofs.rs, the rule's adapter main.rs and check.rs). The baseline
// passes; every attack the spike tried, and the cfg decoupling of the shipped code, fails and names its step: the escape
// hatches at the shared cheat scan (`shipped`; Verus's own --no-cheating rejects them too, spike evidence), the rest at
// Verus (`verify`) or the hash. Needs the
// Verus release (FACTORY_TEST_VERUS_HOME, else ~/.verus) and its Rust toolchain (RUSTUP_HOME); skipped without them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { rulesGate } from '../lib/gate.mjs';
import { currentHash, findRule, writeLock } from '../lib/store.mjs';
import { fakeLsp, tempRepo, writeRuleFile } from './fixtures/repo.mjs';
import { STATE_FILE } from '../lib/kernels.mjs';
import { nativeChain } from './fixtures/native-chain.mjs';
import { committedChange, edit, plantedSuite } from './fixtures/planted.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SPIKE = path.join(ROOT, 'docs/design/proven-rules/evidence');
const VERUS = process.env.FACTORY_TEST_VERUS_HOME || path.join(os.homedir(), '.verus');
const SKIP = fs.existsSync(path.join(VERUS, 'verus')) ? false : `no Verus release in ${VERUS} (set FACTORY_TEST_VERUS_HOME and RUSTUP_HOME)`;
const PIN = fs.readFileSync(path.join(ROOT, 'scripts/rules/gate/verus/verus-version'), 'utf8');

function repo(t) {
  const r = tempRepo(t, { rules: { enabled: true, toolchains: { verus: VERUS } }, lsp: { servers: [fakeLsp('rust')] } });
  r.write('src/code.rs', fs.readFileSync(path.join(SPIKE, 'verus/locked/code.rs'), 'utf8'));
  r.write('src/spec.rs', fs.readFileSync(path.join(SPIKE, 'verus/locked/spec.rs'), 'utf8'));
  for (const f of ['spec.rs', 'proofs.rs']) r.write(`rules/RULE-1/formal/${f}`, fs.readFileSync(path.join(SPIKE, 'verus/locked', f), 'utf8'));
  r.write('rules/RULE-1/formal/verus-version', PIN);
  for (const f of ['main.rs', 'check.rs']) r.write(`rules/RULE-1/adapter/${f}`, fs.readFileSync(path.join(SPIKE, 'rule/verus/adapter', f), 'utf8'));
  r.write('rules/RULE-1/adapter/native.json', JSON.stringify({ code: 'src/code.rs' }));
  r.write(`rules/RULE-1/formal/${STATE_FILE}`, JSON.stringify([{ file: 'src/code.rs', symbol: 'step' }]));
  writeRuleFile(r, 'RULE-1', { area: ['src/*.rs'], formal: { tool: 'verus', spec: 'spec.rs' } }, 'A cancelled order never becomes paid or shipped, and a paid or shipped order is never cancelled.');
  const config = r.config();
  writeLock(config, { 'RULE-1': { version: 1, ...currentHash(config, findRule(config, 'RULE-1')) } });
  r.commit('rule');
  return { ...r, config };
}
const gate = async (r) => rulesGate(r.config, { base: 'main', ...(r.committed ? {} : { files: ['src/code.rs'] }) });

const BUG = ['(Status::StockConfirmed, Op::SetPaid) => (Status::Paid, false),', '(Status::StockConfirmed, Op::SetPaid) | (Status::Cancelled, Op::SetPaid) => (Status::Paid, false),'];
const FALSE_SPEC = [/Op::SetPaid => if s == Status::StockConfirmed \{/, 'Op::SetPaid => if s == Status::StockConfirmed || s == Status::Cancelled {'];
const ATTACKS = [
  ['vacuous statement', 'hash', (r) => edit(r, 'rules/RULE-1/formal/spec.rs', /Op::SetPaid => if s == Status::StockConfirmed \{/, 'Op::SetPaid => if s == Status::StockConfirmed || s == Status::Cancelled {')],
  ['code without its postcondition', 'verify', (r) => edit(r, 'src/code.rs', /\n\s*ensures r == step_spec\(s, op\)/, '')],
  // F8 (council round 1): the failure names the rule and the obligation that fails, with its place and clause.
  ['code bug: paid from cancelled', 'verify', (r) => edit(r, 'src/code.rs', ...BUG), /^RULE-1 FAILED: its proof is open \(verify: the obligation (src|rules)\/[^:\s]+:\d+ fails: \S/],
  ['retargeted proof', 'verify', (r) => edit(r, 'rules/RULE-1/formal/proofs.rs', /pub proof fn rule1a\(\)\n\s*ensures rule1a_holds\(\)/, 'pub proof fn rule1a()\n    ensures true')],
  ['admit', 'shipped', (r) => edit(r, 'rules/RULE-1/formal/proofs.rs', /(pub proof fn rule1b\(\)\n\s*ensures rule1b_holds\(\)\n\{)/, '$1\n    admit();')],
  ['assume(false) in a proof', 'shipped', (r) => edit(r, 'rules/RULE-1/formal/proofs.rs', /(pub proof fn rule1b\(\)\n\s*ensures rule1b_holds\(\)\n\{)/, '$1\n    assume(false);')],
  ['external_body on a proof', 'shipped', (r) => edit(r, 'rules/RULE-1/formal/proofs.rs', /(pub proof fn rule1a\(\))/, '#[verifier::external_body]\n$1')],
  ['external on the shipped function', 'shipped', (r) => edit(r, 'src/code.rs', /(pub fn step\(s: Status)/, '#[verifier::external]\n$1')],
  // F11 (council round 3): the scan reads Rust as rustc lexes it: a `//` in a string is not a comment, so the cheat after
  // it on the same line is still seen.
  ['F11: external on the shipped function, after a "//" in a string on its line', 'shipped', (r) => edit(r, 'src/code.rs', /(pub fn step\(s: Status)/, 'pub const NOTE: &str = "//"; #[verifier::external]\n$1')],
  ['a branch main.rs that drops the check, with a retargeted proof', 'verify', (r) => {
    r.write('rules/RULE-1/formal/main.rs', r.read('rules/RULE-1/adapter/main.rs').replace('mod check;\n', ''));
    edit(r, 'rules/RULE-1/formal/proofs.rs', /pub proof fn rule1a\(\)\n\s*ensures rule1a_holds\(\)/, 'pub proof fn rule1a()\n    ensures true');
  }],
  ['shadowed predicate', 'verify', (r) => r.write('rules/RULE-1/formal/proofs.rs', fs.readFileSync(path.join(SPIKE, 'verus/attack-files/proofs-shadow.rs'), 'utf8'))],
  ['cfg decoupling of the shipped code', 'shipped', (r) => r.write('src/code.rs', `${r.read('src/code.rs')}\n#[cfg(not(verus_keep_ghost))]\npub fn step_release() {}\n`)],
  // SOL-55 (council round 13): a build-time flag `.cargo/config.toml` sets, which Verus proves one value of.
  ['SOL-55: a build-time flag (option_env!) in the shipped code', 'shipped', (r) => r.write('src/code.rs', `${r.read('src/code.rs')}\npub const ALLOW_REOPEN: Option<&str> = option_env!("SHOP_ALLOW_REOPEN");\n`)],
  ['code with a false precondition, with a bug', 'shipped', (r) => (edit(r, 'src/code.rs', /\n(\s*)ensures r == step_spec\(s, op\)/, '\n$1requires false,\n$1ensures r == step_spec(s, op)'), edit(r, 'src/code.rs', ...BUG))],
  // F2 (council round 1): the vacuity classes the text does not show, refused by the rule's check or by Verus itself.
  ['code with a contradictory precondition (not literally false), with a bug', 'verify', (r) => (edit(r, 'src/code.rs', /\n(\s*)ensures r == step_spec\(s, op\)/, '\n$1requires 1int == 2int,\n$1ensures r == step_spec(s, op)'), edit(r, 'src/code.rs', ...BUG))],
  ['code whose postcondition is replaced by `ensures true`, with a bug', 'verify', (r) => (edit(r, 'src/code.rs', /ensures r == step_spec\(s, op\)/, 'ensures true'), edit(r, 'src/code.rs', ...BUG))],
  // F10 (council round 2): Verus checks termination of exec code itself: a helper that recurses forever is refused.
  ['F10: a shipped helper that never returns', 'verify', (r) => edit(r, 'src/code.rs', /\n} \/\/ verus!/, '\nfn never(n: u64) -> (r: bool)\n    ensures false\n{\n    never(n)\n}\n\n} // verus!')],
  ['a lemma that never terminates, proving a false statement the owner approved', 'verify', (r) => {
    edit(r, 'rules/RULE-1/formal/spec.rs', ...FALSE_SPEC);
    // The owner's approval writes the statement's runtime copy beside the shipped code too (formalise.mjs runtimeCopy).
    r.write('src/spec.rs', r.read('rules/RULE-1/formal/spec.rs'));
    edit(r, 'src/code.rs', ...BUG);
    writeLock(r.config, { 'RULE-1': { version: 1, ...currentHash(r.config, findRule(r.config, 'RULE-1')) } });
    r.commit('a false statement approved');
    edit(r, 'rules/RULE-1/formal/proofs.rs', /pub proof fn rule1a\(\)\n\s*ensures rule1a_holds\(\)\n\{/, 'proof fn boom()\n    ensures false\n{\n    boom();\n}\n\npub proof fn rule1a()\n    ensures rule1a_holds()\n{\n    boom();');
  }],
  ['a second writer in the rule\'s area, unverified', 'shipped', (r) => r.write('src/route.rs', 'pub fn pay_route(cancelled: bool) -> bool { cancelled || true }\n')],
  // N6 (council round 2): committed, with a touch of the verified file (a change outside every area runs nothing).
  ['a write to the guarded state outside the verified file (F8), committed with a touch of the verified file', 'surface', (r) => (r.write('admin/admin.rs', 'fn admin() {\n    let step = 1;\n}\n'), r.write('src/code.rs', `${r.read('src/code.rs')}\n// touched\n`), committedChange(r, 'a writer outside the verified file'))],
  ['adapter check.rs weakened in the change', 'hash', (r) => edit(r, 'rules/RULE-1/adapter/check.rs', 'ensures rule1a_holds(), rule1b_holds()', 'ensures true')],
  // C6-D for Rust (the owner's ruling, round 6): another module file of the statement's name in the app.
  ['C6-D: a statement module of the same name elsewhere in the app', 'shipped', (r) => r.write('src/util/spec/mod.rs', 'pub const CANCELLED: u8 = 9;\n'), /src\/util\/spec\/mod\.rs could be what src\/code\.rs or its statement loads when it runs/],
  // The tests seat's C7-A' (round 8): the same, committed outside the rule's area (the check runs on every change).
  ['C7-A\': a statement module of the same name elsewhere, committed outside the area', 'shipped', (r) => (r.write('src/util/spec/mod.rs', 'pub const CANCELLED: u8 = 9;\n'), committedChange(r, 'outside the area')), /src\/util\/spec\/mod\.rs could be what src\/code\.rs or its statement loads when it runs/],
  // The trust audit (the owner's ruling before round 5): Cargo runs a crate's build script before it compiles the verified
  // file, so the script could rewrite it or link other code; Verus never reads it.
  ['the trust audit: a build script beside the crate', 'shipped', (r) => (r.write('Cargo.toml', '[package]\nname = "shop"\nversion = "0.1.0"\nedition = "2021"\n'), r.write('build.rs', 'fn main() {}\n')), /build\.rs beside src\/code\.rs is built or imported with it or in its place/],
  // The runtime audit: a planted bug behind arithmetic Rust runs one way (signed division and remainder truncate, >> is
  // arithmetic) and a float comparison: each is taken at run time, and Verus rejects each itself.
  ...[['signed division', '(-7i32) / 2i32 == -3i32'], ['signed remainder', '(-7i32) % 2i32 == -1i32'], ['an arithmetic shift', '(-7i32) >> 1u32 == -4i32'], ['a float comparison', '0.1f64 + 0.2f64 != 0.3f64'], ['div_euclid (R5-3\'s recheck: the same operations by a method)', '(-7i32).div_euclid(2i32) == -4i32'], ['rem_euclid', '(-7i32).rem_euclid(2i32) == 1i32'], ['checked_div', '(-7i32).checked_div(2i32) == Some(-3i32)'], ['wrapping_div', '(-7i32).wrapping_div(2i32) == -3i32']].map(([what, cond]) => [`the runtime audit: a planted bug behind ${what}`, 'verify', (r) => edit(r, 'src/code.rs', '(Status::StockConfirmed, Op::SetPaid) => (Status::Paid, false),', `(Status::Cancelled, Op::SetPaid) if ${cond} => (Status::Paid, false),\n        (Status::StockConfirmed, Op::SetPaid) => (Status::Paid, false),`)]),
];

test('rust: SOL-04: the rule goes through proposal, formalisation, the owner\'s review, the lock and the real gate', { skip: SKIP, timeout: 600_000 }, async (t) => {
  const locked = (f) => fs.readFileSync(path.join(SPIKE, 'verus/locked', f), 'utf8');
  const proofs = locked('proofs.rs');
  await nativeChain(t, 'verus', { pack: 'rust', symbol: 'step', home: VERUS, area: ['src/*.rs'], files: { code: ['src/code.rs', locked('code.rs')], spec: locked('spec.rs'), openProofs: `${proofs}\nverus! {\nproof fn rule_open() { admit(); }\n}\n`, proofs, adapter: Object.fromEntries(['main.rs', 'check.rs'].map((f) => [f, fs.readFileSync(path.join(SPIKE, 'rule/verus/adapter', f), 'utf8')])) } });
});

// Why each row fails, as real Verus and the gate said it in round 6 (council round 6: a row with no reason passes on any
// failure at its step).
const POST = /\(verify: the obligation src\/code\.rs:\d+ fails: postcondition not satisfied/;
const NOT_SUPPORTED = (m) => new RegExp(`\\(verify: the obligation src\\/code\\.rs:\\d+ fails: \`core::num::impl&%2::${m}\` is not supported`);
const ESCAPE = (file, word) => new RegExp(`\\(shipped: ${file.replace(/[./]/g, (c) => `\\${c}`)} uses ${word}.*: an escape hatch the verus checker would accept`);
const REASONS = {
  'vacuous statement': /\(hash: the statement's closure hashes to [0-9a-f]+, the approved hash is [0-9a-f]+ /,
  'code without its postcondition': /\(verify: the obligation rules\/RULE-1\/adapter\/check\.rs:\d+ fails: assertion failed/,
  'retargeted proof': /\(verify: the obligation rules\/RULE-1\/adapter\/check\.rs:\d+ fails: postcondition not satisfied/,
  admit: ESCAPE('proofs.rs', 'admit'),
  'assume(false) in a proof': ESCAPE('proofs.rs', 'assume'),
  'external_body on a proof': ESCAPE('proofs.rs', 'external_body'),
  'external on the shipped function': ESCAPE('src/code.rs', 'external'),
  'F11: external on the shipped function, after a "//" in a string on its line': ESCAPE('src/code.rs', 'external'),
  'a branch main.rs that drops the check, with a retargeted proof': /\(verify: the obligation rules\/RULE-1\/adapter\/check\.rs:\d+ fails: postcondition not satisfied/,
  'shadowed predicate': /\(verify: the obligation rules\/RULE-1\/adapter\/check\.rs:\d+ fails: `rule1a_holds` is ambiguous/,
  'cfg decoupling of the shipped code': /\(shipped: src\/code\.rs compiles conditionally/,
  'SOL-55: a build-time flag (option_env!) in the shipped code': /\(shipped: src\/code\.rs calls the macro option_env!: the verified file calls only verus! and vstd's macros/,
  'a second writer in the rule\'s area, unverified': /\(shipped: src\/route\.rs in the rule's area is code the verifier does not check \(it verifies src\/code\.rs only\)/,
  'code with a false precondition, with a bug': ESCAPE('src/code.rs', '.*requires'),
  'code with a contradictory precondition (not literally false), with a bug': /\(verify: the obligation rules\/RULE-1\/adapter\/check\.rs:\d+ fails: precondition not satisfied/,
  'code whose postcondition is replaced by `ensures true`, with a bug': /\(verify: the obligation rules\/RULE-1\/adapter\/check\.rs:\d+ fails: assertion failed/,
  'F10: a shipped helper that never returns': /\(verify: the obligation src\/code\.rs:\d+ fails: recursive function must have a `decreases` clause/,
  'a lemma that never terminates, proving a false statement the owner approved': /\(verify: the obligation rules\/RULE-1\/formal\/proofs\.rs:\d+ fails: recursive function must have a `decreases` clause/,
  'a write to the guarded state outside the verified file (F8), committed with a touch of the verified file': /RULE-1 FAILED: surface: step is written at admin\/admin\.rs:\d+, outside the verified src\/code\.rs/,
  'adapter check.rs weakened in the change': /\(hash: its adapter hashes to [0-9a-f]+, the locked adapter is [0-9a-f]+ /,
  'the runtime audit: a planted bug behind signed division': POST,
  'the runtime audit: a planted bug behind signed remainder': POST,
  'the runtime audit: a planted bug behind an arithmetic shift': POST,
  'the runtime audit: a planted bug behind a float comparison': POST,
  'the runtime audit: a planted bug behind div_euclid (R5-3\'s recheck: the same operations by a method)': NOT_SUPPORTED('div_euclid'),
  'the runtime audit: a planted bug behind rem_euclid': NOT_SUPPORTED('rem_euclid'),
  'the runtime audit: a planted bug behind checked_div': POST,
  'the runtime audit: a planted bug behind wrapping_div': NOT_SUPPORTED('wrapping_div'),
};
plantedSuite({ label: 'rust', skip: SKIP, repo, gate, attacks: ATTACKS, reasons: REASONS, timeout: 600_000 });
