import type {
  FirstPartyMcpToolName,
  Permission,
  ScheduledTask,
  SessionEvent,
  TurnInitiator,
  TurnInitiatorContext,
  XaiProviderAccountAuthoritySnapshotV1,
} from "@opengeni/contracts";
import { type SQL, and, eq, inArray, isNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import { getAcceptedSubscriptionTaskAuthority } from "../accepted-subscription-authority";
import { type Database, withWorkspaceRls } from "../database";
import {
  MEETING_SUMMARY_POLICY_ROLE,
  MEETING_SUMMARY_RECORDING_METADATA_KEY,
  MEETING_SUMMARY_SUBJECT_ID,
} from "../recordings/meeting-summary";
import { type PrivateSubjectId, ownPrivateSubject } from "../private-subject";
import type { LaterAnswers } from "../sent-together";
import type { TurnAttemptEventFenceResult } from "../session-attempt-fence";
import {
  type AgentSessionCreationActor,
  frozenSessionCreatorForInsert,
} from "../sessions/creation-input";
import type { FrozenTurnInitiator } from "../turn-initiator";
import { mapScheduledTask } from "./rows";

/**
 * Derive attempt state from the canonical events inserted in this same
 * transaction. They are on their way when it runs; whether they were stored is
 * read afterwards, and a failure rolls back what it did.
 */
export type SessionEventProjection = (
  tx: Database,
  fence: TurnAttemptEventFenceResult,
  events: SessionEvent[],
  later: LaterAnswers,
) => Promise<void>;

export const getScheduledTaskClaudeProviderAccountAuthoritySnapshot = (
  db: Database,
  workspaceId: string,
  taskId: string,
) => getAcceptedSubscriptionTaskAuthority(db, "claude", workspaceId, taskId);

/**
 * The creating session's access policy frozen onto an agent-created scheduled
 * task. Each key is null when the creating session projection did not expose
 * that fact at create time; a generated session then keeps its own default.
 */
export type ScheduledTaskCreatorSessionPolicy = {
  agentAccess: string | null;
  scopeSubjectId: string | null;
  memoryScope: string | null;
};

/**
 * Frozen creator boundary of a scheduled task (migration 0428). Every field is
 * null for an ordinary human/API-created task, which keeps the deployment default for
 * its generated sessions. An agent-created task stores its creating session's
 * explicit first-party selection (null follows defaults) and permission set
 * so a narrowed session cannot widen its permissions through a schedule.
 * A human/API creator may instead name the tools and permissions at create
 * (`agentConfig.firstPartyMcpTools` / `firstPartyMcpPermissions`), stored
 * here with a null session policy.
 * Its owner's explicit access refresh re-freezes tools and permissions within their grants;
 * the session policy and optional credential restriction never change after
 * create. A restriction alone does not select tools or permissions.
 */
export type ScheduledTaskCreatorPolicy = {
  firstPartyMcpTools: FirstPartyMcpToolName[] | null;
  firstPartyMcpPermissions: Permission[] | null;
  sessionPolicy: ScheduledTaskCreatorSessionPolicy | null;
  credentialRestriction?: "developer_setup";
};

/**
 * Trusted mutation seam: verify an exact agent attempt before deriving its
 * human. A creator-locked task matches only its own creator principal, and
 * never an agent attempt.
 */
export async function scheduledTaskMutationOwnerMatches(
  db: Database,
  input: {
    workspaceId: string;
    taskId: string;
    createdBy?: TurnInitiator;
    createdByContext?: TurnInitiatorContext;
    createdByActor?: AgentSessionCreationActor | null;
  },
): Promise<boolean> {
  return withWorkspaceRls(db, input.workspaceId, async (tx) => {
    const actor = await frozenSessionCreatorForInsert(tx, input);
    const [task] = await tx
      .select({
        owner: schema.scheduledTasks.ownerSubjectId,
        creatorLocked: schema.scheduledTasks.creatorLocked,
        creatorSubjectId: schema.scheduledTasks.createdBySubjectId,
      })
      .from(schema.scheduledTasks)
      .where(
        and(
          eq(schema.scheduledTasks.workspaceId, input.workspaceId),
          eq(schema.scheduledTasks.id, input.taskId),
        ),
      )
      .for("update")
      .limit(1);
    if (!task) return false;
    if (task.creatorLocked) {
      return !input.createdByActor && actor.initiator.subjectId === task.creatorSubjectId;
    }
    const subject =
      actor.initiatingHumanSubjectId ??
      (actor.initiator.kind === "subject" ? actor.initiator.subjectId : null);
    return task.owner === null || task.owner === subject;
  });
}

/**
 * Who a request about something with an audience comes from. `subjectId` is
 * the person: the human caller, or the human an agent attempt acts for; what
 * they own, may change and are limited to follows them. `privateSubject` is
 * whose Only me things the request may read: the same person, or null once an
 * agent goes on after they left. Both are null for keys and services, which
 * own nothing Only me.
 */
export type AudienceSubjects = {
  subjectId: string | null;
  privateSubject: PrivateSubjectId | null;
};

/** {@link AudienceSubjects} of a request, proven for an exact agent attempt. */
export async function scheduledTaskViewerSubject(
  db: Database,
  input: {
    workspaceId: string;
    createdBy?: TurnInitiator;
    createdByContext?: TurnInitiatorContext;
    createdByActor?: AgentSessionCreationActor | null;
  },
): Promise<AudienceSubjects> {
  return withWorkspaceRls(db, input.workspaceId, async (tx) => {
    const actor = await frozenSessionCreatorForInsert(tx, input, { privateSubject: true });
    const subject =
      actor.initiatingHumanSubjectId ??
      (actor.initiator.kind === "subject" ? actor.initiator.subjectId : null);
    if (!subject || subject.startsWith("api_key:"))
      return { subjectId: null, privateSubject: null };
    return {
      subjectId: subject,
      privateSubject: input.createdByActor
        ? (actor.privateSubject ?? null)
        : ownPrivateSubject(subject),
    };
  });
}

/**
 * The one meeting a built-in meeting-summary chat may read and write
 * (recordings.ts), or null for every other chat. Only an exact live attempt
 * of an Only me summary reads as its owner, the meeting's owner whom
 * `createSession` proved; a workspace summary reads as no one, so it sees
 * only shared meetings.
 */
export async function meetingSummarySessionScope(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    createdByActor?: AgentSessionCreationActor | null;
  },
): Promise<{ recordingId: string; ownerSubjectId: string | null } | null> {
  return withWorkspaceRls(db, input.workspaceId, async (tx) => {
    const [session] = await tx
      .select({
        createdByKind: schema.sessions.createdByKind,
        createdBySubjectId: schema.sessions.createdBySubjectId,
        policyRole: schema.sessions.policyRole,
        metadata: schema.sessions.metadata,
        visibility: schema.sessions.visibility,
        ownerSubjectId: schema.sessions.ownerSubjectId,
      })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.id, input.sessionId),
        ),
      )
      .limit(1);
    if (!session) return null;
    const recordingId = session.metadata[MEETING_SUMMARY_RECORDING_METADATA_KEY];
    if (
      session.createdByKind !== "service" ||
      session.createdBySubjectId !== MEETING_SUMMARY_SUBJECT_ID ||
      session.policyRole !== MEETING_SUMMARY_POLICY_ROLE ||
      typeof recordingId !== "string"
    ) {
      return null;
    }
    const exactAttempt = input.createdByActor?.sessionId === input.sessionId;
    if (exactAttempt) await frozenSessionCreatorForInsert(tx, input);
    return {
      recordingId,
      ownerSubjectId:
        exactAttempt && session.visibility === "user_private" ? session.ownerSubjectId : null,
    };
  });
}

/**
 * Lock the incident task definition inside the dispatch transaction. Account
 * authority belongs to the accepted occurrence, never the mutable task head.
 */
export async function requireScheduledTaskIncidentAuthorityInTransaction(
  tx: Database,
  input: { workspaceId: string; taskId: string },
): Promise<ScheduledTask> {
  const [row] = await tx
    .select()
    .from(schema.scheduledTasks)
    .where(
      and(
        eq(schema.scheduledTasks.workspaceId, input.workspaceId),
        eq(schema.scheduledTasks.id, input.taskId),
        isNull(schema.scheduledTasks.deletedAt),
      ),
    )
    .for("update")
    .limit(1);
  if (!row) throw new Error(`Scheduled task not found: ${input.taskId}`);
  return mapScheduledTask(row);
}

export async function getScheduledTaskXaiProviderAccountAuthoritySnapshot(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<XaiProviderAccountAuthoritySnapshotV1> {
  return getAcceptedSubscriptionTaskAuthority(db, "xai", workspaceId, taskId);
}

/**
 * The frozen creator boundary of a scheduled task. Read at fire time (and by
 * recovery of an already-admitted run, which is why a tombstoned task still
 * answers). The session policy column is written once at create and never
 * updated, so recovery re-reads it deterministically. The tools and
 * permissions change only through the owner's explicit access refresh, and an
 * admitted run never re-reads them: its accepted execution carries the
 * resolved tools and permissions. Null when the task has no row at all.
 */
export async function getScheduledTaskCreatorPolicy(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<ScheduledTaskCreatorPolicy | null> {
  return (await listScheduledTaskCreatorPolicies(db, workspaceId, [taskId])).get(taskId) ?? null;
}

/** Batch form of {@link getScheduledTaskCreatorPolicy}; tasks without a row are absent. */
export async function listScheduledTaskCreatorPolicies(
  db: Database,
  workspaceId: string,
  taskIds: readonly string[],
): Promise<Map<string, ScheduledTaskCreatorPolicy>> {
  if (taskIds.length === 0) return new Map();
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        id: schema.scheduledTasks.id,
        firstPartyMcpTools: schema.scheduledTasks.creatorFirstPartyMcpTools,
        firstPartyMcpPermissions: schema.scheduledTasks.creatorFirstPartyMcpPermissions,
        sessionPolicy: schema.scheduledTasks.creatorSessionPolicy,
      })
      .from(schema.scheduledTasks)
      .where(
        and(
          eq(schema.scheduledTasks.workspaceId, workspaceId),
          inArray(schema.scheduledTasks.id, [...new Set(taskIds)]),
        ),
      );
    return new Map(rows.map((row) => [row.id, scheduledTaskCreatorPolicyFromRow(row)]));
  });
}

/** Additive JSON on the existing write-once creator column; no new storage seam. */
export function scheduledTaskCreatorSessionPolicyForInsert(
  policy: ScheduledTaskCreatorPolicy | null | undefined,
): ScheduledTaskCreatorSessionPolicy | SQL | null {
  if (policy?.credentialRestriction === undefined) return policy?.sessionPolicy ?? null;
  if (policy.credentialRestriction !== "developer_setup") {
    throw new Error("Malformed scheduled task credential restriction");
  }
  // The Drizzle column's original type describes the three legacy session
  // fields. Serialize the additive JSON explicitly, including restriction-only
  // snapshots without manufacturing a session policy or changing defaults.
  return sql`${JSON.stringify({
    ...policy.sessionPolicy,
    credentialRestriction: policy.credentialRestriction,
  })}::jsonb`;
}

function scheduledTaskCreatorPolicyFromRow(row: {
  firstPartyMcpTools: FirstPartyMcpToolName[] | null;
  firstPartyMcpPermissions: Permission[] | null;
  sessionPolicy: {
    agentAccess?: string | null;
    scopeSubjectId?: string | null;
    memoryScope?: string | null;
    credentialRestriction?: unknown;
  } | null;
}): ScheduledTaskCreatorPolicy {
  const hasRestriction = Boolean(
    row.sessionPolicy && Object.hasOwn(row.sessionPolicy, "credentialRestriction"),
  );
  if (hasRestriction && row.sessionPolicy?.credentialRestriction !== "developer_setup") {
    throw new Error("Malformed scheduled task credential restriction");
  }
  const restrictionOnly =
    hasRestriction &&
    !["agentAccess", "scopeSubjectId", "memoryScope"].some((key) =>
      Object.hasOwn(row.sessionPolicy!, key),
    );
  return {
    firstPartyMcpTools: row.firstPartyMcpTools ? [...row.firstPartyMcpTools] : null,
    firstPartyMcpPermissions: row.firstPartyMcpPermissions
      ? [...row.firstPartyMcpPermissions]
      : null,
    ...(hasRestriction ? { credentialRestriction: "developer_setup" as const } : {}),
    sessionPolicy:
      row.sessionPolicy && !restrictionOnly
        ? {
            agentAccess: row.sessionPolicy.agentAccess ?? null,
            scopeSubjectId: row.sessionPolicy.scopeSubjectId ?? null,
            memoryScope:
              row.sessionPolicy.memoryScope === "session"
                ? "off"
                : (row.sessionPolicy.memoryScope ?? null),
          }
        : null,
  };
}

export async function setScheduledTaskAuthorityRlsContext(
  tx: Database,
  frozen: FrozenTurnInitiator,
): Promise<void> {
  const subjectId = frozen.initiator.subjectId.trim();
  if (!subjectId) throw new Error("scheduled task authority writer has no subject");
  // frozenSessionCreatorForInsert verified the agent attempt before reading
  // this separate causal-human field. Keep service audit attribution intact;
  // never substitute the session creator or parse a caller's provenance JSON.
  const causalHumanSubjectId =
    frozen.initiatingHumanSubjectId ?? (frozen.initiator.kind === "subject" ? subjectId : "");
  await tx.execute(sql`select
    set_config('opengeni.subject_id', ${subjectId}, true),
    set_config(
      'opengeni.initiating_human_subject_id',
      ${causalHumanSubjectId},
      true
    )`);
}
