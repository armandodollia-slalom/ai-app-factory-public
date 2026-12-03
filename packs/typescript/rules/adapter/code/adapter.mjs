#!/usr/bin/env node
// The typescript pack's side of the adapter contract (docs/ai-pipeline/proven-rules.md#the-adapter-contract): cases as
// JSON lines on stdin, exactly one result line per case on stdout, in order. A rule's adapter keeps this file as it is
// and adds ops.mjs, whose `run(ops, app)` runs one case's operations through the application's own entry points (`app`
// imports a module of the checkout, given as the first argument) and returns the case's answer. The pack's
// property-testing library, fast-check, drives the cases: each case is one example of the property, run once, in order
// (numRuns counts the examples, so nothing is generated here: the harness's shared generator made the cases).
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.argv[2];
// fast-check from the pack's rule tooling (the second argument), never the checkout's own node_modules.
const fc = createRequire(path.join(process.argv[3], 'package.json'))('fast-check');
const { run } = await import(pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'ops.mjs')).href);
const app = (rel) => import(pathToFileURL(path.join(root, rel)).href);
// Stdin as a stream: fs.readFileSync(0) on the socket the gate's spawn gives can wait for ever.
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const cases = input.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
const results = [];
await fc.assert(
  fc.asyncProperty(fc.constant(null), async (c) => {
    try {
      results.push({ id: c.id, out: await run(c.ops, app) });
    } catch (error) {
      results.push({ id: c.id, error: error.message });
    }
    return true;
  }),
  { examples: cases.map((c) => [c]), numRuns: cases.length },
);
process.stdout.write(results.map((r) => `${JSON.stringify(r)}\n`).join(''));
