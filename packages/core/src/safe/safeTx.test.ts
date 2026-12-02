import { describe, expect, it } from 'vitest';
import { encodeFunctionData, hashTypedData, parseAbi, type Address, type Hex } from 'viem';

import {
    analyzeSafeTx,
    decodeApproveHash,
    decodeExecTransaction,
    describeSafeSelfCall,
    getSafeRefund,
    hashSafeTx,
    isSafeMultiSendCallOnly,
    readSafeTxTypedData,
    SAFE_TX_TYPES,
    unpackMultiSend,
    type SafeTx,
} from './safeTx.js';

const SAFE: Address = '0xCebA5C17E9E57ac4DCbbc14d1304F4d98876bEF0';
const USDC: Address = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const RECIPIENT: Address = '0x65Dca2A2E86e9a02A4169dCb0D6dE0a8a2D921e0';
const OWNER: Address = '0xaf75c93ec87616FcF06C13baE41DFF436C49740A';
const ZERO: Address = '0x0000000000000000000000000000000000000000';
const MULTI_SEND_1_5_0: Address = '0xA83c336B20401Af773B6219BA5027174338D1836';

// transfer(RECIPIENT, 100000), from `cast calldata`.
const TRANSFER: Hex =
    '0xa9059cbb00000000000000000000000065dca2a2e86e9a02a4169dcb0d6de0a8a2d921e000000000000000000000000000000000000000000000000000000000000186a0';

const SAFE_ABI = parseAbi([
    'function addOwnerWithThreshold(address owner, uint256 _threshold)',
    'function removeOwner(address prevOwner, address owner, uint256 _threshold)',
    'function swapOwner(address prevOwner, address oldOwner, address newOwner)',
    'function changeThreshold(uint256 _threshold)',
    'function enableModule(address module)',
    'function disableModule(address prevModule, address module)',
    'function setGuard(address guard)',
    'function setModuleGuard(address moduleGuard)',
    'function setFallbackHandler(address handler)',
]);

function typedData(overrides: Record<string, unknown> = {}) {
    return {
        domain: { chainId: 84532, verifyingContract: SAFE },
        types: SAFE_TX_TYPES,
        primaryType: 'SafeTx',
        message: {
            to: USDC,
            value: '0',
            data: TRANSFER,
            operation: 0,
            safeTxGas: '0',
            baseGas: '0',
            gasPrice: '0',
            gasToken: ZERO,
            refundReceiver: ZERO,
            nonce: '3',
        },
        ...overrides,
    };
}

function tx(overrides: Partial<SafeTx> = {}): Omit<SafeTx, 'nonce'> {
    return {
        to: USDC,
        value: 0n,
        data: TRANSFER,
        operation: 0,
        safeTxGas: 0n,
        baseGas: 0n,
        gasPrice: 0n,
        gasToken: ZERO,
        refundReceiver: ZERO,
        ...overrides,
    };
}

describe('readSafeTxTypedData', () => {
    it('reads the Safe, the chain and every SafeTx field', () => {
        expect(readSafeTxTypedData(typedData())).toEqual({
            chainId: 84532,
            safe: SAFE,
            tx: {
                to: USDC,
                value: 0n,
                data: TRANSFER,
                operation: 0,
                safeTxGas: 0n,
                baseGas: 0n,
                gasPrice: 0n,
                gasToken: ZERO,
                refundReceiver: ZERO,
                nonce: 3n,
            },
        });
    });

    it('accepts a request with no declared EIP712Domain, numbers as numbers, and a lowercase Safe', () => {
        const request = readSafeTxTypedData(
            typedData({
                types: { SafeTx: SAFE_TX_TYPES.SafeTx },
                domain: { chainId: 84532, verifyingContract: SAFE.toLowerCase() },
                message: { ...typedData().message, value: 5, nonce: 0 },
            })
        );

        expect(request?.chainId).toBe(84532);
        expect(request?.safe).toBe(SAFE);
        expect(request?.tx.value).toBe(5n);
        expect(request?.tx.nonce).toBe(0n);
    });

    it.each(['84532', '0x14a34'])(
        'is null for a chainId given as the string %s with no declared EIP712Domain, which the signer leaves out of the domain',
        (chainId) => {
            const request = typedData({
                types: { SafeTx: SAFE_TX_TYPES.SafeTx },
                domain: { chainId, verifyingContract: SAFE },
            });
            // The request signs a domain of verifyingContract alone, so it can't approve the
            // Safe transaction a screen would describe.
            expect(
                hashTypedData(request as Parameters<typeof hashTypedData>[0]) ===
                    hashTypedData({ ...request, domain: { chainId: 84532, verifyingContract: SAFE } } as never)
            ).toBe(false);
            expect(readSafeTxTypedData(request)).toBeNull();
        }
    );

    it.each(['84532', '0x14a34'])(
        'reads a chainId given as the string %s when EIP712Domain is declared, since the signer then hashes it as a uint256',
        (chainId) => {
            // The account signs with the declared EIP712Domain, so this request signs exactly what
            // the numeric one does (see toJustanAccount.test.ts), and must get the Safe view.
            const request = typedData({ domain: { chainId, verifyingContract: SAFE } });
            const read = readSafeTxTypedData(request);
            expect(read?.chainId).toBe(84532);
            expect(hashTypedData(request as Parameters<typeof hashTypedData>[0])).toBe(hashSafeTx(read as never));
        }
    );

    it('reads a chainId given as a bigint', () => {
        expect(readSafeTxTypedData(typedData({ domain: { chainId: 84532n, verifyingContract: SAFE } }))?.chainId).toBe(
            84532
        );
    });

    it('reads empty data given as 0x', () => {
        expect(readSafeTxTypedData(typedData({ message: { ...typedData().message, data: '0x' } }))?.tx.data).toBe('0x');
    });

    it.each([
        ['another primary type', { primaryType: 'Permit' }],
        [
            'SafeTx fields in another order',
            { types: { ...SAFE_TX_TYPES, SafeTx: [...SAFE_TX_TYPES.SafeTx].reverse() } },
        ],
        [
            'a renamed SafeTx field',
            {
                types: {
                    ...SAFE_TX_TYPES,
                    SafeTx: SAFE_TX_TYPES.SafeTx.map((f) => (f.name === 'to' ? { ...f, name: 'recipient' } : f)),
                },
            },
        ],
        [
            'a domain with a name and no declared EIP712Domain, which the signer then hashes',
            {
                types: { SafeTx: SAFE_TX_TYPES.SafeTx },
                domain: { name: 'Safe', chainId: 84532, verifyingContract: SAFE },
            },
        ],
        [
            'a declared domain type with a name',
            {
                types: {
                    ...SAFE_TX_TYPES,
                    EIP712Domain: [{ name: 'name', type: 'string' }, ...SAFE_TX_TYPES.EIP712Domain],
                },
            },
        ],
        ['no Safe address', { domain: { chainId: 84532 } }],
        ['chain id 0', { domain: { chainId: 0, verifyingContract: SAFE } }],
    ])('is null for %s', (_, overrides) => {
        expect(readSafeTxTypedData(typedData(overrides))).toBeNull();
    });

    it.each([
        ['operation 2', { operation: 2 }],
        ['a negative value', { value: '-1' }],
        ['a fractional value', { value: 1.5 }],
        ['a value past uint256', { value: (2n ** 256n).toString() }],
        ['a malformed address', { to: '0x1234' }],
        // The signer refuses these, so they are not read as empty data.
        ['null data', { data: null }],
        ['missing data', { data: undefined }],
        ['empty-string data', { data: '' }],
        ['a missing nonce', { nonce: undefined }],
    ])('is null for a message with %s', (_, fields) => {
        expect(readSafeTxTypedData(typedData({ message: { ...typedData().message, ...fields } }))).toBeNull();
    });

    // Each of these signs exactly as the plain request does (see toJustanAccount.test.ts), so it
    // approves the same Safe transaction and must get the Safe view and its warnings.
    it.each([
        ['a uint with spaces', { message: { nonce: ' 3 ' } }],
        ['a uint with a plus sign', { message: { gasPrice: '+0' } }],
        ['a uint in upper-case hex', { message: { value: '0X0' } }],
        ['a uint in binary', { message: { nonce: '0b11' } }],
        ['a uint in octal', { message: { nonce: '0o3' } }],
        ['an operation with a space', { message: { operation: ' 0' } }],
        ['a chainId with a space', { domain: { chainId: ' 84532', verifyingContract: SAFE } }],
        ['a chainId in upper-case hex', { domain: { chainId: '0X14A34', verifyingContract: SAFE } }],
        [
            'a domain key the declared EIP712Domain leaves out',
            { domain: { name: 'Safe', chainId: 84532, verifyingContract: SAFE } },
        ],
        ['a type nothing refers to', { types: { ...SAFE_TX_TYPES, Extra: [{ name: 'x', type: 'uint256' }] } }],
    ])('reads %s, which signs as the plain request', (_, { message, ...overrides }: Record<string, any>) => {
        const plain = readSafeTxTypedData(typedData());
        const request = typedData({ ...overrides, message: { ...typedData().message, ...message } });
        expect(readSafeTxTypedData(request)).toEqual(plain);
        expect(hashTypedData(request as Parameters<typeof hashTypedData>[0])).toBe(hashSafeTx(plain as never));
    });

    it('reads odd-length data as the signer does, with a leading 0', () => {
        const request = typedData({ message: { ...typedData().message, data: '0xabc' } });
        expect(readSafeTxTypedData(request)?.tx.data).toBe('0x0abc');
    });

    it.each([null, undefined, 'SafeTx', 42, {}])('is null for %s', (input) => {
        expect(readSafeTxTypedData(input)).toBeNull();
    });
});

describe('decodeExecTransaction', () => {
    // `cast calldata 'execTransaction(...)' USDC 0 TRANSFER 0 0 0 0 0x0 0x0 <OWNER's approved-hash entry>`
    const EXEC: Hex =
        '0x6a761202000000000000000000000000036cbd53842c5426634e7929541ec2318f3dcf7e0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000014000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001c00000000000000000000000000000000000000000000000000000000000000044a9059cbb00000000000000000000000065dca2a2e86e9a02a4169dcb0d6de0a8a2d921e000000000000000000000000000000000000000000000000000000000000186a0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000041000000000000000000000000af75c93ec87616fcf06c13bae41dff436c49740a00000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000';

    // `cast calldata 'execTransaction(...)' MULTI_SEND_1_5_0 5 0x 1 50000 21000 1000000000 USDC RECIPIENT 0x`
    const EXEC_REFUND: Hex =
        '0x6a761202000000000000000000000000a83c336b20401af773b6219ba5027174338d1836000000000000000000000000000000000000000000000000000000000000000500000000000000000000000000000000000000000000000000000000000001400000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000c3500000000000000000000000000000000000000000000000000000000000005208000000000000000000000000000000000000000000000000000000003b9aca00000000000000000000000000036cbd53842c5426634e7929541ec2318f3dcf7e00000000000000000000000065dca2a2e86e9a02a4169dcb0d6de0a8a2d921e0000000000000000000000000000000000000000000000000000000000000016000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000';

    it('reads the SafeTx and the signatures an execution carries', () => {
        expect(decodeExecTransaction(EXEC)).toEqual({
            tx: tx(),
            signatures:
                '0x000000000000000000000000af75c93ec87616fcf06c13bae41dff436c49740a000000000000000000000000000000000000000000000000000000000000000001',
        });
    });

    it('reads every refund field and a delegatecall', () => {
        expect(decodeExecTransaction(EXEC_REFUND)?.tx).toEqual({
            to: MULTI_SEND_1_5_0,
            value: 5n,
            data: '0x',
            operation: 1,
            safeTxGas: 50000n,
            baseGas: 21000n,
            gasPrice: 1000000000n,
            gasToken: USDC,
            refundReceiver: RECIPIENT,
        });
    });

    it('is null for other calldata', () => {
        expect(decodeExecTransaction(TRANSFER)).toBeNull();
        expect(decodeExecTransaction('0x')).toBeNull();
    });
});

describe('decodeApproveHash', () => {
    it('reads the approved hash', () => {
        const hash: Hex = '0x4c3bf8ad4efa4993bc4db69cd00ea4fb2b3b2a57a58af15f7b2937904342df5e';
        expect(decodeApproveHash(`0xd4d9bdcd${hash.slice(2)}`)).toBe(hash);
    });

    it('is null for other calldata', () => {
        expect(decodeApproveHash(TRANSFER)).toBeNull();
    });
});

describe('unpackMultiSend', () => {
    const packed = (parts: string[]) =>
        encodeFunctionData({
            abi: parseAbi(['function multiSend(bytes transactions)']),
            args: [`0x${parts.join('')}`],
        });
    const call = (op: number, to: string, value: number, data: string) =>
        op.toString(16).padStart(2, '0') +
        to.slice(2).toLowerCase() +
        value.toString(16).padStart(64, '0') +
        ((data.length - 2) / 2).toString(16).padStart(64, '0') +
        data.slice(2);

    it('is an empty list for an empty batch', () => {
        expect(unpackMultiSend(packed([]))).toEqual([]);
    });

    it('is null for calldata that is not multiSend', () => {
        expect(unpackMultiSend(TRANSFER)).toBeNull();
    });

    it('is null when a call is cut short', () => {
        expect(unpackMultiSend(packed([call(0, USDC, 0, TRANSFER).slice(0, 100)]))).toBeNull();
    });

    it('is null when a call claims more data than the batch holds', () => {
        const overrun = call(0, USDC, 0, '0x1234').replace(/0{60}0002(1234)$/, `${'0'.repeat(60)}0010$1`);
        expect(unpackMultiSend(packed([overrun]))).toBeNull();
    });

    it('is null for an operation other than call or delegatecall', () => {
        expect(unpackMultiSend(packed([call(2, USDC, 0, '0x')]))).toBeNull();
    });
});

describe('describeSafeSelfCall', () => {
    const A = OWNER;
    const B = RECIPIENT;
    const self = (functionName: string, args: unknown[]) => ({
        value: 0n,
        data: encodeFunctionData({ abi: SAFE_ABI, functionName: functionName as never, args: args as never }),
    });

    it.each([
        ['addOwnerWithThreshold', [A, 2n], { kind: 'addOwner', owner: A, threshold: 2n }],
        ['removeOwner', [A, B, 1n], { kind: 'removeOwner', prevOwner: A, owner: B, threshold: 1n }],
        ['swapOwner', [A, B, USDC], { kind: 'swapOwner', prevOwner: A, oldOwner: B, newOwner: USDC }],
        ['changeThreshold', [3n], { kind: 'changeThreshold', threshold: 3n }],
        ['enableModule', [A], { kind: 'enableModule', module: A }],
        ['disableModule', [A, B], { kind: 'disableModule', prevModule: A, module: B }],
        ['setGuard', [A], { kind: 'setGuard', guard: A }],
        ['setModuleGuard', [A], { kind: 'setModuleGuard', moduleGuard: A }],
        ['setFallbackHandler', [A], { kind: 'setFallbackHandler', handler: A }],
    ])('names %s', (functionName, args, expected) => {
        expect(describeSafeSelfCall(self(functionName, args))).toEqual(expected);
    });

    it('names empty data with no value a rejection', () => {
        expect(describeSafeSelfCall({ value: 0n, data: '0x' })).toEqual({ kind: 'rejection' });
    });

    it('does not name a value sent to the Safe itself a rejection', () => {
        expect(describeSafeSelfCall({ value: 1n, data: '0x' })).toEqual({ kind: 'unknown', selector: null });
    });

    it('names calldata shorter than a selector by all of it, never as a value-only call', () => {
        expect(describeSafeSelfCall({ value: 0n, data: '0x01' })).toEqual({ kind: 'unknown', selector: '0x01' });
    });

    it('keeps the selector of a call it does not know', () => {
        expect(describeSafeSelfCall({ value: 0n, data: TRANSFER })).toEqual({
            kind: 'unknown',
            selector: '0xa9059cbb',
        });
    });
});

describe('getSafeRefund', () => {
    it('is null when the Safe pays nothing', () => {
        expect(getSafeRefund(tx({ safeTxGas: 50000n, baseGas: 21000n }))).toBeNull();
    });

    it('is the price per gas, the base gas and the receiver, never a maximum', () => {
        expect(
            getSafeRefund(
                tx({ safeTxGas: 50000n, baseGas: 21000n, gasPrice: 2n, gasToken: USDC, refundReceiver: RECIPIENT })
            )
        ).toEqual({ token: USDC, gasPrice: 2n, baseGas: 21000n, receiver: RECIPIENT });
    });

    it('is a refund even when safeTxGas and baseGas are 0, since Safe pays for the gas the call uses', () => {
        expect(getSafeRefund(tx({ gasPrice: 10n ** 30n, gasToken: USDC }))).toEqual({
            token: USDC,
            gasPrice: 10n ** 30n,
            baseGas: 0n,
            receiver: 'executor',
        });
    });

    it('names the native coin and the executor when those fields are zero', () => {
        expect(getSafeRefund(tx({ baseGas: 10n, gasPrice: 3n }))).toEqual({
            token: 'native',
            gasPrice: 3n,
            baseGas: 10n,
            receiver: 'executor',
        });
    });
});

describe('isSafeMultiSendCallOnly', () => {
    it('knows the v1.5.0 deployment in any case, and no older one', () => {
        expect(isSafeMultiSendCallOnly(MULTI_SEND_1_5_0)).toBe(true);
        expect(isSafeMultiSendCallOnly(MULTI_SEND_1_5_0.toLowerCase())).toBe(true);
        // v1.4.1's MultiSendCallOnly: older Safe versions are not supported.
        expect(isSafeMultiSendCallOnly('0x9641d764fc13c8b624c04430c7356c1c7c8102e2')).toBe(false);
        expect(isSafeMultiSendCallOnly(USDC)).toBe(false);
    });
});

describe('analyzeSafeTx', () => {
    const batch = (calls: Hex) => tx({ to: MULTI_SEND_1_5_0, operation: 1, data: calls });
    const multiSend = (parts: { op: number; to: Address; value: bigint; data: Hex }[]) =>
        encodeFunctionData({
            abi: parseAbi(['function multiSend(bytes transactions)']),
            args: [
                `0x${parts
                    .map(
                        (p) =>
                            p.op.toString(16).padStart(2, '0') +
                            p.to.slice(2).toLowerCase() +
                            p.value.toString(16).padStart(64, '0') +
                            ((p.data.length - 2) / 2).toString(16).padStart(64, '0') +
                            p.data.slice(2)
                    )
                    .join('')}`,
            ],
        });

    it('is the transaction itself, with no warnings, for a plain call', () => {
        expect(analyzeSafeTx(SAFE, tx())).toEqual({
            calls: [{ to: USDC, value: 0n, data: TRANSFER, operation: 0 }],
            batch: false,
            warnings: [],
        });
    });

    it('unpacks a MultiSendCallOnly batch into its calls', () => {
        const result = analyzeSafeTx(
            SAFE,
            batch(
                multiSend([
                    { op: 0, to: USDC, value: 0n, data: TRANSFER },
                    { op: 0, to: RECIPIENT, value: 7n, data: '0x' },
                ])
            )
        );

        expect(result.batch).toBe(true);
        expect(result.calls).toEqual([
            { to: USDC, value: 0n, data: TRANSFER, operation: 0 },
            { to: RECIPIENT, value: 7n, data: '0x', operation: 0 },
        ]);
        expect(result.warnings).toEqual([]);
    });

    it('flags a delegatecall to any other contract and does not read its data as a batch', () => {
        const result = analyzeSafeTx(SAFE, tx({ to: RECIPIENT, operation: 1, data: '0x12345678' }));

        expect(result.batch).toBe(false);
        expect(result.warnings).toEqual([{ kind: 'delegatecall', to: RECIPIENT }]);
    });

    it('flags a delegatecall inside a batch, which MultiSendCallOnly refuses', () => {
        const result = analyzeSafeTx(SAFE, batch(multiSend([{ op: 1, to: RECIPIENT, value: 0n, data: '0x' }])));

        expect(result.warnings).toEqual([{ kind: 'delegatecallInBatch', index: 0, to: RECIPIENT }]);
    });

    it('flags a batch it cannot read', () => {
        expect(analyzeSafeTx(SAFE, batch(TRANSFER)).warnings).toEqual([{ kind: 'unreadableBatch' }]);
    });

    it('flags a settings change, inside a batch too, with its position', () => {
        const changeThreshold = encodeFunctionData({
            abi: SAFE_ABI,
            functionName: 'changeThreshold',
            args: [1n],
        });

        expect(analyzeSafeTx(SAFE, tx({ to: SAFE, data: changeThreshold })).warnings).toEqual([
            { kind: 'settingsChange', index: 0, change: { kind: 'changeThreshold', threshold: 1n } },
        ]);
        expect(
            analyzeSafeTx(
                SAFE,
                batch(
                    multiSend([
                        { op: 0, to: USDC, value: 0n, data: TRANSFER },
                        { op: 0, to: SAFE, value: 0n, data: changeThreshold },
                    ])
                )
            ).warnings
        ).toEqual([{ kind: 'settingsChange', index: 1, change: { kind: 'changeThreshold', threshold: 1n } }]);
    });

    it('checks a batch call to the zero address as a call to the Safe itself, as MultiSendCallOnly sends it', () => {
        const addOwner = encodeFunctionData({
            abi: parseAbi(['function addOwnerWithThreshold(address owner, uint256 _threshold)']),
            args: [RECIPIENT, 1n],
        });
        const result = analyzeSafeTx(SAFE, batch(multiSend([{ op: 0, to: ZERO, value: 0n, data: addOwner }])));
        expect(result.calls).toEqual([{ operation: 0, to: SAFE, value: 0n, data: addOwner }]);
        expect(result.warnings).toEqual([
            { kind: 'settingsChange', index: 0, change: { kind: 'addOwner', owner: RECIPIENT, threshold: 1n } },
        ]);
    });

    it('does not flag a rejection, or a value-only call to the Safe, as a settings change', () => {
        expect(analyzeSafeTx(SAFE, tx({ to: SAFE, data: '0x' })).warnings).toEqual([]);
        expect(analyzeSafeTx(SAFE, tx({ to: SAFE, data: '0x', value: 1n })).warnings).toEqual([]);
    });

    it('does not take an empty call to the Safe inside a batch for a rejection, nor flag it', () => {
        const result = analyzeSafeTx(SAFE, batch(multiSend([{ op: 0, to: SAFE, value: 0n, data: '0x' }])));
        expect(result.warnings).toEqual([]);
        expect(describeSafeSelfCall(result.calls[0], { inBatch: true })).toEqual({ kind: 'empty' });
    });

    it('still flags a call to the Safe with a function it does not know', () => {
        expect(analyzeSafeTx(SAFE, tx({ to: SAFE, data: TRANSFER })).warnings).toEqual([
            { kind: 'settingsChange', index: 0, change: { kind: 'unknown', selector: '0xa9059cbb' } },
        ]);
    });

    it('flags a refund', () => {
        expect(analyzeSafeTx(SAFE, tx({ safeTxGas: 50000n, baseGas: 10n, gasPrice: 3n })).warnings).toEqual([
            { kind: 'refund', refund: { token: 'native', gasPrice: 3n, baseGas: 10n, receiver: 'executor' } },
        ]);
    });

    it('flags a call with data that gets no gas, when safeTxGas is 0 and a refund is paid', () => {
        // Safe 1.5.0 forwards safeTxGas to the call whenever gasPrice is above 0.
        expect(analyzeSafeTx(SAFE, tx({ baseGas: 10n, gasPrice: 3n })).warnings).toEqual([
            { kind: 'refund', refund: { token: 'native', gasPrice: 3n, baseGas: 10n, receiver: 'executor' } },
            { kind: 'callGetsNoGas', valueOnly: false },
        ]);
    });

    it('flags a call that only sends value and gets no gas, which fails if the receiver is a contract', () => {
        // With no gas forwarded, a value transfer carries only the 2300 stipend.
        expect(
            analyzeSafeTx(SAFE, tx({ to: RECIPIENT, value: 1n, data: '0x', baseGas: 10n, gasPrice: 3n })).warnings
        ).toEqual([
            { kind: 'refund', refund: { token: 'native', gasPrice: 3n, baseGas: 10n, receiver: 'executor' } },
            { kind: 'callGetsNoGas', valueOnly: true },
        ]);
    });

    it('does not flag a call that gets gas, or one with neither data nor value', () => {
        const noGas = (overrides: Partial<SafeTx>) =>
            analyzeSafeTx(SAFE, tx(overrides)).warnings.some((w) => w.kind === 'callGetsNoGas');
        expect(noGas({ gasPrice: 0n })).toBe(false);
        expect(noGas({ gasPrice: 3n, safeTxGas: 50000n })).toBe(false);
        expect(noGas({ gasPrice: 3n, safeTxGas: 50000n, to: RECIPIENT, value: 1n, data: '0x' })).toBe(false);
        expect(noGas({ gasPrice: 3n, to: RECIPIENT, value: 0n, data: '0x' })).toBe(false);
    });

    it('flags calldata shorter than a selector sent to the Safe, which reaches its fallback', () => {
        expect(analyzeSafeTx(SAFE, tx({ to: SAFE, data: '0x01' })).warnings).toEqual([
            { kind: 'settingsChange', index: 0, change: { kind: 'unknown', selector: '0x01' } },
        ]);
    });
});
