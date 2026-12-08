import { createPublicKey, verify, createHash } from 'node:crypto';
import {
  decodeAbiParameters,
  getAddress,
  hashTypedData,
  hexToBigInt,
  keccak256,
  pad,
  recoverTypedDataAddress,
  slice,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import type { BrowserContext, Page } from '@playwright/test';

import { Dapp, expect, HTTPS, KEYS_URL, keys, Network, Passkey, test as base, type Dialog } from './fixtures';
import {
  AdminOp,
  BASE_SEPOLIA,
  BrowserWallet,
  RECOVERY_MANAGER,
  RecoveryBackend,
  SEPOLIA,
  TWO_DAYS,
  recoverTypedData,
  recoveryIdOf,
  requestIdOf,
  type AdminBatchRequest,
} from './recovery-backend';
import { PLAYGROUND_URL } from './urls';

/**
 * Account recovery in a real browser: the SDK, the keys app and the playground together, with the
 * recovery backend, the wallet routes and the chain reads answered by a small model of them
 * (`recovery-backend.ts`). Chromium only: the passkeys are the virtual authenticator's.
 *
 * Each flow is driven the way a person drives it, and each ends on what the backend received:
 * the batch an owner signed, the request a recovering user opened, the approval a guardian sent.
 * The signatures are checked against the keys that made them, over typed data written out here
 * from what the backend received, so a signature over anything else fails here.
 */

/** How long a screen may take to settle before the test calls it stuck. */
const SETTLES = 15_000;

/** The guardians of the playground's default preset ("Alice + Bob, 48h, both approve"). */
const ALICE: Address = '0xc26C6b8C5732DFEe34819b636292Cd12f2529d51';
const BOB: Address = '0xfD3b04671d74f3FAF68fA3F8cf3e04ace827964e';

/** A browser-wallet guardian's key: a fixed test key that holds nothing anywhere. */
const GUARDIAN_KEY = keccak256(toHex('jaw e2e guardian'));

const test = base.extend<{ recovery: RecoveryBackend }>({
  recovery: async ({ context, passkey }, use) => {
    const recovery = new RecoveryBackend(passkey.account, passkey.publicKey);
    await recovery.install(context);
    await use(recovery);
  },
});

// The flows here run through the popup, which is what the SDK uses over plain http. The embedded
// dialog is covered by connect-flows and iframe-transport.
test.skip(HTTPS, 'the recovery flows run through the popup: run without JAW_E2E_HTTPS');

/** The typed data an owner signs for an admin batch: the manager's domain, with no chain id. */
function recoveryAdminTypedData(batch: AdminBatchRequest) {
  return {
    domain: { name: 'JustaRecoveryManager', version: '1', verifyingContract: RECOVERY_MANAGER },
    types: {
      RecoveryAdmin: [
        { name: 'account', type: 'address' },
        { name: 'ops', type: 'AdminOp[]' },
        { name: 'salt', type: 'bytes32' },
        { name: 'expiry', type: 'uint256' },
      ],
      AdminOp: [
        { name: 'opType', type: 'uint8' },
        { name: 'data', type: 'bytes' },
      ],
    },
    primaryType: 'RecoveryAdmin' as const,
    message: { account: batch.account, ops: batch.ops, salt: batch.salt, expiry: BigInt(batch.expiry) },
  } as const;
}

/**
 * Whether `proof` is the passkey's WebAuthn assertion over `digest`: the challenge in its client
 * data is the digest, and the P-256 signature over the authenticator data and the client data
 * hash verifies under the passkey's public key.
 */
function passkeySigned(passkey: Passkey, digest: Hex, proof: Hex): boolean {
  const [auth] = decodeAbiParameters(
    [
      {
        type: 'tuple',
        components: [
          { name: 'authenticatorData', type: 'bytes' },
          { name: 'clientDataJSON', type: 'bytes' },
          { name: 'challengeIndex', type: 'uint256' },
          { name: 'typeIndex', type: 'uint256' },
          { name: 'r', type: 'bytes32' },
          { name: 's', type: 'bytes32' },
        ],
      },
    ],
    proof
  );
  const clientData = Buffer.from(auth.clientDataJSON.slice(2), 'hex');
  const { challenge } = JSON.parse(clientData.toString('utf8')) as { challenge: string };
  if (Buffer.from(challenge, 'base64url').toString('hex') !== digest.slice(2).toLowerCase()) return false;

  const key = createPublicKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: Buffer.from(slice(passkey.publicKey, 1, 33).slice(2), 'hex').toString('base64url'),
      y: Buffer.from(slice(passkey.publicKey, 33, 65).slice(2), 'hex').toString('base64url'),
    },
  });
  const signed = Buffer.concat([
    Buffer.from(auth.authenticatorData.slice(2), 'hex'),
    createHash('sha256').update(clientData).digest(),
  ]);
  const signature = Buffer.concat([Buffer.from(auth.r.slice(2), 'hex'), Buffer.from(auth.s.slice(2), 'hex')]);
  return verify('sha256', signed, { key, dsaEncoding: 'ieee-p1363' }, signature);
}

/**
 * The short code both people read out loud: the first 30 bits of keccak256(requestId) in
 * Crockford's base32, as XXX-XXX.
 */
function requestCode(requestId: Hex): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const bits = hexToBigInt(slice(keccak256(requestId), 0, 4)) >> 2n;
  const symbols = Array.from({ length: 6 }, (_, i) => alphabet[Number((bits >> BigInt(25 - 5 * i)) & 31n)]);
  return `${symbols.slice(0, 3).join('')}-${symbols.slice(3).join('')}`;
}

/**
 * A passkey's key as an account and the recovery contracts hold it: x and y, 64 bytes, without the
 * 0x04 that marks an uncompressed point.
 */
function ownerBytesOf(passkey: Passkey): Hex {
  return slice(passkey.publicKey, 1);
}

/**
 * Seeds the playground origin with the account, as an App-Specific sign-up there leaves it, its
 * key stored as `publicKey`.
 */
async function seedPlayground(context: BrowserContext, passkey: Passkey, publicKey: Hex = passkey.publicKey) {
  const page = await context.newPage();
  await page.goto(`${PLAYGROUND_URL}/core`);
  await page.evaluate(
    ({ credentialId, publicKey }) =>
      localStorage.setItem(
        'jaw:passkey:accounts',
        JSON.stringify([
          { credentialId, publicKey, username: 'e2e', creationDate: new Date().toISOString(), isImported: false },
        ])
      ),
    { credentialId: passkey.credentialId, publicKey }
  );
  await page.close();
}

/**
 * Stores the account's address with its passkey on the keys origin, as keys does when it creates
 * or signs in to an account: the owner's warning reads the stored address.
 */
async function storeAddress(context: BrowserContext, passkey: Passkey) {
  const page = await context.newPage();
  await page.goto(KEYS_URL);
  await page.evaluate((address) => {
    const accounts = JSON.parse(localStorage.getItem('jaw:passkey:accounts') ?? '[]');
    localStorage.setItem(
      'jaw:passkey:accounts',
      JSON.stringify(accounts.map((account: object) => ({ ...account, address })))
    );
  }, passkey.account);
  await page.close();
}

/** Signs in on the dialog's account screen, approving the connect when the dialog asks. */
async function signIn(dapp: Dapp, dialog: Dialog) {
  await keys.account(dialog).click();
  const connect = keys.button(dialog, 'Connect');
  await expect
    .poll(async () => (await connect.isVisible()) || (await dapp.result().count()) > 0, { timeout: SETTLES })
    .toBe(true);
  if (await connect.isVisible()) await connect.click();
  await expect(dapp.result()).toHaveText(/^OK/, { timeout: SETTLES });
}

/** The networks and ops of the one batch the backend received, and that the passkey signed it. */
function signedBatch(recovery: RecoveryBackend, passkey: Passkey): AdminBatchRequest {
  expect(recovery.received.batches).toHaveLength(1);
  const [batch] = recovery.received.batches;
  expect(getAddress(batch.account)).toBe(passkey.account);
  expect(batch.ownerBytes.toLowerCase()).toBe(passkey.publicKey.toLowerCase());
  expect(passkeySigned(passkey, hashTypedData(recoveryAdminTypedData(batch)), batch.proof)).toBe(true);
  return batch;
}

/** The ops a first setup of the default preset signs: both guardians added, then both must approve. */
function expectDefaultSetupOps(batch: AdminBatchRequest) {
  const adds = batch.ops.filter((op) => op.opType === AdminOp.ADD_RECOVERY);
  expect(
    adds.map((op) => {
      const [provider, commitment, delay] = decodeAbiParameters(
        [{ type: 'address' }, { type: 'bytes' }, { type: 'uint32' }],
        op.data
      );
      return { provider: getAddress(provider), commitment: commitment.toLowerCase(), delay };
    })
  ).toEqual(
    [ALICE, BOB].map((guardian) => ({
      provider: '0x20E42A7f6ab00fde4d3Ff861f7F30BE37B950dEb',
      commitment: pad(guardian).toLowerCase(),
      delay: TWO_DAYS,
    }))
  );
  const thresholds = batch.ops.filter((op) => op.opType === AdminOp.SET_THRESHOLD);
  expect(thresholds.map((op) => decodeAbiParameters([{ type: 'uint256' }], op.data)[0])).toEqual([2n]);
  expect(batch.ops).toHaveLength(3);
}

test.describe('set up guardians', () => {
  test('App-Specific: the in-app dialog relays the setup and says recovery is on', async ({
    page,
    context,
    passkey,
    recovery,
  }) => {
    await seedPlayground(context, passkey);
    recovery.readyForSetup([BASE_SEPOLIA]);
    const dapp = new Dapp(page, context);
    await page.goto('/core?mode=app-specific');
    await expect(page.getByRole('button', { name: /^Execute/ }).last()).toBeEnabled();

    await dapp.executeWithoutDialog();
    await signIn(dapp, page);

    await dapp.select('Recovery', 'wallet_setupRecovery');
    await dapp.executeWithoutDialog();
    await expect(page.getByText('Set up recovery').first()).toBeVisible({ timeout: SETTLES });
    await expect(page.getByText('Base Sepolia').first()).toBeVisible();
    await page.getByRole('button', { name: 'Set up recovery', exact: true }).click();

    await expect(page.getByText('Turning recovery on')).toBeVisible({ timeout: SETTLES });
    const batch = signedBatch(recovery, passkey);
    expect(batch.chainIds).toEqual([BASE_SEPOLIA]);
    expectDefaultSetupOps(batch);

    recovery.landBatches();
    await expect(page.getByText('Recovery is on')).toBeVisible({ timeout: SETTLES });
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(dapp.result()).toHaveText(/^OK/, { timeout: SETTLES });
    await expect(dapp.response()).toContainText('"door": "relay"');
  });

  test('Cross-Platform: the keys popup relays the setup and says recovery is on', async ({
    dapp,
    passkey,
    recovery,
  }) => {
    recovery.readyForSetup([BASE_SEPOLIA]);
    const connecting = await dapp.execute();
    await signIn(dapp, connecting);
    await dapp.closed(connecting);

    await dapp.select('Recovery', 'wallet_setupRecovery');
    const dialog = await dapp.execute();
    await expect(dialog.getByRole('button', { name: 'Set up recovery', exact: true })).toBeEnabled({
      timeout: SETTLES,
    });
    await expect(dialog.getByText('Base Sepolia').first()).toBeVisible();
    await dialog.getByRole('button', { name: 'Set up recovery', exact: true }).click();

    await expect(dialog.getByText('Turning recovery on')).toBeVisible({ timeout: SETTLES });
    const batch = signedBatch(recovery, passkey);
    expect(batch.chainIds).toEqual([BASE_SEPOLIA]);
    expectDefaultSetupOps(batch);

    recovery.landBatches();
    await expect(dialog.getByText('Recovery is on')).toBeVisible({ timeout: SETTLES });
    await dialog.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(dapp.result()).toHaveText(/^OK/, { timeout: SETTLES });
    await expect(dapp.response()).toContainText('"door": "relay"');
  });
});

test.describe('start a recovery', () => {
  test('"Lost your passkey?" finds the account, makes a new passkey and shows the code and the guardian link', async ({
    dapp,
    passkey,
    recovery,
  }) => {
    recovery.setUp([BASE_SEPOLIA], [ALICE, BOB], 2);
    const dialog = await dapp.execute();
    await expect(keys.accountScreen(dialog)).toBeVisible({ timeout: SETTLES });
    await dialog.getByRole('button', { name: 'Lost your passkey?' }).first().click();

    await expect(dialog.getByText('Recover your account.')).toBeVisible();
    const field = dialog.getByPlaceholder('Name or address');
    await field.fill(passkey.account);
    await field.press('Enter');
    await expect(dialog.getByText('Recovery on', { exact: true })).toBeVisible({ timeout: SETTLES });
    await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(dialog.getByText('New key, same account.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Create new passkey' }).click();

    await expect(dialog.getByText('Ask your guardians.')).toBeVisible({ timeout: SETTLES });
    expect(recovery.received.ceremonies).toHaveLength(1);
    const [opened] = recovery.received.ceremonies;
    expect(getAddress(opened.account)).toBe(passkey.account);
    const requestId = requestIdOf(opened.account, opened.subject, opened.salt);
    // The new passkey is linked to the account under the request's subject.
    expect(recovery.received.passkeyLinks).toEqual([
      expect.objectContaining({ address: passkey.account, publicKey: opened.subject }),
    ]);
    await expect(dialog.getByText(requestCode(requestId))).toBeVisible();
    // The link as the browser normalizes it, with its host on the line above.
    await expect(
      dialog.getByText(new URL(`${KEYS_URL}/recover/approve/${requestId}`).href, { exact: true })
    ).toBeVisible();
    await expect(dialog.getByText(`This link opens a page on ${new URL(KEYS_URL).host}.`)).toBeVisible();

    await dialog.getByRole('button', { name: 'Done for now' }).click();
    await expect(dapp.result()).toHaveText(/^Error/, { timeout: SETTLES });
  });

  test('a recovery start from an app that never connected opens the start screen', async ({ dapp, recovery }) => {
    recovery.setUp([BASE_SEPOLIA], [ALICE, BOB], 2);
    await dapp.select('Recovery', 'wallet_startRecovery');
    const dialog = await dapp.execute();

    await expect(dialog.getByText('Recover your account.')).toBeVisible({ timeout: SETTLES });
    await expect(keys.accountScreen(dialog)).toHaveCount(0);
    await (dialog as Page).close();
    await expect(dapp.result()).toHaveText(/^Error/, { timeout: SETTLES });
  });

  /** Finds the account on the start screen and creates the new passkey that recovers it. */
  async function startFor(dialog: Dialog, account: Address) {
    await expect(dialog.getByText('Recover your account.')).toBeVisible({ timeout: SETTLES });
    const field = dialog.getByPlaceholder('Name or address');
    await field.fill(account);
    await field.press('Enter');
    await expect(dialog.getByText('Recovery on', { exact: true })).toBeVisible({ timeout: SETTLES });
    await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(dialog.getByText('New key, same account.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Create new passkey' }).click();
  }

  /** The request the backend opened, once the app has its answer, and that the answer names it. */
  async function answeredWithRequest(dapp: Dapp, recovery: RecoveryBackend): Promise<Hex> {
    await expect(dapp.result()).toHaveText(/^OK/, { timeout: SETTLES });
    expect(recovery.received.ceremonies).toHaveLength(1);
    const [opened] = recovery.received.ceremonies;
    const requestId = requestIdOf(opened.account, opened.subject, opened.salt);
    await expect(dapp.response()).toContainText(requestId);
    return requestId;
  }

  test('App-Specific: the wallet_startRecovery entry of an app that never connected keeps the status and the guardian link up after the app has its answer', async ({
    page,
    context,
    passkey,
    recovery,
  }) => {
    recovery.setUp([BASE_SEPOLIA], [ALICE, BOB], 2);
    const dapp = new Dapp(page, context);
    await page.goto('/core?mode=app-specific');
    await expect(page.getByRole('button', { name: /^Execute/ }).last()).toBeEnabled();
    await dapp.select('Recovery', 'wallet_startRecovery');
    await dapp.executeWithoutDialog();
    await startFor(page, passkey.account);

    const requestId = await answeredWithRequest(dapp, recovery);
    await expect(page.getByText('Ask your guardians.')).toBeVisible();
    await expect(page.getByText(requestCode(requestId))).toBeVisible();
    const link = `${PLAYGROUND_URL}/recover/approve/${requestId}`;
    await expect(page.getByText(new URL(link).href, { exact: true })).toBeVisible();
    await expect(page.getByText(`This link opens a page on ${new URL(PLAYGROUND_URL).host}.`)).toBeVisible();

    await page.getByRole('button', { name: 'Done for now' }).click();
    await expect(page.getByText('Ask your guardians.')).toHaveCount(0);
  });

  test('Cross-Platform: the wallet_startRecovery entry of an app that never connected keeps the status up in keys after the app has its answer', async ({
    dapp,
    passkey,
    recovery,
  }) => {
    recovery.setUp([BASE_SEPOLIA], [ALICE, BOB], 2);
    await dapp.select('Recovery', 'wallet_startRecovery');
    const dialog = await dapp.execute();
    await startFor(dialog, passkey.account);

    const requestId = await answeredWithRequest(dapp, recovery);
    await expect(dialog.getByText('Ask your guardians.')).toBeVisible();
    await expect(dialog.getByText(requestCode(requestId))).toBeVisible();
    await expect(dialog.getByText(new RegExp(`/recover/approve/${requestId}$`))).toBeVisible();

    await dialog.getByRole('button', { name: 'Done for now' }).click();
    await dapp.closed(dialog);
  });
});

test.describe('guardian page', () => {
  /** Opens the guardian link in a new tab with the browser wallet installed. */
  async function openLink(context: BrowserContext, requestId: Hex, wallet?: BrowserWallet) {
    const page = await context.newPage();
    if (wallet) await wallet.install(page);
    await page.goto(`${KEYS_URL}/recover/approve/${requestId}`);
    return page;
  }

  /** Ticks both checks, which is what turns the ways to approve on. */
  async function confirmChecks(page: Page) {
    await page.getByText(/I contacted .* myself/).click();
    await page.getByText('No one is rushing me.', { exact: false }).click();
  }

  test('a browser-wallet guardian approves the request it is shown', async ({ context, passkey, recovery }) => {
    const wallet = new BrowserWallet(GUARDIAN_KEY);
    recovery.setUp([BASE_SEPOLIA], [wallet.address, BOB], 2);
    const ceremony = recovery.openRequest({ chainIds: [BASE_SEPOLIA] });

    const page = await openLink(context, ceremony.requestId, wallet);
    await expect(page.getByRole('heading', { name: /^Approve a new passkey for/ })).toBeVisible({ timeout: SETTLES });
    await expect(page.getByText(requestCode(ceremony.requestId))).toBeVisible();
    await confirmChecks(page);
    await page.getByRole('button', { name: 'Approve with a wallet' }).click();

    await expect(page.getByText('You approved.')).toBeVisible({ timeout: SETTLES });
    await expect(page.getByText('1 of 2', { exact: true })).toBeVisible();
    expect(recovery.received.approvals).toHaveLength(1);
    const [approval] = recovery.received.approvals;
    expect(approval.requestId).toBe(ceremony.requestId);
    expect(approval.recoveryId).toBe(recoveryIdOf(passkey.account, pad(wallet.address)));
    const signer = await recoverTypedDataAddress({ ...recoverTypedData(ceremony), signature: approval.proof });
    expect(signer).toBe(wallet.address);
  });

  test('a request whose answer is not the one its link names is not shown', async ({ context, recovery }) => {
    const wallet = new BrowserWallet(GUARDIAN_KEY);
    recovery.setUp([BASE_SEPOLIA], [wallet.address, BOB], 2);
    const ceremony = recovery.openRequest({ chainIds: [BASE_SEPOLIA] });
    recovery.swapCeremony(ceremony.requestId);

    const page = await openLink(context, ceremony.requestId, wallet);
    await expect(page.getByText('This request couldn’t be verified')).toBeVisible({ timeout: SETTLES });
    await expect(page.getByRole('button', { name: 'Approve with a wallet' })).toHaveCount(0);
    expect(recovery.received.approvals).toEqual([]);
  });

  test('a request the backend does not have says so', async ({ context }) => {
    const page = await openLink(context, keccak256(toHex('no such request')));
    await expect(page.getByText('This request doesn’t exist or is no longer available')).toBeVisible({
      timeout: SETTLES,
    });
    await expect(page.getByText('Check the link you were sent. Nothing was approved.')).toBeVisible();
  });

  test('an approval stored and then held by a daily limit tells the guardian it was saved and is on hold', async ({
    context,
    recovery,
  }) => {
    const wallet = new BrowserWallet(GUARDIAN_KEY);
    recovery.setUp([BASE_SEPOLIA], [wallet.address, BOB], 1);
    const ceremony = recovery.openRequest({ chainIds: [BASE_SEPOLIA] });
    recovery.approvalRefusal = { status: 429, error: 'quota_exceeded: account' };

    const page = await openLink(context, ceremony.requestId, wallet);
    await expect(page.getByRole('heading', { name: /^Approve a new passkey for/ })).toBeVisible({ timeout: SETTLES });
    await confirmChecks(page);
    await page.getByRole('button', { name: 'Approve with a wallet' }).click();

    await expect(page.getByText('Your approval was saved', { exact: true })).toBeVisible({ timeout: SETTLES });
    await expect(page.getByText(/The request is on hold because a daily limit was reached/)).toBeVisible();
    // Sent once: a held approval is where the request stands, not something to send again.
    expect(recovery.received.approvals).toHaveLength(1);
  });
});

test.describe('App-Specific guardian page', () => {
  test('a recovery started in the playground links to its own approve page, where a passkey guardian approves', async ({
    browser,
    page,
    context,
    passkey,
  }) => {
    // The account being recovered lost its passkey; the test's passkey is one of its two guardians,
    // registered by its key as the contracts hold it.
    const lost = new Passkey();
    const recovery = new RecoveryBackend(lost.account, lost.publicKey);
    await recovery.install(context);
    const guardianKey = ownerBytesOf(passkey);
    recovery.setUp([BASE_SEPOLIA], [guardianKey, BOB], 2);

    // The recovering user starts from the playground's own sign-in screen.
    const dapp = new Dapp(page, context);
    await page.goto('/core?mode=app-specific');
    await expect(page.getByRole('button', { name: /^Execute/ }).last()).toBeEnabled();
    await dapp.executeWithoutDialog();
    await page.getByRole('button', { name: 'Lost your passkey?' }).first().click();

    await expect(page.getByText('Recover your account.')).toBeVisible({ timeout: SETTLES });
    const field = page.getByPlaceholder('Name or address');
    await field.fill(lost.account);
    await field.press('Enter');
    await expect(page.getByText('Recovery on', { exact: true })).toBeVisible({ timeout: SETTLES });
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByText('New key, same account.')).toBeVisible();
    await page.getByRole('button', { name: 'Create new passkey' }).click();

    await expect(page.getByText('Ask your guardians.')).toBeVisible({ timeout: SETTLES });
    expect(recovery.received.ceremonies).toHaveLength(1);
    const [opened] = recovery.received.ceremonies;
    expect(getAddress(opened.account)).toBe(lost.account);
    const requestId = requestIdOf(opened.account, opened.subject, opened.salt);
    // The link opens the playground's own page, on the origin the recovery started from.
    const link = `${PLAYGROUND_URL}/recover/approve/${requestId}`;
    await expect(page.getByText(new URL(link).href, { exact: true })).toBeVisible();

    // The guardian opens it in a browser of their own, where the playground holds their passkey.
    const guardianContext = await browser.newContext();
    try {
      // The passkey service knows the guardian's passkey there too, by the key the playground stored.
      const guardianNetwork = new Network();
      guardianNetwork.passkeys.set(passkey.credentialId, guardianKey);
      await guardianNetwork.install(guardianContext);
      await recovery.install(guardianContext);
      guardianContext.on('page', (tab) => passkey.watch(guardianContext, tab));
      await seedPlayground(guardianContext, passkey, guardianKey);

      const guardian = await guardianContext.newPage();
      await guardian.goto(link);
      await expect(guardian.getByText(requestId, { exact: true })).toBeVisible({ timeout: SETTLES });
      await guardian.getByRole('button', { name: 'Approve with a passkey' }).click();
      await keys.account(guardian).click();

      await expect(guardian.getByRole('heading', { name: /^Approve a new passkey for/ })).toBeVisible({
        timeout: SETTLES,
      });
      await expect(guardian.getByText(requestCode(requestId))).toBeVisible();
      await guardian.getByText(/I contacted .* myself/).click();
      await guardian.getByText('No one is rushing me.', { exact: false }).click();
      await guardian.getByRole('button', { name: 'Approve', exact: true }).click();

      // The page shows what wallet_approveRecovery answered, and the outcome stays up until Done.
      await expect(guardian.locator('main pre')).toHaveText(/^OK/, { timeout: SETTLES });
      await expect(guardian.locator('main pre')).toContainText('"collected": 1');
      await expect(guardian.getByText('You approved.')).toBeVisible();
      await expect(guardian.getByText('1 of 2', { exact: true })).toBeVisible();
      expect(recovery.received.approvals).toHaveLength(1);
      const [approval] = recovery.received.approvals;
      expect(approval.requestId).toBe(requestId);
      expect(approval.recoveryId).toBe(recoveryIdOf(lost.account, guardianKey));
      const ceremony = recovery.ceremony(requestId);
      if (!ceremony) throw new Error('the backend holds no request under the link’s id');
      expect(passkeySigned(passkey, hashTypedData(recoverTypedData(ceremony)), approval.proof)).toBe(true);

      await guardian.getByRole('button', { name: 'Done', exact: true }).click();
      await expect(guardian.getByText('You approved.')).toHaveCount(0);
    } finally {
      await guardianContext.close();
    }
  });
});

test.describe('owner cancel', () => {
  test('the connect screen warns, the review lists the networks, and the cancel lands on both', async ({
    context,
    dapp,
    passkey,
    recovery,
  }) => {
    await storeAddress(context, passkey);
    recovery.setUp([BASE_SEPOLIA, SEPOLIA], [ALICE, BOB], 2);
    const ceremony = recovery.openRequest({ chainIds: [BASE_SEPOLIA, SEPOLIA], requested: true });

    const dialog = await dapp.execute();
    await expect(dialog.getByText('Someone is recovering this account')).toBeVisible({ timeout: SETTLES });
    await dialog.getByRole('button', { name: 'Review and cancel' }).click();

    await expect(dialog.getByText('Cancel this recovery?')).toBeVisible({ timeout: SETTLES });
    await expect(dialog.getByText('Base Sepolia').first()).toBeVisible({ timeout: SETTLES });
    await expect(dialog.getByText('Sepolia', { exact: true }).first()).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel recovery', exact: true }).click();

    await expect(dialog.getByText('Cancel on its way')).toBeVisible({ timeout: SETTLES });
    const batch = signedBatch(recovery, passkey);
    expect([...batch.chainIds].sort()).toEqual([BASE_SEPOLIA, SEPOLIA].sort());
    expect(batch.ops).toEqual([{ opType: AdminOp.CANCEL_REQUEST, data: pad(ceremony.requestId) }]);

    recovery.landBatches();
    await expect(dialog.getByText('Recovery cancelled')).toBeVisible({ timeout: SETTLES });
  });
});
