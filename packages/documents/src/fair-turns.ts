type Waiting = { grant: () => void };

/** How long a caller waits in line, and how long that line may get. */
export type TurnWait = {
  milliseconds: number;
  inLine: number;
  inLinePerKey: number;
};

/** No turn came up within the caller's wait, or the line was already full. */
export class BusyError extends Error {
  constructor() {
    super("Busy. Try again in a moment.");
    this.name = "BusyError";
  }
}

/**
 * Runs at most `limit` tasks at once and at most one per key. Keys that are
 * waiting take turns, so one key's backlog never holds up another's.
 */
export class FairTurns {
  readonly #running = new Set<string>();
  /** In turn order: a key goes to the back when it gets its turn. */
  readonly #waiting = new Map<string, Waiting[]>();

  constructor(private readonly limit: number) {}

  /** Without `wait`, the task waits for its turn as long as it takes. */
  async run<T>(
    key: string,
    options: { signal?: AbortSignal | undefined; wait?: TurnWait | undefined },
    task: () => Promise<T>,
  ): Promise<T> {
    await this.#turn(key, options.signal, options.wait);
    try {
      return await task();
    } finally {
      this.#running.delete(key);
      this.#next();
    }
  }

  #turn(key: string, signal: AbortSignal | undefined, wait: TurnWait | undefined): Promise<void> {
    signal?.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      let granted = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const waiting: Waiting = {
        grant: () => {
          granted = true;
          settled();
          resolve();
        },
      };
      const leave = (reason: unknown) => {
        settled();
        const left = (this.#waiting.get(key) ?? []).filter((each) => each !== waiting);
        if (left.length > 0) this.#waiting.set(key, left);
        else this.#waiting.delete(key);
        reject(reason);
      };
      const onAbort = () => leave(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiting.set(key, [...(this.#waiting.get(key) ?? []), waiting]);
      this.#next();
      if (granted || !wait) return;
      const inLine = [...this.#waiting.values()].reduce((sum, each) => sum + each.length, 0);
      if (inLine > wait.inLine || this.#waiting.get(key)!.length > wait.inLinePerKey) {
        leave(new BusyError());
      } else {
        timer = setTimeout(() => leave(new BusyError()), wait.milliseconds);
      }
    });
  }

  #next(): void {
    for (const [key, [first, ...rest]] of [...this.#waiting]) {
      if (this.#running.size >= this.limit) return;
      if (this.#running.has(key) || !first) continue;
      this.#waiting.delete(key);
      if (rest.length > 0) this.#waiting.set(key, rest);
      this.#running.add(key);
      first.grant();
    }
  }
}
