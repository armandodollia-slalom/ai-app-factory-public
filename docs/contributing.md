# Contributing to the factory

**Who reads this:** D (contributors to the generator). How to run the tests, where things live, the rules every
change follows, and where the deeper material is. The factory was extracted from the pipeline built in the eShop
sample application; `examples/eshop/` keeps that application's settings as a worked example.

Read next, as needed:

- [internals.md](internals.md): the dispatcher, hooks, guards, agent definitions, shared state, adding a stage.
- [providers/contracts.md](providers/contracts.md) and [providers/custom.md](providers/custom.md): the adapter contracts.
- [ai-pipeline/ci-parity.md](ai-pipeline/ci-parity.md): every CI job needs a pre-PR equivalent.
- [ai-pipeline/agents.md](ai-pipeline/agents.md#changing-an-agent) and [ai-pipeline/models.md](ai-pipeline/models.md#changing-the-pool): changing an agent or the model list.
- [code-intelligence.md](code-intelligence.md) and [ai-pipeline/analysis.md](ai-pipeline/analysis.md): adding a language server or an analysis tool to a pack.

## Run the tests

```bash
npm ci
npm test                                                  # every stage and tool, with a fake agent (no AI calls)
node --test packs/*/*/test/*.test.mjs                     # helper modules of the language packs
python3 -m unittest discover architecture-policy/tests    # the policy engine
```

No test can start a real agent CLI, however it is run. The agent launcher refuses a real CLI under the node test runner
(`node --test`, or a `.test.mjs` file run as a script): the test fails, naming its file and the agent
(`scripts/pipeline/lib/agent-test-guard.mjs`). `npm test` also puts stand-ins for the CLIs first on PATH, so every
machine sees the same thing. They only answer a version probe ("not installed"), and a launch of one is refused like a
real CLI. A test runs its
agents through a fake: `PIPELINE_AGENT_CMD`, `agent.cmd`, a council member's `cmd`, or a fake CLI of that name in its
temp folder, first on PATH.

A test file whose event loop stays blocked (a synchronous call that does not return) cannot time out. Under `npm test`
a watchdog thread in each test file's process ends it after `FACTORY_TEST_STALL_SECONDS` (900) without a heartbeat,
naming the file and the processes it started, and a run told to stop (`timeout`'s SIGTERM) kills its whole process
group after `FACTORY_TEST_STOP_GRACE_MS` (30 s) (`scripts/pipeline/test/temp-preload.mjs`, `run.mjs`).

Run one test file with `node scripts/pipeline/test/run.mjs <file>`. For an e2e or implement test file, set what `npm test` sets: `FACTORY_METRICS_SPOOL=0 FACTORY_METRICS_SHARD=0 node scripts/pipeline/test/run.mjs <file>`. Without them those files fail in ways that look like a regression and are not.

The stage tests copy `scripts/` into a temporary repository and run the pipeline there with `scripts/pipeline/test/fixtures/fake-agent.mjs`. A new top-level folder under `scripts/` that a stage imports must be added to the copy list of those fixtures (`scripts/pipeline/test/e2e.test.mjs`, `scripts/implement/test/implement.test.mjs`, `orchestrate-e2e.test.mjs`, `lsp.test.mjs`).

## Layout

| Path | Holds |
| --- | --- |
| `bin/factory.mjs` | the one entry point: routes to the stages, the tools and the generator |
| `scripts/pipeline/` | the dispatcher, shared libraries (config, agents, state, metrics sink, guards) and `stages.json` |
| `scripts/<stage>/` | one stage or tool each, with its tests and its default `config.json` |
| `scripts/factory/` | `detect`, `init`, `render`, `check`, `uninstall`, `upgrade`, `doctor`, `sink`, `workspace` (vendoring, and the overlay render, check, uninstall and doctor of [workspace members](workspace.md)) |
| `agents/` | base agent definitions |
| `packs/<language>/` | what the factory knows about one language |
| `templates/` | what `init` and `render` copy into a repository |
| `skills/` | setup skills an agent follows to configure a codebase |
| `architecture-policy/` | the policy engine (Python) |
| `examples/eshop/` | a complete `.factory/` folder |

## Rules

1. **No stack knowledge in the engine.** Code under `scripts/`, `bin/`, `agents/` and `templates/` names no language, framework, service, port or path of a particular application. That knowledge goes into a pack (`packs/<id>/`), a repository's `.factory/config.json`, or an agent addendum. Check before a commit:

   ```bash
   grep -rnE "eShop|\.csproj|\.razor|dotnet |Aspire" scripts bin agents templates --exclude-dir=test
   ```

   The expected hits are comments that list several languages as examples, and the registry of built-in API summarizers in `scripts/pr-video/lib/api-summary.mjs`.
2. **Defaults must be safe for an unknown codebase.** A default in `scripts/<stage>/config.json` is either neutral or `null`; a stage that needs a `null` setting says which key to set and skips or stops.
3. **Everything written into a repository goes through `render`.** A file outside `.factory/` must be an output in `scripts/factory/lib/render.mjs`, so it lands in the manifest and `factory uninstall` removes it.
4. **Agents are stack-neutral.** A base definition says what the role does and how; what the codebase looks like comes from the addendum.
5. **Windows, macOS and Linux.** New tooling is Node, not shell. Do not spawn extensionless scripts or rely on `sh`.
6. **Every worktree gets the overlay.** A new function that adds a git worktree calls `copyOverlay(root, worktree)` (`scripts/pipeline/lib/overlay.mjs`) right after the add, so a workspace member's settings, agents and guard reach the agents and tools that run there. A worktree that must not have it (one that has to match CI's tree or a commit exactly) carries `// overlay: none (<reason>)` directly above its function instead. `scripts/pipeline/test/overlay-coverage.test.mjs` fails on an add with neither ([internals.md](internals.md#workspace-mode)).
7. **People hear outcomes, not progress.** A new text on a ticket or pull request is a final result or a real stop, and goes through `board review` or `board fail`. Anything else goes to the log. `scripts/board/test/one-voice.test.mjs` lists the places that write a comment and fails on a new call of the functions they use. A call under another name or a direct request to the host passes it, so a review looks for those.

## Add a language pack

Create `packs/<id>/`:

| File | Content |
| --- | --- |
| `pack.json` | detection: `extensions`, `unitFiles` (the file that marks a buildable unit, such as `Cargo.toml` or `pom.xml`), `rootFiles`, `toolPaths`, `testHints`, `frontendHints`, `ignore` |
| `commands.json` | default `prepare`, `checks`, `unitTests`, `lint`, `format` commands, which `factory init` turns into the draft config |
| `lsp.json` | `config.lsp.servers`: the language server entries |
| `tests.json` | `config.precheck.testRunners`: how tests are run and discovered |
| `stack.json` (optional) | how a service of this language is built into the test stack |
| `lsp/`, `stack/`, `pr-video/` (optional) | helper modules, with tests under `<helper>/test/` |

Then add a fixture repository to `scripts/factory/test/factory.test.mjs` and check `factory detect` and `factory init` on a real project of that language. Say in the pack's `$comment` what you ran and what you only took from documentation.

Verified by running: the LSP entries of `dotnet`, `typescript`, `python` and `go`, and the test runners for `cargo`, `go` and `node`. The `rust` and `java` LSP entries and the other runners were written from documentation.

### Fields a pack shares with every other

These are described here once. A pack's own `$comment` on them says only what is particular to that pack.

`lsp.json`:

- `config`: the fragment `factory init` merges into the repository's `.factory/config.json` (`lsp.servers` entries, every field in [code-intelligence.md](code-intelligence.md)). `optional` holds further fragments to merge by hand.
- `install`: how to get each server's binary, per OS (`all` is every OS). `factory lsp setup` prints these lines for a server it cannot find.
- `verified`: whether the entry was proven by running the server through the factory or written from the server's documentation.
- `pins`: each server's pinned version (and what names it, such as `archive`), filled into `install` and `ci` as `{version}` (and `{archive}`). It is the one place to change a version.
- `ci`: how the generated CI installs the pack's language server outside the checkout (PATH and the pack's `toolPaths`) for the rule gate's surface check (`factory rules install-toolchains`). The rule gate never runs a server from inside the checkout. Only a pack with native proven rules, or one whose `rules.json` names `surface.trusted`, installs it.

`rules.json` (proven rules, [proven-rules.md](ai-pipeline/proven-rules.md)):

- `surface.writes`: how the surface check tells a write of the rule's state from a read. By default it uses the language server's read/write kind of each reference.
- `surface.deny`: writes the language server cannot place (a computed name, reflection, an ORM's write), searched in every file of the pack's languages. An entry with `receiver: true` is judged by its `receiver` group's type (`receivers.mjs`): it fails only when that receiver could be the guarded state or has no type the check can read. Any other entry always fails. `{member}` in a pattern is the guarded state's names (`guardedNames`: the symbol, for a backing field `_status` the property `Status` it serves, and any property of its file whose getter only returns it), and `{<part>}` one of `surface.parts`, the pieces the pack's patterns share, each written once. Each pattern reads the code without its comments and string literals; an entry with `strings: true` reads the strings too (a member named in one, EF Core's `Property("_status")`).
- `surface.casts`: a cast, after which no receiver's type in the file is trusted. Only a language whose casts can lie names it (Java's erased generics); C# checks each cast when it runs, so the dotnet pack names none.
- `surface.reflective`: the reflective and unsafe APIs, found by what each reference resolves to (`reflective.mjs`):
  `resolver` names the language's own reader (`typescript`, `python`, `go`, `java`) and `names` the APIs (`Object.assign`,
  `Reflect.*`; `setattr`, `__dict__`; the packages `reflect`, `unsafe`; `java.lang.invoke.MethodHandles`). Each use is
  judged by its receiver like a `deny` entry, and one with no plain receiver fails. The other lists are the language's
  own: each pack's `rules.json` `$comment` says what each means (TypeScript's `blanket`, Python's
  `scalars`, `enums`, `makers` and `contractCalls`, Java's `jdk` allow-list).
- No pack lists test files: whether a test folder ships is decided by build files the change controls (Maven's `src/test/`, a csproj compiling `tests/**`), so every file of the app is checked under the same rules, tests included (council rounds 10 and 11).
- `surface.entries` (a Lean-model pack): the reader of a model rule's entry points, the one key that runs the input rule (`typescript`: reflective.mjs `entryRules` with the pack's compiler; `csharp`: entries.mjs, the signatures and `csharpReads` with the language server's semantic tokens): each entry point takes exactly its `surface.json` parameters, and the guarded class, and what it calls or constructs in any file of the app, reads only what the input rule allows (entries.mjs `INPUT_RULE`, the one statement of it, an allow-list), and that code stays in the rule's area (`areaRule`). A model pack without one fails closed.
- `surface.compiled`: globs of the compiled forms the language's build or runtime loads (`**/*.pyc`, `**/*.class`, `**/*.so`). While a native rule exists, a file matching any pack's list fails the rule at its `compiled` step. While any rule exists, so does any symbolic link or git submodule in the app, at its `links` step, and any file whose git attributes change its bytes on checkout or in an archive (`export-subst`, `export-ignore`, `filter`, `ident`, `working-tree-encoding`, an `eol` but `lf`, `text` without `eol=lf`), at its `attributes` step.
- `sandbox`: the gate's sandbox for the pack's change-controlled steps (`sandbox.mjs` `gateSandbox`): the code side of the differential test, the language server and its prepare step.
  - `keep`: the toolchain variables kept from the gate's environment.
  - `env`: the step's own variables. `{dir}` is the step's own folder, `{home}` the user's home and `{pack}` the pack's folder.
  - `online`: replaces `env` entries for a step the pack lets reach the network.
  - `readable`: folders of the home the step reads (home-relative).
  - `writable`: system folders the toolchain must write (absolute).

## Change an agent, a template or a skill

- After editing `agents/*.agent.md`, run the tests: prompt versions are hashes and some tests pin structure, not text.
- After editing `templates/`, run `factory render` in a test repository and `factory check`.
- The retro stage of repositories that use the factory pushes proposal branches that change `agents/`, `docs/`, `templates/` and `skills/` here; a person opens the pull request. Review them like any other change: they quote the evidence from the repository that proposed them.
- After changing a page with a Mermaid diagram, check that it still renders (GitHub's preview, or the Mermaid live editor); keep node text short and quote labels that contain punctuation. The pipeline map in [ai-pipeline/README.md](ai-pipeline/README.md#the-pipeline-map) uses one id per node; keep its table in step.
- Docs describe the current release only: no round names, release history or dates of internal work. Behaviour that falls short of the design goes, once, under [Known limits](ai-pipeline/README.md#known-limits).
- After changing `templates/e2e/`, add the new file's hash to `templates/e2e/history.json` (a test checks it).

## Releases

The version is in `package.json`. Repositories pin it in `.factory/factory.json` and fetch it by tag (`v<version>`), so tag every release.

## Finishing a change

A change is done only when all of these are true:

1. **Docs and charts match it.** Every page that describes the changed behaviour or setting, the settings table in [configuration.md](configuration.md), the Mermaid charts (the pipeline map in [ai-pipeline/README.md](ai-pipeline/README.md#the-pipeline-map) and any stage page's chart) and the explorer's data (`docs/pipeline-flow.json`, then `node scripts/docs/build-explorer.mjs`, `--check` green) are updated in the same branch.
2. **It is released.** Bump `package.json` and its lock and `factoryVersion` in `docs/pipeline-flow.json`, rebuild the explorer, commit `Release X.Y.Z`, and add an annotated tag `vX.Y.Z`.
3. **It is on `main` in the private repository.** `main` (and `dogfood/eshop`) fast-forward to the release commit, and the branches and the tag are pushed to `armandodollia-slalom/ai-app-factory`.
4. **It is on `main` in the public repository.** `armandodollia-slalom/ai-app-factory-public` gets one new commit on `main`, "AI app factory generator, snapshot of release X.Y.Z": the tree of `git archive vX.Y.Z` laid over its last snapshot, after a secret scan of every changed file (`redactText` and `genericHits` from `scripts/pipeline/lib/redact.mjs`, plus a grep for home folders, IP addresses and token shapes). Never push history or branches from the private repository to the public one. Its GitHub Pages site serves `docs/` from `main`, so the published explorer updates with it.
