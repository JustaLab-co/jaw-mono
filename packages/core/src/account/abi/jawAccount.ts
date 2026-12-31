import { parseAbi } from 'viem';

/** The v2 account factory. */
export const jawAccountFactoryAbi = parseAbi([
    'function createAccount(bytes[] initialOwners, uint256 index, address upgradeTo, bytes upgradeData) payable returns (address)',
    'function getAddress(bytes[] initialOwners, uint256 index) view returns (address)',
    'function initCodeHash() view returns (bytes32)',
]);
