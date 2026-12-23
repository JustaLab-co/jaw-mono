import { headers } from 'next/headers';
import ShortLink from './short-link';
import { InAppBrowserGate } from '../../../components/InAppBrowserGate';
import { openerCountry } from '../../../lib/opener-country';

export default async function ShortLinkPage() {
  return (
    <InAppBrowserGate>
      <ShortLink country={openerCountry(await headers())} />
    </InAppBrowserGate>
  );
}
