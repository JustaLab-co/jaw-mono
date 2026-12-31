import { beforeEach, describe, expect, it, vi } from 'vitest';
import { zeroAddress } from 'viem';
import { fetchTokenQuotes, handleGetAssetsRequest, type TokenQuote } from '@jaw.id/core';
import { fetchTokenBalance } from './tokenBalance';
import { loadFeeTokenOptions } from './feeTokens';

vi.mock('@jaw.id/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jaw.id/core')>()),
  handleGetAssetsRequest: vi.fn(),
  fetchTokenQuotes: vi.fn(),
}));

vi.mock('./tokenBalance', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./tokenBalance')>()),
  fetchTokenBalance: vi.fn(),
}));

const dynamic = { supported: true, mode: 'dynamic' as const };
const ACCOUNT = '0x1111111111111111111111111111111111111111';
const PAYMASTER = '0x888888888888Ec68A58AB8094Cc1AD20Ba3D2402';

const erc20 = (address: string, symbol: string, balance: bigint, decimals = 18) => ({
  address,
  balance: `0x${balance.toString(16)}`,
  metadata: { decimals, name: symbol, symbol },
  type: 'erc20' as const,
});
const ether = (balance: bigint) => ({
  address: null,
  balance: `0x${balance.toString(16)}`,
  metadata: { decimals: 18, name: 'Ether', symbol: 'ETH' },
  type: 'native' as const,
});

/**
 * Answers quotes like the paymaster: `rates` maps a token to its exchange rate
 * (token units per 1e18 wei), a token missing from it is left out, and a request
 * over 20 tokens is refused.
 */
function quoteLikePaymaster(rates: Record<string, bigint>) {
  vi.mocked(fetchTokenQuotes).mockImplementation(async (_url, _chainId, tokens) => {
    if (tokens.length > 20) throw new Error('jaw_getTokenQuotes error: too many tokens');
    return tokens.flatMap((token): TokenQuote[] => {
      const rate = rates[token.toLowerCase()];
      return rate ? [{ tokenAddress: token, exchangeRate: rate, postOpGas: 1n, paymasterAddress: PAYMASTER }] : [];
    });
  });
}

const load = () =>
  loadFeeTokenOptions({ capability: dynamic, account: ACCOUNT, chainId: 8453, rpcUrl: 'https://rpc.example' });
const symbols = (options: { symbol: string }[]) => options.map((o) => o.symbol);

describe('loadFeeTokenOptions', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns no options without error when a dynamic wallet holds no assets', async () => {
    vi.mocked(handleGetAssetsRequest).mockResolvedValue({ '0x2105': [] });

    await expect(
      loadFeeTokenOptions({
        capability: dynamic,
        account: '0x1111111111111111111111111111111111111111',
        chainId: 8453,
        rpcUrl: 'https://rpc.example',
      })
    ).resolves.toEqual([]);
  });

  it('maps dynamically discovered balances without requiring seeded logo data', async () => {
    vi.mocked(handleGetAssetsRequest).mockResolvedValue({
      '0x2105': [
        {
          address: null,
          balance: '0x1',
          metadata: { decimals: 18, name: 'Ether', symbol: 'ETH' },
          type: 'native',
        },
        {
          address: '0x2222222222222222222222222222222222222222',
          balance: '0xf4240',
          metadata: { decimals: 6, name: 'USD Coin', symbol: 'USDC' },
          type: 'erc20',
        },
      ],
    });
    quoteLikePaymaster({ '0x2222222222222222222222222222222222222222': 4_000_000_000n });

    const result = await loadFeeTokenOptions({
      capability: dynamic,
      account: '0x1111111111111111111111111111111111111111',
      chainId: 8453,
      rpcUrl: 'https://rpc.example',
      apiKey: 'key',
    });

    expect(result).toEqual([
      expect.objectContaining({ address: zeroAddress, symbol: 'ETH', balance: 1n }),
      expect.objectContaining({
        address: '0x2222222222222222222222222222222222222222',
        symbol: 'USDC',
        balance: 1_000_000n,
      }),
    ]);
    expect(result.every((token) => !Object.hasOwn(token, 'logoURI'))).toBe(true);
  });

  it('caps dynamically discovered ERC-20 candidates at the paymaster request limit', async () => {
    vi.mocked(handleGetAssetsRequest).mockResolvedValue({
      '0x2105': Array.from({ length: 25 }, (_, index) =>
        erc20(`0x${(index + 1).toString(16).padStart(40, '0')}`, `T${index}`, 1n)
      ),
    });
    quoteLikePaymaster(
      Object.fromEntries(
        Array.from({ length: 25 }, (_, index) => [`0x${(index + 1).toString(16).padStart(40, '0')}`, 10n ** 18n])
      )
    );

    expect(await load()).toHaveLength(20);
  });

  // PR 653 review: aBasUSDC has no price, and its address sorts before USDC's.
  it('leaves out a token the paymaster cannot price', async () => {
    const A_BAS_USDC = '0x4e65fe4dba92790696d040ac24aa414708f5c0ab';
    const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
    vi.mocked(handleGetAssetsRequest).mockResolvedValue({
      '0x2105': [erc20(A_BAS_USDC, 'aBasUSDC', 10_000_000n, 6), erc20(USDC, 'USDC', 5_000_000n, 6)],
    });
    quoteLikePaymaster({ [USDC]: 4_000_000_000n });

    expect(symbols(await load())).toEqual(['USDC']);
  });

  it.each([256, 2 ** 200])('lists a held token that reports %d decimals as one that cannot pay', async (decimals) => {
    const ODD = '0x4e65fe4dba92790696d040ac24aa414708f5c0ab';
    const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
    vi.mocked(handleGetAssetsRequest).mockResolvedValue({
      '0x2105': [erc20(ODD, 'ODD', 10_000_000n, decimals), erc20(USDC, 'USDC', 5_000_000n, 6)],
    });
    quoteLikePaymaster({ [ODD]: 4_000_000_000n, [USDC]: 4_000_000_000n });

    expect(await load()).toMatchObject([
      { symbol: 'ODD', balance: 0n, balanceFormatted: '0', balanceUnknown: true, isSelectable: false },
      { symbol: 'USDC', balance: 5_000_000n, isSelectable: true },
    ]);
  });

  it('offers a held token with 255 decimals, the most a uint8 holds', async () => {
    const ODD = '0x4e65fe4dba92790696d040ac24aa414708f5c0ab';
    vi.mocked(handleGetAssetsRequest).mockResolvedValue({ '0x2105': [erc20(ODD, 'ODD', 10_000_000n, 255)] });
    quoteLikePaymaster({ [ODD]: 4_000_000_000n });

    const [odd] = await load();
    expect(odd).toMatchObject({ symbol: 'ODD', decimals: 255, balance: 10_000_000n, isSelectable: true });
    expect(odd.balanceUnknown).toBeUndefined();
  });

  it.each([256, 2 ** 200])('keeps the balance of a coin that reports %d decimals', async (decimals) => {
    const coin = { ...ether(10n ** 18n), metadata: { decimals, name: 'Ether', symbol: 'ETH' } };
    vi.mocked(handleGetAssetsRequest).mockResolvedValue({ '0x2105': [coin] });

    const [eth] = await load();
    expect(eth).toMatchObject({ symbol: 'ETH', balance: 10n ** 18n, balanceFormatted: '1', isSelectable: true });
    expect(eth.balanceUnknown).toBeUndefined();
  });

  it('asks no quote for the native coin when its row carries an address', async () => {
    const COIN = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    vi.mocked(handleGetAssetsRequest).mockResolvedValue({ '0x2105': [{ ...ether(1n), address: COIN }] });
    quoteLikePaymaster({ [COIN]: 10n ** 18n });

    expect(symbols(await load())).toEqual(['ETH']);
    expect(fetchTokenQuotes).not.toHaveBeenCalled();
  });

  it('leaves out an ERC-20 row with no address or no balance', async () => {
    const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
    vi.mocked(handleGetAssetsRequest).mockResolvedValue({
      '0x2105': [{ ...erc20(USDC, 'NOWHERE', 5n), address: null }, erc20(USDC, 'USDC', 0n, 6)],
    });
    quoteLikePaymaster({ [USDC]: 4_000_000_000n });

    expect(await load()).toEqual([]);
    expect(fetchTokenQuotes).not.toHaveBeenCalled();
  });

  it('offers the native coin first, then the priced tokens by value, highest first', async () => {
    const SPAM = '0x0000000000000000000000000000000000000001';
    const DAI = '0x50c5725949a6f0c72e6c4a641f24049a917db0cb';
    const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
    const WETH = '0x4200000000000000000000000000000000000006';
    vi.mocked(handleGetAssetsRequest).mockResolvedValue({
      '0x2105': [
        ether(10n ** 15n),
        erc20(SPAM, 'SPAM', 10n ** 30n),
        erc20(WETH, 'WETH', 5n * 10n ** 15n), // $20 at $4000
        erc20(DAI, 'DAI', 5n * 10n ** 18n), // $5
        erc20(USDC, 'USDC', 50_000_000n, 6), // $50
      ],
    });
    quoteLikePaymaster({ [DAI]: 4000n * 10n ** 18n, [USDC]: 4_000_000_000n, [WETH]: 10n ** 18n });

    expect(symbols(await load())).toEqual(['ETH', 'USDC', 'WETH', 'DAI']);
  });

  it('quotes more than 20 held tokens in batches and keeps the 20 worth most', async () => {
    const address = (i: number) => `0x${(i + 1).toString(16).padStart(40, '0')}`;
    vi.mocked(handleGetAssetsRequest).mockResolvedValue({
      // Held amounts grow with the address, so the most valuable sort last.
      '0x2105': Array.from({ length: 35 }, (_, i) => erc20(address(i), `T${i}`, BigInt(i + 1) * 10n ** 18n)),
    });
    quoteLikePaymaster(Object.fromEntries(Array.from({ length: 35 }, (_, i) => [address(i), 10n ** 18n])));

    const result = await load();

    expect(vi.mocked(fetchTokenQuotes).mock.calls.map(([, , tokens]) => tokens.length)).toEqual([20, 15]);
    expect(symbols(result)).toEqual(Array.from({ length: 20 }, (_, i) => `T${34 - i}`));
  });

  it('offers only the native coin when quoting fails', async () => {
    vi.mocked(handleGetAssetsRequest).mockResolvedValue({
      '0x2105': [ether(10n ** 15n), erc20('0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 'USDC', 5_000_000n, 6)],
    });
    vi.mocked(fetchTokenQuotes).mockRejectedValue(new Error('jaw_getTokenQuotes failed with 503'));

    expect(symbols(await load())).toEqual(['ETH']);
  });

  describe("a chain's native coin under an ERC-20 address", () => {
    const POL_ERC20 = '0x0000000000000000000000000000000000001010';
    const USDC_POLYGON = '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359';
    const pol = (balance: bigint) => ({ ...ether(balance), metadata: { decimals: 18, name: 'POL', symbol: 'POL' } });
    const loadPolygon = () =>
      loadFeeTokenOptions({ capability: dynamic, account: ACCOUNT, chainId: 137, rpcUrl: 'https://rpc.example' });

    it('offers POL on Polygon once, as the native coin, and never asks the paymaster to price its ERC-20', async () => {
      vi.mocked(handleGetAssetsRequest).mockResolvedValue({
        '0x89': [
          pol(2n * 10n ** 18n),
          erc20(POL_ERC20, 'POL', 2n * 10n ** 18n),
          erc20(USDC_POLYGON, 'USDC', 5_000_000n, 6),
        ],
      });
      quoteLikePaymaster({ [POL_ERC20]: 10n ** 18n, [USDC_POLYGON]: 4_000_000_000n });

      const result = await loadPolygon();

      expect(result.map((o) => [o.symbol, o.isNative])).toEqual([
        ['POL', true],
        ['USDC', false],
      ]);
      expect(vi.mocked(fetchTokenQuotes).mock.calls.flatMap(([, , tokens]) => tokens)).toEqual([USDC_POLYGON]);
    });

    it('asks for no quote when the POL ERC-20 is the only token held besides POL', async () => {
      vi.mocked(handleGetAssetsRequest).mockResolvedValue({
        '0x89': [pol(10n ** 18n), erc20(POL_ERC20, 'POL', 10n ** 18n)],
      });

      expect(symbols(await loadPolygon())).toEqual(['POL']);
      expect(fetchTokenQuotes).not.toHaveBeenCalled();
    });

    // Celo: wallet_getAssets reported 0 native and 20 CELO under the GoldToken contract.
    it('offers CELO held only under its ERC-20 address as the native coin, with its balance', async () => {
      const CELO_ERC20 = '0x471EcE3750Da237f93B8E339c536989b8978a438';
      vi.mocked(handleGetAssetsRequest).mockResolvedValue({ '0xa4ec': [erc20(CELO_ERC20, 'CELO', 20n * 10n ** 18n)] });
      quoteLikePaymaster({ [CELO_ERC20.toLowerCase()]: 10n ** 18n });

      const result = await loadFeeTokenOptions({
        capability: dynamic,
        account: ACCOUNT,
        chainId: 42220,
        rpcUrl: 'https://rpc.example',
      });

      expect(result.map((o) => [o.symbol, o.address, o.isNative, o.balance])).toEqual([
        ['CELO', zeroAddress, true, 20n * 10n ** 18n],
      ]);
      expect(fetchTokenQuotes).not.toHaveBeenCalled();
    });

    it('offers POL once, not twice and not summed, when both the native row and its ERC-20 row are held', async () => {
      vi.mocked(handleGetAssetsRequest).mockResolvedValue({
        '0x89': [erc20(POL_ERC20, 'POL', 3n * 10n ** 18n), pol(3n * 10n ** 18n)],
      });
      quoteLikePaymaster({ [POL_ERC20]: 10n ** 18n });

      const result = await loadPolygon();

      expect(result.map((o) => [o.symbol, o.isNative, o.balance])).toEqual([['POL', true, 3n * 10n ** 18n]]);
    });

    it('leaves the POL ERC-20 out of a configured token list on Polygon', async () => {
      vi.mocked(fetchTokenBalance).mockResolvedValue(10n ** 18n);
      const token = (address: string, symbol: string) => ({
        uid: symbol,
        symbol,
        address,
        decimals: 18,
        interop: false,
        feeToken: true,
      });

      const result = await loadFeeTokenOptions({
        capability: { supported: true, tokens: [token(zeroAddress, 'POL'), token(POL_ERC20, 'POL (ERC-20)')] },
        account: ACCOUNT,
        chainId: 137,
        rpcUrl: 'https://rpc.example',
      });

      expect(symbols(result)).toEqual(['POL']);
    });

    it('still offers a token at that address on a chain where it is not the native coin', async () => {
      vi.mocked(handleGetAssetsRequest).mockResolvedValue({ '0x2105': [erc20(POL_ERC20, 'X', 10n ** 18n)] });
      quoteLikePaymaster({ [POL_ERC20]: 10n ** 18n });

      expect(symbols(await load())).toEqual(['X']);
    });
  });

  it('leaves out a native coin with no balance', async () => {
    vi.mocked(handleGetAssetsRequest).mockResolvedValue({ '0x2105': [ether(0n)] });

    expect(await load()).toEqual([]);
    expect(fetchTokenQuotes).not.toHaveBeenCalled();
  });

  it('keeps using configured tokens when no dynamic mode is present', async () => {
    vi.mocked(fetchTokenBalance).mockResolvedValue(2_000_000n);

    const result = await loadFeeTokenOptions({
      capability: {
        supported: true,
        tokens: [
          {
            uid: 'usdc',
            symbol: 'USDC',
            address: '0x2222222222222222222222222222222222222222',
            decimals: 6,
            interop: false,
            feeToken: true,
            logoURI: 'https://example.com/usdc.png',
          },
        ],
      },
      account: '0x1111111111111111111111111111111111111111',
      chainId: 84532,
      rpcUrl: 'https://rpc.example',
    });

    expect(handleGetAssetsRequest).not.toHaveBeenCalled();
    expect(result[0]).toEqual(
      expect.objectContaining({ balance: 2_000_000n, logoURI: 'https://example.com/usdc.png' })
    );
  });

  it.each([
    ['the coin with 1 wei', zeroAddress, 18, 1n, true],
    ['the coin with nothing', zeroAddress, 18, 0n, false],
    ['an ERC-20 with exactly half a token', PAYMASTER, 6, 500_000n, true],
    ['an ERC-20 just under half a token', PAYMASTER, 6, 499_999n, false],
  ])('says whether a configured token can pay: %s', async (_name, address, decimals, balance, isSelectable) => {
    vi.mocked(fetchTokenBalance).mockResolvedValue(balance);

    const options = await loadFeeTokenOptions({
      capability: {
        supported: true,
        tokens: [{ uid: 'token', symbol: 'TOKEN', address, decimals, interop: false, feeToken: true }],
      },
      account: ACCOUNT,
      chainId: 84532,
      rpcUrl: 'https://rpc.example',
    });

    expect(options).toMatchObject([{ balance, isSelectable }]);
  });

  describe('with a balance that cannot be read', () => {
    const ETH = '0x0000000000000000000000000000000000000000';
    const USDC = '0x2222222222222222222222222222222222222222';
    const configured = { interop: false, feeToken: true };
    const loadConfigured = () =>
      loadFeeTokenOptions({
        capability: {
          supported: true,
          tokens: [
            { ...configured, uid: 'eth', symbol: 'ETH', address: ETH, decimals: 18 },
            { ...configured, uid: 'usdc', symbol: 'USDC', address: USDC, decimals: 6 },
          ],
        },
        account: ACCOUNT,
        chainId: 84532,
        rpcUrl: 'https://rpc.example',
      });
    const failFor = (unread: string[]) =>
      vi.mocked(fetchTokenBalance).mockImplementation(async (address) => {
        if (unread.includes(address)) throw new Error('unavailable');
        return 2_000_000n;
      });

    it('offers the coin with its balance unknown', async () => {
      failFor([ETH]);

      const [coin, usdc] = await loadConfigured();

      expect(coin).toMatchObject({ symbol: 'ETH', balanceUnknown: true, isSelectable: true });
      expect(usdc).toMatchObject({ symbol: 'USDC', balance: 2_000_000n, isSelectable: true });
    });

    it('leaves an ERC-20 out', async () => {
      failFor([USDC]);

      const options = await loadConfigured();

      expect(symbols(options)).toEqual(['ETH']);
      expect(options[0].balanceUnknown).toBeUndefined();
    });
  });
});
