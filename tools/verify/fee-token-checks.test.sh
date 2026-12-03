#!/usr/bin/env bash
# fee-token-checks.sh must pass on a checkout where core's generated sdk-info.ts is missing,
# as on a fresh clone, and must name the vitest failure when a test fails. Colours are forced, as
# CI or FORCE_COLOR set them, so the summary must still print plain.
set -uo pipefail
root="$(git rev-parse --show-toplevel)"
script="$root/tools/verify/fee-token-checks.sh"
fail=0

# The second case appends a failing test to the probe and git restores it, so a run killed
# halfway is caught here by the next one instead of committed.
probe="$root/packages/ui/src/utils/feePreselect.test.ts"
git -C "$root" diff --quiet -- "$probe" || { echo "FAIL      $probe has local changes"; exit 1; }

rm -f "$root/packages/core/src/sdk-info.ts"
if out="$(CI=true FORCE_COLOR=1 "$script" 2>&1)" && grep -q "Test Files  4 passed (4)" <<<"$out"; then
  echo "ok        passes without sdk-info.ts, all 4 test files run"
else
  echo "FAIL      fails without sdk-info.ts:"; echo "$out"; fail=1
fi

# A failing test must fail the script and point at the vitest log.
trap 'git -C "$root" checkout -- "$probe"' EXIT
printf '\nit("probe", () => { expect(1).toBe(2); });\n' >> "$probe"
if out="$(CI=true FORCE_COLOR=1 "$script" 2>&1)"; then
  echo "FAIL      passes with a failing test"; fail=1
elif grep -q "vitest    FAILED" <<<"$out" && grep -q "Tests  1 failed" <<<"$out"; then
  echo "ok        reports a failing test"
else
  echo "FAIL      fails without naming vitest:"; echo "$out"; fail=1
fi

exit "$fail"
