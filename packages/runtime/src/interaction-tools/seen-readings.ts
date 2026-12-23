import type { AttemptToolExecutionContext } from "@opengeni/codemode";
import {
  INTERACTION_MAX_DIAGNOSTIC_ENTRIES,
  type InteractionDiagnosticSummary,
} from "@opengeni/contracts";
import type { z } from "zod";
import {
  type BrowserTextFailedRequest,
  type BrowserTextObservation,
  failedRequestUrl,
} from "../browser-model-text";
import type { computerObservationText } from "../computer-model-text";
import type { InteractionToolContext } from "./context";
import type { BrowserAgentObservation } from "./schemas/browser-pages";
import { BROWSER_FAILED_REQUESTS_LISTED, NO_BROWSER_DIAGNOSTICS } from "./screenshots";

export function seenComputerKey(observation: {
  computerSessionId: string;
  target: { id: string };
}) {
  return `${observation.computerSessionId}\u0000${observation.target.id}`;
}

export function rememberComputerReading(
  tools: InteractionToolContext,
  observation: Parameters<typeof computerObservationText>[0] & { computerSessionId: string },
) {
  const key = seenComputerKey(observation);
  tools.computerSeen.delete(key);
  tools.computerSeen.set(key, observation);
  while (tools.computerSeen.size > 32)
    tools.computerSeen.delete(tools.computerSeen.keys().next().value!);
}

export function fullFrameKey(computerSessionId: string, targetId: string) {
  return `${computerSessionId}\u0000${targetId}`;
}

export function rememberFullFrame(
  tools: InteractionToolContext,
  computerSessionId: string,
  targetId: string,
  frame: { width: number; height: number; region?: unknown },
) {
  if (frame.region !== undefined) return;
  const key = fullFrameKey(computerSessionId, targetId);
  tools.fullFrameSizes.delete(key);
  tools.fullFrameSizes.set(key, { width: frame.width, height: frame.height });
  while (tools.fullFrameSizes.size > 32)
    tools.fullFrameSizes.delete(tools.fullFrameSizes.keys().next().value!);
}

function tabGeneration(target: { controllerGeneration: string; targetGeneration: string }) {
  return `${target.controllerGeneration}\u0000${target.targetGeneration}`;
}

function diagnosticsBase(
  tools: InteractionToolContext,
  target: {
    id: string;
    controllerGeneration: string;
    targetGeneration: string;
  },
) {
  const seen = tools.browserDiagnosticsSeen.get(target.id);
  return seen?.generation === tabGeneration(target) ? seen.diagnostics : null;
}

/**
 * Reads which requests failed since the model's last reading of the tab,
 * when its count rose, so the model text names them (method, URL, error)
 * rather than only counting them. A failed read leaves the count alone.
 */
export async function noteFailedRequests<
  Observation extends z.infer<typeof BrowserAgentObservation>,
>(
  tools: InteractionToolContext,
  context: AttemptToolExecutionContext,
  browserSessionId: string,
  observation: Observation,
): Promise<Observation> {
  if (context.caller.kind !== "model") return observation;
  const fresh =
    (observation.diagnostics?.failedRequestCount ?? 0) -
    (diagnosticsBase(tools, observation.target)?.failedRequestCount ?? 0);
  if (fresh <= 0) return observation;
  const generation = tabGeneration(observation.target);
  const known = tools.failedRequestCursors.get(observation.target.id);
  try {
    const batch = await tools.input.transport.listBrowserDiagnostics(
      tools.input.workspaceId,
      browserSessionId,
      observation.target.id,
      {
        kinds: ["failed_request"],
        ...(known?.generation === generation ? { after: known.cursor } : {}),
        limit: INTERACTION_MAX_DIAGNOSTIC_ENTRIES,
      },
    );
    if (tabGeneration(batch) !== generation) return observation;
    tools.failedRequestCursors.delete(observation.target.id);
    tools.failedRequestCursors.set(observation.target.id, { generation, cursor: batch.cursor });
    while (tools.failedRequestCursors.size > 32)
      tools.failedRequestCursors.delete(tools.failedRequestCursors.keys().next().value!);
    const found = batch.entries.slice(-Math.min(fresh, BROWSER_FAILED_REQUESTS_LISTED));
    if (found.length === 0) return observation;
    tools.failedRequestsFound.set(
      context.operationId,
      found.map((entry) => ({
        method: entry.method,
        url: failedRequestUrl(entry.url),
        message: entry.message,
      })),
    );
    while (tools.failedRequestsFound.size > 32)
      tools.failedRequestsFound.delete(tools.failedRequestsFound.keys().next().value!);
  } catch {
    // The reading still reports how many failed.
  }
  return observation;
}

/**
 * The reading as the model reads it: its diagnostics are those since the
 * model's last reading of the same tab, and the failed requests this call
 * found are named. Records the counts as the model's new baseline.
 */
export function browserReadingForModel<
  Observation extends {
    target: { id: string; controllerGeneration: string; targetGeneration: string };
    diagnostics?: z.infer<typeof InteractionDiagnosticSummary> | undefined;
  },
>(
  tools: InteractionToolContext,
  context: AttemptToolExecutionContext,
  observation: Observation,
): Observation & {
  diagnosticsSinceLastReading?: boolean;
  failedRequests?: BrowserTextFailedRequest[];
} {
  if (context.caller.kind !== "model") return observation;
  const failedRequests = tools.failedRequestsFound.get(context.operationId);
  tools.failedRequestsFound.delete(context.operationId);
  const current = observation.diagnostics ?? NO_BROWSER_DIAGNOSTICS;
  const base = diagnosticsBase(tools, observation.target);
  tools.browserDiagnosticsSeen.delete(observation.target.id);
  tools.browserDiagnosticsSeen.set(observation.target.id, {
    generation: tabGeneration(observation.target),
    diagnostics: current,
  });
  while (tools.browserDiagnosticsSeen.size > 32)
    tools.browserDiagnosticsSeen.delete(tools.browserDiagnosticsSeen.keys().next().value!);
  const named = failedRequests ? { failedRequests } : {};
  if (!base) return { ...observation, ...named };
  return {
    ...observation,
    diagnostics: {
      consoleErrorCount: Math.max(0, current.consoleErrorCount - base.consoleErrorCount),
      failedRequestCount: Math.max(0, current.failedRequestCount - base.failedRequestCount),
      downloadCount: Math.max(0, current.downloadCount - base.downloadCount),
      pageErrorCount: Math.max(0, current.pageErrorCount - base.pageErrorCount),
    },
    diagnosticsSinceLastReading: true,
    ...named,
  };
}

export function rememberBrowserReading(
  tools: InteractionToolContext,
  context: AttemptToolExecutionContext,
  observation: BrowserTextObservation | undefined,
) {
  if (context.caller.kind !== "model" || !observation) return;
  tools.browserSeen.delete(observation.target.id);
  tools.browserSeen.set(observation.target.id, observation);
  while (tools.browserSeen.size > 32)
    tools.browserSeen.delete(tools.browserSeen.keys().next().value!);
}
