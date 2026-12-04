// ENS names to addresses through the JustaName resolve endpoint, which the recovery start screen
// uses to find an account by its name: the address picked is the one the name holds for the
// chain's ENSIP-11 coin type (60 on mainnet), and every way the lookup fails is an error that names
// the names, never an address. `fetch` is the network edge, faked here.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { resolveEnsToAddress, resolveEnsToAddresses } from './ensResolve';

const RPC = 'https://mainnet.example/rpc?key=1';
const ALICE = '0x1111111111111111111111111111111111111111';
const ALICE_BASE = '0x2222222222222222222222222222222222222222';
const BOB_BASE = '0x3333333333333333333333333333333333333333';

/** ENSIP-11 coin type of a chain other than mainnet. */
const coinOf = (chainId: number) => 2_147_483_648 + chainId;

const entry = (ens: string, addresses: Array<[number, string]>) => ({
  ens,
  records: { addresses: addresses.map(([id, value]) => ({ id, name: `coin-${id}`, value })) },
});

let fetchMock: ReturnType<typeof vi.fn>;
/** Answers the next request with `body` under HTTP `status`. */
function answer(body: unknown, status = 200) {
  fetchMock.mockResolvedValueOnce({ ok: status >= 200 && status < 300, status, json: async () => body });
}
const requested = () => new URL(fetchMock.mock.calls[0][0] as string);

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resolveEnsToAddress', () => {
  it('asks the resolve endpoint for the name through the mainnet RPC it is given', async () => {
    answer({ statusCode: 200, result: { data: entry('alice.eth', [[60, ALICE]]), error: null } });
    await resolveEnsToAddress('alice.eth', 1, RPC);

    const url = requested();
    expect(`${url.origin}${url.pathname}`).toBe('https://api.justaname.id/ens/v2/resolve');
    expect(url.searchParams.getAll('ens')).toEqual(['alice.eth']);
    expect(url.searchParams.get('rpcUrl')).toBe(RPC);
  });

  it('gives the address the name holds for mainnet under coin type 60', async () => {
    answer({
      statusCode: 200,
      result: {
        data: entry('alice.eth', [
          [coinOf(8453), ALICE_BASE],
          [60, ALICE],
        ]),
        error: null,
      },
    });

    await expect(resolveEnsToAddress('alice.eth', 1, RPC)).resolves.toBe(ALICE);
  });

  it('gives the address the name holds for another chain under its ENSIP-11 coin type', async () => {
    answer({
      statusCode: 200,
      result: {
        data: entry('alice.eth', [
          [60, ALICE],
          [coinOf(8453), ALICE_BASE],
        ]),
        error: null,
      },
    });

    await expect(resolveEnsToAddress('alice.eth', 8453, RPC)).resolves.toBe(ALICE_BASE);
  });

  it('takes the first entry when the endpoint answers with a list', async () => {
    answer({
      statusCode: 200,
      result: { data: [entry('alice.eth', [[60, ALICE]]), entry('alice.eth', [[60, BOB_BASE]])], error: null },
    });

    await expect(resolveEnsToAddress('alice.eth', 1, RPC)).resolves.toBe(ALICE);
  });

  it('refuses a name that holds no address for the chain', async () => {
    answer({ statusCode: 200, result: { data: entry('alice.eth', [[60, ALICE]]), error: null } });

    await expect(resolveEnsToAddress('alice.eth', 8453, RPC)).rejects.toThrow(
      'No address found for chain 8453 on ENS name alice.eth'
    );
  });

  it('refuses a name with no address records at all', async () => {
    answer({ statusCode: 200, result: { data: { ens: 'alice.eth', records: {} }, error: null } });

    await expect(resolveEnsToAddress('alice.eth', 1, RPC)).rejects.toThrow(
      'No address found for chain 1 on ENS name alice.eth'
    );
  });

  it('refuses a name the endpoint has nothing for', async () => {
    answer({ statusCode: 200, result: { data: null, error: null } });

    await expect(resolveEnsToAddress('nobody.eth', 1, RPC)).rejects.toThrow(
      'No address found for chain 1 on ENS name nobody.eth'
    );
  });

  it('says what the endpoint answered when it refuses the lookup', async () => {
    answer({ statusCode: 200, result: { data: null, error: 'name not found' } });

    await expect(resolveEnsToAddress('nobody.eth', 1, RPC)).rejects.toThrow(
      'Failed to resolve nobody.eth: name not found'
    );
  });

  it('says which HTTP status the endpoint answered with', async () => {
    answer({}, 503);

    await expect(resolveEnsToAddress('alice.eth', 1, RPC)).rejects.toThrow('Failed to resolve alice.eth: HTTP 503');
  });

  it('says the lookup failed when the endpoint could not be reached', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await expect(resolveEnsToAddress('alice.eth', 1, RPC)).rejects.toThrow(
      'Failed to resolve alice.eth: Failed to fetch'
    );
  });

  it('asks nothing without an RPC to resolve through', async () => {
    await expect(resolveEnsToAddress('alice.eth', 1, '')).rejects.toThrow(
      'No RPC URL is configured: cannot resolve ENS names.'
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('resolveEnsToAddresses', () => {
  it('asks nothing for no names', async () => {
    await expect(resolveEnsToAddresses([], 1, RPC)).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('resolves one name as resolveEnsToAddress does', async () => {
    answer({ statusCode: 200, result: { data: entry('alice.eth', [[coinOf(8453), ALICE_BASE]]), error: null } });

    await expect(resolveEnsToAddresses(['alice.eth'], 8453, RPC)).resolves.toEqual([ALICE_BASE]);
  });

  it('resolves several names in one request, each to its own address, in the order given', async () => {
    answer({
      statusCode: 200,
      result: {
        data: [entry('alice.eth', [[coinOf(8453), ALICE_BASE]]), entry('bob.eth', [[coinOf(8453), BOB_BASE]])],
        error: null,
      },
    });

    await expect(resolveEnsToAddresses(['alice.eth', 'bob.eth'], 8453, RPC)).resolves.toEqual([ALICE_BASE, BOB_BASE]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(requested().searchParams.getAll('ens')).toEqual(['alice.eth', 'bob.eth']);
    expect(requested().searchParams.get('rpcUrl')).toBe(RPC);
  });

  it('refuses an answer that does not hold one entry per name', async () => {
    answer({ statusCode: 200, result: { data: [entry('alice.eth', [[60, ALICE]])], error: null } });

    await expect(resolveEnsToAddresses(['alice.eth', 'bob.eth'], 1, RPC)).rejects.toThrow(
      'Failed to resolve alice.eth, bob.eth: expected 2 entries, got 1'
    );
  });

  it('refuses the whole list when one name holds no address for the chain', async () => {
    answer({
      statusCode: 200,
      result: { data: [entry('alice.eth', [[60, ALICE]]), entry('bob.eth', [[coinOf(8453), BOB_BASE]])], error: null },
    });

    await expect(resolveEnsToAddresses(['alice.eth', 'bob.eth'], 1, RPC)).rejects.toThrow(
      'No address found for chain 1 on ENS name bob.eth'
    );
  });

  it('names every name when the lookup fails', async () => {
    answer({}, 500);

    await expect(resolveEnsToAddresses(['alice.eth', 'bob.eth'], 1, RPC)).rejects.toThrow(
      'Failed to resolve alice.eth, bob.eth: HTTP 500'
    );
  });

  it('asks nothing for several names without an RPC to resolve through', async () => {
    await expect(resolveEnsToAddresses(['alice.eth', 'bob.eth'], 1, '')).rejects.toThrow(
      'No RPC URL is configured: cannot resolve ENS names.'
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
