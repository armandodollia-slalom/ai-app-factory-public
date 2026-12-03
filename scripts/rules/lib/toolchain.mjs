// A proof kernel's toolchain, from a trusted folder outside the checkout (`rules.toolchains.<kernel>`). A checkout's files
// can select or replace a toolchain run from inside it (`global.json`, `nuget.config`, `rust-toolchain.toml`, a local
// `lean-toolchain` override), so the gate refuses a toolchain folder in the checkout and one that is missing, naming
// the setting (spike GEN-20 prerequisite: the toolchain from a trusted folder).
import fs from 'node:fs';
import path from 'node:path';
import { setting } from '../../pipeline/lib/settings.mjs';
import { KERNELS, harnessPin } from './kernels.mjs';
import { pinned } from '../../lsp/lib/common.mjs';
import { formalDir } from './store.mjs';
import { contentProblem } from './content.mjs';
import { packagesDir } from './sandbox.mjs';
import { expandHome, isInside } from '../../pipeline/lib/util.mjs';

export class ToolchainError extends Error {}

// The folder setting of `kernel`'s toolchain: `rules.toolchains.<kernel>`, else the kernel's own `home` (KERNELS). A
// pack's rule tooling (`packs/<id>/rules.json` `tooling`: the typescript pack's compiler, language server and
// fast-check) is a toolchain the same way, under the pack's id, its default `home` given by the caller.
export const kernelHome = (config, kernel, home = KERNELS[kernel]?.home) => setting(config, `rules.toolchains.${kernel}`) ?? home ?? null;

// The folder of one pinned version under a toolchain's home: CI installs each version the rules pin into its own
// (installLines), so two rules on different pins each find theirs (council round 2, FU8).
export const pinDir = (pin) => String(pin).trim().replace(/[^A-Za-z0-9._-]/g, '_');

// The toolchain folder of `kernel`: absolute, existing, outside the checkout (its main checkout, and the live checkout
// `checkout` a fresh export of the gate was made from). `pin`: the version a rule pins; its own folder under the home is
// the toolchain where it exists, else the home itself.
export function toolchainHome(config, kernel, fallback = KERNELS[kernel]?.home, pin = null) {
  const raw = kernelHome(config, kernel, fallback);
  if (!raw) throw new ToolchainError(`rules.toolchains.${kernel} names no toolchain folder for the ${kernel} kernel`);
  // A relative folder is the checkout's (the gate runs there), refused below like any folder inside it.
  const folder = path.resolve(config.root ?? '.', expandHome(raw));
  const own = pin ? path.join(folder, pinDir(pin)) : null;
  const home = own && fs.existsSync(own) ? own : folder;
  if (!fs.existsSync(home)) throw new ToolchainError(`rules.toolchains.${kernel} is ${home}, which does not exist; install the ${kernel} toolchain there (docs/ai-pipeline/proven-rules.md)`);
  const real = fs.realpathSync(home);
  for (const root of [config.root, config.mainRoot, config.checkout].filter(Boolean)) if (isInside(real, fs.realpathSync(root))) throw new ToolchainError(`rules.toolchains.${kernel} is ${home}, inside the checkout; the gate runs toolchains only from a trusted folder outside it`);
  return real;
}

// A pack's rule tooling (SOL-09, SOL-12, round 2): the folder its pinned packages are installed in, outside the checkout
// (the gate never loads them from the change's own node_modules), or null for a pack with none. Throws ToolchainError.
export const packTooling = (config, pack) => (pack?.rules?.tooling ? toolchainHome(config, pack.id, pack.rules.tooling.home) : null);

// The bin folder elan installs the toolchain `pin` into, under its home.
export const leanToolchainBin = (home, pin) => path.join(home, 'toolchains', pin.trim().replace(/\//g, '--').replace(/:/g, '---'), 'bin');

// The Lean toolchain: elan's home, the folder of the toolchain a pin names (where `leanchecker` is) and that toolchain's
// own `lake`. Never elan's `lake` proxy: it writes elan's settings file when it is missing, and the sandboxed build sees
// the home read-only (CI installs with `--default-toolchain none`, which writes none).
export function leanToolchain(config, pin) {
  const home = toolchainHome(config, 'lean');
  const bin = leanToolchainBin(home, pin);
  const lake = path.join(bin, 'lake');
  for (const f of [lake, path.join(bin, 'leanchecker')]) if (!fs.existsSync(f)) throw new ToolchainError(`${f} is missing: install the toolchain ${pin.trim()} with elan in ${home}`);
  return { home, lake, bin, env: { ELAN_HOME: home, PATH: `${bin}${path.delimiter}${path.join(home, 'bin')}${path.delimiter}${process.env.PATH ?? ''}` } };
}

// The folders of a toolchain the gate verifies by content (content.mjs) before any code the change controls runs, each
// with the version it pins (null: none): Lean's elan proxies and its pinned toolchain; another kernel's folder of the pin;
// a pack's rule tooling (its installed packages). Throws ToolchainError for a folder that is missing or inside the
// checkout.
export function trustedDirs(config, { kernel = null, pin = null, pack = null }) {
  if (pack) {
    const tooling = packTooling(config, pack);
    // The pack's language server where the pack names it (`surface.trusted`: its folder, `{version}` the pin it names
    // in lsp.json `pins`, filled as the install lines are, and `{packages}` the pack's package cache).
    const named = { home: '~', packages: packagesDir(pack.rules?.sandbox) };
    const fill = (p) => expandHome(String(p).replace(/\{(home|packages)\}/g, (m, k) => named[k] ?? m));
    const servers = (pack.rules?.surface?.trusted ?? []).map((s) => ({ dir: fill(pinned(pack.lsp, s.pin, s.path)), pin: null }));
    return [...(tooling ? [{ dir: path.join(tooling, 'node_modules'), pin: null }] : []), ...servers];
  }
  if (kernel === 'lean') {
    const home = toolchainHome(config, 'lean');
    return [{ dir: path.join(home, 'bin'), pin: null }, { dir: path.dirname(leanToolchainBin(home, pin)), pin }];
  }
  return [{ dir: toolchainHome(config, kernel, undefined, pin), pin }];
}

// The pin file of a rule's kernel in the checkout's formal folder, or null.
const checkoutPin = (config) => (rule) => {
  const pinFile = path.join(formalDir(config, rule.id), KERNELS[rule.data.formal.tool].pin);
  return fs.existsSync(pinFile) ? fs.readFileSync(pinFile, 'utf8').trim() : null;
};

// The toolchain folders the rules need, each rule's kernel at the version it pins (`pinOf(rule)`: the checkout's formal
// folder by default; install-toolchains passes the base branch's) and, for a model rule, its pack's rule tooling
// (`packOf(rule)`: the pack). A folder that is missing is left to the rule's own toolchain step, which names it.
export function rulesToolchains(config, rules, packOf, pinOf = checkoutPin(config)) {
  const out = new Map();
  for (const rule of rules) {
    const tool = rule.data.formal?.tool;
    if (!Object.hasOwn(KERNELS, tool)) continue;
    const pin = pinOf(rule);
    const pack = KERNELS[tool].native ? null : packOf(rule);
    for (const want of [...(pin ? [{ kernel: tool, pin }] : []), ...(pack ? [{ pack }] : [])]) {
      try {
        for (const d of trustedDirs(config, want)) out.set(d.dir, { ...d, rule: rule.id, kernel: want.kernel ?? null });
      } catch (error) {
        if (!(error instanceof ToolchainError)) throw error;
      }
    }
  }
  return [...out.values()];
}

// Why one of `dirs` is not the toolchain recorded, or null.
export const untrusted = (dirs) => dirs.map(({ dir, pin }) => contentProblem(dir, { pin })).find(Boolean) ?? null;

// Why a toolchain folder already there is not the one recorded (`dirs`, rulesToolchains), each naming it: checked before
// any install line runs, so nothing runs from a folder changed since `install-toolchains` recorded it, or one never
// recorded (round 4 rulings). A folder not there yet is installed and recorded after. A kernel's home standing in for a
// pin that has no folder of its own (toolchainHome) is not run from, so it is not checked.
export function installedProblems(config, dirs) {
  const root = (kernel) => fs.realpathSync(path.resolve(expandHome(kernelHome(config, kernel))));
  const standIn = (d) => d.pin && d.kernel && d.kernel !== 'lean' && fs.realpathSync(d.dir) === root(d.kernel);
  return dirs.filter((d) => fs.existsSync(d.dir) && !standIn(d)).map((d) => contentProblem(d.dir, { pin: d.pin })).filter(Boolean).map((p) => `${p}: remove the folder to install it again`);
}

// The install lines CI runs for the rules in the store: each kernel's in use, then each pack's (its rule tooling, and the
// language server of a pack whose rules are native, `packs/<id>/lsp.json` `ci` with its `pins`), each once. `{home}` is
// the kernel's `rules.toolchains.<kernel>` (the folder the gate then reads, `~` as $HOME) and `{pin}` each version its
// rules pin (`pinOf(rule)`: the base branch's pin files in install-toolchains, never the change's; the engine's own pin
// of the kernel by default), so what CI installs is where the gate looks and what the approved rules pin.
export function installLines(config, { rules, kernels, packs, pinOf = (rule) => fs.readFileSync(harnessPin(rule.data.formal.tool), 'utf8').trim() }) {
  const used = new Set(rules.map((r) => r.data.formal?.tool).filter(Boolean));
  const shell = (folder) => String(folder).replace(/^~(?=\/|$)/, '$HOME');
  const quote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;
  const pins = (k) => [...new Set(rules.filter((r) => r.data.formal?.tool === k).map(pinOf).filter(Boolean))].sort().map(quote).join(' ');
  // A line with `{pin}` runs for each version the rules pin, into its own folder (`{dir}`, pinDir).
  const each = (l, k) => (l.includes('{pin}') ? `for pin in ${pins(k)}; do dir="{home}/$(printf %s "$pin" | tr -c 'A-Za-z0-9._-' '_')"; ${l.replaceAll('{pin}', '$pin').replaceAll('{dir}', '$dir')}; done` : l);
  const kernel = (k) => (kernels[k]?.ci ?? []).map((l) => each(l, k).replaceAll('{home}', shell(kernelHome(config, k))));
  // A pack's rule tooling: its pinned packages into its folder (the one the gate reads).
  const tooling = (p) => {
    const home = shell(kernelHome(config, p.id, p.rules.tooling.home));
    return [`mkdir -p "${home}" && npm install --no-save --no-audit --no-fund --prefix "${home}" ${p.rules.tooling.packages.join(' ')}`];
  };
  // A pack whose kernel is a native verifier, or whose server the gate verifies (`surface.trusted`), also installs its
  // language server, for the rules' surface check.
  const lines = [...[...used].flatMap(kernel), ...packs.flatMap((p) => [...(p.rules?.tooling ? tooling(p) : []), ...(kernels[p.rules?.kernel]?.native || p.rules?.surface?.trusted ? serverLines(p) : [])])];
  return [...new Set(lines)];
}

// The lines CI runs to install a pack's language servers (`packs/<id>/lsp.json` `ci`, each with its `pins`): what
// installLines gives CI, and what the eShop CI proof runs (scripts/rules/test/fixtures/eshop-ci/run.sh).
export const serverLines = (p) => Object.entries(p.lsp?.ci ?? {}).filter(([k]) => k !== '$comment').flatMap(([id, l]) => l.map((line) => pinned(p.lsp, id, line)));
