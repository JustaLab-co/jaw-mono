/**
 * Entry point for keys.jaw.id, not for dApps.
 *
 * What it exports is safe only when the caller is keys itself, so it is kept out of
 * the package's public entry point rather than documented as off limits there.
 *
 * ESM only, on purpose. The CJS build is a bundle per entry point, so a second one
 * would carry its own copy of the store: the origin set through it would land in a
 * different instance from the one the request path reads, and the header would go
 * missing with nothing failing. A `require` of this path fails loudly instead.
 */
export { setDappOrigin, dappOriginHeader } from './dappOrigin.js';

// Also used by @jaw.id/ui, which runs on dApp pages in app-specific mode. There it
// adds nothing: only keys sets the origin it reads.
export { jawHttp } from './utils/jawHttp.js';

// The address a device entry signs for, resolved as Account sign-in resolves it and never by
// assuming a recipe: what `Account.backfillStoredAccountAddresses` fills in for an entry stored
// without its address or record. For the connect screens of keys and @jaw.id/ui, which read the
// stored list before that backfill writes it.
export { resolveStoredAccountAddress, type StoredAccountEntry } from './account/storedAccountRecord.js';

// The record a device entry's stored record or key derives, offline. For an entry with no record it
// derives the first recipe's, which is the wrong account for an entry of a later recipe; kept until
// keys and @jaw.id/ui move to `resolveStoredAccountAddress`.
export { resolveAccountRecord } from './account/accountRecord.js';

// Passkey PRF key derivation, cross-platform mode only: in keys the PRF output is
// the same for every app and never leaves keys. Not on the public entry point, so
// app-specific mode (where it would run in the dApp's page) does not offer it.
export { derivePrfKeys, PrfUnavailableError, type EvaluatePrfOptions } from './prf/index.js';

// Safe (multisig) transactions read from the Safe's point of view, for the screens in
// keys and @jaw.id/ui that show what a Safe transaction does before an owner approves it.
// Pure helpers over the typed data or calldata being signed.
export * from './safe/index.js';
