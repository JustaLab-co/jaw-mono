import type { MessageID, RPCRequestMessage, RPCResponseMessage } from '@jaw.id/core';

/**
 * What a handshake resolves to. `cold-start`, `connect` and `start-recovery`
 * leave a flow owning the screen; every other route has answered or given up
 * and must let the flow lock go.
 *
 * `start-recovery` is a recovery start sent as its own handshake: it needs no
 * connection, since the person recovering has none, and it opens the start
 * screen and nothing else. It is decided before the session is read, and it
 * neither reads nor writes one.
 */
export type HandshakeRoute = 'invalid' | 'connect-first' | 'cold-start' | 'connect' | 'start-recovery' | 'unsupported';

/** The handshake method that carries a recovery start. */
export const START_RECOVERY_HANDSHAKE_METHOD = 'wallet_startRecovery';

export function routeHandshake(input: { hasHandshake: boolean; method?: string; hasSession: boolean }): HandshakeRoute {
  if (!input.hasHandshake) return 'invalid';
  if (input.method === 'handshake') return input.hasSession ? 'cold-start' : 'connect-first';
  if (input.method === 'eth_requestAccounts' || input.method === 'wallet_connect') return 'connect';
  if (input.method === START_RECOVERY_HANDSHAKE_METHOD) return 'start-recovery';
  return 'unsupported';
}

export function routeOwnsScreen(route: HandshakeRoute): boolean {
  return route === 'cold-start' || route === 'connect' || route === 'start-recovery';
}

/**
 * A handshake failure, unencrypted — there is no shared secret with this peer
 * yet. The SDK throws on `content.failure` before it reads `sender`. `data`,
 * when given, travels as the failure's `data` (what a recovery screen reads).
 */
export function buildHandshakeFailure(
  request: RPCRequestMessage,
  code: number,
  message: string,
  data?: unknown
): RPCResponseMessage {
  return {
    requestId: request.id,
    id: crypto.randomUUID() as MessageID,
    sender: '',
    correlationId: request.correlationId,
    content: { failure: data === undefined ? { code, message } : { code, message, data } },
    timestamp: new Date(),
  };
}
