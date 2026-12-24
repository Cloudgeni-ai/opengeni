// Migration 2182: resolving access for the local person who is already set up
// takes no row lock, so unsigned requests never wait for each other. Every other
// state, and every managed person, still takes the locked path as before.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import type postgres from "postgres";
import {
  bootstrapWorkspace,
  createDb,
  ensureManagedAccessForUserWithOrganizationMemberships,
  type DbClient,
} from "../src";

setDefaultTimeout(120_000);

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

type Person = {
  accountId: string;
  subjectId: string;
  workspaceId: string;
  membershipId: string;
};
const people: Record<"local" | "managed", Person | null> = { local: null, managed: null };

async function localAccess() {
  return await bootstrapWorkspace(client!.db, {
    accountExternalSource: "opengeni:local",
    accountExternalId: "default",
    accountName: "Local",
    workspaceExternalSource: "opengeni:local",
    workspaceExternalId: "default",
    workspaceName: "Local",
    subjectId: "dev",
    subjectLabel: "Local dev",
  });
}

async function storedMemberships(subjectId: string): Promise<Person[]> {
  return [
    ...(await shared!.admin<Person[]>`
      select account_id as "accountId", subject_id as "subjectId",
        personal_workspace_id as "workspaceId", id as "membershipId"
      from organization_memberships where subject_id = ${subjectId}`),
  ];
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("provisioned-person-without-locks");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error("OPENGENI_REQUIRE_REAL_DB=1 but PostgreSQL is unavailable");
    }
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Outcome = {
  rows: Array<{ organization_membership_id: string; personal_workspace_id: string }>;
  /** The transaction has written or locked a row. */
  wroteOrLocked: boolean;
  settings: { workspace: string; lifecycle: string };
};

// What the caller had set before the call, and must find again after it.
const callerSettings = { workspace: crypto.randomUUID(), lifecycle: "set-by-the-caller" };

/** Call the routine as the runtime role, in its own transaction. */
async function call(sql: postgres.TransactionSql, person: Person): Promise<Outcome> {
  await sql`set local role opengeni_app`;
  await sql`select set_config('opengeni.account_id', ${person.accountId}, true),
    set_config('opengeni.subject_id', ${person.subjectId}, true),
    set_config('opengeni.workspace_id', ${callerSettings.workspace}, true),
    set_config('opengeni.organization_tenancy_lifecycle', ${callerSettings.lifecycle}, true)`;
  const rows = await sql<Outcome["rows"]>`
    select * from ensure_managed_human_personal_workspace(
      ${person.accountId}, ${person.subjectId}, ${person.workspaceId})`;
  const [after] = await sql<
    Array<{ wroteOrLocked: boolean; workspace: string; lifecycle: string }>
  >`
    select pg_current_xact_id_if_assigned() is not null as "wroteOrLocked",
      coalesce(current_setting('opengeni.workspace_id', true), '') as workspace,
      coalesce(current_setting('opengeni.organization_tenancy_lifecycle', true), '') as lifecycle`;
  return {
    rows: [...rows],
    wroteOrLocked: after!.wroteOrLocked,
    settings: { workspace: after!.workspace, lifecycle: after!.lifecycle },
  };
}

/** Change the person's rows past every guard, call the routine, and undo it all. */
async function callAfter(
  person: Person,
  change: (sql: postgres.TransactionSql) => Promise<unknown>,
  as: Partial<Person> = {},
): Promise<Outcome | { refused: string; message: string }> {
  const undo = new Error("undo");
  let outcome: Outcome | { refused: string; message: string } | null = null;
  await shared!.admin
    .begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      await change(sql);
      await sql`set local session_replication_role = origin`;
      outcome = await call(sql, { ...person, ...as }).catch((error: unknown) => {
        const { code, message } = error as { code: string; message: string };
        return { refused: code, message };
      });
      throw undo;
    })
    .catch((error: unknown) => {
      if (error !== undo && (outcome === null || !("refused" in outcome))) throw error;
    });
  return outcome!;
}

describe("a person who is already set up", () => {
  test("simultaneous first requests set the person up once", async () => {
    if (!shared) return;
    const first = await Promise.all(Array.from({ length: 8 }, localAccess));
    expect(new Set(first.map((access) => access.defaultWorkspaceId)).size).toBe(1);
    const local = await storedMemberships("dev");
    expect(local).toHaveLength(1);
    people.local = local[0]!;

    const userId = `without-locks-${crypto.randomUUID()}`;
    const user = { userId, email: `${userId}@example.test`, name: "Without locks" };
    await Promise.all(
      Array.from({ length: 4 }, () =>
        ensureManagedAccessForUserWithOrganizationMemberships(client!.db, user),
      ),
    );
    const managed = await storedMemberships(`user:${userId}`);
    expect(managed).toHaveLength(1);
    people.managed = managed[0]!;
  });

  // A managed person's locked path refuses while a deletion runs, so it stays.
  for (const [kind, locks] of [
    ["local", false],
    ["managed", true],
  ] as const) {
    const rows = locks ? "the rows are locked" : "no row is locked or written";
    test(`${kind}: ${rows}, and the caller's settings come back`, async () => {
      if (!shared) return;
      const person = people[kind]!;
      const outcome = await shared.admin.begin((sql) => call(sql, person));
      expect(outcome).toEqual({
        rows: [
          {
            organization_membership_id: person.membershipId,
            personal_workspace_id: person.workspaceId,
          },
        ],
        wroteOrLocked: locks,
        settings: callerSettings,
      });
    });
  }

  test("a request doesn't wait for a transaction that holds the person's rows", async () => {
    if (!shared) return;
    const person = people.local!;
    const access = await shared.admin.begin(async (holder) => {
      await holder`select 1 from workspaces where id = ${person.workspaceId} for update`;
      await holder`select 1 from organization_memberships
        where id = ${person.membershipId} for update`;
      return await Promise.race([
        Promise.all(Array.from({ length: 4 }, localAccess)),
        Bun.sleep(20_000).then(() => "waited"),
      ]);
    });
    expect(access).not.toBe("waited");
  });
});

describe("every other state takes the locked path", () => {
  test.each(["local", "managed"] as const)(
    "%s: an unfinished membership is completed",
    async (kind) => {
      if (!shared) return;
      const person = people[kind]!;
      const outcome = await callAfter(
        person,
        (sql) => sql`update organization_memberships
        set status = 'provisioning', personal_workspace_id = null where id = ${person.membershipId}`,
      );
      expect(outcome).toMatchObject({
        rows: [{ personal_workspace_id: person.workspaceId }],
        wroteOrLocked: true,
        settings: callerSettings,
      });
    },
  );

  // The person's own row in the Personal workspace, first as it should be.
  const giveOwnRow = async (sql: postgres.TransactionSql, person: Person, mistake?: string) => {
    await sql`delete from workspace_memberships where workspace_id = ${person.workspaceId}`;
    await sql`insert into workspace_memberships
      (account_id, workspace_id, subject_id, role, permissions)
      values (${person.accountId}, ${person.workspaceId}, ${person.subjectId}, 'member',
        personal_workspace_owner_permissions())`;
    if (mistake) {
      await sql.unsafe(`update workspace_memberships set ${mistake} where workspace_id = $1`, [
        person.workspaceId,
      ]);
    }
  };
  const ownRowMistakes = [
    ["belongs to another person", "subject_id = 'user:intruder'"],
    ["belongs to another organization", "account_id = gen_random_uuid()"],
    ["has another role", "role = 'owner'"],
    [
      "lacks a permission",
      "permissions = (select jsonb_agg(p) from jsonb_array_elements(permissions) with ordinality x(p, n) where n > 1)",
    ],
    ["has a permission too many", `permissions = permissions || '["something:else"]'`],
  ].map(([mistake, values]) => ({
    name: `an own row that ${mistake}`,
    change: (sql: postgres.TransactionSql, person: Person) => giveOwnRow(sql, person, values),
  }));

  test("local: with a correct row of their own, still no row is locked", async () => {
    if (!shared) return;
    const person = people.local!;
    const undo = new Error("undo");
    let outcome: Outcome | null = null;
    let locked: boolean | null = null;
    await shared.admin
      .begin(async (sql) => {
        // Without triggers: the foreign key's own check would lock the workspace.
        await sql`set local session_replication_role = replica`;
        await giveOwnRow(sql, person);
        await sql`set local session_replication_role = origin`;
        outcome = await call(sql, person);
        await sql`reset role`;
        // A row lock leaves the locking transaction in the row's xmax.
        const [row] = await sql<Array<{ locked: boolean }>>`
          select xmax = pg_current_xact_id()::xid as locked from workspaces
          where id = ${person.workspaceId}`;
        locked = row!.locked;
        throw undo;
      })
      .catch((error: unknown) => {
        if (error !== undo) throw error;
      });
    expect(outcome).toMatchObject({ rows: [{ personal_workspace_id: person.workspaceId }] });
    expect(locked as boolean | null).toBe(false);
  });

  const refusals: Array<{
    name: string;
    change: (sql: postgres.TransactionSql, person: Person) => Promise<unknown>;
    as?: Partial<Person>;
    refused: string;
    message: string;
  }> = [
    ...ownRowMistakes.map(({ name, change }) => ({
      name,
      change,
      refused: "42501",
      message: "human personal workspace already has runtime access",
    })),
    {
      name: "a suspended membership",
      change: (sql, person) => sql`update organization_memberships set status = 'suspended'
        where id = ${person.membershipId}`,
      refused: "42501",
      message: "human organization membership is not active",
    },
    {
      name: "a revoked membership",
      change: (sql, person) => sql`update organization_memberships
        set status = 'revoked', revoked_at = now() where id = ${person.membershipId}`,
      refused: "42501",
      message: "human organization membership is not active",
    },
    {
      name: "a membership that points at another workspace",
      change: (sql, person) => sql`update organization_memberships
        set personal_workspace_id = (select id from workspaces
          where account_id = ${person.accountId} and id <> ${person.workspaceId} limit 1)
        where id = ${person.membershipId}`,
      refused: "23505",
      message: "human organization membership personal workspace conflicts",
    },
    {
      name: "a workspace without the person's identity",
      change: (sql, person) => sql`update workspaces set external_id = 'someone-else'
        where id = ${person.workspaceId}`,
      refused: "42501",
      message: "human provisioning personal workspace identity is invalid",
    },
    {
      name: "someone else's access to the workspace",
      change: (sql, person) => sql`insert into workspace_memberships
        (account_id, workspace_id, subject_id, role, permissions)
        values (${person.accountId}, ${person.workspaceId}, 'user:intruder', 'member', '[]')`,
      refused: "42501",
      message: "human personal workspace already has runtime access",
    },
    {
      name: "a missing control row",
      change: (sql, person) => sql`delete from workspace_inference_controls
        where workspace_id = ${person.workspaceId}`,
      refused: "42501",
      message: "human personal workspace control is missing",
    },
    {
      name: "a lost owner membership",
      change: (sql, person) => sql`delete from workspace_memberships
        where account_id = ${person.accountId} and role = 'owner'`,
      refused: "42501",
      message: "human provisioning owner membership is invalid",
    },
    {
      name: "another workspace's id",
      change: async () => undefined,
      as: { workspaceId: crypto.randomUUID() },
      refused: "42501",
      message: "human provisioning personal workspace identity is invalid",
    },
  ];
  for (const kind of ["local", "managed"] as const) {
    for (const refusal of refusals) {
      test(`${kind}: ${refusal.name} is refused`, async () => {
        if (!shared) return;
        const person = people[kind]!;
        expect(await callAfter(person, (sql) => refusal.change(sql, person), refusal.as)).toEqual({
          refused: refusal.refused,
          message: refusal.message,
        });
      });
    }
  }

  test("managed: a person whose deletion has been requested is refused", async () => {
    if (!shared) return;
    const person = people.managed!;
    const outcome = await callAfter(
      person,
      (sql) => sql`insert into account_deletion_requests
        (auth_user_id, identity_id, subject_id, operation_id, plan)
        values (${person.subjectId.slice("user:".length)}, gen_random_uuid(),
          ${person.subjectId}, gen_random_uuid(), '[]')`,
    );
    expect(outcome).toEqual({
      refused: "42501",
      message: "organization or account is being deleted",
    });
  });

  test("managed: a person whose organization is being deleted is refused", async () => {
    if (!shared) return;
    const person = people.managed!;
    const outcome = await callAfter(
      person,
      (sql) => sql`update managed_accounts set closed_by_account_deletion = gen_random_uuid()
        where id = ${person.accountId}`,
    );
    expect(outcome).toEqual({
      refused: "42501",
      message: "organization or account is being deleted",
    });
  });
});
