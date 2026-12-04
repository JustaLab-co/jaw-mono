import {
  AddressSchema,
  CryptoService,
  DEFAULT_CIRCUIT_MANIFEST,
  createEvmEntrypointInteractor,
  createEvmKeystoreInteractor,
  EncryptedStorageService,
  HTTPClient,
  HttpASPDataProvider,
  LocalStorageService,
  NoteComputationService,
  NoteStatus,
  PoolSessionBuilder,
  PoseidonHashService,
  RelayerInteractor,
  ViemRPCInteractor,
  type IKeystoreManager,
  type Note,
  type PoolSession,
  type RelayerInfo,
} from '@0xbow/privacy-pools-v2-sdk';
import { standardErrorCodes } from '@jaw.id/core';
import {
  createPublicClient,
  erc20Abi,
  getAddress,
  http,
  numberToHex,
  sha256,
  stringToBytes,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { bsc } from 'viem/chains';
import { CIRCUITS_BASE_URL, PRIVACY_POOLS, SERVED_CIRCUITS } from './privacy-pools';

/**
 * Spending from a private account, inside keys.jaw.id: wallet_privateTransfer
 * and wallet_privateWithdraw. Every spend needs the revocable key, which only
 * keys derives, so the notes are found, the proof is made and the relayer is
 * called here, and the app gets back a transaction hash.
 *
 * The flow: the screen shows the request (token, amount, recipient). After the
 * passkey, keys finds the account's notes, picks the one to spend and asks the
 * relayer for its fee, and the screen shows that fee. Only after the user
 * confirms it are the proof and the relayed transaction made, from the same
 * request and the same plan.
 */

/** A failure the app is told about, with the EIP-1193 / JSON-RPC code it gets. */
export class SpendError extends Error {
  constructor(
    message: string,
    readonly code: number
  ) {
    super(message);
    this.name = 'SpendError';
  }
}

export type SpendKind = 'transfer' | 'withdraw';

export type TokenInfo = { address: Address; symbol: string; decimals: number; native: boolean };

/** Who a transfer goes to, as keys will pay it. */
export type TransferRecipient = {
  address: Address;
  /** Set when the recipient isn't registered: the notes are encrypted to this key. */
  viewingPublicKey?: Hex;
};

/** One read client per RPC URL: the screen reads the token and the recipient before the passkey. */
export function privacyPoolsClient(rpcUrl: string): PublicClient {
  return createPublicClient({ chain: bsc, transport: http(rpcUrl) }) as PublicClient;
}

function sdkRpc(client: PublicClient, chunkSize?: bigint) {
  return new ViemRPCInteractor({
    // The SDK bundles its own viem, so its PublicClient type is a different (same-shaped) type.
    publicClient: client as unknown as ConstructorParameters<typeof ViemRPCInteractor>[0]['publicClient'],
    ...(chunkSize ? { chunkSize } : {}),
  });
}

export function isNativeToken(token: Address): boolean {
  return getAddress(token) === getAddress(PRIVACY_POOLS.nativeToken);
}

/**
 * The token's symbol and decimals, for the screen. Refused when the pool doesn't
 * take it: there can be no private balance in it.
 */
export async function readToken(client: PublicClient, token: Address): Promise<TokenInfo> {
  const entrypoint = createEvmEntrypointInteractor({
    rpcInteractor: sdkRpc(client),
    contractAddress: PRIVACY_POOLS.entrypoint,
  });
  const native = isNativeToken(token);
  const [config, symbol, decimals] = await Promise.all([
    entrypoint.getAssetConfig(token),
    native ? 'BNB' : client.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }),
    native ? 18 : client.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }),
  ]);
  if (!config.enabled) {
    throw new SpendError(
      `${symbol} is not accepted by Privacy Pools on ${PRIVACY_POOLS.chainName}`,
      standardErrorCodes.rpc.invalidParams
    );
  }
  return { address: getAddress(token), symbol, decimals: Number(decimals), native };
}

/** Whether an account's private account is registered on the keystore (auth policy and viewing key). */
export async function isRegistered(client: PublicClient, account: Address): Promise<boolean> {
  const keystore = createEvmKeystoreInteractor({
    rpcInteractor: sdkRpc(client),
    contractAddress: PRIVACY_POOLS.keystore,
  });
  const [nullifyingKeyHash, viewingKey] = await Promise.all([
    keystore.getNullifyingKeyHash(account),
    keystore.getViewingKey(account),
  ]);
  return BigInt(nullifyingKeyHash) !== 0n && BigInt(viewingKey) !== 0n;
}

/**
 * Who a transfer will pay. A registered recipient is paid with its on-chain key,
 * even when the app also sent one, so an app can't redirect a payment to a key of
 * its own choosing for a registered account. An unregistered one needs the key
 * from the app (a receive code): its own scan finds the notes, and it registers
 * before spending them.
 */
export async function resolveTransferRecipient(
  client: PublicClient,
  owner: Address,
  to: { address: Address; viewingPublicKey?: Hex }
): Promise<TransferRecipient & { registered: boolean }> {
  if (getAddress(to.address) === getAddress(owner)) {
    throw new SpendError(
      'A private transfer to your own account changes nothing',
      standardErrorCodes.rpc.invalidParams
    );
  }
  if (await isRegistered(client, to.address)) return { address: getAddress(to.address), registered: true };
  if (!to.viewingPublicKey) {
    throw new SpendError(
      'The recipient has no private account registered. Ask them for a receive code with their viewing key.',
      standardErrorCodes.rpc.invalidParams
    );
  }
  return { address: getAddress(to.address), viewingPublicKey: to.viewingPublicKey, registered: false };
}

// ── Session ──────────────────────────────────────────────────────────────────

const STORAGE_ROOT = `jaw-keys/privacy-pools/v1/${PRIVACY_POOLS.chainId}`;

/**
 * A Privacy Pools session for `owner` with its full keystore. The notes found so
 * far are kept in keys' localStorage, sealed with a key derived from the viewing
 * key, so the next spend in this browser only scans newer blocks. Losing them
 * loses nothing: a full scan finds every note again.
 */
export async function openSpendSession(params: {
  owner: Address;
  keystore: IKeystoreManager;
  rpcUrl: string;
}): Promise<PoolSession> {
  const { owner, keystore, rpcUrl } = params;
  const client = privacyPoolsClient(rpcUrl);
  return (
    PoolSessionBuilder.fromConfig({
      chainId: PRIVACY_POOLS.chainId,
      rpcUrl,
      ownerAddress: owner,
      deployment: {
        poolAddress: PRIVACY_POOLS.pool,
        entrypointAddress: PRIVACY_POOLS.entrypoint,
        keystoreAddress: PRIVACY_POOLS.keystore,
        aspRegistryAddress: PRIVACY_POOLS.aspRegistry,
        relaySwapsAddress: PRIVACY_POOLS.relaySwaps,
      },
      deploymentBlock: numberToHex(PRIVACY_POOLS.deploymentBlock),
      relayers: [RELAYER],
      keystoreLeafCacheSeed: loadLeafCache('keystore'),
      stateLeafCacheSeed: loadLeafCache('state'),
    })
      .withStorageService(notesStorage(owner, keystore))
      .withAspDataProvider(
        new HttpASPDataProvider({
          aspUrl: PRIVACY_POOLS.aspUrl,
          chainId: PRIVACY_POOLS.chainId,
          entrypointAddress: PRIVACY_POOLS.entrypoint,
          httpClient: new HTTPClient(),
        })
      )
      .withCircuitArtifacts(new CheckedCircuitArtifacts(CIRCUITS_BASE_URL))
      // JAW's RPC serves the whole range since deployment in one request.
      .withRpcInteractor(sdkRpc(client, 2_000_000n))
      .withHashService(await PoseidonHashService.create())
      .withCryptoService(new CryptoService())
      .withKeystoreManager(keystore)
      .create()
  );
}

/** Scans the chain for the account's notes, from where the last scan in this browser stopped. */
export async function findNotes(session: PoolSession): Promise<void> {
  await session.discoverNotes();
  saveLeafCache('keystore', session.exportKeystoreLeafCache());
  const state = session.exportStateLeafCache();
  if (state) saveLeafCache('state', state);
}

function notesStorage(owner: Address, keystore: IKeystoreManager) {
  const { privateKey, publicKey } = keystore.getViewingKeyPair();
  // The prefix carries a hash of the viewing public key, so state sealed under other keys is never read.
  const keyTag = sha256(stringToBytes(publicKey.toLowerCase())).slice(2, 18);
  // A 32-byte key from the viewing private key; sha256 over a domain tag and the key.
  const passphrase = sha256(
    stringToBytes(`jaw-keys/privacy-pools/notes-at-rest/v1:${privateKey.toLowerCase()}`),
    'bytes'
  );
  return new EncryptedStorageService({
    inner: new LocalStorageService({ prefix: `${STORAGE_ROOT}/notes/${owner.toLowerCase()}/${keyTag}/` }),
    passphrase,
    // scrypt slows down guessing a password; this passphrase is a random 32-byte
    // key, so the SDK's lowest allowed cost is enough.
    kdfParams: { N: 1 << 10, r: 8, p: 1, dkLen: 32 },
  });
}

type LeafCache = { toBlock: bigint; leaves: Hex[] };

/** The SDK's leaf caches: public chain data shared by every account, stored as is. */
function loadLeafCache(kind: 'keystore' | 'state'): LeafCache | undefined {
  try {
    const raw = localStorage.getItem(`${STORAGE_ROOT}/leaf-cache/${kind}`);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as { toBlock: string; leaves: Hex[] };
    if (!/^\d+$/.test(parsed.toBlock) || !Array.isArray(parsed.leaves)) return undefined;
    return { toBlock: BigInt(parsed.toBlock), leaves: parsed.leaves };
  } catch {
    return undefined;
  }
}

function saveLeafCache(kind: 'keystore' | 'state', cache: LeafCache | undefined): void {
  if (!cache) return;
  try {
    localStorage.setItem(
      `${STORAGE_ROOT}/leaf-cache/${kind}`,
      JSON.stringify({ toBlock: cache.toBlock.toString(), leaves: cache.leaves })
    );
  } catch {
    // Storage full or blocked: the next scan starts from deployment.
  }
}

/**
 * The circuits keys serves (public/circuits), each checked against the sha256
 * the SDK pins in DEFAULT_CIRCUIT_MANIFEST before it is used, so a file changed
 * on the way, or an LFS pointer served instead of the file, is refused.
 */
export class CheckedCircuitArtifacts {
  constructor(private readonly baseUrl: string) {}

  getWasm(circuit: string) {
    return this.load(circuit, 'wasm', `${circuit}_js/${circuit}.wasm`);
  }
  getProvingKey(circuit: string) {
    return this.load(circuit, 'provingKey', 'groth16_pkey.zkey');
  }
  getVerificationKey(circuit: string) {
    return this.load(circuit, 'verificationKey', 'groth16_vkey.json');
  }

  private async load(circuit: string, kind: 'wasm' | 'provingKey' | 'verificationKey', file: string) {
    if (!(SERVED_CIRCUITS as readonly string[]).includes(circuit)) {
      throw new Error(`keys does not serve the ${circuit} circuit`);
    }
    const pins = (DEFAULT_CIRCUIT_MANIFEST as Record<string, Record<string, string> | undefined>)[circuit];
    const expected = pins?.[`${kind}Sha256`]?.toLowerCase().replace(/^0x/, '');
    if (!expected) throw new Error(`No pinned digest for circuit ${circuit}`);

    const res = await fetch(`${this.baseUrl}/${circuit}/${file}`);
    if (!res.ok) throw new Error(`Could not load circuit ${circuit} (${res.status})`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (sha256(bytes).slice(2) !== expected) throw new Error(`Circuit ${circuit} ${kind} does not match its pin`);
    return bytes;
  }
}

// ── Planning ─────────────────────────────────────────────────────────────────

const RELAYER: RelayerInfo = {
  ...PRIVACY_POOLS.relayer,
  chainId: PRIVACY_POOLS.chainId,
  chainType: 'evm',
  status: 'active',
};

/**
 * The fee shown is the relayer's estimate plus this margin, as "up to". The fee it
 * commits to when the payment is sent must not be above what was shown, or the
 * payment is stopped before anything is proven or sent.
 */
const FEE_MARGIN_PERCENT = 10n;

export type SpendPlan = {
  kind: SpendKind;
  token: Address;
  amount: bigint;
  /** The note spent. One for now: keys serves the one-input circuits only. */
  inputCommitments: Hex[];
  /** What the spent note holds. */
  inputTotal: bigint;
  /** The most the relayer may take, as shown. */
  maxFee: bigint;
  circuit: (typeof SERVED_CIRCUITS)[number];
};

/** The account's approved private balance in a token, summed over its notes. */
export async function spendableNotes(session: PoolSession, token: Address): Promise<Note[]> {
  const { notes } = (await session.exportAccount()) as { notes: Note[] };
  return notes
    .filter((n) => n.status === NoteStatus.ACTIVE && getAddress(n.tokenId) === getAddress(token))
    .sort((a, b) => (BigInt(b.value) > BigInt(a.value) ? 1 : BigInt(b.value) < BigInt(a.value) ? -1 : 0));
}

/**
 * Picks the note to spend and the relayer's fee. Spends from one note: the
 * largest approved note of the token, which must cover the amount and the fee. A
 * transfer has two outputs (the recipient's note and change); a withdrawal one
 * (change), since it pays out of the pool.
 */
export async function planSpend(
  session: PoolSession,
  spend:
    | { kind: 'transfer'; token: Address; amount: bigint }
    | { kind: 'withdraw'; token: Address; amount: bigint; to: Address },
  token: TokenInfo
): Promise<SpendPlan> {
  const notes = await spendableNotes(session, spend.token);
  if (notes.length === 0) {
    throw new SpendError(
      `No approved ${token.symbol} in this private account yet`,
      standardErrorCodes.rpc.invalidInput
    );
  }
  const total = notes.reduce((sum, n) => sum + BigInt(n.value), 0n);
  if (total < spend.amount) {
    throw new SpendError(`More than your approved ${token.symbol} balance`, standardErrorCodes.rpc.invalidInput);
  }
  const note = notes[0];
  const inputTotal = BigInt(note.value);
  if (inputTotal < spend.amount) {
    throw new SpendError(
      `Your ${token.symbol} is split across several deposits, and one payment can spend from one deposit for now. ` +
        'Try a smaller amount.',
      standardErrorCodes.rpc.invalidInput
    );
  }
  const quoted =
    spend.kind === 'transfer'
      ? await quoteFee('transfer', { asset: spend.token, commit: false, inputs: 1, outputs: 2 })
      : await quoteFee('receive', {
          asset: spend.token,
          commit: false,
          inputs: 1,
          outputs: 1,
          recipient: spend.to,
          extraGas: false,
          amount: spend.amount.toString(),
        });
  const maxFee = quoted + (quoted * FEE_MARGIN_PERCENT + 99n) / 100n;
  if (inputTotal < spend.amount + maxFee) {
    throw new SpendError(
      'Not enough left for the relayer fee. Try a slightly smaller amount.',
      standardErrorCodes.rpc.invalidInput
    );
  }
  return {
    kind: spend.kind,
    token: spend.token,
    amount: spend.amount,
    inputCommitments: [note.commitment],
    inputTotal,
    maxFee,
    circuit: spend.kind === 'transfer' ? 'transact_1x2' : 'transact_1x1',
  };
}

/** The relayer's current fee for a payment of this shape, without committing to it. */
async function quoteFee(kind: 'transfer' | 'receive', body: Record<string, unknown>): Promise<bigint> {
  const res = await fetch(`${PRIVACY_POOLS.relayer.url}/v1/quote/evm/${PRIVACY_POOLS.chainId}/${kind}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`The relayer did not quote a fee (${res.status})`);
  const parsed = (await res.json()) as { feeAmount?: unknown };
  if (typeof parsed.feeAmount !== 'string' || !/^\d+$/.test(parsed.feeAmount)) {
    throw new Error('The relayer sent an unreadable fee');
  }
  return BigInt(parsed.feeAmount);
}

// ── Sending ──────────────────────────────────────────────────────────────────

export type SpendStep = 'proving' | 'relaying';

export type SpendResult = { transactionHash: Hex; fee: bigint };

const FEE_WENT_UP = 'The relayer fee went up after it was shown. Nothing was sent; try again.';

/**
 * Sends the planned transfer through the relayer. The relayer submits it and is
 * paid from the spent note, so no account of the user's is the sender, and no
 * wallet signs: the proof made with the private keys authorizes it.
 */
export async function sendTransfer(
  session: PoolSession,
  plan: SpendPlan,
  recipient: TransferRecipient,
  onStep: (step: SpendStep) => void
): Promise<SpendResult> {
  onStep('proving');
  const prepared = await session.prepareTransfer({
    inputCommitments: plan.inputCommitments,
    amount: toHex(plan.amount),
    tokenId: plan.token,
    recipientDiscoveryData: recipient.viewingPublicKey
      ? {
          publicViewingKey: recipient.viewingPublicKey,
          noteSecretsMap: await noteSecretsFor(recipient.address, plan.inputCommitments.length),
        }
      : { evmAddress: recipient.address },
  } as Parameters<PoolSession['prepareTransfer']>[0]);
  const option = prepared.relayOptions.find(
    (o) => getAddress(o.selectedQuote.relayerInfo.address) === getAddress(PRIVACY_POOLS.relayer.address)
  );
  if (!option) throw new Error("0xbow's relayer did not quote this transfer");
  const commitment = option.selectedQuote.quote.feeCommitment;
  if (getAddress(commitment.asset) !== getAddress(plan.token))
    throw new Error('The relayer quoted the fee in another token');
  const fee = BigInt(commitment.feeAmount);
  if (fee > plan.maxFee) throw new SpendError(FEE_WENT_UP, standardErrorCodes.rpc.transactionRejected);

  onStep('relaying');
  const result = await session.relayTransfer(option);
  if (!result.txReceipt.status) throw new Error('The transfer reverted. Nothing was sent.');
  if (result.spentNullifiersConfirmed === false) {
    throw new Error("The relayer returned a transaction that isn't this transfer");
  }
  return { transactionHash: result.txReceipt.txHash as Hex, fee };
}

/**
 * Pays the planned amount out of the pool to a public address, through the
 * relayer. The recipient and the amount are public; the private account isn't.
 */
export async function sendWithdrawal(
  session: PoolSession,
  plan: SpendPlan,
  to: Address,
  onStep: (step: SpendStep) => void
): Promise<SpendResult> {
  const relayer = new RelayerInteractor({
    relayers: [RELAYER],
    httpClient: new HTTPClient(),
    addressSchema: AddressSchema,
  });
  // The relayer commits to its fee now, for this recipient and amount.
  const quote = await relayer.getWithdrawalQuote(RELAYER, {
    asset: plan.token,
    commit: true,
    recipient: to,
    extraGas: false,
    amount: plan.amount.toString(),
    inputs: plan.inputCommitments.length,
    outputs: 1,
  });
  if (getAddress(quote.feeCommitment.asset) !== getAddress(plan.token)) {
    throw new Error('The relayer quoted the fee in another token');
  }
  if (getAddress(quote.feeCommitment.recipient) !== getAddress(to)) {
    throw new Error('The relayer quoted a different recipient');
  }
  const fee = BigInt(quote.feeAmount);
  if (fee > plan.maxFee) throw new SpendError(FEE_WENT_UP, standardErrorCodes.rpc.transactionRejected);

  onStep('proving');
  const receipt = await session.relayWithdraw({
    inputCommitments: plan.inputCommitments,
    amount: toHex(plan.amount),
    tokenId: plan.token,
    recipientAddress: to,
    selectedQuote: { relayerInfo: RELAYER, quote },
    extraGas: false,
  } as Parameters<PoolSession['relayWithdraw']>[0]);
  if (!receipt.status) throw new Error('The withdrawal reverted. Nothing was paid out.');
  return { transactionHash: receipt.txHash as Hex, fee };
}

/**
 * Fresh note secrets for an unregistered recipient, made the way the SDK makes
 * them for a registered one: one per input note, keyed by
 * `Poseidon(recipient address, secret)`, so the notes belong to that address and
 * only its keys can spend them.
 */
async function noteSecretsFor(recipient: Address, count: number): Promise<Map<Hex, Hex>> {
  const crypto = new CryptoService();
  const notes = new NoteComputationService({ hashService: await PoseidonHashService.create(), cryptoService: crypto });
  const out = new Map<Hex, Hex>();
  for (let i = 0; i < count; i++) {
    const secret = crypto.generateSecret();
    out.set(notes.computeNoteAddressHash(getAddress(recipient), secret), secret);
  }
  return out;
}
