import {
  canonicalSessionAuthorizationOperation,
  SessionAuthorizationActor,
  SessionAuthorizationDecision,
  SessionAuthorizationListScope,
  type AccessGrant,
  type SessionAgentAccess,
  type SessionAgentAccessViewer,
  type SessionAuthorizationOperation,
  type SessionAuthorizationSurface,
  type SessionAuthorizationTarget,
  type SessionScopeSubjectId,
} from "@opengeni/contracts";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  currentSessionRlsActorIdentityKey,
  currentSiteViewerRlsContext,
  getSessionAuthorizationFacts,
  getSessionAuthorizationFactsBatch,
  getWorkspaceGrant,
  isSubjectOwnPersonalWorkspace,
  isTransactionHandle,
  readTurnSenderAccess,
  subjectHasLiveWorkspaceAuthorityInScope,
  withSessionRlsActorContext,
  withWorkspaceSubjectRls,
  type Database,
  type SessionAuthorizationFacts,
  type SessionRlsActorContext,
} from "@opengeni/db";
import { hasPermission } from "./access";
import type { AppDependencies } from "./dependencies";
import { currentSiteSessionOrigin } from "./site-session-origin";

import { isConsoleSiteSessionRequest, siteMayAccessSession } from "./site-session-access";

export type SessionAuthorizationDependencies = Pick<AppDependencies, "db" | "sessionAuthorization">;

/**
 * Identical caller-session and attempt reads shared by the authorization
 * checks of one first-party MCP request. Phases bound reuse to checks that run
 * back to back: the route's own checks, then only checks a tool handler starts
 * synchronously on entry. Anything later (a re-check after a wait or a write)
 * reads fresh. Results are keyed by database handle and session RLS actor, so
 * a read is only reused under the exact visibility it was made with.
 */
type SessionAuthorizationReads = {
  phase: "route" | "handoff" | "dispatch" | "closed";
  readonly results: WeakMap<Database, Map<string, unknown>>;
};

const sessionAuthorizationReads = new AsyncLocalStorage<SessionAuthorizationReads>();

/** Scope read reuse to one request; it never outlives `fn`. */
export async function withSessionAuthorizationReadReuse<T>(
  fn: (reuse: { handOffToToolDispatch(): void }) => Promise<T>,
): Promise<T> {
  const reads: SessionAuthorizationReads = { phase: "route", results: new WeakMap() };
  const handOffToToolDispatch = () => {
    if (reads.phase === "route") reads.phase = "handoff";
  };
  try {
    return await sessionAuthorizationReads.run(reads, () => fn({ handOffToToolDispatch }));
  } finally {
    reads.phase = "closed";
  }
}

/**
 * Invoke a tool handler so that authorization checks it starts before its
 * first await reuse the route's reads. Later checks, and every other dispatch
 * in the same request, read fresh.
 */
export function dispatchWithSessionAuthorizationReadReuse<T>(handler: () => T): T {
  const reads = sessionAuthorizationReads.getStore();
  if (reads?.phase !== "handoff") return handler();
  reads.phase = "dispatch";
  try {
    return handler();
  } finally {
    reads.phase = "closed";
  }
}

/** Call before the first await, so the phase is the one the check started in. */
function claimSessionAuthorizationReads(): SessionAuthorizationReads | null {
  const reads = sessionAuthorizationReads.getStore();
  return reads?.phase === "route" || reads?.phase === "dispatch" ? reads : null;
}

async function reusableAuthorizationRead<T>(
  reads: SessionAuthorizationReads | null,
  db: Database,
  key: readonly string[],
  read: () => Promise<T>,
): Promise<T> {
  if (!reads) return await read();
  const scopedKey = JSON.stringify([...key, currentSessionRlsActorIdentityKey()]);
  let results = reads.results.get(db);
  if (results?.has(scopedKey)) return results.get(scopedKey) as T;
  const value = await read();
  if (!results) {
    results = new Map();
    reads.results.set(db, results);
  }
  results.set(scopedKey, value);
  return value;
}

/** Maximum time an omitted host hint leaves a live session stream unchecked. */
export const SESSION_AUTHORIZATION_DEFAULT_REAUTHORIZE_MS = 15_000;

export class SessionAuthorizationDeniedError extends Error {
  readonly code = "SESSION_NOT_FOUND_OR_DENIED";

  constructor(
    readonly reason: "not_found" | "forbidden" | "revoked" | "caller_stale",
    options?: ErrorOptions,
  ) {
    super("Session not found or access denied", options);
    this.name = "SessionAuthorizationDeniedError";
  }
}

export class SessionAuthorizationUnavailableError extends Error {
  readonly code = "SESSION_AUTHORIZATION_UNAVAILABLE";

  constructor(options?: ErrorOptions) {
    super("Session authorization is unavailable", options);
    this.name = "SessionAuthorizationUnavailableError";
  }
}

export type ResolvedSessionAuthorization = {
  actor: SessionAuthorizationActor;
  target: SessionAuthorizationTarget;
  relatedSessionAccess: "target" | "root";
  reauthorizeAfterMs: number | null;
  /**
   * Only `requireSessionChatAuthorization` sets this, for a session with
   * `agent.readChats`: nothing but conversation text may be returned.
   */
  conversationOnly?: true;
};

/** The frozen agent-access facts of one session, as the pairwise rule sees them. */
export type SessionAgentAccessFacts = {
  agentAccess: SessionAgentAccess;
  scopeSubjectId: SessionScopeSubjectId | null;
};

type ResolvedSessionAuthorizationActor = {
  actor: SessionAuthorizationActor;
  callerParentSessionId: string | null;
  /** The caller session's own access facts; null for non-agent principals. */
  callerAccess:
    | (SessionAgentAccessFacts & {
        /** The stored `agent.readChats` opt-in. */
        readChats: boolean;
      })
    | null;
};

function sameScopeSubject(
  left: SessionScopeSubjectId | null,
  right: SessionScopeSubjectId | null,
): boolean {
  return left !== null && right !== null && left === right;
}

/**
 * The agent-to-agent reach rule (migration 0427) for one caller/target pair
 * that live in DIFFERENT root trees. A caller always keeps its own tree, so
 * this is never consulted for same-root access. Only the caller's task scope
 * restricts outgoing reach. The target's visibility and ownership remain
 * independently enforced; its agent scope does not block incoming access.
 */
export function agentAccessPermitsCrossTreeAccess(
  caller: SessionAgentAccessFacts,
  target: SessionAgentAccessFacts,
): boolean {
  if (caller.agentAccess === "session") return false;
  if (caller.agentAccess === "user") {
    return sameScopeSubject(caller.scopeSubjectId, target.scopeSubjectId);
  }
  return true;
}

/**
 * The in-database list scope for one calling attempt. A `session` caller is
 * pinned to its own root tree when the host does not narrow it. Every caller
 * carries the viewer so `sessionAuthorizationScopeFilter` intersects the host
 * scope with the same pairwise rule in SQL, including for session callers.
 */
export function agentAccessListScopeForViewer(
  viewer: SessionAgentAccessViewer,
  hostScope: SessionAuthorizationListScope | null = null,
): SessionAuthorizationListScope {
  if (viewer.agentAccess === "session" && (!hostScope || hostScope.kind === "all")) {
    return {
      kind: "scoped",
      rootSessionIds: [viewer.callerRootSessionId],
      sessionIds: [],
      agentAccessViewer: viewer,
    };
  }
  if (!hostScope || hostScope.kind === "all") {
    return { kind: "all", agentAccessViewer: viewer };
  }
  return {
    kind: "scoped",
    rootSessionIds: [...new Set(hostScope.rootSessionIds)],
    sessionIds: [...new Set(hostScope.sessionIds)],
    agentAccessViewer: viewer,
  };
}

/**
 * Whether a grant acts with live agent-attempt authority: an explicit
 * `agent_attempt` principal kind, or (for legacy tokens without one) any
 * worker-signed exact attempt claim. Shared by the session seam and by the
 * narrowing fences that let a human widen a session an agent may only narrow.
 */
export function grantHasAgentAttemptAuthority(grant: AccessGrant): boolean {
  const hasAgentAttemptClaim =
    grant.metadata?.["turnId"] !== undefined ||
    grant.metadata?.["attemptId"] !== undefined ||
    grant.metadata?.["executionGeneration"] !== undefined;
  return grant.principalKind ? grant.principalKind === "agent_attempt" : hasAgentAttemptClaim;
}

/**
 * Live agent attempts may address any workspace session that later private,
 * Slack-owner, and optional host checks still allow. Parent/child lineage is
 * not an access deny. Cross-session projections stay exact-target so a peer
 * read does not receive another session's derived metadata.
 */
function relatedSessionAccessForAgentAttempt(
  actor: Extract<SessionAuthorizationActor, { kind: "agent_attempt" }>,
  targetSessionId: string,
): "target" | "root" {
  return targetSessionId === actor.callerSessionId ? "root" : "target";
}

export function sessionRlsActorForAuthorization(
  authorization: ResolvedSessionAuthorization,
): SessionRlsActorContext {
  return authorization.actor.kind === "agent_attempt"
    ? {
        subjectId: authorization.actor.subjectId,
        initiatingHumanSubjectId: authorization.actor.initiatingHumanSubjectId,
        agentRootSessionId: authorization.actor.callerRootSessionId,
      }
    : { subjectId: authorization.actor.subjectId };
}

export async function withResolvedSessionAuthorization<T>(
  authorization: ResolvedSessionAuthorization,
  fn: () => Promise<T>,
): Promise<T> {
  return await withSessionRlsActorContext(sessionRlsActorForAuthorization(authorization), fn);
}

/**
 * Prove that a first-party request belongs to the exact currently active
 * attempt of the named caller session. Unlike the optional embedding-host ACL
 * port, this database fence is mandatory for high-trust operations.
 */
export async function requireLiveAgentAttemptAuthorization(
  db: Database,
  grant: AccessGrant,
  callerSessionId: string,
): Promise<Extract<SessionAuthorizationActor, { kind: "agent_attempt" }>> {
  const reads = claimSessionAuthorizationReads();
  const claims = agentAttemptClaims(grant);
  const facts = claims
    ? await readSessionAuthorizationFacts(db, grant, claims.callerSessionId, claims, reads)
    : null;
  const { actor } = resolveSessionAuthorizationActor(grant, claims, facts);
  if (actor.kind !== "agent_attempt" || actor.callerSessionId !== callerSessionId) {
    throw new SessionAuthorizationDeniedError("caller_stale");
  }
  return actor;
}

/**
 * Resolve and enforce the host ACL for one session. The target and agent actor
 * are reconstructed from workspace-scoped durable state. A request can supply
 * an immediate target id and signed attempt claims, but can never nominate a
 * lineage root or frozen initiator.
 *
 * Slack-owned private sessions are enforced here even when no embedding-host
 * authorization port is bound. That durable ownership fence covers every
 * session surface which uses this shared seam, rather than relying on list/UI
 * filtering or caller-controlled session metadata.
 */
export async function requireSessionAuthorization(
  deps: SessionAuthorizationDependencies,
  grant: AccessGrant,
  input: {
    sessionId: string;
    operation: SessionAuthorizationOperation;
    surface: SessionAuthorizationSurface;
  },
): Promise<ResolvedSessionAuthorization | null> {
  const reads = claimSessionAuthorizationReads();
  const claims = agentAttemptClaims(grant);
  // One scoped read returns the target's authority, its Slack ownership and,
  // for an agent attempt, the caller session and its live turn. Every check
  // below decides from these facts; none of them reads again.
  const facts = await readSessionAuthorizationFacts(deps.db, grant, input.sessionId, claims, reads);
  return await authorizeSessionFromFacts(deps, grant, input, claims, facts);
}

/**
 * One fresh fact read for a response window, followed by the same per-target
 * checks and host callbacks as single-session authorization. No facts supplied
 * by callers and no reuse across windows or subsequent visibility checks.
 */
export async function requireSessionAuthorizations(
  deps: SessionAuthorizationDependencies,
  grant: AccessGrant,
  input: {
    sessionIds: readonly string[];
    operation: SessionAuthorizationOperation;
    surface: SessionAuthorizationSurface;
  },
): Promise<PromiseSettledResult<ResolvedSessionAuthorization | null>[]> {
  const claims = agentAttemptClaims(grant);
  const facts = await getSessionAuthorizationFactsBatch(deps.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionIds: input.sessionIds,
    caller: claims ? { sessionId: claims.callerSessionId, attemptId: claims.attemptId } : undefined,
  });
  const authorize = (sessionId: string) =>
    authorizeSessionFromFacts(deps, grant, { ...input, sessionId }, claims, facts.get(sessionId)!);
  if (!isTransactionHandle(deps.db))
    return await Promise.allSettled(input.sessionIds.map(authorize));
  // Site and host callbacks can establish nested scopes. An already pinned
  // transaction must not overlap their savepoints or scope restoration.
  const decisions: PromiseSettledResult<ResolvedSessionAuthorization | null>[] = [];
  for (const sessionId of input.sessionIds) {
    try {
      decisions.push({ status: "fulfilled", value: await authorize(sessionId) });
    } catch (reason) {
      decisions.push({ status: "rejected", reason });
    }
  }
  return decisions;
}

/**
 * Whose chats a session with the `agent.readChats` opt-in reads: the person its
 * turn acts for, or null for no reach beyond its own tree.
 */
type ChatReader = { personSubjectId: string | null };

/**
 * Authorize reading one chat's conversation text. Ordinary authorization,
 * except that a session with the `agent.readChats` opt-in reaches exactly the
 * chats the person its turn acts for can open, as conversation text only
 * (`conversationOnly`), whatever its `agentAccess`.
 *
 * Only `sessions_list` and `session_events` use the opt-in. Every other tool
 * and route asks `requireSessionAuthorization`, which never considers it.
 */
export async function requireSessionChatAuthorization(
  deps: SessionAuthorizationDependencies,
  grant: AccessGrant,
  input: { sessionId: string; surface: SessionAuthorizationSurface },
): Promise<ResolvedSessionAuthorization | null> {
  const reads = claimSessionAuthorizationReads();
  const claims = agentAttemptClaims(grant);
  const facts = await readSessionAuthorizationFacts(deps.db, grant, input.sessionId, claims, reads);
  return await authorizeSessionFromFacts(
    deps,
    grant,
    { ...input, operation: "session.events.read" },
    claims,
    facts,
    await resolveChatReader(deps.db, grant, claims, facts),
  );
}

/**
 * The reader behind this attempt, or null without the opt-in. Decided on every
 * call from durable state. Reach needs `sessions:read` twice: in what the
 * person's own message in this chat could do (an embed's token narrows it),
 * and in what they may do here now.
 */
async function resolveChatReader(
  db: Database,
  grant: AccessGrant,
  claims: AgentAttemptClaims | null,
  facts: SessionAuthorizationFacts | null,
): Promise<ChatReader | null> {
  if (!claims || !facts?.caller?.session?.readChats) return null;
  const { actor } = resolveSessionAuthorizationActor(grant, claims, facts);
  const subjectId = actor.kind === "agent_attempt" ? actor.initiatingHumanSubjectId : null;
  if (!subjectId) return { personSubjectId: null };
  const { accountId, workspaceId } = grant;
  // Never their membership alone: without a message of theirs in this chat,
  // nothing says how far the app let them in here.
  const sent = await readTurnSenderAccess(db, {
    accountId,
    workspaceId,
    sessionId: claims.callerSessionId,
    turnId: claims.turnId,
    subjectId,
  });
  const reads =
    sent !== null &&
    hasPermission(sent.permissions, "sessions:read", "explicit") &&
    (await personMayReadSessionsNow(db, { accountId, workspaceId, subjectId }));
  return { personSubjectId: reads ? subjectId : null };
}

/**
 * Whether a person may list and read sessions in this workspace right now, by
 * the rule their own session list applies: an active membership holding
 * `sessions:read`, or their own Personal workspace. Someone a host vouches for
 * only in its signed tokens has no record here to check; their own requests
 * are accepted on the token alone, so what they sent decides, and the host's
 * `SessionAuthorizationPort` is what ends it.
 */
async function personMayReadSessionsNow(
  db: Database,
  person: { accountId: string; workspaceId: string; subjectId: string },
): Promise<boolean> {
  const { workspaceId, subjectId } = person;
  return await withWorkspaceSubjectRls(db, workspaceId, subjectId, async (tx) => {
    const membership = await getWorkspaceGrant(tx, subjectId, workspaceId);
    if (membership)
      return (
        membership.accountId === person.accountId &&
        hasPermission(membership.permissions, "sessions:read", membership.permissionMode) &&
        (await subjectHasLiveWorkspaceAuthorityInScope(tx, person))
      );
    if (!subjectId.startsWith("user:") && !subjectId.startsWith("external_user:")) return true;
    return await isSubjectOwnPersonalWorkspace(tx, person);
  });
}

async function authorizeSessionFromFacts(
  deps: SessionAuthorizationDependencies,
  grant: AccessGrant,
  input: {
    sessionId: string;
    operation: SessionAuthorizationOperation;
    surface: SessionAuthorizationSurface;
  },
  claims: AgentAttemptClaims | null,
  facts: SessionAuthorizationFacts,
  /** Set only by `requireSessionChatAuthorization`, for a session with `agent.readChats`. */
  chatReader: ChatReader | null = null,
): Promise<ResolvedSessionAuthorization | null> {
  const port = deps.sessionAuthorization;
  const isAgentAttempt = grantHasAgentAttemptAuthority(grant);
  const authority = facts.target;
  const slackAccess = authority?.slackAccess ?? null;

  // The projection is read under the caller's own RLS context, so a missing
  // session and one the caller may not see (another member's private session)
  // are the same answer. Every request-facing surface refuses both here,
  // before a route-specific read can observe the difference or fail on the
  // absent row. In-process `core` callers keep the standalone null result and
  // their own not-found handling.
  if (!authority && input.surface !== "core") {
    throw new SessionAuthorizationDeniedError("not_found");
  }

  // Also enforce the durable Site audience for hosts using scoped (owner-role)
  // databases. The request-local viewer proof is never taken from Site JSON.
  if (authority?.siteAccessRootId) {
    const viewer = currentSiteViewerRlsContext();
    const actor = resolveSessionAuthorizationActor(grant, claims, facts).actor;
    const allowed =
      actor.kind === "agent_attempt"
        ? (authority.siteOwnerSubjectId !== null &&
            authority.siteOwnerSubjectId === actor.initiatingHumanSubjectId) ||
          (actor.callerRootSessionId === authority.rootSessionId &&
            authority.siteAccessRootId === authority.rootSessionId)
        : authority.siteOwnerSubjectId === actor.subjectId ||
          (actor.subjectId === `site:${authority.siteId}` &&
            viewer?.siteId === authority.siteId &&
            viewer.principal === authority.siteViewerPrincipal);
    if (!allowed) throw new SessionAuthorizationDeniedError("not_found");
  }

  // A request from a Site page (an HTTP frame request, or a tool the page
  // called) may act on a session only when that same Site, or for a frame
  // without a published Site the same mounted frame, started it, or the owner
  // explicitly allowed it in this console Site. Anything
  // else is indistinguishable from a missing session.
  const siteOrigin = currentSiteSessionOrigin();
  if (
    siteOrigin &&
    authority &&
    (!input.operation.endsWith(".read") || isConsoleSiteSessionRequest())
  ) {
    if (!(await siteMayAccessSession(deps.db, grant, input.sessionId, siteOrigin)))
      throw new SessionAuthorizationDeniedError("not_found");
  }

  // Preserve the standalone workspace-shared path. Private sessions continue
  // through the durable actor and ownership checks even without a host port.
  if (
    !port &&
    !isAgentAttempt &&
    slackAccess?.visibility !== "private" &&
    authority?.visibility !== "user_private"
  ) {
    return null;
  }
  if (!authority) throw new SessionAuthorizationDeniedError("not_found");

  const resolvedActor = resolveSessionAuthorizationActor(grant, claims, facts);
  if (authority.accountId !== grant.accountId) {
    throw new SessionAuthorizationDeniedError("not_found");
  }
  const actor = resolvedActor.actor;
  const target: SessionAuthorizationTarget = {
    sessionId: authority.sessionId,
    rootSessionId: authority.rootSessionId,
  };
  const agentRelatedSessionAccess =
    actor.kind === "agent_attempt"
      ? relatedSessionAccessForAgentAttempt(actor, target.sessionId)
      : null;

  // Tool approvals are a human decision. An agent attempt may answer another
  // session's structured human-input request (`session.human_input.write`,
  // through `session_human_input_respond`) but may never approve or reject a
  // pending tool approval on any session, including a child it spawned; an
  // embedding-host port cannot widen this.
  if (actor.kind === "agent_attempt" && input.operation === "session.approval.write") {
    throw new SessionAuthorizationDeniedError("forbidden");
  }

  if (authority.visibility === "user_private") {
    const allowed =
      authority.ownerSubjectId !== null &&
      (actor.kind === "subject"
        ? actor.subjectId === authority.ownerSubjectId
        : actor.initiatingHumanSubjectId === authority.ownerSubjectId);
    if (!allowed) throw new SessionAuthorizationDeniedError("forbidden");
  }
  if (slackAccess?.visibility === "private") {
    const allowed =
      actor.kind === "subject"
        ? actor.subjectId === slackAccess.owningSubjectId
        : actor.callerRootSessionId === target.rootSessionId ||
          (!!chatReader?.personSubjectId &&
            chatReader.personSubjectId === slackAccess.owningSubjectId);
    if (!allowed) throw new SessionAuthorizationDeniedError("forbidden");
  }
  // Agent-access scope (migration 0427): an attempt always keeps its own root
  // tree; across trees only its own outgoing task scope restricts reach.
  // User matching reads canonical target identity, not target task scope.
  // Private ownership above and the host authorization below still apply.
  if (actor.kind === "agent_attempt" && target.rootSessionId !== actor.callerRootSessionId) {
    const callerAccess = chatReaderAccess(resolvedActor.callerAccess, chatReader);
    if (
      !callerAccess ||
      !agentAccessPermitsCrossTreeAccess(callerAccess, {
        agentAccess: authority.agentAccess,
        scopeSubjectId: authority.scopeSubjectId,
      })
    ) {
      throw new SessionAuthorizationDeniedError("forbidden");
    }
  }
  if (!port) {
    return {
      actor,
      target,
      relatedSessionAccess: agentRelatedSessionAccess ?? "root",
      reauthorizeAfterMs: null,
      ...(chatReader ? { conversationOnly: true as const } : {}),
    };
  }

  let rawDecision: unknown;
  try {
    // Adapt once, before the host decision. Never retry a denial under an alias.
    const operation = canonicalSessionAuthorizationOperation(input.operation);
    rawDecision = await port.authorizeSession({
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      actor,
      target,
      operation:
        operation === "session.model_account.write" &&
        port.capabilities?.modelAccountOperation !== true
          ? "session.codex_account.write"
          : operation,
      surface: input.surface,
    });
  } catch (error) {
    throw new SessionAuthorizationUnavailableError({ cause: error });
  }
  const parsed = SessionAuthorizationDecision.safeParse(rawDecision);
  if (!parsed.success) {
    throw new SessionAuthorizationUnavailableError({ cause: parsed.error });
  }
  if (!parsed.data.allowed) {
    throw new SessionAuthorizationDeniedError(parsed.data.reason);
  }
  return {
    actor,
    target,
    relatedSessionAccess:
      agentRelatedSessionAccess === "target"
        ? "target"
        : (parsed.data.relatedSessionAccess ?? "target"),
    reauthorizeAfterMs: parsed.data.reauthorizeAfterMs ?? null,
    ...(chatReader ? { conversationOnly: true as const } : {}),
  };
}

/** Resolve the host's complete current list scope for an in-database query. */
export async function requireSessionAuthorizationListScope(
  deps: SessionAuthorizationDependencies,
  grant: AccessGrant,
  surface: SessionAuthorizationSurface,
): Promise<SessionAuthorizationListScope | null> {
  const reads = claimSessionAuthorizationReads();
  if (!deps.sessionAuthorization && !grantHasAgentAttemptAuthority(grant)) return null;
  const claims = agentAttemptClaims(grant);
  const facts = claims
    ? await readSessionAuthorizationFacts(deps.db, grant, claims.callerSessionId, claims, reads)
    : null;
  const resolved = resolveSessionAuthorizationActor(grant, claims, facts);
  return await resolveSessionListScope(deps, grant, surface, resolved);
}

/**
 * The list scope of `sessions_list`: `requireSessionAuthorizationListScope`,
 * but for a session with the `agent.readChats` opt-in, the chats of the person
 * its turn acts for (`reader`). See `requireSessionChatAuthorization`.
 */
export async function requireSessionChatListScope(
  deps: SessionAuthorizationDependencies,
  grant: AccessGrant,
  surface: SessionAuthorizationSurface,
): Promise<{ scope: SessionAuthorizationListScope | null; reader: ChatReader | null }> {
  const reads = claimSessionAuthorizationReads();
  if (!deps.sessionAuthorization && !grantHasAgentAttemptAuthority(grant))
    return { scope: null, reader: null };
  const claims = agentAttemptClaims(grant);
  const facts = claims
    ? await readSessionAuthorizationFacts(deps.db, grant, claims.callerSessionId, claims, reads)
    : null;
  const resolved = resolveSessionAuthorizationActor(grant, claims, facts);
  const reader = await resolveChatReader(deps.db, grant, claims, facts);
  return {
    scope: await resolveSessionListScope(deps, grant, surface, {
      ...resolved,
      callerAccess: chatReaderAccess(resolved.callerAccess, reader),
    }),
    reader,
  };
}

/** A chat reader reaches what its person can open, or its own tree. */
function chatReaderAccess<T extends SessionAgentAccessFacts>(
  callerAccess: T | null,
  reader: ChatReader | null,
): T | null {
  if (!callerAccess || !reader) return callerAccess;
  return { ...callerAccess, agentAccess: reader.personSubjectId ? "workspace" : "session" };
}

async function resolveSessionListScope(
  deps: SessionAuthorizationDependencies,
  grant: AccessGrant,
  surface: SessionAuthorizationSurface,
  { actor, callerAccess }: ResolvedSessionAuthorizationActor,
): Promise<SessionAuthorizationListScope | null> {
  const port = deps.sessionAuthorization;
  // Standalone agents retain compact workspace discovery only while the signed
  // caller attempt is still the exact live attempt, and only within their own
  // declared agent-access reach (migration 0427). The viewer is derived from
  // the caller session row and applied as one SQL predicate by every list.
  const viewer: SessionAgentAccessViewer | null =
    actor.kind === "agent_attempt" && callerAccess
      ? {
          callerRootSessionId: actor.callerRootSessionId,
          agentAccess: callerAccess.agentAccess,
          scopeSubjectId: callerAccess.scopeSubjectId,
        }
      : null;
  if (!port) return viewer ? agentAccessListScopeForViewer(viewer) : null;
  let rawScope: unknown;
  try {
    rawScope = await port.resolveListScope({
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      actor,
      surface,
    });
  } catch (error) {
    throw new SessionAuthorizationUnavailableError({ cause: error });
  }
  const parsed = SessionAuthorizationListScope.safeParse(rawScope);
  if (!parsed.success) {
    throw new SessionAuthorizationUnavailableError({ cause: parsed.error });
  }
  // A host never supplies the viewer: Opengeni resolved it above from durable
  // state, so a host-returned value is dropped before the intersection.
  const hostScope: SessionAuthorizationListScope =
    parsed.data.kind === "all"
      ? { kind: "all" }
      : {
          kind: "scoped",
          rootSessionIds: [...new Set(parsed.data.rootSessionIds)],
          sessionIds: [...new Set(parsed.data.sessionIds)],
        };
  return viewer ? agentAccessListScopeForViewer(viewer, hostScope) : hostScope;
}

type AgentAttemptClaims = {
  callerSessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
};

/**
 * The signed attempt claims of an agent-attempt grant, or null for any other
 * principal and for malformed claims (which the actor check then refuses).
 */
function agentAttemptClaims(grant: AccessGrant): AgentAttemptClaims | null {
  if (!grantHasAgentAttemptAuthority(grant)) return null;
  const callerSessionId = grant.metadata?.["sessionId"];
  const turnId = grant.metadata?.["turnId"];
  const attemptId = grant.metadata?.["attemptId"];
  const executionGeneration = grant.metadata?.["executionGeneration"];
  if (
    typeof callerSessionId !== "string" ||
    typeof turnId !== "string" ||
    typeof attemptId !== "string" ||
    typeof executionGeneration !== "number" ||
    !Number.isSafeInteger(executionGeneration) ||
    executionGeneration < 1
  ) {
    return null;
  }
  return { callerSessionId, turnId, attemptId, executionGeneration };
}

async function readSessionAuthorizationFacts(
  db: Database,
  grant: AccessGrant,
  sessionId: string,
  claims: AgentAttemptClaims | null,
  reads: SessionAuthorizationReads | null,
): Promise<SessionAuthorizationFacts> {
  return await reusableAuthorizationRead(
    reads,
    db,
    [
      "authorization-facts",
      grant.accountId,
      grant.workspaceId,
      sessionId,
      claims?.callerSessionId ?? "",
      claims?.attemptId ?? "",
    ],
    () =>
      getSessionAuthorizationFacts(db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId,
        caller: claims
          ? { sessionId: claims.callerSessionId, attemptId: claims.attemptId }
          : undefined,
      }),
  );
}

function resolveSessionAuthorizationActor(
  grant: AccessGrant,
  claims: AgentAttemptClaims | null,
  facts: SessionAuthorizationFacts | null,
): ResolvedSessionAuthorizationActor {
  if (!grantHasAgentAttemptAuthority(grant)) {
    return {
      actor: SessionAuthorizationActor.parse({
        kind: "subject",
        subjectId: grant.subjectId,
        ...(grant.subjectLabel ? { subjectLabel: grant.subjectLabel } : {}),
      }),
      callerParentSessionId: null,
      callerAccess: null,
    };
  }
  const callerSession = facts?.caller?.session ?? null;
  const turn = facts?.caller?.turn ?? null;
  if (
    !claims ||
    !callerSession ||
    callerSession.accountId !== grant.accountId ||
    !turn ||
    turn.id !== claims.turnId ||
    turn.executionGeneration !== claims.executionGeneration
  ) {
    throw new SessionAuthorizationDeniedError("caller_stale");
  }
  return {
    actor: SessionAuthorizationActor.parse({
      kind: "agent_attempt",
      subjectId: grant.subjectId,
      callerSessionId: claims.callerSessionId,
      callerRootSessionId: callerSession.rootSessionId,
      turnId: claims.turnId,
      attemptId: claims.attemptId,
      executionGeneration: claims.executionGeneration,
      initiator: turn.initiator,
      initiatorContext: turn.initiatorContext,
      initiatingHumanSubjectId:
        turn.initiatingHumanSubjectId ??
        (turn.initiator.kind === "subject" ? turn.initiator.subjectId : null),
    }),
    callerParentSessionId: callerSession.parentSessionId,
    callerAccess: {
      agentAccess: callerSession.agentAccess,
      scopeSubjectId: callerSession.scopeSubjectId,
      readChats: callerSession.readChats,
    },
  };
}
