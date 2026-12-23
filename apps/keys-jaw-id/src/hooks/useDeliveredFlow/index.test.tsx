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

function Page({ pendingRequestId, onDelivered }: { pendingRequestId: string | null; onDelivered: () => void }) {
  finish = useDeliveredFlow({ pendingRequestId, onDelivered });
  return null;
}

async function show(pendingRequestId: string | null, onDelivered: () => void) {
  await act(async () => root.render(<Page pendingRequestId={pendingRequestId} onDelivered={onDelivered} />));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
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
    const finishA = finish;
    await show('B', onDelivered);

    finishA('A');

    expect(onDelivered).not.toHaveBeenCalled();
  });

  it('does nothing once the screen was cleared', async () => {
    const onDelivered = vi.fn();
    await show('A', onDelivered);
    await show(null, onDelivered);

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
