// The trace bundle (G9): one ticket's records, attached to the ticket so a teammate's retro can learn from a run on
// another machine without a shared sink.
//
// A bundle is gzipped JSON lines, `factory-trace-<KEY>-run<n>[-part<k>].jsonl.gz`. Its first line is the manifest
// (`kind`, `version`, `key`, `run`, `part`, `parts`, `members`, `factoryVersion`, `at`, `records`, `dropped`, `sha256`),
// every other line `{ stream, record }`, the record as the sink ships it (sink.mjs envelope, so its `_id` is the
// sink's) but for a ticket's wider audience (everyone who can browse the tracker project): without the envelope's
// `_host`, with the home folder written `~`, and without raw tool output (`errors`, `stderrTail`, `stdoutTail`, each
// replaced by `<field>Dropped: true`; the sink keeps them). Every line passes the secret gate before the gzip, because
// no write guard can see inside compressed bytes: a record the gate still refuses is dropped and counted in `dropped`,
// like one that alone is over `maxBytes` and one whose stream is not a stream file name. The manifest holds only those
// fields, never the environment. `sha256` is the hash of the part's other lines, each ended
// by `\n`, so a changed line is refused; it is not a signature (the reader trusts a bundle by who uploaded it).
// `attachTraceBundle` puts a ticket's bundle on its ticket as the next run, at the Code Review handoff (board.mjs).
// `pullTicketBundles` reads them back (`factory sink pull --tickets`, the retro) into a cache of their own, from the
// accounts in `metrics.ticketBundles.authors` and the reader's own only: anyone who can browse the ticket can attach a
// file to it. This module imports nothing from scripts/factory/.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { appendText, gate, SecretGateError } from './redact.mjs';
import { trackerFor } from '../../board/lib/trackers/index.mjs';
import { engineVersion, setting } from './settings.mjs';
import { bundleCacheFile, bundlesStateFile, envelope, shippedStreams, sinkSettings } from './sink.mjs';
import { readMetricsLocal } from './state.mjs';
import { log, readJson, readJsonl, writeJson } from './util.mjs';

export const BUNDLE_NAME = /^factory-trace-([A-Z][A-Z0-9]*-\d+)-run(\d+)(?:-part(\d+))?\.jsonl\.gz$/;
const KEY = /^[A-Z][A-Z0-9]*-\d+$/;
const KIND = 'factory-trace';
const VERSION = 1;
// A bundle may inflate to at most this many times `maxBytes`: a gzip bomb stops there.
const INFLATE_FACTOR = 20;
const DAY_MS = 86_400_000;
// A stream name a reader can use as a file name in its cache folder.
const STREAM_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl$/;
const GATE = 'trace bundle';
// Raw tool output (precheck-failures `errors`, util.mjs stepRecord's tails): page text, names and paths stay local.
const RAW_OUTPUT = new Set(['errors', 'stderrTail', 'stdoutTail']);

// A bundle the reader refuses: a puller rejects that attachment on it (any other error is not about the bundle).
export class BundleError extends Error {
  constructor(message) {
    super(message);
    this.code = 'trace-bundle';
  }
}

export const bundleSettings = (config) => ({
  enabled: setting(config, 'metrics.ticketBundles.enabled'),
  maxBytes: setting(config, 'metrics.ticketBundles.maxBytes'),
  authors: setting(config, 'metrics.ticketBundles.authors'),
});

// Every local record of every shipped stream that `keep` accepts, as the sink would ship it, each once per stream.
function localRecords(config, keep) {
  const settings = sinkSettings(config);
  const seen = new Set();
  const out = [];
  for (const stream of shippedStreams(config)) {
    for (const raw of readMetricsLocal(config, stream)) {
      if (!raw || typeof raw !== 'object' || !keep(raw)) continue;
      const { _host, ...record } = envelope(settings, stream, JSON.stringify(raw));
      const id = `${stream}\n${record._id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ stream, record });
    }
  }
  return out;
}
export const ticketRecords = (config, key) => localRecords(config, (r) => r.story === key || r.ticket === key || (Array.isArray(r.stories) && r.stories.includes(key)));
// An epic's own records: those of the epic as a story, and the epic's decisions that belong to none of its stories.
export const epicRecords = (config, epic) => localRecords(config, (r) => r.story === epic || (r.epic === epic && !r.story));

const firstLine = (error) => String(error?.message ?? error).split('\n')[0];
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCount = (v, min) => Number.isInteger(v) && v >= min;

// The home folder as `~` in every string and object key, at a path boundary (`/Users/me/x` -> `~/x`, `in /Users/me.`
// -> `in ~.`, never `/Users/meg` or `/Users/me.old`).
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const homes = (home) => [...new Set([home, home.replace(/\\/g, '/')])].filter((h) => h.length > 1);
// null when there is no home folder to hide (unset, or the root).
const homePattern = (home = os.homedir()) => (homes(home).length ? new RegExp(`(?:${homes(home).map(escapeRe).join('|')})(?=[\\\\/]|$|\\.(?![\\w-])|[^\\w.-])`, 'g') : null);
// The record as a ticket attachment carries it: strings and keys with `~` for the home folder, raw tool output left out.
function shareable(value, home) {
  if (typeof value === 'string') return home ? value.replace(home, '~') : value;
  if (Array.isArray(value)) return value.map((v) => shareable(v, home));
  if (!isObject(value)) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (RAW_OUTPUT.has(k)) out[`${k}Dropped`] = true;
    else out[shareable(k, home)] = shareable(v, home);
  }
  return out;
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const bodyOf = (lines) => lines.map((l) => `${l}\n`).join('');
const nameOf = (key, run, part) => `factory-trace-${key}-run${run}${part ? `-part${part}` : ''}.jsonl.gz`;
// The most a gzip of `n` bytes can be: stored blocks (5 bytes per 64 KiB) and the gzip header and trailer.
const gzipBound = (n) => n + (n >> 10) + 64;

export function buildBundles({ key, run, members = [], factoryVersion, records, maxBytes, now = new Date() }) {
  if (!KEY.test(key ?? '')) throw new Error(`a trace bundle needs a ticket key like ABC-1, not ${JSON.stringify(key)}`);
  if (!isCount(run, 1)) throw new Error(`a trace bundle's run is a whole number from 1, not ${JSON.stringify(run)}`);
  if (!isCount(maxBytes, 1)) throw new Error(`a trace bundle needs maxBytes, a whole number of bytes, not ${JSON.stringify(maxBytes)}`);
  let dropped = 0;
  const lines = [];
  const home = homePattern();
  const badStreams = new Set();
  for (const { stream, record } of records) {
    if (typeof stream !== 'string' || !STREAM_NAME.test(stream)) {
      if (!badStreams.has(stream)) log(`trace bundle ${key}: records of the stream ${JSON.stringify(stream)} left out (not a stream file name)`);
      badStreams.add(stream);
      dropped += 1;
      continue;
    }
    try {
      lines.push(JSON.stringify(gate({ stream, record: shareable(record, home) }, GATE)));
    } catch (error) {
      if (!(error instanceof SecretGateError)) throw error;
      dropped += 1;
    }
  }
  const fixed = gate({ members, factoryVersion }, `${GATE} manifest`);
  const at = new Date(now).toISOString();
  const manifest = (fields) => JSON.stringify({ kind: KIND, version: VERSION, key, run, part: fields.part, parts: fields.parts, members: fixed.members, factoryVersion: fixed.factoryVersion, at, records: fields.records, dropped: fields.dropped, sha256: fields.sha256 });
  // Parts are measured with the widest manifest they can get, so the real one never makes a part outgrow the limit.
  const widest = manifest({ part: Number.MAX_SAFE_INTEGER, parts: Number.MAX_SAFE_INTEGER, records: Number.MAX_SAFE_INTEGER, dropped: Number.MAX_SAFE_INTEGER, sha256: '0'.repeat(64) });
  const gzipped = (part) => zlib.gzipSync(`${widest}\n${bodyOf(part)}`).length;

  // Greedy: a line joins the current part while the part's gzip stays within the limit. A gzip is measured only when
  // the bound on what was added since the last measure could pass it.
  const parts = [];
  let current = [];
  let measured = gzipped(current);
  let added = 0;
  for (const line of lines) {
    const size = Buffer.byteLength(line) + 1;
    if (measured + gzipBound(added + size) <= maxBytes) {
      current.push(line);
      added += size;
      continue;
    }
    const alone = gzipped([line]);
    if (alone > maxBytes) {
      dropped += 1;
      continue;
    }
    const withLine = gzipped([...current, line]);
    if (withLine > maxBytes) {
      if (current.length) parts.push(current);
      [current, measured] = [[], alone];
    } else measured = withLine;
    current.push(line);
    added = 0;
  }
  if (current.length || !parts.length) parts.push(current);

  return parts.map((part, i) => {
    const body = bodyOf(part);
    const data = zlib.gzipSync(`${manifest({ part: i + 1, parts: parts.length, records: part.length, dropped, sha256: sha256(body) })}\n${body}`);
    if (data.length > maxBytes) throw new Error(`trace bundle part ${i + 1} of ${key} is ${data.length} bytes, over metrics.ticketBundles.maxBytes (${maxBytes})`);
    return { name: nameOf(key, run, parts.length > 1 ? i + 1 : null), data, records: part.length, dropped };
  });
}

function parseLine(line, n) {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new BundleError(`line ${n} of the bundle is not JSON`);
  }
  if (!isObject(parsed) || !isObject(parsed.record)) throw new BundleError(`line ${n} of the bundle is not { stream, record }`);
  if (typeof parsed.stream !== 'string' || !STREAM_NAME.test(parsed.stream)) throw new BundleError(`line ${n} of the bundle names the stream ${JSON.stringify(parsed.stream)}, not a stream file name`);
  return { stream: parsed.stream, record: parsed.record };
}

// One bundle file (a whole bundle or one part of it) read back and checked: its size, its inflated size, the manifest's
// kind, version and key, the hash and the record count. Throws a BundleError on any of them.
export function readBundle(buffer, { key, maxBytes }) {
  if (!isCount(maxBytes, 1)) throw new Error(`readBundle needs maxBytes, a whole number of bytes, not ${JSON.stringify(maxBytes)}`);
  if (buffer.length > maxBytes) throw new BundleError(`the bundle is ${buffer.length} bytes, larger than ${maxBytes}`);
  const cap = INFLATE_FACTOR * maxBytes;
  let text;
  try {
    text = zlib.gunzipSync(buffer, { maxOutputLength: cap }).toString('utf8');
  } catch (error) {
    if (error.code === 'ERR_BUFFER_TOO_LARGE') throw new BundleError(`the bundle inflates past ${cap} bytes`);
    throw new BundleError(`the bundle is not a readable gzip (${error.message})`);
  }
  const end = text.indexOf('\n');
  let manifest;
  try {
    manifest = JSON.parse(end < 0 ? text : text.slice(0, end));
  } catch {
    throw new BundleError('the bundle has no manifest line');
  }
  if (!isObject(manifest) || manifest.kind !== KIND) throw new BundleError(`the bundle's kind is ${JSON.stringify(manifest?.kind)}, not ${KIND}`);
  if (manifest.version !== VERSION) throw new BundleError(`the bundle's version is ${JSON.stringify(manifest.version)}; this factory reads version ${VERSION}`);
  if (manifest.key !== key) throw new BundleError(`the bundle is for ${JSON.stringify(manifest.key)}, not ${key}`);
  if (!isCount(manifest.run, 1) || !isCount(manifest.parts, 1) || !isCount(manifest.part, 1) || manifest.part > manifest.parts) throw new BundleError('the bundle\'s run, part or parts is not a whole number from 1 (part at most parts)');
  const body = end < 0 ? '' : text.slice(end + 1);
  if (manifest.sha256 !== sha256(body)) throw new BundleError('the bundle\'s hash does not match its lines');
  if (body && !body.endsWith('\n')) throw new BundleError('the bundle\'s last line is not ended');
  const records = (body ? body.slice(0, -1).split('\n') : []).map((line, i) => parseLine(line, i + 2));
  if (manifest.records !== records.length) throw new BundleError(`the bundle's manifest counts ${JSON.stringify(manifest.records)} records, its lines ${records.length}`);
  return { manifest, records };
}

// The run number of the key's next bundle: the highest among its attachments' names, plus one (a run's parts count once).
export function nextRun(attachments, key) {
  let last = 0;
  for (const a of attachments ?? []) {
    const m = BUNDLE_NAME.exec(a?.name ?? '');
    if (m && m[1] === key) last = Math.max(last, Number(m[2]));
  }
  return last + 1;
}

// Attaches the ticket's bundle (with `epic`, the epic's own records) to the ticket as its next run. Like every board
// write it never throws and never changes a run's outcome: what goes wrong is logged. Returns the names attached, or
// why nothing was: `disabled` (silent), `unsupported` (the tracker keeps no files on a ticket), `no-records` or `failed`.
export function attachTraceBundle(config, key, { tracker = null, log: say = log, epic = false } = {}) {
  const skip = (skipped, why) => {
    say(`${key}: ${why}`);
    return { attached: null, skipped };
  };
  const attached = [];
  try {
    const { enabled, maxBytes } = bundleSettings(config);
    // Off (the default) is silent: a repository that never turned bundles on logs what it always did.
    if (!enabled) return { attached: null, skipped: 'disabled' };
    const tr = tracker ?? trackerFor(config);
    if (tr.capabilities?.attachments !== true) return skip('unsupported', `${tr.type} has no ticket attachments: trace bundles skipped`);
    const records = (epic ? epicRecords : ticketRecords)(config, key);
    if (!records.length) return skip('no-records', 'no local records: no trace bundle');
    const run = nextRun(tr.tickets.attachments(key), key);
    const parts = buildBundles({ key, run, members: config.workspace?.member ? [config.workspace.member] : [], factoryVersion: engineVersion(), records, maxBytes });
    for (const part of parts) {
      tr.tickets.attach(key, { name: part.name, data: part.data });
      attached.push(part.name);
    }
    const count = parts.reduce((n, p) => n + p.records, 0);
    say(`${key}: trace bundle ${attached.join(', ')} attached (${count} records${parts[0].dropped ? `, ${parts[0].dropped} dropped` : ''})`);
    return { attached, skipped: null };
  } catch (error) {
    say(`${key}: trace bundle not attached: ${firstLine(error)}${attached.length ? `; already attached: ${attached.join(', ')}` : ''}`);
    return { attached: attached.length ? attached : null, skipped: 'failed' };
  }
}

// Why an attachment is not read: its uploader is not trusted, or its size is over the limit. null when it may be read.
function untrusted(attachment, trusted, maxBytes) {
  if (attachment.author == null || attachment.author === '') return 'the tracker names no uploader';
  if (!trusted.has(String(attachment.author))) return `uploaded by ${attachment.author}, who is not in metrics.ticketBundles.authors`;
  if (!Number.isFinite(attachment.size) || attachment.size > maxBytes) return `${attachment.size ?? 'an unknown number of'} bytes, over metrics.ticketBundles.maxBytes (${maxBytes})`;
  return null;
}

// The run and part an attachment's name gives must be the manifest's: a renamed bundle is refused.
function checkName(match, manifest) {
  const run = Number(match[2]);
  const [part, parts] = match[3] ? [Number(match[3]), manifest.parts] : [1, 1];
  if (manifest.run !== run || manifest.part !== part || manifest.parts !== parts || (match[3] && parts < 2)) throw new BundleError(`the name says run ${run} part ${part} of ${parts}, the manifest run ${manifest.run} part ${manifest.part} of ${manifest.parts}`);
}

// Appends a bundle's records to the bundle cache, each stream once by `_id`, stamped with who uploaded the bundle. Only
// the shipped streams are kept: a bundle cannot add to a local-only stream, and the streams left out are logged once
// each. Returns how many were new.
function cacheRecords(config, records, { author, label, say }, ids) {
  const allowed = new Set(shippedStreams(config));
  const left = new Set();
  const lines = new Map();
  for (const { stream, record } of records) {
    if (!allowed.has(stream)) {
      if (!left.has(stream)) say(`${label}: records of the stream ${JSON.stringify(stream)} left out (not a shipped stream)`);
      left.add(stream);
      continue;
    }
    const file = bundleCacheFile(config, stream);
    if (!ids.has(file)) ids.set(file, new Set(readJsonl(file).map((r) => r._id).filter(Boolean)));
    const seen = ids.get(file);
    if (record._id && seen.has(record._id)) continue;
    if (record._id) seen.add(record._id);
    lines.set(file, [...(lines.get(file) ?? []), JSON.stringify({ ...record, _bundleAuthor: author })]);
  }
  let added = 0;
  for (const [file, rows] of lines) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    appendText(file, rows.map((l) => `${l}\n`).join(''));
    added += rows.length;
  }
  return added;
}

// Reads the trace bundles on the tickets updated since `since` (the argument, else a day before the last pull, else
// `retro.windowDays` ago) into the bundle cache (sink.mjs bundleCacheFile), where the retro's merged read finds them.
// The day of overlap is because a tracker may read the time in the searching user's time zone (Jira's JQL does); the
// attachments already read or rejected cost no download. An attachment is remembered in bundles.json by id, or by url
// when the tracker gives no id. One is read only when its uploader is in `metrics.ticketBundles.authors` or is the
// reader's own account and its size is within `maxBytes` (checked again on every pull, so fixing `authors` lets it in),
// and then only when readBundle accepts it and its name's run and part are the manifest's (a refusal about the bytes is
// remembered: they do not change). An error that is not about the bundle (a failed download) is logged and left for the
// next pull, which then starts from the same time; so is a `since` later than the next pull would start from.
// Synchronous, like the trackers. Returns { tickets, bundles, records, rejected, failed, skipped }.
export function pullTicketBundles(config, { tracker = null, since = null, log: say = log } = {}) {
  const { enabled, maxBytes, authors } = bundleSettings(config);
  const result = { tickets: 0, bundles: 0, records: 0, rejected: 0, failed: false, skipped: null };
  if (!enabled) {
    say('trace bundles are off (metrics.ticketBundles.enabled): nothing pulled');
    return { ...result, skipped: 'disabled' };
  }
  const tr = tracker ?? trackerFor(config);
  if (tr.capabilities?.attachments !== true) {
    say(`${tr.type} has no ticket attachments: no trace bundles to pull`);
    return { ...result, skipped: 'unsupported' };
  }
  const stateFile = bundlesStateFile(config);
  const state = readJson(stateFile, {});
  const seen = state.seen ?? {};
  const rejected = state.rejected ?? {};
  const start = new Date().toISOString();
  const last = typeof state.lastPull === 'string' ? Date.parse(state.lastPull) : Number.NaN;
  const windowDays = setting(config, 'retro.windowDays');
  if (state.lastPull != null && Number.isNaN(last)) say(`trace bundles: the last pull time in ${stateFile} is ${JSON.stringify(state.lastPull)}, not an ISO date: pulling from retro.windowDays (${windowDays}) ago`);
  // Where a pull without `since` starts.
  const usual = () => (Number.isNaN(last) ? Date.now() - windowDays * DAY_MS : last - DAY_MS);
  const from = since ?? new Date(usual()).toISOString();
  if (Number.isNaN(Date.parse(from))) throw new Error(`the time to pull trace bundles from is ${JSON.stringify(from)}, not an ISO date`);
  // A pull that failed, or that started later than the usual pull would, leaves tickets unread: the cursor stays.
  const complete = () => !result.failed && Date.parse(from) <= usual();
  const trusted = new Set([...authors, tr.identity().id].filter((a) => a != null && a !== '').map(String));
  const ids = new Map();
  const save = () => writeJson(stateFile, { lastPull: complete() ? start : state.lastPull ?? null, seen, rejected });
  try {
    for (const ticket of tr.tickets.list({ state: 'all', updatedSince: from })) {
      result.tickets += 1;
      if (!ticket?.key) continue;
      let files;
      try {
        files = tr.tickets.attachments(ticket.id ?? ticket.key);
      } catch (error) {
        say(`${ticket.key}: trace bundles not read: ${firstLine(error)}`);
        result.failed = true;
        continue;
      }
      for (const attachment of files ?? []) {
        const match = BUNDLE_NAME.exec(attachment?.name ?? '');
        const id = attachment?.id ?? attachment?.url;
        if (!match || match[1] !== ticket.key || id == null || seen[id] || rejected[id]) continue;
        const reject = (reason, { remember }) => {
          say(`${ticket.key}: trace bundle ${attachment.name} rejected: ${reason}`);
          if (remember) rejected[id] = { ticket: ticket.key, name: attachment.name, reason, at: start };
          result.rejected += 1;
        };
        const why = untrusted(attachment, trusted, maxBytes);
        if (why) {
          reject(why, { remember: false });
          continue;
        }
        let read;
        try {
          read = readBundle(tr.tickets.download(attachment), { key: ticket.key, maxBytes });
          checkName(match, read.manifest);
        } catch (error) {
          if (error instanceof BundleError) reject(error.message, { remember: true });
          else {
            say(`${ticket.key}: trace bundle ${attachment.name} not read: ${firstLine(error)}`);
            result.failed = true;
          }
          continue;
        }
        result.records += cacheRecords(config, read.records, { author: String(attachment.author), label: `${ticket.key}: trace bundle ${attachment.name}`, say }, ids);
        result.bundles += 1;
        seen[id] = { ticket: ticket.key, name: attachment.name, at: start };
      }
    }
  } catch (error) {
    result.failed = true;
    throw error;
  } finally {
    save();
  }
  return result;
}
