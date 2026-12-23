import { isAddress } from 'viem';
import { isListOf, isOpenUrl, isSymbol } from '../../../../lib/onramp';
import { callOnramp, countIp, overIpLimit, readCapped, refuse, reply } from '../../../../lib/onramp-server';

/**
 * Makes a purchase order for the add funds screen. The key that may do so stays on this server;
 * the browser gets back only the order's id and the link to open.
 */
export const dynamic = 'force-dynamic';

const MAX_BYTES = 4096;
// A day, like the backend's own cap: an hourly limit would let one visitor use that cap up over a day.
// Only orders count, not attempts that made none, or a backend outage would block an office for the day.
const PER_DAY = { name: 'create', max: 20, windowSeconds: 24 * 3600 };
/** Bounds the attempts themselves, since those that made no order are given back. */
const PER_MINUTE = { name: 'attempt', max: 10, windowSeconds: 60 };

const isChainId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

export async function POST(request: Request) {
  if (request.headers.get('origin') !== new URL(request.url).origin) return refuse(403);

  const text = await readCapped(request.body, MAX_BYTES);
  if (text === null) return refuse(413);
  const order = orderOf(text);
  if (!order) return refuse(400);

  const tooFast = await overIpLimit(request, PER_MINUTE);
  if (tooFast) return logged(tooFast);
  const { refusal, giveBack } = await countIp(request, PER_DAY);
  if (refusal) {
    if (refusal === 429) await giveBack();
    return logged(refusal);
  }

  const { status, data, refused } = await callOnramp('/link', {
    method: 'POST',
    headers: { 'idempotency-key': crypto.randomUUID() },
    body: JSON.stringify({ ...order, source: 'keys' }),
  });
  if (!data) {
    if (refused) await giveBack();
    return logged(status);
  }

  const { orderId, openUrl, expiresAt } = data;
  if (!isOpenUrl(openUrl)) return logged(502);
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
