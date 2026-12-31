/**
 * The api key a request carries: the one handed in, or the one keys can read off
 * the rpc url the dApp sent, and undefined when it carries none.
 *
 * Undefined rather than '', which is what six copies of this block spelled it as.
 * A keyless session has no key anywhere, and everything downstream takes it
 * optional, so an empty string is a key that is present and empty in the only
 * place it still reads as one.
 */
export function apiKeyFromChain(apiKey: string | undefined, rpcUrl: string | undefined): string | undefined {
  if (apiKey) return apiKey;
  if (!rpcUrl) return undefined;
  try {
    // `||`, not `??`: `api-key=` with nothing after it is a url that carries no
    // key, and the proxy reads it as a malformed one rather than as absent.
    return new URL(rpcUrl).searchParams.get('api-key') || undefined;
  } catch {
    // A url keys could not parse says nothing about a key.
    return undefined;
  }
}

/**
 * The api key of a request, read off its rpc url. The SDK also sends the key as it is in its config
 * message, and older versions put it in the url without encoding it, so when the url carries that
 * same key, written either way, the config one is the exact text.
 */
export function apiKeyFromRequest(configKey: string | undefined, rpcUrl: string | undefined): string | undefined {
  const sent = rpcUrl?.split('api-key=')[1];
  if (configKey && (sent === configKey || sent === encodeURIComponent(configKey))) return configKey;
  return apiKeyFromChain(undefined, rpcUrl);
}
