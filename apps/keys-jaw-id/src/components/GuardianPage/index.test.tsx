// @vitest-environment jsdom
// The guardian page, rendered for real with the recovery backend faked at the network edge (core's
// own client runs) and the browser wallet faked as an injected provider that signs with a real
// key. The passkey path stubs only what WebAuthn would do: the stored account and its signature;
// where the passkey's own prompts are counted, core's Account runs for real on a passkey stored
// here, and only the browser's passkey prompt is faked, answering with a real P-256 signature.
// The page shows only the request its link names, and both ways to approve sign that request as
// it is on screen.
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
  recoveryRequestCode,
  standardErrors,
  toOwnerBytes,
  type Ceremony,
  type CeremonyChain,
  deriveAccountRecordV1,
} from '@jaw.id/core';
import { bytesToHex, hashTypedData, recoverTypedDataAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { GuardianPage } from './index';

const ACCOUNT = '0x2FA8A6b6C0E3c1d6C2D3cB4C1f0d0B6b0e61C41d' as Address;
const SUBJECT = `0x${'44'.repeat(64)}` as Hex;
const SALT = `0x${'22'.repeat(32)}` as Hex;
const REQUEST_ID = computeRequestId(ACCOUNT, SUBJECT, SALT);
const API_KEY = 'keys-recovery-key';
// anvil's third default key: the wallet guardian
const WALLET_GUARDIAN = privateKeyToAccount('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a');
// anvil's fourth: a wallet that guards nothing
const STRANGER = privateKeyToAccount('0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6');
const PASSKEY_KEY = `0x${'51'.repeat(64)}` as Hex;
const PASSKEY_ACCOUNT = '0x3333333333333333333333333333333333333333' as Address;
const APPROVAL = { collected: 1, threshold: 2, queued: false };
const DAY = 86_400_000;
// Core approves only a request that ends within the 30 days a request lasts.
const EXPIRY = new Date(Date.now() + 20 * DAY).toISOString();
const LATER_EXPIRY = new Date(Date.now() + 25 * DAY).toISOString();

const chain = (status: CeremonyChain['status']): CeremonyChain => ({
  chainId: 84532,
  status,
  executeAt: null,
  requestTxHash: null,
  executeTxHash: null,
  reason: null,
});

const WALLET_GUARDIAN_METHOD = {
  recoveryId: computeRecoveryId(ACCOUNT, SIGNATURE_RECOVERY_PROVIDER_ADDRESS, toOwnerBytes(WALLET_GUARDIAN.address)),
  provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  commitment: toOwnerBytes(WALLET_GUARDIAN.address),
  delay: 172_800,
  approvedAt: null,
  recognized: true,
};

function ceremony(status: CeremonyChain['status'] = 'COLLECTING'): Ceremony {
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
      WALLET_GUARDIAN_METHOD,
      {
        recoveryId: computeRecoveryId(ACCOUNT, SIGNATURE_RECOVERY_PROVIDER_ADDRESS, PASSKEY_KEY),
        provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
        commitment: PASSKEY_KEY,
        delay: 172_800,
        approvedAt: null,
        recognized: true,
      },
    ],
    chains: [chain(status)],
  };
}

// The recovery backend, at the network edge.
const original = axios.defaults.adapter;
let served: Ceremony;
let sent: InternalAxiosRequestConfig[];
/** The backend's error answer for the request read, or for the approval post, when it gives one. */
let ceremonyFailure: { status: number; error: string } | null;
let approvalFailure: { status: number; error: string } | null;
/** The account's open requests as the list answers them; the request on screen alone when null. */
let listed: Ceremony[] | null;

// The injected browser wallet: shares one account and signs typed data with its real key.
let walletRequests: string[];
/** What the wallet was asked to sign: the signer and the typed data, as the wallet receives them. */
let walletSignRequests: [Address, string][];
function installWallet(signer: ReturnType<typeof privateKeyToAccount>) {
  (window as unknown as { ethereum: unknown }).ethereum = {
    request: async ({ method, params }: { method: string; params?: unknown[] }) => {
      walletRequests.push(method);
      if (method === 'eth_signTypedData_v4') walletSignRequests.push(params as [Address, string]);
      if (method === 'eth_requestAccounts') return [signer.address];
      if (method === 'eth_signTypedData_v4') return signer.signTypedData(JSON.parse((params as [Address, string])[1]));
      throw new Error(`unexpected ${method}`);
    },
  };
}

let container: HTMLDivElement;
let root: Root;

/** Renders the page; `null` is a deployment with no key configured. */
async function show(apiKey: string | null = API_KEY) {
  await act(async () => root.render(<GuardianPage requestId={REQUEST_ID} apiKey={apiKey ?? undefined} />));
}

const text = () => container.textContent ?? '';
const button = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label);
const checkAll = async () => {
  for (const box of [...container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')]) {
    await act(async () => box.click());
  }
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // ENS lookups on mainnet: no names, the short addresses show.
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
  served = ceremony();
  sent = [];
  walletRequests = [];
  walletSignRequests = [];
  ceremonyFailure = null;
  approvalFailure = null;
  listed = null;
  const backend: AxiosAdapter = async (request) => {
    sent.push(request);
    const reply = (data: unknown) => ({
      data: { result: { data, error: null } },
      status: 200,
      statusText: 'OK',
      headers: {},
      config: request,
    });
    const refuse = ({ status, error }: { status: number; error: string }) => {
      const response = {
        data: { result: { data: null, error } },
        status,
        statusText: '',
        headers: {},
        config: request,
      };
      throw new AxiosError(error, 'ERR_BAD_REQUEST', request, null, response);
    };
    if (request.method === 'get' && request.url === `/recovery/v2/ceremonies/${REQUEST_ID}`) {
      return ceremonyFailure ? refuse(ceremonyFailure) : reply(served);
    }
    if (request.method === 'get' && request.url === '/recovery/v2/ceremonies') {
      return reply({ ceremonies: listed ?? [served], nextCursor: null });
    }
    // The account's recovery config, read before its requests: no network answered it here.
    if (request.method === 'get' && request.url === `/recovery/v2/configs/${ACCOUNT}`) {
      return reply({ chains: [] });
    }
    if (request.method === 'post' && request.url === `/recovery/v2/ceremonies/${REQUEST_ID}/approvals`) {
      return approvalFailure ? refuse(approvalFailure) : reply(APPROVAL);
    }
    throw new Error(`unexpected ${request.method} ${request.url}`);
  };
  axios.defaults.adapter = backend;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  container.remove();
  axios.defaults.adapter = original;
  delete (window as unknown as { ethereum?: unknown }).ethereum;
  delete (window.navigator as unknown as { credentials?: unknown }).credentials;
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A passkey stored here, as core's stored-account list holds it. */
const stored = (credentialId: string, publicKey: Hex) => ({
  username: credentialId,
  credentialId,
  publicKey,
  creationDate: '2026-01-01T00:00:00.000Z',
  isImported: false,
});

/** The guardian's passkey, stored here and restored with no prompt; its approve is counted. */
function storedGuardian() {
  const approveRecovery = vi.fn().mockResolvedValue(APPROVAL);
  vi.spyOn(Account, 'getStoredAccounts').mockReturnValue([
    stored('cred-other', `0x${'99'.repeat(64)}`),
    stored('cred-guardian', PASSKEY_KEY),
  ]);
  const restore = vi
    .spyOn(Account, 'restore')
    .mockResolvedValue({ address: PASSKEY_ACCOUNT, getMetadata: () => null, approveRecovery } as never);
  return { approveRecovery, restore };
}

const reads = () => sent.filter((request) => request.method === 'get' && request.url?.endsWith(REQUEST_ID)).length;
const posts = () => sent.filter((request) => request.method === 'post');

/**
 * A guardian's passkey stored on this device, with core's Account running for real on it. The
 * browser's passkey prompt is the only thing faked: it answers with a real P-256 signature, and
 * every prompt is recorded with the challenge it signed. The chain read restoring the account
 * makes (the account's code) answers that it is not deployed; every other request fails.
 */
function devicePasskey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const key = `0x${Buffer.from(x, 'base64url').toString('hex')}${Buffer.from(y, 'base64url').toString('hex')}` as Hex;
  const prompts: Hex[] = [];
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
  vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
    const call = JSON.parse(init?.body ?? '{}') as { id: number; method: string };
    if (!String(url).includes('chainId=84532') || call.method !== 'eth_getCode') throw new Error('offline');
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: '0x' }), {
      headers: { 'Content-Type': 'application/json' },
    });
  });

  const method = {
    recoveryId: computeRecoveryId(ACCOUNT, SIGNATURE_RECOVERY_PROVIDER_ADDRESS, key),
    provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
    commitment: key,
    delay: 172_800,
    approvedAt: null,
    recognized: true,
  };
  /** The request with this passkey as its second guardian. */
  const request = (): Ceremony => ({ ...ceremony(), guardians: [WALLET_GUARDIAN_METHOD, method] });
  return { key, prompts, method, request };
}

/** Signs in with the stored passkey, ticks both checks, and waits for "Approving as". */
async function signInWithStoredPasskey() {
  await show();
  await vi.waitFor(() => expect(button('Approve with passkey')).toBeDefined());
  await checkAll();
  await act(async () => button('Approve with passkey')?.click());
  await vi.waitFor(() => expect(text()).toContain('Approving as'));
}

describe('guardian page', () => {
  it('says recovery approval is unavailable when no key is configured, and reads nothing', async () => {
    await show(null);

    expect(text()).toContain('Recovery approval is unavailable');
    expect(button('Approve with passkey')).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it('opens on who asked, with the request code and until when an approval is valid', async () => {
    await show();
    await vi.waitFor(() => expect(button('Approve with passkey')).toBeDefined());

    expect(text()).toContain('Someone asked to add a new passkey to');
    expect(text()).not.toContain('lost their passkey');
    expect(text()).toContain(`Request code: ${recoveryRequestCode(REQUEST_ID)}.`);
    expect(text()).toContain('Approval valid until');
  });

  it('says what each way to approve does and where the approval counts, instead of claiming no sign-in', async () => {
    await show();
    await vi.waitFor(() => expect(button('Approve with passkey')).toBeDefined());
    await checkAll();

    expect(text()).toContain(
      'With a passkey, you sign in here first, then approve. With a wallet, you sign the approval alone, with no sign-in. Either way, your approval counts on Base Sepolia and costs nothing.'
    );
    expect(text()).not.toContain('One approval counts on every network');
  });

  it('shows a request that is not the one its link names as unverified, with no way to approve', async () => {
    // The backend answers for this id with another request.
    served = { ...ceremony(), salt: `0x${'33'.repeat(32)}` };
    await show();

    await vi.waitFor(() => expect(text()).toContain('This request couldn’t be verified'));
    expect(text()).toContain('What came back for it isn’t the request its link names. Don’t approve it.');
    expect(text()).not.toContain('Someone asked to add a new passkey');
    expect(button('Approve with passkey')).toBeUndefined();
    expect(button('Approve with a wallet')).toBeUndefined();
  });

  it('says a request the backend does not have does not exist, not that the connection failed', async () => {
    ceremonyFailure = { status: 404, error: 'CEREMONY_NOT_FOUND' };
    await show();

    await vi.waitFor(() => expect(text()).toContain('This request doesn’t exist or is no longer available'));
    expect(text()).not.toContain('Check your connection');
    expect(text()).not.toContain('CEREMONY_NOT_FOUND');
    expect(button('Approve with passkey')).toBeUndefined();
  });

  it('shows a request that no longer takes approvals with no way to approve', async () => {
    served = ceremony('REQUESTED');
    await show();

    await vi.waitFor(() => expect(text()).toContain('This request can’t be approved any more'));
    expect(text()).toContain('Enough guardians already approved it.');
    expect(button('Approve with passkey')).toBeUndefined();
    expect(button('Approve with a wallet')).toBeUndefined();
  });

  it('says a request with nothing left to do on any network is no longer open, with no way to approve', async () => {
    served = ceremony('SKIPPED');
    await show();

    await vi.waitFor(() => expect(text()).toContain('This request can’t be approved any more'));
    expect(text()).toContain('This request is no longer open.');
    expect(button('Approve with passkey')).toBeUndefined();
  });

  it('keeps a request on hold open to approval and says approving again sends it', async () => {
    served = { ...ceremony('QUEUE_BLOCKED'), collected: 2 };
    await show();

    await vi.waitFor(() => expect(text()).toContain('This request is on hold'));
    expect(text()).toContain('Approving again sends it on, even if you already approved.');
    expect(text()).not.toContain('can’t be approved any more');
    await checkAll();
    expect(button('Approve with passkey')?.disabled).toBe(false);
    expect(button('Approve with a wallet')?.disabled).toBe(false);
  });

  it('offers no way to approve while the guardians could not be read, and names the network', async () => {
    served = { ...ceremony(), threshold: null, collected: null, guardians: null };
    await show();

    await vi.waitFor(() => expect(text()).toContain('This request’s guardians couldn’t be loaded'));
    expect(text()).toContain('Base Sepolia didn’t answer, so you can’t approve until they load.');
    expect(text()).toContain('Waiting periodCouldn’t be loaded');
    expect(button('Approve with passkey')).toBeUndefined();
    expect(button('Approve with a wallet')).toBeUndefined();
  });

  it('says a request is paused, naming the network, with no way to approve', async () => {
    served = ceremony('DISABLED');
    await show();

    await vi.waitFor(() => expect(text()).toContain('This request is paused'));
    expect(text()).toContain('Recovery is paused on Base Sepolia.');
    expect(button('Approve with passkey')).toBeUndefined();
  });

  it('turns the approve buttons on only once both checks are ticked, and says why they are off', async () => {
    await show();
    await vi.waitFor(() => expect(button('Approve with passkey')).toBeDefined());

    expect(text()).toContain('Before you approve');
    expect(button('Approve with passkey')?.disabled).toBe(true);
    expect(button('Approve with a wallet')?.disabled).toBe(true);
    expect(text()).toContain('Tick both boxes above to approve.');

    await checkAll();

    expect(button('Approve with passkey')?.disabled).toBe(false);
    expect(button('Approve with a wallet')?.disabled).toBe(false);
    expect(text()).not.toContain('Tick both boxes above to approve.');
  });

  it('approves with a browser wallet: it signs the request on screen and the proof is posted with the key', async () => {
    installWallet(WALLET_GUARDIAN);
    await show();
    await vi.waitFor(() => expect(button('Approve with a wallet')).toBeDefined());
    await checkAll();

    await act(async () => button('Approve with a wallet')?.click());

    await vi.waitFor(() => expect(text()).toContain('You approved.'));
    expect(text()).toContain('1 of 2');
    expect(walletRequests).toEqual(['eth_requestAccounts', 'eth_signTypedData_v4']);

    const approval = posts()[0];
    expect(approval?.headers['x-api-key']).toBe(API_KEY);
    const body = JSON.parse(approval?.data as string) as { recoveryId: Hex; proof: Hex };
    expect(body.recoveryId).toBe(WALLET_GUARDIAN_METHOD.recoveryId);
    // The proof recovers to the wallet over core's Recover typed data for this request.
    const signer = await recoverTypedDataAddress({
      ...recoverTypedData({ account: ACCOUNT, subject: SUBJECT, salt: SALT, expiry: served.expiry }),
      signature: body.proof,
    });
    expect(signer).toBe(WALLET_GUARDIAN.address);
  });

  it('has the wallet sign the request as it is on screen, without reading it again', async () => {
    installWallet(WALLET_GUARDIAN);
    const shownExpiry = served.expiry;
    await show();
    await vi.waitFor(() => expect(button('Approve with a wallet')).toBeDefined());
    await checkAll();
    const readsBefore = reads();
    // The backend now holds another expiry for the same request: what is signed is what was shown.
    served = { ...served, expiry: LATER_EXPIRY };

    await act(async () => button('Approve with a wallet')?.click());

    await vi.waitFor(() => expect(text()).toContain('You approved.'));
    expect(reads()).toBe(readsBefore);
    const body = JSON.parse(posts()[0]?.data as string) as { proof: Hex };
    const signer = await recoverTypedDataAddress({
      ...recoverTypedData({ account: ACCOUNT, subject: SUBJECT, salt: SALT, expiry: shownExpiry }),
      signature: body.proof,
    });
    expect(signer).toBe(WALLET_GUARDIAN.address);
  });

  it('says a wallet that guards nothing is not a guardian, before it is asked to sign', async () => {
    installWallet(STRANGER);
    await show();
    await vi.waitFor(() => expect(button('Approve with a wallet')).toBeDefined());
    await checkAll();

    await act(async () => button('Approve with a wallet')?.click());

    await vi.waitFor(() => expect(text()).toContain('This account isn’t a guardian of'));
    expect(walletRequests).toEqual(['eth_requestAccounts']);
    expect(posts()).toEqual([]);
    expect(button('Back')).toBeDefined();
  });

  it('goes back to both ways to approve from "not a guardian", with nothing signed', async () => {
    installWallet(STRANGER);
    await show();
    await vi.waitFor(() => expect(button('Approve with a wallet')).toBeDefined());
    await checkAll();
    await act(async () => button('Approve with a wallet')?.click());
    await vi.waitFor(() => expect(button('Back')).toBeDefined());

    await act(async () => button('Back')?.click());

    expect(text()).not.toContain('isn’t a guardian');
    expect(button('Approve with passkey')).toBeDefined();
    expect(button('Approve with a wallet')).toBeDefined();
    expect(posts()).toEqual([]);
  });

  it('gives a wallet guardian with no browser wallet the way to open this link where their wallet is', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    await show();
    await vi.waitFor(() => expect(button('Approve with a wallet')).toBeDefined());
    await checkAll();

    await act(async () => button('Approve with a wallet')?.click());

    expect(text()).toContain('No browser wallet found');
    expect(text()).toContain(
      'Open this link in your wallet app’s browser, or on a computer with your wallet extension.'
    );
    await act(async () => button('Copy link')?.click());
    expect(writeText).toHaveBeenCalledWith(window.location.href);
    expect(button('Link copied')).toBeDefined();
  });

  it('approves with a passkey stored here: signed in with no prompt, "Approving as", then one approve prompt', async () => {
    const { approveRecovery, restore } = storedGuardian();
    const importAccount = vi.spyOn(Account, 'import');
    await show();
    await vi.waitFor(() => expect(button('Approve with passkey')).toBeDefined());
    await checkAll();

    await act(async () => button('Approve with passkey')?.click());

    // The stored guardian passkey, picked by its key, and no browser prompt to sign in.
    expect(restore).toHaveBeenCalledTimes(1);
    expect(restore.mock.calls[0].slice(1)).toEqual(['cred-guardian', PASSKEY_KEY]);
    expect(importAccount).not.toHaveBeenCalled();
    expect(text()).toContain('Approving as');
    expect(approveRecovery).not.toHaveBeenCalled();

    await act(async () => button('Approve')?.click());

    expect(approveRecovery).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(text()).toContain('You approved.'));
    // A full page has nothing to close.
    expect(button('Done')).toBeUndefined();
  });

  it('hands core the request as it is on screen when approving with a passkey, and approves once', async () => {
    // The page reads the request again every 5 seconds. Its clock moves only when the test moves
    // it, so a read counted between the click and the signature is one the approval made.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const { approveRecovery } = storedGuardian();
    let release: () => void = () => undefined;
    let readsWhenSigned: number | undefined;
    approveRecovery.mockImplementation(() => {
      readsWhenSigned = reads();
      return new Promise((resolve) => (release = () => resolve(APPROVAL)));
    });
    await show();
    await vi.waitFor(() => expect(button('Approve with passkey')).toBeDefined());
    await checkAll();
    await act(async () => button('Approve with passkey')?.click());
    const readsBefore = reads();
    served = { ...served, expiry: LATER_EXPIRY };

    const approve = button('Approve');
    await act(async () => {
      approve?.click();
      approve?.click();
    });
    await act(async () => release());

    expect(approveRecovery).toHaveBeenCalledTimes(1);
    const [id, signed] = approveRecovery.mock.calls[0] as [Hex, Ceremony];
    expect(id).toBe(REQUEST_ID);
    // The request the page rendered, with the expiry it showed, not one read again.
    expect(signed).toEqual(expect.objectContaining({ requestId: REQUEST_ID, expiry: EXPIRY }));
    expect(readsWhenSigned).toBe(readsBefore);
    expect(reads()).toBe(readsBefore);

    // The page still reads the request on its timer once the clock moves, so a read is counted
    // when there is one.
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(reads()).toBeGreaterThan(readsBefore);
  });

  it('signs in on the network the request reads its guardians from, not the lowest one', async () => {
    served = {
      ...ceremony(),
      configChainId: 84532,
      chains: [{ ...chain('COLLECTING'), chainId: 1 }, chain('COLLECTING')],
    };
    const { restore } = storedGuardian();
    await show();
    await vi.waitFor(() => expect(button('Approve with passkey')).toBeDefined());
    await checkAll();

    await act(async () => button('Approve with passkey')?.click());

    expect(restore.mock.calls[0][0]).toEqual(expect.objectContaining({ chainId: 84532 }));
  });

  it('says a passkey that guards nothing is not a guardian, before its approve prompt', async () => {
    const approveRecovery = vi.fn();
    const stranger = stored('cred-stranger', `0x${'99'.repeat(64)}`);
    const list = vi.spyOn(Account, 'getStoredAccounts').mockReturnValue([]);
    vi.spyOn(Account, 'import').mockImplementation(async () => {
      list.mockReturnValue([stranger]);
      return {
        address: PASSKEY_ACCOUNT,
        getMetadata: () => ({ credentialId: stranger.credentialId }),
        approveRecovery,
      } as never;
    });
    await show();
    await vi.waitFor(() => expect(button('Approve with passkey')).toBeDefined());
    await checkAll();

    await act(async () => button('Approve with passkey')?.click());

    await vi.waitFor(() => expect(text()).toContain('This account isn’t a guardian of'));
    expect(button('Approve')).toBeUndefined();
    expect(approveRecovery).not.toHaveBeenCalled();
  });

  it('says there is no passkey for the account here when the passkey prompt finds none or is dismissed', async () => {
    vi.spyOn(Account, 'getStoredAccounts').mockReturnValue([]);
    vi.spyOn(Account, 'import').mockRejectedValue(
      Object.assign(new Error('The operation either timed out or was not allowed.'), { name: 'NotAllowedError' })
    );
    await show();
    await vi.waitFor(() => expect(button('Approve with passkey')).toBeDefined());
    await checkAll();

    await act(async () => button('Approve with passkey')?.click());

    expect(text()).toContain(
      'No passkey for this account here. If you created it inside an app, open this link in that app.'
    );
    expect(button('Approve with passkey')?.disabled).toBe(false);
  });

  it("names an expired request as expired when core refuses it, not as someone else's guardian", async () => {
    const { approveRecovery } = storedGuardian();
    approveRecovery.mockRejectedValue(
      standardErrors.rpc.invalidParams({ message: `Recovery request ${REQUEST_ID} expired at 2029-01-01` })
    );
    await show();
    await vi.waitFor(() => expect(button('Approve with passkey')).toBeDefined());
    await checkAll();
    await act(async () => button('Approve with passkey')?.click());

    await act(async () => button('Approve')?.click());

    await vi.waitFor(() => expect(text()).toContain('This request has expired'));
    expect(text()).not.toContain('isn’t a guardian');
  });

  it('says a failure the backend gives no words for in plain words, looks for the approval, and sends it again', async () => {
    const { approveRecovery } = storedGuardian();
    approveRecovery.mockRejectedValueOnce(Object.assign(new Error('CEREMONY_STORE_FAILED'), { status: 500 }));
    await show();
    await vi.waitFor(() => expect(button('Approve with passkey')).toBeDefined());
    await checkAll();
    await act(async () => button('Approve with passkey')?.click());
    const before = reads();

    await act(async () => button('Approve')?.click());

    // Whether it went out is not known: the request is read again, and the approval is not on it.
    await vi.waitFor(() => expect(text()).toContain('Your approval didn’t go through'));
    expect(reads()).toBeGreaterThan(before);
    expect(text()).toContain('It isn’t on the request, so nothing was saved. Try again and confirm it once more.');
    expect(text()).not.toContain('CEREMONY_STORE_FAILED');
    expect(text()).not.toContain('Error:');
    // The notice's button is the way to send it again; Approve waits.
    expect(button('Approve')?.disabled).toBe(true);

    await act(async () => button('Try again')?.click());
    await vi.waitFor(() => expect(text()).toContain('You approved.'));
    expect(approveRecovery).toHaveBeenCalledTimes(2);
  });

  it('looks for a wallet approval that never reached the backend, and sends the same signature again', async () => {
    installWallet(WALLET_GUARDIAN);
    await show();
    await vi.waitFor(() => expect(button('Approve with a wallet')).toBeDefined());
    await checkAll();
    // The post never reaches the backend, until it does.
    const previous = axios.defaults.adapter as AxiosAdapter;
    let reachable = false;
    axios.defaults.adapter = async (request) => {
      if (request.method === 'post' && !reachable) throw new AxiosError('Network Error', 'ERR_NETWORK', request);
      return previous(request);
    };

    await act(async () => button('Approve with a wallet')?.click());

    // The approval is not on the request read again: sending it again is offered, with no second
    // signature to give.
    await vi.waitFor(() => expect(text()).toContain('Your approval didn’t go through'), { timeout: 10_000 });
    expect(text()).toContain('It isn’t on the request, so nothing was saved. Try again.');
    expect(walletRequests.filter((method) => method === 'eth_signTypedData_v4')).toHaveLength(1);

    reachable = true;
    await act(async () => button('Try again')?.click());
    await vi.waitFor(() => expect(text()).toContain('You approved.'));
    expect(walletRequests.filter((method) => method === 'eth_signTypedData_v4')).toHaveLength(1);
    // The same proof both times.
    const proofs = posts().map((request) => JSON.parse(request.data as string).proof);
    expect(new Set(proofs).size).toBe(1);
  }, 15_000);

  it('keeps an approval saved and held by a daily limit on the page as saved, not as a failure', async () => {
    installWallet(WALLET_GUARDIAN);
    approvalFailure = { status: 429, error: 'quota_exceeded: account' };
    await show();
    await vi.waitFor(() => expect(button('Approve with a wallet')).toBeDefined());
    await checkAll();

    await act(async () => button('Approve with a wallet')?.click());

    await vi.waitFor(() =>
      expect(text()).toContain(
        'Your approval was saved. The request is on hold because a daily limit was reached. It moves again when a guardian approves again tomorrow.'
      )
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(text()).not.toContain('Try again');
  });

  it('says why when the request cannot be read for good, and the app’s key is refused, and tells the developer', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    ceremonyFailure = { status: 403, error: 'Forbidden' };
    await show();

    await vi.waitFor(() =>
      expect(text()).toContain('This app isn’t allowed to use recovery right now. Contact the app.')
    );
    expect(text()).not.toContain('tries again on its own');
    expect(warn.mock.calls.filter(([line]) => String(line).includes('access_refused'))).toHaveLength(1);
  });
});

describe('guardian page: what each way to approve signs', () => {
  it('has the passkey sign the request exactly as the page rendered it, with one prompt and one approval posted', async () => {
    const passkey = devicePasskey();
    served = passkey.request();
    const rendered = served;
    await signInWithStoredPasskey();
    // The backend now holds another expiry for the same request: what is signed is what was shown.
    served = { ...served, expiry: LATER_EXPIRY };

    const approve = button('Approve');
    await act(async () => {
      approve?.click();
      approve?.click();
    });

    await vi.waitFor(() => expect(text()).toContain('You approved.'));
    expect(passkey.prompts).toEqual([
      hashTypedData(
        recoverTypedData({
          account: rendered.account,
          subject: rendered.subject,
          salt: rendered.salt,
          expiry: rendered.expiry,
        })
      ),
    ]);
    expect(posts()).toHaveLength(1);
    expect(JSON.parse(posts()[0].data as string).recoveryId).toBe(passkey.method.recoveryId);
  });

  it('asks the wallet to sign the request exactly as the page rendered it, and posts one approval', async () => {
    installWallet(WALLET_GUARDIAN);
    const rendered = served;
    await show();
    await vi.waitFor(() => expect(button('Approve with a wallet')).toBeDefined());
    await checkAll();
    served = { ...served, expiry: LATER_EXPIRY };

    await act(async () => {
      button('Approve with a wallet')?.click();
      button('Approve with a wallet')?.click();
    });

    await vi.waitFor(() => expect(text()).toContain('You approved.'));
    expect(walletSignRequests).toHaveLength(1);
    const [signer, json] = walletSignRequests[0];
    const asked = JSON.parse(json) as {
      domain: Record<string, unknown>;
      types: Record<string, unknown>;
      primaryType: string;
      message: Record<string, unknown>;
    };
    const expected = recoverTypedData({
      account: rendered.account,
      subject: rendered.subject,
      salt: rendered.salt,
      expiry: rendered.expiry,
    });
    expect(signer).toBe(WALLET_GUARDIAN.address);
    // The five-field Recover struct, naming the manager, under the provider's domain.
    expect(asked.primaryType).toBe('Recover');
    expect(asked.types.Recover).toEqual(expected.types.Recover);
    expect(asked.message).toEqual(
      expect.objectContaining({
        salt: rendered.salt,
        subject: rendered.subject,
        expiry: String(expected.message.expiry),
      })
    );
    // The digest the wallet signs is the one of the request rendered, addresses in any case.
    expect(
      hashTypedData({
        domain: asked.domain,
        types: { Recover: asked.types.Recover },
        primaryType: 'Recover',
        message: { ...asked.message, expiry: BigInt(asked.message.expiry as string) },
      } as unknown as Parameters<typeof hashTypedData>[0])
    ).toBe(hashTypedData(expected));
    expect(posts()).toHaveLength(1);
  });

  // Sending a passkey's approval again signs it again, so the passkey prompts a second time; a
  // wallet's approval sent again posts the signature it already gave.
  it.fails(
    'sends a passkey approval that never reached the backend again without asking for the passkey again',
    async () => {
      const passkey = devicePasskey();
      served = passkey.request();
      await signInWithStoredPasskey();
      // The post never reaches the backend, until it does.
      const previous = axios.defaults.adapter as AxiosAdapter;
      let reachable = false;
      axios.defaults.adapter = async (request) => {
        if (request.method === 'post' && !reachable) throw new AxiosError('Network Error', 'ERR_NETWORK', request);
        return previous(request);
      };

      await act(async () => button('Approve')?.click());

      await vi.waitFor(() => expect(text()).toContain('Your approval didn’t go through'), { timeout: 10_000 });
      expect(passkey.prompts, 'the prompts before sending again').toHaveLength(1);

      reachable = true;
      await act(async () => button('Try again')?.click());
      await vi.waitFor(() => expect(text()).toContain('You approved.'));
      // One approval, one prompt: what was signed is posted again.
      expect(passkey.prompts, 'the prompts after sending again').toHaveLength(1);
      const proofs = posts().map((request) => JSON.parse(request.data as string).proof);
      expect(new Set(proofs).size).toBe(1);
    },
    15_000
  );
});

describe('guardian page: what it says when a step does not go through', () => {
  /** A wallet that answers its account and its signature as `answers` says. */
  function installAnsweringWallet(answers: { accounts?: () => unknown; sign?: () => unknown }) {
    (window as unknown as { ethereum: unknown }).ethereum = {
      request: async ({ method }: { method: string }) => {
        walletRequests.push(method);
        if (method === 'eth_requestAccounts') return answers.accounts ? answers.accounts() : [WALLET_GUARDIAN.address];
        if (method === 'eth_signTypedData_v4' && answers.sign) return answers.sign();
        throw new Error(`unexpected ${method}`);
      },
    };
  }

  async function readyToApprove() {
    await show();
    await vi.waitFor(() => expect(button('Approve with a wallet')).toBeDefined());
    await checkAll();
  }

  it('says a link whose id is not a request id is not valid, and reads nothing', async () => {
    await act(async () => root.render(<GuardianPage requestId="0x1234" apiKey={API_KEY} />));

    expect(text()).toContain('This link isn’t valid');
    expect(text()).toContain('Ask for the link again.');
    expect(button('Approve with passkey')).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it('says the request could not be loaded while its reads get no answer, with no way to approve', async () => {
    const previous = axios.defaults.adapter as AxiosAdapter;
    axios.defaults.adapter = async (request) => {
      if (request.method === 'get' && request.url?.endsWith(REQUEST_ID)) {
        throw new AxiosError('Network Error', 'ERR_NETWORK', request);
      }
      return previous(request);
    };
    await show();

    await vi.waitFor(() => expect(text()).toContain('This request couldn’t be loaded'), { timeout: 10_000 });
    expect(text()).toContain('Check your connection. This screen tries again on its own.');
    expect(button('Approve with passkey')).toBeUndefined();
    expect(button('Approve with a wallet')).toBeUndefined();
  }, 15_000);

  it('puts every open request of the account first, naming the one on screen, when more than one is open', async () => {
    const otherSalt = `0x${'33'.repeat(32)}` as Hex;
    const other = { ...ceremony(), requestId: computeRequestId(ACCOUNT, SUBJECT, otherSalt), salt: otherSalt };
    listed = [other, served];
    const previous = axios.defaults.adapter as AxiosAdapter;
    axios.defaults.adapter = async (request) =>
      request.method === 'get' && request.url === `/recovery/v2/ceremonies/${other.requestId}`
        ? {
            data: { result: { data: other, error: null } },
            status: 200,
            statusText: 'OK',
            headers: {},
            config: request,
          }
        : previous(request);
    await show();

    // The list is read with each request's state on its networks, which do not answer here.
    await vi.waitFor(() => expect(text()).toContain('2 recovery requests are open for this account'), {
      timeout: 10_000,
    });
    expect(text()).toContain(`This one: opened`);
    expect(text()).toContain(`code ${recoveryRequestCode(REQUEST_ID)}`);
    expect(text()).toContain(`code ${recoveryRequestCode(other.requestId)}`);
    expect(text()).toContain('Only one of them can be the real one.');
  }, 15_000);

  it('leaves the page as it was when the wallet declines, saying nothing and posting nothing', async () => {
    installAnsweringWallet({
      sign: () => {
        throw Object.assign(new Error('User rejected the request.'), { code: 4001 });
      },
    });
    await readyToApprove();

    await act(async () => button('Approve with a wallet')?.click());

    await vi.waitFor(() => expect(button('Approve with a wallet')?.disabled).toBe(false));
    expect(text()).not.toContain('Try again');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(posts()).toEqual([]);
  });

  it('says the wallet shared no account, and asks it for no signature', async () => {
    installAnsweringWallet({ accounts: () => [] });
    await readyToApprove();

    await act(async () => button('Approve with a wallet')?.click());

    await vi.waitFor(() => expect(text()).toContain('Your wallet didn’t share an account. Try again.'));
    expect(walletRequests).toEqual(['eth_requestAccounts']);
    expect(posts()).toEqual([]);
  });

  it('says the wallet could not sign when it fails before signing, and posts nothing', async () => {
    installAnsweringWallet({
      sign: () => {
        throw new Error('the wallet is locked');
      },
    });
    await readyToApprove();

    await act(async () => button('Approve with a wallet')?.click());

    await vi.waitFor(() => expect(text()).toContain('Your wallet couldn’t sign the approval. Try again.'));
    expect(text()).not.toContain('the wallet is locked');
    expect(posts()).toEqual([]);
    expect(button('Approve with a wallet')?.disabled).toBe(false);
  });

  it('says signing in with the passkey failed when it fails for a reason other than a dismissed prompt', async () => {
    vi.spyOn(Account, 'getStoredAccounts').mockReturnValue([]);
    vi.spyOn(Account, 'import').mockRejectedValue(new Error('fetch failed'));
    await readyToApprove();

    await act(async () => button('Approve with passkey')?.click());

    await vi.waitFor(() =>
      expect(text()).toContain('Couldn’t sign in with this passkey. Check your connection and try again.')
    );
    expect(text()).not.toContain('fetch failed');
    expect(button('Approve with passkey')?.disabled).toBe(false);
  });

  it('goes back from "Approving as" to both ways to approve, with nothing signed', async () => {
    const { approveRecovery } = storedGuardian();
    await readyToApprove();
    await act(async () => button('Approve with passkey')?.click());
    expect(text()).toContain('Approving as');

    await act(async () => button('Back')?.click());

    expect(text()).not.toContain('Approving as');
    expect(button('Approve with passkey')).toBeDefined();
    expect(button('Approve with a wallet')).toBeDefined();
    expect(approveRecovery).not.toHaveBeenCalled();
  });

  it('says the link could not be copied when the browser refuses, so it is taken from the address bar', async () => {
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    });
    await readyToApprove();
    await act(async () => button('Approve with a wallet')?.click());

    await act(async () => button('Copy link')?.click());

    expect(button('Couldn’t copy. Copy it from the address bar.')).toBeDefined();
  });
});
