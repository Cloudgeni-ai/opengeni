import {
  connectorProviderDomain,
  toolReviewAction,
  type ToolReviewContext,
} from "@opengeni/contracts";

const GMAIL_PROVIDER_DOMAIN = "gmailmcp.googleapis.com";

/** A pending approval's call id, as its saved review records it. */
export function approvalCallId(approval: unknown): string | undefined {
  if (!approval || typeof approval !== "object" || Array.isArray(approval)) return undefined;
  const item = approval as Record<string, unknown>;
  const raw =
    item.rawItem && typeof item.rawItem === "object" && !Array.isArray(item.rawItem)
      ? (item.rawItem as Record<string, unknown>)
      : {};
  const callId = raw.callId ?? item.callId ?? item.id;
  return typeof callId === "string" && callId ? callId : undefined;
}

/**
 * Name a pending approval with the title its saved review card shows
 * (`titles`, by call id; "Attach acme/api to this chat"), over a tool's own
 * label, so the inbox, phone push and chat say what the card asks. Only an
 * approval that already has display details changes; older clients parse it
 * strictly. Presentation only: the executable call is never changed.
 */
export function withApprovalReviewTitle(
  approval: unknown,
  titles: ReadonlyMap<string, string>,
): unknown {
  if (titles.size === 0) return approval;
  if (!approval || typeof approval !== "object" || Array.isArray(approval)) return approval;
  const item = approval as Record<string, unknown>;
  const display = item.display;
  if (!display || typeof display !== "object" || Array.isArray(display)) return approval;
  const callId = approvalCallId(item);
  const title = callId ? titles.get(callId) : undefined;
  if (!title) return approval;
  return { ...item, display: { ...display, title: title.slice(0, 512) } };
}

/**
 * Give a connector tool's pending approval the same plain title its review
 * card shows ("Update 3 messages", "Draft an email"), so surfaces that only
 * read the event (the inbox, phone and desktop notifications, embeds) don't
 * fall back to the raw tool name. A title the tool or an earlier step already
 * set is kept. Presentation only: the executable call is never changed.
 */
export function withApprovalDisplayTitle(approval: unknown): unknown {
  if (!approval || typeof approval !== "object" || Array.isArray(approval)) return approval;
  const item = approval as Record<string, unknown>;
  const display =
    item.display && typeof item.display === "object" && !Array.isArray(item.display)
      ? (item.display as Record<string, unknown>)
      : null;
  if (!display || typeof display.toolName !== "string" || !display.toolName) return approval;
  if (typeof display.title === "string" && display.title.trim()) return approval;
  const raw =
    item.rawItem && typeof item.rawItem === "object" && !Array.isArray(item.rawItem)
      ? (item.rawItem as Record<string, unknown>)
      : {};
  const context: ToolReviewContext = {
    // Gmail through either integration backend reads the same.
    kind:
      typeof display.providerDomain === "string" &&
      connectorProviderDomain(display.providerDomain) === GMAIL_PROVIDER_DOMAIN
        ? "gmail"
        : "generic",
  };
  let title: string;
  try {
    title = toolReviewAction(display.toolName, item.arguments ?? raw.arguments, context).title;
  } catch {
    return approval;
  }
  if (!title.trim()) return approval;
  return { ...item, display: { ...display, title: title.slice(0, 512) } };
}
