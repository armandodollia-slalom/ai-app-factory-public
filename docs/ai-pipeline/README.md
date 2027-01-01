# AI development pipeline

**Who reads this:** everyone. Reader A (new to it) can stop after the map, before its node table, which is
reference. This page shows the whole pipeline the factory installs on one map, defines its terms, and links
every page that explains a step.

## The pipeline map

Every flow is on this map: a single ticket, a bug fix (with the UI and backend evidence branches), a feature
epic (one PR, or split with `--prs`), a bug epic, a resume after a crash, and the requeue after a person
answers a stopped ticket. Diamonds are decision points. Blue boxes are agents, grey boxes are the harness, red
is a stop that waits for a person. Each node's id leads to its row in the table below.
The [pipeline explorer](../pipeline-explorer.html) (open the file in a browser) draws the same map, with the
same ids, for any configuration you set, and walks the outcomes you pick.

<!-- pipeline-spine:start -->

```mermaid
flowchart TD
  storyWriting{"storyWriting: Story council and owner review"}:::agent
  run["run: Start the run"]:::harness
  resume{"resume: implement resume / requeue"}:::harness
  claim{"claim: Sync the board, claim the card"}:::harness
  entry{"entry: One ticket or an epic?"}:::harness
  reopenHold{"reopenHold: Hold the open PR"}:::harness
  requeue[/"requeue: A person resolves or reopens it"/]:::person
  epicPlan{"epicPlan: Epic plan"}:::agent
  shape["shape: Delivery units"]:::harness
  foundation{"foundation: Foundation pair"}:::agent
  questionRound{"questionRound: Question round: rules of the area"}:::harness
  plan{"plan: Orchestrator plans"}:::agent
  pairs["pairs: Implementer"]:::agent
  harnessChecks{"harnessChecks: Harness checks"}:::harness
  verifier{"verifier: Pair verifier"}:::agent
  proofs{"proofs: Proof stage"}:::harness
  policy{"policy: Policy engine"}:::harness
  review{"review: Architecture review"}:::agent
  testPlan{"testPlan: Test plan"}:::agent
  fv{"fv: Test automation"}:::agent
  unit["unit: Merged into the unit branch"]:::harness
  doneNoPr[("doneNoPr: Run ends: done, no PR")]:::rec
  journeys{"journeys: Unit feature verification"}:::agent
  unitPrCheck["unitPrCheck: Unit PR check"]:::agent
  discussion{"discussion: Council discussion"}:::agent
  prCheck{"prCheck: PR check"}:::agent
  parity{"parity: Publish, CI parity, re-verify"}:::harness
  analysisGate{"analysisGate: Pre-push analysis gate"}:::harness
  push{"push: Push the branch"}:::harness
  ownerQ{"ownerQ: Owner question or unfinished check?"}:::harness
  branchCi{"branchCi: CI proven on the branch head"}:::harness
  ciFixRound{"ciFixRound: CI fixing round"}:::agent
  bug{"bug: A bug fix?"}:::harness
  triage{"triage: Bug triage"}:::agent
  evidence["evidence: Demo video"]:::harness
  uiPair{"uiPair: UI bug: before / after videos"}:::harness
  apiEvidence{"apiEvidence: Backend bug: request evidence"}:::harness
  apiChanges["apiChanges: API changes section"]:::harness
  open{"open: Open the PR, or update the held one"}:::harness
  gatePublish{"gatePublish: Gate publishes the rating"}:::harness
  checks{"checks: Wait for the PR's checks"}:::harness
  hold{"hold: Hold the PR"}:::harness
  holdFix{"holdFix: CI fixing round on hold"}:::agent
  ready{"ready: Release the hold, mark ready"}:::harness
  runDone[("runDone: Run ends: outcome done")]:::rec
  gate{"gate: Review gate decides"}:::harness
  autoMerge["autoMerge: Auto-merge"]:::harness
  approval{"approval: A person reviews"}:::person
  merged["merged: Merged: card to Done"]:::harness
  sentBack["sentBack: Sent back: reopen recorded"]:::harness
  prRefused(["prRefused: Host refused the PR text"]):::fail
  failed(["failed: Failed: no PR, or the PR held. Card to Failed with up to three questions"]):::fail
  run --> claim
  resume -->|"implementer continues on the branch"| pairs
  resume -->|"approved code: tests restart"| testPlan
  resume -->|"delivery again, saved title and body / rated again first"| analysisGate
  resume -->|"draft PR adopted: rating published…"| gatePublish
  resume -->|"CI wait (--stopped) / hold released when green"| checks
  resume -->|"a person resolved it / reopened, its PR still open"| requeue
  reopenHold -->|"confirmed"| entry
  requeue -->|"board sync to Ready, then the claim"| claim
  claim -->|"claimed"| entry
  claim -->|"its PR open, --pr: held first"| reopenHold
  entry -->|"--epic: delivered in units"| epicPlan
  entry -->|"one ticket"| questionRound
  epicPlan -->|"design note"| shape
  shape --> foundation
  foundation -->|"none or built"| questionRound
  questionRound -->|"no rule in the area, or the owner…"| plan
  questionRound -->|"the existing ticket is reviewed as…"| storyWriting
  plan -->|"self or subtasks"| pairs
  plan -->|"the plan reaches a rule's area: the…"| storyWriting
  pairs --> harnessChecks
  harnessChecks -->|"clean"| verifier
  harnessChecks -.->|"blocking finding"| pairs
  verifier -->|"merged into the story branch"| proofs
  verifier -.->|"verifier requests changes"| pairs
  policy -->|"pass"| review
  policy -.->|"block"| pairs
  review -->|"approved: card to Testing"| testPlan
  review -.->|"changes requested"| pairs
  testPlan -->|"verified"| fv
  fv -->|"a unit ticket: merged into the unit"| unit
  fv -->|"verified"| prCheck
  fv -->|"verified, no --pr: done, no PR"| doneNoPr
  fv -.->|"product bug found by a test"| pairs
  unit --> journeys
  journeys -->|"verified"| unitPrCheck
  unitPrCheck --> parity
  unitPrCheck --> doneNoPr
  prCheck -->|"no upheld finding / minor findings: pr-check-fixer"| parity
  prCheck -.->|"production finding: to implementation"| pairs
  prCheck -.->|"test gap: to test planning"| testPlan
  parity -->|"parity green, or still failing after…"| analysisGate
  analysisGate -->|"pass"| push
  analysisGate -->|"analysis finding"| analysisGate
  push -->|"pushed"| ownerQ
  ownerQ -->|"no"| branchCi
  branchCi -->|"green / no pipeline ran on the push"| bug
  branchCi -->|"CI red on the branch"| ciFixRound
  branchCi -.->|"base moved"| branchCi
  ciFixRound -->|"green"| bug
  bug -->|"bug fix"| triage
  bug -->|"feature"| evidence
  triage -->|"assessed"| evidence
  evidence --> uiPair
  uiPair -->|"shown / a note in the section"| apiEvidence
  apiEvidence -->|"shown / a note in the section"| apiChanges
  apiChanges --> open
  open -->|"opened / opens held until its checks are green / …"| gatePublish
  open -->|"host refuses the PR text"| prRefused
  gatePublish -->|"saved before the open / not readable: not assessed, no agent"| checks
  checks -->|"a hold to release: ready when green"| ready
  checks -->|"green"| runDone
  checks -->|"a check fails after the open"| hold
  hold -->|"confirmed"| holdFix
  holdFix -->|"green"| ready
  holdFix -.->|"cycles left: another round"| holdFix
  ready -->|"confirmed"| runDone
  runDone --> gate
  gate -->|"auto-merge"| autoMerge
  gate -->|"approvals:N, needs-human / feature PR: host rules"| approval
  autoMerge --> merged
  approval -->|"approves and merges"| merged
  approval -->|"reviewer sends it back"| sentBack
  sentBack -->|"requeue or run again, PR still open"| requeue
  proofs -->|"proved, or no rule in the area"| policy
  storyWriting -->|"card to Ready, implement run claims it"| claim
  storyWriting -->|"the next round (story write KEY, or…"| storyWriting
  verifier & review & testPlan & fv & unitPrCheck & prCheck -.->|"uses"| discussion
  reopenHold & claim & epicPlan & foundation & plan & verifier & review & testPlan & fv & journeys & prCheck & parity & analysisGate & push & ownerQ & branchCi & ciFixRound & triage & uiPair & apiEvidence & open & gatePublish & checks & hold & holdFix & ready & discussion & proofs -.-> failed
  classDef agent fill:#dbe8fb,stroke:#2f5fb3,color:#111
  classDef harness fill:#eeeeee,stroke:#666,stroke-dasharray:5 3,color:#111
  classDef rec fill:#dff2df,stroke:#2e7d32,color:#111
  classDef fail fill:#fbe0e0,stroke:#c62828,color:#111
  classDef ext fill:#fdebd3,stroke:#c77700,color:#111
  classDef person fill:#f3e5f5,stroke:#7b1fa2,color:#111
```

<!-- pipeline-spine:end -->

The map and the table are generated from [pipeline-flow.json](../pipeline-flow.json) (`node scripts/docs/build-explorer.mjs --mermaid`); the explorer has every step, and each id here is the id it shows.

Two things are not on the map. In an interactive agent session, `factory done` lets the session's Stop hook run
the same stages ([hooks](../internals.md#hooks-and-lifecycle-events)). An agent provider outage pauses a batch:
no card moves, and the requeue timer or `factory implement resume` continues the unfinished batch once the provider is back
([implement.md](implement.md#resume-and-interrupted-runs)).

| Id | Step | Agent or harness | Settings | Page |
| --- | --- | --- | --- | --- |
| `storyWriting` | Story council and owner review: approved, changed, rejected | `stage-orchestrator`, `story-writer`, `story-verifier` | `storyWriting.councilMembers`, `storyWriting.maxCouncilRounds`, `rules.enabled`, `storyWriting.councilPassScore`, `council.members` | [story-writing.md](story-writing.md) |
| `run` | Start the run | harness | `--pr`, `implement.epic.plan` | [implement.md](implement.md#what-happens) |
| `resume` | implement resume / requeue: implementing, approved, refused, gate-failed, adopted-draft, adopted-ready, ci-wait, held, resolved, reopened | harness | none | [implement.md](implement.md#resume-and-interrupted-runs) |
| `claim` | Sync the board, claim the card: claimed, skipped | harness | `tracker.type` | [board.md](board.md#the-state-machine) |
| `entry` | One ticket or an epic? | harness | `implement.epic.plan` | [implement.md](implement.md#delivery-modes) |
| `reopenHold` | Hold the open PR: confirmed, unconfirmed | harness | `implement.preOpen.afterOpen` | [review-gate.md](review-gate.md#human-reopens) |
| `requeue` | A person resolves or reopens it | person | none | [escalations.md](escalations.md#questions-and-the-resolve-checkbox) |
| `epicPlan` | Epic plan: ok, failed | `implementer` | `implement.epic.prs` | [implement.md](implement.md#epic-delivery) |
| `shape` | Delivery units | harness | `implement.epic.prs`, `implement.epic.plan` | [implement.md](implement.md#delivery-modes) |
| `foundation` | Foundation pair: ok, failed | `pair-implementer`, `pair-verifier` | none | [implement.md](implement.md#epic-delivery) |
| `questionRound` | Question round: rules of the area: clear, review | harness | `rules.enabled` | [proven-rules.md](proven-rules.md#the-question-round) |
| `plan` | Orchestrator plans: planned, rejected, rules | `implementer` | `rules.enabled` | [implement.md](implement.md#plan) |
| `pairs` | Implementer | `pair-implementer`, `implementer` | none | [implement.md](implement.md#what-happens) |
| `harnessChecks` | Harness checks: clean, finding | harness | `analysis`, `analysis.maxFixRounds` | [implement.md](implement.md#static-analysis-in-the-pair-rounds) |
| `verifier` | Pair verifier: approved, changes, exhausted, owner | `pair-verifier`, `pair-ui-verifier`, `checkpoint-judge` | `implement.councilMembers`, `implement.maxCouncilRounds`, `implement.councilPassScore`, `council.members`, `council.intercom.enabled` | [implement.md](implement.md#ui-verification) |
| `proofs` | Proof stage: proved, unproved | `stage-orchestrator`, `rule-prover` | `rules.enabled`, `rules.maxProofRounds` | [proven-rules.md](proven-rules.md#the-proof-stage) |
| `policy` | Policy engine: pass, block | harness | none | [review.md](review.md#the-policy-step-engine-and-policy) |
| `review` | Architecture review: approved, changes, escalated, owner | `architecture-reviewer`, `checkpoint-judge` | `architectureReview.councilMembers`, `architectureReview.maxCouncilRounds`, `architectureReview.councilPassScore`, `council.members`, `council.intercom.enabled` | [review.md](review.md#the-policy-step-engine-and-policy) |
| `testPlan` | Test plan: verified, failed, owner | `test-planner`, `test-plan-verifier` | `testPlan.councilMembers`, `testPlan.maxCouncilRounds`, `testPlan.councilPassScore`, `council.members`, `council.intercom.enabled` | [feature-verification.md](feature-verification.md#workflow-1-story-to-test-plan) |
| `fv` | Test automation: verified, product-bug, failed, crashed, owner | `test-automation`, `test-automation-verifier` | `testAutomation.councilMembers`, `testAutomation.maxCouncilRounds`, `implement.maxBugFixReturns`, `testAutomation.councilPassScore`, `council.members`, `council.intercom.enabled` | [feature-verification.md](feature-verification.md#workflow-2-implementation-to-automated-tests) |
| `unit` | Merged into the unit branch | harness | none | [implement.md](implement.md#epic-delivery) |
| `doneNoPr` | Run ends: done, no PR | record | `--pr` | [escalations.md](escalations.md#outcomes) |
| `journeys` | Unit feature verification: verified, failed | `test-planner`, `test-automation`, `verifiers` | `implement.epic.featureVerification`, `testPlan.councilMembers`, `testPlan.maxCouncilRounds`, `testPlan.councilPassScore`, `testAutomation.councilMembers`, `testAutomation.maxCouncilRounds`, `testAutomation.councilPassScore`, `council.members`, `council.intercom.enabled` | [implement.md](implement.md#epic-delivery) |
| `unitPrCheck` | Unit PR check | `pr-check critics`, `defender`, `judge`, `pr-check-fixer` | `prCheck.mode`, `prCheck.councilMembers`, `prCheck.maxCouncilRounds`, `prCheck.councilPassScore`, `council.members`, `council.intercom.enabled` | [pr-check.md](pr-check.md#several-tickets-an-epic) |
| `discussion` | Council discussion: settled, ruled, owner, unavailable | `council members`, `the stage's orchestrator` | `council.intercom.enabled`, `council.intercom.onSplit`, `council.intercom.maxTurnsPerMember` | [council-intercom.md](council-intercom.md) |
| `prCheck` | PR check: pass, production, tests, light, unresolved | `pr-check critics`, `defender`, `judge` | `prCheck.councilMembers`, `prCheck.maxCouncilRounds`, `prCheck.returnToImplementation.enabled`, `prCheck.returnToImplementation.maxReturns`, `prCheck.returnToImplementation.minSeverity`, `prCheck.councilPassScore`, `council.members`, `council.intercom.enabled` | [pr-check.md](pr-check.md#findings-about-the-production-change-go-back-to-implementation) |
| `parity` | Publish, CI parity, re-verify: ok, failed | harness, may call `pr-check-fixer`, `feature verification` | none | [ci-parity.md](ci-parity.md) |
| `analysisGate` | Pre-push analysis gate: pass, finding, blocked | harness | `analysis` | [analysis.md](analysis.md#ci) |
| `push` | Push the branch: pushed, failed | harness | none | [analysis.md](analysis.md#secrets-in-records-and-posts-redaction) |
| `ownerQ` | Owner question or unfinished check?: none, question, incomplete | harness | none | [implement.md](implement.md#the-pr-opens-finished) |
| `branchCi` | CI proven on the branch head: green, red, base-moved, none | harness | `implement.ci.wait.enabled`, `ci.provider`, `implement.ci.maxFixRounds` | [implement.md](implement.md#the-pr-opens-finished) |
| `ciFixRound` | CI fixing round: green, red | `pr-check-fixer` | `implement.ci.maxFixRounds` | [implement.md](implement.md#the-pr-opens-finished) |
| `bug` | A bug fix? | harness | none | [review-gate.md](review-gate.md#assessment) |
| `triage` | Bug triage: assessed, failed | `bug-triage` | none | [review-gate.md](review-gate.md#assessment) |
| `evidence` | Demo video | harness, may call `demo-narrator` | `features.demoVideo`, `video.script.scope` | [pr-demo-video.md](pr-demo-video.md#how-it-works) |
| `uiPair` | UI bug: before / after videos: shown, missing | harness, may call `demo-narrator` | `video.bugPair.requireBefore`, `video.script.scope` | [pr-demo-video.md](pr-demo-video.md#bugs-before-and-after-the-fix) |
| `apiEvidence` | Backend bug: request evidence: shown, missing | harness, may call `demo-narrator` | `video.bugPair.requireBefore` | [pr-demo-video.md](pr-demo-video.md#backend-bugs-the-requests-before-and-after-the-fix) |
| `apiChanges` | API changes section | harness | `features.demoVideo` | [pr-demo-video.md](pr-demo-video.md#api-changes) |
| `open` | Open the PR, or update the held one: updated, opened, refused, failed | harness | `host.type`, `ci.provider`, `implement.ci.wait.enabled` | [implement.md](implement.md#the-pr-opens-finished) |
| `gatePublish` | Gate publishes the rating: saved, missing, unpublished, unheld | harness | none | [review-gate.md](review-gate.md#assessment) |
| `checks` | Wait for the PR's checks: green, failed, unknown | harness | `implement.ci.wait.enabled`, `implement.ci.maxFixRounds` | [implement.md](implement.md#after-the-open) |
| `hold` | Hold the PR: confirmed, unconfirmed | harness | `implement.preOpen.afterOpen`, `implement.ci.maxFixRounds` | [implement.md](implement.md#after-the-open) |
| `holdFix` | CI fixing round on hold: green, again, failed | `pr-check-fixer` | `implement.ci.maxFixRounds` | [implement.md](implement.md#after-the-open) |
| `ready` | Release the hold, mark ready: confirmed, unconfirmed | harness | `implement.preOpen.afterOpen` | [implement.md](implement.md#after-the-open) |
| `runDone` | Run ends: outcome done | record | none | [board.md](board.md#pending-review-evidence) |
| `gate` | Review gate decides: auto-merge, approvals, person | harness | `implement.autoMerge.enabled`, `implement.reviewGate.approvals.Low`, `implement.reviewGate.approvals.Medium`, `implement.reviewGate.approvals.High`, `implement.reviewGate.approvals.Severe` | [review-gate.md](review-gate.md#the-gate) |
| `autoMerge` | Auto-merge | harness | `implement.autoMerge.enabled`, `host.type` | [review-gate.md](review-gate.md#auto-merge) |
| `approval` | A person reviews: merged, sent-back | person | none | [review-gate.md](review-gate.md#enforcement-the-review-quorum-check) |
| `merged` | Merged: card to Done | harness | none | [board.md](board.md#board-sync) |
| `sentBack` | Sent back: reopen recorded | harness | none | [review-gate.md](review-gate.md#human-reopens) |
| `prRefused` | Host refused the PR text | exit | `host.type` | [implement-reference.md](implement-reference.md#a-host-that-refuses-the-prs-text) |
| `failed` | Failed: no PR, or the PR held. Card to Failed with up to three questions: `skipped` (`skipped`); `epicFailed` (`plan-rejected`, `foundation-failed`); `implFailed` (`plan-rejected`, `pair-exhausted`, `blocked`, `no-changes`, `merge-conflict`, `limit-agent-runs`, `limit-wall-clock`); `rulesFailed` (`rule-unproved`); `reviewFailed` (`review-escalated`, `unresolved`); `fvFailed` (`fv-product-bug`, `fv-escalated`, `fv-blocked-on-plan`); `fvCrashed` (`fv-crashed`, `fv-timed-out`); `unitFailed` (`stories-failed`, `epic-fv-<status>`, `fv-reverify-failed`); `unresolved` (`unresolved`); `notDelivered` (`not-delivered`); `blocked` (`blocked`); `needsDecision` (`needs-decision`); `prcIncomplete` (`pr-check-incomplete`, `pr-check-escalated`); `ciRed` (`ci-red`, `ci-flaky`, `ci-unverified`, `ci-conflict`, `ci-escalated`); `gateAssessFailed` (`gate-assessment-failed`); `videoBlocked` (`demo-video-blocked`); `heldFailed` (`ci-red`, `ci-flaky`, `ci-unverified`, `ci-conflict`, `ci-escalated`); `holdFailed` (`hold-failed`); `releaseUnconf` (`release-unconfirmed`) | harness, `escalation-questions` | none | [escalations.md](escalations.md) |

Two smaller diagrams sit on their own pages: the verifier-pair loop ([implement.md](implement.md#what-happens))
and the PR check's debate ([pr-check.md](pr-check.md)). The board lanes are in [board.md](board.md).

## Glossary

| Term | Meaning |
| --- | --- |
| **Agent** | an AI coding tool (Claude Code, Copilot CLI, Codex or any command) started headless for one job, with a fresh context; definitions are in `agents/` ([agents.md](agents.md)) |
| **Harness** | the factory's own code that runs the loops, checks and delivery: deterministic, no model call |
| **Orchestrator** | the agent that leads a stage and decides whether to do its work itself or delegate it: the `implementer` in the implement stage (it implements a ticket itself or plans it into subtasks and integrates them), `stage-orchestrator` in the others ([orchestrators.md](orchestrators.md)) |
| **Verifier pair** | one agent writes a subtask, a second, read-only agent that never saw the writer's reasoning checks it |
| **Council** | several verifiers on different tools and models sitting in one verifier's seat ([council.md](council.md)) |
| **Intercom** | an optional discussion in which a council's members settle their disagreements with each other after their independent first round, through a chat room the harness hosts ([council-intercom.md](council-intercom.md)) |
| **Ruling** | the decision on a split the members could not settle by majority: given once by the stage's own model (the implement orchestrator, the PR check judge) or by a person with `factory council review --rulings` |
| **Lens** | what a critic or council member judges: acceptance, flow, design, style, video, correctness, security, test value |
| **Delivery** | everything between the last agent stage and the open PR: scans, push, CI proof, rating, video, body, open |
| **Unit** | what one PR delivers: a ticket, an epic, a PR group of an epic, or a bug group |
| **Hold** | an open PR put back to draft (or labelled, or closed and reopened; never closed on Bitbucket) while an agent works on it again, confirmed by re-reading the PR |
| **Review gate** | the harness step that auto-merges a low-risk bug fix or asks for the approvals its severity needs ([review-gate.md](review-gate.md)) |
| **Escalation** | a stop that needs a person: the ticket goes to Failed with findings and questions ([escalations.md](escalations.md)) |
| **Outcome** vs **lane** | a run *outcome* (`done`, `blocked`, ...) is how a run ended; a board *lane* (Ready, Pending Review, Done) is where the card is. Run outcome `done` means the run completed successfully. A PR may be open (often while the card waits in Pending Review), already merged, or not needed: without `--pr` the change is verified on its branch and no PR opens, and a bug group with nothing left to deliver opens none |
| **Ticket board (tracker)** | the repository's issue tracker and its lanes: GitHub Projects, Jira, Azure Boards, GitLab Issues or Linear ([board.md](board.md)) |

## The stages

`scripts/pipeline/stages.json` lists them in order: **implement** ([implement.md](implement.md)), **review**
([review.md](review.md)), **feature-verification** ([feature-verification.md](feature-verification.md)),
**pr-check** ([pr-check.md](pr-check.md)), **board** ([board.md](board.md)) and **retro** ([retro.md](retro.md)).
The review gate ([review-gate.md](review-gate.md)) and the demo video ([pr-demo-video.md](pr-demo-video.md)) run
inside the delivery. Each stage is its own Node CLI with its own config and tests, and drives a headless agent
Models: every agent runs on an entry of the model pool (`models.pool`: Claude Code, Copilot CLI or Codex, [models.md](models.md)), or any command (`PIPELINE_AGENT_CMD`).
The same stages also run from an interactive session's hooks (`factory start`, `factory done`; [internals.md](../internals.md#hooks-and-lifecycle-events)).

## After the PR opens

After the open, no agent changes the code unless a check fails or a person sends the PR back, and then only while
the PR is confirmed on hold: a hold the host does not confirm stops the run before any agent
([implement.md](implement.md#after-the-open)). [Known limits](#known-limits) lists the agents that can still run.

## Safety rails

| Rail | What it prevents |
| --- | --- |
| Fresh, read-only verifiers and reviewers | an agent grading its own work |
| Round limits and escalations | endless loops; hard decisions go to a person |
| Approved-hash gating | testing or PR-checking code that changed after the review |
| Scores computed by the harness | an agent arguing its way to 10/10 |
| Isolated environments | an agent or a repository command reading the developer's credentials ([internals.md](../internals.md#child-environments)) |
| Story, read and network guards | agents reading tickets, repositories or sites they were not given ([internals.md](../internals.md#guards)) |
| Redaction and scan gates | secrets in records, posts and videos ([analysis.md](analysis.md#secrets-in-records-and-posts-redaction)) |
| PR bot identity on GitHub | the developer being unable to approve the pipeline's PRs ([setup.md](setup.md#the-pipelines-pr-bot)) |
| Review gate, `review-quorum` | a risky bug fix merging without a person |
| `PIPELINE_DISABLE=1`, `FV_SKIP=1`, `PR_CHECK_SKIP=1` | escape hatches for people |

## Known limits

Behaviour that falls short of the design, stated once; each is described where it applies.

- **An agent after the open.** A failure after the open starts the `escalation-questions` agent, which writes
  questions on the ticket and changes no code ([implement.md](implement.md#after-the-open)).
- **Two claims in the same second** both win: the tracker has no lock ([board.md](board.md#the-state-machine)).
- **A run that died on a machine without the requeue timer** waits for `implement resume`. The terminal and the next agent
  session there say so, and nobody else hears of it ([escalations.md](escalations.md#requeue-on-a-timer)).
- **Words a person typed into the factory's comment** are recognised only on the machine that wrote it. Elsewhere the comment
  can be overtaken, and the words are kept in the removed log alone ([board.md](board.md#what-the-ticket-says)).
- **An answer an epic's code contradicts** is only reported in the PR when `prCheck.mode` is not `fix`
  ([implement.md](implement.md#an-epic-that-is-not-finished)).
- **Checks that skip drafts** are noticed on GitHub Actions only. On another CI system set `implement.preOpen.afterOpen` to
  `label` when a pipeline skips drafts and does not start when the PR becomes ready ([implement.md](implement.md#after-the-open)).
- **Resume is not agent-free.** Resuming a delivery re-runs the delivery steps, so the narrator can run again when
  no media of that commit is stored, triage runs (before the open) when no rating was saved for that head, and a
  fixing round runs if the scans or CI fail again. A resume of a delivery that already pushed reads the remote's head
  first: a person's push since the run's own last commit runs the stages again on it, with the PR held first
  ([implement.md](implement.md#resume-and-interrupted-runs)).
- **Backend reproduction evidence.** A class merely named `ExpectError` is trusted as a failed assertion;
  `expect.poll` and `toPass` failures do not count. With an `e2e/fixtures.ts` from 0.2.92, a soft assertion gets
  the general refusal, not the `factory render` advice
  ([pr-demo-video.md](pr-demo-video.md#what-the-reproduction-check-proves)).
- **Card data** is masked only in backend request evidence; tickets, plans and PR text keep it
  ([pr-demo-video.md](pr-demo-video.md#backend-bugs-the-requests-before-and-after-the-fix)).
- **Video secret checks** sample the page's text and input values at each step; the finished frames are not
  scanned ([pr-demo-video.md](pr-demo-video.md#secrets-never-show)).
- **Council discussion** ([council-intercom.md](council-intercom.md)). An interrupted discussion is never resumed: it
  starts again from the start, once. Runs started separately (two `factory` processes) do not share a discussion
  server, each runs its own. Copilot members are covered by tests only: no real Copilot session has joined a room.
  A small model is a poor judge of a split, so a split is ruled by the stage's own orchestrating or judging model,
  never by a member, and goes to the owner where the stage has none.
- **Credentials an agent can still reach.** The read-only package feed token an agent can read through `~/.npmrc`.
  Clearing git's credential helpers does not stop a process from calling the macOS keychain directly
  (`git credential-osxkeychain`, `security`): keep tokens the agent must not reach out of the login keychain on factory
  machines, or rely on the guard hook's command checks.
- **A language server already running.** An lsp daemon started before the run (by an interactive session) keeps the
  environment it started with.
- **Hooks twice.** With a rendered `.claude/settings.json` and the hooks on the command line, a Claude agent may run
  the guard and lsp hooks twice. The template's `enabledMcpjsonServers` has no effect on a pipeline agent, which runs
  with `--strict-mcp-config`.
- **Workspace members** ([workspace.md](../workspace.md#known-limits)). A member with git hooks of its own gets none of
  the factory's, so the pre-push check of its interactive sessions does not run. A ticket's trace bundle carries the
  records of one member, the one whose checkout moved the card. A member's retro commits its lessons on a branch of the
  workspace on that machine only, for a person to merge. Proven rules are not supported in a member yet.
- **The command deny list matches text** ([internals.md](../internals.md#guards)). It stops a command written out, in
  any case, with quotes or backslashes inside its words, split over lines with a continuation, or inside a heredoc.
  It does not stop a command whose words are made when it runs: a variable (`$VAR`), a substitution (`$(...)`),
  `eval`, a decoded string, brace expansion (`frob{nicate,}`, `cmd -{X,A}`), `xargs` building the command from its
  input, or a shell function that passes `"$@"` on. Nor does it stop a script or a response file
  (`tool @switches.rsp`) written with Write or Edit and then used, an interpreter that starts the program with its
  name split, or a program the agent runs (a test, a build step) that runs the command itself. A hook that times out
  does not block the call.
- **Analysis tools that cannot tell a missing input from a clean run** ([analysis.md](analysis.md#default-tools)).
  `nuget-audit` with package sources that publish no vulnerability data (a local folder, a feed without it) and no
  audit source gets a report like a clean audit, exit 0. The fix is in the repository's `nuget.config`: an
  `<auditSources>` entry for `https://data.nuget.org/v3/index.json`. A repository-wide `NoWarn` of NU1900 or NU1905
  hides the warnings that make such a run fail, so it reads clean again.
- **psalm-taint's report path** ([analysis.md](analysis.md#default-tools)). The tool (off by default, never run) passes
  `--report={out}`, and its `output` reads `{out}.sarif`, but the local runner and the CI script both read `{out}`
  whatever `output` says. Psalm picks the report's format from the file's extension, which `.out` is not, so expect
  it to fail until its command is checked against a real psalm.
- **A command-line tool's exits 129 to 159 count as a signal** ([analysis.md](analysis.md#a-run-that-did-not-complete)).
  A tool run through `sh -c` and killed by signal n exits 128 + n, so a `run` string that exits 129 to 159 is a run
  that did not complete. A tool whose own failure code falls in that range reads the same, and the message says so.
- **Board sync and finished tickets** ([board.md](board.md#board-sync)). Azure Boards and Linear still move closed
  tickets to Done: only the Jira adapter marks a ticket in a finished status other than the Done lane's as one board
  sync leaves alone. A left ticket is forgotten only when a sync sees it open again, so one reopened and closed again
  into the same status between two syncs is not logged or bookkept again, and the entry of a ticket that leaves the
  board stays in `left-finished.json`. A person's `board event <KEY> closed` or `board claim` on such a ticket still
  moves it. A ticket the factory ran but whose run record is gone (a cleared state folder) gets no bookkeeping.
- **The PR refresh trusts the marker line** ([board.md](board.md#board-sync)). The marker counts anywhere in the
  description, so a person who pastes a factory description into their own PR under a factory prefix opts it in. A
  factory PR whose marker a person removed is left alone and may stay conflicting.
- **Bitbucket Cloud** cannot bind a merge to a commit; the harness re-reads the head just before merging
  ([providers](../providers/README.md#capabilities-not-assumptions)).

## Pages

| Page | For |
| --- | --- |
| [setup.md](setup.md) | B: install, add to a repository, the PR bot, CI |
| [writing-stories.md](writing-stories.md), [story-writing.md](story-writing.md) | B: the ticket format the agents rely on; a council that drafts it from a request |
| [board.md](board.md) | B, C: lanes, tickets, the board commands |
| [implement.md](implement.md), [implement-reference.md](implement-reference.md) | C: the implement stage and delivery; its settings and records |
| [review.md](review.md), [feature-verification.md](feature-verification.md), [pr-check.md](pr-check.md) | C: the verification stages |
| [review-gate.md](review-gate.md) | C, reviewers: how bug fixes are rated and merged |
| [pr-demo-video.md](pr-demo-video.md) | B, C: demo videos, bug evidence, API changes |
| [escalations.md](escalations.md) | C: every outcome and what to do next |
| [proven-rules.md](proven-rules.md) | B, C: the rules that must always hold, their formal statements, proofs and differential tests (off by default) |
| [council.md](council.md), [council-intercom.md](council-intercom.md), [orchestrators.md](orchestrators.md), [analysis.md](analysis.md), [models.md](models.md) | B, C: every stage's council and its discussion, the orchestrator that leads each stage, static analysis, the model pool |
| [agents.md](agents.md), [costs.md](costs.md), [disk.md](disk.md), [ci-parity.md](ci-parity.md) | C: the agents, token costs, disk use, CI parity |
| [retro.md](retro.md), [experiments.md](experiments.md) | C, D: lessons and factory proposals; comparing delivery modes |
| [configuration.md](../configuration.md), [providers](../providers/README.md), [hosts-and-trackers.md](../hosts-and-trackers.md) | B, C: every setting; hosts, trackers and CI systems |
| [workspace.md](../workspace.md) | B, C: several repositories set up from one workspace, with nothing committed in them |
| [code-intelligence.md](../code-intelligence.md), [test-stack.md](../test-stack.md), [architecture-policy.md](../architecture-policy.md), [observability.md](../observability.md) | B: the components the skills set up |
| [contributing.md](../contributing.md), [internals.md](../internals.md) | D: working on the factory |
