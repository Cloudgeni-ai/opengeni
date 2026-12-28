import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  createDb,
  createSession,
  ensureManagedAccessForUser,
  forkSessionContent,
  type DbClient,
} from "../src/index";
import { rawRows } from "../src/database";

// A fork writes its history in one transaction, so the planner's statistics
// never know those rows. No step after the copy may depend on them: a plan that
// expects one new row can read the whole source again for each of them, while
// the fork holds the workspace lock.
const HISTORY_ITEMS = 3_000;
let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("session-fork-long-history");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2, searchPath: shared.schema });
  // Statistics change only where a test says so.
  await shared.admin`alter table session_history_items set (autovacuum_enabled = false)`;
}, 900_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

async function longChat() {
  const userId = `fork-long-${crypto.randomUUID()}`;
  const owner = `user:${userId}`;
  const email = `${userId}@example.test`;
  await shared.admin`insert into auth_users(id, name, email) values (${userId}, 'Alex', ${email})`;
  const access = await ensureManagedAccessForUser(client.db, { userId, email, name: "Alex" });
  const { accountId, workspaceId } = access.workspaceGrants.find(
    (grant) => grant.workspaceId === access.defaultWorkspaceId,
  )!;
  await shared.admin`insert into session_tenancy_activations(account_id, activation_version, inventory_digest, parity_digest, activated_by)
    values (${accountId}, 1, ${"7".repeat(64)}, ${"8".repeat(64)}, 'fork-long-history-test')`;
  const source = await createSession(client.db, {
    accountId,
    workspaceId,
    visibility: "workspace_shared",
    initialMessage: "",
    resources: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: owner },
    subjectId: owner,
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const turnId = crypto.randomUUID();
  const eventId = crypto.randomUUID();
  await shared.admin.begin(async (tx) => {
    // Direct fixture writes speak the current runtime protocol.
    await tx`select set_config('opengeni.session_variable_set_attachments_v1', '1', true),
      set_config('opengeni.account_id', ${accountId}, true),
      set_config('opengeni.workspace_id', ${workspaceId}, true)`;
    await tx`insert into session_turns (
      id, account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
      status, position, prompt, model, reasoning_effort, sandbox_backend
    ) values (${turnId}, ${accountId}, ${workspaceId}, ${source.id}, ${eventId},
      'fork-long-history-test', 'completed', 1, 'Last', 'scripted-model', 'medium', 'none')`;
    await tx`insert into session_events (
      id, account_id, workspace_id, session_id, turn_id, sequence, type, payload
    ) select ${eventId}, ${accountId}, ${workspaceId}, ${source.id}, ${turnId},
      last_sequence + 1, 'user.message', '{"text":"Last"}'
      from session_event_cursors where session_id = ${source.id}`;
    // A few pictures are sent as notes; the last row is the message to fork at.
    await tx`insert into session_history_items
      (account_id, workspace_id, session_id, turn_id, position, item_ordered, image_note)
      select ${accountId}, ${workspaceId}, ${source.id},
        case when n = ${HISTORY_ITEMS} then ${turnId}::uuid end, n,
        jsonb_build_object('type', 'message', 'role', case when n = ${HISTORY_ITEMS} then 'user'
          else 'assistant' end, 'content', 'Item ' || n),
        case when n % 500 = 0 then 'older' when n % 700 = 0 then 'too_large' end
      from generate_series(1, ${HISTORY_ITEMS}) n`;
  });
  return { accountId, workspaceId, owner, sourceId: source.id, eventId };
}

type Chat = Awaited<ReturnType<typeof longChat>>;

/** Forks the chat and counts the history rows the whole fork read. */
async function forkCountingReads(chat: Chat, planCacheMode: string, sourceEventId?: string) {
  // Every connection the client opens plans this way.
  const planned = createDb(shared.appUrl, { max: 1, searchPath: shared.schema });
  try {
    await planned.db.execute(sql.raw(`set plan_cache_mode = ${planCacheMode}`));
    let rowsRead = Number.NaN;
    const fork = await forkSessionContent(planned.db, {
      sourceWorkspaceId: chat.workspaceId,
      sourceSessionId: chat.sourceId,
      actorSubjectId: chat.owner,
      destinationWorkspaceId: chat.workspaceId,
      destinationVisibility: "workspace_shared",
      workspaceSharedAcknowledged: false,
      operationKey: `fork-${crypto.randomUUID()}`,
      ...(sourceEventId ? { sourceEventId } : {}),
      beforeCommit: async (tx) => {
        const [setting] = await rawRows<{ mode: string }>(
          tx,
          sql`select current_setting('plan_cache_mode') as mode`,
        );
        expect(setting!.mode).toBe(planCacheMode);
        const [read] = await rawRows<{ rows: number }>(
          tx,
          sql`select (seq_tup_read + idx_tup_fetch)::float8 as rows
            from pg_stat_xact_user_tables where relname = 'session_history_items'`,
        );
        rowsRead = read!.rows;
      },
    });
    return { fork, rowsRead };
  } finally {
    await planned.close();
  }
}

const history = async (sessionId: string) => [
  ...(await shared.admin`
    select position::int, item_ordered::text as item, active, image_note
    from session_history_items where session_id = ${sessionId} order by position`),
];

for (const planCacheMode of ["force_custom_plan", "force_generic_plan"]) {
  for (const statistics of ["never collected", "from before the chat", "current"] as const) {
    test(`forking a long chat reads its history a fixed number of times (${planCacheMode}, statistics ${statistics})`, async () => {
      await shared.admin`delete from session_history_items`;
      await shared.admin`delete from pg_statistic where starelid = 'session_history_items'::regclass`;
      if (statistics === "from before the chat") {
        await longChat();
        await shared.admin`analyze session_history_items`;
      }
      const chat = await longChat();
      if (statistics === "current") await shared.admin`analyze session_history_items`;

      const source = await history(chat.sourceId);
      expect(source).toHaveLength(HISTORY_ITEMS);
      expect(source.filter((row) => row.image_note !== null)).toHaveLength(10);
      for (const sourceEventId of [undefined, chat.eventId]) {
        const { fork, rowsRead } = await forkCountingReads(chat, planCacheMode, sourceEventId);
        expect(fork.copiedHistoryItemCount).toBe(HISTORY_ITEMS);
        expect(await history(fork.sessionId)).toEqual(source);
        // Reading the source once per copied row would be 9,000,000.
        expect(rowsRead).toBeGreaterThanOrEqual(HISTORY_ITEMS);
        expect(rowsRead).toBeLessThan(HISTORY_ITEMS * 40);
      }
    }, 300_000);
  }
}
