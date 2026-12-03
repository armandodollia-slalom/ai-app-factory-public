from nagini_contracts.contracts import *
from spec import rule1_holds


def rule1(pay: bool) -> None:
    Ensures(rule1_holds(pay))
