import { RequestArguments } from '../provider/interface.js';

export interface Signer {
    handshake(_: RequestArguments): Promise<void>;
    request<T>(_: RequestArguments): Promise<T>;
    cleanup: (options?: { keepOpenRequests?: boolean }) => Promise<void>;
}
