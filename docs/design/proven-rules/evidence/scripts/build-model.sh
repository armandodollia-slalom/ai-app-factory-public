#!/usr/bin/env bash
# Builds the TRUSTED tree: the model binary and the proof checker (rulecheck), from
#   the branch's lean-toolchain, OrderModel/Model.lean and OrderModel/Spec.lean (locked by the
#     hash; nothing else from the branch: no prover file is in this tree),
#   the rule's adapter Main.lean, and the harness RuleCheck.lean, lakefile-trusted.toml,
#   lake-manifest.json.
# Only locked and harness code is elaborated here, so nothing the prover wrote runs.
#   scripts/build-model.sh <branch lean dir> <build dir> [rule dir, default rule/]
# Prints the model binary's path.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
src=$1; out=$2; rule=${3:-$here/rule}
rm -rf "$out"; mkdir -p "$out/OrderModel"
cp "$src/lean-toolchain" "$out/"
cp "$src/OrderModel/Model.lean" "$src/OrderModel/Spec.lean" "$out/OrderModel/"
cp "$here/harness/lean/lakefile-trusted.toml" "$out/lakefile.toml"
cp "$here/harness/lean/lake-manifest.json" "$here/harness/lean/RuleCheck.lean" "$out/"
cp "$rule/adapter/lean/Main.lean" "$out/"
export ELAN_HOME="$here/tools/elan" PATH="$here/tools/elan/bin:$PATH"
(cd "$out" && lake build >"$out/build.log" 2>&1) || { grep -E '^error' "$out/build.log" | head -5; exit 1; }
echo "$out/.lake/build/bin/ordermodel"
