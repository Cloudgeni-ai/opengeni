import { TOOL_DISCOVERY_CARD_META_KEY } from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import { INTEGRATION_CARD_TOOL_NAME } from "../codex-tool-search";
import type { ConnectableIntegration } from "./connectable-integrations";

/** Why tool discovery showed no Connect card for an integration a request may name. */
export type DiscoveryCardSkipReason =
  | "several_named"
  | "not_distinctive"
  | "connected_alternative"
  | "lookup_timed_out"
  | "lookup_failed"
  | "no_card_tool";

/**
 * What became of a Connect card tool discovery could have shown, when none
 * was newly shown: skipped (and why), already in the chat, not shown by the
 * card tool (setup not permitted or unavailable), or a failed card call.
 * Recorded as a `tool.discovery_card` session event.
 */
export type DiscoveryCardEvent = {
  source: "tool_search" | "tool_list";
  outcome: "skipped" | "already_shown" | "not_shown" | "failed";
  reason?: DiscoveryCardSkipReason | "timeout" | "error";
  query: string;
  integrations: { capabilityId: string; name: string }[];
};

export type DiscoveryCardSink = (event: DiscoveryCardEvent) => void | Promise<void>;

/**
 * A Connect card in the chat after a search showed it: shown now, or already
 * shown since the person's latest message.
 */
export type ConnectCardReceipt = {
  eventId: string;
  alreadyShown: boolean;
  /** What the card tool said about it, for the model. */
  message?: string;
};

/**
 * Whether a search's Connect card is in the chat: a receipt, null when the
 * card tool answered without one, or "unknown" when the call failed or timed
 * out and the card may or may not have been posted.
 */
export type ConnectCardOutcome = ConnectCardReceipt | null | "unknown";

/**
 * Shows an integration's Connect card in this chat, as a call of the card tool
 * would, not again until the person writes. Null when the tool answered that
 * no card is in the chat.
 */
export type ConnectCardRequest = (
  integration: ConnectableIntegration,
  signal?: AbortSignal,
) => Promise<ConnectCardReceipt | null>;

/**
 * The structured counterpart of connectableIntegrationNotice: whether a
 * Connect card is in the chat, and which event shows it. A reply can rely on
 * it instead of assuming a card was shown. Undefined when that is unknown.
 */
export function connectCardField(
  integration: ConnectableIntegration | undefined,
  card: ConnectCardOutcome | undefined,
): Record<string, unknown> | undefined {
  if (card === "unknown") return undefined;
  return card && integration
    ? {
        shown: true,
        capabilityId: integration.capabilityId,
        eventId: card.eventId,
        ...(card.alreadyShown ? { alreadyShown: true } : {}),
      }
    : { shown: false };
}

/**
 * How long an accepted search waits for its Connect card: posting it reads the
 * catalog and writes the card, so it gets longer than the catalog read alone.
 */
const CONNECT_CARD_TIMEOUT_MS = 10_000;

/** The person-facing reason on a Connect card a search shows. */
function discoveryCardRationale(integration: ConnectableIntegration): string {
  return `Connect ${integration.name} so the agent can use it for this task.`;
}

/**
 * Shows a Connect card with the harness control server's card tool, through
 * the same authorized call path, policy and card as a model call of that tool.
 * The call says it comes from tool discovery, so the card is shown at most
 * once per chat. A result without a card (ready, unavailable, input needed)
 * or a failed call shows nothing.
 */
export function catalogConnectCardRequest(server: {
  callTool(
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  callToolResult?(
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
}): ConnectCardRequest {
  return async (integration, signal) => {
    const timeout = AbortSignal.timeout(CONNECT_CARD_TIMEOUT_MS);
    const options = { signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
    const args = {
      capabilityId: integration.capabilityId,
      rationale: discoveryCardRationale(integration),
    };
    const meta = { [TOOL_DISCOVERY_CARD_META_KEY]: true };
    const result = server.callToolResult
      ? await server.callToolResult(INTEGRATION_CARD_TOOL_NAME, args, meta, options)
      : await server.callTool(INTEGRATION_CARD_TOOL_NAME, args, meta, options);
    return connectCardReceiptFromResult(result);
  };
}

/**
 * The card a capability_authorization_request result says is in the chat:
 * only an explicit `cardShown: true` with the event that shows it counts.
 * Accepts the MCP content array or a full result.
 */
export function connectCardReceiptFromResult(result: unknown): ConnectCardReceipt | null {
  if (isRecord(result) && result.isError === true) return null;
  const content = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.content)
      ? result.content
      : [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(block.text);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed.cardShown !== true) continue;
    if (typeof parsed.eventId !== "string" || !parsed.eventId) continue;
    return {
      eventId: parsed.eventId,
      alreadyShown: parsed.alreadyShown === true,
      ...(typeof parsed.message === "string" && parsed.message ? { message: parsed.message } : {}),
    };
  }
  return null;
}
