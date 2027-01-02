// The ticket tracker layer (scripts/board/lib/trackers/): Markdown <-> ADF / wiki markup / HTML, the
// tracker choice, and the Jira (Cloud and Data Center) and Azure Boards adapters against fake REST
// servers (test/fixtures/fake-tracker-server.mjs, on a worker thread): every interface method,
// pagination, an auth failure, a 429 retry and a self-hosted base URL. GitHub's adapter is checked
// against the in-memory GitHub of fake-github.mjs; the board stage's own tests cover the rest of it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { adfToMd, htmlToMd, keepBlocks, mdToAdf, mdToHtml, mdToWiki, wikiToMd } from '../lib/trackers/markdown.mjs';
import { TrackerError, trackerFor, trackerType } from '../lib/trackers/index.mjs';
import { expandEnv, laneOf } from '../lib/trackers/shared.mjs';
import { metaBlock, splitDescription } from '../lib/trackers/azure-boards.mjs';
import { githubTracker } from '../lib/trackers/github.mjs';
import { fetchTickets, readMeta, ticketDir, ticketFile } from '../lib/source.mjs';
import { newCommand, publishCommand } from '../lib/ticket-commands.mjs';
import { extractDecisions, upsertDecisions } from '../lib/escalation.mjs';
import { NOTES_END, ticketSha, withoutNotes } from '../../pipeline/lib/stories.mjs';
import { SETTLED, applyEvent } from '../lib/flow.mjs';
import { syncEpicColumns } from '../lib/board.mjs';
import { readEpicEvidence, upsertEpicEvidence } from '../lib/epics.mjs';
import { syncBoard } from '../lib/sync.mjs';
import { seedTicket } from '../../pipeline/test/fixtures/tickets.mjs';
import { fakeGitHub } from './fake-github.mjs';
import { startFakeTracker } from './fixtures/fake-tracker.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const BOARD_CLI = path.resolve(here, '..', 'board.mjs');
const TEMPLATE = /## Template\n\n```markdown\n([\s\S]*?)```/.exec(fs.readFileSync(path.join(here, '../../../docs/ai-pipeline/writing-stories.md'), 'utf8'))[1];
const RICH = `${TEMPLATE}
## More

Some \`code\` and _em_ and ~~gone~~ and [a link](https://x.y/z) and ![img](https://x/y.png).
Line two with snake_case and 3 * 4 and a [FE] tag.

\`\`\`js
const a = 1;
\`\`\`

> quoted **text**

---

* parent
  * child one
  * child two
* next

1. first
2. second

<!-- pipeline-decisions:begin -->

## Decisions

<!-- pipeline-decisions:end -->
`;

const temps = [];
after(() => {
  for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
});

const LANES = { backlog: 'Backlog', ready: 'Ready', inProgress: 'In Progress', testing: 'Testing', review: 'Pending Review', failed: 'Failed', done: 'Done' };
const baseConfig = (tracker) => ({ root: os.tmpdir(), stateDir: '.factory/state', board: { columns: LANES, epicLabel: 'epic', spikeLabel: 'spike', storyLabel: 'story', blockedLabel: 'needs-human' }, tracker });

// ---------------------------------------------------------------------------------------------
describe('Markdown conversion', () => {
  for (const [name, to, from] of [
    ['ADF (Jira Cloud)', mdToAdf, adfToMd],
    ['wiki markup (Jira Data Center)', mdToWiki, wikiToMd],
    ['HTML (Azure Boards)', mdToHtml, htmlToMd],
  ]) {
    it(`${name}: the story template comes back byte for byte, and a richer story is stable`, () => {
      assert.equal(from(to(TEMPLATE)), TEMPLATE);
      const once = from(to(RICH));
      assert.equal(from(to(once)), once, 'a second round trip changes nothing');
      for (const needle of ['* **Blocked by:** <KEY-1>, <KEY-2>', '| `code` | string | yes | 3-20 characters, letters and digits, case-insensitive |', '1. **Given** <state>', '[a link](https://x.y/z)', '```js\nconst a = 1;\n```', '  * child one', '<!-- pipeline-decisions:begin -->', 'snake_case and 3 * 4 and a [FE] tag', '> quoted **text**', '~~gone~~']) assert.ok(once.includes(needle), `${name} keeps ${needle}`);
    });

    it(`${name}: a picture that links to its video comes back with its link, alone in its paragraph or in a text`, () => {
      const [gif, webm] = ['https://e.x/items?path=%2Fa_b%2Fcart.gif&$format=octetStream&api-version=7.1', 'https://e.x/_git/shop?path=%2Fa_b%2Fcart.webm&version=GBpr-videos'];
      for (const md of [`[![TC-1 Cart (two items)](${gif})](${webm})\n`, `See [![](${gif})](${webm}) and [![a](${gif}) the video](${webm})\n`, `[![Cart](${gif})](${gif})\n`, `![Cart](${gif})\n`, `See ![Cart](${gif})\n`, `![Cart](${gif}) and more\n`]) assert.equal(from(to(md)), md);
    });
  }

  it('ADF: the link of a picture opens its video; a picture an earlier version wrote without that link stays the link it is', () => {
    const [text] = mdToAdf('[![Cart](https://e.x/cart.gif)](https://e.x/cart.webm)').content[0].content;
    assert.deepEqual([text.text, text.marks.map((m) => [m.type, m.attrs.href])], ['Cart', [['link', 'https://e.x/cart.webm']]]);
    const was = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Cart', marks: [{ type: 'link', attrs: { href: 'https://e.x/cart.gif', title: 'image' } }] }] }] };
    assert.equal(adfToMd(was), '[Cart](https://e.x/cart.gif)\n');
    assert.equal(mdToAdf(adfToMd(was)).content[0].type, 'paragraph', 'no external picture, which a host with a login shows broken');
  });

  it('writes each format natively', () => {
    const adf = mdToAdf('# T\n\n| a | b |\n| --- | --- |\n| 1 | **2** |\n');
    assert.equal(adf.type, 'doc');
    assert.deepEqual(adf.content[0], { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'T' }] });
    assert.equal(adf.content[1].type, 'table');
    assert.deepEqual(adf.content[1].content[1].content[1].content[0].content[0], { type: 'text', text: '2', marks: [{ type: 'strong' }] });
    assert.equal(mdToWiki('## H\n\n* a `b`\n\n| x | y |\n| --- | --- |\n| 1 | 2 |\n'), 'h2. H\n\n* a {{b}}\n\n||x||y||\n|1|2|\n');
    assert.equal(mdToHtml('Tom & <Jerry> **x**'), '<p>Tom &amp; &lt;Jerry&gt; <strong>x</strong></p>');
  });

  it('reads what people write in the tracker: panels, mentions, Jira macros, Azure markup', () => {
    assert.equal(adfToMd({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { text: '@Jo' } }, { type: 'text', text: ' see ' }, { type: 'inlineCard', attrs: { url: 'https://e.x' } }] }, { type: 'panel', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'note' }] }] }] }), '@Jo see <https://e.x>\n\n> note\n');
    assert.equal(wikiToMd('h1. Title\n\n{noformat}\nraw\n{noformat}\n\nbq. quoted\n\n# one\n## nested\n'), '# Title\n\n```\nraw\n```\n\n> quoted\n\n1. one\n   1. nested\n');
    assert.equal(htmlToMd('<div><b>Bold</b> text<br>next line</div><ul><li>a</li><li>b</li></ul>'), '**Bold** text\nnext line\n\n* a\n* b\n');
  });
});

// ---------------------------------------------------------------------------------------------
// What people make in Jira and Markdown has no word for.
const p = (...content) => ({ type: 'paragraph', content: content.map((c) => (typeof c === 'string' ? { type: 'text', text: c } : c)) });
const TASKS = { type: 'taskList', attrs: { localId: 't' }, content: [{ type: 'taskItem', attrs: { localId: 'a', state: 'DONE' }, content: [{ type: 'text', text: 'Agree on the limit' }] }] };
const PANEL = { type: 'panel', attrs: { panelType: 'warning' }, content: [p('Mind the limit.'), p('It is 5.')] };
const CARD = p('See ', { type: 'inlineCard', attrs: { url: 'https://acme.example/design' } });
const MACRO = { type: 'extension', attrs: { extensionType: 'com.acme', extensionKey: 'diagram' } };
const WRITTEN = { type: 'doc', version: 1, content: [MACRO, { type: 'heading', attrs: { level: 2, localId: 'h' }, content: [{ type: 'text', text: 'Goal' }] }, PANEL, TASKS, CARD, p(), p('Nothing else. ')] };

describe('a description keeps what people made of it', () => {
  const md = adfToMd(WRITTEN);
  const notes = '## Implementation Notes\n\n* **Branch:** `feat/x`';

  it('text added at the end leaves every block before it as it was', () => {
    assert.deepEqual(keepBlocks(WRITTEN, `${md.trimEnd()}\n\n${notes}\n`).content, [...WRITTEN.content, ...mdToAdf(notes).content]);
  });

  it('a block whose text changed is written anew, one that is gone goes, and the others stay', () => {
    const { content } = keepBlocks(WRITTEN, md.replace('## Goal', '## The goal').replace(/^\* \[x\].*\n/m, ''));
    assert.deepEqual(content, [MACRO, { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'The goal' }] }, PANEL, CARD, p(), p('Nothing else. ')]);
  });

  it('blocks that moved stay as they were, and of two with the same text the one that is left is the later one', () => {
    const same = [p('Given a user'), TASKS, CARD, { ...p('Given a user'), marks: [{ type: 'alignment', attrs: { align: 'end' } }] }];
    const [one, tasks, card, two] = same.map((b) => adfToMd({ content: [b] }));
    const keep = (...texts) => keepBlocks({ content: same }, texts.join('\n')).content;
    assert.deepEqual(keep(card, one, tasks, two), [same[2], same[3], same[1], same[0]]);
    assert.deepEqual(keep('Given an admin\n', tasks, card, two), [p('Given an admin'), ...same.slice(1)]);
  });

  it('whatever a person writes about fences takes nothing in that follows it', () => {
    const code = (text, language) => ({ type: 'codeBlock', attrs: language ? { language } : {}, content: [{ type: 'text', text }] });
    const list = (block) => ({ type: 'orderedList', attrs: { order: 1 }, content: [{ type: 'listItem', content: [block] }] });
    for (const odd of [list(code('npm i\n\nnpm test', 'bash')), list(list(code('x'))), code('a\n\n```\n\nb'), p('``` some text'), p('```'), p('~~~'), p('one', { type: 'hardBreak' }, '```js'), p({ type: 'text', text: 'a `` b', marks: [{ type: 'code' }] })]) {
      const was = { type: 'doc', version: 1, content: [odd, TASKS, CARD, PANEL] };
      assert.deepEqual(keepBlocks(was, `${adfToMd(was)}\n${notes}\n`).content, [...was.content, ...mdToAdf(notes).content], JSON.stringify(odd));
    }
    assert.deepEqual(mdToAdf(adfToMd({ content: [p('```')] })).content, [p('```')]);
  });

  it('a text inside a code block is no block of its own', () => {
    const was = { type: 'doc', version: 1, content: [p('one')] };
    const text = '```\na\n\none\n\nb\n```\n\none\n';
    assert.deepEqual(keepBlocks(was, text), mdToAdf(text));
  });

  it('no description before: the text as it converts', () => {
    assert.deepEqual(keepBlocks(null, notes), mdToAdf(notes));
  });
});

describe('tracker choice and shared helpers', () => {
  it('follows tracker.type, then the code host, and defaults to GitHub', () => {
    assert.equal(trackerType({}), 'github');
    assert.equal(trackerType({ tracker: { type: 'jira' } }), 'jira');
    assert.equal(trackerType({ host: { type: 'azure-devops' } }), 'azure-boards');
    assert.equal(trackerType({ host: { type: 'azure-devops' }, tracker: { type: 'jira' } }), 'jira');
    assert.equal(trackerType({ host: { type: 'gitlab' } }), 'gitlab', 'GitLab issues are the GitLab host\'s own board');
    assert.throws(() => trackerType({ host: { type: 'bitbucket' } }), /set tracker.type/, 'Bitbucket names its board (Jira, usually)');
    assert.throws(() => trackerType({ tracker: { type: 'trello' } }), /use one of github, jira, azure-boards, gitlab, linear, custom/);
    assert.equal(trackerFor({ board: {} }).type, 'github');
  });

  it('expands ${ENV} and names a missing variable', () => {
    assert.equal(expandEnv('Bearer ${TRACKER_TEST_TOKEN}', { TRACKER_TEST_TOKEN: 'abc' }), 'Bearer abc');
    assert.throws(() => expandEnv('${TRACKER_TEST_MISSING}', {}), (e) => e instanceof TrackerError && /TRACKER_TEST_MISSING/.test(e.message));
    assert.equal(laneOf({ board: { columns: LANES }, tracker: { lanes: { review: 'In Review' } } }, 'in review'), 'review');
  });
});

// ---------------------------------------------------------------------------------------------
describe('Jira Cloud (REST v3, ADF)', () => {
  let fake;
  let tracker;
  const auth = `Basic ${Buffer.from('me@example.com:jira-secret').toString('base64')}`;
  before(async () => {
    process.env.TRACKER_TEST_JIRA_USER = 'me@example.com';
    process.env.TRACKER_TEST_JIRA_TOKEN = 'jira-secret';
    fake = await startFakeTracker('jira-cloud', { auth });
    tracker = trackerFor(baseConfig({ type: 'jira', deployment: 'cloud', url: fake.url, project: 'SHOP', auth: { user: '${TRACKER_TEST_JIRA_USER}', token: '${TRACKER_TEST_JIRA_TOKEN}' }, board: { id: 7 }, fields: { severity: 'customfield_10050', impact: 'customfield_10051', confidence: 'customfield_10052' } }));
  });
  after(() => fake.close());

  it('tickets: create, get by Jira key and factory key, list with pagination, children, parent, update', async () => {
    assert.deepEqual(tracker.reachable(), { ok: true, reason: null });
    assert.equal(tracker.identity().id, 'acc-1');
    const epic = tracker.tickets.create({ type: 'epic', key: 'epic-checkout', title: 'Epic: Checkout', body: '# Epic: Checkout\n\nAll of it.\n', labels: ['epic'] });
    assert.equal(epic.id, 'SHOP-1');
    const rendered = tracker.format.render({ key: 'PROMO-3', type: 'story', title: 'PROMO-3: [FE] Coupons', slug: 'PROMO-3-coupons' }, TEMPLATE);
    const story = tracker.tickets.create({ type: 'story', key: 'PROMO-3', title: 'PROMO-3: [FE] Coupons', body: rendered.body, labels: ['story', 'frontend'], parent: epic.id, blockedBy: [], fields: { severity: 'High' }, meta: rendered.meta });
    for (let i = 0; i < 3; i++) tracker.tickets.create({ type: 'story', title: `Extra ${i}`, body: 'x\n', parent: epic.id });
    const byKey = tracker.tickets.get('PROMO-3');
    assert.equal(byKey.id, story.id);
    assert.equal(byKey.key, 'PROMO-3');
    assert.equal(byKey.body, TEMPLATE, 'the description comes back exactly (the property keeps the Markdown)');
    assert.equal(byKey.parent, 'SHOP-1');
    assert.equal(byKey.meta.slug, 'PROMO-3-coupons');
    assert.equal(tracker.tickets.get('SHOP-2').key, 'PROMO-3');
    assert.equal(tracker.tickets.get('NOPE-404'), null);
    const parsed = tracker.format.parse(byKey);
    assert.equal(parsed.content, TEMPLATE);
    assert.equal(parsed.edited, false);
    const all = tracker.tickets.list();
    assert.equal(all.length, 5, 'three pages of two');
    assert.deepEqual(tracker.tickets.children(epic.id).map((t) => t.id), ['SHOP-2', 'SHOP-3', 'SHOP-4', 'SHOP-5']);
    assert.deepEqual(tracker.tickets.parent(story.id), { id: 'SHOP-1', number: 'SHOP-1', url: `${fake.url}/browse/SHOP-1` });
    assert.equal(tracker.tickets.setParent('SHOP-5', 'SHOP-1'), false);
    tracker.tickets.update(story.id, { title: 'PROMO-3: [FE] Coupon entry', labels: { add: ['needs-human'], remove: ['frontend'] }, fields: { impact: 'Low', confidence: 80 } });
    const after1 = tracker.tickets.get(story.id);
    assert.equal(after1.title, 'PROMO-3: [FE] Coupon entry');
    assert.deepEqual(after1.labels.sort(), ['factory-key-PROMO-3', 'needs-human', 'story']);
    assert.deepEqual(tracker.board.fields.get(story.id), { severity: 'High', impact: 'Low', confidence: 80 });
    const st = await fake.state();
    assert.deepEqual(st.issues['SHOP-2'].fields.customfield_10050, { value: 'High' });
    assert.ok(st.requests.some((r) => r.path === '/rest/api/3/search/jql'), 'Cloud searches through /search/jql');
    assert.equal(st.issues['SHOP-2'].fields.description.type, 'doc', 'the description is ADF');
  });

  it('a person editing the description: the converted text is read and flagged as edited', async () => {
    const st = await fake.state();
    const desc = st.issues['SHOP-2'].fields.description;
    desc.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Added in Jira.' }] });
    await fake.seed({ issues: { 'SHOP-2': { ...st.issues['SHOP-2'], fields: { ...st.issues['SHOP-2'].fields, description: desc } } } });
    const t = tracker.tickets.get('PROMO-3');
    assert.ok(t.body.endsWith('Added in Jira.\n'));
    const parsed = tracker.format.parse(t);
    assert.equal(parsed.edited, true);
    assert.equal(parsed.meta.key, 'PROMO-3', 'the metadata survives the edit');
  });

  // A ticket a person wrote, fetched into a checkout, and what `board publish` and `board fetch` make of it.
  async function written(key) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jira-publish-')));
    temps.push(root);
    const config = { ...baseConfig({ type: 'jira', deployment: 'cloud', url: fake.url, project: 'SHOP', auth: { user: '${TRACKER_TEST_JIRA_USER}', token: '${TRACKER_TEST_JIRA_TOKEN}' } }), root, tickets: { dir: '.factory/state/board', repo: null } };
    await fake.seed({ issues: { [key]: { key, id: key.slice(5), fields: { summary: 'Limit', description: WRITTEN, issuetype: { name: 'Story' }, labels: [], status: { name: 'Testing', statusCategory: { key: 'indeterminate' } }, updated: '2026-11-01T00:00:00Z', issuelinks: [] } } } });
    const file = ticketFile(config, key);
    const said = [];
    const quietly = (run) => {
      const real = [console.log, console.error];
      console.log = console.error = (m) => said.push(m);
      try {
        return run();
      } finally {
        [console.log, console.error] = real;
      }
    };
    const edit = async (change) => {
      const issue = (await fake.state()).issues[key];
      change(issue.fields);
      await fake.seed({ issues: { [key]: issue } });
    };
    return {
      file,
      said,
      edit,
      text: () => fs.readFileSync(file, 'utf8'),
      fetch: (options) => fetchTickets(config, [key], { log: (m) => said.push(m), ...options })[0].status,
      fileOf: (other) => ticketFile(config, other),
      create: (story) => quietly(() => newCommand(config, { file: story })),
      publish: (other = key) => quietly(() => publishCommand(config, { key: other })),
      description: async () => (await fake.state()).issues[key].fields.description.content,
    };
  }

  it('the notes reach a ticket a person wrote after the factory commented on it, and nothing of theirs changes', async () => {
    const t = await written('SHOP-61');
    assert.equal(t.fetch(), 'fetched');
    const before = t.text();
    fs.appendFileSync(t.file, '\n## Implementation Notes\n\n- **Branch:** `feat/x`\n');
    await t.edit((f) => (f.updated = '2026-11-02T00:00:00Z'));
    assert.equal(t.publish(), 0, t.said.join('\n'));
    const after = await t.description();
    assert.deepEqual(after.slice(0, WRITTEN.content.length), WRITTEN.content);
    assert.deepEqual(after.slice(WRITTEN.content.length).map((b) => b.type), ['heading', 'bulletList', 'paragraph'], 'the notes and the line that ends them, no heading with the key and title');
    assert.equal(t.fetch({ refresh: true }), 'fetched');
    assert.equal(ticketSha(t.text()), ticketSha(before), 'a test plan made from it still holds');
    // The notes change again.
    fs.writeFileSync(t.file, t.text().replace('feat/x', 'feat/y'));
    assert.equal(t.publish(), 0, t.said.join('\n'));
    assert.match(JSON.stringify(await t.description()), /feat\/y/);
    assert.deepEqual((await t.description()).slice(0, WRITTEN.content.length), WRITTEN.content);
  });

  it('notes go on the text somebody changed meanwhile, and what they wrote below the notes is part of the ticket', async () => {
    const t = await written('SHOP-66');
    t.fetch();
    fs.appendFileSync(t.file, '\n## Implementation Notes\n\n- one\n');
    await t.edit((f) => Object.assign(f, { updated: '2026-11-05T00:00:00Z' }).description.content.unshift(p('New at the top.')));
    assert.equal(t.publish(), 0, t.said.join('\n'));
    assert.deepEqual((await t.description()).slice(0, WRITTEN.content.length + 1), [p('New at the top.'), ...WRITTEN.content]);
    assert.match(JSON.stringify(await t.description()), /"one"/);
    const planned = ticketSha(t.text());
    await t.edit((f) => Object.assign(f, { updated: '2026-11-06T00:00:00Z' }).description.content.push(p('And CSV too.'), TASKS));
    fs.writeFileSync(t.file, t.text().replace('one', 'two'));
    assert.equal(t.fetch(), 'fetched');
    assert.match(withoutNotes(t.text()), /And CSV too\./);
    assert.notEqual(ticketSha(t.text()), planned, 'the test plan is made again');
    assert.equal(t.publish(), 0, t.said.join('\n'));
    const after = await t.description();
    assert.deepEqual(after.slice(-2), [p('And CSV too.'), TASKS]);
    assert.match(JSON.stringify(after), /"two"/);
    assert.doesNotMatch(JSON.stringify(after), /"one"/);
    // Typed on the line that ends the notes, where the editor puts the cursor.
    await t.edit((f) => Object.assign(f, { updated: '2026-11-07T00:00:00Z' }).description.content.find((b) => JSON.stringify(b).includes('End of the implementation notes')).content.push({ type: 'text', text: ' And XML.' }));
    fs.writeFileSync(t.file, t.text().replace('two', 'three'));
    assert.equal(t.publish(), 0, t.said.join('\n'));
    assert.match(withoutNotes(t.text()), /^And XML\.$/m);
    assert.deepEqual((await t.description()).slice(-3), [p('And XML.'), p('And CSV too.'), TASKS]);
  });

  it('a fetch with --refresh keeps the notes that could not be published', async () => {
    const t = await written('SHOP-67');
    t.fetch();
    fs.appendFileSync(t.file, '\n## Implementation Notes\n\n- one\n');
    assert.equal(t.fetch({ refresh: true }), 'fetched');
    assert.match(t.text(), /^- one$/m);
    assert.equal(t.publish(), 0, t.said.join('\n'));
    assert.match(JSON.stringify(await t.description()), /"one"/);
  });

  it('notes a person changed stay theirs: publish refuses, and a refresh takes them', async () => {
    const t = await written('SHOP-68');
    t.fetch();
    fs.appendFileSync(t.file, '\n## Implementation Notes\n\n- one\n');
    t.publish();
    await t.edit((f) => (f.description = JSON.parse(JSON.stringify(Object.assign(f, { updated: '2026-11-07T00:00:00Z' }).description).replace('"one"', '"one, by Ann"'))));
    fs.writeFileSync(t.file, t.text().replace('one', 'two'));
    assert.equal(t.publish(), 1);
    assert.match(t.said.at(-1), /changed on Jira since it was fetched/);
    assert.match(JSON.stringify(await t.description()), /one, by Ann/);
    t.fetch({ refresh: true });
    assert.match(t.text(), /one, by Ann/);
  });

  it('a tracker that gives a text back in its own spelling does not count as a person\'s change', async () => {
    const t = await written('SHOP-62');
    t.fetch();
    await fake.seed({ completesDocuments: true });
    for (const note of ['\n## Implementation Notes\n\n- one\n', '- two, in **`src/limit.ts`**, see <https://acme.example/b>\n', '- three, **keep `x` on**, **[the plan](https://acme.example/p)**, ~~`old`~~\n', '- four\n']) {
      fs.writeFileSync(t.file, `${t.text().split(NOTES_END)[0].trimEnd()}\n${note}`);
      assert.equal(t.publish(), 0, t.said.join('\n'));
    }
    await fake.seed({ completesDocuments: false });
    assert.match(tracker.tickets.get('SHOP-62').body, /^\* one\n\* two, in `src\/limit\.ts`/m, 'Jira has no bold code');
  });

  it('a ticket the factory made can be published after an edit, in whatever spelling the tracker keeps', async () => {
    await fake.seed({ completesDocuments: true });
    const t = await written('SHOP-65');
    const story = path.join(path.dirname(t.file), 'new.md');
    fs.mkdirSync(path.dirname(story), { recursive: true });
    fs.writeFileSync(story, '# PROMO-9: Limit\n\n- one, with **`POST /limit`** and <https://acme.example/c>\n');
    assert.equal(t.create(story), 0, t.said.join('\n'));
    fs.appendFileSync(t.fileOf('PROMO-9'), '- two\n');
    assert.equal(t.publish('PROMO-9'), 0, t.said.join('\n'));
    await fake.seed({ completesDocuments: false });
  });

  it('an answer under Decisions keeps the description, and is no part of the story; a text a person adds below it is', async () => {
    const t = await written('SHOP-63');
    t.fetch();
    const before = t.text();
    tracker.tickets.update('SHOP-63', { body: upsertDecisions(tracker.tickets.get('SHOP-63').body, { round: 1, by: 'ann', at: 't', answers: [{ id: 'Q1', title: 'Which?', said: 'This' }] }) });
    assert.deepEqual((await t.description()).slice(0, WRITTEN.content.length), WRITTEN.content);
    assert.equal(t.fetch({ refresh: true }), 'fetched');
    assert.equal(t.text(), before);
    await t.edit((f) => f.description.content.push(PANEL, TASKS, CARD, p('Below it.')));
    t.fetch({ refresh: true });
    assert.equal(t.text(), `${before}\n${adfToMd({ content: [PANEL, TASKS, CARD, p('Below it.')] })}`);
    fs.appendFileSync(t.file, '\n## Implementation Notes\n\n- one\n');
    assert.equal(t.publish(), 0, t.said.join('\n'));
    const body = tracker.tickets.get('SHOP-63').body;
    assert.match(extractDecisions(body), /Which\?/);
    assert.deepEqual((await t.description()).slice(0, WRITTEN.content.length + 4), [...WRITTEN.content, PANEL, TASKS, CARD, p('Below it.')]);
  });

  it('notes that are not published yet stay when only comments or answers came; the answers are read', async () => {
    const t = await written('SHOP-64');
    t.fetch();
    fs.appendFileSync(t.file, '\n## Implementation Notes\n\n- one\n');
    const local = t.text();
    tracker.tickets.update('SHOP-64', { body: upsertDecisions(tracker.tickets.get('SHOP-64').body, { round: 1, by: 'ann', at: 't', answers: [{ id: 'Q1', title: 'Which?', said: 'This' }] }) });
    await t.edit((f) => (f.updated = '2026-11-03T00:00:00Z'));
    assert.equal(t.fetch(), 'unchanged');
    assert.equal(t.text(), local);
    assert.match(fs.readFileSync(path.join(path.dirname(t.file), 'decisions.md'), 'utf8'), /Which\?/);
    await t.edit((f) => Object.assign(f, { updated: '2026-11-04T00:00:00Z' }).description.content.unshift(p('New.')));
    fs.writeFileSync(t.file, `${local}\n## Mine\n\nA story of my own.\n`);
    assert.equal(t.fetch(), 'conflict');
    assert.match(t.said.at(-1), /changed on Jira and has unpublished local edits/);
  });

  it('comments: hidden markers in a comment property, upsert by marker, pagination', async () => {
    tracker.tickets.comment('SHOP-2', 'Claimed.\n\n<!-- pipeline-board:{"seq":1} -->');
    for (let i = 0; i < 2; i++) tracker.tickets.comment('SHOP-2', `note ${i}`);
    const r = tracker.tickets.comment('SHOP-2', 'Evidence v2\n\n<!-- pipeline-epic-evidence:{"a":1} -->', { marker: /pipeline-epic-evidence/ });
    assert.equal(r.created, true);
    const again = tracker.tickets.comment('SHOP-2', 'Evidence v3\n\n<!-- pipeline-epic-evidence:{"a":2} -->', { marker: /pipeline-epic-evidence/ });
    assert.equal(again.created, false);
    const list = tracker.tickets.comments('SHOP-2');
    assert.equal(list.length, 4, 'two pages');
    assert.equal(list[0].body, 'Claimed.\n\n<!-- pipeline-board:{"seq":1} -->');
    assert.equal(list[3].body, 'Evidence v3\n\n<!-- pipeline-epic-evidence:{"a":2} -->');
    const st = await fake.state();
    assert.ok(!JSON.stringify(st.comments['SHOP-2'][0].body).includes('<!--'), 'the marker is not in the visible comment');
  });

  it('comments: the marker goes with the text in one call, a quiet edit tells no watcher, and a deleted one is gone', async () => {
    const writes = async (from) => (await fake.state()).requests.slice(from).filter((r) => r.method !== 'GET').map((r) => [r.method, r.path.replace(/^.*\/SHOP-2/, ''), r.search]);
    const start = (await fake.state()).requests.length;
    const { id } = tracker.tickets.comment('SHOP-2', 'Working.\n\n<!-- pipeline-board:{"seq":2} -->');
    assert.deepEqual(await writes(start), [['POST', '/comment', '']], 'a death after it never leaves a comment without its marker');
    const edits = (await fake.state()).requests.length;
    tracker.tickets.editComment('SHOP-2', id, 'Idle.\n\n<!-- pipeline-board:{"seq":3} -->', { quiet: true });
    tracker.tickets.editComment('SHOP-2', id, 'Ready.\n\n<!-- pipeline-board:{"seq":4} -->');
    assert.deepEqual(await writes(edits), [['PUT', `/comment/${id}`, '?notifyUsers=false'], ['PUT', `/comment/${id}`, '']]);
    assert.equal(tracker.tickets.comments('SHOP-2').at(-1).body, 'Ready.\n\n<!-- pipeline-board:{"seq":4} -->');
    const others = tracker.tickets.comments('SHOP-2').filter((c) => c.id !== id);
    tracker.tickets.deleteComment('SHOP-2', id);
    assert.deepEqual(tracker.tickets.comments('SHOP-2'), others);
  });

  it('comments: a reply names the comment it answers, by the id the list gives it', async () => {
    const st = await fake.state();
    const root = st.comments['SHOP-2'][0];
    // Jira answers the parent as a number, and a comment's id as a string.
    await fake.seed({ comments: { 'SHOP-2': [...st.comments['SHOP-2'], { ...root, id: '7001', parentId: Number(root.id) }] } });
    const list = tracker.tickets.comments('SHOP-2');
    assert.equal(list.at(-1).parent, root.id);
    assert.equal(list[0].parent, undefined);
    await fake.seed({ comments: { 'SHOP-2': st.comments['SHOP-2'] } });
  });

  it('attachments, pull request links, lanes, board items and setup', async () => {
    const a = tracker.tickets.attach('SHOP-2', { name: 'Main.png', data: Buffer.from([1, 2, 3, 250]) });
    assert.equal(a.name, 'Main.png');
    const list = tracker.tickets.attachments('SHOP-2');
    assert.equal(list.length, 1);
    assert.deepEqual([...tracker.tickets.download(list[0])], [1, 2, 3, 250]);
    tracker.tickets.link('SHOP-2', { url: 'https://dev.azure.com/acme/shop/_git/app/pullrequest/9', title: 'PR 9' });
    tracker.tickets.link('SHOP-2', { url: 'https://dev.azure.com/acme/shop/_git/app/pullrequest/9', title: 'PR 9' });
    const st = await fake.state();
    assert.equal(Object.keys(st.remoteLinks['SHOP-2']).length, 1, 'a link is idempotent');
    assert.equal(tracker.board.lane('SHOP-2'), 'backlog');
    assert.equal(tracker.board.move('SHOP-2', 'inProgress'), true);
    assert.equal(tracker.board.lane('SHOP-2'), 'inProgress');
    assert.equal(tracker.board.move('SHOP-2', 'inProgress'), false);
    assert.throws(() => tracker.board.move('SHOP-2', 'failed'), /no transition .* to "Failed"/);
    const items = tracker.board.items();
    assert.equal(items.find((i) => i.key === 'PROMO-3').column, 'inProgress');
    assert.equal(items.find((i) => i.key === 'PROMO-3').severity, 'High');
    assert.equal(tracker.board.items({ lane: 'inProgress' }).length, 1);
    const before1 = (await fake.state()).requests.filter((r) => r.method !== 'GET' && r.method !== 'POST').length;
    const s = tracker.board.setup({ dryRun: true });
    assert.ok(s.manual.some((m) => /status "Failed"/.test(m)), 'a missing status is for a person');
    assert.ok(s.manual.some((m) => /custom field "Complexity"/.test(m)), 'a missing field is for a person');
    assert.ok(s.manual.some((m) => /issue type "Task"/.test(m)));
    assert.ok(s.manual.some((m) => /Failed|statuses .* to columns/.test(m)));
    const after1 = (await fake.state()).requests.filter((r) => r.method !== 'GET' && r.method !== 'POST').length;
    assert.equal(after1, before1, 'setup changes nothing');
  });

  it('board new with mockups, then board fetch: attachments carry the mockups, checked by sha256', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jira-new-')));
    temps.push(root);
    const mock = path.join(root, 'PROMO-7-cart');
    fs.mkdirSync(path.join(mock, 'img'), { recursive: true });
    fs.writeFileSync(path.join(mock, 'README.md'), '# Cart\n');
    fs.writeFileSync(path.join(mock, 'img', 'Main.png'), Buffer.from([137, 80, 78, 71]));
    const story = path.join(root, 'PROMO-7.md');
    fs.writeFileSync(story, TEMPLATE.replace('# [FE] <Feature title>', '# PROMO-7: [FE] Cart'));
    const config = { ...baseConfig({ type: 'jira', deployment: 'cloud', url: fake.url, project: 'SHOP', auth: { user: '${TRACKER_TEST_JIRA_USER}', token: '${TRACKER_TEST_JIRA_TOKEN}' } }), root, tickets: { dir: '.factory/state/board', repo: null } };
    const log = console.log;
    console.log = () => {};
    let code;
    try {
      code = newCommand(config, { file: story, mockups: mock });
    } finally {
      console.log = log;
    }
    assert.equal(code, 0);
    fs.rmSync(path.join(root, '.factory'), { recursive: true });
    const [r] = fetchTickets(config, ['PROMO-7']);
    assert.equal(r.status, 'fetched', r.message);
    assert.equal(fs.readFileSync(ticketFile(config, 'PROMO-7'), 'utf8'), TEMPLATE.replace('# [FE] <Feature title>', '# PROMO-7: [FE] Cart'));
    assert.deepEqual([...fs.readFileSync(path.join(ticketDir(config, 'PROMO-7'), 'mockups', 'PROMO-7-cart', 'img', 'Main.png'))], [137, 80, 78, 71]);
    assert.equal(readMeta(config, 'PROMO-7').slug, 'PROMO-7-fe-cart', 'the metadata came back from the issue property');
  });

  it('retries a 429 (Retry-After) and refuses a bad token clearly', async () => {
    await fake.fail({ path: '/rest/api/3/myself', status: 429, times: 2, retryAfter: 0 });
    assert.equal(tracker.identity().id, 'acc-1');
    const st = await fake.state();
    assert.equal(st.requests.filter((r) => r.path === '/rest/api/3/myself').length, 5, 'two refused, then answered (plus the two earlier calls)');
    process.env.TRACKER_TEST_JIRA_BAD = 'wrong';
    const bad = trackerFor(baseConfig({ type: 'jira', deployment: 'cloud', url: fake.url, project: 'SHOP', auth: { user: 'me@example.com', token: '${TRACKER_TEST_JIRA_BAD}' } }));
    assert.throws(() => bad.identity(), (e) => e.code === 'auth' && /check the token/.test(e.message));
    assert.equal(bad.reachable().ok, false);
    assert.throws(() => bad.tickets.history('SHOP-2'), (e) => e.unsupported === true);
  });
});

// ---------------------------------------------------------------------------------------------
describe('Jira Data Center (REST v2, wiki markup, self-hosted base path)', () => {
  let fake;
  let tracker;
  before(async () => {
    process.env.TRACKER_TEST_JIRA_PAT = 'dc-pat';
    fake = await startFakeTracker('jira-dc', { prefix: '/jira', auth: 'Bearer dc-pat' });
    tracker = trackerFor(baseConfig({ type: 'jira', url: fake.url, project: 'SHOP', auth: { token: '${TRACKER_TEST_JIRA_PAT}' }, fields: { epicLink: 'customfield_10014' } }));
  });
  after(() => fake.close());

  it('detects Data Center, writes wiki markup, links epics through Epic Link, pages with startAt', async () => {
    const epic = tracker.tickets.create({ type: 'epic', title: 'Epic', body: 'E\n' });
    assert.equal(tracker.deployment, 'datacenter');
    for (let i = 0; i < 3; i++) tracker.tickets.create({ type: 'story', title: `S${i}`, body: TEMPLATE, parent: epic.id });
    const st = await fake.state();
    assert.equal(typeof st.issues['SHOP-2'].fields.description, 'string');
    assert.match(st.issues['SHOP-2'].fields.description, /^h1\. \\\[FE\\\] <Feature title>/);
    assert.equal(st.issues['SHOP-2'].fields.customfield_10014, 'SHOP-1');
    assert.ok(st.requests.every((r) => r.path.startsWith('/jira/')), 'every call goes under the base path');
    assert.equal(tracker.tickets.children('SHOP-1').length, 3);
    assert.ok((await fake.state()).requests.some((r) => r.path === '/jira/rest/api/2/search'));
    // A ticket a person wrote in Jira (no factory metadata) reads as a story.
    await fake.seed({ issues: { 'SHOP-9': { key: 'SHOP-9', id: '9', fields: { summary: 'Native story', description: 'h2. Goal\n\n* one\n* two', issuetype: { name: 'Story' }, labels: [], status: { name: 'Ready', statusCategory: { key: 'new' } }, updated: '2026-11-01T00:00:00Z', issuelinks: [] } } } });
    const native = tracker.tickets.get('SHOP-9');
    assert.equal(tracker.format.parse(native).content, '# SHOP-9: Native story\n\n## Goal\n\n* one\n* two\n');
    assert.equal(tracker.board.lane('SHOP-9'), 'ready');
    tracker.tickets.comment('SHOP-9', 'hello **world**');
    assert.equal(tracker.tickets.comments('SHOP-9')[0].body, 'hello **world**');
  });

  it('feeds the ticket cache: board fetch of a Jira ticket', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jira-cache-')));
    temps.push(root);
    const config = { ...baseConfig({ type: 'jira', url: fake.url, project: 'SHOP', auth: { token: '${TRACKER_TEST_JIRA_PAT}' }, fields: { epicLink: 'customfield_10014' } }), root, tickets: { dir: '.factory/state/board', repo: null } };
    const results = fetchTickets(config, ['SHOP-9']);
    assert.equal(results[0].status, 'fetched', results[0].message);
    assert.equal(fs.readFileSync(ticketFile(config, 'SHOP-9'), 'utf8'), '# SHOP-9: Native story\n\n## Goal\n\n* one\n* two\n');
    assert.equal(readMeta(config, 'SHOP-9').issue.number, 'SHOP-9');
    fs.appendFileSync(ticketFile(config, 'SHOP-9'), '\n## Implementation Notes\n\n- one\n');
    const log = console.log;
    const said = [];
    console.log = (m) => said.push(m);
    try {
      assert.equal(publishCommand(config, { key: 'SHOP-9' }), 0);
      const published = (await fake.state()).issues['SHOP-9'];
      assert.equal(published.fields.description.trimEnd(), `h2. Goal\n\n* one\n* two\n\nh2. Implementation Notes\n\n* one\n\n${NOTES_END}`);
      // Wiki markup cannot be kept block by block, so what Markdown has no word for is not rewritten.
      const panel = `${published.fields.description}\n{panel:title=Mind}{color:red}Staff{color}{panel}`;
      await fake.seed({ issues: { 'SHOP-9': { ...published, fields: { ...published.fields, description: panel } } } });
      fetchTickets(config, ['SHOP-9'], { refresh: true });
      fs.appendFileSync(ticketFile(config, 'SHOP-9'), '- two\n');
      assert.equal(publishCommand(config, { key: 'SHOP-9' }), 0);
      assert.equal((await fake.state()).issues['SHOP-9'].fields.description, panel);
    } finally {
      console.log = log;
    }
    assert.match(said.at(-1), /SHOP-9: its description has formatting .* Jira would lose; not published/);
  });
});

// ---------------------------------------------------------------------------------------------
// The team's Jira project is shared: the factory lists, moves and changes only the tickets of its board (the
// board's saved filter, or `tracker.scope`), and still reads any ticket asked for by key.
describe('Jira board scope', () => {
  let fake;
  let tracker;
  const auth = `Basic ${Buffer.from('me@example.com:jira-secret').toString('base64')}`;
  const jiraConfig = (extra = {}) => baseConfig({ type: 'jira', deployment: 'cloud', url: fake.url, project: 'SHOP', auth: { user: '${TRACKER_TEST_JIRA_USER}', token: '${TRACKER_TEST_JIRA_TOKEN}' }, board: { id: 7 }, ...extra });
  const issue = (key, team, { labels = [], summary = `Story ${key}` } = {}) => ({ key, id: key.replace(/\D/g, ''), fields: { summary, description: null, issuetype: { name: 'Story' }, labels, status: { id: '2', name: 'Ready', statusCategory: { key: 'new' } }, parent: null, updated: '2026-11-01T00:00:00Z', issuelinks: [], assignee: null, customfield_10050: { value: team } } });
  const searches = async () => (await fake.state()).requests.filter((r) => r.path.endsWith('/search/jql'));
  const writesTo = async (key) => (await fake.state()).requests.filter((r) => r.method !== 'GET' && r.path.includes(`/issue/${key}`));
  before(async () => {
    process.env.TRACKER_TEST_JIRA_USER = 'me@example.com';
    process.env.TRACKER_TEST_JIRA_TOKEN = 'jira-secret';
    fake = await startFakeTracker('jira-cloud', { auth });
    await fake.seed({ filters: { 10: { field: 'customfield_10050', value: 'Payments' } }, issues: { 'SHOP-1': issue('SHOP-1', 'Payments', { labels: ['factory-key-PROMO-1'], summary: 'Coupon entry' }), 'SHOP-2': issue('SHOP-2', 'Payments', { summary: 'Coupon list' }), 'SHOP-3': issue('SHOP-3', 'Other', { labels: ['factory-key-PROMO-9'], summary: 'Coupon admin' }) } });
    tracker = trackerFor(jiraConfig());
  });
  after(() => fake.close());

  it('lists, searches, finds and board items only inside the board filter', async () => {
    assert.deepEqual(tracker.tickets.list().map((t) => t.id).sort(), ['SHOP-1', 'SHOP-2']);
    assert.deepEqual(tracker.tickets.search({ text: 'Coupon' }).map((t) => t.id), ['SHOP-1', 'SHOP-2']);
    assert.equal(tracker.tickets.find('PROMO-1'), 'SHOP-1');
    assert.equal(tracker.tickets.find('PROMO-9'), null, 'a factory key on another team\'s ticket is not found');
    assert.deepEqual(tracker.board.items().map((i) => i.id).sort(), ['SHOP-1', 'SHOP-2']);
    assert.ok(tracker.board.items().every((i) => i.inScope === true));
    const sent = await searches();
    assert.ok(sent.length >= 5);
    assert.ok(sent.every((r) => r.body.jql.startsWith('filter = 10 AND ')), sent.map((r) => r.body.jql).join('\n'));
    assert.equal((await fake.state()).requests.filter((r) => r.path === '/rest/agile/1.0/board/7/configuration').length, 1, 'the board\'s filter is read once');
  });

  it('a write to a ticket outside the scope is refused; a read works', async () => {
    assert.equal(tracker.tickets.get('SHOP-3').id, 'SHOP-3');
    assert.equal(tracker.tickets.comments('SHOP-3').length, 0);
    assert.throws(() => tracker.tickets.comment('SHOP-3', 'x'), (e) => e.code === 'scope' && /^SHOP-3 is not on board 7 \(tracker\.board\.id \/ tracker\.scope\): the factory reads it but never changes it$/.test(e.message));
    assert.throws(() => tracker.board.move('SHOP-3', 'inProgress'), (e) => e.code === 'scope');
    assert.throws(() => tracker.board.moveItem('SHOP-3', 'inProgress'), (e) => e.code === 'scope');
    assert.throws(() => tracker.tickets.update('SHOP-3', { title: 'x' }), (e) => e.code === 'scope');
    assert.throws(() => tracker.tickets.update('SHOP-3', { state: 'closed' }), (e) => e.code === 'scope');
    assert.throws(() => tracker.tickets.setParent('SHOP-3', 'SHOP-1'), (e) => e.code === 'scope');
    assert.throws(() => tracker.tickets.editComment('SHOP-3', '1', 'x'), (e) => e.code === 'scope');
    assert.throws(() => tracker.tickets.editComment('SHOP-3', '1', 'x', { was: 'x' }), (e) => e.code === 'scope' && /not on board 7/.test(e.message));
    assert.throws(() => tracker.tickets.deleteComment('SHOP-3', '1', { was: 'x' }), (e) => e.code === 'scope' && /not on board 7/.test(e.message));
    assert.throws(() => tracker.tickets.attach('SHOP-3', { name: 'a.png', data: Buffer.from([1]) }), (e) => e.code === 'scope');
    assert.throws(() => tracker.tickets.link('SHOP-3', { url: 'https://x/pr/1' }), (e) => e.code === 'scope');
    assert.throws(() => tracker.board.fields.set('SHOP-3', { severity: 'High' }), (e) => e.code === 'scope');
    assert.deepEqual(await writesTo('SHOP-3'), [], 'nothing was sent to SHOP-3');
    assert.equal((await searches()).filter((r) => /key = "SHOP-3"/.test(r.body.jql)).length, 1, 'the scope of a key is asked once');
    assert.deepEqual(tracker.board.item({ id: 'SHOP-3' }), { id: 'SHOP-3', column: 'ready', status: 'Ready', handsOff: false, finished: false, inScope: false });
    assert.deepEqual(tracker.board.item({ id: 'SHOP-1' }), { id: 'SHOP-1', column: 'ready', status: 'Ready', handsOff: false, finished: false, inScope: true });
    assert.equal(tracker.tickets.comment('SHOP-1', 'on our board').created, true);
    assert.equal(tracker.board.move('SHOP-1', 'inProgress'), true);
  });

  it('tracker.scope is parenthesised and replaces the board filter', async () => {
    await fake.seed({ issues: { 'SHOP-5': issue('SHOP-5', 'Other', { labels: ['a'] }), 'SHOP-6': issue('SHOP-6', 'Other', { labels: ['b'] }) } });
    const before1 = (await searches()).length;
    const scoped = trackerFor(jiraConfig({ scope: 'labels = a OR labels = b' }));
    assert.deepEqual(scoped.tickets.list().map((t) => t.id), ['SHOP-5', 'SHOP-6']);
    assert.throws(() => scoped.tickets.comment('SHOP-1', 'x'), (e) => e.code === 'scope' && /SHOP-1 is not on board 7/.test(e.message));
    const sent = (await searches()).slice(before1);
    assert.ok(sent.length >= 2);
    assert.ok(sent.every((r) => r.body.jql.startsWith('(labels = a OR labels = b) AND ')), sent.map((r) => r.body.jql).join('\n'));
  });

  it('a trailing ORDER BY of a pasted board filter is dropped before the scope is parenthesised', async () => {
    const before1 = (await searches()).length;
    const scoped = trackerFor(jiraConfig({ scope: 'labels = a OR labels = b\n  order by Rank ASC, key DESC' }));
    scoped.tickets.list();
    const sent = (await searches()).slice(before1);
    assert.ok(sent.length >= 1);
    assert.ok(sent.every((r) => r.body.jql.startsWith('(labels = a OR labels = b) AND ') && r.body.jql.split(/order by/i).length === 2), sent.map((r) => r.body.jql).join('\n'));
  });

  it('a board id that cannot be read is a config error naming the id and the way out', async () => {
    await fake.fail({ path: '/rest/agile/1.0/board/404/configuration', status: 404, times: 1 });
    assert.throws(() => trackerFor(jiraConfig({ board: { id: 404 } })).tickets.list(), (e) => e.code === 'config' && /^tracker\.board\.id 404: .+; set tracker\.scope or fix the id$/.test(e.message));
  });

  it('a board without a saved filter is a config error naming the board; no board id is no scope', async () => {
    await fake.seed({ boardFilters: { 8: null } });
    assert.throws(() => trackerFor(jiraConfig({ board: { id: 8 } })).tickets.list(), (e) => e.code === 'config' && /board 8/.test(e.message));
    const unscoped = trackerFor(jiraConfig({ board: undefined }));
    assert.equal(unscoped.tickets.list().length, 5);
    assert.equal(unscoped.board.item({ id: 'SHOP-3' }).inScope, true);
  });

  it('applyEvent on an out-of-scope ticket returns out-of-scope and moves nothing', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jira-scope-')));
    temps.push(root);
    const config = { ...jiraConfig(), root };
    const was = process.env.PIPELINE_BOARD_OWNER;
    process.env.PIPELINE_BOARD_OWNER = 'me@box';
    try {
      const before1 = (await fake.state()).requests.length;
      const r = applyEvent(config, 'SHOP-3', { type: 'claim', id: 'claim:1', body: 'Claimed.' });
      assert.equal(r.status, 'out-of-scope');
      assert.equal(r.issue.number, 'SHOP-3');
      assert.ok(SETTLED.has('out-of-scope'), 'the stop hook does not report it again');
      const sent = (await fake.state()).requests.slice(before1);
      assert.deepEqual(sent.filter((x) => x.method !== 'GET' && !x.path.endsWith('/search/jql')), [], 'no move, no comment');
      assert.equal((await fake.state()).issues['SHOP-3'].fields.status.name, 'Ready');
    } finally {
      if (was === undefined) delete process.env.PIPELINE_BOARD_OWNER;
      else process.env.PIPELINE_BOARD_OWNER = was;
    }
  });

  it('board claim, board event and the story-start hook say the ticket is not on the team\'s board', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jira-scope-cli-')));
    temps.push(root);
    spawnSync('git', ['init', '-q', root]);
    fs.mkdirSync(path.join(root, '.factory'), { recursive: true });
    fs.writeFileSync(path.join(root, '.factory/config.json'), JSON.stringify({ tracker: { type: 'jira', deployment: 'cloud', url: fake.url, project: 'SHOP', auth: { user: '${TRACKER_TEST_JIRA_USER}', token: '${TRACKER_TEST_JIRA_TOKEN}' }, board: { id: 7 } } }));
    seedTicket(root, { key: 'SHOP-3', text: '# SHOP-3: Coupon admin\n\nText.\n' });
    const env = { ...process.env, PIPELINE_ROOT: root, PIPELINE_HEADLESS: '', PIPELINE_BOARD: '1', PIPELINE_BOARD_OWNER: 'me@box' };
    // The fake answers from a worker thread, so a blocking CLI run still reaches it.
    const cli = (...args) => spawnSync(process.execPath, [BOARD_CLI, ...args], { cwd: root, env, input: '{}', encoding: 'utf8' });
    const line = 'SHOP-3: not on the team\'s board; the factory leaves it alone.';
    const before1 = (await fake.state()).requests.length;
    const claimed = cli('claim', 'SHOP-3');
    assert.equal(claimed.status, 0, claimed.stderr);
    assert.equal(claimed.stdout.trim(), line);
    const event = cli('event', 'SHOP-3', 'testing');
    assert.equal(event.status, 0, event.stderr);
    assert.equal(event.stdout.trim(), line);
    const start = cli('hook', 'story-start', 'SHOP-3');
    assert.equal(start.status, 0, start.stderr);
    assert.equal(start.stdout.trim(), `Board: ${line}`);
    const sent = (await fake.state()).requests.slice(before1);
    assert.deepEqual(sent.filter((x) => x.method !== 'GET' && !x.path.endsWith('/search/jql')), [], 'nothing was written to Jira');
  });
});

// ---------------------------------------------------------------------------------------------
// Some statuses belong to people (QA, Ready for Regression), even one in Jira's Done category: no lane, open, never moved.
describe('Jira hands-off statuses', () => {
  let fake;
  let tracker;
  const auth = `Basic ${Buffer.from('me@example.com:jira-secret').toString('base64')}`;
  const jiraConfig = () => baseConfig({ type: 'jira', deployment: 'cloud', url: fake.url, project: 'SHOP', auth: { user: '${TRACKER_TEST_JIRA_USER}', token: '${TRACKER_TEST_JIRA_TOKEN}' }, handsOff: ['QA', 'Regression'] });
  const issue = (key, status, cat) => ({ key, id: key.replace(/\D/g, ''), fields: { summary: `Story ${key}`, description: null, issuetype: { name: 'Story' }, labels: [], status: { id: '9', name: status, statusCategory: { key: cat } }, parent: null, updated: '2026-11-01T00:00:00Z', issuelinks: [], assignee: null } });
  before(async () => {
    process.env.TRACKER_TEST_JIRA_USER = 'me@example.com';
    process.env.TRACKER_TEST_JIRA_TOKEN = 'jira-secret';
    fake = await startFakeTracker('jira-cloud', { auth });
    await fake.seed({ issues: { 'SHOP-4': issue('SHOP-4', 'Regression', 'done'), 'SHOP-5': issue('SHOP-5', 'QA', 'indeterminate'), 'SHOP-6': issue('SHOP-6', 'Done', 'done') } });
    tracker = trackerFor(jiraConfig());
  });
  after(() => fake.close());

  it('a ticket in a hands-off status has no lane, reads as open, and is never moved', async () => {
    const item = tracker.board.items().find((i) => i.id === 'SHOP-4');
    assert.equal(item.lane, null);
    assert.equal(item.column, null);
    assert.equal(item.handsOff, true);
    assert.equal(item.state, 'OPEN');
    assert.equal(tracker.tickets.get('SHOP-4').state, 'open');
    assert.deepEqual(tracker.board.item({ id: 'SHOP-5' }), { id: 'SHOP-5', column: null, status: 'QA', handsOff: true, finished: false, inScope: true });
    const done = tracker.board.items().find((i) => i.id === 'SHOP-6');
    assert.deepEqual([done.handsOff, done.lane, done.state], [false, 'done', 'CLOSED']);
    assert.throws(() => tracker.board.move('SHOP-4', 'done'), (e) => e.code === 'scope' && /hands-off/.test(e.message));
    assert.throws(() => tracker.board.moveItem('SHOP-5', 'inProgress'), (e) => e.code === 'scope' && /hands-off/.test(e.message));
    assert.equal((await fake.state()).issues['SHOP-4'].fields.status.name, 'Regression');
  });

  it('applyEvent returns hands-off and moves nothing; board claim and event say so', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jira-handsoff-')));
    temps.push(root);
    spawnSync('git', ['init', '-q', root]);
    fs.mkdirSync(path.join(root, '.factory'), { recursive: true });
    const stored = { tracker: { type: 'jira', deployment: 'cloud', url: fake.url, project: 'SHOP', auth: { user: '${TRACKER_TEST_JIRA_USER}', token: '${TRACKER_TEST_JIRA_TOKEN}' }, handsOff: ['QA', 'Regression'] } };
    fs.writeFileSync(path.join(root, '.factory/config.json'), JSON.stringify(stored));
    const was = process.env.PIPELINE_BOARD_OWNER;
    process.env.PIPELINE_BOARD_OWNER = 'me@box';
    try {
      const before1 = (await fake.state()).requests.length;
      const r = applyEvent({ ...jiraConfig(), root }, 'SHOP-4', { type: 'claim', id: 'claim:1', body: 'Claimed.' });
      assert.equal(r.status, 'hands-off');
      assert.equal(r.issue.number, 'SHOP-4');
      assert.ok(SETTLED.has('hands-off'));
      assert.deepEqual((await fake.state()).requests.slice(before1).filter((x) => x.method !== 'GET' && !x.path.endsWith('/search/jql')), [], 'no move, no comment');
    } finally {
      if (was === undefined) delete process.env.PIPELINE_BOARD_OWNER;
      else process.env.PIPELINE_BOARD_OWNER = was;
    }
    seedTicket(root, { key: 'SHOP-5', text: '# SHOP-5: Story\n\nText.\n' });
    const env = { ...process.env, PIPELINE_ROOT: root, PIPELINE_HEADLESS: '', PIPELINE_BOARD: '1', PIPELINE_BOARD_OWNER: 'me@box' };
    const cli = (...args) => spawnSync(process.execPath, [BOARD_CLI, ...args], { cwd: root, env, input: '{}', encoding: 'utf8' });
    const line = 'SHOP-5: in a hands-off status (a person\'s); the factory leaves it where it is.';
    const claimed = cli('claim', 'SHOP-5');
    assert.equal(claimed.status, 0, claimed.stderr);
    assert.equal(claimed.stdout.trim(), line);
    assert.ok(!/claimed/.test(claimed.stdout));
    const event = cli('event', 'SHOP-5', 'testing');
    assert.equal(event.status, 0, event.stderr);
    assert.equal(event.stdout.trim(), line);
    const start = cli('hook', 'story-start', 'SHOP-5');
    assert.equal(start.status, 0, start.stderr);
    assert.equal(start.stdout.trim(), `Board: ${line}`);
    assert.equal((await fake.state()).issues['SHOP-5'].fields.status.name, 'QA');
  });
  it('board sync leaves a hands-off ticket where it is and counts it as review for its epic', async () => {
    const withLabels = (i, labels, parent) => ({ ...i, fields: { ...i.fields, labels, parent: parent ? { key: parent } : null } });
    await fake.seed({ issues: {
      'SHOP-10': withLabels(issue('SHOP-10', 'Backlog', 'new'), ['epic']),
      'SHOP-11': withLabels(issue('SHOP-11', 'Regression', 'done'), [], 'SHOP-10'),
      'SHOP-12': withLabels(issue('SHOP-12', 'Done', 'done'), [], 'SHOP-10'),
      'SHOP-13': withLabels(issue('SHOP-13', 'QA', 'indeterminate'), ['epic']),
      'SHOP-14': withLabels(issue('SHOP-14', 'Done', 'done'), [], 'SHOP-13'),
    } });
    const config = jiraConfig();
    const moved = syncEpicColumns(config);
    assert.deepEqual(moved, ['SHOP-10']);
    const st = (await fake.state()).issues;
    assert.equal(st['SHOP-10'].fields.status.name, 'Pending Review');
    assert.equal(st['SHOP-11'].fields.status.name, 'Regression');
    assert.equal(st['SHOP-13'].fields.status.name, 'QA', 'a hands-off epic is not moved');
  });
  it('every write to a hands-off ticket is refused before anything is sent; reads work', async () => {
    const writes = async () => (await fake.state()).requests.filter((r) => r.method !== 'GET' && !r.path.endsWith('/search/jql'));
    const before1 = (await writes()).length;
    const refused = (e) => e.code === 'scope' && /^SHOP-4 is in Regression, a hands-off status \(tracker\.handsOff\): the factory reads it but never changes it$/.test(e.message);
    assert.throws(() => tracker.tickets.comment('SHOP-4', 'x'), refused);
    assert.throws(() => tracker.tickets.editComment('SHOP-4', '1', 'x'), refused);
    assert.throws(() => tracker.tickets.deleteComment('SHOP-4', '1'), refused);
    assert.throws(() => tracker.tickets.link('SHOP-4', { url: 'https://x/pr/1' }), refused);
    assert.throws(() => tracker.tickets.attach('SHOP-4', { name: 'a.png', data: Buffer.from([1]) }), refused);
    assert.throws(() => tracker.tickets.update('SHOP-4', { labels: { add: ['x'] }, state: 'closed' }), refused);
    assert.throws(() => tracker.tickets.update('SHOP-4', { assignees: ['u1'] }), refused);
    assert.throws(() => tracker.tickets.setParent('SHOP-4', 'SHOP-1'), refused);
    assert.throws(() => tracker.board.fields.set('SHOP-4', { severity: 'High' }), refused);
    assert.equal((await writes()).length, before1, 'nothing was written');
    assert.equal(tracker.tickets.get('SHOP-4').id, 'SHOP-4');
    assert.deepEqual(tracker.tickets.comments('SHOP-4'), []);
  });

  it('in a hands-off status only a comment the factory wrote is edited or deleted, from what it says now', async () => {
    await fake.seed({ issues: { 'SHOP-30': issue('SHOP-30', 'QA', 'indeterminate') } });
    const plain = trackerFor({ ...jiraConfig(), tracker: { ...jiraConfig().tracker, handsOff: undefined } });
    const [ours, theirs] = ['Ours.\n\n<!-- pipeline-board:{"seq":1} -->', 'Theirs.'].map((body) => ({ id: plain.tickets.comment('SHOP-30', body).id, body }));
    const bodies = () => plain.tickets.comments('SHOP-30').map((c) => c.body);
    const edit = (c, was) => () => tracker.tickets.editComment('SHOP-30', c.id, 'Changed.\n\n<!-- pipeline-board:{"seq":1} -->', { was });
    const refused = (e) => e.code === 'scope';
    const remove = (c, was) => () => tracker.tickets.deleteComment('SHOP-30', c.id, { was });
    for (const write of [edit, remove]) {
      assert.throws(write(ours), refused, 'no word on what it said');
      assert.throws(write(ours, 'Ours, before a person changed it.'), refused);
      assert.throws(write(theirs, theirs.body), refused, 'a person\'s comment');
      assert.throws(write({ id: '1' }, undefined), refused, 'a comment that is gone');
    }
    assert.deepEqual(bodies(), [ours.body, theirs.body]);
    edit(ours, ours.body)();
    assert.deepEqual(bodies(), ['Changed.\n\n<!-- pipeline-board:{"seq":1} -->', theirs.body]);
    remove(ours, 'Changed.\n\n<!-- pipeline-board:{"seq":1} -->')();
    assert.deepEqual(bodies(), [theirs.body]);
    assert.equal((await fake.state()).issues['SHOP-30'].fields.status.name, 'QA');
  });

  it('a result on a ticket a person moved on goes into the factory\'s own comment, and nothing else changes', async () => {
    const machine = () => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jira-handsoff-')));
      temps.push(root);
      return { ...jiraConfig(), root };
    };
    const at = (key, name) => fake.seed({ issues: { [key]: issue(key, name, 'indeterminate') } });
    const was = process.env.PIPELINE_BOARD_OWNER;
    process.env.PIPELINE_BOARD_OWNER = 'me@box';
    try {
      const config = machine();
      const say = (key, type, body) => applyEvent(config, key, { type, id: `${type}:1`, body }).status;
      await at('SHOP-31', 'Ready');
      assert.equal(say('SHOP-31', 'claim'), 'applied');
      const [working] = tracker.tickets.comments('SHOP-31');
      await at('SHOP-31', 'QA');
      const start = (await fake.state()).requests.length;
      assert.equal(say('SHOP-31', 'verified', '## Ready for review'), 'applied');
      assert.equal(say('SHOP-31', 'verified', '## Ready for review'), 'said');
      const [ready, ...more] = tracker.tickets.comments('SHOP-31');
      assert.deepEqual([more.length, ready.id], [0, working.id]);
      assert.match(ready.body, /^## Ready for review[^]*"column":"review"/);
      const writes = async (from) => (await fake.state()).requests.slice(from).filter((r) => r.method !== 'GET' && !r.path.endsWith('/search/jql')).map((r) => [r.method, r.path, r.search]);
      assert.deepEqual(await writes(start), [['PUT', `/rest/api/3/issue/SHOP-31/comment/${working.id}`, '']], 'with a notification: a new comment is not possible there');
      // A stop knows where it is, and what it replaces.
      let isHandsOff;
      assert.equal(say('SHOP-31', 'failed', (seen) => ((isHandsOff = seen.isHandsOff), 'The pipeline stopped.')), 'applied');
      assert.equal(isHandsOff, true);
      assert.match(tracker.tickets.comments('SHOP-31')[0].body, /^The pipeline stopped\.[^]*"column":null/);
      // Nothing is added: not without a comment of the factory's, and not beside one a person wrote in.
      await at('SHOP-32', 'QA');
      const plain = trackerFor({ ...jiraConfig(), tracker: { ...jiraConfig().tracker, handsOff: undefined } });
      plain.tickets.editComment('SHOP-31', working.id, tracker.tickets.comments('SHOP-31')[0].body.replace('stopped.', 'stopped. Ann looks at it.'));
      const later = (await fake.state()).requests.length;
      assert.deepEqual([say('SHOP-32', 'failed', 'x'), say('SHOP-31', 'verified', 'x')], ['hands-off', 'hands-off']);
      assert.deepEqual(await writes(later), []);
    } finally {
      if (was === undefined) delete process.env.PIPELINE_BOARD_OWNER;
      else process.env.PIPELINE_BOARD_OWNER = was;
    }
  });

  it('open lists and searches include a hands-off ticket in a Done category; closed ones leave it out', async () => {
    const ids = (list) => list.map((t) => t.id);
    assert.ok(ids(tracker.tickets.list({ state: 'open' })).includes('SHOP-4'));
    assert.ok(!ids(tracker.tickets.list({ state: 'closed' })).includes('SHOP-4'));
    assert.ok(ids(tracker.tickets.list({ state: 'closed' })).includes('SHOP-6'));
    assert.ok(ids(tracker.tickets.search({ text: 'Story', state: 'open' })).includes('SHOP-4'));
    assert.ok(!ids(tracker.tickets.search({ text: 'Story', state: 'closed' })).includes('SHOP-4'));
    const plain = trackerFor({ ...jiraConfig(), tracker: { ...jiraConfig().tracker, handsOff: undefined } });
    assert.ok(!ids(plain.tickets.list({ state: 'open' })).includes('SHOP-4'), 'without tracker.handsOff the category decides');
  });

  it('syncAssignees skips a hands-off child', async () => {
    const epic = { ...issue('SHOP-20', 'Backlog', 'new'), fields: { ...issue('SHOP-20', 'Backlog', 'new').fields, issuetype: { name: 'Epic' }, labels: ['epic'], assignee: { accountId: 'u1' } } };
    const child = (key, status, cat) => ({ ...issue(key, status, cat), fields: { ...issue(key, status, cat).fields, parent: { key: 'SHOP-20' } } });
    await fake.seed({ issues: { 'SHOP-20': epic, 'SHOP-21': child('SHOP-21', 'QA', 'indeterminate'), 'SHOP-22': child('SHOP-22', 'In Progress', 'indeterminate') } });
    const changed = tracker.board.syncAssignees('SHOP-20');
    assert.deepEqual(changed.map((c) => c.number), ['SHOP-22']);
    assert.equal((await fake.state()).issues['SHOP-21'].fields.assignee, null);
  });

  it('setup flags a hands-off name the project has no status for and a lane status that is also hands-off', () => {
    const flagged = trackerFor({ ...jiraConfig(), tracker: { ...jiraConfig().tracker, handsOff: ['QA', 'Typo', 'done'] } }).board.setup({ dryRun: true });
    assert.equal(flagged.manual.filter((m) => /Typo/.test(m) && /tracker\.handsOff/.test(m)).length, 1, flagged.manual.join('\n'));
    assert.equal(flagged.manual.filter((m) => /"Done"/.test(m) && /lane done/.test(m) && /hands-off/.test(m)).length, 1, flagged.manual.join('\n'));
    assert.ok(!flagged.manual.some((m) => /"QA"/.test(m)), 'a known hands-off status is not flagged');
    assert.deepEqual(tracker.board.setup({ dryRun: true }).manual.filter((m) => /handsOff|hands-off/.test(m)), []);
  });

  it('a blocker in a hands-off status gets no link and no write; a writable blocker is still linked', async () => {
    await fake.seed({ issues: { 'SHOP-3': issue('SHOP-3', 'Ready', 'new') } });
    const links = (await fake.state()).links.length;
    const created = tracker.tickets.create({ type: 'story', title: 'Blocked by QA', blockedBy: ['SHOP-5', 'SHOP-3'] });
    const st = await fake.state();
    assert.deepEqual(st.links.slice(links).map((l) => [l.outwardIssue.key, l.inwardIssue.key]), [['SHOP-3', created.id]]);
    assert.deepEqual(st.requests.filter((r) => r.method !== 'GET' && r.path.includes('/issue/SHOP-5')), []);
    assert.deepEqual(created.skippedBlockers, [{ id: 'SHOP-5', reason: 'in QA, a hands-off status (tracker.handsOff)' }]);
  });
});

// ---------------------------------------------------------------------------------------------
// A ticket in a finished status of the workflow other than the Done lane's (Closed, Won't Do): board sync leaves it there
// and says so once per status. Its bookkeeping runs once, and only for a ticket the factory ran (a teammate's gets none).
describe('Jira finished statuses', () => {
  let fake;
  const auth = `Basic ${Buffer.from('me@example.com:jira-secret').toString('base64')}`;
  const freshRoot = () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jira-finished-')));
    temps.push(root);
    return root;
  };
  const jiraConfig = (root = os.tmpdir(), project = 'SHOP') => ({ ...baseConfig({ type: 'jira', deployment: 'cloud', url: fake.url, project, auth: { user: '${TRACKER_TEST_JIRA_USER}', token: '${TRACKER_TEST_JIRA_TOKEN}' } }), root });
  const issue = (key, status, cat, { labels = [], parent = null, resolution = null } = {}) => ({ key, id: key.replace(/\D/g, ''), fields: { summary: `Story ${key}`, description: null, issuetype: { name: labels.includes('epic') ? 'Epic' : 'Story' }, labels, status: { id: '9', name: status, statusCategory: { key: cat } }, resolution: resolution ? { name: resolution } : null, parent: parent ? { key: parent } : null, updated: '2026-11-01T00:00:00Z', issuelinks: [], assignee: null } });
  const sync = (config, logs) => syncBoard(config, { listStories: () => [], log: (l) => logs.push(l), gate: () => ({ reopens: [], regated: [], reopenedLabel: 'reopened' }), refresh: () => [] });
  const writes = async () => (await fake.state()).requests.filter((r) => r.method !== 'GET' && !r.path.endsWith('/search/jql'));
  const leftFile = (root) => path.join(root, '.factory/state/board-sync/left-finished.json');
  // The run record `pipeline implement` keeps of a ticket it ran (no branch: no late outcome to look up on a code host).
  const ranByFactory = (root, key) => {
    fs.mkdirSync(path.join(root, '.factory/state/implement'), { recursive: true });
    fs.writeFileSync(path.join(root, '.factory/state/implement', `${key}.json`), JSON.stringify({ key }));
  };
  before(async () => {
    process.env.TRACKER_TEST_JIRA_USER = 'me@example.com';
    process.env.TRACKER_TEST_JIRA_TOKEN = 'jira-secret';
    fake = await startFakeTracker('jira-cloud', { auth });
    await fake.seed({ issues: {
      'SHOP-6': issue('SHOP-6', 'Done', 'done', { resolution: 'Done' }),
      'SHOP-7': issue('SHOP-7', 'Closed', 'done', { resolution: 'Done', parent: 'SHOP-9' }),
      'SHOP-8': issue('SHOP-8', "Won't Do", 'done', { resolution: "Won't Do" }),
      'SHOP-9': issue('SHOP-9', 'Closed', 'done', { labels: ['epic'] }),
      'SHOP-10': issue('SHOP-10', 'In Progress', 'indeterminate', { parent: 'SHOP-9' }),
      'SHOP-11': issue('SHOP-11', 'Done', 'done', { labels: ['epic'] }),
      'SHOP-12': issue('SHOP-12', 'In Progress', 'indeterminate', { parent: 'SHOP-11' }),
      // A teammate's plain epic and its Closed story, neither ever run by the factory.
      'SHOP-20': issue('SHOP-20', 'Done', 'done', { labels: ['epic'] }),
      'SHOP-21': issue('SHOP-21', 'Closed', 'done', { resolution: 'Done', parent: 'SHOP-20' }),
    } });
  });
  after(() => fake.close());

  it('board sync leaves a ticket in a finished status that is not Done where it is, and logs it once', async () => {
    const config = jiraConfig(freshRoot());
    const logs = [];
    assert.deepEqual(sync(config, logs).left.sort(), ['SHOP-21', 'SHOP-7', 'SHOP-8']);
    assert.deepEqual(sync(config, logs).left.sort(), ['SHOP-21', 'SHOP-7', 'SHOP-8']);
    assert.equal(logs.filter((l) => /SHOP-7 is in Closed/.test(l)).length, 1);
    assert.ok(logs.includes('SHOP-7 is in Closed, a finished status that is not Done: board sync leaves it there.'), logs.join('\n'));
    assert.ok(logs.includes('SHOP-8 is in Won\'t Do, a finished status that is not Done: board sync leaves it there.'), logs.join('\n'));
    const st = await fake.state();
    assert.deepEqual([st.issues['SHOP-7'].fields.status.name, st.issues['SHOP-8'].fields.status.name, st.issues['SHOP-9'].fields.status.name], ['Closed', "Won't Do", 'Closed']);
    assert.equal(st.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/transitions') && /SHOP-(7|8|9)\b/.test(r.path)).length, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(leftFile(config.root), 'utf8')), { 'SHOP-21': 'Closed', 'SHOP-7': 'Closed', 'SHOP-8': "Won't Do" });
  });

  it('a teammate\'s finished story under a teammate\'s epic gets no write at all: no evidence comment, no marker', async () => {
    const config = jiraConfig(freshRoot());
    const before1 = (await writes()).length;
    const logs = [];
    assert.ok(sync(config, logs).left.includes('SHOP-21'));
    assert.ok(logs.includes('SHOP-21 is in Closed, a finished status that is not Done: board sync leaves it there.'), logs.join('\n'));
    assert.deepEqual((await writes()).slice(before1).filter((r) => /\/issue\/SHOP-(20|21)\//.test(r.path)), [], 'nothing was written to the teammate\'s tickets');
    assert.equal(readEpicEvidence(config, 'SHOP-20'), null);
  });

  it('its bookkeeping runs once for a ticket the factory ran: the epic evidence says done after the first sync, and the second sync writes nothing', async () => {
    const root = freshRoot();
    ranByFactory(root, 'SHOP-7');
    const config = jiraConfig(root);
    const first = sync(config, []);
    assert.deepEqual([first.done, first.left.sort()], [[], ['SHOP-21', 'SHOP-7', 'SHOP-8']], 'nothing was moved');
    assert.equal(readEpicEvidence(config, 'SHOP-9').stories['SHOP-7'].status, 'done');
    const before1 = (await writes()).length;
    sync(config, []);
    assert.deepEqual((await writes()).slice(before1), [], 'the second sync writes nothing to Jira');
  });

  it('a left ticket a person reopens is forgotten: closed again into the same status, it is logged and bookkept again', async () => {
    const root = freshRoot();
    ranByFactory(root, 'SHOP-7');
    const config = jiraConfig(root);
    sync(config, []);
    await fake.seed({ issues: { 'SHOP-7': issue('SHOP-7', 'In Progress', 'indeterminate', { parent: 'SHOP-9' }) } });
    try {
      assert.ok(!sync(config, []).left.includes('SHOP-7'), 'reopened, it is not left');
      assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(leftFile(config.root), 'utf8')), 'SHOP-7'), false, 'the reopen removes it from the file');
      // The factory runs it again: its section on the epic's evidence is no longer done.
      upsertEpicEvidence(config, { epicNumber: 'SHOP-9', key: 'SHOP-7', story: { status: 'inProgress' } });
      await fake.seed({ issues: { 'SHOP-7': issue('SHOP-7', 'Closed', 'done', { resolution: 'Done', parent: 'SHOP-9' }) } });
      const logs = [];
      assert.ok(sync(config, logs).left.includes('SHOP-7'));
      assert.deepEqual(logs.filter((l) => /SHOP-7 is in/.test(l)), ['SHOP-7 is in Closed, a finished status that is not Done: board sync leaves it there.']);
      assert.equal(readEpicEvidence(config, 'SHOP-9').stories['SHOP-7'].status, 'done', 'the bookkeeping ran again');
    } finally {
      await fake.seed({ issues: { 'SHOP-7': issue('SHOP-7', 'Closed', 'done', { resolution: 'Done', parent: 'SHOP-9' }) } });
    }
  });

  it('a ticket moved to another finished status is logged again', async () => {
    const root = freshRoot();
    ranByFactory(root, 'SHOP-8');
    const config = jiraConfig(root);
    sync(config, []);
    await fake.seed({ issues: { 'SHOP-8': issue('SHOP-8', 'Closed', 'done', { resolution: "Won't Do" }) } });
    try {
      const logs = [];
      const before1 = (await writes()).length;
      assert.deepEqual(sync(config, logs).left.sort(), ['SHOP-21', 'SHOP-7', 'SHOP-8']);
      assert.deepEqual(logs.filter((l) => /finished status/.test(l)), ['SHOP-8 is in Closed, a finished status that is not Done: board sync leaves it there.']);
      assert.deepEqual((await writes()).slice(before1), [], 'its bookkeeping is not done again');
      assert.deepEqual(JSON.parse(fs.readFileSync(leftFile(config.root), 'utf8')), { 'SHOP-21': 'Closed', 'SHOP-7': 'Closed', 'SHOP-8': 'Closed' });
    } finally {
      await fake.seed({ issues: { 'SHOP-8': issue('SHOP-8', "Won't Do", 'done', { resolution: "Won't Do" }) } });
    }
  });

  it('a finished epic outside Done is not moved by its stories; one in Done is moved as today', async () => {
    await fake.seed({ issues: { 'SHOP-11': issue('SHOP-11', 'Done', 'done', { labels: ['epic'] }) } });
    const moved = syncEpicColumns(jiraConfig());
    assert.deepEqual(moved, ['SHOP-11']);
    const st = (await fake.state()).issues;
    assert.equal(st['SHOP-9'].fields.status.name, 'Closed');
    assert.equal(st['SHOP-11'].fields.status.name, 'In Progress');
  });

  it('board.item says finished; the Done lane\'s own status is finished and in Done', async () => {
    // Its own project, so its tickets are in no other test's board and no other test's tickets are in its.
    await fake.seed({ issues: {
      'BOOK-1': issue('BOOK-1', 'Closed', 'done', { resolution: 'Done' }),
      'BOOK-2': issue('BOOK-2', 'Done', 'done', { resolution: 'Done' }),
      'BOOK-3': issue('BOOK-3', 'In Progress', 'indeterminate'),
      'BOOK-4': issue('BOOK-4', "Won't Do", 'done', { resolution: "Won't Do" }),
    } });
    const book = trackerFor(jiraConfig(freshRoot(), 'BOOK'));
    assert.deepEqual(book.board.item({ id: 'BOOK-1' }), { id: 'BOOK-1', column: null, status: 'Closed', handsOff: false, finished: true, inScope: true });
    assert.deepEqual(book.board.item({ id: 'BOOK-2' }), { id: 'BOOK-2', column: 'done', status: 'Done', handsOff: false, finished: true, inScope: true });
    assert.equal(book.board.item({ id: 'BOOK-3' }).finished, false);
    const items = Object.fromEntries(book.board.items().map((i) => [i.id, i]));
    assert.deepEqual(Object.keys(items).sort(), ['BOOK-1', 'BOOK-2', 'BOOK-3', 'BOOK-4']);
    assert.deepEqual([items['BOOK-2'].finished, items['BOOK-2'].column, items['BOOK-2'].state], [true, 'done', 'CLOSED']);
    assert.deepEqual([items['BOOK-4'].finished, items['BOOK-4'].column, items['BOOK-4'].state], [true, null, 'CLOSED']);
    assert.equal(items['BOOK-3'].finished, false);
  });
});

// ---------------------------------------------------------------------------------------------
// A workflow with no Failed status: the failed lane is In Progress plus the label factory-failed.
describe('Jira lanes as a label on a status', () => {
  let fake;
  let tracker;
  const auth = `Basic ${Buffer.from('me@example.com:jira-secret').toString('base64')}`;
  const FAILED = { label: 'factory-failed', status: 'In Progress' };
  const jiraConfig = () => baseConfig({ type: 'jira', deployment: 'cloud', url: fake.url, project: 'SHOP', auth: { user: '${TRACKER_TEST_JIRA_USER}', token: '${TRACKER_TEST_JIRA_TOKEN}' }, lanes: { failed: FAILED } });
  const issue = (key, status, cat, labels = []) => ({ key, id: key.replace(/\D/g, ''), fields: { summary: `Story ${key}`, description: null, issuetype: { name: 'Story' }, labels, status: { id: '9', name: status, statusCategory: { key: cat } }, parent: null, updated: '2026-11-01T00:00:00Z', issuelinks: [], assignee: null } });
  const transitionsSent = async (from) => (await fake.state()).requests.slice(from).filter((r) => r.method === 'POST' && r.path.endsWith('/transitions'));
  before(async () => {
    process.env.TRACKER_TEST_JIRA_USER = 'me@example.com';
    process.env.TRACKER_TEST_JIRA_TOKEN = 'jira-secret';
    fake = await startFakeTracker('jira-cloud', { auth });
    await fake.seed({ issues: { 'SHOP-2': issue('SHOP-2', 'Ready', 'new', ['story']), 'SHOP-3': issue('SHOP-3', 'Pending Review', 'indeterminate', ['factory-failed']) } });
    tracker = trackerFor(jiraConfig());
  });
  after(() => fake.close());

  it('laneOf: the labelled lane only with its label on its status; otherwise the unlabelled lane', () => {
    const config = { board: { columns: LANES }, tracker: { type: 'jira', lanes: { failed: FAILED } } };
    assert.equal(laneOf(config, 'In Progress'), 'inProgress', 'a caller without labels never reads failed');
    assert.equal(laneOf(config, 'In Progress', ['story']), 'inProgress');
    assert.equal(laneOf(config, 'in progress', ['factory-failed']), 'failed');
    assert.equal(laneOf(config, 'Pending Review', ['factory-failed']), 'review');
    assert.equal(laneOf(config, 'Failed'), null, 'the Failed status is no lane any more');
  });

  it('failed adds the label on In Progress and reads as failed', async () => {
    assert.equal(tracker.board.move('SHOP-2', 'failed'), true);
    const st = (await fake.state()).issues['SHOP-2'].fields;
    assert.equal(st.status.name, 'In Progress');
    assert.deepEqual(st.labels, ['story', 'factory-failed']);
    assert.equal(tracker.board.lane('SHOP-2'), 'failed');
    assert.equal(tracker.board.item({ id: 'SHOP-2' }).column, 'failed');
    assert.deepEqual(tracker.board.items({ lane: 'failed' }).map((i) => i.id), ['SHOP-2']);
    assert.deepEqual(tracker.board.items({ lane: 'inProgress' }).map((i) => i.id), []);
    assert.equal(tracker.board.move('SHOP-2', 'failed'), false, 'already failed: nothing to change');
  });

  it('a claim out of failed removes the label without a transition', async () => {
    const from = (await fake.state()).requests.length;
    assert.equal(tracker.board.move('SHOP-2', 'inProgress'), true);
    assert.equal(tracker.board.lane('SHOP-2'), 'inProgress');
    assert.deepEqual((await fake.state()).issues['SHOP-2'].fields.labels, ['story']);
    assert.deepEqual(await transitionsSent(from), [], 'no POST /transitions');
    assert.deepEqual(tracker.board.items({ lane: 'inProgress' }).map((i) => i.id), ['SHOP-2']);
    assert.equal(tracker.board.move('SHOP-2', 'inProgress'), false);
  });

  it('a stale label on another status reads as that status lane, and a move off it drops the label', async () => {
    assert.equal(tracker.board.lane('SHOP-3'), 'review');
    assert.equal(tracker.board.item({ id: 'SHOP-3' }).column, 'review');
    assert.equal(tracker.board.items().find((i) => i.id === 'SHOP-3').lane, 'review');
    assert.deepEqual(tracker.board.items({ lane: 'failed' }).map((i) => i.id), []);
    assert.equal(tracker.board.move('SHOP-3', 'done'), true);
    const st = (await fake.state()).issues['SHOP-3'].fields;
    assert.deepEqual([st.status.name, st.labels], ['Done', []]);
  });

  it('a move onto the labelled lane\'s own status removes the stale label before the transition', async () => {
    await fake.seed({ issues: { 'SHOP-4': issue('SHOP-4', 'Ready', 'new', ['factory-failed']) } });
    const from = (await fake.state()).requests.length;
    assert.equal(tracker.board.move('SHOP-4', 'inProgress'), true);
    const writes = (await fake.state()).requests.slice(from).filter((r) => r.method !== 'GET').map((r) => (r.path.endsWith('/transitions') ? 'transition' : 'labels'));
    assert.deepEqual(writes, ['labels', 'transition']);
    const st = (await fake.state()).issues['SHOP-4'].fields;
    assert.deepEqual([st.status.name, st.labels], ['In Progress', []]);
  });

  it('setup reports the labelled lane by its status and label', () => {
    const logs = [];
    const plan = tracker.board.setup({ dryRun: true, log: (m) => logs.push(m) });
    assert.match(plan.done.join('\n'), /failed -> In Progress \+ label factory-failed/);
    assert.ok(!plan.manual.some((m) => /"Failed"/.test(m)), 'no Failed status is asked for');
  });

  it('a labelled lane on a tracker other than Jira fails at load', () => {
    for (const type of ['azure-boards', 'github', 'gitlab', 'linear']) {
      assert.throws(() => trackerFor(baseConfig({ type, url: 'https://x.example', project: 'Shop', lanes: { failed: FAILED } })), (e) => e instanceof TrackerError && e.code === 'config' && /tracker\.lanes\.failed/.test(e.message) && /Jira/.test(e.message), type);
    }
    assert.throws(() => trackerFor(baseConfig({ type: 'jira', url: 'https://x.atlassian.net', project: 'SHOP', lanes: { failed: { label: 'factory failed', status: 'In Progress' } } })), (e) => e.code === 'config' && /tracker\.lanes\.failed/.test(e.message));
    assert.throws(() => trackerFor(baseConfig({ type: 'jira', url: 'https://x.atlassian.net', project: 'SHOP', lanes: { failed: { label: 'factory-failed' } } })), (e) => e.code === 'config' && /tracker\.lanes\.failed/.test(e.message));
  });
});

// ---------------------------------------------------------------------------------------------
describe('Azure Boards (Azure DevOps Server base path)', () => {
  let fake;
  let tracker;
  const auth = `Basic ${Buffer.from(':ado-pat').toString('base64')}`;
  before(async () => {
    process.env.TRACKER_TEST_ADO_PAT = 'ado-pat';
    fake = await startFakeTracker('azure', { prefix: '/tfs/DefaultCollection', auth });
    tracker = trackerFor(baseConfig({ type: 'azure-boards', url: fake.url, project: 'Shop', auth: { token: '${TRACKER_TEST_ADO_PAT}' }, board: { team: 'Shop Team', board: 'Stories' }, fields: { severity: 'Custom.Severity', impact: 'Custom.Impact' } }));
  });
  after(() => fake.close());

  it('work items: create with parent, blockers, tags and metadata; get by AB id and factory key; update', async () => {
    assert.equal(tracker.reachable().ok, true);
    assert.equal(tracker.identity().login, 'jo@example.com');
    const epic = tracker.tickets.create({ type: 'epic', key: 'epic-checkout', title: 'Epic: Checkout', body: 'E\n', labels: ['epic'] });
    const blocker = tracker.tickets.create({ type: 'story', key: 'PROMO-2', title: 'PROMO-2: first', body: 'b\n', parent: epic.id });
    const rendered = tracker.format.render({ key: 'PROMO-3', type: 'story', title: 'PROMO-3: [FE] Coupons', slug: 'PROMO-3-coupons' }, TEMPLATE);
    const story = tracker.tickets.create({ type: 'story', key: 'PROMO-3', title: 'PROMO-3: [FE] Coupons', body: rendered.body, labels: ['story'], parent: epic.id, blockedBy: [blocker.id], fields: { severity: 'Medium' }, meta: rendered.meta });
    assert.equal(story.key, 'PROMO-3');
    const got = tracker.tickets.get(`AB-${story.id}`);
    assert.equal(got.id, story.id);
    assert.equal(got.body, TEMPLATE, 'the HTML description converts back to the template exactly');
    assert.equal(got.meta.slug, 'PROMO-3-coupons', 'the metadata block is read back');
    assert.deepEqual(got.blockedBy, [blocker.id]);
    assert.equal(tracker.tickets.get('PROMO-3').id, story.id);
    assert.equal(tracker.tickets.get('epic-checkout').id, epic.id);
    assert.equal(tracker.format.parse(got).edited, false);
    assert.deepEqual(tracker.tickets.children(epic.id).map((t) => t.id).sort(), [blocker.id, story.id].sort());
    assert.equal(tracker.tickets.parent(story.id).id, epic.id);
    tracker.tickets.update(story.id, { labels: { add: ['needs-human'] }, title: 'PROMO-3: [FE] Coupon entry', fields: { impact: 'High' } });
    const after1 = tracker.tickets.get(story.id);
    assert.deepEqual(after1.labels, ['story', 'factory-key-PROMO-3', 'needs-human']);
    assert.equal(after1.meta.key, 'PROMO-3', 'a title edit keeps the metadata');
    assert.deepEqual(tracker.board.fields.get(story.id), { severity: 'Medium', impact: 'High' });
    const st = await fake.state();
    const create = st.requests.find((r) => r.method === 'POST' && r.path.includes('/workitems/$User%20Story'));
    assert.equal(create.contentType, 'application/json-patch+json');
    assert.ok(st.requests.every((r) => r.path.startsWith('/tfs/DefaultCollection/')));
    assert.ok(st.requests.every((r) => /api-version=7\.1/.test(r.search)));
    // The history: the descriptions of earlier revisions.
    assert.ok(tracker.tickets.history(story.id).includes(TEMPLATE));
    assert.equal(tracker.tickets.setParent(story.id, blocker.id), true);
    assert.equal(tracker.tickets.parent(story.id).id, blocker.id);
  });

  it('what a person formatted in a ticket the factory made is not rewritten', async () => {
    const meta = { key: 'K-1', sourceHash: 'x' };
    const survives = (html) => tracker.format.survives({ raw: { fields: { 'System.Description': `${html}${metaBlock(meta)}` } } });
    assert.equal(survives(mdToHtml(TEMPLATE)), true);
    assert.equal(survives(`${mdToHtml(TEMPLATE)}<p><u>Only</u> for <span style="color:red">staff</span></p>`), false);
  });

  it('the metadata block survives a person editing the description', () => {
    const html = `<p>Edited by a person</p>${metaBlock({ key: 'K-1', sourceHash: 'x' })}<p>after</p>`;
    const { meta, html: rest } = splitDescription(html);
    assert.equal(meta.key, 'K-1');
    assert.equal(rest, '<p>Edited by a person</p><p>after</p>');
  });

  it('lists in batches of 200 and pages comments by continuation token', async () => {
    const items = {};
    for (let id = 1000; id < 1205; id++) items[id] = { id, rev: 1, fields: { 'System.Title': `bulk ${id}`, 'System.WorkItemType': 'Task', 'System.State': 'Ready', 'System.Tags': 'bulk' }, relations: [] };
    await fake.seed({ items });
    const bulk = tracker.tickets.list({ label: 'bulk' });
    assert.equal(bulk.length, 205);
    assert.equal(bulk[0].type, 'spike');
    const st = await fake.state();
    assert.equal(st.requests.filter((r) => r.path.endsWith('/workitemsbatch')).at(-1).body.ids.length, 5, 'the second batch');
    for (let i = 0; i < 3; i++) tracker.tickets.comment(1000, `c${i}`);
    tracker.tickets.comment(1000, 'evidence 1\n\n<!-- pipeline-epic-evidence:{"a":1} -->', { marker: 'pipeline-epic-evidence' });
    tracker.tickets.comment(1000, 'evidence 2\n\n<!-- pipeline-epic-evidence:{"a":2} -->', { marker: 'pipeline-epic-evidence' });
    const comments = tracker.tickets.comments(1000);
    assert.equal(comments.length, 4);
    assert.equal(comments[3].body, 'evidence 2\n\n<!-- pipeline-epic-evidence:{"a":2} -->');
    tracker.tickets.deleteComment(1000, comments[1].id);
    assert.deepEqual(tracker.tickets.comments(1000).map((c) => c.id), [comments[0], comments[2], comments[3]].map((c) => c.id));
  });

  it('attachments, links, lanes, items, setup; 429 retry and a bad token', async () => {
    const a = tracker.tickets.attach(1000, { name: 'Main.html', data: Buffer.from('<html>') });
    const list = tracker.tickets.attachments(1000);
    assert.equal(list[0].name, 'Main.html');
    assert.equal(tracker.tickets.download(list[0]).toString(), '<html>');
    assert.ok(a.sha256);
    const said = tracker.tickets.comments(1000).length;
    tracker.tickets.link(1000, { url: 'https://gitlab.example.com/g/p/-/merge_requests/4', title: 'MR 4' });
    assert.equal(tracker.tickets.comments(1000).length, said, 'the ready comment names the pull request');
    assert.equal(tracker.board.lane(1000), 'ready');
    tracker.board.move(1000, 'testing');
    assert.equal(tracker.board.lane(1000), 'testing');
    assert.equal(tracker.board.items({ lane: 'testing' }).length, 1);
    const s = tracker.board.setup({ dryRun: true });
    assert.ok(s.manual.some((m) => /state "Failed"/.test(m)));
    assert.ok(s.manual.some((m) => /field "Complexity"/.test(m)));
    assert.ok(s.manual.some((m) => /map the states .* to columns/.test(m)));
    await fake.fail({ path: '/_apis/connectionData', status: 503, times: 1, retryAfter: 0 });
    assert.equal(tracker.identity().id, 'u-1');
    process.env.TRACKER_TEST_ADO_BAD = 'nope';
    const bad = trackerFor(baseConfig({ type: 'azure-boards', url: fake.url, project: 'Shop', auth: { token: '${TRACKER_TEST_ADO_BAD}' } }));
    assert.throws(() => bad.tickets.get(1000), (e) => e.code === 'auth');
    assert.throws(() => trackerFor(baseConfig({ type: 'azure-boards', url: fake.url, project: 'Shop', auth: { token: '${TRACKER_TEST_ADO_UNSET}' } })).tickets.get(1), /TRACKER_TEST_ADO_UNSET/);
  });
});

// ---------------------------------------------------------------------------------------------
describe('GitHub tracker (in-memory gh)', () => {
  it('wraps issues, sub-issues, comments and the body format with the same gh calls', () => {
    const hub = fakeGitHub('acme/shop');
    const config = { root: os.tmpdir(), stateDir: '.factory/state', tickets: { repo: 'acme/shop' }, board: { repo: 'acme/shop', columns: LANES, epicLabel: 'epic', storyLabel: 'story' } };
    const tracker = githubTracker(config, { gh: hub.gh });
    const epic = tracker.tickets.create({ title: 'Epic: Checkout', body: 'epic', labels: ['epic'] });
    const { body, meta } = tracker.format.render({ key: 'PROMO-3', type: 'story', title: 'PROMO-3: x', slug: 's', parent: 'epic-checkout' }, TEMPLATE);
    const story = tracker.tickets.create({ title: 'PROMO-3: x', body, labels: ['story'], parent: epic.id });
    assert.equal(story.id, 2);
    assert.deepEqual(tracker.tickets.children(epic.id).map((t) => t.id), [2]);
    const viewed = tracker.tickets.view(2);
    assert.equal(viewed.key, 'PROMO-3');
    assert.equal(tracker.format.parse(viewed).content, TEMPLATE);
    assert.equal(meta.key, 'PROMO-3');
    assert.deepEqual(tracker.tickets.list().map((t) => t.id), [1, 2]);
    tracker.tickets.update(2, { labels: { add: ['needs-human'] } });
    assert.ok(hub.issues.get(2).labels.includes('needs-human'));
    assert.ok(hub.calls.some((c) => c[0] === 'issue' && c[1] === 'create' && c.includes('--body-file')));
    const deletes = [];
    githubTracker(config, { gh: (args) => (deletes.push(args), { status: 0, stdout: '', stderr: '' }) }).tickets.deleteComment(2, 77);
    assert.deepEqual(deletes, [['api', '-X', 'DELETE', 'repos/acme/shop/issues/comments/77']]);
  });
});

// A ticket the factory creates carries the fields the board's filter selects on and is checked against it.
describe('Jira created tickets', () => {
  let fake;
  const auth = `Basic ${Buffer.from('me@example.com:jira-secret').toString('base64')}`;
  const jiraConfig = (extra = {}) => baseConfig({ type: 'jira', deployment: 'cloud', url: fake.url, project: 'SHOP', auth: { user: '${TRACKER_TEST_JIRA_USER}', token: '${TRACKER_TEST_JIRA_TOKEN}' }, board: { id: 7 }, ...extra });
  const searches = async () => (await fake.state()).requests.filter((r) => r.path.endsWith('/search/jql'));
  before(async () => {
    process.env.TRACKER_TEST_JIRA_USER = 'me@example.com';
    process.env.TRACKER_TEST_JIRA_TOKEN = 'jira-secret';
    fake = await startFakeTracker('jira-cloud', { auth });
    await fake.seed({ filters: { 10: { field: 'customfield_10050', value: 'Payments' } } });
  });
  after(() => fake.close());

  const issueOf = async (key) => (await fake.state()).issues[key];
  const nextKey = async () => `SHOP-${Object.keys((await fake.state()).issues).length + 1}`;

  it('createFields are set on every created ticket', async () => {
    const t = trackerFor(jiraConfig({ createFields: { customfield_10050: { value: 'Payments' } } }));
    const created = t.tickets.create({ type: 'story', title: 'Made by the factory' });
    assert.deepEqual((await issueOf(created.id)).fields.customfield_10050, { value: 'Payments' });
    assert.equal(t.board.item({ id: created.id }).inScope, true);
    assert.equal(t.tickets.comment(created.id, 'follow-up write').created, true);
  });

  it('a created ticket the index shows late is accepted', async () => {
    const key = await nextKey();
    await fake.seed({ searchMisses: { [key]: 2 } });
    const sleeps = [];
    const t = trackerFor(jiraConfig({ createFields: { customfield_10050: { value: 'Payments' } } }), { sleep: (ms) => sleeps.push(ms) });
    const created = t.tickets.create({ type: 'story', title: 'Late in the index' });
    assert.equal(created.id, key);
    assert.deepEqual(sleeps, [2000, 2000]);
    const before = (await searches()).length;
    assert.equal(t.tickets.comment(key, 'right after create').created, true);
    assert.equal((await searches()).length, before, 'the confirmed scope is cached; a follow-up write searches nothing');
  });

  it('a ticket created outside the scope is closed and the create fails', async () => {
    const key = await nextKey();
    const sleeps = [];
    const t = trackerFor(jiraConfig(), { sleep: (ms) => sleeps.push(ms) });
    assert.throws(() => t.tickets.create({ type: 'story', title: 'Lands outside' }), (e) => e.code === 'scope' && /tracker\.createFields/.test(e.message));
    assert.equal(sleeps.length, 4, '5 attempts, a pause between');
    const st = await fake.state();
    assert.equal(st.issues[key].fields.status.name, 'Done');
    assert.match(JSON.stringify(st.comments[key]), /Created by the factory outside board 7, closed\. Set tracker\.createFields to the field the board's filter uses\./);
  });

  it('a failing scope check is treated as not in scope: the ticket is closed and the check error is in the message', async () => {
    const key = await nextKey();
    await fake.fail({ path: '/search/jql', status: 500, times: 5 });
    const t = trackerFor(jiraConfig({ retries: 0 }), { sleep: () => {} });
    assert.throws(() => t.tickets.create({ type: 'story', title: 'Check fails' }), (e) => e.code === 'scope' && /tracker\.createFields/.test(e.message) && /scope check failed: .*500/.test(e.message));
    const st = await fake.state();
    assert.equal(st.issues[key].fields.status.name, 'Done');
    assert.match(JSON.stringify(st.comments[key]), /Created by the factory outside board 7, closed/);
  });

  it('a blocker outside the scope gets no link and no write; the create goes through with a note', async () => {
    await fake.seed({ issues: { 'SHOP-90': { key: 'SHOP-90', id: '90', fields: { summary: 'Other team', description: null, issuetype: { name: 'Story' }, labels: [], status: { id: '2', name: 'Ready', statusCategory: { key: 'new' } }, parent: null, updated: '2026-11-01T00:00:00Z', issuelinks: [], assignee: null, customfield_10050: { value: 'Other' } } } } });
    const key = await nextKey();
    const t = trackerFor(jiraConfig({ createFields: { customfield_10050: { value: 'Payments' } } }), { sleep: () => {} });
    const links = (await fake.state()).links.length;
    const created = t.tickets.create({ type: 'story', title: 'Blocked by another team', blockedBy: ['SHOP-90'] });
    assert.equal(created.id, key);
    assert.equal((await fake.state()).links.length, links, 'no Blocks link');
    assert.deepEqual((await fake.state()).requests.filter((r) => r.method !== 'GET' && r.path.includes('/issue/SHOP-90')), []);
    assert.deepEqual(created.skippedBlockers, [{ id: 'SHOP-90', reason: 'not on board 7 (tracker.board.id / tracker.scope)' }]);
  });

  it('a scope error is thrown even when the close fails, and the comment still lands', async () => {
    const key = await nextKey();
    const t = trackerFor(jiraConfig({ lanes: { done: 'No Such Status' } }), { sleep: () => {} });
    assert.throws(() => t.tickets.create({ type: 'story', title: 'Cannot be closed' }), (e) => e.code === 'scope' && /tracker\.createFields/.test(e.message) && /and could not be closed: .*No Such Status/.test(e.message));
    const st = await fake.state();
    assert.notEqual(st.issues[key].fields.status.name, 'Done');
    assert.match(JSON.stringify(st.comments[key]), /Set tracker\.createFields to the field the board's filter uses/);
  });
});
