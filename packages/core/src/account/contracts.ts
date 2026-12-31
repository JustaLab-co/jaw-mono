import type { Address, Hex } from 'viem';
import type { SmartAccount } from 'viem/account-abstraction';
import { UnsupportedAccountVersionError } from '../errors/account.js';

/** The contracts an account is on. Not the version of its record: a v2 account has record version 3. */
export type ContractLine = 'v1' | 'v2';

/** What every v2 account is created from, and the modules it uses. */
export type AccountRecipeV3 = {
    version: 3;
    factory: Address;
    /** `factory.initCodeHash()`, the same on every chain. */
    initCodeHash: Hex;
    ownerValidator: Address;
    permissionModule: Address;
    recoveryModule: Address;
    nonce: bigint;
};

/**
 * The v2 test deployment, which is only on Base Sepolia. Every address here, and the address of every
 * account made from it, changes with the final contracts (ENGR-1924). Do not release it.
 */
export const ACCOUNT_RECIPE_V3: AccountRecipeV3 = {
    version: 3,
    factory: '0x12102c3B973f1513183bE2EC360a5B9024875fE1',
    initCodeHash: '0x7bee70f050abf9e4dc125e46c5441945d5c659bf0e889c36e6b5ac0f60916b9c',
    ownerValidator: '0xa73FF3f4db6Fa7A5075f547DD7806656454635B7',
    permissionModule: '0xf26Ca3a4FFd32b1405146Db8F1A7F21BE5baA8af',
    recoveryModule: '0x91f71642D3decC5187fC130bCB0fB2731d1811aA',
    nonce: 0n,
};

/** The contracts of a record's version. 2 is left out on purpose: account recovery on v1 has taken it. */
export function contractLineOf(version: number): ContractLine {
    if (version === 1) return 'v1';
    if (version === 3) return 'v2';
    throw new UnsupportedAccountVersionError(version);
}

/** What `toJawAccount` returns. */
export type JawSmartAccount = SmartAccount & { contractLine: 'v2' };

/** An account with no `contractLine` is v1, so one built with `toJustanAccount` keeps working. */
export function isV2Account(account: SmartAccount): account is JawSmartAccount {
    return (account as Partial<JawSmartAccount>).contractLine === 'v2';
}
