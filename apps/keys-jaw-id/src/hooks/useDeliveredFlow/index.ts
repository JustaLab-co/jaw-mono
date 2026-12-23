import { useCallback, useRef } from 'react';

/**
 * Closes out a flow whose answer has reached the dApp, but only while its request is still
 * the one on screen.
 *
 * The SDK posts a new request to an open dialog without queueing it, so a second request can
 * take the screen while the first is still being sent. When the first answer then lands, its
 * tick and close must not fall on the second request, which nobody has approved yet.
 *
 * Returns `finishDeliveredFlow(requestId)`: runs the page's latest `onDelivered` (show the tick,
 * then close) when `requestId` is the pending request, and does nothing otherwise.
 */
export function useDeliveredFlow({
  pendingRequestId,
  onDelivered,
}: {
  pendingRequestId: string | null;
  onDelivered: () => void;
}): (requestId: string) => void {
  // Read when the answer lands, which is after any newer request has rendered.
  const pending = useRef(pendingRequestId);
  pending.current = pendingRequestId;
  const deliver = useRef(onDelivered);
  deliver.current = onDelivered;

  return useCallback((requestId: string) => {
    if (pending.current !== requestId) return;
    deliver.current();
  }, []);
}
