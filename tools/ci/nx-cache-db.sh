#!/usr/bin/env bash
# Nx lists its cached task results in a sqlite db under .nx/workspace-data,
# named after the machine id, and ignores any result its own db does not list.
# Every runner has a new id, so the db restored from the Actions cache is
# renamed to this runner's. machine-uid, which Nx uses, reads the same files.
set -euo pipefail
id=$(cat /var/lib/dbus/machine-id 2>/dev/null || cat /etc/machine-id 2>/dev/null || true)
id=$(tr -d '[:space:]' <<<"$id")
if [ -z "$id" ] || [ ! -d .nx/workspace-data ]; then
  echo "no machine id or no restored db, Nx starts from an empty cache"
  exit 0
fi
cd .nx/workspace-data
for f in *.db *.db-wal *.db-shm; do
  [ -e "$f" ] || continue
  to="$id.db${f#*.db}"
  [ "$f" = "$to" ] || mv "$f" "$to"
done
ls
