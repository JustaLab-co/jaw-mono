import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  bytesToHex,
  createClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  isAddressEqual,
  multicall3Abi,
  parseAbi,
  type Address,
  type Hex,
} from 'viem';
import { toWebAuthnAccount } from 'viem/account-abstraction';
import { base } from 'viem/chains';
import { JAW_RPC_URL, toJustanAccount } from '@jaw.id/core';

import { RequestModals } from '../components/RequestModals';
import { SDKRequestType } from '../lib/sdk-types';
import type { PopupCommunicator } from '../lib/popup-communicator';

export const ACCOUNT: Address = '0x9fD37D2cF1b32b3f7dBae480bbd44BE3De2A9e0F';
export const CHAIN = { id: base.id, rpcUrl: 'https://rpc.corpus.test/?api-key=corpus' };
export const ORIGIN = 'https://app.example';

/**
 * A passkey that records the challenge it was asked to sign and then refuses,
 * by default the way a user cancelling the prompt does. Everything above it is
 * real: the keys modal, the @jaw.id/ui dialog, core's ERC-7739 wrapping, and
 * viem/ox's WebAuthn request. The account address is fixed, so no RPC is needed.
 */
export async function corpusAccount(
  refusal: unknown = new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError')
) {
  const passkey = { challenge: undefined as Hex | undefined };
  const owner = toWebAuthnAccount({
    credential: { id: 'corpus-credential', publicKey: `0x04${'11'.repeat(64)}` },
    getFn: async (options) => {
      passkey.challenge = bytesToHex(new Uint8Array(options?.publicKey?.challenge as ArrayBuffer));
      throw refusal;
    },
  });
  const client = createClient({
    chain: base,
    transport: custom({
      request: async () => {
        throw new Error('the signing path must not reach the network');
      },
    }),
  });
  const smart = await toJustanAccount({ client, owners: [owner], address: ACCOUNT });
  // Mirrors Account.resolveSmartAccount: an override equal to the account, or none,
  // signs with it. Any other address would need an on-chain owner scan, so it fails
  // loudly instead of silently signing as the wrong account.
  const resolve = (options?: { address?: Address }) => {
    if (options?.address && options.address.toLowerCase() !== ACCOUNT.toLowerCase()) {
      throw new Error(`corpus harness cannot sign for ${options.address}`);
    }
    return smart;
  };
  const account = {
    signMessage: (message: string, options?: { address?: Address }) => resolve(options).signMessage({ message }),
    signTypedData: (typedData: Parameters<typeof smart.signTypedData>[0], options?: { address?: Address }) =>
      resolve(options).signTypedData(typedData),
  };
  return { account, passkey };
}

export type Decision = 'sign' | 'ack' | 'blocked';

export interface Rendered {
  /** Text a user sees without expanding or hovering anything. */
  visible: string;
  /** Text that appears only on hover: tooltip triggers and icon labels. */
  hovers: string;
  /** True when a label on screen sits in the same row as the value. */
  pair: (label: string, value: string) => boolean;
  /** Everything in the dialog, collapsed sections included. */
  all: string;
  /** The dialog's markup, for what text can't show, such as which image an avatar is. */
  html: string;
  decision: Decision;
  /** Checks the risk box when there is one, then presses the sign button. */
  sign: () => Promise<void>;
  rejection: () => { message: string; code?: number } | undefined;
}

let root: Root | null = null;

/**
 * Waits, after the first render, until the screen has what it needs from the network, so a
 * fixture with a `node` is read once its answers are on screen.
 */
export type Settle = () => Promise<void>;

export async function renderRequest(method: string, params: unknown[], settle?: Settle): Promise<Rendered> {
  let rejection: { message: string; code?: number } | undefined;
  const type =
    method === 'eth_signTypedData_v4' ||
    (method === 'wallet_sign' && (params[0] as { request?: { type?: string } })?.request?.type === '0x01')
      ? SDKRequestType.SIGN_TYPED_DATA
      : SDKRequestType.SIGN_MESSAGE;

  const container = document.createElement('div');
  document.body.appendChild(container);
  const current = createRoot(container);
  root = current;
  await act(async () => {
    current.render(
      <RequestModals
        pendingRequest={{
          origin: ORIGIN,
          type,
          requestId: 'corpus',
          correlationId: 'corpus',
          metadata: { appName: 'Example', appLogoUrl: '' },
          method,
          params,
          chain: CHAIN,
          onApprove: async () => undefined,
          onReject: async (message, code) => {
            rejection = { message, code };
          },
        }}
        communicator={{ requestClose: () => undefined } as unknown as PopupCommunicator}
        apiKey="corpus"
        currentOrigin={ORIGIN}
        txData={null}
        setPhase={() => undefined}
        setError={() => undefined}
        scheduleClose={() => undefined}
        finishDeliveredFlow={() => undefined}
        closeDelayMs={0}
        signDelivered={false}
        connectedAccount={{ address: ACCOUNT, name: null }}
      />
    );
  });

  if (settle) await settle();

  const signButton = [...document.querySelectorAll('button')].find((b) =>
    ['Sign', 'Sign In'].includes(b.textContent?.trim() ?? '')
  );
  const riskBox = document.querySelector<HTMLButtonElement>('button[role="checkbox"]');
  // 'ack' means the risk box is what holds the sign button back, not merely present.
  let decision: Decision = 'sign';
  if (!signButton || signButton.disabled) decision = riskBox ? 'ack' : 'blocked';

  const shown = visibleCopy();
  return {
    visible: shown.textContent ?? '',
    hovers: [...shown.querySelectorAll('[aria-label]')].map((el) => el.getAttribute('aria-label')).join('\n'),
    // A label is a leaf element with exactly that text; its row is its parent.
    pair: (label, value) =>
      [...shown.querySelectorAll('*')].some(
        (el) => el.children.length === 0 && el.textContent === label && el.parentElement?.textContent?.includes(value)
      ),
    all: document.body.textContent ?? '',
    html: document.body.innerHTML,
    decision,
    sign: async () => {
      if (riskBox) await act(async () => riskBox.click());
      await act(async () => signButton?.click());
    },
    rejection: () => rejection,
  };
}

export async function cleanup() {
  const current = root;
  root = null;
  if (current) await act(async () => current.unmount());
  document.body.innerHTML = '';
}

function visibleCopy(): HTMLElement {
  const copy = document.body.cloneNode(true) as HTMLElement;
  // A closed <details> shows only its summary.
  copy.querySelectorAll('details:not([open])').forEach((d) => {
    [...d.children].forEach((c) => c.tagName !== 'SUMMARY' && c.remove());
  });
  return copy;
}

/** The ERC-8213 digests the EIP-712 screen shows under "Digests data". */
export function shownDigests(all: string) {
  const read = (label: string) => new RegExp(`${label}\\D*?(0x[0-9a-f]{64})`).exec(all)?.[1] as Hex | undefined;
  return { domainHash: read('Domain Hash'), messageHash: read('Message Hash'), digest: read('EIP-712 Digest') };
}

/** A Safe's state as the chain would report it. */
export interface SafeState {
  address: Address;
  version: string;
  owners: Address[];
  threshold: string;
  nonce: string;
  /** The implementation it runs: what its storage slot 0 holds, and what `masterCopy()` answers. */
  implementation: Address;
  /** Its runtime code. A Safe 1.5.0 proxy's when absent; anything else answers like a Safe without being one. */
  code?: Hex;
}

/** A Safe 1.5.0 proxy's runtime code, read with `cast code` from a Safe on Base Sepolia. */
export const SAFE_PROXY_CODE: Hex =
  '0x608060405260005463a619486e60003560e01c14156024578060601b606c5260206060f35b3660008037600080366000845af43d6000803e806040573d6000fd5b3d6000f3fea2646970667358221220e61834ebd2d8cd909d362bf67c47ef58fd665df38e6dd036ce65611101d072e964736f6c63430007060033';

const SAFE_READS = parseAbi([
  'function VERSION() view returns (string)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function nonce() view returns (uint256)',
  'function masterCopy() view returns (address)',
]);

/**
 * A node that knows one thing: the state of one Safe. It answers `eth_call` reads of that Safe
 * on the JAW RPC, alone or batched through Multicall3, and `eth_getCode` and `eth_getStorageAt`
 * for its code and slot 0, and refuses everything else, the way the corpus is offline for every
 * other request. Nothing it answers comes from the request signed.
 */
export function safeNode(safe: SafeState): typeof fetch {
  const read = (target: Address, data: Hex): { success: boolean; returnData: Hex } => {
    if (!isAddressEqual(target, safe.address)) return { success: false, returnData: '0x' };
    try {
      const { functionName } = decodeFunctionData({ abi: SAFE_READS, data });
      const result = {
        VERSION: safe.version,
        getOwners: safe.owners,
        getThreshold: BigInt(safe.threshold),
        nonce: BigInt(safe.nonce),
        masterCopy: safe.implementation,
      }[functionName];
      return { success: true, returnData: encodeFunctionResult({ abi: SAFE_READS, functionName, result } as never) };
    } catch {
      return { success: false, returnData: '0x' };
    }
  };
  const ZERO_WORD = `0x${'0'.repeat(64)}`;
  const answer = (rpc: { id: number; method: string; params?: unknown[] }) => {
    const ofSafe = (address: unknown) =>
      typeof address === 'string' && isAddressEqual(address as Address, safe.address);
    if (rpc.method === 'eth_getCode' && rpc.params) {
      return { jsonrpc: '2.0', id: rpc.id, result: ofSafe(rpc.params[0]) ? (safe.code ?? SAFE_PROXY_CODE) : '0x' };
    }
    if (rpc.method === 'eth_getStorageAt' && rpc.params) {
      const slot0 = ofSafe(rpc.params[0]) && BigInt(rpc.params[1] as string) === 0n;
      const result = slot0 ? `0x${safe.implementation.slice(2).toLowerCase().padStart(64, '0')}` : ZERO_WORD;
      return { jsonrpc: '2.0', id: rpc.id, result };
    }
    if (rpc.method !== 'eth_call' || !rpc.params) {
      return { jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'the corpus node only reads the Safe' } };
    }
    const [{ to, data }] = rpc.params as [{ to: Address; data: Hex }];
    try {
      const batch = decodeFunctionData({ abi: multicall3Abi, data });
      if (batch.functionName === 'aggregate3') {
        const results = batch.args[0].map((c) => read(c.target, c.callData));
        return {
          jsonrpc: '2.0',
          id: rpc.id,
          result: encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: results }),
        };
      }
    } catch {
      // Not a Multicall3 batch: a direct read.
    }
    const direct = read(to, data);
    return direct.success
      ? { jsonrpc: '2.0', id: rpc.id, result: direct.returnData }
      : { jsonrpc: '2.0', id: rpc.id, error: { code: 3, message: 'execution reverted' } };
  };
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).startsWith(JAW_RPC_URL)) throw new Error('offline');
    const body = JSON.parse(String(init?.body));
    const reply = Array.isArray(body) ? body.map(answer) : answer(body);
    return new Response(JSON.stringify(reply), { headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
}
