/**
 * The recovery ceremony through the provider, driven by the real signers and
 * the real store. Only the transport, the network and the UI handler are
 * faked, so a request takes the path a dapp would trigger: which screens open,
 * in which order, and what they are given.
 *
 * Every recovery method is driven in both modes, with and without a session:
 * the reads (wallet_getRecovery, wallet_getRecoveryStatus) answer with no
 * screen and no message to keys; the others reach a screen, or keys, with the
 * params validation produced. A malformed recovery request, with or without a
 * session, is refused with -32602 before any screen opens or anything is sent.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { JAWProvider } from './JAWProvider.js';
import { Mode, type JawProviderPreference } from './interface.js';
import { store } from '../store/index.js';
import { clearSignerType, loadSignerType, storeSignerType } from '../signer/index.js';
import { restCall } from '../api/index.js';
import { Communicator } from '../communicator/index.js';
import { describeRecoveryError } from '../rpc/recoveryErrors.js';
import { RecoveryBackendError } from '../errors/recoveryBackendError.js';
import {
    decryptContent,
    deriveSharedSecret,
    encryptContent,
    exportKeyToHexString,
    generateKeyPair,
    importKeyFromHexString,
} from '../utils/index.js';
import { KeyManager } from '../key-manager/index.js';
import type { RPCRequest, RPCRequestMessage, RPCResponse, RPCResponseMessage } from '../messages/index.js';
import type { UIHandler, UIRequest } from '../ui/interface.js';

vi.mock('../communicator/index.js');
vi.mock('../api/index.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../api/index.js')>()),
    restCall: vi.fn(),
}));

const GUARDIAN = '0x1234567890123456789012345678901234567890';
const REQUEST_ID = `0x${'ab'.repeat(32)}`;
const API_KEY = 'test-api-key';
const CEREMONY = { requestId: REQUEST_ID, collected: 1, threshold: 2, chains: [] };

let uiHandler: UIHandler & { request: ReturnType<typeof vi.fn> };

function answer(request: UIRequest) {
    if (request.type === 'wallet_connect') {
        return { id: request.id, approved: true, data: { accounts: [{ address: GUARDIAN }] } };
    }
    return { id: request.id, approved: true, data: { answered: request.type } };
}

function newProvider(preference: JawProviderPreference = {}): JAWProvider {
    const full = { mode: Mode.AppSpecific, uiHandler, ...preference };
    // What JAW.create stores: the signers read the preference and key from here.
    store.config.set({ apiKey: API_KEY, preference: full });
    return new JAWProvider({
        metadata: { appName: 'Recovery', appLogoUrl: null, defaultChainId: 1 },
        preference: full,
        apiKey: API_KEY,
    });
}

function newCrossPlatformProvider(): JAWProvider {
    const preference = { mode: Mode.CrossPlatform };
    store.config.set({ apiKey: API_KEY, preference });
    return new JAWProvider({
        metadata: { appName: 'Recovery', appLogoUrl: null, defaultChainId: 1 },
        preference,
        apiKey: API_KEY,
    });
}

/** The screens the UI handler was asked for, in order. */
function screens(): UIRequest[] {
    return uiHandler.request.mock.calls.map(([request]) => request as UIRequest);
}

beforeEach(() => {
    vi.clearAllMocks();
    store.account.clear();
    clearSignerType();
    uiHandler = { request: vi.fn(async (request: UIRequest) => answer(request)), cleanup: vi.fn() } as never;
    vi.mocked(restCall).mockResolvedValue(CEREMONY as never);
});

describe('the recovery ceremony in AppSpecific mode', () => {
    // The user recovering has no account on this device. The silent connect
    // would show them onboarding for an account they cannot sign in to.
    it('starts a recovery with no session, signing no one in first', async () => {
        const provider = newProvider({ recoveryApproveUrl: 'https://wallet.example/recover' });

        await expect(provider.request({ method: 'wallet_startRecovery', params: [{}] })).resolves.toEqual({
            answered: 'wallet_startRecovery',
        });

        expect(screens().map((screen) => screen.type)).toEqual(['wallet_startRecovery']);
        expect(screens()[0]).toMatchObject({
            data: { account: undefined, chainId: 1, approveUrl: 'https://wallet.example/recover' },
        });
        await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([]);
    });

    // A guardian's passkey belongs to this app's domain and cannot sign on keys.jaw.id.
    it('refuses a recovery start with -32602 before any screen when the app names no guardian page', async () => {
        const provider = newProvider();

        await expect(provider.request({ method: 'wallet_startRecovery', params: [{}] })).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('recoveryApproveUrl'),
        });

        expect(screens()).toEqual([]);
    });

    it("gives the start screen the account the app names and the app's guardian page", async () => {
        const provider = newProvider({ recoveryApproveUrl: 'https://wallet.example/recover' });

        await provider.request({ method: 'wallet_startRecovery', params: [{ account: GUARDIAN }] });

        expect(screens()).toEqual([
            expect.objectContaining({
                type: 'wallet_startRecovery',
                data: { account: GUARDIAN, chainId: 1, approveUrl: 'https://wallet.example/recover' },
            }),
        ]);
    });

    // Sign in, then approve: the guardian approves as an account.
    it('signs a guardian in before the approval screen', async () => {
        const provider = newProvider();

        await expect(
            provider.request({ method: 'wallet_approveRecovery', params: [{ requestId: REQUEST_ID }] })
        ).resolves.toEqual({ answered: 'wallet_approveRecovery' });

        expect(screens()).toEqual([
            expect.objectContaining({ type: 'wallet_connect', data: expect.objectContaining({ silent: true }) }),
            expect.objectContaining({
                type: 'wallet_approveRecovery',
                data: { address: GUARDIAN, chainId: 1, requestId: REQUEST_ID },
            }),
        ]);
    });

    it('approves as the connected guardian with no second sign-in', async () => {
        const provider = newProvider();
        await provider.request({ method: 'eth_requestAccounts' });
        uiHandler.request.mockClear();

        await provider.request({ method: 'wallet_approveRecovery', params: [{ requestId: REQUEST_ID }] });

        expect(screens().map((screen) => screen.type)).toEqual(['wallet_approveRecovery']);
    });

    describe('wallet_getRecoveryStatus', () => {
        function readsTheCeremony() {
            expect(vi.mocked(restCall).mock.calls).toEqual([
                ['GET_CEREMONY', 'GET', {}, { 'x-api-key': API_KEY }, { requestId: REQUEST_ID }],
            ]);
            expect(uiHandler.request).not.toHaveBeenCalled();
        }

        it('reads the ceremony by its request id with no session', async () => {
            const provider = newProvider();

            await expect(
                provider.request({ method: 'wallet_getRecoveryStatus', params: [{ requestId: REQUEST_ID }] })
            ).resolves.toEqual(CEREMONY);

            readsTheCeremony();
        });

        it('reads the ceremony by its request id with a session', async () => {
            const provider = newProvider();
            await provider.request({ method: 'eth_requestAccounts' });
            await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([GUARDIAN]);
            uiHandler.request.mockClear();

            await expect(
                provider.request({ method: 'wallet_getRecoveryStatus', params: [{ requestId: REQUEST_ID }] })
            ).resolves.toEqual(CEREMONY);

            readsTheCeremony();
        });

        it('refuses a malformed request id before anything is read', async () => {
            const provider = newProvider();

            await expect(
                provider.request({ method: 'wallet_getRecoveryStatus', params: [{ requestId: '0xab' }] })
            ).rejects.toMatchObject({ code: -32602 });

            expect(restCall).not.toHaveBeenCalled();
        });

        it('rejects a request the backend does not hold with a numeric code and what a screen needs as data', async () => {
            // What restCall throws for the backend's envelope: its code as the message, the status on it.
            vi.mocked(restCall).mockRejectedValue(Object.assign(new Error('ceremony_not_found'), { status: 404 }));
            const provider = newProvider();

            const error = await provider
                .request({ method: 'wallet_getRecoveryStatus', params: [{ requestId: REQUEST_ID }] })
                .catch((e: unknown) => e);

            expect(error).toMatchObject({
                code: -32001,
                data: { code: 'ceremony_not_found', status: 404, detail: null, retry: { kind: 'no' }, stored: false },
            });
            expect(describeRecoveryError(error)).toMatchObject({ kind: 'request-not-found' });
        });
    });
});

describe('the recovery start in CrossPlatform mode', () => {
    const CREATED = { requestId: REQUEST_ID, account: GUARDIAN };

    /** keys, answering a start handshake with a key pair of its own; every message it is sent, in order. */
    function keysAnswersStarts(): RPCRequestMessage[] {
        const sent: RPCRequestMessage[] = [];
        vi.mocked(Communicator.prototype.postRequestAndWaitForResponse).mockImplementation(async (message) => {
            const request = message as RPCRequestMessage;
            sent.push(request);
            const keys = await generateKeyPair();
            const secret = await deriveSharedSecret(
                keys.privateKey,
                await importKeyFromHexString('public', request.sender)
            );
            return {
                id: crypto.randomUUID(),
                requestId: request.id,
                correlationId: request.correlationId,
                sender: await exportKeyToHexString('public', keys.publicKey),
                content: { encrypted: await encryptContent({ result: { value: CREATED } }, secret) },
                timestamp: new Date(),
            } as RPCResponseMessage as never;
        });
        return sent;
    }

    // An app that never connected has no session keys with keys to encrypt with,
    // and the person recovering has nothing to sign in to: the start is a
    // handshake of its own, which the transport routes by its method.
    it('starts a recovery with no session as one handshake naming the method, and leaves no session behind', async () => {
        const sent = keysAnswersStarts();
        const provider = newCrossPlatformProvider();

        await expect(provider.request({ method: 'wallet_startRecovery', params: [{}] })).resolves.toEqual(CREATED);

        expect(sent.map((message) => message.content)).toEqual([
            {
                handshake: {
                    method: 'wallet_startRecovery',
                    params: [{ approveUrl: 'https://keys.jaw.id/recover/approve' }],
                },
                chain: { id: 1 },
            },
        ]);
        expect(Communicator.prototype.waitForPopupLoaded).toHaveBeenCalledWith('wallet_startRecovery');
        await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([]);
    });

    // This tab has no session, while another tab of the same app connected after it loaded: the
    // stored account, signer type and session keys are that tab's, shared through storage.
    it('leaves the session another tab of the same app stored when a start with no session ends', async () => {
        keysAnswersStarts();
        const provider = newCrossPlatformProvider();
        const otherTab = new KeyManager();
        const otherTabKey = await exportKeyToHexString('public', await otherTab.getOwnPublicKey());
        store.account.set({ accounts: [GUARDIAN], chain: { id: 1 } });
        storeSignerType('crossPlatform');

        await expect(provider.request({ method: 'wallet_startRecovery', params: [{}] })).resolves.toEqual(CREATED);

        expect(store.account.get().accounts).toEqual([GUARDIAN]);
        expect(loadSignerType()).toBe('crossPlatform');
        expect(await exportKeyToHexString('public', await new KeyManager().getOwnPublicKey())).toBe(otherTabKey);
    });
});

describe('the recovery start and the session another tab stored, in AppSpecific mode', () => {
    it('leaves the stored session as it is and cleans up only the screens of the start', async () => {
        const provider = newProvider({ recoveryApproveUrl: 'https://wallet.example/recover' });
        store.account.set({ accounts: [GUARDIAN], chain: { id: 1 } });
        storeSignerType('appSpecific');

        await provider.request({ method: 'wallet_startRecovery', params: [{}] });

        expect(store.account.get().accounts).toEqual([GUARDIAN]);
        expect(loadSignerType()).toBe('appSpecific');
        expect(uiHandler.cleanup).toHaveBeenCalledTimes(1);
    });

    it('still clears what a session-less approval stored when it ends', async () => {
        const provider = newProvider();

        await provider.request({ method: 'wallet_approveRecovery', params: [{ requestId: REQUEST_ID }] });

        expect(store.account.get().accounts ?? []).toEqual([]);
        expect(uiHandler.cleanup).toHaveBeenCalledTimes(1);
    });
});

describe('disconnect and the UI handler', () => {
    it("removes every screen through the UI handler's disconnect, and not its cleanup, when it has one", async () => {
        const disconnect = vi.fn(async () => undefined);
        uiHandler = { ...uiHandler, disconnect } as never;
        const provider = newProvider();
        await provider.request({ method: 'eth_requestAccounts' });

        await provider.disconnect();

        expect(disconnect).toHaveBeenCalledTimes(1);
        expect(uiHandler.cleanup).not.toHaveBeenCalled();
        expect(store.account.get().accounts ?? []).toEqual([]);
    });

    it('calls cleanup on disconnect for a UI handler that has no disconnect', async () => {
        const provider = newProvider();
        await provider.request({ method: 'eth_requestAccounts' });

        await provider.disconnect();

        expect(uiHandler.cleanup).toHaveBeenCalledTimes(1);
        expect(store.account.get().accounts ?? []).toEqual([]);
    });
});

const OWNER_KEY = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
/** OWNER_KEY in the 32 bytes the signature provider compares. */
const OWNER_KEY_PADDED = `0x${'00'.repeat(12)}abcdefabcdefabcdefabcdefabcdefabcdefabcd`;
const SETUP = { recoveries: [{ commitment: OWNER_KEY, delay: 172_800 }], threshold: 1 };
const SETUP_VALIDATED = { recoveries: [{ commitment: OWNER_KEY_PADDED, delay: 172_800 }], threshold: 1 };

/** Setup proposals no manager could hold, each refused with -32602. */
const MALFORMED_SETUPS: Array<[name: string, params: unknown]> = [
    ['no params', undefined],
    ['an empty list of methods', [{ recoveries: [], threshold: 1 }]],
    ['a threshold above the number of methods', [{ ...SETUP, threshold: 2 }]],
    ['a threshold of zero', [{ ...SETUP, threshold: 0 }]],
    [
        'a commitment that is not 20, 32 or 64 bytes',
        [{ recoveries: [{ commitment: '0xabc', delay: 1 }], threshold: 1 }],
    ],
    ['a negative delay', [{ recoveries: [{ commitment: OWNER_KEY, delay: -1 }], threshold: 1 }]],
    [
        'a provider other than the signature provider',
        [{ recoveries: [{ commitment: OWNER_KEY, delay: 1, provider: GUARDIAN }], threshold: 1 }],
    ],
];

/** Request ids refused with -32602: anything but 32 bytes of hex. */
const MALFORMED_REQUEST_IDS: Array<[name: string, params: unknown]> = [
    ['no params', undefined],
    ['no request id', [{}]],
    ['a short request id', [{ requestId: '0xab' }]],
    ['a request id that is not hex', [{ requestId: `0x${'zz'.repeat(32)}` }]],
];

/** One call as keys received it: a handshake in the clear, or an action it decrypted. */
type ReceivedByKeys = { kind: 'handshake' | 'action'; method: string; params?: unknown };

/**
 * keys with one key pair for the whole session: it answers each handshake with
 * its public key, reads each encrypted request with the secret it shares with
 * the sender, and answers with the result `answer(method)` gives, a value or
 * an error. Returns every call it received, in order.
 */
function keysSession(answer: (method: string) => RPCResponse['result']): ReceivedByKeys[] {
    const received: ReceivedByKeys[] = [];
    const keysPair = generateKeyPair();
    vi.mocked(Communicator.prototype.postRequestAndWaitForResponse).mockImplementation(async (message) => {
        const request = message as RPCRequestMessage;
        const keys = await keysPair;
        const secret = await deriveSharedSecret(
            keys.privateKey,
            await importKeyFromHexString('public', request.sender)
        );
        const call =
            'handshake' in request.content
                ? { kind: 'handshake' as const, ...request.content.handshake }
                : {
                      kind: 'action' as const,
                      ...(await decryptContent<RPCRequest>(request.content.encrypted, secret)).action,
                  };
        received.push(call);
        return {
            id: crypto.randomUUID(),
            requestId: request.id,
            correlationId: request.correlationId,
            sender: await exportKeyToHexString('public', keys.publicKey),
            content: { encrypted: await encryptContent({ result: answer(call.method) }, secret) },
            timestamp: new Date(),
        } as RPCResponseMessage as never;
    });
    return received;
}

/** What keys answers a connect and every recovery method. */
function keysAnswer(method: string): RPCResponse['result'] {
    if (method === 'wallet_connect') return { value: { accounts: [{ address: GUARDIAN }] } };
    return { value: { answered: method } };
}

/** A CrossPlatform provider connected as GUARDIAN through keys, with what keys received cleared. */
async function connectedCrossPlatformProvider(received: ReceivedByKeys[]): Promise<JAWProvider> {
    const provider = newCrossPlatformProvider();
    await provider.request({ method: 'wallet_connect', params: [{ capabilities: {} }] });
    await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([GUARDIAN]);
    received.length = 0;
    vi.mocked(Communicator.prototype.waitForPopupLoaded).mockClear();
    return provider;
}

/** An AppSpecific provider signed in as GUARDIAN, with the screens it took cleared. */
async function connectedAppSpecificProvider(): Promise<JAWProvider> {
    const provider = newProvider();
    await provider.request({ method: 'eth_requestAccounts' });
    uiHandler.request.mockClear();
    return provider;
}

describe('wallet_setupRecovery through the provider', () => {
    beforeEach(() => new KeyManager().clear());

    describe('in AppSpecific mode', () => {
        it('signs the owner in, then shows the validated config on the connected chain, and keeps no session', async () => {
            const provider = newProvider();

            await expect(provider.request({ method: 'wallet_setupRecovery', params: [SETUP] })).resolves.toEqual({
                answered: 'wallet_setupRecovery',
            });

            expect(screens()).toEqual([
                expect.objectContaining({ type: 'wallet_connect', data: expect.objectContaining({ silent: true }) }),
                expect.objectContaining({
                    type: 'wallet_setupRecovery',
                    data: { address: GUARDIAN, chainId: 1, ...SETUP_VALIDATED, capabilities: undefined },
                }),
            ]);
            await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([]);
        });

        it('shows only the setup screen to a signed-in owner, with the capabilities the app sent', async () => {
            const provider = await connectedAppSpecificProvider();
            const capabilities = { paymasterService: { url: 'https://paymaster.example' } };

            await provider.request({ method: 'wallet_setupRecovery', params: [{ ...SETUP, capabilities }] });

            expect(screens()).toEqual([
                expect.objectContaining({
                    type: 'wallet_setupRecovery',
                    data: { address: GUARDIAN, chainId: 1, ...SETUP_VALIDATED, capabilities },
                }),
            ]);
        });

        it.each(MALFORMED_SETUPS)('refuses %s with -32602 and opens no screen', async (_name, params) => {
            const provider = await connectedAppSpecificProvider();

            await expect(provider.request({ method: 'wallet_setupRecovery', params } as never)).rejects.toMatchObject({
                code: -32602,
            });

            expect(screens()).toEqual([]);
        });

        it('rejects with 4001 when the owner declines, and keeps no session', async () => {
            uiHandler.request.mockImplementation(async (request: UIRequest) =>
                request.type === 'wallet_setupRecovery' ? { id: request.id, approved: false } : answer(request)
            );
            const provider = newProvider();

            await expect(provider.request({ method: 'wallet_setupRecovery', params: [SETUP] })).rejects.toMatchObject({
                code: 4001,
            });

            await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([]);
        });
    });

    describe('in CrossPlatform mode', () => {
        it('exchanges keys, then sends keys the validated config on the session chain, and keeps no session', async () => {
            const received = keysSession(keysAnswer);
            const provider = newCrossPlatformProvider();

            await expect(provider.request({ method: 'wallet_setupRecovery', params: [SETUP] })).resolves.toEqual({
                answered: 'wallet_setupRecovery',
            });

            expect(received).toEqual([
                { kind: 'handshake', method: 'handshake', params: [] },
                { kind: 'action', method: 'wallet_setupRecovery', params: [SETUP_VALIDATED] },
            ]);
            await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([]);
        });

        it('sends a connected app the config over its session, with no new handshake', async () => {
            const received = keysSession(keysAnswer);
            const provider = await connectedCrossPlatformProvider(received);

            await provider.request({ method: 'wallet_setupRecovery', params: [SETUP] });

            expect(received).toEqual([{ kind: 'action', method: 'wallet_setupRecovery', params: [SETUP_VALIDATED] }]);
            await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([GUARDIAN]);
        });

        it.each(MALFORMED_SETUPS)('refuses %s with -32602 and sends keys nothing', async (_name, params) => {
            const received = keysSession(keysAnswer);
            const provider = await connectedCrossPlatformProvider(received);

            await expect(provider.request({ method: 'wallet_setupRecovery', params } as never)).rejects.toMatchObject({
                code: -32602,
            });

            expect(received).toEqual([]);
            expect(Communicator.prototype.waitForPopupLoaded).not.toHaveBeenCalled();
        });
    });
});

describe('wallet_cancelRecovery through the provider', () => {
    beforeEach(() => new KeyManager().clear());

    describe('in AppSpecific mode', () => {
        it('signs the owner in, then shows the cancel screen for the request id alone', async () => {
            const provider = newProvider();

            await expect(
                provider.request({
                    method: 'wallet_cancelRecovery',
                    params: [{ requestId: REQUEST_ID, note: 'not part of a cancel' }],
                })
            ).resolves.toEqual({ answered: 'wallet_cancelRecovery' });

            expect(screens()).toEqual([
                expect.objectContaining({ type: 'wallet_connect', data: expect.objectContaining({ silent: true }) }),
                expect.objectContaining({
                    type: 'wallet_cancelRecovery',
                    data: { address: GUARDIAN, chainId: 1, requestId: REQUEST_ID, capabilities: undefined },
                }),
            ]);
            await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([]);
        });

        it.each(MALFORMED_REQUEST_IDS)('refuses %s with -32602 and opens no screen', async (_name, params) => {
            const provider = await connectedAppSpecificProvider();

            await expect(provider.request({ method: 'wallet_cancelRecovery', params } as never)).rejects.toMatchObject({
                code: -32602,
            });

            expect(screens()).toEqual([]);
        });
    });

    describe('in CrossPlatform mode', () => {
        it('exchanges keys, then sends keys the request id alone', async () => {
            const received = keysSession(keysAnswer);
            const provider = newCrossPlatformProvider();

            await provider.request({
                method: 'wallet_cancelRecovery',
                params: [{ requestId: REQUEST_ID, note: 'not part of a cancel' }],
            });

            expect(received).toEqual([
                { kind: 'handshake', method: 'handshake', params: [] },
                { kind: 'action', method: 'wallet_cancelRecovery', params: [{ requestId: REQUEST_ID }] },
            ]);
            await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([]);
        });

        it('sends a connected app the cancel over its session, with no new handshake', async () => {
            const received = keysSession(keysAnswer);
            const provider = await connectedCrossPlatformProvider(received);

            await provider.request({ method: 'wallet_cancelRecovery', params: [{ requestId: REQUEST_ID }] });

            expect(received).toEqual([
                { kind: 'action', method: 'wallet_cancelRecovery', params: [{ requestId: REQUEST_ID }] },
            ]);
        });

        it.each(MALFORMED_REQUEST_IDS)('refuses %s with -32602 and sends keys nothing', async (_name, params) => {
            const received = keysSession(keysAnswer);
            const provider = await connectedCrossPlatformProvider(received);

            await expect(provider.request({ method: 'wallet_cancelRecovery', params } as never)).rejects.toMatchObject({
                code: -32602,
            });

            expect(received).toEqual([]);
            expect(Communicator.prototype.waitForPopupLoaded).not.toHaveBeenCalled();
        });
    });
});

describe('wallet_approveRecovery through the provider', () => {
    beforeEach(() => new KeyManager().clear());

    it.each(MALFORMED_REQUEST_IDS)(
        'in AppSpecific mode, refuses %s with -32602 and opens no screen',
        async (_name, params) => {
            const provider = await connectedAppSpecificProvider();

            await expect(provider.request({ method: 'wallet_approveRecovery', params } as never)).rejects.toMatchObject(
                {
                    code: -32602,
                }
            );

            expect(screens()).toEqual([]);
        }
    );

    describe('in CrossPlatform mode', () => {
        it('exchanges keys, then sends keys the request id alone, and keeps no session', async () => {
            const received = keysSession(keysAnswer);
            const provider = newCrossPlatformProvider();

            await expect(
                provider.request({
                    method: 'wallet_approveRecovery',
                    params: [{ requestId: REQUEST_ID, note: 'not part of an approval' }],
                })
            ).resolves.toEqual({ answered: 'wallet_approveRecovery' });

            expect(received).toEqual([
                { kind: 'handshake', method: 'handshake', params: [] },
                { kind: 'action', method: 'wallet_approveRecovery', params: [{ requestId: REQUEST_ID }] },
            ]);
            await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([]);
        });

        it('sends a connected guardian the approval over its session, with no new handshake', async () => {
            const received = keysSession(keysAnswer);
            const provider = await connectedCrossPlatformProvider(received);

            await provider.request({ method: 'wallet_approveRecovery', params: [{ requestId: REQUEST_ID }] });

            expect(received).toEqual([
                { kind: 'action', method: 'wallet_approveRecovery', params: [{ requestId: REQUEST_ID }] },
            ]);
        });

        it.each(MALFORMED_REQUEST_IDS)('refuses %s with -32602 and sends keys nothing', async (_name, params) => {
            const received = keysSession(keysAnswer);
            const provider = await connectedCrossPlatformProvider(received);

            await expect(provider.request({ method: 'wallet_approveRecovery', params } as never)).rejects.toMatchObject(
                { code: -32602 }
            );

            expect(received).toEqual([]);
        });
    });
});

describe('wallet_startRecovery through the provider', () => {
    beforeEach(() => new KeyManager().clear());

    const MALFORMED_STARTS: Array<[name: string, params: unknown]> = [
        ['an account that is not an address', [{ account: '0xabc' }]],
        ['an envelope that is not an object', ['0x1234567890123456789012345678901234567890']],
    ];

    it.each(MALFORMED_STARTS)(
        'in AppSpecific mode, refuses %s with -32602 before any screen',
        async (_name, params) => {
            const provider = newProvider({ recoveryApproveUrl: 'https://wallet.example/recover' });

            await expect(provider.request({ method: 'wallet_startRecovery', params } as never)).rejects.toMatchObject({
                code: -32602,
            });

            expect(screens()).toEqual([]);
        }
    );

    it.each(MALFORMED_STARTS)(
        'in CrossPlatform mode, refuses %s with -32602 before any window is readied',
        async (_name, params) => {
            const received = keysSession(keysAnswer);
            const provider = newCrossPlatformProvider();

            await expect(provider.request({ method: 'wallet_startRecovery', params } as never)).rejects.toMatchObject({
                code: -32602,
            });

            expect(received).toEqual([]);
            expect(Communicator.prototype.waitForPopupLoaded).not.toHaveBeenCalled();
        }
    );

    // The start travels as a handshake of its own, keyed for that request alone,
    // so a connected app's session is neither used nor replaced.
    it('in CrossPlatform mode, starts a recovery from a connected app as its own handshake and keeps the session', async () => {
        const received = keysSession(keysAnswer);
        const provider = await connectedCrossPlatformProvider(received);

        await expect(
            provider.request({ method: 'wallet_startRecovery', params: [{ account: OWNER_KEY }] })
        ).resolves.toEqual({ answered: 'wallet_startRecovery' });

        expect(received).toEqual([
            {
                kind: 'handshake',
                method: 'wallet_startRecovery',
                params: [
                    {
                        account: '0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD',
                        approveUrl: 'https://keys.jaw.id/recover/approve',
                    },
                ],
            },
        ]);
        await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([GUARDIAN]);
        // The session still encrypts with the keys it had.
        await provider.request({ method: 'wallet_approveRecovery', params: [{ requestId: REQUEST_ID }] });
        expect(received.at(-1)).toEqual({
            kind: 'action',
            method: 'wallet_approveRecovery',
            params: [{ requestId: REQUEST_ID }],
        });
    });
});

describe('the recovery reads through the provider', () => {
    const CONFIG = { chains: [] };
    const LIST = { ceremonies: [], nextCursor: null };

    /** The backend reads made, by route and the account or request they name. */
    function backendReads() {
        return vi.mocked(restCall).mock.calls.map(([route, , body, , path]) => [route, path ?? body]);
    }

    beforeEach(() => {
        new KeyManager().clear();
        vi.mocked(restCall).mockImplementation(async (route: string) => {
            if (route === 'GET_RECOVERY_CONFIG') return CONFIG as never;
            if (route === 'LIST_CEREMONIES') return LIST as never;
            return CEREMONY as never;
        });
    });

    describe.each([
        ['AppSpecific', () => newProvider(), () => connectedAppSpecificProvider()],
        [
            'CrossPlatform',
            () => newCrossPlatformProvider(),
            () => connectedCrossPlatformProvider(keysSession(keysAnswer)),
        ],
    ] as const)('in %s mode', (_mode, unconnected, connected) => {
        /** Neither a screen nor a message to keys: the read is answered silently. */
        function nothingShown() {
            expect(uiHandler.request).not.toHaveBeenCalled();
            expect(Communicator.prototype.postRequestAndWaitForResponse).not.toHaveBeenCalled();
            expect(Communicator.prototype.waitForPopupLoaded).not.toHaveBeenCalled();
        }

        it('wallet_getRecovery reads the account the app names with no session, and shows nothing', async () => {
            const provider = unconnected();

            await expect(
                provider.request({ method: 'wallet_getRecovery', params: [{ address: OWNER_KEY }] })
            ).resolves.toEqual({
                chains: [],
                pending: [],
                closedWithValidApprovals: [],
                pendingIncomplete: false,
                recentIncomplete: false,
            });

            expect(backendReads()).toEqual([
                ['GET_RECOVERY_CONFIG', { account: OWNER_KEY }],
                ['LIST_CEREMONIES', { account: OWNER_KEY, pending: 'true' }],
                ['LIST_CEREMONIES', { account: OWNER_KEY }],
            ]);
            expect(vi.mocked(restCall).mock.calls.map((call) => call[3])).toEqual([
                { 'x-api-key': API_KEY },
                { 'x-api-key': API_KEY },
                { 'x-api-key': API_KEY },
            ]);
            nothingShown();
        });

        it('wallet_getRecovery refuses with -32602 when there is no session and the app names no account', async () => {
            const provider = unconnected();

            await expect(provider.request({ method: 'wallet_getRecovery', params: [{}] })).rejects.toMatchObject({
                code: -32602,
            });

            expect(restCall).not.toHaveBeenCalled();
            nothingShown();
        });

        it('wallet_getRecovery refuses a malformed account with -32602 before anything is read', async () => {
            const provider = unconnected();

            await expect(
                provider.request({ method: 'wallet_getRecovery', params: [{ address: '0xabc' }] })
            ).rejects.toMatchObject({ code: -32602 });

            expect(restCall).not.toHaveBeenCalled();
        });

        it('wallet_getRecovery reads the connected account when the app names none, and shows nothing', async () => {
            const provider = await connected();
            vi.mocked(Communicator.prototype.postRequestAndWaitForResponse).mockClear();

            await expect(provider.request({ method: 'wallet_getRecovery' })).resolves.toEqual({
                chains: [],
                pending: [],
                closedWithValidApprovals: [],
                pendingIncomplete: false,
                recentIncomplete: false,
            });

            expect(backendReads()).toEqual([
                ['GET_RECOVERY_CONFIG', { account: GUARDIAN }],
                ['LIST_CEREMONIES', { account: GUARDIAN, pending: 'true' }],
                ['LIST_CEREMONIES', { account: GUARDIAN }],
            ]);
            nothingShown();
        });

        it('wallet_getRecoveryStatus reads the ceremony for a connected app, and shows nothing', async () => {
            const provider = await connected();
            vi.mocked(Communicator.prototype.postRequestAndWaitForResponse).mockClear();

            await expect(
                provider.request({ method: 'wallet_getRecoveryStatus', params: [{ requestId: REQUEST_ID }] })
            ).resolves.toEqual(CEREMONY);

            expect(backendReads()).toEqual([['GET_CEREMONY', { requestId: REQUEST_ID }]]);
            nothingShown();
        });

        it.each(MALFORMED_REQUEST_IDS)(
            'wallet_getRecoveryStatus refuses %s with -32602 before anything is read',
            async (_name, params) => {
                const provider = unconnected();

                await expect(
                    provider.request({ method: 'wallet_getRecoveryStatus', params } as never)
                ).rejects.toMatchObject({ code: -32602 });

                expect(restCall).not.toHaveBeenCalled();
                nothingShown();
            }
        );
    });
});

describe('a recovery screen that ends without approving, in AppSpecific mode', () => {
    const INTERACTIVE: Array<[method: string, params: unknown]> = [
        ['wallet_setupRecovery', [SETUP]],
        ['wallet_cancelRecovery', [{ requestId: REQUEST_ID }]],
        ['wallet_startRecovery', [{}]],
        ['wallet_approveRecovery', [{ requestId: REQUEST_ID }]],
    ];

    /** The UI handler answering `method` with `outcome`, and every other screen as approved. */
    function screenEnds(method: string, outcome: { approved: false; error?: unknown }) {
        uiHandler.request.mockImplementation(async (request: UIRequest) =>
            request.type === method ? { id: request.id, ...outcome } : answer(request)
        );
    }

    it.each(INTERACTIVE)(
        '%s rejects with 4001 when the user declines, and keeps no session',
        async (method, params) => {
            screenEnds(method, { approved: false });
            const provider = newProvider({ recoveryApproveUrl: 'https://wallet.example/recover' });

            await expect(provider.request({ method, params } as never)).rejects.toMatchObject({ code: 4001 });

            await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([]);
        }
    );

    // A screen that stops on a backend refusal hands the app that refusal, with the numeric code a
    // JSON-RPC caller matches on and what a screen of its own needs as data.
    it.each(INTERACTIVE)('%s hands the app the recovery failure the screen ended on', async (method, params) => {
        const refusal = new RecoveryBackendError({
            code: 'quota_exceeded',
            status: 429,
            detail: 'account',
            route: 'APPROVE_CEREMONY',
            retry: { kind: 'later' },
            stored: true,
        });
        screenEnds(method, { approved: false, error: refusal });
        const provider = newProvider({ recoveryApproveUrl: 'https://wallet.example/recover' });

        const error = await provider.request({ method, params } as never).catch((e: unknown) => e);

        expect(error).toMatchObject({
            code: -32005,
            data: { code: 'quota_exceeded', status: 429, detail: 'account', retry: { kind: 'later' }, stored: true },
        });
        expect(describeRecoveryError(error)).toMatchObject({ kind: 'already-approved-held', bucket: 'account' });
    });
});

describe('a recovery failure keys answers, in CrossPlatform mode', () => {
    beforeEach(() => new KeyManager().clear());

    // keys hands the app the error its screen ended on, serialized: the app reads the same code and
    // data as an AppSpecific app does.
    it.each<[method: string, params: unknown]>([
        ['wallet_setupRecovery', [SETUP]],
        ['wallet_cancelRecovery', [{ requestId: REQUEST_ID }]],
        ['wallet_approveRecovery', [{ requestId: REQUEST_ID }]],
    ])('%s rejects with the code and data keys answered', async (method, params) => {
        const failure = {
            code: -32005,
            message: 'The recovery backend refused APPROVE_CEREMONY: quota_exceeded: account (HTTP 429)',
            data: { code: 'quota_exceeded', status: 429, detail: 'account', retry: { kind: 'later' }, stored: true },
        };
        keysSession((answered) => (answered === method ? { error: failure } : keysAnswer(answered)));
        const provider = newCrossPlatformProvider();

        const error = await provider.request({ method, params } as never).catch((e: unknown) => e);

        expect(error).toMatchObject(failure);
        expect(describeRecoveryError(error)).toMatchObject({ kind: 'already-approved-held', bucket: 'account' });
        await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([]);
    });
});

// With no session, the methods that open a screen sign in (AppSpecific) or exchange keys with keys
// (CrossPlatform) first. A recovery request is validated before that, so a malformed one is refused
// with -32602 with nothing prompted, opened, sent or read, in both modes.
describe('a recovery request with no session', () => {
    beforeEach(() => new KeyManager().clear());

    const MALFORMED: Array<[method: string, params: unknown]> = [
        ['wallet_setupRecovery', [{ ...SETUP, threshold: 0 }]],
        ['wallet_cancelRecovery', [{ requestId: '0xab' }]],
        ['wallet_approveRecovery', [{ requestId: '0xab' }]],
        ['wallet_startRecovery', [{ account: '0xabc' }]],
        ['wallet_getRecovery', [{ address: '0xabc' }]],
        ['wallet_getRecoveryStatus', [{ requestId: '0xab' }]],
    ];

    it.each(MALFORMED)('%s is refused in AppSpecific mode before any screen opens', async (method, params) => {
        const provider = newProvider({ recoveryApproveUrl: 'https://wallet.example/recover' });

        await expect(provider.request({ method, params } as never)).rejects.toMatchObject({ code: -32602 });

        expect(screens()).toEqual([]);
        expect(restCall).not.toHaveBeenCalled();
    });

    it.each(MALFORMED)(
        '%s is refused in CrossPlatform mode before any keys window is readied',
        async (method, params) => {
            const received = keysSession(keysAnswer);
            const provider = newCrossPlatformProvider();

            await expect(provider.request({ method, params } as never)).rejects.toMatchObject({ code: -32602 });

            expect(received).toEqual([]);
            expect(Communicator.prototype.waitForPopupLoaded).not.toHaveBeenCalled();
            expect(restCall).not.toHaveBeenCalled();
        }
    );

    /**
     * A well-formed request of each method with no session, and what happens first: the methods
     * that act for an account sign in or exchange keys before their screen, the start goes out as
     * a handshake of its own, and the reads are answered with no screen and no message to keys.
     */
    const WELL_FORMED: Array<
        [
            method: string,
            params: unknown,
            appSpecificScreens: string[],
            keysReceived: Array<[kind: string, method: string]>,
        ]
    > = [
        [
            'wallet_setupRecovery',
            [SETUP],
            ['wallet_connect', 'wallet_setupRecovery'],
            [
                ['handshake', 'handshake'],
                ['action', 'wallet_setupRecovery'],
            ],
        ],
        [
            'wallet_cancelRecovery',
            [{ requestId: REQUEST_ID }],
            ['wallet_connect', 'wallet_cancelRecovery'],
            [
                ['handshake', 'handshake'],
                ['action', 'wallet_cancelRecovery'],
            ],
        ],
        [
            'wallet_approveRecovery',
            [{ requestId: REQUEST_ID }],
            ['wallet_connect', 'wallet_approveRecovery'],
            [
                ['handshake', 'handshake'],
                ['action', 'wallet_approveRecovery'],
            ],
        ],
        ['wallet_startRecovery', [{}], ['wallet_startRecovery'], [['handshake', 'wallet_startRecovery']]],
        ['wallet_getRecovery', [{ address: OWNER_KEY }], [], []],
        ['wallet_getRecoveryStatus', [{ requestId: REQUEST_ID }], [], []],
    ];

    it.each(WELL_FORMED)(
        '%s, well formed, signs in first only where it acts for an account, in AppSpecific mode',
        async (method, params, appSpecificScreens) => {
            vi.mocked(restCall).mockImplementation(async (route: string) => {
                if (route === 'GET_RECOVERY_CONFIG') return { chains: [] } as never;
                if (route === 'LIST_CEREMONIES') return { ceremonies: [], nextCursor: null } as never;
                return CEREMONY as never;
            });
            const provider = newProvider({ recoveryApproveUrl: 'https://wallet.example/recover' });

            await provider.request({ method, params } as never);

            expect(screens().map((screen) => screen.type)).toEqual(appSpecificScreens);
        }
    );

    it.each(WELL_FORMED)(
        '%s, well formed, exchanges keys first only where it acts for an account, in CrossPlatform mode',
        async (method, params, _appSpecificScreens, keysReceived) => {
            vi.mocked(restCall).mockImplementation(async (route: string) => {
                if (route === 'GET_RECOVERY_CONFIG') return { chains: [] } as never;
                if (route === 'LIST_CEREMONIES') return { ceremonies: [], nextCursor: null } as never;
                return CEREMONY as never;
            });
            const received = keysSession(keysAnswer);
            const provider = newCrossPlatformProvider();

            await provider.request({ method, params } as never);

            expect(received.map((call) => [call.kind, call.method])).toEqual(keysReceived);
        }
    );
});
