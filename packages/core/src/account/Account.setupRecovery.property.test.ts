/**
 * The two ways into a recovery setup hold a config to the same rules: for the
 * fields they share (the methods, each one's commitment, wait and provider,
 * and the threshold), whatever wallet_setupRecovery refuses,
 * `Account.setupRecovery` refuses with -32602 before it reads the networks or
 * asks for a signature, and whatever one takes, the other takes too.
 *
 * The values come from small pools of good and bad ones, so a run mixes
 * duplicates, guardians written two ways, waits the manager cannot store and
 * thresholds out of range. The networks read is the only thing replaced: a
 * config the method takes goes on to it, and the read answers with a failure
 * this test tells apart from any refusal.
 */
import fc from 'fast-check';
import { concat, numberToHex, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import * as P256 from 'ox/P256';
import { beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { Account } from './Account.js';
import { SIGNATURE_RECOVERY_PROVIDER_ADDRESS } from '../constants.js';
import { normalizeSetupRecoveryParams } from '../rpc/recovery.js';

const ACCOUNT = '0x1f4201aED7443a59a3f849E6A07dbF438FFB6C62' as const;

// The account is opened without a chain: its address is fixed.
vi.mock('./smartAccount.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./smartAccount.js')>()),
    createSmartAccount: vi.fn(async () => ({ address: ACCOUNT, getAddress: async () => ACCOUNT })),
    getBundlerClient: vi.fn().mockReturnValue({}),
}));

vi.mock('../analytics/index.js', () => ({ logAccountIssuance: vi.fn() }));

// A fixed seed, so a red build means someone broke something rather than that
// the generator picked differently today.
fc.configureGlobal({ seed: 0x5e7, numRuns: 300 });

// anvil's second default key
const OWNER = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');

/** What the networks read answers once a config is taken: told apart from any refusal. */
const REACHED_THE_NETWORKS = new Error('reached the networks read');

const GUARDIAN = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_GUARDIAN = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const padded = (address: string) => `0x${'00'.repeat(12)}${address.slice(2)}` as Hex;
const { x, y } = P256.getPublicKey({ privateKey: numberToHex(12_345n, { size: 32 }) });
const PASSKEY = concat([numberToHex(x, { size: 32 }), numberToHex(y, { size: 32 })]);

/**
 * Commitments, good and bad. The same guardian appears as an address, padded
 * and in upper case, so a list of a few of them often names one twice.
 */
const commitment = fc.constantFrom<unknown>(
    GUARDIAN,
    padded(GUARDIAN),
    `0x${GUARDIAN.slice(2).toUpperCase()}`,
    padded(OTHER_GUARDIAN),
    PASSKEY,
    `0x${'00'.repeat(20)}`,
    `0x${'00'.repeat(32)}`,
    `0x01${'00'.repeat(11)}${GUARDIAN.slice(2)}`,
    `0x${'00'.repeat(64)}`,
    `0x${'44'.repeat(64)}`,
    `0x${'ab'.repeat(48)}`,
    `0x${'ab'.repeat(32)}a`,
    'guardian',
    42,
    undefined,
    null
);

/** Waits, from none to more than the manager's uint32 holds, and values that are no wait at all. */
const delay = fc.oneof(
    fc.integer({ min: 0, max: 0xffffffff }),
    fc.constantFrom<unknown>(0xffffffff, 2 ** 32, -1, 1.5, Number.NaN, Infinity, '60', 60n, undefined, null)
);

/** The provider: none, the signature provider written three ways, another one, or not an address. */
const provider = fc.constantFrom<unknown>(
    undefined,
    null,
    SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
    SIGNATURE_RECOVERY_PROVIDER_ADDRESS.toLowerCase(),
    '0x5555555555555555555555555555555555555555',
    '0xabc',
    7
);

/** A method, or an entry that is none. */
const method = fc.oneof(
    { weight: 9, arbitrary: fc.record({ commitment, delay, provider }, { requiredKeys: ['commitment', 'delay'] }) },
    { weight: 1, arbitrary: fc.constantFrom<unknown>(null, 'method', 5) }
);

/** The methods: a list of a few, or a value that is no list. */
const recoveries = fc.oneof(
    { weight: 9, arbitrary: fc.array(method, { maxLength: 4 }) },
    { weight: 1, arbitrary: fc.constantFrom<unknown>(undefined, null, 'methods', { 0: 'method' }) }
);

/** The threshold: around the number of methods, or a value that is no whole number. */
const threshold = fc.oneof(
    fc.integer({ min: -1, max: 6 }),
    fc.constantFrom<unknown>(0.5, 1.5, Number.NaN, Infinity, '1', 1n, undefined, null)
);

/** How a call ended: refused with an error, or taken. */
function outcomeOf(run: () => unknown): { refused: unknown } | { taken: true } {
    try {
        run();
        return { taken: true };
    } catch (error) {
        return { refused: error };
    }
}

let account: Account;
let networksRead: MockInstance<Account['getRecoveryNetworks']>;

beforeEach(async () => {
    account = await Account.fromLocalAccount({ chainId: 84_532, apiKey: 'api-key' }, OWNER);
    networksRead = vi.spyOn(account, 'getRecoveryNetworks').mockRejectedValue(REACHED_THE_NETWORKS);
});

describe('a recovery config, through Account.setupRecovery and wallet_setupRecovery', () => {
    it('is refused by one exactly when the other refuses it, and the method refuses before reading the networks', async () => {
        const sign = vi.spyOn(OWNER, 'sign');

        await fc.assert(
            fc.asyncProperty(recoveries, threshold, async (methods, approvals) => {
                networksRead.mockClear();
                const rpc = outcomeOf(() =>
                    normalizeSetupRecoveryParams([{ recoveries: methods, threshold: approvals }])
                );

                const headless = await account
                    .setupRecovery({ recoveries: methods, threshold: approvals } as never)
                    .then(
                        () => ({ taken: true }) as const,
                        (error: unknown) => (error === REACHED_THE_NETWORKS ? { taken: true } : { refused: error })
                    );

                expect('refused' in headless).toBe('refused' in rpc);
                if ('refused' in rpc && 'refused' in headless) {
                    expect(rpc.refused).toMatchObject({ code: -32602 });
                    expect(headless.refused).toMatchObject({ code: -32602 });
                    expect(networksRead).not.toHaveBeenCalled();
                } else {
                    expect(networksRead).toHaveBeenCalledTimes(1);
                }
            })
        );

        expect(sign).not.toHaveBeenCalled();
        sign.mockRestore();
    });

    it('is refused with the same words by both, naming the same field', async () => {
        await fc.assert(
            fc.asyncProperty(recoveries, threshold, async (methods, approvals) => {
                const rpc = outcomeOf(() =>
                    normalizeSetupRecoveryParams([{ recoveries: methods, threshold: approvals }])
                );
                fc.pre('refused' in rpc);

                const headless = await account
                    .setupRecovery({ recoveries: methods, threshold: approvals } as never)
                    .catch((error: unknown) => error);

                expect((headless as Error).message).toBe(
                    ((rpc as { refused: Error }).refused.message as string).replace(
                        /^wallet_setupRecovery: /,
                        'Account.setupRecovery: '
                    )
                );
            })
        );
    });
});
