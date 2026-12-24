import {
  type SessionBackgroundCommand,
  type SessionBackgroundCommandActivity,
  type SessionBackgroundCommandReconciliation,
  SessionCommandFailure,
} from "@opengeni/contracts";
import { type SQL, and, asc, desc, eq, getTableColumns, inArray, isNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  readByIdInRlsContext,
  withRlsContext,
  withSessionActivityRlsContext,
} from "../database";
import { anyOf } from "../sql-arrays";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import type { SessionCommandIdentity } from "./identity";

/** Reconciliation outcomes under which the retained process cannot currently be
 * observed. This is a read projection and a probe-backoff hint only; it is never
 * containment policy or exit proof. */
export const UNOBSERVABLE_RETAINED_PROCESS_OUTCOMES = [
  "process_observation_unavailable",
  "quarantined_process_observation_unavailable",
  "provider_binding_missing",
  "quarantined_provider_binding_missing",
  "provider_binding_mismatch",
  "quarantined_provider_binding_mismatch",
] as const;

export function unobservableRetainedProcessOutcomeSql(outcome: SQL): SQL<boolean> {
  return sql<boolean>`${outcome} in (${sql.join(
    UNOBSERVABLE_RETAINED_PROCESS_OUTCOMES.map((value) => sql`${value}`),
    sql`, `,
  )})`;
}

const commandObservationUnavailable = sql<boolean>`
  ${schema.sessionBackgroundCommands.state} in ('running','stopping') and (
    (${schema.sessionBackgroundCommands.provider} = 'connected_machine'
      and coalesce(${schema.sessionBackgroundCommands.lastReconcileOutcome}
        in ('provider_offline', 'provider_error'), false))
    or exists (
      select 1 from sandbox_retained_processes process
      where process.id = ${schema.sessionBackgroundCommands.retainedProcessId}
        and process.account_id = ${schema.sessionBackgroundCommands.accountId}
        and process.workspace_id = ${schema.sessionBackgroundCommands.workspaceId}
        and process.session_id = ${schema.sessionBackgroundCommands.sessionId}
        and process.state = 'active'
        and ${unobservableRetainedProcessOutcomeSql(sql`process.last_reconcile_outcome`)}))`;

const commandReadColumns = {
  ...getTableColumns(schema.sessionBackgroundCommands),
  observationUnavailable: commandObservationUnavailable,
};

/**
 * The session background commands a model or person may see, wait on, read,
 * stop, count or be woken by: every command except an internal operation the
 * platform owns (a row with a `purpose`, such as a workspace file transfer job
 * on a Connected Machine or compute sandbox, migration 2075). Every such read
 * filters with this, or with {@link visibleBackgroundCommandAs} in SQL that
 * names the table by an alias; internal rows are only claimed and settled by
 * the reconciler, which never turns them into events, model input or wakes.
 */
export const visibleBackgroundCommand: SQL = isNull(schema.sessionBackgroundCommands.purpose);

/** {@link visibleBackgroundCommand} for SQL that names the table `alias`. */
export function visibleBackgroundCommandAs(alias: "command" | "b"): SQL {
  return sql`${sql.identifier(alias)}.purpose is null`;
}

function connectedCommandReconciliation(
  row: typeof schema.sessionBackgroundCommands.$inferSelect,
): SessionBackgroundCommandReconciliation {
  const outcome = row.lastReconcileOutcome;
  const observedAt = row.reconcileProofObservedAt?.toISOString();
  return {
    // Legacy diagnostic text is not a public message or a routing locator.
    lastOutcome:
      outcome === null ? null : /^[a-z][a-z0-9_]{0,63}$/.test(outcome) ? outcome : "unknown",
    attempts: row.reconcileAttempts,
    dueAt: row.reconcileAfter.toISOString(),
    claimedAt: row.reconcileClaimedAt?.toISOString() ?? null,
    terminalProof:
      observedAt && row.reconcileProofOutcome === "exited" && row.reconcileProofExitCode !== null
        ? { outcome: "exited", exitCode: row.reconcileProofExitCode, observedAt }
        : observedAt && row.reconcileProofOutcome === "lost"
          ? { outcome: "lost", exitCode: null, observedAt }
          : null,
  };
}

export function mapCommand(
  row: typeof schema.sessionBackgroundCommands.$inferSelect & { observationUnavailable?: boolean },
): SessionBackgroundCommand {
  const terminal = row.state === "exited" || row.state === "lost";
  const legacyFailureCode =
    row.provider === "connected_machine"
      ? /^op_failure_([A-Za-z0-9_-]{1,128})$/.exec(row.settlementReason ?? "")?.[1]
      : undefined;
  // Application writes validate exact detail bounds. Older/restored rows may
  // meet the wider storage envelope without meeting that contract: preserve
  // failure truth and readable output rather than throwing on every read.
  const storedFailure = row.runnerFailure
    ? SessionCommandFailure.safeParse(row.runnerFailure)
    : null;
  const failure = !terminal
    ? undefined
    : row.runnerFailure
      ? storedFailure?.success
        ? storedFailure.data
        : {
            code: /^[A-Za-z0-9_-]{1,128}$/.test(row.runnerFailure.code)
              ? row.runnerFailure.code
              : "INVALID_RUNNER_FAILURE",
            detail: {
              metadata_error: "Stored runner failure details do not match the retained contract.",
            },
            retryable: false as const,
          }
      : legacyFailureCode
        ? { code: legacyFailureCode, retryable: false as const }
        : undefined;
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    provider: row.provider,
    state: row.state,
    ...(!terminal && row.observationUnavailable
      ? { observationStatus: "unavailable" as const }
      : {}),
    ...(row.provider === "connected_machine"
      ? { reconciliation: connectedCommandReconciliation(row) }
      : {}),
    commandPreview: row.commandPreview,
    ...(row.commandText !== null ? { commandText: row.commandText } : {}),
    cancelRequestedAt: row.cancelRequestedAt?.toISOString() ?? null,
    exitCode: row.exitCode ?? null,
    settlementReason: row.settlementReason ?? null,
    ...(failure ? { failure } : {}),
    ...(row.provider === "connected_machine" && row.backgroundChildrenStopped
      ? { backgroundChildrenStopped: true as const }
      : {}),
    startedAt: row.startedAt.toISOString(),
    settledAt: row.settledAt?.toISOString() ?? null,
    completionObservedAt: row.completionObservedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function backgroundCommandActivityForSessions(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionIds: string[] },
): Promise<Map<string, SessionBackgroundCommandActivity>> {
  if (input.sessionIds.length === 0) return new Map();
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .select({
          sessionId: schema.sessionBackgroundCommands.sessionId,
          count: sql<number>`count(*)::int`,
          stoppingCount: sql<number>`count(*) filter (where ${schema.sessionBackgroundCommands.state} = 'stopping')::int`,
          unavailableCount: sql<number>`count(*) filter (where ${commandObservationUnavailable})::int`,
        })
        .from(schema.sessionBackgroundCommands)
        .where(
          and(
            eq(schema.sessionBackgroundCommands.workspaceId, input.workspaceId),
            anyOf(schema.sessionBackgroundCommands.sessionId, input.sessionIds),
            inArray(schema.sessionBackgroundCommands.state, ["running", "stopping"]),
            visibleBackgroundCommand,
          ),
        )
        .groupBy(schema.sessionBackgroundCommands.sessionId);
      return new Map(
        rows.map((row) => [
          row.sessionId,
          {
            state: Number(row.stoppingCount) > 0 ? ("stopping" as const) : ("running" as const),
            count: Number(row.count),
            ...(Number(row.unavailableCount) > 0
              ? { unavailableCount: Number(row.unavailableCount) }
              : {}),
          },
        ]),
      );
    },
  );
}

/**
 * Whether a background command of this session is still running on this
 * exact managed box (sandbox group, lease epoch and provider instance, on the
 * session's home route). Run credentials kept for background commands after
 * their turn are renewed only while this holds.
 */
export async function sessionHasRunningBackgroundCommandOnBox(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    sandboxGroupId: string;
    leaseEpoch: number;
    providerInstanceId: string;
  },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb.execute<{ found: number }>(sql`
        select 1 as found
        from session_background_commands command
        join sandbox_retained_processes process
          on process.id = command.retained_process_id
         and process.workspace_id = command.workspace_id
        join sessions session
          on session.workspace_id = command.workspace_id
         and session.id = command.session_id
        where command.workspace_id = ${input.workspaceId}
          and command.session_id = ${input.sessionId}
          and command.provider = 'managed'
          and command.state = 'running'
          and process.state = 'active'
          and process.sandbox_group_id = ${input.sandboxGroupId}
          and process.lease_epoch = ${input.leaseEpoch}
          and process.provider_instance_id = ${input.providerInstanceId}
          and process.route_target_id is null
          and session.sandbox_group_id = ${input.sandboxGroupId}
        limit 1
      `);
      return rows.length > 0;
    },
  );
}

export async function listSessionBackgroundCommands(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; activeOnly?: boolean },
): Promise<SessionBackgroundCommand[]> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .select(commandReadColumns)
        .from(schema.sessionBackgroundCommands)
        .where(
          and(
            eq(schema.sessionBackgroundCommands.workspaceId, input.workspaceId),
            eq(schema.sessionBackgroundCommands.sessionId, input.sessionId),
            visibleBackgroundCommand,
            ...(input.activeOnly
              ? [inArray(schema.sessionBackgroundCommands.state, ["running", "stopping"])]
              : []),
          ),
        )
        .orderBy(
          desc(schema.sessionBackgroundCommands.startedAt),
          desc(schema.sessionBackgroundCommands.id),
        )
        .limit(1000);
      return rows.map(mapCommand);
    },
  );
}

export type WorkspaceBackgroundCommand = SessionBackgroundCommand & {
  sessionTitle: string | null;
  machineName: string | null;
};

/** Caller supplies the ordinary session-list audience inside subject RLS. */
export async function listWorkspaceBackgroundCommandsInScope(
  db: Database,
  workspaceId: string,
  filters: SQL[],
  afterId?: string,
): Promise<{ commands: WorkspaceBackgroundCommand[]; nextCursor: string | null }> {
  const command = schema.sessionBackgroundCommands;
  const rows = await db
    .select({
      ...commandReadColumns,
      sessionTitle: schema.sessions.title,
      // Resolve the immutable launch target, never the session's current pointer.
      // A removed or no-longer-visible machine has no name in this projection.
      machineName: sql<string | null>`(select machine.name from ${schema.sandboxes} machine
        where machine.account_id = ${command.accountId} and (
          (${command.provider} = 'connected_machine'
            and machine.workspace_id = ${command.controlWorkspaceId}
            and machine.enrollment_id = ${command.enrollmentId})
          or (${command.provider} = 'managed' and machine.id = (
            select process.route_target_id from ${schema.sandboxRetainedProcesses} process
            where process.id = ${command.retainedProcessId}
              and process.workspace_id = ${command.workspaceId}
              and process.session_id = ${command.sessionId})))
        order by machine.id limit 1)`,
    })
    .from(command)
    .innerJoin(
      schema.sessions,
      and(
        eq(schema.sessions.workspaceId, command.workspaceId),
        eq(schema.sessions.id, command.sessionId),
      ),
    )
    .where(
      and(
        eq(command.workspaceId, workspaceId),
        inArray(command.state, ["running", "stopping"]),
        visibleBackgroundCommand,
        ...(afterId ? [sql`${command.id} > ${afterId}::uuid`] : []),
        ...filters,
      ),
    )
    .orderBy(asc(command.id))
    .limit(101);
  const page = rows.slice(0, 100);
  return {
    commands: page.map((row) => ({
      ...mapCommand(row),
      sessionTitle: row.sessionTitle,
      machineName: row.machineName,
    })),
    nextCursor: rows.length > 100 ? page.at(-1)!.id : null,
  };
}

export async function getSessionBackgroundCommand(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; commandId: string },
): Promise<SessionBackgroundCommand | null> {
  return await readByIdInRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .select(commandReadColumns)
        .from(schema.sessionBackgroundCommands)
        .where(
          and(
            eq(schema.sessionBackgroundCommands.workspaceId, input.workspaceId),
            eq(schema.sessionBackgroundCommands.sessionId, input.sessionId),
            eq(schema.sessionBackgroundCommands.id, input.commandId),
            visibleBackgroundCommand,
          ),
        )
        .limit(1);
      return row ? mapCommand(row) : null;
    },
  );
}

/** The persisted process-group marker of the stopping managed command that
 * owns `retainedProcessId` (migration 1560), or null when it has none, is not
 * stopping, or is not a managed command. */
export async function getStoppingManagedCommandProcessGroupMarker(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; retainedProcessId: string },
): Promise<string | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .select({ marker: schema.sessionBackgroundCommands.processGroupMarker })
        .from(schema.sessionBackgroundCommands)
        .where(
          and(
            eq(schema.sessionBackgroundCommands.workspaceId, input.workspaceId),
            eq(schema.sessionBackgroundCommands.sessionId, input.sessionId),
            eq(schema.sessionBackgroundCommands.retainedProcessId, input.retainedProcessId),
            eq(schema.sessionBackgroundCommands.provider, "managed"),
            eq(schema.sessionBackgroundCommands.state, "stopping"),
          ),
        )
        .limit(1);
      return row?.marker ?? null;
    },
  );
}

/** Observe terminal state, not output consumption. Native terminal-result adapters
 * call this after settlement. Session-first ordering serializes settlement and
 * inbox claiming; already delivered history is never rewritten. */
export async function observeSessionBackgroundCommandCompletion(
  db: Database,
  input: SessionCommandIdentity,
): Promise<SessionBackgroundCommand | null> {
  return await withSessionActivityRlsContext(db, input, async (tx) => {
    const locks = await lockSessionEventWriteRows(tx, {
      rowProjection: "event",
      workspaceId: input.workspaceId,
      controlLock: "share",
      sessionIds: [input.sessionId],
    });
    if (locks.sessions[0]?.accountId !== input.accountId) return null;
    const identity = and(
      eq(schema.sessionBackgroundCommands.accountId, input.accountId),
      eq(schema.sessionBackgroundCommands.workspaceId, input.workspaceId),
      eq(schema.sessionBackgroundCommands.sessionId, input.sessionId),
      eq(schema.sessionBackgroundCommands.id, input.commandId),
      visibleBackgroundCommand,
    );
    const [command] = await tx
      .select()
      .from(schema.sessionBackgroundCommands)
      .where(identity)
      .for("update")
      .limit(1);
    if (!command) return null;
    if (command.state !== "exited" && command.state !== "lost") return mapCommand(command);
    const observedAt = command.completionObservedAt ?? new Date();
    await tx
      .update(schema.sessionBackgroundCommands)
      .set({ completionObservedAt: observedAt })
      .where(identity);
    await tx
      .update(schema.sessionSystemUpdates)
      .set({ state: "superseded" })
      .where(
        and(
          eq(schema.sessionSystemUpdates.accountId, input.accountId),
          eq(schema.sessionSystemUpdates.workspaceId, input.workspaceId),
          eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
          eq(schema.sessionSystemUpdates.kind, "background_command_result"),
          eq(schema.sessionSystemUpdates.sourceId, input.commandId),
          eq(schema.sessionSystemUpdates.dedupeKey, `background-command-result:${input.commandId}`),
          eq(schema.sessionSystemUpdates.state, "pending"),
        ),
      );
    return mapCommand({ ...command, completionObservedAt: observedAt });
  });
}
