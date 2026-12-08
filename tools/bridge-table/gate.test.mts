import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { judge } from './gate.mts';

const SOLVER_1 = 'DIFF 1 relay.solvers pinned=10 live=9 added=[] dropped=[0x18DD3C14e34c1BC379F7538068c59160D9F68e25]';
const SOLVER_137 =
  'DIFF 137 relay.solvers pinned=12 live=11 added=[] dropped=[0x18DD3C14e34c1BC379F7538068c59160D9F68e25]';
const OK = 'ok   8453 relay.solvers pinned=41 live=41 added=[] dropped=[]';
const log = (...diffs: string[]) => [OK, ...diffs, '', `${diffs.length} difference(s)`].join('\n');

describe('judge', () => {
  test('a clean table passes and records nothing', () => {
    expect(judge(log(), [])).toEqual({ fail: false, warnings: [], record: [] });
  });

  test('a solver difference seen for the first time warns and passes', () => {
    expect(judge(log(SOLVER_1), [])).toEqual({ fail: false, warnings: [SOLVER_1], record: [SOLVER_1] });
  });

  test('the same solver difference on two runs in a row fails', () => {
    const verdict = judge(log(SOLVER_1, SOLVER_137), [SOLVER_1]);
    expect(verdict.fail).toBe(true);
    expect(verdict.warnings).toEqual([SOLVER_137]);
    expect(verdict.record).toEqual([SOLVER_1, SOLVER_137]);
  });

  test('a solver difference that changed since the last run warns and passes', () => {
    const before =
      'DIFF 1 relay.solvers pinned=10 live=11 added=[0x1cd9d560440aab96f7b0a007ced7c2191cac5baf] dropped=[]';
    expect(judge(log(SOLVER_1), [before])).toEqual({ fail: false, warnings: [SOLVER_1], record: [SOLVER_1] });
  });

  test('the same solver difference with its added addresses in another order still fails', () => {
    const today = 'DIFF 4663 relay.solvers pinned=30 live=32 added=[0xbb,0xaa] dropped=[]';
    const yesterday = 'DIFF 4663 relay.solvers pinned=30 live=32 added=[0xaa,0xbb] dropped=[]';
    expect(judge(log(today), [yesterday]).fail).toBe(true);
  });

  test('a solver that stays dropped fails on its second run even while another solver on its chain flaps', () => {
    const x = '0x18DD3C14e34c1BC379F7538068c59160D9F68e25';
    const y = '0x1cd9d560440aab96f7b0a007ced7c2191cac5baf';
    const days = [
      `DIFF 1 relay.solvers pinned=10 live=9 added=[] dropped=[${x}]`,
      `DIFF 1 relay.solvers pinned=10 live=8 added=[] dropped=[${x},${y}]`,
      `DIFF 1 relay.solvers pinned=10 live=9 added=[] dropped=[${x}]`,
    ];
    let record: readonly string[] = [];
    const fails = days.map((line) => {
      const verdict = judge(log(line), record);
      record = verdict.record;
      return verdict.fail;
    });
    expect(fails).toEqual([false, true, true]);
  });

  test('a solver difference naming other addresses than the last run warns, even with the same counts', () => {
    const today = 'DIFF 1 relay.solvers pinned=10 live=8 added=[] dropped=[0xac,0xbd]';
    expect(judge(log(today), ['DIFF 1 relay.solvers pinned=10 live=8 added=[] dropped=[0xab,0xcd]']).fail).toBe(false);
    expect(judge(log(SOLVER_1), [SOLVER_1.replace('0x18DD', '0x28DD')]).fail).toBe(false);
  });

  test('a difference outside relay.solvers fails on the first day', () => {
    const depository =
      'DIFF 1 relay.depository pinned=0x4cD00E387622C35bDDB9b4c962C136462338BC31 live=0x1111111111111111111111111111111111111111';
    expect(judge(log(depository), []).fail).toBe(true);
    expect(judge(log('DIFF 999 across missing from the table, live SpokePool=0x1'), []).fail).toBe(true);
  });

  test('a non-solver difference fails even next to a first-day solver difference', () => {
    const router = 'DIFF 56 relay.erc20Routers pinned=2 live=3 added=[0xabc] dropped=[]';
    expect(judge(log(SOLVER_1, router), []).fail).toBe(true);
  });

  test('a run that stopped before its summary fails, since a source failed to load', () => {
    expect(judge(`${OK}\nerror: https://api.relay.link/chains answered 503`, []).fail).toBe(true);
    expect(judge('', []).fail).toBe(true);
    expect(judge(`${OK}\nerror: stopped after 3 difference(s)`, []).fail).toBe(true);
    expect(judge(`${OK}\n3 difference(s) printed, then the RPC timed out`, []).fail).toBe(true);
  });

  test('a run that stopped early keeps the previous record, so a transient error does not reset a repeat', () => {
    const verdict = judge(`${OK}\nerror: https://api.relay.link/chains answered 503`, [SOLVER_1]);
    expect(verdict).toEqual({ fail: true, warnings: [], record: [SOLVER_1] });
  });

  test('a summary of ten or more first-day solver differences passes', () => {
    const many = Array.from({ length: 10 }, (_, i) => SOLVER_1.replace('DIFF 1 ', `DIFF ${i + 1} `));
    expect(judge(log(...many), []).fail).toBe(false);
  });
});

describe('gate.mts as a command', () => {
  const run = (dir: string, previous: string) =>
    Bun.spawnSync([
      'bun',
      join(import.meta.dir, 'gate.mts'),
      join(dir, 'verify.log'),
      join(dir, previous),
      join(dir, 'record.txt'),
    ]);

  test('a missing previous record counts as no previous difference, and the record is written for the next run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-'));
    writeFileSync(join(dir, 'verify.log'), log(SOLVER_1, SOLVER_137));
    const first = run(dir, 'missing.txt');
    expect(first.exitCode).toBe(0);
    expect(first.stdout.toString()).toContain(`::warning::${SOLVER_137}`);
    expect(readFileSync(join(dir, 'record.txt'), 'utf8')).toBe(`${SOLVER_1}\n${SOLVER_137}`);
    writeFileSync(join(dir, 'verify.log'), log(SOLVER_137));
    expect(run(dir, 'record.txt').exitCode).toBe(1);
  });

  test('a run that stopped early with no previous record fails and leaves an empty record', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-'));
    writeFileSync(join(dir, 'verify.log'), `${OK}\nerror: https://api.relay.link/chains answered 503`);
    expect(run(dir, 'missing.txt').exitCode).toBe(1);
    expect(readFileSync(join(dir, 'record.txt'), 'utf8')).toBe('');
  });

  test('a clean run clears the record', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-'));
    writeFileSync(join(dir, 'record.txt'), `${SOLVER_1}\n`);
    writeFileSync(join(dir, 'verify.log'), log());
    expect(run(dir, 'record.txt').exitCode).toBe(0);
    expect(readFileSync(join(dir, 'record.txt'), 'utf8')).toBe('');
  });
});
