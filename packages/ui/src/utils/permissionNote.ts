import {
  normalizePermissionNote,
  type FeeRefillCapability,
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
