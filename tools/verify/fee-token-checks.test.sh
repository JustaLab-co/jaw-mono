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
keys_probe="$root/apps/keys-jaw-id/src/components/TransactionModal/feeRefusal.test.tsx"
for f in "$probe" "$keys_probe"; do
  git -C "$root" diff --quiet -- "$f" || { echo "FAIL      $f has local changes"; exit 1; }
done

rm -f "$root/packages/core/src/sdk-info.ts"
if out="$(CI=true FORCE_COLOR=1 "$script" 2>&1)" && grep -q "Test Files  6 passed (6)" <<<"$out" \
  && grep -q "Test Files  3 passed (3)" <<<"$out"; then
  echo "ok        passes without sdk-info.ts, all 6 ui test files and the 3 keys ones run"
else
  echo "FAIL      fails without sdk-info.ts:"; echo "$out"; fail=1
fi

# A failing test must fail the script and point at the vitest log.
trap 'git -C "$root" checkout -- "$probe" "$keys_probe"' EXIT
printf '\nit("probe", () => { expect(1).toBe(2); });\n' >> "$probe"
if out="$(CI=true FORCE_COLOR=1 "$script" 2>&1)"; then
  echo "FAIL      passes with a failing test"; fail=1
elif grep -q "vitest    FAILED" <<<"$out" && grep -q "Tests  1 failed" <<<"$out"; then
  echo "ok        reports a failing test"
else
  echo "FAIL      fails without naming vitest:"; echo "$out"; fail=1
fi
git -C "$root" checkout -- "$probe"

# A failing keys test must fail the script and point at the keys log.
printf '\nit("probe", () => { expect(1).toBe(2); });\n' >> "$keys_probe"
if out="$(CI=true FORCE_COLOR=1 "$script" 2>&1)"; then
  echo "FAIL      passes with a failing keys test"; fail=1
elif grep -q "keys      FAILED" <<<"$out" && grep -q "Tests  1 failed" <<<"$out"; then
  echo "ok        reports a failing keys test"
else
  echo "FAIL      fails without naming keys:"; echo "$out"; fail=1
fi

exit "$fail"
