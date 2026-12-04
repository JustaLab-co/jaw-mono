import {
  deriveSharedSecret,
  encryptContent,
  exportKeyToHexString,
  generateKeyPair,
  importKeyFromHexString,
  standardErrorCodes,
  type MessageID,
  type RPCRequestMessage,
  type RPCResponseMessage,
} from '@jaw.id/core';
import { SDKRequestType, type AppMetadata } from './sdk-types';
import type { PendingRequest } from '../utils/types';

export interface StartRecoveryHandshakeOptions {
  /** The handshake, as the SDK sent it: `handshake.method` is `wallet_startRecovery`. */
  request: RPCRequestMessage;
  /** The origin the handshake came from. */
  origin: string;
  metadata: AppMetadata | null;
  chain: PendingRequest['chain'];
  /** Posts a message to the SDK. */
  send: (message: RPCResponseMessage) => void;
  /** Answers the handshake with an unencrypted failure, as every handshake refusal does, with its `data` when it has one. */
  refuse: (code: number, message: string, data?: unknown) => void;
  /** The request is answered: the flow lets go of the screen. */
  release: () => void;
}

/**
 * The pending request for a recovery start sent as its own handshake.
 *
 * The answer is encrypted with a key pair made for this handshake alone and the
 * key the SDK sent with it, and it goes out as the handshake's response. No
 * session is read, created or changed for the origin: a connected app keeps its
 * session as it is, and an app that never connected is left with none, so this
 * handshake reaches the start screen and nothing else. The request is a recovery
 * start whatever its params say.
 *
 * @throws when the SDK's key is not a P-256 public key; nothing is shown
 */
export async function startRecoveryHandshake({
  request,
  origin,
  metadata,
  chain,
  send,
  refuse,
  release,
}: StartRecoveryHandshakeOptions): Promise<PendingRequest> {
  const keys = await generateKeyPair();
  const sharedSecret = await deriveSharedSecret(
    keys.privateKey,
    await importKeyFromHexString('public', request.sender)
  );
  const publicKey = await exportKeyToHexString('public', keys.publicKey);
  const params = 'handshake' in request.content ? request.content.handshake.params : undefined;

  return {
    origin,
    type: SDKRequestType.START_RECOVERY,
    requestId: request.id || '',
    correlationId: request.correlationId || '',
    metadata,
    method: 'wallet_startRecovery',
    params: Array.isArray(params) ? params : [],
    chain,
    onApprove: async (result: unknown) => {
      release();
      send({
        requestId: request.id,
        id: crypto.randomUUID() as MessageID,
        sender: publicKey,
        correlationId: request.correlationId,
        content: { encrypted: await encryptContent({ result: { value: result } }, sharedSecret) },
        timestamp: new Date(),
      });
    },
    onReject: async (error: string, errorCode?: number, data?: unknown) => {
      release();
      const code = errorCode ?? standardErrorCodes.provider.userRejectedRequest;
      const message = error || 'User rejected the request';
      if (data === undefined) refuse(code, message);
      else refuse(code, message, data);
    },
  };
}
