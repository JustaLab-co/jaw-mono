# LI.FI calls on the signing screen

A batch that approves LI.FI's diamond and calls one of GenericSwapFacetV3's ERC-20 to ERC-20 swaps opens as "Swap", with "via LI.FI" and its logo in a small line under the amounts: You send shows what the diamond pulls from the account, You get shows the least the receiver gets (`minAmountOut`, marked `≥`). Any other call to the diamond pinned for its chain (`lifi` in `packages/ui/src/utils/bridgeCalls/contracts.ts`) keeps Confirm disabled, with the red icon in the header and the line "This screen cannot read this LI.FI call, so it cannot be confirmed." next to the button.

## Sub-features

- The swap read: title, You send, You get, the Recipient row under Details.
- Notices: the receiver is not the account, a token outside the table, an approve to the diamond larger than what the batch's swaps pull of that token.
- The gate: Confirm stays disabled for an unread diamond call in any step, whatever the account, permission or loading state, and after a live bridge table loads.

## How to get to it (user POV)

The MCP server's swap link, or any dApp that sends LI.FI's calls through the wallet. In the playground: `http://localhost:3002/core`, connect, pick `wallet_sendCalls`, paste the calls as `calls`, press Execute.

`bun tools/verify/lifi-quote.mts --account <address> --chain 84532` fetches a fresh li.quest quote for 1 USDC to WETH and prints the two calls (approve the diamond, then the diamond call) as that JSON. On stderr it prints what the screen's reader makes of the diamond call. Use the connected account, since LI.FI pays the swap to `fromAddress`. `--chain 8453` does the same on Base.

## Layer 1, no network

`tools/verify/lifi-checks.sh` runs the reader, batch and dialog tests and builds `lean/Model/LifiGate.lean`, whose theorems say Confirm stays closed for any batch with an unread diamond call, that a live table never changes a pinned diamond, and that only a call to the pinned diamond is read as LI.FI.

## Layer 3, a person on Base Sepolia

Needs a Base Sepolia account with at least 1 USDC (`0x036CbD53842c5426634e7929541eC2318f3dCF7e`) and some ETH, or a sponsored setup.

1. Read case. Paste the calls from `lifi-quote.mts`. Proof: the popup title reads "Swap", the line under the amounts reads "via LI.FI", You send shows 1 USDC, You get shows `≥` the `toAmountMin` the script printed, in WETH, and Confirm is enabled once the fee settles. After Confirm, the playground log shows the hash and https://sepolia.basescan.org shows the account's WETH balance up by at least that minimum.
2. Block case. Take the same calls and replace the second call's `data` with a call the screen does not read, for example the Across V4 bridge call in `LIFI_BRIDGE_CALLS` of `packages/ui/src/utils/bridgeCalls/lifi.fixtures.ts` (it targets the same diamond). Proof: the title stays "Review Transaction", the red icon is in the header, the line shows next to Confirm, and Confirm stays disabled after the fee settles. Cancel; never confirm this case.

Evidence per case: a screenshot of the popup with the title, You get and the Confirm button, the userOp or transaction hash for the read case, and the commit the apps were built from.

## Gotchas

- A quote is good for a short while. Fetch it right before pasting.
- Under `next dev` the first popup load compiles the route; wait for "Network fee" to leave "Estimating...".
