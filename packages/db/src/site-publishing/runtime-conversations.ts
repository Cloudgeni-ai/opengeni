import { sql } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "../database";
import { sessionQueueIsEmptyInTransaction } from "../empty-session-queue";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { type SitePublishingScope, UUID, date, jsonValue } from "./rows";

// --- conversations and budgets ---------------------------------------------------

/** Verified identity retained at start; legacy conversations use a matching signed-in Site session. */
export async function siteRuntimeConversationViewerEmail(
  db: Database,
  scope: SitePublishingScope,
  sessionId: string,
): Promise<string | null> {
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<{ email: string | null }>(
      tx,
      sql`
      select coalesce(c.viewer_email, (
        select v.email from site_viewer_sessions v
        where v.workspace_id = c.workspace_id and v.site_id = c.site_id
          and 'user:' || v.subject_id = c.viewer_principal
        order by v.created_at desc limit 1
      )) as email from site_runtime_conversations c
      where c.workspace_id = ${scope.workspaceId} and c.session_id = ${sessionId}`,
    );
    return row?.email ?? null;
  });
}

/** Who started a Site conversation, as the Site saw them then. */
export type SiteRuntimeConversationViewerKind = "member" | "invited" | "user" | "guest";

export type SiteRuntimeConversationRecord = {
  sessionId: string;
  siteId: string;
  viewerPrincipal: string;
  viewerKind: SiteRuntimeConversationViewerKind;
  /** The workspace tools (MCP connection ids) the conversation was started with. */
  toolIds: string[];
  /**
   * The Site-wide usage windows it counts in: `*` for viewers outside the
   * workspace (the Site's budgets), `*members` for workspace members.
   */
  budgetKey: string;
  versionId: string | null;
  turns: number;
  meteredMicros: number;
  /** The conversation's total spend cap; execution receives only funded increments. */
  limitMicros: number | null;
  reservedMicros: number;
  /** Work admitted so far (start, messages, steering, resumes). */
  admissions: number;
  createdAt: Date;
  /** Last admitted work or counted spend. */
  updatedAt: Date;
};

export type ConversationRow = {
  session_id: string;
  site_id: string;
  viewer_principal: string;
  viewer_kind: string;
  tool_ids: unknown;
  budget_key: string | null;
  version_id: string | null;
  turns: number;
  metered_micros: string | number;
  limit_micros: string | number | null;
  reserved_micros: string | number;
  reserved_day: unknown;
  reserved_month: unknown;
  reservation_windows_complete: boolean;
  pending_admission_id: string | null;
  pending_admission_until: unknown;
  admissions: string | number;
  created_at: unknown;
  updated_at: unknown;
};

export const CONVERSATION_COLUMNS = sql`session_id, site_id, viewer_principal, viewer_kind, tool_ids,
  budget_key, version_id, turns,
  metered_micros, limit_micros, reserved_micros, reserved_day::text as reserved_day,
  reserved_month::text as reserved_month, reservation_windows_complete,
  pending_admission_id, pending_admission_until, admissions, created_at, updated_at`;

/** A timeout is only permission to reconcile, never proof that enqueue failed. */
export const SITE_ADMISSION_RECOVERY_MS = 10 * 60 * 1000;

/** Caller holds the conversation lock, before the canonical session lock. */
export async function conversationCanRelease(
  tx: Database,
  scope: SitePublishingScope,
  row: ConversationRow,
  now: Date,
): Promise<boolean> {
  if (row.pending_admission_id !== null) {
    if (new Date(String(row.pending_admission_until)).getTime() > now.getTime()) return false;
    // Revocation and queue reconciliation are atomic with release. A dispatch
    // that has not committed must acquire this row and will reject the old token.
    await tx.execute(sql`update site_runtime_conversations
      set pending_admission_id = null, pending_admission_until = null
      where workspace_id = ${scope.workspaceId} and session_id = ${row.session_id}`);
  }
  const locks = await lockSessionEventWriteRows(tx, {
    workspaceId: scope.workspaceId,
    sessionIds: [row.session_id],
    controlLock: "none",
  });
  return (
    locks.sessions.length === 0 ||
    (await sessionQueueIsEmptyInTransaction(tx, scope.workspaceId, row.session_id))
  );
}

/** A returned dispatch has finished; exceptions retain the pending marker for reconciliation. */
export async function finishSiteRuntimeAdmission(
  db: Database,
  scope: SitePublishingScope,
  input: { sessionId: string; admissionId: string },
): Promise<void> {
  await withRlsContext(db, scope, async (tx) => {
    await tx.execute(sql`update site_runtime_conversations
      set pending_admission_id = null, pending_admission_until = null
      where workspace_id = ${scope.workspaceId} and session_id = ${input.sessionId}
        and pending_admission_id = ${input.admissionId}::uuid`);
  });
}

/** Previous-release writers reserved all windows except viewer-month. */
export function conversationReservedInWindow(
  row: ConversationRow,
  window: { principal: string; period: "day" | "month" },
): boolean {
  return (
    row.reservation_windows_complete ||
    window.principal !== row.viewer_principal ||
    window.period === "day"
  );
}

export function toConversation(row: ConversationRow): SiteRuntimeConversationRecord {
  return {
    sessionId: row.session_id,
    siteId: row.site_id,
    viewerPrincipal: row.viewer_principal,
    viewerKind: row.viewer_kind as SiteRuntimeConversationViewerKind,
    toolIds: jsonValue<string[] | null>(row.tool_ids) ?? [],
    budgetKey: row.budget_key ?? SITE_RUNTIME_SITE_PRINCIPAL,
    versionId: row.version_id,
    turns: Number(row.turns),
    meteredMicros: Number(row.metered_micros),
    limitMicros: row.limit_micros === null ? null : Number(row.limit_micros),
    reservedMicros: Number(row.reserved_micros),
    admissions: Number(row.admissions),
    createdAt: date(row.created_at),
    updatedAt: date(row.updated_at),
  };
}

/** The conversation when it belongs to this Site and viewer; null otherwise. */
export async function getOwnedSiteRuntimeConversation(
  db: Database,
  scope: SitePublishingScope,
  input: { sessionId: string; siteId: string; viewerPrincipal: string },
): Promise<SiteRuntimeConversationRecord | null> {
  if (!UUID.test(input.sessionId)) return null;
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<ConversationRow>(
      tx,
      sql`select ${CONVERSATION_COLUMNS} from site_runtime_conversations
        where workspace_id = ${scope.workspaceId} and session_id = ${input.sessionId}
          and site_id = ${input.siteId} and viewer_principal = ${input.viewerPrincipal}`,
    );
    return row ? toConversation(row) : null;
  });
}

/**
 * Whether an agent session belongs to a published Site's agent, and which
 * conversation (Site and viewer) it serves. A session tree whose root was
 * started by a Site's service principal (`site:<siteId>`) is a Site agent;
 * its conversation row names the viewer. `siteAgent` without a conversation
 * (a row that is gone or never written) must fail closed. A session that
 * cannot be read is reported as a Site agent without a conversation too.
 */
export async function findSiteRuntimeAgentConversation(
  db: Database,
  scope: SitePublishingScope,
  sessionId: string,
): Promise<{ siteAgent: boolean; conversation: SiteRuntimeConversationRecord | null }> {
  if (!UUID.test(sessionId)) return { siteAgent: true, conversation: null };
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<
      { root_creator: string | null; root_id: string | null } & Partial<ConversationRow>
    >(
      tx,
      sql`select r.created_by_subject_id as root_creator, r.id as root_id,
            c.session_id, c.site_id, c.viewer_principal, c.viewer_kind, c.tool_ids,
            c.budget_key, c.version_id, c.turns, c.metered_micros, c.limit_micros,
            c.reserved_micros, c.reserved_day::text as reserved_day,
            c.reserved_month::text as reserved_month, c.admissions, c.created_at, c.updated_at
          from sessions s
          left join sessions r on r.workspace_id = s.workspace_id
            and r.id = coalesce(s.root_session_id, s.id)
          left join site_runtime_conversations c on c.workspace_id = s.workspace_id
            and c.session_id = r.id
          where s.workspace_id = ${scope.workspaceId} and s.id = ${sessionId}`,
    );
    if (!row || !row.root_id) return { siteAgent: true, conversation: null };
    const conversation = row.session_id ? toConversation(row as ConversationRow) : null;
    const siteAgent = conversation !== null || (row.root_creator ?? "").startsWith("site:");
    return { siteAgent, conversation };
  });
}

export async function listOwnedSiteRuntimeConversations(
  db: Database,
  scope: SitePublishingScope,
  input: { siteId: string; viewerPrincipal: string; limit: number },
): Promise<SiteRuntimeConversationRecord[]> {
  return await withRlsContext(db, scope, async (tx) =>
    (
      await rawRows<ConversationRow>(
        tx,
        sql`select ${CONVERSATION_COLUMNS} from site_runtime_conversations
          where workspace_id = ${scope.workspaceId} and site_id = ${input.siteId}
            and viewer_principal = ${input.viewerPrincipal}
          order by created_at desc limit ${Math.max(1, Math.min(input.limit, 100))}`,
      )
    ).map(toConversation),
  );
}

/** Statuses of a session with no turn running or queued. */
const IDLE_SESSION_STATUSES = ["idle", "failed", "cancelled"];

/** Age triggers reconciliation; the canonical queue still decides whether funding can be released. */
export const SITE_RUNTIME_RESERVATION_MAX_IDLE_HOURS = 6;

/** A sweep revisits a conversation at most this often. */
const SWEEP_REVISIT_SECONDS = 30;

/** A start whose session has not appeared after this long failed before its create committed. */
export const SITE_RUNTIME_ABANDONED_START_MINUTES = 10;

export type SiteRuntimeSweepCandidate = SiteRuntimeConversationRecord & {
  /** No admitted work or counted spend for `SITE_RUNTIME_RESERVATION_MAX_IDLE_HOURS`. */
  aged: boolean;
};

/**
 * Claim up to `limit` of the Site's conversations whose reservation can
 * likely be released, and mark them visited: those whose session is idle,
 * failed or cancelled, starts whose session never appeared, and
 * reservations inactive for `SITE_RUNTIME_RESERVATION_MAX_IDLE_HOURS`.
 * Least recently visited first, each at most every 30 seconds, so repeated
 * sweeps move through the Site instead of revisiting the same rows.
 * Running conversations are not candidates: settling them would only move
 * reserved spend into counted spend, freeing nothing.
 */
export async function claimSiteRuntimeReservationSweep(
  db: Database,
  scope: SitePublishingScope,
  input: { siteId: string; limit: number; now?: Date },
): Promise<SiteRuntimeSweepCandidate[]> {
  if (!UUID.test(input.siteId)) return [];
  const now = (input.now ?? new Date()).toISOString();
  return await withRlsContext(db, scope, async (tx) =>
    (
      await rawRows<ConversationRow & { aged: boolean }>(
        tx,
        sql`with picked as (
            select c.session_id as picked_id from site_runtime_conversations c
            left join sessions s on s.workspace_id = c.workspace_id and s.id = c.session_id
            where c.workspace_id = ${scope.workspaceId} and c.site_id = ${input.siteId}
              and c.reserved_micros > 0
              and (c.swept_at is null
                or c.swept_at < ${now}::timestamptz - make_interval(secs => ${SWEEP_REVISIT_SECONDS}))
              and (s.status in (${sql.join(
                IDLE_SESSION_STATUSES.map((status) => sql`${status}`),
                sql`, `,
              )})
                or (s.id is null and c.created_at < ${now}::timestamptz
                  - make_interval(mins => ${SITE_RUNTIME_ABANDONED_START_MINUTES}))
                or c.pending_admission_until <= ${now}::timestamptz
                or c.updated_at < ${now}::timestamptz
                  - make_interval(hours => ${SITE_RUNTIME_RESERVATION_MAX_IDLE_HOURS}))
            order by c.swept_at asc nulls first, c.updated_at asc
            limit ${Math.max(1, Math.min(input.limit, 100))}
            for update of c skip locked
          )
          update site_runtime_conversations c set swept_at = ${now}::timestamptz
          from picked
          where c.workspace_id = ${scope.workspaceId} and c.session_id = picked.picked_id
          returning ${CONVERSATION_COLUMNS}, c.updated_at < ${now}::timestamptz
            - make_interval(hours => ${SITE_RUNTIME_RESERVATION_MAX_IDLE_HOURS}) as aged`,
      )
    ).map((row) => ({ ...toConversation(row), aged: row.aged === true })),
  );
}

/** Statuses of a session that may still run or queue agent work. */
const ACTIVE_SESSION_STATUSES = [
  "queued",
  "running",
  "requires_action",
  "recovering",
  "waiting_capacity",
];

/**
 * The Site's conversations whose session may still be working, among those
 * active in the last two days (bounded: at most `limit`, newest first).
 */
export async function listActiveSiteRuntimeConversations(
  db: Database,
  scope: SitePublishingScope,
  input: {
    siteId: string;
    limit: number;
  },
): Promise<string[]> {
  if (!UUID.test(input.siteId)) return [];
  return await withRlsContext(db, scope, async (tx) =>
    (
      await rawRows<{ session_id: string }>(
        tx,
        sql`select c.session_id from site_runtime_conversations c
          join sessions s on s.workspace_id = c.workspace_id and s.id = c.session_id
          where c.workspace_id = ${scope.workspaceId} and c.site_id = ${input.siteId}
            and c.updated_at > now() - interval '2 days'
            and s.status in (${sql.join(
              ACTIVE_SESSION_STATUSES.map((status) => sql`${status}`),
              sql`, `,
            )})
          order by c.updated_at desc limit ${Math.max(1, Math.min(input.limit, 500))}`,
      )
    ).map((row) => row.session_id),
  );
}

/** Keyset-paged lifecycle inventory; no viewer transcript or age/count cutoff. */
export async function listSiteRuntimeCancellationCandidates(
  db: Database,
  scope: SitePublishingScope,
  input: {
    siteId: string;
    after?: string;
    limit: number;
    startedBefore: Date;
  },
): Promise<string[]> {
  return withRlsContext(db, scope, async (tx) =>
    (
      await rawRows<{ session_id: string }>(
        tx,
        sql`
      select c.session_id from site_runtime_conversations c
      where c.account_id=${scope.accountId} and c.workspace_id=${scope.workspaceId}
        and c.site_id=${input.siteId} and c.created_at <= ${input.startedBefore.toISOString()}::timestamptz
        ${input.after ? sql`and c.session_id > ${input.after}::uuid` : sql``}
      order by c.session_id limit ${Math.max(1, Math.min(input.limit, 200))}
    `,
      )
    ).map((row) => row.session_id),
  );
}

/** The Site-wide principal key in usage windows. */
export const SITE_RUNTIME_SITE_PRINCIPAL = "*";
