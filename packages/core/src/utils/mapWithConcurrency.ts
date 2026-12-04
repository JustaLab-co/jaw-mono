/**
 * `map` over `items` with at most `limit` calls in flight at once. The results
 * come back in the order of `items`; the first call that rejects rejects the
 * whole, and no call starts after it.
 * @internal
 */
export async function mapWithConcurrency<T, R>(
    items: readonly T[],
    limit: number,
    map: (item: T, index: number) => Promise<R>
): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    let failed = false;
    const worker = async () => {
        while (!failed && next < items.length) {
            const index = next++;
            try {
                results[index] = await map(items[index], index);
            } catch (error) {
                failed = true;
                throw error;
            }
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
    return results;
}
