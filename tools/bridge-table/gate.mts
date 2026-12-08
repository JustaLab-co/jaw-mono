// Decides whether a bridge-table.mts log fails the scheduled check. Relay drops and relists solvers
// for hours at a time, so a relay.solvers line fails only when the last scheduled run printed the
// same chain dropping or adding one of its addresses. Any other difference, or a run that stopped
// before its summary, fails at once.
//
//   bun tools/bridge-table/gate.mts <verify.log> <previous record> <record>
//
// A record holds one run's relay.solvers lines. A missing previous record counts as empty.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

// record is what the next scheduled run compares against. A run that stopped early saw nothing
// reliable, so it keeps the previous record rather than clearing it.
export type Verdict = { fail: boolean; warnings: string[]; record: readonly string[] };

// One entry per chain, direction and address, so a solver that stays dropped repeats even when
// another solver on its chain comes and goes. Relay lists solvers in no fixed order.
const entries = (line: string) => {
  const chain = line.split(' ')[1];
  return [...line.matchAll(/(added|dropped)=\[([^\]]*)\]/g)].flatMap(([, side, list]) =>
    list ? list.split(',').map((address) => `${chain} ${side} ${address}`) : []
  );
};

export function judge(log: string, previous: readonly string[]): Verdict {
  const lines = log.split('\n');
  const finished = lines.some((line) => /^\d+ difference\(s\)$/.test(line));
  const diffs = lines.filter((line) => line.startsWith('DIFF '));
  const solvers = diffs.filter((line) => line.includes(' relay.solvers '));
  const seen = new Set(previous.flatMap(entries));
  const warnings = solvers.filter((line) => !entries(line).some((entry) => seen.has(entry)));
  const fail = !finished || diffs.length > solvers.length || warnings.length < solvers.length;
  return { fail, warnings, record: finished ? solvers : previous };
}

if (import.meta.main) {
  const [logPath, previousPath, recordPath] = process.argv.slice(2);
  const previous = existsSync(previousPath) ? readFileSync(previousPath, 'utf8').split('\n') : [];
  const { fail, warnings, record } = judge(readFileSync(logPath, 'utf8'), previous);
  writeFileSync(recordPath, record.join('\n'));
  for (const line of warnings) console.log(`::warning::${line}`);
  process.exit(fail ? 1 : 0);
}
