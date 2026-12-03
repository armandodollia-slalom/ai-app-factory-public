import sys
from typing import Callable, Any, TypeVar, NamedTuple
from math import floor
from itertools import count

import module_ as module_
import _dafny as _dafny
import System_ as System_
import OrderRules as OrderRules

# Module: RunMain

class default__:
    def  __init__(self):
        pass

    @staticmethod
    def Main(noArgsParameter__):
        d_0_ops_: _dafny.Seq
        d_0_ops_ = _dafny.SeqWithoutIsStrInference([OrderRules.Op_SetAwaitingValidation(), OrderRules.Op_SetStockConfirmed(), OrderRules.Op_SetPaid(), OrderRules.Op_SetShipped(), OrderRules.Op_SetCancelled()])
        d_1_s_: OrderRules.Status
        d_1_s_ = OrderRules.Status_Submitted()
        d_2_i_: int
        d_2_i_ = 0
        while (d_2_i_) < (len(d_0_ops_)):
            d_3_r_: tuple
            d_3_r_ = OrderRules.default__.Step(d_1_s_, (d_0_ops_)[d_2_i_])
            _dafny.print(_dafny.string_of((d_3_r_)[0]))
            _dafny.print((_dafny.SeqWithoutIsStrInference(map(_dafny.CodePoint, ":"))).VerbatimString(False))
            _dafny.print(_dafny.string_of((d_3_r_)[1]))
            _dafny.print((_dafny.SeqWithoutIsStrInference(map(_dafny.CodePoint, " "))).VerbatimString(False))
            d_1_s_ = (d_3_r_)[0]
            d_2_i_ = (d_2_i_) + (1)
        _dafny.print((_dafny.SeqWithoutIsStrInference(map(_dafny.CodePoint, "\n"))).VerbatimString(False))
        d_4_items_: _dafny.Seq
        d_4_items_ = (OrderRules.default__.AddItem(_dafny.SeqWithoutIsStrInference([]), 1, -1, -1, 1))[0]
        _dafny.print((_dafny.SeqWithoutIsStrInference(map(_dafny.CodePoint, "total "))).VerbatimString(False))
        _dafny.print(_dafny.string_of(OrderRules.default__.Total(d_4_items_)))
        _dafny.print((_dafny.SeqWithoutIsStrInference(map(_dafny.CodePoint, "\n"))).VerbatimString(False))

