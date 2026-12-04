import { standardErrors } from '../errors/index.js';
import { isRecord } from './paramUtils.js';

const METHOD = 'wallet_getPrivacyAccount';

/**
 * wallet_getPrivacyAccount takes nothing from the app: which account, which
 * site and which keys are all decided by keys.jaw.id. The site is read from the
 * message channel, never from params, so an app cannot ask for another site's
 * private account.
 *
 * Accepts no params, `[]` or `[{}]`, so a field can be added later without
 * changing the method; anything else is refused rather than ignored.
 *
 * @throws -32602 when the params are anything else
 */
export function normalizeGetPrivacyAccountParams(params: unknown): Record<string, never> {
    if (params === undefined || params === null) return {};
    if (!Array.isArray(params) || params.length > 1) {
        throw standardErrors.rpc.invalidParams(`${METHOD}: takes no params`);
    }
    if (params.length === 1 && (!isRecord(params[0]) || Object.keys(params[0]).length > 0)) {
        throw standardErrors.rpc.invalidParams(`${METHOD}: takes no params`);
    }
    return {};
}
