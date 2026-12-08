import { PasskeyRoutes, PASSKEY_ROUTE, ACCOUNT_ROUTE } from './passkey.js';
import { PermissionsRoutes, PERMISSIONS_ROUTE } from './permissions.js';
import { AnalyticsRoutes, ANALYTICS_ROUTE } from './analytics.js';
import { CallsHistoryRoutes, CALLS_HISTORY_ROUTE } from './callsHistory.js';
import { RecoveryRoutes, RECOVERY_ROUTE } from './recovery.js';

/**
 * All API routes combined
 */
export type ROUTES = PasskeyRoutes & PermissionsRoutes & AnalyticsRoutes & CallsHistoryRoutes & RecoveryRoutes;

/**
 * Route paths mapped to their keys
 * Routes with dynamic segments use colon-prefixed parameters (e.g., :hash)
 */
export const Routes: Record<keyof ROUTES, string> = {
    REGISTER_PASSKEY: PASSKEY_ROUTE,
    UPDATE_PASSKEY: `${PASSKEY_ROUTE}/:credentialId`,
    LOOKUP_PASSKEYS: PASSKEY_ROUTE,
    GET_ACCOUNT_BY_CREDENTIAL: ACCOUNT_ROUTE,
    ADD_ACCOUNT_PASSKEY: `${ACCOUNT_ROUTE}/:address/passkeys`,
    STORE_PERMISSION: PERMISSIONS_ROUTE,
    GET_PERMISSION: `${PERMISSIONS_ROUTE}/:hash`,
    DELETE_PERMISSION: `${PERMISSIONS_ROUTE}/:hash`,
    LOG_ACCOUNT_ISSUANCE: ANALYTICS_ROUTE,
    LOG_SIGNATURE: `${ANALYTICS_ROUTE}/signature`,
    UPDATE_CALL_STATUS: `${CALLS_HISTORY_ROUTE}/:id`,
    GET_CALLS_HISTORY: CALLS_HISTORY_ROUTE,
    GET_RECOVERY_CONFIG: `${RECOVERY_ROUTE}/configs/:account`,
    SUBMIT_ADMIN_BATCH: `${RECOVERY_ROUTE}/admin-batches`,
    GET_ADMIN_BATCH: `${RECOVERY_ROUTE}/admin-batches/:id`,
    CREATE_CEREMONY: `${RECOVERY_ROUTE}/ceremonies`,
    APPROVE_CEREMONY: `${RECOVERY_ROUTE}/ceremonies/:requestId/approvals`,
    GET_CEREMONY: `${RECOVERY_ROUTE}/ceremonies/:requestId`,
    LIST_CEREMONIES: `${RECOVERY_ROUTE}/ceremonies`,
};

export { PASSKEY_ROUTE } from './passkey.js';
export type { PasskeyRoutes } from './passkey.js';
export { PERMISSIONS_ROUTE } from './permissions.js';
export type { PermissionsRoutes } from './permissions.js';
export { ANALYTICS_ROUTE } from './analytics.js';
export type { AnalyticsRoutes, LogAccountIssuanceRequest, LogSignatureRequest, IssuanceType } from './analytics.js';
export { CALLS_HISTORY_ROUTE } from './callsHistory.js';
export type {
    CallsHistoryRoutes,
    UpdateCallStatusRequest,
    GetCallsHistoryRequest,
    CallsHistoryItem,
} from './callsHistory.js';
export { RECOVERY_ROUTE } from './recovery.js';
export type { RecoveryRoutes, ListCeremoniesRequest } from './recovery.js';
