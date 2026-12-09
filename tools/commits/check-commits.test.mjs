import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RULES } from './check-commits.mjs';

const options = { scopes: ['mcp', 'agent'] };

test('header splits the scope on / \\ and , as commitlint scope-enum does', () => {
  for (const scope of ['mcp,agent', 'mcp, agent', 'mcp/agent', 'mcp\\agent']) {
    assert.equal(RULES.header(`fix(${scope}): keep the lock`, options), null, scope);
  }
});

test('header flags a scope part outside the list', () => {
  assert.match(RULES.header('fix(mcp,tla): keep the lock', options), /"tla"/);
});

test('header splits the scope like commitlint, with at most one space after a comma', () => {
  for (const subject of ['fix(mcp/ agent): x', 'fix(mcp,  agent): x', 'fix(mcp,\tagent): x']) {
    assert.notEqual(RULES.header(subject, options), null, subject);
  }
});

test('subject-max-words counts the type and scope as one word', () => {
  assert.equal(RULES['subject-max-words']('fix(mcp, agent): a b c d e f g h i'), null);
  assert.match(RULES['subject-max-words']('fix(mcp, agent): a b c d e f g h i j'), /11 words/);
});
