import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  createChannel,
  createDb,
  createSession,
  type DbClient,
  deleteChannel,
  withSessionRlsActorContext,
} from "../src";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";

// The table owner is an ordinary role here, as in a deployment, so forced row
// security binds it: the shared test database's owner is a superuser.
const realDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const source = join(import.meta.dir, "../drizzle");
let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let prefix = "";

beforeAll(async () => {
  if (!realDatabase) return;
  owned = await acquireOwnerMigratedTestDatabase("unfiled-event-cursor");
  if (!owned) throw new Error("Real PostgreSQL is required");
  prefix = await mkdtemp(join(tmpdir(), "opengeni-unfiled-event-cursor-"));
  for (const name of await readdir(source))
    if (name.endsWith(".sql") && name < "2264_")
      await copyFile(join(source, name), join(prefix, name));
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: prefix });
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 2 });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await owned?.release();
  if (prefix) await rm(prefix, { recursive: true, force: true });
}, 180_000);

describe.skipIf(!realDatabase)("2264 unfiled session event cursor", () => {
  test("a shared project with many private chats of a colleague can be deleted, with the roles provisioned before", async () => {
    const admin = owned!.admin;
    const db = client!.db;
    const accountId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const deleting = `user:${crypto.randomUUID()}`;
    const colleague = `user:${crypto.randomUUID()}`;
    await admin`insert into managed_accounts(id,name) values(${accountId},'Unfiled')`;
    await admin`insert into workspaces(id,account_id,name) values(${workspaceId},${accountId},'Team')`;
    for (const subjectId of [deleting, colleague]) {
      const personal = crypto.randomUUID();
      await admin`insert into workspaces(id,account_id,name) values(${personal},${accountId},'Personal')`;
      await admin`insert into organization_memberships(account_id,subject_id,role,status,personal_workspace_id)
        values(${accountId},${subjectId},'member','active',${personal})`;
      await admin`insert into workspace_memberships(account_id,workspace_id,subject_id,role,permissions)
        values(${accountId},${workspaceId},${subjectId},'member',
          opengeni_private.workspace_member_role_permissions('member'))`;
    }
    await admin`insert into workspace_inference_controls (account_id, workspace_id)
      values (${accountId}, ${workspaceId}) on conflict (workspace_id) do nothing`;
    const as = <T>(subjectId: string, run: () => Promise<T>) =>
      withSessionRlsActorContext({ subjectId }, run);
    const { id: projectId } = await as(deleting, () =>
      createChannel(db, { accountId, workspaceId, name: "Roadmap", createdBy: deleting }),
    );
    const chat = async (by: string, onlyMe: boolean) =>
      (
        await as(by, () =>
          createSession(db, {
            accountId,
            workspaceId,
            initialMessage: "",
            resources: [],
            metadata: {},
            createdBy: { kind: "subject", subjectId: by },
            ...(onlyMe ? { visibility: "user_private" as const, subjectId: by } : {}),
            channelId: projectId,
            model: "test-model",
            reasoningEffort: "medium",
            latencyMode: "standard",
            sandboxBackend: "none",
          }),
        )
      ).id;
    const hidden: string[] = [];
    for (let index = 0; index < 60; index += 1) hidden.push(await chat(colleague, true));
    const visible = await chat(deleting, false);
    const remove = () => as(deleting, () => deleteChannel(db, workspaceId, projectId));

    // PostgreSQL 18 runs the AFTER triggers as the table owner, so there it never failed.
    const [server] = await admin<{ version: number }[]>`
      select current_setting('server_version_num')::int as version`;
    if (server!.version < 180_000)
      await expect(remove()).rejects.toMatchObject({ cause: { code: "55000" } });
    await migrate(owned!.ownerUrl);
    expect(await remove()).toBe(true);

    const rows = await admin<{ id: string; clean: boolean }[]>`
      select session.id, session.channel_id is null and cursor.project_list_key is null
        and cursor.activity_xid = session.activity_xid as clean
      from sessions session join session_event_cursors cursor on cursor.session_id = session.id
      where session.workspace_id = ${workspaceId}`;
    expect(
      rows
        .filter((row) => row.clean)
        .map((row) => row.id)
        .sort(),
    ).toEqual([...hidden, visible].sort());

    // Nothing new for the application role, so the previous release accepts it.
    const [routine] = await admin<{ definer: boolean; granted: boolean; leaked: number }[]>`
      select prosecdef as definer,
        has_function_privilege('opengeni_app', oid, 'EXECUTE') as granted,
        (select count(*)::int from opengeni_private.session_tenancy_fenced_access_capabilities) as leaked
      from pg_proc where proname = 'mirror_unfiled_session_to_event_cursor'`;
    expect(routine).toMatchObject({ definer: false, granted: false, leaked: 0 });
    await provisionRoles(owned!.adminUrl, { appPassword: owned!.appPassword });
  }, 600_000);
});
