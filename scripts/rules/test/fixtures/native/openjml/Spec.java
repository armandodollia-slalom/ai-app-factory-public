// RULE-1 (locked): the statement and the definitions it uses.
public final class Spec {
    public static final int SUBMITTED = 0, PAID = 1, CANCELLED = 2;

    /*@ public normal_behavior
      @   ensures \result == (s == CANCELLED ? CANCELLED : (pay ? PAID : (s == PAID ? PAID : CANCELLED)));
      @ public static model pure int stepSpec(int s, boolean pay) {
      @   return s == CANCELLED ? CANCELLED : (pay ? PAID : (s == PAID ? PAID : CANCELLED));
      @ }
      @
      @ public normal_behavior
      @   ensures \result == (stepSpec(CANCELLED, pay) != PAID);
      @ public static model pure boolean rule1Holds(boolean pay) {
      @   return stepSpec(CANCELLED, pay) != PAID;
      @ }
      @*/
}
