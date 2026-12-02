# Account recovery

An owner picks guardians and how many of them must agree. Someone who lost their passkey makes a new one and opens a request; the guardians approve it from a link; after the wait the new passkey is an owner. Until then the owner sees a warning wherever they sign in and can cancel the request. Every owner change is one passkey signature that JAW relays to each network that can take it (an admin batch); a request is a ceremony the backend holds and moves on each network.

Code: core `packages/core/src/rpc/recovery.ts`, `rpc/recoveryBackend.ts`, `errors/recoveryBackendError.ts` and the recovery methods of `account/Account.ts`; the screens in `packages/ui/src/components/Recovery*`, `GuardianApproveDialog`, `RemoveOldPasskey`; keys `apps/keys-jaw-id/src/components/Recovery*Modal`, `GuardianApproveModal`, `GuardianPage` (`/recover/approve/<request id>`) and `OnboardingSection`.

## Sub-features

- Set up and edit guardians, in the keys popup (Cross-Platform) and in the app's own dialog (App-Specific). Repair a network that is behind or holds different guardians. Activate a network that cannot take a change yet.
- Start a recovery: "Lost your passkey?" on the account screen, or an app calling `wallet_startRecovery`, even one that never connected.
- Approve as a guardian, on the guardian page with a passkey or a browser wallet, or in the popup for `wallet_approveRecovery`.
- Follow the request: the recovering user's status screen, the request code both people read out loud.
- Cancel as the owner, from the warning on the account screen.
- Finish: sign in with the new passkey, remove the old one.

## How to get to it (user POV)

- Playground `http://localhost:3002/core` (Cross-Platform) or `http://localhost:3002/core?mode=app-specific` (App-Specific, needs `NEXT_PUBLIC_API_KEY`). Connect with `eth_requestAccounts`, then the Recovery category: `wallet_setupRecovery` (presets "Alice + Bob, 48h, both approve", "Carol alone, 48h", or Custom), `wallet_getRecovery`, `wallet_startRecovery`. The wagmi page `http://localhost:3002/wagmi` has `useSetupRecovery` and `useRecovery`.
- The guardian page: `http://localhost:3001/recover/approve/<request id>`, the link the status screen shows. Keys needs `NEXT_PUBLIC_RECOVERY_API_KEY` at build time, or the page reads "Recovery approval is unavailable".

## Layer 1, no network

```bash
NX_DAEMON=false bunx nx run-many -t test -p @jaw.id/core @jaw.id/ui @jaw.id/wagmi @jaw-mono/keys-jaw-id
```

The recovery files are `packages/core/src/rpc/recovery*.test.ts` (with the vectors in `packages/core/vectors/recovery-*.json`), `provider/JAWProvider.recovery.test.ts`, `account/Account.recovery.test.ts`, the `Recovery*`, `Guardian*` and `ReactUIHandler.*recovery*`/`ceremony`/`startRecovery` tests in ui, `packages/wagmi/src/lib/internal/react.recovery.test.ts`, and the keys `Recovery*Modal`, `GuardianApproveModal`, `GuardianPage`, `RequestModals/recovery` tests. Proof: every file passes; the `it.fails` entries are known gaps, not failures.

## Layer 2, browser with the API mocked

```bash
cd e2e && CI=1 bunx playwright test recovery.spec.ts --config playwright.config.ts --project=chromium
```

`CI=1` builds both apps and serves the production builds. `recovery-backend.ts` stands in for the recovery backend, the wallet routes and the chain reads. Proof: the list reporter shows all nine tests passing (setup in both modes, "Lost your passkey?", a start from an app that never connected, the guardian page approving with a wallet, refusing a request that is not the one its link names, a request that does not exist, an approval held by a daily limit, and the owner's cancel).

## Layer 3, a person against the local stack

Needs the local stack below running, both apps built from the commit under test, a browser with a passkey provider, one browser-wallet extension holding a guardian key, and a second browser profile for the recovering user. Use two networks where recovery is on (for example Base Sepolia and Sepolia), so the network lists show more than one.

Every step: take a screenshot of the screen named, and write down the ids it shows.

**Set up (Cross-Platform)**

1. `/core`, connect, Recovery, `wallet_setupRecovery` with Custom: the guardian wallet's address and a second address, `delay` 120, threshold 1. Execute.
   Expect: the popup reads "Set up recovery", the Guardians list marks both "Added", the Networks section lists each network, and the button reads "Set up recovery". Confirm with the passkey.
2. Expect: "Setting up recovery", "Confirm with your passkey", then "Turning recovery on" and "This screen updates as each network confirms it.", then "Recovery is on" and "Each network above holds the change." Press Done. The playground log shows `OK` with `"door": "relay"` and the `batchId`.
3. Run `wallet_getRecovery`. Expect each network with `enrolled: true`, the two guardians and threshold 1.

**Edit and repair (App-Specific)**

4. `/core?mode=app-specific`, connect, `wallet_setupRecovery` with the preset "Carol alone, 48h". Expect "Update recovery", the old guardians struck through as "Removed", Carol "Added", and "Confirm changes". Confirm; the outcome reads "Recovery updated".
5. To see a repair: change the guardians on one network only (step 4 with that network switched off, then on again). Expect "Not every network has these guardians" on the review, and the button "Bring <network> in line" (or "Set up on <network>" for one that has none). It signs once per group: "Bringing networks in line", then "Networks brought in line".

**Start (the recovering user, second profile)**

6. `/core`, `eth_requestAccounts`, then "Lost your passkey?". Expect "Recover your account.". Type the account's address in "Name or address". Expect the account card with "Recovery on". Press Continue.
7. Expect "New key, same account." with the guardians, the waiting period and the networks. Press "Create new passkey" and follow the prompt ("Creating your new passkey").
8. Expect "Ask your guardians.", "Guardians · 0 of 1 approved", the link under "Link for your guardians", and "Your request code: XXX-XXX". Write down the request id (the link's last segment) and the code.
9. Separately, from an app that never connected (a fresh profile), run `wallet_startRecovery`. Expect the popup to open straight on "Recover your account.", with no account screen first.

**Approve (the guardian)**

10. Open the link with the guardian wallet's extension. Expect "Approve a new passkey for <account>", "Request code: XXX-XXX" with the same code as step 8, the warning "Before you approve", and both ways to approve off until both boxes are ticked ("Tick both boxes above to approve.").
11. Tick both, press "Approve with a wallet", sign in the extension. Expect "Approving recovery", "Confirm in your wallet", then "You approved." with "Approvals 1 of 1" and the networks.
12. Back in the second profile: the status screen moves to "Waiting period." with each network and its time left. The ceremony read (`GET /recovery/v2/ceremonies/<id>`) shows `REQUESTED` and a `requestTxHash` per network. Write the hashes down.

**Cancel (the owner, first profile)**

13. Open the account screen (`eth_requestAccounts` on a disconnected app). Expect the warning "Someone is recovering this account" with "Review and cancel".
14. Press it. Expect "Cancel this recovery?", the request's facts (Requested, New passkey, Approvals, Could finish) and every network under Networks. Press "Cancel recovery" and confirm with the passkey ("Cancelling recovery").
15. Expect "Cancel on its way", then "Recovery cancelled" once every network lands it. The status screen in the second profile reads cancelled. Write down the batch id and the cancel transaction hashes.

**Finish (a request left to run its wait)**

16. Repeat 6 to 12 and let the wait pass. In the second profile press "Open my account" and sign in with the new passkey. Expect "You’re back in." and, under it, "Your old passkey still works. If someone else may have it, remove it." with "Remove passkey". Remove it, expect "Old passkey removed on <network>", then Continue: the app is connected as the same address.

**Forced edges**

17. A network switched off: turn recovery off for one network in the local proxy, then repeat steps 1, 13 and 10. Expect the setup review to leave that network out of Networks (the config read lists only the networks where recovery is on), the cancel review to mark it "Recovery is paused here" and its outcome "Not sent" (switched off after the cancel was sent instead: "Paused, not cancelled"), and the guardian page to read "This request is paused" for a request held there.
18. A daily limit reached: lower the account quota in the local recovery app to the approvals already given, then approve as the last guardian. Expect the guardian page to read "Your approval was saved" and "The request is on hold because a daily limit was reached. It moves again when a guardian approves again tomorrow.", and the recovering user's screen "On hold.".
19. A cancel that does not go through: stop the relayer (or let the cancel expire) after step 14. Expect the outcome "Not cancelled everywhere" with the network marked "Didn’t go through" and the button "Cancel again"; the next review reads "An earlier cancel didn’t go through on <network>".
20. A guardian that is not a guardian: open the link of step 10 with a wallet that is not one of the guardians and press "Approve with a wallet". Expect "This account isn’t a guardian of <account>" and "Only the guardians <account> chose can approve it." Nothing is sent: the ceremony read shows no new approval.

## Evidence

Under `tools/verify/evidence/<timestamp>-recovery/`: one screenshot per numbered step; a `ids.txt` with the account address, every request id and its code, every batch id, and every transaction hash (setup, request, cancel, execute, remove) with the network it is on; the explorer page of one request and one cancel transaction per network; `commit.txt` with `git rev-parse HEAD` of the build. For layer 2, the list reporter output and `e2e/test-results/` when a test failed.

## Local stack

A full run needs, on this machine: the recovery backend (`apps/recovery` in jan-back-mono, branch `feat/recovery-module`), the wallet backend with the passkey-to-account link (`apps/wallet`, branch `feat/account-recipe-v2`), the proxy (`apps/proxy`) for RPC and the bundler, Postgres and Kafka for them, and a chain where the recovery manager and the signature provider are deployed at the addresses in `packages/core/src/constants.ts` (a fork of Base Sepolia on Anvil with Alto as the bundler, or the testnets). The contracts and their deterministic deploy scripts are in `jaw-recovery`; the start scripts, ports and bring-up notes for all of it are in `recovery-demo` next to this repository (its `README.md`). Each service reads its own env file there: never copy a key, token or keyed URL from it into this repository, a log or the evidence.

Core always calls `https://api.justaname.id`, so the apps reach a local stack only through a development harness that sends `/proxy/v1`, `/recovery/v2` and `/wallet/v2` to the local services. That harness is not part of this repository. Keys needs `NEXT_PUBLIC_RECOVERY_API_KEY` set to a key the local stack accepts.

## Gotchas

- The guardian page and the popup show the same request code for the same request id; a different code means a different request.
- A cancel is only possible once the request is on a network (`REQUESTED`, or queued there). While guardians are still approving, the review reads "Nothing to cancel yet".
- The owner's warning reads the address stored with the passkey. An account stored before addresses were kept with it may show no warning the first time the account screen opens: the screen fills the address in as it renders, and the warning only reads it on the next read of the accounts.
- Under `next dev` the first popup compiles each route. For a layer 2 proof use `CI=1`, as for the connect flows.
