import { type SQL, sql } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { readsTogether } from "../database/reads-together";
import { visibleBackgroundCommandAs } from "../session-background-commands/commands";
import {
  TARGET_PATH_PROJECTION_LIMIT,
  ancestryRowsForTarget,
  assertCompleteAncestry,
  blockerForSession,
  loadAncestryNodes,
  loadTargetAncestryRows,
  targetRows,
} from "./ancestry";
import { SessionControlInvariantError, SessionMissingFromWorkspaceError } from "./errors";
import {
  type AncestryRow,
  type EffectiveControlBlocker,
  type EffectiveControlResumeOption,
  type EffectiveSessionControl,
  NO_SETTLEMENT_ATTEMPTS,
  SESSION_ANCESTRY_LIMIT,
  type SettlementAttemptCounts,
  type WorkspaceControlLockMode,
  type WorkspaceControlRow,
  asDate,
  asSafeRevision,
} from "./types";
import { controlEtag } from "./command-receipts";
import {
  lockWorkspaceInferenceControl,
  readWorkspaceControlRows,
  requiredWorkspaceControl,
} from "./workspace-lock";

export function projectEffectiveControl(
  workspace: WorkspaceControlRow,
  targetId: string,
  rows: AncestryRow[],
  settlementAttempts: SettlementAttemptCounts,
  stoppingBackgroundCommandCount: number,
): EffectiveSessionControl {
  assertCompleteAncestry(targetId, rows);
  const workspaceRevision = asSafeRevision(workspace.revision, "workspace control revision")!;
  const path = rows.map((row) => ({
    row,
    depth: Number(row.depth),
    pauseRevision: asSafeRevision(row.directPauseRevision, "direct pause revision"),
    overrideRevision: asSafeRevision(
      row.subtreeRunOverrideRevision,
      "subtree run override revision",
    ),
    controlVersion: asSafeRevision(row.controlVersion, "session control version")!,
  }));

  const undefeated: Array<{ blocker: EffectiveControlBlocker; depth: number }> = [];
  for (const candidate of path) {
    if (candidate.row.directState !== "paused" || candidate.pauseRevision === null) continue;
    const defeated = path.some(
      (possibleOverride) =>
        possibleOverride.depth < candidate.depth &&
        possibleOverride.overrideRevision !== null &&
        possibleOverride.overrideRevision > candidate.pauseRevision!,
    );
    if (!defeated) {
      undefeated.push({
        blocker: blockerForSession(candidate.row, candidate.pauseRevision),
        depth: candidate.depth,
      });
    }
  }

  const workspacePauseRevision = asSafeRevision(
    workspace.workspacePauseRevision,
    "workspace pause revision",
  );
  if (workspace.workspaceState === "paused") {
    if (workspacePauseRevision === null) {
      throw new SessionControlInvariantError("Paused workspace is missing its pause revision");
    }
    const defeated = path.some(
      (candidate) =>
        candidate.overrideRevision !== null && candidate.overrideRevision > workspacePauseRevision,
    );
    if (!defeated) {
      undefeated.push({
        blocker: {
          kind: "workspace",
          displayName: "Workspace",
          actor: workspace.changedBy,
          reason: workspace.reason,
          changedAt: asDate(workspace.changedAt),
          revision: workspacePauseRevision,
        },
        depth: Number.POSITIVE_INFINITY,
      });
    }
  }

  undefeated.sort((left, right) => left.depth - right.depth);
  const blockers = undefeated.map(({ blocker }) => blocker);
  const primaryBlocker = blockers[0] ?? null;
  const target = path[0]!;
  const override = path
    .filter((candidate) => candidate.overrideRevision !== null)
    .sort((left, right) => right.overrideRevision! - left.overrideRevision!)[0];

  const options: EffectiveControlResumeOption[] = [];
  if (blockers.length > 0) {
    options.push({
      scope: "selected",
      targetId,
      selectedStateAfter: "active",
      impactCopy: "Resume this session and its descendants without changing sibling workstreams.",
    });
    for (const entry of undefeated) {
      if (entry.blocker.kind !== "session" || entry.blocker.sessionId === targetId) continue;
      const remaining = undefeated.find(
        (candidate) =>
          candidate.depth < entry.depth && candidate.blocker.sessionId !== entry.blocker.sessionId,
      )?.blocker;
      options.push({
        scope: "session",
        targetId: entry.blocker.sessionId!,
        selectedStateAfter: remaining ? "paused" : "active",
        ...(remaining ? { remainingPrimaryBlocker: remaining } : {}),
        impactCopy: `Resume the workstream rooted at ${entry.blocker.displayName}.`,
      });
    }
    if (workspace.workspaceState === "paused") {
      const remaining = undefeated.find((entry) => entry.blocker.kind === "session")?.blocker;
      options.push({
        scope: "workspace",
        selectedStateAfter: remaining ? "paused" : "active",
        ...(remaining ? { remainingPrimaryBlocker: remaining } : {}),
        impactCopy: "Resume the entire workspace; narrower session pauses remain in force.",
      });
    }
  }

  const etagFacts = {
    workspace: {
      state: workspace.workspaceState,
      pauseRevision: workspacePauseRevision,
    },
    path: path.map((candidate) => ({
      sessionId: candidate.row.sessionId,
      directState: candidate.row.directState,
      pauseRevision: candidate.pauseRevision,
      overrideRevision: candidate.overrideRevision,
    })),
  };

  return {
    state: blockers.length > 0 ? "paused" : "active",
    controlVersion: Math.max(
      workspaceRevision,
      ...path.map((candidate) => candidate.controlVersion),
    ),
    controlEtag: controlEtag(etagFacts),
    directState: target.row.directState === "paused" ? "paused" : "active",
    primaryBlocker,
    additionalBlockerCount: Math.max(0, blockers.length - 1),
    blockers,
    resumeOptions: options,
    override:
      override?.overrideRevision === null || !override
        ? null
        : {
            rootSessionId: override.row.sessionId,
            revision: override.overrideRevision,
          },
    settlement:
      settlementAttempts.attemptCount > 0 ? { state: "stopping", ...settlementAttempts } : null,
    backgroundCommandSettlement:
      stoppingBackgroundCommandCount > 0
        ? { state: "stopping", commandCount: stoppingBackgroundCommandCount }
        : null,
  };
}

/**
 * Open settlement work (stopping background commands, unfinished
 * interruptions) is rare, while requested targets can root large subtrees with
 * long histories. Both summaries therefore start from the small open set and
 * walk parent edges upward to the requested targets. Sessions have one parent,
 * so a descendant within SESSION_ANCESTRY_LIMIT edges of a target is exactly an
 * open row whose bounded ancestor walk reaches that target; the path array
 * stops legacy cycles the same way the downward walk did.
 */
function openSettlementAncestorsSql(workspaceId: string, origins: SQL): SQL {
  return sql`ancestors(origin_session_id, session_id, depth, path) as (
      select origin.session_id, origin.session_id, 0::integer, array[origin.session_id]::uuid[]
      from (select distinct session_id from ${origins}) origin
      union all
      select ancestor.origin_session_id, step.parent_session_id, ancestor.depth + 1,
        ancestor.path || step.parent_session_id
      from ancestors ancestor
      join ${schema.sessions} step
        on step.workspace_id = ${workspaceId} and step.id = ancestor.session_id
      where step.parent_session_id is not null
        and not step.parent_session_id = any(ancestor.path)
        and ancestor.depth < ${SESSION_ANCESTRY_LIMIT}
    )`;
}

async function stoppingBackgroundCommandCounts(
  db: Database,
  workspaceId: string,
  sessionIds: string[],
): Promise<Map<string, number>> {
  const rows = await db.execute<{ sessionId: string; commandCount: number | string }>(sql`
    with recursive targets(id) as (${targetRows(sessionIds)}),
    stopping as materialized (
      -- session_background_commands_active_session_idx holds only running and
      -- stopping commands.
      select command.id, command.session_id
      from ${schema.sessionBackgroundCommands} command
      where command.workspace_id = ${workspaceId}
        and command.state = 'stopping'
        and ${visibleBackgroundCommandAs("command")}
    ),
    ${openSettlementAncestorsSql(workspaceId, sql`stopping`)}
    select target.id as "sessionId", count(distinct command.id)::integer as "commandCount"
    from targets target
    join ancestors ancestor on ancestor.session_id = target.id
    join stopping command on command.session_id = ancestor.origin_session_id
    group by target.id
  `);
  return new Map(
    rows.map((row: { sessionId: string; commandCount: number | string }) => [
      row.sessionId,
      Number(row.commandCount),
    ]),
  );
}

async function settlementAttemptCounts(
  db: Database,
  workspaceId: string,
  sessionIds: string[],
): Promise<Map<string, SettlementAttemptCounts>> {
  // session_attempt_interruptions_open_settlement_idx holds only interruptions
  // that are unsettled or whose attempt may not have quiesced yet, so this read
  // is proportional to open work, not to subtree size or interruption history.
  const rows = await db.execute<{
    sessionId: string;
    attemptCount: number | string;
    interruptionPendingCount: number | string;
    quiescencePendingCount: number | string;
  }>(sql`
    with recursive targets(id) as (${targetRows(sessionIds)}),
    open_interruptions as materialized (
      select
        interruption.session_id,
        interruption.attempt_id,
        interruption.state in ('pending', 'delivered', 'acknowledged') as interruption_pending,
        interruption.state in ('settled', 'rejected_stale')
          and attempt.quiesced_at is null as quiescence_pending
      from ${schema.sessionAttemptInterruptions} interruption
      join ${schema.sessionTurnAttempts} attempt
        on attempt.workspace_id = interruption.workspace_id
       and attempt.id = interruption.attempt_id
      where interruption.workspace_id = ${workspaceId}
        and (
          interruption.state in ('pending', 'delivered', 'acknowledged')
          or not interruption.attempt_quiesced
        )
        and (
          interruption.state in ('pending', 'delivered', 'acknowledged')
          or (
            interruption.state in ('settled', 'rejected_stale')
            and attempt.quiesced_at is null
          )
        )
    ),
    ${openSettlementAncestorsSql(workspaceId, sql`open_interruptions`)},
    interruptions as (
      select
        target.id as target_id,
        interruption.attempt_id,
        bool_or(interruption.interruption_pending) as interruption_pending,
        bool_or(interruption.quiescence_pending) as quiescence_pending
      from targets target
      join ancestors ancestor on ancestor.session_id = target.id
      join open_interruptions interruption
        on interruption.session_id = ancestor.origin_session_id
      group by target.id, interruption.attempt_id
    )
    select
      target_id as "sessionId",
      count(attempt_id)::integer as "attemptCount",
      count(attempt_id) filter (where interruption_pending)::integer
        as "interruptionPendingCount",
      count(attempt_id) filter (where quiescence_pending)::integer
        as "quiescencePendingCount"
    from interruptions
    group by target_id
  `);
  return new Map(
    rows.map(
      (row: {
        sessionId: string;
        attemptCount: number | string;
        interruptionPendingCount: number | string;
        quiescencePendingCount: number | string;
      }) => [
        row.sessionId,
        {
          attemptCount: Number(row.attemptCount),
          interruptionPendingCount: Number(row.interruptionPendingCount),
          quiescencePendingCount: Number(row.quiescencePendingCount),
        },
      ],
    ),
  );
}

/**
 * Whether this session itself (never a descendant) has an interruption that is
 * unsettled or whose attempt may not have quiesced. `settlement` above covers
 * the whole subtree, because it describes what a Pause of the subtree is still
 * stopping; a decision about one session's own turn reads this instead, so a
 * descendant that is stopping never holds its ancestors' turns.
 */
export async function sessionHasOwnOpenInterruption(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<boolean> {
  const rows = await db.execute<{ open: boolean }>(sql`
    select exists (
      select 1
      from ${schema.sessionAttemptInterruptions} interruption
      join ${schema.sessionTurnAttempts} attempt
        on attempt.workspace_id = interruption.workspace_id
       and attempt.id = interruption.attempt_id
      where interruption.workspace_id = ${workspaceId}
        and interruption.session_id = ${sessionId}
        and (
          interruption.state in ('pending', 'delivered', 'acknowledged')
          or (not interruption.attempt_quiesced and attempt.quiesced_at is null)
        )
    ) as open
  `);
  return rows[0]?.open === true;
}

/** Whether a Pause, Steer or Cancel of exactly this attempt is still unsettled. */
export async function attemptHasPendingInterruption(
  db: Database,
  input: { workspaceId: string; sessionId: string; attemptId: string },
): Promise<boolean> {
  const rows = await db.execute<{ pending: boolean }>(sql`
    select exists (
      select 1
      from ${schema.sessionAttemptInterruptions} interruption
      where interruption.workspace_id = ${input.workspaceId}
        and interruption.session_id = ${input.sessionId}
        and interruption.attempt_id = ${input.attemptId}
        and interruption.state in ('pending', 'delivered', 'acknowledged')
    ) as pending
  `);
  return rows[0]?.pending === true;
}

type SingleTargetControlRow = AncestryRow & {
  hasChildren: boolean;
  attemptCount: number | string;
  interruptionPendingCount: number | string;
  quiescencePendingCount: number | string;
  commandCount: number | string;
};

/**
 * A leaf's settlement summaries need no descendant walk. Detect children and
 * read its direct summaries in ONE statement: a separate EXISTS followed by
 * direct counts could miss a child committed between READ COMMITTED snapshots.
 * This is only a projection, never a subtree writer/admission shortcut.
 */
async function loadSingleTargetControlRow(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SingleTargetControlRow | undefined> {
  const rows = await db.execute<SingleTargetControlRow>(sql`
    with target as materialized (
      select session.id, session.parent_session_id, session.title,
        session.direct_control_state, session.direct_pause_revision,
        session.subtree_run_override_revision, session.control_version,
        session.direct_control_changed_by, session.direct_control_reason,
        session.direct_control_changed_at, exists (
        select 1 from ${schema.sessions} child
        where child.workspace_id = ${workspaceId}
          and child.parent_session_id = session.id
      ) as has_children
      from ${schema.sessions} session
      where session.workspace_id = ${workspaceId} and session.id = ${sessionId}
    )
    select
      target.id as "targetId",
      target.id as "sessionId",
      target.parent_session_id as "parentSessionId",
      target.title,
      target.direct_control_state as "directState",
      target.direct_pause_revision as "directPauseRevision",
      target.subtree_run_override_revision as "subtreeRunOverrideRevision",
      target.control_version as "controlVersion",
      target.direct_control_changed_by as "directControlChangedBy",
      target.direct_control_reason as "directControlReason",
      target.direct_control_changed_at as "directControlChangedAt",
      0::integer as depth,
      false as cycle,
      target.has_children as "hasChildren",
      stopping.attempt_count as "attemptCount",
      stopping.interruption_pending_count as "interruptionPendingCount",
      stopping.quiescence_pending_count as "quiescencePendingCount",
      commands.command_count as "commandCount"
    from target
    cross join lateral (
      select
        count(*)::integer as attempt_count,
        count(*) filter (where interruption_pending)::integer as interruption_pending_count,
        count(*) filter (where quiescence_pending)::integer as quiescence_pending_count
      from (
        select interruption.attempt_id,
          bool_or(interruption.state in ('pending', 'delivered', 'acknowledged'))
            as interruption_pending,
          bool_or(interruption.state in ('settled', 'rejected_stale')
            and attempt.quiesced_at is null) as quiescence_pending
        from ${schema.sessionAttemptInterruptions} interruption
        join ${schema.sessionTurnAttempts} attempt
          on attempt.workspace_id = interruption.workspace_id
          and attempt.id = interruption.attempt_id
        where not target.has_children
          and interruption.workspace_id = ${workspaceId}
          and interruption.session_id = target.id
          and (interruption.state in ('pending', 'delivered', 'acknowledged')
            or (interruption.state in ('settled', 'rejected_stale')
              and attempt.quiesced_at is null))
        group by interruption.attempt_id
      ) interruptions
    ) stopping
    cross join lateral (
      select count(distinct command.id)::integer as command_count
      from ${schema.sessionBackgroundCommands} command
      where not target.has_children
        and command.workspace_id = ${workspaceId}
        and command.session_id = target.id
        and command.state = 'stopping'
        and ${visibleBackgroundCommandAs("command")}
    ) commands
  `);
  return rows[0];
}

export async function evaluateSessionControls(
  db: Database,
  workspaceId: string,
  sessionIds: string[],
  options: {
    lock?: WorkspaceControlLockMode;
    /** Reuse a control row already locked before workspace/session/turn rows. */
    workspaceControl?: WorkspaceControlRow | undefined;
  } = {},
): Promise<Map<string, EffectiveSessionControl>> {
  const uniqueIds = [...new Set(sessionIds)];
  if (uniqueIds.length === 0) {
    return new Map();
  }
  if (options.workspaceControl && options.workspaceControl.workspaceId !== workspaceId) {
    throw new SessionControlInvariantError(
      `Locked workspace control ${options.workspaceControl.workspaceId} does not match ${workspaceId}`,
    );
  }
  const lock = options.lock ?? "share";
  if (!options.workspaceControl && lock === "none" && uniqueIds.length > 1) {
    // Nothing is locked, so nothing has to wait for the control row either.
    return await evaluateTargetControls(db, workspaceId, uniqueIds, (tx) =>
      lockWorkspaceInferenceControl(tx, workspaceId, lock),
    );
  }
  if (uniqueIds.length === 1) {
    const sessionId = uniqueIds[0]!;
    // A lock is held before the session is read; without one they go together.
    const held =
      options.workspaceControl ??
      (lock === "none" ? undefined : await lockWorkspaceInferenceControl(db, workspaceId, lock));
    const control = await readSessionControl(db, workspaceId, sessionId, held);
    if (!control) throw new SessionMissingFromWorkspaceError(sessionId);
    return new Map([[sessionId, control]]);
  }
  const workspace =
    options.workspaceControl ?? (await lockWorkspaceInferenceControl(db, workspaceId, lock));
  return await evaluateTargetControls(db, workspaceId, uniqueIds, async () => workspace);
}

/**
 * One session's control, or undefined when the workspace has no such session.
 * It waits for the database once, and once more for a session with a parent or
 * children. Without `held` it reads the workspace's row and locks nothing.
 */
export async function readSessionControl(
  db: Database,
  workspaceId: string,
  sessionId: string,
  held?: WorkspaceControlRow,
): Promise<EffectiveSessionControl | undefined> {
  return await readsTogether(async (tx, start) => {
    const controlRows = held ? [held] : start(readWorkspaceControlRows(tx, workspaceId));
    const target = await start(loadSingleTargetControlRow(tx, workspaceId, sessionId));
    if (!target) return undefined;
    const ids = [sessionId];
    const { hasChildren } = target;
    const [workspace, stopping, stoppingCommands, ancestry] = await Promise.all([
      controlRows,
      hasChildren ? start(settlementAttemptCounts(tx, workspaceId, ids)) : undefined,
      hasChildren ? start(stoppingBackgroundCommandCounts(tx, workspaceId, ids)) : undefined,
      // A root's control node is already complete; nonroots retain the bounded
      // recursive ancestry validation (including missing ancestors and cycles).
      target.parentSessionId === null
        ? [target]
        : start(loadTargetAncestryRows(tx, workspaceId, ids)),
    ]);
    return projectEffectiveControl(
      requiredWorkspaceControl(workspaceId, workspace),
      sessionId,
      ancestry,
      stopping
        ? (stopping.get(sessionId) ?? NO_SETTLEMENT_ATTEMPTS)
        : {
            attemptCount: Number(target.attemptCount),
            interruptionPendingCount: Number(target.interruptionPendingCount),
            quiescencePendingCount: Number(target.quiescencePendingCount),
          },
      stoppingCommands ? (stoppingCommands.get(sessionId) ?? 0) : Number(target.commandCount),
    );
  })(db);
}

/** Several sessions' controls; the reads don't need each other and go out together. */
async function evaluateTargetControls(
  db: Database,
  workspaceId: string,
  uniqueIds: string[],
  readWorkspace: (db: Database) => Promise<WorkspaceControlRow>,
): Promise<Map<string, EffectiveSessionControl>> {
  const readFacts = <T>(readAncestry: (tx: Database) => Promise<T>) =>
    readsTogether((tx, start) =>
      Promise.all([
        start(readWorkspace(tx)),
        start(settlementAttemptCounts(tx, workspaceId, uniqueIds)),
        start(stoppingBackgroundCommandCounts(tx, workspaceId, uniqueIds)),
        start(readAncestry(tx)),
      ]),
    )(db);
  const result = new Map<string, EffectiveSessionControl>();
  if (uniqueIds.length <= TARGET_PATH_PROJECTION_LIMIT) {
    // PostgreSQL's direct target-path plan is substantially faster for the
    // ordinary one-session and paged-list cases. Keep its bounded row shape.
    const [workspace, stopping, stoppingCommands, ancestry] = await readFacts((tx) =>
      loadTargetAncestryRows(tx, workspaceId, uniqueIds),
    );
    const ancestryByTarget = new Map<string, AncestryRow[]>();
    for (const row of ancestry) {
      const rows = ancestryByTarget.get(row.targetId);
      if (rows) rows.push(row);
      else ancestryByTarget.set(row.targetId, [row]);
    }
    for (const sessionId of uniqueIds) {
      result.set(
        sessionId,
        projectEffectiveControl(
          workspace,
          sessionId,
          ancestryByTarget.get(sessionId) ?? [],
          stopping.get(sessionId) ?? NO_SETTLEMENT_ATTEMPTS,
          stoppingCommands.get(sessionId) ?? 0,
        ),
      );
    }
    return result;
  }

  // Large sets fetch each shared ancestor exactly once. Returning one row per
  // target/ancestor pair makes a 10k-session tree explode into millions of
  // protocol objects even though the tree itself contains only 10k nodes.
  const [workspace, stopping, stoppingCommands, ancestry] = await readFacts((tx) =>
    loadAncestryNodes(tx, workspaceId, uniqueIds),
  );
  for (const sessionId of uniqueIds) {
    result.set(
      sessionId,
      projectEffectiveControl(
        workspace,
        sessionId,
        ancestryRowsForTarget(sessionId, ancestry),
        stopping.get(sessionId) ?? NO_SETTLEMENT_ATTEMPTS,
        stoppingCommands.get(sessionId) ?? 0,
      ),
    );
  }
  return result;
}

export async function evaluateSessionControl(
  db: Database,
  workspaceId: string,
  sessionId: string,
  options: {
    lock?: WorkspaceControlLockMode;
    workspaceControl?: WorkspaceControlRow | undefined;
  } = {},
): Promise<EffectiveSessionControl> {
  return (await evaluateSessionControls(db, workspaceId, [sessionId], options)).get(sessionId)!;
}
