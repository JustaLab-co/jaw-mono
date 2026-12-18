/**
 * What a grant does after its transaction is sent. Only the network is mocked: the bundler, the
 * node and the relay. The relay below keeps one record per id and refuses a repeat with a 500.
 */
import { AxiosError } from 'axios';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Address, Hex } from 'viem';
import { getTransactionReceipt } from 'viem/actions';
import { createBundlerClient, type SmartAccount } from 'viem/account-abstraction';
import { restCall } from '../api/index.js';
import { approvalLog, B, FULL } from '../../testing/permissionId.js';
import { grantPermissions } from './permissions.js';

vi.mock('../api/index.js', () => ({ restCall: vi.fn() }));
vi.mock('viem/actions', async (original) => ({
    ...(await original<typeof import('viem/actions')>()),
    getTransactionReceipt: vi.fn(),
}));
vi.mock('viem/account-abstraction', async (original) => ({
    ...(await original<typeof import('viem/account-abstraction')>()),
    createBundlerClient: vi.fn(),
}));

const TX: Hex = `0x${'fe'.repeat(32)}`;
const ATTEMPTS = 3;
const MAX_WAIT_MS = 50_000;
const NOT_SAVED = {
    code: -32603,
    message: `Transaction ${TX} was sent, but permission ${FULL.permissionId} could not be saved. The permission may be active, so check the transaction before granting again.`,
};

const NOT_APPROVED = {
    code: -32603,
    message: `Transaction ${TX} was sent, but its receipt has no approval of permission ${FULL.permissionId}. The permission may be active, so check the transaction before granting again.`,
};

type Save = 'ok' | 'ok without the record' | 'not saved' | 'lost answer' | 'never answers' | Error;

const status = (code: number) => Object.assign(new Error(`status ${code}`), { status: code });
const network = () => new AxiosError('Network Error', AxiosError.ERR_NETWORK);
const timeout = () => new AxiosError('timeout exceeded', AxiosError.ETIMEDOUT);
const unparsed = (code: number) =>
    new AxiosError('bad answer', AxiosError.ERR_BAD_RESPONSE, undefined, undefined, { status: code } as never);

const send = vi.fn();
const relay = new Map<string, unknown>();
let saves: Save[];
let readsFail: boolean;

async function answer(route: string, _method: string, body: unknown, _headers: unknown, { hash } = { hash: '' }) {
    if (route === 'GET_PERMISSION') {
        if (readsFail) throw network();
        if (!relay.has(hash)) throw status(404);
        return relay.get(hash);
    }
    if (route !== 'STORE_PERMISSION') return {};

    const save = saves.shift() ?? 'ok';
    if (save instanceof Error) throw save;
    if (save === 'not saved') return {};
    const { permissionId } = body as { permissionId: string };
    if (relay.has(permissionId)) throw status(500);
    relay.set(permissionId, body);
    if (save === 'ok without the record') return {};
    if (save === 'lost answer') throw network();
    if (save === 'never answers') return new Promise(() => undefined);
    return body;
}

const sendAnswers = (logs: unknown) =>
    vi.mocked(createBundlerClient).mockReturnValue({
        sendUserOperation: send,
        waitForUserOperationReceipt: async () => ({ success: true, receipt: { transactionHash: TX, logs } }),
    } as never);
const nodeReceipt = (logs: unknown) => ({ transactionHash: TX, logs }) as never;

const isRefusal = (save: Save) => save instanceof Error && 'status' in save && save.status === 400;
const savesSent = () => vi.mocked(restCall).mock.calls.filter(([route]) => route === 'STORE_PERMISSION');

/** Grants FULL with the clock running, and answers with the result or the error. */
async function grant(paymasterUrl?: string, prepend?: { to: Address; data: Hex }[]) {
    const digits = BigInt(FULL.salt).toString(16).padStart(64, '0');
    let next = 0;
    vi.spyOn(Math, 'random').mockImplementation(() => parseInt(digits[next++ % 64], 16) / 16);
    vi.setSystemTime(FULL.start * 1000 + 500);
    const settled = grantPermissions(
        { address: FULL.account } as SmartAccount,
        FULL.end,
        FULL.spender as Address,
        { calls: FULL.calls, spends: FULL.spends } as never,
        { id: Number(FULL.chainId), rpcUrl: 'http://localhost' } as never,
        undefined,
        paymasterUrl,
        undefined,
        prepend
    ).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS);
    return Promise.race([settled, Promise.resolve('still waiting')]);
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    relay.clear();
    saves = [];
    readsFail = false;
    send.mockResolvedValue(`0x${'0b'.repeat(32)}`);
    vi.mocked(restCall).mockImplementation(answer as never);
    sendAnswers([approvalLog(FULL)]);
    vi.mocked(getTransactionReceipt).mockResolvedValue(nodeReceipt([approvalLog(FULL)]));
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('the receipt of a grant', () => {
    test.each<[string, string | undefined, { to: Address; data: Hex }[] | undefined]>([
        ['paid by the account', undefined, undefined],
        ['sponsored', 'https://paymaster.example', undefined],
        ['with its fee in a token', 'https://paymaster.example', [{ to: B, data: '0x095ea7b3' }]],
    ])('Given a grant %s, When the node has no receipt, Then the one of the send is used', async (_, url, prepend) => {
        vi.mocked(getTransactionReceipt).mockRejectedValue(new Error('receipt not found'));

        expect(await grant(url, prepend)).toMatchObject({ permissionId: FULL.permissionId });
        expect(getTransactionReceipt).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledOnce();
        expect([...relay.keys()]).toEqual([FULL.permissionId]);
    });

    describe.each<[string, unknown]>([
        ['null logs', null],
        ['no logs', []],
        ['only the approval of another grant', [approvalLog({ ...FULL, salt: '0xfe' })]],
        ['a log without topics', [{ address: B, data: '0x' }]],
    ])('Given a send whose receipt has %s', (_, logs) => {
        beforeEach(() => void sendAnswers(logs));

        test('When the node has the approval, Then the grant succeeds with one send', async () => {
            vi.mocked(getTransactionReceipt).mockResolvedValue(nodeReceipt([approvalLog(FULL)]));

            expect(await grant()).toMatchObject({ permissionId: FULL.permissionId });
            expect(getTransactionReceipt).toHaveBeenCalledExactlyOnceWith(expect.anything(), { hash: TX });
            expect(send).toHaveBeenCalledOnce();
            expect([...relay.keys()]).toEqual([FULL.permissionId]);
        });

        test('When the node has it on the last attempt, Then the grant succeeds with one send', async () => {
            vi.mocked(getTransactionReceipt)
                .mockRejectedValueOnce(new Error('receipt not found'))
                .mockReturnValueOnce(new Promise(() => undefined))
                .mockResolvedValueOnce(nodeReceipt([approvalLog(FULL)]));

            expect(await grant()).toMatchObject({ permissionId: FULL.permissionId });
            expect(getTransactionReceipt).toHaveBeenCalledTimes(ATTEMPTS);
            expect(send).toHaveBeenCalledOnce();
        });

        test.each<[string, () => Promise<never>, number]>([
            ['has null logs too', async () => nodeReceipt(null), 1],
            ['has no logs too', async () => nodeReceipt([]), 1],
            ['never has the receipt', () => Promise.reject(new Error('receipt not found')), ATTEMPTS],
            ['never answers', () => new Promise(() => undefined), ATTEMPTS],
        ])('When the node %s, Then it fails with the transaction and saves nothing', async (_, read, reads) => {
            vi.mocked(getTransactionReceipt).mockImplementation(read);

            expect(await grant()).toMatchObject(NOT_APPROVED);
            expect(getTransactionReceipt).toHaveBeenCalledTimes(reads);
            expect(send).toHaveBeenCalledOnce();
            expect(savesSent()).toHaveLength(0);
        });
    });

    test('Given a node and a relay that need every attempt, When granted, Then it ends within the limit', async () => {
        sendAnswers([]);
        vi.mocked(getTransactionReceipt)
            .mockReturnValueOnce(new Promise(() => undefined))
            .mockReturnValueOnce(new Promise(() => undefined))
            .mockResolvedValueOnce(nodeReceipt([approvalLog(FULL)]));
        vi.mocked(restCall).mockImplementation((() => new Promise(() => undefined)) as never);

        expect(await grant()).toMatchObject(NOT_SAVED);
        expect(send).toHaveBeenCalledOnce();
    });
});

describe('the save of a grant', () => {
    test.each<[string, Save]>([
        ['a network error', network()],
        ['a timeout', timeout()],
        ['no answer', 'never answers'],
        ['a 429', status(429)],
        ['a 500', status(500)],
        ['a 503 without our body', unparsed(503)],
    ])('Given %s, When saved again, Then the grant succeeds with one send', async (_, failure) => {
        saves = [failure];

        expect(await grant()).toMatchObject({ permissionId: FULL.permissionId });
        expect(send).toHaveBeenCalledOnce();
        expect([...relay.keys()]).toEqual([FULL.permissionId]);
    });

    test.each<[string, Error]>([
        ['400', status(400)],
        ['401', status(401)],
        ['404', status(404)],
        ['408', status(408)],
        ['409', status(409)],
        ['422 without our body', unparsed(422)],
    ])('Given a %s, When saved, Then it fails without another save', async (_, failure) => {
        saves = [failure];

        expect(await grant()).toMatchObject(NOT_SAVED);
        expect(savesSent()).toHaveLength(1);
        expect(send).toHaveBeenCalledOnce();
    });

    test('Given a save that always fails, When granted, Then it stops and names the transaction', async () => {
        saves = Array.from({ length: 20 }, () => status(503));

        expect(await grant()).toMatchObject(NOT_SAVED);
        expect(savesSent()).toHaveLength(ATTEMPTS);
        expect(send).toHaveBeenCalledOnce();
    });

    test('Given a relay that never answers, When granted, Then it fails within the limit', async () => {
        vi.mocked(restCall).mockImplementation((() => new Promise(() => undefined)) as never);
        // The notice of the receipt goes through the same mock and is not awaited.
        expect(await grant()).toMatchObject(NOT_SAVED);
        expect(savesSent()).toHaveLength(ATTEMPTS);
    });

    test('Given a save whose answer was lost, When granted, Then the saved permission is the answer', async () => {
        saves = ['lost answer'];

        expect(await grant()).toMatchObject({ permissionId: FULL.permissionId });
        expect(savesSent()).toHaveLength(1);
        expect(relay.size).toBe(1);
    });

    test('Given a repeat refused by the relay, When granted, Then the saved permission is the answer', async () => {
        saves = ['lost answer'];
        readsFail = true;
        vi.mocked(restCall).mockImplementation((async (...args: Parameters<typeof answer>) => {
            if (savesSent().length > 1) readsFail = false;
            return answer(...args);
        }) as never);

        expect(await grant()).toMatchObject({ permissionId: FULL.permissionId });
        expect(savesSent()).toHaveLength(2);
        expect(relay.size).toBe(1);
    });

    test.each([409, 500])('Given a repeat refused with a %i, When granted, Then the save is found', async (code) => {
        saves = ['lost answer', status(code)];
        vi.mocked(restCall).mockImplementation((async (...args: Parameters<typeof answer>) => {
            readsFail = savesSent().length === 1;
            return answer(...args);
        }) as never);

        expect(await grant()).toMatchObject({ permissionId: FULL.permissionId });
        expect(savesSent()).toHaveLength(2);
    });

    test('Given an answer without the record, When it was saved, Then the grant succeeds', async () => {
        saves = ['ok without the record'];

        expect(await grant()).toMatchObject({ permissionId: FULL.permissionId });
        expect(savesSent()).toHaveLength(1);
    });

    test('Given answers without the record, When nothing was saved, Then the grant fails', async () => {
        saves = Array.from({ length: ATTEMPTS }, () => 'not saved');

        expect(await grant()).toMatchObject(NOT_SAVED);
        expect(savesSent()).toHaveLength(ATTEMPTS);
        expect(relay.size).toBe(0);
    });

    test('Given any answers, When granted, Then it sends once and succeeds only if saved', async () => {
        const passing = fc.constantFrom<Save>(
            'lost answer',
            'not saved',
            network(),
            timeout(),
            status(429),
            status(503)
        );
        const failures = fc.oneof(
            fc.constantFrom(0, 1, ATTEMPTS).chain((n) => fc.array(passing, { minLength: n, maxLength: n })),
            fc.array(fc.oneof(passing, fc.constant<Save>(status(400))), { maxLength: ATTEMPTS + 1 })
        );
        await fc.assert(
            fc.asyncProperty(failures, fc.boolean(), async (planned, unreadable) => {
                vi.clearAllMocks();
                relay.clear();
                saves = [...planned];
                readsFail = unreadable;

                const result = await grant();

                expect(send).toHaveBeenCalledOnce();
                expect(savesSent().length).toBeLessThanOrEqual(ATTEMPTS);
                const passes = !unreadable && planned.length < ATTEMPTS && !planned.some(isRefusal);
                if (passes) expect(result).not.toBeInstanceOf(Error);
                if (result instanceof Error) expect(result).toMatchObject(NOT_SAVED);
                else {
                    expect(result).toMatchObject({ permissionId: FULL.permissionId });
                    expect([...relay.keys()]).toEqual([FULL.permissionId]);
                }
            }),
            { seed: 0x1a7, numRuns: 200 }
        );
    });
});
