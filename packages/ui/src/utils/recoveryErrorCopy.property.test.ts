// For any recovery backend failure, whatever its code, route, status, detail, retry rule and
// whether it kept anything: the words have a title and a body, and never carry the error's code,
// its detail or its status. Only the Details disclosure names the code. The codes and routes are
// written out from core's `RecoveryBackendCode` and `RecoveryRoute`, not read from the copy.
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  RecoveryBackendError,
  describeRecoveryError,
  type RecoveryBackendCode,
  type RecoveryRetry,
  type RecoveryRoute,
} from '@jaw.id/core';
import { recoveryErrorCopy, recoveryErrorDetails, type RecoveryStep, type RecoveryViewer } from './recoveryErrorCopy';

const CODES: RecoveryBackendCode[] = [
  'invalid_request',
  'bad_request',
  'not_found',
  'payload_too_large',
  'unsupported_media_type',
  'request_rejected',
  'database_unavailable',
  'internal_error',
  'relayer_not_configured',
  'api_key_required',
  'quota_busy',
  'quota_exceeded',
  'chain_unreachable',
  'chain_disabled',
  'chain_not_supported',
  'ceremony_exists',
  'salt_used',
  'subject_already_owner',
  'account_not_enrolled',
  'unrecoverable_config',
  'invalid_subject',
  'ceremony_not_found',
  'not_a_guardian',
  'ceremony_expired',
  'ceremony_not_collecting',
  'invalid_proof',
  'invalid_admin_op',
  'cancel_not_solo',
  'invalid_owner_bytes',
  'expiry_out_of_range',
  'admin_batch_rejected',
  'batch_exists',
  'cancel_already_queued',
  'request_not_pending',
  'request_not_found',
  'batch_not_found',
  'api_key_invalid',
  'api_key_not_found',
  'origin_not_allowed',
  'keyless_origin_refused',
  'access_refused',
  'api_key_service_unavailable',
  'keyless_origin_unavailable',
  'account_not_found',
  'passkey_already_registered',
  'invalid_public_key',
  'network',
  'timeout',
  'gateway',
  'unknown',
];

const ROUTES: RecoveryRoute[] = [
  'GET_RECOVERY_CONFIG',
  'SUBMIT_ADMIN_BATCH',
  'GET_ADMIN_BATCH',
  'CREATE_CEREMONY',
  'APPROVE_CEREMONY',
  'GET_CEREMONY',
  'LIST_CEREMONIES',
  'ADD_ACCOUNT_PASSKEY',
];

const VIEWERS: RecoveryViewer[] = ['owner', 'recovering', 'guardian'];
const STEPS: RecoveryStep[] = ['setup', 'repair', 'activate', 'start', 'status', 'approve', 'cancel', 'remove-passkey'];

const retry: fc.Arbitrary<RecoveryRetry> = fc.oneof(
  fc.constant({ kind: 'no' } as const),
  fc.constant({ kind: 'later' } as const),
  fc.constant({ kind: 'after-fix' } as const),
  fc.integer({ min: 0, max: 600_000 }).map((afterMs) => ({ kind: 'soon', afterMs }) as const)
);

/**
 * The details the backend sends: a chain id (known or not), a list of them, a chain id and a
 * reason, a batch id, or an opaque token. A quota bucket name (`account`, `source`...) is left out:
 * it is read into the sentence that names whose limit it is ("This account has reached...").
 */
const detail: fc.Arbitrary<string | null> = fc.oneof(
  fc.constant(null),
  fc.constantFrom('8453', '1', '10', '84532', '999999', '31337'),
  fc.constantFrom('8453,10', '1,999999'),
  fc.constantFrom('8453 never_queued', '10 not_landed', '1 ended', '84532 SaltAlreadyUsed'),
  fc
    .array(fc.constantFrom(...'0123456789abcdef'.split('')), { minLength: 64, maxLength: 64 })
    .map((digits) => `0x${digits.join('')}`),
  fc.stringMatching(/^[a-z][a-z0-9_:-]{11,39}$/)
);

const failure = fc.record({
  code: fc.constantFrom(...CODES),
  route: fc.constantFrom(...ROUTES),
  status: fc.oneof(fc.constant(null), fc.integer({ min: 400, max: 599 })),
  detail,
  retry,
  stored: fc.constantFrom(true, false, null),
});

describe('the words for any recovery backend failure', () => {
  it('have a title and a body, and never carry the code, the detail or the status', () => {
    fc.assert(
      fc.property(
        failure,
        fc.constantFrom(...VIEWERS),
        fc.constantFrom(...STEPS),
        fc.boolean(),
        (init, viewer, step, retrying) => {
          const error = new RecoveryBackendError(init);
          const copy = recoveryErrorCopy(describeRecoveryError(error), { viewer, step, retrying });
          const text = `${copy.title}\n${copy.body}`;

          expect(copy.title.trim()).not.toBe('');
          expect(copy.body.trim()).not.toBe('');
          expect(text).not.toContain(error.code);
          if (error.detail !== null) expect(text).not.toContain(error.detail);
          if (error.status !== null) expect(text).not.toContain(String(error.status));
          // The code is for support, under Details only.
          expect(recoveryErrorDetails(error)).toBe(error.code);
        }
      ),
      { numRuns: 2_000 }
    );
  });
});
