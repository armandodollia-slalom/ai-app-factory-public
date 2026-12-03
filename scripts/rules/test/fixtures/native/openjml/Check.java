// The rule's locked check: the proofs establish the locked rule, and the shipped step guarantees the locked spec.
public final class Check {
    /*@ public normal_behavior
      @   ensures Spec.rule1Holds(pay);
      @ pure @*/
    public static void checkRule1(boolean pay) {
        Proofs.rule1(pay);
    }

    /*@ public normal_behavior
      @   ensures true;
      @ pure @*/
    public static void checkStepLink(int s, boolean pay) {
        int r = Order.step(s, pay);
        //@ assert r == Spec.stepSpec(s, pay);
    }
}
