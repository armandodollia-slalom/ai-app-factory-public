# Handling escalations and failed stories

**Who reads this:** C (operators). Every agent loop has a limit; when a ticket stops, this page says what its outcome means and what to do next. Start with the [outcome](#outcomes) the run printed or the card shows.

## Where to look

| What | Where |
| --- | --- |
| Batch progress and outcome per story | `factory implement status [KEY]` (main checkout) |
| Per-story stage state (review rounds, plan and automation status, PR check score) | `factory status KEY`, run inside the story's worktree |
| Escalation notes | `.factory/state/escalations/<KEY>-<stage>.md` (in the worktree for `implement run`); also in the collapsed details of the failure comment on the issue |
| Questions for you and the Resolve checkbox | the latest failure comment on the issue ([below](#questions-and-the-resolve-checkbox)) |
| Runner logs | `.factory/state/logs/implement-<KEY>-*.log` (main checkout) |
| Stage logs (background plan, automation and PR check runs) | `.factory/state/logs/<KEY>-<stage>-*.log` (worktree) |
| PR check report | `.factory/state/pr-check/<id>/report.md` |

Escalations are written by the review (`review`), by feature verification (`plan`, `automation`), by the PR check (`pr-check`) and by the retro (`lessons-retro.md`, when a lessons run keeps crashing: see [retro](retro.md#crash-recovery)). The next agent session in that checkout is told about them at start-up. Each one is deleted automatically when its stage later passes (review approval, a verified plan or test suite, a passing PR check, a finished retro run); you can also delete the file once you have dealt with it.

## Outcomes

`implement run` prints an outcome per ticket and exits 0 only when every ticket is `done` (or skipped as already
implemented). A run outcome is how the run ended; the card's board lane is separate: `done` means delivered, and the
card then waits in Pending Review for the merge. Every other outcome carries a `reason` and its `findings` in
`.factory/state/implement/<KEY>.json`. Limits and their settings are in [implement-reference.md](implement-reference.md#limits).

**What reaches you.** The factory first gets out of trouble by itself: the outcomes marked *retried* below are run again
where they stopped, `implement.worker.maxRetries` (2) times. Only then does the card go to Failed, with a comment that says
what to do ([questions](#questions-and-the-resolve-checkbox)). One cause is one comment: when it stops several tickets, the
first asks and the others [wait for it](#tickets-that-wait). The card stays where it is for `agent-unavailable` and
`stopped`, and for a ticket that was `skipped`.

| Outcome | What happened | What to do |
| --- | --- | --- |
| `done` | Delivered: the PR is ready for review (or, without `--pr`, everything verified and committed) | Review the PR, or leave a bug fix to the [review gate](review-gate.md) |
| `blocked` | The orchestrator reported the ticket unimplementable (an open question that changes the design, a missing blocker), the blockers' branches conflict, or CI's analysis jobs still fail before the push, or a held secret is still in the worktree (nothing pushed) | Answer the question in the ticket on the board, merge the blocker, resolve the conflict, or remove the secret; then re-run |
| `plan-rejected` | The plan broke the rules twice, or needed more than `maxSubtasks` subtasks | Split the ticket, or make it clearer; re-run |
| `pair-exhausted` | A subtask got nowhere: its reviews stalled again after one fresh attempt (for a delegated subtask, a rewrite or takeover) | Read the rounds and the verifier findings on the card; sharpen the ticket or fix by hand in the worktree |
| `merge-conflict` | The orchestrator could not resolve a conflict merging a subtask, or a ticket into its epic or group branch | Resolve it in the worktree; re-run |
| `model-policy` | A model the plan needs, or a role's CLI, is not allowed ([models.md](models.md)) | Allow the model, or change the role's CLI |
| `limit-agent-runs`, `limit-wall-clock` | The ticket hit `maxAgentRunsPerStory` or `storyWallClockSec` (at its ceiling) | Read the log for the loop that used the budget, and raise the limit only if the ticket is just large. Once resolved it goes on where it stopped |
| `no-changes` | The implementer changed no implementation files | Check the log: if the feature already exists, close the issue; if the ticket is too vague, sharpen it |
| `rule-unproved` | A [proven rule](proven-rules.md#the-proof-stage) in the story's area was not proved by its checker within `rules.maxProofRounds` (5); see `<KEY>-proofs.md` for the open goal and the prover's last attempt | Change the code, approve a change to the rule or an assumption through its owner review, or prove it by hand; re-run |
| `review-escalated` | The architecture review stalled again after its fresh attempt, or reached `architectureReview.maxCouncilRounds` (12); see `<KEY>-review.md`, with one line per round | Fix the code in the worktree, or settle the disagreement (a ticket change, or an exception in the [architecture policy](../architecture-policy.md)); re-run |
| `unresolved` | Still not approved after `implement.maxOrchestratorRuns` (8), or the PR check still upholds findings after its returns, or a returned finding came back with nothing addressed | Same as `review-escalated`; for the PR check, read its report |
| `fv-product-bug` | The tests contradict the code after `implement.maxBugFixReturns` (2) returns; see `<KEY>-automation.md` | If the test matches the ticket, fix the code; if the ticket was ambiguous, fix it and re-plan |
| `fv-escalated`, `fv-blocked-on-plan` | The plan or the tests did not reach the required score (`testPlan.councilPassScore`, 9) and stalled again after a fresh attempt; see `<KEY>-plan.md` or `-automation.md` | Gaps that repeat usually point to an ambiguous ticket |
| `fv-crashed`, `fv-interrupted`, `fv-not-started`, `error` (*retried*), `fv-timed-out` | A process died, or ran past its ceiling. `error` also stands for a run that died each time it was [resumed](#requeue-on-a-timer) | Read the log, fix the cause (agent CLI not signed in, Docker not running, a hung test), then tick Resolved |
| `fv-reverify-failed` | Another ticket's verified tests failed with this change, before the push | Read the details, then fix the code or the ticket |
| `epic-fv-*` | The journeys across an epic's tickets were not verified | Read the details, then fix the code or the ticket |
| `needs-decision` | The PR check raised a question only the ticket's owner can answer: before the open (no PR), or on an open PR, which stays on hold | Answer the questions on the ticket |
| `pr-check-incomplete` | The PR check did not finish twice (crashed, never started, past its ceiling). The branch is pushed, no PR | Read its log, fix the cause, tick Resolved |
| `pr-check-escalated` | An epic unit's fix-mode PR check ended escalated or still upheld findings at `prCheck.fixMinSeverity` or worse; no PR | Read the report; fix the findings or record why one is out of scope |
| `ci-red`, `ci-flaky`, `ci-conflict`, `ci-unverified`, `ci-escalated` | CI was still red, passed only with retries, had a merge conflict, could not be verified (*retried* when its checks could not be read), or its fixing round escalated: before the open (no PR) or after it (the PR on hold) | The comment says which: fix the checks or the conflict on the branch, or answer the questions. For `ci-unverified`, start the checks that never reported |
| `demo-video-blocked` | `video.bugPair.requireBefore` is on and a bug's reproduction could not be shown before the fix; no PR | Read the reason on the card; fix the reproduction case, or turn the setting off |
| `not-delivered` (*retried*) | The push or the open failed for a reason other than a refusal of the text | Read what the code host answered and allow it, or open the PR by hand. Once resolved, the delivery goes on where it stopped |
| `pr-refused` (*retried*) | Every stage passed and CI proved the head, but the code host refused the PR's text even with the shortest body | Allow the text, or open the PR by hand. Once resolved, the delivery goes on at the open ([what a resume re-runs](implement.md#resume-and-interrupted-runs)) |
| `gate-assessment-failed` (*retried*) | The review gate is on and could not rate the bug fix, or its rating could not be published on the open PR. Before the open no PR opened, and the branch is pushed. An open PR stays on hold | Fix the gate's CLI or the triage agent, or turn the gate off. Once resolved, the delivery goes on at the rating |
| `hold-failed` (*retried*) | The open PR could not be confirmed on hold, so no agent ran; it may already be in draft or labelled | Set the PR to draft by hand, then tick Resolved |
| `release-unconfirmed` (*retried*) | Checks were green but the host did not confirm the PR's release from hold; no ready time recorded | Mark the PR ready by hand, or tick Resolved to try again |
| `no-disk` | Less than `prune.minFreeGb` is free after pruning, so no work was started or gone on with | `factory prune --dry-run` lists what the factory holds. Free the space, then tick Resolved. Work that was under way goes on where it stopped, also when the disk filled up between two tries |
| `held-up` | The ticket waits for another one where nobody can be asked (in a status that belongs to people, say) | Finish that ticket, move it back to Ready or close it, then tick Resolved |
| `undelivered` | No group of the epic's run took the ticket up | Run the epic again |
| `agent-unavailable` | The agent provider stopped serving (quota, usage limit) | Nothing with the [requeue timer](#requeue-on-a-timer) on. Else `implement resume` once the provider is back |
| `stopped` | `implement stop` ended the run | `implement run <KEY> --force` to start it again |
| `skipped` | Already implemented (issue closed, or delivered by this checkout's run), held by another machine, or waiting for its owner's review or for another ticket | `--force` runs an implemented ticket again |

An epic run adds its own summary: `stories-failed` (a ticket needs a person, its unit got no PR), `waiting` (every ticket
its unit still lacks waits for a person) or `joined` (a reopened ticket joined its group's open PR).

## Questions and the Resolve checkbox

Agents never ask questions while a ticket runs: they make a documented choice, or stop. The factory asks once, when it cannot go on by itself and the card moves to **Failed**, and you answer on the issue.

```mermaid
sequenceDiagram
  participant P as Pipeline on your machine
  participant I as Ticket on the board
  participant H as You
  participant A as Tracker automation
  P->>P: retries used up, or a decision is needed: board fail
  P->>P: escalation-questions agent: 0-3 questions from the notes, findings and log
  P->>I: Failed lane, needs-human, new comment: what to do or questions, who waits, Resolved box
  H->>I: tick one option per question, or reply "Qn: ..."
  H->>I: tick Resolved
  I->>A: comment edited, or the next tracker sweep
  alt an answer is missing
    A->>I: untick Resolved, reply with what is missing
  else complete
    A->>I: answers under Decisions, needs-human to escalation-resolved
  end
  P->>I: board sync at implement run or implement requeue: Failed to Ready
  P->>I: the comment now says that the factory works on the ticket
  P->>P: re-run with the decisions as binding requirements, and the tickets that waited
  P->>I: ready for review, or Failed again with new questions, Decisions kept
```

1. **Questions step.** `board fail` reads the escalation notes the run left (`.factory/state/escalations/<KEY>-*.md`, in the ticket worktree), its findings and the end of its log, and asks the `escalation-questions` agent (on its pool entry, `models.agents.escalation-questions`, default `sonnet`, checked by `factory models check`) for at most three questions (`board.questions.maxQuestions`) only a human can answer, each with two or three options, one recommended. An outcome whose cause you remove (a crash, a limit, a merge conflict, something the code host refused) gets no questions: the comment says what to do. If the call fails, the comment goes out without questions; `board fail` never fails because of this step. A replayed `board fail` (same `--id`) posts nothing and asks nothing, also from another machine.
2. **The failure comment.** A one-line summary, then what to do, or the questions as task lists (one `- [ ] **A.** ...` line per option, then `- [ ] **Other**`, answered by a `Q1: ...` reply), the escalation notes, findings, what a worth-it checkpoint put off or dropped (when no PR lists it), branch and log collapsed under **Details**, then `- [ ] **Resolved**: I've answered the questions; re-queue this ticket`. A hidden marker (`<!-- pipeline-escalation:{"key","round","questions":[{"id","options"}]} -->`) lets automation read it.
   It also names the tickets that [wait for the answer](#tickets-that-wait).
3. **You answer.** Tick exactly one box per question. For **Other**, reply in a new comment whose line starts with `Q2: ...` (one comment may answer several, one `Qn:` per line). Then tick **Resolved**: only that edit starts the check (a reply on its own does not), so if you reply after ticking it, untick and tick **Resolved** again.
4. **The tracker automation checks** (`factory board resolve-check`; on GitHub the `factory-board-escalation-resolve.yml` workflow with `issues: write` (and, for an owner review that carries proven rules, `contents: write`, `pull-requests: write` and the PR bot's secrets: [proven rules](proven-rules.md#owner-approvals-reach-the-base-branch)), on other trackers the scheduled tracker sweep, [hosts-and-trackers.md](../hosts-and-trackers.md#what-works-in-each-combination)). It acts only on the latest failure comment. A question with no box or several boxes ticked, or **Other** without a later `Qn:` reply by a human (bot comments and pipeline comments never count), unticks **Resolved** and replies with the list. Otherwise it writes the answers to the issue body under `## Decisions` (round, question, answer, who, when), then adds `escalation-resolved` and removes `needs-human`. A later answer to the same question replaces its line, and every other line stays. Adding the `escalation-resolved` label by hand to a ticket with `needs-human` does the same (it records whatever is ticked, and notes what is unanswered).
5. **Re-queue.** `board sync` moves Failed cards labeled `escalation-resolved` without `needs-human` to Ready. It runs at the start of every `implement run`, by hand, or from [`implement requeue`](#requeue-on-a-timer).
6. **Re-run with the answers.** `implement run`/`resume` treat `escalation-resolved` as permission to run the ticket again, fresh (like `--force` for that ticket's earlier run, including a standing review, plan or automation escalation). One stopped at a limit, by a full disk or at a delivery the code host refused goes on where it stopped, and one of an [epic that is not finished](implement.md#an-epic-that-is-not-finished) goes on with that epic. `board fetch` writes the `## Decisions` next to the cached story (`decisions.md`), and the implementer, the orchestrator's plan and integration, the pair implementers and verifiers, the architecture reviewer, the test planner, the test automation agent and their verifiers, the PR check and its fixer, and an epic's plan, foundation and journeys get them as **Human decisions (binding requirements)**: reviewers and verifiers flag code that contradicts a decision instead of reopening it. When the re-run claims the card, it edits the failure comment to say that the factory works on the ticket, removes `escalation-resolved` and deletes the ticket's old escalation notes.
7. **Round 2.** If the ticket fails again, a new comment asks again (round 2), and the earlier rounds stay under `## Decisions` as context. `board publish` keeps the section when it rewrites the issue body.

## Tickets that wait

One stop can hold up several tickets: those blocked by the one that stopped, the rest of an epic unit, or all of a run that
failed for one cause (a full disk, a rejected epic plan). Only one of them asks. The others say "This ticket waits for
**KEY**" and need no tick. One that never ran is back in Ready.

- The failure comment names who waits, and `implement run KEY` (or the requeue) runs them along with the answered ticket, on
  any machine (an epic's only on the one that ran the epic). Left out are tickets that are closed, in a status that belongs to people, or waiting for a person themselves.
- Everybody waits for somebody who is asked. Where the blocker's ticket cannot take the comment, the first ticket that waits
  asks instead (`held-up` with the reason, or the shared cause), and the others wait for that one.
- When the blocker goes another way (closed by hand, or finished on its own), `board sync` lets the ticket go: it gets
  `escalation-resolved` and moves to Ready. Not when another machine has taken it up since, or when a PR that is merged or
  ready delivers it.
- A ticket whose blocker another machine works on waits the same way, and nobody is asked.

## Story reviews

The [story council](story-writing.md) (`factory story write`) asks its owner once, at the end, with the same comment,
checkboxes and `board resolve-check` as a failed ticket; its marker's `kind` is `story-review` and the card waits in
Backlog, not Failed. Each item is answered Approve, Change (with a `Qn:` reply) or Reject; an approved review publishes
the story and moves the card to Ready, a Change runs the stage again on the next `factory story write <KEY>` or
`implement requeue`, and a rejected story is closed as not planned.

## Owner questions from a council discussion

With a [council discussion](council-intercom.md) on, the members can leave a question only the ticket's owner can
answer: a product question (what should the product do), a split no model may rule on, or a drop whose author never
took part. The finding it is about is never fixed meanwhile, and the stage stops:

| Stage | Outcome | The question is in |
| --- | --- | --- |
| Pair verifier (council) | `blocked` | the implementation escalation, "the council discussion needs an owner decision" |
| Architecture review | `review-escalated` | `.factory/state/escalations/<KEY>-review.md` |
| Test plan, test automation | `fv-escalated` | `.factory/state/escalations/<KEY>-plan.md` or `-automation.md` |
| PR check | `needs-decision` | the PR check's questions, titled "Council discussion: `<seat>:<n>`" |

Each question names the finding (`opus:1` is the first finding of member `opus`), its kind and the question in one
sentence, with why it came to you. Answer it like any other question on the ticket and tick **Resolved**; the re-run
takes your answer as a decision and runs the council again. The discussion's journal
(`.factory/state/council/intercom/`) shows how the members got there.

## Requeue on a timer

`factory implement requeue` picks up every ticket you resolved and runs them in one batch, so you can answer several Failed tickets on GitHub and have them run together:

1. Skips (exit 0, logged) when an `implement run` is active on this machine, another requeue is running, or the agent provider reported an outage in the last 60 minutes (`implement.requeue.outageCooldownSec`) (`.factory/state/implement/agent-outage.json`).
2. Goes on with a run that did not finish: a crash, a reboot, an outage that is over, or tickets that could not be told while the tracker was down. A run that dies each time is resumed `recovery.maxRetries` (3) times, then its tickets are told: what each had come to, and `error` on the first of the others. An outage does not count, and neither does a resume that only tells.
3. Runs `board sync`, which moves the resolved Failed cards to Ready. It also lets go the tickets that [no longer wait](#tickets-that-wait). Nothing resolved: exits 0.
4. Starts `implement run <KEY...> --parallel auto --pr` for all of them. Bug fixes a person reopened after the [review gate](review-gate.md#human-reopens) assessed them (`reopened` in `board sync --json`) run too, in their own runs with `--force`: on their PR's branch while the PR is open, else as a follow-up PR. Reopened tickets of a bug epic go per PR group, so they join their group's branch and PR. Resolved tickets of an epic that is not finished go in one run per epic, which [goes on with it](implement.md#an-epic-that-is-not-finished), and a ticket that run does not know (added since) runs on its own. Every other ticket goes in the single run. A run that stops on a provider outage or a full disk (exit 75) stops the requeue too.

`--requeue-only` moves the cards and starts nothing; `--dry-run` lists what it would run without moving anything; `--parallel N|auto`, `--no-pr` and `--base <ref>` pass through. Each pass logs to `.factory/state/logs/requeue-<time>.log` (the runs' output included) and records itself in `.factory/state/implement/requeue-last.json`.

**macOS (launchd).** From your main checkout, with the shell environment the pipeline should use (agent CLI on `PATH`, `PIPELINE_AGENT_CLI`, signed in to `gh` and the agent CLI):

```bash
factory requeue-schedule install --interval 60   # writes ~/Library/LaunchAgents/com.ai-app-factory.requeue.<project name>.plist and loads it
factory requeue-schedule install --dry-run       # print the plist only
factory requeue-schedule status                  # installed?, interval, last requeue and its log
factory requeue-schedule uninstall
```

The launchd agent is named after the project (`project.name`), so two repositories on one machine each get their own timer. It runs the installed engine's `implement requeue` from the main checkout every interval (default 60 minutes, minimum 5) with the `PATH`, `HOME`, `LANG`, `PIPELINE_AGENT_CLI`, `PIPELINE_AGENT_CMD`, `PIPELINE_BOARD`, `CLAUDE_CONFIG_DIR` and `GH_CONFIG_DIR` of the shell that installed it, plus any variable named in `implement.requeue.envKeys` (for a toolchain that needs its own, such as an SDK root); no secret is written to the plist. launchd output goes to `.factory/state/logs/requeue-launchd.log`.

**Windows (Task Scheduler).** In PowerShell from the main checkout:

```powershell
$node = (Get-Command node).Source
$factory = Join-Path (factory version --path) 'bin/factory.mjs'
$action = New-ScheduledTaskAction -Execute $node -Argument "`"$factory`" implement requeue" -WorkingDirectory (Get-Location)
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 60)
Register-ScheduledTask -TaskName 'factory requeue' -Action $action -Trigger $trigger -Settings (New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew)
# status: Get-ScheduledTaskInfo 'factory requeue'; remove: Unregister-ScheduledTask 'factory requeue'
```

The task runs as you, so it uses your `PATH` and sign-ins; set `PIPELINE_AGENT_CLI` as a user environment variable if you need it.

## Re-running

- **After answering the questions:** tick **Resolved** on the issue; the next `implement run` or `implement requeue` runs it with your answers ([above](#questions-and-the-resolve-checkbox)).
- **A whole ticket:** `factory implement run <KEY>`. It reuses the existing worktree and branch, starts the ticket again (which resets the review rounds and PR check runs) and continues from the code already on the branch. Add `--force` if its issue is closed or this checkout's run record shows it delivered.
- **Only the tests:** from the worktree, `factory fv plan KEY` and `factory fv automate KEY` (add `--background` to detach).
- **Only the review:** `factory review run KEY` runs one round and prints it.
- **Interactively:** open an agent session in the worktree, run `factory start KEY`, make the fix, then `factory done`. The Stop hook runs the review, feature verification and the PR check again.

Any code change after an approval makes the review run again first; feature verification and the PR check follow the newly approved hash.

These commands are the same in Terminal on macOS and in PowerShell on Windows. To skip a gate for one push, run `FV_SKIP=1 git push` on macOS, or `$env:FV_SKIP = '1'; git push; Remove-Item Env:FV_SKIP` in PowerShell.

## Cleaning up

`implement run` never deletes story worktrees (`factory implement cleanup [KEY...]` removes the subtask worktrees a failed run left behind). Once a story's branch is merged or abandoned, run these from the main checkout (same commands on macOS and Windows; git accepts forward slashes in PowerShell too). The paths follow `implement.worktreeDir` (`../{repo}-worktrees`) and `implement.branchPrefix` (`feat/`):

```bash
git worktree list
git worktree remove ../<repo>-worktrees/<key>
git branch -D feat/<key>-<title>
```

If `git worktree remove` fails on Windows because a file is in use, close any editor, terminal, build or test process still running in that folder, then try again.

`.factory/state/` is not committed; deleting a story's `stories/<KEY>.json` there resets all of its stage state. Keep `.factory/metrics/`: it is committed and feeds the [retro](retro.md).
