// Differential test: the same random inputs through eShop's C# Order aggregate and the compiled
// Lean model (built by scripts/build-model.sh); any difference fails with the input.
//
//   dotnet run -- --model <exe> [--cases N] [--seed S] [--maxlen L] [--kind status|money|both]
//
// Exit code: 0 = no difference, 1 = difference (first 5 printed), 2 = surface check failed,
// 3 = the model process failed or did not write exactly one result per input.
using System.Diagnostics;
using System.Reflection;
using System.Text;
using eShop.Ordering.Domain.AggregatesModel.OrderAggregate;
using eShop.Ordering.Domain.Exceptions;

var opt = ParseArgs(args);
string modelExe = opt.GetValueOrDefault("model");
int cases = int.Parse(opt.GetValueOrDefault("cases", "10000"));
int seed = int.Parse(opt.GetValueOrDefault("seed", "1"));
int maxLen = int.Parse(opt.GetValueOrDefault("maxlen", "8"));
string kind = opt.GetValueOrDefault("kind", "both");

// 1. Surface check: every public method or constructor (matched by full signature, so an
//    overload is a different operation) that can reach a setter of modelled state must be an
//    operation the model has. Reach is followed through private methods, lambdas and nested
//    types of the same class, and through delegate creation (ldftn), until nothing new is found.
//    The setters are private, so only code in these classes can call them; reflection,
//    EF Core materialisation and unsafe code are outside what this check sees.
// Signatures use full parameter type names, generic arguments included, so
// IEnumerable<int> and IEnumerable<string> overloads are different operations.
string[] statusOps =
[
    "SetAwaitingValidationStatus()", "SetStockConfirmedStatus()", "SetPaidStatus()",
    "SetShippedStatus()", "SetCancelledStatus()",
    "SetCancelledStatusWhenStockIsRejected(System.Collections.Generic.IEnumerable`1[System.Int32])",
    ".ctor(System.String,System.String,eShop.Ordering.Domain.AggregatesModel.OrderAggregate.Address,System.Int32,System.String,System.String,System.String,System.DateTime,System.Nullable`1[System.Int32],System.Nullable`1[System.Int32])",
];
string[] moneyOps =
[
    ".ctor(System.Int32,System.String,System.Decimal,System.Decimal,System.String,System.Int32)",
    "SetNewDiscount(System.Decimal)", "AddUnits(System.Int32)",
];
var surfaceErrors = new List<string>();
// Order may change item money only through AddOrderItem (the only path the model has).
string[] orderMoneyOps = ["AddOrderItem(System.Int32,System.String,System.Decimal,System.Decimal,System.String,System.Int32)"];
CheckWriters(typeof(Order), typeof(Order), ["set_OrderStatus"], statusOps, surfaceErrors);
CheckWriters(typeof(OrderItem), typeof(OrderItem), ["set_UnitPrice", "set_Discount", "set_Units"], moneyOps, surfaceErrors);
CheckWriters(typeof(Order), typeof(OrderItem), [".ctor", "SetNewDiscount", "AddUnits"], orderMoneyOps, surfaceErrors);
if (surfaceErrors.Count > 0)
{
    Console.WriteLine("SURFACE CHECK FAILED (public methods that change modelled state but are not in the model):");
    surfaceErrors.ForEach(e => Console.WriteLine("  " + e));
    return 2;
}
Console.WriteLine($"surface check: ok ({statusOps.Length} status ops, {moneyOps.Length} item writers, {orderMoneyOps.Length} order money op)");

// 2. Fixed cases from --cases-file (one per line, run every time), then N random cases.
var rng = new Random(seed);
var inputs = new List<string>(cases);
int fixedCases = 0;
if (opt.TryGetValue("cases-file", out var casesFile))
{
    inputs.AddRange(File.ReadAllLines(casesFile).Where(l => l.Length > 0 && !l.StartsWith('#')));
    fixedCases = inputs.Count;
}
for (int c = 0; c < cases; c++)
{
    bool status = kind == "status" || (kind == "both" && c % 2 == 0);
    if (status)
    {
        int len = rng.Next(0, maxLen + 1);
        inputs.Add("S" + string.Concat(Enumerable.Range(0, len).Select(_ => " " + rng.Next(0, 6))));
    }
    else
    {
        int len = rng.Next(1, 7);
        var sb = new StringBuilder("M");
        for (int k = 0; k < len; k++)
        {
            int pid = rng.Next(1, 4);
            long price = rng.Next(10) == 0 ? -rng.Next(1, 2000) : rng.Next(0, 10001);   // cents
            int dr = rng.Next(10);
            long disc = dr == 0 ? -rng.Next(1, 500) : dr < 6 ? 0 : rng.Next(0, 3001);  // eShop's basket sends 0
            int units = rng.Next(-1, 6);
            sb.Append($" {pid},{price},{disc},{units}");
        }
        inputs.Add(sb.ToString());
    }
}

// 3. C# side.
var sw = Stopwatch.StartNew();
var expected = inputs.Select(RunCSharp).ToList();
var csMs = sw.ElapsedMilliseconds;

// 4. Model side (one process, all cases on stdin).
sw.Restart();
var (actual, modelExit) = RunModel(modelExe, inputs);
var modelMs = sw.ElapsedMilliseconds;
// The model run counts only if the process succeeded and wrote exactly one result per input,
// each for the same kind of case.
int badTags = Enumerable.Range(0, Math.Min(actual.Count, inputs.Count)).Count(i => actual[i].Length == 0 || actual[i][0] != inputs[i][0]);
if (modelExit != 0 || actual.Count != inputs.Count || badTags > 0)
{
    Console.WriteLine($"MODEL PROCESS FAILED: exit {modelExit}, {actual.Count} result lines for {inputs.Count} inputs, {badTags} with the wrong kind");
    return 3;
}

// 5. Compare.
int diffs = 0;
for (int c = 0; c < inputs.Count; c++)
{
    string m = c < actual.Count ? actual[c] : "<missing>";
    if (m != expected[c])
    {
        if (diffs < 5)
            Console.WriteLine($"DIFF case {c}\n  input: {inputs[c]}\n  C#   : {expected[c]}\n  model: {m}");
        diffs++;
    }
}

// Coverage: which (status, op) pairs and which statuses the status cases reached.
var pairs = new HashSet<(int, int)>();
var reached = new int[7];
foreach (var line in inputs.Where(l => l.StartsWith('S')))
{
    int st = 1;
    reached[st]++;
    var ops = line.Split(' ', StringSplitOptions.RemoveEmptyEntries).Skip(1).Select(int.Parse);
    var o = NewOrder();
    foreach (var op in ops)
    {
        pairs.Add((st, op));
        try { ApplyStatusOp(o, op); } catch (OrderingDomainException) { }
        st = (int)o.OrderStatus;
        reached[st]++;
    }
}
int existingPath = inputs.Where(l => l.StartsWith('M')).Sum(l =>
{
    var seen = new HashSet<string>(); int n = 0;
    foreach (var call in l.Split(' ').Skip(1)) { if (!seen.Add(call.Split(',')[0])) n++; }
    return n;
});
int moneyThrows = expected.Where(e => e.StartsWith('M')).Count(e => e.Contains(" 1:"));
int negTotals = expected.Where(e => e.StartsWith('M')).Count(e => e.Split(" |")[0].Split(' ').Skip(1).Any(t => t.Split(':')[1].StartsWith('-')));

Console.WriteLine($"cases: {inputs.Count} ({fixedCases} fixed + {cases} random; status {inputs.Count(i => i[0] == 'S')}, money {inputs.Count(i => i[0] == 'M')}), seed {seed}, maxlen {maxLen}");
Console.WriteLine($"time: C# {csMs} ms, model {modelMs} ms");
Console.WriteLine($"coverage: (status, op) pairs {pairs.Count}/36; status visits " +
    string.Join(", ", Enum.GetValues<OrderStatus>().Select(s => $"{s}={reached[(int)s]}")));
Console.WriteLine($"money cases with a throw: {moneyThrows}; with a negative total at some step: {negTotals}; calls on the existing-product path: {existingPath}");
Console.WriteLine(diffs == 0 ? "RESULT: no difference" : $"RESULT: {diffs} differences");
return diffs == 0 ? 0 : 1;

// ---------------------------------------------------------------------------------------------

static Order NewOrder() => new("user", "name", new Address("s", "c", "st", "co", "z"), 1,
    "4111111111111111", "123", "holder", DateTime.UtcNow.AddYears(1));

static void ApplyStatusOp(Order o, int op)
{
    switch (op)
    {
        case 0: o.SetAwaitingValidationStatus(); break;
        case 1: o.SetStockConfirmedStatus(); break;
        case 2: o.SetPaidStatus(); break;
        case 3: o.SetShippedStatus(); break;
        case 4: o.SetCancelledStatus(); break;
        case 5: o.SetCancelledStatusWhenStockIsRejected([1]); break;
        default: throw new ArgumentOutOfRangeException(nameof(op));
    }
}

static string RunCSharp(string input)
{
    var parts = input.Split(' ', StringSplitOptions.RemoveEmptyEntries);
    var sb = new StringBuilder(parts[0]);
    var o = NewOrder();
    if (parts[0] == "S")
    {
        foreach (var op in parts.Skip(1).Select(int.Parse))
        {
            bool threw = false;
            try { ApplyStatusOp(o, op); } catch (OrderingDomainException) { threw = true; }
            sb.Append($" {(int)o.OrderStatus}:{(threw ? 1 : 0)}");
        }
        return sb.ToString();
    }
    foreach (var call in parts.Skip(1))
    {
        var f = call.Split(',');
        bool threw = false;
        try { o.AddOrderItem(int.Parse(f[0]), "p" + f[0], long.Parse(f[1]) / 100m, long.Parse(f[2]) / 100m, "", int.Parse(f[3])); }
        catch (OrderingDomainException) { threw = true; }
        sb.Append($" {(threw ? 1 : 0)}:{Cents(o.GetTotal())}");
    }
    sb.Append(" |");
    foreach (var i in o.OrderItems)
        sb.Append($" {i.ProductId},{Cents(i.UnitPrice)},{Cents(i.Discount)},{i.Units}");
    return sb.ToString();
}

static long Cents(decimal d) => decimal.ToInt64(d * 100m);

static (List<string>, int) RunModel(string exe, List<string> inputs)
{
    var psi = new ProcessStartInfo(exe) { RedirectStandardInput = true, RedirectStandardOutput = true, UseShellExecute = false };
    using var p = Process.Start(psi)!;
    var writer = Task.Run(() =>
    {
        foreach (var l in inputs) p.StandardInput.WriteLine(l);
        p.StandardInput.Close();
    });
    var outLines = new List<string>(inputs.Count);
    string line;
    while ((line = p.StandardOutput.ReadLine()) != null) outLines.Add(line);
    writer.Wait();
    p.WaitForExit();
    return (outLines, p.ExitCode);
}

static string Sig(MethodBase m) =>
    $"{m.Name}{(m.IsGenericMethodDefinition ? "`" + m.GetGenericArguments().Length : "")}" +
    $"({string.Join(",", m.GetParameters().Select(p => p.ParameterType.ToString()))})";

// Public methods and constructors of `type` that can reach one of `targetType`'s `targets`
// must be in `allowed`.
static void CheckWriters(Type type, Type targetType, string[] targets, string[] allowed, List<string> errors)
{
    const BindingFlags all = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static | BindingFlags.DeclaredOnly;
    IEnumerable<Type> WithNested(Type t) => new[] { t }.Concat(t.GetNestedTypes(all).SelectMany(WithNested));
    var methods = WithNested(type).SelectMany(t => t.GetMethods(all).Cast<MethodBase>().Concat(t.GetConstructors(all))).ToList();
    var writers = new HashSet<MethodBase>(methods.Where(m => Callees(m).Any(c => c.DeclaringType == targetType && targets.Contains(c.Name))));
    bool grew = true;
    while (grew)
    {
        grew = false;
        foreach (var m in methods.Where(m => !writers.Contains(m)))
            if (Callees(m).Any(writers.Contains)) { writers.Add(m); grew = true; }
    }
    // Public writers of the class and of its public nested types (a public nested class can
    // reach the private setters too); a nested type's writers are named with the nested type.
    static bool Visible(Type t, Type outer) => t == outer || (t.IsNestedPublic && Visible(t.DeclaringType, outer));
    foreach (var w in writers.Where(w => w.IsPublic && Visible(w.DeclaringType, type))
                             .Select(w => (w.DeclaringType == type ? "" : w.DeclaringType.Name + ".") + Sig(w)).Distinct())
        if (!allowed.Contains(w)) errors.Add($"{type.Name}.{w} reaches {targetType.Name}.{{{string.Join(", ", targets)}}}");
    // A delegate to a writer can escape (stored in a field or property, returned) and be called
    // from outside, even when the method that creates it is an allowed operation or not public.
    foreach (var m in methods)
        if (DelegateTargets(m).Any(writers.Contains))
            errors.Add($"{type.Name}.{(m.DeclaringType == type ? "" : m.DeclaringType.Name + ".")}{Sig(m)} creates a delegate to a writer of {targetType.Name}.{{{string.Join(", ", targets)}}}");
}

// Methods `m` takes a delegate to (ldftn, ldvirtftn).
static IEnumerable<MethodBase> DelegateTargets(MethodBase m)
{
    var il = m.GetMethodBody()?.GetILAsByteArray();
    if (il == null) yield break;
    for (int i = 0; i + 5 < il.Length; i++)
    {
        if (il[i] != 0xFE || (il[i + 1] != 0x06 && il[i + 1] != 0x07)) continue;
        MethodBase target = null;
        try { target = m.Module.ResolveMethod(BitConverter.ToInt32(il, i + 2)); } catch (ArgumentException) { }
        if (target != null) yield return target;
    }
}

// Methods `m` calls (call, callvirt, newobj) or takes a delegate to (ldftn, ldvirtftn), plus
// the MoveNext of its state machine when `m` is async or an iterator.
// A naive byte scan: an operand byte that looks like an opcode can only add callees.
static IEnumerable<MethodBase> Callees(MethodBase m)
{
    var il = m.GetMethodBody()?.GetILAsByteArray();
    if (il == null) yield break;
    for (int i = 0; i + 4 < il.Length; i++)
    {
        int at;
        if (il[i] == 0x28 || il[i] == 0x6F || il[i] == 0x73) at = i + 1;
        else if (il[i] == 0xFE && i + 5 < il.Length && (il[i + 1] == 0x06 || il[i + 1] == 0x07)) at = i + 2;
        else continue;
        MethodBase target = null;
        try { target = m.Module.ResolveMethod(BitConverter.ToInt32(il, at)); } catch (ArgumentException) { }
        if (target != null) yield return target;
    }
    // async and iterator methods: the body runs in a compiler-generated state machine whose
    // MoveNext the method only starts (via a builder or an enumerator), never calls directly.
    var sm = m.GetCustomAttribute<System.Runtime.CompilerServices.StateMachineAttribute>();
    var moveNext = sm?.StateMachineType.GetMethod("MoveNext", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic);
    if (moveNext != null) yield return moveNext;
}

static Dictionary<string, string> ParseArgs(string[] a)
{
    var d = new Dictionary<string, string>();
    for (int i = 0; i + 1 < a.Length; i += 2) d[a[i].TrimStart('-')] = a[i + 1];
    return d;
}
