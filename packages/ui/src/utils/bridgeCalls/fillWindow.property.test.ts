import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { leavesFillWindow } from './across';

// The SpokePool rules the reader relies on, written from the contract rather than from the reader:
// a deposit lands at most depositQuoteTimeBuffer after its quote time, only the exclusive relayer
// fills up to and including the exclusivity deadline, and nobody fills after the fill deadline.
const BUFFER = 3600;
const RELATIVE = 31_536_000;
const WINDOW = 600;

const exclusivityDeadline = (landed: number, p: number) => (p === 0 ? 0 : p <= RELATIVE ? landed + p : p);

// Seconds in which any relayer can fill a deposit that landed at `landed`.
const openSeconds = (landed: number, f: number, p: number) => f - Math.max(landed, exclusivityDeadline(landed, p));

const uint32 = fc.integer({ min: 0, max: 2 ** 32 - 1 });
// Biases draws towards the boundaries a uniform uint32 almost never hits.
const near = (anchor: fc.Arbitrary<number>) =>
  fc.tuple(anchor, fc.integer({ min: -5, max: 5 })).map(([a, d]) => Math.min(2 ** 32 - 1, Math.max(0, a + d)));
const terms = uint32.chain((q) =>
  fc.record({
    quoteTimestamp: fc.constant(q),
    fillDeadline: fc.oneof(uint32, near(fc.constantFrom(q + BUFFER + WINDOW, RELATIVE)), near(uint32)),
    exclusivityParameter: fc.oneof(
      fc.constant(0),
      uint32,
      near(fc.constantFrom(RELATIVE, q + BUFFER, q + BUFFER + 3000)),
      fc.integer({ min: 0, max: 7200 })
    ),
  })
);

describe('leavesFillWindow, against the SpokePool rules', () => {
  it('then a deposit it accepts leaves any relayer ten minutes, wherever in the quote buffer it lands', () => {
    fc.assert(
      fc.property(terms, fc.integer({ min: 0, max: BUFFER }), (t, after) => {
        fc.pre(leavesFillWindow(t));
        const landed = t.quoteTimestamp + after;
        expect(openSeconds(landed, t.fillDeadline, t.exclusivityParameter)).toBeGreaterThanOrEqual(WINDOW);
        expect(t.fillDeadline).toBeGreaterThan(RELATIVE);
      }),
      { numRuns: 5000 }
    );
  });

  it('then it accepts exactly the deposits whose deadline is a date and whose latest landing leaves ten minutes', () => {
    fc.assert(
      fc.property(terms, (t) => {
        const latest = t.quoteTimestamp + BUFFER;
        const fits = t.fillDeadline > RELATIVE && openSeconds(latest, t.fillDeadline, t.exclusivityParameter) >= WINDOW;
        expect(leavesFillWindow(t)).toBe(fits);
      }),
      { numRuns: 5000 }
    );
  });
});
