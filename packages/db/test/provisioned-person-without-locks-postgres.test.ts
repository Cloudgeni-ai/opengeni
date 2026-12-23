// Migration 2182: resolving access for a person who is already set up takes no
// row lock, so requests of the same person never wait for each other. Every
// other state still takes the locked path and is refused as before.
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

/** Call the routine as the runtime role, in its own transaction. */
async function call(sql: postgres.TransactionSql, person: Person): Promise<Outcome> {
  await sql`set local role opengeni_app`;
  await sql`select set_config('opengeni.account_id', ${person.accountId}, true),
    set_config('opengeni.subject_id', ${person.subjectId}, true)`;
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

  for (const kind of ["local", "managed"] as const) {
    test(`${kind}: no row is locked or written, and the settings come back`, async () => {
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
        wroteOrLocked: false,
        settings: { workspace: "", lifecycle: "" },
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
  test("an unfinished membership is completed", async () => {
    if (!shared) return;
    const person = people.managed!;
    const outcome = await callAfter(
      person,
      (sql) => sql`update organization_memberships
        set status = 'provisioning', personal_workspace_id = null where id = ${person.membershipId}`,
    );
    expect(outcome).toMatchObject({
      rows: [{ personal_workspace_id: person.workspaceId }],
      wroteOrLocked: true,
      settings: { workspace: "", lifecycle: "" },
    });
  });

  const refusals: Array<{
    name: string;
    change: (sql: postgres.TransactionSql, person: Person) => Promise<unknown>;
    as?: Partial<Person>;
    refused: string;
    message: string;
  }> = [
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
  for (const refusal of refusals) {
    test(`${refusal.name} is refused`, async () => {
      if (!shared) return;
      const person = people.managed!;
      expect(await callAfter(person, (sql) => refusal.change(sql, person), refusal.as)).toEqual({
        refused: refusal.refused,
        message: refusal.message,
      });
    });
  }
});
