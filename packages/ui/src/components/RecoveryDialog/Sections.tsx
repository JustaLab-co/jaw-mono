'use client';

import { useMemo, useState, type ReactNode } from 'react';
import { ChevronDown, ExternalLink, Info, TriangleAlert, type LucideIcon } from 'lucide-react';
import {
  SUPPORTED_CHAINS,
  deriveAccountRecordV1,
  deriveAccountRecordV2,
  type AdminBatchChain,
  type RecoveryNetwork,
} from '@jaw.id/core';
import type { Hex } from 'viem';
import { Spinner } from '../ui/spinner';
import { AccountAvatar } from '../AccountAvatar';
import { SuccessCheck } from '../SuccessCheck';
import { CopyButton } from '../CopyButton';
import { Eyebrow } from '../primitives';
import { ChainIcon } from '../AddFundsDialog/ChainIcon';
import { cn } from '../../lib/utils';
import { getDisplayAddress } from '../../utils';
import { useAddressIdentities } from '../../hooks/useAddressIdentities';
import { useChainIcons } from '../../hooks/useChainIcons';
import { ENS_ONLY } from '../../utils/addressIdentity';
import { identityKey } from '../../utils/reverseResolve';
import {
  RECOVERY_DELAY_WARNING_TEXT,
  RECOVERY_RELAY_STATE_TEXT,
  formatRecoveryApprovals,
  formatRecoveryDelay,
  recoveryDelayWarning,
  recoveryMethodAddress,
  recoveryNetworkNote,
  recoveryRelayState,
  type RecoveryGuardianRow,
  type RecoveryRelayState,
} from '../../utils/recoverySetup';

/** The network's name, for a chain id the configs read or the relayer reports. */
export function chainName(chainId: number): string {
  return SUPPORTED_CHAINS.find((chain) => chain.id === chainId)?.name ?? `Chain ${chainId}`;
}

/** Networks named inside a sentence: "Base", "Base and Ethereum", "Base, Ethereum and OP Mainnet". */
export function chainNames(chainIds: number[]): string {
  const names = chainIds.map(chainName);
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** The block explorer page of a transaction on a network, when the network has an explorer. */
export function explorerTxUrl(chainId: number, txHash: Hex): string | null {
  const explorer = SUPPORTED_CHAINS.find((chain) => chain.id === chainId)?.blockExplorers?.default?.url;
  return explorer ? `${explorer}/tx/${txHash}` : null;
}

/** A section label, sitting above the card it describes. */
export function SectionHeading({ label }: { label: string }) {
  return (
    <div className="pl-3">
      <Eyebrow>{label}</Eyebrow>
    </div>
  );
}

/**
 * A notice in the dialog's three tones: grey informs, amber advises, red is the one to stop at.
 * The title is optional: a plain notice is its line alone.
 */
export function RecoveryNotice({
  tone,
  title,
  icon,
  action,
  children,
}: {
  tone: 'info' | 'warning' | 'destructive';
  title?: string;
  /** Replaces the tone's own icon (an info circle, else a warning triangle). */
  icon?: LucideIcon;
  /** A button under the text, lined up with it. */
  action?: ReactNode;
  children?: ReactNode;
}) {
  const Icon = icon ?? (tone === 'info' ? Info : TriangleAlert);
  const text = (
    <p className="text-body-sm">
      {title && <span className="block font-semibold">{title}</span>}
      {children}
    </p>
  );
  return (
    <div
      className={cn(
        'rounded-box flex items-start gap-2 p-3',
        tone === 'destructive' && 'bg-destructive/10 text-destructive dark:text-negative',
        tone === 'warning' && 'bg-warning/10 text-warning',
        tone === 'info' && 'bg-secondary text-secondary-foreground'
      )}
    >
      <Icon className="mt-px size-3.5 flex-none" strokeWidth={2} />
      {action ? (
        <div className="flex min-w-0 flex-col items-start gap-2.5">
          {text}
          {action}
        </div>
      ) : (
        text
      )}
    </div>
  );
}

/**
 * Under a list of statuses that is polled: the last poll failed, so the statuses are the last ones
 * read. Polling goes on unless it stopped for good (`stopped`), which the line says too.
 */
export function RecoveryRefreshNote({ failed, stopped }: { failed: boolean; stopped: boolean }) {
  if (!failed) return null;
  return (
    <p className="text-muted-foreground text-body-sm">
      {stopped
        ? 'Couldn’t refresh, and this screen has stopped checking. The statuses above are the last ones read. Close it and look again later.'
        : 'Couldn’t refresh just now. The statuses above are the last ones read, and this screen tries again on its own.'}
    </p>
  );
}

/** One row of a facts card: what it is on the left, its value on the right. */
export function RecoveryFact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="border-border/40 flex min-h-11 items-center justify-between gap-3 border-t px-3 py-2 first:border-t-0">
      <span className="text-muted-foreground text-body-sm flex-none">{label}</span>
      <span className="text-foreground text-body-sm min-w-0 text-right font-semibold">{children}</span>
    </div>
  );
}

/** A passkey's short fingerprint: the first and last bytes of its public key, "0x4f1a…9c2e". */
export function passkeyFingerprint(publicKey: Hex): string {
  return `${publicKey.slice(0, 6)}…${publicKey.slice(-4)}`;
}

/**
 * Who a guardian is: the address's reverse-resolved name, else the short address, the short
 * address always underneath. A passkey has no address of its own, but the JAW account its key
 * created does, and that account's name is the one people know it by: the v2 account's name,
 * then the v1 account's, with that account's address underneath. A passkey whose accounts have no
 * name shows its truncated public key.
 *
 * `full` is the confirm step's form, where a typo must be visible: a name with the whole address
 * beside it, or the whole address alone; a passkey with no named account reads "Passkey" with its
 * fingerprint. Either way a copy button holds the whole value the change registers.
 */
export function GuardianIdentity({
  commitment,
  chainId,
  mainnetRpcUrl,
  struck,
  full,
}: {
  commitment: Hex;
  chainId?: number;
  mainnetRpcUrl: string;
  /** A guardian the change removes: dimmed and struck through. */
  struck?: boolean;
  /** Show the whole address, or "Passkey" and its fingerprint, with a copy button. */
  full?: boolean;
}) {
  const address = recoveryMethodAddress(commitment);
  // The addresses that may carry this guardian's name, in the order they are trusted.
  const candidates = useMemo(
    () =>
      address ? [address] : [deriveAccountRecordV2(commitment).address, deriveAccountRecordV1(commitment).address],
    [address, commitment]
  );
  const identities = useAddressIdentities(
    chainId ? candidates.map((candidate) => ({ address: candidate, chainId })) : [],
    { mainnetRpcUrl, include: ENS_ONLY }
  );
  const named = chainId
    ? candidates.find((candidate) => identities[identityKey(candidate, chainId)]?.ensName)
    : undefined;
  const found = named && chainId ? identities[identityKey(named, chainId)] : undefined;
  const identity = { name: found?.ensName ?? null, avatar: found?.ensAvatar ?? null };
  const truncated = getDisplayAddress(undefined, named ?? address ?? commitment);

  const avatar = (
    <span className={cn('flex-none', struck && 'opacity-40 grayscale')}>
      <AccountAvatar
        seed={address ?? commitment}
        avatarUrl={identity.avatar}
        size={24}
        className="rounded-chip size-token flex-none"
      />
    </span>
  );

  if (full) {
    // The account the guardian is known by: its own address, or the named account of a passkey.
    const account = address ?? named ?? null;
    const title = identity.name ?? (account ? null : 'Passkey');
    const detail = account ?? passkeyFingerprint(commitment);
    return (
      <>
        {avatar}
        <span
          className={cn('flex min-w-0 flex-1 flex-col items-start', struck && 'text-muted-foreground line-through')}
        >
          {title && (
            <span className={cn('text-body-sm max-w-full truncate font-medium', !struck && 'text-foreground')}>
              {title}
            </span>
          )}
          <span
            className={cn(
              'text-code max-w-full break-all font-mono',
              title ? 'text-muted-foreground mt-1' : !struck && 'text-foreground font-medium'
            )}
          >
            {detail}
          </span>
        </span>
        <CopyButton
          value={address ?? commitment}
          size={13}
          label={address ? 'Copy address' : 'Copy passkey key'}
          className="text-muted-foreground hover:text-foreground size-6"
        />
      </>
    );
  }

  return (
    <>
      {avatar}
      <span className={cn('flex min-w-0 flex-1 flex-col items-start', struck && 'text-muted-foreground line-through')}>
        {identity.name ? (
          <>
            <span className={cn('text-body-sm max-w-full truncate font-medium', !struck && 'text-foreground')}>
              {identity.name}
            </span>
            <span className="text-muted-foreground text-code mt-1 font-mono">{truncated}</span>
          </>
        ) : (
          <span className={cn('text-body-xs truncate font-mono font-medium', !struck && 'text-foreground')}>
            {truncated}
          </span>
        )}
      </span>
    </>
  );
}

/** What an entry using another verification contract is called, wherever it shows. */
export const UNRECOGNIZED_METHOD_TITLE = 'Unrecognized recovery method';

/** Why such an entry is flagged. */
export const UNRECOGNIZED_METHOD_TEXT =
  'This entry can approve a recovery in a way this wallet can’t check. Remove it unless you added it on purpose.';

/**
 * An entry that uses a verification contract other than the official one, so this wallet can't
 * tell who or what approves with it. It is never shown under a guardian's name: it reads
 * "Unrecognized recovery method" with the contract's address, flagged in red.
 */
export function UnrecognizedMethodIdentity({ provider, struck }: { provider: string; struck?: boolean }) {
  return (
    <span className="flex min-w-0 flex-1 items-start gap-2">
      <TriangleAlert
        aria-hidden
        className="text-destructive dark:text-negative mt-0.5 size-4 flex-none"
        strokeWidth={2}
      />
      <span className="flex min-w-0 flex-1 flex-col items-start gap-1">
        <span
          className={cn(
            'text-destructive dark:text-negative text-body-sm font-semibold',
            struck && 'line-through opacity-80'
          )}
        >
          {UNRECOGNIZED_METHOD_TITLE}
        </span>
        <span className="text-muted-foreground text-code max-w-full break-all font-mono">{provider}</span>
        <span className="text-destructive dark:text-negative text-body-xs">{UNRECOGNIZED_METHOD_TEXT}</span>
      </span>
    </span>
  );
}

/**
 * A small status pill: green for what is added, red for what goes, amber for what changes, grey
 * for what is only waiting.
 */
export function Badge({
  tone,
  className,
  children,
}: {
  tone: 'success' | 'destructive' | 'warning' | 'muted';
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        'text-code rounded-pill flex-none px-2 py-0.5 font-mono font-semibold',
        className,
        tone === 'success' && 'bg-success/10 text-success',
        tone === 'destructive' && 'bg-destructive/10 text-destructive dark:text-negative',
        tone === 'warning' && 'bg-warning/10 text-warning',
        tone === 'muted' && 'bg-secondary text-muted-foreground'
      )}
    >
      {children}
    </span>
  );
}

type Approvals = { threshold: number; count: number };

/**
 * The guardians as one read-only list, as the permission screen shows a grant: the end state the
 * app asked for with what is new marked, then what the change removes, struck through. Each
 * guardian shows its whole address, or its passkey's fingerprint, with a copy button, so a typo
 * can be caught before confirming. An entry using another verification contract is flagged in red
 * and never shown under a name. How many must approve sits at the bottom, with what it was when it
 * changes.
 */
export function GuardianList({
  rows,
  approvals,
  chainId,
  mainnetRpcUrl,
}: {
  rows: RecoveryGuardianRow[];
  /** `from` only when the approvals change. */
  approvals: { from?: Approvals; to: Approvals };
  chainId?: number;
  mainnetRpcUrl: string;
}) {
  const same = (a: Approvals, b: Approvals) => a.threshold === b.threshold && a.count === b.count;
  const changed = !!approvals.from && !same(approvals.from, approvals.to);

  return (
    <div className="flex flex-col gap-2">
      <SectionHeading label="Guardians" />
      <div className="border-border rounded-box overflow-hidden border">
        {rows.map(({ method, change, fromDelay, recognized }) => (
          <div
            key={`${method.provider}:${method.commitment}`}
            className={cn(
              'border-border/40 flex items-center gap-2 border-t px-3 py-2 first:border-t-0',
              !recognized && 'bg-destructive/10 items-start'
            )}
          >
            {recognized ? (
              <GuardianIdentity
                commitment={method.commitment}
                chainId={chainId}
                mainnetRpcUrl={mainnetRpcUrl}
                struck={change === 'removed'}
                full
              />
            ) : (
              <UnrecognizedMethodIdentity provider={method.provider} struck={change === 'removed'} />
            )}
            {change === 'added' && <Badge tone="success">Added</Badge>}
            {change === 'removed' && <Badge tone="destructive">Removed</Badge>}
            {change === 'delay' && fromDelay !== undefined && (
              <Badge tone="warning">{`${formatRecoveryDelay(fromDelay)} → ${formatRecoveryDelay(method.delay)}`}</Badge>
            )}
          </div>
        ))}
        <div className="border-border/40 flex min-h-11 items-center justify-between gap-3 border-t px-3 py-2">
          <span className="text-foreground text-body-sm font-medium">
            {formatRecoveryApprovals(approvals.to.threshold, approvals.to.count)}
          </span>
          {changed && approvals.from && (
            <Badge tone="warning">{`was ${approvals.from.threshold} of ${approvals.from.count}`}</Badge>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * One line under the list: how long the owner has to cancel a recovery (the threshold-th
 * smallest wait, core `minimumRecoveryDelay`). The time to cancel only advises (O8): amber under
 * 24h, red at 0.
 */
export function RecoveryTerms({ minimumDelay }: { minimumDelay: number | null }) {
  const warning = recoveryDelayWarning(minimumDelay);
  if (minimumDelay === null) return null;

  return (
    <div className="flex flex-col gap-3">
      <p className="text-muted-foreground text-body-sm">
        {minimumDelay === 0 ? (
          'A recovery takes effect instantly, with no time to cancel it.'
        ) : (
          <>
            A recovery takes effect after at least{' '}
            <span className="text-foreground font-semibold">{formatRecoveryDelay(minimumDelay)}</span>, you can cancel
            it before then.
          </>
        )}
      </p>
      {warning && (
        <RecoveryNotice
          tone={warning === 'short' ? 'warning' : 'destructive'}
          title={RECOVERY_DELAY_WARNING_TEXT[warning].text}
        >
          {RECOVERY_DELAY_WARNING_TEXT[warning].detail}
        </RecoveryNotice>
      )}
    </div>
  );
}

/**
 * A group of more networks than this folds into one row: their icons stacked and the count, open
 * on tap. So the card stays two rows and the fee row however many networks an account uses.
 */
const GROUP_ROWS = 2;

/** Icons drawn in a folded row before the rest become "+N", and their overlap, as in Add Funds. */
const STACK_SHOWN = 5;
const STACK_ICON = 20;
const STACK_STEP = 14;

/**
 * One chain's icon on a white plate, as Add Funds draws them: brand marks with transparent grounds
 * read as holes on the dark dialog without it.
 */
export function NetworkIcon({
  icon,
  stacked,
  index = 0,
  count = 1,
}: {
  icon?: string;
  stacked?: boolean;
  index?: number;
  count?: number;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        'relative inline-flex flex-none overflow-hidden rounded-full bg-white',
        stacked && 'ring-popover ring-2'
      )}
      style={stacked ? { marginLeft: index === 0 ? 0 : -(STACK_ICON - STACK_STEP), zIndex: count - index } : undefined}
    >
      <ChainIcon icon={icon} size={STACK_ICON} />
    </span>
  );
}

/** A folded group's icons, overlapping, the rest counted. Decorative: the row names the count. */
function NetworkStack({ chainIds, icons }: { chainIds: number[]; icons: Readonly<Record<number, string>> }) {
  const shown = chainIds.slice(0, STACK_SHOWN);
  const overflow = chainIds.length - shown.length;
  return (
    <span aria-hidden className="flex flex-none items-center">
      {shown.map((chainId, index) => (
        <NetworkIcon key={chainId} icon={icons[chainId]} stacked index={index} count={shown.length} />
      ))}
      {overflow > 0 && (
        <span
          className="ring-popover bg-secondary text-muted-foreground text-label relative inline-flex h-5 items-center justify-center rounded-full px-1.5 font-mono ring-2"
          style={{ marginLeft: -(STACK_ICON - STACK_STEP) }}
        >
          +{overflow}
        </span>
      )}
    </span>
  );
}

const ROW = 'border-border/40 flex min-h-11 items-center gap-2 border-t px-3 py-2 first:border-t-0';

/**
 * The networks that share one outcome. Up to two are a row each; more fold into one row, a
 * button that opens the list underneath, each network with its reason.
 */
export function NetworkGroup({
  rows,
  status,
  icons,
}: {
  rows: Array<{ network: Pick<RecoveryNetwork, 'chainId'>; note?: string }>;
  status: ReactNode;
  icons: Readonly<Record<number, string>>;
}) {
  const [open, setOpen] = useState(false);

  const name = (network: Pick<RecoveryNetwork, 'chainId'>, note?: string) => (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="text-foreground text-body-sm font-medium">{chainName(network.chainId)}</span>
      {note && <span className="text-muted-foreground text-body-xs">{note}</span>}
    </span>
  );

  if (rows.length <= GROUP_ROWS) {
    return (
      <>
        {rows.map(({ network, note }) => (
          <div key={network.chainId} className={ROW}>
            <NetworkIcon icon={icons[network.chainId]} />
            {name(network, note)}
            {status}
          </div>
        ))}
      </>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className={cn(
          ROW,
          'hover:bg-secondary/40 focus-visible:ring-ring w-full cursor-pointer text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset motion-reduce:transition-none'
        )}
      >
        <NetworkStack chainIds={rows.map(({ network }) => network.chainId)} icons={icons} />
        <span className="text-foreground text-body-sm min-w-0 flex-1 font-medium">{rows.length} networks</span>
        {status}
        <ChevronDown
          aria-hidden
          strokeWidth={2.2}
          className={cn(
            'text-muted-foreground size-3.5 flex-none transition-transform motion-reduce:transition-none',
            open && 'rotate-180'
          )}
        />
      </button>
      {open &&
        rows.map(({ network, note }) => (
          <div key={network.chainId} className={cn(ROW, 'bg-secondary/30 pl-6')}>
            <NetworkIcon icon={icons[network.chainId]} />
            {name(network, note)}
          </div>
        ))}
    </>
  );
}

/**
 * Every network the account is on and what the change does there, shown before the user
 * confirms: the ones it reaches (the connected one first), then the ones it leaves out, each with
 * a sentence saying why. Networks the account was never used on are not rows; a line under the
 * card says the change leaves them out. Each outcome takes one row however many networks share
 * it, so the card keeps its size at two networks or forty, and a network left out is never folded
 * out of view.
 */
export function RecoveryNetworks({
  networks,
  connectedChainId,
  includedChainIds,
  apiKey,
}: {
  networks: RecoveryNetwork[];
  /** Listed first among the reached networks. */
  connectedChainId?: number;
  /**
   * The networks the change goes to, as the plan it signs names them (`RecoverySetupPlan.chainIds`);
   * every network that is `ready` when omitted. Any other network is listed as left out, with why.
   */
  includedChainIds?: readonly number[];
  apiKey?: string;
}) {
  const icons = useChainIcons(apiKey);

  const goes = (network: RecoveryNetwork) =>
    includedChainIds ? includedChainIds.includes(network.chainId) : network.status === 'ready';
  const included = networks
    .filter(goes)
    .sort((a, b) => Number(b.chainId === connectedChainId) - Number(a.chainId === connectedChainId))
    .map((network) => ({ network }));
  const excluded = networks.flatMap((network) => {
    if (goes(network)) return [];
    const note = recoveryNetworkNote(network, chainName(network.chainId));
    return note ? [{ network, note }] : [];
  });
  const unused = networks.some((network) => network.status === 'not-deployed');
  if (included.length + excluded.length === 0) return null;

  return (
    <div className="flex flex-col gap-2">
      <SectionHeading label="Networks" />
      <div className="border-border rounded-box overflow-hidden border">
        {included.length > 0 && (
          <NetworkGroup
            rows={included}
            icons={icons}
            status={<span className="text-foreground text-body-sm flex-none">Included</span>}
          />
        )}
        {excluded.length > 0 && (
          <NetworkGroup rows={excluded} icons={icons} status={<Badge tone="warning">Not included</Badge>} />
        )}
        <NetworkFeesRow />
      </div>
      {unused && (
        <p className="text-muted-foreground text-body-sm">
          Networks you haven’t used this account on aren’t part of this change.
        </p>
      )}
    </div>
  );
}

/** The last row of a networks card: a relayed change costs the user nothing. */
export function NetworkFeesRow() {
  return (
    <div className="border-border/40 flex min-h-11 items-center justify-between gap-3 border-t px-3 py-2">
      <span className="text-muted-foreground text-body-sm">Network fees</span>
      <span className="text-success bg-success/10 rounded-xs text-body-xs px-2 py-0.5 font-semibold">Paid by JAW</span>
    </div>
  );
}

/**
 * The outcome per network: landed, still on its way, paused, or failed. `labels` renames an
 * outcome for the change at hand (a cancel that landed reads "Cancelled", not "Active").
 */
export function NetworkStatusList({
  chains,
  apiKey,
  labels,
}: {
  chains: AdminBatchChain[];
  apiKey?: string;
  labels?: Partial<Record<RecoveryRelayState, string>>;
}) {
  const icons = useChainIcons(apiKey);

  return (
    <div className="border-border rounded-box overflow-hidden border">
      {chains.map((chain) => {
        const state = recoveryRelayState(chain.status);
        const txUrl = chain.txHash ? explorerTxUrl(chain.chainId, chain.txHash) : null;
        return (
          <div
            key={chain.chainId}
            className="border-border/40 flex min-h-11 items-center justify-between gap-3 border-t px-3 py-2 first:border-t-0"
          >
            <span className="flex min-w-0 items-center gap-2">
              <NetworkIcon icon={icons[chain.chainId]} />
              <span className="text-foreground text-body-sm font-medium">{chainName(chain.chainId)}</span>
            </span>
            <span
              className={cn(
                'text-body-sm flex items-center gap-1.5 font-medium',
                state === 'failed'
                  ? 'text-destructive'
                  : state === 'paused'
                    ? 'text-warning'
                    : state === 'updating'
                      ? 'text-muted-foreground'
                      : 'text-success'
              )}
            >
              {state === 'updating' ? (
                <Spinner className="size-3.5" />
              ) : state === 'active' || state === 'up-to-date' ? (
                <SuccessCheck size={16} />
              ) : null}
              {labels?.[state] ?? RECOVERY_RELAY_STATE_TEXT[state]}
              {txUrl && (
                <a
                  href={txUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label="View transaction"
                  className="text-muted-foreground hover:text-foreground"
                >
                  <ExternalLink className="size-3.5" />
                </a>
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}
