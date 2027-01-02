'use client';

import { useState } from 'react';
import { Info, ShieldCheck, TriangleAlert } from 'lucide-react';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '../ui/accordion';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { AccountAvatar } from '../AccountAvatar';
import { TokenIcon } from '../TokenIcon';
import { Skeleton } from '../ui/skeleton';
import { CopyButton } from '../CopyButton';
import { Eyebrow } from '../primitives';
import { isNativeToken } from '../../utils/tokenBalance';
import { isWildcard } from '../../utils/permissionExecution';
import { getDisplayAddress } from '../../utils';
import { formatAddress } from '../../utils/formatAddress';
import { currentContracts } from '../../utils/bridgeCalls/load';
import { pinnedToken } from '../../utils/bridgeCalls/view';
import { cleanSymbol } from '../../utils/tokenSymbol';
import type { AddressIdentity } from '../../hooks/useAddressIdentities';
import { isLongSpendAmount } from '../../utils/displayFormat';
import { hasChecker } from './calls';
import type { CallPermission, CheckerView, SpendPermission, SpenderPrefundDisplay } from './types';
import type { RuleSentence } from '../../utils/ruleText';

export { isWildcard };

/**
 * The allowance period as a rate suffix, so it reads on one line with the amount:
 * "1 Day" → "/day", "4 Days" → "/4 days". "Forever" has no period to qualify.
 */
export function spendRate(duration?: string): string {
  const value = duration?.trim();
  if (!value || /^forever$/i.test(value)) return '';
  const match = /^(\d+)\s+(.+)$/.exec(value);
  if (!match) return `/${value.toLowerCase()}`;
  const [, count, unit] = match;
  return count === '1' ? `/${unit.toLowerCase()}` : `/${count} ${unit.toLowerCase()}`;
}

/** Amber badge pinned to an avatar, marking an unrestricted scope. */
function WarnBadge() {
  return (
    <span className="ring-popover bg-warning absolute -bottom-0.5 -right-0.5 flex size-3 items-center justify-center rounded-full ring-2">
      <TriangleAlert className="text-warning-foreground size-2" strokeWidth={3} />
    </span>
  );
}

/** A section label with its count, sitting above the card it describes. */
function SectionHeading({ label, count }: { label: string; count: number }) {
  return (
    <div className="flex items-baseline gap-1.5 pl-3">
      <Eyebrow>{label}</Eyebrow>
      <span className="text-muted-foreground text-code font-mono font-medium">{count}</span>
    </div>
  );
}

/**
 * One spend limit: token identity on the left, allowance and its rate on one line at the right.
 * A `title` takes the token's place on the left, and the token's name moves next to the amount.
 */
function SpendRow({
  spend,
  title,
  details = [],
  chainId,
  nativeSymbol,
  isLoading,
}: {
  spend: SpendPermission;
  title?: string;
  details?: string[];
  chainId?: number;
  nativeSymbol: string;
  isLoading?: boolean;
}) {
  const isNative = isNativeToken(spend.tokenAddress);
  // Beside the amount there is no room to cut a long symbol short, so the address stands in for it.
  const symbol = isNative ? nativeSymbol : title ? cleanSymbol(spend.token) : spend.token;
  const tokenName = symbol || getDisplayAddress(undefined, spend.tokenAddress);
  const rate = spendRate(spend.duration);

  // A raw base-units allowance runs to tens of digits (a max-uint cap is 78), which no dialog width
  // holds. Every digit is kept — a spend cap must not be abbreviated — so instead the figure drops
  // to its own line and steps down a size (`text-heading` → `text-body-sm`). Threshold is where the
  // value stops fitting beside the token identity at the larger of those two sizes.
  //
  // The line break is `shrink-0` inside a wrapping row: rather than compress, the amount block
  // moves down, where it has the full card width for `break-all` to work with.
  const isLongAmount = isLongSpendAmount(spend.amount);

  return (
    <div className="border-border/40 flex flex-wrap items-center gap-x-2 gap-y-1 border-t px-3 py-2 first:border-t-0">
      <span className="size-token relative inline-flex flex-none items-center justify-center">
        <TokenIcon
          chainId={chainId}
          address={spend.tokenAddress}
          symbol={symbol}
          className="size-token flex-none rounded-full"
        />
        {/* A spend token that won't answer decimals() is either not an ERC-20 or deliberately
            opaque — worth the same warning tone as an unbounded scope. */}
        {!isLoading && spend.decimalsUnknown && <WarnBadge />}
      </span>
      {isLoading ? (
        <Skeleton className="bg-muted rounded-xs h-3.5 w-16 flex-1" />
      ) : (
        <span className="flex min-w-0 flex-1 flex-col items-start">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="text-foreground text-value truncate font-semibold">{title ?? tokenName}</span>
            {!title && !isNative && <CopyButton value={spend.tokenAddress} size={11} label="Copy token address" />}
          </span>
          {spend.decimalsUnknown && <span className="text-code text-warning mt-1 font-mono">decimals unknown</span>}
        </span>
      )}
      {isLoading ? (
        <Skeleton className="bg-muted rounded-xs h-4 w-20 flex-none" />
      ) : (
        <span
          className={`ml-auto flex max-w-full shrink-0 items-baseline gap-1 ${isLongAmount ? 'flex-wrap justify-end' : ''}`}
        >
          <span
            className={`text-foreground ${
              isLongAmount ? 'text-body-sm min-w-0 break-all font-semibold' : 'text-heading'
            }`}
          >
            {spend.amount}
          </span>
          {spend.decimalsUnknown && <span className="text-muted-foreground text-code font-mono">base units</span>}
          {title && <span className="text-muted-foreground text-code font-mono">{tokenName}</span>}
          {rate && <span className="text-muted-foreground text-code font-mono">{rate}</span>}
          {/* A fiat figure derived from an unknown denomination would be wrong by the same factor. */}
          {spend.amountUsd && !spend.decimalsUnknown && (
            <span className="text-muted-foreground text-code ml-1 font-mono">${spend.amountUsd}</span>
          )}
        </span>
      )}
      {details.map((detail) => (
        <p key={detail} className="text-muted-foreground text-body-sm basis-full">
          {detail}
        </p>
      ))}
    </div>
  );
}

/**
 * The transfer a grant sends to the spender on top of the permission. Its own section rather
 * than a spend row: a limit is something the spender may do later, this leaves the account the
 * moment the grant lands, and revoking the permission does not bring it back.
 */
export function SpenderPrefundNotice({
  prefund,
  isLoading,
}: {
  prefund?: SpenderPrefundDisplay | null;
  isLoading?: boolean;
}) {
  if (isLoading) {
    return (
      <div className="flex flex-col gap-2">
        <div className="pl-3">
          <Eyebrow>Sent now</Eyebrow>
        </div>
        <div className="border-warning/40 bg-warning/10 rounded-box border px-3 py-2">
          <Skeleton className="bg-muted rounded-xs h-3.5 w-32" />
        </div>
      </div>
    );
  }
  if (!prefund) return null;

  if (prefund.kind === 'below-one-operation') {
    return (
      <p className="text-muted-foreground text-body-sm">
        The spender won&apos;t be funded: this limit is below one transaction&apos;s fee ({prefund.operationCost}{' '}
        {prefund.symbol}).
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="pl-3">
        <Eyebrow>Sent now</Eyebrow>
      </div>
      <div className="border-warning/40 bg-warning/10 rounded-box flex flex-col gap-1 border px-3 py-2">
        <span className="text-warning text-value flex items-center gap-1.5 break-all font-semibold">
          <TriangleAlert className="size-3.5 flex-none" strokeWidth={2} />
          {prefund.amount} {prefund.symbol}
        </span>
        <span className="text-muted-foreground text-body-sm">
          So the spender can pay fees for its first transactions. It leaves your account immediately, and revoking the
          permission doesn&apos;t return it.
        </span>
      </div>
    </div>
  );
}

/**
 * The one token a swap under this permission may buy. The request names it and the server that
 * asked holds every swap to it, so the screen says it is not an onchain limit. A token outside the
 * pinned table is named by its own `symbol()` and marked unverified.
 */
// The router entries a swap grant names: Slipstream's `exactInputSingle` and its kin, and Uniswap's
// SwapRouter02 `multicall(deadline, data)`, which wraps the swap so the router checks the deadline.
const SWAP_FUNCTION = /^(exactInput|exactOutput|swap)/i;
const DEADLINE_MULTICALL = 'multicall(uint256,bytes[])';

export function isSwapCall(call: CallPermission): boolean {
  return SWAP_FUNCTION.test(call.functionSignature) || call.functionSignature === DEADLINE_MULTICALL;
}

export function SwapDestinationNotice({
  address,
  chainId,
  chainName,
  tokenMeta,
}: {
  address: string;
  chainId?: number;
  chainName: string;
  tokenMeta?: Record<string, { symbol: string }>;
}) {
  const pinned = chainId === undefined ? undefined : pinnedToken(currentContracts(), chainId, address);
  const metaKey = Object.keys(tokenMeta ?? {}).find((key) => key.toLowerCase() === address.toLowerCase());
  const symbol = pinned?.symbol ?? (metaKey ? cleanSymbol(tokenMeta![metaKey].symbol) : undefined);
  const short = formatAddress(address);
  return (
    <div className="flex flex-col gap-2">
      <div className="pl-3">
        <Eyebrow>Swap token</Eyebrow>
      </div>
      <div className="border-border rounded-box flex flex-col gap-1 border px-3 py-2">
        <span className="text-foreground text-value break-all font-semibold">
          Swaps only into {symbol ? `${symbol} (${short}, ${chainName})` : `${short} (${chainName})`}
        </span>
        {!pinned && (
          <span className="text-warning text-body-sm flex items-center gap-1.5">
            <TriangleAlert className="size-3.5 flex-none" strokeWidth={2} />
            Unverified token: {symbol ? 'its name is what the token contract reports' : 'its name could not be read'}.
          </span>
        )}
        <span className="text-muted-foreground text-body-sm">The app that asked enforces this, not the chain.</span>
      </div>
    </div>
  );
}

export function SpendLimits({
  spends,
  feeRefill,
  chainId,
  nativeSymbol,
  isLoading,
}: {
  spends: SpendPermission[];
  feeRefill?: SpendPermission;
  chainId?: number;
  nativeSymbol: string;
  isLoading?: boolean;
}) {
  return (
    <div className="flex flex-col gap-2">
      <SectionHeading label="Spend limit" count={spends.length + (feeRefill ? 1 : 0)} />
      <div className="border-border rounded-box overflow-hidden border">
        {spends.map((spend, i) => (
          <SpendRow key={i} spend={spend} chainId={chainId} nativeSymbol={nativeSymbol} isLoading={isLoading} />
        ))}
        {feeRefill && (
          <SpendRow
            spend={feeRefill}
            title="Future network fees"
            details={[
              'Separate limit, only to the spender above, until the same end date.',
              'Stays active if you revoke the permission above.',
            ]}
            chainId={chainId}
            nativeSymbol={nativeSymbol}
            isLoading={isLoading}
          />
        )}
      </div>
    </div>
  );
}

export interface CallGroup {
  target: string;
  calls: CallPermission[];
}

export { hasChecker };

const CHECKER_INFO =
  "Before each call to this function, this contract checks it and can block it. It can't allow anything extra.";

// The app's own note can say anything; the rule is what the chain checks, so the screen says which wins.
const RULE_INFO =
  "Checked onchain before every call to this function: a call that doesn't meet this rule is refused, whatever the app's note says. It can't allow anything extra.";

const CUSTOM_CHECK_INFO =
  "JAW can't read what this contract allows. It runs before each call to this function and can block it.";

/** An explanation behind an info icon, on a button so a keyboard or screen reader can reach it. */
function InfoTip({ text }: { text: string }) {
  return (
    <TooltipProvider delayDuration={0}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button type="button" aria-label={text} className="flex-none cursor-help">
            <Info className="size-3" aria-hidden />
          </button>
        </TooltipTrigger>
        <TooltipContent side="top">
          <p>{text}</p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/**
 * The checker behind a rule or a blocking line, with what it does, in a popover the info icon opens.
 * A tap or a key opens it, so the checker's address can be read and copied on a phone too, and the
 * copy button sits next to the address it copies.
 */
function CheckerInfo({ checker, text }: { checker: string; text: string }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" aria-label="About this check" className="text-muted-foreground flex-none cursor-help">
          <Info className="size-3" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" className="text-body-xs flex flex-col gap-2 p-3">
        <p>{text}</p>
        <span className="flex items-start gap-1.5">
          <span className="text-muted-foreground flex-none">Checker</span>
          <span className="min-w-0 break-all font-mono">{checker}</span>
          <CopyButton value={checker} size={11} label="Copy checker address" />
        </span>
      </PopoverContent>
    </Popover>
  );
}

/**
 * An address a rule names: tap it to see it whole, and copy it with the button beside it. Each
 * address has its own, so what is copied is the address it sits next to.
 */
function RuleAddress({ address, truncateAddress }: { address: string; truncateAddress: (address: string) => string }) {
  const [whole, setWhole] = useState(false);
  return (
    <span className="inline-flex max-w-full items-center gap-1 align-bottom">
      <button
        type="button"
        onClick={() => setWhole((open) => !open)}
        aria-expanded={whole}
        aria-label={whole ? `Shorten address ${address}` : `Show full address ${address}`}
        className="text-foreground min-w-0 break-all text-left font-mono underline decoration-dotted underline-offset-2"
      >
        {whole ? address : truncateAddress(address)}
      </button>
      <CopyButton value={address} size={11} label={`Copy address ${address}`} />
    </span>
  );
}

/** A sentence of a rule: text, addresses drawn as addresses, and the granting wallet. */
function Sentence({ parts, truncateAddress }: { parts: RuleSentence; truncateAddress: (address: string) => string }) {
  return (
    <>
      {parts.map((part, i) =>
        typeof part === 'string' ? (
          <span key={i}>{part}</span>
        ) : 'address' in part ? (
          <RuleAddress key={i} address={part.address} truncateAddress={truncateAddress} />
        ) : (
          <span key={i} className="text-foreground font-medium">
            this wallet
          </span>
        )
      )}
    </>
  );
}

/**
 * A line under a call, muted or, for something the owner should weigh, in amber with a warning sign.
 * `note` marks a muted line that explains rather than checks. `rule` is a rule the chain enforces,
 * the limit that matters most on the call, so it reads like the function it guards, not as a hint.
 */
function GuardLine({
  warn,
  note,
  rule,
  children,
}: {
  warn?: boolean;
  note?: boolean;
  rule?: boolean;
  children: React.ReactNode;
}) {
  const tone = warn
    ? 'text-warning font-medium text-body-xs'
    : rule
      ? 'text-foreground text-body-sm'
      : 'text-muted-foreground text-body-xs';
  return (
    <span className={`${tone} flex items-center gap-1.5 pl-3`}>
      {warn ? (
        <TriangleAlert className="size-3 flex-none" strokeWidth={2.4} />
      ) : note ? (
        <Info className="size-3 flex-none" strokeWidth={2.4} />
      ) : (
        <ShieldCheck className="size-3 flex-none" strokeWidth={2.4} />
      )}
      {children}
    </span>
  );
}

/**
 * The checker that has to approve each call to a function. Until the screen has read it, its
 * address, and a name it is known by when there is one: the SDK never shows a description the
 * checker gives of itself. Once read, a CallRules rule in words where the address was, with its
 * warnings in amber; or, in amber like "Any function", a rule that can never pass or a check the
 * screen can't state. None of them blocks the grant, and the address stays one copy away.
 */
function CheckerLine({
  checker,
  view,
  name,
  truncateAddress,
}: {
  checker: string;
  view?: CheckerView;
  name?: string;
  truncateAddress: (address: string) => string;
}) {
  const copy = <CopyButton value={checker} size={11} label="Copy checker address" />;
  if (!view) {
    return (
      <GuardLine>
        <span className="min-w-0">
          Checked by {name && <span className="text-foreground font-medium">{name} </span>}
          <span className="font-mono">{truncateAddress(checker)}</span>
        </span>
        <InfoTip text={CHECKER_INFO} />
        {copy}
      </GuardLine>
    );
  }
  if (view.tone === 'custom') {
    return (
      <GuardLine warn>
        <span className="min-w-0">
          Custom check <span className="font-mono">{truncateAddress(checker)}</span>
        </span>
        <InfoTip text={CUSTOM_CHECK_INFO} />
        {copy}
      </GuardLine>
    );
  }
  if (view.tone === 'blocks') {
    return (
      <GuardLine warn>
        <span className="min-w-0">Blocks every call to this function</span>
        <CheckerInfo checker={checker} text={`${view.reason}.`} />
      </GuardLine>
    );
  }

  const either = view.groups.length > 1;
  return (
    <span className="flex flex-col gap-0.5" data-testid="call-rule">
      {view.groups.map((group, g) => (
        <GuardLine key={g} rule>
          <span className="min-w-0">
            {either && (g === 0 ? 'Either: ' : 'Or: ')}
            {group.map((sentence, i) => (
              <span key={i}>
                {i > 0 && (either ? '; ' : '. ')}
                <Sentence parts={sentence} truncateAddress={truncateAddress} />
              </span>
            ))}
          </span>
          {g === 0 && <CheckerInfo checker={checker} text={RULE_INFO} />}
        </GuardLine>
      ))}
      {view.warnings.map((warning, i) => (
        <GuardLine key={`w${i}`} warn>
          <span className="min-w-0">{warning}</span>
        </GuardLine>
      ))}
      {view.notes.map((note, i) => (
        <GuardLine key={`n${i}`} note>
          <span className="min-w-0">{note}</span>
        </GuardLine>
      ))}
    </span>
  );
}

/**
 * The one function an entry for any function is narrowed to by its CallRules rule, or undefined.
 * Such an entry allows no more than that function, so the screen shows it as that function.
 */
function narrowedFunction(
  call: CallPermission,
  checkerRuleOf?: (call: CallPermission) => CheckerView | undefined
): string | undefined {
  if (!isWildcard(call.selector) || !hasChecker(call)) return undefined;
  const view = checkerRuleOf?.(call);
  return view?.tone === 'rule' ? view.narrowsTo : undefined;
}

/** One allowed function, and the checker that guards it when there is one. */
export function CallRow({
  call,
  truncateAddress,
  checkerNameOf,
  checkerRuleOf,
}: {
  call: CallPermission;
  truncateAddress: (address: string) => string;
  checkerNameOf?: (address: string) => string | undefined;
  checkerRuleOf?: (call: CallPermission) => CheckerView | undefined;
}) {
  const narrowed = narrowedFunction(call, checkerRuleOf);
  return (
    <li className="flex flex-col gap-1">
      {isWildcard(call.selector) && !narrowed ? (
        <span className="text-body-sm text-warning flex items-center gap-1.5 font-semibold">
          <TriangleAlert className="size-3 flex-none" strokeWidth={2.4} />
          Any function
        </span>
      ) : (
        <span className="text-foreground text-body-sm flex gap-1.5 font-mono">
          <span aria-hidden className="text-muted-foreground flex-none">
            •
          </span>
          <span className="min-w-0 break-all">{narrowed ?? (call.functionSignature || call.selector)}</span>
        </span>
      )}
      {hasChecker(call) && (
        <CheckerLine
          checker={call.checker}
          view={checkerRuleOf?.(call)}
          name={checkerNameOf?.(call.checker)}
          truncateAddress={truncateAddress}
        />
      )}
    </li>
  );
}

/** Group the flat call list by contract, preserving first-seen order. */
export function groupCallsByTarget(calls: CallPermission[]): CallGroup[] {
  const groups = new Map<string, CallGroup>();
  for (const call of calls) {
    const key = call.target?.toLowerCase() ?? '';
    const existing = groups.get(key);
    if (existing) existing.calls.push(call);
    else groups.set(key, { target: call.target, calls: [call] });
  }
  return [...groups.values()];
}

/**
 * One contract the spender may call, with its functions behind a nested disclosure. The contract
 * identity — ENS name and avatar where resolved — sits on the collapsed row, because that is what
 * decides whether the grant is safe.
 */
function ContractGroup({
  group,
  resolvedName,
  avatarUrl,
  truncateAddress,
  checkerNameOf,
  checkerRuleOf,
  tokenSymbol,
  chainId,
}: {
  group: CallGroup;
  resolvedName?: string;
  avatarUrl?: string;
  truncateAddress: (address: string) => string;
  checkerNameOf?: (address: string) => string | undefined;
  checkerRuleOf?: (call: CallPermission) => CheckerView | undefined;
  /** Set when the target is a known token — it then reads like the spend rows. */
  tokenSymbol?: string;
  chainId?: number;
}) {
  const anyTarget = isWildcard(group.target);
  // An entry for any function that its rule narrows to one is no wider than that function.
  const anyFunction = group.calls.some((c) => isWildcard(c.selector) && !narrowedFunction(c, checkerRuleOf));
  const fnMeta = anyFunction
    ? 'Any function'
    : `${group.calls.length} ${group.calls.length === 1 ? 'function' : 'functions'}`;

  return (
    <AccordionItem value={group.target} className="border-border/40 border-t first:border-t-0">
      <AccordionTrigger className="items-center px-3 py-2 hover:no-underline">
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span className="size-token relative inline-flex flex-none items-center justify-center">
            {tokenSymbol ? (
              <TokenIcon
                chainId={chainId}
                address={group.target}
                symbol={tokenSymbol}
                className="size-token flex-none rounded-full"
                fallback={
                  <AccountAvatar
                    seed={group.target}
                    avatarUrl={avatarUrl}
                    size={24}
                    className="rounded-chip size-token flex-none"
                  />
                }
              />
            ) : (
              <AccountAvatar
                seed={group.target}
                avatarUrl={avatarUrl}
                size={24}
                className="rounded-chip size-token flex-none"
              />
            )}
            {(anyTarget || anyFunction) && <WarnBadge />}
          </span>
          <span className="flex min-w-0 flex-1 flex-col items-start">
            {anyTarget ? (
              <span className="text-body-sm text-warning truncate font-semibold">Any contract</span>
            ) : tokenSymbol || resolvedName ? (
              <>
                <span className="text-foreground text-body-sm truncate font-medium">{tokenSymbol ?? resolvedName}</span>
                <span className="text-muted-foreground text-code mt-1 font-mono">{truncateAddress(group.target)}</span>
              </>
            ) : (
              <span className="text-foreground text-body-xs truncate font-mono font-medium">
                {truncateAddress(group.target)}
              </span>
            )}
          </span>
          <span className={`text-code flex-none font-mono ${anyFunction ? 'text-warning' : 'text-muted-foreground'}`}>
            {fnMeta}
          </span>
        </span>
      </AccordionTrigger>
      <AccordionContent className="px-3 pb-3">
        <div className="flex flex-col gap-1.5">
          {!anyTarget && (
            <div className="flex items-center gap-1.5">
              <span className="text-muted-foreground text-code min-w-0 break-all font-mono">{group.target}</span>
              <CopyButton value={group.target} size={11} label="Copy contract address" />
            </div>
          )}
          <ul className="bg-secondary rounded-chip flex flex-col gap-1 p-2">
            {group.calls.map((call, i) => (
              <CallRow
                key={i}
                call={call}
                truncateAddress={truncateAddress}
                checkerNameOf={checkerNameOf}
                checkerRuleOf={checkerRuleOf}
              />
            ))}
          </ul>
        </div>
      </AccordionContent>
    </AccordionItem>
  );
}

/**
 * "Allowed calls" as a card that is itself a disclosure, with one nested disclosure per contract —
 * so a grant touching several contracts collapses to a single line until the user asks for more.
 * The exception is a checker: it is part of what the user signs, so the card and every contract
 * with a checked function open on their own.
 */
export function AllowedCalls({
  calls,
  identityOf,
  truncateAddress,
  checkerNameOf,
  checkerRuleOf,
  tokenMeta,
  chainId,
}: {
  calls: CallPermission[];
  identityOf: (address: string) => AddressIdentity | undefined;
  truncateAddress: (address: string) => string;
  checkerNameOf?: (address: string) => string | undefined;
  /** What the screen has read about each call's checker; undefined keeps the plain checker line. */
  checkerRuleOf?: (call: CallPermission) => CheckerView | undefined;
  tokenMeta?: Record<string, { symbol: string }>;
  chainId?: number;
}) {
  const groups = groupCallsByTarget(calls);
  const checkedTargets = groups.filter((group) => group.calls.some(hasChecker)).map((group) => group.target);

  return (
    <Accordion type="single" collapsible defaultValue={checkedTargets.length > 0 ? 'calls' : undefined}>
      <AccordionItem value="calls" className="border-border rounded-box overflow-hidden border">
        <AccordionTrigger className="items-center px-3 py-2 hover:no-underline">
          <span className="flex flex-1 items-baseline gap-1.5">
            <Eyebrow>Allowed calls</Eyebrow>
            <span className="text-muted-foreground text-code font-mono font-medium">{calls.length}</span>
          </span>
        </AccordionTrigger>
        <AccordionContent className="border-border/40 border-t p-0">
          <Accordion type="multiple" defaultValue={checkedTargets}>
            {groups.map((group) => (
              <ContractGroup
                key={group.target}
                group={group}
                resolvedName={identityOf(group.target)?.ensName ?? undefined}
                avatarUrl={identityOf(group.target)?.ensAvatar ?? undefined}
                truncateAddress={truncateAddress}
                checkerNameOf={checkerNameOf}
                checkerRuleOf={checkerRuleOf}
                tokenSymbol={tokenMeta?.[group.target]?.symbol}
                chainId={chainId}
              />
            ))}
          </Accordion>
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  );
}

/**
 * The From / Granted / Until / permissionId block — label left, value right, one row each. A
 * `wrap` row holds prose (the note): it grows to show all of it, with the label at the top.
 */
export function MetaCard({ rows }: { rows: { label: string; value: React.ReactNode; wrap?: boolean }[] }) {
  return (
    <div className="border-border rounded-box overflow-hidden border">
      {rows.map((row) =>
        row.wrap ? (
          <div
            key={row.label}
            className="border-border/40 flex min-h-7 items-start justify-between gap-4 border-t px-3 py-1.5 first:border-t-0"
          >
            <span className="flex-none pt-px">
              <Eyebrow>{row.label}</Eyebrow>
            </span>
            <span className="text-foreground text-body-xs min-w-0 whitespace-normal break-words text-right">
              {row.value}
            </span>
          </div>
        ) : (
          <div
            key={row.label}
            className="border-border/40 flex h-7 items-center justify-between gap-2 border-t px-3 first:border-t-0"
          >
            <Eyebrow>{row.label}</Eyebrow>
            <span className="text-foreground text-body-xs flex min-w-0 items-center gap-1.5 font-mono">
              {row.value}
            </span>
          </div>
        )
      )}
    </div>
  );
}
