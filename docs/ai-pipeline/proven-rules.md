# Proven rules

**Who reads this:** the owner of a repository (B), and anyone running or changing the pipeline (C).

A few rules must never break: money, order and account states, permissions. For those, the pipeline can do better
than tests and a council's judgement: the owner states the rule in plain words, an agent writes it as a formal
statement that the owner reads back and approves, an agent proves the code keeps it, and a small trusted checker, not
a model, decides whether the proof holds (epic #48). The decision record of the spike that chose the approach per
language is [design/proven-rules/approach.md](../design/proven-rules/approach.md).

Everything on this page is off by default. While `rules.enabled` is `false`, no stage reads a rule, no rule file is
needed, and none of the commands below does anything but say so.

## What proven rules protect against

Proven rules catch the factory's own coding agents (the implementer, the fixers, the pair implementers) changing
important business behaviour by accident while they work on a ticket: a write of the guarded state from another file,
a refactor that moves or copies the guarded logic (the code the entry points run must be in the rule's area, so a later
edit of a helper they call runs the proof), a feature flag, setter, parameter or default that bypasses the rule, a
mapper, serializer or ORM that writes the state (AutoMapper's convention mapping, a serializer attribute such as
`[JsonInclude]`, `[JsonProperty]` or `[DataMember]` on the state or on the property exposing it, EF Core's
`ExecuteUpdate`, `Property(...)` or `Member(...)` `.CurrentValue`, and `SetValues`), a build-file edit that changes what ships, a test helper left in shipped code. The agents are fallible, not hostile, so the gate refuses the ordinary ways such a change is written and fails
closed where it cannot read something. It does not try to stop deliberate evasion. These are the documented limits:

1. Deliberate spellings no ticket leads to: names built at run time (`'set' + 'tle'`, `%c` formatting, escapes,
   look-alike characters), attributes named like keywords (`[@sealed]`), an app class named `Int32` or `String`, a
   method named `nameof`, a lone CR, U+0085, U+2028 or U+2029 before a C# `#if` (LF and CRLF files are read fully).
2. Run-time tricks in TypeScript: the global object reached through an alias, a parameter or a sloppy-mode `this`
   (`const g = globalThis; g.Error = ...`), a library global re-declared with `declare var`, implicit conversion hooks
   (`valueOf`, `toString`, `Symbol.toPrimitive`) planted on an object the class compares, stack depth or exception
   timing as an input,
   CommonJS duplicate declarations aside from the ones the one-declaration rule names, and code-runner tricks through
   `Object.entries`/`Object.values` (`Object.entries({ ...process })`), which read and are allowed.
3. Python: fake `int` subclasses with a lying `__eq__`, and one `spec` module per app.
4. Build hooks written to rewrite verified files before compilation: a sibling crate's `build.rs` or one at a custom
   `build =` path, a Gradle task in `build.gradle` (Groovy, not counted as an unread language), npm lifecycle scripts
   (`prepare`, `pre*`, `post*`, `install`), Python `setup.py` or an in-tree build backend, the app's own build targets
   packed into a `.nupkg` in an in-repository feed, `export-subst` or other git-attribute tricks, classes hidden in
   resources (`.dat`, a `.inc` compiled only under an environment condition), and an MSBuild `Import` conditioned on a
   variable the gate's own sandbox sets. The deployer's build is trusted to compile the checked-in sources as they are.
5. Trusted third parties: packages and the SDK from outside the repository (a TypeScript package whose function the
   guarded code calls only when the rule's `surface.json` lists it in `trustedPackages`; Node's built-in modules are
   refused), the toolchain, and the build machine's own environment (a `DefaultItemExcludes`, `TargetFramework` or `Configuration` the deployer sets outside the repository,
   a tsconfig with no ES library at all, `"lib": ["es5"]` alone or `noLib`).
6. Sandbox escapes and process tricks, and files the app writes at run time (the gate reads the checked-in sources).
7. The macOS local run: macOS has no sandbox the gate's Linux CI uses, so the isolation of the steps is CI's (`rules
   gate` on Linux). A local run on a Mac reads the same files and judges the same way while the rule's projects are
   one project. When they are more (eShop's Ordering rule loads the Ordering projects, their tests and what they
   reference), it fails closed: MSBuild's worker nodes and Roslyn's build host cannot reach their child processes inside
   `sandbox-exec`. Such a rule's gate runs in Linux CI.
8. Hygiene: dotnet's sockets in `/tmp/.dotnet` and `/private/tmp/<guid>` can outlive a step.
9. Writes through the database: raw SQL, a migration's data update, another ORM, an EF Core write that names neither
   the guarded member nor its entity's entry (a write through `EF.Property` in a `Where`, a `ChangeTracker.Entries()`
   entry with no entity type), one that picks the member through EF Core's metadata instead of its name in the code
   (`entry.Properties` or `entry.Members` matched by `Metadata.Name`, `CurrentValues[property]` with an `IProperty`,
   `Member(IPropertyBase)`), one through a property mapped under a string name unrelated to any member
   (`b.Property<Status>("State").HasField("_status")`, then `Property("State").CurrentValue = ...`), and EF Core
   restoring a row it reads (state that went through the entry points). The gate checks the code's transitions, not
   the rows.
10. Test code: Rust `#[cfg(test)]` code (the verified file's included) and Go `_test.go` files are trusted not to ship.
11. Domain events: in the argument of an event appended to the object's own list (a write-only sink such as eShop's
    `AddDomainEvent(new OrderStatusChangedToPaidDomainEvent(Id, OrderItems))`), the event's data is not read: `this`,
    the object's own fields and properties (a property's getter is not followed), any member named without a receiver
    (a `using static` import included), and the construction of a type of the app (its constructor is not read). Any
    call there is read as anywhere else, so a transition helper called in the argument is judged. An event whose
    constructor, or a getter of the object's own property, throws on a flag would decide whether the transition
    happens, and so would such a member in a `throw` expression inside the argument. The exemption covers the argument
    only: a helper that changes the status and builds the event is read like any other code, so what the event's data
    reads there (`Id` of the base class, `OrderItems`) fails closed. Keep the event's construction in the argument.
12. TypeScript packages at run time: the gate's export has no node_modules, so a guarded class whose code loads a
    package passes the surface and import checks (from `package-lock.json`) but its differential test cannot load the
    package yet. Only npm's `package-lock.json` is read: with yarn or pnpm a package resolves only when installed.
13. Serializers configured to write private members with no attribute on them (a contract resolver with non-public
    binding, Json.NET's `MemberSerialization.Fields`): the gate reads the attributes on the guarded state, not the
    serializer's settings.
14. A string the C-family or Python reader misreads: the deny patterns read the code without its string literals, so a
    literal read wrong that pairs up with a later run of quotes hides the code between them from those patterns. None
    is known in ordinary code (verbatim `@` strings, `$$` templates with a single brace and one-line raw strings ending
    in a backslash are read right since rounds 17 and 18), and a string the reader finds no end of is read as code.
15. A project path the redaction guard rewrites (a folder named like `Password=...` or like an AWS key ID) breaks the
    list of MSBuild files the restore reads, so that project's SDKs aren't fetched and the check fails closed.

What the check reads also refuses some ordinary code (listed under each rule below): the cost of a check that is sound
without types. Move such code out of the files the rule covers, or rename it.

## The rule store

The rules live in the repository, under `rules.dir` (default `rules/`), one file per rule. The story council
(`factory story write`), the question round before a ticket in an important area, and the pass over the existing
code (`factory rules discover`) all add to this one store, and every later step reads the rules from it.

```text
rules/
  RULE-1.md              the rule: front matter and the rule in plain words
  RULE-1/formal/         its formal statement, the files the statement imports, the prover's proofs
  RULE-1/pending/        a new formal statement waiting for the owner's approval, with its read-back
  RULE-1/adapter/        the rule's adapter for the differential tests (written outside a ticket's pull request)
  rules.lock             each formalised rule's approved statement hash and its locked adapter hash
  rejected.json          proposals the owner rejected, so they are not proposed again
  areas.json             the areas the codebase pass marked important
```

A rule file:

```markdown
---
id: RULE-1
title: A cancelled order never becomes paid or shipped
status: approved
area:
  - src/Ordering.Domain/AggregatesModel/OrderAggregate/Order.cs
source:
  kind: story-writing
  ref: SHOP-12
approvedBy: shop-owner
approvedAt: 2026-11-24
formal:
  tool: lean
  spec: Rule/Spec.lean
history:
  - at: 2026-11-24
    by: shop-owner
    change: approved the rule in the story review of SHOP-12
---

A cancelled order never becomes paid or shipped, and a paid or shipped order is never cancelled.
```

| Field | What it holds |
| --- | --- |
| `id` | `RULE-<n>`, the same as the file name. Business rules are `RULE-<n>`; the clean-code rules of the writers are `CC-<n>`, a different list |
| `title` | the rule in one line |
| the text after the front matter | the rule in plain words, as the owner approved it |
| `status` | `proposed`, `approved` or `retired` (below) |
| `area` | the files or globs the rule covers; a ticket that changes one of them is in the rule's area |
| `source` | where the rule came from: `kind` is `story-writing` (a story council), `question-round` (the question round on a ticket) or `codebase-pass` (`factory rules discover`), and `ref` the ticket or review issue |
| `approvedBy`, `approvedAt` | who approved the rule and when (an approved rule only) |
| `formal` | once formalised: `tool`, the proof tool, and `spec`, the path of the formal statement in the rule's `formal/` folder (such as `Rule/Spec.lean`). The hash of the approved version is in `rules.lock` |
| `history` | every change, each with `at`, `by` (who approved it) and `change` |
| `enforcedAt` | optional: the places (`file:line`) that enforce the rule today, from the codebase pass; writers and verifiers are told them |

| Status | Meaning |
| --- | --- |
| `proposed` | written by an agent (from a request, a ticket or the code), waiting for the owner's review |
| `approved` | the owner approved it: the pipeline holds the code to it |
| `retired` | no longer a rule; kept for its history |

A proposal the owner rejects is not kept as a rule file: it goes to `rejected.json`, with who rejected it and when,
so no step proposes it again.

### The check

`factory rules check` (and the tests, and the pipeline before it reads the store) fails, naming the file and the
problem, when:

- a rule file does not follow the schema above (a missing or misspelt field, a status that is not one of the three);
- two files use the same id;
- an approved rule's `area` names no file in the repository;
- an approved rule no longer matches its hashes in `rules.lock`: `hash` covers the statement file, every project file
  it imports and the toolchain pin; `adapterHash` covers the rule's adapter (for a native kernel, its locked check).
  Only the owner's approval of a new version changes either. A change to any of those files fails the check, naming the
  rule.

The rule gate runs the same check on every change, in CI and in the implement run, and adds what the change did since
it left the base branch: an approved or locked rule keeps its status, formal statement, approver, words, rule file and
every area entry, no rule becomes approved, and `rules.lock` keeps every entry. Deleting the lock or the store, moving
the store with `rules.dir`, retiring a rule, dropping its `formal:`, moving its area, or rewriting a statement together
with its lock entry each fails, naming the rule. The one way in is the owner's review: see
[Owner approvals reach the base branch](#owner-approvals-reach-the-base-branch).

## Formalising a rule

An approved rule with no formal statement, or one whose plain words changed since its statement was approved, is
formalised before anything is proved against it. The `rule-formaliser` agent (on its `models.agents` pool entry,
`opus` by default) writes, in the rule's `pending/` folder only:

- the statement in the rule's proof tool (for the Lean kernel: a model of the code, `Rule/Model.lean`, that copies its
  machine arithmetic, and the statements, `Rule/Spec.lean`), with every proof left open (`sorry`);
- `checks.txt`, the theorems a proof must establish, each against its statement (or its negation, for a rule that may
  be false as the code stands);
- `readback.json`, the statement read back in plain words, and every assumption it adds that the plain words do not
  state (a bound on an input, say), each with whether the code enforces it.

For a native verifier (verus, gobra, nagini, openjml) there is no model: the formaliser writes the statement over the
shipped code (`spec.rs`, `spec.go`, `spec.py` or `Spec.java`), the proofs file with every obligation left open (the
kernel's open word: `admit`, `assume`, `Assume`), and the rule's check in `adapter/` (the kernel's check files, such as
`check.rs` and `main.rs`, and `native.json` naming the one shipped file of the area the verifier checks), and
`state.json`, the state fields the rule guards (`[{"file", "symbol"}]`). The state fields are part of the statement's
closure and the check is hashed with it, so the owner approves all of them, and a change to any fails at the hash.

The harness checks what it wrote: the statement's dependencies read fail-closed (whole files, so a dependency split
across lines is found), no `sorry`, `axiom` or other escape hatch in the statement or the check, every required theorem
present with its proof open (Lean) or the proofs left open (native), a native check's files and `native.json` present
and naming a file of the rule's area, and every assumption the statement declares (`def A<n>`) listed in the read-back.
The toolchain pin is the harness's, not the agent's. A pending statement already written for the rule's current words
is kept from one review round to the next; a new draft would need a new review.

The owner approves the formal version as one item of the review of the step that brought the rule (the story review,
or the rules review of the codebase pass); there is no separate comment, label or approval command. The review's marker
carries the version shown: the hash of the rule's words, of its pending statement and of the check locked with it (a
native kernel's). An approval applies to exactly that version: the files are the ones the stage published with the
review, and when the marker no longer matches them nothing is applied and the next round asks again (a later draft
needs its own approval). A rule approved in one round while another item got a
Change is carried to the next round's marker without being asked again, and the final approval applies it. The
approval moves the pending statement into `formal/` (a native kernel's check into the rule's `adapter/`), records its
path in the rule file and the reviewed hash in `rules.lock`, and adds who approved which version to the rule's history. Until then the previously approved statement stays in place, and the
check keeps holding the code to it. Agents in later stages may add proofs and helper lemmas, which are outside the
hash, but a change to the statement or anything it imports fails the check until the owner approves it.

## The proof stage

Every approved formal statement is proved by an agent and accepted only by the tool's own checker, run by the harness.
It runs in two places: on a ticket whose change touches a rule's area (after the pair verifier, before the review),
and once for each rule a story council drafts, before the owner's review.

The stage is led by an orchestrator, like every stage: `stage-orchestrator` on `rules.orchestrator.model` (else
`orchestrator.model`) decides, with a written reason in the decision log, whether to prove the rule itself or send it
to the `rule-prover` agent (its `models.agents` entry, `opus` by default). The prover writes proofs and helper lemmas
only; each round the harness checks them, and the next round gets what the checker said. A proof that still passes
needs no agent at all.

**Not a council stage.** The pass is the checker's: no council sits, no clean-code seat is added, and no model's score
counts. For the Lean kernel the harness passes a rule only when every step passes, in this order, and names the first
that fails:

| Step | What it checks |
| --- | --- |
| snapshot | only `lean-toolchain`, `checks.txt` and `Rule/**` are taken from the formal folder; any other file there (a `Main.lean`, a `lakefile.toml`) is ignored |
| hash | the statement's closure and the rule's adapter against the approved hash in `rules.lock` on the base branch (the pending hash, for a story's rule) |
| trusted build | the locked statement files and the harness's checker `rulecheck`, built before any prover file is |
| prover build | the prover's files, built in a sandbox (writes only to its own folder, no network: `sandbox-exec` on macOS, bubblewrap on Linux; no sandbox, no build) |
| integrity | the trusted files are unchanged after the prover build |
| scan | no `declaration uses sorry` in the build output, an anonymous `example` included |
| rulecheck | the trusted program reads the built proofs as data: every required theorem has exactly its locked statement as its type, the locked modules are the trusted build's, no axiom is declared, and every declaration depends only on `propext`, `Classical.choice` and `Quot.sound` |
| kernel | the toolchain's `leanchecker` replays every module through Lean's kernel |

The toolchain runs from `rules.toolchains.lean` (elan's home, `~/.elan` by default), a trusted folder outside the
checkout; the gate refuses one inside it. The builds run the pinned toolchain's own `lake`, never elan's `lake` proxy,
which writes elan's settings file when it is missing (CI installs elan with no default toolchain, which writes none) and
fails in the sandbox, where the home is read-only.

What happens when no proof passes within `rules.maxProofRounds` rounds:

- **On a ticket**, the owner is asked: the escalation note `<KEY>-proofs.md` holds the open goal and the prover's last
  attempt, the ticket stops with `rule-unproved` and goes to Failed with its questions
  ([escalations](escalations.md)), and it does not move on, so it does not merge.
- **For a story council**, the result is `open` (or `refuted`, when the checker accepted a proof of the statement's
  negation, with the prover's counterexample in plain words). Neither escalates: both are items of the story's review.

Every round is in `.factory/metrics/proof-rounds.jsonl` (rule, round, who proved it and on which pool entry, the
result, the time), the agents' cost in the usage records, so the retro and the scorecard see the stage.

## The question round

Before a ticket is implemented (`implement run`), when the files it names, or once it is planned the files its plan
owns, fall in an area that has approved rules or that the codebase pass marked important, and the ticket has no approved story review for its current text, it runs the
[story council](story-writing.md) in review mode: the council reviews the story as written (it stays yours), and the
writer works out the rules it touches. The one review asks, for every approved rule of the area, "does this ticket keep
it as it is, or change it?" (Approve keeps it; Change, with your words, makes them the rule's new version and its formal
statement is redone), and proposes at most `rules.questionRound.maxQuestions` new rules (an approved one joins the
store with the ticket as its source). Meanwhile the ticket is skipped and its card waits in Backlog with `needs-human`;
an unanswered review is not asked again. Once the review is approved, the next run implements it. A kept rule that has
no formal statement of its current words (approved before it was formalised, or its words changed in a review) is
formalised in that round, and the review shows its statement to approve.

The files the round works from are the paths the ticket's text names and, once it is planned, the files its plan owns.
When neither names a file, the files are unknown and the round fails closed: before the plan it waits for the plan, and
with a plan that names none every approved rule and important area counts as the ticket's.

### Owner approvals reach the base branch

A stage that proposes rules (the story stage, the codebase pass, an adapter's change) publishes the reviewed rules'
files with its review: one commit on top of the base branch, pushed to `rules/proposals/<ref>`, which the review's
marker names. `board resolve-check` applies the owner's answers on the base branch, never in the checkout it runs in: in
a worktree of the base branch with the published files, it commits the store's changes to `rules/review/<ref>-r<round>`
and pushes them as the publisher the delivery uses (the pipeline's PR bot where it is set up), so the push itself starts
the branch's CI. Its reply on the review issue names that branch and records the versions approved
(`<!-- rules-approved: ... -->`: each rule's words hash, its lock entry's hashes and, for an adapter, the verdict of the
council that reviewed it); every lock entry and rule file it writes names that issue (`review`). Then the factory opens
the branch's pull request to the base branch through its own delivery, as it opens every pipeline pull request
(`deliverFinished`: its CI proven first, with no fixing round, so a red branch opens no pull request; a draft, marked
ready when its checks are green, where the push runs no pipeline). The owner reviews once, on the issue: nobody opens
the pull request by hand, and the guard on pull requests (owner requirement C16) lists this as a caller of the shared
delivery. That pull request goes through the rule gate like any other: the gate admits a
lock entry the base branch lacks or holds another version of only when the named issue holds the record, posted by a
trusted author, with exactly that entry's hashes, its version and the rule's words. Without the record, with it posted
by anyone else, or with the entry edited, the same pull request fails the rule check.

Every lock change is a new version (a new statement, or an adapter the owner approved for it), and the record names the
version it brings. The gate admits an entry only when it is newer than the one at the change's fork point, and refuses
one that is not newer than the base branch's current entry. So an earlier approval, still on its review issue, cannot
bring back a version the owner has since replaced (a ticket that restores an old rules folder fails), and of two reviews
forked from the same version only the first to merge lands; the second fails until it takes the base. A rule's new
words are admitted only from a record made at a version no older than the fork point's.

The record is the gate's trust root, so a dedicated account posts it. `board resolve-check` posts it as a comment of its
own, as the delivery's publisher: the pipeline's PR bot where it is set up (on GitHub, the app's `<app>[bot]` login). The
gate trusts only the accounts `rules.approvals.trustedAuthors` names, read from the base branch. That list is empty by
default, so no approval is admitted until it names the account the records are posted as. The shared CI account
(`github-actions[bot]`) is never trusted, even named there, because every workflow posts as it. Every other text the
factory writes to a tracker, a code host or a notification sink (an agent's finding, a review round, a pull request's
description) has its approval markers broken on the way out, so text an agent wrote is never read as a record, even
posted as the bot. The gate reads the record with the tracker's own access (the
GitHub Actions gate job passes its token; on another CI system the job needs the tracker's token, and without it the
gate fails closed, naming the review it cannot read). A push that fails records nothing: the review stays open and says
why.

The resolve job's identity decides whether the branch's CI runs (and, on GitLab, Azure DevOps or Jira, the approval
record is posted by the tracker's own configured account: name that account, and let nothing else post as it):

- **GitHub Actions** (`board-escalation-resolve.yml`): `contents: write` for the push and `pull-requests: write` for
  the pull request, and the pipeline's PR bot from the repository secrets `PIPELINE_BOT_APP_ID` and
  `PIPELINE_BOT_PRIVATE_KEY` ([setup](setup.md)). The bot also posts the approval record: name its login (`<app>[bot]`)
  in `rules.approvals.trustedAuthors`. Without the bot the job would push and post as `github.token`, the shared
  `github-actions[bot]` account: the gate never trusts its record, its push starts no workflow, and GitHub refuses its
  pull request unless the repository lets Actions create them. So the job applies no review that carries rules: it
  replies "Review not applied here" and the review stays open. Then run `factory board resolve-check <issue>` on a
  machine logged in as an account `rules.approvals.trustedAuthors` names.
- **GitLab and Azure DevOps** (the scheduled tracker job, `factory automations`): the host's bot token
  (`host.bot.token`, a CI/CD variable or pipeline secret), which pushes the branch and opens the merge or pull request
  as the bot. It needs the rights to push a branch, open a merge or pull request and read its pipelines: on GitLab a
  project or group access token with the Developer role and the `api` and `write_repository` scopes; on Azure DevOps a
  personal access token with Code (Read & write) and Build (Read). The job's own credential (`CI_JOB_TOKEN`,
  `System.AccessToken`) cannot push on a default project, so without `host.bot.token` the push fails and the review
  stays open, saying why.

A model rule's new adapter is admitted only
when the record also carries the passing verdict of test automation's council, so an adapter no council reviewed
cannot be locked by the owner's approval alone. Before the council sees a round's adapter, the stage runs it as the gate
does (the rule's check, which builds `lean/Main.lean` with the pinned Lean, then the differential test); an adapter that
does not build or whose cases disagree goes back to its writer with the gate's words, and one that never runs is not put
up for the owner's review.

A new rule proved on a model is approved before its differential-test adapter exists: test automation writes that
adapter, for its own review, when a ticket first touches the rule's area. Until it lands the rule's adapter is pending
(its lock entry holds no adapter hash and the checkout has no adapter). The approval's pull request, and any change to
the store alone, pass on the rule's proof, with `the differential-test adapter is pending` in the report; a change that
edits application code in the rule's area fails until the adapter's review brings it, as a ticket waits (F5). An adapter
the base branch approved and the change deleted is not pending: it fails at the hash.

Every agent of the ticket gets the area's approved rules beside the owner's decisions (`rules.md` next to the cached
ticket, read with `decisions.md`): the implement orchestrator names them, with where they are enforced, in each
writer's guidance, the verifiers' tasks list them, and a change that breaks one is a blocking acceptance finding.

## The pass over the existing code

`factory rules discover [--area <path>]` proposes rules for the code that matters most today. The `rule-discoverer`
agent (read-only, on its `models.agents` entry) finds the important areas (money, order or account states, permissions,
data that must not be lost) with graphify and the language-server tools, and for each area proposes at most
`rules.discover.maxRulesPerArea` rules, each with its evidence: the code lines that enforce it today and the tests that
check it. It also lists every disagreement with both places: a rule enforced in one place but not another, and code and
tests that disagree. With `--area` it looks only there, and the harness drops anything outside it.

The harness never proposes a rule the store already has or the owner rejected before. It marks the areas important
(`areas.json`, for the question round), writes the rules as `proposed` (source `codebase-pass`), formalises and tries to
prove each where the stack has a proof kernel, and opens a review issue with one owner review comment (kind
`rules-review`): one Approve / Change / Reject item per rule. Every proposal carries the warning that a rule read from
the current code describes what the code does, not what it should do, so a bug in the code becomes a wrong rule unless
the owner catches it. On `board resolve-check`, approved and changed rules (in the owner's words) become `approved`
with the owner and the date, rejected ones go to `rejected.json`, all on the review's pull request to the base branch
(see [Owner approvals reach the base branch](#owner-approvals-reach-the-base-branch)), and the review issue is closed.

## Differential tests

Where the proof is about a model of the code, not the code itself (the Lean kernel), differential tests tie the two
together: the same inputs go through the application's code and through the compiled model, and the answers must be the
same. A rule's differential test runs `rules.differentialTests.inputs` random cases and the rule's boundary cases, on
every change to its area, with a printed seed. The default is 100,000, not the 10,000 GEN-26 first named: the spike's
hardest planted bug showed once in 3,195 random cases, so 10,000 cases miss it 4.4% of the time and 100,000 with odds
below one in 10^13, for about a second more per run ([the measurement](../design/proven-rules/approach.md)). The count
comes from the base branch's settings, and a run with no random case does not count, whatever boundary cases it has.
Each side (the compiled model, the code's adapter) gets the cases on its stdin, which is then closed, and has
`rules.differentialTests.timeoutSec` (900 seconds, from the base branch) to answer them all: a side still running then
is killed and the test fails.

### The adapter contract

Both sides, the model binary and the application's adapter, follow one contract, the same in every pack:

- cases come as JSON lines on stdin: `{"id": <id>, "ops": [{"op": "<name>", "args": [...]}, ...]}`;
- the side writes exactly one line per case on stdout, in order: `{"id": <id>, "out": <any JSON>}`, or
  `{"id": <id>, "error": "<why>"}` for a case it cannot run (never a dropped case);
- a run counts only when it exits 0 and answers every case exactly once, each answer an object with its own `out`
  (JSON `null` is an answer; a missing `out` never agrees with another missing one), without an error; a run with no
  case at all fails;
- answers are compared as JSON values that lose nothing: object keys in any order, arrays in order, any valid JSON
  string (every escape, `\u0000` included), and every number by its exact decimal value, whatever its digits or
  exponent (`1`, `1.0` and `10e-1` are one value; `9007199254740993` is not `9007199254740992`, nor
  `1e9007199254740993` `1e9007199254740992`). A mismatch reports both answers as they were written.

The case generator (seeded, from the adapter's `cases.json`: the operations and their argument ranges, limits included),
the runner that holds both sides to the contract, and the comparison that names the first differing input are the
harness's, shared by every pack. A pack provides only how its adapter is restored, built and run (`packs/<id>/rules.json`
`adapter`), always from the gate's work folder outside the checkout, so the repository's own build files
(`global.json`, `nuget.config`, `Directory.Build.props`) do not apply. The code side runs the change's code, so its
build and its run are sandboxed ([what the gate runs, and where](#what-the-gate-runs-and-where)); the model side, the
contract and the comparison stay in the gate.

A rule's adapter (`rules/RULE-<n>/adapter/`) holds `lean/Main.lean` (the model binary, importing only the locked
model), the pack's code side (for dotnet: the pack's template `code/Program.cs` and `code/Adapter.csproj`, and the
rule's `code/Ops.cs`, which runs a case through the application's own entry points), `cases.json` and
`boundary-cases.jsonl`. The test automation agent writes it in its own change, on the branch `rules/<RULE>-adapter`,
outside any ticket's pull request (`factory rules adapter <RULE>`, or the proof stage when a model rule has none), and
the test automation council reviews it (feature verification's own council round: its verdict contract, adjudication,
memory and intercom, its clean-code seat included). Every proof of the rule trusts the adapter, so the owner approves
it like the statement: the adapter's files are published and a rules review asks for that exact adapter (its hash), with
the same Approve item, the same apply on the base branch and the same approval record. The approval writes its hash
(`adapterHash`) into the rule's lock entry on the review's branch; until its pull request merges, the rule's gates fail
at the hash and the ticket waits, and the writer does not run again while the review is open. Any other change to a locked
adapter, a ticket's pull request that edits the adapter and the lock together included, fails the gate.

## The rule gate in CI

`factory rules gate --base <ref>` is the one gate CI and the implement run use. The base branch is the authority: the
gate runs when `rules.enabled` is on at the base or in the change, and it checks every rule approved and formalised (or
locked) on the base branch, with the base branch's metadata (status, formal statement, area joined with the change's),
whatever the change did to the rule file, the rules folder or the setting, plus the change's own approved rules. A rule
is checked when the change touches its area, its rule file or anything in its folder (an edit only to its statement or
adapter is checked, and fails at the hash). For each, its kernel checks its proofs against the base branch's approved
hash and, for a model, the differential test runs; a failure exits 1 and names the rule and a failing input (for a
native verifier, the obligation that fails: its file, line and clause). Every other rule of the base branch runs its
surface check alone (no proof: a writer outside its area still fails it), the rule check (above) runs on every change
first, and a change that edits what only the owner's review changes fails it. So the code a rule's entry points run is
in the rule's area (the area rule, round 14, SOL-59): the surface check fails when that code reaches a file outside the
area (a helper the entry points call, a constant or enum of another file in C#), naming the file and the calls that
reach it, and the owner widens the area once; a later change to that file then runs the rule's proof and differential
test.

Every input that decides the result comes from the base branch or the factory's install, never the change: the rules,
the lock, and all of the base branch's `.factory/config.json` over the factory's defaults (`trustedConfig`; among them
`rules.differentialTests.inputs`, `rules.toolchains.*`, `rules.approvals.trustedAuthors`, the tracker the owner's
approval records are read from, the project's languages that choose a rule's pack, and the `lsp` settings the surface
check starts its language server with: the servers with their arguments, and the load and prepare timeouts). A custom
tracker's command runs from a fresh export of the base branch, so a script the change brings never answers for the
owner. Each pack's pinned rule tooling (the typescript pack's
compiler, language server and fast-check, from `rules.toolchains.typescript`, never the checkout's `node_modules`). A
language server whose command or arguments name a file inside the checkout (a script the change could ship, or the
checkout's `node_modules/.bin`) is refused wherever it is named, and the surface check fails closed; CI installs each
server outside the checkout (`packs/<id>/lsp.json` `ci`). The ticket's proof stage runs the checker and the
differential test with these same settings (one trusted configuration, `trustedConfig`, for CI and the ticket).

The gate reads each rule's files from a fresh export of the commit under test, its own for each rule: a detached
worktree of the checkout as it was before any of the change's code ran (the commit, with any uncommitted file), checked
out with no hook of the repository running. Nothing a rule's run did to the checkout, or to another rule's export,
reaches the files the next rule is judged on: right before a rule's files are read, and again after its verdict, every
file of its export is hashed again from its bytes (no filter, no stat cache) and compared with the commit, and any file
added, removed or changed fails the rule at the `export` step.

The gate fails closed everywhere a result is missing or unknown: only a check that passed as a whole proves (a Lean
rulecheck failure, such as a declared axiom, leaves the rule open even when every required theorem was accepted), a
checker that cannot run (a missing toolchain) fails its rule naming why, a model rule whose differential test did not
run fails, a rule with no checkable statement fails, a `--base` that does not resolve fails (where the rules are on or a
store exists: the gate can tell neither what changed nor what is approved, and never falls back to another branch or to
the change's own lock; an explicit `--base`, as CI passes it, fails whatever the change did to the store or the switch,
and CI's fetch of the base branch fails the job when it cannot fetch), a git command that fails (listing the change, reading the base branch's store) fails the gate
naming it, never reading as an untouched area or an empty store, and the command exits 0 only for passed, nothing to
run, or off. The gate lists a change's files with `git diff --no-renames -z`, so a file moved out of a rule's area is
listed under its old path too and selects the rule, and a path git would quote (spaces, non-ASCII) is read as it is; the
ticket's proof stage lists them the same way, and every other list the gate reads from git is NUL-separated too. The shared cheat
scan matches
each escape hatch in any case, qualified or not, and with any `_` suffix (`@SkipEsc`, `assume_redundantly`), plus a
kernel's own patterns (Gobra's `decreases _`, a termination measure only assumed).

Checks that match how a cheat is spelled lose to how the compiler reads it (Java decodes `\uXXXX` before it lexes,
Python reads names in NFKC, C# and JavaScript accept escaped names). So the gate first runs a lexical gate on every file
a rule's verdict reads (its area, the verified and shipped code, its statement, proofs and check): outside string
literals the code is plain ASCII with no escape sequence, in every language, and Java has no unicode escape anywhere
(`scripts/rules/lib/lexical.mjs`). JML's and Gobra's annotation comments count as code; strings and plain comments may
hold anything. Lean is left to its own checks on the compiled proofs. After that no spelling can mean another word to
the compiler than to the gate.

The cheat and refusal checks then read the language's own parse, not patterns (`scripts/rules/lib/parsed.mjs`): Python's
`ast` (with the Nagini toolchain's Python), `go/parser` and `go/types` (a small helper built with the runner's Go), and
javac's tree (the runner's JDK; OpenJML's patched JDK cannot run it). The parse finds recursion, loops without a
termination measure, catches of what ends a function that never returns, Python's dynamic code and source encoding,
OpenJML's in-file annotations whatever their spacing (`@org.jmlspecs.annotation. CodeBigintMath`), and every
defined integer type in the verified Go file. It also refuses what a verifier assumes without reading: a Java `native`
or bodyless method and a class that is not `final` in the shipped code, a Go function without a body, a `//go:`
directive or `import "C"` in the verified file; and arithmetic a verifier models otherwise than the code runs: Python's
`//`, `%` and `divmod` by anything but a positive integer literal (Nagini divides like Viper, Euclidean, where Python
floors), and any dunder attribute in the verified file (`(7).__floordiv__(n)` is the same operation by another name).
The other operations the audit tried (true division, floats, shifts, powers and the `operator` module in Python,
floats, `Math.floorDiv`, `Math.floorMod` and the unsigned divisions in Java, `div_euclid`, `rem_euclid`, `checked_div`
and `wrapping_div` in Rust) the verifiers check themselves, each with a planted-bug test. Files beside the
verified code that the build or the import would use with it or in its place fail too: Go assembly, C and object files
in its package, a Python extension module, package folder or bytecode file of its name, a Rust crate's build script.
The statement the verified code imports when it runs (`spec.py`, `spec.rs`, `Spec.java`) is the approved one: the
approval writes a copy beside the verified file, which must equal the approved statement byte for byte, and no other
module of that name may exist in the app's sources (outside the rule store), since the import could resolve to it. Two
native Python or Java rules in one app therefore cannot both ship a statement module, until they share one.
The verified Python module's own import name resolves to one file: the path can change at run time, so its dotted path
under any other folder (`vendor/src/order/code.py`), a module file of a parent package's name (`src/order.py`, which
Python takes over the namespace folder `src/order/`), and a parent package's `__init__.py` under any other folder
(`vendor/src/order/__init__.py`, which could set `code` itself) fail the rule, and so does any compiled file. In its
own place, an ancestor package's `__init__.py` binds no name of the path and defines no `__getattr__` (round 13, R13-9:
`from src.order import orders as code`, a compatibility alias a refactor left, gave callers the unverified copy). These
file checks (and the build's: Go assembly, a Rust build script) run on every change while the rule exists, like the
compiled-code check, not only when the rule is proved (round 8, C7-A': a change outside the area committed them).
Each kernel's refusals are one list (`kernels.mjs`: its cheat words and `PARSED`), which the prover's and the
formaliser's tasks repeat. The word lists stay for what lives in comments (JML, Gobra's ghost code), read after the
lexical gate. A file a parser cannot read, or a parser that is missing, fails closed (`rules.parseTimeoutSec` bounds
each parse). The parsers' own Go, JDK and Python are trusted by their content as `install-toolchains` recorded them
(below): one changed since, or never recorded, fails closed before it runs. Comments are found
by a lexer that knows each language's literals (raw strings, Java text blocks, C# interpolated and verbatim strings,
Python f-strings, Go raw strings, Rust lifetimes), and a source file with a UTF-16 byte-order mark is read in that
encoding.

Every CI template has the job (GitHub Actions `proven-rules` in `factory-rule-gate.yml`, GitLab `factory-proven-rules`,
Azure `proven_rules`, and the shared script's `proven-rules` job for Jenkins, CircleCI and Bitbucket). It always runs:
the gate decides whether there is anything to check, never the pull request's own files. Its engine is the factory
version the base branch pins (`.factory/factory.json` read from the base), never the pull request's own pin, as the
review quorum runs the base branch's copy: a pull request cannot choose the code that judges it. `factory rules
install-toolchains --base <ref>` installs what the rules the gate checks need (the gate's own selection): each kernel's
toolchain under its `rules.toolchains.<kernel>` folder, every version the rules pin in its own folder (Lean's elan holds
them all; the Verus release and its Rust toolchain, the Gobra wrapper and image, a Nagini virtual environment and the
OpenJML release each under `<home>/<pin>`, where the gate looks for a rule's pin), the sandbox (bubblewrap), each pack's
rule tooling and a native pack's language server. Every version it installs is the one the base branch pins (each
rule's pin file read from the base; a rule the base does not have yet gets the engine's own pin of its kernel), never a
pin file of the change. A change that edits its rule's pin installs nothing of its own and fails at the hash. Before any
install line runs, every toolchain folder already there that a line would run from must match its content record; one
changed since, or never recorded, stops the install and says to remove it. It also records the tools the gate's parsers
run with (the system's Go, JDK and Python, Nagini's Python) in the parsers' folder (`rules.toolchains.parsers`, by
default `~/.factory-parsers`), where the Go helper is built and checked by its sha-256 each time it is reused.

The implement run's proof stage runs the same gate on the ticket's change and records the result: the pull request's
description lists every rule the change touches with its proof and differential-test results. A rule gate that fails
in CI on a pull request the councils passed is recorded as a miss of the seated members (`council-findings.jsonl`),
like any red CI check.

### Computed and reflective writes

A write the language server cannot place names no field (`o[key] = v`, `Object.assign(o, data)`, `setattr(o, name,
v)`, `field.SetValue(o, v)`, `reflect.ValueOf(o)`), so the surface check searches every file of the pack's languages
for it. A reflective API is found by what each reference resolves to, never by its spelling
(`scripts/rules/lib/reflective.mjs`, `packs/<id>/rules.json` `surface.reflective`). How such a write is judged depends
on whether the language enforces its types when the code runs.

**TypeScript, JavaScript and Python: by name.** Neither enforces a declared type at run time (a guarded object flows
into a look-alike interface, a JSDoc type, a `Protocol` or a cast without an error), so no write is judged by its
receiver. Outside the verified file (for a model rule, outside the state's own files), in every source file of the
language in the app (the pack's test files and the rule store's own folders aside), each of these fails, with a problem
that names the rule, the file and the construct:

1. *The reserved-name rule.* The guarded field names, and every name the verified file defines (its classes, functions,
   module variables, class members and instance fields), are reserved: any store or delete of a property by that name
   fails, whatever the receiver: an assignment, an augmented one, a `for`/`for…of`/`for…in` target, a destructuring
   target, a `with` block, `setattr` or `delattr` with that name. `t.status = 'closed'` on an unrelated `Ticket` fails,
   as does `code.helper = other`.
2. *The dynamic-store rule.* A computed or dynamic store fails anywhere: `o[key] = v` with a key that is no literal,
   `Object.assign`, `Object.defineProperty` and every `Reflect` member (by any name they resolve through), a computed
   lookup on the global object, `Object` or `Reflect` passed on as a value, `setattr`, `delattr` or `getattr` with a
   computed name, and `setattr` taken as a value.
3. *The dunder rule.* Any dunder attribute fails (`x.__code__`, `Order.__init__(order)`, `(7).__floordiv__(n)`,
   `__dict__`, `__class__`), and so does a literal dunder name given to `getattr`, `setattr`, `delattr` or `hasattr`,
   except `__name__`, `__file__`, `__doc__` and `__all__`. In Python a string that holds one fails too (`"0.__dict__"`),
   and so does a piece that can build one where strings are built at run time (a literal starting or ending with `_`
   in `+`, `%`, `*`, an f-string or a string method's call: `"_" + "_dict__"`, `"_".join(...)`), and `chr`
   (characters from numbers).
4. *The verified-name rule.* A method of the verified code that writes the guarded state (directly or through another)
   may only be called directly (`o.pay()`), never taken as a value (`f = o.pay`, `const { pay } = o`), and a call of it
   must resolve to its declaration in the verified file.
5. *The code-runner rule.* Code the check cannot read fails, by what it resolves to: TypeScript's `eval`, `Function`
   and `createRequire` by any route, the library functions that take a member by its name as a string or reach the
   prototype (`Object.getOwnPropertyDescriptor`, `getOwnPropertyDescriptors`, `getPrototypeOf` and `setPrototypeOf`:
   round 9, R9-CC-1), `.constructor`, `prototype`, `__proto__`, `__defineGetter__` and its kin, a computed
   member of a module, any load of `node:vm`, `module`, `worker_threads`, `inspector` or `child_process` (an import, an
   export from, `import x = require(...)`, `require()` or `import()`: one reader of loads, `loads.mjs` `loadOf`), and
   CommonJS's loader under another name (`require` other than called on a literal, `module` other than `module.exports`,
   a shorthand `{ require }`, module-level `arguments`, which is the module wrapper's, and `mainModule`, `binding`,
   `_linkedBinding` or `dlopen` on any receiver, `{ process }` copied). A member is read the same way wherever it is named
   (round 8, R8-CC-1: one reader, `reflective.mjs` `memberOf`): an access, an element access by a literal key, and a
   destructuring (`const { constructor: F } = fn`, a parameter's pattern, an assignment pattern). Outside the state's
   own files a member read by a key that is neither a literal nor a number by its form (`fn[k]`) fails: it can name
   `constructor` (the computed-member rule). A number by its form is whatever flows in (round 9, R9-CC-2: a key the
   checker typed as a number was the string `'constructor'` at run time): a numeric literal, the counter of a `for`
   loop (declared with `let` or `const` in its initialiser from such a number, and changed only by `++`, `--` or `+=` /
   `-=` one), and arithmetic or a unary `+`, `-` or `~` over those (`xs[i]`, `xs[i + 1]` in the loop pass). Python's
   `exec`, `eval`, `compile`, `globals`, `locals`, `vars`, `breakpoint`, `__import__`, `__builtins__`. Names are matched
   as code: a string that spells one (`MODES = ["compile"]`) is not a use.

Round 6 leans on what each language enforces, not on lists of bad names (the owner's ruling):

- *Python imports and attributes from an allow-list.* A file outside the verified one imports only the standard-library
  modules `packs/python/rules.json` lists (`surface.reflective.imports.attributes`), the app's own modules and the
  dependencies `pyproject.toml` or a `requirements*.txt` declares. Every listed module has the only attributes a file may
  use (round 7, the owner's ruling): nothing that evaluates or resolves a string or stores an attribute by name is on
  them (`typing.get_type_hints`, `string.Formatter`, `logging.config`, `argparse`, `functools.wraps` and
  `update_wrapper`, `operator.attrgetter`, `sys.modules`, `settrace`), and a submodule is listed by its dotted name
  (`os.path`, `collections.abc`) or not at all; `gc`, `inspect`, `timeit`, `pickle`, `importlib` and `types` are not
  listed. A module's attribute is never stored or deleted, a module is never taken as a value, and a read-only one
  (`sys.path`) is only read in place (subscripted, compared, iterated): copying it to another name (`p = sys.path`,
  `from sys import path`) fails like writing it. A frame or traceback attribute fails (`f_globals`, `tb_frame`, ...).
  Third-party dependencies are trusted like the toolchain: a declared package that runs code passed to it is the app's
  choice, and a known limit.
- *Python names the verified file binds are reserved.* Its imports too (`CANCELLED`, `PAID`, `step_spec` from its
  statement), and every name the statement's run-time copy defines: no store, delete, getattr, setattr or delattr of
  one, and no class member named like a guarded field (`@property def status`), wherever it is.
- *No subclass of what the rule reads, and no value that lies.* A Python class may not be based on (or take as its
  metaclass) a class the verified file defines or imports, or a scalar, enum or numeric type (`int`, `bool`, `float`,
  `str`, `bytes`, `Enum`, `IntEnum`, `IntFlag`, `Decimal`, `Fraction`, `numbers.*`: an `IntEnum` whose `__eq__` lies
  passed the verifier), however it is imported (`from enum import IntEnum as IE`), nor alias one. No class is made by a
  call from a dict of names (round 8, R8-1 and SOL-33: `enum.IntEnum("S", {...})`, `abc.ABCMeta(...)`, `[type][0](...)`,
  `type(int)(...)`): the pack's `makers` and `enums` (`type`, `ABCMeta`, the enum types) fail by the name a name or an
  attribute ends in, whatever module it comes from (round 9, R9-CC-3: a maker an app module imported and re-exported
  passed), but a metaclass as a class statement's `metaclass=` keyword and `type` called on one argument and compared
  (`type(x) is int`). And every parameter of every function of the verified file, whatever its type (a scalar, a class
  the file defines), keyword-only and positional-only ones too, has a plain-name annotation and the function checks its
  exact type first (`if type(s) is not int: raise Exception(...)`, the type-guard rule), with only its docstring and its
  contract calls (`Requires`, `Ensures`, `Exsures`) before the checks. A string annotation (`'int'`), `Annotated[int,
  0]`, `builtins.bool`, an alias (`B = bool`), an imported name, a builtin the file rebinds, `*args`, `**kwargs` and a
  lambda fail (round 9, R9-1, SOL-40, C9-2: Nagini read `'int'` as `int` and proved the step without its guard). Nagini
  proves the guarded function with `Exsures(Exception, not (type(s) is int and ...))`, the rule's link check requires
  those exact types, and at run time a value of any other class is refused before the verified code reads it. Since
  round 10 a method checks its own `self` (or `cls`) against its class too (`if type(self) is not Order: raise ...`),
  and a contract call ahead of the checks, which runs when the code runs, reads only plain names, literals,
  comparisons, `not`, `and` and `or` over those, `Result()`, `Old(x)`, `type(x)` and the statement's functions
  (`Ensures(print(s) is None)` ran a value's `__repr__` before its check). The builtin rule: the verified file binds no
  builtin's name, wherever (a parameter `int: type = str` made the guard `type(s) is not int` read the parameter, a
  module `type = ...` made every guard a no-op), and takes `staticmethod` and `classmethod` only as bare decorators (an
  alias `@sm` or `@builtins.staticmethod` exempted an instance method's first parameter). A dunder name is refused like a dunder attribute (`__path__`, `__spec__`: a package that
  changes its own search path). Outside the verified file a class defines only the dunder methods and attributes the pack lists
  (`surface.reflective.defines`: `__init__`, `__repr__`, `__enter__`, `__iter__`, ...): no comparison, hash, conversion,
  copy (`__reduce__`) or attribute hook, so no object passed to the verified code lies about what it is (round 7,
  SOL-28). The verified file marks a class that holds the guarded state `@final`. A TypeScript class may not `extends`
  a class the state's files define, or a base that is no name.
- *TypeScript's guarded state is ES `#private`.* The guarded fields, and every member of their class, static or
  instance (a method, an accessor, a property, one stored on `this`), but the rule's entry points (`surface.json`
  `entryPoints`, the members the adapter calls, each by its name, kind and exact parameter list: `pay()` an instance
  member, `get status()` a getter, `static make()` a static one, `constructor()` or the class's name the constructor
  only; no setter is an entry point), are `#private` (`surface.json` names `#status`),
  whatever their body does (round 7, SOL-27: a writer through `const self = this`, or a static one writing another
  order, was called by a computed name; round 9, SOL-36: a `static pay(o)` was exempt by its name), so the JavaScript
  runtime itself refuses every access from outside: a `Proxy`, a subclass, a descriptor or a computed name reaches no
  private member. Nothing carries that access out of the class (round 8, SOL-32, the closure rule): no static block, no
  function or class made inside a member that uses a `#private` name (a closure an entry point returns or hands to a
  callback), and no `#private` method taken other than as a direct call. Nothing in the class runs later (round 9,
  SOL-37, the synchronous rule: an async `cancel` wrote `#status` after its first `await`, after the adapter had read
  the status): no async function, generator, `await` or `yield` in it, since the model is synchronous. And an entry
  point reads only what the adapter passes (the input rule; round 10, SOL-41: `pay(force)`, `arguments.length`,
  `other.#status`, a `set status(v)` beside the getter entry and a module `let force` each passed while the adapter
  called `pay()`): its parameters are exactly those its entry names, plain names (no default, optional, rest or
  destructured one), the constructor's too, and no `#private` name is read on any object but `this` (`#status in
  other` included). What its code reads is an allow-list (round 11, R11-1, SOL-44 and C11-2: a list of mutable state to
  refuse missed `this.force`, a property of a function or class of the state's file, `hook.force` and `Order.force`,
  and an imported object, each set by another file while the gate said proved). In the guarded class, and in each
  function and class it calls or constructs, in whichever file of the app it is (read the same way, in turn; round 13,
  SOL-57: `isEnabled('reopen-cancelled')`, a feature flag another file held, turned the rule off while the gate said
  proved), a name is read only as a parameter or a local, a `#private` member of `this` or a method (called) or getter
  of the class through `this`, in an instance member (round 13, C13-1: in a static member `this` is the class, state
  every caller shares), a module constant of the code's file holding a primitive literal (and `undefined`, `NaN`,
  `Infinity`), a function of that file called, a class of it constructed or its static method called, an app function
  imported and called (read in turn, by its file's real path: round 14, R14-CC-1, a workspace package linked into
  node_modules with tsconfig's `preserveSymlinks`), a package's function called when the rule's `surface.json` lists
  the package in `trustedPackages` (round 14, SOL-62: the owner trusts each, so a feature-flag SDK is no more trusted
  than a flag), or a library error constructed (`new Error(...)`); a function of Node's built-in modules (`node:fs`,
  `node:os`: round 14, acceptance D) and one only a declaration file describes fail;
  and no member of any value but `this` is read, by an access, a destructuring, `in`, a for-of or for-in, or a spread
  (round 12, SOL-48: an error the class threw and kept in `#last` came back with `force` set by the code that caught it;
  round 13, R13-1a: `const { allowAfterCancel } = event` read what a listener set). A problem in called code names the
  calls that reach it (`Order -> allowReopen -> isEnabled`). A function or class called or constructed, and the guarded
  class itself, is declared once, never assigned and never written a member of by its file (round 12, R12-1 and C12-3:
  `forced = () => true`, a second `function forced` in a CommonJS file and `Order = c` each ran another body than the
  one read; round 13, R13-2: a test stub left in the state file, `PaymentPolicy.allowsPayAfterCancel = () => true`). A destructuring shorthand's name and default are reads, and so is an instantiation expression's
  (`pick<T>`) (round 12, R12-CC-1). Anything else fails: `this.x` of no such member, a member of a value (`e.force`,
  `this.#last.force`, `s.length`), a member of a function or class, any other module binding, an imported binding read
  as a value, a global (`globalThis`, `Date`, `Math`, `process`, one an app's `.d.ts` declares), `arguments`, `this`
  passed on or in a function that is no method, `super`, `new.target`, a decorator, a base class. In every file of the
  app, a write of a global binding or of a member of one fails (round 12, SOL-49, the global rule: `Error = ...` in any
  file replaced the error the rule lets the class construct; `globalThis.x = ...`, `Math.max = ...`, an undeclared name;
  CommonJS's `module.exports` and `exports` are the module's own).
  `surface.json` is part of the locked adapter, so the parameter lists are approved with it. `Proxy` and
  `Reflect` fail wherever they are referenced. A load outside the area names a relative file, a built-in module or a
  dependency `package.json` declares, as a literal; a `data:`, `blob:` or URL specifier, a computed `import()` or
  `require()`, and `process.dlopen` fail. The gate's export has no node_modules (round 14, SOL-62: every declared
  package failed the import check there while the ticket stage passed it), so the import check takes a package
  `package-lock.json` records as the dependency it is, and resolves a workspace package it links to its folder in the
  app, read like any file of the app.
- *Java reflection by resolution, and the JDK from an allow-list.* javac attributes the app's Java files together, test
  code included, and every name or expression whose type is in `java.lang.reflect` or `java.lang.invoke`, or is
  `Unsafe`, fails in every Java file, whatever the receiver (a `Method` reached through `var` is found by its type):
  none of those packages is on the JDK list below. Loading a class by name or from bytes fails the same way (round 8, SOL-35): `ClassLoader` and every subclass of it, `ServiceLoader`,
  `Class.forName`, `newInstance`, and since round 9 `ResourceBundle`, `ObjectInputStream`, `ProcessBuilder`,
  `Runtime.exec`, native libraries (`System.load`, `loadLibrary`) and the atomic field updaters. Like Python, Java code
  uses only the JDK packages the pack lists (round 9, SOL-38, the JDK rule: `java.beans`' `Statement`, `Expression` and
  `XMLDecoder` reflected by strings and from a resource): `packs/java/rules.json` `surface.reflective.jdk` (`java.lang`,
  `java.util` and its `function`, `stream`, `regex` and `concurrent` packages, `java.time`, `java.math`, `java.text`,
  `java.io`, `java.nio.charset`), each by its exact name; a type, an expression's type or the owner of a member called
  or read in any other package of the JDK fails (`java.beans`, `javax.xml`, `java.util.logging`, `java.sql`,
  `javax.naming`, `java.net`). A file javac cannot attribute fails closed, which a third-party package does (javac reads
  the app's files alone).
- *Every language a pack lists has a check.* The java pack lists Kotlin, Scala and Groovy and the dotnet pack F#, VB,
  Razor and cshtml, which no check of theirs reads: a rule on the java pack fails at the `languages` step while the app
  holds such a file. The dotnet pack evaluates its build, so it scopes this by the project graph (round 14,
  C14-MAUI): its surface check fails such a file when a project that compiles one of the rule's files, one that
  references such a project, or one such a project references, through any number of references, builds it in (as any
  item: `Compile`, `Content`, `None`, `AdditionalFiles`, `EmbeddedResource`, `RazorComponent`, `RazorGenerate`) or
  holds it in its folder; without the rule's files, every project counts. eShop's web front ends are Razor and reach
  no rule on its `Order`, so they no longer fail it (the dogfood of v0.2.103), and neither do Identity.API's views,
  which only a test project of Ordering's references beside Ordering.API (the dogfood of v0.2.109). A model rule whose
  adapter is still to come runs no surface check, so nothing reads this then; it claims nothing of the app's code
  yet, and any change to its area fails until the adapter is approved.
- *No test root: test code is checked like shipped code.* No pack exempts a test folder (round 10, R10-CC-3, C10-1
  and SOL-42 for Java; round 11, SOL-45 for every other pack). Whether a test folder ships is the build's to say, and
  the build files are the change's: a `<sourceDirectory>` on a line with a URL, a parent POM, Kotlin's `sourceDirs`,
  Gradle's `apply from` and `<testOutputDirectory>` each shipped Maven's `src/test/`, and an SDK-style csproj compiles
  `tests/**` by default (a `[ModuleInitializer]` there installed a reflective writer of `Status`, and the dotnet gate
  said proved). No reading of build files the gate can trust decides it, so every file of the app is checked under the
  same rules, whatever its folder or name (round 7, R7-CC-3 and SOL-30 already checked `latest.py`, `Contest.java` and
  a `spec/` package by name). The cost: test code of an app with a rule follows the rules shipped code does. It builds
  the guarded objects through their entry points instead of writing guarded state, and uses no refused API: no
  reflection, `setattr` or `Object.assign` on anything that could be guarded, no `eval`; in Java no JDK package off the
  list and no third-party library javac cannot attribute without the class path (JUnit included); in Python only the
  imports the pack allows beside its declared dependencies. A Kotlin, Scala or Groovy test file fails at `languages`
  like any other.
- *No compiled code beside a native rule.* While a native rule exists, a compiled file in the app fails at the
  `compiled` step (round 7, SOL-31: a sourceless `.pyc` imported as an own module, a `.class` in the resources loaded by
  name): `.pyc`, `__pycache__`, `.pyd`, `.class`, `.jar`, `.so`, `.dylib`, `.dll`, `.o`, `.a`, `.wasm`, `.node` and the
  rest each pack lists (`surface.compiled`). CI builds outside the checkout.
- *No symbolic link or submodule beside a rule.* While any rule exists, any symbolic link in the app, to a file or a
  folder, fails at the `links` step (round 9, C9-1: git lists a link to a folder as one entry, so `src/lib -> ../tests`
  shipped `tests/evil.py` as `src.lib.evil`, which no check read; a TypeScript import through the same link passed a
  model rule), and so does a git submodule (a gitlink, mode 160000) or a nested repository git lists (round 10, C10-2
  and SOL-43: the gate's export never checks a submodule out, while a recursive clone builds its code with the app).
  Put the file or folder itself there. The factory's own worktrees live in `.factory/state/`, which `factory render`
  ignores, so they are none of the app's files.
- *No git attribute that changes what ships.* While any rule exists, a file of the app whose attributes, as `git
  check-attr` resolves them (every attributes file and macro), change its bytes on checkout or in an archive fails at
  the `attributes` step, on every change (round 11, C11-1: `export-subst` turned `# $Format:%n$    if pay: return PAID`
  into a line of code in `git archive`'s copy of a verified file the gate proved as a comment): `export-subst`,
  `export-ignore`, `filter`, `ident`, `working-tree-encoding`, an `eol` but `lf`, or `text` (set or `auto`) without
  `eol=lf`; so does a `.gitattributes` that sets one of the first six, whatever it names. The cost: `* text=auto` needs
  `eol=lf` beside it (`* text=auto eol=lf`), and a file that must keep CRLF (a Windows `.cmd`) cannot sit in an app with
  a rule. One exception (round 12, the lead's decision): the factory's own `.factory/bin/factory.cmd`, which `factory
  render` commits with `text eol=crlf` (cmd.exe misreads labels in an LF batch file), is exempt from this step and from
  the export check while it is byte for byte the factory's template, and so is the `.gitattributes` line render writes
  for it; any other content fails like any other file. `factory doctor` names any link, submodule or attribute that
  fails every rule while the rules are on, so it is fixed before the first rule's pull request.

These refuse some code that is fine (a `status` field on another class, a dictionary filled or read by computed string
keys, an import of a standard-library module or attribute the pack does not list, an `__eq__` on a value class,
`"_".join(parts)`, `isinstance(y, type(x))`, any attribute named like a class maker (`event.type`, `x.Enum`), a public
helper method, a public field or a callback-taking closure on the guarded TypeScript class, an async method there, a
`binding` property anywhere in TypeScript, `xs[i]` with a `var` counter or an index computed from
a length, a Java use of `java.net` or `java.nio.file`, test code using reflection or JUnit, a public setter on the
guarded class, a Python method of the verified file named like a builtin (`def format(self)`), a classmethod there, a
PEP 695 type parameter there; in the guarded class and what it calls, a read of a module constant
holding an object (`Object.freeze({...})` included), an enum, `Math`, `Date`, `Number` or any other global, an
imported constant, a namespace import's member, `instanceof` the class, `this` returned or passed on, `new Map()` or
any library class but an error constructed, a helper of another file that reads a module object or `process.env`; in C#
the same reads, and any library type but an exception or an empty collection constructed, `new()`, a library static
call (`Math.Max`), `string.Empty`, a method group passed on, an event, a public auto-property; since round 12, in both
languages a member of any value (`s.length`, `xs.push(x)`, `e.Message`, `other.Status`), since round 13 a destructuring,
`in`, a for-of or a spread over a value in TypeScript, and in C# a property pattern, a `partial` guarded class or a
virtual, abstract or override member on it, a field or auto-property the entry points read, or an entry parameter, of a
type other than a primitive, a string, an enum, `DateTime`, `DateTimeOffset`, `Guid` or `TimeSpan` (`int?` passes), a
private field the entry points read that a member they do not run writes, and guarded state that is not a private field
(or a property with no setter); in TypeScript a function overloaded, or a class merged with an interface of its name, in the state's
file, and in any file `process.env.X = ...` or any other write of a global or of a member of one): the cost of a check
that is sound without types. Move such code out of the language's files the rule covers, rename it, or declare the
dependency.

**C#'s input rule.** A dotnet model rule's entry point reads only what the adapter passes too (round 10, SOL-41:
`Pay(bool force = false)` passed while the adapter called `Pay()`). From the state's file with its comments and literals
blanked: a method or constructor named like an entry point takes exactly the entry's parameters (no default value,
`params`, `ref`, `out`, `in` or `this`), and each write of the guarded state is `this.Status` or `Status` as its own
statement (never `other.Status`, an object initializer, a tuple or a `ref` argument). What its code reads is an
allow-list, as the language server binds each name (round 11, R11-1 and SOL-44: a `static readonly bool[]` and a public
field passed the old list of static state; Roslyn's semantic tokens say what each name is, its definitions where it is
declared). The code read is each entry point of a class declaring the guarded state, and each member it calls and
constructor of a type it constructs, in any file of the app (read in turn; round 13, SOL-57: `Flags.IsOn("reopen")` in
another file read a static flag while the surface check found nothing), with the declarations of the fields it reads;
a problem in called code names the calls that reach it (`[reached by Pay -> Allowed -> IsOn]`). There a name is read
only as a parameter or local of the member, a private instance field of the guarded class (written only by the code
read: round 13, a public `AllowReopen()` the entry points never run could set a flag they read), the guarded state, a
private auto-property of the class, a property with a body (read in turn), a constant, an enum member, a `static
readonly` field holding a literal (or a static auto-property of another file with a getter only, holding one), a method
of the app called, a type of the app constructed, or a library exception or an empty collection constructed (`new
List<T>()`); a plain write (`Description = "..."`) reads nothing; and no member of a value is read
(round 12, SOL-48 and C12-4: an exception the class threw and kept, and an object in a private field it handed out,
came back with a member another file set; a property pattern `o is { X: true }` reads one too). Anything else fails: a
field or auto-property that is not private (`internal` included), an auto-property of another file (round 14,
acceptance A: `FeatureFlags.AllowPayingCancelled { get; set; }` set at startup, or a base class's `SkipStatusChecks`),
a base class's field read through a base method the entry points call (an event-sourcing `_replaying` switch a base
method sets: the base class's state is the order's, and code the entry points never run can set it), any other static
field or property (another class's, `DateTime.Now`), an event, a library function called on a type, a method taken as a value, another library type
constructed, `new()`, `this` passed on, `base`, a name the server cannot resolve, a member of a value (a parameter's, a
local's, a caught exception's). The guarded class is not `partial` and has no virtual, abstract or override member
(round 12, R12-1: a subclass in another file overrode the virtual method `Pay` called, and another part of a partial
class read what it liked; round 13, the owner's simplification: C# methods are not virtual by default, so the class
need not be sealed, and eShop's `Order : Entity` passes), the fields and auto-properties the code reads and the entry
points' parameters are of a plain type (a primitive type, a string, an enum, `DateTime`, `DateTimeOffset`, `Guid` or
`TimeSpan`), none of its members is named `nameof` (round 12, C12-2: `nameof(Cfg.Gate)` then called it; the reader skips
only the `nameof` operator, as the server classifies it), and the guarded state is a private field, exposed by a
getter, or a property with no setter (round 13, SOL-58: AutoMapper's `Map(dto, order)` wrote `Status { get; private
set; }` by reflection; an `init` accessor is a setter too). A private field stops a mapper's convention mapping, not an
ORM: EF Core maps `_status` as the backing field of `Status` and writes it directly (round 14, R14-CC-2 and C14-EF). So
in every C# file of the app the surface check refuses EF Core's writes of the guarded state: `ExecuteUpdate`'s
`SetProperty` on the guarded member (`o => o.Status`, or by name through `EF.Property` or a string), a change
tracker's `Property(...)` or `Member(...)` `.CurrentValue` (round 16, R16-CC-1) or `CurrentValues[...]` assignment of it, and `CurrentValues.SetValues(...)` on
an entry of the guarded entity type (`db.Entry(order)`, or an entry variable of type `EntityEntry<Order>`), each judged
by the language server's type of the lambda's parameter or the entry; the same forms on another entity, and adding,
finding and saving an order, pass. The guarded member's names are the state's own, the property it serves by naming
convention (`_status`, `Status`), and any property of its file whose getter only returns it (`CurrentStatus =>
_status`, `{ get => _status; }`, which EF Core's `HasField` maps: round 15, C15-EF-NAME); a lambda may have parentheses
or a type (`(o) => o.Status`, `(Order o) => o.Status`: round 15, R15-CC-1). A write that names the member in a string
(`Property("Status")`, `Member(nameof(Invoice.Status))`) has no receiver to type, so it fails on any entity whose member
has one of the guarded names: name the other entity's member by a lambda (`Property(i => i.Status)`), which is judged by
its type. A cast elsewhere in a file changes nothing: C# checks a cast
when it runs, so the server's type of a receiver is its type (round 15, SOL-64c: eShop's `CatalogApi.cs` casts and
updates its own entity). Writes through the database itself are a documented limit (9 above).

A serializer attribute on the guarded state, or on a property whose getter only returns it, fails (round 15,
acceptance G: `[JsonInclude]` on the private field had System.Text.Json load a cancelled order as paid, an idiom eShop's
own `IntegrationEvent` uses): `JsonInclude`, `JsonProperty`, `JsonPropertyName`, `JsonRequired`, `DataMember`,
`BsonElement`, `BsonRequired`, `ProtoMember` and `YamlMember` (Json.NET's `[JsonProperty]` on the private field is the
usual way to have it load private state). An attribute that keeps a serializer away (`[JsonIgnore]`) passes. The cost:
such an attribute on a property with no setter that only returns the field (`[JsonPropertyName("status")] public Status
Status => _status;`) fails too, though no serializer writes through it, since the check reads the attribute, not the
serializer. Keep these attributes off the guarded state and the properties exposing it, or name the JSON field in the
serializer's options. A serializer set up to write private members with no attribute (a contract resolver with
non-public binding) is not seen (limit 13).

A write-only side effect is no input (round 14, C14-EV and SOL-60): a call of the object's own method whose body only
makes a `List<T>` or `HashSet<T>` field of its class when it is null and appends its one parameter to it (eShop's
`Entity.AddDomainEvent`) passes, and the event's data in its argument is not read: `this`, the object's own fields and
properties, and the construction of a type of the app. Any call in the argument is read as anywhere else (round 15,
SOL-63: `AddDomainEvent(MoveToPaid())` hid a flag in the transition helper it called). Any read of that list
(`DomainEvents.Count`) still fails, and so does such a method once it does anything else.

eShop's own `Order` passes with two edits that keep what it does and one method in the form its handler can call
(`scripts/rules/test/fixtures/eshop-order` is eShop's Ordering.Domain with them, its domain events kept): its
`OrderStatus { get; private set; }` becomes a private field `_orderStatus` with a getter; its parameterised constructor
leaves the status to the field's initializer (`Submitted`, as before: the constructor is no entry point, so a write of
the status there fails); and `SetCancelledStatusWhenStockIsRejected` takes the rejected products' names as a string,
which `SetStockRejectedOrderStatusCommandHandler` builds from `order.OrderItems` (it read the items' members itself,
which the input rule refuses). The code its status methods run in `OrderStatus.cs` (the enum) and
`OrderingDomainException.cs` (constructed) goes in the rule's area, and `surface.json` names the status methods and
`static NewDraft()` as entry points. An owner who would rather not touch the aggregate can guard a small status-machine
class instead: a small class holding the private status, whose plain-value methods (`Pay()`, `Cancel()`,
`CancelForStock()`) are the entry points, which `Order` calls before it raises its events as now. Its state is
reachable only through those methods, so the rule covers exactly the transitions.

What has been proved on eShop's real repository (rounds 15 and 16, `scripts/rules/test/eshop-ci.test.mjs`, rerunnable
with Docker or Colima and `FACTORY_TEST_ESHOP` naming an eShop checkout, from a checkout or a plain `git archive`
export of the factory): the dotnet surface check, run as the gate runs it, in
a Linux container (the .NET 10 SDK image with bubblewrap) with an empty NuGet cache and no MAUI workload, on eShop's
tracked files with the fixture's `Order.cs` over eShop's, the stock handler building the names, and a rule on
`Order.cs` whose area adds `OrderStatus.cs` and `OrderingDomainException.cs`. It passes. It restores and loads only the
Ordering projects, their tests and what they reference, never the MAUI apps. Planted together, an EF Core write of the
status in a new Ordering.API file, a writer of the status that an Ordering.API handler reaches, and a feature flag in a
transition helper called inside `AddDomainEvent` each fail, naming their place. A rule on a small class in
PaymentProcessor (the order-rule fixture's class) passes too, on the same empty cache: its filter holds none of the
Aspire functional tests or MSTest.Sdk test projects, whose NuGet SDKs the prepare step fetches for the evaluation of
every project (round 16, SOL-65). What it does not prove: the whole
`rules gate` on eShop (no Lean model of eShop's `Order` exists, so neither its proof nor its differential test has run),
and a local macOS run, which fails closed on the Ordering rule's several projects (limit 7).

**What the dotnet check reads is what the app compiles.** Before the language server starts, the surface check
evaluates the app's projects in the gate's sandbox (`packs/dotnet/lsp/evaluate.mjs`: `dotnet msbuild -getItem` and
`-pp`, in Debug and in Release and for each target framework; no target runs): every project of the solution must
compile exactly the app's `.cs` files (its tracked ones, and in a local run any untracked one git doesn't ignore; none of another extension, none generated, none outside the repository,
none of the rule store's), a project outside the solution none of them, no analyzer may come from the repository and no
project may be referenced as one, and no file of the app the build imports may declare a target or a task (round 12,
SOL-46 and SOL-47: a csproj line moved the guarded file out of the solution's project, so the server read it as a loose
file and saw no reader and no writer; another compiled a `.inc` file, and a target wrote and compiled one, neither of
which any check read). Then the server must hold every such file in a project it loaded (its project contexts, none
the miscellaneous files), and an empty semantic-token answer fails. The gate's export, its steps' folders and every
path the check compares are resolved through their links first (macOS's temp folder is a link, and the server knows a
project's files by their real paths). What decides the compiled files reads only what the gate evaluates: in the
app's project files, a `Compile` item's `Include`, `Exclude`, `Remove`, `Update` and condition, the conditions of the
`ItemGroup` and `When` around it, and the properties that choose the default items (`EnableDefaultItems`,
`EnableDefaultCompileItems`, `DefaultItemExcludes`, ...) may name only `$(Configuration)`, `$(TargetFramework)`, the
project's and the file's own folder, and, for such a property, itself; any other property (an environment variable
reads as one), a property function, an item or metadata there fails, and so does a condition function (`Exists(...)`,
`HasTrailingSlash(...)`). The same holds for an `Import`'s condition, for `TargetFramework`, `TargetFrameworks` and
`Configuration` (literals the gate evaluates: a `Configuration` default of `Ship` fails), for the constants `#if`
reads (`DefineConstants`, `DefineDebug`, `DefineTrace`: round 14, acceptance B), and for every branch of a `<Choose>`
(an `<Otherwise>` is decided by every `<When>` before it) (round 13, R13-3). Every MSBuild file of the app
(`*.csproj`, `*.props`, `*.targets`, ...) is read as written, whether the build imports it or not, so a target behind a
CI-only import fails too (round 13, SOL-50). These build rules apply to the rule's projects only (round 14, C14-MAUI and
SOL-61: eShop's MAUI projects, which choose `TargetFrameworks` by `IsOSPlatform`, and a test project's `<Target>` that
copies its test data blocked every dotnet rule though neither can change what the rule's code compiles to): a project
that compiles a file of the rule's area or references one that does, through any number of references, the MSBuild
files those import, and any MSBuild file of the app no evaluation imports (a conditional import the gate never took). The
row on eShop's own 40 MSBuild files (`scripts/rules/test/fixtures/eshop-layout.json`, evaluated by `dotnet msbuild`)
passes with a rule on its `Order.cs`. The restore and the language server take only the rule's projects too (round 15,
SOL-64 and C15-RESTORE: restoring eShop's whole solution needs MAUI workloads no Linux runner can install, so every
dotnet rule failed closed). Before the restore, the gate writes a solution filter (`packs/dotnet/lsp/scope.mjs`) from
the project files as written: each project whose folder holds a file of the rule's area or state, or whose `Compile`
items name one, the projects that reference those through any number of references, and the projects those reference.
The prepare step restores that filter and the server loads it. The evaluation still evaluates every project, and a
project it finds compiling or referencing the rule's files, or referenced by one that does, that the filter left out
fails. A project outside the filter cannot name the rule's types, so its files need not be loaded, and a write there
that is judged by its receiver's type passes; every other denied write fails there as anywhere. A .NET file-based
program (a `.cs` file no project compiles, whose `#:` directives `dotnet run` reads) counts as such a file when every
`#:project` it names resolves to one project the evaluation holds and none of those is the rule's (since 0.2.114, dogfood
c48: eShop's `e2e/teststack/catalog-api-constant.cs`, which names `Catalog.API`, failed a rule on `Order` as a loose file);
one naming a rule's project, or a project the gate cannot resolve or did not evaluate, is still a loose file and fails
(`surface.programs` in `packs/dotnet/rules.json`, `scripts/rules/lib/projects.mjs` `programsApart`). The evaluation of every
project runs offline, so the prepare step, the one with the network, also fetches every MSBuild SDK the app's
MSBuild files name from NuGet into the step's package folder (the files the evaluation reads, which the surface check
lists for it, so an ignored build output names none: round 17; `packs/dotnet/lsp/prepare.mjs` `fetchSdks`:
`Sdk="Aspire.AppHost.Sdk/13.6.0"`, `<Sdk Name="..." Version="..." />`, `<Import Sdk="..." Version="..." />`, and
`Sdk="MSTest.Sdk"` with global.json's `msbuild-sdks` version), the ones only projects outside the filter name included
(round 16, SOL-65: a rule in eShop's PaymentProcessor failed on the Aspire functional tests' SDK). It uses the NuGet
config at the checkout's root, as the restore does, and skips an SDK the user's cache already holds. The evaluation and
the server read that folder as their fallback (`NUGET_FALLBACK_PACKAGES`; no other step of the gate gets it), so a
fresh runner with an empty cache works. An SDK named through an MSBuild property is not fetched: its project fails to
evaluate, closed. And no file of the guarded class, of a writer of its state, or of the code its
entry points run (round 14, acceptance B: a `#if SUPPORT_BUILD` in a helper `Pay` calls) holds an `#if` or `#elif` (the
server reads Debug's symbols, the release build compiles Release's, so a body under one the server never read could
ship): each fails at its line, as `cannot follow conditional compilation` (one in a comment or a string does not; a
`#if DEBUG` elsewhere in the app passes since round 13). The cost: an app whose rule's projects declare a target or a
task in their own MSBuild files (`Directory.Build.targets` included), generate code at build time, ship an analyzer of
their own, choose compiled files or constants by an environment variable or a file's existence, or use `#if` in the
code the rule reads, or that keeps a `.cs` file outside its solution, cannot have a dotnet rule. The build machine's own
environment (a `DefaultItemExcludes` the deployer sets, outside the repository) is trusted like the toolchain.

**Go, C# and Rust: by type.** These enforce their types, so a reflective write fails only when its receiver, the
object written, could be the guarded state: its type declares a guarded field or holds one (a member, an element, a type
argument, at any depth), or it is not known (`object`, `dynamic`, Go's `any`, or no type the language server reports).
A receiver of an unrelated known type passes. A write with no receiver to type always fails: Rust's `unsafe` code,
`ptr::write` and `transmute`, a reflective API used other than as a call on a plain receiver, C#'s `dynamic` and
`Unsafe.As`. These patterns read the code without its comments and its string literals (round 16, acceptance H: a log
message saying "loading dynamic pricing" in any C# file failed every dotnet rule); an interpolated string's `{...}` is
code. A string with `@` is verbatim, whatever quotes follow its first (`@""""` is one quote, never a raw string), and a
string with no end is read as code, so the code after it is still checked (round 17, SOL-66). In a raw string with two
or more `$` a field opens only at that many braces, so a template's single brace is text (`$$"""class {{name}} {"""`),
and a one-line raw string has no escapes (`"""C:\temp\"""` ends at its own quotes) (round 18, acceptance H3). Only the EF Core forms
that name the member in a string read the strings. Go is also read with go/types over the verified package and every
package importing it: the address of a
guarded field (`&o.Status`), and, judged by type transitively (the type is the guarded one, or a struct, array, slice or
map holding it at any depth), an assignment (`*o = *other`, `*b = other` with `b` a `*Box{O Order}`), a range
assignment, a composite literal, and a pointer, slice or map of such values passed to a function the verified package
does not declare (`json.Unmarshal(b, o)`, `copy(dst, src)`, `append`). Each case has a test on the pack's real server
(pyright, gopls, Roslyn, the TypeScript checker) or, for Java, the fake server and javac.

A file or package the parser cannot read fails closed. The cost: an app with `eval` or `exec` anywhere in its source
(tests included) cannot have a rule on that language until that code goes.

Known limits of the surface check (round 7):

- *Files the app writes at run time.* No static check refuses every write to a file (`open`, `pathlib`, `shutil`, a
  declared dependency): an app that rewrites its verified module or its statement copy on disk when it runs, or drops a
  module where the import path finds it first, runs code no check read. Ship the app's files read-only (a read-only
  image layer or file system), the verified module and its statement copy loaded from there.
- *One `spec` module per Python or Java app.* A native rule's statement is imported as `spec` (Python) or `Spec`
  (Java) beside its verified file, and no other module of that name may exist anywhere in the app (the import could
  find it first), so a second native rule on the same pack in the same app fails closed at `shipped` until the
  statement modules get per-rule names.
- *Strings built from numbers.* The dunder rule refuses the literal pieces of a dunder name and `chr`, not every way a
  program can make a string (`bytes([95, 95]).decode()`, `"%c%c" % (95, 95)`). Two things turn a string into an
  attribute: the attribute functions (`getattr`, `setattr`, refused with any name but a literal) and a class made from a
  dict of names (a metaclass or enum call, refused by the class-making rule since round 8, R8-1; a built string did
  have a use there before). With both refused, such a string names nothing, and the verified function's entry check of
  its arguments' exact types refuses a value of any other class however it was made: the allow-lists, the class-making
  rule and the type guards are the guarantee, the string rule the first line.

### What the gate runs, and where

Change-controlled code never shares a trust domain with the gate. The gate's own process decides the result. Everything
that runs the change's code runs in the gate's sandbox (`scripts/rules/lib/sandbox.mjs`: macOS `sandbox-exec`, Linux
bubblewrap; without one the step does not run and the gate fails closed):

- the code side of a differential test (the adapter's restore, its build and its run on the cases), with a copy of the
  trusted adapter in a folder of its own;
- the surface check's language server and its prepare step (a restore), since loading the change's project runs the
  change's build logic;
- every verifier run: Lean's trusted and prover builds, `rulecheck` and `leanchecker`, and each native verifier (a
  prover's build runs its code: Lean's `run_cmd` and macros, Rust's `build.rs`). Gobra runs in its container with no
  network; its Docker CLI gets the same allow-listed environment (with the `DOCKER_*` variables it needs).

On macOS the profile denies everything by default (the owner's ruling, round 6) and allows only what a step needs: to
fork and run programs (never `/usr/bin/open`), signal its own processes and read its own process's information, read
system settings and every file but the hidden home's, write its own folders, make sockets in its own folder (and at a
path a toolchain fixes), look up the mach services the C library asks for (with the network, the resolver and
certificate trust; a pack or kernel adds its toolchain's in `sandbox.mach`) and, for a step that has it, reach the
network over IP and the system resolver. User preferences (cfprefsd reads and writes them outside the step's folder),
shared memory, Apple events, LaunchServices and other processes' information are denied. A step can still read the
environment any process of the user started with (sysctl `KERN_PROCARGS2`, which no profile line refuses; macOS
returns it for every program but its own platform binaries), so no process may hold a secret while a step runs (the
owner's ruling, round 7). CI reads the owner's approval records first, with the tracker's token, in a command that
exits (`factory rules approvals --base <ref> --out <file>`), then runs `factory rules gate --base <ref> --approvals
<file>` with every credential removed from its environment (`exec env $(factory rules credentials --base <ref>)
factory rules gate ...`, so no shell is left holding one either; the credentials come from the base branch's config as
well as the checkout's, round 9). The gate checks each record's content against the lock as before, and
refuses to run a step while its own environment holds a credential (exit 2, naming it). A credential is what redaction
calls one, a single definition (`redact.mjs` `isCredential`, round 7): a name with `TOKEN`, `SECRET`, `PASSWORD`,
`KEY`, `CREDENTIALS` or `AUTH` in it or ending in `_PAT` (`AZURE_DEVOPS_PAT`), every `${NAME}` the config's `host`
or `tracker` names, and any variable whose value is a URL with a password in it (`DATABASE_URL`). That includes
`SSH_AUTH_SOCK`, the handle through which a process signs with the user's SSH keys. macOS sets it in every login
session, so a bare `factory rules gate` in a Mac terminal always refuses: run it locally as `env $(factory rules
credentials) factory rules gate ...`, as CI does. The pipeline's ticket stage
does the same: its own process reads the approval records and does each rule's tracker work, then a worker whose
environment holds no credential runs every check, proof and step and hands the result back. The credentials the
prover agent may need reach the worker on its standard input, stay in its memory and go to agent runs only, never to a
step, git or a language server (no step runs while an agent does). Two tests read every process of the user while
the steps run (`scripts/rules/test/fixtures/allpids.pl`): neither the CI flow nor the ticket stage leaves the token
anywhere, and the same probe finds it in a live process that holds it. The pipeline's own process holds no token in the
environment it started with (it mints its GitHub App tokens at run time and passes them to `gh` only), so start it
without one. A known limit on macOS: a step can read the starting environment of any other program the user runs
(the agent CLI session that started the pipeline included), so a token another process was started with is readable
by the ticket stage's steps; Linux runs each step in a process namespace of its own, where no other process is
visible. Each step runs as the leader of a process group, and while it runs
the user's process table is read again 200 ms after each read ends; when it ends, every process it started is
killed, and the step fails if one had left its group and was still running, or if the process table could not be
read. A Python toolchain that is a venv (Nagini's) reads its base Python too, wherever it is installed (uv and pyenv
put it in the home, which the sandbox hides), after checking it against the record the parsers verify it by.

The toolchains are verified first. `factory rules install-toolchains` records each toolchain folder as it installs it
(`.factory-content.json`: every file's path, size and SHA-256, and the version it pins), and the gate checks each folder
it uses against that record before any of the change's code runs. A missing record, another version, or a file changed,
added or removed fails the gate and names the file. A replaced binary fails even when it prints the right `--version`.
The language server the dotnet pack trusts (`surface.trusted`) is the pinned `roslyn-language-server` package in the
NuGet cache, installed from nuget.org only and verified the same way.

A sandboxed step has:

- no network, and local sockets only inside its own folder (a language server's pipe), plus on macOS the paths a pack
  names for its toolchain (`sandbox.sockets`: Roslyn's build host makes its pipe at `/tmp/<guid>` whatever `TMPDIR`
  says). Never another service's socket, the Docker daemon's included: on Linux `/run` is empty and the step has a
  network namespace of its own, which also takes the abstract sockets away;
- an environment that is an allow-list: the variables that locate its tools and its kernel's or pack's `sandbox.keep`
  (Verus's `RUSTUP_HOME`, the JDK's `JAVA_HOME`), never a token, key or credential of the gate's, whatever its name;
- its own home and temp folder, and write access only to its own folder (and the system folders its pack names, such
  as .NET's `/tmp/.dotnet` locks). The checkout and the toolchains are read-only to it, so it cannot change what the
  gate verified;
- the user's home unreadable but for the checkout, the factory, the configured toolchains and the package caches its
  pack names (`packs/<id>/rules.json` `sandbox`), and, for the differential test's code side, the gate's work folder
  unreadable too (the model binary and the trusted adapter are not its to read);
- nothing it starts outlives it: on Linux bubblewrap gives it a process namespace of its own (`--unshare-pid`); on macOS
  the step leads a process group that is killed when it ends (a process that leaves the group on purpose still runs
  inside the sandbox, which lets it write only the step's own folder, removed afterwards).

The gate reads a step's output only as data: answers checked against the adapter contract, a language server's answers.
Two steps reach the network, both `dotnet restore` of the dotnet pack. The adapter's restore (`adapter.restore`) fetches
the packages of the adapter and the app's code it compiles from nuget.org into a scratch cache of its own (the user's
cache a read-only fallback: on a fresh CI runner it holds none of them), and writes the restore's outputs in the code
side's folder; the adapter's build and run, offline, read that cache and cannot change it. The surface check's prepare
step fetches the project's packages from NuGet, with the MSBuild SDKs the app's MSBuild files name
(`surface.sandbox.restored`, the folder the later steps read as their fallback). It runs in a sandbox of its own that writes only a scratch package cache (the real cache is a read-only
fallback), the tool resolver's cache and the restore's outputs (`project.assets.json`), and it still sees no secret of
the gate's and reads nothing of the home but the package caches. The language server then runs in another sandbox,
offline, that reads those and writes only its build outputs: it cannot change the packages the restore fetched
(`packs/dotnet/rules.json` `surface.sandbox`).

Under the gate, the dotnet pack builds the change's projects into the step's folder (the artifacts layout), never the
checkout, and Roslyn loads them with analyzers and source generators off (`RunAnalyzers=false`, and
`packs/dotnet/lsp/gate-no-analyzers.targets` removes every analyzer before compiling). A project Roslyn cannot load fails
the surface check, so the check never falls back to reading single files. The remaining limit: the change's own MSBuild
files can turn analyzers back on. Their code then runs inside the sandbox, so at most it can change what Roslyn answers
about the change. It cannot reach the gate, its results or its secrets.

In CI, no action or script the change controls runs in the rule gate's job, and on GitHub not even its definition:

- **GitHub Actions** runs the gate from the target branch's own workflow (`factory-rule-gate.yml`, `pull_request_target`),
  so a pull request cannot change the job that judges it. The job can only read (`contents: read`, and `issues: read`
  for the owner's approval records) and holds no secret: a first job, which never sees the pull request, fetches the
  engine the target branch pins (with `FACTORY_TOKEN` for a private factory) and hands it over as an artifact. The gate's
  job checks out the target branch, installs its toolchain, and only then checks the pull request's code out as data,
  into a folder of its own with no credential left in it, and runs nothing but `factory rules install-toolchains` and
  `factory rules approvals` and `factory rules gate` there (the shared snippet `templates/ci/shared/rule-gate.sh`;
  the gate with no credential in its environment). The engine runs the change's code only inside its sandbox. A test reads the workflow and
  fails on any other step after that checkout. `factory check` refuses a `pull_request_target` job that both holds a
  secret and checks out the pull request's code, or that checks it out with credentials or into the workspace itself.
  The snippet, on every CI system, first merges the target branch into a change behind it, on the runner only, so the gate judges the
  change as it would merge (as pull-request CI tests it), and a rule version locked after the branch forked is the one
  its files carry; a change that conflicts with the target branch fails there, before the gate starts.
  Both jobs check out the target branch as it is now (`base.ref`), not the event's `base.sha`: that is the base when
  the pull request was opened or last pushed, which a reopen or a rerun keeps, so a pull request opened before the pin
  moved would be judged by the old engine against the new lock.
  In a public repository GitHub blocks `pull_request_target` unless an Actions policy allows it (since 2 December
  2026); `factory review-gate enforce` adds one that allows that event for `factory-rule-gate.yml` only, and
  `factory doctor` warns while none does.
- **GitLab CI and Azure Pipelines** have no equivalent: the pipeline definition (`.gitlab-ci.yml` and its includes,
  the `.azure-pipelines` files) is read from the merge or pull request. Protect it with their own mechanisms: on GitLab,
  keep the CI/CD configuration in a protected location (a CI/CD configuration file in another project, or a pipeline
  execution or compliance policy that runs the rule gate's job); on Azure DevOps, a required template check on the
  protected resources the pipeline uses, and branch policies on the pipeline files. The factory does not add code owners
  for you.
- **Everywhere**, the setup and the toolchain are the target branch's (the shared script, GitLab and Azure run the target
  branch's `toolchain.sh`; Jenkins, CircleCI and Bitbucket run the target branch's `factory-ci.sh`, through one shared
  snippet that resolves the base the way the job script does), and a target branch
  that pins no factory fails the job. The toolchain only installs tools, and never where it could build the change: on
  GitHub it runs before the change is fetched; on the other systems, which check the change out before the job starts, it
  runs from an empty folder with the variables that locate the checkout unset. `factory rules install-toolchains` runs
  its install lines from an empty folder too, and the engine adds to PATH only absolute folders outside the checkout
  (`project.toolPaths`), so the change cannot put its own `git` in front of the gate.

What this leaves: on GitLab and Azure the pipeline definition is the change's unless protected as above. And a change
can still behave differently under test than in production: that is inherent to differential testing, which checks the
code the change ships against the model on the inputs it is given. Code written to tell the gate's run from production
(a defeat device) passes the differential tests whatever the isolation, so a model pack's rules catch mistakes, not a
hostile author; the native packs, whose verifier proves the shipped code itself, are the guarantee against one. What a
model rule's entry point calls in another file of the app is read by the input rule like the class itself (council
round 13, SOL-57); a package's function is third-party code, trusted like the toolchain.

## Every pack

Every stack the generator supports has proven rules. Each pack declares its kernel in `packs/<id>/rules.json`; the
language's existing verifier was tried first, on the same rule and the same gate attacks, and the Lean model with
differential tests is used only where none passed (the trials: [the decision record's addendum](../design/proven-rules/approach.md#addendum-every-pack-gen-29-2026-11-25)).

| Pack | Kernel | Adapter | Toolchain in CI | Why |
| --- | --- | --- | --- | --- |
| dotnet | `lean`: Lean 4 model with differential tests | the pack template `code/` (Program.cs, Adapter.csproj) and the rule's `Ops.cs` | Lean 4.36.0 toolchain about 3.0 GB (elan), the .NET SDK the application already uses | No maintained C# verifier passed the spike's gate; the Lean model with differential tests did (spike GEN-20, approach.md). |
| typescript | `lean`: Lean 4 model with differential tests | the pack template `code/adapter.mjs` (fast-check drives the cases) and the rule's `ops.mjs` | Lean 4.36.0 toolchain about 3.0 GB (elan); typescript, typescript-language-server and fast-check (about 25 MB) in the pack's tooling folder | No existing verifier proves TypeScript source (the search, GEN-29: Dafny compiles Dafny to JavaScript and proves Dafny, not TypeScript; esverify covers an ECMAScript 5 subset and is unmaintained; Liquid TypeScript (RefScript) is a research prototype unmaintained since 2016), so the pack uses the Lean model and the differential tests, as dotnet does. |
| python | `nagini`: Nagini, on the shipped code | the rule's locked check file and `native.json` (no differential test) | a Python 3.12 venv with nagini and z3, about 194 MB | Nagini 1.3.1 (Viper), run by the factory's gate on every module (it verifies only the module it is given): it catches a code bug, a dropped postcondition and a vacuous lemma; it accepts Assume and ContractOnly with exit 0, which the gate's cheat scan refuses; a changed statement or check fails at the hash (GEN-29 trial, approach.md). |
| java | `openjml`: OpenJML, on the shipped code | the rule's locked check file and `native.json` (no differential test) | the OpenJML release with its own JDK and solvers, about 466 MB (Linux) | OpenJML 21.0.29 (ESC), run by the factory's gate: it catches a code bug, a dropped postcondition and a vacuous lemma (requires false) through the rule's locked Check.java; it accepts assume and skipesc with exit 0, which the gate's cheat scan refuses; a changed statement or check fails at the hash (GEN-29 trial, approach.md). KeY was not tried: OpenJML passed first. |
| go | `gobra`: Gobra, on the shipped code | the rule's locked check file and `native.json` (no differential test) | the Gobra Docker image, 794 MB (linux/amd64) | Gobra v26.09 (Viper), run by the factory's gate: it verifies the shipped Go function and catches a code bug, a dropped postcondition and a vacuous lemma through the rule's locked check.go; it accepts assume, inhale and trusted with exit 0, which the gate's cheat scan refuses; a changed statement or check fails at the hash (GEN-29 trial, approach.md). |
| rust | `verus`: Verus, on the shipped code | the rule's locked check file and `native.json` (no differential test) | Verus release about 124 MB and its pinned Rust toolchain about 451 MB (the spike's measurement on macOS arm64) | Verus with --no-cheating, run by the factory's gate on the spike's locked split, rejected every attack: a changed statement (hash), a dropped postcondition, a code bug, a retargeted proof, admit, assume, external_body, external, a branch main.rs or check.rs (ignored), a shadowed predicate, and cfg decoupling of the shipped code (GEN-29 trial, approach.md). |

A native verifier proves the shipped code itself, so its pack needs no differential adapter: the gate verifies the
file the rule's `native.json` names, and that file must be the only code of the kernel's language in the rule's area
(another file there could write the rule's state unverified, so it fails the gate: narrow the area to the verified code,
or verify it). A rule's pack and kernel come from the base branch's approved lock (a native kernel's pack is its own),
never from the files a change brings: a change that adds a file of another pack's language to a rule's area fails at
the `area` step, naming the file. Code outside the area could still write the state, so a native rule also has a surface check: every
write to the state fields it guards (its `state.json`) must be in the verified file, and a write anywhere else fails
the gate, naming the place. While any rule exists, native or model, its surface check runs on every change, whether or
not it touches the rule's area (the owner's rulings, rounds 6 and 7): it needs no verifier, so a writer added outside
the area is refused by the change that adds it (the report says `RULE-1 surface passed (the change touches nothing of
the rule's own: no proof runs)`). A model rule whose adapter is still to come has no surface yet (its adapter's
`surface.json` names the state), and the report says `RULE-1 surface waits for its adapter`. It runs the pack's own language server (pyright, gopls, jdtls, rust-analyzer, the servers
the factory's code intelligence already runs) through the same surface module as the model packs, with the server's
read/write kind of each reference and the pack's patterns of writes it cannot place (`packs/<id>/rules.json`
`surface`), waits for a server that reports loading until it is done, and fails closed when the server is missing,
does not load, or resolves no reference. A computed or reflective write is judged as for the model packs, by name in
Python and by type in Go and Java ([computed and reflective writes](#computed-and-reflective-writes)). The generated CI installs the language server only for a pack whose rules are
native (`packs/<id>/lsp.json` `ci`, run by `factory rules install-toolchains`). It refuses conditional compilation in
the shipped file and, while a rule exists, in every app file of the language (council round 13, R13-4 and R13-5: a Rust
module chosen by `#[cfg(feature = "admin")]` or `cfg_attr(..., path = ...)`, and a Go writer behind `//go:build debug`
or in `admin_windows.go`, were code the language server never read): in Rust `cfg`, `cfg_attr`, `cfg!` and `#[path]`
(a bare `#[cfg(test)]` passes: test code never ships, limit 10 above; the shipped step reads the Rust pack's own
patterns for the verified file, the one definition: round 14, FU-R14-1), in Go a `//go:build` or `// +build` line and
a GOOS or GOARCH file-name suffix (test files aside). The verified Rust file calls no macro but `verus!` and vstd's own (round 13, SOL-55:
`option_env!("SHOP_ALLOW_REOPEN")`, set by `.cargo/config.toml`, was a build-time flag Verus proved one value of). It
refuses the verifier's escape hatches with the shared cheat list, by class, each with a planted-bug test:

- each verifier's documented escape hatches, matched in any case, qualified or not and with any `_` suffix: Verus's
  `assume`, `admit`, `external`, `external_body`, `external_fn_specification`, `assume_specification`, `uninterp`,
  `axiom` and `unsafe` code; Gobra's `assume`, `inhale`, `exhale`, `trusted`, the `unsafe` package and a wildcard or
  conditional termination measure (`decreases _`, `decreases n if c`); Nagini's `Assume`, `Inhale`, `Exhale`,
  `ContractOnly` and Python's dynamic code (`eval`, `exec`, `setattr`, `globals`, `__dict__`); OpenJML's `assume`,
  `axiom`, `@SkipEsc`, `@SkipRac`, `nowarn` and a relational representation (`\such_that`);
- every verifier option set in the code, in every file given to the verifier: the gate's own flags are the only flags.
  OpenJML's `@Options` and every arithmetic mode or nullness default (`@CodeBigintMath`, `@SpecJavaMath` and the rest of
  the math-mode annotations and modifiers, `@NullableByDefault`); Gobra's `// ##(...)` header (it can switch off the
  termination requirement of pure functions); every Verus `#[verifier::...]` attribute but the sound ones (`opaque`,
  `inline`, `spinoff_prover`, `rlimit`, `nonlinear`, `integer_ring`, `bit_vector`, `loop_isolation`, `ext_equal`,
  `type_invariant`, `reject_recursive_types`, `truncate`, `verify`). Nagini takes its options only from its command line;
- code arithmetic the verifier would treat as unbounded: Gobra runs with `--overflow` (it checks no overflow by
  default) and OpenJML with `--arithmetic-failure=hard` and `--code-math=safe` (Java's own int arithmetic, overflow
  checked); Verus checks overflow itself, and Python's integers are unbounded. Gobra's overflow check skips arithmetic on
  a defined integer type (an overflowing `s+9223372036854775806` on a `type Status int` verified with `--overflow`), so
  the verified Go file uses no defined integer type at all: `go/types` finds every expression of one, however the
  arithmetic is written (`(s)+x`, `x+big(s)`, a helper's result), and the gate refuses it;
- a literal false precondition (`requires false`, `Requires(False)`): it proves its function vacuously. A contradiction
  that is not literal fails at the verifier, because the rule's locked check calls the function and must establish its
  precondition (and relies on its postcondition, so `ensures true` in place of the real one fails too);
- for OpenJML, the class-level clauses the checker assumes (`invariant`, `initially`, `constraint`) and a method that
  may diverge (`diverges true`); OpenJML also runs with `--check-feasibility=all`, so any program point no path reaches
  (after a call to a lemma that never terminates, say) fails;
- termination: a verifier that proves partial correctness accepts a function that never returns, whatever it ensures,
  and the shipped code could catch the error that ends it at run time (a stack overflow, exhausted memory) and do what
  the proof says it never does. So every kernel has it proved or refused. Verus checks it itself (exec recursion and
  loops need a measure; the attribute that waives it is refused). Gobra checks it where a `decreases` is written, so
  every function and loop of the shipped code must have one (its wildcard and conditional measures are refused).
  OpenJML checks a loop's `decreases`, which every loop of the shipped code must have; recursion in the shipped code is
  refused, and `--check-feasibility=all` refuses a lemma that never returns. Nagini 1.3.1 checks none, so on python a
  function may name only functions defined above it in its file (no recursion, direct or mutual) and no `while` loop is
  allowed (iterate over a finite collection); a python rule that needs induction is proved on a pack with a terminating
  prover. Catching what ends a function that never returns is refused: Java's `Error` (`StackOverflowError`,
  `OutOfMemoryError`) and `Throwable`, Python's `RecursionError`, `MemoryError`, `RuntimeError`, `Exception`,
  `BaseException` and a bare `except`.

A native verifier proves the code itself, so there is no model for the code to disagree with: GEN-29 AC2's failing
input applies to the Lean-model packs (dotnet, typescript), and a native rule's failure names the rule and each failing
obligation with its place in the checkout and its clause instead (`RULE-1 FAILED: its proof is open (verify: the
obligation src/order/code.py:5 fails: Postcondition of step might not hold. ...)`). On the python pack, Nagini's contract functions
are statements for the verifier (`Ensures` cannot be called as is): the application imports
`packs/python/rules/runtime.py` once at start, and the verified code runs unchanged.

A Lean-model pack has the four checks the spike found necessary:

- the surface check by its language server, started as the factory's LSP tooling starts it (the pack's server with the
  base branch's `lsp.servers` on top, `pack:` paths expanded, its env and its prepare step, never a server inside the
  checkout), failing closed: each
  reference of the rule's state is classified as a write or a read by the pack's classifier (`packs/<id>/rules.json`
  `surface.writes`: the TypeScript compiler's syntax tree for typescript, any assignment target, update, delete or
  destructuring, on one line or several, a write through a member or element of the state at any depth
  (`order.items[0] = x`), and any position it cannot place; the server's own read/write kind for dotnet and the native
  packs, plus a mutating call or an assignment through a member or element, and for python a name a `from ... import`
  names is a read, by Python's parse); every writer must be reached only
  through the adapter's entry points (`surface.json` `entryPoints`, each with its exact parameter list: a bare name
  counts in the state's own files only, `file#name()` names one elsewhere, `static make()` names a static member and
  `get status()` a getter, which the private rule tells apart; an optional `trustedPackages` lists the npm packages
  whose functions the guarded TypeScript code may call; the walk up the callers groups them into their cycles, so a recursive writer, or a
  pair of functions that call each other, that nothing outside them calls is named, and a recursive helper only an
  entry point calls is covered); and a write the server cannot place (a computed key, `Object.assign`, reflection:
  `surface.deny`), searched for in all the repository's code (such a write need not name the field), fails the check
  by the rules of [computed and reflective writes](#computed-and-reflective-writes);
- fail-closed import parsing over the area's files (its globs expanded as the store reads them; an entry naming no file
  fails) and every file they load, listed by the TypeScript compiler's syntax tree (`imports.parser`: imports,
  re-exports, `import()` and `require()`, a comment hiding none of them, and one whose module is not a string failing)
  or a pack's pattern (`imports.static`); the denied loads (`imports.deny`) are matched on the code without its comments
  (the pack's `comments`), so a comment cannot split one; each file read whole: a relative import by its path, any other by
  the project's module resolver (the TypeScript compiler's with the checkout's `tsconfig.json` paths, else Node's,
  which follows a package's own name), a project file followed, a package not, and an import that resolves to nothing
  failing the check;
- the adapter locked in `rules.lock` and built outside the checkout;
- a run that counts only with exit 0 and one answer per case.

## Settings

| Setting | Default | Allowed values | What it does |
| --- | --- | --- | --- |
| `rules.enabled` | `false` | `true`, `false` | Turns the proven rules on. Off, nothing on this page runs and no rule file is needed |
| `rules.dir` | `rules` | a folder path relative to the repository root | Where the rule store is |
| `rules.maxProofRounds` | `5` | whole number from 1 to 50 rounds | The proof stage's rounds before the owner is asked (a ticket) or the result is open (a story) |
| `rules.orchestrator.model`, `rules.orchestrator.effort` | `null` | a `models.pool` entry name; `low` to `max` | The proof stage's orchestrator (`null`: `orchestrator.*`) |
| `rules.toolchains.<kernel>` | the kernel's own folder in the kernel registry: `lean` `~/.elan`, `verus` `~/.verus`, `gobra` `~/.gobra`, `nagini` `~/.nagini`, `openjml` `~/.openjml`; `typescript` (the pack's rule tooling) `~/.factory-rules/typescript` | a folder path outside the repository | The trusted folder of each kernel's toolchain, or a pack's rule tooling, where `factory rules install-toolchains` installs it |
| `rules.questionRound.maxQuestions` | `3` | whole number from 0 to 10 | The most new rules a question round proposes |
| `rules.discover.maxRulesPerArea` | `5` | whole number from 1 to 20 | The most rules the codebase pass proposes for one area |
| `rules.differentialTests.inputs` | `100000` | whole number from 1000 to 10000000 inputs | The random cases of a rule's differential test, besides its boundary cases (10,000 would miss the spike's hardest planted bug 4.4% of the time) |
| `rules.differentialTests.timeoutSec` | `900` | whole number from 10 to 7200 seconds | How long each side of a rule's differential test may take to answer all its cases; a side still running is killed and the test fails |
| `rules.differentialTests.buildTimeoutSec` | `900` | whole number from 10 to 7200 seconds | How long building a rule's differential-test adapter may take, and its restore, each on its own; a restore or build still running is stopped and the test fails |
| `rules.verifierTimeoutSec` | `1800` | whole number from 1 to 7200 seconds | How long each step of a rule's proof check may take (a Lean build, rulecheck, the kernel replay, a native verifier); each runs without blocking the gate, and one still running is stopped and fails its rule at that step |
| `rules.approvals.trustedAuthors` | `[]` | account logins | The dedicated accounts whose comment on a review issue the rule gate trusts as the record of an owner's approval (the pipeline's PR bot); never the shared CI account |

Every setting is also in the [configuration reference](../configuration.md).
