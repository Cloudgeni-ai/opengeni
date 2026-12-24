import {
  type FirstPartyMcpToolName,
  type LatencyMode,
  type Permission,
  type ReasoningEffort,
  ResolvedAgentConfig,
  type ResourceRef,
  SESSION_LINKS_MAX,
  type SandboxBackend,
  type SandboxOs,
  type Session,
  type SessionAvatar,
  SessionAvatar as SessionAvatarSchema,
  type SessionLink,
  SessionLink as SessionLinkSchema,
  SessionLinkList as SessionLinkListSchema,
  type SessionMcpServerMetadata,
  type SessionStatus,
  type SessionTenancyPublicProjection,
  type SessionToolPolicy,
  StoredSessionSkills,
  type ToolRef,
  bundledSkillSelectionFromMetadata,
  cleanStoredSessionTitle,
  parseSessionRemovedRepositories,
  resolveSessionUnattended,
  sessionMetadataUnattended,
  sessionVisibilityToPublic,
  withSessionUnattendedMetadata,
} from "@opengeni/contracts";
import { type SQL, and, eq, getTableColumns, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { fromPostgresLosslessText } from "../lossless-json";
import { readOrgAgentKeysInTransaction } from "../organization-agent-runtime";
import { projectSessionAdmissionBlock } from "../session-admission-block";
import { sessionRetentionFromRow } from "../session-archive";
import { type WorkspaceControlRow } from "../session-control/types";
import { evaluateSessionControls } from "../session-control/effective-control";
import { serializeEffectiveSessionControl } from "../session-control/discovery-control";
import { withEffectiveSessionPolicy } from "../session-execution-policy";
import { requireSessionSkills, sessionSkillsColumn } from "../session-skill-sets";
import { anyOf } from "../sql-arrays";
import { getSubscriptionCoreCodexCurrentSelections } from "../subscriptions/session-selections";
import { initiatorFromStorage } from "../turn-initiator";
import {
  sessionAgentAccessFromRow,
  sessionEndUserFromRow,
  sessionMemoryScopeFromRow,
} from "./authorization";
import type { NestedAgentDepthPolicySource } from "./creation-input";
import { withCurrentSessionInputWait } from "./input-wait-state";
import type { SessionRow, SessionRowWithSkills, SessionSkillsRead } from "./row-types";
import { sessionIdsWithHandledFailure, sessionIdsWithQuestionsWithAgent } from "./tree-stats";

/**
 * Read a stored agent configuration. A value this release cannot parse (for
 * example written by a newer release after a rollback) projects as null.
 */
export function parseStoredSessionAgentConfig(value: unknown): ResolvedAgentConfig | null {
  if (value === null || value === undefined) return null;
  const parsed = ResolvedAgentConfig.safeParse(value);
  return parsed.success ? parsed.data : null;
}

type SessionPinRow = Pick<
  typeof schema.sessionPins.$inferSelect,
  | "pinned"
  | "pinnedAt"
  | "version"
  | "acknowledgedSequence"
  | "manuallyUnreadThrough"
  | "activelyWorking"
  | "attentionVersion"
  | "archived"
  | "archivedAt"
  | "archiveVersion"
>;

export function mapSessionPin(
  row: SessionPinRow | null | undefined,
): Pick<Session, "pinned" | "pinnedAt" | "pinVersion"> {
  return row
    ? {
        pinned: row.pinned,
        pinnedAt: row.pinnedAt?.toISOString() ?? null,
        pinVersion: Number(row.version),
      }
    : { pinned: false, pinnedAt: null, pinVersion: 0 };
}

/**
 * Every `sessions` row column plus the Skill folders, for readers that return
 * a complete `Session` and must read both in one statement. Every other reader
 * selects the row without them; see `schema.sessionSkillColumns`.
 */
export const sessionRowWithSkillsColumns = {
  ...getTableColumns(schema.sessions),
  skills: sessionSkillsColumn,
};

/**
 * The columns of a complete-Session read. Without the Skill folders, SQL
 * substitutes an empty set before transfer, so mapping is unchanged and the
 * stored folders are never detoasted; `omitSessionSkills` then removes the key.
 */
export function sessionReadColumns(skills: SessionSkillsRead) {
  return skills === "read"
    ? sessionRowWithSkillsColumns
    : {
        ...getTableColumns(schema.sessions),
        skills: sql<SessionRowWithSkills["skills"]>`'[]'::jsonb`,
      };
}

export function omitSessionSkills<S extends Session>(session: S): Omit<S, "skills"> {
  const { skills: _unread, ...rest } = session;
  return rest;
}

/**
 * The Skill folders of sessions whose rows the caller already holds locked, so
 * they match the rows it read without them. Unlocked readers of a complete
 * Session select `sessionRowWithSkillsColumns` in one statement instead.
 */
export async function readSessionSkills(
  db: Database,
  workspaceId: string,
  sessionIds: readonly string[],
): Promise<Map<string, unknown[]>> {
  if (sessionIds.length === 0) return new Map();
  const rows = await db
    .select({ id: schema.sessionSkillColumns.id, skills: sessionSkillsColumn })
    .from(schema.sessionSkillColumns)
    .where(
      and(
        eq(schema.sessionSkillColumns.workspaceId, workspaceId),
        anyOf(schema.sessionSkillColumns.id, [...new Set(sessionIds)]),
      ),
    );
  return new Map(rows.map((row) => [row.id, requireSessionSkills(row.id, row.skills)]));
}

type SessionEventCursor = Pick<
  typeof schema.sessionEventCursors.$inferSelect,
  "accountId" | "workspaceId" | "sessionId" | "lastSequence" | "activityAt" | "activityXid"
> & { meaningfulSequence: number };

/** The event cursors of these sessions, by session. */
export async function readSessionEventCursors(
  db: Database,
  workspaceId: string,
  sessionIds: readonly string[],
): Promise<Map<string, SessionEventCursor>> {
  const cursors = await db
    .select({
      accountId: schema.sessionEventCursors.accountId,
      workspaceId: schema.sessionEventCursors.workspaceId,
      sessionId: schema.sessionEventCursors.sessionId,
      lastSequence: schema.sessionEventCursors.lastSequence,
      meaningfulSequence: schema.sessionEventCursors.lastMeaningfulSequence,
      activityAt: schema.sessionEventCursors.activityAt,
      activityXid: schema.sessionEventCursors.activityXid,
    })
    .from(schema.sessionEventCursors)
    .where(
      and(
        eq(schema.sessionEventCursors.workspaceId, workspaceId),
        anyOf(schema.sessionEventCursors.sessionId, sessionIds),
      ),
    );
  return new Map(cursors.map((cursor) => [cursor.sessionId, cursor]));
}

/** A session row with the sequence and activity its cursor records. */
export function sessionRowAtCursor<Row extends Omit<SessionRow, "lastSequence">>(
  row: Row,
  cursors: ReadonlyMap<string, SessionEventCursor>,
): Row & { lastSequence: number; meaningfulSequence: number } {
  const cursor = cursors.get(row.id);
  if (!cursor || cursor.accountId !== row.accountId || cursor.workspaceId !== row.workspaceId) {
    throw new Error(`Session event cursor invariant failed for session ${row.id}`);
  }
  return {
    ...row,
    ...sessionActivityFromEventCursor(cursor, row),
    lastSequence: cursor.lastSequence,
    meaningfulSequence: cursor.meaningfulSequence,
  };
}

/**
 * Public sequence remains cursor-authoritative. Attention has its own derived
 * meaningful frontier; raw deltas and housekeeping must not create unread dots.
 * The cursor allocates every event sequence: the insert trigger refuses an
 * insert that does not exactly continue it and advances it in the same
 * statement, so it is never behind the session's newest event and a read
 * needs no probe of session_events (which would also make every session read
 * wait on that table's locks).
 * Activity (updatedAt, activityXid) is cursor-authoritative too (1878).
 */
export async function canonicalSessionRowsFromEventCursors<
  Row extends Omit<SessionRow, "lastSequence">,
>(
  db: Database,
  workspaceId: string,
  rows: readonly Row[],
  includeEffectivePolicy = true,
): Promise<Array<Row & { lastSequence: number; meaningfulSequence: number }>> {
  if (rows.length === 0) return [];
  const sessionIds = [...new Set(rows.map((row) => row.id))];
  // One statement each, none needing another's rows.
  const [cursors, handledFailures, questionsWithAgent] = await Promise.all([
    readSessionEventCursors(db, workspaceId, sessionIds),
    sessionIdsWithHandledFailure(db, workspaceId, rows),
    sessionIdsWithQuestionsWithAgent(db, workspaceId, rows),
  ]);
  const active = rows.map((row) => sessionRowAtCursor(row, cursors));
  const canonical = (await withCurrentSessionInputWait(db, workspaceId, active)).map((row) => {
    return {
      ...row,
      ...(handledFailures.has(row.id) ? { failureHandled: true } : {}),
      ...(questionsWithAgent.has(row.id) ? { questionWithAgent: true } : {}),
    };
  });
  return includeEffectivePolicy
    ? withEffectiveSessionPolicy(db, workspaceId, canonical)
    : canonical;
}

/**
 * The session's activity as its event cursor records it (1878). Event appends
 * stamp the cursor, and a sessions trigger copies every other activity change,
 * so the cursor is never behind sessions.updated_at; the session row is the
 * fallback only for a cursor written by a release before 1878.
 */
export function sessionActivityFromEventCursor(
  cursor: { activityAt: Date | null; activityXid: string | null },
  session: { updatedAt: Date; activityXid: string },
): { updatedAt: Date; activityXid: string } {
  return cursor.activityAt && cursor.activityXid
    ? { updatedAt: cursor.activityAt, activityXid: cursor.activityXid }
    : { updatedAt: session.updatedAt, activityXid: session.activityXid };
}

export function mapSessionAttention(
  session: Pick<SessionRow, "lastSequence" | "meaningfulSequence">,
  row: SessionPinRow | null | undefined,
): Pick<Session, "unread" | "activelyWorking" | "attentionVersion"> {
  return row
    ? {
        unread:
          row.manuallyUnreadThrough != null ||
          (session.meaningfulSequence ?? session.lastSequence) > row.acknowledgedSequence,
        activelyWorking: row.activelyWorking,
        attentionVersion: Number(row.attentionVersion),
      }
    : {
        // An absent personal row means this subject has never acknowledged a
        // completion. Existing and newly discovered finished work therefore
        // remains visible until the member explicitly marks it read.
        unread: (session.meaningfulSequence ?? session.lastSequence) > 0,
        activelyWorking: false,
        attentionVersion: 0,
      };
}

/**
 * Whether a session row is archived for everyone: archived through the chat's
 * Archive action (or since migration 1213 by the idle archiver), or stored by
 * the idle archiver before archived_at existed.
 */
export function sessionArchivedSql(alias: SQL): SQL {
  return sql`(${alias}.archived_at is not null or ${alias}.content_archive_state is not null)`;
}

/** When a session row was archived, by {@link sessionArchivedSql}'s rule. */
export function sessionArchivedAtSql(alias: SQL): SQL {
  return sql`coalesce(${alias}.archived_at, ${alias}.content_archived_at, ${alias}.content_archive_started_at)`;
}

/**
 * The archive fields a session row does not carry itself: the version of the
 * retired personal archive (kept for clients that still send it) and, from a
 * list page, the exact archive time of its keyset. `archived` and `archivedAt`
 * come from the session row (see mapSession).
 */
export function mapSessionArchive(
  row: SessionPinRow | null | undefined,
): Pick<Session, "archiveVersion"> & Partial<Pick<Session, "archivedAt">> {
  return { archiveVersion: row ? Number(row.archiveVersion) : 0 };
}

/** A session row's archive fields, for everyone (migration 1213). */
export function sessionRowArchive(
  row: Pick<
    typeof schema.sessions.$inferSelect,
    "archivedAt" | "contentArchiveState" | "contentArchivedAt" | "contentArchiveStartedAt"
  >,
): Pick<Session, "archived" | "archivedAt"> {
  const archivedAt = row.archivedAt ?? row.contentArchivedAt ?? row.contentArchiveStartedAt;
  return {
    archived: row.archivedAt !== null || row.contentArchiveState !== null,
    archivedAt: archivedAt?.toISOString() ?? null,
  };
}

/** A stored avatar, or null for one this version cannot read. */
export function storedSessionAvatar(value: unknown): SessionAvatar | null {
  if (value === null || value === undefined) return null;
  const parsed = SessionAvatarSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** A stored link list, or empty when absent or unreadable. */
export function storedSessionLinks(value: unknown): SessionLink[] {
  const parsed = SessionLinkListSchema.safeParse(value ?? []);
  if (parsed.success) return parsed.data;
  // Keep every valid link: one bad entry must not empty the list on the next write.
  if (!Array.isArray(value)) return [];
  return value
    .flatMap((entry) => {
      const link = SessionLinkSchema.safeParse(entry);
      return link.success ? [link.data] : [];
    })
    .slice(0, SESSION_LINKS_MAX);
}

export function sessionSubject(workspaceId: string, sessionId: string): string {
  return `workspaces.${workspaceId}.sessions.${sessionId}.events`;
}

export async function sessionControlProjections(
  db: Database,
  workspaceId: string,
  sessionIds: string[],
  workspaceControl?: WorkspaceControlRow,
): Promise<Map<string, Session["effectiveControl"]>> {
  // Read projections (GET session, session lists) are not control writers.
  // Like discovery, they read the control row without joining the writer lock
  // graph: a projection that took FOR SHARE would queue behind a waiting Pause
  // under the fair control prefix and would let a burst of reads delay it,
  // while buying no consistency the separate session-row statement has.
  // Writers that already hold the prefix pass their locked row through.
  const controls = await evaluateSessionControls(db, workspaceId, sessionIds, {
    ...(workspaceControl ? { workspaceControl } : { lock: "none" as const }),
  });
  return new Map(
    [...controls].map(([sessionId, control]) => [
      sessionId,
      serializeEffectiveSessionControl(control),
    ]),
  );
}

/**
 * `Session.orgAgent` for a chat that runs an organization agent version, and
 * undefined for any other. It changes a setting of the transaction while it
 * reads, so no other read may be under way there.
 */
export async function sessionOrgAgentProjection(
  db: Database,
  row: Pick<
    typeof schema.sessions.$inferSelect,
    "accountId" | "workspaceId" | "agentId" | "agentVersion" | "agentOverrides"
  >,
): Promise<Session["orgAgent"] | undefined> {
  if (row.agentVersion == null || !row.agentId) return undefined;
  const agentId = row.agentId;
  const keys = await withRlsContext(
    db,
    { accountId: row.accountId, workspaceId: row.workspaceId },
    (tx) => readOrgAgentKeysInTransaction(tx, row.accountId, [agentId]),
  ).catch(() => new Map<string, { key: string; name: string }>());
  const identity = keys.get(agentId);
  if (!identity) return null;
  return {
    id: agentId,
    key: identity.key,
    name: identity.name,
    version: Number(row.agentVersion),
    overrides:
      row.agentOverrides && typeof row.agentOverrides === "object" ? row.agentOverrides : null,
  };
}

export async function mapSessionWithControl(
  db: Database,
  row: SessionRowWithSkills,
  mcpServers: SessionMcpServerMetadata[] = [],
  pin: Pick<Session, "pinned" | "pinnedAt" | "pinVersion"> = mapSessionPin(null),
  attention: Pick<Session, "unread" | "activelyWorking" | "attentionVersion"> = {
    unread: false,
    activelyWorking: false,
    attentionVersion: 0,
  },
  archive: ReturnType<typeof mapSessionArchive> = mapSessionArchive(null),
  workspaceControl?: WorkspaceControlRow,
  tenancyViewer?: { subjectId: string },
): Promise<Session> {
  const controls = await sessionControlProjections(db, row.workspaceId, [row.id], workspaceControl);
  const control = controls.get(row.id);
  if (!control) throw new Error(`Effective control missing for session ${row.id}`);
  const [effective] = await withEffectiveSessionPolicy(
    db,
    row.workspaceId,
    await withCurrentSessionInputWait(db, row.workspaceId, [row]),
  );
  const mapped = mapSession(
    effective!,
    control,
    mcpServers,
    pin,
    attention,
    archive,
    tenancyViewer,
  );
  const orgAgent = await sessionOrgAgentProjection(db, row);
  const dispatchWait = control.state === "active" ? await readSessionDispatchWait(db, row) : null;
  const codexCurrentSelection = await sessionCodexSelection(
    db,
    row,
    getSubscriptionCoreCodexCurrentSelections,
  );
  return withSessionFacts(mapped, { codexCurrentSelection, dispatchWait, orgAgent });
}

export type SessionFacts = Pick<Session, "codexCurrentSelection" | "dispatchWait"> & {
  /** Undefined for a chat that runs no organization agent. */
  orgAgent: Session["orgAgent"] | undefined;
};

/** Always in this order, so serialized sessions keep their bytes. */
export function withSessionFacts(session: Session, facts: SessionFacts): Session {
  session.codexCurrentSelection = facts.codexCurrentSelection;
  session.dispatchWait = facts.dispatchWait;
  if (facts.orgAgent !== undefined) session.orgAgent = facts.orgAgent;
  return session;
}

/**
 * Whether a queued chat's worker has been called. Counts only while its control
 * is active. Read only the existing delivery ledger: neither a claimed wake nor
 * a Temporal acknowledgement proves that a worker has admitted a turn.
 */
export async function readSessionDispatchWait(
  db: Database,
  row: Pick<SessionRow, "id" | "workspaceId" | "status" | "activeTurnId">,
): Promise<Session["dispatchWait"]> {
  if (row.status !== "queued" || row.activeTurnId !== null) return null;
  const [wake] = await db
    .select({
      wakeRevision: schema.sessionWorkflowWakeOutbox.wakeRevision,
      deliveredRevision: schema.sessionWorkflowWakeOutbox.deliveredRevision,
      attempts: schema.sessionWorkflowWakeOutbox.attempts,
      nextAttemptAt: schema.sessionWorkflowWakeOutbox.nextAttemptAt,
      lastError: schema.sessionWorkflowWakeOutbox.lastError,
    })
    .from(schema.sessionWorkflowWakeOutbox)
    .where(
      and(
        eq(schema.sessionWorkflowWakeOutbox.workspaceId, row.workspaceId),
        eq(schema.sessionWorkflowWakeOutbox.sessionId, row.id),
      ),
    )
    .limit(1);
  const pending = wake && wake.wakeRevision > wake.deliveredRevision;
  return {
    state: pending ? "pending" : wake ? "acknowledged" : "unavailable",
    attempts: pending ? wake.attempts : 0,
    nextAttemptAt: pending ? wake.nextAttemptAt.toISOString() : null,
    lastError: pending ? wake.lastError : null,
  };
}

/** A selection belongs to the active turn; without one there is none to read. */
export async function sessionCodexSelection(
  db: Database,
  row: Pick<SessionRow, "id" | "accountId" | "workspaceId" | "activeTurnId">,
  read: typeof getSubscriptionCoreCodexCurrentSelections,
): Promise<Session["codexCurrentSelection"]> {
  if (!row.activeTurnId) return null;
  const { accountId, workspaceId } = row;
  const selections = await read(db, { accountId, workspaceId, sessionIds: [row.id] });
  return selections.get(row.id) ?? null;
}

function mapSessionTenancy(
  row: typeof schema.sessions.$inferSelect,
  subjectId: string,
): SessionTenancyPublicProjection {
  const hasFork = row.forkedFromSessionId !== null;
  if (
    hasFork !==
    (row.forkedFromVisibility !== null &&
      row.forkedFromAuthorityEpoch !== null &&
      row.forkedAt !== null)
  ) {
    throw new Error(`Session fork provenance is incomplete: ${row.id}`);
  }
  return {
    visibility: sessionVisibilityToPublic(row.visibility as "user_private" | "workspace_shared"),
    authorityEpoch: Number(row.authorityEpoch),
    ownedByCurrentUser: row.ownerSubjectId === subjectId,
    fork: hasFork
      ? {
          sourceVisibility: sessionVisibilityToPublic(
            row.forkedFromVisibility as "user_private" | "workspace_shared",
          ),
          sourceAuthorityEpoch: Number(row.forkedFromAuthorityEpoch),
          forkedAt: row.forkedAt!.toISOString(),
        }
      : null,
  };
}

type MapSessionDecorations = [
  effectiveControl: Session["effectiveControl"],
  mcpServers?: SessionMcpServerMetadata[],
  pin?: Pick<Session, "pinned" | "pinnedAt" | "pinVersion">,
  attention?: Pick<Session, "unread" | "activelyWorking" | "attentionVersion">,
  archive?: ReturnType<typeof mapSessionArchive>,
  tenancyViewer?: { subjectId: string },
];

export function mapSession(
  row: SessionRowWithSkills,
  ...decorations: MapSessionDecorations
): Session {
  // mapSessionFields sets `skills` whenever it is given them.
  return mapSessionFields(
    row,
    StoredSessionSkills.parse(requireSessionSkills(row.id, row.skills)),
    ...decorations,
  ) as Session;
}

/**
 * A session's configuration without its Skill folders, for internal callers
 * that never use them and read the row without them.
 */
export function mapSessionWithoutSkills(
  row: SessionRow,
  ...decorations: MapSessionDecorations
): Omit<Session, "skills"> {
  return mapSessionFields(row, undefined, ...decorations);
}

function mapSessionFields(
  row: SessionRow,
  skills: Session["skills"] | undefined,
  effectiveControl: Session["effectiveControl"],
  mcpServers: SessionMcpServerMetadata[] = [],
  pin: Pick<Session, "pinned" | "pinnedAt" | "pinVersion"> = mapSessionPin(null),
  attention: Pick<Session, "unread" | "activelyWorking" | "attentionVersion"> = {
    unread: false,
    activelyWorking: false,
    attentionVersion: 0,
  },
  archive: ReturnType<typeof mapSessionArchive> = mapSessionArchive(null),
  tenancyViewer?: { subjectId: string },
): Omit<Session, "skills"> & Partial<Pick<Session, "skills">> {
  const bundledSkillIds = bundledSkillSelectionFromMetadata(row.metadata);
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    status: row.status as SessionStatus,
    ...(row.importedArchiveImportId && row.importedArchiveImportedAt
      ? {
          importedArchive: {
            importId: row.importedArchiveImportId,
            importedAt: row.importedArchiveImportedAt.toISOString(),
            readOnly: true as const,
          },
        }
      : {}),
    retention: sessionRetentionFromRow(row),
    unattended: resolveSessionUnattended({
      setting: row.unattendedSetting ?? null,
      createdUnattended: sessionMetadataUnattended(row.metadata),
      forked: row.forkedFromSessionId !== null,
    }),
    admissionBlock: projectSessionAdmissionBlock(row.admissionBlock),
    initialMessage: fromPostgresLosslessText(row.initialMessage, row.initialMessageCodecVersion),
    title: cleanStoredSessionTitle(row.title, row.titleSource),
    titleSource: (row.titleSource as "user" | "agent" | null) ?? null,
    description: row.description ?? null,
    avatar: storedSessionAvatar(row.avatar),
    // A workspace agent only: an organization agent chat reports `orgAgent`.
    agentId: row.agentVersion == null ? (row.agentId ?? null) : null,
    instructions: row.instructions ?? null,
    policyRole: row.policyRole ?? null,
    agentAccess: sessionAgentAccessFromRow(row),
    scopeSubjectId: sessionEndUserFromRow(row),
    memoryScope: sessionMemoryScopeFromRow(row),
    resources: row.resources as ResourceRef[],
    ...sessionRemovedRepositoriesProjection(row.removedRepositories),
    // Same key position as always, so serialized sessions keep their bytes.
    ...(skills !== undefined ? { skills } : {}),
    ...(bundledSkillIds !== undefined ? { bundledSkillIds } : {}),
    tools: row.tools as ToolRef[],
    toolPolicy: row.toolPolicy as SessionToolPolicy,
    toolPolicyVersion: Number(row.toolPolicyVersion),
    mcpApprovalPolicies: row.mcpApprovalPolicies,
    // A person makes a fork to continue the work, so a fork reads as attended
    // even though the fork routine copies the source row's metadata.
    // Otherwise a chat that started unattended through its setting carries the
    // same frozen marker as the create option, so everything that follows how
    // the chat started reads one place.
    metadata: row.forkedFromSessionId
      ? withSessionUnattendedMetadata(row.metadata, false)
      : row.startedUnattended === true
        ? withSessionUnattendedMetadata(row.metadata, true)
        : row.metadata,
    ...(tenancyViewer ? { tenancy: mapSessionTenancy(row, tenancyViewer.subjectId) } : {}),
    createdBy: initiatorFromStorage(
      row.createdByKind,
      row.createdBySubjectId,
      row.createdByContext ?? {},
    ),
    createdByContext: row.createdByContext ?? {},
    model: row.model,
    reasoningEffort: row.reasoningEffort as ReasoningEffort,
    latencyMode: row.latencyMode as LatencyMode,
    sandboxBackend: row.sandboxBackend as SandboxBackend,
    sandboxOs: row.sandboxOs as SandboxOs,
    ...(row.sandboxSize === "large" ? { sandboxSize: "large" as const } : {}),
    sandboxGroupId: row.sandboxGroupId,
    // The first-class swappable-sandbox pointer (M2). null == use the group
    // sandbox; active_epoch is the swap fence. Defensive Number() coercion keeps
    // the fence exact even if the column type ever drifts (the lease-epoch lesson).
    activeSandboxId: row.activeSandboxId ?? null,
    activeEpoch: Number(row.activeEpoch),
    workingDir: row.workingDir ?? null,
    // The rig + frozen rig version the session rides (M3). Both null for a
    // rig-less session; frozen at create so a later promote never moves them.
    rigId: row.rigId ?? null,
    rigVersionId: row.rigVersionId ?? null,
    channelId: row.channelId ?? null,
    firstPartyMcpPermissions: (row.firstPartyMcpPermissions as Permission[] | null) ?? null,
    firstPartyMcpTools: row.firstPartyMcpTools as FirstPartyMcpToolName[],
    mcpServers,
    parentSessionId: row.parentSessionId ?? null,
    rootSessionId: row.rootSessionId,
    ...(row.failureHandled ? { failureHandled: true } : {}),
    ...(row.questionWithAgent ? { questionWithAgent: true } : {}),
    nestedAgentDepth: row.nestedAgentDepth,
    maxNestedAgentDepthOverride: row.maxNestedAgentDepthOverride ?? null,
    effectiveMaxNestedAgentDepth: row.effectiveMaxNestedAgentDepth,
    nestedAgentDepthPolicySource: row.nestedAgentDepthPolicySource as NestedAgentDepthPolicySource,
    nestedAgentDepthPolicySessionId: row.nestedAgentDepthPolicySessionId ?? null,
    createIdempotencyKey: row.createIdempotencyKey ?? null,
    temporalWorkflowId: row.temporalWorkflowId,
    activeTurnId: row.activeTurnId,
    lastInputTokens: row.lastInputTokens ?? null,
    queueVersion: row.queueVersion,
    queueHeadPosition: Number(row.queueHeadPosition),
    queueTailPosition: Number(row.queueTailPosition),
    effectiveControl,
    inputWait: effectiveControl.state === "active" ? (row.currentInputWait ?? null) : null,
    ...(row.currentWaitingOn ? { waitingOn: row.currentWaitingOn } : {}),
    lastSequence: row.lastSequence,
    // Public adapters project these from subscription-core bindings and leases,
    // never the frozen columns of the retired allocator.
    codexPinnedCredentialId: null,
    codexLastCredentialId: null,
    codexCompactionMode:
      row.codexCompactionMode === "remote_v2" || row.codexCompactionMode === "portable"
        ? row.codexCompactionMode
        : "portable",
    codeSearchEnabled: row.codeSearchEnabled === true,
    agent: parseStoredSessionAgentConfig(row.agentConfig),
    ...pin,
    ...attention,
    ...sessionRowArchive(row),
    ...archive,
    // Only while a connection card waits, so other sessions keep their bytes.
    ...(row.awaitingConnectionSince
      ? { awaitingConnectionSince: new Date(row.awaitingConnectionSince).toISOString() }
      : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Present only when the session has removal records, so other sessions read unchanged. */
function sessionRemovedRepositoriesProjection(
  value: unknown,
): Pick<Session, "removedRepositories"> {
  const removedRepositories = parseSessionRemovedRepositories(value);
  return removedRepositories.length > 0 ? { removedRepositories } : {};
}
