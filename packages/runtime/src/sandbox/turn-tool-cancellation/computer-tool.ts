export function wrapComputer<T extends object>(
  computer: T,
  track: <U>(operation: () => Promise<U>) => Promise<U>,
): T {
  const wrapped = Object.create(Object.getPrototypeOf(computer)) as T & Record<string, unknown>;
  const wrappedRecord = wrapped as Record<string, unknown>;
  Object.assign(wrapped, computer);
  for (const method of [
    "initRun",
    "screenshot",
    "click",
    "doubleClick",
    "scroll",
    "type",
    "wait",
    "move",
    "keypress",
    "drag",
  ] as const) {
    const original = (computer as Record<string, unknown>)[method];
    if (typeof original !== "function") continue;
    wrappedRecord[method] = (...args: unknown[]) =>
      track(async () => await original.apply(computer, args));
  }
  return wrapped;
}
