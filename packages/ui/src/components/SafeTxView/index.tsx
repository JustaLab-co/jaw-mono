'use client';

import { useEffect, useMemo, useState } from 'react';
import { formatEther, getAddress, isAddress, type Address, type Hex } from 'viem';
import {
  analyzeSafeTx,
  decodeApproveHash,
  decodeExecTransaction,
  decodeSafeCreation,
  describeSafeSelfCall,
  type SafeCall,
  type SafeTx,
} from '@jaw.id/core/internal';
import { Eyebrow, PartyRow, WarningNotice } from '../primitives';
import { CopyButton } from '../CopyButton';
import { DecodedCalldataView, callLabel } from '../TransactionDialog/DecodedCalldata';
import { AssetPreview } from '../TransactionDialog/AssetPreview';
import { useDecodedCalldata } from '../../hooks/useDecodedCalldata';
import { useAssetPreview } from '../../hooks/useAssetPreview';
import { useAddressIdentity } from '../../hooks/useAddressIdentities';
import { isKnownSafe, useSafeRead, type SafeRead } from '../../hooks/useSafeRead';
import { useHasCode } from '../../hooks/useHasCode';
import { NAME_SOURCES } from '../TransactionDialog/CallSections';
import { allowanceFlag } from '../../utils/allowances';
import { createTokenResolver } from '../../utils/clearSigning';
import { formatAddress } from '../../utils/formatAddress';
import { groupNumber } from '../../utils/displayFormat';
import { sanitizeDisplayName } from '../../utils/sanitize';
import {
  nonceText,
  safeAllowanceWarningTexts,
  safeCallMayRunOutText,
  safeCallOutOfGasText,
  safeIdentityWarning,
  safeSummaryText,
  safeTxWarningTexts,
  settingsChangeLines,
  type SettingsChangePart,
  type RefundTokenUnit,
} from '../../utils/safeTxText';
import { SafeCreationView } from './SafeCreationView';
import { SAFE_LOGO_URL } from '../../utils/safeLogo';
import { safeCallGasBounds, safeCallGasLimit } from '../../utils/safeGas';
import { useSafeCallGasCheck } from '../../hooks/useSafeCallGasCheck';

export interface SafeTxViewProps {
  /** The chain the Safe is on: the SafeTx domain's chain, or the transaction's. */
  chainId: number;
  /** The Safe: the SafeTx domain's verifying contract, or the `execTransaction` target. */
  safe: Address;
  /** The Safe transaction, as signed or as carried by `execTransaction`. */
  tx: Omit<SafeTx, 'nonce'>;
  /**
   * The nonce a signature names. Absent for `execTransaction`, which always runs at the Safe's
   * next nonce, read from the Safe.
   */
  nonce?: bigint;
  apiKey?: string;
  mainnetRpcUrl: string;
  /** Symbol of the chain's native coin, for value and asset rows. */
  nativeSymbol: string;
  /**
   * The Safe as the host already read it. Given when the host shows the Safe itself (as the
   * transaction's "To"), so this view neither reads it again nor repeats it.
   */
  safeInfo?: SafeRead;
}

/** Whether the Safe's calls have gas enough, when it pays a refund and so caps them at safeTxGas. */
type SafeGasVerdict =
  | { kind: 'checking' }
  | { kind: 'fits' }
  /** `atLeast` when known from the bounds; a measured run gives no figure. */
  | { kind: 'outOfGas'; atLeast?: bigint }
  | { kind: 'mayRunOut'; atLeast: bigint; atMost: bigint };

/**
 * A Safe transaction shown from the Safe's point of view: which Safe, what it will
 * do, which of its assets move, and what an owner must be warned about. Built only from the
 * typed data or calldata being signed, plus reads of the Safe itself; never from Safe's
 * service. Display only: the host signs exactly what it was given.
 */
export function SafeTxView({
  chainId,
  safe,
  tx,
  nonce,
  apiKey,
  mainnetRpcUrl,
  nativeSymbol,
  safeInfo: hostRead,
}: SafeTxViewProps) {
  const ownRead = useSafeRead(hostRead ? undefined : safe, chainId, apiKey);
  const safeInfo = hostRead ?? ownRead;
  const safeName = useAddressIdentity(hostRead ? undefined : safe, chainId, {
    mainnetRpcUrl,
    apiKey,
    include: NAME_SOURCES,
  });
  const { calls, batch, warnings } = useMemo(() => analyzeSafeTx(safe, tx), [safe, tx]);

  // The nonce the transaction runs at: the one signed, else the Safe's next one.
  const txNonce = nonce ?? (safeInfo.status === 'read' ? safeInfo.nonce : undefined);

  // Calls run as the Safe can be simulated from its address; a delegatecall cannot.
  const simulatable = calls.every((c) => c.operation === 0) && !warnings.some((w) => w.kind === 'delegatecall');
  const simulationCalls = useMemo(() => calls.map((c) => ({ to: c.to, value: c.value, data: c.data })), [calls]);
  // Balance changes are shown only for a transaction that can run as shown: from a Safe 1.5.0,
  // at a nonce the Safe has not used, with gas for its call. A used nonce can never run, and
  // anything else only answers like a Safe, so its calls don't run as the Safe would make them.
  const usedNonce = nonce !== undefined && safeInfo.status === 'read' && nonce < safeInfo.nonce;
  // A call that gets no gas fails, so what it would move is not shown either. A value-only call
  // still carries the 2300 stipend, which is enough for a plain account: when the receiver has no
  // code it runs, so it is neither warned about nor kept from the preview.
  const noGas = warnings.find((w) => w.kind === 'callGetsNoGas');
  const receiverCode = useHasCode(noGas?.valueOnly ? tx.to : undefined, chainId, apiKey);
  const valueOnlyRuns = noGas?.valueOnly === true && receiverCode === 'none';
  const shownWarnings = useMemo(
    () => (valueOnlyRuns ? warnings.filter((w) => w.kind !== 'callGetsNoGas') : warnings),
    [warnings, valueOnlyRuns]
  );
  const callFails = noGas !== undefined && !valueOnlyRuns;
  const previewable = simulatable && isKnownSafe(safeInfo) && !usedNonce && !callFails;
  const assets = useAssetPreview({
    account: safe,
    calls: simulationCalls,
    chainId,
    apiKey,
    enabled: previewable,
  });

  // With gasPrice above 0 Safe gives the call safeTxGas and no more: a call that needs more fails
  // on chain, while the nonce is used and the refund paid. A single call is run again held to
  // safeTxGas, which answers it outright. A batch shares safeTxGas inside MultiSend, which a run
  // of each call can't reproduce, so its need is bounded from the simulated gas instead: below
  // the least it can need it fails for certain; between that and the most, it may.
  const gasCheckApplies = tx.gasPrice > 0n && tx.safeTxGas > 0n && !!assets.gasUsed && !assets.willRevert;
  const singleCall = !batch && calls.length === 1 ? calls[0] : undefined;
  const singleCallGas = singleCall ? safeCallGasLimit(singleCall, tx.safeTxGas) : null;
  const measured = useSafeCallGasCheck({
    enabled: gasCheckApplies && singleCallGas !== null,
    safe,
    call: singleCall,
    gas: singleCallGas,
    chainId,
    apiKey,
  });
  const gasBounds = useMemo(
    () => (gasCheckApplies && assets.gasUsed ? safeCallGasBounds(calls, assets.gasUsed, { batch }) : undefined),
    [gasCheckApplies, assets.gasUsed, calls, batch]
  );
  const gas: SafeGasVerdict | undefined = !gasCheckApplies
    ? undefined
    : measured === 'fits' || measured === 'outOfGas' || measured === 'checking'
      ? { kind: measured }
      : gasBounds && tx.safeTxGas < gasBounds.atLeast
        ? { kind: 'outOfGas', atLeast: gasBounds.atLeast }
        : gasBounds && tx.safeTxGas < gasBounds.atMost
          ? { kind: 'mayRunOut', ...gasBounds }
          : { kind: 'fits' };
  // Balance changes are shown only once the call is known to have gas for them.
  const gasHidesPreview = gas?.kind === 'outOfGas' || gas?.kind === 'checking';

  const refundUnit = useRefundUnit(warnings, chainId, apiKey, nativeSymbol);
  const warningTexts = [
    ...safeTxWarningTexts(shownWarnings, { callCount: calls.length, refundUnit }),
    ...safeAllowanceWarningTexts(calls),
    ...(gas?.kind === 'outOfGas' ? [safeCallOutOfGasText(tx.safeTxGas, gas.atLeast)] : []),
    ...(gas?.kind === 'mayRunOut' ? [safeCallMayRunOutText(tx.safeTxGas, gas.atLeast, gas.atMost)] : []),
  ];
  // A signature proposes (or approves) the action; execTransaction carries it out.
  const heading = nonce === undefined ? 'Safe Action' : 'Safe Action Proposal';
  const identityWarning = safeIdentityWarning(safe, safeInfo);
  const nonceNote = txNonce !== undefined && safeInfo.status === 'read' ? nonceText(txNonce, safeInfo.nonce) : null;

  return (
    <div className="flex flex-col gap-3">
      {!hostRead && (
        <div className="border-border rounded-box flex flex-col gap-3 border p-3">
          <PartyRow
            label={partyLabel(safeInfo)}
            value={safeName?.label || formatAddress(safe)}
            address={safe}
            avatarUrl={safeName?.ensAvatar ?? (isKnownSafe(safeInfo) ? SAFE_LOGO_URL : undefined)}
            detail={safeSummaryText(safeInfo)}
          />
        </div>
      )}

      <WarningNotice messages={identityWarning ? [identityWarning] : []} />
      <WarningNotice messages={nonceNote ? [nonceNote, ...warningTexts] : warningTexts} />

      <div className="flex flex-col gap-2">
        <Eyebrow>{batch ? `${heading} · ${calls.length} calls` : heading}</Eyebrow>
        {calls.map((call, index) => (
          <SafeActionCall
            key={index}
            safe={safe}
            call={call}
            index={batch ? index : undefined}
            chainId={chainId}
            apiKey={apiKey}
            mainnetRpcUrl={mainnetRpcUrl}
            nativeSymbol={nativeSymbol}
          />
        ))}
      </div>

      {previewable && !gasHidesPreview && (
        <AssetPreview
          onBehalf
          assetsOut={assets.assetsOut}
          assetsIn={assets.assetsIn}
          error={assets.error}
          nativeSymbol={nativeSymbol}
          chainId={chainId}
          simulated={assets.simulated}
          willRevert={assets.willRevert}
          apiKey={apiKey}
        />
      )}
    </div>
  );
}

/**
 * The Safe a call is addressed to, when its calldata is a Safe call made on a Safe
 * (`execTransaction` or `approveHash`). Decoded locally, so any other request costs no read;
 * the caller then reads the address to learn whether it really is a Safe.
 */
export function safeCallTarget(to: string | undefined, data: string | undefined): Address | undefined {
  if (!to || !data || !isAddress(to, { strict: false })) return undefined;
  const hex = data as Hex;
  return decodeExecTransaction(hex) || decodeApproveHash(hex) ? getAddress(to) : undefined;
}

/**
 * A wallet call to a Safe, inside a transaction request: `execTransaction` shows the Safe
 * transaction it runs; `approveHash` says which Safe transaction it approves and that this
 * screen cannot show what it does; any other call renders nothing.
 */
export function SafeRequestCall({
  to,
  data,
  chainId,
  apiKey,
  mainnetRpcUrl,
  nativeSymbol,
  account,
  safeInfo,
}: {
  to: string;
  data?: string;
  chainId: number;
  apiKey?: string;
  mainnetRpcUrl: string;
  nativeSymbol: string;
  /** The wallet sending the request, marked "(you)" among a new Safe's owners. */
  account?: string;
  /** The Safe as the host read it for its "To" row; see {@link SafeTxViewProps.Safe}. */
  safeInfo?: SafeRead;
}) {
  const exec = useMemo(() => (data ? decodeExecTransaction(data as Hex) : null), [data]);
  const approved = useMemo(() => (data && !exec ? decodeApproveHash(data as Hex) : null), [data, exec]);
  const created = useMemo(
    () => (data && !exec && !approved ? decodeSafeCreation(to, data as Hex) : null),
    [to, data, exec, approved]
  );
  if (!isAddress(to, { strict: false })) return null;
  const safe = getAddress(to);

  if (created) {
    return (
      <SafeCreationView
        creation={created.creation}
        warnings={created.warnings}
        data={data as Hex}
        chainId={chainId}
        account={account}
        apiKey={apiKey}
        mainnetRpcUrl={mainnetRpcUrl}
        nativeSymbol={nativeSymbol}
      />
    );
  }
  if (exec) {
    return (
      <SafeTxView
        chainId={chainId}
        safe={safe}
        tx={exec.tx}
        apiKey={apiKey}
        mainnetRpcUrl={mainnetRpcUrl}
        nativeSymbol={nativeSymbol}
        safeInfo={safeInfo}
      />
    );
  }
  if (approved) {
    return <ApproveHashNotice safe={safe} hash={approved} chainId={chainId} apiKey={apiKey} safeInfo={safeInfo} />;
  }
  return null;
}

/**
 * An `approveHash` call: which Safe transaction it approves, and that the request carries only
 * its hash. The address is checked as a Safe here when the host didn't read it, as for a call
 * in a batch, so a contract that only takes `approveHash` calldata is never called a Safe
 * unchecked.
 */
/**
 * How the address is named: a Safe only once it is known to be one, a contract once it is known
 * not to be, and a plain address while that isn't known, being read or unreadable.
 */
function partyLabel(read: SafeRead): string {
  if (isKnownSafe(read)) return 'Safe';
  return read.status === 'notSafe' ? 'Contract' : 'Address';
}

function ApproveHashNotice({
  safe,
  hash,
  chainId,
  apiKey,
  safeInfo: hostRead,
}: {
  safe: Address;
  hash: Hex;
  chainId: number;
  apiKey?: string;
  safeInfo?: SafeRead;
}) {
  const ownRead = useSafeRead(hostRead ? undefined : safe, chainId, apiKey);
  const read = hostRead ?? ownRead;
  const identityWarning = safeIdentityWarning(safe, read);
  // It is called a Safe only once it is known to be one; until then, or when it isn't, it is the
  // address the call goes to.
  const target = isKnownSafe(read) ? `Safe transaction ${hash} on Safe ${safe}` : `transaction ${hash} on ${safe}`;
  return (
    <WarningNotice
      messages={[
        ...(read.status === 'loading' ? ['Reading the Safe…'] : []),
        ...(identityWarning ? [identityWarning] : []),
        `This approves ${target}. The request carries only its hash, so this screen can't show what that transaction does. Check it in the Safe app or with the owner who proposed it before you approve.`,
      ]}
    />
  );
}

/** One call the Safe makes: a settings change in words, or the decoded call and its target. */
function SafeActionCall({
  safe,
  call,
  index,
  chainId,
  apiKey,
  mainnetRpcUrl,
  nativeSymbol,
}: {
  safe: Address;
  call: SafeCall;
  /** Its position in a batch; absent for a single call. */
  index?: number;
  chainId: number;
  apiKey?: string;
  mainnetRpcUrl: string;
  nativeSymbol: string;
}) {
  const toSelf = call.to.toLowerCase() === safe.toLowerCase();
  const hasData = call.data !== '0x';
  const decode = useDecodedCalldata(toSelf ? undefined : call.to, hasData ? call.data : undefined, chainId, apiKey);
  const target = useAddressIdentity(call.to, chainId, { mainnetRpcUrl, apiKey, include: NAME_SOURCES });
  // A delegatecall runs the code in the Safe's own storage, so it grants no allowance on the token.
  const flag = call.operation === 0 ? allowanceFlag({ to: call.to, data: call.data }) : null;
  const value = call.value > 0n ? `${groupNumber(formatEther(call.value))} ${nativeSymbol}` : null;
  const [titleLine, ...detailLines]: SettingsChangePart[][] = toSelf
    ? settingsChangeLines(describeSafeSelfCall(call, { inBatch: index !== undefined }))
    : [[callLabel(decode, hasData ? 'Contract call' : value ? `Send ${value}` : 'Call')]];

  return (
    <div className="border-border rounded-box flex flex-col gap-2 border p-3">
      <span className="text-foreground text-value break-words">
        {index !== undefined && <span className="text-muted-foreground mr-1.5 font-mono">{index + 1}.</span>}
        <ChangeLine parts={titleLine} />
      </span>
      {detailLines.map((line, i) => (
        <span key={i} className="text-muted-foreground text-body-sm break-words">
          <ChangeLine parts={line} />
        </span>
      ))}
      {!toSelf && (
        <PartyRow
          label="Interacting with"
          value={target?.label || formatAddress(call.to)}
          address={call.to}
          avatarUrl={target?.ensAvatar ?? undefined}
        />
      )}
      {value && !toSelf && <span className="text-muted-foreground text-body-sm font-mono">Sends {value}</span>}
      {hasData && !toSelf && (
        <DecodedCalldataView
          to={call.to}
          data={call.data}
          chainId={chainId}
          apiKey={apiKey}
          mainnetRpcUrl={mainnetRpcUrl}
          decode={decode}
          allowanceFlag={flag}
        />
      )}
    </div>
  );
}

/** A line of words and addresses; each address short, with a button to copy it in full. */
function ChangeLine({ parts }: { parts: SettingsChangePart[] }) {
  return (
    <>
      {parts.map((part, i) =>
        typeof part === 'string' ? (
          <span key={i}>{part}</span>
        ) : (
          <span key={i} className="inline-flex items-center gap-1 align-middle font-mono" title={part.address}>
            {formatAddress(part.address)}
            <CopyButton value={part.address} size={12} resetAfterMs={1500} label="Copy address" />
          </span>
        )
      )}
    </>
  );
}

/** The refund token's symbol and decimals, read from the token, when the Safe pays a refund. */
function useRefundUnit(
  warnings: ReturnType<typeof analyzeSafeTx>['warnings'],
  chainId: number,
  apiKey: string | undefined,
  nativeSymbol: string
): RefundTokenUnit {
  const refund = warnings.find((w) => w.kind === 'refund');
  const token = refund?.kind === 'refund' ? refund.refund.token : undefined;
  const [unit, setUnit] = useState<RefundTokenUnit>({});

  useEffect(() => {
    if (!token) return;
    if (token === 'native') {
      setUnit({ symbol: nativeSymbol, decimals: 18 });
      return;
    }
    let cancelled = false;
    setUnit({});
    createTokenResolver(
      chainId,
      apiKey
    )(token)
      // The symbol is whatever the contract returns, so it is cleaned like any untrusted label.
      .then(
        (info) =>
          !cancelled && setUnit(info ? { symbol: sanitizeDisplayName(info.symbol, 16), decimals: info.decimals } : {})
      )
      .catch(() => !cancelled && setUnit({}));
    return () => {
      cancelled = true;
    };
  }, [token, chainId, apiKey, nativeSymbol]);

  return unit;
}
