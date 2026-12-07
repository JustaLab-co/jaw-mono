import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveRelativePath, mergeDescriptor, loadDescriptor, getDefaultDescriptorSource } from './source';

/* eslint-disable @typescript-eslint/no-explicit-any */
// Imports from './source' directly (not the barrel), so this stays free of the
// @jaw.id/core-dependent formatter — the point of the module split.

describe('resolveRelativePath', () => {
  it('resolves ../ segments relative to the including file', () => {
    expect(
      resolveRelativePath('registry/permit/eip712-permit-usdc.json', '../../ercs/eip712-erc2612-permit.json')
    ).toBe('ercs/eip712-erc2612-permit.json');
  });

  it('handles ./ (same directory)', () => {
    expect(resolveRelativePath('a/b/c.json', './d.json')).toBe('a/b/d.json');
  });
});

describe('mergeDescriptor', () => {
  it('keeps base formats, lets local context win, merges nested objects', () => {
    const base = {
      context: { eip712: { domain: { name: 'USD Coin' } } },
      display: { formats: { 'Permit(x)': { intent: 'base intent' } } },
    } as any;
    const local = {
      context: { eip712: { deployments: [{ chainId: 1, address: '0xusdc' }] } },
      display: { formats: {} },
    } as any;

    const merged = mergeDescriptor(base, local);
    expect(merged.display.formats['Permit(x)']).toEqual({ intent: 'base intent' });
    expect(merged.context.eip712?.domain).toEqual({ name: 'USD Coin' });
    expect(merged.context.eip712?.deployments).toEqual([{ chainId: 1, address: '0xusdc' }]);
  });

  it('deep-merges eip712.domain so base fields survive a local override', () => {
    const base = {
      context: { eip712: { domain: { name: 'USD Coin', version: '2' } } },
      display: { formats: {} },
    } as any;
    const local = { context: { eip712: { domain: { chainId: 1 } } }, display: { formats: {} } } as any;
    const merged = mergeDescriptor(base, local);
    // local's chainId is added, base's name+version are NOT dropped (a shallow spread would).
    expect(merged.context.eip712?.domain).toEqual({ name: 'USD Coin', version: '2', chainId: 1 });
  });
});

describe('loadDescriptor', () => {
  const makeSource = (files: Record<string, unknown>) =>
    ({
      getCalldataIndex: async () => ({}),
      getEip712Index: async () => ({}),
      getDescriptor: async (p: string) => {
        if (!(p in files)) throw new Error(`404 ${p}`);
        return JSON.parse(JSON.stringify(files[p]));
      },
    }) as any;

  it('resolves an includes chain and surfaces the base formats (the Permit case)', async () => {
    const files = {
      'registry/permit/usdc.json': {
        includes: '../../ercs/permit.json',
        context: { eip712: { deployments: [{ chainId: 1, address: '0xusdc' }], domain: { name: 'USD Coin' } } },
      },
      'ercs/permit.json': {
        display: { formats: { 'Permit(address owner)': { intent: 'Authorize spending of tokens', fields: [] } } },
      },
    };
    const d = await loadDescriptor(makeSource(files), 'registry/permit/usdc.json');
    expect(d.includes).toBeUndefined();
    expect(Object.keys(d.display.formats)).toContain('Permit(address owner)');
    expect(d.context.eip712?.domain).toEqual({ name: 'USD Coin' });
    expect(d.context.eip712?.deployments).toEqual([{ chainId: 1, address: '0xusdc' }]);
  });

  it('falls back gracefully when the included file is missing', async () => {
    const files = { 'x.json': { includes: '../missing.json', display: { formats: {} } } };
    const d = await loadDescriptor(makeSource(files), 'x.json');
    expect(d.includes).toBeUndefined();
  });

  it('returns a plain descriptor unchanged when there is no include', async () => {
    const files = { 'x.json': { display: { formats: { A: { intent: 'a' } } } } };
    const d = await loadDescriptor(makeSource(files), 'x.json');
    expect(d.display.formats).toEqual({ A: { intent: 'a' } });
  });

  it('stops on an include cycle instead of re-fetching up to the hop cap', async () => {
    const files = {
      'a.json': { includes: './b.json', display: { formats: { A: {} } } },
      'b.json': { includes: './a.json', display: { formats: { B: {} } } },
    };
    let fetches = 0;
    const source = {
      getCalldataIndex: async () => ({}),
      getEip712Index: async () => ({}),
      getDescriptor: async (p: string) => {
        fetches++;
        if (!(p in files)) throw new Error(`404 ${p}`);
        return JSON.parse(JSON.stringify(files[p]));
      },
    } as any;

    const d = await loadDescriptor(source, 'a.json');
    expect(d.includes).toBeUndefined(); // terminates
    // a.json (initial) + b.json, then a.json is already visited → stop. Without the
    // guard the hop cap would fetch ~5 times.
    expect(fetches).toBe(2);
  });
});

describe('given the default descriptor source', () => {
  // The reviewed registry commit. Moving the pin is a change to this line as well as to
  // source.ts, so it shows up in review with the registry diff it brings in.
  const PINNED =
    'https://raw.githubusercontent.com/ethereum/clear-signing-erc7730-registry/e17fd36acaa416abc5014a665da17796ffef277e/';

  const stubFetch = (files: Record<string, unknown>) => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(url);
        const path = url.startsWith(PINNED) ? url.slice(PINNED.length) : undefined;
        if (path === undefined || !(path in files)) return new Response('not found', { status: 404 });
        return new Response(JSON.stringify(files[path]), { status: 200 });
      })
    );
    return urls;
  };

  afterEach(() => vi.unstubAllGlobals());

  it('when it reads both indexes, then each comes from the pinned commit', async () => {
    const urls = stubFetch({ 'index.calldata.json': { a: 1 }, 'index.eip712.json': { b: 2 } });
    const source = getDefaultDescriptorSource();

    await expect(source.getCalldataIndex()).resolves.toEqual({ a: 1 });
    await expect(source.getEip712Index()).resolves.toEqual({ b: 2 });
    expect(urls).toEqual([`${PINNED}index.calldata.json`, `${PINNED}index.eip712.json`]);
  });

  it('when it loads a descriptor that includes another, then both files come from the pinned commit', async () => {
    const urls = stubFetch({
      'registry/permit/usdc.json': { includes: '../../ercs/permit.json', display: { formats: {} } },
      'ercs/permit.json': { display: { formats: { 'Permit(address owner)': { intent: 'Permit' } } } },
    });

    const d = await loadDescriptor(getDefaultDescriptorSource(), 'registry/permit/usdc.json');

    expect(Object.keys(d.display.formats)).toEqual(['Permit(address owner)']);
    expect(urls).toEqual([`${PINNED}registry/permit/usdc.json`, `${PINNED}ercs/permit.json`]);
  });

  it('when a file is missing at the pinned commit, then it fails instead of reading another ref', async () => {
    const urls = stubFetch({});

    await expect(getDefaultDescriptorSource().getDescriptor('registry/new.json')).rejects.toThrow(/404/);
    expect(urls).toEqual([`${PINNED}registry/new.json`]);
  });
});
