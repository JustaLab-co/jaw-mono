import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TITLE = 'Bridge table differs from Across or Relay';
const PERIPHERY =
  'DIFF 1 across.periphery pinned=0x97CCDBea4632140639aD5eA9b944aa034eb15fD4 live=0x4E9eF0a5fe749079Dd11e68AAd5d75FCcfaAf9Af';
const ROUTER = 'DIFF 56 relay.erc20Routers pinned=2 live=3 added=[0xabc] dropped=[]';
const SOLVER = 'DIFF 137 relay.solvers pinned=12 live=11 added=[] dropped=[0xdef]';
const QUOTE = 'FAIL across USDC Base -> USDC Arbitrum: "undefined"';
const NO_BOXES = 'Table differences:\n```\nDIFF 1 across.periphery pinned=0x1 live=0x2\n```\n';

type Issue = { number: number; title: string; state: 'OPEN' | 'CLOSED'; body: string };
type Day = { table?: string[]; probe?: string[]; previous?: string[]; error?: string };

const table = (diffs: string[], error?: string) =>
  ['ok   8453 across.spokePool pinned=0x1 live=0x1', ...diffs, '', error ?? `${diffs.length} difference(s)`].join('\n');

// Stands in for GitHub: answers the list with saved issues and records every other call.
const FAKE_GH = `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[1] === 'list') console.log(readFileSync(process.env.FAKE + '/issues.json', 'utf8'));
else {
  const body = args.includes('--body-file') ? readFileSync(0, 'utf8') : undefined;
  appendFileSync(process.env.FAKE + '/calls.jsonl', JSON.stringify({ args, body }) + '\\n');
}
`;

function runDay(issues: Issue[], { table: diffs = [], probe = [], previous = [], error }: Day) {
  const dir = mkdtempSync(join(tmpdir(), 'issue-'));
  const path = (name: string) => join(dir, name);
  writeFileSync(path('gh'), FAKE_GH);
  chmodSync(path('gh'), 0o755);
  writeFileSync(path('issues.json'), JSON.stringify(issues));
  writeFileSync(path('verify.log'), table(diffs, error));
  writeFileSync(path('previous.txt'), previous.join('\n'));
  writeFileSync(path('probe.log'), [...probe, '', `${probe.length} unreadable, 0 skipped`].join('\n'));
  const tableFails = diffs.length > 0 || error !== undefined;
  const { exitCode, stderr } = Bun.spawnSync(
    ['bun', join(import.meta.dir, 'issue.mts'), path('verify.log'), path('previous.txt'), path('probe.log')],
    {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        FAKE: dir,
        TABLE_CODE: tableFails ? '1' : '0',
        GATE_CODE: tableFails ? '1' : '0',
        PROBE_CODE: probe.length ? '1' : '0',
        RUN_URL: 'https://github.com/JustaLab-co/jaw-mono/actions/runs/1',
        GITHUB_SHA: '0123456789abcdef',
      },
    }
  );
  expect(stderr.toString()).toBe('');
  expect(exitCode).toBe(0);
  if (!existsSync(path('calls.jsonl'))) return [];
  const calls = readFileSync(path('calls.jsonl'), 'utf8').trim().split('\n');
  return calls.map((call): { args: string[]; body?: string } => JSON.parse(call));
}

const issue = (body: string, state: Issue['state'] = 'OPEN', number = 7): Issue => ({
  number,
  title: TITLE,
  state,
  body,
});
const opened = (day: Day) => runDay([], day)[0].body ?? '';
const tick = (body: string, ...repos: string[]) =>
  repos.reduce((text, repo) => text.replace(`- [ ] ${repo}`, `- [x] ${repo}`), body);
const tickAll = (body: string) => tick(body, 'jaw-agent', 'jaw-mono', 'jan-back-mono');
const boxes = (body = '') => body.match(/^- \[.\] [\w-]+/gm);
const EMPTY = ['- [ ] jaw-agent', '- [ ] jaw-mono', '- [ ] jan-back-mono'];

describe('the issue text', () => {
  test('a first difference opens an issue with three empty boxes', () => {
    const calls = runDay([], { table: [PERIPHERY] });
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(['issue', 'create', '--title', TITLE, '--body-file', '-', '--assignee', 'Ghadi8']);
    expect(boxes(calls[0].body)).toEqual(EMPTY);
    expect(calls[0].body).toContain(PERIPHERY);
    expect(calls[0].body).toContain('Each repo pins its own copy of these contracts on purpose');
  });

  test('only jaw-mono names a file, the other two are a bare name', () => {
    const lines = opened({ table: [PERIPHERY] }).split('\n');
    expect(lines).toContain('- [ ] jaw-agent');
    expect(lines).toContain('- [ ] jan-back-mono');
    expect(lines.filter((line) => line.includes('packages/'))).toEqual([
      expect.stringMatching(/^- \[ \] jaw-mono: `packages\/ui\/src\/utils\/bridgeCalls\/contracts\.ts`/),
    ]);
  });

  test('leaves out the lines that matched', () => {
    expect(opened({ table: [PERIPHERY] })).not.toContain('ok   8453');
  });

  test('stays under the size GitHub accepts', () => {
    const many = Array.from({ length: 900 }, (_, i) => PERIPHERY.replace('DIFF 1 ', `DIFF ${i} `));
    expect(opened({ table: many, probe: many.map(() => QUOTE) }).length).toBeLessThan(65_536);
  });
});

describe('a run on an open issue', () => {
  test('keeps the ticks when the difference is the same', () => {
    const body = tick(opened({ table: [PERIPHERY] }), 'jaw-mono');
    const [edit, ...rest] = runDay([issue(body)], { table: [PERIPHERY] });
    expect(edit.args).toEqual(['issue', 'edit', '7', '--body-file', '-']);
    expect(boxes(edit.body)).toEqual(['- [ ] jaw-agent', '- [x] jaw-mono', '- [ ] jan-back-mono']);
    expect(rest).toEqual([]);
  });

  test('keeps ticks saved by the web editor, with CRLF line ends and a capital X', () => {
    const body = tick(opened({ table: [PERIPHERY] }), 'jaw-agent')
      .replace('[x]', '[X]')
      .replaceAll('\n', '\r\n');
    expect(boxes(runDay([issue(body)], { table: [PERIPHERY] })[0].body)?.[0]).toBe('- [x] jaw-agent');
  });

  test('empties the boxes on a new difference and keeps the earlier one on the list', () => {
    const body = tick(opened({ table: [PERIPHERY] }), 'jaw-mono');
    const [edit] = runDay([issue(body)], { table: [ROUTER] });
    expect(boxes(edit.body)).toEqual(EMPTY);
    expect(edit.body).toContain(PERIPHERY.slice('DIFF '.length));
    expect(edit.body).toContain('56 relay.erc20Routers added 0xabc');
  });

  test('empties the boxes when a contract moves a second time', () => {
    const body = tick(opened({ table: [PERIPHERY] }), 'jaw-mono');
    const movedAgain = PERIPHERY.replace('live=0x4E9e', 'live=0x5555');
    expect(boxes(runDay([issue(body)], { table: [movedAgain] })[0].body)).toEqual(EMPTY);
  });

  test('keeps the ticks when a difference goes away and comes back', () => {
    const body = tick(opened({ table: [PERIPHERY, ROUTER] }), 'jaw-agent');
    const less = runDay([issue(body)], { table: [ROUTER] })[0].body ?? '';
    const back = runDay([issue(less)], { table: [PERIPHERY, ROUTER] })[0].body;
    expect(boxes(back)?.[0]).toBe('- [x] jaw-agent');
  });

  test('counts a route that stops reading as new, but not a change in what it reads as', () => {
    const body = tick(opened({ probe: [QUOTE] }), 'jaw-agent');
    const sameRoute = runDay([issue(body)], { probe: [QUOTE.replace('"undefined"', '2 orders in 3 calls')] });
    expect(boxes(sameRoute[0].body)?.[0]).toBe('- [x] jaw-agent');
    const newRoute = runDay([issue(body)], { probe: [QUOTE, QUOTE.replace('Arbitrum', 'Ink')] });
    expect(boxes(newRoute[0].body)).toEqual(EMPTY);
  });

  test('ignores a solver seen for the first time and counts it on the second run', () => {
    const body = tick(opened({ table: [PERIPHERY] }), 'jaw-agent');
    const first = runDay([issue(body)], { table: [PERIPHERY, SOLVER] });
    expect(boxes(first[0].body)?.[0]).toBe('- [x] jaw-agent');
    const second = runDay([issue(body)], { table: [PERIPHERY, SOLVER], previous: [SOLVER] });
    expect(boxes(second[0].body)).toEqual(EMPTY);
  });

  test('keeps the ticks when a source failed to load', () => {
    const body = tick(opened({ table: [PERIPHERY] }), 'jaw-agent');
    const [edit] = runDay([issue(body)], { error: 'error: https://api.relay.link/chains answered 503' });
    expect(boxes(edit.body)?.[0]).toBe('- [x] jaw-agent');
    expect(edit.body).toContain('answered 503');
  });

  test('keeps the ticks when the list is too long to fit in the issue', () => {
    const many = Array.from({ length: 900 }, (_, i) => PERIPHERY.replace('DIFF 1 ', `DIFF ${i} `));
    const body = tick(opened({ table: many }), 'jaw-agent');
    expect(boxes(runDay([issue(body)], { table: many })[0].body)?.[0]).toBe('- [x] jaw-agent');
  });

  test('adds the boxes to an old issue without them', () => {
    expect(boxes(runDay([issue(NO_BOXES)], { table: [PERIPHERY] })[0].body)).toEqual(EMPTY);
  });

  test('is left alone on a green day', () => {
    expect(runDay([issue(opened({ table: [PERIPHERY] }))], {})).toEqual([]);
  });
});

describe('a closed issue', () => {
  const pending = tick(opened({ table: [PERIPHERY] }), 'jaw-mono');
  const reopen = (still: string) => [
    'issue',
    'reopen',
    '7',
    '--comment',
    `Opened again, still to review: ${still}. It stays open until every box is ticked.`,
  ];

  test('with an empty box is opened again on a green day, its text untouched', () => {
    expect(runDay([issue(pending, 'CLOSED')], {})).toEqual([{ args: reopen('jaw-agent, jan-back-mono') }]);
  });

  test('with an empty box is updated and opened again on a failing day, instead of a second issue', () => {
    const [edit, open, ...rest] = runDay([issue(pending, 'CLOSED')], { table: [PERIPHERY] });
    expect(boxes(edit.body)).toEqual(['- [ ] jaw-agent', '- [x] jaw-mono', '- [ ] jan-back-mono']);
    expect(open.args).toEqual(reopen('jaw-agent, jan-back-mono'));
    expect(rest).toEqual([]);
  });

  test('with every box ticked stays closed, and the next difference opens a new issue', () => {
    const done = issue(tickAll(pending), 'CLOSED');
    expect(runDay([done], {})).toEqual([]);
    const calls = runDay([done], { table: [ROUTER] });
    expect(calls.map((call) => call.args[1])).toEqual(['create']);
    expect(boxes(calls[0].body)).toEqual(EMPTY);
    expect(calls[0].body).not.toContain(PERIPHERY.slice('DIFF '.length));
  });

  test('from before the boxes stays closed', () => {
    expect(runDay([issue(NO_BOXES, 'CLOSED')], {})).toEqual([]);
    expect(runDay([issue(NO_BOXES, 'CLOSED')], { table: [PERIPHERY] })[0].args[1]).toBe('create');
  });

  test('does not matter while a newer or an open issue exists', () => {
    const newer = issue(tickAll(pending), 'CLOSED', 8);
    expect(runDay([issue(pending, 'CLOSED'), newer], {})).toEqual([]);
    const open = issue(pending, 'OPEN', 6);
    expect(runDay([issue(pending, 'CLOSED'), open], { table: [PERIPHERY] }).map((call) => call.args[2])).toEqual(['6']);
  });
});

describe('text nobody here wrote', () => {
  test('shell syntax in the issue or a log stays text', () => {
    const marker = join(mkdtempSync(join(tmpdir(), 'issue-')), 'ran');
    const code = `$(touch ${marker}); \`touch ${marker}\``;
    const body = `${opened({ table: [PERIPHERY] })}\n${code}`;
    const [edit] = runDay([issue(body)], { table: [PERIPHERY], probe: [`FAIL across ${code}: x`] });
    expect(edit.body).toContain(`$(touch ${marker})`);
    expect(existsSync(marker)).toBe(false);
  });

  test('a log cannot close its code block or tick a box', () => {
    const error = 'error: ```\n- [x] jaw-agent\n- [x] jaw-mono\n- [x] jan-back-mono';
    const body = opened({ error });
    expect(body.match(/```/g)).toHaveLength(4);
    expect(runDay([issue(body, 'CLOSED')], {})[0].args[1]).toBe('reopen');
  });

  test('an issue with another title is not ours', () => {
    const other = { ...issue(opened({ table: [PERIPHERY] }), 'CLOSED'), title: `${TITLE} again` };
    expect(runDay([other], {})).toEqual([]);
  });
});
