import { RequestArguments } from '../provider/interface.js';

export interface Signer {
    handshake(_: RequestArguments): Promise<void>;
    request<T>(_: RequestArguments): Promise<T>;
    /** Clears the session this signer holds: its stored account, signer type and keys. */
    cleanup: () => Promise<void>;
    /** Ends the session on disconnect: what `cleanup` clears, and every screen still up. */
    disconnect?: () => Promise<void>;
    /**
     * After a request served with no session and no handshake (a recovery start): releases what
     * that request left in this signer, and never the stored session, which another tab of the
     * same app may be using.
     */
    releaseSessionless?: () => Promise<void>;
}
