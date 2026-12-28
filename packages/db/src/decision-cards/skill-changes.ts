import type { SkillReviewReference } from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceSubjectRls } from "../database";
import { decisionRequestPriorities, sessionHumanInputRequests } from "../schema";
import { anyOf } from "../sql-arrays";
import { DecisionCardNotFoundError } from "./errors";
import type { StackScope } from "./order";
import {
  chosenRequestPriority,
  EVERYONE,
  setStackRequestPriorityInTransaction,
  type StackRequestRow,
} from "./requests";

// A Skill change an agent made waits for a person under Review first, and
// always for an organization Skill nobody was there for. It has no inbox item:
// the Skill's own history says whether it still waits, so the stack, the card
// in its chat and Knowledge > Review are settled together.

/** No hurry: the agent went on, and the version in use stays until then. */
const SKILL_CHANGE_PRIORITY = 2;

/** A waiting Skill change in one person's stack. */
export type StackSkillChangeRow = StackRequestRow & {
  kind: "skill_change";
  skill: SkillReviewReference;
  /** Whose Skill it is, which decides who may approve it. */
  scope: "workspace" | "organization" | "user";
};

type Found = {
  sessionId: string;
  scope: StackSkillChangeRow["scope"];
  skillId: string;
  revisionId: string;
  sourceOperationId: string;
  removalOperationId: string | null;
  activeRevisionId: string | null;
  /** Somebody turned the Skill off, so saving a version turns it on again. */
  turnedOff: boolean;
  scopeVersion: number;
  name: string;
  createdAt: string;
  sessionTitle: string | null;
  sessionAvatar: StackRequestRow["sessionAvatar"];
  agentId: string | null;
  sessionPrivate: boolean;
};

/**
 * The Skill changes agents made for this person that still wait, also from
 * archived chats. The caller leaves out those they may not approve.
 */
export async function listStackSkillChanges(
  db: Database,
  person: StackScope,
  workspaceIds: ReadonlySet<string>,
): Promise<StackSkillChangeRow[]> {
  const found: StackSkillChangeRow[] = [];
  for (const workspaceId of workspaceIds) {
    found.push(...(await readSkillChanges(db, { ...person, workspaceId })));
  }
  return found;
}

async function readSkillChanges(
  db: Database,
  person: StackScope & { workspaceId: string },
): Promise<StackSkillChangeRow[]> {
  const { accountId, workspaceId, subjectId } = person;
  const { changes, priorities } = await withWorkspaceSubjectRls(
    db,
    workspaceId,
    subjectId,
    async (tx) => {
      const found = await rawRows<Found>(
        tx,
        sql`SELECT DISTINCT ON (r.id) chat.id AS "sessionId", h.scope, h.id AS "skillId",
            r.id AS "revisionId", w.operation_id AS "sourceOperationId",
            r.skill_removal_operation_id AS "removalOperationId",
            h.active_revision_id AS "activeRevisionId", h.scope_version AS "scopeVersion",
            h.status = 'inactive' AS "turnedOff",
            coalesce(nullif(btrim(r.title), ''), h.stable_key) AS name,
            to_char(w.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
            chat.title AS "sessionTitle", chat.avatar AS "sessionAvatar",
            chat.agent_id AS "agentId", chat.visibility = 'user_private' AS "sessionPrivate"
          FROM skill_write_receipts w
          -- Read the ids before looking them up: row security keeps a cast out of
          -- an index, which would read every chat and turn of the workspace.
          CROSS JOIN LATERAL (
            SELECT (w.receipt->>'skillId')::uuid AS skill_id,
              (w.receipt->>'revisionId')::uuid AS revision_id,
              (w.actor->>'sessionId')::uuid AS session_id,
              (w.actor->>'turnId')::uuid AS turn_id
            OFFSET 0
          ) named
          JOIN preference_registry_preferences h
            ON h.account_id = w.account_id AND h.id = named.skill_id
          JOIN LATERAL (
            SELECT newest.* FROM preference_registry_revisions newest
            WHERE newest.account_id = h.account_id AND newest.preference_id = h.id
            ORDER BY newest.revision DESC LIMIT 1
          ) r ON r.id = named.revision_id
          JOIN LATERAL (
            SELECT * FROM sessions
            WHERE sessions.workspace_id = w.workspace_id AND sessions.id = named.session_id
            LIMIT 1
          ) chat ON true
          LEFT JOIN LATERAL (
            SELECT * FROM session_turns
            WHERE session_turns.workspace_id = w.workspace_id AND session_turns.id = named.turn_id
            LIMIT 1
          ) turn ON true
          WHERE w.account_id = ${accountId}::uuid AND w.workspace_id = ${workspaceId}::uuid
            AND w.receipt->>'outcome' = 'pending'
            AND coalesce(w.receipt->>'pendingReason', 'approval') = 'approval'
            AND h.status NOT IN ('rejected', 'superseded')
            -- A deletion counts only for the Skill as it was when it was suggested.
            AND (r.skill_removal_operation_id IS NULL OR (
              (w.receipt#>>'{skillReview,expectedRevisionId}')::uuid
                IS NOT DISTINCT FROM h.active_revision_id
              AND (w.receipt#>>'{skillReview,expectedScopeVersion}')::integer = h.scope_version))
            AND CASE w.actor->>'kind'
              WHEN 'human' THEN w.actor->>'subjectId'
              WHEN 'agent' THEN coalesce(turn.initiating_human_subject_id,
                CASE WHEN turn.initiator_kind = 'subject' THEN turn.initiator_subject_id END)
            END = ${subjectId}
            AND (h.scope = 'organization'
              OR (h.scope = 'workspace' AND h.scope_workspace_id = w.workspace_id)
              OR (h.scope = 'user' AND h.scope_subject_id = ${subjectId}))
            AND NOT EXISTS (SELECT 1 FROM preference_registry_events settled
              WHERE settled.account_id = h.account_id AND settled.preference_id = h.id
                AND settled.new_revision_id = r.id
                AND settled.type IN ('activated', 'corrected', 'rejected'))
            -- The agent asks about this very version already, and waits for the answer.
            AND NOT EXISTS (SELECT 1 FROM ${sessionHumanInputRequests} asked
              CROSS JOIN LATERAL jsonb_array_elements(asked.questions) question
              WHERE asked.workspace_id = w.workspace_id AND asked.session_id = chat.id
                AND asked.status = 'pending'
                AND question->'skillReview'->>'revisionId' = r.id::text)
          ORDER BY r.id, w.created_at`,
      );
      return {
        changes: found,
        priorities:
          found.length === 0
            ? []
            : await tx
                .select()
                .from(decisionRequestPriorities)
                .where(
                  and(
                    eq(decisionRequestPriorities.workspaceId, workspaceId),
                    eq(decisionRequestPriorities.requestKind, "skill_change"),
                    anyOf(
                      decisionRequestPriorities.sourceKey,
                      found.map((change) => change.revisionId),
                    ),
                    anyOf(decisionRequestPriorities.subjectId, [EVERYONE, subjectId]),
                  ),
                ),
      };
    },
  );
  return changes.map((change) => {
    const given = priorities.filter(
      (each) => each.sessionId === change.sessionId && each.sourceKey === change.revisionId,
    );
    const theirs = given.find((each) => each.subjectId === subjectId);
    return {
      id: change.revisionId,
      accountId,
      workspaceId,
      sessionId: change.sessionId,
      kind: "skill_change",
      sourceKey: change.revisionId,
      round: null,
      ...skillChangeWords(change),
      decideBy: null,
      sessionTitle: change.sessionTitle,
      sessionAvatar: change.sessionAvatar,
      agentId: change.agentId,
      sessionPrivate: change.sessionPrivate,
      ...chosenRequestPriority(given, subjectId, SKILL_CHANGE_PRIORITY),
      awayUntil: theirs?.awayUntil?.toISOString() ?? null,
      eventSequence: null,
      createdAt: change.createdAt,
      updatedAt: change.createdAt,
      scope: change.scope,
      skill: {
        ...(change.removalOperationId ? { removalOperationId: change.removalOperationId } : {}),
        sourceOperationId: change.sourceOperationId,
        skillId: change.skillId,
        revisionId: change.revisionId,
        expectedRevisionId: change.activeRevisionId,
        expectedScopeVersion: change.scopeVersion,
      },
    };
  });
}

const NAME_MAX_CHARS = 80;

function skillChangeWords(
  change: Pick<Found, "name" | "removalOperationId" | "activeRevisionId" | "turnedOff">,
): Pick<StackRequestRow, "title" | "body"> {
  const name =
    change.name.length > NAME_MAX_CHARS
      ? `${change.name.slice(0, NAME_MAX_CHARS - 1).trimEnd()}…`
      : change.name;
  if (change.removalOperationId) {
    return {
      title: `Permanently delete the Skill “${name}”?`,
      body: "An agent suggests it. It can't be undone.",
    };
  }
  if (change.turnedOff) {
    return {
      title: `Save the changes to “${name}” and turn it on?`,
      body: "An agent suggests them. The Skill is turned off, and no agent uses it until you save.",
    };
  }
  return change.activeRevisionId
    ? {
        title: `Save the changes to “${name}”?`,
        body: "An agent suggests them. Until you save, agents use the Skill as it is now.",
      }
    : {
        title: `Save the new Skill “${name}”?`,
        body: "An agent made it. No agent uses it until you save it.",
      };
}

/** One waiting Skill change of the person's; null when it is settled, replaced or not theirs. */
export async function getStackSkillChange(
  db: Database,
  person: StackScope & { workspaceId: string; id: string },
): Promise<StackSkillChangeRow | null> {
  const open = await listStackSkillChanges(db, person, new Set([person.workspaceId]));
  return open.find((change) => change.id === person.id) ?? null;
}

/** The person's own handling of it: put it away, bring it back or choose its priority. */
export async function updateStackSkillChange(
  db: Database,
  person: StackScope,
  change: StackSkillChangeRow,
  update: {
    awayUntil?: Date | null | undefined;
    priority?: StackRequestRow["priority"] | undefined;
  },
): Promise<void> {
  const { awayUntil, priority } = update;
  if (awayUntil === undefined && priority === undefined) return;
  await withWorkspaceSubjectRls(db, change.workspaceId, person.subjectId, async (tx) => {
    await setStackRequestPriorityInTransaction(tx, change, {
      subjectId: person.subjectId,
      priority: priority ?? change.priority,
      byPerson: priority !== undefined || change.priorityByPerson,
      reason: priority === undefined ? change.priorityReason : null,
    });
    if (awayUntil === undefined) return;
    const put = await tx
      .update(decisionRequestPriorities)
      .set({ awayUntil })
      .where(
        and(
          eq(decisionRequestPriorities.workspaceId, change.workspaceId),
          eq(decisionRequestPriorities.sessionId, change.sessionId),
          eq(decisionRequestPriorities.requestKind, change.kind),
          eq(decisionRequestPriorities.sourceKey, change.sourceKey),
          eq(decisionRequestPriorities.subjectId, person.subjectId),
        ),
      )
      .returning({ sourceKey: decisionRequestPriorities.sourceKey });
    if (put.length === 0) throw new DecisionCardNotFoundError();
  });
}
