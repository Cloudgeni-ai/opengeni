import {
  type BundledSkillId,
  type PersonalResourceAttachmentIntent,
  type ResolvedAgentConfig,
  type Session,
  type SessionAgentAccess,
  type SessionMemoryScope,
  type SessionScopeSubjectId,
  sessionMetadataUnattended,
  storedBundledSkillSelectionIdentity,
} from "@opengeni/contracts";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  setSubjectRlsContext,
  withWorkspaceRls,
  withWorkspaceSubjectSessionActivityRls,
} from "../database";
import { assertActiveManagedHumanOrganizationMembership } from "../organization-membership-lifecycle";
import { registerSessionWorkflowWakeInTransaction } from "../session-control/wakes";
import { sessionEndUserFromRow } from "./authorization";
import { sessionMcpServerMetadataForSessions } from "./mcp-servers";
import type { StoredSessionRowWithSkills } from "./row-types";
import {
  canonicalSessionRowsFromEventCursors,
  mapSessionWithControl,
  parseStoredSessionAgentConfig,
  sessionRowWithSkillsColumns,
} from "./session-rows";
import {
  type SessionSpawnDenial,
  existingSpawnDenialForKey,
  lockWorkspaceForSessionCreate,
} from "./spawn-depth";
import { stableJson } from "@opengeni/contracts/values";

/** A caller-preallocated session UUID is already owned by another session. */
export class SessionIdConflictError extends Error {
  constructor(readonly sessionId: string) {
    super(`Session id is already in use: ${sessionId}`);
    this.name = "SessionIdConflictError";
  }
}

export class SessionCreateIdempotencyConflictError extends Error {
  constructor() {
    super("Session create idempotency key was reused with a different request");
    this.name = "SessionCreateIdempotencyConflictError";
  }
}

/** An idempotent INSERT lost, but RLS exposes neither its winner nor a denial.
 * Never probe outside the caller's visibility merely to explain the conflict. */
export class SessionCreateIdempotencyUnavailableError extends Error {
  readonly name = "SessionCreateIdempotencyUnavailableError";
  constructor() {
    super("Session create idempotency result is unavailable");
  }
}

export async function existingSessionForCreateKey(
  tx: Database,
  workspaceId: string,
  createIdempotencyKey: string,
): Promise<StoredSessionRowWithSkills | undefined> {
  // A replay returns the complete existing Session, so this reads its Skills too.
  const [existing] = await tx
    .select(sessionRowWithSkillsColumns)
    .from(schema.sessions)
    .where(
      and(
        eq(schema.sessions.workspaceId, workspaceId),
        eq(schema.sessions.createIdempotencyKey, createIdempotencyKey),
      ),
    )
    .limit(1);
  return existing;
}

type SessionCreateReplayIdentity = {
  initialAgentLearning?: import("@opengeni/contracts").AgentLearningOverrides | undefined;
  bundledSkillIds?: BundledSkillId[] | undefined;
  requestedSessionId?: string;
  visibility?: "user_private" | "workspace_shared";
  selectedInstalledSkillIds: string[];

  initialPersonalResourceAttachmentIntent?: PersonalResourceAttachmentIntent | null;
  /** Access/memory scope of the retrying request; omitted means the defaults. */
  agentAccess?: SessionAgentAccess;
  scopeSubjectId?: SessionScopeSubjectId | null;
  memoryScope?: SessionMemoryScope;
  /** Resolved creation-time configuration; omitted and null are equivalent. */
  agentConfig?: ResolvedAgentConfig | null;
  /** Unattended create; omitted means interactive. */
  unattended?: boolean;
};

// Session metadata is immutable after creation and already participates in
// every historical schema fixture. Keep this reserved request-identity fact
// there instead of making current code require a post-fixture sessions column.
// Create admission always replaces a caller-supplied value for this key.
const SESSION_CREATE_AGENT_LEARNING_METADATA_KEY = "_opengeni_session_create_agent_learning_v1";

export function metadataWithAgentLearningCreateIdentity(
  metadata: Record<string, unknown>,
  settings: import("@opengeni/contracts").AgentLearningOverrides | undefined,
): Record<string, unknown> {
  const next = { ...metadata };
  delete next[SESSION_CREATE_AGENT_LEARNING_METADATA_KEY];
  if (settings && Object.keys(settings).length)
    next[SESSION_CREATE_AGENT_LEARNING_METADATA_KEY] = settings;
  return next;
}

const SESSION_CREATE_AGENT_CONFIG_METADATA_KEY = "_opengeni_session_create_agent_config_v1";

/** Canonical creation metadata shared with strict generated-session admission. */
export function metadataWithAgentConfigCreateIdentity(
  metadata: Record<string, unknown>,
  config: ResolvedAgentConfig | null | undefined,
): Record<string, unknown> {
  const next = { ...metadata };
  delete next[SESSION_CREATE_AGENT_CONFIG_METADATA_KEY];
  const identity = agentConfigReplayIdentity(config);
  if (identity !== null) next[SESSION_CREATE_AGENT_CONFIG_METADATA_KEY] = identity;
  return next;
}

const SESSION_CREATE_SELECTED_INSTALLED_SKILL_IDS_METADATA_KEY =
  "_opengeni_session_create_selected_installed_skill_ids_v1";

export function metadataWithSelectedInstalledSkillCreateIdentity(
  metadata: Record<string, unknown>,
  selectedInstalledSkillIds: string[],
): Record<string, unknown> {
  const next = { ...metadata };
  delete next[SESSION_CREATE_SELECTED_INSTALLED_SKILL_IDS_METADATA_KEY];
  if (selectedInstalledSkillIds.length > 0) {
    next[SESSION_CREATE_SELECTED_INSTALLED_SKILL_IDS_METADATA_KEY] = [...selectedInstalledSkillIds];
  }
  return next;
}

function selectedInstalledSkillCreateIdentity(metadata: unknown): string[] {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return [];
  const value = (metadata as Record<string, unknown>)[
    SESSION_CREATE_SELECTED_INSTALLED_SKILL_IDS_METADATA_KEY
  ];
  return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : [];
}

export function assertSessionCreateReplayIdentity(
  existing: typeof schema.sessions.$inferSelect,
  input: SessionCreateReplayIdentity,
): void {
  if (
    stableJson(existing.metadata?.[SESSION_CREATE_AGENT_LEARNING_METADATA_KEY] ?? {}) !==
    stableJson(input.initialAgentLearning ?? {})
  )
    throw new SessionCreateIdempotencyConflictError();
  if (
    stableJson(storedBundledSkillSelectionIdentity(existing.metadata) ?? null) !==
    stableJson(input.bundledSkillIds ? [...input.bundledSkillIds].sort() : null)
  ) {
    throw new SessionCreateIdempotencyConflictError();
  }
  if (input.requestedSessionId && existing.id !== input.requestedSessionId) {
    throw new SessionIdConflictError(input.requestedSessionId);
  }
  if (
    stableJson(existing.initialPersonalResourceAttachmentIntent ?? null) !==
    stableJson(input.initialPersonalResourceAttachmentIntent ?? null)
  ) {
    throw new SessionCreateIdempotencyConflictError();
  }
  if (
    stableJson(selectedInstalledSkillCreateIdentity(existing.metadata)) !==
    stableJson(input.selectedInstalledSkillIds)
  ) {
    throw new SessionCreateIdempotencyConflictError();
  }
  if (existing.createRequestedVisibility !== (input.visibility ?? "workspace_shared")) {
    throw new SessionCreateIdempotencyConflictError();
  }
  // A keyed retry must not silently flip whether anyone answers the agent.
  if (sessionMetadataUnattended(existing.metadata) !== (input.unattended === true)) {
    throw new SessionCreateIdempotencyConflictError();
  }
  // A keyed retry that asks for a different agent-access, end-user, or memory
  // scope is a different request, never a replay that silently keeps the
  // winner's (possibly wider) scope.
  if (
    existing.agentAccess !== (input.agentAccess ?? "workspace") ||
    existing.memoryScope !== (input.memoryScope ?? "workspace") ||
    (input.scopeSubjectId !== undefined && sessionEndUserFromRow(existing) !== input.scopeSubjectId)
  ) {
    throw new SessionCreateIdempotencyConflictError();
  }
  // Compare immutable creation truth, never the live /agent configuration.
  // Missing metadata denotes a legacy-null create, including later conversion.
  if (
    stableJson(existing.metadata?.[SESSION_CREATE_AGENT_CONFIG_METADATA_KEY] ?? null) !==
    stableJson(agentConfigReplayIdentity(input.agentConfig))
  ) {
    throw new SessionCreateIdempotencyConflictError();
  }
}

/** Replay compares what the session does, not the bookkeeping `source` label. */
function agentConfigReplayIdentity(config: unknown): unknown {
  const parsed = parseStoredSessionAgentConfig(config);
  if (!parsed) return null;
  const { source: _source, ...identity } = parsed;
  return identity;
}

export async function lockSessionCreateIdempotencyKey(
  tx: Database,
  workspaceId: string,
  createIdempotencyKey: string,
): Promise<void> {
  // Successes live in `sessions` while denials live in `session_spawn_denials`;
  // their separate unique indexes cannot by themselves serialize a success
  // racing a denial. The database guard trigger is authoritative for every
  // writer; this transaction-scoped advisory lock keeps application callers
  // on one workspace/key path without serializing unrelated workspace creates.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`session-create:${workspaceId}:${createIdempotencyKey}`}))`,
  );
}

export async function getSessionByCreateIdempotencyKey(
  db: Database,
  workspaceId: string,
  createIdempotencyKey: string,
): Promise<Session | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select(sessionRowWithSkillsColumns)
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, workspaceId),
          eq(schema.sessions.createIdempotencyKey, createIdempotencyKey),
        ),
      )
      .limit(1);
    if (!row) return null;
    const [session] = await canonicalSessionRowsFromEventCursors(scopedDb, workspaceId, [row]);
    if (!session) throw new Error(`Session event cursor missing for session ${row.id}`);
    const grouped = await sessionMcpServerMetadataForSessions(scopedDb, workspaceId, [row.id]);
    return await mapSessionWithControl(scopedDb, session, grouped.get(row.id) ?? []);
  });
}

/**
 * Recover a keyed create before mutable create dependencies (notably the
 * current model catalog) are consulted. A fully initialized queued turn gets a
 * fresh durable wake revision from persisted state only; an uninitialized shell
 * returns its persisted model so the caller can reopen it strictly as retained
 * while the canonical keyed transaction repairs initialization. The same
 * request-identity checks as transactional create replay run before any session
 * or committed denial is returned.
 */
export type InitializedSessionCreateReplay =
  | {
      outcome: "session";
      session: Session & { initialTurnId: string | null };
      temporalWorkflowId: string;
      workflowWakeRevision: number | null;
      changed: boolean;
    }
  | {
      outcome: "pending";
      session: Session;
    }
  | { outcome: "denied"; denial: SessionSpawnDenial };

export async function getInitializedSessionCreateReplay(
  db: Database,
  input: {
    initialAgentLearning?: import("@opengeni/contracts").AgentLearningOverrides | undefined;
    agentAccess?: SessionAgentAccess;
    scopeSubjectId?: SessionScopeSubjectId | null;
    memoryScope?: SessionMemoryScope;
    bundledSkillIds?: BundledSkillId[] | undefined;
    accountId: string;
    workspaceId: string;
    subjectId: string;
    activeManagedHumanSubjectId?: string;
    createIdempotencyKey: string;
    requestedSessionId?: string;
    visibility?: "user_private" | "workspace_shared";
    selectedInstalledSkillIds: string[];

    initialPersonalResourceAttachmentIntent?: PersonalResourceAttachmentIntent | null;
    deferInitialTurn?: boolean;
    /** Resolved agent configuration of the retry; omitted skips the comparison. */
    agentConfig?: ResolvedAgentConfig | null;
    /** The retry's `unattended: true`; a keyed replay must agree with the winner. */
    unattended?: boolean;
  },
): Promise<InitializedSessionCreateReplay | null> {
  return await withWorkspaceSubjectSessionActivityRls(
    db,
    input.workspaceId,
    input.subjectId,
    async (scopedDb) => {
      if (input.visibility === "user_private") {
        // The create's membership fence, held shared like the create holds it.
        await scopedDb.execute(
          sql`select pg_advisory_xact_lock_shared(hashtextextended(${`organization-membership:${input.accountId}`}, 0))`,
        );
      }
      await lockWorkspaceForSessionCreate(scopedDb, input.workspaceId, input.accountId);
      if (input.activeManagedHumanSubjectId) {
        await setSubjectRlsContext(scopedDb, input.activeManagedHumanSubjectId);
        await assertActiveManagedHumanOrganizationMembership(scopedDb, {
          accountId: input.accountId,
          subjectId: input.activeManagedHumanSubjectId,
        });
      }
      await lockSessionCreateIdempotencyKey(
        scopedDb,
        input.workspaceId,
        input.createIdempotencyKey,
      );

      const existing = await existingSessionForCreateKey(
        scopedDb,
        input.workspaceId,
        input.createIdempotencyKey,
      );
      if (!existing) {
        const denial = await existingSpawnDenialForKey(
          scopedDb,
          input.workspaceId,
          input.createIdempotencyKey,
        );
        return denial ? { outcome: "denied", denial } : null;
      }
      assertSessionCreateReplayIdentity(existing, input);

      const startEvents = await scopedDb
        .select({ id: schema.sessionEvents.id, type: schema.sessionEvents.type })
        .from(schema.sessionEvents)
        .where(
          and(
            eq(schema.sessionEvents.workspaceId, input.workspaceId),
            eq(schema.sessionEvents.sessionId, existing.id),
            inArray(schema.sessionEvents.type, ["session.created", "user.message"]),
          ),
        )
        .orderBy(asc(schema.sessionEvents.sequence))
        .limit(2);
      const createdEvent = startEvents.find((event) => event.type === "session.created");
      const initialUserEvent = startEvents.find((event) => event.type === "user.message");

      const grouped = await sessionMcpServerMetadataForSessions(scopedDb, input.workspaceId, [
        existing.id,
      ]);
      const [canonicalExisting] = await canonicalSessionRowsFromEventCursors(
        scopedDb,
        input.workspaceId,
        [existing],
      );
      if (!canonicalExisting) {
        throw new Error(`Session event cursor missing for session ${existing.id}`);
      }
      const session = await mapSessionWithControl(
        scopedDb,
        canonicalExisting,
        grouped.get(existing.id) ?? [],
      );
      if (!createdEvent) {
        return { outcome: "pending", session };
      }
      const [initialTurn] = await scopedDb
        .select({
          id: schema.sessionTurns.id,
          status: schema.sessionTurns.status,
        })
        .from(schema.sessionTurns)
        .where(
          and(
            eq(schema.sessionTurns.workspaceId, input.workspaceId),
            eq(schema.sessionTurns.sessionId, existing.id),
            initialUserEvent
              ? eq(schema.sessionTurns.triggerEventId, initialUserEvent.id)
              : sql`false`,
          ),
        )
        .limit(1);

      const temporalWorkflowId = existing.temporalWorkflowId ?? `session-${existing.id}`;
      if (existing.status === "cancelled") {
        return {
          outcome: "session",
          session: { ...session, initialTurnId: initialTurn?.id ?? null },
          temporalWorkflowId,
          workflowWakeRevision: null,
          changed: false,
        };
      }
      if (input.deferInitialTurn === true) {
        return {
          outcome: "session",
          session: { ...session, initialTurnId: initialTurn?.id ?? null },
          temporalWorkflowId,
          workflowWakeRevision: null,
          changed: false,
        };
      }
      if (!initialTurn) return null;
      const workflowWakeRevision =
        initialTurn.status === "queued" && session.effectiveControl.state === "active"
          ? await registerSessionWorkflowWakeInTransaction(scopedDb, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: existing.id,
              temporalWorkflowId,
              reason: "initial_session",
            })
          : null;
      return {
        outcome: "session",
        session: { ...session, initialTurnId: initialTurn.id },
        temporalWorkflowId,
        workflowWakeRevision,
        changed: workflowWakeRevision !== null,
      };
    },
  );
}
