// Spending from a private account in keys: what is checked before anything is
// shown, how the note and the fee are picked, and that nothing is proven or sent
// when the relayer's fee is above what the user saw. The chain and relayer reads
// are stubbed; the planning and the checks are the real ones.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PoolSession } from '@0xbow/privacy-pools-v2-sdk';
import type { PublicClient } from 'viem';

const sdk = vi.hoisted(() => ({
  assetConfig: vi.fn(),
  nullifyingKeyHash: vi.fn(),
  viewingKey: vi.fn(),
  withdrawalQuote: vi.fn(),
}));
vi.mock('@0xbow/privacy-pools-v2-sdk', async (importActual) => {
  const actual = await importActual<typeof import('@0xbow/privacy-pools-v2-sdk')>();
  return {
    ...actual,
    createEvmEntrypointInteractor: () => ({ getAssetConfig: sdk.assetConfig }),
    createEvmKeystoreInteractor: () => ({
      getNullifyingKeyHash: sdk.nullifyingKeyHash,
      getViewingKey: sdk.viewingKey,
    }),
    RelayerInteractor: class {
      getWithdrawalQuote = sdk.withdrawalQuote;
    },
  };
});

const {
  CheckedCircuitArtifacts,
  SpendError,
  isRegistered,
  planSpend,
  privacyPoolsClient,
  readToken,
  resolveTransferRecipient,
  sendTransfer,
  sendWithdrawal,
  spendableNotes,
} = await import('./privacy-spend');
const { NoteStatus } = await import('@0xbow/privacy-pools-v2-sdk');
const { CIRCUITS_BASE_URL, PRIVACY_POOLS } = await import('./privacy-pools');

const OWNER = '0xD413CC41024B17c1DA4123292dA650CF5cD6056b';
const FRIEND = '0xc80800000000000000000000000000000000002d';
const BNB = PRIVACY_POOLS.nativeToken;
const USDT = '0x55d398326f99059fF775485246999027B3197955';
const KEY = `0x${'ab'.repeat(32)}` as const;
const BNB_INFO = { address: BNB, symbol: 'BNB', decimals: 18, native: true };

const note = (value: bigint, status: string = NoteStatus.ACTIVE, tokenId: string = BNB, commitment = `0x${value}`) => ({
  value: `0x${value.toString(16)}`,
  status,
  tokenId,
  commitment,
  label: `0xlabel${value}`,
});

function fakeSession(notes: ReturnType<typeof note>[], overrides: Partial<PoolSession> = {}): PoolSession {
  return {
    exportAccount: vi.fn(async () => ({ notes })),
    prepareTransfer: vi.fn(),
    relayTransfer: vi.fn(),
    relayWithdraw: vi.fn(),
    ...overrides,
  } as unknown as PoolSession;
}

let quotedFee = 100n;
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  if (url.includes('/v1/quote/')) {
    return new Response(JSON.stringify({ feeAmount: quotedFee.toString() }), { status: 200 });
  }
  throw new Error(`unexpected fetch ${url} ${init?.method}`);
});

beforeEach(() => {
  quotedFee = 100n;
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  for (const f of Object.values(sdk)) f.mockReset();
});

afterEach(() => vi.unstubAllGlobals());

describe('readToken', () => {
  const client = (symbol: string, decimals: number) =>
    ({
      readContract: vi.fn(async ({ functionName }: { functionName: string }) =>
        functionName === 'symbol' ? symbol : decimals
      ),
    }) as unknown as PublicClient;

  it('names BNB without reading a contract', async () => {
    sdk.assetConfig.mockResolvedValue({ enabled: true });
    const c = client('X', 1);
    expect(await readToken(c, BNB)).toEqual(BNB_INFO);
    expect(c.readContract).not.toHaveBeenCalled();
  });

  it("reads an ERC-20's symbol and decimals", async () => {
    sdk.assetConfig.mockResolvedValue({ enabled: true });
    expect(await readToken(client('USDT', 18), USDT)).toEqual({
      address: USDT,
      symbol: 'USDT',
      decimals: 18,
      native: false,
    });
  });

  it('refuses a token the pool does not take, with -32602', async () => {
    sdk.assetConfig.mockResolvedValue({ enabled: false });
    await expect(readToken(client('DOGE', 8), USDT)).rejects.toMatchObject({ name: 'SpendError', code: -32602 });
  });
});

describe('resolveTransferRecipient', () => {
  const client = {} as PublicClient;
  const registered = (yes: boolean) => {
    sdk.nullifyingKeyHash.mockResolvedValue(yes ? '0x1' : '0x0');
    sdk.viewingKey.mockResolvedValue(yes ? '0x2' : '0x0');
  };

  it('refuses a transfer to the paying account itself', async () => {
    await expect(resolveTransferRecipient(client, OWNER, { address: OWNER })).rejects.toMatchObject({ code: -32602 });
  });

  it('pays a registered recipient with its on-chain key, even when the app sent another key', async () => {
    registered(true);
    expect(await resolveTransferRecipient(client, OWNER, { address: FRIEND, viewingPublicKey: KEY })).toEqual({
      address: '0xC80800000000000000000000000000000000002D',
      registered: true,
    });
  });

  it('pays an unregistered recipient with the key from its receive code', async () => {
    registered(false);
    expect(await resolveTransferRecipient(client, OWNER, { address: FRIEND, viewingPublicKey: KEY })).toMatchObject({
      viewingPublicKey: KEY,
      registered: false,
    });
  });

  it('refuses an unregistered recipient without a key', async () => {
    registered(false);
    await expect(resolveTransferRecipient(client, OWNER, { address: FRIEND })).rejects.toMatchObject({ code: -32602 });
  });

  it('needs both the auth policy and the viewing key to count as registered', async () => {
    sdk.nullifyingKeyHash.mockResolvedValue('0x1');
    sdk.viewingKey.mockResolvedValue('0x0');
    expect(await isRegistered(client, FRIEND)).toBe(false);
  });
});

describe('planSpend', () => {
  it('spends the largest approved note of the token, through the two-output circuit for a transfer', async () => {
    const session = fakeSession([
      note(5_000n),
      note(9_000n, NoteStatus.ACTIVE, BNB, '0xbig'),
      note(50_000n, NoteStatus.PENDING),
      note(80_000n, NoteStatus.ACTIVE, USDT),
    ]);
    const plan = await planSpend(session, { kind: 'transfer', token: BNB, amount: 1_000n }, BNB_INFO);
    expect(plan).toEqual({
      kind: 'transfer',
      token: BNB,
      amount: 1_000n,
      inputCommitments: ['0xbig'],
      inputTotal: 9_000n,
      // The relayer's 100, plus 10%, as "up to".
      maxFee: 110n,
      circuit: 'transact_1x2',
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${PRIVACY_POOLS.relayer.url}/v1/quote/evm/56/transfer`);
    expect(JSON.parse(String(init?.body))).toEqual({ asset: BNB, commit: false, inputs: 1, outputs: 2 });
  });

  it('quotes a withdrawal for its recipient and amount, through the one-output circuit', async () => {
    const plan = await planSpend(
      fakeSession([note(9_000n)]),
      { kind: 'withdraw', token: BNB, amount: 1_000n, to: FRIEND },
      BNB_INFO
    );
    expect(plan.circuit).toBe('transact_1x1');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/receive');
    expect(JSON.parse(String(init?.body))).toMatchObject({ recipient: FRIEND, amount: '1000', outputs: 1 });
  });

  it('rounds the fee margin up', async () => {
    quotedFee = 101n;
    const plan = await planSpend(fakeSession([note(9_000n)]), { kind: 'transfer', token: BNB, amount: 1n }, BNB_INFO);
    // 101 + ceil(10.1).
    expect(plan.maxFee).toBe(112n);
  });

  it.each([
    ['no approved notes', [note(9_000n, NoteStatus.PENDING)], 1_000n, /No approved BNB/],
    ['less than the amount in total', [note(500n), note(400n)], 1_000n, /More than your approved BNB/],
    ['the amount only across several notes', [note(600n), note(600n)], 1_000n, /split across several deposits/],
    ['no room for the fee', [note(1_050n)], 1_000n, /Not enough left for the relayer fee/],
  ])('refuses %s with -32000', async (_what, notes, amount, message) => {
    await expect(
      planSpend(fakeSession(notes), { kind: 'transfer', token: BNB, amount }, BNB_INFO)
    ).rejects.toMatchObject({ code: -32000, message: expect.stringMatching(message) });
  });

  it('fails plainly when the relayer does not quote', async () => {
    fetchMock.mockResolvedValueOnce(new Response('down', { status: 503 }));
    await expect(
      planSpend(fakeSession([note(9_000n)]), { kind: 'transfer', token: BNB, amount: 1n }, BNB_INFO)
    ).rejects.toThrow(/did not quote a fee \(503\)/);
  });

  it('refuses an unreadable fee', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ feeAmount: '1e3' }), { status: 200 }));
    await expect(
      planSpend(fakeSession([note(9_000n)]), { kind: 'transfer', token: BNB, amount: 1n }, BNB_INFO)
    ).rejects.toThrow(/unreadable fee/);
  });

  it('sorts equal notes stably', async () => {
    expect(
      (
        await spendableNotes(
          fakeSession([note(1n, NoteStatus.ACTIVE, BNB, '0xa'), note(1n, NoteStatus.ACTIVE, BNB, '0xb')]),
          BNB
        )
      ).length
    ).toBe(2);
  });
});

const PLAN = {
  kind: 'transfer' as const,
  token: BNB,
  amount: 1_000n,
  inputCommitments: ['0xnote' as const],
  inputTotal: 9_000n,
  maxFee: 110n,
  circuit: 'transact_1x2' as const,
};

describe('sendTransfer', () => {
  const option = (fee: bigint, asset: string = BNB, relayer: string = PRIVACY_POOLS.relayer.address) => ({
    selectedQuote: {
      relayerInfo: { address: relayer },
      quote: { feeCommitment: { asset, feeAmount: fee.toString() } },
    },
  });

  it('proves, then relays, when the committed fee is within what was shown', async () => {
    const session = fakeSession([], {
      prepareTransfer: vi.fn(async () => ({ relayOptions: [option(108n)] })),
      relayTransfer: vi.fn(async () => ({
        txReceipt: { status: true, txHash: '0xhash' },
        spentNullifiersConfirmed: true,
      })),
    } as Partial<PoolSession>);
    const steps: string[] = [];
    const result = await sendTransfer(session, PLAN, { address: FRIEND }, (s) => steps.push(s));
    expect(result).toEqual({ transactionHash: '0xhash', fee: 108n });
    expect(steps).toEqual(['proving', 'relaying']);
    expect(session.prepareTransfer).toHaveBeenCalledWith({
      inputCommitments: ['0xnote'],
      amount: '0x3e8',
      tokenId: BNB,
      recipientDiscoveryData: { evmAddress: FRIEND },
    });
  });

  it("encrypts to an unregistered recipient's key, with note secrets bound to its address", async () => {
    const session = fakeSession([], {
      prepareTransfer: vi.fn(async () => ({ relayOptions: [option(100n)] })),
      relayTransfer: vi.fn(async () => ({ txReceipt: { status: true, txHash: '0xhash' } })),
    } as Partial<PoolSession>);
    await sendTransfer(session, PLAN, { address: FRIEND, viewingPublicKey: KEY }, () => undefined);
    const sent = vi.mocked(session.prepareTransfer).mock.calls[0][0] as unknown as {
      recipientDiscoveryData: { publicViewingKey: string; noteSecretsMap: Map<string, string> };
    };
    expect(sent.recipientDiscoveryData.publicViewingKey).toBe(KEY);
    expect(sent.recipientDiscoveryData.noteSecretsMap.size).toBe(1);
  });

  it('stops before relaying when the committed fee is above what was shown', async () => {
    const session = fakeSession([], {
      prepareTransfer: vi.fn(async () => ({ relayOptions: [option(111n)] })),
    } as Partial<PoolSession>);
    await expect(sendTransfer(session, PLAN, { address: FRIEND }, () => undefined)).rejects.toMatchObject({
      name: 'SpendError',
      code: -32003,
    });
    expect(session.relayTransfer).not.toHaveBeenCalled();
  });

  it.each([
    ['a fee in another token', [option(100n, USDT)], /another token/],
    ["no quote from 0xbow's relayer", [option(100n, BNB, FRIEND)], /did not quote this transfer/],
  ])('refuses %s', async (_what, relayOptions, message) => {
    const session = fakeSession([], {
      prepareTransfer: vi.fn(async () => ({ relayOptions })),
    } as Partial<PoolSession>);
    await expect(sendTransfer(session, PLAN, { address: FRIEND }, () => undefined)).rejects.toThrow(message);
    expect(session.relayTransfer).not.toHaveBeenCalled();
  });

  it.each([
    ['reverted', { txReceipt: { status: false, txHash: '0x1' } }, /reverted/],
    [
      'not this transfer',
      { txReceipt: { status: true, txHash: '0x1' }, spentNullifiersConfirmed: false },
      /isn't this transfer/,
    ],
  ])('reports a relayed transaction that %s', async (_what, relayed, message) => {
    const session = fakeSession([], {
      prepareTransfer: vi.fn(async () => ({ relayOptions: [option(100n)] })),
      relayTransfer: vi.fn(async () => relayed),
    } as Partial<PoolSession>);
    await expect(sendTransfer(session, PLAN, { address: FRIEND }, () => undefined)).rejects.toThrow(message);
  });
});

describe('sendWithdrawal', () => {
  const WITHDRAW = { ...PLAN, kind: 'withdraw' as const, circuit: 'transact_1x1' as const };
  const quote = (fee: bigint, asset: string = BNB, recipient: string = FRIEND) => ({
    feeAmount: fee.toString(),
    feeCommitment: { asset, recipient },
  });

  it('commits the relayer to the recipient and amount, then proves and relays', async () => {
    sdk.withdrawalQuote.mockResolvedValue(quote(105n));
    const session = fakeSession([], {
      relayWithdraw: vi.fn(async () => ({ status: true, txHash: '0xout' })),
    } as Partial<PoolSession>);
    expect(await sendWithdrawal(session, WITHDRAW, FRIEND, () => undefined)).toEqual({
      transactionHash: '0xout',
      fee: 105n,
    });
    expect(sdk.withdrawalQuote.mock.calls[0][1]).toMatchObject({
      commit: true,
      recipient: FRIEND,
      amount: '1000',
      inputs: 1,
      outputs: 1,
    });
    expect(session.relayWithdraw).toHaveBeenCalledWith(
      expect.objectContaining({ inputCommitments: ['0xnote'], amount: '0x3e8', recipientAddress: FRIEND })
    );
  });

  it.each([
    ['a fee above what was shown', quote(111n), { code: -32003 }],
    ['a fee in another token', quote(100n, USDT), { message: expect.stringMatching(/another token/) }],
    ['another recipient', quote(100n, BNB, OWNER), { message: expect.stringMatching(/different recipient/) }],
  ])('stops before proving on %s', async (_what, q, error) => {
    sdk.withdrawalQuote.mockResolvedValue(q);
    const session = fakeSession([]);
    await expect(sendWithdrawal(session, WITHDRAW, FRIEND, () => undefined)).rejects.toMatchObject(error);
    expect(session.relayWithdraw).not.toHaveBeenCalled();
  });

  it('reports a reverted withdrawal', async () => {
    sdk.withdrawalQuote.mockResolvedValue(quote(100n));
    const session = fakeSession([], {
      relayWithdraw: vi.fn(async () => ({ status: false, txHash: '0x1' })),
    } as Partial<PoolSession>);
    await expect(sendWithdrawal(session, WITHDRAW, FRIEND, () => undefined)).rejects.toThrow(/reverted/);
  });
});

describe('CheckedCircuitArtifacts', () => {
  const vkeyPath = join(__dirname, '../../public', CIRCUITS_BASE_URL, 'transact_1x1/groth16_vkey.json');

  it('loads a served file that matches the SDK pin', async () => {
    const bytes = readFileSync(vkeyPath);
    fetchMock.mockResolvedValueOnce(new Response(bytes, { status: 200 }));
    const loaded = await new CheckedCircuitArtifacts(CIRCUITS_BASE_URL).getVerificationKey('transact_1x1');
    expect(Buffer.from(loaded).equals(bytes)).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(`${CIRCUITS_BASE_URL}/transact_1x1/groth16_vkey.json`);
  });

  it('refuses a file that does not match its pin, such as an LFS pointer', async () => {
    fetchMock.mockResolvedValueOnce(new Response('version https://git-lfs.github.com/spec/v1', { status: 200 }));
    await expect(new CheckedCircuitArtifacts(CIRCUITS_BASE_URL).getProvingKey('transact_1x1')).rejects.toThrow(
      /does not match its pin/
    );
  });

  it('refuses a circuit keys does not serve, without fetching', async () => {
    await expect(new CheckedCircuitArtifacts(CIRCUITS_BASE_URL).getWasm('transact_2x2')).rejects.toThrow(
      /does not serve/
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports a file that is missing', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
    await expect(new CheckedCircuitArtifacts(CIRCUITS_BASE_URL).getWasm('transact_1x2')).rejects.toThrow(/\(404\)/);
  });
});

describe('privacyPoolsClient', () => {
  it('reads BNB Chain', () => {
    expect(privacyPoolsClient('https://rpc.test').chain?.id).toBe(56);
  });
});

it('SpendError carries its code', () => {
  expect(new SpendError('x', 4100)).toMatchObject({ name: 'SpendError', code: 4100, message: 'x' });
});
