// Runs the verified OrderRules in each Dafny target language; the output must match the
// Lean model's on the same inputs (see ../log/dafny-targets.txt).
include "OrderRules.dfy"
module RunMain {
  import opened OrderRules
  method Main() {
    var ops := [SetAwaitingValidation, SetStockConfirmed, SetPaid, SetShipped, SetCancelled];
    var s := Submitted;
    var i := 0;
    while i < |ops| {
      var r := Step(s, ops[i]);
      print r.0, ":", r.1, " ";
      s := r.0;
      i := i + 1;
    }
    print "\n";
    var items := AddItem([], 1, -1, -1, 1).0;
    print "total ", Total(items), "\n";
  }
}
