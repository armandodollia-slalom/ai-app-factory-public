# Clean-code report of the generator

The clean-code measurements of the factory itself (GEN-19): `jscpd` clones in code and in the agent and skill
instructions, `lizard` functions over `analysis.complexity.maxCyclomatic` or `analysis.complexity.maxFunctionLines`,
literals and fallbacks that repeat a value with one source (the GEN-6 and GEN-18 checks), and dead code (exports
nothing names, modules nothing imports), over `scripts/`, `agents/`, `skills/`, `packs/`, `templates/` and `bin/`
(test code and fixtures aside), with the analysis gate's own tools. `baseline.json` measures the branch's base,
`triage.json` holds the decision on each item, `closing.json` measures the head, and `functions.json` lists the
functions of the files the branch changed that are over a limit at the base or the head. Regenerate them with
`--json docs/clean-code/baseline.json --at BASE`, `--json docs/clean-code/closing.json` and
`--functions docs/clean-code/functions.json --at BASE`, then render this page with `--markdown`.

## Totals

| Kind | Baseline | Closing |
| --- | --- | --- |
| clone | 27 | 26 |
| instruction-clone | 4 | 4 |
| complexity | 408 | 406 |
| repeat | 114 | 113 |
| dead-export | 1 | 1 |
| dead-file | 9 | 9 |

## By area

| Area | clone | instruction-clone | complexity | repeat | dead-export | dead-file |
| --- | --- | --- | --- | --- | --- | --- |
| PR check | 1 / 0 | 0 / 0 | 18 / 18 | 5 / 5 | 0 / 0 | 0 / 0 |
| analysis | 1 / 1 | 0 / 0 | 23 / 23 | 8 / 8 | 0 / 0 | 0 / 0 |
| board | 10 / 10 | 0 / 0 | 54 / 54 | 9 / 9 | 0 / 0 | 0 / 0 |
| council | 0 / 0 | 0 / 0 | 30 / 30 | 7 / 7 | 0 / 0 | 0 / 0 |
| docs build | 0 / 0 | 0 / 0 | 4 / 4 | 1 / 1 | 0 / 0 | 0 / 0 |
| factory | 0 / 0 | 0 / 0 | 20 / 20 | 13 / 13 | 0 / 0 | 0 / 0 |
| feature-verification | 1 / 1 | 0 / 0 | 11 / 11 | 4 / 4 | 0 / 0 | 0 / 0 |
| implement | 0 / 0 | 0 / 0 | 75 / 75 | 18 / 18 | 0 / 0 | 0 / 0 |
| lsp | 0 / 0 | 0 / 0 | 7 / 7 | 5 / 4 | 0 / 0 | 0 / 0 |
| models | 0 / 0 | 0 / 0 | 3 / 3 | 1 / 1 | 0 / 0 | 0 / 0 |
| packs | 1 / 1 | 0 / 0 | 5 / 5 | 0 / 0 | 0 / 0 | 9 / 9 |
| pipeline | 8 / 8 | 0 / 0 | 72 / 72 | 29 / 29 | 0 / 0 | 0 / 0 |
| pr-video | 0 / 0 | 0 / 0 | 26 / 26 | 4 / 4 | 0 / 0 | 0 / 0 |
| retro | 0 / 0 | 0 / 0 | 3 / 3 | 1 / 1 | 0 / 0 | 0 / 0 |
| review | 0 / 0 | 0 / 0 | 4 / 4 | 0 / 0 | 0 / 0 | 0 / 0 |
| review-gate | 0 / 0 | 0 / 0 | 27 / 26 | 2 / 2 | 0 / 0 | 0 / 0 |
| settings | 0 / 0 | 0 / 0 | 18 / 17 | 1 / 1 | 1 / 1 | 0 / 0 |
| skills | 0 / 0 | 4 / 4 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| stack | 0 / 0 | 0 / 0 | 1 / 1 | 2 / 2 | 0 / 0 | 0 / 0 |
| templates | 0 / 0 | 0 / 0 | 2 / 2 | 3 / 3 | 0 / 0 | 0 / 0 |
| teststack | 5 / 5 | 0 / 0 | 5 / 5 | 1 / 1 | 0 / 0 | 0 / 0 |

Each cell is baseline / closing.

## Triage: fixed

| Item | Batch | How | Status |
| --- | --- | --- | --- |
| `clone scripts/feature-verification/lib/verify.mjs ~ scripts/review/lib/review.mjs (7 lines)` | duplication | one helper gives a council's read-only check of the checkout (councilReadOnly), used by every stage | still there |
| `clone scripts/pr-check/pr-check.mjs ~ scripts/review/review.mjs (8 lines)` | proven rules | one stageHook (pipeline/lib/cli.mjs) dispatches a stage command's hook events; pr-check and review hand it their reset, stop and session-start | fixed |

## Triage: kept

- **2 item(s)**: templates/analysis/ci.mjs is copied into an application's repository and runs there without the factory, so it cannot import the factory's copy.

<details>

- `scripts/pipeline/lib/analysis/runner.mjs:124-129 and templates/analysis/ci.mjs:89-94` (clone)
- `scripts/pipeline/lib/ci/github-actions.mjs:36-44 and templates/analysis/ci.mjs:52-60` (clone)

</details>

- **408 item(s)**: a long or branching function that works and is tested; splitting it is a behaviour-preserving refactor of its own, with its own review, so it is a follow-up rather than part of these batches.

<details>

- `scripts/pipeline/lib/analysis/ci.mjs:133-161` (complexity, CCN 16, 29 lines)
- `scripts/pipeline/lib/analysis/commercial.mjs:19-34` (complexity, CCN 23, 16 lines)
- `scripts/pipeline/lib/analysis/commit-gate.mjs:91-127` (complexity, CCN 26, 37 lines)
- `scripts/pipeline/lib/analysis/commit-gate.mjs:60-86` (complexity, CCN 18, 27 lines)
- `scripts/pipeline/lib/analysis/doctor.mjs:27-82` (complexity, CCN 47, 56 lines)
- `scripts/pipeline/lib/analysis/fetch.mjs:76-131` (complexity, CCN 28, 56 lines)
- `scripts/pipeline/lib/analysis/fixloop.mjs:23-55` (complexity, CCN 20, 33 lines)
- `scripts/pipeline/lib/analysis/fixloop.mjs:131-173` (complexity, CCN 26, 43 lines)
- `scripts/pipeline/lib/analysis/history.mjs:38-96` (complexity, CCN 34, 59 lines)
- `scripts/pipeline/lib/analysis/licences.mjs:54-75` (complexity, CCN 22, 22 lines)
- `scripts/pipeline/lib/analysis/parsers.mjs:189-207` (complexity, CCN 25, 19 lines)
- `scripts/pipeline/lib/analysis/parsers.mjs:36-72` (complexity, CCN 30, 37 lines)
- `scripts/pipeline/lib/analysis/report.mjs:85-111` (complexity, CCN 20, 27 lines)
- `scripts/pipeline/lib/analysis/report.mjs:157-205` (complexity, CCN 54, 49 lines)
- `scripts/pipeline/lib/analysis/runner.mjs:212-239` (complexity, CCN 18, 28 lines)
- `scripts/pipeline/lib/analysis/runner.mjs:349-434` (complexity, CCN 41, 86 lines)
- `scripts/pipeline/lib/analysis/runner.mjs:146-208` (complexity, CCN 60, 63 lines)
- `scripts/pipeline/lib/analysis/scanners/github-code-scanning.mjs:38-58` (complexity, CCN 32, 21 lines)
- `scripts/pipeline/lib/analysis/scanners/index.mjs:92-132` (complexity, CCN 38, 41 lines)
- `scripts/pipeline/lib/analysis/scanners/index.mjs:39-59` (complexity, CCN 27, 21 lines)
- `scripts/pipeline/lib/analysis/scanners/semgrep.mjs:25-37` (complexity, CCN 26, 13 lines)
- `scripts/pipeline/lib/analysis/scanners/sonarqube.mjs:27-48` (complexity, CCN 29, 22 lines)
- `scripts/pipeline/lib/analysis/suppressions.mjs:9-45` (complexity, CCN 16, 37 lines)
- `scripts/board/board.mjs:92-401` (complexity, CCN 122, 310 lines)
- `scripts/board/board.mjs:515-551` (complexity, CCN 24, 37 lines)
- `scripts/board/lib/assets.mjs:14-35` (complexity, CCN 22, 22 lines)
- `scripts/board/lib/epics.mjs:115-140` (complexity, CCN 18, 26 lines)
- `scripts/board/lib/escalation.mjs:209-236` (complexity, CCN 30, 28 lines)
- `scripts/board/lib/escalation.mjs:418-450` (complexity, CCN 31, 33 lines)
- `scripts/board/lib/evidence.mjs:142-169` (complexity, CCN 17, 28 lines)
- `scripts/board/lib/flow.mjs:124-166` (complexity, CCN 32, 43 lines)
- `scripts/board/lib/legacy.mjs:67-163` (complexity, CCN 33, 97 lines)
- `scripts/board/lib/migrate.mjs:173-250` (complexity, CCN 32, 78 lines)
- `scripts/board/lib/migrate.mjs:376-406` (complexity, CCN 19, 31 lines)
- `scripts/board/lib/migrate.mjs:115-137` (complexity, CCN 17, 23 lines)
- `scripts/board/lib/migrate.mjs:293-366` (complexity, CCN 32, 74 lines)
- `scripts/board/lib/outcomes.mjs:14-53` (complexity, CCN 20, 40 lines)
- `scripts/board/lib/refresh.mjs:41-89` (complexity, CCN 20, 49 lines)
- `scripts/board/lib/source.mjs:195-262` (complexity, CCN 39, 68 lines)
- `scripts/board/lib/source.mjs:156-179` (complexity, CCN 17, 24 lines)
- `scripts/board/lib/sync.mjs:54-92` (complexity, CCN 19, 39 lines)
- `scripts/board/lib/ticket-commands.mjs:31-69` (complexity, CCN 22, 39 lines)
- `scripts/board/lib/ticket-commands.mjs:227-260` (complexity, CCN 17, 34 lines)
- `scripts/board/lib/ticket-commands.mjs:140-224` (complexity, CCN 50, 85 lines)
- `scripts/board/lib/ticket-commands.mjs:73-136` (complexity, CCN 23, 64 lines)
- `scripts/board/lib/trackers/azure-boards.mjs:56-474` (complexity, CCN 7, 419 lines)
- `scripts/board/lib/trackers/azure-boards.mjs:194-210` (complexity, CCN 18, 17 lines)
- `scripts/board/lib/trackers/azure-boards.mjs:98-123` (complexity, CCN 19, 26 lines)
- `scripts/board/lib/trackers/azure-boards.mjs:357-400` (complexity, CCN 21, 44 lines)
- `scripts/board/lib/trackers/azure-boards.mjs:212-235` (complexity, CCN 19, 24 lines)
- `scripts/board/lib/trackers/github.mjs:153-180` (complexity, CCN 16, 28 lines)
- `scripts/board/lib/trackers/github.mjs:43-682` (complexity, CCN 3, 640 lines)
- `scripts/board/lib/trackers/github.mjs:488-576` (complexity, CCN 30, 89 lines)
- `scripts/board/lib/trackers/github.mjs:218-237` (complexity, CCN 20, 20 lines)
- `scripts/board/lib/trackers/gitlab.mjs:43-314` (complexity, CCN 8, 272 lines)
- `scripts/board/lib/trackers/http.mjs:42-77` (complexity, CCN 31, 36 lines)
- `scripts/board/lib/trackers/jira.mjs:209-219` (complexity, CCN 18, 11 lines)
- `scripts/board/lib/trackers/jira.mjs:87-113` (complexity, CCN 25, 27 lines)
- `scripts/board/lib/trackers/jira.mjs:40-491` (complexity, CCN 8, 452 lines)
- `scripts/board/lib/trackers/jira.mjs:119-139` (complexity, CCN 17, 21 lines)
- `scripts/board/lib/trackers/jira.mjs:367-414` (complexity, CCN 24, 48 lines)
- `scripts/board/lib/trackers/jira.mjs:221-240` (complexity, CCN 25, 20 lines)
- `scripts/board/lib/trackers/linear.mjs:25-308` (complexity, CCN 5, 284 lines)
- `scripts/board/lib/trackers/linear.mjs:144-162` (complexity, CCN 20, 19 lines)
- `scripts/board/lib/trackers/markdown.mjs:404-437` (complexity, CCN 17, 34 lines)
- `scripts/board/lib/trackers/markdown.mjs:467-503` (complexity, CCN 32, 37 lines)
- `scripts/board/lib/trackers/markdown.mjs:446-465` (complexity, CCN 26, 20 lines)
- `scripts/board/lib/trackers/markdown.mjs:937-985` (complexity, CCN 21, 49 lines)
- `scripts/board/lib/trackers/markdown.mjs:884-924` (complexity, CCN 22, 41 lines)
- `scripts/board/lib/trackers/markdown.mjs:817-841` (complexity, CCN 16, 25 lines)
- `scripts/board/lib/trackers/markdown.mjs:277-288` (complexity, CCN 19, 12 lines)
- `scripts/board/lib/trackers/markdown.mjs:41-109` (complexity, CCN 33, 69 lines)
- `scripts/board/lib/trackers/markdown.mjs:848-875` (complexity, CCN 17, 28 lines)
- `scripts/board/lib/trackers/markdown.mjs:167-248` (complexity, CCN 32, 82 lines)
- `scripts/board/lib/trackers/markdown.mjs:130-164` (complexity, CCN 20, 35 lines)
- `scripts/board/lib/trackers/markdown.mjs:583-657` (complexity, CCN 34, 75 lines)
- `scripts/board/lib/trackers/markdown.mjs:706-780` (complexity, CCN 24, 75 lines)
- `scripts/pipeline/lib/council-config.mjs:105-139` (complexity, CCN 39, 35 lines)
- `scripts/pipeline/lib/council.mjs:818-917` (complexity, CCN 50, 100 lines)
- `scripts/pipeline/lib/council.mjs:1147-1168` (complexity, CCN 24, 22 lines)
- `scripts/pipeline/lib/council.mjs:1733-1767` (complexity, CCN 27, 35 lines)
- `scripts/pipeline/lib/council.mjs:1389-1464` (complexity, CCN 24, 76 lines)
- `scripts/pipeline/lib/council.mjs:1628-1684` (complexity, CCN 36, 57 lines)
- `scripts/pipeline/lib/council.mjs:1798-1824` (complexity, CCN 18, 27 lines)
- `scripts/pipeline/lib/council.mjs:661-684` (complexity, CCN 23, 24 lines)
- `scripts/pipeline/lib/council.mjs:773-1022` (complexity, CCN 96, 250 lines)
- `scripts/pipeline/lib/council.mjs:1570-1624` (complexity, CCN 30, 55 lines)
- `scripts/pipeline/lib/council.mjs:452-506` (complexity, CCN 17, 55 lines)
- `scripts/pipeline/lib/council.mjs:582-595` (complexity, CCN 20, 14 lines)
- `scripts/pipeline/lib/council.mjs:1300-1340` (complexity, CCN 27, 41 lines)
- `scripts/pipeline/lib/finding-route.mjs:137-165` (complexity, CCN 18, 29 lines)
- `scripts/pipeline/lib/finding-route.mjs:78-98` (complexity, CCN 23, 21 lines)
- `scripts/pipeline/lib/finding-route.mjs:114-130` (complexity, CCN 18, 17 lines)
- `scripts/pipeline/lib/findings.mjs:81-88` (complexity, CCN 16, 8 lines)
- `scripts/pipeline/lib/findings.mjs:141-153` (complexity, CCN 26, 13 lines)
- `scripts/pipeline/lib/findings.mjs:112-125` (complexity, CCN 22, 14 lines)
- `scripts/pipeline/lib/findings.mjs:73-105` (complexity, CCN 18, 33 lines)
- `scripts/pipeline/lib/intercom-room.mjs:375-400` (complexity, CCN 31, 26 lines)
- `scripts/pipeline/lib/intercom-room.mjs:213-237` (complexity, CCN 19, 25 lines)
- `scripts/pipeline/lib/intercom-server.mjs:152-214` (complexity, CCN 42, 63 lines)
- `scripts/pipeline/lib/intercom-server.mjs:71-81` (complexity, CCN 16, 11 lines)
- `scripts/pipeline/lib/intercom.mjs:276-317` (complexity, CCN 23, 42 lines)
- `scripts/pipeline/lib/intercom.mjs:184-268` (complexity, CCN 39, 85 lines)
- `scripts/pipeline/lib/scorecard.mjs:71-166` (complexity, CCN 42, 96 lines)
- `scripts/pipeline/lib/selection.mjs:144-200` (complexity, CCN 26, 57 lines)
- `scripts/pipeline/lib/selection.mjs:88-118` (complexity, CCN 26, 31 lines)
- `scripts/pipeline/lib/selection.mjs:298-380` (complexity, CCN 20, 83 lines)
- `scripts/docs/lib/flow-eval.mjs:28-45` (complexity, CCN 17, 18 lines)
- `scripts/docs/lib/flow-eval.mjs:142-201` (complexity, CCN 16, 60 lines)
- `scripts/docs/lib/flow-eval.mjs:206-260` (complexity, CCN 32, 55 lines)
- `scripts/docs/lib/spine.mjs:57-81` (complexity, CCN 17, 25 lines)
- `scripts/factory/analysis.mjs:21-100` (complexity, CCN 47, 80 lines)
- `scripts/factory/factory.mjs:126-309` (complexity, CCN 101, 184 lines)
- `scripts/factory/factory.mjs:320-571` (complexity, CCN 130, 252 lines)
- `scripts/factory/lib/adapters.mjs:48-135` (complexity, CCN 62, 88 lines)
- `scripts/factory/lib/code-host.mjs:25-58` (complexity, CCN 33, 34 lines)
- `scripts/factory/lib/detect.mjs:68-148` (complexity, CCN 47, 81 lines)
- `scripts/factory/lib/init.mjs:22-75` (complexity, CCN 19, 54 lines)
- `scripts/factory/lib/interview.mjs:213-250` (complexity, CCN 24, 38 lines)
- `scripts/factory/lib/pre-open-ci.mjs:53-81` (complexity, CCN 20, 29 lines)
- `scripts/factory/lib/prune.mjs:221-250` (complexity, CCN 23, 30 lines)
- `scripts/factory/lib/prune.mjs:374-421` (complexity, CCN 22, 48 lines)
- `scripts/factory/lib/prune.mjs:280-344` (complexity, CCN 32, 65 lines)
- `scripts/factory/lib/prune.mjs:725-764` (complexity, CCN 27, 40 lines)
- `scripts/factory/lib/prune.mjs:687-719` (complexity, CCN 30, 33 lines)
- `scripts/factory/lib/prune.mjs:826-846` (complexity, CCN 18, 21 lines)
- `scripts/factory/lib/render.mjs:580-598` (complexity, CCN 17, 19 lines)
- `scripts/factory/lib/render.mjs:366-482` (complexity, CCN 34, 117 lines)
- `scripts/factory/lib/render.mjs:550-577` (complexity, CCN 16, 28 lines)
- `scripts/factory/policy-library.mjs:90-200` (complexity, CCN 49, 111 lines)
- `scripts/factory/sink.mjs:16-66` (complexity, CCN 28, 51 lines)
- `scripts/feature-verification/feature-verification.mjs:120-308` (complexity, CCN 72, 189 lines)
- `scripts/feature-verification/lib/plans.mjs:61-108` (complexity, CCN 38, 48 lines)
- `scripts/feature-verification/lib/runners.mjs:261-294` (complexity, CCN 17, 34 lines)
- `scripts/feature-verification/lib/verify.mjs:38-50` (complexity, CCN 16, 13 lines)
- `scripts/feature-verification/lib/verify.mjs:241-249` (complexity, CCN 16, 9 lines)
- `scripts/feature-verification/lib/verify.mjs:192-275` (complexity, CCN 21, 84 lines)
- `scripts/feature-verification/lib/verify.mjs:31-74` (complexity, CCN 25, 44 lines)
- `scripts/feature-verification/lib/workflows.mjs:725-758` (complexity, CCN 17, 34 lines)
- `scripts/feature-verification/lib/workflows.mjs:795-971` (complexity, CCN 61, 177 lines)
- `scripts/feature-verification/lib/workflows.mjs:256-398` (complexity, CCN 50, 143 lines)
- `scripts/feature-verification/lib/workflows.mjs:465-633` (complexity, CCN 63, 169 lines)
- `scripts/implement/implement.mjs:227-504` (complexity, CCN 134, 278 lines)
- `scripts/implement/implement.mjs:104-206` (complexity, CCN 59, 103 lines)
- `scripts/implement/lib/analysis-gate.mjs:173-221` (complexity, CCN 30, 49 lines)
- `scripts/implement/lib/analysis-gate.mjs:39-80` (complexity, CCN 21, 42 lines)
- `scripts/implement/lib/batch.mjs:29-71` (complexity, CCN 25, 43 lines)
- `scripts/implement/lib/ci-parity.mjs:95-136` (complexity, CCN 20, 42 lines)
- `scripts/implement/lib/ci-wait.mjs:346-375` (complexity, CCN 26, 30 lines)
- `scripts/implement/lib/ci-wait.mjs:203-245` (complexity, CCN 47, 43 lines)
- `scripts/implement/lib/ci-wait.mjs:31-48` (complexity, CCN 20, 18 lines)
- `scripts/implement/lib/ci-wait.mjs:250-266` (complexity, CCN 21, 17 lines)
- `scripts/implement/lib/ci-wait.mjs:75-115` (complexity, CCN 33, 41 lines)
- `scripts/implement/lib/decisions.mjs:49-71` (complexity, CCN 25, 23 lines)
- `scripts/implement/lib/decisions.mjs:232-282` (complexity, CCN 49, 51 lines)
- `scripts/implement/lib/decisions.mjs:296-312` (complexity, CCN 17, 17 lines)
- `scripts/implement/lib/decisions.mjs:157-186` (complexity, CCN 28, 30 lines)
- `scripts/implement/lib/disputes.mjs:58-82` (complexity, CCN 17, 25 lines)
- `scripts/implement/lib/epic-plan.mjs:378-395` (complexity, CCN 16, 18 lines)
- `scripts/implement/lib/epic-plan.mjs:205-255` (complexity, CCN 21, 51 lines)
- `scripts/implement/lib/epic-plan.mjs:465-492` (complexity, CCN 42, 28 lines)
- `scripts/implement/lib/epic-plan.mjs:262-325` (complexity, CCN 35, 64 lines)
- `scripts/implement/lib/epic.mjs:713-1006` (complexity, CCN 162, 294 lines)
- `scripts/implement/lib/epic.mjs:504-710` (complexity, CCN 98, 207 lines)
- `scripts/implement/lib/epic.mjs:82-93` (complexity, CCN 19, 12 lines)
- `scripts/implement/lib/epic.mjs:1162-1174` (complexity, CCN 19, 13 lines)
- `scripts/implement/lib/epic.mjs:375-393` (complexity, CCN 21, 19 lines)
- `scripts/implement/lib/epic.mjs:160-200` (complexity, CCN 24, 41 lines)
- `scripts/implement/lib/epic.mjs:101-132` (complexity, CCN 16, 32 lines)
- `scripts/implement/lib/epic.mjs:464-502` (complexity, CCN 19, 39 lines)
- `scripts/implement/lib/epic.mjs:1074-1159` (complexity, CCN 23, 86 lines)
- `scripts/implement/lib/gitops.mjs:143-169` (complexity, CCN 16, 27 lines)
- `scripts/implement/lib/implement.mjs:1839-1977` (complexity, CCN 68, 139 lines)
- `scripts/implement/lib/implement.mjs:1465-1667` (complexity, CCN 107, 203 lines)
- `scripts/implement/lib/implement.mjs:2263-2291` (complexity, CCN 27, 29 lines)
- `scripts/implement/lib/implement.mjs:785-1378` (complexity, CCN 278, 594 lines)
- `scripts/implement/lib/implement.mjs:230-322` (complexity, CCN 72, 93 lines)
- `scripts/implement/lib/implement.mjs:2099-2110` (complexity, CCN 18, 12 lines)
- `scripts/implement/lib/implement.mjs:2071-2077` (complexity, CCN 17, 7 lines)
- `scripts/implement/lib/implement.mjs:473-548` (complexity, CCN 34, 76 lines)
- `scripts/implement/lib/implement.mjs:1682-1715` (complexity, CCN 28, 34 lines)
- `scripts/implement/lib/implement.mjs:714-742` (complexity, CCN 26, 29 lines)
- `scripts/implement/lib/implement.mjs:341-395` (complexity, CCN 29, 55 lines)
- `scripts/implement/lib/implement.mjs:2133-2153` (complexity, CCN 21, 21 lines)
- `scripts/implement/lib/implement.mjs:192-221` (complexity, CCN 17, 30 lines)
- `scripts/implement/lib/implement.mjs:410-467` (complexity, CCN 27, 58 lines)
- `scripts/implement/lib/implement.mjs:2008-2045` (complexity, CCN 33, 38 lines)
- `scripts/implement/lib/lsp.mjs:172-191` (complexity, CCN 17, 20 lines)
- `scripts/implement/lib/lsp.mjs:71-199` (complexity, CCN 7, 129 lines)
- `scripts/implement/lib/lsp.mjs:101-139` (complexity, CCN 24, 39 lines)
- `scripts/implement/lib/mockups.mjs:154-255` (complexity, CCN 1, 102 lines)
- `scripts/implement/lib/mockups.mjs:110-120` (complexity, CCN 19, 11 lines)
- `scripts/implement/lib/mockups.mjs:211-247` (complexity, CCN 16, 37 lines)
- `scripts/implement/lib/mockups.mjs:288-345` (complexity, CCN 17, 58 lines)
- `scripts/implement/lib/mockups.mjs:170-210` (complexity, CCN 23, 41 lines)
- `scripts/implement/lib/orchestrate.mjs:131-160` (complexity, CCN 25, 30 lines)
- `scripts/implement/lib/orchestrate.mjs:547-751` (complexity, CCN 60, 205 lines)
- `scripts/implement/lib/orchestrate.mjs:237-298` (complexity, CCN 22, 62 lines)
- `scripts/implement/lib/orchestrate.mjs:1046-1121` (complexity, CCN 32, 76 lines)
- `scripts/implement/lib/orchestrate.mjs:839-898` (complexity, CCN 19, 60 lines)
- `scripts/implement/lib/orchestrate.mjs:362-411` (complexity, CCN 18, 50 lines)
- `scripts/implement/lib/plan.mjs:55-63` (complexity, CCN 17, 9 lines)
- `scripts/implement/lib/plan.mjs:279-317` (complexity, CCN 40, 39 lines)
- `scripts/implement/lib/plan.mjs:333-349` (complexity, CCN 18, 17 lines)
- `scripts/implement/lib/plan.mjs:118-142` (complexity, CCN 20, 25 lines)
- `scripts/implement/lib/plan.mjs:37-51` (complexity, CCN 20, 15 lines)
- `scripts/implement/lib/plan.mjs:236-329` (complexity, CCN 43, 94 lines)
- `scripts/implement/lib/pr-check-return.mjs:53-77` (complexity, CCN 25, 25 lines)
- `scripts/implement/lib/pr-check-return.mjs:101-125` (complexity, CCN 20, 25 lines)
- `scripts/implement/lib/pre-open.mjs:289-306` (complexity, CCN 18, 18 lines)
- `scripts/implement/lib/pre-open.mjs:120-143` (complexity, CCN 23, 24 lines)
- `scripts/implement/lib/pre-open.mjs:229-266` (complexity, CCN 23, 38 lines)
- `scripts/implement/lib/requeue.mjs:73-124` (complexity, CCN 36, 52 lines)
- `scripts/implement/lib/resources.mjs:53-79` (complexity, CCN 19, 27 lines)
- `scripts/implement/lib/resources.mjs:92-113` (complexity, CCN 20, 22 lines)
- `scripts/implement/lib/stop.mjs:53-85` (complexity, CCN 26, 33 lines)
- `scripts/implement/requeue-schedule.mjs:77-136` (complexity, CCN 25, 60 lines)
- `scripts/lsp/check.mjs:39-164` (complexity, CCN 26, 126 lines)
- `scripts/lsp/lib/common.mjs:234-263` (complexity, CCN 21, 30 lines)
- `scripts/lsp/lib/common.mjs:30-49` (complexity, CCN 17, 20 lines)
- `scripts/lsp/lib/daemon.mjs:52-76` (complexity, CCN 16, 25 lines)
- `scripts/lsp/lib/daemon.mjs:110-608` (complexity, CCN 12, 499 lines)
- `scripts/lsp/lspd.mjs:179-250` (complexity, CCN 40, 72 lines)
- `scripts/lsp/setup.mjs:55-82` (complexity, CCN 17, 28 lines)
- `scripts/models/lib/models.mjs:361-409` (complexity, CCN 21, 49 lines)
- `scripts/models/lib/models.mjs:284-313` (complexity, CCN 17, 30 lines)
- `scripts/models/models.mjs:41-105` (complexity, CCN 47, 65 lines)
- `packs/commercial/parsers/veracode-pipeline.mjs:11-27` (complexity, CCN 19, 17 lines)
- `packs/dotnet/analysis/nuget-audit.mjs:12-34` (complexity, CCN 20, 23 lines)
- `packs/dotnet/pr-video/aspnet-minimal-api.mjs:30-44` (complexity, CCN 18, 15 lines)
- `packs/dotnet/stack/aspire-publish.mjs:81-156` (complexity, CCN 44, 76 lines)
- `packs/rust/analysis/cargo-deny.mjs:4-23` (complexity, CCN 18, 20 lines)
- `scripts/pipeline/lib/agents.mjs:194-291` (complexity, CCN 41, 98 lines)
- `scripts/pipeline/lib/agents.mjs:295-357` (complexity, CCN 22, 63 lines)
- `scripts/pipeline/lib/agents.mjs:384-410` (complexity, CCN 16, 27 lines)
- `scripts/pipeline/lib/agents.mjs:483-501` (complexity, CCN 22, 19 lines)
- `scripts/pipeline/lib/agents.mjs:506-567` (complexity, CCN 20, 62 lines)
- `scripts/pipeline/lib/bot-setup.mjs:156-203` (complexity, CCN 21, 48 lines)
- `scripts/pipeline/lib/bot-setup.mjs:206-239` (complexity, CCN 26, 34 lines)
- `scripts/pipeline/lib/bot.mjs:178-194` (complexity, CCN 19, 17 lines)
- `scripts/pipeline/lib/bot.mjs:83-100` (complexity, CCN 19, 18 lines)
- `scripts/pipeline/lib/bot.mjs:389-439` (complexity, CCN 26, 51 lines)
- `scripts/pipeline/lib/ci/circleci.mjs:56-75` (complexity, CCN 17, 20 lines)
- `scripts/pipeline/lib/ci/evidence.mjs:22-52` (complexity, CCN 27, 31 lines)
- `scripts/pipeline/lib/ci/evidence.mjs:83-126` (complexity, CCN 22, 44 lines)
- `scripts/pipeline/lib/ci/github-actions.mjs:152-171` (complexity, CCN 26, 20 lines)
- `scripts/pipeline/lib/ci/github-actions.mjs:98-118` (complexity, CCN 18, 21 lines)
- `scripts/pipeline/lib/ci/github-actions.mjs:197-224` (complexity, CCN 21, 28 lines)
- `scripts/pipeline/lib/ci/github-actions.mjs:72-95` (complexity, CCN 25, 24 lines)
- `scripts/pipeline/lib/ci/jenkins.mjs:54-69` (complexity, CCN 20, 16 lines)
- `scripts/pipeline/lib/costs.mjs:18-86` (complexity, CCN 19, 69 lines)
- `scripts/pipeline/lib/decisions.mjs:54-62` (complexity, CCN 16, 9 lines)
- `scripts/pipeline/lib/experiment.mjs:140-174` (complexity, CCN 20, 35 lines)
- `scripts/pipeline/lib/experiment.mjs:279-314` (complexity, CCN 20, 36 lines)
- `scripts/pipeline/lib/external.mjs:24-41` (complexity, CCN 29, 18 lines)
- `scripts/pipeline/lib/external.mjs:115-151` (complexity, CCN 20, 37 lines)
- `scripts/pipeline/lib/factory-guard.mjs:408-459` (complexity, CCN 19, 52 lines)
- `scripts/pipeline/lib/factory-guard.mjs:478-534` (complexity, CCN 36, 57 lines)
- `scripts/pipeline/lib/factory-guard.mjs:80-107` (complexity, CCN 19, 28 lines)
- `scripts/pipeline/lib/factory-guard.mjs:43-71` (complexity, CCN 19, 29 lines)
- `scripts/pipeline/lib/factory-guard.mjs:211-300` (complexity, CCN 65, 90 lines)
- `scripts/pipeline/lib/git.mjs:13-33` (complexity, CCN 17, 21 lines)
- `scripts/pipeline/lib/hosts/azure-devops.mjs:57-348` (complexity, CCN 12, 292 lines)
- `scripts/pipeline/lib/hosts/azure-devops.mjs:256-267` (complexity, CCN 17, 12 lines)
- `scripts/pipeline/lib/hosts/azure-devops.mjs:79-102` (complexity, CCN 16, 24 lines)
- `scripts/pipeline/lib/hosts/bitbucket.mjs:63-322` (complexity, CCN 12, 260 lines)
- `scripts/pipeline/lib/hosts/bitbucket.mjs:35-61` (complexity, CCN 21, 27 lines)
- `scripts/pipeline/lib/hosts/github.mjs:116-462` (complexity, CCN 17, 347 lines)
- `scripts/pipeline/lib/hosts/github.mjs:434-456` (complexity, CCN 19, 23 lines)
- `scripts/pipeline/lib/hosts/github.mjs:131-145` (complexity, CCN 18, 15 lines)
- `scripts/pipeline/lib/hosts/github.mjs:35-61` (complexity, CCN 24, 27 lines)
- `scripts/pipeline/lib/hosts/github.mjs:225-242` (complexity, CCN 17, 18 lines)
- `scripts/pipeline/lib/hosts/gitlab.mjs:97-404` (complexity, CCN 8, 308 lines)
- `scripts/pipeline/lib/hosts/gitlab.mjs:375-397` (complexity, CCN 21, 23 lines)
- `scripts/pipeline/lib/hosts/gitlab.mjs:32-57` (complexity, CCN 28, 26 lines)
- `scripts/pipeline/lib/hosts/gitlab.mjs:203-224` (complexity, CCN 27, 22 lines)
- `scripts/pipeline/lib/hosts/http.mjs:35-93` (complexity, CCN 50, 59 lines)
- `scripts/pipeline/lib/hosts/index.mjs:194-236` (complexity, CCN 20, 43 lines)
- `scripts/pipeline/lib/hosts/index.mjs:54-65` (complexity, CCN 33, 12 lines)
- `scripts/pipeline/lib/hosts/refusal.mjs:64-107` (complexity, CCN 17, 44 lines)
- `scripts/pipeline/lib/instruction-check.mjs:219-255` (complexity, CCN 17, 37 lines)
- `scripts/pipeline/lib/instruction-check.mjs:133-178` (complexity, CCN 38, 46 lines)
- `scripts/pipeline/lib/lint.mjs:89-129` (complexity, CCN 26, 41 lines)
- `scripts/pipeline/lib/policy-topology.mjs:98-135` (complexity, CCN 27, 38 lines)
- `scripts/pipeline/lib/policy-topology.mjs:78-137` (complexity, CCN 20, 60 lines)
- `scripts/pipeline/lib/pool.mjs:63-83` (complexity, CCN 19, 21 lines)
- `scripts/pipeline/lib/pool.mjs:87-127` (complexity, CCN 35, 41 lines)
- `scripts/pipeline/lib/products.mjs:71-117` (complexity, CCN 47, 47 lines)
- `scripts/pipeline/lib/products.mjs:145-157` (complexity, CCN 34, 13 lines)
- `scripts/pipeline/lib/providers/conformance.mjs:30-181` (complexity, CCN 63, 152 lines)
- `scripts/pipeline/lib/providers/conformance.mjs:39-56` (complexity, CCN 19, 18 lines)
- `scripts/pipeline/lib/providers/custom.mjs:41-63` (complexity, CCN 34, 23 lines)
- `scripts/pipeline/lib/story-guard.mjs:342-374` (complexity, CCN 22, 33 lines)
- `scripts/pipeline/lib/story-guard.mjs:114-174` (complexity, CCN 25, 61 lines)
- `scripts/pipeline/lib/story-guard.mjs:248-302` (complexity, CCN 45, 55 lines)
- `scripts/pipeline/lib/story-guard.mjs:381-390` (complexity, CCN 17, 10 lines)
- `scripts/pipeline/lib/story-guard.mjs:313-332` (complexity, CCN 20, 20 lines)
- `scripts/pipeline/lib/story-guard.mjs:65-79` (complexity, CCN 16, 15 lines)
- `scripts/pipeline/lib/tickets.mjs:81-94` (complexity, CCN 16, 14 lines)
- `scripts/pipeline/lib/usage.mjs:183-242` (complexity, CCN 27, 60 lines)
- `scripts/pipeline/lib/util.mjs:70-93` (complexity, CCN 28, 24 lines)
- `scripts/pipeline/lib/util.mjs:157-172` (complexity, CCN 21, 16 lines)
- `scripts/pipeline/lib/util.mjs:352-364` (complexity, CCN 16, 13 lines)
- `scripts/pipeline/pipeline.mjs:86-266` (complexity, CCN 76, 181 lines)
- `scripts/pr-check/lib/context.mjs:95-146` (complexity, CCN 39, 52 lines)
- `scripts/pr-check/lib/decision-body.mjs:36-59` (complexity, CCN 17, 24 lines)
- `scripts/pr-check/lib/decision-body.mjs:9-31` (complexity, CCN 16, 23 lines)
- `scripts/pr-check/lib/loop.mjs:986-1006` (complexity, CCN 19, 21 lines)
- `scripts/pr-check/lib/loop.mjs:376-399` (complexity, CCN 24, 24 lines)
- `scripts/pr-check/lib/loop.mjs:698-738` (complexity, CCN 32, 41 lines)
- `scripts/pr-check/lib/loop.mjs:771-851` (complexity, CCN 31, 81 lines)
- `scripts/pr-check/lib/loop.mjs:297-321` (complexity, CCN 24, 25 lines)
- `scripts/pr-check/lib/loop.mjs:604-659` (complexity, CCN 18, 56 lines)
- `scripts/pr-check/lib/loop.mjs:342-374` (complexity, CCN 17, 33 lines)
- `scripts/pr-check/lib/loop.mjs:1100-1284` (complexity, CCN 72, 185 lines)
- `scripts/pr-check/lib/loop.mjs:949-1052` (complexity, CCN 44, 104 lines)
- `scripts/pr-check/lib/loop.mjs:196-286` (complexity, CCN 67, 91 lines)
- `scripts/pr-check/lib/report.mjs:6-63` (complexity, CCN 41, 58 lines)
- `scripts/pr-check/lib/video.mjs:25-60` (complexity, CCN 16, 36 lines)
- `scripts/pr-check/pr-check.mjs:77-347` (complexity, CCN 132, 271 lines)
- `scripts/pr-check/pr-check.mjs:540-654` (complexity, CCN 58, 115 lines)
- `scripts/pr-check/pr-check.mjs:667-709` (complexity, CCN 22, 43 lines)
- `scripts/pr-video/lib/api-evidence.mjs:942-1025` (complexity, CCN 28, 84 lines)
- `scripts/pr-video/lib/api-evidence.mjs:733-810` (complexity, CCN 22, 78 lines)
- `scripts/pr-video/lib/api-evidence.mjs:236-293` (complexity, CCN 44, 58 lines)
- `scripts/pr-video/lib/api-evidence.mjs:218-382` (complexity, CCN 37, 165 lines)
- `scripts/pr-video/lib/api-evidence.mjs:547-669` (complexity, CCN 79, 123 lines)
- `scripts/pr-video/lib/api-evidence.mjs:1093-1114` (complexity, CCN 23, 22 lines)
- `scripts/pr-video/lib/api-evidence.mjs:1050-1082` (complexity, CCN 17, 33 lines)
- `scripts/pr-video/lib/api-evidence.mjs:1138-1175` (complexity, CCN 23, 38 lines)
- `scripts/pr-video/lib/api-summary.mjs:114-138` (complexity, CCN 23, 25 lines)
- `scripts/pr-video/lib/api-summary.mjs:419-455` (complexity, CCN 20, 37 lines)
- `scripts/pr-video/lib/api-summary.mjs:369-389` (complexity, CCN 19, 21 lines)
- `scripts/pr-video/lib/bugpair.mjs:92-129` (complexity, CCN 17, 38 lines)
- `scripts/pr-video/lib/local.mjs:177-241` (complexity, CCN 28, 65 lines)
- `scripts/pr-video/lib/local.mjs:244-354` (complexity, CCN 52, 111 lines)
- `scripts/pr-video/lib/local.mjs:79-157` (complexity, CCN 65, 79 lines)
- `scripts/pr-video/lib/pr-video.mjs:71-125` (complexity, CCN 24, 55 lines)
- `scripts/pr-video/lib/render.mjs:69-103` (complexity, CCN 18, 35 lines)
- `scripts/pr-video/lib/render.mjs:207-228` (complexity, CCN 16, 22 lines)
- `scripts/pr-video/lib/render.mjs:270-327` (complexity, CCN 39, 58 lines)
- `scripts/pr-video/lib/script.mjs:231-276` (complexity, CCN 41, 46 lines)
- `scripts/pr-video/lib/script.mjs:116-135` (complexity, CCN 17, 20 lines)
- `scripts/pr-video/lib/script.mjs:30-77` (complexity, CCN 17, 48 lines)
- `scripts/pr-video/lib/script.mjs:354-413` (complexity, CCN 36, 60 lines)
- `scripts/pr-video/lib/script.mjs:219-290` (complexity, CCN 23, 72 lines)
- `scripts/pr-video/lib/tools.mjs:90-129` (complexity, CCN 22, 40 lines)
- `scripts/pr-video/pr-video.mjs:89-265` (complexity, CCN 87, 177 lines)
- `scripts/retro/lib/lessons.mjs:459-496` (complexity, CCN 17, 38 lines)
- `scripts/retro/lib/lessons.mjs:641-842` (complexity, CCN 112, 202 lines)
- `scripts/retro/retro.mjs:48-125` (complexity, CCN 44, 78 lines)
- `scripts/review/lib/review.mjs:147-232` (complexity, CCN 28, 86 lines)
- `scripts/review/lib/review.mjs:510-587` (complexity, CCN 26, 78 lines)
- `scripts/review/lib/review.mjs:336-403` (complexity, CCN 32, 68 lines)
- `scripts/review/review.mjs:23-94` (complexity, CCN 26, 72 lines)
- `scripts/review-gate/lib/assessment.mjs:162-191` (complexity, CCN 16, 30 lines)
- `scripts/review-gate/lib/confidence.mjs:22-48` (complexity, CCN 23, 27 lines)
- `scripts/review-gate/lib/gate.mjs:65-111` (complexity, CCN 41, 47 lines)
- `scripts/review-gate/lib/gate.mjs:119-146` (complexity, CCN 16, 28 lines)
- `scripts/review-gate/lib/gate.mjs:148-193` (complexity, CCN 49, 46 lines)
- `scripts/review-gate/lib/github.mjs:168-200` (complexity, CCN 33, 33 lines)
- `scripts/review-gate/lib/github.mjs:40-60` (complexity, CCN 17, 21 lines)
- `scripts/review-gate/lib/pr-review.mjs:62-108` (complexity, CCN 24, 47 lines)
- `scripts/review-gate/lib/pr-review.mjs:19-58` (complexity, CCN 17, 40 lines)
- `scripts/review-gate/lib/publish.mjs:48-77` (complexity, CCN 17, 30 lines)
- `scripts/review-gate/lib/publish.mjs:127-170` (complexity, CCN 34, 44 lines)
- `scripts/review-gate/lib/quorum.mjs:21-37` (complexity, CCN 16, 17 lines)
- `scripts/review-gate/lib/rejections.mjs:170-219` (complexity, CCN 36, 50 lines)
- `scripts/review-gate/lib/rejections.mjs:88-124` (complexity, CCN 24, 37 lines)
- `scripts/review-gate/lib/review-retro.mjs:68-89` (complexity, CCN 24, 22 lines)
- `scripts/review-gate/lib/severity.mjs:16-28` (complexity, CCN 17, 13 lines)
- `scripts/review-gate/lib/sync.mjs:86-97` (complexity, CCN 24, 12 lines)
- `scripts/review-gate/lib/sync.mjs:263-310` (complexity, CCN 28, 48 lines)
- `scripts/review-gate/lib/sync.mjs:346-411` (complexity, CCN 24, 66 lines)
- `scripts/review-gate/lib/sync.mjs:168-182` (complexity, CCN 17, 15 lines)
- `scripts/review-gate/lib/sync.mjs:75-137` (complexity, CCN 44, 63 lines)
- `scripts/review-gate/lib/sync.mjs:52-71` (complexity, CCN 20, 20 lines)
- `scripts/review-gate/lib/sync.mjs:184-216` (complexity, CCN 18, 33 lines)
- `scripts/review-gate/lib/sync.mjs:228-332` (complexity, CCN 11, 105 lines)
- `scripts/review-gate/lib/systems.mjs:18-52` (complexity, CCN 24, 35 lines)
- `scripts/review-gate/lib/triage-section.mjs:13-38` (complexity, CCN 16, 26 lines)
- `scripts/review-gate/review-gate.mjs:56-255` (complexity, CCN 97, 200 lines)
- `scripts/pipeline/lib/analysis/config.mjs:303-317` (complexity, CCN 16, 15 lines)
- `scripts/pipeline/lib/analysis/config.mjs:431-439` (complexity, CCN 19, 9 lines)
- `scripts/pipeline/lib/analysis/config.mjs:510-527` (complexity, CCN 29, 18 lines)
- `scripts/pipeline/lib/analysis/config.mjs:377-500` (complexity, CCN 141, 124 lines)
- `scripts/pipeline/lib/analysis/config.mjs:531-544` (complexity, CCN 20, 14 lines)
- `scripts/pipeline/lib/analysis/config.mjs:249-293` (complexity, CCN 41, 45 lines)
- `scripts/pipeline/lib/analysis/config.mjs:66-87` (complexity, CCN 24, 22 lines)
- `scripts/pipeline/lib/analysis/config.mjs:98-178` (complexity, CCN 55, 81 lines)
- `scripts/pipeline/lib/config.mjs:73-109` (complexity, CCN 34, 37 lines)
- `scripts/pipeline/lib/config.mjs:263-307` (complexity, CCN 20, 45 lines)
- `scripts/pipeline/lib/settings.mjs:676-688` (complexity, CCN 16, 13 lines)
- `scripts/pipeline/lib/settings.mjs:121-147` (complexity, CCN 26, 27 lines)
- `scripts/pipeline/lib/settings.mjs:593-713` (complexity, CCN 53, 121 lines)
- `scripts/pipeline/lib/settings.mjs:759-857` (complexity, CCN 59, 99 lines)
- `scripts/pipeline/lib/settings.mjs:480-509` (complexity, CCN 17, 30 lines)
- `scripts/pipeline/lib/settings.mjs:866-973` (complexity, CCN 44, 108 lines)
- `scripts/pipeline/lib/settings.mjs:154-180` (complexity, CCN 25, 27 lines)
- `scripts/pipeline/lib/settings.mjs:279-303` (complexity, CCN 24, 25 lines)
- `scripts/stack/slots.mjs:66-131` (complexity, CCN 23, 66 lines)
- `templates/analysis/ci.mjs:131-209` (complexity, CCN 35, 79 lines)
- `templates/analysis/ci.mjs:98-129` (complexity, CCN 23, 32 lines)
- `scripts/teststack/lib/images.mjs:215-241` (complexity, CCN 20, 27 lines)
- `scripts/teststack/lib/images.mjs:348-395` (complexity, CCN 20, 48 lines)
- `scripts/teststack/lib/load.mjs:49-111` (complexity, CCN 19, 63 lines)
- `scripts/teststack/lib/stores/mongodb.mjs:34-65` (complexity, CCN 18, 32 lines)
- `scripts/teststack/teststack.mjs:90-183` (complexity, CCN 39, 94 lines)

</details>

- **79 item(s)**: a number repeated for another purpose (a timeout, a limit, a count): different knowledge, so one constant would couple settings that change for different reasons. A string literal that repeats a constant is never kept by this reason: it uses the constant or is kept on an entry of its own.

<details>

- `scripts/pipeline/lib/analysis/ci.mjs:33` (repeat)
- `scripts/pipeline/lib/analysis/ci.mjs:52` (repeat)
- `scripts/pipeline/lib/analysis/ci.mjs:77` (repeat)
- `scripts/pipeline/lib/analysis/ci.mjs:112` (repeat)
- `scripts/pipeline/lib/analysis/ci.mjs:118` (repeat)
- `scripts/pipeline/lib/analysis/doctor.mjs:42` (repeat)
- `scripts/pipeline/lib/analysis/secret-table.mjs:83` (repeat)
- `scripts/board/lib/assets.mjs:19` (repeat)
- `scripts/board/lib/evidence.mjs:142` (repeat)
- `scripts/board/lib/trackers/azure-boards.mjs:267` (repeat)
- `scripts/board/lib/trackers/azure-boards.mjs:325` (repeat)
- `scripts/board/lib/trackers/http.mjs:15` (repeat)
- `scripts/pipeline/lib/council.mjs:465` (repeat)
- `scripts/pipeline/lib/council.mjs:469` (repeat)
- `scripts/pipeline/lib/council.mjs:471` (repeat)
- `scripts/pipeline/lib/council.mjs:482` (repeat)
- `scripts/pipeline/lib/council.mjs:1859` (repeat)
- `scripts/pipeline/lib/intercom-room.mjs:35` (repeat)
- `scripts/factory/lib/adapter-check.mjs:37` (repeat)
- `scripts/factory/lib/detect.mjs:32` (repeat)
- `scripts/factory/lib/prune.mjs:196` (repeat)
- `scripts/factory/lib/prune.mjs:401` (repeat)
- `scripts/factory/lib/prune.mjs:669` (repeat)
- `scripts/factory/lib/prune.mjs:826` (repeat)
- `scripts/factory/lib/render.mjs:595` (repeat)
- `scripts/feature-verification/lib/evidence.mjs:43` (repeat)
- `scripts/feature-verification/lib/runners.mjs:298` (repeat)
- `scripts/feature-verification/lib/workflows.mjs:613` (repeat)
- `scripts/implement/implement.mjs:326` (repeat)
- `scripts/implement/lib/analysis-gate.mjs:54` (repeat)
- `scripts/implement/lib/ci-parity.mjs:113` (repeat)
- `scripts/implement/lib/ci-wait.mjs:75` (repeat)
- `scripts/implement/lib/ci-wait.mjs:229` (repeat)
- `scripts/implement/lib/implement.mjs:1008` (repeat)
- `scripts/implement/lib/implement.mjs:71` (repeat)
- `scripts/implement/lib/implement.mjs:694` (repeat)
- `scripts/implement/lib/implement.mjs:708` (repeat)
- `scripts/implement/lib/implement.mjs:2150` (repeat)
- `scripts/implement/lib/post-publish.mjs:12` (repeat)
- `scripts/implement/lib/post-publish.mjs:26` (repeat)
- `scripts/implement/lib/requeue.mjs:33` (repeat)
- `scripts/lsp/check.mjs:22` (repeat)
- `scripts/lsp/lib/common.mjs:108` (repeat)
- `scripts/lsp/lib/common.mjs:302` (repeat)
- `scripts/lsp/lib/daemon.mjs:259` (repeat)
- `scripts/lsp/lib/daemon.mjs:599` (repeat)
- `scripts/models/lib/models.mjs:200` (repeat)
- `scripts/pipeline/lib/agents.mjs:550` (repeat)
- `scripts/pipeline/lib/bot-setup.mjs:75` (repeat)
- `scripts/pipeline/lib/bot-setup.mjs:126` (repeat)
- `scripts/pipeline/lib/bot-setup.mjs:76` (repeat)
- `scripts/pipeline/lib/bot-setup.mjs:126` (repeat)
- `scripts/pipeline/lib/bot-setup.mjs:75` (repeat)
- `scripts/pipeline/lib/bot-setup.mjs:126` (repeat)
- `scripts/pipeline/lib/bot.mjs:266` (repeat)
- `scripts/pipeline/lib/bot.mjs:74` (repeat)
- `scripts/pipeline/lib/experiment.mjs:30` (repeat)
- `scripts/pipeline/lib/experiment.mjs:342` (repeat)
- `scripts/pipeline/lib/external.mjs:99` (repeat)
- `scripts/pipeline/lib/hosts/http.mjs:32` (repeat)
- `scripts/pipeline/lib/hosts/http.mjs:58` (repeat)
- `scripts/pipeline/lib/provider-health.mjs:85` (repeat)
- `scripts/pipeline/lib/provider-health.mjs:89` (repeat)
- `scripts/pipeline/lib/provider-health.mjs:91` (repeat)
- `scripts/pipeline/lib/recovery.mjs:28` (repeat)
- `scripts/pipeline/lib/util.mjs:202` (repeat)
- `scripts/pipeline/lib/util.mjs:193` (repeat)
- `scripts/pr-check/lib/loop.mjs:1185` (repeat)
- `scripts/pr-check/lib/video.mjs:79` (repeat)
- `scripts/pr-check/lib/video.mjs:78` (repeat)
- `scripts/pr-check/lib/video.mjs:78` (repeat)
- `scripts/pr-video/lib/api-evidence.mjs:392` (repeat)
- `scripts/pr-video/lib/render.mjs:30` (repeat)
- `scripts/pr-video/lib/render.mjs:116` (repeat)
- `scripts/pr-video/lib/render.mjs:122` (repeat)
- `scripts/review-gate/lib/ci-origin.mjs:31` (repeat)
- `scripts/stack/lib/leases.mjs:201` (repeat)
- `scripts/stack/lib/leases.mjs:204` (repeat)
- `scripts/teststack/lib/runner.mjs:15` (repeat)

</details>

- **12 item(s)**: another 600-second limit (a command, a fetch, a CI step) that happens to equal TOOL_TIMEOUT_SEC, the analysis tools' limit the epic named; tying them would couple limits that change apart.

<details>

- `scripts/pipeline/lib/analysis/fetch.mjs:12` (repeat)
- `scripts/factory/lib/prune.mjs:490` (repeat)
- `scripts/factory/lib/prune.mjs:708` (repeat)
- `scripts/factory/lib/prune.mjs:842` (repeat)
- `scripts/feature-verification/lib/workflows.mjs:508` (repeat)
- `scripts/implement/lib/board-events.mjs:19` (repeat)
- `scripts/implement/lib/implement.mjs:703` (repeat)
- `scripts/implement/lib/implement.mjs:707` (repeat)
- `scripts/implement/lib/implement.mjs:1770` (repeat)
- `scripts/pipeline/lib/lint.mjs:105` (repeat)
- `scripts/pipeline/lib/sink.mjs:134` (repeat)
- `scripts/pr-check/lib/github.mjs:35` (repeat)

</details>

- **16 item(s)**: the copies follow each tracker's, code host's, CI provider's or store's own interface and change for different reasons; extracting them would couple adapters that must stay apart.

<details>

- `scripts/board/lib/trackers/azure-boards.mjs:414-419 and scripts/board/lib/trackers/gitlab.mjs:245-250` (clone)
- `scripts/board/lib/trackers/azure-boards.mjs:303-314 and scripts/board/lib/trackers/jira.mjs:319-330` (clone)
- `scripts/board/lib/trackers/azure-boards.mjs:354-368 and scripts/board/lib/trackers/jira.mjs:364-378` (clone)
- `scripts/board/lib/trackers/azure-boards.mjs:455-474 and scripts/board/lib/trackers/jira.mjs:472-491` (clone)
- `scripts/board/lib/trackers/azure-boards.mjs:414-419 and scripts/board/lib/trackers/jira.mjs:431-436` (clone)
- `scripts/board/lib/trackers/azure-boards.mjs:435-441 and scripts/board/lib/trackers/jira.mjs:452-458` (clone)
- `scripts/board/lib/trackers/gitlab.mjs:295-308 and scripts/board/lib/trackers/linear.mjs:289-302` (clone)
- `scripts/board/lib/trackers/gitlab.mjs:196-204 and scripts/board/lib/trackers/linear.mjs:199-206` (clone)
- `scripts/pipeline/lib/ci/circleci.mjs:12-18 and scripts/pipeline/lib/ci/github-actions.mjs:15-23` (clone)
- `scripts/pipeline/lib/hosts/azure-devops.mjs:387-406 and scripts/pipeline/lib/hosts/bitbucket.mjs:331-349` (clone)
- `scripts/pipeline/lib/hosts/azure-devops.mjs:387-406 and scripts/pipeline/lib/hosts/gitlab.mjs:416-435` (clone)
- `scripts/teststack/lib/stores/mongodb.mjs:31-40 and scripts/teststack/lib/stores/postgres.mjs:84-94` (clone)
- `scripts/teststack/lib/stores/mysql.mjs:52-61 and scripts/teststack/lib/stores/postgres.mjs:194-204` (clone)
- `scripts/teststack/lib/stores/mysql.mjs:87-93 and scripts/teststack/lib/stores/postgres.mjs:247-254` (clone)
- `scripts/teststack/lib/stores/mysql.mjs:44-51 and scripts/teststack/lib/stores/postgres.mjs:186-193` (clone)
- `scripts/teststack/lib/stores/mysql.mjs:114-121 and scripts/teststack/lib/stores/postgres.mjs:266-274` (clone)

</details>

- **1 item(s)**: parseInline and parseWikiInline parse two grammars (Markdown and Jira wiki markup); the shared lines are each scanner's own text accumulator and step, not a rule of either.

<details>

- `scripts/board/lib/trackers/markdown.mjs:209-215 and scripts/board/lib/trackers/markdown.mjs:742-748` (clone)

</details>

- **1 item(s)**: as above: the two inline parsers' scanner set-up, for two grammars.

<details>

- `scripts/board/lib/trackers/markdown.mjs:167-174 and scripts/board/lib/trackers/markdown.mjs:706-713` (clone)

</details>

- **1 item(s)**: OTHER_ANSWER, the id of an escalation question's free-text answer, not the review gate's catch-all system OTHER: one names a reply option, the other the system of a file no system claims.

<details>

- `scripts/board/lib/escalation.mjs:20` (repeat)

</details>

- **4 item(s)**: a retry count or a code length that happens to equal CHARS_PER_TOKEN, the writer-rule ledger's estimate of characters per token.

<details>

- `scripts/board/lib/trackers/azure-boards.mjs:76` (repeat)
- `scripts/board/lib/trackers/gitlab.mjs:55` (repeat)
- `scripts/board/lib/trackers/linear.mjs:37` (repeat)
- `scripts/pipeline/lib/ci/rest.mjs:17` (repeat)

</details>

- **3 item(s)**: the `clean-code` front-matter key, the skill's folder or the seat's default name, which equal the lens id by choice and may differ from it.

<details>

- `scripts/pipeline/lib/council-config.mjs:38` (repeat)
- `scripts/pipeline/lib/agents.mjs:55` (repeat)
- `scripts/pipeline/lib/clean-code.mjs:22` (repeat)

</details>

- **1 item(s)**: the report's own limit on a git call, not the test stack's image-build git limit.

<details>

- `scripts/docs/clean-code-report.mjs:30` (repeat)

</details>

- **1 item(s)**: the engine command `lsp` (`factory lsp setup`), not the run-conditions record kind.

<details>

- `scripts/factory/install-setup.mjs:55` (repeat)

</details>

- **1 item(s)**: the doctor's product row text for no tracker (`tracker none`), not the metrics sink type's default.

<details>

- `scripts/factory/lib/adapters.mjs:52` (repeat)

</details>

- **1 item(s)**: the pack part key `lsp` (a pack's lsp folder), not the run-conditions record kind.

<details>

- `scripts/factory/lib/init.mjs:30` (repeat)

</details>

- **1 item(s)**: the language-server state folder's name, not the MCP server's name.

<details>

- `scripts/implement/lib/lsp.mjs:31` (repeat)

</details>

- **1 item(s)**: each is a language server's process wrapper, started as that server's command; the shared lines pass on its exit and signals, and the .NET proxy (a pack script) does more around them.

<details>

- `packs/dotnet/lsp/roslyn-proxy.mjs:108-113 and scripts/lsp/launch.mjs:37-42` (clone)

</details>

- **9 item(s)**: a fixture of the factory's own opengrep rules: `opengrep test` reads it through its folder, nothing imports it.

<details>

- `packs/security/rules/opengrep/typescript/dynamic-code.ts` (dead-file)
- `packs/security/rules/opengrep/typescript/insecure-random-secret.ts` (dead-file)
- `packs/security/rules/opengrep/typescript/path-from-request.ts` (dead-file)
- `packs/security/rules/opengrep/typescript/process-from-input.ts` (dead-file)
- `packs/security/rules/opengrep/typescript/sql-string-built.ts` (dead-file)
- `packs/security/rules/opengrep/typescript/ssrf-from-request.ts` (dead-file)
- `packs/security/rules/opengrep/typescript/tls-verification-off.ts` (dead-file)
- `packs/security/rules/opengrep/typescript/unsafe-deserialization.ts` (dead-file)
- `packs/security/rules/opengrep/typescript/weak-crypto.ts` (dead-file)

</details>

- **1 item(s)**: each code host's update method of the same adapter interface: the shared lines are its signature and the title and description fields, the state encodings differ (Azure's status, GitLab's state_event); it took this size when the GitLab encoding moved into gitlabLabelsAndState.

<details>

- `scripts/pipeline/lib/hosts/azure-devops.mjs:152-157 and scripts/pipeline/lib/hosts/gitlab.mjs:170-176` (clone)

</details>

- **3 item(s)**: a synchronous and an asynchronous copy of one loop (sendWithReduction, postOmitted): one cannot call the other without making every synchronous caller async.

<details>

- `scripts/pipeline/lib/hosts/refusal.mjs:184-197 and scripts/pipeline/lib/hosts/refusal.mjs:203-218` (clone)
- `scripts/pipeline/lib/hosts/refusal.mjs:177-183 and scripts/pipeline/lib/hosts/refusal.mjs:197-203` (clone)
- `scripts/pipeline/lib/hosts/refusal.mjs:222-229 and scripts/pipeline/lib/hosts/refusal.mjs:235-242` (clone)

</details>

- **1 item(s)**: LSP_SERVER, the MCP server's name, its own constant: not the run-conditions record kind.

<details>

- `scripts/pipeline/lib/agents.mjs:118` (repeat)

</details>

- **1 item(s)**: LESSONS_STAGE, the retro's stage in token usage and logs, not LESSONS_KEY, the lessons run's state key.

<details>

- `scripts/pipeline/lib/decisions.mjs:15` (repeat)

</details>

- **1 item(s)**: the label of an agent's lessons file among its instruction sources, not the retro's stage.

<details>

- `scripts/pipeline/lib/instruction-check.mjs:201` (repeat)

</details>

- **1 item(s)**: redact.mjs is the redaction boundary every module loads first and imports no factory module: config.mjs, which defines FACTORY_DIR, imports it.

<details>

- `scripts/pipeline/lib/redact.mjs:141` (repeat)

</details>

- **1 item(s)**: LESSONS_KEY, the lessons run's state key, not LESSONS_STAGE, the retro's stage in token usage and logs.

<details>

- `scripts/retro/lib/lessons.mjs:519` (repeat)

</details>

- **1 item(s)**: OTHER, the review gate's catch-all system of a file no system claims, not the escalation's free-text answer id.

<details>

- `scripts/review-gate/lib/systems.mjs:14` (repeat)

</details>

- **1 item(s)**: named by the pipeline flow's checks (docs/pipeline-flow.json), which test it against the settings.

<details>

- `scripts/pipeline/lib/config.mjs` (dead-export)

</details>

- **1 item(s)**: the `lsp` settings section's folder (SECTION_DIRS), not the run-conditions record kind.

<details>

- `scripts/pipeline/lib/settings.mjs:26` (repeat)

</details>

- **1 item(s)**: the plugin serves skills/ as they are, so the clean-code skill carries a generated copy of the council skill's useless-tests list; prompts take the council's own, and clean-code.mjs --check and a test fail on a stale copy.

<details>

- `skills/clean-code/SKILL.md:143-148 and skills/council/SKILL.md:88-94` (instruction-clone)

</details>

- **3 item(s)**: the graphify skill is upstream's text, kept as published.

<details>

- `skills/graphify/references/exports.md:23-31 and skills/graphify/references/exports.md:41-43` (instruction-clone)
- `skills/graphify/references/query.md:205-212 and skills/graphify/references/query.md:273-280` (instruction-clone)
- `skills/graphify/SKILL.md:484-491 and skills/graphify/SKILL.md:576-583` (instruction-clone)

</details>

- **3 item(s)**: the generated CI script (.factory/bin/analysis/ci.mjs) runs on the CI machine with only Node and git, no factory install, so it cannot import analysis/config.mjs: at :106 and :163 the 600 is TOOL_TIMEOUT_SEC's own knowledge (an analysis tool's time limit when its definition names none), written again for that reason, and at :36 it is the sh helper's default for any command it runs.

<details>

- `templates/analysis/ci.mjs:36` (repeat)
- `templates/analysis/ci.mjs:106` (repeat)
- `templates/analysis/ci.mjs:163` (repeat)

</details>

## Notes

- Baseline: the branch's base (ee8328f), measured with the same tools as the closing report (the analysis gate's own jscpd and lizard scripts) and the same settings, so the report shows the epic's own effect.
- Intended wording change (batch 3): the six PR check critics share the acceptance critic's debate wording, the same in meaning; no other output, setting, record or command changes.
- Partly fixed: the third verify.mjs ~ review.mjs copy is the merge-then-adjudicate call shape every stage adapter writes (kept on its entry).
- New repeats appear where constants the epic named (TOOL_TIMEOUT_SEC, CHARS_PER_TOKEN, the clean-code lens and seat, LSP_RECORD, LESSONS_STAGE) make other literals of the same value match them; each is kept on its own entry with what it is instead. Since council round 2 the repeated-values check skips whole-line comments (a literal in prose repeats nothing); both measurements were re-taken with it, which took the baseline from 152 to 142 repeats, all ten of them in comments. Since council round 3 it also reports a constant redeclared under the same name in another file (the same-name exclusion hid it); re-measured again, the baseline gained the two FINDINGS_FILE declarations that council round 1 had already made one.
- Complexity: 412 to 408 only. The four gone are council.mjs memberTask (over the limit at the base, and made worse by this branch before council round 1 split it), github-actions.mjs providedChecks (split in council round 1 with the workflow reader), and gitlab.mjs update and orchestrator.mjs decide (split in council round 2, with the GitLab labels-and-state reader the code host and the tracker now share, and with the per-round guidance taken out of decide). No other pre-existing long or branching function was refactored; that is a follow-up, not something this epic delivered. What the branch does guarantee is the function table: no function it changed went over a limit or got worse.
- Process: the batches 1 to 3 were committed after the tests of what they touched, not each after a green full run; the full suite ran green before batch 4 and runs again on the head after council round 1, which the council reviewed as a whole.
- Kept outside the measurement (council round 2, CC-23): the proven-rules job of templates/ci/github-actions/workflows/gate.yml repeats the setup steps of feature-verification-check.yml (checkout, setup-node, setup-factory, the toolchain action; jscpd at 50 tokens). It is the preamble every job of the generated workflows has: GitHub Actions reuses no steps outside a composite action, and a local composite action can run only after the checkout it would hold. YAML is outside this report's code (scripts/docs/clean-code-report.mjs CODE), so the clone is recorded here.

## Functions the branch changed

The functions of the files changed since `v0.2.101` that are over a limit (cyclomatic complexity 15, 100 lines) at the base or the head. None may end over a limit it was under at the base, and none over a limit may be worse than at the base.

| Function | Base (CCN / lines) | Head (CCN / lines) | Rule |
| --- | --- | --- | --- |
| `scripts/board/board.mjs` main | 122 / 310 | 122 / 310 | held |
| `scripts/board/board.mjs` markReadyForReview | 24 / 37 | 24 / 37 | held |
| `scripts/board/lib/escalation.mjs` renderEscalationComment | 30 / 28 | 27 / 23 | held |
| `scripts/board/lib/escalation.mjs` resolveCheck | 31 / 33 | 31 / 29 | held |
| `scripts/board/lib/sync.mjs` syncVideos | 19 / 39 | 19 / 39 | held |
| `scripts/board/lib/trackers/github.mjs` githubTracker | 3 / 640 | 3 / 640 | held |
| `scripts/board/lib/trackers/github.mjs` fromIssue | 16 / 28 | 16 / 28 | held |
| `scripts/board/lib/trackers/github.mjs` update | 20 / 20 | 20 / 20 | held |
| `scripts/board/lib/trackers/github.mjs` setup | 30 / 89 | 30 / 89 | held |
| `scripts/factory/lib/detect.mjs` detect | 47 / 81 | 47 / 81 | held |
| `scripts/factory/lib/prune.mjs` gather | 23 / 30 | 23 / 30 | held |
| `scripts/factory/lib/prune.mjs` planPrune | 32 / 65 | 32 / 65 | held |
| `scripts/factory/lib/prune.mjs` planImages | 22 / 48 | 22 / 48 | held |
| `scripts/factory/lib/prune.mjs` removeDelivered | 30 / 33 | 30 / 33 | held |
| `scripts/factory/lib/prune.mjs` removeBaseCheckout | 27 / 40 | 27 / 40 | held |
| `scripts/factory/lib/prune.mjs` waitForDisk | 18 / 21 | 18 / 21 | held |
| `scripts/factory/lib/render.mjs` outputs | 34 / 117 | 34 / 117 | held |
| `scripts/factory/lib/render.mjs` render | 16 / 28 | 16 / 28 | held |
| `scripts/factory/lib/render.mjs` check | 17 / 19 | 17 / 19 | held |
| `scripts/feature-verification/lib/verify.mjs` normalizeVerdict | 25 / 44 | 25 / 44 | held |
| `scripts/feature-verification/lib/verify.mjs` (anonymous) `const gaps = (Array.isArray(raw?.gaps) ? raw.gaps : []).map(` | 16 / 13 | 16 / 13 | held |
| `scripts/feature-verification/lib/verify.mjs` councilVerifier | 21 / 84 | 21 / 84 | held |
| `scripts/feature-verification/lib/verify.mjs` asGap | 16 / 9 | 16 / 9 | held |
| `scripts/implement/implement.mjs` runStories | 59 / 103 | 59 / 103 | held |
| `scripts/implement/implement.mjs` main | 134 / 278 | 133 / 274 | held |
| `scripts/implement/lib/ci-parity.mjs` parityGate | 20 / 42 | 20 / 42 | held |
| `scripts/implement/lib/implement.mjs` startResolvedReruns | 17 / 30 | 17 / 30 | held |
| `scripts/implement/lib/implement.mjs` plan | 72 / 93 | 72 / 93 | held |
| `scripts/implement/lib/implement.mjs` runBatch | 29 / 55 | 29 / 55 | held |
| `scripts/implement/lib/implement.mjs` startWorker | 27 / 58 | 27 / 58 | held |
| `scripts/implement/lib/implement.mjs` prepareWorktree | 34 / 76 | 31 / 67 | held |
| `scripts/implement/lib/implement.mjs` recoverDeadRun | 26 / 29 | 26 / 29 | held |
| `scripts/implement/lib/implement.mjs` implementStoryInner | 278 / 594 | 266 / 583 | held |
| `scripts/implement/lib/implement.mjs` deliverFinished | 107 / 203 | 107 / 203 | held |
| `scripts/implement/lib/implement.mjs` publishRatingOrHold | 28 / 34 | 28 / 34 | held |
| `scripts/implement/lib/implement.mjs` afterOpen | 68 / 139 | 68 / 139 | held |
| `scripts/implement/lib/implement.mjs` waitForHookPrCheck | 33 / 38 | 33 / 38 | held |
| `scripts/implement/lib/implement.mjs` prCheckHold | 17 / 7 | 17 / 7 | held |
| `scripts/implement/lib/implement.mjs` prCheckFollowUps | 18 / 12 | 18 / 12 | held |
| `scripts/implement/lib/implement.mjs` runConditionsSection | 21 / 21 | 21 / 21 | held |
| `scripts/implement/lib/implement.mjs` fixBeforePr | 27 / 29 | 27 / 29 | held |
| `scripts/implement/lib/orchestrate.mjs` callAgent | 25 / 30 | 25 / 30 | held |
| `scripts/implement/lib/orchestrate.mjs` planStory | 22 / 62 | 22 / 62 | held |
| `scripts/implement/lib/orchestrate.mjs` verifyUi | 18 / 50 | 18 / 50 | held |
| `scripts/implement/lib/orchestrate.mjs` pairLoop | 60 / 205 | 60 / 205 | held |
| `scripts/implement/lib/orchestrate.mjs` runSubtask | 19 / 60 | 19 / 60 | held |
| `scripts/implement/lib/orchestrate.mjs` runDelegated | 32 / 76 | 32 / 76 | held |
| `scripts/implement/lib/requeue.mjs` requeue | 36 / 52 | 36 / 50 | held |
| `scripts/implement/requeue-schedule.mjs` main | 25 / 60 | 25 / 60 | held |
| `scripts/lsp/lib/common.mjs` loadConfig | 17 / 20 | 17 / 20 | held |
| `scripts/lsp/lib/common.mjs` acquireLease | 21 / 30 | 21 / 30 | held |
| `scripts/lsp/lib/daemon.mjs` resolveScopes | 16 / 25 | 16 / 25 | held |
| `scripts/lsp/lib/daemon.mjs` serve | 12 / 499 | 12 / 487 | held |
| `scripts/lsp/setup.mjs` main | 17 / 28 | 17 / 28 | held |
| `scripts/pipeline/lib/agents.mjs` cliInvocation | 41 / 98 | 41 / 98 | held |
| `scripts/pipeline/lib/agents.mjs` finishRun | 22 / 63 | 22 / 63 | held |
| `scripts/pipeline/lib/agents.mjs` prepare | 16 / 27 | 16 / 27 | held |
| `scripts/pipeline/lib/agents.mjs` runAgent | 22 / 19 | 22 / 21 | held |
| `scripts/pipeline/lib/agents.mjs` runAgentAsync | 20 / 62 | 20 / 64 | held |
| `scripts/pipeline/lib/config.mjs` appSettingsProblems | 34 / 37 | 34 / 37 | held |
| `scripts/pipeline/lib/config.mjs` loadConfig | 20 / 45 | 13 / 35 | held |
| `scripts/pipeline/lib/council-config.mjs` intercomProblems | 39 / 35 | 39 / 35 | held |
| `scripts/pipeline/lib/council.mjs` runCouncil | 17 / 55 | 17 / 55 | held |
| `scripts/pipeline/lib/council.mjs` sameDefect | 20 / 14 | 20 / 14 | held |
| `scripts/pipeline/lib/council.mjs` hasEvidence | 23 / 24 | 23 / 24 | held |
| `scripts/pipeline/lib/council.mjs` mergeCouncil | 96 / 250 | 96 / 250 | held |
| `scripts/pipeline/lib/council.mjs` (anonymous) `const merged = clusters.map((c) => {` | 50 / 100 | 50 / 100 | held |
| `scripts/pipeline/lib/council.mjs` adjudicate | 24 / 22 | 24 / 22 | held |
| `scripts/pipeline/lib/council.mjs` sealFixes | 27 / 41 | 27 / 41 | held |
| `scripts/pipeline/lib/council.mjs` councilMemory | 24 / 76 | 24 / 76 | held |
| `scripts/pipeline/lib/council.mjs` recordCouncilRound | 30 / 55 | 30 / 55 | held |
| `scripts/pipeline/lib/council.mjs` councilReviewSection | 36 / 57 | 36 / 57 | held |
| `scripts/pipeline/lib/council.mjs` councilDoctorRows | 27 / 35 | 27 / 35 | held |
| `scripts/pipeline/lib/council.mjs` guardProtectedTests | 18 / 27 | 18 / 27 | held |
| `scripts/pipeline/lib/findings.mjs` recordRoundFindings | 18 / 33 | 18 / 33 | held |
| `scripts/pipeline/lib/findings.mjs` (anonymous) `all.forEach(({ f }, i) => {` | 16 / 8 | 16 / 8 | held |
| `scripts/pipeline/lib/findings.mjs` recordPrCheckRound | 22 / 14 | 22 / 14 | held |
| `scripts/pipeline/lib/findings.mjs` recordMisses | 26 / 13 | 26 / 13 | held |
| `scripts/pipeline/lib/git.mjs` addWorktree | 17 / 21 | 17 / 21 | held |
| `scripts/pipeline/lib/pool.mjs` entryFor | 19 / 21 | 19 / 21 | held |
| `scripts/pipeline/lib/pool.mjs` poolProblems | 35 / 41 | 35 / 41 | held |
| `scripts/pipeline/lib/providers/custom.mjs` callCommand | 34 / 23 | 34 / 23 | held |
| `scripts/pipeline/lib/settings.mjs` allowedText | 26 / 27 | 26 / 27 | held |
| `scripts/pipeline/lib/settings.mjs` valueOk | 25 / 27 | 25 / 27 | held |
| `scripts/pipeline/lib/settings.mjs` walk | 24 / 25 | 24 / 25 | held |
| `scripts/pipeline/lib/settings.mjs` settingCalls | 17 / 30 | 17 / 30 | held |
| `scripts/pipeline/lib/settings.mjs` codeReads | 53 / 121 | 53 / 121 | held |
| `scripts/pipeline/lib/settings.mjs` (anonymous) `parts.forEach((arg, i) => {` | 16 / 13 | 16 / 13 | held |
| `scripts/pipeline/lib/settings.mjs` fallbackLiterals | 59 / 99 | 59 / 99 | held |
| `scripts/pipeline/lib/settings.mjs` settingsCheck | 44 / 108 | 44 / 108 | held |
| `scripts/pipeline/lib/story-guard.mjs` touchedPaths | 16 / 15 | 16 / 15 | held |
| `scripts/pipeline/lib/story-guard.mjs` installGuard | 25 / 61 | 25 / 61 | held |
| `scripts/pipeline/lib/story-guard.mjs` networkGuard | 45 / 55 | 45 / 55 | held |
| `scripts/pipeline/lib/story-guard.mjs` ticketWriteGuard | 20 / 20 | 20 / 20 | held |
| `scripts/pipeline/lib/story-guard.mjs` foreignTestGuard | 22 / 33 | 22 / 33 | held |
| `scripts/pipeline/lib/story-guard.mjs` stackGuard | 17 / 10 | 17 / 10 | held |
| `scripts/pipeline/lib/util.mjs` run | 28 / 24 | 28 / 24 | held |
| `scripts/pipeline/lib/util.mjs` runAsync | 21 / 16 | 21 / 16 | held |
| `scripts/pipeline/lib/util.mjs` stepRecord | 16 / 13 | 16 / 13 | held |
| `scripts/pr-check/pr-check.mjs` executeCheck | 132 / 271 | 132 / 271 | held |
| `scripts/pr-check/pr-check.mjs` main | 58 / 115 | 52 / 95 | held |
| `scripts/pr-check/pr-check.mjs` reverifyAfterFixes | 22 / 43 | 22 / 43 | held |
| `scripts/pr-video/lib/tools.mjs` installTools | 22 / 40 | 22 / 40 | held |
| `scripts/retro/lib/lessons.mjs` fileFactoryIssues | 17 / 38 | 17 / 38 | held |
| `scripts/retro/lib/lessons.mjs` lessonsCommand | 112 / 202 | 112 / 202 | held |
| `scripts/review-gate/lib/sync.mjs` recordReopen | 20 / 20 | 20 / 20 | held |
| `scripts/review-gate/lib/sync.mjs` rebuildAssessment | 44 / 63 | 44 / 63 | held |
| `scripts/review-gate/lib/sync.mjs` (anonymous) `const tickets = (state.tickets ?? []).map((t) => {` | 24 / 12 | 24 / 12 | held |
| `scripts/review-gate/lib/sync.mjs` postQuorumStatus | 17 / 15 | 17 / 15 | held |
| `scripts/review-gate/lib/sync.mjs` regate | 18 / 33 | 18 / 33 | held |
| `scripts/review-gate/lib/sync.mjs` syncGate | 11 / 105 | 10 / 92 | held |
| `scripts/review-gate/lib/sync.mjs` (anonymous) `() => {` | 28 / 48 | 28 / 48 | held |
| `scripts/review-gate/lib/sync.mjs` (anonymous) `() => {` | 24 / 66 | 24 / 66 | held |
| `scripts/review/review.mjs` main | 26 / 72 | 20 / 52 | held |

## Closing check

Every baseline item is fixed or kept with a reason, no new item is unlisted, there are fewer clones and fewer functions over the limits, and no function the branch changed went over a limit or got worse.
