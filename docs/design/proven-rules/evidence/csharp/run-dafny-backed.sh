#!/usr/bin/env bash
# eShop's Ordering.Domain with Order's status methods replaced by calls into the Dafny-compiled
# OrderRules.Step (dafny-backed/Order.cs), run through the same differential test against the
# Lean model. Usage: run-dafny-backed.sh [cases]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
cases=${1:-10000}
work="$here/../build-tmp/dafny-backed"
rm -rf "$work"; mkdir -p "$work/DiffTest"
cp -R "$here/Ordering.Domain" "$work/Ordering.Domain"
cp "$here/dafny-backed/Order.cs" "$work/Ordering.Domain/AggregatesModel/OrderAggregate/Order.cs"
cp "$here/../rule/adapter/DiffTest/DiffTest.csproj" "$here/../rule/adapter/DiffTest/Program.cs" "$work/DiffTest/"
dotnet build "$work/DiffTest/DiffTest.csproj" -c Release -nologo -v q -o "$work/bin" \
  -p:WithDafny=true -p:DafnyCs="$here/../dafny/out-cs/OrderRules.cs" | grep -E 'error|Error' || true
dotnet "$work/bin/DiffTest.dll" --model "$here/../build/model/.lake/build/bin/ordermodel" --cases "$cases" --seed 1 --cases-file "$here/../rule/adapter/boundary-cases.txt"
