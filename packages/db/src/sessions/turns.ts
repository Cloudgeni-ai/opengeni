import {
  type BillingOrigin,
  ClaudeProviderAccountAuthoritySnapshotV1,
  type FirstPartyMcpToolName,
  type LatencyMode,
  MESSAGE_TIME_ZONE_METADATA_KEY,
  type McpConnectionAccountBinding,
  type McpPersonalConnectionDelegation,
  type Permission,
  type ReasoningEffort,
  type SandboxBackend,
  type SandboxOs,
  type ScheduledTaskRunAcceptedExecution as ScheduledTaskRunAcceptedExecutionType,
  SessionGoalSnapshot,
  type SessionTurn,
  type SessionTurnSurface,
  type ToolRef,
  XaiProviderAccountAuthoritySnapshotV1,
  latencyModeForMetadata,
  messageTimeZoneFromTurnMetadata,
  reasoningEffortForMetadata,
  sessionTurnSurfaceOrNull,
  storedBillingOrigin,
} from "@opengeni/contracts";
import { and, asc, desc, eq, inArray, isNotNull, lte, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, setSubjectRlsContext, withWorkspaceRls } from "../database";
import {
  authorizeSelectedExternalLinkTurn,
  externalLinkTurnSnapshotColumn,
} from "../external-link-work";
import { getLiveSessionAttemptTurn } from "../live-session-attempt";
import { parseAcceptedMcpAccountBindings } from "../mcp-account-bindings";
import { getScheduledScopedRigVersionMetadata } from "../rigs/versions";
import {
  latestStartedSessionTurnQuery,
  withEffectiveSessionPolicy,
} from "../session-execution-policy";
import {
  mapSessionTurn,
  parsedPersonalConnectionDelegations,
  publicSessionTurn,
} from "../session-turn-mapping";
import { withTurnUsage } from "../turn-credit-usage";
import { goalSnapshotForAcceptedTurnInTransaction } from "./goal-snapshots";

/** Worker-only turn projection with causal authority omitted from public APIs. */
export type SessionTurnForExecution = SessionTurn & {
  personalConnectionDelegations: McpPersonalConnectionDelegation[];
  mcpAccountBindings: McpConnectionAccountBinding[] | null;
  /** Worker-only causal authority; never inferred from the current worker. */
  initiatingHumanSubjectId: string | null;
  scheduledTaskRunId: string | null;
  /** Funding origin frozen at acceptance; legacy null is app. */
  billingOrigin: BillingOrigin;
  xaiProviderAccountAuthoritySnapshot: XaiProviderAccountAuthoritySnapshotV1;
  claudeProviderAccountAuthoritySnapshot: ClaudeProviderAccountAuthoritySnapshotV1;
  goalSnapshot: SessionGoalSnapshot;
  /**
   * Set when this claim resumed the turn from an approval or question pause:
   * the execution generation advanced, but nothing was interrupted.
   */
  resumedFromPause?: true;
};

export async function getSessionTurn(
  db: Database,
  workspaceId: string,
  turnId: string,
): Promise<SessionTurn | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.sessionTurns)
      .where(
        and(eq(schema.sessionTurns.workspaceId, workspaceId), eq(schema.sessionTurns.id, turnId)),
      )
      .limit(1);
    return row ? mapSessionTurn(row) : null;
  });
}

/**
 * Surfaces through which a person's own message enters a chat: the console's
 * (web, Slack, voice) and a host app's (embedded, its API key, a Site).
 */
const SESSION_PERSON_ENTRY_SURFACES = [
  "web",
  "slack",
  "voice",
  "embedded",
  "api_key",
  "site",
] as const satisfies readonly SessionTurnSurface[];

/**
 * The product surface a turn entered through (see `SessionTurnSurface`), and
 * the surface of the session's latest person-entered turn up to and including
 * it, which says where the person reads the chat. Null when the turn is not
 * in this workspace; either surface is null when none was recorded. Labels for
 * analytics and wording; never an authorization input.
 */
export async function getSessionTurnSurfaces(
  db: Database,
  workspaceId: string,
  turnId: string,
): Promise<{
  surface: SessionTurnSurface | null;
  personSurface: SessionTurnSurface | null;
} | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        surface: schema.sessionTurns.surface,
        sessionId: schema.sessionTurns.sessionId,
        createdAt: schema.sessionTurns.createdAt,
      })
      .from(schema.sessionTurns)
      .where(
        and(eq(schema.sessionTurns.workspaceId, workspaceId), eq(schema.sessionTurns.id, turnId)),
      )
      .limit(1);
    if (!row) return null;
    const surface = sessionTurnSurfaceOrNull(row.surface);
    if (surface && (SESSION_PERSON_ENTRY_SURFACES as readonly string[]).includes(surface)) {
      return { surface, personSurface: surface };
    }
    // By when it was sent: `position` is a place in the queue, so a later
    // message can have a lower one. Reads the chat's person and API turns only,
    // by session_turns_session_person_api_idx.
    const [person] = await scopedDb
      .select({ surface: schema.sessionTurns.surface })
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, workspaceId),
          eq(schema.sessionTurns.sessionId, row.sessionId),
          inArray(schema.sessionTurns.source, ["user", "api"]),
          lte(schema.sessionTurns.createdAt, row.createdAt),
          inArray(schema.sessionTurns.surface, [...SESSION_PERSON_ENTRY_SURFACES]),
        ),
      )
      .orderBy(desc(schema.sessionTurns.createdAt), desc(schema.sessionTurns.id))
      .limit(1);
    return { surface, personSurface: sessionTurnSurfaceOrNull(person?.surface) };
  });
}

/** How many of a session's newest finished turns the message-zone lookup reads. */
const LATEST_MESSAGE_TIME_ZONE_TURN_WINDOW = 64;

/**
 * The time zone of the newest finished turn in a session whose message
 * carried one, among its latest {@link LATEST_MESSAGE_TIME_ZONE_TURN_WINDOW}
 * finished turns. Walks the newest-finished-first index and stops there, so a
 * long session costs one bounded index range.
 */
export async function getLatestSessionMessageTimeZone(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<string | undefined> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const recent = scopedDb
      .select({
        metadata: schema.sessionTurns.metadata,
        finishedAt: schema.sessionTurns.finishedAt,
        position: schema.sessionTurns.position,
        createdAt: schema.sessionTurns.createdAt,
      })
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, workspaceId),
          eq(schema.sessionTurns.sessionId, sessionId),
          isNotNull(schema.sessionTurns.finishedAt),
        ),
      )
      .orderBy(
        desc(schema.sessionTurns.finishedAt),
        desc(schema.sessionTurns.position),
        desc(schema.sessionTurns.createdAt),
      )
      .limit(LATEST_MESSAGE_TIME_ZONE_TURN_WINDOW)
      .as("recent");
    const rows = await scopedDb
      .select({ metadata: recent.metadata })
      .from(recent)
      .where(sql`${recent.metadata} ? ${MESSAGE_TIME_ZONE_METADATA_KEY}`)
      .orderBy(desc(recent.finishedAt), desc(recent.position), desc(recent.createdAt))
      .limit(1);
    return messageTimeZoneFromTurnMetadata(rows[0]?.metadata);
  });
}

/**
 * Read only the immutable causal human for one exact accepted turn. Public
 * SessionTurn projections intentionally omit this execution-authority field.
 */
export async function getSessionTurnInitiatingHumanSubjectId(
  db: Database,
  workspaceId: string,
  turnId: string,
): Promise<string | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ subjectId: schema.sessionTurns.initiatingHumanSubjectId })
      .from(schema.sessionTurns)
      .where(
        and(eq(schema.sessionTurns.workspaceId, workspaceId), eq(schema.sessionTurns.id, turnId)),
      )
      .limit(1);
    return row?.subjectId ?? null;
  });
}

/**
 * Resolve the exact currently executable turn/attempt from authoritative
 * pointers in one query. This avoids treating a stale session preview as proof
 * that no attempt exists during an atomic claim transition.
 */
export async function getActiveSessionTurnForExecution(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SessionTurnForExecution | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        turn: schema.sessionTurns,
        externalLink: externalLinkTurnSnapshotColumn(schema.sessionTurns),
      })
      .from(schema.sessions)
      .innerJoin(
        schema.sessionTurns,
        and(
          eq(schema.sessionTurns.workspaceId, schema.sessions.workspaceId),
          eq(schema.sessionTurns.id, schema.sessions.activeTurnId),
        ),
      )
      .innerJoin(
        schema.sessionTurnAttempts,
        and(
          eq(schema.sessionTurnAttempts.workspaceId, schema.sessionTurns.workspaceId),
          eq(schema.sessionTurnAttempts.id, schema.sessionTurns.activeAttemptId),
        ),
      )
      .where(
        and(
          eq(schema.sessions.workspaceId, workspaceId),
          eq(schema.sessions.id, sessionId),
          eq(schema.sessionTurns.sessionId, sessionId),
          eq(schema.sessionTurnAttempts.sessionId, sessionId),
          eq(schema.sessionTurnAttempts.turnId, schema.sessionTurns.id),
          inArray(schema.sessionTurnAttempts.state, ["claimed", "running"]),
          inArray(schema.sessionTurns.status, ["running", "recovering", "waiting_capacity"]),
          sql`not exists (
            select 1
            from ${schema.sessionAttemptInterruptions} interruption
            where interruption.workspace_id = ${workspaceId}
              and interruption.attempt_id = ${schema.sessionTurnAttempts.id}
              and interruption.state in ('pending', 'delivered', 'acknowledged')
          )`,
        ),
      )
      .limit(1);
    if (!row) return null;
    const linked = await authorizeSelectedExternalLinkTurn(scopedDb, row.externalLink);
    if (linked && !linked.authorized) return null;
    await goalSnapshotForAcceptedTurnInTransaction(scopedDb, row.turn);
    return mapSessionTurnForExecution(row.turn);
  });
}

export async function getSessionTurnForAttempt(
  db: Database,
  workspaceId: string,
  sessionId: string,
  attemptId: string,
): Promise<SessionTurnForExecution | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const row = await getLiveSessionAttemptTurn(scopedDb, workspaceId, sessionId, attemptId);
    if (!row) return null;
    await goalSnapshotForAcceptedTurnInTransaction(scopedDb, row);
    return mapSessionTurnForExecution(row);
  });
}

/**
 * Return the newest turn that reached agent execution for a session. A claimed
 * turn's `started_at` is set before worker admission, so it is not sufficient
 * evidence that the turn's model/reasoning policy was actually used. The
 * durable `turn.started` event is emitted only after admission succeeds and is
 * therefore actual causal execution evidence. It is not the effective defaults:
 * those also respect explicit model-setting boundaries through the shared
 * session read projection. Preflight-rejected turns are not execution evidence.
 */
export async function getLatestStartedSessionTurn(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SessionTurn | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const row = await latestStartedSessionTurnRow(scopedDb, workspaceId, sessionId);
    if (!row) return null;
    const [turn] = await withTurnUsage(scopedDb, workspaceId, [mapSessionTurn(row)]);
    return turn ? publicSessionTurn(turn) : null;
  });
}

/**
 * The chat a schedule runs in exists, but its owner can't use it: someone made
 * it Only me, or its sandbox environment isn't available to them. Trying again
 * doesn't help. The message is for logs; it never reaches the owner.
 */
export class ScheduledTargetChatUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduledTargetChatUnavailableError";
  }
}

/**
 * Freeze the effective policy an internal scheduled update would inherit from
 * an existing session at occurrence admission. The later claim consumes this
 * exact policy instead of re-reading whichever turn happened to start most
 * recently in the meantime.
 */
export async function getScheduledTargetSessionExecution(
  db: Database,
  workspaceId: string,
  sessionId: string,
  authoritySubjectId?: string | null,
): Promise<ScheduledTaskRunAcceptedExecutionType["targetSessionExecution"]> {
  const execution = await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    if (authoritySubjectId) await setSubjectRlsContext(scopedDb, authoritySubjectId);
    const [session] = await scopedDb
      .select({
        id: schema.sessions.id,
        accountId: schema.sessions.accountId,
        visibility: schema.sessions.visibility,
        authorityEpoch: schema.sessions.authorityEpoch,
        model: schema.sessions.model,
        reasoningEffort: schema.sessions.reasoningEffort,
        latencyMode: schema.sessions.latencyMode,
        metadata: schema.sessions.metadata,
        tools: schema.sessions.tools,
        sandboxBackend: schema.sessions.sandboxBackend,
        sandboxOs: schema.sessions.sandboxOs,
        firstPartyMcpTools: schema.sessions.firstPartyMcpTools,
        firstPartyMcpPermissions: schema.sessions.firstPartyMcpPermissions,
        toolPolicy: schema.sessions.toolPolicy,
        toolPolicyVersion: schema.sessions.toolPolicyVersion,
        rigId: schema.sessions.rigId,
        rigVersionId: schema.sessions.rigVersionId,
        maxNestedAgentDepthOverride: schema.sessions.maxNestedAgentDepthOverride,
        effectiveMaxNestedAgentDepth: schema.sessions.effectiveMaxNestedAgentDepth,
      })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .for("share")
      .limit(1);
    if (!session) return null;
    const targetMcpServers = await scopedDb
      .select({ id: schema.sessionMcpServers.serverId })
      .from(schema.sessionMcpServers)
      .where(
        and(
          eq(schema.sessionMcpServers.workspaceId, workspaceId),
          eq(schema.sessionMcpServers.sessionId, sessionId),
        ),
      )
      .orderBy(asc(schema.sessionMcpServers.serverId));
    const latestStarted = await latestStartedSessionTurnRow(scopedDb, workspaceId, sessionId);
    const [effectivePolicy] = await withEffectiveSessionPolicy(scopedDb, workspaceId, [session]);
    const rigMetadata =
      session.rigId && session.rigVersionId
        ? await getScheduledScopedRigVersionMetadata(
            scopedDb,
            {
              accountId: session.accountId,
              workspaceId,
              subjectId: authoritySubjectId ?? "scheduled-task",
            },
            session.rigId,
            session.rigVersionId,
          )
        : null;
    if (session.rigId && session.rigVersionId && !rigMetadata) {
      throw new ScheduledTargetChatUnavailableError(
        "scheduled target session sandbox environment version is unavailable",
      );
    }
    return {
      sessionId: session.id,
      visibility: session.visibility as "user_private" | "workspace_shared",
      authorityEpoch: session.authorityEpoch,
      model: effectivePolicy!.model,
      reasoningEffort: reasoningEffortForMetadata(
        { reasoningEffort: effectivePolicy!.reasoningEffort },
        session.reasoningEffort as ReasoningEffort,
      ),
      latencyMode: latencyModeForMetadata(
        { latencyMode: effectivePolicy!.latencyMode },
        session.latencyMode as LatencyMode,
      ),
      // A turn stores omitted `tools` as the non-null database default `[]`.
      // Only the companion marker distinguishes that inherited state from an
      // explicit empty override, so never let the array alone narrow a later
      // scheduled occurrence.
      tools: (latestStarted?.toolsProvided ? latestStarted.tools : session.tools) as ToolRef[],
      sandboxBackend: (latestStarted?.sandboxBackend ?? session.sandboxBackend) as SandboxBackend,
      sandboxOs: (latestStarted?.sandboxOs ?? session.sandboxOs) as SandboxOs,
      firstPartyMcpTools: session.firstPartyMcpTools as FirstPartyMcpToolName[],
      firstPartyMcpPermissions: (session.firstPartyMcpPermissions as Permission[] | null) ?? null,
      toolPolicy: session.toolPolicy,
      mcpServerIds: targetMcpServers.map((server) => server.id),
      effectiveMcpServerIds: targetMcpServers.map((server) => server.id),
      toolPolicyVersion: session.toolPolicyVersion,
      // Retired Variable Set fields stay in the accepted-snapshot schema until
      // the follow-up that drops the columns; new snapshots record none.
      variableSets: [],
      variableSetId: null,
      variableSetGeneration: null,
      rigId: session.rigId ?? null,
      rigVersionId: session.rigVersionId ?? null,
      rigDefaultVariableSets: [],
      maxNestedAgentDepthOverride: session.maxNestedAgentDepthOverride ?? null,
      effectiveMaxNestedAgentDepth: session.effectiveMaxNestedAgentDepth,
    };
  });
  if (execution) return execution;
  // Read again as the workspace: an Only me chat of someone else stays out of
  // reach until they share it, while a deleted chat has its own settlement.
  const hidden =
    authoritySubjectId != null &&
    (await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
      const [session] = await scopedDb
        .select({ visibility: schema.sessions.visibility })
        .from(schema.sessions)
        .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
        .limit(1);
      return session?.visibility === "user_private";
    }));
  if (hidden) throw new ScheduledTargetChatUnavailableError(`Session not found: ${sessionId}`);
  throw new Error(`Session not found: ${sessionId}`);
}

export function mapSessionTurnForExecution(
  row: typeof schema.sessionTurns.$inferSelect,
): SessionTurnForExecution {
  return {
    ...mapSessionTurn(row),
    mcpAccountBindings: parseAcceptedMcpAccountBindings(row.mcpAccountBindings),
    initiatingHumanSubjectId: row.initiatingHumanSubjectId ?? null,
    scheduledTaskRunId: row.scheduledTaskRunId ?? null,
    billingOrigin: storedBillingOrigin(row.billingOrigin),
    personalConnectionDelegations: parsedPersonalConnectionDelegations(
      row.personalConnectionDelegations,
      `session_turns:${row.workspaceId}:${row.sessionId}:${row.id}`,
    ),
    xaiProviderAccountAuthoritySnapshot: XaiProviderAccountAuthoritySnapshotV1.parse(
      row.xaiProviderAccountAuthoritySnapshot,
    ),
    claudeProviderAccountAuthoritySnapshot: ClaudeProviderAccountAuthoritySnapshotV1.parse(
      row.claudeProviderAccountAuthoritySnapshot,
    ),
    goalSnapshot: SessionGoalSnapshot.parse(row.goalSnapshot),
  };
}

export async function latestStartedSessionTurnRow(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<typeof schema.sessionTurns.$inferSelect | null> {
  const latest = latestStartedSessionTurnQuery(db, workspaceId, sessionId).as(
    "latest_started_turn",
  );
  const [row] = await db
    .select({ turn: schema.sessionTurns })
    .from(latest)
    .innerJoin(schema.sessionTurns, eq(schema.sessionTurns.id, latest.id));
  return row?.turn ?? null;
}
