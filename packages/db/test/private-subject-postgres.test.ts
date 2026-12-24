import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  bootstrapWorkspace,
  createDb,
  ensureExternalIdentity,
  namedSubjectHasLiveWorkspaceAuthority,
  namedSubjectLeftWorkspace,
  updateOrganizationMember,
  withWorkspaceRls,
  type DbClient,
} from "../src";
import { rawRows } from "../src/database";
import { privateSubjectSql } from "../src/private-subject";

// Whose private things a turn may use, decided inside a statement that already
// runs. Real PostgreSQL under the restricted runtime role, through the real
// suspension, offboarding and reactivation commands.
setDefaultTimeout(180_000);
let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("private-subject");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  await shared.admin.unsafe(`alter extension pgcrypto set schema ${shared.schema}`);
  client = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function organization() {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "private-subject",
    accountExternalId: id,
    accountName: "Private subject",
    workspaceExternalSource: "private-subject",
    workspaceExternalId: id,
    workspaceName: "Private subject",
    subjectId: "service:bootstrap",
  });
  const grant = access.workspaceGrants[0]!;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  const addToWorkspace = async (subjectId: string, role = "member") =>
    await shared.admin`insert into workspace_memberships
        (account_id, workspace_id, subject_id, role, permissions)
      values (${scope.accountId}, ${scope.workspaceId}, ${subjectId}, ${role},
        '["sessions:read"]'::jsonb)`;
  const join = async (role: "owner" | "member") => {
    const subjectId = `user:${crypto.randomUUID()}`;
    const [personal] = await shared.admin`insert into workspaces
        (account_id, name, external_source, external_id)
      values (${scope.accountId}, 'Personal', 'opengeni:organization-membership',
        ${`${scope.accountId}:${subjectId}`}) returning id`;
    const [membership] = await shared.admin`insert into organization_memberships
        (account_id, subject_id, role, status, personal_workspace_id, authorization_revision)
      values (${scope.accountId}, ${subjectId}, ${role}, 'active', ${personal!.id}, 1)
      returning id`;
    await addToWorkspace(subjectId, role);
    return {
      subjectId,
      membershipId: String(membership!.id),
      personalWorkspaceId: String(personal!.id),
    };
  };
  const owner = await join("owner");
  const change = async (membershipId: string, kind: "suspend" | "offboard" | "reactivate") => {
    const operationId = crypto.randomUUID();
    const [{ revision } = { revision: 1 }] = await shared.admin<{ revision: number }[]>`
      select authorization_revision::int as revision from organization_memberships
      where id = ${membershipId}`;
    await updateOrganizationMember(client.db, {
      organizationId: scope.accountId,
      actorSubjectId: owner.subjectId,
      operationId,
      membershipId,
      transition: { kind, expectedAuthorizationRevision: revision, operationId },
    });
  };
  return { scope, join, change, addToWorkspace };
}

/** The expression inside a statement of a caller that has its own subject. */
async function usable(
  scope: { accountId: string; workspaceId: string },
  subjects: readonly (string | null)[],
) {
  return await withWorkspaceRls(client.db, scope.workspaceId, async (tx) => {
    const settings = async () =>
      (
        await rawRows<{ subject: string; marker: string | null }>(
          tx,
          sql`select current_setting('opengeni.subject_id', true) as subject,
            current_setting('opengeni.organization_tenancy_lifecycle', true) as marker`,
        )
      )[0]!;
    await tx.execute(sql`select set_config('opengeni.subject_id', 'service:caller', true),
      set_config('opengeni.organization_tenancy_lifecycle', 'before', true)`);
    const rows = await rawRows<{ person: string | null; during: string }>(
      tx,
      sql`select ${privateSubjectSql({ ...scope, subjectId: sql`asked.subject` })} as person,
          current_setting('opengeni.subject_id', true) as during
        from unnest(array[${sql.join(
          subjects.map((subject) => sql`${subject}`),
          sql`, `,
        )}]::text[]) with ordinality asked(subject, position)
        order by asked.position`,
    );
    // The caller's own identity is back for every row and after the statement.
    expect(rows.every((row) => row.during === "service:caller")).toBe(true);
    expect(await settings()).toEqual({ subject: "service:caller", marker: "before" });
    return rows.map((row) => row.person);
  });
}

test("only a person who provably left loses their private things", async () => {
  const { scope, join, change, addToWorkspace } = await organization();
  const active = await join("member");
  const suspended = await join("member");
  await change(suspended.membershipId, "suspend");
  const offboarded = await join("member");
  await change(offboarded.membershipId, "offboard");
  const returned = await join("member");
  await change(returned.membershipId, "suspend");
  await change(returned.membershipId, "reactivate");
  // Suspending also removes the person from shared workspaces; they are back
  // in this one when somebody adds them again.
  const reactivated = await join("member");
  await change(reactivated.membershipId, "suspend");
  await change(reactivated.membershipId, "reactivate");
  await addToWorkspace(returned.subjectId);
  const removed = await join("member");
  await shared.admin`delete from workspace_memberships
    where workspace_id = ${scope.workspaceId} and subject_id = ${removed.subjectId}`;
  const external = await ensureExternalIdentity(client.db, {
    accountId: scope.accountId,
    externalId: crypto.randomUUID(),
    source: "product",
  });
  const home = String(
    (
      await shared.admin`select personal_workspace_id as id from organization_memberships
        where account_id = ${scope.accountId} and subject_id = ${external.subjectId}`
    )[0]!.id,
  );
  const elsewhere = await (await organization()).join("member");

  const here = scope.workspaceId;
  const cases: Array<[string, string, string, "keeps" | "loses"]> = [
    ["active", active.subjectId, here, "keeps"],
    ["suspended", suspended.subjectId, here, "loses"],
    ["offboarded", offboarded.subjectId, here, "loses"],
    ["suspended and back", returned.subjectId, here, "keeps"],
    ["reactivated, not added again", reactivated.subjectId, here, "loses"],
    ["removed from the workspace", removed.subjectId, here, "loses"],
    ["their own workspace", active.subjectId, active.personalWorkspaceId, "keeps"],
    ["suspended, their own workspace", suspended.subjectId, suspended.personalWorkspaceId, "loses"],
    ["another person's workspace", active.subjectId, removed.personalWorkspaceId, "loses"],
    ["known only from a host's token", "user:host-1234", here, "keeps"],
    ["member of another organization only", elsewhere.subjectId, here, "keeps"],
    ["an embedded user at home", external.subjectId, home, "keeps"],
    ["an embedded user elsewhere", external.subjectId, here, "loses"],
    ["an embedded user never provisioned", "external_user:nobody", here, "loses"],
    ["a service", "service:worker", here, "keeps"],
    ["a key", "api-key:1", here, "keeps"],
  ];
  for (const [name, subjectId, workspaceId, expected] of cases) {
    const at = { accountId: scope.accountId, workspaceId };
    expect([name, await usable(at, [subjectId])]).toEqual([
      name,
      [expected === "keeps" ? subjectId : null],
    ]);
    const left = await namedSubjectLeftWorkspace(client.db, { ...at, subjectId });
    expect([name, left]).toEqual([name, expected === "loses"]);
    // Whoever holds live access always keeps their private things.
    const live = await namedSubjectHasLiveWorkspaceAuthority(client.db, {
      ...at,
      subjectId,
    }).catch(() => false);
    if (live) expect([name, expected]).toEqual([name, "keeps"]);
  }
  // Several people in one statement, and no person at all.
  expect(
    await usable(scope, [suspended.subjectId, null, active.subjectId, offboarded.subjectId]),
  ).toEqual([null, null, active.subjectId, null]);
  // An embedded user loses them with the membership.
  await shared.admin`update organization_memberships set status = 'suspended'
    where account_id = ${scope.accountId} and subject_id = ${external.subjectId}`;
  expect(await usable({ ...scope, workspaceId: home }, [external.subjectId])).toEqual([null]);
});

test("a membership read that fails is an error, never a person who left", async () => {
  const { scope, join } = await organization();
  const active = await join("member");
  const failed = shared.admin.begin(async (tx) => {
    await tx`select set_config('search_path', ${shared.schema}, true)`;
    await tx`create or replace function list_self_organization_memberships(p_subject_id text)
      returns jsonb language plpgsql security definer as
      $$ begin raise exception 'memberships unavailable'; end $$`;
    return await tx`select opengeni_private.private_subject(
      ${scope.accountId}::uuid, ${scope.workspaceId}::uuid, ${active.subjectId})`;
  });
  await expect(failed).rejects.toThrow("memberships unavailable");
  expect(await usable(scope, [active.subjectId])).toEqual([active.subjectId]);
});
