#!/usr/bin/env bash
# The automated proof of the fee-token preselection: the hook and pure-function tests, and the
# Lean model when a Lean toolchain is installed. Output goes to evidence/<timestamp>/. Vitest runs
# with NO_COLOR, so its summary stays plain under CI or FORCE_COLOR.
set -euo pipefail
root="$(git rev-parse --show-toplevel)"
out="$root/tools/verify/evidence/$(date +%Y%m%d-%H%M%S)-fee-token"
mkdir -p "$out"
git -C "$root" rev-parse HEAD > "$out/commit.txt"

# The tests import @jaw.id/core from source, which needs its generated sdk-info.ts.
(cd "$root" && NX_DAEMON=false bunx nx run @jaw.id/core:generate-sdk-info) > "$out/sdk-info.txt" 2>&1 \
  || { echo "sdk-info  FAILED, see $out/sdk-info.txt"; exit 1; }
(cd "$root/packages/ui" && NO_COLOR=1 bunx vitest run src/hooks/useGasEstimation.test.ts src/utils/feePreselect.test.ts \
  src/react/ReactUIHandler.previewNoninterference.test.tsx src/react/ReactUIHandler.feeRefusal.test.tsx \
  src/react/ReactUIHandler.permissionFeeRefusal.test.tsx \
  src/components/TransactionDialog/index.previewNoninterference.test.tsx) > "$out/vitest.txt" 2>&1 \
  || { grep -E "Test Files|Tests " "$out/vitest.txt" || true; echo "vitest    FAILED, see $out/vitest.txt"; exit 1; }
grep -E "Test Files|Tests " "$out/vitest.txt"
# The keys popup: the fee estimate alone decides which token can pay, and the transaction
# and permission send paths, against the built @jaw.id/ui it imports.
(cd "$root" && NX_DAEMON=false NO_COLOR=1 FORCE_COLOR=0 bunx nx test @jaw-mono/keys-jaw-id --outputStyle=static \
  -- src/components/TransactionModal/outflowHold.test.tsx src/components/TransactionModal/feeRefusal.test.tsx \
  src/components/PermissionModal/feeRefusal.test.tsx) > "$out/keys.txt" 2>&1 \
  || { grep -E "Test Files|Tests " "$out/keys.txt" || true; echo "keys      FAILED, see $out/keys.txt"; exit 1; }
grep -E "Test Files|Tests " "$out/keys.txt"

if command -v lake >/dev/null 2>&1 || [ -x "$HOME/.elan/bin/lake" ]; then
  export PATH="$HOME/.elan/bin:$PATH"
  (cd "$root/lean" && lake build Model.FeePreselect) > "$out/lean.txt" 2>&1 \
    && echo "lean      Model.FeePreselect builds (proofs and #guard checks hold)" \
    || { echo "lean      FAILED, see $out/lean.txt"; exit 1; }
  if grep -q "declaration uses 'sorry'" "$out/lean.txt"; then echo "lean      unfinished proof (sorry)"; exit 1; fi
else
  echo "lean      not checked: no Lean toolchain (install elan)" | tee "$out/lean.txt"
fi

echo "evidence  $out"
