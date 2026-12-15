import { useSyncExternalStore } from "react";

export class Store<State> {
  #state: State;
  readonly #listeners = new Set<() => void>();

  constructor(initial: State) {
    this.#state = initial;
  }

  get = (): State => this.#state;

  set(change: Partial<State>): void {
    this.#state = { ...this.#state, ...change };
    for (const listener of this.#listeners) listener();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  use<Selected>(select: (state: State) => Selected): Selected {
    // oxlint-disable-next-line react-hooks/rules-of-hooks
    return useSyncExternalStore(this.subscribe, () => select(this.#state));
  }
}
