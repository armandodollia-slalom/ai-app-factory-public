// Package RunMain
// Dafny module RunMain compiled into Go

package RunMain

import (
	m_OrderRules "OrderRules"
	m__System "System_"
	_dafny "dafny"
	os "os"
)

var _ = os.Args
var _ _dafny.Dummy__
var _ m__System.Dummy__
var _ m_OrderRules.Dummy__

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
	return "RunMain.Default__"
}
func (_this *Default__) ParentTraits_() []*_dafny.TraitID {
	return [](*_dafny.TraitID){}
}

var _ _dafny.TraitOffspring = &Default__{}

func (_static *CompanionStruct_Default___) Main(__noArgsParameter _dafny.Sequence) {
	var _0_ops _dafny.Sequence
	_ = _0_ops
	_0_ops = _dafny.SeqOf(m_OrderRules.Companion_Op_.Create_SetAwaitingValidation_(), m_OrderRules.Companion_Op_.Create_SetStockConfirmed_(), m_OrderRules.Companion_Op_.Create_SetPaid_(), m_OrderRules.Companion_Op_.Create_SetShipped_(), m_OrderRules.Companion_Op_.Create_SetCancelled_())
	var _1_s m_OrderRules.Status
	_ = _1_s
	_1_s = m_OrderRules.Companion_Status_.Create_Submitted_()
	var _2_i _dafny.Int
	_ = _2_i
	_2_i = _dafny.Zero
	for (_2_i).Cmp(_dafny.IntOfUint32((_0_ops).Cardinality())) < 0 {
		var _3_r _dafny.Tuple
		_ = _3_r
		_3_r = m_OrderRules.Companion_Default___.Step(_1_s, (_0_ops).Select((_2_i).Uint32()).(m_OrderRules.Op))
		_dafny.Print((*(_3_r).IndexInt(0)).(m_OrderRules.Status))
		_dafny.Print(_dafny.UnicodeSeqOfUtf8Bytes(":").VerbatimString(false))
		_dafny.Print((*(_3_r).IndexInt(1)).(bool))
		_dafny.Print(_dafny.UnicodeSeqOfUtf8Bytes(" ").VerbatimString(false))
		_1_s = (*(_3_r).IndexInt(0)).(m_OrderRules.Status)
		_2_i = (_2_i).Plus(_dafny.One)
	}
	_dafny.Print(_dafny.UnicodeSeqOfUtf8Bytes("\n").VerbatimString(false))
	var _4_items _dafny.Sequence
	_ = _4_items
	_4_items = (*(m_OrderRules.Companion_Default___.AddItem(_dafny.SeqOf(), _dafny.One, _dafny.IntOfInt64(-1), _dafny.IntOfInt64(-1), _dafny.One)).IndexInt(0)).(_dafny.Sequence)
	_dafny.Print(_dafny.UnicodeSeqOfUtf8Bytes("total ").VerbatimString(false))
	_dafny.Print(m_OrderRules.Companion_Default___.Total(_4_items))
	_dafny.Print(_dafny.UnicodeSeqOfUtf8Bytes("\n").VerbatimString(false))
}

// End of class Default__
