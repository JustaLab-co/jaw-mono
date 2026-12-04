// The proving circuits keys serves must be exactly the files the 0xbow SDK pins,
// and must belong to the SDK version installed. The files are in Git LFS: a
// checkout without LFS has a pointer in their place, whose oid is the file's
// sha256, so this test reads the pin from either and needs no LFS download.
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_CIRCUIT_MANIFEST } from '@0xbow/privacy-pools-v2-sdk';
import { CIRCUITS_BASE_URL, CIRCUITS_SDK_VERSION, SERVED_CIRCUITS, privacyPoolsRpcUrl } from './privacy-pools';

const publicDir = join(__dirname, '../../public');
const root = join(__dirname, '../../../..');

/** The sha256 of a served file, from its bytes or from its LFS pointer. */
function servedSha256(path: string): string {
  const bytes = readFileSync(path);
  const text = bytes.subarray(0, 200).toString('utf8');
  if (text.startsWith('version https://git-lfs.github.com/spec/v1')) {
    const oid = /oid sha256:([0-9a-f]{64})/.exec(bytes.toString('utf8'));
    if (!oid) throw new Error(`${path} is an LFS pointer without an oid`);
    return oid[1];
  }
  return createHash('sha256').update(bytes).digest('hex');
}

describe('served circuits', () => {
  const files = (circuit: string) =>
    [
      ['wasm', `${circuit}_js/${circuit}.wasm`],
      ['provingKey', 'groth16_pkey.zkey'],
      ['verificationKey', 'groth16_vkey.json'],
    ] as const;

  it.each(SERVED_CIRCUITS.flatMap((c) => files(c).map(([kind, file]) => [c, kind, file] as const)))(
    '%s %s matches the SDK pin',
    (circuit, kind, file) => {
      const path = join(publicDir, CIRCUITS_BASE_URL, circuit, file);
      expect(existsSync(path)).toBe(true);
      const pins = (DEFAULT_CIRCUIT_MANIFEST as Record<string, Record<string, string>>)[circuit];
      expect(servedSha256(path)).toBe(pins[`${kind}Sha256`].toLowerCase().replace(/^0x/, ''));
    }
  );

  it('belong to the installed SDK version, so a bump copies its circuits first', () => {
    const manifest = JSON.parse(
      readFileSync(join(root, 'node_modules/@0xbow/privacy-pools-v2-sdk/package.json'), 'utf8')
    ) as { version: string };
    expect(manifest.version).toBe(CIRCUITS_SDK_VERSION);
  });

  it('are stored in Git LFS, not in the history', () => {
    const attributes = readFileSync(join(root, '.gitattributes'), 'utf8');
    expect(attributes).toContain('apps/keys-jaw-id/public/circuits/**/*.zkey filter=lfs');
    expect(attributes).toContain('apps/keys-jaw-id/public/circuits/**/*.wasm filter=lfs');
  });
});

describe('privacyPoolsRpcUrl', () => {
  it("is JAW's RPC for BNB Chain, with the app's API key when there is one", () => {
    expect(privacyPoolsRpcUrl()).toMatch(/\?chainId=56$/);
    expect(privacyPoolsRpcUrl('k&y')).toMatch(/\?chainId=56&api-key=k%26y$/);
  });
});
