import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  grantDeferredRuntimeAccess,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { sql } from "drizzle-orm";
import {
  acceptOrganizationInvitation,
  acceptSessionHumanInputResponse,
  appendSessionEventsForTurnAttempt,
  applySessionTurnSettlement,
  armSubscriptionCoreCapacityWait,
  blockSessionWorkBeforeAttemptClaim,
  countOwnMachineChats,
  isPersonalMachineAccessRefusal,
  isPersonalMachineTurnedOffRefusal,
  releaseSessionAdmissionBlocksAfterAccessChange,
  claimSessionWorkForAttempt,
  confirmDrainCold,
  createDb,
  createOrganizationInvitation,
  createRig,
  createSession,
  ensureManagedAccessForUser,
  getSandbox,
  getSandboxForAttempt,
  getSessionMachineAccess,
  hasPendingSteerForTurn,
  transitionSessionVisibility,
  updateOrganizationMember,
  initializeSessionStartAtomically,
  isSessionEventPersistenceError,
  issueSelfUserResourceGrant,
  nestedPostgresMessage,
  nestedPostgresSqlState,
  peekSessionWork,
  PersonalResourceAttachmentAcceptanceError,
  recoverSessionDispatch,
  resolvePersonalMachineConnectionForAttempt,
  resolvePersonalMachineRouteForAttempt,
  resolveWaitingSteer,
  revokeEnrollment,
  revokeSelfUserResourceGrant,
  getActiveSessionHistoryItems,
  setActiveSandbox,
  steerAgentSessionInTransaction,
  steerQueuedTurnInTransaction,
  submitHumanPromptInTransaction,
  WAITED_FOR_MACHINE_OWNER_MODEL_CONTEXT,
  withSessionRlsActorContext,
  withWorkspaceSubjectSessionActivityRls,
  withWorkspaceSessionActivityRls,
  withRlsContext,
  type DbClient,
} from "../src/index";
import { deadlockCount, raceBehindRowLock, waitForBlockedBackends } from "./helpers/lock-race";

// This suite must exercise the production posture: a non-superuser migration
// owner, FORCE RLS, a named schema, and the restricted runtime login.
let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;
let app: postgres.Sql;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("live-machine-consent");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  // Run as the runtime will once the machine-owner lookup 0978 withholds is
  // granted; the last test checks the behaviour while it is still withheld.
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

async function fixture() {
  const ownerUser = `machine-owner-${crypto.randomUUID()}`;
  const memberUser = `machine-member-${crypto.randomUUID()}`;
  const owner = `user:${ownerUser}`;
  const member = `user:${memberUser}`;
  await shared.admin`insert into auth_users(id, name, email)
    values (${ownerUser}, 'Alex Owner', ${`${ownerUser}@example.test`})`;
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
  const grant = access.workspaceGrants.find(
    (value) => value.workspaceId === access.defaultWorkspaceId,
  )!;
  const { accountId, workspaceId } = grant;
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
    values (${accountId}, 1, ${"3".repeat(64)}, ${"4".repeat(64)}, 'machine-consent-test')`;
  await shared.admin`insert into organization_private_session_settings(account_id, enabled, version)
    values (${accountId}, true, 1) on conflict (account_id) do update set enabled = true`;
  const machines = await app.begin(async (tx) => {
    await tx`select set_config('opengeni.account_id', ${accountId}, true),
      set_config('opengeni.workspace_id', ${workspaceId}, true), set_config('opengeni.subject_id', ${owner}, true)`;
    return await tx<Array<{ enrollmentId: string; sandboxId: string }>>`
      select enrollment_id as "enrollmentId", sandbox_id as "sandboxId"
      from finalize_scoped_enrollment(${accountId}::uuid, ${workspaceId}::uuid, 'user',
        ${`ed25519:consent-${crypto.randomUUID()}`}, true, false, 'linux', 'x86_64', 'Build machine', false)`;
  });
  const machine = machines[0]!;
  await shared.admin`update enrollments set connection_instance_id = 'connection-1',
    connection_generation = 1, connection_lease_expires_at = now() + interval '1 hour',
    workspace_root = '/srv/build' where id = ${machine.enrollmentId}`;
  return { accountId, workspaceId, owner, member, ...machine };
}

async function claim(workspaceId: string, sessionId: string, on: DbClient = client) {
  const attemptId = crypto.randomUUID();
  const result = await claimSessionWorkForAttempt(on.db, workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (result.action !== "claimed") throw new Error(`turn was not claimed: ${result.reason}`);
  return {
    turnId: result.turn.id,
    attemptId,
    executionGeneration: result.turn.executionGeneration,
  };
}

async function rejectedClaimCause(workspaceId: string, sessionId: string) {
  let rejected: unknown;
  try {
    await claim(workspaceId, sessionId);
  } catch (error) {
    rejected = error;
  }
  if (!isSessionEventPersistenceError(rejected)) throw new Error("expected claim rejection");
  const queryError = rejected.cause as { cause: { message: string; where: string } };
  return { ...rejected.details, message: queryError.cause.message, where: queryError.cause.where };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A shared chat the owner runs on their personal machine. */
async function chatOnOwnersMachine(f: Fixture) {
  const session = await createSession(client.db, {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: f.owner },
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  expect(
    await setActiveSandbox(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      sessionId: session.id,
      subjectId: f.owner,
      expectedEpoch: session.activeEpoch,
      targetSandboxId: f.sandboxId,
    }),
  ).toMatchObject({ swapped: true });
  return session;
}

/**
 * A person's message, as the composer sends it. The owner's own messages carry
 * the machine the chat runs on, by default with an explicit Allow. "once" and
 * "always" are explicit without the mark, which no app sends with them.
 */
async function submitAs(
  f: Fixture,
  sessionId: string,
  subjectId: string,
  text: string,
  delivery: "send" | "steer" = "send",
  mode: "once" | "session" | "always" = "session",
  explicitAllow = true,
) {
  const [authority] =
    await shared.admin`select authority_epoch from sessions where id = ${sessionId}`;
  return await withWorkspaceSubjectSessionActivityRls(client.db, f.workspaceId, subjectId, (db) =>
    db.transaction((tx) =>
      submitHumanPromptInTransaction(tx as unknown as typeof db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId,
        subjectId,
        actor: { type: "human", subjectId },
        operationKey: crypto.randomUUID(),
        delivery,
        text,
        resources: [],
        reasoningEffortFallback: "medium",
        source: "user",
        ...(subjectId === f.owner
          ? {
              personalResourceAttachment: {
                mode,
                expectedAuthorityEpoch: Number(authority!.authority_epoch),
                workspaceSharedAcknowledged: true,
                sharedOutputWarningVersion: 1 as const,
                ...(mode === "session" && explicitAllow ? { explicitAllow: true as const } : {}),
              },
            }
          : {}),
      }),
    ),
  );
}

/** The owner's ordinary message, from any app: it only renews what the chat had. */
const submitRenewal = (f: Fixture, sessionId: string, text: string) =>
  submitAs(f, sessionId, f.owner, text, "send", "session", false);

/**
 * The owner's message without a turn-bound approval for any machine, like an
 * API caller or an agent's own continuation sends it.
 */
async function submitWithoutApproval(
  f: Fixture,
  sessionId: string,
  text: string,
  delivery: "send" | "steer" = "send",
) {
  return await withWorkspaceSubjectSessionActivityRls(client.db, f.workspaceId, f.owner, (db) =>
    db.transaction((tx) =>
      submitHumanPromptInTransaction(tx as unknown as typeof db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId,
        subjectId: f.owner,
        actor: { type: "human", subjectId: f.owner },
        operationKey: crypto.randomUUID(),
        delivery,
        text,
        resources: [],
        reasoningEffortFallback: "medium",
        source: "user",
      }),
    ),
  );
}

async function machineAuthorityId(enrollmentId: string): Promise<string> {
  const [row] = await shared.admin`select authority_id from enrollments where id = ${enrollmentId}`;
  return row!.authority_id as string;
}

/** The owner's standing permission for the machine in the fixture workspace. */
async function standingGrants(f: Fixture, enrollmentId: string) {
  return [
    ...(await shared.admin`select mode, context, status from organization_user_resource_grants
      where authority_id = ${await machineAuthorityId(enrollmentId)}
        and workspace_id = ${f.workspaceId} and action = 'connected_machine.use'
        and mode = 'always' and session_id is null
      order by created_at`),
  ];
}

/** The owner turns the machine on in the fixture workspace, for chats of `context`. */
async function turnOnHere(
  f: Fixture,
  enrollmentId: string,
  context: "user_private" | "workspace_shared",
) {
  return await issueSelfUserResourceGrant(client.db, {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    subjectId: f.owner,
    authorityId: await machineAuthorityId(enrollmentId),
    resourceKind: "connected_machine",
    mode: "always",
    context,
    workspaceSharedAcknowledged: context === "workspace_shared",
  });
}

/** The owner turns the machine off in the fixture workspace. */
async function turnOffHere(f: Fixture, enrollmentId: string) {
  const grant = await turnOnHere(f, enrollmentId, "user_private");
  await revokeSelfUserResourceGrant(client.db, {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    subjectId: f.owner,
    grantId: grant.grantId,
  });
}

async function claimOutcome(workspaceId: string, sessionId: string) {
  const attemptId = crypto.randomUUID();
  const result = await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  return result.action === "claimed"
    ? { action: result.action, turn: result.turn, attemptId }
    : result;
}

async function claimTurn(workspaceId: string, sessionId: string) {
  const result = await claimOutcome(workspaceId, sessionId);
  if (result.action !== "claimed") throw new Error(`turn was not claimed: ${result.reason}`);
  return result;
}

async function completeTurn(
  workspaceId: string,
  sessionId: string,
  claimed: Awaited<ReturnType<typeof claimTurn>>,
) {
  await applySessionTurnSettlement(client.db, workspaceId, {
    sessionId,
    turnId: claimed.turn.id,
    triggerEventId: claimed.turn.triggerEventId,
    attemptId: claimed.attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [],
  });
}

/** The settlement a worker writes when it finds a waiting Steer at its next model step. */
async function handOverAtModelStep(
  workspaceId: string,
  sessionId: string,
  claimed: Awaited<ReturnType<typeof claimTurn>>,
) {
  return await applySessionTurnSettlement(client.db, workspaceId, {
    sessionId,
    turnId: claimed.turn.id,
    triggerEventId: claimed.turn.triggerEventId,
    attemptId: claimed.attemptId,
    turnStatus: "superseded",
    sessionStatus: "queued",
    activeTurnId: null,
    requirePendingSteer: true,
    events: [
      { type: "turn.superseded", payload: { reason: "steer", atModelStep: true } },
      { type: "session.status.changed", payload: { status: "queued" } },
    ],
  });
}

async function pendingSteer(f: Fixture, sessionId: string, turnId: string) {
  return await hasPendingSteerForTurn(client.db, {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    sessionId,
    turnId,
  });
}

/**
 * The owner's turn starts on one of their personal machines, then the agent
 * moves the chat to the owner's other personal machine, which the owner allows
 * for all chats. The turn is then forced into a replacement attempt.
 */
async function agentMovedTurn() {
  const f = await fixture();
  const [other] = await app.begin(async (tx) => {
    await tx`select set_config('opengeni.account_id', ${f.accountId}, true),
      set_config('opengeni.workspace_id', ${f.workspaceId}, true), set_config('opengeni.subject_id', ${f.owner}, true)`;
    return await tx<Array<{ enrollmentId: string; sandboxId: string }>>`
      select enrollment_id as "enrollmentId", sandbox_id as "sandboxId"
      from finalize_scoped_enrollment(${f.accountId}::uuid, ${f.workspaceId}::uuid, 'user',
        ${`ed25519:other-${crypto.randomUUID()}`}, true, false, 'linux', 'x86_64', 'Home server', false)`;
  });
  await shared.admin`update enrollments set connection_instance_id = 'connection-2',
    connection_generation = 1, connection_lease_expires_at = now() + interval '1 hour',
    workspace_root = '/srv/home' where id = ${other!.enrollmentId}`;
  const session = await createSession(client.db, {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: f.owner },
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await setActiveSandbox(client.db, {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    sessionId: session.id,
    subjectId: f.owner,
    expectedEpoch: session.activeEpoch,
    targetSandboxId: f.sandboxId,
  });
  const [authority] = await shared.admin`select authority_epoch, visibility from sessions
    where id = ${session.id}`;
  // The composer attaches the machine the chat runs on to the owner's message.
  await withWorkspaceSubjectSessionActivityRls(client.db, f.workspaceId, f.owner, (db) =>
    db.transaction((tx) =>
      submitHumanPromptInTransaction(tx as unknown as typeof db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId: session.id,
        subjectId: f.owner,
        actor: { type: "human", subjectId: f.owner },
        operationKey: crypto.randomUUID(),
        delivery: "send",
        text: "Set up the home server",
        resources: [],
        reasoningEffortFallback: "medium",
        source: "user",
        personalResourceAttachment: {
          mode: "session",
          expectedAuthorityEpoch: Number(authority!.authority_epoch),
          workspaceSharedAcknowledged: true,
          sharedOutputWarningVersion: 1,
        },
      }),
    ),
  );
  const first = await claim(f.workspaceId, session.id);
  const [otherAuthority] =
    await shared.admin`select authority_id from enrollments where id = ${other!.enrollmentId}`;
  const grant = await issueSelfUserResourceGrant(client.db, {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    subjectId: f.owner,
    authorityId: otherAuthority!.authority_id,
    resourceKind: "connected_machine",
    mode: "always",
    context: authority!.visibility,
    workspaceSharedAcknowledged: true,
  });
  const runtime = {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    sessionId: session.id,
    subjectId: f.owner,
  };
  return { f, other: other!, session, first, grant, runtime };
}

async function moveAndRecover(scenario: Awaited<ReturnType<typeof agentMovedTurn>>) {
  const { f, other, session, first } = scenario;
  expect(
    await setActiveSandbox(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      sessionId: session.id,
      subjectId: f.owner,
      expectedEpoch: session.activeEpoch + 1,
      targetSandboxId: other.sandboxId,
      personalMachineAttempt: { ...first, initiatingHumanSubjectId: f.owner },
    }),
  ).toMatchObject({ swapped: true, pointer: { activeSandboxId: other.sandboxId } });
  await recover(f.workspaceId, session.id, first.attemptId);
}

async function recover(workspaceId: string, sessionId: string, attemptId: string) {
  expect(
    (
      await recoverSessionDispatch(client.db, workspaceId, {
        sessionId,
        attemptId,
        timeoutType: "HEARTBEAT",
        maxRedispatches: 3,
      })
    ).action,
  ).toBe("recovering");
}

describe("live personal machine consent under FORCE RLS", () => {
  test("an agent moving its streaming turn to another machine does not deadlock with its append", async () => {
    const { f, other, session, first, grant } = await agentMovedTurn();
    const before = await deadlockCount(shared.admin);
    const [moved, appended] = await raceBehindRowLock(shared.admin, {
      // The move reads this grant after it has locked the turn and attempt.
      hold: async (holder) =>
        await holder`
          select 1 from organization_user_resource_grants where id = ${grant.grantId} for update`,
      first: async () =>
        await setActiveSandbox(client.db, {
          accountId: f.accountId,
          workspaceId: f.workspaceId,
          sessionId: session.id,
          subjectId: f.owner,
          expectedEpoch: session.activeEpoch + 1,
          targetSandboxId: other.sandboxId,
          personalMachineAttempt: { ...first, initiatingHumanSubjectId: f.owner },
        }),
      second: async () =>
        await appendSessionEventsForTurnAttempt(
          client.db,
          f.workspaceId,
          session.id,
          first.turnId,
          first.executionGeneration,
          first.attemptId,
          [{ type: "agent.message.delta", payload: { text: "streamed delta" } }],
        ),
    });
    expect(await deadlockCount(shared.admin)).toBe(before);
    expect(moved).toMatchObject({ ok: true, value: { swapped: true } });
    expect(appended).toMatchObject({ ok: true, value: { accepted: true } });
  }, 120_000);

  test("machine explanation follows chat visibility, not machine discovery or a foreign tenant", async () => {
    const f = await fixture();
    const session = await createSession(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      initialMessage: "",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId: f.owner },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await setActiveSandbox(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      sessionId: session.id,
      subjectId: f.owner,
      expectedEpoch: session.activeEpoch,
      targetSandboxId: f.sandboxId,
    });
    const explanation = (subjectId: string, accountId = f.accountId, sessionId = session.id) =>
      getSessionMachineAccess(client.db, {
        accountId,
        workspaceId: f.workspaceId,
        sessionId,
        subjectId,
      });
    expect(await explanation(f.owner)).toMatchObject({
      sandboxId: f.sandboxId,
      machineName: "Build machine",
      ownerName: "Alex Owner",
      isOwner: true,
      queuedTurnBlocked: false,
    });
    expect(await explanation(f.member)).toMatchObject({ isOwner: false, queuedTurnBlocked: false });
    expect(await getSandbox(client.db, { ...f, subjectId: f.member }, f.sandboxId)).toBeNull();
    expect(await explanation(f.member, crypto.randomUUID())).toBeNull();
    expect(await explanation(f.member, f.accountId, crypto.randomUUID())).toBeNull();
    expect(await explanation(`user:outsider-${crypto.randomUUID()}`)).toBeNull();
    await transitionSessionVisibility(client.db, {
      workspaceId: f.workspaceId,
      sessionId: session.id,
      actorSubjectId: f.owner,
      targetVisibility: "user_private",
      expectedAuthorityEpoch: 1,
      operationKey: crypto.randomUUID(),
    });
    expect(await explanation(f.member)).toBeNull();
    expect(await explanation(f.owner)).toMatchObject({ isOwner: true });
    await transitionSessionVisibility(client.db, {
      workspaceId: f.workspaceId,
      sessionId: session.id,
      actorSubjectId: f.owner,
      targetVisibility: "workspace_shared",
      expectedAuthorityEpoch: 2,
      operationKey: crypto.randomUUID(),
    });
    expect(await explanation(f.member)).toMatchObject({ isOwner: false });
    await shared.admin`delete from workspace_memberships where workspace_id = ${f.workspaceId} and subject_id = ${f.member}`;
    expect(await explanation(f.member)).toBeNull();
  });

  test("a message sent just after the chat's access changed is refused as stale, then accepted on resend", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    const turnCount = async () =>
      Number(
        (
          await shared.admin`select count(*)::int as count from session_turns
            where session_id = ${session.id}`
        )[0]!.count,
      );
    const before = await turnCount();
    await transitionSessionVisibility(client.db, {
      workspaceId: f.workspaceId,
      sessionId: session.id,
      actorSubjectId: f.owner,
      targetVisibility: "user_private",
      expectedAuthorityEpoch: 1,
      operationKey: crypto.randomUUID(),
    });
    // The composer still holds the access version from before the change.
    let rejected: unknown;
    try {
      await withWorkspaceSubjectSessionActivityRls(client.db, f.workspaceId, f.owner, (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof db, {
            accountId: f.accountId,
            workspaceId: f.workspaceId,
            sessionId: session.id,
            subjectId: f.owner,
            actor: { type: "human", subjectId: f.owner },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "Set up the home server",
            resources: [],
            reasoningEffortFallback: "medium",
            source: "user",
            personalResourceAttachment: {
              mode: "session",
              expectedAuthorityEpoch: 1,
              workspaceSharedAcknowledged: true,
              sharedOutputWarningVersion: 1,
            },
          }),
        ),
      );
    } catch (error) {
      rejected = error;
    }
    expect(rejected).toBeInstanceOf(PersonalResourceAttachmentAcceptanceError);
    expect((rejected as PersonalResourceAttachmentAcceptanceError).kind).toBe("stale");
    expect(isSessionEventPersistenceError(rejected)).toBe(false);
    expect(await turnCount()).toBe(before);
    // Resending with the current version is accepted.
    await submitAs(f, session.id, f.owner, "Set up the home server");
    expect(await turnCount()).toBe(before + 1);
  });

  test("a member's message waits for the owner instead of inheriting the personal machine", async () => {
    const f = await fixture();
    const session = await createSession(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      initialMessage: "",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId: f.owner },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    expect(
      await setActiveSandbox(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId: session.id,
        subjectId: f.owner,
        expectedEpoch: session.activeEpoch,
        targetSandboxId: f.sandboxId,
      }),
    ).toMatchObject({ swapped: true });
    const sent = await submitAs(f, session.id, f.member, "Member follow-up");
    expect(sent).toMatchObject({ waitsForMachineOwner: true, routing: "queued_for_execution" });
    // It never reaches the attempt admission trigger, so it cannot block the chat.
    expect(await claimOutcome(f.workspaceId, session.id)).toEqual({
      action: "unclaimed",
      reason: "no-work",
    });
    expect(
      await shared.admin`select id from session_turn_attempts where session_id = ${session.id}`,
    ).toHaveLength(0);
    const [chat] =
      await shared.admin`select status, admission_block from sessions where id = ${session.id}`;
    expect(chat).toMatchObject({ admission_block: null });
    expect(chat!.status).not.toBe("requires_action");
    const [queued] =
      await shared.admin`select id, status, initiating_human_subject_id from session_turns where session_id = ${session.id}`;
    expect(queued).toMatchObject({ status: "queued", initiating_human_subject_id: f.member });
    for (const subjectId of [f.owner, f.member]) {
      expect(
        await getSessionMachineAccess(client.db, { ...f, sessionId: session.id, subjectId }),
      ).toMatchObject({
        queuedTurnBlocked: true,
        isOwner: subjectId === f.owner,
        waitingMessages: [{ isYou: subjectId === f.member, messages: 1 }],
      });
    }

    // Changing to a workspace machine lets the waiting message run as the
    // member's own turn, and the move wakes the chat to start it; it never
    // borrows the previous owner's identity.
    const [workspaceMachine] = await app.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${f.accountId}, true),
        set_config('opengeni.workspace_id', ${f.workspaceId}, true), set_config('opengeni.subject_id', ${f.owner}, true)`;
      return await tx`select sandbox_id from finalize_scoped_enrollment(
        ${f.accountId}::uuid, ${f.workspaceId}::uuid, 'workspace',
        ${`ed25519:shared-${crypto.randomUUID()}`}, true, false, 'linux', 'x86_64', 'Shared build machine', false)`;
    });
    expect(
      await setActiveSandbox(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId: session.id,
        subjectId: f.member,
        expectedEpoch: session.activeEpoch + 1,
        targetSandboxId: workspaceMachine!.sandbox_id,
      }),
    ).toMatchObject({ swapped: true });
    expect(
      await getSessionMachineAccess(client.db, {
        ...f,
        sessionId: session.id,
        subjectId: f.member,
      }),
    ).toBeNull();
    const [wake] = await shared.admin`select reason from session_workflow_wake_outbox
      where session_id = ${session.id}`;
    expect(wake).toMatchObject({ reason: "machine_changed" });
    const started = await claim(f.workspaceId, session.id);
    expect(started.turnId).toBe(queued!.id);
  });
  for (const starter of ["owner", "member", "service"] as const) {
    test(`owner click admits the ${starter} turn and replacement attempt without borrowing identity`, async () => {
      const f = await fixture();
      const subjectId = starter === "service" ? null : f[starter];
      const session = await createSession(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        initialMessage: "Continue on the selected machine",
        resources: [],
        metadata: {},
        createdBy: subjectId
          ? { kind: "subject", subjectId }
          : { kind: "service", subjectId: "service:machine-consent-test" },
        subjectId: subjectId ?? f.owner,
        model: "test-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        visibility: "workspace_shared",
      } as never);
      await initializeSessionStartAtomically(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId: session.id,
        reasoningEffortFallback: "medium",
        createdEventPayload: {},
      } as never);
      const first = await claim(f.workspaceId, session.id);
      const move = (clicker: string, expectedEpoch = session.activeEpoch) =>
        setActiveSandbox(client.db, {
          accountId: f.accountId,
          workspaceId: f.workspaceId,
          sessionId: session.id,
          subjectId: clicker,
          expectedEpoch,
          targetSandboxId: f.sandboxId,
          consentToCurrentTurn: true,
        });
      expect(await move(f.member)).toMatchObject({ swapped: false, refusal: "not_permitted" });
      expect(await move(f.owner, session.activeEpoch + 2)).toMatchObject({
        swapped: false,
        refusal: "epoch_changed",
      });
      expect(
        await shared.admin`select id from session_turn_machine_consents where turn_id = ${first.turnId}`,
      ).toHaveLength(0);
      const moved = await move(f.owner);
      expect(moved).toMatchObject({
        swapped: true,
        pointer: { activeSandboxId: f.sandboxId },
      });
      const runtime = {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId: session.id,
        subjectId,
        ...first,
      };
      expect(await getSandboxForAttempt(client.db, runtime, f.sandboxId)).toMatchObject({
        id: f.sandboxId,
        scope: "user",
      });
      const uses = () => shared.admin`select id from audit_events
        where action = 'connected_machine.used' and metadata->>'attemptId' = ${first.attemptId}`;
      expect(await uses()).toHaveLength(0);
      expect(
        await resolvePersonalMachineConnectionForAttempt(client.db, {
          ...runtime,
          enrollmentId: f.enrollmentId,
        }),
      ).toMatchObject({ id: f.enrollmentId, connectionInstanceId: "connection-1" });
      expect(await uses()).toHaveLength(1);
      await shared.admin`update enrollments set connection_lease_expires_at = now() - interval '1 second'
        where id = ${f.enrollmentId}`;
      expect(
        await resolvePersonalMachineRouteForAttempt(client.db, {
          ...runtime,
          enrollmentId: f.enrollmentId,
        }),
      ).toMatchObject({
        enrollment: { id: f.enrollmentId, workspaceRoot: "/srv/build" },
        liveConnection: null,
      });
      expect(
        await resolvePersonalMachineConnectionForAttempt(client.db, {
          ...runtime,
          enrollmentId: f.enrollmentId,
        }),
      ).toBeNull();
      await shared.admin`update enrollments set connection_lease_expires_at = now() + interval '1 hour'
        where id = ${f.enrollmentId}`;
      await withRlsContext(
        client.db,
        { accountId: f.accountId, workspaceId: f.workspaceId },
        async (tx) => {
          await tx.execute(sql`select
          set_config('opengeni.subject_id', ${subjectId ?? ""}, true),
          set_config('opengeni.initiating_human_subject_id', ${subjectId ?? ""}, true)`);
          await tx.execute(sql`select get_session_attempt_machine(${f.accountId}::uuid, ${f.workspaceId}::uuid,
          ${session.id}::uuid, ${first.turnId}::uuid, ${first.attemptId}::uuid,
          ${first.executionGeneration}::integer, ${f.sandboxId}::uuid, null, false, true)`);
          const [actor] =
            await tx.execute(sql`select current_setting('opengeni.subject_id') as subject,
          current_setting('opengeni.initiating_human_subject_id') as initiator`);
          expect(actor).toEqual({ subject: subjectId ?? "", initiator: subjectId ?? "" });
        },
      );
      expect(await uses()).toHaveLength(3);
      expect(await getSandbox(client.db, { ...f, subjectId: f.member }, f.sandboxId)).toBeNull();
      await expect(
        resolvePersonalMachineConnectionForAttempt(client.db, {
          ...runtime,
          subjectId: subjectId === f.owner ? f.member : f.owner,
          enrollmentId: f.enrollmentId,
        }),
      ).rejects.toThrow();
      const [identity] =
        await shared.admin`select initiating_human_subject_id from session_turns where id = ${first.turnId}`;
      expect(identity?.initiating_human_subject_id).toBe(subjectId);
      expect(
        (
          await recoverSessionDispatch(client.db, f.workspaceId, {
            sessionId: session.id,
            attemptId: first.attemptId,
            timeoutType: "HEARTBEAT",
            maxRedispatches: 3,
          })
        ).action,
      ).toBe("recovering");
      if (starter === "service") {
        // The owner's click also works between attempts, when active_turn_id is
        // temporarily empty. It must bind to this recovering turn, not future work.
        expect(await move(f.owner, session.activeEpoch + 1)).toMatchObject({ swapped: true });
      }
      const second = await claim(f.workspaceId, session.id);
      expect(second.turnId).toBe(first.turnId);
      expect(second.attemptId).not.toBe(first.attemptId);
      expect(
        await getSandboxForAttempt(client.db, { ...runtime, ...second }, f.sandboxId),
      ).toMatchObject({ id: f.sandboxId });
      expect(
        await resolvePersonalMachineConnectionForAttempt(client.db, {
          ...runtime,
          ...second,
          enrollmentId: f.enrollmentId,
        }),
      ).toMatchObject({ id: f.enrollmentId });
      await expect(
        resolvePersonalMachineConnectionForAttempt(client.db, {
          ...runtime,
          enrollmentId: f.enrollmentId,
        }),
      ).rejects.toThrow();
      const bindings =
        await shared.admin`select binding.attempt_id from session_attempt_machine_consents binding
        join session_turn_machine_consents consent on consent.id = binding.consent_id where consent.turn_id = ${first.turnId}`;
      expect(bindings.map((value) => value.attempt_id).sort()).toEqual(
        [first.attemptId, second.attemptId].sort(),
      );
      await shared.admin`update organization_memberships set authorization_revision = authorization_revision + 1
        where account_id = ${f.accountId} and subject_id = ${f.owner}`;
      expect(
        await resolvePersonalMachineConnectionForAttempt(client.db, {
          ...runtime,
          ...second,
          enrollmentId: f.enrollmentId,
        }),
      ).toBeNull();
    }, 120_000);
  }

  test("a sub-chat runs on its parent turn's approval, and no other chat is checked against it", async () => {
    const f = await fixture();
    const startChat = async (extra: Partial<Parameters<typeof createSession>[1]>) => {
      const session = await createSession(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        initialMessage: "Build it",
        resources: [],
        metadata: {},
        model: "test-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        ...extra,
      });
      await initializeSessionStartAtomically(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId: session.id,
        reasoningEffortFallback: "medium",
        createdEventPayload: {},
      });
      return session;
    };
    const startOwnChat = () =>
      startChat({
        createdBy: { kind: "subject", subjectId: f.owner },
        subjectId: f.owner,
        visibility: "workspace_shared",
      });
    const parent = await startOwnChat();
    const parentTurn = await claim(f.workspaceId, parent.id);
    expect(
      await setActiveSandbox(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId: parent.id,
        subjectId: f.owner,
        expectedEpoch: parent.activeEpoch,
        targetSandboxId: f.sandboxId,
        consentToCurrentTurn: true,
      }),
    ).toMatchObject({ swapped: true });
    const [consent] = await shared.admin<{ id: string }[]>`
      select id from session_turn_machine_consents where session_id = ${parent.id}`;

    const startSubChat = () =>
      withSessionRlsActorContext(
        { subjectId: "worker:first-party-mcp", initiatingHumanSubjectId: f.owner },
        () =>
          startChat({
            subjectId: "worker:first-party-mcp",
            parentSessionId: parent.id,
            createdByActor: { type: "agent_attempt", sessionId: parent.id, ...parentTurn },
          }),
      );
    const putOnMachine = (sessionId: string) =>
      shared.admin`update sessions set active_sandbox_id = ${f.sandboxId} where id = ${sessionId}`;
    const approvalOf = async (attemptId: string) => {
      const rows = await shared.admin<{ consent_id: string }[]>`
        select consent_id from session_attempt_machine_consents where attempt_id = ${attemptId}`;
      return rows.map((row) => row.consent_id);
    };

    const onMachine = await startSubChat();
    await putOnMachine(onMachine.id);
    expect(await approvalOf((await claim(f.workspaceId, onMachine.id)).attemptId)).toEqual([
      consent!.id,
    ]);

    // How often a claim asks whether a stored approval covers its chat. That
    // question reads seven tables, and approvals are kept for good.
    const [names] = await app<{ role: string; database: string }[]>`
      select current_user as role, current_database() as database`;
    const setting = `alter role "${names!.role}" in database "${names!.database}"`;
    const calls = async () => {
      const rows = await shared.admin<{ name: string; calls: number }[]>`
        select funcname as name, calls::int as calls from pg_stat_user_functions
        where funcname in ('bind_session_attempt_machine_consent',
          'personal_machine_turn_consent_covers_descendant')`;
      const of = (name: string) => rows.find((row) => row.name === name)?.calls ?? 0;
      return {
        claims: of("bind_session_attempt_machine_consent"),
        questions: of("personal_machine_turn_consent_covers_descendant"),
      };
    };
    const questionsFor = async (sessionId: string) => {
      const before = await calls();
      const counted = createDb(shared.appUrl, { max: 1, searchPath: shared.schema });
      try {
        const { attemptId } = await claim(f.workspaceId, sessionId, counted);
        expect(await approvalOf(attemptId)).toEqual([]);
        await counted.db.execute(sql`select pg_stat_force_next_flush()`);
        await counted.db.execute(sql`select 1`);
      } finally {
        await counted.close();
      }
      let after = await calls();
      for (let wait = 0; wait < 50 && after.claims === before.claims; wait += 1) {
        await Bun.sleep(100);
        after = await calls();
      }
      expect(after.claims - before.claims).toBe(1);
      return after.questions - before.questions;
    };
    await shared.admin.unsafe(`${setting} set track_functions = 'pl'`);
    try {
      expect(await questionsFor((await startOwnChat()).id)).toBe(0);
      const ownOnMachine = await startOwnChat();
      await putOnMachine(ownOnMachine.id);
      expect(await questionsFor(ownOnMachine.id)).toBe(0);
      expect(await questionsFor((await startSubChat()).id)).toBe(0);
    } finally {
      await shared.admin.unsafe(`${setting} reset track_functions`);
    }
  }, 120_000);

  test("runtime cannot write consent or execute internal helpers", async () => {
    const [privileges] = await app`select
      has_table_privilege(current_user, 'session_turn_machine_consents', 'INSERT') as turn_insert,
      has_table_privilege(current_user, 'session_attempt_machine_consents', 'INSERT') as attempt_insert,
      has_function_privilege(current_user, 'bind_session_attempt_machine_consent(uuid,uuid,uuid)', 'EXECUTE') as bind,
      has_function_privilege(current_user, 'live_session_turn_machine_consent(uuid)', 'EXECUTE') as validate,
      has_function_privilege(current_user, 'carry_session_attempt_machine_authorization(uuid,uuid,uuid)', 'EXECUTE') as carry`;
    expect(privileges).toEqual({
      turn_insert: false,
      attempt_insert: false,
      bind: false,
      validate: false,
      carry: false,
    });
    // They run with their owner's rights, so what they name can't be shadowed.
    const paths = await shared.admin<{ proconfig: string[]; prosecdef: boolean }[]>`
      select distinct proconfig, prosecdef from pg_proc where proname in (
        'bind_session_attempt_machine_consent', 'live_session_turn_machine_consent',
        'personal_machine_turn_consent_covers_descendant',
        'carry_session_attempt_machine_authorization')`;
    expect([...paths]).toEqual([
      { proconfig: [`search_path=pg_catalog, ${shared.schema}, pg_temp`], prosecdef: true },
    ]);
  });
});

describe("an agent's move between the owner's personal machines", () => {
  test("carries into the turn's replacement attempt", async () => {
    const scenario = await agentMovedTurn();
    const { f, other, session, first, grant, runtime } = scenario;
    await moveAndRecover(scenario);
    const second = await claim(f.workspaceId, session.id);
    expect(second.turnId).toBe(first.turnId);
    expect(second.attemptId).not.toBe(first.attemptId);
    expect(
      await resolvePersonalMachineConnectionForAttempt(client.db, {
        ...runtime,
        ...second,
        enrollmentId: other.enrollmentId,
      }),
    ).toMatchObject({ id: other.enrollmentId, connectionInstanceId: "connection-2" });
    const carried =
      await shared.admin`select grant_id, initiating_human_subject_id, execution_generation
        from session_attempt_connected_machine_authorizations where attempt_id = ${second.attemptId}`;
    expect([...carried]).toEqual([
      {
        grant_id: grant.grantId,
        initiating_human_subject_id: f.owner,
        execution_generation: second.executionGeneration,
      },
    ]);
    // The carried authorization is still the live grant, not a copy of it.
    await revokeSelfUserResourceGrant(client.db, { ...runtime, grantId: grant.grantId });
    await expect(
      resolvePersonalMachineConnectionForAttempt(client.db, {
        ...runtime,
        ...second,
        enrollmentId: other.enrollmentId,
      }),
    ).rejects.toThrow();
  }, 120_000);

  test("a revoked grant refuses the replacement attempt with the grant-required cause", async () => {
    const scenario = await agentMovedTurn();
    const { f, session, grant, runtime } = scenario;
    await moveAndRecover(scenario);
    await revokeSelfUserResourceGrant(client.db, { ...runtime, grantId: grant.grantId });
    expect(await rejectedClaimCause(f.workspaceId, session.id)).toMatchObject({
      stage: "session_attempts.claim",
      sqlState: "OG002",
      message: "matching personal-resource grant required",
    });
    // The owner allowing the machine again lets the same turn continue.
    await issueSelfUserResourceGrant(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      subjectId: f.owner,
      authorityId: grant.delegation.authorityId,
      resourceKind: "connected_machine",
      mode: "always",
      context: grant.context,
      workspaceSharedAcknowledged: true,
    });
    expect((await claim(f.workspaceId, session.id)).turnId).toBe(scenario.first.turnId);
  }, 120_000);

  test("a machine the turn never held runs the owner's turn where they have it on", async () => {
    const { f, other, session, first } = await agentMovedTurn();
    // The pointer moved without this turn ever being authorized for it.
    await shared.admin`update sessions set active_sandbox_id = ${other.sandboxId},
      active_epoch = active_epoch + 1 where id = ${session.id}`;
    await recover(f.workspaceId, session.id, first.attemptId);
    expect((await claim(f.workspaceId, session.id)).turnId).toBe(first.turnId);
  }, 120_000);

  test("a machine the turn never held is refused with the grant-required cause once its owner turned it off here", async () => {
    const { f, other, session, first, grant, runtime } = await agentMovedTurn();
    await revokeSelfUserResourceGrant(client.db, { ...runtime, grantId: grant.grantId });
    // The pointer moved without this turn ever being authorized for it.
    await shared.admin`update sessions set active_sandbox_id = ${other.sandboxId},
      active_epoch = active_epoch + 1 where id = ${session.id}`;
    await recover(f.workspaceId, session.id, first.attemptId);
    const cause = await rejectedClaimCause(f.workspaceId, session.id);
    expect(cause).toMatchObject({ stage: "session_attempts.claim", sqlState: "OG002" });
    expect(cause.where).toContain("carry_session_attempt_machine_authorization");
  }, 120_000);

  test("an owner's message sent for one machine names it after the chat moved to another", async () => {
    const f = await fixture();
    const [other] = await app.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${f.accountId}, true),
        set_config('opengeni.workspace_id', ${f.workspaceId}, true), set_config('opengeni.subject_id', ${f.owner}, true)`;
      return await tx<Array<{ enrollmentId: string; sandboxId: string }>>`
        select enrollment_id as "enrollmentId", sandbox_id as "sandboxId"
        from finalize_scoped_enrollment(${f.accountId}::uuid, ${f.workspaceId}::uuid, 'user',
          ${`ed25519:other-${crypto.randomUUID()}`}, true, false, 'linux', 'x86_64', 'Home server', false)`;
    });
    // The owner turned the other machine off in this workspace, so their
    // message needs the machine it was sent for.
    await turnOffHere(f, other!.enrollmentId);
    const session = await createSession(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      initialMessage: "",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId: f.owner },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const move = (targetSandboxId: string, expectedEpoch: number) =>
      setActiveSandbox(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId: session.id,
        subjectId: f.owner,
        expectedEpoch,
        targetSandboxId,
      });
    await move(f.sandboxId, session.activeEpoch);
    const [authority] = await shared.admin`select authority_epoch from sessions
      where id = ${session.id}`;
    // The owner's message carries consent for the machine the chat runs on now.
    await withWorkspaceSubjectSessionActivityRls(client.db, f.workspaceId, f.owner, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: f.accountId,
          workspaceId: f.workspaceId,
          sessionId: session.id,
          subjectId: f.owner,
          actor: { type: "human", subjectId: f.owner },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "Build it here",
          resources: [],
          reasoningEffortFallback: "medium",
          source: "user",
          personalResourceAttachment: {
            mode: "session",
            expectedAuthorityEpoch: Number(authority!.authority_epoch),
            workspaceSharedAcknowledged: true,
            sharedOutputWarningVersion: 1,
          },
        }),
      ),
    );
    const explanation = (subjectId: string) =>
      getSessionMachineAccess(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId: session.id,
        subjectId,
      });
    expect(await explanation(f.owner)).toMatchObject({
      queuedTurnNotApprovedHere: false,
      queuedTurnApprovedMachines: [],
    });

    // Before it starts, the chat moves to the owner's other machine: the
    // message can't start there, and no recheck would change that.
    await move(other!.sandboxId, session.activeEpoch + 1);
    expect(await rejectedClaimCause(f.workspaceId, session.id)).toMatchObject({
      sqlState: "OG002",
      message: "matching personal-resource grant required",
    });
    expect(await explanation(f.owner)).toMatchObject({
      sandboxId: other!.sandboxId,
      machineName: "Home server",
      isOwner: true,
      queuedTurnBlocked: false,
      queuedTurnNotApprovedHere: true,
      queuedTurnApprovedMachines: [{ sandboxId: f.sandboxId, machineName: "Build machine" }],
    });
    // Only the sender learns which machines; others learn that it waits.
    expect(await explanation(f.member)).toMatchObject({
      isOwner: false,
      queuedTurnNotApprovedHere: true,
      queuedTurnApprovedMachines: [],
    });
    // The call leaves no capability behind in the caller's transaction.
    const [leftover] = await shared.admin`select count(*)::int as count
      from opengeni_private.personal_resource_delegation_capabilities`;
    expect(leftover!.count).toBe(0);

    // Moving back to the machine it was sent for lets it start.
    await move(f.sandboxId, session.activeEpoch + 2);
    expect(await explanation(f.owner)).toMatchObject({
      sandboxId: f.sandboxId,
      queuedTurnNotApprovedHere: false,
      queuedTurnApprovedMachines: [],
    });
    expect((await claim(f.workspaceId, session.id)).turnId).toBeTruthy();
  }, 120_000);
});

describe("a running turn on the owner's personal machine", () => {
  async function runningTurn(f: Fixture) {
    const session = await chatOnOwnersMachine(f);
    await submitAs(f, session.id, f.owner, "Fix the build on my desktop", "send", "session");
    const attempt = await claim(f.workspaceId, session.id);
    const runtime = {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      sessionId: session.id,
      subjectId: f.owner,
      ...attempt,
      enrollmentId: f.enrollmentId,
      requireActiveSandbox: true,
    };
    expect(await resolvePersonalMachineConnectionForAttempt(client.db, runtime)).toMatchObject({
      id: f.enrollmentId,
      connectionInstanceId: "connection-1",
    });
    return { session, runtime };
  }

  test("keeps the machine when the reaper stops the chat's idle managed box", async () => {
    const f = await fixture();
    const { session, runtime } = await runningTurn(f);
    // A viewer opened the chat's own managed box; it idles past its grace and
    // the reaper stops it while the turn is still working on the machine.
    await shared.admin`insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        turn_holders, viewer_holders, instance_id, backend, lease_epoch, expires_at)
      values (${f.accountId}, ${f.workspaceId}, ${session.sandboxGroupId}, 'draining', 0,
        0, 0, 'box-idle-viewer', 'local', 1, now() - interval '1 second')`;
    expect(
      await confirmDrainCold(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sandboxGroupId: session.sandboxGroupId,
        expectedEpoch: 1,
        providerStopped: true,
      }),
    ).toMatchObject({ wentCold: true });
    const [pointer] = await shared.admin`select active_sandbox_id, active_epoch
      from sessions where id = ${session.id}`;
    expect(pointer).toMatchObject({
      active_sandbox_id: f.sandboxId,
      active_epoch: session.activeEpoch + 1,
    });
    expect(await resolvePersonalMachineConnectionForAttempt(client.db, runtime)).toMatchObject({
      id: f.enrollmentId,
      connectionInstanceId: "connection-1",
    });
  }, 120_000);

  test("refuses the machine once the chat moved to its own box, keeping the database reason as the cause", async () => {
    const f = await fixture();
    const { session, runtime } = await runningTurn(f);
    expect(
      await setActiveSandbox(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId: session.id,
        subjectId: f.owner,
        expectedEpoch: session.activeEpoch + 1,
        targetSandboxId: null,
      }),
    ).toMatchObject({ swapped: true });
    let refused: unknown;
    try {
      await resolvePersonalMachineConnectionForAttempt(client.db, runtime);
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).cause).toBeDefined();
    expect(nestedPostgresSqlState(refused)).toBe("42501");
    expect(nestedPostgresMessage(refused)).toBe("personal machine authority is no longer live");
  }, 120_000);
});

describe("the owner's own machine runs their turns wherever they have it on", () => {
  test("where it was connected it is on from the start, and that is recorded so the owner can turn it off", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    expect(await standingGrants(f, f.enrollmentId)).toEqual([]);
    const sent = await submitWithoutApproval(f, session.id, "Keep going");
    expect((await claim(f.workspaceId, session.id)).turnId).toBe(sent.turnId);
    const [visibility] =
      await shared.admin`select visibility from sessions where id = ${session.id}`;
    expect(await standingGrants(f, f.enrollmentId)).toEqual([
      { mode: "always", context: visibility!.visibility, status: "active" },
    ]);
  }, 120_000);

  test("once the owner turned it off there, their turn without an approval waits", async () => {
    const f = await fixture();
    await turnOffHere(f, f.enrollmentId);
    const session = await chatOnOwnersMachine(f);
    await submitWithoutApproval(f, session.id, "Keep going");
    expect(await rejectedClaimCause(f.workspaceId, session.id)).toMatchObject({
      sqlState: "42501",
      message: "personal machine use requires explicit grant",
    });
    // Nothing turned it back on behind the owner's back.
    expect(
      (await standingGrants(f, f.enrollmentId)).filter((grant) => grant.status === "active"),
    ).toEqual([]);
  }, 120_000);

  test("a saved message refused for the machine starts by itself once the owner allows it for the chat", async () => {
    const f = await fixture();
    await turnOffHere(f, f.enrollmentId);
    const session = await chatOnOwnersMachine(f);
    const sent = await submitWithoutApproval(f, session.id, "Keep going");
    // The claim is refused for the machine's approval, which the worker names
    // as machine access, not a bare permission check.
    let refused: unknown;
    try {
      await claim(f.workspaceId, session.id);
    } catch (error) {
      refused = error;
    }
    expect(isPersonalMachineAccessRefusal(refused)).toBe(true);
    const peek = await peekSessionWork(client.db, f.workspaceId, session.id, true);
    if (peek.kind !== "runnable" || !peek.admissionFence) throw new Error("expected runnable");
    expect(
      await blockSessionWorkBeforeAttemptClaim(client.db, f.workspaceId, {
        accountId: f.accountId,
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        attemptId: crypto.randomUUID(),
        fence: peek.admissionFence,
        wakeRevision: peek.admissionWakeRevision!,
        reason: "personal_resource_grant_required",
        sqlState: "42501",
      }),
    ).toMatchObject({ action: "blocked" });
    // Nothing changed yet: the block holds.
    expect(
      (
        await releaseSessionAdmissionBlocksAfterAccessChange(client.db, {
          accountId: f.accountId,
          workspaceId: f.workspaceId,
          change: "membership",
          sessionIds: [session.id],
        })
      ).released,
    ).toHaveLength(0);

    // "Allow for this chat": one approval for this chat, then the release the
    // grant API runs after it.
    const [authority] = await shared.admin`select authority_epoch, visibility from sessions
      where id = ${session.id}`;
    await issueSelfUserResourceGrant(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      subjectId: f.owner,
      authorityId: await machineAuthorityId(f.enrollmentId),
      resourceKind: "connected_machine",
      mode: "session",
      context: authority!.visibility,
      sessionId: session.id,
      expectedAuthorityEpoch: Number(authority!.authority_epoch),
      workspaceSharedAcknowledged: authority!.visibility === "workspace_shared",
    });
    const released = await releaseSessionAdmissionBlocksAfterAccessChange(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      change: "personal_resource",
      sessionIds: [session.id],
    });
    expect(released.released.map((entry) => entry.sessionId)).toEqual([session.id]);
    // The saved message itself starts, once.
    expect((await claim(f.workspaceId, session.id)).turnId).toBe(sent.turnId);
  }, 120_000);

  test("the owner's Allow once gets past an answered question whose machine was taken away, in either order", async () => {
    for (const order of ["refusal first", "steer first"] as const) {
      const f = await fixture();
      const session = await chatOnOwnersMachine(f);
      await submitWithoutApproval(f, session.id, "Do it");
      const asked = await claimTurn(f.workspaceId, session.id);
      const request = {
        id: crypto.randomUUID(),
        questions: [
          {
            id: "environment",
            kind: "text" as const,
            prompt: "Which environment?",
            allowOther: false,
            label: null,
            helpText: null,
            skillReview: null,
            options: [],
            secret: null,
            required: true,
            confirm: null,
            validation: null,
          },
        ],
        allowSkip: false,
        expiresAt: null,
      };
      await applySessionTurnSettlement(client.db, f.workspaceId, {
        sessionId: session.id,
        turnId: asked.turn.id,
        triggerEventId: asked.turn.triggerEventId,
        attemptId: asked.attemptId,
        turnStatus: "requires_action",
        sessionStatus: "requires_action",
        activeTurnId: asked.turn.id,
        runState: {
          serializedRunState: JSON.stringify({ version: 1, interrupted: true }),
          pendingApprovals: [],
          humanInputRequests: [{ ...request, toolCallId: "call-question" }],
        },
        events: [{ type: "session.humanInput.requested", payload: { request } }],
      });
      await shared.admin`update session_turn_attempts set quiesced_at = now()
        where session_id = ${session.id} and quiesced_at is null`;
      expect(
        await acceptSessionHumanInputResponse(client.db, {
          accountId: f.accountId,
          workspaceId: f.workspaceId,
          sessionId: session.id,
          requestId: request.id,
          response: {
            outcome: "answered",
            answers: [{ questionId: "environment", values: ["staging"] }],
          },
          respondedBy: f.owner,
        }),
      ).toMatchObject({ action: "accepted" });
      const active = await shared.admin<Array<{ id: string }>>`
        select id from organization_user_resource_grants
        where workspace_id = ${f.workspaceId} and status = 'active'`;
      for (const grant of active)
        await revokeSelfUserResourceGrant(client.db, {
          accountId: f.accountId,
          workspaceId: f.workspaceId,
          subjectId: f.owner,
          grantId: grant.id,
        });
      const steer = async () =>
        await submitAs(f, session.id, f.owner, "Stop that; just this once", "steer", "once");
      if (order === "steer first") await steer();

      const work = await peekSessionWork(client.db, f.workspaceId, session.id, true);
      if (work.kind !== "approval-pending" || !work.admissionFence)
        throw new Error("expected the accepted answer");
      const attemptId = crypto.randomUUID();
      const refused = await claimSessionWorkForAttempt(client.db, f.workspaceId, {
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "approval", triggerEventId: work.triggerEventId },
      }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(isPersonalMachineAccessRefusal(refused)).toBe(true);
      expect(
        await blockSessionWorkBeforeAttemptClaim(client.db, f.workspaceId, {
          accountId: f.accountId,
          sessionId: session.id,
          workflowId: `session-${session.id}`,
          attemptId,
          fence: work.admissionFence,
          wakeRevision: work.admissionWakeRevision!,
          reason: "personal_resource_grant_required",
          sqlState: "42501",
        }),
      ).toMatchObject({ action: "blocked" });
      // The worker offers a waiting Steer the refused wait right away.
      const handedOver = await resolveWaitingSteer(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId: session.id,
        turnId: asked.turn.id,
      });
      expect(handedOver !== null).toBe(order === "steer first");
      if (order === "refusal first") await steer();

      const next = await claimTurn(f.workspaceId, session.id);
      expect(next.turn.prompt).toBe("Stop that; just this once");
      const [replaced] = await shared.admin`select status from session_turns
        where id = ${asked.turn.id}`;
      expect(replaced!.status).toBe("superseded");
    }
  }, 180_000);

  test("a message sent with Allow once runs on the machine, including its retry, and the next message needs approval again", async () => {
    const f = await fixture();
    // Off here, so only the message's own approval can admit the machine.
    await turnOffHere(f, f.enrollmentId);
    const session = await chatOnOwnersMachine(f);
    const sent = await submitAs(f, session.id, f.owner, "Run the build once", "send", "once");
    const first = await claimTurn(f.workspaceId, session.id);
    expect(first.turn.id).toBe(sent.turnId);
    const runtime = {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      subjectId: f.owner,
      sessionId: session.id,
      turnId: first.turn.id,
      enrollmentId: f.enrollmentId,
    };
    // The check right before the turn uses the machine accepts the receipt
    // filed against the message when it was accepted.
    expect(
      await resolvePersonalMachineRouteForAttempt(client.db, {
        ...runtime,
        attemptId: first.attemptId,
        executionGeneration: first.turn.executionGeneration,
      }),
    ).toMatchObject({ enrollment: { id: f.enrollmentId } });
    const [used] = await shared.admin`select grant_value.status
      from organization_user_resource_grants grant_value
      join session_attempt_connected_machine_authorizations authorization_value
        on authorization_value.grant_id = grant_value.id
      where authorization_value.attempt_id = ${first.attemptId}`;
    expect(used).toMatchObject({ status: "consumed" });

    // A replacement attempt of the same message is still covered.
    await recover(f.workspaceId, session.id, first.attemptId);
    const second = await claimTurn(f.workspaceId, session.id);
    expect(second.turn.id).toBe(first.turn.id);
    expect(second.attemptId).not.toBe(first.attemptId);
    expect(
      await resolvePersonalMachineRouteForAttempt(client.db, {
        ...runtime,
        attemptId: second.attemptId,
        executionGeneration: second.turn.executionGeneration,
      }),
    ).toMatchObject({ enrollment: { id: f.enrollmentId } });
    // The transient capability that let the check read the receipt is gone.
    const [leftover] = await shared.admin`select count(*)::int as count
      from opengeni_private.personal_resource_delegation_capabilities
      where capability_kind = 'resolve'`;
    expect(leftover).toMatchObject({ count: 0 });

    // The approval was for that message only.
    await completeTurn(f.workspaceId, session.id, second);
    await submitWithoutApproval(f, session.id, "Keep going");
    expect(await rejectedClaimCause(f.workspaceId, session.id)).toMatchObject({
      sqlState: "42501",
      message: "personal machine use requires explicit grant",
    });
  }, 120_000);

  test("in another workspace it waits until the owner turns it on there, for private and shared chats alike", async () => {
    const f = await fixture();
    const [owner] = await shared.admin`select personal_workspace_id from organization_memberships
      where account_id = ${f.accountId} and subject_id = ${f.owner}`;
    expect(owner!.personal_workspace_id).not.toBe(f.workspaceId);
    // Connected from the owner's Personal workspace, so not on here yet.
    await shared.admin`update enrollments set origin_workspace_id = ${owner!.personal_workspace_id}
      where id = ${f.enrollmentId}`;
    const session = await chatOnOwnersMachine(f);
    await submitWithoutApproval(f, session.id, "Keep going");
    expect(await rejectedClaimCause(f.workspaceId, session.id)).toMatchObject({
      sqlState: "42501",
      message: "personal machine use requires explicit grant",
    });
    // Standing permission for either kind of chat turns it on for both.
    const [chat] = await shared.admin`select visibility from sessions where id = ${session.id}`;
    await turnOnHere(
      f,
      f.enrollmentId,
      chat!.visibility === "user_private" ? "workspace_shared" : "user_private",
    );
    expect((await claim(f.workspaceId, session.id)).turnId).toBeTruthy();
  }, 120_000);

  test("allowing it in another workspace turns it on there, so the owner's later chats run without asking", async () => {
    const f = await fixture();
    const [owner] = await shared.admin`select personal_workspace_id from organization_memberships
      where account_id = ${f.accountId} and subject_id = ${f.owner}`;
    await shared.admin`update enrollments set origin_workspace_id = ${owner!.personal_workspace_id}
      where id = ${f.enrollmentId}`;
    const first = await chatOnOwnersMachine(f);
    const allowed = await submitAs(f, first.id, f.owner, "Use my machine", "send", "always");
    expect((await claim(f.workspaceId, first.id)).turnId).toBe(allowed.turnId);
    expect(
      (await standingGrants(f, f.enrollmentId)).filter((grant) => grant.status === "active"),
    ).toHaveLength(1);
    const later = await chatOnOwnersMachine(f);
    const sent = await submitWithoutApproval(f, later.id, "Keep going");
    expect((await claim(f.workspaceId, later.id)).turnId).toBe(sent.turnId);
  }, 120_000);

  test("an owner's message sent for one machine runs on their other machine where that one is on", async () => {
    const f = await fixture();
    const [other] = await app.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${f.accountId}, true),
        set_config('opengeni.workspace_id', ${f.workspaceId}, true), set_config('opengeni.subject_id', ${f.owner}, true)`;
      return await tx<Array<{ enrollmentId: string; sandboxId: string }>>`
        select enrollment_id as "enrollmentId", sandbox_id as "sandboxId"
        from finalize_scoped_enrollment(${f.accountId}::uuid, ${f.workspaceId}::uuid, 'user',
          ${`ed25519:other-${crypto.randomUUID()}`}, true, false, 'linux', 'x86_64', 'Home server', false)`;
    });
    const session = await chatOnOwnersMachine(f);
    const sent = await submitAs(f, session.id, f.owner, "Build it here");
    expect(
      await setActiveSandbox(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId: session.id,
        subjectId: f.owner,
        expectedEpoch: session.activeEpoch + 1,
        targetSandboxId: other!.sandboxId,
      }),
    ).toMatchObject({ swapped: true });
    expect(
      await getSessionMachineAccess(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId: session.id,
        subjectId: f.owner,
      }),
    ).toMatchObject({ sandboxId: other!.sandboxId, queuedTurnNotApprovedHere: false });
    expect((await claim(f.workspaceId, session.id)).turnId).toBe(sent.turnId);
  }, 120_000);

  test("another member's message still waits for the owner where the machine is on", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    await turnOnHere(f, f.enrollmentId, "workspace_shared");
    const message = await submitAs(f, session.id, f.member, "Member: please check the logs");
    expect(message).toMatchObject({ waitsForMachineOwner: true });
  }, 120_000);

  test("a message waiting for the owner leaves a cap-paused goal paused; the owner's resumes it", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    await shared.admin`insert into session_goals (
        account_id, workspace_id, session_id, status, paused_reason, text, version
      ) values (${f.accountId}, ${f.workspaceId}, ${session.id}, 'paused',
        'max_auto_continuations', 'Ship the build fix', 1)`;
    const goalState = async (turnId: string) => {
      const [row] = await shared.admin<Array<{ snapshot: string; goal: string; resumed: number }>>`
        select t.goal_snapshot ->> 'state' as snapshot,
          (select status from session_goals where session_id = t.session_id) as goal,
          (select count(*)::int from session_events
            where session_id = t.session_id and type = 'goal.resumed') as resumed
        from session_turns t where t.id = ${turnId}`;
      return row;
    };
    const waiting = await submitAs(f, session.id, f.member, "Member: is it done?");
    expect(waiting).toMatchObject({ waitsForMachineOwner: true });
    expect(await goalState(waiting.turnId)).toEqual({
      snapshot: "paused",
      goal: "paused",
      resumed: 0,
    });
    const own = await submitAs(f, session.id, f.owner, "Owner: carry on");
    expect(own).toMatchObject({ waitsForMachineOwner: false });
    expect(await goalState(own.turnId)).toEqual({ snapshot: "active", goal: "active", resumed: 1 });
  }, 120_000);
});

describe("messages from other people on a personal machine", () => {
  test("another member's message and Steer wait for the owner without stopping, blocking or starving the owner's turns", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    const first = await submitAs(f, session.id, f.owner, "Owner task one");
    expect(first.waitsForMachineOwner).toBe(false);
    const ownerTurn = await claimTurn(f.workspaceId, session.id);
    expect(ownerTurn.turn.id).toBe(first.turnId);

    // Another member writes in, then steers, while the owner's turn runs.
    const message = await submitAs(f, session.id, f.member, "Member: please check the logs");
    const steer = await submitAs(f, session.id, f.member, "Member: also restart it", "steer");
    for (const result of [message, steer]) {
      expect(result).toMatchObject({
        waitsForMachineOwner: true,
        routing: "queued_for_execution",
        interruptionCount: 0,
      });
      expect(result.turn.metadata).not.toMatchObject({ delivery: "steer" });
    }
    // The owner's running turn keeps running: nothing asks it to hand over.
    const [running] = await shared.admin`select session.active_turn_id, turn.status
      from sessions session join session_turns turn on turn.id = ${ownerTurn.turn.id}
      where session.id = ${session.id}`;
    expect(running).toMatchObject({ active_turn_id: ownerTurn.turn.id, status: "running" });
    expect(await pendingSteer(f, session.id, ownerTurn.turn.id)).toBe(false);
    expect(await handOverAtModelStep(f.workspaceId, session.id, ownerTurn)).toMatchObject({
      action: "pending_steer_withdrawn",
    });

    // The owner's turn finishes. The waiting messages are not work, so the
    // chat goes idle rather than claiming and refusing them.
    await completeTurn(f.workspaceId, session.id, ownerTurn);
    const [idle] =
      await shared.admin`select status, admission_block from sessions where id = ${session.id}`;
    expect(idle).toMatchObject({ status: "idle", admission_block: null });
    expect(await peekSessionWork(client.db, f.workspaceId, session.id)).not.toEqual({
      kind: "runnable",
    });
    expect(await claimOutcome(f.workspaceId, session.id)).toEqual({
      action: "unclaimed",
      reason: "no-work",
    });
    expect(
      await getSessionMachineAccess(client.db, { ...f, sessionId: session.id, subjectId: f.owner }),
    ).toMatchObject({ waitingMessages: [{ isYou: false, messages: 2 }] });
    expect(
      await getSessionMachineAccess(client.db, {
        ...f,
        sessionId: session.id,
        subjectId: f.member,
      }),
    ).toMatchObject({ waitingMessages: [{ isYou: true, messages: 2 }] });

    // The owner's next message runs at once and brings both messages to the
    // agent, in the order they were sent, ahead of the owner's own words.
    const followUp = await submitAs(f, session.id, f.owner, "Do what they asked");
    expect(followUp).toMatchObject({
      waitsForMachineOwner: false,
      routing: "accepted_for_execution",
    });
    const ownerFollowUp = await claimTurn(f.workspaceId, session.id);
    expect(ownerFollowUp.turn.id).toBe(followUp.turnId);
    const history = await shared.admin<Array<{ turn_id: string; item: string }>>`
      select turn_id, item_ordered::text as item from session_history_items
      where session_id = ${session.id} and turn_id in ${shared.admin([
        message.turnId,
        steer.turnId,
        followUp.turnId,
      ])}
      order by position`;
    expect(history.map((row) => row.turn_id)).toEqual([
      message.turnId,
      steer.turnId,
      followUp.turnId,
    ]);
    expect(history[0]!.item).toContain("Member: please check the logs");
    expect(history[1]!.item).toContain("Member: also restart it");
    for (const row of history.slice(0, 2)) {
      expect(row.item).toContain(WAITED_FOR_MACHINE_OWNER_MODEL_CONTEXT);
    }
    expect(history[2]!.item).not.toContain(WAITED_FOR_MACHINE_OWNER_MODEL_CONTEXT);
    const absorbed = await shared.admin`select id, status from session_turns
      where id in ${shared.admin([message.turnId, steer.turnId])} order by created_at`;
    expect(absorbed.map((row) => row.status)).toEqual(["superseded", "superseded"]);
    const superseded = await shared.admin`select turn_id, payload from session_events
      where session_id = ${session.id} and type = 'turn.superseded'
        and turn_id in ${shared.admin([message.turnId, steer.turnId])}`;
    expect(superseded).toHaveLength(2);
    for (const event of superseded) {
      expect(event.payload).toMatchObject({
        reason: "steer",
        targetTurnId: followUp.turnId,
        beforeAttempt: true,
      });
    }
    expect(
      await shared.admin`select id from session_turn_attempts
        where turn_id in ${shared.admin([message.turnId, steer.turnId])}`,
    ).toHaveLength(0);
    expect(await pendingSteer(f, session.id, ownerFollowUp.turn.id)).toBe(false);
    expect(
      await getSessionMachineAccess(client.db, { ...f, sessionId: session.id, subjectId: f.owner }),
    ).toMatchObject({ waitingMessages: [] });

    // And the owner keeps working normally afterwards.
    await completeTurn(f.workspaceId, session.id, ownerFollowUp);
    const third = await submitAs(f, session.id, f.owner, "Owner task three");
    expect((await claimTurn(f.workspaceId, session.id)).turn.id).toBe(third.turnId);
    const [chat] =
      await shared.admin`select admission_block from sessions where id = ${session.id}`;
    expect(chat).toMatchObject({ admission_block: null });
  }, 120_000);

  test("a waiting message cannot be sent now, and an older queued Steer from it never interrupts the owner", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    await submitAs(f, session.id, f.owner, "Owner task");
    const ownerTurn = await claimTurn(f.workspaceId, session.id);
    const waiting = await submitAs(f, session.id, f.member, "Member: look at this");
    for (const subjectId of [f.owner, f.member]) {
      await expect(
        withWorkspaceSubjectSessionActivityRls(client.db, f.workspaceId, subjectId, (db) =>
          db.transaction((tx) =>
            steerQueuedTurnInTransaction(tx as unknown as typeof db, {
              accountId: f.accountId,
              workspaceId: f.workspaceId,
              sessionId: session.id,
              turnId: waiting.turnId,
              expectedTurnVersion: waiting.turn.version,
              actor: { type: "human", subjectId },
              operationKey: crypto.randomUUID(),
            }),
          ),
        ),
      ).rejects.toMatchObject({ code: "WAITING_FOR_MACHINE_OWNER" });
    }
    // A Steer another member queued before messages waited is no longer a
    // pending Steer for the owner's turn either.
    await shared.admin`update session_turns
      set metadata = metadata || '{"delivery":"steer"}'::jsonb where id = ${waiting.turnId}`;
    expect(await pendingSteer(f, session.id, ownerTurn.turn.id)).toBe(false);
    expect(await handOverAtModelStep(f.workspaceId, session.id, ownerTurn)).toMatchObject({
      action: "pending_steer_withdrawn",
    });
    const [turn] =
      await shared.admin`select status from session_turns where id = ${ownerTurn.turn.id}`;
    expect(turn).toMatchObject({ status: "running" });

    // Nor does it end the owner's turn while that waits for capacity.
    const attemptId = ownerTurn.attemptId;
    const scope = { accountId: f.accountId, workspaceId: f.workspaceId, sessionId: session.id };
    const armed = await armSubscriptionCoreCapacityWait(client.db, "codex", {
      ...scope,
      turnId: ownerTurn.turn.id,
      attemptId,
      waitReason: "no_eligible_capacity",
      earliestResetAt: null,
      failurePayload: { code: "subscription_capacity_unavailable" },
    });
    expect(armed.action).toBe("waiting");
    expect(
      await resolveWaitingSteer(client.db, { ...scope, turnId: ownerTurn.turn.id }),
    ).toBeNull();
  }, 120_000);

  test("a waiting Steer between two of the owner's leaves the newest in charge", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    const older = await submitAs(f, session.id, f.owner, "Owner older", "steer");
    // The member Steers while the chat is off the machine, so that Steer
    // stands between the owner's two in the queue.
    const move = async (targetSandboxId: string | null, moves: number) =>
      expect(
        await setActiveSandbox(client.db, {
          accountId: f.accountId,
          workspaceId: f.workspaceId,
          sessionId: session.id,
          subjectId: f.owner,
          expectedEpoch: session.activeEpoch + moves,
          targetSandboxId,
        }),
      ).toMatchObject({ swapped: true });
    await move(null, 1);
    const waiting = await submitAs(f, session.id, f.member, "Member between", "steer");
    await move(f.sandboxId, 2);
    const newest = await submitAs(f, session.id, f.owner, "Owner newest", "steer");
    const positions = await shared.admin`select id from session_turns
      where session_id = ${session.id} and status = 'queued' order by position`;
    expect(positions.map((row) => row.id)).toEqual([newest.turnId, waiting.turnId, older.turnId]);

    const first = await claimTurn(f.workspaceId, session.id);
    expect(first.turn.id).toBe(older.turnId);
    expect(await pendingSteer(f, session.id, first.turn.id)).toBe(true);
    await applySessionTurnSettlement(client.db, f.workspaceId, {
      sessionId: session.id,
      turnId: first.turn.id,
      triggerEventId: first.turn.triggerEventId,
      attemptId: first.attemptId,
      turnStatus: "superseded",
      sessionStatus: "queued",
      activeTurnId: null,
      requirePendingSteer: true,
      events: [],
    });
    const last = await claimTurn(f.workspaceId, session.id);
    expect(last.turn.id).toBe(newest.turnId);
    expect(await pendingSteer(f, session.id, last.turn.id)).toBe(false);
    const read = (await getActiveSessionHistoryItems(client.db, f.workspaceId, session.id)).flatMap(
      (row) => JSON.stringify(row.item).match(/Owner older|Member between|Owner newest/g) ?? [],
    );
    expect(read).toEqual(["Owner older", "Member between", "Owner newest"]);
    await completeTurn(f.workspaceId, session.id, last);
    expect((await claimOutcome(f.workspaceId, session.id)).action).toBe("unclaimed");
  }, 120_000);

  test.each(["send", "steer"] as const)(
    "a waiting message whose sender left is not read by the owner's %s",
    async (delivery) => {
      const f = await fixture();
      const session = await chatOnOwnersMachine(f);
      const waiting = await submitAs(f, session.id, f.member, "Member left", "send");
      await shared.admin`delete from workspace_memberships
        where workspace_id = ${f.workspaceId} and subject_id = ${f.member}`;
      const own = await submitAs(f, session.id, f.owner, "Owner next", delivery);
      const claimed = await claimTurn(f.workspaceId, session.id);
      expect(claimed.turn.id).toBe(own.turnId);
      const read = (
        await getActiveSessionHistoryItems(client.db, f.workspaceId, session.id)
      ).flatMap((row) => JSON.stringify(row.item).match(/Member left|Owner next/g) ?? []);
      expect(read).toEqual(["Owner next"]);
      const [ended] = await shared.admin`select status, cancel_reason from session_turns
        where id = ${waiting.turnId}`;
      expect(ended).toMatchObject({ status: "cancelled", cancel_reason: "authority_changed" });
      await completeTurn(f.workspaceId, session.id, claimed);
      expect((await claimOutcome(f.workspaceId, session.id)).action).toBe("unclaimed");
    },
    120_000,
  );

  test("the owner's Steer still waiting for the machine's approval is read by their newer one", async () => {
    const f = await fixture();
    await turnOffHere(f, f.enrollmentId);
    const session = await chatOnOwnersMachine(f);
    const older = await submitWithoutApproval(f, session.id, "Owner older", "steer");
    const peek = await peekSessionWork(client.db, f.workspaceId, session.id, true);
    if (peek.kind !== "runnable" || !peek.admissionFence) throw new Error("expected runnable");
    expect(await rejectedClaimCause(f.workspaceId, session.id)).toMatchObject({
      message: "personal machine use requires explicit grant",
    });
    expect(
      await blockSessionWorkBeforeAttemptClaim(client.db, f.workspaceId, {
        accountId: f.accountId,
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        attemptId: crypto.randomUUID(),
        fence: peek.admissionFence,
        wakeRevision: peek.admissionWakeRevision!,
        reason: "personal_resource_grant_required",
        sqlState: "42501",
        turnIds: [older.turnId],
      }),
    ).toMatchObject({ action: "blocked" });
    const waiting = await submitAs(f, session.id, f.member, "Member between", "steer");
    const newest = await submitAs(f, session.id, f.owner, "Owner newest", "steer", "once");

    const claimed = await claimTurn(f.workspaceId, session.id);
    expect(claimed.turn.id).toBe(newest.turnId);
    expect(await pendingSteer(f, session.id, newest.turnId)).toBe(false);
    const items = (await getActiveSessionHistoryItems(client.db, f.workspaceId, session.id)).map(
      (row) => JSON.stringify(row.item),
    );
    expect(
      items.flatMap((item) => item.match(/Owner older|Member between|Owner newest/g) ?? []),
    ).toEqual(["Owner older", "Member between", "Owner newest"]);
    // Only the member's message says that it waited for the owner.
    expect(items.map((item) => item.includes(WAITED_FOR_MACHINE_OWNER_MODEL_CONTEXT))).toEqual([
      false,
      true,
      false,
    ]);
    const read = await shared.admin`select status from session_turns
      where id in ${shared.admin([older.turnId, waiting.turnId])}`;
    expect(read.map((row) => row.status)).toEqual(["superseded", "superseded"]);
    await completeTurn(f.workspaceId, session.id, claimed);
    // Approving the machine afterwards starts nothing.
    await turnOnHere(f, f.enrollmentId, "workspace_shared");
    await turnOnHere(f, f.enrollmentId, "user_private");
    expect((await claimOutcome(f.workspaceId, session.id)).action).toBe("unclaimed");
  }, 120_000);

  test("another member's agent cannot steer a chat on the owner's personal machine", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    await submitAs(f, session.id, f.owner, "Owner task");
    const ownerTurn = await claimTurn(f.workspaceId, session.id);
    const memberChat = await createSession(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      initialMessage: "",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId: f.member },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await submitAs(f, memberChat.id, f.member, "Coordinate with the build chat");
    const memberAgent = await claimTurn(f.workspaceId, memberChat.id);
    await expect(
      withWorkspaceSessionActivityRls(client.db, f.workspaceId, (db) =>
        db.transaction((tx) =>
          steerAgentSessionInTransaction(tx as unknown as typeof db, {
            accountId: f.accountId,
            workspaceId: f.workspaceId,
            targetSessionId: session.id,
            actor: {
              type: "agent_attempt",
              sessionId: memberChat.id,
              turnId: memberAgent.turn.id,
              attemptId: memberAgent.attemptId,
              executionGeneration: memberAgent.turn.executionGeneration,
            },
            operationKey: crypto.randomUUID(),
            instruction: "Stop and do this instead",
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: "PERSONAL_MACHINE_OWNER_REQUIRED" });
    const [turn] =
      await shared.admin`select status from session_turns where id = ${ownerTurn.turn.id}`;
    expect(turn).toMatchObject({ status: "running" });
    expect(
      await shared.admin`select id from session_system_updates
        where session_id = ${session.id} and kind = 'agent_steer_instruction'`,
    ).toHaveLength(0);
    expect(await pendingSteer(f, session.id, ownerTurn.turn.id)).toBe(false);
  }, 120_000);

  test("until the machine-owner lookup is granted, nothing waits and nothing claims it does", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    const lookup = "opengeni_private.session_machine_owner_subject_v1(uuid, uuid, uuid)";
    await shared.admin.unsafe(`REVOKE EXECUTE ON FUNCTION ${lookup} FROM opengeni_app`);
    try {
      await submitAs(f, session.id, f.owner, "Owner task");
      const ownerTurn = await claimTurn(f.workspaceId, session.id);
      const message = await submitAs(f, session.id, f.member, "Member: please check the logs");
      expect(message.waitsForMachineOwner).toBe(false);
      expect(await pendingSteer(f, session.id, ownerTurn.turn.id)).toBe(false);
      const access = await getSessionMachineAccess(client.db, {
        ...f,
        sessionId: session.id,
        subjectId: f.owner,
      });
      expect(access).not.toBeNull();
      expect(access).not.toHaveProperty("waitingMessages");
    } finally {
      await grantDeferredRuntimeAccess(shared.admin);
    }
  }, 120_000);
});

describe("turning a personal machine off in a workspace", () => {
  type Attempt = { turnId: string; attemptId: string; executionGeneration: number };

  const attemptOf = (claimed: Awaited<ReturnType<typeof claimTurn>>): Attempt => ({
    turnId: claimed.turn.id,
    attemptId: claimed.attemptId,
    executionGeneration: claimed.turn.executionGeneration,
  });

  /** What a worker does right before each use of the machine. */
  const use = (
    f: Fixture,
    sessionId: string,
    attempt: Attempt,
    subjectId: string | null = f.owner,
    enrollmentId = f.enrollmentId,
  ) =>
    resolvePersonalMachineConnectionForAttempt(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      sessionId,
      subjectId,
      ...attempt,
      enrollmentId,
    });

  async function refusal(work: Promise<unknown>): Promise<unknown> {
    try {
      await work;
    } catch (error) {
      return error;
    }
    throw new Error("expected a refusal");
  }

  /** Released workers match the message and SQLSTATE; the DETAIL is new. */
  function expectTurnedOff(error: unknown) {
    expect(nestedPostgresSqlState(error)).toBe("42501");
    expect(nestedPostgresMessage(error)).toBe("personal machine authority is no longer live");
    expect(isPersonalMachineAccessRefusal(error)).toBe(true);
    expect(isPersonalMachineTurnedOffRefusal(error)).toBe(true);
  }

  const access = (f: Fixture, sessionId: string, subjectId = f.owner) =>
    getSessionMachineAccess(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      sessionId,
      subjectId,
    });

  async function allowChat(f: Fixture, sessionId: string, epochsAhead = 0) {
    const [chat] = await shared.admin`select authority_epoch, visibility from sessions
      where id = ${sessionId}`;
    return await issueSelfUserResourceGrant(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      subjectId: f.owner,
      authorityId: await machineAuthorityId(f.enrollmentId),
      resourceKind: "connected_machine",
      mode: "session",
      context: chat!.visibility,
      sessionId,
      expectedAuthorityEpoch: Number(chat!.authority_epoch) + epochsAhead,
      workspaceSharedAcknowledged: true,
    });
  }

  /** A message that waits because its machine isn't allowed. */
  const needsPermission = {
    sqlState: "42501",
    message: "personal machine use requires explicit grant",
  };

  const chatGrants = async (f: Fixture) => [
    ...(await shared.admin`select mode, status from organization_user_resource_grants
      where authority_id = ${await machineAuthorityId(f.enrollmentId)}
        and workspace_id = ${f.workspaceId} and mode <> 'always' order by created_at`),
  ];

  const release = (f: Fixture, sessionId: string) =>
    releaseSessionAdmissionBlocksAfterAccessChange(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      change: "personal_resource",
      sessionIds: [sessionId],
    });

  for (const mode of ["session", "once"] as const) {
    test(`stops a running turn allowed for its chat (${mode}) and the next message`, async () => {
      const f = await fixture();
      const session = await chatOnOwnersMachine(f);
      await submitAs(f, session.id, f.owner, "Build it", "send", mode);
      const running = await claimTurn(f.workspaceId, session.id);
      expect(await use(f, session.id, attemptOf(running))).toMatchObject({ id: f.enrollmentId });
      expect(await access(f, session.id)).toMatchObject({ turnedOffHere: false });

      await turnOffHere(f, f.enrollmentId);
      expect((await chatGrants(f)).map((grant) => grant.status)).toEqual(["revoked"]);
      expectTurnedOff(await refusal(use(f, session.id, attemptOf(running))));
      expect(await access(f, session.id)).toMatchObject({ turnedOffHere: true, isOwner: true });
      expect(await access(f, session.id, f.member)).toMatchObject({ turnedOffHere: true });

      await completeTurn(f.workspaceId, session.id, running);
      await submitWithoutApproval(f, session.id, "And test it");
      expect(await rejectedClaimCause(f.workspaceId, session.id)).toMatchObject(needsPermission);
      expect(await access(f, session.id)).toMatchObject({ turnedOffHere: true });

      // Turning it on again gives the chat's own permission back to nobody.
      await turnOnHere(f, f.enrollmentId, "workspace_shared");
      expect((await chatGrants(f)).map((grant) => grant.status)).toEqual(["revoked"]);
      expect(await access(f, session.id)).toMatchObject({ turnedOffHere: false });
      expect((await claimTurn(f.workspaceId, session.id)).action).toBe("claimed");
    }, 120_000);
  }

  test("allowing one chat afterwards works, starts its saved message and leaves other chats off", async () => {
    const f = await fixture();
    const [allowed, other] = [await chatOnOwnersMachine(f), await chatOnOwnersMachine(f)];
    await submitAs(f, allowed.id, f.owner, "One");
    await completeTurn(f.workspaceId, allowed.id, await claimTurn(f.workspaceId, allowed.id));
    await turnOffHere(f, f.enrollmentId);
    await submitWithoutApproval(f, allowed.id, "Two");
    await submitWithoutApproval(f, other.id, "Three");
    await rejectedClaimCause(f.workspaceId, allowed.id);

    await allowChat(f, allowed.id);
    await release(f, allowed.id);
    const started = await claimTurn(f.workspaceId, allowed.id);
    expect(await use(f, allowed.id, attemptOf(started))).toMatchObject({ id: f.enrollmentId });
    expect(await access(f, allowed.id)).toMatchObject({ turnedOffHere: false });
    expect(await access(f, other.id)).toMatchObject({ turnedOffHere: true });
    expect(await rejectedClaimCause(f.workspaceId, other.id)).toMatchObject(needsPermission);
    // Off again ends the new permission too, though the machine is off already
    // for everything else.
    await turnOffHere(f, f.enrollmentId);
    expectTurnedOff(await refusal(use(f, allowed.id, attemptOf(started))));
  }, 120_000);

  test("ends another person's turn the owner had moved onto it, until the owner moves it again", async () => {
    const f = await fixture();
    const session = await createSession(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      initialMessage: "Continue on the selected machine",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId: f.member },
      subjectId: f.member,
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      visibility: "workspace_shared",
    } as never);
    await initializeSessionStartAtomically(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      sessionId: session.id,
      reasoningEffortFallback: "medium",
      createdEventPayload: {},
    } as never);
    const running = await claim(f.workspaceId, session.id);
    const move = (expectedEpoch: number) =>
      setActiveSandbox(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId: session.id,
        subjectId: f.owner,
        expectedEpoch,
        targetSandboxId: f.sandboxId,
        consentToCurrentTurn: true,
      });
    expect(await move(session.activeEpoch)).toMatchObject({ swapped: true });
    expect(await use(f, session.id, running, f.member)).toMatchObject({ id: f.enrollmentId });
    expect(
      await countOwnMachineChats(client.db, {
        workspaceId: f.workspaceId,
        subjectId: f.owner,
        sandboxId: f.sandboxId,
        allowedSessionIds: [],
      }),
    ).toEqual({ count: 1, working: 1 });

    await turnOffHere(f, f.enrollmentId);
    expectTurnedOff(await refusal(use(f, session.id, running, f.member)));
    // On again: the old move stays ended.
    await turnOnHere(f, f.enrollmentId, "workspace_shared");
    expect(await use(f, session.id, running, f.member).catch(() => null)).toBeNull();
    // The owner's next move is a new permission, also while it is off.
    await turnOffHere(f, f.enrollmentId);
    await shared.admin`update organization_user_resource_grants set status = 'revoked',
      revoked_at = coalesce(revoked_at, clock_timestamp())
      where authority_id = ${await machineAuthorityId(f.enrollmentId)} and status = 'active'`;
    expect(await move(session.activeEpoch + 1)).toMatchObject({ swapped: true });
    expect(await use(f, session.id, running, f.member)).toMatchObject({ id: f.enrollmentId });
  }, 120_000);

  test("a chat moved onto it mid-turn loses it, and its replacement attempt waits", async () => {
    const scenario = await agentMovedTurn();
    const { f, other, session, grant, runtime } = scenario;
    await moveAndRecover(scenario);
    const second = await claim(f.workspaceId, session.id);
    expect(await use(f, session.id, second, f.owner, other.enrollmentId)).toMatchObject({
      id: other.enrollmentId,
    });
    await revokeSelfUserResourceGrant(client.db, { ...runtime, grantId: grant.grantId });
    expectTurnedOff(await refusal(use(f, session.id, second, f.owner, other.enrollmentId)));
    // The machine it started on is another switch.
    expect((await chatGrants(f)).map((each) => each.status)).toEqual(["active"]);
    await recover(f.workspaceId, session.id, second.attemptId);
    expect(await rejectedClaimCause(f.workspaceId, session.id)).toMatchObject({
      sqlState: "OG002",
    });
  }, 120_000);

  test("one switch per chat context: the last one off ends the chats' permissions", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    const revoke = (grantId: string) =>
      revokeSelfUserResourceGrant(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        subjectId: f.owner,
        grantId,
      });
    const mine = await turnOnHere(f, f.enrollmentId, "user_private");
    const everyone = await turnOnHere(f, f.enrollmentId, "workspace_shared");
    await allowChat(f, session.id);
    await revoke(mine.grantId);
    expect((await chatGrants(f)).map((each) => each.status)).toEqual(["active"]);
    await revoke(everyone.grantId);
    expect((await chatGrants(f)).map((each) => each.status)).toEqual(["revoked"]);
    // Taking the same one back again changes nothing.
    await allowChat(f, session.id);
    await revoke(everyone.grantId);
    expect((await chatGrants(f)).map((each) => each.status)).toEqual(["revoked", "active"]);
  }, 120_000);

  test("an ordinary message renews the chat's permission, but never undoes off", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    // Never turned off: a chat whose first consent was lost recovers with it.
    expect((await submitRenewal(f, session.id, "One")).turn.personalResources).toMatchObject({
      mode: "session",
      resourceKinds: ["connected_machine"],
    });
    const running = await claimTurn(f.workspaceId, session.id);
    expect(await use(f, session.id, attemptOf(running))).toMatchObject({ id: f.enrollmentId });
    await turnOffHere(f, f.enrollmentId);
    await completeTurn(f.workspaceId, session.id, running);

    // Accepted without it, so it waits like any message without permission.
    const waiting = await submitRenewal(f, session.id, "Two");
    expect(waiting.turn.personalResources ?? null).toBeNull();
    expect(
      await shared.admin`select id from session_events
        where turn_id = ${waiting.turn.id} and type = 'session.personal_resources.attached'`,
    ).toHaveLength(0);
    expect((await chatGrants(f)).map((grant) => grant.status)).toEqual(["revoked"]);
    expect(await access(f, session.id)).toMatchObject({ turnedOffHere: true });
    expect(await rejectedClaimCause(f.workspaceId, session.id)).toMatchObject(needsPermission);

    // Allowing the chat starts it, and later ordinary messages keep working.
    await allowChat(f, session.id);
    await release(f, session.id);
    await completeTurn(f.workspaceId, session.id, await claimTurn(f.workspaceId, session.id));
    await submitRenewal(f, session.id, "Three");
    const third = await claimTurn(f.workspaceId, session.id);
    expect(await use(f, session.id, attemptOf(third))).toMatchObject({ id: f.enrollmentId });
    expect((await chatGrants(f)).map((grant) => grant.status)).toEqual(["revoked", "active"]);
  }, 120_000);

  /** The chat also uses the owner's own Rig. */
  async function useOwnRig(f: Fixture, sessionId: string) {
    const rig = await createRig(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      scope: "user",
      subjectId: f.owner,
      name: `My rig ${sessionId}`,
      createdBy: f.owner,
    });
    await shared.admin`update sessions set rig_id = ${rig.id},
      rig_version_id = (select id from rig_versions where rig_id = ${rig.id} and active)
      where id = ${sessionId}`;
  }

  test("after Allow, an ordinary message attaches the machine and the owner's own Rig again", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    await useOwnRig(f, session.id);
    expect((await submitRenewal(f, session.id, "One")).turn.personalResources).toMatchObject({
      resourceKinds: ["connected_machine", "rig"],
    });
    await completeTurn(f.workspaceId, session.id, await claimTurn(f.workspaceId, session.id));
    await turnOffHere(f, f.enrollmentId);

    await allowChat(f, session.id);
    expect((await submitRenewal(f, session.id, "Two")).turn.personalResources).toMatchObject({
      resourceKinds: ["connected_machine", "rig"],
    });
    const second = await claimTurn(f.workspaceId, session.id);
    expect(await use(f, session.id, attemptOf(second))).toMatchObject({ id: f.enrollmentId });
    // The same permission, renewed; no second one.
    expect((await chatGrants(f)).map((grant) => grant.status)).toEqual(["revoked", "active"]);
  }, 120_000);

  for (const rig of [true, false]) {
    for (const by of ["allowing the chat", "turning it on again"] as const) {
      test(`messages waiting since before ${by} run, in order${rig ? ", with the owner's own Rig" : ""}`, async () => {
        const f = await fixture();
        const session = await chatOnOwnersMachine(f);
        if (rig) await useOwnRig(f, session.id);
        await submitRenewal(f, session.id, "One");
        const running = await claimTurn(f.workspaceId, session.id);
        // Saved while the machine was on, with its approval attached.
        const before = await submitRenewal(f, session.id, "Two");
        await turnOffHere(f, f.enrollmentId);
        const after = await submitRenewal(f, session.id, "Three");
        expect(after.turn.personalResources ?? null).toEqual(
          rig ? expect.objectContaining({ resourceKinds: ["rig"], resourceCount: 1 }) : null,
        );
        await completeTurn(f.workspaceId, session.id, running);

        // It waits for the machine, and the notice can say so.
        expect(await rejectedClaimCause(f.workspaceId, session.id)).toMatchObject({
          sqlState: "OG002",
          message: "matching personal-resource grant required",
        });
        expect(await access(f, session.id)).toMatchObject({
          turnedOffHere: true,
          queuedTurnBlocked: false,
          queuedTurnNotApprovedHere: false,
        });

        if (by === "allowing the chat") await allowChat(f, session.id);
        else await turnOnHere(f, f.enrollmentId, "workspace_shared");
        await release(f, session.id);
        for (const saved of [before, after]) {
          const started = await claimTurn(f.workspaceId, session.id);
          expect(started.turn.id).toBe(saved.turnId);
          expect(await use(f, session.id, attemptOf(started))).toMatchObject({
            id: f.enrollmentId,
          });
          await completeTurn(f.workspaceId, session.id, started);
        }
      }, 120_000);
    }
  }

  test("a waiting message with the owner's own Rig is refused for the machine, not the person", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    await useOwnRig(f, session.id);
    await turnOffHere(f, f.enrollmentId);
    await submitRenewal(f, session.id, "One");
    expect(await rejectedClaimCause(f.workspaceId, session.id)).toMatchObject({
      sqlState: "OG002",
    });
    expect(await access(f, session.id)).toMatchObject({
      turnedOffHere: true,
      queuedTurnNotApprovedHere: false,
    });
  }, 120_000);

  test("what another chat is allowed never counts for this one", async () => {
    const f = await fixture();
    const [mine, other] = [await chatOnOwnersMachine(f), await chatOnOwnersMachine(f)];
    for (const chat of [mine, other]) await useOwnRig(f, chat.id);
    await turnOffHere(f, f.enrollmentId);
    await allowChat(f, other.id);

    expect(await access(f, mine.id)).toMatchObject({ turnedOffHere: true });
    expect((await submitRenewal(f, mine.id, "One")).turn.personalResources).toMatchObject({
      resourceKinds: ["rig"],
    });
    expect(await rejectedClaimCause(f.workspaceId, mine.id)).toMatchObject({ sqlState: "OG002" });
    const grants = await shared.admin`select session_id from organization_user_resource_grants
      where authority_id = ${await machineAuthorityId(f.enrollmentId)} and status = 'active'`;
    expect(grants.map((grant) => grant.session_id)).toEqual([other.id]);
  }, 120_000);

  test("what was allowed before the chat's access changed no longer counts", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    await useOwnRig(f, session.id);
    await turnOffHere(f, f.enrollmentId);
    await allowChat(f, session.id);
    expect(await access(f, session.id)).toMatchObject({ turnedOffHere: false });
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set authority_epoch = authority_epoch + 1,
        execution_authority_epoch = authority_epoch + 1 where id = ${session.id}`;
    });
    expect(await access(f, session.id)).toMatchObject({ turnedOffHere: true });
    expect((await submitRenewal(f, session.id, "One")).turn.personalResources).toMatchObject({
      resourceKinds: ["rig"],
    });
    expect(await rejectedClaimCause(f.workspaceId, session.id)).toMatchObject({
      sqlState: "OG002",
    });
    // Allowing it again is enough.
    await allowChat(f, session.id);
    await claimTurn(f.workspaceId, session.id);
  }, 120_000);

  /** The owner makes the chat private or shares it, as the app does. */
  async function makeVisible(
    f: Fixture,
    sessionId: string,
    targetVisibility: "user_private" | "workspace_shared",
  ) {
    const [chat] = await shared.admin`select authority_epoch from sessions
      where id = ${sessionId}`;
    await transitionSessionVisibility(client.db, {
      workspaceId: f.workspaceId,
      sessionId,
      actorSubjectId: f.owner,
      targetVisibility,
      expectedAuthorityEpoch: Number(chat!.authority_epoch),
      operationKey: crypto.randomUUID(),
    });
  }

  test("allowing a private chat still counts after sharing it, but not the other way round", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    await makeVisible(f, session.id, "user_private");
    await turnOffHere(f, f.enrollmentId);
    await allowChat(f, session.id);
    const runs = async (send: () => Promise<unknown>) => {
      await send();
      const started = await claimTurn(f.workspaceId, session.id);
      expect(await use(f, session.id, attemptOf(started))).toMatchObject({ id: f.enrollmentId });
      await completeTurn(f.workspaceId, session.id, started);
    };
    await runs(() => submitRenewal(f, session.id, "One"));

    await makeVisible(f, session.id, "workspace_shared");
    expect(await access(f, session.id)).toMatchObject({ turnedOffHere: false });
    await runs(() => submitRenewal(f, session.id, "Two"));
    await runs(() => submitWithoutApproval(f, session.id, "Three"));
    // Off still ends it, also for a turn that is running.
    await submitRenewal(f, session.id, "Four");
    const running = await claimTurn(f.workspaceId, session.id);
    await turnOffHere(f, f.enrollmentId);
    expectTurnedOff(await refusal(use(f, session.id, attemptOf(running))));
    await completeTurn(f.workspaceId, session.id, running);

    // Allowed while shared, it ends when the chat is made private.
    await allowChat(f, session.id);
    await runs(() => submitRenewal(f, session.id, "Five"));
    await makeVisible(f, session.id, "user_private");
    expect(await access(f, session.id)).toMatchObject({ turnedOffHere: true });
    await submitRenewal(f, session.id, "Six");
    expect(await rejectedClaimCause(f.workspaceId, session.id)).toMatchObject(needsPermission);
  }, 120_000);

  /** The running turn's agent starts a sub-chat on the machine, as the API does. */
  async function subChat(
    f: Fixture,
    parentSessionId: string,
    parent: Attempt,
    visibility: "user_private" | "workspace_shared",
  ) {
    const child = await withSessionRlsActorContext(
      { subjectId: "worker:first-party-mcp", initiatingHumanSubjectId: f.owner },
      () =>
        createSession(client.db, {
          accountId: f.accountId,
          workspaceId: f.workspaceId,
          initialMessage: "",
          resources: [],
          metadata: {},
          model: "test-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
          visibility,
          parentSessionId,
          createdByActor: { type: "agent_attempt", sessionId: parentSessionId, ...parent },
          subjectId: "worker:first-party-mcp",
        }),
    );
    expect(
      await setActiveSandbox(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId: child.id,
        subjectId: f.owner,
        expectedEpoch: child.activeEpoch,
        targetSandboxId: f.sandboxId,
      }),
    ).toMatchObject({ swapped: true });
    return child.id;
  }

  for (const machine of ["off", "on"] as const) {
    test(`sub-chats use what their private chat was allowed, also once it is shared (machine ${machine})`, async () => {
      // Bound by row security, as here, this routine finds no owner and refuses
      // every private sub-chat. Not what this test is about, so lift it.
      await shared.admin`alter function open_private_child_session_create_capability(
        uuid, uuid, uuid, uuid, uuid, uuid, integer) owner to current_user`;
      const f = await fixture();
      const session = await chatOnOwnersMachine(f);
      await makeVisible(f, session.id, "user_private");
      await turnOffHere(f, f.enrollmentId);
      if (machine === "on") {
        await turnOnHere(f, f.enrollmentId, "user_private");
        await turnOnHere(f, f.enrollmentId, "workspace_shared");
      }
      const allowed = await allowChat(f, session.id);

      /** The main chat's agent starts a sub-chat, and the owner writes to it. */
      const start = async (visibility: "user_private" | "workspace_shared") => {
        await submitRenewal(f, session.id, "Start a sub-chat");
        const parent = await claimTurn(f.workspaceId, session.id);
        await use(f, session.id, attemptOf(parent));
        const child = await subChat(f, session.id, attemptOf(parent), visibility);
        await completeTurn(f.workspaceId, session.id, parent);
        await submitWithoutApproval(f, child, "Build it");
        return child;
      };
      const runs = async (child: string) => {
        const running = await claimTurn(f.workspaceId, child);
        expect(await use(f, child, attemptOf(running))).toMatchObject({ id: f.enrollmentId });
        return running;
      };

      // Private, the main chat's permission reaches a private sub-chat only.
      const own = await start("user_private");
      await completeTurn(f.workspaceId, own, await runs(own));
      if (machine === "off") {
        // Sharing only the sub-chat doesn't take the permission along.
        await makeVisible(f, own, "workspace_shared");
        await submitWithoutApproval(f, own, "Go on");
        expect(await rejectedClaimCause(f.workspaceId, own)).toMatchObject(needsPermission);
      }

      // Shared after Allow: a shared sub-chat gets it too.
      await makeVisible(f, session.id, "workspace_shared");
      const shared1 = await start("workspace_shared");
      const running = await runs(shared1);
      if (machine === "off") {
        const [used] = await shared.admin`select grant_id
          from session_attempt_connected_machine_authorizations
          where attempt_id = ${running.attemptId}`;
        expect(used!.grant_id).toBe(allowed.grantId);
        // Making the main chat private takes it from the sub-chat, also mid-turn.
        await makeVisible(f, session.id, "user_private");
        expect(nestedPostgresSqlState(await refusal(use(f, shared1, attemptOf(running))))).toBe(
          "42501",
        );
      }
      await completeTurn(f.workspaceId, shared1, running);
      if (machine === "off") {
        await submitWithoutApproval(f, shared1, "Go on");
        expect(await rejectedClaimCause(f.workspaceId, shared1)).toMatchObject(needsPermission);
        await makeVisible(f, session.id, "workspace_shared");
      }

      // Shared, then allowed again.
      await allowChat(f, session.id);
      const again = await start("workspace_shared");
      await completeTurn(f.workspaceId, again, await runs(again));
    }, 120_000);
  }

  test("Allow once for a private chat does not reach its shared sub-chats", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    await makeVisible(f, session.id, "user_private");
    await turnOffHere(f, f.enrollmentId);
    await submitAs(f, session.id, f.owner, "Build it once", "send", "once");
    const parent = await claimTurn(f.workspaceId, session.id);
    await use(f, session.id, attemptOf(parent));
    await makeVisible(f, session.id, "workspace_shared");
    const child = await subChat(f, session.id, attemptOf(parent), "workspace_shared");
    await submitWithoutApproval(f, child, "Go on");
    expect(await rejectedClaimCause(f.workspaceId, child)).toMatchObject(needsPermission);
  }, 120_000);

  test("a message waiting for a machine that is removed starts without it", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    await turnOnHere(f, f.enrollmentId, "workspace_shared");
    const sent = await submitRenewal(f, session.id, "Build it");
    expect(sent.turn.personalResources).toMatchObject({ resourceKinds: ["connected_machine"] });
    expect(
      await revokeEnrollment(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        enrollmentId: f.enrollmentId,
      }),
    ).toEqual({ revoked: true });
    const started = await claimTurn(f.workspaceId, session.id);
    expect(started.turn.id).toBe(sent.turnId);
    // The worker describes the machine to the agent only when the chat points at
    // one and this attempt may read it. Neither holds.
    const [chat] = await shared.admin`select active_sandbox_id, sandbox_backend from sessions
      where id = ${session.id}`;
    expect(chat).toMatchObject({ active_sandbox_id: null, sandbox_backend: "none" });
    const runtime = {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      sessionId: session.id,
      subjectId: f.owner,
      ...attemptOf(started),
    };
    expect(await getSandboxForAttempt(client.db, runtime, f.sandboxId)).toBeNull();
    expect(await use(f, session.id, attemptOf(started)).catch(() => null)).toBeNull();
    expect(
      await shared.admin`select enrollment_id from session_attempt_connected_machine_authorizations
        where attempt_id = ${started.attemptId}`,
    ).toHaveLength(0);
  }, 120_000);

  test("a waiting message whose Rig permission was taken back stays refused", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    await useOwnRig(f, session.id);
    // Nothing else is in its way: the machine is on.
    await turnOnHere(f, f.enrollmentId, "workspace_shared");
    const sent = await submitRenewal(f, session.id, "Build it");
    const [rig] = await shared.admin`select grant_id from turn_personal_resource_snapshots
      where turn_id = ${sent.turnId} and resource_kind = 'rig'`;
    await revokeSelfUserResourceGrant(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      subjectId: f.owner,
      grantId: rig!.grant_id as string,
    });
    expect(await rejectedClaimCause(f.workspaceId, session.id)).toMatchObject({
      sqlState: "42501",
      message: "turn-bound personal-resource snapshot is no longer live",
    });
  }, 120_000);

  test("choosing a machine that is off for a new chat allows it there", async () => {
    const f = await fixture();
    await turnOffHere(f, f.enrollmentId);
    const session = await createSession(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      initialMessage: "Build it",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId: f.owner },
      subjectId: f.owner,
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      visibility: "workspace_shared",
      // As every app sends it, without the mark.
      initialPersonalResourceAttachmentIntent: {
        mode: "session",
        expectedAuthorityEpoch: 1,
        workspaceSharedAcknowledged: true,
        sharedOutputWarningVersion: 1,
      },
    } as never);
    expect(
      await setActiveSandbox(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        sessionId: session.id,
        subjectId: f.owner,
        expectedEpoch: session.activeEpoch,
        targetSandboxId: f.sandboxId,
      }),
    ).toMatchObject({ swapped: true });
    await initializeSessionStartAtomically(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      sessionId: session.id,
      reasoningEffortFallback: "medium",
      createdEventPayload: {},
    } as never);
    const started = await claim(f.workspaceId, session.id);
    expect(await use(f, session.id, started)).toMatchObject({ id: f.enrollmentId });
    expect((await chatGrants(f)).map((grant) => grant.status)).toEqual(["active"]);
  }, 120_000);

  test("allowing the chat never runs a message sent for another machine", async () => {
    const { f, other, session, grant, runtime, first } = await agentMovedTurn();
    await revokeSelfUserResourceGrant(client.db, { ...runtime, grantId: grant.grantId });
    await shared.admin`update sessions set active_sandbox_id = ${other.sandboxId},
      active_epoch = active_epoch + 1 where id = ${session.id}`;
    const [chat] = await shared.admin`select authority_epoch, visibility from sessions
      where id = ${session.id}`;
    await issueSelfUserResourceGrant(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      subjectId: f.owner,
      authorityId: await machineAuthorityId(other.enrollmentId),
      resourceKind: "connected_machine",
      mode: "session",
      context: chat!.visibility,
      sessionId: session.id,
      expectedAuthorityEpoch: Number(chat!.authority_epoch),
      workspaceSharedAcknowledged: true,
    });
    await recover(f.workspaceId, session.id, first.attemptId);
    expect(await rejectedClaimCause(f.workspaceId, session.id)).toMatchObject({
      sqlState: "OG002",
    });
  }, 120_000);

  test("racing an ordinary message: it never leaves a permission behind", async () => {
    for (const offFirst of [true, false]) {
      const f = await fixture();
      const session = await chatOnOwnersMachine(f);
      const standing = await turnOnHere(f, f.enrollmentId, "user_private");
      const authorityId = await machineAuthorityId(f.enrollmentId);
      const off = () =>
        revokeSelfUserResourceGrant(client.db, {
          accountId: f.accountId,
          workspaceId: f.workspaceId,
          subjectId: f.owner,
          grantId: standing.grantId,
        });
      const renew = () => submitRenewal(f, session.id, "Build it");
      const before = await deadlockCount(shared.admin);
      const [first, second] = await raceBehindRowLock(shared.admin, {
        hold: async (holder) =>
          await holder`select 1 from organization_user_resource_authorities
            where id = ${authorityId} for update`,
        first: offFirst ? off : renew,
        second: offFirst ? renew : off,
      });
      expect([first.ok, second.ok]).toEqual([true, true]);
      expect(await deadlockCount(shared.admin)).toBe(before);
      expect((await chatGrants(f)).map((each) => each.status)).toEqual(offFirst ? [] : ["revoked"]);
    }
  }, 120_000);

  test("racing a chat's permission: before it, it ends; after it, it is a new one", async () => {
    for (const offFirst of [true, false]) {
      const f = await fixture();
      const session = await chatOnOwnersMachine(f);
      const standing = await turnOnHere(f, f.enrollmentId, "user_private");
      const authorityId = await machineAuthorityId(f.enrollmentId);
      const off = () =>
        revokeSelfUserResourceGrant(client.db, {
          accountId: f.accountId,
          workspaceId: f.workspaceId,
          subjectId: f.owner,
          grantId: standing.grantId,
        });
      const allow = () => submitAs(f, session.id, f.owner, "Build it");
      const before = await deadlockCount(shared.admin);
      const [first, second] = await raceBehindRowLock(shared.admin, {
        hold: async (holder) =>
          await holder`select 1 from organization_user_resource_authorities
            where id = ${authorityId} for update`,
        first: offFirst ? off : allow,
        second: offFirst ? allow : off,
      });
      expect([first.ok, second.ok]).toEqual([true, true]);
      expect(await deadlockCount(shared.admin)).toBe(before);
      expect((await chatGrants(f)).map((each) => each.status)).toEqual([
        offFirst ? "active" : "revoked",
      ]);
    }
  }, 120_000);

  test("racing a turn's start: a turn that starts loses the machine", async () => {
    for (const offFirst of [true, false]) {
      const f = await fixture();
      const session = await chatOnOwnersMachine(f);
      const standing = await turnOnHere(f, f.enrollmentId, "user_private");
      await submitAs(f, session.id, f.owner, "Build it");
      const authorityId = await machineAuthorityId(f.enrollmentId);
      const off = () =>
        revokeSelfUserResourceGrant(client.db, {
          accountId: f.accountId,
          workspaceId: f.workspaceId,
          subjectId: f.owner,
          grantId: standing.grantId,
        });
      let running: Attempt | null = null;
      const start = async () => {
        running = await claim(f.workspaceId, session.id);
      };
      const before = await deadlockCount(shared.admin);
      await raceBehindRowLock(shared.admin, {
        hold: async (holder) =>
          await holder`select 1 from organization_user_resource_authorities
            where id = ${authorityId} for update`,
        first: offFirst ? off : start,
        second: offFirst ? start : off,
      });
      expect(await deadlockCount(shared.admin)).toBe(before);
      if (running) expectTurnedOff(await refusal(use(f, session.id, running)));
      expect((await chatGrants(f)).map((each) => each.status)).toEqual(["revoked"]);
    }
  }, 120_000);

  for (const meeting of ["a message", "a turn's start"] as const) {
    test(`allowing the chat never deadlocks with ${meeting}`, async () => {
      for (const allowFirst of [true, false]) {
        const f = await fixture();
        const session = await chatOnOwnersMachine(f);
        await turnOnHere(f, f.enrollmentId, "user_private");
        if (meeting === "a turn's start") await submitAs(f, session.id, f.owner, "Build it");
        const authorityId = await machineAuthorityId(f.enrollmentId);
        const allow = () => allowChat(f, session.id);
        let running: Attempt | null = null;
        const other =
          meeting === "a message"
            ? () => submitAs(f, session.id, f.owner, "Build it")
            : async () => {
                running = await claim(f.workspaceId, session.id);
              };
        const before = await deadlockCount(shared.admin);
        const sides = await raceBehindRowLock(shared.admin, {
          hold: async (holder) =>
            await holder`select 1 from organization_user_resource_authorities
              where id = ${authorityId} for update`,
          first: allowFirst ? allow : other,
          second: allowFirst ? other : allow,
        });
        expect(sides).toMatchObject([{ ok: true }, { ok: true }]);
        expect(await deadlockCount(shared.admin)).toBe(before);
        if (meeting === "a turn's start") expect(running).not.toBeNull();
        expect((await chatGrants(f)).map((each) => each.status)).toEqual(["active"]);
      }
    }, 120_000);
  }

  for (const kind of ["suspend", "offboard"] as const) {
    test(`allowing the chat never deadlocks with its owner's ${kind}`, async () => {
      for (const allowFirst of [true, false]) {
        const f = await fixture();
        const session = await chatOnOwnersMachine(f);
        await turnOnHere(f, f.enrollmentId, "workspace_shared");
        await shared.admin`update organization_memberships
          set role = 'owner', authorization_revision = authorization_revision + 1
          where account_id = ${f.accountId} and subject_id = ${f.member}`;
        const [membership] = await shared.admin`select id, authorization_revision
          from organization_memberships
          where account_id = ${f.accountId} and subject_id = ${f.owner}`;
        const allow = () => allowChat(f, session.id);
        const remove = () =>
          updateOrganizationMember(client.db, {
            organizationId: f.accountId,
            actorSubjectId: f.member,
            operationId: crypto.randomUUID(),
            membershipId: membership!.id,
            transition: {
              kind,
              expectedAuthorizationRevision: Number(membership!.authorization_revision),
              operationId: crypto.randomUUID(),
            },
          });
        const before = await deadlockCount(shared.admin);
        const sides = await raceBehindRowLock(shared.admin, {
          hold: async (holder) =>
            await holder`select 1 from organization_memberships
              where id = ${membership!.id} for update`,
          first: allowFirst ? allow : remove,
          second: allowFirst ? remove : allow,
        });
        expect(await deadlockCount(shared.admin)).toBe(before);
        const [allowed, removed] = allowFirst ? sides : [sides[1], sides[0]];
        expect(removed).toMatchObject({ ok: true });
        expect(allowed).toMatchObject(allowFirst ? { ok: true } : { ok: false, state: "42501" });
        expect((await chatGrants(f)).filter((each) => each.status === "active")).toEqual([]);
      }
    }, 120_000);
  }

  test("allowing the chat locks the workspace, its owner, the chat and then the machine", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    const authorityId = await machineAuthorityId(f.enrollmentId);
    const order = [
      (tx: postgres.TransactionSql) =>
        tx`select 1 from workspaces where id = ${f.workspaceId} for update nowait`,
      (tx: postgres.TransactionSql) =>
        tx`select 1 from organization_memberships
          where account_id = ${f.accountId} and subject_id = ${f.owner} for update nowait`,
      (tx: postgres.TransactionSql) =>
        tx`select 1 from sessions where id = ${session.id} for update nowait`,
      (tx: postgres.TransactionSql) =>
        tx`select 1 from organization_user_resource_authorities
          where id = ${authorityId} for update nowait`,
    ];
    for (const [held, hold] of order.entries()) {
      const outcome = await shared.admin.begin(async (holder) => {
        expect(await hold(holder)).toHaveLength(1);
        const allowed = allowChat(f, session.id);
        // Reported below; a failed probe must not leave it unhandled.
        allowed.catch(() => undefined);
        await waitForBlockedBackends(shared.admin, 1);
        const taken: boolean[] = [];
        for (const lock of order) {
          taken.push(
            await shared.admin
              .begin(async (probe) => void (await lock(probe)))
              .then(
                () => false,
                (error: unknown) => {
                  if (nestedPostgresSqlState(error) !== "55P03") throw error;
                  return true;
                },
              ),
          );
        }
        // Wrapped: returning the promise itself would wait for it here.
        return { allowed, taken };
      });
      // What comes before the held row is locked, what comes after it is free.
      expect(outcome.taken).toEqual(order.map((_, index) => index <= held));
      await outcome.allowed;
    }
  }, 120_000);

  test("a chat made private while its machine is being allowed gets no permission", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    const [hidden, allowed] = await raceBehindRowLock(shared.admin, {
      hold: async (holder) =>
        await holder`select 1 from sessions where id = ${session.id} for update`,
      first: () => makeVisible(f, session.id, "user_private"),
      second: () => allowChat(f, session.id),
    });
    expect(hidden).toMatchObject({ ok: true });
    expect(allowed).toMatchObject({ ok: false, state: "42501" });
    expect(await chatGrants(f)).toEqual([]);
  }, 120_000);

  test("allowing a cancelled chat, or one whose access changed since, is refused", async () => {
    const f = await fixture();
    const session = await chatOnOwnersMachine(f);
    const refused = async (work: Promise<unknown>) => {
      const error = await refusal(work);
      expect(nestedPostgresSqlState(error)).toBe("42501");
      expect(nestedPostgresMessage(error)).toBe("target session not found or access denied");
    };
    await refused(allowChat(f, session.id, 1));
    await shared.admin`update sessions set status = 'cancelled' where id = ${session.id}`;
    await refused(allowChat(f, session.id));
    expect(await chatGrants(f)).toEqual([]);
  }, 120_000);

  test("counts the chats it stops: allowed, running on it, and not archived or other people's", async () => {
    const f = await fixture();
    const count = async (allowedSessionIds: string[] = []) =>
      await countOwnMachineChats(client.db, {
        workspaceId: f.workspaceId,
        subjectId: f.owner,
        sandboxId: f.sandboxId,
        allowedSessionIds,
      });
    expect(await count()).toEqual({ count: 0, working: 0 });
    const idle = await chatOnOwnersMachine(f);
    const busy = await chatOnOwnersMachine(f);
    await submitAs(f, busy.id, f.owner, "Build it");
    const running = await claimTurn(f.workspaceId, busy.id);
    // Allowed but on no machine now, and listed once.
    const elsewhere = await createSession(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      initialMessage: "",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId: f.member },
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    expect(await count([busy.id, elsewhere.id])).toEqual({ count: 3, working: 1 });
    await completeTurn(f.workspaceId, busy.id, running);
    await shared.admin`update sessions set archived_at = now() where id = ${idle.id}`;
    expect(await count()).toEqual({ count: 1, working: 0 });
    // Someone else's idle chat left on the machine isn't theirs to lose.
    await shared.admin`update sessions set active_sandbox_id = ${f.sandboxId} where id = ${elsewhere.id}`;
    expect(await count()).toEqual({ count: 1, working: 0 });
  }, 120_000);
});
