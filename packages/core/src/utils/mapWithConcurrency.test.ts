import { describe, expect, it } from 'vitest';
import { mapWithConcurrency } from './mapWithConcurrency.js';

/** A promise and the hand that settles it. */
function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('mapWithConcurrency', () => {
    it('answers in the order of the items, whatever order the calls settle in', async () => {
        const result = await mapWithConcurrency([30, 10, 20], 2, async (ms, i) => {
            await new Promise((resolve) => setTimeout(resolve, ms));
            return `${i}:${ms}`;
        });

        expect(result).toEqual(['0:30', '1:10', '2:20']);
    });

    it('never has more calls in flight than the limit', async () => {
        let inFlight = 0;
        let most = 0;

        await mapWithConcurrency(
            Array.from({ length: 12 }, (_, i) => i),
            3,
            async () => {
                inFlight++;
                most = Math.max(most, inFlight);
                await new Promise((resolve) => setTimeout(resolve, 1));
                inFlight--;
            }
        );

        expect(most).toBe(3);
    });

    it('rejects with the first failure, and starts no call after it', async () => {
        const first = deferred<number>();
        const started: number[] = [];

        const run = mapWithConcurrency([0, 1, 2, 3], 1, async (item) => {
            started.push(item);
            if (item === 0) return await first.promise;
            return item;
        });
        first.reject(new Error('down'));

        await expect(run).rejects.toThrow('down');
        expect(started).toEqual([0]);
    });

    it('answers an empty list with an empty list', async () => {
        expect(await mapWithConcurrency([], 4, async () => 1)).toEqual([]);
    });
});
