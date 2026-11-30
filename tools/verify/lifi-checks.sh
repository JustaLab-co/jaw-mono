#!/usr/bin/env bash
# The automated proof of the LI.FI read and its Confirm gate: the reader, batch and dialog tests,
# and the Lean model of the gate when a Lean toolchain is installed. Output goes to evidence/<timestamp>/.
set -euo pipefail
root="$(git rev-parse --show-toplevel)"
out="$root/tools/verify/evidence/$(date +%Y%m%d-%H%M%S)-lifi"
mkdir -p "$out"
git -C "$root" rev-parse HEAD > "$out/commit.txt"

# The dialog test imports @jaw.id/core from source, which needs its generated files.
(cd "$root" && NX_DAEMON=false bunx nx build @jaw.id/core) > "$out/build.txt" 2>&1 \
  || { echo "build     FAILED, see $out/build.txt"; exit 1; }
(cd "$root/packages/ui" && bunx vitest run src/utils/bridgeCalls/lifi.test.ts src/utils/bridgeCalls/lifi.property.test.ts \
  src/utils/bridgeCalls/batch.test.ts src/components/TransactionDialog/index.lifi.test.tsx) > "$out/vitest.txt" 2>&1 \
  || { echo "vitest    FAILED, see $out/vitest.txt"; exit 1; }
grep -E "Test Files|Tests " "$out/vitest.txt"

if command -v lake >/dev/null 2>&1 || [ -x "$HOME/.elan/bin/lake" ]; then
  export PATH="$HOME/.elan/bin:$PATH"
  (cd "$root/lean" && lake build Model.LifiGate) > "$out/lean.txt" 2>&1 \
    && echo "lean      Model.LifiGate builds (proofs and #guard checks hold)" \
    || { echo "lean      FAILED, see $out/lean.txt"; exit 1; }
  if grep -q "declaration uses 'sorry'" "$out/lean.txt"; then echo "lean      unfinished proof (sorry)"; exit 1; fi
else
  echo "lean      not checked: no Lean toolchain (install elan)" | tee "$out/lean.txt"
fi

echo "evidence  $out"
