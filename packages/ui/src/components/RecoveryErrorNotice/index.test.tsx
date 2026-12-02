// @vitest-environment jsdom
// A recovery failure on screen: its words, the one button its action allows (a retry, a countdown,
// a button that stays off for a limit that resets with time, a look first when the outcome is not
// known), and the code only under Details.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { RecoveryErrorNotice, type RecoveryFailureView } from './index';
import type { RecoveryErrorCopy } from '../../utils/recoveryErrorCopy';

let container: HTMLDivElement;
let root: Root;

const copy = (overrides: Partial<RecoveryErrorCopy>): RecoveryErrorCopy => ({
  title: 'Something went wrong',
  body: 'Something went wrong on our side. Nothing was changed. Try again in a moment.',
  action: { kind: 'retry-now' },
  check: false,
  failed: true,
  ...overrides,
});

async function show(failure: RecoveryFailureView) {
  await act(async () => root.render(<RecoveryErrorNotice failure={failure} />));
  return container.textContent ?? '';
}

const buttons = () => [...container.querySelectorAll('button')].map((b) => [b.textContent?.trim(), b.disabled]);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('a recovery failure on screen', () => {
  it('offers to look first, and nothing to send again, when whether it went through is not known', async () => {
    const onRetry = vi.fn();
    const onCheck = vi.fn();
    await show({ copy: copy({ check: true, action: { kind: 'retry-after', afterMs: 1_000 } }), onRetry, onCheck });

    expect(buttons()).toEqual([['Check where it stands', false]]);
    await act(async () => container.querySelector('button')?.click());
    expect(onCheck).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('sends the same request again from Try again when its action allows a retry now', async () => {
    const onRetry = vi.fn();
    await show({ copy: copy({}), onRetry });

    expect(buttons()).toEqual([['Try again', false]]);
    await act(async () => container.querySelector('button')?.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('shows a button that stays off for a limit that resets with time', async () => {
    await show({ copy: copy({ action: { kind: 'try-later' } }), onRetry: vi.fn() });

    expect(buttons()).toEqual([['Try again later', true]]);
  });

  it('offers no button when closing is all that is left', async () => {
    const text = await show({ copy: copy({ action: { kind: 'close' } }), onRetry: vi.fn() });

    expect(buttons()).toEqual([]);
    expect(text).toContain('Something went wrong on our side.');
  });

  it('keeps the code under Details', async () => {
    await show({ copy: copy({ action: { kind: 'close' } }), details: 'internal_error' });

    expect(container.querySelector('details summary')?.textContent).toBe('Details');
    expect(container.querySelector('details')?.textContent).toContain('internal_error');
  });
});
