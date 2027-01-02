type Remembered<T> = { answer: Promise<T>; until: number };

/**
 * Answers from Slack about one thing each, kept for a while. Callers asking
 * the same share one request, a failure isn't kept, and a request that
 * outlasts the wait still finishes, so Slack's next try finds the answer.
 */
export class RememberedAnswers<T> {
  private readonly kept = new Map<string, Remembered<T>>();

  constructor(
    private readonly options: {
      /** How long an answer is kept. */
      keptForMs: (answer: T, key: string) => number;
      max: number;
      /** The error a caller gets when its wait is over. */
      timedOut: () => Error;
    },
  ) {}

  async get(key: string, ask: () => Promise<T>, waitMs: number): Promise<T> {
    let entry = this.kept.get(key);
    if (!entry || entry.until <= Date.now()) {
      const asked: Remembered<T> = { answer: ask(), until: Number.POSITIVE_INFINITY };
      asked.answer.then(
        (answer) => {
          asked.until = Date.now() + this.options.keptForMs(answer, key);
        },
        () => {
          if (this.kept.get(key) === asked) this.kept.delete(key);
        },
      );
      this.kept.delete(key);
      this.kept.set(key, asked);
      if (this.kept.size > this.options.max) this.kept.delete(this.kept.keys().next().value!);
      entry = asked;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        entry.answer,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(this.options.timedOut()), Math.max(0, waitMs));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
