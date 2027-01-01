# Pipeline internals

**Who reads this:** D (contributors), and C when a hook or guard needs explaining. How the stages are wired
together: the dispatcher, the hooks, the guards, the agent definitions, shared state, and how to add a stage.
The pipeline itself is on the [map](ai-pipeline/README.md#the-pipeline-map).

## Hooks and lifecycle events

Every stage is a separate Node CLI under `scripts/<stage>/`, listed in order in `scripts/pipeline/stages.json`.
One dispatcher, `scripts/pipeline/pipeline.mjs` (what `factory <command>` runs for any command that is not a
tool), calls them from the agent tools' hooks, the git hooks and the commands.

| When | Hook | Dispatcher call | Stages | Agent cost |
| --- | --- | --- | --- | --- |
| `factory start <KEY>` | (command) | `story-start` | review, feature-verification, pr-check, board (claims the card) | none |
| Any agent tool call | `PreToolUse` (Gemini `BeforeTool`) | `hook pre-tool` | the [guards](#guards) | none |
| Agent session start or resume | `SessionStart` | `hook session-start` | implement, review, feature-verification, pr-check | none |
| Agent turn ends | `Stop` and `SubagentStop` | `hook stop` | review, then feature-verification, then pr-check, then board | only after `factory done` |
| Commit or merge | `.factory/githooks/post-commit`, `post-merge` | `git-hook post-commit\|post-merge` | feature-verification lessons after a merge, only with `git config fv.autoLessons true` | if opted in |
| `factory board fetch` brings a changed story | (command) | none | feature-verification plans it in the background, only with `git config fv.autoPlan true` | if opted in |
| Push | `.factory/githooks/pre-push` | `git-hook pre-push` | feature-verification (plans and tests of touched stories are verified and current), retro (the council scorecard is the retro's own: an edit or a deletion of it is refused) | none |
| Push of a pipeline branch, and pull requests | the factory's CI jobs for `ci.provider` ([hosts-and-trackers.md](hosts-and-trackers.md#ci-systems)) | `factory check`, `factory lint`, the policy self-check, the feature verification check, the analysis jobs | all | none |
| A bug fix is delivered | the delivery (`deliverFinished`) | `review-gate assess` before the open, `publish` at the open, `regate` after the PR's checks ([review gate](ai-pipeline/review-gate.md)) | review-gate | one `bug-triage` run per PR |
| The delivery, with the `demoVideo` feature | the delivery | `pr-video local` ([demo videos](ai-pipeline/pr-demo-video.md)) | none | `demo-narrator`: one run for the videos' scripts and one for a backend bug's reproduction steps, each retried once |
| `factory board sync` (start of every `implement run`, by hand, `implement requeue`) | (command) | none | board, review-gate (human reopens, gated PRs evaluated again) | none |
| Pull request opened, pushed, labeled or reviewed | the `review-quorum` CI job | `review-quorum` from the base branch | the approvals check | none |
| The retro, weekly or by hand | the retro CI job | `retro calibrate`, `fv metrics`, `retro run` ([retro](ai-pipeline/retro.md)) | feature-verification, retro | yes |

`factory init` points `core.hooksPath` at `.factory/githooks` unless the repository already has a hooks path
([setup.md](ai-pipeline/setup.md#add-it-to-a-repository)). No agent starts on its own when tickets change: agent
work starts only from a command (`implement run`, `fv plan`, `fv automate`) or from `factory done` in a session
you started. `PIPELINE_DISABLE=1` turns every hook off. Agents the pipeline starts run with `PIPELINE_CHILD=1`,
so their own Stop and git hooks do nothing and cannot recurse. Their environment holds no credentials
([child environments](#child-environments)).

`factory start` records the active story and tells each stage (the review resets its rounds, the PR check its
runs). `factory done` marks the work complete; nothing reviews or tests it until then, so an agent can stop
mid-story without triggering anything.

## The dispatcher

The dispatcher runs each stage's CLI as a separate process, so a stage that crashes cannot take down the
others or the agent.

- **Stop:** stages run in order with the hook payload on stdin. A stage prints nothing, a `systemMessage`, or a
  Claude-format `{"decision": "block", "reason": ...}`. The first block ends the dispatch, so later stages run
  only once earlier gates pass. A stage that fails becomes a message, never a broken turn.
- **SessionStart:** each stage prints plain text. The dispatcher adds the active story and open escalations and
  wraps it once: top-level `additionalContext` (Copilot reads only this) plus `hookSpecificOutput` (Claude
  Code, Cursor). `--nested` emits only the nested form, for Codex.
- **Git hooks:** stage output goes straight to the terminal. Only `pre-push` can fail.
- **`status` and `metrics`:** each stage's own command, grouped by stage.

## Agent tool coverage

`factory render` writes the hook files for the tools the pin lists (`.factory/factory.json`).

| Tool | Hook file | Covers | Trust step |
| --- | --- | --- | --- |
| Claude Code | `.claude/settings.json` | all | accept the project's hooks when prompted |
| GitHub Copilot CLI and VS Code agent | `.claude/settings.json` (the factory writes no `.github/hooks/` file) | all | add the repository to `trustedFolders` in `~/.copilot/config.json` |
| Cursor | `.claude/settings.json` (third-party hooks, on by default) | all; Cursor has no `Glob` hook | leave Cursor's third-party hooks setting on |
| Windsurf / Devin | `.claude/settings.json` | pipeline hooks; the graphify guard is advisory through `AGENTS.md` | none |
| OpenAI Codex | `.codex/hooks.json` | all; the graphify check and the story guard cover `Bash` only | trust the project, then approve the hooks in `/hooks` |
| Gemini CLI | `.gemini/settings.json` through `scripts/hooks/gemini-adapter.mjs` | all; `AfterAgent` stands in for `Stop` | approve the project hooks when prompted |

Not covered: the Copilot cloud agent, Cline, Kiro and OpenCode (no way for a hook to block a turn from ending).
For those, the git hooks and CI still enforce the stage checks.

## Child environments

An agent, and a harness command that runs a repository's code, gets the environment `isolatedEnv` builds
(`scripts/pipeline/lib/isolation.mjs`) from the harness's own, in this order:

1. Every credential is stripped: a variable `isCredential` (`scripts/pipeline/lib/redact.mjs`) calls one by name,
   and every variable the config names as a secret (`host`, `tracker`, `${NAME}` references).
2. `isolation.stripEnv` is stripped.
3. `SSH_AUTH_SOCK`, `GIT_ASKPASS`, `SSH_ASKPASS` and `GIT_CONFIG_PARAMETERS` are dropped, and so is the inherited
   `GIT_CONFIG_*` set.
4. `isolation.keepEnv` is put back.
5. `isolation.env` is added (`${NAME}` and `~` expanded).
6. Unless `isolation.keepGitCredentials` is set, git's credential helpers and `core.askPass` are cleared (an
   empty `credential.helper=` and `core.askPass=` entry of `GIT_CONFIG_*`) and `GIT_TERMINAL_PROMPT=0`, so a `git fetch` fails at once.

An agent CLI keeps its own login variables (`CLI_LOGIN_ENV`: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`,
`CLAUDE_CODE_OAUTH_TOKEN` for `claude`; `OPENAI_API_KEY`, `CODEX_API_KEY` for `codex`; `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN` for
`copilot`) and no other CLI gets them. A machine that logs in another way names those variables in the `env` of
its models.pool entry (`agentEnv`, expanded from the harness's environment), which reaches that entry's agents only;
`isolation.keepEnv` would hand them to every repository command too. Extras the harness hands an agent on purpose (`FACTORY_INTERCOM_TOKEN`) still arrive
(`agentChildEnv` in `scripts/pipeline/lib/agents.mjs`).

These run isolated: the checks, `prepare` and `stack` commands, `lsp setup` and the language-server daemon with its
servers, the experiment test command, feature verification's runners and linters, the analysis tools and coverage,
the analysis job script (keeping exactly the `${NAME}` tokens its tools reference), the test stack (keeping exactly
the `stack.env` keys and the store `passwordEnv` names, also in the environment feature verification and implement start
its CLI with: `stackChildEnv` in `scripts/teststack/lib/env.mjs`), demo recordings and evidence replays. These keep the
harness's environment: the harness's own `git fetch` and `git push`, and a wrapper that starts the factory's own CLI
(the commit gate's `gate` subprocess, the pr-video stack wrapper).

### Hooks and MCP servers of a Claude agent

A `claude -p` agent gets its hooks and MCP servers on the command line, so they hold in a checkout with no rendered
`.claude/`: `--settings` carries the guard (`hook pre-tool`, `PreToolUse`) and the lsp hook (`lsp hook`, after
`Edit`, `Write` and `MultiEdit`), `--mcp-config` the `lsp` server (and the intercom server in a council room), and
`--strict-mcp-config` keeps every other MCP server out (`.mcp.json`, user and project scope). A template's
`enabledMcpjsonServers` therefore has no effect on a pipeline agent.

## Guards

The same `PreToolUse` hook (`hook pre-tool`) holds the guards below, checked in this order: the story guard, the read
guard, the network guard, the command guard, then the ticket, test, stack and factory guards. The first that denies a
call gives the reason. Only `PIPELINE_DISABLE=1` lifts them; people are never affected.

- **Story guard.** Agents ignore the ticket cache (`storyGuard.folders` in `scripts/pipeline/config.json`:
  `.factory/state/board/`) except what was handed to the pipeline: the story given to `factory start <KEY>`
  (recorded in `.factory/state/active-story`), and the tickets given to `factory implement run` (and the epic's
  own folder with `--epic`), passed to every worker as `PIPELINE_STORY_SOURCES`. A handed ticket is open in the
  main checkout and in every worktree that carries a copy; every other ticket's folder is closed, in any
  checkout, and a symlink into one is denied too. A recursive search of the whole repository does not name the
  folder and can still reach it; the instructions in `AGENTS.md` cover that case. To let an agent write
  stories, have it use `factory board new` or `factory board publish`.
- **Read guard.** Agents the pipeline starts stay inside their own repository: no reading of the factory
  install, other agents' session stores, any other git repository on the machine, or paths in
  `FACTORY_GUARD_DENY` or `storyGuard.denyPaths`. Toolchains and caches outside any repository stay readable.
  A Glob's pattern is checked as a path too, from the Glob's folder. The one opening is the story stage's read
  allow-list at a workspace root ([below](#workspace-mode)).
- **Network guard.** Pipeline agents stay on this repository's GitHub (`board.repo`, else `origin`): `gh` aimed at
  another repository, `gh search`, git network commands, curl and web fetches of another repository's GitHub
  URLs, any host in `storyGuard.denyHosts`, and web searches naming a repository in `storyGuard.denyRepos` are
  denied. Documentation sites, package registries and the application's own stack stay reachable.
  `storyGuard.networkOpen: true` turns this guard off.
- **Command guard.** A pipeline agent's shell command (Bash, and the shell tool of every other agent CLI) is denied
  when it matches an entry of `storyGuard.denyCommands` (`scripts/pipeline/lib/command-guard.mjs`). Each entry is a
  regular expression, always matched without regard to case. It is tried against two texts: the command as written,
  and the same command with line continuations, quotes (with a `$` right before one), backticks and backslashes
  removed and each run of spaces and tabs made one space. Line breaks stay, so `[^;&|\n]` in an entry still means
  "up to the next `;`, `&`, `|` or line break". For example, `FROB""NICATE`, `fr\obnicate` and a command split over lines with `\` all match `\bfrobnicate\b`.
  The deny names the entry. An entry that does not compile fails the settings load, so every pipeline agent call is
  denied, naming it. Write entries without nested quantifiers whose parts can match the same text (`(a+)+`,
  `(\w*\s*)*`): such an entry can run past the hook's 10 second timeout, and a hook that times out does not block
  the call. `(\s+-\S+)*` is safe, because each repeat must start with whitespace and then a dash. The guard matches
  text only: what it cannot see is under [Known limits](ai-pipeline/README.md#known-limits).

## Workspace mode

How the engine runs in a workspace's members ([workspace.md](workspace.md) is the user's page). The code is
`scripts/pipeline/lib/workspace.mjs` (the files, the trust rules, the pointer), `overlay.mjs` (worktree copies and
records), `workspace-bases.mjs` (the story stage's base clones) and `scripts/factory/lib/workspace-render.mjs` and
`vendor.mjs` (render, check, uninstall, doctor, vendoring).

**The pointer and what trusts it.** `workspaceOf(root)` is the one resolver, called once per `loadConfig`. A root
`factory-workspace.json` counts only in a main checkout whose index tracks it (`git ls-files --error-unmatch`). A
member's pointer (`.factory/workspace`) counts only when the main checkout's `.factory/manifest.json` `overlay` names
the same workspace and member, and a pointer it does not name is a `ConfigError`, never a plain repository. A pipeline
agent (`PIPELINE_CHILD=1`) at a workspace needs `FACTORY_WORKSPACE` equal to its main checkout, and every workspace
file is read from that main checkout. `agentChildEnv` sets `FACTORY_WORKSPACE` from `config.workspace.root` and, for
a Claude agent only, `FACTORY_GUARD_READ_ALLOW` from `config.workspaceBases`, after a pool entry's `env` and the
caller's extras, so neither can replace them. `isolatedEnv` drops both from the parent's environment, whatever
`isolation.keepEnv` or `isolation.env` say. No call site sets them itself.

**The guard fails closed.** `factory hook pre-tool` under `PIPELINE_CHILD=1` (and without `PIPELINE_DISABLE=1`)
denies every tool call when the settings do not load, with the load error in the reason (`settingsOrDeny` in
`scripts/pipeline/pipeline.mjs`). It covers a moved workspace, an untrusted pointer, a missing `FACTORY_WORKSPACE`, an
invalid `factory-workspace.json`, and a broken `.factory/config.json` in a plain repository. Outside a pipeline agent
the error goes to stderr and the call proceeds, as before.

**The protected workspace files.** The factory guard always protects `factory-workspace.json`,
`factory-workspace.local.json` and `.factory/workspace`, in every repository, beside the manifest paths and outside
the replaceable `factoryGuard.protected` list. In a workspace it adds `.factory/manifest.json`, and at the workspace
root `members/`, `vendor/` and `records/` (the retro, a writer, may write lessons under `members/`). In a member, the
paths are checked under the main checkout and the workspace too, and `.factory/app.json` is denied. The snapshot around
each agent run also holds the main checkout's and the workspace's copies of these files (not the workspace's folders)
and puts them back. At the workspace root it holds `members/` and `vendor/`, but not `records/`, which only the
tool-call check covers, since the harness writes there while agents run.

**Every worktree creator copies the overlay.** A function under `scripts/` that adds a git worktree calls
`copyOverlay(root, worktree)` right after the add (a no-op without a trusted pointer), or carries a comment
`// overlay: none (<reason>)` directly above it. `scripts/pipeline/test/overlay-coverage.test.mjs` fails, naming
`file:line function`, for any add that has neither. Today three carry the marker: `runAnalysisJobs` (CI's tree has no
overlay), `exportOf` (the rule gate's export is exactly the commit) and `lessonsCommand` (its worktree is the
workspace's). A run that resumes after its PR opened copies it again into the worktree it has, without the workspace's
records (`records: false`).

**Records go back to the workspace.** `runMain` (`scripts/pipeline/lib/cli.mjs`) calls `syncRecords` after every
stage command but `hook` and `git-hook`, which costs one or two git calls at exit. A failure is logged and never changes
the exit code.

**Imports.** `workspace.mjs`, `overlay.mjs` and `trace-bundle.mjs` import nothing from `scripts/factory/`, and
`workspace.mjs` imports nothing from `config.mjs` or `state.mjs` (both import it).

## Instruction check

`factory check` reads the texts agents read and flags a sentence that tells an agent to write a path the
[factory guard](configuration.md#factory-guard-factoryguard) denies it (`scripts/pipeline/lib/instruction-check.mjs`).

How it reads sentences:
- write cues are matched by stem anywhere in the sentence, including -ing forms and imperative passives ("must be updated");
- sentences are joined across wrapped lines;
- a noun after an article ("a change") is not a cue;
- a path is recognised with backslashes (`.factory\policy\profile.yaml`) or without its leading dot (`factory/policy/...`);
- a clause after a semicolon continues the one before ("lives in `<path>`; keep it current" is an instruction to change it), unless that one was a prohibition;
- "keep … current / up to date / in sync" is a write cue;
- a read cue on the path with every write cue in a later clause (when, if, before, after, while, once) is harmless: "Follow the patterns in `<path>` when you add an endpoint".

What it reads:
- each agent's prompt: definition, addendum without its comments, lessons;
- every string of the policy's rules, patterns and validator registry, as the engine renders them;
- the root instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.github/copilot-instructions.md`, `.cursor/rules`), whole;
- the repository's skills (`.claude/skills`, `.github/skills`, `.agents/skills`);
- the `e2e/` tree and the Playwright configs;
- the Markdown files in `tests/` (`tests/README.md` and the like);
- the prose in `.factory/app.json` (`$comment` and any string with spaces);
- the policy's profile, `policy.yaml` and exceptions (their justifications), and the YAML comments of every policy file.

## Agent definitions

`agents/<name>.agent.md` in the factory is the single source of every agent. The stages build their prompts
from it (`scripts/pipeline/lib/agents.mjs`), adding the repository's addendum (`.factory/agents/<name>.md`),
its lessons and the rules every agent gets (never to write a credential, and never to write on a ticket or a pull
request: only the harness speaks to people, with a run's result). For interactive sessions
`factory render` also writes `.claude/agents/<name>.md` (with Claude-only settings from
`scripts/agents-claude.json`) and `.github/agents/<name>.agent.md`; a repository can override a whole definition
with `.factory/agents/<name>.agent.md`. `factory check` fails when a generated copy was edited. Every agent ends
its final message with `AGENT_RESULT: {json}`, which the stage parses. See [agents.md](ai-pipeline/agents.md).

## Shared code and state

`scripts/pipeline/lib/` holds what every stage uses: config loading, git helpers, the ticket loader
(`tickets.mjs`), per-story state, escalations, the agent runner, background runs and the redaction boundary.

- **Config:** `scripts/pipeline/config.json` is merged with the stage's own `scripts/<stage>/config.json`, then
  the repository's `.factory/config.json` ([configuration.md](configuration.md)). In a workspace member the
  workspace's shared settings come before the member's own and the developer's local file after them
  ([workspace.md](workspace.md#the-settings-order)). Environment overrides:
  `PIPELINE_AGENT_CLI`, `PIPELINE_AGENT_CMD`, `PIPELINE_BASE_REF`, `PIPELINE_ROOT`.
- **State:** `.factory/state/` (not committed) holds the active story, one `stories/<KEY>.json` per story with a
  section per stage, locks, logs and escalations (`escalations/<KEY>-<stage>.md`).
- **Recovery:** every stage survives a crash, kill or reboot. Runs record their pid and the boot they started
  in and hold a lock, so a pid reused after a reboot is never mistaken for the run. A run that died is found on
  the next session start or Stop hook, or by `factory resume`, and continues from its last saved round. Each is
  retried `recovery.maxRetries` times (3), waiting `recovery.retryDelaySec` (60) and then twice as long each time,
  then escalated; `factory resume <KEY> --force` restarts an escalated run (`scripts/pipeline/lib/recovery.mjs`).

  | Stage | What is saved | Picked up by |
  | --- | --- | --- |
  | implement | the batch (`batch.json`) and each story's phase | the requeue timer, `factory resume` or `implement resume`. Session start says so ([implement](ai-pipeline/implement.md#resume-and-interrupted-runs)) |
  | review | the round in progress | the next Stop ([review](ai-pipeline/review.md#interrupted-reviews)) |
  | feature-verification | plan and automation round and feedback | session start, Stop, `factory resume` ([feature verification](ai-pipeline/feature-verification.md#crash-recovery)) |
  | pr-check | the Stop-hook waiter; manual runs after each critique and fix | session start, Stop, `factory resume` ([PR check](ai-pipeline/pr-check.md#interrupted-checks)) |
  | lessons and retro | `lessons-run.json` | the next `fv lessons`, session start, `factory resume` ([retro](ai-pipeline/retro.md)) |

- **Councils:** `council-config.mjs` validates the `council` section, `council.mjs` seats and merges a council. The
  discussion between members ([council-intercom.md](ai-pipeline/council-intercom.md)) is three modules:
  `intercom.mjs` (the step a stage calls after its first round: the process's one listener, recovery by restart and
  the rulings), `intercom-room.mjs` (the dispute rules and the journal) and `intercom-server.mjs` (the MCP server on
  `node:http`). Room journals are in `.factory/state/council/intercom/`.
- **Metrics:** `.factory/metrics/` holds JSON lines, committed with the branch's work (`merge=union` keeps every
  record across branches). `decisions.jsonl` is shared: every stage records why its agents decided what they
  did, and the retro reads it. `token-usage.jsonl` holds every agent run's tokens and cost ([costs](ai-pipeline/costs.md)).
  See [observability.md](observability.md).

## Adding a stage

1. Create `scripts/<stage>/<stage>.mjs` with the shared lib (`loadConfig('<stage>')`, `runMain`,
   `readPayload`). Implement the events it needs: `hook stop` (print nothing, a `systemMessage`, or a block),
   `hook session-start` (plain text), `hook story-start <KEY>`, `git-hook <event>` (exit nonzero only on
   `pre-push`), plus `status [story]` and `metrics [--json]`. A stage whose runs can be cut short also implements
   `resume [story] [--force] [--background]`, using `runDied` and `nextAttempt` from `recovery.mjs`.
2. Add it to `scripts/pipeline/stages.json` in the right order, with its `hooks`, `gitHooks` and `commands`. A
   stage that must wait for another reads that stage's section of the story state (as feature verification
   reads `review.approvedHash`).
3. Put its tests in `scripts/<stage>/test/`. For a PR gate, add a job to the CI templates
   (`templates/ci/<provider>/`) and a parity entry (`scripts/implement/lib/ci-parity.mjs`, [ci-parity.md](ai-pipeline/ci-parity.md)).
4. Document it in `docs/ai-pipeline/<stage>.md` and on the [map](ai-pipeline/README.md#the-pipeline-map).

## Commands

```bash
factory start|done|status [KEY]
factory resume [KEY] [--force]       # continue every stage's runs that died (crash, kill, reboot)
factory implement [run] <KEY|dir|story.md>... | --epic <EPIC> [--parallel N|auto] [--base <ref>] [--pr] [--force] [--dry-run]
factory implement resume|status|stop|requeue|cleanup|decisions|metrics
factory experiment run --epic <EPIC> [--modes epic,story] [--repeat N]   # experiments.md
factory bot setup|status             # the GitHub PR bot (setup.md)
factory stages
factory metrics [--json] [--since <date>]
factory costs [KEY] [--epic <epic>] [--since <date>] [--json|--markdown]
factory hook stop|session-start [--nested]|pre-tool
factory git-hook post-commit|post-merge|pre-push
factory review run|status|resume|metrics [KEY]
factory fv plan|automate|check|lessons|metrics [KEY]
factory pr-check run --pr 42 [--no-fix]
factory review-gate assess|publish|regate|status|explain|enforce
factory pr-video local|embed|specs|scope|publish|api|cleanup
factory board setup|guide|fetch|new|publish|move|review|fail|sync|status   # board.md
factory render|check|uninstall|doctor --workspace [--member <name>]       # workspace.md
factory workspace vendor [--id <id>]
factory sink pull --tickets [--since <iso>]                                # observability.md
npm test                             # every stage's tests (fake agent, no AI calls)
```
