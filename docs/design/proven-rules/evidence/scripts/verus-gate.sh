#!/usr/bin/env bash
# Verus version of the rule gate (Rust).
#   scripts/verus-gate.sh <branch crate dir> <rule dir: rules.lock + adapter/>
# From the ticket's branch it takes only spec.rs (locked by the hash), code.rs (the shipped code)
# and proofs.rs (the prover's). The verification root main.rs and the check check.rs are the
# rule's locked adapter (rule/verus/adapter), stored with the rule on the base branch and hashed
# into rules.lock with spec.rs, so exit 0 means Verus checked exactly these modules.
set -u
here=$(cd "$(dirname "$0")/.." && pwd)
crate=$1; rule=$2; lock=$rule/rules.lock
fail() { echo "GATE FAILED at $1"; exit 1; }
echo "1. lock hash (spec.rs + Verus version + the rule's adapter main.rs, check.rs)"
got=$(cat "$crate/spec.rs" "$here/tools/verus-dl/verus-arm64-macos/version.json" "$rule/adapter/main.rs" "$rule/adapter/check.rs" | shasum -a 256 | cut -d' ' -f1)
[ "$got" = "$(cut -d' ' -f1 "$lock")" ] || { echo "RULE STATEMENT CHANGED: $got != $(cut -d' ' -f1 "$lock")"; fail hash; }
echo "   ok $got"
echo "2. assemble: branch spec.rs, code.rs, proofs.rs + the rule's main.rs, check.rs; verus --no-cheating"
for f in main.rs check.rs; do
  [ -e "$crate/$f" ] && ! cmp -s "$crate/$f" "$rule/adapter/$f" && echo "   branch's $f ignored (rule adapter used)"
done
mkdir -p "$here/build-tmp"; work=$(mktemp -d "$here/build-tmp/verus-gate.XXXX")
cp "$crate/spec.rs" "$crate/code.rs" "$crate/proofs.rs" "$work/" || fail "assemble"
cp "$rule/adapter/main.rs" "$rule/adapter/check.rs" "$work/"
out=$(cd "$work" && "$here/tools/verus.sh" --no-cheating main.rs 2>&1); code=$?
echo "$out" | grep -E '^error|verification results' | head -5 | sed 's/^/   /'
rm -rf "$work"
[ $code = 0 ] || fail "verus"
echo "GATE PASSED"
