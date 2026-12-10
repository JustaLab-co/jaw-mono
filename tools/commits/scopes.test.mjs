import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stepScript } from '../ci/workflow-step.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const script = fileURLToPath(new URL('scopes.mjs', import.meta.url));
const workflows = fileURLToPath(new URL('../../.github/workflows/', import.meta.url));

test('scopes.mjs prints the scope-enum list of commitlint.config.mjs', async () => {
  const { default: config } = await import(new URL('../../commitlint.config.mjs', import.meta.url));
  const printed = execFileSync('node', [script, 'commitlint.config.mjs'], { cwd: root, encoding: 'utf8' });
  assert.deepEqual(printed.trim().split('\n'), config.rules['scope-enum'][2]);
});

// commitlint.config.mjs is the one list. A workflow that spells scopes out
// again drifts from it the first time a scope is added.
test('no workflow lists scopes of its own', () => {
  for (const file of fs.readdirSync(workflows)) {
    const text = fs.readFileSync(workflows + file, 'utf8');
    assert.doesNotMatch(text, /--scopes [a-z]/, file);
    assert.doesNotMatch(text, /scopes: \|/, file);
  }
});

// A step with no shell runs under bash -e without pipefail, as on GitHub.
test('the commits step fails when the scopes cannot be read, instead of checking with none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'commits-step-'));
  const tools = path.join(dir, 'base/tools/commits');
  fs.mkdirSync(tools, { recursive: true });
  fs.copyFileSync(script, path.join(tools, 'scopes.mjs'));
  fs.writeFileSync(path.join(tools, 'check-commits.mjs'), "import fs from 'node:fs';\nfs.writeFileSync('ran', '');\n");
  fs.writeFileSync(path.join(dir, 'step.sh'), stepScript(workflows + 'commits.yml', 'Check commit messages'));
  const run = spawnSync('bash', ['-e', 'step.sh'], { cwd: dir, encoding: 'utf8' });
  assert.notEqual(run.status, 0, run.stdout);
  assert.equal(fs.existsSync(path.join(dir, 'ran')), false, 'the check ran with no scopes');
});

// The title is checked against the base commit's scopes, as the commits are,
// so a PR cannot add a scope and pass with it in the same change.
test('the PR title step reads the scopes of the base commit, not the PR', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-title-step-'));
  const config = (scope) => `export default { rules: { 'scope-enum': [2, 'always', ['${scope}']] } };\n`;
  // The PR's merge checkout at the root, and the base and head checkouts.
  for (const [side, scope] of [
    ['.', 'head-only'],
    ['head', 'head-only'],
    ['base', 'base-only'],
  ]) {
    fs.mkdirSync(path.join(dir, side, 'tools/commits'), { recursive: true });
    fs.writeFileSync(path.join(dir, side, 'commitlint.config.mjs'), config(scope));
  }
  // Only the head has the script, as on the PR that adds it.
  for (const side of ['.', 'head']) fs.copyFileSync(script, path.join(dir, side, 'tools/commits/scopes.mjs'));
  fs.writeFileSync(path.join(dir, 'step.sh'), stepScript(workflows + 'pr-title.yml', 'Read allowed scopes'));
  const output = path.join(dir, 'output');
  const run = spawnSync('bash', ['-e', 'step.sh'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_OUTPUT: output },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fs.readFileSync(output, 'utf8'), 'list<<EOF\nbase-only\nEOF\n');
  const workflow = fs.readFileSync(workflows + 'pr-title.yml', 'utf8');
  assert.match(workflow, /ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}\n\s+path: base/);
});
