// What Go's own parser and type checker read in Go files (council round 3, the owner's ruling: the gate's cheat and
// refusal checks read the language's parse, not a pattern). Built and run by the rule gate with the runner's Go; it
// parses and type-checks only, never builds or runs the files.
//
//	gofacts verified <target.go> <file.go>...   the target type-checked with the other files of its package (the
//	                                            rule's statement, proofs and check, as Gobra reads them)
//	gofacts refs <pkg,...> <file.go>...         each file parsed alone; the uses of the packages listed
//	gofacts surface <verified.go> <field,...> <file.go>...
//	                                            the packages of the files that import the verified file's package
//	                                            (at any depth), and its own, type-checked: what outside the verified
//	                                            file could write a guarded field (surface.go)
//
// Prints JSON. verified: { error, defined, funcs, loops, bodyless, foreign }: `defined` every place in the target whose
// type is a defined integer type (Gobra's --overflow checks the built-in ones only), `funcs` and `loops` the lines of its
// functions and loops, `bodyless` its functions declared without a body (implemented elsewhere: assembly, a linked
// symbol; Gobra assumes their contract), `foreign` what in it reaches code Go does not compile from it (import "C", a
// //go: directive other than //go:build: { name, line }). refs: a list of { file, error, reflective }: each use of a listed package (reflect, unsafe), however imported
// ({ name, line, col, receiver }: col in bytes, 1-based; `receiver` the first argument of the call, { name, line, col }
// of its last name, or null), and each //go:linkname directive.
package main

import (
	"encoding/json"
	"go/ast"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"os"
	"strconv"
	"strings"
)

type place struct {
	Name     string `json:"name"`
	Line     int    `json:"line"`
	Col      int    `json:"col"`
	Receiver *place `json:"receiver"`
}

func main() {
	out := json.NewEncoder(os.Stdout)
	if len(os.Args) < 3 {
		os.Exit(2)
	}
	if os.Args[1] == "verified" {
		_ = out.Encode(verified(os.Args[2], os.Args[3:]))
		return
	}
	if os.Args[1] == "surface" {
		_ = out.Encode(surface(os.Args[2], strings.Split(os.Args[3], ","), os.Args[4:]))
		return
	}
	for _, p := range strings.Split(os.Args[2], ",") {
		watched[p] = true
	}
	var all []map[string]any
	for _, f := range os.Args[3:] {
		all = append(all, refs(f))
	}
	_ = out.Encode(all)
}

func verified(target string, others []string) map[string]any {
	fset := token.NewFileSet()
	var files []*ast.File
	var main *ast.File
	for _, f := range append([]string{target}, others...) {
		file, err := parser.ParseFile(fset, f, nil, parser.ParseComments)
		if err != nil {
			return map[string]any{"error": err.Error()}
		}
		if f == target {
			main = file
		}
		files = append(files, file)
	}
	info := &types.Info{Types: map[ast.Expr]types.TypeAndValue{}, Defs: map[*ast.Ident]types.Object{}, Uses: map[*ast.Ident]types.Object{}}
	// Gobra's ghost code lives in comments, so a variable or import only it uses is "not used" to Go: that error alone is
	// no error here; any other fails closed.
	var errs []string
	conf := types.Config{Importer: importer.ForCompiler(fset, "source", nil), Error: func(err error) {
		if !strings.Contains(err.Error(), "declared and not used") && !strings.Contains(err.Error(), "imported and not used") {
			errs = append(errs, err.Error())
		}
	}}
	_, _ = conf.Check("verified", fset, files, info)
	if len(errs) > 0 {
		return map[string]any{"error": strings.Join(errs, "; ")}
	}
	inTarget := func(p token.Pos) bool { return fset.File(p) == fset.File(main.Pos()) }
	var defined []place
	add := func(p token.Pos, t types.Type) {
		if named, ok := types.Unalias(t).(*types.Named); ok {
			if basic, ok := named.Underlying().(*types.Basic); ok && basic.Info()&types.IsInteger != 0 && inTarget(p) {
				at := fset.Position(p)
				defined = append(defined, place{Name: named.Obj().Name(), Line: at.Line, Col: at.Column})
			}
		}
	}
	for expr, tv := range info.Types {
		add(expr.Pos(), tv.Type)
	}
	for id, obj := range info.Defs {
		if obj != nil {
			add(id.Pos(), obj.Type())
		}
	}
	funcs, loops, bodyless := shapes(fset, main)
	return map[string]any{"defined": defined, "funcs": funcs, "loops": loops, "bodyless": bodyless, "foreign": foreign(fset, main)}
}

// The lines of a file's functions and loops, and of its functions without a body.
func shapes(fset *token.FileSet, file *ast.File) (funcs, loops, bodyless []int) {
	funcs, loops, bodyless = []int{}, []int{}, []int{}
	ast.Inspect(file, func(n ast.Node) bool {
		line := 0
		if n != nil {
			line = fset.Position(n.Pos()).Line
		}
		switch v := n.(type) {
		case *ast.FuncDecl:
			funcs = append(funcs, line)
			if v.Body == nil {
				bodyless = append(bodyless, line)
			}
		case *ast.FuncLit:
			funcs = append(funcs, line)
		case *ast.ForStmt, *ast.RangeStmt:
			loops = append(loops, line)
		}
		return true
	})
	return funcs, loops, bodyless
}

// What in a file reaches code Go does not compile from it: import "C" (cgo) and //go: directives but //go:build.
func foreign(fset *token.FileSet, file *ast.File) []place {
	found := []place{}
	for _, imp := range file.Imports {
		if p, _ := strconv.Unquote(imp.Path.Value); p == "C" {
			found = append(found, place{Name: `import "C"`, Line: fset.Position(imp.Pos()).Line})
		}
	}
	for _, group := range file.Comments {
		for _, c := range group.List {
			if strings.HasPrefix(c.Text, "//go:") && !strings.HasPrefix(c.Text, "//go:build") {
				found = append(found, place{Name: strings.Fields(c.Text)[0], Line: fset.Position(c.Pos()).Line})
			}
		}
	}
	return found
}

var watched = map[string]bool{}

func refs(path string) map[string]any {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, path, nil, parser.ParseComments)
	if err != nil {
		return map[string]any{"file": path, "error": err.Error()}
	}
	names := map[string]string{}
	found := []place{}
	for _, imp := range file.Imports {
		p, _ := strconv.Unquote(imp.Path.Value)
		if !watched[p] {
			continue
		}
		name := p
		if imp.Name != nil {
			name = imp.Name.Name
		}
		if name == "." || name == "_" {
			at := fset.Position(imp.Pos())
			found = append(found, place{Name: p + " imported as " + name, Line: at.Line, Col: at.Column})
			continue
		}
		names[name] = p
	}
	for _, group := range file.Comments {
		for _, c := range group.List {
			if strings.HasPrefix(c.Text, "//go:linkname") {
				at := fset.Position(c.Pos())
				found = append(found, place{Name: "//go:linkname", Line: at.Line, Col: at.Column})
			}
		}
	}
	calls := map[*ast.SelectorExpr]*ast.CallExpr{}
	ast.Inspect(file, func(n ast.Node) bool {
		if call, ok := n.(*ast.CallExpr); ok {
			if sel, ok := call.Fun.(*ast.SelectorExpr); ok {
				calls[sel] = call
			}
		}
		return true
	})
	ast.Inspect(file, func(n ast.Node) bool {
		sel, ok := n.(*ast.SelectorExpr)
		if !ok {
			return true
		}
		pkg, ok := sel.X.(*ast.Ident)
		if !ok || names[pkg.Name] == "" || pkg.Obj != nil {
			return true
		}
		at := fset.Position(sel.Pos())
		ref := place{Name: names[pkg.Name] + "." + sel.Sel.Name, Line: at.Line, Col: at.Column}
		if call := calls[sel]; call != nil && len(call.Args) > 0 {
			ref.Receiver = lastName(fset, call.Args[0])
		}
		found = append(found, ref)
		return true
	})
	return map[string]any{"file": path, "reflective": found}
}

// The last name of a receiver expression (x, &x, a.b.x) and where it starts, or nil.
func lastName(fset *token.FileSet, e ast.Expr) *place {
	switch v := e.(type) {
	case *ast.UnaryExpr:
		return lastName(fset, v.X)
	case *ast.ParenExpr:
		return lastName(fset, v.X)
	case *ast.Ident:
		at := fset.Position(v.Pos())
		return &place{Name: v.Name, Line: at.Line, Col: at.Column}
	case *ast.SelectorExpr:
		at := fset.Position(v.Sel.Pos())
		return &place{Name: v.Sel.Name, Line: at.Line, Col: at.Column}
	}
	return nil
}
