// Test helper: puts a ticket into a fixture checkout's ticket cache (.factory/state/board/<KEY>/), the way
// `board fetch` would after reading its issue. Calling it again with new text is an updated issue.
import fs from 'node:fs';
import path from 'node:path';
import { writeTicket } from '../../../board/lib/source.mjs';
import { metaFor } from '../../../board/lib/ticket-format.mjs';
import { automationSha, stampIndex } from '../../../feature-verification/lib/plans.mjs';
import { blockersOf } from '../../../implement/lib/batch.mjs';
import { loadConfig } from '../../lib/config.mjs';
import { listStories } from '../../lib/stories.mjs';

export const CACHE = '.factory/state/board';

export function seedTicket(root, { key, text, slug = null, type = 'story', parent = null, number = null, updatedAt = '2026-01-01T00:00:00Z', mockups = {} }) {
  const config = { root, tickets: { dir: CACHE, repo: 'example/repo' } };
  const title = /^#\s+(.+)$/m.exec(text)?.[1] ?? key;
  const meta = metaFor({ key, type, title, slug: slug ?? key, source: null, parent, blockedBy: blockersOf(text, key) }, text);
  writeTicket(config, key, { content: text, meta, issue: number ? { number, url: `https://github.com/example/repo/issues/${number}`, updatedAt, state: 'OPEN', title, labels: [] } : null });
  for (const [name, content] of Object.entries(mockups)) {
    const file = path.join(root, CACHE, key, 'mockups', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return `${CACHE}/${key}/story.md`;
}

// A seeded ticket with one test case whose test is verified as it is. `testIs(body)` writes that test again.
export function seedVerifiedCase(root, { key, slug, text }) {
  seedTicket(root, { key, slug, text });
  const config = loadConfig(null, root);
  const story = listStories(config).find((x) => x.key === key);
  const id = `TC-${key}-01`;
  const write = (file, content) => (fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileSync(path.join(root, file), content));
  write(`${story.planDir}/${id}-open.md`, `---\nid: ${id}\ntype: happy\n---\n\n# ${id}: opens\n`);
  write(`${story.planDir}/_index.md`, `# Test plan: ${key}\n\n| ${id} |\n`);
  const testIs = (body) => write(`e2e/${key}.spec.ts`, `test('${id} opens', async () => {${body}});\n`);
  testIs('');
  stampIndex(config, story, { 'plan-sha': 'p', 'automation-plan-sha': 'p', 'automation-sha': automationSha(config, story), 'automation-score': 10, 'automation-bar': 9 });
  return { config, id, testIs };
}
