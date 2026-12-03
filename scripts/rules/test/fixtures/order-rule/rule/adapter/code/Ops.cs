// RULE-1's operations: each case starts from a new order and runs its operations through Order's public methods; the
// result is the status after each one (unchanged when the call throws).
using System.Text.Json.Nodes;
using Shop;

static class Ops
{
    public static JsonNode Run(JsonArray ops)
    {
        var order = new Order();
        var statuses = new JsonArray();
        foreach (var o in ops)
        {
            var name = o["op"]?.GetValue<string>();
            try
            {
                if (name == "pay") order.Pay();
                else if (name == "cancel") order.Cancel();
                else throw new UnknownOperation(name);
            }
            catch (InvalidOperationException) { }
            statuses.Add(order.Status.ToString().ToLowerInvariant());
        }
        return statuses;
    }
}
