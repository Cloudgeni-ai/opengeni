import { startPgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { acquireSharedTestDatabase } from "@opengeni/testing/shared-pg";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  acceptOrganizationInvitation,
  createDb,
  createOrganizationInvitation,
  ensureManagedAccessForUser,
  listSelfOrganizationMemberships,
} from "../src/index";
import { rawRows } from "../src/database";
import { sql } from "drizzle-orm";
import { refuseEachStatementOnce } from "./helpers/refuse-each-statement";

let shared: NonNullable<Awaited<ReturnType<typeof acquireSharedTestDatabase>>>;
let proxy: Awaited<ReturnType<typeof startPgWireProxy>>;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("access-check-waits");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  proxy = await startPgWireProxy(shared.appUrl, { trace: true });
  client = createDb(proxy.url, { max: 1 });
}, 900_000);

afterAll(async () => {
  await client?.close();
  await proxy?.close();
  await shared?.release();
}, 180_000);

type Person = { userId: string; subjectId: string; email: string; accountId: string };

/** What every signed-in request asks for: who this is, and never a change. */
const accessOf = ({ userId, email }: Pick<Person, "userId" | "email">, db = client.db) =>
  ensureManagedAccessForUser(db, {
    userId,
    email,
    name: "Test person",
    emailVerified: true,
    provisionFallbackOrganization: false,
    bindPendingInvitations: false,
  });

async function newPerson(): Promise<Person> {
  const userId = crypto.randomUUID();
  const email = `${userId}@example.test`;
  await shared.admin`insert into auth_users (id, name, email, email_verified)
    values (${userId}, 'Test person', ${email}, true)`;
  const access = await ensureManagedAccessForUser(client.db, {
    userId,
    email,
    name: "Test person",
  });
  return { userId, email, subjectId: `user:${userId}`, accountId: access.defaultAccountId! };
}

async function join(person: Person, owner: Person): Promise<void> {
  const invitation = await createOrganizationInvitation(client.db, {
    organizationId: owner.accountId,
    actorSubjectId: owner.subjectId,
    operationId: crypto.randomUUID(),
    targetSubjectId: person.subjectId,
    targetEmail: person.email,
    role: "member",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  await acceptOrganizationInvitation(client.db, {
    organizationId: owner.accountId,
    actorSubjectId: person.subjectId,
    operationId: crypto.randomUUID(),
    invitationId: invitation.id,
    expectedRevision: invitation.revision,
  });
}

/** The third run of `read` sends exactly this; the first two prepare it. */
async function measured<T>(read: () => Promise<T>) {
  await read();
  await read();
  proxy.reset();
  const value = await read();
  return { value, waits: proxy.flights(), statements: proxy.statements().map(nameOf) };
}

function nameOf(statement: string): string {
  const text = statement.trim().toLowerCase();
  if (/^(begin|commit|rollback)/.test(text)) return text.split(" ")[0]!;
  if (text.includes("bind_pending_organization_invitations")) return "bind invitations";
  if (text.includes("list_self_organization_memberships")) return "memberships";
  if (text.includes("set_config('opengeni.account_id'")) return "organization scope";
  if (text.includes("set_config('opengeni.subject_id'")) return "person scope";
  if (text.includes('"managed_accounts"')) return "grants";
  return text;
}

test("a signed-in person's access takes three waits, in the order it always had", async () => {
  const person = await newPerson();
  const { value, waits, statements } = await measured(() => accessOf(person));
  expect(value.subjectId).toBe(person.subjectId);
  expect(value.accountGrants.map((grant) => grant.accountId)).toEqual([person.accountId]);
  expect(value.workspaceGrants.length).toBeGreaterThan(0);
  expect(statements).toEqual([
    "begin",
    "person scope",
    "memberships",
    "organization scope",
    "grants",
    "commit",
  ]);
  expect(waits).toBe(3);
});

test("several organizations take no further wait, and only active ones count", async () => {
  const person = await newPerson();
  const others = [await newPerson(), await newPerson()];
  for (const other of others) await join(person, other);
  const { value, waits, statements } = await measured(() => accessOf(person));
  expect(value.defaultAccountId).toBe(person.accountId);
  expect(value.accountGrants.map((grant) => grant.accountId)).toEqual([
    person.accountId,
    ...others.map((other) => other.accountId),
  ]);
  expect(statements.filter((name) => name === "organization scope")).toHaveLength(2);
  expect(waits).toBe(3);

  // Committed on another connection just before: the very next check sees it.
  await shared.admin`update organization_memberships set status = 'suspended'
    where account_id = ${others[0]!.accountId} and subject_id = ${person.subjectId}`;
  const after = await accessOf(person);
  expect(after.accountGrants.map((grant) => grant.accountId)).toEqual([
    person.accountId,
    others[1]!.accountId,
  ]);
  expect(after.workspaceGrants.some((grant) => grant.accountId === others[0]!.accountId)).toBe(
    false,
  );
});

test("the default workspace follows the default organization's own setting", async () => {
  const person = await newPerson();
  const other = await newPerson();
  await join(person, other);
  const personalOff = async (accountId: string, off: boolean) => {
    await shared.admin`
      insert into organization_privacy_preferences (account_id, personal_workspaces_enabled)
      values (${accountId}, ${!off})
      on conflict (account_id) do update set personal_workspaces_enabled = ${!off}`;
  };
  // Without the older default of its own, which would win over the setting.
  const [sharedWorkspace] = await shared.admin<{ id: string }[]>`
    update workspaces set external_id = id::text
    where account_id = ${person.accountId} and external_id = ${`${person.userId}:default`}
    returning id`;
  const [membership] = await listSelfOrganizationMemberships(client.db, person.subjectId);
  const personal = membership!.personalWorkspaceId!;
  const landsIn = async () => (await accessOf(person)).defaultWorkspaceId;
  expect(await landsIn()).toBe(personal);

  await personalOff(other.accountId, true);
  expect(await landsIn()).toBe(personal);
  await personalOff(person.accountId, true);
  expect(await landsIn()).toBe(sharedWorkspace!.id);
  await personalOff(other.accountId, false);
  expect(await landsIn()).toBe(sharedWorkspace!.id);
});

test("a person without an active membership gets nothing", async () => {
  const person = await newPerson();
  await shared.admin`update organization_memberships set status = 'suspended'
    where subject_id = ${person.subjectId}`;
  const access = await accessOf(person);
  expect(access.accountGrants).toEqual([]);
  expect(access.workspaceGrants).toEqual([]);
});

test("invitations are bound only once BEGIN succeeded, and before the memberships are read", async () => {
  const person = await newPerson();
  const { statements, waits } = await measured(() =>
    ensureManagedAccessForUser(client.db, {
      userId: person.userId,
      email: person.email,
      name: "Test person",
      emailVerified: true,
    }),
  );
  expect(statements).toEqual([
    "begin",
    "person scope",
    "bind invitations",
    "memberships",
    "organization scope",
    "grants",
    "commit",
  ]);
  expect(waits).toBe(5);
});

test("each statement refused once because its result type changed gives the same answer", async () => {
  const person = await newPerson();
  await join(person, await newPerson());
  const expected = await accessOf(person);
  await refuseEachStatementOnce(proxy, async () => async () => {
    expect(await accessOf(person)).toEqual(expected);
  });
});

test("a failed read is the error reported, and the connection carries no scope on", async () => {
  const person = await newPerson();
  await shared.admin`revoke select on managed_accounts from opengeni_app`;
  try {
    await expect(accessOf(person)).rejects.toMatchObject({
      cause: expect.objectContaining({ code: "42501" }),
    });
  } finally {
    await shared.admin`grant select on managed_accounts to opengeni_app`;
  }
  const [left] = await rawRows<{ subject: string | null; account: string | null }>(
    client.db,
    sql`select nullif(current_setting('opengeni.subject_id', true), '') as subject,
      nullif(current_setting('opengeni.account_id', true), '') as account`,
  );
  expect(left).toEqual({ subject: null, account: null });
  expect((await accessOf(person)).accountGrants).toHaveLength(1);
});

test("inside another transaction, and on a pool that prepares nothing, the answer is the same", async () => {
  const person = await newPerson();
  await join(person, await newPerson());
  const expected = await accessOf(person);
  expect(
    await client.db.transaction(async (tx) => await accessOf(person, tx as typeof client.db)),
  ).toEqual(expected);
  const unprepared = createDb(shared.appUrl, { max: 1, preparedStatements: false });
  try {
    expect(await accessOf(person, unprepared.db)).toEqual(expected);
  } finally {
    await unprepared.close();
  }
});

test("a person's own memberships take two waits", async () => {
  const person = await newPerson();
  const { value, waits, statements } = await measured(() =>
    listSelfOrganizationMemberships(client.db, person.subjectId),
  );
  expect(value.map((membership) => membership.organizationId)).toEqual([person.accountId]);
  expect(statements).toEqual(["begin", "person scope", "memberships", "commit"]);
  expect(waits).toBe(2);
});
