from nagini_contracts.contracts import *
from spec import step_spec, rule1_holds
from code import step
from proofs import rule1


def check_rule1(pay: bool) -> None:
    Ensures(rule1_holds(pay))
    rule1(pay)


def check_step_link(s: int, pay: bool) -> None:
    Requires(type(s) is int and type(pay) is bool)
    r = step(s, pay)
    Assert(r == step_spec(s, pay))
