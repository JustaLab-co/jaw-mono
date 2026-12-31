import { decodeAbiParameters, keccak256, parseAbiParameters } from 'viem';
import { describe, expect, it } from 'vitest';
import { WEBAUTHN_STUB_SIGNATURE } from './toJustanAccount.js';

describe('WEBAUTHN_STUB_SIGNATURE', () => {
    // The hash of the bytes as they were inline in getStubSignature. Other bytes change every gas estimate.
    it('is the signature getStubSignature has always returned', () => {
        expect(keccak256(WEBAUTHN_STUB_SIGNATURE)).toBe(
            '0xe4f583825378a6bd1ac442d7f7a4c23ce805c81cdcbf6c0738170818b1e33b86'
        );
    });

    it('reads as a passkey signature of owner 0', () => {
        const [{ ownerIndex, signatureData }] = decodeAbiParameters(
            parseAbiParameters('(uint256 ownerIndex, bytes signatureData)'),
            WEBAUTHN_STUB_SIGNATURE
        );
        const [auth] = decodeAbiParameters(
            parseAbiParameters(
                '(bytes authenticatorData, string clientDataJSON, uint256 challengeIndex, uint256 typeIndex, bytes32 r, bytes32 s)'
            ),
            signatureData
        );
        expect(ownerIndex).toBe(0n);
        expect(JSON.parse(auth.clientDataJSON)).toMatchObject({ type: 'webauthn.get', origin: 'https://keys.jaw.id' });
    });
});
