#!/usr/bin/env bash
# Versions the packages, then builds and publishes every package whose version
# is not on npm yet: the ones this release bumped, and any an earlier release
# tagged but failed to publish.
# Build and publish run in their own processes because within one, Nx hashes
# files once and restores the build from before the version bump. The build is
# explicit because publish --projects skips task dependencies.
# Usage: tools/ci/release.sh
set -euo pipefail
before=$(git rev-parse HEAD)
bunx nx release --skip-publish
if [ "$(git rev-parse HEAD)" = "$before" ]; then
  echo "No new versions, skipping publish"
  exit 0
fi
missing=()
for manifest in packages/*/package.json; do
  name=$(node -p "require('./$manifest').name")
  version=$(node -p "require('./$manifest').version")
  if ! published=$(npm view "$name" versions --json); then
    # A package never published answers E404: it has no versions yet. Any
    # other error stops the release here.
    node -e 'process.exit(JSON.parse(process.argv[1]).error.code === "E404" ? 0 : 1)' "$published"
    published='[]'
  fi
  # npm prints a bare string instead of an array when there is one version.
  if ! node -e 'process.exit([].concat(JSON.parse(process.argv[1])).includes(process.argv[2]) ? 0 : 1)' "$published" "$version"; then
    missing+=("$name")
  fi
done
if [ ${#missing[@]} -eq 0 ]; then
  echo "Every package version is already on npm, skipping publish"
  exit 0
fi
projects=$(IFS=,; echo "${missing[*]}")
bunx nx run-many -t build --projects="$projects"
bunx nx release publish --projects="$projects"
