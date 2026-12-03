/** The hosts plain http is accepted on, for development. */
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1']);

/**
 * The host of an absolute URL as it is written, before any normalization: what
 * comes after `scheme://` and before the path, the query or the fragment,
 * without a user name, a password or a port. Undefined when the value has no
 * such part.
 */
function writtenHost(value: string): string | undefined {
    const authority = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#\\]*)/.exec(value)?.[1];
    if (authority === undefined) return undefined;
    const hostAndPort = authority.slice(authority.lastIndexOf('@') + 1);
    return hostAndPort.startsWith('[')
        ? hostAndPort.slice(0, hostAndPort.indexOf(']') + 1)
        : hostAndPort.replace(/:\d*$/, '');
}

/**
 * The guardian page URL, parsed, when a shared recovery link may point at it;
 * otherwise undefined. See `isRecoveryApproveUrl` for the rule.
 */
function approveUrlOf(value: unknown): URL | undefined {
    if (typeof value !== 'string') return undefined;
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return undefined;
    }
    const secure = url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname));
    if (!secure || url.username !== '' || url.password !== '') return undefined;
    // The host must read the same before and after parsing: plain ASCII, its
    // labels already in their `xn--` form when it is an internationalized name.
    const written = writtenHost(value);
    if (written === undefined || written.toLowerCase() !== url.hostname) return undefined;
    return url;
}

/**
 * Whether a guardian page URL is one a shared recovery link may point at: an
 * absolute https URL, or http on localhost or 127.0.0.1 for development, with
 * no user name or password, and a host written in plain ASCII (an
 * internationalized name in its `xn--` form), so the host a guardian reads in
 * the link is the one it opens. The one rule for the SDK's `recoveryApproveUrl`
 * preference and for the screens that build or show a guardian link.
 */
export function isRecoveryApproveUrl(value: unknown): value is string {
    return approveUrlOf(value) !== undefined;
}

/**
 * The host of a guardian page URL as a screen shows it: its ASCII form, with
 * the port when it has one. Undefined for a URL `isRecoveryApproveUrl` refuses.
 */
export function recoveryApproveUrlHost(value: unknown): string | undefined {
    return approveUrlOf(value)?.host;
}
