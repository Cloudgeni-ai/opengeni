/**
 * Migration 1699: the organization administration overview answers at any
 * organization size with bounded pages instead of refusing (54000) past 500
 * shared workspaces or 1000 access rows in one workspace. Runs on real
 * PostgreSQL as the application role.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  assertOrganizationAdministrationAuthority,
  createDb,
  getOrganizationAdministrationOverview,
  getOrganizationAdministrationWorkspace,
  InvalidOrganizationDirectoryCursorError,
  listAllOrganizationAdministrationWorkspaces,
  listOrganizationAdministrationMembers,
  resolveOrganizationCodexRedemptionWorkspace,
  type DbClient,
} from "../src";
import { rawRows, setSubjectRlsContext, withRlsContext } from "../src/database";
import { nestedPostgresSqlState } from "../src/persistence-errors";

setDefaultTimeout(240_000);

const SHARED_WORKSPACES = 520;
const LARGE_ROSTER = 1005;

let shared: SharedTestDatabase;
let client: DbClient;
const users: string[] = [];
const accounts: string[] = [];

let organizationId: string;
let owner: { subjectId: string; membershipId: string; personalWorkspaceId: string };
let member: { subjectId: string; membershipId: string };
let largeWorkspaceId: string;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("organization-administration-directory");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 4 });

  const [account] = await shared.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('Directory fixture') returning id::text as id`;
  organizationId = account!.id;
  accounts.push(organizationId);
  owner = await person("owner", "Olive Owner");
  member = await person("member", "Max Member");

  // 520 shared workspaces, numbered so the name order is known; "Alpha 0003"
  // and "alpha 0003" check case-insensitive order with an id tie-break.
  await shared.admin`
    insert into workspaces (account_id, name)
    select ${organizationId}::uuid, 'Team ' || lpad(n::text, 4, '0')
    from generate_series(1, ${SHARED_WORKSPACES - 2}) n`;
  await shared.admin`
    insert into workspaces (account_id, name)
    values (${organizationId}::uuid, 'Alpha 0003'), (${organizationId}::uuid, 'alpha 0003')`;
  const [large] = await shared.admin<{ id: string }[]>`
    select id::text as id from workspaces
    where account_id = ${organizationId}::uuid and name = 'Team 0007'`;
  largeWorkspaceId = large!.id;
  // The owner administers every shared workspace; the member holds 60 grants.
  await shared.admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
    select account_id, id, ${owner.subjectId}, 'admin', '[]'::jsonb
    from workspaces
    where account_id = ${organizationId}::uuid and id <> ${owner.personalWorkspaceId}::uuid
      and id not in (
        select personal_workspace_id from organization_memberships
        where account_id = ${organizationId}::uuid and personal_workspace_id is not null
      )`;
  await shared.admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
    select account_id, id, ${member.subjectId}, 'member', '[]'::jsonb
    from workspaces
    where account_id = ${organizationId}::uuid and name like 'Team 00%'
      and name <= 'Team 0060'`;
  // 1003 service access rows on one workspace: 1005 with the two people.
  await shared.admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, subject_label, role, permissions)
    select ${organizationId}::uuid, ${largeWorkspaceId}::uuid, 'service:fixture-' || n,
      'Service ' || lpad(n::text, 4, '0'), 'member', '[]'::jsonb
    from generate_series(1, ${LARGE_ROSTER - 2}) n`;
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
  const userId = `directory-${crypto.randomUUID()}`;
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
  return { subjectId, membershipId: membership!.id, personalWorkspaceId: workspace!.id };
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

describe("organization administration overview above the old bounds", () => {
  test("returns counts and the first bounded page instead of refusing", async () => {
    const overview = await getOrganizationAdministrationOverview(client.db, actor());
    expect(overview.organization.id).toBe(organizationId);
    expect(overview.roles.map((role) => role.role)).toEqual(["viewer", "member", "admin"]);
    expect(overview.workspaceCount).toBe(SHARED_WORKSPACES);
    expect(overview.workspaces).toHaveLength(200);
    expect(overview.nextCursor).not.toBeNull();
    expect(overview.workspaces.some((workspace) => workspace.name === "Personal")).toBe(false);
    const large = overview.workspaces.find((workspace) => workspace.id === largeWorkspaceId)!;
    expect(large.memberCount).toBe(LARGE_ROSTER);
    expect(large.members).toHaveLength(100);
    expect(large.membersNextCursor).not.toBeNull();
  });

  test("pages through every shared workspace once, in case-insensitive name order", async () => {
    const seen: { id: string; name: string }[] = [];
    let cursor: string | undefined;
    do {
      const page = await getOrganizationAdministrationOverview(client.db, {
        ...actor(),
        page: { limit: 150, memberLimit: 0, ...(cursor ? { cursor } : {}) },
      });
      expect(page.workspaceCount).toBe(SHARED_WORKSPACES);
      expect(page.workspaces.every((workspace) => workspace.members.length === 0)).toBe(true);
      seen.push(...page.workspaces.map(({ id, name }) => ({ id, name })));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toHaveLength(SHARED_WORKSPACES);
    expect(new Set(seen.map((workspace) => workspace.id)).size).toBe(SHARED_WORKSPACES);
    expect(seen[0]!.name.toLowerCase()).toBe("alpha 0003");
    expect(seen[1]!.name.toLowerCase()).toBe("alpha 0003");
    expect(seen[0]!.id < seen[1]!.id).toBe(true);
    expect(seen.at(-1)!.name).toBe(`Team ${String(SHARED_WORKSPACES - 2).padStart(4, "0")}`);
    const all = await listAllOrganizationAdministrationWorkspaces(client.db, actor());
    expect(all.map((workspace) => workspace.id)).toEqual(seen.map((workspace) => workspace.id));
  });

  test("pages one workspace's roster past 1000 access rows", async () => {
    const ids = new Set<string>();
    let memberCursor: string | undefined;
    let pages = 0;
    do {
      const workspace = await getOrganizationAdministrationWorkspace(client.db, {
        ...actor(),
        workspaceId: largeWorkspaceId,
        memberLimit: 200,
        ...(memberCursor ? { memberCursor } : {}),
      });
      expect(workspace?.memberCount).toBe(LARGE_ROSTER);
      for (const each of workspace!.members) ids.add(each.membershipId);
      memberCursor = workspace!.membersNextCursor ?? undefined;
      pages += 1;
    } while (memberCursor);
    expect(ids.size).toBe(LARGE_ROSTER);
    expect(pages).toBe(Math.ceil(LARGE_ROSTER / 200));
  });

  test("filters by name and by one member's access", async () => {
    const named = await getOrganizationAdministrationOverview(client.db, {
      ...actor(),
      page: { query: "ALPHA", memberLimit: 0 },
    });
    expect(named.workspaces.map((workspace) => workspace.name.toLowerCase())).toEqual([
      "alpha 0003",
      "alpha 0003",
    ]);
    expect(named.workspaceCount).toBe(SHARED_WORKSPACES);
    expect(named.nextCursor).toBeNull();

    const forMember = await getOrganizationAdministrationOverview(client.db, {
      ...actor(),
      page: { query: "team 00", organizationMembershipId: member.membershipId },
    });
    const granted = forMember.workspaces.filter((workspace) => workspace.members.length > 0);
    expect(granted).toHaveLength(60);
    expect(
      granted.every((workspace) =>
        workspace.members.every((each) => each.organizationMembershipId === member.membershipId),
      ),
    ).toBe(true);
  });

  test("finds one workspace by id and refuses Personal workspaces and unknown members", async () => {
    expect(
      await getOrganizationAdministrationWorkspace(client.db, {
        ...actor(),
        workspaceId: owner.personalWorkspaceId,
      }),
    ).toBeNull();
    expect(
      await sqlState(
        getOrganizationAdministrationOverview(client.db, {
          ...actor(),
          page: { organizationMembershipId: crypto.randomUUID() },
        }),
      ),
    ).toBe("P0002");
  });

  test("rejects invalid pages and cursors", async () => {
    expect(
      await sqlState(
        getOrganizationAdministrationOverview(client.db, { ...actor(), page: { limit: 201 } }),
      ),
    ).toBe("22023");
    expect(
      await sqlState(
        withRlsContext(client.db, { accountId: organizationId, workspaceId: null }, async (db) => {
          await setSubjectRlsContext(db, owner.subjectId);
          await db.execute(
            sql`select set_config('opengeni.organization_administration_page', '{"unknown":1}', true)`,
          );
          await db.execute(
            sql`select get_organization_administration_overview(${organizationId}::uuid, ${owner.subjectId})`,
          );
        }),
      ),
    ).toBe("22023");
    await expect(
      getOrganizationAdministrationOverview(client.db, {
        ...actor(),
        page: { cursor: "not-ours" },
      }),
    ).rejects.toBeInstanceOf(InvalidOrganizationDirectoryCursorError);
  });

  test("a page request applies to one call; without one the first page keeps the previous release's bounds", async () => {
    const rows = await withRlsContext(
      client.db,
      { accountId: organizationId, workspaceId: null },
      async (db) => {
        await setSubjectRlsContext(db, owner.subjectId);
        await db.execute(
          sql`select set_config('opengeni.organization_administration_page', '{"limit":0}', true)`,
        );
        const [first] = await rawRows<{ result: { workspaces: unknown[] } }>(
          db,
          sql`select get_organization_administration_overview(${organizationId}::uuid, ${owner.subjectId}) as result`,
        );
        const [setting] = await rawRows<{ value: string }>(
          db,
          sql`select current_setting('opengeni.organization_administration_page', true) as value`,
        );
        const [second] = await rawRows<{
          result: { workspaces: { members: unknown[] }[] };
        }>(
          db,
          sql`select get_organization_administration_overview(${organizationId}::uuid, ${owner.subjectId}) as result`,
        );
        return { first: first!.result, setting: setting!.value, second: second!.result };
      },
    );
    expect(rows.first.workspaces).toHaveLength(0);
    expect(rows.setting).toBe("");
    expect(rows.second.workspaces.length).toBe(200);
    expect(rows.second.workspaces.length).toBeLessThanOrEqual(500);
    expect(
      Math.max(...rows.second.workspaces.map((workspace) => workspace.members.length)),
    ).toBeLessThanOrEqual(1000);
  });

  test("the authority check admits administrators and refuses members", async () => {
    const check = (subjectId: string) =>
      withRlsContext(client.db, { accountId: organizationId, workspaceId: null }, async (db) => {
        await setSubjectRlsContext(db, subjectId);
        await assertOrganizationAdministrationAuthority(db, organizationId, subjectId);
      });
    expect(await sqlState(check(owner.subjectId))).toBeNull();
    expect(await sqlState(check(member.subjectId))).toBe("42501");
    expect(
      await sqlState(
        getOrganizationAdministrationOverview(client.db, {
          organizationId,
          actorSubjectId: member.subjectId,
        }),
      ),
    ).toBe("42501");
  });

  test("the people list previews 50 grants per member and counts them all", async () => {
    const members = await listOrganizationAdministrationMembers(client.db, actor());
    const ownerRow = members.find((each) => each.id === owner.membershipId)!;
    const memberRow = members.find((each) => each.id === member.membershipId)!;
    expect(ownerRow.sharedWorkspaceCount).toBe(SHARED_WORKSPACES);
    expect(ownerRow.sharedWorkspaceAccess).toHaveLength(50);
    expect(memberRow.sharedWorkspaceCount).toBe(60);
    expect(memberRow.sharedWorkspaceAccess).toHaveLength(50);
    expect(memberRow.sharedWorkspaceAccess[0]!.workspaceName).toBe("Team 0001");
  });

  test("Codex redemption picks the actor's oldest workspace across every page", async () => {
    // The owner administers every shared workspace, so it is the oldest one.
    const [oldest] = await shared.admin<{ id: string }[]>`
      select id::text as id from workspaces
      where account_id = ${organizationId}::uuid and name <> 'Personal'
      order by created_at, id limit 1`;
    expect(await resolveOrganizationCodexRedemptionWorkspace(client.db, actor())).toBe(oldest!.id);
  });
});
