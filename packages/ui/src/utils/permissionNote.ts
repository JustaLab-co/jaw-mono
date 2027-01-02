import {
  normalizePermissionNote,
  type FeeRefillCapability,
  type GrantedFeeRefill,
  type GrantPermissionsOptions,
  type SpenderPrefund,
} from '@jaw.id/core';

/**
 * The note to show on a revoke screen, from the permission as the relay stored it: trimmed, or
 * undefined when there is none or it breaks the rule. The relay refuses such a note, so the last
 * case only guards the screen against a record written some other way.
 */
export function storedPermissionNote(note: unknown): string | undefined {
  try {
    return normalizePermissionNote(note);
  } catch {
    return undefined;
  }
}

/** The options a grant screen hands `Account.grantPermissions`: the prefund, the note and the fee limit it showed. */
export function grantOptions(
  prefund: SpenderPrefund | null | undefined,
  note: string | undefined,
  feeRefill?: FeeRefillCapability
): GrantPermissionsOptions | undefined {
  if (!prefund && !note && !feeRefill) return undefined;
  return { ...(prefund ? { prefund } : {}), ...(note ? { note } : {}), ...(feeRefill ? { feeRefill } : {}) };
}

/**
 * What the app needs to revoke the fee permission a failed grant may have left active, or undefined
 * when there is none. Nothing else in the error's data reaches the app.
 */
export function feeRefillData(error: unknown): { feeRefill: GrantedFeeRefill } | undefined {
  const feeRefill = (error as { data?: { feeRefill?: GrantedFeeRefill } } | null)?.data?.feeRefill;
  return feeRefill && { feeRefill };
}
