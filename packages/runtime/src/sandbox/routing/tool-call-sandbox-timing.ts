// Where one tool call's time goes inside the routed sandbox: route
// resolution, snapshot waits, durable mutation admission, the provider call
// and durable mutation settlement, summed over the call's routed operations.
// The tool wrapper opens a scope per call; the routing session adds each
// finished operation to it; the run's tool-end hook takes the totals by call
// id. Diagnostics only: nothing here can change an operation or its result.
//
// Dependency-free (node:async_hooks only) so the routing session and the tool
// wrappers can share it without an import cycle.

import { AsyncLocalStorage } from "node:async_hooks";

export type ToolCallSandboxPhase =
  | "route"
  | "snapshot_wait"
  | "admission"
  | "provider"
  | "settlement"
  | "other";

export type ToolCallSandboxTiming = {
  /** Routed operations the call ran. */
  operations: number;
  /** Wall time of those operations, from dispatch to settlement. */
  routedMs: number;
  /** Exclusive parts of `routedMs`; `other` is what no named phase covers. */
  phasesMs: Partial<Record<ToolCallSandboxPhase, number>>;
};

const storage = new AsyncLocalStorage<ToolCallSandboxTiming>();
const openByCallId = new Map<string, ToolCallSandboxTiming>();
// A call whose end hook never runs (an aborted run) must not grow the map
// without bound; the oldest open scope is dropped first.
const MAX_OPEN_CALLS = 4096;

/** Whether an operation running now belongs to a timed tool call. */
export function hasToolCallSandboxTiming(): boolean {
  return storage.getStore() !== undefined;
}

/**
 * Run one tool call's body with a sandbox timing scope. A nested invocation
 * (one tool calling another) adds to the enclosing call's scope. Invoking
 * the same call id again adds to the same totals until they are taken.
 */
export async function runToolCallWithSandboxTiming<T>(
  callId: string | undefined,
  call: () => Promise<T>,
): Promise<T> {
  if (!callId || storage.getStore() !== undefined) return await call();
  let timing = openByCallId.get(callId);
  if (!timing) {
    timing = { operations: 0, routedMs: 0, phasesMs: {} };
    if (openByCallId.size >= MAX_OPEN_CALLS) {
      const oldest = openByCallId.keys().next().value;
      if (oldest !== undefined) openByCallId.delete(oldest);
    }
    openByCallId.set(callId, timing);
  }
  return await storage.run(timing, call);
}

/** Add one finished routed operation to the current tool call, if any. */
export function noteRoutedSandboxOperation(input: {
  durationMs: number;
  phasesMs: Partial<Record<Exclude<ToolCallSandboxPhase, "other">, number>>;
}): void {
  const timing = storage.getStore();
  if (!timing || !Number.isFinite(input.durationMs)) return;
  const total = Math.max(0, input.durationMs);
  let named = 0;
  timing.operations += 1;
  timing.routedMs += total;
  for (const [phase, ms] of Object.entries(input.phasesMs) as Array<
    [ToolCallSandboxPhase, number | undefined]
  >) {
    if (ms === undefined || !Number.isFinite(ms) || ms <= 0) continue;
    named += ms;
    timing.phasesMs[phase] = (timing.phasesMs[phase] ?? 0) + ms;
  }
  const other = total - named;
  if (other > 0) timing.phasesMs.other = (timing.phasesMs.other ?? 0) + other;
}

/** The call's totals, once: later reads of the same id start empty. */
export function takeToolCallSandboxTiming(callId: string): ToolCallSandboxTiming | undefined {
  const timing = openByCallId.get(callId);
  if (timing) openByCallId.delete(callId);
  return timing;
}
