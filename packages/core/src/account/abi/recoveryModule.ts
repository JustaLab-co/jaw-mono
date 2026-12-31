import { parseAbi } from 'viem';

export const recoveryModuleAbi = parseAbi([
    'struct Guardian { address verifier; bytes signer; uint32 delay; }',
    'function addGuardian(Guardian g)',
    'function guardians(address account) view returns (bytes32[] ids, Guardian[] list)',
    'function threshold(address account) view returns (uint256)',
]);
