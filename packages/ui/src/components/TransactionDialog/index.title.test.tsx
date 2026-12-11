import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';

const decode = vi.hoisted(() => ({
  result: { clearSigned: null, decoded: null, isLoading: false } as Record<string, unknown>,
}));
vi.mock('../../hooks', () => ({ useChainIconURI: () => undefined, useFeeTokenPrice: () => undefined }));
vi.mock('../../hooks/useDecodedCalldata', () => ({ useDecodedCalldata: () => decode.result }));
vi.mock('../ShellDialog', () => ({ ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

import { TransactionDialog } from './index';

// Not a pinned bridge contract on Base Sepolia.
const CONTRACT = '0x1111111111111111111111111111111111111111';
const call = { to: CONTRACT, data: '0x12345678', chainId: 84532 };

const title = (transactions = [call]) => {
  const out = renderToStaticMarkup(
    <TransactionDialog
      open
      onOpenChange={() => undefined}
      transactions={transactions}
      walletAddress="0x71f2F1c2dc94cDaBFE29Cb355119f8683AE0969b"
      gasFee="0"
      gasFeeLoading={false}
      gasEstimationError=""
      sponsored
      onConfirm={async () => undefined}
      onCancel={() => undefined}
      isProcessing={false}
      networkName="Base Sepolia"
    />
  );
  return out.match(/<h2[^>]*>([^<]*)<\/h2>/)?.[1];
};

const intent = (name: string) => ({ clearSigned: { intent: name, rows: [] }, decoded: null, isLoading: false });
const fn = (functionName: string) => ({
  clearSigned: null,
  decoded: { functionName, signature: `${functionName}()`, params: [] },
  isLoading: false,
});

describe('TransactionDialog title of a lone call to a contract outside the bridge table', () => {
  beforeEach(() => {
    decode.result = { clearSigned: null, decoded: null, isLoading: false };
  });

  it('is "Swap" when its clear-signed intent is a swap', () => {
    decode.result = intent('Swap tokens');
    expect(title()).toBe('Swap');
  });

  it('keeps a clear-signed intent that only names a swap', () => {
    decode.result = intent('Swap to variable');
    expect(title()).toBe('Swap to variable');
  });

  it('keeps a decoded function name, even one that says swap', () => {
    decode.result = fn('swapExactTokensForTokens');
    expect(title()).toBe('Swap Exact Tokens For Tokens');
  });

  it('keeps a decoded swapOwner as "Swap Owner"', () => {
    decode.result = fn('swapOwner');
    expect(title()).toBe('Swap Owner');
  });

  it('reads no intent when the batch has more than one call', () => {
    decode.result = intent('Swap tokens');
    expect(title([call, call])).toBe('Review Transaction');
  });
});
