/**
 * The recovery builders and ABIs against a second source of truth, produced
 * outside this repository: the recovery backend's pinned contract fixtures
 * (`jan-back-mono` apps/recovery/test/external/recovery-contracts/fixtures),
 * generated with forge and cast from `jaw-recovery` @ 7058c23 deployed to a
 * local Anvil. vectors/recovery-backend-fixtures.json copies them unedited.
 *
 * That deployment sits at its own manager and provider addresses, so the
 * typed-data builders take them through their overrides. A digest here that
 * moves is a change in the struct, the domain or the encoder, never in an
 * address.
 */
import { readFileSync } from 'node:fs';
import {
    concat,
    decodeFunctionResult,
    encodeAbiParameters,
    encodeFunctionData,
    getAddress,
    hashStruct,
    hashTypedData,
    keccak256,
    parseAbiParameters,
    recoverTypedDataAddress,
    toEventSelector,
    toFunctionSelector,
    type Abi,
    type Address,
    type Hex,
} from 'viem';
import { formatAbiItem } from 'viem/utils';
import { describe, expect, it } from 'vitest';

import {
    addRecoveryOp,
    computeRecoveryId,
    computeRequestId,
    recoverTypedData,
    recoveryAdminTypedData,
    RECOVER_TYPES,
    RECOVERY_ADMIN_TYPES,
    setThresholdOp,
    toOwnerBytes,
    type AdminOp,
} from './recovery.js';
import { RECOVERY_MANAGER_ABI, SIGNATURE_RECOVERY_PROVIDER_ABI } from './recoveryAbi.js';

type Typehash = { type: string; keccak: Hex; compiled: Hex };
type Selectors = { functions: Record<string, Hex>; errors: Record<string, Hex>; events: Record<string, Hex> };

type Fixtures = {
    contracts: string;
    deployment: { manager: Address; provider: Address };
    typehashes: Record<
        'RECOVER_TYPEHASH' | 'ADMIN_OP_TYPEHASH' | 'RECOVERY_ADMIN_TYPEHASH' | 'DOMAIN_TYPEHASH_SANS_CHAIN_ID',
        Typehash
    >;
    computeRecoveryId: { account: Address; provider: Address; commitment: Hex; recoveryId: Hex };
    requestId: { account: Address; subject: Hex; salt: Hex; requestId: Hex };
    recoverDigest: {
        provider: Address;
        manager: Address;
        account: Address;
        subject: Hex;
        salt: Hex;
        expiry: string;
        digest: Hex;
    };
    recoveryAdminDigest: { manager: Address; account: Address; ops: AdminOp[]; salt: Hex; expiry: string; digest: Hex };
    verify: { guardian: Address; commitment: Hex; proof: Hex; from: Address; returnData: Hex };
    calldata: {
        executeRecoveryAdmin: {
            account: Address;
            ops: AdminOp[];
            salt: Hex;
            expiry: string;
            ownerBytes: Hex;
            proof: Hex;
            data: Hex;
        };
        requestRecovery: {
            account: Address;
            subject: Hex;
            salt: Hex;
            expiry: string;
            approvals: { recoveryId: Hex; proof: Hex }[];
            data: Hex;
        };
        verify: {
            account: Address;
            subject: Hex;
            salt: Hex;
            expiry: string;
            commitment: Hex;
            proof: Hex;
            data: Hex;
        };
    };
    getRecoveriesReturn: {
        recoveries: { provider: Address; commitment: Hex; delay: number }[];
        returnData: Hex;
    };
    selectors: { manager: Selectors; provider: Selectors };
};

/** Read rather than imported, so the fixtures stay plain data with no build wiring. */
const F: Fixtures = JSON.parse(
    readFileSync(new URL('../../vectors/recovery-backend-fixtures.json', import.meta.url), 'utf8')
);

const { manager: MANAGER, provider: PROVIDER } = F.deployment;
const AT_THE_FIXTURE_DEPLOYMENT = { manager: MANAGER, provider: PROVIDER };

describe('the fixtures', () => {
    it('come from the contracts at the commit the SDK is built against', () => {
        expect(F.contracts).toBe('7058c231030ef5879ebf79ecf15988b28c36371a');
    });
});

describe('the typed data, against the typehashes the contracts compile', () => {
    it("hashes a guardian's approval as the provider does, with the manager as its first field", () => {
        const { account, subject, salt, expiry } = F.recoverDigest;
        const { message } = recoverTypedData(
            { account, subject, salt, expiry: Number(expiry) },
            AT_THE_FIXTURE_DEPLOYMENT
        );

        // SignatureRecoveryProvider._recoverDigest:
        // keccak256(abi.encode(RECOVER_TYPEHASH, manager, account, keccak256(subject), salt, expiry))
        expect(hashStruct({ data: message, primaryType: 'Recover', types: RECOVER_TYPES })).toBe(
            keccak256(
                encodeAbiParameters(parseAbiParameters('bytes32, address, address, bytes32, bytes32, uint256'), [
                    F.typehashes.RECOVER_TYPEHASH.compiled,
                    MANAGER,
                    account,
                    keccak256(subject),
                    salt,
                    BigInt(expiry),
                ])
            )
        );
    });

    it('hashes an admin batch as the manager does, each op under ADMIN_OP_TYPEHASH', () => {
        const { account, ops, salt, expiry } = F.recoveryAdminDigest;
        const { message } = recoveryAdminTypedData(
            { account, ops, salt, expiry: Number(expiry) },
            AT_THE_FIXTURE_DEPLOYMENT
        );

        // JustaRecoveryManager._recoveryAdminDigest
        const opHashes = ops.map((op) =>
            keccak256(
                encodeAbiParameters(parseAbiParameters('bytes32, uint8, bytes32'), [
                    F.typehashes.ADMIN_OP_TYPEHASH.compiled,
                    op.opType,
                    keccak256(op.data),
                ])
            )
        );
        expect(hashStruct({ data: message, primaryType: 'RecoveryAdmin', types: RECOVERY_ADMIN_TYPES })).toBe(
            keccak256(
                encodeAbiParameters(parseAbiParameters('bytes32, address, bytes32, bytes32, uint256'), [
                    F.typehashes.RECOVERY_ADMIN_TYPEHASH.compiled,
                    account,
                    keccak256(concat(opHashes)),
                    salt,
                    BigInt(expiry),
                ])
            )
        );
    });
});

describe('the digests, as the deployed contracts compute them', () => {
    it("gives the provider's recoverDigest for a guardian's approval", () => {
        const { account, subject, salt, expiry, digest } = F.recoverDigest;

        expect(
            hashTypedData(
                recoverTypedData({ account, subject, salt, expiry: Number(expiry) }, AT_THE_FIXTURE_DEPLOYMENT)
            )
        ).toBe(digest);
    });

    it("gives the manager's recoveryAdminDigest for an owner's batch", () => {
        const { account, ops, salt, expiry, digest } = F.recoveryAdminDigest;

        expect(
            hashTypedData(
                recoveryAdminTypedData({ account, ops, salt, expiry: Number(expiry) }, AT_THE_FIXTURE_DEPLOYMENT)
            )
        ).toBe(digest);
    });

    it('recovers the guardian from a signature the provider accepted, under the typed data the SDK builds', async () => {
        const { account, subject, salt, expiry } = F.calldata.verify;

        const signer = await recoverTypedDataAddress({
            ...recoverTypedData({ account, subject, salt, expiry: Number(expiry) }, AT_THE_FIXTURE_DEPLOYMENT),
            signature: F.verify.proof,
        });

        expect(signer).toBe(F.verify.guardian);
        expect(toOwnerBytes(signer).toLowerCase()).toBe(F.verify.commitment);
    });

    it("recovers the owner from a relayed batch's signature, under the typed data the SDK builds", async () => {
        const { account, ops, salt, expiry, ownerBytes, proof } = F.calldata.executeRecoveryAdmin;

        const signer = await recoverTypedDataAddress({
            ...recoveryAdminTypedData({ account, ops, salt, expiry: Number(expiry) }, AT_THE_FIXTURE_DEPLOYMENT),
            signature: proof,
        });

        expect(toOwnerBytes(signer).toLowerCase()).toBe(ownerBytes);
    });
});

describe('the ids', () => {
    it("gives the manager's computeRecoveryId", () => {
        const { account, provider, commitment, recoveryId } = F.computeRecoveryId;
        expect(computeRecoveryId(account, provider, commitment)).toBe(recoveryId);
    });

    it('gives the request id keccak256(abi.encode(account, subject, salt))', () => {
        const { account, subject, salt, requestId } = F.requestId;
        expect(computeRequestId(account, subject, salt)).toBe(requestId);
    });
});

describe('the calls, byte for byte', () => {
    it('encodes the add and threshold ops of the relayed batch as the manager decodes them', () => {
        const [add, threshold] = F.calldata.executeRecoveryAdmin.ops;
        const [recovery] = F.getRecoveriesReturn.recoveries;

        expect(
            addRecoveryOp(
                { provider: PROVIDER, commitment: recovery.commitment, delay: recovery.delay },
                AT_THE_FIXTURE_DEPLOYMENT
            )
        ).toEqual(add);
        expect(setThresholdOp(1)).toEqual(threshold);
    });

    it("encodes executeRecoveryAdmin with the manager's ABI", () => {
        const { account, ops, salt, expiry, ownerBytes, proof, data } = F.calldata.executeRecoveryAdmin;

        expect(
            encodeFunctionData({
                abi: RECOVERY_MANAGER_ABI,
                functionName: 'executeRecoveryAdmin',
                args: [account, ops, salt, BigInt(expiry), ownerBytes, proof],
            })
        ).toBe(data);
    });

    it("encodes requestRecovery with the manager's ABI", () => {
        const { account, subject, salt, expiry, approvals, data } = F.calldata.requestRecovery;

        expect(
            encodeFunctionData({
                abi: RECOVERY_MANAGER_ABI,
                functionName: 'requestRecovery',
                args: [account, subject, salt, BigInt(expiry), approvals],
            })
        ).toBe(data);
    });

    it("encodes verify with the provider's ABI, and reads its answer as the verify selector", () => {
        const { account, subject, salt, expiry, commitment, proof, data } = F.calldata.verify;

        expect(
            encodeFunctionData({
                abi: SIGNATURE_RECOVERY_PROVIDER_ABI,
                functionName: 'verify',
                args: [account, subject, salt, BigInt(expiry), commitment, proof],
            })
        ).toBe(data);
        expect(
            decodeFunctionResult({
                abi: SIGNATURE_RECOVERY_PROVIDER_ABI,
                functionName: 'verify',
                data: F.verify.returnData,
            })
        ).toBe(F.selectors.provider.functions['verify(address,bytes,bytes32,uint256,bytes,bytes)']);
    });

    it("reads getRecoveries' answer with the manager's ABI", () => {
        const { recoveries, returnData } = F.getRecoveriesReturn;

        expect(
            decodeFunctionResult({ abi: RECOVERY_MANAGER_ABI, functionName: 'getRecoveries', data: returnData })
        ).toEqual(recoveries.map((recovery) => ({ ...recovery, provider: getAddress(recovery.provider) })));
    });
});

/** Every item of an ABI by its canonical signature, with its selector or topic. */
function selectorsOf(abi: Abi): Selectors {
    const selectors: Selectors = { functions: {}, errors: {}, events: {} };
    for (const item of abi) {
        if (item.type === 'function')
            selectors.functions[formatAbiItem(item)] = toFunctionSelector(formatAbiItem(item));
        if (item.type === 'error') selectors.errors[formatAbiItem(item)] = toFunctionSelector(formatAbiItem(item));
        if (item.type === 'event') selectors.events[formatAbiItem(item)] = toEventSelector(formatAbiItem(item));
    }
    return selectors;
}

describe('the ABIs, item for item', () => {
    // Equal maps: nothing missing, nothing extra, every signature the same, so
    // any revert either contract can raise decodes by name.
    it('declare every function, error and event of the manager, and nothing else', () => {
        expect(selectorsOf(RECOVERY_MANAGER_ABI)).toEqual(F.selectors.manager);
    });

    it('declare every function and error of the provider, and nothing else', () => {
        expect(selectorsOf(SIGNATURE_RECOVERY_PROVIDER_ABI)).toEqual(F.selectors.provider);
    });
});
