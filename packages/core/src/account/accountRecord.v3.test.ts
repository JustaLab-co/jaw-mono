/** v2 account records, against the addresses and calldata the deployed v2 factory gives (vectors/README.md). */
import type { Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { accountVectors, RECIPE } from '../../testing/v2Vectors.js';
import { UnsupportedAccountVersionError } from '../errors/index.js';
import {
    accountRecordFactoryData,
    deriveAccountRecord,
    deriveAccountRecordV1,
    deriveAccountRecordV3,
    isAccountRecordOf,
} from './accountRecord.js';
import { createSmartAccount } from './smartAccount.js';
import { ACCOUNT_RECIPE_V3, contractLineOf } from './contracts.js';

const [passkey] = accountVectors.accounts;

describe('deriveAccountRecordV3', () => {
    it.each(accountVectors.accounts)('derives the address the factory reports for $description', (vector) => {
        expect(deriveAccountRecordV3(vector.owner, RECIPE)).toEqual({
            address: vector.address,
            version: 3,
            factory: RECIPE.factory,
            owners: [vector.owner],
            nonce: '0',
        });
    });

    it('gives the same record for an owner in either case', () => {
        const upper = `0x${passkey.owner.slice(2).toUpperCase()}` as Hex;
        expect(deriveAccountRecordV3(upper, RECIPE)).toEqual(deriveAccountRecordV3(passkey.owner, RECIPE));
    });

    it.each([
        ['an address that is not padded', `0x${'11'.repeat(20)}`],
        ['an address padded on the right', `0x${'11'.repeat(20)}${'00'.repeat(12)}`],
        ['32 bytes that are not an address', `0x${'11'.repeat(32)}`],
        ['the zero address', `0x${'00'.repeat(32)}`],
        ['a public key with its 04 prefix', `0x04${'11'.repeat(64)}`],
        // Half a byte short. Counted in bytes, both would look complete.
        ['a public key that lost a digit', passkey.owner.slice(0, -1) as Hex],
        ['a padded address that lost a digit', `0x${'0'.repeat(23)}${'11'.repeat(20)}`],
        ['nothing', '0x'],
    ] as const)('refuses %s', (_, owner) => {
        expect(() => deriveAccountRecordV3(owner, RECIPE)).toThrow('must be a 64-byte public key');
    });
});

describe('accountRecordFactoryData', () => {
    it.each(accountVectors.accounts)('gives the createAccount calldata of $description', (vector) => {
        expect(accountRecordFactoryData(deriveAccountRecordV3(vector.owner, RECIPE))).toBe(vector.factoryData);
    });

    it('refuses a record of an unknown version', () => {
        const record = { ...deriveAccountRecordV3(passkey.owner, RECIPE), version: 2 };
        expect(() => accountRecordFactoryData(record)).toThrow(UnsupportedAccountVersionError);
    });
});

describe('the v2 recipe of the SDK', () => {
    it('is the deployment the vectors come from', () => {
        expect(ACCOUNT_RECIPE_V3).toEqual(RECIPE);
    });

    it.each(accountVectors.accounts)('gives $description its v2 address by version', ({ owner, address }) => {
        expect(deriveAccountRecord(3, owner)).toMatchObject({ version: 3, address });
    });
});

describe('a v2 record where v1 is expected', () => {
    it('refuses to build a v1 account from a v2 record', async () => {
        const record = deriveAccountRecordV3(passkey.owner, RECIPE);
        await expect(createSmartAccount({} as never, {} as never, record)).rejects.toThrow(
            UnsupportedAccountVersionError
        );
    });

    it('does not take a v2 record for the v1 record of the same key', () => {
        expect(isAccountRecordOf(deriveAccountRecordV3(passkey.owner, RECIPE), passkey.owner)).toBe(false);
    });
});

describe('contractLineOf', () => {
    it('knows version 1 as v1 and version 3 as v2', () => {
        expect(contractLineOf(1)).toBe('v1');
        expect(contractLineOf(3)).toBe('v2');
        expect(deriveAccountRecord(1, passkey.owner)).toEqual(deriveAccountRecordV1(passkey.owner));
    });

    it.each([0, 2, 4, NaN, undefined as never])('refuses version %s, and says which', (version) => {
        expect(() => contractLineOf(version)).toThrow(
            expect.objectContaining({ name: 'UnsupportedAccountVersionError', version })
        );
    });
});
