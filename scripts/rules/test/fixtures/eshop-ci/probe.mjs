// The eShop CI proof's checks (council round 15, SOL-64, C15-RESTORE, acceptance E and F), run inside the Linux container
// by run.sh with node --test, never on the host (eshop-ci.test.mjs starts it): the dotnet surface check, as the gate runs
// it, on a copy of eShop's real repository (ESHOP_COPY, its tracked files) with a rule on Ordering.Domain's Order.cs.
//   1. The fixture's Order.cs (scripts/rules/test/fixtures/eshop-order: the private status field, and the stock method
//      taking the rejected products' names, which its handler in Ordering.API builds) passes, with an empty NuGet cache
//      and no MAUI workload: only the rule's projects are restored and loaded.
//   2. Planted together: an EF Core write of the status in a new file of Ordering.API, a writer of the status reached
//      from an Ordering.API handler, and a feature flag in a helper called inside an AddDomainEvent argument. Each fails,
//      naming its place.
//   3. A rule on a small class in PaymentProcessor (the order-rule fixture's Order.cs) passes (council round 16, SOL-65):
//      its restore leaves out the Aspire functional tests and the MSTest.Sdk projects, whose NuGet SDKs the prepare step
//      fetches all the same for the offline evaluation of every project.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { surfaceProblems } from '../../../lib/surface.mjs';
import { tempRepo } from '../repo.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, '../eshop-order');
const ESHOP = process.env.ESHOP_COPY;
const ADAPTER = 'rules/RULE-1/adapter';
const DOMAIN = 'src/Ordering.Domain';
const ORDER = `${DOMAIN}/AggregatesModel/OrderAggregate/Order.cs`;
const AREA = [ORDER, `${DOMAIN}/AggregatesModel/OrderAggregate/OrderStatus.cs`, `${DOMAIN}/Exceptions/OrderingDomainException.cs`];
const HANDLER = 'src/Ordering.API/Application/Commands/SetStockRejectedOrderStatusCommandHandler.cs';

// A repository holding eShop's files, the fixture's Order.cs and the handler building the names, and the rule's surface.json.
function eshop(t) {
  const r = tempRepo(t, { rules: { enabled: true } });
  fs.cpSync(ESHOP, r.dir, { recursive: true });
  fs.copyFileSync(path.join(FIXTURE, 'src/AggregatesModel/OrderAggregate/Order.cs'), path.join(r.dir, ORDER));
  const handler = r.read(HANDLER);
  const call = 'orderToUpdate.SetCancelledStatusWhenStockIsRejected(command.OrderStockItems);';
  assert.ok(handler.includes(call), `${HANDLER} calls the stock method as eShop wrote it`);
  r.write(HANDLER, handler.replace(call, 'var rejectedProductNames = string.Join(", ", orderToUpdate.OrderItems.Where(c => command.OrderStockItems.Contains(c.ProductId)).Select(c => c.ProductName));\n        orderToUpdate.SetCancelledStatusWhenStockIsRejected(rejectedProductNames);'));
  const surface = JSON.parse(fs.readFileSync(path.join(FIXTURE, 'surface.json'), 'utf8'));
  r.write(`${ADAPTER}/surface.json`, JSON.stringify({ ...surface, state: [{ file: ORDER, symbol: '_orderStatus' }] }));
  r.commit('eshop');
  return r;
}

const check = (r) => surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: AREA, timeoutMs: 900_000 });

test('eShop CI proof: the real repository passes with a rule on Order.cs; an Ordering.API writer and a flag in AddDomainEvent fail', { skip: ESHOP ? false : 'ESHOP_COPY is not set', timeout: 3_600_000 }, async (t) => {
  const r = eshop(t);
  const clean = await check(r);
  console.log(`ESHOP-CI clean: ${JSON.stringify(clean, null, 1)}`);
  assert.deepEqual(clean, [], clean.join('\n'));

  // An EF Core write of the status in a new file of Ordering.API.
  r.write('src/Ordering.API/Application/Commands/ReopenOrderCommandHandler.cs', 'namespace eShop.Ordering.API.Application.Commands;\n\npublic class ReopenOrder(OrderingContext context)\n{\n    public void Reopen(Order order)\n    {\n        context.Entry(order).Property("_orderStatus").CurrentValue = OrderStatus.Submitted;\n    }\n}\n');
  // A writer of the status in Order.cs, reached from an Ordering.API handler, and a feature flag in a transition helper
  // called inside AddDomainEvent (SOL-63).
  const order = r.read(ORDER);
  assert.ok(order.includes('AddDomainEvent(new OrderStatusChangedToPaidDomainEvent(Id, OrderItems));'), 'the fixture raises the paid event');
  r.write(ORDER, order
    .replace(/ {12}AddDomainEvent\(new OrderStatusChangedToPaidDomainEvent\(Id, OrderItems\)\);\n([\s\S]*?) {12}_orderStatus = OrderStatus\.Paid;\n/, '            AddDomainEvent(MoveToPaid());\n$1')
    .replace(/\n}\s*$/, `\n\n    private INotification MoveToPaid()\n    {\n        if (_orderStatus == OrderStatus.Cancelled && !FeatureFlags.AllowPayingCancelled)\n        {\n            StatusChangeException(OrderStatus.Paid);\n        }\n\n        _orderStatus = OrderStatus.Paid;\n        return new OrderStatusChangedToPaidDomainEvent(Id, OrderItems);\n    }\n\n    public void ForceStatus(OrderStatus status)\n    {\n        _orderStatus = status;\n    }\n}\n`));
  assert.ok(!r.read(ORDER).includes('AddDomainEvent(new OrderStatusChangedToPaidDomainEvent') && r.read(ORDER).includes('AddDomainEvent(MoveToPaid());'), r.read(ORDER));
  r.write(`${DOMAIN}/FeatureFlags.cs`, 'namespace eShop.Ordering.Domain;\n\npublic static class FeatureFlags\n{\n    public static bool AllowPayingCancelled { get; set; }\n}\n');
  r.write(HANDLER, r.read(HANDLER).replace('orderToUpdate.SetCancelledStatusWhenStockIsRejected(rejectedProductNames);', 'orderToUpdate.SetCancelledStatusWhenStockIsRejected(rejectedProductNames);\n        orderToUpdate.ForceStatus(OrderStatus.Cancelled);'));
  r.commit('planted');
  const planted = await check(r);
  console.log(`ESHOP-CI planted: ${JSON.stringify(planted, null, 1)}`);
  const said = planted.join('\n');
  assert.match(said, /cannot follow a write the language server cannot place on line \d+ of src\/Ordering\.API\/Application\/Commands\/ReopenOrderCommandHandler\.cs: .*CurrentValue/, said);
  assert.match(said, /^ForceStatus \(src\/Ordering\.Domain\/AggregatesModel\/OrderAggregate\/Order\.cs:\d+\) writes the rule's state and is reached from Handle \(src\/Ordering\.API\/Application\/Commands\/SetStockRejectedOrderStatusCommandHandler\.cs:\d+\)/m, said);
  assert.match(said, /^AllowPayingCancelled \(an auto-property of another file: state another caller can set\) \[reached by SetPaidStatus -> MoveToPaid\]/m, said);
});

// Council round 16, SOL-65: an ordinary small rule outside Ordering, in a service whose filter holds no Aspire functional
// test project, on the same empty cache.
test('eShop CI proof: a rule on a small class in PaymentProcessor passes: the NuGet SDKs of the projects its restore leaves out are fetched', { skip: ESHOP ? false : 'ESHOP_COPY is not set', timeout: 3_600_000 }, async (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  fs.cpSync(ESHOP, r.dir, { recursive: true });
  const ledger = 'src/PaymentProcessor/Ledger/Order.cs';
  r.write(ledger, fs.readFileSync(path.join(HERE, '../order-rule/src/Order.cs'), 'utf8'));
  const surface = JSON.parse(fs.readFileSync(path.join(HERE, '../order-rule/rule/adapter/surface.json'), 'utf8'));
  r.write(`${ADAPTER}/surface.json`, JSON.stringify({ ...surface, state: [{ file: ledger, symbol: '_status' }] }));
  r.commit('a ledger in PaymentProcessor');
  const problems = await surfaceProblems(r.config(), 'dotnet', path.join(r.dir, ADAPTER), { area: [ledger], timeoutMs: 900_000 });
  console.log(`ESHOP-CI payment: ${JSON.stringify(problems, null, 1)}`);
  assert.deepEqual(problems, [], problems.join('\n'));
});
