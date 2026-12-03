// The rule's locked check: the proofs establish the locked rule, and the shipped Step guarantees the locked spec.
package order

/*@
ghost
decreases
ensures rule1Holds(pay)
func checkRule1(pay bool) {
	Rule1(pay)
}
@*/

func checkStepLink(s int, pay bool) {
	r := Step(s, pay)
	// @ assert r == stepSpec(s, pay)
}
