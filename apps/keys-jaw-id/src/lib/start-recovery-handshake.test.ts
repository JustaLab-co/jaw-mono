// @vitest-environment jsdom
// A recovery start sent as its own handshake: what the start screen is given, how its answer
// reaches the SDK, and that the origin is left with no session. Crypto runs for real on both
// sides; the session manager runs for real on localStorage (jsdom, see vitest.setup.localstorage.ts).
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  decryptContent,
  deriveSharedSecret,
  exportKeyToHexString,
  generateKeyPair,
  importKeyFromHexString,
  standardErrorCodes,
  type MessageID,
  type RPCRequestMessage,
  type RPCResponse,
  type RPCResponseMessage,
} from '@jaw.id/core';

import { startRecoveryHandshake } from './start-recovery-handshake';
import { routeHandshake } from './handshake-route';
import { sessionManager } from './session-manager';
import { CryptoHandler } from './crypto-handler';
import { SDKRequestType } from './sdk-types';

const ORIGIN = 'https://dapp.example';
const CHAIN = { id: 84532, rpcUrl: 'https://rpc.example?api-key=test-key' };
const PARAMS = [
  { account: '0x2222222222222222222222222222222222222222', approveUrl: 'https://dapp.example/guardians' },
];

/** The SDK's side: a key pair made for this start, and the handshake that carries it. */
async function sdkStart(params: unknown[] = PARAMS) {
  const keys = await generateKeyPair();
  const request: RPCRequestMessage = {
    id: 'start-1-1-1-1' as MessageID,
    correlationId: 'corr-start',
    sender: await exportKeyToHexString('public', keys.publicKey),
    content: { handshake: { method: 'wallet_startRecovery', params }, chain: CHAIN },
    timestamp: new Date(),
  };
  /** What the SDK reads from an answer: the secret with the key keys answered with. */
  const read = async (response: RPCResponseMessage): Promise<RPCResponse> => {
    if (!('encrypted' in response.content)) throw new Error('not an encrypted answer');
    const secret = await deriveSharedSecret(keys.privateKey, await importKeyFromHexString('public', response.sender));
    return decryptContent(response.content.encrypted, secret);
  };
  return { request, read };
}

let sent: RPCResponseMessage[];
let refused: unknown[][];
let order: string[];
const METADATA = { appName: 'Dapp', appLogoUrl: 'https://dapp.example/logo.png' };

async function open(request: RPCRequestMessage) {
  return startRecoveryHandshake({
    request,
    origin: ORIGIN,
    metadata: METADATA as never,
    chain: CHAIN,
    send: (message) => {
      order.push('send');
      sent.push(message);
    },
    refuse: (...args) => {
      order.push('refuse');
      refused.push(args);
    },
    release: () => order.push('release'),
  });
}

beforeEach(() => {
  localStorage.clear();
  sessionManager.clearAllSessions();
  sent = [];
  refused = [];
  order = [];
  vi.restoreAllMocks();
});

describe('a recovery start sent as its own handshake', () => {
  it('opens the start screen with the params the SDK sent', async () => {
    const { request } = await sdkStart();

    const pending = await open(request);

    expect(pending).toMatchObject({
      origin: ORIGIN,
      type: SDKRequestType.START_RECOVERY,
      method: 'wallet_startRecovery',
      params: PARAMS,
      chain: CHAIN,
      requestId: 'start-1-1-1-1',
      correlationId: 'corr-start',
    });
  });

  it('is a recovery start whatever its params name', async () => {
    const { request } = await sdkStart([{ method: 'wallet_sendCalls', calls: [{ to: '0x01' }] }]);

    const pending = await open(request);

    expect(pending.type).toBe(SDKRequestType.START_RECOVERY);
    expect(pending.method).toBe('wallet_startRecovery');
  });

  it('answers once, encrypted for the key the SDK sent, after letting go of the screen', async () => {
    const { request, read } = await sdkStart();
    const pending = await open(request);
    const created = { requestId: `0x${'ab'.repeat(32)}`, account: PARAMS[0].account };

    await pending.onApprove(created);

    expect(order).toEqual(['release', 'send']);
    expect(sent).toHaveLength(1);
    expect(sent[0].requestId).toBe(request.id);
    expect(sent[0].correlationId).toBe(request.correlationId);
    expect(sent[0].sender).not.toBe(request.sender);
    await expect(read(sent[0])).resolves.toEqual({ result: { value: created } });
  });

  it('answers a refusal unencrypted, with its code, after letting go of the screen', async () => {
    const { request } = await sdkStart();
    const pending = await open(request);

    await pending.onReject('User rejected the request', standardErrorCodes.provider.userRejectedRequest);

    expect(order).toEqual(['release', 'refuse']);
    expect(refused).toEqual([[standardErrorCodes.provider.userRejectedRequest, 'User rejected the request']]);
    expect(sent).toEqual([]);
  });

  it('answers a refusal with its data, so the app reads why the start failed', async () => {
    const { request } = await sdkStart();
    const pending = await open(request);
    const data = { code: 'chain_unreachable', status: 502, detail: '8453', retry: { kind: 'soon', afterMs: 2_000 } };

    await pending.onReject('Base did not answer', standardErrorCodes.rpc.resourceUnavailable, data);

    expect(order).toEqual(['release', 'refuse']);
    expect(refused).toEqual([[standardErrorCodes.rpc.resourceUnavailable, 'Base did not answer', data]]);
    expect(sent).toEqual([]);
  });

  it('names the app that sent it on the start screen', async () => {
    const { request } = await sdkStart();

    const pending = await open(request);

    expect(pending.metadata).toEqual(METADATA);
  });

  it.each([
    ['no params', undefined],
    ['params that are not a list', { account: PARAMS[0].account }],
  ])('opens the start screen with no params for a handshake with %s', async (_, params) => {
    const { request } = await sdkStart();
    const handshake = { method: 'wallet_startRecovery', params } as unknown as { method: string; params: unknown[] };

    const pending = await open({ ...request, content: { handshake, chain: CHAIN } });

    expect(pending.params).toEqual([]);
    expect(pending.type).toBe(SDKRequestType.START_RECOVERY);
  });

  it('opens nothing and answers nothing when the key the SDK sent is not a P-256 public key', async () => {
    const { request } = await sdkStart();

    await expect(open({ ...request, sender: '0x1234' })).rejects.toThrow();

    expect(order).toEqual([]);
    expect(sent).toEqual([]);
    expect(refused).toEqual([]);
  });

  it('answers a refusal with no code as the user rejecting it', async () => {
    const { request } = await sdkStart();
    const pending = await open(request);

    await pending.onReject('');

    expect(refused).toEqual([[standardErrorCodes.provider.userRejectedRequest, 'User rejected the request']]);
  });

  // The start is the only thing a never-connected origin reaches: afterwards it still has no
  // session, so a key exchange is asked to connect first and an encrypted request finds no keys.
  it('leaves an origin that never connected with no session after its start is answered', async () => {
    const { request } = await sdkStart();
    const pending = await open(request);
    await pending.onApprove({ requestId: `0x${'ab'.repeat(32)}` });

    expect(await sessionManager.getSession(ORIGIN)).toBeNull();
    expect(
      routeHandshake({
        hasHandshake: true,
        method: 'handshake',
        hasSession: !!(await sessionManager.getSession(ORIGIN)),
      })
    ).toBe('connect-first');
    expect(await new CryptoHandler().loadSession(ORIGIN)).toBeNull();
  });

  it('leaves the session of a connected origin as it was', async () => {
    const before = await sessionManager.createSession({ origin: ORIGIN, peerPublicKey: '04aabbccdd' });
    const { request } = await sdkStart();
    const pending = await open(request);

    await pending.onApprove({ requestId: `0x${'ab'.repeat(32)}` });

    expect(await sessionManager.getSession(ORIGIN)).toEqual(before);
  });
});
