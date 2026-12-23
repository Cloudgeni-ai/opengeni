import { and, eq, not, sql, type SQL } from "drizzle-orm";
import { rawRows, withWorkspaceRls, type Database } from "./database";
import { withSessionRlsActorContext } from "./database/actor-context";
import { othersPrivateSlackChatSql } from "./sessions/private-slack";
import { anyOf } from "./sql-arrays";
import * as schema from "./schema";

// The inbox (0655). Session events open and close items in the event writer's
// transaction; these owner-run functions read them and record the person's own
// attention. Every call is scoped to one account and one recipient subject.

export type InboxItemRow = {
  id: string;
  workspaceId: string;
  sessionId: string;
  kind: "question" | "approval" | "goal_paused" | "notification" | "reply";
  sourceKey: string;
  title: string;
  subtitle: string;
  body: string;
  facts: Array<{ label: string; value: string }>;
  link: { url: string; label: string } | null;
  eventSequence: number | null;
  choices: Array<{ id: string; label: string }>;
  /** An approval its tool's MCP server asks a question about (1113); null otherwise. */
  serverQuestion: { server: string; kind: "confirm" | "form"; round: number } | null;
  urgency: "normal" | "time_sensitive";
  status: "open" | "resolved" | "withdrawn" | "dismissed";
  unread: boolean;
  snoozedUntil: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  /** Another member whose agent sent this notification (0708); null for the person's own. */
  sender: { subjectId: string; label: string } | null;
  /**
   * A schedule's current note (1957): its thread and the earlier notes it
   * replaced, newest first (at most 20). Null otherwise.
   */
  thread: InboxItemThreadRow | null;
};

export type InboxItemThreadRow = {
  key: string;
  earlierCount: number;
  earlier: Array<{
    id: string;
    title: string;
    subtitle: string;
    sessionId: string | null;
    eventSequence: number | null;
    createdAt: string;
  }>;
};

/**
 * A notification about something other than a chat (1503), such as a
 * subscription account that needs signing in again: no session, and always a
 * link (a path in the web app, or an https URL).
 */
export type InboxNoticeRow = Omit<InboxItemRow, "sessionId" | "kind" | "link"> & {
  sessionId: null;
  kind: "notification";
  link: { url: string; label: string };
};

type InboxItemRecord = {
  id: string;
  workspace_id: string;
  session_id: string | null;
  kind: InboxItemRow["kind"];
  source_key: string;
  title: string;
  subtitle: string;
  body: string;
  facts: unknown;
  link: unknown;
  event_sequence: number | null;
  choices: unknown;
  urgency: InboxItemRow["urgency"];
  status: InboxItemRow["status"];
  unread: boolean;
  snoozed_until: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  resolved_at: Date | string | null;
  sender_subject_id: string | null;
  sender_label: string | null;
};

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

function isoOrNull(value: Date | string | null): string | null {
  return value === null ? null : iso(value);
}

function choicesOf(value: unknown): Array<{ id: string; label: string }> {
  const parsed = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((choice: unknown) => {
    if (typeof choice !== "object" || choice === null) return [];
    const { id, label } = choice as { id?: unknown; label?: unknown };
    return typeof id === "string" && typeof label === "string" ? [{ id, label }] : [];
  });
}

/**
 * The server question an approval item carries as one `{serverQuestion}`
 * element of its choices (1113), so the list keeps its shipped signature.
 * choicesOf keeps only `{id, label}` entries and drops it.
 */
function serverQuestionOf(choices: unknown): InboxItemRow["serverQuestion"] {
  const parsed = jsonValue(choices);
  if (!Array.isArray(parsed)) return null;
  for (const choice of parsed as unknown[]) {
    if (typeof choice !== "object" || choice === null) continue;
    const question = (choice as { serverQuestion?: unknown }).serverQuestion;
    if (typeof question !== "object" || question === null) continue;
    const { server, kind, round } = question as {
      server?: unknown;
      kind?: unknown;
      round?: unknown;
    };
    if (typeof server !== "string" || !server) return null;
    if (typeof round !== "number" || !Number.isInteger(round) || round < 1) return null;
    return { server, kind: kind === "confirm" ? "confirm" : "form", round };
  }
  return null;
}

function jsonValue(value: unknown): unknown {
  return typeof value === "string" ? (JSON.parse(value) as unknown) : value;
}

/**
 * The thread a schedule's note carries as one `{thread}` element of its
 * choices (1957), like the server question. Null when absent or malformed.
 */
function threadOf(choices: unknown): InboxItemThreadRow | null {
  const parsed = jsonValue(choices);
  if (!Array.isArray(parsed)) return null;
  for (const choice of parsed as unknown[]) {
    if (typeof choice !== "object" || choice === null) continue;
    const thread = (choice as { thread?: unknown }).thread;
    if (typeof thread !== "object" || thread === null) continue;
    const { key, earlierCount, earlier } = thread as {
      key?: unknown;
      earlierCount?: unknown;
      earlier?: unknown;
    };
    if (typeof key !== "string" || !key) return null;
    const entries = Array.isArray(earlier) ? (earlier as unknown[]) : [];
    return {
      key,
      earlierCount:
        typeof earlierCount === "number" && Number.isInteger(earlierCount) && earlierCount > 0
          ? earlierCount
          : 0,
      earlier: entries
        .flatMap((entry) => {
          if (typeof entry !== "object" || entry === null) return [];
          const row = entry as Record<string, unknown>;
          if (typeof row.id !== "string" || typeof row.title !== "string") return [];
          const created = typeof row.createdAt === "string" ? Date.parse(row.createdAt) : NaN;
          if (!Number.isFinite(created)) return [];
          return [
            {
              id: row.id,
              title: row.title,
              subtitle: typeof row.subtitle === "string" ? row.subtitle : "",
              sessionId: typeof row.sessionId === "string" ? row.sessionId : null,
              eventSequence:
                typeof row.eventSequence === "number" &&
                Number.isInteger(row.eventSequence) &&
                row.eventSequence > 0
                  ? row.eventSequence
                  : null,
              createdAt: new Date(created).toISOString(),
            },
          ];
        })
        .slice(0, 20),
    };
  }
  return null;
}

function factsOf(value: unknown): Array<{ label: string; value: string }> {
  const parsed = jsonValue(value);
  if (!Array.isArray(parsed)) return [];
  return parsed
    .flatMap((fact: unknown) => {
      if (typeof fact !== "object" || fact === null) return [];
      const { label, value: text } = fact as { label?: unknown; value?: unknown };
      return typeof label === "string" && typeof text === "string" ? [{ label, value: text }] : [];
    })
    .slice(0, 4);
}

/** An https URL, or (on a chat-less notice) a path in the web app. */
function linkOf(value: unknown, allowPath = false): { url: string; label: string } | null {
  const parsed = jsonValue(value);
  if (typeof parsed !== "object" || parsed === null) return null;
  const { url, label } = parsed as { url?: unknown; label?: unknown };
  if (typeof url !== "string" || typeof label !== "string") return null;
  if (/^https:\/\//iu.test(url)) return { url, label };
  return allowPath && /^\/(?![/\\])/u.test(url) ? { url, label } : null;
}

function inboxRowOf(row: InboxItemRecord): Omit<InboxItemRow, "sessionId" | "link"> {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    kind: row.kind,
    sourceKey: row.source_key,
    title: row.title,
    subtitle: row.subtitle ?? "",
    body: row.body,
    facts: factsOf(row.facts),
    eventSequence: row.event_sequence ?? null,
    choices: choicesOf(row.choices),
    serverQuestion: serverQuestionOf(row.choices),
    urgency: row.urgency,
    status: row.status,
    unread: row.unread,
    snoozedUntil: isoOrNull(row.snoozed_until),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    resolvedAt: isoOrNull(row.resolved_at),
    sender: row.sender_subject_id
      ? { subjectId: row.sender_subject_id, label: row.sender_label ?? "A teammate" }
      : null,
    thread: threadOf(row.choices),
  };
}

/**
 * The person's open items in one account, newest first: items from chats and
 * notices about something other than a chat (1503).
 */
export async function listInboxEntries(
  db: Database,
  input: { accountId: string; subjectId: string },
): Promise<Array<InboxItemRow | InboxNoticeRow>> {
  const rows = await rawRows<InboxItemRecord>(
    db,
    sql`select * from opengeni_private.list_inbox_items_v3(
      ${input.accountId}::uuid, ${input.subjectId}::text
    )`,
  );
  return rows.flatMap((row): Array<InboxItemRow | InboxNoticeRow> => {
    if (row.session_id !== null) {
      return [{ ...inboxRowOf(row), sessionId: row.session_id, link: linkOf(row.link) }];
    }
    const link = linkOf(row.link, true);
    return row.kind === "notification" && link
      ? [{ ...inboxRowOf(row), sessionId: null, kind: "notification", link }]
      : [];
  });
}

/** The person's open items from chats in one account, newest first. */
export async function listInboxItems(
  db: Database,
  input: { accountId: string; subjectId: string },
): Promise<InboxItemRow[]> {
  return (await listInboxEntries(db, input)).filter(
    (row): row is InboxItemRow => row.sessionId !== null,
  );
}

export type InboxItemRef = {
  id: string;
  workspaceId: string;
  /** Null for a notice about something other than a chat (1503). */
  sessionId: string | null;
  kind: InboxItemRow["kind"];
  sourceKey: string;
  status: InboxItemRow["status"];
};

/** One of the person's items, in any status; null when it is not theirs. */
export async function getInboxItem(
  db: Database,
  input: { itemId: string; accountId: string; subjectId: string },
): Promise<InboxItemRef | null> {
  const [row] = await rawRows<{
    id: string;
    workspace_id: string;
    session_id: string | null;
    kind: InboxItemRow["kind"];
    source_key: string;
    status: InboxItemRow["status"];
  }>(
    db,
    sql`select * from opengeni_private.inbox_item_v1(
      ${input.itemId}::uuid, ${input.accountId}::uuid, ${input.subjectId}::text
    )`,
  );
  return row
    ? {
        id: row.id,
        workspaceId: row.workspace_id,
        sessionId: row.session_id,
        kind: row.kind,
        sourceKey: row.source_key,
        status: row.status,
      }
    : null;
}

/**
 * Record the person's attention on one of their items. `snoozedUntil: null`
 * unsnoozes; omit it to leave the snooze. Returns false when the item is not theirs.
 */
export async function updateInboxItemAttention(
  db: Database,
  input: {
    itemId: string;
    accountId: string;
    subjectId: string;
    seen?: boolean;
    snoozedUntil?: string | null;
    dismissed?: boolean;
  },
): Promise<boolean> {
  const setSnooze = input.snoozedUntil !== undefined;
  const [row] = await rawRows<{ id: string | null }>(
    db,
    sql`select opengeni_private.update_inbox_item_attention_v1(
      ${input.itemId}::uuid, ${input.accountId}::uuid, ${input.subjectId}::text,
      ${input.seen === true}::boolean, ${setSnooze}::boolean,
      ${setSnooze ? input.snoozedUntil : null}::timestamptz, ${input.dismissed === true}::boolean
    ) as id`,
  );
  return Boolean(row?.id);
}

/** An agent tidying the person's inbox; only notifications can be dismissed this way. */
export async function dismissInboxNotification(
  db: Database,
  input: { itemId: string; accountId: string; subjectId: string },
): Promise<boolean> {
  const [row] = await rawRows<{ id: string | null }>(
    db,
    sql`select opengeni_private.dismiss_inbox_notification_v1(
      ${input.itemId}::uuid, ${input.accountId}::uuid, ${input.subjectId}::text
    ) as id`,
  );
  return Boolean(row?.id);
}

/**
 * What the inbox made of a posted notification (2144): it opened (again) and
 * alerts, opened without a new alert (a schedule's repeated note), changed an
 * open item in place, repeated one the person had dismissed, or was filed at
 * once under the note of a schedule's newer run, where nobody sees it.
 */
export type InboxNoticeOutcome =
  | "opened"
  | "opened_quietly"
  | "updated"
  | "still_dismissed"
  | "filed_late";

const INBOX_NOTICE_OUTCOMES: ReadonlySet<string> = new Set<InboxNoticeOutcome>([
  "opened",
  "opened_quietly",
  "updated",
  "still_dismissed",
  "filed_late",
]);

/**
 * The outcome of the notification event just inserted in this transaction.
 * Null when it reached no inbox item (nobody to notify, a member who doesn't
 * allow it, or an inbox write that failed).
 */
export async function readInboxNoticeOutcome(
  tx: Database,
  eventId: string,
): Promise<InboxNoticeOutcome | null> {
  const [row] = await rawRows<{ value: string | null }>(
    tx,
    sql`select current_setting('opengeni_inbox.notice_outcome', true) as value`,
  );
  const [postedId, outcome] = (row?.value ?? "").split(":");
  return postedId === eventId && outcome && INBOX_NOTICE_OUTCOMES.has(outcome)
    ? (outcome as InboxNoticeOutcome)
    : null;
}

export type InboxTidyPolicyValue = "own_sessions" | "any_agent" | "full_access";

export async function getInboxTidyPolicy(
  db: Database,
  input: { accountId: string; subjectId: string },
): Promise<InboxTidyPolicyValue> {
  const [row] = await rawRows<{ policy: InboxTidyPolicyValue }>(
    db,
    sql`select opengeni_private.inbox_settings_v1(
      ${input.accountId}::uuid, ${input.subjectId}::text
    ) as policy`,
  );
  return row?.policy ?? "own_sessions";
}

export type InboxSettingsValue = {
  tidyPolicy: InboxTidyPolicyValue;
  pausedGoals: boolean;
  replies: boolean;
  /** Question and approval alerts arrive time-sensitive (0718). */
  timeSensitiveNeedsYou: boolean;
};

type InboxSettingsRecord = {
  tidy_policy: InboxTidyPolicyValue;
  paused_goals: boolean;
  replies: boolean;
  time_sensitive_needs_you: boolean;
};

/** The person's inbox settings in one account (0663, 0665, 0718). */
export async function getInboxSettings(
  db: Database,
  input: { accountId: string; subjectId: string },
): Promise<InboxSettingsValue> {
  const [row] = await rawRows<InboxSettingsRecord>(
    db,
    sql`select * from opengeni_private.inbox_settings_v4(
      ${input.accountId}::uuid, ${input.subjectId}::text
    )`,
  );
  return {
    tidyPolicy: row?.tidy_policy ?? "own_sessions",
    pausedGoals: row?.paused_goals ?? false,
    replies: row?.replies ?? false,
    timeSensitiveNeedsYou: row?.time_sensitive_needs_you ?? false,
  };
}

/**
 * Change some of the person's inbox settings; omitted ones stay as they are.
 * Turning replies off takes the reply items out of the inbox.
 */
export async function setInboxSettings(
  db: Database,
  input: {
    accountId: string;
    subjectId: string;
    tidyPolicy?: InboxTidyPolicyValue | undefined;
    pausedGoals?: boolean | undefined;
    replies?: boolean | undefined;
    timeSensitiveNeedsYou?: boolean | undefined;
  },
): Promise<InboxSettingsValue> {
  const [row] = await rawRows<InboxSettingsRecord>(
    db,
    sql`select * from opengeni_private.set_inbox_settings_v4(
      ${input.accountId}::uuid, ${input.subjectId}::text,
      ${input.tidyPolicy ?? null}::text, ${input.pausedGoals ?? null}::boolean,
      ${input.replies ?? null}::boolean, ${input.timeSensitiveNeedsYou ?? null}::boolean
    )`,
  );
  return {
    tidyPolicy: row?.tidy_policy ?? input.tidyPolicy ?? "own_sessions",
    pausedGoals: row?.paused_goals ?? input.pausedGoals ?? false,
    replies: row?.replies ?? input.replies ?? false,
    timeSensitiveNeedsYou: row?.time_sensitive_needs_you ?? input.timeSensitiveNeedsYou ?? false,
  };
}

/**
 * A turn works for its initiating human, including an explicitly absent human.
 * Legacy non-turn inbox operations retain the session recipient convention.
 * A person is a `user:` subject or an external user (`external_user:`, a
 * product's own user acting through its organization key), as in the inbox
 * projection's person rule; the local install's `dev` only in that install.
 */
export async function getSessionInboxRecipient(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId?: string,
): Promise<{ subjectId: string; parentSessionId: string | null } | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb.execute(sql`
      WITH recipient AS (
        SELECT s.parent_session_id, s.account_id,
          CASE WHEN ${turnId ?? null}::uuid IS NOT NULL THEN ARRAY[t.initiating_human_subject_id]
          ELSE ARRAY[s.owner_subject_id, s.created_by_subject_id, (
            SELECT task.owner_subject_id FROM scheduled_task_runs run
            JOIN scheduled_tasks task ON task.id = run.task_id
            WHERE run.workspace_id = s.workspace_id AND run.session_id = s.id
            ORDER BY run.created_at DESC LIMIT 1
          )] END AS subjects
        FROM sessions s LEFT JOIN session_turns t
          ON t.workspace_id = s.workspace_id AND t.session_id = s.id
          AND t.id = ${turnId ?? null}::uuid
        WHERE s.workspace_id = ${workspaceId}::uuid AND s.id = ${sessionId}::uuid
      )
      SELECT coalesce(
        (SELECT subject FROM unnest(subjects) WITH ORDINALITY AS candidates(subject, position)
          WHERE starts_with(subject, 'user:') OR starts_with(subject, 'external_user:')
          ORDER BY position LIMIT 1),
        CASE WHEN 'dev' = ANY(subjects) AND EXISTS (
          SELECT 1 FROM managed_accounts a WHERE a.id = recipient.account_id
            AND a.external_source = 'opengeni:local' AND a.external_id = 'default'
        ) THEN 'dev' END
      ) AS subject_id, parent_session_id FROM recipient
    `);
    const row = rows[0] as
      | { subject_id: string | null; parent_session_id: string | null }
      | undefined;
    return row?.subject_id
      ? { subjectId: row.subject_id, parentSessionId: row.parent_session_id }
      : null;
  });
}

/**
 * Titles of sessions in one workspace, read under that workspace's context.
 * Pass the person the titles are shown to: sessions they cannot open (one its
 * owner has since made private, somebody else's private Slack chat) are then
 * absent from the result.
 */
export async function getSessionTitles(
  db: Database,
  workspaceId: string,
  sessionIds: readonly string[],
  viewerSubjectId?: string,
): Promise<Map<string, string | null>> {
  if (sessionIds.length === 0) return new Map();
  if (viewerSubjectId !== undefined) {
    return await withSessionRlsActorContext({ subjectId: viewerSubjectId }, () =>
      readSessionTitles(
        db,
        workspaceId,
        sessionIds,
        not(
          othersPrivateSlackChatSql(
            {
              workspaceId: sql`${schema.sessions.workspaceId}`,
              rootSessionId: sql`${schema.sessions.rootSessionId}`,
            },
            { subjectId: viewerSubjectId },
          ),
        ),
      ),
    );
  }
  return await readSessionTitles(db, workspaceId, sessionIds);
}

async function readSessionTitles(
  db: Database,
  workspaceId: string,
  sessionIds: readonly string[],
  visible?: SQL,
): Promise<Map<string, string | null>> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select({ id: schema.sessions.id, title: schema.sessions.title })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, workspaceId),
          anyOf(schema.sessions.id, [...sessionIds]),
          visible,
        ),
      );
    return new Map(rows.map((row) => [row.id, row.title]));
  });
}

/** The session's account, read under its workspace's context, or null if it isn't there. */
async function sessionAccount(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<string | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ accountId: schema.sessions.accountId })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    return row?.accountId ?? null;
  });
}

/**
 * Whether this person lets other members' agents notify them in this
 * workspace (0708). Off unless they turned it on.
 */
export async function getMemberNotificationsAllowed(
  db: Database,
  input: { workspaceId: string; subjectId: string },
): Promise<boolean> {
  const [row] = await rawRows<{ allowed: boolean }>(
    db,
    sql`select opengeni_private.member_notifications_allowed_v1(
      ${input.workspaceId}::uuid, ${input.subjectId}::text
    ) as allowed`,
  );
  return row?.allowed ?? false;
}

/** Turn other members' agent notifications on or off for this person in this workspace. */
export async function setMemberNotificationsAllowed(
  db: Database,
  input: { accountId: string; workspaceId: string; subjectId: string; allowed: boolean },
): Promise<boolean> {
  const [row] = await rawRows<{ allowed: boolean }>(
    db,
    sql`select opengeni_private.set_member_notifications_allowed_v1(
      ${input.accountId}::uuid, ${input.workspaceId}::uuid, ${input.subjectId}::text,
      ${input.allowed}::boolean
    ) as allowed`,
  );
  return row?.allowed ?? input.allowed;
}

/**
 * Whether this person muted the session's replies (0678), or null when the
 * session is not in the workspace.
 */
export async function getSessionRepliesMuted(
  db: Database,
  input: { workspaceId: string; sessionId: string; subjectId: string },
): Promise<boolean | null> {
  if (!(await sessionAccount(db, input.workspaceId, input.sessionId))) return null;
  // In the workspace's scope: a mute can cover the schedule that started the
  // session (0915), which is found through workspace-scoped rows.
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const [row] = await rawRows<{ muted: boolean }>(
      scopedDb,
      sql`select opengeni_private.session_replies_muted_for_v1(
        ${input.sessionId}::uuid, ${input.subjectId}::text
      ) as muted`,
    );
    return row?.muted ?? false;
  });
}

/**
 * Mute or unmute the session's replies for this person (0678). Muting takes
 * its current reply out of their inbox. Null when the session is not in the
 * workspace.
 */
export async function setSessionRepliesMuted(
  db: Database,
  input: { workspaceId: string; sessionId: string; subjectId: string; muted: boolean },
): Promise<boolean | null> {
  const accountId = await sessionAccount(db, input.workspaceId, input.sessionId);
  if (!accountId) return null;
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const [row] = await rawRows<{ muted: boolean }>(
      scopedDb,
      sql`select opengeni_private.set_session_replies_muted_v1(
        ${accountId}::uuid, ${input.workspaceId}::uuid, ${input.sessionId}::uuid,
        ${input.subjectId}::text, ${input.muted}::boolean
      ) as muted`,
    );
    return row?.muted ?? input.muted;
  });
}

/**
 * What a mute on this session covers (0915): "schedule" when a schedule that
 * starts a new session per run started it, so muting covers all its runs;
 * otherwise "session".
 */
export async function getSessionReplyMuteScope(
  db: Database,
  input: { workspaceId: string; sessionId: string },
): Promise<"session" | "schedule"> {
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ taskId: schema.scheduledTaskRuns.taskId })
      .from(schema.scheduledTaskRuns)
      .innerJoin(
        schema.scheduledTasks,
        eq(schema.scheduledTasks.id, schema.scheduledTaskRuns.taskId),
      )
      .where(
        and(
          eq(schema.scheduledTaskRuns.workspaceId, input.workspaceId),
          eq(schema.scheduledTaskRuns.sessionId, input.sessionId),
          eq(schema.scheduledTasks.runMode, "new_session_per_run"),
        ),
      )
      .limit(1);
    return row ? "schedule" : "session";
  });
}
