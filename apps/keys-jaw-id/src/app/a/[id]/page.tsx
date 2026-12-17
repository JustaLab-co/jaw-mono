import { headers } from 'next/headers';
import ShortLink from './short-link';
import { openerCountry } from '../../../lib/opener-country';

export default async function ShortLinkPage() {
  return <ShortLink country={openerCountry(await headers())} />;
}
