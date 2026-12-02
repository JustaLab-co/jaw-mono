// Drives release.sh in a scratch repo with bunx stubbed. The stub's version
// step commits and tags the packages named in BUMP, the way nx release does.
// Usage: node --test tools/ci/release.test.mjs
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), 'release.sh');
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'release-'));
  dirs.push(dir);
  const repo = join(dir, 'repo');
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
    GIT_CONFIG_GLOBAL: '/dev/null',
    PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env });
  execFileSync('mkdir', ['-p', repo, join(dir, 'bin')]);
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'chore(release): publish [skip ci]');
  git('tag', '@jaw.id/core@1.0.0');
  git('tag', '@jaw.id/ui@1.0.0');
  git('commit', '-q', '--allow-empty', '-m', 'docs: unrelated merge');

  const bunx = join(dir, 'bin', 'bunx');
  writeFileSync(
    bunx,
    `#!/bin/sh
echo "$*" >>"${dir}/bunx.calls"
if [ "$3" = "--skip-publish" ] && [ -n "$BUMP" ]; then
  git commit -q --allow-empty -m 'chore(release): publish [skip ci]'
  for t in $BUMP; do git tag "$t"; done
fi
`
  );
  chmodSync(bunx, 0o755);

  const run = (extra = {}) => {
    const out = execFileSync('bash', [script], { cwd: repo, env: { ...env, ...extra }, encoding: 'utf8' });
    const log = join(dir, 'bunx.calls');
    return { out, calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] };
  };
  return { git, run };
}

test('a merge that bumps nothing never reaches publish', () => {
  const { run } = scratch();
  const { calls } = run();
  assert.deepEqual(calls, ['nx release --skip-publish']);
});

test('a rerun on a release commit does not publish its tags again', () => {
  const { git, run } = scratch();
  git('reset', '-q', '--hard', 'HEAD~1');
  const { calls } = run();
  assert.deepEqual(calls, ['nx release --skip-publish']);
});

test('a bump publishes only the packages tagged at the new commit', () => {
  const { run } = scratch();
  const { calls } = run({ BUMP: '@jaw.id/core@1.0.1 @jaw.id/wagmi@2.0.1' });
  assert.deepEqual(calls, ['nx release --skip-publish', 'nx release publish --projects=@jaw.id/core,@jaw.id/wagmi']);
});
