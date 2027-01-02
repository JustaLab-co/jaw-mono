// @vitest-environment jsdom
// The row for the monthly network fees follows the request: no part of it may stay from an earlier one.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { useGrantFeeRefill } from './useGrantFeeRefill';

vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  fetchTokenQuotes: async (_url: string, _chainId: number, [token]: string[]) =>
    (await paymaster(token)).map((tokenAddress) => ({ tokenAddress })),
}));

type Args = Parameters<typeof useGrantFeeRefill>;

const SPENDER = '0x2222222222222222222222222222222222222222';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const EURC = '0x808456652fdb597867f38412077A9182bf77359F';
const permissionsIn = (token: `0x${string}`): Args[1] => ({ spends: [{ token, allowance: '5', unit: 'day' }] });

const permissions = permissionsIn(USDC);
const limit = { monthlyLimit: '1000000' };

let root: Root;
/** What the paymaster answers: the tokens it takes. */
let paymaster: (asked: string) => Promise<string[]>;
let shown: ReturnType<typeof useGrantFeeRefill>;
const onRefuse = vi.fn();

function Screen({ args }: { args: [Args[0], Args[1], Args[2]] }) {
  shown = useGrantFeeRefill(...args, onRefuse, 84532, 'test-key');
  return null;
}

const render = (...args: [Args[0], Args[1], Args[2]]) => act(async () => root.render(<Screen args={args} />));

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  onRefuse.mockReset();
  paymaster = async (token) => [token.toLowerCase()];
  root = createRoot(document.createElement('div'));
  await render(SPENDER, permissions, limit);
  expect(shown.spend).toMatchObject({ token: USDC, allowance: '1000000', unit: 'month' });
});
afterEach(() => act(() => root.unmount()));

describe('useGrantFeeRefill', () => {
  it('shows the new limit when the limit changes', async () => {
    await render(SPENDER, permissions, { monthlyLimit: '2000000' });

    expect(shown.spend).toMatchObject({ token: USDC, allowance: '2000000' });
  });

  it('shows the new token when the permissions change', async () => {
    await render(SPENDER, permissionsIn(EURC), limit);

    expect(shown.spend).toMatchObject({ token: EURC, allowance: '1000000' });
  });

  it('refuses in place of the row when the spender changes to one that is not an address', async () => {
    await render('0x22', permissions, limit);

    expect(shown.spend).toBeUndefined();
    expect(onRefuse).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('spender'));
  });
  it('refuses a token the paymaster does not take', async () => {
    paymaster = async () => [USDC];
    await render(SPENDER, permissionsIn(EURC), limit);

    expect(onRefuse).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`does not take ${EURC}`));
    expect(shown.refusal).toContain(EURC);
  });

  it('is loading until the paymaster answers, and then takes the token', async () => {
    let answer: (tokens: string[]) => void = () => undefined;
    paymaster = () => new Promise((resolve) => (answer = resolve));
    await render(SPENDER, permissionsIn(EURC), limit);
    expect(shown.loading).toBe(true);

    await act(async () => answer([EURC]));
    expect(shown.loading).toBe(false);
    expect(onRefuse).not.toHaveBeenCalled();
  });

  it('refuses nothing when the paymaster cannot be asked', async () => {
    paymaster = async () => Promise.reject(new Error('offline'));
    await render(SPENDER, permissionsIn(EURC), limit);

    expect(shown).toMatchObject({ loading: false, spend: { token: EURC } });
    expect(onRefuse).not.toHaveBeenCalled();
  });

  it('ignores a late answer for an earlier token', async () => {
    let answerEurc: (tokens: string[]) => void = () => undefined;
    paymaster = (token) =>
      token === EURC ? new Promise((resolve) => (answerEurc = resolve)) : Promise.resolve([token]);
    await render(SPENDER, permissionsIn(EURC), limit);
    await render(SPENDER, permissions, limit);
    await act(async () => answerEurc([]));

    expect(shown).toMatchObject({ loading: false, spend: { token: USDC } });
    expect(onRefuse).not.toHaveBeenCalled();
  });

  it('asks the paymaster nothing without the option', async () => {
    const asked = vi.fn(async () => []);
    paymaster = asked;
    await render(SPENDER, permissionsIn(EURC), undefined);

    expect(asked).not.toHaveBeenCalled();
    expect(shown.loading).toBe(false);
  });
});
