// What each handshake method resolves to, with and without a session for the origin, and the
// unencrypted failure a handshake is refused with.
import { describe, it, expect } from 'vitest';
import type { MessageID, RPCRequestMessage } from '@jaw.id/core';

import { buildHandshakeFailure, routeHandshake, routeOwnsScreen } from './handshake-route';

describe('routeHandshake', () => {
  it('sends a recovery start to its own route, with or without a session', () => {
    expect(routeHandshake({ hasHandshake: true, method: 'wallet_startRecovery', hasSession: false })).toBe(
      'start-recovery'
    );
    expect(routeHandshake({ hasHandshake: true, method: 'wallet_startRecovery', hasSession: true })).toBe(
      'start-recovery'
    );
  });

  it('still asks an origin with no session to connect first on a key exchange', () => {
    expect(routeHandshake({ hasHandshake: true, method: 'handshake', hasSession: false })).toBe('connect-first');
    expect(routeHandshake({ hasHandshake: true, method: 'handshake', hasSession: true })).toBe('cold-start');
  });

  it('serves a connect with or without a session', () => {
    expect(routeHandshake({ hasHandshake: true, method: 'wallet_connect', hasSession: false })).toBe('connect');
    expect(routeHandshake({ hasHandshake: true, method: 'eth_requestAccounts', hasSession: true })).toBe('connect');
  });

  it('serves no signing method as a handshake', () => {
    for (const method of ['wallet_sendCalls', 'personal_sign', 'wallet_setupRecovery', 'wallet_approveRecovery']) {
      expect(routeHandshake({ hasHandshake: true, method, hasSession: false })).toBe('unsupported');
    }
    expect(routeHandshake({ hasHandshake: false, method: 'wallet_startRecovery', hasSession: false })).toBe('invalid');
  });

  it('keeps the screen for a recovery start until its screen answers', () => {
    expect(routeOwnsScreen('start-recovery')).toBe(true);
    expect(routeOwnsScreen('connect-first')).toBe(false);
    expect(routeOwnsScreen('unsupported')).toBe(false);
  });
});

describe('buildHandshakeFailure', () => {
  const request = {
    id: 'hs-1' as MessageID,
    correlationId: 'corr-1',
    sender: '04aabb',
    content: { handshake: { method: 'wallet_startRecovery', params: [] } },
    timestamp: new Date(),
  } as RPCRequestMessage;

  it('answers the handshake it refuses, unencrypted, with the code and message', () => {
    const failure = buildHandshakeFailure(request, 4001, 'User rejected the request');

    expect(failure).toMatchObject({ requestId: 'hs-1', correlationId: 'corr-1', sender: '' });
    expect(failure.content).toEqual({ failure: { code: 4001, message: 'User rejected the request' } });
  });

  it("carries what a recovery start failed with as the failure's data", () => {
    const data = { code: 'chain_unreachable', status: 502, detail: '8453', retry: { kind: 'soon', afterMs: 2_000 } };

    const failure = buildHandshakeFailure(request, -32002, 'Base did not answer', data);

    expect(failure.content).toEqual({ failure: { code: -32002, message: 'Base did not answer', data } });
  });
});
