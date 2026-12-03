import { standardErrors } from '../errors/errors.js';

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
    // The request id goes last in the path, so nothing may follow the path:
    // not even an empty query or fragment, which the parsed URL does not show.
    if (/[?#]/.test(value)) return undefined;
    // The host must read the same before and after parsing: plain ASCII, its
    // labels already in their `xn--` form when it is an internationalized name.
    const written = writtenHost(value);
    if (written === undefined || written.toLowerCase() !== url.hostname) return undefined;
    return url;
}

/**
 * Whether a guardian page URL is one a shared recovery link may point at: an
 * absolute https URL, or http on localhost or 127.0.0.1 for development, with
 * no user name or password, a host written in plain ASCII (an
 * internationalized name in its `xn--` form), so the host a guardian reads in
 * the link is the one it opens, and no query string or fragment, so the
 * request id is the last segment of the path. The one rule for the SDK's
 * `recoveryApproveUrl` preference and for the screens that build or show a
 * guardian link.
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

/**
 * The link a recovery request's guardians open: the guardian page URL with
 * the request id added as the last segment of its path, encoded as one
 * segment. Built with the URL API, so a trailing slash on the page URL does
 * not double, and a character of the id that would end the segment, such as
 * `/`, is escaped. The one way every screen and app builds the link.
 *
 * @param approveUrl - The guardian page: the `recoveryApproveUrl` preference, or the default
 * @param requestId - The request id
 * @returns The link, in the form the browser normalizes it to (`new URL(...).href`)
 * @throws -32602 when `approveUrl` is not one `isRecoveryApproveUrl` accepts, or `requestId` is empty, `.` or `..`
 */
export function buildRecoveryApproveLink(approveUrl: string, requestId: string): string {
    const url = approveUrlOf(approveUrl);
    if (!url) {
        throw standardErrors.rpc.invalidParams({
            message:
                'A guardian page URL must be an absolute https URL (http only on localhost and 127.0.0.1), with no user name or password, a host in plain ASCII, and no query string or fragment',
        });
    }
    // A path segment of `.` or `..` is resolved away, so it can never carry an id.
    if (typeof requestId !== 'string' || requestId === '' || requestId === '.' || requestId === '..') {
        throw standardErrors.rpc.invalidParams({ message: 'A guardian link needs the request id' });
    }
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/${encodeURIComponent(requestId)}`;
    return url.href;
}
