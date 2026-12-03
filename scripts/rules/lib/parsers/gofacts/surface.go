// The Go surface check's own reading (council round 4, the owner's ruling on R4-2): outside the verified file, code
// may only read the guarded state, provably. In the packages that can reach the guarded type (the verified file's own
// package and every package importing it, at any depth), type-checked with go/types, each of these is a write the
// language server cannot place, and fails:
//   - the address of a guarded field (&o.Status: `*p = 0`, fmt.Sscan(&o.Status))
//
// and, judged by type transitively (the owner's ruling, round 5: a type contains the guarded one when it is it, or a
// struct, array, slice or map holding one, at any depth; a pointer is followed only where it escapes):
//   - an assignment (not `:=`) or a range assignment to a value whose type contains it (*o = *other, *b = other with
//     b a *Box{O Order}, a whole element of a slice of them)
//   - a composite literal whose type contains it (Order{0}, Box{O: o}: a value the verified code never built)
//   - a pointer to, or a slice or map of, what contains it passed to a function the verified package does not declare
//     (json.Unmarshal(b, o), json.Unmarshal(b, &box), and copy() or append(), whose arguments are slices)
//
// A package that does not type-check fails closed, but the verified one: its verifier type-checks it with the rule's
// statement (whose declarations it may use), and this check reads only its types. Prints a list of { file, line, col,
// name } (col in bytes, 1-based) and { file, error } (a package that does not type-check, named by its first file).
package main

import (
	"go/ast"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

type finding struct {
	File  string `json:"file"`
	Line  int    `json:"line"`
	Col   int    `json:"col"`
	Name  string `json:"name"`
	Error string `json:"error,omitempty"`
}

// The module's path and root folder above `dir` (its go.mod), or "".
func moduleOf(dir string) (string, string) {
	for d := dir; ; d = filepath.Dir(d) {
		if data, err := os.ReadFile(filepath.Join(d, "go.mod")); err == nil {
			for _, line := range strings.Split(string(data), "\n") {
				if f := strings.Fields(line); len(f) == 2 && f[0] == "module" {
					return strings.Trim(f[1], `"`), d
				}
			}
			return "", d
		}
		if filepath.Dir(d) == d {
			return "", ""
		}
	}
}

func surface(target string, fields []string, files []string) []finding {
	target, _ = filepath.Abs(target)
	fset := token.NewFileSet()
	byDir := map[string][]*ast.File{}
	names := map[*ast.File]string{}
	seen := map[string]bool{}
	for _, f := range append([]string{target}, files...) {
		abs, _ := filepath.Abs(f)
		if seen[abs] {
			continue
		}
		seen[abs] = true
		file, err := parser.ParseFile(fset, abs, nil, parser.ParseComments)
		if err != nil {
			return []finding{{File: f, Error: err.Error()}}
		}
		names[file] = abs
		byDir[filepath.Dir(abs)] = append(byDir[filepath.Dir(abs)], file)
	}
	mod, root := moduleOf(filepath.Dir(target))
	pathOf := func(dir string) string {
		rel, err := filepath.Rel(root, dir)
		if err != nil || mod == "" {
			return dir
		}
		return strings.TrimSuffix(mod+"/"+filepath.ToSlash(rel), "/.")
	}
	verifiedPkg := pathOf(filepath.Dir(target))
	scope := reaching(byDir, pathOf, verifiedPkg)
	dirOf := map[string]string{}
	for dir := range byDir {
		dirOf[pathOf(dir)] = dir
	}
	m := &modImporter{fset: fset, byDir: byDir, dirOf: dirOf, std: importer.ForCompiler(fset, "source", nil), done: map[string]*checked{}, lenient: verifiedPkg}
	guarded := map[string]bool{}
	dirs := make([]string, 0, len(scope))
	for d := range scope {
		dirs = append(dirs, d)
	}
	sort.Strings(dirs)
	verified := m.check(verifiedPkg)
	markGuarded(verified.pkg, fset, target, fields, guarded)
	out := []finding{}
	for _, dir := range dirs {
		c := m.check(pathOf(dir))
		if c.err != "" {
			// A package that does not type-check fails closed, named by its first file; the others are still read.
			out = append(out, finding{File: names[byDir[dir][0]], Error: c.err})
			continue
		}
		for _, file := range byDir[dir] {
			if names[file] != target {
				out = append(out, writes(fset, file, names[file], c.info, guarded, fields, verifiedPkg)...)
			}
		}
	}
	return out
}

// A package type-checked once: its types, what its names resolve to, or why it does not check.
type checked struct {
	pkg  *types.Package
	info *types.Info
	err  string
}

// The importer of the surface check: the module's own packages type-checked from the files read (by import path), the
// standard library from its source.
type modImporter struct {
	fset  *token.FileSet
	byDir map[string][]*ast.File
	dirOf map[string]string
	std   types.Importer
	done  map[string]*checked
	// The verified package, whose type errors are its verifier's to judge.
	lenient string
}

func (m *modImporter) Import(path string) (*types.Package, error) {
	if _, own := m.dirOf[path]; !own {
		return m.std.Import(path)
	}
	c := m.check(path)
	if c.err != "" {
		return nil, &importError{c.err}
	}
	return c.pkg, nil
}

type importError struct{ msg string }

func (e *importError) Error() string { return e.msg }

func (m *modImporter) check(path string) *checked {
	if c, ok := m.done[path]; ok {
		return c
	}
	c := &checked{info: &types.Info{Types: map[ast.Expr]types.TypeAndValue{}, Uses: map[*ast.Ident]types.Object{}, Selections: map[*ast.SelectorExpr]*types.Selection{}}}
	m.done[path] = c
	var errs []string
	conf := types.Config{Importer: m, Error: func(err error) {
		// Gobra's ghost code lives in comments: a name only it uses is "not used" to Go.
		if !strings.Contains(err.Error(), "declared and not used") && !strings.Contains(err.Error(), "imported and not used") {
			errs = append(errs, err.Error())
		}
	}}
	c.pkg, _ = conf.Check(path, m.fset, m.byDir[m.dirOf[path]], c.info)
	if path != m.lenient {
		c.err = strings.Join(errs, "; ")
	}
	return c
}

// The folders whose package is the verified one or imports it, at any depth.
func reaching(byDir map[string][]*ast.File, pathOf func(string) string, verifiedPkg string) map[string]bool {
	imports := map[string][]string{}
	for dir, files := range byDir {
		for _, f := range files {
			for _, imp := range f.Imports {
				p, _ := strconv.Unquote(imp.Path.Value)
				imports[dir] = append(imports[dir], p)
			}
		}
	}
	scope := map[string]bool{}
	for grew := true; grew; {
		grew = false
		for dir := range byDir {
			if scope[dir] {
				continue
			}
			in := pathOf(dir) == verifiedPkg
			for _, p := range imports[dir] {
				for other := range scope {
					in = in || p == pathOf(other)
				}
			}
			if in {
				scope[dir], grew = true, true
			}
		}
	}
	return scope
}

// The named types the verified file declares with a guarded field, as "<package path>.<name>".
func markGuarded(pkg *types.Package, fset *token.FileSet, target string, fields []string, guarded map[string]bool) {
	if pkg == nil {
		return
	}
	for _, name := range pkg.Scope().Names() {
		obj, ok := pkg.Scope().Lookup(name).(*types.TypeName)
		if !ok || fset.Position(obj.Pos()).Filename != target {
			continue
		}
		if st, ok := obj.Type().Underlying().(*types.Struct); ok {
			for i := 0; i < st.NumFields(); i++ {
				for _, f := range fields {
					if st.Field(i).Name() == f {
						guarded[pkg.Path()+"."+name] = true
					}
				}
			}
		}
	}
}

// Whether `t` is a guarded type (`pointer`: a pointer to one).
func isGuarded(t types.Type, guarded map[string]bool, pointer bool) bool {
	if t == nil {
		return false
	}
	if p, ok := t.Underlying().(*types.Pointer); ok && pointer {
		t = p.Elem()
	} else if pointer {
		return false
	}
	named, ok := types.Unalias(t).(*types.Named)
	return ok && named.Obj().Pkg() != nil && guarded[named.Obj().Pkg().Path()+"."+named.Obj().Name()]
}

// Whether a value of type `t` holds a guarded value: it is one, or a struct, array, slice or map holding one at any
// depth (`pointers`: through pointers too, for what escapes). `seen` breaks recursive types.
func contains(t types.Type, guarded map[string]bool, pointers bool, seen map[types.Type]bool) bool {
	if t == nil || seen[t] {
		return false
	}
	seen[t] = true
	if isGuarded(t, guarded, false) {
		return true
	}
	switch u := t.Underlying().(type) {
	case *types.Struct:
		for i := 0; i < u.NumFields(); i++ {
			if contains(u.Field(i).Type(), guarded, pointers, seen) {
				return true
			}
		}
	case *types.Array:
		return contains(u.Elem(), guarded, pointers, seen)
	case *types.Slice:
		return contains(u.Elem(), guarded, pointers, seen)
	case *types.Map:
		return contains(u.Key(), guarded, pointers, seen) || contains(u.Elem(), guarded, pointers, seen)
	case *types.Pointer:
		return pointers && contains(u.Elem(), guarded, pointers, seen)
	}
	return false
}

// Whether passing a value of type `t` lets the callee write a guarded value: a pointer, slice or map reaching one.
func escapes(t types.Type, guarded map[string]bool) bool {
	if t == nil {
		return false
	}
	switch t.Underlying().(type) {
	case *types.Pointer, *types.Slice, *types.Map:
		return contains(t, guarded, true, map[types.Type]bool{})
	}
	return false
}

func writes(fset *token.FileSet, file *ast.File, name string, info *types.Info, guarded map[string]bool, fields []string, verifiedPkg string) []finding {
	var out []finding
	add := func(n ast.Node, what string) {
		at := fset.Position(n.Pos())
		out = append(out, finding{File: name, Line: at.Line, Col: at.Column, Name: what})
	}
	isField := func(e ast.Expr) bool {
		sel, ok := ast.Unparen(e).(*ast.SelectorExpr)
		if !ok || info.Selections[sel] == nil || info.Selections[sel].Kind() != types.FieldVal {
			return false
		}
		for _, f := range fields {
			if sel.Sel.Name == f && (isGuarded(info.Selections[sel].Recv(), guarded, false) || isGuarded(info.Selections[sel].Recv(), guarded, true)) {
				return true
			}
		}
		return false
	}
	holds := func(e ast.Expr) bool { return contains(info.Types[e].Type, guarded, false, map[types.Type]bool{}) }
	ast.Inspect(file, func(n ast.Node) bool {
		for _, lhs := range assigned(n) {
			if holds(lhs) {
				add(lhs, "an assignment to a value that holds the guarded type")
			}
		}
		switch v := n.(type) {
		case *ast.UnaryExpr:
			if v.Op == token.AND && isField(v.X) {
				add(v, "the address of a guarded field")
			}
		case *ast.CompositeLit:
			if holds(v) {
				add(v, "a value that holds the guarded type built outside the verified file")
			}
		case *ast.CallExpr:
			for _, arg := range escaping(info, v, guarded, verifiedPkg) {
				add(arg, "a pointer to the guarded state passed to code outside the verified package")
			}
		}
		return true
	})
	return out
}

// The expressions a statement assigns to: an assignment's (not a declaration's, `:=`) and a range's with `=`.
func assigned(n ast.Node) []ast.Expr {
	switch v := n.(type) {
	case *ast.AssignStmt:
		if v.Tok != token.DEFINE {
			return v.Lhs
		}
	case *ast.RangeStmt:
		if v.Tok == token.ASSIGN {
			out := []ast.Expr{}
			for _, e := range []ast.Expr{v.Key, v.Value} {
				if e != nil {
					out = append(out, e)
				}
			}
			return out
		}
	}
	return nil
}

// The arguments of a call to code outside the verified package through which the callee could write a guarded value.
func escaping(info *types.Info, call *ast.CallExpr, guarded map[string]bool, verifiedPkg string) []ast.Expr {
	if declaredIn(info, call.Fun, verifiedPkg) {
		return nil
	}
	out := []ast.Expr{}
	for _, arg := range call.Args {
		if escapes(info.Types[arg].Type, guarded) {
			out = append(out, arg)
		}
	}
	return out
}

// Whether the function a call calls is declared in the verified package (a function, or a method of its types).
func declaredIn(info *types.Info, fun ast.Expr, verifiedPkg string) bool {
	var id *ast.Ident
	switch f := ast.Unparen(fun).(type) {
	case *ast.Ident:
		id = f
	case *ast.SelectorExpr:
		id = f.Sel
	}
	if id == nil {
		return false
	}
	obj, ok := info.Uses[id].(*types.Func)
	return ok && obj.Pkg() != nil && obj.Pkg().Path() == verifiedPkg
}
