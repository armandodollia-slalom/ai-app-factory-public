// Parser for `dotnet list <solution> package --vulnerable --include-transitive --format json`: one finding per project,
// package and advisory, identified by the advisory and the package (not its version or framework), so the same
// advisory at the merge-base is the same finding. Severity High and Critical are `error`, the rest `warning`.
// This report is separate from restore's NU1901-NU1904 warnings: NoWarn does not hide it.
//
// A run that did not produce a full report throws, so it is a failed run, never a clean audit. The shapes are the
// commands' real output (test/fixtures/captures.json): a restore or a list that could not reach a source prints
// `error NU1301: Unable to load the service index ...` lines and no JSON, and a list whose source NuGet refused writes
// its report with a `problems` entry of level `error` and no package data. Both exit 1, which the run's check also
// catches, and the parser says why. Restore's NU1900 (the vulnerability data could not be fetched) and NU1905 (an audit
// source provides none) come with exit 0, so the parser fails on them (a NoWarn of either hides them). Package sources
// without vulnerability data and no audit source give a report like a clean one (a known limit: an <auditSources>
// entry for https://data.nuget.org/v3/index.json fixes it).
const SHOWN = 300;
const NO_DATA = /\bNU190[05]\b/;
const firstError = (lines) => (lines.find((l) => /\berror\b/i.test(l)) ?? lines.find((l) => l.trim()) ?? '').trim().slice(0, SHOWN);

export function parse(text) {
  const t = String(text ?? '');
  const lines = t.split('\n');
  const noData = lines.filter((l) => NO_DATA.test(l));
  if (noData.length) throw new Error(`the vulnerability data could not be read: ${noData.map((l) => l.trim().slice(0, SHOWN)).join('; ')}`);
  const i = t.search(/^\{/m);
  if (i < 0) {
    const why = firstError(lines);
    throw new Error(`no JSON report: the restore or the list command failed${why ? ` (${why})` : ''}`);
  }
  const doc = JSON.parse(t.slice(i));
  if (!Array.isArray(doc.projects)) throw new Error('not `dotnet list package --format json` output (no "projects")');
  const unread = (doc.problems ?? []).filter((p) => p?.level === 'error');
  if (unread.length) throw new Error(`the vulnerability data could not be read: ${unread.map((p) => String(p.text ?? '').slice(0, SHOWN)).join('; ')}`);
  const out = [];
  const seen = new Set();
  for (const p of doc.projects) {
    for (const fw of p.frameworks ?? []) {
      for (const pkg of [...(fw.topLevelPackages ?? []), ...(fw.transitivePackages ?? [])]) {
        for (const v of pkg.vulnerabilities ?? []) {
          const advisory = String(v.advisoryurl ?? v.advisoryUrl ?? '').replace(/\/$/, '');
          const id = advisory.split('/').pop() || 'advisory';
          const key = `nuget:${pkg.id}:${id}`;
          const where = `${p.path}|${key}`;
          if (seen.has(where)) continue;
          seen.add(where);
          out.push({ rule: id, level: /^(high|critical)$/i.test(v.severity ?? '') ? 'error' : 'warning', file: p.path ?? null, line: null, message: `${pkg.id} ${pkg.resolvedVersion ?? ''} (${fw.framework}) has a ${v.severity ?? 'known'} vulnerability: ${advisory}`, snippet: null, key });
        }
      }
    }
  }
  return out;
}

export const sample = {
  text: JSON.stringify({ version: 1, parameters: '--vulnerable --include-transitive', projects: [{ path: '/r/src/Api/Api.csproj', frameworks: [{ framework: 'net10.0', topLevelPackages: [{ id: 'Some.Package', requestedVersion: '1.0.0', resolvedVersion: '1.0.0', vulnerabilities: [{ severity: 'High', advisoryurl: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc' }] }], transitivePackages: [] }] }] }),
  count: 1,
};
