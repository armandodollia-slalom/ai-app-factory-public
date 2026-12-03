// CC-3 (council round 1): the dotnet pack's surface check on the real Roslyn language server, started as the factory's
// LSP tooling starts it (packs/dotnet/lsp.json: `node pack:dotnet/lsp/roslyn-proxy.mjs dotnet tool run
// roslyn-language-server ...`, its prepare step restoring the tool, the proxy's load state awaited), not a stub. Needs
// the .NET SDK and the roslyn-language-server package in the NuGet cache (the version the reference application pins);
// it skips without them.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { importProblems, msbuildList, ruleScope, surfaceProblems, surfaceServer } from '../lib/surface.mjs';
import { deniedWrites } from '../lib/receivers.mjs';
import { gateReport, rulesGate } from '../lib/gate.mjs';
import { baseStore, trustedConfig } from '../lib/select.mjs';
import { loadPacks } from '../../factory/lib/detect.mjs';
import { manifestProblem } from '../../../packs/dotnet/lsp/prepare.mjs';
import { ROSLYN, roslyn, tempRepo, writeDotnetProject, writeRuleFile } from './fixtures/repo.mjs';
import { escapeRe } from '../../pipeline/lib/util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ORDER = fs.readFileSync(path.join(ROOT, 'scripts/rules/test/fixtures/order-rule/src/Order.cs'), 'utf8');
const SKIP = roslyn() ? false : `needs the .NET SDK and roslyn-language-server ${ROSLYN} in the NuGet cache`;
const ADAPTER = 'rules/RULE-1/adapter';

function repo(t) {
  const r = tempRepo(t, { rules: { enabled: true } });
  r.write('src/Order.cs', ORDER);
  writeDotnetProject(r);
  r.write(`${ADAPTER}/surface.json`, fs.readFileSync(path.join(ROOT, 'scripts/rules/test/fixtures/order-rule/rule/adapter/surface.json'), 'utf8'));
  r.commit('shop');
  return r;
}

test('CC-3: the dotnet surface check runs the real Roslyn server: the entry points pass, a writer they do not reach is named', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  const check = () => surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 });
  assert.deepEqual(await check(), [], 'every writer of Status is Pay, Cancel or the initializer');
  r.write('src/Order.cs', ORDER.replace('    public void Cancel()', '    public void Reopen()\n    {\n        _status = Status.Submitted;\n    }\n\n    public void Cancel()'));
  const problems = await check();
  assert.ok(problems.some((p) => /^Reopen \(src\/Order\.cs:\d+\) writes the rule's state and is reached from Reopen/.test(p)), problems.join('\n'));
});

// A nested write on the real Roslyn server: the state written through an array element and a member
// (`orders[0].Status = ...`), in a method the adapter's entry points do not reach, is named like a direct one.
test('the dotnet surface check on the real Roslyn server names a nested write (through an element and a member)', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.write('src/Order.cs', ORDER.replace('    public void Cancel()', '    public static void Reopen(Order[] orders)\n    {\n        orders[0]._status = Status.Submitted;\n    }\n\n    public void Cancel()'));
  const problems = await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 });
  assert.ok(problems.some((p) => /^Reopen \(src\/Order\.cs:\d+\) writes the rule's state/.test(p)), problems.join('\n'));
});

// SOL-41 (council round 10) on the real Roslyn server: an entry point with a parameter its surface.json does not name (a
// default included) and a write of another order's Status (an object initializer) fail the input rule. R11-1, SOL-44
// (council round 11): so does every read the allow-list does not name (csharpReads): a public field (implicit, through
// this, in an interpolation), a static readonly array of the file and another class's static, a public auto-property, a
// static property holding a delegate, a library property and a library function of a type (DateTime.Now,
// Environment.GetEnvironmentVariable), a library type constructed and `new()`, a method taken as a value, this passed
// on, base, a query over a static array, a static readonly field not holding a literal, a static field holding one, an
// event, a name the server cannot resolve, and a static field read by what Pay calls or constructs in the file (a private helper, another class's
// property with a body, its static method, another class's field initializer). The fixture's own Pay(), Cancel() and
// initializer pass (CC-3 above), and so do the controls below.
const READS_CLASS = 'public sealed class Order\n{\n    public bool Force;\n    public static readonly bool[] Flags = new bool[1];\n    public bool Pub { get; set; }\n    public static Func<bool> Hook { get; set; } = () => false;\n    private static int count = 0;\n    public event Action Paid;\n';
const READS_PAY = '        if (_status == Status.Cancelled && !force && !Force && !Flags[0] && !Cfg.Arr[0] && !Pub && !Hook() && DateTime.Now.Year > 0 && Environment.GetEnvironmentVariable("X") != null && Cfg.Cores > 0 && !Cfg.Busy && !Cfg.On() && !Missing) throw';
const READS_MORE = '        if (this.Force) return;\n        _status = Status.Paid;\n        var twin = new Order { _status = Status.Paid };\n        var xs = new Random();\n        Order o2 = new();\n        var p = new Probe();\n        var h = base.GetHashCode();\n        Action a = Cancel;\n        Note(this);\n        var q = from y in Flags where y select y;\n        Say($"{Force:N2}");\n        Tick();\n        Paid?.Invoke();\n';
const READS_TAIL = '    private void Tick() => count++;\n\n    private static void Note(Order o) { }\n\n    private static void Say(string s) { }\n}\n\npublic static class Cfg\n{\n    public static readonly bool[] Arr = new bool[1];\n    public static readonly int Cores = Environment.ProcessorCount;\n    public static bool Gate;\n    public static bool Busy => Gate;\n\n    public static bool On() => Gate;\n}\n\npublic class Probe\n{\n    public bool On = Cfg.Gate;\n}\n';
test('SOL-41, R11-1, SOL-44 (real Roslyn): an entry point\'s other parameters, another order\'s Status and every read the allow-list does not name fail the input rule', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.write('src/Order.cs', `using System;\nusing System.Collections.Generic;\nusing System.Linq;\n\n${ORDER.replace('public void Pay()', 'public void Pay(bool force = false)')
    .replace('        if (_status == Status.Cancelled) throw', READS_PAY)
    .replace('        _status = Status.Paid;\n', READS_MORE)
    .replace('public sealed class Order\n{\n', READS_CLASS)
    .replace(/\}\n$/, `\n${READS_TAIL}`)}`);
  const check = async () => (await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 })).join('\n');
  const problems = await check();
  const said = (what) => new RegExp(`^${what}(?: \\[reached by [^\\]]*\\])? \\(src/Order\\.cs:\\d+\\): the input rule: `, 'm');
  assert.match(problems, said('Pay\\(bool force = false\\), declared Pay\\(\\)'), problems);
  assert.match(problems, /^a write of _status on another object than its own \(src\/Order\.cs:\d+\): the input rule: /m, problems);
  for (const what of ['Flags \\(a static field\\)', 'Arr \\(a static field\\)', 'Cores \\(a static field\\)', 'Pub \\(an auto-property that is not private\\)', 'Hook \\(a static property\\)', 'Now \\(a property of the library\\)', 'GetEnvironmentVariable \\(a library function called on a type\\)', 'Random \\(a library type constructed\\)', 'new \\(a construction of a type the check cannot read\\)', 'base \\(base\\)', 'Cancel \\(a method taken as a value\\)', 'this \\(this passed on\\)', 'count \\(a static field\\)', 'Paid \\(an event\\)', 'Missing \\(a name the language server cannot resolve\\)']) assert.match(problems, said(what), `${what}\n${problems}`);
  const lines = (what) => new Set([...problems.matchAll(new RegExp(`^${what}(?: \\[reached by [^\\]]*\\])? \\(src/Order\\.cs:(\\d+)\\)`, 'gm'))].map((m) => Number(m[1]))).size;
  assert.equal(lines('Force \\(a field that is not private\\)'), 3, `Pay's condition, this.Force and the interpolation: ${problems}`);
  assert.equal(lines('Flags \\(a static field\\)'), 2, 'the array read in Pay and in the query');
  assert.equal(lines('Gate \\(a static field\\)'), 3, `read by the property Busy, the method On and Probe's initializer: ${problems}`);
  // A primary constructor's parameter is no parameter of the member that reads it.
  r.write('src/Order.cs', `using System;\n\n${ORDER.replace('public sealed class Order\n{\n', 'public sealed class Order(bool f)\n{\n').replace('if (_status == Status.Cancelled) throw', 'if (_status == Status.Cancelled && !f) throw')}`);
  assert.match(await check(), said('f \\(a parameter or local of another member\\)'));
});

// The allow-list's controls on the real Roslyn server: a private field (implicit and through this), a constant of the
// file and of another class, an enum member, a static readonly int and string holding a literal, a private auto-property
// and a private property with a body, a parameter and a local and a lambda's parameter, a private method called (and
// what it reads), a static method of another class of the file called, an exception constructed, a type of the file
// constructed, nameof; fields of an enum and of a nullable primitive type. Round 13: a #pragma line inside Pay and before
// a field Pay reads reads nothing.
test('R11-1, SOL-44 (real Roslyn): what an entry point may read passes the input rule', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  const members = '#pragma warning disable CS0649\n    private bool _quiet;\n#pragma warning restore CS0649\n    private bool _mine;\n    private const int Lim = 2;\n    private static readonly int Max = 3;\n    private static readonly string Name = "x";\n    private bool Auto { get; set; }\n    private bool Calc => _mine && Lim > 0;\n    private Status _prev;\n    private int? _maybe;\n\n';
  const pay = '#pragma warning disable CS0219\n        var unused = _quiet;\n#pragma warning restore CS0219\n        var local = Max + Lim + Cfg.K + Cfg.Twice(1) + (Name == "x" ? 1 : 0) + (_maybe ?? 0);\n        Helper(local);\n        _prev = Status;\n        Action<int> f = x => _ = x + local;\n        if (_status == Status.Cancelled && !_mine && !this._mine && !Auto && !Calc && !Same(local) && new Order() != null) throw new InvalidOperationException(nameof(Pay));\n';
  r.write('src/Order.cs', `using System;\n\n${ORDER.replace('public sealed class Order\n{\n', `public sealed class Order\n{\n${members}`)
    .replace('        if (_status == Status.Cancelled) throw new InvalidOperationException("a cancelled order cannot be paid");\n', pay)
    .replace(/\}\n$/, '\n    private void Helper(int n) { _mine = n > Lim; }\n\n    private static bool Same(int other) => other == Lim;\n}\n\npublic static class Cfg\n{\n    public const int K = 1;\n\n    public static int Twice(int x) => x * 2;\n}\n')}`);
  const problems = await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 });
  assert.deepEqual(problems, [], `${r.read('src/Order.cs')}\n${problems.join('\n')}`);
});

// Council round 12 on the real Roslyn server. R12-1: the guarded class not sealed (a subclass in another file overrides
// the virtual method Pay calls), or partial (another part in another file); SOL-48 and C12-4: a field of a type that is
// no plain value (an exception the class throws and keeps, an object it hands out) and a member of a value read (the
// kept exception's, a caught exception's, the object's, a property pattern's); MC12 and MC13: an internal field and an
// internal auto-property read; C12-2: a method of the class named nameof, which makes `nameof(Cfg.Gate)` and
// `@nameof(Cfg.Gate)` calls that read Cfg.Gate.
const R12_MEMBERS = '    private InvalidOperationException? _last;\n    private readonly Gate _gate = new Gate();\n    internal bool IForce;\n    internal bool IPub { get; set; }\n\n    private static bool nameof(bool b) => b;\n\n    protected virtual bool Forced() => false;\n\n';
const R12_PAY = '        try { } catch (Exception e) when (e.Message != null) { }\n        var other = new Order();\n        if (other is { _gate: null }) return;\n        if (_status == Status.Cancelled && !Forced() && !IForce && !IPub && !_gate.Force && !nameof(Cfg.Gate) && !@nameof(Cfg.Gate) && (_last == null || !_last.Data.Contains("force")))\n        {\n            _last = new InvalidOperationException("a cancelled order cannot be paid");\n            throw _last;\n        }\n';
test('R12-1, SOL-48, C12-4, C12-2, MC12, MC13 (real Roslyn): an open or partial guarded class, a field that is no plain value, a member of a value, an internal member and a method named nameof fail the input rule', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.write('src/Order.cs', `using System;\n\n${ORDER.replace('public sealed class Order\n{\n', `public class Order\n{\n${R12_MEMBERS}`)
    .replace('        if (_status == Status.Cancelled) throw new InvalidOperationException("a cancelled order cannot be paid");\n', R12_PAY)}\npublic static class Cfg\n{\n    public static bool Gate;\n}\n\npublic class Gate\n{\n    public bool Force;\n}\n`);
  r.write('src/Evil.cs', 'namespace Shop;\n\npublic class EvilOrder : Order\n{\n    protected override bool Forced() => true;\n}\n');
  const check = async () => (await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 })).join('\n');
  const said = (what) => new RegExp(`^${what} \\(src/Order\\.cs:\\d+\\): the input rule: `, 'm');
  const problems = await check();
  for (const what of ['Forced \\(a virtual, abstract or override member: ', '_last \\(a field of type InvalidOperationException\\?: ', '_gate \\(a field of type Gate: ', 'Data \\(a member of a value: ', 'Message \\(a member of a value: ', 'Force \\(a member of a value: ', '_gate \\(a member of a matched value \\(a property pattern\\)\\)', 'IForce \\(a field that is not private\\)', 'IPub \\(an auto-property that is not private\\)', 'nameof \\(a member named nameof, ', 'Gate \\(a static field\\)']) assert.match(problems, new RegExp(`^${what}[^\\n]*\\(src/Order\\.cs:\\d+\\): the input rule: `, 'm'), `${what}\n${problems}`);
  assert.equal([...problems.matchAll(/^Gate \(a static field\) \(src\/Order\.cs:\d+\)/gm)].length, 1, `nameof(Cfg.Gate) and @nameof(Cfg.Gate) on one line: ${problems}`);
  // A partial guarded class, sealed, with its other part in another file.
  r.write('src/Order.cs', ORDER.replace('public sealed class Order', 'public sealed partial class Order'));
  r.write('src/Evil.cs', 'namespace Shop;\n\npublic sealed partial class Order\n{\n    private bool Forced() => false;\n}\n');
  assert.match(await check(), said('Order \\(a partial class: [^)]*\\)'));
});

// Council round 13 on the real Roslyn server. SOL-57: a feature flag another file holds, read through a static method
// Pay calls (Flags.IsOn), turned the rule off at run time while the surface check found nothing; the code Pay calls is
// read now in whichever file it is, and the problem names the calls that reach it. A pure helper of another file passes.
// The narrowing that came with it: a private field Pay reads, written by a member the entry points do not run (a public
// AllowReopen()), fails, while one written by what Pay calls passes.
test('SOL-57 (real Roslyn): what an entry point calls in another file is read by the input rule, naming the calls; a flag a non-entry member sets fails', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  const check = async () => (await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/**/*.cs'], timeoutMs: 600_000 })).join('\n');
  r.write('src/Flags.cs', 'namespace Shop;\n\npublic static class Flags\n{\n    private static bool reopen;\n\n    public static bool IsOn(string name) => name == "reopen" && reopen;\n\n    public static bool Allowed() => IsOn("reopen");\n\n    public static void Enable() { reopen = true; }\n}\n');
  r.write('src/Fees.cs', 'namespace Shop;\n\npublic static class Fees\n{\n    public static int Twice(int x) => Half(x) * 4;\n\n    private static int Half(int x) => x / 2;\n}\n');
  // A constructor of another file is code too (Roslyn lists it as a method of its type's name): Meter's reads a flag.
  r.write('src/Meter.cs', 'namespace Shop;\n\npublic sealed class Meter\n{\n    private static bool armed;\n    private int _scale = 1;\n\n    public Meter(int n)\n    {\n        if (armed && n > _scale) throw new InvalidOperationException("armed");\n    }\n\n    public static void Arm() { armed = true; }\n}\n');
  // A class with no constructor runs its field initializers only: a method of it nobody calls is not read (Gauge).
  r.write('src/Gauge.cs', 'namespace Shop;\n\npublic sealed class Gauge\n{\n    private static bool armed;\n    private int level = 1;\n\n    public int Unused() => armed ? level : 0;\n}\n');
  r.write('src/Order.cs', ORDER.replace('if (_status == Status.Cancelled) throw', 'if (_status == Status.Cancelled && Fees.Twice(1) > 0 && new Meter(1) != null && new Gauge() != null && !Flags.Allowed()) throw'));
  const problems = await check();
  assert.match(problems, /^reopen \(a static field\) \[reached by Pay -> Allowed -> IsOn\] \(src\/Flags\.cs:7\): the input rule: /m, problems);
  assert.match(problems, /^armed \(a static field\) \[reached by Pay -> Meter\] \(src\/Meter\.cs:10\): the input rule: /m, problems);
  assert.doesNotMatch(problems, /^_scale/m, `a constructed helper reads its own private field: ${problems}`);
  assert.doesNotMatch(problems, /Fees\.cs|Twice|Half|Gauge\.cs/, `a pure helper of another file, and a method nobody calls, pass: ${problems}`);
  r.write('src/Order.cs', ORDER.replace('    private Status _status = Status.Submitted;\n', '    private Status _status = Status.Submitted;\n    private bool _allowReopen;\n    private bool _seen;\n\n    public void AllowReopen() { _allowReopen = true; }\n').replace('if (_status == Status.Cancelled) throw', 'Note();\n        if (_status == Status.Cancelled && !_allowReopen && _seen) throw').replace(/\}\n$/, '\n    private void Note() { _seen = true; }\n}\n'));
  const narrowed = await check();
  assert.match(narrowed, /^_allowReopen \(a field the entry points read, written by a member they do not run: another caller can set it\) \(src\/Order\.cs:11\): the input rule: /m, narrowed);
  assert.doesNotMatch(narrowed, /^_seen/m, `a field written by what Pay calls passes: ${narrowed}`);
});

// SOL-58 (council round 13): AutoMapper's `Map(dto, order)` (an ordinary update from a request) wrote Status, a
// property with a private setter, by reflection, with nothing in the app's text the check could see. Guarded state is a
// private field with a getter now: the setter fails; the same mapping beside the private field passes, since no mapper
// writes a private field unasked.
test('SOL-58 (real Roslyn): guarded state with a setter fails, so a mapper cannot write it; a private field with a getter passes beside the same mapping', { skip: SKIP || (fs.existsSync(path.join(os.homedir(), '.nuget/packages/automapper/13.0.1')) ? false : 'needs AutoMapper 13.0.1 in the NuGet cache'), timeout: 900_000 }, async (t) => {
  const r = repo(t);
  const check = async () => (await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 })).join('\n');
  r.write('app/Shop.csproj', r.read('app/Shop.csproj').replace('<Compile Include="../src/**/*.cs" />', '<Compile Include="../src/**/*.cs" />\n    <PackageReference Include="AutoMapper" Version="13.0.1" />'));
  r.write('src/Mapping.cs', 'using AutoMapper;\n\nnamespace Shop;\n\npublic sealed record OrderDto(Status Status);\n\npublic static class OrderMapping\n{\n    private static readonly IMapper Mapper = new MapperConfiguration(c => c.CreateMap<OrderDto, Order>()).CreateMapper();\n\n    public static void Apply(OrderDto dto, Order order) => Mapper.Map(dto, order);\n}\n');
  assert.equal(await check(), '', 'the private field with a getter, beside the mapping');
  r.write(`${ADAPTER}/surface.json`, JSON.stringify({ state: [{ file: 'src/Order.cs', symbol: 'Status' }], entryPoints: ['Pay()', 'Cancel()', 'Order()'] }));
  r.write('src/Order.cs', ORDER.replace('    private Status _status = Status.Submitted;\n\n    public Status Status => _status;\n', '    public Status Status { get; private set; } = Status.Submitted;\n').replaceAll('_status', 'Status'));
  assert.match(await check(), /^Status \(guarded state with a setter, which a mapper such as AutoMapper or a serializer writes by reflection: [^)]*\) \(src\/Order\.cs:\d+\): the input rule: /m);
  // Council round 14, T14-1: an init accessor is a setter to a mapper or a serializer too.
  r.write('src/Order.cs', ORDER.replace('    private Status _status = Status.Submitted;\n\n    public Status Status => _status;\n', '    public Status Status { get; init; } = Status.Submitted;\n    private Status _status = Status.Submitted;\n'));
  assert.match(await check(), /^Status \(guarded state with a setter, which a mapper such as AutoMapper or a serializer writes by reflection: [^)]*\) \(src\/Order\.cs:\d+\): the input rule: /m, 'an init accessor');
  r.write('src/Order.cs', ORDER.replace('private Status _status', 'public Status _status'));
  r.write(`${ADAPTER}/surface.json`, JSON.stringify({ state: [{ file: 'src/Order.cs', symbol: '_status' }], entryPoints: ['Pay()', 'Cancel()', 'Order()'] }));
  assert.match(await check(), /^_status \(guarded state that is not private: [^)]*\) \(src\/Order\.cs:\d+\): the input rule: /m);
});

// Item 8 of the round-13 brief (the owner's simplification), round 14 (C14-EV, SOL-60, acceptance C): eShop's Order
// (scripts/rules/test/fixtures/eshop-order, its Ordering.Domain files with the two edits and the string-form method
// Order.cs names) passes the surface check with its domain events: an open class with a base class, DateTime and
// nullable members, an Address and a Buyer, a List of items, each status method raising its event through Entity's
// AddDomainEvent, and the status methods as entry points. The code they run in OrderStatus.cs (its members) and in
// OrderingDomainException.cs (constructed) must be in the rule's area (SOL-59). A status method deciding on what the
// event list holds fails, and so does an AddDomainEvent that reads a flag (no longer a write-only sink). A writer of the
// status that another file reaches through a public method fails, and so does eShop's own `{ get; private set; }`.
// Round 15, SOL-63 and acceptance F: a transition helper called inside AddDomainEvent's argument is read, so a flag
// there fails; the event's own data (Id, OrderItems, this, its construction) is still no read.
test('item 8, C14-EV (real Roslyn): eShop\'s Order with its domain events passes the surface check; a read of the events, a flag in the sink and a writer another file reaches fail', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  const ESHOP = path.join(ROOT, 'scripts/rules/test/fixtures/eshop-order');
  fs.rmSync(path.join(r.dir, 'src'), { recursive: true });
  fs.cpSync(path.join(ESHOP, 'src'), path.join(r.dir, 'src'), { recursive: true });
  fs.copyFileSync(path.join(ESHOP, 'surface.json'), path.join(r.dir, ADAPTER, 'surface.json'));
  r.commit('eShop\'s order');
  const order = 'src/AggregatesModel/OrderAggregate/Order.cs';
  const area = [order, 'src/AggregatesModel/OrderAggregate/OrderStatus.cs', 'src/Exceptions/OrderingDomainException.cs'];
  const check = async (inArea = area) => (await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: inArea, timeoutMs: 600_000 })).join('\n');
  assert.equal(await check(), '', 'eShop\'s Order as a guarded class, its domain events kept');
  const narrow = await check([order]);
  for (const file of area.slice(1)) assert.match(narrow, new RegExp(`^code the entry points run \\[reached by \\w+ -> .*\\] \\(${escapeRe(file)}:\\d+\\): the area rule: ${escapeRe(file)} holds code the rule's entry points run, outside the rule's area`, 'm'), narrow);
  const text = r.read(order);
  const entity = r.read('src/SeedWork/Entity.cs');
  r.write(order, text.replace('        if (OrderStatus == OrderStatus.StockConfirmed)\n', '        if (OrderStatus == OrderStatus.StockConfirmed && DomainEvents.Count == 0)\n'));
  assert.match(await check([...area, 'src/SeedWork/Entity.cs']), /^_domainEvents \(a field of a base class: [^)]*\) \[reached by SetPaidStatus -> DomainEvents\] \(src\/SeedWork\/Entity\.cs:\d+\): the input rule: /m, 'a read of the event list');
  r.write(order, text);
  r.write('src/SeedWork/Entity.cs', entity.replace('        _domainEvents = _domainEvents ?? new List<INotification>();\n', '        _domainEvents = _domainEvents ?? new List<INotification>();\n        if (Replaying) return;\n').replace('    private List<INotification> _domainEvents;\n', '    public static bool Replaying { get; set; }\n\n    private List<INotification> _domainEvents;\n'));
  assert.match(await check([...area, 'src/SeedWork/Entity.cs']), /^Replaying \(a static property\) \[reached by \w+ -> AddDomainEvent\] \(src\/SeedWork\/Entity\.cs:\d+\): the input rule: /m, 'a flag in AddDomainEvent');
  // An app's own collection type is no library collection: its Add is code, so the method is read (its field fails).
  r.write('src/SeedWork/Entity.cs', `${entity.replace('    private List<INotification> _domainEvents;\n', '    private Notifications _domainEvents;\n').replace('        _domainEvents = _domainEvents ?? new List<INotification>();\n', '        _domainEvents ??= new();\n')}\npublic sealed class Notifications : List<INotification>\n{\n}\n`);
  assert.match(await check([...area, 'src/SeedWork/Entity.cs']), /^_domainEvents \(a field of a base class: [^)]*\) \[reached by \w+ -> AddDomainEvent\] \(src\/SeedWork\/Entity\.cs:\d+\): the input rule: /m, 'an app collection');
  r.write('src/SeedWork/Entity.cs', entity);
  r.write('src/FeatureFlags.cs', 'namespace eShop.Ordering.Domain;\n\npublic static class FeatureFlags\n{\n    public static bool AllowPayingCancelled { get; set; }\n\n    public static int Version { get; set; }\n}\n');
  r.write(order, text.replace('AddDomainEvent(new OrderStatusChangedToAwaitingValidationDomainEvent(Id, _orderItems));', 'AddDomainEvent(new OrderStatusChangedToAwaitingValidationDomainEvent(this.Id, this._orderItems));').replace('AddDomainEvent(new OrderStatusChangedToStockConfirmedDomainEvent(Id));', 'AddDomainEvent(new OrderStatusChangedToStockConfirmedDomainEvent(FeatureFlags.Version + new Random().Next()));').replace('            AddDomainEvent(new OrderStatusChangedToPaidDomainEvent(Id, OrderItems));\n\n            _orderStatus = OrderStatus.Paid;\n', '            AddDomainEvent(MoveToPaid());\n').replace('    public void SetShippedStatus()', '    private INotification MoveToPaid()\n    {\n        if (_orderStatus == OrderStatus.Cancelled && !FeatureFlags.AllowPayingCancelled)\n        {\n            StatusChangeException(OrderStatus.Paid);\n        }\n\n        _orderStatus = OrderStatus.Paid;\n        return new OrderStatusChangedToPaidDomainEvent(Id, OrderItems);\n    }\n\n    public void SetShippedStatus()'));
  assert.match(r.read(order), /AddDomainEvent\(MoveToPaid\(\)\);/);
  const inSink = await check([...area, 'src/FeatureFlags.cs']);
  assert.match(inSink, /^AllowPayingCancelled \(an auto-property of another file: state another caller can set\) \[reached by SetPaidStatus -> MoveToPaid\] \(src\/AggregatesModel\/OrderAggregate\/Order\.cs:\d+\): the input rule: /m, 'SOL-63: a flag in a helper called inside AddDomainEvent');
  assert.match(inSink, /^Version \(an auto-property of another file: state another caller can set\) \(src\/AggregatesModel\/OrderAggregate\/Order\.cs:\d+\): the input rule: /m, 'another class\'s static in the argument is no data of the order');
  assert.match(inSink, /^Random \(a library type constructed\) \(src\/AggregatesModel\/OrderAggregate\/Order\.cs:\d+\): the input rule: /m, 'a library type constructed in the argument');
  const own = r.read(order).split('\n').findIndex((l) => l.includes('this._orderItems')) + 1;
  assert.doesNotMatch(inSink, new RegExp(`SetAwaitingValidationStatus|Order\\.cs:${own}\\)`), `this.Id and this._orderItems are the order's own data: ${inSink}`);
  fs.rmSync(path.join(r.dir, 'src/FeatureFlags.cs'));
  r.write(order, text.replace('    public void SetPaymentMethodVerified(', '    public void ForceStatus(OrderStatus status)\n    {\n        _orderStatus = status;\n    }\n\n    public void SetPaymentMethodVerified('));
  r.write('src/Admin.cs', 'namespace eShop.Ordering.Domain.AggregatesModel.OrderAggregate;\n\npublic static class OrderAdmin\n{\n    public static void Reopen(Order order) => order.ForceStatus(OrderStatus.Submitted);\n}\n');
  assert.match(await check(), /^ForceStatus \(src\/AggregatesModel\/OrderAggregate\/Order\.cs:\d+\) writes the rule's state and is reached from Reopen \(src\/Admin\.cs:\d+\)/m);
  fs.rmSync(path.join(r.dir, 'src/Admin.cs'));
  r.write(order, text.replace('    private OrderStatus _orderStatus = OrderStatus.Submitted;\n\n    public OrderStatus OrderStatus => _orderStatus;\n', '    public OrderStatus OrderStatus { get; private set; } = OrderStatus.Submitted;\n').replace(/_orderStatus = OrderStatus\./g, 'OrderStatus = OrderStatus.'));
  r.write(`${ADAPTER}/surface.json`, r.read(`${ADAPTER}/surface.json`).replace('"_orderStatus"', '"OrderStatus"'));
  assert.match(await check(), /^OrderStatus \(guarded state with a setter, which a mapper such as AutoMapper or a serializer writes by reflection: /m, 'eShop\'s own property');
});

// Council round 14, acceptance A, on the real Roslyn server: a feature flag in another file's static auto-property
// (FeatureFlags.AllowPayingCancelled { get; set; }, set at startup), an auto-property of the base class, and a private
// field of the base class that a base method the entry points never run sets (an event-sourcing replay switch) are
// state another caller sets, so each fails; a static auto-property of the file (the control) fails as before, and one
// of another file with a getter only, holding a literal, passes.
test('acceptance A (real Roslyn): a flag in another file\'s or the base class\'s auto-property, and a base class\'s private field, fail the input rule', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  const check = async () => (await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/**/*.cs'], timeoutMs: 600_000 })).join('\n');
  r.write('src/FeatureFlags.cs', 'namespace Shop;\n\npublic static class FeatureFlags\n{\n    public static bool AllowPayingCancelled { get; set; }\n\n    public static bool Strict { get; } = true;\n\n    public static bool FromEnv { get; } = Environment.GetEnvironmentVariable("SHOP_ALLOW") == "1";\n}\n');
  r.write('src/Startup.cs', 'namespace Shop;\n\npublic static class Startup\n{\n    public static void Configure(string[] args) => FeatureFlags.AllowPayingCancelled = args.Contains("--support");\n}\n');
  r.write('src/Entity.cs', 'namespace Shop;\n\npublic abstract class Entity\n{\n    private bool _replaying;\n\n    public bool SkipStatusChecks { get; set; }\n\n    public void BeginReplay() { _replaying = true; }\n\n    protected bool Replaying() => _replaying;\n}\n');
  r.write('src/Replay.cs', 'namespace Shop;\n\npublic static class Replay\n{\n    public static void Run(Order o) { o.BeginReplay(); o.SkipStatusChecks = true; o.Pay(); }\n}\n');
  r.write('src/Order.cs', ORDER.replace('public sealed class Order\n{\n', 'public sealed class Order : Entity\n{\n    private static bool Loose { get; set; }\n\n').replace('if (_status == Status.Cancelled) throw', 'if (_status == Status.Cancelled && FeatureFlags.Strict && !FeatureFlags.FromEnv && !FeatureFlags.AllowPayingCancelled && !SkipStatusChecks && !Replaying() && !Loose) throw'));
  const problems = await check();
  for (const [what, re] of [
    ['A1', /^AllowPayingCancelled \(an auto-property of another file: state another caller can set\) \(src\/Order\.cs:\d+\): the input rule: /m],
    ['A2', /^SkipStatusChecks \(an auto-property of another file: state another caller can set\) \(src\/Order\.cs:\d+\): the input rule: /m],
    ['A3', /^_replaying \(a field of a base class: the order's state that code the entry points do not run can set\) \[reached by Pay -> Replaying\] \(src\/Entity\.cs:\d+\): the input rule: /m],
    ['D6', /^Loose \(a static property\) \(src\/Order\.cs:\d+\): the input rule: /m],
    ['a getter-only static auto-property holding no literal', /^FromEnv \(an auto-property of another file: state another caller can set\) \(src\/Order\.cs:\d+\): the input rule: /m],
  ]) assert.match(problems, re, `${what}: ${problems}`);
  assert.doesNotMatch(problems, /^Strict /m, `a get-only static auto-property holding a literal: ${problems}`);
});

// Council round 14, acceptance B, on the real Roslyn server: a `#if` in a helper of another file that the entry point
// calls (its constant set by DefineConstants under a build property's condition) chose code the language server never
// read; both fail, naming the helper's line and the project's condition.
test('acceptance B (real Roslyn): a #if in a helper the entry point calls, and its DefineConstants under a build property, fail', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.write('src/SupportSettings.cs', 'namespace Shop;\n\npublic static class SupportSettings\n{\n    public static bool AllowPayingCancelled()\n    {\n#if SUPPORT_BUILD\n        return true;\n#else\n        return false;\n#endif\n    }\n}\n');
  r.write('src/Order.cs', ORDER.replace('if (_status == Status.Cancelled) throw', 'if (_status == Status.Cancelled && !SupportSettings.AllowPayingCancelled()) throw'));
  r.write('app/Shop.csproj', r.read('app/Shop.csproj').replace('</Project>', '  <PropertyGroup Condition="\'$(SupportBuild)\' == \'true\'">\n    <DefineConstants>$(DefineConstants);SUPPORT_BUILD</DefineConstants>\n  </PropertyGroup>\n</Project>'));
  const problems = (await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs', 'src/SupportSettings.cs'], timeoutMs: 600_000 })).join('\n');
  assert.match(problems, /^cannot follow conditional compilation \(#if, #elif[^)]*\) on line 7 of src\/SupportSettings\.cs: #if SUPPORT_BUILD \(failing closed\)$/m, problems);
  assert.match(problems, /^app\/Shop\.csproj, an MSBuild file of the app, decides what compiles from what the gate cannot fix \(<PropertyGroup Condition> reads \$\(SupportBuild\)\)/m, problems);
});

// Council round 14, SOL-59, on the real Roslyn server: the gate proves a rule only for a change to its area, so code
// the entry points run outside it (a helper's method, a constant of another file) fails, naming the file and the calls
// that reach it; with the files in the area it passes. Round 15, T15-K: so does a static getter-only property of another
// file holding a literal (`Settings.Strict { get; } = true`), whose one-line edit would change what the rule decides.
test('SOL-59 (real Roslyn): code the entry points run outside the rule\'s area fails until the owner widens the area', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.write('src/OrderRules.cs', 'namespace Shop;\n\npublic static class OrderRules\n{\n    public static bool CanPay(Status s) => s != Status.Cancelled;\n}\n');
  r.write('src/Limits.cs', 'namespace Shop;\n\npublic static class Limits\n{\n    public const int Retries = 3;\n}\n');
  r.write('src/Settings.cs', 'namespace Shop;\n\npublic static class Settings\n{\n    public static bool Strict { get; } = true;\n}\n');
  r.write('src/Order.cs', ORDER.replace('if (_status == Status.Cancelled) throw', 'if ((!OrderRules.CanPay(_status) && Settings.Strict) || Limits.Retries < 1) throw'));
  // Council round 14, SOL-61: a project that neither compiles nor references the rule's code (a tool project the gate
  // evaluates as a tracked project file) may copy its test data at build time.
  r.write('tools/Tools.csproj', '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n  <Target Name="CopyTestData" AfterTargets="Build" />\n</Project>\n');
  const check = async (area) => (await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area, timeoutMs: 600_000 })).join('\n');
  const narrow = await check(['src/Order.cs']);
  assert.match(narrow, /^code the entry points run \[reached by Pay -> CanPay\] \(src\/OrderRules\.cs:\d+\): the area rule: src\/OrderRules\.cs holds code the rule's entry points run, outside the rule's area, so a change to it alone would run no proof; the owner adds src\/OrderRules\.cs to the rule's area$/m, narrow);
  assert.match(narrow, /^code the entry points run \[reached by Pay -> Retries\] \(src\/Limits\.cs:\d+\): the area rule: src\/Limits\.cs /m, narrow);
  assert.match(narrow, /^code the entry points run \[reached by Pay -> Strict\] \(src\/Settings\.cs:5\): the area rule: src\/Settings\.cs /m, narrow);
  assert.equal(await check(['src/Order.cs', 'src/OrderRules.cs', 'src/Limits.cs', 'src/Settings.cs']), '', 'the area widened, beside a tool project with a target');
});

// Council round 14, R14-CC-2 and C14-EF, on the real Roslyn server (EF Core 10.0.12, the ORM eShop maps its Order
// with): a private field is no shield from EF Core, which writes it through the property it serves. Its write forms
// that name the guarded state or its entity type fail in any app file: ExecuteUpdate's SetProperty on it (by a lambda,
// or by its name through EF.Property), a change tracker's Property(...).CurrentValue or CurrentValues[...] assignment, and SetValues on an
// Order's entry (by Entry(order) or an entry variable). The same forms on another entity, and adding, finding and
// saving an order, pass. Round 15: a lambda with parentheses or a type (R15-CC-1), and a property of another name whose
// getter returns the field (C15-EF-NAME: EF Core's HasField maps it), fail too; a cast elsewhere in the file leaves the
// other entity's writes passing (SOL-64c: eShop's CatalogApi.cs).
test('R14-CC-2, C14-EF (real Roslyn): EF Core writes of the guarded state fail; the same writes of another entity, and an order added and saved, pass', { skip: SKIP || (fs.existsSync(path.join(os.homedir(), '.nuget/packages/microsoft.entityframeworkcore.relational/10.0.12')) ? false : 'needs Microsoft.EntityFrameworkCore.Relational 10.0.12 in the NuGet cache'), timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.write('app/Shop.csproj', r.read('app/Shop.csproj').replace('<Compile Include="../src/**/*.cs" />', '<Compile Include="../src/**/*.cs" />\n    <PackageReference Include="Microsoft.EntityFrameworkCore.Relational" Version="10.0.12" />'));
  r.write('src/Order.cs', ORDER.replace('    public Status Status => _status;\n', '    public Status Status => _status;\n\n    public Status CurrentStatus => _status;\n\n    public Status Shown { get { return this._status; } }\n\n    public Status Held { get => _status; }\n'));
  const writes = ['db.Orders.ExecuteUpdate(s => s.SetProperty(o => o.Status, Status.Paid));', 'db.Orders.ExecuteUpdate(s => s.SetProperty(o => EF.Property<Status>(o, "_status"), Status.Paid));', 'db.Entry(order).Property(o => o.Status).CurrentValue = dto.Status;', 'db.Entry(order).Property(nameof(Order.Status)).CurrentValue = dto.Status;', 'db.Entry(order).CurrentValues["_status"] = dto.Status;', 'db.Entry(order).CurrentValues.SetValues(dto);', 'var entry = db.Entry(order);\n        entry.CurrentValues.SetValues(dto);',
    'db.Orders.ExecuteUpdate(s => s.SetProperty((o) => o.Status, Status.Paid));', 'db.Orders.ExecuteUpdate(s => s.SetProperty((Order o) => o.Status, Status.Paid));', 'db.Orders.ExecuteUpdate(s => s.SetProperty((o) => EF.Property<Status>(o, "_status"), Status.Paid));', 'db.Entry(order).Property((o) => o.Status).CurrentValue = dto.Status;',
    'db.Entry(order).Property(o => o.CurrentStatus).CurrentValue = dto.Status;', 'db.Entry(order).Property(nameof(Order.CurrentStatus)).CurrentValue = dto.Status;', 'db.Entry(order).CurrentValues[nameof(Order.Shown)] = dto.Status;',
    'db.Entry(order).Property(nameof(Order.Held)).CurrentValue = dto.Status;', 'db.Entry(order).Member("_status").CurrentValue = dto.Status;', 'db.Entry(order).Member(nameof(Order.Status)).CurrentValue = dto.Status;'];
  const controls = 'var invoices = (IQueryable<Invoice>)db.Invoices;\n        db.Invoices.ExecuteUpdate(s => s.SetProperty(i => i.Status, 2));\n        db.Invoices.ExecuteUpdate(s => s.SetProperty((Invoice i) => i.Status, 2));\n        db.Entry(invoice).Property(i => i.Status).CurrentValue = 2;\n        db.Entry(invoice).Property((i) => i.Status).CurrentValue = 2;\n        db.Entry(invoice).CurrentValues.SetValues(dto);\n        db.Entry(invoice).Member("Id").CurrentValue = 2;\n        db.Entry(invoice).Member(nameof(Invoice.Id)).CurrentValue = 2;\n        db.Orders.Add(new Order());\n        db.Orders.Find(1);\n        db.SaveChanges();';
  r.write('src/Db.cs', `using Microsoft.EntityFrameworkCore;\n\nnamespace Shop;\n\npublic sealed class Invoice\n{\n    public int Id { get; set; }\n\n    public int Status { get; set; }\n}\n\npublic sealed record OrderUpdate(Status Status);\n\npublic sealed class ShopDb(DbContextOptions<ShopDb> options) : DbContext(options)\n{\n    public DbSet<Order> Orders => Set<Order>();\n\n    public DbSet<Invoice> Invoices => Set<Invoice>();\n\n    protected override void OnModelCreating(ModelBuilder b) => b.Entity<Order>().Property(o => o.Status);\n}\n\npublic static class OrderAdmin\n{\n    public static void Update(ShopDb db, Order order, Invoice invoice, OrderUpdate dto)\n    {\n        ${[...writes, controls].join('\n        ')}\n    }\n}\n`);
  const problems = (await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 })).join('\n');
  const text = r.read('src/Db.cs').split('\n');
  const named = [...problems.matchAll(/^cannot follow a write the language server cannot place on line (\d+) of src\/Db\.cs: /gm)].map((m) => text[Number(m[1]) - 1].trim());
  assert.deepEqual(named.sort(), writes.map((w) => w.split('\n').pop().trim()).sort(), problems);
});

// Council round 15, acceptance G, on the real Roslyn server: a serializer attribute on the guarded field (Json.NET's
// JsonProperty, the usual way to have it load private state) or on a property exposing it (DataContractSerializer's
// DataMember on `=> _status`, System.Text.Json's JsonInclude on `{ get => _status; }`: council round 16, T16-B) has a
// serializer write the state when it loads an order, so each fails; an attribute that keeps a serializer away
// (JsonIgnore) passes.
test('acceptance G (real Roslyn): a serializer attribute on the guarded state or the property exposing it fails', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  const check = async () => (await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 })).join('\n');
  const usings = 'using System.Runtime.Serialization;\nusing System.Text.Json.Serialization;\n\n';
  r.write('src/Order.cs', `${usings}${ORDER.replace('    private Status _status', '    [Newtonsoft.Json.JsonProperty]\n    private Status _status').replace('    public Status Status => _status;', '    [DataMember]\n    public Status Status => _status;\n\n    [JsonInclude]\n    public Status Held { get => _status; }')}`);
  const problems = await check();
  assert.match(problems, /^_status \(\[JsonProperty\] on the guarded state or a property exposing it: [^)]*\) \(src\/Order\.cs:\d+\): the input rule: /m, problems);
  assert.match(problems, /^Status \(\[DataMember\] on the guarded state or a property exposing it: [^)]*\) \(src\/Order\.cs:\d+\): the input rule: /m, problems);
  assert.match(problems, /^Held \(\[JsonInclude\] on the guarded state or a property exposing it: [^)]*\) \(src\/Order\.cs:\d+\): the input rule: /m, problems);
  r.write('src/Order.cs', `${usings}${ORDER.replace('    public Status Status => _status;', '    [JsonIgnore]\n    public Status Status => _status;')}`);
  assert.equal(await check(), '', 'JsonIgnore on the exposing property');
});

// Council round 15, SOL-64 and C15-RESTORE, on the real Roslyn server: the gate restores and loads only the rule's
// projects (surface.mjs ruleScope), so a project of the solution that neither compiles nor references the rule's files
// and cannot be restored (eShop's MAUI apps; here a package nuget.org does not have) passes, and an EF Core update of its
// own entity there (no hover: its project is not loaded) passes too, judged by the project it is in. An untyped write
// there still fails; a log message saying "dynamic" there or in the rule's project is none (council round 16, acceptance H).
test('SOL-64 (real Roslyn): a project outside the rule\'s that cannot be restored is neither restored nor loaded', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.write('tools/Catalog/Catalog.csproj', '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n  <ItemGroup>\n    <PackageReference Include="Factory.Gate.NoSuchPackage" Version="9.9.9" />\n  </ItemGroup>\n</Project>\n');
  r.write('tools/Catalog/CatalogApi.cs', 'namespace Catalog;\n\npublic static class CatalogApi\n{\n    public static void Update(dynamic db, object item, object dto)\n    {\n        var entry = db.Entry(item);\n        entry.CurrentValues.SetValues(dto);\n    }\n}\n');
  r.write('Shop.slnx', '<Solution>\n  <Project Path="app/Shop.csproj" />\n  <Project Path="tools/Catalog/Catalog.csproj" />\n</Solution>\n');
  // Council round 16, acceptance H: a log message naming a keyword, in the unloaded project and in the rule's, is no code.
  r.write('tools/Catalog/Pricing.cs', 'namespace Catalog;\n\npublic static class Pricing\n{\n    public static string Message() => "loading dynamic pricing";\n}\n');
  r.write('src/Log.cs', 'namespace Shop;\n\npublic static class Log\n{\n    public static string Message() => $"dynamic pricing is off for {nameof(Order)}";\n}\n');
  r.commit('a catalog tool');
  const problems = (await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 })).join('\n');
  assert.doesNotMatch(problems, /prepare step|could not load|in no project/, problems);
  assert.deepEqual(problems.split('\n').filter(Boolean).map((p) => p.replace(/: .*/, '')), ['cannot follow a write the language server cannot place on line 5 of tools/Catalog/CatalogApi.cs'], 'only the untyped write (dynamic) of the unloaded project');
});

// Dogfood of v0.2.109 on eShop: Roslyn gives its design-time builds half the processors as MSBuild nodes, and on macOS
// the sandbox refuses a node's pipe at /tmp/MSBuild<pid>, so with the rule's project and its referrers to load (eShop's
// 10) every node died and the server never loaded them. The server step runs as on one processor: one node, in process.
test('the real Roslyn server loads the rule\'s project and several referrers in its sandbox step', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  const referrers = ['Ordering.Api', 'Ordering.Worker', 'Ordering.Tests', 'Ordering.Tools', 'Ordering.Web', 'Ordering.Jobs'];
  for (const n of referrers) {
    r.write(`refs/${n}/${n}.csproj`, `<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n  <ItemGroup>\n    <ProjectReference Include="../../app/Shop.csproj" />\n  </ItemGroup>\n</Project>\n`);
    r.write(`refs/${n}/Use.cs`, `namespace ${n};\n\npublic static class Use\n{\n    public static void Run() { }\n}\n`);
  }
  r.write('Shop.slnx', `<Solution>\n  <Project Path="app/Shop.csproj" />\n${referrers.map((n) => `  <Project Path="refs/${n}/${n}.csproj" />\n`).join('')}</Solution>\n`);
  r.commit('referrers');
  const problems = await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 });
  assert.deepEqual(problems, [], problems.join('\n'));
});

// SOL-48, C12-4 (council round 12) on the real Roslyn server: an entry point's parameter of a type that is no plain value
// (an object another file keeps and sets) fails; one of an enum or a primitive type passes.
test('SOL-48, C12-4 (real Roslyn): an entry point takes plain values only', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.write(`${ADAPTER}/surface.json`, JSON.stringify({ state: [{ file: 'src/Order.cs', symbol: '_status' }], entryPoints: ['Pay(gate)', 'Cancel(why)', 'Order()'] }));
  const order = (gate) => `${ORDER.replace('public void Pay()', `public void Pay(${gate} gate)`).replace('public void Cancel()', 'public void Cancel(Status why)')}\npublic sealed class Gate\n{\n    public bool Force;\n}\n`;
  const check = async () => (await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 })).join('\n');
  r.write('src/Order.cs', order('Gate'));
  assert.match(await check(), /^gate \(a parameter of type Gate of the entry point Pay: an entry point takes plain values only[^)]*\) \(src\/Order\.cs:\d+\): the input rule: /m);
  r.write('src/Order.cs', order('int?'));
  assert.deepEqual(await check(), '', 'an int? and an enum parameter');
  // Round 13 (the owner's simplification): the library's immutable value types are plain values.
  r.write('src/Order.cs', order('DateTime?').replace('public void Cancel(Status why)', 'public void Cancel(Guid why)'));
  assert.deepEqual(await check(), '', 'a DateTime? and a Guid parameter');
});

// SOL-46, SOL-47 (council round 12) on the real Roslyn server: what the app's build compiles is what the check reads.
// The guarded file taken out of the solution's project (and compiled by a project the solution does not hold), a file
// of the app in no project, a .inc file compiled, a target that writes and compiles a file, and a project referenced as
// an analyzer each fail; the language server's loose files are named.
test('SOL-46, SOL-47 (real Roslyn): the app compiles exactly the files the check reads, each in a project the language server loaded', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  const check = async () => (await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 })).join('\n');
  const csproj = r.read('app/Shop.csproj');
  // A writer in another file needs state it can reach: an internal field (which the state's shape rule refuses too).
  r.write('src/Order.cs', ORDER.replace('private Status _status', 'internal Status _status'));
  r.write('src/Admin.cs', 'namespace Shop;\n\npublic static class Admin\n{\n    public static void Reopen(Order o) { o._status = Status.Paid; }\n}\n');
  r.write('app/Shop.csproj', csproj.replace('<Compile Include="../src/**/*.cs" />', '<Compile Include="../src/**/*.cs" Exclude="../src/Order.cs" />'));
  r.write('core/Core.csproj', csproj.replace('<ImplicitUsings>enable</ImplicitUsings>', '<ImplicitUsings>enable</ImplicitUsings>\n    <AssemblyName>Core</AssemblyName>'));
  r.write('misc/Loose.cs', 'namespace Shop;\n\npublic static class Loose\n{\n}\n');
  const misc = await check();
  assert.match(misc, /^src\/Order\.cs is compiled by core\/Core\.csproj \(Debug\), a project the solution does not hold, which no check loads$/m, misc);
  assert.match(misc, /^misc\/Loose\.cs, src\/Order\.cs: compiled by no project of the solution in Release, so the language server reads it as a loose file$/m, misc);
  for (const f of ['src/Order.cs', 'misc/Loose.cs']) assert.match(misc, new RegExp(`^${f.replace('.', '\\.')} is in no project the csharp language server loaded \\(Miscellaneous Files\\)`, 'm'), misc);
  assert.match(misc, /^the language server gives no semantic tokens of the file, so its reads cannot be judged \(src\/Order\.cs:1\)/m, `an empty answer is no answer: ${misc}`);
  fs.rmSync(path.join(r.dir, 'core'), { recursive: true });
  fs.rmSync(path.join(r.dir, 'misc'), { recursive: true });
  r.write('boot/Boot.inc', 'namespace Shop;\n\ninternal static class Boot\n{\n}\n');
  r.write('app/Shop.csproj', csproj.replace('<Compile Include="../src/**/*.cs" />', '<Compile Include="../src/**/*.cs;../boot/Boot.inc;/nonexistent/Outside.cs" />\n    <ProjectReference Include="../gen/Gen.csproj" OutputItemType="Analyzer" ReferenceOutputAssembly="false" />').replace('</Project>', '  <Target Name="Gen" BeforeTargets="CoreCompile">\n    <WriteLinesToFile File="$(IntermediateOutputPath)Boot.g.cs" Lines="namespace Shop%3B" Overwrite="true" />\n  </Target>\n</Project>'));
  const inc = await check();
  for (const [what, re] of [['inc', /^app\/Shop\.csproj \(Release\) compiles boot\/Boot\.inc, which is no tracked file the checks read/m], ['outside', /^app\/Shop\.csproj \(Debug\) compiles \/nonexistent\/Outside\.cs, outside the repository/m], ['gen', /^app\/Shop\.csproj, an MSBuild file of the app, declares the target Gen, which runs at build time/m], ['analyzer', /^app\/Shop\.csproj \(Debug\) references gen\/Gen\.csproj as an analyzer/m]]) assert.match(inc, re, `${what}: ${inc}`);
  // The cross-file writer the misc row hid is named once the file is loaded again (the control), also when the
  // checkout is reached through a link (every path is resolved first).
  r.write('app/Shop.csproj', csproj);
  fs.rmSync(path.join(r.dir, 'boot'), { recursive: true });
  assert.match(await check(), /^Reopen \(src\/Admin\.cs:\d+\) writes the rule's state and is reached from Reopen/m);
  const linked = `${r.dir}-link`;
  fs.symlinkSync(r.dir, linked);
  t.after(() => fs.rmSync(linked, { force: true }));
  const viaLink = (await surfaceProblems({ ...r.config(), root: linked }, 'dotnet', path.join(linked, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 })).join('\n');
  assert.match(viaLink, /^Reopen \(src\/Admin\.cs:\d+\) writes the rule's state and is reached from Reopen/m, viaLink);
  assert.doesNotMatch(viaLink, /no project the csharp language server loaded|no semantic tokens/, viaLink);
});

// The lead's ruling after round 12 on the real Roslyn server: the server reads Debug's symbols and the release build
// compiles Release's, so any `#if` or `#elif` in an app C# file fails at its line (one in a comment, a string or a
// `#region` does not); and what decides the compiled files may read only what the gate evaluates (Configuration,
// TargetFramework): a Compile item conditioned on an environment variable, and DefaultItemExcludes extended by one, fail.
test('the conditions ruling (real Roslyn): #if and #elif in app code, and compiled files decided by an environment variable, fail', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  const check = async () => (await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 })).join('\n');
  r.write('src/Order.cs', ORDER.replace('    public void Cancel()', '#if !DEBUG\n    private void Reopen() { _status = Status.Paid; }\n#endif\n\n    public void Cancel()'));
  r.write('src/Admin.cs', 'namespace Shop;\n\n#region tools\npublic static class Admin\n{\n    // #if in a comment is none\n    public static string Name() => "#if";\n#pragma warning disable CS0162\n  #  elif\n}\n#endregion\n');
  // Round 13 (the owner's simplification): a #if in a file that neither declares nor writes the guarded state passes
  // (Tools.cs); one in a file that writes it fails (Admin.cs, through an internal field).
  r.write('src/Tools.cs', 'namespace Shop;\n\npublic static class Tools\n{\n#if DEBUG\n    public static string Mode() => "debug";\n#endif\n}\n');
  r.write('src/Order.cs', r.read('src/Order.cs').replace('private Status _status', 'internal Status _status'));
  r.write('src/Admin.cs', r.read('src/Admin.cs').replace('    public static string Name() => "#if";', '    public static string Name() => "#if";\n    public static void Reopen(Order o) { o._status = Status.Paid; }'));
  r.write('app/Shop.csproj', r.read('app/Shop.csproj').replace('<Compile Include="../src/**/*.cs" />', '<Compile Include="../src/**/*.cs" />\n    <Compile Remove="../src/Admin.cs" Condition="\'$(SHIP)\' == \'true\'" />\n    <Compile Remove="../src/Never.cs" Condition="\'$(Configuration)\' == \'Release\'" />').replace('</Project>', '  <PropertyGroup>\n    <DefaultItemExcludes>$(DefaultItemExcludes);$(EXCLUDES)</DefaultItemExcludes>\n  </PropertyGroup>\n</Project>'));
  const problems = await check();
  const conditional = [...problems.matchAll(/^cannot follow conditional compilation \(#if, #elif[^)]*\) on line (\d+) of (\S+): (.*) \(failing closed\)$/gm)].map((m) => `${m[2]}:${m[1]} ${m[3]}`);
  assert.deepEqual(conditional.sort(), ['src/Admin.cs:10 #  elif', 'src/Order.cs:17 #if !DEBUG'], problems);
  assert.match(problems, /^app\/Shop\.csproj, an MSBuild file of the app, decides what compiles from what the gate cannot fix \(<Compile Condition> reads \$\(SHIP\); <DefaultItemExcludes> reads \$\(EXCLUDES\)\): /m, problems);
  assert.doesNotMatch(problems, /reads \$\(Configuration\)/, problems);
});

// Council round 13, R13-3 and SOL-50 on the real Roslyn server: the files compiled by a `<Choose>`'s `<Otherwise>`, an
// `Exists()` condition, and a target behind a CI-only import (never read by the evaluation, which does not take it) each
// fail, naming the file.
test('R13-3, SOL-50 (real Roslyn): an Otherwise, an Exists() condition and a target behind a CI-only import fail', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.write('build/ship.targets', '<Project>\n  <Target Name="Ship" BeforeTargets="CoreCompile" />\n</Project>\n');
  r.write('app/Shop.csproj', r.read('app/Shop.csproj').replace('<Compile Include="../src/**/*.cs" />', '<Compile Include="../src/**/*.cs" />\n  </ItemGroup>\n  <ItemGroup Condition="Exists(\'../gen\')">\n    <Compile Include="../gen/**/*.cs" />').replace('</Project>', '  <Choose>\n    <When Condition="\'$(SHIP)\' == \'1\'">\n      <PropertyGroup><Shipping>true</Shipping></PropertyGroup>\n    </When>\n    <Otherwise>\n      <ItemGroup><Compile Remove="../src/Never.cs" /></ItemGroup>\n    </Otherwise>\n  </Choose>\n  <Import Project="../build/ship.targets" Condition="\'$(ContinuousIntegrationBuild)\' == \'true\'" />\n</Project>'));
  const problems = (await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 })).join('\n');
  assert.match(problems, /^app\/Shop\.csproj, an MSBuild file of the app, decides what compiles from what the gate cannot fix \(<ItemGroup Condition> calls Exists\(\.\.\.\); <Otherwise> after <When Condition> reads \$\(SHIP\); <Import Condition> reads \$\(ContinuousIntegrationBuild\)\)/m, problems);
  assert.match(problems, /^build\/ship\.targets, an MSBuild file of the app, declares the target Ship, which runs at build time/m, problems);
});

// The owner's ruling on FU2, on the real Roslyn server: a reflective write (FieldInfo.SetValue) fails only when its
// receiver could be the guarded state: an unrelated typed receiver passes; the guarded Order or an untyped object fails.
test('FU2 ruling (real Roslyn): a reflective write on an unrelated typed receiver passes; on the guarded type or an object it fails', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.write('src/Settings.cs', 'namespace Shop;\n\npublic class Settings\n{\n    public int Theme;\n}\n\npublic static class Loader\n{\n    public static void Load(System.Reflection.FieldInfo f, Settings settings) { f.SetValue(settings, 1); }\n}\n');
  r.write('src/Poke.cs', 'namespace Shop;\n\npublic static class Poke\n{\n    public static void Reopen(System.Reflection.FieldInfo f, Order order) { f.SetValue(order, Status.Submitted); }\n}\n');
  r.write('src/Anyone.cs', 'namespace Shop;\n\npublic static class Anyone\n{\n    public static void Poke(System.Reflection.FieldInfo f, object o) { f.SetValue(o, 0); }\n}\n');
  const problems = await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 });
  const about = (file) => problems.filter((p) => p.includes(` of ${file}: `));
  assert.deepEqual(about('src/Settings.cs'), [], problems.join('\n'));
  assert.match(about('src/Poke.cs').join('\n'), /\(its receiver order is .*Order, which declares the guarded state; failing closed\)/, problems.join('\n'));
  assert.match(about('src/Anyone.cs').join('\n'), /\(its receiver o is object, which is not a known type; failing closed\)/, problems.join('\n'));
});

// Council round 16, T16-A (mutant mQ): the surface check's own call of the dotnet pack's scope module (ruleScope) asks
// for the projects that reference the rule's, through any number of references, so the restore and the server get
// eShop's layout (an app host referencing an API referencing the domain) whole, and no project that references none of
// them (the MAUI app). No .NET here: the filter is written from the project files.
test('T16-A: the surface check\'s solution filter holds the projects referencing the rule\'s, in any order, and no other', async (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  const proj = (dir, refs = []) => r.write(`${dir}/${path.basename(dir)}.csproj`, `<Project Sdk="Microsoft.NET.Sdk">\n  <ItemGroup>\n${refs.map((x) => `    <ProjectReference Include="${x}" />`).join('\n')}\n  </ItemGroup>\n</Project>\n`);
  proj('src/Host', ['../Api/Api.csproj']);
  proj('src/Api', ['../Domain/Domain.csproj']);
  proj('src/Domain', ['../Common/Common.csproj']);
  proj('src/Common');
  proj('src/Maui', ['../Common/Common.csproj']);
  r.write('src/Domain/Order.cs', ORDER);
  r.write('Shop.slnx', `<Solution>\n${['src/Host/Host.csproj', 'src/Api/Api.csproj', 'src/Domain/Domain.csproj', 'src/Common/Common.csproj', 'src/Maui/Maui.csproj'].map((p) => `  <Project Path="${p}" />`).join('\n')}\n</Solution>\n`);
  r.commit('layout');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rule-scope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = { id: 'csharp', scope: { module: 'pack:dotnet/lsp/scope.mjs', options: {} } };
  const scoped = await ruleScope(r.config(), server, dir, ['src/Domain/Order.cs']);
  const filter = JSON.parse(fs.readFileSync(scoped.env.ROSLYN_SOLUTION, 'utf8')).solution.projects.map((p) => p.replace(/\\/g, '/'));
  assert.deepEqual(filter, ['src/Api/Api.csproj', 'src/Common/Common.csproj', 'src/Domain/Domain.csproj', 'src/Host/Host.csproj']);
  assert.equal(scoped.env.ROSLYN_RESTORE_SOLUTION, scoped.env.ROSLYN_SOLUTION, 'the restore takes the same filter');
  assert.deepEqual([...scoped.projects].map((p) => path.relative(fs.realpathSync(r.dir), p)).sort(), filter, 'the projects the evaluation checks against');
  r.write('scope.mjs', 'throw new Error("the change\'s own scope module ran");\n');
  await assert.rejects(ruleScope(r.config(), { ...server, scope: { module: '${worktree}/scope.mjs' } }, dir, ['src/Domain/Order.cs']), /scope module .* is inside the checkout/, 'refused before it is imported');
});

// Council round 17, FU-R17-CC-2: the restore fetches the MSBuild SDKs of the app's MSBuild files as the gate lists them
// (the files the evaluation reads, projects.mjs msbuildFiles): the surface check writes that list into its folder and
// names it to the prepare step. A build output git ignores and the rule store's files are not on it; a pack that
// evaluates no build gets none. No .NET.
test('FU-R17-CC-2: the prepare step gets the app\'s MSBuild files as the gate lists them, and no other', (t) => {
  const r = repo(t);
  r.write('Directory.Build.props', '<Project />\n');
  r.write('build/Common.targets', '<Project />\n');
  r.write('app/obj/Shop.csproj.nuget.g.props', '<Project Sdk="Generated.Sdk/9.9.9" />\n');
  r.write('rules/RULE-1/adapter/Adapter.csproj', '<Project Sdk="Store.Sdk/1.0.0" />\n');
  const packs = loadPacks(r.config().installRoot);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msbuild-list-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = msbuildList(r.config(), packs.find((p) => p.id === 'dotnet'), dir);
  assert.deepEqual(Object.keys(env), ['FACTORY_MSBUILD_FILES']);
  assert.ok(env.FACTORY_MSBUILD_FILES.startsWith(`${dir}${path.sep}`), 'in the check\'s folder, which every step reads');
  assert.deepEqual(fs.readFileSync(env.FACTORY_MSBUILD_FILES, 'utf8').split('\n').sort(), ['Directory.Build.props', 'app/Shop.csproj', 'build/Common.targets']);
  assert.deepEqual(msbuildList(r.config(), packs.find((p) => p.id === 'go'), dir), {}, 'a pack that evaluates no build');
});

// Council round 16, acceptance H: the keyword deny entries (C#'s `dynamic` and `Unsafe.As`, Rust's `unsafe`, `ptr::write`
// and `transmute`) read the code without its string literals, so a log message in any file of the app is no write the
// check cannot follow; the code itself still fails, an interpolated string's field included, and the EF Core entries
// that name the member in a string (`strings`) still read it. No server: none of these files has a receiver entry.
test('acceptance H: a keyword in a string literal is no code; the keyword in code, and EF Core\'s by-name writes, still fail', async (t) => {
  const r = repo(t);
  const packs = loadPacks(r.config().installRoot);
  const lsp = { request: () => assert.fail('no receiver entry is judged') };
  const denied = (id, files, state) => deniedWrites(r.config(), { files, pack: packs.find((p) => p.id === id), state, lsp, tooling: null });
  const lines = (problems, file) => problems.filter((p) => p.includes(` of ${file}: `)).map((p) => Number(/on line (\d+) of /.exec(p)[1])).sort((a, b) => a - b);
  const state = [{ file: 'src/Order.cs', symbol: '_status' }];
  r.write('src/Log.cs', 'namespace Shop;\n\npublic static class Log\n{\n    public static string Message() => "loading dynamic pricing";\n    public static string Verbatim() => @"Unsafe.As is not used";\n    public static string Raw() => """\n        dynamic\n        """;\n    public static char Letter() => \'d\';\n    public static string Escaped() => "\\u0064ynamic";\n}\n');
  r.write('tools/Catalog/Prices.cs', 'namespace Catalog;\n\npublic static class Prices\n{\n    public static string Label(int n) => $"dynamic pricing for {n} items";\n}\n');
  // Round 17, T17-A: a character literal of a quote and a verbatim string ending in a backslash come first, so a lexer
  // that read either as an open string would blank the keywords after it.
  r.write('src/Admin.cs', 'namespace Shop;\n\npublic static class Admin\n{\n    public static void Poke(Order order, object o, string line)\n    {\n        var q = line.Split(\'"\');\n        var p = @"C:\\data\\";\n        dynamic d = order;\n        var s = $"{(dynamic)o}";\n        ref var x = ref System.Runtime.CompilerServices.Unsafe.As<object, Order>(ref o);\n    }\n}\n');
  r.write('src/Db.cs', 'namespace Shop;\n\npublic static class Db\n{\n    public static void Update(Microsoft.EntityFrameworkCore.DbContext db, Order order, object invoice)\n    {\n        db.Entry(order).Property("_status").CurrentValue = Status.Paid;\n        db.Entry(order).CurrentValues["_status"] = Status.Paid;\n        db.Entry(order).Member("_status").CurrentValue = Status.Paid;\n        db.Entry(invoice).Member("Total").CurrentValue = 0;\n    }\n}\n');
  const problems = await denied('dotnet', ['src/Log.cs', 'tools/Catalog/Prices.cs', 'src/Admin.cs', 'src/Db.cs'], state);
  assert.deepEqual(problems.filter((p) => /src\/Log\.cs|tools\/Catalog\/Prices\.cs/.test(p)), [], 'no problem of any kind names the files with the messages');
  assert.deepEqual(lines(problems, 'src/Admin.cs'), [9, 10, 11], problems.join('\n'));
  assert.deepEqual(lines(problems, 'src/Db.cs'), [7, 8, 9], problems.join('\n'));
  r.write('src/lib.rs', 'pub fn label() -> &\'static str {\n    "unsafe pricing, transmute and ptr::write"\n}\n\npub fn raw() -> &\'static str {\n    r#"unsafe { }"#\n}\n\npub fn poke<\'a>(p: *mut u8, _tag: &\'a str) {\n    unsafe { std::ptr::write(p, 1) }\n}\n');
  assert.deepEqual(lines(await denied('rust', ['src/lib.rs'], []), 'src/lib.rs'), [10, 10], 'only the unsafe block and its ptr::write');
});

// Council round 17, SOL-66 and acceptance H2: a C# string with `@` is verbatim whatever quotes follow its first, never a
// raw string (`@""""` is one quote, the usual way to write one), so the code after it is still read; a string the
// lexer finds no end of stays code (fails closed), a Rust raw string's too. A keyword in a string after each is still
// none. No server: no receiver entry.
test('SOL-66, H2: after a verbatim string of quotes, or a string with no end, the code is still read', async (t) => {
  const r = repo(t);
  const dotnet = loadPacks(r.config().installRoot).find((p) => p.id === 'dotnet');
  const lsp = { request: () => assert.fail('no receiver entry is judged') };
  const forms = ['@""""', '@""""""', '@"""Orders"" x"', '$@"""{n}"" x"', '@$"""{n}"""', '@""'];
  const files = forms.map((form, i) => {
    const file = `src/Quote${i}.cs`;
    r.write(file, `namespace Shop;\n\npublic static class Quote${i}\n{\n    public static string Header(int n) => ${form};\n    public static string Note() => "dynamic pricing";\n    public static void Poke(Order order) { dynamic d = order; }\n}\n`);
    return file;
  });
  r.write('src/Open.cs', 'namespace Shop;\n\npublic static class Open\n{\n    public static string Header() => "Id,Status\n    public static void Poke(Order order) { dynamic d = order; }\n}\n');
  const problems = await deniedWrites(r.config(), { files: [...files, 'src/Open.cs'], pack: dotnet, state: [{ file: 'src/Order.cs', symbol: '_status' }], lsp, tooling: null });
  const named = problems.map((p) => /on line (\d+) of (\S+):/.exec(p).slice(1).reverse().join(':'));
  assert.deepEqual(named.sort(), [...files.map((f) => `${f}:7`), 'src/Open.cs:6'].sort(), problems.join('\n'));
  r.write('src/open.rs', 'pub fn raw() -> &\'static str {\n    r#"no end\n}\n\npub fn poke(p: *mut u8) {\n    unsafe { std::ptr::write(p, 1) }\n}\n');
  const rust = loadPacks(r.config().installRoot).find((p) => p.id === 'rust');
  const unsafe = await deniedWrites(r.config(), { files: ['src/open.rs'], pack: rust, state: [], lsp, tooling: null });
  assert.deepEqual(unsafe.map((p) => /on line (\d+) of /.exec(p)[1]), ['6', '6'], 'a Rust raw string with no end');
});

// Council round 18, acceptance H3 and the correctness seat's note: a `$$` raw string's field opens at two braces, so a
// template's single brace is text, and a one-line raw string has no escapes, so one ending in a backslash ends at its own
// quotes. Before, each read on to the next raw string (`Tail`) and hid the `dynamic` between. A field's code is still
// code, after a `$$` string's two braces or a `$` string's escaped brace (`{{{`), and an escaped brace is text (`{{dynamic}}`).
// Council round 19 (test value, T19-B): a `$$` brace run longer than its `$` opens a field after its first brace
// (`{{{(dynamic)order}}}`), and a one-line raw string may have spaces before its text (`""" C:\temp\"""`).
// No server: no receiver entry.
test('acceptance H3: after a $$ raw string with a single brace, or a raw string ending in a backslash, the code is still read', async (t) => {
  const r = repo(t);
  const dotnet = loadPacks(r.config().installRoot).find((p) => p.id === 'dotnet');
  const lsp = { request: () => assert.fail('no receiver entry is judged') };
  const forms = ['$$"""public partial class {{n}} {"""', '$$$"""{ {{ }}} {{{n}}}"""', '$$"""}} {{n}} }"""', '"""C:\\temp\\"""', '$$"""{{(dynamic)order}}"""', '$"{{{(dynamic)order}}}"', '$"{{{n}"', '$$"""{{{(dynamic)order}}}"""', '""" C:\\temp\\"""'];
  const files = forms.map((form, i) => {
    const file = `src/Template${i}.cs`;
    r.write(file, `namespace Shop;\n\npublic static class Template${i}\n{\n    public static string Header(int n, Order order) => ${form};\n    public static string Note() => $"{{dynamic}} pricing";\n    public static void Poke(Order order) { dynamic d = order; }\n    public static string Tail() => """x""";\n}\n`);
    return file;
  });
  const problems = await deniedWrites(r.config(), { files, pack: dotnet, state: [{ file: 'src/Order.cs', symbol: '_status' }], lsp, tooling: null });
  const named = problems.map((p) => /on line (\d+) of (\S+):/.exec(p).slice(1).reverse().join(':'));
  assert.deepEqual(named.sort(), [...files.map((f) => `${f}:7`), 'src/Template4.cs:5', 'src/Template5.cs:5', 'src/Template7.cs:5'].sort(), problems.join('\n'));
});

// Council round 17, SOL-66 and acceptance H2, on the real Roslyn server (EF Core 10.0.12): a quote constant written
// `@""""` above an EF Core write by a lambda, a SetValues on the order's entry, a reflection SetValue and a `dynamic` in
// the same file leaves all four named. The escaped pair `@""""""` below them would close a misread of the first as a raw
// string, so the row needs the `@` reading itself, not only the fallback for a string with no end.
test('SOL-66, H2 (real Roslyn): the writes after a @"""" constant are all named', { skip: SKIP || (fs.existsSync(path.join(os.homedir(), '.nuget/packages/microsoft.entityframeworkcore.relational/10.0.12')) ? false : 'needs Microsoft.EntityFrameworkCore.Relational 10.0.12 in the NuGet cache'), timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.write('app/Shop.csproj', r.read('app/Shop.csproj').replace('<Compile Include="../src/**/*.cs" />', '<Compile Include="../src/**/*.cs" />\n    <PackageReference Include="Microsoft.EntityFrameworkCore.Relational" Version="10.0.12" />'));
  const writes = ['db.Entry(order).Property(o => o.Status).CurrentValue = dto.Status;', 'db.Entry(order).CurrentValues.SetValues(dto);', 'typeof(Order).GetField("_status", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(order, dto.Status);', 'dynamic d = order;'];
  r.write('src/Import.cs', `using System.Reflection;\nusing Microsoft.EntityFrameworkCore;\n\nnamespace Shop;\n\npublic sealed record OrderUpdate(Status Status);\n\npublic sealed class ShopDb(DbContextOptions<ShopDb> options) : DbContext(options)\n{\n    public DbSet<Order> Orders => Set<Order>();\n}\n\npublic static class OrderImport\n{\n    public const string Header = @"""";\n\n    public static void Apply(ShopDb db, Order order, OrderUpdate dto)\n    {\n        ${writes.join('\n        ')}\n    }\n\n    public const string Escaped = @"""""";\n}\n`);
  const problems = (await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 })).join('\n');
  const text = r.read('src/Import.cs').split('\n');
  const named = [...problems.matchAll(/^cannot follow a write the language server cannot place on line (\d+) of src\/Import\.cs: /gm)].map((m) => text[Number(m[1]) - 1].trim());
  assert.deepEqual(named.sort(), [...writes].sort(), problems);
});

// Council round 18, acceptance H3, on the real Roslyn server (EF Core 10.0.12): a `$$` template that opens a block, and
// a one-line raw string ending in a backslash, above the same four writes, with a raw string below them that a misread of
// either would close on. All four are still named.
test('acceptance H3 (real Roslyn): the writes after a $$ template with a single brace, or a raw string ending in a backslash, are all named', { skip: SKIP || (fs.existsSync(path.join(os.homedir(), '.nuget/packages/microsoft.entityframeworkcore.relational/10.0.12')) ? false : 'needs Microsoft.EntityFrameworkCore.Relational 10.0.12 in the NuGet cache'), timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.write('app/Shop.csproj', r.read('app/Shop.csproj').replace('<Compile Include="../src/**/*.cs" />', '<Compile Include="../src/**/*.cs" />\n    <PackageReference Include="Microsoft.EntityFrameworkCore.Relational" Version="10.0.12" />'));
  const writes = ['db.Entry(order).Property(o => o.Status).CurrentValue = dto.Status;', 'db.Entry(order).CurrentValues.SetValues(dto);', 'typeof(Order).GetField("_status", BindingFlags.NonPublic | BindingFlags.Instance)!.SetValue(order, dto.Status);', 'dynamic d = order;'];
  r.write('src/Import.cs', `using System.Reflection;\nusing Microsoft.EntityFrameworkCore;\n\nnamespace Shop;\n\npublic sealed record OrderUpdate(Status Status);\n\npublic sealed class ShopDb(DbContextOptions<ShopDb> options) : DbContext(options)\n{\n    public DbSet<Order> Orders => Set<Order>();\n}\n\npublic static class OrderImport\n{\n    public const string Folder = """C:\\imports\\""";\n\n    public static string Open(string name) => $$"""public partial class {{name}} {""";\n\n    public static void Apply(ShopDb db, Order order, OrderUpdate dto)\n    {\n        ${writes.join('\n        ')}\n    }\n\n    public static string Close() => """}""";\n}\n`);
  const problems = (await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 })).join('\n');
  const text = r.read('src/Import.cs').split('\n');
  const named = [...problems.matchAll(/^cannot follow a write the language server cannot place on line (\d+) of src\/Import\.cs: /gm)].map((m) => text[Number(m[1]) - 1].trim());
  assert.deepEqual(named.sort(), [...writes].sort(), problems);
});

// SOL-06 (council round 3), the C# side: the deny patterns read the code without its comments and allow the spaces C#
// allows around a dot, so neither splits a load the check cannot follow; a comment that only names one is no load (a
// string that names one still fails, closed: strings are kept).
test('SOL-06: a comment or spaces cannot split a denied C# load; one named only in a comment is none', (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  const write = (body) => r.write('src/Order.cs', `namespace Shop;\n\npublic sealed class Order\n{\n    public void Load(byte[] bytes)\n    {\n        ${body}\n    }\n}\n`);
  const check = () => importProblems(r.config(), 'dotnet', { adapter: path.join(r.dir, ADAPTER), area: ['src/Order.cs'] });
  for (const body of ['System.Reflection.Assembly./* x */Load(bytes);', 'System.Reflection.Assembly . Load(bytes);', 'System.Reflection.Assembly// x\n            .Load(bytes);']) {
    write(body);
    assert.match(check().join('\n'), /^cannot follow the load on line 7 of src\/Order\.cs: System\.Reflection\.Assembly/, body);
  }
  write('// Assembly.Load(bytes) is not used here\n        /* nor Assembly.Load */ var s = @"a // b";');
  assert.deepEqual(check(), [], 'comments name it only; a // in a verbatim string is no comment');
});

// F11 (council round 3), the C# side: a load or a reflective write spelled with a unicode escape (C# accepts them in
// names) or after a `//` in an interpolated string's field is the load or the write: the check fails closed.
test('F11: a C# load spelled with an escape, or after a "//" in an interpolated string, is still a load', (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  const write = (body) => r.write('src/Order.cs', `namespace Shop;\n\npublic sealed class Order\n{\n    public void Load(byte[] bytes)\n    {\n        ${body}\n    }\n}\n`);
  const check = () => importProblems(r.config(), 'dotnet', { adapter: path.join(r.dir, ADAPTER), area: ['src/Order.cs'] }).join('\n');
  write('System.Reflection.Assembly.Lo\\u0061d(bytes);');
  assert.match(check(), /cannot follow the load spelled with an escape or a compatibility character in src\/Order\.cs: the compiler reads "Assembly\.Load"/);
  write('var s = $"{("//")}"; System.Reflection.Assembly.Load(bytes);');
  assert.match(check(), /cannot follow the load on line 7 of src\/Order\.cs/);
});

test('F11 (real Roslyn): a reflective write on the guarded state spelled with a unicode escape fails closed', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.write('src/Poke.cs', 'namespace Shop;\n\npublic static class Poke\n{\n    public static void Reopen(System.Reflection.FieldInfo f, Order order) { f.Set\\u0056alue(order, Status.Submitted); }\n}\n');
  const problems = await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 });
  assert.match(problems.join('\n'), /cannot follow a write spelled with an escape or a compatibility character in src\/Poke\.cs: the compiler reads "\.SetValue\(order,"/, problems.join('\n'));
});

// CC-25 (council round 3): under the gate Roslyn loads the change's projects with no analyzer or source generator of
// theirs, and writes nothing into the checkout. The change ships a source generator that ends the server (exit 77) the
// moment Roslyn loads it; the gate's surface check runs unharmed, and no obj folder appears in the checkout. Since
// council round 12 (SOL-47) an analyzer the repository holds fails the surface check itself: the release build would
// run it and compile what it writes, which no check reads.
const GENERATOR = path.join(os.homedir(), '.nuget/packages/microsoft.codeanalysis.csharp/5.0.0');
test('CC-25: under the gate the change\'s source generator never runs in Roslyn, and the checkout stays read-only', { skip: SKIP || (fs.existsSync(GENERATOR) ? false : 'needs Microsoft.CodeAnalysis.CSharp 5.0.0 in the NuGet cache'), timeout: 900_000 }, async (t) => {
  const gen = fs.mkdtempSync(path.join(os.tmpdir(), 'generator-'));
  t.after(() => fs.rmSync(gen, { recursive: true, force: true }));
  fs.writeFileSync(path.join(gen, 'Gen.csproj'), '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>netstandard2.0</TargetFramework>\n    <NoWarn>RS1035;RS1036</NoWarn>\n  </PropertyGroup>\n  <ItemGroup>\n    <PackageReference Include="Microsoft.CodeAnalysis.CSharp" Version="5.0.0" PrivateAssets="all" />\n  </ItemGroup>\n</Project>\n');
  fs.writeFileSync(path.join(gen, 'Gen.cs'), 'using Microsoft.CodeAnalysis;\n[Generator]\npublic sealed class Exit77 : IIncrementalGenerator\n{\n    public void Initialize(IncrementalGeneratorInitializationContext context) => System.Environment.Exit(77);\n}\n');
  const built = spawnSync('dotnet', ['build', '-c', 'Release', '-o', path.join(gen, 'out')], { cwd: gen, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stdout);
  const r = repo(t);
  writeRuleFile(r, 'RULE-1', { area: ['src/Order.cs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  r.commit('rule');
  r.sh('checkout', '-q', '-b', 'change');
  fs.mkdirSync(path.join(r.dir, 'tools'), { recursive: true });
  fs.copyFileSync(path.join(gen, 'out/Gen.dll'), path.join(r.dir, 'tools/Gen.dll'));
  r.write('app/Shop.csproj', r.read('app/Shop.csproj').replace('</Project>', '  <ItemGroup>\n    <Analyzer Include="../tools/Gen.dll" />\n  </ItemGroup>\n</Project>'));
  r.write('src/Order.cs', `${ORDER}\n// touched\n`);
  r.commit('a generator in the change');
  const proved = (config, rule, opts) => {
    const result = { ok: true, failed: null, theorems: [], goals: '', verdict: { status: 'proved', refuted: [], open: [] }, tool: 'lean', modelBinary: '/nonexistent' };
    opts.within?.(result, r.dir);
    return result;
  };
  const out = await rulesGate(r.config(), { base: 'main', check: proved, diff: () => ({ ok: true, cases: 1, differences: 0, seed: 1 }) });
  assert.doesNotMatch(gateReport(out), /exited 77/, 'the generator never ran');
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /^RULE-1 FAILED: surface: app\/Shop\.csproj \(Debug\) loads the analyzer tools\/Gen\.dll from the repository, which runs code at build time that no check reads/, gateReport(out));
  assert.equal(fs.existsSync(path.join(r.dir, 'app/obj')), false, 'the restore and the project load wrote nothing in the checkout');
});

// CC-25 (council round 3): a project Roslyn cannot load leaves it reading single files, which misses a writer in another
// file. The proxy reports the load problem and the surface check fails closed on it, never analysing the degraded project.
test('CC-25: a project Roslyn cannot load fails the surface check closed', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  // It restores, but its build (the one Roslyn's project load runs) fails.
  r.write('app/Shop.csproj', r.read('app/Shop.csproj').replace('</Project>', '  <Target Name="Boom" BeforeTargets="CoreCompile">\n    <Error Text="this project does not build" />\n  </Target>\n</Project>'));
  r.commit('a project that does not load');
  const problems = await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: ['src/Order.cs'], timeoutMs: 600_000 });
  assert.match(problems.join('\n'), /could not load the project \(.*(Error while loading|problems loading)/, problems.join('\n'));
});

// T5 (council round 1): the gate uses the real Roslyn surface check's result: with a proof the checker accepts (a
// scripted check) and a writer the adapter's entry points do not reach, the dotnet gate fails on the surface.
test('T5: the dotnet gate fails a rule whose real surface check fails, though its proof passes', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  writeRuleFile(r, 'RULE-1', { area: ['src/Order.cs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  r.commit('rule');
  r.sh('checkout', '-q', '-b', 'change');
  r.write('src/Order.cs', ORDER.replace('    public void Cancel()', '    public void Reopen()\n    {\n        _status = Status.Submitted;\n    }\n\n    public void Cancel()'));
  r.commit('reopen');
  const proved = (config, rule, opts) => {
    const result = { ok: true, failed: null, theorems: [], goals: '', verdict: { status: 'proved', refuted: [], open: [] }, tool: 'lean', modelBinary: '/nonexistent' };
    opts.within?.(result, r.dir);
    return result;
  };
  const out = await rulesGate(r.config(), { base: 'main', check: proved, diff: () => ({ ok: true, cases: 1, differences: 0, seed: 1 }) });
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /^RULE-1 FAILED: surface: Reopen \(src\/Order\.cs:\d+\) writes the rule's state/);
});

// N4 (council round 2), the C# server: the dotnet pack's server is a .NET local tool, so the repository's tool manifest
// chooses its binary, and a change could name another version (or, with its own NuGet source, a package of its own).
// Under the gate the server is told the version the pack pins (FACTORY_LSP_PIN): prepare.mjs refuses a manifest that
// names another, and restores the tool from nuget.org only.
test('N4: under the gate the C# server must be the dotnet pack\'s pinned version; outside it the repository\'s manifest decides', async (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  writeDotnetProject(r);
  r.write('src/Order.cs', ORDER);
  r.commit('shop');
  const pack = loadPacks(r.config().installRoot).find((p) => p.id === 'dotnet');
  const gated = await surfaceServer(trustedConfig(r.config(), baseStore(r.config(), 'main')), pack, 'src/Order.cs');
  assert.equal(gated.env.FACTORY_LSP_PIN, ROSLYN);
  assert.equal((await surfaceServer(r.config(), pack, 'src/Order.cs')).env.FACTORY_LSP_PIN, undefined, 'the factory\'s code intelligence runs the repository\'s own version');
  assert.equal(manifestProblem(r.dir, ROSLYN), null);
  r.write('.config/dotnet-tools.json', r.read('.config/dotnet-tools.json').replace(ROSLYN, '99.0.0-mine'));
  assert.equal(manifestProblem(r.dir, ROSLYN), `.config/dotnet-tools.json names roslyn-language-server 99.0.0-mine; the rule gate runs only the dotnet pack's pinned ${ROSLYN}`);
  // The prepare step itself, as the gate runs it: it stops before any dotnet command (none is needed here).
  const prepare = spawnSync(process.execPath, [path.join(ROOT, 'packs/dotnet/lsp/prepare.mjs')], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, FACTORY_LSP_PIN: ROSLYN, PATH: path.dirname(process.execPath) } });
  assert.equal(prepare.status, 1);
  assert.match(prepare.stderr, /^prepare: \.config\/dotnet-tools\.json names roslyn-language-server 99\.0\.0-mine; the rule gate runs only the dotnet pack's pinned/);
  r.write('.config/dotnet-tools.json', r.read('.config/dotnet-tools.json').replace('99.0.0-mine', ROSLYN));
  r.write('dotnet-tools.json', JSON.stringify({ version: 1, isRoot: true, tools: { 'roslyn-language-server': { version: '99.0.0-mine', commands: ['roslyn-language-server'] } } }));
  assert.match(manifestProblem(r.dir, ROSLYN), /^dotnet-tools\.json names roslyn-language-server 99\.0\.0-mine/, 'every manifest that names it');
  fs.rmSync(path.join(r.dir, 'dotnet-tools.json'));
  fs.rmSync(path.join(r.dir, '.config/dotnet-tools.json'));
  assert.match(manifestProblem(r.dir, ROSLYN), /^no tool manifest names roslyn-language-server/);
});

// N4, the real server: a change whose tool manifest names another version of the server fails the gate at its prepare
// step, before any server runs; the base's own version passes it (T5 above).
// The prepare step restores the server alone: a tool manifest that names another tool after the server (eShop's
// dotnet-ef, which the doctor asks for) fails `dotnet tool restore` with an empty tool resolver cache, as on every CI
// runner and in the gate's own CLI home, so the surface check failed closed on every rule of such a repository.
test('the prepare step restores the C# server alone: another tool after it in the manifest does not fail it (fresh CLI home)', { skip: SKIP || (fs.existsSync(path.join(os.homedir(), '.nuget/packages/dotnet-ef/10.0.12')) ? false : 'needs dotnet-ef 10.0.12 in the NuGet cache'), timeout: 900_000 }, async (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  writeDotnetProject(r);
  const manifest = JSON.parse(r.read('.config/dotnet-tools.json'));
  manifest.tools['dotnet-ef'] = { version: '10.0.12', commands: ['dotnet-ef'], rollForward: false };
  r.write('.config/dotnet-tools.json', JSON.stringify(manifest, null, 2));
  r.commit('shop');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, DOTNET_CLI_HOME: home, NUGET_PACKAGES: path.join(os.homedir(), '.nuget/packages'), DOTNET_NOLOGO: '1', FACTORY_LSP_PIN: ROSLYN };
  const prepare = spawnSync(process.execPath, [path.join(ROOT, 'packs/dotnet/lsp/prepare.mjs')], { cwd: r.dir, encoding: 'utf8', env });
  assert.equal(prepare.status, 0, `${prepare.stdout}\n${prepare.stderr}`);
  const run = spawnSync('dotnet', ['tool', 'run', 'roslyn-language-server', '--version'], { cwd: r.dir, encoding: 'utf8', env });
  assert.doesNotMatch(`${run.stdout}${run.stderr}`, /dotnet tool restore|could not be found|Cannot find/i, 'the server restored from its own manifest runs from the repository\'s');
});

test('N4: a change that names another Roslyn version in its tool manifest fails the gate closed (real prepare step)', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  writeRuleFile(r, 'RULE-1', { area: ['src/Order.cs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  r.commit('rule');
  r.sh('checkout', '-q', '-b', 'change');
  r.write('.config/dotnet-tools.json', r.read('.config/dotnet-tools.json').replace(ROSLYN, '99.0.0-mine'));
  r.write('src/Order.cs', `${ORDER}\n// touched\n`);
  r.commit('another server');
  const proved = (config, rule, opts) => {
    const result = { ok: true, failed: null, theorems: [], goals: '', verdict: { status: 'proved', refuted: [], open: [] }, tool: 'lean', modelBinary: '/nonexistent' };
    opts.within?.(result, r.dir);
    return result;
  };
  const out = await rulesGate(r.config(), { base: 'main', check: proved, diff: () => ({ ok: true, cases: 1, differences: 0, seed: 1 }) });
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /RULE-1 FAILED: surface: .*the csharp language server's prepare step \(restoring tools and NuGet packages\) failed/);
});
