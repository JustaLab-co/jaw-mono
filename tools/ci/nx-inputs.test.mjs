// CI restores .nx/cache from earlier runs, so a task whose hash leaves out an
// input replays an old result when only that input changed. typecheck must hash
// every external dependency: a bump that only touches bun.lock changes the types
// the tests compile against.
// Usage: node --test tools/ci/nx-inputs.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const nx = (...args) =>
  JSON.parse(execFileSync('bunx', ['nx', ...args], { encoding: 'utf8', env: { ...process.env, NX_DAEMON: 'false' } }));

test('every typecheck target hashes all of its external dependencies', () => {
  const narrowed = [];
  for (const name of nx('show', 'projects', '--with-target', 'typecheck', '--json')) {
    const { inputs = [] } = nx('show', 'project', name, '--json').targets.typecheck;
    if (inputs.some((i) => typeof i === 'object' && 'externalDependencies' in i)) narrowed.push(name);
  }
  assert.deepEqual(narrowed, []);
});
