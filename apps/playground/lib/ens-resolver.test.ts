import { afterEach, describe, expect, it, vi } from 'vitest';
import { isLikelyEnsName, resolveEnsToAddress, resolveEnsToAddresses, reverseResolveEnsName } from './ens-resolver';

const RPC_URL = 'https://rpc.example.com';
const MAINNET = 1;
const BASE = 8453;
const MAINNET_COIN = 60;
const BASE_COIN = 2147483648 + BASE;
const ALICE = '0x1111111111111111111111111111111111111111';
const BOB = '0x2222222222222222222222222222222222222222';
const READ_ERROR = 'The address could not be read';

/** One name in the answer of the resolve API, with an address per coin type. */
function entry(ens: string, addresses: Record<number, string> = {}, addressError?: string) {
  return {
    ens,
    records: { addresses: Object.entries(addresses).map(([id, value]) => ({ id: Number(id), name: 'coin', value })) },
    ...(addressError && { addressError }),
  };
}

function answerWith(data: unknown, error: string | null = null) {
  const body = { statusCode: 200, result: { data, error } };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(body))));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('isLikelyEnsName', () => {
  it('takes any text that is not a hex address as a name', () => {
    expect(isLikelyEnsName('alice.eth')).toBe(true);
    expect(isLikelyEnsName(ALICE)).toBe(false);
    expect(isLikelyEnsName('')).toBe(false);
  });
});

describe('resolveEnsToAddress', () => {
  it('says that the read failed when the answer has addressError and no address', async () => {
    answerWith(entry('alice.eth', {}, READ_ERROR));
    await expect(resolveEnsToAddress('alice.eth', MAINNET, RPC_URL)).rejects.toThrow(
      /^Failed to resolve alice\.eth: The address could not be read$/
    );
  });

  it('does not return the address of another chain when the read failed', async () => {
    answerWith(entry('alice.eth', { [BASE_COIN]: BOB }, READ_ERROR));
    await expect(resolveEnsToAddress('alice.eth', MAINNET, RPC_URL)).rejects.toThrow(
      /^Failed to resolve alice\.eth: The address could not be read$/
    );
  });

  it('says that there is no address on another chain, which addressError does not cover', async () => {
    answerWith(entry('alice.eth', {}, READ_ERROR));
    await expect(resolveEnsToAddress('alice.eth', BASE, RPC_URL)).rejects.toThrow(
      /^No address found for chain 8453 on ENS name alice\.eth$/
    );
  });

  it('returns the address of another chain when only the mainnet read failed', async () => {
    answerWith(entry('alice.eth', { [BASE_COIN]: ALICE }, READ_ERROR));
    await expect(resolveEnsToAddress('alice.eth', BASE, RPC_URL)).resolves.toBe(ALICE);
  });

  it('says that there is no address when the name has none', async () => {
    answerWith(entry('alice.eth', { [BASE_COIN]: BOB }));
    await expect(resolveEnsToAddress('alice.eth', MAINNET, RPC_URL)).rejects.toThrow(
      /^No address found for chain 1 on ENS name alice\.eth$/
    );
  });

  it('returns the address of the chain when the answer has no addressError', async () => {
    answerWith(entry('alice.eth', { [BASE_COIN]: BOB, [MAINNET_COIN]: ALICE }));
    await expect(resolveEnsToAddress('alice.eth', MAINNET, RPC_URL)).resolves.toBe(ALICE);
  });

  it('says that there is no address when the answer has no data', async () => {
    answerWith(null);
    await expect(resolveEnsToAddress('alice.eth', MAINNET, RPC_URL)).rejects.toThrow(
      /^No address found for chain 1 on ENS name alice\.eth$/
    );
  });

  it('gives the reason when the request does not reach the API', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connection refused')));
    await expect(resolveEnsToAddress('alice.eth', MAINNET, RPC_URL)).rejects.toThrow(
      /^Failed to resolve alice\.eth: connection refused$/
    );
  });

  it('gives the status when the API answers with an HTTP error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 502 })));
    await expect(resolveEnsToAddress('alice.eth', MAINNET, RPC_URL)).rejects.toThrow(
      /^Failed to resolve alice\.eth: HTTP 502$/
    );
  });

  it('gives the error of the answer when the whole request failed', async () => {
    answerWith(null, 'invalid name');
    await expect(resolveEnsToAddress('alice.eth', MAINNET, RPC_URL)).rejects.toThrow(
      /^Failed to resolve alice\.eth: invalid name$/
    );
  });

  it('asks for the RPC URL when it is missing', async () => {
    await expect(resolveEnsToAddress('alice.eth', MAINNET, '')).rejects.toThrow('NEXT_PUBLIC_RPC_URL');
  });
});

describe('resolveEnsToAddresses', () => {
  it('names the entry that came back as null', async () => {
    answerWith([entry('alice.eth', { [MAINNET_COIN]: ALICE }), null]);
    await expect(resolveEnsToAddresses(['alice.eth', 'bob.eth'], MAINNET, RPC_URL)).rejects.toThrow(
      /^Failed to resolve bob\.eth: no records returned$/
    );
  });

  it('names the entry that has addressError and no address', async () => {
    answerWith([entry('alice.eth', { [MAINNET_COIN]: ALICE }), entry('bob.eth', {}, READ_ERROR)]);
    await expect(resolveEnsToAddresses(['alice.eth', 'bob.eth'], MAINNET, RPC_URL)).rejects.toThrow(
      /^Failed to resolve bob\.eth: The address could not be read$/
    );
  });

  it('returns the addresses in the order of the names', async () => {
    answerWith([entry('alice.eth', { [MAINNET_COIN]: ALICE }), entry('bob.eth', { [MAINNET_COIN]: BOB })]);
    await expect(resolveEnsToAddresses(['alice.eth', 'bob.eth'], MAINNET, RPC_URL)).resolves.toEqual([ALICE, BOB]);
  });

  it('resolves a list of one name', async () => {
    answerWith(entry('alice.eth', { [MAINNET_COIN]: ALICE }));
    await expect(resolveEnsToAddresses(['alice.eth'], MAINNET, RPC_URL)).resolves.toEqual([ALICE]);
  });

  it('returns nothing for an empty list', async () => {
    await expect(resolveEnsToAddresses([], MAINNET, RPC_URL)).resolves.toEqual([]);
  });

  it('fails when the answer has fewer entries than names', async () => {
    answerWith([entry('alice.eth', { [MAINNET_COIN]: ALICE })]);
    await expect(resolveEnsToAddresses(['alice.eth', 'bob.eth'], MAINNET, RPC_URL)).rejects.toThrow(
      /^Failed to resolve alice\.eth, bob\.eth: expected 2 entries, got 1$/
    );
  });

  it('asks for the RPC URL when it is missing', async () => {
    await expect(resolveEnsToAddresses(['alice.eth', 'bob.eth'], MAINNET, '')).rejects.toThrow('NEXT_PUBLIC_RPC_URL');
  });
});

describe('reverseResolveEnsName', () => {
  it('returns the name of the address', async () => {
    answerWith({ address: ALICE, name: 'alice.eth', coinType: MAINNET_COIN });
    await expect(reverseResolveEnsName(ALICE, MAINNET, RPC_URL)).resolves.toBe('alice.eth');
  });

  it('returns null when the address has no name', async () => {
    answerWith({ address: ALICE, name: null, coinType: MAINNET_COIN });
    await expect(reverseResolveEnsName(ALICE, MAINNET, RPC_URL)).resolves.toBeNull();
  });

  it('returns null when the lookup fails', async () => {
    answerWith(null, 'lookup failed');
    await expect(reverseResolveEnsName(ALICE, MAINNET, RPC_URL)).resolves.toBeNull();

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 502 })));
    await expect(reverseResolveEnsName(ALICE, MAINNET, RPC_URL)).resolves.toBeNull();

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connection refused')));
    await expect(reverseResolveEnsName(ALICE, MAINNET, RPC_URL)).resolves.toBeNull();
  });

  it('returns null without an RPC URL', async () => {
    await expect(reverseResolveEnsName(ALICE, MAINNET, '')).resolves.toBeNull();
  });
});
