import { BROWSER_WAIT_HOLD_MAX_MS } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { browserDeadlineCheckpoint } from "../browser-deadline-checkpoints";
import { type Database, rawRows, withRlsContext } from "../database";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import {
  leaseDrainCaptureIsPointInTime,
  sandboxGroupIdleForCommandContainmentTx,
} from "./command-containment";
import { readLease } from "./lease-rows";
import type { LeaseRow, ReapDrainable } from "./lease-types";

/** Bounded per-candidate idle interaction outcomes (metric labels). */
export type IdleInteractionInspection =
  | "released"
  | "checkpointing"
  | "not_eligible"
  | "inspection_failed";

export type IdleInteractionRelease = {
  /** Set when the box lost its last holder and drains now. */
  drainable: ReapDrainable | null;
  /** Browsers whose idle save was prepared; their holders stay until saved. */
  checkpoints: number;
  /** Browsers and desktops released without a save (marked lost). */
  released: number;
};

/** Failure code of a browser or desktop stopped because nobody used it. */
export const IDLE_INTERACTION_RELEASED = "idle_released";

const INTERACTION_HOLDER_RESOURCE =
  /^(browser-session|computer-session):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** A browser an agent session holds while it works or waits. */
export type AgentHeldBrowserSession = {
  accountId: string;
  workspaceId: string;
  browserSessionId: string;
  /** The person to reach its controller as: the most recent person who
   * started a turn of a holding session, or null when no person did. */
  routeSubjectId: string | null;
};

/**
 * The browsers that agent sessions hold right now, across workspaces: active,
 * used within `BROWSER_WAIT_HOLD_MAX_MS`, and created or used by a session
 * that is still working (a turn queued, running, recovering, waiting for
 * capacity or waiting on a person) or has an armed input wait. The same rule
 * as the box release below; the API renews each one's hold on its controller.
 * Most recently used first, at most `limit`. Migration 1002 creates the
 * routine and 1093 grants it to the runtime.
 */
export async function listAgentHeldBrowserSessions(
  db: Database,
  input: { limit: number },
): Promise<AgentHeldBrowserSession[]> {
  const rows = await rawRows<{
    account_id: string;
    workspace_id: string;
    browser_session_id: string;
    route_subject_id: string | null;
  }>(
    db,
    sql`select * from opengeni_private.list_agent_held_browser_sessions(
      ${input.limit}::integer, ${BROWSER_WAIT_HOLD_MAX_MS}::bigint)`,
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    browserSessionId: row.browser_session_id,
    routeSubjectId: row.route_subject_id,
  }));
}

/**
 * An idle browser or desktop does not keep its Modal box warm. Activity is
 * deliberate and durable: the newest of the interaction holder heartbeat and
 * the resource's last use and controller heartbeat. Every controller request
 * moves all three - an agent tool call, a person's input, and the live view's
 * poll and heartbeat, which run only while the page is visible - so a hidden
 * tab or a closed view stops counting within seconds. An in-flight lifecycle
 * operation counts too. Interventions waiting for a person do not: a wait is
 * not use (see `sandboxGroupIdleForCommandContainmentTx`).
 *
 * One kind of pause does keep a browser: an agent session that
 * created or is using it and is still working (a turn queued, running,
 * recovering, waiting for capacity or waiting on a person) or deliberately
 * waiting (an armed input wait) keeps it, page state and all, but never
 * longer than `BROWSER_WAIT_HOLD_MAX_MS` after the browser's last use. The
 * browser's own controller keeps it by the same rule;
 * `list_idle_interaction_leases` (migration 1002) skips such boxes.
 *
 * When every browser and desktop on the box, and the whole sandbox group by
 * the general idle rule, have been unused for `idleMs` (the sandbox idle
 * grace), all are released at once. A checkpoint-capable browser gets the
 * system profile save (the provider-deadline checkpoint with an `idle`
 * reason) and keeps its holder until that save is committed; anything else is
 * marked lost with `idle_released` and its holder is deleted. With no holder
 * left the box drains immediately: the ordinary drain saves /workspace and
 * stops it, and the next acquire restores it.
 *
 * The workspace control fence and lease -> holder -> operation -> resource
 * row locks serialize the decision with controller requests, which lock the
 * lease and holder before touching their resource.
 */
export async function releaseIdleInteractionHolders(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    idleMs: number;
    /** False when the worker cannot save browser profiles (no object storage,
     * delegation secret or encryption key, or no Temporal checkpoint worker);
     * browsers are then released like desktops. */
    browserCheckpoints: boolean;
  },
): Promise<IdleInteractionRelease | null> {
  if (!Number.isSafeInteger(input.idleMs) || input.idleMs < 60_000) {
    throw new Error("Idle interaction release needs an idle window of at least one minute");
  }
  const screened = await withRlsContext(db, input, async (tx) => {
    const lease = await readLease(tx, input.workspaceId, input.sandboxGroupId);
    return (
      lease !== null &&
      lease.backend === "modal" &&
      lease.liveness === "warm" &&
      (await sandboxGroupIdleForCommandContainmentTx(tx, {
        ...input,
        leaseId: lease.id,
        windowMs: input.idleMs,
        writerMode: leaseDrainCaptureIsPointInTime(lease.backend, lease.resumeState)
          ? "containment"
          : "physical",
      }))
    );
  });
  if (!screened) return null;
  return await withRlsContext(db, input, async (tx) => {
    await lockWorkspaceInferenceControl(tx, input.workspaceId, "update");
    const [lease] = await rawRows<LeaseRow & { idle: boolean; prior_holders_changed_at: string }>(
      tx,
      sql`
      select *, holders_changed_at::text as prior_holders_changed_at,
        holders_changed_at < now() - (${input.idleMs}::bigint * interval '1 millisecond') as idle
      from sandbox_leases
      where workspace_id = ${input.workspaceId} and sandbox_group_id = ${input.sandboxGroupId}
      for update
    `,
    );
    if (
      !lease ||
      !lease.idle ||
      lease.backend !== "modal" ||
      lease.liveness !== "warm" ||
      !lease.instance_id ||
      lease.rotation_requested_at !== null ||
      lease.archive_capture_id !== null ||
      Boolean(lease.unobservable_command_drain_ids?.length) ||
      (lease.reaper_hold_until && new Date(lease.reaper_hold_until).getTime() > Date.now())
    )
      return null;
    const holders = await rawRows<{
      id: string;
      kind: string;
      holder_id: string;
      idle: boolean;
    }>(
      tx,
      sql`
      select id, kind, holder_id,
        last_heartbeat_at < now() - (${input.idleMs}::bigint * interval '1 millisecond') as idle
      from sandbox_lease_holders where lease_id = ${lease.id} order by id for update
    `,
    );
    const interactions = holders.filter((holder) => holder.kind === "interaction");
    if (
      interactions.length === 0 ||
      holders.some((holder) => holder.kind !== "interaction" && holder.kind !== "process") ||
      interactions.some((holder) => !holder.idle)
    )
      return null;
    if (
      !(await sandboxGroupIdleForCommandContainmentTx(tx, {
        ...input,
        leaseId: lease.id,
        windowMs: input.idleMs,
        writerMode: leaseDrainCaptureIsPointInTime(lease.backend, lease.resume_state)
          ? "containment"
          : "physical",
      }))
    )
      return null;
    const resources = interactions.map((holder) => {
      const match = INTERACTION_HOLDER_RESOURCE.exec(holder.holder_id);
      return {
        holder,
        kind:
          match?.[1] === "browser-session"
            ? ("browser_session" as const)
            : match
              ? ("computer_session" as const)
              : null,
        id: match?.[2] ?? null,
      };
    });
    const browserIds = resources.filter((r) => r.kind === "browser_session").map((r) => r.id!);
    const computerIds = resources.filter((r) => r.kind === "computer_session").map((r) => r.id!);
    const uuidList = (ids: string[]) =>
      ids.length
        ? sql`(${sql.join(
            ids.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`
        : sql`(null::uuid)`;
    const operations = await rawRows<{ operation_id: string }>(
      tx,
      sql`
      select operation_id from interaction_operations
      where workspace_id = ${input.workspaceId} and state in ('prepared', 'dispatched')
        and ((resource_kind = 'browser_session' and resource_id in ${uuidList(browserIds)})
          or (resource_kind = 'computer_session' and resource_id in ${uuidList(computerIds)}))
      order by operation_id for update
    `,
    );
    if (operations.length > 0) return null;
    const idleBefore = sql`now() - (${input.idleMs}::bigint * interval '1 millisecond')`;
    const browsers = await rawRows<{
      id: string;
      lifecycle: string;
      idle: boolean;
      checkpoint: boolean;
      controller_generation: string | null;
    }>(
      tx,
      sql`
      select id, lifecycle, controller_generation,
        (coalesce(greatest(last_used_at, controller_heartbeat_at) < ${idleBefore}, true)
          and not exists (
            select 1 from browser_session_associations association
            join sessions waiting on waiting.id = association.session_id
              and waiting.workspace_id = association.workspace_id
            where association.workspace_id = browser_sessions.workspace_id
              and association.browser_session_id = browser_sessions.id
              and association.relationship in ('created', 'using')
              and (waiting.status in ('queued', 'running', 'requires_action', 'recovering',
                  'waiting_capacity')
                or waiting.input_wait_until > now())
              and browser_sessions.last_used_at
                > now() - (${BROWSER_WAIT_HOLD_MAX_MS}::bigint * interval '1 millisecond')
          )) as idle,
        (placement_kind = 'sandbox_group'
          and controller_host_sandbox_group_id = ${input.sandboxGroupId}
          and placement_instance_id = ${lease.instance_id}
          and controller_generation is not null and controller_id is not null
          and capabilities->>'privateCheckpoint' = 'true') as checkpoint
      from browser_sessions
      where workspace_id = ${input.workspaceId} and account_id = ${input.accountId}
        and id in ${uuidList(browserIds)}
      order by id for update
    `,
    );
    const computers = await rawRows<{ id: string; lifecycle: string; idle: boolean }>(
      tx,
      sql`
      select id, lifecycle,
        coalesce(greatest(last_used_at, controller_heartbeat_at) < ${idleBefore}, true) as idle
      from computer_sessions
      where workspace_id = ${input.workspaceId} and account_id = ${input.accountId}
        and id in ${uuidList(computerIds)}
      order by id for update
    `,
    );
    const terminal = new Set(["ended", "failed", "lost"]);
    // A transition (starting, suspending, restoring, ending) or a saved
    // browser awaiting cleanup is not idle: the transition reaper and the
    // checkpoint own them. Any recently used resource keeps the whole box.
    if (
      [...browsers, ...computers].some(
        (resource) =>
          !resource.idle || (resource.lifecycle !== "active" && !terminal.has(resource.lifecycle)),
      )
    )
      return null;
    const checkpointed = new Set<string>();
    if (input.browserCheckpoints) {
      for (const browser of browsers) {
        if (browser.lifecycle !== "active" || !browser.checkpoint) continue;
        // Null when an idle save of this exact controller generation already
        // failed: the browser is then released without a second attempt.
        const claim = await browserDeadlineCheckpoint(
          tx,
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sandboxGroupId: input.sandboxGroupId,
            leaseId: lease.id,
            leaseEpoch: Number(lease.lease_epoch),
            instanceId: lease.instance_id,
            browserSessionId: browser.id,
            controllerGeneration: browser.controller_generation!,
            reason: "idle",
            idleMs: input.idleMs,
          },
          { prepare: true },
        );
        if (claim?.state === "prepared") checkpointed.add(browser.id);
      }
    }
    const lostBrowsers = browsers.filter(
      (b) => b.lifecycle === "active" && !checkpointed.has(b.id),
    );
    const lostComputers = computers.filter((c) => c.lifecycle === "active");
    if (lostBrowsers.length > 0) {
      await tx.execute(sql`
        update browser_sessions
        set lifecycle = 'lost', failure_code = ${IDLE_INTERACTION_RELEASED}, updated_at = now()
        where workspace_id = ${input.workspaceId}
          and id in ${uuidList(lostBrowsers.map((b) => b.id))} and lifecycle = 'active'
      `);
    }
    if (lostComputers.length > 0) {
      await tx.execute(sql`
        update computer_sessions
        set lifecycle = 'lost', failure_code = ${IDLE_INTERACTION_RELEASED}, updated_at = now()
        where workspace_id = ${input.workspaceId}
          and id in ${uuidList(lostComputers.map((c) => c.id))} and lifecycle = 'active'
      `);
    }
    const released = resources
      .filter((r) => !(r.kind === "browser_session" && checkpointed.has(r.id!)))
      .map((r) => r.holder.id);
    if (released.length > 0) {
      await tx.execute(sql`
        delete from sandbox_lease_holders
        where lease_id = ${lease.id} and id in ${uuidList(released)}
      `);
    }
    if (lostBrowsers.length + lostComputers.length > 0) {
      await tx.execute(sql`
        update workspace_interaction_revisions set revision = revision + 1, updated_at = now()
        where workspace_id = ${input.workspaceId}
      `);
    }
    const [counts] = await rawRows<{ total: number; turns: number; viewers: number }>(
      tx,
      sql`
      select count(*)::int as total,
        count(*) filter (where kind = 'turn')::int as turns,
        count(*) filter (where kind = 'viewer')::int as viewers
      from sandbox_lease_holders where lease_id = ${lease.id}
    `,
    );
    const drain = counts!.total === 0;
    await tx.execute(sql`
      update sandbox_leases set
        refcount = ${counts!.total}, turn_holders = ${counts!.turns},
        viewer_holders = ${counts!.viewers},
        ${drain ? sql`liveness = 'draining', expires_at = now() - interval '1 millisecond',` : sql``}
        updated_at = now()
      where id = ${lease.id}
    `);
    if (!drain) {
      // The holder-set clock measures use, not this release: a box left
      // with legacy retained commands keeps its containment clock, so
      // containment does not wait another full window because of it.
      await tx.execute(sql`
        update sandbox_leases set holders_changed_at = ${lease.prior_holders_changed_at}::timestamptz
        where id = ${lease.id}
      `);
    }
    return {
      drainable: drain
        ? {
            workspaceId: input.workspaceId,
            sandboxGroupId: input.sandboxGroupId,
            instanceId: lease.instance_id,
            leaseEpoch: Number(lease.lease_epoch),
          }
        : null,
      checkpoints: checkpointed.size,
      released: lostBrowsers.length + lostComputers.length,
    };
  });
}

export type IdleCheckpointCandidate = {
  accountId: string;
  workspaceId: string;
  sandboxGroupId: string;
  leaseEpoch: number;
  instanceId: string;
};

/** Global inventory of warm Modal boxes that no turn holds and that viewers,
 * browser/computer interactions or running background commands (supervised or
 * not) keep warm, whose workspace has writes the newest archive may not cover, and
 * whose last capture attempt and last idle checkpoint attempt are both at least
 * `intervalMs` old (least recently tried first). Discovery only: the exact
 * warm capture claim (`claimWorkspaceArchiveCapture` with `idleCheckpoint`)
 * re-checks every fact under the lease lock before any provider capture. */
export async function listIdleCheckpointCandidates(
  db: Database,
  input: { limit: number; intervalMs: number },
): Promise<IdleCheckpointCandidate[]> {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100) {
    throw new Error("Idle checkpoint batch is invalid");
  }
  if (!Number.isSafeInteger(input.intervalMs) || input.intervalMs < 1) {
    throw new Error("Idle checkpoint interval is invalid");
  }
  const rows = await rawRows<{
    account_id: string;
    workspace_id: string;
    sandbox_group_id: string;
    lease_epoch: number | string;
    instance_id: string;
  }>(
    db,
    sql`select * from opengeni_private.list_idle_checkpoint_candidates(
      ${input.limit}::integer, ${input.intervalMs}::bigint)`,
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    sandboxGroupId: row.sandbox_group_id,
    leaseEpoch: Number(row.lease_epoch),
    instanceId: row.instance_id,
  }));
}

/** Stamp an idle checkpoint attempt on the exact warm box before the sweep
 * tries it, whatever the outcome. The inventory lists a box again only after
 * the snapshot interval, so a box whose claim is refused or whose provider
 * fails cannot hold a batch slot on every sweep and starve the others. */
export async function recordIdleCheckpointAttempt(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    expectedInstanceId: string;
  },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb.execute<{ id: string }>(sql`
        update sandbox_leases set idle_checkpoint_attempted_at = now()
        where account_id = ${input.accountId}
          and workspace_id = ${input.workspaceId}
          and sandbox_group_id = ${input.sandboxGroupId}
          and liveness = 'warm'
          and lease_epoch = ${input.expectedEpoch}
          and instance_id = ${input.expectedInstanceId}
        returning id
      `);
      return rows.length === 1;
    },
  );
}
