import { AsyncLocalStorage } from "node:async_hooks";
import type { CallModelInputFilter, ModelRequest } from "@openai/agents";
import { findCompactionNeededError, type CompactionNeededError } from "./compaction/errors";
import { ModelStepHandover } from "./model-step-handover";
import { cloneRequestValue } from "./request-clone";

/** One owner per run; never share a prefix between sessions or rebuilt agents. */
const requests = new WeakMap<object, Omit<ModelRequest, "input">>();
/**
 * The history of the ordinary request that was prepared but withheld because
 * compaction became due at that model boundary. Only a withheld request is
 * kept: it is exactly what the provider would have received next, so it covers
 * every durable item at the moment compaction starts.
 */
const withheldInputs = new WeakMap<object, Array<Record<string, unknown>>>();
const dispatch = new AsyncLocalStorage<{
  agent: object;
  pending?: unknown;
  /** Rejects with the reason when the request being prepared must not be sent. */
  decision?: Promise<void>;
  onCompactionHandover?: (error: CompactionNeededError) => void;
}>();
const queued = new WeakMap<object, unknown>();

/**
 * Appended after the checkpoint prompt when a prepared checkpoint request keeps
 * the agent's tools for cache reuse. A separate trailing user message keeps the
 * shared checkpoint prompt verbatim.
 */
export const PREPARED_COMPACTION_TEXT_ONLY_INSTRUCTION =
  "Respond with the summary as plain text only. Do not call any tools.";

export function queuePreparedCompaction(agent: object, error: unknown): void {
  queued.set(agent, error);
}

export function withPreparedCompactionRequest<T>(
  agent: object,
  run: () => T,
  onCompactionHandover?: (error: CompactionNeededError) => void,
): T {
  const pending = queued.get(agent);
  queued.delete(agent);
  return dispatch.run(
    { agent, pending, ...(onCompactionHandover ? { onCompactionHandover } : {}) },
    run,
  );
}

/**
 * Let the request being prepared wait for this decision at its model boundary,
 * so preparation and the host's admission checks go on meanwhile. Returns false,
 * without starting it, when no run owns the request.
 */
export function decideCompactionAtModelBoundary(decide: () => Promise<void>): boolean {
  const scope = dispatch.getStore();
  if (!scope) return false;
  scope.decision = decide();
  // A request that ends before its boundary never asks for the answer.
  scope.decision.catch(() => undefined);
  return true;
}

/** Called after SDK sandbox preparation AND lazy-tool filtering, before transport. */
export async function rememberPreparedModelRequest(request: ModelRequest): Promise<void> {
  const scope = dispatch.getStore();
  if (!scope) return;
  try {
    // Kept for a repeat of this request: an answer that failed stops that too.
    await scope.decision;
  } catch (error) {
    if (!findCompactionNeededError(error)) throw error;
    scope.pending = error;
  }
  const { input: _input, ...prefix } = request;
  requests.set(scope.agent, {
    ...prefix,
    tools: cloneRequestValue(request.tools),
    modelSettings: cloneRequestValue(request.modelSettings),
  });
  if (!scope.pending) {
    withheldInputs.delete(scope.agent);
    return;
  }
  // History items are immutable once in the run; copying the array is enough.
  if (Array.isArray(request.input))
    withheldInputs.set(scope.agent, [...request.input] as Array<Record<string, unknown>>);
  else withheldInputs.delete(scope.agent);
  const compaction = findCompactionNeededError(scope.pending);
  if (compaction && scope.onCompactionHandover) {
    // A thrown stream error discards already queued tool results. The worker
    // drains this ordinary SDK handover before raising the original signal.
    scope.onCompactionHandover(compaction);
    throw new ModelStepHandover("compaction");
  }
  throw scope.pending;
}

export function preparedCompactionRequest(agent: object): Omit<ModelRequest, "input"> {
  const request = requests.get(agent);
  if (!request) throw new Error("Compaction requires a prepared model request");
  return request;
}

/**
 * Take the exact history of the ordinary request withheld at the latest model
 * boundary, after every model-input filter and lazy-tool restoration. A
 * checkpoint that sends this history plus its prompt extends the previous
 * ordinary request byte for byte, so it reads the warm prompt cache. Re-deriving
 * the history from durable items instead diverges wherever the ordinary path
 * inserts or rewrites request-local items (tool disclosures, restored search
 * results), and Claude then also drops every later signed thinking block.
 * Returns undefined when no request was withheld; one compaction consumes it.
 */
export function takeWithheldCompactionInput(
  agent: object,
): Array<Record<string, unknown>> | undefined {
  const input = withheldInputs.get(agent);
  withheldInputs.delete(agent);
  return input;
}

/** Finish normal preparation, but never send ordinary inference once compaction is due. */
export function deferCompactionToModelBoundary(filter: CallModelInputFilter): CallModelInputFilter {
  return async (args) => {
    try {
      return await filter(args);
    } catch (error) {
      const scope = dispatch.getStore();
      if (!scope || !findCompactionNeededError(error)) throw error;
      scope.pending = error;
      return args.modelData;
    }
  };
}
