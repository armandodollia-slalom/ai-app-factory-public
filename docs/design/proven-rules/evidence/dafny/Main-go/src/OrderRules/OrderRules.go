// Package OrderRules
// Dafny module OrderRules compiled into Go

package OrderRules

import (
	m__System "System_"
	_dafny "dafny"
	os "os"
)

var _ = os.Args
var _ _dafny.Dummy__
var _ m__System.Dummy__

type Dummy__ struct{}

// Definition of class Default__
type Default__ struct {
	dummy byte
}

func New_Default___() *Default__ {
	_this := Default__{}

	return &_this
}

type CompanionStruct_Default___ struct {
}

var Companion_Default___ = CompanionStruct_Default___{}

func (_this *Default__) Equals(other *Default__) bool {
	return _this == other
}

func (_this *Default__) EqualsGeneric(x interface{}) bool {
	other, ok := x.(*Default__)
	return ok && _this.Equals(other)
}

func (*Default__) String() string {
	return "OrderRules.Default__"
}
func (_this *Default__) ParentTraits_() []*_dafny.TraitID {
	return [](*_dafny.TraitID){}
}

var _ _dafny.TraitOffspring = &Default__{}

func (_static *CompanionStruct_Default___) Step(s Status, op Op) _dafny.Tuple {
	var _source0 Op = op
	_ = _source0
	{
		if _source0.Is_SetAwaitingValidation() {
			if (s).Equals(Companion_Status_.Create_Submitted_()) {
				return _dafny.TupleOf(Companion_Status_.Create_AwaitingValidation_(), false)
			} else {
				return _dafny.TupleOf(s, false)
			}
		}
	}
	{
		if _source0.Is_SetStockConfirmed() {
			if (s).Equals(Companion_Status_.Create_AwaitingValidation_()) {
				return _dafny.TupleOf(Companion_Status_.Create_StockConfirmed_(), false)
			} else {
				return _dafny.TupleOf(s, false)
			}
		}
	}
	{
		if _source0.Is_SetPaid() {
			if (s).Equals(Companion_Status_.Create_StockConfirmed_()) {
				return _dafny.TupleOf(Companion_Status_.Create_Paid_(), false)
			} else {
				return _dafny.TupleOf(s, false)
			}
		}
	}
	{
		if _source0.Is_SetShipped() {
			if (s).Equals(Companion_Status_.Create_Paid_()) {
				return _dafny.TupleOf(Companion_Status_.Create_Shipped_(), false)
			} else {
				return _dafny.TupleOf(s, true)
			}
		}
	}
	{
		if _source0.Is_SetCancelled() {
			if ((s).Equals(Companion_Status_.Create_Paid_())) || ((s).Equals(Companion_Status_.Create_Shipped_())) {
				return _dafny.TupleOf(s, true)
			} else {
				return _dafny.TupleOf(Companion_Status_.Create_Cancelled_(), false)
			}
		}
	}
	{
		if (s).Equals(Companion_Status_.Create_AwaitingValidation_()) {
			return _dafny.TupleOf(Companion_Status_.Create_Cancelled_(), false)
		} else {
			return _dafny.TupleOf(s, false)
		}
	}
}
func (_static *CompanionStruct_Default___) Trace(s Status, ops _dafny.Sequence) _dafny.Sequence {
	var _0___accumulator _dafny.Sequence = _dafny.SeqOf()
	_ = _0___accumulator
	goto TAIL_CALL_START
TAIL_CALL_START:
	if (_dafny.IntOfUint32((ops).Cardinality())).Sign() == 0 {
		return _dafny.Companion_Sequence_.Concatenate(_0___accumulator, _dafny.SeqOf(s))
	} else {
		_0___accumulator = _dafny.Companion_Sequence_.Concatenate(_0___accumulator, _dafny.SeqOf(s))
		var _in0 Status = (*(Companion_Default___.Step(s, (ops).Select(0).(Op))).IndexInt(0)).(Status)
		_ = _in0
		var _in1 _dafny.Sequence = (ops).Drop(1)
		_ = _in1
		s = _in0
		ops = _in1
		goto TAIL_CALL_START
	}
}
func (_static *CompanionStruct_Default___) Find(items _dafny.Sequence, pid _dafny.Int) _dafny.Int {
	if (_dafny.IntOfUint32((items).Cardinality())).Sign() == 0 {
		return _dafny.IntOfInt64(-1)
	} else if (((items).Select(0).(Item)).Dtor_productId()).Cmp(pid) == 0 {
		return _dafny.Zero
	} else {
		var _0_k _dafny.Int = Companion_Default___.Find((items).Drop(1), pid)
		_ = _0_k
		if (_0_k).Sign() == -1 {
			return _dafny.IntOfInt64(-1)
		} else {
			return (_0_k).Plus(_dafny.One)
		}
	}
}
func (_static *CompanionStruct_Default___) AddItem(items _dafny.Sequence, pid _dafny.Int, price _dafny.Int, disc _dafny.Int, units _dafny.Int) _dafny.Tuple {
	var _pat_let_tv0 = disc
	_ = _pat_let_tv0
	var _pat_let_tv1 = units
	_ = _pat_let_tv1
	var _pat_let_tv2 = units
	_ = _pat_let_tv2
	var _0_k _dafny.Int = Companion_Default___.Find(items, pid)
	_ = _0_k
	if (_0_k).Sign() != -1 {
		var _1_it Item = (items).Select((_0_k).Uint32()).(Item)
		_ = _1_it
		if (disc).Cmp((_1_it).Dtor_discount()) > 0 {
			if (disc).Sign() == -1 {
				return _dafny.TupleOf(items, true)
			} else {
				var _2_items1 _dafny.Sequence = _dafny.Companion_Sequence_.Update(items, (_0_k).Uint32(), func(_pat_let0_0 Item) Item {
					return func(_3_dt__update__tmp_h0 Item) Item {
						return func(_pat_let1_0 _dafny.Int) Item {
							return func(_4_dt__update_hdiscount_h0 _dafny.Int) Item {
								return Companion_Item_.Create_Item_((_3_dt__update__tmp_h0).Dtor_productId(), (_3_dt__update__tmp_h0).Dtor_unitPrice(), _4_dt__update_hdiscount_h0, (_3_dt__update__tmp_h0).Dtor_units())
							}(_pat_let1_0)
						}(_pat_let_tv0)
					}(_pat_let0_0)
				}(_1_it))
				_ = _2_items1
				if (units).Sign() == -1 {
					return _dafny.TupleOf(_2_items1, true)
				} else {
					return _dafny.TupleOf(_dafny.Companion_Sequence_.Update(_2_items1, (_0_k).Uint32(), func(_pat_let2_0 Item) Item {
						return func(_5_dt__update__tmp_h1 Item) Item {
							return func(_pat_let3_0 _dafny.Int) Item {
								return func(_6_dt__update_hunits_h0 _dafny.Int) Item {
									return Companion_Item_.Create_Item_((_5_dt__update__tmp_h1).Dtor_productId(), (_5_dt__update__tmp_h1).Dtor_unitPrice(), (_5_dt__update__tmp_h1).Dtor_discount(), _6_dt__update_hunits_h0)
								}(_pat_let3_0)
							}((((_2_items1).Select((_0_k).Uint32()).(Item)).Dtor_units()).Plus(_pat_let_tv1))
						}(_pat_let2_0)
					}((_2_items1).Select((_0_k).Uint32()).(Item))), false)
				}
			}
		} else if (units).Sign() == -1 {
			return _dafny.TupleOf(items, true)
		} else {
			return _dafny.TupleOf(_dafny.Companion_Sequence_.Update(items, (_0_k).Uint32(), func(_pat_let4_0 Item) Item {
				return func(_7_dt__update__tmp_h2 Item) Item {
					return func(_pat_let5_0 _dafny.Int) Item {
						return func(_8_dt__update_hunits_h1 _dafny.Int) Item {
							return Companion_Item_.Create_Item_((_7_dt__update__tmp_h2).Dtor_productId(), (_7_dt__update__tmp_h2).Dtor_unitPrice(), (_7_dt__update__tmp_h2).Dtor_discount(), _8_dt__update_hunits_h1)
						}(_pat_let5_0)
					}(((_1_it).Dtor_units()).Plus(_pat_let_tv2))
				}(_pat_let4_0)
			}(_1_it)), false)
		}
	} else if (units).Sign() != 1 {
		return _dafny.TupleOf(items, true)
	} else if ((price).Times(units)).Cmp(disc) < 0 {
		return _dafny.TupleOf(items, true)
	} else {
		return _dafny.TupleOf(_dafny.Companion_Sequence_.Concatenate(items, _dafny.SeqOf(Companion_Item_.Create_Item_(pid, price, disc, units))), false)
	}
}
func (_static *CompanionStruct_Default___) Total(items _dafny.Sequence) _dafny.Int {
	var _0___accumulator _dafny.Int = _dafny.Zero
	_ = _0___accumulator
	goto TAIL_CALL_START
TAIL_CALL_START:
	if (_dafny.IntOfUint32((items).Cardinality())).Sign() == 0 {
		return (_dafny.Zero).Plus(_0___accumulator)
	} else {
		_0___accumulator = (_0___accumulator).Plus((((items).Select(0).(Item)).Dtor_units()).Times(((items).Select(0).(Item)).Dtor_unitPrice()))
		var _in0 _dafny.Sequence = (items).Drop(1)
		_ = _in0
		items = _in0
		goto TAIL_CALL_START
	}
}
func (_static *CompanionStruct_Default___) ItemsOk(items _dafny.Sequence) bool {
	return _dafny.Quantifier((items).UniqueElements(), true, func(_forall_var_0 Item) bool {
		var _0_x Item
		_0_x = interface{}(_forall_var_0).(Item)
		return !(_dafny.Companion_Sequence_.Contains(items, _0_x)) || ((((_0_x).Dtor_unitPrice()).Sign() != -1) && (((_0_x).Dtor_units()).Sign() != -1))
	})
}
func (_static *CompanionStruct_Default___) AddAll(items _dafny.Sequence, calls _dafny.Sequence) _dafny.Sequence {
	goto TAIL_CALL_START
TAIL_CALL_START:
	if (_dafny.IntOfUint32((calls).Cardinality())).Sign() == 0 {
		return items
	} else {
		var _in0 _dafny.Sequence = (*(Companion_Default___.AddItem(items, ((calls).Select(0).(AddCall)).Dtor_pid(), ((calls).Select(0).(AddCall)).Dtor_price(), ((calls).Select(0).(AddCall)).Dtor_disc(), ((calls).Select(0).(AddCall)).Dtor_units())).IndexInt(0)).(_dafny.Sequence)
		_ = _in0
		var _in1 _dafny.Sequence = (calls).Drop(1)
		_ = _in1
		items = _in0
		calls = _in1
		goto TAIL_CALL_START
	}
}

// End of class Default__

// Definition of datatype Status
type Status struct {
	Data_Status_
}

func (_this Status) Get_() Data_Status_ {
	return _this.Data_Status_
}

type Data_Status_ interface {
	isStatus()
}

type CompanionStruct_Status_ struct {
}

var Companion_Status_ = CompanionStruct_Status_{}

type Status_Submitted struct {
}

func (Status_Submitted) isStatus() {}

func (CompanionStruct_Status_) Create_Submitted_() Status {
	return Status{Status_Submitted{}}
}

func (_this Status) Is_Submitted() bool {
	_, ok := _this.Get_().(Status_Submitted)
	return ok
}

type Status_AwaitingValidation struct {
}

func (Status_AwaitingValidation) isStatus() {}

func (CompanionStruct_Status_) Create_AwaitingValidation_() Status {
	return Status{Status_AwaitingValidation{}}
}

func (_this Status) Is_AwaitingValidation() bool {
	_, ok := _this.Get_().(Status_AwaitingValidation)
	return ok
}

type Status_StockConfirmed struct {
}

func (Status_StockConfirmed) isStatus() {}

func (CompanionStruct_Status_) Create_StockConfirmed_() Status {
	return Status{Status_StockConfirmed{}}
}

func (_this Status) Is_StockConfirmed() bool {
	_, ok := _this.Get_().(Status_StockConfirmed)
	return ok
}

type Status_Paid struct {
}

func (Status_Paid) isStatus() {}

func (CompanionStruct_Status_) Create_Paid_() Status {
	return Status{Status_Paid{}}
}

func (_this Status) Is_Paid() bool {
	_, ok := _this.Get_().(Status_Paid)
	return ok
}

type Status_Shipped struct {
}

func (Status_Shipped) isStatus() {}

func (CompanionStruct_Status_) Create_Shipped_() Status {
	return Status{Status_Shipped{}}
}

func (_this Status) Is_Shipped() bool {
	_, ok := _this.Get_().(Status_Shipped)
	return ok
}

type Status_Cancelled struct {
}

func (Status_Cancelled) isStatus() {}

func (CompanionStruct_Status_) Create_Cancelled_() Status {
	return Status{Status_Cancelled{}}
}

func (_this Status) Is_Cancelled() bool {
	_, ok := _this.Get_().(Status_Cancelled)
	return ok
}

func (CompanionStruct_Status_) Default() Status {
	return Companion_Status_.Create_Submitted_()
}

func (_ CompanionStruct_Status_) AllSingletonConstructors() _dafny.Iterator {
	i := -1
	return func() (interface{}, bool) {
		i++
		switch i {
		case 0:
			return Companion_Status_.Create_Submitted_(), true
		case 1:
			return Companion_Status_.Create_AwaitingValidation_(), true
		case 2:
			return Companion_Status_.Create_StockConfirmed_(), true
		case 3:
			return Companion_Status_.Create_Paid_(), true
		case 4:
			return Companion_Status_.Create_Shipped_(), true
		case 5:
			return Companion_Status_.Create_Cancelled_(), true
		default:
			return Status{}, false
		}
	}
}

func (_this Status) String() string {
	switch _this.Get_().(type) {
	case nil:
		return "null"
	case Status_Submitted:
		{
			return "OrderRules.Status.Submitted"
		}
	case Status_AwaitingValidation:
		{
			return "OrderRules.Status.AwaitingValidation"
		}
	case Status_StockConfirmed:
		{
			return "OrderRules.Status.StockConfirmed"
		}
	case Status_Paid:
		{
			return "OrderRules.Status.Paid"
		}
	case Status_Shipped:
		{
			return "OrderRules.Status.Shipped"
		}
	case Status_Cancelled:
		{
			return "OrderRules.Status.Cancelled"
		}
	default:
		{
			return "<unexpected>"
		}
	}
}

func (_this Status) Equals(other Status) bool {
	switch _this.Get_().(type) {
	case Status_Submitted:
		{
			_, ok := other.Get_().(Status_Submitted)
			return ok
		}
	case Status_AwaitingValidation:
		{
			_, ok := other.Get_().(Status_AwaitingValidation)
			return ok
		}
	case Status_StockConfirmed:
		{
			_, ok := other.Get_().(Status_StockConfirmed)
			return ok
		}
	case Status_Paid:
		{
			_, ok := other.Get_().(Status_Paid)
			return ok
		}
	case Status_Shipped:
		{
			_, ok := other.Get_().(Status_Shipped)
			return ok
		}
	case Status_Cancelled:
		{
			_, ok := other.Get_().(Status_Cancelled)
			return ok
		}
	default:
		{
			return false // unexpected
		}
	}
}

func (_this Status) EqualsGeneric(other interface{}) bool {
	typed, ok := other.(Status)
	return ok && _this.Equals(typed)
}

func Type_Status_() _dafny.TypeDescriptor {
	return type_Status_{}
}

type type_Status_ struct {
}

func (_this type_Status_) Default() interface{} {
	return Companion_Status_.Default()
}

func (_this type_Status_) String() string {
	return "OrderRules.Status"
}
func (_this Status) ParentTraits_() []*_dafny.TraitID {
	return [](*_dafny.TraitID){}
}

var _ _dafny.TraitOffspring = Status{}

// End of datatype Status

// Definition of datatype Op
type Op struct {
	Data_Op_
}

func (_this Op) Get_() Data_Op_ {
	return _this.Data_Op_
}

type Data_Op_ interface {
	isOp()
}

type CompanionStruct_Op_ struct {
}

var Companion_Op_ = CompanionStruct_Op_{}

type Op_SetAwaitingValidation struct {
}

func (Op_SetAwaitingValidation) isOp() {}

func (CompanionStruct_Op_) Create_SetAwaitingValidation_() Op {
	return Op{Op_SetAwaitingValidation{}}
}

func (_this Op) Is_SetAwaitingValidation() bool {
	_, ok := _this.Get_().(Op_SetAwaitingValidation)
	return ok
}

type Op_SetStockConfirmed struct {
}

func (Op_SetStockConfirmed) isOp() {}

func (CompanionStruct_Op_) Create_SetStockConfirmed_() Op {
	return Op{Op_SetStockConfirmed{}}
}

func (_this Op) Is_SetStockConfirmed() bool {
	_, ok := _this.Get_().(Op_SetStockConfirmed)
	return ok
}

type Op_SetPaid struct {
}

func (Op_SetPaid) isOp() {}

func (CompanionStruct_Op_) Create_SetPaid_() Op {
	return Op{Op_SetPaid{}}
}

func (_this Op) Is_SetPaid() bool {
	_, ok := _this.Get_().(Op_SetPaid)
	return ok
}

type Op_SetShipped struct {
}

func (Op_SetShipped) isOp() {}

func (CompanionStruct_Op_) Create_SetShipped_() Op {
	return Op{Op_SetShipped{}}
}

func (_this Op) Is_SetShipped() bool {
	_, ok := _this.Get_().(Op_SetShipped)
	return ok
}

type Op_SetCancelled struct {
}

func (Op_SetCancelled) isOp() {}

func (CompanionStruct_Op_) Create_SetCancelled_() Op {
	return Op{Op_SetCancelled{}}
}

func (_this Op) Is_SetCancelled() bool {
	_, ok := _this.Get_().(Op_SetCancelled)
	return ok
}

type Op_SetCancelledStockRejected struct {
}

func (Op_SetCancelledStockRejected) isOp() {}

func (CompanionStruct_Op_) Create_SetCancelledStockRejected_() Op {
	return Op{Op_SetCancelledStockRejected{}}
}

func (_this Op) Is_SetCancelledStockRejected() bool {
	_, ok := _this.Get_().(Op_SetCancelledStockRejected)
	return ok
}

func (CompanionStruct_Op_) Default() Op {
	return Companion_Op_.Create_SetAwaitingValidation_()
}

func (_ CompanionStruct_Op_) AllSingletonConstructors() _dafny.Iterator {
	i := -1
	return func() (interface{}, bool) {
		i++
		switch i {
		case 0:
			return Companion_Op_.Create_SetAwaitingValidation_(), true
		case 1:
			return Companion_Op_.Create_SetStockConfirmed_(), true
		case 2:
			return Companion_Op_.Create_SetPaid_(), true
		case 3:
			return Companion_Op_.Create_SetShipped_(), true
		case 4:
			return Companion_Op_.Create_SetCancelled_(), true
		case 5:
			return Companion_Op_.Create_SetCancelledStockRejected_(), true
		default:
			return Op{}, false
		}
	}
}

func (_this Op) String() string {
	switch _this.Get_().(type) {
	case nil:
		return "null"
	case Op_SetAwaitingValidation:
		{
			return "OrderRules.Op.SetAwaitingValidation"
		}
	case Op_SetStockConfirmed:
		{
			return "OrderRules.Op.SetStockConfirmed"
		}
	case Op_SetPaid:
		{
			return "OrderRules.Op.SetPaid"
		}
	case Op_SetShipped:
		{
			return "OrderRules.Op.SetShipped"
		}
	case Op_SetCancelled:
		{
			return "OrderRules.Op.SetCancelled"
		}
	case Op_SetCancelledStockRejected:
		{
			return "OrderRules.Op.SetCancelledStockRejected"
		}
	default:
		{
			return "<unexpected>"
		}
	}
}

func (_this Op) Equals(other Op) bool {
	switch _this.Get_().(type) {
	case Op_SetAwaitingValidation:
		{
			_, ok := other.Get_().(Op_SetAwaitingValidation)
			return ok
		}
	case Op_SetStockConfirmed:
		{
			_, ok := other.Get_().(Op_SetStockConfirmed)
			return ok
		}
	case Op_SetPaid:
		{
			_, ok := other.Get_().(Op_SetPaid)
			return ok
		}
	case Op_SetShipped:
		{
			_, ok := other.Get_().(Op_SetShipped)
			return ok
		}
	case Op_SetCancelled:
		{
			_, ok := other.Get_().(Op_SetCancelled)
			return ok
		}
	case Op_SetCancelledStockRejected:
		{
			_, ok := other.Get_().(Op_SetCancelledStockRejected)
			return ok
		}
	default:
		{
			return false // unexpected
		}
	}
}

func (_this Op) EqualsGeneric(other interface{}) bool {
	typed, ok := other.(Op)
	return ok && _this.Equals(typed)
}

func Type_Op_() _dafny.TypeDescriptor {
	return type_Op_{}
}

type type_Op_ struct {
}

func (_this type_Op_) Default() interface{} {
	return Companion_Op_.Default()
}

func (_this type_Op_) String() string {
	return "OrderRules.Op"
}
func (_this Op) ParentTraits_() []*_dafny.TraitID {
	return [](*_dafny.TraitID){}
}

var _ _dafny.TraitOffspring = Op{}

// End of datatype Op

// Definition of datatype Item
type Item struct {
	Data_Item_
}

func (_this Item) Get_() Data_Item_ {
	return _this.Data_Item_
}

type Data_Item_ interface {
	isItem()
}

type CompanionStruct_Item_ struct {
}

var Companion_Item_ = CompanionStruct_Item_{}

type Item_Item struct {
	ProductId _dafny.Int
	UnitPrice _dafny.Int
	Discount  _dafny.Int
	Units     _dafny.Int
}

func (Item_Item) isItem() {}

func (CompanionStruct_Item_) Create_Item_(ProductId _dafny.Int, UnitPrice _dafny.Int, Discount _dafny.Int, Units _dafny.Int) Item {
	return Item{Item_Item{ProductId, UnitPrice, Discount, Units}}
}

func (_this Item) Is_Item() bool {
	_, ok := _this.Get_().(Item_Item)
	return ok
}

func (CompanionStruct_Item_) Default() Item {
	return Companion_Item_.Create_Item_(_dafny.Zero, _dafny.Zero, _dafny.Zero, _dafny.Zero)
}

func (_this Item) Dtor_productId() _dafny.Int {
	return _this.Get_().(Item_Item).ProductId
}

func (_this Item) Dtor_unitPrice() _dafny.Int {
	return _this.Get_().(Item_Item).UnitPrice
}

func (_this Item) Dtor_discount() _dafny.Int {
	return _this.Get_().(Item_Item).Discount
}

func (_this Item) Dtor_units() _dafny.Int {
	return _this.Get_().(Item_Item).Units
}

func (_this Item) String() string {
	switch data := _this.Get_().(type) {
	case nil:
		return "null"
	case Item_Item:
		{
			return "OrderRules.Item.Item" + "(" + _dafny.String(data.ProductId) + ", " + _dafny.String(data.UnitPrice) + ", " + _dafny.String(data.Discount) + ", " + _dafny.String(data.Units) + ")"
		}
	default:
		{
			return "<unexpected>"
		}
	}
}

func (_this Item) Equals(other Item) bool {
	switch data1 := _this.Get_().(type) {
	case Item_Item:
		{
			data2, ok := other.Get_().(Item_Item)
			return ok && data1.ProductId.Cmp(data2.ProductId) == 0 && data1.UnitPrice.Cmp(data2.UnitPrice) == 0 && data1.Discount.Cmp(data2.Discount) == 0 && data1.Units.Cmp(data2.Units) == 0
		}
	default:
		{
			return false // unexpected
		}
	}
}

func (_this Item) EqualsGeneric(other interface{}) bool {
	typed, ok := other.(Item)
	return ok && _this.Equals(typed)
}

func Type_Item_() _dafny.TypeDescriptor {
	return type_Item_{}
}

type type_Item_ struct {
}

func (_this type_Item_) Default() interface{} {
	return Companion_Item_.Default()
}

func (_this type_Item_) String() string {
	return "OrderRules.Item"
}
func (_this Item) ParentTraits_() []*_dafny.TraitID {
	return [](*_dafny.TraitID){}
}

var _ _dafny.TraitOffspring = Item{}

// End of datatype Item

// Definition of datatype AddCall
type AddCall struct {
	Data_AddCall_
}

func (_this AddCall) Get_() Data_AddCall_ {
	return _this.Data_AddCall_
}

type Data_AddCall_ interface {
	isAddCall()
}

type CompanionStruct_AddCall_ struct {
}

var Companion_AddCall_ = CompanionStruct_AddCall_{}

type AddCall_AddCall struct {
	Pid   _dafny.Int
	Price _dafny.Int
	Disc  _dafny.Int
	Units _dafny.Int
}

func (AddCall_AddCall) isAddCall() {}

func (CompanionStruct_AddCall_) Create_AddCall_(Pid _dafny.Int, Price _dafny.Int, Disc _dafny.Int, Units _dafny.Int) AddCall {
	return AddCall{AddCall_AddCall{Pid, Price, Disc, Units}}
}

func (_this AddCall) Is_AddCall() bool {
	_, ok := _this.Get_().(AddCall_AddCall)
	return ok
}

func (CompanionStruct_AddCall_) Default() AddCall {
	return Companion_AddCall_.Create_AddCall_(_dafny.Zero, _dafny.Zero, _dafny.Zero, _dafny.Zero)
}

func (_this AddCall) Dtor_pid() _dafny.Int {
	return _this.Get_().(AddCall_AddCall).Pid
}

func (_this AddCall) Dtor_price() _dafny.Int {
	return _this.Get_().(AddCall_AddCall).Price
}

func (_this AddCall) Dtor_disc() _dafny.Int {
	return _this.Get_().(AddCall_AddCall).Disc
}

func (_this AddCall) Dtor_units() _dafny.Int {
	return _this.Get_().(AddCall_AddCall).Units
}

func (_this AddCall) String() string {
	switch data := _this.Get_().(type) {
	case nil:
		return "null"
	case AddCall_AddCall:
		{
			return "OrderRules.AddCall.AddCall" + "(" + _dafny.String(data.Pid) + ", " + _dafny.String(data.Price) + ", " + _dafny.String(data.Disc) + ", " + _dafny.String(data.Units) + ")"
		}
	default:
		{
			return "<unexpected>"
		}
	}
}

func (_this AddCall) Equals(other AddCall) bool {
	switch data1 := _this.Get_().(type) {
	case AddCall_AddCall:
		{
			data2, ok := other.Get_().(AddCall_AddCall)
			return ok && data1.Pid.Cmp(data2.Pid) == 0 && data1.Price.Cmp(data2.Price) == 0 && data1.Disc.Cmp(data2.Disc) == 0 && data1.Units.Cmp(data2.Units) == 0
		}
	default:
		{
			return false // unexpected
		}
	}
}

func (_this AddCall) EqualsGeneric(other interface{}) bool {
	typed, ok := other.(AddCall)
	return ok && _this.Equals(typed)
}

func Type_AddCall_() _dafny.TypeDescriptor {
	return type_AddCall_{}
}

type type_AddCall_ struct {
}

func (_this type_AddCall_) Default() interface{} {
	return Companion_AddCall_.Default()
}

func (_this type_AddCall_) String() string {
	return "OrderRules.AddCall"
}
func (_this AddCall) ParentTraits_() []*_dafny.TraitID {
	return [](*_dafny.TraitID){}
}

var _ _dafny.TraitOffspring = AddCall{}

// End of datatype AddCall
