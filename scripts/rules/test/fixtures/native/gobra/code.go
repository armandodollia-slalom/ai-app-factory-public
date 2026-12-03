// The shipped code.
package order

// Step is Pay (pay=true) or Cancel (pay=false).
// @ ensures res == stepSpec(s, pay)
// @ decreases
func Step(s int, pay bool) (res int) {
	if s == Cancelled {
		return Cancelled
	}
	if pay {
		return Paid
	}
	if s == Paid {
		return Paid
	}
	return Cancelled
}
