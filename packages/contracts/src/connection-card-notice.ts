import { NOTIFICATION_SUBTITLE_MAX_CHARS } from "./notifications/limits";
import type { SessionNotificationPostedPayload } from "./notifications/notifications";
import type { ToolAuthNeededPayload } from "./sessions/event-payloads";
import { platformNotificationOrigin } from "./notification-origin";

/**
 * A connection card (connect, reconnect or more access) the agent is waiting
 * on needs the person, as an approval does. It is announced with the
 * session's ordinary notification, so it reaches the inbox and the phone and
 * marks the chat as needing them, and it is withdrawn once the card is done.
 * One notice per account or capability: a repeat card updates it in place.
 */
export const CONNECTION_CARD_NOTICE_PREFIX = "connection-card:";

/** Service names for connection identities whose domain says nothing to a person. */
const KNOWN_PROVIDER_NAMES: Record<string, string> = {
  "gmailmcp.googleapis.com": "Gmail",
  "drivemcp.googleapis.com": "Google Drive",
  "calendarmcp.googleapis.com": "Google Calendar",
};

const ACTIONABLE_REASONS = new Set<string>([
  "missing_connection",
  "expired",
  "insufficient_scope",
  "refresh_failed",
]);

/** 64-bit FNV-1a, hex: a short stable key for any card subject. */
function fnv1a64(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(value)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

type NoticeCard = Pick<ToolAuthNeededPayload, "providerDomain"> & {
  /** The tool call that needed it; absent for a card found preparing the turn. */
  toolName?: string | null | undefined;
  connectionId?: string | null | undefined;
  /** Whose account the card names, when it names one. */
  accountLabel?: string | null | undefined;
  capability?: { id: string; name?: string | undefined } | null | undefined;
  setupRequest?: { name?: string | undefined; endpointUrl?: string | undefined } | null | undefined;
  reason?: string | null | undefined;
  /** For more access (insufficient_scope): what the card asks the account for. */
  scopes?: readonly string[] | null | undefined;
  /** "host": the account is the embedding product's; only its link can fix it. */
  authoritySource?: "host" | undefined;
  authorizationUrl?: string | undefined;
};

/**
 * The notice key for one card's account or capability. A card asking an
 * account for more access is keyed by the access too: allowing other access
 * for the same account doesn't settle it.
 */
export function connectionCardNoticeKey(card: NoticeCard): string {
  // The card's own subject, as its continuation names it: an agent's
  // capability request, else the account, else the server it asked to add.
  const scopes =
    card.reason === "insufficient_scope" && card.scopes?.length
      ? `:scopes:${[...new Set(card.scopes)].sort().join(" ")}`
      : "";
  const subject = card.capability
    ? `capability:${card.capability.id}`
    : card.connectionId
      ? `connection:${card.connectionId}${scopes}`
      : card.setupRequest?.endpointUrl
        ? `server:${card.setupRequest.endpointUrl.trim().toLowerCase().replace(/\/+$/u, "")}`
        : `provider:${card.providerDomain.trim().toLowerCase()}`;
  return `${CONNECTION_CARD_NOTICE_PREFIX}${fnv1a64(subject)}`;
}

export function isConnectionCardNoticeKey(key: string): boolean {
  return key.startsWith(CONNECTION_CARD_NOTICE_PREFIX);
}

function serviceName(card: NoticeCard): string {
  const named = card.capability?.name ?? card.setupRequest?.name;
  if (named?.trim()) return named.trim();
  const domain = card.providerDomain.trim().toLowerCase();
  const known = KNOWN_PROVIDER_NAMES[domain];
  if (known) return known;
  const label = domain.replace(/^(?:www|api|mcp)\./u, "").split(".")[0] ?? "";
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : "A connection";
}

function clipAccount(account: string): string {
  if (account.length <= NOTIFICATION_SUBTITLE_MAX_CHARS) return account;
  // Never ends in half an emoji.
  return `${account
    .slice(0, NOTIFICATION_SUBTITLE_MAX_CHARS - 1)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd()}…`;
}

/**
 * The notice announcing a card the agent waits on, or null for one it doesn't:
 * a card that only explains something unavailable, one found while preparing
 * the turn (no tool call needed it; it would announce itself every turn),
 * Opengeni's own permissions, which are settings rather than a connection, and
 * an embedding product's account without its sign-in link, which leaves the
 * person nothing to press (the chat doesn't pin it either).
 */
export function connectionCardNotice(
  card: NoticeCard & { reason: string | null | undefined },
): SessionNotificationPostedPayload | null {
  if (!card.capability && !card.setupRequest) {
    if (!ACTIONABLE_REASONS.has(card.reason ?? "")) return null;
    if (!card.toolName?.trim()) return null;
    if (card.providerDomain.trim().toLowerCase() === "opengeni") return null;
  }
  if (card.authoritySource === "host" && !card.authorizationUrl) return null;
  const name = serviceName(card);
  const account = card.accountLabel?.trim();
  const action =
    card.reason === "insufficient_scope"
      ? "grant_access"
      : card.reason === "expired" || card.reason === "refresh_failed"
        ? "reconnect"
        : "connect";
  const title =
    action === "grant_access"
      ? `${name} needs your permission`
      : action === "reconnect"
        ? `Reconnect ${name}`
        : `Connect ${name}`;
  return {
    key: connectionCardNoticeKey(card),
    title: title.slice(0, 80),
    // Several accounts of one service would otherwise look the same.
    ...(account ? { subtitle: clipAccount(account) } : {}),
    body: "The agent is waiting for you in this chat.",
    urgency: "normal",
    replaced: false,
    origin: platformNotificationOrigin("connection_card", {
      action,
      service: name,
      providerDomain: card.providerDomain.trim().toLowerCase(),
      reason: card.reason ?? null,
      connectionId: card.connectionId ?? undefined,
      capabilityId: card.capability?.id,
      toolName: card.toolName?.trim() || undefined,
    }),
  };
}
