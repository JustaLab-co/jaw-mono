import { randomBytes } from 'node:crypto';
import {
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  encodePacked,
  getAddress,
  keccak256,
  pad,
  size,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { BrowserContext, Page, Route } from '@playwright/test';

/**
 * The recovery backend, the wallet routes a recovery uses and the chain reads behind them, as the
 * SDK and the keys app reach them on api.justaname.id. A small in-memory model: the account's
 * recovery config per network, its ceremonies, the admin batches it was sent, and what each
 * network's manager and the account answer on chain. Everything it does not model falls through
 * to the suite's own network, which answers the sign-in and 404s the rest.
 *
 * The contract addresses, the selectors and the typed data are written out here rather than
 * taken from the SDK, so the suite checks the SDK against the contracts' interfaces.
 */

/** The recovery contracts: one address on every network. */
export const RECOVERY_MANAGER: Address = '0xdC1131981F1679Ab68B3a58F0FD89E210c0ffb57';
export const SIGNATURE_RECOVERY_PROVIDER: Address = '0x20E42A7f6ab00fde4d3Ff861f7F30BE37B950dEb';
const PERMISSIONS_MANAGER: Address = '0xf1b40E3D5701C04d86F7828f0EB367B9C90901D8';

/** Base Sepolia, the playground's default network, and Ethereum Sepolia. */
export const BASE_SEPOLIA = 84532;
export const SEPOLIA = 11155111;

/** 48 hours, the wait the playground's presets give each guardian. */
export const TWO_DAYS = 172_800;

/** `IRecoveryManager.AdminOpType`, in the Solidity enum order. */
export const AdminOp = { ADD_RECOVERY: 0, REMOVE_RECOVERY: 1, SET_THRESHOLD: 2, CANCEL_REQUEST: 3 } as const;

/** `SignatureRecoveryProvider.RECOVER_TYPEHASH`: the approval names the manager that submits it. */
export const RECOVER_TYPES = {
  Recover: [
    { name: 'manager', type: 'address' },
    { name: 'account', type: 'address' },
    { name: 'subject', type: 'bytes' },
    { name: 'salt', type: 'bytes32' },
    { name: 'expiry', type: 'uint256' },
  ],
} as const;

/** The typed data a guardian signs for a ceremony: the provider's domain, with no chain id. */
export function recoverTypedData(ceremony: Pick<Ceremony, 'account' | 'subject' | 'salt' | 'expiry'>) {
  return {
    domain: { name: 'SignatureRecoveryProvider', version: '1', verifyingContract: SIGNATURE_RECOVERY_PROVIDER },
    types: RECOVER_TYPES,
    primaryType: 'Recover' as const,
    message: {
      manager: RECOVERY_MANAGER,
      account: ceremony.account,
      subject: ceremony.subject,
      salt: ceremony.salt,
      expiry: BigInt(Math.floor(Date.parse(ceremony.expiry) / 1000)),
    },
  };
}

const accountAbi = [
  {
    type: 'function',
    name: 'isOwnerBytes',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'bytes' }],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'nextOwnerIndex',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'ownerAtIndex',
    stateMutability: 'view',
    inputs: [{ name: 'index', type: 'uint256' }],
    outputs: [{ name: '', type: 'bytes' }],
  },
] as const;

/** Multicall3, at the address it has on every network: the keys app folds its reads into it. */
const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';

const multicallAbi = [
  {
    type: 'function',
    name: 'aggregate3',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'calls',
        type: 'tuple[]',
        components: [
          { name: 'target', type: 'address' },
          { name: 'allowFailure', type: 'bool' },
          { name: 'callData', type: 'bytes' },
        ],
      },
    ],
    outputs: [
      {
        name: 'returnData',
        type: 'tuple[]',
        components: [
          { name: 'success', type: 'bool' },
          { name: 'returnData', type: 'bytes' },
        ],
      },
    ],
  },
] as const;

const managerAbi = [
  {
    type: 'function',
    name: 'getRecoveries',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [
      {
        name: 'recoveries',
        type: 'tuple[]',
        components: [
          { name: 'provider', type: 'address' },
          { name: 'commitment', type: 'bytes' },
          { name: 'delay', type: 'uint32' },
        ],
      },
    ],
  },
  {
    type: 'function',
    name: 'recoveryThreshold',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'recoveryRequest',
    stateMutability: 'view',
    inputs: [{ name: 'requestId', type: 'bytes32' }],
    outputs: [
      {
        name: '',
        type: 'tuple',
        components: [
          { name: 'account', type: 'address' },
          { name: 'executeAt', type: 'uint64' },
          { name: 'subject', type: 'bytes' },
        ],
      },
    ],
  },
] as const;

export type CeremonyChainStatus =
  | 'COLLECTING'
  | 'QUEUE_BLOCKED'
  | 'NOT_INCLUDED'
  | 'PENDING'
  | 'REQUESTED'
  | 'EXECUTED'
  | 'CANCELLED'
  | 'CANCEL_NOT_DELIVERED'
  | 'EXPIRED'
  | 'FAILED'
  | 'SKIPPED'
  | 'DISABLED';

export type CeremonyChain = {
  chainId: number;
  status: CeremonyChainStatus;
  executeAt: string | null;
  requestTxHash: Hex | null;
  executeTxHash: Hex | null;
  reason: string | null;
};

export type Guardian = { recoveryId: Hex; provider: Address; commitment: Hex; delay: number };

export type Ceremony = {
  requestId: Hex;
  account: Address;
  subject: Hex;
  salt: Hex;
  expiry: string;
  createdAt: string;
  configChainId: number;
  threshold: number | null;
  collected: number | null;
  guardians: (Guardian & { approvedAt: string | null })[] | null;
  chains: CeremonyChain[];
};

type ChainConfig = {
  chainId: number;
  status: 'OK';
  deployed: boolean;
  enrolled: boolean;
  threshold: number;
  recoveries: Guardian[];
};

export type AdminBatchRequest = {
  account: Address;
  ops: { opType: number; data: Hex }[];
  salt: Hex;
  expiry: number;
  ownerBytes: Hex;
  proof: Hex;
  chainIds: number[];
};

type AdminBatch = { id: Hex; expiry: string; chains: { chainId: number; status: string; txHash: Hex | null }[] };

/** What the manager on one network holds: requests by id. */
type OnChainRequest = { account: Address; executeAt: bigint; subject: Hex };

/** An answer the backend gives instead of the usual one: a status and its envelope error. */
export type BackendRefusal = { status: number; error: string };

/** The id the manager keys a registered recovery by. */
export function recoveryIdOf(account: Address, commitment: Hex): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'bytes' }],
      [account, SIGNATURE_RECOVERY_PROVIDER, commitment]
    )
  );
}

/** The id a ceremony's request has on every network. */
export function requestIdOf(account: Address, subject: Hex, salt: Hex): Hex {
  return keccak256(
    encodeAbiParameters([{ type: 'address' }, { type: 'bytes' }, { type: 'bytes32' }], [account, subject, salt])
  );
}

/** The backend's envelope around an answer. */
const ok = (data: unknown) => ({ result: { data, error: null } });
const refused = (error: string) => ({ result: { data: null, error } });

const salt = (): Hex => toHex(randomBytes(32));
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const now = () => Math.floor(Date.now() / 1000);

export class RecoveryBackend {
  /** The recovery config per network, as the configs read answers it. */
  private readonly configs = new Map<number, ChainConfig>();
  /** The account's owners per network, as `isOwnerBytes` and `ownerAtIndex` answer. */
  private readonly owners = new Map<number, Hex[]>();
  /** The requests each network's manager holds. */
  private readonly onChain = new Map<number, Map<string, OnChainRequest>>();
  private readonly ceremonies = new Map<string, Ceremony>();
  private readonly batches = new Map<string, AdminBatch>();
  /** Ceremony reads answered with a ceremony that is not the one asked for. */
  private readonly swapped = new Set<string>();

  /** What the backend was sent, in order. */
  readonly received = {
    batches: [] as AdminBatchRequest[],
    ceremonies: [] as { account: Address; subject: Hex; salt: Hex }[],
    approvals: [] as { requestId: Hex; recoveryId: Hex; proof: Hex }[],
    passkeyLinks: [] as { address: Address; credentialId: string; publicKey: Hex }[],
  };

  /** The next approval's answer, once stored: a refusal after the backend kept it. */
  approvalRefusal: BackendRefusal | null = null;

  constructor(
    readonly account: Address,
    /** The owner bytes of the account's passkey, as the account holds them. */
    readonly ownerKey: Hex
  ) {}

  /**
   * The account deployed on `chainIds` with the recovery manager as an owner and no guardian yet:
   * a first setup can go to every one of them.
   */
  readyForSetup(chainIds: number[]) {
    for (const chainId of chainIds) {
      this.configs.set(chainId, {
        chainId,
        status: 'OK',
        deployed: true,
        enrolled: true,
        threshold: 1,
        recoveries: [],
      });
      this.owners.set(chainId, [this.ownerKey, pad(PERMISSIONS_MANAGER), pad(RECOVERY_MANAGER)]);
    }
  }

  /**
   * Recovery on, on `chainIds`: `guardians` registered with `delay`, `threshold` of them to approve.
   * A guardian is an address, registered padded to 32 bytes, or a passkey's key as its account
   * holds it, registered as it is.
   */
  setUp(chainIds: number[], guardians: (Address | Hex)[], threshold: number, delay = TWO_DAYS) {
    this.readyForSetup(chainIds);
    const recoveries = guardians.map((guardian) => {
      const commitment = size(guardian) === 20 ? pad(guardian) : guardian;
      return {
        recoveryId: recoveryIdOf(this.account, commitment),
        provider: SIGNATURE_RECOVERY_PROVIDER,
        commitment,
        delay,
      };
    });
    for (const chainId of chainIds) {
      this.configs.set(chainId, {
        chainId,
        status: 'OK',
        deployed: true,
        enrolled: true,
        threshold,
        recoveries,
      });
    }
  }

  /**
   * A request someone opened for the account, with a new passkey as its subject. `requested`
   * networks hold it on chain, waiting out its delay; the others are still collecting approvals.
   */
  openRequest({
    chainIds,
    requested = false,
    subject = toHex(randomBytes(64)),
  }: {
    chainIds: number[];
    requested?: boolean;
    subject?: Hex;
  }): Ceremony {
    const config = this.configs.get(chainIds[0]);
    if (!config) throw new Error('set recovery up on the request’s networks first');
    const requestSalt = salt();
    const requestId = requestIdOf(this.account, subject, requestSalt);
    const executeAt = now() + config.recoveries[0].delay;
    const ceremony: Ceremony = {
      requestId,
      account: this.account,
      subject,
      salt: requestSalt,
      expiry: iso(now() + 30 * 86_400),
      createdAt: iso(now() - 3_600),
      configChainId: Math.min(...chainIds),
      threshold: config.threshold,
      collected: requested ? config.threshold : 0,
      guardians: config.recoveries.map((guardian, i) => ({
        ...guardian,
        approvedAt: requested && i < config.threshold ? iso(now() - 600) : null,
      })),
      chains: chainIds.map((chainId) => ({
        chainId,
        status: requested ? 'REQUESTED' : 'COLLECTING',
        executeAt: requested ? iso(executeAt) : null,
        requestTxHash: requested ? keccak256(toHex(`request ${chainId}`)) : null,
        executeTxHash: null,
        reason: null,
      })),
    };
    this.ceremonies.set(requestId.toLowerCase(), ceremony);
    if (requested) {
      for (const chainId of chainIds) {
        this.requestsOn(chainId).set(requestId.toLowerCase(), {
          account: this.account,
          executeAt: BigInt(executeAt),
          subject,
        });
      }
    }
    return ceremony;
  }

  /** Answers reads of `requestId` with a ceremony whose own fields hash to another id. */
  swapCeremony(requestId: Hex) {
    this.swapped.add(requestId.toLowerCase());
  }

  ceremony(requestId: Hex): Ceremony | undefined {
    return this.ceremonies.get(requestId.toLowerCase());
  }

  /** The batch the backend holds by id. */
  batch(id: Hex): AdminBatch | undefined {
    return this.batches.get(id.toLowerCase());
  }

  /**
   * Every batch lands on every network it was queued on. A cancel that lands removes the request
   * from that network's manager, and the ceremony reads cancelled there.
   */
  landBatches() {
    for (const [key, batch] of this.batches) {
      const request = this.received.batches.find(
        (sent) => keccak256(encodePacked(['address', 'bytes32'], [sent.account, sent.salt])).toLowerCase() === key
      );
      for (const chain of batch.chains) {
        chain.status = 'COMPLETED';
        chain.txHash = keccak256(toHex(`${key} ${chain.chainId}`));
        for (const op of request?.ops ?? []) {
          if (op.opType !== AdminOp.CANCEL_REQUEST) continue;
          const [requestId] = decodeAbiParameters([{ type: 'bytes32' }], op.data);
          this.requestsOn(chain.chainId).delete(requestId.toLowerCase());
          const entry = this.ceremony(requestId)?.chains.find((c) => c.chainId === chain.chainId);
          if (entry) entry.status = 'CANCELLED';
        }
      }
    }
  }

  /** Routes api.justaname.id through this model, ahead of the suite's network. */
  async install(context: BrowserContext) {
    await context.route('https://api.justaname.id/**', (route) => this.answer(route));
  }

  private requestsOn(chainId: number): Map<string, OnChainRequest> {
    let requests = this.onChain.get(chainId);
    if (!requests) this.onChain.set(chainId, (requests = new Map()));
    return requests;
  }

  private async answer(route: Route) {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    // JAW_E2E_DEBUG=1 prints every call the model is asked, as the suite's fixtures print the logs.
    if (process.env.JAW_E2E_DEBUG === '1') console.log(`[api] ${method} ${path}${url.search}`);

    if (path.startsWith('/proxy/v1/rpc') && method === 'POST')
      return this.rpc(route, Number(url.searchParams.get('chainId')));

    let match: RegExpExecArray | null;
    if ((match = /^\/recovery\/v2\/configs\/(0x[0-9a-fA-F]{40})$/.exec(path)) && method === 'GET') {
      const chains = getAddress(match[1]) === this.account ? [...this.configs.values()] : [];
      return route.fulfill({ json: ok({ chains }) });
    }
    if (path === '/recovery/v2/admin-batches' && method === 'POST') {
      const sent = request.postDataJSON() as AdminBatchRequest;
      this.received.batches.push(sent);
      const id = keccak256(encodePacked(['address', 'bytes32'], [sent.account, sent.salt]));
      const batch: AdminBatch = {
        id,
        expiry: iso(sent.expiry),
        chains: sent.chainIds.map((chainId) => ({ chainId, status: 'PENDING', txHash: null })),
      };
      this.batches.set(id.toLowerCase(), batch);
      return route.fulfill({ status: 201, json: ok(batch) });
    }
    if ((match = /^\/recovery\/v2\/admin-batches\/(0x[0-9a-fA-F]{64})$/.exec(path)) && method === 'GET') {
      const batch = this.batch(match[1] as Hex);
      return batch
        ? route.fulfill({ json: ok(batch) })
        : route.fulfill({ status: 404, json: refused('batch_not_found') });
    }
    if (path === '/recovery/v2/ceremonies' && method === 'POST') {
      const sent = request.postDataJSON() as { account: Address; subject: Hex; salt: Hex };
      this.received.ceremonies.push(sent);
      return route.fulfill({ status: 201, json: ok(this.create(sent)) });
    }
    if (path === '/recovery/v2/ceremonies' && method === 'GET') {
      const account = url.searchParams.get('account');
      const pending = url.searchParams.get('pending');
      const open: CeremonyChainStatus[] = [
        'COLLECTING',
        'QUEUE_BLOCKED',
        'PENDING',
        'REQUESTED',
        'DISABLED',
        'CANCEL_NOT_DELIVERED',
      ];
      const ceremonies = [...this.ceremonies.values()]
        .filter((ceremony) => account && ceremony.account.toLowerCase() === account.toLowerCase())
        .filter((ceremony) => pending !== 'true' || ceremony.chains.some((chain) => open.includes(chain.status)))
        .map(({ requestId, account, subject, expiry, createdAt, chains }) => ({
          requestId,
          account,
          subject,
          expiry,
          createdAt,
          chains,
        }));
      return route.fulfill({ json: ok({ ceremonies, nextCursor: null }) });
    }
    if ((match = /^\/recovery\/v2\/ceremonies\/(0x[0-9a-fA-F]{64})\/approvals$/.exec(path)) && method === 'POST') {
      const requestId = match[1] as Hex;
      const sent = request.postDataJSON() as { recoveryId: Hex; proof: Hex };
      this.received.approvals.push({ requestId, ...sent });
      const ceremony = this.ceremony(requestId);
      if (!ceremony) return route.fulfill({ status: 404, json: refused('ceremony_not_found') });
      const guardian = ceremony.guardians?.find(
        (entry) => entry.recoveryId.toLowerCase() === sent.recoveryId.toLowerCase()
      );
      if (guardian && !guardian.approvedAt) {
        guardian.approvedAt = new Date().toISOString();
        ceremony.collected = (ceremony.collected ?? 0) + 1;
      }
      if (this.approvalRefusal) {
        const { status, error } = this.approvalRefusal;
        if (ceremony.collected === ceremony.threshold) {
          for (const chain of ceremony.chains) {
            chain.status = 'QUEUE_BLOCKED';
            chain.reason = error;
          }
        }
        return route.fulfill({ status, json: refused(error) });
      }
      return route.fulfill({
        status: 201,
        json: ok({ collected: ceremony.collected, threshold: ceremony.threshold, queued: false }),
      });
    }
    if ((match = /^\/recovery\/v2\/ceremonies\/(0x[0-9a-fA-F]{64})$/.exec(path)) && method === 'GET') {
      const ceremony = this.ceremony(match[1] as Hex);
      if (!ceremony) return route.fulfill({ status: 404, json: refused('ceremony_not_found') });
      const shown = this.swapped.has(ceremony.requestId.toLowerCase()) ? { ...ceremony, salt: salt() } : ceremony;
      return route.fulfill({ json: ok(shown) });
    }
    if ((match = /^\/wallet\/v2\/accounts\/(0x[0-9a-fA-F]{40})\/passkeys$/.exec(path)) && method === 'POST') {
      const sent = request.postDataJSON() as { credentialId: string; publicKey: Hex };
      this.received.passkeyLinks.push({ address: getAddress(match[1]), ...sent });
      return route.fulfill({ status: 201, json: ok({}) });
    }
    return route.fallback();
  }

  /** A ceremony the recovering user opens: collecting approvals on every network that has recovery on. */
  private create(sent: { account: Address; subject: Hex; salt: Hex }) {
    const requestId = requestIdOf(sent.account, sent.subject, sent.salt);
    const configs = [...this.configs.values()].filter((config) => config.recoveries.length > 0);
    const base = configs[0];
    const ceremony: Ceremony = {
      requestId,
      account: getAddress(sent.account),
      subject: sent.subject,
      salt: sent.salt,
      expiry: iso(now() + 30 * 86_400),
      createdAt: new Date().toISOString(),
      configChainId: base.chainId,
      threshold: base.threshold,
      collected: 0,
      guardians: base.recoveries.map((guardian) => ({ ...guardian, approvedAt: null })),
      chains: configs.map((config) => ({
        chainId: config.chainId,
        status: 'COLLECTING',
        executeAt: null,
        requestTxHash: null,
        executeTxHash: null,
        reason: null,
      })),
    };
    this.ceremonies.set(requestId.toLowerCase(), ceremony);
    const { account, subject, salt: requestSalt, expiry } = ceremony;
    return { requestId, account, subject, salt: requestSalt, expiry };
  }

  /**
   * The chain reads a recovery makes: the account's owners and the manager's requests. Any other
   * call falls through to the suite's network.
   */
  private async rpc(route: Route, chainId: number) {
    const body = route.request().postDataJSON();
    const calls: { id: number; method: string; params?: unknown[] }[] = Array.isArray(body) ? body : [body];
    const answers = calls.map((call) => this.call(call, chainId));
    if (answers.some((answer) => answer === undefined)) return route.fallback();
    const replies = calls.map((call, i) => ({ jsonrpc: '2.0', id: call.id, result: answers[i] }));
    return route.fulfill({ json: Array.isArray(body) ? replies : replies[0] });
  }

  private call(call: { method: string; params?: unknown[] }, chainId: number): unknown {
    if (call.method === 'eth_chainId') return toHex(chainId);
    // A guardian added by address is read for code before a change is signed: the browser
    // wallet's address holds none.
    if (call.method === 'eth_getCode') {
      const [address] = call.params as [Address];
      return getAddress(address) === this.account ? '0x01' : '0x';
    }
    if (call.method !== 'eth_call') return undefined;
    const [{ to, data }] = call.params as [{ to: Address; data: Hex }];
    if (getAddress(to) !== MULTICALL3) return this.read(to, data, chainId);
    // Folded reads: each answered as it would be alone, and one this model does not hold reverts.
    try {
      const { args } = decodeFunctionData({ abi: multicallAbi, data });
      const results = args[0].map(({ target, callData }) => {
        const answer = this.read(target, callData, chainId);
        return answer === undefined
          ? { success: false, returnData: '0x' as Hex }
          : { success: true, returnData: answer };
      });
      return encodeFunctionResult({ abi: multicallAbi, functionName: 'aggregate3', result: results });
    } catch {
      return undefined;
    }
  }

  /** A contract read this model holds the answer to; undefined for any other. */
  private read(to: Address, data: Hex, chainId: number): Hex | undefined {
    if (getAddress(to) === this.account) {
      const owners = this.owners.get(chainId) ?? [];
      try {
        const decoded = decodeFunctionData({ abi: accountAbi, data });
        if (decoded.functionName === 'isOwnerBytes') {
          const [bytes] = decoded.args;
          const owned = owners.some((owner) => owner.toLowerCase() === bytes.toLowerCase());
          return encodeFunctionResult({ abi: accountAbi, functionName: 'isOwnerBytes', result: owned });
        }
        if (decoded.functionName === 'nextOwnerIndex') {
          return encodeFunctionResult({
            abi: accountAbi,
            functionName: 'nextOwnerIndex',
            result: BigInt(owners.length),
          });
        }
        const [index] = decoded.args;
        return encodeFunctionResult({
          abi: accountAbi,
          functionName: 'ownerAtIndex',
          result: owners[Number(index)] ?? '0x',
        });
      } catch {
        return undefined;
      }
    }
    if (getAddress(to) === RECOVERY_MANAGER) {
      try {
        const decoded = decodeFunctionData({ abi: managerAbi, data });
        // The guardians and the threshold the manager holds: the ones the configs read answers,
        // which the SDK checks before it signs a change.
        if (decoded.functionName === 'getRecoveries' || decoded.functionName === 'recoveryThreshold') {
          const config = getAddress(decoded.args[0]) === this.account ? this.configs.get(chainId) : undefined;
          return decoded.functionName === 'getRecoveries'
            ? encodeFunctionResult({
                abi: managerAbi,
                functionName: 'getRecoveries',
                result: (config?.recoveries ?? []).map(({ provider, commitment, delay }) => ({
                  provider,
                  commitment,
                  delay,
                })),
              })
            : encodeFunctionResult({
                abi: managerAbi,
                functionName: 'recoveryThreshold',
                result: BigInt(config?.threshold ?? 0),
              });
        }
        const { args } = decoded;
        const held = this.requestsOn(chainId).get(args[0].toLowerCase());
        return encodeFunctionResult({
          abi: managerAbi,
          functionName: 'recoveryRequest',
          result: held ?? { account: '0x0000000000000000000000000000000000000000', executeAt: 0n, subject: '0x' },
        });
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

/**
 * A browser wallet, the one `window.ethereum` injects, that holds one fixed test key. Typed data
 * is signed in the test process, so the page never sees the key.
 */
export class BrowserWallet {
  readonly account;

  constructor(privateKey: Hex) {
    this.account = privateKeyToAccount(privateKey);
  }

  get address(): Address {
    return this.account.address;
  }

  async install(page: Page) {
    await page.exposeFunction('__jawE2eSignTypedData', async (json: string) => {
      const { domain, types, primaryType, message } = JSON.parse(json);
      delete types.EIP712Domain;
      return this.account.signTypedData({ domain, types, primaryType, message });
    });
    await page.addInitScript((address) => {
      const sign = (window as unknown as { __jawE2eSignTypedData: (json: string) => Promise<string> })
        .__jawE2eSignTypedData;
      (window as unknown as { ethereum: unknown }).ethereum = {
        isE2eWallet: true,
        request: async ({ method, params }: { method: string; params?: unknown[] }) => {
          if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [address];
          if (method === 'eth_chainId') return '0x1';
          if (method === 'eth_signTypedData_v4') {
            const [signer, json] = params as [string, string];
            if (signer.toLowerCase() !== address.toLowerCase()) throw new Error('unknown account');
            return sign(json);
          }
          throw Object.assign(new Error(`${method} is not supported`), { code: 4200 });
        },
        on: () => undefined,
        removeListener: () => undefined,
      };
    }, this.address);
  }
}
