#!/usr/bin/env node
// The dotnet pack's MSBuild evaluation under the rule gate (council round 12, SOL-46 and SOL-47: a csproj line moved the
// guarded file out of every project the language server loaded, and another compiled a `.inc` file or a file a target
// wrote, so no check read what ships). Run by the surface check in its sandbox, after the restore and before the
// language server, with the checkout as its working folder:
//   node evaluate.mjs <out.json> <project>... [--read <MSBuild file>...]
// For the solution's projects (the only .slnx or .sln at the root, as roslyn-proxy.mjs opens it) and each project named,
// in Debug and in Release and for each of a project's target frameworks, `dotnet msbuild -getItem` (an evaluation: no
// target runs) gives its Compile, Analyzer and ProjectReference items and the files of its other input items
// (INPUT_ITEMS), and its preprocessed form (`-pp`) every file it imports, each with the targets and tasks it declares.
// Writes { solution, solutionProjects, evaluations: [{ project, configuration, targetFramework, compile, analyzers,
// items, references: [{ path, outputItemType }], files: [{ file, targets,
// tasks, inputs }], error }], tracked: [{ file, targets, tasks, inputs }] } to <out.json>, `tracked` each file after
// `--read` (every tracked MSBuild file of the app) as written; the gate judges it (scripts/rules/lib/projects.mjs). Paths are absolute, through
// links.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { findSolution } from './scope.mjs';
import { solutionProjects } from './slnf.mjs';
import { isMain, realPath } from '../../../scripts/pipeline/lib/util.mjs';

// The sections of a preprocessed project (`-pp`), each { file, text }: an import's banner comment names the file that
// follows it (its last line that is an absolute path), to the next banner; `file` is null after a banner naming none
// (msbuild writes one where an import ends with nothing after it: what follows is judged as an unknown file's).
export function preprocessedFiles(text) {
  const banner = /<!--\r?\n={20,}\r?\n([\s\S]*?)\r?\n={20,}\r?\n-->/g;
  const marks = [...text.matchAll(banner)].map((m) => ({ file: m[1].split(/\r?\n/).map((l) => l.trim()).filter((l) => /^(?:\/|[A-Za-z]:[\\/])/.test(l)).pop() ?? null, from: m.index + m[0].length, at: m.index }));
  return marks.map((m, i) => ({ file: m.file, text: text.slice(m.from, marks[i + 1]?.at ?? text.length) }));
}

// The targets and tasks a file's own section declares (its comments aside): { targets: [names], tasks: [names] }.
export function declared(text) {
  const code = text.replace(/<!--[\s\S]*?-->/g, '');
  const of = (tag) => [...code.matchAll(new RegExp(`<${tag}\\b([^>]*)>`, 'g'))].map((m) => /\b(?:Name|TaskName)\s*=\s*"([^"]*)"/.exec(m[1])?.[1] ?? '(unnamed)');
  return { targets: of('Target'), tasks: of('UsingTask') };
}

// What decides a file's compiled files and is no input the gate can fix (council round 12, the lead's ruling on
// conditions: the gate evaluates Debug and Release and each target framework, and no other value; round 13, R13-3: an
// `<Otherwise>`, an `Exists()` condition and a Configuration default the gate never evaluated each chose code it never
// read): each `Compile` item (its Include, Exclude, Remove and Update) with its own condition and those of the ItemGroup,
// When, Otherwise and Import around it, each property that decides the default items (DECIDING) or the constants `#if`
// reads (CONSTANTS: council round 14, acceptance B, a DefineConstants set from a build property), and TargetFramework,
// TargetFrameworks and Configuration (LITERAL: the gate sets them itself, so the app gives them literals, Configuration
// one the gate evaluates), with its conditions, may reference only Configuration, TargetFramework, the project's and
// the file's own folder, and, for such a property, itself. An `<Otherwise>` is decided by every `<When>` of its
// `<Choose>`, and a `<When>` by the ones before it. Any other `$(Name)` (an environment variable reads as one), a
// property function `$([...])`, an item `@(...)` or metadata `%(...)` there is named, and so is a condition function
// (`Exists(...)`, `HasTrailingSlash(...)`: the file system or the machine decides): ["<Compile Include> reads $(SRC)",
// "<Compile Condition> calls Exists(...)", ...]. An Import's own condition is judged too: what it brings in is read where
// the file is (projects.mjs reads every tracked MSBuild file). Comments aside.
export const FIXED = ['Configuration', 'TargetFramework', 'MSBuildProjectDirectory', 'MSBuildThisFileDirectory'];
export const DECIDING = ['EnableDefaultItems', 'EnableDefaultCompileItems', 'DefaultItemExcludes', 'DefaultItemExcludesInProjectFolder', 'DefaultExcludesInProjectFolder'];
const CONSTANTS = ['DefineConstants', 'DefineDebug', 'DefineTrace'];
const LITERAL = ['TargetFramework', 'TargetFrameworks', 'Configuration'];
export const CONFIGURATIONS = ['Debug', 'Release'];
export function compileInputs(text) {
  const code = text.replace(/<!--[\s\S]*?-->/g, '');
  const out = [];
  const stack = [];
  for (const m of code.matchAll(/<(\/?)([\w.]+)((?:\s+[\w.:]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g)) {
    const [, closing, name, raw, selfClosing] = m;
    const open = stack.map((e) => e.name).lastIndexOf(name);
    if (closing) {
      if (open >= 0) stack.splice(open);
      continue;
    }
    const a = Object.fromEntries([...raw.matchAll(/([\w.:]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((x) => [x[1], x[2] ?? x[3]]));
    for (const [where, value, own] of decidingValues(code, m, a, stack)) out.push(...unfixed(value, own).map((ref) => `${where} reads ${ref}`), ...(/Condition>$/.test(where) ? calls(value).map((c) => `${where} calls ${c}(...)`) : []));
    out.push(...configurationValue(code, m, stack));
    if (!selfClosing) stack.push({ name, conditions: branchConditions(name, a, stack) });
  }
  return [...new Set(out)];
}
// The conditions an element opened with `a` decides by, as [where, condition]: its own, and for a `<When>` or an
// `<Otherwise>` those of the `<When>`s before it in its `<Choose>` (recorded on the Choose as they open).
function branchConditions(name, a, stack) {
  const choose = ['When', 'Otherwise'].includes(name) && stack.at(-1)?.name === 'Choose' ? stack.at(-1) : null;
  const earlier = choose ? [...(choose.whens ??= [])] : [];
  const own = a.Condition !== undefined ? [[`<${name} Condition>`, a.Condition]] : [];
  if (choose && name === 'When') choose.whens.push(...own);
  return [...earlier.map(([, c]) => [`<${name}> after <When Condition>`, c]), ...own];
}
// The values of the element `m` (attributes `a`, open elements `stack`) that decide the compiled files, each [where,
// value, the property's own name or null]: a Compile item's (outside a target), an Import's condition, and a deciding
// or literal property's, with the conditions of the groups, branches and imports around it.
function decidingValues(code, m, a, stack) {
  const name = m[2];
  const property = [...DECIDING, ...CONSTANTS, ...LITERAL].includes(name) && stack.at(-1)?.name === 'PropertyGroup' ? name : null;
  const item = name === 'Compile' && !stack.some((e) => e.name === 'Target') ? ['Include', 'Exclude', 'Remove', 'Update', 'Condition'].filter((k) => k in a).map((k) => [`<Compile ${k}>`, a[k]]) : [];
  const imported = name === 'Import' && 'Condition' in a ? [['<Import Condition>', a.Condition]] : [];
  const values = [...item, ...imported, ...(property ? [[`<${name} Condition>`, a.Condition ?? ''], [`<${name}>`, code.slice(m.index + m[0].length, code.indexOf(`</${name}>`, m.index))]] : [])];
  const around = values.length ? stack.filter((e) => ['ItemGroup', 'PropertyGroup', 'When', 'Otherwise', 'ImportGroup'].includes(e.name)).flatMap((e) => e.conditions) : [];
  return [...values, ...around].map(([where, value]) => [where, value, property]);
}
// A Configuration the app sets to a value the gate does not evaluate (a default of `Ship` builds code under a
// configuration no check read).
function configurationValue(code, m, stack) {
  if (m[2] !== 'Configuration' || stack.at(-1)?.name !== 'PropertyGroup') return [];
  const value = code.slice(m.index + m[0].length, code.indexOf('</Configuration>', m.index)).trim();
  return CONFIGURATIONS.includes(value) || /[$@%]\(/.test(value) ? [] : [`<Configuration> is ${value.slice(0, 40) || 'empty'}, which the gate does not evaluate (it evaluates ${CONFIGURATIONS.join(' and ')})`];
}
// The references in `value` the gate cannot fix: an item, metadata, a property but FIXED (and `own`); a property
// function (`$([System.Environment]::...)`) names no fixed property, so it is one.
const unfixed = (value, own) => [...String(value).matchAll(/([$@%])\(([^)]*)\)/g)].filter((m) => m[1] !== '$' || !(FIXED.includes(m[2].trim()) || m[2].trim() === own)).map((m) => m[0].slice(0, 80));
// The functions a condition calls (Exists, HasTrailingSlash), quoted text and references aside: [name].
const calls = (condition) => [...String(condition).replace(/'[^']*'/g, "''").replace(/[$@%]\([^)]*\)/g, '').matchAll(/([A-Za-z_][\w.]*)\s*\(/g)].map((x) => x[1]).filter((n) => !/^(?:and|or|not)$/i.test(n));

// The items besides Compile that name a file the build takes in: the SDK's Razor compiler reads .razor and .cshtml
// from these (its RazorComponent and RazorGenerate items, made from Content), and AdditionalFiles feed any source
// generator. Their files, as `items`, tell which project builds a file of a language no check reads (projects.mjs).
export const INPUT_ITEMS = ['Content', 'None', 'AdditionalFiles', 'EmbeddedResource', 'RazorComponent', 'RazorGenerate'];

// One evaluation of `project` (absolute) in `configuration` (and `targetFramework`, when named), in `work`.
function evaluate(project, configuration, targetFramework, work) {
  const pp = path.join(work, `pp-${Math.random().toString(36).slice(2)}.xml`);
  const props = [`-p:Configuration=${configuration}`, ...(targetFramework ? [`-p:TargetFramework=${targetFramework}`] : [])];
  const msbuild = (args) => spawnSync('dotnet', ['msbuild', project, '-nologo', ...args, ...props], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  // Two runs: msbuild writes an empty preprocessed project when -getItem asks for items too.
  const r = msbuild(['-getItem:Compile', '-getItem:Analyzer', '-getItem:ProjectReference', ...INPUT_ITEMS.map((i) => `-getItem:${i}`), '-getProperty:TargetFrameworks']);
  msbuild([`-pp:${pp}`]);
  const base = { project, configuration, targetFramework: targetFramework ?? null };
  let json;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    return { ...base, error: `dotnet msbuild cannot evaluate it (exit ${r.status}): ${`${r.stdout}${r.stderr}`.trim().split('\n').slice(-3).join(' ').slice(0, 400)}` };
  }
  const items = json.Items ?? {};
  const full = (list) => (list ?? []).map((i) => realPath(i.FullPath ?? path.resolve(path.dirname(project), i.Identity)));
  const files = fs.existsSync(pp) && fs.statSync(pp).size ? preprocessedFiles(fs.readFileSync(pp, 'utf8')).map((s) => ({ file: s.file && realPath(s.file), ...declared(s.text), inputs: compileInputs(s.text) })) : null;
  fs.rmSync(pp, { force: true });
  return {
    ...base,
    frameworks: String(json.Properties?.TargetFrameworks ?? '').split(';').map((f) => f.trim()).filter(Boolean),
    compile: full(items.Compile),
    analyzers: full(items.Analyzer),
    items: full(INPUT_ITEMS.flatMap((i) => items[i] ?? [])),
    references: (items.ProjectReference ?? []).map((i) => ({ path: realPath(i.FullPath ?? i.Identity), outputItemType: i.OutputItemType ?? '' })),
    files: files ?? [],
    ...(files ? {} : { error: 'dotnet msbuild wrote no preprocessed project' }),
  };
}

// Every evaluation of a project: each configuration, and in each, each target framework of a multi-targeted project.
function evaluations(project, work) {
  return CONFIGURATIONS.flatMap((configuration) => {
    const outer = evaluate(project, configuration, null, work);
    if (outer.error || !outer.frameworks.length) return [outer];
    return outer.frameworks.map((tf) => evaluate(project, configuration, tf, work));
  });
}

function main() {
  const [out, ...rest] = process.argv.slice(2);
  const at = rest.indexOf('--read');
  const named = at < 0 ? rest : rest.slice(0, at);
  const tracked = at < 0 ? [] : rest.slice(at + 1);
  const root = process.cwd();
  const solution = findSolution(root);
  let listed = [];
  let error = null;
  try {
    listed = solution ? solutionProjects(path.join(root, solution)).map((p) => realPath(path.resolve(root, p))) : [];
  } catch (e) {
    error = `the solution ${solution} cannot be read (${e.message})`;
  }
  const projects = [...new Set([...listed, ...named.map((p) => realPath(path.resolve(root, p)))])];
  const work = path.dirname(path.resolve(out));
  // Every tracked MSBuild file of the app, as written, whether a build imports it or not (council round 13, SOL-50: an
  // Import under a CI-only condition brought a target the evaluation never saw).
  const files = tracked.map((f) => realPath(path.resolve(root, f))).filter((f) => fs.existsSync(f)).map((file) => {
    const text = fs.readFileSync(file, 'utf8');
    return { file, ...declared(text), inputs: compileInputs(text) };
  });
  const result = { solution: solution ? realPath(path.join(root, solution)) : null, solutionProjects: listed, error, tracked: files, evaluations: projects.flatMap((p) => (fs.existsSync(p) ? evaluations(p, work) : [{ project: p, error: 'the project file does not exist' }])) };
  fs.writeFileSync(out, JSON.stringify(result));
  return 0;
}

if (isMain(import.meta.url)) process.exit(main());
