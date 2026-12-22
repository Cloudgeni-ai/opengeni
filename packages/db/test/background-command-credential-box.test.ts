import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { bootstrapWorkspace, createDb, createSession, type DbClient } from "../src";
import { sessionHasRunningBackgroundCommandOnBox } from "../src/session-background-commands/commands";

let shared: SharedTestDatabase;
let client: DbClient;
let accountId: string;
let workspaceId: string;
let sessionId: string;
let otherSessionId: string;
let sandboxGroupId: string;
let leaseId: string;
let workspaceGeneration = 0;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("background-command-credential-box");
  if (!acquired) throw new Error("Background command credential tests require PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 4 });
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "Background credentials",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "Background credentials",
    subjectId: `test-${suffix}`,
  });
  ({ accountId, workspaceId } = access.workspaceGrants[0]!);
  const create = async () =>
    await createSession(client.db, {
      accountId,
      workspaceId,
      initialMessage: "Background credentials",
      resources: [],
      metadata: {},
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
  const session = await create();
  sessionId = session.id;
  sandboxGroupId = session.sandboxGroupId;
  otherSessionId = (await create()).id;
  leaseId = crypto.randomUUID();
  await shared.admin`insert into sandbox_leases ${shared.admin({ id: leaseId, account_id: accountId, workspace_id: workspaceId, sandbox_group_id: sandboxGroupId, backend: "local", expires_at: new Date(Date.now() + 60_000) })}`;
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function seedCommand(
  options: {
    session?: string;
    epoch?: number;
    instance?: string;
    routeTargetId?: string | null;
  } = {},
) {
  const commandId = crypto.randomUUID();
  const admissionId = crypto.randomUUID();
  const actorId = crypto.randomUUID();
  const session = options.session ?? sessionId;
  const epoch = options.epoch ?? 3;
  const instance = options.instance ?? "box-a";
  await shared.admin`insert into sandbox_lease_holders ${shared.admin({ account_id: accountId, workspace_id: workspaceId, lease_id: leaseId, kind: "process", holder_id: `process:${commandId}`, subject_id: session })}`;
  await shared.admin`insert into sandbox_workspace_mutation_admissions ${shared.admin({ id: admissionId, account_id: accountId, workspace_id: workspaceId, lease_id: leaseId, sandbox_group_id: sandboxGroupId, session_id: session, actor_kind: "direct", actor_id: actorId, holder_kind: "direct", holder_id: `direct:${actorId}`, lease_epoch: epoch, provider_backend: "local", provider_instance_id: instance, route_kind: "active", route_epoch: 0, workspace_generation: ++workspaceGeneration, operation: "terminalExec", provider_outcome: "retained" })}`;
  await shared.admin.begin(async (tx) => {
    // A routed command names a machine row this fixture does not create.
    if (options.routeTargetId) await tx`set local session_replication_role = replica`;
    await tx`insert into sandbox_retained_processes ${tx({ id: commandId, account_id: accountId, workspace_id: workspaceId, session_id: session, lease_id: leaseId, sandbox_group_id: sandboxGroupId, parent_admission_id: admissionId, holder_id: `process:${commandId}`, owner_actor_kind: "direct", owner_actor_id: actorId, lease_epoch: epoch, provider_backend: "local", provider_instance_id: instance, route_kind: "active", route_epoch: 0, provider_session_id: workspaceGeneration, route_target_id: options.routeTargetId ?? null })}`;
  });
  await shared.admin`insert into session_background_commands ${shared.admin({ id: commandId, account_id: accountId, workspace_id: workspaceId, session_id: session, provider: "managed", state: "running", retained_process_id: commandId })}`;
  return commandId;
}

test("finds a running background command only on the session's exact home box", async () => {
  const box = {
    accountId,
    workspaceId,
    sessionId,
    sandboxGroupId,
    leaseEpoch: 3,
    providerInstanceId: "box-a",
  };
  expect(await sessionHasRunningBackgroundCommandOnBox(client.db, box)).toBe(false);

  // Another session's command, another epoch, another instance and a
  // command routed to another machine never count.
  await seedCommand({ session: otherSessionId });
  await seedCommand({ epoch: 2 });
  await seedCommand({ instance: "box-b" });
  await seedCommand({ routeTargetId: crypto.randomUUID() });
  expect(await sessionHasRunningBackgroundCommandOnBox(client.db, box)).toBe(false);

  const commandId = await seedCommand();
  expect(await sessionHasRunningBackgroundCommandOnBox(client.db, box)).toBe(true);
  // Another workspace's grant never sees it.
  expect(
    await sessionHasRunningBackgroundCommandOnBox(client.db, {
      ...box,
      workspaceId: crypto.randomUUID(),
    }),
  ).toBe(false);

  // Stopping is not running.
  await shared.admin`update session_background_commands set state='stopping', cancel_requested_at=now(), cancel_requested_by='test' where id=${commandId}`;
  expect(await sessionHasRunningBackgroundCommandOnBox(client.db, box)).toBe(false);
  await shared.admin`update session_background_commands set state='running', cancel_requested_at=null, cancel_requested_by=null where id=${commandId}`;
  expect(await sessionHasRunningBackgroundCommandOnBox(client.db, box)).toBe(true);

  // A session moved to another sandbox group no longer owns the box.
  const [row] = await shared.admin<{ sandbox_group_id: string }[]>`
    select sandbox_group_id from sessions where id=${sessionId}`;
  const original = row!.sandbox_group_id;
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set sandbox_group_id=${crypto.randomUUID()} where id=${sessionId}`;
  });
  expect(await sessionHasRunningBackgroundCommandOnBox(client.db, box)).toBe(false);
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set sandbox_group_id=${original} where id=${sessionId}`;
  });
  expect(await sessionHasRunningBackgroundCommandOnBox(client.db, box)).toBe(true);

  // Settled commands and processes end it.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sandbox_retained_processes set state='exited', exit_code=0, settled_at=now() where id=${commandId}`;
  });
  expect(await sessionHasRunningBackgroundCommandOnBox(client.db, box)).toBe(false);
});
