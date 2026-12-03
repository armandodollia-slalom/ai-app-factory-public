#!/usr/bin/env bash
# Builds the PROVER tree: the branch's lean-toolchain and OrderModel/** (locked Model.lean and
# Spec.lean, the prover's Proofs.lean and any files it imports) under the harness library root
# and lakefile-prover.toml. Elaborating prover files runs the prover's code with this process's
# rights (see the sandbox prerequisite in approach.md); the gate therefore builds the trusted
# tree first, uses no program and no harness file from this tree, and only reads the .olean
# files it produces, through rulecheck and leanchecker.
#   scripts/build-prover.sh <branch lean dir> <build dir> <build log outside the build dir>
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
src=$1; out=$2; log=$3
rm -rf "$out"; mkdir -p "$out"
cp "$src/lean-toolchain" "$out/"
rsync -a --exclude .lake "$src/OrderModel/" "$out/OrderModel/"
cp "$here/harness/lean/lakefile-prover.toml" "$out/lakefile.toml"
cp "$here/harness/lean/lake-manifest.json" "$here/harness/lean/OrderModel.lean" "$out/"
export ELAN_HOME="$here/tools/elan" PATH="$here/tools/elan/bin:$PATH"
(cd "$out" && lake build >"$log" 2>&1) || { grep -E '^error' "$log" | head -5; exit 1; }
