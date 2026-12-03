"""Hash of a rule file's meaning: the statements file, every project file it imports
(transitively), and the Lean toolchain pin. GEN-24 stores it on approval; GEN-25 fails
when it changes. A statement's meaning depends on every definition it uses, so hashing
the statements file alone lets a prover change `trace` or `addAll` and keep the hash.

  python3 -I scripts/spec-hash.py <lean project dir> <statements module> [--adapter <dir>]   # print
  python3 -I scripts/spec-hash.py <lean project dir> <statements module> [--adapter <dir>] --check <lockfile>

--adapter adds every file of the rule's locked adapter (binary root, locked-statement check,
differential test with its surface allowlist, boundary cases), so the adapter is approved
and locked like the model; bin/ and obj/ build output is skipped.
"""
import hashlib, os, re, sys

root, module = sys.argv[1], sys.argv[2]

def path_of(mod):
    return os.path.join(root, *mod.split(".")) + ".lean"

# Imports are read fail-closed: only plain `import A [B ...]` lines are understood. Any other
# line that could add a dependency (an import with a modifier such as `public`, `meta`,
# `private` or `all`, or a `module` header, which changes import semantics) stops the hash
# with an error, so a dependency can never be missed silently.
PLAIN = re.compile(r"^\s*import\s+([\w.]+(?:\s+[\w.]+)*)\s*$")
SUSPECT = re.compile(r"^\s*(?:(?:public|private|meta|all)\s+)*(import|module)\b")

def strip_comments(text):
    text = re.sub(r"/-.*?-/", "", text, flags=re.S)   # block comments (nested ones fail closed below)
    return "\n".join(l.split("--", 1)[0] for l in text.split("\n"))

seen, order = set(), []
def visit(mod):
    p = path_of(mod)
    if mod in seen or not os.path.exists(p):   # not a project file: core/toolchain, pinned below
        return
    seen.add(mod)
    for n, line in enumerate(strip_comments(open(p, encoding="utf-8").read()).split("\n"), 1):
        m = PLAIN.match(line)
        if m and set(m.group(1).split()) & {"all", "public", "private", "meta"}:
            m = None   # `import all X` and similar: a modifier, not a module name
        if m:
            for dep in m.group(1).split():
                visit(dep)
        elif SUSPECT.match(line) or re.search(r"\bimport\b", line):
            sys.exit(f"spec-hash: cannot read the dependency on line {n} of {p}: {line.strip()!r} "
                     "(only plain `import A` lines are understood; failing closed)")
    order.append(mod)
visit(module)

files = ["lean-toolchain"] + [os.path.relpath(path_of(m), root) for m in sorted(order)]
h = hashlib.sha256()
for f in files:
    data = open(os.path.join(root, f), "rb").read()
    h.update(f.encode() + b"\0" + hashlib.sha256(data).hexdigest().encode() + b"\n")
if "--adapter" in sys.argv:
    adir = sys.argv[sys.argv.index("--adapter") + 1]
    for dp, dns, fns in sorted(os.walk(adir)):
        dns[:] = sorted(d for d in dns if d not in ("bin", "obj"))
        for fn in sorted(fns):
            fp = os.path.join(dp, fn)
            rel = "adapter/" + os.path.relpath(fp, adir)
            files.append(rel)
            h.update(rel.encode() + b"\0" + hashlib.sha256(open(fp, "rb").read()).hexdigest().encode() + b"\n")
digest = h.hexdigest()

if "--check" in sys.argv:
    lock = open(sys.argv[sys.argv.index("--check") + 1]).read().split()[0]
    if lock != digest:
        print(f"RULE STATEMENT CHANGED: {module} closure hash {digest} != approved {lock}")
        print("files: " + ", ".join(files))
        sys.exit(1)
    print(f"statement hash ok: {digest} ({', '.join(files)})")
else:
    print(digest, " ".join(files))
