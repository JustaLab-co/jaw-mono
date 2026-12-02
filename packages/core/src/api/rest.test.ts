import { afterEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, type InternalAxiosRequestConfig } from 'axios';

import { restCall } from './rest.js';
import {
    RECOVERY_READ_TIMEOUT_MS,
    RECOVERY_WRITE_TIMEOUT_MS,
    RecoveryBackendError,
} from '../errors/recoveryBackendError.js';
import { getCeremony } from '../rpc/recovery.js';
import { notifyReceiptReceived } from '../analytics/receiptNotification.js';
import { setDappOrigin } from '../dappOrigin.js';
import { JAW_BASE_URL, JAW_PROXY_URL } from '../constants.js';

const request = vi.fn();

vi.mock('./axiosController.js', async () => {
    const actual = await vi.importActual<typeof import('./axiosController.js')>('./axiosController.js');
    return {
        ...actual,
        backendInstance: () => ({ request }),
    };
});

// The relay calls are made from the keys origin too, since grantPermissions writes
// through here. Without the header a keyless dApp's permission is refused on the
// relay write, after the transaction has already been signed and sent.
describe('restCall and the calling dApp', () => {
    afterEach(() => {
        setDappOrigin(undefined);
        request.mockReset();
    });

    function headersSent() {
        return request.mock.calls[0][0].headers as Record<string, string>;
    }

    async function callThrough(headers?: Record<string, string>) {
        request.mockResolvedValue({ data: { result: { data: {} } } });
        await restCall('GET_PERMISSION', 'GET', {}, headers, { hash: '0xabc' }, undefined, JAW_PROXY_URL);
    }

    it('names the dApp alongside the key it was given', async () => {
        setDappOrigin('https://dapp.example');

        await callThrough({ 'x-api-key': 'k1' });

        expect(headersSent()).toEqual({ 'x-api-key': 'k1', 'x-dapp-origin': 'https://dapp.example' });
    });

    it('names the dApp when there is no key at all', async () => {
        setDappOrigin('https://dapp.example');

        await callThrough();

        expect(headersSent()).toEqual({ 'x-dapp-origin': 'https://dapp.example' });
    });

    it('sends no dApp header from a dApp page, where the browser sets the Origin', async () => {
        await callThrough({ 'x-api-key': 'k1' });

        expect(headersSent()).toEqual({ 'x-api-key': 'k1' });
    });

    // Analytics is the wallet API, not the proxy, and a keyless caller has no key
    // for it to bill the signature to. Its service lists `x-dapp-origin` in
    // Access-Control-Allow-Headers, so the preflight passes.
    it('names the dApp on the wallet API too', async () => {
        setDappOrigin('https://dapp.example');
        request.mockResolvedValue({ data: { result: { data: {} } } });

        await restCall('LOG_SIGNATURE', 'POST', { address: '0xabc' });

        expect(headersSent()).toEqual({ 'x-dapp-origin': 'https://dapp.example' });
    });

    // The patch that reports a landed transaction is the one call a keyless dApp
    // cannot be identified on any other way: it leaves after the popup is gone.
    describe('the receipt patch', () => {
        const receipt = {
            userOpHash: `0xaaa1${'0'.repeat(60)}` as `0x${string}`,
            transactionHash: `0xbbb2${'0'.repeat(60)}` as `0x${string}`,
            success: true,
        };

        function paramsSent() {
            return request.mock.calls[0][0].params;
        }

        it('names the dApp and sends no empty key', () => {
            setDappOrigin('https://dapp.example');
            request.mockResolvedValue({ data: { result: { data: {} } } });

            notifyReceiptReceived(receipt);

            expect(headersSent()).toEqual({ 'x-dapp-origin': 'https://dapp.example' });
            expect(paramsSent()).toBeUndefined();
        });

        it('sends the key as a query param when the caller has one', () => {
            setDappOrigin('https://dapp.example');
            request.mockResolvedValue({ data: { result: { data: {} } } });

            notifyReceiptReceived({ ...receipt, apiKey: 'k1' });

            expect(paramsSent()).toEqual({ 'api-key': 'k1' });
        });
    });

    // A server the dApp runs itself, which app-specific mode allows. Which dApp the
    // user is on is ours to know and not theirs to be told.
    it('sends no dApp header to a server the dApp pointed us at', async () => {
        setDappOrigin('https://dapp.example');
        request.mockResolvedValue({ data: { result: { data: {} } } });

        await restCall(
            'LOOKUP_PASSKEYS',
            'GET',
            { credentialIds: ['abc'] },
            undefined,
            undefined,
            undefined,
            'https://passkeys.dapp.example'
        );

        expect(headersSent()).toEqual({});
    });

    // `https://api.justaname.id.evil.com` starts with our base url and is a host of
    // theirs, so the match is on the origin.
    it('sends no dApp header to a host that only looks like ours', async () => {
        setDappOrigin('https://dapp.example');
        request.mockResolvedValue({ data: { result: { data: {} } } });

        await restCall(
            'LOOKUP_PASSKEYS',
            'GET',
            { credentialIds: ['abc'] },
            undefined,
            undefined,
            undefined,
            `${JAW_BASE_URL}.evil.com/wallet/v2/passkeys`
        );

        expect(headersSent()).toEqual({});
    });
});

// A connection that never answers must end the call: the recovery screens read and write through
// these routes, and a call that never settles leaves them waiting with nothing to say.
describe('restCall and the recovery timeouts', () => {
    afterEach(() => {
        request.mockReset();
        vi.useRealTimers();
    });

    function timeoutSent() {
        return request.mock.calls[0][0].timeout as number | undefined;
    }

    const READS = ['GET_RECOVERY_CONFIG', 'GET_ADMIN_BATCH', 'GET_CEREMONY', 'LIST_CEREMONIES'] as const;
    const WRITES = ['SUBMIT_ADMIN_BATCH', 'CREATE_CEREMONY', 'APPROVE_CEREMONY', 'ADD_ACCOUNT_PASSKEY'] as const;

    it.each(READS)('waits at most 15 seconds for an answer to the read %s', async (route) => {
        request.mockResolvedValue({ data: { result: { data: {} } } });

        await (restCall as (route: string, method: string, request: unknown) => Promise<unknown>)(route, 'GET', {});

        expect(timeoutSent()).toBe(15_000);
        expect(timeoutSent()).toBe(RECOVERY_READ_TIMEOUT_MS);
    });

    it.each(WRITES)('waits at most 30 seconds for an answer to the write %s', async (route) => {
        request.mockResolvedValue({ data: { result: { data: {} } } });

        await (restCall as (route: string, method: string, request: unknown) => Promise<unknown>)(route, 'POST', {});

        expect(timeoutSent()).toBe(30_000);
        expect(timeoutSent()).toBe(RECOVERY_WRITE_TIMEOUT_MS);
    });

    it('sets no timeout on a route that is not a recovery route', async () => {
        request.mockResolvedValue({ data: { result: { data: {} } } });

        await restCall('GET_PERMISSION', 'GET', {}, undefined, { hash: '0xabc' }, undefined, JAW_PROXY_URL);

        expect(request.mock.calls[0][0]).not.toHaveProperty('timeout');
    });

    it('fails a recovery read that times out with the timeout code, after the retries a read gets', async () => {
        vi.useFakeTimers();
        // What axios rejects with once the request's `timeout` passes with no answer.
        request.mockImplementation((config: InternalAxiosRequestConfig) =>
            Promise.reject(new AxiosError(`timeout of ${config.timeout}ms exceeded`, AxiosError.ECONNABORTED, config))
        );

        const failure = getCeremony(`0x${'ab'.repeat(32)}`).catch((error: unknown) => error);
        await vi.runAllTimersAsync();
        const error = await failure;

        expect(error).toBeInstanceOf(RecoveryBackendError);
        expect(error).toMatchObject({
            code: 'timeout',
            status: null,
            route: 'GET_CEREMONY',
            retry: { kind: 'soon', afterMs: 2_000 },
            stored: false,
        });
        expect(request).toHaveBeenCalledTimes(3);
        expect(request.mock.calls.every(([config]) => config.timeout === RECOVERY_READ_TIMEOUT_MS)).toBe(true);
    });
});
