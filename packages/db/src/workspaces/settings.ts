import {
  type Workspace,
  WorkspaceModelCompactionThresholdsPatch,
  WorkspaceRealtimeVoicePatch,
  modelCompactionThresholdsPatchForEveryIdForm,
} from "@opengeni/contracts";
import { eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceRls } from "../database";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { workspaceConflictError } from "./creation";
import { mapWorkspace, workspaceControlProjection, workspaceKindProjection } from "./rows";

export async function updateWorkspace(
  db: Database,
  workspaceId: string,
  input: {
    name?: string;
    slug?: string | null;
    agentInstructions?: string | null;
  },
): Promise<Workspace> {
  const [row] = await db
    .update(schema.workspaces)
    .set({
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.slug !== undefined ? { slug: input.slug } : {}),
      ...(input.agentInstructions !== undefined
        ? { agentInstructions: input.agentInstructions }
        : {}),
      updatedAt: new Date(),
    })
    .where(eq(schema.workspaces.id, workspaceId))
    .returning()
    .catch((error: unknown) => {
      throw workspaceConflictError(error);
    });
  if (!row) {
    throw new Error(`Workspace not found: ${workspaceId}`);
  }
  return mapWorkspace(
    row,
    await workspaceControlProjection(db, workspaceId),
    await workspaceKindProjection(db, row),
  );
}

// Deep-merge (top-level) a settings patch into workspaces.settings, atomically.
// jsonb `||` overwrites matching keys and preserves unknown ones, so a newer
// setting a caller doesn't know about survives the write.
export async function updateWorkspaceSettings(
  db: Database,
  workspaceId: string,
  patch: Record<string, unknown>,
  options: {
    /**
     * Bound the workspace control prefix wait (request-scoped API callers pass
     * `workspaceControlRequestLockTimeoutMs()`); omit for lifecycle callers.
     */
    controlLockTimeoutMs?: number;
  } = {},
): Promise<Workspace> {
  const { modelCompactionThresholds, realtimeVoice, ...ordinaryPatch } = patch;
  const thresholds =
    modelCompactionThresholds === undefined
      ? undefined
      : modelCompactionThresholdsPatchForEveryIdForm(
          WorkspaceModelCompactionThresholdsPatch.parse(modelCompactionThresholds),
        );
  const voiceByModel =
    realtimeVoice === undefined ? undefined : WorkspaceRealtimeVoicePatch.parse(realtimeVoice);
  // Merge each exact-model key inside the SQL update, not a read/modify/write
  // in the API: simultaneous edits to different models must both survive. A
  // null model value removes that model's key.
  const mergeByModel = (
    settings: ReturnType<typeof sql>,
    key: "modelCompactionThresholds" | "realtimeVoice",
    values: Record<string, unknown> | undefined,
  ) =>
    values === undefined
      ? settings
      : sql`jsonb_set((${settings}), ${`{${key}}`}::text[],
      jsonb_strip_nulls((case when jsonb_typeof(${schema.workspaces.settings}->${key}::text) = 'object'
        then ${schema.workspaces.settings}->${key}::text else '{}'::jsonb end) || ${JSON.stringify(values)}::jsonb))`;
  const settingsPatch = (
    base: typeof schema.workspaces.settings | ReturnType<typeof sql>,
    values: Record<string, unknown>,
  ) =>
    mergeByModel(
      mergeByModel(
        sql`${base} || ${JSON.stringify(values)}::jsonb`,
        "modelCompactionThresholds",
        thresholds,
      ),
      "realtimeVoice",
      voiceByModel,
    );
  if (Object.prototype.hasOwnProperty.call(patch, "maxNestedAgentDepth")) {
    const requested = patch.maxNestedAgentDepth;
    if (
      requested !== null &&
      !(
        typeof requested === "number" &&
        Number.isSafeInteger(requested) &&
        requested >= 0 &&
        requested <= 2_147_483_647
      )
    ) {
      throw new Error("maxNestedAgentDepth must be null or a non-negative 32-bit integer");
    }
    const nextPatch = { ...ordinaryPatch };
    if (requested === null) delete nextPatch.maxNestedAgentDepth;
    return await withWorkspaceRls(
      db,
      workspaceId,
      async (scopedDb) =>
        await scopedDb.transaction(async (tx) => {
          // Keep settings writers in the same control-row -> workspace-row order
          // as session admission. This makes a narrowing atomic with respect to
          // every create that could otherwise observe a mixed policy snapshot.
          await lockWorkspaceInferenceControl(tx as unknown as Database, workspaceId, "update", {
            ...(options.controlLockTimeoutMs !== undefined
              ? { lockTimeoutMs: options.controlLockTimeoutMs }
              : {}),
          });
          const [row] = await tx
            .update(schema.workspaces)
            .set({
              settings:
                requested === null
                  ? settingsPatch(
                      sql`(${schema.workspaces.settings} - 'maxNestedAgentDepth')`,
                      nextPatch,
                    )
                  : settingsPatch(schema.workspaces.settings, nextPatch),
              updatedAt: new Date(),
            })
            .where(eq(schema.workspaces.id, workspaceId))
            .returning();
          if (!row) throw new Error(`Workspace not found: ${workspaceId}`);
          return mapWorkspace(
            row,
            await workspaceControlProjection(tx as unknown as Database, workspaceId),
            await workspaceKindProjection(tx as unknown as Database, row),
          );
        }),
    );
  }
  // A null default model removes the workspace's own choice, so it follows
  // its organization's default (or the automatic default) again.
  const clearSessionDefaults = ordinaryPatch.sessionDefaults === null;
  const plainPatch = { ...ordinaryPatch };
  if (clearSessionDefaults) delete plainPatch.sessionDefaults;
  const [row] = await db
    .update(schema.workspaces)
    .set({
      settings: settingsPatch(
        clearSessionDefaults
          ? sql`(${schema.workspaces.settings} - 'sessionDefaults')`
          : schema.workspaces.settings,
        plainPatch,
      ),
      updatedAt: new Date(),
    })
    .where(eq(schema.workspaces.id, workspaceId))
    .returning();
  if (!row) {
    throw new Error(`Workspace not found: ${workspaceId}`);
  }
  return mapWorkspace(
    row,
    await workspaceControlProjection(db, workspaceId),
    await workspaceKindProjection(db, row),
  );
}

export async function setWorkspaceDefaultRig(
  db: Database,
  workspaceId: string,
  rigId: string | null,
): Promise<Workspace> {
  const [row] = await db
    .update(schema.workspaces)
    .set({
      defaultRigId: rigId,
      updatedAt: new Date(),
    })
    .where(eq(schema.workspaces.id, workspaceId))
    .returning();
  if (!row) {
    throw new Error(`Workspace not found: ${workspaceId}`);
  }
  return mapWorkspace(
    row,
    await workspaceControlProjection(db, workspaceId),
    await workspaceKindProjection(db, row),
  );
}
