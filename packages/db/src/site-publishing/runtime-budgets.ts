import { sql } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "../database";
import { SitePublishingError } from "./errors";
import { type SitePublishingScope, UUID } from "./rows";
import {
  CONVERSATION_COLUMNS,
  type ConversationRow,
  SITE_ADMISSION_RECOVERY_MS,
  SITE_RUNTIME_SITE_PRINCIPAL,
  type SiteRuntimeConversationRecord,
  type SiteRuntimeConversationViewerKind,
  conversationCanRelease,
  conversationReservedInWindow,
  toConversation,
} from "./runtime-conversations";

export type SiteRuntimeUsageSnapshot = {
  visitorDay: { conversations: number; agentMicros: number; reservedMicros: number };
  visitorMonth: { conversations: number; agentMicros: number; reservedMicros: number };
  siteDay: { conversations: number; agentMicros: number; reservedMicros: number };
  siteMonth: { conversations: number; agentMicros: number; reservedMicros: number };
};

/** The Site-wide key of workspace members' conversations (apart from the Site's budgets). */
export const SITE_RUNTIME_MEMBERS_PRINCIPAL = "*members";

function periodStarts(now: Date): { day: string; month: string } {
  const iso = now.toISOString();
  return { day: iso.slice(0, 10), month: `${iso.slice(0, 7)}-01` };
}

/** Current-period counters for a viewer and the Site, from three primary-key rows. */
export async function readSiteRuntimeUsage(
  db: Database,
  scope: SitePublishingScope,
  input: {
    siteId: string;
    viewerPrincipal: string;
    /** The Site-wide key to read (default `*`, the Site's budgets). */
    sitePrincipal?: string;
    now?: Date;
  },
): Promise<SiteRuntimeUsageSnapshot> {
  const periods = periodStarts(input.now ?? new Date());
  const sitePrincipal = input.sitePrincipal ?? SITE_RUNTIME_SITE_PRINCIPAL;
  return await withRlsContext(db, scope, async (tx) => {
    const rows = await rawRows<UsageRow & { principal_key: string; period: "day" | "month" }>(
      tx,
      sql`select principal_key, period, period_start::text as period_start, conversations,
          agent_micros, reserved_micros
        from site_runtime_usage
        where workspace_id = ${scope.workspaceId} and site_id = ${input.siteId}
          and principal_key in (${input.viewerPrincipal}, ${sitePrincipal})`,
    );
    const pick = (principal: string, period: "day" | "month") => {
      const row = rows.find(
        (candidate) =>
          candidate.principal_key === principal &&
          candidate.period === period &&
          String(candidate.period_start).slice(0, 10) === periods[period],
      );
      return {
        conversations: row ? Number(row.conversations) : 0,
        agentMicros: row ? Number(row.agent_micros) : 0,
        reservedMicros: row ? Number(row.reserved_micros) : 0,
      };
    };
    return {
      visitorDay: pick(input.viewerPrincipal, "day"),
      visitorMonth: pick(input.viewerPrincipal, "month"),
      siteDay: pick(sitePrincipal, "day"),
      siteMonth: pick(sitePrincipal, "month"),
    };
  });
}

type UsageRow = {
  period_start: unknown;
  conversations: number;
  agent_micros: string | number;
  reserved_micros: string | number;
};

type UsageWindow = {
  principal: string;
  period: "day" | "month";
  periodStart: string;
  conversations: number;
  agentMicros: number;
  reservedMicros: number;
};

/**
 * Lock one usage window row for this transaction, creating it or rolling it
 * to the current period first (a new period starts from zero, reservations
 * included). Locks are always taken visitor-day, visitor-month, Site-day,
 * Site-month (lockConversationWindows).
 */
async function lockUsageWindow(
  tx: Database,
  scope: SitePublishingScope,
  siteId: string,
  principal: string,
  period: "day" | "month",
  periodStart: string,
): Promise<UsageWindow> {
  const [row] = await rawRows<UsageRow>(
    tx,
    sql`insert into site_runtime_usage (account_id, workspace_id, site_id, principal_key, period,
        period_start, conversations, agent_micros, reserved_micros)
      values (${scope.accountId}, ${scope.workspaceId}, ${siteId}, ${principal}, ${period},
        ${periodStart}::date, 0, 0, 0)
      on conflict (workspace_id, site_id, principal_key, period) do update set
        conversations = case when site_runtime_usage.period_start < excluded.period_start
          then 0 else site_runtime_usage.conversations end,
        agent_micros = case when site_runtime_usage.period_start < excluded.period_start
          then 0 else site_runtime_usage.agent_micros end,
        reserved_micros = case when site_runtime_usage.period_start < excluded.period_start
          then 0 else site_runtime_usage.reserved_micros end,
        period_start = greatest(site_runtime_usage.period_start, excluded.period_start),
        updated_at = now()
      returning period_start::text as period_start, conversations, agent_micros, reserved_micros`,
  );
  return {
    principal,
    period,
    periodStart: String(row!.period_start).slice(0, 10),
    conversations: Number(row!.conversations),
    agentMicros: Number(row!.agent_micros),
    reservedMicros: Number(row!.reserved_micros),
  };
}

/** Add to a locked window's counters (only while it is still in `periodStart`). */
async function adjustUsageWindow(
  tx: Database,
  scope: SitePublishingScope,
  siteId: string,
  window: { principal: string; period: "day" | "month"; periodStart: string },
  change: { conversations?: number; agentMicros?: number; reservedMicros?: number },
): Promise<void> {
  const conversations = Math.trunc(change.conversations ?? 0);
  const micros = Math.trunc(change.agentMicros ?? 0);
  const reserved = Math.trunc(change.reservedMicros ?? 0);
  if (conversations === 0 && micros === 0 && reserved === 0) return;
  await tx.execute(
    sql`update site_runtime_usage set
        conversations = greatest(0, conversations + ${conversations}),
        agent_micros = greatest(0, agent_micros + ${micros}),
        reserved_micros = greatest(0, reserved_micros + ${reserved}),
        updated_at = now()
      where workspace_id = ${scope.workspaceId} and site_id = ${siteId}
        and principal_key = ${window.principal} and period = ${window.period}
        and period_start = ${window.periodStart}::date`,
  );
}

type ConversationWindows = {
  visitorDay: UsageWindow;
  visitorMonth: UsageWindow;
  siteDay: UsageWindow;
  siteMonth: UsageWindow;
};

/** Lock a conversation's four usage windows in the one fixed order. */
async function lockConversationWindows(
  tx: Database,
  scope: SitePublishingScope,
  siteId: string,
  viewerPrincipal: string,
  budgetKey: string,
  periods: { day: string; month: string },
): Promise<ConversationWindows> {
  const visitorDay = await lockUsageWindow(tx, scope, siteId, viewerPrincipal, "day", periods.day);
  const visitorMonth = await lockUsageWindow(
    tx,
    scope,
    siteId,
    viewerPrincipal,
    "month",
    periods.month,
  );
  const siteDay = await lockUsageWindow(tx, scope, siteId, budgetKey, "day", periods.day);
  const siteMonth = await lockUsageWindow(tx, scope, siteId, budgetKey, "month", periods.month);
  return { visitorDay, visitorMonth, siteDay, siteMonth };
}

/** The spend budgets with the window each one is counted in, in check order. */
function spendBudgets(
  limits: SiteRuntimeBudgetLimits,
  windows: ConversationWindows,
): Array<{ budget: SiteRuntimeBudget; limit: number | null; window: UsageWindow }> {
  return [
    {
      budget: "agent_micros_per_visitor_per_day",
      limit: limits.agentMicrosPerVisitorPerDay,
      window: windows.visitorDay,
    },
    {
      budget: "agent_micros_per_visitor_per_month",
      limit: limits.agentMicrosPerVisitorPerMonth ?? null,
      window: windows.visitorMonth,
    },
    {
      budget: "agent_micros_per_site_per_day",
      limit: limits.agentMicrosPerSitePerDay ?? null,
      window: windows.siteDay,
    },
    {
      budget: "agent_micros_per_site_per_month",
      limit: limits.agentMicrosPerSitePerMonth,
      window: windows.siteMonth,
    },
  ];
}

/** The budgets a reservation is checked against (the Site's effective limits). */
export type SiteRuntimeBudgetLimits = {
  conversationsPerVisitorPerDay: number | null;
  conversationsPerSitePerDay: number | null;
  turnsPerConversation: number | null;
  agentMicrosPerConversation: number | null;
  agentMicrosPerVisitorPerDay: number | null;
  agentMicrosPerVisitorPerMonth?: number | null;
  agentMicrosPerSitePerDay?: number | null;
  agentMicrosPerSitePerMonth: number | null;
  /**
   * What one turn holds against the spend budgets while it runs (its actual
   * spend replaces it when settled), at most the conversation's own cap.
   * Unset: the whole cap.
   */
  turnReservationMicros?: number | null;
};

export type SiteRuntimeBudget =
  | "conversations_per_visitor_per_day"
  | "conversations_per_site_per_day"
  | "turns_per_conversation"
  | "agent_micros_per_conversation"
  | "agent_micros_per_visitor_per_day"
  | "agent_micros_per_visitor_per_month"
  | "agent_micros_per_site_per_day"
  | "agent_micros_per_site_per_month";

export type SiteRuntimeReservation =
  | {
      ok: true;
      limitMicros: number | null;
      executionLimitMicros: number | null;
      reservedMicros: number;
      /** A keyed Start was initialized while its repair request was being prepared. */
      alreadyStarted?: boolean;
    }
  | {
      ok: false;
      budget: SiteRuntimeBudget;
      /**
       * Only what running conversations hold refuses it: the budget has room
       * once their spend settles, so a retry shortly may succeed.
       */
      busy?: boolean;
    };

/** Hold the reservation row while its funded execution ceiling is stamped. */
export async function siteRuntimeFundedLimitInTransaction(
  tx: Database,
  scope: SitePublishingScope,
  sessionId: string,
): Promise<number | null> {
  const [row] = await rawRows<ConversationRow>(
    tx,
    sql`
    select ${CONVERSATION_COLUMNS} from site_runtime_conversations
    where workspace_id = ${scope.workspaceId} and session_id = ${sessionId} for update`,
  );
  if (!row) throw new SitePublishingError("not_found", "Conversation not found");
  return row.limit_micros === null
    ? null
    : Math.min(Number(row.limit_micros), Number(row.metered_micros) + Number(row.reserved_micros));
}

/** A conversation is not started on less than this (or its cap, when smaller). */
export const SITE_RUNTIME_MIN_RESERVATION_MICROS = 1_000;

const remaining = (limit: number | null, window: UsageWindow) =>
  limit === null ? Number.POSITIVE_INFINITY : limit - window.agentMicros - window.reservedMicros;

/** What a budget has left counting settled spend only (no reservations). */
const unspent = (limit: number | null, window: UsageWindow) =>
  limit === null ? Number.POSITIVE_INFINITY : limit - window.agentMicros;

/** One turn's reservation: the per-turn estimate, within what the conversation may still spend. */
const turnReservation = (limits: SiteRuntimeBudgetLimits, mayStillSpend: number) =>
  Math.max(
    0,
    Math.floor(Math.min(mayStillSpend, limits.turnReservationMicros ?? Number.POSITIVE_INFINITY)),
  );

/**
 * Start a conversation: in one transaction, count the start against the
 * visitor's and the Site's daily starts, and reserve its first turn (the
 * per-turn estimate, at most its cap) in the visitor's day and month and the
 * Site's day and month, refusing when any budget would be exceeded (`busy`
 * when only other running conversations' reservations are in the way). The
 * cap is the per-conversation limit, lowered to what the budgets still have;
 * the separate executionLimitMicros funds only this first increment.
 * The conversation row records the owner (Site and viewer) before the
 * session exists; `releaseSiteRuntimeConversationStart` undoes all of it.
 */
export async function reserveSiteRuntimeConversationStart(
  db: Database,
  scope: SitePublishingScope,
  input: {
    sessionId: string;
    siteId: string;
    viewerPrincipal: string;
    viewerKind: SiteRuntimeConversationViewerKind;
    /** Verified at sign-in, never taken from tool arguments. */
    viewerEmail?: string | null;
    toolIds: readonly string[];
    versionId: string | null;
    limits: SiteRuntimeBudgetLimits;
    /** The Site-wide windows to count in (default `*`; members use `*members`). */
    budgetKey?: string;
    admissionId?: string;
    now?: Date;
  },
): Promise<SiteRuntimeReservation> {
  if (!UUID.test(input.sessionId) || !UUID.test(input.siteId))
    throw new SitePublishingError("validation", "Invalid conversation");
  const periods = periodStarts(input.now ?? new Date());
  const { limits } = input;
  const budgetKey = input.budgetKey ?? SITE_RUNTIME_SITE_PRINCIPAL;
  return await withRlsContext(db, scope, async (tx) => {
    const windows = await lockConversationWindows(
      tx,
      scope,
      input.siteId,
      input.viewerPrincipal,
      budgetKey,
      periods,
    );
    if (
      limits.conversationsPerVisitorPerDay !== null &&
      windows.visitorDay.conversations >= limits.conversationsPerVisitorPerDay
    )
      return { ok: false, budget: "conversations_per_visitor_per_day" } as const;
    if (
      limits.conversationsPerSitePerDay !== null &&
      windows.siteDay.conversations >= limits.conversationsPerSitePerDay
    )
      return { ok: false, budget: "conversations_per_site_per_day" } as const;
    const cap = limits.agentMicrosPerConversation;
    const floor =
      cap === null ? 1 : Math.max(1, Math.min(cap, SITE_RUNTIME_MIN_RESERVATION_MICROS));
    let left = Number.POSITIVE_INFINITY;
    for (const budget of spendBudgets(limits, windows)) {
      const budgetLeft = remaining(budget.limit, budget.window);
      if (budgetLeft < floor)
        return {
          ok: false,
          budget: budget.budget,
          ...(unspent(budget.limit, budget.window) >= floor ? { busy: true } : {}),
        } as const;
      left = Math.min(left, budgetLeft);
    }
    const limitMicros = cap === null ? null : Math.max(0, Math.floor(Math.min(cap, left)));
    const reserve = limitMicros === null ? 0 : turnReservation(limits, limitMicros);
    await tx.execute(
      sql`insert into site_runtime_conversations (session_id, account_id, workspace_id, site_id,
          viewer_principal, viewer_kind, tool_ids, budget_key, version_id, turns, limit_micros,
          reserved_micros, reserved_day, reserved_month, admissions, reservation_windows_complete, viewer_email,
          pending_admission_id, pending_admission_until)
        values (${input.sessionId}, ${scope.accountId}, ${scope.workspaceId}, ${input.siteId},
          ${input.viewerPrincipal}, ${input.viewerKind}, ${JSON.stringify(input.toolIds)}::jsonb,
          ${budgetKey}, ${input.versionId}, 1, ${limitMicros}, ${reserve}, ${periods.day}::date,
          ${periods.month}::date, 1, true, ${input.viewerEmail ?? null},
          ${input.admissionId ?? null}::uuid,
          ${input.admissionId ? new Date(Date.now() + SITE_ADMISSION_RECOVERY_MS).toISOString() : null}::timestamptz)`,
    );
    for (const window of Object.values(windows))
      await adjustUsageWindow(tx, scope, input.siteId, window, {
        conversations: 1,
        reservedMicros: reserve,
      });
    // Bounded cleanup on the write path: usage rows of earlier periods.
    await tx.execute(
      sql`delete from site_runtime_usage where ctid = any(array(
          select ctid from site_runtime_usage
          where workspace_id = ${scope.workspaceId} and site_id = ${input.siteId}
            and ((period = 'day' and period_start < ${periods.day}::date - 1)
              or (period = 'month' and period_start < (${periods.month}::date - interval '1 month')::date))
          limit 100))`,
    );
    return {
      ok: true,
      limitMicros,
      executionLimitMicros: limitMicros === null ? null : reserve,
      reservedMicros: reserve,
    } as const;
  });
}

/**
 * Undo a conversation start whose session was never created: release its
 * reservation, uncount the start and forget the conversation.
 */
export async function releaseSiteRuntimeConversationStart(
  db: Database,
  scope: SitePublishingScope,
  input: { sessionId: string },
): Promise<void> {
  if (!UUID.test(input.sessionId)) return;
  await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<ConversationRow>(
      tx,
      sql`select ${CONVERSATION_COLUMNS} from site_runtime_conversations
        where workspace_id = ${scope.workspaceId} and session_id = ${input.sessionId}
        for update`,
    );
    if (!row) return;
    if (!(await conversationCanRelease(tx, scope, row, new Date()))) return;
    await tx.execute(sql`delete from site_runtime_conversations
      where workspace_id = ${scope.workspaceId} and session_id = ${input.sessionId}`);
    const reserved = Number(row.reserved_micros);
    const day = String(row.reserved_day ?? "").slice(0, 10);
    const month = String(row.reserved_month ?? "").slice(0, 10);
    const budgetKey = row.budget_key ?? SITE_RUNTIME_SITE_PRINCIPAL;
    const windows = [
      { principal: row.viewer_principal, period: "day" as const, periodStart: day },
      { principal: row.viewer_principal, period: "month" as const, periodStart: month },
      { principal: budgetKey, period: "day" as const, periodStart: day },
      { principal: budgetKey, period: "month" as const, periodStart: month },
    ];
    for (const window of windows)
      if (window.periodStart && conversationReservedInWindow(row, window))
        await adjustUsageWindow(tx, scope, row.site_id, window, {
          conversations: -1,
          reservedMicros: -reserved,
        });
  });
}

/**
 * Admit agent work in an existing conversation (a new message when
 * `newTurn`, else steering, resuming or running a queued message): under the
 * turn cap and its own spend cap, and set its reservation to one turn's
 * estimate (at most what the conversation may still spend), refusing when a
 * budget cannot hold it (`busy` when only other conversations' reservations
 * are in the way). A per-conversation limit lowered since the start lowers
 * the conversation's cap (returned as `limitMicros`; the caller stamps only
 * executionLimitMicros, cumulative spend plus funding, before work). `uncapped` (a workspace
 * member's conversation, including one started before members were uncapped)
 * drops the conversation's own cap and holds no reservation.
 */
export async function reserveSiteRuntimeConversationWork(
  db: Database,
  scope: SitePublishingScope,
  input: {
    sessionId: string;
    limits: SiteRuntimeBudgetLimits;
    newTurn: boolean;
    uncapped?: boolean;
    admissionId?: string;
    /** Repair only the first Start; do not fund a replay that already initialized. */
    repairStart?: boolean;
    now?: Date;
  },
): Promise<SiteRuntimeReservation> {
  if (!UUID.test(input.sessionId)) throw new SitePublishingError("not_found", "Not found");
  const periods = periodStarts(input.now ?? new Date());
  const { limits } = input;
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<ConversationRow>(
      tx,
      sql`select ${CONVERSATION_COLUMNS} from site_runtime_conversations
        where workspace_id = ${scope.workspaceId} and session_id = ${input.sessionId}
        for update`,
    );
    if (!row) throw new SitePublishingError("not_found", "Conversation not found");
    const conversation = toConversation(row);
    if (input.repairStart) {
      // Initial enqueue takes this same conversation lock through commit. Check
      // its canonical marker here, not just at the earlier HTTP read boundary.
      const [initialized] = await rawRows<{ started: boolean }>(
        tx,
        sql`select exists (
        select 1 from session_events where workspace_id = ${scope.workspaceId}
          and session_id = ${input.sessionId} and type = 'session.created'
      ) as started`,
      );
      if (initialized?.started)
        return {
          ok: true,
          alreadyStarted: true,
          limitMicros: conversation.limitMicros,
          executionLimitMicros:
            conversation.limitMicros === null
              ? null
              : Math.min(
                  conversation.limitMicros,
                  conversation.meteredMicros + conversation.reservedMicros,
                ),
          reservedMicros: conversation.reservedMicros,
        } as const;
    }
    if (row.pending_admission_id !== null)
      return { ok: false, budget: "agent_micros_per_conversation", busy: true } as const;
    if (
      input.newTurn &&
      limits.turnsPerConversation !== null &&
      conversation.turns >= limits.turnsPerConversation
    )
      return { ok: false, budget: "turns_per_conversation" } as const;
    const cap = input.uncapped
      ? null
      : conversation.limitMicros === null
        ? limits.agentMicrosPerConversation
        : limits.agentMicrosPerConversation === null
          ? conversation.limitMicros
          : Math.min(conversation.limitMicros, limits.agentMicrosPerConversation);
    if (cap !== null && conversation.meteredMicros >= cap)
      return { ok: false, budget: "agent_micros_per_conversation" } as const;
    let target = cap === null ? 0 : turnReservation(limits, cap - conversation.meteredMicros);
    const windows = await lockConversationWindows(
      tx,
      scope,
      conversation.siteId,
      conversation.viewerPrincipal,
      conversation.budgetKey,
      periods,
    );
    const reservedDay = String(row.reserved_day ?? "").slice(0, 10);
    const reservedMonth = String(row.reserved_month ?? "").slice(0, 10);
    // A reservation counted in an earlier period vanished when that window rolled.
    const ownReservation = (window: UsageWindow) =>
      conversationReservedInWindow(row, window) &&
      (window.period === "day" ? reservedDay === periods.day : reservedMonth === periods.month)
        ? conversation.reservedMicros
        : 0;
    const budgets = spendBudgets(limits, windows);
    const floor = Math.min(SITE_RUNTIME_MIN_RESERVATION_MICROS, target);
    // Reserve the estimate capped by what remains, including this conversation's
    // own existing reservation, rather than refusing a smaller last turn.
    for (const budget of budgets) {
      const room = remaining(budget.limit, budget.window) + ownReservation(budget.window);
      if (room < floor)
        return {
          ok: false,
          budget: budget.budget,
          // Settled spend alone leaves room for this turn: others' reservations refuse it.
          ...(unspent(budget.limit, budget.window) >= floor ? { busy: true } : {}),
        } as const;
      target = Math.min(target, Math.max(0, room));
    }
    for (const budget of budgets)
      if (budget.limit !== null && budget.window.agentMicros >= budget.limit)
        return { ok: false, budget: budget.budget } as const;
    for (const window of Object.values(windows))
      await adjustUsageWindow(tx, scope, conversation.siteId, window, {
        reservedMicros: target - ownReservation(window),
      });
    await tx.execute(
      sql`update site_runtime_conversations set reserved_micros = ${target},
          reserved_day = ${periods.day}::date, reserved_month = ${periods.month}::date,
          limit_micros = ${cap}, turns = turns + ${input.newTurn ? 1 : 0},
          admissions = admissions + 1, reservation_windows_complete = true, updated_at = now(),
          pending_admission_id = ${input.admissionId ?? null}::uuid,
          pending_admission_until = ${input.admissionId ? new Date(Date.now() + SITE_ADMISSION_RECOVERY_MS).toISOString() : null}::timestamptz
        where workspace_id = ${scope.workspaceId} and session_id = ${input.sessionId}`,
    );
    return {
      ok: true,
      limitMicros: cap,
      executionLimitMicros: cap === null ? null : conversation.meteredMicros + target,
      reservedMicros: target,
    } as const;
  });
}

/**
 * Bring a conversation's counted spend up to `usedMicros` (its session usage
 * so far): add the difference to the viewer's day and the Site's day and
 * month, and release that much of its reservation. When the session is
 * `idle` (no turn running or queued) the whole reservation is released, but
 * only if no work was admitted since `expected` was read (its `admissions`
 * counter moves with every admission, even one that leaves the reservation
 * as it was). Never counts the same micro twice; spend never goes down.
 * Returns the spend added.
 */
export async function settleSiteRuntimeConversationSpend(
  db: Database,
  scope: SitePublishingScope,
  input: {
    sessionId: string;
    usedMicros: number;
    idle?: boolean;
    /** The conversation as read before the session status (guards the idle release). */
    expected?: Pick<SiteRuntimeConversationRecord, "admissions">;
    now?: Date;
  },
): Promise<number> {
  if (!UUID.test(input.sessionId)) return 0;
  const periods = periodStarts(input.now ?? new Date());
  const used = Math.max(0, Math.floor(input.usedMicros));
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<ConversationRow>(
      tx,
      sql`select ${CONVERSATION_COLUMNS} from site_runtime_conversations
        where workspace_id = ${scope.workspaceId} and session_id = ${input.sessionId}
        for update`,
    );
    if (!row) return 0;
    const conversation = toConversation(row);
    const delta = Math.max(0, used - conversation.meteredMicros);
    const unchanged =
      input.expected === undefined || input.expected.admissions === conversation.admissions;
    // Even an aged reservation or an idle status can have queued work. Pending
    // admission and the locked canonical queue, not those hints, decide release.
    const expiredAdmission =
      row.pending_admission_id !== null &&
      new Date(String(row.pending_admission_until)).getTime() <=
        (input.now ?? new Date()).getTime();
    const canRelease =
      ((input.idle && unchanged) || expiredAdmission) &&
      (await conversationCanRelease(tx, scope, row, input.now ?? new Date()));
    const release = canRelease
      ? conversation.reservedMicros
      : Math.min(conversation.reservedMicros, delta);
    if (delta === 0 && release === 0) return 0;
    const reservedDay = String(row.reserved_day ?? "").slice(0, 10);
    const reservedMonth = String(row.reserved_month ?? "").slice(0, 10);
    const windows = [
      { principal: conversation.viewerPrincipal, period: "day" as const, reservedIn: reservedDay },
      {
        principal: conversation.viewerPrincipal,
        period: "month" as const,
        reservedIn: reservedMonth,
      },
      { principal: conversation.budgetKey, period: "day" as const, reservedIn: reservedDay },
      {
        principal: conversation.budgetKey,
        period: "month" as const,
        reservedIn: reservedMonth,
      },
    ];
    // Legacy member rows retain the original reservation key for safe release,
    // but their newly settled spend must never consume the non-member budget.
    const legacyMember =
      conversation.viewerKind === "member" &&
      conversation.budgetKey === SITE_RUNTIME_SITE_PRINCIPAL;
    for (const window of windows) {
      const current = await lockUsageWindow(
        tx,
        scope,
        conversation.siteId,
        window.principal,
        window.period,
        periods[window.period],
      );
      // Spend lands in the current period; the release only in the period the
      // reservation was counted in (gone if that window has rolled since).
      await adjustUsageWindow(tx, scope, conversation.siteId, current, {
        agentMicros: legacyMember && window.principal === SITE_RUNTIME_SITE_PRINCIPAL ? 0 : delta,
        reservedMicros:
          current.periodStart === window.reservedIn && conversationReservedInWindow(row, window)
            ? -release
            : 0,
      });
    }
    if (legacyMember && delta > 0) {
      for (const period of ["day", "month"] as const) {
        const memberWindow = await lockUsageWindow(
          tx,
          scope,
          conversation.siteId,
          SITE_RUNTIME_MEMBERS_PRINCIPAL,
          period,
          periods[period],
        );
        await adjustUsageWindow(tx, scope, conversation.siteId, memberWindow, {
          agentMicros: delta,
        });
      }
    }
    await tx.execute(
      sql`update site_runtime_conversations set metered_micros = ${Math.max(
        used,
        conversation.meteredMicros,
      )}, reserved_micros = ${conversation.reservedMicros - release}, updated_at = now()
        where workspace_id = ${scope.workspaceId} and session_id = ${input.sessionId}`,
    );
    return delta;
  });
}

export type SiteRuntimeRateBucket = "requests" | "guest_writes" | "reports" | "sign_in";

/**
 * Count one operation in a fixed one-minute window for a principal and
 * bucket. Returns whether it is within `limit` and, when not, the seconds
 * until the window ends.
 */
export async function consumeSiteRuntimeRate(
  db: Database,
  scope: SitePublishingScope,
  input: {
    siteId: string;
    principal: string;
    bucket: SiteRuntimeRateBucket;
    limit: number;
    now?: Date;
    /** Force (or skip) the stale-window cleanup; by default it runs on about 1% of calls. */
    sweep?: boolean;
  },
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const now = input.now ?? new Date();
  const window = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const cap = Math.max(0, Math.floor(input.limit));
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<{ operations: number; inserted: boolean }>(
      tx,
      sql`insert into site_runtime_rate_windows (account_id, workspace_id, site_id, principal_key,
          bucket, window_started_at, operations)
        values (${scope.accountId}, ${scope.workspaceId}, ${input.siteId}, ${input.principal.slice(0, 300)},
          ${input.bucket}, ${window.toISOString()}::timestamptz, 1)
        on conflict (workspace_id, site_id, principal_key, bucket) do update set
          operations = case
            when site_runtime_rate_windows.window_started_at = excluded.window_started_at
              then least(site_runtime_rate_windows.operations + 1, ${cap + 1})
            when site_runtime_rate_windows.window_started_at > excluded.window_started_at
              then least(site_runtime_rate_windows.operations + 1, ${cap + 1})
            else 1 end,
          window_started_at = greatest(site_runtime_rate_windows.window_started_at,
            excluded.window_started_at)
        returning operations, (xmax = 0) as inserted`,
    );
    // Bounded cleanup on the write path, keeping pace with new principals:
    // every new row deletes up to a few of this Site's stale windows, and
    // about 1% of calls delete a larger batch.
    const sweep = input.sweep ?? Math.random() < 0.01;
    if (sweep || row?.inserted === true)
      await tx.execute(
        sql`delete from site_runtime_rate_windows where ctid = any(array(
            select ctid from site_runtime_rate_windows
            where workspace_id = ${scope.workspaceId} and site_id = ${input.siteId}
              and window_started_at < now() - interval '10 minutes'
            limit ${sweep ? 100 : 4}))`,
      );
    const allowed = Number(row!.operations) <= cap;
    return {
      allowed,
      retryAfterSeconds: allowed
        ? 0
        : Math.max(1, Math.ceil((window.getTime() + 60_000 - now.getTime()) / 1000)),
    };
  });
}
