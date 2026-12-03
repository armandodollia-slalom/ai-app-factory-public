#!/usr/bin/env bash
# Plants one bug at a time in a copy of eShop's Ordering.Domain and runs the differential test
# (100,000 cases, seed 1) against the unchanged Lean model. Each planted bug names the result
# it must get:
#   diff     exit 1 with at least one "DIFF case" line (a case shows the bug)
#   surface  exit 2 with "SURFACE CHECK FAILED" (the surface check names the new writer)
# Anything else is counted, and makes the script exit 1:
#   survived  exit 0 (the bug passed)
#   wrong     a different result than expected (for example the surface check instead of a case)
#   infra     the substitution did not apply, the build failed, or the run failed for another
#             reason (model process failure, exit 3, crash)
set -u
here=$(cd "$(dirname "$0")" && pwd)
model="$here/../build/model/.lake/build/bin/ordermodel"
work="$here/../build-tmp/mutants"
rm -rf "$work"; mkdir -p "$work"
O=AggregatesModel/OrderAggregate/Order.cs
I=AggregatesModel/OrderAggregate/OrderItem.cs
# name | expected | file | perl substitution
mutants=(
  "paid-from-cancelled|diff|$O|s/if \(OrderStatus == OrderStatus.StockConfirmed\)\n/if (OrderStatus == OrderStatus.StockConfirmed || OrderStatus == OrderStatus.Cancelled)\n/"
  "cancel-after-paid|diff|$O|s/if \(OrderStatus == OrderStatus.Paid \|\|\n\s*OrderStatus == OrderStatus.Shipped\)/if (OrderStatus == OrderStatus.Shipped)/"
  "cancel-after-shipped|diff|$O|s/if \(OrderStatus == OrderStatus.Paid \|\|\n\s*OrderStatus == OrderStatus.Shipped\)/if (OrderStatus == OrderStatus.Paid)/"
  "ship-from-stockconfirmed|diff|$O|s/if \(OrderStatus != OrderStatus.Paid\)/if (OrderStatus != OrderStatus.Paid && OrderStatus != OrderStatus.StockConfirmed)/"
  "total-minus-discount|diff|$O|s/o.Units \* o.UnitPrice\)/o.Units * o.UnitPrice - o.Discount)/"
  "negative-units-allowed|diff|$I|s/if \(units < 0\)/if (units < -100)/"
  "paid-overload|surface|$O|s/(public void SetPaidStatus\(\))/public void SetPaidStatus(bool force) { if (force) OrderStatus = OrderStatus.Paid; }\n\n    \$1/"
  "same-short-signature-overload|surface|$O|s/(public void SetPaymentMethodVerified)/public void SetCancelledStatusWhenStockIsRejected(IEnumerable<string> names) { OrderStatus = OrderStatus.Cancelled; }\n\n    \$1/"
  "lambda-status-writer|surface|$O|s/(public void SetPaymentMethodVerified)/public void Touch() { Action a = () => OrderStatus = OrderStatus.Paid; a(); }\n\n    \$1/"
  "order-refund-line|surface|$O|s/(public void SetPaymentMethodVerified)/public void AddRefundLine(int productId, decimal amount) { _orderItems.Add(new OrderItem(productId, \"refund\", -amount, 0, \"\", 1)); }\n\n    \$1/"
  "order-apply-loyalty|surface|$O|s/(public void SetPaymentMethodVerified)/public void ApplyLoyalty(decimal discount) { foreach (var i in _orderItems) i.SetNewDiscount(discount); }\n\n    \$1/"
  "async-status-writer|surface|$O|s/(public void SetPaymentMethodVerified)/public async Task ReopenAsync() { OrderStatus = OrderStatus.Submitted; await Task.CompletedTask; }\n\n    \$1/"
  "iterator-status-writer|surface|$O|s/(public void SetPaymentMethodVerified)/public IEnumerable<int> Reopen() { OrderStatus = OrderStatus.Submitted; yield break; }\n\n    \$1/"
  "nested-public-writer|surface|$O|s/(public void SetPaymentMethodVerified)/public static class Admin { public static void Reopen(Order o) { o.OrderStatus = OrderStatus.Submitted; } }\n\n    \$1/"
  "public-ctor-escaped-delegate|surface|$O|s/(OrderDate = DateTime.UtcNow;\n)/\$1        Reopen = () => OrderStatus = OrderStatus.Submitted;\n/;s/(public void SetPaymentMethodVerified)/public Action Reopen { get; private set; }\n\n    \$1/"
  "ctor-escaped-delegate|surface|$O|s/(_isDraft = false;\n)/\$1        Reopen = () => OrderStatus = OrderStatus.Submitted;\n/;s/(public void SetPaymentMethodVerified)/public Action Reopen { get; private set; }\n\n    \$1/"
  "new-status-writer|surface|$O|s/(public void SetPaymentMethodVerified)/public void Reopen() { OrderStatus = OrderStatus.Submitted; }\n\n    \$1/"
)
# Self-tests of this script, each must make it exit 1:
#   RUN_MUTANTS_SELFTEST=1  a change with no behaviour (a comment), which survives
#   RUN_MUTANTS_SELFTEST=2  a change that does not compile (infrastructure failure)
#   RUN_MUTANTS_SELFTEST=3  a status bug labelled "surface" (caught, but not the expected way)
#   RUN_MUTANTS_SELFTEST=4  a real status bug run against a model binary that does not exist
case "${RUN_MUTANTS_SELFTEST:-}" in
  1) mutants=("harmless-comment|diff|$O|s/(public void SetPaidStatus\(\))/\/\/ no behaviour change\n    \$1/") ;;
  2) mutants=("does-not-compile|diff|$O|s/(public void SetPaidStatus\(\))/this is not C#\n    \$1/") ;;
  4) model="$here/../build/no-such-model"
     mutants=("missing-model|diff|$O|s/if \(OrderStatus == OrderStatus.StockConfirmed\)\n/if (OrderStatus == OrderStatus.StockConfirmed || OrderStatus == OrderStatus.Cancelled)\n/") ;;
  3) mutants=("mislabelled|surface|$O|s/if \(OrderStatus == OrderStatus.StockConfirmed\)\n/if (OrderStatus == OrderStatus.StockConfirmed || OrderStatus == OrderStatus.Cancelled)\n/") ;;
esac
# MUTANTS_ONLY=<regex> runs only the planted bugs whose name matches (for quick checks).
if [ -n "${MUTANTS_ONLY:-}" ]; then
  sel=(); for m in "${mutants[@]}"; do [[ "${m%%|*}" =~ $MUTANTS_ONLY ]] && sel+=("$m"); done; mutants=("${sel[@]}")
fi
caught=0; survived=0; wrong=0; infra=0
for m in "${mutants[@]}"; do
  IFS='|' read -r name expect file sub <<<"$m"
  dir="$work/$name"; mkdir -p "$dir"
  cp -R "$here/Ordering.Domain" "$dir/Ordering.Domain"
  perl -0pi -e "$sub" "$dir/Ordering.Domain/$file"
  echo "== $name (expected: $expect)"
  if diff -q "$here/Ordering.Domain/$file" "$dir/Ordering.Domain/$file" >/dev/null; then
    echo "   INFRA: substitution did not apply"; infra=$((infra+1)); continue
  fi
  diff -u "$here/Ordering.Domain/$file" "$dir/Ordering.Domain/$file" | sed -n '3,$p' | grep -E '^[-+]' | sed 's/^/   patch: /'
  mkdir -p "$dir/DiffTest" && cp "$here/../rule/adapter/DiffTest/DiffTest.csproj" "$here/../rule/adapter/DiffTest/Program.cs" "$dir/DiffTest/"
  if ! dotnet build "$dir/DiffTest/DiffTest.csproj" -c Release -nologo -v q -o "$dir/bin" >"$dir/build.txt" 2>&1; then
    echo "   INFRA: build failed (see $dir/build.txt)"; infra=$((infra+1)); continue
  fi
  dotnet "$dir/bin/DiffTest.dll" --model "$model" --cases 100000 --seed 1 >"$dir/run.txt" 2>&1
  code=$?
  grep -E 'DIFF|input|C#|model:|SURFACE|^  Order' "$dir/run.txt" | head -5 | sed 's/^/   /'
  grep -E '^RESULT|^MODEL PROCESS' "$dir/run.txt" | sed 's/^/   /'
  if [ $code = 0 ]; then verdict=SURVIVED; survived=$((survived+1))
  elif [ $code = 1 ] && grep -q '^DIFF case' "$dir/run.txt"; then
    if [ "$expect" = diff ]; then verdict=CAUGHT; caught=$((caught+1)); else verdict="WRONG (a case, expected surface)"; wrong=$((wrong+1)); fi
  elif [ $code = 2 ] && grep -q '^SURFACE CHECK FAILED' "$dir/run.txt"; then
    if [ "$expect" = surface ]; then verdict=CAUGHT; caught=$((caught+1)); else verdict="WRONG (surface, expected a case)"; wrong=$((wrong+1)); fi
  else verdict="INFRA (exit $code)"; infra=$((infra+1)); fi
  echo "   exit $code: $verdict"
done
echo "planted bugs: ${#mutants[@]}, caught as expected: $caught, survived: $survived, wrong result: $wrong, infrastructure failures: $infra"
[ $survived = 0 ] && [ $wrong = 0 ] && [ $infra = 0 ]
