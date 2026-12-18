// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReactNode } from 'react';

vi.mock('../../hooks', () => ({ useChainIconURI: () => undefined, useFeeTokenPrice: () => undefined }));
vi.mock('../ShellDialog', () => ({ ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('../../hooks/useBridgeContracts', async () => {
  const { snapshotContracts } = await import('../../utils/bridgeCalls/table');
  return { useBridgeContracts: () => ({ contracts: snapshotContracts(), settled: true }) };
});
vi.mock('../../hooks/useBridgeBatch', () => ({
  useBridgeBatch: () => ({ bridge: undefined, quoteChecked: true }),
}));
vi.mock('../../hooks/useAddressIdentities', () => ({
  useAddressIdentity: () => ({}),
  useAddressIdentities: () => ({}),
}));
vi.mock('../../hooks/useReverseIdentity', () => ({ useReverseIdentity: () => ({}) }));
vi.mock('../../hooks/useDecodedCalldata', () => ({ useDecodedCalldata: () => undefined }));

import { TransactionDialog } from './index';
import type { PermissionProblem } from '../../utils/permissionExecution';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

async function renderWith(permissionProblem: PermissionProblem) {
  const container = document.createElement('div');
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <TransactionDialog
        open
        onOpenChange={() => undefined}
        transactions={[{ to: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045', value: '0x1', chainId: 8453 }]}
        walletAddress="0x71f2F1c2dc94cDaBFE29Cb355119f8683AE0969b"
        permissionProblem={permissionProblem}
        gasFee=""
        gasFeeLoading={false}
        sponsored={false}
        feeTokens={[]}
        onConfirm={async () => undefined}
        onCancel={() => undefined}
        isProcessing={false}
        networkName="Base"
        mainnetRpcUrl="https://mainnet.example"
      />
    )
  );
  return container.textContent ?? '';
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

describe('TransactionDialog on a permissioned execution', () => {
  it.each([
    ['lookup-failed', 'couldn’t be verified'],
    ['unknown-chain', 'Permission network unreadable'],
    ['self-delegated', 'Self-granted permission'],
  ] as const)('when the check finds %s, which does not block, then no warning shows', async (problem, text) => {
    expect(await renderWith(problem)).not.toContain(text);
  });

  it.each([
    ['revoked', 'Permission unavailable'],
    ['details-mismatch', 'Permission details don’t match'],
    ['expired', 'Permission expired'],
    ['chain-mismatch', 'Wrong network'],
    ['wrong-spender', 'Not the spender'],
    ['call-not-allowed', 'Call not permitted'],
  ] as const)('when the check finds %s, which blocks, then its warning shows', async (problem, text) => {
    expect(await renderWith(problem)).toContain(text);
  });
});
