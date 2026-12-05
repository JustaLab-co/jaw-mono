/**
 * Stand-in for `gasLimitsFromCapability`, which `@jaw.id/core` does not export
 * yet. Delete this file, and the test mocks that install it, when core ships the
 * real one.
 *
 * Written to the agreed contract, not to keys' code: every field of
 * `capabilities.gasLimits` is an optional hex quantity, `optional: true` is
 * allowed, a field left out stays out so JAW estimates it, and a value that is
 * not a hex quantity is refused with -32602.
 *
 * It imports nothing from core, so a `vi.mock('@jaw.id/core')` factory can load it.
 */
const invalidParams = (message: string) => Object.assign(new Error(message), { code: -32602 });

const FIELDS = ['callGasLimit', 'verificationGasLimit', 'preVerificationGas'] as const;

export function gasLimitsFromCapability(
  capability: unknown
): Partial<Record<(typeof FIELDS)[number], bigint>> | undefined {
  if (capability === undefined) return undefined;
  if (typeof capability !== 'object' || capability === null) {
    throw invalidParams('capabilities.gasLimits must be an object');
  }
  const gas: Partial<Record<(typeof FIELDS)[number], bigint>> = {};
  for (const field of FIELDS) {
    const value = (capability as Record<string, unknown>)[field];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) {
      throw invalidParams(`capabilities.gasLimits.${field} must be a hex quantity`);
    }
    gas[field] = BigInt(value);
  }
  return Object.keys(gas).length > 0 ? gas : undefined;
}
