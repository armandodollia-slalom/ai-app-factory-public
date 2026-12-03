// eShop Order status and total rules in Dafny. Same rules and same model as
// ../lean/OrderModel/Spec.lean, but here the verified functions are compiled into the
// application (dafny translate cs|js|py|java|go) instead of being tested against it.
module OrderRules {

  // OrderStatus.cs, values 1..6.
  datatype Status = Submitted | AwaitingValidation | StockConfirmed | Paid | Shipped | Cancelled

  // Every public Order method that writes OrderStatus.
  datatype Op = SetAwaitingValidation | SetStockConfirmed | SetPaid | SetShipped
              | SetCancelled | SetCancelledStockRejected

  // One call: the status afterwards and whether it threw (the C# wrapper turns `true`
  // into OrderingDomainException). Order.cs lines 99-168.
  function Step(s: Status, op: Op): (Status, bool)
  {
    match op
    case SetAwaitingValidation => if s == Submitted then (AwaitingValidation, false) else (s, false)
    case SetStockConfirmed => if s == AwaitingValidation then (StockConfirmed, false) else (s, false)
    case SetPaid => if s == StockConfirmed then (Paid, false) else (s, false)
    case SetShipped => if s == Paid then (Shipped, false) else (s, true)
    case SetCancelled => if s == Paid || s == Shipped then (s, true) else (Cancelled, false)
    case SetCancelledStockRejected => if s == AwaitingValidation then (Cancelled, false) else (s, false)
  }

  function Trace(s: Status, ops: seq<Op>): seq<Status>
    decreases |ops|
  {
    if |ops| == 0 then [s] else [s] + Trace(Step(s, ops[0]).0, ops[1..])
  }

  // ---- RULE-1 (the statements the owner approves) ---------------------------------------

  // RULE-1a: once Cancelled, no later status is Paid or Shipped.
  lemma Rule1a(s: Status, ops: seq<Op>, i: nat, j: nat)
    requires i <= j < |Trace(s, ops)|
    requires Trace(s, ops)[i] == Cancelled
    ensures Trace(s, ops)[j] != Paid && Trace(s, ops)[j] != Shipped
  {
    TraceSuffix(s, ops, i, j);
    ClosedCancelled(ops[i..]);
  }

  // RULE-1b: once Paid or Shipped, no later status is Cancelled.
  lemma Rule1b(s: Status, ops: seq<Op>, i: nat, j: nat)
    requires i <= j < |Trace(s, ops)|
    requires Trace(s, ops)[i] == Paid || Trace(s, ops)[i] == Shipped
    ensures Trace(s, ops)[j] != Cancelled
  {
    TraceSuffix(s, ops, i, j);
    ClosedPaidShipped(Trace(s, ops)[i], ops[i..]);
  }

  // ---- helper lemmas (the proof) ---------------------------------------------------------

  lemma TraceLength(s: Status, ops: seq<Op>)
    ensures |Trace(s, ops)| == |ops| + 1
    decreases |ops|
  {
    if |ops| > 0 { TraceLength(Step(s, ops[0]).0, ops[1..]); }
  }

  lemma TraceSuffix(s: Status, ops: seq<Op>, i: nat, j: nat)
    requires i <= j < |Trace(s, ops)|
    ensures i <= |ops|
    ensures Trace(s, ops)[j] in Trace(Trace(s, ops)[i], ops[i..])
    decreases |ops|
  {
    TraceLength(s, ops);
    if i == 0 {
      assert ops[0..] == ops;
    } else {
      TraceSuffix(Step(s, ops[0]).0, ops[1..], i - 1, j - 1);
      assert ops[1..][i-1..] == ops[i..];
    }
  }

  lemma ClosedCancelled(ops: seq<Op>)
    ensures forall t :: t in Trace(Cancelled, ops) ==> t == Cancelled
    decreases |ops|
  {
    if |ops| > 0 { ClosedCancelled(ops[1..]); }
  }

  lemma ClosedPaidShipped(s: Status, ops: seq<Op>)
    requires s == Paid || s == Shipped
    ensures forall t :: t in Trace(s, ops) ==> t == Paid || t == Shipped
    decreases |ops|
  {
    if |ops| > 0 { ClosedPaidShipped(Step(s, ops[0]).0, ops[1..]); }
  }

  // ---- RULE-2: the total, money in cents (C# decimal is not a Dafny type) ---------------

  datatype Item = Item(productId: nat, unitPrice: int, discount: int, units: int)

  function Find(items: seq<Item>, pid: nat): (r: int)
    ensures -1 <= r < |items|
    ensures r >= 0 ==> items[r].productId == pid
  {
    if |items| == 0 then -1
    else if items[0].productId == pid then 0
    else var k := Find(items[1..], pid); if k < 0 then -1 else k + 1
  }

  // Order.AddOrderItem (Order.cs 71-91, OrderItem.cs 23-62). Returns the items and whether
  // it threw; on the existing-product path the new discount is kept even when AddUnits throws.
  function AddItem(items: seq<Item>, pid: nat, price: int, disc: int, units: int): (seq<Item>, bool)
  {
    var k := Find(items, pid);
    if k >= 0 then
      var it := items[k];
      if disc > it.discount then
        if disc < 0 then (items, true)
        else
          var items1 := items[k := it.(discount := disc)];
          if units < 0 then (items1, true)
          else (items1[k := items1[k].(units := items1[k].units + units)], false)
      else if units < 0 then (items, true)
      else (items[k := it.(units := it.units + units)], false)
    else if units <= 0 then (items, true)
    else if price * units < disc then (items, true)
    else (items + [Item(pid, price, disc, units)], false)
  }

  function Total(items: seq<Item>): int
  {
    if |items| == 0 then 0 else items[0].units * items[0].unitPrice + Total(items[1..])
  }

  predicate ItemsOk(items: seq<Item>)
  {
    forall x :: x in items ==> x.unitPrice >= 0 && x.units >= 0
  }

  lemma TotalNonNeg(items: seq<Item>)
    requires ItemsOk(items)
    ensures Total(items) >= 0
  {
    if |items| > 0 {
      assert items[0] in items;
      assert forall x :: x in items[1..] ==> x in items;
      TotalNonNeg(items[1..]);
    }
  }

  lemma AddItemOk(items: seq<Item>, pid: nat, price: int, disc: int, units: int)
    requires ItemsOk(items) && price >= 0
    ensures ItemsOk(AddItem(items, pid, price, disc, units).0)
  {
    var k := Find(items, pid);
    if k >= 0 { assert items[k] in items; }
  }

  // RULE-2 with the added assumption (unit prices >= 0): one call keeps the total >= 0.
  lemma Rule2NonNegPrices(items: seq<Item>, pid: nat, price: int, disc: int, units: int)
    requires ItemsOk(items) && price >= 0
    ensures ItemsOk(AddItem(items, pid, price, disc, units).0)
    ensures Total(AddItem(items, pid, price, disc, units).0) >= 0
  {
    AddItemOk(items, pid, price, disc, units);
    TotalNonNeg(AddItem(items, pid, price, disc, units).0);
  }

  datatype AddCall = AddCall(pid: nat, price: int, disc: int, units: int)

  function AddAll(items: seq<Item>, calls: seq<AddCall>): seq<Item>
    decreases |calls|
  {
    if |calls| == 0 then items
    else AddAll(AddItem(items, calls[0].pid, calls[0].price, calls[0].disc, calls[0].units).0, calls[1..])
  }

  // RULE-2 with the added assumption, over any sequence of calls from an empty order
  // (same statement as Rule2NonNegPrices in ../lean/OrderModel/Spec.lean).
  lemma Rule2AllCalls(calls: seq<AddCall>)
    requires forall c :: c in calls ==> c.price >= 0
    ensures Total(AddAll([], calls)) >= 0
  {
    AddAllOk([], calls);
    TotalNonNeg(AddAll([], calls));
  }

  lemma AddAllOk(items: seq<Item>, calls: seq<AddCall>)
    requires ItemsOk(items)
    requires forall c :: c in calls ==> c.price >= 0
    ensures ItemsOk(AddAll(items, calls))
    decreases |calls|
  {
    if |calls| > 0 {
      assert calls[0] in calls;
      AddItemOk(items, calls[0].pid, calls[0].price, calls[0].disc, calls[0].units);
      assert forall c :: c in calls[1..] ==> c in calls;
      AddAllOk(AddItem(items, calls[0].pid, calls[0].price, calls[0].disc, calls[0].units).0, calls[1..]);
    }
  }
}
