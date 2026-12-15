// Messages, voice sync and session creates of external and linked actors read membership
// state under the organization's membership fence. They hold it shared, so
// they stay ordered against every membership change (lifecycle writers hold
// it exclusively) without making the organization's other requests queue
// behind them, and never upgrade a shared hold (no deadlock under load).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { SessionWorkflowClient } from "@opengeni/core";
import {
  activateSessionRealtimeConnectionInTransaction,
  beginExternalIdentityLink,
  beginSessionRealtimeInTransaction,
  bootstrapWorkspace,
  claimSessionRealtimeConnectionInTransaction,
  claimSessionWorkForAttempt,
  completeSessionRealtimeConnectionInTransaction,
  confirmExternalIdentityLink,
  createDb,
  createOrganizationApiKey,
  createWorkspace,
  ensureExternalIdentity,
  revokeExternalIdentityLink,
  setActiveSandbox,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectRls,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { OpenGeniEmbeddingClient } from "../../../packages/sdk/src/embedding-client";
import { createApp, type AppDependencies } from "../src/app";

let shared: SharedTestDatabase;
let db: DbClient;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("external-actor-membership-fence");
  if (!acquired) throw new Error("Membership fence tests require real PostgreSQL");
  shared = acquired;
  db = createDb(shared.appUrl, { max: 12 });
}, 180_000);

afterAll(async () => {
  await db?.close();
  await shared?.release();
}, 60_000);

const noop = async () => undefined;
// Well above a normal request here, well below a request queued behind a
// fence that is only released after this window.
const UNBLOCKED_MS = 5_000;

function service(token: string) {
  const app = createApp({
    db: db.db,
    bus: new MemoryEventBus(),
    settings: testSettings({
      databaseUrl: shared.appUrl,
      productAccessMode: "managed",
      sandboxBackend: "none",
    }),
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      requestSessionWorkflowWakeDispatch: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
    } as unknown as SessionWorkflowClient,
    managedAuth: null,
  } as unknown as AppDependencies);
  return new OpenGeniEmbeddingClient({
    baseUrl: "http://fixture",
    apiKey: token,
    fetch: async (input, init) => await app.fetch(new Request(input, init)),
  });
}

async function organizationKey(accountId: string, permissions: string[]) {
  const token = randomUUID();
  await createOrganizationApiKey(db.db, {
    accountId,
    name: "Membership fence fixture key",
    prefix: "test",
    keyHash: createHash("sha256").update(token).digest("hex"),
    permissions: permissions as never,
  });
  return token;
}

async function activateSessionTenancy(accountId: string) {
  await shared.admin`
    insert into session_tenancy_activations (
      account_id, activation_version, inventory_digest, parity_digest, activated_by
    ) values (${accountId}, 1, ${"1".repeat(64)}, ${"2".repeat(64)}, 'membership-fence-test')
    on conflict do nothing`;
}

/** Another holder of the organization's membership fence, on its own backend:
 * shared as a concurrent message, create or authentication holds it,
 * exclusive as a membership change does. */
async function holdMembershipFence(accountId: string, mode: "shared" | "exclusive") {
  const holder = await shared.admin.reserve();
  const key = `organization-membership:${accountId}`;
  if (mode === "shared") await holder`select pg_advisory_lock_shared(hashtextextended(${key}, 0))`;
  else await holder`select pg_advisory_lock(hashtextextended(${key}, 0))`;
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      await holder`select pg_advisory_unlock_all()`;
    } finally {
      holder.release();
    }
  };
}

async function settlesWithin<T>(work: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    work.then(
      (value) => ({ settled: true as const, value }),
      (error: unknown) => ({ settled: true as const, error }),
    ),
    new Promise<{ settled: false }>((resolve) => {
      timer = setTimeout(() => resolve({ settled: false }), ms);
    }),
  ]);
  clearTimeout(timer);
  return outcome;
}

async function externalFixture() {
  const [account] = await shared.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('Membership fence fixture') returning id`;
  const accountId = account!.id;
  const workspace = await createWorkspace(db.db, { accountId, name: "Shared workspace" });
  const token = await organizationKey(accountId, [
    "workspace:read",
    "members:manage",
    "sessions:read",
    "sessions:create",
    "sessions:control",
    "account:admin",
    "workspace:create",
  ]);
  const client = service(token);
  const source = "membership-fence:instance";
  const identity = await ensureExternalIdentity(db.db, {
    accountId,
    source,
    externalId: randomUUID(),
  });
  await client.addExternalWorkspaceMember(workspace.id, {
    identity: { externalId: identity.externalId, source },
    permissions: ["workspace:read", "sessions:read", "sessions:create", "sessions:control"],
    operationId: randomUUID(),
  });
  await activateSessionTenancy(accountId);
  return {
    accountId,
    workspaceId: workspace.id,
    subjectId: identity.subjectId,
    actor: client.asUser(identity.externalId, { source }),
  };
}

async function activateVoice(
  accountId: string,
  workspaceId: string,
  sessionId: string,
  subjectId: string,
) {
  const proof = { browserInstanceId: randomUUID(), ownerKey: `${randomUUID()}-${randomUUID()}` };
  return withWorkspaceSessionActivityRls(db.db, workspaceId, async (tx) => {
    const owner = { workspaceId, sessionId, ownerSubjectId: subjectId, ...proof };
    const { mode } = await beginSessionRealtimeInTransaction(tx, {
      ...owner,
      accountId,
      operationId: randomUUID(),
      model: "gpt-live-1-boulder-alpha",
    });
    const input = {
      ...owner,
      realtimeId: mode.id,
      expectedVersion: mode.version,
      operationId: randomUUID(),
      expectedConnectionEpoch: mode.connectionEpoch,
    };
    const { connection } = await claimSessionRealtimeConnectionInTransaction(tx, {
      ...input,
      rotate: false,
    });
    const active = { connectionId: connection.id, connectionEpoch: connection.connectionEpoch };
    await completeSessionRealtimeConnectionInTransaction(tx, {
      ...input,
      ...active,
      sdpAnswer: "v=0\r\na=answer:test\r\n",
    });
    await activateSessionRealtimeConnectionInTransaction(tx, { ...input, ...active });
    return { realtimeId: mode.id, request: { ...proof, expectedVersion: mode.version, ...active } };
  });
}

test("external voice sync can wait for a personal machine claim without blocking its owner check", async () => {
  const { accountId, workspaceId, subjectId, actor } = await externalFixture();
  const { id: sessionId, activeEpoch } = await actor.createSession(workspaceId, {
    initialMessage: "First turn",
    model: "scripted-model",
  });
  const [machine] = await withWorkspaceSubjectRls(db.db, workspaceId, subjectId, (tx) =>
    tx.execute<{ id: string }>(sql`
      select sandbox_id as id from finalize_scoped_enrollment(
        ${accountId}::uuid, ${workspaceId}::uuid, 'user', ${`fixture-${randomUUID()}`},
        true, false, 'linux', 'x86_64', 'Personal computer', false)`),
  );
  const attached = await setActiveSandbox(db.db, {
    accountId,
    workspaceId,
    subjectId,
    sessionId,
    targetSandboxId: machine!.id,
    expectedEpoch: activeEpoch,
  });
  expect(attached.swapped).toBe(true);
  const { realtimeId, request: connection } = await activateVoice(
    accountId,
    workspaceId,
    sessionId,
    subjectId,
  );
  const request = {
    ...connection,
    entries: [
      {
        operationId: randomUUID(),
        kind: "user_transcript" as const,
        text: "A voice message",
        payload: { turnId: randomUUID() },
      },
    ],
  };
  const sync = () => actor.syncSessionRealtimeLedger(workspaceId, sessionId, realtimeId, request);
  // Pause a claim at the session lock. Start sync on another connection and
  // wait for that specific lock edge before the claim admits the machine.
  const attemptId = randomUUID();
  const locked = Promise.withResolvers<void>();
  const claim = withWorkspaceSessionActivityRls(db.db, workspaceId, async (tx) => {
    const [holder] = await tx.execute<{ pid: number }>(sql`
      select pg_backend_pid() as pid from sessions where id = ${sessionId} for no key update`);
    locked.resolve();
    const deadline = Date.now() + UNBLOCKED_MS;
    for (;;) {
      const [waiter] =
        await shared.admin`select 1 from pg_stat_activity where datname = current_database()
        and ${holder!.pid} = any(pg_blocking_pids(pid))`;
      if (waiter) break;
      if (Date.now() > deadline) throw new Error("sync never reached the session lock");
      await Bun.sleep(20);
    }
    // Sync must still exclude a membership change while it waits for the session.
    const [writer] = await shared.admin`select pg_try_advisory_xact_lock(
      hashtextextended(${`organization-membership:${accountId}`}, 0)) as acquired`;
    expect(writer!.acquired).toBe(false);
    return claimSessionWorkForAttempt(tx, workspaceId, {
      sessionId,
      workflowId: `session-${sessionId}`,
      workflowRunId: randomUUID(),
      attemptId,
      dispatchId: randomUUID(),
      trigger: { kind: "next" },
    });
  });
  void claim.catch(locked.reject);
  const [claimed, synced] = await Promise.allSettled([claim, locked.promise.then(sync)]);
  if (claimed.status === "rejected") throw claimed.reason;
  if (synced.status === "rejected") throw synced.reason;
  expect(claimed.value.action).toBe("claimed");
  const result = synced.value;
  expect(result.accepted).toMatchObject([{ replay: false }]);
  expect((await sync()).accepted).toMatchObject([
    { replay: true, entry: { id: result.accepted[0]!.entry.id } },
  ]);
  expect(
    await shared.admin`select 1 from session_attempt_connected_machine_authorizations where attempt_id = ${attemptId}`,
  ).toHaveLength(1);
}, 60_000);

test("an external user's messages and creates proceed while other requests hold the membership fence", async () => {
  const f = await externalFixture();
  const session = await f.actor.createSession(f.workspaceId, {
    initialMessage: "Hello",
    model: "scripted-model",
  });
  const release = await holdMembershipFence(f.accountId, "shared");
  try {
    const sent = await settlesWithin(
      f.actor.sendMessage(f.workspaceId, session.id, "Still answered while others read"),
      UNBLOCKED_MS,
    );
    expect(sent).toMatchObject({ settled: true });
    expect("error" in sent ? sent.error : undefined).toBeUndefined();
    const created = await settlesWithin(
      f.actor.createSession(f.workspaceId, {
        initialMessage: "A new chat while others read",
        model: "scripted-model",
      }),
      UNBLOCKED_MS,
    );
    expect(created).toMatchObject({ settled: true });
    expect("error" in created ? created.error : undefined).toBeUndefined();
  } finally {
    await release();
  }
}, 60_000);

test("concurrent messages and creates of one organization all commit without deadlock", async () => {
  const f = await externalFixture();
  const sessions = await Promise.all(
    Array.from({ length: 6 }, () =>
      f.actor.createSession(f.workspaceId, { initialMessage: "Hello", model: "scripted-model" }),
    ),
  );
  const results = await Promise.allSettled([
    ...sessions.map((session, index) =>
      f.actor.sendMessage(f.workspaceId, session.id, `Concurrent message ${index}`),
    ),
    ...Array.from({ length: 3 }, (_, index) =>
      f.actor.createSession(f.workspaceId, {
        initialMessage: `Concurrent chat ${index}`,
        model: "scripted-model",
      }),
    ),
  ]);
  expect(results.filter((result) => result.status === "rejected")).toEqual([]);
}, 60_000);

test("a membership change still holds an external user's message back until it commits", async () => {
  const f = await externalFixture();
  const session = await f.actor.createSession(f.workspaceId, {
    initialMessage: "Hello",
    model: "scripted-model",
  });
  const release = await holdMembershipFence(f.accountId, "exclusive");
  try {
    const sending = f.actor.sendMessage(f.workspaceId, session.id, "Ordered after the change");
    expect((await settlesWithin(sending, 750)).settled).toBe(false);
    await release();
    await sending;
  } finally {
    await release();
  }
}, 60_000);

test("a linked user's requests proceed under a shared fence and a revoked link is still refused", async () => {
  const nativeSubjectId = `user:${randomUUID()}`;
  const access = await bootstrapWorkspace(db.db, {
    accountExternalSource: "test",
    accountExternalId: randomUUID(),
    accountName: "Linked membership fence",
    workspaceExternalSource: "test",
    workspaceExternalId: randomUUID(),
    workspaceName: "Linked membership fence",
    subjectId: nativeSubjectId,
  });
  const grant = access.workspaceGrants[0]!;
  await shared.admin`insert into organization_memberships
    (account_id, subject_id, role, status, personal_workspace_id, authorization_revision)
    values (${grant.accountId}, ${nativeSubjectId}, 'member', 'active', ${grant.workspaceId}, 1)`;
  await activateSessionTenancy(grant.accountId);
  const identity = await ensureExternalIdentity(db.db, {
    accountId: grant.accountId,
    externalId: `linked-${randomUUID()}`,
  });
  const pending = await beginExternalIdentityLink(db.db, identity, {
    permissions: ["workspace:admin"],
  });
  const link = await confirmExternalIdentityLink(db.db, {
    accountId: grant.accountId,
    linkId: pending.link.id,
    nativeSubjectId,
    request: {
      challenge: pending.challenge,
      expectedRevision: pending.link.revision,
      permissions: ["workspace:admin"],
    },
  });
  const token = await organizationKey(grant.accountId, ["workspace:admin"]);
  const actor = service(token).asLinkedUser(identity.externalId, {
    source: identity.source,
    linkId: link.id,
    expectedLinkRevision: link.revision,
  });
  const session = await actor.createSession(grant.workspaceId, {
    initialMessage: "Hello",
    model: "scripted-model",
  });

  const voice = await activateVoice(
    grant.accountId,
    grant.workspaceId,
    session.id,
    nativeSubjectId,
  );
  const delegate = () =>
    actor.syncSessionRealtimeLedger(grant.workspaceId, session.id, voice.realtimeId, {
      ...voice.request,
      providerStarted: { providerSessionId: voice.realtimeId },
      entries: [
        {
          operationId: randomUUID(),
          kind: "delegation_call",
          delegationItemId: randomUUID(),
          text: "A linked request",
        },
      ],
    });
  const release = await holdMembershipFence(grant.accountId, "shared");
  try {
    const sent = await settlesWithin(
      actor.sendMessage(grant.workspaceId, session.id, "Linked message while others read"),
      UNBLOCKED_MS,
    );
    expect(sent).toMatchObject({ settled: true });
    expect("error" in sent ? sent.error : undefined).toBeUndefined();
    const created = await settlesWithin(
      actor.createSession(grant.workspaceId, {
        initialMessage: "Linked chat while others read",
        model: "scripted-model",
      }),
      UNBLOCKED_MS,
    );
    expect(created).toMatchObject({ settled: true });
    expect("error" in created ? created.error : undefined).toBeUndefined();
    const delegated = await settlesWithin(delegate(), UNBLOCKED_MS);
    if (!delegated.settled)
      throw new Error("Voice delegation blocked behind a shared membership fence");
    if ("error" in delegated) throw delegated.error;
    const turnId = delegated.value.accepted[0]!.entry.turnId;
    expect(turnId).not.toBeNull();
    expect(
      await shared.admin`select link_id from external_link_turn_authorities where turn_id = ${turnId}`,
    ).toEqual([{ link_id: link.id }]);
  } finally {
    await release();
  }

  await revokeExternalIdentityLink(db.db, {
    accountId: grant.accountId,
    linkId: link.id,
    subjectId: identity.subjectId,
    expectedRevision: link.revision,
  });
  await expect(
    actor.sendMessage(grant.workspaceId, session.id, "After the link was revoked"),
  ).rejects.toMatchObject({ status: 403 });
  await expect(delegate()).rejects.toMatchObject({ status: 403 });
}, 60_000);
