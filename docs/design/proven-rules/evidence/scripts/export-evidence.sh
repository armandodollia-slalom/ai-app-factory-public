#!/usr/bin/env bash
# Copies the spike's evidence (sources, scripts and logs; no tools, no clone, no build output)
# to <dest>, which approach.md links as `evidence/`. Usage: scripts/export-evidence.sh <dest>
set -eu
src=$(cd "$(dirname "$0")/.." && pwd)
dest=$1
mkdir -p "$dest"
rsync -a --exclude '.lake' --exclude 'bin' --exclude 'obj' --exclude 'target' \
  --exclude 'node_modules' --exclude 'order_rules_bin' \
  "$src/lean" "$src/harness" "$src/rule" "$src/dafny" "$src/verus" "$src/aeneas" "$src/csharp" "$src/log" "$src/scripts" \
  "$src/start-time.txt" "$dest/"
mkdir -p "$dest/tools" && cp "$src/tools/dafny.sh" "$src/tools/verus.sh" "$dest/tools/"
echo "exported to $dest ($(du -sh "$dest" | cut -f1))"
