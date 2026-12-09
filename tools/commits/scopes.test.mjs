import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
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
