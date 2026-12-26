// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDeliveredFlow } from './index';

// A flow's answer can land after a newer request has taken the screen: the SDK posts a new
// request to an open dialog without queueing it, while the first one is still being sent. The
// tick and the close belong to the request that was delivered, never to the one on screen now.

let root: Root;
let container: HTMLDivElement;
let finish: (requestId: string) => void;
let onScreen: { current: string | null };

function Page({ onDelivered }: { onDelivered: () => void }) {
  finish = useDeliveredFlow({ onScreen, onDelivered });
  return null;
}

async function show(requestId: string | null, onDelivered: () => void) {
  onScreen.current = requestId;
  await act(async () => root.render(<Page onDelivered={onDelivered} />));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  onScreen = { current: null };
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('useDeliveredFlow', () => {
  it('shows the tick and closes for the request on screen', async () => {
    const onDelivered = vi.fn();
    await show('A', onDelivered);

    finish('A');

    expect(onDelivered).toHaveBeenCalledTimes(1);
  });

  it('does nothing for a request that answered after a newer one took the screen', async () => {
    const onDelivered = vi.fn();
    await show('A', onDelivered);
    await show('B', onDelivered);

    finish('A');

    expect(onDelivered).not.toHaveBeenCalled();
  });

  // The page resets the screen for B inside its message listener; React renders it a task later,
  // and A's answer can land in between.
  it('does nothing when the newer request has the screen but has not rendered yet', async () => {
    const onDelivered = vi.fn();
    await show('A', onDelivered);
    onScreen.current = null;

    finish('A');

    expect(onDelivered).not.toHaveBeenCalled();
  });

  it('runs the latest close the page gave it', async () => {
    const first = vi.fn();
    const latest = vi.fn();
    await show('A', first);
    await show('A', latest);

    finish('A');

    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledTimes(1);
  });
});
