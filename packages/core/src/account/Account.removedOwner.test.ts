/**
 * Removing an owner, and sending with a passkey that no longer owns the
 * account, against a faked network. Only the network is faked: the chain and
 * the bundler answer JSON-RPC through fetch, and the REST calls are stubbed.
 * The account, the operation the bundler receives, its gas and the passkey's
 * signature are built by the real send path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, createPrivateKey, generateKeyPairSync, sign as signDer } from 'node:crypto';
import {
    decodeFunctionData,
    encodeFunctionResult,
    getAddress,
    multicall3Abi,
    numberToHex,
    pad,
    type Address,
    type Hex,
} from 'viem';
import { entryPoint08Abi, entryPoint08Address } from 'viem/account-abstraction';
import { baseSepolia } from 'viem/chains';
import {
    Account,
    OwnerNotListedError,
    OwnerNotRemovedError,
    OwnerRemovalUnconfirmedError,
    SignerNotOwnerError,
} from './Account.js';
import { abi as justanAccountAbi } from './toJustanAccount.js';
import { deriveAccountRecordV2 } from './accountRecord.js';
import { createMemoryStorage } from '../storage-manager/index.js';
import { PERMISSIONS_MANAGER_ADDRESS, RECOVERY_MANAGER_ADDRESS } from '../constants.js';
import type { NativePasskeyGetFn } from '../passkey-manager/index.js';

// The REST calls a send makes on the side (analytics, the receipt notice) go nowhere.
vi.mock('../api/index.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../api/index.js')>()),
    restCall: vi.fn().mockResolvedValue(undefined),
}));

const CHAIN_ID = baseSepolia.id;
const RP_ID = 'keys.jaw.id';
const CREDENTIAL_ID = 'signing-passkey';

/** A P-256 passkey: the public key the account holds, and an authenticator that signs as a device does. */
function passkey() {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const { x, y } = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    const key = `0x${Buffer.from(x, 'base64url').toString('hex')}${Buffer.from(y, 'base64url').toString('hex')}` as Hex;
    const jwk = privateKey.export({ format: 'jwk' });
    const sha256 = (data: Buffer) => createHash('sha256').update(data).digest();
    const get: NativePasskeyGetFn = async (options) => {
        const authenticatorData = Buffer.concat([sha256(Buffer.from(options.rpId)), Buffer.from([0x1d, 0, 0, 0, 1])]);
        const clientDataJSON = Buffer.from(
            JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin: `https://${options.rpId}` })
        );
        const signature = signDer('sha256', Buffer.concat([authenticatorData, sha256(clientDataJSON)]), {
            key: createPrivateKey({ key: jwk, format: 'jwk' }),
            dsaEncoding: 'der',
        });
        return {
            id: CREDENTIAL_ID,
            rawId: CREDENTIAL_ID,
            type: 'public-key',
            response: {
                authenticatorData: authenticatorData.toString('base64url'),
                clientDataJSON: clientDataJSON.toString('base64url'),
                signature: signature.toString('base64url'),
                userHandle: '',
            },
        } as Awaited<ReturnType<NativePasskeyGetFn>>;
    };
    return { key, get };
}

const SIGNER = passkey();
/** The account the signing passkey created, recipe v2 */
const RECORD = deriveAccountRecordV2(SIGNER.key);
const ACCOUNT = getAddress(RECORD.address);
/** Another passkey of the account: the one a recovery replaced */
const OTHER = `0x${'4f'.repeat(64)}` as Hex;
const TO = '0x2222222222222222222222222222222222222222' as const;
const TX_HASH = `0x${'7a'.repeat(32)}` as Hex;
const USER_OP_HASH = `0x${'5e'.repeat(32)}` as Hex;
/** The block the operation's transaction lands in */
const RECEIPT_BLOCK = 1_000n;
/** What Alto 0.0.21 estimates as the call gas of removing a passkey owner */
const ESTIMATED_CALL_GAS = 45_619n;
/** What removing a passkey owner takes before its refunds come back, as measured on a fork of Base Sepolia */
const REMOVAL_CALL_GAS_NEEDED = 58_000n;

type RpcError = { code: number; message: string };

/** What the network holds and answers, and what reached it. */
let network: {
    /** `ownerAtIndex` per slot, '0x' for a removed one */
    slots: Hex[];
    /** The owner bytes `isOwnerBytes` answers true for, lowercase */
    owners: Set<string>;
    /** `isOwnerBytes` fails with this when set */
    ownerReadError?: RpcError;
    /** How the node answers `isOwnerBytes` at a block, when set: with this error, or as the account holds it (undefined) */
    ownerReadAt?: (block: string) => RpcError | undefined;
    /** The node never answers `isOwnerBytes`: the request ends only when its caller aborts it */
    ownerReadHangs?: boolean;
    /** The node's latest block (`eth_blockNumber`) */
    latestBlock: bigint;
    /** The bundler refuses the send with this when set */
    sendError?: RpcError;
    /** Whether the operation succeeded inside its transaction, and what landing it does */
    receipt: { success: boolean; lands?: () => void };
    sentOps: Array<Record<string, Hex>>;
    ownerReads: Array<{ ownerBytes: Hex; block: string }>;
};

/** An `eth_call` as the account, the EntryPoint and Multicall3 answer it. */
function answerCall(to: Address, data: Hex, block: string): Hex {
    if (getAddress(to) === getAddress(baseSepolia.contracts.multicall3.address)) {
        const { args } = decodeFunctionData({ abi: multicall3Abi, data });
        const calls = (args?.[0] ?? []) as ReadonlyArray<{ target: Address; callData: Hex }>;
        return encodeFunctionResult({
            abi: multicall3Abi,
            functionName: 'aggregate3',
            result: calls.map((call) => ({ success: true, returnData: answerCall(call.target, call.callData, block) })),
        });
    }
    if (getAddress(to) === getAddress(entryPoint08Address)) {
        const { functionName } = decodeFunctionData({ abi: entryPoint08Abi, data });
        if (functionName !== 'getNonce') throw new Error(`unexpected EntryPoint call ${functionName}`);
        return encodeFunctionResult({ abi: entryPoint08Abi, functionName: 'getNonce', result: 0n });
    }
    if (getAddress(to) !== ACCOUNT) throw new Error(`unexpected call to ${to}`);
    const { functionName, args } = decodeFunctionData({ abi: justanAccountAbi, data });
    switch (functionName) {
        case 'nextOwnerIndex':
            return encodeFunctionResult({
                abi: justanAccountAbi,
                functionName,
                result: BigInt(network.slots.length),
            });
        case 'ownerAtIndex':
            return encodeFunctionResult({
                abi: justanAccountAbi,
                functionName,
                result: network.slots[Number(args[0])] ?? '0x',
            });
        case 'isOwnerBytes': {
            const ownerBytes = args[0] as Hex;
            network.ownerReads.push({ ownerBytes, block });
            if (network.ownerReadError) throw network.ownerReadError;
            const failure = network.ownerReadAt?.(block);
            if (failure) throw failure;
            return encodeFunctionResult({
                abi: justanAccountAbi,
                functionName,
                result: network.owners.has(ownerBytes.toLowerCase()),
            });
        }
        default:
            throw new Error(`unexpected account call ${functionName}`);
    }
}

function answer(method: string, params: unknown[]): unknown {
    switch (method) {
        case 'eth_chainId':
            return numberToHex(CHAIN_ID);
        case 'eth_blockNumber':
            return numberToHex(network.latestBlock);
        case 'eth_getCode':
            return getAddress(params[0] as Address) === ACCOUNT ? '0x6080604052' : '0x';
        case 'eth_call': {
            const [{ to, data }, block] = params as [{ to: Address; data: Hex }, string | undefined];
            return answerCall(to, data, block ?? 'latest');
        }
        case 'eth_getBlockByNumber':
            return {
                number: '0x3e7',
                hash: `0x${'11'.repeat(32)}`,
                timestamp: '0x1',
                baseFeePerGas: '0x3b9aca00',
                transactions: [],
            };
        case 'eth_maxPriorityFeePerGas':
            return '0x3b9aca00';
        case 'eth_estimateUserOperationGas':
            return {
                preVerificationGas: '0xc350',
                verificationGasLimit: '0x30d40',
                callGasLimit: numberToHex(ESTIMATED_CALL_GAS),
            };
        case 'eth_sendUserOperation':
            network.sentOps.push(params[0] as Record<string, Hex>);
            if (network.sendError) throw network.sendError;
            return USER_OP_HASH;
        case 'eth_getUserOperationReceipt':
            network.receipt.lands?.();
            return {
                userOpHash: USER_OP_HASH,
                entryPoint: entryPoint08Address,
                sender: ACCOUNT,
                nonce: '0x0',
                paymaster: '0x0000000000000000000000000000000000000000',
                actualGasCost: '0x1',
                actualGasUsed: '0x1',
                success: network.receipt.success,
                reason: '0x',
                logs: [],
                receipt: {
                    transactionHash: TX_HASH,
                    transactionIndex: '0x0',
                    blockHash: `0x${'22'.repeat(32)}`,
                    blockNumber: numberToHex(RECEIPT_BLOCK),
                    from: '0x3333333333333333333333333333333333333333',
                    to: entryPoint08Address,
                    cumulativeGasUsed: '0x1',
                    gasUsed: '0x1',
                    effectiveGasPrice: '0x1',
                    contractAddress: null,
                    logs: [],
                    logsBloom: `0x${'00'.repeat(256)}`,
                    status: '0x1',
                    type: '0x2',
                },
            };
        default:
            throw { code: -32601, message: `${method} is not part of this test` };
    }
}

type RpcBody = { id: number; method: string; params?: unknown[] };

/** Whether the node never answers this request: an owner read while `ownerReadHangs` is set. */
function hangsOn(body: RpcBody | RpcBody[]): boolean {
    return (Array.isArray(body) ? body : [body]).some(({ method, params }) => {
        if (method !== 'eth_call' || !network.ownerReadHangs) return false;
        const [{ to, data }] = params as [{ to: Address; data: Hex }];
        return (
            getAddress(to) === ACCOUNT &&
            decodeFunctionData({ abi: justanAccountAbi, data }).functionName === 'isOwnerBytes'
        );
    });
}

beforeEach(() => {
    network = {
        // The signing passkey, the two managers, and the passkey a recovery replaced
        slots: [SIGNER.key, pad(PERMISSIONS_MANAGER_ADDRESS), pad(RECOVERY_MANAGER_ADDRESS), OTHER],
        owners: new Set([SIGNER.key.toLowerCase(), OTHER.toLowerCase()]),
        receipt: { success: true },
        latestBlock: RECEIPT_BLOCK,
        sentOps: [],
        ownerReads: [],
    };
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
        const reply = ({ id, method, params }: RpcBody) => {
            try {
                return { jsonrpc: '2.0', id, result: answer(method, params ?? []) };
            } catch (error) {
                const { code, message } = error as RpcError;
                return { jsonrpc: '2.0', id, error: { code: code ?? -32603, message: message ?? String(error) } };
            }
        };
        const body = JSON.parse(init.body as string) as RpcBody | RpcBody[];
        const replies = Array.isArray(body) ? body.map(reply) : reply(body);
        if (hangsOn(body)) {
            // A node that never answers: the request ends only when its caller aborts it.
            await new Promise((_, reject) =>
                init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
            );
        }
        return new Response(JSON.stringify(replies), {
            headers: { 'content-type': 'application/json' },
        });
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
});

/** The signing passkey's account, opened from this device's entry as a sign-in opens it. */
async function signedIn(): Promise<Account> {
    const storage = createMemoryStorage();
    storage.setItem('accounts', [
        {
            username: 'alice',
            credentialId: CREDENTIAL_ID,
            publicKey: SIGNER.key,
            address: ACCOUNT,
            account: RECORD,
            creationDate: '2026-10-29T00:00:00.000Z',
            isImported: false,
        },
    ]);
    return await Account.restore(
        { chainId: CHAIN_ID, apiKey: 'api-key', storage, rpId: RP_ID, nativeGetFn: SIGNER.get },
        CREDENTIAL_ID,
        SIGNER.key
    );
}

describe('removing an owner, as the bundler and the network see it', () => {
    beforeEach(() => {
        // Landing the removal clears the owner.
        network.receipt.lands = () => network.owners.delete(OTHER.toLowerCase());
    });

    it('asks the bundler for enough call gas for the storage the removal clears, above the bundler’s own estimate', async () => {
        await (await signedIn()).removeOwner(OTHER);

        expect(network.sentOps).toHaveLength(1);
        expect(BigInt(network.sentOps[0].callGasLimit)).toBeGreaterThanOrEqual(REMOVAL_CALL_GAS_NEEDED);
    });

    it('sends any other transaction with the call gas the bundler estimates', async () => {
        await (await signedIn()).sendTransaction([{ to: TO, value: 1n }]);

        expect(BigInt(network.sentOps[0].callGasLimit)).toBe(ESTIMATED_CALL_GAS);
    });

    it('resolves with the transaction once the network no longer lists the owner at the block the removal landed in', async () => {
        await expect((await signedIn()).removeOwner(OTHER)).resolves.toBe(TX_HASH);

        expect(network.ownerReads).toEqual([{ ownerBytes: OTHER, block: numberToHex(RECEIPT_BLOCK) }]);
    });

    it('fails with OwnerNotRemovedError when the operation failed inside the transaction it landed in', async () => {
        network.receipt = { success: false };

        const error = await (await signedIn()).removeOwner(OTHER).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(OwnerNotRemovedError);
        expect(error).toMatchObject({ ownerBytes: OTHER, chainId: CHAIN_ID, transactionHash: TX_HASH });
    });

    it('fails with OwnerNotRemovedError when the network still lists the owner after the operation succeeded', async () => {
        network.receipt = { success: true };

        await expect((await signedIn()).removeOwner(OTHER)).rejects.toBeInstanceOf(OwnerNotRemovedError);
    });

    /** A node one block behind: it does not have the block the removal landed in yet. */
    const HEADER_NOT_FOUND = { code: -32000, message: 'header not found' };

    it('reads the block the removal landed in again while the node does not have it, and resolves once a read finds the owner gone', async () => {
        let behind = 2;
        network.ownerReadAt = () => (behind-- > 0 ? HEADER_NOT_FOUND : undefined);

        await expect((await signedIn()).removeOwner(OTHER)).resolves.toBe(TX_HASH);

        expect(network.ownerReads.map(({ block }) => block)).toEqual(Array(3).fill(numberToHex(RECEIPT_BLOCK)));
    });

    it('reads the latest block once the node has reached the one the removal landed in, when no read at that block answers', async () => {
        network.latestBlock = RECEIPT_BLOCK + 3n;
        network.ownerReadAt = (block) => (block === numberToHex(RECEIPT_BLOCK) ? HEADER_NOT_FOUND : undefined);

        await expect((await signedIn()).removeOwner(OTHER)).resolves.toBe(TX_HASH);

        expect(network.ownerReads.at(-1)).toEqual({ ownerBytes: OTHER, block: numberToHex(RECEIPT_BLOCK + 3n) });
    });

    it('fails with OwnerNotRemovedError when the latest block, at or after the one the removal landed in, still lists the owner', async () => {
        network.receipt = { success: true };
        network.latestBlock = RECEIPT_BLOCK + 1n;
        network.ownerReadAt = (block) => (block === numberToHex(RECEIPT_BLOCK) ? HEADER_NOT_FOUND : undefined);

        await expect((await signedIn()).removeOwner(OTHER)).rejects.toBeInstanceOf(OwnerNotRemovedError);
    });

    it('says the removal was sent and could not be confirmed, never that it failed, when no read afterwards answers', async () => {
        network.ownerReadAt = () => HEADER_NOT_FOUND;

        const error = await (await signedIn()).removeOwner(OTHER).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(OwnerRemovalUnconfirmedError);
        expect(error).not.toBeInstanceOf(OwnerNotRemovedError);
        expect(error).toMatchObject({
            code: -32603,
            ownerBytes: OTHER,
            chainId: CHAIN_ID,
            transactionHash: TX_HASH,
            data: {
                name: 'OwnerRemovalUnconfirmedError',
                ownerBytes: OTHER,
                chainId: CHAIN_ID,
                transactionHash: TX_HASH,
            },
        });
        // One removal went out; nothing was sent again.
        expect(network.sentOps).toHaveLength(1);
    });

    it('says the removal could not be confirmed, without reading a block before the removal, when the node is still behind it', async () => {
        network.latestBlock = RECEIPT_BLOCK - 1n;
        network.ownerReadAt = () => HEADER_NOT_FOUND;

        await expect((await signedIn()).removeOwner(OTHER)).rejects.toBeInstanceOf(OwnerRemovalUnconfirmedError);
        expect(network.ownerReads.every(({ block }) => block === numberToHex(RECEIPT_BLOCK))).toBe(true);
    });

    it('answers that the owner is not listed, and sends nothing, for an owner the account no longer has', async () => {
        network.slots = [SIGNER.key, pad(PERMISSIONS_MANAGER_ADDRESS), pad(RECOVERY_MANAGER_ADDRESS), '0x'];
        network.owners.delete(OTHER.toLowerCase());

        const error = await (await signedIn()).removeOwner(OTHER).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(OwnerNotListedError);
        expect(error).toMatchObject({
            code: -32602,
            ownerBytes: OTHER,
            chainId: CHAIN_ID,
            data: { name: 'OwnerNotListedError', ownerBytes: OTHER, chainId: CHAIN_ID },
        });
        expect(network.sentOps).toEqual([]);
    });

    it('answers that the owner is not listed when the same removal is asked again after it succeeded', async () => {
        network.receipt.lands = () => {
            network.owners.delete(OTHER.toLowerCase());
            network.slots[3] = '0x';
        };
        const account = await signedIn();
        await expect(account.removeOwner(OTHER)).resolves.toBe(TX_HASH);

        await expect(account.removeOwner(OTHER)).rejects.toBeInstanceOf(OwnerNotListedError);
        expect(network.sentOps).toHaveLength(1);
    });
});

describe('a send signed by a passkey that no longer owns the account', () => {
    /** Alto's answer to an operation whose account signature does not validate */
    const SIGNATURE_REFUSED = {
        code: -32507,
        message: 'UserOperation reverted during simulation with reason: AA24 signature error',
    };

    beforeEach(() => {
        // Another owner removed the signing passkey: its slot is empty and the account no longer lists it.
        network.slots = ['0x', pad(PERMISSIONS_MANAGER_ADDRESS), pad(RECOVERY_MANAGER_ADDRESS), OTHER];
        network.owners = new Set([OTHER.toLowerCase()]);
        network.sendError = SIGNATURE_REFUSED;
    });

    it.each([
        ['sendTransaction', (account: Account) => account.sendTransaction([{ to: TO, value: 1n }])],
        ['sendCalls', (account: Account) => account.sendCalls([{ to: TO, value: 1n }])],
    ])(
        'says, from %s, that this passkey no longer controls the account on the network, when the bundler refuses its signature and the network no longer lists it',
        async (_, send) => {
            const error = await send(await signedIn()).catch((e: unknown) => e);

            expect(error).toBeInstanceOf(SignerNotOwnerError);
            expect((error as Error).message).toBe('This passkey no longer controls this account on Base Sepolia');
            expect(error).toMatchObject({
                code: -32003,
                account: ACCOUNT,
                chainId: CHAIN_ID,
                data: { name: 'SignerNotOwnerError', account: ACCOUNT, chainId: CHAIN_ID },
            });
            expect((error as Error).cause).toMatchObject({ name: 'UserOperationExecutionError' });
            expect(network.ownerReads).toEqual([{ ownerBytes: SIGNER.key, block: 'latest' }]);
        }
    );

    it('rethrows the bundler’s refusal unchanged when whether the passkey is an owner cannot be read', async () => {
        network.ownerReadError = { code: -32000, message: 'header not found' };

        const error = await (await signedIn()).sendTransaction([{ to: TO, value: 1n }]).catch((e: unknown) => e);

        expect(error).not.toBeInstanceOf(SignerNotOwnerError);
        expect(error).toMatchObject({ name: 'UserOperationExecutionError' });
        expect((error as Error).message).toContain('Signature provided for the User Operation is invalid');
    });

    it('rethrows the bundler’s refusal unchanged when the network still lists the passkey as an owner', async () => {
        network.owners.add(SIGNER.key.toLowerCase());

        const error = await (await signedIn()).sendTransaction([{ to: TO, value: 1n }]).catch((e: unknown) => e);

        expect(error).not.toBeInstanceOf(SignerNotOwnerError);
        expect(error).toMatchObject({ name: 'UserOperationExecutionError' });
    });

    it.each([
        ['for the paymaster’s signature (AA34) under the signature check code', -32507, 'AA34'],
        ['for the paymaster’s signature (AA34) under another code', -32500, 'AA34'],
    ])('leaves a refusal %s as it was, without reading the owners', async (_, code, reason) => {
        network.sendError = {
            code,
            message: `UserOperation reverted during simulation with reason: ${reason} signature error`,
        };

        const error = await (await signedIn()).sendTransaction([{ to: TO, value: 1n }]).catch((e: unknown) => e);

        expect(error).not.toBeInstanceOf(SignerNotOwnerError);
        expect((error as Error).cause).toMatchObject({ name: 'UserOperationPaymasterSignatureError' });
        expect(network.ownerReads).toEqual([]);
    });

    it('leaves the signature check code as it was, without reading the owners, when it does not name the account’s signature', async () => {
        network.sendError = { code: -32507, message: 'Invalid UserOperation signature or paymaster signature' };

        const error = await (await signedIn()).sendTransaction([{ to: TO, value: 1n }]).catch((e: unknown) => e);

        expect(error).not.toBeInstanceOf(SignerNotOwnerError);
        expect((error as Error).cause).toMatchObject({ name: 'SignatureCheckFailedError' });
        expect(network.ownerReads).toEqual([]);
    });

    it('takes the account’s signature refusal (AA24) under another code as one', async () => {
        network.sendError = {
            code: -32500,
            message: 'UserOperation reverted during simulation with reason: AA24 signature error',
        };

        await expect((await signedIn()).sendTransaction([{ to: TO, value: 1n }])).rejects.toBeInstanceOf(
            SignerNotOwnerError
        );
    });

    it('reads the owners once, with no retries, and rethrows the bundler’s refusal unchanged when that read fails', async () => {
        network.ownerReadError = { code: -32603, message: 'internal error' };

        const error = await (await signedIn()).sendTransaction([{ to: TO, value: 1n }]).catch((e: unknown) => e);

        expect(error).toMatchObject({ name: 'UserOperationExecutionError' });
        expect(network.ownerReads).toHaveLength(1);
    });

    it('rethrows the bundler’s refusal unchanged once the owner read has not answered for five seconds', async () => {
        network.ownerReadHangs = true;
        const started = Date.now();

        const error = await (await signedIn()).sendTransaction([{ to: TO, value: 1n }]).catch((e: unknown) => e);
        const waited = Date.now() - started;

        expect(error).not.toBeInstanceOf(SignerNotOwnerError);
        expect(error).toMatchObject({ name: 'UserOperationExecutionError' });
        expect((error as Error).message).toContain('Signature provided for the User Operation is invalid');
        expect(network.ownerReads).toHaveLength(1);
        expect(waited).toBeGreaterThanOrEqual(4_900);
        expect(waited).toBeLessThan(8_000);
    }, 15_000);

    it('leaves a refusal for anything but the signature as it was, without reading the owners', async () => {
        network.sendError = { code: -32500, message: "AA21 didn't pay prefund" };

        const error = await (await signedIn()).sendTransaction([{ to: TO, value: 1n }]).catch((e: unknown) => e);

        expect(error).not.toBeInstanceOf(SignerNotOwnerError);
        expect((error as Error).message).toContain('AA21');
        expect(network.ownerReads).toEqual([]);
    });
});
