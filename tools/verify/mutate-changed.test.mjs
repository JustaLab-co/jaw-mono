import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const tools = fileURLToPath(new URL('..', import.meta.url));

// A throwaway repo with the two scripts, one risky project and a bunx stub
// that records each call instead of running nx or the mutation tool.
function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'mutate-changed-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const write = (path, text) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  cpSync(join(tools, 'ci/mutation-targets.mjs'), join(dir, 'tools/ci/mutation-targets.mjs'));
  cpSync(join(tools, 'verify/mutate-changed.sh'), join(dir, 'tools/verify/mutate-changed.sh'));
  write('.github/risky-paths', 'pkg/src/pay/**\n');
  write('pkg/stryker.config.json', '{ "inPlace": true }\n');
  write('pkg/src/pay/send.ts', 'export const send = 1;\n');
  write('pkg/src/pay/fee.ts', 'export const fee = 1;\n');
  write('pkg/src/view.ts', 'export const view = 1;\n');
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  git('add', '.');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'branch');
  write('bin/bunx', `#!/bin/sh\necho "$*" >> "${join(dir, 'bunx.args')}"\n`);
  chmodSync(join(dir, 'bin/bunx'), 0o755);
  return { dir, git, write };
}

const run = (dir, root = 'pkg') =>
  spawnSync('sh', ['tools/verify/mutate-changed.sh', root, 'main'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` },
  });

const calls = (dir) => readFileSync(join(dir, 'bunx.args'), 'utf8').trim().split('\n');
const SDK_INFO = 'nx run-many -t generate-sdk-info --outputStyle=static';

test('a changed risky file is mutated alone, with two workers', () => {
  const { dir, git, write } = repo();
  write('pkg/src/pay/fee.ts', 'export const fee = 2;\n');
  write('pkg/src/view.ts', 'export const view = 2;\n');
  git('commit', '-qam', 'change');
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls(dir), [SDK_INFO, 'stryker run --mutate src/pay/fee.ts --concurrency 2']);
});

test('a risky file changed only on the base after the fork is not mutated', () => {
  const { dir, git, write } = repo();
  git('checkout', '-q', 'main');
  write('pkg/src/pay/send.ts', 'export const send = 2;\n');
  git('commit', '-qam', 'main moves');
  git('checkout', '-q', 'branch');
  write('pkg/src/pay/fee.ts', 'export const fee = 2;\n');
  git('commit', '-qam', 'change');
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls(dir), [SDK_INFO, 'stryker run --mutate src/pay/fee.ts --concurrency 2']);
});

test('no risky change runs nothing and passes', () => {
  const { dir, git, write } = repo();
  write('pkg/src/view.ts', 'export const view = 2;\n');
  git('commit', '-qam', 'change');
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /No risky source files changed/);
  assert.equal(existsSync(join(dir, 'bunx.args')), false);
});

test('an in-place project with uncommitted source changes is refused', () => {
  const { dir, git, write } = repo();
  write('pkg/src/pay/fee.ts', 'export const fee = 2;\n');
  git('commit', '-qam', 'change');
  write('pkg/src/pay/send.ts', 'export const send = 3;\n');
  const r = run(dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /runs in place/);
  assert.equal(existsSync(join(dir, 'bunx.args')), false);
});

test('a bracket in a changed path reaches the mutation tool escaped, not expanded by a shell', () => {
  const { dir, git, write } = repo();
  write('pkg/src/pay/[id]/route.ts', 'export const route = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'add');
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls(dir), [SDK_INFO, 'stryker run --mutate src/pay/[[]id]/route.ts --concurrency 2']);
});

test('a root with a trailing slash, as tab completion gives it, still mutates the changed file', () => {
  const { dir, git, write } = repo();
  write('pkg/src/pay/fee.ts', 'export const fee = 2;\n');
  git('commit', '-qam', 'change');
  const r = run(dir, 'pkg/');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls(dir), [SDK_INFO, 'stryker run --mutate src/pay/fee.ts --concurrency 2']);
});
