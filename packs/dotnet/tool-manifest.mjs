// The repository's .NET local tool manifests: where `dotnet tool restore` finds them (the root one is what .NET 10's
// `dotnet new tool-manifest` writes), and the version each names of a tool. The one reader of both the doctor (dotnet-ef)
// and the LSP prepare step (the pinned Roslyn under the rule gate).
import fs from 'node:fs';
import path from 'node:path';
import { readJson } from '../../scripts/pipeline/lib/util.mjs';

export const TOOL_MANIFESTS = ['.config/dotnet-tools.json', 'dotnet-tools.json'];

// Each manifest of `root` that names `tool`: [{ manifest, version }] (`unreadable` for a manifest that is not JSON).
export function toolVersions(root, tool) {
  return TOOL_MANIFESTS.filter((m) => fs.existsSync(path.join(root, m))).flatMap((manifest) => {
    const data = readJson(path.join(root, manifest), undefined);
    if (data === undefined) return [{ manifest, version: 'unreadable' }];
    const version = data?.tools?.[tool]?.version;
    return version ? [{ manifest, version }] : [];
  });
}
