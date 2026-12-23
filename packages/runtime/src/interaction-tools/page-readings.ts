import type {
  BrowserActionReceipt,
  BrowserObservation,
  BrowserTargetListResponse,
} from "@opengeni/contracts";
import type { z } from "zod";
import {
  type BrowserTextFailedRequest,
  browserActionText,
  browserObservationText,
} from "../browser-model-text";
import {
  agentBrowserTarget,
  flattenBrowserNodes,
  projectBrowserObservation,
  selectAgentNodes,
} from "./page-view";
import type { BrowserTabsOutput } from "./schemas/browser-actions";
import {
  BROWSER_AGENT_MAX_NODE_BYTES,
  type BrowserAgentActionReceipt,
  type BrowserAgentNode,
  type BrowserAgentObservation,
  type BrowserReadInput,
  type BrowserReadOutput,
  type CompactBrowserActionReceipt,
} from "./schemas/browser-pages";

export function agentTargetList(
  list: z.infer<typeof BrowserTargetListResponse>,
): z.infer<typeof BrowserTabsOutput> {
  return {
    browserSessionId: list.browserSessionId,
    targets: list.targets.map(agentBrowserTarget),
  };
}

export function compactActionReceipt(
  receipt: z.infer<typeof BrowserActionReceipt>,
): z.infer<typeof CompactBrowserActionReceipt> {
  return {
    targetId: receipt.targetId,
    state: receipt.state,
    ...(receipt.error ? { error: receipt.error } : {}),
    ...(receipt.targets && receipt.targets.length > 0 ? { targets: receipt.targets } : {}),
    ...(receipt.notes && receipt.notes.length > 0 ? { notes: receipt.notes } : {}),
    ...(receipt.observation
      ? {
          observation: projectBrowserObservation(
            receipt.observation,
            "compact",
            (receipt.targets ?? []).flatMap((target) => (target.ref ? [target.ref] : [])),
          ),
        }
      : {}),
  };
}

export function readBrowserObservation(
  observation: z.infer<typeof BrowserObservation>,
  input: z.output<typeof BrowserReadInput>,
): z.infer<typeof BrowserReadOutput> {
  if (observation.semantic?.kind !== "snapshot") {
    throw new Error("browser focused read requires a complete accessibility snapshot");
  }
  const mode = input.mode && input.mode !== "dom" ? input.mode : "matches";
  const scopeRef = mode === "subtree" ? input.ref : input.scopeRef;
  const flattened = flattenBrowserNodes(observation.semantic.roots, scopeRef);
  const scopeFound = !scopeRef || flattened.some((entry) => entry.node.ref === scopeRef);
  const includes = (source: string | undefined, needle: string | undefined): boolean =>
    needle === undefined || (source ?? "").toLowerCase().includes(needle.toLowerCase());
  const matches = flattened.filter(({ node, withinScope }) => {
    if (!withinScope) return false;
    if (mode !== "subtree" && input.ref && node.ref !== input.ref) return false;
    if (input.role && node.role.toLowerCase() !== input.role.toLowerCase()) return false;
    if (!includes(node.name, input.nameContains)) return false;
    if (
      input.textContains &&
      ![node.name, node.description, typeof node.value === "string" ? node.value : undefined].some(
        (candidate) => includes(candidate, input.textContains),
      )
    )
      return false;
    if (
      input.state &&
      !node.states.some((state) => state.toLowerCase() === input.state!.toLowerCase())
    )
      return false;
    if (
      input.action &&
      !node.actions.some((action) => action.toLowerCase() === input.action!.toLowerCase())
    )
      return false;
    return true;
  });
  const projected =
    mode === "count"
      ? { nodes: [] as z.infer<typeof BrowserAgentNode>[], clippedFieldCount: 0 }
      : selectAgentNodes(matches, input.limit ?? 40, BROWSER_AGENT_MAX_NODE_BYTES, null);
  return {
    browserSessionId: observation.browserSessionId,
    targetId: observation.target.id,
    observationId: observation.observationId,
    targetGeneration: observation.target.targetGeneration,
    documentGeneration: observation.target.documentGeneration,
    frameId: observation.frameId,
    source: "accessibility",
    mode,
    scopeFound,
    nodes: projected.nodes,
    totalMatches: matches.length,
    omittedMatches: matches.length - projected.nodes.length,
    clippedFieldCount: projected.clippedFieldCount,
    maxNodeBytes: BROWSER_AGENT_MAX_NODE_BYTES,
  };
}

/** The text view of a complete observation (view=full): every node, every ref. */
function fullObservationText(
  observation: BrowserReadingForModel<typeof BrowserObservation>,
): string {
  const semantic = observation.semantic;
  const roots =
    semantic?.kind === "snapshot"
      ? semantic.roots
      : semantic?.kind === "diff"
        ? semantic.changed
        : [];
  return browserObservationText(
    {
      target: observation.target,
      viewport: observation.viewport,
      focusedRef: observation.focusedRef,
      changedRegions: observation.changedRegions,
      diagnostics: observation.diagnostics,
      diagnosticsSinceLastReading: observation.diagnosticsSinceLastReading,
      failedRequests: observation.failedRequests,
      dialog: observation.dialog,
      screenshot: observation.screenshot ?? undefined,
      notice: observation.notice,
      agentView: {
        sourceKind: semantic?.kind ?? "none",
        nodes: flattenBrowserNodes(roots).map(({ node, depth }) => ({
          ref: node.ref,
          role: node.role,
          depth,
          ...(node.name !== undefined ? { name: node.name } : {}),
          ...(node.description !== undefined ? { description: node.description } : {}),
          ...(node.value !== undefined ? { value: node.value } : {}),
          states: node.states,
          actions: node.actions,
        })),
        ...(semantic?.kind === "diff" && semantic.removedRefs.length > 0
          ? { removedRefCount: semantic.removedRefs.length }
          : {}),
      },
    },
    { allRefs: true },
  );
}

/** A reading with the diagnostics the model reads (see browserReadingForModel). */
type BrowserReadingForModel<Schema extends z.ZodTypeAny> = z.infer<Schema> & {
  diagnosticsSinceLastReading?: boolean;
  failedRequests?: BrowserTextFailedRequest[];
};

export function agentObservationText(
  observation: BrowserReadingForModel<typeof BrowserAgentObservation>,
): string {
  return "agentView" in observation
    ? browserObservationText(observation)
    : fullObservationText(observation);
}

export function agentActionText(receipt: z.infer<typeof BrowserAgentActionReceipt>): string {
  if ("protocolVersion" in receipt) {
    const text = browserActionText({
      targetId: receipt.targetId,
      state: receipt.state,
      error: receipt.error,
      ...(receipt.targets ? { targets: receipt.targets } : {}),
      ...(receipt.notes ? { notes: receipt.notes } : {}),
    });
    return receipt.observation ? `${text}\n${fullObservationText(receipt.observation)}` : text;
  }
  return browserActionText(receipt);
}
