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
