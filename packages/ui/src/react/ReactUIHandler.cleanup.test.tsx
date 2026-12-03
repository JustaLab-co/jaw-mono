// @vitest-environment jsdom
// The SDK calls `cleanup` when a signer made for one request is done with the handler, as soon as
// the dApp has the answer to a request it served without a session: a dialog that already answered
// and is still showing stays up through it. It calls `disconnect` when the session ends: every
// dialog goes, an answered one included, and nothing of the account signed out of can act.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, useEffect } from 'react';
import { Account, type StartedRecovery } from '@jaw.id/core';

import { ReactUIHandler } from './ReactUIHandler';

// The signature dialog is stubbed so the test can press sign through its props.
let signProps: { onSign?: () => Promise<void>; canSign?: boolean } = {};
vi.mock('../components/SignatureDialog', () => ({
  SignatureDialog: (props: { onSign?: () => Promise<void>; canSign?: boolean }) => {
    signProps = props;
    return null;
  },
}));

// The recovery start screen is stubbed with a real button, so the test sees what is mounted and
// whether a button of it is still on the page.
let startProps: { onStart?: (account: string, username: string) => Promise<void>; requestId?: string | null } = {};
let startMounted = false;
vi.mock('../components/RecoveryStartDialog', () => ({
  RecoveryStartDialog: (props: typeof startProps & { onDone?: () => void }) => {
    startProps = props;
    useEffect(() => {
      startMounted = true;
      return () => {
        startMounted = false;
      };
    }, []);
    return (
      <button type="button" onClick={props.onDone}>
        {props.requestId ? 'Done for now' : 'Start'}
      </button>
    );
  },
}));

const CONNECT = { id: 'req-1', type: 'wallet_connect', data: { chainId: 1 } };
const SIGNATURE = '0x' + 'ab'.repeat(65);
const SIGN = {
  id: 'req-sign',
  type: 'personal_sign',
  data: { message: 'Hello', address: '0x1111111111111111111111111111111111111111', chainId: 1 },
};

describe('ReactUIHandler cleanup', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
  });

  afterEach(async () => {
    await act(async () => undefined);
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    signProps = {};
    startProps = {};
  });

  it('removes a dialog still waiting on the user', async () => {
    const handler = new ReactUIHandler();
    act(() => {
      void handler.request(CONNECT as Parameters<ReactUIHandler['request']>[0]);
    });
    expect(document.querySelector('[data-jaw-modal-container]')).not.toBeNull();

    await act(async () => handler.cleanup());

    expect(document.querySelector('[data-jaw-modal-container]')).toBeNull();
  });

  it('keeps a signed dialog up until its tick ends when cleaned up during the hold', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
    vi.spyOn(Account, 'get').mockResolvedValue({
      address: SIGN.data.address,
      signMessage: async () => SIGNATURE,
    } as unknown as Account);
    const handler = new ReactUIHandler();
    handler.init({ apiKey: 'test-key', defaultChainId: 1 } as Parameters<ReactUIHandler['init']>[0]);
    let answer: Awaited<ReturnType<ReactUIHandler['request']>> | undefined;
    act(() => {
      void handler.request(SIGN as Parameters<ReactUIHandler['request']>[0]).then((r) => (answer = r));
    });
    // Sign is offered once the account that signs is restored and checked against the request.
    await vi.waitFor(() => expect(signProps.canSign).toBe(true));

    vi.useFakeTimers();
    await act(async () => signProps.onSign?.());
    expect(answer).toMatchObject({ id: 'req-sign', approved: true, data: SIGNATURE });

    await act(async () => {
      vi.advanceTimersByTime(200);
      await handler.cleanup();
    });
    expect(document.querySelector('[data-jaw-modal-container]')).not.toBeNull();

    await act(async () => vi.advanceTimersByTime(650));
    expect(document.querySelector('[data-jaw-modal-container]')).toBeNull();
  });

  it('removes a dialog still waiting on the user on disconnect, and answers it as refused', async () => {
    const handler = new ReactUIHandler();
    let answer: Awaited<ReturnType<ReactUIHandler['request']>> | undefined;
    act(() => {
      void handler.request(CONNECT as Parameters<ReactUIHandler['request']>[0]).then((r) => (answer = r));
    });

    await act(async () => handler.disconnect());

    expect(document.querySelector('[data-jaw-modal-container]')).toBeNull();
    expect(answer).toMatchObject({ id: 'req-1', approved: false, error: { code: 4001 } });
  });

  it('removes a signed dialog at once on disconnect, during its hold', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
    vi.spyOn(Account, 'get').mockResolvedValue({
      address: SIGN.data.address,
      signMessage: async () => SIGNATURE,
    } as unknown as Account);
    const handler = new ReactUIHandler();
    handler.init({ apiKey: 'test-key', defaultChainId: 1 } as Parameters<ReactUIHandler['init']>[0]);
    act(() => {
      void handler.request(SIGN as Parameters<ReactUIHandler['request']>[0]);
    });
    await vi.waitFor(() => expect(signProps.canSign).toBe(true));
    vi.useFakeTimers();
    await act(async () => signProps.onSign?.());

    await act(async () => handler.disconnect());

    expect(document.querySelector('[data-jaw-modal-container]')).toBeNull();
  });

  describe('a recovery status that already answered the app', () => {
    const STARTED = {
      requestId: `0x${'ab'.repeat(32)}`,
      account: '0x2FA8A6b6C0E3c1d6C2D3cB4C1f0d0B6b0e61C41d',
      subject: `0x${'cd'.repeat(64)}`,
      salt: `0x${'01'.repeat(32)}`,
      expiry: '2030-01-31T00:00:00.000Z',
    };
    const START = {
      id: 'req-start',
      type: 'wallet_startRecovery',
      data: { chainId: 8453, approveUrl: 'https://app.example/guardians' },
    };

    async function answeredStatus() {
      vi.spyOn(Account, 'startRecovery').mockResolvedValue(STARTED as unknown as StartedRecovery);
      const handler = new ReactUIHandler();
      handler.init({ apiKey: 'test-key', defaultChainId: 8453 } as Parameters<ReactUIHandler['init']>[0]);
      let answer: Awaited<ReturnType<ReactUIHandler['request']>> | undefined;
      act(() => {
        void handler.request(START as Parameters<ReactUIHandler['request']>[0]).then((r) => (answer = r));
      });
      await act(async () => startProps.onStart?.(STARTED.account, 'angelo'));
      expect(answer).toMatchObject({ id: 'req-start', approved: true });
      expect(startProps.requestId).toBe(STARTED.requestId);
      return handler;
    }

    it('stays up through the cleanup of the signer made for that request', async () => {
      const handler = await answeredStatus();

      await act(async () => handler.cleanup());

      expect(document.querySelector('[data-jaw-modal-container]')).not.toBeNull();
      expect(startMounted).toBe(true);
      expect(document.body.textContent).toContain('Done for now');
    });

    it('is removed on disconnect, with no button of the account signed out of left to press', async () => {
      const handler = await answeredStatus();

      await act(async () => handler.disconnect());

      expect(document.querySelector('[data-jaw-modal-container]')).toBeNull();
      expect(startMounted).toBe(false);
      expect(document.querySelectorAll('button')).toHaveLength(0);
    });
  });
});
