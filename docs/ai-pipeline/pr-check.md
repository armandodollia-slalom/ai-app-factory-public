# PR check stage

**Who reads this:** C (operators), and reviewers who read its report in a PR. An adversarial review of a pull request against its story. Critics argue that the PR falls short, a defender argues that it doesn't, and a judge rules. The script scores the round, a fixer fixes whatever the judge upheld, and fresh agents review again. This repeats until the PR passes (it scores `prCheck.councilPassScore`, 9.5 by default, or more with no blocking finding upheld) or the loop gets nowhere and escalates to a human.

It checks four things, plus video evidence:

| Lens | Agent | Runs when | Checks |
| --- | --- | --- | --- |
| Acceptance criteria | `pr-check-acceptance` | always | every rule and acceptance criterion in the story is implemented and tested |
| Flow | `pr-check-flow` | always | the end-to-end journey (UI, API, events, data) matches the story's flow, including sad paths |
| UI design | `pr-check-design` | frontend stories: `[FE` in the title, a mockup on the story's ticket, or a changed frontend file (see [Frontend files](#frontend-files)) | layout, components, states and copy match the mockup and the design system |
| Code style | `pr-check-style` | always | the code follows the repository's convention files (`prCheck.conventions`: by default `AGENTS.md`, `CONTRIBUTING.md`, `.editorconfig`, `.markdownlint.json` and the implementer's addendum `.factory/agents/implementer.md`) and the existing patterns |
| Clean code | `pr-check-clean-code` | always: the fixed [clean-code seat](council.md#the-clean-code-seat), also when `--lenses` narrows the others | the change keeps the [`clean-code`](../../skills/clean-code/SKILL.md) rules (one source of truth, no copied logic, names, functions, comments, dead code, tests); every upheld breach is blocking, and a finding without its rule id or both copies is a question |
| Video evidence | `pr-check-video` | a video was found | frames show the journey working, with no error banners, 500s, blank screens or broken layouts |

With `prCheck.councilMembers` (or `council.members`) above one, a council of verifiers from the model pool, on several CLIs and models, replaces the critics (the defender, judge and fixer stay), under the stage's own safety cap and pass score; see [council.md](council.md).

## Running it

```bash
factory pr-check run --pr 42                 # review PR 42 (checked out) and fix it until it passes
factory pr-check run --pr 42 --no-fix        # one report-only round; the PR doesn't need to be checked out
factory pr-check run --story SHOP-12         # the current branch against a story, no PR needed
factory pr-check run --pr 42 --videos test-results,https://example.com/demo.webm --comment --push
factory pr-check status [pr-42]
factory pr-check resume [SHOP-12|pr-42] [--force]   # continue checks that died
factory pr-check metrics [--json] [--since 2026-01-01]
```

Or ask the `pr-check` agent (generated for Claude Code and Copilot by `factory render`) to check a PR; it runs the same command and summarizes the report.

| Option | Default | Meaning |
| --- | --- | --- |
| `--pr <n>` | none | PR to check. Metadata comes from `gh`, or the GitHub API with `GITHUB_TOKEN`/`GH_TOKEN` |
| `--story <KEY>` | from the PR branch, title, body, or the active story | the story the PR is held to |
| `--stories <KEY>,...` | none | hold the PR to several tickets (a branch that delivers them together); see [Several tickets](#several-tickets-an-epic) |
| `--epic <EPIC>` | none | hold the PR to every story and bug of the epic (or of `--stories`), and to the epic's journey |
| `--lenses <lens>,...` | all that apply | run only these lenses (`acceptance`, `flow`, `design`, `style`, `video`) |
| `--base <ref>` | the PR base, else `baseRef` (`PIPELINE_BASE_REF`) | what the diff is taken against |
| `--videos a,b` | links in the PR description, else the folders in `prCheck.video.defaultDirs` (`artifacts/e2e-videos`, `test-results`) | video files, folders or URLs |
| `--no-fix` | fix | report only, one round |
| `--max-rounds <n>`, `--debate-turns <n>` | `prCheck.maxCouncilRounds` 12, `prCheck.maxDebateTurns` 2 | loop limits (`--no-fix` always runs one round) |
| `--comment`, `--push` | off | post the report on the PR; push the fix commits |
| `--accepted-only` | off | for a PR that is delivered already: push the fixes, and write on the PR and the tickets, only when the check passes or accepts; it raises no escalation |
| `--json` | off | print `result.json` instead of the report |
| `--resume` | off | continue the interrupted run of the same check from its last saved round |

Exit code 0 means PASS (`prCheck.councilPassScore` or more, no blocking finding upheld); anything else is FAIL or ESCALATED. Fix mode needs the PR branch checked out at the PR head with a clean working tree; `--push` is skipped for PRs from forks. Report-only mode reviews a PR that isn't checked out in a temporary detached worktree.

## Static analysis

With an `analysis` section, each round's critics get the static analysis report of the head commit as evidence ([analysis.md](analysis.md)): the one the pipeline wrote for that commit, or the `prCheck` slot run once. The critics do not run the tools again, and the PR body's "Static analysis" section is regenerated like the council table.

## Several tickets (an epic)

An epic delivered on one branch is checked once against all of its tickets:

```bash
factory pr-check run --epic checkout-redesign --lenses design --no-fix --json
factory pr-check run --stories SHOP-12,SHOP-13 --epic checkout-redesign --pr 42
```

- **Tickets:** `--stories` names them; without it `--epic` takes the epic's stories and bugs (its sub-issues, in Blocked-by order). The first is the check's `story` (its id, lock and progress); with `--story` that one is.
- **Prompts:** every round header gets **Tickets in this check**: each ticket with its story file, whether it is frontend (`[FE` in the title or a mockup) and its absolute mockup paths, and the epic with its body and mockups. The answers people gave on the tickets go with them, as binding decisions. The critics hold the PR to every ticket and name the ticket key (or `journey`) in each finding's `requirement`.
- **Design lens:** runs when any ticket is frontend, any ticket or the epic has mockups, or the PR changes frontend files. The critic checks every frontend ticket against its own mockups (or its Outputs), then the journey across them against the epic's body and mockups.
- **Owner questions:** a check started on its own on an open PR asks on the first ticket that can take the comment, and the others [wait for it](escalations.md#tickets-that-wait).
- **Story guard:** the check's agents may read exactly these tickets' folders and the epic's.
- **Output:** `result.json` gains `stories`, `epic` and `lenses`; the id is the epic key (else `<first>+<n>`, or `pr-<n>` with `--pr`). Each `pr-checks.jsonl` record carries `stories` and `epic`, so [`implement decisions`](implement-reference.md#decision-log) credits upheld design findings to the right tickets.

The epic flow calls it like any other check; the exit code is 0 only when the check passes.

## Frontend files

The design lens runs when a ticket is marked frontend (`[FE` in its title, or it has a mockup) or the PR changes a frontend file. What counts as a frontend file:

- a UI file (markup, styles, scripts, components, pages) inside the project model's frontend: `project.frontendPaths` (folders ending in `/`, extensions or suffixes starting with `.`, or globs, for example `["web/", ".css", ".vue"]`) plus the paths of the services with `"kind": "frontend"`.

With neither, only the ticket and its mockups decide.

## Mockup renders

When the design lens runs and the tickets have mockups, the check renders every mockup screen and state to PNGs before round 1 (the same renderer as the implement stage's UI verifier, see [Mockups](implement.md#mockups); cached by the mockups' sha under `.factory/state/pr-check/.mockup-cache/`) into `context/mockups/`, and the round header points at its `manifest.json`. A render that fails is logged; the critic then reads the `.dc.html` sources.

## Runs automatically from the Stop hook

The check runs from the agent Stop hook, after `review` and `feature-verification`. When the implementation agent stops after `factory done` and the architecture review has approved the code on disk:

1. The hook starts a background waiter and tells the agent so; the agent can finish its turn.
2. The waiter waits for feature verification to verify the tests for that exact implementation (`prCheck.hook.waitForTestsSec`, checking every `prCheck.hook.pollSec`). If feature verification ends without verifying them (a product bug, an escalation), or the code changes, it stops without checking.
3. It runs one report-only round against the story (no PR needed; uncommitted work counts). The agent is the fixer, so nothing is committed over its work. Under `implement run --pr`, the runner waits for this check to finish before it opens the PR, however long its agents take: a check whose process died is restarted (`pr-check resume`), and only a check that never finishes ends at its ceiling (`implement.waitSec.prCheck`, default 14400, times `agent.supervisor.ceilingFactor`). A check that did not complete (crashed, errored, skipped or past the ceiling) is never treated as a pass: the ticket ends `pr-check-incomplete`, the branch is pushed, no PR opens, and the ticket goes to Failed with questions. Otherwise the PR description gives the check's verdict, score and open findings.
4. **Fix mode** (`prCheck.mode`, default `fix`): when that report round upholds a finding of `prCheck.fixMinSeverity` severity or worse (default `major`), or any finding on a lens listed in `prCheck.fixLenses` (default `[]`; for example `["video"]` treats a demo video that does not show the case as a missing deliverable), the runner sends the story through the fixing loop on its branch before the PR opens: `pr-check run --story <KEY> --until major --max-rounds <prCheck.maxCouncilRounds> --fix-first <the report round's result.json>`. For a bug fix (a bug ticket, or a bug group) the target is `prCheck.bugFixMinSeverity` (default `minor`: every upheld finding is fixed, aiming at 10/10), because the review gate auto-merges a Low fix only when its PR check scored 10/10. The fixer starts on exactly what the report round upheld (a fresh first critique could miss it); then, each round, the fixer fixes the upheld findings, feature verification re-verifies the plan and tests a fix made stale (recording again), the frames are extracted again, and the critics check the result. The loop ends `ACCEPTED` once nothing major or worse, and nothing on those lenses, is upheld (lesser findings are reported), `PASS` at 10/10, or `ESCALATED` when it gets nowhere ([below](#the-loop)). For a single ticket the PR then opens with the final report (its production findings were already returned to implementation, [below](#findings-about-the-production-change-go-back-to-implementation)); for an epic unit (`prCheck.mode`, default `fix`) an escalated check, or one still upholding findings at `prCheck.fixMinSeverity` or worse, opens no PR (`pr-check-escalated`).

   `prCheck.mode: "report"` and `prCheck.mode: "report"` put the report round's verdict into the PR as it is, majors included.
5. On the agent's next stop (or in the next session's start-up context) a failing result blocks with the open findings and the report path, once more if nothing changed, and then says so once. A pass is one notice. The agent gets only the findings it can resolve in the production code. Test gaps (`resolves: tests` or `plan`, whether they ask for a test to be added, changed or removed) become required cases for feature verification, and the next Stop runs test automation again on the same code: the plan and the tests are updated to cover each one, and once they verify, the card moves to Pending Review. A result with only such findings is one notice and never blocks the agent. The hook does not check again after those tests verify; run `pr-check run --story <KEY>` to see the new score.

Fixing the findings changes the code, so the review runs again, then feature verification, then the PR check. After `prCheck.returnToImplementation.maxReturns` returns (one failing check more than that) the hook escalates to a human (`.factory/state/escalations/<KEY>-pr-check.md`) instead of checking again; a pass resets the count, and so does `factory start`.

Hook runs are recorded in `.factory/metrics/pr-checks.jsonl` in the working tree, so they are committed with the story and feed the lessons like any other check. All of their findings are round-1 findings, so they teach the implementer.

`PR_CHECK_SKIP=1` (or `prCheck.hook.enabled: false` in `.factory/config.json`) turns the hook off; `PIPELINE_DISABLE=1` turns off every stage. The hook's settings (`prCheck.hook`):

| Setting | Default | Meaning |
| --- | --- | --- |
| `enabled` | true | `false` turns the Stop-hook check off |
| `requireTests` | true | wait for feature verification to verify the tests first |
| `waitForTestsSec`, `pollSec` | 86400, 20 | the ceiling and the polling interval of the waiter: it waits as long as feature verification is alive and working on this implementation, and stops at the ceiling only if it never ends |

Which subagents' `SubagentStop` triggers the check (main-session stops always do) is `hooks.codeAgents` (`implementer`), shared with the architecture review; how often a failing check sends the code back before a person decides is `prCheck.returnToImplementation.maxReturns`.

`factory pr-check status <KEY>` shows the last result.

## Interrupted checks

- **Stop-hook checks:** the waiter records its pid and boot in the story state. If it dies (crash, kill, reboot), the next session start, Stop or `factory pr-check resume` starts it again for the same code, or marks it `stale` if the code has changed. After `recovery.maxRetries` (3) restarts, with growing delays, it is marked `crashed` and escalated; `resume <KEY> --force` retries it.
- **Manual checks (`run`):** the run keeps `.factory/state/pr-check/<id>/progress.json` up to date with its flags, its process and, in fix mode, the loop state after each critique and fix. The next session start lists interrupted runs, and `factory pr-check resume` (or `factory resume`) restarts each with `run --resume` in the background. It continues after the last finished round; a fix that was cut short runs again on the changes it left (a dirty tree is allowed for this), unless its commit was already made. Report-only runs are one round, so they start over. A run that fails rather than dies (bad flags, a dirty tree) is not resumed.

## The loop

```mermaid
flowchart TD
  IN["Verified head of the branch<br/>before any PR exists"] --> C["Critics in parallel, or council members<br/>acceptance, flow, design, style, video,<br/>and the clean-code seat, always"]
  C --> D["Defender answers each finding<br/>concede, rebut or partial"]
  D --> R["Critics answer the rebuttals<br/>maintain, amend or withdraw"]
  R -->|"debate turns left"| D
  R --> J["Judge rules: upheld or dismissed<br/>names what resolves each"]
  J --> S{"Score, computed by the script"}
  S -->|"passes, or nothing at fixMinSeverity"| P["PASS: delivery continues"]
  S -->|"upheld findings"| RT{"Route by what resolves it"}
  RT -->|"production change, major or worse"| IM["Back to the implementer<br/>whole stack again, then a new check"]
  RT -->|"test gap"| TP["Required case for test planning<br/>and automation, then a new check"]
  RT -->|"records, PR text, docs, style, minors"| F["Fixer fixes them<br/>script commits"]
  F -->|"next round, fresh agents"| C
  RT -->|"owner question"| QQ["Back to delivery: asked on the ticket,<br/>needs-decision, no PR"]
  IM -->|"out of returns, or a return addressed nothing"| UN["unresolved: the ticket stops<br/>before delivery, no PR"]
  TP -->|"out of returns, or a return addressed nothing"| UN
  S -->|"the delivery fixer stalled twice"| E["ESCALATED: the fixer's verdict goes to delivery"]
  E -->|"a ticket"| EP["The PR opens with the verdict<br/>and the open findings"]
  E -->|"an epic unit's fix-mode check"| EU["pr-check-escalated, no PR"]
```

Every agent call is a new headless process, so each round starts with a clean context. Critics see the previous round's upheld findings and re-raise any that are not fixed, under the same id. The first round of a ticket's next check sees the last check's open findings the same way. No two findings of a check's subject (its ticket, or its `--pr`) share an id: from the second check on, a new id names its check (`ACC-C2-1-1`: check 2, round 1), and so does every gap the judge or the harness finds (`flow-coverage-C1-1-1`). A gap still open keeps its id.

**Scoring is done by the script, not the judge**, so no agent can talk its way to 10:

- An upheld finding caps its lens: blocking at 6, major at 8, minor at 9. The judge's lens score can only lower that.
- A round is judged only when the judge answers with a valid overall score (0 to 10); an out-of-range or unreadable
  score is asked for once more, and a round still without one is unjudged. A lens score the judge gives for one of the
  round's lenses must be valid too; one for a lens that is not the round's is ignored.
- Each lens takes the judge's score for it, else the judge's overall score (a lens it leaves out is never a free 10),
  never above its cap, in every path. Only the lenses whose own findings are no longer the round's are lifted: one
  whose non-minor findings the council excused (outvoted, settled, protected) takes its cap when the judge left it out,
  and one whose findings or coverage rulings the CI wait took out takes its cap whatever the judge scored it. The
  overall score caps the round itself only when no lens was lifted and nothing was taken out. A council's recorded
  score is the one its decision used.
- One decision (`decidePass`) says whether a round passes, and every way a round ends uses it: PASS, ACCEPTED, a
  carried-over lens's score, the council's pass, and the review gate's confidence, which reads the decision recorded
  with each round (`pass` in `pr-checks.jsonl`). An unjudged round, a failed critic, a non-minor upheld finding or an
  open owner question never passes, for the one-seat panel as for a council.
- A round with no valid ruling from the judge never passes, and `--until` ends the loop as ACCEPTED only when the round
  was judged, every critic answered, and lesser findings are left to defer.
- A finding the judge didn't rule on stands unless its critic withdrew it.
- Coverage gaps the judge finds without a finding (`<lens>-coverage-<n>`, given its check and round) count as upheld.
- A critic that fails to return a result scores its lens 0, and the round does not pass whatever the pass score.
- The PR's score is the lowest lens score; it passes at `prCheck.councilPassScore` with no blocking finding upheld.

The [progress gate](council.md#the-progress-gate-and-the-worth-it-checkpoint) watches the fixing rounds. A finding that is upheld again after its fix, or a fixer that changes nothing, gets one fresh attempt: the fixer sees every round so far, and no critic looks at unchanged code again. The loop escalates (`.factory/state/escalations/<id>-pr-check.md`, with one line per round) the second time, at `prCheck.maxCouncilRounds` (12), or at once when the fixer says it can't fix any upheld finding without a human decision. A report round (`--no-fix`) is no loop and has no gate.

A problem that a [worth-it checkpoint](council.md#is-each-problem-worth-fixing-now) put off earlier is on a list every critic and the judge get. The judge names the ruling when a finding is that problem, and the harness then dismisses it, however severe the judge calls it, unless the judge names a harm other than `other` or evidence the ruling did not have.

A `minor` finding that only a change to the app's code resolves is a follow-up, and holds no score down: the councils passed that code, and polish is not worth changing it again. It is fixed where minors are asked for: a bug fix (`prCheck.bugFixMinSeverity`), `prCheck.fixMinSeverity` or `--until` set to `minor`, or a lens in `prCheck.fixLenses`. So is one on a line of the ticket, and any in tests, docs or records.

Returns end differently. Once `prCheck.returnToImplementation.maxReturns` returns are spent and the check still upholds production or test findings, or when a return addressed nothing it was sent for, the ticket stops as `unresolved` before delivery and no PR opens. Only the delivery fixer's escalation hands its verdict to delivery.

## Videos

Videos come from `--videos`, else video links in the PR description (direct `.webm`/`.mp4`/`.mov`/`.mkv` links, `github.com/.../blob/...` file links, and GitHub `user-attachments`), else the folders in `prCheck.video.defaultDirs` (`artifacts/e2e-videos`, then Playwright's `test-results/`). The [demo videos](pr-demo-video.md) are recorded on the pipeline's machine before the PR opens, so a PR's description already links them. Each is turned into up to 48 frames (one per second at most; `prCheck.video.maxFrames`, `minIntervalSec`, `width`): with `ffmpeg` when installed, otherwise by playing the file in Playwright's Chromium and screenshotting it, which needs Playwright installed where the check runs. Chromium reads WebM, which is what Playwright records. A video that can't be read is listed in the report and handed to the video critic as an evidence gap.

## Models

The judge and critics run on the largest models. Each role is an agent with its own pool entry, `models.agents.<agent>` (defaults in `scripts/models/config.json`; a repository overrides them in `.factory/config.json`):

| Role | Agent | Default entry |
| --- | --- | --- |
| Judge | `pr-check-judge` | `opus` |
| Acceptance, flow, design, video critics, fixer | `pr-check-acceptance`, `pr-check-flow`, `pr-check-design`, `pr-check-video`, `pr-check-fixer` | `opus` |
| Defender | `pr-check-defender` | `opus` (give it an entry of another family to keep the debate from being one model arguing with itself) |
| Style critic | `pr-check-style` | `sonnet` |
| Clean-code critic | `pr-check-clean-code` | `sonnet` |

Every entry must be in `models.pool`; see [models](models.md). For one run, `PIPELINE_MODEL_OVERRIDE=<entry>` runs every role on one entry.

## Files

Each run writes to `.factory/state/pr-check/<id>/` (`<id>` is `pr-<n>`, or the story key):

- `result.json` and `report.md`: the verdict, scores per round and lens, open findings with fixes, findings resolved during the loop, video evidence and what was not checked.
- `context/pr.md`, `context/frames.json`, `context/mockups/` (mockup renders) and `videos/`: what the agents were given.
- `round-<n>/`: `diff.patch`, every prompt and agent output, `debate.json` (each finding with its full thread), `coverage.json`, and `rulings.json`.

Beside the folder, `<id>-earlier.json` keeps what the ticket's next check needs: how many checks it has had and the last one's open findings.

Every round is appended to `.factory/metrics/pr-checks.jsonl`, which `factory pr-check metrics` and `factory metrics` summarize. The [review gate](review-gate.md) reads it too: a bug fix has high confidence only when its PR check reached 10/10 in at most two rounds. Each record keeps the upheld findings (id, lens, severity, title, detail, requirement, evidence, and `repeat` when the finding survived a fix round) and the findings the judge dismissed, with the judge's reason. Commit it with the work it describes, like the other metrics.

## How agents improve

The PR check feeds the shared lessons process (the [retro](retro.md), `factory retro run`; see also [feature-verification](feature-verification.md#auto-improvement)). From `pr-checks.jsonl` it learns:

| Lessons file | Learns from | Category |
| --- | --- | --- |
| `implementer.md` | findings upheld in round 1, against the code as it was written | `pr-check-<lens>` |
| `pr-check-fixer.md` | findings upheld again after the fixer had a round to fix them | `not-fixed` (subtype = lens) |
| `pr-check-<lens>.md` (each critic) | its findings the judge dismissed (false positives) | `dismissed-finding` |

A mistake that recurs in 3 or more stories (`retro.lessons.storyThreshold`) becomes a rule, proposed in a pull request; rules are strengthened, retired or reverted with the same measurements as every other agent. Each PR check agent gets its own lessons file appended to its prompt, the fixer also follows `implementer.md`, and the implementer reads `implementer.md` before it starts, so the next story avoids what the PR check caught in the last ones.

## In CI

The factory's PR check job (on GitHub Actions `.github/workflows/factory-pr-check.yml`, generated by `factory render`) runs a report-only check (`--no-fix --comment`) when a PR gets the `ai-pr-check` label, or on demand. It needs the chosen agent provider's credential (`ANTHROPIC_API_KEY` by default; see [CI setup](setup.md#ci) for Copilot, Codex and other CLIs). Fixing stays local, where a person can watch the loop and review its commits. For PRs from this repository, CI commits the run's new `.factory/metrics/*.jsonl` records to the PR branch (with `GITHUB_TOKEN`, so the push does not re-trigger workflows), and they count toward lessons once the PR merges. Fork PRs only get them in the run artifact.

## Settings

The defaults are the `prCheck` section of the engine's `scripts/pr-check/config.json`; a repository overrides them in `.factory/config.json` ([configuration](../configuration.md)): `maxCouncilRounds`, `councilPassScore`, `maxDebateTurns`, `timeoutSec` (each critic, defender and judge call), `fixTimeoutSec`, `maxDiffChars` (the diff is cut there and the agents read the remaining files directly), `exclude` (paths left out of the diff and of fix commits), `conventions`, `mode`, `fixMinSeverity`, `bugFixMinSeverity`, `fixLenses`, `returnToImplementation`, `hook`, `video` and `models`. What counts as user interface is `project.frontendPaths`.

## Problems reviewers set aside

Reviewers of every council stage (the pair verifiers, the architecture review, the test plan and test automation verifiers, and the PR check's critics) may name a problem as a `followUps` entry and not as a finding. The harness keeps each one with the stage's council record, and the PR check's judge must rule on it (`scripts/pipeline/lib/set-aside.mjs`); an answer that leaves one out is asked for again.

| Ruling | What happens |
| --- | --- |
| upheld | a finding like any other: a user can hit the problem only because of this change, also when the code at fault is old |
| dismissed with `followUp` | listed under **Follow-ups** in the PR and on the ticket: a user could already hit it, the same way, before the change |
| dismissed with `handCheck` | listed under **Check by hand** in the PR and on the ticket: only a person can check it (another program, a deployed environment) |
| dismissed with a reason only | not real, or a repeat of another one, or of a check by hand that is listed already |

A dismissed problem is settled for the run; an upheld one is asked again until a judge finds it fixed. The rulings are kept in the round's council record (`ruled` in `council-rounds.jsonl`), and the bodies of ticket and epic PRs are written from every round since the run started, so a later check or a return to implementation loses none. A check that runs after the body was written (a CI fixing round) brings both lists up to date, on an open PR too, and keeps what a person ticked.

Each check by hand is listed once. The judge is shown the ones the PR lists already, ticked or not, and adds only what none of them covers. Undone lines that still say the same (most words shared, as for follow-ups) become one line that keeps every wording under *also raised as*, so a check that only sounds like another is not lost: a line can hold more than one check, and is ticked when all of them are done. A line a person ticked stays exactly as it is.

The judge also rules on the undone lines the factory wrote itself: still for a person, smaller (a shorter text replaces the line with all its wordings), or shown. For the last two it names the cases that show what goes. The ruling holds only while those cases exist and their tests are verified as they are, and the full line comes back when one goes. Without a ruling a line stays. A line a person ticked, wrote or changed is never touched, and takes in no other check. The check writes the corrections into the PR and into the ticket's ready-for-review comment, in place. [`implement run <KEY> --recheck`](implement.md#a-new-check-of-a-delivered-pr) starts such a check for a delivered ticket.

A problem set aside after the last check, or with the check off, is listed as a follow-up that says no judge ruled on it.

## Findings about the production change go back to implementation

When the report round upholds a finding at `prCheck.fixMinSeverity` or worse (`prCheck.bugFixMinSeverity` for a bug), the harness decides who fixes it from what it is about, never a model's choice (`lib/pr-check-return.mjs`):

| Finding | Goes to |
| --- | --- |
| lens `acceptance`, `flow`, `design`, `correctness`, `security`, `ui` or `rewrite` (a council member's critic by the member's lens), or `action: rewrite` | **the implementation stage** |
| the same, when every file it names is a test, spec, doc, plan, scenario or record (`lightPaths`) | the PR check's fixer |
| the same, `minor` (below `minSeverity`, default `major`) | the PR check's fixer (a bug's minors as before; a feature's become follow-ups) |
| lens `video`, `style` or `test-value` | the PR check's fixer |
| an unknown lens | the implementation stage (from `minSeverity` up) |

A return gives the implementer the upheld findings as its fix list ("the ticket is the answer: behaviour no line of the ticket asks for is removed, not defended"). Its change then passes the same stack as any implementation work: the static analysis fix loop, the pair verifier or council (step `pr-check-return-<n>`), the architecture review, feature verification (which updates the plan and tests when the behaviour they describe changed), and a new PR check on the new head. Only findings left for the light path go to the fixer. The PR does not exist yet during a return, so nothing can merge in between.

Bounds: `prCheck.returnToImplementation.maxReturns` (2) per story. Each return also spends agent runs (`maxAgentRunsPerStory`) and wall clock. At the limit the story ends `unresolved` with the open findings and goes to Failed with questions, without a PR.

Records: the run record's `prCheckReturns` (which check round sent it back, its score and head, the findings and their routing), `pr-check-returns.jsonl`, `pr_check_returns` in `implement-runs.jsonl`, the pair council's `pr-check-return-<n>` sittings in the PR body's council table, and a "Sent back to implementation by the PR check" line in the PR body. A run that dies during a return is resumed with the same fix list (`phase: pr-check-return`).

**Routing by what resolves a finding.** The judge (or council member) fills `resolves` on every upheld finding: `code`, `tests`, `plan` or `records`, two for a mixed finding. Without it the harness reads the finding (`pipeline/lib/finding-route.mjs`: a missing test, a test to remove, the files it names). `code` returns to the implementer as above. `tests` or `plan` becomes a **required case** for feature verification (`feature-verification/lib/required.mjs`): the planner must add a case naming the finding id, test automation must implement it with a test that is new or changed since the finding, both verifiers see it, and the harness caps their verdict below the pass mark while it is unmet; the implementer and the review do not run, and the PR check sits again once the tests verify (`pr-check recheck`). A mixed finding is split, both parts keep its id. `records` stays with the PR check's fixer. **Returned, nothing addressed:** when the PR check upholds again a finding the last return was sent for, the harness knows it by its id and compares it with what changed in the worktree since, tests not committed yet included: a finding sent where it cannot be resolved (a test gap to the implementer) is re-routed once without spending a return; one sent to the right place with nothing of what resolves it changed ends the story `unresolved` with "returned, nothing addressed". The same rule holds at the other hand-offs: the architecture review hands a test-only finding to feature verification instead of blocking the implementer on it; the automation verifier's gap marked `resolves: code` is a product bug for the implementer, not feedback to the test writer; a pair's finding about another subtask's files goes to the integration step and a pair's test gap to feature verification; the PR check's Stop-hook delivery gives the code agent only the findings it can resolve.

Owner questions remain only for what a person must decide about the ticket: the judge gives each question a `questionKind` (`ambiguous`, `contradiction`, `two-readings`, `impossible`). A dismissed acceptance finding with a question and no such kind ("is this limit acceptable?" about behaviour no line asked for) is upheld by the harness instead, and goes back to implementation.

Settings (governance, `.factory/config.json`): `prCheck.returnToImplementation` with `enabled`, `maxReturns`, `minSeverity`, `implementationLenses`, `lightLenses`, `lightPaths`.

A finding that names no file is routed by the paths its text names ("copied from bug-44.spec.ts" is a spec's). Only major or worse findings return: a return to implementation costs a full pass through the stack, and each new PR check can find new minor polish, so minors returned that way would use up the returns.

## Before the PR exists

The PR check runs on the story branch, before any pull request exists ([implement.md](implement.md#the-pr-opens-finished)); the order is not a setting. It reviews the story, the diff against the base and the drafted PR body. Its production findings go back to implementation, its owner questions are asked on the ticket, and the fixer handles the rest; then the PR opens in its final state with the check's verdict in its body. Nothing of the PR check runs on an open, ready PR. A CI failure after the open puts the PR on hold before the CI fixing round runs ([after the open](implement.md#after-the-open)).

The opt-in `ai-pr-check` label job still checks an open PR in CI, report only, when a person asks for it ([In CI](#in-ci)).
