// Dafny program OrderRules.dfy compiled into C#
// To recompile, you will need the libraries
//     System.Runtime.Numerics.dll System.Collections.Immutable.dll
// but the 'dotnet' tool in .NET should pick those up automatically.
// Optionally, you may want to include compiler switches like
//     /debug /nowarn:162,164,168,183,219,436,1717,1718

using System;
using System.Numerics;
using System.Collections;
[assembly: DafnyAssembly.DafnySourceAttribute(@"// dafny 4.11.0.0
// Command-line arguments: translate cs OrderRules.dfy --output out-cs/OrderRules
// OrderRules.dfy


module OrderRules {
  function Step(s: Status, op: Op): (Status, bool)
    decreases s, op
  {
    match op
    case SetAwaitingValidation() =>
      if s == Submitted then
        (AwaitingValidation, false)
      else
        (s, false)
    case SetStockConfirmed() =>
      if s == AwaitingValidation then
        (StockConfirmed, false)
      else
        (s, false)
    case SetPaid() =>
      if s == StockConfirmed then
        (Paid, false)
      else
        (s, false)
    case SetShipped() =>
      if s == Paid then
        (Shipped, false)
      else
        (s, true)
    case SetCancelled() =>
      if s == Paid || s == Shipped then
        (s, true)
      else
        (Cancelled, false)
    case SetCancelledStockRejected() =>
      if s == AwaitingValidation then
        (Cancelled, false)
      else
        (s, false)
  }

  function Trace(s: Status, ops: seq<Op>): seq<Status>
    decreases |ops|
  {
    if |ops| == 0 then
      [s]
    else
      [s] + Trace(Step(s, ops[0]).0, ops[1..])
  }

  lemma /*{:_inductionTrigger Trace(s, ops)}*/ /*{:_induction s, ops}*/ Rule1a(s: Status, ops: seq<Op>, i: nat, j: nat)
    requires i <= j < |Trace(s, ops)|
    requires Trace(s, ops)[i] == Cancelled
    ensures Trace(s, ops)[j] != Paid && Trace(s, ops)[j] != Shipped
    decreases s, ops, i, j
  {
    TraceSuffix(s, ops, i, j);
    ClosedCancelled(ops[i..]);
  }

  lemma /*{:_inductionTrigger Trace(s, ops)}*/ /*{:_induction s, ops}*/ Rule1b(s: Status, ops: seq<Op>, i: nat, j: nat)
    requires i <= j < |Trace(s, ops)|
    requires Trace(s, ops)[i] == Paid || Trace(s, ops)[i] == Shipped
    ensures Trace(s, ops)[j] != Cancelled
    decreases s, ops, i, j
  {
    TraceSuffix(s, ops, i, j);
    ClosedPaidShipped(Trace(s, ops)[i], ops[i..]);
  }

  lemma /*{:_inductionTrigger Trace(s, ops)}*/ /*{:_induction s, ops}*/ TraceLength(s: Status, ops: seq<Op>)
    ensures |Trace(s, ops)| == |ops| + 1
    decreases |ops|
  {
    if |ops| > 0 {
      TraceLength(Step(s, ops[0]).0, ops[1..]);
    }
  }

  lemma /*{:_inductionTrigger Trace(s, ops)[i]}*/ /*{:_inductionTrigger Trace(s, ops)[j]}*/ /*{:_inductionTrigger |Trace(s, ops)|}*/ /*{:_induction s, ops}*/ TraceSuffix(s: Status, ops: seq<Op>, i: nat, j: nat)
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
      assert ops[1..][i - 1..] == ops[i..];
    }
  }

  lemma /*{:_inductionTrigger Trace(Status.Cancelled, ops)}*/ /*{:_induction ops}*/ ClosedCancelled(ops: seq<Op>)
    ensures forall t: Status {:trigger t in Trace(Cancelled, ops)} :: t in Trace(Cancelled, ops) ==> t == Cancelled
    decreases |ops|
  {
    if |ops| > 0 {
      ClosedCancelled(ops[1..]);
    }
  }

  lemma /*{:_inductionTrigger Trace(s, ops)}*/ /*{:_induction s, ops}*/ ClosedPaidShipped(s: Status, ops: seq<Op>)
    requires s == Paid || s == Shipped
    ensures forall t: Status {:trigger t in Trace(s, ops)} :: t in Trace(s, ops) ==> t == Paid || t == Shipped
    decreases |ops|
  {
    if |ops| > 0 {
      ClosedPaidShipped(Step(s, ops[0]).0, ops[1..]);
    }
  }

  function Find(items: seq<Item>, pid: nat): (r: int)
    ensures -1 <= r < |items|
    ensures r >= 0 ==> items[r].productId == pid
    decreases items, pid
  {
    if |items| == 0 then
      -1
    else if items[0].productId == pid then
      0
    else
      var k: int := Find(items[1..], pid); if k < 0 then -1 else k + 1
  }

  function AddItem(items: seq<Item>, pid: nat, price: int, disc: int, units: int): (seq<Item>, bool)
    decreases items, pid, price, disc, units
  {
    var k: int := Find(items, pid);
    if k >= 0 then
      var it: Item := items[k];
      if disc > it.discount then
        if disc < 0 then
          (items, true)
        else
          var items1: seq<Item> := items[k := it.(discount := disc)]; if units < 0 then (items1, true) else (items1[k := items1[k].(units := items1[k].units + units)], false)
      else if units < 0 then
        (items, true)
      else
        (items[k := it.(units := it.units + units)], false)
    else if units <= 0 then
      (items, true)
    else if price * units < disc then
      (items, true)
    else
      (items + [Item(pid, price, disc, units)], false)
  }

  function Total(items: seq<Item>): int
    decreases items
  {
    if |items| == 0 then
      0
    else
      items[0].units * items[0].unitPrice + Total(items[1..])
  }

  predicate ItemsOk(items: seq<Item>)
    decreases items
  {
    forall x: Item {:trigger x.units} {:trigger x.unitPrice} {:trigger x in items} :: 
      (x in items ==>
        x.unitPrice >= 0) &&
      (x in items ==>
        x.units >= 0)
  }

  lemma /*{:_inductionTrigger Total(items)}*/ /*{:_inductionTrigger ItemsOk(items)}*/ /*{:_induction items}*/ TotalNonNeg(items: seq<Item>)
    requires ItemsOk(items)
    ensures Total(items) >= 0
    decreases items
  {
    if |items| > 0 {
      assert items[0] in items;
      assert forall x: Item {:trigger x in items} {:trigger x in items[1..]} :: x in items[1..] ==> x in items;
      TotalNonNeg(items[1..]);
    }
  }

  lemma AddItemOk(items: seq<Item>, pid: nat, price: int, disc: int, units: int)
    requires ItemsOk(items) && price >= 0
    ensures ItemsOk(AddItem(items, pid, price, disc, units).0)
    decreases items, pid, price, disc, units
  {
    ghost var k := Find(items, pid);
    if k >= 0 {
      assert items[k] in items;
    }
  }

  lemma Rule2NonNegPrices(items: seq<Item>, pid: nat, price: int, disc: int, units: int)
    requires ItemsOk(items) && price >= 0
    ensures ItemsOk(AddItem(items, pid, price, disc, units).0)
    ensures Total(AddItem(items, pid, price, disc, units).0) >= 0
    decreases items, pid, price, disc, units
  {
    AddItemOk(items, pid, price, disc, units);
    TotalNonNeg(AddItem(items, pid, price, disc, units).0);
  }

  function AddAll(items: seq<Item>, calls: seq<AddCall>): seq<Item>
    decreases |calls|
  {
    if |calls| == 0 then
      items
    else
      AddAll(AddItem(items, calls[0].pid, calls[0].price, calls[0].disc, calls[0].units).0, calls[1..])
  }

  lemma /*{:_inductionTrigger AddAll([], calls)}*/ /*{:_induction calls}*/ Rule2AllCalls(calls: seq<AddCall>)
    requires forall c: AddCall {:trigger c.price} {:trigger c in calls} :: c in calls ==> c.price >= 0
    ensures Total(AddAll([], calls)) >= 0
    decreases calls
  {
    AddAllOk([], calls);
    TotalNonNeg(AddAll([], calls));
  }

  lemma /*{:_inductionTrigger AddAll(items, calls)}*/ /*{:_induction items, calls}*/ AddAllOk(items: seq<Item>, calls: seq<AddCall>)
    requires ItemsOk(items)
    requires forall c: AddCall {:trigger c.price} {:trigger c in calls} :: c in calls ==> c.price >= 0
    ensures ItemsOk(AddAll(items, calls))
    decreases |calls|
  {
    if |calls| > 0 {
      assert calls[0] in calls;
      AddItemOk(items, calls[0].pid, calls[0].price, calls[0].disc, calls[0].units);
      assert forall c: AddCall {:trigger c in calls} {:trigger c in calls[1..]} :: c in calls[1..] ==> c in calls;
      AddAllOk(AddItem(items, calls[0].pid, calls[0].price, calls[0].disc, calls[0].units).0, calls[1..]);
    }
  }

  datatype Status = Submitted | AwaitingValidation | StockConfirmed | Paid | Shipped | Cancelled

  datatype Op = SetAwaitingValidation | SetStockConfirmed | SetPaid | SetShipped | SetCancelled | SetCancelledStockRejected

  datatype Item = Item(productId: nat, unitPrice: int, discount: int, units: int)

  datatype AddCall = AddCall(pid: nat, price: int, disc: int, units: int)
}
")]

namespace Dafny {
  internal class ArrayHelpers {
    public static T[] InitNewArray1<T>(T z, BigInteger size0) {
      int s0 = (int)size0;
      T[] a = new T[s0];
      for (int i0 = 0; i0 < s0; i0++) {
        a[i0] = z;
      }
      return a;
    }
  }
} // end of namespace Dafny
internal static class FuncExtensions {
  public static Func<UResult> DowncastClone<TResult, UResult>(this Func<TResult> F, Func<TResult, UResult> ResConv) {
    return () => ResConv(F());
  }
  public static Func<U, UResult> DowncastClone<T, TResult, U, UResult>(this Func<T, TResult> F, Func<U, T> ArgConv, Func<TResult, UResult> ResConv) {
    return arg => ResConv(F(ArgConv(arg)));
  }
  public static Func<U1, U2, UResult> DowncastClone<T1, T2, TResult, U1, U2, UResult>(this Func<T1, T2, TResult> F, Func<U1, T1> ArgConv1, Func<U2, T2> ArgConv2, Func<TResult, UResult> ResConv) {
    return (arg1, arg2) => ResConv(F(ArgConv1(arg1), ArgConv2(arg2)));
  }
  public static Func<U1, U2, U3, U4, U5, UResult> DowncastClone<T1, T2, T3, T4, T5, TResult, U1, U2, U3, U4, U5, UResult>(this Func<T1, T2, T3, T4, T5, TResult> F, Func<U1, T1> ArgConv1, Func<U2, T2> ArgConv2, Func<U3, T3> ArgConv3, Func<U4, T4> ArgConv4, Func<U5, T5> ArgConv5, Func<TResult, UResult> ResConv) {
    return (arg1, arg2, arg3, arg4, arg5) => ResConv(F(ArgConv1(arg1), ArgConv2(arg2), ArgConv3(arg3), ArgConv4(arg4), ArgConv5(arg5)));
  }
}
// end of class FuncExtensions
namespace OrderRules {

  public partial class __default {
    public static _System._ITuple2<OrderRules._IStatus, bool> Step(OrderRules._IStatus s, OrderRules._IOp op)
    {
      OrderRules._IOp _source0 = op;
      {
        if (_source0.is_SetAwaitingValidation) {
          if (object.Equals(s, OrderRules.Status.create_Submitted())) {
            return _System.Tuple2<OrderRules._IStatus, bool>.create(OrderRules.Status.create_AwaitingValidation(), false);
          } else {
            return _System.Tuple2<OrderRules._IStatus, bool>.create(s, false);
          }
        }
      }
      {
        if (_source0.is_SetStockConfirmed) {
          if (object.Equals(s, OrderRules.Status.create_AwaitingValidation())) {
            return _System.Tuple2<OrderRules._IStatus, bool>.create(OrderRules.Status.create_StockConfirmed(), false);
          } else {
            return _System.Tuple2<OrderRules._IStatus, bool>.create(s, false);
          }
        }
      }
      {
        if (_source0.is_SetPaid) {
          if (object.Equals(s, OrderRules.Status.create_StockConfirmed())) {
            return _System.Tuple2<OrderRules._IStatus, bool>.create(OrderRules.Status.create_Paid(), false);
          } else {
            return _System.Tuple2<OrderRules._IStatus, bool>.create(s, false);
          }
        }
      }
      {
        if (_source0.is_SetShipped) {
          if (object.Equals(s, OrderRules.Status.create_Paid())) {
            return _System.Tuple2<OrderRules._IStatus, bool>.create(OrderRules.Status.create_Shipped(), false);
          } else {
            return _System.Tuple2<OrderRules._IStatus, bool>.create(s, true);
          }
        }
      }
      {
        if (_source0.is_SetCancelled) {
          if ((object.Equals(s, OrderRules.Status.create_Paid())) || (object.Equals(s, OrderRules.Status.create_Shipped()))) {
            return _System.Tuple2<OrderRules._IStatus, bool>.create(s, true);
          } else {
            return _System.Tuple2<OrderRules._IStatus, bool>.create(OrderRules.Status.create_Cancelled(), false);
          }
        }
      }
      {
        if (object.Equals(s, OrderRules.Status.create_AwaitingValidation())) {
          return _System.Tuple2<OrderRules._IStatus, bool>.create(OrderRules.Status.create_Cancelled(), false);
        } else {
          return _System.Tuple2<OrderRules._IStatus, bool>.create(s, false);
        }
      }
    }
    public static Dafny.ISequence<OrderRules._IStatus> Trace(OrderRules._IStatus s, Dafny.ISequence<OrderRules._IOp> ops)
    {
      Dafny.ISequence<OrderRules._IStatus> _0___accumulator = Dafny.Sequence<OrderRules._IStatus>.FromElements();
    TAIL_CALL_START: ;
      if ((new BigInteger((ops).Count)).Sign == 0) {
        return Dafny.Sequence<OrderRules._IStatus>.Concat(_0___accumulator, Dafny.Sequence<OrderRules._IStatus>.FromElements(s));
      } else {
        _0___accumulator = Dafny.Sequence<OrderRules._IStatus>.Concat(_0___accumulator, Dafny.Sequence<OrderRules._IStatus>.FromElements(s));
        OrderRules._IStatus _in0 = (OrderRules.__default.Step(s, (ops).Select(BigInteger.Zero))).dtor__0;
        Dafny.ISequence<OrderRules._IOp> _in1 = (ops).Drop(BigInteger.One);
        s = _in0;
        ops = _in1;
        goto TAIL_CALL_START;
      }
    }
    public static BigInteger Find(Dafny.ISequence<OrderRules._IItem> items, BigInteger pid)
    {
      if ((new BigInteger((items).Count)).Sign == 0) {
        return new BigInteger(-1);
      } else if ((((items).Select(BigInteger.Zero)).dtor_productId) == (pid)) {
        return BigInteger.Zero;
      } else {
        BigInteger _0_k = OrderRules.__default.Find((items).Drop(BigInteger.One), pid);
        if ((_0_k).Sign == -1) {
          return new BigInteger(-1);
        } else {
          return (_0_k) + (BigInteger.One);
        }
      }
    }
    public static _System._ITuple2<Dafny.ISequence<OrderRules._IItem>, bool> AddItem(Dafny.ISequence<OrderRules._IItem> items, BigInteger pid, BigInteger price, BigInteger disc, BigInteger units)
    {
      var _pat_let_tv0 = disc;
      var _pat_let_tv1 = units;
      var _pat_let_tv2 = units;
      BigInteger _0_k = OrderRules.__default.Find(items, pid);
      if ((_0_k).Sign != -1) {
        OrderRules._IItem _1_it = (items).Select(_0_k);
        if ((disc) > ((_1_it).dtor_discount)) {
          if ((disc).Sign == -1) {
            return _System.Tuple2<Dafny.ISequence<OrderRules._IItem>, bool>.create(items, true);
          } else {
            Dafny.ISequence<OrderRules._IItem> _2_items1 = Dafny.Sequence<OrderRules._IItem>.Update(items, _0_k, Dafny.Helpers.Let<OrderRules._IItem, OrderRules._IItem>(_1_it, _pat_let0_0 => Dafny.Helpers.Let<OrderRules._IItem, OrderRules._IItem>(_pat_let0_0, _3_dt__update__tmp_h0 => Dafny.Helpers.Let<BigInteger, OrderRules._IItem>(_pat_let_tv0, _pat_let1_0 => Dafny.Helpers.Let<BigInteger, OrderRules._IItem>(_pat_let1_0, _4_dt__update_hdiscount_h0 => OrderRules.Item.create((_3_dt__update__tmp_h0).dtor_productId, (_3_dt__update__tmp_h0).dtor_unitPrice, _4_dt__update_hdiscount_h0, (_3_dt__update__tmp_h0).dtor_units))))));
            if ((units).Sign == -1) {
              return _System.Tuple2<Dafny.ISequence<OrderRules._IItem>, bool>.create(_2_items1, true);
            } else {
              return _System.Tuple2<Dafny.ISequence<OrderRules._IItem>, bool>.create(Dafny.Sequence<OrderRules._IItem>.Update(_2_items1, _0_k, Dafny.Helpers.Let<OrderRules._IItem, OrderRules._IItem>((_2_items1).Select(_0_k), _pat_let2_0 => Dafny.Helpers.Let<OrderRules._IItem, OrderRules._IItem>(_pat_let2_0, _5_dt__update__tmp_h1 => Dafny.Helpers.Let<BigInteger, OrderRules._IItem>((((_2_items1).Select(_0_k)).dtor_units) + (_pat_let_tv1), _pat_let3_0 => Dafny.Helpers.Let<BigInteger, OrderRules._IItem>(_pat_let3_0, _6_dt__update_hunits_h0 => OrderRules.Item.create((_5_dt__update__tmp_h1).dtor_productId, (_5_dt__update__tmp_h1).dtor_unitPrice, (_5_dt__update__tmp_h1).dtor_discount, _6_dt__update_hunits_h0)))))), false);
            }
          }
        } else if ((units).Sign == -1) {
          return _System.Tuple2<Dafny.ISequence<OrderRules._IItem>, bool>.create(items, true);
        } else {
          return _System.Tuple2<Dafny.ISequence<OrderRules._IItem>, bool>.create(Dafny.Sequence<OrderRules._IItem>.Update(items, _0_k, Dafny.Helpers.Let<OrderRules._IItem, OrderRules._IItem>(_1_it, _pat_let4_0 => Dafny.Helpers.Let<OrderRules._IItem, OrderRules._IItem>(_pat_let4_0, _7_dt__update__tmp_h2 => Dafny.Helpers.Let<BigInteger, OrderRules._IItem>(((_1_it).dtor_units) + (_pat_let_tv2), _pat_let5_0 => Dafny.Helpers.Let<BigInteger, OrderRules._IItem>(_pat_let5_0, _8_dt__update_hunits_h1 => OrderRules.Item.create((_7_dt__update__tmp_h2).dtor_productId, (_7_dt__update__tmp_h2).dtor_unitPrice, (_7_dt__update__tmp_h2).dtor_discount, _8_dt__update_hunits_h1)))))), false);
        }
      } else if ((units).Sign != 1) {
        return _System.Tuple2<Dafny.ISequence<OrderRules._IItem>, bool>.create(items, true);
      } else if (((price) * (units)) < (disc)) {
        return _System.Tuple2<Dafny.ISequence<OrderRules._IItem>, bool>.create(items, true);
      } else {
        return _System.Tuple2<Dafny.ISequence<OrderRules._IItem>, bool>.create(Dafny.Sequence<OrderRules._IItem>.Concat(items, Dafny.Sequence<OrderRules._IItem>.FromElements(OrderRules.Item.create(pid, price, disc, units))), false);
      }
    }
    public static BigInteger Total(Dafny.ISequence<OrderRules._IItem> items) {
      BigInteger _0___accumulator = BigInteger.Zero;
    TAIL_CALL_START: ;
      if ((new BigInteger((items).Count)).Sign == 0) {
        return (BigInteger.Zero) + (_0___accumulator);
      } else {
        _0___accumulator = (_0___accumulator) + ((((items).Select(BigInteger.Zero)).dtor_units) * (((items).Select(BigInteger.Zero)).dtor_unitPrice));
        Dafny.ISequence<OrderRules._IItem> _in0 = (items).Drop(BigInteger.One);
        items = _in0;
        goto TAIL_CALL_START;
      }
    }
    public static bool ItemsOk(Dafny.ISequence<OrderRules._IItem> items) {
      return Dafny.Helpers.Id<Func<Dafny.ISequence<OrderRules._IItem>, bool>>((_0_items) => Dafny.Helpers.Quantifier<OrderRules._IItem>((_0_items).UniqueElements, true, (((_forall_var_0) => {
        OrderRules._IItem _1_x = (OrderRules._IItem)_forall_var_0;
        return !((_0_items).Contains(_1_x)) || ((((_1_x).dtor_unitPrice).Sign != -1) && (((_1_x).dtor_units).Sign != -1));
      }))))(items);
    }
    public static Dafny.ISequence<OrderRules._IItem> AddAll(Dafny.ISequence<OrderRules._IItem> items, Dafny.ISequence<OrderRules._IAddCall> calls)
    {
    TAIL_CALL_START: ;
      if ((new BigInteger((calls).Count)).Sign == 0) {
        return items;
      } else {
        Dafny.ISequence<OrderRules._IItem> _in0 = (OrderRules.__default.AddItem(items, ((calls).Select(BigInteger.Zero)).dtor_pid, ((calls).Select(BigInteger.Zero)).dtor_price, ((calls).Select(BigInteger.Zero)).dtor_disc, ((calls).Select(BigInteger.Zero)).dtor_units)).dtor__0;
        Dafny.ISequence<OrderRules._IAddCall> _in1 = (calls).Drop(BigInteger.One);
        items = _in0;
        calls = _in1;
        goto TAIL_CALL_START;
      }
    }
  }

  public interface _IStatus {
    bool is_Submitted { get; }
    bool is_AwaitingValidation { get; }
    bool is_StockConfirmed { get; }
    bool is_Paid { get; }
    bool is_Shipped { get; }
    bool is_Cancelled { get; }
    _IStatus DowncastClone();
  }
  public abstract class Status : _IStatus {
    public Status() {
    }
    private static readonly OrderRules._IStatus theDefault = create_Submitted();
    public static OrderRules._IStatus Default() {
      return theDefault;
    }
    private static readonly Dafny.TypeDescriptor<OrderRules._IStatus> _TYPE = new Dafny.TypeDescriptor<OrderRules._IStatus>(OrderRules.Status.Default());
    public static Dafny.TypeDescriptor<OrderRules._IStatus> _TypeDescriptor() {
      return _TYPE;
    }
    public static _IStatus create_Submitted() {
      return new Status_Submitted();
    }
    public static _IStatus create_AwaitingValidation() {
      return new Status_AwaitingValidation();
    }
    public static _IStatus create_StockConfirmed() {
      return new Status_StockConfirmed();
    }
    public static _IStatus create_Paid() {
      return new Status_Paid();
    }
    public static _IStatus create_Shipped() {
      return new Status_Shipped();
    }
    public static _IStatus create_Cancelled() {
      return new Status_Cancelled();
    }
    public bool is_Submitted { get { return this is Status_Submitted; } }
    public bool is_AwaitingValidation { get { return this is Status_AwaitingValidation; } }
    public bool is_StockConfirmed { get { return this is Status_StockConfirmed; } }
    public bool is_Paid { get { return this is Status_Paid; } }
    public bool is_Shipped { get { return this is Status_Shipped; } }
    public bool is_Cancelled { get { return this is Status_Cancelled; } }
    public static System.Collections.Generic.IEnumerable<_IStatus> AllSingletonConstructors {
      get {
        yield return Status.create_Submitted();
        yield return Status.create_AwaitingValidation();
        yield return Status.create_StockConfirmed();
        yield return Status.create_Paid();
        yield return Status.create_Shipped();
        yield return Status.create_Cancelled();
      }
    }
    public abstract _IStatus DowncastClone();
  }
  public class Status_Submitted : Status {
    public Status_Submitted() : base() {
    }
    public override _IStatus DowncastClone() {
      if (this is _IStatus dt) { return dt; }
      return new Status_Submitted();
    }
    public override bool Equals(object other) {
      var oth = other as OrderRules.Status_Submitted;
      return oth != null;
    }
    public override int GetHashCode() {
      ulong hash = 5381;
      hash = ((hash << 5) + hash) + 0;
      return (int) hash;
    }
    public override string ToString() {
      string s = "OrderRules.Status.Submitted";
      return s;
    }
  }
  public class Status_AwaitingValidation : Status {
    public Status_AwaitingValidation() : base() {
    }
    public override _IStatus DowncastClone() {
      if (this is _IStatus dt) { return dt; }
      return new Status_AwaitingValidation();
    }
    public override bool Equals(object other) {
      var oth = other as OrderRules.Status_AwaitingValidation;
      return oth != null;
    }
    public override int GetHashCode() {
      ulong hash = 5381;
      hash = ((hash << 5) + hash) + 1;
      return (int) hash;
    }
    public override string ToString() {
      string s = "OrderRules.Status.AwaitingValidation";
      return s;
    }
  }
  public class Status_StockConfirmed : Status {
    public Status_StockConfirmed() : base() {
    }
    public override _IStatus DowncastClone() {
      if (this is _IStatus dt) { return dt; }
      return new Status_StockConfirmed();
    }
    public override bool Equals(object other) {
      var oth = other as OrderRules.Status_StockConfirmed;
      return oth != null;
    }
    public override int GetHashCode() {
      ulong hash = 5381;
      hash = ((hash << 5) + hash) + 2;
      return (int) hash;
    }
    public override string ToString() {
      string s = "OrderRules.Status.StockConfirmed";
      return s;
    }
  }
  public class Status_Paid : Status {
    public Status_Paid() : base() {
    }
    public override _IStatus DowncastClone() {
      if (this is _IStatus dt) { return dt; }
      return new Status_Paid();
    }
    public override bool Equals(object other) {
      var oth = other as OrderRules.Status_Paid;
      return oth != null;
    }
    public override int GetHashCode() {
      ulong hash = 5381;
      hash = ((hash << 5) + hash) + 3;
      return (int) hash;
    }
    public override string ToString() {
      string s = "OrderRules.Status.Paid";
      return s;
    }
  }
  public class Status_Shipped : Status {
    public Status_Shipped() : base() {
    }
    public override _IStatus DowncastClone() {
      if (this is _IStatus dt) { return dt; }
      return new Status_Shipped();
    }
    public override bool Equals(object other) {
      var oth = other as OrderRules.Status_Shipped;
      return oth != null;
    }
    public override int GetHashCode() {
      ulong hash = 5381;
      hash = ((hash << 5) + hash) + 4;
      return (int) hash;
    }
    public override string ToString() {
      string s = "OrderRules.Status.Shipped";
      return s;
    }
  }
  public class Status_Cancelled : Status {
    public Status_Cancelled() : base() {
    }
    public override _IStatus DowncastClone() {
      if (this is _IStatus dt) { return dt; }
      return new Status_Cancelled();
    }
    public override bool Equals(object other) {
      var oth = other as OrderRules.Status_Cancelled;
      return oth != null;
    }
    public override int GetHashCode() {
      ulong hash = 5381;
      hash = ((hash << 5) + hash) + 5;
      return (int) hash;
    }
    public override string ToString() {
      string s = "OrderRules.Status.Cancelled";
      return s;
    }
  }

  public interface _IOp {
    bool is_SetAwaitingValidation { get; }
    bool is_SetStockConfirmed { get; }
    bool is_SetPaid { get; }
    bool is_SetShipped { get; }
    bool is_SetCancelled { get; }
    bool is_SetCancelledStockRejected { get; }
    _IOp DowncastClone();
  }
  public abstract class Op : _IOp {
    public Op() {
    }
    private static readonly OrderRules._IOp theDefault = create_SetAwaitingValidation();
    public static OrderRules._IOp Default() {
      return theDefault;
    }
    private static readonly Dafny.TypeDescriptor<OrderRules._IOp> _TYPE = new Dafny.TypeDescriptor<OrderRules._IOp>(OrderRules.Op.Default());
    public static Dafny.TypeDescriptor<OrderRules._IOp> _TypeDescriptor() {
      return _TYPE;
    }
    public static _IOp create_SetAwaitingValidation() {
      return new Op_SetAwaitingValidation();
    }
    public static _IOp create_SetStockConfirmed() {
      return new Op_SetStockConfirmed();
    }
    public static _IOp create_SetPaid() {
      return new Op_SetPaid();
    }
    public static _IOp create_SetShipped() {
      return new Op_SetShipped();
    }
    public static _IOp create_SetCancelled() {
      return new Op_SetCancelled();
    }
    public static _IOp create_SetCancelledStockRejected() {
      return new Op_SetCancelledStockRejected();
    }
    public bool is_SetAwaitingValidation { get { return this is Op_SetAwaitingValidation; } }
    public bool is_SetStockConfirmed { get { return this is Op_SetStockConfirmed; } }
    public bool is_SetPaid { get { return this is Op_SetPaid; } }
    public bool is_SetShipped { get { return this is Op_SetShipped; } }
    public bool is_SetCancelled { get { return this is Op_SetCancelled; } }
    public bool is_SetCancelledStockRejected { get { return this is Op_SetCancelledStockRejected; } }
    public static System.Collections.Generic.IEnumerable<_IOp> AllSingletonConstructors {
      get {
        yield return Op.create_SetAwaitingValidation();
        yield return Op.create_SetStockConfirmed();
        yield return Op.create_SetPaid();
        yield return Op.create_SetShipped();
        yield return Op.create_SetCancelled();
        yield return Op.create_SetCancelledStockRejected();
      }
    }
    public abstract _IOp DowncastClone();
  }
  public class Op_SetAwaitingValidation : Op {
    public Op_SetAwaitingValidation() : base() {
    }
    public override _IOp DowncastClone() {
      if (this is _IOp dt) { return dt; }
      return new Op_SetAwaitingValidation();
    }
    public override bool Equals(object other) {
      var oth = other as OrderRules.Op_SetAwaitingValidation;
      return oth != null;
    }
    public override int GetHashCode() {
      ulong hash = 5381;
      hash = ((hash << 5) + hash) + 0;
      return (int) hash;
    }
    public override string ToString() {
      string s = "OrderRules.Op.SetAwaitingValidation";
      return s;
    }
  }
  public class Op_SetStockConfirmed : Op {
    public Op_SetStockConfirmed() : base() {
    }
    public override _IOp DowncastClone() {
      if (this is _IOp dt) { return dt; }
      return new Op_SetStockConfirmed();
    }
    public override bool Equals(object other) {
      var oth = other as OrderRules.Op_SetStockConfirmed;
      return oth != null;
    }
    public override int GetHashCode() {
      ulong hash = 5381;
      hash = ((hash << 5) + hash) + 1;
      return (int) hash;
    }
    public override string ToString() {
      string s = "OrderRules.Op.SetStockConfirmed";
      return s;
    }
  }
  public class Op_SetPaid : Op {
    public Op_SetPaid() : base() {
    }
    public override _IOp DowncastClone() {
      if (this is _IOp dt) { return dt; }
      return new Op_SetPaid();
    }
    public override bool Equals(object other) {
      var oth = other as OrderRules.Op_SetPaid;
      return oth != null;
    }
    public override int GetHashCode() {
      ulong hash = 5381;
      hash = ((hash << 5) + hash) + 2;
      return (int) hash;
    }
    public override string ToString() {
      string s = "OrderRules.Op.SetPaid";
      return s;
    }
  }
  public class Op_SetShipped : Op {
    public Op_SetShipped() : base() {
    }
    public override _IOp DowncastClone() {
      if (this is _IOp dt) { return dt; }
      return new Op_SetShipped();
    }
    public override bool Equals(object other) {
      var oth = other as OrderRules.Op_SetShipped;
      return oth != null;
    }
    public override int GetHashCode() {
      ulong hash = 5381;
      hash = ((hash << 5) + hash) + 3;
      return (int) hash;
    }
    public override string ToString() {
      string s = "OrderRules.Op.SetShipped";
      return s;
    }
  }
  public class Op_SetCancelled : Op {
    public Op_SetCancelled() : base() {
    }
    public override _IOp DowncastClone() {
      if (this is _IOp dt) { return dt; }
      return new Op_SetCancelled();
    }
    public override bool Equals(object other) {
      var oth = other as OrderRules.Op_SetCancelled;
      return oth != null;
    }
    public override int GetHashCode() {
      ulong hash = 5381;
      hash = ((hash << 5) + hash) + 4;
      return (int) hash;
    }
    public override string ToString() {
      string s = "OrderRules.Op.SetCancelled";
      return s;
    }
  }
  public class Op_SetCancelledStockRejected : Op {
    public Op_SetCancelledStockRejected() : base() {
    }
    public override _IOp DowncastClone() {
      if (this is _IOp dt) { return dt; }
      return new Op_SetCancelledStockRejected();
    }
    public override bool Equals(object other) {
      var oth = other as OrderRules.Op_SetCancelledStockRejected;
      return oth != null;
    }
    public override int GetHashCode() {
      ulong hash = 5381;
      hash = ((hash << 5) + hash) + 5;
      return (int) hash;
    }
    public override string ToString() {
      string s = "OrderRules.Op.SetCancelledStockRejected";
      return s;
    }
  }

  public interface _IItem {
    bool is_Item { get; }
    BigInteger dtor_productId { get; }
    BigInteger dtor_unitPrice { get; }
    BigInteger dtor_discount { get; }
    BigInteger dtor_units { get; }
    _IItem DowncastClone();
  }
  public class Item : _IItem {
    public readonly BigInteger _productId;
    public readonly BigInteger _unitPrice;
    public readonly BigInteger _discount;
    public readonly BigInteger _units;
    public Item(BigInteger productId, BigInteger unitPrice, BigInteger discount, BigInteger units) {
      this._productId = productId;
      this._unitPrice = unitPrice;
      this._discount = discount;
      this._units = units;
    }
    public _IItem DowncastClone() {
      if (this is _IItem dt) { return dt; }
      return new Item(_productId, _unitPrice, _discount, _units);
    }
    public override bool Equals(object other) {
      var oth = other as OrderRules.Item;
      return oth != null && this._productId == oth._productId && this._unitPrice == oth._unitPrice && this._discount == oth._discount && this._units == oth._units;
    }
    public override int GetHashCode() {
      ulong hash = 5381;
      hash = ((hash << 5) + hash) + 0;
      hash = ((hash << 5) + hash) + ((ulong)Dafny.Helpers.GetHashCode(this._productId));
      hash = ((hash << 5) + hash) + ((ulong)Dafny.Helpers.GetHashCode(this._unitPrice));
      hash = ((hash << 5) + hash) + ((ulong)Dafny.Helpers.GetHashCode(this._discount));
      hash = ((hash << 5) + hash) + ((ulong)Dafny.Helpers.GetHashCode(this._units));
      return (int) hash;
    }
    public override string ToString() {
      string s = "OrderRules.Item.Item";
      s += "(";
      s += Dafny.Helpers.ToString(this._productId);
      s += ", ";
      s += Dafny.Helpers.ToString(this._unitPrice);
      s += ", ";
      s += Dafny.Helpers.ToString(this._discount);
      s += ", ";
      s += Dafny.Helpers.ToString(this._units);
      s += ")";
      return s;
    }
    private static readonly OrderRules._IItem theDefault = create(BigInteger.Zero, BigInteger.Zero, BigInteger.Zero, BigInteger.Zero);
    public static OrderRules._IItem Default() {
      return theDefault;
    }
    private static readonly Dafny.TypeDescriptor<OrderRules._IItem> _TYPE = new Dafny.TypeDescriptor<OrderRules._IItem>(OrderRules.Item.Default());
    public static Dafny.TypeDescriptor<OrderRules._IItem> _TypeDescriptor() {
      return _TYPE;
    }
    public static _IItem create(BigInteger productId, BigInteger unitPrice, BigInteger discount, BigInteger units) {
      return new Item(productId, unitPrice, discount, units);
    }
    public static _IItem create_Item(BigInteger productId, BigInteger unitPrice, BigInteger discount, BigInteger units) {
      return create(productId, unitPrice, discount, units);
    }
    public bool is_Item { get { return true; } }
    public BigInteger dtor_productId {
      get {
        return this._productId;
      }
    }
    public BigInteger dtor_unitPrice {
      get {
        return this._unitPrice;
      }
    }
    public BigInteger dtor_discount {
      get {
        return this._discount;
      }
    }
    public BigInteger dtor_units {
      get {
        return this._units;
      }
    }
  }

  public interface _IAddCall {
    bool is_AddCall { get; }
    BigInteger dtor_pid { get; }
    BigInteger dtor_price { get; }
    BigInteger dtor_disc { get; }
    BigInteger dtor_units { get; }
    _IAddCall DowncastClone();
  }
  public class AddCall : _IAddCall {
    public readonly BigInteger _pid;
    public readonly BigInteger _price;
    public readonly BigInteger _disc;
    public readonly BigInteger _units;
    public AddCall(BigInteger pid, BigInteger price, BigInteger disc, BigInteger units) {
      this._pid = pid;
      this._price = price;
      this._disc = disc;
      this._units = units;
    }
    public _IAddCall DowncastClone() {
      if (this is _IAddCall dt) { return dt; }
      return new AddCall(_pid, _price, _disc, _units);
    }
    public override bool Equals(object other) {
      var oth = other as OrderRules.AddCall;
      return oth != null && this._pid == oth._pid && this._price == oth._price && this._disc == oth._disc && this._units == oth._units;
    }
    public override int GetHashCode() {
      ulong hash = 5381;
      hash = ((hash << 5) + hash) + 0;
      hash = ((hash << 5) + hash) + ((ulong)Dafny.Helpers.GetHashCode(this._pid));
      hash = ((hash << 5) + hash) + ((ulong)Dafny.Helpers.GetHashCode(this._price));
      hash = ((hash << 5) + hash) + ((ulong)Dafny.Helpers.GetHashCode(this._disc));
      hash = ((hash << 5) + hash) + ((ulong)Dafny.Helpers.GetHashCode(this._units));
      return (int) hash;
    }
    public override string ToString() {
      string s = "OrderRules.AddCall.AddCall";
      s += "(";
      s += Dafny.Helpers.ToString(this._pid);
      s += ", ";
      s += Dafny.Helpers.ToString(this._price);
      s += ", ";
      s += Dafny.Helpers.ToString(this._disc);
      s += ", ";
      s += Dafny.Helpers.ToString(this._units);
      s += ")";
      return s;
    }
    private static readonly OrderRules._IAddCall theDefault = create(BigInteger.Zero, BigInteger.Zero, BigInteger.Zero, BigInteger.Zero);
    public static OrderRules._IAddCall Default() {
      return theDefault;
    }
    private static readonly Dafny.TypeDescriptor<OrderRules._IAddCall> _TYPE = new Dafny.TypeDescriptor<OrderRules._IAddCall>(OrderRules.AddCall.Default());
    public static Dafny.TypeDescriptor<OrderRules._IAddCall> _TypeDescriptor() {
      return _TYPE;
    }
    public static _IAddCall create(BigInteger pid, BigInteger price, BigInteger disc, BigInteger units) {
      return new AddCall(pid, price, disc, units);
    }
    public static _IAddCall create_AddCall(BigInteger pid, BigInteger price, BigInteger disc, BigInteger units) {
      return create(pid, price, disc, units);
    }
    public bool is_AddCall { get { return true; } }
    public BigInteger dtor_pid {
      get {
        return this._pid;
      }
    }
    public BigInteger dtor_price {
      get {
        return this._price;
      }
    }
    public BigInteger dtor_disc {
      get {
        return this._disc;
      }
    }
    public BigInteger dtor_units {
      get {
        return this._units;
      }
    }
  }
} // end of namespace OrderRules
namespace _module {

} // end of namespace _module
