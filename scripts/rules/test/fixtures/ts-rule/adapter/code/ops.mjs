// RULE-1's operations: each case starts from a new order and runs its operations through Order's public methods; the
// answer is the status after each one (unchanged when the call throws).
export async function run(ops, app) {
  // Typed as the app's module, so each call resolves to its declaration (the verified-name rule).
  const { Order } = /** @type {typeof import('../../../../src/order.mjs')} */ (await app('src/order.mjs'));
  const order = new Order();
  const statuses = [];
  for (const o of ops) {
    if (o.op !== 'pay' && o.op !== 'cancel') throw new Error(`unknown operation ${o.op}`);
    try {
      // Each operation called by its name: a computed read (order[o.op]) fails the computed-member rule.
      if (o.op === 'pay') order.pay();
      else order.cancel();
    } catch {
      // a refused call leaves the order as it was
    }
    statuses.push(order.status);
  }
  return statuses;
}
