'use client';

import React, { useCallback, useMemo, useState, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import {
  UIHandler,
  UIHandlerConfig,
  UIRequest,
  UIResponse,
  UIError,
  UIErrorCode,
  ConnectUIRequest,
  SignatureUIRequest,
  TypedDataUIRequest,
  TransactionUIRequest,
  SendTransactionUIRequest,
  PermissionUIRequest,
  RevokePermissionUIRequest,
  SetupRecoveryUIRequest,
  StartRecoveryUIRequest,
  ApproveRecoveryUIRequest,
  CancelRecoveryUIRequest,
  AddFundsUIRequest,
  WalletSignUIRequest,
  Account,
  SUPPORTED_CHAINS,
  JAW_RPC_URL,
  jawPaymasterUrl,
  spenderPrefundCall,
  SubnameTextRecordCapabilityRequest,
  handleGetCapabilitiesRequest,
  buildGrantPermissionCall,
  buildRevokePermissionCall,
  buildErc20PaymasterContext,
  isFirstRecoverySetup,
  listAllCeremonies,
  getCeremony,
  assertCeremonyForRequest,
  readRecoveryRequestNetworks,
  buildCancelRecoveryRequestCall,
  RecoveryNotFinishedError,
  RecoverySyncIncompleteError,
  RecoveryPasskeyNotLinkedError,
  type Chain,
  type SignInWithEthereumCapabilityRequest,
  type PaymasterConfig,
  type Ceremony,
  type RecoveryCancelNetwork,
  type RecoveryCancelResult,
  type RecoveryAcknowledgement,
  type RecoveryConfig,
  type RecoverySetupResult,
  type RecoverySyncPlan,
  type CreatedCeremony,
  type StartedRecovery,
  type CeremonyApproval,
  ensureIntNumber,
  standardErrorCodes,
  standardErrors,
} from '@jaw.id/core';
import type { StoredAccountEntry } from '@jaw.id/core/internal';
import { erc20Abi } from 'viem';
import { formatSpendAmount } from '../utils/displayFormat';
import type { Address, Hex } from 'viem';
import { createSiweMessage } from 'viem/siwe';

// Import UI components using relative paths (we're inside @jaw.id/ui)
import { OnboardingDialog } from '../components/OnboardingDialog';
import { DefaultDialog, type DefaultDialogProps } from '../components/DefaultDialog';
import { SignatureDialog } from '../components/SignatureDialog';
import { SiweDialog } from '../components/SiweDialog';
import { Eip712Dialog } from '../components/Eip712Dialog';
import { TransactionDialog } from '../components/TransactionDialog';
import { PermissionDialog } from '../components/PermissionDialog';
import { isWildcard } from '../components/PermissionDialog/Sections';
import { toDialogCalls } from '../components/PermissionDialog/calls';
import { RecoveryDialog, type RecoverySyncOutcome } from '../components/RecoveryDialog';
import { useRecoverySetupPlan } from '../components/RecoveryDialog/useRecoverySetupPlan';
import { RemoveOldPasskey } from '../components/RemoveOldPasskey';
import { RecoveryStartDialog, type RecoveryStartRefusal } from '../components/RecoveryStartDialog';
import { GuardianApproveDialog } from '../components/GuardianApproveDialog';
import { useRecoveryName } from '../components/GuardianApproveDialog/GuardianApproval';
import { useRecoveryReadFailure } from '../components/RecoveryErrorNotice';
import { RecoveryCancelDialog } from '../components/RecoveryCancelDialog';
import { RecoveryCheckFailed, RecoveryChecking, RecoveryWarning } from '../components/RecoveryWarning';
import { storedPermissionNote, grantOptions } from '../utils/permissionNote';
import { useGrantNote } from '../hooks/useGrantNote';
import { useRefuseOnce } from '../hooks/useRefuseOnce';
import { swapDestinationOf } from '../utils/swapDestination';
import { ConnectDialog } from '../components/ConnectDialog';
import { AddFundsDialog } from '../components/AddFundsDialog';
import { ResponsiveDialogAnchor } from '../components/DialogPresentation';
import { type FeeTokenOption } from '../components/FeeTokenSelector';
import { type LocalStorageAccount, type CreatedAccountData } from '../components/OnboardingDialog/types';
import {
  getStoredLocalAccounts,
  getLastAuthenticatedCredentialId,
} from '../components/OnboardingDialog/accountHelpers';
import { selectDefaultAccount } from '../components/OnboardingDialog/selectDefaultAccount';
import { signsFor } from '../utils/signsFor';
import { isPasskeyCancel } from '../utils/passkeyCancel';
import {
  checkRecoveryApproval,
  recoveryAppError,
  recoveryApprovalFrom,
  recoveryFailure,
  recoveryApprovalUnknownCopy,
  recoveryNotForAccountError,
  recoveryNotSetUpError,
  recoveryNotThereCopy,
  RECOVERY_CANCEL_FOUND_COPY,
  type RecoveryFailure,
} from '../utils/recoveryErrorCopy';
import { useChainIconURI } from '../hooks/useChainIconURI';
import { useGasEstimation } from '../hooks/useGasEstimation';
import { useSpenderPrefund, describeSpenderPrefund } from '../hooks/useSpenderPrefund';
import { useAssetPreview } from '../hooks/useAssetPreview';
import { usePermissionExecution } from '../hooks/usePermissionExecution';
import { usePermissionRevocation } from '../hooks/usePermissionRevocation';
import { useRecoveryNetworks } from '../hooks/useRecoveryNetworks';
import { useRecoveryRequest } from '../hooks/useRecoveryRequest';
import { usePendingRecoveries } from '../hooks/usePendingRecoveries';
import { useStoredAccountAddress } from '../hooks/useStoredAccountAddress';
import { guardianApprovalBlock, guardianApprovalRefusal, type GuardianApprovalBlock } from '../utils/recoveryRequest';
import {
  recoveryCancelFound,
  recoveryCancelFoundResult,
  recoveryNetworkCancelOutcome,
  recoveryNetworkCancelResult,
  recoveryNewPasskeyIsOwner,
  recoveryRequestForAnotherAccount,
  type RecoveryNetworkCancelOutcome,
} from '../utils/recoveryRequest';
import {
  recoveryActivationCalls,
  isRecoveryPlanChanged,
  readRecoveryRepair,
  recoveryUnavailable,
  type RecoveryRepairRead,
} from '../utils/recoverySetup';
import { useFunctionSignatures } from '../hooks/useFunctionSignatures';
import { isNativeToken } from '../utils/tokenBalance';
import { loadFeeTokenOptions } from '../utils/feeTokens';
import { resolvePaymaster } from '../utils/resolvePaymaster';
import { getPublicClient } from '../utils/publicClient';
import { getSiweOriginWarning, getSiweOriginWarningFromMessage, isSiweMessage, hexToUtf8 } from '../utils/siwe';
import { PortalContainerContext } from '../lib/utils';
import type { JawTheme } from '@jaw.id/core';
import { resolveTheme } from '../theme/resolve-theme.js';
import { applyThemeToContainer } from '../theme/apply-theme.js';
import { getSystemColorScheme, useColorScheme } from '../theme/use-color-scheme.js';

// How long signing dialogs hold the "Signed ✓" tick after delivery (dApp promise is
// already resolved by then — see handleApprove — so it never delays the dApp).
const SIGNED_TICK_MS = 850;

// How long the recovery outcome screen stays up after the dApp has its answer, unless the user
// closes it first: long enough to watch a relayed change land (polling stops at five minutes).
const RECOVERY_OUTCOME_HOLD_MS = 5 * 60_000;

// What the setup screen says, and answers with when it closes without confirming again, when the
// plan changed between showing it and signing it: nothing was signed, and the new plan is shown.
const RECOVERY_PLAN_CHANGED_MESSAGE =
  'Recovery settings changed since this screen opened. Check the change above and confirm again.';

// How long the recovery status stays up after the dApp has its request, unless the user closes it
// first: long enough to send the link and watch the first approvals land, while a forgotten tab
// stops polling.
const RECOVERY_STATUS_HOLD_MS = 30 * 60_000;

// After the activation transaction lands, the networks are read again until one can take the
// change: the read is live, and a node a block behind can still answer with the old state.
const RECOVERY_ACTIVATION_READS = 5;
const RECOVERY_ACTIVATION_READ_INTERVAL_MS = 2_000;

// The dialogs that answered and are still showing: a "Signed" tick, a recovery status or outcome.
// Module-wide, as the sweep in `cleanup` finds dialogs page-wide.
const answeredDialogs = new WeakSet<Element>();

// ============================================================================
// Chain Utilities
// ============================================================================

/**
 * Get chain name from chain ID
 */
function getChainNameFromId(chainId: number): string {
  const chain = SUPPORTED_CHAINS.find((c) => c.id === chainId);
  return chain?.name || 'Unknown Network';
}

// ============================================================================
// Permission Utilities
// ============================================================================

// Format timestamp to readable date
const formatExpiryDate = (timestamp: number): string => {
  const date = new Date(timestamp * 1000);
  return date.toLocaleString('en-US', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
};

// Token info cache type
// `decimals: null` means the token's `decimals()` read failed. Kept distinct from a number so a
// failed read can never be mistaken for 18 — see utils/spendAmount.
type TokenInfoMap = Record<string, { decimals: number | null; symbol: string }>;

// Type assertion to fix React types version mismatch
const DefaultDialogComponent: React.ComponentType<DefaultDialogProps> =
  DefaultDialog as React.ComponentType<DefaultDialogProps>;

/**
 * Internal component that watches for system color scheme changes
 * and re-applies theme variables when mode is 'auto'.
 */
function ThemeWatcher({ theme, container }: { theme: JawTheme; container: HTMLElement }): null {
  const systemScheme = useColorScheme();

  useEffect(() => {
    // Only re-apply when mode is 'auto' (or unset, which defaults to auto)
    if (!theme.mode || theme.mode === 'auto') {
      const resolved = resolveTheme(theme, systemScheme);
      applyThemeToContainer(container, resolved);
    }
  }, [systemScheme, theme, container]);

  return null;
}

/**
 * Rejects the pending request when a dialog throws while rendering.
 *
 * Without this, a render throw leaves nothing mounted, `resolve`/`reject` never called,
 * and the container still in the top layer — so the caller waits forever and the host
 * page stays inert. React unmounts the tree on an uncaught error but cannot settle a
 * promise it knows nothing about. Renders nothing: a half-drawn signing screen is worse
 * than none.
 */
// Exported for tests only — deliberately absent from src/index.ts.
export class DialogErrorBoundary extends React.Component<
  { onError: (error: Error) => void; children: React.ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[ReactUIHandler] Dialog render failed:', error, info.componentStack);
    // Deferred out of the commit phase: onError tears the dialog down, and unmounting a
    // root while React is still rendering warns and postpones the unmount anyway.
    queueMicrotask(() => this.props.onError(error));
  }

  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

/**
 * Options for ReactUIHandler constructor.
 */
export interface ReactUIHandlerOptions {
  /** Theme configuration. Takes precedence over theme provided via JAW.create(). */
  readonly theme?: JawTheme;
  /** Shown under the app name of the transaction screen instead of the page host. */
  readonly originLabel?: string;
  /**
   * Address of the account connect requests are for. The sign-in dialog preselects it and names it,
   * and an answer with another account shows a screen naming both instead of approving.
   */
  readonly expectedAccount?: string;
}

/**
 * React UI handler for app-specific mode
 *
 * This handler is automatically initialized by the SDK with the necessary configuration.
 * Simply pass a new instance to JAW.create() and the SDK will call init() with the config.
 *
 * @example
 * ```typescript
 * import { JAW, Mode } from '@jaw.id/core';
 * import { ReactUIHandler } from '@jaw.id/ui';
 *
 * const jaw = JAW.create({
 *   apiKey: 'your-api-key',
 *   defaultChainId: 1,
 *   preference: {
 *     mode: Mode.AppSpecific,
 *     uiHandler: new ReactUIHandler(),
 *   },
 * });
 *
 * // With theme:
 * const jaw2 = JAW.create({
 *   apiKey: 'your-api-key',
 *   theme: { mode: 'dark', accentColor: '#6366f1' },
 *   preference: {
 *     mode: Mode.AppSpecific,
 *     uiHandler: new ReactUIHandler({
 *       theme: { accentColor: '#7b3fe4', borderRadius: 'lg' },
 *     }),
 *   },
 * });
 * ```
 */
export class ReactUIHandler implements UIHandler {
  private config: UIHandlerConfig = {} as UIHandlerConfig;
  private localTheme?: JawTheme;
  private originLabel?: string;
  private expectedAccount?: string;
  /** Teardown of the request that resolved but is still holding its success tick. */
  private pendingTeardown: (() => void) | null = null;
  private dismissers = new Set<() => void>();
  // Every dialog on the page, answered or not, by its teardown: what a disconnect removes.
  private teardowns = new Set<() => void>();
  /** The developer was told once that the connect screen offers no recovery without a guardian page. */
  private warnedNoRecoveryPage = false;

  constructor(options?: ReactUIHandlerOptions) {
    this.localTheme = options?.theme;
    this.originLabel = options?.originLabel;
    this.expectedAccount = options?.expectedAccount;
  }

  /**
   * Initialize the handler with SDK configuration
   * Called automatically by the SDK - do not call directly
   */
  init(config: UIHandlerConfig): void {
    this.config = config;
  }

  /**
   * Update the theme without recreating the SDK or disconnecting.
   * Takes effect on the next dialog that opens.
   */
  setTheme(theme: JawTheme): void {
    this.localTheme = theme;
  }

  /** Merged theme: local theme wins over init-provided theme */
  private get effectiveTheme(): JawTheme {
    const initTheme = this.config.theme;
    if (!initTheme && !this.localTheme) return {};
    return { ...initTheme, ...this.localTheme };
  }

  async request<T = unknown>(request: UIRequest): Promise<UIResponse<T>> {
    // The previous request may have resolved and left its teardown on a timer so its
    // success tick could finish showing. Flush it now: left to fire on its own it
    // would land mid-flow and strip the body pointer-events lock and focus scope that
    // Radix sets up for THIS dialog, and briefly stack two modals in the top layer.
    this.pendingTeardown?.();

    return new Promise((resolve, reject) => {
      try {
        const container = document.createElement('dialog');
        container.setAttribute('data-jaw-modal-container', '');
        // Styling scope: every utility this package ships is emitted as `[data-jaw-ui] .foo`, so
        // the attribute is what makes the SDK's CSS apply — and what keeps it off the host page.
        container.setAttribute('data-jaw-ui', '');

        // Style isolation: prevent consumer app CSS from leaking into SDK modals.
        // Inline styles guarantee isolation regardless of CSS load order or specificity.
        Object.assign(container.style, {
          fontSize: '16px',
          fontStyle: 'normal',
          fontWeight: '400',
          fontVariant: 'normal',
          lineHeight: '1.5',
          letterSpacing: 'normal',
          wordSpacing: 'normal',
          textTransform: 'none',
          textIndent: '0',
          textAlign: 'left',
          textDecoration: 'none',
          textShadow: 'none',
          whiteSpace: 'normal',
          wordBreak: 'normal',
          overflowWrap: 'normal',
          direction: 'ltr',
          WebkitFontSmoothing: 'antialiased',
          MozOsxFontSmoothing: 'grayscale',
          WebkitTapHighlightColor: 'transparent',
          // Reset native <dialog> chrome: the container is an invisible
          // full-viewport top layer; the Radix components inside draw the
          // actual overlay and dialog card exactly as before.
          position: 'fixed',
          inset: '0',
          width: '100vw',
          height: '100vh',
          maxWidth: 'none',
          maxHeight: 'none',
          margin: '0',
          padding: '0',
          border: 'none',
          background: 'transparent',
          pointerEvents: 'auto',
        });

        // Apply theme: resolves --jaw-* CSS variables onto the container.
        // fontFamily and color are set by the theme via --jaw-font-family and --jaw-color-foreground.
        const resolved = resolveTheme(this.effectiveTheme, getSystemColorScheme());
        applyThemeToContainer(container, resolved);

        // Append to body - Radix UI Dialog will handle all positioning
        document.body.appendChild(container);

        // Top-layer modal: the browser makes the rest of the page inert, so a
        // host app's own modal focus trap cannot steal focus from our inputs
        // (same mechanism as the iframe transport's <dialog data-jaw>).
        // Escape must keep flowing through Radix's close logic, not the
        // native dialog's instant close.
        const preventNativeClose = (e: Event) => e.preventDefault();
        if (typeof container.showModal === 'function') {
          container.addEventListener('cancel', preventNativeClose);
          container.showModal();
        }

        const root = createRoot(container);

        let torndown = false;
        let holdTimer: ReturnType<typeof setTimeout> | null = null;
        // The host promise must settle exactly once, and with the TRUE outcome.
        // `settled` makes first-wins explicit; `submissionInFlight` marks the window
        // where a signed transaction is racing the UI, so a render crash must not
        // report "rejected" for a submission that may still land on chain.
        let settled = false;
        let submissionInFlight = false;
        // A held screen that asks the user to act (a recovery outcome offering "Cancel again", a
        // confirm step that is open): its hold does not close it under them.
        let awaitingUser = false;

        const settle = (response: UIResponse<T>) => {
          if (settled) return;
          settled = true;
          resolve(response);
        };

        const cleanup = () => {
          // Idempotent: a held teardown can be raced by ESC/outside-click during the
          // tick, by the next request flushing it, and by its own timer.
          if (torndown) return;
          torndown = true;
          if (holdTimer) {
            clearTimeout(holdTimer);
            holdTimer = null;
          }
          if (this.pendingTeardown === cleanup) this.pendingTeardown = null;
          this.dismissers.delete(dismiss);
          this.teardowns.delete(cleanup);

          try {
            document.body.style.removeProperty('pointer-events');

            root.unmount();
            container.removeEventListener('cancel', preventNativeClose);
            if (container.open) {
              container.close();
            }
            if (container.parentNode) {
              container.parentNode.removeChild(container);
            }
          } catch (cleanupError) {
            console.error('[ReactUIHandler] Cleanup error:', cleanupError);
          }
        };

        // The hold ends in a teardown, unless the screen is then waiting on a signature or on the
        // user: then the hold starts over, and the screen closes once neither is true.
        const holdThenClose = (holdMs: number) => {
          holdTimer = setTimeout(() => {
            if (submissionInFlight || awaitingUser) return holdThenClose(holdMs);
            cleanup();
          }, holdMs);
        };

        const handleApprove = (data: T, holdMs = 0) => {
          if (holdMs > 0) {
            // Signing dialogs: resolve the dApp first, then defer teardown so the tick
            // shows. Registered on the handler so the next request can flush it instead
            // of letting it fire underneath a newer dialog. Marked answered before the
            // dApp hears back, so the `cleanup` that may follow the answer leaves it up.
            answeredDialogs.add(container);
            settle({ id: request.id, approved: true, data });
            this.pendingTeardown = cleanup;
            if (holdTimer) clearTimeout(holdTimer);
            holdThenClose(holdMs);
          } else {
            cleanup();
            settle({ id: request.id, approved: true, data });
          }
        };

        const handleReject = (error?: Error) => {
          cleanup();
          settle({
            id: request.id,
            approved: false,
            error: (error as UIError) || UIError.userRejected(),
          });
        };

        const dismiss = () => {
          if (!submissionInFlight && !settled) handleReject();
        };
        this.dismissers.add(dismiss);
        this.teardowns.add(cleanup);

        // Render appropriate dialog based on request type
        const dialog = this.renderDialog(
          request,
          handleApprove,
          handleReject,
          (inFlight: boolean) => {
            submissionInFlight = inFlight;
          },
          (waiting: boolean) => {
            awaitingUser = waiting;
          }
        );
        const effectiveTheme = this.effectiveTheme;
        root.render(
          React.createElement(
            PortalContainerContext.Provider,
            { value: container },
            React.createElement(ThemeWatcher, {
              theme: effectiveTheme,
              container,
            }),
            React.createElement(DialogErrorBoundary, {
              onError: (error: Error) => {
                if (submissionInFlight) {
                  // The UI crashed while a signed submission is racing it. Tear down the
                  // broken dialog but do NOT settle: the in-flight sendCalls closure is
                  // still alive and its own onApprove/onReject delivers the true outcome
                  // (rejecting here could report "rejected" for a tx that lands on chain).
                  console.error('[ReactUIHandler] Dialog crashed mid-submission:', error);
                  cleanup();
                  return;
                }
                handleReject(new Error(`The wallet could not display this request: ${error.message}`));
              },
              // No host shell lays these dialogs out (the iframe transport has
              // EmbeddedShell), so the presentation is chosen from the viewport
              // here: bottom sheet on phones, centered card otherwise. Inside
              // the boundary, so a throw from it is caught like any other
              // render failure.
              children: React.createElement(ResponsiveDialogAnchor, null, dialog),
            })
          )
        );
      } catch (error) {
        console.error('[ReactUIHandler] Error in request:', error);
        reject(error);
      }
    });
  }

  canHandle(request: UIRequest): boolean {
    return [
      'wallet_connect',
      'personal_sign',
      'eth_signTypedData_v4',
      'wallet_sendCalls',
      'eth_sendTransaction',
      'wallet_grantPermissions',
      'wallet_revokePermissions',
      'wallet_setupRecovery',
      'wallet_cancelRecovery',
      'wallet_startRecovery',
      'wallet_approveRecovery',
      'wallet_sign',
      'wallet_addFunds',
    ].includes(request.type);
  }

  /**
   * Closes every open dialog and rejects its request, except one whose submission is in
   * flight, which reports its own outcome, and one already answered, which keeps its
   * "Signed" tick until its hold ends.
   */
  dismiss(): void {
    [...this.dismissers].forEach((dismiss) => dismiss());
  }

  /**
   * Removes the dialogs left on the page, except one that already answered and is still showing (a
   * "Signed" tick, a recovery status or outcome). That one stays until the user closes it, its hold
   * ends or the next request replaces it, and is torn down then.
   *
   * The SDK calls this when a signer made for one request is done with the handler: as soon as the
   * app has the answer to a request served without a session. Removing an answered dialog then
   * would take away a screen the user still reads or acts on, such as the link a recovering user
   * sends to their guardians.
   */
  async cleanup(): Promise<void> {
    const containers = document.querySelectorAll('[data-jaw-modal-container]');
    containers.forEach((container: Element) => {
      if (answeredDialogs.has(container)) return;
      if (container.parentNode) {
        container.parentNode.removeChild(container);
      }
    });
  }

  /**
   * Removes every dialog, one that already answered and is still showing included, and rejects the
   * requests still waiting on one, except a submission in flight, which reports its own outcome.
   * Each dialog is unmounted, so no button of the account signed out of is left to act.
   *
   * The SDK calls this when the session ends: the app disconnects or the user signs out.
   */
  async disconnect(): Promise<void> {
    this.dismiss();
    [...this.teardowns].forEach((teardown) => teardown());
    this.pendingTeardown = null;
    document.querySelectorAll('[data-jaw-modal-container]').forEach((container: Element) => {
      container.parentNode?.removeChild(container);
    });
  }

  /**
   * Every wrapper below is keyed by `request.id` as belt-and-braces, not because anything is
   * reused today: `request()` mounts a fresh root in a fresh container per request, so each
   * dialog already gets a brand-new component instance.
   *
   * The keys exist for a future refactor that keeps one root mounted across requests. Each
   * wrapper holds request-scoped state — a fetched permission, token metadata, a loading flag —
   * that a prop change would not reset, so in a shared-root world an unkeyed wrapper would render
   * a new request against the previous one's data. The popup's `page.tsx` is that world (one tree
   * mounted across requests) and relies on the same keying for correctness.
   */
  private renderDialog(
    request: UIRequest,
    onApprove: (data: any) => void,
    onReject: (error?: Error) => void,
    onSubmissionInFlight?: (inFlight: boolean) => void,
    onAwaitingUser?: (waiting: boolean) => void
  ): React.ReactElement {
    switch (request.type) {
      case 'wallet_connect':
        // Without a page of the app's own, guardians have nowhere to approve a recovery started
        // here, so the connect screen offers none, and the developer is told once what to set.
        if (!this.config.recoveryApproveUrl && !this.warnedNoRecoveryPage) {
          this.warnedNoRecoveryPage = true;
          console.warn(
            '[ReactUIHandler] "Lost your passkey?" is not shown: set the recoveryApproveUrl preference to the page of this app where guardians approve a recovery.'
          );
        }
        return (
          <OnboardingDialogWrapper
            key={request.id}
            request={request as ConnectUIRequest}
            onApprove={onApprove}
            onReject={onReject}
            apiKey={this.config.apiKey}
            defaultChainId={this.config.defaultChainId}
            paymasters={this.config.paymasters}
            ens={this.config.ens}
            serverUrl={this.config.serverUrl}
            recoveryApproveUrl={this.config.recoveryApproveUrl}
            expectedAccount={this.expectedAccount}
          />
        );

      case 'personal_sign': {
        const signRequest = request as SignatureUIRequest;
        // Check if this is a SIWE message
        if (isSiweMessage(signRequest.data.message)) {
          return (
            <SiweDialogWrapper
              key={request.id}
              request={signRequest}
              onApprove={onApprove}
              onReject={onReject}
              apiKey={this.config.apiKey}
              defaultChainId={this.config.defaultChainId}
              paymasters={this.config.paymasters}
              appName={this.config.appName}
              appLogoUrl={this.config.appLogoUrl}
              serverUrl={this.config.serverUrl}
            />
          );
        }
        return (
          <SignatureDialogWrapper
            key={request.id}
            request={signRequest}
            onApprove={onApprove}
            onReject={onReject}
            apiKey={this.config.apiKey}
            defaultChainId={this.config.defaultChainId}
            paymasters={this.config.paymasters}
            appName={this.config.appName}
            appLogoUrl={this.config.appLogoUrl}
            serverUrl={this.config.serverUrl}
          />
        );
      }

      case 'wallet_sign': {
        const walletSignRequest = request as WalletSignUIRequest;
        const signType = walletSignRequest.data.request.type;

        if (signType === '0x45') {
          // ERC-7871 PersonalSign - data is { message: string }
          const requestData = walletSignRequest.data.request.data as {
            message: string;
          };
          const message = requestData.message;
          if (isSiweMessage(message)) {
            return (
              <SiweDialogWrapper
                key={request.id}
                request={
                  {
                    ...walletSignRequest,
                    type: 'personal_sign',
                    data: {
                      message,
                      address: walletSignRequest.data.address,
                      chainId: walletSignRequest.data.chainId,
                    },
                  } as SignatureUIRequest
                }
                onApprove={onApprove}
                onReject={onReject}
                apiKey={this.config.apiKey}
                defaultChainId={this.config.defaultChainId}
                paymasters={this.config.paymasters}
                appName={this.config.appName}
                appLogoUrl={this.config.appLogoUrl}
                serverUrl={this.config.serverUrl}
              />
            );
          }
          return (
            <SignatureDialogWrapper
              key={request.id}
              request={
                {
                  ...walletSignRequest,
                  type: 'personal_sign',
                  data: {
                    message,
                    address: walletSignRequest.data.address,
                    chainId: walletSignRequest.data.chainId,
                  },
                } as SignatureUIRequest
              }
              onApprove={onApprove}
              onReject={onReject}
              apiKey={this.config.apiKey}
              defaultChainId={this.config.defaultChainId}
              paymasters={this.config.paymasters}
              appName={this.config.appName}
              appLogoUrl={this.config.appLogoUrl}
              serverUrl={this.config.serverUrl}
            />
          );
        } else if (signType === '0x01') {
          // ERC-7871 TypedData - data can be either a JSON string or an object
          const typedDataRaw = walletSignRequest.data.request.data;
          // If it's already a string, use it directly; otherwise JSON.stringify it
          const typedDataJson = typeof typedDataRaw === 'string' ? typedDataRaw : JSON.stringify(typedDataRaw);
          return (
            <Eip712DialogWrapper
              key={request.id}
              request={
                {
                  ...walletSignRequest,
                  type: 'eth_signTypedData_v4',
                  data: {
                    typedData: typedDataJson,
                    address: walletSignRequest.data.address,
                    chainId: walletSignRequest.data.chainId,
                  },
                } as TypedDataUIRequest
              }
              onApprove={onApprove}
              onReject={onReject}
              apiKey={this.config.apiKey}
              defaultChainId={this.config.defaultChainId}
              paymasters={this.config.paymasters}
              appName={this.config.appName}
              appLogoUrl={this.config.appLogoUrl}
              serverUrl={this.config.serverUrl}
            />
          );
        } else {
          // Unsupported sign type
          return <UnsupportedMethodDialogWrapper method={`wallet_sign (type: ${signType})`} onReject={onReject} />;
        }
      }

      case 'eth_signTypedData_v4':
        return (
          <Eip712DialogWrapper
            key={request.id}
            request={request as TypedDataUIRequest}
            onApprove={onApprove}
            onReject={onReject}
            apiKey={this.config.apiKey}
            defaultChainId={this.config.defaultChainId}
            paymasters={this.config.paymasters}
            appName={this.config.appName}
            appLogoUrl={this.config.appLogoUrl}
            serverUrl={this.config.serverUrl}
          />
        );

      case 'wallet_sendCalls':
        return (
          <TransactionDialogWrapper
            key={request.id}
            request={request as TransactionUIRequest}
            onApprove={onApprove}
            onReject={onReject}
            onSubmissionInFlight={onSubmissionInFlight}
            apiKey={this.config.apiKey}
            defaultChainId={this.config.defaultChainId}
            paymasters={this.config.paymasters}
            appName={this.config.appName}
            appLogoUrl={this.config.appLogoUrl}
            originLabel={this.originLabel}
            serverUrl={this.config.serverUrl}
          />
        );

      case 'eth_sendTransaction':
        return (
          <SendTransactionDialogWrapper
            key={request.id}
            request={request as SendTransactionUIRequest}
            onApprove={onApprove}
            onReject={onReject}
            onSubmissionInFlight={onSubmissionInFlight}
            apiKey={this.config.apiKey}
            defaultChainId={this.config.defaultChainId}
            paymasters={this.config.paymasters}
            appName={this.config.appName}
            appLogoUrl={this.config.appLogoUrl}
            originLabel={this.originLabel}
            serverUrl={this.config.serverUrl}
          />
        );

      case 'wallet_grantPermissions':
        return (
          <PermissionDialogWrapper
            key={request.id}
            request={request as PermissionUIRequest}
            onApprove={onApprove}
            onReject={onReject}
            onSubmissionInFlight={onSubmissionInFlight}
            apiKey={this.config.apiKey}
            defaultChainId={this.config.defaultChainId}
            paymasters={this.config.paymasters}
            appName={this.config.appName}
            appLogoUrl={this.config.appLogoUrl}
            serverUrl={this.config.serverUrl}
          />
        );

      case 'wallet_revokePermissions':
        return (
          <RevokePermissionDialogWrapper
            key={request.id}
            request={request as RevokePermissionUIRequest}
            onApprove={onApprove}
            onReject={onReject}
            onSubmissionInFlight={onSubmissionInFlight}
            apiKey={this.config.apiKey}
            defaultChainId={this.config.defaultChainId}
            paymasters={this.config.paymasters}
            appName={this.config.appName}
            appLogoUrl={this.config.appLogoUrl}
            serverUrl={this.config.serverUrl}
          />
        );

      case 'wallet_setupRecovery':
        return (
          <RecoveryDialogWrapper
            key={request.id}
            request={request as SetupRecoveryUIRequest}
            onApprove={onApprove}
            onReject={onReject}
            onSubmissionInFlight={onSubmissionInFlight}
            onAwaitingUser={onAwaitingUser}
            apiKey={this.config.apiKey}
            defaultChainId={this.config.defaultChainId}
            paymasters={this.config.paymasters}
            appName={this.config.appName}
            appLogoUrl={this.config.appLogoUrl}
            serverUrl={this.config.serverUrl}
          />
        );

      case 'wallet_cancelRecovery':
        return (
          <RecoveryCancelDialogWrapper
            key={request.id}
            request={request as CancelRecoveryUIRequest}
            onApprove={onApprove}
            onReject={onReject}
            onSubmissionInFlight={onSubmissionInFlight}
            onAwaitingUser={onAwaitingUser}
            apiKey={this.config.apiKey}
            defaultChainId={this.config.defaultChainId}
            paymasters={this.config.paymasters}
            appName={this.config.appName}
            appLogoUrl={this.config.appLogoUrl}
            serverUrl={this.config.serverUrl}
          />
        );

      case 'wallet_approveRecovery':
        return (
          <GuardianApproveDialogWrapper
            key={request.id}
            request={request as ApproveRecoveryUIRequest}
            onApprove={onApprove}
            onReject={onReject}
            onSubmissionInFlight={onSubmissionInFlight}
            apiKey={this.config.apiKey}
            defaultChainId={this.config.defaultChainId}
            paymasters={this.config.paymasters}
            appName={this.config.appName}
            appLogoUrl={this.config.appLogoUrl}
            serverUrl={this.config.serverUrl}
          />
        );

      case 'wallet_startRecovery':
        return (
          <RecoveryStartDialogWrapper
            key={request.id}
            request={request as StartRecoveryUIRequest}
            onApprove={onApprove}
            onReject={onReject}
            onSubmissionInFlight={onSubmissionInFlight}
            onAwaitingUser={onAwaitingUser}
            apiKey={this.config.apiKey}
            serverUrl={this.config.serverUrl}
            appName={this.config.appName}
            appLogoUrl={this.config.appLogoUrl}
          />
        );

      case 'wallet_addFunds':
        return (
          <AddFundsDialogWrapper
            key={request.id}
            request={request as AddFundsUIRequest}
            onApprove={onApprove}
            apiKey={this.config.apiKey}
            appName={this.config.appName}
            appLogoUrl={this.config.appLogoUrl}
          />
        );

      default: {
        // Fallback for unsupported methods
        return <UnsupportedMethodDialogWrapper method={(request as UIRequest).type} onReject={onReject} />;
      }
    }
  }
}

// Helper to build chain config with auto-resolved RPC URL from API key
// Used by OnboardingDialogWrapper which needs lower-level control
function buildChainConfigFromApiKey(chainId: number, apiKey?: string, paymasterUrl?: string): Chain {
  return {
    id: chainId,
    rpcUrl: apiKey ? `${JAW_RPC_URL}?chainId=${chainId}&api-key=${apiKey}` : `${JAW_RPC_URL}?chainId=${chainId}`,
    ...(paymasterUrl && { paymaster: { url: paymasterUrl } }),
  };
}

// Helper to build mainnet RPC URL for JustaName SDK (ENS resolution always uses mainnet)
function getMainnetRpcUrl(apiKey?: string): string {
  return apiKey ? `${JAW_RPC_URL}?chainId=1&api-key=${apiKey}` : `${JAW_RPC_URL}?chainId=1`;
}

// Helper to get Account for signing operations
async function getAccountForSigning(apiKey?: string, chainId?: number, paymasterUrl?: string): Promise<Account> {
  if (!apiKey) {
    throw new Error('API key is required for signing operations');
  }
  const targetChainId = chainId || 1;
  return await Account.get({
    chainId: targetChainId,
    apiKey,
    paymasterUrl,
  });
}

/**
 * Start a recovery with a new passkey that belongs to this site, as the one `Account.create`
 * makes at sign-up does.
 */
async function startRecoveryHere(
  config: { chainId: number; apiKey?: string; serverUrl?: string },
  account: Address,
  username: string
): Promise<StartedRecovery> {
  if (!config.apiKey) {
    throw new Error('API key is required');
  }
  return await Account.startRecovery(
    { ...config, rpId: typeof window !== 'undefined' ? window.location.hostname : 'localhost', rpName: 'JAW' },
    { account, username }
  );
}

/**
 * The request a passkey belongs to when it signs in before its recovery finished: the account's
 * newest request whose subject is this key, whatever its stage, so an ending shows too. Every page
 * is read: the request may sit past the first.
 */
async function recoveryRequestOf(error: RecoveryNotFinishedError, apiKey?: string): Promise<Hex | null> {
  const ceremonies = await listAllCeremonies(error.account, undefined, apiKey);
  return (
    ceremonies.find((ceremony) => ceremony.subject.toLowerCase() === error.publicKey.toLowerCase())?.requestId ?? null
  );
}

/**
 * A passkey stored on this device as an Account, with no prompt: the signature that follows is
 * the one prompt. The owner's veto from the connect screen uses it, before anything signed in.
 */
async function restoreStoredAccount(
  account: LocalStorageAccount,
  config: { chainId: number; apiKey?: string; paymasters?: Record<number, PaymasterConfig>; serverUrl?: string }
): Promise<Account> {
  if (!config.apiKey) throw new Error('API key is required');
  const stored = Account.getStoredAccounts(config.apiKey).find((entry) => entry.credentialId === account.credentialId);
  if (!stored) throw new Error('This passkey isn’t stored on this device');
  return await Account.restore(
    {
      chainId: config.chainId,
      apiKey: config.apiKey,
      paymasterUrl: config.paymasters?.[config.chainId]?.url,
      serverUrl: config.serverUrl,
    },
    stored.credentialId,
    stored.publicKey
  );
}

/**
 * The public key of a passkey stored on this device: what `restoreStoredAccount` signs with, so
 * the key whose ownership a cancel review reads. Undefined when the device doesn't hold it.
 */
function storedPublicKeyOf(account: LocalStorageAccount, apiKey?: string): Hex | undefined {
  return Account.getStoredAccounts(apiKey).find((entry) => entry.credentialId === account.credentialId)?.publicKey;
}

/**
 * The device entry of a passkey stored here, with the address its row carries when the entry
 * stored none: what `useStoredAccountAddress` resolves. Undefined when the device doesn't hold it.
 */
function storedEntryOf(account: LocalStorageAccount, apiKey?: string): StoredAccountEntry | undefined {
  const stored = Account.getStoredAccounts(apiKey).find((entry) => entry.credentialId === account.credentialId);
  if (!stored) return undefined;
  return {
    credentialId: stored.credentialId,
    publicKey: stored.publicKey,
    address: stored.address ?? (account.address as Address | undefined),
    account: stored.account,
  };
}

/**
 * The signed-in passkey's public key when it is the account at `address`; undefined when this
 * device does not know it. A known key that is none of a request's guardians is refused before
 * any prompt.
 */
function signedInKeyOf(address: Address, apiKey?: string): Hex | undefined {
  const current = Account.getCurrentAccount(apiKey);
  const signedIn = Account.getAuthenticatedAddress(apiKey);
  return current && signedIn?.toLowerCase() === address.toLowerCase() ? current.publicKey : undefined;
}

/**
 * The answer for a failed approval or veto: a cancelled passkey prompt is the user's no (4001),
 * core refusing the request before any prompt keeps its -32602, anything else is internal.
 */
function recoveryRejection(error: unknown): UIError {
  const errorObj = error instanceof Error ? error : new Error(String(error));
  if (errorObj.name === 'NotAllowedError') return UIError.userRejected('User cancelled the passkey prompt');
  const code = (error as { code?: unknown }).code;
  if (code === standardErrorCodes.rpc.invalidParams) {
    return new UIError(standardErrorCodes.rpc.invalidParams as UIErrorCode, errorObj.message);
  }
  return new UIError(standardErrorCodes.rpc.internal as UIErrorCode, errorObj.message);
}

/**
 * Whether `account` can act for `address`. A signature or a transaction can go out for any account
 * the passkey owns (`signsFor`). A recovery screen reads and signs as the Account's own address, so
 * with `exact` only that address will do: a passkey that merely owns `address` would plan and sign
 * the recovery of another account.
 */
async function actsFor(account: Account, address: string | undefined, exact: boolean): Promise<boolean> {
  if (!exact) return await signsFor(account, address);
  return !address || account.address.toLowerCase() === address.toLowerCase();
}

/** Core's own words when a passkey can't act for the account a recovery request is for. */
function notOwnerError(address: string): Error {
  return standardErrors.rpc.invalidParams({ message: `Signer is not an owner on account ${address}` });
}

/**
 * The account a dialog signs with: the signed-in passkey's, restored from storage. That passkey
 * is whichever signed in last, which need not own `address`, the account the request is for, and
 * there may be none at all (after clearing site data, say). In either case `needsPasskey` is set
 * and `account` stays null, so nothing is estimated or signed for an account it can't sign for.
 * The dialog shows `PasskeySwitchDialog` instead, and `switchedTo` hands over the account it
 * signed in. With `exact` (the recovery screens), the signed-in passkey must be `address`'s own.
 *
 * A signed-in passkey that fails to restore (the network, say) sets `restoreFailed` instead: the
 * dialog shows as before, and `signingAccount` tries again when Sign is pressed, so the failure
 * is reported there rather than leaving Sign disabled. Even then it never hands over an account
 * that can't act for `address`: it refuses with core's not-an-owner error.
 */
function useSigningAccount({
  apiKey,
  chainId,
  paymasterUrl,
  address,
  exact = false,
}: {
  apiKey?: string;
  chainId: number;
  paymasterUrl?: string;
  address?: string;
  exact?: boolean;
}): {
  account: Account | null;
  needsPasskey: boolean;
  restoreFailed: boolean;
  switchedTo: (account: Account) => void;
  signingAccount: () => Promise<Account>;
} {
  const [state, setState] = useState<{ account: Account | null; needsPasskey: boolean; restoreFailed: boolean }>({
    account: null,
    needsPasskey: false,
    restoreFailed: false,
  });

  useEffect(() => {
    let isMounted = true;
    const restore = async () => {
      let restored: Account;
      try {
        restored = await getAccountForSigning(apiKey, chainId, paymasterUrl);
      } catch (error) {
        console.error('Error initializing account:', error);
        // No passkey signed in (after clearing site data, say): the account screen is where one
        // signs in. One that is signed in but didn't restore is retried when Sign is pressed.
        const signedIn = !!Account.getAuthenticatedAddress(apiKey);
        if (isMounted) setState({ account: null, needsPasskey: !signedIn, restoreFailed: signedIn });
        return;
      }
      let canSign = true;
      try {
        canSign = await actsFor(restored, address, exact);
      } catch (error) {
        // Not an ownership refusal (the network, say): the dialog reports it as it always has.
        console.error('Could not check the signed-in passkey against the request:', error);
      }
      if (isMounted)
        setState(
          canSign
            ? { account: restored, needsPasskey: false, restoreFailed: false }
            : { account: null, needsPasskey: true, restoreFailed: false }
        );
    };
    restore();
    return () => {
      isMounted = false;
    };
  }, [apiKey, chainId, paymasterUrl, address, exact]);

  const switchedTo = (account: Account) => setState({ account, needsPasskey: false, restoreFailed: false });
  const signingAccount = async () => {
    if (state.account) return state.account;
    const restored = await getAccountForSigning(apiKey, chainId, paymasterUrl);
    if (exact && address && !(await actsFor(restored, address, true))) throw notOwnerError(address);
    return restored;
  };
  return { ...state, switchedTo, signingAccount };
}

/**
 * The account screen, asking for a passkey that can sign for `expectedAccount` after the signed-in
 * one turned out not to, or when none is signed in. Signing in here also makes that passkey the
 * signed-in one, so the next request opens straight on its dialog. A passkey that still can't sign
 * shows the mismatch screen. With no `expectedAccount`, any saved passkey will do.
 */
function PasskeySwitchDialog({
  expectedAccount,
  exact = false,
  apiKey,
  chainId,
  paymasterUrl,
  serverUrl,
  onSwitched,
  onCancel,
}: {
  expectedAccount?: string;
  /** Only `expectedAccount`'s own passkey will do (`useSigningAccount`'s `exact`). */
  exact?: boolean;
  apiKey?: string;
  chainId: number;
  paymasterUrl?: string;
  serverUrl?: string;
  onSwitched: (account: Account) => void;
  onCancel: () => void;
}) {
  const [accounts, setAccounts] = useState<LocalStorageAccount[]>(() => getStoredLocalAccounts(apiKey));
  const [loggingInAccount, setLoggingInAccount] = useState<string | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [mismatchedAccount, setMismatchedAccount] = useState<{ address: string; name?: string } | null>(null);
  const [signInError, setSignInError] = useState<string | null>(null);
  const config = { chainId, apiKey: apiKey ?? '', paymasterUrl, serverUrl };

  const stopBusy = () => {
    setLoggingInAccount(null);
    setIsImporting(false);
  };

  // A dismissed passkey prompt just leaves the screen as it was. Anything else is said on screen,
  // so a sign-in that failed doesn't look like one the person called off.
  const signInFailed = (error: unknown) => {
    console.error('Sign-in failed:', error);
    if (!isPasskeyCancel(error)) {
      setSignInError("Couldn't sign in with this passkey. Check your connection and try again.");
    }
    stopBusy();
  };

  const finishSignIn = async (signedIn: Account, name?: string) => {
    let canSign: boolean;
    try {
      canSign = await actsFor(signedIn, expectedAccount, exact);
    } catch (error) {
      // Not a refusal (the network, say).
      console.error('Could not check the passkey against the request:', error);
      setSignInError("Couldn't check this passkey against the account. Check your connection and try again.");
      stopBusy();
      return;
    }
    if (canSign) {
      onSwitched(signedIn);
      return;
    }
    setMismatchedAccount({ address: signedIn.address, name });
    stopBusy();
  };

  const handleAccountSelect = async (account: LocalStorageAccount) => {
    if (!account.credentialId) return;
    setSignInError(null);
    setLoggingInAccount(account.username);
    let signedIn: Account;
    try {
      signedIn = await Account.get(config, account.credentialId);
    } catch (error) {
      signInFailed(error);
      return;
    }
    await finishSignIn(signedIn, account.username);
  };

  const handleImportAccount = async () => {
    setSignInError(null);
    setIsImporting(true);
    let imported: Account;
    try {
      imported = await Account.import(config);
    } catch (error) {
      signInFailed(error);
      return;
    }
    setAccounts(getStoredLocalAccounts(apiKey));
    await finishSignIn(imported, imported.getMetadata()?.username);
  };

  return (
    <DefaultDialogComponent
      open
      onOpenChange={(newOpen) => {
        if (!newOpen) onCancel();
      }}
      // OnboardingDialog brings its own DialogShell (see OnboardingDialogWrapper).
      ownsBottomInset
      contentStyle={{
        width: 'fit-content',
        maxWidth: '450px',
        background: 'transparent',
        border: 'none',
        boxShadow: 'none',
      }}
      innerStyle={{ padding: 0, overflow: 'visible' }}
    >
      <OnboardingDialog
        onClose={onCancel}
        accounts={accounts}
        onAccountSelect={handleAccountSelect}
        loggingInAccount={loggingInAccount}
        onImportAccount={handleImportAccount}
        isImporting={isImporting}
        // Never offered with switchPasskey: a new account is never the requested one.
        onCreateAccount={async () => {
          throw new Error('Creating an account is not offered when switching passkeys');
        }}
        onAccountCreationComplete={async () => undefined}
        isCreating={false}
        chainId={chainId}
        mainnetRpcUrl={getMainnetRpcUrl(apiKey)}
        apiKey={apiKey}
        lastAuthenticatedCredentialId={getLastAuthenticatedCredentialId(apiKey)}
        expectedAccount={expectedAccount}
        mismatchedAccount={mismatchedAccount ?? undefined}
        onRetryAccount={() => setMismatchedAccount(null)}
        signInError={signInError ?? undefined}
        switchPasskey
      />
    </DefaultDialogComponent>
  );
}

// OnboardingDialogWrapper - handles passkey authentication flow with ConnectDialog confirmation
function OnboardingDialogWrapper({
  request,
  onApprove,
  onReject,
  apiKey,
  defaultChainId,
  paymasters,
  ens,
  serverUrl,
  recoveryApproveUrl,
  expectedAccount,
}: {
  request: ConnectUIRequest;
  onApprove: (data: any) => void;
  onReject: (error?: Error) => void;
  apiKey?: string;
  defaultChainId?: number;
  paymasters?: Record<number, PaymasterConfig>;
  ens?: string;
  serverUrl?: string;
  /**
   * The page guardians open, from `UIHandlerConfig`. Absent, the app set no page of its own, and
   * "Lost your passkey?" is not offered.
   */
  recoveryApproveUrl?: string;
  expectedAccount?: string;
}) {
  const [open, setOpen] = useState(true);
  const [accounts, setAccounts] = useState<LocalStorageAccount[]>(() => getStoredLocalAccounts(apiKey));
  const [lastAuthenticatedCredentialId, setLastAuthenticatedCredentialId] = useState<string | null>(() =>
    getLastAuthenticatedCredentialId(apiKey)
  );
  // Re-read accounts and auth state from storage. Must run after flows that write them
  // (import, account creation), so cancelling a later dialog returns to a fresh default
  // instead of a stale "Continue as" account.
  const refreshAccounts = () => {
    setAccounts(getStoredLocalAccounts(apiKey));
    setLastAuthenticatedCredentialId(getLastAuthenticatedCredentialId(apiKey));
  };
  const [loggingInAccount, setLoggingInAccount] = useState<string | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [mismatchedAccount, setMismatchedAccount] = useState<{ address: string; name?: string } | null>(null);

  // True, and the mismatch screen up, when the account the user ended on is not the one the request is for.
  const isWrongAccount = (address: string, name?: string) => {
    if (!expectedAccount || address.toLowerCase() === expectedAccount.toLowerCase()) return false;
    setMismatchedAccount({ address, name });
    setLoggingInAccount(null);
    setIsImporting(false);
    setIsCreating(false);
    return true;
  };

  // State for ConnectDialog confirmation
  const [showConnectDialog, setShowConnectDialog] = useState(false);
  const [authenticatedAccountName, setAuthenticatedAccountName] = useState<string | null>(null);
  const [authenticatedWalletAddress, setAuthenticatedWalletAddress] = useState<string | null>(null);
  const [isConnecting, setIsConnecting] = useState(false);

  // State for SIWE signing flow
  const [isSiweSigning, setIsSiweSigning] = useState(false);
  const [siweStatus, setSiweStatus] = useState<string>('');

  // The recovery flow, opened from "Lost your passkey?" or by a passkey a recovery added signing in
  // before it finished (then with its account and request). The connect stays open throughout:
  // only signing in with the recovered passkey answers it.
  const [recovery, setRecovery] = useState<{ account?: Address; requestId?: Hex } | null>(null);
  // The recovered account, signed in with the new passkey from the completion screen: it can
  // remove the old passkey before the connect goes on.
  const [recovered, setRecovered] = useState<Account | null>(null);
  const [isStartingRecovery, setIsStartingRecovery] = useState(false);
  // Why the last recovery start, or the last sign-in with the new passkey, failed.
  const [recoveryFailed, setRecoveryFailed] = useState<RecoveryFailure | null>(null);
  // Why a passkey a recovery added could not show where its request stands, on the sign-in screen.
  const [signInError, setSignInError] = useState<string | null>(null);
  const startingRecoveryRef = useRef(false);

  // The owner's warning: someone is recovering the account the welcome view offers. "Review and
  // cancel" opens the cancel for the most pressing request. A request is not warned about again
  // only once every network that had it reads cancelled; a check that failed says so, with a retry.
  const [cancelling, setCancelling] = useState<{ requestId: Hex; account: LocalStorageAccount } | null>(null);
  const [vetoed, setVetoed] = useState<Hex[]>([]);
  // The account the welcome view offers: `expectedAccount`'s when the request is for one, as the
  // connect screen picks it.
  const welcomeAccount = useMemo(
    () => selectDefaultAccount(accounts, lastAuthenticatedCredentialId, expectedAccount),
    [accounts, lastAuthenticatedCredentialId, expectedAccount]
  );
  // A silent connect with a session answers without any screen: nothing to warn on, nothing read.
  const answersSilently = !!request.data.silent && !!Account.getAuthenticatedAddress(apiKey);
  // The account the offered passkey signs for, resolved as sign-in resolves it: an entry stored
  // without its address is looked up, never derived by assuming how its account was made. While
  // that lookup runs the warning area says it is checking; a lookup that fails says it could not.
  const welcomeEntry = useMemo(
    () => (welcomeAccount && !answersSilently ? storedEntryOf(welcomeAccount, apiKey) : undefined),
    [welcomeAccount, answersSilently, apiKey]
  );
  const welcomeAddress = useStoredAccountAddress(welcomeEntry, { apiKey, serverUrl });
  const warnedAddress = welcomeAddress.status === 'resolved' ? welcomeAddress.address : undefined;
  const pendingRecoveries = usePendingRecoveries(warnedAddress, apiKey);
  const openRequests =
    pendingRecoveries.status === 'pending'
      ? pendingRecoveries.requests.filter(
          (entry) => !vetoed.some((id) => id.toLowerCase() === entry.requestId.toLowerCase())
        )
      : [];
  // What the read could not cover: said under whatever the warning lists, and alone when it lists nothing.
  const readGaps =
    pendingRecoveries.status === 'pending' || pendingRecoveries.status === 'none'
      ? {
          pendingIncomplete: !!pendingRecoveries.pendingIncomplete,
          recentIncomplete: !!pendingRecoveries.recentIncomplete,
        }
      : { pendingIncomplete: false, recentIncomplete: false };

  // Get rpId from current domain
  const rpId = typeof window !== 'undefined' ? window.location.hostname : 'localhost';
  const rpName = 'JAW';
  const origin = typeof window !== 'undefined' ? window.location.origin : 'unknown';

  // Get chain info for ConnectDialog
  const targetChainId = request.data.chainId || defaultChainId || 1;
  const chainName = getChainNameFromId(targetChainId);
  const chainIcon = useChainIconURI(targetChainId, apiKey, 24);

  // Silent mode: check for existing auth state and use it directly
  // This mirrors the cross-platform behavior where jaw:passkey:authState is checked
  useEffect(() => {
    if (!request.data.silent) {
      return;
    }

    // Check if there's an existing authenticated session
    const authenticatedAddress = Account.getAuthenticatedAddress(apiKey);

    if (
      authenticatedAddress &&
      (!expectedAccount || authenticatedAddress.toLowerCase() === expectedAccount.toLowerCase())
    ) {
      // User is already authenticated - approve immediately without showing any UI
      // Use setTimeout to defer the call and avoid unmounting during render
      setTimeout(() => {
        onApprove({
          accounts: [{ address: authenticatedAddress }],
        });
      }, 0);
    }
    // If not authenticated, fall back to showing OnboardingDialog
    // (the normal UI flow will handle account creation/login)
  }, [request.data.silent, apiKey, onApprove, expectedAccount]);

  const handleCancel = () => {
    setOpen(false);
    setShowConnectDialog(false);
    onReject(UIError.userRejected());
  };

  // Handle ConnectDialog confirmation
  const handleConnectConfirm = () => {
    if (authenticatedWalletAddress) {
      setIsConnecting(true);
      onApprove({
        accounts: [{ address: authenticatedWalletAddress }],
      });
    }
  };

  // Handle ConnectDialog cancel
  const handleConnectCancel = () => {
    setShowConnectDialog(false);
    setAuthenticatedAccountName(null);
    setAuthenticatedWalletAddress(null);
    setLoggingInAccount(null);
    // Return to account selection
  };

  // Handle selecting an existing account
  const handleAccountSelect = async (account: LocalStorageAccount) => {
    if (!account.credentialId) {
      console.error('No credential ID for account');
      return;
    }

    try {
      if (!apiKey) {
        throw new Error('API key is required');
      }
      setLoggingInAccount(account.username);

      // Use Account.get which handles WebAuthn authentication and stores auth state
      const accountInstance = await Account.get(
        {
          chainId: targetChainId,
          apiKey,
          paymasterUrl: paymasters?.[targetChainId]?.url,
          serverUrl,
        },
        account.credentialId
      );

      if (isWrongAccount(accountInstance.address, account.username)) return;

      // If silent mode, skip ConnectDialog and approve immediately
      if (request.data.silent) {
        onApprove({
          accounts: [{ address: accountInstance.address }],
        });
        return;
      }

      // If SIWE is requested, show ConnectDialog for confirmation
      if (signInWithEthereumCapability) {
        setAuthenticatedAccountName(account.username);
        setAuthenticatedWalletAddress(accountInstance.address);
        setShowConnectDialog(true);
        return;
      }

      // No SIWE: skip ConnectDialog and approve immediately in app-specific mode
      onApprove({
        accounts: [{ address: accountInstance.address }],
      });
    } catch (error) {
      console.error('Login failed:', error);
      setLoggingInAccount(null);
      await showRecoveryOf(error);
    }
  };

  // Handle importing an existing passkey from cloud
  const handleImportAccount = async () => {
    try {
      if (!apiKey) {
        throw new Error('API key is required');
      }
      setIsImporting(true);

      // Use Account.import which handles everything
      const accountInstance = await Account.import({
        chainId: targetChainId,
        apiKey,
        paymasterUrl: paymasters?.[targetChainId]?.url,
        serverUrl,
      });

      // Import wrote the account + auth state to storage
      refreshAccounts();
      continueWith(accountInstance);
    } catch (error) {
      console.error('Import failed:', error);
      setIsImporting(false);
      await showRecoveryOf(error);
    }
  };

  // "Open my account" on a recovery that went through: sign in with the new passkey. Signed in to
  // the recovered account, the completion screen offers to remove the old passkey before the
  // connect goes on (`continueWith` on Continue); signed in to any other, it goes on at once.
  const handleOpenRecoveredAccount = async () => {
    try {
      if (!apiKey) {
        throw new Error('API key is required');
      }
      setIsImporting(true);
      const accountInstance = await Account.import({
        chainId: targetChainId,
        apiKey,
        paymasterUrl: paymasters?.[targetChainId]?.url,
        serverUrl,
      });
      refreshAccounts();
      const address = accountInstance.address.toLowerCase();
      const theRecovered = recovery?.account?.toLowerCase() === address;
      const theExpected = !expectedAccount || expectedAccount.toLowerCase() === address;
      if (theRecovered && theExpected) {
        setIsImporting(false);
        setRecovered(accountInstance);
        return;
      }
      continueWith(accountInstance);
    } catch (error) {
      console.error('Import failed:', error);
      setIsImporting(false);
      // Said on the status screen; a dismissed prompt leaves it as it was.
      if (!isPasskeyCancel(error)) setRecoveryFailed(recoveryFailure(error, { viewer: 'recovering', step: 'status' }));
    }
  };

  // Signed in with an imported passkey: the connect goes on with its account.
  const continueWith = (accountInstance: Account) => {
    // Signed in: a recovery screen this opened from is done with.
    setRecovery(null);
    setRecovered(null);

    const metadata = accountInstance.getMetadata();

    if (isWrongAccount(accountInstance.address, metadata?.username)) return;

    // If silent mode, skip ConnectDialog and approve immediately
    if (request.data.silent) {
      setIsImporting(false);
      onApprove({
        accounts: [{ address: accountInstance.address }],
      });
      return;
    }

    // If SIWE is requested, show ConnectDialog for confirmation
    if (signInWithEthereumCapability) {
      setAuthenticatedAccountName(metadata?.username || 'Imported Account');
      setAuthenticatedWalletAddress(accountInstance.address);
      setShowConnectDialog(true);
      setIsImporting(false);
      return;
    }

    // No SIWE: skip ConnectDialog and approve immediately in app-specific mode
    setIsImporting(false);
    onApprove({
      accounts: [{ address: accountInstance.address }],
    });
  };

  // A passkey a recovery added, signing in before the recovery finished: show where its request
  // stands instead of the sign-in screen. Any other failure stays on the sign-in screen, as before.
  const showRecoveryOf = async (error: unknown) => {
    if (!(error instanceof RecoveryNotFinishedError)) return;
    setSignInError(null);
    // Where the request stands could not be shown: the sign-in screen says why the passkey can't
    // sign in yet, rather than nothing.
    const notShown = () => {
      const { copy } = recoveryFailure(error, { viewer: 'recovering', step: 'status' });
      setSignInError(`${copy.title}. ${copy.body} Its request couldn’t be loaded just now, so try again in a moment.`);
    };
    try {
      const requestId = await recoveryRequestOf(error, apiKey);
      if (requestId) setRecovery({ account: error.account, requestId });
      else notShown();
    } catch (lookupError) {
      console.error('Recovery request lookup failed:', lookupError);
      notShown();
    }
  };

  const handleStartRecovery = async (account: Address, username: string) => {
    if (startingRecoveryRef.current) return;
    startingRecoveryRef.current = true;
    setIsStartingRecovery(true);
    setRecoveryFailed(null);
    try {
      const started = await startRecoveryHere({ chainId: targetChainId, apiKey, serverUrl }, account, username);
      setRecovery((current) => ({ ...current, account: started.account, requestId: started.requestId }));
    } catch (error) {
      console.error('Recovery start failed:', error);
      // The connect is still open: the failure stays on screen for another try, Back or Cancel. A
      // dismissed prompt leaves the review as it was; a request that opened anyway is followed.
      if (!isPasskeyCancel(error)) {
        setRecoveryFailed(recoveryFailure(error, { viewer: 'recovering', step: 'start' }));
        if (error instanceof RecoveryPasskeyNotLinkedError) {
          const { requestId } = error;
          setRecovery((current) => ({ ...current, account: error.account, requestId }));
        }
      }
    } finally {
      startingRecoveryRef.current = false;
      setIsStartingRecovery(false);
    }
  };

  // Handle creating a new account
  const handleCreateAccount = async (username: string): Promise<CreatedAccountData> => {
    try {
      if (!apiKey) {
        throw new Error('API key is required');
      }
      setIsCreating(true);

      // Get chainId from request or default
      const createChainId = request.data.chainId || defaultChainId || 1;

      // Construct full subname when ENS is enabled (e.g., "john.example.eth")
      const fullUsername = ensDomain ? `${username.trim()}.${ensDomain}` : username.trim();

      // Use Account.create which handles everything
      const accountInstance = await Account.create(
        {
          chainId: createChainId,
          apiKey,
          paymasterUrl: paymasters?.[createChainId]?.url,
          serverUrl,
          rpId,
          rpName,
        },
        {
          username: fullUsername,
        }
      );

      // Get full account data including credentialId and publicKey from stored accounts
      const storedAccounts = Account.getStoredAccounts(apiKey);
      const createdAccount = storedAccounts.find((acc) => acc.username === fullUsername);

      if (!createdAccount) {
        throw new Error('Failed to retrieve created account data');
      }

      // Return full account data - OnboardingDialog will pass it to onAccountCreationComplete
      return {
        address: accountInstance.address,
        credentialId: createdAccount.credentialId,
        username: fullUsername,
        publicKey: createdAccount.publicKey,
      };
    } catch (error) {
      console.error('Account creation failed:', error);
      setIsCreating(false);
      throw error;
    }
  };

  // Handle account creation completion (after subname registration if applicable)
  // Account data flows through from onCreateAccount - no intermediate state needed
  const handleAccountCreationComplete = async (accountData: CreatedAccountData) => {
    // Creation wrote the account + auth state to storage
    refreshAccounts();
    if (isWrongAccount(accountData.address, accountData.username)) return;
    // If silent mode, skip ConnectDialog and approve immediately
    if (request.data.silent) {
      setIsCreating(false);
      onApprove({
        accounts: [{ address: accountData.address }],
      });
      return;
    }

    // If SIWE is requested, show ConnectDialog for confirmation
    if (signInWithEthereumCapability) {
      setAuthenticatedAccountName(accountData.username || 'New Account');
      setAuthenticatedWalletAddress(accountData.address);
      setShowConnectDialog(true);
      setIsCreating(false);
      return;
    }

    // No SIWE: skip ConnectDialog and approve immediately in app-specific mode
    setIsCreating(false);
    onApprove({
      accounts: [{ address: accountData.address }],
    });
  };

  // Get config from request - capabilities is Record<string, unknown>
  const ensDomain = ens as string | undefined;
  const chainId = request.data.chainId || defaultChainId || 1;
  const subnameTextRecords = request.data.capabilities?.subnameTextRecords as
    | SubnameTextRecordCapabilityRequest
    | undefined;

  // Extract signInWithEthereum capability if present
  const signInWithEthereumCapability = request.data.capabilities?.signInWithEthereum as
    | SignInWithEthereumCapabilityRequest
    | undefined;

  // Build SIWE message from capability if present
  const siweMessage = useMemo(() => {
    if (!signInWithEthereumCapability || !authenticatedWalletAddress) return null;

    try {
      // Extract domain and URI from origin
      let defaultDomain: string;
      let defaultUri: string;

      try {
        const url = new URL(origin);
        defaultDomain = url.host;
        defaultUri = origin;
      } catch {
        defaultDomain = origin;
        defaultUri = origin;
      }

      // Convert hex chainId to number
      const chainIdNumber = ensureIntNumber(signInWithEthereumCapability.chainId);

      return createSiweMessage({
        address: authenticatedWalletAddress as `0x${string}`,
        chainId: chainIdNumber,
        domain: signInWithEthereumCapability.domain || defaultDomain,
        nonce: signInWithEthereumCapability.nonce,
        uri: signInWithEthereumCapability.uri || defaultUri,
        version: '1',
        statement: signInWithEthereumCapability.statement,
        issuedAt: signInWithEthereumCapability.issuedAt ? new Date(signInWithEthereumCapability.issuedAt) : new Date(),
        expirationTime: signInWithEthereumCapability.expirationTime
          ? new Date(signInWithEthereumCapability.expirationTime)
          : undefined,
        notBefore: signInWithEthereumCapability.notBefore
          ? new Date(signInWithEthereumCapability.notBefore)
          : undefined,
        requestId: signInWithEthereumCapability.requestId,
        resources: signInWithEthereumCapability.resources,
      });
    } catch (error) {
      console.error('Failed to build SIWE message:', error);
      return null;
    }
  }, [signInWithEthereumCapability, authenticatedWalletAddress, origin]);

  const siweWarning = useMemo(
    () =>
      getSiweOriginWarning(origin, {
        domain: signInWithEthereumCapability?.domain,
        uri: signInWithEthereumCapability?.uri,
      }),
    [origin, signInWithEthereumCapability]
  );

  // Handle SIWE sign action
  const handleSiweSign = async () => {
    if (!authenticatedWalletAddress || !siweMessage) return;

    setIsSiweSigning(true);
    setSiweStatus('Signing message...');

    try {
      // Restore account for signing
      const account = await getAccountForSigning(apiKey, targetChainId, paymasters?.[targetChainId]?.url);

      // Sign the SIWE message
      const signature = await account.signMessage(siweMessage);

      setSiweStatus('Sign-in successful!');

      // Build response per ERC-7846 format with SIWE capability
      onApprove({
        accounts: [
          {
            address: authenticatedWalletAddress,
            capabilities: {
              signInWithEthereum: {
                message: siweMessage,
                signature: signature as `0x${string}`,
              },
            },
          },
        ],
      });
    } catch (error) {
      console.error('SIWE signature failed:', error);
      setSiweStatus(`Error: ${(error as Error).message}`);
      setIsSiweSigning(false);
    }
  };

  // Handle SIWE cancel
  const handleSiweCancel = () => {
    if (!isSiweSigning) {
      setShowConnectDialog(false);
      setAuthenticatedAccountName(null);
      setAuthenticatedWalletAddress(null);
      setLoggingInAccount(null);
      setSiweStatus('');
      // Return to account selection
    }
  };

  // If showing confirmation dialog and SIWE capability is present, show SiweDialog
  // Note: We check signInWithEthereumCapability first, then siweMessage will be computed
  if (showConnectDialog && authenticatedWalletAddress && signInWithEthereumCapability) {
    // siweMessage should be available since authenticatedWalletAddress is set
    if (!siweMessage) {
      // This shouldn't happen normally, but if SIWE message couldn't be built, fall through to ConnectDialog
      console.error('SIWE capability present but message could not be built');
    } else {
      return (
        <SiweDialog
          open={true}
          onOpenChange={(newOpen) => {
            if (!newOpen) handleSiweCancel();
          }}
          message={siweMessage}
          origin={origin}
          appName={request.data.appName || 'dApp'}
          appLogoUrl={request.data.appLogoUrl ?? undefined}
          accountAddress={authenticatedWalletAddress}
          chainName={chainName}
          chainId={targetChainId}
          chainIcon={chainIcon}
          mainnetRpcUrl={getMainnetRpcUrl(apiKey)}
          onSign={handleSiweSign}
          onCancel={handleSiweCancel}
          isProcessing={isSiweSigning}
          siweStatus={siweStatus}
          canSign={!isSiweSigning}
          warningMessage={siweWarning}
        />
      );
    }
  }

  // If showing ConnectDialog confirmation (no SIWE), render that instead
  if (showConnectDialog && authenticatedWalletAddress) {
    return (
      <ConnectDialog
        open={true}
        onOpenChange={(newOpen) => {
          if (!newOpen) handleConnectCancel();
        }}
        appName={request.data.appName || 'dApp'}
        appLogoUrl={request.data.appLogoUrl ?? undefined}
        origin={origin}
        accountName={authenticatedAccountName || 'Account'}
        walletAddress={authenticatedWalletAddress}
        chainName={chainName}
        chainId={targetChainId}
        chainIcon={chainIcon}
        mainnetRpcUrl={getMainnetRpcUrl(apiKey)}
        onConnect={async () => handleConnectConfirm()}
        onCancel={handleConnectCancel}
        showPermissions={false}
        isProcessing={isConnecting}
      />
    );
  }

  if (cancelling) {
    const { requestId, account } = cancelling;
    return (
      <RecoveryCancelFlow
        requestId={requestId}
        openAccount={() => restoreStoredAccount(account, { chainId: targetChainId, apiKey, paymasters, serverUrl })}
        // The same stored passkey on another network, for a cancel sent there as a transaction.
        openAccountOn={(chainId) => restoreStoredAccount(account, { chainId, apiKey, paymasters, serverUrl })}
        connectedChainId={targetChainId}
        sponsoredOn={(chainId) => !!paymasters?.[chainId]?.url}
        ownerKey={storedPublicKeyOf(account, apiKey)}
        apiKey={apiKey}
        appName={request.data.appName}
        appLogoUrl={request.data.appLogoUrl}
        // The connect is still open: Not now and Done go back to it, and a failure stays on screen.
        onClose={() => setCancelling(null)}
        onDone={(_, { cancelledEverywhere }) => {
          // Not cancelled on every network that had it: the warning stays, read again.
          if (cancelledEverywhere) setVetoed((ids) => [...ids, requestId]);
          setCancelling(null);
          pendingRecoveries.retry();
        }}
      />
    );
  }

  if (recovery) {
    return (
      <RecoveryStartDialog
        open={open}
        onOpenChange={(newOpen) => {
          if (!newOpen) handleCancel();
        }}
        account={recovery.account}
        // Without a page of the app's own, the status asks the user for the app's link instead.
        approveUrl={recoveryApproveUrl}
        appName={request.data.appName}
        appLogoUrl={request.data.appLogoUrl}
        apiKey={apiKey}
        mainnetRpcUrl={getMainnetRpcUrl(apiKey)}
        onStart={handleStartRecovery}
        isStarting={isStartingRecovery}
        failure={recoveryFailed && { copy: recoveryFailed.copy, details: recoveryFailed.details }}
        requestId={recovery.requestId}
        onBack={() => {
          setRecovery(null);
          setRecoveryFailed(null);
        }}
        onClose={handleCancel}
        // From the connect screen, Done ends the connect as cancelled: nothing signed in.
        onDone={handleCancel}
        onStartAgain={() => {
          setRecoveryFailed(null);
          setRecovery((current) => ({ account: current?.account }));
        }}
        onOpenAccount={handleOpenRecoveredAccount}
        // Signing in with a passkey a recovery made shows where its request stands.
        onSignIn={handleImportAccount}
        isOpeningAccount={isImporting}
        oldPasskey={
          recovered ? (
            <RemoveOldPasskey
              account={recovered}
              chainId={targetChainId}
              networkName={chainName}
              sponsored={!!paymasters?.[targetChainId]?.url}
            />
          ) : undefined
        }
        onContinue={recovered ? () => continueWith(recovered) : undefined}
        chainId={targetChainId}
      />
    );
  }

  const notice = !welcomeEntry ? undefined : welcomeAddress.status === 'failed' ? (
    <RecoveryCheckFailed onRetry={welcomeAddress.retry} />
  ) : welcomeAddress.status === 'resolving' ? (
    <RecoveryChecking />
  ) : openRequests.length > 0 || readGaps.pendingIncomplete || readGaps.recentIncomplete ? (
    <RecoveryWarning
      requests={openRequests}
      onReview={(requestId) => welcomeAccount && setCancelling({ requestId, account: welcomeAccount })}
      stale={pendingRecoveries.status === 'pending' && !!pendingRecoveries.stale}
      {...readGaps}
      onRetry={pendingRecoveries.retry}
    />
  ) : pendingRecoveries.status === 'failed' ? (
    <RecoveryCheckFailed onRetry={pendingRecoveries.retry} />
  ) : pendingRecoveries.status === 'checking' ? (
    <RecoveryChecking />
  ) : undefined;

  return (
    <DefaultDialogComponent
      open={open}
      onOpenChange={(newOpen) => {
        if (!newOpen) handleCancel();
        else setOpen(newOpen);
      }}
      // OnboardingDialog brings its own DialogShell, which applies the
      // home-bar inset inside its own surface — the sheet must not add a
      // second one (see ShellDialog, which does the same for every other
      // revamped dialog).
      ownsBottomInset
      contentStyle={{
        width: 'fit-content',
        maxWidth: '450px',
        background: 'transparent',
        border: 'none',
        boxShadow: 'none',
      }}
      innerStyle={{ padding: 0, overflow: 'visible' }}
    >
      <OnboardingDialog
        // The SAME handleCancel the outside-click dismiss above already calls — the X is only a
        // visible affordance for the existing decline path, not a second one.
        onClose={handleCancel}
        onLostPasskey={recoveryApproveUrl ? () => setRecovery({}) : undefined}
        notice={notice}
        accounts={accounts}
        onAccountSelect={handleAccountSelect}
        loggingInAccount={loggingInAccount}
        onImportAccount={handleImportAccount}
        isImporting={isImporting}
        onCreateAccount={handleCreateAccount}
        onAccountCreationComplete={handleAccountCreationComplete}
        onAccountCreationError={() => setIsCreating(false)}
        isCreating={isCreating}
        ensDomain={ensDomain}
        chainId={chainId}
        mainnetRpcUrl={getMainnetRpcUrl(apiKey)}
        apiKey={apiKey}
        lastAuthenticatedCredentialId={lastAuthenticatedCredentialId}
        supportedChains={SUPPORTED_CHAINS.map((chain) => ({ id: chain.id }))}
        subnameTextRecords={subnameTextRecords}
        expectedAccount={expectedAccount}
        mismatchedAccount={mismatchedAccount ?? undefined}
        onRetryAccount={() => setMismatchedAccount(null)}
        signInError={signInError ?? undefined}
      />
    </DefaultDialogComponent>
  );
}

function SignatureDialogWrapper({
  request,
  onApprove,
  onReject,
  apiKey,
  defaultChainId,
  paymasters,
  appName,
  appLogoUrl,
  serverUrl,
}: {
  request: SignatureUIRequest;
  onApprove: (data: any, holdMs?: number) => void;
  onReject: (error?: Error) => void;
  apiKey?: string;
  defaultChainId?: number;
  paymasters?: Record<number, PaymasterConfig>;
  appName?: string;
  appLogoUrl?: string | null;
  serverUrl?: string;
}) {
  const [open, setOpen] = useState(true);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isSuccess, setIsSuccess] = useState(false);
  const [signatureStatus, setSignatureStatus] = useState<string>('');

  // Use chainId from request (current chain), fallback to defaultChainId
  const chainId = request.data.chainId || defaultChainId || 1;

  // Signs with the account this check passed (or the account screen switched to), so Sign waits for
  // it: a fresh restore at click time could still be the passkey that can't sign for the request.
  const { account, needsPasskey, restoreFailed, switchedTo, signingAccount } = useSigningAccount({
    apiKey,
    chainId,
    paymasterUrl: paymasters?.[chainId]?.url,
    address: request.data.address,
  });
  const chainName = getChainNameFromId(chainId);
  const chainIcon = useChainIconURI(chainId, apiKey, 24);

  const handleSign = async () => {
    setIsProcessing(true);
    setSignatureStatus('Signing message...');
    try {
      const signer = await signingAccount();

      // Sign the message
      const signature = await signer.signMessage(request.data.message, { address: request.data.address });

      setSignatureStatus('Signature successful!');
      // Deliver, then hold the tick (onApprove resolves now, defers teardown — no delay).
      onApprove(signature, SIGNED_TICK_MS);
      setIsSuccess(true);
    } catch (error) {
      console.error('Signature failed:', error);
      const errorObj = error instanceof Error ? error : new Error(String(error));
      setSignatureStatus(`Error: ${errorObj.message}`);
      if (isPasskeyCancel(error)) {
        onReject(UIError.userRejected('User cancelled the passkey prompt'));
      } else {
        // Internal error
        onReject(new UIError(standardErrorCodes.rpc.internal as UIErrorCode, errorObj.message));
      }
    } finally {
      setIsProcessing(false);
    }
  };

  const handleCancel = () => {
    setOpen(false);
    onReject(UIError.userRejected());
  };

  if (needsPasskey) {
    return (
      <PasskeySwitchDialog
        expectedAccount={request.data.address}
        apiKey={apiKey}
        chainId={chainId}
        paymasterUrl={paymasters?.[chainId]?.url}
        serverUrl={serverUrl}
        onSwitched={switchedTo}
        onCancel={handleCancel}
      />
    );
  }

  return (
    <SignatureDialog
      open={open}
      onOpenChange={(newOpen) => {
        if (!newOpen) handleCancel();
        else setOpen(newOpen);
      }}
      message={request.data.message}
      origin={typeof window !== 'undefined' ? window.location.origin : 'unknown'}
      appName={appName}
      appLogoUrl={appLogoUrl}
      accountAddress={request.data.address}
      chainName={chainName}
      chainId={chainId}
      chainIcon={chainIcon}
      mainnetRpcUrl={getMainnetRpcUrl(apiKey)}
      onSign={handleSign}
      onCancel={handleCancel}
      isProcessing={isProcessing}
      isSuccess={isSuccess}
      signatureStatus={signatureStatus}
      canSign={!isProcessing && (!!account || restoreFailed) && !!request.data.message}
    />
  );
}

function Eip712DialogWrapper({
  request,
  onApprove,
  onReject,
  apiKey,
  defaultChainId,
  paymasters,
  appName,
  appLogoUrl,
  serverUrl,
}: {
  request: TypedDataUIRequest;
  onApprove: (data: any, holdMs?: number) => void;
  onReject: (error?: Error) => void;
  apiKey?: string;
  defaultChainId?: number;
  paymasters?: Record<number, PaymasterConfig>;
  appName?: string;
  appLogoUrl?: string | null;
  serverUrl?: string;
}) {
  const [open, setOpen] = useState(true);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isSuccess, setIsSuccess] = useState(false);
  const [signatureStatus, setSignatureStatus] = useState<string>('');

  // Use chainId from request (current chain), fallback to defaultChainId
  const chainId = request.data.chainId || defaultChainId || 1;

  // Signs with the account this check passed (or the account screen switched to), so Sign waits for
  // it: a fresh restore at click time could still be the passkey that can't sign for the request.
  const { account, needsPasskey, restoreFailed, switchedTo, signingAccount } = useSigningAccount({
    apiKey,
    chainId,
    paymasterUrl: paymasters?.[chainId]?.url,
    address: request.data.address,
  });
  const chainName = getChainNameFromId(chainId);
  const chainIcon = useChainIconURI(chainId, apiKey, 24);

  const handleSign = async () => {
    setIsProcessing(true);
    setSignatureStatus('Signing typed data...');
    try {
      const signer = await signingAccount();

      // Parse typed data if it's a string
      const typedData =
        typeof request.data.typedData === 'string' ? JSON.parse(request.data.typedData) : request.data.typedData;

      // Sign the typed data
      const signature = await signer.signTypedData(
        {
          domain: typedData.domain,
          types: typedData.types,
          primaryType: typedData.primaryType,
          message: typedData.message,
        },
        { address: request.data.address }
      );

      setSignatureStatus('Signature successful!');
      // Deliver to the dApp, then hold the tick (no delay — see handleApprove).
      onApprove(signature, SIGNED_TICK_MS);
      setIsSuccess(true);
    } catch (error) {
      console.error('EIP-712 signature failed:', error);
      const errorObj = error instanceof Error ? error : new Error(String(error));
      setSignatureStatus(`Error: ${errorObj.message}`);
      if (isPasskeyCancel(error)) {
        onReject(UIError.userRejected('User cancelled the passkey prompt'));
      } else {
        // Internal error
        onReject(new UIError(standardErrorCodes.rpc.internal as UIErrorCode, errorObj.message));
      }
    } finally {
      setIsProcessing(false);
    }
  };

  const handleCancel = () => {
    setOpen(false);
    onReject(UIError.userRejected());
  };

  if (needsPasskey) {
    return (
      <PasskeySwitchDialog
        expectedAccount={request.data.address}
        apiKey={apiKey}
        chainId={chainId}
        paymasterUrl={paymasters?.[chainId]?.url}
        serverUrl={serverUrl}
        onSwitched={switchedTo}
        onCancel={handleCancel}
      />
    );
  }

  return (
    <Eip712Dialog
      open={open}
      onOpenChange={(newOpen) => {
        if (!newOpen) handleCancel();
        else setOpen(newOpen);
      }}
      typedDataJson={request.data.typedData}
      origin={typeof window !== 'undefined' ? window.location.origin : 'unknown'}
      appName={appName}
      appLogoUrl={appLogoUrl}
      accountAddress={request.data.address}
      chainName={chainName}
      chainId={chainId}
      chainIcon={chainIcon}
      mainnetRpcUrl={getMainnetRpcUrl(apiKey)}
      onSign={handleSign}
      onCancel={handleCancel}
      isProcessing={isProcessing}
      isSuccess={isSuccess}
      signatureStatus={signatureStatus}
      canSign={!isProcessing && (!!account || restoreFailed) && !!request.data.typedData}
    />
  );
}

function TransactionDialogWrapper({
  request,
  onApprove,
  onReject,
  onSubmissionInFlight,
  apiKey,
  defaultChainId,
  paymasters,
  appName,
  appLogoUrl,
  originLabel,
  serverUrl,
}: {
  request: TransactionUIRequest;
  onApprove: (data: any) => void;
  onReject: (error?: Error) => void;
  /** Marks the window where a signed submission is racing the UI (see request()). */
  onSubmissionInFlight?: (inFlight: boolean) => void;
  apiKey?: string;
  defaultChainId?: number;
  paymasters?: Record<number, PaymasterConfig>;
  appName?: string;
  appLogoUrl?: string | null;
  originLabel?: string;
  serverUrl?: string;
}) {
  const [open, setOpen] = useState(true);
  const [isProcessing, setIsProcessing] = useState(false);
  // Synchronous re-entry guard: isProcessing disables the button only after a
  // re-render, which is too soft a gate for a call that moves funds (permission
  // and EIP-7702 paths sign without a passkey prompt).
  const submittingRef = useRef(false);
  // Fee token state for ERC-20 paymaster
  const [feeTokens, setFeeTokens] = useState<FeeTokenOption[]>([]);
  const [feeTokensLoading, setFeeTokensLoading] = useState(false);

  const chainId = request.data.chainId || defaultChainId || 1;
  const viemChain = SUPPORTED_CHAINS.find((c) => c.id === chainId);
  const networkName = viemChain?.name || 'Unknown Network';

  // The paymaster of the request, url and context together (EIP-5792
  // paymasterService capability first, then the one configured for the chain).
  // Taking the two halves apart let a capabilities url pick up a context written
  // for a different paymaster.
  const { url: effectivePaymasterUrl, context: effectivePaymasterContext } = useMemo(
    () => resolvePaymaster(request.data.capabilities?.paymasterService, paymasters?.[chainId]),
    [request.data.capabilities?.paymasterService, paymasters, chainId]
  );

  const isSponsored = !!effectivePaymasterUrl;

  // Restored with effectivePaymasterUrl (stable), not computedPaymasterUrl: re-restoring when the
  // user changes fee token would re-run gas estimation in a dependency cycle.
  const { account, needsPasskey, switchedTo } = useSigningAccount({
    apiKey,
    chainId,
    paymasterUrl: effectivePaymasterUrl,
    address: request.data.from,
  });

  // Transform calls to transactions format expected by dialog
  const transactions = useMemo(
    () =>
      request.data.calls.map((call) => ({
        to: call.to,
        data: call.data,
        value: call.value,
        chainId: request.data.chainId,
      })),
    [request.data.calls, request.data.chainId]
  );

  // Convert transactions to call format for Account operations
  const transactionCalls = useMemo(() => {
    return request.data.calls.map((call) => ({
      to: call.to as Address,
      value: call.value ? BigInt(call.value) : undefined, // Convert string wei to bigint
      data: (call.data || '0x') as Hex,
    }));
  }, [request.data.calls]);

  // Permission ID for permission-based execution
  const permissionId = request.data.capabilities?.permissions?.id as Hex | undefined;

  const {
    onBehalfOf,
    loading: onBehalfOfLoading,
    problem: permissionProblem,
  } = usePermissionExecution({
    permissionId,
    apiKey,
    chainId,
    from: request.data.from as Address | undefined,
    calls: transactionCalls,
  });

  const {
    assetsOut,
    assetsIn,
    error: assetPreviewError,
    simulated: assetPreviewSimulated,
    willRevert: assetPreviewWillRevert,
  } = useAssetPreview({
    // Under a permission the calls execute as the granter, so the balance changes are theirs.
    // Left undefined until the granter resolves: simulating from the spender would preview the
    // wrong account.
    account: permissionId ? onBehalfOf : (request.data.from as Address | undefined),
    calls: transactionCalls,
    chainId,
    apiKey,
  });

  // Use gas estimation hook for parallel ETH and ERC-20 estimation
  const {
    gasFee,
    gasFeeLoading,
    gasEstimationError,
    tokenEstimates,
    selectedFeeToken,
    setSelectedFeeToken,
    isPayingWithErc20,
    refetch: retryEstimation,
    markFeeRefused,
    estimatingTokenCosts,
  } = useGasEstimation({
    account,
    transactionCalls,
    chainId,
    apiKey,
    feeTokens,
    isSponsored,
    permissionId,
    address: request.data.from,
    onFeeTokensUpdate: setFeeTokens,
  });

  // Compute paymaster URL based on fee token selection (for ERC-20 paymaster)
  const computedPaymasterUrl = useMemo(() => {
    // If already sponsored via capabilities or config, use that
    if (effectivePaymasterUrl) return effectivePaymasterUrl;

    // If user selected an ERC-20 token (non-native), use ERC-20 paymaster
    if (selectedFeeToken && !selectedFeeToken.isNative) {
      return jawPaymasterUrl(chainId, apiKey);
    }

    // Native ETH - no paymaster needed
    return undefined;
  }, [effectivePaymasterUrl, selectedFeeToken, chainId, apiKey]);

  // Compute paymaster context based on fee token selection
  const computedPaymasterContext = useMemo(() => {
    // If using ERC-20 paymaster, include token address and gas amount in context
    if (selectedFeeToken && !selectedFeeToken.isNative) {
      // Use the actual estimate from tokenEstimates if available
      const estimate = tokenEstimates.find(
        (e) => e.tokenAddress.toLowerCase() === selectedFeeToken.address.toLowerCase()
      );

      if (estimate) {
        return buildErc20PaymasterContext(estimate);
      }

      // No estimate yet: omit `gas` so Account.createErc20ApprovalCall estimates
      // the worst-case ceiling itself, instead of a client-side USD guess that
      // ignores the exchange rate and can under-approve.
      return { token: selectedFeeToken.address };
    }
    return effectivePaymasterContext;
  }, [selectedFeeToken, effectivePaymasterContext, tokenEstimates]);

  // Fetch fee tokens when not sponsored (for ERC-20 paymaster option)
  useEffect(() => {
    // Skip if already sponsored via capabilities or config
    if (effectivePaymasterUrl) return;

    let isMounted = true;

    const fetchFeeTokensData = async () => {
      setFeeTokensLoading(true);
      try {
        // Fetch capabilities from JAW RPC
        const capabilities = await handleGetCapabilitiesRequest(
          { method: 'wallet_getCapabilities', params: [] },
          apiKey || '',
          true // showTestnets
        );

        const chainIdHex = `0x${chainId.toString(16)}` as `0x${string}`;
        const feeTokenCap = capabilities?.[chainIdHex]?.feeToken;

        if (!feeTokenCap?.supported) {
          if (isMounted) setFeeTokensLoading(false);
          return;
        }

        // Get RPC URL for balance fetching
        const rpcUrl =
          buildChainConfigFromApiKey(chainId, apiKey).rpcUrl ||
          viemChain?.rpcUrls?.default?.http?.[0] ||
          `https://eth.llamarpc.com`;

        const tokensWithBalances = await loadFeeTokenOptions({
          capability: feeTokenCap,
          account: request.data.from,
          chainId,
          rpcUrl,
          apiKey,
          showTestnets: true,
        });

        if (isMounted) {
          setFeeTokens(tokensWithBalances);
          // Note: Initial token selection is handled by useGasEstimation hook
        }
      } catch (error) {
        console.warn('[TransactionDialogWrapper] Failed to fetch fee tokens:', error);
      } finally {
        if (isMounted) setFeeTokensLoading(false);
      }
    };

    fetchFeeTokensData();

    return () => {
      isMounted = false;
    };
  }, [chainId, apiKey, request.data.from, effectivePaymasterUrl, viemChain]);

  // Note: Gas estimation is now handled by useGasEstimation hook

  const handleConfirm = async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setIsProcessing(true);
    onSubmissionInFlight?.(true);
    try {
      if (!account) {
        throw new Error('Account not initialized');
      }

      // Check if permissions capability is provided
      const permissionId = request.data.capabilities?.permissions?.id;

      const result = await account.sendCalls(
        transactionCalls,
        { permissionId, from: request.data.from },
        computedPaymasterUrl,
        computedPaymasterContext
      );

      onApprove({
        id: result.id,
        chainId: result.chainId,
      });
    } catch (error) {
      console.error('Transaction failed:', error);
      // The paymaster refused the fee token: the dialog stays open on another token to pay with.
      if (markFeeRefused(error)) return;
      const errorObj = error instanceof Error ? error : new Error(String(error));
      const errorMessage = errorObj.message;
      if (isPasskeyCancel(error)) {
        onReject(UIError.userRejected('User cancelled the passkey prompt'));
      } else if (
        errorMessage.includes('AA21') ||
        errorMessage.includes("didn't pay prefund") ||
        errorMessage.includes('insufficient') ||
        errorMessage.includes('exceeds balance')
      ) {
        // Transaction rejected due to funds/gas issues
        onReject(new UIError(standardErrorCodes.rpc.transactionRejected as UIErrorCode, errorMessage));
      } else {
        // Internal error
        onReject(new UIError(standardErrorCodes.rpc.internal as UIErrorCode, errorMessage));
      }
    } finally {
      // Order matters: onApprove/onReject settled above, so clearing the in-flight
      // flag here never opens a window where a boundary crash could mis-settle.
      onSubmissionInFlight?.(false);
      submittingRef.current = false;
      setIsProcessing(false);
    }
  };

  const handleCancel = () => {
    // The disabled/dismissable gates commit a render late; a same-tick cancel must
    // not settle "rejected" while the signed submission proceeds and lands on chain.
    if (submittingRef.current) return;
    setOpen(false);
    onReject(UIError.userRejected());
  };

  // Determine if fee token selector should be shown (not sponsored and has fee tokens)
  const showFeeTokenSelector = !isSponsored && feeTokens.length > 0;

  if (needsPasskey) {
    return (
      <PasskeySwitchDialog
        expectedAccount={request.data.from}
        apiKey={apiKey}
        chainId={chainId}
        paymasterUrl={effectivePaymasterUrl}
        serverUrl={serverUrl}
        onSwitched={switchedTo}
        onCancel={handleCancel}
      />
    );
  }

  return (
    <TransactionDialog
      open={open}
      onOpenChange={(newOpen) => {
        if (!newOpen) handleCancel();
        else setOpen(newOpen);
      }}
      transactions={transactions}
      capabilities={request.data.capabilities}
      walletAddress={request.data.from}
      gasFee={gasFee}
      gasFeeLoading={gasFeeLoading}
      gasEstimationError={gasEstimationError}
      onRetryEstimation={retryEstimation}
      estimatingTokenCosts={estimatingTokenCosts}
      sponsored={isSponsored}
      assetsOut={assetsOut}
      assetsIn={assetsIn}
      assetPreviewError={assetPreviewError}
      assetPreviewSimulated={assetPreviewSimulated}
      assetPreviewWillRevert={assetPreviewWillRevert}
      onBehalfOf={onBehalfOf}
      onBehalfOfLoading={onBehalfOfLoading}
      permissionProblem={permissionProblem}
      onConfirm={handleConfirm}
      onCancel={handleCancel}
      isProcessing={isProcessing}
      networkName={networkName}
      mainnetRpcUrl={getMainnetRpcUrl(apiKey)}
      apiKey={apiKey}
      // Fee token props for ERC-20 paymaster
      feeTokens={feeTokens}
      feeTokensLoading={feeTokensLoading}
      selectedFeeToken={selectedFeeToken}
      onFeeTokenSelect={setSelectedFeeToken}
      showFeeTokenSelector={showFeeTokenSelector}
      isPayingWithErc20={isPayingWithErc20}
      nativeCurrencySymbol={viemChain?.nativeCurrency?.symbol}
      appName={appName}
      appLogoUrl={appLogoUrl}
      origin={typeof window !== 'undefined' ? window.location.origin : 'unknown'}
      originLabel={originLabel}
    />
  );
}

// SendTransactionDialogWrapper - handles eth_sendTransaction (legacy single transaction)
function SendTransactionDialogWrapper({
  request,
  onApprove,
  onReject,
  onSubmissionInFlight,
  apiKey,
  defaultChainId,
  paymasters,
  appName,
  appLogoUrl,
  originLabel,
  serverUrl,
}: {
  request: SendTransactionUIRequest;
  onApprove: (data: any) => void;
  onReject: (error?: Error) => void;
  /** Marks the window where a signed submission is racing the UI (see request()). */
  onSubmissionInFlight?: (inFlight: boolean) => void;
  apiKey?: string;
  defaultChainId?: number;
  paymasters?: Record<number, PaymasterConfig>;
  appName?: string;
  appLogoUrl?: string | null;
  originLabel?: string;
  serverUrl?: string;
}) {
  const [open, setOpen] = useState(true);
  const [isProcessing, setIsProcessing] = useState(false);
  // Synchronous re-entry guard: isProcessing disables the button only after a
  // re-render, which is too soft a gate for a call that moves funds (permission
  // and EIP-7702 paths sign without a passkey prompt).
  const submittingRef = useRef(false);
  // Fee token state for ERC-20 paymaster
  const [feeTokens, setFeeTokens] = useState<FeeTokenOption[]>([]);
  const [feeTokensLoading, setFeeTokensLoading] = useState(false);

  const chainId = request.data.chainId || defaultChainId || 1;
  const viemChain = SUPPORTED_CHAINS.find((c) => c.id === chainId);
  const networkName = viemChain?.name || 'Unknown Network';

  // The paymaster of the request, url and context together (EIP-5792
  // paymasterService capability first, then the one configured for the chain).
  // Taking the two halves apart let a capabilities url pick up a context written
  // for a different paymaster.
  const { url: effectivePaymasterUrl, context: effectivePaymasterContext } = useMemo(
    () => resolvePaymaster(request.data.capabilities?.paymasterService, paymasters?.[chainId]),
    [request.data.capabilities?.paymasterService, paymasters, chainId]
  );

  const isSponsored = !!effectivePaymasterUrl;

  // Restored with effectivePaymasterUrl (stable), not computedPaymasterUrl: re-restoring when the
  // user changes fee token would re-run gas estimation in a dependency cycle.
  const { account, needsPasskey, switchedTo } = useSigningAccount({
    apiKey,
    chainId,
    paymasterUrl: effectivePaymasterUrl,
    address: request.data.from,
  });

  // Transform eth_sendTransaction data to transactions format expected by dialog
  const transactions = useMemo(
    () => [
      {
        to: request.data.to,
        data: request.data.data,
        value: request.data.value,
        chainId: request.data.chainId,
      },
    ],
    [request.data]
  );

  // Convert to call format for Account operations
  const transactionCalls = useMemo(
    () => [
      {
        to: request.data.to as Address,
        value: request.data.value ? BigInt(request.data.value) : undefined, // Convert string wei to bigint
        data: (request.data.data || '0x') as Hex,
      },
    ],
    [request.data]
  );

  const {
    assetsOut,
    assetsIn,
    error: assetPreviewError,
    simulated: assetPreviewSimulated,
    willRevert: assetPreviewWillRevert,
  } = useAssetPreview({
    account: request.data.from as Address | undefined,
    calls: transactionCalls,
    chainId,
    apiKey,
  });

  // Use gas estimation hook for parallel ETH and ERC-20 estimation
  const {
    gasFee,
    gasFeeLoading,
    gasEstimationError,
    tokenEstimates,
    selectedFeeToken,
    setSelectedFeeToken,
    isPayingWithErc20,
    refetch: retryEstimation,
    markFeeRefused,
    estimatingTokenCosts,
  } = useGasEstimation({
    account,
    transactionCalls,
    chainId,
    apiKey,
    feeTokens,
    isSponsored,
    address: request.data.from,
    onFeeTokensUpdate: setFeeTokens,
  });

  // Compute paymaster URL based on fee token selection (for ERC-20 paymaster)
  const computedPaymasterUrl = useMemo(() => {
    // If already sponsored via capabilities or config, use that
    if (effectivePaymasterUrl) return effectivePaymasterUrl;

    // If user selected an ERC-20 token (non-native), use ERC-20 paymaster
    if (selectedFeeToken && !selectedFeeToken.isNative) {
      return jawPaymasterUrl(chainId, apiKey);
    }

    // Native ETH - no paymaster needed
    return undefined;
  }, [effectivePaymasterUrl, selectedFeeToken, chainId, apiKey]);

  // Compute paymaster context based on fee token selection
  const computedPaymasterContext = useMemo(() => {
    // If using ERC-20 paymaster, include token address and gas amount in context
    if (selectedFeeToken && !selectedFeeToken.isNative) {
      // Use the actual estimate from tokenEstimates if available
      const estimate = tokenEstimates.find(
        (e) => e.tokenAddress.toLowerCase() === selectedFeeToken.address.toLowerCase()
      );

      if (estimate) {
        return buildErc20PaymasterContext(estimate);
      }

      // No estimate yet: omit `gas` so Account.createErc20ApprovalCall estimates
      // the worst-case ceiling itself, instead of a client-side USD guess that
      // ignores the exchange rate and can under-approve.
      return { token: selectedFeeToken.address };
    }
    return effectivePaymasterContext;
  }, [selectedFeeToken, effectivePaymasterContext, tokenEstimates]);

  // Fetch fee tokens when not sponsored (for ERC-20 paymaster option)
  useEffect(() => {
    // Skip if already sponsored via capabilities or config
    if (effectivePaymasterUrl) return;

    let isMounted = true;

    const fetchFeeTokensData = async () => {
      setFeeTokensLoading(true);
      try {
        // Fetch capabilities from JAW RPC
        const capabilities = await handleGetCapabilitiesRequest(
          { method: 'wallet_getCapabilities', params: [] },
          apiKey || '',
          true // showTestnets
        );

        const chainIdHex = `0x${chainId.toString(16)}` as `0x${string}`;
        const feeTokenCap = capabilities?.[chainIdHex]?.feeToken;

        if (!feeTokenCap?.supported) {
          if (isMounted) setFeeTokensLoading(false);
          return;
        }

        // Get RPC URL for balance fetching
        const rpcUrl =
          buildChainConfigFromApiKey(chainId, apiKey).rpcUrl ||
          viemChain?.rpcUrls?.default?.http?.[0] ||
          `https://eth.llamarpc.com`;

        const tokensWithBalances = await loadFeeTokenOptions({
          capability: feeTokenCap,
          account: request.data.from,
          chainId,
          rpcUrl,
          apiKey,
          showTestnets: true,
        });

        if (isMounted) {
          setFeeTokens(tokensWithBalances);
          // Note: Initial token selection is handled by useGasEstimation hook
        }
      } catch (error) {
        console.warn('[SendTransactionDialogWrapper] Failed to fetch fee tokens:', error);
      } finally {
        if (isMounted) setFeeTokensLoading(false);
      }
    };

    fetchFeeTokensData();

    return () => {
      isMounted = false;
    };
  }, [chainId, apiKey, request.data.from, effectivePaymasterUrl, viemChain]);

  // Note: Gas estimation is now handled by useGasEstimation hook

  const handleConfirm = async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setIsProcessing(true);
    onSubmissionInFlight?.(true);
    try {
      if (!account) {
        throw new Error('Account not initialized');
      }

      const txHash = await account.sendTransaction(
        transactionCalls,
        computedPaymasterUrl,
        computedPaymasterContext,
        request.data.from
      );

      onApprove(txHash);
    } catch (error) {
      console.error('Transaction failed:', error);
      // The paymaster refused the fee token: the dialog stays open on another token to pay with.
      if (markFeeRefused(error)) return;
      const errorObj = error instanceof Error ? error : new Error(String(error));
      const errorMessage = errorObj.message;
      if (isPasskeyCancel(error)) {
        onReject(UIError.userRejected('User cancelled the passkey prompt'));
      } else if (
        errorMessage.includes('AA21') ||
        errorMessage.includes("didn't pay prefund") ||
        errorMessage.includes('insufficient') ||
        errorMessage.includes('exceeds balance')
      ) {
        // Transaction rejected due to funds/gas issues
        onReject(new UIError(standardErrorCodes.rpc.transactionRejected as UIErrorCode, errorMessage));
      } else {
        // Internal error
        onReject(new UIError(standardErrorCodes.rpc.internal as UIErrorCode, errorMessage));
      }
    } finally {
      // Order matters: onApprove/onReject settled above, so clearing the in-flight
      // flag here never opens a window where a boundary crash could mis-settle.
      onSubmissionInFlight?.(false);
      submittingRef.current = false;
      setIsProcessing(false);
    }
  };

  const handleCancel = () => {
    // The disabled/dismissable gates commit a render late; a same-tick cancel must
    // not settle "rejected" while the signed submission proceeds and lands on chain.
    if (submittingRef.current) return;
    setOpen(false);
    onReject(UIError.userRejected());
  };

  // Determine if fee token selector should be shown (not sponsored and has fee tokens)
  const showFeeTokenSelector = !isSponsored && feeTokens.length > 0;

  if (needsPasskey) {
    return (
      <PasskeySwitchDialog
        expectedAccount={request.data.from}
        apiKey={apiKey}
        chainId={chainId}
        paymasterUrl={effectivePaymasterUrl}
        serverUrl={serverUrl}
        onSwitched={switchedTo}
        onCancel={handleCancel}
      />
    );
  }

  return (
    <TransactionDialog
      open={open}
      onOpenChange={(newOpen) => {
        if (!newOpen) handleCancel();
        else setOpen(newOpen);
      }}
      transactions={transactions}
      walletAddress={request.data.from}
      gasFee={gasFee}
      gasFeeLoading={gasFeeLoading}
      gasEstimationError={gasEstimationError}
      onRetryEstimation={retryEstimation}
      estimatingTokenCosts={estimatingTokenCosts}
      sponsored={isSponsored}
      assetsOut={assetsOut}
      assetsIn={assetsIn}
      assetPreviewError={assetPreviewError}
      assetPreviewSimulated={assetPreviewSimulated}
      assetPreviewWillRevert={assetPreviewWillRevert}
      onConfirm={handleConfirm}
      onCancel={handleCancel}
      isProcessing={isProcessing}
      networkName={networkName}
      mainnetRpcUrl={getMainnetRpcUrl(apiKey)}
      apiKey={apiKey}
      // Fee token props for ERC-20 paymaster
      feeTokens={feeTokens}
      feeTokensLoading={feeTokensLoading}
      selectedFeeToken={selectedFeeToken}
      onFeeTokenSelect={setSelectedFeeToken}
      showFeeTokenSelector={showFeeTokenSelector}
      isPayingWithErc20={isPayingWithErc20}
      nativeCurrencySymbol={viemChain?.nativeCurrency?.symbol}
      appName={appName}
      appLogoUrl={appLogoUrl}
      origin={typeof window !== 'undefined' ? window.location.origin : 'unknown'}
      originLabel={originLabel}
    />
  );
}

// Known function selectors mapping
function PermissionDialogWrapper({
  request,
  onApprove,
  onReject,
  onSubmissionInFlight,
  apiKey,
  defaultChainId,
  paymasters,
  appName,
  appLogoUrl,
  serverUrl,
}: {
  request: PermissionUIRequest;
  onApprove: (data: any) => void;
  onReject: (error?: Error) => void;
  onSubmissionInFlight?: (inFlight: boolean) => void;
  apiKey?: string;
  defaultChainId?: number;
  paymasters?: Record<number, PaymasterConfig>;
  appName?: string;
  appLogoUrl?: string | null;
  serverUrl?: string;
}) {
  const [open, setOpen] = useState(true);
  const [isProcessing, setIsProcessing] = useState(false);
  const [status, setStatus] = useState<string>('');
  const [tokenInfoMap, setTokenInfoMap] = useState<TokenInfoMap>({});
  const [isLoadingTokenInfo, setIsLoadingTokenInfo] = useState(true);
  const [feeTokens, setFeeTokens] = useState<FeeTokenOption[]>([]);
  const [feeTokensLoading, setFeeTokensLoading] = useState(true);
  // Synchronous re-entry guard: isProcessing disables the buttons only after a
  // re-render, which is too soft a gate for a grant that delegates authority on-chain.
  const submittingRef = useRef(false);

  // The note as the grant will store it; a note that breaks the rule is refused on open.
  const grantNote = useGrantNote(request.data.note, (reason) =>
    onReject(new UIError(standardErrorCodes.rpc.invalidParams as UIErrorCode, reason))
  );

  // The token swaps under the grant may buy, shown only. One that is not an address is refused on
  // open, as the keys popup does.
  const swapDestination = swapDestinationOf(request.data.capabilities?.swapDestination);
  useRefuseOnce(
    swapDestination === null ? 'capabilities.swapDestination must be a token address' : undefined,
    (reason) => onReject(new UIError(standardErrorCodes.rpc.invalidParams as UIErrorCode, reason))
  );

  // chainId can be number or hex string (like '0x1')
  const requestChainId = request.data.chainId;
  const chainId =
    typeof requestChainId === 'string'
      ? parseInt(requestChainId, requestChainId.startsWith('0x') ? 16 : 10)
      : requestChainId || defaultChainId || 1;
  const viemChain = SUPPORTED_CHAINS.find((c) => c.id === chainId);
  const networkName = viemChain?.name || 'Unknown Network';

  // Get native token symbol from feeTokens, falling back to chain's native currency
  const nativeToken = feeTokens?.find((t) => t.isNative);
  const nativeSymbol = nativeToken?.symbol || viemChain?.nativeCurrency?.symbol || 'ETH';

  // The paymaster of the request, url and context together (EIP-5792
  // paymasterService capability first, then the one configured for the chain).
  // Taking the two halves apart let a capabilities url pick up a context written
  // for a different paymaster.
  const { url: effectivePaymasterUrl, context: effectivePaymasterContext } = useMemo(
    () => resolvePaymaster(request.data.capabilities?.paymasterService, paymasters?.[chainId]),
    [request.data.capabilities?.paymasterService, paymasters, chainId]
  );

  // Check if this is a sponsored transaction (paymaster provided)
  const isSponsored = !!effectivePaymasterUrl;

  // Restored with effectivePaymasterUrl (stable), not computedPaymasterUrl: re-restoring when the
  // user changes fee token would re-run gas estimation in a dependency cycle.
  const { account, needsPasskey, switchedTo } = useSigningAccount({
    apiKey,
    chainId,
    paymasterUrl: effectivePaymasterUrl,
    address: request.data.address,
  });

  // The transfer to the spender the request asked for, sized before the screen renders so the
  // screen shows it and the grant sends exactly that.
  const { quote: prefundQuote, loading: prefundLoading } = useSpenderPrefund({
    account,
    enabled: request.data.capabilities?.prefundSpender === true,
    spender: request.data.spender as Address,
    permissions: request.data.permissions,
    address: request.data.address as Address,
  });
  const prefund = useMemo(
    () =>
      prefundQuote?.kind === 'transfer'
        ? { token: prefundQuote.token, spender: prefundQuote.spender, amount: prefundQuote.amount }
        : null,
    [prefundQuote]
  );

  // Build the actual permission grant call for gas estimation
  // This uses the real approve() call data to PERMISSIONS_MANAGER_ADDRESS
  const transactionCalls = useMemo(() => {
    // Need account address to build the call - will be empty until account is initialized
    if (!request.data.address) return [];

    try {
      const permissionCall = buildGrantPermissionCall(
        request.data.address as Address,
        request.data.spender as Address,
        request.data.expiry,
        request.data.permissions
      );
      // The transfer is part of what this transaction costs, so the fee is estimated with it in.
      return prefund ? [spenderPrefundCall(prefund), permissionCall] : [permissionCall];
    } catch (error) {
      console.warn('[PermissionDialogWrapper] Failed to build permission grant call:', error);
      return [];
    }
  }, [request.data.address, request.data.spender, request.data.expiry, request.data.permissions, prefund]);

  // Use the gas estimation hook for both ETH and ERC-20 cost estimation
  const {
    gasFee,
    gasFeeLoading,
    gasEstimationError,
    tokenEstimates,
    selectedFeeToken,
    setSelectedFeeToken,
    isPayingWithErc20,
    refetch: retryEstimation,
    markFeeRefused,
    estimatingTokenCosts,
  } = useGasEstimation({
    account,
    transactionCalls,
    chainId,
    apiKey,
    feeTokens,
    isSponsored,
    address: request.data.address,
    onFeeTokensUpdate: setFeeTokens,
  });

  // Compute paymaster URL based on fee token selection (for ERC-20 paymaster)
  const computedPaymasterUrl = useMemo(() => {
    // If already sponsored via capabilities or config, use that
    if (effectivePaymasterUrl) return effectivePaymasterUrl;

    // If user selected an ERC-20 token (non-native), use ERC-20 paymaster
    if (selectedFeeToken && !selectedFeeToken.isNative) {
      return jawPaymasterUrl(chainId, apiKey);
    }

    // Native ETH - no paymaster needed
    return undefined;
  }, [effectivePaymasterUrl, selectedFeeToken, chainId, apiKey]);

  // Compute paymaster context based on fee token selection
  const computedPaymasterContext = useMemo(() => {
    // If using ERC-20 paymaster, include token address and gas amount in context
    if (selectedFeeToken && !selectedFeeToken.isNative) {
      // Use the actual estimate from tokenEstimates if available
      const estimate = tokenEstimates.find(
        (e) => e.tokenAddress.toLowerCase() === selectedFeeToken.address.toLowerCase()
      );

      if (estimate) {
        return buildErc20PaymasterContext(estimate);
      }

      // No estimate yet: omit `gas` so Account.createErc20ApprovalCall estimates
      // the worst-case ceiling itself, instead of a client-side USD guess that
      // ignores the exchange rate and can under-approve.
      return { token: selectedFeeToken.address };
    }
    return effectivePaymasterContext;
  }, [selectedFeeToken, effectivePaymasterContext, tokenEstimates]);

  const chain = useMemo(
    () => buildChainConfigFromApiKey(chainId, apiKey, computedPaymasterUrl),
    [chainId, apiKey, computedPaymasterUrl]
  );

  // Get spends array from request (now using spends plural)
  // Memoized because both keys are optional: `?? []` on an absent key returns a new array every
  // render, and these feed effect dependency arrays. A calls-only grant otherwise re-triggered the
  // token-info effect from its own setState, forever.
  const spendsData = useMemo(() => request.data.permissions.spends ?? [], [request.data.permissions.spends]);

  // Get calls array from request
  const callsData = useMemo(() => request.data.permissions.calls ?? [], [request.data.permissions.calls]);

  // Fetch token info for all unique tokens in spends
  useEffect(() => {
    // Bail rather than passing an empty URL down: getPublicClient attaches the chain
    // definition, so an empty URL would resolve to the chain's public RPC instead of
    // the proxy. Nothing to read without a configured endpoint.
    const rpcUrl = chain.rpcUrl;
    if ((spendsData.length === 0 && callsData.length === 0 && !swapDestination) || !rpcUrl) {
      setIsLoadingTokenInfo(false);
      return;
    }

    let isMounted = true;
    setIsLoadingTokenInfo(true);

    const fetchAllTokenInfo = async () => {
      const newTokenInfoMap: TokenInfoMap = {};

      // Get unique token addresses
      // Call targets are looked up too: a target that is a token should read as "USDC", not as a
      // raw address. A non-token contract simply fails the reads and falls back to its address.
      const uniqueTokens = Array.from(
        new Set([
          ...spendsData.map((spend) => spend.token),
          ...callsData.map((call) => call.target).filter((t) => t && !isWildcard(t)),
          ...(swapDestination ? [swapDestination] : []),
        ])
      ) as string[];

      // Resolved in one pass rather than token-by-token: the shared client folds every
      // decimals/symbol read issued in this tick into a single Multicall3 request, so N
      // tokens cost one round-trip instead of 2N sequential ones.
      const publicClient = getPublicClient(chainId, rpcUrl);

      const pending: string[] = [];
      for (const tokenAddress of uniqueTokens) {
        if (tokenInfoMap[tokenAddress]) {
          newTokenInfoMap[tokenAddress] = tokenInfoMap[tokenAddress];
        } else if (isNativeToken(tokenAddress)) {
          newTokenInfoMap[tokenAddress] = {
            decimals: viemChain?.nativeCurrency?.decimals ?? 18,
            symbol: viemChain?.nativeCurrency?.symbol || 'ETH',
          };
        } else {
          pending.push(tokenAddress);
        }
      }

      await Promise.all(
        pending.map(async (tokenAddress) => {
          try {
            const [decimals, symbol] = await Promise.all([
              publicClient.readContract({ address: tokenAddress as Address, abi: erc20Abi, functionName: 'decimals' }),
              publicClient.readContract({ address: tokenAddress as Address, abi: erc20Abi, functionName: 'symbol' }),
            ]);
            newTokenInfoMap[tokenAddress] = { decimals, symbol };
          } catch {
            // Not an ERC-20 (or unreachable): unnamed, and decimals unknown, so the UI shows the
            // address and the raw allowance rather than a figure scaled by a guessed 18.
            newTokenInfoMap[tokenAddress] = { decimals: null, symbol: '' };
          }
        })
      );

      if (isMounted) {
        setTokenInfoMap((prev) => ({ ...prev, ...newTokenInfoMap }));
        setIsLoadingTokenInfo(false);
      }
    };

    fetchAllTokenInfo();

    return () => {
      isMounted = false;
    };
  }, [chainId, spendsData, callsData, swapDestination, chain.rpcUrl, viemChain]);

  // Fetch fee tokens from capabilities (same pattern as TransactionDialogWrapper)
  useEffect(() => {
    let isMounted = true;

    const fetchFeeTokensData = async () => {
      if (!viemChain || !apiKey) {
        setFeeTokensLoading(false);
        return;
      }

      // If sponsored, no need to fetch fee tokens
      if (effectivePaymasterUrl) {
        setFeeTokensLoading(false);
        return;
      }

      try {
        setFeeTokensLoading(true);

        // Fetch capabilities from JAW RPC
        const capabilities = await handleGetCapabilitiesRequest(
          { method: 'wallet_getCapabilities', params: [] },
          apiKey || '',
          true // showTestnets
        );

        const chainIdHex = `0x${chainId.toString(16)}` as `0x${string}`;
        const feeTokenCap = capabilities?.[chainIdHex]?.feeToken;

        if (!feeTokenCap?.supported) {
          if (isMounted) setFeeTokensLoading(false);
          return;
        }

        // Get RPC URL for balance fetching
        const rpcUrl =
          buildChainConfigFromApiKey(chainId, apiKey).rpcUrl ||
          viemChain?.rpcUrls?.default?.http?.[0] ||
          `https://eth.llamarpc.com`;

        const tokensWithBalances = await loadFeeTokenOptions({
          capability: feeTokenCap,
          account: request.data.address,
          chainId,
          rpcUrl,
          apiKey,
          showTestnets: true,
        });

        if (isMounted) {
          setFeeTokens(tokensWithBalances);
          // Note: Initial token selection is handled by useGasEstimation hook
        }
      } catch (error) {
        console.warn('[PermissionDialogWrapper] Failed to fetch fee tokens:', error);
      } finally {
        if (isMounted) setFeeTokensLoading(false);
      }
    };

    fetchFeeTokensData();

    return () => {
      isMounted = false;
    };
  }, [chainId, apiKey, request.data.address, effectivePaymasterUrl, viemChain]);

  // Note: Gas estimation is now handled by useGasEstimation hook

  // Convert to SpendPermission array format expected by PermissionDialog
  const spends = useMemo(
    () =>
      spendsData.map((spend) => {
        const tokenInfo =
          tokenInfoMap[spend.token] ||
          (isNativeToken(spend.token)
            ? {
                decimals: viemChain?.nativeCurrency?.decimals ?? 18,
                symbol: nativeSymbol,
              }
            : { decimals: null, symbol: '' });

        const allowance = BigInt(spend.allowance);
        const { amount, decimalsUnknown } = formatSpendAmount(allowance, tokenInfo.decimals);
        const limit = decimalsUnknown ? `${amount} base units` : `${amount} ${tokenInfo.symbol}`;

        // Format duration with multiplier (defaults to 1 if not provided)
        const multiplier = spend.multiplier ?? 1;
        const duration = `${multiplier} ${spend.unit}${multiplier > 1 ? 's' : ''}`;

        return {
          amount,
          decimalsUnknown,
          token: isNativeToken(spend.token) ? `Native (${nativeSymbol})` : tokenInfo.symbol,
          tokenAddress: spend.token,
          duration,
          limit,
        };
      }),
    [spendsData, tokenInfoMap, viemChain, nativeSymbol]
  );

  // Format call permissions. Signatures resolve asynchronously — a selector with no signature yet
  // renders as its raw hex and upgrades in place.
  const callSignatures = useFunctionSignatures(callsData.map((call) => call.selector));
  const calls = useMemo(() => toDialogCalls(callsData, callSignatures), [callsData, callSignatures]);

  // Format expiry date
  const expiryDate = useMemo(() => {
    return formatExpiryDate(request.data.expiry);
  }, [request.data.expiry]);

  const prefundDisplay = useMemo(() => {
    if (!prefundQuote) return null;
    const token = prefundQuote.token.toLowerCase();
    const key = Object.keys(tokenInfoMap).find((address) => address.toLowerCase() === token);
    return describeSpenderPrefund(prefundQuote, key ? tokenInfoMap[key] : undefined);
  }, [prefundQuote, tokenInfoMap]);

  const handleConfirm = async () => {
    if (submittingRef.current) return;
    if (!account) {
      console.error('[PermissionDialogWrapper] Account not initialized');
      return;
    }

    submittingRef.current = true;
    setIsProcessing(true);
    onSubmissionInFlight?.(true);
    setStatus('Granting permissions...');
    try {
      // Use the spends array directly from the request (already in correct format)
      const permissionsDetail = {
        spends: request.data.permissions.spends || [],
        calls: request.data.permissions.calls,
      };

      // Grant permissions using Account class with paymaster context. The prefund is the one the
      // screen showed; core checks it and fails the grant rather than send anything else.
      const result = await account.grantPermissions(
        request.data.expiry,
        request.data.spender as Address,
        permissionsDetail,
        computedPaymasterUrl,
        computedPaymasterContext,
        request.data.address,
        grantOptions(prefund, grantNote.note)
      );

      setStatus('Permissions granted successfully!');
      onApprove(result);
    } catch (error) {
      console.error('Permission grant failed:', error);
      // The paymaster refused the fee token: the dialog stays open on another token to pay with.
      if (markFeeRefused(error)) {
        setStatus('');
        return;
      }
      const errorObj = error instanceof Error ? error : new Error(String(error));
      setStatus(`Error: ${errorObj.message}`);
      if (isPasskeyCancel(error)) {
        onReject(UIError.userRejected('User cancelled the passkey prompt'));
      } else {
        // Internal error
        onReject(new UIError(standardErrorCodes.rpc.internal as UIErrorCode, errorObj.message));
      }
    } finally {
      // Order matters: onApprove/onReject settled above, so clearing the in-flight
      // flag here never opens a window where a boundary crash could mis-settle.
      onSubmissionInFlight?.(false);
      submittingRef.current = false;
      setIsProcessing(false);
    }
  };

  const handleCancel = () => {
    // The disabled/dismissable gates commit a render late; a same-tick cancel must
    // not settle "rejected" while the signed grant proceeds and lands on chain.
    if (submittingRef.current) return;
    setOpen(false);
    onReject(UIError.userRejected());
  };

  // Refused on open above; nothing to show.
  if (grantNote.refusal !== undefined || swapDestination === null) return null;

  if (needsPasskey) {
    return (
      <PasskeySwitchDialog
        expectedAccount={request.data.address}
        apiKey={apiKey}
        chainId={chainId}
        paymasterUrl={effectivePaymasterUrl}
        serverUrl={serverUrl}
        onSwitched={switchedTo}
        onCancel={handleCancel}
      />
    );
  }

  return (
    <PermissionDialog
      open={open}
      onOpenChange={(newOpen) => {
        if (!newOpen) handleCancel();
        else setOpen(newOpen);
      }}
      mode="grant"
      note={grantNote.note}
      swapDestination={swapDestination}
      spenderAddress={request.data.spender}
      accountAddress={request.data.address}
      origin={typeof window !== 'undefined' ? window.location.origin : 'unknown'}
      spends={spends}
      calls={calls}
      prefund={prefundDisplay}
      prefundLoading={prefundLoading}
      tokenMeta={tokenInfoMap}
      expiryDate={expiryDate}
      networkName={networkName}
      chainId={chainId}
      apiKey={apiKey}
      appName={appName}
      appLogoUrl={appLogoUrl}
      onConfirm={handleConfirm}
      onCancel={handleCancel}
      isProcessing={isProcessing}
      status={status}
      isLoadingTokenInfo={isLoadingTokenInfo}
      gasFee={gasFee}
      gasFeeLoading={gasFeeLoading}
      gasEstimationError={gasEstimationError}
      onRetryEstimation={retryEstimation}
      estimatingTokenCosts={estimatingTokenCosts}
      sponsored={isSponsored}
      mainnetRpcUrl={getMainnetRpcUrl(apiKey)}
      // Fee token props for ERC-20 paymaster
      feeTokens={feeTokens}
      feeTokensLoading={feeTokensLoading}
      selectedFeeToken={selectedFeeToken}
      onFeeTokenSelect={setSelectedFeeToken}
      showFeeTokenSelector={!isSponsored && feeTokens.length > 0}
      isPayingWithErc20={isPayingWithErc20}
      nativeCurrencySymbol={viemChain?.nativeCurrency?.symbol}
    />
  );
}

// SiweDialogWrapper - handles Sign-In with Ethereum messages
function SiweDialogWrapper({
  request,
  onApprove,
  onReject,
  apiKey,
  defaultChainId,
  paymasters,
  appName,
  appLogoUrl,
  serverUrl,
}: {
  request: SignatureUIRequest;
  onApprove: (data: any, holdMs?: number) => void;
  onReject: (error?: Error) => void;
  apiKey?: string;
  defaultChainId?: number;
  paymasters?: Record<number, PaymasterConfig>;
  appName?: string;
  appLogoUrl?: string | null;
  serverUrl?: string;
}) {
  const [open, setOpen] = useState(true);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isSuccess, setIsSuccess] = useState(false);
  const [siweStatus, setSiweStatus] = useState<string>('');

  // Use chainId from request (current chain), fallback to defaultChainId
  const chainId = request.data.chainId || defaultChainId || 1;

  // Signs with the account this check passed (or the account screen switched to), so Sign waits for
  // it: a fresh restore at click time could still be the passkey that can't sign for the request.
  const { account, needsPasskey, restoreFailed, switchedTo, signingAccount } = useSigningAccount({
    apiKey,
    chainId,
    paymasterUrl: paymasters?.[chainId]?.url,
    address: request.data.address,
  });
  const chainName = getChainNameFromId(chainId);
  const chainIcon = useChainIconURI(chainId, apiKey, 24);
  const origin = typeof window !== 'undefined' ? window.location.origin : 'unknown';

  // Decode message if it's hex encoded
  const decodedMessage = useMemo(() => {
    const msg = request.data.message;
    if (msg.startsWith('0x')) {
      try {
        return hexToUtf8(msg);
      } catch {
        return msg;
      }
    }
    return msg;
  }, [request.data.message]);

  // Fallback app name from the SIWE domain line, used only when config supplies none.
  const messageAppName = useMemo(() => {
    const match = decodedMessage.match(/^([^\n]+)\s+wants you to sign in/);
    return match ? match[1] : 'dApp';
  }, [decodedMessage]);

  // NOT gated on a successful parse. The parse is strict on purpose, but this warning carries
  // the mandatory acknowledgement checkbox, so gating it let a dapp drop the hard block by
  // writing a message that detects as SIWE and then fails to parse (a tab after `URI:` is
  // enough). The helper falls back to a best-effort domain/URI read.
  const warningMessage = useMemo(
    () => getSiweOriginWarningFromMessage(origin, decodedMessage),
    [decodedMessage, origin]
  );

  const handleSign = async () => {
    setIsProcessing(true);
    setSiweStatus('Signing message...');
    try {
      const signer = await signingAccount();

      // Sign the message
      // For the account the request names, as personal_sign does: without it a passkey that co-owns
      // that account would sign in as its own.
      const signature = await signer.signMessage(request.data.message, { address: request.data.address });

      setSiweStatus('Sign-in successful!');
      // Deliver, then hold the tick (onApprove resolves now, defers teardown — no delay).
      onApprove(signature, SIGNED_TICK_MS);
      setIsSuccess(true);
    } catch (error) {
      console.error('SIWE signature failed:', error);
      const errorObj = error instanceof Error ? error : new Error(String(error));
      setSiweStatus(`Error: ${errorObj.message}`);
      if (isPasskeyCancel(error)) {
        onReject(UIError.userRejected('User cancelled the passkey prompt'));
      } else {
        // Internal error
        onReject(new UIError(standardErrorCodes.rpc.internal as UIErrorCode, errorObj.message));
      }
    } finally {
      setIsProcessing(false);
    }
  };

  const handleCancel = () => {
    setOpen(false);
    onReject(UIError.userRejected());
  };

  if (needsPasskey) {
    return (
      <PasskeySwitchDialog
        expectedAccount={request.data.address}
        apiKey={apiKey}
        chainId={chainId}
        paymasterUrl={paymasters?.[chainId]?.url}
        serverUrl={serverUrl}
        onSwitched={switchedTo}
        onCancel={handleCancel}
      />
    );
  }

  return (
    <SiweDialog
      open={open}
      onOpenChange={(newOpen) => {
        if (!newOpen) handleCancel();
        else setOpen(newOpen);
      }}
      message={decodedMessage}
      origin={origin}
      appName={appName ?? messageAppName}
      appLogoUrl={appLogoUrl ?? undefined}
      accountAddress={request.data.address}
      chainName={chainName}
      chainId={chainId}
      chainIcon={chainIcon}
      mainnetRpcUrl={getMainnetRpcUrl(apiKey)}
      onSign={handleSign}
      onCancel={handleCancel}
      isProcessing={isProcessing}
      isSuccess={isSuccess}
      siweStatus={siweStatus}
      canSign={!isProcessing && (!!account || restoreFailed)}
      warningMessage={warningMessage}
    />
  );
}

// AddFundsDialogWrapper - handles wallet_addFunds
//
// The thinnest wrapper of the set: the screen shows an address and closes. It
// takes no onReject, because there is nothing to reject — deposits land off-app,
// so the user closing is the normal finish and the request resolves null.
function AddFundsDialogWrapper({
  request,
  onApprove,
  apiKey,
  appName,
  appLogoUrl,
}: {
  request: AddFundsUIRequest;
  onApprove: (data: unknown) => void;
  apiKey?: string;
  appName?: string;
  appLogoUrl?: string | null;
}) {
  const [open, setOpen] = useState(true);

  const finish = () => {
    setOpen(false);
    onApprove(null);
  };

  return (
    <AddFundsDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) finish();
      }}
      address={request.data.address}
      chainId={request.data.chainId}
      chains={request.data.chains}
      mainnetRpcUrl={getMainnetRpcUrl(apiKey)}
      apiKey={apiKey}
      appName={appName}
      appLogoUrl={appLogoUrl}
      origin={typeof window !== 'undefined' ? window.location.origin : ''}
      onDone={finish}
    />
  );
}

// RevokePermissionDialogWrapper - handles wallet_revokePermissions
function RevokePermissionDialogWrapper({
  request,
  onApprove,
  onReject,
  onSubmissionInFlight,
  apiKey,
  defaultChainId,
  paymasters,
  appName,
  appLogoUrl,
  serverUrl,
}: {
  request: RevokePermissionUIRequest;
  onApprove: (data: any) => void;
  onReject: (error?: Error) => void;
  onSubmissionInFlight?: (inFlight: boolean) => void;
  apiKey?: string;
  defaultChainId?: number;
  paymasters?: Record<number, PaymasterConfig>;
  appName?: string;
  appLogoUrl?: string | null;
  serverUrl?: string;
}) {
  const [open, setOpen] = useState(true);
  const [isProcessing, setIsProcessing] = useState(false);
  const [status, setStatus] = useState<string>('');
  // Covers ONLY the token metadata; whether the permission itself is in flight comes from the hook.
  // Kept apart deliberately: one flag covering both is never re-armed when the request changes, so a
  // second revoke arriving without a remount left the gate open on an empty permission.
  const [isLoadingTokenMetadata, setIsLoadingTokenMetadata] = useState(true);
  const [tokenInfoMap, setTokenInfoMap] = useState<TokenInfoMap>({});
  const [feeTokens, setFeeTokens] = useState<FeeTokenOption[]>([]);
  const [feeTokensLoading, setFeeTokensLoading] = useState(true);
  // Synchronous re-entry guard: isProcessing disables the buttons only after a
  // re-render, which is too soft a gate for an on-chain revocation.
  const submittingRef = useRef(false);

  const chainId = request.data.chainId || defaultChainId || 1;

  // Owns the relay fetch, the 404-vs-transport split and the validation. Shared with the keys popup
  // so both revoke screens read the same `from` — they drifted apart when this lived twice.
  const {
    permission: fetchedPermissionData,
    loading: isLoadingPermission,
    problem: revocationProblem,
  } = usePermissionRevocation({
    permissionId: request.data.permissionId as `0x${string}` | undefined,
    apiKey,
    chainId,
    from: request.data.address,
  });
  const viemChain = SUPPORTED_CHAINS.find((c) => c.id === chainId);
  const networkName = viemChain?.name || 'Unknown Network';

  // Get native token symbol from feeTokens, falling back to chain's native currency
  const nativeToken = feeTokens?.find((t) => t.isNative);
  const nativeSymbol = nativeToken?.symbol || viemChain?.nativeCurrency?.symbol || 'ETH';

  // The paymaster of the request, url and context together (EIP-5792
  // paymasterService capability first, then the one configured for the chain).
  // Taking the two halves apart let a capabilities url pick up a context written
  // for a different paymaster.
  const { url: effectivePaymasterUrl, context: effectivePaymasterContext } = useMemo(
    () => resolvePaymaster(request.data.capabilities?.paymasterService, paymasters?.[chainId]),
    [request.data.capabilities?.paymasterService, paymasters, chainId]
  );

  // Check if this is a sponsored transaction (paymaster provided)
  const isSponsored = !!effectivePaymasterUrl;

  // Restored with effectivePaymasterUrl (stable), not computedPaymasterUrl: re-restoring when the
  // user changes fee token would re-run gas estimation in a dependency cycle.
  const { account, needsPasskey, switchedTo } = useSigningAccount({
    apiKey,
    chainId,
    paymasterUrl: effectivePaymasterUrl,
    address: request.data.address,
  });

  // Build the actual permission revoke call for gas estimation
  const transactionCalls = useMemo(() => {
    if (!fetchedPermissionData) return [];

    try {
      const revokeCall = buildRevokePermissionCall(fetchedPermissionData);
      return [revokeCall];
    } catch (error) {
      console.warn('[RevokePermissionDialogWrapper] Failed to build permission revoke call:', error);
      return [];
    }
  }, [fetchedPermissionData]);

  // Use the gas estimation hook for both ETH and ERC-20 cost estimation
  const {
    gasFee,
    gasFeeLoading,
    gasEstimationError,
    tokenEstimates,
    selectedFeeToken,
    setSelectedFeeToken,
    isPayingWithErc20,
    refetch: retryEstimation,
    markFeeRefused,
    estimatingTokenCosts,
  } = useGasEstimation({
    account,
    transactionCalls,
    chainId,
    apiKey,
    feeTokens,
    isSponsored,
    address: request.data.address,
    onFeeTokensUpdate: setFeeTokens,
  });

  // Compute paymaster URL based on fee token selection (for ERC-20 paymaster)
  const computedPaymasterUrl = useMemo(() => {
    // If already sponsored via capabilities or config, use that
    if (effectivePaymasterUrl) return effectivePaymasterUrl;

    // If user selected an ERC-20 token (non-native), use ERC-20 paymaster
    if (selectedFeeToken && !selectedFeeToken.isNative) {
      return jawPaymasterUrl(chainId, apiKey);
    }

    // Native ETH - no paymaster needed
    return undefined;
  }, [effectivePaymasterUrl, selectedFeeToken, chainId, apiKey]);

  // Compute paymaster context based on fee token selection
  const computedPaymasterContext = useMemo(() => {
    // If using ERC-20 paymaster, include token address and gas amount in context
    if (selectedFeeToken && !selectedFeeToken.isNative) {
      // Use the actual estimate from tokenEstimates if available
      const estimate = tokenEstimates.find(
        (e) => e.tokenAddress.toLowerCase() === selectedFeeToken.address.toLowerCase()
      );

      if (estimate) {
        return buildErc20PaymasterContext(estimate);
      }

      // No estimate yet: omit `gas` so Account.createErc20ApprovalCall estimates
      // the worst-case ceiling itself, instead of a client-side USD guess that
      // ignores the exchange rate and can under-approve.
      return { token: selectedFeeToken.address };
    }
    return effectivePaymasterContext;
  }, [selectedFeeToken, effectivePaymasterContext, tokenEstimates]);

  const chain = useMemo(
    () => buildChainConfigFromApiKey(chainId, apiKey, computedPaymasterUrl),
    [chainId, apiKey, computedPaymasterUrl]
  );

  // Token metadata for the spend tokens and any call target that turns out to be a token, keyed on
  // the permission `usePermissionRevocation` resolved. `isLoadingTokenMetadata` stays true until
  // this lands as well, because the Confirm gate reads it and a spend amount must never render
  // scaled by a guessed decimals.
  useEffect(() => {
    const permData = fetchedPermissionData;
    if (!permData) {
      // The hook reached a terminal problem, so no permission is coming and nothing gates on it.
      if (revocationProblem) setIsLoadingTokenMetadata(false);
      return;
    }

    let cancelled = false;
    setIsLoadingTokenMetadata(true);
    const fetchTokenInfo = async () => {
      try {
        // Token info for spend tokens and for any call target that turns out to be a token.
        const lookupAddresses = Array.from(
          new Set([
            ...(permData.spends ?? []).map((spend) => spend.token),
            ...(permData.calls ?? []).map((call) => call.target).filter((t) => t && !isWildcard(t)),
          ])
        );
        if (lookupAddresses.length > 0) {
          const newTokenInfoMap: TokenInfoMap = {};
          // One pass over the lookup set so the shared client can fold every decimals/symbol
          // read into a single Multicall3 request. Left null when no endpoint is configured —
          // getPublicClient attaches the chain definition, so an empty URL would resolve to
          // the chain's public RPC rather than the proxy.
          const publicClient = chain.rpcUrl ? getPublicClient(chainId, chain.rpcUrl) : null;

          const pending: string[] = [];
          for (const tokenAddress of lookupAddresses) {
            if (isNativeToken(tokenAddress)) {
              newTokenInfoMap[tokenAddress] = {
                decimals: viemChain?.nativeCurrency?.decimals ?? 18,
                symbol: viemChain?.nativeCurrency?.symbol || 'ETH',
              };
            } else {
              pending.push(tokenAddress);
            }
          }

          await Promise.all(
            pending.map(async (tokenAddress) => {
              try {
                if (!publicClient) throw new Error(`No RPC URL configured for chain ${chainId}`);
                const [decimals, symbol] = await Promise.all([
                  publicClient.readContract({
                    address: tokenAddress as Address,
                    abi: erc20Abi,
                    functionName: 'decimals',
                  }),
                  publicClient.readContract({
                    address: tokenAddress as Address,
                    abi: erc20Abi,
                    functionName: 'symbol',
                  }),
                ]);
                newTokenInfoMap[tokenAddress] = { decimals, symbol };
              } catch {
                // Not an ERC-20 (or unreachable): unnamed, and decimals unknown, so the UI shows
                // the address and the raw allowance rather than a figure scaled by a guessed 18.
                newTokenInfoMap[tokenAddress] = { decimals: null, symbol: '' };
              }
            })
          );
          setTokenInfoMap(newTokenInfoMap);
        }
      } catch (error) {
        // Token metadata is enrichment: a failed read renders the raw allowance rather than
        // blocking, so it must not become a revocation problem.
        console.error('❌ Failed to fetch token info for permission:', error);
      } finally {
        if (!cancelled) setIsLoadingTokenMetadata(false);
      }
    };

    fetchTokenInfo();
    return () => {
      cancelled = true;
    };
  }, [fetchedPermissionData, revocationProblem, chainId, chain.rpcUrl, viemChain]);

  // Fetch fee tokens for ERC-20 paymaster support
  useEffect(() => {
    // Skip if already sponsored via capabilities/config
    if (effectivePaymasterUrl) {
      setFeeTokensLoading(false);
      return;
    }

    let isMounted = true;

    const fetchFeeTokensData = async () => {
      try {
        // Fetch capabilities to get available fee tokens
        const capabilities = await handleGetCapabilitiesRequest(
          { method: 'wallet_getCapabilities', params: [] },
          apiKey || '',
          true // showTestnets
        );

        const chainIdHex = `0x${chainId.toString(16)}` as `0x${string}`;
        const feeTokenCap = capabilities?.[chainIdHex]?.feeToken;

        if (!feeTokenCap?.supported) {
          if (isMounted) setFeeTokensLoading(false);
          return;
        }

        // Get RPC URL for balance fetching
        const rpcUrl =
          buildChainConfigFromApiKey(chainId, apiKey).rpcUrl ||
          viemChain?.rpcUrls?.default?.http?.[0] ||
          `https://eth.llamarpc.com`;

        const tokensWithBalances = await loadFeeTokenOptions({
          capability: feeTokenCap,
          account: request.data.address as Address,
          chainId,
          rpcUrl,
          apiKey,
          showTestnets: true,
        });

        if (isMounted) {
          setFeeTokens(tokensWithBalances);
          // Note: Initial token selection is handled by useGasEstimation hook
        }
      } catch (error) {
        console.warn('[RevokePermissionDialogWrapper] Failed to fetch fee tokens:', error);
      } finally {
        if (isMounted) setFeeTokensLoading(false);
      }
    };

    fetchFeeTokensData();

    return () => {
      isMounted = false;
    };
  }, [chainId, apiKey, request.data.address, effectivePaymasterUrl, viemChain]);

  // Format spends for display
  const formattedSpends = useMemo(() => {
    if (!fetchedPermissionData?.spends) return [];

    return fetchedPermissionData.spends.map((spend: any) => {
      const tokenAddress = spend.token;
      // Only a native token may borrow the chain symbol; anything else stays unnamed until
      // its own symbol resolves, or every token would render as the native currency.
      const tokenInfo = tokenInfoMap[tokenAddress] || {
        // Only a native token has decimals knowable without a read.
        decimals: isNativeToken(tokenAddress) ? (viemChain?.nativeCurrency?.decimals ?? 18) : null,
        symbol: isNativeToken(tokenAddress) ? nativeSymbol : '',
      };
      const allowance = BigInt(spend.allowance);
      const { amount, decimalsUnknown } = formatSpendAmount(allowance, tokenInfo.decimals);
      const limit = decimalsUnknown ? `${amount} base units` : `${amount} ${tokenInfo.symbol}`;
      // Format duration with multiplier (unit is period string like 'day', 'week', etc.)
      const multiplier = spend.multiplier ?? 1;
      const duration = `${multiplier} ${spend.unit}${multiplier > 1 ? 's' : ''}`;

      return {
        amount,
        decimalsUnknown,
        token: isNativeToken(tokenAddress) ? `Native (${nativeSymbol})` : tokenInfo.symbol,
        tokenAddress,
        duration,
        limit,
      };
    });
  }, [fetchedPermissionData, tokenInfoMap, viemChain, nativeSymbol]);

  // Format call permissions from fetched data. Signatures resolve asynchronously.
  const revokeCallSignatures = useFunctionSignatures(
    (fetchedPermissionData?.calls ?? []).map((call: any) => call.selector)
  );
  const formattedCalls = useMemo(() => {
    if (!fetchedPermissionData?.calls) return [];

    return fetchedPermissionData.calls.map((call: any) => ({
      target: call.target,
      selector: call.selector,
      functionSignature:
        call.functionSignature ||
        (call.selector ? (revokeCallSignatures[call.selector.toLowerCase()] ?? call.selector) : 'Unknown Function'),
    }));
  }, [fetchedPermissionData, revokeCallSignatures]);

  // Expiry date from fetched permission
  const expiryDate = useMemo(() => {
    if (!fetchedPermissionData) return '';
    // `Number`, not `parseInt`: the hook returns the relay's own typed record, where `end` may
    // already be a number.
    const endTimestamp = Number(fetchedPermissionData.end);
    return formatExpiryDate(endTimestamp);
  }, [fetchedPermissionData]);

  // Spender address from fetched permission
  // Empty until the relay responds — the dialog shows a placeholder row rather than a fake address.
  const spenderAddress = fetchedPermissionData?.spender ?? '';

  const handleConfirm = async () => {
    if (submittingRef.current) return;
    if (!account) {
      console.error('[RevokePermissionDialogWrapper] Account not initialized');
      return;
    }

    submittingRef.current = true;
    setIsProcessing(true);
    onSubmissionInFlight?.(true);
    setStatus('Revoking permission...');
    try {
      // Revoke permission using Account class with paymaster context
      const result = await account.revokePermission(
        request.data.permissionId as `0x${string}`,
        computedPaymasterUrl,
        computedPaymasterContext,
        request.data.address
      );

      // The revoke has mined, so it succeeded even if the relay had no row left to remove.
      setStatus('Permission revoked successfully!');
      onApprove(result.pending ? { success: true, pending: true } : { success: true });
    } catch (error) {
      console.error('Permission revoke failed:', error);
      // The paymaster refused the fee token: the dialog stays open on another token to pay with.
      if (markFeeRefused(error)) {
        setStatus('');
        return;
      }
      const errorObj = error instanceof Error ? error : new Error(String(error));
      setStatus(`Error: ${errorObj.message}`);
      if (isPasskeyCancel(error)) {
        onReject(UIError.userRejected('User cancelled the passkey prompt'));
      } else {
        // Internal error
        onReject(new UIError(standardErrorCodes.rpc.internal as UIErrorCode, errorObj.message));
      }
    } finally {
      // Order matters: onApprove/onReject settled above, so clearing the in-flight
      // flag here never opens a window where a boundary crash could mis-settle.
      onSubmissionInFlight?.(false);
      submittingRef.current = false;
      setIsProcessing(false);
    }
  };

  const handleCancel = () => {
    // The disabled/dismissable gates commit a render late; a same-tick cancel must
    // not settle "rejected" while the signed revocation proceeds and lands on chain.
    if (submittingRef.current) return;
    setOpen(false);
    onReject(UIError.userRejected());
  };

  if (needsPasskey) {
    return (
      <PasskeySwitchDialog
        expectedAccount={request.data.address}
        apiKey={apiKey}
        chainId={chainId}
        paymasterUrl={effectivePaymasterUrl}
        serverUrl={serverUrl}
        onSwitched={switchedTo}
        onCancel={handleCancel}
      />
    );
  }

  return (
    <PermissionDialog
      open={open}
      onOpenChange={(newOpen) => {
        if (!newOpen) handleCancel();
        else setOpen(newOpen);
      }}
      mode="revoke"
      permissionId={request.data.permissionId}
      note={storedPermissionNote(fetchedPermissionData?.note)}
      revocationProblem={revocationProblem}
      spenderAddress={spenderAddress}
      accountAddress={request.data.address}
      origin={typeof window !== 'undefined' ? window.location.origin : 'unknown'}
      spends={formattedSpends}
      calls={formattedCalls}
      tokenMeta={tokenInfoMap}
      expiryDate={expiryDate}
      networkName={networkName}
      chainId={chainId}
      apiKey={apiKey}
      appName={appName}
      appLogoUrl={appLogoUrl}
      onConfirm={handleConfirm}
      onCancel={handleCancel}
      isProcessing={isProcessing}
      status={status}
      // Either half closes the gate: no Confirm until the permission AND its metadata land.
      isLoadingTokenInfo={isLoadingPermission || isLoadingTokenMetadata}
      mainnetRpcUrl={getMainnetRpcUrl(apiKey)}
      // Gas estimation props
      gasFee={gasFee}
      gasFeeLoading={gasFeeLoading}
      gasEstimationError={gasEstimationError}
      onRetryEstimation={retryEstimation}
      estimatingTokenCosts={estimatingTokenCosts}
      sponsored={isSponsored}
      // Fee token props for ERC-20 paymaster
      feeTokens={feeTokens}
      feeTokensLoading={feeTokensLoading}
      selectedFeeToken={selectedFeeToken}
      onFeeTokenSelect={setSelectedFeeToken}
      showFeeTokenSelector={!isSponsored && feeTokens.length > 0}
      isPayingWithErc20={isPayingWithErc20}
      nativeCurrencySymbol={viemChain?.nativeCurrency?.symbol}
    />
  );
}

// RecoveryDialogWrapper - handles wallet_setupRecovery (setup and edit, R15, R16, R18)
//
// The PermissionDialogWrapper shape: the app sends the end state, the screen shows it and the user
// approves, then an outcome per network. A first setup and an edit are both one signature, relayed
// by JAW to every network that can take it. The screen shows the plan `Account.getRecoverySetupPlan`
// reads, and hands that same plan back to `setupRecovery` as `expected`, so core refuses to sign
// anything else; a repair is shown and signed the same way from `getRecoverySyncPlan`. When the
// plan would let a request whose approvals are still valid be opened, the screen asks first, and
// only "Add anyway" acknowledges it. When no network can take a change yet, the screen offers one
// transaction on the connected network (the fee row below), then reads the networks again. A
// network that is behind or holds different guardians is brought into line only when the user
// confirms the repair.
//
// The screen acts for the account the request is for: with the signed-in passkey when it is that
// account's own, else the account screen asks for one that is.
function RecoveryDialogWrapper({
  request,
  onApprove,
  onReject,
  onSubmissionInFlight,
  onAwaitingUser,
  apiKey,
  defaultChainId,
  paymasters,
  appName,
  appLogoUrl,
  serverUrl,
}: {
  request: SetupRecoveryUIRequest;
  onApprove: (data: any, holdMs?: number) => void;
  onReject: (error?: Error) => void;
  onSubmissionInFlight?: (inFlight: boolean) => void;
  onAwaitingUser?: (waiting: boolean) => void;
  apiKey?: string;
  defaultChainId?: number;
  paymasters?: Record<number, PaymasterConfig>;
  appName?: string;
  appLogoUrl?: string | null;
  serverUrl?: string;
}) {
  const [open, setOpen] = useState(true);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isActivating, setIsActivating] = useState(false);
  const [isCheckingActivation, setIsCheckingActivation] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [status, setStatus] = useState<string>('');
  const [feeTokens, setFeeTokens] = useState<FeeTokenOption[]>([]);
  const [feeTokensLoading, setFeeTokensLoading] = useState(true);
  const [result, setResult] = useState<RecoverySetupResult | null>(null);
  const [syncOutcome, setSyncOutcome] = useState<RecoverySyncOutcome | null>(null);
  // Why the last setup or repair failed, in `recoveryErrorCopy`'s words, until the next one is
  // sent. The app is answered with it when the screen closes.
  const [failure, setFailure] = useState<{
    failed: RecoveryFailure;
    step: 'setup' | 'repair';
    /** The networks a repair was for; all that differ when absent. */
    chainIds?: number[];
    /** The network whose list a repair kept, when the user picked one. */
    baseChainId?: number;
  } | null>(null);
  const [checking, setChecking] = useState(false);
  // The plan changed between showing it and signing it: nothing was signed, the screen shows the
  // new one and asks again, and the app is answered with it when the screen closes before then.
  const [planChanged, setPlanChanged] = useState<UIError | null>(null);
  // A change whose answer never arrived, found in place by the look that followed: closing answers
  // the app with it, as for a config already in place.
  const [foundInPlace, setFoundInPlace] = useState<RecoverySetupResult | null>(null);
  // The repair under review, as core plans it (`getRecoverySyncPlan`): the networks it is for, and
  // the list it keeps when the user picked one, which it is signed with.
  const [repair, setRepair] = useState<(Omit<RecoveryRepairRead, 'plan'> & { plan: RecoverySyncPlan | null }) | null>(
    null
  );
  // Why the repair could not be read, with a read again.
  const [repairReadFailure, setRepairReadFailure] = useState<{
    failed: RecoveryFailure;
    chainIds?: number[];
    baseChainId?: number;
  } | null>(null);
  // Synchronous re-entry guard: isProcessing disables the buttons only after a
  // re-render, which is too soft a gate for a change to who can take over the account.
  const submittingRef = useRef(false);
  // Set once the dApp has its answer: a retry from the outcome answers nothing again.
  const answeredRef = useRef(false);

  // Recovery is account-level: the request carries the connected chain, where an activation
  // transaction would go.
  const chainId = request.data.chainId || defaultChainId || 1;
  const viemChain = SUPPORTED_CHAINS.find((c) => c.id === chainId);
  const networkName = viemChain?.name || 'Unknown Network';

  const { url: effectivePaymasterUrl, context: effectivePaymasterContext } = useMemo(
    () => resolvePaymaster(request.data.capabilities?.paymasterService, paymasters?.[chainId]),
    [request.data.capabilities?.paymasterService, paymasters, chainId]
  );
  const isSponsored = !!effectivePaymasterUrl;

  // Restored on the stable paymaster url, as PermissionDialogWrapper does. Only the request's own
  // account will do: recovery reads and signs as the Account's own address.
  const { account, needsPasskey, restoreFailed, switchedTo } = useSigningAccount({
    apiKey,
    chainId,
    paymasterUrl: effectivePaymasterUrl,
    address: request.data.address,
    exact: true,
  });

  const {
    plan,
    loading: isLoadingNetworks,
    problem,
    error: readError,
    reload: reloadNetworks,
  } = useRecoveryNetworks({ account });

  // What the app asked for, shown and signed as it is.
  const desired = useMemo<RecoveryConfig>(
    () => ({ recoveries: request.data.recoveries, threshold: request.data.threshold }),
    [request.data.recoveries, request.data.threshold]
  );
  // What setupRecovery signs for it, and where: the plan the screen shows and hands back.
  const setup = useRecoverySetupPlan({ account, config: desired });
  const isLoadingConfig = isLoadingNetworks || setup.loading;
  // The networks or the plan could not be read: why, in `recoveryErrorCopy`'s words, with a read again.
  const readFailure = useMemo(() => {
    const failedWith = readError ?? setup.error;
    return failedWith ? recoveryFailure(failedWith, { viewer: 'owner', step: 'setup' }) : null;
  }, [readError, setup.error]);
  // The networks and the plan, read again together; resolves to the networks.
  const reloadSetupPlan = setup.reload;
  const reload = useCallback(async () => {
    const [fresh] = await Promise.all([reloadNetworks(), reloadSetupPlan()]);
    return fresh;
  }, [reloadNetworks, reloadSetupPlan]);
  const isFirstSetup = !plan?.base || isFirstRecoverySetup(plan.base);
  const unavailable = plan ? recoveryUnavailable(plan, chainId) : null;
  const needsActivation = unavailable === 'deploy' || unavailable === 'enable';

  // The activation transaction, priced and sent as one object. A recovery change is relayed and
  // costs the user nothing, so there is nothing else to price.
  const transactionCalls = useMemo(
    () => (needsActivation ? recoveryActivationCalls(request.data.address) : []),
    [needsActivation, request.data.address]
  );

  const {
    gasFee,
    gasFeeLoading,
    gasEstimationError,
    tokenEstimates,
    selectedFeeToken,
    setSelectedFeeToken,
    isPayingWithErc20,
  } = useGasEstimation({
    account,
    transactionCalls,
    chainId,
    apiKey,
    feeTokens,
    // Nothing to price unless the activation transaction is on screen.
    isSponsored: isSponsored || transactionCalls.length === 0,
    address: request.data.address,
    onFeeTokensUpdate: setFeeTokens,
  });

  const computedPaymasterUrl = useMemo(() => {
    if (effectivePaymasterUrl) return effectivePaymasterUrl;
    if (selectedFeeToken && !selectedFeeToken.isNative) {
      return jawPaymasterUrl(chainId, apiKey);
    }
    return undefined;
  }, [effectivePaymasterUrl, selectedFeeToken, chainId, apiKey]);

  const computedPaymasterContext = useMemo(() => {
    if (selectedFeeToken && !selectedFeeToken.isNative) {
      const estimate = tokenEstimates.find(
        (e) => e.tokenAddress.toLowerCase() === selectedFeeToken.address.toLowerCase()
      );
      if (estimate) {
        return buildErc20PaymasterContext(estimate);
      }
      // No estimate yet: omit `gas` so Account.createErc20ApprovalCall estimates
      // the worst-case ceiling itself.
      return { token: selectedFeeToken.address };
    }
    return effectivePaymasterContext;
  }, [selectedFeeToken, effectivePaymasterContext, tokenEstimates]);

  // The fee tokens the activation can pay with: the loader the transaction screen uses.
  useEffect(() => {
    let isMounted = true;

    const fetchFeeTokensData = async () => {
      if (!viemChain || !apiKey || effectivePaymasterUrl) {
        setFeeTokensLoading(false);
        return;
      }

      try {
        setFeeTokensLoading(true);
        const capabilities = await handleGetCapabilitiesRequest(
          { method: 'wallet_getCapabilities', params: [] },
          apiKey || '',
          true // showTestnets
        );

        const chainIdHex = `0x${chainId.toString(16)}` as `0x${string}`;
        const feeTokenCap = capabilities?.[chainIdHex]?.feeToken;

        if (!feeTokenCap?.supported) {
          if (isMounted) setFeeTokensLoading(false);
          return;
        }

        const rpcUrl =
          buildChainConfigFromApiKey(chainId, apiKey).rpcUrl ||
          viemChain?.rpcUrls?.default?.http?.[0] ||
          `https://eth.llamarpc.com`;

        const tokensWithBalances = await loadFeeTokenOptions({
          capability: feeTokenCap,
          account: request.data.address,
          chainId,
          rpcUrl,
          apiKey,
          showTestnets: true,
        });

        if (isMounted) setFeeTokens(tokensWithBalances);
      } catch (error) {
        console.warn('[RecoveryDialogWrapper] Failed to fetch fee tokens:', error);
      } finally {
        if (isMounted) setFeeTokensLoading(false);
      }
    };

    fetchFeeTokensData();

    return () => {
      isMounted = false;
    };
  }, [chainId, apiKey, request.data.address, effectivePaymasterUrl, viemChain]);

  // A change whose answer never arrived: the plan is read again before anything is signed again.
  // Planning no change any more, the change is in place: the screen shows it so, and closing
  // answers the app as for a config already in place. Otherwise it says the change isn't there
  // yet, and offers to send it again.
  const check = async (
    failed: RecoveryFailure,
    step: 'setup' | 'repair',
    chainIds?: number[],
    baseChainId?: number
  ) => {
    if (!account) return;
    setChecking(true);
    try {
      if (step === 'setup') {
        const [, fresh] = await Promise.all([reloadNetworks(), reloadSetupPlan()]);
        if (!fresh) return;
        if (fresh.base && fresh.changes.length === 0) {
          setFailure(null);
          setFoundInPlace({ door: 'relay', chains: [], skipped: fresh.skipped });
        } else {
          setFailure({ failed: { ...failed, copy: recoveryNotThereCopy(step) }, step, chainIds });
        }
        return;
      }
      const fresh = await readRecoveryRepair(account, chainIds, baseChainId);
      await reloadNetworks();
      if (fresh.plan.groups.length === 0) {
        setFailure(null);
        setRepair(null);
      } else {
        setRepair(fresh);
        setFailure({ failed: { ...failed, copy: recoveryNotThereCopy(step) }, step, chainIds, baseChainId });
      }
    } catch (lookError) {
      // The look itself failed: the failure stays, with its offer to look again.
      console.error('Checking the recovery change failed:', lookError);
    } finally {
      setChecking(false);
    }
  };

  // A failure of a setup or a repair, kept on screen with the one action its words allow. One whose
  // outcome is not known is looked up first.
  const fail = async (error: unknown, step: 'setup' | 'repair', chainIds?: number[], baseChainId?: number) => {
    const failed = recoveryFailure(error, { viewer: 'owner', step });
    setFailure({ failed, step, chainIds, baseChainId });
    if (failed.copy.check) await check(failed, step, chainIds, baseChainId);
  };

  // Sign and relay the config the screen shows, as the plan on screen plans it. `retry` is the
  // outcome's "Try again": the dApp already has its answer, so it is not answered again. A failure
  // stays on screen; the app is answered with it only when the screen closes.
  const submit = async (
    retry: boolean,
    options?: { acknowledgeOpenableRequests?: readonly RecoveryAcknowledgement[] }
  ) => {
    if (submittingRef.current) return;
    if (!account) {
      console.error('[RecoveryDialogWrapper] Account not initialized');
      return;
    }
    // The plan on screen, handed back as it is: core signs only that one.
    const shown = setup.plan;
    if (!shown) return;

    submittingRef.current = true;
    setIsProcessing(true);
    setFailure(null);
    setPlanChanged(null);
    onSubmissionInFlight?.(true);
    setStatus(isFirstSetup ? 'Setting up recovery...' : 'Updating recovery...');
    let failedWith: unknown = undefined;
    let changed = false;
    try {
      // The config the screen rendered, relayed as the plan it showed; core refuses a plan that
      // changed since, and one that would let a request be opened unless the user went ahead from
      // the screen that named it: the acknowledgement holds exactly what that screen showed.
      const relayed = await account.setupRecovery(desired, {
        expected: shown,
        ...(options?.acknowledgeOpenableRequests
          ? { acknowledgeOpenableRequests: options.acknowledgeOpenableRequests }
          : {}),
      });
      // Answered now, while the submission is still marked in flight: once the change has landed,
      // nothing after it (closing the window, a crash on the outcome screen) may report a
      // rejection. The outcome screen stays up as information until Done; a relayed batch is the
      // dApp's to poll with `getAdminBatch`.
      if (!answeredRef.current) onApprove(relayed, RECOVERY_OUTCOME_HOLD_MS);
      answeredRef.current = true;
      setStatus('');
      setResult(relayed);
    } catch (error) {
      console.error('Recovery setup failed:', error);
      setStatus('');
      // Nothing was signed: the plan is read again and shown, and the user asked again.
      if (isRecoveryPlanChanged(error)) changed = true;
      // A dismissed passkey prompt goes back to the screen it came from: nothing failed.
      else if (!isPasskeyCancel(error)) failedWith = error;
    } finally {
      // Order matters: onApprove settled above, so clearing the in-flight flag here never opens a
      // window where a boundary crash could mis-settle.
      onSubmissionInFlight?.(false);
      submittingRef.current = false;
      setIsProcessing(false);
    }
    if (changed) {
      await reload();
      setStatus(`Error: ${RECOVERY_PLAN_CHANGED_MESSAGE}`);
      setPlanChanged(new UIError(standardErrorCodes.rpc.internal as UIErrorCode, RECOVERY_PLAN_CHANGED_MESSAGE));
    }
    if (failedWith !== undefined) await fail(failedWith, 'setup');
  };

  // Read the repair for `chainIds` as core plans it, for the review the screen is about to show:
  // planned from `baseChainId` when the user picked the list to keep.
  const planRepair = async (chainIds?: number[], options?: { baseChainId?: number }) => {
    if (!account) return;
    const baseChainId = options?.baseChainId;
    setRepairReadFailure(null);
    try {
      setRepair(await readRecoveryRepair(account, chainIds, baseChainId));
    } catch (readRepairError) {
      setRepair({ chainIds, baseChainId, plan: null });
      setRepairReadFailure({
        failed: recoveryFailure(readRepairError, { viewer: 'owner', step: 'repair' }),
        chainIds,
        baseChainId,
      });
    }
  };

  // The repair the screen showed, signed only when the user confirms it: one call, which takes one
  // confirmation per group of networks in turn, handed the plan on screen and the list it keeps. A
  // refusal or a failure part-way leaves the groups before it sent
  // (`RecoverySyncIncompleteError.sent`), and the outcome says exactly which networks were sent and
  // which were not.
  const handleSync = async (
    chainIds?: number[],
    options?: { acknowledgeOpenableRequests?: readonly RecoveryAcknowledgement[] }
  ) => {
    if (submittingRef.current || !account) return;
    const shown = repair?.plan;
    const baseChainId = repair?.baseChainId;
    if (!shown || shown.groups.length === 0) return;

    submittingRef.current = true;
    setIsSyncing(true);
    setFailure(null);
    onSubmissionInFlight?.(true);
    setStatus('');
    let failedWith: unknown = undefined;
    let changed = false;
    try {
      try {
        const synced = await account.syncRecovery({
          chainIds,
          expected: shown,
          ...(baseChainId !== undefined ? { baseChainId } : {}),
          ...(options?.acknowledgeOpenableRequests
            ? { acknowledgeOpenableRequests: options.acknowledgeOpenableRequests }
            : {}),
        });
        setSyncOutcome({ batches: synced.batches, notSent: [], skipped: synced.skipped });
      } catch (error) {
        if (!(error instanceof RecoverySyncIncompleteError)) throw error;
        console.error('Recovery repair stopped:', error);
        const sent = error.sent.flatMap((batch) => batch.chainIds);
        setSyncOutcome({
          batches: error.sent,
          notSent: shown.groups.flatMap((group) => group.chainIds).filter((chainId) => !sent.includes(chainId)),
          stopped: isPasskeyCancel(error.cause) ? 'refused' : 'failed',
          skipped: shown.skipped,
        });
      }
    } catch (error) {
      console.error('Recovery repair failed:', error);
      if (isRecoveryPlanChanged(error)) changed = true;
      else if (isPasskeyCancel(error)) setStatus('Error: The confirmation was refused. Nothing was changed.');
      else failedWith = error;
    } finally {
      onSubmissionInFlight?.(false);
      submittingRef.current = false;
      setIsSyncing(false);
    }
    if (changed) {
      // Nothing was signed: the repair is read again and shown, and the user asked again.
      await Promise.all([reloadNetworks(), planRepair(chainIds, { baseChainId })]);
      setStatus(`Error: ${RECOVERY_PLAN_CHANGED_MESSAGE}`);
    }
    if (failedWith !== undefined) await fail(failedWith, 'repair', chainIds, baseChainId);
  };

  // After the repair: from the outcome of a change the app already has, Done closes the screen;
  // from the review, it goes back there with the networks read again.
  const handleSyncDone = () => {
    setSyncOutcome(null);
    setRepair(null);
    setStatus('');
    if (result) return handleDone(result);
    void reload();
  };

  // Read the networks until one can take a change, or the reads run out. Each read is live.
  const readUntilReady = async () => {
    for (let read = 1; read <= RECOVERY_ACTIVATION_READS; read++) {
      const fresh = await reload();
      if (fresh?.base || read === RECOVERY_ACTIVATION_READS) return;
      await new Promise((resolve) => setTimeout(resolve, RECOVERY_ACTIVATION_READ_INTERVAL_MS));
    }
  };

  // The one transaction that lets the connected network take a change. It answers nothing: the
  // request stays open, and a failure stays on screen for another try or Cancel. Pressed, it first
  // reads the networks again: when an activation is no longer needed, it only refreshes the
  // screen. After it lands, the button stays disabled while the networks are read again, so a
  // second fee can't be paid by accident.
  const handleActivate = async () => {
    if (submittingRef.current || !account) return;
    submittingRef.current = true;
    setIsCheckingActivation(true);
    setStatus('');
    try {
      const current = await reload();
      const still = current ? recoveryUnavailable(current, chainId) : null;
      if (still !== 'deploy' && still !== 'enable') return;

      setIsCheckingActivation(false);
      setIsActivating(true);
      try {
        await account.sendTransaction(transactionCalls, computedPaymasterUrl, computedPaymasterContext);
      } finally {
        setIsActivating(false);
      }
      setIsCheckingActivation(true);
      await readUntilReady();
    } catch (error) {
      console.error('Recovery activation failed:', error);
      setStatus(`Error: ${activationFailure(error, networkName, selectedFeeToken, viemChain?.nativeCurrency?.symbol)}`);
    } finally {
      submittingRef.current = false;
      setIsActivating(false);
      setIsCheckingActivation(false);
    }
  };

  // After a change, the dApp already has its answer and this only closes the screen. A config
  // already in place reaches here unsigned, and this is its answer.
  const handleDone = (latest: RecoverySetupResult) => {
    setOpen(false);
    onApprove(latest);
  };

  const handleCancel = () => {
    // The disabled/dismissable gates commit a render late; a same-tick cancel must
    // not settle "rejected" while the signed change proceeds and lands on chain.
    if (submittingRef.current) return;
    // Closing the outcome screen is Done: the change already happened. So is closing after a look
    // found a change whose answer never arrived in place.
    if (result) return handleDone(result);
    if (foundInPlace) return handleDone(foundInPlace);
    setOpen(false);
    // The last setup failed, or the networks could not be read, and nothing went through since:
    // the app gets that failure.
    const failed = failure?.failed ?? readFailure;
    onReject(failed ? recoveryAppError(failed.error) : (planChanged ?? UIError.userRejected()));
  };

  if (needsPasskey) {
    return (
      <PasskeySwitchDialog
        expectedAccount={request.data.address}
        exact
        apiKey={apiKey}
        chainId={chainId}
        paymasterUrl={effectivePaymasterUrl}
        serverUrl={serverUrl}
        onSwitched={switchedTo}
        onCancel={handleCancel}
      />
    );
  }

  return (
    <RecoveryDialog
      open={open}
      onOpenChange={(newOpen) => {
        if (!newOpen) handleCancel();
        else setOpen(newOpen);
      }}
      accountAddress={request.data.address}
      origin={typeof window !== 'undefined' ? window.location.origin : 'unknown'}
      appName={appName}
      appLogoUrl={appLogoUrl}
      config={desired}
      plan={plan}
      setupPlan={setup.plan}
      isLoadingConfig={isLoadingConfig && !restoreFailed}
      problem={restoreFailed ? 'lookup-failed' : problem}
      networkName={networkName}
      chainId={chainId}
      apiKey={apiKey}
      // The app chose the guardians: the person approves or declines the list, never edits it.
      canEditGuardians={false}
      onConfirm={(options) => void submit(false, options)}
      onRetry={() => void submit(true)}
      onActivate={handleActivate}
      onSync={(chainIds, options) => void handleSync(chainIds, options)}
      onPlanRepair={planRepair}
      syncPlan={repair?.plan ?? null}
      syncNetworks={repair?.networks ?? null}
      onRefreshNetworks={reload}
      isSyncing={isSyncing}
      syncOutcome={syncOutcome}
      onSyncDone={handleSyncDone}
      ownersSection={
        account && !isLoadingConfig ? (
          <RemoveOldPasskey
            account={account}
            chainId={chainId}
            networkName={networkName}
            sponsored={isSponsored}
            onBusyChange={onAwaitingUser}
            variant="setup"
          />
        ) : null
      }
      onCancel={handleCancel}
      onDone={handleDone}
      isProcessing={isProcessing}
      isActivating={isActivating}
      isCheckingActivation={isCheckingActivation}
      status={status}
      failure={
        failure
          ? {
              copy: failure.failed.copy,
              details: failure.failed.details,
              // Sent again from this render, so it is the plan now on screen that is handed back.
              onRetry: () => (failure.step === 'setup' ? void submit(!!result) : void handleSync(failure.chainIds)),
              onCheck: () => void check(failure.failed, failure.step, failure.chainIds, failure.baseChainId),
              checking,
            }
          : repairReadFailure
            ? {
                copy: repairReadFailure.failed.copy,
                details: repairReadFailure.failed.details,
                onRetry: () =>
                  void planRepair(repairReadFailure.chainIds, { baseChainId: repairReadFailure.baseChainId }),
              }
            : readFailure && { copy: readFailure.copy, details: readFailure.details, onRetry: () => void reload() }
      }
      result={result}
      gasFee={gasFee}
      gasFeeLoading={gasFeeLoading}
      gasEstimationError={gasEstimationError}
      sponsored={isSponsored}
      mainnetRpcUrl={getMainnetRpcUrl(apiKey)}
      feeTokens={feeTokens}
      feeTokensLoading={feeTokensLoading}
      selectedFeeToken={selectedFeeToken}
      onFeeTokenSelect={setSelectedFeeToken}
      showFeeTokenSelector={!isSponsored && feeTokens.length > 0}
      isPayingWithErc20={isPayingWithErc20}
      nativeCurrencySymbol={viemChain?.nativeCurrency?.symbol}
    />
  );
}

/**
 * Why the activation failed, for its error line. A fee that could not be paid says what is
 * missing and where; anything else keeps its own message.
 */
function activationFailure(
  error: unknown,
  networkName: string,
  feeToken: FeeTokenOption | null | undefined,
  nativeSymbol = 'ETH'
): string {
  const message = error instanceof Error ? error.message : String(error);
  const unpaid =
    message.includes('AA21') ||
    message.includes("didn't pay prefund") ||
    message.toLowerCase().includes('insufficient') ||
    message.includes('exceeds balance');
  if (!unpaid) return message;
  const symbol = feeToken && !feeToken.isNative ? feeToken.symbol : nativeSymbol;
  return `This account doesn’t hold enough ${symbol} on ${networkName} to pay the network fee. Add ${symbol} there, or pick another token to pay with, and try again.`;
}

// RecoveryStartDialogWrapper - handles wallet_startRecovery (R22)
//
// The user recovering has no session and no account on this device. The screen takes the account
// the app named or asks for one, creates a new passkey on this site and opens the request for the
// guardians. The app gets the request the moment it exists; the status stays on screen until Done.
// Closed while the screen says recovery isn't set up for the account, it answers core's own -32602.
function RecoveryStartDialogWrapper({
  request,
  onApprove,
  onReject,
  onSubmissionInFlight,
  onAwaitingUser,
  apiKey,
  serverUrl,
  appName,
  appLogoUrl,
}: {
  request: StartRecoveryUIRequest;
  onApprove: (data: CreatedCeremony, holdMs?: number) => void;
  onReject: (error?: Error) => void;
  onSubmissionInFlight?: (inFlight: boolean) => void;
  onAwaitingUser?: (waiting: boolean) => void;
  apiKey?: string;
  serverUrl?: string;
  appName?: string;
  appLogoUrl?: string | null;
}) {
  const [open, setOpen] = useState(true);
  const [isStarting, setIsStarting] = useState(false);
  const [isOpeningAccount, setIsOpeningAccount] = useState(false);
  const [created, setCreated] = useState<CreatedCeremony | null>(null);
  // A request that opened although the start failed (its new passkey was not linked): followed on
  // screen, and the app is answered with the failure, which names it, when the screen closes.
  const [following, setFollowing] = useState<Hex | null>(null);
  // Why the last start failed, in `recoveryErrorCopy`'s words, until the next one.
  const [failure, setFailure] = useState<RecoveryFailure | null>(null);
  // Why signing in with the new passkey failed, on the status screen.
  const [signInFailure, setSignInFailure] = useState<RecoveryFailure | null>(null);
  // The recovered account, signed in here with the new passkey: it can remove the old one.
  const [opened, setOpened] = useState<Account | null>(null);
  // The refusal the screen shows, while it shows one: closing then answers with it.
  const [refusal, setRefusal] = useState<RecoveryStartRefusal | null>(null);
  // Synchronous re-entry guard: one tap, one passkey and one request.
  const submittingRef = useRef(false);

  const handleStart = async (account: Address, username: string) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setIsStarting(true);
    setFailure(null);
    onSubmissionInFlight?.(true);
    try {
      const started = await startRecoveryHere({ chainId: request.data.chainId, apiKey, serverUrl }, account, username);
      // What wallet_startRecovery returns: the request as created, not the new passkey's details.
      const ceremony: CreatedCeremony = {
        requestId: started.requestId,
        account: started.account,
        subject: started.subject,
        salt: started.salt,
        expiry: started.expiry,
      };
      // Answered now: the request exists, so nothing after it (closing the window, a crash on the
      // status screen) may report a rejection. The status stays up as information until Done.
      onApprove(ceremony, RECOVERY_STATUS_HOLD_MS);
      setCreated(ceremony);
    } catch (error) {
      console.error('Recovery start failed:', error);
      // A dismissed passkey prompt goes back to the review as it was: nothing failed.
      if (!isPasskeyCancel(error)) {
        setFailure(recoveryFailure(error, { viewer: 'recovering', step: 'start' }));
        if (error instanceof RecoveryPasskeyNotLinkedError) setFollowing(error.requestId);
      }
    } finally {
      onSubmissionInFlight?.(false);
      submittingRef.current = false;
      setIsStarting(false);
    }
  };

  // The dApp already has its request: this only closes the screen.
  const handleDone = () => {
    if (!created) return;
    setOpen(false);
    onApprove(created);
  };

  const handleClose = () => {
    if (submittingRef.current) return;
    if (created) return handleDone();
    setOpen(false);
    // The screen says recovery isn't set up for the account: core's own refusal, not the user's no.
    if (refusal) return onReject(recoveryNotSetUpError());
    // The last start failed and nothing went through since: the app gets that failure.
    onReject(failure ? recoveryAppError(failure.error) : UIError.userRejected());
  };

  // The recovery executed while the screen was open: sign in with the new passkey here, so the
  // app's next connect finds the account. Signed in to the recovered account, the screen then
  // offers to remove the old passkey, and Continue closes it; signed in to any other, it closes.
  // A sign-in that fails says why on the status screen; a dismissed prompt leaves it as it was.
  const handleOpenAccount = async () => {
    setIsOpeningAccount(true);
    setSignInFailure(null);
    try {
      if (!apiKey) throw new Error('API key is required');
      const account = await Account.import({ chainId: request.data.chainId, apiKey, serverUrl });
      if (created && account.address.toLowerCase() === created.account.toLowerCase()) {
        setOpened(account);
        setIsOpeningAccount(false);
        return;
      }
      handleDone();
    } catch (error) {
      console.error('Sign-in with the recovered passkey failed:', error);
      if (!isPasskeyCancel(error)) setSignInFailure(recoveryFailure(error, { viewer: 'recovering', step: 'status' }));
      setIsOpeningAccount(false);
    }
  };

  const shown = signInFailure ?? failure;
  return (
    <RecoveryStartDialog
      open={open}
      onOpenChange={(newOpen) => {
        if (!newOpen) handleClose();
      }}
      account={request.data.account}
      approveUrl={request.data.approveUrl}
      appName={appName}
      appLogoUrl={appLogoUrl}
      apiKey={apiKey}
      mainnetRpcUrl={getMainnetRpcUrl(apiKey)}
      onStart={handleStart}
      isStarting={isStarting}
      failure={shown && { copy: shown.copy, details: shown.details }}
      requestId={created?.requestId ?? following}
      onClose={handleClose}
      onDone={created ? handleDone : handleClose}
      onOpenAccount={handleOpenAccount}
      isOpeningAccount={isOpeningAccount}
      oldPasskey={
        opened ? (
          <RemoveOldPasskey
            account={opened}
            chainId={request.data.chainId}
            networkName={getChainNameFromId(request.data.chainId)}
            onBusyChange={onAwaitingUser}
            recoveredKey={created?.subject}
          />
        ) : undefined
      }
      onContinue={opened ? handleDone : undefined}
      chainId={request.data.chainId}
      onRefusalChange={setRefusal}
    />
  );
}

// RecoveryCancelFlow - the owner's veto (R22), for wallet_cancelRecovery and the connect screen's
// warning
//
// Reads the request, signs the cancel of exactly that request id with the account `openAccount`
// gives, and shows the outcome per network until Done, with "Cancel again" where a relayed cancel
// can still reach it. Where the relay cannot (recovery paused there, or the request not listed for
// that network), it offers a cancel sent as a transaction from the account on that network, with
// its network fee, and answers the app with it only once the request is gone there. Where the
// account comes from, and what a cancel, a failure and Done answer, is the caller's.
function RecoveryCancelFlow({
  requestId,
  openAccount,
  openAccountOn,
  connectedChainId,
  sponsoredOn,
  ownerKey,
  account,
  apiKey,
  appName,
  appLogoUrl,
  onCancelled,
  onClose,
  onDone,
  onSubmissionInFlight,
  onAwaitingUser,
}: {
  requestId: Hex;
  /** The owner's account, ready to sign; nothing prompts before the cancel is signed. */
  openAccount: () => Promise<Account>;
  /**
   * The owner's account on another network, for a cancel sent as a transaction there. Absent, a
   * transaction can be sent only on `connectedChainId`, with `openAccount`.
   */
  openAccountOn?: (chainId: number) => Promise<Account>;
  /** The network `openAccount` acts on. */
  connectedChainId?: number;
  /** Whether the app's paymaster pays the network fee of a transaction on a network. */
  sponsoredOn?: (chainId: number) => boolean;
  /** The key `openAccount` signs with, whose ownership per network the review reads. */
  ownerKey: Hex | undefined;
  /**
   * The account the cancel is signed for. A request for another account is shown as that, with no
   * cancel, and closing answers with core's own refusal of it (-32602).
   */
  account?: Address;
  apiKey?: string;
  appName?: string;
  appLogoUrl?: string | null;
  /** The first cancel went through (relayed, or sent as a transaction): answer now, while the screen stays. */
  onCancelled?: (result: RecoveryCancelResult) => void;
  /**
   * Not now, or the close button, before any cancel went through: with the error the last cancel
   * failed with, when one did, so the caller answers with it.
   */
  onClose: (failed?: unknown) => void;
  /** Done on the outcome screen, with the latest status per network and whether it cancelled everywhere. */
  onDone: (result: RecoveryCancelResult, outcome: { cancelledEverywhere: boolean }) => void;
  onSubmissionInFlight?: (inFlight: boolean) => void;
  /** The screen offers something the user can do now: a hold must not close it under them. */
  onAwaitingUser?: (waiting: boolean) => void;
}) {
  const [isCancelling, setIsCancelling] = useState(false);
  const [result, setResult] = useState<RecoveryCancelResult | null>(null);
  // Why the last cancel failed, in `recoveryErrorCopy`'s words, until another one is sent.
  const [failure, setFailure] = useState<RecoveryFailure | null>(null);
  const [checking, setChecking] = useState(false);
  // A cancel whose answer never arrived, found to have gone through: closing answers with it.
  const [found, setFound] = useState<RecoveryCancelResult | null>(null);
  // The last cancel sent as a transaction on one network, where it left the request, and what it
  // answered when it was the first to leave the request gone.
  const [networkCancel, setNetworkCancel] = useState<{
    chainId: number;
    state: 'sending' | RecoveryNetworkCancelOutcome;
    /** The networks as the screen showed them when it was sent. */
    shown: RecoveryCancelNetwork[];
    failure?: RecoveryFailure;
  } | null>(null);
  const [networkAnswer, setNetworkAnswer] = useState<RecoveryCancelResult | null>(null);
  // Synchronous re-entry guard: one tap, one signature.
  const submittingRef = useRef(false);
  // Set once a cancel went through: the caller has its answer, so a later cancel that fails stays
  // on screen instead of answering again.
  const answeredRef = useRef(false);
  const read = useRecoveryRequest(requestId, apiKey);
  const { ceremony, failed, problem } = read;
  const readFailure = useRecoveryReadFailure(read, { viewer: 'owner', step: 'cancel' });

  // The owner's account on a network a cancel can be sent on as a transaction; null where none can.
  const accountOn = async (chainId: number): Promise<Account | null> =>
    openAccountOn ? await openAccountOn(chainId) : chainId === connectedChainId ? await openAccount() : null;

  // A cancel whose answer never arrived: the request is read again, at the backend and on every
  // network's chain, before another is signed. Cancelled at the backend everywhere it was, with no
  // manager still holding it, the cancel went through; otherwise the screen says it isn't there
  // yet and offers to cancel again.
  const check = async (current: RecoveryFailure) => {
    setChecking(true);
    try {
      const fresh = await getCeremony(requestId, apiKey);
      assertCeremonyForRequest(fresh, requestId);
      const onChain = await readRecoveryRequestNetworks(fresh, apiKey);
      const cancelled = recoveryCancelFound(fresh, onChain);
      setFound(cancelled ? recoveryCancelFoundResult(fresh) : null);
      setFailure({ ...current, copy: cancelled ? RECOVERY_CANCEL_FOUND_COPY : recoveryNotThereCopy('cancel') });
    } catch (readError) {
      // The look itself failed: the failure stays, with its offer to look again.
      console.error('Checking the recovery cancel failed:', readError);
    } finally {
      setChecking(false);
    }
  };

  const handleConfirm = async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setIsCancelling(true);
    setFailure(null);
    setFound(null);
    onSubmissionInFlight?.(true);
    let failedWith: RecoveryFailure | null = null;
    try {
      const account = await openAccount();
      const cancelled = await account.cancelRecovery(requestId);
      // Answered now, while the submission is still marked in flight: once the cancel is relayed,
      // nothing after it (closing the window, a crash on the outcome screen) may report a
      // rejection.
      if (!answeredRef.current) onCancelled?.(cancelled);
      answeredRef.current = true;
      setResult(cancelled);
    } catch (cancelError) {
      console.error('Recovery cancel failed:', cancelError);
      // A dismissed passkey prompt goes back to where it was: nothing failed.
      if (!isPasskeyCancel(cancelError)) {
        failedWith = recoveryFailure(cancelError, { viewer: 'owner', step: 'cancel' });
        setFailure(failedWith);
      }
    } finally {
      onSubmissionInFlight?.(false);
      submittingRef.current = false;
      setIsCancelling(false);
    }
    if (failedWith?.copy.check) await check(failedWith);
  };

  // A transaction from the account on one network, where the relay cannot reach the request: the
  // account on that network cancels it there (`Account.cancelRecoveryOnNetwork`). Whatever it came
  // to, the owners there are read: the request's new passkey among them means the recovery already
  // completed there.
  const handleCancelOnNetwork = async (chainId: number, shown: RecoveryCancelNetwork[]) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setNetworkCancel({ chainId, state: 'sending', shown });
    onSubmissionInFlight?.(true);
    let account: Account | null = null;
    const completed = async () =>
      account && ceremony ? await recoveryNewPasskeyIsOwner(account, ceremony.subject) : null;
    try {
      account = await accountOn(chainId);
      if (!account) throw new Error(`No account on chain ${chainId} to cancel with`);
      const sent = await account.cancelRecoveryOnNetwork(requestId);
      // The first cancel to leave the request gone answers the app, as a relayed one does. A request
      // still held there, or not read again, is no answer yet.
      if (sent.gone === true && !answeredRef.current) {
        const answer = recoveryNetworkCancelResult(shown, chainId);
        onCancelled?.(answer);
        setNetworkAnswer(answer);
        answeredRef.current = true;
      }
      setNetworkCancel({ chainId, state: recoveryNetworkCancelOutcome(sent, await completed()), shown });
    } catch (cancelError) {
      console.error('Recovery cancel on a network failed:', cancelError);
      // A dismissed passkey prompt goes back to where it was: nothing failed.
      setNetworkCancel(
        isPasskeyCancel(cancelError)
          ? null
          : {
              chainId,
              state: recoveryNetworkCancelOutcome({ error: cancelError }, await completed()),
              shown,
              failure: recoveryFailure(cancelError, { viewer: 'owner', step: 'cancel' }),
            }
      );
    } finally {
      onSubmissionInFlight?.(false);
      submittingRef.current = false;
    }
  };

  // The network fee of a cancel sent as a transaction on a network, with the account there.
  const estimateCancelOnNetwork = async (chainId: number): Promise<string> => {
    const account = await accountOn(chainId);
    if (!account) throw new Error(`No account on chain ${chainId} to estimate with`);
    return await account.calculateGasCost([buildCancelRecoveryRequestCall(requestId)]);
  };

  const handleClose = () => {
    // The dismissable gate commits a render late: a same-tick close must not report "rejected"
    // while the signed cancel is being relayed.
    if (submittingRef.current) return;
    // Closing the outcome screen is Done: the cancel already happened. The dialog reports how it
    // stands itself; reached here, nothing says it went through everywhere.
    if (result) return onDone(result, { cancelledEverywhere: false });
    // A cancel found to have gone through after its answer was lost: the app gets that success.
    if (found) {
      if (!answeredRef.current) onCancelled?.(found);
      answeredRef.current = true;
      return onDone(found, { cancelledEverywhere: true });
    }
    // A cancel sent as a transaction already answered the app.
    if (networkAnswer) return onDone(networkAnswer, { cancelledEverywhere: false });
    // Another account's request, which the screen showed as such: core's own refusal of it.
    if (recoveryRequestForAnotherAccount(ceremony, account)) return onClose(recoveryNotForAccountError(requestId));
    onClose(failure?.error);
  };

  const canSendOn = (chainId: number) => !!openAccountOn || chainId === connectedChainId;
  return (
    <RecoveryCancelDialog
      open
      onOpenChange={(newOpen) => {
        if (!newOpen) handleClose();
      }}
      origin={typeof window !== 'undefined' ? window.location.origin : 'unknown'}
      appName={appName}
      appLogoUrl={appLogoUrl}
      apiKey={apiKey}
      mainnetRpcUrl={getMainnetRpcUrl(apiKey)}
      ceremony={ceremony}
      failed={failed}
      readFailure={readFailure}
      problem={problem}
      ownerKey={ownerKey}
      account={account}
      onConfirm={handleConfirm}
      isCancelling={isCancelling}
      result={result}
      failure={
        failure && {
          copy: failure.copy,
          details: failure.details,
          onRetry: () => void handleConfirm(),
          onCheck: () => void check(failure),
          checking,
        }
      }
      onCancel={handleClose}
      onDone={onDone}
      onAwaitingUserChange={onAwaitingUser}
      onCancelOnNetwork={(chainId, shown) => void handleCancelOnNetwork(chainId, shown)}
      canCancelOnNetwork={canSendOn}
      connectedChainId={connectedChainId}
      networkCancel={
        networkCancel && {
          chainId: networkCancel.chainId,
          state: networkCancel.state,
          failure: networkCancel.failure && {
            copy: networkCancel.failure.copy,
            details: networkCancel.failure.details,
          },
        }
      }
      estimateCancelOnNetwork={estimateCancelOnNetwork}
      sponsoredOn={sponsoredOn}
    />
  );
}

// RecoveryCancelDialogWrapper - handles wallet_cancelRecovery (R22)
//
// The owner cancels the request the app names: one signature, relayed by JAW to every network
// where the request waits. The app gets the outcome the moment it is relayed; the statuses stay
// on screen until Done. A cancel that fails stays on screen with why, and closing answers with
// that failure. The screen acts for the account the request is for: with the signed-in passkey
// when it is that account's own, else the account screen asks for one that is. Where the relay
// cannot reach the request, the same passkey's account on that network cancels it with a
// transaction.
function RecoveryCancelDialogWrapper({
  request,
  onApprove,
  onReject,
  onSubmissionInFlight,
  onAwaitingUser,
  apiKey,
  defaultChainId,
  paymasters,
  appName,
  appLogoUrl,
  serverUrl,
}: {
  request: CancelRecoveryUIRequest;
  onApprove: (data: RecoveryCancelResult, holdMs?: number) => void;
  onReject: (error?: Error) => void;
  onSubmissionInFlight?: (inFlight: boolean) => void;
  onAwaitingUser?: (waiting: boolean) => void;
  apiKey?: string;
  defaultChainId?: number;
  paymasters?: Record<number, PaymasterConfig>;
  appName?: string;
  appLogoUrl?: string | null;
  serverUrl?: string;
}) {
  const chainId = request.data.chainId || defaultChainId || 1;
  const paymasterUrl = paymasters?.[chainId]?.url;
  // Only the request's own account will do: the cancel is signed as the Account's own address.
  const { account, needsPasskey, switchedTo, signingAccount } = useSigningAccount({
    apiKey,
    chainId,
    paymasterUrl,
    address: request.data.address,
    exact: true,
  });
  // The key that signs the cancel: the signed-in passkey's, when it is the account's own.
  const ownerKey = useMemo(
    () => signedInKeyOf(request.data.address, apiKey),
    // Read again once the account screen signs another passkey in.
    [request.data.address, apiKey, account]
  );
  // The signed-in passkey's account on another network, for a cancel sent as a transaction there:
  // the same account, or nothing is sent.
  const openAccountOn = async (target: number): Promise<Account> => {
    if (target === chainId) return await signingAccount();
    const other = await getAccountForSigning(apiKey, target, paymasters?.[target]?.url);
    if (other.address.toLowerCase() !== request.data.address.toLowerCase()) throw notOwnerError(request.data.address);
    return other;
  };

  if (needsPasskey) {
    return (
      <PasskeySwitchDialog
        expectedAccount={request.data.address}
        exact
        apiKey={apiKey}
        chainId={chainId}
        paymasterUrl={paymasterUrl}
        serverUrl={serverUrl}
        onSwitched={switchedTo}
        onCancel={() => onReject(UIError.userRejected())}
      />
    );
  }

  return (
    <RecoveryCancelFlow
      requestId={request.data.requestId}
      openAccount={signingAccount}
      openAccountOn={openAccountOn}
      connectedChainId={chainId}
      sponsoredOn={(target) => !!paymasters?.[target]?.url}
      ownerKey={ownerKey}
      account={request.data.address}
      apiKey={apiKey}
      appName={appName}
      appLogoUrl={appLogoUrl}
      onCancelled={(result) => onApprove(result, RECOVERY_OUTCOME_HOLD_MS)}
      // The last cancel failed and nothing went through since: the app gets that failure.
      onClose={(failed) => onReject(failed === undefined ? UIError.userRejected() : recoveryAppError(failed))}
      // The app already has its answer: this only closes the screen.
      onDone={(latest) => onApprove(latest)}
      onSubmissionInFlight={onSubmissionInFlight}
      onAwaitingUser={onAwaitingUser}
    />
  );
}

// GuardianApproveDialogWrapper - handles wallet_approveRecovery (R22)
//
// The provider signed the guardian in first. The screen reads the request, says when this account
// can't approve it (before any prompt when its key is known here), and approves once with the
// guardian's passkey. The app gets the approval the moment it is posted; the count stays on screen
// until Done.
function GuardianApproveDialogWrapper({
  request,
  onApprove,
  onReject,
  onSubmissionInFlight,
  apiKey,
  defaultChainId,
  paymasters,
  appName,
  appLogoUrl,
  serverUrl,
}: {
  request: ApproveRecoveryUIRequest;
  onApprove: (data: CeremonyApproval, holdMs?: number) => void;
  onReject: (error?: Error) => void;
  onSubmissionInFlight?: (inFlight: boolean) => void;
  apiKey?: string;
  defaultChainId?: number;
  paymasters?: Record<number, PaymasterConfig>;
  appName?: string;
  appLogoUrl?: string | null;
  serverUrl?: string;
}) {
  const [open, setOpen] = useState(true);
  const [isApproving, setIsApproving] = useState(false);
  const [approval, setApproval] = useState<CeremonyApproval | null>(null);
  // Core refused the approval before any prompt (-32602): the screen says why (not a guardian, the
  // request expired, its guardians could not be read, or it is not the request its id names), and
  // closing answers with core's own error.
  const [refusal, setRefusal] = useState<{ block: GuardianApprovalBlock; error: UIError } | null>(null);
  // Anything else that failed: said on screen in `recoveryErrorCopy`'s words, with the one action
  // it allows, and the app is answered with it when the screen closes.
  const [failure, setFailure] = useState<RecoveryFailure | null>(null);
  // The request as it was signed: what a look reads against, and what is sent again.
  const [signed, setSigned] = useState<Ceremony | null>(null);
  const [checking, setChecking] = useState(false);
  // Synchronous re-entry guard: one tap, one approval.
  const submittingRef = useRef(false);

  const chainId = request.data.chainId || defaultChainId || 1;
  const paymasterUrl = paymasters?.[chainId]?.url;
  // Only the guardian's own account will do: the approval is signed with the Account's own key.
  const { account, needsPasskey, switchedTo, signingAccount } = useSigningAccount({
    apiKey,
    chainId,
    paymasterUrl,
    address: request.data.address,
    exact: true,
  });
  const read = useRecoveryRequest(request.data.requestId, apiKey);
  const { ceremony, failed, problem } = read;
  const readFailure = useRecoveryReadFailure(read, { viewer: 'guardian', step: 'approve' });
  const pending = usePendingRecoveries(ceremony?.account, apiKey);
  const { name: owner } = useRecoveryName(ceremony?.account, getMainnetRpcUrl(apiKey));
  const guardianKey = useMemo(
    () => signedInKeyOf(request.data.address, apiKey),
    // Read again once the account screen signs another passkey in.
    [request.data.address, apiKey, account]
  );
  const block = refusal ? refusal.block : ceremony ? guardianApprovalBlock(ceremony, guardianKey) : null;
  // Guardians that could not be read may load on the next read of the request: that read decides
  // again, as the screen says it will.
  useEffect(() => {
    setRefusal((current) => (current?.block === 'unreadable' ? null : current));
  }, [ceremony]);

  // The approval is in: the app gets it now, and the count stays on screen until Done.
  const approved = (result: CeremonyApproval) => {
    onApprove(result, RECOVERY_OUTCOME_HOLD_MS);
    setFailure(null);
    setApproval(result);
  };

  // An approval whose answer never arrived: the request is read again before anything is sent
  // again. Found there, it is the approval; not there, the screen offers to send it again.
  const check = async (shown: Ceremony, current: RecoveryFailure) => {
    setChecking(true);
    try {
      const { recorded, ceremony: fresh } = await checkRecoveryApproval({
        requestId: request.data.requestId,
        guardian: guardianKey,
        apiKey,
      });
      if (recorded) return approved(recoveryApprovalFrom(fresh));
      setFailure({
        ...current,
        copy: recorded === false ? recoveryNotThereCopy('approve', true) : recoveryApprovalUnknownCopy(true),
      });
    } catch (readError) {
      // The look itself failed: the failure stays, with its offer to look again.
      console.error('Checking the recovery approval failed:', readError);
    } finally {
      setChecking(false);
    }
  };

  // `shown` is the request the screen displays when Approve is pressed: it is what gets signed.
  const handleApprove = async (shown: Ceremony) => {
    if (submittingRef.current || block || problem) return;
    submittingRef.current = true;
    setIsApproving(true);
    setFailure(null);
    setSigned(shown);
    onSubmissionInFlight?.(true);
    let failedWith: RecoveryFailure | null = null;
    try {
      const guardian = await signingAccount();
      // Core signs this object as it is, after checking it against the request id and its expiry,
      // and that this key is one of its guardians, before the prompt.
      const result = await guardian.approveRecovery(request.data.requestId, shown);
      // Answered now: the approval is posted, so nothing after it may report a rejection.
      approved(result);
    } catch (error) {
      console.error('Recovery approval failed:', error);
      const refused = guardianApprovalRefusal(error);
      // A dismissed passkey prompt goes back to the review as it was: nothing failed.
      if (isPasskeyCancel(error)) return;
      if (refused) setRefusal({ block: refused, error: recoveryRejection(error) });
      else {
        failedWith = recoveryFailure(error, { viewer: 'guardian', step: 'approve', ownerName: owner });
        setFailure(failedWith);
      }
    } finally {
      onSubmissionInFlight?.(false);
      submittingRef.current = false;
      setIsApproving(false);
    }
    if (failedWith?.copy.check) await check(shown, failedWith);
  };

  // The app already has its approval: this only closes the screen.
  const handleDone = () => {
    if (!approval) return;
    setOpen(false);
    onApprove(approval);
  };

  const handleClose = () => {
    if (submittingRef.current) return;
    if (approval) return handleDone();
    setOpen(false);
    // A request this account can't approve answers with why, as core would.
    if (refusal) return onReject(refusal.error);
    if (problem || block) {
      return onReject(
        new UIError(
          standardErrorCodes.rpc.invalidParams as UIErrorCode,
          problem === 'not-found'
            ? 'This recovery request does not exist'
            : problem === 'unverified' || block === 'unverified'
              ? 'This recovery request could not be verified'
              : block === 'not-guardian'
                ? 'This account is not a guardian of this recovery request'
                : block === 'unreadable'
                  ? 'The guardians of this recovery request could not be read; try again'
                  : block === 'expired'
                    ? 'This recovery request has expired'
                    : 'This recovery request no longer takes approvals'
        )
      );
    }
    // The last approval failed and nothing went through since: the app gets that failure.
    if (failure) return onReject(recoveryAppError(failure.error));
    onReject(UIError.userRejected());
  };

  if (needsPasskey) {
    return (
      <PasskeySwitchDialog
        expectedAccount={request.data.address}
        exact
        apiKey={apiKey}
        chainId={chainId}
        paymasterUrl={paymasterUrl}
        serverUrl={serverUrl}
        onSwitched={switchedTo}
        onCancel={handleClose}
      />
    );
  }

  return (
    <GuardianApproveDialog
      open={open}
      onOpenChange={(newOpen) => {
        if (!newOpen) handleClose();
      }}
      origin={typeof window !== 'undefined' ? window.location.origin : 'unknown'}
      appName={appName}
      appLogoUrl={appLogoUrl}
      mainnetRpcUrl={getMainnetRpcUrl(apiKey)}
      ceremony={ceremony}
      failed={failed}
      readFailure={readFailure}
      problem={problem}
      openRequests={pending.status === 'pending' ? pending.requests : null}
      guardian={request.data.address}
      block={block}
      onApprove={handleApprove}
      isApproving={isApproving}
      approval={approval}
      failure={
        failure && {
          copy: failure.copy,
          details: failure.details,
          onRetry: signed ? () => void handleApprove(signed) : undefined,
          onCheck: signed ? () => void check(signed, failure) : undefined,
          checking,
        }
      }
      onCancel={handleClose}
      onDone={handleDone}
    />
  );
}

// UnsupportedMethodDialogWrapper - handles unknown/unsupported methods
function UnsupportedMethodDialogWrapper({ method, onReject }: { method: string; onReject: (error?: Error) => void }) {
  const [open, setOpen] = useState(true);
  const [isClosing, setIsClosing] = useState(false);

  const origin = typeof window !== 'undefined' ? window.location.origin : 'unknown';

  const handleClose = () => {
    if (!isClosing) {
      setIsClosing(true);
      setOpen(false);
      // Use UIError.unsupportedRequest which has proper error code
      onReject(UIError.unsupportedRequest(method));
    }
  };

  return (
    <DefaultDialogComponent
      open={open}
      onOpenChange={(newOpen) => {
        if (!newOpen) handleClose();
        else setOpen(newOpen);
      }}
      contentStyle={{
        width: 'fit-content',
        maxWidth: '450px',
      }}
    >
      <div className="flex flex-col gap-6 p-6">
        {/* Error Icon */}
        <div className="flex justify-center">
          <div className="bg-warning/10 flex h-16 w-16 items-center justify-center rounded-full">
            <svg className="text-warning h-8 w-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
              />
            </svg>
          </div>
        </div>

        {/* Content */}
        <div className="text-center">
          <h3 className="text-foreground mb-2 text-xl font-bold">Unsupported Method</h3>
          <p className="text-muted-foreground mb-4 text-sm">This wallet does not support the following method:</p>
          <div className="bg-muted rounded-lg p-4">
            <code className="text-foreground break-all font-mono text-sm">{method}</code>
          </div>
        </div>

        {/* Origin */}
        <p className="text-muted-foreground text-center text-xs">Origin: {origin}</p>

        {/* Close Button */}
        <button
          onClick={handleClose}
          disabled={isClosing}
          className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:bg-muted disabled:text-muted-foreground w-full rounded-lg px-6 py-3 font-semibold transition-colors"
        >
          {isClosing ? 'Closing...' : 'Close'}
        </button>
      </div>
    </DefaultDialogComponent>
  );
}
