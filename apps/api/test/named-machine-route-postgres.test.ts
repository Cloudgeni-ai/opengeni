// A browser or Desktop stays on the Connected Machine it was opened on. Its
// requests name that machine, so they reach it with the caller's own access
// wherever the caller's chat works now. Runs the real Channel-A route against
// the restricted runtime database, with an in-memory agent on every machine.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ControlRequest, ControlResponse } from "@opengeni/agent-proto";
import type { AccessGrant, Session } from "@opengeni/contracts";
import {
  acceptOrganizationInvitation,
  applySessionTurnSettlement,
  claimSessionWorkForAttempt,
  createDb,
  createOrganizationInvitation,
  createSession,
  type DbClient,
  ensureManagedAccessForUser,
  issueSelfUserResourceGrant,
  revokeSelfUserResourceGrant,
  setActiveSandbox,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
} from "@opengeni/db";
import { subjectFor } from "@opengeni/runtime";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  grantDeferredRuntimeAccess,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { wrongInteractionPlacementMessage } from "../src/routes/interaction-placement-message";
import { withChannelA } from "../src/sandbox/channel-a";
import type { ChannelAHandle, ChannelAOperation } from "../src/sandbox/channel-a/types";

let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;
let app: postgres.Sql;

const settings = testSettings({
  productAccessMode: "managed",
  sandboxBackend: "modal",
  sandboxOwnershipEnabled: true,
  sandboxSelfhostedEnabled: true,
  selfhostedRelayUrl: "wss://relay.example",
  publicBaseUrl: "https://app.example",
});

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("named-machine-route");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  await shared.admin.unsafe(`ALTER EXTENSION pgcrypto SET SCHEMA ${shared.schema}`);
  await grantDeferredRuntimeAccess(shared.admin);
  client = createDb(shared.appUrl, { max: 4, searchPath: shared.schema });
  app = postgres(shared.appUrl, {
    max: 2,
    prepare: false,
    connection: { search_path: shared.schema },
    onnotice: () => undefined,
  });
}, 900_000);

afterAll(async () => {
  await app?.end({ timeout: 1 }).catch(() => undefined);
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

type Machine = { enrollmentId: string; sandboxId: string };

async function fixture() {
  const ownerUser = `route-owner-${crypto.randomUUID()}`;
  const memberUser = `route-member-${crypto.randomUUID()}`;
  const owner = `user:${ownerUser}`;
  const member = `user:${memberUser}`;
  const access = await ensureManagedAccessForUser(client.db, {
    userId: ownerUser,
    email: `${ownerUser}@example.test`,
    name: "Machine owner",
  });
  await ensureManagedAccessForUser(client.db, {
    userId: memberUser,
    email: `${memberUser}@example.test`,
    name: "Workspace member",
  });
  const { accountId, workspaceId } = access.workspaceGrants.find(
    (value) => value.workspaceId === access.defaultWorkspaceId,
  )!;
  const invitation = await createOrganizationInvitation(client.db, {
    organizationId: accountId,
    actorSubjectId: owner,
    operationId: crypto.randomUUID(),
    targetSubjectId: member,
    targetEmail: `${memberUser}@example.test`,
    role: "member",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  await acceptOrganizationInvitation(client.db, {
    organizationId: accountId,
    actorSubjectId: member,
    operationId: crypto.randomUUID(),
    invitationId: invitation.id,
    expectedRevision: invitation.revision,
  });
  await shared.admin`insert into workspace_memberships(account_id, workspace_id, subject_id, role, permissions)
    values (${accountId}, ${workspaceId}, ${member}, 'member', '["sessions:read","sessions:create","sessions:control"]'::jsonb)`;
  await shared.admin`insert into session_tenancy_activations(account_id, activation_version, inventory_digest, parity_digest, activated_by)
    values (${accountId}, 1, ${"3".repeat(64)}, ${"4".repeat(64)}, 'named-machine-route-test')`;
  const bus = new MemoryEventBus();
  /** One of the owner's own ("Only me") machines, online. */
  const machine = async (name: string): Promise<Machine> => {
    const [row] = await app.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${accountId}, true),
        set_config('opengeni.workspace_id', ${workspaceId}, true),
        set_config('opengeni.subject_id', ${owner}, true)`;
      return await tx<Machine[]>`
        select enrollment_id as "enrollmentId", sandbox_id as "sandboxId"
        from finalize_scoped_enrollment(${accountId}::uuid, ${workspaceId}::uuid, 'user',
          ${`ed25519:${crypto.randomUUID()}`}, true, false, 'linux', 'x86_64', ${name}, false)`;
    });
    const connectionInstanceId = crypto.randomUUID();
    await shared.admin`update enrollments set connection_instance_id = ${connectionInstanceId},
      connection_generation = 1, connection_lease_expires_at = now() + interval '1 hour',
      last_seen_at = now(), workspace_root = '/srv/build' where id = ${row!.enrollmentId}`;
    bus.subscribeRequests(
      subjectFor(workspaceId, row!.enrollmentId, connectionInstanceId),
      async (payload) => {
        const request = ControlRequest.decode(payload);
        const nonce = request.op?.$case === "ping" ? request.op.ping.nonce : "";
        return ControlResponse.encode({
          requestId: request.requestId,
          result: {
            $case: "ping",
            ping: { nonce, agentMonotonicMs: "0", controlReplayTokens: [] },
          },
        }).finish();
      },
    );
    return row!;
  };
  return { accountId, workspaceId, owner, member, bus, machine };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function chat(f: Fixture, subjectId: string, sandboxBackend: "none" | "modal" = "none") {
  return await createSession(client.db, {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId },
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend,
  });
}

/** The person moves the chat, as the app's machine picker does. */
async function move(f: Fixture, session: Session, target: Machine) {
  const [row] = await shared.admin<{ active_epoch: number }[]>`
    select active_epoch from sessions where id = ${session.id}`;
  expect(
    await setActiveSandbox(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      sessionId: session.id,
      subjectId: f.owner,
      expectedEpoch: Number(row!.active_epoch),
      targetSandboxId: target.sandboxId,
    }),
  ).toMatchObject({ swapped: true });
}

/** The person sends a message and the agent starts on it. With `allow`, the
 * message lets this chat use the person's own machines, as the composer does. */
async function startTurn(
  f: Fixture,
  session: Session,
  subjectId: string,
  options: { allow: boolean },
) {
  const [authority] = await shared.admin`
    select authority_epoch from sessions where id = ${session.id}`;
  await withWorkspaceSubjectSessionActivityRls(client.db, f.workspaceId, subjectId, (db) =>
    db.transaction((tx) =>
      submitHumanPromptInTransaction(tx as unknown as typeof db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId: session.id,
        subjectId,
        actor: { type: "human", subjectId },
        operationKey: crypto.randomUUID(),
        delivery: "send",
        text: "continue",
        resources: [],
        reasoningEffortFallback: "medium",
        source: "user",
        ...(options.allow
          ? {
              personalResourceAttachment: {
                mode: "session" as const,
                expectedAuthorityEpoch: Number(authority!.authority_epoch),
                workspaceSharedAcknowledged: true,
                sharedOutputWarningVersion: 1 as const,
              },
            }
          : {}),
      }),
    ),
  );
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, f.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`turn was not claimed: ${claimed.reason}`);
  const grant: AccessGrant = {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    subjectId: "worker:test",
    principalKind: "agent_attempt",
    permissions: ["sessions:read", "sessions:control"],
    metadata: {
      sessionId: session.id,
      turnId: claimed.turn.id,
      attemptId,
      executionGeneration: claimed.turn.executionGeneration,
    },
  };
  const finish = async () => {
    await applySessionTurnSettlement(client.db, f.workspaceId, {
      sessionId: session.id,
      turnId: claimed.turn.id,
      triggerEventId: claimed.turn.triggerEventId,
      attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [],
    });
  };
  return { grant, finish };
}

/** Which machine a request reaches, as the agent (`grant`) or a person. */
async function reach(
  f: Fixture,
  session: Session,
  caller: AccessGrant | string,
  input: { named?: Machine; operation?: ChannelAOperation; during?: () => Promise<void> } = {},
): Promise<string | null> {
  return await withChannelA(
    { db: client.db, settings, bus: f.bus },
    {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      session,
      subjectId: typeof caller === "string" ? caller : caller.subjectId,
      ...(typeof caller === "string" ? {} : { grant: caller }),
      operation: input.operation ?? "browser.control",
      ...(input.named ? { machineSandboxId: input.named.sandboxId } : {}),
    },
    async (handle: ChannelAHandle) => {
      await handle.routingSession!.prime();
      await input.during?.();
      const resolved = await handle.routingSession!.prime();
      return resolved.sandboxId;
    },
  );
}

/** The owner lets every chat of theirs in this workspace use the machine. */
async function turnOn(f: Fixture, machine: Machine) {
  const [row] = await shared.admin`
    select authority_id from enrollments where id = ${machine.enrollmentId}`;
  return await issueSelfUserResourceGrant(client.db, {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    subjectId: f.owner,
    authorityId: row!.authority_id,
    resourceKind: "connected_machine",
    mode: "always",
    context: "workspace_shared",
    workspaceSharedAcknowledged: true,
  });
}

/** The owner turns the machine off in this workspace, where it starts on. */
async function turnOff(f: Fixture, machine: Machine) {
  const { grantId } = await turnOn(f, machine);
  await revokeSelfUserResourceGrant(client.db, {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    subjectId: f.owner,
    grantId,
  });
}

describe("a request that names its Connected Machine", () => {
  test("an agent keeps reaching a personal machine after its chat moved to another", async () => {
    const f = await fixture();
    const [first, second] = [await f.machine("First"), await f.machine("Second")];
    const session = await chat(f, f.owner);
    await move(f, session, first);
    // The chat is let onto the first machine, where a browser is opened.
    const opened = await startTurn(f, session, f.owner, { allow: true });
    expect(await reach(f, session, opened.grant)).toBe(first.sandboxId);
    await opened.finish();

    // A later turn runs on the second machine and was never admitted to the
    // first; the chat's own permission still reaches it.
    await move(f, session, second);
    const later = await startTurn(f, session, f.owner, { allow: true });
    expect(await reach(f, session, later.grant)).toBe(second.sandboxId);
    for (const operation of ["browser.control", "browser.end", "computer.control"] as const) {
      expect(await reach(f, session, later.grant, { named: first, operation })).toBe(
        first.sandboxId,
      );
    }
    // Reaching it does not move the chat.
    expect(await reach(f, session, later.grant)).toBe(second.sandboxId);
  }, 120_000);

  test("a move while the request runs does not redirect it", async () => {
    const f = await fixture();
    const [first, second] = [await f.machine("First"), await f.machine("Second")];
    const session = await chat(f, f.owner);
    await move(f, session, first);
    expect(
      await reach(f, session, f.owner, {
        named: first,
        during: async () => await move(f, session, second),
      }),
    ).toBe(first.sandboxId);
  }, 120_000);

  test("a chat that may not use a personal machine is told how to get there", async () => {
    const f = await fixture();
    const [first, second] = [await f.machine("First"), await f.machine("Second")];
    const session = await chat(f, f.owner);
    await move(f, session, first);
    await turnOff(f, second);
    const turn = await startTurn(f, session, f.owner, { allow: false });
    await expect(reach(f, session, turn.grant, { named: second })).rejects.toMatchObject({
      status: 422,
      message: wrongInteractionPlacementMessage(second.sandboxId),
    });
    // Turned on again, it is reached.
    await turnOn(f, second);
    expect(await reach(f, session, turn.grant, { named: second })).toBe(second.sandboxId);
  }, 120_000);

  test("turning a machine off refuses an agent that was already admitted to it", async () => {
    const f = await fixture();
    const machine = await f.machine("First");
    const session = await chat(f, f.owner);
    await move(f, session, machine);
    // Admitted because the machine is on here, not by its own permission.
    const turn = await startTurn(f, session, f.owner, { allow: false });
    expect(await reach(f, session, turn.grant, { named: machine })).toBe(machine.sandboxId);
    await turnOff(f, machine);
    await expect(reach(f, session, turn.grant, { named: machine })).rejects.toMatchObject({
      status: 422,
      message: wrongInteractionPlacementMessage(machine.sandboxId),
    });
    // The chat's own route is refused as well, without the database's error.
    const refusal = await reach(f, session, turn.grant).then(
      () => null,
      (error: unknown) => error as Error,
    );
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal!.message).not.toContain("Failed query");
  }, 120_000);

  test("another person, and an agent working for them, never reach it", async () => {
    const f = await fixture();
    const machine = await f.machine("First");
    const session = await chat(f, f.member, "modal");
    const turn = await startTurn(f, session, f.member, { allow: false });
    for (const caller of [f.member, turn.grant]) {
      await expect(reach(f, session, caller, { named: machine })).rejects.toMatchObject({
        status: 409,
        message: "The Connected Machine this runs on is no longer available here.",
      });
    }
  }, 120_000);

  test("a chat on its cloud box reaches the machine without starting that box", async () => {
    const f = await fixture();
    const machine = await f.machine("First");
    const session = await chat(f, f.owner, "modal");
    expect(await reach(f, session, f.owner, { named: machine })).toBe(machine.sandboxId);
    const [leases] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from sandbox_leases where workspace_id = ${f.workspaceId}`;
    expect(leases!.count).toBe(0);
  }, 120_000);
});
