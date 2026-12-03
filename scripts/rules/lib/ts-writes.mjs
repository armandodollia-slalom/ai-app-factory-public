// Whether a TypeScript or JavaScript expression is written, by its place in the syntax tree: the one classifier of the
// surface check's language-server references (surface.mjs) and of its reserved names (reflective.mjs; council round 5,
// SOL-21: two copies had drifted). An assignment's target at any depth (=, compound, ++/--, delete, destructuring,
// for-in/of), or the receiver of a mutating method call; a position it cannot place counts as a write (fails closed).
// The methods that change the value they are called on (a mutating call is a write through it).
export const MUTATING = ['push', 'pop', 'splice', 'shift', 'unshift', 'set', 'delete', 'clear', 'sort', 'reverse', 'fill', 'add', 'copyWithin', 'Add', 'Remove', 'RemoveAt', 'RemoveAll', 'Clear', 'Insert', 'AddRange'];

// `through`: a write of a member or element of the value counts (a write through it); `unplaced`: a position the table
// does not know counts as a write (failing closed). writeTarget(ts, { through: false, unplaced: false }) is whether a name
// itself is assigned: its binding rebound (council round 12, R12-1 and C12-3).
export function writeTarget(ts, { through = true, unplaced = true } = {}) {
  const K = ts.SyntaxKind;
  const assigns = (op) => op >= K.FirstAssignment && op <= K.LastAssignment;
  // Whether `e` is written: an assignment's target, directly or inside a destructuring pattern, an update, a delete, or
  // the receiver of a mutating method call; by the kind of its parent (a wrapper or a pattern passes the question up).
  const updates = [K.PlusPlusToken, K.MinusMinusToken];
  const passUp = new Set([K.ParenthesizedExpression, K.NonNullExpression, K.AsExpression, K.TypeAssertionExpression, K.SatisfiesExpression, K.ArrayLiteralExpression, K.SpreadElement, K.ObjectLiteralExpression, K.SpreadAssignment, K.ShorthandPropertyAssignment].filter((k) => k !== undefined));
  const byParent = {
    [K.BinaryExpression]: (p, e) => p.left === e && assigns(p.operatorToken.kind),
    [K.PrefixUnaryExpression]: (p) => updates.includes(p.operator),
    [K.PostfixUnaryExpression]: (p) => updates.includes(p.operator),
    [K.DeleteExpression]: () => true,
    [K.ForInStatement]: (p, e) => p.initializer === e,
    [K.ForOfStatement]: (p, e) => p.initializer === e,
    [K.PropertyAssignment]: (p, e) => p.initializer === e && target(p.parent),
    // A member or element of the value: written when that access is (a write through the value, at any depth), or the
    // receiver of a mutating method call (SOL-05, round 2).
    [K.PropertyAccessExpression]: (p, e) => through && p.expression === e && ((MUTATING.includes(p.name.text) && ts.isCallExpression(p.parent) && p.parent.expression === p) || target(p)),
    [K.ElementAccessExpression]: (p, e) => through && p.expression === e && target(p),
  };
  // The positions known to only read a value (a condition, an operand, an argument, a returned or stored value: what is
  // done with the value there is not a write through these names). Any other position counts as a write: what the
  // classifier cannot place fails closed.
  const reads = new Set([K.BinaryExpression, K.ConditionalExpression, K.IfStatement, K.WhileStatement, K.DoStatement, K.ForStatement, K.SwitchStatement, K.CaseClause, K.TemplateSpan, K.ReturnStatement, K.CallExpression, K.NewExpression, K.VariableDeclaration, K.ExpressionStatement, K.TypeOfExpression, K.VoidExpression, K.AwaitExpression, K.ThrowStatement, K.YieldExpression, K.ArrowFunction, K.JsxExpression, K.TaggedTemplateExpression, K.ElementAccessExpression, K.PropertyAccessExpression, K.PrefixUnaryExpression, K.Parameter, K.BindingElement, K.ComputedPropertyName, K.ExportAssignment, K.Decorator]);
  const target = (e) => {
    if (!e.parent) return false;
    if (passUp.has(e.parent.kind)) return target(e.parent);
    const rule = byParent[e.parent.kind];
    if (rule) return rule(e.parent, e);
    return unplaced && !reads.has(e.parent.kind);
  };
  return target;
}
