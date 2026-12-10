/**
 * A call checker is part of the permission hash, so the checker a dApp asks for
 * has to reach the approve calldata, the relay and the response unchanged. Lose
 * it anywhere and the permission the caller holds hashes to one that does not
 * exist on chain.
 *
 * Only the network is mocked: the bundler send, the receipt read and the relay
 * call. The encoder and the event decode are real.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
    decodeFunctionData,
    encodeAbiParameters,
    encodeEventTopics,
    zeroAddress,
    type AbiParameter,
    type Address,
    type Hex,
} from 'viem';
import type { SmartAccount } from 'viem/account-abstraction';

vi.mock('../account/smartAccount.js', () => ({
    sendTransaction: vi.fn(),
    getBundlerClient: vi.fn(() => ({})),
}));

vi.mock('viem/actions', async (importOriginal) => ({
    ...(await importOriginal<typeof import('viem/actions')>()),
    getTransactionReceipt: vi.fn(),
}));

vi.mock('../api/index.js', () => ({ restCall: vi.fn() }));

import { sendTransaction } from '../account/smartAccount.js';
import { getTransactionReceipt } from 'viem/actions';
import { restCall } from '../api/index.js';
import { PERMISSIONS_MANAGER_ADDRESS } from '../constants.js';
import type { Chain } from '../store/index.js';
import {
    ANY_FN_SEL,
    buildGrantPermissionCall,
    checkGrantPermissionsParams,
    EMPTY_CALLDATA_FN_SEL,
    grantPermissions,
    normalizeGrantPermissionsParams,
    SPEND_PERMISSIONS_MANAGER_ABI,
    TOKEN_FUNCTIONS,
    type PermissionsDetail,
} from './permissions.js';

const ACCOUNT: Address = '0x1111111111111111111111111111111111111111';
const SPENDER: Address = '0x2222222222222222222222222222222222222222';
const TARGET: Address = '0x3333333333333333333333333333333333333333';
const CHECKER: Address = '0x8888888888888888888888888888888888888888';
const PERMISSION_HASH: Hex = '0xabababababababababababababababababababababababababababababababab';

const smartAccount = { address: ACCOUNT } as SmartAccount;
const chain = { id: 84532 } as Chain;

const [approvedEvent] = SPEND_PERMISSIONS_MANAGER_ABI.filter(
    (item) => item.type === 'event' && item.name === 'PermissionApproved'
);

/** The permission struct the approve call carries, as the contract will read it. */
function approvedPermission() {
    // The approval is the last call handed to the bundler.
    const approve = vi.mocked(sendTransaction).mock.calls.at(-1)?.[1].at(-1);
    if (!approve?.data) throw new Error('no approve call was sent');
    const decoded = decodeFunctionData({ abi: SPEND_PERMISSIONS_MANAGER_ABI, data: approve.data });
    if (decoded.functionName !== 'approve') throw new Error(`expected approve, got ${decoded.functionName}`);
    return decoded.args[0];
}

beforeEach(() => {
    vi.mocked(sendTransaction).mockReset().mockResolvedValue('0xfeed');
    vi.mocked(restCall).mockReset().mockResolvedValue(undefined);
    // The receipt echoes back the permission that was approved, the way the manager emits it.
    vi.mocked(getTransactionReceipt)
        .mockReset()
        .mockImplementation(async () => {
            const nonIndexed = approvedEvent.inputs.filter((input) => !('indexed' in input && input.indexed));
            return {
                logs: [
                    {
                        address: PERMISSIONS_MANAGER_ADDRESS,
                        topics: encodeEventTopics({
                            abi: [approvedEvent],
                            eventName: 'PermissionApproved',
                            args: { permissionHash: PERMISSION_HASH },
                        }),
                        data: encodeAbiParameters(nonIndexed as readonly AbiParameter[], [approvedPermission()]),
                    },
                ],
            } as never;
        });
});

function grant(calls: PermissionsDetail['calls']) {
    return grantPermissions(smartAccount, 2000000000, SPENDER, { calls, spends: [] }, chain, undefined);
}

describe('a call checker on wallet_grantPermissions', () => {
    it('reaches the approve calldata, the relay and the response as the same address', async () => {
        const response = await grant([
            { target: TARGET, functionSignature: 'transfer(address,uint256)', checker: CHECKER },
        ]);

        expect(approvedPermission().calls[0].checker).toBe(CHECKER);
        const relayBody = vi.mocked(restCall).mock.calls[0][2] as { calls: Array<{ checker: Address }> };
        expect(relayBody.calls[0].checker).toBe(CHECKER);
        expect(response.calls[0].checker).toBe(CHECKER);
    });

    it('comes back as the zero address when the dapp asks for none, so the response always rebuilds the hash', async () => {
        const response = await grant([{ target: TARGET, functionSignature: 'transfer(address,uint256)' }]);

        expect(approvedPermission().calls[0].checker).toBe(zeroAddress);
        expect(response.calls[0]).toHaveProperty('checker', zeroAddress);
    });
});

describe('a mixed-case call checker', () => {
    // Accepted like any address a dapp sends, so its checksum must not be what decides the grant.
    it('is encoded even with a bad checksum, as the address it names', () => {
        const badChecksum = '0x398B9D939E7E616E03EA99601C835C920621b2cA' as Address;
        const { data } = buildGrantPermissionCall(ACCOUNT, SPENDER, 2000000000, {
            calls: [{ target: TARGET, functionSignature: 'transfer(address,uint256)', checker: badChecksum }],
        });

        const decoded = decodeFunctionData({ abi: SPEND_PERMISSIONS_MANAGER_ABI, data });
        if (decoded.functionName !== 'approve') throw new Error(`expected approve, got ${decoded.functionName}`);
        expect(decoded.args[0].calls[0].checker.toLowerCase()).toBe(badChecksum.toLowerCase());
    });
});

describe('a malformed call checker', () => {
    // A garbage checker would still hash, to a permission the dapp can never
    // rebuild or revoke, so it is refused before the screen estimates or signs.
    it.each(['0x1234', 'not-an-address', '0x88888888888888888888888888888888888888zz'])(
        'is refused as invalid params before anything is built: %s',
        (checker) => {
            const build = () =>
                buildGrantPermissionCall(ACCOUNT, SPENDER, 2000000000, {
                    calls: [
                        { target: TARGET, functionSignature: 'transfer(address,uint256)', checker: checker as Address },
                    ],
                });

            expect(build).toThrow(
                expect.objectContaining({
                    code: -32602,
                    message: expect.stringContaining('permissions.calls[0].checker'),
                })
            );
        }
    );
});

describe('a call whose selector and functionSignature disagree', () => {
    // The grant screen names the call by its functionSignature and the permission grants its
    // selector. keys.jaw.id builds every grant through here, so a request from an SDK without
    // the signer's check is still refused before the screen estimates or signs.
    const MISMATCHED = { target: TARGET, selector: '0xa22cb465', functionSignature: 'balanceOf(address)' } as const;

    it('is refused as invalid params when the screen builds its estimate', () => {
        const build = () => buildGrantPermissionCall(ACCOUNT, SPENDER, 2000000000, { calls: [MISMATCHED] });

        expect(build).toThrow(
            expect.objectContaining({ code: -32602, message: expect.stringContaining('permissions.calls[0]') })
        );
    });

    it('is refused on Grant with nothing sent to the bundler', async () => {
        await expect(grant([MISMATCHED])).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('permissions.calls[0]'),
        });
        expect(sendTransaction).not.toHaveBeenCalled();
    });

    it('is refused when its functionSignature does not parse', () => {
        const build = () =>
            buildGrantPermissionCall(ACCOUNT, SPENDER, 2000000000, {
                calls: [{ target: TARGET, selector: '0xa9059cbb', functionSignature: 'not a signature' }],
            });

        expect(build).toThrow(expect.objectContaining({ code: -32602 }));
    });
});

describe('a call that names its function consistently', () => {
    it.each([
        ['a matching pair', { selector: '0xa9059cbb', functionSignature: 'transfer(address,uint256)' }],
        ['an uppercase selector', { selector: '0xA9059CBB', functionSignature: 'transfer(address,uint256)' }],
        [
            'a signature with parameter names',
            { selector: '0xa9059cbb', functionSignature: 'transfer(address to, uint256 amount)' },
        ],
        ['a selector alone', { selector: '0xa9059cbb' }],
        ['a signature alone', { functionSignature: 'transfer(address,uint256)' }],
    ] as const)('grants transfer for %s', (_label, call) => {
        const { data } = buildGrantPermissionCall(ACCOUNT, SPENDER, 2000000000, {
            calls: [{ target: TARGET, ...call }],
        });

        const decoded = decodeFunctionData({ abi: SPEND_PERMISSIONS_MANAGER_ABI, data });
        if (decoded.functionName !== 'approve') throw new Error(`expected approve, got ${decoded.functionName}`);
        expect(decoded.args[0].calls[0].selector.toLowerCase()).toBe('0xa9059cbb');
    });
});

describe('a call the grant screen could misname', () => {
    function build(call: Record<string, unknown>) {
        return () =>
            buildGrantPermissionCall(ACCOUNT, SPENDER, 2000000000, {
                calls: [{ target: TARGET, ...call } as NonNullable<PermissionsDetail['calls']>[number]],
            });
    }

    // The screen renders a label that is not a string as its text, so ['balanceOf(address)']
    // reads as balanceOf(address) while the selector is granted.
    it.each([
        ['an array', ['balanceOf(address)']],
        ['a number', 42],
    ])('is refused when its functionSignature is %s', (_label, functionSignature) => {
        expect(build({ selector: '0xa22cb465', functionSignature })).toThrow(
            expect.objectContaining({
                code: -32602,
                message: expect.stringContaining('permissions.calls[0].functionSignature'),
            })
        );
    });

    // The manager reads these selectors as any function and as an empty call, but the screen
    // labels a call by its signature, so a signature that hashes to one would hide the wildcard.
    it.each([
        ['any-function', 'fba3b554e(uint256)'],
        ['empty-call', 'f31225173(uint256)'],
    ])('is refused when its functionSignature hashes to the %s selector', (_label, functionSignature) => {
        expect(build({ functionSignature })).toThrow(
            expect.objectContaining({
                code: -32602,
                message: expect.stringContaining('permissions.calls[0].functionSignature'),
            })
        );
    });

    it.each(['0XA22CB465', '0xa22cb4', '0xa22cb46500', 'a22cb465', 42])(
        'is refused as invalid params when its selector is not 4 bytes of 0x-prefixed hex: %s',
        (selector) => {
            expect(build({ selector, functionSignature: 'setApprovalForAll(address,bool)' })).toThrow(
                expect.objectContaining({
                    code: -32602,
                    message: expect.stringContaining('permissions.calls[0].selector'),
                })
            );
        }
    );

    it('blames the functionSignature, not the selector, when the signature does not parse', () => {
        expect(build({ selector: '0xa9059cbb', functionSignature: 'not a signature' })).toThrow(
            expect.objectContaining({
                code: -32602,
                message: expect.stringContaining('permissions.calls[0].functionSignature'),
            })
        );
    });

    // The selector is hashed from the signature up to its closing parenthesis, but the screen shows
    // the whole string, so anything after it would be a note the dapp writes beside the real name.
    it.each([
        ['with a selector', { selector: '0xa22cb465' }],
        ['alone', {}],
    ])('is refused when text follows its functionSignature, %s', (_label, call) => {
        const functionSignature = 'setApprovalForAll(address,bool) (read-only, moves nothing)';

        expect(build({ ...call, functionSignature })).toThrow(
            expect.objectContaining({
                code: -32602,
                message: expect.stringContaining('permissions.calls[0].functionSignature'),
            })
        );
    });

    it.each(['setApprovalForAll(address,bool) ', 'execute((address,uint256,bytes)[])'])(
        'still grants a signature with only whitespace after it or a tuple inside it: %s',
        (functionSignature) => {
            expect(build({ functionSignature })).not.toThrow();
        }
    );

    // The selector is hashed from the string as sent, characters the screen does not show included,
    // so each of these reads as balanceOf(address) or transfer(address,uint256) but grants another
    // selector, and a dapp can search such variants offline for one that hashes to setApprovalForAll.
    it.each([
        ['a zero-width space', 'balanceOf(​address)'],
        ['a Cyrillic letter', 'bаlanceOf(address)'],
        ['a tab after its parenthesis', 'balanceOf(\taddress)'],
        ['a space after its parenthesis', 'balanceOf( address)'],
        ['uint for uint256', 'transfer(address,uint)'],
    ])('is refused when its functionSignature hides %s', (_label, functionSignature) => {
        expect(build({ functionSignature })).toThrow(
            expect.objectContaining({
                code: -32602,
                message: expect.stringContaining('permissions.calls[0].functionSignature'),
            })
        );
    });

    it.each([
        'function transfer(address,uint256)',
        'transfer(address, uint256)',
        'execute((address target,uint256 value,bytes data)[] calls)',
    ])('still grants a signature written another way that hashes as shown: %s', (functionSignature) => {
        expect(build({ functionSignature })).not.toThrow();
    });
    // A name searched offline to hash to a token function's selector would read as harmless on the
    // screen while granting that function, so a signature that hashes to one must be its own name.
    it.each([
        ['alone', {}],
        ['with the selector it hashes to', { selector: '0xa22cb465' }],
    ])('is refused when an unrelated name hashes to setApprovalForAll, %s', (_label, call) => {
        expect(build({ ...call, functionSignature: 'niceFunctionHerePlzClick943230089(address,bool)' })).toThrow(
            expect.objectContaining({
                code: -32602,
                message: expect.stringContaining('permissions.calls[0].functionSignature'),
            })
        );
    });

    // Selectors from cast sig, not from the table, so a typo in an entry fails here.
    const tokenFunctions: [string, Hex, string][] = [
        ['setApprovalForAll(address,bool)', '0xa22cb465', 'setApprovalForAll(address operator, bool approved)'],
        ['approve(address,uint256)', '0x095ea7b3', 'approve(address spender, uint256 amount)'],
        ['transfer(address,uint256)', '0xa9059cbb', 'transfer(address to, uint256 amount)'],
        [
            'transferFrom(address,address,uint256)',
            '0x23b872dd',
            'transferFrom(address from, address to, uint256 amount)',
        ],
        [
            'safeTransferFrom(address,address,uint256)',
            '0x42842e0e',
            'safeTransferFrom(address from, address to, uint256 id)',
        ],
        [
            'safeTransferFrom(address,address,uint256,bytes)',
            '0xb88d4fde',
            'safeTransferFrom(address from, address to, uint256 id, bytes data)',
        ],
        [
            'safeTransferFrom(address,address,uint256,uint256,bytes)',
            '0xf242432a',
            'safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)',
        ],
        [
            'safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)',
            '0x2eb2c2d6',
            'safeBatchTransferFrom(address from, address to, uint256[] ids, uint256[] amounts, bytes data)',
        ],
        ['increaseAllowance(address,uint256)', '0x39509351', 'increaseAllowance(address spender, uint256 added)'],
        ['increaseApproval(address,uint256)', '0xd73dd623', 'increaseApproval(address spender, uint256 added)'],
        ['approveAndCall(address,uint256)', '0x3177029f', 'approveAndCall(address spender, uint256 amount)'],
        [
            'approveAndCall(address,uint256,bytes)',
            '0xcae9ca51',
            'approveAndCall(address spender, uint256 amount, bytes data)',
        ],
        [
            'approve(address,address,uint160,uint48)',
            '0x87517c45',
            'approve(address token, address spender, uint160 amount, uint48 expiration)',
        ],
        [
            'transferFrom(address,address,uint160,address)',
            '0x36c78516',
            'transferFrom(address from, address to, uint160 amount, address token)',
        ],
    ];

    it('guards exactly the listed token functions, each under its own selector', () => {
        expect(Object.fromEntries(TOKEN_FUNCTIONS)).toEqual(
            Object.fromEntries(tokenFunctions.map(([plain, selector]) => [selector, plain]))
        );
    });

    it.each(tokenFunctions)(
        'still grants the token function %s, with or without parameter names',
        (plain, selector, named) => {
            for (const functionSignature of [plain, named]) {
                expect(build({ functionSignature })).not.toThrow();
                expect(build({ selector, functionSignature })).not.toThrow();
            }
        }
    );
});

/** From vectors/call-rules.json: each checker is what the deployed CallRules' `predict` returned. */
const RULES: Array<{ description: string; rule: Hex; checker: Address }> = JSON.parse(
    readFileSync(new URL('../../vectors/call-rules.json', import.meta.url), 'utf8')
).valid;
const LANDLORD = RULES.find((v) => v.description.startsWith('the landlord rule'))!;
const ONE_LINE = RULES.find((v) => v.description.startsWith('a one-line rule'))!;
const PLAIN_SEND = RULES.find((v) => v.description.startsWith('a plain send'))!;

describe('a call rule on wallet_grantPermissions', () => {
    const ruled = (extra: Record<string, unknown> = {}) => ({
        target: TARGET,
        functionSignature: 'transfer(address,uint256)',
        rule: LANDLORD.rule,
        ...extra,
    });
    const params = (call: unknown) => [{ expiry: 2000000000, spender: SPENDER, permissions: { calls: [call] } }];

    // The batch makes the rule's checker, so the permission has to name that one.
    it('fills in the checker the rule makes, in the approve, the relay and the response', async () => {
        const response = await grant([ruled()]);

        expect(approvedPermission().calls[0].checker).toBe(LANDLORD.checker);
        const relayBody = vi.mocked(restCall).mock.calls[0][2] as { calls: Array<{ checker: Address }> };
        expect(relayBody.calls[0].checker).toBe(LANDLORD.checker);
        expect(response.calls[0].checker).toBe(LANDLORD.checker);
    });

    it('fills it in for the fee estimate too', () => {
        const { data } = buildGrantPermissionCall(ACCOUNT, SPENDER, 2000000000, { calls: [ruled()] });
        const decoded = decodeFunctionData({ abi: SPEND_PERMISSIONS_MANAGER_ABI, data });
        if (decoded.functionName !== 'approve') throw new Error(`expected approve, got ${decoded.functionName}`);
        expect(decoded.args[0].calls[0].checker).toBe(LANDLORD.checker);
    });

    it('accepts the checker the rule makes, in any case', () => {
        expect(() => checkGrantPermissionsParams(params(ruled({ checker: LANDLORD.checker })))).not.toThrow();
        expect(() =>
            checkGrantPermissionsParams(params(ruled({ checker: LANDLORD.checker.toLowerCase() })))
        ).not.toThrow();
    });

    // Otherwise the batch would make one contract and the permission approve another.
    it('is refused with -32602 when the call names a different checker', () => {
        expect(() => checkGrantPermissionsParams(params(ruled({ checker: ONE_LINE.checker })))).toThrow(
            expect.objectContaining({
                code: -32602,
                message: expect.stringContaining(`makes the checker ${LANDLORD.checker}`),
            })
        );
    });

    it('is refused with -32602, and the byte it fails at, when CallRules would refuse the rule', () => {
        expect(() => checkGrantPermissionsParams(params(ruled({ rule: `${LANDLORD.rule}800000` })))).toThrow(
            expect.objectContaining({ code: -32602, message: expect.stringContaining('invalid at byte 74') })
        );
    });

    it.each(['0x123', 'a9059cbb000001', 42])('is refused with -32602 when the rule is not hex bytes: %s', (rule) => {
        expect(() => checkGrantPermissionsParams(params(ruled({ rule })))).toThrow(
            expect.objectContaining({ code: -32602, message: expect.stringContaining('permissions.calls[0].rule') })
        );
    });

    it("is refused on Grant with nothing sent, from a host that skipped the signer's check", async () => {
        await expect(grant([ruled({ checker: ONE_LINE.checker })])).rejects.toMatchObject({ code: -32602 });
        expect(sendTransaction).not.toHaveBeenCalled();
    });

    it('leaves a checker with no rule exactly as it was', () => {
        expect(() =>
            checkGrantPermissionsParams(params({ target: TARGET, selector: '0xa9059cbb', checker: CHECKER }))
        ).not.toThrow();
        const { data } = buildGrantPermissionCall(ACCOUNT, SPENDER, 2000000000, {
            calls: [{ target: TARGET, selector: '0xa9059cbb', checker: CHECKER }],
        });
        const decoded = decodeFunctionData({ abi: SPEND_PERMISSIONS_MANAGER_ABI, data });
        if (decoded.functionName !== 'approve') throw new Error(`expected approve, got ${decoded.functionName}`);
        expect(decoded.args[0].calls[0].checker).toBe(CHECKER);
    });

    // CallRules passes only calls to the rule's own function, so a rule for another function would
    // make a permission no call can use. The app hears about it, rather than the user signing it.
    describe('for a different function than its call', () => {
        // `cast sig "approve(address,uint256)"`; the landlord rule is for transfer, 0xa9059cbb.
        const onApprove = ruled({ functionSignature: 'approve(address,uint256)' });

        it('is refused with -32602, naming both functions', () => {
            expect(() => checkGrantPermissionsParams(params(onApprove))).toThrow(
                expect.objectContaining({
                    code: -32602,
                    message: expect.stringContaining(
                        'permissions.calls[0].rule is for the function 0xa9059cbb, but the call is for 0x095ea7b3'
                    ),
                })
            );
        });

        it('is refused for the fee estimate, and on Grant with nothing sent', async () => {
            expect(() => buildGrantPermissionCall(ACCOUNT, SPENDER, 2000000000, { calls: [onApprove] })).toThrow(
                expect.objectContaining({ code: -32602 })
            );
            await expect(grant([onApprove])).rejects.toMatchObject({ code: -32602 });
            expect(sendTransaction).not.toHaveBeenCalled();
        });

        // There the rule is what narrows the entry to one function.
        it('is accepted on an entry for any function', () => {
            expect(() =>
                checkGrantPermissionsParams(params({ target: TARGET, selector: ANY_FN_SEL, rule: LANDLORD.rule }))
            ).not.toThrow();
        });

        it('accepts a plain-send rule on a plain-send call', () => {
            expect(() =>
                checkGrantPermissionsParams(
                    params({ target: TARGET, selector: EMPTY_CALLDATA_FN_SEL, rule: PLAIN_SEND.rule })
                )
            ).not.toThrow();
        });
    });
});

describe('normalizeGrantPermissionsParams', () => {
    const request = (calls: unknown[]) => ({
        expiry: 2000000000,
        spender: SPENDER,
        chainId: '0x14a34',
        note: 'rent',
        permissions: { calls, spends: [{ token: TARGET, allowance: '0x1', unit: 'day' }] },
    });

    // So every grant without a rule reaches the wallet exactly as the dapp sent it.
    it('is undefined for a grant with no rule', () => {
        expect(
            normalizeGrantPermissionsParams([request([{ target: TARGET, selector: '0xa9059cbb' }])])
        ).toBeUndefined();
        expect(normalizeGrantPermissionsParams([request([])])).toBeUndefined();
        expect(normalizeGrantPermissionsParams([])).toBeUndefined();
        expect(normalizeGrantPermissionsParams(undefined)).toBeUndefined();
    });

    // An older wallet that ignores `rule` then signs the rule's checker, so its grant reverts
    // instead of passing as an unchecked call, and the screen shows the checker that is signed.
    it('writes in the checker of each call with a rule and no checker, and changes nothing else', () => {
        const plain = { target: TARGET, selector: '0xa9059cbb' };
        const named = {
            target: TARGET,
            selector: '0xa9059cbb',
            rule: ONE_LINE.rule,
            checker: ONE_LINE.checker.toLowerCase(),
        };
        const bare = { target: TARGET, selector: '0xa9059cbb', rule: LANDLORD.rule };
        const original = request([plain, named, bare]);

        expect(normalizeGrantPermissionsParams([original])).toEqual({
            ...original,
            permissions: { ...original.permissions, calls: [plain, named, { ...bare, checker: LANDLORD.checker }] },
        });
        // The dapp's request is left as it was.
        expect(original.permissions.calls[2]).not.toHaveProperty('checker');
    });

    // The popup reads a chainId only as a string, so the one checked and forwarded is hex.
    it('writes the chainId as hex, and refuses one that is not a chain', () => {
        const filled = (chainId: unknown) =>
            normalizeGrantPermissionsParams([
                { ...request([{ target: TARGET, selector: '0xa9059cbb', rule: LANDLORD.rule }]), chainId },
            ])?.chainId;

        expect(filled(84532)).toBe('0x14a34');
        expect(filled(84532n)).toBe('0x14a34');
        expect(filled('0x14a34')).toBe('0x14a34');
        expect(filled(undefined)).toBeUndefined();
        expect(() => filled(0)).toThrow(expect.objectContaining({ code: -32602 }));
    });

    it('refuses what checkGrantPermissionsParams refuses', () => {
        expect(() =>
            normalizeGrantPermissionsParams([
                request([{ target: TARGET, rule: LANDLORD.rule, checker: ONE_LINE.checker }]),
            ])
        ).toThrow(expect.objectContaining({ code: -32602 }));
        expect(() => normalizeGrantPermissionsParams([{ ...request([]), note: 'a\nb' }])).toThrow(
            expect.objectContaining({ code: -32602 })
        );
    });
});
