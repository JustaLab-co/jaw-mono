/**
 * TEMPORARY, to be removed before merge (ENGR-1538): tells a test script how a phone's browser answers a passkey
 * prompt. It runs only on a Vercel preview, and only when the link asks for it with `trace=<session>`. It sends the
 * shape of an answer, never a key, a credential id or an account.
 */
export function startPasskeyTrace() {
  const { hostname, search, hash } = window.location;
  const session = new URLSearchParams(search).get('trace');
  if (!session || !hostname.endsWith('.vercel.app')) return;

  const page = Math.random().toString(36).slice(2, 6);
  const waiting: string[] = [];
  let socket: WebSocket | undefined;
  const connect = () => {
    socket = new WebSocket(`wss://relay.jaw.id?session=${encodeURIComponent(session)}&role=browser`);
    socket.onopen = () => waiting.splice(0).forEach((line) => socket?.send(line));
  };
  const tell = (what: string, detail: Record<string, unknown> = {}) => {
    const line = JSON.stringify({ type: 'trace', page, ms: Math.round(performance.now()), what, ...detail });
    if (socket?.readyState === WebSocket.OPEN) return socket.send(line);
    waiting.push(line);
    if (!socket || socket.readyState > WebSocket.OPEN) connect();
  };
  const stored = (key: string) => {
    try {
      return localStorage.getItem(key);
    } catch (error) {
      return `blocked: ${String(error)}`;
    }
  };

  tell('opened', {
    userAgent: navigator.userAgent,
    touch: navigator.maxTouchPoints,
    hasKey: hash.length > 1,
    api: typeof window.PublicKeyCredential,
    credentials: typeof navigator.credentials,
    note: stored('passkey-prompt'),
    lastPage: stored('passkey-trace'),
  });
  try {
    localStorage.setItem('passkey-trace', page);
  } catch {
    // Reported above as blocked.
  }
  window.PublicKeyCredential?.isUserVerifyingPlatformAuthenticatorAvailable?.().then(
    (available) => tell('platform authenticator', { available }),
    (error) => tell('platform authenticator', { error: String(error) })
  );

  const { credentials } = navigator;
  if (!credentials) return;
  for (const kind of ['get', 'create'] as const) {
    const native = credentials[kind];
    const traced = (options?: CredentialCreationOptions & CredentialRequestOptions) => {
      const answer = native.call(credentials, options);
      tell(`${kind} asked`, { visible: document.visibilityState });
      answer.then(
        (passkey) => {
          // Each part is read on its own: a passkey can come back with members that throw.
          const credential = passkey as PublicKeyCredential | null | undefined;
          const response = credential?.response as AuthenticatorAttestationResponse | undefined;
          const parts: Record<string, () => unknown> = {
            answer: () => (passkey === null ? 'null' : Object.prototype.toString.call(passkey)),
            type: () => credential?.type,
            attachment: () => credential?.authenticatorAttachment,
            idLength: () => credential?.id?.length,
            response: () => Object.prototype.toString.call(response),
            publicKey: () => (response?.getPublicKey ? (response.getPublicKey()?.byteLength ?? 'null') : 'no function'),
            algorithm: () => response?.getPublicKeyAlgorithm?.(),
            attestation: () => response?.attestationObject && attestationShape(response.attestationObject),
            extensions: () => Object.keys(credential?.getClientExtensionResults?.() ?? {}),
          };
          const read = Object.entries(parts).map(([name, part]) => {
            try {
              return [name, part() ?? 'undefined'];
            } catch (error) {
              return [name, `threw ${String(error)}`];
            }
          });
          tell(`${kind} answered`, Object.fromEntries(read));
        },
        (error) => tell(`${kind} failed`, { name: error?.name, message: error?.message })
      );
      setTimeout(() => tell(`note after ${kind}`, { note: stored('passkey-prompt') }), 1_500);
      return answer;
    };
    try {
      credentials[kind] = traced as never;
      tell(`${kind} watched`, { held: navigator.credentials[kind] === traced });
    } catch (error) {
      tell(`${kind} locked`, { error: String(error) });
    }
  }
  for (const event of ['pagehide', 'pageshow', 'blur', 'focus']) window.addEventListener(event, () => tell(event));
  document.addEventListener('visibilitychange', () => tell('visibility', { now: document.visibilityState }));
}

/** What kind of key an attestation holds and which passkey app made it (its AAGUID), without the key or its id. */
function attestationShape(attestation: ArrayBuffer) {
  const bytes = new Uint8Array(attestation);
  const hex = (from: number, to: number) =>
    Array.from(bytes.slice(from, to), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const label = Array.from('authData', (letter) => letter.charCodeAt(0));
  const found = bytes.findIndex((_, i) => label.every((code, j) => bytes[i + j] === code));
  if (found < 0) return { length: bytes.length, authData: 'missing' };
  const head = found + label.length;
  const start = head + (bytes[head] === 0x59 ? 3 : 2);
  const idLength = (bytes[start + 53] << 8) | bytes[start + 54];
  const key = start + 55 + idLength;
  return {
    length: bytes.length,
    flags: hex(start + 32, start + 33),
    aaguid: hex(start + 37, start + 53),
    idLength,
    // The key's type, algorithm and curve; its coordinates start after these ten bytes.
    keyHeader: hex(key, key + 10),
  };
}
