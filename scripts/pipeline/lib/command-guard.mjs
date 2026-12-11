// Command guard (PreToolUse): shell commands no pipeline agent may run in this repository, listed as regular expressions
// in `storyGuard.denyCommands`. People and interactive sessions are not bound: the guard applies to pipeline children
// (PIPELINE_CHILD=1) only, and to the shell tools of every agent CLI.
//
// Each entry is matched without regard to case against the command as written and against it with line continuations,
// quotes, backticks and backslashes removed and each run of spaces and tabs made one space. Line breaks stay, so
// `[^;&|\n]` in an entry still means "up to the next `;`, `&`, `|` or line break". It matches text: a command built
// when it runs (a variable, a decoded string, a brace expansion, a script written with the Write tool) is not seen.

// The shell tools of every agent CLI. Kept here, in a module with no imports, because config.mjs loads this module to
// check the entries and the factory guard (which imports config.mjs) reads the same list.
export const SHELL_TOOL = /^(bash|shell|run_shell_command|execute_command|run_in_terminal|terminal|exec|local_shell|powershell)$/i;

// The command as written, and the same command without line continuations, quotes (a `$` before one too, so `$''` and
// `$""` go), backticks and backslashes, with each run of spaces and tabs made one space.
export function commandTexts(command) {
  const normalized = command
    .replace(/\\\n/g, '')
    .replace(/\$(?=['"])/g, '')
    .replace(/[\\'"`]/g, '')
    .replace(/[ \t]+/g, ' ');
  return [command, normalized];
}

// The first entry that matches either text of the command, or null.
export function deniedBy(patterns, command) {
  const texts = commandTexts(command);
  return patterns.find((p) => {
    const re = new RegExp(p, 'i');
    return texts.some((t) => re.test(t));
  }) ?? null;
}

export function commandGuard(config, payload, env = process.env) {
  if (env.PIPELINE_CHILD !== '1' || !SHELL_TOOL.test(String(payload.tool_name ?? ''))) return null;
  const raw = payload.tool_input?.command;
  const command = Array.isArray(raw) ? raw.join(' ') : typeof raw === 'string' ? raw : null;
  if (!command) return null;
  const pattern = deniedBy(config.storyGuard?.denyCommands ?? [], command);
  if (pattern === null) return null;
  return `Command guard: this command matches \`${pattern}\` in storyGuard.denyCommands, which pipeline agents may not run in this repository. Do the work another way, or say in your result why it needs this command, for a person to decide.`;
}

// Entries that do not compile; loadConfig fails on them, so the hook denies every pipeline agent call.
export function denyCommandProblems(config) {
  const problems = [];
  (config.storyGuard?.denyCommands ?? []).forEach((p, i) => {
    try {
      new RegExp(p, 'i');
    } catch (error) {
      problems.push(`storyGuard.denyCommands[${i}] is not a regular expression: ${error.message}`);
    }
  });
  return problems;
}
