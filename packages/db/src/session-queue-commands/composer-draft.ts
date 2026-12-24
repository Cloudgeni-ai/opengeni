import {
  type DraftTimelineAnnotation,
  DraftTimelineAnnotations,
  type LatencyMode,
  type ReasoningEffort,
  ResourceRef,
  TimelineAnnotations,
  resourceMountPath,
} from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import * as schema from "../schema";
import type { Database, SessionActivityDatabase } from "../database";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { readEffectiveSessionPolicies } from "../session-execution-policy";
import { notifyActorDraftChanged } from "../session-list-notifications";
import { QueueCommandConflictError } from "./errors";
import { lockSession } from "./steer-supersession";
import type { ComposerDraftRow, QueuedTurnRow } from "./types";
import { stableJson } from "@opengeni/contracts/values";

export function draftIsNonEmpty(draft: ComposerDraftRow): boolean {
  return (
    draft.text.length > 0 ||
    DraftTimelineAnnotations.parse(draft.annotations).length > 0 ||
    draft.resources.length > 0 ||
    draft.sourceTurnId !== null
  );
}

export function draftAnnotationsFromTurn(value: unknown): DraftTimelineAnnotation[] {
  return TimelineAnnotations.parse(value).map(({ ordinal: _ordinal, ...annotation }) => ({
    ...annotation,
    source: { ...annotation.source },
  }));
}

/**
 * Put a person's own queued prompts back in their composer for this chat, as
 * a Stop does: each prompt's text follows what the composer already holds,
 * separated by a blank line, with its annotations and resources. An empty
 * composer that receives one prompt keeps the settings it was sent with,
 * exactly like queue Edit. The caller holds the canonical session and turn
 * locks, runs inside the person's own RLS subject (drafts are per person),
 * withdraws the turns and records the queue events.
 */
export async function restoreQueuedPromptsToDraftInTransaction(
  db: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    subjectId: string;
    /** In queue order. */
    turns: Array<
      Pick<
        QueuedTurnRow,
        "prompt" | "annotations" | "resources" | "model" | "reasoningEffort" | "latencyMode"
      >
    >;
  },
): Promise<ComposerDraftRow | null> {
  if (input.turns.length === 0) return null;
  const existing = await getComposerDraftInTransaction(db as unknown as Database, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    subjectId: input.subjectId,
    lock: true,
  });
  const existingAnnotations = existing ? DraftTimelineAnnotations.parse(existing.annotations) : [];
  const text = [existing?.text ?? "", ...input.turns.map((turn) => turn.prompt)]
    .filter((part) => part.trim().length > 0)
    .join("\n\n");
  const annotations = [
    ...existingAnnotations,
    ...input.turns.flatMap((turn) => draftAnnotationsFromTurn(turn.annotations)),
  ];
  const resources = withCanonicalResourceMountPaths([
    ...(existing?.resources ?? []),
    ...input.turns.flatMap((turn) => turn.resources),
  ]);
  const [first] = input.turns;
  const takesPromptSettings = input.turns.length === 1 && (!existing || !draftIsNonEmpty(existing));
  const settings =
    existing && !takesPromptSettings
      ? {}
      : {
          model: first!.model,
          reasoningEffort: first!.reasoningEffort,
          latencyMode: first!.latencyMode,
          // One prompt keeps the settings it was sent with; several follow the chat.
          policyFollowsSession: !takesPromptSettings,
        };
  const now = new Date();
  const [draft] = existing
    ? await db
        .update(schema.composerDrafts)
        .set({
          revision: existing.revision + 1,
          text,
          annotations,
          resources,
          ...settings,
          updatedAt: now,
        })
        .where(eq(schema.composerDrafts.id, existing.id))
        .returning()
    : await db
        .insert(schema.composerDrafts)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          subjectId: input.subjectId,
          revision: 1,
          text,
          annotations,
          resources,
          tools: [],
          toolsProvided: false,
          model: first!.model,
          reasoningEffort: first!.reasoningEffort,
          latencyMode: first!.latencyMode,
          policyFollowsSession: !takesPromptSettings,
          updatedAt: now,
        })
        .returning();
  if (!draft) throw new Error("Stop did not persist the composer draft");
  await notifyActorDraftChanged(db as unknown as Database, {
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
    sessionId: input.sessionId,
  });
  return draft;
}

export function withCanonicalResourceMountPaths(resources: readonly unknown[]): unknown[] {
  const seen = new Set<string>();
  const canonical: unknown[] = [];
  for (const value of resources) {
    const parsed = ResourceRef.safeParse(value);
    if (!parsed.success) {
      canonical.push(value);
      continue;
    }
    const normalized = {
      ...(value as Record<string, unknown>),
      mountPath: resourceMountPath(parsed.data),
    };
    const key = stableJson(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    canonical.push(normalized);
  }
  return canonical;
}

export async function getComposerDraftInTransaction(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    subjectId: string;
    lock?: boolean;
  },
): Promise<ComposerDraftRow | null> {
  const query = db
    .select()
    .from(schema.composerDrafts)
    .where(
      and(
        eq(schema.composerDrafts.workspaceId, input.workspaceId),
        eq(schema.composerDrafts.sessionId, input.sessionId),
        eq(schema.composerDrafts.subjectId, input.subjectId),
      ),
    )
    .limit(1);
  const rows = input.lock ? await query.for("update") : await query;
  return rows[0] ?? null;
}

/**
 * A draft that follows the chat's settings reads as the chat's current
 * effective model, reasoning effort and speed (the same projection a Send
 * without a model uses), so a change made outside the composer is what the
 * person sees and sends. A draft with the person's own pick is returned as
 * stored. Call inside the caller's workspace/subject RLS boundary.
 */
export async function withEffectiveComposerDraftPolicy(
  db: Database,
  draft: ComposerDraftRow | null,
): Promise<ComposerDraftRow | null> {
  if (!draft?.policyFollowsSession) return draft;
  const [policy] = await readEffectiveSessionPolicies(db, draft.workspaceId, [draft.sessionId]);
  if (!policy) return draft;
  return {
    ...draft,
    model: policy.model,
    reasoningEffort: policy.reasoningEffort,
    latencyMode: policy.latencyMode,
  };
}

export async function saveComposerDraftInTransaction(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    subjectId: string;
    expectedRevision: number;
    text: string;
    annotations?: DraftTimelineAnnotation[];
    resources: ResourceRef[];
    /**
     * The person's pick in the composer. Omit all three to keep the draft on
     * the chat's own settings, so it follows later changes to them.
     */
    model?: string | undefined;
    reasoningEffort?: ReasoningEffort | undefined;
    latencyMode?: LatencyMode | undefined;
    /**
     * Bound the workspace control prefix wait (request-scoped API callers pass
     * `workspaceControlRequestLockTimeoutMs()`); omit for lifecycle callers.
     */
    controlLockTimeoutMs?: number;
  },
): Promise<ComposerDraftRow> {
  await lockWorkspaceInferenceControl(db, input.workspaceId, "share", {
    ...(input.controlLockTimeoutMs !== undefined
      ? { lockTimeoutMs: input.controlLockTimeoutMs }
      : {}),
  });
  await lockSessionEventWriteRows(db, {
    rowProjection: "event",
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
  });
  await lockSession(db, input.workspaceId, input.sessionId);
  const current = await getComposerDraftInTransaction(db, {
    ...input,
    lock: true,
  });
  const currentRevision = current?.revision ?? 0;
  if (currentRevision !== input.expectedRevision) {
    throw new QueueCommandConflictError("DRAFT_CHANGED", "Composer draft changed", {
      queueVersion: 0,
      draftRevision: currentRevision,
    });
  }
  const revision = currentRevision + 1;
  const picked =
    input.model !== undefined ||
    input.reasoningEffort !== undefined ||
    input.latencyMode !== undefined;
  const [sessionPolicy] = await readEffectiveSessionPolicies(db, input.workspaceId, [
    input.sessionId,
  ]);
  if (!sessionPolicy) throw new Error(`Session not found: ${input.sessionId}`);
  const values = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    subjectId: input.subjectId,
    revision,
    text: input.text,
    annotations: DraftTimelineAnnotations.parse(input.annotations ?? []),
    resources: withCanonicalResourceMountPaths(input.resources),
    tools: [],
    toolsProvided: false,
    model: input.model ?? sessionPolicy.model,
    reasoningEffort: input.reasoningEffort ?? sessionPolicy.reasoningEffort,
    latencyMode: input.latencyMode ?? sessionPolicy.latencyMode,
    policyFollowsSession: !picked,
    // A queue edit is still the same accepted work item. Preserve its frozen
    // initiator through arbitrary draft saves; only a genuinely new compose or
    // Steer captures the submitting actor.
    sourceTurnId: current?.sourceTurnId ?? null,
    sourceTurnVersion: current?.sourceTurnVersion ?? null,
    updatedAt: new Date(),
  };
  const [saved] = current
    ? await db
        .update(schema.composerDrafts)
        .set(values)
        .where(eq(schema.composerDrafts.id, current.id))
        .returning()
    : await db.insert(schema.composerDrafts).values(values).returning();
  if (!saved) throw new Error("Composer draft did not save");
  await notifyActorDraftChanged(db, {
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
    sessionId: input.sessionId,
  });
  return saved;
}
