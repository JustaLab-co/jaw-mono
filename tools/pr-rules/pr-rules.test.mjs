import assert from 'node:assert/strict';
import { test } from 'node:test';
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
