import { z } from "zod";
import * as primitives from "../primitives";
import { AppSyncAction } from "../app-sync";
import { defineSchema } from "../define-schema";
import { ScopedKnowledgeScope } from "../scoped-knowledge";

export const ScheduledTaskStatus = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.enum(["active", "paused"]),
);

export type ScheduledTaskStatus = z.infer<typeof ScheduledTaskStatus>;

export const ScheduledTaskRunStatus = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.enum(["queued", "dispatched", "succeeded", "skipped", "failed"]),
);

export type ScheduledTaskRunStatus = z.infer<typeof ScheduledTaskRunStatus>;

export const ScheduledTaskRunMode = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.enum(["new_session_per_run", "reusable_session", "existing_session"]),
);

export type ScheduledTaskRunMode = z.infer<typeof ScheduledTaskRunMode>;

/**
 * Whose authority a new schedule runs with, chosen once at creation.
 * `creator` (the default): the person who saves it owns it and its runs use
 * their accounts. `workspace`: it has no owner, like a schedule an API key
 * creates; its runs use only workspace connections and secrets, nobody is
 * notified, and anyone who can manage automations may change it. Only a
 * signed-in person (or a key or service, whose schedules are ownerless
 * anyway) may choose it; agents cannot.
 */
export const ScheduledTaskRunAs = /* @__PURE__ */ defineSchema(() =>
  z.enum(["creator", "workspace"]),
);

export type ScheduledTaskRunAs = z.infer<typeof ScheduledTaskRunAs>;

/**
 * What a run does when the automation's previous run is still working. Only an
 * automation that continues a chat (`existing_session`, `reusable_session`)
 * can overlap; a run in a new chat runs on its own, except that `skip` drops
 * it while the chat of the automation's previous run is still working.
 * `steer`, the default for new automations, hands this automation's
 * own running turn over at its next model step, like a person's Steer, so the
 * agent sees the new run with the work so far; a turn anyone else started
 * still finishes first, and the run follows it, unless `steersAnyTurn` is set
 * beside it. In a chat, `allow_concurrent`
 * and `buffer_one` both deliver the run when the current turn finishes,
 * together with anything else that waited. `skip` drops a run that finds the
 * chat busy.
 */
export const ScheduledTaskOverlapPolicy = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.enum(["allow_concurrent", "skip", "buffer_one", "steer"]),
);

export type ScheduledTaskOverlapPolicy = z.infer<typeof ScheduledTaskOverlapPolicy>;

/**
 * What a run of an automation that interrupts its chat (`steersAnyTurn`) does
 * there, decided when the run is delivered. `interrupts`: it reaches the chat
 * at its next model step whoever started the turn. The others wait for a turn
 * someone else started, as `steer` alone does, because the automation may not
 * steer the chat (`waits_no_access`), because the chat runs on someone else's
 * personal machine (`waits_personal_machine`), or because this chat itself
 * caused every event of the run (`waits_own_event`).
 */
export const ScheduledTaskRunSteerOutcome = /* @__PURE__ */ defineSchema(() =>
  z.enum(["interrupts", "waits_no_access", "waits_personal_machine", "waits_own_event"]),
);

export type ScheduledTaskRunSteerOutcome = z.infer<typeof ScheduledTaskRunSteerOutcome>;

export const ScheduledTaskTriggerType = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.enum(["scheduled", "manual", "initial", "provider_event", "retry", "repair", "event"]),
);

export type ScheduledTaskTriggerType = z.infer<typeof ScheduledTaskTriggerType>;

export const ScheduledTaskActionKind = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.enum(["agent_turn", "knowledge_source_sync", "app_sync"]),
);

export type ScheduledTaskActionKind = z.infer<typeof ScheduledTaskActionKind>;

const KnowledgeSourceSyncPositiveInteger = /* @__PURE__ */ defineSchema(
  () => primitives.positiveInteger,
);

const KnowledgeSourceSyncNonnegativeInteger = /* @__PURE__ */ defineSchema(
  () => primitives.nonnegativeInteger,
);

export const KnowledgeSourceSyncZeroInteger = /* @__PURE__ */ defineSchema(() =>
  KnowledgeSourceSyncNonnegativeInteger.default(0),
);

export const KnowledgeSourceSyncUuid = /* @__PURE__ */ defineSchema(() => primitives.uuid);

export const KnowledgeSourceSyncSubject = /* @__PURE__ */ defineSchema(() =>
  z.string().min(1).max(1024),
);

const KnowledgeSourceSyncEnabled = /* @__PURE__ */ defineSchema(() =>
  primitives.boolean.default(true),
);

export const KnowledgeSourceSyncDisabled = /* @__PURE__ */ defineSchema(() =>
  primitives.boolean.default(false),
);

export const KnowledgeSourceSyncLimits = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.object({
    maxItems: KnowledgeSourceSyncPositiveInteger.max(10_000).default(500),
    maxBytes: KnowledgeSourceSyncPositiveInteger.max(5_000_000_000).default(500_000_000),
    maxFileBytes: KnowledgeSourceSyncPositiveInteger.max(5_000_000_000).default(100_000_000),
    maxProviderRequests: KnowledgeSourceSyncPositiveInteger.max(10_000).default(1_000),
    maxElapsedSeconds: KnowledgeSourceSyncPositiveInteger.max(3_600).default(300),
    maxConcurrency: KnowledgeSourceSyncPositiveInteger.max(32).default(4),
    maxFailureDetails: KnowledgeSourceSyncPositiveInteger.max(100).default(25),
  }),
);

export type KnowledgeSourceSyncLimits = z.infer<typeof KnowledgeSourceSyncLimits>;

export const KnowledgeSourceSyncConnectionAuthority = /* @__PURE__ */ /* @__PURE__ */ defineSchema(
  () =>
    z.object({
      connectionId: KnowledgeSourceSyncUuid,
      connectionVersion: KnowledgeSourceSyncPositiveInteger,
      providerDomain: z.string().min(1).max(2048),
      kind: z.enum(["oauth2", "api_key", "app_install", "delegated"]),
      ownerSubjectId: KnowledgeSourceSyncSubject,
    }),
);

export type KnowledgeSourceSyncConnectionAuthority = z.infer<
  typeof KnowledgeSourceSyncConnectionAuthority
>;

/**
 * @deprecated Integration Knowledge sync was removed. The shape stays in the
 * public schema until the next SDK major; requests carrying it return 410.
 */
export const KnowledgeSourceSyncAction = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: z.literal("knowledge_source_sync"),
      sourceId: KnowledgeSourceSyncUuid,
      sourceGeneration: KnowledgeSourceSyncNonnegativeInteger,
      sourceLifecycleGeneration: KnowledgeSourceSyncPositiveInteger,
      sourceConfigGeneration: KnowledgeSourceSyncPositiveInteger,
      controlWorkspaceId: KnowledgeSourceSyncUuid,
      providerCoordinationKey: primitives.string.trim().min(1).max(1024),
      connection: KnowledgeSourceSyncConnectionAuthority,
      destination: ScopedKnowledgeScope,
      initiatingSubjectId: KnowledgeSourceSyncSubject,
      allDescendants: KnowledgeSourceSyncEnabled,
      limits: KnowledgeSourceSyncLimits.prefault({}),
    })
    .strict(),
);

export type KnowledgeSourceSyncAction = z.infer<typeof KnowledgeSourceSyncAction>;

export const ScheduledTaskAction = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("agent_turn") }).strict(),
    KnowledgeSourceSyncAction,
    AppSyncAction,
  ]),
);

export type ScheduledTaskAction = z.infer<typeof ScheduledTaskAction>;

/**
 * Day-of-month fields callers send for a monthly schedule. No schedule runs on
 * a day of the month yet: neither the Temporal spec nor the Postgres
 * orchestrator reads one, so an unknown key would be dropped and the schedule
 * would run every day. A value that restricts the days is refused; one that
 * means every day (null, an empty list, "*", or all of 1 to 31 as numbers or
 * Temporal ranges) is what the schedule does anyway, so it is still accepted.
 */
const SCHEDULE_DAY_OF_MONTH_FIELDS = ["daysOfMonth", "dayOfMonth"] as const;

/** Whether a day-of-month value means every day: no restriction at all. */
function everyDayOfMonth(days: unknown): boolean {
  if (days === null || days === "*") return true;
  const items = Array.isArray(days) ? days : [days];
  if (items.length === 0) return true;
  const covered = new Set<number>();
  for (const item of items) {
    const range =
      typeof item === "number"
        ? { start: item, end: item, step: 1 }
        : item && typeof item === "object"
          ? (item as { start?: unknown; end?: unknown; step?: unknown })
          : null;
    const start = range?.start;
    const end = range?.end ?? start;
    // Temporal reads a step below 1 (or none) as 1.
    const step =
      range?.step === undefined || (Number.isInteger(range.step) && (range.step as number) < 1)
        ? 1
        : range.step;
    // Only a plain, in-range value can mean every day; anything else is refused.
    if (
      ![start, end, step].every(Number.isInteger) ||
      (start as number) < 1 ||
      (end as number) < (start as number) ||
      (end as number) > 31 ||
      (step as number) < 1
    )
      return false;
    for (let day = start as number; day <= (end as number); day += step as number) covered.add(day);
  }
  for (let day = 1; day <= 31; day += 1) if (!covered.has(day)) return false;
  return true;
}

function refuseScheduleDayOfMonth(value: unknown, context: z.RefinementCtx): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  for (const field of SCHEDULE_DAY_OF_MONTH_FIELDS) {
    const days: unknown = (value as Record<string, unknown>)[field];
    if (days === undefined || everyDayOfMonth(days)) continue;
    context.addIssue({
      code: "custom",
      path: [field],
      message: `Schedules can't run on days of the month yet, so ${field} can't be saved. Use daysOfWeek for a weekly schedule, or an interval.`,
      // Not fatal: inside a union (the create request) the branch the caller
      // meant is still the one reported, with this message.
      continue: true,
    });
  }
  return value;
}

const ScheduledTaskScheduleSpecShapes = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("manual") }).strict(),
    z.object({
      type: z.literal("once"),
      runAt: primitives.string.datetime({ offset: true }),
      timeZone: primitives.nonEmptyString.default("UTC"),
    }),
    z.object({
      type: z.literal("interval"),
      everySeconds: primitives.positiveInteger,
      startAt: primitives.string.datetime({ offset: true }).optional(),
      endAt: primitives.string.datetime({ offset: true }).optional(),
    }),
    z.object({
      type: z.literal("calendar"),
      timeZone: primitives.nonEmptyString.default("UTC"),
      hour: z.number().int().min(0).max(23),
      minute: z.number().int().min(0).max(59),
      daysOfWeek: z
        .array(
          z.enum(["SUNDAY", "MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY"]),
        )
        .min(1)
        .optional(),
    }),
  ]),
);

/**
 * When an automation runs. Read as the shapes above; a day of the month is
 * refused with a clear issue instead of being dropped (see
 * SCHEDULE_DAY_OF_MONTH_FIELDS). The published JSON Schema is the shapes'.
 */
export const ScheduledTaskScheduleSpec = /* @__PURE__ */ defineSchema(() =>
  z.preprocess<unknown, typeof ScheduledTaskScheduleSpecShapes, ScheduledTaskScheduleSpecInput>(
    refuseScheduleDayOfMonth,
    ScheduledTaskScheduleSpecShapes,
  ),
);

export type ScheduledTaskScheduleSpec = z.infer<typeof ScheduledTaskScheduleSpec>;

type ScheduledTaskScheduleSpecInput = z.input<typeof ScheduledTaskScheduleSpecShapes>;
