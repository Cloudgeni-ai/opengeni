import type { Model, Tool } from "@openai/agents";
import { isRecord } from "@opengeni/contracts/values";
import type { ConnectableIntegrations } from "./connectable-integrations";
import { DISPATCH_MARKER_KEY, FAMILY_DISCLOSURE_MARKER_KEY, SEARCH_MARKER_KEY } from "./constants";

export type CloneCapableAgent = {
  getAllTools: (runContext: unknown) => Promise<Tool[]>;
  clone?: (config: unknown) => CloneCapableAgent;
  model?: string | Model;
};

export type GenericDispatchMarker = {
  version: 1;
  arguments: string;
};

export type GenericSearchMarker = {
  version: 1 | 2;
  output: string;
  /** Version 2 distinguishes compact hits from actually loaded definitions. */
  tools?: Record<string, unknown>[];
  /**
   * Native routes only: what the search output cannot carry, said after the
   * search result (generic routes put it in output): close candidates it did
   * not load, integrations it named that the person can connect, and the
   * person's other connected accounts.
   */
  notice?: string;
  /**
   * Generic routes: the disclosure tells the model to call these tools through
   * tool_invoke only (see toolDisclosureItem). Absent on a search recorded
   * before this existed, which keeps the text it was first sent with.
   */
  invokeOnly?: true;
};

/** A search decided but not yet recorded in the turn's search state. */
export type SearchDecision = {
  result: GenericSearchMarker;
  query: string;
  names: readonly string[] | undefined;
  /**
   * Integrations the search names that the person can connect. Their notice
   * is added once the call is accepted, after any Connect card is shown.
   */
  connectable?: ConnectableIntegrations;
};

/**
 * Written once when the model calls an interaction entry tool (browser_open,
 * computer_open). The schemas are frozen at that moment so the disclosure the
 * provider sees after the step's results never changes on later requests,
 * even after a deploy changes the live catalog.
 */
export type FamilyDisclosureMarker = {
  version: 1;
  tools: Record<string, unknown>[];
  /**
   * Native routes retain native loading; generic routes use tool_invoke.
   * Preserve the originating route on replay, never rewrite an old receipt.
   */
  viaToolInvoke: boolean;
  /** As GenericSearchMarker.invokeOnly. */
  invokeOnly?: true;
};

export type FunctionCallItem = {
  type: "function_call";
  callId: string;
  name: string;
  arguments: string;
  providerData?: Record<string, unknown>;
  [key: string]: unknown;
};

export function isFunctionTool(tool: Tool): tool is Tool & {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict: boolean;
} {
  return tool.type === "function" && typeof (tool as { name?: unknown }).name === "string";
}

export function parseJsonObject(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function restoredProviderData(providerData: unknown): Record<string, unknown> | undefined {
  if (!isRecord(providerData)) return undefined;
  const restored = { ...providerData };
  delete restored[DISPATCH_MARKER_KEY];
  delete restored[SEARCH_MARKER_KEY];
  delete restored[FAMILY_DISCLOSURE_MARKER_KEY];
  return Object.keys(restored).length > 0 ? restored : undefined;
}

export function callId(candidate: Record<string, unknown>): string | null {
  if (typeof candidate.callId === "string") return candidate.callId;
  if (typeof candidate.call_id === "string") return candidate.call_id;
  const providerData = isRecord(candidate.providerData) ? candidate.providerData : null;
  return providerData && typeof providerData.call_id === "string" ? providerData.call_id : null;
}
