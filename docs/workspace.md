# Workspace mode

**Who reads this:** B setting up the factory for a product made of several repositories whose teams do not want the
factory's files committed in them. C running the pipeline in one of those repositories. D for how the engine trusts
the workspace ([internals.md](internals.md#workspace-mode)).

A workspace is one git repository that holds the factory's settings for several **member** repositories. The factory
never commits anything in a member. It writes its files there as an **overlay**: untracked files, hidden from
`git status` by a block in the member's `.git/info/exclude`. The member's own files, branches, index, stash and
history stay as they are. People change the overlay in the workspace and render it again.

A repository with no `factory-workspace.json` and no pointer (`.factory/workspace`) works as a plain repository, as it
did before workspace mode existed, but for a few guard changes that reach every repository ([Upgrading from
0.2.120](configuration.md#upgrading-from-02120)): a pipeline agent whose settings do not load is denied every tool
call, a Glob's pattern is checked as a path, and `$HOME/` and `${HOME}/` in a Bash command are read as the home folder.

## Layout

```text
shop/
  ws/                                    the workspace repository (committed)
    factory-workspace.json               members, the engine pin, shared settings, vendored sources
    factory-workspace.local.json         this developer's member folders and settings (ignored by git)
    .gitignore                           factory-workspace.local.json and .factory/state/
    members/api/.factory/config.json     api's own settings
    members/api/.factory/app.json        api's topology, agents/, lessons/, policy/, stack/ ... the same way
    members/api/qa-profile.json          any other file: copied to the same path in api
    vendor/qa/patches/0001-wording.patch the workspace's patches to a vendored source
    vendor/qa/tree/, vendored.json       written by factory workspace vendor
    records/api/plans/, scenarios/       run records copied back from api
  api/                                   a member's own clone (the default folder is ../<name>)
  web/
```

Everything under `members/<name>/` lands at the same path in that member. `members/<name>/.factory/` is what a plain
repository keeps in its own `.factory/` folder.

## `factory-workspace.json`

```json
{
  "version": 1,
  "factory": { "version": "0.2.121", "source": "https://github.com/your-org/ai-app-factory", "tools": ["claude"] },
  "settings": {
    "baseRef": "origin/develop",
    "tracker": { "type": "jira", "url": "https://example.atlassian.net", "project": "SHOP" },
    "storyGuard": { "denyHosts": ["example.invalid"], "denyCommands": ["\\bfrobnicate\\b"] }
  },
  "members": [
    { "name": "api", "repo": "https://git.example.com/shop/api.git", "mergeOrder": 1 },
    { "name": "web", "repo": "https://git.example.com/shop/web.git", "mergeOrder": 2, "features": { "demoVideo": true } }
  ],
  "vendor": [
    {
      "id": "qa",
      "repo": "../qa-agents",
      "commit": "0123456789abcdef0123456789abcdef01234567",
      "files": { ".claude/agents": ".claude/agents", ".claude/skills": ".claude/skills" },
      "members": ["api"]
    }
  ]
}
```

| Key | Meaning |
| --- | --- |
| `version` | `1` |
| `factory` | the pin every member gets: `version`, `source`, `tools`, `features` (as in [`.factory/factory.json`](configuration.md#the-pin-factoryfactoryjson)). `features.ci` is always off in a member |
| `settings` | settings every member shares, any key of the [settings reference](configuration.md#settings-reference) |
| `members[].name` | the member's name: lower case letters, digits, `.`, `_` and `-`, unique. It is the default `project.name` |
| `members[].repo` | the member's remote. `factory doctor --workspace` warns when the clone's `origin` does not end with it |
| `members[].folder` | where the clone is, relative to the workspace. Default `../<name>` |
| `members[].role` | a note for people |
| `members[].mergeOrder` | a whole number, unique. `factory retro run --workspace` takes the members in this order, then the others as listed |
| `members[].features` | feature switches for this member, over `factory.features` |
| `stack.sources` | each test-stack service and the member that builds it. Checked against the member list, not used yet |
| `vendor[]` | agents and skills copied from another repository at a pinned commit ([Vendoring](#vendoring)) |

A key the file does not know fails the load at any level, and so does a duplicate member or vendor id. Keys starting
with `$` are notes. One error lists every problem.

`factory-workspace.local.json` is each developer's own file, ignored by the workspace's git:

```json
{
  "members": { "web": { "folder": "../../clones/web" } },
  "settings": { "metrics": { "sink": { "type": "directory", "path": "/mnt/team/factory-sink" } } }
}
```

It may hold only `members.<name>.folder` (for a listed member) and `settings`.

## The settings order

In a member, later entries override earlier ones. Objects merge key by key, and a list replaces the list before it.
So a member that sets its own `storyGuard.denyHosts` or `storyGuard.denyCommands` drops the workspace's entries of
that list. Repeat them in the member's list to keep them.

1. The engine's defaults (`scripts/pipeline/config.json`, then the stage's `config.json`).
2. `factory-workspace.json` `settings`.
3. `members/<name>/.factory/config.json`, with `members/<name>/.factory/app.json` on top.
4. `factory-workspace.local.json` `settings`.
5. Environment variables and `git config` switches.

At the workspace root the same order applies without step 3. A bad setting is reported once, naming all three files.

Two settings are fixed in a member: `featureVerification.plansDir` and `teststack.scenariosDir` must stay under
`.factory/`, which the overlay hides from git as a whole. Any other folder fails the load, the render and the
doctor's overlay row.

## Set it up

1. Create the workspace repository. Write `factory-workspace.json`, a `.gitignore` with `factory-workspace.local.json`
   and `.factory/state/`, and `members/<name>/.factory/config.json` for each member.
2. `factory init` does not run in a member, so nothing drafts a member's settings. Write them by hand, or copy them from
   a plain repository of the same stack. List the member's test folders in `implExclude` (with `.factory` and
   `graphify-out`, since a list replaces the default): its `project.testRoots` and its `e2e.dir` (`e2e` by default).
   Folders left out count as implementation in the review's code hash and diff, and `factory doctor --workspace`
   fails the member's row `implExclude leaves out the test folders` until they are listed.
3. Clone each member beside the workspace, or set its folder in `factory-workspace.local.json`.
4. With `vendor` entries: `factory workspace vendor`, then commit `vendor/`.
5. `factory render --workspace`, then `factory doctor --workspace`.
6. Commit the workspace. Each developer clones it, clones the members, and runs `factory render --workspace`.

To move to another engine version, run `factory upgrade <version> [--install]` at the workspace root. It sets
`factory.version` in `factory-workspace.json` and keeps every other key. Then render again.

## Which workspace files the engine trusts

An agent could plant a `factory-workspace.json` or a pointer to change which settings load. So the engine accepts them
only where the harness or a person put them:

- **The workspace root.** A `factory-workspace.json` counts only in a main checkout (not a linked worktree) where git
  tracks it. An untracked one, or one in a worktree, changes nothing.
- **A member.** Its pointer, `.factory/workspace` (`{ "workspace": "<absolute path>", "member": "<name>" }`), counts
  only when the main checkout's `.factory/manifest.json` names the same workspace and member. Render writes both. A
  pointer the manifest does not name is an error naming `factory render --workspace`, never a quiet fall back to a
  plain repository.
- **A pipeline agent.** The harness tells each agent its workspace (`FACTORY_WORKSPACE`), and the agent's hooks read
  the workspace files from its main checkout only. When the settings do not load (a moved workspace, an invalid file,
  a pointer that is not trusted), the agent's guard denies every tool call ([internals.md](internals.md#workspace-mode)).

Agents may not write `factory-workspace.json`, `factory-workspace.local.json` or `.factory/workspace`, in any
repository. In a workspace they may not write `.factory/manifest.json` either, nor, at the workspace root, `members/`,
`vendor/` and `records/` (the retro may write lessons under `members/`). In a member, `.factory/app.json` comes from
the workspace (`members/<name>/.factory/app.json`), so agents may not write it there, though they may in a plain
repository. An agent in a member's worktree is checked against the main checkout's and the workspace's copies of these
files too, and a change made around the guard is put back when its run ends.

## The overlay

`factory render --workspace` writes, in each member:

- The generated files of a plain render: `.factory/` (settings, the pin, the launcher, git hooks, the manifest), the
  agent definitions and skills for each tool, `.mcp.json`, `.codex/hooks.json`, `.gemini/settings.json`.
- `.claude/rules/factory.md`: the factory's instructions for Claude Code, which reads `.claude/rules/` with the
  project's own instructions. For another tool, its instruction file (`AGENTS.md`, `GEMINI.md`) as a whole file, only
  when the member has none.
- The hooks and the `sessions.env` variables for interactive Claude Code sessions, in `.claude/settings.json`, or in
  `.claude/settings.local.json` when the member tracks the first.
- Every file under `members/<name>/` and the vendored files the member is listed for.
- The pointer, last, after the manifest names it.

Then it adds a block to the member's `.git/info/exclude` (`/.factory/` and every path it wrote outside it), so
`git status` in the member is what it was before. With `features.graphify` on, the block also lists graphify's output
(`/graphify-out/`, `*/**/graphify-out/` and `*.graphify-bak`), which a plain repository ignores in its `.gitignore`.
Lines outside the block are kept.

The rules render follows:

- **A path the member tracks is never written.** Render skips it and says so. When the team commits a path the
  overlay wrote (a pull replaces the excluded copy), the next render leaves the team's file alone and drops the path
  from the overlay.
- **The developer's own files stay.** An untracked file outside `.factory/` at an overlay path is skipped (`the member
  has its own`). Under `.factory/` the factory's file must land: the developer's copy is saved first under
  `.factory/state/overlay-originals/<path>`, and uninstall puts it back. A JSON file of the developer's
  (`.claude/settings.json`) gets only the factory's entries, and uninstall gives back its original bytes when those
  entries are all that changed.
- **No write through a symbolic link.** A path at or below a link in the member is skipped.
- **Git hooks.** With no `core.hooksPath` and no hook in `.git/hooks/` other than the samples, render sets
  `core.hooksPath` to `.factory/githooks`. A member with its own hooks keeps them, and the factory installs none
  ([Known limits](#known-limits)).
- **Refusals.** Render refuses a member that tracks any file under `.factory/`, one holding a render of its own (a
  manifest without `overlay`: run `factory uninstall` there first), and a folder that is missing or is not the top of a
  git repository.

`factory render` never changes the member's HEAD, branch, index or stash, and never commits.

### What the overlay never writes

- A file the member tracks, or anything below a symbolic link in it.
- Blocks in `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.gitattributes` or `.gitignore`.
- CODEOWNERS, CI files, `.codex/config.toml`.
- The shared e2e fixtures (`e2e/fixtures.ts`, `demo.ts`, `video-reporter.ts`). Render reports each one missing, from an
  older factory version, or the member's own, for a reviewed pull request in the member.
- The interactive settings files, in a worktree the pipeline makes ([Worktrees](#worktrees)).

## The commands

```bash
factory render|check|uninstall --workspace [--member <name>]   # every member, or one
factory uninstall --workspace [--member <name>] --all [--dry-run]
factory doctor --workspace [--member <name>]
factory workspace vendor [--id <id>]
factory upgrade <version> [--install]                           # at the workspace root
```

Each runs from the workspace root or from any rendered member and prints one block per member. Inside a member, plain
`factory render`, `check`, `uninstall` and `doctor` act on that member. At the workspace root, plain `render`, `check`,
`uninstall` and `init` refuse (exit 64) and name the `--workspace` form, and plain `doctor` is `doctor --workspace`.
`factory init` and `factory upgrade` in a member refuse and point to the workspace.

**`check`** exits 1 when an overlay file is missing, outdated or edited, when an overlay path is not excluded (it would
show in `git status`), when the exclude block is missing or differs, when the member now tracks an overlay path, or
when `core.hooksPath` changed since render. A missing or older e2e fixture is a notice.

**`uninstall`** removes every overlay file the member does not track, gives back the developer's saved originals,
unsets `core.hooksPath` when render set it and it still points at `.factory/githooks`, and removes the exclude block.
When `.factory/` still holds run records it leaves them, a small manifest that says why, and an exclude block of
`/.factory/` alone, so `git status` stays clean. `--all` first copies the member's plans and scenarios to the
workspace's `records/<member>/`, then removes each one whose copy there has the same bytes, the untracked files under
`.factory/state/`, every folder left empty and the block. A record the workspace could not take (its path there is
blocked) stays, and so do the manifest and the `/.factory/` exclude block, so a later `--all` can finish the job. It
never removes a file the member tracks, or a file of the developer's that was under `.factory/` before the first render,
except in the plans, scenarios and `state/` folders: `--all` cannot tell a file there from a run record, so plans and
scenarios move to the workspace's `records/<member>/` and `state/` is cleared. Otherwise the member is byte for byte as
it was before the first render. Each member's block ends with whether
`.factory/` was removed or kept, and the files left in it.

**`doctor --workspace`** reports the workspace's own rows (`factory-workspace.json` valid, the local file and
`.factory/state/` ignored by its git, each vendored tree at its pinned commit), then for each member: the folder is a
repository top, `origin` matches `repo`, `baseRef` resolves, the overlay is in step, `implExclude` covers the test
folders, whose git hooks run, which file holds the interactive hooks, and the checkout. A member on another branch
than the base, or with local changes, is fine: the factory works from worktrees at `baseRef` and leaves the checkout
alone. The member's own doctor rows follow. Doctor changes nothing.

## Vendoring

A `vendor` entry copies agents and skills from another repository into the members it lists:

1. `factory workspace vendor` reads each entry's `repo`, a local clone (absolute, or relative to the workspace). The
   engine never fetches it and never changes it. When the pinned `commit` is not there, it stops: fetch it in that
   clone first.
2. It copies the listed source paths of that commit (the keys of `files`), exactly, with their executable bit. A
   symbolic link, a submodule or a path with a `..` or `.git` part is refused.
3. It applies `vendor/<id>/patches/*.patch` in name order (`git apply -p1`). A patch that fails leaves the previous
   tree and names the patch.
4. Only then it replaces `vendor/<id>/tree/` and writes `vendor/<id>/vendored.json`. Commit both.

Render maps `vendor/<id>/tree/<source>` to `<destination>` (the values of `files`) in each listed member. A tree that is
missing or at another commit than the pin stops that member's render (`run factory workspace vendor`), and a vendored
path that another output also writes stops it too, naming both. List only the folders you need, such as
`.claude/agents` and `.claude/skills`. A source repository's `.claude/settings.json` and hooks are not copied unless
listed.

## Worktrees

Pipeline agents work in worktrees of the member: the story, subtask and epic unit worktrees, experiment arms, the PR
check's checkout, the analysis merge base, PR refresh, the stack baseline, the demo video's before checkout, the rule
adapter and the retro's delivery. Each gets a copy of the overlay right after it is made:

- Every overlay file except the interactive settings files. A pipeline agent gets its hooks on the command line, so
  the guard holds without them.
- Never a path the worktree's HEAD tracks (a merge can bring one in).
- In a reused worktree, a file still as the last copy left it is refreshed, one changed since is kept, and one the
  overlay no longer has is removed.
- The workspace's records of the member (`records/<name>/plans/`, `scenarios/`), never over a file the worktree
  already has.

Three worktrees get no overlay on purpose: the checkout CI's analysis jobs run on (CI's tree has none), the rule gate's
export of a commit (it must be the commit exactly), and the retro's lessons worktree (a worktree of the workspace).

## Records

In a member, test plans and scenarios stay under `.factory/plans/` and `.factory/stack/scenarios/`, hidden from git
and never committed to a story branch. When a stage command ends (one or two git calls), the factory copies each
record that changed to `records/<name>/plans/` or `records/<name>/scenarios/` in the workspace. A person reviews and
commits `records/` in the workspace, and the next worktree of any developer gets them. The pre-push check reads a
member's plans from the file system, since git does not hold them there.

## Metrics

Every checkout of a member, its worktrees included, writes its metrics to the main checkout's spool
(`.factory/state/metrics-spool/`), never to tracked files. So does the workspace root (the story stage's records),
whatever branch it is on. `FACTORY_METRICS_SPOOL` has no effect in a member or at the root. The
[sink](observability.md#the-sink) ships the spool as in any main checkout, and the
[trace bundles](observability.md#trace-bundles) carry a ticket's records to the tracker. A member's retro reads only its
own project's records from a shared store.

## Lessons and the retro

A member's lessons live in the workspace, in `members/<name>/.factory/lessons/`, and render copies them into the member.

`factory retro run` in a member works in a worktree of the workspace at its HEAD, on the branch
`retro/lessons-<date>-<member>`, under the workspace's `.factory/state/worktrees/`. The agent may change only the
member's lessons and, with a digest, its allowed paths under `members/<name>/`. The run commits there and stops: it
pushes nothing and opens no pull request. It logs `merge <branch> in <workspace>, then run factory render --workspace`.
A person merges the branch in the workspace and renders.

`factory retro run --workspace`, from the workspace or a member, runs each member's retro in turn, in `mergeOrder`, with
that member's settings. A member that fails is printed and the others still run. It exits 1 when any failed.

`--local` writes `members/<name>/` in the workspace's own working tree. It refuses to start while a pipeline agent runs
at the workspace root, because that agent's run puts back any change under `members/` when it ends. Each such run
leaves a mark in the workspace's `.factory/state/agents-at-root/`, which the refusal names. A mark whose process is
gone is removed, and so is one from before a reboot.

## Story writing from the workspace

`factory story write` runs at the workspace root, with the shared and local settings and the shared tracker. Its
agents cannot read the members' checkouts. They read a clean copy of each member's base instead:

- The bases are in the machine cache (`FACTORY_CACHE_DIR`, else the platform's user cache folder), under
  `workspace-bases/<12 hex of the workspace path's hash>/<member>`. They must lie outside the workspace and every
  member.
- At each run the harness runs `git fetch origin <branch>` in each member, then brings its base to `origin/<branch>`
  of the member's `baseRef`. A base is its own repository, not a worktree of the member: it shares no config, refs or
  objects with it and holds none of the developer's branches. No hook runs in it, and a base whose git files were
  changed is made again before use.
- A member whose folder is missing, or that has no `origin/<branch>`, stops the stage with the fix.
- The writer's and the council's tasks list each base (`<member> at <baseRef>, read-only: <path>`). A Claude agent may
  use Read, Glob and Grep there and nothing else: no edit, no shell command. A Codex or Copilot agent has no such tool,
  so its task says it cannot read the members' code.

`factory prune` leaves the bases alone. Delete the folder to drop them.

## Interactive sessions

In a member, an interactive Claude Code session works as in a plain repository: `factory start <KEY>`, the change,
`factory done`, and the Stop hook runs the stages. The session gets the factory's instructions
(`.claude/rules/factory.md`), the agent definitions (vendored ones too), the hooks and the `sessions.env` variables.
`git status` in the member shows only the session's change, the tests the pipeline wrote and the developer's own
files. The plans go to the workspace's `records/`. With the factory's hooks path, the pre-push check runs on
`git push`.

`factory done` counts every untracked file outside `implExclude` as implementation, the developer's own notes too.
Keep them out of the member or list them in `implExclude`.

## Known limits

- **Git hooks.** A member that has its own hooks (a `core.hooksPath`, or a hook in `.git/hooks/`) gets none of the
  factory's. Only the pre-push check of interactive sessions is lost. Doctor warns.
- **Interactive hooks.** A member that tracks both `.claude/settings.json` and `.claude/settings.local.json` gets no
  factory hooks in interactive sessions. Doctor warns.
- **No CI.** A member gets none of the factory's CI jobs. Its checks run on the machine.
- **Trace bundles carry one member.** A bundle holds the records of the member whose checkout moved the card.
- **The lessons branch is local.** The retro commits a member's lessons on a branch of the workspace on this machine,
  and a person merges it there.
- **Proven rules** are not supported in a member yet: the rule gate reads the base branch's tracked `.factory/config.json`,
  and a member has none.
- **Run the delivery stages in a member.** Implement, review, feature verification and the PR check belong in a
  member. Started at the workspace root, an implement run's worktrees are worktrees of the workspace, which load as
  plain repositories, so every tool call of their agents is denied.
- **One story stage at a time.** Two story stages at once in the same workspace on one machine can collide on a base
  clone, and one of them fails.
- **`--local` retro.** A pipeline agent that starts at the workspace root after a `--local` member retro has started
  puts back that retro's writes under `members/` (lessons, agents, policy, config) when it ends.
- **Codex and Copilot council members** in a story stage at the workspace root cannot read the members' code.

## Troubleshooting

**An agent reports "the settings did not load".** Its guard denies every tool call until the settings load. Run
`factory doctor` in the member. A moved workspace, a pointer the manifest does not name, or an invalid
`factory-workspace.json` shows as a `MISSING workspace` row with the fix. For a moved workspace, run
`factory render --workspace` from its new place, which points the members at it again.

**A plain command in a member refuses with "without its pointer".** The pointer was deleted. Run
`factory render --workspace` in the workspace, or `factory uninstall --workspace --member <name>` there.

**The workspace is gone, or no longer lists the member.** `--workspace` cannot reach that member's overlay. Take it
out by hand, in the member:

1. Read `.factory/manifest.json`. Its `files` are the overlay's paths. Delete each one outside `.factory/` that
   `git ls-files <path>` does not list. When `.factory/state/overlay-originals/<path>` exists, the file was yours before
   the first render: copy that back instead.
2. If `git config core.hooksPath` prints `.factory/githooks`, run `git config --unset core.hooksPath`.
3. Delete `.factory/manifest.json` and the `.factory/` folder (keep any file of yours there).
4. In `.git/info/exclude`, delete the lines from `# >>> factory (generated by` to `# <<< factory`.

**`check` says a path is "tracked by the member now".** The team committed a file the overlay wrote. Render leaves the
team's file alone and drops the path from the overlay. Nothing to do.

**Render refuses a member that "tracks .factory/".** The member's team committed a factory file. Overlay mode needs a
member without them: the team removes it (`git rm --cached <path>` and a commit), or the repository runs the factory as
a plain repository instead.
