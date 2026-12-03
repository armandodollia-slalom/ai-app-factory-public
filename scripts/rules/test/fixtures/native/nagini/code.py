from nagini_contracts.contracts import *
from spec import step_spec, CANCELLED, PAID


def step(s: int, pay: bool) -> int:
    Ensures(Result() == step_spec(s, pay))
    Exsures(Exception, not (type(s) is int and type(pay) is bool))
    if type(s) is not int:
        raise Exception('s is not an int')
    if type(pay) is not bool:
        raise Exception('pay is not a bool')
    if s == CANCELLED:
        return CANCELLED
    if pay:
        return PAID
    if s == PAID:
        return PAID
    return CANCELLED
