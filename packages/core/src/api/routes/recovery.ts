import type { Address, Hex } from 'viem';
import type {
    AdminBatch,
    ApproveCeremonyRequest,
    Ceremony,
    CeremonyApproval,
    CeremonyGuardian,
    CeremonyListResponse,
    CreateCeremonyRequest,
    CreatedCeremony,
    ReachableRecoveryChainConfig,
    RecoveryMethod,
    SubmitAdminBatchRequest,
    UnreachableRecoveryChainConfig,
} from '../../rpc/recovery.js';

/**
 * Recovery API routes, served by the recovery app behind the gateway.
 */
export const RECOVERY_ROUTE = '/recovery/v2';

/** The configs read as the backend sends it: `recognized` is added by the SDK. */
export interface RecoveryConfigWireResponse {
    chains: Array<
        | UnreachableRecoveryChainConfig
        | (Omit<ReachableRecoveryChainConfig, 'recoveries'> & { recoveries: Omit<RecoveryMethod, 'recognized'>[] })
    >;
}

/** A ceremony as the backend sends it: `recognized` is added by the SDK. */
export type CeremonyWireResponse = Omit<Ceremony, 'guardians'> & {
    guardians: Omit<CeremonyGuardian, 'recognized'>[] | null;
};

/**
 * Query for the ceremony list. Values travel as strings; the backend reads
 * `executed` and `pending` as booleans.
 */
export interface ListCeremoniesRequest {
    /** The smart account whose ceremonies are listed */
    account: Address;
    /** 'true' keeps the ceremonies executed on at least one chain, 'false' the others; absent keeps all */
    executed?: 'true' | 'false';
    /**
     * 'true' keeps the ceremonies COLLECTING, QUEUE_BLOCKED, PENDING, REQUESTED,
     * DISABLED or CANCEL_NOT_DELIVERED on at least one chain, 'false' the others;
     * absent keeps all
     */
    pending?: 'true' | 'false';
    /** Keeps the ceremonies that would install this new owner: 32 bytes (padded address) or 64 bytes (passkey x, y) */
    subject?: Hex;
    /** The `nextCursor` of the previous page, as it came; absent for the first page */
    before?: string;
}

/**
 * Route definitions for recovery operations. The shapes mirror the backend's
 * DTOs one to one; this file is the contract between the two repos.
 */
export interface RecoveryRoutes {
    GET_RECOVERY_CONFIG: {
        request: Record<string, never>;
        response: RecoveryConfigWireResponse;
        headers: { 'x-api-key'?: string };
        pathParams: { account: string };
    };
    SUBMIT_ADMIN_BATCH: {
        request: SubmitAdminBatchRequest;
        response: AdminBatch;
        headers: { 'x-api-key'?: string };
        pathParams?: never;
    };
    GET_ADMIN_BATCH: {
        request: Record<string, never>;
        response: AdminBatch;
        headers: { 'x-api-key'?: string };
        pathParams: { id: string };
    };
    CREATE_CEREMONY: {
        request: CreateCeremonyRequest;
        response: CreatedCeremony;
        headers: { 'x-api-key'?: string };
        pathParams?: never;
    };
    APPROVE_CEREMONY: {
        request: ApproveCeremonyRequest;
        response: CeremonyApproval;
        headers: { 'x-api-key'?: string };
        pathParams: { requestId: string };
    };
    GET_CEREMONY: {
        request: Record<string, never>;
        response: CeremonyWireResponse;
        headers: { 'x-api-key'?: string };
        pathParams: { requestId: string };
    };
    LIST_CEREMONIES: {
        request: ListCeremoniesRequest;
        response: CeremonyListResponse;
        headers: { 'x-api-key'?: string };
        pathParams?: never;
    };
}
