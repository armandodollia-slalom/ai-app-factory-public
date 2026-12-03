"""What Python's own parser reads in a file (council round 3, the owner's ruling: the gate's cheat and refusal checks read
the language's parse, not a pattern). Run by the rule gate with a trusted Python (the Nagini toolchain's, else the
runner's); it parses only, never imports or runs the file. Names come out as Python reads them (NFKC).

Usage: python py_facts.py < request.json
The request: { "files": [paths], "rules": {...} } prints a JSON list, one object per file:
  { file, error }                                   when the file does not parse
  { file, encoding, defs, whiles, handlers, arithmetic, findings }
    defs       the functions in order: { name, line, refs } (the names their bodies use)
    whiles     the lines of `while` loops
    handlers   each `except`: { line, types } (types: the names it catches; [] for a bare except)
    arithmetic each operation whose meaning Nagini models otherwise than Python runs it (council round 4, R4-4):
               { line, op }: `//`, `%` and divmod by anything but a positive integer literal (Viper's division is
               Euclidean, Python's floors)
    bindings   where each name a `from ... import` names starts: [line, col] (a binding of the imported name, which
               reads it)
    findings   what the surface check refuses (the owner's rulings, rounds 5 and 6: Python enforces no type, so
               everything is judged by name): { rule, name, line, col }, `rule` one of
                 reserved      a store or delete of an attribute named in `reserved` (the guarded fields, every name the
                               verified module defines or imports, and the statement's), a getattr, setattr or delattr
                               naming one, or a class member named like a guarded field (`guarded`)
                 dynamic       a `named` function (getattr, setattr, ...) with a name that is not a literal, or one of
                               them taken as a value
                 dunder        a dunder attribute or name (`__path__`, `__spec__`: council round 8), or a string shaped like
                               a dunder name, but the `dunders` allowed; a
                               string holding one; a string piece that can build one where strings are built (a literal
                               starting or ending with `_` in `+`, `%`, `*`, an f-string or a `builders` method's call),
                               and a `spellers` name (chr: characters from numbers)
                 blanket       a name in `blanket` used as code (exec, eval, globals, ...)
                 import        an import outside the allowed modules (the standard-library ones `imports.attributes`
                               lists, the app's own modules, its declared dependencies), an attribute of a standard-
                               library module its entry does not allow, any such attribute stored or deleted, a
                               `readOnly` one used other than read in place (subscripted, compared, iterated), or such a
                               module taken as a value
                 interpreter   a frame or traceback attribute (`frames`: f_globals, tb_frame, ...)
                 subclass      a class based on a class the verified module defines or imports (`classes`) or on a
                               scalar, enum or numeric type (`scalars` and `enums`, however imported), a base that is no
                               name, an alias of such a type, and a class maker (`makers` and `enums`: type, a
                               metaclass, an enum type, each making a class from a dict of names), by the name a name or
                               an attribute ends in whatever module it comes from, used other than as a class
                               statement's metaclass= keyword, or, for type, other than called on one argument and
                               compared (`type(x) is int`)
                 lying         a class that defines a dunder method or attribute `defines` does not list (a comparison,
                               hash, conversion, copy or attribute hook: a value that lies about what it is)
                 writer-value  a name in `writers` (a verified function that writes the guarded state) used other than
                               as the function of a call
The request { "module": path, "guarded": [names], "contracts": [names], "statement": module, "values": [names] }
prints { defined, writers, classes, notFinal, unguarded, builtins } for the verified module: every name it defines,
imports or reads from outside itself (its functions, classes, module globals, class members, instance attributes, import
bindings, and the builtins it uses: `type`, `int`, which a store on the module would shadow), the functions and methods
that write a guarded name (an attribute or a module global), directly or by calling one that does, its classes, those
holding a guarded field that are not marked @final, each parameter its function does not annotate with a plain name or
does not check the exact type of at entry (a method's own first parameter: its class), after its docstring and its
contract calls (`contracts`: Requires, Ensures, Exsures, whose arguments read only what runs no code of another class),
and each place it binds a builtin's name or takes staticmethod or classmethod other than as a bare decorator.
"""
import ast
import builtins
import io
import json
import os
import re
import sys
import tokenize

# The operators whose right operand must be a positive integer literal.
BY_LITERAL = {ast.FloorDiv: '//', ast.Mod: '%'}


def chars(text, line, col_bytes):
    """A column in characters from Python's column in UTF-8 bytes."""
    lines = text.split('\n')
    if 1 <= line <= len(lines):
        return len(lines[line - 1].encode('utf-8')[:col_bytes].decode('utf-8', 'replace'))
    return col_bytes


def positive_literal(node):
    """Whether `node` is a positive integer literal (not a bool)."""
    return isinstance(node, ast.Constant) and type(node.value) is int and node.value > 0


def literal_name(node):
    """The string a name argument is, or None when it is not a literal."""
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


def is_dunder(name):
    return len(name) > 4 and name.startswith('__') and name.endswith('__')


def caught_types(node):
    """The names an `except` catches: [] for a bare one, '?' for one that is no plain name."""
    caught = node.type
    items = caught.elts if isinstance(caught, ast.Tuple) else ([caught] if caught is not None else [])
    return [n for n in (getattr(i, 'id', None) or getattr(i, 'attr', None) for i in items) if n] or ([] if caught is None else ['?'])


def requirement_names(root):
    """The import names of the dependencies the app declares (pyproject.toml, requirements*.txt), normalised."""
    if not root:
        return set()
    names = set()
    norm = lambda s: re.split(r'[\s<>=!~;\[(@,]', s.strip(), maxsplit=1)[0].lower().replace('-', '_').replace('.', '_')
    try:
        import tomllib
        with open(os.path.join(root, 'pyproject.toml'), 'rb') as f:
            project = tomllib.load(f)
        names |= {norm(d) for d in project.get('project', {}).get('dependencies', [])}
        names |= {norm(d) for d in project.get('tool', {}).get('poetry', {}).get('dependencies', {})}
    except (OSError, ImportError, ValueError):
        pass
    for entry in os.listdir(root) if os.path.isdir(root) else []:
        if re.fullmatch(r'requirements.*\.txt', entry):
            with open(os.path.join(root, entry), encoding='utf-8', errors='replace') as f:
                names |= {norm(line) for line in f if line.strip() and not line.lstrip().startswith(('#', '-'))}
    return {n for n in names if n}


def listed_roots(imports):
    """The top-level names of the standard-library modules the pack lists (`attributes` keys)."""
    return {k.split('.')[0] for k in imports.get('attributes', {})}


def stdlib_roots(imports):
    """The top-level names judged as the standard library: every one Python has, and the pack's."""
    return set(getattr(sys, 'stdlib_module_names', ())) | listed_roots(imports)


def allowed_imports(imports):
    """The module roots a file may import: the standard-library ones the pack lists and the verifier's contract library,
    the app's own (`own`, but those named like a standard-library module, which are judged as that module), its declared
    dependencies, and a native rule's own files (`ruleFiles`: its `code` and `spec`, which win over a standard-library
    name)."""
    own = {n for n in imports.get('own', []) if n not in stdlib_roots(imports)}
    return listed_roots(imports) | set(imports.get('contracts', [])) | own | requirement_names(imports.get('root')) | set(imports.get('ruleFiles', []))


def module_aliases(tree, is_module):
    """The names an import binds to a module: { name: module } (`import a.b` binds a; `import a.b as c` binds c; `from a
    import b` binds b when `a.b` is a module, `is_module`)."""
    out = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                out[alias.asname or alias.name.split('.')[0]] = alias.name if alias.asname else alias.name.split('.')[0]
        elif isinstance(node, ast.ImportFrom) and not node.level and node.module:
            for alias in node.names:
                if is_module(f'{node.module}.{alias.name}'):
                    out[alias.asname or alias.name] = f'{node.module}.{alias.name}'
    return out


def name_aliases(tree):
    """The names a `from ... import x as y` binds to another name: { y: x }."""
    return {a.asname: a.name for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) for a in n.names if a.asname}


DUNDER_SHAPE = re.compile(r'__\w+__')


class Facts:
    """One file's facts, collected node by node (each node type its own method, `on_<type>`)."""

    def __init__(self, text, rules, parents, tree, path=''):
        self.text, self.parents = text, parents
        sets = ['blanket', 'named', 'stores', 'probes', 'dunders', 'reserved', 'guarded', 'writers', 'frames', 'scalars', 'classes', 'defines', 'builders', 'spellers', 'makers']
        for name in sets:
            setattr(self, name, set(rules.get(name, [])))
        # The enum types are scalars no class may subclass and makers of a class from a dict of names, both.
        enums = set(rules.get('enums', []))
        self.scalars, self.makers = self.scalars | enums, self.makers | enums
        imports = rules.get('imports')
        self.allowed = allowed_imports(imports) if imports is not None else None
        self.attributes = (imports or {}).get('attributes', {})
        # Judged as the standard library: its names, but the rule's own files (`ruleFiles`: a native rule's `code`) and
        # the contract library.
        self.stdlib = (stdlib_roots(imports) - set(imports.get('ruleFiles', [])) - set(imports.get('contracts', []))) if imports is not None else set()
        self.aliases, self.renamed = module_aliases(tree, self.is_module), name_aliases(tree)
        self.whiles, self.handlers, self.arithmetic, self.findings = [], [], [], []

    def visit(self, node):
        handler = getattr(self, 'on_' + type(node).__name__, None)
        if handler:
            handler(node)

    def find(self, rule, name, node, col=None):
        col = node.col_offset if col is None else col
        self.findings.append({'rule': rule, 'name': name, 'line': node.lineno, 'col': chars(self.text, node.lineno, col)})

    def called(self, node):
        parent = self.parents.get(node)
        return isinstance(parent, ast.Call) and parent.func is node

    def is_module(self, name):
        """Whether `name` is a standard-library module the pack lists, or a package holding one."""
        return name in self.attributes or any(k.startswith(name + '.') for k in self.attributes)

    def judged(self, module):
        """Whether a module's attributes are judged: a standard-library one (the app's own are not)."""
        return module.split('.')[0] in self.stdlib

    def read_in_place(self, node):
        """Whether `node` is only read where it is: subscripted for a read, compared, or iterated."""
        parent = self.parents.get(node)
        if isinstance(parent, ast.Subscript) and parent.value is node:
            return isinstance(parent.ctx, ast.Load)
        return isinstance(parent, ast.Compare) or (isinstance(parent, (ast.For, ast.AsyncFor, ast.comprehension)) and parent.iter is node)

    def attribute_allowed(self, module, attr):
        return attr in self.attributes.get(module, {}).get('allow', [])

    def base_name(self, node):
        """The name a base or an aliased value names (its last attribute), through a `from ... import x as y`."""
        name = getattr(node, 'id', None) or getattr(node, 'attr', None) or getattr(getattr(node, 'value', None), 'id', None)
        return self.renamed.get(name, name)

    def building(self, node):
        """Whether a string literal is a piece of a string built at run time: an operand of `+`, `%` or `*`, a part of an
        f-string, or an argument or the receiver of a `builders` method (in a list, tuple or set too)."""
        parent = self.parents.get(node)
        if isinstance(parent, (ast.List, ast.Tuple, ast.Set, ast.keyword, ast.Starred)):
            node, parent = parent, self.parents.get(parent)
        if isinstance(parent, ast.BinOp) and isinstance(parent.op, (ast.Add, ast.Mod, ast.Mult)):
            return True
        if isinstance(parent, (ast.JoinedStr, ast.FormattedValue)):
            return True
        if isinstance(parent, ast.Attribute) and parent.value is node:
            return parent.attr in self.builders
        return isinstance(parent, ast.Call) and isinstance(parent.func, ast.Attribute) and parent.func.attr in self.builders

    def in_annotation(self, node):
        """Whether `node` is part of an annotation (a parameter's, a return's, an annotated assignment's)."""
        child, parent = node, self.parents.get(node)
        while parent is not None:
            if child is getattr(parent, 'annotation', None) or child is getattr(parent, 'returns', None):
                return True
            child, parent = parent, self.parents.get(parent)
        return False

    def made_class(self, node):
        """A class-making callable (`makers`: type, a metaclass, an enum type, each making a class from a dict of names,
        council round 8, R8-1 and SOL-33), judged by the name a name or an attribute ends in, through a `from ... import x
        as y`, whatever module it comes from (round 9, R9-CC-3: a maker an app module re-exported passed), used where
        maker_allowed does not allow it."""
        name = self.base_name(node)
        if name in self.makers and not self.maker_allowed(node, name):
            self.find('subclass', f'{name} used other than as a metaclass= keyword{" or compared as type(x)" if name == "type" else ""} (it makes a class from a dict of names)', node)

    def maker_allowed(self, node, name):
        """Where a class maker makes no class: an annotation, a class statement's metaclass= keyword, a class base the
        subclass rule refuses as a scalar (its finding alone), and type called on one argument and compared."""
        parent = self.parents.get(node)
        if self.in_annotation(node) or (isinstance(parent, ast.keyword) and parent.arg == 'metaclass' and isinstance(self.parents.get(parent), ast.ClassDef)):
            return True
        if isinstance(parent, ast.ClassDef) and node in parent.bases and name in self.scalars:
            return True
        call = parent if isinstance(parent, ast.Call) and parent.func is node else None
        return name == 'type' and call is not None and len(call.args) == 1 and not call.keywords and isinstance(self.parents.get(call), ast.Compare)

    def on_Name(self, node):
        if node.id in self.blanket:
            self.find('blanket', node.id, node)
        if is_dunder(node.id) and node.id not in self.dunders:
            self.find('dunder', node.id, node)
        self.made_class(node)
        if node.id in self.spellers:
            self.find('dunder', f'{node.id} (it spells any name from numbers)', node)
        if isinstance(node.ctx, ast.Load):
            self.name_read(node)

    def name_read(self, node):
        """A name read: a verified writer or an attribute function taken as a value, a standard-library module taken as one."""
        if not self.called(node):
            if node.id in self.writers:
                self.find('writer-value', node.id, node)
            if node.id in self.named:
                self.find('dynamic', node.id, node)
        module = self.aliases.get(node.id)
        parent = self.parents.get(node)
        if module and self.judged(module) and not (isinstance(parent, ast.Attribute) and parent.value is node):
            self.find('import', f'{module} taken as a value', node)

    def on_Attribute(self, node):
        col = node.end_col_offset - len(node.attr)
        if is_dunder(node.attr) and node.attr not in self.dunders:
            self.find('dunder', node.attr, node, col)
        if node.attr in self.reserved and isinstance(node.ctx, (ast.Store, ast.Del)):
            self.find('reserved', node.attr, node, col)
        if node.attr in self.writers and isinstance(node.ctx, ast.Load) and not self.called(node):
            self.find('writer-value', node.attr, node, col)
        if node.attr in self.frames:
            self.find('interpreter', node.attr, node, col)
        if node.attr in self.spellers:
            self.find('dunder', f'{node.attr} (it spells any name from numbers)', node, col)
        if isinstance(node.value, ast.Name) and node.value.id in self.aliases and self.judged(self.aliases[node.value.id]):
            self.module_chain(node, self.aliases[node.value.id], col)
        self.made_class(node)

    def module_chain(self, node, module, col):
        """A standard-library module's attribute, down a chain of its submodules (`os.path.join`): a submodule the pack
        lists is followed, or fails when taken as a value; the first attribute that is no submodule is judged."""
        while self.is_module(f'{module}.{node.attr}'):
            parent = self.parents.get(node)
            if not (isinstance(parent, ast.Attribute) and parent.value is node):
                self.find('import', f'{module}.{node.attr} taken as a value', node, col)
                return
            module, node = f'{module}.{node.attr}', parent
            col = node.end_col_offset - len(node.attr)
        self.module_attribute(node, module, node.attr, col)

    def module_attribute(self, node, module, attr, col):
        """An attribute of a standard-library module: one its entry allows, never stored or deleted, and a read-only one
        only read in place."""
        if not self.attribute_allowed(module, attr):
            self.find('import', f'{module}.{attr}', node, col)
        elif isinstance(getattr(node, 'ctx', None), (ast.Store, ast.Del)):
            self.find('import', f'{module}.{attr} written', node, col)
        elif attr in self.attributes.get(module, {}).get('readOnly', []) and not self.read_in_place(node):
            self.find('import', f'{module}.{attr} used other than read in place (written, called through or copied)', node, col)

    def on_Constant(self, node):
        value = node.value.decode('latin-1') if isinstance(node.value, bytes) else node.value
        if not isinstance(value, str) or isinstance(self.parents.get(node), ast.Expr):
            return
        if is_dunder(value) and value not in self.dunders:
            self.find('dunder', value, node)
        elif any(m not in self.dunders for m in DUNDER_SHAPE.findall(value)):
            self.find('dunder', f'a string holding {next(m for m in DUNDER_SHAPE.findall(value) if m not in self.dunders)}', node)
        elif value.startswith('_') or value.endswith('_'):
            if self.building(node):
                self.find('dunder', f'{value[:20]!r}, a piece of a name built at run time', node)

    def importable(self, node, name):
        """An import of `name`: a standard-library one only of a module the pack lists, any other by its root."""
        if self.allowed is None or not name:
            return
        if name.split('.')[0] not in self.allowed or (self.judged(name) and not self.is_module(name)):
            self.find('import', name, node)

    def on_Import(self, node):
        for alias in node.names:
            self.importable(node, alias.name)

    def on_ImportFrom(self, node):
        if node.level:
            return
        if not self.judged(node.module or ''):
            self.importable(node, node.module)
            return
        for alias in node.names:
            if self.is_module(f'{node.module}.{alias.name}'):
                continue
            # A star import is no attribute an allow-list names, so it fails here too.
            if not self.attribute_allowed(node.module, alias.name):
                self.find('import', f'{node.module}.{alias.name}', node)
            elif alias.name in self.attributes.get(node.module, {}).get('readOnly', []):
                self.find('import', f'{node.module}.{alias.name} copied to another name', node)

    def on_ClassDef(self, node):
        for base in node.bases:
            if not isinstance(base, (ast.Name, ast.Attribute, ast.Subscript)):
                self.find('subclass', 'a base that is no name', base)
        # A base or a metaclass naming a scalar, enum or numeric type, or a verified class, however imported.
        for base in node.bases + [k.value for k in node.keywords]:
            name = self.base_name(base)
            if name in self.scalars or name in self.classes:
                self.find('subclass', name, base)
        for member in node.body:
            names = [member.name] if isinstance(member, (ast.FunctionDef, ast.AsyncFunctionDef)) else [t.id for t in getattr(member, 'targets', [getattr(member, 'target', None)]) if isinstance(t, ast.Name)]
            for name in names:
                if name in self.guarded:
                    self.find('reserved', name, member)
                if is_dunder(name) and name not in self.defines:
                    self.find('lying', f'{node.name}.{name}', member)

    def on_Assign(self, node):
        self.aliased(node.value)

    def on_AnnAssign(self, node):
        if node.value is not None:
            self.aliased(node.value)

    def aliased(self, value):
        """A scalar, enum or numeric type or a verified class bound to another name."""
        name = self.base_name(value) if isinstance(value, (ast.Name, ast.Attribute)) else None
        if name in self.scalars or name in self.classes:
            self.find('subclass', f'{name} taken as an alias', value)

    def on_While(self, node):
        self.whiles.append(node.lineno)

    def on_ExceptHandler(self, node):
        self.handlers.append({'line': node.lineno, 'types': caught_types(node)})

    def operation(self, node, op, right):
        if type(op) in BY_LITERAL and not positive_literal(right):
            self.arithmetic.append({'line': node.lineno, 'op': BY_LITERAL[type(op)]})

    def on_BinOp(self, node):
        self.operation(node, node.op, node.right)

    def on_AugAssign(self, node):
        self.operation(node, node.op, node.value)

    def on_Call(self, node):
        name = getattr(node.func, 'id', None)
        if name == 'divmod' and not (len(node.args) == 2 and positive_literal(node.args[1])):
            self.arithmetic.append({'line': node.lineno, 'op': 'divmod'})
        if name in self.named and len(node.args) > 1:
            self.named_attribute(node, name, literal_name(node.args[1]))

    def named_attribute(self, node, function, attr):
        """getattr, setattr, delattr or hasattr naming an attribute by a string (a dunder string is refused as such)."""
        target = node.args[0]
        if attr is None:
            if function not in self.probes:
                self.find('dynamic', function, node)
        elif attr in self.reserved and function not in self.probes:
            self.find('reserved', attr, node)
        elif isinstance(target, ast.Name) and target.id in self.aliases and self.judged(self.aliases[target.id]):
            self.module_attribute(node, self.aliases[target.id], attr, node.col_offset)


def definitions(tree):
    """The module's and its classes' functions in order: { name, line, refs }."""
    defs = []
    for node in tree.body + [member for cls in ast.walk(tree) if isinstance(cls, ast.ClassDef) for member in cls.body]:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            refs = sorted({n.id for n in ast.walk(node) if isinstance(n, ast.Name)} | {n.attr for n in ast.walk(node) if isinstance(n, ast.Attribute)})
            defs.append({'name': node.name, 'line': node.lineno, 'refs': refs})
    return sorted(defs, key=lambda d: d['line'])


def read(path):
    """A file's text, encoding and tree, or {file, error} when it does not parse."""
    raw = open(path, 'rb').read()
    try:
        encoding = tokenize.detect_encoding(io.BytesIO(raw).readline)[0]
        text = raw.decode(encoding)
        return text, encoding, ast.parse(text, filename=path)
    except (SyntaxError, UnicodeDecodeError, LookupError, ValueError) as error:
        return {'file': path, 'error': str(error)}


def facts(path, rules):
    parsed = read(path)
    if isinstance(parsed, dict):
        return parsed
    text, encoding, tree = parsed
    parents = {child: parent for parent in ast.walk(tree) for child in ast.iter_child_nodes(parent)}
    seen = Facts(text, rules, parents, tree, path)
    for node in ast.walk(tree):
        seen.visit(node)
    bindings = [[a.lineno, chars(text, a.lineno, a.col_offset)] for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) for a in n.names]
    return {'file': path, 'encoding': encoding, 'defs': definitions(tree), 'whiles': seen.whiles, 'handlers': seen.handlers, 'arithmetic': seen.arithmetic, 'findings': seen.findings, 'bindings': bindings}


def stored(node):
    """The names a function body stores or deletes: attributes and module globals."""
    names = set()
    for n in ast.walk(node):
        if isinstance(n, ast.Attribute) and isinstance(n.ctx, (ast.Store, ast.Del)):
            names.add(n.attr)
        elif isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del)):
            names.add(n.id)
    return names


def calls(node):
    """The names a function body calls (a plain name or an attribute's)."""
    return {getattr(n.func, 'id', None) or getattr(n.func, 'attr', None) for n in ast.walk(node) if isinstance(n, ast.Call)}


def defined_names(tree):
    """Every name a module defines or imports (council round 6, R6-1): its functions and classes (at any depth), its
    import bindings and `global` names (name_bindings), the attributes it stores, and the names its module and class
    bodies assign."""
    defined = set()
    for node in ast.walk(tree):
        defined |= {name for name, how in name_bindings(node) if how in DEFINING}
        if isinstance(node, ast.Attribute) and isinstance(node.ctx, ast.Store):
            defined.add(node.attr)
    for node in tree.body + [m for c in ast.walk(tree) if isinstance(c, ast.ClassDef) for m in c.body]:
        for target in getattr(node, 'targets', [getattr(node, 'target', None)]):
            if isinstance(target, ast.Name):
                defined.add(target.id)
    return defined


# The bindings that define a name of the module wherever they are (defined_names), and those local to a function.
DEFINING = {'a function', 'a class', 'an import', 'a global'}
LOCAL = {'a parameter', 'a variable'}


def free_names(tree):
    """The names the module's code reads but binds nowhere itself (the builtins it uses: `type`, `int`, `Exception`):
    outside the module a store of one on it (`code.type = ...`) would shadow the builtin for its code."""
    bound = defined_names(tree)
    for f in (n for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda))):
        bound |= {name for n in ast.walk(f) for name, how in name_bindings(n) if how in LOCAL}
    return {n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)} - bound


def type_guard(stmt):
    """The (parameter, type) an `if type(p) is not T: raise ...` statement checks, or None."""
    test = getattr(stmt, 'test', None)
    if not (isinstance(stmt, ast.If) and not stmt.orelse and len(stmt.body) == 1 and isinstance(stmt.body[0], ast.Raise) and isinstance(test, ast.Compare)):
        return None
    call, ops, right = test.left, test.ops, test.comparators
    simple = isinstance(call, ast.Call) and getattr(call.func, 'id', None) == 'type' and len(call.args) == 1 and not call.keywords and isinstance(call.args[0], ast.Name)
    return (call.args[0].id, right[0].id) if simple and len(ops) == 1 and isinstance(ops[0], ast.IsNot) and isinstance(right[0], ast.Name) else None


def entry_guards(f, contracts):
    """The (parameter, type) pairs a function checks at entry: its `if type(p) is not T: raise ...` statements after its
    docstring and its contract calls (`contracts`: { calls, values, statement }, contract_call), before any other
    statement."""
    checked = set()
    for i, stmt in enumerate(f.body):
        if isinstance(stmt, ast.Expr) and ((i == 0 and isinstance(stmt.value, ast.Constant)) or contract_call(stmt.value, contracts)):
            continue
        guard = type_guard(stmt)
        if not guard:
            break
        checked.add(guard)
    return checked


def contract_call(e, contracts):
    """Whether `e` is a contract call (its name in `contracts['calls']`) whose arguments run no code of another class
    before the guards (council round 10, the acceptance seat's FU-R10-2 C: `Ensures(print(s) is None)` ran a value's
    __repr__): plain names, literals, comparisons, `not`, `and` and `or` over those, and the calls the contracts need,
    each of such arguments: the contract library's values (`contracts['values']`: Result(), Old(x)), `type(x)` of a plain
    name and the statement's functions (imported from `contracts['statement']`). A class outside the verified file defines
    no comparison or conversion dunder (the lying-value rule), so none of these runs its code."""
    return isinstance(e, ast.Call) and isinstance(e.func, ast.Name) and e.func.id in contracts['calls'] and not e.keywords and all(contract_value(a, contracts) for a in e.args)


def contract_value(e, contracts):
    """Whether a contract call's argument is one of the forms contract_call allows."""
    if isinstance(e, (ast.Name, ast.Constant)):
        return True
    parts = contract_operands(e)
    if parts is not None:
        return all(contract_value(x, contracts) for x in parts)
    return contract_function(e, contracts)


def contract_operands(e):
    """The operands of a comparison, `not`, `and` or `or` (each judged in turn), or None for any other expression."""
    if isinstance(e, ast.Compare):
        return [e.left, *e.comparators]
    if isinstance(e, ast.BoolOp):
        return e.values
    return [e.operand] if isinstance(e, ast.UnaryOp) and isinstance(e.op, ast.Not) else None


def contract_function(e, contracts):
    """Whether `e` is a call the contracts need, of arguments contract_value allows, with no keyword: a contract value
    (Result(), Old(x)), a statement function, or `type(x)` of a plain name."""
    if not (isinstance(e, ast.Call) and isinstance(e.func, ast.Name) and not e.keywords and all(contract_value(a, contracts) for a in e.args)):
        return False
    name = e.func.id
    return name in contracts['values'] or name in contracts['functions'] or (name == 'type' and len(e.args) == 1 and isinstance(e.args[0], ast.Name))


def statement_functions(tree, statement):
    """The names the module imports from the rule's statement module (`from spec import step_spec`)."""
    return {a.asname or a.name for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) and n.module == statement and not n.level for a in n.names}


# What makes a method's first parameter no receiver, and so must be written as itself (council round 10, FU-R10-2 B:
# `sm = staticmethod; @sm` or `@builtins.staticmethod` passed for an instance method).
RECEIVER_DECORATORS = {'staticmethod', 'classmethod'}


def receiver(f, parents):
    """A method's own first parameter (self, cls), which the call binds: a function in a class body but a staticmethod
    (a bare `@staticmethod`: any other spelling is refused, builtin_uses)."""
    static = any(isinstance(d, ast.Name) and d.id == 'staticmethod' for d in getattr(f, 'decorator_list', []))
    return isinstance(parents.get(f), ast.ClassDef) and not static and (f.args.posonlyargs + f.args.args)[:1] or []


def builtin_uses(tree):
    """Each place the verified module binds a builtin's name (council round 10, C10-3 and FU-S7: a parameter named int
    turned `type(s) is not int` into a check of its own value; FU-R10-2 A: a module binding `type` made every guard a
    no-op): a parameter, a variable, a function, a class, an import, a global or nonlocal, an except or match name; each
    PEP 695 type parameter, whatever its name (council round 11, C11-3: `def step[int](...)` made `int` a TypeVar
    inside the function, so the proof was not about the shipped function); and each use of staticmethod or classmethod
    other than as a bare decorator. ['int (a parameter)']."""
    decorators = {id(d) for n in ast.walk(tree) for d in getattr(n, 'decorator_list', []) if isinstance(d, ast.Name)}
    out = []
    for node in ast.walk(tree):
        out += [f'{name} ({how})' for name, how in name_bindings(node) if name in BUILTIN_NAMES or how == TYPE_PARAMETER]
        named = node.id if isinstance(node, ast.Name) else node.attr if isinstance(node, ast.Attribute) else None
        if named in RECEIVER_DECORATORS and id(node) not in decorators:
            out.append(f'{named} (other than as a bare decorator)')
    return sorted(set(out))


BUILTIN_NAMES = set(dir(builtins))
# PEP 695's type parameters (Python 3.12 on: `def f[T]()`, `class C[T]:`, `type A[T] = ...`).
TYPE_PARAMETERS = tuple(getattr(ast, n) for n in ('TypeVar', 'ParamSpec', 'TypeVarTuple') if hasattr(ast, n))
TYPE_PARAMETER = 'a type parameter'


def name_bindings(node):
    """The names a node binds as Python names (not attributes), each with how: [(name, how)]; the one reader of what
    binds a name (defined_names, free_names, builtin_uses)."""
    if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
        return [(node.id, 'a variable')]
    if isinstance(node, ast.arg):
        return [(node.arg, 'a parameter')]
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        return [(node.name, 'a class' if isinstance(node, ast.ClassDef) else 'a function')]
    return statement_bindings(node)


def statement_bindings(node):
    """The names an import, a `global` or `nonlocal`, a type parameter, an except or match clause binds (name_bindings)."""
    if isinstance(node, (ast.Import, ast.ImportFrom)):
        return [((a.asname or a.name).split('.')[0], 'an import') for a in node.names if a.name != '*']
    if isinstance(node, (ast.Global, ast.Nonlocal)):
        return [(n, 'a global' if isinstance(node, ast.Global) else 'a nonlocal') for n in node.names]
    if isinstance(node, TYPE_PARAMETERS):
        return [(node.name, TYPE_PARAMETER)]
    named = [getattr(node, k, None) for k in ('name', 'rest')] if isinstance(node, (ast.ExceptHandler, ast.MatchAs, ast.MatchStar, ast.MatchMapping)) else []
    return [(n, 'an except or match name') for n in named if isinstance(n, str)]


def unguarded(tree, contracts):
    """Each parameter of each function of the verified module whose exact type its function does not check at entry
    (council round 8, R8-1 and SOL-33: a value of another class lied to the verified code; round 9, R9-1, SOL-40, C9-2:
    an annotation spelled `'int'`, `Annotated[int, 0]` or `builtins.bool`, or an alias `B = bool`, needed no guard): each
    parameter, keyword-only and positional-only ones included, has a plain-name annotation the module does not bind but
    as a class it defines (a builtin, or that class), and the function checks it first (entry_guards); `*args`,
    `**kwargs` and a lambda's parameters fail. A method's own first parameter (receiver) is checked against its class
    (council round 10, FU-R10-1: `if type(self) is not Order: raise ...`). ['function(p: T)'], T the annotation as
    written (the class, for a receiver)."""
    parents = {child: parent for parent in ast.walk(tree) for child in ast.iter_child_nodes(parent)}
    classes = {n.name for n in ast.walk(tree) if isinstance(n, ast.ClassDef)}
    bound = defined_names(tree) - classes
    contracts = {**contracts, 'functions': statement_functions(tree, contracts['statement'])}
    out = []
    for f in (n for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda))):
        name = getattr(f, 'name', 'lambda')
        checked = set() if isinstance(f, ast.Lambda) else entry_guards(f, contracts)
        own = receiver(f, parents)
        out += [f'{name}({a.arg}: the class {parents[f].name})' for a in own if (a.arg, parents[f].name) not in checked]
        out += [f'{name}({star}{a.arg}: {annotation(a)})' for a, star in parameters(f.args) if a not in own and not guarded(a, star, checked, bound)]
    return out


def parameters(args):
    """A function's parameters, each with its star: [(arg, '' | '*' | '**')]."""
    return [(a, '') for a in args.posonlyargs + args.args + args.kwonlyargs] + [(a, star) for a, star in ((args.vararg, '*'), (args.kwarg, '**')) if a]


def annotation(a):
    """A parameter's annotation as written, for a finding."""
    return ast.unparse(a.annotation) if a.annotation else 'no annotation'


def guarded(a, star, checked, bound):
    """Whether a parameter is checked at entry: no `*` or `**` one, its annotation a plain name the module does not bind
    (`bound`), and its exact type checked first (`checked`: entry_guards)."""
    kind = a.annotation.id if isinstance(a.annotation, ast.Name) else None
    return not star and kind not in bound and (a.arg, kind) in checked


def writer_names(tree, guarded):
    """The functions and methods that write a guarded name, directly or by calling one that does (to a fixed point)."""
    functions = [n for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]
    writers, grew = set(), True
    while grew:
        grew = False
        for f in functions:
            if f.name not in writers and (stored(f) & set(guarded) or calls(f) & writers):
                writers.add(f.name)
                grew = True
    return writers


def not_final(tree, guarded):
    """The classes holding a guarded field (stored on self or assigned in the class body) not marked @final."""
    out = []
    for cls in (n for n in ast.walk(tree) if isinstance(n, ast.ClassDef)):
        holds = any(isinstance(n, ast.Attribute) and isinstance(n.ctx, ast.Store) and n.attr in guarded for n in ast.walk(cls))
        holds = holds or any(isinstance(t, ast.Name) and t.id in guarded for m in cls.body for t in getattr(m, 'targets', [getattr(m, 'target', None)]))
        final = any((getattr(d, 'id', None) or getattr(d, 'attr', None)) == 'final' for d in cls.decorator_list)
        if holds and not final:
            out.append(cls.name)
    return out


def module(path, guarded, contracts):
    """What the verified module defines, imports and reads from outside, its writers, its classes, those not marked
    final, and its parameters without a plain-name annotation and an entry check of their exact type."""
    parsed = read(path)
    if isinstance(parsed, dict):
        return parsed
    tree = parsed[2]
    classes = sorted(n.name for n in ast.walk(tree) if isinstance(n, ast.ClassDef))
    return {'defined': sorted(defined_names(tree) | free_names(tree)), 'writers': sorted(writer_names(tree, guarded)), 'classes': classes, 'notFinal': not_final(tree, guarded), 'unguarded': unguarded(tree, contracts), 'builtins': builtin_uses(tree)}


def main():
    request = json.load(sys.stdin)
    if 'module' in request:
        contracts = {'calls': set(request.get('contracts', [])), 'values': set(request.get('values', [])), 'statement': request.get('statement')}
        json.dump(module(request['module'], request.get('guarded', []), contracts), sys.stdout)
    else:
        json.dump([facts(f, request.get('rules', {})) for f in request['files']], sys.stdout)


if __name__ == '__main__':
    main()
