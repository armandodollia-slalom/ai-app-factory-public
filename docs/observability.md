# Observability: where the agents' data goes

**Who reads this:** B setting up a metrics sink, C reading the records. Every stage records what its agents did and why, as JSON lines under `.factory/metrics/` in the app
repository. Each stream is one file per branch, `<stream>.jsonl.d/<branch>.jsonl`, so two open pipeline
branches never conflict on a metrics file; readers take the stream's own `<stream>.jsonl` (older records),
every branch file and, on the main checkout, the spool together. The main streams:

| Stream | One record per |
| --- | --- |
| `decisions.jsonl` | agent decision with its reasons (plans, verdicts, review findings, product bugs, triage) |
| `decision-outcomes.jsonl` | what happened to a decision later (escaped findings, human reopens, PR reviews, reverts) |
| `verifier-runs.jsonl`, `verifier-denials.jsonl`, `precheck-failures.jsonl`, `calibration.jsonl` | feature verification rounds, gaps, failed deterministic checks, audits |
| `arch-reviews.jsonl`, `pr-checks.jsonl` | architecture review rounds, PR check runs |
| `implement-runs.jsonl`, `subtask-runs.jsonl` | implement runs and their subtasks |
| `pr-check-returns.jsonl` | PR check findings sent back to implementation or to feature verification |
| `council-rounds.jsonl` | council sittings: members, executions, verdicts, adjudications ([council](ai-pipeline/council.md)) |
| `analysis-runs.jsonl`, `analysis-findings.jsonl`, `analysis-gate.jsonl`, `secret-decisions.jsonl`, `history-rewrites.jsonl` | static analysis runs and findings, the pre-push gate, secret decisions and folded commits ([analysis](ai-pipeline/analysis.md)) |
| `run-conditions.jsonl` | what a run met: the delivery's push, open and ready times, holds, host refusals, flaky tests, agents after ready |
| `escalations.jsonl`, `full-project-runs.jsonl`, `retro-observations.jsonl`, `retro-selftests.jsonl` | escalations, whole-project checks, the retro's observations and self-tests |
| `token-usage.jsonl` | every agent run's tokens, models, cache hits and cost ([costs](ai-pipeline/costs.md)) |

These files are the **local spool**. A stage appends to them and never waits on a remote service. Pipeline
branches commit them with their work; the main checkout never writes the tracked files and spools its own
commands' records to `.factory/state/metrics-spool/` instead ([configuration](configuration.md#where-metrics-are-written)).
In a [workspace member](workspace.md#metrics) nothing is committed: every checkout and worktree of the member spools to
the main checkout's spool. The workspace root spools its own records too.

Other records stay on the machine (`.factory/state/`, ignored by git): each run's record
(`implement/<KEY>.json` with its phase, `<KEY>.result.json` with its outcome, push, open and ready times,
holds and ready audit), its logs (`logs/`), and the escalation notes. The evidence a person reads is on the
ticket (findings, questions, Pending Review evidence, the epic's evidence comment) and in the PR body and the
review gate's notice.

## The sink

`metrics.sink` in `.factory/config.json` names the service the records are shipped to. The
[`setup-observability`](../skills/setup-observability/SKILL.md) skill chooses and configures it with you.

| Type | Service | Push | Read back |
| --- | --- | --- | --- |
| `none` | nothing leaves the machine (default) | | |
| `directory` | a shared folder or mounted bucket | yes | yes |
| `http` | a collector that takes and returns NDJSON | yes | yes |
| `command` | any CLI: `aws s3`, `gsutil`, `az`, `psql`, `bq` | yes | with a `pull` command |
| `otlp` | OpenTelemetry logs: Datadog, Honeycomb, Grafana | yes | no |

```bash
factory sink status | test | push | pull [--since <iso>]
factory sink pull --tickets [--since <iso>]      # the trace bundles on the tickets (below)
```

- **Push** ships what each stream gained since the last push (a byte offset per stream in
  `.factory/state/sink/`). It runs in the background after each agent turn (the Stop hook) and at the start
  of a retro. A failed push keeps its place and is retried by the next one.
- **Pull** brings a time window back into `.factory/state/sink/cache/`. The retro does this itself, then
  reads local and pulled records together without duplicates.
- Each shipped record carries `_id` (a hash of the original line), `_project`, `_stream` and `_host`.
- Secrets are written as `${ENV_VAR}` in the config and read from the environment when used.
- `"scope": "all"` on a readable sink lets the retro read every project in the store.

In a workspace member the sink's cursors and cache live in the main checkout's `.factory/state/sink/`, and the retro
of a member keeps only the store's records of its own project.

A sink that cannot be read back (OTLP) is for dashboards. The retro then covers only the checkout it runs
in; `factory sink status` and `factory retro status` both say so.

## Trace bundles

With `metrics.ticketBundles.enabled`, a ticket's records travel on the ticket itself, so a team without a shared store
still sees each other's runs in its retro. It is off by default: a card's move then attaches nothing and logs nothing
about bundles, and the retro pulls none.

**The attach.** When a card moves to Pending Review from another lane (`factory board review`, or the end of a run),
the board gathers every record of the shipped streams whose `story`, `ticket` or `stories` names the ticket, from this
checkout (its metrics files and its spool), and attaches them as `factory-trace-<KEY>-run<n>.jsonl.gz`. `<n>` counts
the ticket's bundles, so a later handoff after a failure attaches `run2`. A bundle bigger than
`metrics.ticketBundles.maxBytes` (10 MiB gzipped) is split into `-part1`, `-part2` and so on, each readable alone. When
the last story of an epic reaches Pending Review and the epic has no bundle yet, the epic gets one of its own records.
Every error is logged and the card's move stands. A tracker without attachments logs one line and attaches nothing.
Of the built-in trackers, Jira and Azure Boards take attachments.

A bundle is read by everyone who can open the ticket, so it carries less than the sink:

- Each record passes the [redaction](#redaction) boundary, and one its gate still refuses is dropped and counted.
- The envelope's `_host` is left out, a path in the user's home folder starts with `~`, and raw tool output (`errors`,
  `stderrTail`, `stdoutTail`) is replaced by `<field>Dropped: true`.
- The first line is a manifest (`kind`, `version`, `key`, `run`, `part`, `parts`, the workspace member, the factory
  version, the record counts) with a SHA-256 of the other lines. It holds no environment.

**The pull.** `factory sink pull --tickets [--since <iso>]` (and the retro, before it reads, when bundles are on) lists
the tickets updated since then on the board's scope and reads each one's bundles:

- Without `--since`, it starts one day before the last pull (the tracker may read the time in the searching user's
  time zone), and the first time `retro.windowDays` ago. Bundles it has seen are not downloaded again.
- A bundle counts only when its uploader is in `metrics.ticketBundles.authors` or is the account the tracker token
  belongs to. An attachment with no uploader is rejected, and so is one over `maxBytes`. These are checked again on
  every pull, so adding an author to the list lets that author's bundles in next time.
- A downloaded bundle must name its ticket, match its hash and its name, and inflate to at most 20 times `maxBytes`.
  One that fails is rejected and remembered, and never downloaded again.
- Accepted records go to `.factory/state/sink/bundles/<stream>`, marked with `_bundleAuthor` and without duplicates.
  Only the shipped streams are kept. `bundles.json` beside it holds the last pull, the bundles seen and the ones
  rejected.

The retro then reads local records, the sink's cache and the bundles' cache together. It reads the sink's cache only
after a sink pull that did not fail, and the bundles' cache whenever bundles are on.

In a [workspace](workspace.md), run `factory sink pull --tickets` in a member, not at the workspace root. Each member's
retro reads the bundles' cache of its own main checkout, so a pull at the root fills a cache no retro reads. Run it in
each member whose cache you want filled before its retro (a member's retro also pulls for itself before it reads).

`authors` holds tracker account ids, matched exactly (case counts). On Jira Cloud that is the `accountId`. On Jira
Data Center it is the user key (`JIRAUSER10001`, or an older lower-case key) ([Jira](providers/trackers/jira.md#trace-bundles)).
Azure Boards names no uploader for an attachment, so every bundle there is rejected for now.

## Redaction

Everything the harness writes or publishes, agents' results included, passes the redaction boundary
(`scripts/pipeline/lib/redact.mjs`): metrics, run records, decisions, usage rows, logs, lessons, PR bodies and
comments, ticket text, board evidence and every export to the sink. It replaces what the secret scanner's
rules detect, the values of token environment variables, and any value detected earlier in the run, with
`[redacted:<rule>]`; redaction itself never blocks a write. Values with the factory's placeholder marker are test data and stay. A guard test fails
when a writer or poster goes around the boundary.

Records that leave the machine are checked again by a scan gate: staged records are redacted in place and
scanned before the harness commits, the records a push carries are scanned before the push, and a sink
adapter's write operation is wrapped by `guardAdapter`. A value still detected after redaction blocks the
commit, push or export (`SecretGateError`). `redact-seen.jsonl` (hashes of seen values) is local only and never shipped. Details: [analysis.md, Secrets in records and posts](ai-pipeline/analysis.md#secrets-in-records-and-posts-redaction).

## Metrics and git

`.factory/metrics/` is committed by default, one file per branch and stream, with a union merge
(`.gitattributes`) for the older shared files, so records travel with their branch and the review gate reads
them in any checkout. `factory experiment` compares
its arms by reading each branch's committed metrics, so experiments rely on this default.

## Reports

```bash
factory metrics [--json] [--since <date>]    # every stage's own metrics
factory costs [KEY] [--epic <epic>]          # tokens, cache hits and cost per stage, ticket and epic
```
