/-!
# Executable model of eShop's Order aggregate (status and total)

Models `src/Ordering.Domain/AggregatesModel/OrderAggregate/Order.cs` and `OrderItem.cs`
of `eShop-factory-test` at commit af6b4af (copy in `../../eshop-ro`).

An operation that throws `OrderingDomainException` in C# is `threw = true` here.
The C# code throws *before* it assigns `OrderStatus`, so the status after a throw is the
status before it; the model returns it unchanged.
-/
namespace OrderModel

/-- `OrderStatus.cs`. The C# enum values are 1..6; `Order.NewDraft()` leaves 0 (not modelled). -/
inductive Status where
  | submitted | awaitingValidation | stockConfirmed | paid | shipped | cancelled
  deriving DecidableEq, Repr, Inhabited

/-- Every public `Order` method that writes `OrderStatus` (the differential test checks this list
against the C# type by reflection). -/
inductive Op where
  | setAwaitingValidation   -- SetAwaitingValidationStatus()
  | setStockConfirmed       -- SetStockConfirmedStatus()
  | setPaid                 -- SetPaidStatus()
  | setShipped              -- SetShippedStatus()
  | setCancelled            -- SetCancelledStatus()
  | setCancelledStockRejected -- SetCancelledStatusWhenStockIsRejected(_)
  deriving DecidableEq, Repr, Inhabited

/-- One call: the status afterwards and whether it threw. Mirrors Order.cs lines 99-168. -/
def step : Status → Op → Status × Bool
  | .submitted,          .setAwaitingValidation     => (.awaitingValidation, false)
  | s,                   .setAwaitingValidation     => (s, false)
  | .awaitingValidation, .setStockConfirmed         => (.stockConfirmed, false)
  | s,                   .setStockConfirmed         => (s, false)
  | .stockConfirmed,     .setPaid                   => (.paid, false)
  | s,                   .setPaid                   => (s, false)
  | .paid,               .setShipped                => (.shipped, false)
  | s,                   .setShipped                => (s, true)
  | .paid,               .setCancelled              => (.paid, true)
  | .shipped,            .setCancelled              => (.shipped, true)
  | _,                   .setCancelled              => (.cancelled, false)
  | .awaitingValidation, .setCancelledStockRejected => (.cancelled, false)
  | s,                   .setCancelledStockRejected => (s, false)

/-- The statuses an order passes through: the start, then the status after each call. -/
def trace (s : Status) : List Op → List Status
  | [] => [s]
  | o :: os => s :: trace (step s o).1 os

/-- The (status, threw) result of every call, for the differential test. -/
def results (s : Status) : List Op → List (Status × Bool)
  | [] => []
  | o :: os => let r := step s o; r :: results r.1 os

/-! ## Order items and the total (money) -/

/-- C# `decimal` is modelled as `Int` in a fixed unit (the differential test uses cents).
Overflow (`decimal` throws above about 7.9e28) and scale are not modelled.
`units` is a C# `int`; its arithmetic is modelled exactly by `wrap32`. -/
structure Item where
  productId : Int   -- C# int; only compared for equality
  unitPrice : Int
  discount  : Int
  units     : Int
  deriving DecidableEq, Repr

/-- C# `int` addition in an unchecked context (the C# default, and eShop sets no
`CheckForOverflowUnderflow`): the result wraps into [-2^31, 2^31). OrderItem.cs line 61. -/
def wrap32 (x : Int) : Int := (x + 2147483648) % 4294967296 - 2147483648

/-- `Order.AddOrderItem`, Order.cs lines 71-91, with OrderItem.cs's checks.
Returns the items afterwards and whether it threw. On the existing-product path C#
calls `SetNewDiscount` *before* `AddUnits`, so a throw in `AddUnits` keeps the new discount. -/
def addItem (items : List Item) (pid : Int) (price disc units : Int) : List Item × Bool :=
  match items.find? (·.productId = pid) with
  | some it =>
    -- SetNewDiscount (only when the new discount is higher)
    if disc > it.discount then
      if disc < 0 then (items, true) else
      let it1 := { it with discount := disc }
      let items1 := items.map (fun x => if x.productId = pid then it1 else x)
      if units < 0 then (items1, true)
      else (items1.map (fun x => if x.productId = pid then { x with units := wrap32 (x.units + units) } else x), false)
    else
      if units < 0 then (items, true)
      else (items.map (fun x => if x.productId = pid then { x with units := wrap32 (x.units + units) } else x), false)
  | none =>
    if units ≤ 0 then (items, true)
    else if price * units < disc then (items, true)
    else (items ++ [{ productId := pid, unitPrice := price, discount := disc, units := units }], false)

/-- `Order.GetTotal()`, Order.cs line 185: sum of units × unit price (discounts ignored). -/
def total (items : List Item) : Int :=
  (items.map (fun i => i.units * i.unitPrice)).foldr (· + ·) 0

/-- A call to `AddOrderItem`: product id, unit price, discount, units. -/
structure AddCall where
  pid : Int
  price : Int
  disc : Int
  units : Int
  deriving Repr

def addAll (items : List Item) : List AddCall → List Item
  | [] => items
  | c :: cs => addAll (addItem items c.pid c.price c.disc c.units).1 cs

end OrderModel
