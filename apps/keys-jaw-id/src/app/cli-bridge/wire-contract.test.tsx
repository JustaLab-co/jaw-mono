// @vitest-environment jsdom
import { act } from 'react';
import { decrypt, exportKeyToHexString, generateKeyPair } from '@jaw.id/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', async () => (await import('./harness-state')).navigationMock);
vi.mock('@jaw.id/ui', async () => (await import('./harness-state')).uiMock);
vi.mock('@jaw.id/core', async (original) => (await import('./harness-state')).coreMock(await original<object>()));
// The request headers the server pages read, set by the reply fixtures.
const request = vi.hoisted(() => ({ headers: {} as Record<string, string> }));
vi.mock('next/headers', () => ({ headers: async () => new Headers(request.headers) }));

import { createHmac } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import CLIBridgePage from './bridge';
import CLIBridgeServerPage from './page';
import ShortLinkPage from '../a/[id]/short-link';
import {
  FakeSocket,
  answers,
  connect,
  created,
  deliver,
  root,
  secret,
  setUp,
  start,
  tearDown,
  unb64,
} from './test-harness';

type Client = { family: string; versions: string; current: boolean };
type Fixture = {
  name: string;
  sentBy: string[];
  clients: Client[];
  frame?: Record<string, unknown>;
  fragment?: string;
  query?: string;
  shortLink?: { id: string; key: string; blob: string };
  reply?: Record<string, unknown>;
  given?: { headers: Record<string, string>; frame: Record<string, unknown> };
  expect?: Record<string, unknown>;
};

const fixturesDir = join(__dirname, 'fixtures');
const files = readdirSync(fixturesDir);
const fixtureFiles = files.filter((file) => file !== 'README.md' && file !== 'manifest.json');
const fixtures: Fixture[] = fixtureFiles
  .filter((file) => file.endsWith('.json'))
  .map((file) => ({ name: file, ...JSON.parse(readFileSync(join(fixturesDir, file), 'utf8')) }));
const framesOf = (type: string) => fixtures.filter((f) => f.frame?.type === type);
const HANDLED_FRAME_TYPES = ['init', 'rpc_request', 'shutdown'];
const FAMILIES = ['cli', 'mcp'];
// What the page sends back that clients read.
const REPLY_TYPES = ['ready'];
const kindOf = (f: Fixture) =>
  f.frame ? String(f.frame.type) : f.reply ? `reply:${String(f.reply.type)}` : f.shortLink ? 'short-link' : 'link';
const REPLY_KINDS = REPLY_TYPES.map((type) => `reply:${type}`);
// Only the MCP server hands out short links; the CLI opens the long link itself.
const KINDS: Record<string, string[]> = {
  cli: [...HANDLED_FRAME_TYPES, 'link', ...REPLY_KINDS],
  mcp: [...HANDLED_FRAME_TYPES, 'link', 'short-link', ...REPLY_KINDS],
};

beforeEach(setUp);
afterEach(tearDown);

async function lastReply(ws: FakeSocket) {
  const reply = ws.sent.at(-1)!;
  return JSON.parse(
    await decrypt(secret, {
      iv: unb64(reply.iv as string),
      cipherText: unb64(reply.ciphertext as string).buffer as ArrayBuffer,
    })
  );
}

describe('the fixture folder', () => {
  it('holds only the README, the manifest and fixtures, each well formed', () => {
    expect(fixtureFiles.filter((file) => !file.endsWith('.json'))).toEqual([]);
    for (const f of fixtures) {
      expect(f.sentBy.length, f.name).toBeGreaterThan(0);
      expect(
        Number('frame' in f) + Number('fragment' in f) + Number('shortLink' in f) + Number('reply' in f),
        f.name
      ).toBe(1);
      if (f.frame) expect(HANDLED_FRAME_TYPES, f.name).toContain(f.frame.type);
      if (f.reply) {
        expect(REPLY_TYPES, f.name).toContain(f.reply.type);
        expect(f.given?.frame.type, f.name).toBe('init');
      }
      expect(f.clients.length, f.name).toBeGreaterThan(0);
      for (const c of f.clients) {
        expect(FAMILIES, f.name).toContain(c.family);
        expect(typeof c.versions, f.name).toBe('string');
        expect(typeof c.current, f.name).toBe('boolean');
      }
    }
  });

  it('has a current fixture for every kind of message each client sends today', () => {
    for (const family of FAMILIES) {
      const current = fixtures.filter((f) => f.clients.some((c) => c.family === family && c.current));
      expect(new Set(current.map(kindOf)), family).toEqual(new Set(KINDS[family]));
    }
  });

  it('matches the manifest, so adding or deleting a fixture is a change to the manifest', () => {
    const manifest = JSON.parse(readFileSync(join(fixturesDir, 'manifest.json'), 'utf8'));
    expect(fixtureFiles.sort()).toEqual([...manifest].sort());
  });
});

describe('cli-bridge page handles what clients send', () => {
  const WORKSPACE_KEY = 'workspace-key';
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => (url === '/api/cli-key' ? { apiKey: WORKSPACE_KEY } : {}),
    }));
    vi.stubGlobal('fetch', fetchMock);
  });

  it.each(framesOf('init'))('builds the SDK and answers ready for the init in $name', async ({ frame, expect: e }) => {
    const ws = await start();
    const before = ws.sent.length;

    await deliver(ws, frame!);
    await vi.waitFor(() => expect(ws.sent.length).toBeGreaterThan(before));

    const ready = await lastReply(ws);
    expect(ready).toMatchObject({ type: 'ready', chainId: frame!.chainId, replays: true });
    expect(ready.apiKey).toBe(e!.readyApiKey);
    expect(created.configs).toHaveLength(1);
    const config = created.configs[0];
    expect(config.appName).toBe(e!.appName);
    expect(config.defaultChainId).toBe(e!.defaultChainId);
    expect(config.apiKey).toBe(e!.apiKey);
    expect(config.ens).toBe(e!.ens);
    expect(config.paymasters).toEqual(e!.paymasters);
    expect(config.appLogoUrl).toBe(e!.appLogoUrl);
    expect(created.handlerOptions[0]).toEqual({
      originLabel: 'via JAW bridge',
      answerBeforeTick: true,
      ...(e!.account ? { expectedAccount: e!.account } : {}),
      onAccountCreated: expect.any(Function),
      ...(String(e!.client).startsWith('jaw-mcp/')
        ? { onramp: expect.any(Object), onPurchaseChange: expect.any(Function) }
        : {}),
    });
    const posted = fetchMock.mock.calls.filter(([url]) => url === '/api/bridge-client');
    expect(posted.map(([, options]) => options.body)).toEqual(e!.client ? [JSON.stringify({ client: e!.client })] : []);
  });

  it.each(framesOf('rpc_request'))('hands the provider what $name says it should', async ({ frame, expect: e }) => {
    const asked = vi.fn(async () => '0xok');
    created.request = asked;
    const ws = await start();
    await deliver(ws, { type: 'init', chainId: 84532, apiKey: 'k' });
    await vi.waitFor(() => expect(ws.sent).toHaveLength(2));

    await deliver(ws, frame!);

    const id = frame!.id as string;
    await vi.waitFor(async () => expect(await answers(ws, id)).toHaveLength(1));
    expect(await answers(ws, id)).toEqual([{ type: 'rpc_response', id, success: true, data: '0xok' }]);
    expect(asked).toHaveBeenCalledWith({ method: frame!.method, params: e!.params });
  });

  it.each(framesOf('shutdown'))('closes the tab on the frame in $name', async ({ frame }) => {
    const close = vi.spyOn(window, 'close').mockImplementation(() => undefined);
    try {
      const ws = await start();

      await deliver(ws, frame!);

      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      close.mockRestore();
    }
  });

  it.each(fixtures.filter((f) => f.fragment))(
    'connects and proves the link in $name as its query and fragment allow',
    async ({ query, fragment, expect: e }) => {
      const params = new URLSearchParams(query);
      const link = new URLSearchParams(fragment);
      created.query = query!;
      window.location.hash = fragment!;
      await act(async () => root.render(<CLIBridgePage />));
      await vi.waitFor(() => expect(FakeSocket.all).toHaveLength(1));
      const ws = FakeSocket.all[0];
      expect(ws.url).toBe(`${params.get('relay')}?session=${encodeURIComponent(params.get('session')!)}&role=browser`);

      await act(async () => ws.onopen!());

      const exchange = ws.sent[0];
      expect(exchange.type).toBe('key_exchange');
      if (!e!.proof) return expect(exchange).not.toHaveProperty('proof');
      const proof = createHmac('sha256', Buffer.from(link.get('s')!, 'base64url'))
        .update(`jaw-bridge-key/1\n${params.get('session')}\n${link.get('pk')}\n${exchange.publicKey}`)
        .digest('hex');
      expect(exchange.proof).toBe(proof);
    }
  );

  it.each(fixtures.filter((f) => f.shortLink))(
    'opens the short link in $name and proves it with the secret inside',
    async ({ shortLink, expect: e }) => {
      const opened = e!.opened as Record<string, string>;
      fetchMock.mockImplementation(async (url: string) =>
        url === `/api/a/${shortLink!.id}`
          ? new Response(JSON.stringify({ blob: shortLink!.blob }))
          : new Response(JSON.stringify(url === '/api/cli-key' ? { apiKey: WORKSPACE_KEY } : {}))
      );
      created.params = { id: shortLink!.id };
      window.location.hash = shortLink!.key;
      await act(async () => root.render(<ShortLinkPage />));
      await vi.waitFor(() => expect(FakeSocket.all).toHaveLength(1));
      const ws = FakeSocket.all[0];
      expect(ws.url).toBe(`${opened.relay}?session=${encodeURIComponent(opened.session)}&role=browser`);

      await act(async () => ws.onopen!());

      const exchange = ws.sent[0];
      expect(exchange.type).toBe('key_exchange');
      const proof = createHmac('sha256', Buffer.from(opened.s, 'base64url'))
        .update(`jaw-bridge-key/1\n${opened.session}\n${opened.pk}\n${exchange.publicKey}`)
        .digest('hex');
      expect(e!.proof).toBe(true);
      expect(exchange.proof).toBe(proof);
    }
  );

  it.each(fixtures.filter((f) => f.reply))(
    'sends the reply in $name, rendered by the server page from the request headers',
    async ({ reply, given }) => {
      request.headers = given!.headers;
      try {
        const cli = await generateKeyPair();
        window.location.hash = `pk=${await exportKeyToHexString('public', cli.publicKey)}`;
        const page = await CLIBridgeServerPage();
        await act(async () => root.render(page));
        const ws = await connect(1, cli);
        const before = ws.sent.length;

        await deliver(ws, given!.frame);
        await vi.waitFor(() => expect(ws.sent.length).toBeGreaterThan(before));

        expect(await lastReply(ws)).toEqual(reply);
      } finally {
        request.headers = {};
      }
    }
  );
});
