import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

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

// The run block of a workflow step, read as text so the test needs no YAML
// parser.
function stepScript(file, name) {
  const lines = fs.readFileSync(workflows + file, 'utf8').split('\n');
  const start = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  const run = lines.findIndex((l, i) => i > start && l.trim() === 'run: |');
  const indent = lines[run + 1].search(/\S/);
  const body = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  return body.join('\n');
}

// A step with no shell runs under bash -e without pipefail, as on GitHub.
test('the commits step fails when the scopes cannot be read, instead of checking with none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'commits-step-'));
  const tools = path.join(dir, 'base/tools/commits');
  fs.mkdirSync(tools, { recursive: true });
  fs.copyFileSync(script, path.join(tools, 'scopes.mjs'));
  fs.writeFileSync(path.join(tools, 'check-commits.mjs'), "import fs from 'node:fs';\nfs.writeFileSync('ran', '');\n");
  fs.writeFileSync(path.join(dir, 'step.sh'), stepScript('commits.yml', 'Check commit messages'));
  const run = spawnSync('bash', ['-e', 'step.sh'], { cwd: dir, encoding: 'utf8' });
  assert.notEqual(run.status, 0, run.stdout);
  assert.equal(fs.existsSync(path.join(dir, 'ran')), false, 'the check ran with no scopes');
});
