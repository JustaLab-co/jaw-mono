// @vitest-environment jsdom
// The guardian's approval in the keys popup, with core's Account running for real on a passkey
// stored here: the browser's passkey prompt is the only thing faked, answering with a real P-256
// signature, and each prompt is recorded with the challenge it signed. The recovery backend is
// faked at the network edge, so core's own client runs. The dialog is stubbed and driven through
// its props. What the passkey signs is the request the screen shows, and the app is answered once.
// The rest of this screen's answers are covered through RequestModals/recovery.test.tsx.
import { createHash, generateKeyPairSync, sign as signWithKey } from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import axios, { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import {
  Account,
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  computeRecoveryId,
  computeRequestId,
  recoverTypedData,
  deriveAccountRecordV1,
  type Ceremony,
} from '@jaw.id/core';
import type { RecoveryFailureView } from '@jaw.id/ui';
import { bytesToHex, hashTypedData, type Address, type Hex } from 'viem';

type Props = Record<string, unknown>;
let dialog: Props | null = null;
vi.mock('@jaw.id/ui', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/ui')>()),
  GuardianApproveDialog: (props: Props) => {
    dialog = props;
    return null;
  },
}));

/** The passkey signed in on this device, restored by core as keys restores it. */
let session: { account: Account; key: Hex } | null = null;
vi.mock('../../hooks', () => ({
  useSessionAccount: () => ({
    account: session?.account ?? null,
    isLoading: false,
    error: null,
    walletAddress: session?.account.address ?? null,
    isAuthenticated: true,
  }),
  useAuth: () => ({ publicKey: session?.key ?? null }),
}));

const { GuardianApproveModal } = await import('./index');

const ACCOUNT = '0x2FA8A6b6C0E3c1d6C2D3cB4C1f0d0B6b0e61C41d' as Address;
const SUBJECT = `0x${'44'.repeat(64)}` as Hex;
const SALT = `0x${'22'.repeat(32)}` as Hex;
const REQUEST_ID = computeRequestId(ACCOUNT, SUBJECT, SALT);
const API_KEY = 'test-key';
const APPROVAL = { collected: 1, threshold: 2, queued: false };
const DAY = 86_400_000;
const EXPIRY = new Date(Date.now() + 20 * DAY).toISOString();
const LATER_EXPIRY = new Date(Date.now() + 25 * DAY).toISOString();

/** The request with `key` as its guardian, collecting approvals on Base Sepolia. */
function requestGuardedBy(key: Hex): Ceremony {
  return {
    requestId: REQUEST_ID,
    account: ACCOUNT,
    subject: SUBJECT,
    salt: SALT,
    expiry: EXPIRY,
    createdAt: new Date().toISOString(),
    configChainId: 84532,
    threshold: 2,
    collected: 0,
    guardians: [
      {
        recoveryId: computeRecoveryId(ACCOUNT, SIGNATURE_RECOVERY_PROVIDER_ADDRESS, key),
        provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
        commitment: key,
        delay: 172_800,
        approvedAt: null,
        recognized: true,
      },
    ],
    chains: [
      { chainId: 84532, status: 'COLLECTING', executeAt: null, requestTxHash: null, executeTxHash: null, reason: null },
    ],
  };
}

// The recovery backend, at the network edge.
const original = axios.defaults.adapter;
let served: Ceremony;
let sent: InternalAxiosRequestConfig[];
/** Whether an approval post reaches the backend; one that doesn't gets no answer. */
let reachable: boolean;

/** Every passkey prompt, by the challenge it signed. */
let prompts: Hex[];

/**
 * A passkey of this device the test holds the key of, stored as keys stores it and restored by
 * core. The chain read restoring it makes (the account's code) answers that it is not deployed.
 */
async function signInGuardian() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const key = `0x${Buffer.from(x, 'base64url').toString('hex')}${Buffer.from(y, 'base64url').toString('hex')}` as Hex;
  const get = async (options: { publicKey: { challenge: Uint8Array } }) => {
    const challenge = new Uint8Array(options.publicKey.challenge);
    prompts.push(bytesToHex(challenge));
    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: 'webauthn.get',
        challenge: Buffer.from(challenge).toString('base64url'),
        origin: window.location.origin,
        crossOrigin: false,
      })
    );
    const authenticatorData = Buffer.concat([
      createHash('sha256').update(window.location.hostname).digest(),
      Buffer.from([0x05, 0, 0, 0, 1]),
    ]);
    const signed = Buffer.concat([authenticatorData, createHash('sha256').update(clientDataJSON).digest()]);
    return {
      id: 'cred-guardian',
      type: 'public-key',
      response: { authenticatorData, clientDataJSON, signature: signWithKey('sha256', signed, privateKey) },
    };
  };
  Object.defineProperty(window.navigator, 'credentials', { value: { get }, configurable: true });
  localStorage.setItem(
    'jaw:passkey:accounts',
    JSON.stringify([
      // Stored with the address of the account its key created, as a sign-up stores it.
      {
        username: 'guardian',
        credentialId: 'cred-guardian',
        publicKey: key,
        address: deriveAccountRecordV1(key).address,
        creationDate: EXPIRY,
        isImported: false,
      },
    ])
  );
  const account = await Account.restore({ chainId: 84532, apiKey: API_KEY }, 'cred-guardian', key);
  session = { account, key };
  return key;
}

let root: Root;
let container: HTMLDivElement;
let onApproved: ReturnType<typeof vi.fn>;
let onDone: ReturnType<typeof vi.fn>;
let onError: ReturnType<typeof vi.fn>;

async function open() {
  await act(async () =>
    root.render(
      <GuardianApproveModal
        params={[{ requestId: REQUEST_ID }]}
        chain={{ id: 84532, rpcUrl: `https://rpc.example?api-key=${API_KEY}` }}
        apiKey={API_KEY}
        origin="https://dapp.example"
        appName="Dapp"
        onApproved={onApproved}
        onDone={onDone}
        onError={onError}
      />
    )
  );
  await vi.waitFor(() => expect(dialog?.ceremony).toBeTruthy());
}

const posts = () => sent.filter((request) => request.method === 'post');

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // The chain read restoring the passkey: its account has no code. Everything else is offline.
  vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
    const call = JSON.parse(init?.body ?? '{}') as { id: number; method: string };
    if (!String(url).includes('chainId=84532') || call.method !== 'eth_getCode') throw new Error('offline');
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: '0x' }), {
      headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  dialog = null;
  session = null;
  sent = [];
  prompts = [];
  reachable = true;
  const backend: AxiosAdapter = async (request) => {
    sent.push(request);
    const reply = (data: unknown) => ({
      data: { result: { data, error: null } },
      status: 200,
      statusText: 'OK',
      headers: {},
      config: request,
    });
    if (request.method === 'get' && request.url === `/recovery/v2/ceremonies/${REQUEST_ID}`) return reply(served);
    if (request.method === 'get' && request.url === '/recovery/v2/ceremonies') {
      return reply({ ceremonies: [served], nextCursor: null });
    }
    if (request.method === 'post' && request.url === `/recovery/v2/ceremonies/${REQUEST_ID}/approvals`) {
      if (!reachable) throw new AxiosError('Network Error', 'ERR_NETWORK', request);
      return reply(APPROVAL);
    }
    throw new Error(`unexpected ${request.method} ${request.url}`);
  };
  axios.defaults.adapter = backend;
  onApproved = vi.fn();
  onDone = vi.fn();
  onError = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  axios.defaults.adapter = original;
  delete (window.navigator as unknown as { credentials?: unknown }).credentials;
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('GuardianApproveModal', () => {
  it('has the passkey sign the request the screen shows, with one prompt, and answers the app once', async () => {
    const key = await signInGuardian();
    served = requestGuardedBy(key);
    await open();
    const shown = dialog?.ceremony as Ceremony;
    expect(dialog?.block).toBeNull();
    // The backend now holds another expiry for the same request: what is signed is what was shown.
    served = { ...served, expiry: LATER_EXPIRY };

    const approve = dialog?.onApprove as (ceremony: Ceremony) => Promise<void>;
    await act(async () => {
      await Promise.all([approve(shown), approve(shown)]);
    });

    expect(prompts).toEqual([
      hashTypedData(
        recoverTypedData({ account: shown.account, subject: shown.subject, salt: shown.salt, expiry: shown.expiry })
      ),
    ]);
    expect(shown.expiry).toBe(EXPIRY);
    expect(posts()).toHaveLength(1);
    expect(onApproved).toHaveBeenCalledTimes(1);
    expect(onApproved).toHaveBeenCalledWith(APPROVAL);

    await act(async () => (dialog?.onDone as () => void)());
    expect(onApproved).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  // Sending the approval again from the failure's own button signs it again, so the passkey
  // prompts a second time.
  it.fails(
    'sends an approval that never reached the backend again without asking for the passkey again',
    async () => {
      const key = await signInGuardian();
      served = requestGuardedBy(key);
      reachable = false;
      await open();
      const shown = dialog?.ceremony as Ceremony;

      await act(async () => (dialog?.onApprove as (ceremony: Ceremony) => Promise<void>)(shown));
      await vi.waitFor(() => expect((dialog?.failure as RecoveryFailureView | null)?.onRetry).toBeDefined(), {
        timeout: 10_000,
      });
      expect(prompts, 'the prompts before sending again').toHaveLength(1);

      reachable = true;
      await act(async () => ((dialog?.failure as RecoveryFailureView).onRetry as () => void)());
      await vi.waitFor(() => expect(onApproved).toHaveBeenCalledTimes(1));

      expect(prompts, 'the prompts after sending again').toHaveLength(1);
      const proofs = posts().map((request) => JSON.parse(request.data as string).proof);
      expect(new Set(proofs).size).toBe(1);
    },
    15_000
  );
});
