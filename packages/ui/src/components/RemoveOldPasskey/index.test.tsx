// @vitest-environment jsdom
// The offer to remove the old passkey after a recovery: it lists the account's other passkeys,
// never the one in use, and removes one only after a confirm step that says what the removal is.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountOwner } from '@jaw.id/core';
import type { Hex } from 'viem';

const { RemoveOldPasskey } = await import('./index');

const SIGNER = `0x7d01${'11'.repeat(60)}aa01` as Hex;
const OLD = `0x4f1a${'44'.repeat(60)}9c2e` as Hex;
const OLDER = `0x5b2c${'55'.repeat(60)}3d4f` as Hex;
const TX = `0x${'ef'.repeat(32)}` as Hex;
const MANAGER = `0x${'00'.repeat(12)}${'12'.repeat(20)}` as Hex;
const ADDRESS_OWNER = `0x${'00'.repeat(12)}${'34'.repeat(20)}` as Hex;

const owners = (...others: Hex[]): AccountOwner[] => [
  { index: 0, ownerBytes: SIGNER, kind: 'signer' },
  { index: 1, ownerBytes: MANAGER, kind: 'recovery-manager' },
  { index: 2, ownerBytes: ADDRESS_OWNER, kind: 'other' },
  ...others.map((ownerBytes, i): AccountOwner => ({ index: 3 + i, ownerBytes, kind: 'other' })),
];

const listOwners = vi.fn();
const removeOwner = vi.fn();

let container: HTMLDivElement;
let root: Root;

async function show(
  props: {
    sponsored?: boolean;
    onBusyChange?: (busy: boolean) => void;
    recoveredKey?: Hex;
    variant?: 'after-recovery' | 'setup';
  } = {}
) {
  await act(async () =>
    root.render(<RemoveOldPasskey account={{ listOwners, removeOwner }} chainId={8453} networkName="Base" {...props} />)
  );
  return container.textContent ?? '';
}

const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as
    | HTMLButtonElement
    | undefined;
const click = async (label: string) => {
  const target = button(label);
  expect(target, `a button reading "${label}"`).toBeDefined();
  await act(async () => target?.click());
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  listOwners.mockReset();
  removeOwner.mockReset();
  listOwners.mockResolvedValue(owners(OLD));
  removeOwner.mockResolvedValue(TX);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('the offer to remove the old passkey', () => {
  it('says the old passkey still works and offers to remove it, removing nothing on its own', async () => {
    const text = await show();

    expect(text).toContain('Your old passkey still works. If someone else may have it, remove it.');
    expect(button('Remove old passkey')).toBeDefined();
    expect(removeOwner).not.toHaveBeenCalled();
  });

  it('shows nothing when the passkey in use is the only passkey', async () => {
    listOwners.mockResolvedValue(owners());

    expect(await show()).toBe('');
  });

  it('says the other passkeys could not be checked when the owners can’t be read, and reads them again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    listOwners.mockRejectedValueOnce(new Error('rpc down'));

    const text = await show();
    expect(text).toContain('Your other passkeys couldn’t be checked');
    expect(text).toContain('Base didn’t answer, so it isn’t known whether an old passkey still works there.');
    expect(text).not.toContain('rpc down');
    await click('Try again');
    expect(listOwners).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Remove old passkey');
  });

  it('asks first: which passkey, that it is a transaction on the network with a fee, only there, and final', async () => {
    await show();
    await click('Remove old passkey');
    const text = container.textContent ?? '';

    expect(removeOwner).not.toHaveBeenCalled();
    expect(text).toContain('0x4f1a…9c2e');
    expect(text).toContain('This is a transaction on Base with a network fee.');
    expect(text).toContain('It only applies on Base. Repeat it on each network the account uses.');
    expect(text).toContain('It can’t be undone.');
  });

  it('says the app pays the fee when its paymaster does', async () => {
    await show({ sponsored: true });
    await click('Remove old passkey');

    expect(container.textContent).toContain('This is a transaction on Base. Its network fee is paid by this app.');
  });

  it('never offers the passkey in use, nor an owner that is no passkey', async () => {
    listOwners.mockResolvedValue(owners(OLD, OLDER));
    await show();
    await click('Remove old passkey');
    const offered = [...container.querySelectorAll('[role="radio"]')].map((radio) => radio.textContent);

    expect(offered).toEqual(['Passkey0x4f1a…9c2e', 'Passkey0x5b2c…3d4f']);
    expect(container.textContent).not.toContain('0x7d01…aa01');
  });

  it('removes the passkey picked on confirm, and shows the transaction', async () => {
    listOwners.mockResolvedValue(owners(OLD, OLDER));
    await show();
    await click('Remove old passkey');
    await act(async () => (container.querySelectorAll('[role="radio"]')[1] as HTMLButtonElement).click());
    await click('Remove passkey');

    expect(removeOwner).toHaveBeenCalledTimes(1);
    expect(removeOwner).toHaveBeenCalledWith(OLDER);
    expect(container.textContent).toContain('Old passkey removed on Base');
    expect(container.querySelector('a[href$="/tx/' + TX + '"]')?.textContent).toContain('View transaction');
  });

  it('says nothing was removed when the passkey prompt is dismissed, and stays on the confirm step', async () => {
    removeOwner.mockRejectedValue(Object.assign(new Error('dismissed'), { name: 'NotAllowedError' }));
    await show();
    await click('Remove old passkey');
    await click('Remove passkey');

    expect(container.textContent).toContain('Nothing was removed.');
    expect(button('Remove passkey')).toBeDefined();
  });

  it('says why when the removal failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    removeOwner.mockRejectedValue(new Error('Cannot remove the last owner of this account'));
    await show();
    await click('Remove old passkey');
    await click('Remove passkey');

    expect(container.textContent).toContain('The passkey wasn’t removed');
    // In plain words: the error's own message can carry addresses and call data.
    expect(container.textContent).toContain('The old passkey couldn’t be removed. It still works on Base. Try again.');
    expect(container.textContent).not.toContain('Cannot remove the last owner of this account');
  });

  it('says the old passkey still works, and shows no success, when core says the removal did not remove it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    removeOwner.mockRejectedValue(
      Object.assign(new Error(`Owner ${OLD} was not removed on chain 8453`), {
        name: 'OwnerNotRemovedError',
        code: -32003,
        transactionHash: TX,
      })
    );
    await show();
    await click('Remove old passkey');
    await click('Remove passkey');

    expect(container.textContent).toContain('The old passkey couldn’t be removed. It still works on Base. Try again.');
    expect(container.textContent).not.toContain('Old passkey removed on Base');
    expect(container.querySelector('a[href$="/tx/' + TX + '"]')).toBeNull();
  });

  it('reads the owners again on Done after a removal, and offers nothing once no old passkey is left', async () => {
    listOwners.mockResolvedValueOnce(owners(OLD)).mockResolvedValue(owners());
    await show();
    await click('Remove old passkey');
    await click('Remove passkey');
    expect(container.textContent).toContain('Old passkey removed on Base');

    await click('Done');

    expect(listOwners).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe('');
  });

  it('offers the next old passkey on Done when another is left', async () => {
    listOwners.mockResolvedValueOnce(owners(OLD, OLDER)).mockResolvedValue(owners(OLDER));
    await show();
    await click('Remove old passkey');
    await act(async () => (container.querySelectorAll('[role="radio"]')[0] as HTMLButtonElement).click());
    await click('Remove passkey');
    await click('Done');

    expect(button('Remove old passkey')).toBeDefined();
    await click('Remove old passkey');
    await click('Remove passkey');
    expect(removeOwner.mock.calls.map(([ownerBytes]) => ownerBytes)).toEqual([OLD, OLDER]);
  });

  it('goes back to the confirm step on Try again after a failed removal, sending nothing until it is confirmed again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    removeOwner.mockRejectedValueOnce(new Error('bundler down')).mockResolvedValue(TX);
    await show();
    await click('Remove old passkey');
    await click('Remove passkey');
    expect(container.textContent).toContain('The passkey wasn’t removed');

    await click('Try again');

    expect(removeOwner).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Remove an old passkey?');
    expect(container.textContent).toContain('This is a transaction on Base with a network fee.');
    expect(container.querySelector('[role="radio"]')?.getAttribute('aria-checked')).toBe('true');

    await click('Remove passkey');

    expect(removeOwner.mock.calls.map(([ownerBytes]) => ownerBytes)).toEqual([OLD, OLD]);
    expect(container.textContent).toContain('Old passkey removed on Base');
  });

  it('closes a failed removal back to the offer, with the owners read again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    removeOwner.mockRejectedValue(new Error('bundler down'));
    await show();
    await click('Remove old passkey');
    await click('Remove passkey');

    await click('Close');

    expect(listOwners).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Your old passkey still works. If someone else may have it, remove it.');
    expect(removeOwner).toHaveBeenCalledTimes(1);
  });

  it('shows the passkey removed when a retry finds it already gone', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    removeOwner.mockRejectedValueOnce(new Error('bundler down')).mockRejectedValueOnce(
      Object.assign(new Error(`${OLD} is not an owner of this account on chain 8453`), {
        name: 'OwnerNotListedError',
        code: -32602,
      })
    );
    await show();
    await click('Remove old passkey');
    await click('Remove passkey');
    await click('Try again');
    await click('Remove passkey');

    expect(container.textContent).toContain('Old passkey removed on Base');
    expect(container.textContent).toContain('0x4f1a…9c2e can no longer sign for this account on Base.');
    expect(container.textContent).not.toContain('couldn’t be removed');
    // No transaction of this screen removed it, so none is linked.
    expect(container.querySelector('a')).toBeNull();
  });

  it('shows the passkey removed when core, across the provider, says it is not an owner any more', async () => {
    removeOwner.mockRejectedValue({ code: -32602, message: 'not an owner', data: { name: 'OwnerNotListedError' } });
    await show();
    await click('Remove old passkey');
    await click('Remove passkey');

    expect(container.textContent).toContain('Old passkey removed on Base');
  });

  it('tells the host it waits on the user while the confirm step is open', async () => {
    const onBusyChange = vi.fn();
    await show({ onBusyChange });
    expect(onBusyChange).toHaveBeenLastCalledWith(false);

    await click('Remove old passkey');
    expect(onBusyChange).toHaveBeenLastCalledWith(true);

    await click('Back');
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
  });
});

describe('a removal that was sent but could not be confirmed', () => {
  /** What core throws when the removal landed and no read of the owners afterwards answered. */
  const unconfirmed = () =>
    Object.assign(
      new Error(`The removal of owner ${OLD} landed in ${TX} on chain 8453, but the owners could not be read`),
      {
        name: 'OwnerRemovalUnconfirmedError',
        code: -32603,
        transactionHash: TX,
        data: { name: 'OwnerRemovalUnconfirmedError', ownerBytes: OLD, chainId: 8453, transactionHash: TX },
      }
    );

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    removeOwner.mockRejectedValue(unconfirmed());
  });

  async function removeUnconfirmed() {
    await show();
    await click('Remove old passkey');
    await click('Remove passkey');
  }

  it('says the removal was sent and could not be confirmed yet, never that the passkey wasn’t removed', async () => {
    await removeUnconfirmed();
    const text = container.textContent ?? '';

    expect(text).toContain('The removal was sent, but we couldn’t confirm it yet. Check again.');
    expect(text).not.toContain('couldn’t be removed');
    expect(text).not.toContain('The passkey wasn’t removed');
    expect(text).not.toContain('Old passkey removed on Base');
    expect(button('Check again')).toBeDefined();
    expect(button('Try again')).toBeUndefined();
  });

  it('reads the owners again on Check again, sends nothing, and shows the passkey removed once it is gone', async () => {
    await removeUnconfirmed();
    listOwners.mockResolvedValue(owners());

    await click('Check again');

    expect(removeOwner).toHaveBeenCalledTimes(1);
    expect(listOwners).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Old passkey removed on Base');
    expect(container.querySelector('a[href$="/tx/' + TX + '"]')?.textContent).toContain('View transaction');
  });

  it('stays on could not confirm, sending nothing, while the owners still list the passkey or can’t be read', async () => {
    await removeUnconfirmed();

    await click('Check again');
    expect(container.textContent).toContain('The removal was sent, but we couldn’t confirm it yet. Check again.');

    listOwners.mockRejectedValueOnce(new Error('rpc down'));
    await click('Check again');
    expect(container.textContent).toContain('The removal was sent, but we couldn’t confirm it yet. Check again.');

    expect(removeOwner).toHaveBeenCalledTimes(1);
    expect(listOwners).toHaveBeenCalledTimes(3);
  });

  it('reads the error’s name from its data when it crossed the provider', async () => {
    removeOwner.mockRejectedValue({ code: -32603, message: 'not confirmed', data: unconfirmed().data });
    await removeUnconfirmed();

    expect(container.textContent).toContain('The removal was sent, but we couldn’t confirm it yet. Check again.');
  });

  it('closes back to the offer, with the owners read again, and offers nothing once the passkey is gone', async () => {
    await removeUnconfirmed();
    listOwners.mockResolvedValue(owners());

    await click('Close');

    expect(removeOwner).toHaveBeenCalledTimes(1);
    expect(listOwners).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe('');
  });
});

describe('choosing which passkey to remove', () => {
  it('picks nothing for the user among several passkeys, and removes nothing until one is picked', async () => {
    listOwners.mockResolvedValue(owners(OLD, OLDER));
    await show();
    await click('Remove old passkey');

    const radios = [...container.querySelectorAll('[role="radio"]')];
    expect(radios.map((radio) => radio.getAttribute('aria-checked'))).toEqual(['false', 'false']);
    expect(container.textContent).toContain('Pick the passkey you no longer have.');
    expect(button('Remove passkey')?.disabled).toBe(true);
    await act(async () => button('Remove passkey')?.click());
    expect(removeOwner).not.toHaveBeenCalled();

    await act(async () => (radios[1] as HTMLButtonElement).click());
    expect(button('Remove passkey')?.disabled).toBe(false);
  });

  it('picks the only passkey there is to remove', async () => {
    await show();
    await click('Remove old passkey');

    expect(container.querySelector('[role="radio"]')?.getAttribute('aria-checked')).toBe('true');
    expect(container.textContent).not.toContain('Pick the passkey you no longer have.');
  });

  it('marks the passkey the recovery added when the screen knows it, and no other', async () => {
    listOwners.mockResolvedValue(owners(OLD, OLDER));
    await show({ recoveredKey: OLDER });
    await click('Remove old passkey');
    const offered = [...container.querySelectorAll('[role="radio"]')].map((radio) => radio.textContent);

    expect(offered).toEqual(['Passkey0x4f1a…9c2e', 'Passkey0x5b2c…3d4fThe passkey added by the recovery']);
  });

  it('offers a quiet Manage passkeys link on the setup screen, not the after-recovery sentence', async () => {
    const text = await show({ variant: 'setup' });

    expect(text).toBe('Manage passkeys');
    expect(text).not.toContain('Your old passkey still works');
    await click('Manage passkeys');
    expect(container.textContent).toContain('Remove an old passkey?');
    expect(removeOwner).not.toHaveBeenCalled();
  });
});
