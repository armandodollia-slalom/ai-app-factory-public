// SOL-41 (council round 10): a model rule's entry points carry their exact parameter lists (surface.json, locked with the
// adapter), and the C# reader refuses what lets an entry point take an input the adapter never passes: other parameters
// (a default, params, ref, out) and another object's guarded state. Both read the file's text with comments and
// literals blanked. What the code reads (round 11, csharpReads) is judged on the real Roslyn server:
// surface-dotnet.test.mjs and gate.test.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { csharpOwnWrite, csharpSignatures, entryKinds } from '../lib/entries.mjs';

test('SOL-41: an entry point names its kind and its exact parameter list of plain names; no setter is one', () => {
  assert.deepEqual(entryKinds(['pay()', 'pay(amount, note)', 'get status()', 'static make()', 'constructor()', 'src/x.mjs#pay()']), [
    { name: 'pay', kind: 'instance', params: [] },
    { name: 'pay', kind: 'instance', params: ['amount', 'note'] },
    { name: 'status', kind: 'get', params: [] },
    { name: 'make', kind: 'static', params: [] },
    { name: 'constructor', kind: 'instance', params: [] },
    { name: 'src/x.mjs#pay', kind: 'instance', params: [] },
  ]);
  for (const entry of ['pay', 'pay(force = false)', 'pay(...xs)', 'pay(a?)', 'pay({ a })', 'set status(v)', 'get status', 'static make']) assert.throws(() => entryKinds([entry]), /names no parameter list of plain names/, entry);
});

const ORDER = `namespace Shop;

public class Order
{
    public Status Status { get; private set; } = Status.Submitted;
    private static readonly int Max = 3;
    public const string Label = "Pay(bool force = false) { }";
    public static Order Make() => new Order();
    static Order() { }

    public Order()
    {
    }

    public void Pay(bool force)
    {
        // Pay(int x) { } in a comment is no declaration
        if (Status == Status.Cancelled && !force) throw new InvalidOperationException("cancelled");
        Status = Status.Paid;
    }

    public void Cancel()
    {
        Pay(false);
        this.Status = Status.Cancelled;
    }
}
`;
const ENTRIES = entryKinds(['Pay(force)', 'Cancel()', 'Order()']);
const problems = (text) => csharpSignatures(text, ENTRIES).map((p) => `signature: ${p.name}`);

test('SOL-41: the C# reader passes entry points declared as their entries, and other members of any signature', () => {
  assert.deepEqual(problems(ORDER), []);
});

test('SOL-41: the C# reader refuses an entry point with other parameters: a default, a modifier, another name or count', () => {
  for (const [from, to] of [
    ['public void Pay(bool force)', 'public void Pay(bool force = false)'],
    ['public void Pay(bool force)', 'public void Pay(bool other = force)'],
    ['public void Pay(bool force)', 'public void Pay(ref bool force)'],
    ['public void Pay(bool force)', 'public void Pay(params bool[] force)'],
    ['public void Pay(bool force)', 'public void Pay(bool other)'],
    ['public void Pay(bool force)', 'public void Pay(bool force, int extra)'],
    ['public void Cancel()', 'public void Cancel(Order other)'],
    ['public Order()\n    {', 'public Order(Order other) : this()\n    {'],
    ['public class Order\n{', 'public class Order(bool force)\n{'],
    ['public class Order\n{', 'public class Order(bool force) : object\n{'],
  ]) {
    const text = ORDER.replace(from, to);
    assert.notEqual(text, ORDER, to);
    assert.equal(problems(text).filter((p) => p.startsWith('signature: ')).length, 1, `${to}: ${problems(text)}`);
  }
  // An overload beside the entry is the entry's name with other parameters.
  assert.deepEqual(problems(ORDER.replace('    public void Cancel()', '    public void Pay(int times) => Pay(true);\n\n    public void Cancel()')), ['signature: Pay(int times), declared Pay(force)']);
  // Its line is where it is written, below a block comment and a raw string over several lines (council round 17: the
  // blanking keeps each line break, loads.mjs blankSpans).
  const below = ORDER.replace('    public void Cancel()', '    /*\n     * Pay(int times) in a comment\n     */\n    public const string Json = """\n        { "pay": 1 }\n        """;\n\n    public void Pay(int times) => Pay(true);\n\n    public void Cancel()');
  const line = below.split('\n').findIndex((l) => l.includes('Pay(int times) =>')) + 1;
  assert.deepEqual(csharpSignatures(below, ENTRIES).map((p) => p.line), [line]);
});

test('SOL-41: a C# write of the guarded state is on its own object only: this.X or X as its own statement', () => {
  const own = (text, at) => csharpOwnWrite(text, text.indexOf(at));
  assert.equal(own(ORDER, 'Status = Status.Paid'), true);
  assert.equal(own(ORDER, 'Status = Status.Cancelled'), true, 'this.Status');
  assert.equal(own('void A() => Status = Status.Paid;', 'Status ='), true, 'an expression body');
  assert.equal(own('void A() { if (x) Status = S.P; else Status = S.C; }', 'Status = S.C'), true, 'after else');
  assert.equal(own('void A() { if (x) Status = S.P; }', 'Status = S.P'), true, 'after a condition');
  for (const [text, at] of [
    ['void A(Order o) { o.Status = Status.Paid; }', 'Status ='],
    ['void A(Order o) { o.next.Status = Status.Paid; }', 'Status ='],
    ['void A() { base.Status = Status.Paid; }', 'Status ='],
    ['void A() { var o = new Order { Status = Status.Paid }; }', 'Status ='],
    ['void A() { var o = new Order() { Status = Status.Paid, Note = 1 }; }', 'Status ='],
    ['void A() { var o = this with { Status = Status.Paid }; }', 'Status ='],
    ['void A() { list.ForEach(_ => Status = Status.Paid); }', 'Status ='],
    ['void A() { Run(_ => Status = Status.Paid); if (y) { a(); } }', 'Status ='],
    ['void A() { (Status, x) = (a, b); }', 'Status,'],
    ['void A() { Set(ref Status); }', 'Status)'],
    ['void A() { return Status = Status.Paid; }', 'Status ='],
  ]) assert.equal(own(text, at), false, text);
});
