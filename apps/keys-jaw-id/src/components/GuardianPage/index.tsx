'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  GuardianApproved,
  GuardianBlockNotice,
  GuardianChecks,
  GuardianHeldNotice,
  GuardianRequestCode,
  GuardianRequestFacts,
  OpenRequestsNotice,
  ProcessingScreen,
  RecoveryErrorNotice,
  RecoveryNotice,
  SectionHeading,
  ceremonyNetworkIds,
  checkRecoveryApproval,
  guardianApprovalBlock,
  guardianApprovalRefusal,
  isNotFound,
  isPasskeyCancel,
  recoveryApprovalFrom,
  recoveryFailure,
  recoveryApprovalUnknownCopy,
  recoveryNotThereCopy,
  usePendingRecoveries,
  useRecoveryName,
  useRecoveryRequest,
  useReverseIdentity,
  type GuardianApprovalBlock,
  type RecoveryFailure,
} from '@jaw.id/ui';
import {
  Account,
  JAW_RPC_URL,
  approveRecovery,
  standardErrorCodes,
  type Ceremony,
  type CeremonyApproval,
} from '@jaw.id/core';
import {
  createWalletClient,
  custom,
  getAddress,
  hashTypedData,
  isHex,
  size,
  type Address,
  type EIP1193Provider,
  type Hex,
} from 'viem';
import { getChainNameFromId } from '../../lib/chain-handlers';

/**
 * Who approves: a keys passkey signed in on this page, or a browser wallet. A passkey's key is
 * known before its approve prompt, so a key that is no guardian of the request is refused first.
 */
type Guardian =
  | { kind: 'passkey'; address: Address; publicKey?: Hex; account: Account }
  | { kind: 'wallet'; address: Address };

/** What the page is waiting on: the passkey sign-in, the wallet's account, or the approval itself. */
type Busy = 'signing-in' | 'connecting' | 'approving';

/**
 * A step that did not go through for a reason that is not a refusal: what the page says about it.
 * `failure` is an approval the recovery service did not take, in `recoveryErrorCopy`'s words, with
 * sending it again and looking whether it went through.
 */
type Notice =
  | { kind: 'no-passkey' }
  | { kind: 'no-wallet' }
  | { kind: 'failed'; text: string }
  | { kind: 'failure'; failure: RecoveryFailure; retry: () => void; check: () => void };

export interface GuardianPageProps {
  /** The request id from the link, as typed: checked here before anything is read. */
  requestId: string;
  /** The key the page approves under (`NEXT_PUBLIC_RECOVERY_API_KEY`): no dApp hands it one. */
  apiKey: string | undefined;
}

/**
 * The page a recovery request's guardians open from the shared link (artboard 7): a full page on
 * keys, never framed. A friend with a JAW account approves with their passkey right here; a wallet
 * guardian connects a browser wallet. The app's dialog (GuardianApproveDialog) and this page share
 * the approval pieces, so both say the same thing.
 *
 * The request shown is the one the link's id names: it is checked against the id before anything
 * renders, and a request that fails the check offers no approval. What is signed is the request
 * this page shows: both ways to approve hand core the object on screen, which core checks against
 * the id, its expiry and the signer before any prompt.
 */
export function GuardianPage({ requestId, apiKey }: GuardianPageProps) {
  const validId = isHex(requestId) && size(requestId) === 32;

  return (
    <div data-jaw-ui className="bg-background text-foreground flex min-h-screen flex-col">
      <header className="border-border bg-background flex h-[60px] flex-none items-center justify-between gap-3 border-b px-4 sm:px-8">
        <span className="flex min-w-0 items-center gap-2.5">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/jaw-logo.png" alt="" className="h-7 w-7 flex-none rounded-lg" />
          <span className="text-[15px] font-bold tracking-tight">JAW</span>
          <span className="text-muted-foreground truncate font-mono text-[11px]">keys.jaw.id</span>
        </span>
        <span className="text-muted-foreground text-label flex-none font-mono uppercase">Guardian approval</span>
      </header>

      <main className="flex flex-1 items-start justify-center px-4 py-10 sm:px-8">
        <div className="border-border bg-background rounded-card flex w-full max-w-[400px] flex-col border shadow-lg">
          {!apiKey ? (
            <PageNotice tone="info" title="Recovery approval is unavailable">
              This page can’t approve requests right now. Try again later.
            </PageNotice>
          ) : !validId ? (
            <PageNotice tone="destructive" title="This link isn’t valid">
              Ask for the link again.
            </PageNotice>
          ) : (
            <GuardianApproval requestId={requestId} apiKey={apiKey} />
          )}
        </div>
      </main>
    </div>
  );
}

function PageNotice({ tone, title, children }: { tone: 'info' | 'destructive'; title: string; children: ReactNode }) {
  return (
    <div className="p-6">
      <RecoveryNotice tone={tone} title={title}>
        {children}
      </RecoveryNotice>
    </div>
  );
}

/** Networks named inside a sentence: "Base", "Base and Ethereum", "Base, Ethereum and OP Mainnet". */
function networkNames(chainIds: number[]): string {
  const names = chainIds.map(getChainNameFromId);
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** Whether a wallet's answer is the person declining (EIP-1193 4001), which leaves the page as it was. */
function walletDeclined(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === standardErrorCodes.provider.userRejectedRequest;
}

/**
 * Copies this page's link, so it can be opened in a wallet's browser or on another device. A copy
 * the browser refuses says so, so the link is taken from the address bar instead.
 */
function CopyLinkButton({ className }: { className: string }) {
  const [copied, setCopied] = useState<'copied' | 'failed' | null>(null);
  return (
    <button
      type="button"
      onClick={() => {
        if (typeof navigator === 'undefined' || !navigator.clipboard) return setCopied('failed');
        navigator.clipboard.writeText(window.location.href).then(
          () => setCopied('copied'),
          () => setCopied('failed')
        );
      }}
      className={className}
    >
      {copied === 'copied'
        ? 'Link copied'
        : copied === 'failed'
          ? 'Couldn’t copy. Copy it from the address bar.'
          : 'Copy link'}
    </button>
  );
}

/** What the page says when signing in with a passkey fails for a reason that is not a refusal. */
const SIGN_IN_FAILED_TEXT = 'Couldn’t sign in with this passkey. Check your connection and try again.';

function GuardianApproval({ requestId, apiKey }: { requestId: Hex; apiKey: string }) {
  const mainnetRpcUrl = `${JAW_RPC_URL}?chainId=1&api-key=${apiKey}`;
  // Checked against the id before it is returned: a request that is not the one the link names
  // comes back as a problem, never as a request.
  const request = useRecoveryRequest(requestId, apiKey);
  const { ceremony, failed } = request;
  const pending = usePendingRecoveries(ceremony?.account, apiKey);
  const { name: owner } = useRecoveryName(ceremony?.account, mainnetRpcUrl);

  const [contacted, setContacted] = useState(false);
  const [calm, setCalm] = useState(false);
  const [guardian, setGuardian] = useState<Guardian | null>(null);
  const guardianIdentity = useReverseIdentity(guardian?.address, 1, mainnetRpcUrl);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [approval, setApproval] = useState<CeremonyApproval | null>(null);
  // The request the approval was signed for, as it was on screen.
  const [approved, setApproved] = useState<Ceremony | null>(null);
  // Core refused the signer before any prompt (-32602): why, as the request's block.
  const [refusal, setRefusal] = useState<GuardianApprovalBlock | null>(null);
  // The backend no longer has the request.
  const [gone, setGone] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [checking, setChecking] = useState(false);
  // Synchronous re-entry guard: one tap, one prompt.
  const busyRef = useRef(false);
  // The wallet's signatures, by signer and typed data: sending the same approval again posts the
  // signature it already gave instead of asking it again.
  const walletSignatures = useRef(new Map<string, Hex>());

  const problem = gone ? 'not-found' : request.problem;
  const shown = problem ? null : ceremony;
  const block = refusal
    ? refusal
    : shown
      ? guardianApprovalBlock(shown, guardian?.kind === 'passkey' ? guardian.publicKey : undefined)
      : null;
  const checked = contacted && calm;
  // Guardians that could not be read may load on the next read of the request: that read decides
  // again, as the page says it will.
  useEffect(() => {
    setRefusal((current) => (current === 'unreadable' ? null : current));
  }, [ceremony]);

  /**
   * Runs one step. A refusal from core becomes the request's block, a request the backend no
   * longer has says so, a declined prompt leaves the page as it was, and anything else is said on
   * the page as `failed` words it.
   */
  const run = async (step: Busy, failed: (failure: unknown) => Notice, work: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(step);
    setNotice(null);
    try {
      await work();
    } catch (failure) {
      console.error('Recovery approval failed:', failure);
      const refused = guardianApprovalRefusal(failure);
      if (refused) setRefusal(refused);
      else if (isNotFound(failure)) setGone(true);
      else if (step === 'signing-in' && isPasskeyCancel(failure)) setNotice({ kind: 'no-passkey' });
      else if (isPasskeyCancel(failure) || walletDeclined(failure)) return;
      else setNotice(failed(failure));
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  /**
   * An approval whose answer never arrived: the request is read again before anything is sent
   * again. Found there, the page shows it approved; not there, it offers to send it again, saying
   * whether that asks the guardian to confirm once more.
   */
  const check = async (
    onScreen: Ceremony,
    guardianKey: Address | Hex | undefined,
    current: RecoveryFailure,
    retry: () => void,
    promptsAgain: boolean
  ) => {
    setChecking(true);
    try {
      const { recorded, ceremony: fresh } = await checkRecoveryApproval({
        requestId,
        guardian: guardianKey,
        apiKey,
      });
      if (recorded) {
        setNotice(null);
        setApproved(onScreen);
        setApproval(recoveryApprovalFrom(fresh));
        return;
      }
      // Not on the request, or not known without the guardian's key: offer to send it again.
      const failure = {
        ...current,
        copy:
          recorded === false
            ? recoveryNotThereCopy('approve', promptsAgain)
            : recoveryApprovalUnknownCopy(promptsAgain),
      };
      setNotice({
        kind: 'failure',
        failure,
        retry,
        check: () => void check(onScreen, guardianKey, failure, retry, promptsAgain),
      });
    } catch (readError) {
      // The look itself failed: the failure stays, with its offer to look again.
      console.error('Checking the recovery approval failed:', readError);
    } finally {
      setChecking(false);
    }
  };

  /**
   * An approval the recovery service did not take, in `recoveryErrorCopy`'s words. One whose
   * answer never arrived is looked for on the request at once, before anything is sent again.
   */
  const approvalFailed = (
    failure: unknown,
    onScreen: Ceremony,
    guardianKey: Address | Hex | undefined,
    retry: () => void,
    promptsAgain: boolean
  ): Notice => {
    const failed = recoveryFailure(failure, { viewer: 'guardian', step: 'approve', ownerName: owner });
    const look = () => void check(onScreen, guardianKey, failed, retry, promptsAgain);
    if (failed.copy.check) look();
    return { kind: 'failure', failure: failed, retry, check: look };
  };

  // A keys passkey stored on this device that is one of the request's guardians signs in with no
  // prompt; otherwise the browser's passkey picker, once. The page then shows "Approving as"
  // before the approve prompt. It signs in on the network the request reads its guardians from.
  const signInWithPasskey = (onScreen: Ceremony) =>
    run(
      'signing-in',
      () => ({ kind: 'failed', text: SIGN_IN_FAILED_TEXT }),
      async () => {
        const config = { chainId: onScreen.configChainId, apiKey };
        const stored = Account.getStoredAccounts(apiKey).find(
          (entry) => guardianApprovalBlock(onScreen, entry.publicKey) !== 'not-guardian'
        );
        const account = stored
          ? await Account.restore(config, stored.credentialId, stored.publicKey)
          : await Account.import(config);
        const credentialId = stored?.credentialId ?? account.getMetadata()?.credentialId;
        const publicKey =
          stored?.publicKey ??
          Account.getStoredAccounts(apiKey).find((entry) => entry.credentialId === credentialId)?.publicKey;
        setGuardian({ kind: 'passkey', address: account.address, publicKey, account });
      }
    );

  // `onScreen` is the request the page shows when Approve is pressed: it is what gets signed. A
  // passkey's approval sent again is signed again: the guardian confirms it once more.
  const approveWithPasskey = (onScreen: Ceremony): Promise<void> =>
    run(
      'approving',
      (failure) =>
        approvalFailed(
          failure,
          onScreen,
          // The passkey's key is its commitment; without it, the look counts approvals instead.
          guardian?.kind === 'passkey' ? guardian.publicKey : undefined,
          () => void approveWithPasskey(onScreen),
          true
        ),
      async () => {
        if (guardian?.kind !== 'passkey') return;
        const result = await guardian.account.approveRecovery(requestId, onScreen);
        setApproved(onScreen);
        setApproval(result);
      }
    );

  // Browser wallets only: the one `window.ethereum` injects. Its account is asked for, then core
  // checks it is a guardian and has the wallet sign the typed data of the request on screen
  // (eth_signTypedData_v4). Sent again for the same request, the signature the wallet already gave
  // is posted again: the wallet is not asked twice for one approval.
  const approveWithWallet = (onScreen: Ceremony): Promise<void> | undefined => {
    const ethereum = (window as Window & { ethereum?: EIP1193Provider }).ethereum;
    if (!ethereum) {
      setNotice({ kind: 'no-wallet' });
      return;
    }
    // Whether the wallet signed, and as whom: a failure after it is the approval not reaching the
    // recovery service.
    let signedAs: Address | null = null;
    const failed = (failure: unknown): Notice =>
      signedAs
        ? approvalFailed(failure, onScreen, signedAs, () => void approveWithWallet(onScreen), false)
        : { kind: 'failed', text: 'Your wallet couldn’t sign the approval. Try again.' };
    return run('connecting', failed, async () => {
      const [connected] = await ethereum.request({ method: 'eth_requestAccounts' });
      if (!connected) {
        setNotice({ kind: 'failed', text: 'Your wallet didn’t share an account. Try again.' });
        return;
      }
      const address = getAddress(connected);
      setGuardian({ kind: 'wallet', address });
      setBusy('approving');
      const wallet = createWalletClient({ account: address, transport: custom(ethereum) });
      const result = await approveRecovery({
        requestId,
        ceremony: onScreen,
        apiKey,
        signer: {
          address,
          signTypedData: async (typedData) => {
            const key = `${address}:${hashTypedData(typedData)}`;
            const signature = walletSignatures.current.get(key) ?? (await wallet.signTypedData(typedData));
            walletSignatures.current.set(key, signature);
            signedAs = address;
            return signature;
          },
        },
      });
      setApproved(onScreen);
      setApproval(result);
    });
  };

  const back = () => {
    setGuardian(null);
    setRefusal(null);
    setNotice(null);
  };

  // The request's reads stopped on a failure that will not pass: said on the page.
  const readFailure = request.stopped ? recoveryFailure(request.error, { viewer: 'guardian', step: 'status' }) : null;
  // An approval the service did not take offers its own next step: the ways to approve wait.
  const held = notice?.kind === 'failure';

  if (approval && approved) {
    return (
      <GuardianApproved
        ceremony={ceremony ?? approved}
        approval={approval}
        guardian={guardian?.address}
        mainnetRpcUrl={mainnetRpcUrl}
      />
    );
  }

  if (busy === 'approving' && guardian) {
    return (
      <ProcessingScreen
        seedAddress={guardian.address}
        avatarUrl={guardianIdentity.avatar}
        // eslint-disable-next-line @next/next/no-img-element
        appAvatar={<img src="/jaw-logo.png" alt="" className="h-full w-full object-cover" />}
        title="Approving recovery"
        subtitle={guardian.kind === 'wallet' ? 'Confirm in your wallet' : 'Confirm with your passkey'}
      />
    );
  }

  const buttonClass =
    'rounded-box text-button inline-flex h-11 w-full cursor-pointer items-center justify-center gap-2 font-semibold shadow-sm transition-colors disabled:pointer-events-none disabled:opacity-50';
  const primary = `${buttonClass} bg-primary text-primary-foreground hover:bg-primary/90`;
  const secondary = `${buttonClass} bg-secondary text-secondary-foreground hover:bg-secondary/80`;
  const hint = 'text-muted-foreground text-body-sm text-center';

  // Why both ways to approve are off, said under them: the boxes can sit above the fold.
  const disabledReason = !checked
    ? 'Tick both boxes above to approve.'
    : busy === 'signing-in'
      ? 'Confirm with your passkey'
      : busy === 'connecting'
        ? 'Confirm in your wallet'
        : null;

  // Nothing to press while there is no request to show, or it takes no approval, or its guardians
  // can't be read yet.
  const footer = !shown ? null : block === 'closed' ||
    block === 'unreadable' ||
    block === 'expired' ||
    block === 'unverified' ? null : block === 'not-guardian' ? (
    <button type="button" onClick={back} className={secondary}>
      Back
    </button>
  ) : guardian?.kind === 'passkey' ? (
    <>
      <div className="flex gap-2">
        <button type="button" onClick={back} disabled={!!busy} className={`${secondary} flex-[44]`}>
          Back
        </button>
        <button
          type="button"
          onClick={() => void approveWithPasskey(shown)}
          disabled={!checked || !!busy || held}
          className={`${primary} flex-[56]`}
        >
          Approve
        </button>
      </div>
      {!checked && <p className={hint}>Tick both boxes above to approve.</p>}
    </>
  ) : (
    <>
      <button
        type="button"
        onClick={() => void signInWithPasskey(shown)}
        disabled={!checked || !!busy || held}
        className={primary}
      >
        <KeyIcon />
        Approve with passkey
      </button>
      <button
        type="button"
        onClick={() => void approveWithWallet(shown)}
        disabled={!checked || !!busy || held}
        className={secondary}
      >
        <WalletIcon />
        Approve with a wallet
      </button>
      {disabledReason ? (
        <p className={hint}>{disabledReason}</p>
      ) : (
        <p className={hint}>
          {`With a passkey, you sign in here first, then approve. With a wallet, you sign the approval alone, with no sign-in. Either way, your approval counts on ${networkNames(
            ceremonyNetworkIds(shown)
          )} and costs nothing.`}
        </p>
      )}
    </>
  );

  return (
    <>
      <div className="flex flex-col gap-3 px-6 pb-3 pt-6">
        {problem === 'not-found' ? (
          <RecoveryNotice tone="destructive" title="This request doesn’t exist or is no longer available">
            Check the link you were sent. Nothing was approved.
          </RecoveryNotice>
        ) : problem === 'unverified' ? (
          <RecoveryNotice tone="destructive" title="This request couldn’t be verified">
            What came back for it isn’t the request its link names. Don’t approve it.
          </RecoveryNotice>
        ) : !shown ? (
          readFailure ? (
            <RecoveryErrorNotice failure={{ copy: readFailure.copy, details: readFailure.details }} />
          ) : failed ? (
            <RecoveryNotice tone="destructive" title="This request couldn’t be loaded">
              Check your connection. This screen tries again on its own.
            </RecoveryNotice>
          ) : (
            <div className="flex min-h-[200px] items-center justify-center">
              <div role="status" className="border-primary h-5 w-5 animate-spin rounded-full border-b-2">
                <span className="sr-only">Loading the request</span>
              </div>
            </div>
          )
        ) : (
          <>
            <div>
              <h1 className="text-foreground text-title-xl">{`Approve a new passkey for ${owner}`}</h1>
              <p className="text-muted-foreground text-body mt-2">
                Someone asked to add a new passkey to {owner}. As their guardian, you can approve it.
              </p>
            </div>

            {/* First, before the facts: approving the wrong one of two open requests is the mistake to stop. */}
            {!block && pending.status === 'pending' && (
              <OpenRequestsNotice requests={pending.requests} requestId={shown.requestId} owner={owner} />
            )}

            <div className="mt-1 flex flex-col gap-2">
              <SectionHeading label="Request" />
              <GuardianRequestFacts ceremony={shown} guardian={guardian?.address} mainnetRpcUrl={mainnetRpcUrl} />
            </div>

            {block ? (
              <GuardianBlockNotice block={block} ceremony={shown} owner={owner} />
            ) : (
              <>
                <GuardianHeldNotice ceremony={shown} />
                <GuardianRequestCode requestId={shown.requestId} owner={owner} />
                <RecoveryNotice tone="warning" title="Before you approve">
                  A call, a new number or a voice note is not proof. Voices can be faked. Contact {owner} yourself.
                </RecoveryNotice>
                <GuardianChecks
                  owner={owner}
                  contacted={contacted}
                  calm={calm}
                  onContactedChange={setContacted}
                  onCalmChange={setCalm}
                  disabled={!!busy}
                />
              </>
            )}

            {notice?.kind === 'no-passkey' && (
              <RecoveryNotice tone="warning">
                No passkey for this account here. If you created it inside an app, open this link in that app.
              </RecoveryNotice>
            )}
            {notice?.kind === 'no-wallet' && (
              <RecoveryNotice
                tone="warning"
                title="No browser wallet found"
                action={
                  <CopyLinkButton className="rounded-box text-button bg-secondary text-secondary-foreground hover:bg-secondary/80 inline-flex h-11 cursor-pointer items-center justify-center px-4 font-semibold shadow-sm transition-colors" />
                }
              >
                Open this link in your wallet app’s browser, or on a computer with your wallet extension.
              </RecoveryNotice>
            )}
            {notice?.kind === 'failed' && (
              <div className="bg-destructive/10 rounded-box p-3">
                <p className="text-destructive text-body">{notice.text}</p>
              </div>
            )}
            {notice?.kind === 'failure' && (
              <RecoveryErrorNotice
                failure={{
                  copy: notice.failure.copy,
                  details: notice.failure.details,
                  onRetry: notice.retry,
                  onCheck: notice.check,
                  checking,
                }}
              />
            )}
            {readFailure && <RecoveryErrorNotice failure={{ copy: readFailure.copy, details: readFailure.details }} />}
          </>
        )}
      </div>

      {footer && <div className="border-border/40 flex flex-col gap-2 border-t px-6 pb-5 pt-3">{footer}</div>}
    </>
  );
}

/** The key on "Approve with passkey" (lucide KeyRound). */
function KeyIcon() {
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z" />
      <circle cx="16.5" cy="7.5" r=".5" fill="currentColor" />
    </svg>
  );
}

/** The wallet on "Approve with a wallet" (lucide Wallet). */
function WalletIcon() {
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1" />
      <path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4" />
    </svg>
  );
}
