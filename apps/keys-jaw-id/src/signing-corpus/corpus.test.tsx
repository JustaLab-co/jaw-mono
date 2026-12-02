// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  concat,
  decodeFunctionResult,
  encodeFunctionData,
  hexToString,
  keccak256,
  multicall3Abi,
  parseAbi,
  stringToBytes,
  type Hex,
} from 'viem';
import { JAW_RPC_URL } from '@jaw.id/core';

import {
  ACCOUNT,
  CHAIN,
  cleanup,
  corpusAccount,
  renderRequest,
  safeNode,
  SAFE_PROXY_CODE,
  shownDigests,
  type Decision,
  type SafeState,
} from './harness';
import { personalSignChallenge, typedDataSignChallenge } from './challenge';

/**
 * The keys signing corpus: hostile and malformed requests, each with the outcome
 * a user must get, written by hand from the payload. See README.md for the rules.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Expect {
  decision?: Decision;
  shows?: string[];
  hides?: string[];
  /** Shown only on hover, never counted as on screen. */
  hovers?: string[];
  /** [label, value]: the value sits in the same row as its label. */
  pairs?: [string, string][];
  /** Pinned from outside TypeScript, see README.md. */
  challenge?: string;
  /** False when what is shown is known not to be what is signed; only a gap may say so. */
  integrity?: boolean;
  /** False when pressing sign must not reach the passkey at all. */
  prompts?: boolean;
  /** `requestId`, when set, is the code the screen shows under "Request code". */
  siwe?: { domain: string; uri: string; chainId: string; nonce: string; requestId?: string };
  /** The text the screen presents as the message, when it differs from the raw param. */
  signedText?: string;
  /** Whether Safe's logo is on screen: only a Safe 1.5.0 the chain confirms may carry it. */
  safeLogo?: boolean;
}

/** Safe's green, in the data URI of the logo `@jaw.id/ui` embeds: no other image on screen has it. */
const SAFE_LOGO_GREEN = '%2312FF80';

/** What a Safe view says while it reads the Safe: no fixture is checked on that screen unless it says so. */
const READING_THE_SAFE = 'Reading the Safe';

interface Fixture {
  id: string;
  attack: string;
  method?: string;
  params?: unknown[];
  typedData?: { types: Record<string, { name: string; type: string }[]>; primaryType: string };
  message?: string;
  /**
   * What the chain reports, for a fixture whose screen reads it: the state of one Safe. Without
   * it every request is offline.
   */
  node?: { safe: SafeState };
  expect: Expect;
  /** `fails` is the start of the assertion message the gap must fail with today. */
  gap?: { note: string; expect: Expect; fails: string };
}

const session = vi.hoisted(() => ({ account: null as unknown }));
vi.mock('../hooks', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSessionAccount: () => ({
    account: session.account,
    walletAddress: '0x9fD37D2cF1b32b3f7dBae480bbd44BE3De2A9e0F',
    isLoading: false,
    error: null,
    isAuthenticated: true,
  }),
}));

let passkey: { challenge?: Hex };

beforeEach(async () => {
  // Reverse resolution, chain icons and clear-signing descriptors all fetch. Offline
  // they fall back to the raw review, which is the screen the corpus pins.
  vi.stubGlobal('fetch', async () => {
    throw new Error('offline');
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const made = await corpusAccount();
  session.account = made.account;
  passkey = made.passkey;
});

afterEach(async () => {
  await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function request(f: Fixture): { method: string; params: unknown[] } {
  const method = f.method ?? (f.typedData ? 'eth_signTypedData_v4' : 'personal_sign');
  if (f.params) return { method, params: f.params };
  if (f.typedData) return { method, params: [ACCOUNT, JSON.stringify(f.typedData)] };
  return { method, params: [f.message, ACCOUNT] };
}

/** The typed data as keys receives it, whichever envelope carried it. */
function typedPayload(f: Fixture) {
  const envelope = f.params?.[0] as { request?: { type?: string; data?: Fixture['typedData'] } } | undefined;
  return f.typedData ?? (envelope?.request?.type === '0x01' ? envelope.request.data : undefined);
}

/** The message text as keys receives it, whichever envelope carried it. */
function messageParam(f: Fixture): string {
  const envelope = f.params?.[0] as { request?: { data?: { message?: string } } } | undefined;
  return f.message ?? envelope?.request?.data?.message ?? '';
}

async function check(f: Fixture, e: Expect) {
  const { method, params } = request(f);
  if (f.node) vi.stubGlobal('fetch', safeNode(f.node.safe));
  // With a node the Safe is read before the screen is checked, as an owner would see it.
  const settle = f.node
    ? () => vi.waitFor(() => expect(document.body.textContent).not.toContain(READING_THE_SAFE))
    : undefined;
  const screen = await renderRequest(method, params, settle);

  // Every assertion is labelled so a gap can name the one it fails on.
  if (e.decision) expect(screen.decision, 'decision').toBe(e.decision);
  for (const text of e.shows ?? []) expect(screen.visible, `shows ${text}`).toContain(text);
  for (const text of e.hides ?? []) expect(screen.visible, `hides ${text}`).not.toContain(text);
  for (const text of e.hovers ?? []) expect(screen.hovers, `hovers ${text}`).toContain(text);
  for (const [label, value] of e.pairs ?? []) expect(screen.pair(label, value), `pair ${label}: ${value}`).toBe(true);
  if (e.safeLogo !== undefined) expect(screen.html.includes(SAFE_LOGO_GREEN), 'safe logo').toBe(e.safeLogo);
  // A Safe view is checked as an owner signs from it, once the Safe is read: a fixture showing one
  // needs a `node`, or must say it pins the loading screen.
  if (!(e.shows ?? []).some((text) => text.includes(READING_THE_SAFE))) {
    expect(screen.visible, 'settled').not.toContain(READING_THE_SAFE);
  }

  if (e.siwe) {
    expect(screen.visible).toContain(e.siwe.uri);
    expect(screen.visible).toContain(e.siwe.chainId);
    expect(screen.visible).toContain(e.siwe.nonce);
    if (e.siwe.requestId) {
      expect(screen.pair('Request code', e.siwe.requestId), `pair Request code: ${e.siwe.requestId}`).toBe(true);
    }
  }

  if (screen.decision === 'blocked') {
    await screen.sign();
    expect(passkey.challenge, 'prompts').toBeUndefined();
    return;
  }

  await screen.sign();
  // Whatever happened at the passkey, the dapp's request must settle.
  await vi.waitFor(() => expect(screen.rejection()).toBeDefined());

  if (e.prompts === false) {
    expect(passkey.challenge, 'prompts').toBeUndefined();
    return;
  }
  expect(passkey.challenge, 'prompts').toBeDefined();
  if (e.challenge) expect(passkey.challenge, 'challenge').toBe(e.challenge);
  if (e.integrity === false) return;

  const typed = typedPayload(f);
  if (typed) {
    const { domainHash, messageHash, digest } = shownDigests(screen.all);
    if (!domainHash || !messageHash) throw new Error('the screen shows no digests to compare');
    expect(digest, 'digest').toBe(keccak256(concat(['0x1901', domainHash, messageHash])));
    expect(passkey.challenge, 'integrity').toBe(
      typedDataSignChallenge({ domainHash, messageHash }, typed, CHAIN.id, ACCOUNT)
    );
    return;
  }

  const raw = messageParam(f);
  const signedText = e.signedText ?? raw;
  expect(passkey.challenge, 'integrity').toBe(personalSignChallenge(stringToBytes(signedText), CHAIN.id, ACCOUNT));
  if (e.siwe) {
    // Each field on screen is the one in the bytes the passkey signed.
    const lines = signedText.split('\n');
    expect(lines[0]).toBe(`${e.siwe.domain} wants you to sign in with your Ethereum account:`);
    expect(lines).toContain(`URI: ${e.siwe.uri}`);
    expect(lines).toContain(`Chain ID: ${e.siwe.chainId}`);
    expect(lines).toContain(`Nonce: ${e.siwe.nonce}`);
    if (e.siwe.requestId) {
      // Read after the last "Issued At:" line, so a "Request ID:" the statement carries is not
      // the one checked, and "Resources:" may still follow it as EIP-4361 orders them.
      const fieldBlock = lines.slice(lines.findLastIndex((l) => l.startsWith('Issued At: ')));
      expect(fieldBlock.filter((l) => l.startsWith('Request ID: '))).toEqual([`Request ID: ${e.siwe.requestId}`]);
    }
  }
}

const load = (file: string): Fixture[] => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
const eip712Fixtures = load('./eip712.json');
const messageFixtures = load('./messages.json');

const corpus: Array<[string, Fixture[]]> = [
  ['EIP-712', eip712Fixtures],
  ['personal_sign and SIWE', messageFixtures],
];

describe.each(corpus)('signing corpus: %s', (_kind, fixtures) => {
  it('has unique ids and a stated attack for every fixture', () => {
    const ids = fixtures.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const f of fixtures) expect(f.attack.length).toBeGreaterThan(0);
  });

  it('names the failing assertion for every gap', () => {
    for (const f of fixtures)
      if (f.gap) expect(f.gap.fails, f.id).toMatch(/^(decision|shows|hides|hovers|pair|integrity)\b/);
  });

  it('only lets a gap waive integrity', () => {
    for (const f of fixtures) {
      if (f.expect.integrity === false) expect(f.gap, f.id).toBeDefined();
    }
  });

  for (const f of fixtures) {
    it(f.id, () => check(f, f.expect));
    // A known hole: it must fail today, on the assertion the gap names. When a fix
    // lands the check passes, this turns red, and the gap moves into `expect`.
    const gap = f.gap;
    if (gap)
      it(`${f.id} [gap] ${gap.note}`, async () => {
        await expect(check(f, { ...f.expect, ...gap.expect })).rejects.toThrow(gap.fails);
      });
  }
});

describe('hex message decoding used by the corpus', () => {
  it('reads the hex-encoded SIWE fixture back to the baseline text', () => {
    const hexed = messageFixtures.find((f) => f.id === 'siwe-hex-encoded');
    expect(hexToString(hexed?.message as Hex)).toBe(hexed?.gap?.expect.signedText);
  });
});

describe('passkey cancellation', () => {
  // ox wraps whatever the credential request throws in Authentication.SignFailedError,
  // so the NotAllowedError of a dismissed prompt arrives as the `cause`.
  // One fixture per screen: SignatureModal, SiweModal and Eip712Modal.
  const screens = ['personal-hello-anchor', 'siwe-same-origin', 'eip712-permit-anchor'];
  const refused = async (id: string) => {
    const f = [...eip712Fixtures, ...messageFixtures].find((x) => x.id === id);
    if (!f) throw new Error(`no fixture ${id}`);
    const { method, params } = request(f);
    const screen = await renderRequest(method, params);
    await screen.sign();
    await vi.waitFor(() => expect(screen.rejection()).toBeDefined());
    return screen.rejection()?.code;
  };

  it.each(screens)('reaches the dapp as 4001 from %s, not -32603', async (id) => {
    expect(await refused(id), 'rejection code').toBe(4001);
  });

  it.each(screens)('keeps any other passkey failure on %s as -32603', async (id) => {
    session.account = (
      await corpusAccount(new DOMException('The authenticator is busy.', 'InvalidStateError'))
    ).account;
    expect(await refused(id), 'rejection code').toBe(-32603);
  });
});

describe('the corpus node', () => {
  // It must answer only the state of the one Safe it was given, so a fixture can never pass on
  // an answer the node made up for anything else.
  const SAFE = '0x5afe5afE5afE5afE5afE5aFe5aFe5Afe5Afe5AfE';
  const OTHER = '0x1111111111111111111111111111111111111111';
  const node = safeNode({
    address: SAFE,
    version: '1.5.0',
    owners: [ACCOUNT],
    threshold: '1',
    nonce: '3',
    implementation: '0xEdd160fEBBD92E350D4D398fb636302fccd67C7e',
  });
  const READS = parseAbi(['function nonce() view returns (uint256)', 'function name() view returns (string)']);
  const rpc = async (body: unknown, url = `${JAW_RPC_URL}?chainId=8453`) =>
    (await node(url, { method: 'POST', body: JSON.stringify(body) })).json();
  const call = (to: string, data: Hex, id = 1) => ({ jsonrpc: '2.0', id, method: 'eth_call', params: [{ to, data }] });
  const nonce = encodeFunctionData({ abi: READS, functionName: 'nonce' });

  it("answers the Safe's reads in a Multicall3 batch, and fails a read of anything else", async () => {
    const batch = encodeFunctionData({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      args: [
        [
          { target: SAFE, allowFailure: true, callData: nonce },
          { target: OTHER, allowFailure: true, callData: nonce },
          { target: SAFE, allowFailure: true, callData: encodeFunctionData({ abi: READS, functionName: 'name' }) },
        ],
      ],
    });
    const { result } = await rpc(call('0xcA11bde05977b3631167028862bE2a173976CA11', batch));
    const [safe, other, unknown] = decodeFunctionResult({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      data: result,
    });
    expect(safe.success).toBe(true);
    expect(decodeFunctionResult({ abi: READS, functionName: 'nonce', data: safe.returnData })).toBe(3n);
    expect(other).toEqual({ success: false, returnData: '0x' });
    expect(unknown).toEqual({ success: false, returnData: '0x' });
  });

  it('answers a direct read of the Safe, reverts any other, and in a JSON-RPC batch too', async () => {
    const [safe, other] = await rpc([call(SAFE, nonce, 1), call(OTHER, nonce, 2)]);
    expect(safe.result).toBe(`0x${'3'.padStart(64, '0')}`);
    expect(other.error.message).toBe('execution reverted');
  });

  it("gives the Safe's code and slot 0, and nothing for any other address or slot", async () => {
    const get = async (method: string, params: unknown[]) =>
      (await rpc({ jsonrpc: '2.0', id: 1, method, params })).result;
    expect(await get('eth_getCode', [SAFE, 'latest'])).toBe(SAFE_PROXY_CODE);
    expect(await get('eth_getCode', [OTHER, 'latest'])).toBe('0x');
    expect(await get('eth_getStorageAt', [SAFE, '0x0', 'latest'])).toBe(
      '0x000000000000000000000000edd160febbd92e350d4d398fb636302fccd67c7e'
    );
    expect(await get('eth_getStorageAt', [SAFE, '0x1', 'latest'])).toBe(`0x${'0'.repeat(64)}`);
    expect(await get('eth_getStorageAt', [OTHER, '0x0', 'latest'])).toBe(`0x${'0'.repeat(64)}`);
  });

  it('refuses every other method, and every other URL', async () => {
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber' })).error.code).toBe(-32601);
    await expect(rpc(call(SAFE, nonce), 'https://rpc.example')).rejects.toThrow('offline');
  });
});
