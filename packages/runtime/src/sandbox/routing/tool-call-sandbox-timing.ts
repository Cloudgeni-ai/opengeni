// Where one tool call's time goes inside the routed sandbox: route
// resolution, snapshot waits, durable mutation admission, the provider call
// and durable mutation settlement. The tool wrapper opens a scope per call;
// the routing session opens and closes each routed operation in it; the
// run's tool-end hook takes the totals. Diagnostics only: nothing here can
// change an operation or its result.
//
// Scopes belong to one run (its run context object): call ids are only
// unique within a response, and two runs in one process may reuse one.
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
  /** Routed operations the call ran (operations nested in another are part
   * of the outer one). */
  operations: number;
  /** Wall time during which at least one of them was running. */
  routedMs: number;
  /** Per-operation phase time summed over the operations; `other` is what no
   * named phase covers. With overlapping operations the sum can exceed
   * `routedMs`. */
  phasesMs: Partial<Record<ToolCallSandboxPhase, number>>;
};

type Scope = { timing: ToolCallSandboxTiming; running: number; busySince: number };

const storage = new AsyncLocalStorage<Scope>();
// Set while a routed operation runs: an operation it starts is its own work.
const insideRoutedOperation = new AsyncLocalStorage<true>();
const callsByRun = new WeakMap<object, Map<string, Scope>>();
// Hosted apply_patch runs one operation at a time and gives its editor only
// the run context, so the run's current one is kept apart.
const applyPatchByRun = new WeakMap<object, Scope>();
// Within one run, a call whose end hook never runs must not grow its map
// without bound; the oldest open scope is dropped first.
const MAX_OPEN_CALLS_PER_RUN = 512;

function newScope(): Scope {
  return { timing: { operations: 0, routedMs: 0, phasesMs: {} }, running: 0, busySince: 0 };
}

function runKey(run: unknown): object | null {
  return run !== null && (typeof run === "object" || typeof run === "function") ? run : null;
}

/**
 * Run one tool call's body with a sandbox timing scope, kept under its run
 * context and call id. A nested invocation (one tool calling another) adds
 * to the enclosing call's scope.
 */
export async function runToolCallWithSandboxTiming<T>(
  run: unknown,
  callId: string | undefined,
  call: () => Promise<T>,
): Promise<T> {
  const key = runKey(run);
  if (!key || !callId || storage.getStore() !== undefined) return await call();
  let calls = callsByRun.get(key);
  if (!calls) {
    calls = new Map();
    callsByRun.set(key, calls);
  }
  let scope = calls.get(callId);
  if (!scope) {
    scope = newScope();
    if (calls.size >= MAX_OPEN_CALLS_PER_RUN) {
      const oldest = calls.keys().next().value;
      if (oldest !== undefined) calls.delete(oldest);
    }
    calls.set(callId, scope);
  }
  return await storage.run(scope, call);
}

/** Run one hosted apply_patch editor operation in its run's current scope. */
export async function runApplyPatchWithSandboxTiming<T>(
  run: unknown,
  call: () => Promise<T>,
): Promise<T> {
  const key = runKey(run);
  if (!key || storage.getStore() !== undefined) return await call();
  let scope = applyPatchByRun.get(key);
  if (!scope) {
    scope = newScope();
    applyPatchByRun.set(key, scope);
  }
  return await storage.run(scope, call);
}

/** Forget the run's current apply_patch scope (a new apply_patch call starts). */
export function resetApplyPatchSandboxTiming(run: unknown): void {
  const key = runKey(run);
  if (key) applyPatchByRun.delete(key);
}

export type RoutedSandboxOperationTiming = {
  /** Run `operation` as this routed operation's own work. */
  run<T>(operation: () => Promise<T>): Promise<T>;
  /** The operation finished, with its exclusive named phases. */
  close(input: {
    durationMs: number;
    phasesMs: Partial<Record<Exclude<ToolCallSandboxPhase, "other">, number>>;
  }): void;
};

/**
 * A routed operation starts. Returns its tool-call timing when it belongs to
 * a timed tool call and runs outside any other routed operation.
 */
export function openRoutedSandboxOperation(): RoutedSandboxOperationTiming | undefined {
  const scope = storage.getStore();
  if (!scope || insideRoutedOperation.getStore()) return undefined;
  if (scope.running === 0) scope.busySince = performance.now();
  scope.running += 1;
  let closed = false;
  return {
    run: async (operation) => await insideRoutedOperation.run(true, operation),
    close: ({ durationMs, phasesMs }) => {
      if (closed) return;
      closed = true;
      scope.running -= 1;
      const timing = scope.timing;
      if (scope.running === 0) timing.routedMs += Math.max(0, performance.now() - scope.busySince);
      timing.operations += 1;
      const total = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
      let named = 0;
      for (const [phase, ms] of Object.entries(phasesMs) as Array<
        [ToolCallSandboxPhase, number | undefined]
      >) {
        if (ms === undefined || !Number.isFinite(ms) || ms <= 0) continue;
        named += ms;
        timing.phasesMs[phase] = (timing.phasesMs[phase] ?? 0) + ms;
      }
      const other = total - named;
      if (other > 0) timing.phasesMs.other = (timing.phasesMs.other ?? 0) + other;
    },
  };
}

/**
 * The call's totals, once, when it ran routed operations: later reads start
 * empty. A hosted apply_patch call (`applyPatch`) falls back to its run's
 * current apply_patch scope.
 */
export function takeToolCallSandboxTiming(
  run: unknown,
  callId: string,
  options: { applyPatch?: boolean } = {},
): ToolCallSandboxTiming | undefined {
  const key = runKey(run);
  if (!key) return undefined;
  const calls = callsByRun.get(key);
  let scope = calls?.get(callId);
  if (scope) calls!.delete(callId);
  if (!scope && options.applyPatch) {
    scope = applyPatchByRun.get(key);
    applyPatchByRun.delete(key);
  }
  return scope && scope.timing.operations > 0 ? scope.timing : undefined;
}
