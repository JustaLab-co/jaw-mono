import { after } from 'next/server';
import { BRIDGE_CLIENT_PATTERN } from '../../../lib/bridge-frames';

export const dynamic = 'force-dynamic';

const MAX_BYTES = 256;
const COUNTRY_PATTERN = /^[A-Z]{2}$/;
const POSTHOG_TIMEOUT_MS = 2000;

function parseJson(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// One anonymous event per page load: a fresh distinct id each time, no person
// profile, and PostHog's own IP geolocation off, so the event carries only the
// client, Vercel's country code and the environment. Sent from production only,
// after the response, and its outcome never reaches the caller.
function sendOpenedEvent(client: string, country: string | undefined) {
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
          event: 'keys_bridge_opened',
          distinct_id: crypto.randomUUID(),
          properties: {
            client,
            country,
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
  const client = body?.client;
  if (typeof client !== 'string' || !BRIDGE_CLIENT_PATTERN.test(client)) return new Response(null, { status: 400 });

  // Vercel's two-letter country code for the opener's IP; nothing else of
  // Vercel's geo headers is read.
  const rawCountry = request.headers.get('x-vercel-ip-country') ?? '';
  const country = COUNTRY_PATTERN.test(rawCountry) ? rawCountry : undefined;

  console.warn(JSON.stringify({ msg: 'bridge client', client, country }));
  sendOpenedEvent(client, country);
  return new Response(null, { status: 204 });
}
