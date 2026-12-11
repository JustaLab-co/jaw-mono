import { describe, expect, it } from 'vitest';
import { screenTitle } from './screenTitle';
import { SWAP_INTENTS } from './screenTitle.fixtures';

const none = { transfer: false, nativeSend: false, singleBridgeCall: false, callName: null };

describe('the signing screen title', () => {
  it('is "Swap" for every swap and bridge the bridge reader reads', () => {
    expect(screenTitle({ ...none, transfer: true })).toBe('Swap');
  });

  it('is "Swap" for a read transfer even when the call also decodes to another name', () => {
    expect(screenTitle({ ...none, transfer: true, callName: 'Deposit' })).toBe('Swap');
  });

  it('is "You\'re Sending" for a native send', () => {
    expect(screenTitle({ ...none, nativeSend: true })).toBe("You're Sending");
  });

  it('is "Swap" for a single call to a pinned bridge contract the screen cannot read', () => {
    expect(screenTitle({ ...none, singleBridgeCall: true, callName: 'Bridge via Stargate' })).toBe('Swap');
    expect(screenTitle({ ...none, singleBridgeCall: true, callName: 'Deposit to Relay' })).toBe('Swap');
    expect(screenTitle({ ...none, singleBridgeCall: true })).toBe('Swap');
  });

  it('is "Swap" for value sent alone to a pinned bridge contract, not a send', () => {
    expect(screenTitle({ ...none, nativeSend: true, singleBridgeCall: true })).toBe('Swap');
  });

  it.each(SWAP_INTENTS)('is "Swap" for the registry intent "%s"', (intent) => {
    expect(screenTitle({ ...none, callName: intent })).toBe('Swap');
  });

  it.each([
    'Swap Exact Tokens For Tokens',
    'Swap And Start Bridge Tokens Via Across V4',
    'Start Bridge Tokens Via Relay',
    'Bridge ETH to Blast',
    'swap',
    'BRIDGE',
    'swap_exact_in',
    '_swap',
    'swap2',
  ])('is "Swap" for the decoded name "%s"', (name) => {
    expect(screenTitle({ ...none, callName: name })).toBe('Swap');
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
    expect(screenTitle({ ...none, callName: name })).toBe(name);
  });

  it('is "Review Transaction" when nothing names the call', () => {
    expect(screenTitle(none)).toBe('Review Transaction');
  });
});
