// The shipped code.
public final class Order {
    /*@ public normal_behavior
      @   ensures \result == Spec.stepSpec(s, pay);
      @ pure @*/
    public static int step(int s, boolean pay) {
        if (s == Spec.CANCELLED) return Spec.CANCELLED;
        if (pay) return Spec.PAID;
        if (s == Spec.PAID) return Spec.PAID;
        return Spec.CANCELLED;
    }
}
