// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { NetworkFeeRow, type NetworkFeeRowProps } from './index';

let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = () => undefined;
      unobserve = () => undefined;
      disconnect = () => undefined;
    }
  );
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const mount = (blockReason: NetworkFeeRowProps['blockReason']) =>
  act(() =>
    root.render(
      <NetworkFeeRow
        blockReason={blockReason}
        nativeSymbol="CELO"
        nativeTokenPrice={0}
        gasFee="0.0002"
        hasSelectablePaymentOption
        onRetryEstimation={() => undefined}
      />
    )
  );

const hasRetry = () => [...document.querySelectorAll('button')].some((b) => b.textContent === 'Retry');

/** What the warning says when the owner points at it. */
async function detail() {
  const icon = document.querySelector('svg.text-destructive')!;
  await act(async () => icon.dispatchEvent(new MouseEvent('pointermove', { bubbles: true })));
  await act(async () => new Promise((r) => setTimeout(r, 50)));
  return document.querySelector('[role="tooltip"]')?.textContent;
}

it('names the coin whose balance could not be read, with no Retry', async () => {
  mount('balance-unread');
  expect(document.body.textContent).toContain('Balance could not be read');
  expect(hasRetry()).toBe(false);
  expect(await detail()).toContain("The CELO balance of this account couldn't be read");
});

it('says the fee token could not be read, with no Retry', () => {
  mount('fee-token-unread');
  expect(document.body.textContent).toContain('Fee token could not be read');
  expect(hasRetry()).toBe(false);
});

it.each([
  ['will-fail', 'Transaction will fail'],
  [null, 'CELO'],
] as const)('does not say something is unread when the reason is %s', (reason, shown) => {
  mount(reason);
  expect(document.body.textContent).toContain(shown);
  expect(document.body.textContent).not.toContain('could not be read');
});
