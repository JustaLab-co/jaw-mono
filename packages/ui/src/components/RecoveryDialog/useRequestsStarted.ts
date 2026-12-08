'use client';

import { useEffect, useState } from 'react';
import { assertCeremonyForRequest, getCeremony } from '@jaw.id/core';
import type { Hex } from 'viem';

/** The most requests whose start is read for one prompt: the rest are named without it. */
const MAX_REQUESTS_READ = 20;

/**
 * When each request was started (its `createdAt`, ISO 8601), read from the request itself and
 * checked against its id: a plan names a request only by its id and the end of its approvals.
 * Keyed by the id in lower case. A request whose read is on its way or failed has no entry.
 */
export function useRequestsStarted(requestIds: readonly Hex[], apiKey?: string): Record<string, string> {
  const [started, setStarted] = useState<Record<string, string>>({});
  // Read again only when the requests listed change, not on every render.
  const key = requestIds.map((requestId) => requestId.toLowerCase()).join(',');

  useEffect(() => {
    let live = true;
    for (const requestId of key ? (key.split(',') as Hex[]).slice(0, MAX_REQUESTS_READ) : []) {
      getCeremony(requestId, apiKey).then(
        (ceremony) => {
          try {
            assertCeremonyForRequest(ceremony, requestId);
          } catch {
            return;
          }
          if (live && typeof ceremony.createdAt === 'string') {
            setStarted((current) => ({ ...current, [requestId]: ceremony.createdAt }));
          }
        },
        () => undefined
      );
    }
    return () => {
      live = false;
    };
  }, [key, apiKey]);

  return started;
}
