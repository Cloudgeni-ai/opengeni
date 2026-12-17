import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { resolve } from "node:path";
import postgres from "postgres";
import { sql } from "drizzle-orm";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  type DbClient,
} from "../src";
import {
  LEGACY_WRITER_APPLICATION_NAME,
  WRITER_RECEIPT_SUFFIX,
  databaseServiceName,
  plainApplicationName,
  writerApplicationName,
} from "../src/application-name";
import { rawRows, sessionListChangesFor } from "../src/database";

// Connections are named after their service, and the writer receipt the
// database checks moved from the whole name to its suffix (migration 2028).
// The database must keep its old answers for every name earlier releases or
// other clients use, and give the current writer's answers to the new names.

const MIGRATION = "2028_service_application_names.sql";
const RECEIPT_CHECK = `OR pg_catalog.current_setting('application_name', true) LIKE '% [opengeni-writer-v2]'`;
const ROUTINES = [
  "opengeni_private.fence_legacy_lossless_content_update()",
  "opengeni_private.session_variable_set_attachments_protocol_v1_active()",
  "public.stamp_credit_spend_source()",
] as const;

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("service-application-name");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 2, serviceName: "worker-turn" });
}, 300_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 120_000);

describe("connection names", () => {
  test("PGAPPNAME wins, then the service, then the entry script, then opengeni", () => {
    const entry = ["bun", "/app/scripts/backfill-things.ts"];
    expect(databaseServiceName("api", { PGAPPNAME: "blue-api" }, entry)).toBe("blue-api");
    expect(databaseServiceName("api", { PGAPPNAME: "  " }, entry)).toBe("api");
    expect(databaseServiceName(undefined, {}, entry)).toBe("backfill-things");
    expect(databaseServiceName(undefined, {}, ["bun", "/app/apps/api/src/index.ts"])).toBe(
      "opengeni",
    );
    expect(databaseServiceName(undefined, {}, ["bun"])).toBe("opengeni");
  });

  test("the receipt survives any service name, within PostgreSQL's 63 bytes", () => {
    expect(writerApplicationName("api")).toBe("api [opengeni-writer-v2]");
    expect(writerApplicationName("api", "session-list")).toBe(
      "api:session-list [opengeni-writer-v2]",
    );
    expect(plainApplicationName("worker-turn", "orchestrator-listen")).toBe(
      "worker-turn:orchestrator-listen",
    );
    const long = writerApplicationName(`${"service-".repeat(12)}name`, "session-list");
    expect(long.length).toBe(63);
    expect(long.endsWith(`:session-list${WRITER_RECEIPT_SUFFIX}`)).toBe(true);
    expect(writerApplicationName("tjeneste-å")).toBe("tjeneste-? [opengeni-writer-v2]");
    expect(writerApplicationName("   ")).toBe("opengeni [opengeni-writer-v2]");
  });
});

type Grant = { accountId: string; workspaceId: string; subjectId: string };

async function webTurn(): Promise<Grant & { sessionId: string; turnId: string }> {
  const suffix = crypto.randomUUID();
  const subjectId = `user:application-name-${suffix}`;
  const access = await bootstrapWorkspace(client!.db, {
    accountExternalSource: "test",
    accountExternalId: `application-name-account-${suffix}`,
    accountName: "Application name account",
    workspaceExternalSource: "test",
    workspaceExternalId: `application-name-workspace-${suffix}`,
    workspaceName: "Application name workspace",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client!.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "Run",
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
    parentSessionId: null,
    createdBy: { kind: "subject", subjectId },
  });
  const start = await initializeSessionStartAtomically(client!.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: { source: "application-name-test" },
    surface: "web",
    billingOrigin: null,
  });
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId,
    sessionId: session.id,
    turnId: start.turn!.id,
  };
}

class Rollback extends Error {}

async function rolledBack<T>(body: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  let result: T | undefined;
  await shared!.admin
    .begin(async (tx) => {
      result = await body(tx);
      throw new Rollback();
    })
    .catch((error) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return result as T;
}

type Answers = {
  /** The sessions protocol policy's check admits the runtime role. */
  sessionsProtocol: boolean;
  /** The legacy content fence keeps the codec version of new content. */
  contentFence: boolean;
  /** Credit spend stamping reads the debit's turn instead of falling back. */
  spendFromTurn: boolean;
};

/** What each receipt check answers to a connection with no transaction-local receipt. */
async function answersFor(name: string, fixture: Grant & { sessionId: string; turnId: string }) {
  const sessionsProtocol = await rolledBack(async (tx) => {
    await tx`select set_config('application_name', ${name}, true)`;
    await tx`set local role opengeni_app`;
    try {
      await tx`savepoint probe`;
      await tx`select opengeni_private.session_variable_set_attachments_protocol_v1_active()`;
      return true;
    } catch (error) {
      expect((error as { code?: string }).code).toBe("55000");
      await tx`rollback to savepoint probe`;
      return false;
    }
  });
  const contentFence = await rolledBack(async (tx) => {
    await tx`select set_config('application_name', ${name}, true)`;
    const [row] = await tx<{ version: number | null }[]>`
      update sessions set initial_message = initial_message || ' again'
      where id = ${fixture.sessionId}::uuid
      returning initial_message_codec_version as version`;
    return row!.version === 1;
  });
  const spendFromTurn = await rolledBack(async (tx) => {
    const sourceId = crypto.randomUUID();
    await tx`select set_config('application_name', ${name}, true)`;
    await tx`set local role opengeni_app`;
    await tx`select set_config('opengeni.account_id', ${fixture.accountId}, true),
      set_config('opengeni.workspace_id', ${fixture.workspaceId}, true)`;
    // No initiating person in the metadata: only the turn makes it interactive.
    await tx`insert into credit_ledger_entries(account_id, workspace_id, type, amount_micros,
        source_type, source_id, idempotency_key, metadata)
      values (${fixture.accountId}::uuid, ${fixture.workspaceId}::uuid, 'web_search_debit',
        -1000000, 'web_search', ${sourceId}, ${`application-name:${sourceId}`},
        ${tx.json({ turnId: fixture.turnId })})`;
    await tx`reset role`;
    const [row] = await tx<{ source: string }[]>`
      select spend_source as source from credit_ledger_entries where source_id = ${sourceId}`;
    return row!.source === "interactive";
  });
  return { sessionsProtocol, contentFence, spendFromTurn } satisfies Answers;
}

async function definitions(): Promise<string[]> {
  const rows = await shared!.admin<{ definition: string }[]>`
    select pg_get_functiondef(signature::regprocedure) as definition
    from unnest(${ROUTINES as unknown as string[]}::text[]) with ordinality as routine(signature, n)
    order by n`;
  return rows.map((row) => row.definition);
}

async function applyMigration() {
  const text = await Bun.file(resolve(import.meta.dir, "../drizzle", MIGRATION)).text();
  await shared!.admin.begin((tx) => tx.unsafe(text));
}

const NAMES = {
  current: writerApplicationName("worker-turn"),
  currentListener: writerApplicationName("api", "session-list"),
  currentFromPgappname: writerApplicationName("blue-api"),
  previousRelease: LEGACY_WRITER_APPLICATION_NAME,
  olderRelease: "opengeni-lossless-v1",
  client: "psql",
  driverDefault: "postgres.js",
  bareSuffixWithoutSpace: "[opengeni-writer-v2]",
  suffixNotAtEnd: "api [opengeni-writer-v2] tail",
  otherReceiptVersion: "api [opengeni-writer-v1]",
  previousReleaseWithTail: `${LEGACY_WRITER_APPLICATION_NAME} api`,
  plainListener: plainApplicationName("worker-turn", "orchestrator-listen"),
} as const;

const PREVIOUS_ANSWERS: Record<keyof typeof NAMES, Answers> = {
  current: { sessionsProtocol: false, contentFence: false, spendFromTurn: false },
  currentListener: { sessionsProtocol: false, contentFence: false, spendFromTurn: false },
  currentFromPgappname: { sessionsProtocol: false, contentFence: false, spendFromTurn: false },
  previousRelease: { sessionsProtocol: true, contentFence: true, spendFromTurn: true },
  olderRelease: { sessionsProtocol: false, contentFence: true, spendFromTurn: false },
  client: { sessionsProtocol: false, contentFence: false, spendFromTurn: false },
  driverDefault: { sessionsProtocol: false, contentFence: false, spendFromTurn: false },
  bareSuffixWithoutSpace: { sessionsProtocol: false, contentFence: false, spendFromTurn: false },
  suffixNotAtEnd: { sessionsProtocol: false, contentFence: false, spendFromTurn: false },
  otherReceiptVersion: { sessionsProtocol: false, contentFence: false, spendFromTurn: false },
  previousReleaseWithTail: { sessionsProtocol: false, contentFence: false, spendFromTurn: false },
  plainListener: { sessionsProtocol: false, contentFence: false, spendFromTurn: false },
};

const ACCEPTED: Answers = { sessionsProtocol: true, contentFence: true, spendFromTurn: true };

test("migration 2028 accepts the new receipt and keeps every other answer", async () => {
  if (!shared || !client) return;
  const fixture = await webTurn();
  const migrated = await definitions();
  // Undo exactly the inserted check: the routines as the previous release ran them.
  for (const definition of migrated) {
    const previous = definition.replace(`\n      ${RECEIPT_CHECK}`, "");
    expect(previous).not.toBe(definition);
    expect(previous).not.toContain("opengeni-writer-v2");
    await shared.admin.unsafe(previous);
  }
  const previous = await definitions();

  const before: Record<string, Answers> = {};
  for (const [key, name] of Object.entries(NAMES)) before[key] = await answersFor(name, fixture);
  expect(before).toEqual(PREVIOUS_ANSWERS);

  await applyMigration();
  // Each routine gained exactly the one check, and nothing else changed.
  const after = await definitions();
  expect(after).toEqual(migrated);
  for (const [index, definition] of after.entries()) {
    expect(definition.replace(`\n      ${RECEIPT_CHECK}`, "")).toBe(previous[index]!);
  }

  for (const [key, name] of Object.entries(NAMES)) {
    const expected = name.endsWith(WRITER_RECEIPT_SUFFIX)
      ? ACCEPTED
      : PREVIOUS_ANSWERS[key as keyof typeof NAMES];
    expect({ name, answers: await answersFor(name, fixture) }).toEqual({
      name,
      answers: expected,
    });
  }

  // Rerunning (a second data schema sharing opengeni_private) changes nothing.
  await applyMigration();
  expect(await definitions()).toEqual(migrated);
}, 120_000);

test("a pool connection is named after its service and passes the receipt check", async () => {
  if (!shared || !client) return;
  const [row] = await rawRows<{ name: string; shown: string; protocol: boolean }>(
    client.db,
    sql`select current_setting('application_name') as name,
      (select application_name from pg_stat_activity where pid = pg_backend_pid()) as shown,
      opengeni_private.session_variable_set_attachments_protocol_v1_active() as protocol`,
  );
  expect(row).toEqual({
    name: "worker-turn [opengeni-writer-v2]",
    shown: "worker-turn [opengeni-writer-v2]",
    protocol: true,
  });
});

test("PGAPPNAME names every connection of the process", async () => {
  if (!shared) return;
  const saved = process.env.PGAPPNAME;
  process.env.PGAPPNAME = "blue-api";
  let named: DbClient | undefined;
  try {
    named = createDb(shared.appUrl, {
      max: 1,
      serviceName: "api",
      notificationDatabaseUrl: shared.appUrl,
    });
    const [row] = await rawRows<{ name: string }>(
      named.db,
      sql`select application_name as name from pg_stat_activity where pid = pg_backend_pid()`,
    );
    expect(row!.name).toBe("blue-api [opengeni-writer-v2]");
    // The session-list LISTEN connection (it drains hints, so it writes).
    const unsubscribe = sessionListChangesFor(named.db)!.subscribe(() => {});
    try {
      const deadline = Date.now() + 15_000;
      let listening: string[] = [];
      while (Date.now() < deadline) {
        listening = (
          await shared.admin<{ name: string }[]>`
            select application_name as name from pg_stat_activity
            where datname = current_database() and application_name like 'blue-api:%'`
        ).map((listener) => listener.name);
        if (listening.length) break;
        await Bun.sleep(50);
      }
      expect(listening).toEqual(["blue-api:session-list [opengeni-writer-v2]"]);
    } finally {
      unsubscribe();
    }
  } finally {
    if (saved === undefined) delete process.env.PGAPPNAME;
    else process.env.PGAPPNAME = saved;
    await named?.close();
  }
});

test("a previous-release connection (exact legacy name) keeps working during the rollout", async () => {
  if (!shared) return;
  const previous = postgres(shared.appUrl, {
    max: 1,
    connection: { application_name: LEGACY_WRITER_APPLICATION_NAME },
  });
  try {
    const [row] = await previous<{ shown: string; protocol: boolean }[]>`
      select (select application_name from pg_stat_activity where pid = pg_backend_pid()) as shown,
        opengeni_private.session_variable_set_attachments_protocol_v1_active() as protocol`;
    expect(row).toEqual({ shown: LEGACY_WRITER_APPLICATION_NAME, protocol: true });
  } finally {
    await previous.end();
  }
});
