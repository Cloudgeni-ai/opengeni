import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireRestrictedRuntimeTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import {
  acceptOrganizationInvitation,
  createDb,
  createOrganizationInvitation,
  createWorkspace,
  ensureManagedAccessForUser,
  listSelfOrganizationMemberships,
  nestedPostgresSqlState,
  updateOrganizationSharedWorkspaceSettings,
  type DbClient,
} from "../src";

// The routines run as the database owner. Row security binds the documented one
// (nobypassrls), and neither kind of owner may give another answer.
const LIFECYCLE = "opengeni.organization_tenancy_lifecycle";
const INSTRUCTIONS = "Only for the member.";

type Database = NonNullable<Awaited<ReturnType<typeof acquireRestrictedRuntimeTestDatabase>>>;
let database: Database;

async function person(client: DbClient, label: string): Promise<string> {
  const userId = `shared-administration-${label}-${crypto.randomUUID()}`;
  await ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: label,
  });
  return `user:${userId}`;
}

async function organization(client: DbClient) {
  const owner = await person(client, "owner");
  const member = await person(client, "member");
  const [own] = await listSelfOrganizationMemberships(client.db, owner);
  const accountId = own!.organizationId;
  const invitation = await createOrganizationInvitation(client.db, {
    organizationId: accountId,
    actorSubjectId: owner,
    operationId: crypto.randomUUID(),
    targetSubjectId: member,
    targetEmail: `${member.slice("user:".length)}@example.test`,
    role: "member",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const { membership } = await acceptOrganizationInvitation(client.db, {
    organizationId: accountId,
    actorSubjectId: member,
    operationId: crypto.randomUUID(),
    invitationId: invitation.id,
    expectedRevision: invitation.revision,
  });
  const [row] = await database.admin<{ id: string }[]>`
    select personal_workspace_id as id from organization_memberships where id = ${membership.id}`;
  const personal = row!.id;
  await database.admin`update workspaces
    set settings = settings || ${database.admin.json({ agentInstructions: INSTRUCTIONS })}
    where id = ${personal}`;
  const shared = await createWorkspace(client.db, { accountId, name: "Shared" });
  return { accountId, owner, member, personal, shared: shared.id };
}

async function settingsOf(workspaceId: string): Promise<Record<string, unknown>> {
  const [row] = await database.admin<{ settings: Record<string, unknown> }[]>`
    select settings from workspaces where id = ${workspaceId}`;
  return row!.settings;
}

// An installation's tables are in `public` or in a schema of its own.
describe.each(["public", "og_data"])("in schema %s", (schema) => {
  beforeAll(async () => {
    const acquired = await acquireRestrictedRuntimeTestDatabase(
      "shared-workspace-administration",
      schema,
    );
    if (!acquired) throw new Error("PostgreSQL test database unavailable");
    database = acquired;
  }, 300_000);

  afterAll(async () => {
    await database?.release();
  }, 180_000);

  test("the check looks for its tables in that schema", async () => {
    const rows = await database.admin<{ config: string[] }[]>`
      select proconfig as config from pg_proc
      where proname = 'assert_organization_shared_workspace_administrator'
        and pronamespace = 'opengeni_private'::regnamespace`;
    expect(rows.map((row) => row.config)).toEqual([[`search_path=pg_catalog, ${schema}, pg_temp`]]);
  });

  describe.each(["bypassrls", "nobypassrls"] as const)("with a %s owner", (posture) => {
    let client: DbClient;
    let app: postgres.Sql;

    beforeAll(async () => {
      await database.admin.unsafe(`alter role "${database.ownerRole}" ${posture}`);
      // New connections: a cached plan keeps the posture it was made under.
      client = createDb(database.appUrl, { max: 3, searchPath: schema });
      app = postgres(database.appUrl, { max: 1, connection: { search_path: schema } });
    });

    afterAll(async () => {
      await app?.end();
      await client?.close();
      await database.admin.unsafe(`alter role "${database.ownerRole}" nobypassrls`);
    });

    /** The check itself, and the lifecycle its caller has afterwards. */
    const administer = async (
      accountId: string,
      workspaceId: string,
      actor: string,
      routine = "assert_organization_shared_workspace_administrator",
    ) => {
      try {
        return await app.begin(async (tx) => {
          await tx`select set_config('opengeni.account_id', ${accountId}, true),
          set_config('opengeni.subject_id', ${actor}, true)`;
          await tx`select ${tx(routine)}(${accountId}::uuid, ${workspaceId}::uuid, ${actor})`;
          const [after] = await tx<{ lifecycle: string }[]>`
          select coalesce(current_setting(${LIFECYCLE}, true), '') as lifecycle`;
          return { allowed: true, lifecycle: after!.lifecycle };
        });
      } catch (error) {
        const { code, message } = error as { code: string; message: string };
        return { code, message };
      }
    };
    const notFound = { code: "P0002", message: "shared workspace not found" };

    test("another member's Personal workspace is refused for reading and changing", async () => {
      const { accountId, owner, personal } = await organization(client);
      const before = await settingsOf(personal);
      expect(before.agentInstructions).toBe(INSTRUCTIONS);
      for (const patch of [{}, { agentInstructions: "Changed." }]) {
        const refusal = await updateOrganizationSharedWorkspaceSettings(client.db, {
          organizationId: accountId,
          workspaceId: personal,
          actorSubjectId: owner,
          patch,
        }).then(
          () => "allowed",
          (error) => nestedPostgresSqlState(error),
        );
        expect(refusal).toBe("P0002");
      }
      expect(await settingsOf(personal)).toEqual(before);
      expect(await administer(accountId, personal, owner)).toEqual(notFound);
      expect(
        await administer(
          accountId,
          personal,
          owner,
          "open_organization_shared_workspace_administration_capability",
        ),
      ).toEqual(notFound);
    });

    test("either sign of a Personal workspace refuses it", async () => {
      const { accountId, owner, member, personal, shared } = await organization(client);
      expect(await administer(accountId, shared, owner)).toMatchObject({ allowed: true });
      // Now a workspace without the identity is the member's Personal one, as
      // before the identity existed, and the other has only its identity left.
      await database.admin`update organization_memberships set personal_workspace_id = ${shared}
      where account_id = ${accountId} and subject_id = ${member}`;
      expect(await administer(accountId, shared, owner)).toEqual(notFound);
      expect(await administer(accountId, personal, owner)).toEqual(notFound);
    });

    test("a shared workspace is administered, and no access stays open", async () => {
      const { accountId, owner, shared } = await organization(client);
      const updated = await updateOrganizationSharedWorkspaceSettings(client.db, {
        organizationId: accountId,
        workspaceId: shared,
        actorSubjectId: owner,
        patch: { agentInstructions: "For everyone." },
      });
      expect(updated.settings.agentInstructions).toBe("For everyone.");
      expect((await settingsOf(shared)).agentInstructions).toBe("For everyone.");
      expect(await administer(accountId, shared, owner)).toEqual({ allowed: true, lifecycle: "" });
    });

    test("a lifecycle the caller had opened is still open afterwards", async () => {
      const { accountId, owner, shared } = await organization(client);
      const lifecycle = await app.begin(async (tx) => {
        await tx`select set_config('opengeni.account_id', ${accountId}, true),
        set_config('opengeni.subject_id', ${owner}, true),
        set_config(${LIFECYCLE}, 'managed_human_provisioning', true)`;
        await tx`select assert_organization_shared_workspace_administrator(
        ${accountId}::uuid, ${shared}::uuid, ${owner})`;
        const [row] = await tx<{ value: string }[]>`
        select current_setting(${LIFECYCLE}, true) as value`;
        return row!.value;
      });
      expect(lifecycle).toBe("managed_human_provisioning");
    });

    test("a member, another organization's owner and a missing workspace are refused", async () => {
      const { accountId, owner, member, shared } = await organization(client);
      const other = await organization(client);
      expect(await administer(accountId, shared, member)).toEqual({
        code: "42501",
        message: "organization administration required",
      });
      expect(await administer(accountId, shared, other.owner)).toEqual({
        code: "42501",
        message: "organization administration required",
      });
      expect(await administer(accountId, other.shared, owner)).toEqual(notFound);
      expect(await administer(accountId, other.personal, owner)).toEqual(notFound);
      expect(await administer(accountId, crypto.randomUUID(), owner)).toEqual(notFound);
    });
  });
});
