import { afterEach, describe, expect, it, vi } from 'vitest';
import { RECOVERY_APPROVE_PATH, playgroundRecoveryApproveUrl } from './recovery-approve';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('playgroundRecoveryApproveUrl', () => {
  it('points guardians at the playground’s own approve page on the origin it is served from', () => {
    vi.stubGlobal('window', { location: { origin: 'https://playground.jaw.id' } });

    expect(playgroundRecoveryApproveUrl()).toBe('https://playground.jaw.id/recover/approve');
  });

  it('keeps a local dev origin with its port, so the link opens the dev server', () => {
    vi.stubGlobal('window', { location: { origin: 'http://localhost:3001' } });

    expect(playgroundRecoveryApproveUrl()).toBe('http://localhost:3001/recover/approve');
  });

  it('is the path of the route that reads the request id appended to it', () => {
    expect(RECOVERY_APPROVE_PATH).toBe('/recover/approve');
  });

  it('has no page to name while rendering on the server', () => {
    vi.stubGlobal('window', undefined);

    expect(playgroundRecoveryApproveUrl()).toBeUndefined();
  });
});
