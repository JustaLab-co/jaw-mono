/** v2 permission encoding and ids, against `cast` and the deployed module's `hashGrant` (vectors/README.md). */
import type { Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { accountVectors, permissionVectors, toGrant, toPermission } from '../../testing/v2Vectors.js';
import { encodeGrant, findGrantNonce, grantIdOf, hashGrant, permissionIdV2, toAccountGrant } from './grants.js';

const ACCOUNT = accountVectors.accounts[0].address;
const { grants, permissionIds } = permissionVectors;

describe.each(grants)('a grant of $description', (vector) => {
    const { grant, encoded, hash, ids } = vector;

    it('comes from the permission an app asks for, with no salt', () => {
        const built = toAccountGrant(toPermission(vector, ACCOUNT));
        expect(built).toEqual(toGrant(grant));
        expect(encodeGrant(built)).toBe(encoded.toLowerCase());
    });

    it('has the hash the module gives', () => {
        expect(hashGrant(toGrant(grant))).toBe(hash);
    });

    it.each(ids)('has the contract id for counter $grantNonce', ({ grantNonce, grantId }) => {
        expect(grantIdOf(BigInt(grantNonce), hash)).toBe(grantId);
    });
});

it('turns a yearly limit into 12 months, as v1 does', () => {
    const permission = toPermission(grants[0], ACCOUNT);
    const [spend] = permission.spends;
    const { spends } = toAccountGrant({ ...permission, spends: [{ ...spend, unit: 'year', multiplier: 2 }] });
    expect(spends).toEqual([{ ...spend, unit: 4, multiplier: 24 }]);
});

describe('permissionIdV2', () => {
    it.each(permissionIds)('matches for chain $chainId and account $account', ({ expected, ...parts }) => {
        expect(permissionIdV2(parts)).toBe(expected);
    });

    it('keeps the same grant apart on another chain, account and module', () => {
        const [{ expected, ...parts }] = permissionIds;
        const others = [
            { ...parts, module: parts.account },
            ...permissionIds.slice(1).map(({ expected: _, ...other }) => other),
        ].map(permissionIdV2);
        expect(new Set([expected, ...others]).size).toBe(4);
    });
});

describe('findGrantNonce', () => {
    const [{ hash }] = grants;

    it('finds the counter when other grants came in between', () => {
        expect(findGrantNonce(grantIdOf(5n, hash), hash, 5n)).toBe(5n);
        expect(findGrantNonce(grantIdOf(9n, hash), hash, 5n)).toBe(9n);
        expect(findGrantNonce(grantIdOf(9n, hash).toUpperCase().replace('0X', '0x') as Hex, hash, 5n)).toBe(9n);
    });

    it('finds nothing for an earlier counter, one out of reach, or another grant', () => {
        expect(findGrantNonce(grantIdOf(4n, hash), hash, 5n)).toBeUndefined();
        expect(findGrantNonce(grantIdOf(69n, hash), hash, 5n)).toBeUndefined();
        expect(findGrantNonce(grantIdOf(5n, grants[1].hash), hash, 5n)).toBeUndefined();
    });
});
