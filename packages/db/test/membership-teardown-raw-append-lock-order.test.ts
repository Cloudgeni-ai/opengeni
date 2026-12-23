// Removing, suspending or offboarding a member locks every chat the member
// owns or wrote in, together with those chats' turns and attempts. A running
// turn of one of those chats appends stream deltas meanwhile. A delta append
// holds the session row only FOR KEY SHARE, which the teardown's
// FOR NO KEY UPDATE does not conflict with, so the two first meet at the rows
// after it: the event cursor, the turn and the attempt. Both must take them in
// that order. When the teardown took the turn first and reached the cursor
// only at its first event, each side held what the other waited for (40P01).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import type postgres from "postgres";
import {
  acceptOrganizationInvitation,
  appendSessionEventsForTurnAttempt,
  createDb,
  createOrganizationInvitation,
  createSession,
  ensureManagedAccessForUser,
  listSelfOrganizationMemberships,
  removeWorkspaceMember,
  updateOrganizationMember,
  type DbClient,
} from "../src";
import { deadlockCount, raceBehindRowLock } from "./helpers/lock-race";

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: SharedTestDatabase | null = null;
let client: DbClient;
let admin: postgres.Sql;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("membership-teardown-raw-append-lock-order");
  if (!shared) {
    if (requireRealDatabase) throw new Error("OPENGENI_REQUIRE_REAL_DB=1 but no database");
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl, { max: 8 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

type Organization = Awaited<ReturnType<typeof provisionOrganization>>;

async function provisionOrganization() {
  const ownerId = `teardown-owner-${crypto.randomUUID()}`;
  const targetId = `teardown-target-${crypto.randomUUID()}`;
  const ownerSubject = `user:${ownerId}`;
  const targetSubject = `user:${targetId}`;
  await ensureManagedAccessForUser(client.db, {
    userId: ownerId,
    email: `${ownerId}@example.test`,
    name: ownerId,
  });
  const [owner] = await listSelfOrganizationMemberships(client.db, ownerSubject);
  const organizationId = owner!.organizationId;
  await admin`
    insert into session_tenancy_activations (
      account_id, activation_version, inventory_digest, parity_digest, activated_by
    ) values (${organizationId}, 1, ${"0".repeat(64)}, ${"1".repeat(64)}, 'database-test')
    on conflict (account_id) do nothing`;
  const invitation = await createOrganizationInvitation(client.db, {
    organizationId,
    actorSubjectId: ownerSubject,
    operationId: crypto.randomUUID(),
    targetSubjectId: targetSubject,
    targetEmail: `${targetId}@example.test`,
    role: "member",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const member = (
    await acceptOrganizationInvitation(client.db, {
      organizationId,
      actorSubjectId: targetSubject,
      operationId: crypto.randomUUID(),
      invitationId: invitation.id,
      expectedRevision: invitation.revision,
    })
  ).membership;
  const workspaceId = crypto.randomUUID();
  await admin`
    insert into workspaces (id, account_id, name, external_source, external_id)
    values (${workspaceId}, ${organizationId}, 'Teardown shared', 'test', ${crypto.randomUUID()})`;
  await admin`
    insert into workspace_inference_controls (account_id, workspace_id)
    values (${organizationId}, ${workspaceId})`;
  await admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
    values
      (${organizationId}, ${workspaceId}, ${ownerSubject}, 'owner', '["workspace:admin"]'::jsonb),
      (${organizationId}, ${workspaceId}, ${targetSubject}, 'member', '["sessions:read"]'::jsonb)`;
  return { organizationId, ownerSubject, targetSubject, member, workspaceId };
}

type RunningChat = { sessionId: string; turnId: string; attemptId: string };

/** One of the member's own chats, with a running turn and its live attempt. */
async function seedRunningChat(org: Organization): Promise<RunningChat> {
  const session = await createSession(client.db, {
    accountId: org.organizationId,
    workspaceId: org.workspaceId,
    initialMessage: "member work",
    resources: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: org.targetSubject },
    subjectId: org.targetSubject,
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const turnId = crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  const workflowId = `session-${session.id}`;
  await admin.begin(async (tx) => {
    await tx`
      insert into session_turns (
        id, account_id, workspace_id, session_id, trigger_event_id,
        temporal_workflow_id, status, execution_generation, position, prompt,
        model, reasoning_effort, latency_mode, sandbox_backend, initiator_kind,
        initiator_subject_id, initiating_human_subject_id, active_attempt_id
      ) values (
        ${turnId}, ${org.organizationId}, ${org.workspaceId}, ${session.id},
        ${crypto.randomUUID()}, ${workflowId}, 'running', 1, 1, 'member work',
        'test-model', 'medium', 'standard', 'none', 'subject', ${org.targetSubject},
        ${org.targetSubject}, ${attemptId}
      )`;
    await tx`
      update sessions set status = 'running', active_turn_id = ${turnId}
      where id = ${session.id}`;
    await tx`
      insert into session_turn_attempts (
        id, account_id, workspace_id, session_id, turn_id, execution_generation,
        state, temporal_workflow_id, temporal_workflow_run_id, temporal_activity_id,
        verified_control_revision, mcp_approval_policies
      ) values (
        ${attemptId}, ${org.organizationId}, ${org.workspaceId}, ${session.id}, ${turnId}, 1,
        'running', ${workflowId}, ${`run-${attemptId}`}, ${`activity-${attemptId}`}, 0,
        '{}'::jsonb
      )`;
  });
  return { sessionId: session.id, turnId, attemptId };
}

async function appendDelta(org: Organization, chat: RunningChat): Promise<unknown> {
  return await appendSessionEventsForTurnAttempt(
    client.db,
    org.workspaceId,
    chat.sessionId,
    chat.turnId,
    1,
    chat.attemptId,
    [{ type: "agent.message.delta", payload: { text: "streamed delta" } }],
  );
}

const teardowns = {
  "workspace removal": async (org: Organization) =>
    await removeWorkspaceMember(client.db, {
      accountId: org.organizationId,
      workspaceId: org.workspaceId,
      actorSubjectId: org.ownerSubject,
      targetSubjectId: org.targetSubject,
    }),
  suspension: async (org: Organization) => await transitionMember(org, "suspend"),
  offboarding: async (org: Organization) => await transitionMember(org, "offboard"),
} as const;

async function transitionMember(org: Organization, kind: "suspend" | "offboard") {
  return await updateOrganizationMember(client.db, {
    organizationId: org.organizationId,
    actorSubjectId: org.ownerSubject,
    operationId: crypto.randomUUID(),
    membershipId: org.member.id,
    transition: {
      kind,
      expectedAuthorizationRevision: org.member.authorizationRevision,
      operationId: crypto.randomUUID(),
    },
  });
}

/** Both sides wait for the chat's turn row, `first` ahead of `second`. */
async function raceForTheTurn(
  chat: RunningChat,
  first: () => Promise<unknown>,
  second: () => Promise<unknown>,
) {
  return await raceBehindRowLock(admin, {
    hold: async (holder) =>
      await holder`select 1 from session_turns where id = ${chat.turnId} for update`,
    first,
    second,
  });
}

/** The chat's event types, in order. */
async function eventTypes(chat: RunningChat): Promise<string[]> {
  const rows = await admin<{ type: string }[]>`
    select type from session_events where session_id = ${chat.sessionId} order by sequence`;
  return rows.map((row) => row.type);
}

describe("membership teardown and stream-delta appends share one lock order", () => {
  for (const [name, teardown] of Object.entries(teardowns)) {
    test(`${name} that reaches a running chat first does not deadlock its append`, async () => {
      if (!shared) return;
      const org = await provisionOrganization();
      const chat = await seedRunningChat(org);
      const before = await deadlockCount(admin);
      const [torn, appended] = await raceForTheTurn(
        chat,
        async () => await teardown(org),
        async () => await appendDelta(org, chat),
      );
      expect(await deadlockCount(admin)).toBe(before);
      expect(torn).toMatchObject({ ok: true });
      // The turn is interrupted by then, so its delta stays off the timeline.
      expect(appended).toMatchObject({ ok: true, value: { accepted: false } });
      expect(await eventTypes(chat)).not.toContain("agent.message.delta");
    }, 60_000);

    test(`an append that reaches the chat before ${name} commits first`, async () => {
      if (!shared) return;
      const org = await provisionOrganization();
      const chat = await seedRunningChat(org);
      const before = await deadlockCount(admin);
      const [appended, torn] = await raceForTheTurn(
        chat,
        async () => await appendDelta(org, chat),
        async () => await teardown(org),
      );
      expect(await deadlockCount(admin)).toBe(before);
      expect(torn).toMatchObject({ ok: true });
      expect(appended).toMatchObject({ ok: true, value: { accepted: true } });
      expect((await eventTypes(chat))[0]).toBe("agent.message.delta");
    }, 60_000);
  }
});
