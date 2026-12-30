// Run by test-temp.test.mjs through run.mjs with a FACTORY_TEST_STALL_SECONDS above what one of these tests blocks for and
// below what they block for together.
import { test } from 'node:test';

const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
for (const n of [1, 2, 3, 4]) test(`blocks ${n}`, () => void block(2000));
