import { useCallback, useRef } from 'react';

/**
 * Closes out a flow whose answer has reached the dApp, but only while its request is still
 * the one on screen.
 *
 * The SDK posts a new request to an open dialog without queueing it, so a second request can
 * take the screen while the first is still being sent. When the first answer then lands, its
 * tick and close must not fall on the second request, which nobody has approved yet.
 *
 * `onScreen` holds the id of the request that has the screen. The page writes it where it sets
 * the pending request, not when it renders: a new request resets the screen in the message
 * listener and React renders that a task later, and an answer can land in between.
 *
 * Returns `finishDeliveredFlow(requestId)`: runs the page's latest `onDelivered` (show the tick,
 * then close) when `requestId` has the screen, and does nothing otherwise.
 */
export function useDeliveredFlow({
  onScreen,
  onDelivered,
}: {
  onScreen: { readonly current: string | null };
  onDelivered: () => void;
}): (requestId: string) => void {
  const deliver = useRef(onDelivered);
  deliver.current = onDelivered;

  return useCallback(
    (requestId: string) => {
      if (onScreen.current !== requestId) return;
      deliver.current();
    },
    [onScreen]
  );
}
