// The address backfill used to refuse to run without an api key, which left a
// keyless dApp's account chips with no address. It derives for every caller now.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  Account: {
    backfillStoredAccountAddresses: vi.fn(),
    getStoredAccounts: vi.fn(() => []),
  },
}));

import { Account, deriveAccountRecordV1 } from '@jaw.id/core';
import { backfillLocalAccountAddresses, storedAccountAddress } from './accountHelpers';

const backfillMock = vi.mocked(Account.backfillStoredAccountAddresses);

const ADDRESS = '0x1111111111111111111111111111111111111111';

describe('backfillLocalAccountAddresses', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('derives with no api key', async () => {
    backfillMock.mockResolvedValue([{ credentialId: 'cred-1', address: ADDRESS }] as never);

    const byCredentialId = await backfillLocalAccountAddresses({});

    expect(backfillMock).toHaveBeenCalledWith({ apiKey: undefined });
    expect(byCredentialId).toEqual({ 'cred-1': ADDRESS });
  });

  it('passes the api key, and no chain: the derivation is offline', async () => {
    backfillMock.mockResolvedValue([] as never);

    await backfillLocalAccountAddresses({ apiKey: 'test-key' });

    expect(backfillMock).toHaveBeenCalledWith({ apiKey: 'test-key' });
  });

  // A record whose derivation failed comes back without an address, and the
  // dialog renders it without a chip rather than with somebody else's.
  it('leaves out the records that resolved nothing', async () => {
    backfillMock.mockResolvedValue([{ credentialId: 'cred-1', address: ADDRESS }, { credentialId: 'cred-2' }] as never);

    expect(await backfillLocalAccountAddresses({})).toEqual({ 'cred-1': ADDRESS });
  });
});

describe('storedAccountAddress', () => {
  const KEY = `0x${'5a'.repeat(64)}` as const;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps the address stored with the account', () => {
    expect(storedAccountAddress({ address: ADDRESS, publicKey: KEY })).toBe(ADDRESS);
  });

  it('resolves an account stored without one to the account its key created, with nothing read', () => {
    expect(storedAccountAddress({ publicKey: KEY })).toBe(deriveAccountRecordV1(KEY).address);
    expect(backfillMock).not.toHaveBeenCalled();
  });

  it('resolves to the address of the record stored with it when the record is the key’s own', () => {
    const record = { ...deriveAccountRecordV1(KEY), address: deriveAccountRecordV1(KEY).address.toLowerCase() };

    expect(storedAccountAddress({ account: record as never, publicKey: KEY })).toBe(deriveAccountRecordV1(KEY).address);
  });

  it('resolves to none for an entry stored without a key', () => {
    expect(storedAccountAddress({ publicKey: undefined as never })).toBeUndefined();
  });
});
