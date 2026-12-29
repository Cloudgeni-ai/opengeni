import type {
  AccessGrant,
  ScheduledTask,
  UpdateScheduledTaskRequest as UpdateScheduledTaskPayload,
} from "@opengeni/contracts";
import {
  type Database,
  type UpdateScheduledTaskInput,
  dbSql,
  getAgentLearningSettings,
  markScheduledTaskApiBilled,
  markScheduledTaskLimited,
  saveAgentLearningSettings,
  updateScheduledTask,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { type AccessGrantAuthorization, callerHasLimitedCredential } from "../../access";
import { resolveTurnBillingOrigin } from "../../billing-origin";
import { knowledgeContextForAccess } from "../knowledge";
import { noteSecretReferencesSaved } from "../vaults/saved-references";
import type { ScheduledTaskRestoreState } from "./schedule-sync";
import {
  assertScheduledTaskMutationOwner,
  withScheduledTaskAuthorityWriteErrors,
} from "./task-authority";

/** API/MCP-facing update that maps authority-write denials to 409. */
export async function updateScheduledTaskForApi(
  db: Database,
  grant: AccessGrant,
  taskId: string,
  update: UpdateScheduledTaskInput,
  learning?: {
    authorization: AccessGrantAuthorization;
    request: NonNullable<UpdateScheduledTaskPayload["agentLearning"]>;
    restoreState: ScheduledTaskRestoreState;
  },
  /** What the caller asked for. A validated update hides event edits in its commit hook. */
  requested: object = update,
): Promise<ScheduledTask> {
  const workspaceId = grant.workspaceId;
  const beforeUpdateCommit = update.beforeUpdateCommit;
  // Secret references the task keeps are used by its runs, in other chats.
  await noteSecretReferencesSaved(db, {
    accountId: grant.accountId,
    workspaceId,
    subjectId: grant.subjectId,
    value: update,
  });
  // An API caller's edit makes every later run API use (credits only).
  // Pausing spends nothing, so it leaves the origin alone.
  const pauseOnly =
    update.status === "paused" &&
    Object.entries(requested).every(([key, value]) => key === "status" || value === undefined);
  const callerOrigin = pauseOnly ? null : await resolveTurnBillingOrigin(db, { grant });
  // An edit with a limited credential limits every later run, except pausing.
  const limited = !pauseOnly && (await callerHasLimitedCredential(db, grant));
  update = {
    ...update,
    beforeUpdateCommit: async (tx) => {
      await assertScheduledTaskMutationOwner(tx, grant, taskId);
      if (callerOrigin === "api")
        await markScheduledTaskApiBilled(tx, {
          accountId: grant.accountId,
          workspaceId,
          taskId,
        });
      if (limited)
        await markScheduledTaskLimited(tx, { accountId: grant.accountId, workspaceId, taskId });
      await beforeUpdateCommit?.(tx);
    },
  };
  if (learning) {
    const context = await knowledgeContextForAccess(
      { db },
      learning.authorization,
      "scheduled_tasks:manage",
    );
    if (context.actor.kind !== "human")
      throw new HTTPException(403, {
        message: "Only an authenticated person can configure Agent learning",
      });
    context.actor.settingsScopes = [learning.request.scope];
    return withScheduledTaskAuthorityWriteErrors(() =>
      db.transaction(async (tx) => {
        const source = { kind: "scheduled_task" as const, id: taskId };
        const baselineScope = learning.request.baselineScope ?? learning.request.scope;
        // Lock policy owners in one order before comparing the draft baseline.
        // A destination change must not race an edit in its previous owner layer.
        const subjectId = context.actor.kind === "human" ? context.actor.subjectId : "";
        const owners = [
          ...new Set(
            [baselineScope, learning.request.scope].map((scope) =>
              scope === "personal" ? `personal:${subjectId}` : `workspace:${workspaceId}`,
            ),
          ),
        ].sort();
        for (const owner of owners)
          await tx.execute(
            dbSql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-learning:${context.accountId}:${owner}`},0))`,
          );
        const baseline = await getAgentLearningSettings(tx, context, baselineScope, source);
        if (baseline.version !== learning.request.expectedVersion)
          throw new HTTPException(409, {
            message: "Scheduled task learning settings changed. Reload the task before saving.",
          });
        const task = await updateScheduledTask(tx, workspaceId, taskId, update);
        const prior = await getAgentLearningSettings(tx, context, learning.request.scope, source);
        const saved = await saveAgentLearningSettings(tx, context, {
          scope: learning.request.scope,
          operationId: learning.request.operationId,
          expectedVersion:
            baselineScope === learning.request.scope
              ? learning.request.expectedVersion
              : prior.version,
          source,
          settings: {
            knowledge: "inherit",
            instructions: "inherit",
            skills: "inherit",
            ...learning.request.settings,
          },
        });
        learning.restoreState.learning = {
          context,
          scope: learning.request.scope,
          settings: prior.settings,
          expectedVersion: saved.version,
        };
        return task;
      }),
    );
  }
  return await withScheduledTaskAuthorityWriteErrors(() =>
    updateScheduledTask(db, workspaceId, taskId, update),
  );
}
