/**
 * Migration 1716: product users (an embedding product's `external_user:`
 * subjects) are not organization members. The administrators' member list
 * leaves product users out, its 1000-row bound does not count them, and product
 * users have their own paged, searchable list. Runs on real PostgreSQL as the
 * application role, with identities provisioned the way an organization key
 * provisions them.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  acquireOwnerMigratedTestDatabase,
  acquireSharedTestDatabase,
  type SharedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  createDb,
  ensureExternalIdentity,
  InvalidOrganizationDirectoryCursorError,
  listOrganizationAdministrationMembers,
  listOrganizationProductUsers,
  migrate,
  provisionRoles,
  rememberEndUserLabel,
  resetRememberedEndUserLabels,
  updateOrganizationMember,
  type DbClient,
} from "../src";
import { rawRows, setSubjectRlsContext, withRlsContext } from "../src/database";
import { nestedPostgresSqlState } from "../src/persistence-errors";

setDefaultTimeout(240_000);

let shared: SharedTestDatabase;
let client: DbClient;
const users: string[] = [];
const accounts: string[] = [];

let organizationId: string;
let owner: { subjectId: string; membershipId: string };
let member: { subjectId: string; membershipId: string };
let tenantWorkspaceId: string;
const productUsers: { subjectId: string; membershipId: string; externalId: string }[] = [];

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("organization-product-users");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 4 });
  resetRememberedEndUserLabels();

  const [account] = await shared.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('Product users fixture') returning id::text as id`;
  organizationId = account!.id;
  accounts.push(organizationId);
  owner = await person("owner", "Olive Owner");
  member = await person("member", "Max Member");

  const [tenant] = await shared.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${organizationId}::uuid, 'kontali:5816999375')
    returning id::text as id`;
  tenantWorkspaceId = tenant!.id;

  // Two sources, like a product's production and development keys. Ada and
  // Bob sent names, one only an email, one nothing (its id shows).
  const provisioned: Array<[string, string, { displayName?: string; email?: string }]> = [
    ["kontali", "5816999375", { displayName: "Ada Lovelace" }],
    ["kontali", "user:email|6a0ed445", { email: "bob@customer.example" }],
    ["kontali", "425351390412", {}],
    ["kontali-dev", "460665935093", { displayName: "Dev Tester" }],
  ];
  for (const [source, externalId, profile] of provisioned) {
    const identity = await ensureExternalIdentity(client.db, {
      accountId: organizationId,
      source,
      externalId,
    });
    await rememberEndUserLabel(client.db, {
      accountId: organizationId,
      subjectId: identity.subjectId,
      source,
      externalId,
      ...profile,
    });
    const [membership] = await shared.admin<{ id: string }[]>`
      select id::text as id from organization_memberships
      where account_id = ${organizationId}::uuid and subject_id = ${identity.subjectId}`;
    productUsers.push({ subjectId: identity.subjectId, membershipId: membership!.id, externalId });
  }
  // The product grants Ada its tenant workspace, as an external member add does.
  await shared.admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
    values (${organizationId}::uuid, ${tenantWorkspaceId}::uuid, ${productUsers[0]!.subjectId},
      'member', '["sessions:read","sessions:write"]'::jsonb)`;
}, 240_000);

afterAll(async () => {
  for (const id of accounts)
    await shared.admin`delete from managed_accounts where id = ${id}::uuid`.catch(() => undefined);
  for (const id of users)
    await shared.admin`delete from auth_users where id = ${id}`.catch(() => undefined);
  await client?.close();
  await shared?.release();
}, 240_000);

async function person(role: "owner" | "member", name: string) {
  const userId = `product-users-${crypto.randomUUID()}`;
  users.push(userId);
  await shared.admin`
    insert into auth_users (id, name, email, email_verified)
    values (${userId}, ${name}, ${`${userId}@example.test`}, true)`;
  const subjectId = `user:${userId}`;
  const [workspace] = await shared.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${organizationId}::uuid, 'Personal')
    returning id::text as id`;
  const [membership] = await shared.admin<{ id: string }[]>`
    insert into organization_memberships (account_id, subject_id, role, status, personal_workspace_id)
    values (${organizationId}::uuid, ${subjectId}, ${role}, 'active', ${workspace!.id}::uuid)
    returning id::text as id`;
  return { subjectId, membershipId: membership!.id };
}

const actor = () => ({ organizationId, actorSubjectId: owner.subjectId });

async function sqlState(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    return nestedPostgresSqlState(error);
  }
}

describe("product users are not organization members", () => {
  test("the member list holds only people, whatever product users the organization has", async () => {
    const members = await listOrganizationAdministrationMembers(client.db, actor());
    expect(members.map((each) => each.id).sort()).toEqual(
      [owner.membershipId, member.membershipId].sort(),
    );
    expect(members.some((each) => each.subjectId.startsWith("external_user:"))).toBe(false);
  });

  test("existing product-user memberships are classified by their subject, not a flag", async () => {
    const rows = await shared.admin<{ subject_id: string }[]>`
      select subject_id from organization_memberships where account_id = ${organizationId}::uuid`;
    const page = await listOrganizationProductUsers(client.db, actor());
    const listed = new Set(page.productUsers.map((each) => each.subjectId));
    const members = new Set(
      (await listOrganizationAdministrationMembers(client.db, actor())).map(
        (each) => each.subjectId,
      ),
    );
    // Every membership lands in exactly one of the two lists.
    for (const { subject_id: subject } of rows) {
      expect(listed.has(subject) !== members.has(subject)).toBe(true);
      expect(listed.has(subject)).toBe(subject.startsWith("external_user:"));
    }
  });

  test("lists product users by source and name, with what the product sent", async () => {
    const page = await listOrganizationProductUsers(client.db, actor());
    expect(page.total).toBe(4);
    expect(page.nextCursor).toBeNull();
    expect(page.productUsers.map((each) => [each.source, each.externalId])).toEqual([
      ["kontali", "425351390412"],
      ["kontali", "5816999375"],
      ["kontali", "user:email|6a0ed445"],
      ["kontali-dev", "460665935093"],
    ]);
    const ada = page.productUsers.find((each) => each.externalId === "5816999375")!;
    expect(ada).toMatchObject({
      id: productUsers[0]!.membershipId,
      organizationId,
      displayName: "Ada Lovelace",
      email: null,
      status: "active",
      sharedWorkspaceCount: 1,
    });
    expect(ada.sharedWorkspaceAccess.map((each) => each.workspaceName)).toEqual([
      "kontali:5816999375",
    ]);
    const bob = page.productUsers.find((each) => each.externalId === "user:email|6a0ed445")!;
    expect(bob.email).toBe("bob@customer.example");
    expect(bob.sharedWorkspaceCount).toBe(0);
  });

  test("searches name, email, id and source case-insensitively", async () => {
    const byName = await listOrganizationProductUsers(client.db, { ...actor(), query: "ADA" });
    expect(byName.productUsers.map((each) => each.externalId)).toEqual(["5816999375"]);
    expect(byName.total).toBe(1);
    const byEmail = await listOrganizationProductUsers(client.db, {
      ...actor(),
      query: "customer.example",
    });
    expect(byEmail.productUsers.map((each) => each.externalId)).toEqual(["user:email|6a0ed445"]);
    const byId = await listOrganizationProductUsers(client.db, { ...actor(), query: "4253" });
    expect(byId.productUsers.map((each) => each.externalId)).toEqual(["425351390412"]);
    const bySource = await listOrganizationProductUsers(client.db, { ...actor(), query: "-dev" });
    expect(bySource.productUsers.map((each) => each.externalId)).toEqual(["460665935093"]);
    const none = await listOrganizationProductUsers(client.db, { ...actor(), query: "Olive" });
    expect(none).toEqual({ productUsers: [], nextCursor: null, total: 0 });
  });

  test("pages through every product user once", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listOrganizationProductUsers(client.db, {
        ...actor(),
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      expect(page.productUsers.length).toBeLessThanOrEqual(1);
      expect(page.total).toBe(4);
      seen.push(...page.productUsers.map((each) => each.externalId!));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(["425351390412", "5816999375", "user:email|6a0ed445", "460665935093"]);
  });

  test("a request applies to one call; the next member list is people again", async () => {
    // Both calls in one scope: the function itself clears the request.
    const results = await withRlsContext(
      client.db,
      { accountId: organizationId, workspaceId: null },
      async (db) => {
        await setSubjectRlsContext(db, owner.subjectId);
        await db.execute(
          sql`select set_config('opengeni.organization_administration_members', ${JSON.stringify({ kind: "product_users" })}, true)`,
        );
        const call = async () =>
          (
            await rawRows<{ result: unknown }>(
              db,
              sql`select list_organization_administration_members(${organizationId}::uuid, ${owner.subjectId}) as result`,
            )
          )[0]!.result;
        const first = await call();
        const second = await call();
        return [first, second];
      },
    );
    expect(Array.isArray(results[0])).toBe(false);
    expect(results[0]).toMatchObject({ total: 4 });
    expect(Array.isArray(results[1])).toBe(true);
    expect(results[1]).toHaveLength(2);
  });

  test("both lists leave the caller's lifecycle marker as it was", async () => {
    const markersAfterCalls = async (initial: string | null) =>
      withRlsContext(client.db, { accountId: organizationId, workspaceId: null }, async (db) => {
        await setSubjectRlsContext(db, owner.subjectId);
        if (initial !== null) {
          await db.execute(
            sql`select set_config('opengeni.organization_tenancy_lifecycle', ${initial}, true)`,
          );
        }
        const marker = async () =>
          (
            await rawRows<{ marker: string | null }>(
              db,
              sql`select coalesce(current_setting('opengeni.organization_tenancy_lifecycle', true), '') as marker`,
            )
          )[0]!.marker;
        const list = () =>
          db.execute(
            sql`select list_organization_administration_members(${organizationId}::uuid, ${owner.subjectId})`,
          );
        await list();
        const afterPeople = await marker();
        await db.execute(
          sql`select set_config('opengeni.organization_administration_members', ${JSON.stringify({ kind: "product_users" })}, true)`,
        );
        await list();
        const afterProductUsers = await marker();
        return [afterPeople, afterProductUsers];
      });
    expect(await markersAfterCalls("hk-sentinel")).toEqual(["hk-sentinel", "hk-sentinel"]);
    expect(await markersAfterCalls(null)).toEqual(["", ""]);
  });

  test("only active owners and admins can list product users", async () => {
    expect(
      await sqlState(
        listOrganizationProductUsers(client.db, {
          organizationId,
          actorSubjectId: member.subjectId,
        }),
      ),
    ).toBe("42501");
    expect(
      await sqlState(
        listOrganizationProductUsers(client.db, {
          organizationId,
          actorSubjectId: productUsers[0]!.subjectId,
        }),
      ),
    ).toBe("42501");
  });

  test("rejects invalid requests and cursors", async () => {
    await expect(
      listOrganizationProductUsers(client.db, { ...actor(), cursor: "not-a-cursor" }),
    ).rejects.toBeInstanceOf(InvalidOrganizationDirectoryCursorError);
    expect(await sqlState(listOrganizationProductUsers(client.db, { ...actor(), limit: 0 }))).toBe(
      "22023",
    );
    expect(
      await sqlState(listOrganizationProductUsers(client.db, { ...actor(), limit: 101 })),
    ).toBe("22023");
  });

  test("suspending a product user ends their access; restoring lets the product in again", async () => {
    const ada = productUsers[0]!;
    const find = async () =>
      (await listOrganizationProductUsers(client.db, { ...actor(), query: ada.externalId }))
        .productUsers[0]!;
    const transition = async (kind: "suspend" | "reactivate") =>
      updateOrganizationMember(client.db, {
        ...actor(),
        operationId: crypto.randomUUID(),
        membershipId: ada.membershipId,
        transition: {
          kind,
          expectedAuthorizationRevision: (await find()).authorizationRevision,
          operationId: crypto.randomUUID(),
        },
      });
    const provision = () =>
      ensureExternalIdentity(client.db, {
        accountId: organizationId,
        source: "kontali",
        externalId: ada.externalId,
      });
    expect((await find()).sharedWorkspaceCount).toBe(1);

    await transition("suspend");
    const suspended = await find();
    expect(suspended.status).toBe("suspended");
    // Their shared workspace access is removed, and the product can't act as them.
    expect(suspended.sharedWorkspaceCount).toBe(0);
    expect(await sqlState(provision())).toBe("42501");

    await transition("reactivate");
    const restored = await find();
    expect(restored.status).toBe("active");
    // Restoring doesn't bring the grant back; the product can give it again.
    expect(restored.sharedWorkspaceCount).toBe(0);
    expect((await provision()).subjectId).toBe(ada.subjectId);
  });

  test("a product user without a label is named by their identity; removal is final", async () => {
    // The label write is best effort; the identity always has the product's id.
    const identity = await ensureExternalIdentity(client.db, {
      accountId: organizationId,
      source: "kontali",
      externalId: "unlabeled-777",
    });
    const page = await listOrganizationProductUsers(client.db, {
      ...actor(),
      query: "unlabeled-777",
    });
    expect(page.productUsers.map((each) => [each.source, each.externalId])).toEqual([
      ["kontali", "unlabeled-777"],
    ]);
    const listed = page.productUsers[0]!;
    expect((await listOrganizationProductUsers(client.db, actor())).total).toBe(5);

    await updateOrganizationMember(client.db, {
      ...actor(),
      operationId: crypto.randomUUID(),
      membershipId: listed.id,
      transition: {
        kind: "offboard",
        expectedAuthorizationRevision: listed.authorizationRevision,
        operationId: crypto.randomUUID(),
      },
    });
    const after = await listOrganizationProductUsers(client.db, actor());
    expect(after.total).toBe(4);
    expect(after.productUsers.some((each) => each.subjectId === identity.subjectId)).toBe(false);
    // The product can never use this user again.
    expect(
      await sqlState(
        ensureExternalIdentity(client.db, {
          accountId: organizationId,
          source: "kontali",
          externalId: "unlabeled-777",
        }),
      ),
    ).toBe("42501");
  });

  test("the 1000-member bound counts people, not product users", async () => {
    // 1000 more product users: the people list must still answer.
    await shared.admin`
      with workspace as (
        insert into workspaces (account_id, name)
        select ${organizationId}::uuid, 'Personal workspace' from generate_series(1, 1000)
        returning id
      )
      insert into organization_memberships (account_id, subject_id, role, status, personal_workspace_id)
      select ${organizationId}::uuid, 'external_user:' || gen_random_uuid(), 'member', 'active', id
      from workspace`;
    const members = await listOrganizationAdministrationMembers(client.db, actor());
    expect(members).toHaveLength(2);
    const page = await listOrganizationProductUsers(client.db, actor());
    expect(page.total).toBe(1004);
    expect(page.productUsers).toHaveLength(50);
    expect(page.nextCursor).not.toBeNull();
  });
});

// The shared template's functions are owned by a superuser, which ignores row
// security. Production's owner doesn't, so the definer must set the right
// lifecycle marker to read identities and grants. Check it as production runs.
describe("product users under a production-like owner", () => {
  test("reads unlabeled identities and grants with row security in force", async () => {
    const owned = await acquireOwnerMigratedTestDatabase("organization-product-users-owner");
    if (!owned) throw new Error("Owner-migrated PostgreSQL database unavailable");
    let app: DbClient | undefined;
    try {
      await migrate(owned.ownerUrl, undefined, { applicationDatabaseRoles: ["opengeni_app"] });
      await provisionRoles(owned.adminUrl, {
        appRole: "opengeni_app",
        appPassword: owned.appPassword,
        rlsStrategy: "force",
      });
      const runtimeUrl = new URL(owned.adminUrl);
      runtimeUrl.username = "opengeni_app";
      runtimeUrl.password = owned.appPassword;
      app = createDb(runtimeUrl.toString(), { max: 2 });

      const admin = owned.admin;
      const [account] = await admin<{ id: string }[]>`
        insert into managed_accounts (name) values ('Owner fixture') returning id::text as id`;
      const accountId = account!.id;
      const userId = `product-users-owner-${crypto.randomUUID()}`;
      await admin`
        insert into auth_users (id, name, email, email_verified)
        values (${userId}, 'Olive Owner', ${`${userId}@example.test`}, true)`;
      const [personal] = await admin<{ id: string }[]>`
        insert into workspaces (account_id, name) values (${accountId}::uuid, 'Personal')
        returning id::text as id`;
      const ownerSubject = `user:${userId}`;
      await admin`
        insert into organization_memberships (account_id, subject_id, role, status, personal_workspace_id)
        values (${accountId}::uuid, ${ownerSubject}, 'owner', 'active', ${personal!.id}::uuid)`;
      const [tenant] = await admin<{ id: string }[]>`
        insert into workspaces (account_id, name) values (${accountId}::uuid, 'Tenant')
        returning id::text as id`;

      // No label: only the identity knows the product's id.
      const identity = await ensureExternalIdentity(app.db, {
        accountId,
        source: "kontali",
        externalId: "owner-unlabeled-1",
      });
      await admin`
        insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
        values (${accountId}::uuid, ${tenant!.id}::uuid, ${identity.subjectId},
          'member', '["sessions:read"]'::jsonb)`;

      const as = { organizationId: accountId, actorSubjectId: ownerSubject };
      const page = await listOrganizationProductUsers(app.db, as);
      expect(page.total).toBe(1);
      expect(page.productUsers[0]).toMatchObject({
        subjectId: identity.subjectId,
        source: "kontali",
        externalId: "owner-unlabeled-1",
        sharedWorkspaceCount: 1,
      });
      const members = await listOrganizationAdministrationMembers(app.db, as);
      expect(members.map((each) => each.subjectId)).toEqual([ownerSubject]);
    } finally {
      await app?.close();
      await owned.release();
    }
  }, 900_000);
});
