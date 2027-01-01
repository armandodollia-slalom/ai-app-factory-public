// The pipeline explorer page (docs/pipeline-explorer.html) in a browser: the default view and the zoom, the to-do chips,
// the sidebar's settings, a setting change redrawing both views, the 390 px layout, the keyboard, text contrast in light
// and dark mode, and a phase added to the data with no page change (AC 8). Skipped when Playwright's chromium is missing.
// EXPLORER_SHOTS=<dir> also saves the review screenshots and the contrast and geometry measurements there.
/* global document, getComputedStyle, location, SVGSVGElement -- used inside page.evaluate callbacks, which run in the browser */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { PATHS, inline } from '../build-explorer.mjs';
import * as F from '../lib/flow-eval.mjs';
import { loadChromium } from '../../implement/lib/mockups.mjs';
import { withDesignPhase } from './ac8-flow.mjs';

const flow = JSON.parse(fs.readFileSync(PATHS.data, 'utf8'));
const URL_ = pathToFileURL(PATHS.html).href;
const SHOTS = process.env.EXPLORER_SHOTS;
const WIDE = { width: 1440, height: 1000 };
const NARROW = { width: 390, height: 844 };
const preset = (id) => flow.presets.find((p) => p.id === id).values;
const evOf = (values) => F.evaluate(flow, values);
const settingsShown = (nodeId, values) => {
  const e = evOf(values);
  return flow.nodes.find((n) => n.id === nodeId).settings
    .map((id) => flow.settings.find((s) => s.id === id))
    .filter((s) => !s.onlyWhen || F.test(s.onlyWhen, { values: e.values, facts: e.facts }))
    .map((s) => s.id);
};

let browser = null;
let skip = false;
before(async () => {
  try {
    browser = await (await loadChromium()).launch();
  } catch (err) {
    skip = `Playwright chromium is not available: ${err.message}`;
  }
});
after(async () => browser?.close());

async function open(t, viewport = WIDE, url = URL_, colorScheme = 'light') {
  if (skip) return t.skip(skip);
  const page = await browser.newPage({ viewport, colorScheme });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('request', (r) => !r.url().startsWith('file:') && !r.url().startsWith('data:') && errors.push(`network: ${r.url()}`));
  await page.goto(url);
  t.after(async () => {
    assert.deepEqual(errors, [], 'no page error, console error or network load');
    await page.close();
  });
  return page;
}
const shot = async (page, name, target) => SHOTS && (target ? page.locator(target) : page).screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: !target });
const zoomed = (page) => page.locator('#vzoom').isVisible();
const widths = [360, 390, 600, 768, 900, 1024, 1280, 1440];
const sideSettings = (page) => page.locator('#side-list [data-setting]').evaluateAll((els) => els.map((e) => e.dataset.setting));
const fitsWidth = (page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test('default view: every phase with its stop count, the to-do list in order, the first preset loaded', async (t) => {
  const page = await open(t);
  if (!page) return;
  const e = evOf(preset(flow.presets[0].id));
  let sum = 0;
  for (const p of F.phaseView(flow, e)) {
    const btn = page.locator(`[data-key="phase:${p.id}"]`);
    await assert.doesNotReject(btn.waitFor(), p.id);
    const badge = (await btn.locator('.badge').count()) ? Number(await btn.locator('.badge').textContent()) : 0;
    assert.equal(badge, p.stops.length, `${p.id}: badge`);
    assert.match(await btn.getAttribute('aria-label'), new RegExp(`${p.stops.length} stops?\\b`), `${p.id}: the button says the badge's count`);
    sum += badge;
  }
  assert.equal(Number(await page.locator('.failed').getAttribute('data-failed')), sum, 'the badges add up to the stops that land in Failed');
  // Worth knowing counts the same stops by what each leaves you to do.
  const totals = page.locator('#stop-totals');
  assert.equal(Number(await totals.getAttribute('data-total')), sum, 'Worth knowing totals the same stops');
  for (const g of F.stopsByAction(flow, e).filter((x) => x.stops.length)) assert.match(await totals.textContent(), new RegExp(`${g.stops.length} ${flow.stopActions.find((a) => a.id === g.id).count}`), g.id);
  assert.equal(await page.locator('.map .drain').count(), await page.locator('.map .badge').count(), 'a drain under every badge, none without');
  const items = F.todoFor(flow, e).flatMap((m) => m.items).length;
  assert.equal(await page.locator('#vdefault .todo-list > li').count(), items, 'one numbered item per to-do');
  assert.equal(await page.locator('#preset').inputValue(), flow.presets[0].id);
  assert.ok(await fitsWidth(page));
  await shot(page, 'default-1440');
});

test('a phase zooms in, a step fills the sidebar with exactly its settings, only the settings list scrolls, All phases goes back', async (t) => {
  const page = await open(t);
  if (!page) return;
  await page.click('[data-key="phase:verify"]');
  assert.ok(await zoomed(page));
  assert.equal(await page.locator('#zoom-title').textContent(), 'Verify');
  await page.click('#graph [data-node="prCheck"]');
  assert.equal(await page.locator('#graph [data-node="prCheck"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#side-title').textContent(), 'PR check');
  assert.deepEqual(await sideSettings(page), settingsShown('prCheck', preset(flow.presets[0].id)));
  const panel = flow.nodes.find((x) => x.id === 'prCheck').panel;
  const sits = page.locator('#side [data-sits="prCheck"]');
  const counted = F.resolve(flow, preset(flow.presets[0].id)).values['prCheck.councilMembers'] ?? 1;
  assert.match(await sits.textContent(), new RegExp(counted <= 1 ? panel.one : panel.many), 'who sits for the configured seats');
  if (counted > 1) assert.match(await sits.textContent(), new RegExp(panel.added), 'and the critics added beside the counted members');
  if (SHOTS) {
    // the whole settings list for the review, unscrolled
    await page.evaluate(() => { document.getElementById('side').style.height = 'auto'; });
    await shot(page, 'sidebar-prcheck', 'aside#side');
    await page.evaluate(() => { document.getElementById('side').style.height = ''; });
  }
  const scrollers = await page.evaluate(() => [...document.querySelectorAll('body *')].filter((el) => {
    const s = getComputedStyle(el);
    return /auto|scroll/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 1;
  }).map((el) => el.id || el.className));
  assert.deepEqual(scrollers.filter((s) => s !== 'side-list'), [], 'nothing but #side-list scrolls');
  await page.click('#graph [data-node="fv"]');
  await shot(page, 'zoom-verify-fv-1440');
  await page.click('[data-key="all-phases"]');
  assert.ok(await page.locator('#vdefault').isVisible());
  assert.equal(await zoomed(page), false);
});

test('a to-do chip zooms to its phase with its step selected', async (t) => {
  const page = await open(t);
  if (!page) return;
  const item = F.todoFor(flow, evOf(preset(flow.presets[0].id))).flatMap((m) => m.items).find((i) => i.node);
  await page.click(`[data-key="todo:${item.node}"]`);
  assert.ok(await zoomed(page));
  assert.equal(await page.locator('#zoom-title').textContent(), flow.phases.find((p) => p.id === item.phases[0]).label);
  assert.equal(await page.locator(`#graph [data-node="${item.node}"]`).getAttribute('aria-pressed'), 'true');
});

test('a setting changed in the sidebar or in All settings redraws both views and the drawer', async (t) => {
  const page = await open(t);
  if (!page) return;
  await page.click('[data-key="phase:verify"]');
  await page.click('#graph [data-node="prCheck"]');
  const sits = () => page.locator('[data-sits]').textContent();
  const before = await sits();
  await page.click('[data-key="ctl:side-prCheck.councilMembers:inc"]');
  assert.notEqual(await sits(), before, 'the seat count follows the members');
  assert.equal(await page.locator('#side-title').textContent(), 'PR check', 'the selection survives the redraw');
  await page.click('#open-all');
  assert.equal(await page.locator('#all-prCheck\\.councilMembers').inputValue(), '4', 'the drawer shows the same value');
  const lead = await page.locator('#needs-lead').textContent();
  await page.click('#all-pr');
  await page.click('#close-all');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'open-all', 'closing All settings returns focus');
  await page.click('[data-key="all-phases"]');
  assert.notEqual(await page.locator('#needs-lead').textContent(), lead, 'the default view follows the change');
  assert.match(await page.evaluate(() => location.hash), /pr/);
});

test('390 px: no horizontal scroll in the default view or the zoom', async (t) => {
  const page = await open(t, NARROW);
  if (!page) return;
  assert.ok(await fitsWidth(page), 'default view');
  await shot(page, 'default-390');
  await page.click('[data-key="phase:verify"]');
  await page.click('#graph [data-node="fv"]');
  assert.ok(await fitsWidth(page), 'zoom');
  await shot(page, 'zoom-verify-fv-390');
});

test('keyboard: a phase, a step and back, with a visible focus ring', async (t) => {
  const page = await open(t);
  if (!page) return;
  const focused = () => page.evaluate(() => {
    const a = document.activeElement;
    return { key: a.dataset.node ?? a.dataset.key ?? a.id, outline: getComputedStyle(a).outlineStyle };
  });
  let f = null;
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press('Tab');
    f = await focused();
    if (f.key?.startsWith('phase:') && f.key !== 'phase:story') break;
  }
  assert.match(f.key, /^phase:/, 'a phase is reachable by Tab');
  assert.notEqual(f.outline, 'none', 'the focus is visible');
  const phase = f.key.slice('phase:'.length);
  await page.keyboard.press('Enter');
  assert.ok(await zoomed(page));
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press('Tab');
    f = await focused();
    if (flow.nodes.some((n) => n.id === f.key && n.phase === phase)) break;
  }
  assert.ok(flow.nodes.some((n) => n.id === f.key), 'a step is reachable by Tab');
  const step = f.key;
  await page.keyboard.press('Enter');
  assert.equal(await page.locator(`#graph [data-node="${step}"]`).getAttribute('aria-pressed'), 'true');
  await page.locator('#side-list').focus();
  await page.keyboard.press('Escape');
  assert.equal((await focused()).key, step, 'Escape from the sidebar returns to the step');
  await page.keyboard.press('Escape');
  assert.equal(await zoomed(page), false, 'Escape again goes back to all phases');
});

// The text colour against the background actually behind it (alpha and color-mix composited up the tree), per element, and
// whether it is white text on a green (success) background.
function measure() {
  const parse = (c) => {
    const m = /(?:rgba?|color)\((?:srgb\s+)?([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?/.exec(c);
    if (!m) return null;
    const unit = c.startsWith('color(') ? 255 : 1;
    const alpha = m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : Number(m[4]);
    return [Number(m[1]) * unit, Number(m[2]) * unit, Number(m[3]) * unit, alpha];
  };
  const over = (top, under) => top.slice(0, 3).map((v, i) => v * top[3] + under[i] * (1 - top[3])).concat(1);
  const background = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor);
      if (c && c[3] > 0) layers.push(c);
      if (c && c[3] === 1) break;
    }
    return layers.reverse().reduce((acc, l) => over(l, acc), [255, 255, 255, 1]);
  };
  const lum = (c) => {
    const [r, g, b] = c.slice(0, 3).map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  const out = [];
  for (const el of document.querySelectorAll('body *')) {
    if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    if (!r.width || !r.height || s.visibility === 'hidden' || el.closest('[hidden], dialog:not([open]), .dis, :disabled, [aria-hidden="true"] svg')) continue;
    const bg = background(el);
    const fg = over(parse(s.color), bg);
    const large = parseFloat(s.fontSize) >= 24 || (parseFloat(s.fontSize) >= 18.66 && Number(s.fontWeight) >= 700);
    const value = ratio(fg, bg);
    out.push({ text: el.textContent.trim().slice(0, 40), cls: String(el.className), ratio: Math.round(value * 100) / 100, need: large ? 3 : 4.5, white: fg.slice(0, 3).every((v) => v > 250), green: bg[1] > bg[0] + 40 && bg[1] > bg[2] });
  }
  return out;
}

test('text contrast is at least 4.5:1 (3:1 for large text) in light and dark mode, in both views', async (t) => {
  if (skip) return t.skip(skip);
  const report = {};
  for (const scheme of ['light', 'dark']) {
    const page = await open(t, WIDE, URL_, scheme);
    report[`${scheme}-default`] = await page.evaluate(measure);
    await page.click('[data-key="phase:verify"]');
    await page.click('#graph [data-node="prCheck"]');
    report[`${scheme}-zoom`] = await page.evaluate(measure);
    await page.click('#open-all');
    report[`${scheme}-drawer`] = await page.evaluate(measure);
  }
  const fails = Object.entries(report).flatMap(([view, rows]) => rows.filter((r) => r.ratio < r.need).map((r) => `${view}: "${r.text}" (${r.cls}) ${r.ratio}`));
  if (SHOTS) {
    const summary = Object.fromEntries(Object.entries(report).map(([view, rows]) => [view, { elements: rows.length, lowest: rows.reduce((a, r) => (r.ratio < a.ratio ? r : a)), failing: rows.filter((r) => r.ratio < r.need) }]));
    fs.writeFileSync(path.join(SHOTS, 'contrast.json'), `${JSON.stringify(summary, null, 2)}\n`);
  }
  assert.deepEqual(fails, []);
  assert.deepEqual(Object.values(report).flat().filter((r) => r.white && r.green), [], 'no white text on a success colour');
});

test('geometry: controls keep a 24 px target, do not overlap and keep their text inside, at every width from 360 to 1440 px', async (t) => {
  if (skip) return t.skip(skip);
  const report = {};
  for (const width of widths) {
    const viewport = { width, height: 900 };
    const page = await open(t, viewport);
    for (const view of ['default', 'zoom']) {
      if (view === 'zoom') {
        await page.click('[data-key="phase:verify"]');
        await page.click('#graph [data-node="prCheck"]');
      }
      report[`${viewport.width}-${view}`] = await page.evaluate(() => {
        const boxes = [...document.querySelectorAll('button, select, input, summary')]
          // a button inside a sentence is exempt from the size rule (the WCAG inline exception)
          .filter((el) => el.offsetParent && !el.closest('dialog:not([open]), details:not([open]) > :not(summary)') && !el.classList.contains('link'))
          .map((el) => ({ el, r: el.getBoundingClientRect(), name: el.dataset.key ?? el.dataset.node ?? el.id ?? el.textContent.trim().slice(0, 30) }));
        const small = boxes.filter((b) => b.r.height < 24 || b.r.width < 24).map((b) => `${b.name} ${Math.round(b.r.width)}x${Math.round(b.r.height)}`);
        const overlaps = [];
        for (let i = 0; i < boxes.length; i++) {
          for (let j = i + 1; j < boxes.length; j++) {
            const [a, b] = [boxes[i], boxes[j]];
            if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
            const x = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
            const y = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
            if (x > 1 && y > 1) overlaps.push(`${a.name} / ${b.name}`);
          }
        }
        // A wrapped rounded chip must keep its text inside its straight edges: the corner radius at most half a line.
        const sliced = [...document.querySelectorAll('.pill, .xchip, .chip, .sbox')].filter((el) => el.offsetParent).filter((el) => {
          const s = getComputedStyle(el);
          return el.getBoundingClientRect().height > 2 * parseFloat(s.lineHeight || '16') && parseFloat(s.borderTopLeftRadius) > parseFloat(s.lineHeight || '16');
        }).map((el) => el.dataset.key);
        const de = document.documentElement;
        return { controls: boxes.length, small, overlaps, sliced, scrollWidth: de.scrollWidth, clientWidth: de.clientWidth };
      });
    }
  }
  if (SHOTS) fs.writeFileSync(path.join(SHOTS, 'geometry.json'), `${JSON.stringify(report, null, 2)}\n`);
  for (const [view, r] of Object.entries(report)) {
    assert.deepEqual(r.small, [], `${view}: targets under 24 px`);
    assert.deepEqual(r.overlaps, [], `${view}: overlapping controls`);
    assert.deepEqual(r.sliced, [], `${view}: rounded chips that cut their text`);
    assert.ok(r.scrollWidth <= r.clientWidth, `${view}: horizontal scroll`);
  }
});

test('the to-do of the presets the review asks for', async (t) => {
  if (skip) return t.skip(skip);
  for (const id of ['feature-epic-story', 'rules-on']) {
    const page = await open(t);
    await page.selectOption('#preset', id);
    const items = F.todoFor(flow, evOf(preset(id))).flatMap((m) => m.items).length;
    assert.equal(await page.locator('#vdefault .todo-list > li').count(), items, id);
    await shot(page, `needs-${id}`, 'section.ins');
  }
});

test('the to-do follows the outcome picked on the walk: approvals at the gate ask for a review, and a reset brings the preset back', async (t) => {
  const page = await open(t, WIDE, `${URL_}#${F.encodeHash(flow, preset('full'), { gate: 'approvals' }).slice(1)}`);
  if (!page) return;
  const todoText = await page.locator('#vdefault .todo-list').textContent();
  assert.match(todoText, new RegExp(flow.todo.find((i) => i.node === 'approval').title));
  assert.doesNotMatch(await page.locator('section.ins').textContent(), /merges on its own/i);
  assert.equal(await page.locator('[data-custom]').getAttribute('data-custom'), '1', 'the picked outcome shows on the default view');
  await shot(page, 'gate-approvals-1440');
  await page.click('[data-key="clear-walk-default"]');
  assert.equal(await page.locator('[data-custom]').count(), 0);
  assert.match(await page.locator('section.ins').textContent(), /merges on its own/i);
});

test('rules on: the owner review of the rules is on the to-do once the walk takes it, and the rings and the count agree', async (t) => {
  if (skip) return t.skip(skip);
  for (const choice of [{ questionRound: 'review' }, { plan: 'rules' }]) {
    const name = Object.keys(choice)[0];
    const e = F.evaluate(flow, preset('rules-on'), choice);
    const page = await open(t, WIDE, `${URL_}#${F.encodeHash(flow, preset('rules-on'), choice).slice(1)}`);
    const { tasks } = F.needsFor(flow, e);
    assert.equal(await page.locator('[data-key="todo:storyWriting"]').count(), 1, `${name}: on the to-do`);
    assert.equal(await page.locator('[data-info="storyWriting"]').count(), 0, `${name}: not under May come`);
    const rings = await page.locator('.map .phase.person').evaluateAll((els) => els.map((x) => x.dataset.phase).sort());
    assert.deepEqual(rings, [...new Set(tasks.flatMap((i) => i.phases))].sort(), `${name}: a ring where a task is, nowhere else`);
    assert.match(await page.locator('#needs-lead').textContent(), new RegExp(`needs you ${tasks.length} times`), `${name}: the count is the to-do's`);
    await shot(page, `rules-${name}-default-1440`);
    await page.click('[data-key="todo:storyWriting"]');
    assert.equal(await page.locator('#side-title').textContent(), flow.nodes.find((n) => n.id === 'storyWriting').label);
    const strip = await page.locator('.strip .phase.person').evaluateAll((els) => els.map((x) => x.dataset.phase).sort());
    assert.deepEqual(strip, rings, `${name}: the zoomed strip rings the same phases`);
    await shot(page, `rules-${name}-zoom-1440`);
  }
});

test('search to All settings and Escape: focus returns to the search box', async (t) => {
  const page = await open(t);
  if (!page) return;
  const s = flow.settings.find((x) => x.id === 'prCheck.councilMembers');
  await page.fill('#search', s.label);
  await page.locator('#search-list li', { hasText: 'Setting' }).first().waitFor();
  await page.keyboard.press('ArrowDown');
  const hits = await page.locator('#search-list li').allTextContents();
  const at = hits.findIndex((h) => h.startsWith(s.label) && h.includes('Setting'));
  await page.locator('#search-list li').nth(at).click();
  assert.ok(await page.locator('#drawer').evaluate((d) => d.open), 'the drawer opens on the setting');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#drawer').evaluate((d) => d.open), false, 'Escape closes it');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'search', 'focus goes back to the search box');
});

test('who sits: both councils at unit feature verification, each following its members setting', async (t) => {
  const page = await open(t, WIDE, `${URL_}#${F.encodeHash(flow, { ...preset('bug-epic'), 'testPlan.councilMembers': 3, 'testAutomation.councilMembers': 2 }, {}, { phase: 'verify', node: 'journeys' }).slice(1)}`);
  if (!page) return;
  const fixed = flow.fixedSeats.length;
  const roster = (sits) => page.locator(`#side [data-sits="journeys"] [data-roster="${sits}"]`);
  assert.match(await roster('members.testPlan').textContent(), new RegExp(`3 counted members .* = ${3 + fixed}`));
  assert.match(await roster('members.testAutomation').textContent(), new RegExp(`2 counted members .* = ${2 + fixed}`));
  await shot(page, 'sidebar-unit-fv-3-2', 'aside#side');
  await page.click('[data-key="ctl:side-testPlan.councilMembers:dec"]');
  assert.match(await roster('members.testPlan').textContent(), new RegExp(`2 counted members .* = ${2 + fixed}`), 'the roster follows the setting');
  await shot(page, 'sidebar-unit-fv-2-2', 'aside#side');
  await page.goto(`${URL_}#${F.encodeHash(flow, { ...preset('feature'), 'prCheck.councilMembers': 4 }, {}, { phase: 'verify', node: 'prCheck' }).slice(1)}`);
  const pr = flow.nodes.find((n) => n.id === 'prCheck').panel;
  assert.match(await page.locator('#side [data-sits="prCheck"]').textContent(), new RegExp(`4 counted members.*${pr.many}\\. ${pr.added}`));
  await shot(page, 'sidebar-prcheck-4', 'aside#side');
});

test('a PR on the default delivery path opens on hold and is released when green', async (t) => {
  const e = evOf(preset('ui-bug'));
  const ready = flow.nodes.find((n) => n.id === 'ready');
  const page = await open(t, WIDE, `${URL_}#${F.encodeHash(flow, preset('ui-bug'), {}, { phase: ready.phase }).slice(1)}`);
  if (!page) return;
  const rows = await page.locator('#graph .row').evaluateAll((els) => els.map((x) => x.dataset.row));
  assert.ok(rows.indexOf('ready') > rows.indexOf('checks') && rows.indexOf('checks') >= 0, `held, then released: ${rows.join(' ')}`);
  assert.ok((await page.locator('#graph').textContent()).includes(e.edges.find((x) => x.from === 'open' && x.live && x.label.includes('held')).label), 'the open says it holds the PR');
  await shot(page, 'ui-bug-hold-release-1440');
});

test('"the route in full" lists what the settings allow apart from what the path shown achieves', async (t) => {
  const page = await open(t);
  if (!page) return;
  const cases = [
    ['ci-red-0-rounds', { pr: true, ciMaxFixRounds: 0 }, { branchCi: 'red' }],
    ['ci-red-fixround', { pr: true }, { branchCi: 'red' }],
    ['checks-failed-fixhold', { pr: true }, { checks: 'failed' }],
    ['draft-first-azure', { pr: true, ciProvider: 'azure-pipelines' }, {}],
    ['ui-bug-release-unconfirmed', preset('ui-bug'), { ready: 'unconfirmed' }],
    ['ui-bug', preset('ui-bug'), {}],
    ['branchci-none', { pr: true }, { branchCi: 'none' }],
    ['default', preset(flow.presets[0].id), {}],
  ];
  const list = (attr) => page.locator(`#route [${attr}]`).evaluateAll((els, a) => els.map((x) => [x.getAttribute(a), x.textContent.replace(/^.*: /, '')]), attr);
  for (const [name, values, choices] of cases) {
    await page.goto(`${URL_}#${F.encodeHash(flow, values, choices).slice(1)}`);
    await page.reload();
    await page.click('[data-key="route"]');
    const route = F.routeFacts(flow, F.evaluate(flow, values, choices));
    const yesNo = (v) => (v === true ? 'yes' : v === false ? 'no' : String(v));
    assert.deepEqual(await list('data-fact'), route.allows.map((f) => [f.id, yesNo(f.value)]), `${name}: what the settings allow`);
    assert.deepEqual(await list('data-result'), route.achieves.map((f) => [f.id, yesNo(f.value)]), `${name}: what the path achieves`);
    assert.doesNotMatch(await page.locator('#route').textContent(), /on this path/, `${name}: no setup fact is rewritten by the path`);
    await shot(page, `route-${name}`, '#route');
  }
  // The two paths that end before their result: CI red with no fixing round proves nothing, an unconfirmed release
  // releases nothing.
  await page.goto(`${URL_}#${F.encodeHash(flow, { pr: true, ciMaxFixRounds: 0 }, { branchCi: 'red' }).slice(1)}`);
  await page.reload();
  assert.match(await page.locator('#route [data-result="provenOnBranch"]').textContent(), /: no$/);
  await page.goto(`${URL_}#${F.encodeHash(flow, preset('ui-bug'), { ready: 'unconfirmed' }).slice(1)}`);
  await page.reload();
  assert.match(await page.locator('#route [data-result="released"]').textContent(), /: no$/);
  assert.match(await page.locator('#route [data-result="openedHeld"]').textContent(), /: yes$/);
  // CI red, then a green fixing round: the PR opens on the head CI proved again. A PR never held lists no release.
  await page.goto(`${URL_}#${F.encodeHash(flow, { pr: true }, { branchCi: 'red' }).slice(1)}`);
  await page.reload();
  assert.match(await page.locator('#route [data-result="provenOnBranch"]').textContent(), /: yes$/);
  await page.goto(`${URL_}#${F.encodeHash(flow, { pr: true, ciWaitEnabled: false }).slice(1)}`);
  await page.reload();
  assert.equal(await page.locator('#route [data-result="released"]').count(), 0);
  // A check fails after the open: the fixing-round hold is released when green.
  await page.goto(`${URL_}#${F.encodeHash(flow, { pr: true }, { checks: 'failed' }).slice(1)}`);
  await page.reload();
  assert.match(await page.locator('#route [data-result="released"]').textContent(), /: yes$/);
});

test('the Start phase zoomed: the strip and the sidebar', async (t) => {
  const page = await open(t, WIDE, `${URL_}#${F.encodeHash(flow, preset(flow.presets[0].id), {}, { phase: 'start' }).slice(1)}`);
  if (!page) return;
  assert.equal(await page.locator('#zoom-title').textContent(), flow.phases.find((p) => p.id === 'start').label);
  const v = F.phaseView(flow, evOf(preset(flow.presets[0].id))).find((p) => p.id === 'start');
  assert.deepEqual([v.steps.length, v.stops.length], [6, 0], 'the default example: six steps, and the skipped ticket\'s exit is no stop');
  const counts = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
  assert.match(await page.locator('[data-key="strip:start"]').getAttribute('aria-label'), new RegExp(`: ${counts(v.steps.length, 'step')}, ${counts(v.stops.length, 'stop')}\\b`), 'the strip counts phaseView\'s steps and stops');
  assert.match(await page.locator('#side').textContent(), new RegExp(`${counts(v.steps.length, 'step')} and ${counts(v.stops.length, 'stop')} in this run`), 'the sidebar gives the same counts');
  await shot(page, 'zoom-start-1440');
});

test('a return loop shows the phase\'s steps again with the hop out and back, and the loop arcs are drawn', async (t) => {
  const page = await open(t, WIDE, `${URL_}#${F.encodeHash(flow, preset('full'), { prCheck: 'production' }, { phase: 'verify' }).slice(1)}`);
  if (!page) return;
  const e = F.evaluate(flow, preset('full'), { prCheck: 'production' });
  const walked = e.walk.steps.filter((s) => !s.skipped);
  const phaseOf = (id) => flow.nodes.find((n) => n.id === id);
  const verify = walked.map((s, i) => ({ s, no: i + 1 })).filter(({ s }) => phaseOf(s.node).phase === 'verify' && phaseOf(s.node).kind !== 'exit');
  assert.ok(new Set(verify.map(({ s }) => s.node)).size < verify.length, 'the walk visits Verify twice');
  assert.deepEqual(await page.locator('#graph .row').evaluateAll((rows) => rows.map((r) => Number(r.dataset.at))), verify.map((v) => v.no), 'one row per visit, in walk order');
  const leave = page.locator('#graph .leave');
  assert.equal(await leave.count(), 1, 'one hop out and back');
  const out = verify.find((v, i) => verify[i + 1] && verify[i + 1].no !== v.no + 1);
  assert.equal(out.s.node, 'prCheck');
  assert.equal(await leave.getAttribute('data-leave'), String(out.no), 'the hop is on the visit that leaves');
  const text = await leave.textContent();
  assert.ok(text.startsWith(e.edges[out.s.edge].label), `the return label sits on the hop out of the first visit: ${text}`);
  assert.match(text, new RegExp(`back here at step ${verify[verify.indexOf(out) + 1].no}$`));
  assert.match(await page.locator('#graph .row:last-child .conn').textContent(), new RegExp(e.edges[verify.at(-1).s.edge].label.replace(/[()]/g, '.')), 'the last visit carries its own edge to the next phase');
  await shot(page, 'zoom-verify-production-return-1440');
  // every loop arc is an SVG path with a real box
  for (const pid of flow.phases.map((p) => p.id)) {
    await page.goto(`${URL_}#${F.encodeHash(flow, preset('full'), {}, { phase: pid }).slice(1)}`);
    await page.waitForTimeout(50);
    const arcs = await page.evaluate(() => {
      const svg = document.getElementById('arcs');
      const loops = JSON.parse(document.getElementById('graph')?.dataset.loops ?? '[]');
      return { svg: svg instanceof SVGSVGElement, loops: loops.length, boxes: [...(svg?.querySelectorAll('path:not(marker path)') ?? [])].map((p) => p.getBoundingClientRect()).map((r) => [Math.round(r.width), Math.round(r.height)]) };
    });
    assert.ok(arcs.svg, `${pid}: the arcs are an SVG element`);
    assert.equal(arcs.boxes.length, arcs.loops, `${pid}: an arc per loop`);
    assert.ok(arcs.boxes.every(([w, h]) => w > 0 && h > 0), `${pid}: every arc has a box: ${JSON.stringify(arcs.boxes)}`);
  }
});

test('1440 x 900: the phase map starts above the fold', async (t) => {
  const page = await open(t, { width: 1440, height: 900 });
  if (!page) return;
  const top = await page.locator('nav.map').evaluate((el) => el.getBoundingClientRect().top);
  assert.ok(top < 900 - 120, `the map starts at ${Math.round(top)} px`);
  await shot(page, 'default-1440x900-fold');
  for (const width of [1024, 768]) {
    await page.setViewportSize({ width, height: 900 });
    await shot(page, `default-${width}`);
    await page.click('[data-key="phase:verify"]');
    await page.click('#graph [data-node="prCheck"]');
    await shot(page, `zoom-verify-${width}`);
    await page.click('[data-key="all-phases"]');
  }
});

test('every control has its own key and every value renders, in every preset and phase', async (t) => {
  const page = await open(t);
  if (!page) return;
  const dupes = [];
  for (const p of flow.presets) {
    for (const ph of [null, ...flow.phases.map((x) => x.id)]) {
      await page.goto(`${URL_}#${F.encodeHash(flow, p.values, {}, { phase: ph ?? '' }).slice(1)}`);
      await page.waitForTimeout(20);
      const keys = await page.locator('[data-key]').evaluateAll((els) => els.map((e) => e.dataset.key));
      assert.doesNotMatch(await page.locator('body').innerText(), /\[object |undefined|NaN/, `${p.id}/${ph ?? 'default'}: no unrendered value`);
      const seen = new Set();
      for (const k of keys) {
        if (seen.has(k)) dupes.push(`${p.id}/${ph ?? 'default'}: ${k}`);
        seen.add(k);
      }
    }
  }
  assert.deepEqual(dupes, []);
});

test('focus is painted on a stepper, a segment, a selected stop and the settings list', async (t) => {
  const page = await open(t);
  if (!page) return;
  await page.click('[data-key="phase:verify"]');
  await page.click('#graph [data-node="prCheck"]');
  // The ring must fit inside every ancestor that clips (overflow other than visible), and the focused pixels must differ.
  const painted = async (selector) => {
    const loc = page.locator(selector).first();
    await loc.scrollIntoViewIfNeeded();
    await page.evaluate(() => document.activeElement?.blur());
    // The box plus 8 px around it, where an outside ring paints.
    const b = await loc.boundingBox();
    const clip = { x: Math.max(0, b.x - 8), y: Math.max(0, b.y - 8), width: b.width + 16, height: b.height + 16 };
    const rest = await page.screenshot({ clip });
    await loc.focus();
    const clipped = await loc.evaluate((el) => {
      const s = getComputedStyle(el);
      const w = Math.max(0, parseFloat(s.outlineWidth) + parseFloat(s.outlineOffset));
      const r = el.getBoundingClientRect();
      const ring = { left: r.left - w, right: r.right + w, top: r.top - w, bottom: r.bottom + w };
      for (let a = el.parentElement; a; a = a.parentElement) {
        const cs = getComputedStyle(a);
        if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
        const b = a.getBoundingClientRect();
        if (ring.left < b.left - 0.5 || ring.right > b.right + 0.5 || ring.top < b.top - 0.5 || ring.bottom > b.bottom + 0.5) return a.className || a.id;
      }
      return null;
    });
    const focused = await page.screenshot({ clip });
    return { clipped, changed: !rest.equals(focused) };
  };
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  const report = {};
  for (const [name, sel] of [['stepper', '[data-key="ctl:side-prCheck.councilMembers:dec"]'], ['stepper input', '[data-key="ctl:side-prCheck.councilMembers"]'], ['settings list', '#side-list']]) {
    report[name] = await painted(sel);
  }
  if (SHOTS) {
    await page.locator('[data-key="ctl:side-prCheck.councilMembers:dec"]').focus();
    await shot(page, 'focus-stepper', '#side');
  }
  await page.click('#graph .pill');
  // back to keyboard modality after the click, as a keyboard user selects a stop
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  report['selected stop'] = await painted('#graph .pill[aria-pressed="true"]');
  if (SHOTS) {
    await page.locator('#graph .pill[aria-pressed="true"]').first().focus();
    await shot(page, 'focus-selected-stop', '#graph');
  }
  // the gate's triage confidence is a segmented control
  await page.click('[data-key="all-phases"]');
  await page.click('[data-key="phase:gate"]');
  await page.click('#graph [data-node="gate"]');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  report.segment = await painted('#side-list .seg button[aria-pressed="false"]');
  report['pressed segment'] = await painted('#side-list .seg button[aria-pressed="true"]');
  if (SHOTS) {
    await page.locator('#side-list .seg button[aria-pressed="false"]').first().focus();
    await shot(page, 'focus-segment', '#side');
    await page.locator('#side-list .seg button[aria-pressed="true"]').first().focus();
    await shot(page, 'focus-pressed-segment', '#side');
    fs.writeFileSync(path.join(SHOTS, 'focus.json'), `${JSON.stringify(report, null, 2)}\n`);
  }
  for (const [name, r] of Object.entries(report)) {
    assert.equal(r.clipped, null, `${name}: the ring is clipped by ${r.clipped}`);
    assert.ok(r.changed, `${name}: focus changes the pixels`);
  }
});

test('the route in full: the setup, every step with its lane and outcome id, and a step\'s edges, the inactive ones too', async (t) => {
  const page = await open(t);
  if (!page) return;
  const e = evOf(preset(flow.presets[0].id));
  await page.click('[data-key="route"]');
  assert.equal(await page.locator('#route-steps > li').count(), e.walk.steps.length, 'every step, skipped ones too');
  assert.equal(await page.locator('#route-steps > li.skipped').count(), e.walk.steps.filter((s) => s.skipped).length);
  const decided = e.walk.steps.find((s) => s.decision && !s.skipped);
  assert.match(await page.locator(`#route-steps > li[data-step="${decided.node}"]`).first().textContent(), new RegExp(`outcome ${decided.outcome}`));
  await shot(page, 'route-details-1440', '#route');
  await page.click('[data-key="phase:verify"]');
  await page.click('#graph [data-node="prCheck"]');
  await page.click('[data-key="more:prCheck"] summary');
  const all = flow.edges.filter((x) => x.from === 'prCheck' || x.to === 'prCheck').length;
  assert.equal(await page.locator('#side-list [data-edge]').count(), all, 'every edge in and out');
  assert.ok(await page.locator('#side-list [data-edge].muted').count() > 0, 'the ones this run does not take are listed too');
  const settingsFirst = await page.locator('#side-list > *').evaluateAll((els) => els.map((x) => (x.dataset.setting ? 'setting' : x.classList.contains('dec') ? 'decision' : 'more')));
  assert.deepEqual(settingsFirst, [...settingsFirst].sort((a, b) => ['setting', 'decision', 'more'].indexOf(a) - ['setting', 'decision', 'more'].indexOf(b)), 'settings come before the decision and the details');
  await page.evaluate(() => { document.getElementById('side').style.height = 'auto'; });
  await shot(page, 'sidebar-prcheck-details', 'aside#side');
});

test('a phase and a step added to the data show with no change to the page (AC 8)', async (t) => {
  if (skip) return t.skip(skip);
  const { copy } = withDesignPhase(flow);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'explorer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'pipeline-explorer.html');
  fs.writeFileSync(file, inline(fs.readFileSync(PATHS.html, 'utf8'), { data: JSON.stringify(copy), evaluator: fs.readFileSync(PATHS.evaluator, 'utf8') }));
  const page = await open(t, WIDE, `${pathToFileURL(file).href}#entry=single&ticket=feature`);
  const lane = page.locator('section.lane', { has: page.locator('[data-key="phase:design"]') });
  assert.equal(await lane.getAttribute('aria-label'), 'In Progress lane');
  await page.click('[data-key="phase:design"]');
  assert.equal(await page.locator('#zoom-title').textContent(), 'Design');
  await page.click('#graph [data-node="sketch"]');
  assert.deepEqual(await sideSettings(page), ['council.members']);
});
