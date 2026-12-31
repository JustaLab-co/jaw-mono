import { P256, PublicKey, WebAuthnP256 } from 'ox';
import { hashTypedData, type Hex, type TypedDataDefinition } from 'viem';
import type { WebAuthnAccount } from 'viem/account-abstraction';

/** A passkey without a browser: a P-256 key that signs what an authenticator would. */
export function softPasskey(privateKey: Hex = P256.randomPrivateKey(), rpId = 'keys.jaw.id'): WebAuthnAccount {
  const publicKey = PublicKey.toHex(P256.getPublicKey({ privateKey }), { includePrefix: false });
  const sign = async ({ hash }: { hash: Hex }) => {
    const { payload, metadata } = WebAuthnP256.getSignPayload({
      challenge: hash,
      origin: 'https://keys.jaw.id',
      rpId,
    });
    const { r, s } = P256.sign({ payload, privateKey, hash: true });
    const word = (n: bigint) => n.toString(16).padStart(64, '0');
    return { signature: `0x${word(r)}${word(s)}` as Hex, webauthn: metadata, raw: {} as never };
  };
  return {
    type: 'webAuthn',
    id: 'soft-passkey',
    publicKey,
    sign,
    signTypedData: async (data: TypedDataDefinition) => sign({ hash: hashTypedData(data) }),
    signMessage: async () => {
      throw new Error('not needed here');
    },
  } as unknown as WebAuthnAccount;
}
