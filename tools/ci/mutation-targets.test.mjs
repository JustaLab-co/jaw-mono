import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./mutation-targets.mjs', import.meta.url));

// A throwaway repo with two risky files and one plain file under pkg/src.
function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'mutation-targets-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const write = (path, text) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  write('.github/risky-paths', 'pkg/src/pay/**\n');
  write('pkg/src/pay/send.ts', 'export const send = 1;\n');
  write('pkg/src/pay/fee.ts', 'export const fee = 1;\n');
  write('pkg/src/pay/fee.test.ts', 'test;\n');
  write('pkg/src/pay/fixtures/call.ts', 'export const call = 1;\n');
  write('pkg/src/view.ts', 'export const view = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  return { dir, git, write, base: git('rev-parse', 'HEAD') };
}

const run = (dir, env = {}, root = 'pkg') =>
  spawnSync('node', [script, root], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } });

test('without a base, every risky source file is listed', () => {
  const { dir } = repo();
  const r = run(dir);
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), 'src/pay/fee.ts,src/pay/send.ts');
});

test('with MUTATION_BASE, only the risky source files changed since it are listed', () => {
  const { dir, git, write, base } = repo();
  write('pkg/src/pay/fee.ts', 'export const fee = 2;\n');
  write('pkg/src/pay/fee.test.ts', 'test(2);\n');
  write('pkg/src/view.ts', 'export const view = 2;\n');
  git('commit', '-qam', 'change');
  const r = run(dir, { MUTATION_BASE: base });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), 'src/pay/fee.ts');
});

test('with MUTATION_BASE and no risky source change, it prints nothing and passes', () => {
  const { dir, git, write, base } = repo();
  write('pkg/src/view.ts', 'export const view = 2;\n');
  git('commit', '-qam', 'change');
  const r = run(dir, { MUTATION_BASE: base });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('a deleted risky file is not listed', () => {
  const { dir, git, base } = repo();
  git('rm', '-q', 'pkg/src/pay/send.ts');
  git('commit', '-qm', 'delete');
  const r = run(dir, { MUTATION_BASE: base });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('a fixture under a risky path is not source', () => {
  const { dir, git, write, base } = repo();
  write('pkg/src/pay/fixtures/call.ts', 'export const call = 2;\n');
  git('commit', '-qam', 'change');
  const r = run(dir, { MUTATION_BASE: base });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('a bracket in a path is escaped, since --mutate reads globs', () => {
  const { dir, git, write, base } = repo();
  write('pkg/src/pay/[id]/route.ts', 'export const route = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'add');
  const r = run(dir, { MUTATION_BASE: base });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), 'src/pay/[[]id]/route.ts');
});

for (const root of ['pkg/', './pkg', './pkg/']) {
  test(`the root ${root} lists the same files as pkg`, () => {
    const { dir, git, write, base } = repo();
    write('pkg/src/pay/fee.ts', 'export const fee = 2;\n');
    git('commit', '-qam', 'change');
    const r = run(dir, { MUTATION_BASE: base }, root);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'src/pay/fee.ts');
  });
}
