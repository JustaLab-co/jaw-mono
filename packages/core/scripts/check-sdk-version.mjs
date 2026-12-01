// The release builds before it bumps the version, so a dist left from that
// build reports the previous SDK_VERSION. Refuse to pack it.
import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const { SDK_VERSION } = await import('@jaw.id/core');

if (SDK_VERSION !== version) {
  console.error(`dist has SDK_VERSION ${SDK_VERSION} but package.json is ${version}, rebuild before packing`);
  process.exit(1);
}
