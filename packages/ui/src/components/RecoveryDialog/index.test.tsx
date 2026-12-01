// @vitest-environment jsdom
// The setup screen when no network can take a change yet. A network that did not answer the read
// may hold the account's recovery already: the screen names it as not reached and offers no
// transaction, where an account deployed nowhere is offered the one that activates it.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { RecoveryNetwork, RecoveryNetworksPlan } from '@jaw.id/core';

vi.mock('../../hooks', () => ({ useChainIconURI: () => null, useFeeTokenPrice: () => null }));
vi.mock('../../hooks/useChainIcons', () => ({ useChainIcons: () => ({}) }));
vi.mock('../../hooks/useAddressIdentities', () => ({ useAddressIdentities: () => ({}) }));
vi.mock('../ShellDialog', () => ({ ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

const { RecoveryDialog } = await import('./index');

const ACCOUNT = '0x1111111111111111111111111111111111111111';
const GUARDIAN = `0x${'00'.repeat(12)}${'aa'.repeat(20)}` as const;

const notDeployed: RecoveryNetwork = {
  chainId: 84_532,
  status: 'not-deployed',
  enabledByTransaction: true,
  config: { chainId: 84_532, status: 'OK', deployed: false, enrolled: false, threshold: 1, recoveries: [] },
};
const unreachable = (chainId: number): RecoveryNetwork => ({
  chainId,
  status: 'unreachable',
  config: { chainId, status: 'UNREACHABLE', deployed: null, enrolled: null, threshold: null, recoveries: null },
});

let container: HTMLDivElement;
let root: Root;

async function show(plan: RecoveryNetworksPlan) {
  await act(async () =>
    root.render(
      <RecoveryDialog
        open
        onOpenChange={() => undefined}
        accountAddress={ACCOUNT}
        origin="https://playground.jaw.id"
        config={{ recoveries: [{ commitment: GUARDIAN, delay: 172_800 }], threshold: 1 }}
        plan={plan}
        networkName="Base Sepolia"
        chainId={84_532}
        onConfirm={() => undefined}
        onActivate={() => undefined}
        onCancel={() => undefined}
        onDone={() => undefined}
        isProcessing={false}
        mainnetRpcUrl="https://rpc"
      />
    )
  );
  return container.textContent ?? '';
}

const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as
    | HTMLButtonElement
    | undefined;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('when no network can take a change yet', () => {
  it('names the networks that did not answer and offers no transaction', async () => {
    const text = await show({ networks: [notDeployed, unreachable(8453), unreachable(1)] });

    expect(text).toContain('Some recovery settings couldn’t be read');
    expect(text).toContain('Ethereum and Base didn’t answer, so recovery can’t be changed yet.');
    expect(text).not.toContain('isn’t on any network yet');
    expect(button('Activate on Base Sepolia')).toBeUndefined();
    expect(button('Set up recovery')?.disabled).toBe(true);
  });

  it('offers the activation when every network answered and the account is on none', async () => {
    const text = await show({ networks: [notDeployed] });

    expect(text).toContain('Your account isn’t on any network yet');
    expect(button('Activate on Base Sepolia')).toBeDefined();
  });
});
