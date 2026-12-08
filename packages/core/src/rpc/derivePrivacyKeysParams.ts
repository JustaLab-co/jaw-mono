import { standardErrors } from '../errors/index.js';
import { isRecord } from './paramUtils.js';

const METHOD = 'wallet_derivePrivacyKeys';

/**
 * What an app may name: what the key is for and its version, e.g.
 * `privacy-pools/v1`. Lowercase segments, so the label keys builds from it
 * stays inside the PRF label grammar (`jaw.id/<use>/v<N>`).
 */
const PURPOSE_PATTERN = /^(?:[a-z0-9][a-z0-9-]{0,63}\/){1,4}v[1-9][0-9]{0,5}$/;

/**
 * A wallet_derivePrivacyKeys request after validation.
 *
 * The app names only the purpose. Which app is asking is never a param: keys
 * reads the requesting origin from the message itself and binds the key to it,
 * so a site cannot ask for another site's key.
 */
export interface NormalizedDerivePrivacyKeysParams {
    purpose: string;
}

/**
 * Validates the dapp's params before any dialog opens, in both modes.
 * @throws -32602 when the params are not `[{ purpose: '<use>/v<N>' }]`
 */
export function normalizeDerivePrivacyKeysParams(params: unknown): NormalizedDerivePrivacyKeysParams {
    if (!Array.isArray(params) || params.length !== 1 || !isRecord(params[0])) {
        throw standardErrors.rpc.invalidParams(`${METHOD}: expected a single object parameter`);
    }
    const { purpose } = params[0];
    if (typeof purpose !== 'string' || !PURPOSE_PATTERN.test(purpose)) {
        throw standardErrors.rpc.invalidParams(
            `${METHOD}: purpose must be lowercase segments ending in a version, e.g. "privacy-pools/v1"`
        );
    }
    return { purpose };
}

/**
 * The AppSpecific refusal: the passkey there belongs to the dapp's own domain and
 * PRF would run in the dapp's page, so the method is cross-platform only.
 * Malformed params are still reported as such first, the same answer the
 * cross-platform path gives. Used by the provider before anything is shown (a
 * silent connect would put up Sign in or Create Account first) and by the signer.
 * @throws -32602 for malformed params, otherwise 4200
 */
export function refuseDerivePrivacyKeysInAppSpecificMode(params: unknown): never {
    normalizeDerivePrivacyKeysParams(params);
    throw standardErrors.provider.unsupportedMethod(`${METHOD} is only available in cross-platform mode`);
}
