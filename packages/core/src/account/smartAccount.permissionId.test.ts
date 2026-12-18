import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SmartAccount } from 'viem/account-abstraction';
import { restCall } from '../api/index.js';
import { PermissionMismatchError } from '../rpc/permissions.js';
import { estimateUserOpGasWithPermission, sendCallsWithPermission } from './smartAccount.js';

vi.mock('../api/index.js', () => ({ restCall: vi.fn() }));

const ID = `0x${'ab'.repeat(32)}` as const;
const TO = '0x2222222222222222222222222222222222222222';
const CHAIN = { id: 84532, rpcUrl: 'https://rpc.example' };

describe('spending by permission id, when the details do not match the id', () => {
    const network = vi.fn();
    const encodeCalls = vi.fn();
    const account = { address: TO, encodeCalls } as unknown as SmartAccount;

    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubGlobal('fetch', network);
        vi.mocked(restCall).mockResolvedValue({
            permissionId: ID,
            account: '0x1111111111111111111111111111111111111111',
            spender: TO,
            start: 0,
            end: 0,
            salt: '0x0',
            calls: [],
            spends: [],
            chainId: '0x14a34',
        } as never);
        return () => vi.unstubAllGlobals();
    });

    it.each([
        ['sending', () => sendCallsWithPermission(account, [{ to: TO }], CHAIN, ID, 'key')],
        ['estimating', () => estimateUserOpGasWithPermission(account, [{ to: TO }], CHAIN, ID, 'key')],
    ])('Given %s, When it runs, Then it is refused before any call is built', async (_, run) => {
        await expect(run()).rejects.toBeInstanceOf(PermissionMismatchError);

        expect(encodeCalls).not.toHaveBeenCalled();
        expect(network).not.toHaveBeenCalled();
    });
});
