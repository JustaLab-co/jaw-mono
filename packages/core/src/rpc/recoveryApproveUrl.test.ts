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
        ['a host with a trailing dot', 'https://keys.jaw.id./recover/approve'],
        ['a host with an empty label', 'https://keys..jaw.id/recover/approve'],
        ['a host that starts with a dot', 'https://.keys.jaw.id/recover/approve'],
        ['a URL longer than 2,048 characters', `https://keys.jaw.id/${'a'.repeat(2_048)}`],
        ['not text', 42],
    ])('refuses %s', (_, url) => {
        expect(isRecoveryApproveUrl(url)).toBe(false);
        expect(recoveryApproveUrlHost(url)).toBeUndefined();
    });
});

describe('isRecoveryApproveUrl, by length', () => {
    const page = (length: number) => {
        const start = 'https://keys.jaw.id/';
        return `${start}${'a'.repeat(length - start.length)}`;
    };

    it('takes a URL of 2,048 characters and refuses one of 2,049', () => {
        expect(isRecoveryApproveUrl(page(2_048))).toBe(true);
        expect(isRecoveryApproveUrl(page(2_049))).toBe(false);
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

    it.each([
        ['empty', ''],
        ['a path segment that resolves away', '.'],
        ['a path segment that resolves to the parent', '..'],
        ['holding a slash', '0xab/cd'],
        ['holding an encoded slash', '0xab%2Fcd'],
        ['31 bytes', `0x${'ab'.repeat(31)}`],
        ['33 bytes', `0x${'ab'.repeat(33)}`],
        ['without its 0x', 'ab'.repeat(32)],
        ['holding a letter that is not hex', `0x${'ab'.repeat(31)}zz`],
    ])('refuses, with -32602, a request id that is %s, as only 32 bytes of hex is one', (_, id) => {
        expect(() => buildRecoveryApproveLink('https://keys.jaw.id/recover/approve', id)).toThrow(
            expect.objectContaining({ code: -32602 })
        );
    });

    it('keeps the request id as it is given, capitals included', () => {
        const upper = `0x${'AB'.repeat(32)}`;

        expect(buildRecoveryApproveLink('https://keys.jaw.id/recover/approve', upper)).toBe(
            `https://keys.jaw.id/recover/approve/${upper}`
        );
    });

    it.each([
        ['a request id', `https://keys.jaw.id/recover/approve/${ID}`],
        ['a request id and a slash', `https://keys.jaw.id/recover/approve/${ID}/`],
        ['a request id in capitals', `https://keys.jaw.id/recover/approve/0x${'AB'.repeat(32)}`],
    ])('refuses, with -32602, a guardian page whose path already ends with %s: the page, not a link', (_, page) => {
        expect(() => buildRecoveryApproveLink(page, ID)).toThrow(expect.objectContaining({ code: -32602 }));
    });

    it('takes a guardian page whose last path segment is hex of another length', () => {
        expect(buildRecoveryApproveLink(`https://keys.jaw.id/0x${'ab'.repeat(20)}`, ID)).toBe(
            `https://keys.jaw.id/0x${'ab'.repeat(20)}/${ID}`
        );
    });

    it('refuses, with -32602, a link that would be longer than 2,048 characters', () => {
        const start = 'https://keys.jaw.id/';
        const page = `${start}${'a'.repeat(2_048 - start.length)}`;
        expect(isRecoveryApproveUrl(page)).toBe(true);

        expect(() => buildRecoveryApproveLink(page, ID)).toThrow(expect.objectContaining({ code: -32602 }));
    });

    it('builds, for any page it takes and any request id, a link on the same host whose last path segment is the id', () => {
        fc.assert(
            fc.property(fc.webUrl(), fc.uint8Array({ minLength: 32, maxLength: 32 }), (url, bytes) => {
                if (!isRecoveryApproveUrl(url)) return;
                const id = `0x${Buffer.from(bytes).toString('hex')}`;
                const link = buildRecoveryApproveLink(url, id);
                expect(isRecoveryApproveUrl(link)).toBe(true);
                expect(recoveryApproveUrlHost(link)).toBe(recoveryApproveUrlHost(url));
                expect(lastSegment(link)).toBe(id);
            })
        );
    });
});
