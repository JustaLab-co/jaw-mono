'use client';

import { useCallback, useEffect, useState } from 'react';
import type { Account, RecoveryConfig, RecoverySetupPlan } from '@jaw.id/core';

export interface UseRecoverySetupPlanResult {
  /** What `setupRecovery` would sign for the config, and where; null until the read lands. */
  plan: RecoverySetupPlan | null;
  loading: boolean;
  /** What the read failed with; null while it has not failed. */
  error: unknown;
  /** Read again; resolves to the fresh plan, or null when the read failed. */
  reload: () => Promise<RecoverySetupPlan | null>;
}

/**
 * Reads what a recovery setup would sign (`Account.getRecoverySetupPlan`): the changes from the
 * base network's guardians, the networks it goes to, the networks it leaves as they are, and the
 * requests whose valid approvals it would let be opened. The setup screen shows this plan, and
 * hands the same object back to `setupRecovery` as `expected`, so what is signed is what was shown.
 *
 * @param account - The account signing the change; nothing is read without one
 * @param config - The config the app asked for; nothing is read without one
 */
export function useRecoverySetupPlan({
  account,
  config,
}: {
  account?: Pick<Account, 'getRecoverySetupPlan'> | null;
  config?: RecoveryConfig | null;
}): UseRecoverySetupPlanResult {
  const [plan, setPlan] = useState<RecoverySetupPlan | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    setPlan(null);
    setError(null);
    if (!account || !config) return;

    let cancelled = false;
    account.getRecoverySetupPlan(config).then(
      (fresh) => {
        if (!cancelled) setPlan(fresh);
      },
      (readError: unknown) => {
        if (!cancelled) setError(readError);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [account, config]);

  const reload = useCallback(async () => {
    if (!account || !config) return null;
    try {
      const fresh = await account.getRecoverySetupPlan(config);
      setPlan(fresh);
      setError(null);
      return fresh;
    } catch (readError) {
      setError(readError);
      return null;
    }
  }, [account, config]);

  return { plan, loading: !!account && !!config && !plan && error === null, error, reload };
}
