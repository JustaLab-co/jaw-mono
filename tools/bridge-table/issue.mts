// Opens, updates or reopens the issue that asks for a review of the bridge contracts in every repo
// that pins them. The issue is done when each repo's box is ticked.
//
//   bun tools/bridge-table/issue.mts <verify.log> <previous record> <probe.log>
//
// Reads TABLE_CODE, GATE_CODE, PROBE_CODE, RUN_URL and GITHUB_SHA, and calls gh. The issue body is
// public text: it is only parsed here, and gh gets its arguments as a list, never through a shell.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { differences, readRecord } from './gate.mts';

const TITLE = 'Bridge table differs from Across or Relay';
const LIST_HEADING = 'Differences to review:';
// This issue is public, so the other two repos go by name only.
const REPOS = {
  'jaw-agent': '',
  'jaw-mono':
    ': `packages/ui/src/utils/bridgeCalls/contracts.ts` and its pinned digest in `contracts.test.ts`. For a quote that reads as unreadable, fix the reader in `packages/ui/src/utils/bridgeCalls`.',
  'jan-back-mono': '',
};
const NAMES = Object.keys(REPOS) as Repo[];
// GitHub refuses a body over 65536 characters.
const MAX_LIST = 40_000;
const MAX_LOG = 10_000;

type Repo = keyof typeof REPOS;
type Issue = { number: number; title: string; state: 'OPEN' | 'CLOSED'; body: string };
type Run = { failed: boolean; summary: string; differences: string[]; tableLog: string; probeLog: string };
// No number creates the issue, no body leaves its text alone, and reopen is the comment to reopen with.
type Plan = { number?: number; body?: string; reopen?: string };
type Review = { hasBoxes: boolean; ticked: Repo[]; listed: string[] };

// The boxes come before the first code block, so a log line that looks like one is never read.
function readReview(body: string): Review {
  const [head] = body.split('```');
  const boxes = NAMES.flatMap((repo) => {
    const mark = head.match(new RegExp(`^- \\[([ xX])\\] ${repo}\\b`, 'm'))?.[1];
    return mark ? [{ repo, ticked: mark !== ' ' }] : [];
  });
  const list = body.match(new RegExp(`^${LIST_HEADING}\\r?\\n\`\`\`\\r?\\n([^]*?)\`\`\``, 'm'))?.[1] ?? '';
  return {
    hasBoxes: boxes.length > 0,
    ticked: boxes.filter((box) => box.ticked).map((box) => box.repo),
    listed: list.split(/\r?\n/).filter(Boolean),
  };
}

const missing = (ticked: Repo[]) => NAMES.filter((repo) => !ticked.includes(repo));

// Drops the line the limit cuts through.
const cut = (text: string, max: number) => (text.length > max ? text.slice(0, max).replace(/\n[^\n]*$/, '') : text);

// Cut before it is compared: entries that did not fit would look new on every run.
const fit = (entries: string[]) => cut(entries.join('\n'), MAX_LIST).split('\n').filter(Boolean);

const block = (text: string) => ['```', text, '```'];

const withoutMatches = (log: string) =>
  log
    .split('\n')
    .filter((line) => !line.startsWith('ok  '))
    .join('\n')
    .trim();

function render(run: Run, ticked: Repo[], listed: string[]): string {
  return [
    run.summary,
    '',
    'Each repo pins its own copy of these contracts on purpose, so check each one by itself.',
    '',
    ...NAMES.map((repo) => `- [${ticked.includes(repo) ? 'x' : ' '}] ${repo}${REPOS[repo]}`),
    '',
    'Tick a box once that repo is reviewed. This issue is done when every box is ticked: closed before that, the next daily run opens it again. A new difference empties the boxes. If a source failed to load, check the source.',
    '',
    ...(listed.length ? [LIST_HEADING, ...block(listed.join('\n')), ''] : []),
    'Table differences in the last failing run (lines that matched are left out):',
    ...block(cut(withoutMatches(run.tableLog), MAX_LOG)),
    '',
    'Quotes:',
    ...block(cut(withoutMatches(run.probeLog), MAX_LOG)),
    '',
  ].join('\n');
}

function plan(issues: Issue[], run: Run): Plan | undefined {
  const ours = issues.filter((issue) => issue.title === TITLE).sort((a, b) => b.number - a.number);
  const last = ours.find((issue) => issue.state === 'OPEN') ?? ours[0];
  const review = readReview(last?.body ?? '');
  const closed = last?.state === 'CLOSED';
  const closedEarly = closed && review.hasBoxes && missing(review.ticked).length > 0;

  if (!run.failed) return closedEarly ? { number: last.number, reopen: reopenComment(review.ticked) } : undefined;
  if (!last || (closed && !closedEarly)) return { body: render(run, [], fit(run.differences)) };

  // Earlier differences stay on the list: a repo that never looked at them still has to.
  const listed = fit([...new Set([...review.listed, ...run.differences])]);
  const ticked = listed.length > review.listed.length ? [] : review.ticked;
  const body = render(run, ticked, listed);
  return { number: last.number, body, ...(closedEarly && { reopen: reopenComment(ticked) }) };
}

const reopenComment = (ticked: Repo[]) =>
  `Opened again, still to review: ${missing(ticked).join(', ')}. It stays open until every box is ticked.`;

// A route is one difference whatever its quote reads as, since that text can carry amounts.
const failedRoutes = (log: string) =>
  log
    .split('\n')
    .filter((line) => line.startsWith('FAIL '))
    .map((line) => `quote ${line.slice('FAIL '.length).split(': ')[0]}`);

const gh = (args: string[], input?: string) => execFileSync('gh', args, { encoding: 'utf8', input });

function apply({ number, body, reopen }: Plan) {
  if (number === undefined) {
    gh(['issue', 'create', '--title', TITLE, '--body-file', '-', '--assignee', 'Ghadi8'], body);
    return;
  }
  if (body !== undefined) gh(['issue', 'edit', String(number), '--body-file', '-'], body);
  if (reopen) gh(['issue', 'reopen', String(number), '--comment', reopen]);
}

if (import.meta.main) {
  const [tablePath, previousPath, probePath] = process.argv.slice(2);
  const { TABLE_CODE, GATE_CODE, PROBE_CODE, RUN_URL, GITHUB_SHA = '' } = process.env;
  // Backticks from an API's error text would close the code block they are shown in.
  const [tableLog, probeLog] = [tablePath, probePath].map((path) => readFileSync(path, 'utf8').replaceAll('`', "'"));
  const today = new Date().toISOString().slice(0, 10);
  const run: Run = {
    failed: GATE_CODE !== '0' || PROBE_CODE !== '0',
    summary: `\`bun tools/bridge-table/bridge-table.mts\` exited ${TABLE_CODE} (\`gate.mts\` ${GATE_CODE}) and \`bun tools/bridge-table/bridge-probe.mts\` exited ${PROBE_CODE} on ${today} at ${GITHUB_SHA.slice(0, 8)}. Run: ${RUN_URL}`,
    differences: [...differences(tableLog, readRecord(previousPath)), ...failedRoutes(probeLog)],
    tableLog,
    probeLog,
  };
  // Anyone can open an issue with this title, so only the workflow's own count.
  const search = `"${TITLE}" in:title author:app/github-actions sort:created-desc`;
  const found = gh(['issue', 'list', '--state', 'all', '--search', search, '--json', 'number,title,state,body']);
  const next = plan(JSON.parse(found), run);
  if (next) apply(next);
  console.log(next ? `issue ${next.number ?? 'created'}${next.reopen ? ', opened again' : ''}` : 'nothing to do');
}
