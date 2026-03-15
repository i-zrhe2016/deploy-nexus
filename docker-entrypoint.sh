#!/usr/bin/env sh
set -eu

cd /root/deploy-nexus

lock_hash_file="node_modules/.package-lock.hash"
current_hash="$(sha256sum package-lock.json | awk '{print $1}')"
installed_hash=""

if [ -f "$lock_hash_file" ]; then
  installed_hash="$(cat "$lock_hash_file")"
fi

if [ ! -d node_modules/express ] || [ "$installed_hash" != "$current_hash" ]; then
  echo "[deploy-nexus] installing npm dependencies"
  npm ci --omit=dev
  mkdir -p node_modules
  printf '%s\n' "$current_hash" > "$lock_hash_file"
fi

exec npm start
