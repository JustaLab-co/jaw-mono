import { describe, expect, it } from 'vitest';
import { ExecutionRevertedError, RpcRequestError, encodeErrorResult, type Hex } from 'viem';
import { getUserOperationError } from 'viem/account-abstraction';
import {
  INSUFFICIENT_FUNDS_ERROR,
  SPEND_SHORT_ERROR,
  classifyRevert,
  isRevert,
  resolveBlockReason,
  resolveFeeBlock,
  type BlockReasonInput,
} from './transactionFailure';

/** A bundler JSON-RPC error as viem's `prepareUserOperation` throws it. */
const bundlerError = (code: number, message: string, data?: Hex) =>
  getUserOperationError(
    new RpcRequestError({ body: {}, error: { code, message, data }, url: 'https://bundler.test' }),
    {
      callData: '0x',
      sender: '0x71f2F1c2dc94cDaBFE29Cb355119f8683AE0969b',
    } as Parameters<typeof getUserOperationError>[1]
  );

describe('classifyRevert', () => {
  it('recognises the real message viem produces for a token shortfall', () => {
    // Captured verbatim from simulateCalls against Circle USDC on Base Sepolia
    // (0x036CbD53842c5426634e7929541eC2318f3dCF7e), transferring more than the balance.
    // This is the exact shape the dialog receives, wrapper text and all.
    const real = new Error(
      'The contract function "<unknown>" reverted with the following reason:\n' +
        'ERC20: transfer amount exceeds balance\n\n' +
        'Contract Call:\n  address:  0x036CbD53842c5426634e7929541eC2318f3dCF7e\n\nVersion: viem@2.55.0'
    );
    expect(classifyRevert(real)).toBe('balance');
  });

  it('recognises balance shortfalls across common token implementations', () => {
    const balanceReverts = [
      // OpenZeppelin v4, decoded string revert
      'execution reverted: ERC20: transfer amount exceeds balance',
      'execution reverted: ERC20: burn amount exceeds balance',
      // OpenZeppelin v5 custom error, decoded by viem
      'reverted with the following reason: ERC20InsufficientBalance(0xabc, 0, 1000)',
      // ...and the same error left as raw data when the ABI is unavailable
      'execution reverted with data: 0xe450d38c0000000000000000000000000000000000000000000000000000000000000000',
      'execution reverted: insufficient balance',
      'execution reverted: Insufficient funds for transfer',
      'ds-token-insufficient-balance',
      'execution reverted: TRANSFER_FROM_FAILED',
      'execution reverted: SafeMath: subtraction overflow',
    ];
    for (const message of balanceReverts) {
      expect(classifyRevert(new Error(message)), message).toBe('balance');
    }
  });

  it('leaves every other revert as other', () => {
    const otherReverts = [
      'execution reverted: UniswapV2Router: EXPIRED',
      'execution reverted: Too little received',
      'execution reverted: Pausable: paused',
      'execution reverted: ERC20: insufficient allowance', // an approval problem, not a balance
      'execution reverted: ERC20InsufficientAllowance(0xabc, 0, 1000)',
      'execution reverted',
      '',
    ];
    for (const message of otherReverts) {
      expect(classifyRevert(new Error(message)), message).toBe('other');
    }
  });

  const errorString = (reason: string) =>
    encodeErrorResult({
      abi: [{ type: 'error', name: 'Error', inputs: [{ name: 'message', type: 'string' }] }],
      errorName: 'Error',
      args: [reason],
    });

  it('decodes a revert the bundler left as raw Error(string) data', () => {
    const shortfall = errorString('ERC20: transfer amount exceeds balance');
    expect(classifyRevert(bundlerError(-32521, 'execution reverted', shortfall))).toBe('balance');
    expect(classifyRevert(bundlerError(-32521, `execution reverted: ${shortfall}`))).toBe('balance');
    expect(classifyRevert(new Error(`UserOperation reverted during simulation with reason: ${shortfall}`))).toBe(
      'balance'
    );
    const nested = Object.assign(new Error('execution reverted'), { data: { revertData: shortfall } });
    expect(classifyRevert(new Error('estimate failed', { cause: nested }))).toBe('balance');
  });

  it('leaves a raw Error(string) revert of another kind as other', () => {
    const expired = errorString('UniswapV2Router: EXPIRED');
    expect(classifyRevert(bundlerError(-32521, 'execution reverted', expired))).toBe('other');
    expect(classifyRevert(bundlerError(-32521, `execution reverted: ${expired}`))).toBe('other');
    expect(classifyRevert(bundlerError(-32521, 'execution reverted', '0x08c379a0'))).toBe('other');
  });

  it('recognises a shortfall in a bundler estimation error', () => {
    // useGasEstimation runs the same classifier over the bundler's error, so the shortfall is
    // caught even where the asset simulation (eth_simulateV1) is unavailable.
    const bundlerErrors = [
      'UserOperation reverted during simulation with reason: AA23 reverted: ERC20: transfer amount exceeds balance',
      'execution reverted: AA23 reverted (or OOG): ERC20InsufficientBalance(0xabc, 0, 1000)',
    ];
    for (const message of bundlerErrors) {
      expect(classifyRevert(new Error(message)), message).toBe('balance');
    }
    // A generic AA23 with no balance evidence must stay 'other'.
    expect(classifyRevert(new Error('AA23 reverted (or OOG)'))).toBe('other');
  });

  it('tolerates non-Error inputs', () => {
    expect(classifyRevert(undefined)).toBe('other');
    expect(classifyRevert(null)).toBe('other');
    expect(classifyRevert('exceeds balance')).toBe('balance');
  });
});

const base: BlockReasonInput = {
  hasSelectablePaymentOption: true,
  gasEstimationError: '',
  sponsored: false,
  isPayingWithErc20: false,
};
const input = (over: Partial<BlockReasonInput> = {}): BlockReasonInput => ({ ...base, ...over });

describe('resolveBlockReason', () => {
  it('does not block a healthy transaction', () => {
    expect(resolveBlockReason(input())).toBeNull();
  });

  it('reports a reverting call as will-fail, not as insufficient funds', () => {
    // The regression this exists for: plenty of gas money, the call simply reverts.
    expect(resolveBlockReason(input({ gasEstimationError: 'Failed to estimate gas' }))).toBe('will-fail');
  });

  it('reports a genuine funding shortfall as funds', () => {
    expect(resolveBlockReason(input({ gasEstimationError: INSUFFICIENT_FUNDS_ERROR }))).toBe('funds');
    expect(resolveBlockReason(input({ hasSelectablePaymentOption: false }))).toBe('funds');
  });

  it('keeps a revert as will-fail, whether or not the calls are known to revert', () => {
    expect(resolveBlockReason(input({ gasEstimationError: 'Failed to estimate gas', callsRevert: true }))).toBe(
      'will-fail'
    );
    expect(resolveBlockReason(input({ gasEstimationError: 'Failed to estimate gas' }))).toBe('will-fail');
  });

  it('reports a failed fee estimation on a funded token as estimation-failed, not funds', () => {
    // ETH is empty, so its leg ends in "Insufficient funds"; USDC has a balance but its estimation reverted.
    expect(
      resolveBlockReason(
        input({
          hasSelectablePaymentOption: false,
          gasEstimationError: INSUFFICIENT_FUNDS_ERROR,
          feeEstimationFailure: 'execution reverted',
        })
      )
    ).toBe('estimation-failed');
  });

  it('reports estimation-failed when dust ETH is selectable but short of the prefund', () => {
    expect(
      resolveBlockReason(
        input({
          hasSelectablePaymentOption: true,
          gasEstimationError: INSUFFICIENT_FUNDS_ERROR,
          feeEstimationFailure: 'execution reverted',
        })
      )
    ).toBe('estimation-failed');
  });

  it('reports will-fail when the calls revert and the fee estimation failed with them', () => {
    expect(
      resolveBlockReason(
        input({
          hasSelectablePaymentOption: false,
          gasEstimationError: 'Failed to estimate gas',
          feeEstimationFailure: 'execution reverted',
          callsRevert: true,
        })
      )
    ).toBe('will-fail');
  });

  it('keeps funds when no fee token reports an estimation failure', () => {
    expect(
      resolveBlockReason(input({ hasSelectablePaymentOption: false, gasEstimationError: INSUFFICIENT_FUNDS_ERROR }))
    ).toBe('funds');
  });

  it('prefers the funding cause when both are present', () => {
    // No payment option is what *caused* the estimation failure; "add funds" is the fix.
    expect(
      resolveBlockReason(input({ hasSelectablePaymentOption: false, gasEstimationError: 'Failed to estimate gas' }))
    ).toBe('funds');
  });

  it('ignores gas errors when the transaction is sponsored', () => {
    expect(resolveBlockReason(input({ gasEstimationError: 'Failed to estimate gas', sponsored: true }))).toBeNull();
    expect(resolveBlockReason(input({ gasEstimationError: INSUFFICIENT_FUNDS_ERROR, sponsored: true }))).toBeNull();
  });

  it('ignores gas errors while paying with an ERC-20 (the token quote governs)', () => {
    expect(
      resolveBlockReason(input({ gasEstimationError: 'Failed to estimate gas', isPayingWithErc20: true }))
    ).toBeNull();
  });

  it('still blocks a sponsored transaction that has no selectable payment option', () => {
    expect(resolveBlockReason(input({ hasSelectablePaymentOption: false, sponsored: true }))).toBe('funds');
  });
});

describe('resolveBlockReason gating matrix', () => {
  // Pins gating to the original predicate across every input combination.
  it('blocks exactly when the original expression did', () => {
    for (const hasSelectablePaymentOption of [true, false]) {
      for (const gasEstimationError of ['', 'Failed to estimate gas', INSUFFICIENT_FUNDS_ERROR]) {
        for (const sponsored of [true, false]) {
          for (const isPayingWithErc20 of [true, false]) {
            const args = { hasSelectablePaymentOption, gasEstimationError, sponsored, isPayingWithErc20 };
            const original = !hasSelectablePaymentOption || (!!gasEstimationError && !sponsored && !isPayingWithErc20);
            expect(resolveBlockReason(args) !== null, JSON.stringify(args)).toBe(original);
          }
        }
      }
    }
  });
});

// The prefund predicate in useGasEstimation is a substring match, so a bare 'insufficient'
// there also claimed the transaction's OWN reverts and answered them with a fee-token
// switch (clearing the error and showing a hardcoded fee). classifyRevert is what
// distinguishes the two, so these pin the strings on each side of that line.
describe('prefund shortfall vs the call reverting on its own terms', () => {
  it.each([
    'execution reverted: INSUFFICIENT_OUTPUT_AMOUNT',
    'execution reverted: INSUFFICIENT_LIQUIDITY',
    'ERC20: insufficient allowance',
    'InsufficientCollateral()',
  ])('a call-level revert containing "insufficient" is not a prefund shortfall: %s', (message) => {
    // These must NOT read as 'balance' either — they are neither a prefund problem nor an
    // asset shortfall the wallet can describe, so they fall through to a generic failure.
    expect(classifyRevert(new Error(message))).toBe('other');
  });

  it.each([
    'execution reverted: ERC20InsufficientBalance(0x..., 0, 100)',
    'execution reverted: insufficient balance',
    'transfer amount exceeds balance',
  ])('a genuine asset shortfall is classified as balance: %s', (message) => {
    expect(classifyRevert(new Error(message))).toBe('balance');
  });
});

describe('resolveFeeBlock', () => {
  const base = { gasEstimationError: '', sponsored: false, isPayingWithErc20: false, pending: false };

  it('is payable while one token of several can pay', () => {
    const fee = resolveFeeBlock({ ...base, feeTokens: [{ isSelectable: false }, { isSelectable: true }] });
    expect(fee).toMatchObject({ blockReason: null, hasSelectablePaymentOption: true });
  });

  it('treats a list that has not loaded yet as payable', () => {
    expect(resolveFeeBlock({ ...base, feeTokens: [] }).blockReason).toBeNull();
    expect(resolveFeeBlock(base).blockReason).toBeNull();
  });

  it('reports the first recorded failure', () => {
    const fee = resolveFeeBlock({
      ...base,
      feeTokens: [{ isSelectable: false }, { isSelectable: false, estimationFailure: 'reverted' }],
    });
    expect(fee).toMatchObject({ blockReason: 'estimation-failed', feeEstimationFailure: 'reverted' });
  });

  it('reads a fee estimation that reverted as will-fail', () => {
    const feeTokens = [{ isSelectable: false, estimationFailure: 'execution reverted', estimationReverted: true }];
    expect(resolveFeeBlock({ ...base, feeTokens }).blockReason).toBe('will-fail');
  });

  describe('when the balance of the coin could not be read', () => {
    const feeTokens = [{ isNative: true, isSelectable: false, balanceUnknown: true }];
    const short = { ...base, feeTokens, gasEstimationError: INSUFFICIENT_FUNDS_ERROR };

    it('says so in place of a fee shortfall, once the estimate lands', () => {
      expect(resolveFeeBlock(short).blockReason).toBe('balance-unread');
      expect(resolveFeeBlock({ ...short, pending: true }).blockReason).toBeNull();
    });

    it.each(['', 'boom'])('says so when the estimate error is "%s"', (gasEstimationError) => {
      expect(resolveFeeBlock({ ...short, gasEstimationError }).blockReason).toBe('balance-unread');
    });

    it.each([
      ['short', false],
      ['able to pay', true],
    ])('says so when another token was read and is %s', (_name, isSelectable) => {
      const oneRead = [...feeTokens, { isSelectable }];
      expect(resolveFeeBlock({ ...short, feeTokens: oneRead }).blockReason).toBe('balance-unread');
    });

    it('keeps the shortfall of a coin that was read, whatever else was not', () => {
      const coinRead = [
        { isNative: true, isSelectable: true },
        { isSelectable: true, balanceUnknown: true },
      ];
      expect(resolveFeeBlock({ ...short, feeTokens: coinRead }).blockReason).toBe('funds');
    });

    it('keeps the shortfall when no fee token is listed', () => {
      expect(resolveFeeBlock({ ...short, feeTokens: [] }).blockReason).toBe('funds');
    });

    it('keeps the block of calls that spend too much', () => {
      expect(resolveFeeBlock({ ...short, gasEstimationError: SPEND_SHORT_ERROR }).blockReason).toBe('funds');
    });

    it('keeps a fee estimation that reverted', () => {
      const reverted = { isSelectable: false, estimationFailure: 'execution reverted', estimationReverted: true };
      expect(resolveFeeBlock({ ...short, feeTokens: [...feeTokens, reverted] }).blockReason).toBe('will-fail');
    });
  });

  describe('while the fee is still estimating', () => {
    const unpayable = [{ isSelectable: false }];

    it('holds back the funds block', () => {
      const fee = resolveFeeBlock({ ...base, feeTokens: unpayable, pending: true });
      expect(fee).toMatchObject({ blockReason: null, hasSelectablePaymentOption: false });
    });

    it('still reports the funds block once it settles', () => {
      expect(resolveFeeBlock({ ...base, feeTokens: unpayable, pending: false }).blockReason).toBe('funds');
    });

    it('keeps reporting a failure it already knows', () => {
      const feeTokens = [{ isSelectable: false, estimationFailure: 'reverted' }];
      expect(resolveFeeBlock({ ...base, feeTokens, pending: true })).toMatchObject({
        blockReason: 'estimation-failed',
        feeEstimationFailure: 'reverted',
      });
    });

    it('keeps reporting a failed estimation while pending', () => {
      const feeTokens = [{ isSelectable: true }];
      const fee = resolveFeeBlock({ ...base, feeTokens, gasEstimationError: 'boom', pending: true });
      expect(fee.blockReason).toBe('will-fail');
    });
  });
});

describe('isRevert', () => {
  it('recognises a call revert the bundler reports during estimation', () => {
    expect(isRevert(bundlerError(-32521, 'execution reverted: paused'))).toBe(true);
  });

  it('recognises a call revert from an RPC node', () => {
    expect(isRevert(new ExecutionRevertedError({ message: 'execution reverted: paused' }))).toBe(true);
  });

  it('recognises a raw JSON-RPC call revert by its code', () => {
    expect(isRevert({ code: 3, message: 'execution reverted' })).toBe(true);
    expect(isRevert({ code: -32521, message: 'execution reverted' })).toBe(true);
    expect(isRevert({ code: -32603, message: 'execution reverted' })).toBe(false);
  });

  // These fail in the fee path, so the calls may be fine and a retry can still succeed.
  it.each([
    ['the paymaster validation reverting (AA33)', bundlerError(-32500, 'AA33 reverted 0x')],
    ['the paymaster validation reverting with a call revert code (AA33)', bundlerError(-32521, 'AA33 reverted 0x')],
    ['the account validation reverting (AA23)', bundlerError(-32500, 'AA23 reverted (or OOG)')],
    ['the token quote failing', new Error('jaw_getTokenQuotes error: execution reverted')],
  ])('leaves %s retryable', (_label, error) => {
    expect(isRevert(error)).toBe(false);
  });

  it('leaves transport and service errors retryable', () => {
    expect(isRevert(new Error('HTTP request failed. Status: 503'))).toBe(false);
    expect(isRevert(new Error('The request took too long to respond.'))).toBe(false);
    expect(isRevert(undefined)).toBe(false);
  });

  it('returns on a cause chain that loops back', () => {
    const self = new Error('wrapper');
    self.cause = self;
    const a = new Error('a');
    const b = new Error('b');
    a.cause = b;
    b.cause = a;
    expect(isRevert(self)).toBe(false);
    expect(isRevert(a)).toBe(false);
  });
});
