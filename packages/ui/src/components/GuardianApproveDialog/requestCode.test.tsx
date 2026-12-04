// @vitest-environment jsdom
// The request code is what the recovering user reads to a guardian on a call: the recovering
// user's status screen and the guardian's approval screen show the same code for the same
// request, core's `recoveryRequestCode`, and different codes for different requests.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  computeRequestId,
  recoveryRequestCode,
  type Ceremony,
} from '@jaw.id/core';
import type { Address, Hex } from 'viem';

vi.mock('../../hooks/useReverseIdentity', () => ({
  useReverseIdentity: () => ({ name: null, plainName: null, avatar: null }),
}));
vi.mock('../../hooks/useAddressIdentities', () => ({ useAddressIdentities: () => ({}) }));
vi.mock('../../hooks/useChainIcons', () => ({ useChainIcons: () => ({}) }));
vi.mock('../ShellDialog', () => ({ ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

const { GuardianApproveDialog } = await import('./index');
const { RecoveryStatus } = await import('../RecoveryStartDialog/RecoveryStatus');

const ACCOUNT: Address = '0x2FA8A6b6C0E3c1d6C2D3cB4C1f0d0B6b0e61C41d';
const SUBJECT = `0x${'ab'.repeat(64)}` as Hex;

function ceremony(salt: Hex): Ceremony {
  return {
    requestId: computeRequestId(ACCOUNT, SUBJECT, salt),
    account: ACCOUNT,
    subject: SUBJECT,
    salt,
    expiry: new Date(Date.now() + 30 * 24 * 3_600_000).toISOString(),
    createdAt: new Date().toISOString(),
    configChainId: 8453,
    threshold: 1,
    collected: 0,
    guardians: [
      {
        recoveryId: `0x${'01'.repeat(32)}`,
        provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
        commitment: `0x${'51'.repeat(64)}`,
        delay: 172_800,
        recognized: true,
        approvedAt: null,
      },
    ],
    chains: [
      { chainId: 8453, status: 'COLLECTING', executeAt: null, requestTxHash: null, executeTxHash: null, reason: null },
    ],
  };
}

let container: HTMLDivElement;
let root: Root;

/** The code one screen shows, read from what the user sees. */
async function codeOn(screen: ReactNode, label: RegExp): Promise<string | undefined> {
  await act(async () => root.render(screen));
  return container.textContent?.match(label)?.[1];
}
const statusCode = (value: Ceremony) =>
  codeOn(
    <RecoveryStatus
      ceremony={value}
      approveUrl="https://keys.jaw.id/recover/approve"
      mainnetRpcUrl="https://rpc"
      onDone={() => undefined}
      onOpenAccount={() => undefined}
    />,
    /Your request code: ([0-9A-Z]{3}-[0-9A-Z]{3})\./
  );
const guardianCode = (value: Ceremony) =>
  codeOn(
    <GuardianApproveDialog
      open
      onOpenChange={() => undefined}
      origin="https://playground.jaw.id"
      mainnetRpcUrl="https://rpc"
      ceremony={value}
      guardian="0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a"
      onApprove={() => undefined}
      isApproving={false}
      onCancel={() => undefined}
      onDone={() => undefined}
    />,
    /Request code: ([0-9A-Z]{3}-[0-9A-Z]{3})\./
  );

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

describe('the request code on both screens', () => {
  it('is the same on the recovering user’s screen and the guardian’s, and is core’s code', async () => {
    const request = ceremony(`0x${'01'.repeat(32)}`);
    const recovering = await statusCode(request);
    const guardian = await guardianCode(request);

    expect(recovering).toBeDefined();
    expect(guardian).toBe(recovering);
    expect(recovering).toBe(recoveryRequestCode(request.requestId));
  });

  it('differs between two requests, so a guardian can tell them apart', async () => {
    const first = await guardianCode(ceremony(`0x${'01'.repeat(32)}`));
    const second = await guardianCode(ceremony(`0x${'02'.repeat(32)}`));

    expect(first).toBeDefined();
    expect(second).not.toBe(first);
  });
});
