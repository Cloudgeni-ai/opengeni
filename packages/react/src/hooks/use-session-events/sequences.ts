import { type SessionEvent, sessionEventStreamCoveredThrough } from "@opengeni/sdk";

export function isLogStart(event: SessionEvent): boolean {
  return event.type === "session.created" || event.sequence <= 1;
}

export function maxResumeSequence(events: readonly SessionEvent[]): number {
  return events.reduce((max, event) => Math.max(max, eventResumeSequence(event)), 0);
}

export function maxResumeSequenceOrNull(events: readonly SessionEvent[]): number | null {
  return events.length > 0 ? maxResumeSequence(events) : null;
}

export function eventResumeSequence(event: SessionEvent): number {
  const streamedCoverage = sessionEventStreamCoveredThrough(event);
  if (streamedCoverage !== null) return streamedCoverage;
  return typeof event.coveredThrough === "number" &&
    Number.isSafeInteger(event.coveredThrough) &&
    event.coveredThrough >= event.sequence
    ? event.coveredThrough
    : event.sequence;
}

export function assertAscending(events: SessionEvent[]): void {
  for (let index = 1; index < events.length; index += 1) {
    if (events[index - 1]!.sequence >= events[index]!.sequence) {
      throw new Error("@opengeni/react: session events must be ordered by ascending sequence");
    }
  }
}

export function assertPrependOrder(existing: SessionEvent[], older: SessionEvent[]): void {
  if (!shouldAssertDevelopment() || existing.length === 0 || older.length === 0) {
    return;
  }
  if (older[older.length - 1]!.sequence >= existing[0]!.sequence) {
    throw new Error("@opengeni/react: loadOlder returned overlapping session events");
  }
}

export function assertAppendOrder(existing: SessionEvent[], newer: SessionEvent[]): void {
  if (!shouldAssertDevelopment() || existing.length === 0 || newer.length === 0) {
    return;
  }
  if (newer[0]!.sequence <= existing[existing.length - 1]!.sequence) {
    throw new Error("@opengeni/react: loadNewer returned overlapping session events");
  }
}

function shouldAssertDevelopment(): boolean {
  const processEnv = (globalThis as { process?: { env?: { NODE_ENV?: string } } }).process?.env;
  return processEnv !== undefined && processEnv.NODE_ENV !== "production";
}

export function abortError(): Error {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * One rejoin attempt's cancellation: its signal, whether it still owns state,
 * and `progress`, reported after each completed read (it keeps a slow but
 * progressing attempt from being abandoned as stalled).
 */
export type RejoinScope = { signal: AbortSignal; isCurrent: () => boolean; progress?: () => void };

export type RejoinOutcome = "joined" | "reload";
