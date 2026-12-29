'use client';

import { Code, TriangleAlert } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { AccordionContent, AccordionItem, AccordionTrigger } from '../ui/accordion';
import { CopyButton } from '../CopyButton';
import { Eyebrow, PartyRow, Row, ValueAmount } from '../primitives';
import { useAddressIdentity, type IdentitySource } from '../../hooks/useAddressIdentities';
import { useDecodedCalldata, type DecodeResult } from '../../hooks/useDecodedCalldata';
import { formatNativeValue } from '../../utils/displayFormat';
import type { AllowanceFlag } from '../../utils/allowances';
import { AllowanceFlagText, DecodedCalldataView, callLabel, readableFlag } from './DecodedCalldata';
import { PROVIDER_NAME, type Detail } from '../../utils/bridgeCalls/transfer';
import { PROVIDER_LOGO } from '../../utils/bridgeCalls/providerLogo';
import type { BridgeProvider } from '../../utils/bridgeCalls/view';
import type { TransactionData } from './types';

/**
 * Label for a step we couldn't decode. Only a value-bearing call with no calldata is a plain
 * native transfer — the absence of calldata alone doesn't make one, so an empty call stays
 * "Call N" rather than claiming to move funds.
 */
export function stepFallbackLabel(index: number, hasData: boolean, value: string | null): string {
  return !hasData && value ? 'Transfer' : `Call ${index + 1}`;
}

/** Who a call goes to reads by name only: ENS, else the clear-signing name. Token reads would show nothing here. */
export const NAME_SOURCES: readonly IdentitySource[] = ['ens', 'clearSigning'];

interface DecodeContext {
  chainId: number;
  apiKey?: string;
  mainnetRpcUrl: string;
}

interface StepOverride {
  unreadable?: boolean;
}

/** The provider that carries a swap the screen read, under the amounts: small, since the owner does not pick it. */
export function ProviderLine({ provider }: { provider: BridgeProvider }) {
  return (
    <p data-bridge-provider className="text-muted-foreground text-body-xs flex items-center gap-1.5">
      <img src={PROVIDER_LOGO[provider]} alt="" className="size-3.5 flex-none rounded-full" />
      via {PROVIDER_NAME[provider]}
    </p>
  );
}

/** Marks an unreadable step in its header. The header icon carries the words. */
function UnreadableMark({ show }: { show: boolean }) {
  if (!show) return null;
  return (
    <TriangleAlert
      aria-label="Unreadable call"
      role="img"
      className="text-destructive size-3.5 flex-none"
      strokeWidth={2}
    />
  );
}

/** An unlimited allowance stays in sight on a folded call: the header carries its flag until it opens. */
const HeaderFlag = ({ flag }: { flag: AllowanceFlag | null }) =>
  flag ? (
    <span className="ml-auto group-data-[state=open]:hidden">
      <AllowanceFlagText flag={flag} />
    </span>
  ) : null;

/** The single-transaction calldata card, folded behind the decoded call name. */
export function SingleCallData({
  to,
  data,
  decode,
  allowanceFlag,
  unreadable,
  ...ctx
}: DecodeContext &
  StepOverride & { to: string; data: string; decode: DecodeResult; allowanceFlag: AllowanceFlag | null }) {
  const flag = readableFlag(decode, allowanceFlag);
  return (
    <AccordionItem value="calldata" className="border-border rounded-box overflow-hidden border">
      <AccordionTrigger className="group items-center p-3 hover:no-underline">
        <span className="flex min-w-0 items-center gap-3">
          <span className="border-border bg-secondary rounded-chip flex size-7 flex-none items-center justify-center border">
            <Code className="text-muted-foreground size-3.5" strokeWidth={1.5} />
          </span>
          <span className="flex min-w-0 flex-col items-start">
            <Eyebrow>Calldata</Eyebrow>
            <span className="mt-1 flex min-w-0 items-center gap-1.5">
              <span className="text-foreground text-value truncate">{callLabel(decode, 'Contract call')}</span>
              <UnreadableMark show={!!unreadable} />
            </span>
          </span>
        </span>
        <HeaderFlag flag={flag} />
      </AccordionTrigger>
      <AccordionContent className="px-3 pb-3">
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-end">
            <CopyButton value={data} label="Copy calldata" />
          </div>
          <DecodedCalldataView to={to} data={data} decode={decode} allowanceFlag={flag} {...ctx} />
        </div>
      </AccordionContent>
    </AccordionItem>
  );
}

/** One numbered batch step, headed by its decoded action name. */
export function BatchStep({
  transaction,
  index,
  nativeSymbol,
  nativeTokenPrice,
  allowanceFlag,
  unreadable,
  ...ctx
}: Omit<DecodeContext, 'chainId'> &
  StepOverride & {
    transaction: TransactionData;
    index: number;
    nativeSymbol: string;
    nativeTokenPrice: number;
    allowanceFlag: AllowanceFlag | null;
  }) {
  const decode = useDecodedCalldata(transaction.to, transaction.data, transaction.chainId, ctx.apiKey);
  const flag = readableFlag(decode, allowanceFlag);
  const target = useAddressIdentity(transaction.to, transaction.chainId, {
    mainnetRpcUrl: ctx.mainnetRpcUrl,
    apiKey: ctx.apiKey,
    include: NAME_SOURCES,
  });
  const value = formatNativeValue(transaction.value);
  const hasData = !!transaction.data && transaction.data !== '0x';

  return (
    <AccordionItem value={`transaction-${index}`} className="border-border rounded-box overflow-hidden border">
      <AccordionTrigger className="group items-center p-3 hover:no-underline">
        <span className="flex min-w-0 items-center gap-2">
          <span className="bg-secondary text-foreground text-body-xs flex size-5 flex-none items-center justify-center rounded-full font-semibold">
            {index + 1}
          </span>
          <span className="text-foreground text-value truncate">
            {callLabel(decode, transaction.action ?? stepFallbackLabel(index, hasData, value))}
          </span>
          <UnreadableMark show={!!unreadable} />
          {/* Native value in the header, so a collapsed step still shows what it moves.
              Token amounts live in the calldata, so they only appear once expanded. */}
          {value && (
            <span className="text-muted-foreground text-body-sm flex-none font-mono">
              {value} {nativeSymbol}
            </span>
          )}
        </span>
        <HeaderFlag flag={flag} />
      </AccordionTrigger>
      <AccordionContent className="px-3 pb-3">
        <div className="flex flex-col gap-3">
          <div className="border-border rounded-box border p-3">
            <PartyRow
              label="Interacting with"
              value={target?.label ?? ''}
              address={transaction.to}
              avatarUrl={target?.ensAvatar ?? undefined}
            />
          </div>

          {value && (
            <Row label="Value">
              <ValueAmount
                amount={value}
                symbol={nativeSymbol}
                price={nativeTokenPrice}
                className="text-foreground text-value font-mono font-semibold"
              />
            </Row>
          )}

          {hasData && (
            <div className="border-border rounded-box flex flex-col gap-2 border p-3">
              <div className="flex items-center justify-between">
                <Eyebrow>Data</Eyebrow>
                <CopyButton value={transaction.data ?? ''} label="Copy calldata" />
              </div>
              <DecodedCalldataView
                to={transaction.to}
                data={transaction.data as string}
                chainId={transaction.chainId}
                decode={decode}
                allowanceFlag={flag}
                {...ctx}
              />
            </div>
          )}
        </div>
      </AccordionContent>
    </AccordionItem>
  );
}

export function BridgeDetails({ details }: { details: readonly Detail[] }) {
  return (
    <AccordionItem value="details" className="border-border rounded-box overflow-hidden border">
      <AccordionTrigger className="items-center p-3 hover:no-underline">
        <span className="text-foreground text-heading">Details</span>
      </AccordionTrigger>
      <AccordionContent className="px-3 pb-3">
        <dl className="divide-border/40 flex flex-col divide-y">
          {details.map(({ label, value, copy, note }, at) => (
            <div key={at} className="flex items-baseline justify-between gap-3 py-2 first:pt-0 last:pb-0">
              <dt className="text-muted-foreground text-body-sm flex-none font-medium">{label}</dt>
              <dd className="text-foreground text-body-sm flex min-w-0 items-start justify-end gap-1.5 text-right font-mono">
                <span className="[overflow-wrap:anywhere]">
                  {value}
                  {note && <span className="text-muted-foreground text-body-xs block font-sans">{note}</span>}
                </span>
                {copy && <CopyButton value={copy} size={12} label={`Copy ${label.toLowerCase()}`} />}
              </dd>
            </div>
          ))}
        </dl>
      </AccordionContent>
    </AccordionItem>
  );
}

/** One small line per notice, so a bridge batch keeps its send and receive in view. */
export function BridgeNotices({ messages }: { messages: readonly string[] }) {
  if (messages.length === 0) return null;
  return (
    <div role="alert" className="flex flex-col gap-1">
      {messages.map((message) => (
        <p
          key={message}
          className="text-foreground text-body-sm border-warning flex items-start gap-1.5 border-l-2 pl-2 [overflow-wrap:anywhere]"
        >
          <TriangleAlert className="text-warning mt-0.5 size-3 flex-none" strokeWidth={2} />
          {message}
        </p>
      ))}
    </div>
  );
}

/** A small warning icon in the header. Tap it for what the screen could not read. */
export function BridgeAlerts({ messages }: { messages: readonly string[] }) {
  if (messages.length === 0) return null;
  return (
    <>
      <Popover>
        <PopoverTrigger asChild>
          {/* p-1 -m-1 grows the tap area without moving the icon. */}
          <button
            type="button"
            aria-label={messages.join(' ')}
            className="text-destructive -m-1 flex-none cursor-pointer border-0 bg-transparent p-1"
          >
            <TriangleAlert className="size-5 -translate-y-px" strokeWidth={2} />
          </button>
        </PopoverTrigger>
        <PopoverContent side="bottom" align="start" className="text-body-sm w-64 p-3">
          {messages.map((message) => (
            <p key={message}>{message}</p>
          ))}
        </PopoverContent>
      </Popover>
      <span role="status" className="sr-only">
        {messages.join(' ')}
      </span>
    </>
  );
}
