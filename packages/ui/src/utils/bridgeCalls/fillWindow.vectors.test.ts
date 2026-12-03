import { describe, expect, it } from 'vitest';
import { leavesFillWindow } from './across';
import { FILL_WINDOW_VECTORS } from './fillWindow.vectors';

const vectors = FILL_WINDOW_VECTORS.trim()
  .split('\n')
  .map((line) => line.split(' '))
  .map(([q, f, p, readable]) => ({ q: Number(q), f: Number(f), p: Number(p), readable: readable === 'true' }));

describe('leavesFillWindow, against the Lean model', () => {
  it('then it agrees with every vector the model prints', () => {
    expect(vectors).toHaveLength(468);
    const disagree = vectors.filter(
      ({ q, f, p, readable }) =>
        leavesFillWindow({ quoteTimestamp: q, fillDeadline: f, exclusivityParameter: p }) !== readable
    );
    expect(disagree).toEqual([]);
  });
});
