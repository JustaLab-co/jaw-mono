import { ChainNotConfiguredError } from '@wagmi/core';
import { describe, expect, it, vi } from 'vitest';

const request = vi.fn();

vi.mock('@jaw.id/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jaw.id/core')>();
  return {
    ...actual,
    JAW: {
      create: () => ({
        provider: { request, on: () => undefined, removeListener: () => undefined },
      }),
    },
  };
});

const { jaw } = await import('./Connector.js');

function makeConnector() {
  const emitter = {
    uid: 'test',
    emit: () => undefined,
    on: () => undefined,
    off: () => undefined,
    once: () => undefined,
    listenerCount: () => 0,
  };
  return jaw({ apiKey: 'test-api-key' })({ emitter, chains: [], transports: {} } as never) as {
    connect: (params?: Record<string, unknown>) => Promise<unknown>;
  };
}

describe('connect() on reconnect when the chain id read fails', () => {
  it('throws ChainNotConfiguredError with the original error as its cause', async () => {
    const original = new Error('eth_chainId failed');
    request.mockImplementation(({ method }: { method: string }) =>
      method === 'eth_chainId' ? Promise.reject(original) : Promise.resolve([])
    );

    const error = await makeConnector()
      .connect({ isReconnecting: true })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ChainNotConfiguredError);
    expect((error as Error).cause).toBe(original);
  });
});
