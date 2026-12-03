using System.ComponentModel.DataAnnotations;

namespace eShop.Ordering.Domain.AggregatesModel.OrderAggregate;

public class Order
    : Entity, IAggregateRoot
{
    public DateTime OrderDate { get; private set; }

    // Address is a Value Object pattern example persisted as EF Core 2.0 owned entity
    [Required]
    public Address Address { get; private set; }

    public int? BuyerId { get; private set; }

    public Buyer Buyer { get; }

    public OrderStatus OrderStatus { get; private set; }
    
    public string Description { get; private set; }

    // Draft orders have this set to true. Currently we don't check anywhere the draft status of an Order, but we could do it if needed
#pragma warning disable CS0414 // The field 'Order._isDraft' is assigned but its value is never used
    private bool _isDraft;
#pragma warning restore CS0414

    // DDD Patterns comment
    // Using a private collection field, better for DDD Aggregate's encapsulation
    // so OrderItems cannot be added from "outside the AggregateRoot" directly to the collection,
    // but only through the method OrderAggregateRoot.AddOrderItem() which includes behavior.
    private readonly List<OrderItem> _orderItems;
   
    public IReadOnlyCollection<OrderItem> OrderItems => _orderItems.AsReadOnly();

    public int? PaymentId { get; private set; }

    public static Order NewDraft()
    {
        var order = new Order
        {
            _isDraft = true
        };
        return order;
    }

    protected Order()
    {
        _orderItems = new List<OrderItem>();
        _isDraft = false;
    }

    public Order(string userId, string userName, Address address, int cardTypeId, string cardNumber, string cardSecurityNumber,
            string cardHolderName, DateTime cardExpiration, int? buyerId = null, int? paymentMethodId = null) : this()
    {
        BuyerId = buyerId;
        PaymentId = paymentMethodId;
        OrderStatus = OrderStatus.Submitted;
        OrderDate = DateTime.UtcNow;
        Address = address;

        // Add the OrderStarterDomainEvent to the domain events collection 
        // to be raised/dispatched when committing changes into the Database [ After DbContext.SaveChanges() ]
        AddOrderStartedDomainEvent(userId, userName, cardTypeId, cardNumber,
                                    cardSecurityNumber, cardHolderName, cardExpiration);
    }

    // DDD Patterns comment
    // This Order AggregateRoot's method "AddOrderItem()" should be the only way to add Items to the Order,
    // so any behavior (discounts, etc.) and validations are controlled by the AggregateRoot 
    // in order to maintain consistency between the whole Aggregate. 
    public void AddOrderItem(int productId, string productName, decimal unitPrice, decimal discount, string pictureUrl, int units = 1)
    {
        var existingOrderForProduct = _orderItems.SingleOrDefault(o => o.ProductId == productId);

        if (existingOrderForProduct != null)
        {
            //if previous line exist modify it with higher discount  and units..
            if (discount > existingOrderForProduct.Discount)
            {
                existingOrderForProduct.SetNewDiscount(discount);
            }

            existingOrderForProduct.AddUnits(units);
        }
        else
        {
            //add validated new order item
            var orderItem = new OrderItem(productId, productName, unitPrice, discount, pictureUrl, units);
            _orderItems.Add(orderItem);
        }
    }

    public void SetPaymentMethodVerified(int buyerId, int paymentId)
    {
        BuyerId = buyerId;
        PaymentId = paymentId;
    }
    
    // ---- Status logic delegated to the Dafny-verified OrderRules.Step (dafny/OrderRules.dfy).
    // Everything below this line and above the next marker is unverified glue.
    private static readonly OrderRules._IStatus[] ToDafny =
    [
        null, OrderRules.Status.create_Submitted(), OrderRules.Status.create_AwaitingValidation(),
        OrderRules.Status.create_StockConfirmed(), OrderRules.Status.create_Paid(),
        OrderRules.Status.create_Shipped(), OrderRules.Status.create_Cancelled(),
    ];

    private static OrderStatus FromDafny(OrderRules._IStatus s) =>
        s.is_Submitted ? OrderStatus.Submitted : s.is_AwaitingValidation ? OrderStatus.AwaitingValidation :
        s.is_StockConfirmed ? OrderStatus.StockConfirmed : s.is_Paid ? OrderStatus.Paid :
        s.is_Shipped ? OrderStatus.Shipped : OrderStatus.Cancelled;

    // Applies one verified step; throws like the original when the step says so.
    // Returns true when the original would run its side effects (event, description).
    private bool Apply(OrderRules._IOp op, OrderStatus target, bool effectsWhenUnchanged)
    {
        var r = OrderRules.__default.Step(ToDafny[(int)OrderStatus], op);
        if (r.dtor__1) StatusChangeException(target);
        var next = FromDafny(r.dtor__0);
        bool run = next != OrderStatus || effectsWhenUnchanged;
        OrderStatus = next;
        return run;
    }

    public void SetAwaitingValidationStatus()
    {
        if (Apply(OrderRules.Op.create_SetAwaitingValidation(), OrderStatus.AwaitingValidation, false))
            AddDomainEvent(new OrderStatusChangedToAwaitingValidationDomainEvent(Id, _orderItems));
    }

    public void SetStockConfirmedStatus()
    {
        if (Apply(OrderRules.Op.create_SetStockConfirmed(), OrderStatus.StockConfirmed, false))
        {
            AddDomainEvent(new OrderStatusChangedToStockConfirmedDomainEvent(Id));
            Description = "All the items were confirmed with available stock.";
        }
    }

    public void SetPaidStatus()
    {
        if (Apply(OrderRules.Op.create_SetPaid(), OrderStatus.Paid, false))
        {
            AddDomainEvent(new OrderStatusChangedToPaidDomainEvent(Id, OrderItems));
            Description = "The payment was performed at a simulated \"American Bank checking bank account ending on XX35071\"";
        }
    }

    public void SetShippedStatus()
    {
        Apply(OrderRules.Op.create_SetShipped(), OrderStatus.Shipped, true);
        Description = "The order was shipped.";
        AddDomainEvent(new OrderShippedDomainEvent(this));
    }

    public void SetCancelledStatus()
    {
        Apply(OrderRules.Op.create_SetCancelled(), OrderStatus.Cancelled, true);
        Description = "The order was cancelled.";
        AddDomainEvent(new OrderCancelledDomainEvent(this));
    }

    public void SetCancelledStatusWhenStockIsRejected(IEnumerable<int> orderStockRejectedItems)
    {
        if (Apply(OrderRules.Op.create_SetCancelledStockRejected(), OrderStatus.Cancelled, false))
        {
            var itemsStockRejectedProductNames = OrderItems
                .Where(c => orderStockRejectedItems.Contains(c.ProductId))
                .Select(c => c.ProductName);

            var itemsStockRejectedDescription = string.Join(", ", itemsStockRejectedProductNames);
            Description = $"The product items don't have stock: ({itemsStockRejectedDescription}).";
        }
    }
    // ---- end of glue

    private void AddOrderStartedDomainEvent(string userId, string userName, int cardTypeId, string cardNumber,
            string cardSecurityNumber, string cardHolderName, DateTime cardExpiration)
    {
        var orderStartedDomainEvent = new OrderStartedDomainEvent(this, userId, userName, cardTypeId,
                                                                    cardNumber, cardSecurityNumber,
                                                                    cardHolderName, cardExpiration);

        this.AddDomainEvent(orderStartedDomainEvent);
    }

    private void StatusChangeException(OrderStatus orderStatusToChange)
    {
        throw new OrderingDomainException($"Is not possible to change the order status from {OrderStatus} to {orderStatusToChange}.");
    }

    public decimal GetTotal() => _orderItems.Sum(o => o.Units * o.UnitPrice);
}
