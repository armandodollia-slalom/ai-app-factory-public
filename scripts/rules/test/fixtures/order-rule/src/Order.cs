namespace Shop;

public enum Status { Submitted, Paid, Cancelled }

public sealed class Order
{
    private Status _status = Status.Submitted;

    public Status Status => _status;

    public void Pay()
    {
        if (_status == Status.Cancelled) throw new InvalidOperationException("a cancelled order cannot be paid");
        _status = Status.Paid;
    }

    public void Cancel()
    {
        if (_status == Status.Paid) throw new InvalidOperationException("a paid order cannot be cancelled");
        _status = Status.Cancelled;
    }
}
