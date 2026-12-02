/**
 * A passkey's proof, as the recovery contracts verify it.
 *
 * A passkey guardian approves a recovery, and a passkey owner signs an admin
 * batch, with a WebAuthn assertion whose challenge is the digest.
 * `SignatureProofLib.isValidPasskeyProof` decodes it as Solady's
 * `WebAuthnAuth` and checks it against the raw public key, for both. The
 * proof bytes here were encoded by `cast abi-encode` from that struct and
 * accepted by `SignatureRecoveryProvider.verify`, called by the recovery
 * manager on a local anvil where both contracts sit at the SDK's addresses.
 * So these tests hold the SDK's encoder to bytes the contract accepted, not to
 * a shape this repository wrote down. See vectors/README.md for the commands.
 */
import { readFileSync } from 'node:fs';
import { concat, decodeFunctionResult, hashTypedData, toFunctionSelector, type Address, type Hex } from 'viem';
import type { WebAuthnAccount } from 'viem/account-abstraction';
import * as Base64 from 'ox/Base64';
import { describe, expect, it } from 'vitest';

import { sign, toWebAuthnSignature } from '../account/toJustanAccount.js';
import { recoverTypedData } from './recovery.js';
import { SIGNATURE_RECOVERY_PROVIDER_ABI } from './recoveryAbi.js';

type PasskeyProofVector = {
    description: string;
    input: {
        publicKey: Hex;
        account: Address;
        subject: Hex;
        salt: Hex;
        expiry: number;
        authenticatorData: Hex;
        clientDataJSON: string;
        challengeIndex: number;
        typeIndex: number;
        r: Hex;
        s: Hex;
    };
    /** The provider's `recoverDigest` for the inputs, with the manager as the caller */
    digest: Hex;
    /** The proof `verify` accepted */
    expected: Hex;
    /** What `verify` returned: its own selector */
    verifyReturnData: Hex;
};

/** Read rather than imported, so the vector stays plain data with no build wiring. */
const vector: PasskeyProofVector = JSON.parse(
    readFileSync(new URL('../../vectors/recovery-passkey-proof.json', import.meta.url), 'utf8')
);
const { input } = vector;

/** The signature as a device's authenticator hands it back: r and s, 64 bytes. */
const signature = concat([input.r, input.s]);

describe("a passkey's recovery proof, against a proof the contract accepted", () => {
    it('signs the digest the provider computes for the approval', () => {
        const { account, subject, salt, expiry } = input;

        expect(hashTypedData(recoverTypedData({ account, subject, salt, expiry }))).toBe(vector.digest);
    });

    it('carries that digest as the WebAuthn challenge, base64url without padding', () => {
        const parsed = JSON.parse(input.clientDataJSON) as { type: string; challenge: string };

        expect(parsed.type).toBe('webauthn.get');
        expect(parsed.challenge).toBe(Base64.fromHex(vector.digest, { url: true, pad: false }));
    });

    it('points challengeIndex and typeIndex at the keys the verifier compares', () => {
        expect(input.clientDataJSON.slice(input.challengeIndex).startsWith('"challenge":"')).toBe(true);
        expect(input.clientDataJSON.slice(input.typeIndex).startsWith('"type":"webauthn.get"')).toBe(true);
    });

    it('encodes the assertion into the proof bytes the provider accepted', () => {
        expect(
            toWebAuthnSignature({
                signature,
                webauthn: {
                    authenticatorData: input.authenticatorData,
                    clientDataJSON: input.clientDataJSON,
                    challengeIndex: input.challengeIndex,
                    typeIndex: input.typeIndex,
                    userVerificationRequired: false,
                },
            })
        ).toBe(vector.expected);
    });

    it('produces the accepted proof from a device answer that leaves out the offsets', async () => {
        const asked: Hex[] = [];
        // The device: it signs the challenge it is handed and returns the
        // assertion, without the offsets, as a platform authenticator does.
        const owner = {
            id: 'credential',
            publicKey: input.publicKey,
            type: 'webAuthn',
            sign: async ({ hash }: { hash: Hex }) => {
                asked.push(hash);
                return {
                    signature,
                    webauthn: {
                        authenticatorData: input.authenticatorData,
                        clientDataJSON: input.clientDataJSON,
                    },
                    raw: {} as never,
                };
            },
        } as unknown as WebAuthnAccount;

        const proof = await sign({ hash: vector.digest, owner });

        expect(asked).toEqual([vector.digest]);
        expect(proof).toBe(vector.expected);
    });

    it('was accepted: verify answered with its own selector', () => {
        expect(
            decodeFunctionResult({
                abi: SIGNATURE_RECOVERY_PROVIDER_ABI,
                functionName: 'verify',
                data: vector.verifyReturnData,
            })
        ).toBe(toFunctionSelector('verify(address,bytes,bytes32,uint256,bytes,bytes)'));
    });
});
