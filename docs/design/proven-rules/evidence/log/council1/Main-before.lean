import OrderModel
/-!
Compiled model for the differential test. Reads one case per line on stdin and writes one
result line per case on stdout.

  S <op> <op> ...                 ops 0..5 = Op constructors in declaration order
  -> S <status>:<threw> ...       status 1..6 = C# OrderStatus values, threw 0/1

  M <pid>,<price>,<disc>,<units> ...   AddOrderItem calls, money in cents
  -> M <threw>:<total> ... | <pid>,<price>,<disc>,<units> ...   (items at the end)
-/
open OrderModel

def opOf : Nat → Option Op
  | 0 => some .setAwaitingValidation
  | 1 => some .setStockConfirmed
  | 2 => some .setPaid
  | 3 => some .setShipped
  | 4 => some .setCancelled
  | 5 => some .setCancelledStockRejected
  | _ => none

def statusCode : Status → Nat
  | .submitted => 1 | .awaitingValidation => 2 | .stockConfirmed => 3
  | .paid => 4 | .shipped => 5 | .cancelled => 6

def b (x : Bool) : String := if x then "1" else "0"

def words (l : String) : List String := (l.splitOn " ").filter (· ≠ "")

def runStatus (ws : List String) : String :=
  let ops := ws.filterMap (fun w => w.toNat?.bind opOf)
  let rs := results .submitted ops
  "S" ++ String.join (rs.map (fun (s, t) => s!" {statusCode s}:{b t}"))

def parseCall (w : String) : Option AddCall :=
  match w.splitOn "," with
  | [p, pr, d, u] => do
    pure { pid := (← p.toNat?), price := (← pr.toInt?), disc := (← d.toInt?), units := (← u.toInt?) }
  | _ => none

def runMoney (ws : List String) : String := Id.run do
  let calls := ws.filterMap parseCall
  let mut items : List Item := []
  let mut out := "M"
  for c in calls do
    let (items', threw) := addItem items c.pid c.price c.disc c.units
    items := items'
    out := out ++ s!" {b threw}:{total items}"
  out := out ++ " |"
  for i in items do
    out := out ++ s!" {i.productId},{i.unitPrice},{i.discount},{i.units}"
  return out

partial def loop (stdin : IO.FS.Stream) (stdout : IO.FS.Stream) : IO Unit := do
  let line ← stdin.getLine
  if line.isEmpty then return
  let ws := words (line.replace "\n" "")
  match ws with
  | "S" :: rest => stdout.putStrLn (runStatus rest)
  | "M" :: rest => stdout.putStrLn (runMoney rest)
  | _ => stdout.putStrLn "?"
  loop stdin stdout

def main : IO Unit := do
  loop (← IO.getStdin) (← IO.getStdout)
