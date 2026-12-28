import type { SessionTurnSurface } from "../product-analytics";

// --- Non-interactive enroll token (self-hosted enrollment UX §A2.1) ----------
//
// The SHORT-TTL, secret, workspace-scoped token the headless/fleet enroll path
// presents to /v1/enrollments/token/exchange. The token IS the grant — there is
// no human approve step — so it is stateless-signed (no DB row): the holder of an
// unexpired token can enroll ONE machine identity into ONE workspace.
//
// It REUSES the SAME HMAC envelope as signEnrollmentBearer (base64Url payload +
// hmacSha256Base64Url) with a DISTINCT `oget_` prefix and a `typ: "enroll"` claim.
// DOMAIN SEPARATION: even though it shares the signing secret with the `oge_`
// bearer, the prefix + typ claim make an enroll token unusable as an `oge_`
// bearer (verifyEnrollmentBearer's `oge_` prefix check rejects it) and vice-versa
// (verifyEnrollToken's `oget_` prefix + typ check rejects an `oge_` bearer). The
// secret value is NEVER logged.
/**
 * The Opengeni Browser Chrome extension (Chrome Web Store). It bridges Chrome to
 * an installed Connected Machine agent through native messaging, so the machine
 * must be connected before the extension can link up.
 */
export const OPENGENI_BROWSER_EXTENSION_URL =
  "https://chromewebstore.google.com/detail/opengeni-browser/phpmmcbeelfkcinjfbbggegjdcdmnnch";

/** The refusal code for a person's own Chrome that isn't connected now. */
export const ATTACHED_BROWSER_UNAVAILABLE_CODE = "attached_browser_unavailable";

/**
 * A tool refusal the person can fix themselves, such as a missing machine,
 * extension or permission. Every tool that hits one posts the same setup card
 * (a `tool.auth_needed` capability card) in the calling turn, so the person
 * sees how to fix it in the same reply instead of only reading what's wrong.
 * Add a refusal code here to give it a card; no tool needs its own handling.
 */
export type UserSetupBlocker = {
  /** The refusal code (OpenGeniApiError.code or a typed refusal's `code`). */
  code: string;
  /** The capability card that fixes it. */
  capabilityId: string;
  /** Which variant of that card to show, when the capability has several. */
  purpose?: "chrome";
  /** What blocked the tool, for the agent. */
  problem: string;
  /** What the card asks the person to do. */
  rationale: string;
  /** The exact next step, for the agent, when no card can be posted. */
  nextStep: string;
};

export const USER_SETUP_BLOCKERS: readonly UserSetupBlocker[] = [
  {
    code: ATTACHED_BROWSER_UNAVAILABLE_CODE,
    capabilityId: "api:connected-machine",
    purpose: "chrome",
    problem: "Their own Chrome isn't connected right now, so you can't use it.",
    rationale: "Connect your Chrome so the agent can use it.",
    nextStep: "connect their computer for agents, then add the browser extension to their Chrome",
  },
  {
    code: "personal_machine_permission_required",
    capabilityId: "api:connected-machine",
    problem:
      "This is a personal (Only me) machine, and its owner has not turned it on for agents in this workspace yet.",
    rationale: "Let your agents use your computer in this workspace.",
    nextStep: "allow their machine for agents in this workspace, from this chat",
  },
];

/** The blocker a refusal code names, or null when the person can't fix it. */
export function userSetupBlocker(code: string | null | undefined): UserSetupBlocker | null {
  if (!code) return null;
  return USER_SETUP_BLOCKERS.find((blocker) => blocker.code === code) ?? null;
}

/**
 * Where the person who should use a setup card reads the chat, judged from the
 * product surface the turn entered through. `here`: they read this chat where
 * its cards show (the web app, a host app embedding the chat, a Site, voice, or
 * the host's own API, whose user can't open the console anyway). `elsewhere`:
 * they read it somewhere the card does not show (Slack, a worker, scheduled or
 * automation chat, an MCP client). `unknown`: no surface was recorded. Used for
 * wording only, never to decide what anyone may do.
 *
 * A turn no person entered (scheduled, automation, another agent) in a chat a
 * person last wrote to from a host app (`personSurface` embedded, api_key or
 * site) is also `here`: that person reads the result in the host app, where
 * the card shows and the console link would not open. In a chat a person last
 * wrote to from the console (web, Slack, voice), or that no person wrote to,
 * such a turn stays `elsewhere`.
 */
export type SetupCardReader = "here" | "elsewhere" | "unknown";

export function setupCardReader(
  surface: SessionTurnSurface | null | undefined,
  personSurface?: SessionTurnSurface | null | undefined,
): SetupCardReader {
  const hostChat =
    personSurface === "embedded" || personSurface === "api_key" || personSurface === "site";
  switch (surface) {
    case "web":
    case "embedded":
    case "site":
    case "voice":
    case "api_key":
      return "here";
    case "slack":
      return "elsewhere";
    case "scheduled":
    case "automation":
    case "agent":
    case "mcp":
    case "system":
      return hostChat ? "here" : "elsewhere";
    default:
      return hostChat ? "here" : "unknown";
  }
}

/**
 * What the agent reads once the setup card is posted. The card is in this
 * chat's timeline. When the person reads the chat there, the agent only points
 * to the card. When they may read it elsewhere (Slack, a worker or scheduled
 * chat), it hands them the chat link, if the deployment has one. The text never
 * names a product, because a host app embedding the chat has its own name.
 * Finishing the card sends a message that continues the chat, so the agent has
 * nothing to wait for or retry.
 */
export function userSetupCardShownMessage(
  blocker: UserSetupBlocker,
  where: { reader: SetupCardReader; chatUrl?: string | null | undefined } = { reader: "unknown" },
): string {
  const plain =
    "do not describe its buttons or steps, do not use technical terms, and do not post another card. ";
  const open = where.chatUrl
    ? `give them this link to it: ${where.chatUrl}`
    : "tell them to open this chat to use it";
  const point =
    where.reader === "here"
      ? `They are reading this chat where the card shows: tell them in one short, plain sentence to use it; ${plain}`
      : where.reader === "elsewhere"
        ? `They are reading this chat somewhere else (for example Slack, or this is a worker or scheduled chat), so ${open}, in one short, plain sentence; ${plain}`
        : `If they are reading this chat where the card shows, tell them in one short, plain sentence to use it; ${plain}` +
          `If they are reading it somewhere else (for example Slack, or this is a worker or scheduled chat), ${open}. `;
  return (
    `${blocker.problem} A card that fixes this is now posted in this chat. ${point}` +
    "Do not wait for it and do not retry: finishing the card sends a message that continues this chat."
  );
}

/**
 * What the agent reads when the setup card could not be posted for it.
 * `cardTool` says whether the agent has capability_authorization_request:
 * the message names that tool only when it may exist (undefined: unknown).
 * `installUrl` is where this deployment's browser extension installs from.
 */
export function userSetupCardUnpostedMessage(
  blocker: UserSetupBlocker,
  cardTool?: boolean,
  installUrl?: string,
): string {
  const card =
    cardTool === false
      ? ""
      : `post the setup card with capability_authorization_request (capabilityId ${blocker.capabilityId})${cardTool ? "" : " if that tool is available"}, and `;
  const install = blocker.purpose === "chrome" && installUrl ? ` (${installUrl})` : "";
  return (
    `${blocker.problem} The person can fix this. Offer the fix in this reply: ${card}` +
    `tell them the exact next step: ${blocker.nextStep}${install}. ` +
    "Do not only report that it is unavailable."
  );
}

/**
 * What the agent reads when the card's capability is turned off on this
 * deployment, so the person cannot fix the blocker here.
 */
export function userSetupUnavailableMessage(blocker: UserSetupBlocker): string {
  return (
    `${blocker.problem} This deployment doesn't support the setup that fixes it, so the person can't fix it here. ` +
    "Tell them that in one short sentence and carry on without it; do not post a setup card."
  );
}

/** The web link to a chat, or null when no safe web base is configured. */
export function sessionChatUrl(
  base: string | null | undefined,
  workspaceId: string,
  sessionId: string,
): string | null {
  if (!base) return null;
  try {
    const url = new URL(
      `/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}`,
      base,
    );
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}
