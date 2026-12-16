#!/bin/sh
# Runs Stryker, with two workers, on the risky source files of one project that
# the branch changed since it left base-ref, instead of every risky file. Only
# committed changes count, and changes outside .github/risky-paths are not
# mutated. It runs locally only; wrap it in the machine's mutation lock if
# there is one, since it takes a slot for the whole run.
#
# Usage: sh tools/verify/mutate-changed.sh <project-root> [base-ref]
#   sh tools/verify/mutate-changed.sh apps/keys-jaw-id origin/main
#
# apps/keys-jaw-id runs in place: Stryker edits its files and puts them back at
# the end. A run killed midway leaves mutated files behind, so a dirty tree is
# refused there; `git restore <project-root>/src` undoes a crash.

set -eu

root="${1:?usage: mutate-changed.sh <project-root> [base-ref]}"
base="${2:-origin/main}"
cd "$(git rev-parse --show-toplevel)"

if [ ! -f "$root/stryker.config.json" ]; then
  echo "No stryker.config.json in $root." >&2
  exit 1
fi
if grep -q '"inPlace": true' "$root/stryker.config.json" && [ -n "$(git status --porcelain -- "$root/src")" ]; then
  echo "$root runs in place; commit or stash the changes under $root/src first." >&2
  exit 1
fi

changed=$(MUTATION_BASE="$base" node tools/ci/mutation-targets.mjs "$root")
if [ -z "$changed" ]; then
  echo "No risky source files changed under $root/src since $base."
  exit 0
fi

# Not through `nx run <project>:mutation -- --mutate`: nx joins the arguments
# into a shell line, and the shell expands the [[] escape of a route folder
# such as [id] back to [id], which the mutation tool then matches to nothing.
bunx nx run-many -t generate-sdk-info --outputStyle=static
echo "Mutating: $changed"
cd "$root"
bunx stryker run --mutate "$changed" --concurrency 2
