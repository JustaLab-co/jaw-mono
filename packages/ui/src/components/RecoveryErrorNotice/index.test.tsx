// @vitest-environment jsdom
// A recovery failure on screen: its words, the one button its action allows (a retry, a countdown,
// a button that stays off for a limit that resets with time, a look first when the outcome is not
// known), and the code only under Details. Also which actions allow sending again, and the words a
// screen shows once a request's reads stopped for good.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { RecoveryBackendError } from '@jaw.id/core';
import {
  RecoveryErrorNotice,
  recoveryActionAllowsRetry,
  useRecoveryReadFailure,
  type RecoveryFailureView,
} from './index';
import { recoveryFailure, type RecoveryErrorAction, type RecoveryErrorCopy } from '../../utils/recoveryErrorCopy';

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

describe('a recovery failure on screen, by its action', () => {
  it('counts a wait down before Try again turns on, then sends again', async () => {
    vi.useFakeTimers();
    try {
      const onRetry = vi.fn();
      await show({ copy: copy({ action: { kind: 'retry-after', afterMs: 3_000 } }), onRetry });
      expect(buttons()).toEqual([['Try again in 3s', true]]);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(buttons()).toEqual([['Try again in 2s', true]]);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(buttons()).toEqual([['Try again', false]]);
      await act(async () => container.querySelector('button')?.click());
      expect(onRetry).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends again from Try again for a failure that needs a change first', async () => {
    const onRetry = vi.fn();
    await show({ copy: copy({ action: { kind: 'fix-and-retry' } }), onRetry });

    expect(buttons()).toEqual([['Try again', false]]);
    await act(async () => container.querySelector('button')?.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it.each<RecoveryErrorAction>([
    { kind: 'retry-now' },
    { kind: 'fix-and-retry' },
    { kind: 'retry-after', afterMs: 1_000 },
  ])('offers no Try again ($kind) when the screen has no way to send the request again', async (action) => {
    await show({ copy: copy({ action }) });

    expect(buttons()).toEqual([]);
  });

  it('offers no button once nothing is left to do', async () => {
    await show({ copy: copy({ action: { kind: 'none' }, failed: false }), onRetry: vi.fn() });

    expect(buttons()).toEqual([]);
  });

  it('offers the action itself when the outcome is not known but the screen has no way to look', async () => {
    const onRetry = vi.fn();
    await show({ copy: copy({ check: true }), onRetry });

    expect(buttons()).toEqual([['Try again', false]]);
  });

  it('keeps the look off while it is on its way', async () => {
    const onCheck = vi.fn();
    await show({ copy: copy({ check: true }), onCheck, checking: true });

    expect(buttons()).toEqual([['Check where it stands', true]]);
    await act(async () => container.querySelector('button')?.click());
    expect(onCheck).not.toHaveBeenCalled();
  });

  it('is an alert when something failed, and a status when nothing did', async () => {
    await show({ copy: copy({}) });
    expect(container.querySelector('[role="alert"]')).not.toBeNull();

    await show({ copy: copy({ title: 'Your approval was saved', failed: false, action: { kind: 'none' } }) });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Your approval was saved');
  });
});

describe('recoveryActionAllowsRetry', () => {
  it.each<[RecoveryErrorAction, boolean]>([
    [{ kind: 'retry-now' }, true],
    [{ kind: 'retry-after', afterMs: 2_000 }, true],
    [{ kind: 'fix-and-retry' }, true],
    [{ kind: 'try-later' }, false],
    [{ kind: 'close' }, false],
    [{ kind: 'none' }, false],
  ])('says whether %j lets the person send the same request again now', (action, allowed) => {
    expect(recoveryActionAllowsRetry(action)).toBe(allowed);
  });
});

describe('useRecoveryReadFailure', () => {
  let latest: RecoveryFailureView | null = null;
  function Probe({ stopped, error }: { stopped: boolean; error: unknown }) {
    latest = useRecoveryReadFailure({ stopped, error }, { viewer: 'guardian', step: 'approve' });
    return null;
  }
  const refused = new RecoveryBackendError({
    code: 'unknown',
    status: 403,
    detail: null,
    route: 'GET_CEREMONY',
    retry: { kind: 'no' },
    stored: false,
  });

  it('says nothing while the reads go on', async () => {
    await act(async () => root.render(<Probe stopped={false} error={new Error('Network Error')} />));

    expect(latest).toBeNull();
  });

  it('says why the reads stopped, in the words for the viewer, with the code under Details', async () => {
    await act(async () => root.render(<Probe stopped error={refused} />));

    const expected = recoveryFailure(refused, { viewer: 'guardian', step: 'approve' });
    expect(latest).toEqual({ copy: expected.copy, details: expected.details });
    expect(latest?.copy.failed).toBe(true);
  });
});
