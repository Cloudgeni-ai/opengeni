import { AUTOMATIC_SESSION_TITLE_FALLBACK, type ScheduledTask } from "@opengeni/contracts";
import {
  type ProductUsageMetricsSink,
  recordSessionCreated,
  scheduledSlackBotConnectionId,
} from "@opengeni/core";
import {
  type Database,
  SessionAgentNotFoundError,
  SessionSpawnDeniedDbError,
  bindScheduledTaskRunSessionInTransaction,
  getSession,
  markScheduledTaskRunSkippedIfQueued,
  type requireSession,
  updateSessionTitleWithEvent,
} from "@opengeni/db";
import { createHash } from "node:crypto";
import { scheduledTaskSessionTitle } from "../scheduled-task-title";
import { ScheduledRunTerminalAuthorityError } from "./dispatch-outcomes";
import { IncidentTelemetryPreflightBlockedError } from "./incident-telemetry";

export function scheduledTaskGeneratedSessionCreateIdempotencyKey(producerKey: string): string {
  const digest = createHash("sha256")
    .update("scheduled-task-run\0", "utf8")
    .update(producerKey, "utf8")
    .digest("hex");
  return `scheduled-task-run:${digest}`;
}

/**
 * Display title for a session the scheduler generates for a task.
 *
 * A scheduled session's `initialMessage` is the task prompt, byte-identical for
 * every run. The task name is the short human-chosen label that actually
 * identifies it, so that is the title.
 *
 * The title is the task name and NOTHING else. It deliberately does not name the
 * run's fire instant, for two independent reasons:
 *
 *   - No run mode guarantees one run per session. `reusable_session` generates
 *     its session on the first fire and then reuses it forever, and even under
 *     `new_session_per_run` alert-occurrence redelivery converges several runs
 *     onto one canonical responder session. `existing_session` never generates a
 *     session at all, so the scheduler never titles one. A run-specific fact
 *     frozen into the title is therefore right for the generating run and a lie
 *     for every run that lands in the same session afterwards.
 *   - A title is one stored string shown to every viewer, while every surface
 *     that renders a run's fire instant renders it viewer-local: the rail row
 *     prints the title beside `relativeTimeLabel(session.updatedAt)`, and the
 *     Schedules run list prints `formatTimestamp(run.firedAt)`, which is
 *     `toLocaleString()`. A wall clock stored in the title therefore disagrees
 *     with the time printed next to it for every viewer outside whichever zone
 *     it was rendered in. The task's own `timeZone` is no escape: it labels the
 *     schedule rule ("Mon Wed 09:00 Europe/Oslo"), not the rendering of a run,
 *     which stays viewer-local. No stored clock can agree with a viewer-local
 *     one, so the title carries none and the instant stays on the surfaces that
 *     already render it correctly.
 *
 * Dropping the clock settles the determinism constraint outright rather than
 * working around it: the same run titled by the normal dispatch or by a later
 * recovery in a different worker process derives one string from `task.name`
 * alone, with no Intl call and so no host ICU or tzdata build to make the two
 * texts differ.
 */
/** A scheduler-generated run session: a service-created root session. */
export function recordScheduledSessionCreated(
  observability: ProductUsageMetricsSink | undefined,
): void {
  recordSessionCreated(observability, {
    surface: "scheduled",
    createdByKind: "service",
    parentSessionId: null,
  });
}

/**
 * Title a session the scheduler generated, and emit the same `session.title_set`
 * event every other title write in the product emits.
 *
 * This uses the same database operation as `@opengeni/core`
 * `updateSessionTitle`: the clobber/CAS guarded row update and its identical
 * `session.title_set` append commit together under the session event lock. A
 * newer writer therefore cannot land between the authoritative row change and
 * an older event. Without the event a live subscriber sees nothing:
 * `packages/react/src/hooks/use-session.ts` patches an open session's title
 * exclusively on `session.title_set`, so a bare row write leaves the viewer on
 * the stale title until an unrelated refetch.
 *
 * The core wrapper itself is not called, because its only additional behavior is
 * `requireSessionAuthorization(grant, ...)` - a check on an HTTP/MCP caller's
 * grant. The scheduler has no such grant; it is naming a session it just created
 * itself moments earlier. Satisfying that gate would mean fabricating a subject,
 * and the gate would then answer for it: a session later transitioned to
 * `user_private` denies any actor whose subject is not the owner
 * (`packages/core/src/session-authorization.ts`), which would turn naming a
 * session into a way to fail a dispatch. Authorization belongs to callers with
 * grants; the durable write and its event are the part that is shared.
 *
 * Only the neutral create fallback is replaced. A keyed create replay can hand
 * back a session that has already run, and recovery re-enters this path for a
 * session the dead dispatch may already have titled; in both cases whatever the
 * agent or a human chose is newer truth than this stamp. The fallback check is
 * part of the UPDATE itself, not a stale session-object precheck, so a title
 * committed between dispatch read and stamp cannot be overwritten.
 *
 * `source: "agent"` is deliberate, and is the only system-assigned value the
 * schema offers (`Session.titleSource` is "user" | "agent" | null). The database
 * clobber guard pins only a `user` title, so this title still lets the agent
 * rename its own session through set_session_title, and a human rename still
 * wins permanently. Writing "user" here would quietly make every scheduled
 * session unrenameable by the agent that runs in it.
 *
 * Returns the appended events so the caller can route them through the same
 * defer-or-publish path as every other event this dispatch produces.
 */
export async function stampScheduledSessionTitle(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    taskName: string;
  },
): Promise<Awaited<ReturnType<typeof updateSessionTitleWithEvent>>["events"]> {
  const title = scheduledTaskSessionTitle(input.taskName);
  const result = await updateSessionTitleWithEvent(db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    title,
    source: "agent",
    expectedCurrent: {
      title: AUTOMATIC_SESSION_TITLE_FALLBACK,
      source: "agent",
    },
  });
  return result.events;
}

/** Defensive backstop for the API-level Slack binding guard. */
export function assertReusableSessionBindingMatches(
  session: { metadata: Record<string, unknown> },
  task: Pick<ScheduledTask, "runMode" | "agentConfig">,
): void {
  // Existing-chat messages use the target policy frozen at admission. Task
  // creation defaults are not an additional authority or binding constraint.
  if (task.runMode === "existing_session") return;
  if (
    scheduledSlackBotConnectionId(session.metadata) !==
    (task.agentConfig.slackBotConnectionId ?? null)
  ) {
    throw new ScheduledRunTerminalAuthorityError(
      "scheduled_reusable_binding_changed",
      "scheduled task Opengeni Slack bot binding does not match its reusable session",
    );
  }
}

/**
 * Bind a run to the existing chat it runs in. The run's admission saw the chat
 * live, but a person may cancel it before this bind: the bind then refuses
 * (SQLSTATE 42501, like a rejected authority proof). That occurrence settles
 * as skipped `session_cancelled`, as a cancel seen at admission does, and
 * never as `scheduled_run_authority_proof_rejected`, which tells the schedule's
 * owner their access changed.
 */
export async function bindScheduledRunToExistingSession(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    runId: string;
    session: Pick<Awaited<ReturnType<typeof requireSession>>, "id" | "status">;
  },
): Promise<"bound" | "cancelled"> {
  const skipCancelled = async () => {
    // The run never got this chat, so it settles without one.
    await markScheduledTaskRunSkippedIfQueued(db, {
      workspaceId: input.workspaceId,
      runId: input.runId,
      sessionId: null,
      error: "session_cancelled",
    });
    return "cancelled" as const;
  };
  if (input.session.status === "cancelled") return await skipCancelled();
  try {
    await bindScheduledTaskRunSessionInTransaction(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      runId: input.runId,
      sessionId: input.session.id,
    });
    return "bound";
  } catch (error) {
    const current = await getSession(db, input.workspaceId, input.session.id).catch(
      () => undefined,
    );
    if (current?.status === "cancelled") return await skipCancelled();
    throw error;
  }
}

export function scheduledRunRecoveryTerminalError(
  error: unknown,
): ScheduledRunTerminalAuthorityError | null {
  if (
    error instanceof Error &&
    "cause" in error &&
    error.cause !== undefined &&
    error.cause !== error
  ) {
    const nested = scheduledRunRecoveryTerminalError(error.cause);
    if (nested) return nested;
  }
  if (error instanceof ScheduledRunTerminalAuthorityError) return error;
  if (error instanceof IncidentTelemetryPreflightBlockedError) {
    return new ScheduledRunTerminalAuthorityError(
      `scheduled_incident_${error.reason}`,
      error.message,
    );
  }
  if (error instanceof SessionSpawnDeniedDbError) {
    return new ScheduledRunTerminalAuthorityError("scheduled_session_spawn_denied", error.message);
  }
  // The run's agent was deleted, or made Only me where this run is not its
  // owner's Only me chat. Every attempt would be refused the same way.
  if (error instanceof SessionAgentNotFoundError) {
    return new ScheduledRunTerminalAuthorityError("scheduled_agent_unavailable", error.message);
  }
  if (error instanceof Error && error.message.startsWith("Session not found:")) {
    return new ScheduledRunTerminalAuthorityError(
      "scheduled_target_session_unavailable",
      error.message,
    );
  }
  if (typeof error === "object" && error !== null && "status" in error && error.status === 422) {
    return new ScheduledRunTerminalAuthorityError(
      "scheduled_slack_authority_unavailable",
      error instanceof Error ? error.message : "scheduled Slack authority is unavailable",
    );
  }
  if (typeof error === "object" && error !== null && "code" in error && error.code === "42501") {
    return new ScheduledRunTerminalAuthorityError(
      "scheduled_run_authority_proof_rejected",
      error instanceof Error ? error.message : "scheduled run authority proof was rejected",
    );
  }
  return null;
}
