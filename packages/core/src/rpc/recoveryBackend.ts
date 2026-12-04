import {
    RECOVERY_RETRY_BUDGET_MS,
    RecoveryBackendError,
    isRecoveryReadRoute,
    recoveryStoredFor,
    toRecoveryBackendError,
    type RecoveryBackendCode,
    type RecoveryRoute,
} from '../errors/recoveryBackendError.js';

/** The most times one recovery call is sent, the first included. */
export const RECOVERY_MAX_ATTEMPTS = 3;

/**
 * The longest the doubling takes a wait between two attempts, in ms. A wait
 * the server asked for that is longer is waited out as asked, never cut to it.
 */
export const RECOVERY_RETRY_CAP_MS = 8_000;

/** What `decideRecoveryRetry` answers: send the same request again after `afterMs`, or stop. */
export type RecoveryRetryDecision = { retry: false } | { retry: true; afterMs: number };

/**
 * Whether the same request may be sent again on this route after this code.
 *
 * - A read: always; it changes nothing.
 * - An approval: always. The backend takes a repeated approval of the same
 *   guardian as the same approval, skipping the proof check and queueing the
 *   request if it can.
 * - A passkey link: always. Linking a passkey already linked to the account
 *   succeeds without a change.
 * - A ceremony create: on `quota_busy`, which the backend raises before it
 *   stores anything and its runbook lets a client retry, and when no answer
 *   arrived. The id is the hash of the tuple sent, so a create that landed
 *   answers `ceremony_exists` to the same tuple, and `createCeremony` reads
 *   that ceremony back.
 * - An admin batch: on `quota_busy` only, raised before anything is stored.
 *   Without an answer the batch may have landed, so it is never sent again.
 */
function mayResend(route: RecoveryRoute, code: RecoveryBackendCode): boolean {
    if (isRecoveryReadRoute(route)) return true;
    switch (route) {
        case 'APPROVE_CEREMONY':
        case 'ADD_ACCOUNT_PASSKEY':
            return true;
        case 'CREATE_CEREMONY':
            return code === 'quota_busy' || code === 'network' || code === 'timeout';
        case 'SUBMIT_ADMIN_BATCH':
            return code === 'quota_busy';
        default:
            return false;
    }
}

/**
 * Whether a recovery call that failed is sent again, and after how long.
 *
 * Only an error that passes soon (`retry.kind === 'soon'`) is retried, never
 * one that passes later, needs a change, or will not pass; and only on a
 * route where the same request may be sent again (an approval, a read, and a
 * write only where the backend shows nothing was stored or a repeat is
 * recognized). At most `RECOVERY_MAX_ATTEMPTS` attempts in all.
 *
 * The wait is never shorter than the error's own `afterMs`, the wait the
 * server asked for when it named one: it doubles from there with each
 * attempt up to `RECOVERY_RETRY_CAP_MS`, never below `afterMs`, and jitter
 * only adds to it, up to half of it and at most half the cap. An `afterMs`
 * past `RECOVERY_RETRY_BUDGET_MS` is not retried, and a call stops before a
 * retry whose wait would take its waits past that budget in all.
 *
 * Pure: the time to wait is returned, never slept, and `random` is injected.
 *
 * @param error - The error the last attempt failed with
 * @param attempt - How many attempts were made, 1 after the first
 * @param random - A number in [0, 1); `Math.random` when omitted
 */
export function decideRecoveryRetry(
    error: Pick<RecoveryBackendError, 'code' | 'route' | 'retry'>,
    attempt: number,
    random: () => number = Math.random
): RecoveryRetryDecision {
    if (attempt >= RECOVERY_MAX_ATTEMPTS) return { retry: false };
    if (error.retry.kind !== 'soon' || !mayResend(error.route, error.code)) return { retry: false };
    const asked = error.retry.afterMs;
    if (asked > RECOVERY_RETRY_BUDGET_MS) return { retry: false };
    const wait = Math.max(asked, Math.min(RECOVERY_RETRY_CAP_MS, asked * 2 ** Math.max(0, attempt - 1)));
    const jitter = Math.min(Math.max(random(), 0), 1) * Math.min(wait, RECOVERY_RETRY_CAP_MS) * 0.5;
    return { retry: true, afterMs: Math.ceil(wait + jitter) };
}

/** How a recovery call waits and draws its jitter; injected by tests. */
export interface RecoveryCallOptions {
    /** Whether a 2xx body is what the route answers; a body that is not fails with `unknown` */
    accept?: (body: unknown) => boolean;
    sleep?: (ms: number) => Promise<void>;
    random?: () => number;
}

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The one way a recovery backend call is made: `send` is called, retried as
 * `decideRecoveryRetry` decides, and anything it throws becomes a
 * `RecoveryBackendError`. The waits between attempts add up to at most
 * `RECOVERY_RETRY_BUDGET_MS`: a retry that would wait past it is not sent,
 * and the call ends with the error that asked for it. `stored` on the error
 * that ends the call is the most any attempt proved: true when one did, null
 * when one could not tell.
 * @internal
 */
export async function recoveryCall<T>(
    route: RecoveryRoute,
    send: () => Promise<T>,
    { accept, sleep = sleepFor, random = Math.random }: RecoveryCallOptions = {}
): Promise<T> {
    let kept = false;
    let unsure = false;
    let waited = 0;
    for (let attempt = 1; ; attempt++) {
        let error: RecoveryBackendError;
        try {
            const body = await send();
            if (accept && !accept(body)) {
                throw new RecoveryBackendError({
                    code: 'unknown',
                    status: null,
                    detail: null,
                    route,
                    retry: { kind: 'no' },
                    stored: recoveryStoredFor(route, 'unknown'),
                    message: `The recovery backend answered ${route} with a body that is not what it answers`,
                });
            }
            return body;
        } catch (raw) {
            error = toRecoveryBackendError(raw, route);
        }
        kept ||= error.stored === true;
        unsure ||= error.stored === null;

        const decision = decideRecoveryRetry(error, attempt, random);
        if (!decision.retry || waited + decision.afterMs > RECOVERY_RETRY_BUDGET_MS) {
            throw withStored(error, kept ? true : unsure ? null : false);
        }
        waited += decision.afterMs;
        await sleep(decision.afterMs);
    }
}

/** `error` with `stored` as every attempt together proved it. */
export function withStored(error: RecoveryBackendError, stored: boolean | null): RecoveryBackendError {
    if (error.stored === stored) return error;
    return new RecoveryBackendError({
        code: error.code,
        status: error.status,
        detail: error.detail,
        route: error.route,
        retry: error.retry,
        stored,
        cause: error.cause,
        message: error.message,
    });
}
