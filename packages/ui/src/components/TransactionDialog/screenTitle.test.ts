import { describe, expect, it } from 'vitest';
import { callTitle } from './DecodedCalldata';
import type { DecodeResult } from '../../hooks/useDecodedCalldata';
import { screenTitle } from './screenTitle';
import { NOT_A_SWAP, REGISTRY_SWAP_INTENTS } from './screenTitle.fixtures';

const none = { transfer: false, nativeSend: false, singleBridgeCall: false, intent: null, callName: null };
const intent = (name: string) => ({ ...none, intent: name, callName: name });
const decoded = (name: string) => ({ ...none, callName: name });

describe('the signing screen title', () => {
  it('is "Swap" for every swap and bridge the bridge reader reads', () => {
    expect(screenTitle({ ...none, transfer: true })).toBe('Swap');
  });

  it('is "Swap" for a read transfer even when the call also decodes to another name', () => {
    expect(screenTitle({ ...decoded('Deposit'), transfer: true })).toBe('Swap');
  });

  it('is "You\'re Sending" for a native send', () => {
    expect(screenTitle({ ...none, nativeSend: true })).toBe("You're Sending");
  });

  it('is "Swap" for a single call to a pinned bridge contract the screen cannot read', () => {
    expect(screenTitle({ ...intent('Bridge via Stargate'), singleBridgeCall: true })).toBe('Swap');
    expect(screenTitle({ ...decoded('Deposit to Relay'), singleBridgeCall: true })).toBe('Swap');
    expect(screenTitle({ ...none, singleBridgeCall: true })).toBe('Swap');
  });

  it('is "Swap" for value sent alone to a pinned bridge contract, not a send', () => {
    expect(screenTitle({ ...none, nativeSend: true, singleBridgeCall: true })).toBe('Swap');
  });

  const swaps = REGISTRY_SWAP_INTENTS.filter((name) => !(NOT_A_SWAP as readonly string[]).includes(name));

  it.each(swaps)('is "Swap" for the registry intent "%s"', (name) => {
    expect(screenTitle(intent(name))).toBe('Swap');
  });

  it.each(NOT_A_SWAP)('keeps the registry intent "%s", which only names a swap or a bridge', (name) => {
    expect(screenTitle(intent(name))).toBe(name);
  });

  const swapNames = [
    'Swap Exact Tokens For Tokens',
    'Swap And Start Bridge Tokens Via Across V4',
    'Start Bridge Tokens Via Relay',
    'Bridge ETH to Blast',
    'swap',
    'BRIDGE',
    'swap_exact_in',
  ];

  it.each(swapNames)('is "Swap" for the decoded name "%s" on a pinned bridge contract', (name) => {
    expect(screenTitle({ ...decoded(name), singleBridgeCall: true })).toBe('Swap');
  });

  it.each(swapNames)('keeps the decoded name "%s" on any other contract', (name) => {
    expect(screenTitle(decoded(name))).toBe(name);
  });

  it.each(['Swap Owner', 'Cancel Swap', 'Set Bridge Admin', 'Pause Bridge'])(
    'keeps the decoded name "%s", which is not a swap',
    (name) => {
      expect(screenTitle(decoded(name))).toBe(name);
    }
  );

  it.each([
    ['swapOwner', 'Swap Owner'],
    ['cancelSwap', 'Cancel Swap'],
    ['setBridgeAdmin', 'Set Bridge Admin'],
    ['pauseBridge', 'Pause Bridge'],
  ])('titles a decoded %s on a contract outside the table by its own name, "%s"', (functionName, title) => {
    const decode = { clearSigned: null, decoded: { functionName }, isLoading: false } as unknown as DecodeResult;
    expect(screenTitle({ ...none, intent: null, callName: callTitle(decode) })).toBe(title);
  });

  it('keeps a decoded name that matches a swap intent, since only a clear-signed intent counts', () => {
    expect(screenTitle(decoded('Swap tokens'))).toBe('Swap tokens');
  });

  it.each([
    'Approve',
    'Transfer',
    'Supply on Morpho Market',
    'Allocate across adapters',
    'Relay message from Base',
    'Swapper Config',
    'Bridged Token Mint',
    'Deposit',
  ])('keeps "%s", which names no swap or bridge', (name) => {
    expect(screenTitle(intent(name))).toBe(name);
  });

  it('is "Review Transaction" when nothing names the call', () => {
    expect(screenTitle(none)).toBe('Review Transaction');
  });
});
