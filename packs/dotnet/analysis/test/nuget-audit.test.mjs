// nuget-audit's parser against the real output of its command (fixtures/captures.json says how each was made): a
// restore or list that failed, and a report whose vulnerability data could not be read, are never a clean audit.
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse, sample } from '../nuget-audit.mjs';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const read = (name) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');

test('nuget-audit: output without a JSON report is not a clean audit', () => {
  assert.throws(() => parse(read('restore-refused.txt')), /restore or the list command failed.*NU1301: Unable to load the service index/);
  assert.throws(() => parse(read('list-connection-refused.txt')), /restore or the list command failed.*Unable to load the service index/);
  assert.throws(() => parse(''), /restore or the list command failed/);
});

test('nuget-audit: a report that says the vulnerability data could not be read is not a clean audit', () => {
  assert.throws(() => parse(read('list-source-refused.json')), /vulnerability data could not be read: You are running the 'list package' operation with an 'HTTP' source/);
});

// Restore's warnings that the vulnerability data was not read (NuGet's documented NU1900 and NU1905, exit 0). The
// captures cannot show them (a cleared auditSources list silences NU1905), so they are added to a captured clean report.
test('nuget-audit: a clean report beside NU1900 or NU1905 is not a clean audit', () => {
  const clean = read('list-clean.json');
  const nu1900 = "/r/src/Lib/Lib.csproj : warning NU1900: Error occurred while getting package vulnerability data: Unable to load the service index for source https://127.0.0.1:9/v3/index.json. [/r/Proj.sln]\n";
  const nu1905 = "/r/src/Lib/Lib.csproj : warning NU1905: Audit source 'audit' did not provide any vulnerability data. [/r/Proj.sln]\n";
  assert.throws(() => parse(nu1900 + clean), /vulnerability data could not be read: .*warning NU1900: Error occurred while getting package vulnerability data/);
  assert.throws(() => parse(nu1905 + clean), /vulnerability data could not be read: .*warning NU1905: Audit source 'audit' did not provide any vulnerability data/);
  assert.throws(() => parse(`${clean}\n${nu1905}`), /NU1905/, 'after the report too');
  assert.deepEqual(parse(`/r/src/Lib/Lib.csproj : warning NU1903: Package 'X' 1.0.0 has a known high severity vulnerability [/r/Proj.sln]\n${clean}`), [], 'a restore warning about a vulnerable package is not a failure');
});

test('nuget-audit: the captured report with a vulnerable package is one finding, a clean one none', () => {
  assert.deepEqual(parse(read('list-vulnerable.json')).map((f) => [f.rule, f.level, f.file, f.key]), [['GHSA-5crp-9r3c-p9vr', 'error', '/r/src/Lib/Lib.csproj', 'nuget:Newtonsoft.Json:GHSA-5crp-9r3c-p9vr']]);
  assert.deepEqual(parse(read('list-clean.json')), []);
});

// A known limit, pinned: with no source that has vulnerability data, the report says nothing about it and exits 0.
test('nuget-audit: a report from sources with no vulnerability data reads as a clean audit', () => {
  assert.deepEqual(parse(read('list-no-vulnerability-data.json')), []);
});

test('nuget-audit: the sample still parses to one finding', () => {
  assert.equal(parse(sample.text).length, sample.count);
  assert.equal(parse(sample.text).length, 1);
});
