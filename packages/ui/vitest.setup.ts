import { afterAll } from 'vitest';

// Captured now: a test file may still have fake timers on when it ends.
const realSetTimeout = globalThis.setTimeout;

/**
 * Radix's focus scope dispatches its unmount event on a zero-delay timer. A file whose last test
 * unmounts a dialog can end before that timer, which then fires with jsdom gone and fails the run
 * with "CustomEvent is not defined". Let it fire while the DOM is still there.
 */
afterAll(async () => {
  if (typeof document === 'undefined') return;
  await new Promise((resolve) => realSetTimeout(resolve, 0));
});
