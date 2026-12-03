// Council round 2 (SOL-07): a draft order has OrderStatus 0, a value outside the enum.
// eShop's SetAwaitingValidationStatus() is a no-op there; the Dafny-backed glue maps status 0
// to null and the compiled Step throws NullReferenceException.
using eShop.Ordering.Domain.AggregatesModel.OrderAggregate;

[TestClass]
public class NewDraftGlueTest
{
    [TestMethod]
    public void Draft_order_SetAwaitingValidationStatus_keeps_status_0()
    {
        var order = Order.NewDraft();
        order.SetAwaitingValidationStatus();
        Assert.AreEqual(0, (int)order.OrderStatus);
    }
}
