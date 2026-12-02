#!/usr/bin/env bash
# Versions the packages, then publishes only the ones that step released: a
# release adds a commit with a {projectName}@{version} tag per bumped package.
# Publish runs in its own process because within one, Nx hashes files once and
# restores the build from before the version bump.
# Usage: tools/ci/release.sh
set -euo pipefail
before=$(git rev-parse HEAD)
bunx nx release --skip-publish
if [ "$(git rev-parse HEAD)" = "$before" ]; then
  echo "No new versions, skipping publish"
  exit 0
fi
projects=$(git tag --points-at HEAD --list '@jaw.id/*@*' | sed 's/@[^@]*$//' | paste -sd, -)
if [ -z "$projects" ]; then
  echo "No release tags at HEAD, skipping publish"
  exit 0
fi
bunx nx release publish --projects="$projects"
