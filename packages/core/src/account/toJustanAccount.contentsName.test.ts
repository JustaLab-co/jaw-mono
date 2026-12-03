import fc from 'fast-check';
import { TypedData } from 'ox';
import { concat, encodeAbiParameters, keccak256, stringToHex, type Hex, type TypedData as ViemTypedData } from 'viem';
import { hashTypedData as erc7739HashTypedData } from 'viem/experimental/erc7739';
import { describe, expect, it } from 'vitest';
import { isSignablePrimaryType } from './toJustanAccount.js';

/**
 * Solady's own name check, byte for byte, from `_erc1271IsValidSignatureViaNestedEIP712`
 * in solady/src/accounts/ERC1271.sol. It appends a '(' to the name, flags a
 * first byte in [a-z(], then flags any byte in ", )\x00" up to the first '('.
 */
function soladyAcceptsName(name: string): boolean {
    const bytes = [...new TextEncoder().encode(name), 0x28];
    let d = (0x7fffffe000000000000010000000000n >> BigInt(bytes[0])) & 1n;
    for (let i = 0; bytes[i] !== 0x28; i++) {
        d |= (0x120100000001n >> BigInt(bytes[i])) & 1n;
    }
    return d === 0n;
}

const VERIFIER = {
    name: 'JustanAccount',
    version: '1',
    chainId: 1,
    verifyingContract: '0x00000000000000000000000000000000000000a1',
    salt: `0x${'00'.repeat(32)}`,
} as const;
const DOMAIN = { name: 'App', version: '1', chainId: 1 };

/**
 * The hash Solady rebuilds for a one-type struct in implicit mode, from the
 * contents type the envelope sends, next to the hash the passkey would sign.
 */
function hashes(name: string): { signed: Hex; rebuilt: Hex } {
    const types = { [name]: [{ name: 'v', type: 'uint256' }] } as unknown as ViemTypedData;
    const signed = erc7739HashTypedData({
        domain: DOMAIN,
        types,
        primaryType: name,
        message: { v: 1n },
        verifierDomain: VERIFIER,
    });
    const typehash = keccak256(
        stringToHex(
            `TypedDataSign(${name} contents,string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)` +
                TypedData.encodeType({ primaryType: name, types })
        )
    );
    const struct = keccak256(
        encodeAbiParameters(
            ['bytes32', 'bytes32', 'bytes32', 'bytes32', 'uint256', 'address', 'bytes32'].map((type) => ({ type })),
            [
                typehash,
                TypedData.hashStruct({ data: { v: 1n }, primaryType: name, types }),
                keccak256(stringToHex(VERIFIER.name)),
                keccak256(stringToHex(VERIFIER.version)),
                1n,
                VERIFIER.verifyingContract,
                VERIFIER.salt,
            ]
        )
    );
    const rebuilt = keccak256(concat(['0x1901', TypedData.hashDomain({ domain: DOMAIN, types }), struct]));
    return { signed, rebuilt };
}

// Biased toward the characters each rule cares about, so every branch shows up often.
const nameChar = fc.oneof(
    fc.constantFrom('a', 'z', 'A', 'Z', '_', '$', '0', '9', '(', ')', ',', ' ', '\x00', ':', '.', '-', 'é'),
    fc.string({ minLength: 1, maxLength: 1, unit: 'binary' })
);
const name = fc.array(nameChar, { maxLength: 12 }).map((chars) => chars.join(''));

describe('isSignablePrimaryType', () => {
    it('never accepts a name Solady corrupts', () => {
        fc.assert(
            fc.property(name, (n) => {
                if (isSignablePrimaryType(n)) expect(soladyAcceptsName(n)).toBe(true);
            }),
            { numRuns: 20000 }
        );
    });

    it('accepts exactly the names whose signed hash the contract rebuilds', () => {
        fc.assert(
            fc.property(
                name.filter((n) => n.length > 0 && soladyAcceptsName(n) && !n.includes('(')),
                (n) => {
                    const { signed, rebuilt } = hashes(n);
                    expect(isSignablePrimaryType(n)).toBe(signed === rebuilt);
                }
            ),
            { numRuns: 2000 }
        );
    });

    it.each(['Mail', 'Permit', 'Permit2', '_x', '0x'])('accepts %j', (n) => {
        expect(isSignablePrimaryType(n)).toBe(true);
    });

    it.each([
        '',
        'permit',
        'mail',
        'Per mit',
        'Per,mit',
        'Per)mit',
        'Per(mit',
        'Permit\x00',
        'A:B',
        'Foo$',
        'Émail',
        'EIP712Domain',
    ])('refuses %j', (n) => {
        expect(isSignablePrimaryType(n)).toBe(false);
    });
});
