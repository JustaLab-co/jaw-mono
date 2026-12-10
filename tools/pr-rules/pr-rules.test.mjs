import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stepScript } from '../ci/workflow-step.mjs';
import { evaluate, facts } from './pr-rules.mjs';

const config = {
  owner: 'mariano-aguero',
  rules: { screenshots: { mode: 'warn', globs: ['apps/mcp/src/approval-card/**'], min_images: 2 } },
};

const raw = (files) => ({
  number: 1,
  author: { login: 'someone' },
  isDraft: false,
  assignees: [],
  labels: [],
  reviewRequests: [],
  latestReviews: [],
  body: '',
  files: files.map((path) => ({ path })),
});

test('screenshots reads every changed file, past the 100 gh pr view returns', () => {
  const paths = Array.from({ length: 101 }, (_, i) => `docs/${i}.md`);
  paths[100] = 'apps/mcp/src/approval-card/card.ts';
  const diff = paths.map((path) => ({ path, status: 'modified', additions: 1, deletions: 0 }));
  const [result] = evaluate(facts(raw(paths.slice(0, 100)), '', diff), config);
  assert.match(result.message, /approval-card\/card\.ts/);
});

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
const CONFIG = JSON.parse(read('./config.json'));
const WORKFLOW = read('../../.github/workflows/pr-rules.yml');

// The rule and the auto-fix job each keep their own copy of the team list.
test('the reviewers rule and the auto-fix request the same team', () => {
  const team = ['Ghadi8', 'LeoFranklin015', 'AngeloAyranji'];
  assert.deepEqual(CONFIG.rules.reviewers.required, team);
  assert.deepEqual(WORKFLOW.match(/^\s*REVIEWERS: (.+)$/m)[1].split(' '), team);
});

test('the path_reviewers rule and the path reviewers job list the same call checker paths', () => {
  const line = WORKFLOW.match(/^\s*PATH_REVIEWERS: \|\n\s*(.+)$/m)[1].split(' ');
  assert.deepEqual({ [line[0]]: line.slice(1) }, CONFIG.rules.path_reviewers.paths);
});

const byAuthor = (login, paths) =>
  facts(
    { ...raw([]), author: { login } },
    '',
    paths.map((path) => ({ path, status: 'modified', additions: 1, deletions: 0 }))
  );
const flags = (pr) => evaluate(pr, CONFIG).find((r) => r.rule === 'path_reviewers').message;

test('a PR by any author changing call checker or call rule code asks for nikhilkumar1612', () => {
  for (const file of [
    'contracts/call-checkers',
    'packages/core/src/callRules/encode.ts',
    'packages/core/src/rpc/checkerDeploy.vectors.test.ts',
    'packages/core/vectors/call-rules.json',
    'packages/ui/src/utils/ruleText.ts',
    'packages/ui/src/hooks/useRuleCheckers.tsx',
  ]) {
    assert.equal(
      flags(byAuthor('LeoFranklin015', ['README.md', file])),
      `Request review from nikhilkumar1612, it changes ${file}.`
    );
  }
});

test('a PR by nikhilkumar1612, or one not changing call checker code, does not', () => {
  assert.equal(flags(byAuthor('nikhilkumar1612', ['packages/core/src/callRules/encode.ts'])), null);
  assert.equal(
    flags(byAuthor('LeoFranklin015', ['packages/core/src/rpc/permissions.ts', 'contracts/permissions'])),
    null
  );
});

test('a call rule file renamed away still asks for nikhilkumar1612', () => {
  const moved = {
    path: 'packages/core/src/legacy/encode.ts',
    previous: 'packages/core/src/callRules/encode.ts',
    status: 'renamed',
    additions: 0,
    deletions: 0,
  };
  const pr = facts({ ...raw([]), author: { login: 'LeoFranklin015' } }, '', [moved]);
  assert.equal(flags(pr), 'Request review from nikhilkumar1612, it changes packages/core/src/callRules/encode.ts.');
  assert.equal(flags(byAuthor('LeoFranklin015', ['packages/core/src/rpc/checkerDeployX/deep.ts'])), null);
});

// The script and its config come from the base commit, so a PR cannot turn a
// rule off for itself, except the PR that adds them, which runs its own copy.
test('the PR rules step runs the base copy of the script, and the head copy only when the base has none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-rules-step-'));
  const step = stepScript(
    fileURLToPath(new URL('../../.github/workflows/pr-rules.yml', import.meta.url)),
    'Check PR rules'
  );
  fs.writeFileSync(path.join(dir, 'step.sh'), step);
  for (const side of ['base', 'head']) {
    fs.mkdirSync(path.join(dir, side, 'tools/pr-rules'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, side, 'tools/pr-rules/pr-rules.mjs'),
      `import fs from 'node:fs';\nfs.writeFileSync('ran', '${side}');\n`
    );
  }
  const ran = () => {
    fs.rmSync(path.join(dir, 'ran'), { force: true });
    spawnSync('bash', ['-e', 'step.sh'], { cwd: dir });
    return fs.existsSync(path.join(dir, 'ran')) ? fs.readFileSync(path.join(dir, 'ran'), 'utf8') : null;
  };
  assert.equal(ran(), 'base');
  fs.rmSync(path.join(dir, 'base'), { recursive: true });
  assert.equal(ran(), 'head');
  assert.match(WORKFLOW, /ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}\n\s+path: base/);
});
