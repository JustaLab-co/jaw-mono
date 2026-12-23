import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPasskeyUtils } from './utils.js';

// Runs the real viem and ox, so what the browser's answer goes through is what an app gets.

const text = (value: string) => Array.from(value, (letter) => letter.charCodeAt(0));
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

/** A new P-256 passkey as a browser returns it: its SPKI key, and an attestation laid out by WebAuthn §6.1 and §6.5. */
async function newPasskey(id = new Array(20).fill(0x07)) {
    const { publicKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
        'verify',
        'sign',
    ]);
    const point = new Uint8Array(await crypto.subtle.exportKey('raw', publicKey)).slice(1);
    const authData = [
        ...new Array(32).fill(0x11),
        0x5d,
        ...[0, 0, 0, 0],
        ...new Array(16).fill(0),
        ...[0, id.length],
        ...id,
        ...[0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20],
        ...point.slice(0, 32),
        ...[0x22, 0x58, 0x20],
        ...point.slice(32),
    ];
    const attestationObject = new Uint8Array([
        ...[0xa3, 0x63, ...text('fmt'), 0x64, ...text('none')],
        ...[0x67, ...text('attStmt'), 0xa0],
        ...[0x68, ...text('authData'), 0x58, authData.length, ...authData],
    ]).buffer;
    return { spki: await crypto.subtle.exportKey('spki', publicKey), attestationObject, key: `0x${hex(point)}` };
}

const create = (response: object) =>
    createPasskeyUtils(
        'alice',
        'example.com',
        'JAW',
        vi.fn(async () => ({
            id: 'new-passkey',
            type: 'public-key',
            response,
            getClientExtensionResults: () => ({}),
        })) as never
    );

describe('creating a passkey', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('uses the public key the browser gives', async () => {
        const { spki, attestationObject, key } = await newPasskey();
        const passkey = await create({
            getPublicKey: () => spki,
            attestationObject,
            clientDataJSON: new ArrayBuffer(0),
        });
        expect(passkey).toMatchObject({ credentialId: 'new-passkey', publicKey: key });
        expect(passkey.webAuthnAccount.publicKey).toBe(key);
    });

    // The passkey is saved on the device by then, so failing here leaves one that no account uses.
    it.each([
        ['returns null', { getPublicKey: () => null }],
        ['is missing', {}],
        [
            'throws',
            {
                getPublicKey: () => {
                    throw new Error('unavailable');
                },
            },
        ],
    ])('reads it from the attestation when getPublicKey %s', async (_, members) => {
        const { attestationObject, key } = await newPasskey();
        const passkey = await create({ ...members, attestationObject, clientDataJSON: new ArrayBuffer(0) });
        expect(passkey).toMatchObject({ credentialId: 'new-passkey', publicKey: key });
        expect(passkey.webAuthnAccount.publicKey).toBe(key);
    });

    it('does so for the passkey the browser itself makes, when the app brings no create function', async () => {
        const { attestationObject, key } = await newPasskey();
        const response = { getPublicKey: () => null, attestationObject, clientDataJSON: new ArrayBuffer(0) };
        const credentials = { create: vi.fn(async () => ({ id: 'new-passkey', type: 'public-key', response })) };
        vi.stubGlobal('window', { PublicKeyCredential: class {}, navigator: { credentials } });

        const passkey = await createPasskeyUtils('alice', 'example.com', 'JAW');
        expect(passkey).toMatchObject({ credentialId: 'new-passkey', publicKey: key });
        expect(credentials.create.mock.contexts[0]).toBe(credentials);
    });

    // A wrong key would make an account its passkey cannot control.
    it.each([
        ['x', [0x21, 0x58, 0x20]],
        ['y', [0x22, 0x58, 0x20]],
    ])('is not misled by a credential id that holds the bytes before %s', async (_, marker) => {
        const { attestationObject, key } = await newPasskey([...marker, ...new Array(17).fill(0x07)]);
        const passkey = await create({
            getPublicKey: () => null,
            attestationObject,
            clientDataJSON: new ArrayBuffer(0),
        });
        expect(passkey.publicKey).toBe(key);
    });

    it('fails when neither holds a P-256 key', async () => {
        const response = {
            getPublicKey: () => null,
            attestationObject: new ArrayBuffer(8),
            clientDataJSON: new ArrayBuffer(0),
        };
        await expect(create(response)).rejects.toThrow('Failed to create credential.');
    });

    it('passes on a cancel as the browser gave it', async () => {
        const cancel = new DOMException('cancelled', 'NotAllowedError');
        const failed = createPasskeyUtils('alice', 'example.com', 'JAW', vi.fn().mockRejectedValue(cancel) as never);
        await expect(failed).rejects.toMatchObject({ cause: cancel });
    });
});
