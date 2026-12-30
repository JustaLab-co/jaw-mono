'use client';

import { useSearchParams } from 'next/navigation';
import { useEffect, useState, Suspense, useRef, useCallback } from 'react';
import { JAW, Mode, getSupportedChains } from '@jaw.id/core';
import { ReactUIHandler } from '@jaw.id/ui';
import { heldAccount, releaseHeldSession, sameAccount } from '../../lib/bridge-session';
import { ANSWERS_KEPT, MAX_FRAME_BYTES, parseInit, parseRequest } from '../../lib/bridge-frames';
import { keyProof, readLink, type BridgeLink } from '../../lib/bridge-proof';
import type { OpenedLink } from '../../lib/short-link';
import { resolveBridgeApiKey } from '../../lib/cli-api-key';
import { txUrl } from '../../lib/explorer';
import { keysOnramp } from '../../lib/onramp';
import { sendFromAnswer, sendFromStatus, type Send } from '../../lib/send-status';
import { DEFAULT_BRIDGE_APP_NAME, resolveBridgeAppName } from '../../lib/bridge-app-name';
import { generateKeyPair, deriveSharedSecret, exportKeyToHexString, importKeyFromHexString } from '@jaw.id/core';
import {
  REPLACED_BY_ANOTHER_TAB,
  SERVER_WAIT_MS,
  ask,
  canonical,
  deserializeAndDecrypt,
  encryptAndSerialize,
  idReused,
  reportBridgeClient,
  type RpcResponse,
} from '../../lib/bridge-channel';
import { reportAccountCreated } from '../../lib/account-created';

/**
 * CLI Bridge Page, relay mode
 *
 * Connects to the cloud relay (wss://relay.jaw.id) instead of a local daemon.
 * All messages are E2E encrypted via ECDH + AES-256-GCM.
 *
 * Flow:
 * 1. CLI generates ECDH keypair, opens this page with session + relay in query, CLI public key in fragment
 * 2. Page generates its own ECDH keypair
 * 3. Page connects to relay, sends key_exchange with its public key
 * 4. Both sides derive shared secret
 * 5. CLI sends encrypted init (apiKey, chainId, etc.)
 * 6. Page initializes JAW SDK, sends encrypted ready
 * 7. CLI sends encrypted RPC requests, page executes and sends encrypted responses
 * 8. A request repeated under the same id gets the answer already given
 */

type BridgeState = 'connecting' | 'connected' | 'ended' | 'lost' | 'error';

type BridgeProps = {
  opened?: OpenedLink;
  /** The opener's country, read by the server page. It only rides in the ready frame, for the client's analytics. */
  country?: string;
};

function CLIBridgeContent({ opened, country }: BridgeProps) {
  const searchParams = useSearchParams();
  const [state, setState] = useState<BridgeState>('connecting');
  const [error, setError] = useState('');
  const [lastMethod, setLastMethod] = useState<string | null>(null);
  const [appName, setAppName] = useState(DEFAULT_BRIDGE_APP_NAME);
  // iOS ignores window.close() on a tab another app opened, and shows its own way back.
  const [onIOS, setOnIOS] = useState(false);
  // iPadOS Safari reports a desktop Mac user agent, told apart only by its touch points.
  useEffect(() => {
    const ua = navigator.userAgent;
    setOnIOS(/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1));
  }, []);
  const sdkRef = useRef<ReturnType<typeof JAW.create> | null>(null);
  /** What `sdkRef` was built from, so a second init can tell whether it still fits. */
  const sdkSignatureRef = useRef<string | null>(null);
  /**
   * The name and logo the first init gave. A dialog may be open under them, so a later init can
   * neither rename the page nor swap or add a logo.
   */
  const appIdentityRef = useRef<{ name: string; logoUrl?: string } | null>(null);
  const dialogsRef = useRef(new Set<ReactUIHandler>());
  const accountRef = useRef<string | undefined>(undefined);
  const wsRef = useRef<WebSocket | null>(null);
  const sharedSecretRef = useRef<CryptoKey | null>(null);
  /**
   * Every answer given in this relay session, by request id. An id is final,
   * refusals and errors included: a client that wants to try again sends a new id.
   */
  const answersRef = useRef(new Map<string, { request: string; reply: Promise<RpcResponse> }>());
  /**
   * The latest send this session answered. `shutdown` reads the ref in the same tick, so the tab
   * stays open for it; the state is the same value for rendering.
   */
  const sendRef = useRef<Send | null>(null);
  const [send, setSend] = useState<Send | null>(null);
  /** Whether the last answer was a refusal or an error, so the end screen does not read as approved. */
  const [refused, setRefused] = useState(false);
  /** The session ended while the owner was buying, so this tab closes only when they close it. */
  const [keptForPurchase, setKeptForPurchase] = useState(false);
  /** The same, read by a dialog that outlives the render it was made in. */
  const keptForPurchaseRef = useRef(false);
  const trackSend = useCallback((next: Send | null) => {
    sendRef.current = next;
    setSend(next);
  }, []);

  // A tab another tab replaced connects to nothing, even if its address still names a session.
  const replaced = searchParams.get('replaced') === '1';
  const sessionId = replaced ? null : (opened?.session ?? searchParams.get('session'));
  const relayUrl = replaced ? null : (opened?.relay ?? searchParams.get('relay'));

  // The fragment is read once and stripped, so the first read lives in a ref to survive Strict Mode's second effect run.
  const linkRef = useRef<BridgeLink | null>(null);
  const [cliPublicKeyHex, setCliPublicKeyHex] = useState<string | null>(null);

  useEffect(() => {
    const link = (linkRef.current ??= readLink(opened?.fragment ?? window.location.hash.slice(1)));
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    if (link.kind === 'ok') {
      setCliPublicKeyHex(link.pk);
    } else if (link.kind === 'gone' && sessionId && howEnded(sessionId)) {
      // Mobile Safari reloads a tab it put to sleep, after the key was stripped.
      setState('ended');
      setKeptForPurchase(howEnded(sessionId) === 'buying');
    } else {
      setState('error');
      setError(link.kind === 'damaged' ? LINK_DAMAGED : LINK_LOST);
    }
  }, [sessionId, opened?.fragment]);

  // A client that lost its connection asks again under the same id, so it
  // gets the answer already given instead of a second dialog.
  const handleRpcRequest = useCallback(
    async (id: string, method: string, rawParams: unknown) => {
      const sdk = sdkRef.current;
      const secret = sharedSecretRef.current;
      const ws = wsRef.current;
      if (!sdk || !secret || !ws) return;

      const params = Array.isArray(rawParams) ? rawParams : rawParams !== undefined ? [rawParams] : [];
      const request = canonical({ method, params });
      let given = answersRef.current.get(id);
      if (!given) {
        const reply = ask(sdk, id, method, params, accountRef.current).then((answer) => {
          const started = method === 'wallet_sendCalls' && answer.success ? sendFromAnswer(answer.data) : undefined;
          if (started) trackSend(started);
          return answer;
        });
        given = { request, reply };
        answersRef.current.set(id, given);
        if (answersRef.current.size > ANSWERS_KEPT) answersRef.current.delete(answersRef.current.keys().next().value!);
        setLastMethod(method);
      }
      const reply = given.request === request ? await given.reply : idReused(id);
      setRefused(!reply.success);
      ws.send(JSON.stringify(await encryptAndSerialize(secret, reply)));
    },
    [trackSend]
  );

  // The wallet keeps the receipt waiter alive only while it is asked, so the page asks until the send ends.
  const pendingSendId = send?.phase === 'submitted' ? send.id : null;
  const done = state === 'ended' && !keptForPurchase && !refused && (!send || send.phase === 'confirmed');

  // Only a request that ended well survives a reload as done. One that ended during a
  // purchase survives as ended, and the owner is told about the payment.
  // Anything else comes back as a lost link, since the outcome is not kept.
  useEffect(() => {
    if (sessionId && (done || keptForPurchase)) markEnded(sessionId, done ? 'done' : 'buying');
  }, [done, keptForPurchase, sessionId]);

  // A send that landed closes the tab once the client is done, after the owner has seen it confirm.
  // A failed or still pending send stays on screen.
  const landed = state === 'ended' && !keptForPurchase && send?.phase === 'confirmed';
  useEffect(() => {
    if (!landed) return;
    // Direct close is intentional: /cli-bridge is never embedded
    // (its route keeps frame-ancestors 'none' / X-Frame-Options DENY).
    // eslint-disable-next-line no-restricted-properties
    const timer = setTimeout(() => window.close(), CONFIRMED_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [landed]);
  useEffect(() => {
    if (!pendingSendId) return;
    const stopAt = Date.now() + SEND_POLL_LIMIT_MS;
    const timer = setInterval(async () => {
      const current = sendRef.current;
      if (current?.id !== pendingSendId) return;
      if (Date.now() > stopAt) return trackSend({ ...current, phase: 'stalled' });
      try {
        const status = await sdkRef.current?.provider.request({
          method: 'wallet_getCallsStatus',
          params: [pendingSendId],
        });
        if (sendRef.current === current) trackSend(sendFromStatus(current, status));
      } catch (err) {
        console.error('[cli-bridge] Failed to read the send status:', err);
      }
    }, SEND_POLL_MS);
    return () => clearInterval(timer);
  }, [pendingSendId, trackSend]);

  useEffect(() => {
    if (!sessionId || !relayUrl || !cliPublicKeyHex) return;

    let ws: WebSocket | null = null;
    let beforeUnloadHandler: (() => void) | null = null;
    let cancelled = false;
    let unanswered: ReturnType<typeof setTimeout> | undefined;
    answersRef.current = new Map();
    trackSend(null);
    setRefused(false);
    setKeptForPurchase(false);
    keptForPurchaseRef.current = false;
    let clientPosted = false;
    let initArrived = false;
    let serverEnded = false;

    /** Closes the dialogs. True when one stays: the owner is buying, and only that screen says how it went. */
    const endRequest = (next: 'ended' | 'lost' | 'replaced') => {
      const buying = [...dialogsRef.current].map((dialogs) => dialogs.dismiss()).some(Boolean);
      setKeptForPurchase(buying);
      keptForPurchaseRef.current = buying;
      // Whatever ended it, the link has nothing more to offer: opening it again would sell the same thing twice.
      setState((s) => (buying ? 'ended' : s === 'error' || next === 'replaced' ? s : next));
      return buying;
    };

    (async () => {
      try {
        // Generate browser ECDH keypair
        const browserKeyPair = await generateKeyPair();
        const browserPublicKeyHex = await exportKeyToHexString('public', browserKeyPair.publicKey);

        // Derive shared secret using CLI's public key
        const cliPublicKey = await importKeyFromHexString('public', cliPublicKeyHex);
        const sharedSecret = await deriveSharedSecret(browserKeyPair.privateKey, cliPublicKey);

        if (cancelled) return;

        sharedSecretRef.current = sharedSecret;

        const linkSecret = linkRef.current?.kind === 'ok' ? linkRef.current.secret : undefined;
        const proof = linkSecret && (await keyProof(linkSecret, sessionId, cliPublicKeyHex, browserPublicKeyHex));
        if (cancelled) return;

        // Connect to relay
        const wsUrl = `${relayUrl}?session=${encodeURIComponent(sessionId)}&role=browser`;
        ws = new WebSocket(wsUrl);
        wsRef.current = ws;

        ws.onopen = () => {
          if (cancelled) return;
          // Send key_exchange, unencrypted: it carries only our public key
          ws!.send(
            JSON.stringify({
              type: 'key_exchange',
              publicKey: browserPublicKeyHex,
              ...(proof && { proof }),
            })
          );
          // The relay keeps no queue: when the server that made this link is
          // gone, the key exchange reaches nobody and nothing ever comes back.
          unanswered = setTimeout(() => {
            setState('error');
            setError(LINK_GONE);
          }, SERVER_WAIT_MS);
        };

        ws.onmessage = async (event) => {
          if (cancelled) return;
          if (typeof event.data === 'string' && event.data.length > MAX_FRAME_BYTES) {
            console.error('[cli-bridge] Dropped an oversized frame');
            return;
          }
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(event.data as string) as Record<string, unknown>;
          } catch {
            return;
          }

          const secret = sharedSecretRef.current;
          if (msg.type === 'encrypted' && secret) {
            const reply = async (frame: Record<string, unknown>) =>
              ws?.send(JSON.stringify(await encryptAndSerialize(secret, frame)));
            try {
              const inner = await deserializeAndDecrypt(secret, msg as { iv: string; ciphertext: string });

              switch (inner.type) {
                case 'init': {
                  initArrived = true;
                  clearTimeout(unanswered);
                  const parsed = parseInit(
                    inner,
                    getSupportedChains(true).map((c) => c.id)
                  );
                  if ('refused' in parsed) {
                    setState('error');
                    setError(parsed.refused);
                    await reply({ type: 'error', reason: parsed.refused });
                    return;
                  }
                  setState('connected');
                  const { chainId, ens, paymaster, client, account } = parsed;
                  accountRef.current = account;
                  const { name, logoUrl: appLogoUrl } = (appIdentityRef.current ??= {
                    name: resolveBridgeAppName(parsed.appName),
                    logoUrl: parsed.appLogoUrl,
                  });
                  setAppName(name);

                  // A CLI that brought its own key keeps it, so anyone who wants
                  // their own attribution or their own limits sets one and
                  // nothing about their setup changes. Only the empty case is
                  // filled in, and it is filled in from the CLI's own workspace
                  // rather than this app's, which bills something else.
                  const sentApiKey = parsed.apiKey ?? '';
                  const apiKey = await resolveBridgeApiKey(sentApiKey);
                  if (!apiKey) {
                    const reason = `No API key: ${name} sent none and this deployment has none configured for it.`;
                    setState('error');
                    setError(reason);
                    // Said across the channel as well, because this page is not
                    // where the person is looking. Without it the CLI learns
                    // nothing for fifteen seconds and then reports a slow SDK,
                    // which names neither the missing key nor this deployment.
                    const failure = await encryptAndSerialize(sharedSecretRef.current!, {
                      type: 'error',
                      reason,
                    });
                    ws!.send(JSON.stringify(failure));
                    return;
                  }

                  // Rebuilt when the init it was built from changed, not only
                  // when there is none. A CLI re-sends init on reconnect, and
                  // the page it reconnects to is the one still open: keeping the
                  // first SDK meant the browser kept signing under the key, the
                  // chain and the paymaster of the previous run while the CLI
                  // recorded the new ones, and neither side could see the gap.
                  const signature = JSON.stringify({ chainId, ens, paymaster, apiKey, name, appLogoUrl, account });
                  if (!sdkRef.current || sdkSignatureRef.current !== signature) {
                    sdkSignatureRef.current = signature;
                    const held = account && heldAccount();
                    if (held && !sameAccount(held, account)) releaseHeldSession();
                    const dialogs = new ReactUIHandler({
                      originLabel: 'via JAW bridge',
                      // The owner may close the tab on reading the tick, and the socket with it.
                      answerBeforeTick: true,
                      ...(account ? { expectedAccount: account } : {}),
                      onAccountCreated: () => reportAccountCreated({ via: 'bridge', client, appName: name }),
                      // The client names itself, so this decides only whether a button shows. What an
                      // order may do is limited where it is made.
                      ...(client?.startsWith('jaw-mcp/')
                        ? {
                            onramp: keysOnramp({ apiKey }),
                            // Noted at the start: a phone that discards this tab while the owner pays
                            // runs no handler here. Once the session ended, the note stays.
                            onPurchaseChange: (running: boolean) => {
                              if (running) markEnded(sessionId, 'buying');
                              else if (!keptForPurchaseRef.current) forgetEnded(sessionId);
                            },
                          }
                        : {}),
                    });
                    dialogsRef.current.add(dialogs);
                    sdkRef.current = JAW.create({
                      appName: name,
                      ...(appLogoUrl ? { appLogoUrl } : {}),
                      defaultChainId: chainId,
                      preference: {
                        mode: Mode.AppSpecific,
                        uiHandler: dialogs,
                        showTestnets: true,
                      },
                      apiKey,
                      ...(ens ? { ens } : {}),
                      ...(paymaster ? { paymasters: { [chainId]: paymaster } } : {}),
                    });
                  }

                  // Send encrypted ready, carrying the key back only when we
                  // are the ones who supplied it. Echoing a key the CLI already
                  // has would hand it something to store that it did not need,
                  // and this way it only ever persists what it lacked.
                  const readyEnvelope = await encryptAndSerialize(sharedSecretRef.current!, {
                    type: 'ready',
                    chainId,
                    replays: true,
                    ...(sentApiKey ? {} : { apiKey }),
                    ...(country ? { country } : {}),
                  });
                  ws!.send(JSON.stringify(readyEnvelope));
                  if (client && !clientPosted) {
                    clientPosted = true;
                    reportBridgeClient(client);
                  }
                  break;
                }

                case 'rpc_request': {
                  const request = parseRequest(inner);
                  if (request === 'no-id') {
                    console.error('[cli-bridge] Dropped a request with no string id');
                    break;
                  }
                  if ('refused' in request) {
                    await reply({
                      type: 'rpc_response',
                      id: request.id,
                      success: false,
                      error: { code: request.code, message: request.refused },
                    });
                    break;
                  }
                  handleRpcRequest(request.id, request.method, request.params).catch((err) =>
                    console.error('[cli-bridge] Failed to answer request:', err)
                  );
                  break;
                }

                case 'shutdown': {
                  serverEnded = true;
                  const buying = endRequest('ended');
                  // A send keeps the tab open so the owner can watch it land, and
                  // closes it once it confirms. A purchase keeps it until the owner
                  // closes it. The socket still closes, so the
                  // relay does not keep the idle session around until it expires.
                  if (sendRef.current || buying) {
                    cancelled = true;
                    ws?.close(1000, 'Request ended');
                    break;
                  }
                  // The answer left as its success tick started, so the tick may still be showing.
                  await Promise.all([...dialogsRef.current].map((dialogs) => dialogs.tickEnded()));
                  if (cancelled) break;
                  // Direct close is intentional: /cli-bridge is never embedded
                  // (its route keeps frame-ancestors 'none' / X-Frame-Options DENY).
                  // eslint-disable-next-line no-restricted-properties
                  window.close();
                  break;
                }

                default:
                  await reply({ type: 'error', reason: `Unsupported message: ${String(inner.type)}` });
              }
            } catch (err) {
              console.error('[cli-bridge] Failed to decrypt/process message:', err);
            }
          }

          if (msg.type === 'ping') {
            ws!.send(JSON.stringify({ type: 'pong' }));
          }

          // A tab the browser would not close after a shutdown hears this once the
          // relay drops the idle session. The request still ended.
          if (msg.type === 'error' && msg.code === 'session_expired' && !serverEnded) {
            setState('error');
            setError('Session expired. Start a new session to reconnect.');
          }
        };

        ws.onclose = (event) => {
          clearTimeout(unanswered);
          if (cancelled) return;
          if (event.code === REPLACED_BY_ANOTHER_TAB) {
            // The order is known only here, so a tab with a purchase running stays. Its other dialogs close.
            if (endRequest('replaced')) return;
            // The other tab is asked the same requests, so a dialog left open
            // here could approve one twice. Direct close is intentional:
            // /cli-bridge is never embedded (its route keeps
            // frame-ancestors 'none' / X-Frame-Options DENY).
            // eslint-disable-next-line no-restricted-properties
            window.close();
            // A browser may refuse to close a tab it did not open, so leave
            // the page too: the SDK and its dialog go with it.
            window.location.replace(REPLACED_URL);
            return;
          }
          // The relay does not close this socket when the server leaves, so a
          // close without a shutdown leaves the server waiting on the request.
          endRequest(serverEnded ? 'ended' : 'lost');
        };

        ws.onerror = () => {
          clearTimeout(unanswered);
          // After init an error only comes ahead of an abnormal close, which onclose
          // reports as ended or lost. iOS drops the socket of a tab in the background.
          if (cancelled || initArrived) return;
          setState('error');
          setError('Relay connection failed');
        };

        beforeUnloadHandler = () => {
          if (ws?.readyState === WebSocket.OPEN) {
            ws.close(1000, 'Browser tab closed');
          }
        };
        window.addEventListener('beforeunload', beforeUnloadHandler);
      } catch (err) {
        console.error('[cli-bridge] Setup failed:', err);
        if (!cancelled) {
          setState('error');
          setError(err instanceof Error ? err.message : 'Failed to initialize encryption');
        }
      }
    })();

    return () => {
      cancelled = true;
      clearTimeout(unanswered);
      appIdentityRef.current = null;
      setAppName(DEFAULT_BRIDGE_APP_NAME);
      if (beforeUnloadHandler) {
        window.removeEventListener('beforeunload', beforeUnloadHandler);
      }
      if (ws) {
        ws.close();
      }
    };
  }, [sessionId, relayUrl, cliPublicKeyHex, handleRpcRequest, trackSend, country]);

  if (replaced) {
    return (
      <div className="flex min-h-screen items-center justify-center font-sans">
        <div className="max-w-md p-12 text-center">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/jaw-logo.png" alt="JAW" className="mx-auto mb-4 block h-12 w-12 opacity-80" />
          <h1 className="text-foreground mb-4 text-xl font-semibold">Continued in another tab</h1>
          <p className="text-muted-foreground mt-2 text-sm leading-relaxed">
            This link is open in another tab. You can close this one.
          </p>
        </div>
      </div>
    );
  }

  // Validation
  if (!sessionId || !relayUrl) {
    return (
      <div className="flex min-h-screen items-center justify-center font-sans">
        <div className="max-w-md p-12 text-center">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/jaw-logo.png" alt="JAW" className="mx-auto mb-4 block h-12 w-12 opacity-80" />
          <h1 className="text-foreground mb-4 text-xl font-semibold">{DEFAULT_BRIDGE_APP_NAME}</h1>
          <p className="text-destructive text-base font-semibold">Error</p>
          <p className="text-muted-foreground mt-2 text-sm leading-relaxed">
            Missing required parameters: session, relay
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen items-center justify-center font-sans">
      <div className="max-w-md p-12 text-center">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/jaw-logo.png" alt="JAW" className="mx-auto mb-4 block h-12 w-12 opacity-80" />
        <h1 className="text-foreground mb-4 text-xl font-semibold">{appName}</h1>

        {send && <SendPanel send={send} />}

        {state === 'connecting' && <p className="text-muted-foreground mb-4 text-sm leading-relaxed">Connecting...</p>}

        {state === 'connected' && (
          <>
            <p className="text-success text-base font-semibold">Connected</p>
            <p className="text-muted-foreground mt-2 text-sm leading-relaxed">
              This tab is the signing backend for {appName}.
              <br />
              Keep it open while it is in use.
            </p>
            {lastMethod && (
              <p className="text-muted-foreground bg-muted mt-4 rounded p-2 font-mono text-xs">
                Last request: {lastMethod}
              </p>
            )}
          </>
        )}

        {state === 'ended' && !pendingSendId && (
          <>
            {done && <p className="text-success text-base font-semibold">Done ✓</p>}
            <p className="text-muted-foreground mt-2 text-sm leading-relaxed">
              This request has ended. You can close this tab.
            </p>
            {keptForPurchase && (
              <p className="text-muted-foreground mt-2 text-sm leading-relaxed">
                If you paid for crypto, it is sent to your wallet once the payment goes through.
              </p>
            )}
            {onIOS && (
              <p className="text-muted-foreground mt-2 text-sm leading-relaxed">
                Tap ◀ at the top left to go back to the app you came from.
              </p>
            )}
          </>
        )}

        {state === 'lost' && (
          <p className="text-muted-foreground mt-2 text-sm leading-relaxed">
            This tab lost its connection. Open the link from the chat again.
          </p>
        )}

        {state === 'error' && (
          <>
            <p className="text-destructive text-base font-semibold">Error</p>
            <p className="text-muted-foreground mt-2 text-sm leading-relaxed">{error}</p>
          </>
        )}

        {pendingSendId && state !== 'connected' && (
          <p className="text-muted-foreground mt-2 text-sm leading-relaxed">Keep this tab open until it confirms.</p>
        )}
      </div>
    </div>
  );
}

const SEND_POLL_MS = 2_000;
const SEND_POLL_LIMIT_MS = 10 * 60_000;
const CONFIRMED_SHOWN_MS = 2_000;

function SendPanel({ send }: { send: Send }) {
  const { phase, id } = send;
  const txHash = 'txHash' in send ? send.txHash : undefined;
  const link = txHash && txUrl(send.chainId, txHash);
  const title = {
    submitted: 'Submitted',
    stalled: 'Still pending',
    confirmed: 'Confirmed',
    failed: 'Failed',
  }[phase];
  return (
    <div className="mb-4" role="status">
      <p
        className={`${phase === 'failed' ? 'text-destructive' : phase === 'confirmed' ? 'text-success' : 'text-foreground'} text-base font-semibold`}
      >
        {title}
      </p>
      {phase === 'failed' && (
        <p className="text-muted-foreground mt-2 text-sm leading-relaxed">
          {txHash ? 'It reverted on chain.' : 'It never landed on chain.'}
        </p>
      )}
      {txHash && (
        <p className="text-muted-foreground bg-muted mt-2 break-all rounded p-2 font-mono text-xs">{txHash}</p>
      )}
      {link && (
        <a className="text-foreground mt-2 block text-sm underline" href={link} target="_blank" rel="noreferrer">
          View on explorer
        </a>
      )}
      {!txHash && <p className="text-muted-foreground mt-2 break-all font-mono text-xs">Operation {id}</p>}
    </div>
  );
}

// Where a replaced tab goes: no session, relay or key, so it connects to nothing.
const REPLACED_URL = '/cli-bridge?replaced=1';

const LINK_GONE = 'This link is no longer active. Ask the agent for a new one.';
const LINK_LOST =
  'This tab lost its link. Open the link from the chat again. If it no longer opens, ask the agent for a new one.';
const LINK_DAMAGED = 'This link is damaged. Ask the agent for a new one.';

// Holds only the session id and how it ended, or that a purchase is running, never the key or the link secret.
const ENDED_KEY = 'cli-bridge-ended:';

function markEnded(sessionId: string, how: 'done' | 'buying') {
  try {
    sessionStorage.setItem(ENDED_KEY + sessionId, how);
  } catch {
    // Storage can be blocked; a reload then says the link was lost.
  }
}

function forgetEnded(sessionId: string) {
  try {
    sessionStorage.removeItem(ENDED_KEY + sessionId);
  } catch {
    // Nothing was stored either.
  }
}

function howEnded(sessionId: string) {
  try {
    return sessionStorage.getItem(ENDED_KEY + sessionId);
  } catch {
    return null;
  }
}

/** The bridge for a long link, read from the address, or for a short link `/a/[id]` already opened. */
export default function CLIBridge({ opened, country }: BridgeProps) {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center font-sans">
          <div className="max-w-md p-12 text-center">
            <p className="text-muted-foreground mb-4 text-sm leading-relaxed">Loading...</p>
          </div>
        </div>
      }
    >
      <CLIBridgeContent opened={opened} country={country} />
    </Suspense>
  );
}
