// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeRecoveryRequestParams } from '@jaw.id/core';
import { GuardianApprove } from './guardian-approve';
import type { GuardianApproveProvider } from '../lib/recovery-approve';

const REQUEST_ID = `0x${'cd'.repeat(32)}`;

describe('GuardianApprove', () => {
  let container: HTMLDivElement;
  let root: Root;

  const mount = (segment: unknown, provider: GuardianApproveProvider) =>
    act(() => {
      root.render(<GuardianApprove segment={segment} provider={provider} />);
    });

  const button = () =>
    Array.from(container.querySelectorAll('button')).find((b) => /approve|wallet/i.test(b.textContent ?? ''));

  const click = async () => {
    await act(async () => {
      button()?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    act(() => {
      root = createRoot(container);
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('shows the request id from the link and asks for nothing until the guardian presses the button', () => {
    const request = vi.fn();
    mount(REQUEST_ID, { request });

    expect(container.querySelector('code')?.textContent).toBe(REQUEST_ID);
    expect(button()?.textContent).toBe('Review and approve');
    expect(request).not.toHaveBeenCalled();
  });

  it('asks the wallet to approve the request the link names, in the envelope the SDK reads', async () => {
    const request = vi.fn().mockResolvedValue({ collected: 1, threshold: 2, queued: false });
    mount(REQUEST_ID, { request });

    await click();

    expect(request).toHaveBeenCalledTimes(1);
    const [{ method, params }] = request.mock.calls[0];
    expect(method).toBe('wallet_approveRecovery');
    expect(normalizeRecoveryRequestParams(params, 'wallet_approveRecovery')).toEqual({ requestId: REQUEST_ID });
  });

  it('says it is waiting while the wallet is open, and lets the guardian press once', async () => {
    let answer: (value: unknown) => void = () => undefined;
    const request = vi.fn(() => new Promise((resolve) => (answer = resolve)));
    mount(REQUEST_ID, { request });

    await click();
    expect(button()?.textContent).toBe('Waiting for the wallet…');
    expect(button()?.disabled).toBe(true);
    await click();
    expect(request).toHaveBeenCalledTimes(1);

    await act(async () => answer({ collected: 1, threshold: 2, queued: false }));
    expect(button()?.textContent).toBe('Review and approve');
    expect(button()?.disabled).toBe(false);
  });

  it('shows what the wallet answered', async () => {
    mount(REQUEST_ID, { request: async () => ({ collected: 2, threshold: 2, queued: true }) });

    await click();

    const shown = container.querySelector('pre')?.textContent ?? '';
    expect(shown.startsWith('OK\n')).toBe(true);
    expect(JSON.parse(shown.slice('OK\n'.length))).toEqual({ collected: 2, threshold: 2, queued: true });
  });

  it('shows the message of a refusal', async () => {
    mount(REQUEST_ID, {
      request: async () => {
        throw Object.assign(new Error('User rejected the request.'), { code: 4001 });
      },
    });

    await click();

    expect(container.querySelector('pre')?.textContent).toBe('Error: User rejected the request.');
  });

  it('never shows an error object the wallet threw as it is', async () => {
    mount(REQUEST_ID, {
      request: async () => {
        throw { code: 4100, data: { reason: 'secret detail' } };
      },
    });

    await click();

    const shown = container.querySelector('pre')?.textContent ?? '';
    expect(shown).toBe('Error: The wallet refused the approval with code 4100.');
    expect(shown).not.toContain('[object Object]');
    expect(shown).not.toContain('secret detail');
  });

  it.each([
    ['a link cut short', REQUEST_ID.slice(0, 30)],
    ['a segment that is not an id', 'not-a-request'],
    ['no segment', undefined],
  ])('refuses %s with a message and no button, without asking the wallet', (_, segment) => {
    const request = vi.fn();
    mount(segment, { request });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'This link does not name a recovery request'
    );
    expect(button()).toBeUndefined();
    expect(container.querySelector('code')).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });
});
