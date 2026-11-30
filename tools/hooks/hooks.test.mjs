// Drives pre-push.sh and .husky/pre-commit against scratch repos, with
// nx, gh, uptime and getconf stubbed. The test logs under fixtures/ are real
// Vitest 3.2, Jest 29 and Nx 21 output.
// Usage: node --test tools/hooks/hooks.test.mjs
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const zero = '0'.repeat(40);

function stubs(dir) {
  const bin = join(dir, 'bin');
  const files = {
    // Records each call; `affected` and `run-many` print their own log.
    nx: `#!/bin/sh
echo "$*" >>"${dir}/nx.calls"
case "$1" in
  affected) cat "$NX_FIRST_LOG" 2>/dev/null; exit "\${NX_FIRST_RC:-0}" ;;
  run-many)
    p=$(echo "$*" | sed 's/.* -p \\([^ ]*\\).*/\\1/')
    cat "$NX_RERUN_DIR/$p.log" 2>/dev/null
    exit "$(cat "$NX_RERUN_DIR/$p.rc" 2>/dev/null || echo 0)" ;;
esac`,
    gh: '#!/bin/sh\nexit 1',
    // The formatter the pre-commit hook starts, through Bun or npm. With
    // LINT_STAGED set, bunx runs the real lint-staged at that path.
    bunx: `#!/bin/sh
echo "$*" >>"${dir}/formatter.calls"
[ -n "$LINT_STAGED" ] && shift && exec node "$LINT_STAGED" "$@"
exit "\${FORMATTER_RC:-0}"`,
    npx: `#!/bin/sh\necho "$*" >>"${dir}/formatter.calls"\nexit "\${FORMATTER_RC:-0}"`,
    uptime: '#!/bin/sh\necho "up 1 day, load averages: ${FAKE_LOAD:-0.50} 0.50 0.50"',
    getconf: '#!/bin/sh\necho 10',
  };
  execFileSync('mkdir', ['-p', bin]);
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(bin, name), body + '\n');
    chmodSync(join(bin, name), 0o755);
  }
  return bin;
}

// A clone of a bare origin whose main holds a/ (one project) and b/.
const scratchDirs = [];
after(() => scratchDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'hooks-'));
  scratchDirs.push(dir);
  const repo = join(dir, 'repo');
  const ident = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
  const git = (...args) =>
    execFileSync('git', [...ident, ...args], {
      cwd: repo,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(dir, 'origin.git')]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git('remote', 'add', 'origin', join(dir, 'origin.git'));
  const write = (file, text) => {
    execFileSync('mkdir', ['-p', dirname(join(repo, file))]);
    writeFileSync(join(repo, file), text);
  };
  const commit = (message, changes) => {
    for (const [file, text] of Object.entries(changes)) {
      if (text === null) git('rm', '-q', file);
      else write(file, text), git('add', file);
    }
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  commit('init', { 'a/util.ts': 'base\n', 'b/main.ts': 'base\n' });
  git('push', '-q', 'origin', 'main');
  // Merges main into the current branch and checks that it stopped on a conflict.
  const conflict = () => {
    const r = spawnSync('git', [...ident, 'merge', '-q', 'main'], { cwd: repo });
    assert.equal(r.status, 1, 'the merge should stop on a conflict');
  };
  return { dir, repo, ident, git, commit, conflict, bin: stubs(dir) };
}

function prePush(s, refs, env = {}, runner = 'vitest') {
  const stdin = refs.map(([local, remote]) => `refs/heads/x ${local} refs/heads/x ${remote}\n`).join('');
  const r = spawnSync('sh', [join(here, 'pre-push.sh'), 'main', runner, '-t', 'test'], {
    cwd: s.repo,
    input: stdin,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, ...env },
  });
  const callsFile = join(s.dir, 'nx.calls');
  const calls = existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n') : [];
  return { code: r.status, out: r.stdout + r.stderr, calls };
}

const filesArg = (call) =>
  call
    .match(/--files=(\S+)/)?.[1]
    .split(',')
    .sort();

test('a new branch tests the files its commits change', () => {
  const s = scratch();
  s.git('switch', '-qc', 'feat');
  const head = s.commit('feat', { 'a/new.ts': 'x\n' });
  const r = prePush(s, [[head, zero]]);
  assert.equal(r.code, 0);
  assert.deepEqual(filesArg(r.calls[0]), ['a/new.ts']);
});

test('a push that only merges main tests nothing', () => {
  const s = scratch();
  s.git('switch', '-qc', 'feat');
  const pushed = s.commit('feat', { 'a/new.ts': 'x\n' });
  s.git('switch', '-q', 'main');
  s.commit('main', { 'b/main.ts': 'moved\n' });
  s.git('push', '-q', 'origin', 'main');
  s.git('switch', '-q', 'feat');
  s.git('merge', '-q', '--no-edit', 'main');
  const r = prePush(s, [[s.git('rev-parse', 'HEAD'), pushed]]);
  assert.equal(r.code, 0);
  assert.equal(r.calls.length, 0);
  assert.match(r.out, /nothing to test/);
});

test('a conflicted merge tests the files its resolution changed', () => {
  const s = scratch();
  s.git('switch', '-qc', 'feat');
  const pushed = s.commit('feat', { 'a/util.ts': 'feat\n' });
  s.git('switch', '-q', 'main');
  s.commit('main', { 'a/util.ts': 'main\n', 'b/main.ts': 'moved\n' });
  s.git('push', '-q', 'origin', 'main');
  s.git('switch', '-q', 'feat');
  s.conflict();
  s.commit('merge main', { 'a/util.ts': 'both\n' });
  const r = prePush(s, [[s.git('rev-parse', 'HEAD'), pushed]]);
  assert.deepEqual(filesArg(r.calls[0]), ['a/util.ts']);
});

test('a push that restores a file to its base content tests that file', () => {
  const s = scratch();
  s.git('switch', '-qc', 'feat');
  const pushed = s.commit('change', { 'a/util.ts': 'changed\n' });
  const head = s.commit('revert', { 'a/util.ts': 'base\n' });
  const r = prePush(s, [[head, pushed]]);
  assert.deepEqual(filesArg(r.calls[0]), ['a/util.ts']);
});

test('a push that deletes a file the branch added tests that file', () => {
  const s = scratch();
  s.git('switch', '-qc', 'feat');
  const pushed = s.commit('add', { 'a/new.ts': 'x\n' });
  const head = s.commit('delete', { 'a/new.ts': null });
  const r = prePush(s, [[head, pushed]]);
  assert.deepEqual(filesArg(r.calls[0]), ['a/new.ts']);
});

test('a deleted ref tests nothing', () => {
  const s = scratch();
  const r = prePush(s, [[zero, s.git('rev-parse', 'HEAD')]]);
  assert.equal(r.calls.length, 0);
});

test('past the load ceiling, tests are left to CI', () => {
  const s = scratch();
  const head = s.commit('feat', { 'a/new.ts': 'x\n' });
  const r = prePush(s, [[head, zero]], { FAKE_LOAD: '320.00' });
  assert.equal(r.code, 0);
  assert.equal(r.calls.length, 0);
  assert.match(r.out, /past the ceiling/);
});

test('at a load up to one per core, the projects keep their own timeouts', () => {
  const s = scratch();
  const head = s.commit('feat', { 'a/new.ts': 'x\n' });
  assert.match(prePush(s, [[head, zero]]).calls[0], /--files=a\/new\.ts$/);
});

test('under load, timeouts scale, and Vitest gets a hook timeout too', () => {
  const s = scratch();
  const head = s.commit('feat', { 'a/new.ts': 'x\n' });
  const call = prePush(s, [[head, zero]], { FAKE_LOAD: '25.00' }).calls[0];
  assert.match(call, /--parallel=1 -- --testTimeout=15000 --hookTimeout=15000$/);
});

test('Jest gets only a test timeout, which covers its hooks', () => {
  const s = scratch();
  const head = s.commit('feat', { 'a/new.ts': 'x\n' });
  assert.match(prePush(s, [[head, zero]], { FAKE_LOAD: '25.00' }, 'jest').calls[0], /-- --testTimeout=15000$/);
});

// The first run fails the test task of each project in `reruns`, and each
// project's rerun prints its log: a fixture name, or text written as is.
function failing(reruns, runner = 'vitest') {
  const s = scratch();
  const head = s.commit('feat', { 'a/new.ts': 'x\n' });
  const dir = join(s.dir, 'reruns');
  execFileSync('mkdir', ['-p', dir]);
  for (const [project, { log, rc = 1 }] of Object.entries(reruns)) {
    const fixture = join(here, 'fixtures', log ?? '');
    writeFileSync(join(dir, `${project}.log`), log && existsSync(fixture) ? readFileSync(fixture) : (log ?? ''));
    writeFileSync(join(dir, `${project}.rc`), String(rc));
  }
  const first = join(s.dir, 'first.log');
  const tasks = Object.keys(reruns).map((project) => `- ${project}:test\n`);
  writeFileSync(first, `\x1b[31mFailed tasks:\x1b[39m\n\n${tasks.join('')}`);
  return prePush(s, [[head, zero]], { NX_FIRST_LOG: first, NX_FIRST_RC: '1', NX_RERUN_DIR: dir }, runner);
}

test('each failed project reruns only its test, uncached, with 120s timeouts', () => {
  const r = failing({ a: { log: 'vitest-timeouts.log' }, b: { log: 'vitest-timeouts.log' } });
  assert.deepEqual(r.calls.slice(1), [
    'run-many -t test -p a --parallel=1 --exclude-task-dependencies --skip-nx-cache -- --testTimeout=120000 --hookTimeout=120000',
    'run-many -t test -p b --parallel=1 --exclude-task-dependencies --skip-nx-cache -- --testTimeout=120000 --hookTimeout=120000',
  ]);
  assert.equal(r.code, 0, r.out);
});

for (const [log, runner, verdict] of [
  ['vitest-timeouts.log', 'vitest', 'push'],
  ['vitest-each-timeouts.log', 'vitest', 'push'],
  ['vitest-timeout-and-assertion.log', 'vitest', 'block'],
  ['vitest-hook-timeout.log', 'vitest', 'push'],
  ['vitest-killed-worker.log', 'vitest', 'push'],
  ['vitest-startup-error.log', 'vitest', 'block'],
  ['jest-timeouts.log', 'jest', 'push'],
  ['jest-console-and-timeout.log', 'jest', 'push'],
  ['jest-timeout-and-assertion.log', 'jest', 'block'],
  ['jest-hook-timeout.log', 'jest', 'push'],
  ['jest-killed-worker.log', 'jest', 'push'],
]) {
  test(`a rerun ending like ${log} ${verdict === 'push' ? 'lets the push through' : 'blocks the push'}`, () => {
    const r = failing({ a: { log } }, runner);
    assert.equal(r.code, verdict === 'push' ? 0 : 1, r.out);
  });
}

test('a rerun that runs out of memory before reporting lets the push through', () => {
  const log = 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n';
  assert.equal(failing({ a: { log } }).code, 0);
});

test('a rerun that passes lets the push through', () => {
  const r = failing({ a: { rc: 0 } });
  assert.equal(r.code, 0);
  assert.match(r.out, /passed only on the serial rerun/);
});

test('one project timing out does not cover another that failed without a header', () => {
  const r = failing({ a: { log: 'vitest-timeouts.log' }, b: { log: 'vitest-startup-error.log' } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /b failed, blocking/);
});

test('a dependency task that fails in the rerun blocks, even beside a timeout', () => {
  const timeouts = readFileSync(join(here, 'fixtures', 'vitest-timeouts.log'), 'utf8');
  const log = `${timeouts}\nFailed tasks:\n\n- core:generate-sdk-info\n`;
  assert.equal(failing({ a: { log } }).code, 1);
});

test('a first run that fails before listing any task blocks without a rerun', () => {
  const s = scratch();
  const head = s.commit('feat', { 'a/new.ts': 'x\n' });
  const first = join(s.dir, 'first.log');
  writeFileSync(first, ' NX   Could not create the project graph\n');
  const r = prePush(s, [[head, zero]], { NX_FIRST_LOG: first, NX_FIRST_RC: '1' });
  assert.equal(r.code, 1);
  assert.equal(r.calls.length, 1);
});

test('a failed build, and the tests it kept from running, block without a rerun', () => {
  const s = scratch();
  const head = s.commit('feat', { 'a/new.ts': 'x\n' });
  const r = prePush(s, [[head, zero]], {
    NX_FIRST_LOG: join(here, 'fixtures', 'nx-failed-build.log'),
    NX_FIRST_RC: '1',
  });
  assert.equal(r.code, 1);
  assert.equal(r.calls.length, 1);
  assert.match(r.out, /b:test,a:build/);
});

test('a push that moves a file between projects tests both paths', () => {
  const s = scratch();
  s.git('switch', '-qc', 'feat');
  s.git('mv', 'a/util.ts', 'b/util.ts');
  s.git('commit', '-qm', 'move');
  const r = prePush(s, [[s.git('rev-parse', 'HEAD'), zero]]);
  assert.deepEqual(filesArg(r.calls[0]), ['a/util.ts', 'b/util.ts']);
});

test('an app error that says it timed out is a real failure', () => {
  const log =
    ' FAIL  x.test.ts > calls the node\nError: RPC request timed out in 2000ms\n\n      Tests  1 failed (1)\n';
  assert.equal(failing({ a: { log } }).code, 1);
});

// Installs a copy of the repo's own .husky/pre-commit, from the main
// checkout or a linked worktree, with the formatter stubbed. Like a worktree
// made after the install, the copy has no husky loader beside it.
function hookRepo(fromWorktree, env = {}) {
  const s = scratch();
  const worktree = join(s.dir, 'linked');
  s.git('worktree', 'add', '-q', '-b', 'feat', worktree);
  const cwd = fromWorktree ? worktree : s.repo;
  const hooks = join(s.dir, 'githooks');
  execFileSync('mkdir', ['-p', hooks]);
  copyFileSync(join(here, '../../.husky/pre-commit'), join(hooks, 'pre-commit'));
  chmodSync(join(hooks, 'pre-commit'), 0o755);
  s.git('config', 'core.hooksPath', hooks);
  const before = {
    config: readFileSync(join(s.repo, '.git/config'), 'utf8'),
    gitDir: s.git('-C', cwd, 'rev-parse', '--absolute-git-dir'),
  };

  // HOME points away from the real ~/.bun/bin, so the stubs answer bunx and npx.
  const hookEnv = { ...process.env, HOME: s.dir, PATH: `${s.bin}:${process.env.PATH}`, ...env };
  delete hookEnv.FULL_HOOKS;
  const git = (...args) => spawnSync('git', [...s.ident, ...args], { cwd, encoding: 'utf8', env: hookEnv });
  return { s, cwd, before, git };
}

function commitThroughHook(fromWorktree, env = {}) {
  const { s, cwd, before, git } = hookRepo(fromWorktree, env);
  writeFileSync(join(cwd, 'a/staged.ts'), 'x\n');
  writeFileSync(join(cwd, 'a/util.ts'), 'unstaged\n');
  git('add', 'a/staged.ts');
  const commit = git('commit', '-qm', 'staged');
  return { s, cwd, before, commit };
}

for (const [where, fromWorktree] of [
  ['the main checkout', false],
  ['a linked worktree', true],
]) {
  test(`a commit from ${where} only formats and leaves the git config alone`, () => {
    const { s, cwd, before, commit } = commitThroughHook(fromWorktree);
    assert.equal(commit.status, 0, commit.stderr);
    assert.equal(s.git('-C', cwd, 'log', '-1', '--format=%s'), 'staged');
    assert.equal(readFileSync(join(cwd, 'a/util.ts'), 'utf8'), 'unstaged\n');
    assert.equal(readFileSync(join(s.repo, '.git/config'), 'utf8'), before.config);
    assert.equal(s.git('config', '--get', 'core.bare'), 'false');
    assert.equal(s.git('-C', cwd, 'rev-parse', '--absolute-git-dir'), before.gitDir);
    assert.ok(!existsSync(join(s.dir, '.gitconfig')));
    assert.deepEqual(readFileSync(join(s.dir, 'formatter.calls'), 'utf8').trim().split('\n'), ['lint-staged']);
    // Lint, typecheck and tests are CI's: the hook never starts Nx.
    assert.ok(!existsSync(join(s.dir, 'nx.calls')));
  });
}

test('a formatter that fails blocks the commit', () => {
  const { s, cwd, commit } = commitThroughHook(true, { FORMATTER_RC: '1' });
  assert.notEqual(commit.status, 0);
  assert.equal(s.git('-C', cwd, 'log', '-1', '--format=%s'), 'init');
});

// Real lint-staged with a formatter that rewrites the staged line, on a file
// with one staged hunk and a different unstaged hunk further down.
test('a partially staged file keeps its unstaged hunk after formatting', () => {
  const lintStaged = join(here, '../../node_modules/lint-staged/bin/lint-staged.js');
  const { cwd, git } = hookRepo(true, { LINT_STAGED: lintStaged });
  const lines = (top, bottom) => [top, 'one', 'two', 'three', 'four', 'five', 'six', bottom, ''].join('\n');
  writeFileSync(
    join(cwd, 'fmt.mjs'),
    "import fs from 'node:fs';\nfor (const f of process.argv.slice(2)) fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('top', 'TOP'));\n"
  );
  writeFileSync(join(cwd, '.lintstagedrc.json'), '{ "*.ts": "node fmt.mjs" }\n');
  writeFileSync(join(cwd, 'a/util.ts'), lines('top', 'bottom'));
  git('add', '.');
  git('commit', '-qm', 'setup', '--no-verify');
  writeFileSync(join(cwd, 'a/util.ts'), lines('staged top', 'bottom'));
  git('add', 'a/util.ts');
  writeFileSync(join(cwd, 'a/util.ts'), lines('staged top', 'unstaged bottom'));

  const commit = git('commit', '-qm', 'staged');
  assert.equal(commit.status, 0, commit.stderr);
  assert.equal(git('show', 'HEAD:a/util.ts').stdout, lines('staged TOP', 'bottom'));
  assert.equal(readFileSync(join(cwd, 'a/util.ts'), 'utf8'), lines('staged TOP', 'unstaged bottom'));
});
