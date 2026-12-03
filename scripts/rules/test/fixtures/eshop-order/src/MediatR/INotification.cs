// A stand-in for MediatR's INotification (eShop's Ordering.Domain references the MediatR package for it alone), so
// the fixture builds offline.
namespace MediatR;

public interface INotification
{
}
