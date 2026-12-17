// @vitest-environment jsdom
import { act } from 'react';
import { exportKeyToHexString, generateKeyPair } from '@jaw.id/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', async () => (await import('./harness-state')).navigationMock);
vi.mock('@jaw.id/ui', async () => (await import('./harness-state')).uiMock);
vi.mock('@jaw.id/core', async (original) => (await import('./harness-state')).coreMock(await original<object>()));
// What Vercel puts on the request; each test sets it.
const request = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock('next/headers', () => ({ headers: async () => request.headers }));

import CLIBridgePage from './page';
import ShortLinkPage from '../a/[id]/page';
import { connect, created, host, init, root, setUp, tearDown } from './test-harness';
import { sealForTest } from '../../lib/short-link.testkit';

const SHORT_ID = 'AQEBAQEBAQEBAQEBAQEBAQ';
const SHORT_KEY = 'AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI';

beforeEach(() => {
  setUp();
  request.headers = new Headers();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}'))
  );
});
afterEach(tearDown);

/** Renders what the server page returns, as Next would after reading the request headers. */
async function renderLongLink() {
  const cli = await generateKeyPair();
  window.location.hash = `pk=${await exportKeyToHexString('public', cli.publicKey)}`;
  const page = await CLIBridgePage();
  await act(async () => root.render(page));
  return connect(1, cli);
}

async function renderShortLink() {
  const cli = await generateKeyPair();
  const blob = await sealForTest(
    {
      v: 1,
      session: 's1',
      relay: 'wss://relay.example.test',
      pk: await exportKeyToHexString('public', cli.publicKey),
      s: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc',
    },
    SHORT_ID,
    SHORT_KEY
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => new Response(url === `/api/a/${SHORT_ID}` ? JSON.stringify({ blob }) : '{}'))
  );
  created.params = { id: SHORT_ID };
  window.location.hash = SHORT_KEY;
  const page = await ShortLinkPage();
  await act(async () => root.render(page));
  return connect(1, cli);
}

describe.each([
  ['/cli-bridge', renderLongLink],
  ['/a/[id]', renderShortLink],
])('the ready frame %s sends', (_, render) => {
  it("carries Vercel's country code", async () => {
    request.headers = new Headers({ 'x-vercel-ip-country': 'ZW' });
    const ws = await render();

    const ready = await init(ws, {});

    expect(ready).toMatchObject({ type: 'ready', country: 'ZW' });
  });

  it('has no country when the header is missing', async () => {
    const ws = await render();

    const ready = await init(ws, {});

    expect(ready.type).toBe('ready');
    expect(ready).not.toHaveProperty('country');
  });

  it.each(['zw', 'ZWE', 'Z1', '', 'XX-1'])('has no country for the header %j', async (value) => {
    request.headers = new Headers({ 'x-vercel-ip-country': value });
    const ws = await render();

    const ready = await init(ws, {});

    expect(ready.type).toBe('ready');
    expect(ready).not.toHaveProperty('country');
  });

  it('reads no other geo header Vercel sends', async () => {
    request.headers = new Headers({
      'x-vercel-ip-city': 'Harare',
      'x-vercel-ip-country-region': 'HA',
      'x-vercel-ip-latitude': '-17.82',
      'x-vercel-ip-longitude': '31.05',
    });
    const ws = await render();

    const ready = await init(ws, {});

    expect(ready).not.toHaveProperty('country');
    expect(JSON.stringify(ready)).not.toMatch(/Harare|-17\.82|31\.05/);
  });

  it('never shows the country to the owner', async () => {
    request.headers = new Headers({ 'x-vercel-ip-country': 'ZW' });
    const ws = await render();

    await init(ws, {});

    expect(host.textContent).not.toContain('ZW');
  });
});
