/**
 * The guardian page a shared recovery link may point at, and the host a screen shows for it. A
 * guardian reads the host in the link before opening it, so the host shown must be the one opened.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildRecoveryApproveLink, isRecoveryApproveUrl, recoveryApproveUrlHost } from './recoveryApproveUrl.js';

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
        ['a query string', 'https://keys.jaw.id/recover/approve?next=1'],
        ['an empty query string', 'https://keys.jaw.id/recover/approve?'],
        ['a fragment', 'https://keys.jaw.id/recover/approve#x'],
        ['an empty fragment', 'https://keys.jaw.id/recover/approve#'],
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

describe('buildRecoveryApproveLink', () => {
    const ID = `0x${'ab'.repeat(32)}`;

    /** The last segment of a link's path, as the page reading it gets it back. */
    const lastSegment = (link: string) => decodeURIComponent(new URL(link).pathname.split('/').pop() ?? '');

    it('puts the request id last in the path of the guardian page', () => {
        expect(buildRecoveryApproveLink('https://keys.jaw.id/recover/approve', ID)).toBe(
            `https://keys.jaw.id/recover/approve/${ID}`
        );
    });

    it('does not double a trailing slash on the guardian page', () => {
        expect(buildRecoveryApproveLink('https://keys.jaw.id/recover/approve/', ID)).toBe(
            `https://keys.jaw.id/recover/approve/${ID}`
        );
    });

    it('puts the id right after the host of a page with no path', () => {
        expect(buildRecoveryApproveLink('https://wallet.example', ID)).toBe(`https://wallet.example/${ID}`);
    });

    it.each([
        ['ends in a question mark', 'https://keys.jaw.id/recover/approve?'],
        ['carries a fragment', 'https://keys.jaw.id/recover/approve#x'],
        ['carries a query string', 'https://keys.jaw.id/recover/approve?ref=1'],
        ['is not https', 'http://evil.example/recover/approve'],
    ])('refuses, with -32602, a guardian page that %s, rather than build a link whose path lacks the id', (_, url) => {
        expect(() => buildRecoveryApproveLink(url, ID)).toThrow(expect.objectContaining({ code: -32602 }));
    });

    it('escapes a slash in the id, so the whole id is the last segment of the path', () => {
        const link = buildRecoveryApproveLink('https://keys.jaw.id/recover/approve', '0xab/cd');

        expect(link).toBe('https://keys.jaw.id/recover/approve/0xab%2Fcd');
        expect(lastSegment(link)).toBe('0xab/cd');
    });

    it('escapes an id that already holds an encoded slash, so it reads back as it was given', () => {
        const link = buildRecoveryApproveLink('https://keys.jaw.id/recover/approve', '0xab%2Fcd');

        expect(link).toBe('https://keys.jaw.id/recover/approve/0xab%252Fcd');
        expect(lastSegment(link)).toBe('0xab%2Fcd');
    });

    it.each(['', '.', '..'])('refuses, with -32602, the request id %j, which no path segment can carry', (id) => {
        expect(() => buildRecoveryApproveLink('https://keys.jaw.id/recover/approve', id)).toThrow(
            expect.objectContaining({ code: -32602 })
        );
    });

    it('builds, for any page it takes and any id, a link on the same host whose last path segment is the id', () => {
        fc.assert(
            fc.property(fc.webUrl(), fc.string({ minLength: 1 }), (url, id) => {
                if (!isRecoveryApproveUrl(url) || id === '.' || id === '..') return;
                const link = buildRecoveryApproveLink(url, id);
                expect(isRecoveryApproveUrl(link)).toBe(true);
                expect(recoveryApproveUrlHost(link)).toBe(recoveryApproveUrlHost(url));
                expect(lastSegment(link)).toBe(id);
            })
        );
    });
});
