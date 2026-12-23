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
          const response = (passkey as PublicKeyCredential | null)?.response as
            | AuthenticatorAttestationResponse
            | undefined;
          let publicKey: unknown;
          try {
            publicKey = response?.getPublicKey ? (response.getPublicKey()?.byteLength ?? null) : 'no function';
          } catch (error) {
            publicKey = String(error);
          }
          tell(`${kind} answered`, {
            answer: passkey === null ? 'null' : typeof passkey,
            type: passkey?.type,
            publicKey,
            algorithm: response?.getPublicKeyAlgorithm?.(),
            attestation: response?.attestationObject?.byteLength,
          });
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
