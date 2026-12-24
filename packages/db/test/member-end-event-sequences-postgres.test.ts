// Removing or suspending a member writes events into several of their chats in
// one routine: cancelled turns, an ended live call and revoked private access.
// Each chat's events must stay numbered without a gap, and its event cursor
// must end on the last of them. A chat left without work must not keep a status
// that says it has some.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  acceptOrganizationInvitation,
  createDb,
  createOrganizationInvitation,
  createSession,
  ensureManagedAccessForUser,
  getOrganizationPrivateSessionSettings,
  listSelfOrganizationMemberships,
  removeWorkspaceMember,
  transitionSessionVisibility,
  updateOrganizationMember,
  updateOrganizationPrivateSessionSettings,
  type DbClient,
} from "../src";
import { beginSessionRealtimeInTransaction } from "../src/session-realtime";
import { withWorkspaceRls, type SessionActivityDatabase } from "../src/database";

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("member-end-event-sequences");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error("OPENGENI_REQUIRE_REAL_DB=1 but no database");
    }
    return;
  }
  client = createDb(shared.appUrl, { max: 4 });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
});

/** An organization with a member who works in one shared workspace. */
async function memberFixture() {
  const { admin } = shared!;
  const { db } = client;
  const ownerId = `sequence-owner-${crypto.randomUUID()}`;
  const memberId = `sequence-member-${crypto.randomUUID()}`;
  const ownerSubject = `user:${ownerId}`;
  const memberSubject = `user:${memberId}`;
  await ensureManagedAccessForUser(db, {
    userId: ownerId,
    email: `${ownerId}@example.test`,
    name: ownerId,
  });
  const [owner] = await listSelfOrganizationMemberships(db, ownerSubject);
  const accountId = owner!.organizationId;
  await admin`
    insert into session_tenancy_activations (
      account_id, activation_version, inventory_digest, parity_digest, activated_by
    ) values (${accountId}, 1, ${"0".repeat(64)}, ${"1".repeat(64)}, 'database-test')
    on conflict (account_id) do nothing`;
  const invitation = await createOrganizationInvitation(db, {
    organizationId: accountId,
    actorSubjectId: ownerSubject,
    operationId: crypto.randomUUID(),
    targetSubjectId: memberSubject,
    targetEmail: `${memberId}@example.test`,
    role: "member",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const { membership } = await acceptOrganizationInvitation(db, {
    organizationId: accountId,
    actorSubjectId: memberSubject,
    operationId: crypto.randomUUID(),
    invitationId: invitation.id,
    expectedRevision: invitation.revision,
  });
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name, external_source, external_id)
    values (${accountId}, 'sequence shared', 'test', ${crypto.randomUUID()}) returning id`;
  const workspaceId = workspace!.id;
  await admin`
    insert into workspace_inference_controls (account_id, workspace_id)
    values (${accountId}, ${workspaceId})`;
  await admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
    values
      (${accountId}, ${workspaceId}, ${ownerSubject}, 'owner', '["workspace:admin"]'::jsonb),
      (${accountId}, ${workspaceId}, ${memberSubject}, 'member', '["sessions:read"]'::jsonb)`;
  const settings = await getOrganizationPrivateSessionSettings(db, {
    organizationId: accountId,
    actorSubjectId: ownerSubject,
  });
  await updateOrganizationPrivateSessionSettings(db, {
    organizationId: accountId,
    actorSubjectId: ownerSubject,
    enabled: true,
    expectedVersion: settings.version,
    operationId: crypto.randomUUID(),
  });
  return { accountId, workspaceId, ownerSubject, memberSubject, membership };
}

type MemberFixture = Awaited<ReturnType<typeof memberFixture>>;

async function chat(fixture: MemberFixture, subjectId: string): Promise<string> {
  const session = await createSession(client.db, {
    accountId: fixture.accountId,
    workspaceId: fixture.workspaceId,
    initialMessage: "work",
    resources: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId },
    subjectId,
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  return session.id;
}

async function makePrivate(fixture: MemberFixture, sessionId: string): Promise<void> {
  await transitionSessionVisibility(client.db, {
    workspaceId: fixture.workspaceId,
    sessionId,
    actorSubjectId: fixture.memberSubject,
    targetVisibility: "user_private",
    expectedAuthorityEpoch: 1,
    operationKey: `private:${crypto.randomUUID()}`,
  });
}

async function queueTurn(
  fixture: MemberFixture,
  sessionId: string,
  position: number,
  initiator = fixture.memberSubject,
): Promise<string> {
  const turnId = crypto.randomUUID();
  await shared!.admin`
    insert into session_turns (
      id, account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id, status,
      execution_generation, position, prompt, model, reasoning_effort, latency_mode,
      sandbox_backend, initiator_kind, initiator_subject_id, initiating_human_subject_id
    ) values (
      ${turnId}, ${fixture.accountId}, ${fixture.workspaceId}, ${sessionId},
      ${crypto.randomUUID()}, ${`sequence-${crypto.randomUUID()}`}, 'queued', 1, ${position},
      'member work', 'test-model', 'medium', 'standard', 'none', 'subject',
      ${initiator}, ${initiator}
    )`;
  return turnId;
}

async function startLiveCall(fixture: MemberFixture, sessionId: string): Promise<void> {
  await withWorkspaceRls(client.db, fixture.workspaceId, async (scoped) => {
    await beginSessionRealtimeInTransaction(scoped as unknown as SessionActivityDatabase, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      sessionId,
      operationId: crypto.randomUUID(),
      ownerSubjectId: fixture.memberSubject,
      browserInstanceId: `browser-${crypto.randomUUID()}`,
      ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
      model: "gpt-live-1-boulder-alpha",
    });
  });
}

/** The chat's event types, after checking their numbers against its cursor. */
async function eventTypes(sessionId: string): Promise<string[]> {
  const events = await shared!.admin<{ sequence: number; type: string }[]>`
    select sequence::int, type from session_events where session_id = ${sessionId}
    order by sequence`;
  const [cursor] = await shared!.admin<{ last: number }[]>`
    select last_sequence::int as last from session_event_cursors where session_id = ${sessionId}`;
  expect(events.map((event) => event.sequence)).toEqual(events.map((_, index) => index + 1));
  expect(cursor!.last).toBe(events.length);
  return events.map((event) => event.type);
}

type Ending = "removed from the workspace" | "suspended in the organization";

async function endAccess(fixture: MemberFixture, ending: Ending): Promise<void> {
  if (ending === "removed from the workspace") {
    const removed = await removeWorkspaceMember(client.db, {
      accountId: fixture.accountId,
      workspaceId: fixture.workspaceId,
      actorSubjectId: fixture.ownerSubject,
      targetSubjectId: fixture.memberSubject,
    });
    expect(removed).toBe(true);
  } else {
    const suspended = await updateOrganizationMember(client.db, {
      organizationId: fixture.accountId,
      actorSubjectId: fixture.ownerSubject,
      operationId: crypto.randomUUID(),
      membershipId: fixture.membership.id,
      transition: {
        kind: "suspend",
        expectedAuthorizationRevision: fixture.membership.authorizationRevision,
        operationId: crypto.randomUUID(),
      },
    });
    expect(suspended.status).toBe("suspended");
  }
}

/** What the chat says about itself, and the last status it announced. */
async function chatState(sessionId: string) {
  const [row] = await shared!.admin<
    { status: string; active: string | null; announced: string | null }[]
  >`
    select status, active_turn_id as active, (
      select payload ->> 'status' from session_events event
      where event.session_id = session.id and event.type = 'session.status.changed'
        and event.payload ->> 'reason' = 'authority_changed'
      order by event.sequence desc limit 1
    ) as announced
    from sessions session where id = ${sessionId}`;
  return row;
}

describe("events written when a member's access ends", () => {
  test.each(["removed from the workspace", "suspended in the organization"] as const)(
    "a member %s leaves every chat numbered without a gap",
    async (ending) => {
      if (!shared) return;
      const fixture = await memberFixture();
      const teamChat = await chat(fixture, fixture.ownerSubject);
      const callChat = await chat(fixture, fixture.memberSubject);
      const privateChat = await chat(fixture, fixture.memberSubject);
      await makePrivate(fixture, privateChat);
      await queueTurn(fixture, teamChat, 1);
      await queueTurn(fixture, teamChat, 2);
      await queueTurn(fixture, callChat, 1);
      await queueTurn(fixture, privateChat, 1);
      await startLiveCall(fixture, callChat);
      await startLiveCall(fixture, privateChat);
      const chats = [teamChat, callChat, privateChat];
      await shared!.admin`update sessions set status = 'queued' where id = any(${chats}::uuid[])`;
      const before = await Promise.all(chats.map(eventTypes));

      await endAccess(fixture, ending);

      const added = (await Promise.all(chats.map(eventTypes))).map((types, index) =>
        types.slice(before[index]!.length),
      );
      expect(added[0]).toEqual(["turn.cancelled", "turn.cancelled", "session.status.changed"]);
      const access =
        ending === "removed from the workspace"
          ? "session.authority.revoked"
          : "session.authority.suspended";
      for (const own of [added[1]!, added[2]!]) {
        expect([...own].sort()).toEqual([
          access,
          "session.realtime.ended",
          "session.status.changed",
          "turn.cancelled",
        ]);
      }
    },
    120_000,
  );

  test.each(["removed from the workspace", "suspended in the organization"] as const)(
    "a member %s leaves each chat with the status of what is left in it",
    async (ending) => {
      if (!shared) return;
      const fixture = await memberFixture();
      const chats: Record<string, string> = {};
      const start = async (label: string, status: string) => {
        const sessionId = await chat(fixture, fixture.ownerSubject);
        await shared!.admin`update sessions set status = ${status} where id = ${sessionId}`;
        chats[label] = sessionId;
        return sessionId;
      };
      const activate = async (sessionId: string, turnId: string, status: string) => {
        await shared!.admin`update session_turns set status = ${status} where id = ${turnId}`;
        await shared!.admin`
          update sessions set active_turn_id = ${turnId}, status = ${status}
          where id = ${sessionId}`;
      };
      await queueTurn(fixture, await start("nothing left", "queued"), 1);
      const waiting = await start("somebody else waits", "queued");
      await queueTurn(fixture, waiting, 1);
      await queueTurn(fixture, waiting, 2, fixture.ownerSubject);
      const working = await start("somebody else is at work", "queued");
      const theirs = await queueTurn(fixture, working, 1, fixture.ownerSubject);
      await queueTurn(fixture, working, 2);
      await activate(working, theirs, "requires_action");
      const active = await start("the member's turn was active", "queued");
      await activate(active, await queueTurn(fixture, active, 1), "requires_action");
      const handedOn = await start("the next one waits", "queued");
      await activate(handedOn, await queueTurn(fixture, handedOn, 1), "waiting_capacity");
      await queueTurn(fixture, handedOn, 2, fixture.ownerSubject);
      await queueTurn(fixture, await start("already idle", "idle"), 1);
      await queueTurn(fixture, await start("untouched", "queued"), 1, fixture.ownerSubject);

      await endAccess(fixture, ending);

      const left = Object.fromEntries(
        await Promise.all(
          Object.entries(chats).map(async ([label, id]) => [label, await chatState(id)] as const),
        ),
      );
      expect(left).toEqual({
        "nothing left": { status: "idle", active: null, announced: "idle" },
        "somebody else waits": { status: "queued", active: null, announced: null },
        "somebody else is at work": {
          status: "requires_action",
          active: theirs,
          announced: null,
        },
        "the member's turn was active": { status: "idle", active: null, announced: "idle" },
        "the next one waits": { status: "queued", active: null, announced: "queued" },
        "already idle": { status: "idle", active: null, announced: null },
        untouched: { status: "queued", active: null, announced: null },
      });
      for (const id of Object.values(chats)) await eventTypes(id);
    },
    120_000,
  );
});
