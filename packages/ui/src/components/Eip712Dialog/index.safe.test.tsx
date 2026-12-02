// @vitest-environment jsdom
// A SafeTx signature (an off-chain approval of a Safe transaction) opens the Safe view; typed
// data that is not exactly a SafeTx a Safe would accept keeps the ordinary typed-data screen.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.stubGlobal('fetch', async () => {
  throw new Error('offline');
});
// The domain card's chain icon would fetch capabilities; the icon is not under test here.
vi.mock('../../hooks', async (original) => ({
  ...(await original<typeof import('../../hooks')>()),
  useChainIconURI: () => null,
}));
vi.mock('../../hooks/useReverseIdentity', () => ({
  useReverseIdentity: () => ({ name: undefined, avatar: undefined }),
}));
vi.mock('../SafeTxView', () => ({
  SafeTxView: ({ safe, nonce, chainId, nativeSymbol }: Record<string, unknown>) =>
    createElement(
      'div',
      { 'data-testid': 'Safe-view' },
      `Safe ${safe} nonce ${nonce} chain ${chainId} ${nativeSymbol}`
    ),
}));

import { Eip712Dialog } from './index';

const SAFE = '0xCebA5C17E9E57ac4DCbbc14d1304F4d98876bEF0';
const ZERO = '0x0000000000000000000000000000000000000000';

const safeTx = (domain: Record<string, unknown> = { chainId: 84532, verifyingContract: SAFE }) => ({
  domain,
  types: {
    EIP712Domain: [
      { name: 'chainId', type: 'uint256' },
      { name: 'verifyingContract', type: 'address' },
    ],
    SafeTx: [
      { name: 'to', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'data', type: 'bytes' },
      { name: 'operation', type: 'uint8' },
      { name: 'safeTxGas', type: 'uint256' },
      { name: 'baseGas', type: 'uint256' },
      { name: 'gasPrice', type: 'uint256' },
      { name: 'gasToken', type: 'address' },
      { name: 'refundReceiver', type: 'address' },
      { name: 'nonce', type: 'uint256' },
    ],
  },
  primaryType: 'SafeTx',
  message: {
    to: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    value: '0',
    data: '0x',
    operation: 0,
    safeTxGas: '0',
    baseGas: '0',
    gasPrice: '0',
    gasToken: ZERO,
    refundReceiver: ZERO,
    nonce: '4',
  },
});

let root: Root | null = null;
afterEach(() => {
  const mounted = root;
  if (mounted) act(() => mounted.unmount());
  document.body.innerHTML = '';
  root = null;
});

async function render(typedData: unknown) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const created = createRoot(container);
  root = created;
  await act(async () => {
    created.render(
      createElement(Eip712Dialog, {
        open: true,
        onOpenChange: () => undefined,
        typedDataJson: JSON.stringify(typedData),
        origin: 'https://agent.example',
        appName: 'Agent',
        accountAddress: '0xaf75c93ec87616FcF06C13baE41DFF436C49740A',
        chainId: 84532,
        onSign: async () => undefined,
        onCancel: () => undefined,
        isProcessing: false,
        isSuccess: false,
        signatureStatus: '',
        canSign: true,
        mainnetRpcUrl: 'https://rpc.example',
      })
    );
  });
}

const safeView = () => document.querySelector('[data-testid="Safe-view"]');
const signButton = () =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Sign') as HTMLButtonElement;

describe('Eip712Dialog, Safe transaction', () => {
  it('shows the Safe view for a SafeTx, with the Safe, the signed nonce and its chain', async () => {
    await render(safeTx());
    expect(safeView()?.textContent).toBe(`Safe ${SAFE} nonce 4 chain 84532 ETH`);
    expect(signButton().disabled).toBe(false);
  });

  it('keeps the raw fields one click away', async () => {
    await render(safeTx());
    expect(document.body.textContent).toContain('Show raw details');
  });

  it.each(['84532', '0x14a34'])(
    'shows the Safe view for a declared EIP712Domain with the chainId given as the string %s',
    async (chainId) => {
      // What viem's walletClient.signTypedData sends for a bigint chainId (Safe's protocol kit). The
      // account signs it with the declared domain, so it approves the same Safe transaction as a
      // number does, and must get the Safe view and its warnings.
      await render(safeTx({ chainId, verifyingContract: SAFE }));
      expect(safeView()?.textContent).toBe(`Safe ${SAFE} nonce 4 chain 84532 ETH`);
    }
  );

  it('does not show the Safe view for typed data a Safe would not accept', async () => {
    // A domain that hashes a name: its signature covers another domain than the Safe's.
    const request = safeTx({ name: 'Safe', chainId: 84532, verifyingContract: SAFE });
    await render({
      ...request,
      types: { ...request.types, EIP712Domain: [{ name: 'name', type: 'string' }, ...request.types.EIP712Domain] },
    });
    expect(safeView()).toBeNull();
  });

  it('shows the Safe view for a domain key the declared EIP712Domain leaves out, which signs as the Safe one', async () => {
    await render(safeTx({ name: 'Safe', chainId: 84532, verifyingContract: SAFE }));
    expect(safeView()?.textContent).toBe(`Safe ${SAFE} nonce 4 chain 84532 ETH`);
  });
});
