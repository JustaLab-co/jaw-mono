import type { UserOpGasLimits } from './smartAccount.js';

/**
 * The limits in `gas` that are set, to spread into a userOp request or over a bundler estimate:
 * each one replaces the estimate for that field, and a field left out stays the estimate.
 */
export function gasLimitOverrides(gas: UserOpGasLimits | undefined): UserOpGasLimits {
    return {
        ...(gas?.callGasLimit !== undefined && { callGasLimit: gas.callGasLimit }),
        ...(gas?.verificationGasLimit !== undefined && { verificationGasLimit: gas.verificationGasLimit }),
        ...(gas?.preVerificationGas !== undefined && { preVerificationGas: gas.preVerificationGas }),
    };
}
