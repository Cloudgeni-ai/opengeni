import { z } from "zod";
import * as primitives from "../primitives";
import { AppSyncLastRun, AppSyncSettings } from "../app-sync";
import { defineSchema } from "../define-schema";
import { ScheduledTaskEvents, ScheduledTaskEventsInput } from "../event-triggers";
import { ScheduledTaskScheduleSpec, ScheduledTaskStatus } from "../scheduled-tasks/schedule";

/**
 * An App data sync as a plain, portable definition: what App export writes
 * and install reads. It names the tool but no account or person; an installed
 * sync starts paused until someone confirms the account it runs on.
 */
export const AppSyncDefinition = /* @__PURE__ */ defineSchema(() =>
  AppSyncSettings.extend({
    name: z.string().trim().min(1).max(200),
    schedule: ScheduledTaskScheduleSpec.describe(
      "When it runs: manual, once, interval (everySeconds, at least 300) or calendar.",
    ),
    events: ScheduledTaskEventsInput.optional().describe(
      "Event triggers that also start a run, like any automation.",
    ),
  }),
);

export type AppSyncDefinition = z.infer<typeof AppSyncDefinition>;

export type AppSyncDefinitionInput = z.input<typeof AppSyncDefinition>;

/** Create a sync. */
export const AppSyncCreateRequest = /* @__PURE__ */ defineSchema(() =>
  AppSyncDefinition.extend({
    /** Optional with a Site SQL `target`: it defaults to the table's name. */
    collection: AppSyncSettings.shape.collection.optional(),
    status: ScheduledTaskStatus.default("active"),
    /**
     * Shared syncs: the owner's account to run on (an `id` from their
     * accounts of the connector). Omitted, it runs on the route it was saved
     * with, else the owner's first own account. Not part of a definition, so
     * packages stay portable.
     */
    account: z.string().min(1).max(256).optional(),
  }),
);

export type AppSyncCreateRequest = z.input<typeof AppSyncCreateRequest>;

/** Change a sync: only the fields given change. */
export const AppSyncUpdateRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      name: z.string().trim().min(1).max(200),
      collection: AppSyncSettings.shape.collection,
      mode: z.enum(["shared", "personal"]),
      tool: AppSyncSettings.shape.tool,
      arguments: AppSyncSettings.shape.arguments.unwrap(),
      recordsPath: AppSyncSettings.shape.recordsPath.unwrap(),
      key: AppSyncSettings.shape.key,
      fields: AppSyncSettings.shape.fields.unwrap(),
      schedule: ScheduledTaskScheduleSpec,
      events: ScheduledTaskEventsInput,
      status: ScheduledTaskStatus,
      target: AppSyncSettings.shape.target.unwrap().nullable(),
      paging: AppSyncSettings.shape.paging.unwrap().nullable(),
      maxRecords: AppSyncSettings.shape.maxRecords.unwrap().nullable(),
      removeMissing: AppSyncSettings.shape.removeMissing.unwrap(),
      account: z.string().min(1).max(256),
    })
    .partial(),
);

export type AppSyncUpdateRequest = z.input<typeof AppSyncUpdateRequest>;

/** A sync as its App's managers see it. */
export const AppSync = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    siteId: primitives.uuid,
    name: z.string(),
    status: ScheduledTaskStatus,
    mode: z.enum(["shared", "personal"]),
    collection: z.string(),
    tool: AppSyncSettings.shape.tool,
    arguments: z.record(z.string(), z.unknown()),
    recordsPath: z.string().nullable(),
    key: z.string(),
    fields: z.array(z.string()).nullable(),
    target: AppSyncSettings.shape.target.unwrap().nullable().optional(),
    paging: AppSyncSettings.shape.paging.unwrap().nullable().optional(),
    maxRecords: z.number().int().nullable().optional(),
    removeMissing: z.boolean().optional(),
    /** Shared syncs: the owner's chosen account, when they chose one. */
    account: z.string().nullable().optional(),
    schedule: ScheduledTaskScheduleSpec,
    events: ScheduledTaskEvents.nullable(),
    ownerSubjectId: z.string(),
    /** Personal syncs: how many people opted in. */
    subscribers: z.number().int().nonnegative().nullable(),
    lastRun: AppSyncLastRun.nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
);

export type AppSync = z.infer<typeof AppSync>;

export const AppSyncListResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ syncs: z.array(AppSync) }),
);

export type AppSyncListResponse = z.infer<typeof AppSyncListResponse>;

export const AppSyncRunResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ syncId: primitives.uuid, lastRun: AppSyncLastRun }),
);

export type AppSyncRunResponse = z.infer<typeof AppSyncRunResponse>;
