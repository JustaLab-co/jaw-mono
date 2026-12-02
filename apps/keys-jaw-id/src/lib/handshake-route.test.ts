// What each handshake method resolves to, with and without a session for the origin.
import { describe, it, expect } from 'vitest';

import { routeHandshake, routeOwnsScreen } from './handshake-route';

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
