# Fee-token preselection in the signing dialog

When the dApp has no paymaster, the signing dialog lets the owner pay the network fee in the coin (ETH on Base Sepolia) or in an ERC-20 through the JAW paymaster. The dialog opens on a token the account can pay with:

- the coin, when its balance covers the coin fee plus the value the calls send (under a permission, only the fee);
- otherwise the first ERC-20 the paymaster proved can pay (priced, with a balance over its "Up to" ceiling);
- otherwise nothing, with "Insufficient funds" in the fee row and Confirm disabled.

An ERC-20 is offered only when the paymaster prices it, its balance covers the "Up to" ceiling, and the fee estimate does not find it short after the calls. The estimate replays the calls and reads each token's balance after them (`feeAfterCalls` in `@jaw.id/core`); a token it finds `short` reads "Used by this transaction" when its balance covered the fee before the calls, "Insufficient" when it never did. When the replay can't run (`unchecked`: no `eth_simulateV1`, a timeout, a 7702 sender), the balance before the calls decides and the paymaster refuses the token at signing, before the passkey prompt, if the calls leave it short.

In the dialogs of `packages/ui` (`ReactUIHandler`), a second check also applies: the balance less what the batch moves out of it, read from the dialog's asset preview once it has simulated, must cover the "Up to" ceiling, and both checks must pass. The keys `TransactionModal` does not run that second check: it hands the estimate no outflow, so there the preview is display only and starts no estimate. In both, `TransactionDialog` still keeps Confirm on "Estimating..." for an ERC-20 fee while the preview loads.

When the paymaster refuses a token because the calls would leave it short (`Erc20EstimationError` with reason `fee-not-payable-after-calls`), that token leaves the offer until the calls change or its balance grows. While estimating, the other tokens are estimated again without it, and the fee row reads "Insufficient funds" when nothing else can pay, never "Fee estimation failed". At send time, the transaction dialogs in `packages/ui` and the keys `TransactionModal` keep the request open, mark the token "Used by this transaction" and estimate again (`markFeeRefused` in `useGasEstimation`). A refusal naming a token that is not offered, and any other send error, still settles the request. The permission dialogs (`PermissionModal` in keys, `PermissionDialogWrapper` in `packages/ui`) do not do the send-time part yet: there the refusal still settles the request. A token the owner picks stays picked while it is still the one selected and can pay. Once an estimate finds it can't (short after the calls, refused, or no longer quoted), the dialog moves to the preselection on screen, so the owner sees the new token and fee before Confirm, or "Insufficient funds" when nothing can pay. An estimate that fails for a reason a retry can fix (a timeout, a network error, no response, a 5xx, a 408 or 429, a -32005 or -32603, the paymaster's -32000, from the quote endpoint as well) is not a verdict: the pick stays, reads "Estimation failed" with Retry, and Confirm stays disabled until an estimate prices it. Any other failure, such as another 4xx, a -32602 that is not the refusal or a -32501, would fail the same way on every retry, so it hands the pick back like a verdict. Code: `preselectFeeToken` in `packages/ui/src/utils/feePreselect.ts`, called from `handleEthSuccess` in `packages/ui/src/hooks/useGasEstimation.ts`. Model: `lean/Model/FeePreselect.lean`.

The grant and revoke screens do the send-time part too: keys `PermissionModal`, and `PermissionDialogWrapper` and `RevokePermissionDialogWrapper` in `packages/ui`. Core types the paymaster's refusal on `grantPermissions` and `revokePermission` the same way it does on `sendCalls`, so the screen can tell it apart from other failures.

## Sub-features

- The coin covers its fee: the dialog opens on the coin.
- Dust coin, or no coin, plus a payable ERC-20: the dialog opens on the ERC-20.
- Nothing can pay: "Insufficient funds", nothing preselected.
- The owner's pick survives the estimates landing while it can pay.
- A coin-only list that loads after the first estimate is still checked.
- A native send whose value leaves too little coin for the fee falls to the ERC-20.
- A batch that spends all of an ERC-20 does not offer it for the fee; one that leaves at least its ceiling does. Code: `outflowOf` and `paysAfterOutflow` in `packages/ui/src/utils/feePreselect.ts`.
- A token the fee estimate finds short after the calls is not offered, and reads "Used by this transaction" when its balance covered the fee before them.
- The paymaster refusing a token while estimating: the other tokens are estimated without it, and "Insufficient funds" shows when nothing else can pay.
- The paymaster refusing a token at send time, in the transaction dialogs of `packages/ui` and the keys `TransactionModal`: the dialog stays open, the token leaves the offer, the fee is estimated again, and the next Confirm sends with the token now selected. A later estimate after the balance grew offers it again.
- A token the owner picked that the estimate then finds short, or the paymaster refuses at send, hands the choice back to the preselection: the new token and fee show before Confirm, and "Insufficient funds" shows when nothing can pay.
- The same send-time refusal on a permission grant or revoke, in keys and in `packages/ui`: the screen stays open with its status cleared, and the next Confirm grants or revokes with the token now selected.

## How to get to it (user POV)

Playground `/core`, connected, `eth_sendTransaction` with `value` 0 to any address, Execute. In the popup, the "Network fee" row shows the fee and, on the right, the token button. Clicking it opens the "Pay with" list.

## Driving it with the unit tests and the model (layer 1)

```bash
tools/verify/fee-token-checks.sh
```

Proof: `vitest.txt` shows the `useGasEstimation preselects a fee token the account can pay with`, `useGasEstimation offers a fee token only if what the batch leaves of it covers the fee` and `useGasEstimation reads what the fee estimate found after the calls` blocks passing, `ReactUIHandler hands the batch outflow to the fee estimate` and `ReactUIHandler on a fee token refused at send time` passing, `keys.txt` shows the keys `TransactionModal/outflowHold.test.tsx` and `TransactionModal on a fee token the paymaster refuses at send time` passing, plus `preselectFeeToken` agreeing with the Lean vectors. `lean.txt` shows `Model.FeePreselect` built. Every sub-feature is covered here, including the two a person cannot easily reach by hand (the late coin-only list and the native send).

`vitest.txt` also shows `ReactUIHandler permission dialogs on a fee token the paymaster refuses at send time` passing, and `keys-permission.txt` shows `PermissionModal on a fee token the paymaster refuses at send time` passing.

## Driving it with a person on Base Sepolia (layer 3)

Needs: both apps running from the commit under test (`SKILL.md`, Launch), `doctor.sh` printing `DOCTOR OK`, a browser with a passkey provider, a second wallet that holds a little Base Sepolia ETH (to send dust), and the Circle faucet (https://faucet.circle.com, Base Sepolia USDC, token `0x036CbD53842c5426634e7929541eC2318f3dCF7e`). Use https://sepolia.basescan.org to read balances. Leave the playground's paymaster panel empty.

For every case: open `/core`, connect, run `eth_sendTransaction` with `to` your own address and `value` `0`, wait until the fee row stops reading "Estimating...", then take a screenshot of the popup showing the fee row and the token button. Cancel unless the case says Confirm.

**Account 1**, a fresh account: in the popup choose to create a new account with a new passkey. Note its address.

1. **No coin, enough USDC.** Send 2 USDC to the address from the Circle faucet. Run the request.
   Expect: the token button shows USDC, the fee row shows a USDC amount with "Up to", Confirm is enabled.
2. **Dust coin, enough USDC.** From the second wallet send 1000 wei (0.000000000000001 ETH) to the address. Run the request.
   Expect: the dialog opens on USDC, not ETH. Confirm is enabled. Press Confirm and sign: the playground log shows `OK`, and basescan shows the USDC balance lower by about the fee.
   This is the case ENGR-1521 fixed. Before the fix the dialog opened on ETH.
3. **Enough coin.** Send 0.001 ETH to the address. Run the request.
   Expect: the dialog opens on ETH, the fee row shows a dollar amount and an ETH amount, and Confirm is enabled.
4. **The owner's pick stays.** Same account, run the request, open "Pay with" and pick USDC as soon as the popup shows the fee row. Wait 30 seconds.
   Expect: USDC is still selected, with its fee and "Up to", and Confirm is enabled.

**Account 2**, another fresh account:

5. **Nothing can pay.** Send it 1000 wei of ETH and nothing else. Run the request.
   Expect: the fee row reads "Insufficient funds" and Confirm is disabled. Picking ETH by hand in "Pay with" keeps it blocked.
6. **A batch that spends all the USDC.** This one runs in the in-app dialog: open `/core?mode=app-specific`, create an account there (app-specific passkeys are per app, so Account 1 is not available), and fund it with 0.001 ETH and 2 USDC. Run `wallet_sendCalls` with one call, `transfer(<your second wallet>, <the whole USDC balance>)` on the USDC contract, and wait for the asset preview to list the USDC going out.
   Expect: in "Pay with", USDC is greyed out and the dialog is on ETH. Then the same with all but 1 USDC: USDC is offered again.

Proof: five screenshots plus the basescan page for case 2, saved under `tools/verify/evidence/<timestamp>-fee-token/` with the two addresses and the commit (`git rev-parse HEAD`).

## Gotchas

- An account that holds nothing at all gets an empty fee-token list, which the hook cannot tell apart from "fee tokens not offered". It then depends on the bundler rejecting the coin estimate with AA21. Record what the dialog shows for an empty account; it is not one of the five cases.
- The coin is compared with the displayed estimate (gas times the current gas price), as the owner chose. The bundler's prefund uses `maxFeePerGas`, so a coin balance between the estimate and the prefund opens on the coin and can fail with AA21 at send. Case 3 funds well above both.
- The dynamic list only offers ERC-20s the paymaster quotes. If USDC is missing from "Pay with", the paymaster does not quote it on Base Sepolia that day: report that instead of changing the case.
- A dApp with a paymaster sponsors the fee, and the picker disappears. Check the paymaster panel is empty.
- Under `next dev` the first popup compiles the route; a slow first "Estimating..." is not a failure.
