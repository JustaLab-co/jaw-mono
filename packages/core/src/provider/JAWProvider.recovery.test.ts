/**
 * The recovery ceremony through the provider, driven by the real signers and
 * the real store. Only the transport, the network and the UI handler are
 * faked, so a request takes the path a dapp would trigger: which screens open,
 * in which order, and what they are given.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { JAWProvider } from './JAWProvider.js';
import { Mode, type JawProviderPreference } from './interface.js';
import { store } from '../store/index.js';
import { clearSignerType } from '../signer/index.js';
import { restCall } from '../api/index.js';
import { Communicator } from '../communicator/index.js';
import { describeRecoveryError } from '../rpc/recoveryErrors.js';
import {
    deriveSharedSecret,
    encryptContent,
    exportKeyToHexString,
    generateKeyPair,
    importKeyFromHexString,
} from '../utils/index.js';
import type { RPCRequestMessage, RPCResponseMessage } from '../messages/index.js';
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

    function newCrossPlatformProvider(): JAWProvider {
        const preference = { mode: Mode.CrossPlatform };
        store.config.set({ apiKey: API_KEY, preference });
        return new JAWProvider({
            metadata: { appName: 'Recovery', appLogoUrl: null, defaultChainId: 1 },
            preference,
            apiKey: API_KEY,
        });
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
});
