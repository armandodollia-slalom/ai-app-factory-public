// What javac's own parser reads in Java files (council round 3, the owner's ruling: the gate's cheat and refusal checks
// read the language's parse, not a pattern). Run by the rule gate with a trusted JDK (the OpenJML toolchain's, else the
// runner's) as a source-file program; it parses only (no annotation processing, no compilation).
//
//   java JavaFacts.java <reflective type,...> <JDK package,...> <file.java>...
//
// With reflective types named (`pkg.*` names a package, `java.lang.Class#forName` a method) or a JDK list, the files are
// also attributed together, as one program (council round 6, SOL-24: `var m = Order.class.getDeclaredMethod(..)` never
// names Method), and every import, name and expression whose type resolves to one or to a subtype of one (council round
// 8, SOL-35: a ClassLoader subclass), and every call or reference of a listed method, is reported; so is every type,
// expression type and member owner of the JDK (a named module's) in a package the JDK list does not name (council round
// 9, SOL-38: java.beans, an XML decoder, by-name loading; `rule: "jdk"`). A file javac cannot attribute is reported as
// an error (the check fails closed, as for a Go package that does not type-check).
//
// Prints a JSON list, one object per file: { file, error } when it does not parse, else
//   annotations  every annotation's type as written (spaces and comments dropped) and as the imports resolve it:
//                { line, name, resolved: [qualified names it can be] }
//   methods      each class's methods in order: { name, line, calls, body, modifiers } (the method names their bodies
//                invoke or refer to; whether it has a body; its modifiers: native, abstract, final, static, private, ...)
//   classes      each class, interface, enum or record: { name, line, kind, modifiers }
//   loops        the lines of every loop
//   catches      each catch: { line, types } (the types it catches, as written)
//   reflective   each use of a listed reflective type or method (the pack's surface.reflective.names: the class loaders,
//                Class#forName, ...) and each method reference to a set* method: { name, line, col } (col in characters, 1-based); each use of a JDK package off the list:
//                { name, line, col, rule: "jdk" }
import com.sun.source.tree.*;
import com.sun.source.util.*;
import java.nio.file.*;
import java.util.*;
import javax.tools.*;

public class JavaFacts {
  static Set<String> REFLECTIVE = Set.of();
  static Set<String> JDK = Set.of();

  public static void main(String[] args) throws Exception {
    JavaCompiler javac = ToolProvider.getSystemJavaCompiler();
    StringBuilder out = new StringBuilder("[");
    REFLECTIVE = args[0].isEmpty() ? Set.of() : Set.of(args[0].split(","));
    JDK = args[1].isEmpty() ? Set.of() : Set.of(args[1].split(","));
    List<String> files = Arrays.asList(args).subList(2, args.length);
    // Either list needs the files attributed (council round 10, R10-CC FU-R10-2: the JDK rule alone too).
    Map<String, String> attributed = REFLECTIVE.isEmpty() && JDK.isEmpty() ? Map.of() : attribute(javac, files);
    for (int i = 0; i < files.size(); i++) {
      if (i > 0) out.append(',');
      String extra = attributed.getOrDefault(files.get(i), "");
      out.append(extra.startsWith("{\"file\"") ? extra : facts(javac, files.get(i), extra));
    }
    System.out.println(out.append(']'));
  }

  // Whether a qualified name is one of the reflective types, or in a package they name (`pkg.*`).
  static boolean reflective(String name) {
    if (name == null) return false;
    for (String r : REFLECTIVE) if (r.endsWith(".*") ? name.startsWith(r.substring(0, r.length() - 1)) : name.equals(r)) return true;
    return false;
  }

  // The files attributed together: for each, the reflective uses as JSON objects joined by commas, or a JSON error
  // object when javac cannot attribute it.
  static Map<String, String> attribute(JavaCompiler javac, List<String> files) throws Exception {
    DiagnosticCollector<JavaFileObject> diags = new DiagnosticCollector<>();
    StandardJavaFileManager fm = javac.getStandardFileManager(diags, null, java.nio.charset.StandardCharsets.UTF_8);
    JavacTask task = (JavacTask) javac.getTask(null, fm, diags, List.of("-proc:none"), null, fm.getJavaFileObjects(files.toArray(new String[0])));
    Iterable<? extends CompilationUnitTree> units = task.parse();
    task.analyze();
    Map<String, String> out = new HashMap<>();
    for (Diagnostic<? extends JavaFileObject> d : diags.getDiagnostics()) {
      if (d.getKind() != Diagnostic.Kind.ERROR || d.getSource() == null) continue;
      String file = Paths.get(d.getSource().toUri()).toString();
      for (String f : files) if (Paths.get(f).toAbsolutePath().toString().equals(file)) out.putIfAbsent(f, "{\"file\":" + q(f) + ",\"error\":" + q("javac cannot attribute it (line " + d.getLineNumber() + ": " + d.getMessage(null) + ")") + "}");
    }
    Trees trees = Trees.instance(task);
    javax.lang.model.util.Types types = task.getTypes();
    // The listed types javac knows, by name: an expression of a subtype of one is a use of it.
    Map<String, javax.lang.model.type.TypeMirror> listed = new LinkedHashMap<>();
    for (String r : REFLECTIVE) {
      javax.lang.model.element.TypeElement e = r.endsWith(".*") || r.contains("#") ? null : task.getElements().getTypeElement(r);
      if (e != null) listed.put(r, types.erasure(e.asType()));
    }
    for (CompilationUnitTree unit : units) {
      String file = null;
      for (String f : files) if (Paths.get(f).toAbsolutePath().toString().equals(Paths.get(unit.getSourceFile().toUri()).toString())) file = f;
      if (file == null || out.containsKey(file)) continue;
      LineMap lines = unit.getLineMap();
      SourcePositions pos = trees.getSourcePositions();
      Set<String> seen = new LinkedHashSet<>();
      javax.lang.model.util.Elements elements = task.getElements();
      new TreePathScanner<Void, Void>() {
        void report(Tree t, String name) {
          report(t, name, "");
        }
        void report(Tree t, String name, String rule) {
          long start = pos.getStartPosition(unit, t);
          seen.add("{\"name\":" + q(name) + ",\"line\":" + lines.getLineNumber(start) + ",\"col\":" + lines.getColumnNumber(start) + (rule.isEmpty() ? "" : ",\"rule\":" + q(rule)) + "}");
        }
        // A type of the JDK (a named module's) in a package the list does not name.
        void jdk(Tree t, javax.lang.model.element.Element e) {
          while (e != null && !(e instanceof javax.lang.model.element.TypeElement)) e = e.getEnclosingElement();
          if (e == null) return;
          javax.lang.model.element.ModuleElement module = elements.getModuleOf(e);
          String pkg = elements.getPackageOf(e).getQualifiedName().toString();
          if (module != null && !module.isUnnamed() && !JDK.contains(pkg)) report(t, "the JDK package " + pkg + " (" + ((javax.lang.model.element.TypeElement) e).getQualifiedName() + ")", "jdk");
        }
        @Override public Void visitImport(ImportTree t, Void v) {
          String name = t.getQualifiedIdentifier().toString();
          if (reflective(name) || reflective(name.replaceAll("\\.\\*$", ".x"))) report(t, name);
          return null;
        }
        @Override public Void scan(Tree t, Void v) {
          if (t instanceof ExpressionTree && getCurrentPath() != null) {
            TreePath at = new TreePath(getCurrentPath(), t);
            javax.lang.model.type.TypeMirror type = trees.getTypeMirror(at);
            if (type != null && type.getKind() == javax.lang.model.type.TypeKind.DECLARED) {
              javax.lang.model.type.TypeMirror erased = types.erasure(type);
              String name = erased.toString();
              if (reflective(name)) report(t, name);
              else for (Map.Entry<String, javax.lang.model.type.TypeMirror> e : listed.entrySet()) if (types.isSubtype(erased, e.getValue())) report(t, e.getKey() + " (" + name + ")");
              jdk(t, types.asElement(erased));
            }
            // What the expression names (a type, or a member's owner): a static call, a constructor, a field.
            jdk(t, trees.getElement(at));
            // A call or reference of a listed method (`Class#forName`), by the method javac resolves it to.
            if ((t instanceof MethodInvocationTree || t instanceof MemberReferenceTree) && trees.getElement(at) instanceof javax.lang.model.element.ExecutableElement m && m.getEnclosingElement() instanceof javax.lang.model.element.TypeElement owner) {
              String key = owner.getQualifiedName() + "#" + m.getSimpleName();
              if (reflective(key)) report(t, key);
            }
          }
          return super.scan(t, v);
        }
      }.scan(unit, null);
      out.put(file, String.join(",", seen));
    }
    return out;
  }

  // A tree's modifiers as a JSON list of their names (native, abstract, final, ...).
  static String modifiers(ModifiersTree m) {
    StringJoiner b = new StringJoiner(",", "[", "]");
    for (javax.lang.model.element.Modifier f : m.getFlags()) b.add(q(f.toString()));
    return b.toString();
  }

  static String q(String s) {
    StringBuilder b = new StringBuilder("\"");
    for (char c : s.toCharArray()) {
      if (c == '"' || c == '\\') b.append('\\').append(c);
      else if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
      else b.append(c);
    }
    return b.append('"').toString();
  }

  // A file's parse facts; `uses` the reflective uses its attribution found (JSON objects joined by commas), reported with
  // the parse's own.
  static String facts(JavaCompiler javac, String file, String uses) throws Exception {
    DiagnosticCollector<JavaFileObject> diags = new DiagnosticCollector<>();
    StandardJavaFileManager fm = javac.getStandardFileManager(diags, null, java.nio.charset.StandardCharsets.UTF_8);
    JavacTask task = (JavacTask) javac.getTask(null, fm, diags, List.of("-proc:none"), null, fm.getJavaFileObjects(file));
    CompilationUnitTree unit = task.parse().iterator().next();
    for (Diagnostic<?> d : diags.getDiagnostics()) {
      if (d.getKind() == Diagnostic.Kind.ERROR) return "{\"file\":" + q(file) + ",\"error\":" + q(d.getLineNumber() + ": " + d.getMessage(null)) + "}";
    }
    SourcePositions pos = Trees.instance(task).getSourcePositions();
    LineMap lines = unit.getLineMap();
    Map<String, String> single = new HashMap<>();
    List<String> onDemand = new ArrayList<>(List.of("java.lang"));
    String pkg = unit.getPackageName() == null ? "" : unit.getPackageName().toString();
    if (!pkg.isEmpty()) onDemand.add(pkg);
    for (ImportTree imp : unit.getImports()) {
      String name = imp.getQualifiedIdentifier().toString();
      if (name.endsWith(".*")) onDemand.add(name.substring(0, name.length() - 2));
      else single.put(name.substring(name.lastIndexOf('.') + 1), name);
    }
    java.util.function.Function<String, List<String>> resolve = (written) -> {
      if (written.contains(".")) {
        String head = written.substring(0, written.indexOf('.'));
        if (single.containsKey(head)) return List.of(single.get(head) + written.substring(head.length()));
        return List.of(written);
      }
      if (single.containsKey(written)) return List.of(single.get(written));
      List<String> all = new ArrayList<>();
      for (String p : onDemand) all.add(p + "." + written);
      return all;
    };
    StringBuilder annotations = new StringBuilder(), methods = new StringBuilder(), classes = new StringBuilder(), loops = new StringBuilder(), catches = new StringBuilder(), reflective = new StringBuilder(uses);
    java.util.function.Function<Tree, Long> line = (t) -> lines.getLineNumber(pos.getStartPosition(unit, t));
    java.util.function.Function<Tree, Long> col = (t) -> lines.getColumnNumber(pos.getStartPosition(unit, t));
    java.util.function.BiConsumer<StringBuilder, String> add = (b, s) -> b.append(b.length() > 0 ? "," : "").append(s);
    new TreePathScanner<Void, Void>() {
      Deque<StringBuilder> calls = new ArrayDeque<>();
      void ref(Tree t, String written) {
        for (String r : resolve.apply(written)) {
          if (REFLECTIVE.contains(r)) add.accept(reflective, "{\"name\":" + q(r) + ",\"line\":" + line.apply(t) + ",\"col\":" + col.apply(t) + "}");
        }
      }
      @Override public Void visitAnnotation(AnnotationTree t, Void v) {
        String written = t.getAnnotationType().toString().replaceAll("\\s+", "");
        StringBuilder r = new StringBuilder();
        for (String s : resolve.apply(written)) add.accept(r, q(s));
        add.accept(annotations, "{\"line\":" + line.apply(t) + ",\"name\":" + q(written) + ",\"resolved\":[" + r + "]}");
        return super.visitAnnotation(t, v);
      }
      @Override public Void visitMethod(MethodTree t, Void v) {
        calls.push(new StringBuilder());
        super.visitMethod(t, v);
        add.accept(methods, "{\"name\":" + q(t.getName().toString()) + ",\"line\":" + line.apply(t) + ",\"calls\":[" + calls.pop() + "],\"body\":" + (t.getBody() != null) + ",\"modifiers\":" + modifiers(t.getModifiers()) + "}");
        return null;
      }
      @Override public Void visitClass(ClassTree t, Void v) {
        add.accept(classes, "{\"name\":" + q(t.getSimpleName().toString()) + ",\"line\":" + line.apply(t) + ",\"kind\":" + q(t.getKind().toString()) + ",\"modifiers\":" + modifiers(t.getModifiers()) + "}");
        return super.visitClass(t, v);
      }
      void called(String name) {
        if (!calls.isEmpty()) add.accept(calls.peek(), q(name));
      }
      @Override public Void visitMethodInvocation(MethodInvocationTree t, Void v) {
        ExpressionTree s = t.getMethodSelect();
        called(s instanceof MemberSelectTree m ? m.getIdentifier().toString() : s.toString());
        return super.visitMethodInvocation(t, v);
      }
      @Override public Void visitMemberReference(MemberReferenceTree t, Void v) {
        String name = t.getName().toString();
        called(name);
        if (name.startsWith("set")) add.accept(reflective, "{\"name\":" + q("::" + name) + ",\"line\":" + line.apply(t) + ",\"col\":" + col.apply(t) + "}");
        return super.visitMemberReference(t, v);
      }
      @Override public Void visitIdentifier(IdentifierTree t, Void v) {
        ref(t, t.getName().toString());
        return super.visitIdentifier(t, v);
      }
      @Override public Void visitMemberSelect(MemberSelectTree t, Void v) {
        ref(t, t.toString().replaceAll("\\s+", ""));
        return super.visitMemberSelect(t, v);
      }
      Void loop(Tree t) {
        add.accept(loops, String.valueOf(line.apply(t)));
        return null;
      }
      @Override public Void visitWhileLoop(WhileLoopTree t, Void v) { loop(t); return super.visitWhileLoop(t, v); }
      @Override public Void visitDoWhileLoop(DoWhileLoopTree t, Void v) { loop(t); return super.visitDoWhileLoop(t, v); }
      @Override public Void visitForLoop(ForLoopTree t, Void v) { loop(t); return super.visitForLoop(t, v); }
      @Override public Void visitEnhancedForLoop(EnhancedForLoopTree t, Void v) { loop(t); return super.visitEnhancedForLoop(t, v); }
      @Override public Void visitCatch(CatchTree t, Void v) {
        Tree type = t.getParameter().getType();
        List<? extends Tree> types = type instanceof UnionTypeTree u ? u.getTypeAlternatives() : List.of(type);
        StringBuilder b = new StringBuilder();
        for (Tree ty : types) add.accept(b, q(ty.toString().replaceAll("\\s+", "")));
        add.accept(catches, "{\"line\":" + line.apply(t) + ",\"types\":[" + b + "]}");
        return super.visitCatch(t, v);
      }
    }.scan(unit, null);
    return "{\"file\":" + q(file) + ",\"annotations\":[" + annotations + "],\"methods\":[" + methods + "],\"classes\":[" + classes + "],\"loops\":[" + loops + "],\"catches\":[" + catches + "],\"reflective\":[" + reflective + "]}";
  }
}
