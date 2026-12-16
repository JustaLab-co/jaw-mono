// CI restores .nx/cache from earlier runs, so a task whose hash leaves out an
// input replays an old result when only that input changed. typecheck must hash
// every external dependency: a bump that only touches bun.lock changes the types
// the tests compile against.
// Usage: node --test tools/ci/nx-inputs.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';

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

// A lint target hashes the eslint configs but not what they import, so a rule
// file under tools/ must be listed in its inputs, or a change to it alone (say
// warn to error) replays the cached lint.
test('every lint target hashes each module under tools/ that an eslint config imports', () => {
  const configs = execFileSync('git', ['ls-files', '*eslint.config.mjs'], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  const imported = new Set();
  for (const config of configs) {
    for (const [, spec] of readFileSync(config, 'utf8').matchAll(/from\s+['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const file = relative('.', resolve(dirname(config), spec));
      if (file.startsWith('tools/')) imported.add(`{workspaceRoot}/${file}`);
    }
  }
  const unhashed = [];
  for (const name of nx('show', 'projects', '--with-target', 'lint', '--json')) {
    const { inputs = [] } = nx('show', 'project', name, '--json').targets.lint;
    for (const file of imported) if (!inputs.includes(file)) unhashed.push(`${name}: ${file}`);
  }
  assert.deepEqual(unhashed, []);
});
