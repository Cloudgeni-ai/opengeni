import { appendFileSync } from "node:fs";

/** Harness events in order, kept on disk (timeline.jsonl) and in memory. */
export type TimelineEvent = {
  t: number;
  kind: string;
  [field: string]: unknown;
};

export class Timeline {
  readonly events: TimelineEvent[] = [];
  constructor(
    private readonly file: string,
    private readonly echo: boolean = false,
  ) {}

  record(kind: string, fields: Record<string, unknown> = {}): TimelineEvent {
    const event = { t: Date.now(), ...fields, kind };
    this.events.push(event);
    appendFileSync(this.file, `${JSON.stringify(event)}\n`);
    if (this.echo)
      console.log(`[${new Date(event.t).toISOString()}] ${kind} ${JSON.stringify(fields)}`);
    return event;
  }

  /** Events in [from, to], optionally only those naming one of `keys`. */
  window(from: number, to: number, keys?: string[]): TimelineEvent[] {
    return this.events.filter((event) => {
      if (event.t < from || event.t > to) return false;
      if (!keys) return true;
      const text = JSON.stringify(event);
      return keys.some((key) => text.includes(key)) || event.kind.startsWith("fault.");
    });
  }
}
