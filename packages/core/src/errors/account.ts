/** An account's record has a version this SDK does not know. */
export class UnsupportedAccountVersionError extends Error {
    constructor(public readonly version: number) {
        super(`This account uses contract version ${version}, which this version of JAW cannot use. Update to use it.`);
        this.name = 'UnsupportedAccountVersionError';
    }
}
