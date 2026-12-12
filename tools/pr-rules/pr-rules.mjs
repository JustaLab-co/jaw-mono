#!/usr/bin/env node
// from ci-checks@d721340 pr-rules/pr-rules.mjs
// Checks a pull request against the rules in a JSON config: metadata, body
// text and UI screenshots. Each rule either warns or blocks, as the config
// sets it, and a rule marked owner_only applies only to PRs opened by the
// config's owner. Dependabot PRs are skipped.
//
// On a pull_request run it checks that PR, read live with gh so labels and
// reviewers added after the event count. With --replay it checks every PR a
// repo opened since a date and prints how many each rule would have flagged.
//
// Usage:
//   node pr-rules.mjs [--config <file>]
//   node pr-rules.mjs --replay <owner/repo> --since <YYYY-MM-DD> [--config <file>]
// Exit: 0 no block rule failed, 1 a block rule failed, 2 the script broke.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const FIELDS = 'number,author,isDraft,assignees,labels,reviewRequests,latestReviews,body,baseRefOid';
// Only the screenshots rule reads these, and review bodies count as comments.
// A replay fetches them one PR at a time, and only when that rule has globs,
// because a list query with them fails on GitHub's side.
const UI_FIELDS = 'comments,reviews';
// The most PRs one replay reads.
const LIMIT = 1000;
const TEMPLATE_PATHS = ['.github/PULL_REQUEST_TEMPLATE.md', '.github/pull_request_template.md'];
// gh reports Dependabot as app/dependabot, the event payload as dependabot[bot].
const SKIPPED_AUTHORS = ['app/dependabot', 'dependabot[bot]'];
// A deleted account leaves no author to check against.
const skipped = (login) => !login || SKIPPED_AUTHORS.includes(login.toLowerCase());
// Rules that read the changed files, fetched only when one of them is set.
const DIFF_RULES = ['size', 'migrations', 'screenshots', 'path_reviewers'];

// Markdown without HTML comments and fenced code blocks, so commented hints
// and pasted console output are not read as the author's text. One pass, so a
// "<!--" inside a fence or a fence inside a comment is left alone. Fences
// follow CommonMark: up to 3 spaces of indent, a backtick opener has no other
// backtick on its line, and only a bare run as long as the opener closes it.
export function prose(markdown) {
  const out = [];
  let fence = null;
  let comment = false;
  for (let line of markdown.replace(/\r\n/g, '\n').split('\n')) {
    if (comment) {
      if (!line.includes('-->')) continue;
      line = line.slice(line.indexOf('-->') + 3);
      comment = false;
    }
    if (fence !== null) {
      const close = line.match(/^ {0,3}(`+|~+)\s*$/)?.[1];
      if (close?.[0] === fence[0] && close.length >= fence.length) fence = null;
      continue;
    }
    line = line.replace(/<!--.*?-->/g, '');
    if (line.includes('<!--')) {
      line = line.slice(0, line.indexOf('<!--'));
      comment = true;
    }
    fence = line.match(/^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/)?.[1] ?? null;
    if (fence === null) out.push(line);
  }
  return out.join('\n');
}

export function headings(markdown) {
  return prose(markdown)
    .split('\n')
    .map((line) => line.match(/^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/)?.[1].toLowerCase())
    .filter(Boolean);
}

// The author's own words: prose without inline code spans or links.
const words = (markdown) =>
  prose(markdown)
    .replace(/`[^`\n]*`/g, '')
    .replace(/https?:\/\/\S+/g, '');

// A home directory, a Windows profile or a file URL. GitHub runner paths, as
// pasted from a CI log, are not anyone's machine.
const LOCAL_PATH = /(?<![\w/.-])(?:~\/|\/Users\/|\/home\/(?!runner\/)|[A-Za-z]:\\Users\\|file:\/\/)[^\s)\]"'`<>]*/g;
const DASH = /[\u2013\u2014]/;
// A dash alone in a table cell marks it empty, which is allowed. The last
// cell of a row may have no closing pipe.
const EMPTY_CELL = /\|\s*[\u2013\u2014]\s*(?=\||$)/gm;
const ENGLISH = new Set('the and of to in is that for it with as on this be are by from not or was'.split(' '));
const SPANISH = new Set(
  'el la los las de del que en y por para con una es se lo al como pero este esta sus también'.split(' ')
);
// Image URLs: a markdown image, an <img> tag, or a bare media upload link,
// which is how GitHub embeds a video, in its current or older forms.
const IMAGE =
  /!\[[^\]]*\]\((https:\/\/[^)\s]+)|<img\s[^>]*?src=["'](https:\/\/[^"']+)|(https:\/\/(?:github\.com\/user-attachments\/assets\/|github\.com\/[^/\s]+\/[^/\s]+\/assets\/|(?:private-)?user-images\.githubusercontent\.com\/)[^\s()[\]{}|&\\"'<>]+)/gi;
// A bare link ends at a space, a bracket, brace, pipe, & or backslash, so it
// can take the punctuation after it.
const TRAILING = /[.,;:!?*_~`]+$/;
// Hosted by GitHub: an upload, or an image or video file in a repo, such as
// a pr-assets branch, or in a gist. Badges and proxied images (camo) do not
// count.
// The older form, still in past PRs, is github.com/<owner>/<repo>/assets/.
const GITHUB_UPLOAD =
  /^https:\/\/(?:github\.com\/user-attachments\/|github\.com\/[^/]+\/[^/]+\/assets\/|(?:private-)?user-images\.githubusercontent\.com\/)/i;
const GITHUB_REPO_MEDIA =
  /^https:\/\/(?:github\.com\/[^/]+\/[^/]+\/(?:blob|raw)\/|(?:raw|gist)\.githubusercontent\.com\/)[^?#]+\.(?:png|jpe?g|gif|webp|mp4|mov)(?:[?#]|$)/i;

// A glob with *, **, ? and {a,b} as a RegExp over the whole path.
function globSource(glob) {
  const parts = { '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' };
  return glob.replace(/\{([^{}]*)\}|\*\*\/|\*\*|\*|\?|[.+^$()|[\]\\]/g, (m, alternatives) => {
    if (alternatives !== undefined) return `(?:${alternatives.split(',').map(globSource).join('|')})`;
    return parts[m] ?? `\\${m}`;
  });
}
const globToRegExp = (glob) => new RegExp(`^${globSource(glob)}$`);

function matchesAny(globs) {
  const patterns = globs.map(globToRegExp);
  return (path) => patterns.some((p) => p.test(path));
}

// Each rule gets the PR and its own options from the config, and returns why
// the PR breaks it, or null when it does not.
export const RULES = {
  assignee: (pr) => (pr.assignees.includes(pr.author) ? null : `Assign the PR to its author, ${pr.author}.`),

  // An empty any_of accepts any label.
  labels: (pr, { any_of: anyOf = [] }) => {
    if (anyOf.length === 0) return pr.labels.length > 0 ? null : 'Add at least one label.';
    return pr.labels.some((l) => anyOf.includes(l)) ? null : `Add one of these labels: ${anyOf.join(', ')}.`;
  },

  // A reviewer counts once requested or once they reviewed, since GitHub drops
  // the request when the review lands. Drafts are not ready for review yet.
  // GitHub does not let authors review their own PR, so the author is skipped.
  reviewers: (pr, { required = [] }) => {
    if (pr.draft) return null;
    const missing = required.filter((login) => ![pr.author, ...pr.reviewers].includes(login.toLowerCase()));
    return missing.length === 0 ? null : `Request review from ${missing.join(' and ')}.`;
  },

  // Like reviewers, for a login that must review any PR changing a file that
  // matches one of its globs, such as an owner of a sensitive module. A file
  // renamed out of those paths counts by its old path.
  path_reviewers: (pr, { paths = {} }) => {
    if (pr.draft) return null;
    const changed = pr.diff.flatMap((f) => (f.previous ? [f.path, f.previous] : [f.path]));
    const missing = [];
    for (const [login, globs] of Object.entries(paths)) {
      if ([pr.author, ...pr.reviewers].includes(login.toLowerCase())) continue;
      const file = changed.find(matchesAny(globs));
      if (file) missing.push(`Request review from ${login}, it changes ${file}.`);
    }
    return missing.length === 0 ? null : missing.join(' ');
  },

  // Every template heading must appear in the body, in the template's order.
  // Extra headings in between are fine. No template on the base, no rule.
  template: (pr) => {
    if (pr.template === null) return null;
    const body = headings(pr.body);
    let from = 0;
    const missing = headings(pr.template).filter((heading) => {
      const at = body.indexOf(heading, from);
      if (at === -1) return true;
      from = at + 1;
      return false;
    });
    return missing.length === 0
      ? null
      : `The body is missing these template headings, in this order: ${missing.join(', ')}.`;
  },

  // Checks the whole body, code blocks included: a pasted log leaks a path too.
  local_paths: (pr) => {
    const found = [...new Set(pr.body.match(LOCAL_PATH))];
    return found.length === 0
      ? null
      : `The body has paths from a local machine: ${found.slice(0, 3).join(', ')}. Upload the file to the PR or drop the path.`;
  },

  dashes: (pr) => {
    const lines = words(pr.body)
      .split('\n')
      .filter((line) => DASH.test(line.replace(EMPTY_CELL, '|')));
    if (lines.length === 0) return null;
    return `${lines.length} line(s) of the body use an em or en dash, the first: "${lines[0].trim().slice(0, 80)}". Rewrite them with a comma, colon or period.`;
  },

  // A stopword count, so it only tells English from Spanish, and only warns.
  english: (pr) => {
    const tokens =
      words(pr.body)
        .toLowerCase()
        .match(/\p{L}+/gu) ?? [];
    const english = tokens.filter((t) => ENGLISH.has(t)).length;
    const spanish = tokens.filter((t) => SPANISH.has(t)).length;
    if (spanish < 5 || spanish <= english) return null;
    return `The body reads as Spanish (${spanish} Spanish and ${english} English stopwords). Write it in English.`;
  },

  // A PR that changes a file matching the UI globs needs before and after
  // screenshots uploaded to GitHub, unless it carries the skip label. A glob
  // starting with ! leaves out the files it matches, such as tests.
  screenshots: (pr, { globs = [], min_images: minImages = 2, skip_label: skipLabel = 'no-screenshots-needed' }) => {
    if (pr.labels.includes(skipLabel)) return null;
    const include = globs.filter((g) => !g.startsWith('!')).map(globToRegExp);
    const exclude = globs.filter((g) => g.startsWith('!')).map((g) => globToRegExp(g.slice(1)));
    const ui = pr.files.filter((file) => include.some((p) => p.test(file)) && !exclude.some((p) => p.test(file)));
    if (ui.length === 0) return null;
    const urls = [pr.body, ...pr.comments].flatMap((text) =>
      [...prose(text).matchAll(IMAGE)].map((m) => m[1] ?? m[2] ?? m[3].replace(TRAILING, ''))
    );
    const images = new Set(urls.filter((url) => GITHUB_UPLOAD.test(url) || GITHUB_REPO_MEDIA.test(url))).size;
    if (images >= minImages) return null;
    const more = ui.length > 1 ? ` and ${ui.length - 1} more` : '';
    return `It changes UI files (${ui[0]}${more}) and the body and comments have ${images} image(s) hosted on GitHub, ${minImages} needed. Add before and after screenshots, or label it ${skipLabel}.`;
  },

  // Added plus deleted lines in files no exclude glob matches, such as tests,
  // generated files, lockfiles, snapshots and migration meta.
  size: (pr, { max_lines: maxLines = 400, exclude = [] }) => {
    const excluded = matchesAny(exclude);
    const counted = pr.diff
      .filter((f) => !excluded(f.path))
      .map((f) => ({ path: f.path, lines: f.additions + f.deletions }));
    const total = counted.reduce((sum, f) => sum + f.lines, 0);
    if (total <= maxLines) return null;
    const largest = counted
      .sort((a, b) => b.lines - a.lines)
      .slice(0, 3)
      .map((f) => `${f.path} (${f.lines})`);
    return `It changes ${total} lines outside the excluded files, over ${maxLines}. Largest: ${largest.join(', ')}. Split it, or say in the description why it cannot be split.`;
  },

  // New migration files only: a renamed one is a renumber, not a new migration.
  migrations: (pr, { max = 1, globs = [] }) => {
    const migration = matchesAny(globs);
    const added = pr.diff.filter((f) => f.status === 'added' && migration(f.path)).map((f) => f.path);
    return added.length <= max
      ? null
      : `It adds ${added.length} migrations, ${max} allowed per PR: ${added.join(', ')}.`;
  },
};

// The fields the rules read, from one PR of `gh pr view` or `gh pr list`.
// Team review requests have no login and are left out, and so are dismissed
// reviews: GitHub keeps one in latestReviews with state DISMISSED until the
// reviewer is requested again, which moves them to reviewRequests. A comment
// after the dismissal replaces it in latestReviews, so the newest verdict of
// each reviewer comes from the full reviews list, when the call fetched it.
// Only an approval or a change request clears a dismissal: a comment, even
// one answering a new request, ends that request and leaves it standing, and
// a draft review, which GitHub returns to its own author, is not a verdict.
// `diff` holds the changed files when a rule reads them, from changedFiles below.
export function facts(raw, template, diff = []) {
  const login = (user) => user?.login?.toLowerCase();
  const verdict = (r) => ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state);
  const verdicts = new Map((raw.reviews ?? []).filter(verdict).map((r) => [login(r.author), r.state]));
  const reviews = raw.latestReviews.filter(
    (r) => r.state !== 'DISMISSED' && verdicts.get(login(r.author)) !== 'DISMISSED'
  );
  return {
    number: raw.number,
    author: login(raw.author),
    draft: raw.isDraft,
    body: raw.body ?? '',
    assignees: raw.assignees.map(login),
    labels: raw.labels.map((l) => l.name),
    reviewers: [...raw.reviewRequests, ...reviews.map((r) => r.author)].map(login).filter(Boolean),
    files: diff.map((f) => f.path),
    comments: [...(raw.comments ?? []), ...(raw.reviews ?? [])].map((c) => c.body ?? ''),
    template,
    diff,
  };
}

// The rules that apply to this PR, each with its result: a message, or null.
export function evaluate(pr, config) {
  if (skipped(pr.author)) return [];
  const owner = config.owner.toLowerCase();
  return Object.entries(config.rules)
    .filter(([, options]) => !options.owner_only || pr.author === owner)
    .map(([rule, options]) => ({ rule, mode: options.mode, message: RULES[rule](pr, options) }));
}

function loadConfig(path) {
  const config = JSON.parse(fs.readFileSync(path, 'utf8'));
  for (const [rule, options] of Object.entries(config.rules)) {
    if (!RULES[rule]) throw new Error(`Unknown rule "${rule}" in ${path}.`);
    if (options.mode !== 'warn' && options.mode !== 'block')
      throw new Error(`Rule "${rule}" has mode "${options.mode}", expected warn or block.`);
    for (const key of ['exclude', 'globs']) {
      const list = options[key];
      if (list !== undefined && !(Array.isArray(list) && list.every((g) => typeof g === 'string')))
        throw new Error(`Rule "${rule}" option "${key}" must be a list of globs.`);
    }
    for (const key of ['max', 'max_lines']) {
      if (options[key] !== undefined && !(Number.isInteger(options[key]) && options[key] >= 0))
        throw new Error(`Rule "${rule}" option "${key}" must be a whole number.`);
    }
  }
  const paths = config.rules.path_reviewers?.paths;
  const globLists =
    paths?.constructor === Object &&
    Object.values(paths).every((list) => Array.isArray(list) && list.every((g) => typeof g === 'string'));
  if (config.rules.path_reviewers && !globLists)
    throw new Error('Rule "path_reviewers" needs paths, each login with a list of globs.');
  if (config.rules.migrations && !config.rules.migrations.globs?.length)
    throw new Error('Rule "migrations" needs a globs list, or it never flags.');
  return config;
}

// GitHub answers a heavy query with a 5xx now and then, so one retry.
function gh(...args) {
  const run = () =>
    execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 << 20 });
  try {
    return run();
  } catch (error) {
    if (!/HTTP 5\d\d/.test(error.stderr)) throw error;
    return run();
  }
}

// The PR template as it was on the PR's base commit, null when it had none.
const templates = new Map();
function templateAt(repo, sha) {
  if (templates.has(sha)) return templates.get(sha);
  let text = null;
  for (const path of TEMPLATE_PATHS) {
    try {
      text = Buffer.from(gh('api', `repos/${repo}/contents/${path}?ref=${sha}`, '--jq', '.content'), 'base64').toString(
        'utf8'
      );
      break;
    } catch (error) {
      if (!/HTTP 404/.test(error.stderr)) throw error;
    }
  }
  templates.set(sha, text);
  return text;
}

// Every changed file with its status and line counts. gh pr view stops at 100
// files; the REST list pages up to GitHub's limit of 3000.
function changedFiles(config, repo, number) {
  if (!DIFF_RULES.some((rule) => rule in config.rules)) return [];
  const out = gh(
    'api',
    '--paginate',
    `repos/${repo}/pulls/${number}/files?per_page=100`,
    '--jq',
    '.[] | {path: .filename, previous: .previous_filename, status, additions, deletions}'
  );
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function check(config) {
  const repo = process.env.GITHUB_REPOSITORY;
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  if (!event.pull_request) throw new Error('The event has no pull_request; run this on pull_request events.');
  const { number } = event.pull_request;
  const raw = JSON.parse(gh('pr', 'view', String(number), '-R', repo, '--json', `${FIELDS},${UI_FIELDS}`));
  const diff = skipped(raw.author?.login) ? [] : changedFiles(config, repo, number);
  const results = evaluate(facts(raw, templateAt(repo, raw.baseRefOid), diff), config);

  const rows = results.map(({ rule, mode, message }) => {
    // Messages quote the body, so escape what the runner reads as a command.
    const escaped = message?.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
    if (message) console.log(`::${mode === 'block' ? 'error' : 'warning'} title=PR rules: ${rule}::${escaped}`);
    return `| ${rule} | ${mode} | ${(message ?? 'ok').replace(/\|/g, '\\|')} |`;
  });
  if (process.env.GITHUB_STEP_SUMMARY && rows.length > 0) {
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      ['### PR rules', '', '| Rule | Mode | Result |', '|---|---|---|', ...rows, ''].join('\n')
    );
  }
  console.log(`Checked #${number}: ${results.filter((r) => r.message).length} of ${results.length} rules flagged.`);
  return results.some((r) => r.message && r.mode === 'block') ? 1 : 0;
}

function replay(config, repo, since) {
  const prs = JSON.parse(
    gh(
      'pr',
      'list',
      '-R',
      repo,
      '--state',
      'all',
      '--search',
      `created:>=${since}`,
      '--limit',
      String(LIMIT),
      '--json',
      FIELDS
    )
  );
  const counts = Object.fromEntries(Object.keys(config.rules).map((rule) => [rule, { checked: 0, flagged: [] }]));
  for (const listed of prs) {
    const extra =
      config.rules.screenshots?.globs?.length && !SKIPPED_AUTHORS.includes(listed.author?.login)
        ? JSON.parse(gh('pr', 'view', String(listed.number), '-R', repo, '--json', UI_FIELDS))
        : {};
    const raw = { ...listed, ...extra };
    const diff = skipped(raw.author?.login) ? [] : changedFiles(config, repo, raw.number);
    for (const { rule, message } of evaluate(facts(raw, templateAt(repo, raw.baseRefOid), diff), config)) {
      counts[rule].checked += 1;
      if (message) counts[rule].flagged.push(`#${raw.number}`);
    }
  }
  console.log(`### PR rules replay: ${repo}, ${prs.length} PRs created since ${since}\n`);
  if (prs.length === LIMIT)
    console.log(`gh stopped at ${LIMIT} PRs, so older ones are missing. Pick a later --since.\n`);
  console.log('| Rule | Mode | Checked | Flagged | PRs |\n|---|---|---|---|---|');
  for (const [rule, { checked, flagged }] of Object.entries(counts)) {
    console.log(`| ${rule} | ${config.rules[rule].mode} | ${checked} | ${flagged.length} | ${flagged.join(' ')} |`);
  }
  return 0;
}

function main() {
  const { values } = parseArgs({
    options: {
      config: { type: 'string', default: fileURLToPath(new URL('config.json', import.meta.url)) },
      replay: { type: 'string' },
      since: { type: 'string' },
    },
  });
  const config = loadConfig(values.config);
  if (values.replay === undefined) return check(config);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(values.since ?? '')) throw new Error('--replay needs --since YYYY-MM-DD.');
  return replay(config, values.replay, values.since);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`pr-rules: ${error.stderr || error.message}`);
    process.exitCode = 2;
  }
}
