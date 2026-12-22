import { isAddress } from 'viem';
import { ONRAMP_API_URL, isListOf, isSymbol } from '../../../../lib/onramp';
import { callOnramp, overIpLimit, readCapped, refuse, reply } from '../../../../lib/onramp-server';

/**
 * Makes a purchase order for the add funds screen. The key that may do so stays on this server;
 * the browser gets back only the order's id and the link to open.
 */
export const dynamic = 'force-dynamic';

const MAX_BYTES = 4096;
/** One path segment under the backend's open route: nothing else may be opened in the user's tab. */
const OPEN_TOKEN = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const PER_HOUR = { name: 'create', max: 20, windowSeconds: 3600 };

const isChainId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

export async function POST(request: Request) {
  if (request.headers.get('origin') !== new URL(request.url).origin) return refuse(403);

  const text = await readCapped(request.body, MAX_BYTES);
  if (text === null) return refuse(413);
  const order = orderOf(text);
  if (!order) return refuse(400);

  const limited = await overIpLimit(request, PER_HOUR);
  if (limited) return logged(limited);

  const { status, data } = await callOnramp('/link', {
    method: 'POST',
    headers: { 'idempotency-key': crypto.randomUUID() },
    body: JSON.stringify({ ...order, source: 'keys' }),
  });
  if (!data) return logged(status);

  const { orderId, openUrl, expiresAt } = data;
  const prefix = `${ONRAMP_API_URL}/open/`;
  if (typeof openUrl !== 'string' || !openUrl.startsWith(prefix) || !OPEN_TOKEN.test(openUrl.slice(prefix.length))) {
    return logged(502);
  }
  logged(201);
  return reply({ orderId, openUrl, expiresAt }, 201);
}

/** The order as the backend takes it, holding only the fields named here, or null when it is malformed. */
function orderOf(text: string) {
  let body: Record<string, unknown> | null;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  const { address, chainId, chainIds, token, tokens } = body ?? {};
  if (typeof address !== 'string' || !isAddress(address, { strict: false })) return null;
  if (chainId !== undefined && !isChainId(chainId)) return null;
  if (!isListOf(chainIds, isChainId)) return null;
  // A coin the user is locked to is locked on its network, so one without the other is refused.
  if (token !== undefined && (!isSymbol(token) || chainId === undefined)) return null;
  if (tokens !== undefined && !isListOf(tokens, isSymbol)) return null;
  return { address, chainId, chainIds, token, tokens };
}

/** Says how it went, never for whom. */
function logged(status: number): Response {
  console.warn(JSON.stringify({ msg: 'onramp order', status }));
  return refuse(status);
}
