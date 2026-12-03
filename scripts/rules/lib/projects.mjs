// What the app's build compiles, against what the checks read (council round 12, the lead's rulings on SOL-46 and SOL-47:
// a csproj line took the guarded file out of every project the language server loaded, so it read the file as a loose one
// and found no reader and no writer; another compiled a `.inc` file, and a build target wrote and compiled a file, which
// no check read). A pack that builds through project files evaluates them in the gate's sandbox (its `surface.evaluate`
// script: packs/dotnet/lsp/evaluate.mjs), and this judges that evaluation as data:
//   - every evaluation of the solution's projects compiles exactly the app's tracked files of the checked languages
//     (none outside the repository, none of another extension, none generated or untracked, none of the rule store),
//     in every configuration the pack evaluates;
//   - a project outside the solution compiles no file of the app;
//   - no analyzer or source generator comes from the app (an analyzer file in the repository, a project referenced as
//     one), and no MSBuild file of the app, imported by the build or not (council round 13, SOL-50), declares a target or
//     a task (each runs at build time and can write the code that ships) or decides what compiles from an input the gate
//     cannot fix.
// Each breach is a problem that names the file. The build-time rules (targets, tasks, analyzers, what decides the
// compiled files) apply only to the rule's projects (council round 14, C14-MAUI and SOL-61: eShop's MAUI projects, and a
// test project copying its test data, blocked every dotnet rule though neither can change what the rule's code compiles
// to): a project that compiles a file of the rule's or references one that does, through any number of references,
// and the MSBuild files they import; a tracked MSBuild file no evaluation imports (a conditional import the gate never
// took: SOL-50) is judged too. Packages and the SDK are trusted like the toolchain (proven-rules.md). The language server
// loads only the rule's projects and what they reference (council round 15, SOL-64 and C15-RESTORE: surface.mjs
// ruleScope, a solution filter written from the project files as written, before the restore): a project of the solution
// the evaluation finds among them that the filter left out fails, since its files went unread.
import path from 'node:path';
import { checkoutPath, isInside, reached } from '../../pipeline/lib/util.mjs';
import { listed } from './approach.mjs';

// The pack's evaluation script's arguments after its output file (packs/dotnet/lsp/evaluate.mjs), from the app's files
// `files` (checkout paths: surface.mjs appFiles) and the pack's `surface.evaluate` spec: the project files to evaluate
// (`projects`), then after `--read` every MSBuild file to read as written (msbuildFiles).
export function evaluationArgs(files, spec) {
  return [...withExtensions(files, spec.projects), '--read', ...msbuildFiles(files, spec)];
}

// The app's MSBuild files among its files `files` (checkout paths: surface.mjs appFiles), by the pack's
// `surface.evaluate` spec: the project files (`projects`) and the files of the extensions `imports` names. The one list
// of them: the evaluation reads them as written, and the restore fetches the MSBuild SDKs they name (council round 17,
// FU-R17-CC-2: packs/dotnet/lsp/prepare.mjs, through surface.mjs msbuildList).
export function msbuildFiles(files, spec) {
  return [...withExtensions(files, spec.projects), ...withExtensions(files, spec.imports)];
}

const withExtensions = (files, extensions) => files.filter((f) => (extensions ?? []).includes(path.extname(f).toLowerCase()));

// The problems of `evaluation` (the pack script's JSON) for the checkout `root`: `checked` the app's files the checks
// read (checkout paths; the rule store's adapters, the gate's own projects, are none); `ruleFiles` the rule's own (its
// area and state: checkout paths), or null for every project; `loaded` the projects the language server loads (absolute),
// or null for the whole solution; `unread` the app's files of a language the pack lists and no check reads (checkout
// paths: approach.mjs uncheckedLanguages); `apart` the file-based programs that cannot name the rule's code
// (programsApart), which no project compiles and none needs to.
export function compileSetProblems(root, evaluation, checked, ruleFiles = null, loaded = null, unread = [], apart = new Set()) {
  if (evaluation.error) return [`${evaluation.error}: what the app compiles cannot be read, so the check fails closed`];
  if (!evaluation.solution) return ['the repository has no single .slnx or .sln at its root, so the language server loads no project and what the app compiles cannot be read: the check fails closed'];
  const rel = (abs) => checkoutPath(root, abs);
  const ctx = { rel, inRepo: (abs) => isInside(abs, root), said: (e) => `${rel(e.project)} (${e.configuration}${e.targetFramework ? `, ${e.targetFramework}` : ''})`, wanted: new Set(checked.filter((f) => !apart.has(f))), inSolution: new Set(evaluation.solutionProjects), compiledBy: new Map() };
  ctx.tracked = new Set((evaluation.tracked ?? []).map((f) => f.file));
  const evaluations = evaluation.evaluations ?? [];
  const owned = ruleFiles && new Set(ruleFiles);
  const rules = rulesProjects(evaluations, owned, rel);
  const judged = judgedFiles(evaluations, rules);
  const problems = [...(evaluation.tracked ?? []).filter((f) => judged(f.file)).flatMap((f) => fileProblems(rel(f.file), f, 'an MSBuild file of the app')), ...evaluations.flatMap((e) => (e.error ? [`${rel(e.project)}: ${e.error}; what it compiles cannot be read (failing closed)`] : [...compiledProblems(ctx, e), ...(rules(e.project) ? buildTimeProblems(ctx, e) : [])])), ...unloaded(ctx, evaluations, rules, loaded), ...unreadProblems(ctx, evaluations, unreadScope(evaluations, owned, rel, rules), unread)];
  return [...new Set([...problems, ...uncompiled(ctx, problems.length)])];
}

// Whether a project is one of the rule's (compileSetProblems): with `ruleFiles` (checkout paths), it compiles one of
// them in some evaluation, or references a project that does, through any number of references; without, every one.
function rulesProjects(evaluations, ruleFiles, rel) {
  if (!ruleFiles) return () => true;
  const evaluated = evaluations.filter((e) => !e.error);
  const referrers = new Map();
  for (const e of evaluated) for (const r of e.references) referrers.set(r.path, [...(referrers.get(r.path) ?? []), e.project]);
  const own = reached(compilers(evaluated, ruleFiles, rel), (p) => referrers.get(p) ?? []);
  return (project) => own.has(project);
}

// The file-based programs (the pack's `surface.programs`: surface.mjs filePrograms, [{ file, projects }], `file` a checkout
// path, `projects` the projects its directives name, absolute, null for one that resolves to none) that cannot name the
// rule's code (dogfood c48: an eShop fix added a .NET 10 program naming Catalog.API, and every dotnet rule failed on it
// as a loose file): no project compiles the file, and each project it names is evaluated and is none of the rule's (it
// neither compiles a file of the rule's, `ruleFiles` checkout paths, nor references one that does), like a project the
// language server does not load (surface.mjs outsideFiles). A program naming one of the rule's projects, or one the
// evaluation does not hold, stays a loose file and fails closed; without the rule's files every project is the rule's.
export function programsApart(root, evaluation, programs, ruleFiles = null) {
  const rel = (abs) => checkoutPath(root, abs);
  const evaluations = evaluation.evaluations ?? [];
  const evaluated = new Set(evaluations.filter((e) => !e.error).map((e) => e.project));
  const compiled = new Set(evaluations.flatMap((e) => e.compile ?? []).map(rel));
  const rules = rulesProjects(evaluations, ruleFiles && new Set(ruleFiles), rel);
  return new Set(programs.filter((p) => !compiled.has(p.file) && p.projects.every((x) => x && evaluated.has(x) && !rules(x))).map((p) => p.file));
}

// The projects that compile one of the rule's files (checkout paths) in some evaluation.
const compilers = (evaluations, ruleFiles, rel) => evaluations.filter((e) => !e.error && e.compile.some((f) => ruleFiles.has(rel(f)))).map((e) => e.project);

// The projects whose files of a language no check reads are a problem (unreadProblems): those that compile a file of
// the rule's, those that reference them (which can call the rule's code) and those they reference (the code the rule's
// code runs), through any number of references; without the rule's files, the rule's projects and what they reference.
// A project only a referrer references (eShop's Identity.API, which Ordering.FunctionalTests references beside
// Ordering.API) can name none of the rule's code, so its views run beside it in no build of the rule's.
function unreadScope(evaluations, ruleFiles, rel, rules) {
  if (!ruleFiles) return neededProjects(evaluations, rules);
  const references = (p) => evaluations.filter((e) => e.project === p && !e.error).flatMap((e) => e.references.map((r) => r.path));
  return new Set([...evaluations.filter((e) => rules(e.project)).map((e) => e.project), ...reached(compilers(evaluations, ruleFiles, rel), references)]);
}

// The projects of the solution the language server must load that `loaded` (absolute, or null: the whole solution) leaves
// out: the rule's projects and every project they reference, through any number of references, as evaluated.
function unloaded(ctx, evaluations, rules, loaded) {
  if (!loaded) return [];
  return [...neededProjects(evaluations, rules)].filter((p) => ctx.inSolution.has(p) && !loaded.has(p)).map((p) => `${ctx.rel(p)} is one of the rule's projects (it compiles a file of the rule's or references a project that does) or one they reference, as evaluated, but the project files as written left it out of the projects the language server loads, so no check reads its files (failing closed)`);
}

// The rule's projects and every project they reference, through any number of references, as evaluated.
function neededProjects(evaluations, rules) {
  const references = (p) => evaluations.filter((e) => e.project === p && !e.error).flatMap((e) => e.references.map((r) => r.path));
  return reached(evaluations.filter((e) => rules(e.project)).map((e) => e.project), references);
}

// The files of a language no check reads (`unread`, checkout paths: council round 6, SOL-26) that the rule's code is
// built or run with (council round 14, C14-MAUI): each one a project of `needed` (unreadScope) takes in (an item of any
// kind the evaluation lists: evaluate.mjs `items`) or holds in its folder. A web front end's Razor, in a project that
// neither references the rule's code nor is referenced by it, never runs beside it and is no problem; the same file in
// the rule's project, in a project that references it, or in one it references, is.
function unreadProblems(ctx, evaluations, needed, unread) {
  if (!unread.length) return [];
  const taken = new Map();
  for (const e of evaluations) if (needed.has(e.project)) for (const f of [...(e.compile ?? []), ...(e.items ?? [])]) if (!taken.has(ctx.rel(f))) taken.set(ctx.rel(f), e.project);
  const folder = (p) => path.posix.dirname(ctx.rel(p));
  return unread.flatMap((f) => {
    const by = taken.get(f) ?? [...needed].find((p) => folder(p) === '.' || f.startsWith(`${folder(p)}/`));
    return by ? [`${f} is ${path.extname(f).toLowerCase()} code, which no check reads, and ${ctx.rel(by)}, one of the rule's projects or one they reference, builds it in or holds it in its folder (failing closed)`] : [];
  });
}

// Whether a tracked MSBuild file (absolute) is judged as written: a project file of the rule's, a file a rule's project
// imports, or one no evaluation imports and no project is (a project of no rule, and what only such projects import, is
// not).
function judgedFiles(evaluations, rules) {
  const projects = new Set(evaluations.map((e) => e.project));
  const importers = new Map();
  for (const e of evaluations) for (const f of e.files ?? []) if (f.file) importers.set(f.file, [...(importers.get(f.file) ?? []), e.project]);
  return (file) => (projects.has(file) ? rules(file) : !importers.has(file) || importers.get(file).some(rules));
}

// What one evaluation compiles that the checks do not read: in a project of the solution, a file outside the repository
// or none of the checked files; in another project, any file of the app. Records what the solution compiles per
// configuration (`ctx.compiledBy`).
function compiledProblems(ctx, e) {
  const { rel, inRepo, said } = ctx;
  if (!ctx.inSolution.has(e.project)) return e.compile.filter(inRepo).map((file) => `${rel(file)} is compiled by ${said(e)}, a project the solution does not hold, which no check loads`);
  const seen = ctx.compiledBy.get(e.configuration) ?? new Set();
  ctx.compiledBy.set(e.configuration, seen);
  return e.compile.flatMap((file) => {
    seen.add(rel(file));
    if (!inRepo(file)) return [`${said(e)} compiles ${file}, outside the repository, which no check reads`];
    return ctx.wanted.has(rel(file)) ? [] : [`${said(e)} compiles ${rel(file)}, which is no tracked file the checks read (another extension, a generated or untracked file, or the rule store's)`];
  });
}

// What runs or decides at build time from the app: an analyzer file in the repository, a project referenced as an
// analyzer, a target or task declared in a file of the app the build imports (or in a part no file is named for), and in
// such a file what decides the compiled files from an input the gate cannot fix (evaluate.mjs compileInputs: an
// environment variable, a condition on anything but Configuration and TargetFramework).
function buildTimeProblems(ctx, e) {
  const { rel, inRepo, said } = ctx;
  // A tracked file is judged as written (fileProblems); a part the build imports from elsewhere in the repository (or
  // from no named file) is judged here.
  const own = e.files.filter((x) => x.file === null || (inRepo(x.file) && !ctx.tracked.has(x.file)));
  const named = (f) => (f.file === null ? 'a part of the build the preprocessed project names no file for' : rel(f.file));
  return [
    ...own.flatMap((f) => fileProblems(named(f), f, `imported by ${said(e)}`)),
    ...e.analyzers.filter(inRepo).map((a) => `${said(e)} loads the analyzer ${rel(a)} from the repository, which runs code at build time that no check reads`),
    ...e.references.filter((x) => /analyzer/i.test(x.outputItemType)).map((r) => `${said(e)} references ${rel(r.path)} as an analyzer (a source generator built from the app), which writes code at build time that no check reads`),
  ];
}

// What an MSBuild file (`f`: its targets, tasks and inputs, evaluate.mjs) named `name` says that the build may not: it
// decides what compiles from what the gate cannot fix, or declares a target or a task.
function fileProblems(name, f, how) {
  return [
    ...(f.inputs?.length ? [`${name}, ${how}, decides what compiles from what the gate cannot fix (${f.inputs.slice(0, 3).join('; ')}): the gate evaluates Debug and Release and each target framework only, so a Compile item, an Import, the properties that choose the default items or the constants #if reads (DefineConstants) and TargetFramework and Configuration read nothing else (no environment variable, no condition function)`] : []),
    ...(f.targets.length || f.tasks.length ? [`${name}, ${how}, declares ${[...f.targets.map((n) => `the target ${n}`), ...f.tasks.map((n) => `the task ${n}`)].join(', ')}, which runs at build time and can write the code that ships`] : []),
  ];
}

// The checked files a configuration's solution does not compile (the server reads each as a loose file), or, with no
// other problem, a solution that compiles nothing.
function uncompiled(ctx, found) {
  const out = [...ctx.compiledBy].flatMap(([configuration, files]) => {
    const missing = [...ctx.wanted].filter((f) => !files.has(f));
    return missing.length ? [`${listed(missing)}: compiled by no project of the solution in ${configuration}, so the language server reads it as a loose file`] : [];
  });
  return !ctx.compiledBy.size && ctx.wanted.size && !found ? ['no project of the solution compiles a file of the app, so the language server reads every file as a loose one'] : out;
}
