import Lean
import Rule.Model
/-!
RULE-1's model binary: the adapter contract (cases as JSON lines on stdin, one result line per case on stdout), with
the statuses `trace` gives, the function the statement uses. It imports only the locked model.
-/
open Lean Rule

def opOf : String → Option Op
  | "pay" => some .pay
  | "cancel" => some .cancel
  | _ => none

def statusName : Status → String
  | .submitted => "submitted"
  | .paid => "paid"
  | .cancelled => "cancelled"

def runCase (j : Json) : Json :=
  let cid := (j.getObjVal? "id").toOption.getD Json.null
  let raw := ((j.getObjValAs? (Array Json) "ops").toOption.getD #[]).toList
  match raw.mapM (fun o => (o.getObjValAs? String "op").toOption.bind opOf) with
  | none => Json.mkObj [("id", cid), ("error", Json.str "unknown operation")]
  | some ops => Json.mkObj [("id", cid), ("out", Json.arr ((trace .submitted ops).map (fun s => Json.str (statusName s))).toArray)]

partial def loop (i : IO.FS.Stream) (o : IO.FS.Stream) : IO Unit := do
  let line ← i.getLine
  if line.isEmpty then return
  let t := (line.replace "\n" "").replace "\r" ""
  if !t.isEmpty then
    match Json.parse t with
    | .ok j => o.putStrLn (runCase j).compress
    | .error e => o.putStrLn (Json.mkObj [("id", Json.null), ("error", Json.str e)]).compress
  loop i o

def main : IO Unit := do
  loop (← IO.getStdin) (← IO.getStdout)
