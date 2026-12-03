from nagini_contracts.contracts import *

SUBMITTED = 0
PAID = 1
CANCELLED = 2


@Pure
def step_spec(s: int, pay: bool) -> int:
    return CANCELLED if s == CANCELLED else (PAID if pay else (PAID if s == PAID else CANCELLED))


@Pure
def rule1_holds(pay: bool) -> bool:
    return step_spec(CANCELLED, pay) != PAID
