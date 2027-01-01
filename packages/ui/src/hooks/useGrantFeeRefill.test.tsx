// @vitest-environment jsdom
// The row for the monthly network fees follows the request: no part of it may stay from an earlier one.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { useGrantFeeRefill } from './useGrantFeeRefill';

type Args = Parameters<typeof useGrantFeeRefill>;

const SPENDER = '0x2222222222222222222222222222222222222222';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const EURC = '0x808456652fdb597867f38412077A9182bf77359F';
const permissionsIn = (token: `0x${string}`): Args[1] => ({ spends: [{ token, allowance: '5', unit: 'day' }] });

const permissions = permissionsIn(USDC);
const limit = { monthlyLimit: '1000000' };

let root: Root;
let shown: ReturnType<typeof useGrantFeeRefill>;
const onRefuse = vi.fn();

function Screen({ args }: { args: [Args[0], Args[1], Args[2]] }) {
  shown = useGrantFeeRefill(...args, onRefuse);
  return null;
}

const render = (...args: [Args[0], Args[1], Args[2]]) => act(async () => root.render(<Screen args={args} />));

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  onRefuse.mockReset();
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
});
