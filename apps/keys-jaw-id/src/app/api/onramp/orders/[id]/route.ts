import { isAddress } from 'viem';
import type { OnrampOrderStatus } from '@jaw.id/ui';
import { callOnramp, overIpLimit, refuse, reply } from '../../../../../lib/onramp-server';

/** How a purchase is going, for the screen that opened it. */
export const dynamic = 'force-dynamic';

const ORDER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PER_MINUTE = { name: 'status', max: 120, windowSeconds: 60 };
const STATUSES: Record<OnrampOrderStatus, true> = {
  LINK_ISSUED: true,
  PENDING: true,
  PROCESSING: true,
  COMPLETED: true,
  FAILED: true,
  EXPIRED: true,
};

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  // A same-origin GET carries no Origin header, so this is what tells another site apart.
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return refuse(403);

  const { id } = await params;
  const address = new URL(request.url).searchParams.get('address');
  if (!ORDER_ID.test(id) || !address || !isAddress(address, { strict: false })) return refuse(400);

  const limited = await overIpLimit(request, PER_MINUTE);
  if (limited) return refuse(limited);

  const { status, data } = await callOnramp(`/orders/${id}`, { headers: { 'x-onramp-account': address } });
  if (!data) return refuse(status);
  if (typeof data.status !== 'string' || !Object.hasOwn(STATUSES, data.status)) return refuse(502);
  // The count alone, so the screen can tell a new failed payment from the last one.
  return reply({ status: data.status, attempts: Array.isArray(data.attempts) ? data.attempts.length : 0 }, 200);
}
