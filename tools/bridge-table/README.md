# Bridge table

`bun tools/bridge-table/bridge-table.mts` diffs `BRIDGE_CHAINS` in `packages/ui/src/utils/bridgeCalls/contracts.ts` against Across's deployed addresses and Relay's `/chains`, prints an `ok` or `DIFF` line per field and exits 1 on any difference. It needs no install.

`bun tools/bridge-table/bridge-probe.mts` reads real Across quotes through the proxy and Relay quotes through the signing screen's readers and exits 1 if any quote reads as unreadable, or if no Across quote comes back (for example when the proxy is down). It bridges into every Across mainnet chain in the table, out of every chain with a prefunded store, and into NVDA on Robinhood Chain at a Uniswap size and a LiFi size. A mainnet chain it cannot pair prints a `skip` line. `bun test ./tools/bridge-table` checks that pair list without the network, and CI runs it. The readers import `@jaw.id/core`, so run `bunx nx build @jaw.id/core` first.

`bun tools/bridge-table/gate.mts verify.log previous.txt current.txt` reads the table's output and fails on any difference, except a `relay.solvers` one: Relay drops and relists solvers for hours at a time, so that fails only when `previous.txt`, the record of the last scheduled run, shows the same chain adding or dropping one of the same addresses. A first-day solver difference prints a warning. This run's solver differences are written to `current.txt`, and a missing previous record counts as empty.

`.github/workflows/bridge-table.yml` runs the table, the gate and the probe every day, keeps the solver record in the Actions cache between scheduled runs, and then runs `issue.mts`.

`bun tools/bridge-table/issue.mts verify.log previous.txt probe.log` keeps the drift issue through `gh`. The issue has a checkbox for each repo that pins these contracts and is done when all of them are ticked:

- While the gate or the probe fails, it opens the issue or updates the open one and keeps the ticks.
- The issue lists every difference its boxes cover. A difference that is not on that list yet is added to it and empties the boxes. A difference is a chain, field and address from the table, or a route whose quote does not read, so changing counts, quote details and a source that fails to load do not empty them. No Across quote coming back at all counts as a difference, because a contract change can first show up that way.
- If the last issue was closed with a box empty, it opens it again, even when the checks pass. One closed with every box ticked, or from before the boxes, stays closed, and the next failure opens a new issue.

`bun tools/bridge-table/export-bridge-table.mts` prints `BRIDGE_CHAINS` as JSON.
