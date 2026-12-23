import {
  WorkspaceLearningMode,
  canonicalizeWorkspaceLearningSourceOverrides,
  type WorkspaceLearningPolicyActivationEvent,
  type WorkspaceLearningPolicyActivationType,
  type WorkspaceLearningPolicyHead,
  type WorkspaceLearningPolicyRevision,
} from "@opengeni/contracts";
import { asc, desc, eq } from "drizzle-orm";
import type { Database } from "./database";
import { withRlsContext } from "./database";
import * as schema from "./schema";

export class WorkspaceLearningPolicyConflictError extends Error {
  readonly name = "WorkspaceLearningPolicyConflictError";
  readonly code = "WORKSPACE_LEARNING_POLICY_CONFLICT";

  constructor(readonly currentHead: WorkspaceLearningPolicyHead | null) {
    super("The active workspace learning policy changed in another request");
  }
}

export class WorkspaceLearningPolicyOperationReuseError extends Error {
  readonly name = "WorkspaceLearningPolicyOperationReuseError";
  readonly code = "WORKSPACE_LEARNING_POLICY_OPERATION_REUSED";

  constructor() {
    super("The workspace learning-policy operation id was already used for another request");
  }
}

export class WorkspaceLearningPolicyNotFoundError extends Error {
  readonly name = "WorkspaceLearningPolicyNotFoundError";

  constructor(message = "Workspace learning-policy revision was not found") {
    super(message);
  }
}

export class WorkspaceLearningPolicyInvalidOperationError extends Error {
  readonly name = "WorkspaceLearningPolicyInvalidOperationError";
}

export class WorkspaceLearningPolicyAuthorityError extends Error {
  readonly name = "WorkspaceLearningPolicyAuthorityError";
}

type RevisionRow = typeof schema.workspaceLearningPolicyRevisions.$inferSelect;
type HeadRow = typeof schema.workspaceLearningPolicyHeads.$inferSelect;
type EventRow = typeof schema.workspaceLearningPolicyActivationEvents.$inferSelect;
function iso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function revisionIdentity(row: RevisionRow) {
  return { id: row.id, revision: row.revision, policyHash: row.policyHash };
}

function revisionFromRow(row: RevisionRow): WorkspaceLearningPolicyRevision {
  return {
    ...revisionIdentity(row),
    operationId: row.operationId,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    workspaceMode: WorkspaceLearningMode.parse(row.workspaceMode),
    sourceOverrides: canonicalizeWorkspaceLearningSourceOverrides(row.sourceOverrides),
    supersedesRevisionId: row.supersedesRevisionId,
    createdBySubjectId: row.createdBySubjectId,
    createdAt: iso(row.createdAt),
  };
}

function headFromRow(row: HeadRow): WorkspaceLearningPolicyHead {
  return {
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    revisionId: row.revisionId,
    revision: row.revision,
    policyHash: row.policyHash,
    activationVersion: row.activationVersion,
    activatedAt: iso(row.activatedAt),
  };
}

function eventFromRow(row: EventRow): WorkspaceLearningPolicyActivationEvent {
  return {
    id: row.id,
    operationId: row.operationId,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    type: row.type as WorkspaceLearningPolicyActivationType,
    activationVersion: row.activationVersion,
    oldRevision:
      row.oldRevisionId === null
        ? null
        : {
            id: row.oldRevisionId,
            revision: row.oldRevision!,
            policyHash: row.oldPolicyHash!,
          },
    newRevision: {
      id: row.newRevisionId,
      revision: row.newRevision,
      policyHash: row.newPolicyHash,
    },
    actorSubjectId: row.actorSubjectId,
    reason: row.reason,
    createdAt: iso(row.createdAt),
  };
}

export async function listWorkspaceLearningPolicyHistory(
  db: Database,
  input: { accountId: string; workspaceId: string; limit?: number },
): Promise<{
  head: WorkspaceLearningPolicyHead | null;
  revisions: WorkspaceLearningPolicyRevision[];
  events: WorkspaceLearningPolicyActivationEvent[];
  truncated: boolean;
}> {
  const limit = Math.max(1, Math.min(input.limit ?? 50, 100));
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [heads, revisions, events] = await Promise.all([
        scopedDb
          .select()
          .from(schema.workspaceLearningPolicyHeads)
          .where(eq(schema.workspaceLearningPolicyHeads.workspaceId, input.workspaceId))
          .limit(1),
        scopedDb
          .select()
          .from(schema.workspaceLearningPolicyRevisions)
          .where(eq(schema.workspaceLearningPolicyRevisions.workspaceId, input.workspaceId))
          .orderBy(desc(schema.workspaceLearningPolicyRevisions.revision))
          .limit(limit + 1),
        scopedDb
          .select()
          .from(schema.workspaceLearningPolicyActivationEvents)
          .where(eq(schema.workspaceLearningPolicyActivationEvents.workspaceId, input.workspaceId))
          .orderBy(
            desc(schema.workspaceLearningPolicyActivationEvents.activationVersion),
            asc(schema.workspaceLearningPolicyActivationEvents.id),
          )
          .limit(limit + 1),
      ]);
      const head = heads[0];
      let visibleRevisions = revisions.slice(0, limit);
      if (head && !visibleRevisions.some((revision) => revision.id === head.revisionId)) {
        const [activeRevision] = await scopedDb
          .select()
          .from(schema.workspaceLearningPolicyRevisions)
          .where(eq(schema.workspaceLearningPolicyRevisions.id, head.revisionId))
          .limit(1);
        if (activeRevision) {
          visibleRevisions = [...revisions.slice(0, Math.max(0, limit - 1)), activeRevision].sort(
            (left, right) => right.revision - left.revision,
          );
        }
      }
      return {
        head: head ? headFromRow(head) : null,
        revisions: visibleRevisions.map(revisionFromRow),
        events: events.slice(0, limit).map(eventFromRow),
        truncated: revisions.length > limit || events.length > limit,
      };
    },
  );
}
