// Which proof approach a rule gets: the language pack of the files in its area, and that pack's kernel
// (`packs/<id>/rules.json`, from the spike's record and the per-pack trials of GEN-29). A rule whose area is in no pack
// with a kernel is reviewed in plain words only ("proven rules not supported for this stack").
import fs from 'node:fs';
import path from 'node:path';
import { loadPacks, packById, stagedModes } from '../../factory/lib/detect.mjs';
import { KERNELS } from './kernels.mjs';
import { areaFiles } from './store.mjs';
import { matchesAny } from '../../implement/lib/plan.mjs';
import { git } from '../../pipeline/lib/git.mjs';
import { CMD_LAUNCHER, renderedLauncher } from '../../factory/lib/launcher.mjs';

export const NOT_SUPPORTED = 'proven rules not supported for this stack';

// The extensions of the files a rule's area covers, as the store reads the area (areaFiles), and a named path's own (a
// rule may name a file its story is about to add).
function areaExtensions(config, area, files) {
  const named = [...areaFiles(config, area, files).files, ...area.filter((a) => !/[*?{]/.test(a))];
  return new Set(named.map((f) => path.extname(f).toLowerCase()).filter(Boolean));
}

// { supported, pack, kernel, reason }: the first pack in use (`project.languages`, else every pack) whose extensions the
// area's files have and which declares a kernel. `files`: the files to read the area in (the checkout's by default).
export function proofApproach(config, rule, files) {
  const exts = areaExtensions(config, rule.data?.area ?? [], files);
  const inUse = config.project?.languages ?? [];
  const packs = loadPacks(config.installRoot).filter((p) => !inUse.length || inUse.includes(p.id));
  const pack = packs.find((p) => (p.extensions ?? []).some((e) => exts.has(e.toLowerCase())));
  if (!pack?.rules?.kernel) return { supported: false, pack: pack?.id ?? null, kernel: null, reason: pack ? `${NOT_SUPPORTED} (${pack.id} declares no proof kernel)` : `${NOT_SUPPORTED} (no language pack covers ${[...exts].join(', ') || 'the area'})` };
  return { supported: true, pack: pack.id, kernel: pack.rules.kernel, reason: pack.rules.why };
}

// The packs whose rules.json names `tool` as their kernel: the one link between a kernel and its pack (council round 6,
// CC-1). A native kernel proves one pack's code, so it must be named by exactly one.
export const kernelPacks = (config, tool) => loadPacks(config.installRoot).filter((p) => p.rules?.kernel === tool).map((p) => p.id);

// The pack a gated rule is judged with (council round 5, SOL-20): never the change's files. A native kernel's own pack
// (the one pack naming it); else the one the approved lock entry names (recorded at approval); else the one the base
// branch's own area files choose (`rule.basePack`, select.mjs gateRules); only a rule the base does not have yet falls
// back to the checkout's files, and it has no approved lock entry to pass with.
export function rulePack(config, rule) {
  const tool = rule.data?.formal?.tool;
  const own = KERNELS[tool]?.native ? kernelPacks(config, tool) : [];
  return (own.length === 1 ? own[0] : null) ?? rule.locked?.pack ?? rule.basePack ?? proofApproach(config, rule).pack;
}

// Why the packs cannot judge a native kernel's rule (not exactly one pack names the kernel), or null.
export function kernelPackProblem(config, tool) {
  if (!KERNELS[tool]?.native) return null;
  const own = kernelPacks(config, tool);
  return own.length === 1 ? null : `${own.length ? `the packs ${own.join(' and ')} each` : 'no pack'} name${own.length ? '' : 's'} ${tool} as their kernel: a native kernel proves one pack's code`;
}

// The extensions a pack's checks read: those of its language servers (`lsp.json`), which the surface check runs.
const checkedExtensions = (pack) => new Set((pack?.lsp?.config?.lsp?.servers ?? []).flatMap((s) => s.extensions ?? []).map((e) => e.toLowerCase()));

// The first files of a list, for a problem's text.
export const listed = (found) => `${found.slice(0, 5).join(', ')}${found.length > 5 ? `, and ${found.length - 5} more` : ''}`;

// Why the app holds code of `pack`'s languages that no check of the pack reads (council round 6, SOL-26: a Kotlin file
// beside the Java the rule's checks read could write its state), or null. Each extension the pack lists that its
// language servers do not read fails while a rule is on the pack, wherever it is (tests included: round 11, SOL-45). A
// pack that evaluates its build (`surface.evaluate`) judges them per project instead (projects.mjs unreadProblems).
export function uncheckedLanguageFiles(config, pack, files) {
  const found = uncheckedLanguages(packById(config.installRoot, pack), files);
  return found.length ? `${listed(found)}: the ${pack} pack lists ${[...new Set(found.map((f) => path.extname(f).toLowerCase()))].join(', ')} but no check of it reads that language, so a rule on the pack fails while the app holds such a file` : null;
}

// The files among `files` of a language pack `p` lists and no check of it reads.
export function uncheckedLanguages(p, files) {
  const checked = checkedExtensions(p);
  const unchecked = new Set((p?.extensions ?? []).map((e) => e.toLowerCase()).filter((e) => !checked.has(e)));
  return files.filter((f) => unchecked.has(path.extname(f).toLowerCase()));
}

// Why the app holds compiled code while a native rule exists (council round 7, SOL-31: a sourceless .pyc an own module
// imports, a class on the class path loaded by name, a native library), or null: no check reads it, and the verified
// code can load it when it runs. A file of any form a pack lists (`surface.compiled`) fails closed; CI builds outside
// the checkout.
export function compiledFiles(config, files) {
  const globs = loadPacks(config.installRoot).flatMap((p) => p.rules?.surface?.compiled ?? []);
  const found = files.filter((f) => matchesAny(f, globs));
  return found.length ? `${listed(found)}: compiled code no check reads, which the verified code could load when it runs; while a native rule exists the app holds none (packs/<id>/rules.json surface.compiled)` : null;
}

// Why the app holds a symbolic link or a git submodule while a rule exists, or null (council round 9, C9-1: a link to a
// test root shipped its files under a shipped path, which no check read, in Python, Java and TypeScript alike: git lists
// a link as one entry; round 10, C10-2 and SOL-43: a submodule, a gitlink, is one entry too, and the gate's export never
// holds its files, which a recursive clone builds). Every link fails closed, to a file or a folder, and so does every
// gitlink (mode 160000) and every nested repository git lists untracked (a folder).
export function linkedFiles(config, files) {
  const gitlinks = stagedModes(config.root).filter(([mode]) => mode === GITLINK).map(([, f]) => f);
  const linked = files.filter((f) => {
    try {
      const stat = fs.lstatSync(path.join(config.root, f));
      return stat.isSymbolicLink() || stat.isDirectory();
    } catch {
      return false;
    }
  });
  const found = [...new Set([...gitlinks, ...linked.map((f) => f.replace(/\/$/, ''))])];
  return found.length ? `${listed(found)}: a symbolic link or a git submodule, which ships what it points to under its own path, where no check reads it; while a rule exists the app holds none (put the file or folder itself there)` : null;
}
const GITLINK = '160000';

// What in the app fails every rule the gate checks, whatever the rule's pack or kernel: a symbolic link or submodule
// (linkedFiles), then a git attribute that changes what ships (attributedFiles). [{ step, detail }], in the gate's order.
// `factory doctor` says it while the rules are on, before a rule exists to fail (the eShop dogfood of v0.2.103: the
// stock `* text=auto` failed the first rule's own review PR, after turning the rules on and discovery had passed).
export function appWideProblems(config, files) {
  return [['links', linkedFiles(config, files)], ['attributes', attributedFiles(config, files)]].filter(([, detail]) => detail).map(([step, detail]) => ({ step, detail }));
}

// Why a file of the app ships as other bytes than the gate reads, or null (council round 11, C11-1: `export-subst`
// expanded `$Format:%n$` into a line of code in `git archive`'s copy of a file the gate proved, where it was a comment).
// While a rule exists no file has an attribute that changes its content on checkout or in an archive, as `git
// check-attr` resolves it (every attributes file and macro included): export-subst, export-ignore, filter, ident,
// working-tree-encoding, an eol but lf, or text (set or auto) without eol=lf; and no .gitattributes of the app sets one
// of the first six, whatever it names. A git that cannot answer fails it closed. The factory's own launcher is exempt
// while it is the template's bytes, and so is the line `factory render` writes for it (launcher.mjs: council round 12).
export function attributedFiles(config, files) {
  const r = git(config.root, ['check-attr', '-z', '--stdin', ...CONTENT_ATTRIBUTES], { input: files.join('\0') });
  if (r.status !== 0) return `git check-attr cannot answer (${r.stderr.trim()}): what ships cannot be told from what the gate reads, so the rule fails`;
  const parts = r.stdout.split('\0');
  const attrs = new Map();
  for (let i = 0; i + 2 < parts.length; i += 3) attrs.set(parts[i], { ...attrs.get(parts[i]), [parts[i + 1]]: parts[i + 2] });
  const found = [...attrs].filter(([f, a]) => changesContent(a) && !renderedLauncher(config.installRoot, config.root, f)).map(([f]) => f);
  const lines = files.filter((f) => path.posix.basename(f) === '.gitattributes' && attributeLines(config, f));
  const all = [...new Set([...found, ...lines])];
  return all.length ? `${listed(all)}: a git attribute that ships other bytes than the gate reads (export-subst, export-ignore, filter, ident, working-tree-encoding, an eol but lf, or text without eol=lf), on checkout or in an archive; while a rule exists the app sets none (eol=lf keeps text as it is committed)` : null;
}
const CONTENT_ATTRIBUTES = ['export-subst', 'export-ignore', 'filter', 'ident', 'working-tree-encoding', 'eol', 'text', 'crlf'];
// The six that change content whatever else is set; `text` and the old `crlf` convert line ends unless eol=lf.
const ALWAYS = CONTENT_ATTRIBUTES.slice(0, 6);
const given = (v) => v !== undefined && v !== 'unset' && v !== 'unspecified';
const changesContent = (a) => ALWAYS.some((k) => given(a[k]) && !(k === 'eol' && a[k] === 'lf')) || ((given(a.text) || (given(a.crlf) && a.crlf !== 'input')) && a.eol !== 'lf');
// Whether a .gitattributes line sets one of the six (a macro's definition included): `name`, `name=value`, never `-name`
// or `!name`.
function attributeLines(config, rel) {
  const text = fs.readFileSync(path.join(config.root, rel), 'utf8');
  const rendered = `${CMD_LAUNCHER.path} ${CMD_LAUNCHER.attributes}`;
  return text.split('\n').some((line) => !/^\s*#/.test(line) && line.trim().replace(/\s+/g, ' ').replace(/^\//, '') !== rendered && line.trim().split(/\s+/).slice(1).some((token) => {
    const [name, value] = token.split('=');
    return ALWAYS.includes(name) && !(name === 'eol' && value === 'lf');
  }));
}
// Why a rule's area holds code of another language than its pack's, or null: a file the change adds there would be
// judged by no check of its own pack (SOL-20). Files of no pack's language (data, docs) are not code.
export function foreignAreaFiles(config, rule, pack) {
  const packs = loadPacks(config.installRoot);
  const own = new Set((packs.find((p) => p.id === pack)?.extensions ?? []).map((e) => e.toLowerCase()));
  const langOf = (f) => packs.find((p) => (p.extensions ?? []).some((e) => e.toLowerCase() === path.extname(f).toLowerCase()));
  const foreign = areaFiles(config, rule.data?.area ?? []).files.filter((f) => langOf(f) && !own.has(path.extname(f).toLowerCase()));
  return foreign.length ? `${foreign.map((f) => `${f} (${langOf(f).id})`).join(', ')} in ${rule.id}'s area: ${rule.id} is proved with the ${pack} pack, so its area holds ${pack} code only; move the file out of the area` : null;
}
