import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

export const ManagedAccount = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    name: primitives.string,
    externalSource: primitives.nullableString,
    externalId: primitives.nullableString,
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);

export type ManagedAccount = z.infer<typeof ManagedAccount>;

export const WorkspacePauseTimer = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    action: z.enum(["pause", "resume"]),
    dueAt: primitives.dateTime,
    pauseForSeconds: z.number().int().min(60).max(2592000).nullable(),
  }),
);

export type WorkspacePauseTimer = z.infer<typeof WorkspacePauseTimer>;

export const WorkspacePauseTimerRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      action: z.enum(["set", "cancel"]),
      pauseInSeconds: z
        .number()
        .int()
        .min(0)
        .max(2592000)
        .refine((v) => v === 0 || v >= 60)
        .optional(),
      pauseForSeconds: z.number().int().min(60).max(2592000).nullable().optional(),
      clientEventId: z.string().min(1).max(200),
      expectedRevision: primitives.nonnegativeInteger,
    })
    .strict(),
);

export type WorkspacePauseTimerRequest = z.infer<typeof WorkspacePauseTimerRequest>;

export const Workspace = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    accountId: primitives.uuid,
    kind: z.enum(["personal", "shared"]),
    name: primitives.string,
    slug: primitives.nullableString,
    externalSource: primitives.nullableString,
    externalId: primitives.nullableString,
    // Per-workspace agent persona template (white-label override). null means
    // the deployment default (OPENGENI_AGENT_INSTRUCTIONS_TEMPLATE /
    // DEFAULT_AGENT_INSTRUCTIONS) is used. The runtime always injects the
    // non-bypassable CORE (goal-loop ownership), so an
    // override restyles the persona without dropping that contract.
    agentInstructions: primitives.nullableString,
    // Growth-ready per-workspace settings bag (migration 0045). Known keys are
    // validated by WorkspaceSettingsSchema; unknown keys are preserved across
    // PATCH merges so newer settings survive an older server.
    settings: z.record(primitives.string, z.unknown()),
    inferenceControl: z.object({
      timer: WorkspacePauseTimer.nullable().optional(),
      serverTime: z.string().optional(),
      state: z.enum(["active", "paused"]),
      revision: primitives.nonnegativeInteger,
      reason: primitives.nullableString,
      changedBy: primitives.nullableString,
      changedAt: primitives.nullableString,
    }),
    // Workspace default rig used by session/scheduled-task create fallback.
    defaultRigId: primitives.nullableUuid,
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);

export type Workspace = z.infer<typeof Workspace>;

/**
 * One page of `GET /v1/workspaces?view=page`: the caller's workspaces, newest
 * first. `nextCursor` is opaque; pass it back as `cursor` for the next page,
 * and stop at null.
 */
export const WorkspaceListPage = /* @__PURE__ */ defineSchema(() =>
  z.object({
    workspaces: z.array(Workspace),
    nextCursor: z.string().min(1).nullable(),
  }),
);

export type WorkspaceListPage = z.infer<typeof WorkspaceListPage>;
