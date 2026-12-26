import { afterEach, beforeEach } from "bun:test";

/**
 * A card takes no press until it has been in its place for a moment. For tests
 * about something else: every look at the clock finds that moment long past.
 */
export function pressCardsAtOnce(): void {
  const real = performance.now;
  let ahead = 0;
  beforeEach(() => {
    performance.now = () => real.call(performance) + (ahead += 1_000);
  });
  afterEach(() => {
    performance.now = real;
  });
}

/**
 * Nothing is laid out in a test, so this says which choices are on screen: all
 * of them, except those put in `below` before the card comes up. `scroll` brings
 * those up too, as scrolling the card does.
 */
export function choicesOnScreen(): { below: Set<string>; scroll: () => void } {
  const real = globalThis.IntersectionObserver;
  const below = new Set<string>();
  const observers = new Set<() => void>();
  beforeEach(() => {
    below.clear();
    globalThis.IntersectionObserver = class {
      private readonly seen = new Set<Element>();
      constructor(private readonly tell: IntersectionObserverCallback) {
        observers.add(this.look);
      }
      private readonly look = () => {
        const entries = [...this.seen].map((target) => ({
          target,
          intersectionRatio: below.has(target.getAttribute("data-decision-choice") ?? "") ? 0 : 1,
        }));
        this.tell(
          entries as unknown as IntersectionObserverEntry[],
          this as unknown as IntersectionObserver,
        );
      };
      observe(target: Element) {
        this.seen.add(target);
        this.look();
      }
      disconnect() {
        observers.delete(this.look);
      }
    } as unknown as typeof IntersectionObserver;
  });
  afterEach(() => {
    globalThis.IntersectionObserver = real;
  });
  return {
    below,
    scroll: () => {
      below.clear();
      for (const look of observers) look();
    },
  };
}
