#!/usr/bin/env node
// from ci-checks@d721340 commits/check-commits.mjs
// Checks the commit messages of a pull request that the owner wrote: a
// conventional header, at most 10 words in the subject, no body, and no AI
// attribution. Commits by anyone else, and merge commits, are not checked. A
// commit with no linked GitHub user is checked for AI attribution only.
// Every rule warns unless it is named in --block.
//
// On a pull_request run it reads the PR's commits with gh. With --replay it
// reads the owner's commits on a branch since a date and prints how many each
// rule would have flagged.
//
// Usage:
//   node check-commits.mjs --owner <login> [--scopes a,b] [--types a,b] [--block rule,rule]
//   node check-commits.mjs --replay <owner/repo> --since <YYYY-MM-DD> [--ref <branch>] --owner <login>
// Exit: 0 no block rule failed, 1 a block rule failed, 2 the script broke.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const TYPES = ['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert'];
const MAX_WORDS = 10;
// Tool names that are not also people's names. Cursor is one, so only its
// agent's name counts.
const AI_NAMES = /\b(claude|anthropic|copilot|chatgpt|openai|gemini|codex|cursor ?agent)\b/i;
const GENERATED = new RegExp(`generated (with|by)\\b.*${AI_NAMES.source}`, 'i');
// Co-authored-by, Generated-by, Assisted-by and the like. The name is what
// counts, so a person's sign-off with a vendor email is not flagged.
const BY_TRAILER = /^[\w-]+-by\s*:([^<]*)/i;
const SESSION_TRAILER = /^[\w-]+-session\s*:/i;
// One JSON line per commit, for both the PR and the branch endpoints.
const JQ = '.[] | {sha, message: .commit.message, author: .author.login, parents: (.parents | length)}';

const lines = (message) => message.replace(/\r\n/g, '\n').split('\n');

// Each rule gets one commit message and the options, and returns why the
// message breaks it, or null when it does not.
export const RULES = {
  header: (message, { types = TYPES, scopes = [] }) => {
    const match = lines(message)[0].match(/^(\w+)(?:\(([^()]+)\))?!?: (\S.*)$/);
    if (!match) return 'The subject is not "type(scope): description".';
    const [, type, scope, description] = match;
    if (!types.includes(type)) return `The type "${type}" is not one of ${types.join(', ')}.`;
    // Each part of a scope such as "mcp,agent" or "mcp/agent" must be listed,
    // as commitlint's scope-enum reads it.
    const unknown = scope?.split(/\/|\\|, ?/).find((part) => scopes.length > 0 && !scopes.includes(part));
    if (unknown !== undefined) return `The scope "${unknown}" is not one of ${scopes.join(', ')}.`;
    // An acronym such as API, I/O, C++, C#, E2E, X.509, T-SQL, R&D or U.S. may
    // open the description; A and I as words, as in "I'm" or "A, b", may not.
    if (/^[A-Z][a-z]|^[A-Z](?![A-Z0-9/+#&_-]|\.[A-Z0-9])/.test(description))
      return 'The description starts with a capital letter.';
    if (description.endsWith('.')) return 'The description ends with a period.';
    return null;
  },

  // The type and scope count as a word. The " (#12)" GitHub appends to a
  // squash commit does not.
  'subject-max-words': (message) => {
    const words = lines(message)[0]
      .replace(/\s+\(#\d+\)$/, '')
      .replace(/^\w+\([^()]*\)(!?): /, 'type$1: ')
      .split(/\s+/)
      .filter(Boolean).length;
    return words > MAX_WORDS ? `The subject has ${words} words; the limit is ${MAX_WORDS}.` : null;
  },

  // Trailers count as body too.
  'body-empty': (message) =>
    lines(message)
      .slice(1)
      .some((l) => l.trim())
      ? 'The message has a body.'
      : null,

  // A session link anywhere; in the body, a *-by trailer naming a tool, a
  // *-Session trailer, or a "Generated with" line naming a tool.
  'ai-attribution': (message) => {
    const [subject, ...body] = lines(message);
    const hit =
      [subject, ...body].find((l) => l.includes('claude.ai/code/session_')) ??
      body.find((l) => {
        const line = l.trim();
        return SESSION_TRAILER.test(line) || AI_NAMES.test(line.match(BY_TRAILER)?.[1] ?? '') || GENERATED.test(line);
      });
    return hit === undefined ? null : `AI attribution or a session link: "${hit.trim()}".`;
  },
};

// The rules that apply to one commit from the gh output, with their results.
// An empty list means the commit is not checked. A commit whose email is not
// linked to an account has no author, so only ai-attribution runs on it.
export function evaluate(commit, options) {
  if (commit.parents > 1) return [];
  const unlinked = !commit.author;
  if (!unlinked && commit.author.toLowerCase() !== options.owner.toLowerCase()) return [];
  const rules = unlinked ? ['ai-attribution'] : Object.keys(RULES);
  return rules.map((rule) => ({
    rule,
    mode: options.block.includes(rule) ? 'block' : 'warn',
    message: RULES[rule](commit.message, options),
  }));
}

const gh = (...args) =>
  execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 << 20 });

const commitsAt = (endpoint) =>
  gh('api', '--paginate', endpoint, '--jq', JQ)
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

const subjectOf = (commit) => lines(commit.message)[0];
// Messages quote the commit, so escape what the runner reads as a command.
const escape = (text) => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

function check(options) {
  const repo = process.env.GITHUB_REPOSITORY;
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  if (!event.pull_request) throw new Error('The event has no pull_request; run this on pull_request events.');
  const { number } = event.pull_request;
  const commits = commitsAt(`repos/${repo}/pulls/${number}/commits`);

  const rows = [];
  let checked = 0;
  let blocked = false;
  for (const commit of commits) {
    if (!commit.author) {
      const note = `${commit.sha.slice(0, 7)} has no linked GitHub user, so only ai-attribution is checked.`;
      console.log(`::warning title=Commits: unlinked author::${note}`);
    }
    const results = evaluate(commit, options);
    if (results.length > 0) checked += 1;
    for (const { rule, mode, message } of results.filter((r) => r.message)) {
      const sha = commit.sha.slice(0, 7);
      console.log(
        `::${mode === 'block' ? 'error' : 'warning'} title=Commits: ${rule}::${escape(`${sha} ${subjectOf(commit)}: ${message}`)}`
      );
      rows.push(`| ${sha} | ${rule} | ${mode} | ${message.replace(/\|/g, '\\|')} |`);
      blocked ||= mode === 'block';
    }
  }
  if (process.env.GITHUB_STEP_SUMMARY && rows.length > 0) {
    const table = ['### Commits', '', '| Commit | Rule | Mode | Result |', '|---|---|---|---|', ...rows, ''];
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, table.join('\n'));
  }
  if (checked === 0 && commits.length > 0) {
    console.log(`::notice title=Commits::No commit in #${number} is by ${options.owner}, so none was checked.`);
  }
  console.log(`Checked ${checked} of ${commits.length} commits in #${number}: ${rows.length} findings.`);
  return blocked ? 1 : 0;
}

function replay(options, repo, since, ref) {
  const query = new URLSearchParams({ author: options.owner, since: `${since}T00:00:00Z`, per_page: '100' });
  if (ref) query.set('sha', ref);
  const commits = commitsAt(`repos/${repo}/commits?${query}`);
  const flagged = Object.fromEntries(Object.keys(RULES).map((rule) => [rule, []]));
  let checked = 0;
  for (const commit of commits) {
    const results = evaluate(commit, options);
    if (results.length > 0) checked += 1;
    for (const { rule } of results.filter((r) => r.message)) flagged[rule].push(commit.sha.slice(0, 7));
  }
  console.log(
    `### Commits replay: ${repo} ${ref ?? 'default branch'}, ${checked} commits by ${options.owner} since ${since}\n`
  );
  console.log('| Rule | Flagged | Commits |\n|---|---|---|');
  for (const [rule, shas] of Object.entries(flagged)) console.log(`| ${rule} | ${shas.length} | ${shas.join(' ')} |`);
  return 0;
}

function main() {
  const { values } = parseArgs({
    options: {
      owner: { type: 'string' },
      scopes: { type: 'string', default: '' },
      types: { type: 'string', default: TYPES.join(',') },
      block: { type: 'string', default: '' },
      replay: { type: 'string' },
      since: { type: 'string' },
      ref: { type: 'string' },
    },
  });
  if (!values.owner) throw new Error('--owner is required.');
  const list = (text) =>
    text
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  const options = {
    owner: values.owner,
    scopes: list(values.scopes),
    types: list(values.types),
    block: list(values.block),
  };
  const unknown = options.block.filter((rule) => !RULES[rule]);
  if (unknown.length > 0) throw new Error(`Unknown rule in --block: ${unknown.join(', ')}.`);
  if (values.replay === undefined) return check(options);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(values.since ?? '')) throw new Error('--replay needs --since YYYY-MM-DD.');
  return replay(options, values.replay, values.since, values.ref);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`check-commits: ${error.stderr || error.message}`);
    process.exitCode = 2;
  }
}
