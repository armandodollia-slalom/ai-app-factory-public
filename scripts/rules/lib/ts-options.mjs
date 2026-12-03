// The TypeScript compiler's options for the checkout, from its tsconfig.json (its `paths`, `baseUrl` and the rest), with
// JavaScript allowed: what the surface check's module resolver and its receiver typing (receivers.mjs) read the code
// with. `ts` is the compiler from the pack's rule tooling, never the checkout's. Each npm workspace package the lockfile
// links (npm-lock.mjs) resolves to its folder in the checkout, node_modules or not (council round 14, SOL-62 and
// R14-CC-1: the gate's export has no node_modules), unless tsconfig maps the name itself.
import path from 'node:path';
import { lockedPackages } from './npm-lock.mjs';

const cache = new Map();
export function tsCompilerOptions(ts, root) {
  if (cache.has(root)) return cache.get(root);
  const file = ts.findConfigFile(root, ts.sys.fileExists, 'tsconfig.json');
  const read = file ? ts.readConfigFile(file, ts.sys.readFile) : { config: {} };
  if (read.error) throw new Error(`${path.relative(root, file)} cannot be read: ${ts.flattenDiagnosticMessageText(read.error.messageText, ' ')}`);
  const options = { allowJs: true, moduleResolution: ts.ModuleResolutionKind.Bundler ?? ts.ModuleResolutionKind.NodeJs, ...ts.parseJsonConfigFileContent(read.config, ts.sys, file ? path.dirname(file) : root).options };
  const linked = [...lockedPackages(root).links].flatMap(([name, dir]) => [[name, [dir]], [`${name}/*`, [`${dir}/*`]]]);
  if (linked.length) options.paths = { ...Object.fromEntries(linked), ...options.paths };
  if (linked.length && !options.pathsBasePath && !options.baseUrl) options.pathsBasePath = root;
  cache.set(root, options);
  return options;
}
