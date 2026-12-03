// @vitest-environment jsdom
// Where a recovery start sends the guardians: the page the app named, held to core's
// `isRecoveryApproveUrl`, the rule core holds an app's guardian page to, else this keys
// deployment's own guardian page. The screens themselves
// are covered through the component that answers the request (RequestModals/recovery.test.tsx).
import { describe, it, expect } from 'vitest';
import { standardErrorCodes } from '@jaw.id/core';

import { RECOVERY_APPROVE_PATH, recoveryApproveUrl } from './index';

describe('the guardian pages keys accepts, by core’s rule', () => {
  it.each([
    'https://app.example/guardians',
    'https://app.example:8443/recover?from=app',
    'https://xn--bcher-kva.example/guardians',
    'http://localhost:3000/guardians',
    'http://127.0.0.1:3001/recover/approve',
  ])('accepts %s', (url) => {
    expect(recoveryApproveUrl(url)).toBe(url);
  });

  it.each([
    ['plain http on a public host', 'http://app.example/guardians'],
    ['http on a host that only starts like localhost', 'http://localhost.app.example/guardians'],
    ['a user name and password before the host', 'https://user:pass@app.example/guardians'],
    ['a host that is not written in plain ASCII', 'https://bücher.example/guardians'],
    ['a script URL', 'javascript:alert(1)'],
    ['a data URL', 'data:text/html,hello'],
    ['a relative path', '/guardians'],
    ['text that is no URL', 'guardians'],
    ['a value that is not a string', 42],
    ['an object', { href: 'https://app.example' }],
  ])('refuses %s with -32602', (_, url) => {
    let thrown: unknown;
    try {
      recoveryApproveUrl(url);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as { code?: number } | undefined)?.code).toBe(standardErrorCodes.rpc.invalidParams);
  });
});

describe('recoveryApproveUrl', () => {
  it.each([undefined, null, ''])("links guardians to keys' own page when the request names none (%s)", (sent) => {
    expect(recoveryApproveUrl(sent)).toBe(`${window.location.origin}${RECOVERY_APPROVE_PATH}`);
    expect(RECOVERY_APPROVE_PATH).toBe('/recover/approve');
  });

  it('keeps the page the request names, exactly as sent', () => {
    expect(recoveryApproveUrl('https://app.example/guardians?ref=1')).toBe('https://app.example/guardians?ref=1');
  });

  it('refuses a page a shared link may not point at with -32602', () => {
    for (const sent of ['http://app.example/guardians', 'javascript:alert(1)', 42]) {
      let thrown: unknown;
      try {
        recoveryApproveUrl(sent);
      } catch (error) {
        thrown = error;
      }
      expect((thrown as { code?: number } | undefined)?.code).toBe(standardErrorCodes.rpc.invalidParams);
    }
  });
});
