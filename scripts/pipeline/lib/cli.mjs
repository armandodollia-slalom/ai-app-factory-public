import { activeStory, resolveStory } from './stories.mjs';
import { setting } from './settings.mjs';
import { isDisabled, repoRoot } from './config.mjs';
import { syncRecords } from './overlay.mjs';

export function parseArgs(argv, valueFlags = new Set()) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const [key, inline] = arg.slice(2).split('=', 2);
    if (inline !== undefined) flags[key] = inline;
    else if (argv[i + 1] && !argv[i + 1].startsWith('--') && valueFlags.has(key)) flags[key] = argv[++i];
    else flags[key] = true;
  }
  return { positional, flags };
}

// Hook payloads arrive on a pipe or a socket. Read it as a stream: fs.readFileSync(0) after touching
// process.stdin (isTTY) sees a non-blocking socket and throws EAGAIN on payloads over the socket buffer
// (about 8 kB), which used to be read as "no payload".
export async function readStdin(stream = process.stdin) {
  if (stream.isTTY) return '';
  let text = '';
  stream.setEncoding?.('utf8');
  for await (const chunk of stream) text += chunk;
  return text;
}

// The hook payload, strictly: { payload } or { error } (unreadable, or not a JSON object). Guard decisions use
// this and fail closed on an error.
export async function readPayloadStrict(stream = process.stdin) {
  let text;
  try {
    text = await readStdin(stream);
  } catch (error) {
    return { error: `the tool call could not be read (${error.code ?? error.message})` };
  }
  if (!text.trim()) return { payload: {}, empty: true };
  try {
    const payload = JSON.parse(text);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { error: 'the tool call is not a JSON object' };
    if (payload.__factory_unreadable) return { error: `the tool call could not be read upstream (${payload.__factory_unreadable})` };
    return { payload };
  } catch (error) {
    return { error: `the tool call is not valid JSON (${error.message.slice(0, 80)}; ${text.length} bytes)` };
  }
}

// For events that only inform (stop, session start): a payload that cannot be read is an empty one.
// Only code agents' stops are reviewed and checked: the main session (Stop) or a subagent whose type is listed in
// hooks.codeAgents (SubagentStop), for the architecture review and the automatic PR check alike. Pipeline child agents
// never reach the hooks (PIPELINE_CHILD).
export function isCodeAgentStop(config, payload = {}) {
  if (payload.hook_event_name !== 'SubagentStop' || !payload.agent_type) return true;
  return setting(config, 'hooks.codeAgents').includes(payload.agent_type);
}

export async function readPayload() {
  const r = await readPayloadStrict();
  return r.payload ?? {};
}

// A story by key (fetched from the board when not cached; `update` re-checks the board), else the
// active story with `fallbackActive`. Exits 2 when there is none.
export function requireStory(config, arg, { fallbackActive = false, update = false } = {}) {
  const story = arg ? resolveStory(config, arg, { update }) : fallbackActive ? activeStory(config) : null;
  if (!story) {
    console.error(
      arg
        ? `Unknown story "${arg}": it is not in the ticket cache and could not be fetched from the board (\`factory board fetch ${arg}\` shows why).`
        : 'No story given and no active story (run `factory start <story>` or use a branch named after the story).',
    );
    process.exit(2);
  }
  return story;
}

// Hooks must never break the agent or git: on a crash the stop hook surfaces the error as a message
// and every hook exits 0.
// Exits once stdout and stderr have handed everything to the OS: process.exit drops what is still queued for a pipe,
// so a large JSON result read by another process was cut at 8 KiB (`retro run --dry-run --since all`).
export const exitFlushed = (code) => process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));

// After a command (never a hook's, which runs inside an agent's or git's call), a workspace member's plans and scenarios
// go back to the workspace (overlay.mjs syncRecords). Outside a repository there is nothing to copy. A failure is
// reported and never changes the command's exit code.
function syncRunRecords(tag) {
  const [command] = process.argv.slice(2);
  if (command === 'hook' || command === 'git-hook') return;
  let root;
  try {
    root = repoRoot();
  } catch {
    return;
  }
  try {
    syncRecords(root, { log: (line) => console.error(`[${tag}] ${line}`) });
  } catch (error) {
    console.error(`[${tag}] the run records could not be copied to the workspace: ${error.message}`);
  }
}

export function runMain(main, tag) {
  main().then(
    (code) => {
      syncRunRecords(tag);
      exitFlushed(code ?? 0);
    },
    (error) => {
      syncRunRecords(tag);
      const [command, event] = process.argv.slice(2);
      if (command === 'hook' || (command === 'git-hook' && event !== 'pre-push')) {
        if (event === 'stop') process.stdout.write(JSON.stringify({ systemMessage: `${tag} hook error: ${error.message}` }));
        else console.error(`[${tag}] hook error: ${error.message}`);
        process.exit(0);
      }
      // A configuration that does not load is the user's to fix: its message says what, a stack trace adds nothing.
      console.error(error?.code === 'config' ? `${tag}: ${error.message}` : (error.stack ?? error.message));
      process.exit(1);
    },
  );
}

// A stage CLI's `hook <event>`, the same for every stage: story-start resets the stage's state for the story (it comes
// from the `pipeline start` command, not an agent hook, so it resets even when hooks are disabled); stop runs the
// stage's stop hook on the active story and prints its output; session-start prints the stage's context.
export async function stageHook(config, positional, { reset, stop, session }) {
  const event = positional[0];
  if (event === 'story-start') {
    reset(config, requireStory(config, positional[1]));
    return 0;
  }
  if (isDisabled()) return 0;
  const payload = await readPayload();
  const story = activeStory(config);
  if (event === 'stop') {
    const output = story ? await stop(config, story, payload) : null;
    if (output) process.stdout.write(JSON.stringify(output));
    return 0;
  }
  if (event === 'session-start') {
    process.stdout.write(session(config, story));
    return 0;
  }
  console.error(`Unknown hook event "${event}".`);
  return 2;
}
