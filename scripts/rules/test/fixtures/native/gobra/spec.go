// RULE-1 (locked): the statement and the definitions it uses.
package order

// The statuses are plain ints: a defined integer type is refused in the verified file (Gobra checks overflow on the
// built-in integer types only).
const (
	Submitted = 0
	Paid      = 1
	Cancelled = 2
)

/*@
ghost
decreases
pure func stepSpec(s int, pay bool) int {
	return s == Cancelled ? Cancelled : (pay ? Paid : (s == Paid ? Paid : Cancelled))
}

ghost
decreases
pure func rule1Holds(pay bool) bool {
	return stepSpec(Cancelled, pay) != Paid
}
@*/
