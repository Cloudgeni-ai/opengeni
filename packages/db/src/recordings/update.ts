import type { Recording, RecordingTitleSource, RecordingVisibility } from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import type { RecordingNameHints } from "../recordings-schema";
import { RecordingConflictError, RecordingForbiddenError } from "./errors";
import {
  type RecordingActor,
  loadViews,
  lockRecording,
  recordingTitleSourceOutranks,
  toVisibility,
} from "./rows";

export type UpdateRecordingInput = RecordingActor & {
  recordingId: string;
  title?: string | undefined;
  visibility?: RecordingVisibility | undefined;
  externalRef?: string | null | undefined;
  metadata?: Record<string, unknown> | undefined;
  /**
   * The owner's Only me meeting: the other workspaces where it also works,
   * besides the one that stores it and their Personal workspace; null for
   * every workspace they belong to. The caller resolves the list to the
   * owner's own workspaces of this organization first.
   */
  reachWorkspaceIds?: readonly string[] | null | undefined;
  /**
   * With `visibility: "workspace"`, the owner's team workspace of the same
   * organization to share the meeting with instead of the workspace that
   * stores it (their Personal workspace); null shares it there. The caller
   * checks the workspace first. Unsharing removes it.
   */
  sharedWorkspaceId?: string | null | undefined;
};

/**
 * What a recording's recorder said about it on create; null when it said
 * nothing, or for a recording this person can't see.
 */
export async function recordingNameHints(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<RecordingNameHints | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select({ nameHints: schema.recordings.nameHints })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    return row?.nameHints ?? null;
  });
}

/**
 * Anyone who can see a recording may rename it; only its owner may share or
 * unshare it, or change where their Only me meeting works.
 */
export async function updateRecording(
  db: Database,
  input: UpdateRecordingInput,
): Promise<Recording> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const row = await lockRecording(tx, input.workspaceId, input.recordingId);
    const visibility = input.visibility === undefined ? undefined : toVisibility(input.visibility);
    if (visibility !== undefined && visibility !== row.visibility) {
      if (row.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
      if (row.purpose === "dictation") {
        throw new RecordingConflictError("A dictation can't be shared", "dictation_private");
      }
      if (row.purpose === "call") {
        throw new RecordingConflictError("A call recording can't be shared", "call_private");
      }
    }
    const reach =
      input.reachWorkspaceIds === undefined
        ? undefined
        : input.reachWorkspaceIds === null
          ? null
          : [...new Set(input.reachWorkspaceIds)].filter((id) => id !== row.workspaceId).sort();
    if (reach !== undefined && row.ownerSubjectId !== input.subjectId) {
      throw new RecordingForbiddenError();
    }
    // The team workspace it is shared with: kept unless it is named again or
    // the meeting turns Only me; changed by its owner only.
    const [current] = await tx
      .select({ workspaceId: schema.recordingShares.workspaceId })
      .from(schema.recordingShares)
      .where(
        and(
          eq(schema.recordingShares.recordingWorkspaceId, input.workspaceId),
          eq(schema.recordingShares.recordingId, input.recordingId),
        ),
      );
    const currentShare = current?.workspaceId ?? null;
    const sharedWorkspaceId =
      (visibility ?? row.visibility) !== "workspace_shared"
        ? null
        : input.sharedWorkspaceId === undefined
          ? // A share left behind while it was Only me never comes back by itself.
            row.visibility === "workspace_shared"
            ? currentShare
            : null
          : input.sharedWorkspaceId && input.sharedWorkspaceId !== row.workspaceId
            ? input.sharedWorkspaceId
            : null;
    if (sharedWorkspaceId !== currentShare) {
      if (row.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
      if (sharedWorkspaceId && row.purpose !== "meeting") {
        throw new RecordingConflictError("Only a meeting can be shared", "dictation_private");
      }
      await tx
        .delete(schema.recordingShares)
        .where(
          and(
            eq(schema.recordingShares.recordingId, input.recordingId),
            eq(schema.recordingShares.recordingWorkspaceId, input.workspaceId),
          ),
        );
      if (sharedWorkspaceId) {
        await tx.insert(schema.recordingShares).values({
          accountId: row.accountId,
          recordingWorkspaceId: row.workspaceId,
          recordingId: row.id,
          workspaceId: sharedWorkspaceId,
          sharedBySubjectId: input.subjectId,
        });
      }
    }
    const [updated] = await tx
      .update(schema.recordings)
      .set({
        // A title someone gives is theirs: nothing names the meeting over it.
        ...(input.title === undefined
          ? {}
          : { title: input.title, titleSource: "person" as const }),
        ...(visibility === undefined ? {} : { visibility }),
        ...(input.externalRef === undefined ? {} : { externalRef: input.externalRef }),
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        ...(reach === undefined ? {} : { reachWorkspaceIds: reach }),
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      )
      .returning();
    const [recording] = await loadViews(tx, input.workspaceId, [updated!]);
    return recording!;
  });
}

export type NameRecordingInput = RecordingActor & {
  recordingId: string;
  title: string;
  source: Exclude<RecordingTitleSource, "person" | "default">;
};

/**
 * Name a meeting automatically: from the owner's calendar, the conversation
 * or the recording app. The title changes only when `source` is better than
 * where its current title came from, so a title a person gave is never
 * replaced. Anyone who can see the meeting may, as they may rename it.
 */
export async function nameRecording(
  db: Database,
  input: NameRecordingInput,
): Promise<{ renamed: boolean; recording: Recording }> {
  const title = input.title.replace(/\s+/gu, " ").trim().slice(0, 300).trim();
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const row = await lockRecording(tx, input.workspaceId, input.recordingId);
    const renamed =
      title.length > 0 &&
      row.purpose === "meeting" &&
      recordingTitleSourceOutranks(input.source, row.titleSource);
    const [current] = renamed
      ? await tx
          .update(schema.recordings)
          .set({ title, titleSource: input.source, updatedAt: sql`clock_timestamp()` })
          .where(
            and(
              eq(schema.recordings.workspaceId, input.workspaceId),
              eq(schema.recordings.id, input.recordingId),
            ),
          )
          .returning()
      : [row];
    const [recording] = await loadViews(tx, input.workspaceId, [current!]);
    return { renamed, recording: recording! };
  });
}
