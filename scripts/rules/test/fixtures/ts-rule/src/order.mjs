// The application's order (the code under test of the typescript fixture). Its status is ES #private (the owner's
// ruling, round 6): only the class's own methods reach it, and the runtime refuses every other access.
export class Order {
  #status = 'submitted';

  get status() {
    return this.#status;
  }

  pay() {
    if (this.#status === 'cancelled') throw new Error('a cancelled order cannot be paid');
    this.#status = 'paid';
  }

  cancel() {
    if (this.#status === 'paid') throw new Error('a paid order cannot be cancelled');
    this.#status = 'cancelled';
  }
}
