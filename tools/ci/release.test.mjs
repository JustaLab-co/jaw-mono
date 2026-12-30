// Drives release.sh in a scratch repo with bunx and npm stubbed. The stubs
// model what the release depends on: the version step bumps package.json,
// commits and tags; a build stamps dist with the version on disk at that time;
// publish records name@version of the dist it packs; npm view answers from a
// fake registry like npm does: a bare string when a package has one version,
// and exit 1 with an E404 body for a package never published. NPM_ERROR makes
// every npm view fail with that code instead.
// Usage: node --test tools/ci/release.test.mjs
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), 'release.sh');
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const BUNX = `#!/bin/sh
echo "$*" >>"$LOG/bunx.calls"
dir() { echo "packages/\${1#@jaw.id/}"; }
projects() { echo "$1" | sed 's/^--projects=//' | tr , ' '; }
case "$*" in
  "nx release --skip-publish")
    [ -n "$COMMIT_ONLY" ] && git commit -q --allow-empty -m 'chore(release): publish [skip ci]'
    [ -z "$BUMP" ] && exit 0
    for t in $BUMP; do
      d=$(dir "\${t%@*}")
      node -e 'const f=process.argv[1],j=require(f);j.version=process.argv[2];require("fs").writeFileSync(f,JSON.stringify(j))' "$PWD/$d/package.json" "\${t##*@}"
    done
    git commit -qam 'chore(release): publish [skip ci]'
    for t in $BUMP; do git tag "$t"; done
    ;;
  "nx run-many -t build "*)
    for p in $(projects "$5"); do
      d=$(dir "$p")
      node -p "require('./$d/package.json').version" >"$d/dist"
    done
    ;;
  "nx release publish "*)
    for p in $(projects "$4"); do echo "$p@$(cat "$(dir "$p")/dist")" >>"$LOG/published"; done
    ;;
esac
`;

const NPM = `#!/bin/sh
echo "$*" >>"$LOG/npm.calls"
if [ -n "$NPM_ERROR" ]; then
  printf '{"error":{"code":"%s","summary":"request failed"}}\\n' "$NPM_ERROR"
  exit 1
fi
node -e '
const [reg, name] = process.argv.slice(1);
const v = require("fs").readFileSync(reg, "utf8").split("\\n").filter((l) => l.startsWith(name + "@")).map((l) => l.slice(name.length + 1));
if (v.length === 0) {
  console.log(JSON.stringify({ error: { code: "E404", summary: "Not Found - GET " + name } }));
  process.exit(1);
}
console.log(JSON.stringify(v.length === 1 ? v[0] : v));
' "$LOG/registry" "$2"
`;

// Each package starts built and published at its version, unless disk says
// otherwise: { core: '1.0.1' } leaves core@1.0.1 tagged but not on npm.
// newPackages adds packages at 0.1.0 that were never published.
function scratch(unpublished = {}, newPackages = []) {
  const dir = mkdtempSync(join(tmpdir(), 'release-'));
  dirs.push(dir);
  const repo = join(dir, 'repo');
  const bin = join(dir, 'bin');
  const env = {
    ...process.env,
    LOG: dir,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
    GIT_CONFIG_GLOBAL: '/dev/null',
    PATH: `${bin}:${process.env.PATH}`,
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env });
  mkdirSync(bin);
  mkdirSync(repo);
  git('init', '-q');

  const registry = [];
  for (const [pkg, version] of [
    ['core', '1.0.0'],
    ['ui', '1.0.0'],
    ['wagmi', '2.0.0'],
  ]) {
    const disk = unpublished[pkg] ?? version;
    mkdirSync(join(repo, 'packages', pkg), { recursive: true });
    writeFileSync(
      join(repo, 'packages', pkg, 'package.json'),
      JSON.stringify({ name: `@jaw.id/${pkg}`, version: disk })
    );
    writeFileSync(join(repo, 'packages', pkg, 'dist'), `${disk}\n`);
    registry.push(`@jaw.id/${pkg}@${version}`);
  }
  for (const pkg of newPackages) {
    mkdirSync(join(repo, 'packages', pkg), { recursive: true });
    writeFileSync(
      join(repo, 'packages', pkg, 'package.json'),
      JSON.stringify({ name: `@jaw.id/${pkg}`, version: '0.1.0' })
    );
  }
  writeFileSync(join(dir, 'registry'), registry.join('\n'));
  git('add', '.');
  git('commit', '-q', '-m', 'chore(release): publish [skip ci]');
  git('tag', '@jaw.id/core@1.0.0');
  git('commit', '-q', '--allow-empty', '-m', 'docs: unrelated merge');

  writeFileSync(join(bin, 'bunx'), BUNX);
  writeFileSync(join(bin, 'npm'), NPM);
  chmodSync(join(bin, 'bunx'), 0o755);
  chmodSync(join(bin, 'npm'), 0o755);

  const lines = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8').trim().split('\n') : []);
  const run = (extra = {}) => {
    execFileSync('bash', [script], { cwd: repo, env: { ...env, ...extra }, encoding: 'utf8' });
    return { published: lines('published'), npm: lines('npm.calls') };
  };
  return { run, lines };
}

test('with nothing bumped and every version on npm, nothing is built or published', () => {
  const { run, lines } = scratch();
  const { published, npm } = run();
  assert.deepEqual(
    npm.map((call) => call.split(' ')[1]),
    ['@jaw.id/core', '@jaw.id/ui', '@jaw.id/wagmi']
  );
  assert.deepEqual(lines('bunx.calls'), ['nx release --skip-publish']);
  assert.deepEqual(published, []);
});

test('with nothing bumped, exactly the versions missing from npm are built and published', () => {
  const { run, lines } = scratch({ core: '1.0.1', wagmi: '2.0.1' });
  const { published } = run();
  assert.deepEqual(lines('bunx.calls'), [
    'nx release --skip-publish',
    'nx run-many -t build --projects=@jaw.id/core,@jaw.id/wagmi',
    'nx release publish --projects=@jaw.id/core,@jaw.id/wagmi',
  ]);
  assert.deepEqual(published, ['@jaw.id/core@1.0.1', '@jaw.id/wagmi@2.0.1']);
});

test('a bump publishes the bumped packages built at their new version', () => {
  const { run } = scratch();
  const { published } = run({ BUMP: '@jaw.id/core@1.0.1 @jaw.id/wagmi@2.0.1' });
  assert.deepEqual(published, ['@jaw.id/core@1.0.1', '@jaw.id/wagmi@2.0.1']);
});

test('a bump also publishes a version an earlier release tagged but did not publish', () => {
  const { run } = scratch({ core: '1.0.1' });
  const { published } = run({ BUMP: '@jaw.id/ui@1.0.2' });
  assert.deepEqual(published, ['@jaw.id/core@1.0.1', '@jaw.id/ui@1.0.2']);
});

test('a release commit whose versions are all on npm publishes nothing', () => {
  const { run } = scratch();
  assert.deepEqual(run({ COMMIT_ONLY: '1' }).published, []);
});

test('the first release of a new package publishes it with the bumped ones', () => {
  const { run } = scratch({}, ['kit']);
  const { published } = run({ BUMP: '@jaw.id/core@1.0.1' });
  assert.deepEqual(published, ['@jaw.id/core@1.0.1', '@jaw.id/kit@0.1.0']);
});

for (const [when, BUMP] of [
  ['with a bump', '@jaw.id/core@1.0.1'],
  ['with nothing bumped', ''],
]) {
  test(`${when}, an npm error other than E404 stops the release before anything is built or published`, () => {
    const { run, lines } = scratch();
    assert.throws(() => run({ BUMP, NPM_ERROR: 'ECONNREFUSED' }));
    assert.deepEqual(lines('bunx.calls'), ['nx release --skip-publish']);
    assert.deepEqual(lines('published'), []);
  });
}
