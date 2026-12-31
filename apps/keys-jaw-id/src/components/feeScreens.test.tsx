// @vitest-environment jsdom
// The real grant and send screens on the real account, with only the network, the session lookup
// and the passkey prompt replaced: the fee on screen is the one the signed operation pays.
import { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  erc20Abi,
  hexToBytes,
  multicall3Abi,
  parseAbi,
  type Address,
  type Hex,
} from 'viem';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ACCOUNT: Address = '0x9fD37D2cF1b32b3f7dBae480bbd44BE3De2A9e0F';
const SPENDER: Address = '0x5555555555555555555555555555555555555555';
const TO: Address = '0x2222222222222222222222222222222222222222';
const USDC: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const EURC: Address = '0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42';
const NATIVE: Address = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const JAW_PM: Address = '0x7777777777777777777777777777777777777777';
const APP_PM: Address = '0x8888888888888888888888888888888888888888';
const JAW = 'https://api.justaname.id/';
const APP = 'https://node.app.test/';
const PUBLIC_KEY = `0x${'11'.repeat(64)}` as Hex;

vi.mock('../hooks/useAuth', () => ({
  useAuth: () => ({
    credentialId: 'cred-1',
    publicKey: PUBLIC_KEY,
    walletAddress: ACCOUNT,
    isAuthenticated: true,
  }),
}));

const { PermissionModal } = await import('./PermissionModal');
const { TransactionModal } = await import('./TransactionModal');
const { readPaymaster } = await import('../lib/named-fee-token');
const { extractTransactionData } = await import('../lib/tx-handler');

/** What one server says. An `Error` makes every answer of that server fail. */
interface Node {
  native: bigint;
  usdc: bigint;
  eurc: bigint;
  allowance: bigint;
  baseFee: bigint;
  decimals: number;
  gas: bigint;
  fail?: boolean;
  /** Methods this server refuses. */
  refuse?: string[];
  /** The balances cannot be read here, and the rest can. */
  noBalances?: boolean;
  /** The bundler refuses an account with no ETH that names no paymaster. */
  prefund?: boolean;
  /** The bundler refuses an operation that names a paymaster and approves it no token. */
  needsApprove?: boolean;
}
const TRUE: Node = {
  native: 0n,
  usdc: 100_000_000n,
  eurc: 20_000_000n,
  allowance: 0n,
  baseFee: 10_000_000n,
  decimals: 6,
  gas: 200_000n,
};
let jaw: Node;
let app: Node;
let reads: { host: string; read: string }[];
let sent: Record<string, Hex>[];
let prompts: number;
let chainId: number;

const word = (n: bigint) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const hex = (n: bigint) => `0x${n.toString(16)}` as Hex;

const VIEWS = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function getEthBalance(address) view returns (uint256)',
  'function getNonce(address,uint192) view returns (uint256)',
  'function ownerCount() view returns (uint256)',
  'function nextOwnerIndex() view returns (uint256)',
  'function ownerAtIndex(uint256) view returns (bytes)',
  'function isOwnerAddress(address) view returns (bool)',
  'function isOwnerBytes(bytes) view returns (bool)',
]);

function call(node: Node, to: Address, data: Hex, seen: (name: string) => void): Hex {
  try {
    const { functionName, args } = decodeFunctionData({ abi: VIEWS, data });
    seen(functionName);
    if (functionName === 'balanceOf')
      return word(
        (args[0] as string).toLowerCase() === SPENDER
          ? 0n
          : to.toLowerCase() === EURC.toLowerCase()
            ? node.eurc
            : node.usdc
      );
    if (functionName === 'allowance') return word(node.allowance);
    if (functionName === 'decimals') return word(BigInt(node.decimals));
    if (functionName === 'symbol') return encodeAbiParameters([{ type: 'string' }], ['USDC']);
    if (functionName === 'getEthBalance') return word(node.native);
    if (functionName === 'ownerAtIndex') return encodeAbiParameters([{ type: 'bytes' }], [PUBLIC_KEY]);
    if (functionName !== 'getNonce') return word(1n);
    return word(0n);
  } catch {
    try {
      const batch = decodeFunctionData({ abi: multicall3Abi, data });
      if (batch.functionName === 'aggregate3')
        return encodeFunctionResult({
          abi: multicall3Abi,
          functionName: 'aggregate3',
          result: batch.args[0].map((c) => ({ success: true, returnData: call(node, c.target, c.callData, seen) })),
        });
    } catch {
      // Another view: the account factory's address lookup.
    }
    seen(`call ${data.slice(0, 10)}`);
    return `0x${ACCOUNT.slice(2).padStart(64, '0')}` as Hex;
  }
}

function answer(url: string, rpc: { method: string; params: any[] }, node: Node) {
  const host = url.startsWith(JAW) ? 'jaw' : 'app';
  const seen = (read: string) => reads.push({ host, read });
  const pm = host === 'jaw' ? JAW_PM : APP_PM;
  if (rpc.method === 'eth_call') return call(node, rpc.params[0].to, rpc.params[0].data, seen);
  seen(rpc.method);
  switch (rpc.method) {
    case 'eth_chainId':
      return hex(BigInt(chainId));
    case 'eth_getBalance':
      return hex(node.native);
    case 'eth_getCode':
      return '0x6001';
    case 'eth_blockNumber':
      return '0x1';
    case 'eth_gasPrice':
      return hex(node.baseFee);
    case 'eth_maxPriorityFeePerGas':
      return hex(1_000_000n);
    case 'eth_getBlockByNumber':
      return {
        number: '0x1',
        baseFeePerGas: hex(node.baseFee),
        timestamp: '0x1',
        gasLimit: '0x1',
        gasUsed: '0x0',
        transactions: [],
      };
    case 'eth_estimateUserOperationGas':
      return {
        preVerificationGas: hex(50_000n),
        verificationGasLimit: hex(100_000n),
        callGasLimit: hex(node.gas),
        paymasterVerificationGasLimit: hex(75_000n),
        paymasterPostOpGasLimit: hex(50_000n),
      };
    case 'pm_getPaymasterStubData':
    case 'pm_getPaymasterData':
      return {
        paymaster: pm,
        paymasterData: '0x',
        paymasterVerificationGasLimit: hex(75_000n),
        paymasterPostOpGasLimit: hex(50_000n),
      };
    case 'jaw_getTokenQuotes':
      return {
        quotes: rpc.params[0].tokens.map((token: string) => ({
          token,
          postOpGas: '50000',
          exchangeRate: '3000000000',
          paymaster: JAW_PM,
        })),
      };
    case 'wallet_getCapabilities':
      return {
        '0x2105': {
          feeToken: {
            supported: true,
            tokens: [
              { uid: 'usdc', symbol: 'USDC', address: USDC, decimals: 6, interop: true, feeToken: true },
              { uid: 'eurc', symbol: 'EURC', address: EURC, decimals: 6, interop: true, feeToken: true },
              { uid: 'eth', symbol: 'ETH', address: NATIVE, decimals: 18, interop: true, feeToken: true },
            ],
          },
        },
      };
    case 'eth_sendUserOperation':
      sent.push(rpc.params[0]);
      return word(1n);
    default:
      return undefined;
  }
}

/** The selectors of `balanceOf` and of Multicall3's `getEthBalance`, alone or inside a batch. */
const BALANCE_READS = /70a08231|4d2301cc/;
/** The selector of `approve`. */
const APPROVE = '095ea7b3';

const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if ((!url.startsWith(JAW) && !url.startsWith(APP)) || !init?.body) throw new Error(`offline: ${url.split('?')[0]}`);
  const node = url.startsWith(JAW) ? jaw : app;
  const body = JSON.parse(String(init.body));
  const one = (rpc: any) => {
    if (node.noBalances && (rpc.method === 'eth_getBalance' || BALANCE_READS.test(rpc.params?.[0]?.data ?? '')))
      return { jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'not answered here' } };
    if (node.prefund && !node.native && rpc.method === 'eth_estimateUserOperationGas' && !rpc.params[0].paymaster)
      return { jsonrpc: '2.0', id: rpc.id, error: { code: -32500, message: "AA21 didn't pay prefund" } };
    if (
      node.needsApprove &&
      rpc.method === 'eth_estimateUserOperationGas' &&
      rpc.params[0].paymaster &&
      !rpc.params[0].callData.includes(APPROVE)
    )
      return { jsonrpc: '2.0', id: rpc.id, error: { code: -32521, message: 'ERC20: transfer amount exceeds balance' } };
    const result = answer(url, { method: rpc.method, params: rpc.params ?? [] }, node);
    if (node.fail || node.refuse?.includes(rpc.method) || result === undefined)
      return { jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'not answered here' } };
    return { jsonrpc: '2.0', id: rpc.id, result };
  };
  return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)), {
    headers: { 'Content-Type': 'application/json' },
  });
};

const CALLS = parseAbi([
  'function execute(address target, uint256 value, bytes data)',
  'function executeBatch((address target, uint256 value, bytes data)[] calls)',
]);

/** The inner calls of the user operation that was signed, in words. */
function signed(op: Record<string, Hex> | undefined): string[] {
  if (!op) return [];
  let inner: readonly { target: Address; value: bigint; data: Hex }[];
  try {
    const d = decodeFunctionData({ abi: CALLS, data: op.callData });
    inner =
      d.functionName === 'execute' ? [{ target: d.args[0], value: d.args[1], data: d.args[2] }] : (d.args[0] as any);
  } catch {
    return [`undecoded ${op.callData.slice(0, 10)}`];
  }
  return [
    ...inner.map((c) => {
      try {
        const e = decodeFunctionData({ abi: erc20Abi, data: c.data });
        return `${c.target === USDC ? 'USDC' : c.target === EURC ? 'EURC' : c.target}.${e.functionName}(${(e.args as readonly unknown[]).join(',')})`;
      } catch {
        return `call ${c.target.slice(0, 6)} value ${c.value} ${c.data.slice(0, 10)}`;
      }
    }),
    `paymaster ${op.paymaster ?? 'none'}`,
    `maxFeePerGas ${BigInt(op.maxFeePerGas)}`,
  ];
}

let root: Root;
const onError = vi.fn();

const button = () =>
  [...document.querySelectorAll('button')].find((b) =>
    /^(Confirm|Approve|Grant|Send)/.test(b.textContent?.trim() ?? '')
  );

async function run(screen: (chain: any) => React.ReactElement, paymaster?: object, id = 8453) {
  chainId = id;
  const chain = { id, rpcUrl: `${APP}rpc?api-key=test-key`, ...(paymaster && { paymaster }) };
  const container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  const client = new QueryClient();
  await act(async () => root.render(<QueryClientProvider client={client}>{screen(chain)}</QueryClientProvider>));
  await act(async () => new Promise((r) => setTimeout(r, 2_500)));
  const text = document.body.textContent ?? '';
  const enabled = !!button() && !button()!.disabled;
  if (enabled) {
    await act(async () => button()!.click());
    await act(async () => new Promise((r) => setTimeout(r, 1_500)));
  }
  const by = (host: string) => [...new Set(reads.filter((r) => r.host === host).map((r) => r.read))].sort();
  return {
    app: by('app'),
    jaw: by('jaw'),
    text: text.slice(text.indexOf('Review Tr') >= 0 ? 0 : text.indexOf('Spend limit')),
    enabled,
    prompts,
    signed: signed(sent[0]),
  };
}

const permission = (chain: any, capabilities: object) => (
  <PermissionModal
    permissionRequest={
      {
        method: 'wallet_grantPermissions',
        params: [
          {
            address: ACCOUNT,
            chainId: '0x2105',
            expiry: 4_000_000_000,
            spender: SPENDER,
            permissions: {
              spends: [{ token: USDC, allowance: '50000000', unit: 'day', multiplier: 1 }],
              calls: [{ target: TO, selector: '0xa9059cbb' }],
            },
            capabilities,
          },
        ],
      } as any
    }
    chain={chain}
    apiKey=""
    origin="https://dapp.test"
    onSuccess={() => undefined}
    onError={onError}
  />
);
const grant = (chain: any) => permission(chain, { prefundSpender: true });
const transaction = (chain: any, method: string, params: any[]) => (
  <TransactionModal
    transactionRequest={extractTransactionData(method, params, chain ?? { id: 8453 }) as any}
    chain={chain}
    origin="https://dapp.test"
    onSuccess={() => undefined}
    onError={onError}
  />
);
const send = (chain: any) =>
  transaction(chain, 'wallet_sendCalls', [
    { version: '1.0', chainId: '0x2105', from: ACCOUNT, calls: [{ to: TO, value: '0x0', data: '0x' }] },
  ]);
const ethSend = (chain: any) =>
  transaction(chain, 'eth_sendTransaction', [{ from: ACCOUNT, to: TO, value: '0x0', data: '0x' }]);

beforeEach(() => {
  jaw = { ...TRUE };
  app = { ...TRUE };
  reads = [];
  sent = [];
  prompts = 0;
  onError.mockClear();
  localStorage.clear();
  vi.stubGlobal('fetch', fakeFetch);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = () => undefined;
      unobserve = () => undefined;
      disconnect = () => undefined;
    }
  );
  // A passkey that always answers. The signature is not valid on chain and nothing checks it here.
  Object.defineProperty(navigator, 'credentials', {
    configurable: true,
    value: {
      get: async (options: any) => {
        prompts++;
        const challenge = Buffer.from(options.publicKey.challenge).toString('base64url');
        const json = JSON.stringify({ type: 'webauthn.get', challenge, origin: 'https://keys.test' });
        return {
          id: 'cred-1',
          type: 'public-key',
          response: {
            authenticatorData: new Uint8Array(37).fill(5).buffer,
            clientDataJSON: new TextEncoder().encode(json).buffer,
            signature: hexToBytes(`0x30440220${'11'.repeat(32)}0220${'11'.repeat(32)}`).buffer,
          },
        };
      },
    },
  });
  for (const m of ['error', 'warn', 'log'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('the balances of the fee tokens', () => {
  it.each([
    ['grant', grant],
    ['send', send],
  ])(
    '%s: come from the JAW node, not from the server of the app',
    async (_name, screen) => {
      app = { ...TRUE, usdc: 0n, native: 10n ** 21n };
      const result = await run(screen);

      expect(result.app).toEqual([]);
      expect(result.signed).toContainEqual(expect.stringMatching(/^USDC\.approve/));
    },
    20_000
  );

  it.each([
    ['grant', grant],
    ['send', send],
  ])(
    '%s: says so when they cannot be read, not that the account is short',
    async (_name, screen) => {
      jaw = { ...TRUE, noBalances: true, prefund: true };
      const result = await run(screen);

      expect(result.text).toContain('Balance could not be read');
      expect(result.text).not.toMatch(/insufficient funds/i);
      expect(result.enabled).toBe(false);
    },
    20_000
  );

  it.each([
    ['grant', grant],
    ['send', send],
  ])(
    '%s: let ETH pay when it covers the fee',
    async (_name, screen) => {
      jaw = { ...TRUE, native: 10n ** 21n };
      const result = await run(screen);

      expect(result.text).toMatch(/0\.\d+ ETH/);
      expect(result.text).not.toContain('could not be read');
      expect(result.signed).toContain('paymaster none');
    },
    20_000
  );
});

const OURS = `${JAW}proxy/v1/rpc/erc20-paymaster?chainId=8453`;
const SCREENS = [
  ['grant', grant],
  ['grant with no transfer to the spender', (chain: any) => permission(chain, {})],
  ['send', send],
] as const;

/** The most the screen says the fee can be, in base units of a 6 decimal token. */
const shownLimit = (text: string) => {
  const [, whole, fraction = ''] = /Up to (?:\$[\d.]+ ≈ )?(\d+)\.?(\d*)/.exec(text) ?? [];
  return whole === undefined ? undefined : BigInt(whole + fraction.padEnd(6, '0'));
};

it.each([
  ['https://api.justaname.id.example/erc20-paymaster', 'https://api.justaname.id.example/erc20-paymaster'],
  ['HTTPS://App.example/api.justaname.id', 'https://app.example/api.justaname.id'],
  ['//app.example/paymaster', new URL('//app.example/paymaster', document.baseURI).href],
  ['/paymaster', new URL('/paymaster', document.baseURI).href],
  [undefined, undefined],
])('%s is another paymaster, called at %s', (named, url) =>
  expect(readPaymaster(named, { token: EURC })).toEqual(url ? { url } : {})
);

describe('a request that names the JAW paymaster', () => {
  const named = { url: OURS, context: { token: EURC } };
  it.each([
    ...SCREENS.map(([name, screen]) => [name, screen, named] as const),
    [
      'grant naming it in the capabilities',
      (chain: any) => permission(chain, { paymasterService: named }),
      undefined,
    ] as const,
    ...[
      ['a final slash', OURS.replace('?', '/?')],
      ['the host in capitals', OURS.replace(/\/\/[^/]+/, (host) => host.toUpperCase())],
      ['a dot after the host', OURS.replace(/\/\/[^/]+/, '$&.')],
      ['an encoded character', OURS.replace('erc20-', 'erc20%2D')],
      ['no scheme', OURS.replace('https:', '')],
      ['no scheme and three slashes', OURS.replace('https:/', '//')],
      ['no scheme and backslashes', OURS.replace('https://', '\\\\')],
      ['no scheme and a space', OURS.replace('https:', ' ')],
    ].map(([name, url]) => [`send naming it with ${name}`, send, { ...named, url }] as const),
  ])(
    '%s: shows the fee it signs',
    async (_name, screen, paymaster) => {
      const result = await run(screen, paymaster);

      expect(result.text).not.toMatch(/Sponsored|Gas fees covered/);
      const approve = result.signed.find((c) => c.startsWith('EURC.approve'));
      const approved = /,(\d+)\)$/.exec(approve ?? '')?.[1];
      expect(approved).toBeDefined();
      // The screen shows four significant digits.
      expect(shownLimit(result.text)).toBe(BigInt(Number(Number(approved).toPrecision(4))));
      expect(result.signed).toContain(`paymaster ${JAW_PM}`);
    },
    20_000
  );

  it.each(SCREENS)(
    '%s: is not confirmable when the token it names cannot be priced',
    async (_name, screen) => {
      jaw = { ...TRUE, native: 10n ** 21n, refuse: ['jaw_getTokenQuotes'] };
      const unpriced = await run(screen, { url: OURS, context: { token: EURC } });
      expect(unpriced.text).not.toMatch(/Sponsored|Gas fees covered/);
      expect(unpriced.enabled).toBe(false);
    },
    20_000
  );

  it.each(SCREENS)(
    '%s: pays with the token when the paymaster refuses an operation that approves none',
    async (_name, screen) => {
      jaw = { ...TRUE, prefund: true, needsApprove: true };
      const result = await run(screen, named);
      expect(result.text).not.toMatch(/insufficient funds/i);
      expect(result.text).toContain('Up to');
      expect(result.signed).toContainEqual(expect.stringMatching(/^EURC\.approve/));
      expect(result.signed).toContain(`paymaster ${JAW_PM}`);
    },
    20_000
  );

  it('send: takes a token the fee token list does not offer', async () => {
    const result = await run(send, { url: OURS, context: { token: TO } });
    expect(result.text).toContain('Up to');
    expect(result.signed).toContainEqual(expect.stringMatching(new RegExp(`^${TO}\\.approve`)));
  }, 20_000);

  it('send: takes CELO by its ERC-20 address', async () => {
    const celo = '0x471EcE3750Da237f93B8E339c536989b8978a438';
    jaw = { ...TRUE, decimals: 18, usdc: 10n ** 18n };
    const result = await run(send, { url: OURS.replace('8453', '42220'), context: { token: celo } }, 42220);
    expect(result.text).not.toContain('Sponsored');
    expect(result.signed).toContainEqual(expect.stringMatching(new RegExp(`^${celo}\\.approve`)));
    expect(result.signed).toContain(`paymaster ${JAW_PM}`);
  }, 20_000);

  it('send: is not confirmable when the decimals of the token are out of range', async () => {
    jaw = { ...TRUE, native: 10n ** 21n, decimals: 300 };
    const result = await run(send, { url: OURS, context: { token: EURC } });
    expect(result.text).not.toContain('Up to');
    expect(result.enabled).toBe(false);
  }, 20_000);

  it.each(SCREENS)(
    '%s: is not confirmable when the url cannot be read',
    async (_name, screen) => {
      jaw = { ...TRUE, native: 10n ** 21n };
      const result = await run(screen, { url: 'https://[', context: { token: EURC } });
      expect(result.text).not.toMatch(/Sponsored|Gas fees covered/);
      expect(result.enabled).toBe(false);
    },
    20_000
  );

  it('send: is not confirmable when the balance does not cover the fee', async () => {
    jaw = { ...TRUE, native: 10n ** 21n, eurc: 1n };
    const result = await run(send, { url: OURS, context: { token: EURC } });
    expect(result.text).not.toMatch(/Sponsored|Gas fees covered/);
    expect(result.text).toContain('Insufficient funds');
    expect(result.enabled).toBe(false);

    // The account holds ETH, which cannot pay here, so the detail must not blame it.
    const info = document.querySelector('svg.text-destructive')!;
    await act(async () => info.dispatchEvent(new MouseEvent('pointermove', { bubbles: true })));
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    const detail = document.querySelector('[role="tooltip"]')?.textContent;
    expect(detail).toContain("can't cover the network fee");
    expect(detail).not.toContain('ETH');
  }, 20_000);

  it.each(
    SCREENS.flatMap(([name, screen]) => [
      [name, 'names no token', screen, undefined] as const,
      [name, 'names one that cannot be read', screen, { token: 'not-a-token' }] as const,
    ])
  )(
    '%s: is not confirmable when it %s',
    async (_name, _case, screen, context) => {
      jaw = { ...TRUE, native: 10n ** 21n };
      const result = await run(screen, { url: OURS, context });
      expect(result.text).not.toMatch(/Sponsored|Gas fees covered/);
      expect(result.text).toContain('Fee token could not be read');
      expect(result.text).not.toContain('Retry');
      expect(result.text).not.toContain('Transaction will fail');
      expect(result.enabled).toBe(false);
    },
    20_000
  );

  it.each(SCREENS)(
    '%s: is not confirmable when the balance of the token cannot be read',
    async (_name, screen) => {
      jaw = { ...TRUE, noBalances: true, prefund: true };
      const unread = await run(screen, { url: OURS, context: { token: EURC } });
      expect(unread.text).toContain('Fee token could not be read');
      expect(unread.text).not.toMatch(/insufficient funds|Retry/i);
      expect(unread.enabled).toBe(false);
    },
    20_000
  );

  it.each(SCREENS)(
    '%s: still says Sponsored for a paymaster of the app',
    async (_name, screen) => {
      const result = await run(screen, { url: `${APP}paymaster`, context: { token: EURC } });
      expect(result.text).toContain('Sponsored');
      expect(result.signed).toContain(`paymaster ${APP_PM}`);
      expect(result.signed.join()).not.toContain('approve(');
    },
    20_000
  );

  it('eth_sendTransaction: lets an account with no ETH confirm when the chain of the app has its own paymaster', async () => {
    jaw = { ...TRUE, prefund: true };
    const result = await run(ethSend, { url: `${APP}paymaster` });
    expect(result.text).not.toMatch(/insufficient funds/i);
    expect(result.signed).toContain(`paymaster ${APP_PM}`);
  }, 20_000);
});

/** The screen opens before the chain of the request is known. */
function ChainArrives({ chain, screen }: { chain: any; screen: (chain: any) => React.ReactElement }) {
  const [current, setCurrent] = useState<any>();
  useEffect(() => setCurrent(chain), [chain]);
  return screen(current);
}

it.each([
  ['grant', grant],
  ['send', send],
])(
  '%s: can be confirmed when the chain arrives after the screen opens',
  async (_name, screen) => {
    jaw = { ...TRUE, native: 10n ** 21n };
    const result = await run((chain) => <ChainArrives chain={chain} screen={screen} />);
    expect(result.signed).toContain('paymaster none');
  },
  20_000
);
