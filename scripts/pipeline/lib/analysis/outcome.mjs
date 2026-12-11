// Whether an analysis tool's run completed: the one rule the local slots (runner.mjs) and the generated CI script
// (.factory/bin/analysis/ci.mjs, which gets a copy of this file) both apply. A run that did not complete is a failure,
// never a clean result. No imports: it ships next to the CI script.

// The statuses of a tool run that completed: only such a run's findings, or their absence, say anything.
export const COMPLETED = ['ok', 'findings'];

// A tool's parsed findings split by its `ruleFilter` (the rules this tool entry is for; a trailing `*` matches a
// prefix): { kept, dropped }. Without a filter, everything is kept.
export function filterRules(tool, findings) {
  if (!tool.ruleFilter?.length) return { kept: findings, dropped: [] };
  const matches = (f) => tool.ruleFilter.some((r) => (r.endsWith('*') ? String(f.rule).startsWith(r.slice(0, -1)) : r === f.rule));
  return { kept: findings.filter(matches), dropped: findings.filter((f) => !matches(f)) };
}

// How many dropped diagnostics a failure message names.
const NAMED_DROPPED = 3;
const where = (f) => `${f.rule} ${f.file ?? '(no file)'}${f.line ? `:${f.line}` : ''}`;

// A command line (a `run` string) runs through `sh -c`, which exits 128 + n when a signal n stopped the command it ran.
// A program run directly (an argv list) owns its exit code, and Windows' cmd.exe has no such rule, so only a command
// line's exit outside Windows is read this way. A command line's own failure code in that range is a failed run too.
// A command line whose exit is a count (a scanner's number of flaws) maps the count to 1 before it exits.
const SHELL_SIGNAL_EXITS = { min: 129, max: 159 };
const shellReportsSignal = (tool, exit) => typeof tool.run === 'string' && process.platform !== 'win32' && exit >= SHELL_SIGNAL_EXITS.min && exit <= SHELL_SIGNAL_EXITS.max;

// Why a run did not complete, or null when it did. `exit` is the tool's exit status (null: a signal stopped it),
// `parsed` what its parser read before the rule filter, `dropped` what the filter left out.
//   - A tool a signal stopped, whatever it printed before, and a command line whose shell says a signal stopped it.
//   - A non-zero exit with nothing parsed, unless the exit is one of the tool's `cleanExit` (default [0]).
//   - With `failOnDroppedErrors`, a non-zero exit whose filter dropped an error-level diagnostic: the command failed
//     outside the rules the tool is for (a build that did not compile, so part of the code was never analysed).
// A linter limited by `ruleFilter` that exits non-zero on the rules it leaves out parsed something: it completed.
export function runFailure(tool, { exit, parsed, dropped }) {
  if (exit === 0) return null;
  if (exit === null) return `${tool.id} was stopped by a signal before it exited, so the run did not complete`;
  if (shellReportsSignal(tool, exit)) return `${tool.id} exited ${exit}, which a shell uses for a command a signal stopped (or the tool's own failure code), so the run did not complete`;
  if (!parsed.length && !(tool.cleanExit ?? [0]).includes(exit)) return `${tool.id} exited ${exit} and nothing it printed could be read as a finding, so the run did not complete (if ${exit} means a clean run of this tool, list it in cleanExit)`;
  const errors = tool.failOnDroppedErrors ? dropped.filter((f) => f.level === 'error') : [];
  if (errors.length) return `${tool.id} exited ${exit}: the command failed outside the rules this tool is for (${errors.slice(0, NAMED_DROPPED).map(where).join(', ')})`;
  return null;
}
