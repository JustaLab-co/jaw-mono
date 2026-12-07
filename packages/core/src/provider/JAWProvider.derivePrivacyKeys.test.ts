/**
 * wallet_derivePrivacyKeys in AppSpecific mode, driven through the real
 * AppSpecificSigner and a UI handler that records every dialog. The method is
 * cross-platform only, so it must be refused before anything is shown: no
 * Sign in, no Create Account, nothing the user can act on before the refusal.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { JAWProvider } from './JAWProvider.js';
import { Mode } from './interface.js';
import { store } from '../store/index.js';
import { clearSignerType } from '../signer/index.js';
import { PasskeyManager } from '../passkey-manager/index.js';
import { standardErrorCodes } from '../errors/index.js';
import type { UIHandler, UIRequest } from '../ui/interface.js';

vi.mock('../communicator/index.js');

const ACCOUNT = '0x1234567890123456789012345678901234567890';

let uiHandler: UIHandler & { request: ReturnType<typeof vi.fn>; cleanup: ReturnType<typeof vi.fn> };

function newProvider(): JAWProvider {
    return new JAWProvider({
        metadata: { appName: 'Derive', appLogoUrl: 'https://test.example/logo.png', defaultChainId: 1 },
        preference: { mode: Mode.AppSpecific, uiHandler },
        apiKey: 'test-api-key',
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    store.account.clear();
    clearSignerType();
    new PasskeyManager().logout();
    uiHandler = {
        request: vi.fn(async (request: UIRequest) => ({
            id: request.id,
            approved: true,
            data: { accounts: [{ address: ACCOUNT }] },
        })),
        cleanup: vi.fn(),
    } as never;
});

describe('wallet_derivePrivacyKeys in AppSpecific mode', () => {
    it('refuses with 4200 before any dialog when nothing is connected', async () => {
        await expect(
            newProvider().request({ method: 'wallet_derivePrivacyKeys', params: [{ purpose: 'privacy-pools/v1' }] })
        ).rejects.toMatchObject({ code: standardErrorCodes.provider.unsupportedMethod });
        expect(uiHandler.request).not.toHaveBeenCalled();
    });

    it('refuses a malformed purpose with -32602 before any dialog', async () => {
        await expect(
            newProvider().request({ method: 'wallet_derivePrivacyKeys', params: [{ purpose: 'Privacy Pools' }] })
        ).rejects.toMatchObject({ code: standardErrorCodes.rpc.invalidParams });
        expect(uiHandler.request).not.toHaveBeenCalled();
    });

    it('leaves nothing connected after the refusal', async () => {
        const provider = newProvider();
        await expect(
            provider.request({ method: 'wallet_derivePrivacyKeys', params: [{ purpose: 'privacy-pools/v1' }] })
        ).rejects.toBeDefined();
        await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([]);
    });

    it('refuses with 4200 and no further dialog on a connected session', async () => {
        new PasskeyManager().storeAuthState(ACCOUNT, 'credential-id');
        const provider = newProvider();
        await provider.request({ method: 'eth_requestAccounts' });
        uiHandler.request.mockClear();

        await expect(
            provider.request({ method: 'wallet_derivePrivacyKeys', params: [{ purpose: 'privacy-pools/v1' }] })
        ).rejects.toMatchObject({ code: standardErrorCodes.provider.unsupportedMethod });
        expect(uiHandler.request).not.toHaveBeenCalled();
    });
});
