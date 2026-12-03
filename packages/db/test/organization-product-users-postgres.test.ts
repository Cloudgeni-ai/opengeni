/**
 * Migration 1714: product users (an embedding product's `external_user:`
 * subjects) are not organization members. The administrators' member list
 * returns people only, its 1000-row bound counts people only, and product
 * users have their own paged, searchable list. Runs on real PostgreSQL as the
 * application role, with identities provisioned the way an organization key
 * provisions them.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  createDb,
  ensureExternalIdentity,
  InvalidOrganizationDirectoryCursorError,
  listOrganizationAdministrationMembers,
  listOrganizationProductUsers,
  rememberEndUserLabel,
  resetRememberedEndUserLabels,
  updateOrganizationMember,
  type DbClient,
} from "../src";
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
    await listOrganizationProductUsers(client.db, actor());
    const members = await listOrganizationAdministrationMembers(client.db, actor());
    expect(members).toHaveLength(2);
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

  test("an administrator suspends a product user from the list; removed ones leave it", async () => {
    const target = productUsers[2]!;
    const [before] = (
      await listOrganizationProductUsers(client.db, { ...actor(), query: target.externalId })
    ).productUsers;
    await updateOrganizationMember(client.db, {
      ...actor(),
      operationId: crypto.randomUUID(),
      membershipId: target.membershipId,
      transition: {
        kind: "suspend",
        expectedAuthorizationRevision: before!.authorizationRevision,
        operationId: crypto.randomUUID(),
      },
    });
    const [suspended] = (
      await listOrganizationProductUsers(client.db, { ...actor(), query: target.externalId })
    ).productUsers;
    expect(suspended!.status).toBe("suspended");

    await shared.admin`
      update organization_memberships set status = 'revoked', revoked_at = now()
      where id = ${target.membershipId}::uuid`;
    const after = await listOrganizationProductUsers(client.db, actor());
    expect(after.total).toBe(3);
    expect(after.productUsers.some((each) => each.id === target.membershipId)).toBe(false);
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
    expect(page.total).toBe(1003);
    expect(page.productUsers).toHaveLength(50);
    expect(page.nextCursor).not.toBeNull();
  });
});
