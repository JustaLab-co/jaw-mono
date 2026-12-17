import { after } from 'next/server';
import { BRIDGE_CLIENT_PATTERN } from '../../../lib/bridge-frames';
import { openerCountry } from '../../../lib/opener-country';

export const dynamic = 'force-dynamic';

const MAX_BYTES = 512;
const POSTHOG_TIMEOUT_MS = 2000;

// jaw-agent names the app it relays for "<name> (via JAW MCP)", or
// "<name> (self-registered, via JAW MCP)" when the client registered itself
// and so chose its own name. Any other appName is not from the MCP and is not
// recorded.
const SELF_REGISTERED_SUFFIX = ' (self-registered, via JAW MCP)';
const MCP_SUFFIX = ' (via JAW MCP)';
const APP_PATTERN = /^[A-Za-z0-9 ._-]{1,40}$/;

type Properties = {
  via: 'bridge' | 'page';
  client?: string;
  app?: string;
  app_self_registered?: boolean;
  country?: string;
};

function parseJson(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function appOf(appName: unknown): Pick<Properties, 'app' | 'app_self_registered'> {
  if (typeof appName !== 'string') return {};
  for (const [suffix, selfRegistered] of [
    [SELF_REGISTERED_SUFFIX, true],
    [MCP_SUFFIX, false],
  ] as const) {
    if (!appName.endsWith(suffix)) continue;
    const app = appName.slice(0, -suffix.length);
    return APP_PATTERN.test(app) && app.trim() ? { app, app_self_registered: selfRegistered } : {};
  }
  return {};
}

// One anonymous event per new account: a fresh distinct id each time, no
// person profile, and PostHog's own IP geolocation off, so the event carries
// only how the account was made, the bridge client and app when there is one,
// Vercel's country code and the environment. No address, username or IP.
// Sent from production only, after the response, and its outcome never reaches
// the caller.
function sendCreatedEvent(properties: Properties) {
  const token = process.env.POSTHOG_PROJECT_TOKEN;
  const host = process.env.POSTHOG_HOST;
  if (!token || !host || process.env.VERCEL_ENV !== 'production') return;

  after(async () => {
    try {
      await fetch(`${host}/i/v0/e/`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          api_key: token,
          event: 'keys_account_created',
          distinct_id: crypto.randomUUID(),
          properties: {
            ...properties,
            environment: 'production',
            $process_person_profile: false,
            $geoip_disable: true,
          },
        }),
        signal: AbortSignal.timeout(POSTHOG_TIMEOUT_MS),
      });
    } catch {
      // Analytics never changes the answer.
    }
  });
}

async function readCapped(body: ReadableStream<Uint8Array> | null): Promise<string | null> {
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function POST(request: Request) {
  if (request.headers.get('origin') !== new URL(request.url).origin) return new Response(null, { status: 403 });

  if (Number(request.headers.get('content-length')) > MAX_BYTES) return new Response(null, { status: 413 });
  const text = await readCapped(request.body);
  if (text === null) return new Response(null, { status: 413 });

  const body = parseJson(text);
  const via = body?.via;
  if (via !== 'bridge' && via !== 'page') return new Response(null, { status: 400 });

  // The client and the app name are self-reported by whatever opened the
  // bridge, so each is kept only when it has the expected shape. They are for
  // counting only and never decide anything.
  const properties: Properties = { via };
  if (via === 'bridge') {
    if (typeof body.client === 'string' && BRIDGE_CLIENT_PATTERN.test(body.client)) properties.client = body.client;
    Object.assign(properties, appOf(body.appName));
  }
  const country = openerCountry(request.headers);
  if (country) properties.country = country;

  sendCreatedEvent(properties);
  return new Response(null, { status: 204 });
}
