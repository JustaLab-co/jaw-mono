import { linkKv } from './link-kv';
import { ONRAMP_API_URL } from './onramp';

const TIMEOUT_MS = 10_000;

const HEADERS = { 'Cache-Control': 'no-store' };
export const refuse = (status: number) => new Response(null, { status, headers: HEADERS });
export const reply = (body: unknown, status: number) => Response.json(body, { status, headers: HEADERS });

/** The body as text, or null once it runs past `maxBytes`, without reading the rest. */
export async function readCapped(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string | null> {
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

/** Counts a call against its IP. Returns the status to refuse with, or null when it may go on. */
export async function overIpLimit(
  request: Request,
  { name, max, windowSeconds }: { name: string; max: number; windowSeconds: number }
): Promise<429 | 503 | null> {
  const ip =
    request.headers.get('x-real-ip') ?? request.headers.get('x-forwarded-for')?.split(',')[0].trim() ?? 'unknown';
  const window = Math.floor(Date.now() / 1000 / windowSeconds);
  try {
    const count = await linkKv().count(`rl:onramp:${name}:${ip}:${window}`, windowSeconds * 2);
    return count > max ? 429 : null;
  } catch {
    return 503;
  }
}

/** One call to the backend with the server's key. `data` is null for anything but a success. */
export async function callOnramp(
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ status: number; data: Record<string, unknown> | null }> {
  const key = process.env.ONRAMP_API_KEY;
  if (!key) return { status: 503, data: null };
  try {
    const res = await fetch(`${ONRAMP_API_URL}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...init.headers, 'x-api-key': key },
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return { status: res.status === 429 || res.status === 404 ? res.status : 502, data: null };
    return { status: res.status, data: (await res.json())?.result?.data ?? null };
  } catch {
    return { status: 502, data: null };
  }
}
