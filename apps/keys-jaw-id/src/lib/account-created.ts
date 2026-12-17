/** The route keeps an app name only up to 40 characters plus the MCP suffix, so a longer one is not sent. */
const MAX_APP_NAME_LENGTH = 80;

export type AccountCreated =
  | { via: 'page' }
  | {
      via: 'bridge';
      /** The bridge client from the init, like `jaw-mcp/a1b2c3d`. */
      client?: string;
      /** The app name from the init, like `Claude (via JAW MCP)`. */
      appName?: string;
    };

/**
 * Counts a new account in PostHog through /api/account-created. Fire-and-forget: it returns at once, never throws,
 * and nothing waits on it, so a slow or failing send never delays or fails account creation. `keepalive` lets the
 * post finish when the popup or tab closes right after the account is made. It carries no address, username or
 * credential.
 */
export function reportAccountCreated(event: AccountCreated): void {
  const body: Record<string, string> = { via: event.via };
  if (event.via === 'bridge') {
    if (event.client) body.client = event.client;
    if (event.appName && event.appName.length <= MAX_APP_NAME_LENGTH) body.appName = event.appName;
  }
  try {
    fetch('/api/account-created', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      keepalive: true,
    }).catch(() => undefined); // eslint-disable-line ci-checks/no-swallowed-errors -- the count is optional
  } catch {
    // The count is optional; account creation carries on without it.
  }
}
