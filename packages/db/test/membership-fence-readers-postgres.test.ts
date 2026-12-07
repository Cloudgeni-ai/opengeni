import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  createDb,
  createSession,
  ensureManagedAccessForUser,
  evaluateBillingCreditAlerts,
  getOrganizationPrivateSessionSettings,
  updateOrganizationPrivateSessionSettings,
} from "../src";

// The organization-membership advisory key orders readers of membership state
// against its lifecycle writers (suspend, offboard, role and Only me setting
// changes), which hold it exclusively. Readers hold it shared, so they never
// queue behind each other: an organization's sessions are created, and its
// external requests authenticated, while others are in flight.

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let admin: postgres.Sql;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("membership-fence-readers");
  if (!acquired) throw new Error("Membership fence regression requires PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl);
  admin = postgres(shared.adminUrl, { max: 4, onnotice: () => undefined });
}, 180_000);

afterAll(async () => {
  await admin?.end();
  await client?.close();
  await shared?.release();
}, 60_000);

/** A person's own workspace with Only me chats, as a signed-in person gets. */
async function person() {
  const userId = `membership-fence-${crypto.randomUUID()}`;
  const subjectId = `user:${userId}`;
  const context = await ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Membership fence",
  });
  const grant = context.workspaceGrants.find(
    (candidate) => candidate.workspaceId !== context.defaultWorkspaceId,
  );
  if (!grant?.workspaceId) throw new Error("managed person has no personal workspace");
  const settings = await getOrganizationPrivateSessionSettings(client.db, {
    organizationId: grant.accountId,
    actorSubjectId: subjectId,
  });
  if (!settings.enabled) {
    await updateOrganizationPrivateSessionSettings(client.db, {
      organizationId: grant.accountId,
      actorSubjectId: subjectId,
      enabled: true,
      expectedVersion: settings.version,
      operationId: crypto.randomUUID(),
    });
  }
  return { accountId: grant.accountId, workspaceId: grant.workspaceId, subjectId };
}

function createPrivate(owner: Awaited<ReturnType<typeof person>>) {
  return createSession(client.db, {
    accountId: owner.accountId,
    workspaceId: owner.workspaceId,
    initialMessage: "Only me",
    resources: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: owner.subjectId },
    subjectId: owner.subjectId,
    visibility: "user_private",
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
}

/** Hold the organization's membership key shared, as another reader does. */
async function holdShared(accountId: string) {
  const reserved = await admin.reserve();
  await reserved`begin`;
  await reserved`select pg_advisory_xact_lock_shared(hashtextextended(${`organization-membership:${accountId}`}, 0))`;
  return async () => {
    await reserved`rollback`;
    reserved.release();
  };
}

const settledWithin = async <T>(promise: Promise<T>, ms: number) =>
  await Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
  ]);

/** Modes in which a backend holds the organization's membership key. */
async function membershipKeyModes(pid: number, accountId: string) {
  const rows = await admin<{ mode: string; granted: boolean }[]>`
    select l.mode, l.granted
    from pg_locks l,
      (select hashtextextended(${`organization-membership:${accountId}`}, 0) as key) k
    where l.pid = ${pid} and l.locktype = 'advisory' and l.objsubid = 1
      and l.classid::bigint = ((k.key >> 32) & 4294967295)
      and l.objid::bigint = (k.key & 4294967295)`;
  return rows.map((row) => `${row.mode}${row.granted ? "" : " (waiting)"}`).sort();
}

/** The stored visibility of a created session. */
async function storedVisibility(sessionId: string) {
  const [row] = await admin<{ visibility: string }[]>`
    select visibility from sessions where id = ${sessionId}`;
  return row?.visibility;
}

describe("organization membership fence readers", () => {
  test("a private session create proceeds while another reader holds the fence", async () => {
    const owner = await person();
    const release = await holdShared(owner.accountId);
    try {
      const created = createPrivate(owner);
      // An exclusive request from any step of the create would wait here.
      expect(await settledWithin(created, 5_000)).toBe(true);
      expect(await storedVisibility((await created).id)).toBe("user_private");
    } finally {
      await release();
    }
  }, 60_000);

  test("a private session create holds the fence only shared, through its capability check", async () => {
    const owner = await person();
    // Pause the create at its sessions INSERT, which follows the capability
    // check, by holding the organization row its foreign key must share-lock.
    const blocker = await admin.reserve();
    await blocker`begin`;
    await blocker`select 1 from managed_accounts where id = ${owner.accountId} for update`;
    let blocked = true;
    try {
      const created = createPrivate(owner);
      let pid: number | undefined;
      for (let attempt = 0; attempt < 100 && pid === undefined; attempt++) {
        const [waiting] = await admin<{ pid: number }[]>`
          select pid from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
            and query ilike 'insert into "sessions"%'`;
        pid = waiting?.pid;
        if (pid === undefined) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (pid === undefined) throw new Error("the create never reached its sessions insert");
      expect(await membershipKeyModes(pid, owner.accountId)).toEqual(["ShareLock"]);
      blocked = false;
      await blocker`rollback`;
      expect(await storedVisibility((await created).id)).toBe("user_private");
    } finally {
      if (blocked) await blocker`rollback`;
      blocker.release();
    }
  }, 60_000);

  test("the per-minute credit alert sample proceeds while another reader holds the fence", async () => {
    const owner = await person();
    const release = await holdShared(owner.accountId);
    try {
      const sampled = evaluateBillingCreditAlerts(client.db, owner.accountId);
      expect(await settledWithin(sampled, 5_000)).toBe(true);
      expect(await sampled).toEqual([]);
    } finally {
      await release();
    }
  }, 60_000);

  test("database steps of a create read the fence shared, so a create never upgrades it", async () => {
    const rows = await admin<{ name: string; source: string }[]>`
      select p.proname as name, p.prosrc as source from pg_proc p
      where p.proname in ('open_private_session_create_capability', 'bind_session_site_audience')`;
    expect(rows.map((row) => row.name).sort()).toEqual([
      "bind_session_site_audience",
      "open_private_session_create_capability",
    ]);
    for (const row of rows) {
      expect(row.source).toContain("organization-membership:");
      expect(row.source).not.toMatch(/pg_(?:try_)?advisory_xact_lock\(/);
    }
  });
});
