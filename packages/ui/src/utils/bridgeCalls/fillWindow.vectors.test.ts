import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { leavesFillWindow } from './across';

// fillWindow.vectors.txt is what lean/Model/FillWindow.lean prints, one `q f p readable` row per line.
// Regenerate from lean/ with `lake env lean Model/FillWindow.lean > ../packages/ui/src/utils/bridgeCalls/fillWindow.vectors.txt`.
const isCount = (field: string) => /^\d+$/.test(field) && Number.isSafeInteger(Number(field));

const parseRow = (line: string) => {
  const fields = line.split(' ');
  const [q, f, p, readable] = fields;
  if (fields.length !== 4 || ![q, f, p].every(isCount) || (readable !== 'true' && readable !== 'false')) {
    throw new Error(`damaged vector row: ${line}`);
  }
  return { q: Number(q), f: Number(f), p: Number(p), readable: readable === 'true' };
};

const parseVectors = (text: string) => text.trim().split(/\r?\n/).map(parseRow);

const vectors = parseVectors(readFileSync(new URL('./fillWindow.vectors.txt', import.meta.url), 'utf8'));

describe('leavesFillWindow, against the Lean model', () => {
  it('then it agrees with every vector the model prints', () => {
    expect(vectors).toHaveLength(468);
    const disagree = vectors.filter(
      ({ q, f, p, readable }) =>
        leavesFillWindow({ quoteTimestamp: q, fillDeadline: f, exclusivityParameter: p }) !== readable
    );
    expect(disagree).toEqual([]);
  });

  it.each([
    ['a row missing a field', '31531800 31536001 true'],
    ['a row with an extra field', '31531800 31536001 0 true true'],
    ['a number that is not an integer', '31531800 31536001 0.5 true'],
    ['an empty field from a doubled space', '31531800  31536001 true'],
    ['a number past the safe range', '31531800 9007199254740993 0 true'],
    ['a verdict other than true or false', '31531800 31536001 0 yes'],
  ])('then the parser refuses %s', (_, row) => {
    expect(() => parseVectors(row)).toThrow(row);
  });

  it('then the parser reads rows that end in CRLF, as a checkout with core.autocrlf writes them', () => {
    expect(parseVectors('31531800 0 0 false\r\n31531800 31536001 0 true\r\n')).toEqual([
      { q: 31531800, f: 0, p: 0, readable: false },
      { q: 31531800, f: 31536001, p: 0, readable: true },
    ]);
  });
});
