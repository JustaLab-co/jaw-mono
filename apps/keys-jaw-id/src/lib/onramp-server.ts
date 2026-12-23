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

interface IpLimit {
  name: string;
  max: number;
  windowSeconds: number;
}

/** Counts a call against its IP. Returns the status to refuse with, or null when it may go on. */
export const overIpLimit = async (request: Request, limit: IpLimit) => (await countIp(request, limit)).refusal;

/** The same, for a limit on what calls achieve: `giveBack` takes this one off the count again. */
export async function countIp(
  request: Request,
  { name, max, windowSeconds }: IpLimit
): Promise<{ refusal: 429 | 503 | null; giveBack: () => Promise<void> }> {
  const ip =
    request.headers.get('x-real-ip') ?? request.headers.get('x-forwarded-for')?.split(',')[0].trim() ?? 'unknown';
  const window = Math.floor(Date.now() / 1000 / windowSeconds);
  // Kept, so what is given back comes off the window it was counted in.
  const key = `rl:onramp:${name}:${ip}:${window}`;
  const add = (by?: number) => linkKv().count(key, windowSeconds * 2, by);
  const giveBack = async () => {
    try {
      await add(-1);
    } catch {
      // The count then stays one too high until its window ends.
    }
  };
  try {
    return { refusal: (await add()) > max ? 429 : null, giveBack };
  } catch {
    return { refusal: 503, giveBack };
  }
}

/**
 * One call to the backend with the server's key. `data` is null for anything but a success, and
 * `refused` is set when the backend surely did nothing: a timeout or a broken answer may hide a success.
 */
export async function callOnramp(
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ status: number; data: Record<string, unknown> | null; refused?: boolean }> {
  const key = process.env.ONRAMP_API_KEY;
  if (!key) return { status: 503, data: null, refused: true };
  try {
    const res = await fetch(`${ONRAMP_API_URL}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...init.headers, 'x-api-key': key },
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      // 503 is how the backend says that buying is off or its daily cap is reached.
      const refused = res.status < 500 || res.status === 503;
      return { status: res.status === 429 || res.status === 404 ? res.status : 502, data: null, refused };
    }
    const data = (await res.json())?.result?.data ?? null;
    return { status: data ? res.status : 502, data };
  } catch {
    return { status: 502, data: null };
  }
}
