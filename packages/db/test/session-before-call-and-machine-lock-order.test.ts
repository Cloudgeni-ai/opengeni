// Two commands change many chats at once and also lock a row that belongs to
// such a chat: ending a member's work locks the calls the member is in, and
// changing who can use a Connected Machine, or removing it, locks the machine.
// Everybody else locks the chat first: a call's heartbeat and end take
// chat -> call, and pointing a chat at a machine takes chat -> machine. The
// commands took the other row first, so either side could hold what the other
// waited for (40P01). The database owner here is bound by row security, as the
// documented one is, so the commands also have to see the chats they lock.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type postgres from "postgres";
import {
  beginSessionRealtimeInTransaction,
  changeMachineAudience,
  createDb,
  createSession,
  endSessionRealtimeInTransaction,
  initializeSessionStartAtomically,
  removeEnrollment,
  renewSessionRealtimeInTransaction,
  setActiveSandbox,
  transitionSessionVisibility,
  withWorkspaceSessionActivityRls,
  type DbClient,
} from "../src";
import { deadlockCount, raceBehindRowLock } from "./helpers/lock-race";
import {
  memberTeardowns,
  provisionMemberOrganization,
  type MemberOrganization,
} from "./helpers/member-organization";
import {
  acquireOwnerPostureDatabase,
  ownerPostures,
  underOwnerPosture,
  type OwnerPostureDatabase,
} from "./helpers/owner-posture";

let database: OwnerPostureDatabase;
let client: DbClient;
let admin: postgres.Sql;

beforeAll(async () => {
  database = await acquireOwnerPostureDatabase("session-before-call-and-machine");
  admin = database.admin;
  client = createDb(database.appUrl, { max: 8, searchPath: database.schema });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await database?.release();
}, 180_000);

async function sharedChat(
  org: MemberOrganization,
  subjectId: string,
  workspaceId = org.workspaceId,
) {
  const session = await createSession(client.db, {
    accountId: org.organizationId,
    workspaceId,
    initialMessage: "shared work",
    resources: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId },
    subjectId,
    visibility: "workspace_shared",
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(client.db, {
    accountId: org.organizationId,
    workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
  });
  return session;
}

/** Whoever waits first for the row goes first; neither may be aborted. */
async function expectNoDeadlock(
  hold: (holder: postgres.TransactionSql) => Promise<{ length: number }>,
  first: () => Promise<unknown>,
  second: () => Promise<unknown>,
) {
  const before = await deadlockCount(admin);
  const sides = await raceBehindRowLock(admin, { hold, first, second });
  expect(await deadlockCount(admin)).toBe(before);
  return sides;
}

describe("a member's teardown locks a chat before the call the member has in it", () => {
  for (const [name, teardown] of Object.entries(memberTeardowns)) {
    for (const write of ["heartbeat", "end"] as const) {
      /** The member's own part in the chat is the call alone: no turn, not the owner. */
      const callInAnothersChat = async () => {
        const org = await provisionMemberOrganization(client, admin);
        const chat = await sharedChat(org, org.ownerSubject);
        const call = {
          workspaceId: org.workspaceId,
          sessionId: chat.id,
          ownerSubjectId: org.targetSubject,
          browserInstanceId: "browser",
          ownerKey: "k".repeat(64),
        };
        const { mode } = await withWorkspaceSessionActivityRls(
          client.db,
          org.workspaceId,
          async (db) =>
            await beginSessionRealtimeInTransaction(db, {
              ...call,
              accountId: org.organizationId,
              operationId: crypto.randomUUID(),
              model: "opengeni-azure/gpt-live-1",
            }),
        );
        const existing = { ...call, realtimeId: mode.id, expectedVersion: mode.version };
        return {
          hold: async (holder: postgres.TransactionSql) =>
            await holder`select 1 from session_realtime_modes where id = ${mode.id} for update`,
          teardown: async () => await teardown(client, org),
          write: async () =>
            await withWorkspaceSessionActivityRls(
              client.db,
              org.workspaceId,
              async (db): Promise<unknown> =>
                write === "heartbeat"
                  ? await renewSessionRealtimeInTransaction(db, existing)
                  : await endSessionRealtimeInTransaction(db, { ...existing, reason: "user_stop" }),
            ),
          state: async () => {
            const [row] = await admin<{ state: string }[]>`
              select state from session_realtime_modes where id = ${mode.id}`;
            return row!.state;
          },
        };
      };

      test(`${name} first, then the call's ${write}`, async () => {
        const call = await callInAnothersChat();
        const [torn, written] = await expectNoDeadlock(call.hold, call.teardown, call.write);
        expect(torn).toMatchObject({ ok: true });
        // The write finds the call ended and says so.
        expect(written).toMatchObject({ ok: true, value: { mode: { state: "ended" } } });
        expect(await call.state()).toBe("ended");
      }, 60_000);

      test(`the call's ${write} first, then ${name}`, async () => {
        const call = await callInAnothersChat();
        const [written, torn] = await expectNoDeadlock(call.hold, call.write, call.teardown);
        expect(written).toMatchObject({ ok: true });
        expect(torn).toMatchObject({ ok: true });
        expect(await call.state()).toBe("ended");
      }, 60_000);
    }
  }
});

type MachineScope = "workspace" | "user";

async function enrollMachine(org: MemberOrganization, scope: MachineScope) {
  return await admin.begin(async (tx) => {
    await tx`select set_config('opengeni.account_id', ${org.organizationId}, true),
      set_config('opengeni.workspace_id', ${org.workspaceId}, true),
      set_config('opengeni.subject_id', ${org.ownerSubject}, true)`;
    const [machine] = await tx<{ enrollmentId: string; sandboxId: string }[]>`
      select enrollment_id as "enrollmentId", sandbox_id as "sandboxId"
      from finalize_scoped_enrollment(${org.organizationId}::uuid, ${org.workspaceId}::uuid,
        ${scope}, ${`ed25519:${crypto.randomUUID()}`}, true, false, 'linux', 'x86_64',
        'Build box', false)`;
    return machine!;
  });
}

async function activeEpoch(sessionId: string): Promise<number> {
  const [row] = await admin<{ epoch: number }[]>`
    select active_epoch::int as epoch from sessions where id = ${sessionId}`;
  return row!.epoch;
}

async function remove(runtime: DbClient, org: MemberOrganization, enrollmentId: string) {
  return await removeEnrollment(runtime.db, {
    accountId: org.organizationId,
    workspaceId: org.workspaceId,
    enrollmentId,
    operationKey: crypto.randomUUID(),
    subjectId: org.ownerSubject,
  });
}

const machineChanges = {
  "making a machine Only me": async (
    runtime: DbClient,
    org: MemberOrganization,
    enrollmentId: string,
  ) => {
    const [enrollment] = await admin<{ generation: number }[]>`
      select generation::int as generation from enrollments where id = ${enrollmentId}`;
    return await changeMachineAudience(runtime.db, {
      accountId: org.organizationId,
      workspaceId: org.workspaceId,
      subjectId: org.ownerSubject,
      enrollmentId,
      target: "only_me",
      ownerSubjectId: org.ownerSubject,
      expectedGeneration: enrollment!.generation,
    });
  },
  "removing a machine": remove,
} as const;

describe("a machine change locks the chats that use the machine before the machine", () => {
  for (const [name, change] of Object.entries(machineChanges)) {
    const chatOnMachine = async () => {
      const org = await provisionMemberOrganization(client, admin);
      const chat = await sharedChat(org, org.targetSubject);
      const machine = await enrollMachine(org, "workspace");
      const repoint = async () =>
        await setActiveSandbox(client.db, {
          accountId: org.organizationId,
          workspaceId: org.workspaceId,
          sessionId: chat.id,
          targetSandboxId: machine.sandboxId,
          expectedEpoch: await activeEpoch(chat.id),
        });
      expect(await repoint()).toMatchObject({ swapped: true });
      return {
        hold: async (holder: postgres.TransactionSql) =>
          await holder`select 1 from enrollments where id = ${machine.enrollmentId} for update`,
        change: async () => await change(client, org, machine.enrollmentId),
        repoint,
        activeSandboxId: async () => {
          const [row] = await admin<{ id: string | null }[]>`
            select active_sandbox_id as id from sessions where id = ${chat.id}`;
          return row!.id;
        },
      };
    };

    test(`${name} first, then pointing the chat at it again`, async () => {
      const chat = await chatOnMachine();
      const [changed, repointed] = await expectNoDeadlock(chat.hold, chat.change, chat.repoint);
      expect(changed).toMatchObject({ ok: true });
      expect(repointed).toMatchObject({
        ok: true,
        value: { swapped: false, refusal: "epoch_changed" },
      });
      expect(await chat.activeSandboxId()).toBeNull();
    }, 60_000);

    test(`pointing the chat at the machine again first, then ${name}`, async () => {
      const chat = await chatOnMachine();
      const [repointed, changed] = await expectNoDeadlock(chat.hold, chat.repoint, chat.change);
      expect(repointed).toMatchObject({ ok: true, value: { swapped: true } });
      expect(changed).toMatchObject({ ok: true });
      expect(await chat.activeSandboxId()).toBeNull();
    }, 60_000);
  }

  // An owner bound by row security used to leave these chats unlocked instead.
  for (const posture of ownerPostures) {
    test(`removing a machine takes another workspace's tenancy fence before its chats (${posture})`, async () => {
      const org = await provisionMemberOrganization(client, admin);
      const elsewhere = crypto.randomUUID();
      await admin`insert into workspaces (id, account_id, name, external_source, external_id)
      values (${elsewhere}, ${org.organizationId}, 'Elsewhere', 'test', ${elsewhere})`;
      await admin`insert into workspace_inference_controls (account_id, workspace_id)
      values (${org.organizationId}, ${elsewhere})`;
      await admin`insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
      values (${org.organizationId}, ${elsewhere}, ${org.ownerSubject}, 'owner', '["workspace:admin"]'::jsonb)`;
      const chat = await sharedChat(org, org.ownerSubject, elsewhere);
      const machine = await enrollMachine(org, "user");
      await admin`update sessions set active_sandbox_id = ${machine.sandboxId} where id = ${chat.id}`;
      // Removal waits here with the chats locked.
      await admin`insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, backend, liveness, expires_at
      ) values (${org.organizationId}, ${org.workspaceId}, ${machine.sandboxId}, 'selfhosted',
        'cold', now())`;
      const [row] = await admin<{ epoch: number }[]>`
      select authority_epoch::int as epoch from sessions where id = ${chat.id}`;
      const [removed, narrowed] = await underOwnerPosture(
        database,
        posture,
        async (runtime) =>
          await expectNoDeadlock(
            async (holder) =>
              await holder`select 1 from sandbox_leases
          where sandbox_group_id = ${machine.sandboxId} for update`,
            async () => await remove(runtime, org, machine.enrollmentId),
            async () =>
              await transitionSessionVisibility(runtime.db, {
                workspaceId: elsewhere,
                sessionId: chat.id,
                actorSubjectId: org.ownerSubject,
                targetVisibility: "user_private",
                expectedAuthorityEpoch: row!.epoch,
                stopActiveWork: true,
                operationKey: crypto.randomUUID(),
              }),
          ),
      );
      expect(removed).toMatchObject({
        ok: true,
        value: { removed: true, dependentSessions: [{ id: chat.id }] },
      });
      expect(narrowed).toMatchObject({ ok: true, value: { changed: true } });
    }, 60_000);
  }
});
