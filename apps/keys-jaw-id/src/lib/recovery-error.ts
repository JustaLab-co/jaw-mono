import { serializeError } from '@jaw.id/core';
import { recoveryAppError } from '@jaw.id/ui';

/** What a recovery request is answered with when it ends in an error: the JSON-RPC error the app reads. */
export interface RecoveryAnswer {
  code: number;
  message: string;
  /** What `describeRecoveryError` reads on the app's side: `{ code, status, detail, retry, stored }` for a backend failure. */
  data?: unknown;
}

/**
 * The answer for a recovery screen's error, the same the App-Specific dialogs give: the error the
 * shared `recoveryAppError` picks, serialized as core's provider serializes it, so the app reads
 * the same numeric code and `data` from the keys popup as from its own dialog. The stack stays
 * here.
 */
export function recoveryAnswer(error: unknown): RecoveryAnswer {
  const { code, message, data } = serializeError(recoveryAppError(error));
  return data === undefined ? { code, message } : { code, message, data };
}
