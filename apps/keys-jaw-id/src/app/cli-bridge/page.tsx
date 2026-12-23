import { headers } from 'next/headers';
import CLIBridge from './bridge';
import { InAppBrowserGate } from '../../components/InAppBrowserGate';
import { openerCountry } from '../../lib/opener-country';

export default async function CLIBridgePage() {
  return (
    <InAppBrowserGate>
      <CLIBridge country={openerCountry(await headers())} />
    </InAppBrowserGate>
  );
}
