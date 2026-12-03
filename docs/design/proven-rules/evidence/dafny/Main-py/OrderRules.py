import sys
from typing import Callable, Any, TypeVar, NamedTuple
from math import floor
from itertools import count

import module_ as module_
import _dafny as _dafny
import System_ as System_

# Module: OrderRules

class default__:
    def  __init__(self):
        pass

    @staticmethod
    def Step(s, op):
        source0_ = op
        if True:
            if source0_.is_SetAwaitingValidation:
                if (s) == (Status_Submitted()):
                    return (Status_AwaitingValidation(), False)
                elif True:
                    return (s, False)
        if True:
            if source0_.is_SetStockConfirmed:
                if (s) == (Status_AwaitingValidation()):
                    return (Status_StockConfirmed(), False)
                elif True:
                    return (s, False)
        if True:
            if source0_.is_SetPaid:
                if (s) == (Status_StockConfirmed()):
                    return (Status_Paid(), False)
                elif True:
                    return (s, False)
        if True:
            if source0_.is_SetShipped:
                if (s) == (Status_Paid()):
                    return (Status_Shipped(), False)
                elif True:
                    return (s, True)
        if True:
            if source0_.is_SetCancelled:
                if ((s) == (Status_Paid())) or ((s) == (Status_Shipped())):
                    return (s, True)
                elif True:
                    return (Status_Cancelled(), False)
        if True:
            if (s) == (Status_AwaitingValidation()):
                return (Status_Cancelled(), False)
            elif True:
                return (s, False)

    @staticmethod
    def Trace(s, ops):
        d_0___accumulator_ = _dafny.SeqWithoutIsStrInference([])
        while True:
            with _dafny.label():
                if (len(ops)) == (0):
                    return (d_0___accumulator_) + (_dafny.SeqWithoutIsStrInference([s]))
                elif True:
                    d_0___accumulator_ = (d_0___accumulator_) + (_dafny.SeqWithoutIsStrInference([s]))
                    in0_ = (default__.Step(s, (ops)[0]))[0]
                    in1_ = _dafny.SeqWithoutIsStrInference((ops)[1::])
                    s = in0_
                    ops = in1_
                    raise _dafny.TailCall()
                break

    @staticmethod
    def Find(items, pid):
        if (len(items)) == (0):
            return -1
        elif (((items)[0]).productId) == (pid):
            return 0
        elif True:
            d_0_k_ = default__.Find(_dafny.SeqWithoutIsStrInference((items)[1::]), pid)
            if (d_0_k_) < (0):
                return -1
            elif True:
                return (d_0_k_) + (1)

    @staticmethod
    def AddItem(items, pid, price, disc, units):
        pat_let_tv0_ = disc
        pat_let_tv1_ = units
        pat_let_tv2_ = units
        d_0_k_ = default__.Find(items, pid)
        if (d_0_k_) >= (0):
            d_1_it_ = (items)[d_0_k_]
            if (disc) > ((d_1_it_).discount):
                if (disc) < (0):
                    return (items, True)
                elif True:
                    def iife0_(_pat_let0_0):
                        def iife1_(d_3_dt__update__tmp_h0_):
                            def iife2_(_pat_let1_0):
                                def iife3_(d_4_dt__update_hdiscount_h0_):
                                    return Item_Item((d_3_dt__update__tmp_h0_).productId, (d_3_dt__update__tmp_h0_).unitPrice, d_4_dt__update_hdiscount_h0_, (d_3_dt__update__tmp_h0_).units)
                                return iife3_(_pat_let1_0)
                            return iife2_(pat_let_tv0_)
                        return iife1_(_pat_let0_0)
                    d_2_items1_ = (items).set(d_0_k_, iife0_(d_1_it_))
                    if (units) < (0):
                        return (d_2_items1_, True)
                    elif True:
                        def iife4_(_pat_let2_0):
                            def iife5_(d_5_dt__update__tmp_h1_):
                                def iife6_(_pat_let3_0):
                                    def iife7_(d_6_dt__update_hunits_h0_):
                                        return Item_Item((d_5_dt__update__tmp_h1_).productId, (d_5_dt__update__tmp_h1_).unitPrice, (d_5_dt__update__tmp_h1_).discount, d_6_dt__update_hunits_h0_)
                                    return iife7_(_pat_let3_0)
                                return iife6_((((d_2_items1_)[d_0_k_]).units) + (pat_let_tv1_))
                            return iife5_(_pat_let2_0)
                        return ((d_2_items1_).set(d_0_k_, iife4_((d_2_items1_)[d_0_k_])), False)
            elif (units) < (0):
                return (items, True)
            elif True:
                def iife8_(_pat_let4_0):
                    def iife9_(d_7_dt__update__tmp_h2_):
                        def iife10_(_pat_let5_0):
                            def iife11_(d_8_dt__update_hunits_h1_):
                                return Item_Item((d_7_dt__update__tmp_h2_).productId, (d_7_dt__update__tmp_h2_).unitPrice, (d_7_dt__update__tmp_h2_).discount, d_8_dt__update_hunits_h1_)
                            return iife11_(_pat_let5_0)
                        return iife10_(((d_1_it_).units) + (pat_let_tv2_))
                    return iife9_(_pat_let4_0)
                return ((items).set(d_0_k_, iife8_(d_1_it_)), False)
        elif (units) <= (0):
            return (items, True)
        elif ((price) * (units)) < (disc):
            return (items, True)
        elif True:
            return ((items) + (_dafny.SeqWithoutIsStrInference([Item_Item(pid, price, disc, units)])), False)

    @staticmethod
    def Total(items):
        d_0___accumulator_ = 0
        while True:
            with _dafny.label():
                if (len(items)) == (0):
                    return (0) + (d_0___accumulator_)
                elif True:
                    d_0___accumulator_ = (d_0___accumulator_) + ((((items)[0]).units) * (((items)[0]).unitPrice))
                    in0_ = _dafny.SeqWithoutIsStrInference((items)[1::])
                    items = in0_
                    raise _dafny.TailCall()
                break

    @staticmethod
    def ItemsOk(items):
        def lambda0_(forall_var_0_):
            d_0_x_: Item = forall_var_0_
            return not ((d_0_x_) in (items)) or ((((d_0_x_).unitPrice) >= (0)) and (((d_0_x_).units) >= (0)))

        return _dafny.quantifier((items).UniqueElements, True, lambda0_)

    @staticmethod
    def AddAll(items, calls):
        while True:
            with _dafny.label():
                if (len(calls)) == (0):
                    return items
                elif True:
                    in0_ = (default__.AddItem(items, ((calls)[0]).pid, ((calls)[0]).price, ((calls)[0]).disc, ((calls)[0]).units))[0]
                    in1_ = _dafny.SeqWithoutIsStrInference((calls)[1::])
                    items = in0_
                    calls = in1_
                    raise _dafny.TailCall()
                break


class Status:
    @_dafny.classproperty
    def AllSingletonConstructors(cls):
        return [Status_Submitted(), Status_AwaitingValidation(), Status_StockConfirmed(), Status_Paid(), Status_Shipped(), Status_Cancelled()]
    @classmethod
    def default(cls, ):
        return lambda: Status_Submitted()
    def __ne__(self, __o: object) -> bool:
        return not self.__eq__(__o)
    @property
    def is_Submitted(self) -> bool:
        return isinstance(self, Status_Submitted)
    @property
    def is_AwaitingValidation(self) -> bool:
        return isinstance(self, Status_AwaitingValidation)
    @property
    def is_StockConfirmed(self) -> bool:
        return isinstance(self, Status_StockConfirmed)
    @property
    def is_Paid(self) -> bool:
        return isinstance(self, Status_Paid)
    @property
    def is_Shipped(self) -> bool:
        return isinstance(self, Status_Shipped)
    @property
    def is_Cancelled(self) -> bool:
        return isinstance(self, Status_Cancelled)

class Status_Submitted(Status, NamedTuple('Submitted', [])):
    def __dafnystr__(self) -> str:
        return f'OrderRules.Status.Submitted'
    def __eq__(self, __o: object) -> bool:
        return isinstance(__o, Status_Submitted)
    def __hash__(self) -> int:
        return super().__hash__()

class Status_AwaitingValidation(Status, NamedTuple('AwaitingValidation', [])):
    def __dafnystr__(self) -> str:
        return f'OrderRules.Status.AwaitingValidation'
    def __eq__(self, __o: object) -> bool:
        return isinstance(__o, Status_AwaitingValidation)
    def __hash__(self) -> int:
        return super().__hash__()

class Status_StockConfirmed(Status, NamedTuple('StockConfirmed', [])):
    def __dafnystr__(self) -> str:
        return f'OrderRules.Status.StockConfirmed'
    def __eq__(self, __o: object) -> bool:
        return isinstance(__o, Status_StockConfirmed)
    def __hash__(self) -> int:
        return super().__hash__()

class Status_Paid(Status, NamedTuple('Paid', [])):
    def __dafnystr__(self) -> str:
        return f'OrderRules.Status.Paid'
    def __eq__(self, __o: object) -> bool:
        return isinstance(__o, Status_Paid)
    def __hash__(self) -> int:
        return super().__hash__()

class Status_Shipped(Status, NamedTuple('Shipped', [])):
    def __dafnystr__(self) -> str:
        return f'OrderRules.Status.Shipped'
    def __eq__(self, __o: object) -> bool:
        return isinstance(__o, Status_Shipped)
    def __hash__(self) -> int:
        return super().__hash__()

class Status_Cancelled(Status, NamedTuple('Cancelled', [])):
    def __dafnystr__(self) -> str:
        return f'OrderRules.Status.Cancelled'
    def __eq__(self, __o: object) -> bool:
        return isinstance(__o, Status_Cancelled)
    def __hash__(self) -> int:
        return super().__hash__()


class Op:
    @_dafny.classproperty
    def AllSingletonConstructors(cls):
        return [Op_SetAwaitingValidation(), Op_SetStockConfirmed(), Op_SetPaid(), Op_SetShipped(), Op_SetCancelled(), Op_SetCancelledStockRejected()]
    @classmethod
    def default(cls, ):
        return lambda: Op_SetAwaitingValidation()
    def __ne__(self, __o: object) -> bool:
        return not self.__eq__(__o)
    @property
    def is_SetAwaitingValidation(self) -> bool:
        return isinstance(self, Op_SetAwaitingValidation)
    @property
    def is_SetStockConfirmed(self) -> bool:
        return isinstance(self, Op_SetStockConfirmed)
    @property
    def is_SetPaid(self) -> bool:
        return isinstance(self, Op_SetPaid)
    @property
    def is_SetShipped(self) -> bool:
        return isinstance(self, Op_SetShipped)
    @property
    def is_SetCancelled(self) -> bool:
        return isinstance(self, Op_SetCancelled)
    @property
    def is_SetCancelledStockRejected(self) -> bool:
        return isinstance(self, Op_SetCancelledStockRejected)

class Op_SetAwaitingValidation(Op, NamedTuple('SetAwaitingValidation', [])):
    def __dafnystr__(self) -> str:
        return f'OrderRules.Op.SetAwaitingValidation'
    def __eq__(self, __o: object) -> bool:
        return isinstance(__o, Op_SetAwaitingValidation)
    def __hash__(self) -> int:
        return super().__hash__()

class Op_SetStockConfirmed(Op, NamedTuple('SetStockConfirmed', [])):
    def __dafnystr__(self) -> str:
        return f'OrderRules.Op.SetStockConfirmed'
    def __eq__(self, __o: object) -> bool:
        return isinstance(__o, Op_SetStockConfirmed)
    def __hash__(self) -> int:
        return super().__hash__()

class Op_SetPaid(Op, NamedTuple('SetPaid', [])):
    def __dafnystr__(self) -> str:
        return f'OrderRules.Op.SetPaid'
    def __eq__(self, __o: object) -> bool:
        return isinstance(__o, Op_SetPaid)
    def __hash__(self) -> int:
        return super().__hash__()

class Op_SetShipped(Op, NamedTuple('SetShipped', [])):
    def __dafnystr__(self) -> str:
        return f'OrderRules.Op.SetShipped'
    def __eq__(self, __o: object) -> bool:
        return isinstance(__o, Op_SetShipped)
    def __hash__(self) -> int:
        return super().__hash__()

class Op_SetCancelled(Op, NamedTuple('SetCancelled', [])):
    def __dafnystr__(self) -> str:
        return f'OrderRules.Op.SetCancelled'
    def __eq__(self, __o: object) -> bool:
        return isinstance(__o, Op_SetCancelled)
    def __hash__(self) -> int:
        return super().__hash__()

class Op_SetCancelledStockRejected(Op, NamedTuple('SetCancelledStockRejected', [])):
    def __dafnystr__(self) -> str:
        return f'OrderRules.Op.SetCancelledStockRejected'
    def __eq__(self, __o: object) -> bool:
        return isinstance(__o, Op_SetCancelledStockRejected)
    def __hash__(self) -> int:
        return super().__hash__()


class Item:
    @classmethod
    def default(cls, ):
        return lambda: Item_Item(int(0), int(0), int(0), int(0))
    def __ne__(self, __o: object) -> bool:
        return not self.__eq__(__o)
    @property
    def is_Item(self) -> bool:
        return isinstance(self, Item_Item)

class Item_Item(Item, NamedTuple('Item', [('productId', Any), ('unitPrice', Any), ('discount', Any), ('units', Any)])):
    def __dafnystr__(self) -> str:
        return f'OrderRules.Item.Item({_dafny.string_of(self.productId)}, {_dafny.string_of(self.unitPrice)}, {_dafny.string_of(self.discount)}, {_dafny.string_of(self.units)})'
    def __eq__(self, __o: object) -> bool:
        return isinstance(__o, Item_Item) and self.productId == __o.productId and self.unitPrice == __o.unitPrice and self.discount == __o.discount and self.units == __o.units
    def __hash__(self) -> int:
        return super().__hash__()


class AddCall:
    @classmethod
    def default(cls, ):
        return lambda: AddCall_AddCall(int(0), int(0), int(0), int(0))
    def __ne__(self, __o: object) -> bool:
        return not self.__eq__(__o)
    @property
    def is_AddCall(self) -> bool:
        return isinstance(self, AddCall_AddCall)

class AddCall_AddCall(AddCall, NamedTuple('AddCall', [('pid', Any), ('price', Any), ('disc', Any), ('units', Any)])):
    def __dafnystr__(self) -> str:
        return f'OrderRules.AddCall.AddCall({_dafny.string_of(self.pid)}, {_dafny.string_of(self.price)}, {_dafny.string_of(self.disc)}, {_dafny.string_of(self.units)})'
    def __eq__(self, __o: object) -> bool:
        return isinstance(__o, AddCall_AddCall) and self.pid == __o.pid and self.price == __o.price and self.disc == __o.disc and self.units == __o.units
    def __hash__(self) -> int:
        return super().__hash__()

