import type {
  OrgAgentSessionEntry,
  OrgAgentSessionOverrides,
  OrgAgentUsageResponse,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import {
  CONSOLE_MAX_WORKSPACE_READS,
  CONSOLE_REVIEWABLE_SESSION_SQL,
  consoleSessionSpendSql,
  decodeConsoleSessionCursor,
  encodeConsoleCursor,
  readConsoleEndUsers,
} from "../console";
import { type Database, rawRows, withAccountRls, withoutSessionRlsActor } from "../database";
import { setWorkspaceRlsContext } from "../database/rls-context";
import { isoFromColumn, finiteNumberOrZero } from "../column-values";

// ---------------------------------------------------------------------------
// Chats of an agent (Console reads)

/** Runs `fn` as the system sees the organization (no session actor), bounded. */
async function sessionReadScope<T>(
  db: Database,
  accountId: string,
  fn: (tx: Database) => Promise<T>,
): Promise<T> {
  return await withoutSessionRlsActor(() =>
    withAccountRls(db, accountId, async (tx) => {
      await tx.execute(sql`select set_config('statement_timeout', '20s', true)`);
      return await fn(tx);
    }),
  );
}

/** Root chats running another version that a publish with `moveRunningChats` would move. */
export async function countOrgAgentMovableChats(
  db: Database,
  input: { accountId: string; agentId: string; toVersion: number; workspaceIds: readonly string[] },
): Promise<number> {
  let count = 0;
  await sessionReadScope(db, input.accountId, async (tx) => {
    for (const workspaceId of input.workspaceIds.slice(0, CONSOLE_MAX_WORKSPACE_READS)) {
      await setWorkspaceRlsContext(tx, workspaceId);
      const [row] = await rawRows<{ count: string }>(
        tx,
        sql`select count(*)::text as count from sessions s
          where s.account_id = ${input.accountId}::uuid and s.workspace_id = ${workspaceId}::uuid
            and s.agent_id = ${input.agentId}::uuid and s.agent_version is not null
            and s.agent_version <> ${input.toVersion}
            and s.parent_session_id is null and s.archived_at is null
            and s.content_archive_state is null
            and s.status not in ('failed', 'cancelled')`,
      );
      count += finiteNumberOrZero(row?.count);
    }
  });
  return count;
}

/** The organization's workspaces an agent's chats can be in: managed ones and its access list. */
export async function listOrgAgentChatWorkspaces(
  db: Database,
  input: { accountId: string; agentId: string },
): Promise<{ managed: string[]; access: string[] }> {
  return await withAccountRls(db, input.accountId, async (tx) => {
    const managed = await rawRows<{ workspace_id: string }>(
      tx,
      // Not the Console test workspace: test chats are the tester's own and
      // stay out of the agent's chats, usage and cost.
      sql`select workspace_id::text as workspace_id from organization_managed_workspaces
        where account_id = ${input.accountId}::uuid and source <> 'console_test'
        order by workspace_id`,
    );
    const access = await rawRows<{ workspace_id: string }>(
      tx,
      sql`select workspace_id::text as workspace_id from agent_workspace_access
        where account_id = ${input.accountId}::uuid and agent_id = ${input.agentId}::uuid
        order by workspace_id`,
    );
    return {
      managed: managed.map((row) => row.workspace_id),
      access: access.map((row) => row.workspace_id),
    };
  });
}

/** Overrides as Console may show them: never a login, no values at the `metadata` level. */
function presentableOverrides(
  value: unknown,
  includeContent: boolean,
): OrgAgentSessionOverrides | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const result: OrgAgentSessionOverrides = {};
  for (const [setting, change] of Object.entries(value as Record<string, unknown>)) {
    if (!change || typeof change !== "object") continue;
    const { agent, chat } = change as { agent?: unknown; chat?: unknown };
    result[setting] = includeContent
      ? { agent: withoutHeaders(agent), chat: withoutHeaders(chat) }
      : { agent: null, chat: null };
  }
  return Object.keys(result).length > 0 ? result : null;
}

function withoutHeaders(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutHeaders);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key !== "headers")
      .map(([key, entry]) => [key, withoutHeaders(entry)]),
  );
}

type AgentSessionRow = {
  id: string;
  workspace_id: string;
  title: string | null;
  status: string;
  agent_version: number;
  agent_overrides: unknown;
  owner_subject_id: string | null;
  created_by_subject_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  updated_us: string;
};

/** The end user a chat belongs to, by the same rule as Console's session list. */
function agentSessionEndUserSubject(row: AgentSessionRow): string | null {
  if (row.owner_subject_id?.startsWith("external_user:")) return row.owner_subject_id;
  if (row.created_by_subject_id?.startsWith("external_user:")) return row.created_by_subject_id;
  return null;
}

/**
 * Newest-first reviewable root chats of one agent across the given (managed)
 * workspaces, with what each chat changed. `includeContent` is false at the
 * `metadata` review level: no title and no override values.
 */
export async function listOrgAgentSessions(
  db: Database,
  input: {
    accountId: string;
    agentId: string;
    workspaceIds: readonly string[];
    limit: number;
    cursor: string | null;
    version?: number | undefined;
    includeContent: boolean;
  },
): Promise<{ sessions: OrgAgentSessionEntry[]; nextCursor: string | null }> {
  const cursor = input.cursor ? decodeConsoleSessionCursor(input.cursor) : null;
  return await sessionReadScope(db, input.accountId, async (tx) => {
    const candidates: AgentSessionRow[] = [];
    for (const workspaceId of input.workspaceIds.slice(0, CONSOLE_MAX_WORKSPACE_READS)) {
      await setWorkspaceRlsContext(tx, workspaceId);
      candidates.push(
        ...(await rawRows<AgentSessionRow>(
          tx,
          sql`select s.id::text as id, s.workspace_id::text as workspace_id, s.title, s.status,
              s.agent_version, s.agent_overrides, s.owner_subject_id, s.created_by_subject_id,
              s.created_at, c.activity_at as updated_at,
              (extract(epoch from c.activity_at) * 1000000)::bigint::text as updated_us
            from sessions s
            -- The session's activity lives on its event cursor row (1878).
            join session_event_cursors c on c.workspace_id = s.workspace_id and c.session_id = s.id
            where s.account_id = ${input.accountId}::uuid and s.workspace_id = ${workspaceId}::uuid
              and s.agent_id = ${input.agentId}::uuid and s.agent_version is not null
              and s.parent_session_id is null
              and ${CONSOLE_REVIEWABLE_SESSION_SQL("s")}
              ${input.version !== undefined ? sql`and s.agent_version = ${input.version}` : sql``}
              ${
                cursor
                  ? sql`and (c.activity_at, c.session_id) < (timestamptz 'epoch' + (${cursor.updatedUs} || ' microseconds')::interval, ${cursor.id}::uuid)`
                  : sql``
              }
            order by c.activity_at desc, c.session_id desc
            limit ${input.limit + 1}`,
        )),
      );
    }
    candidates.sort((left, right) => {
      const byTime = BigInt(right.updated_us) - BigInt(left.updated_us);
      if (byTime !== 0n) return byTime > 0n ? 1 : -1;
      return left.id < right.id ? 1 : left.id > right.id ? -1 : 0;
    });
    const page = candidates.slice(0, input.limit);
    const last = page.at(-1);
    // What each chat cost (the same debits Console's session list shows).
    const spend = new Map<string, number>();
    const byWorkspace = new Map<string, string[]>();
    for (const row of page) {
      const group = byWorkspace.get(row.workspace_id);
      if (group) group.push(row.id);
      else byWorkspace.set(row.workspace_id, [row.id]);
    }
    for (const [workspaceId, ids] of byWorkspace) {
      await setWorkspaceRlsContext(tx, workspaceId);
      for (const row of await rawRows<{ id: string; spend: string }>(
        tx,
        consoleSessionSpendSql(input.accountId, workspaceId, ids),
      )) {
        spend.set(row.id, Math.max(0, finiteNumberOrZero(row.spend)));
      }
    }
    await setWorkspaceRlsContext(tx, null);
    const endUsers = await readConsoleEndUsers(
      tx,
      input.accountId,
      page.map(agentSessionEndUserSubject).filter((value) => value !== null),
    );
    return {
      sessions: page.map((row) => {
        const subject = agentSessionEndUserSubject(row);
        const label = subject ? endUsers.get(subject) : undefined;
        return {
          id: row.id,
          workspaceId: row.workspace_id,
          title: input.includeContent ? row.title : null,
          status: row.status,
          agentVersion: row.agent_version,
          overrides: presentableOverrides(row.agent_overrides, input.includeContent),
          endUser: subject
            ? {
                subjectId: subject,
                externalId: label?.externalId ?? null,
                source: label?.source ?? null,
                displayName: label?.displayName ?? null,
                email: label?.email ?? null,
              }
            : null,
          costMicros: spend.get(row.id) ?? 0,
          createdAt: isoFromColumn(row.created_at),
          updatedAt: isoFromColumn(row.updated_at),
        };
      }),
      nextCursor:
        candidates.length > input.limit && last
          ? encodeConsoleCursor({ u: last.updated_us, i: last.id })
          : null,
    };
  });
}

/** Per-agent usage: root chats started in the window and their trees' metered cost, by version. */
export async function orgAgentUsage(
  db: Database,
  input: {
    accountId: string;
    agentId: string;
    workspaceIds: readonly string[];
    from: string;
    to: string;
  },
): Promise<OrgAgentUsageResponse> {
  const byVersion = new Map<number, { sessions: number; costMicros: number }>();
  await sessionReadScope(db, input.accountId, async (tx) => {
    for (const workspaceId of input.workspaceIds.slice(0, CONSOLE_MAX_WORKSPACE_READS)) {
      await setWorkspaceRlsContext(tx, workspaceId);
      const rows = await rawRows<{ id: string; agent_version: number }>(
        tx,
        sql`select s.id::text as id, s.agent_version from sessions s
          where s.account_id = ${input.accountId}::uuid and s.workspace_id = ${workspaceId}::uuid
            and s.agent_id = ${input.agentId}::uuid and s.agent_version is not null
            and s.parent_session_id is null
            and s.created_at >= ${input.from}::timestamptz and s.created_at < ${input.to}::timestamptz
          limit 10000`,
      );
      if (rows.length === 0) continue;
      const spend = new Map(
        (
          await rawRows<{ id: string; spend: string }>(
            tx,
            consoleSessionSpendSql(
              input.accountId,
              workspaceId,
              rows.map((row) => row.id),
            ),
          )
        ).map((row) => [row.id, finiteNumberOrZero(row.spend)]),
      );
      for (const row of rows) {
        const entry = byVersion.get(row.agent_version) ?? { sessions: 0, costMicros: 0 };
        entry.sessions += 1;
        entry.costMicros += Math.max(0, spend.get(row.id) ?? 0);
        byVersion.set(row.agent_version, entry);
      }
    }
  });
  const versions = [...byVersion.entries()]
    .sort(([left], [right]) => right - left)
    .map(([version, entry]) => ({ version, ...entry }));
  return {
    from: input.from,
    to: input.to,
    sessions: versions.reduce((total, entry) => total + entry.sessions, 0),
    costMicros: versions.reduce((total, entry) => total + entry.costMicros, 0),
    byVersion: versions,
  };
}
