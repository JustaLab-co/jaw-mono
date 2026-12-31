import { describe, it, expect } from 'vitest';
import { apiKeyFromChain, apiKeyFromRequest } from './api-key';

const RPC = 'https://api.justaname.id/proxy/v1/rpc?chainId=8453';

describe('apiKeyFromChain', () => {
  it('prefers the key it was handed', () => {
    expect(apiKeyFromChain('mine', `${RPC}&api-key=from-url`)).toBe('mine');
  });

  it('reads the one the dApp put in the rpc url', () => {
    expect(apiKeyFromChain(undefined, `${RPC}&api-key=from-url`)).toBe('from-url');
  });

  // The case the six copies spelled as '': keyless there is no key anywhere, and
  // everything downstream takes it optional.
  it.each([
    ['no key in the url', RPC],
    ['an empty key in the url', `${RPC}&api-key=`],
    ['no url at all', undefined],
    ['a url that does not parse', 'not a url'],
  ])('answers undefined with %s', (_label, rpcUrl) => {
    expect(apiKeyFromChain(undefined, rpcUrl)).toBeUndefined();
  });

  it('treats an empty key handed in as no key', () => {
    expect(apiKeyFromChain('', RPC)).toBeUndefined();
  });
});

describe('apiKeyFromRequest', () => {
  const KEYS = ['a+b', 'a#b', 'k&chainId=1', 'k%26chainId%3D1', 'a%2Bb', 'jaw_Key-123'];

  it.each(KEYS)('keeps the key %s an app sent as plain text', (key) => {
    expect(apiKeyFromRequest(key, `${RPC}&api-key=${key}`)).toBe(key);
  });

  it.each(KEYS)('keeps the key %s an app sent encoded', (key) => {
    expect(apiKeyFromRequest(key, `${RPC}&api-key=${encodeURIComponent(key)}`)).toBe(key);
  });

  it.each([
    ['names another key', 'mine'],
    ['is the only one with a key', undefined],
  ])('takes the key of the url when it %s', (_label, configKey) => {
    expect(apiKeyFromRequest(configKey, `${RPC}&api-key=from-url`)).toBe('from-url');
  });

  it.each([
    ['as plain text', 'a+b'],
    ['encoded', 'a%2Bb'],
  ])('keeps the key sent %s in a url that does not parse', (_label, sent) => {
    expect(apiKeyFromRequest('a+b', `/rpc?api-key=${sent}`)).toBe('a+b');
  });

  it('answers undefined when both keys are empty', () => {
    expect(apiKeyFromRequest('', `${RPC}&api-key=`)).toBeUndefined();
  });

  it('answers undefined when the url carries no key', () => {
    expect(apiKeyFromRequest('mine', RPC)).toBeUndefined();
    expect(apiKeyFromRequest('mine', undefined)).toBeUndefined();
  });
});
