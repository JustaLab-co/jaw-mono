import { describe, expect, it } from 'vitest';
import type { SafeCreationWarning, SafeSettingsChange, SafeTxWarning } from '@jaw.id/core/internal';
import { encodeFunctionData, maxUint256, parseAbi } from 'viem';
import {
  nonceText,
  safeAllowanceWarningTexts,
  safeCreationWarningTexts,
  safeTxWarningTexts,
  settingsChangeLines,
} from './safeTxText';

const A = '0xaf75c93ec87616FcF06C13baE41DFF436C49740A';
const B = '0xE1d7702e1Da78D3B9970539F84a541b6eD8d96bE';
const ZERO = '0x0000000000000000000000000000000000000000';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

// Each line as plain text, with addresses in full, so the cases read as sentences.
const lines = (change: SafeSettingsChange) =>
  settingsChangeLines(change).map((line) =>
    line.map((part) => (typeof part === 'string' ? part : `<${part.address}>`)).join('')
  );

describe('settingsChangeLines', () => {
  it.each([
    [{ kind: 'addOwner', owner: A, threshold: 2n }, [`Adds <${A}> as an owner`, 'Approvals threshold becomes 2']],
    [
      { kind: 'removeOwner', prevOwner: B, owner: A, threshold: 1n },
      [`Removes owner <${A}>`, 'Approvals threshold becomes 1'],
    ],
    [{ kind: 'swapOwner', prevOwner: ZERO, oldOwner: A, newOwner: B }, [`Replaces owner <${A}>`, `with <${B}>`]],
    [{ kind: 'changeThreshold', threshold: 3n }, ['Approvals threshold becomes 3']],
    [{ kind: 'disableModule', prevModule: B, module: A }, [`Removes module <${A}>`]],
    [{ kind: 'setGuard', guard: ZERO }, ["Removes the Safe's transaction guard"]],
    [{ kind: 'setModuleGuard', moduleGuard: ZERO }, ["Removes the Safe's module guard"]],
    [{ kind: 'setFallbackHandler', handler: A }, [`Changes the Safe's fallback handler to <${A}>`]],
    [{ kind: 'rejection' }, ["Cancels the Safe's other transaction with the same number, so it can never run"]],
    [{ kind: 'unknown', selector: null }, ['Sends a value to the Safe itself']],
    [{ kind: 'empty' }, ['Calls the Safe itself with nothing: it changes nothing']],
  ] as const)('describes %o', (change, expected) => {
    expect(lines(change)).toEqual(expected);
  });

  it('says a module can move funds without approvals', () => {
    expect(lines({ kind: 'enableModule', module: A })[1]).toContain(
      "can move the Safe's funds without the owners' approvals"
    );
  });

  it('says a guard can block transactions', () => {
    expect(lines({ kind: 'setGuard', guard: A })[1]).toContain("can block the Safe's transactions");
  });

  it('names an unknown function by its selector', () => {
    expect(lines({ kind: 'unknown', selector: '0xa9059cbb' })[0]).toContain('(0xa9059cbb)');
  });
});

describe('safeTxWarningTexts', () => {
  const texts = (warnings: SafeTxWarning[], callCount = 1, refundUnit = {}) =>
    safeTxWarningTexts(warnings, { callCount, refundUnit });

  it('warns that a delegatecall runs code as the Safe, naming the contract in full', () => {
    const [text] = texts([{ kind: 'delegatecall', to: A }]);
    expect(text).toContain(A);
    expect(text).toContain("can move any of the Safe's funds or change its owners");
  });

  it('says a batch with a delegatecall would fail', () => {
    expect(texts([{ kind: 'delegatecallInBatch', index: 1, to: A }], 3)[0]).toBe(
      `Call 2 asks for a delegatecall to ${A}, which the batch contract refuses, so this transaction would fail.`
    );
  });

  it('says an unreadable batch cannot be shown', () => {
    expect(texts([{ kind: 'unreadableBatch' }])[0]).toContain("couldn't be read");
  });

  it.each([
    { kind: 'addOwner', owner: A, threshold: 2n },
    { kind: 'removeOwner', prevOwner: B, owner: A, threshold: 1n },
    { kind: 'swapOwner', prevOwner: ZERO, oldOwner: A, newOwner: B },
    { kind: 'changeThreshold', threshold: 3n },
    { kind: 'enableModule', module: A },
    { kind: 'setGuard', guard: A },
    { kind: 'setFallbackHandler', handler: A },
  ] as const)("flags %o as a change to the Safe's settings, and nothing more", (change) => {
    expect(texts([{ kind: 'settingsChange', index: 0, change }])).toEqual([
      "This transaction changes the Safe's settings.",
    ]);
  });

  it('names the call that changes settings in a batch, and "this transaction" alone', () => {
    const change = { kind: 'changeThreshold', threshold: 1n } as const;
    // Only flagged here: what changes is shown once, in the call itself.
    expect(texts([{ kind: 'settingsChange', index: 2, change }], 3)[0]).toBe("Call 3 changes the Safe's settings.");
    expect(texts([{ kind: 'settingsChange', index: 0, change }], 1)[0]).toBe(
      "This transaction changes the Safe's settings."
    );
  });

  it('says a refund to the executor goes to the bundler, not the owner, at most the native price per gas', () => {
    const [text] = texts(
      [
        {
          kind: 'refund',
          refund: { token: 'native', gasPrice: 1_000_000_000n, baseGas: 21_000n, receiver: 'executor' },
        },
      ],
      1,
      { symbol: 'ETH', decimals: 18 }
    );
    expect(text).toBe(
      'Running this transaction also pays whoever submits it on chain (for a JAW wallet, the bundler, not you) a gas refund from the Safe: up to 0.000000001 ETH for each unit of gas it uses, plus 21,000 units more. The total has no fixed limit.'
    );
  });

  it('shows a token refund as its exact price per gas, with no maximum, even with no base gas', () => {
    // Safe pays a token price as is, for all the gas the execution uses: no total can be promised.
    const [text] = texts(
      [{ kind: 'refund', refund: { token: USDC, gasPrice: 10n ** 30n, baseGas: 0n, receiver: B } }],
      1,
      { symbol: 'USDC', decimals: 6 }
    );
    expect(text).toBe(
      `Running this transaction also pays ${B} a gas refund from the Safe: 1,000,000,000,000,000,000,000,000 USDC for each unit of gas it uses. The total has no fixed limit.`
    );
    expect(text).not.toContain('up to');
  });

  it('says a call that gets no gas will fail, while its number is used and the refund paid', () => {
    expect(texts([{ kind: 'callGetsNoGas', valueOnly: false }])).toEqual([
      'This transaction gives its call no gas (safeTxGas is 0 while the Safe pays a gas refund), so what it shows the Safe doing will fail. Running it still uses up its number and pays the refund.',
    ]);
  });

  it('says a value-only call with no gas fails if the receiver is a contract', () => {
    expect(texts([{ kind: 'callGetsNoGas', valueOnly: true }])).toEqual([
      'This transaction gives its call no gas (safeTxGas is 0 while the Safe pays a gas refund), so what it sends carries only the minimum gas and fails if the receiver is a contract, such as another Safe or a smart account. Running it still uses up its number and pays the refund.',
    ]);
  });

  it("falls back to the token's smallest unit when its decimals are unknown", () => {
    const [text] = texts([{ kind: 'refund', refund: { token: USDC, gasPrice: 1_500n, baseGas: 0n, receiver: B } }]);
    expect(text).toContain("1,500 (in the token's smallest unit) for each unit of gas");
  });
});

describe('nonceText', () => {
  it('is null for the next transaction', () => {
    expect(nonceText(4n, 4n)).toBeNull();
  });

  it('says a used number can never run', () => {
    expect(nonceText(2n, 4n)).toBe(
      'The Safe has already used transaction number 2, so this transaction can never run.'
    );
  });

  it('counts the transactions that run first', () => {
    expect(nonceText(5n, 4n)).toBe('This runs only after 1 earlier Safe transaction.');
    expect(nonceText(7n, 4n)).toBe('This runs only after 3 earlier Safe transactions.');
  });
});

describe('safeCreationWarningTexts', () => {
  const texts = (warnings: SafeCreationWarning[], paymentUnit = {}) =>
    safeCreationWarningTexts(warnings, { paymentUnit });

  it.each([
    [
      { kind: 'unknownSingleton', singleton: A },
      `The Safe would run ${A}, which isn't a Safe 1.5.0 implementation, the only version supported.`,
    ],
    [{ kind: 'unreadableSetup' }, "The new Safe's settings couldn't be read"],
    [{ kind: 'setupDelegatecall', to: A }, `the Safe lets ${A} run its own code as the Safe`],
    [{ kind: 'unknownFallbackHandler', handler: A }, `The Safe's fallback handler would be ${A}`],
    [{ kind: 'invalidThreshold' }, 'so creating this Safe will fail'],
  ] as const)('explains %o', (warning, expected) => {
    expect(texts([warning])[0]).toContain(expected);
  });

  it('shows a creation payment and its receiver', () => {
    expect(
      texts([{ kind: 'creationPayment', payment: { token: USDC, amount: 2_500_000n, receiver: B } }], {
        symbol: 'USDC',
        decimals: 6,
      })[0]
    ).toBe(`Creating the Safe also pays 2.5 USDC from the new Safe to ${B}.`);
  });
});

describe('safeAllowanceWarningTexts', () => {
  const TOKEN_ABI = parseAbi([
    'function approve(address spender, uint256 amount)',
    'function transfer(address to, uint256 amount)',
    'function setApprovalForAll(address operator, bool approved)',
  ]);
  const approve = (amount: bigint) =>
    encodeFunctionData({ abi: TOKEN_ABI, functionName: 'approve', args: [A, amount] });

  it('warns about an unlimited approve the Safe makes, naming the spender and token', () => {
    expect(safeAllowanceWarningTexts([{ to: USDC, data: approve(maxUint256), operation: 0 }])).toEqual([
      `This transaction lets ${A} spend all of the Safe's ${USDC} tokens, with no limit (an unlimited allowance).`,
    ]);
  });

  it('names the call in a batch, and says nothing about a limited approve or a transfer', () => {
    const transfer = encodeFunctionData({ abi: TOKEN_ABI, functionName: 'transfer', args: [A, 1n] });
    expect(
      safeAllowanceWarningTexts([
        { to: USDC, data: approve(5n), operation: 0 },
        { to: USDC, data: transfer, operation: 0 },
        { to: USDC, data: approve(maxUint256), operation: 0 },
      ])
    ).toEqual([`Call 3 lets ${A} spend all of the Safe's ${USDC} tokens, with no limit (an unlimited allowance).`]);
  });

  it('says nothing about an approve made by delegatecall, which grants no allowance on the token', () => {
    expect(safeAllowanceWarningTexts([{ to: USDC, data: approve(maxUint256), operation: 1 }])).toEqual([]);
  });

  it('warns about access to a whole collection', () => {
    const data = encodeFunctionData({ abi: TOKEN_ABI, functionName: 'setApprovalForAll', args: [A, true] });
    expect(safeAllowanceWarningTexts([{ to: B, data, operation: 0 }])).toEqual([
      `This transaction lets ${A} move every token of ${B} the Safe holds.`,
    ]);
  });
});
