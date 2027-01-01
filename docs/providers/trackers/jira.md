# Jira (tracker)

**Who reads this:** B and C using this product. Verified against fakes only unless the [status table](../README.md#verified-live-or-only-against-fakes) says otherwise.

`tracker.type: "jira"`, for Jira Cloud (REST v3, bodies in Atlassian Document Format) and Jira Data Center / Server (REST v2, wiki markup). `tracker.deployment` (`"cloud"` or `"datacenter"`) picks one. Without it the host name decides, and a self-hosted URL is checked with `/rest/api/2/serverInfo`. The adapter is `scripts/board/lib/trackers/jira.mjs`.

```json
"tracker": {
  "type": "jira",
  "url": "https://acme.atlassian.net",
  "project": "SHOP",
  "auth": { "user": "${JIRA_EMAIL}", "token": "${JIRA_API_TOKEN}" },
  "lanes": { "backlog": "Backlog", "ready": "Selected for Development", "inProgress": "In Progress", "review": "In Review", "done": "Done", "blocked": "Blocked" },
  "types": { "epic": "Epic", "story": "Story", "bug": "Bug", "spike": "Task" },
  "fields": { "severity": "customfield_10050" }
}
```

**Credentials:**

- **Cloud:** an API token of a user who can browse, create, edit, transition and comment on issues, delete their own comments (*Delete own comments*) and add attachments in the project. `auth.user` is that user's email. Without *Delete own comments*, a comment of the factory's that no longer holds is cut to one line.
- **Data Center:** a personal access token (`auth.token` only, sent as a bearer token).

**By hand:** a project administrator owns the workflow statuses the lanes map to and the transitions between them. Custom fields for the triage values must be on the project's screens and mapped in `tracker.fields`. `factory board setup --dry-run` (also run by doctor) lists what is missing.

**Mapping:**

- **Keys and epics:** the key is the Jira key. A ticket the factory created is found by its `factory-key-<KEY>` label. Epics use `parent` (Cloud) or the Epic Link field (`tracker.fields.epicLink`, Data Center).
- **Metadata:** kept in the issue property `factory.ticket`, so a person editing the description never loses it. A ticket a person wrote gets none.
- **Descriptions (Cloud):** the factory adds to a description or changes its own part of it, and sends every other block back as Jira gave it (checkboxes, smart links, panels, macros). On Data Center, `board publish` leaves a ticket alone when its description has formatting Markdown has no word for.
- **Pull requests:** a pull request is a remote link.
- **Pictures (Cloud):** a picture that links to its video is written as a text with that link. The picture's own address is in the
  link's title, so the comment keeps both when the factory edits it.
- **A lane as a label on a status:** for a workflow with no status of its own for a lane (most team workflows have no Failed), map the lane to a status plus a label: `"failed": { "label": "factory-failed", "status": "In Progress" }`. A ticket is in that lane while it has that status and that label (a ticket a person moved to another status with the label still on is in that status's lane). A move to the lane adds the label (and transitions when the status differs); a move to any other lane removes it, so a claim out of Failed only drops the label. The label can't contain spaces. Only Jira takes this form; any other tracker refuses it when the config loads.

## Board scope

Many teams share one Jira project, so the factory acts only on its team's tickets. The scope is the board's saved filter (`tracker.board.id`, used as `filter = <id>`) or, when that filter is not the right one, `tracker.scope` (a JQL clause; a trailing `ORDER BY`, as a board's filter has, is dropped). Either is always put in parentheses and ANDed into every list and search.

- A ticket asked for by key is still read. Every write to a ticket outside the scope is refused (a claim says so instead of "claimed").
- A scoped `find` means a ticket moved off the board is invisible to `board new`'s duplicate check.
- A board whose filter leaves out epics: stories are created without a parent, and epic evidence writes are refused and logged.
- `tracker.createFields` holds raw field values by id (`{ "customfield_10100": "Team A" }`) set on every ticket the factory creates, so it lands inside the filter. They are merged under the factory's own fields, so `createFields` can't set the summary, labels or description. The factory then checks the new ticket is in scope: up to 5 checks, 2 s apart, blocking (the search index lags). A ticket created outside the scope, or one whose check keeps failing (the error is in the message), is closed with a comment and the create fails.
- A new ticket "blocked by" a ticket that is off the board or in a hands-off status is created without that `Blocks` link (it would write to the blocker); nothing is written to the blocker and the create returns it in `skippedBlockers` with the reason. A `tracker.board.id` that cannot be read is a `config` error naming the id.
- `tracker.handsOff` names statuses that belong to people (`QA`, `Ready for Regression`, even in the Done category). A ticket in one has no lane and reads as open. The factory never moves it, changes it or adds a comment (every such write is refused), but still reads its comments and fields, and open lists include it. Its own comment there is still kept up to date: the result of a run replaces its text, and its checks by hand are corrected. Jira may tell the ticket's watchers about such an edit. `board sync` leaves it where it is.
- A ticket in a Done-category status other than the Done lane's own status (Closed, Won't Do) is finished: it reads
  as closed, and `board sync` leaves it there instead of moving it to the Done lane. It is logged once
  per status. A workflow that maps a factory lane other than Done to a Done-category status (Pending Review on
  Resolved, say) has its tickets in that lane left in place too ([board sync](../../ai-pipeline/board.md#board-sync)).

## Trace bundles

With `metrics.ticketBundles.enabled`, the board attaches each ticket's [trace bundle](../../observability.md#trace-bundles)
(`factory-trace-<KEY>-run<n>.jsonl.gz`) when the card moves to Pending Review. It is an ordinary issue attachment, so
the token's user needs the attachment permission, and the write follows the board scope and `tracker.handsOff` like
every other: a ticket outside the scope or in a hands-off status gets nothing.

Jira records the attachment's author as the account the API token belongs to. `factory sink pull --tickets` and the
retro accept a bundle only from an account in `metrics.ticketBundles.authors` or their own. List each teammate whose
machine uploads bundles:

- **Cloud:** the `accountId` (`5b10ac8d82e05b22cc7d4ef5`), as the user's profile URL or `/rest/api/3/myself` shows it.
- **Data Center:** the user key, `JIRAUSER10001` (or, for an older account, its lower-case key), as
  `/rest/api/2/myself` shows it in `key`.

Ids are compared exactly, case included.

## Capabilities

<!-- generated:capabilities-jira -->
| Capability | This adapter | Without it, the harness |
| --- | --- | --- |
| `boardLanes` | yes | nothing to change |
| `customFields` | yes | nothing to change |
| `parentChild` | yes | nothing to change |
| `attachments` | yes | nothing to change |
| `commentEdit` | yes | nothing to change |
| `commentDelete` | yes | nothing to change |
| `bodyHistory` | yes | nothing to change |
| `archive` | no | an abandoned ticket stays in its lane, closed |
| `labels` | yes | nothing to change |
| `assignees` | yes | nothing to change |
<!-- /generated:capabilities-jira -->

**Verified:** against fakes only (`scripts/board/test/fixtures/fake-tracker-server.mjs`). API docs: <https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/>, <https://docs.atlassian.com/software/jira/docs/api/REST/9.12.0/>.
