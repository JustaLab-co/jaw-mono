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

// The relative specifiers a module imports: import x from, import() with any
// quote and a bare import.
const IMPORT = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)['"`](\.{1,2}\/[^'"`]+)['"`]/g;
const localImports = (source) =>
  [...source.matchAll(IMPORT)].map(([, spec]) => {
    // The file an interpolated path loads is only known at runtime.
    if (spec.includes('${')) {
      throw new Error(`${spec} is interpolated: list the files it can load in the lint inputs by hand`);
    }
    return spec;
  });

test('a relative import is read in each of its forms', () => {
  const source =
    "import a from './a.mjs';\nconst b = await import('../b.mjs');\nimport '../../c.mjs';\nawait import(`./d.mjs`);";
  assert.deepEqual(localImports(source), ['./a.mjs', '../b.mjs', '../../c.mjs', './d.mjs']);
});

test('an interpolated specifier fails and asks for its files by hand', () => {
  const source = 'const rule = await import(`../../tools/rules/${name}.mjs`);';
  assert.throws(() => localImports(source), /list the files it can load in the lint inputs by hand/);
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
    for (const spec of localImports(readFileSync(config, 'utf8'))) {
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
