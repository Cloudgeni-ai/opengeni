import type {
  FirstPartyMcpToolName,
  CapabilityCatalogItem,
  ChatSession as Session,
  UpdateSessionToolPolicyRequest,
} from "@opengeni/sdk";
import { OpenGeniApiError, type ChatClient } from "@opengeni/sdk";
import type { OpenGeniBrowserClient as OpenGeniClient } from "@opengeni/sdk/browser";
import { ConnectCardMessage } from "./connect-card-message";
import { type OpenGeniText } from "./messages/runtime";

/** What selecting a capability for a chat needs: its kind and tools. An
 * installed API integration has no catalog row, only its runtime server. */
export type SessionCapabilityToolSource = Pick<
  CapabilityCatalogItem,
  "kind" | "tools" | "runtime" | "metadata"
>;

/** Catalog tool discovery may be lazy; selecting the installed server does not
 * require its individual tool inventory to have been fetched. */
export function sessionCapabilityTools(item: SessionCapabilityToolSource) {
  const serverId = item.kind === "mcp" ? item.runtime?.mcpServerId : undefined;
  return serverId && !item.tools.some((tool) => tool.kind === "mcp" && tool.id === serverId)
    ? [...item.tools, { kind: "mcp" as const, id: serverId }]
    : item.tools;
}

/** A connection never resets the human's existing tool selection. Default-mode
 * sessions discover newly enabled servers at admission; explicit/inherited
 * policies add only this reviewed capability, with the existing CAS fence. */
export async function attachSessionCapability(
  t: OpenGeniText,
  client: ChatClient<OpenGeniClient>,
  workspaceId: string,
  sessionId: string,
  item: SessionCapabilityToolSource,
  stillCurrent: () => boolean = () => true,
): Promise<void> {
  const tools = sessionCapabilityTools(item);
  if (item.kind === "skill" || tools.length === 0) return;
  if (!stillCurrent())
    throw new ConnectCardMessage(t("sessionCapabilityPolicy.connectionSetupWasInterrupted"));
  const session = await client.getSession(workspaceId, sessionId);
  if (!stillCurrent())
    throw new ConnectCardMessage(t("sessionCapabilityPolicy.connectionSetupWasInterrupted"));
  const request = capabilityToolPolicyUpdate(t, session, item);
  if (request) await client.updateSessionToolPolicy(workspaceId, sessionId, request);
}

/**
 * Whether this chat already uses the capability, read from the session the
 * same way adding it does: nothing left to add. Unknown (a default policy
 * whose full selection isn't listed) reads as not yet.
 */
export function sessionUsesCapability(session: Session, item: SessionCapabilityToolSource) {
  if (item.kind === "skill" || sessionCapabilityTools(item).length === 0) return true;
  const policy = session.effectiveToolPolicy;
  if (session.toolPolicy.mode === "workspace_default" && (!policy || policy.idsTruncated))
    return false;
  return sessionCapabilityChanges(session, item) === null;
}

function capabilityToolPolicyUpdate(
  t: OpenGeniText,
  session: Session,
  item: SessionCapabilityToolSource,
): UpdateSessionToolPolicyRequest | null {
  const tools = sessionCapabilityTools(item);
  if (item.kind === "skill" || tools.length === 0) return null;
  if (session.toolPolicy.mode === "workspace_default") {
    const policy = session.effectiveToolPolicy;
    if (!policy || policy.idsTruncated)
      throw new ConnectCardMessage(t("sessionCapabilityPolicy.connectedButTheFullSession"));
  }
  return sessionCapabilityChanges(session, item);
}

function sessionCapabilityChanges(
  session: Session,
  item: SessionCapabilityToolSource,
): UpdateSessionToolPolicyRequest | null {
  const tools = sessionCapabilityTools(item);
  // Session.tools includes mandatory runtime servers, which must never be
  // echoed into the human's explicit selection.
  let existing = session.tools.filter(
    (tool) => !session.effectiveToolPolicy?.mandatoryIds?.includes(tool.id),
  );
  if (session.toolPolicy.mode === "workspace_default") {
    const policy = session.effectiveToolPolicy!;
    // A workspace may choose a restricted default instead of all enabled servers.
    // Preserve that exact selection if this connection needs an explicit addition.
    // selectedIds contains only explicit additions, and is normally empty for
    // automatic selection. Compare against the resolved defaults instead.
    existing = policy.effectiveIds
      .filter((id) => !policy.mandatoryIds.includes(id))
      .map(
        (id) =>
          session.tools.find((tool) => tool.kind === "mcp" && tool.id === id) ?? {
            kind: "mcp" as const,
            id,
            optional: true,
          },
      );
  }
  const additions = tools.filter(
    (tool) =>
      !session.effectiveToolPolicy?.mandatoryIds.includes(tool.id) &&
      !existing.some((current) => current.kind === tool.kind && current.id === tool.id),
  );
  const recommended = Array.isArray(item.metadata?.firstPartyMcpTools)
    ? (item.metadata.firstPartyMcpTools.filter(
        (name): name is string => typeof name === "string",
      ) as FirstPartyMcpToolName[])
    : [];
  const firstParty = [...new Set([...session.firstPartyMcpTools, ...recommended])];
  if (additions.length === 0 && firstParty.length === session.firstPartyMcpTools.length)
    return null;
  return {
    mode: "explicit",
    tools: [...existing, ...additions],
    firstPartyMcpTools: firstParty,
    expectedVersion: session.toolPolicyVersion,
  };
}

/** Read-only review. Hosts must show ancestor changes and obtain a separate
 * explicit click before applying. This plan is never authorization. */
export type SessionCapabilityAccessPlan = {
  workspaceId: string;
  sessionId: string;
  capabilityId: string;
  sessions: Array<{
    id: string;
    title: string | null;
    parentSessionId: string | null;
    toolPolicyVersion: number;
    request: UpdateSessionToolPolicyRequest | null;
  }>;
};

export async function prepareSessionCapabilityAccess(
  t: OpenGeniText,
  client: ChatClient<OpenGeniClient>,
  workspaceId: string,
  sessionId: string,
  item: CapabilityCatalogItem,
  stillCurrent: () => boolean = () => true,
): Promise<SessionCapabilityAccessPlan> {
  const sessions: SessionCapabilityAccessPlan["sessions"] = [];
  if (item.kind === "skill" || sessionCapabilityTools(item).length === 0)
    return { workspaceId, sessionId, capabilityId: item.id, sessions };
  const visited = new Set<string>();
  let id: string | null = sessionId;
  while (id) {
    if (!stillCurrent())
      throw new ConnectCardMessage(t("sessionCapabilityPolicy.connectionSetupWasInterrupted"));
    if (visited.has(id))
      throw new ConnectCardMessage(t("sessionCapabilityPolicy.theParentChatChainCould"));
    visited.add(id);
    const session = await client.getSession(workspaceId, id);
    if (!stillCurrent())
      throw new ConnectCardMessage(t("sessionCapabilityPolicy.connectionSetupWasInterrupted"));
    const request = capabilityToolPolicyUpdate(t, session, item);
    sessions.push({
      id,
      title: session.title ?? null,
      parentSessionId: session.parentSessionId ?? null,
      toolPolicyVersion: session.toolPolicyVersion,
      request,
    });
    // An unchanged immediate parent already supplies this capability's ceiling.
    // Do not read or broaden ancestors irrelevant to this addition.
    if (!request) break;
    id = session.parentSessionId ?? null;
  }
  return { workspaceId, sessionId, capabilityId: item.id, sessions: sessions.reverse() };
}

/** Preflight the entire review, then apply ordinary CAS-fenced API writes root
 * first. A partial failure may leave approved ancestor changes committed; never
 * claim success or roll back another person's edits. Prepare a new review. */
export async function applySessionCapabilityAccess(
  t: OpenGeniText,
  client: ChatClient<OpenGeniClient>,
  plan: SessionCapabilityAccessPlan,
  stillCurrent: () => boolean = () => true,
): Promise<void> {
  for (const reviewed of plan.sessions) {
    if (!stillCurrent())
      throw new ConnectCardMessage(t("sessionCapabilityPolicy.connectionSetupWasInterrupted"));
    const current = await client.getSession(plan.workspaceId, reviewed.id);
    if (!stillCurrent())
      throw new ConnectCardMessage(t("sessionCapabilityPolicy.connectionSetupWasInterrupted"));
    if (
      current.toolPolicyVersion !== reviewed.toolPolicyVersion ||
      (current.parentSessionId ?? null) !== reviewed.parentSessionId
    )
      throw new ConnectCardMessage(t("sessionCapabilityPolicy.chatAccessChangedClickAdd"));
  }
  for (const reviewed of plan.sessions) {
    if (!stillCurrent())
      throw new ConnectCardMessage(t("sessionCapabilityPolicy.connectionSetupWasInterrupted"));
    if (reviewed.request) {
      const updated = await client.updateSessionToolPolicy(
        plan.workspaceId,
        reviewed.id,
        reviewed.request,
      );
      if (
        reviewed.request.mode === "explicit" &&
        reviewed.request.firstPartyMcpTools.some(
          (tool) => !updated.firstPartyMcpTools.includes(tool),
        )
      )
        throw new ConnectCardMessage(t("sessionCapabilityPolicy.thisChatSCapabilitiesDo"));
    }
  }
}

/** Native OAuth callbacks have already saved the provider connection. Finish
 * the separate, version-fenced session tool selection before reporting success,
 * then let the agent continue the request that asked for this connection. */
export async function completeSessionCapabilityOAuth(
  t: OpenGeniText,
  client: ChatClient<OpenGeniClient>,
  workspaceId: string,
  sessionId: string,
  capabilityId: string | null,
): Promise<void> {
  if (!capabilityId)
    throw new ConnectCardMessage(t("sessionCapabilityPolicy.theAuthorizedIntegrationCouldNot"));
  const connected = (await client.listCapabilities(workspaceId)).items.find(
    (item) => item.id === capabilityId,
  );
  if (!connected?.enabled)
    throw new ConnectCardMessage(t("sessionCapabilityPolicy.theConnectionWasAuthorizedBut"));
  await attachSessionCapability(t, client, workspaceId, sessionId, connected);
  continueAfterCapabilitySetup(client, workspaceId, sessionId, capabilityId);
}

/**
 * After setup from an agent's capability card is verified, let the agent
 * continue the request that needed it, so the person does not have to say
 * they are done. The server sends at most one continuation per card, and none
 * when a message of theirs already carries on; a failure here never fails the setup the
 * person just finished, so it is swallowed. Call only on verified success.
 */
export function continueAfterCapabilitySetup(
  client: ChatClient<OpenGeniClient>,
  workspaceId: string,
  sessionId: string,
  /** The capability the card asked for, or the account a reconnect card names. */
  subject: string | { connectionId: string },
): void {
  const request = typeof subject === "string" ? { capabilityId: subject } : subject;
  void Promise.resolve()
    .then(() => client.continueAfterCapabilitySetup(workspaceId, sessionId, request))
    .catch(() => undefined);
}

/**
 * A card that finds its setup already done when it loads, while its chat
 * still waits on a connection card, settles that wait: setup was finished
 * somewhere the card didn't see (another window or device, or after the card
 * was closed), so nothing reported it. The server checks the capability is
 * usable here, that this chat still waits on this card and that the viewer is
 * the person it asked; then it clears the wait and lets the agent continue,
 * as finishing setup on the card would have. Never fails the card. Sent once
 * per card and wait (`cardWait`: the card's identity and when the chat began
 * waiting): every view and remount of the card shares it, while a later card
 * or a later wait in the same chat is settled again. A request that failed in transit or on the server, found the
 * capability not yet ready, or found the chat waiting on another card is
 * asked again after a pause that doubles each time: by the next view, or by
 * the card still on screen (`signal` ends that when the card goes away).
 */
export function settleFinishedCapabilityCard(
  client: ChatClient<OpenGeniClient>,
  workspaceId: string,
  sessionId: string,
  /** The capability the card asked for, or the account a reconnect card names. */
  subject: { capabilityId: string } | { connectionId: string },
  cardWait: string,
  signal?: AbortSignal,
): void {
  if (signal?.aborted) return;
  const named =
    "connectionId" in subject ? `connection:${subject.connectionId}` : subject.capabilityId;
  const key = `${workspaceId}\u0000${sessionId}\u0000${named}\u0000${cardWait}`;
  const entry: SettleEntry = settledCards.get(key) ?? {
    askAgainAt: 0,
    tries: 0,
    viewers: new Set(),
    askAgain: (viewer) =>
      settleFinishedCapabilityCard(client, workspaceId, sessionId, subject, cardWait, viewer),
  };
  settledCards.set(key, entry);
  watch(entry, signal);
  // A key holds until it may be asked again: forever once settled or
  // refused, for a pause after an answer that may change. A card still on
  // screen when the pause ends asks then.
  if (Date.now() < entry.askAgainAt) {
    scheduleAskAgain(entry);
    return;
  }
  entry.askAgainAt = Number.POSITIVE_INFINITY;
  entry.tries += 1;
  const askAgainSoon = () => {
    entry.askAgainAt =
      Date.now() + Math.min(SETTLE_ASK_AGAIN_MS * 2 ** (entry.tries - 1), SETTLE_ASK_AGAIN_MAX_MS);
    scheduleAskAgain(entry);
  };
  void Promise.resolve()
    .then(() =>
      client.continueAfterCapabilitySetup(workspaceId, sessionId, {
        ...subject,
        alreadyDone: true,
      }),
    )
    .then(
      (response) => {
        // Not ready yet, or the chat waits on another card for now: either
        // may change within the same wait, so it is asked again. Any other
        // answer (settled, not waiting any more, someone else's) is final.
        if (
          response?.outcome === "not_needed" &&
          (response.reason === "not_ready" || response.reason === "no_card")
        )
          askAgainSoon();
        else entry.viewers.clear();
      },
      // One that failed in transit (status 0) or on the server is asked
      // again; one the server refused (an older server) is not.
      (error: unknown) => {
        if (
          !(error instanceof OpenGeniApiError) ||
          error.retryable ||
          error.status === 0 ||
          error.status >= 500
        )
          askAgainSoon();
        else entry.viewers.clear();
      },
    );
}

/** Remembers a view of the card until it goes away. */
function watch(entry: SettleEntry, signal: AbortSignal | undefined): void {
  if (!signal || signal.aborted || entry.viewers.has(signal)) return;
  entry.viewers.add(signal);
  signal.addEventListener(
    "abort",
    () => {
      entry.viewers.delete(signal);
      if (entry.viewers.size === 0 && entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
    },
    { once: true },
  );
}

/** Once the pause ends, asks again for a view still on screen; one timer per card. */
function scheduleAskAgain(entry: SettleEntry): void {
  if (entry.timer || entry.viewers.size === 0 || entry.askAgainAt === Number.POSITIVE_INFINITY)
    return;
  entry.timer = setTimeout(
    () => {
      entry.timer = undefined;
      const viewer = [...entry.viewers].find((watching) => !watching.aborted);
      if (viewer) entry.askAgain(viewer);
    },
    Math.max(0, entry.askAgainAt - Date.now()),
  );
}

type SettleEntry = {
  askAgainAt: number;
  tries: number;
  /** The views of the card still on screen. */
  viewers: Set<AbortSignal>;
  askAgain: (viewer: AbortSignal) => void;
  timer?: ReturnType<typeof setTimeout> | undefined;
};
/** The first pause after an answer that may change; each later one doubles. */
const SETTLE_ASK_AGAIN_MS = 30_000;
const SETTLE_ASK_AGAIN_MAX_MS = 10 * 60_000;
const settledCards = new Map<string, SettleEntry>();
