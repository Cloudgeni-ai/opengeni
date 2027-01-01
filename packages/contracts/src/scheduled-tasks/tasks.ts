import { z } from "zod";
import * as primitives from "../primitives";
import { TurnInitiator, TurnInitiatorContext } from "../access/principals";
import { SessionVisibility } from "../access/user-resources";
import { defineSchema } from "../define-schema";
import { ScheduledTaskEvents } from "../event-triggers";
import { FIRST_PARTY_MCP_TOOL_NAMES, FirstPartyMcpToolName } from "../tools/first-party-tools";
import { VaultPolicy } from "../vaults";
import { ScheduledTaskAgentConfig } from "./agent-config";
import {
  ScheduledTaskAction,
  ScheduledTaskOverlapPolicy,
  ScheduledTaskRunMode,
  ScheduledTaskRunStatus,
  ScheduledTaskScheduleSpec,
  ScheduledTaskStatus,
  ScheduledTaskTriggerType,
} from "./schedule";

/** One connector named in a scheduled task's access report. */
export const ScheduledTaskAccessConnector = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: z.string().min(1).max(256),
      name: z.string().min(1).max(256),
    })
    .strict(),
);

export type ScheduledTaskAccessConnector = z.infer<typeof ScheduledTaskAccessConnector>;

export const SCHEDULED_TASK_ACCESS_CONNECTORS_MAX = 64;

/**
 * What a scheduled task's saved tools lack compared with what its owner would
 * get by saving it again now, plus the accounts a person pinned that can no
 * longer be used. A separate-agent task saves its connectors and (when an
 * agent created it, migration 0428) its Opengeni tool policy; connector
 * accounts are never saved, they follow the owner's current accounts at each
 * run unless a person pinned one. This read-only projection names what
 * `POST .../scheduled-tasks/:taskId/refresh-access` would add or remove; the
 * refresh adds only the Opengeni permissions those named tools need and drops
 * frozen permissions the refreshing person no longer holds.
 *
 * Present only for a viewer who can act on it: the task owner, or anyone who
 * manages schedules for a task without an owner. `null` or absent means there
 * is nothing to refresh or the viewer cannot refresh it.
 */
export const ScheduledTaskPolicyDrift = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Workspace default connectors that new schedules get and this one lacks. */
      missingConnectors: z
        .array(ScheduledTaskAccessConnector)
        .max(SCHEDULED_TASK_ACCESS_CONNECTORS_MAX),
      /** Connectors this schedule names that this workspace no longer sets up; refresh drops them. */
      unavailableConnectors: z
        .array(ScheduledTaskAccessConnector)
        .max(SCHEDULED_TASK_ACCESS_CONNECTORS_MAX),
      /** Default Opengeni tools missing from an agent-created task's frozen tools. */
      missingOpenGeniTools: z.array(FirstPartyMcpToolName).max(FIRST_PARTY_MCP_TOOL_NAMES.length),
      /**
       * Connectors whose pinned account can no longer be used. Runs continue
       * without them (or are skipped when the schedule requires its pinned
       * accounts) until a person pins another account or unpins them.
       */
      unavailableAccounts: z
        .array(ScheduledTaskAccessConnector)
        .max(SCHEDULED_TASK_ACCESS_CONNECTORS_MAX),
      /** Whether this viewer may run the refresh (a signed-in person, not a key or agent). */
      canRefresh: primitives.boolean,
    })
    .strict(),
);

export type ScheduledTaskPolicyDrift = z.infer<typeof ScheduledTaskPolicyDrift>;

export const SCHEDULED_TASK_ACCOUNT_PLAN_ACCOUNTS_MAX = 32;

/** One connector account a scheduled run would act as. */
export const ScheduledTaskAccountPlanAccount = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      connectionId: primitives.uuid,
      label: z.string().min(1).max(512),
      /** `personal`: the schedule owner's own account. `shared`: a workspace account. */
      scope: z.enum(["personal", "shared"]),
    })
    .strict(),
);

export type ScheduledTaskAccountPlanAccount = z.infer<typeof ScheduledTaskAccountPlanAccount>;

/**
 * One of the owner's accounts for a connector whose sign-in stopped working
 * (it expired, was revoked at the provider or could not be refreshed). A run
 * can't use it until someone signs in again.
 */
export const ScheduledTaskAccountPlanSignedOutAccount = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      connectionId: primitives.uuid,
      label: z.string().min(1).max(512),
      /** `personal`: the schedule owner's own account. `shared`: a workspace account. */
      scope: z.enum(["personal", "shared"]),
      /** `needs_reauth`: someone must sign in again. Readers must tolerate new values. */
      status: z.enum(["needs_reauth"]),
    })
    .strict(),
);

export type ScheduledTaskAccountPlanSignedOutAccount = z.infer<
  typeof ScheduledTaskAccountPlanSignedOutAccount
>;

/**
 * Whether a run starting now could use a connector, in one word:
 * - `ready`: a run uses the accounts it should. In `default` mode this is so
 *   whenever any account works, even if another one is signed out (it is
 *   still named in `signedOutAccounts`).
 * - `signed_out`: a pinned account, or in `default` mode the only accounts a
 *   run could use, stopped working; signing in again fixes it (see
 *   `signedOutAccounts`).
 * - `pin_unavailable`: a pinned account is gone for another reason (for
 *   example it was disconnected).
 * - `not_connected`: there is no account to use.
 * Readers must tolerate new values.
 */
export const ScheduledTaskAccountPlanConnectorState = /* @__PURE__ */ defineSchema(() =>
  z.enum(["ready", "signed_out", "pin_unavailable", "not_connected"]),
);

export type ScheduledTaskAccountPlanConnectorState = z.infer<
  typeof ScheduledTaskAccountPlanConnectorState
>;

export const ScheduledTaskAccountPlanConnector = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: z.string().min(1).max(256),
      name: z.string().min(1).max(256),
      /**
       * The domain the connector reaches, such as `contoso.crm4.dynamics.com`,
       * so two connectors with the same name can be told apart. A domain only,
       * never a URL. Absent from older servers.
       */
      address: z.string().min(1).max(256).optional(),
      /** See {@link ScheduledTaskAccountPlanConnectorState}. Absent from older servers. */
      state: ScheduledTaskAccountPlanConnectorState.optional(),
      /**
       * `default`: each run uses the owner's current accounts for this
       * connector. `pinned`: a person chose the accounts; runs use only those.
       */
      mode: z.enum(["default", "pinned"]),
      /**
       * The accounts a run would use if it started now. Empty when none can be
       * used: a run then goes without this connector (or, for a pinned connector
       * on a schedule that requires its pinned accounts, is skipped).
       */
      accounts: z
        .array(ScheduledTaskAccountPlanAccount)
        .max(SCHEDULED_TASK_ACCOUNT_PLAN_ACCOUNTS_MAX),
      /** Pinned accounts that can no longer be used. Always empty in `default` mode. */
      unavailablePins: z
        .array(z.object({ connectionId: primitives.uuid }).strict())
        .max(SCHEDULED_TASK_ACCOUNT_PLAN_ACCOUNTS_MAX),
      /**
       * Accounts a run would use but whose sign-in stopped working: in
       * `default` mode every such account of the owner (and shared ones), in
       * `pinned` mode only pinned ones. Absent from older servers.
       */
      signedOutAccounts: z
        .array(ScheduledTaskAccountPlanSignedOutAccount)
        .max(SCHEDULED_TASK_ACCOUNT_PLAN_ACCOUNTS_MAX)
        .optional(),
    })
    .strict(),
);

export type ScheduledTaskAccountPlanConnector = z.infer<typeof ScheduledTaskAccountPlanConnector>;

/**
 * Which connector accounts a run of this schedule would use if it started
 * now, per connector: Default (the owner's current accounts) or Pinned (the
 * accounts a person chose), resolved at read time from the owner's live
 * connections. Nothing here is stored; runs resolve again when they start.
 * Connectors whose credentials an embedding host supplies are not listed.
 */
export const ScheduledTaskAccountPlan = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      connectors: z
        .array(ScheduledTaskAccountPlanConnector)
        .max(SCHEDULED_TASK_ACCESS_CONNECTORS_MAX),
    })
    .strict(),
);

export type ScheduledTaskAccountPlan = z.infer<typeof ScheduledTaskAccountPlan>;

/**
 * What blocks a schedule. `paused`: no later run could start until a person
 * acts, so the schedule paused itself; resume it once the cause is fixed.
 * `notified`: its scheduled runs kept failing or being skipped and its owner
 * was told once; it keeps running. `message` says what would unblock it.
 */
export const ScheduledTaskBlocker = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      state: z.enum(["paused", "notified"]),
      /** Stable machine reason, such as `scheduled_session_paused`. Readers must tolerate new ones. */
      reason: z.string().min(1).max(128),
      message: z.string().min(1).max(1000),
      /** The run that showed the blocker (the first of a failing streak). */
      runId: primitives.uuid,
      since: primitives.string,
    })
    .strict(),
);

export type ScheduledTaskBlocker = z.infer<typeof ScheduledTaskBlocker>;

/** How many of an automation's newest finished runs its run summary counts. */
export const SCHEDULED_TASK_RUN_SUMMARY_WINDOW = 20;

/** A run as an automation's run summary names it: what happened and when. */
export const ScheduledTaskRunSummaryRun = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      status: ScheduledTaskRunStatus,
      triggerType: ScheduledTaskTriggerType,
      firedAt: primitives.string,
      completedAt: primitives.nullableString,
      /** The run's stable reason code when it failed or was skipped, as on the run itself. */
      error: z.string().max(1000).nullable(),
    })
    .strict(),
);

export type ScheduledTaskRunSummaryRun = z.infer<typeof ScheduledTaskRunSummaryRun>;

/**
 * An automation's recent run history, read from its run records: counts over
 * its newest finished runs (at most {@link SCHEDULED_TASK_RUN_SUMMARY_WINDOW};
 * the success rate is `succeeded / (succeeded + failed)`), its newest run of
 * any status, and its newest failed run among those counted runs.
 */
export const ScheduledTaskRunSummary = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      recent: z
        .object({
          /** Finished runs counted: succeeded, failed and skipped. */
          total: primitives.nonnegativeInteger,
          succeeded: primitives.nonnegativeInteger,
          failed: primitives.nonnegativeInteger,
          /** Runs the scheduler did not start, for example because the chat was busy. */
          skipped: primitives.nonnegativeInteger,
        })
        .strict(),
      /** The newest run, whatever its status; null when it has never run. */
      lastRun: ScheduledTaskRunSummaryRun.nullable(),
      /** The newest failed run among the counted runs; null when none of them failed. */
      lastFailure: ScheduledTaskRunSummaryRun.nullable(),
    })
    .strict(),
);

export type ScheduledTaskRunSummary = z.infer<typeof ScheduledTaskRunSummary>;

export const ScheduledTask = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    accountId: primitives.uuid,
    workspaceId: primitives.uuid,
    name: primitives.string,
    /** Immutable execution owner; null for workspace/service tasks. */
    ownerSubjectId: z.string().min(1).nullable(),
    /**
     * Who can see this schedule. `workspace`: everyone in the workspace (only the
     * owner can change or run it). `private`: only its owner; its runs create
     * Only me chats owned by that person.
     */
    visibility: SessionVisibility.default("workspace"),
    status: ScheduledTaskStatus,
    schedule: ScheduledTaskScheduleSpec,
    temporalScheduleId: primitives.string,
    runMode: ScheduledTaskRunMode,
    overlapPolicy: ScheduledTaskOverlapPolicy,
    /**
     * Present and true when a run also takes over from a turn someone else
     * started. Counts only with `overlapPolicy: "steer"` in a chat it continues.
     */
    steersAnyTurn: z.literal(true).optional(),
    action: ScheduledTaskAction.default({ kind: "agent_turn" }),
    agentConfig: ScheduledTaskAgentConfig,
    createdBy: TurnInitiator.default({
      kind: "service",
      subjectId: "unattributed-legacy",
    }),
    createdByContext: TurnInitiatorContext.default({}),
    authorityRevision: primitives.positiveInteger.default(1),
    executionDigest: primitives.string.regex(/^[0-9a-f]{64}$/u),
    reusableSessionId: primitives.nullableUuid,
    targetSessionId: primitives.nullableUuid.default(null),
    // The rig each run binds to (M3). Stored on the task; the ACTIVE version is
    // resolved PER FIRE (at dispatch), so a task always runs the rig's current
    // version rather than one frozen at task-create time. Null ⇒ rig-less runs.
    rigId: primitives.nullableUuid.default(null),
    /** Vaults every run may resolve secret references from (the task vault is always included). */
    vaultPolicy: VaultPolicy.default({ mode: "all" }),
    metadata: z.record(primitives.string, z.unknown()),
    /**
     * Present and true when the task was created locked: only its creator (the
     * same key or signed service identity) can change, run, resume or delete
     * it, never an agent. A workspace admin can still pause it.
     */
    creatorLocked: z.literal(true).optional(),
    createdAt: primitives.string,
    updatedAt: primitives.string,
    /** Read-only response projection; never stored and never execution authority. */
    policyDrift: ScheduledTaskPolicyDrift.nullable().optional(),
    /**
     * Read-only response projection for a viewer who can act on the task (the
     * same viewers as `policyDrift`); never stored and never execution
     * authority. Absent when it could not be computed.
     */
    accountPlan: ScheduledTaskAccountPlan.optional(),
    /**
     * Read-only response projection: why this schedule paused itself
     * (`paused`, shown while it stays paused) or why its owner was told its
     * runs keep failing or being skipped (`notified`, shown while it stays
     * active and until a run succeeds). Absent when nothing blocks it.
     */
    blocker: ScheduledTaskBlocker.optional(),
    /**
     * Read-only response projection: its recent run history (see
     * {@link ScheduledTaskRunSummary}). On a single automation's get, update,
     * pause and resume; on the list only with `include=runSummary`. Null when
     * it could not be read; absent when not asked for, and from older servers.
     */
    runSummary: ScheduledTaskRunSummary.nullable().optional(),
    /**
     * Read-only response projection: the automation's event triggers and
     * event run policy. Absent when it has no event triggers.
     */
    events: ScheduledTaskEvents.optional(),
  }),
);

export type ScheduledTask = z.infer<typeof ScheduledTask>;

/**
 * What an admin sees of someone else's Only me schedule: that it exists, whose
 * it is, how often it runs and what it costs. Never its name, prompt, settings
 * or runs. An admin can pause it.
 */
export const PrivateScheduledTaskSummary = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      ownerSubjectId: primitives.nonEmptyString,
      /** The owner's display name or email, when known. */
      ownerName: primitives.nullableString,
      status: ScheduledTaskStatus,
      schedule: ScheduledTaskScheduleSpec,
      lastRunAt: primitives.nullableString,
      /** Usage of this schedule's runs over the last 30 days. */
      last30Days: z
        .object({
          runs: primitives.nonnegativeInteger,
          creditUsd: z.number().nonnegative(),
          estimatedProviderUsd: z.number().nonnegative(),
        })
        .strict(),
      createdAt: primitives.string,
    })
    .strict(),
);

export type PrivateScheduledTaskSummary = z.infer<typeof PrivateScheduledTaskSummary>;

/**
 * What the owner of an automation still sees of it when it continues a chat
 * that is Only me to someone else. Nothing about the chat or the runs. They can
 * pause or delete it.
 */
export const HiddenChatScheduledTask = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      name: primitives.string,
      status: ScheduledTaskStatus,
      schedule: ScheduledTaskScheduleSpec,
      createdAt: primitives.string,
      lastRunAt: primitives.nullableString,
    })
    .strict(),
);

export type HiddenChatScheduledTask = z.infer<typeof HiddenChatScheduledTask>;

export const ListHiddenChatScheduledTasksResponse = /* @__PURE__ */ /* @__PURE__ */ defineSchema(
  () => z.object({ schedules: z.array(HiddenChatScheduledTask) }).strict(),
);

export type ListHiddenChatScheduledTasksResponse = z.infer<
  typeof ListHiddenChatScheduledTasksResponse
>;

export const ListPrivateScheduledTaskSummariesResponse =
  /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
    z.object({ schedules: z.array(PrivateScheduledTaskSummary) }).strict(),
  );

export type ListPrivateScheduledTaskSummariesResponse = z.infer<
  typeof ListPrivateScheduledTaskSummariesResponse
>;

/**
 * A pinned connector account an admitted run could not use. The run went
 * ahead without that connector; it never substitutes another account.
 */
export const ScheduledTaskDegradedAccount = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      serverId: z.string().min(1).max(256),
      /** Null when the whole connector became unusable (for example the owner lost access). */
      connectionId: primitives.nullableUuid,
      reason: z.enum([
        "connector_unavailable",
        "account_not_visible",
        "account_inactive",
        "account_mismatch",
        "selection_unavailable",
        "owner_access_unavailable",
      ]),
    })
    .strict(),
);

export type ScheduledTaskDegradedAccount = z.infer<typeof ScheduledTaskDegradedAccount>;

export const ScheduledTaskDegradedAccounts = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.array(ScheduledTaskDegradedAccount).max(128),
);
