import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  acquireLease,
  bootstrapWorkspace,
  createDb,
  createSession,
  type Database,
  type DbClient,
} from "@opengeni/db";
import {
  acquireSharedTestDatabase,
  grantDeferredRuntimeAccess,
  type SharedTestDatabase,
} from "@opengeni/testing/shared-pg";
import type postgres from "postgres";
import { forgetColdSandboxesOfArchivedChats } from "../src/activities/sandbox-lease/archived-chats";

// The sweep deletes stopped sandboxes for good. The rule for one sandbox is
// covered in packages/db/test/compute-lease-lifecycle.test.ts; this covers the
// walk over many: paging, one failure, the time budget and what chats are told.

let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("archived-chats-sandbox-sweep");
  if (!shared) return;
  admin = shared.admin;
  await grantDeferredRuntimeAccess(admin);
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

type Chat = { workspaceId: string; sandboxGroupId: string; sessionId: string };

/** A chat with a stopped Modal sandbox, archived over a day ago unless `live`. */
async function chat(options: { live?: boolean } = {}): Promise<Chat> {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(db, {
    accountExternalSource: "archived-sweep-test",
    accountExternalId: id,
    accountName: "Archived sweep test",
    workspaceExternalSource: "archived-sweep-test",
    workspaceExternalId: id,
    workspaceName: "Archived sweep test",
    subjectId: `subject-${id}`,
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(db, {
    accountId: grant.accountId,
    workspaceId,
    initialMessage: "",
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "modal",
  });
  await acquireLease(db, {
    computePolicy: "unbounded_test_fixture",
    accountId: grant.accountId,
    workspaceId,
    sandboxGroupId: session.sandboxGroupId,
    kind: "turn",
    holderId: "turn-1",
    backend: "modal",
    leaseTtlMs: 45_000,
  });
  await admin`delete from sandbox_lease_holders where workspace_id = ${workspaceId}`;
  await admin`update sandbox_leases
    set liveness = 'cold', instance_id = null, refcount = 0, turn_holders = 0
    where workspace_id = ${workspaceId}`;
  if (!options.live)
    await admin`update sessions set archived_at = now() - interval '25 hours'
      where workspace_id = ${workspaceId}`;
  return { workspaceId, sandboxGroupId: session.sandboxGroupId, sessionId: session.id };
}

/** In the order the sweep walks them. */
async function archivedChats(count: number): Promise<Chat[]> {
  const chats: Chat[] = [];
  for (let index = 0; index < count; index += 1) chats.push(await chat());
  return chats.sort((a, b) => (a.workspaceId < b.workspaceId ? -1 : 1));
}

async function kept(chats: Chat[]): Promise<boolean[]> {
  const rows = await admin<{ sandbox_group_id: string }[]>`
    select sandbox_group_id from sandbox_leases
    where sandbox_group_id in ${admin(chats.map((entry) => entry.sandboxGroupId))}`;
  const groups = new Set(rows.map((row) => row.sandbox_group_id));
  return chats.map((entry) => groups.has(entry.sandboxGroupId));
}

function recorder() {
  const warnings: { message: string; attributes: Record<string, unknown> }[] = [];
  const observability = {
    info: () => undefined,
    warn: (message: string, attributes: Record<string, unknown> = {}) =>
      void warnings.push({ message, attributes }),
  } as unknown as Parameters<typeof forgetColdSandboxesOfArchivedChats>[1];
  return { observability, warnings };
}

test("walks every page, keeps a live chat's sandbox, and tells each chat", async () => {
  if (!shared) return;
  const archived = await archivedChats(5);
  const live = await chat({ live: true });
  const { observability, warnings } = recorder();

  expect(await forgetColdSandboxesOfArchivedChats(db, observability, { pageSize: 2 })).toEqual({
    examined: 5,
    forgotten: 5,
    failed: 0,
  });
  expect(await kept([...archived, live])).toEqual([false, false, false, false, false, true]);
  expect(warnings).toEqual([]);

  const events = await admin<{ session_id: string; payload: Record<string, unknown> }[]>`
    select session_id, payload from session_events
    where type = 'sandbox.box.terminated'
      and session_id in ${admin([...archived, live].map((entry) => entry.sessionId))}`;
  expect(events.map((event) => event.session_id).sort()).toEqual(
    archived.map((entry) => entry.sessionId).sort(),
  );
  for (const event of events)
    expect(event.payload).toMatchObject({ drainReason: "group_end", persisted: false });
}, 60_000);

// In one page a failure must not skip the rows after it; in pages of one it
// must also move the cursor on.
test.each([
  ["in the same page", {}],
  ["in later pages", { pageSize: 1 }],
])(
  "one sandbox that cannot be forgotten does not stop the rest %s",
  async (_name, options) => {
    if (!shared) return;
    const chats = await archivedChats(4);
    const stuck = chats[1]!;
    await admin.unsafe(`create function test_refuse_lease_delete() returns trigger language plpgsql
    as $$ begin raise exception 'refused by the test'; end $$`);
    await admin.unsafe(`create trigger test_refuse_lease_delete before delete on sandbox_leases
    for each row when (old.sandbox_group_id = '${stuck.sandboxGroupId}')
    execute function test_refuse_lease_delete()`);
    const { observability, warnings } = recorder();
    try {
      expect(await forgetColdSandboxesOfArchivedChats(db, observability, options)).toEqual({
        examined: 4,
        forgotten: 3,
        failed: 1,
      });
      expect(await kept(chats)).toEqual([false, true, false, false]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]!.attributes).toMatchObject({
        workspaceId: stuck.workspaceId,
        sandboxGroupId: stuck.sandboxGroupId,
      });
    } finally {
      await admin.unsafe("drop trigger test_refuse_lease_delete on sandbox_leases");
      await admin.unsafe("drop function test_refuse_lease_delete()");
    }
    // The next pass takes it.
    expect(await forgetColdSandboxesOfArchivedChats(db, observability)).toEqual({
      examined: 1,
      forgotten: 1,
      failed: 0,
    });
  },
  60_000,
);

test("a pass stops at its time budget, and the next one takes the rest", async () => {
  if (!shared) return;
  const chats = await archivedChats(3);
  const { observability } = recorder();
  let clock = 0;
  // Each look at the clock costs 10 ms: start, the loop, then one per sandbox.
  const now = () => (clock += 10);
  expect(
    await forgetColdSandboxesOfArchivedChats(db, observability, { budgetMs: 35, now }),
  ).toEqual({ examined: 2, forgotten: 2, failed: 0 });
  expect(await kept(chats)).toEqual([false, false, true]);
  expect(await forgetColdSandboxesOfArchivedChats(db, observability)).toEqual({
    examined: 1,
    forgotten: 1,
    failed: 0,
  });
}, 60_000);
