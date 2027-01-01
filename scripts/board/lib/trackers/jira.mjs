// Jira as the ticket tracker, through its REST API (global fetch; no CLI, no dependency).
//
//   Cloud (`*.atlassian.net`):   REST v3, bodies in Atlassian Document Format, email + API token (basic)
//   Data Center / Server:        REST v2, bodies in wiki markup, a personal access token (bearer)
// `tracker.deployment` ("cloud" | "datacenter") picks one; otherwise the host name decides, and a
// self-hosted URL asks /rest/api/2/serverInfo.
//
// Mapping (from `tracker` in .factory/config.json):
//   tickets      issues of `tracker.project`; types from `tracker.types` (default Epic, Story, Bug, Task)
//   key          the Jira key (SHOP-123); a ticket the factory created carries its own key in the label
//                `factory-key-<KEY>` and is found by it
//   epic links   Cloud: the `parent` field; Data Center: the Epic Link field (`tracker.fields.epicLink`,
//                a custom field id), else `parent` (sub-tasks)
//   lanes        statuses (`tracker.lanes`, default the board.columns names); a move is a transition. A lane can be a
//                label on a status (`{ "label", "status" }`: failed as In Progress plus a label), for a workflow
//                that has no status of its own for it; the label is added or removed with the move
//   fields       custom fields (`tracker.fields.severity` = "customfield_10050", ...); select lists take
//                Low/Medium/High/Severe, the others numbers
//   metadata     the issue property `factory.ticket` ({ meta, body, descriptionHash }): it survives a
//                person editing the description; the description itself is the Markdown converted
//   markers      hidden `<!-- ... -->` markers of comments go to the comment property `factory.markers`
//   attachments  issue attachments; a pull request link is a remote link
//   scope        the project may be shared with other teams: every list and search is ANDed with the board's
//                scope (`tracker.scope`, else the saved filter of `tracker.board.id`), and every write checks
//                its ticket is inside it first (TrackerError 'scope'). A ticket asked for by its Jira key is
//                read wherever it is (a story's parent epic on another board).
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { adfToMd, keepBlocks, mdToAdf, mdToWiki, wikiToMd } from './markdown.mjs';
import { basicAuth, bearerAuth, restClient } from './http.mjs';
import { LANES, LEVELS, NUMBER_FIELDS, SELECT_FIELDS, TrackerError, UnsupportedError, boardItem, expandEnv, fieldNames, isSameText, joinMarkers, keyFromLabels, keyLabel, laneLabel, laneNames, laneOf, safeKey, splitMarkers, ticket as normalise, typeNames, typeOf } from './shared.mjs';
import { metaFor } from '../ticket-format.mjs';
import { sleepSync } from '../../../pipeline/lib/util.mjs';

export const JIRA_TYPES = { epic: 'Epic', story: 'Story', bug: 'Bug', spike: 'Task' };
export const META_PROPERTY = 'factory.ticket';
export const MARKER_PROPERTY = 'factory.markers';
// Jira rejects descriptions over 32,767 characters (wiki); keep a margin.
export const JIRA_BODY_LIMIT = 32_000;
const CREATE_SCOPE_ATTEMPTS = 5;
const CREATE_SCOPE_PAUSE_MS = 2000;
const sha = (s) => createHash('sha256').update(typeof s === 'string' ? s : JSON.stringify(s)).digest('hex');

// What Jira can do for the harness (providers/contracts.mjs CAPABILITIES.tracker). No archive (a closed ticket stays in
// its column); the description history is the changelog.
export const CAPABILITIES = { boardLanes: true, customFields: true, parentChild: true, attachments: true, commentEdit: true, commentDelete: true, bodyHistory: true, archive: false, labels: true, assignees: true };

export function jiraTracker(config, { send, sleep = sleepSync } = {}) {
  const t = config.tracker ?? {};
  if (!t.url) throw new TrackerError('config', 'tracker.url is not set: the Jira site (https://<site>.atlassian.net) or Data Center base URL');
  if (!t.project) throw new TrackerError('config', 'tracker.project is not set: the Jira project key');
  const base = String(t.url).replace(/\/+$/, '');
  const project = t.project;
  const lanes = () => laneNames(config);
  const laneLabels = () => LANES.map((l) => laneLabel(config, l)).filter(Boolean);
  const types = () => typeNames(config, JIRA_TYPES);
  const fieldIds = () => fieldNames(config);
  // A status that belongs to people (`tracker.handsOff`: QA, Ready for Regression): no factory lane, reads as open, never moved.
  const handsOffNames = () => (t.handsOff ?? []).map((n) => String(n).toLowerCase());
  const isHandsOff = (status) => status != null && handsOffNames().includes(String(status).toLowerCase());
  // A status in Jira's Done category that is not hands-off: the ticket reads as closed, and board sync leaves it in that
  // status when it is not the Done lane's (Closed, Won't Do).
  const isFinished = (status) => status?.statusCategory?.key === 'done' && !isHandsOff(status?.name);

  let deployment = t.deployment ? (/^cloud$/i.test(t.deployment) ? 'cloud' : 'datacenter') : /\.(atlassian\.net|jira\.com|jira-dev\.com)$/i.test(new URL(base).hostname) ? 'cloud' : null;
  let client = null;
  function http() {
    if (client) return client;
    const token = expandEnv(t.auth?.token, process.env, 'tracker.auth.token');
    const user = expandEnv(t.auth?.user, process.env, 'tracker.auth.user');
    if (!token) throw new TrackerError('config', 'tracker.auth.token is not set; use "${JIRA_API_TOKEN}" (never a literal token)');
    const authorization = user ? basicAuth(user, token) : bearerAuth(token);
    client = restClient({ baseUrl: base, authorization, product: 'Jira', send, retries: t.retries ?? 4 });
    return client;
  }
  function kind() {
    if (deployment) return deployment;
    const info = http().json('GET', '/rest/api/2/serverInfo');
    deployment = /cloud/i.test(info?.deploymentType ?? '') ? 'cloud' : 'datacenter';
    return deployment;
  }
  const api = () => (kind() === 'cloud' ? '/rest/api/3' : '/rest/api/2');
  const toBody = (md) => (kind() === 'cloud' ? mdToAdf(md) : mdToWiki(md));
  const fromBody = (b) => (b == null ? '' : typeof b === 'string' ? wikiToMd(b) : adfToMd(b));
  const call = (method, p, body, opts) => http().json(method, `${api()}${p}`, body, opts);
  const enc = encodeURIComponent;
  const epicLinkField = () => (kind() === 'cloud' ? null : t.fields?.epicLink ?? null);

  const FIELDS = () => ['summary', 'description', 'issuetype', 'status', 'labels', 'assignee', 'parent', 'updated', 'issuelinks', 'resolution', ...(epicLinkField() ? [epicLinkField()] : []), ...Object.entries(fieldIds()).filter(([k, v]) => [...SELECT_FIELDS, ...NUMBER_FIELDS].includes(k) && /^customfield_/.test(v)).map(([, v]) => v)];

  function readFields(fields) {
    const ids = fieldIds();
    const out = {};
    for (const k of [...SELECT_FIELDS, ...NUMBER_FIELDS]) {
      const v = fields?.[ids[k]];
      if (v === undefined) continue;
      out[k] = v == null ? null : typeof v === 'object' ? (v.value ?? v.name ?? null) : v;
    }
    return out;
  }

  function fromIssue(issue, { property = undefined } = {}) {
    const f = issue.fields ?? {};
    const labels = f.labels ?? [];
    const meta = property?.meta ?? null;
    let body = null;
    if (f.description !== undefined) {
      body = property?.body != null && property.descriptionHash === sha(f.description ?? '') ? property.body : fromBody(f.description);
    }
    const parentKey = f.parent?.key ?? (epicLinkField() ? f[epicLinkField()] : null) ?? null;
    return normalise({
      id: issue.key,
      key: keyFromLabels(labels) ?? meta?.key ?? safeKey(issue.key),
      type: meta?.type ?? typeOf(config, JIRA_TYPES, f.issuetype?.name) ?? 'story',
      title: f.summary ?? '',
      body,
      state: isFinished(f.status) ? 'closed' : 'open',
      stateReason: f.resolution?.name ?? null,
      labels,
      assignees: f.assignee ? [f.assignee.accountId ?? f.assignee.name ?? f.assignee.displayName] : [],
      parent: parentKey,
      blockedBy: (f.issuelinks ?? []).filter((l) => /block/i.test(l.type?.name ?? '') && l.inwardIssue).map((l) => l.inwardIssue.key),
      url: `${base}/browse/${issue.key}`,
      updatedAt: f.updated ?? null,
      meta,
      raw: issue,
    });
  }

  const quote = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const nativeKey = new RegExp(`^${project.replace(/[^A-Za-z0-9]/g, '')}-\\d+$`, 'i');

  // JQL search with pagination: Cloud /search/jql (nextPageToken), Data Center /search (startAt).
  function search(jql, { fields = FIELDS(), max = 5000 } = {}) {
    const out = [];
    if (kind() === 'cloud') {
      let token;
      do {
        const page = call('POST', '/search/jql', { jql, fields, maxResults: 100, ...(token ? { nextPageToken: token } : {}) });
        out.push(...(page?.issues ?? []));
        token = page?.isLast === false || page?.nextPageToken ? page.nextPageToken : null;
      } while (token && out.length < max);
    } else {
      let startAt = 0;
      for (;;) {
        const page = call('POST', '/search', { jql, fields, startAt, maxResults: 100 });
        const issues = page?.issues ?? [];
        out.push(...issues);
        startAt += issues.length;
        if (!issues.length || startAt >= (page.total ?? 0) || out.length >= max) break;
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- board scope
  // The JQL of the team's tickets: `tracker.scope` in parentheses (an OR in it must not widen the clauses it is
  // ANDed with; a trailing ORDER BY, as a board's filter has, is dropped), else the board's saved filter (read once), else none.
  const boardId = t.board?.id ?? null;
  let scope;
  function scopeClause() {
    if (scope !== undefined) return scope;
    if (t.scope) scope = `(${String(t.scope).replace(/\s+ORDER\s+BY\s[\s\S]*$/i, '')})`;
    else if (boardId != null) {
      let id;
      try {
        id = http().json('GET', `/rest/agile/1.0/board/${enc(boardId)}/configuration`)?.filter?.id;
      } catch (error) {
        throw new TrackerError('config', `tracker.board.id ${boardId}: ${String(error.message).split('\n')[0]}; set tracker.scope or fix the id`);
      }
      if (id == null) throw new TrackerError('config', `Jira board ${boardId} (tracker.board.id) has no saved filter; give the board one or set tracker.scope to the JQL of the team's tickets`);
      scope = `filter = ${id}`;
    } else scope = null;
    return scope;
  }

  // Whether the factory may change a ticket, per key for the adapter's life. A ticket a scoped search returned is
  // in scope; `create` forgets what it knew of the key it was given (a key asked for before it existed).
  const scopeOf = new Map();
  function inScope(key, { fresh = false } = {}) {
    const clause = scopeClause();
    if (!clause) return true;
    const k = String(key).toUpperCase();
    if (fresh || !scopeOf.has(k)) scopeOf.set(k, search(`${clause} AND key = ${quote(k)}`, { fields: ['summary'], max: 1 }).length > 0);
    return scopeOf.get(k);
  }
  const KEEP_OUT = 'the factory reads it but never changes it';
  const scopeRefusal = (key) => (inScope(key) ? null : `not on ${boardId != null ? `board ${boardId}` : 'the board'} (tracker.board.id / tracker.scope)`);
  function assertInScope(key) {
    const refusal = scopeRefusal(key);
    if (refusal) throw new TrackerError('scope', `${key} is ${refusal}: ${KEEP_OUT}`);
    return key;
  }

  // Why the factory may not change a ticket, or null: it is off the board, or its current status is a hands-off one
  // (asked fresh each time, a person moves tickets at any moment). Without `tracker.handsOff` it costs no request.
  function writeRefusal(key) {
    const refusal = scopeRefusal(key);
    if (refusal || !handsOffNames().length) return refusal;
    const current = call('GET', `/issue/${enc(key)}?fields=status`)?.fields?.status?.name;
    return isHandsOff(current) ? `in ${current}, a hands-off status (tracker.handsOff)` : null;
  }
  function assertWritable(key) {
    const refusal = writeRefusal(key);
    if (refusal) throw new TrackerError('scope', `${key} is ${refusal}: ${KEEP_OUT}`);
    return key;
  }

  // A search of the team's tickets: the scope ANDed in front of `clauses`.
  function searchScoped(clauses, { order = null, ...opts } = {}) {
    const clause = scopeClause();
    const issues = search(`${[clause, ...clauses].filter(Boolean).join(' AND ')}${order ? ` ORDER BY ${order}` : ''}`, opts);
    if (clause) for (const i of issues) scopeOf.set(i.key, true);
    return issues;
  }

  function property(key, name = META_PROPERTY) {
    try {
      return call('GET', `/issue/${enc(key)}/properties/${enc(name)}`)?.value ?? null;
    } catch (error) {
      if (error.code === 'not-found') return null;
      throw error;
    }
  }

  function find(keyOrId) {
    const k = String(keyOrId);
    if (nativeKey.test(k)) return k.toUpperCase();
    const hit = searchScoped([`project = ${quote(project)}`, `labels = ${quote(keyLabel(k))}`], { fields: ['summary'], max: 1 })[0];
    return hit?.key ?? null;
  }

  function get(keyOrId) {
    const key = find(keyOrId);
    if (!key) return null;
    let issue;
    try {
      issue = call('GET', `/issue/${enc(key)}?fields=${enc(FIELDS().join(','))}`);
    } catch (error) {
      if (error.code === 'not-found') return null;
      throw error;
    }
    return fromIssue(issue, { property: property(key) });
  }

  // The JQL for open/closed: a hands-off status reads as open even in the Done category.
  function stateClauses(state) {
    const handsOff = (t.handsOff ?? []).map(quote).join(', ');
    if (state === 'open') return [handsOff ? `(statusCategory != Done OR status in (${handsOff}))` : 'statusCategory != Done'];
    if (state === 'closed') return ['statusCategory = Done', ...(handsOff ? [`status not in (${handsOff})`] : [])];
    return [];
  }

  function list({ type = null, state = 'all', parent = null, label = null, updatedSince = null } = {}) {
    const clauses = [`project = ${quote(project)}`];
    if (type) clauses.push(`issuetype = ${quote(types()[type] ?? type)}`);
    clauses.push(...stateClauses(state));
    if (parent) clauses.push(epicLinkField() ? `${quote('Epic Link')} = ${quote(parent)}` : `parent = ${quote(parent)}`);
    if (label) clauses.push(`labels = ${quote(label)}`);
    if (updatedSince) clauses.push(`updated >= ${quote(new Date(updatedSince).toISOString().slice(0, 16).replace('T', ' '))}`);
    return searchScoped(clauses, { order: 'key ASC', fields: FIELDS().filter((f) => f !== 'description') }).map((i) => fromIssue(i));
  }

  // Tickets whose summary holds `text` (JQL `~` is a word match; the caller compares titles exactly).
  function searchTickets({ text, state = 'open' } = {}) {
    const clauses = [`project = ${quote(project)}`, `summary ~ ${quote(String(text).replace(/[+\-&|!(){}[\]^~*?:\\/]/g, ' '))}`];
    clauses.push(...stateClauses(state));
    return searchScoped(clauses, { order: 'key ASC', fields: FIELDS().filter((f) => f !== 'description'), max: 200 }).map((i) => fromIssue(i));
  }

  const parentFields = (parent) => (parent ? (epicLinkField() ? { [epicLinkField()]: parent } : { parent: { key: parent } }) : {});
  const assigneeOf = (who) => (who == null ? null : kind() === 'cloud' ? { accountId: who } : { name: who });

  function fieldValues(values) {
    const ids = fieldIds();
    const out = {};
    for (const [k, v] of Object.entries(values ?? {})) {
      const id = ids[k];
      if (!id || v === undefined || !/^customfield_|^[a-z]/.test(id)) continue;
      if (![...SELECT_FIELDS, ...NUMBER_FIELDS].includes(k)) continue;
      out[id] = v === null ? null : SELECT_FIELDS.includes(k) ? { value: String(v) } : Number(v);
    }
    return out;
  }

  function writeMeta(key, meta, markdown, description) {
    const value = { meta: meta ?? null, body: markdown.length <= 30_000 ? markdown : null, descriptionHash: sha(description) };
    call('PUT', `/issue/${enc(key)}/properties/${enc(META_PROPERTY)}`, value);
  }

  // The parent is not checked: the new ticket's own field names it, the parent itself does not change. A blocker
  // link is written on both tickets, so a blocker that is off the board or in a hands-off status gets no link and
  // no write: the ticket is created without it and the create returns `skippedBlockers` ({ id, reason }). The new ticket
  // carries `tracker.createFields` (the fields the board's filter selects on; the factory's own fields and the
  // issue's core fields win over them) and must show up in the board's scope: Jira's search index lags a new
  // ticket, so it is asked again (fresh, not from the cache) up to 5 times, 2 s apart. One that never does is
  // closed with a comment (the adapter cleaning up its own ticket, so no scope check) and the create fails.
  function confirmInScope(key) {
    let checkError = null;
    for (let attempt = 1; attempt <= CREATE_SCOPE_ATTEMPTS; attempt++) {
      try {
        if (inScope(key, { fresh: true })) return;
        checkError = null;
      } catch (error) {
        checkError = String(error.message).split('\n')[0];
      }
      if (attempt < CREATE_SCOPE_ATTEMPTS) sleep(CREATE_SCOPE_PAUSE_MS);
    }
    // Each cleanup step is tried on its own (the comment first, so it lands even when the close fails); the scope
    // error is thrown whatever happens to them.
    const attempt = (step) => {
      try {
        step();
        return null;
      } catch (error) {
        return String(error.message).split('\n')[0];
      }
    };
    attempt(() => writeComment(key, null, `Created by the factory outside board ${boardId ?? '(tracker.scope)'}, closed. Set tracker.createFields to the field the board's filter uses.`));
    const notClosed = attempt(() => moveTo(key, 'done'));
    throw new TrackerError('scope', `${key} was created outside ${boardId != null ? `board ${boardId}` : 'the board'} and ${notClosed ? 'could not be closed' : 'closed'}: set tracker.createFields to the field the board's filter selects on${notClosed ? ` (and could not be closed: ${notClosed})` : ''}${checkError ? ` (scope check failed: ${checkError})` : ''}`);
  }

  function create({ type = 'story', key = null, title, body = '', parent = null, labels = [], blockedBy = [], fields = null, meta = null }) {
    const blockers = [];
    const skippedBlockers = [];
    for (const b of blockedBy ?? []) {
      const blocker = find(b);
      const refusal = blocker ? writeRefusal(blocker) : 'not found on the board';
      if (refusal) skippedBlockers.push({ id: blocker ?? String(b), reason: refusal });
      else blockers.push(blocker);
    }
    const description = toBody(body);
    const allLabels = [...new Set([...labels, ...(key && !nativeKey.test(key) ? [keyLabel(key)] : [])])].map((l) => l.replace(/\s+/g, '-'));
    const created = call('POST', '/issue', { fields: { ...t.createFields, project: { key: project }, summary: title, issuetype: { name: types()[type] ?? type }, description, labels: allLabels, ...parentFields(parent), ...fieldValues(fields) } });
    confirmInScope(created.key);
    if (meta || body) writeMeta(created.key, meta, body, description);
    for (const b of blockers) call('POST', '/issueLink', { type: { name: 'Blocks' }, outwardIssue: { key: b }, inwardIssue: { key: created.key } });
    return { ...normalise({ id: created.key, key: key ?? created.key, type, title, body, labels: allLabels, parent, url: `${base}/browse/${created.key}`, meta }), ...(skippedBlockers.length ? { skippedBlockers } : {}) };
  }

  function update(id, { title, body, labels, state, fields, assignees, meta } = {}) {
    const key = assertWritable(find(id) ?? id);
    const set = {};
    const ops = {};
    if (title != null) set.summary = title;
    let description;
    if (body != null) set.description = description = kind() === 'cloud' ? keepBlocks(call('GET', `/issue/${enc(key)}?fields=description`)?.fields?.description, body) : toBody(body);
    if (Array.isArray(labels)) set.labels = labels;
    else if (labels) ops.labels = [...(labels.add ?? []).map((l) => ({ add: l })), ...(labels.remove ?? []).map((l) => ({ remove: l }))];
    if (assignees != null) {
      const who = Array.isArray(assignees) ? assignees[0] : assignees.add?.[0] ?? (assignees.remove?.length ? null : undefined);
      if (who !== undefined) set.assignee = assigneeOf(who);
    }
    Object.assign(set, fieldValues(fields));
    if (Object.keys(set).length || Object.keys(ops).length) call('PUT', `/issue/${enc(key)}`, { ...(Object.keys(set).length ? { fields: set } : {}), ...(Object.keys(ops).length ? { update: ops } : {}) });
    if (body != null) writeMeta(key, meta ?? property(key)?.meta ?? null, body, description);
    else if (meta) call('PUT', `/issue/${enc(key)}/properties/${enc(META_PROPERTY)}`, { ...(property(key) ?? {}), meta });
    if (state === 'closed') move(key, 'done');
    if (state === 'open') move(key, 'ready');
  }

  function children(id) {
    return list({ parent: find(id) ?? id });
  }

  function parentOf(id) {
    const t2 = get(id);
    return t2?.parent ? { id: t2.parent, number: t2.parent, url: `${base}/browse/${t2.parent}` } : null;
  }

  function setParent(child, parent) {
    const c = get(assertWritable(find(child) ?? child));
    const p = find(parent) ?? parent;
    if (c?.parent === p) return false;
    call('PUT', `/issue/${enc(c?.id ?? child)}`, { fields: parentFields(p) });
    return true;
  }

  // Comments: bodies converted to Markdown, hidden markers back from the comment property.
  function comments(id) {
    const key = find(id) ?? id;
    const out = [];
    let startAt = 0;
    for (;;) {
      const page = call('GET', `/issue/${enc(key)}/comment?startAt=${startAt}&maxResults=100&expand=properties`);
      for (const c of page?.comments ?? []) {
        const markers = (c.properties ?? []).find((p) => p.key === MARKER_PROPERTY)?.value?.markers ?? [];
        out.push({ id: c.id, author: c.author?.accountId ?? c.author?.name ?? c.author?.displayName ?? null, body: joinMarkers(fromBody(c.body).trimEnd(), markers), createdAt: c.created ?? null, url: `${base}/browse/${key}?focusedCommentId=${c.id}`, ...(c.parentId ? { parent: String(c.parentId) } : {}) });
      }
      startAt += page?.comments?.length ?? 0;
      if (!page?.comments?.length || startAt >= (page.total ?? 0)) break;
    }
    return out;
  }

  // Cloud takes the markers with the text, so a run that dies never leaves a comment without them. Data Center needs a call of its own.
  function writeComment(key, commentId, body, { quiet = false } = {}) {
    const { markers, text } = splitMarkers(body);
    const isMarked = markers.length > 0 || Boolean(commentId);
    const inOneCall = isMarked && kind() === 'cloud';
    const payload = { body: toBody(text), ...(inOneCall ? { properties: [{ key: MARKER_PROPERTY, value: { markers } }] } : {}) };
    const c = commentId ? call('PUT', `/issue/${enc(key)}/comment/${enc(commentId)}${quiet ? '?notifyUsers=false' : ''}`, payload) : call('POST', `/issue/${enc(key)}/comment`, payload);
    const cid = c?.id ?? commentId;
    if (isMarked && !inOneCall) call('PUT', `/comment/${enc(cid)}/properties/${enc(MARKER_PROPERTY)}`, { markers });
    return cid;
  }

  function comment(id, body, { marker = null } = {}) {
    const key = assertWritable(find(id) ?? id);
    if (marker) {
      const existing = comments(key).find((c) => (marker instanceof RegExp ? marker.test(c.body) : c.body.includes(marker)));
      if (existing) {
        writeComment(key, existing.id, body);
        return { id: existing.id, url: existing.url, created: false };
      }
    }
    const cid = writeComment(key, null, body);
    return { id: cid, url: `${base}/browse/${key}?focusedCommentId=${cid}`, created: true };
  }

  // `was`: the comment as its caller read it. A comment the factory wrote (it has its hidden markers) that still says that
  // may be corrected or deleted in a hands-off status too. Every other write there is refused.
  function writableCommentsTicket(id, commentId, was) {
    const key = find(id) ?? id;
    const isOwn = was != null && splitMarkers(was).markers.length > 0 && comments(assertInScope(key)).some((c) => c.id === commentId && c.body === was);
    return isOwn ? key : assertWritable(key);
  }
  const editComment = (id, commentId, body, { was = null, quiet = false } = {}) => writeComment(writableCommentsTicket(id, commentId, was), commentId, body, { quiet });
  const deleteComment = (id, commentId, { was = null } = {}) => call('DELETE', `/issue/${enc(writableCommentsTicket(id, commentId, was))}/comment/${enc(commentId)}`);

  // Attachments: multipart upload (X-Atlassian-Token: no-check).
  function attach(id, { name, data, file }) {
    const key = assertWritable(find(id) ?? id);
    const bytes = data ?? fs.readFileSync(file);
    const filename = name ?? path.basename(file);
    const boundary = `----factory${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
    const body = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename.replace(/"/g, '')}"\r\nContent-Type: application/octet-stream\r\n\r\n`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    const res = http().request('POST', `${api()}/issue/${enc(key)}/attachments`, { body, contentType: `multipart/form-data; boundary=${boundary}`, headers: { 'X-Atlassian-Token': 'no-check' } });
    const a = JSON.parse(res.body.toString('utf8'))[0];
    return { id: a.id, name: a.filename, url: a.content, size: a.size, sha256: createHash('sha256').update(bytes).digest('hex') };
  }

  function attachments(id) {
    const key = find(id) ?? id;
    const issue = call('GET', `/issue/${enc(key)}?fields=attachment`);
    // `author`: who uploaded it, in identity()'s order (Data Center has no accountId).
    return (issue?.fields?.attachment ?? []).map((a) => ({ id: a.id, name: a.filename, url: a.content, size: a.size, mimeType: a.mimeType ?? null, author: a.author?.accountId ?? a.author?.key ?? a.author?.name ?? null }));
  }

  function download(attachment, dest = null) {
    const res = http().request('GET', attachment.url, { accept: '*/*' });
    if (dest) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, res.body);
    }
    return res.body;
  }

  // A pull request on any code host, as a remote link (idempotent through its globalId).
  function link(id, { pr, url, title }) {
    const href = url ?? pr;
    const key = assertWritable(find(id) ?? id);
    call('POST', `/issue/${enc(key)}/remotelink`, { globalId: `factory-pr=${href}`, object: { url: href, title: title ?? href, icon: { title: 'Pull request' } } });
    return { url: href };
  }

  // ------------------------------------------------------------------ board
  function transitions(key) {
    return call('GET', `/issue/${enc(key)}/transitions`)?.transitions ?? [];
  }

  const move = (id, lane) => moveTo(assertInScope(find(id) ?? id), lane);
  const editLabels = (key, op, labels) => call('PUT', `/issue/${enc(key)}`, { update: { labels: labels.map((l) => ({ [op]: l })) } });

  // Transitions when the status differs. A labelled lane adds its label when missing, before the transition (the
  // ticket never reads as the status's own lane in between); any other lane removes every lane label present, after
  // it (never as the old status's own lane), except a lane on a labelled lane's own status, which removes them first. Returns whether anything changed.
  function moveTo(key, lane) {
    const target = lanes()[lane];
    if (!target) throw new TrackerError('config', `no status configured for the lane "${lane}" (tracker.lanes.${lane})`);
    const fields = call('GET', `/issue/${enc(key)}?fields=status,labels`)?.fields ?? {};
    const current = fields.status?.name;
    if (isHandsOff(current)) throw new TrackerError('scope', `${key} is in ${current}, a hands-off status (tracker.handsOff): the factory reads it but never changes it`);
    const label = laneLabel(config, lane);
    const present = fields.labels ?? [];
    const add = label && !present.includes(label) ? [label] : [];
    const remove = label ? [] : laneLabels().filter((l) => present.includes(l));
    // A move onto the status of a labelled lane (Ready to In Progress with a stale failed label) drops the label first,
    // or the ticket reads as failed in between and stays failed when the removal fails.
    const removeFirst = remove.length > 0 && LANES.some((l) => laneLabel(config, l) && String(lanes()[l]).toLowerCase() === String(target).toLowerCase());
    if (add.length) editLabels(key, 'add', add);
    if (removeFirst) editLabels(key, 'remove', remove);
    const transition = String(current).toLowerCase() !== String(target).toLowerCase();
    if (transition) {
      const tr = transitions(key).find((x) => String(x.to?.name ?? x.name).toLowerCase() === String(target).toLowerCase());
      if (!tr) throw new TrackerError('config', `Jira has no transition from "${current}" to "${target}" for ${key}; add one to the workflow (every status the factory uses should allow "Any status" transitions) or change tracker.lanes.${lane}`);
      call('POST', `/issue/${enc(key)}/transitions`, { transition: { id: tr.id } });
    }
    if (remove.length && !removeFirst) editLabels(key, 'remove', remove);
    return transition || add.length > 0 || remove.length > 0;
  }

  // `lane`: the tickets in its status, those whose labels make them another lane left out (In Progress without failed).
  function items({ lane = null } = {}) {
    const clauses = [`project = ${quote(project)}`];
    if (lane) clauses.push(`status = ${quote(lanes()[lane])}`);
    const all = searchScoped(clauses, { fields: FIELDS().filter((f) => f !== 'description') }).map((issue) => {
      const tk = fromIssue(issue);
      const status = issue.fields?.status?.name ?? null;
      return boardItem(config, tk, { itemId: issue.key, lane: isHandsOff(status) ? null : laneOf(config, status, tk.labels), handsOff: isHandsOff(status), finished: isFinished(issue.fields?.status), status, repo: project, fields: readFields(issue.fields) });
    });
    return lane ? all.filter((i) => i.lane === lane) : all;
  }

  function projectStatuses() {
    const byType = call('GET', `/project/${enc(project)}/statuses`) ?? [];
    return byType.map((x) => ({ type: x.name, statuses: (x.statuses ?? []).map((s) => ({ id: s.id, name: s.name })) }));
  }

  function setup({ dryRun = false, log = () => {} } = {}) {
    const done = [];
    const manual = [];
    const say = (m) => {
      done.push(m);
      log(m);
    };
    const todo = (m) => {
      manual.push(m);
      log(`by hand: ${m}`);
    };
    const p = call('GET', `/project/${enc(project)}`);
    say(`project ${p.key} "${p.name}" found (${kind() === 'cloud' ? 'Jira Cloud, REST v3' : 'Jira Data Center, REST v2'})`);
    const issueTypes = (p.issueTypes ?? []).map((x) => x.name.toLowerCase());
    for (const [ft, name] of Object.entries(types())) {
      if (issueTypes.length && !issueTypes.includes(String(name).toLowerCase())) todo(`add the issue type "${name}" (the factory's ${ft}) to project ${project}, or map ${ft} to an existing type in tracker.types.${ft}`);
    }
    const statuses = new Set(projectStatuses().flatMap((x) => x.statuses.map((s) => s.name.toLowerCase())));
    for (const lane of LANES) {
      const name = lanes()[lane];
      if (!statuses.has(String(name).toLowerCase())) todo(`add the status "${name}" (lane ${lane}) to the workflow of ${project} with a transition from any status, or set tracker.lanes.${lane} to an existing status`);
    }
    for (const name of t.handsOff ?? []) {
      if (!statuses.has(String(name).toLowerCase())) todo(`tracker.handsOff names the status "${name}", which ${project} has none of (every list would fail on it): fix the name or remove it`);
    }
    for (const lane of LANES) {
      if (isHandsOff(lanes()[lane])) todo(`the status "${lanes()[lane]}" (lane ${lane}) is also in tracker.handsOff: a hands-off status has no lane and is never moved, so remove it from one of them`);
    }
    say(`lanes checked: ${LANES.map((l) => `${l} -> ${lanes()[l]}${laneLabel(config, l) ? ` + label ${laneLabel(config, l)}` : ''}`).join(', ')}`);
    const all = call('GET', '/field') ?? [];
    const ids = fieldIds();
    for (const k of [...SELECT_FIELDS, ...NUMBER_FIELDS]) {
      const want = ids[k];
      const found = all.find((f) => f.id === want) ?? all.find((f) => f.name === want);
      if (!found) todo(`create the custom field "${want}" (${SELECT_FIELDS.includes(k) ? `select list: ${LEVELS.join(', ')}` : 'number'}), add it to the project's screens and set tracker.fields.${k} to its id (customfield_NNNNN)`);
      else if (found.id !== want) todo(`set tracker.fields.${k} to "${found.id}" (the id of the field "${want}")`);
    }
    if (kind() === 'datacenter' && !t.fields?.epicLink) todo('set tracker.fields.epicLink to the id of the Epic Link field (Data Center links stories to epics through it)');
    const boardId = t.board?.id;
    if (boardId) {
      try {
        const conf = http().json('GET', `/rest/agile/1.0/board/${enc(boardId)}/configuration`);
        const mapped = new Set((conf?.columnConfig?.columns ?? []).flatMap((c) => (c.statuses ?? []).map((s) => String(s.id))));
        const byName = new Map(projectStatuses().flatMap((x) => x.statuses).map((s) => [s.name.toLowerCase(), String(s.id)]));
        const unmapped = LANES.map((l) => lanes()[l]).filter((n) => byName.has(String(n).toLowerCase()) && !mapped.has(byName.get(String(n).toLowerCase())));
        if (unmapped.length) todo(`map the statuses ${unmapped.join(', ')} to columns of board ${boardId} (Board settings > Columns)`);
        else say(`board ${boardId}: every lane is on a column`);
      } catch (error) {
        todo(`check board ${boardId} by hand (${error.message.split('\n')[0]})`);
      }
    }
    say(`${dryRun ? 'dry run: ' : ''}labels are created on first use; nothing existing was changed`);
    return { url: `${base}/projects/${project}`, done, manual };
  }

  return {
    type: 'jira',
    label: 'Jira',
    capabilities: CAPABILITIES,
    traits: { keyFromTitle: false, blockBody: false, ticketNoun: 'issue' },
    setupSteps: () => [
      'Credentials: Jira Cloud uses an account e-mail and an API token (id.atlassian.com > Security > API tokens): set `tracker.auth.user` to `${JIRA_EMAIL}` and `tracker.auth.token` to `${JIRA_API_TOKEN}`. Jira Data Center uses a personal access token only (`tracker.auth.token`, Bearer). The account needs Browse projects, Create issues, Edit issues, Transition issues, Add comments, Delete own comments and Create attachments on the project (without Delete own comments, a comment that no longer holds is cut to one line).',
      'Set `tracker.url` (the site, https://<name>.atlassian.net, or the Data Center base URL), `tracker.project` (the project key) and `tracker.board.id` (the board the team uses; `factory board guide` cannot list boards without credentials).',
      'Lanes: map each pipeline lane to an existing workflow status in `tracker.lanes`, or a lane the workflow has no status for (Failed) to a status plus a label, `{ "label", "status" }`. A missing status is added to the workflow by a Jira administrator; setup never edits a workflow.',
      'Types: `tracker.types` to the project\'s issue types (Epic, Story, Bug, Task). Fields: `tracker.fields` to custom field ids (customfield_10050) for severity, impact, complexity, fixRisk, confidence and reopens; a Jira administrator creates missing ones (setup lists them).',
      '`factory adapter check tracker` reads every operation; `factory board setup --dry-run` lists what is missing.',
    ],
    get deployment() {
      return kind();
    },
    webUrl: `${base}/browse/${project}`,
    active: () => !/^(0|off|false|no)$/i.test(process.env.PIPELINE_BOARD ?? ''),
    available: () => !/^(0|off|false|no)$/i.test(process.env.PIPELINE_BOARD ?? '') && process.env.PIPELINE_TICKETS_OFFLINE !== '1',
    reachable() {
      try {
        call('GET', '/myself');
        return { ok: true, reason: null };
      } catch (error) {
        return { ok: false, reason: error.message };
      }
    },
    identity() {
      const me = call('GET', '/myself');
      return { login: me.emailAddress ?? me.name ?? me.displayName, id: me.accountId ?? me.key ?? me.name };
    },
    tickets: { get, find, list, search: searchTickets, create, update, children, parent: parentOf, setParent, comment, comments, editComment, deleteComment, attach, attachments, download, link, history: () => { throw new UnsupportedError('Jira keeps no copy of earlier descriptions the factory can read back; the cached history folder (.factory/state/board/<KEY>/history) is used instead'); } },
    labels: { ensure: () => false },
    format: {
      limit: JIRA_BODY_LIMIT,
      render(ticketInfo, text, { assets = null } = {}) {
        const meta = metaFor(ticketInfo, text, { assets });
        return { body: text, meta, spilled: text.length > JIRA_BODY_LIMIT };
      },
      parse: (tk) => parseStored(tk),
      respell: (text) => fromBody(toBody(text)),
      // Cloud keeps what people made block by block (keepBlocks).
      survives: ({ raw }) => kind() === 'cloud' || isSameText(mdToWiki(wikiToMd(raw.fields.description ?? '')), raw.fields.description),
    },
    board: {
      lanes: () => LANES.map((lane) => ({ lane, name: lanes()[lane], id: lanes()[lane] })),
      lane(id) {
        const fields = call('GET', `/issue/${enc(find(id) ?? id)}?fields=status,labels`)?.fields;
        return laneOf(config, fields?.status?.name, fields?.labels);
      },
      item(issue) {
        const id = issue.number ?? issue.id;
        const fields = call('GET', `/issue/${enc(id)}?fields=status,labels`)?.fields;
        const status = fields?.status?.name ?? null;
        const handsOff = isHandsOff(status);
        return { id, column: handsOff ? null : laneOf(config, status, fields?.labels), status, handsOff, finished: isFinished(fields?.status), inScope: inScope(id) };
      },
      move,
      moveItem: (itemId, lane) => move(itemId, lane),
      items,
      fields: {
        get: (id) => readFields(call('GET', `/issue/${enc(find(id) ?? id)}?fields=${enc(FIELDS().join(','))}`)?.fields),
        set(issue, values) {
          const key = assertWritable(typeof issue === 'object' ? (issue.number ?? issue.id) : issue);
          const f = fieldValues(values);
          if (Object.keys(f).length) call('PUT', `/issue/${enc(key)}`, { fields: f });
          return Object.keys(f);
        },
        ensure: ({ log = () => {} } = {}) => {
          log('Jira custom fields are created by an administrator; `board setup` lists what is missing');
          return [];
        },
      },
      setup,
      syncAssignees(id) {
        const epic = get(id);
        if (!epic || epic.type !== 'epic') return [];
        const want = epic.assignees[0] ?? null;
        const changed = [];
        for (const c of children(epic.id).filter((x) => x.state === 'open' && !isHandsOff(x.raw?.fields?.status?.name))) {
          if ((c.assignees[0] ?? null) === want) continue;
          update(c.id, { assignees: want ? [want] : { remove: c.assignees } });
          changed.push({ number: c.id, add: want ? [want] : [], remove: c.assignees });
        }
        return changed;
      },
    },
  };
}

// The source and metadata of a Jira or Azure Boards ticket (the tracker's `format.parse`): the meta
// property / block, the factory's appended sections (Decisions, Triage) removed, never a text somebody added
// below them. A ticket a person created by hand (no metadata) reads as `# <KEY>: <title>` plus its description.
const SECTIONS = /\s*<!-- (pipeline-decisions|bug-triage):begin -->[\s\S]*?<!-- \1:end -->\n*/g;
export function parseStored(tk) {
  const whole = String(tk.body ?? '').replace(/\r\n/g, '\n');
  const rest = whole.replace(SECTIONS, '\n\n');
  const body = rest === whole ? whole : rest.replace(/^\n+/, '');
  const meta = tk.meta;
  if (!meta) {
    const heading = /^#\s/m.test(body.split('\n').find((l) => l.trim()) ?? '') ? '' : `# ${tk.key}: ${tk.title}\n\n`;
    return { meta: null, content: `${heading}${body.replace(/^\n+/, '').trimEnd()}\n`, legacy: true, spilled: null, edited: false };
  }
  let content = body === whole ? body : body.trimEnd() + (meta.finalNewline ? '\n' : '');
  if (body === whole && sha256Text(content) !== meta.sourceHash) {
    const trimmed = content.trimEnd() + (meta.finalNewline ? '\n' : '');
    if (sha256Text(trimmed) === meta.sourceHash) content = trimmed;
  }
  if (meta.eol === 'crlf') content = content.replace(/\n/g, '\r\n');
  return { meta, content, legacy: false, spilled: null, edited: sha256Text(content) !== meta.sourceHash };
}
const sha256Text = (s) => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
