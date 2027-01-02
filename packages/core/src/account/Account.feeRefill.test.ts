/**
 * A grant that also asks for a monthly permission for network fees. The account, the encoders and
 * the grant are real; only the bundler, the node and the relay are faked. What is sent is read back
 * by decoding the batch, never by building it again.
 */
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, createPublicClient, decodeFunctionData, http, parseAbi, type Address, type Hex } from 'viem';
import { getTransactionReceipt } from 'viem/actions';
import {
    createBundlerClient,
    entryPoint08Address,
    estimateUserOperationGas,
    sendUserOperation,
    WaitForUserOperationReceiptTimeoutError,
} from 'viem/account-abstraction';
import { approvalLog, contractId, type Granted } from '../../testing/permissionId.js';
import { restCall } from '../api/index.js';
import { CALL_RULES_ADDRESS, PERMISSIONS_MANAGER_ADDRESS, jawPaymasterUrl } from '../constants.js';
import { serializeError } from '../errors/index.js';
import {
    ANY_TARGET,
    NATIVE_TOKEN,
    SPEND_PERMISSIONS_MANAGER_ABI,
    buildRevokePermissionCall,
    checkGrantPermissionsParams,
    feeRefillPermissions,
    type PermissionsDetail,
} from '../rpc/permissions.js';
import { Account } from './Account.js';
import { buildGrantCalls } from './grantCalls.js';
import { spenderPrefundCall } from './spenderPrefund.js';

vi.mock('../api/index.js', () => ({ restCall: vi.fn() }));
vi.mock('viem', async (original) => ({
    ...(await original<typeof import('viem')>()),
    createPublicClient: vi.fn(),
}));
vi.mock('viem/actions', async (original) => ({
    ...(await original<typeof import('viem/actions')>()),
    getTransactionReceipt: vi.fn(),
}));
vi.mock('viem/account-abstraction', async (original) => ({
    ...(await original<typeof import('viem/account-abstraction')>()),
    createBundlerClient: vi.fn(),
}));
vi.mock('./smartAccount.js', async (original) => ({
    ...(await original<typeof import('./smartAccount.js')>()),
    createSmartAccount: vi.fn(async () => {
        const address = '0x1111111111111111111111111111111111111111';
        return { address, getAddress: async () => address };
    }),
}));

const ACCOUNT = '0x1111111111111111111111111111111111111111';
const SPENDER = '0x2222222222222222222222222222222222222222';
const TOKEN = '0x3333333333333333333333333333333333333333';
const OTHER_TOKEN = '0x4444444444444444444444444444444444444444';
const UNQUOTED = '0x6666666666666666666666666666666666666666';
const PAYEE = '0x5555555555555555555555555555555555555555';
const ZERO = '0x0000000000000000000000000000000000000000';
const TX: Hex = `0x${'fe'.repeat(32)}`;
const START = 1_700_000_000;
const END = 1_800_000_000;
const MAX_UINT160 = 2n ** 160n - 1n;
const MAX_WAIT_MS = 60_000;

/** transfer(address,uint256), then one condition: argument 0 is one of 1 value, the address. */
const onlyTo = (address: string) => `0xa9059cbb000001${'0'.repeat(24)}${address.slice(2)}`.toLowerCase();

const ASKED: PermissionsDetail = {
    calls: [{ target: TOKEN, functionSignature: 'transfer(address,uint256)' }],
    spends: [{ token: TOKEN, allowance: '500000000', unit: 'month' }],
};

const send = vi.fn();
const relay = new Map<string, Record<string, unknown>>();
/** Which saves the relay refuses, by their place in the batch. */
let refused: ('asked' | 'fees')[];
let withoutApproval: boolean;
/** The paymaster's answer to a request for quotes. */
const paymaster = vi.fn<typeof fetch>();
const quotesFor = (tokens: Address[]) =>
    Response.json({
        result: {
            quotes: tokens.map((token) => ({ token, postOpGas: '0x1', exchangeRate: '0x1', paymaster: PAYEE })),
        },
    });

type Sent = { to: Address; data: Hex }[];
const UNITS = ['minute', 'hour', 'day', 'week', 'month', 'forever'] as const;

const sentCalls = () => send.mock.calls.at(-1)?.[0].calls as Sent;

/** Every permission approved in a batch, decoded from its calldata. */
function approvals(calls: Sent = sentCalls()) {
    return calls
        .filter(({ to }) => to === PERMISSIONS_MANAGER_ADDRESS)
        .map(({ data }) => {
            const { functionName, args } = decodeFunctionData({ abi: SPEND_PERMISSIONS_MANAGER_ABI, data });
            expect(functionName).toBe('approve');
            const permission = args[0] as Exclude<(typeof args)[0], Hex>;
            const granted = {
                ...permission,
                salt: `0x${permission.salt.toString(16)}`,
                spends: permission.spends.map((spend) => ({
                    ...spend,
                    allowance: spend.allowance.toString(),
                    unit: UNITS[spend.unit],
                })),
                chainId: '0x14a34',
            } as unknown as Granted;
            return { permission, granted, id: contractId(granted as never) };
        });
}

/** Every rule made in a batch, with its place in it. */
const rulesMade = (calls: Sent = sentCalls()) =>
    calls.flatMap(({ to, data }, at) =>
        to === CALL_RULES_ADDRESS
            ? [{ at, rule: decodeFunctionData({ abi: parseAbi(['function create(bytes rule)']), data }).args[0] }]
            : []
    );

async function answer(
    route: string,
    _method: string,
    body: { permissionId: string },
    _headers: unknown,
    path?: { hash: string }
) {
    if (route === 'GET_PERMISSION') {
        const kept = relay.get(path?.hash ?? '');
        if (!kept) throw Object.assign(new Error('not found'), { status: 404 });
        return kept;
    }
    if (route !== 'STORE_PERMISSION') return {};
    const [asked] = approvals();
    if (refused.includes(body.permissionId === asked.id ? 'asked' : 'fees')) {
        throw Object.assign(new Error('refused'), { status: 400 });
    }
    relay.set(body.permissionId, body);
    return body;
}

type Options = Parameters<Account['grantPermissions']>[6];

/** Grants with the clock running, and answers with the result or the error. */
async function grant(options?: Options, permissions = ASKED, spender: Address = SPENDER, expiry = END) {
    const account = await Account.fromLocalAccount(
        { chainId: 84532, apiKey: 'test' } as never,
        { address: '0xabcdef1234567890abcdef1234567890abcdef12', type: 'local', sign: vi.fn() } as never
    );
    const settled = account
        .grantPermissions(expiry, spender, permissions, undefined, undefined, undefined, options)
        .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS);
    return (await Promise.race([settled, 'still waiting'])) as Awaited<ReturnType<Account['grantPermissions']>>;
}

const receiptFails = (error: Error) =>
    vi.mocked(createBundlerClient).mockReturnValue({
        sendUserOperation: send,
        waitForUserOperationReceipt: () => Promise.reject(error),
    } as never);

/** Sends through viem's own client, with the bundler answering as given, so its errors are the real ones. */
const bundlerAnswers = (answer: typeof fetch, action: 'send' | 'estimate' = 'send') => {
    const client = createClient({
        transport: http('https://bundler.test/?api-key=test', { fetchFn: answer, retryCount: 0 }),
    });
    const operation = {
        sender: ACCOUNT,
        nonce: 0n,
        callData: '0x',
        callGasLimit: 1n,
        verificationGasLimit: 1n,
        preVerificationGas: 1n,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 1n,
        signature: '0x',
        entryPointAddress: entryPoint08Address,
    } as const;
    send.mockImplementation(() =>
        action === 'send'
            ? sendUserOperation(client, operation as never)
            : estimateUserOperationGas(client, operation as never)
    );
};
/** Never answers, so the request ends when viem gives up on it. */
const noAnswer: typeof fetch = (_, init) =>
    new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    });

const fees = (monthlyLimit: unknown) => ({ feeRefill: { monthlyLimit } }) as never as Options;

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START * 1000 + 500);
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let next = 0;
    vi.spyOn(Math, 'random').mockImplementation(() => (next++ % 97) / 97);
    relay.clear();
    refused = [];
    withoutApproval = false;
    vi.stubGlobal('fetch', paymaster);
    paymaster.mockImplementation(async () => quotesFor([TOKEN, OTHER_TOKEN]));
    vi.mocked(restCall).mockImplementation(answer as never);
    vi.mocked(createPublicClient).mockReturnValue({ getCode: vi.fn(async () => '0x6080') } as never);
    send.mockResolvedValue(`0x${'0b'.repeat(32)}`);
    const receipt = () => ({
        transactionHash: TX,
        logs: withoutApproval ? [] : approvals().map(({ granted }) => approvalLog(granted)),
    });
    vi.mocked(getTransactionReceipt).mockImplementation(async () => receipt() as never);
    vi.mocked(createBundlerClient).mockReturnValue({
        sendUserOperation: send,
        waitForUserOperationReceipt: async () => ({ success: true, receipt: receipt() }),
    } as never);
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('Given a grant without a fee permission', () => {
    it('When granted, Then the batch, the saved record and the answer stay as they were', async () => {
        const result = await grant({ note: 'rent' });

        expect(paymaster).not.toHaveBeenCalled();
        expect(sentCalls()).toMatchInlineSnapshot(`
          [
            {
              "data": "0x4afa25af000000000000000000000000000000000000000000000000000000000000002000000000000000000000000011111111111111111111111111111111111111110000000000000000000000002222222222222222222222222222222222222222000000000000000000000000000000000000000000000000000000006553f100000000000000000000000000000000000000000000000000000000006b49d200aaabbbbbbccccccddddddeeeeeeffffff000000011111122222233333344444400000000000000000000000000000000000000000000000000000000000000e0000000000000000000000000000000000000000000000000000000000000016000000000000000000000000000000000000000000000000000000000000000010000000000000000000000003333333333333333333333333333333333333333a9059cbb00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000010000000000000000000000003333333333333333333333333333333333333333000000000000000000000000000000000000000000000000000000001dcd650000000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000001",
              "to": "0xf1b40E3D5701C04d86F7828f0EB367B9C90901D8",
              "value": 0n,
            },
          ]
        `);
        expect([...relay.values()]).toMatchInlineSnapshot(`
          [
            {
              "account": "0x1111111111111111111111111111111111111111",
              "calls": [
                {
                  "checker": "0x0000000000000000000000000000000000000000",
                  "selector": "0xa9059cbb",
                  "target": "0x3333333333333333333333333333333333333333",
                },
              ],
              "chainId": "0x14a34",
              "end": 1800000000,
              "note": "rent",
              "permissionId": "0x659ed7c8514e3f0249b2df68cbf7412b9e6fe205fd8923ba35e445b0298cd628",
              "salt": "0xaaabbbbbbccccccddddddeeeeeeffffff0000000111111222222333333444444",
              "spender": "0x2222222222222222222222222222222222222222",
              "spends": [
                {
                  "allowance": "0x1dcd6500",
                  "multiplier": 1,
                  "token": "0x3333333333333333333333333333333333333333",
                  "unit": "month",
                },
              ],
              "start": 1700000000,
            },
          ]
        `);
        expect(JSON.stringify(result)).toMatchInlineSnapshot(
            `"{"account":"0x1111111111111111111111111111111111111111","spender":"0x2222222222222222222222222222222222222222","start":1700000000,"end":1800000000,"salt":"0xaaabbbbbbccccccddddddeeeeeeffffff0000000111111222222333333444444","calls":[{"target":"0x3333333333333333333333333333333333333333","selector":"0xa9059cbb","checker":"0x0000000000000000000000000000000000000000"}],"spends":[{"token":"0x3333333333333333333333333333333333333333","allowance":"0x1dcd6500","unit":"month","multiplier":1}],"permissionId":"0x659ed7c8514e3f0249b2df68cbf7412b9e6fe205fd8923ba35e445b0298cd628","chainId":"0x14a34","note":"rent"}"`
        );
    });

    it('When the wait for the receipt times out, Then the error is the one of the bundler', async () => {
        const timeout = new WaitForUserOperationReceiptTimeoutError({ hash: TX });
        receiptFails(timeout);

        expect(await grant()).toBe(timeout);
    });

    it('When a host builds the calls with no options, Then there is only the approval asked for', () => {
        expect(buildGrantCalls(ACCOUNT, SPENDER, END, ASKED).map(({ to }) => to)).toEqual([
            PERMISSIONS_MANAGER_ADDRESS,
        ]);
    });
});

describe('Given a grant that asks for a fee permission', () => {
    it('When granted, Then one send makes its rule and approves both permissions', async () => {
        await grant(fees('1000000'));

        expect(send).toHaveBeenCalledOnce();
        const [asked, second] = approvals();
        expect(approvals()).toHaveLength(2);
        expect(asked.permission).toMatchObject({
            calls: [{ target: TOKEN, selector: '0xa9059cbb', checker: ZERO }],
            spends: [{ token: TOKEN, allowance: 500_000_000n, unit: 4, multiplier: 1 }],
        });
        expect(second.permission).toEqual({
            account: ACCOUNT,
            spender: SPENDER,
            start: START,
            end: END,
            salt: expect.any(BigInt),
            calls: [{ target: TOKEN, selector: '0xa9059cbb', checker: expect.stringMatching(/^0x(?!0{40})/) }],
            spends: [{ token: TOKEN, allowance: 1_000_000n, unit: 4, multiplier: 1 }],
        });
        expect(second.permission.salt).not.toBe(asked.permission.salt);
        expect(rulesMade()).toEqual([{ at: 0, rule: onlyTo(SPENDER) }]);
        expect(sentCalls()).toHaveLength(3);
    });

    // Rule, checker and calldata from vectors/call-rules.json, read from the deployed CallRules.
    it('When the spender is the one of the known rule, Then its known checker is the one approved', async () => {
        await grant(fees('1'), ASKED, '0x0000000000000000000000000000000000001a4D'.toLowerCase() as Address);

        expect(rulesMade()[0].rule).toBe(onlyTo('0x0000000000000000000000000000000000001a4d'));
        expect(approvals()[1].permission.calls[0].checker).toBe('0x99455e2398fc9a14690E64cf2197d687F5A13362');
    });

    it('When granted, Then both are saved and the second comes in its own field', async () => {
        const { feeRefill, ...asked } = await grant({ note: 'rent', ...fees('1000000') });
        const [first, second] = approvals();

        expect(Object.keys(asked)).toEqual([
            'account',
            'spender',
            'start',
            'end',
            'salt',
            'calls',
            'spends',
            'permissionId',
            'chainId',
            'note',
        ]);
        expect(asked.permissionId).toBe(first.id);
        expect(feeRefill).toEqual({
            ready: true,
            permission: {
                account: ACCOUNT,
                spender: SPENDER,
                start: START,
                end: END,
                salt: `0x${second.permission.salt.toString(16)}`,
                calls: [{ target: TOKEN, selector: '0xa9059cbb', checker: second.permission.calls[0].checker }],
                spends: [{ token: TOKEN, allowance: '0xf4240', unit: 'month', multiplier: 1 }],
                permissionId: second.id,
                chainId: '0x14a34',
            },
        });
        expect([...relay.keys()]).toEqual([first.id, second.id]);
        expect(relay.get(second.id)).toEqual(feeRefill?.permission);
        expect(console.warn).not.toHaveBeenCalled();
    });

    it('When only the second is not saved, Then it is not ready and its id is given', async () => {
        refused = ['fees'];

        const result = await grant(fees('1000000'));

        const [first, second] = approvals();
        expect(result.permissionId).toBe(first.id);
        expect(result.feeRefill).toMatchObject({ ready: false, permission: { permissionId: second.id } });
        expect([...relay.keys()]).toEqual([first.id]);

        const revoke = buildRevokePermissionCall(result.feeRefill!.permission);
        const { functionName, args } = decodeFunctionData({ abi: SPEND_PERMISSIONS_MANAGER_ABI, data: revoke.data });
        expect(functionName).toBe('revoke');
        expect(args![0]).toEqual(second.permission);
    });

    it('When the receipt has only the first approval, Then the second is not ready and is not saved', async () => {
        const onlyFirst = () => ({ transactionHash: TX, logs: [approvalLog(approvals()[0].granted)] });
        vi.mocked(getTransactionReceipt).mockImplementation(async () => onlyFirst() as never);
        vi.mocked(createBundlerClient).mockReturnValue({
            sendUserOperation: send,
            waitForUserOperationReceipt: async () => ({ success: true, receipt: onlyFirst() }),
        } as never);

        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        const result = await grant(fees('1000000'));

        const [first, second] = approvals();
        expect(result.feeRefill).toMatchObject({ ready: false, permission: { permissionId: second.id } });
        expect([...relay.keys()]).toEqual([first.id]);
        const warned = warn.mock.calls.flat().map(String).join(' ');
        expect(warned).toContain('The permission for network fees is not ready:');
        expect(warned).toContain(`no approval of permission ${second.id}`);
    });

    it.each<[string, boolean, () => void]>([
        ['the first is not saved', true, () => (refused = ['asked'])],
        ['neither is saved', false, () => (refused = ['asked', 'fees'])],
        ['the receipt has no approval', false, () => (withoutApproval = true)],
        [
            'the wait for the receipt times out',
            false,
            () => receiptFails(new WaitForUserOperationReceiptTimeoutError({ hash: TX })),
        ],
        ['neither the bundler nor the chain has the receipt', false, () => receiptFails(new Error('no receipt'))],
        ['the send gets no answer in time', false, () => bundlerAnswers(noAnswer)],
        ['the connection drops during the send', false, () => bundlerAnswers(() => Promise.reject(new Error('reset')))],
        [
            'a gateway answers the send for the bundler',
            false,
            () => bundlerAnswers(async () => new Response('', { status: 504 })),
        ],
    ])('When %s, Then the grant fails with what it takes to revoke the second', async (_, ready, arrange) => {
        arrange();

        const error = await grant(fees('1000000'));

        const [first, second] = approvals();
        expect(error).toMatchObject({ code: -32603, message: expect.stringContaining(first.id) });
        expect(error).toMatchObject({ message: expect.stringContaining(second.id) });
        expect(error).toMatchObject({ message: expect.not.stringContaining('api-key=test') });

        // Read after JSON, in the form the provider hands to an app.
        const { data } = JSON.parse(JSON.stringify(serializeError(error)));
        expect(data.feeRefill).toMatchObject({ ready, permission: { permissionId: second.id } });
        const revoke = buildRevokePermissionCall(data.feeRefill.permission);
        const { functionName, args } = decodeFunctionData({ abi: SPEND_PERMISSIONS_MANAGER_ABI, data: revoke.data });
        expect(functionName).toBe('revoke');
        expect(args![0]).toEqual(second.permission);
    });

    it('When the send is refused, Then the error is the one of the send', async () => {
        const refusal = new Error('refused by the bundler');
        send.mockRejectedValue(refusal);

        expect(await grant(fees('1000000'))).toBe(refusal);
    });

    it.each<[string, () => void]>([
        [
            'the bundler refuses the operation',
            () =>
                bundlerAnswers(async () => Response.json({ error: { code: -32500, message: 'AA24 signature error' } })),
        ],
        ['the send is refused with a 401', () => bundlerAnswers(async () => new Response('', { status: 401 }))],
        ['the estimate before the send gets no answer', () => bundlerAnswers(noAnswer, 'estimate')],
    ])('When %s, Then the error is the one of viem', async (_, arrange) => {
        arrange();

        const error = await grant(fees('1000000'));

        expect(error).toMatchObject({ name: 'UserOperationExecutionError' });
        expect(error).toBe(await send.mock.results[0].value.catch((thrown: unknown) => thrown));
    });

    it('When the asked call has the same rule, Then the rule is made once', async () => {
        const calls = [
            { target: TOKEN, functionSignature: 'transfer(address,uint256)', rule: onlyTo(SPENDER) as Hex },
        ] as const;

        await grant(fees('1'), { ...ASKED, calls: [...calls] });

        const [asked, second] = approvals();
        expect(rulesMade()).toHaveLength(1);
        expect(asked.permission.calls[0].checker).toBe(second.permission.calls[0].checker);
    });

    it('When the asked call has another rule, Then both rules are made ahead of the approvals', async () => {
        const rule = onlyTo(PAYEE) as Hex;

        await grant(fees('1'), {
            ...ASKED,
            calls: [{ target: TOKEN, functionSignature: 'transfer(address,uint256)', rule }],
        });

        expect(rulesMade()).toEqual([
            { at: 0, rule },
            { at: 1, rule: onlyTo(SPENDER) },
        ]);
    });

    it('When a host builds the calls with a prefund, Then it goes first, then the rule and both approvals', () => {
        const prefund = { token: TOKEN, spender: SPENDER, amount: 5n } as const;

        const calls = buildGrantCalls(ACCOUNT, SPENDER, END, ASKED, { prefund, feeRefill: { monthlyLimit: '1' } });

        expect(calls[0]).toEqual(spenderPrefundCall(prefund));
        expect(calls.slice(1).map(({ to }) => to)).toEqual([
            CALL_RULES_ADDRESS,
            PERMISSIONS_MANAGER_ADDRESS,
            PERMISSIONS_MANAGER_ADDRESS,
        ]);
        expect(approvals(calls)[0].permission.spends).toMatchObject([{ allowance: 500_000_000n }]);
    });

    it('When granted with any valid limit, spender, end and spends, Then the rest follows the asked one', async () => {
        const address = fc
            .bigInt({ min: 1n, max: MAX_UINT160 })
            .map((value) => `0x${value.toString(16).padStart(40, '0')}` as Address);
        const limit = fc.oneof(fc.constantFrom(1n, 2n, MAX_UINT160 - 1n, MAX_UINT160), fc.bigInt(1n, MAX_UINT160));
        const written = fc.tuple(limit, fc.boolean()).map(([value, hex]) => ({
            value,
            text: hex ? `0x${value.toString(16)}` : value.toString(),
        }));
        const native = fc.constantFrom<string>(NATIVE_TOKEN, NATIVE_TOKEN.toLowerCase(), '', ' ');

        await fc.assert(
            fc.asyncProperty(
                written,
                address,
                fc.integer({ min: START + 1, max: 2 ** 48 - 1 }),
                fc.array(native, { maxLength: 2 }),
                fc.constantFrom(TOKEN, OTHER_TOKEN),
                fc.array(fc.constantFrom(TOKEN, OTHER_TOKEN, NATIVE_TOKEN), { maxLength: 2 }),
                async ({ value, text }, spender, end, before, token, after) => {
                    relay.clear();
                    const spends = [...before, token, ...after].map((each) => ({
                        token: each as Address,
                        allowance: '7',
                        unit: 'day' as const,
                    }));

                    const result = await grant(fees(text), { ...ASKED, spends }, spender, end);

                    const [asked, second] = approvals().map(({ permission }) => permission);
                    expect(second.spends).toEqual([{ token, allowance: value, unit: 4, multiplier: 1 }]);
                    expect(second.calls).toHaveLength(1);
                    expect(second.calls[0]).toMatchObject({ target: token, selector: '0xa9059cbb' });
                    expect(second.calls[0].checker).not.toBe(ZERO);
                    expect([second.account, second.spender, second.end]).toEqual([
                        asked.account,
                        asked.spender,
                        asked.end,
                    ]);
                    expect(second.end).toBe(end);
                    expect(rulesMade()).toEqual([{ at: 0, rule: onlyTo(spender) }]);
                    expect(result.feeRefill?.ready).toBe(true);
                }
            ),
            { seed: 0x1a7, numRuns: 100 }
        );
    });

    it.each<[string, unknown]>([
        ['zero', '0'],
        ['zero in hex', '0x0'],
        ['negative', '-1'],
        ['a fraction', '1.5'],
        ['an exponent', '1e6'],
        ['empty', ''],
        ['a bare 0x', '0x'],
        ['words', 'all'],
        ['a number', 1_000_000],
        ['left out', undefined],
        ['one over the maximum', (MAX_UINT160 + 1n).toString()],
        ['longer than a uint256, though worth 1', '1'.padStart(67, '0')],
    ])('When the limit is %s, Then it is refused before anything is sent', async (_, limit) => {
        expect(await grant(fees(limit))).toMatchObject({
            code: -32602,
            message: expect.stringContaining('capabilities.feeRefill.monthlyLimit'),
        });
        expect(send).not.toHaveBeenCalled();
    });

    it('When the limit is refused, Then the error names what it got', () => {
        expect(() => feeRefillPermissions(SPENDER, ASKED, { monthlyLimit: '1.5' })).toThrow(/got .*1\.5/);
    });

    it('When the refused limit is very long, Then the error shows only its first 80 characters', () => {
        expect(() => feeRefillPermissions(SPENDER, ASKED, { monthlyLimit: 'x'.repeat(500) })).toThrow(/got "x{79}$/);
    });

    it('When the limit is as long as a uint256 in hex, in capitals, Then it is granted', async () => {
        await grant(fees(`0x${'F4240'.padStart(64, '0')}`));
        expect(send).toHaveBeenCalledTimes(1);
    });

    it.each<[string, unknown]>([
        ['true', true],
        ['false', false],
        ['an empty string', ''],
        ['a list', ['1']],
        ['a recipient', { monthlyLimit: '1', recipient: PAYEE }],
        ['a token', { monthlyLimit: '1', token: OTHER_TOKEN }],
        ['an end', { monthlyLimit: '1', expiry: END + 1 }],
    ])('When the field is or carries %s, Then it is refused before anything is sent', async (_, feeRefill) => {
        expect(await grant({ feeRefill } as never)).toMatchObject({
            code: -32602,
            message: expect.stringContaining('capabilities.feeRefill'),
        });
        expect(send).not.toHaveBeenCalled();
    });

    it.each<[string, PermissionsDetail['spends']]>([
        ['none', undefined],
        ['an empty list', []],
        ['only the native coin', [{ token: NATIVE_TOKEN, allowance: '1', unit: 'day' }]],
        ['only the value for any contract', [{ token: ANY_TARGET, allowance: '1', unit: 'day' }]],
        ['not a list', { token: OTHER_TOKEN } as never],
    ])('When the spends are %s, Then it is refused before anything is sent', async (_, spends) => {
        expect(await grant(fees('1'), { ...ASKED, spends })).toMatchObject({
            code: -32602,
            message: expect.stringContaining('ERC-20'),
        });
        expect(send).not.toHaveBeenCalled();
    });

    it('When there are no permissions to read, Then it is refused as having no ERC-20', () => {
        expect(() => feeRefillPermissions(SPENDER, undefined as never, { monthlyLimit: '1' })).toThrow(/ERC-20/);
    });

    it('When an entry of the spends is empty, Then the next ERC-20 pays the fees', () => {
        const spends = [null, { token: OTHER_TOKEN, allowance: '1', unit: 'day' }] as never;
        const { calls } = feeRefillPermissions(SPENDER, { ...ASKED, spends }, { monthlyLimit: '1' });
        expect(calls).toMatchObject([{ target: OTHER_TOKEN }]);
    });

    it('When an ERC-20 comes after the value for any contract, Then the fees are paid in it', () => {
        const spends = ([ANY_TARGET, OTHER_TOKEN] as Address[]).map((token) => ({
            token,
            allowance: '1',
            unit: 'day' as const,
        }));
        const { calls } = feeRefillPermissions(SPENDER, { ...ASKED, spends }, { monthlyLimit: '1' });
        expect(calls).toMatchObject([{ target: OTHER_TOKEN }]);
    });

    it('When the token of the spends is not a string, Then the request is refused before a screen opens', () => {
        const spends = [{ token: 123, allowance: '1', unit: 'day' }];
        const request = { spender: SPENDER, permissions: { spends }, capabilities: fees('1') };
        expect(() => checkGrantPermissionsParams([request])).toThrow(
            expect.objectContaining({
                code: -32602,
                message: expect.stringContaining('the token of permissions.spends'),
            })
        );
    });

    it.each<[string, () => Promise<Hex | undefined>, number]>([
        ['has no call rules', async () => undefined, -32602],
        ['cannot be read', () => Promise.reject(new Error('down')), -32603],
    ])('When the chain %s, Then it is refused before anything is sent', async (_, getCode, code) => {
        vi.mocked(createPublicClient).mockReturnValue({ getCode } as never);

        expect(await grant(fees('1'))).toMatchObject({ code });
        expect(send).not.toHaveBeenCalled();
    });

    const spending = (...tokens: Address[]): PermissionsDetail => ({
        ...ASKED,
        spends: tokens.map((token) => ({ token, allowance: '7', unit: 'day' })),
    });

    it('When the paymaster does not quote the first ERC-20, Then it is refused before anything is sent', async () => {
        expect(await grant(fees('1000000'), spending(UNQUOTED, TOKEN))).toMatchObject({
            code: -32602,
            message: expect.stringContaining(`the paymaster has no quote for ${UNQUOTED} right now`),
        });
        expect(send).not.toHaveBeenCalled();
    });

    it('When only a later ERC-20 has no quote, Then the fees are paid in the first', async () => {
        const result = await grant(fees('1000000'), spending(TOKEN, UNQUOTED));

        expect(result.feeRefill).toMatchObject({ ready: true, permission: { spends: [{ token: TOKEN }] } });
    });

    it('When the quotes cannot be read, Then it is refused without showing the api key', async () => {
        paymaster.mockRejectedValue(new Error('down: https://paymaster.test/?chainId=1&api-key=test'));

        const error = await grant(fees('1000000'));

        expect(error).toMatchObject({ code: -32603, message: expect.stringContaining('down') });
        expect(error).toMatchObject({ message: expect.not.stringContaining('api-key=test') });
        expect(send).not.toHaveBeenCalled();
    });

    it('When the request names its own paymaster, Then the quote still comes from JAW', async () => {
        const account = await Account.fromLocalAccount(
            { chainId: 84532, apiKey: 'test', paymasterUrl: 'https://paymaster.test' } as never,
            { address: '0xabcdef1234567890abcdef1234567890abcdef12', type: 'local', sign: vi.fn() } as never
        );
        const settled = account.grantPermissions(END, SPENDER, ASKED, undefined, undefined, undefined, fees('1'));
        await vi.advanceTimersByTimeAsync(MAX_WAIT_MS);
        await settled;

        expect(paymaster.mock.calls.map(([url]) => String(url))).toEqual([jawPaymasterUrl(84532, 'test')]);
    });
});
