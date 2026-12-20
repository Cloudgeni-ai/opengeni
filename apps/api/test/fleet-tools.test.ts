// M7 — the FLEET service backing the fleet MCP tools (list/attach/swap/run_on/
// provision), driven against the REAL packages/db on a THROWAWAY postgres (mirrors
// enrollment-routes / sandbox-resume). The selfhosted control plane is an in-memory
// MemoryEventBus responder decoding ControlRequest -> ControlResponse (a stand-in
// for an enrolled agent over NATS), so liveness probes + run_on exercise the real
// SelfhostedSession path with zero broker.
//
// Proves:
//   - sandboxes_list: the session's Modal box + the enrolled machine, each with
//     liveness + an `active` marker.
//   - attach/swap: the epoch-fenced CAS flips active_sandbox_id + bumps active_epoch.
//   - heterogeneous swap (>=2 flips): Modal->machine->Modal->machine, single-active.
//   - single-active invariant: never two `active` entries at once.
//   - swap to an OFFLINE machine is rejected (liveness gate).
//   - run_on routes a one-off exec to a specific machine WITHOUT moving the pointer.
//   - provision: selfhosted -> enrollment instructions; modal -> a named record.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { testSettings } from "@opengeni/testing/settings";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { ControlRequest, ControlResponse, ExecResponse } from "@opengeni/agent-proto";
import {
  CONNECTED_COMMAND_CHILD_CLEANUP_NOTICE,
  machineAccessNeededMessage,
} from "@opengeni/contracts";
import type { OpStreamConnection } from "@opengeni/events";
import type { AccessGrant } from "@opengeni/contracts";
import {
  createDb,
  createEnrollment,
  createSandbox,
  createSession,
  getEnrollment,
  getLiveEnrollmentConnection,
  getSession,
  claimEnrollmentConnection,
  readActiveSandbox,
  setEnrollmentOpStreamState,
  type Database,
  type DbClient,
} from "@opengeni/db";
import {
  createMockSelfhostedOpStream,
  MockAgentResponder,
  subjectFor,
  type InMemoryOpStreamTransport,
} from "@opengeni/runtime";
import {
  listFleet,
  buildFleetContextForSession,
  preflightCreateTimeSandboxTarget,
  provisionSandbox,
  runOnSandbox,
  swapActiveSandbox,
  type FleetContext,
  type FleetServices,
} from "@opengeni/core";
import { withChannelA } from "../src/sandbox/channel-a";
import {
  machineSubjectForCaller,
  sessionFleetContextForCaller,
} from "../src/sandbox/agent-fleet-context";
import { listMachines } from "../src/sandbox/machines";

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;
const CONNECTION_INSTANCE_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const settings = testSettings({
  productAccessMode: "managed",
  sandboxSelfhostedEnabled: true,
  sandboxSelfhostedExecTimeoutMs: 30_000,
  selfhostedRelayUrl: "wss://relay.example",
  publicBaseUrl: "https://app.example",
});

/** A MemoryEventBus whose responder, registered on the machine's agent subject,
 *  answers request/reply control ops from an in-memory FS and runs exec through
 *  the resumable op-stream protocol — an in-process stand-in for a real enrolled
 *  agent over NATS. `online=false` registers NO responder (the subject 503s →
 *  offline). */
function busWithAgent(opts: {
  workspaceId: string;
  agentId: string;
  online: boolean;
  hostname?: string;
  backgroundChildrenStopped?: boolean;
}): MemoryEventBus {
  const bus = new MemoryEventBus();
  if (!opts.online) {
    return bus;
  }
  const responder = new MockAgentResponder({
    hostname: opts.hostname,
    ...(opts.backgroundChildrenStopped
      ? {
          exec: () =>
            ExecResponse.fromPartial({
              exitCode: 0,
              stdout: new TextEncoder().encode("done\n"),
              backgroundChildrenStopped: true,
            }),
        }
      : {}),
  });
  const stream = createMockSelfhostedOpStream({
    responder,
    workspaceId: opts.workspaceId,
    agentId: opts.agentId,
    connectionInstanceId: CONNECTION_INSTANCE_ID,
  });
  bus.subscribeRequests(
    subjectFor(opts.workspaceId, opts.agentId, CONNECTION_INSTANCE_ID),
    async (payload, subject) => {
      const req = ControlRequest.decode(payload);
      const res = await stream.controlRpc.request(subject, req, {
        timeoutMs: 0,
      });
      return ControlResponse.encode(res).finish();
    },
  );
  const opStreamConnection = opStreamConnectionFor(stream.transport);
  (
    bus as MemoryEventBus & { getOpStreamConnection: () => OpStreamConnection }
  ).getOpStreamConnection = () => opStreamConnection;
  return bus;
}

function opStreamConnectionFor(transport: InMemoryOpStreamTransport): OpStreamConnection {
  return {
    subscribe(subject) {
      const values: Array<{ data: Uint8Array }> = [];
      const readers: Array<(result: IteratorResult<{ data: Uint8Array }>) => void> = [];
      let done = false;
      let release: (() => void) | undefined;
      void transport
        .subscribe(subject, (data) => {
          const message = { data };
          const reader = readers.shift();
          if (reader) reader({ done: false, value: message });
          else values.push(message);
        })
        .then((subscription) => {
          if (done) subscription.unsubscribe();
          else release = subscription.unsubscribe;
        })
        .catch(() => {
          done = true;
          for (const reader of readers.splice(0)) {
            reader({ done: true, value: undefined });
          }
        });
      return {
        [Symbol.asyncIterator]() {
          return {
            next() {
              const value = values.shift();
              if (value) return Promise.resolve({ done: false as const, value });
              if (done)
                return Promise.resolve({
                  done: true as const,
                  value: undefined,
                });
              return new Promise<IteratorResult<{ data: Uint8Array }>>((resolve) =>
                readers.push(resolve),
              );
            },
          };
        },
        unsubscribe() {
          if (done) return;
          done = true;
          release?.();
          for (const reader of readers.splice(0)) {
            reader({ done: true, value: undefined });
          }
        },
      };
    },
    publish(subject, payload) {
      void transport.publish(subject, payload);
    },
    async flush() {},
  };
}

async function freshWorkspace(): Promise<{
  accountId: string;
  workspaceId: string;
}> {
  const [a] = await admin<
    { id: string }[]
  >`insert into managed_accounts (name) values ('acct') returning id`;
  const [w] = await admin<
    { id: string }[]
  >`insert into workspaces (account_id, name) values (${a!.id}, 'ws') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id) values (${w!.id}, ${a!.id})`;
  return { accountId: a!.id, workspaceId: w!.id };
}

/** Seed a session (Modal group box) + an enrolled selfhosted machine + its sandbox
 *  record, and return the fleet context for the session. */
async function seedFleet(
  opts: {
    online?: boolean;
    hostname?: string;
    sandboxBackend?: "modal" | "none" | "selfhosted";
    backgroundChildrenStopped?: boolean;
  } = {},
) {
  const { accountId, workspaceId } = await freshWorkspace();
  const session = await createSession(db, {
    accountId,
    workspaceId,
    initialMessage: "hi",
    resources: [],
    metadata: {},
    model: "gpt-test",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: opts.sandboxBackend ?? "modal",
  });
  const enrollment = await createEnrollment(db, {
    accountId,
    workspaceId,
    pubkey: `ed25519:${crypto.randomUUID()}`,
    exposure: "whole-machine",
    hasDisplay: true,
    allowScreenControl: true,
    os: "linux",
    arch: "x86_64",
  });
  const connection = await claimEnrollmentConnection(db, {
    workspaceId,
    enrollmentId: enrollment.id,
    credentialGeneration: enrollment.credentialGeneration,
    connectionInstanceId: CONNECTION_INSTANCE_ID,
    leaseMs: 60_000,
  });
  expect(connection.claimed).toBe(true);
  expect(
    (
      await setEnrollmentOpStreamState(db, {
        accountId,
        workspaceId,
        enrollmentId: enrollment.id,
        opStream: true,
        connectionInstanceId: CONNECTION_INSTANCE_ID,
      })
    ).updated,
  ).toBe(true);
  // Stamp lastSeenAt recent so a probe-miss would be "reconnecting", but our online
  // responder makes the probe succeed → online.
  await admin`
    update enrollments
    set last_seen_at = now(), workspace_root = '/home/user/project'
    where id = ${enrollment.id}
  `;
  const sandbox = await createSandbox(db, {
    accountId,
    workspaceId,
    kind: "selfhosted",
    name: "my-laptop",
    enrollmentId: enrollment.id,
  });
  const ctx: FleetContext = {
    accountId,
    workspaceId,
    sessionId: session.id,
    sessionBackend: opts.sandboxBackend ?? "modal",
    sessionGroupId: session.sandboxGroupId,
  };
  const services: FleetServices = {
    db,
    settings,
    bus: busWithAgent({
      workspaceId,
      agentId: enrollment.id,
      online: opts.online ?? true,
      hostname: opts.hostname,
      backgroundChildrenStopped: opts.backgroundChildrenStopped,
    }) as never,
  };
  return {
    ctx,
    services,
    session,
    enrollment,
    sandbox,
    accountId,
    workspaceId,
  };
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("fleet-tools");
  if (!shared) {
    available = false;
    // eslint-disable-next-line no-console
    console.warn("[fleet-tools] docker unavailable, skipping");
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  try {
    await client?.close();
  } catch {
    /* noop */
  }
  await shared?.release();
}, 180_000);

/** One person's online personal (Only me) machine, connected from an origin
 *  workspace, and a running agent attempt in a chat of theirs in another
 *  workspace. The chat has no per-chat permission until `allowThisChat`. */
async function seedPersonalMachineChat(sandboxBackend: "none" | "selfhosted") {
  const subjectId = `human:${crypto.randomUUID()}`;
  const [account] = await admin<Array<{ id: string }>>`
      insert into managed_accounts (name) values (${`cross-workspace-${crypto.randomUUID()}`})
      returning id
    `;
  const workspaces = await Promise.all(
    ["personal", "origin", "target"].map(async (name) => {
      const [workspace] = await admin<Array<{ id: string }>>`
          insert into workspaces (account_id, name) values (${account!.id}, ${name})
          returning id
        `;
      return workspace!;
    }),
  );
  const [personalWorkspace, originWorkspace, targetWorkspace] = workspaces;
  await admin`
      insert into workspace_inference_controls (workspace_id, account_id) values
        (${personalWorkspace!.id}, ${account!.id}),
        (${originWorkspace!.id}, ${account!.id}),
        (${targetWorkspace!.id}, ${account!.id})
    `;
  await admin`
      insert into organization_memberships (
        account_id, subject_id, status, personal_workspace_id, authorization_revision
      ) values (${account!.id}, ${subjectId}, 'active', ${personalWorkspace!.id}, 1)
    `;
  await admin`
      insert into workspace_memberships (account_id, workspace_id, subject_id) values
        (${account!.id}, ${originWorkspace!.id}, ${subjectId}),
        (${account!.id}, ${targetWorkspace!.id}, ${subjectId})
    `;
  const machine = await admin.begin(async (tx) => {
    await tx`select
        set_config('opengeni.account_id', ${account!.id}, true),
        set_config('opengeni.workspace_id', ${originWorkspace!.id}, true),
        set_config('opengeni.subject_id', ${subjectId}, true),
        set_config('opengeni.initiating_human_subject_id', ${subjectId}, true)`;
    const [row] = await tx<Array<{ enrollmentId: string; sandboxId: string }>>`
        select enrollment_id as "enrollmentId", sandbox_id as "sandboxId"
        from finalize_scoped_enrollment(
          ${account!.id}::uuid, ${originWorkspace!.id}::uuid, 'user',
          ${`ed25519:${crypto.randomUUID()}`}, true, true, 'linux', 'x86_64',
          'Personal laptop', false
        )
      `;
    return row!;
  });
  const connectionInstanceId = CONNECTION_INSTANCE_ID;
  const enrollment = await getEnrollment(db, originWorkspace!.id, machine.enrollmentId);
  expect(enrollment).not.toBeNull();
  expect(
    (
      await claimEnrollmentConnection(db, {
        workspaceId: originWorkspace!.id,
        enrollmentId: machine.enrollmentId,
        credentialGeneration: enrollment!.credentialGeneration,
        connectionInstanceId,
        leaseMs: 60_000,
      })
    ).claimed,
  ).toBe(true);
  expect(
    (
      await setEnrollmentOpStreamState(db, {
        accountId: account!.id,
        workspaceId: originWorkspace!.id,
        enrollmentId: machine.enrollmentId,
        opStream: true,
        connectionInstanceId,
      })
    ).updated,
  ).toBe(true);
  await admin`
      update enrollments
      set last_seen_at = now(), workspace_root = '/home/user/project'
      where id = ${machine.enrollmentId}
    `;
  const session = await createSession(db, {
    accountId: account!.id,
    workspaceId: targetWorkspace!.id,
    initialMessage: "use my personal laptop",
    resources: [],
    metadata: {},
    model: "gpt-test",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend,
    createdBy: { kind: "subject", subjectId },
    subjectId,
  });
  const [machineAuthority] = await admin<Array<{ id: string }>>`
      select id from organization_user_resource_authorities
      where account_id = ${account!.id} and resource_kind = 'connected_machine'
        and resource_id = ${machine.enrollmentId}
    `;
  const [sessionAuthority] = await admin<
    Array<{
      authorityEpoch: number;
      visibility: "user_private" | "workspace_shared";
    }>
  >`
      select authority_epoch as "authorityEpoch", visibility
      from sessions where id = ${session.id}
    `;
  const executionGeneration = 1;
  const [turn] = await admin<Array<{ id: string }>>`
      insert into session_turns (
        account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
        status, position, prompt, model, reasoning_effort, sandbox_backend,
        execution_generation, initiator_kind, initiator_subject_id,
        initiating_human_subject_id
      ) values (
        ${account!.id}, ${targetWorkspace!.id}, ${session.id}, gen_random_uuid(),
        ${`fleet-${crypto.randomUUID()}`}, 'running', 0, 'use personal machine',
        'gpt-test', 'medium', ${sandboxBackend}, ${executionGeneration}, 'subject', ${subjectId},
        ${subjectId}
      ) returning id
    `;
  const attemptId = crypto.randomUUID();
  await admin.begin(async (tx) => {
    await tx.unsafe("set local opengeni.session_inference_claim = '1'");
    await tx`
        update sessions set active_turn_id = ${turn!.id}, status = 'running'
        where id = ${session.id}
      `;
    await tx`
        update session_turns set active_attempt_id = ${attemptId}, status = 'running'
        where id = ${turn!.id}
      `;
    await tx`
        insert into session_turn_attempts (
          id, account_id, workspace_id, session_id, turn_id, execution_generation,
          state, temporal_workflow_id, temporal_workflow_run_id, temporal_activity_id,
          verified_control_revision, authority_epoch, authority_visibility,
          mcp_approval_policies, connector_action_policies
        ) values (
          ${attemptId}, ${account!.id}, ${targetWorkspace!.id}, ${session.id}, ${turn!.id},
          ${executionGeneration}, 'running', 'fleet-workflow', ${`run-${attemptId}`},
          ${`activity-${attemptId}`}, 0, ${sessionAuthority!.authorityEpoch},
          ${sessionAuthority!.visibility}, '{}'::jsonb, '[]'::jsonb
        )
      `;
  });
  const ctx: FleetContext = {
    accountId: account!.id,
    workspaceId: targetWorkspace!.id,
    subjectId,
    sessionId: session.id,
    sessionBackend: sandboxBackend,
    sessionGroupId: session.sandboxGroupId,
    attemptAuthority: {
      turnId: turn!.id,
      attemptId,
      executionGeneration,
      initiatingHumanSubjectId: subjectId,
    },
  };
  const services: FleetServices = {
    db,
    settings,
    bus: busWithAgent({
      workspaceId: originWorkspace!.id,
      agentId: machine.enrollmentId,
      online: true,
      hostname: "personal-cross-workspace",
    }) as never,
  };
  let chatGrantId: string | null = null;
  const asOwner = (tx: postgres.TransactionSql) => tx`select
          set_config('opengeni.account_id', ${account!.id}, true),
          set_config('opengeni.workspace_id', ${targetWorkspace!.id}, true),
          set_config('opengeni.subject_id', ${subjectId}, true)`;
  const allowThisChat = async (): Promise<void> => {
    await admin.begin(async (tx) => {
      await asOwner(tx);
      const [granted] = await tx<Array<{ grantId: string }>>`
          select grant_id as "grantId" from issue_self_user_resource_grant(
            ${account!.id}::uuid, ${machineAuthority!.id}::uuid,
            ${targetWorkspace!.id}::uuid, 'connected_machine.use', 'session',
            ${sessionAuthority!.visibility}, ${session.id}::uuid, true
          )
        `;
      chatGrantId = granted!.grantId;
    });
  };
  const revokeThisChat = async (): Promise<void> => {
    await admin.begin(async (tx) => {
      await asOwner(tx);
      await tx`
          select grant_id from revoke_self_user_resource_grant(
            ${account!.id}::uuid, ${targetWorkspace!.id}::uuid, ${chatGrantId}::uuid
          )
        `;
    });
  };
  return {
    accountId: account!.id,
    personalWorkspaceId: personalWorkspace!.id,
    targetWorkspaceId: targetWorkspace!.id,
    subjectId,
    machine,
    session,
    connectionInstanceId,
    ctx,
    services,
    allowThisChat,
    revokeThisChat,
  };
}

describe("M7 fleet service — list / attach / swap / run_on / provision", () => {
  test("command custody remains independent of a personal-machine human subject", async () => {
    if (!available) return;
    const { ctx } = await seedFleet();
    const commandAttempt = {
      turnId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
    };
    const built = await buildFleetContextForSession(
      { db },
      {
        accountId: ctx.accountId,
        workspaceId: ctx.workspaceId,
        sessionId: ctx.sessionId,
        commandAttempt,
      },
    );
    expect(built.commandAttempt).toEqual(commandAttempt);
    expect(built.subjectId).toBeUndefined();
    expect(built.attemptAuthority).toBeUndefined();
  });
  test("a personal Connected Machine remains operational from another authorized workspace", async () => {
    if (!available) return;
    const {
      accountId,
      targetWorkspaceId,
      subjectId,
      machine,
      connectionInstanceId,
      ctx,
      services,
      allowThisChat,
    } = await seedPersonalMachineChat("none");
    // Before the owner allows this chat, the agent's swap is a typed refusal
    // with a plain reason, never a raw database error, and the route is unchanged.
    const before = await readActiveSandbox(db, targetWorkspaceId, ctx.sessionId);
    const refused = await swapActiveSandbox(services, ctx, machine.sandboxId);
    expect(refused).toMatchObject({
      swapped: false,
      activeSandboxId: before?.activeSandboxId ?? null,
      activeEpoch: before?.activeEpoch ?? 0,
      code: "personal_machine_permission_required",
    });
    expect(refused.reason).toContain("its owner has not turned it on for agents in this workspace");
    expect(refused.reason).toContain("capability_authorization_request");
    expect(refused.reason).not.toContain("Failed query");
    const refusedRun = await runOnSandbox(services, ctx, machine.sandboxId, {
      kind: "exec",
      cmd: "hostname",
    });
    expect(refusedRun.ok).toBe(false);
    expect(refusedRun.reason).toContain(
      "its owner has not turned it on for agents in this workspace",
    );
    expect(refusedRun.code).toBe("personal_machine_permission_required");
    await allowThisChat();
    const withoutAttempt: FleetContext = {
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      subjectId: ctx.subjectId,
      sessionId: ctx.sessionId,
      sessionBackend: ctx.sessionBackend,
      sessionGroupId: ctx.sessionGroupId,
    };
    expect(
      (
        await runOnSandbox(services, withoutAttempt, machine.sandboxId, {
          kind: "exec",
          cmd: "hostname",
        })
      ).ok,
    ).toBe(false);
    // The owner's human move needs no agent attempt in the request: the click
    // consents to the running logical turn, while direct execution still does.
    expect((await swapActiveSandbox(services, withoutAttempt, machine.sandboxId)).swapped).toBe(
      false,
    );
    expect(
      (
        await swapActiveSandbox(
          services,
          { ...withoutAttempt, consentToCurrentTurn: true },
          machine.sandboxId,
        )
      ).swapped,
    ).toBe(true);

    expect(
      (
        await getLiveEnrollmentConnection(
          db,
          {
            accountId,
            workspaceId: targetWorkspaceId,
            subjectId,
          },
          machine.enrollmentId,
        )
      )?.connectionInstanceId,
    ).toBe(connectionInstanceId);
    const listed = await listFleet(services, ctx);
    expect(listed.sandboxes[0]?.liveness).toBe("online");
    expect(listed.sandboxes.map((sandbox) => sandbox.id)).toEqual([machine.sandboxId]);
    const swapped = await swapActiveSandbox(services, ctx, machine.sandboxId);
    expect(swapped).toMatchObject({
      swapped: true,
      activeSandboxId: machine.sandboxId,
    });
    // A swap within a turn tells the model the new root (its layout item follows next turn).
    expect(swapped.workspaceRoot).toEqual(expect.any(String));
    const executed = await runOnSandbox(services, ctx, machine.sandboxId, {
      kind: "exec",
      cmd: "hostname",
    });
    expect(executed).toMatchObject({
      ok: true,
      stdout: "personal-cross-workspace\n",
    });
  }, 60_000);

  test("a computer enrolled both as its owner's own and shared with the workspace is listed once", async () => {
    if (!available) return;
    const { accountId, targetWorkspaceId, machine, connectionInstanceId, ctx, services } =
      await seedPersonalMachineChat("none");
    // The same running agent also serves the computer shared with this workspace.
    const sharedEnrollment = await createEnrollment(db, {
      accountId,
      workspaceId: targetWorkspaceId,
      pubkey: `ed25519:${crypto.randomUUID()}`,
      exposure: "whole-machine",
      hasDisplay: true,
      allowScreenControl: true,
      os: "linux",
      arch: "x86_64",
    });
    expect(
      (
        await claimEnrollmentConnection(db, {
          workspaceId: targetWorkspaceId,
          enrollmentId: sharedEnrollment.id,
          credentialGeneration: sharedEnrollment.credentialGeneration,
          connectionInstanceId,
          leaseMs: 60_000,
        })
      ).claimed,
    ).toBe(true);
    await admin`update enrollments set last_seen_at = now() where id = ${sharedEnrollment.id}`;
    const sharedSandbox = await createSandbox(db, {
      accountId,
      workspaceId: targetWorkspaceId,
      kind: "selfhosted",
      name: "Personal laptop",
      enrollmentId: sharedEnrollment.id,
    });

    // The shared enrollment needs no per-chat permission from its owner, so the
    // chat sees that one.
    const listed = await listFleet(services, ctx);
    expect(listed.sandboxes.map((sandbox) => sandbox.id)).toEqual([sharedSandbox.id]);

    // A chat already on the personal enrollment keeps seeing the one it is on.
    await admin`
      update sessions
      set active_sandbox_id = ${machine.sandboxId}, active_epoch = active_epoch + 1
      where id = ${ctx.sessionId}
    `;
    const onPersonal = await listFleet(services, ctx);
    expect(onPersonal.sandboxes.map((sandbox) => sandbox.id)).toEqual([machine.sandboxId]);
    expect(onPersonal.sandboxes[0]?.active).toBe(true);

    // Different running agents are different computers, even with one name.
    await admin`
      update enrollments
      set connection_instance_id = ${crypto.randomUUID()}
      where id = ${sharedEnrollment.id}
    `;
    const separate = await listFleet(services, ctx);
    expect(separate.sandboxes.map((sandbox) => sandbox.id).sort()).toEqual(
      [machine.sandboxId, sharedSandbox.id].sort(),
    );
  }, 60_000);

  test("an agent's API requests reach the personal machine its chat may use, as its owner", async () => {
    if (!available) return;
    const {
      accountId,
      targetWorkspaceId,
      machine,
      session,
      ctx,
      services,
      allowThisChat,
      revokeThisChat,
    } = await seedPersonalMachineChat("selfhosted");
    await allowThisChat();
    expect((await swapActiveSandbox(services, ctx, machine.sandboxId)).swapped).toBe(true);
    const agentGrant: AccessGrant = {
      accountId,
      workspaceId: targetWorkspaceId,
      subjectId: `agent:${crypto.randomUUID()}`,
      permissions: ["sessions:read", "sessions:write"],
      principalKind: "agent_attempt",
      metadata: {
        sessionId: session.id,
        turnId: ctx.attemptAuthority!.turnId,
        attemptId: ctx.attemptAuthority!.attemptId,
        executionGeneration: ctx.attemptAuthority!.executionGeneration,
      },
    };
    const agentRequest = async () =>
      await withChannelA(
        { db, settings, bus: services.bus as never },
        {
          accountId,
          workspaceId: targetWorkspaceId,
          session: (await getSession(db, targetWorkspaceId, session.id))!,
          subjectId: agentGrant.subjectId,
          grant: agentGrant,
          operation: "terminal.exec",
        },
        async ({ service }) =>
          await service.terminalExec({
            command: "hostname",
            cwd: "",
            timeoutMs: 5_000,
            emitStream: false,
          }),
      );

    // The agent acts for the person who started its turn, never as itself, so
    // the owner's personal machine its chat may use is reachable.
    expect(JSON.stringify(await agentRequest())).toContain("personal-cross-workspace");

    // Without the chat's permission the same request is refused.
    await revokeThisChat();
    await expect(agentRequest()).rejects.toThrow();
  }, 60_000);

  test("an agent moving onto a machine whose approval ended this turn gets machine access needed, not a raw error", async () => {
    if (!available) return;
    const { targetWorkspaceId, machine, ctx, services, allowThisChat, revokeThisChat } =
      await seedPersonalMachineChat("none");
    await allowThisChat();
    expect((await swapActiveSandbox(services, ctx, machine.sandboxId)).swapped).toBe(true);
    // The owner withdraws this chat's approval while the turn runs. Admission
    // already holds this turn's authorization for the machine, so only the
    // check right before use can refuse the agent's next move onto it.
    await revokeThisChat();
    const before = await readActiveSandbox(db, targetWorkspaceId, ctx.sessionId);
    const refused = await swapActiveSandbox(services, ctx, machine.sandboxId);
    expect(refused).toMatchObject({
      swapped: false,
      activeSandboxId: before?.activeSandboxId ?? null,
      activeEpoch: before?.activeEpoch ?? 0,
      code: "machine_access_required",
    });
    expect(refused.reason).toStartWith(machineAccessNeededMessage("Personal laptop"));
    expect(refused.reason).not.toContain("Failed query");
    expect(refused.reason).not.toContain("no longer live");
    expect(await readActiveSandbox(db, targetWorkspaceId, ctx.sessionId)).toEqual(before);
    const refusedRun = await runOnSandbox(services, ctx, machine.sandboxId, {
      kind: "exec",
      cmd: "hostname",
    });
    expect(refusedRun).toMatchObject({ ok: false, code: "machine_access_required" });
    expect(refusedRun.reason).toStartWith(machineAccessNeededMessage("Personal laptop"));
  }, 60_000);

  // The interaction tools move the chat and list its machines through the
  // API with the agent's attempt token. Like sandbox_swap and sandboxes_list,
  // they act for the person who started the turn, so that person's Only me
  // machine is in reach (subject to this chat's permission), and never for the
  // agent's own token subject.
  test("an agent's API swap and machine list act for the person who started its turn", async () => {
    if (!available) return;
    const {
      accountId,
      targetWorkspaceId,
      subjectId,
      machine,
      session,
      ctx,
      services,
      allowThisChat,
    } = await seedPersonalMachineChat("none");
    const agentGrant: AccessGrant = {
      accountId,
      workspaceId: targetWorkspaceId,
      subjectId: `agent:${crypto.randomUUID()}`,
      permissions: ["sessions:read", "sessions:control"],
      principalKind: "agent_attempt",
      metadata: {
        sessionId: session.id,
        turnId: ctx.attemptAuthority!.turnId,
        attemptId: ctx.attemptAuthority!.attemptId,
        executionGeneration: ctx.attemptAuthority!.executionGeneration,
      },
    };
    expect(
      await machineSubjectForCaller({ db }, agentGrant, session.id, agentGrant.subjectId),
    ).toBe(subjectId);
    // Another chat's machines are not this attempt's to see as its person.
    expect(
      await machineSubjectForCaller({ db }, agentGrant, crypto.randomUUID(), agentGrant.subjectId),
    ).toBe(agentGrant.subjectId);

    const listedFor = async (listingSubjectId: string) =>
      (
        await listMachines(
          { db, settings },
          {
            accountId,
            workspaceId: targetWorkspaceId,
            subjectId: listingSubjectId,
            sessionId: session.id,
          },
        )
      ).machines.map((entry) => entry.sandboxId);
    expect(await listedFor(subjectId)).toContain(machine.sandboxId);

    const agentCtx = await sessionFleetContextForCaller(
      { db },
      agentGrant,
      session.id,
      agentGrant.subjectId,
    );
    expect(agentCtx.subjectId).toBe(subjectId);
    expect(agentCtx.attemptAuthority).toEqual(ctx.attemptAuthority);
    // Before the owner allows this chat, the move is the refusal that shows
    // them the card; afterwards it moves.
    expect(await swapActiveSandbox(services, agentCtx, machine.sandboxId)).toMatchObject({
      swapped: false,
      code: "personal_machine_permission_required",
    });
    await allowThisChat();
    expect(await swapActiveSandbox(services, agentCtx, machine.sandboxId)).toMatchObject({
      swapped: true,
      activeSandboxId: machine.sandboxId,
    });
  }, 60_000);

  test("an agent can end a browser or computer on its owner's personal machine without the chat's permission", async () => {
    if (!available) return;
    const {
      accountId,
      targetWorkspaceId,
      machine,
      session,
      ctx,
      services,
      allowThisChat,
      revokeThisChat,
    } = await seedPersonalMachineChat("selfhosted");
    await allowThisChat();
    expect((await swapActiveSandbox(services, ctx, machine.sandboxId)).swapped).toBe(true);
    // The chat that opened the browser has lost its per-chat permission (it
    // went idle, or another chat is cleaning up after it).
    await revokeThisChat();
    const agentGrant: AccessGrant = {
      accountId,
      workspaceId: targetWorkspaceId,
      subjectId: `agent:${crypto.randomUUID()}`,
      permissions: ["sessions:read", "sessions:write"],
      principalKind: "agent_attempt",
      metadata: {
        sessionId: session.id,
        turnId: ctx.attemptAuthority!.turnId,
        attemptId: ctx.attemptAuthority!.attemptId,
        executionGeneration: ctx.attemptAuthority!.executionGeneration,
      },
    };
    const agentRequest = async (operation: "browser.end" | "computer.end" | "browser.action") =>
      await withChannelA(
        { db, settings, bus: services.bus as never },
        {
          accountId,
          workspaceId: targetWorkspaceId,
          session: (await getSession(db, targetWorkspaceId, session.id))!,
          subjectId: agentGrant.subjectId,
          grant: agentGrant,
          operation,
        },
        async ({ service }) =>
          await service.terminalExec({
            command: "hostname",
            cwd: "",
            timeoutMs: 5_000,
            emitStream: false,
          }),
      );

    // Ending only stops what Opengeni already started there, so it still
    // reaches the owner's machine.
    expect(JSON.stringify(await agentRequest("browser.end"))).toContain("personal-cross-workspace");
    expect(JSON.stringify(await agentRequest("computer.end"))).toContain(
      "personal-cross-workspace",
    );
    // Anything else still needs the chat's permission.
    await expect(agentRequest("browser.action")).rejects.toThrow();
  }, 60_000);

  test("a backend:none session lists and attaches an owned Connected Machine without inventing a home box", async () => {
    if (!available) return;
    const { ctx, services, sandbox } = await seedFleet({
      sandboxBackend: "none",
    });

    const before = await listFleet(services, ctx);
    expect(before.activeSandboxId).toBeNull();
    expect(before.sandboxes).toHaveLength(1);
    expect(before.sandboxes[0]?.id).toBe(sandbox.id);
    expect(before.sandboxes[0]?.active).toBe(false);

    const attached = await swapActiveSandbox(services, ctx, sandbox.id);
    expect(attached.swapped).toBe(true);
    expect(attached.activeSandboxId).toBe(sandbox.id);

    const noHome = await swapActiveSandbox(services, ctx, "session");
    expect(noHome.swapped).toBe(false);
    expect(noHome.code).toBe("unsupported_backend_context");
    // Staying on the machine is the answer, not a sandbox that does not exist.
    expect(noHome.reason).toBe(
      "This session has no managed sandbox of its own, so there is nothing to swap back to. Keep working on the current machine, or swap to another machine's sandboxes_list id.",
    );
    expect((await readActiveSandbox(db, ctx.workspaceId, ctx.sessionId))?.activeSandboxId).toBe(
      sandbox.id,
    );
  }, 60_000);

  test("a machine-home session without a managed sandbox stays on its machine instead of swapping back", async () => {
    if (!available) return;
    const { ctx, services, sandbox } = await seedFleet({ sandboxBackend: "selfhosted" });
    const machineOnly = {
      ...services,
      settings: testSettings({ ...services.settings, sandboxBackend: "selfhosted" }),
    };
    expect((await swapActiveSandbox(machineOnly, ctx, sandbox.id)).swapped).toBe(true);
    for (const target of ["session", "default"]) {
      const back = await swapActiveSandbox(machineOnly, ctx, target);
      expect(back).toMatchObject({ swapped: false, code: "unsupported_backend_context" });
      expect(back.reason).toBe(
        "This deployment has no managed session sandbox, so there is nothing to swap back to. Keep working on the current machine, or swap to another machine's sandboxes_list id.",
      );
    }
    expect((await readActiveSandbox(db, ctx.workspaceId, ctx.sessionId))?.activeSandboxId).toBe(
      sandbox.id,
    );
  }, 60_000);

  test("a machine-home session exposes and switches to the deployment-managed group", async () => {
    if (!available) return;
    const { ctx, services, session, sandbox } = await seedFleet({
      sandboxBackend: "selfhosted",
    });
    const managedServices = {
      ...services,
      settings: testSettings({ ...services.settings, sandboxBackend: "modal" }),
    };
    const attached = await swapActiveSandbox(managedServices, ctx, sandbox.id);
    expect(attached).toMatchObject({
      swapped: true,
      activeSandboxId: sandbox.id,
    });

    const listed = await listFleet(managedServices, ctx);
    const group = listed.sandboxes.find((entry) => entry.isSessionGroup);
    expect(group).toMatchObject({
      id: session.sandboxGroupId,
      kind: "modal",
      active: false,
      operationAvailability: "wakeable",
    });

    let readinessChecks = 0;
    let releases = 0;
    const switched = await swapActiveSandbox(
      {
        ...managedServices,
        ensureSessionGroupReady: async () => {
          readinessChecks += 1;
          return {
            release: async () => {
              releases += 1;
            },
          };
        },
      },
      ctx,
      "session",
    );
    expect(switched).toMatchObject({
      swapped: true,
      activeSandboxId: null,
      workspaceRoot: "/workspace",
    });
    expect(readinessChecks).toBe(1);
    expect(releases).toBe(1);
    expect(await readActiveSandbox(db, ctx.workspaceId, ctx.sessionId)).toMatchObject({
      activeSandboxId: null,
    });
  }, 60_000);

  test("sandboxes_list: the session Modal box + the enrolled machine, each with liveness + active marker", async () => {
    if (!available) return;
    const { ctx, services, session, sandbox } = await seedFleet({
      hostname: "vm-list",
    });
    const result = await listFleet(services, ctx);

    // Default pointer (null) → the group box is active.
    expect(result.activeSandboxId).toBeNull();
    expect(result.sandboxes.length).toBe(2);

    const group = result.sandboxes.find((s) => s.isSessionGroup)!;
    expect(group.id).toBe(session.sandboxGroupId);
    expect(group.kind).toBe("modal");
    expect(group.active).toBe(true);
    // A session row without a materialized/verified provider is not online.
    expect(group.liveness).toBe("offline");
    expect(group.attachable).toBe(false);
    expect(group.operationAvailability).toBe("wakeable");
    expect(group.providerStatus).toBe("not_created");
    expect(group.leaseLiveness).toBeNull();
    expect(group.routeStatus).toBe("attached");
    expect(group.workspaceStatus).toBe("unknown");

    const machine = result.sandboxes.find((s) => !s.isSessionGroup)!;
    expect(machine.id).toBe(sandbox.id);
    expect(machine.kind).toBe("selfhosted");
    expect(machine.active).toBe(false);
    expect(machine.liveness).toBe("online"); // the in-memory agent answered the ping
    expect(machine.consented).toBe(true);
    expect(machine.hasDisplay).toBe(true);
    expect(machine.attachable).toBe(true);
    expect(machine.operationAvailability).toBe("ready");

    // Single-active invariant: exactly ONE active entry.
    expect(result.sandboxes.filter((s) => s.active).length).toBe(1);
  }, 60_000);

  test("a holderless draining Modal home is explicitly wakeable, not unavailable", async () => {
    if (!available) return;
    const { ctx, services, accountId, workspaceId } = await seedFleet();
    await admin`
      insert into sandbox_leases (
        account_id,
        workspace_id,
        sandbox_group_id,
        liveness,
        instance_id,
        backend,
        lease_epoch,
        workspace_generation,
        archive_generation,
        resume_state,
        expires_at
      ) values (
        ${accountId},
        ${workspaceId},
        ${ctx.sessionGroupId},
        'draining',
        'sb-idle-home',
        'modal',
        7,
        12,
        12,
        ${admin.json({
          opengeniRecovery: {
            provider: {
              status: "exists",
              instanceId: "sb-idle-home",
              observedAt: "2026-08-05T16:30:00.000Z",
            },
            archive: { status: "none", current: null, previous: null },
            restore: {
              status: "not_required",
              rematerializationId: null,
              selectedRevision: null,
              startedAt: null,
              completedAt: null,
            },
            workspace: {
              status: "ready",
              verifiedRevision: "idle-home-ready",
              verifiedAt: "2026-08-05T16:30:00.000Z",
            },
          },
        })}::jsonb,
        now() + interval '15 minutes'
      )
    `;

    const result = await listFleet(services, ctx);
    const group = result.sandboxes.find((sandbox) => sandbox.isSessionGroup)!;
    expect(group.liveness).toBe("offline");
    expect(group.leaseLiveness).toBe("draining");
    expect(group.attachable).toBe(false);
    expect(group.operationAvailability).toBe("wakeable");
    expect(group.providerStatus).toBe("exists");
    expect(group.workspaceStatus).toBe("ready");
  }, 60_000);

  test("a warm compute home whose host is handing it off is recovering, not ready, until that ends", async () => {
    if (!available) return;
    const { ctx, services, accountId, workspaceId } = await seedFleet();
    const ready = {
      opengeniRecovery: {
        provider: {
          status: "exists",
          instanceId: "compute-home",
          observedAt: "2026-11-06T01:00:00.000Z",
        },
        archive: { status: "none", current: null, previous: null },
        restore: {
          status: "not_required",
          rematerializationId: null,
          selectedRevision: null,
          startedAt: null,
          completedAt: null,
        },
        workspace: {
          status: "ready",
          verifiedRevision: "compute-home-ready",
          verifiedAt: "2026-11-06T01:00:00.000Z",
        },
      },
    };
    await admin`
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, instance_id, backend,
        lease_epoch, workspace_generation, archive_generation, resume_state, expires_at,
        compute_asleep_since, compute_handing_off_since
      ) values (
        ${accountId}, ${workspaceId}, ${ctx.sessionGroupId}, 'warm', 'compute-home', 'compute',
        3, 5, 5, ${admin.json(ready)}::jsonb, now() + interval '15 minutes',
        now(), now()
      )
    `;
    const group = async () =>
      (await listFleet(services, ctx)).sandboxes.find((sandbox) => sandbox.isSessionGroup)!;
    const busy = await group();
    expect(busy.operationAvailability).toBe("recovering");
    expect(busy.liveness).toBe("reconnecting");
    expect(busy.attachable).toBe(false);
    expect(busy.hostBusy).toBe("handing_off");
    expect(busy.leaseLiveness).toBe("warm");

    // A report older than a hand-off may refuse wakes counts for nothing.
    await admin`
      update sandbox_leases set compute_handing_off_since = now() - interval '10 minutes'
      where workspace_id = ${workspaceId} and sandbox_group_id = ${ctx.sessionGroupId}`;
    const settled = await group();
    expect(settled.operationAvailability).toBe("ready");
    expect(settled.liveness).toBe("online");
    expect(settled.hostBusy).toBeUndefined();
  }, 60_000);

  test("attach/swap: the epoch-fenced CAS flips active_sandbox_id + bumps active_epoch", async () => {
    if (!available) return;
    const { ctx, services, sandbox } = await seedFleet();

    const before = (await readActiveSandbox(db, ctx.workspaceId, ctx.sessionId))!;
    expect(before.activeSandboxId).toBeNull();

    const swap = await swapActiveSandbox(services, ctx, sandbox.id);
    expect(swap.swapped).toBe(true);
    expect(swap.activeSandboxId).toBe(sandbox.id);
    expect(swap.activeEpoch).toBe(before.activeEpoch + 1);
    expect((await readActiveSandbox(db, ctx.workspaceId, ctx.sessionId))?.workingDir).toBe(
      "/home/user/project",
    );

    // The pointer is persisted; a list now marks the machine active (single-active).
    const list = await listFleet(services, ctx);
    expect(list.activeSandboxId).toBe(sandbox.id);
    expect(list.sandboxes.find((s) => s.id === sandbox.id)!.active).toBe(true);
    expect(list.sandboxes.filter((s) => s.active).length).toBe(1);

    // Swap back to the session's own box (target "session" → null pointer).
    const back = await swapActiveSandbox(services, ctx, "session");
    expect(back.swapped).toBe(true);
    expect(back.activeSandboxId).toBeNull();
    expect(back.activeEpoch).toBe(swap.activeEpoch + 1);
  }, 60_000);

  test("machine cwd is stored as an effective absolute root and reset on a fresh attach", async () => {
    if (!available) return;
    const { ctx, services, sandbox } = await seedFleet();

    const configured = await swapActiveSandbox(services, ctx, sandbox.id, "packages/runtime");
    expect(configured.swapped).toBe(true);
    expect((await readActiveSandbox(db, ctx.workspaceId, ctx.sessionId))?.workingDir).toBe(
      "/home/user/project/packages/runtime",
    );

    expect((await swapActiveSandbox(services, ctx, "session")).swapped).toBe(true);
    expect((await swapActiveSandbox(services, ctx, sandbox.id)).swapped).toBe(true);
    expect((await readActiveSandbox(db, ctx.workspaceId, ctx.sessionId))?.workingDir).toBe(
      "/home/user/project",
    );
  }, 60_000);

  test("ambiguous tilde cwd is rejected before the route pointer changes", async () => {
    if (!available) return;
    const { ctx, services, sandbox } = await seedFleet();
    const before = await readActiveSandbox(db, ctx.workspaceId, ctx.sessionId);

    const rejected = await swapActiveSandbox(services, ctx, sandbox.id, "~/project");
    expect(rejected).toMatchObject({
      swapped: false,
      code: "invalid_working_directory",
      activeSandboxId: before?.activeSandboxId ?? null,
      activeEpoch: before?.activeEpoch ?? 0,
    });
    expect(await readActiveSandbox(db, ctx.workspaceId, ctx.sessionId)).toEqual(before);
  }, 60_000);

  test("same-target attach is a readiness repair that advances the route epoch or fails typed", async () => {
    if (!available) return;
    const { ctx, services } = await seedFleet();
    const before = (await readActiveSandbox(db, ctx.workspaceId, ctx.sessionId))!;
    let readinessChecks = 0;
    let releases = 0;
    let pointerObservedAtRelease: Awaited<ReturnType<typeof readActiveSandbox>> = null;
    const repaired = await swapActiveSandbox(
      {
        ...services,
        ensureSessionGroupReady: async () => {
          readinessChecks += 1;
          return {
            release: async () => {
              pointerObservedAtRelease = await readActiveSandbox(
                db,
                ctx.workspaceId,
                ctx.sessionId,
              );
              releases += 1;
            },
          };
        },
      },
      ctx,
      "session",
    );
    expect(repaired.swapped).toBe(true);
    expect(repaired.activeSandboxId).toBeNull();
    expect(repaired.activeEpoch).toBe(before.activeEpoch + 1);
    expect(readinessChecks).toBe(1);
    expect(releases).toBe(1);
    expect(pointerObservedAtRelease?.activeEpoch).toBe(repaired.activeEpoch);

    const rejectedBefore = (await readActiveSandbox(db, ctx.workspaceId, ctx.sessionId))!;
    const rejected = await swapActiveSandbox(
      {
        ...services,
        ensureSessionGroupReady: async () => {
          throw new Error("restore is still verifying");
        },
      },
      ctx,
      "session",
    );
    expect(rejected.swapped).toBe(false);
    expect(rejected.code).toBe("recovery_in_progress");
    expect(rejected.activeEpoch).toBe(rejectedBefore.activeEpoch);

    let failedRelease = 0;
    const failed = await swapActiveSandbox(
      {
        ...services,
        ensureSessionGroupReady: async () => ({
          release: async () => {
            failedRelease += 1;
          },
        }),
      },
      { ...ctx, accountId: crypto.randomUUID() },
      "session",
    );
    expect(failed.swapped).toBe(false);
    expect(failed.code).toBe("stale_pointer");
    expect(failedRelease).toBe(1);
  }, 60_000);

  test("heterogeneous swap (>=2 flips): Modal->machine->Modal->machine, single-active each time", async () => {
    if (!available) return;
    const { ctx, services, sandbox } = await seedFleet();

    const epochs: number[] = [];
    // Flip 1: -> machine.
    let r = await swapActiveSandbox(services, ctx, sandbox.id);
    expect(r.activeSandboxId).toBe(sandbox.id);
    epochs.push(r.activeEpoch);
    // Flip 2: -> session box.
    r = await swapActiveSandbox(services, ctx, "session");
    expect(r.activeSandboxId).toBeNull();
    epochs.push(r.activeEpoch);
    // Flip 3: -> machine again.
    r = await swapActiveSandbox(services, ctx, sandbox.id);
    expect(r.activeSandboxId).toBe(sandbox.id);
    epochs.push(r.activeEpoch);

    // Each flip bumped the epoch monotonically (the fence advanced every time).
    expect(epochs).toEqual([1, 2, 3]);

    // After the flips the machine is the single active entry.
    const list = await listFleet(services, ctx);
    expect(list.sandboxes.filter((s) => s.active).length).toBe(1);
    expect(list.sandboxes.find((s) => s.id === sandbox.id)!.active).toBe(true);
  }, 60_000);

  test("swap to an OFFLINE machine is rejected (liveness gate), pointer unchanged", async () => {
    if (!available) return;
    // Seed with NO responder → the machine probes offline.
    const { ctx, services, sandbox } = await seedFleet({ online: false });
    const r = await swapActiveSandbox(services, ctx, sandbox.id);
    expect(r.swapped).toBe(false);
    expect(r.reason).toMatch(/offline|non-online/i);
    // The pointer never moved.
    const pointer = (await readActiveSandbox(db, ctx.workspaceId, ctx.sessionId))!;
    expect(pointer.activeSandboxId).toBeNull();
  }, 60_000);

  test("run_on: a one-off exec routes to a specific machine WITHOUT moving the active pointer", async () => {
    if (!available) return;
    const { ctx, services, sandbox } = await seedFleet({
      hostname: "runon-vm",
    });
    const before = (await readActiveSandbox(db, ctx.workspaceId, ctx.sessionId))!;

    const exec = await runOnSandbox(services, ctx, sandbox.id, {
      kind: "exec",
      cmd: "echo $HOSTNAME",
    });
    expect(exec.ok).toBe(true);
    expect(exec.stdout?.trim()).toBe("runon-vm");
    expect(exec.exitCode).toBe(0);
    expect(exec.timedOut).toBe(false);
    expect(exec.notice).toBeUndefined();
    expect(exec.deadlineMs).toBe(settings.sandboxSelfhostedExecTimeoutMs);

    // The active pointer is UNCHANGED (run_on is a side-channel, not a swap).
    const after = (await readActiveSandbox(db, ctx.workspaceId, ctx.sessionId))!;
    expect(after.activeSandboxId).toBe(before.activeSandboxId);
    expect(after.activeEpoch).toBe(before.activeEpoch);

    // run_on write -> read round-trips on the machine.
    const wrote = await runOnSandbox(services, ctx, sandbox.id, {
      kind: "write",
      path: "/tmp/marker",
      content: "hello",
    });
    expect(wrote.ok).toBe(true);
    const read = await runOnSandbox(services, ctx, sandbox.id, {
      kind: "read",
      path: "/tmp/marker",
    });
    expect(read.ok).toBe(true);
    expect(read.content).toBe("hello");
  }, 60_000);

  test("run_on a modal/group target is rejected (run_on is for non-active enrolled machines)", async () => {
    if (!available) return;
    const { ctx, services } = await seedFleet();
    // The group id is not a first-class sandbox row → not found as a run_on target.
    const r = await runOnSandbox(services, ctx, ctx.sessionGroupId, {
      kind: "exec",
      cmd: "true",
    });

    expect(r.ok).toBe(false);
  }, 60_000);

  test("run_on appends positive cleanup evidence without contaminating command output", async () => {
    if (!available) return;
    const { ctx, services, sandbox } = await seedFleet({ backgroundChildrenStopped: true });
    const result = await runOnSandbox(services, ctx, sandbox.id, {
      kind: "exec",
      cmd: "sleep 60 & printf done",
    });
    expect(result.stdout).toBe("done\n");
    expect(result.stderr).toBe("");
    expect(result.notice).toBe(CONNECTED_COMMAND_CHILD_CLEANUP_NOTICE);
  }, 60_000);

  test("provision: selfhosted -> enrollment instructions; modal -> a named record", async () => {
    if (!available) return;
    const { ctx, services } = await seedFleet();

    const self = await provisionSandbox(services, ctx, { kind: "selfhosted" });
    expect(self.kind).toBe("selfhosted");
    if (self.kind === "selfhosted") {
      expect(self.installCommandUnix).toBe(
        `curl -fsSL ${settings.publicBaseUrl}/install.sh | ` +
          `OPENGENI_API_URL=${settings.publicBaseUrl} ` +
          `OPENGENI_WORKSPACE_ID=${ctx.workspaceId} sh`,
      );
      expect(self.installCommandWindows).toBe(
        `$env:OPENGENI_API_URL='${settings.publicBaseUrl}'; ` +
          `$env:OPENGENI_WORKSPACE_ID='${ctx.workspaceId}'; ` +
          `irm ${settings.publicBaseUrl}/install.ps1 | iex`,
      );
      expect(self.instructions).toContain("do not run a second bare `connect`");
      expect(self.verificationUri).toBe(`${settings.publicBaseUrl}/device`);
    }

    // No public base URL: refuse, never the hosted service's address.
    await expect(
      provisionSandbox(
        { ...services, settings: { ...services.settings, publicBaseUrl: undefined } },
        ctx,
        { kind: "selfhosted" },
      ),
    ).rejects.toThrow("OPENGENI_PUBLIC_BASE_URL");

    const modal = await provisionSandbox(services, ctx, {
      kind: "modal",
      name: "extra-box",
    });
    expect(modal.kind).toBe("modal");
    if (modal.kind === "modal") {
      expect(modal.sandbox.kind).toBe("modal");
      expect(modal.sandbox.name).toBe("extra-box");
      expect(modal.sandbox.enrollmentId).toBeNull();
      // Honest copy (issue #341): the note must say plainly that the provisioned Modal
      // box is NOT yet attachable as a swap target — not imply an attach that is rejected.
      expect(modal.note).toMatch(/not yet attachable|not supported yet|rejected/i);
    }
  }, 60_000);

  // REGRESSION (issue #341 Shape 1 / invariant A): a swap to a first-class Modal
  // sibling was ADMITTED (resolveTarget had no modal branch) and the epoch bumped,
  // then every following op stranded because no turn context wires an establisher
  // for it. The establisher-capability gate must reject it BEFORE the CAS — typed
  // `unsupported_backend_context`, pointer + epoch untouched.
  test("swap to a NON-group Modal sibling is rejected BEFORE commit (Shape 1), pointer + epoch unchanged", async () => {
    if (!available) return;
    const { ctx, services } = await seedFleet();
    const before = (await readActiveSandbox(db, ctx.workspaceId, ctx.sessionId))!;
    expect(before.activeSandboxId).toBeNull();

    // Provision a first-class Modal sibling (a real sandboxes row, not the group box).
    const provisioned = await provisionSandbox(services, ctx, {
      kind: "modal",
      name: "sibling",
    });
    expect(provisioned.kind).toBe("modal");
    const siblingId = provisioned.kind === "modal" ? provisioned.sandbox.id : "";

    const r = await swapActiveSandbox(services, ctx, siblingId);
    expect(r.swapped).toBe(false);
    expect(r.code).toBe("unsupported_backend_context");
    expect(r.reason).toMatch(/Modal sandbox other than this session/i);

    // The CAS never ran: the pointer AND the epoch are exactly as before (no churn).
    const after = (await readActiveSandbox(db, ctx.workspaceId, ctx.sessionId))!;
    expect(after.activeSandboxId).toBeNull();
    expect(after.activeEpoch).toBe(before.activeEpoch);
    // The rejection echoes the unchanged pointer/epoch, not a moved one.
    expect(r.activeSandboxId).toBeNull();
    expect(r.activeEpoch).toBe(before.activeEpoch);
  }, 60_000);

  // The typed diagnostic also rides the liveness-gate rejection (offline_enrollment),
  // so a caller can branch on `code` rather than parse the human reason.
  test("swap to an offline machine carries the typed offline_enrollment code", async () => {
    if (!available) return;
    const { ctx, services, sandbox } = await seedFleet({ online: false });
    const r = await swapActiveSandbox(services, ctx, sandbox.id);
    expect(r.swapped).toBe(false);
    expect(r.code).toBe("offline_enrollment");
  }, 60_000);

  // A machine whose connection lease lapsed (asleep, shut down) is still
  // enrolled: it is offline, not "not found", and a new chat names it.
  test("a machine whose connection lapsed is offline by name, not missing", async () => {
    if (!available) return;
    const { ctx, services, sandbox, enrollment } = await seedFleet({ online: false });
    await admin`
      update enrollments
      set connection_lease_expires_at = now() - interval '1 minute'
      where id = ${enrollment.id}
    `;
    const swap = await swapActiveSandbox(services, ctx, sandbox.id);
    expect(swap.swapped).toBe(false);
    expect(swap.code).toBe("offline_enrollment");
    expect(swap.reason).toContain('"my-laptop"');
    expect(swap.reason).toContain("is offline");
    expect(swap.reason).not.toContain("not found");

    const preflight = await preflightCreateTimeSandboxTarget(services, ctx, sandbox.id, null);
    expect(preflight).toMatchObject({
      ok: false,
      code: "offline_enrollment",
      offlineMachineName: "my-laptop",
    });
  }, 60_000);

  test("a machine whose enrollment is gone is not found, and never called offline", async () => {
    if (!available) return;
    const { ctx, services, sandbox, enrollment } = await seedFleet({ online: false });
    await admin`update enrollments set status = 'revoked' where id = ${enrollment.id}`;
    const preflight = await preflightCreateTimeSandboxTarget(services, ctx, sandbox.id, null);
    expect(preflight).toEqual({
      ok: false,
      reason: `enrollment for sandbox ${sandbox.id} not found`,
      code: "stale_pointer",
    });
  }, 60_000);

  // A person's Only me machine connected from another workspace, used as the
  // default machine of their personal workspace. While it is connected the
  // personal workspace's create-time read sees it live; once its connection
  // lease lapses (it sleeps) the same read reports it offline by name. With the
  // person's subject, the sandbox lookup and the live-connection read share one
  // visibility rule, so "enrollment not found" after finding the sandbox could
  // only ever have meant a lapsed connection.
  test("a personal workspace starts a chat on the person's machine from another workspace, and names it offline once it sleeps", async () => {
    if (!available) return;
    const { accountId, personalWorkspaceId, subjectId, machine, connectionInstanceId, services } =
      await seedPersonalMachineChat("none");
    const personal = { accountId, workspaceId: personalWorkspaceId, subjectId };

    expect(
      (await getLiveEnrollmentConnection(db, personal, machine.enrollmentId))
        ?.connectionInstanceId,
    ).toBe(connectionInstanceId);
    expect(
      await preflightCreateTimeSandboxTarget(services, personal, machine.sandboxId, null),
    ).toEqual({
      ok: true,
      targetSandboxId: machine.sandboxId,
      workingDir: "/home/user/project",
    });

    await admin`
      update enrollments
      set connection_lease_expires_at = now() - interval '1 second'
      where id = ${machine.enrollmentId}
    `;
    expect(await getLiveEnrollmentConnection(db, personal, machine.enrollmentId)).toBeNull();
    expect((await getEnrollment(db, personal, machine.enrollmentId))?.status).toBe("active");
    const offline = await preflightCreateTimeSandboxTarget(
      services,
      personal,
      machine.sandboxId,
      null,
    );
    expect(offline).toMatchObject({
      ok: false,
      code: "offline_enrollment",
      offlineMachineName: "Personal laptop",
    });
    expect(offline.ok ? "" : offline.reason).not.toContain("not found");
  }, 60_000);

  test("without the person's subject a personal workspace cannot see their machine at all", async () => {
    if (!available) return;
    const { accountId, personalWorkspaceId, machine, services } =
      await seedPersonalMachineChat("none");
    expect(
      await preflightCreateTimeSandboxTarget(
        services,
        { accountId, workspaceId: personalWorkspaceId },
        machine.sandboxId,
        null,
      ),
    ).toEqual({
      ok: false,
      reason: `sandbox ${machine.sandboxId} not found in this workspace`,
      code: "stale_pointer",
    });
  }, 60_000);
});
