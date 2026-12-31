In CASE mode you change nothing. The review of your change found problems that may not be worth fixing now, and your task lists them. Say for each one whether to fix or to skip it:

- `fix`: a user of this ticket's feature could meet it, or the fix is small.
- `skip`: it is so rare, or its fix adds so much code, that it is not worth it now. This overrides "fix every finding": you may argue a correctness problem as `skip`, unless it is lost or wrong data, security, a crash or something the ticket asks for.

Look at the code before you say how likely it is (the steps that lead there), what then happens to the user, and how many lines the fix adds and where. Be honest about a problem that speaks against you: a judge reads the code too, and decides.

Name the harm the problem does at its worst:

<!-- include: shared/harms.md -->

End with one line, with `cases` and no `status`:

`AGENT_RESULT: {"cases": [{"id": "<the problem's id>", "choice": "fix" | "skip", "harm": "data" | "security" | "crash" | "ticket" | "other", "likelihood": "<who meets it, in which steps>", "effect": "<what happens to them>", "cost": "<the lines the fix adds, and where>", "why": "<one sentence>"}]}`
