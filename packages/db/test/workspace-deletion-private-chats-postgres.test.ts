// An organization administrator can delete a workspace that holds other
// members' private chats, which the administrator can't open. The deletion must
// still see them: it waits for their work and removes what they have outside
// PostgreSQL, like the deletion by a key that names no person.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireRestrictedRuntimeTestDatabase } from "@opengeni/testing/shared-pg";
import {
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  deleteWorkspaceIfQuiescent,
  initializeSessionStartAtomically,
  type DbClient,
} from "../src";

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
    });
