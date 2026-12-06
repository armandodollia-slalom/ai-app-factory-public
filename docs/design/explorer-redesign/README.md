# Pipeline explorer redesign: preliminary mockup

**Status:** superseded by GEN-5. The shipped explorer is [pipeline-explorer.html](../../pipeline-explorer.html), built from
[pipeline-flow.json](../../pipeline-flow.json) by `scripts/docs/build-explorer.mjs`. The mockup stays here as the design
record.

- [mockup.html](mockup.html): a clickable mockup. Click a phase to zoom in.
- [default-view.png](default-view.png): the view the page opens on.
- [zoomed-view.png](zoomed-view.png): one phase zoomed in, with a step's settings.

The mockup predates GEN-8: its per-stage council switches (`council.pairVerify`, `council.testPlan`,
`council.testAutomation`, `council.prCheck`, on or off) are gone. A stage now seats as many members as its
`councilMembers` says (one by default), with its own `maxCouncilRounds` and `councilPassScore`, and the clean-code seat
always sits beside them.

## What GEN-5 decided

The mockup left these open. The shipped page settles them, all from the flow data, so a new phase or step in
`pipeline-flow.json` shows up without a page change.

- **Phases.** The mockup's nine (Start, Implement, Review, Verify, Publish, Evidence, Pull request, Gate, Merged) plus
  Story, for `factory story write`, which runs before a ticket reaches Ready. Each step names its phase in the data
  (`phase`), and the order is the data's `phases` list.
- **Stops per phase.** Counted by `phaseView` in `scripts/docs/lib/flow-eval.mjs` from the walk of the chosen setup,
  so the count changes with the settings. Only stops the setup can reach and that land in the Failed lane count, so the
  phase badges add up to the Failed box (`skipped` has no lane and is not counted).
- **What a person does at a stop.** Every exit step carries one of four actions (`stopActions` in the data):

  | Action | What you do | Stops |
  | --- | --- | --- |
  | Answer on the ticket | answer the questions and tick Resolved | 7 |
  | Fix outside and run again | fix the cause outside the ticket, then resume | 9 |
  | Decide on a held PR | check the open PR and fix, release or resolve it | 3 |
  | Nothing | the ticket is skipped and needs no action | 1 |

  A stop's action is the one the runtime asks for: `fv-crashed` and `fv-timed-out` get no questions
  (`scripts/board/lib/escalation.mjs`), so they are "fix outside", not "answer".

  `needsFor` splits what needs a person. **Tasks** are the steps on the selected walk that ask someone (an approval the
  walk takes at the gate, the owner review of the rules when the walk takes the question round). **Worth knowing** is
  what may come on this setup but is not on the walk. **Stops** are the reachable lane exits, by action. The "What you
  need to do" list is `todoFor`, built on it: per moment the tasks, and under Failed one item per action with the
  phases of its stops. Picking an outcome on the walk (for example approvals at the gate) changes the list, and a
  "custom" chip with a reset says the walk is no longer the preset's.
- **Settings of every phase.** Each step lists its settings in the data, the stage's own first. A setting with
  `onlyWhen` shows only when its condition holds. The council steps show `<section>.councilMembers`,
  `<section>.maxCouncilRounds` and `<section>.councilPassScore` (members from `council.mjs` `memberCount`).
- **Loops.** A loop inside a phase is drawn in the zoomed view as a dashed SVG arc (a step that loops on itself gets
  a small arc of its own). A loop that leaves the phase is a side exit naming the phase it goes back to, and it is
  clickable. When the walk leaves a phase and comes back (a PR check production finding returns to Implement), the
  zoomed view shows one row per visit in walk order: the second visit is marked "again", and the first ends with the
  edge it left by and "to Implement and back here at step N".
- **Rings.** A step gets a ring only where the walk passes a step that can ask the owner.
- **Labels.** Plain names, with the setting key shown beside them. Council settings name their stage ("Test
  automation council members"). The stages with a verifier are councils with the fixed clean-code seat
  (`scripts/pipeline/lib/council-config.mjs`), and the PR check's sidebar says who sits for one counted seat (the
  classic panel) and for more.
- **Bounds.** Number settings take exactly the range the settings registry (`scripts/pipeline/lib/settings.mjs`)
  accepts, tested for every one. A setting that depends on another is inert while its parent is off, and the copied
  config never carries it then.
- **The route in full.** Below the map, a collapsed "Route" panel lists the setup facts, the notes the evaluator made
  about the setup (a combination it changed), and every walk step with its lane and run outcome id, skipped ones too.
  A step's sidebar lists every edge in and out under More, the ones this run does not take marked as such.
- **Delivery branches.** CI wait off, draft first (no branch pipelines, or none ran on the push), the review gate's
  rating published before the checks on a resumed bug PR (and the hold when it cannot be), and the rules question
  round before implementation are steps in the data, so the explorer and the generated spine show them.
- **PR adoption (#12).** A PR found already open on resume is adopted as a draft (held until green) or as a ready PR,
  as `adoptOpenedPr` in `scripts/implement/lib/implement.mjs` does. A bug PR's rating is published first
  (`publishRatingOrHold`), and a rating that is not published holds the PR.

Out of scope: live board state (the page shows what a setup does, not where a card is now) and the per-stage
`councilIntercom` override.
