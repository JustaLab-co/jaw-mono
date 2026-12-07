/**
 * Replays the signature envelope through Solady's own verification and checks
 * that whatever the account agrees to sign would validate on chain.
 *
 * `soladyHash` follows `_erc1271IsValidSignatureViaNestedEIP712` in
 * solady/src/accounts/ERC1271.sol (v0.1.10, pinned by the justanaccount
 * submodule) for the `TypedDataSign` branch: it reads the app domain, contents
 * hash and contents description off the end of the signature, splits explicit
 * from implicit mode, checks the contents name and rebuilds the hash.
 */
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import {
    bytesToString,
    concat,
    createPublicClient,
    custom,
    encodeAbiParameters,
    hashTypedData,
    hexToNumber,
    keccak256,
    pad,
    size,
    slice,
    stringToHex,
    toBytes,
    type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { hashTypedData as erc7739HashTypedData } from 'viem/experimental/erc7739';
import { describe, expect, it } from 'vitest';
import * as TypedDataOx from 'ox/TypedData';
import { toJustanAccount, unsignableReason, wrapTypedDataSignature } from './toJustanAccount.js';
import { CONTRACT_NAME, CONTRACT_VERSION } from '../constants.js';

const owner = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const address = '0xf470E70a46414C7aCb92aD6771da22b611C97303';
const client = createPublicClient({
    chain: foundry,
    transport: custom({
        request: async ({ method }) => (method === 'eth_getCode' ? '0x01' : null),
    }),
});
const verifier = {
    name: CONTRACT_NAME,
    version: CONTRACT_VERSION,
    chainId: foundry.id,
    verifyingContract: address,
    salt: pad('0x0'),
} as const;

type Field = { name: string; type: string };
type Request = {
    domain: Record<string, unknown>;
    types: Record<string, Field[]>;
    primaryType: string;
    message: object;
};

/** The hash the contract would check the passkey signature against, or null when it never could. */
function soladyHash(dappHash: Hex, signature: Hex): Hex | null {
    const end = size(signature) - 2;
    const c = hexToNumber(slice(signature, end));
    const description = toBytes(slice(signature, end - c, end));
    const app = slice(signature, end - c - 64, end - c - 32);
    const contents = slice(signature, end - c - 32, end - c);

    // Otherwise the contract takes the PersonalSign path, which this signature is not.
    if (keccak256(concat(['0x1901', app, contents])) !== dappHash) return null;

    let name = description;
    let type = description;
    if (description[c - 1] !== 0x29) {
        let e = 0;
        do e++;
        while (e < c && description[c - 1 - e] !== 0x29);
        type = description.slice(0, c - e);
        name = description.slice(c - e);
    }
    const scan = [...name, 0x28];
    let d = (0x7fffffe000000000000010000000000n >> BigInt(scan[0])) & 1n;
    let i = 0;
    for (; scan[i] !== 0x28; i++) d |= (0x120100000001n >> BigInt(scan[i])) & 1n;
    if (d) return null;

    const typehash = keccak256(
        stringToHex(
            `TypedDataSign(${bytesToString(new Uint8Array(scan.slice(0, i)))} contents,string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)` +
                bytesToString(type)
        )
    );
    const struct = keccak256(
        encodeAbiParameters(
            ['bytes32', 'bytes32', 'bytes32', 'bytes32', 'uint256', 'address', 'bytes32'].map((t) => ({ type: t })),
            [
                typehash,
                contents,
                keccak256(stringToHex(verifier.name)),
                keccak256(stringToHex(verifier.version)),
                BigInt(verifier.chainId),
                verifier.verifyingContract,
                verifier.salt,
            ]
        )
    );
    return keccak256(concat(['0x1901', app, struct]));
}

/**
 * `encodeType` as EIP-712 defines it: a field whose type, less any array suffix, is
 * a key of `types` is a struct, whatever characters its name holds.
 */
function eip712EncodeType({ primaryType, types }: Request): string {
    const reached = new Set<string>();
    const visit = (name: string) => {
        if (reached.has(name) || !Object.hasOwn(types, name)) return;
        reached.add(name);
        for (const f of types[name]) visit(f.type.replace(/(\[\d*\])+$/, ''));
    };
    visit(primaryType);
    reached.delete(primaryType);
    return [primaryType, ...[...reached].sort()]
        .map((t) => `${t}(${types[t].map((f) => `${f.type} ${f.name}`).join(',')})`)
        .join('');
}

/** Whether the hash viem signs for the app is the EIP-712 hash a contract would check. */
function hashesAsEip712(request: Request): boolean {
    return TypedDataOx.encodeType(request as never) === eip712EncodeType(request);
}

/** Signs `request` and says whether the contract would accept it, or 'refused' when the account will not sign. */
async function onChain(request: Request): Promise<'valid' | 'invalid' | 'refused'> {
    const account = await toJustanAccount({ client, owners: [owner], address });
    let signature: Hex;
    try {
        signature = await account.signTypedData(request as never);
    } catch {
        return 'refused';
    }
    const signed = erc7739HashTypedData({ ...request, verifierDomain: verifier } as never);
    if (!hashesAsEip712(request)) return 'invalid';
    return soladyHash(hashTypedData(request as never), signature) === signed ? 'valid' : 'invalid';
}

/**
 * The same replay for the envelope the account would send with its refusal rule
 * turned off. An envelope that cannot even be built carries no valid signature.
 */
function guardOff(request: Request): 'valid' | 'invalid' {
    let envelope: Hex;
    try {
        envelope = wrapTypedDataSignature({ ...request, signature: '0x' } as never);
    } catch {
        return 'invalid';
    }
    const signed = erc7739HashTypedData({ ...request, verifierDomain: verifier } as never);
    if (!hashesAsEip712(request)) return 'invalid';
    return soladyHash(hashTypedData(request as never), envelope) === signed ? 'valid' : 'invalid';
}

const DOMAIN = { name: 'App', version: '1', chainId: 1 };

/** Read rather than imported, so the vectors stay plain data with no build wiring. */
const vectors: { primaryType: string; field: string; signable: boolean }[] = JSON.parse(
    readFileSync(new URL('./signableTypedData.vectors.json', import.meta.url), 'utf8')
);

// Two structs, so the primary sorts either side of its dependency and both
// implicit and explicit mode come up. Names draw on the characters Solady and
// the envelope's type sort read.
const ident = fc
    .array(
        fc.oneof(
            { arbitrary: fc.constantFrom('A', 'M', 'Z', '_', '0'), weight: 6 },
            { arbitrary: fc.constantFrom('a', 'z', ')', '(', ',', ' ', ':', '$'), weight: 1 }
        ),
        { minLength: 1, maxLength: 4 }
    )
    .map((cs) => cs.join(''));
const request = fc
    .record({ primary: ident, dep: ident, field: ident, depField: ident })
    .filter(({ primary, dep, field }) => primary !== dep && field !== 'p')
    .map(
        ({ primary, dep, field, depField }): Request => ({
            domain: DOMAIN,
            types: {
                [primary]: [
                    { name: 'p', type: dep },
                    { name: field, type: 'uint256' },
                ],
                [dep]: [{ name: depField, type: 'string' }],
            },
            primaryType: primary,
            message: { p: { [depField]: 'x' }, [field]: 1n },
        })
    );

describe('a signature the account agrees to make', () => {
    it('validates on chain', async () => {
        await fc.assert(
            fc.asyncProperty(request, async (r) => {
                expect(await onChain(r)).not.toBe('invalid');
            }),
            { numRuns: 400 }
        );
    });

    it('is refused only when it would not validate', async () => {
        await fc.assert(
            fc.asyncProperty(request, async (r) => {
                if (guardOff(r) === 'valid') expect(await onChain(r)).toBe('valid');
            }),
            { numRuns: 400 }
        );
    });

    // Types the primary type never reaches are not in the contents type or the hash.
    it.each([
        ['a ")" in a type nothing reaches', { Unused: [{ name: 'a)b', type: 'uint256' }] }],
        ['a struct named outside word characters that nothing reaches', { Per$son: [{ name: 'n', type: 'string' }] }],
        ['a type that is a string', { Junk: 'x' }],
        ['a type that is null', { Junk: null }],
        ['a type with a null field', { Junk: [null] }],
        ['a type with a field without a name', { Junk: [{ type: 'uint256' }] }],
    ])('validates with %s', async (_label, extra) => {
        const r = {
            domain: DOMAIN,
            types: { Permit: [{ name: 'value', type: 'uint256' }], ...extra },
            primaryType: 'Permit',
            message: { value: 1n },
        } as unknown as Request;
        expect(await onChain(r)).toBe('valid');
    });

    // "Mail(Person p,uint256 a)b)Person(string n)" splits into "Mail(Person p,uint256 a)",
    // "b)" and "Person(string n)", and "b)" sorts last, so the contract rebuilds another type.
    it('refuses a ")" the sort moves, which would not validate', async () => {
        const r: Request = {
            domain: DOMAIN,
            types: {
                Mail: [
                    { name: 'p', type: 'Person' },
                    { name: 'a)b', type: 'uint256' },
                ],
                Person: [{ name: 'n', type: 'string' }],
            },
            primaryType: 'Mail',
            message: { p: { n: 'x' }, 'a)b': 1n },
        };
        expect(guardOff(r)).toBe('invalid');
        expect(await onChain(r)).toBe('refused');
    });

    it('validates with a ")" in a dependency the sort keeps in place', async () => {
        const r: Request = {
            domain: DOMAIN,
            types: { Mail: [{ name: 'p', type: 'Person' }], Person: [{ name: 'a)b', type: 'string' }] },
            primaryType: 'Mail',
            message: { p: { 'a)b': 'x' } },
        };
        expect(await onChain(r)).toBe('valid');
    });

    // viem reads a field type only up to its first non-word character, so it hashes
    // "Mail(Per$son p)" without "Per$son(string n)", which is not the EIP-712 hash.
    it.each([
        ['Per$son', { n: 'x' }],
        ['Per$son[]', [{ n: 'x' }]],
    ])('refuses a reached struct named %j, whose hash is not EIP-712', async (type, p) => {
        const r: Request = {
            domain: DOMAIN,
            types: { Mail: [{ name: 'p', type }], Per$son: [{ name: 'n', type: 'string' }] },
            primaryType: 'Mail',
            message: { p },
        };
        expect(guardOff(r)).toBe('invalid');
        expect(await onChain(r)).toBe('refused');
    });

    // viem takes any type ending in ']' as an array of what comes before its last '[',
    // so its hash follows Per$son while the type string never defines it.
    it.each([
        ['Per$son]', [{ n: 'x' }]],
        ['Per$son]]', [[{ n: 'x' }]]],
        ['Per$son[2]x]', [{ n: 'x' }]],
    ])('refuses a struct named "Per$son" that the hash reaches through %j', async (type, p) => {
        const request = (field: string): Request => ({
            domain: DOMAIN,
            types: { Mail: [{ name: 'p', type }], Per$son: [{ name: field, type: 'string' }] },
            primaryType: 'Mail',
            message: { p: JSON.parse(JSON.stringify(p).replaceAll('"n"', `"${field}"`)) },
        });
        expect(TypedDataOx.encodeType(request('n') as never)).toBe(`Mail(${type} p)`);
        expect(hashTypedData(request('n') as never)).not.toBe(hashTypedData(request('m') as never));
        expect(await onChain(request('n'))).toBe('refused');
    });

    // viem hashes a type that is itself a key of types as that struct before it reads
    // the type as an array, so a struct named "Foo]" is followed, never defined.
    it.each([
        ['Foo]', { n: 'x' }],
        ['Foo][]', [{ n: 'x' }]],
    ])('refuses a struct named "Foo]" that the hash reaches through %j', async (type, p) => {
        const r: Request = {
            domain: DOMAIN,
            types: { Mail: [{ name: 'p', type }], 'Foo]': [{ name: 'n', type: 'string' }] },
            primaryType: 'Mail',
            message: { p },
        };
        expect(TypedDataOx.encodeType(r as never)).toBe(`Mail(${type} p)`);
        expect(guardOff(r)).toBe('invalid');
        expect(await onChain(r)).toBe('refused');
    });

    it.each([
        ['Per$son[2][]', 'Per$son'],
        ['Per$son[x]', 'Per$son'],
        ['Per$son]', 'Per$son'],
        ['Foo]', 'Foo]'],
        ['Foo][]', 'Foo]'],
        ['A[1]$', 'A[1]$'],
    ])('names the struct the field type %j refers to', (type, struct) => {
        const types = { Mail: [{ name: 'p', type }], [struct]: [{ name: 'n', type: 'string' }] };
        expect(unsignableReason('Mail', types)).toContain(JSON.stringify(struct));
    });

    // ENGR-1588: viem reads any type ending in ']' as an array of what comes before its
    // last '[', or of the type less its last character when it has no '['. None of these is
    // EIP-712's Type[n] or Type[], so the hash viem signs is not the EIP-712 one.
    it.each([
        ['0]', '0', [{ n: 'x' }]],
        ['Person]', 'Person', [{ n: 'x' }]],
        ['Person]]', 'Person', [[{ n: 'x' }]]],
        ['Person[2]x]', 'Person', [{ n: 'x' }]],
    ])('refuses a field typed %j, whose hash is not the EIP-712 one', async (type, struct, p) => {
        const r: Request = {
            domain: DOMAIN,
            types: { Mail: [{ name: 'p', type }], [struct]: [{ name: 'n', type: 'string' }] },
            primaryType: 'Mail',
            message: { p },
        };
        expect(unsignableReason(r.primaryType, r.types)).toContain(JSON.stringify(type));
        expect(guardOff(r)).toBe('invalid');
        expect(await onChain(r)).toBe('refused');
    });

    it('refuses a field typed "0]" in a dependency, not only in the primary type', async () => {
        const r: Request = {
            domain: DOMAIN,
            types: {
                Mail: [{ name: 'h', type: 'Holder' }],
                Holder: [{ name: 'p', type: '0]' }],
                '0': [{ name: 'n', type: 'string' }],
            },
            primaryType: 'Mail',
            message: { h: { p: [{ n: 'x' }] } },
        };
        expect(unsignableReason(r.primaryType, r.types)).toContain('"0]"');
        expect(guardOff(r)).toBe('invalid');
        expect(await onChain(r)).toBe('refused');
    });

    it.each([
        ['Person[]', [{ n: 'x' }]],
        ['Person[2]', [{ n: 'x' }, { n: 'y' }]],
        ['Person[2][]', [[{ n: 'x' }, { n: 'y' }]]],
    ])('validates with a field typed %j', async (type, p) => {
        const r: Request = {
            domain: DOMAIN,
            types: { Mail: [{ name: 'p', type }], Person: [{ name: 'n', type: 'string' }] },
            primaryType: 'Mail',
            message: { p },
        };
        expect(await onChain(r)).toBe('valid');
    });

    it.each([
        ['implicit mode', 'Mail', 'Person'],
        ['explicit mode', 'Zed', 'Alpha'],
    ])('validates in %s', async (_mode, primary, dep) => {
        const r: Request = {
            domain: DOMAIN,
            types: { [primary]: [{ name: 'p', type: dep }], [dep]: [{ name: 'n', type: 'string' }] },
            primaryType: primary,
            message: { p: { n: 'x' } },
        };
        expect(await onChain(r)).toBe('valid');
    });

    // The same cases the Lean model of this rule pins in lean/Model/SignableTypedData.lean.
    it.each(vectors)('replays $primaryType with field $field', async ({ primaryType, field, signable }) => {
        const r: Request = {
            domain: DOMAIN,
            types: {
                [primaryType]: [
                    { name: 'p', type: 'Holder' },
                    { name: field, type: 'uint256' },
                ],
                Holder: [{ name: 'wallet', type: 'address' }],
            },
            primaryType,
            message: { p: { wallet: address }, [field]: 1n },
        };
        expect(unsignableReason(r.primaryType, r.types) === undefined).toBe(signable);
        expect(await onChain(r)).toBe(signable ? 'valid' : 'refused');
        expect(guardOff(r)).toBe(signable ? 'valid' : 'invalid');
    });
});
