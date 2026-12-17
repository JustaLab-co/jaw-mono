import { headers } from 'next/headers';
import CLIBridge from './bridge';
import { openerCountry } from '../../lib/opener-country';

export default async function CLIBridgePage() {
  return <CLIBridge country={openerCountry(await headers())} />;
}
