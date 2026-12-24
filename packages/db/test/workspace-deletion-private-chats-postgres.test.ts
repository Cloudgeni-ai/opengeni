// An organization administrator can delete a workspace that holds other
// members' private chats, which the administrator can't open. The deletion must
// still see them: it waits for their work and removes what they have outside
// PostgreSQL, like the deletion by a key that names no person.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireRestrictedRuntimeTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  deleteWorkspaceIfQuiescent,
  initializeSessionStartAtomically,
  type DbClient,
} from "../src";
import { rawRows } from "../src/database";
import { insertStoredObjects } from "./helpers/stored-objects";

type Database = NonNullable<Awaited<ReturnType<typeof acquireRestrictedRuntimeTestDatabase>>>;
let database: Database;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("workspace-deletion-private-chats");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  database = acquired;
  await database.admin`update host_export_config set lifecycle_facts_enabled = true where id = 1`;
}, 300_000);
afterAll(async () => await database?.release(), 180_000);

async function organization(client: DbClient) {
  const { admin } = database;
  const [accountId, workspaceId] = [crypto.randomUUID(), crypto.randomUUID()];
  const [owner, member] = [0, 0].map(() => `user:${crypto.randomUUID()}`) as [string, string];
  await admin`insert into managed_accounts (id, name) values (${accountId}, 'Deletion')`;
  await admin`insert into workspaces (id, account_id, name)
    values (${workspaceId}, ${accountId}, 'Shared')`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspaceId}, ${accountId})`;
  for (const [subject, role] of [
    [owner, "owner"],
    [member, "member"],
  ] as const) {
    const personal = crypto.randomUUID();
    await admin`insert into workspaces (id, account_id, name)
      values (${personal}, ${accountId}, 'Personal')`;
    await admin`insert into organization_memberships
        (account_id, subject_id, status, role, personal_workspace_id)
      values (${accountId}, ${subject}, 'active', ${role}, ${personal})`;
  }
  await admin`insert into workspace_memberships
      (account_id, workspace_id, subject_id, role, permissions)
    values (${accountId}, ${workspaceId}, ${member}, 'member',
      '["sessions:read","sessions:create","sessions:control"]'::jsonb)`;
  await admin`insert into session_tenancy_activations
      (account_id, activation_version, inventory_digest, parity_digest, activated_by)
    values (${accountId}, 1, ${"0".repeat(64)}, ${"1".repeat(64)}, 'database-test')`;
  await admin`insert into organization_private_session_settings (account_id, enabled, version)
    values (${accountId}, true, 1)`;

  const scope = { accountId, workspaceId };
  const chat = await createSession(client.db, {
    ...scope,
    initialMessage: "Hello",
    resources: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: member },
    subjectId: member,
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    visibility: "user_private",
  } as Parameters<typeof createSession>[1]);
  await initializeSessionStartAtomically(client.db, {
    ...scope,
    sessionId: chat.id,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
  } as Parameters<typeof initializeSessionStartAtomically>[1]);
  return { ...scope, owner, chat: chat.id };
}
type Organization = Awaited<ReturnType<typeof organization>>;

const run = async (client: DbClient, on: Organization) => {
  const claimed = await claimSessionWorkForAttempt(client.db, on.workspaceId, {
    sessionId: on.chat,
    workflowId: `session-${on.chat}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  expect(claimed.action).toBe("claimed");
};
/** The chat's own status says nothing runs; its turn attempt may say otherwise. */
const settle = async (on: Organization) =>
  await database.admin`update sessions set status = 'idle' where id = ${on.chat}`;

/** By an organization administrator, and by a key that names no person. */
const actors = {
  "an administrator": (on: Organization) => ({ organizationAdministratorSubjectId: on.owner }),
  "a key": () => ({}),
};

for (const posture of ["bypassrls", "nobypassrls"] as const)
  for (const [actor, authority] of Object.entries(actors))
    describe(`${actor}, database owner with ${posture}`, () => {
      const inOrganization = async (
        body: (on: Organization, client: DbClient) => Promise<unknown>,
      ) => {
        await database.admin.unsafe(`alter role "${database.ownerRole}" ${posture}`);
        const client = createDb(database.appUrl, { max: 2, searchPath: database.schema });
        try {
          await body(await organization(client), client);
        } finally {
          await client.close();
          await database.admin.unsafe(`alter role "${database.ownerRole}" nobypassrls`);
        }
      };
      const remove = async (client: DbClient, on: Organization) =>
        await deleteWorkspaceIfQuiescent(client.db, {
          accountId: on.accountId,
          workspaceId: on.workspaceId,
          ...authority(on),
        });

      for (const [state, prepare] of [
        ["queued", async () => {}],
        ["running", run],
        [
          "running behind an idle status",
          async (client: DbClient, on: Organization) => {
            await run(client, on);
            await settle(on);
          },
        ],
      ] as const)
        test(`waits for a member's private chat that is ${state}`, async () => {
          await inOrganization(async (on, client) => {
            await prepare(client, on);
            expect(await remove(client, on)).toEqual({ status: "active_sessions" });
            const kept = await database.admin`select 1 from sessions where id = ${on.chat}`;
            expect(kept).toHaveLength(1);
          });
        }, 60_000);

      test("deletes an idle private chat, its external schedule and the connections", async () => {
        await inOrganization(async (on, client) => {
          await settle(on);
          const [schedule, connection] = [crypto.randomUUID(), crypto.randomUUID()];
          await database.admin.begin(async (tx) => {
            await tx`set local session_replication_role = replica`;
            await tx`update session_turns set status = 'completed' where session_id = ${on.chat}`;
            await tx`insert into scheduled_tasks (name, schedule, temporal_schedule_id, agent_config,
                account_id, workspace_id, execution_digest, run_mode, reusable_session_id)
              values ('Report', '{}', ${schedule}, '{}', ${on.accountId}, ${on.workspaceId},
                ${"9".repeat(64)}, 'reusable_session', ${on.chat})`;
            await tx`insert into connections (id, account_id, workspace_id, provider_domain, kind,
                credential_encrypted, authority_scope, origin_workspace_id)
              values (${connection}, ${on.accountId}, ${on.workspaceId}, 'tools.example', 'api_key',
                'secret', 'workspace', ${on.workspaceId})`;
          });
          const deleted = await remove(client, on);
          if (deleted.status !== "deleted") throw new Error(deleted.status);
          expect(deleted.temporalScheduleCleanups.map((row) => row.temporalScheduleId)).toEqual([
            schedule,
          ]);
          const left = await database.admin`
            select 1 from sessions where id = ${on.chat}
            union all select 1 from workspaces where id = ${on.workspaceId}`;
          expect(left).toHaveLength(0);
          // The record of the removed connection still names the person, if there is one.
          const facts = await database.admin`select initiator from host_export_outbox
            where account_id = ${on.accountId} and event_type = 'connection.revoked'`;
          expect(facts.map((row) => row.initiator)).toEqual([
            actor === "a key" ? null : { kind: "subject", subjectId: on.owner },
          ]);
        });
      }, 60_000);

      test("records every stored file for removal, and leaves what isn't the workspace's", async () => {
        await inOrganization(async (on, client) => {
          await settle(on);
          const colleague = `user:${crypto.randomUUID()}`;
          const [other, site] = [crypto.randomUUID(), crypto.randomUUID()];
          const files: Record<string, string> = {};
          let objects: string[] = [];
          let siteFile = "";
          await database.admin`insert into workspaces (id, account_id, name)
            values (${other}, ${on.accountId}, 'Other')`;
          await database.admin.begin(async (tx) => {
            await tx`set local session_replication_role = replica`;
            await tx`update session_turns set status = 'completed' where session_id = ${on.chat}`;
            const fixture = { account: on.accountId, member: on.owner, colleague };
            objects = await insertStoredObjects(
              tx,
              { ...fixture, workspace: on.workspaceId },
              on.chat,
            );
            await insertStoredObjects(tx, { ...fixture, workspace: other }, crypto.randomUUID());
            await tx`insert into site_sql_databases
                (account_id, workspace_id, site_id, created_by, updated_by)
              values (${on.accountId}, ${on.workspaceId}, ${site}, 'user:a', 'user:a')`;
            siteFile = `site-data/${crypto.randomUUID()}`;
            await tx`insert into site_data_files (account_id, workspace_id, site_id, name,
                content_type, size_bytes, sha256, object_key, scope, owner_principal, created_by)
              values (${on.accountId}, ${on.workspaceId}, ${site}, 'a', 'text/plain', 0,
                ${"0".repeat(64)}, ${siteFile}, 'shared', 'user:a', 'user:a')`;
            const file = async (
              label: string,
              row: { workspace?: string; private?: boolean; chat?: string; status?: string },
            ) => {
              files[label] = `files/${label}/${crypto.randomUUID()}`;
              await tx`insert into files (account_id, workspace_id, filename, safe_filename,
                  content_type, size_bytes, bucket, object_key, owner_subject_id,
                  private_owner_subject_ids, read_through_session_id, status)
                values (${on.accountId}, ${row.workspace ?? on.workspaceId}, 'a', 'a', 'text/plain',
                  1, 'files-bucket', ${files[label]}, ${colleague},
                  ${row.private ? [colleague] : null}, ${row.chat ?? null}, ${row.status ?? "ready"})`;
            };
            await file("shared", {});
            await file("unfinished", { status: "pending_upload" });
            await file("behind a private chat", { chat: on.chat });
            await file("private", { private: true });
            await file("elsewhere", { workspace: other });
            // One object that two rows name is recorded once.
            await tx`insert into files (account_id, workspace_id, filename, safe_filename,
                content_type, size_bytes, bucket, object_key, status)
              values (${on.accountId}, ${on.workspaceId}, 'a', 'a', 'text/plain', 1,
                'same-bucket', ${objects[0]!}, 'ready')`;
          });

          const before = await database.admin`select object_key from
            opengeni_private.workspace_stored_objects_v1(${on.accountId}, ${on.workspaceId})`;
          expect(before.map((row) => row.object_key).sort()).toEqual(
            [...objects, siteFile, site].sort(),
          );
          const deleted = await remove(client, on);
          if (deleted.status !== "deleted") throw new Error(deleted.status);

          const recorded = await database.admin<
            { kind: string; key: string; bucket: string | null; mine: boolean }[]
          >`select kind, target_key as key, bucket, claim_id is not null as mine
            from workspace_deletion_cleanup_outbox where account_id = ${on.accountId}`;
          const keys = (rows: { key: string }[]) => rows.map((row) => row.key).sort();
          const gone = [files.shared!, files.unfinished!, files["behind a private chat"]!];
          expect(keys(recorded)).toEqual([...objects, siteFile, site, ...gone].sort());
          expect(keys(recorded.filter((row) => row.bucket === "files-bucket"))).toEqual(
            [...gone].sort(),
          );
          expect(keys(recorded.filter((row) => row.kind === "site_sql"))).toEqual([site]);
          // The request removes what it was given; the retry pass takes the rest.
          expect(keys(deleted.externalCleanups.map((row) => ({ key: row.targetKey })))).toEqual(
            keys(recorded.filter((row) => row.mine)),
          );
          expect(recorded.filter((row) => row.mine).length).toBeLessThan(recorded.length);
          const left = await database.admin`select object_key as key from files
            where account_id = ${on.accountId}`;
          expect(keys(left as unknown as { key: string }[])).toEqual(
            [files.private!, files.elsewhere!].sort(),
          );
          const open = await database.admin`
            select 1 from opengeni_private.maintenance_claim_capabilities
            union all select 1 from opengeni_private.organization_tenancy_inventory_capabilities
            union all select 1 from opengeni_private.google_drive_object_acl_runtime_capabilities`;
          expect(open).toHaveLength(0);
        });
      }, 60_000);

      test("records only the workspace it was asked for, and keeps the caller's scope", async () => {
        await inOrganization(async (on, client) => {
          const other = crypto.randomUUID();
          const key = `files/${other}`;
          await database.admin`insert into workspaces (id, account_id, name)
            values (${other}, ${on.accountId}, 'Other')`;
          await database.admin`insert into files (account_id, workspace_id, filename, safe_filename,
              content_type, size_bytes, bucket, object_key, status)
            values (${on.accountId}, ${other}, 'a', 'a', 'text/plain', 1, 'b', ${key}, 'ready')`;
          const settings = ["account_id", "workspace_id", "subject_id", "private_file_owner"];
          const scope = [on.accountId, other, on.owner, "scope-of-the-caller"];
          const record = (workspaceId: string) =>
            client.db.transaction(async (tx) => {
              for (const [index, name] of settings.entries())
                await tx.execute(
                  sql`select set_config(${`opengeni.${name}`}, ${scope[index]!}, true)`,
                );
              await tx.execute(sql`select opengeni_private.complete_workspace_temporal_connector_cleanups(
                ${on.accountId}::uuid, ${workspaceId}::uuid)`);
              const now = [];
              for (const name of settings) {
                const [row] = await rawRows<{ value: string }>(
                  tx as unknown as DbClient["db"],
                  sql`select current_setting(${`opengeni.${name}`}) as value`,
                );
                now.push(row!.value);
              }
              return now;
            });
          await expect(record(on.workspaceId)).rejects.toThrow();
          expect(await record(other)).toEqual(scope);
          const recorded = await database.admin`
            select workspace_id, target_key from workspace_deletion_cleanup_outbox
            where account_id = ${on.accountId}`;
          expect([...recorded]).toEqual([{ workspace_id: other, target_key: key }]);
        });
      }, 60_000);
    });
