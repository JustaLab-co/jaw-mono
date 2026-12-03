/**
 * The guardian page a shared recovery link may point at, and the host a screen shows for it. A
 * guardian reads the host in the link before opening it, so the host shown must be the one opened.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isRecoveryApproveUrl, recoveryApproveUrlHost } from './recoveryApproveUrl.js';

fc.configureGlobal({ seed: 0x7ec, numRuns: 300 });

describe('isRecoveryApproveUrl', () => {
    it.each([
        ['an https page', 'https://keys.jaw.id/recover/approve'],
        ['an https page with a port', 'https://wallet.example:8443/guardians'],
        ['a host written in capitals', 'https://Wallet.Example/guardians'],
        ['an internationalized host already in its xn-- form', 'https://xn--mnchen-3ya.example/guardians'],
        ['plain http on localhost, for development', 'http://localhost:3000/recover'],
        ['plain http on 127.0.0.1, for development', 'http://127.0.0.1:3000/recover'],
    ])('takes %s', (_, url) => {
        expect(isRecoveryApproveUrl(url)).toBe(true);
    });

    it.each([
        ['a user name in front of the host', 'https://keys.jaw.id@evil.example/x'],
        ['a user name and password in front of the host', 'https://keys.jaw.id:secret@evil.example/x'],
        ['a look-alike host with a Cyrillic letter', 'https://kеys.jaw.id/x'],
        ['an internationalized host not in its xn-- form', 'https://münchen.example/guardians'],
        ['a host in full-width letters that parse to another', 'https://ｋeys.jaw.id/x'],
        ['a javascript: URL', 'javascript:alert(1)'],
        ['a data: URL', 'data:text/html,<script>alert(1)</script>'],
        ['plain http on a public host', 'http://evil.example/x'],
        ['plain http on a host that only starts like localhost', 'http://localhost.evil.example/x'],
        ['a relative path', '/recover'],
        ['a host written as a number', 'https://2130706433/x'],
        ['not text', 42],
    ])('refuses %s', (_, url) => {
        expect(isRecoveryApproveUrl(url)).toBe(false);
        expect(recoveryApproveUrlHost(url)).toBeUndefined();
    });
});

describe('recoveryApproveUrlHost', () => {
    it.each([
        ['https://keys.jaw.id/recover/approve', 'keys.jaw.id'],
        ['https://Wallet.Example:8443/guardians', 'wallet.example:8443'],
        ['https://xn--mnchen-3ya.example/guardians', 'xn--mnchen-3ya.example'],
        ['http://localhost:3000/recover', 'localhost:3000'],
    ])('shows %s as %s, its ASCII host', (url, host) => {
        expect(recoveryApproveUrlHost(url)).toBe(host);
    });

    it('shows only plain ASCII for any URL it takes', () => {
        fc.assert(
            fc.property(fc.webUrl({ withQueryParameters: true, withFragments: true }), (url) => {
                const host = recoveryApproveUrlHost(url);
                if (host !== undefined) expect(host).toMatch(/^[\x21-\x7e]+$/);
            })
        );
    });

    it('shows, for any URL it takes, the host the URL opens', () => {
        fc.assert(
            fc.property(fc.webUrl({ withQueryParameters: true, withFragments: true }), (url) => {
                const host = recoveryApproveUrlHost(url);
                if (host !== undefined) expect(host).toBe(new URL(url).host);
            })
        );
    });
});
