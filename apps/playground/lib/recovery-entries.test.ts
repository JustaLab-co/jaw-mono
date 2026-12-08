import { describe, expect, it } from 'vitest';
import {
  handleGetRecoveryRequest,
  normalizeCancelRecoveryParams,
  normalizeRecoveryRequestParams,
  normalizeSetupRecoveryParams,
  normalizeStartRecoveryParams,
} from '@jaw.id/core';
import { RECOVERY_SETUP_PRESETS, RPC_METHODS, recoverySetupParams, type RpcMethod } from './rpc-methods';
import { WAGMI_METHODS, type WagmiMethod } from './wagmi-methods';

/**
 * What each recovery entry sends for the values in its form, checked against the SDK's own
 * normalizers: the core entries' params go to the provider as they are, and the wagmi entries'
 * arguments reach it in the one-object envelope the hooks' actions wrap them in.
 */

const REQUEST_ID = `0x${'ab'.repeat(32)}`;
const ACCOUNT = '0x2222222222222222222222222222222222222222';
const CONNECTED = '0x3333333333333333333333333333333333333333';
const ALICE = '0xc26C6b8C5732DFEe34819b636292Cd12f2529d51';
const BOB = '0xfD3b04671d74f3FAF68fA3F8cf3e04ace827964e';
const CAROL = '0xB90456De316ed6F08783A9060CA0c6447dBbA04F';
const TWO_DAYS = 172_800;

function coreEntry(method: string): RpcMethod {
  const entry = RPC_METHODS.find((r) => r.method === method);
  if (!entry) throw new Error(`no core entry for ${method}`);
  return entry;
}

function wagmiEntry(method: string): WagmiMethod {
  const entry = WAGMI_METHODS.find((w) => w.method === method);
  if (!entry) throw new Error(`no wagmi entry for ${method}`);
  return entry;
}

/** The envelope a wagmi recovery action sends for the hook's arguments. */
const envelope = (args: Record<string, unknown>) => [args];

/** A guardian address as the SDK holds its commitment: left-padded to 32 bytes. */
const commitmentOf = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;

const refusal = (message: string) =>
  expect.objectContaining({ code: -32602, message: expect.stringContaining(message) });

describe('wallet_setupRecovery entries', () => {
  const core = coreEntry('wallet_setupRecovery');
  const wagmi = wagmiEntry('wallet_setupRecovery');

  it('sends the preset the form names, and the two-guardian preset when none is chosen', () => {
    expect(core.buildParams({ config: 'one' }, {})).toEqual([RECOVERY_SETUP_PRESETS.one]);
    expect(wagmi.buildParams({ config: 'one' }, {})).toEqual(RECOVERY_SETUP_PRESETS.one);
    expect(core.buildParams({}, {})).toEqual([RECOVERY_SETUP_PRESETS.two]);
    expect(wagmi.buildParams({}, {})).toEqual(RECOVERY_SETUP_PRESETS.two);
  });

  it.each([
    ['two', [ALICE, BOB], 2],
    ['one', [CAROL], 1],
  ])(
    'sends the %s preset as a config the SDK accepts, its guardians as padded addresses',
    (config, guardians, threshold) => {
      const expected = {
        recoveries: guardians.map((guardian) => ({ commitment: commitmentOf(guardian), delay: TWO_DAYS })),
        threshold,
      };
      const lower = (normalized: { recoveries: { commitment: string; delay: number }[]; threshold: number }) => ({
        recoveries: normalized.recoveries.map(({ commitment, delay }) => ({
          commitment: commitment.toLowerCase(),
          delay,
        })),
        threshold: normalized.threshold,
      });

      expect(lower(normalizeSetupRecoveryParams(core.buildParams({ config }, {})))).toEqual(expected);
      expect(lower(normalizeSetupRecoveryParams(envelope(wagmi.buildParams({ config }, {}))))).toEqual(expected);
    }
  );

  it('sends the custom guardians and threshold as typed, which the SDK accepts', () => {
    const form = {
      config: 'custom',
      recoveries: JSON.stringify([{ commitment: ACCOUNT, delay: 3600 }]),
      threshold: ' 1 ',
    };

    expect(recoverySetupParams(form)).toEqual({ recoveries: [{ commitment: ACCOUNT, delay: 3600 }], threshold: 1 });
    expect(normalizeSetupRecoveryParams(core.buildParams(form, {}))).toMatchObject({
      recoveries: [{ commitment: commitmentOf(ACCOUNT), delay: 3600 }],
      threshold: 1,
    });
  });

  it('leaves out a custom field left blank, so the SDK refuses the config before any dialog', () => {
    expect(recoverySetupParams({ config: 'custom', recoveries: ' ', threshold: '' })).toEqual({});
    expect(() => normalizeSetupRecoveryParams(core.buildParams({ config: 'custom' }, {}))).toThrow(
      refusal('recoveries is required')
    );
    const noThreshold = { config: 'custom', recoveries: JSON.stringify([{ commitment: ACCOUNT, delay: 0 }]) };
    expect(() => normalizeSetupRecoveryParams(envelope(wagmi.buildParams(noThreshold, {})))).toThrow(
      refusal('threshold is required')
    );
  });

  it('sends a threshold above the guardians as typed, for the SDK to refuse', () => {
    const form = { config: 'custom', recoveries: JSON.stringify([{ commitment: ACCOUNT, delay: 0 }]), threshold: '2' };

    expect(() => normalizeSetupRecoveryParams(core.buildParams(form, {}))).toThrow(
      refusal('threshold 2 exceeds the 1 recovery methods proposed')
    );
  });

  it('sends an empty config for a preset it does not have, which the SDK refuses', () => {
    expect(recoverySetupParams({ config: 'three' })).toEqual({});
    expect(() => normalizeSetupRecoveryParams(core.buildParams({ config: 'three' }, {}))).toThrow(
      refusal('recoveries is required')
    );
  });

  it('fails while building on a guardian list that is not JSON, so nothing is sent', () => {
    expect(() => core.buildParams({ config: 'custom', recoveries: '[{ "commitment": ' }, {})).toThrow(SyntaxError);
    expect(() => wagmi.buildParams({ config: 'custom', recoveries: '[{ "commitment": ' }, {})).toThrow(SyntaxError);
  });

  it('shows the config it sends in its snippet', () => {
    const preset = RECOVERY_SETUP_PRESETS.one;

    expect(core.getCodeSnippet({ config: 'one' })).toContain(
      `params: [${JSON.stringify(preset, null, 2).replace(/\n/g, '\n  ')}]`
    );
    expect(wagmi.getCodeSnippet({ config: 'one' })).toContain(`setupRecovery(${JSON.stringify(preset, null, 2)});`);
  });
});

describe('wallet_getRecovery entries', () => {
  const core = coreEntry('wallet_getRecovery');
  const wagmi = wagmiEntry('wallet_getRecovery');
  const read = (params: unknown[]) => handleGetRecoveryRequest({ method: 'wallet_getRecovery', params }, undefined);

  it('reads the address in the form, else the connected account', () => {
    expect(core.buildParams({ address: ACCOUNT }, { address: CONNECTED })).toEqual([{ address: ACCOUNT }]);
    expect(core.buildParams({}, { address: CONNECTED })).toEqual([{ address: CONNECTED }]);
  });

  it('has the SDK refuse a read with no address and no connection, before anything is fetched', async () => {
    await expect(read(core.buildParams({}, {}))).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining('wallet_getRecovery requires an address parameter'),
    });
  });

  it('has the SDK refuse an address that is not 20 bytes, before anything is fetched', async () => {
    await expect(read(core.buildParams({ address: '0x2222' }, {}))).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining('address must be a 20-byte hex address'),
    });
  });

  it('leaves the wagmi hook without an address when the form has none, so it reads the connected account', () => {
    expect(wagmi.buildParams({ address: ACCOUNT }, {})).toEqual({ address: ACCOUNT });
    expect(wagmi.buildParams({ address: '' }, { address: CONNECTED })).toEqual({ address: undefined });
  });

  it('shows the address it reads in its snippets, and a placeholder or no argument without one', () => {
    expect(core.getCodeSnippet({ address: ACCOUNT })).toContain(`address: '${ACCOUNT}'`);
    expect(core.getCodeSnippet({})).toContain(`address: 'account'`);
    expect(wagmi.getCodeSnippet({ address: ACCOUNT })).toContain(`useRecovery({\n  address: '${ACCOUNT}',\n})`);
    expect(wagmi.getCodeSnippet({})).toContain('useRecovery()');
  });
});

describe('wallet_startRecovery entries', () => {
  const core = coreEntry('wallet_startRecovery');
  const wagmi = wagmiEntry('wallet_startRecovery');

  it('sends the account in the form, which the SDK reads as checksummed', () => {
    const lower = ALICE.toLowerCase();

    expect(normalizeStartRecoveryParams(core.buildParams({ account: lower }, {}))).toEqual({ account: ALICE });
    expect(normalizeStartRecoveryParams(envelope(wagmi.buildParams({ account: lower }, {})))).toEqual({
      account: ALICE,
    });
  });

  it('sends no account when the form has none, which the SDK accepts so the screen asks', () => {
    expect(normalizeStartRecoveryParams(core.buildParams({ account: '' }, { address: CONNECTED }))).toEqual({});
    expect(normalizeStartRecoveryParams(envelope(wagmi.buildParams({}, { address: CONNECTED })))).toEqual({});
  });

  it('sends a malformed account as typed, for the SDK to refuse before any screen opens', () => {
    expect(() => normalizeStartRecoveryParams(core.buildParams({ account: '0x2222' }, {}))).toThrow(
      refusal('account must be a 20-byte hex address')
    );
  });
});

describe.each([
  ['wallet_cancelRecovery', (params: unknown) => normalizeCancelRecoveryParams(params)],
  ['wallet_getRecoveryStatus', (params: unknown) => normalizeRecoveryRequestParams(params, 'wallet_getRecoveryStatus')],
  ['wallet_approveRecovery', (params: unknown) => normalizeRecoveryRequestParams(params, 'wallet_approveRecovery')],
])('%s entries', (method, normalize) => {
  const core = coreEntry(method);
  const wagmi = wagmiEntry(method);

  it('send the request id in the form, which the SDK reads as it is', () => {
    expect(normalize(core.buildParams({ requestId: REQUEST_ID }, {}))).toEqual({ requestId: REQUEST_ID });
    expect(normalize(envelope(wagmi.buildParams({ requestId: REQUEST_ID }, {})))).toEqual({ requestId: REQUEST_ID });
  });

  it('send no request id when the required field is empty, which the SDK refuses before any screen', () => {
    expect(() => normalize(core.buildParams({}, {}))).toThrow(refusal('requestId must be a 32-byte hex value'));
    expect(() => normalize(envelope(wagmi.buildParams({}, {})))).toThrow(
      refusal('requestId must be a 32-byte hex value')
    );
  });

  it('send a request id cut short as typed, which the SDK refuses', () => {
    expect(() => normalize(core.buildParams({ requestId: REQUEST_ID.slice(0, 40) }, {}))).toThrow(
      refusal('requestId must be a 32-byte hex value')
    );
  });

  it('show a placeholder id in their snippets until one is entered', () => {
    expect(core.getCodeSnippet({})).toContain(`params: [{ requestId: '0x...' }]`);
    expect(wagmi.getCodeSnippet({})).toContain(`requestId: '0x...',`);
  });
});
