import { z } from "zod";
import * as primitives from "../primitives";
import { TurnInitiator, TurnInitiatorContext } from "../access/principals";
import { defineSchema } from "../define-schema";
import type { SessionAuthorizationSurface } from "./authorization-surface";

export const SessionAuthorizationOperation = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "session.read",
    "session.events.read",
    "session.stream.read",
    "session.stream.acknowledge",
    "session.turns.read",
    "session.append",
    "session.steer",
    "session.control",
    "session.queue.read",
    "session.queue.control",
    "session.composer.read",
    "session.composer.write",
    "session.lineage.read",
    "session.capture.read",
    "session.files.read",
    "session.files.write",
    "session.git.read",
    "session.terminal.read",
    "session.terminal.control",
    "session.viewer.read",
    "session.viewer.control",
    "session.first_party_mcp.call",
    "session.secret.read",
    "session.codemode.call",
    "session.pin.write",
    "session.feedback.write",
    "session.attention.write",
    "session.archive.write",
    "session.retention.write",
    "session.delete",
    /**
     * @deprecated Older name of `session.model_account.write`. Still a valid
     * host-boundary value by default for rolling compatibility. Hosts opt in
     * to the neutral name through `SessionAuthorizationPort.capabilities`
     * after migrating their policy keys.
     */
    "session.codex_account.write",
    /** Choose the model account a session uses (any provider), or return it to automatic. */
    "session.model_account.write",
    "session.realtime.start",
    "session.realtime.control",
    "session.context.write",
    "session.approval.write",
    "session.human_input.read",
    "session.human_input.write",
    "session.title.write",
    "session.model.write",
    "session.channel.write",
    "session.mcp.approval_policy.write",
    "session.mcp.credentials.rotate",
    "session.tool_policy.write",
    "session.goal.read",
    "session.goal.write",
    "session.child.create",
    "session.visibility.write",
    "session.fork.create",
    "session.personal_resource.grant",
    /** Create, refresh or stop a read-only share link anyone holding it can open. */
    "session.share_link.write",
    /** Remove repositories attached to the session (and its child sessions). */
    "session.resources.write",
  ]),
);

export type SessionAuthorizationOperation = z.infer<typeof SessionAuthorizationOperation>;

/**
 * Older session authorization operation names and the operation each one now
 * means. Internal classification uses the canonical name; host delivery is
 * capability-gated. Normalizing inputs also requires migrating policy keys.
 */
export const SESSION_AUTHORIZATION_OPERATION_ALIASES = {
  "session.codex_account.write": "session.model_account.write",
} as const satisfies Partial<Record<SessionAuthorizationOperation, SessionAuthorizationOperation>>;

/** The canonical name of a session authorization operation (resolves older aliases). */
export function canonicalSessionAuthorizationOperation(
  operation: SessionAuthorizationOperation,
): SessionAuthorizationOperation {
  return (
    (
      SESSION_AUTHORIZATION_OPERATION_ALIASES as Partial<
        Record<SessionAuthorizationOperation, SessionAuthorizationOperation>
      >
    )[operation] ?? operation
  );
}

export const SessionAuthorizationActor = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("subject"),
      subjectId: primitives.nonEmptyString,
      subjectLabel: z.string().min(1).optional(),
    }),
    z.object({
      kind: z.literal("agent_attempt"),
      /** Technical, authenticated first-party caller (not the host authority). */
      subjectId: primitives.nonEmptyString,
      callerSessionId: primitives.uuid,
      callerRootSessionId: primitives.uuid,
      turnId: primitives.uuid,
      attemptId: primitives.uuid,
      executionGeneration: primitives.positiveInteger,
      /** Frozen authority that admitted the calling turn. */
      initiator: TurnInitiator,
      initiatorContext: TurnInitiatorContext,
      /**
       * Durable causal-human selector for named human-bound capabilities. It never
       * authorizes by itself and is null for pure service work.
       */
      initiatingHumanSubjectId: z.string().min(1).max(1024).nullable(),
    }),
  ]),
);

export type SessionAuthorizationActor = z.infer<typeof SessionAuthorizationActor>;

export const SessionAuthorizationTarget = /* @__PURE__ */ defineSchema(() =>
  z.object({
    sessionId: primitives.uuid,
    /** Server-resolved workspace lineage root; never accepted from a caller. */
    rootSessionId: primitives.uuid,
  }),
);

export type SessionAuthorizationTarget = z.infer<typeof SessionAuthorizationTarget>;

export type AuthorizeSessionInput = {
  accountId: string;
  workspaceId: string;
  actor: SessionAuthorizationActor;
  target: SessionAuthorizationTarget;
  operation: SessionAuthorizationOperation;
  surface: SessionAuthorizationSurface;
};

export const SessionAuthorizationDecision = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("allowed", [
    z.object({
      allowed: z.literal(true),
      /**
       * Whether related-session metadata may be projected with the target.
       * `target` is the fail-closed default for exact shares; `root` permits the
       * target's full lineage tree. This does not authorize a separate operation
       * against another session, which always requires its own decision.
       */
      relatedSessionAccess: z.enum(["target", "root"]).optional(),
      /** A host may request a tighter stream reauthorization bound. */
      reauthorizeAfterMs: z.number().int().min(1_000).max(60_000).optional(),
    }),
    z.object({
      allowed: z.literal(false),
      reason: z.enum(["not_found", "forbidden", "revoked"]),
    }),
  ]),
);

export type SessionAuthorizationDecision = z.infer<typeof SessionAuthorizationDecision>;

/**
 * A database-applicable listing scope. `rootSessionIds` includes every
 * descendant of those lineage anchors; `sessionIds` authorizes only the exact
 * sessions. Supplying neither is an explicit empty scope. Opengeni intersects
 * every id with the requested workspace and never trusts a host scope as
 * session existence evidence.
 */
export const SESSION_AUTHORIZATION_LIST_SCOPE_MAX_IDS = 10_000;

/**
 * How far a live agent attempt on a session may reach across the workspace,
 * under ordinary resource authorization. `workspace` is the platform default.
 * `user` limits outgoing reach to the same canonical {@link SessionScopeSubjectId};
 * `session` limits it to the own root tree. Target task scope does not restrict
 * incoming access; private ownership remains enforced. Humans and API keys
 * are unaffected: this is an agent-to-agent fence enforced only in the core
 * session-authorization seam.
 */
export const SessionAgentAccess = /* @__PURE__ */ defineSchema(() =>
  z.enum(["session", "user", "workspace"]),
);

export type SessionAgentAccess = z.infer<typeof SessionAgentAccess>;

/**
 * Server-derived canonical user for the session's agent-reach boundary.
 * This is an output/filter value, never caller-supplied creation authority.
 * Human visibility remains an independent resource authorization check.
 */
export const SessionScopeSubjectId = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(1024)
    .regex(/^(?:user:|external_user:).+/),
);

export type SessionScopeSubjectId = z.infer<typeof SessionScopeSubjectId>;

/**
 * The typed Workspace Memory selector an agent reads and writes. `workspace`
 * is shared memory; `user` adds a private layer
 * (the agent still reads workspace facts and saves to its narrowest scope);
 * `off` registers no Memory tools for the session. `user` requires an
 * authenticated canonical user on the active turn. Use task notes for task-local data.
 */
export const SessionMemoryScope = /* @__PURE__ */ defineSchema(() =>
  z.enum(["workspace", "user", "off"]),
);

export type SessionMemoryScope = z.infer<typeof SessionMemoryScope>;

/** Read old persisted selectors without promoting task-local data or authority.
 * New requests must use SessionMemoryScope directly and reject `session`.
 * Historical Memory rows remain retained; task notes own new task-local facts. */
export function storedSessionMemoryScope(value: unknown): SessionMemoryScope {
  if (value === "session") return "off";
  return SessionMemoryScope.parse(value ?? "workspace");
}

/**
 * The calling agent attempt's own access scope, resolved by Opengeni from the
 * caller session row (never from the request) and applied as one SQL
 * predicate wherever a session list runs for that attempt.
 */
export const SessionAgentAccessViewer = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      callerRootSessionId: primitives.uuid,
      agentAccess: SessionAgentAccess,
      scopeSubjectId: SessionScopeSubjectId.nullable(),
    })
    .strict(),
);

export type SessionAgentAccessViewer = z.infer<typeof SessionAgentAccessViewer>;

export const SessionAuthorizationListScope = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("all"),
      /** Set by Opengeni for an agent attempt; a host-returned value is replaced. */
      agentAccessViewer: SessionAgentAccessViewer.optional(),
    }),
    z.object({
      kind: z.literal("scoped"),
      rootSessionIds: z.array(primitives.uuid).max(SESSION_AUTHORIZATION_LIST_SCOPE_MAX_IDS),
      sessionIds: z.array(primitives.uuid).max(SESSION_AUTHORIZATION_LIST_SCOPE_MAX_IDS),
      agentAccessViewer: SessionAgentAccessViewer.optional(),
    }),
  ]),
);

export type SessionAuthorizationListScope = z.infer<typeof SessionAuthorizationListScope>;

export type ResolveSessionAuthorizationListScopeInput = {
  accountId: string;
  workspaceId: string;
  actor: SessionAuthorizationActor;
  surface: SessionAuthorizationSurface;
};

export type SessionAuthorizationPort = {
  capabilities?: {
    /**
     * Receive `session.model_account.write` instead of the legacy
     * `session.codex_account.write`. Enable only after migrating policy keys;
     * omitted or false preserves legacy host allow/deny behavior on both routes.
     */
    modelAccountOperation?: boolean;
  };
  authorizeSession(input: AuthorizeSessionInput): Promise<SessionAuthorizationDecision>;
  /**
   * Return the complete current scope used inside Opengeni's cursor query.
   * This is deliberately not a post-filter callback: search, pinning, ordering,
   * totals, and cursor advancement must all operate on authorized rows.
   */
  resolveListScope(
    input: ResolveSessionAuthorizationListScopeInput,
  ): Promise<SessionAuthorizationListScope>;
};
