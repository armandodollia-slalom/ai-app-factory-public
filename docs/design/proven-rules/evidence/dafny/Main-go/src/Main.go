// Dafny program Main.dfy compiled into Go
package main

import (
	m_OrderRules "OrderRules"
	m_RunMain "RunMain"
	m__System "System_"
	_dafny "dafny"
	os "os"
)

var _ = os.Args
var _ _dafny.Dummy__
var _ m__System.Dummy__
var _ m_OrderRules.Dummy__
var _ m_RunMain.Dummy__

func main() {
	defer _dafny.CatchHalt()
	m_RunMain.Companion_Default___.Main(_dafny.UnicodeFromMainArguments(os.Args))
}
