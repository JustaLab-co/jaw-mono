import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RULES, evaluate } from './check-commits.mjs';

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

const owner = { owner: 'mariano-aguero', scopes: [], block: ['ai-attribution'] };
const trailer = 'fix: keep the lock\n\nCo-Authored-By: Copilot <copilot@github.com>';

// The API leaves the author null when the commit email is not linked to an
// account, so who wrote it is unknown and the blocking rule still runs.
test('a commit with no linked author still runs the blocking ai-attribution rule', () => {
  const results = evaluate({ author: null, parents: 1, message: trailer }, owner);
  assert.deepEqual(
    results.map(({ rule, mode }) => [rule, mode]),
    [['ai-attribution', 'block']]
  );
  assert.match(results[0].message, /Co-Authored-By/);
});

test('a teammate commit and a merge commit are not checked', () => {
  assert.deepEqual(evaluate({ author: 'Ghadi8', parents: 1, message: trailer }, owner), []);
  assert.deepEqual(evaluate({ author: null, parents: 2, message: trailer }, owner), []);
});
