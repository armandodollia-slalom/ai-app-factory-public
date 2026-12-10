# Story writing

**Who reads this:** the owner of a repository (B), and anyone running the pipeline (C).

You can write a story by hand in the [story format](writing-stories.md) and create it with `factory board new`, or
write a rough request and let a council turn it into a story:

```bash
factory story write request.md --epic epic-checkout [--key SHOP-12] [--mockups path/to/SHOP-12-cart]
factory story write SHOP-12          # the next round, after you answered the review
```

The options mean what they mean for `factory board new`. The ticket is created in **Backlog**; the council drafts the
story, works out the business rules it touches and, with [proven rules](proven-rules.md) on, formalises them and tries
to prove them. Then it asks you **once, at the end**, in one review comment on the ticket. Nothing asks you before.

## The stage

`storyWriting` is a council stage like every other: one entry of the council stages, run by the same council code
(seating from `models.pool`, rounds, merging, the optional discussion, the records). See [council](council.md).

- **The orchestrator** (`stage-orchestrator`, on `storyWriting.orchestrator.model`, else `orchestrator.model`) writes
  the draft itself or delegates it to the `story-writer` agent, with its reason in the decision log. The writer
  searches the code with graphify and the language-server tools, so the Technical Notes name what exists
  (`file:line`) and say to reuse it.
- **The council** reviews the draft: `storyWriting.councilMembers` (else `council.members`) counted seats on the lenses
  `acceptance` (every point of the request covered, every criterion a testable Given / When / Then with its error cases,
  exact Outputs), `correctness`, `security`, `rewrite` (a smaller scope, or a split) and `rules` (the rules the story
  touches, and that each formal read-back says what the plain words say). The **clean-code seat** sits beside them and
  reviews for repeated or contradictory criteria, the same copy or rule stated twice, a proposed rule that repeats or
  contradicts the rule store, and Technical Notes that redefine what the code already has.
- **The format check** is the harness's, not a model's: the draft must read back unchanged through the board's ticket
  format, and have the title with the key and `[FE ...]` or `[BE ...]`, the User Story, Outputs and numbered Given /
  When / Then criteria, a well-formed **Blocked by** line when there is one, and every Open Question answered with a
  recommendation. A problem is a blocking finding of the round, whatever the members scored.
- The stage gets `storyWriting.maxCouncilRounds` rounds (3) to pass at `storyWriting.councilPassScore` (9.0). When it
  does not pass, the review is posted anyway, with the blocking findings still standing.
- **Rules**, only when `rules.enabled` is true: each new or changed rule is written to the rule store as `proposed`
  with the story as its source, formalised by the [formalising step](proven-rules.md#formalising-a-rule) and run once
  through the [proof stage](proven-rules.md#the-proof-stage). Its result is **proved**, **refuted** (the checker
  accepted a counterexample, shown in plain words) or **open** (no proof within `rules.maxProofRounds`; the ticket's
  own proof stage tries again after implementation). Neither refuted nor open fails the card. On a stack without a
  proof kernel the rules are reviewed in plain words only, and the review says "proven rules not supported for this
  stack".

The stage writes `council-selections.jsonl`, `council-rounds.jsonl`, `council-findings.jsonl`, the usage records and the
decision log like every council stage, so the [scorecard](council.md) has a `storyWriting` row per model and lens.

## The owner's review

One comment on the ticket, through the board's own question comment (the questions, the **Resolved** checkbox, its
marker with `"kind": "story-review"` and `board resolve-check`). The card waits in Backlog with `needs-human`. It holds:

1. **The story**, as it will be published, with one line on what the council changed from the request;
2. **one item per rule** the story touches: its plain words, whether it is kept, changed (old and new words) or new,
   the read-back of its formal statement with every assumption it adds, and the proof result;
3. **the questions only you can answer**: the council's product questions, and any split its discussion sent to you,
   at most `board.questions.maxQuestions`, each with options and one recommended;
4. **the council's result**: its score, the seats with their pool entries and lenses, and the blocking findings still
   standing when it did not pass (under Details).

Answer each item **Approve**, **Change** (reply in a new comment that starts with its id, `Q2: ...`, saying what) or
**Reject**; answer the questions by their options as usual; then tick **Resolved**.

## What each answer does

| Answers | What happens |
| --- | --- |
| everything approved | the story is published to the issue body; its rules become `approved` with you and the date; their formal statements' hashes are recorded and locked; your answers go under `## Decisions`; the card moves from Backlog to Ready |
| any Change, or a rule rejected while the story is approved | your answers go under `## Decisions` as binding requirements; a rule you changed gets your words as a new version (its formal statement is redone); `factory story write <KEY>` (or `implement requeue`) runs the next round, whose review shows only what changed and what is still unanswered |
| the story rejected | the issue is closed as not planned; its proposed rules are recorded as rejected (`rejected.json`), so no step proposes them again; no formal statement is locked |

A Change answer, and a later `blocked` outcome on an Open Question that changes the design, count as lower-weight misses
of the story council's members on the scorecard (`council.scorecard.weights.lowWeightMiss`).

The rule store lives in the repository: approving a rule writes the rule file and `rules.lock` in the checkout where
`board resolve-check` runs. Run it (or `factory story write <KEY>`) in the checkout that ran the stage, then commit the
store. Closing an issue as not planned uses GitHub's reason; other trackers close it.

## From a workspace

A product of several repositories set up as a [workspace](../workspace.md) writes its stories from the workspace root:
`factory story write request.md` there uses the workspace's shared and local settings and its shared tracker. The
stage's agents cannot read the members' checkouts. Before the first agent starts, the harness fetches each member's
base branch (`git fetch origin <branch>` in the member) and brings a clean copy of it, outside the workspace and every
member, to that commit (`<machine cache>/workspace-bases/...`). The writer's and each council member's task list those
copies (`<member> at <baseRef>, read-only: <path>`), so the Technical Notes can quote the code that exists.

- A Claude agent may read the copies with Read, Glob and Grep, and nothing else: an edit, a write or a shell command
  there is denied.
- A Codex or Copilot agent has no such tool. Its task says it cannot read the members' code, so it works from what
  the task gives it.
- A member whose folder is missing, or that has no `origin/<branch>`, stops the stage and the message says what to do.
- The members' checkouts are never changed: a member on a feature branch with local changes stays as it was.

Details: [workspace.md](../workspace.md#story-writing-from-the-workspace).

## Settings

| Setting | Default | Allowed values |
| --- | --- | --- |
| `storyWriting.councilMembers` | `null` (`council.members`) | whole number from 1 to 10 |
| `storyWriting.maxCouncilRounds` | `3` | whole number from 1 to 50 rounds |
| `storyWriting.councilPassScore` | `9.0` | number from 0 to 10, one decimal place |
| `storyWriting.timeoutSec` | `1200` | whole number of seconds, at least 1 (one member's review) |
| `storyWriting.councilIntercom` | none (`council.intercom`) | the keys of `council.intercom` |
| `storyWriting.orchestrator.model` | `null` (`orchestrator.model`) | a `models.pool` entry name |
| `storyWriting.orchestrator.effort` | `null` | `low`, `medium`, `high`, `xhigh`, `max` |

There is no `enabled` switch: the stage runs when `factory story write` is used, and stories written by hand go straight
to Ready. The `story-writer` and `story-verifier` agents run on their `models.agents` entries.
