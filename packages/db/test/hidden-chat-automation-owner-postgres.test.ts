// An automation that continues a chat is hidden with that chat, also from its
// own owner. The owner can still list, pause and delete it. These tests hold
// that nobody else can, that the ordinary queries still hide it, and that a
// pause or delete leaves the same rows as an ordinary one, under a database
// owner that bypasses row security and one that does not.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  createScheduledTask,
  createSession,
  deleteScheduledTask,
  getScheduledTask,
  listHiddenChatScheduledTasks,
  listScheduledTasks,
  stopHiddenChatScheduledTask,
  transitionSessionVisibility,
  updateScheduledTask,
  withRlsContext,
  withSessionRlsActorContext,
  type DbClient,
} from "../src";
import { setSubjectRlsContext } from "../src/database";
import { provisionMemberOrganization } from "./helpers/member-organization";
import {
  acquireOwnerPostureDatabase,
  ownerPostures,
  readAccountState,
  stateDifference,
  underOwnerPosture,
  type OwnerPostureDatabase,
} from "./helpers/owner-posture";

let database: OwnerPostureDatabase;
beforeAll(async () => {
  database = await acquireOwnerPostureDatabase("hidden-chat-automation-owner");
  await allow(true);
}, 300_000);
afterAll(async () => await database?.release(), 180_000);

/** Withheld until a later release grants it; every test but one runs with the grant. */
const allow = async (granted: boolean) =>
  await database.admin.unsafe(
    `${granted ? "grant" : "revoke"} execute on function
      opengeni_private.hidden_chat_scheduled_tasks_v1(uuid, uuid, integer),
      opengeni_private.stop_hidden_chat_scheduled_task_v1(uuid, uuid, uuid, text)
      ${granted ? "to" : "from"} opengeni_app`,
  );

// Every access is a row of its backend and transaction. One that a routine did
// not close is still there after the commit.
afterEach(async () => {
  const [left] = await database.admin<{ open: string[] | null }[]>`
    select array_agg(relname::text) as open from pg_class
    where relnamespace = 'opengeni_private'::regnamespace and relkind = 'r'
      and relname ~ '_capabilities$'
      and (xpath('/row/n/text()', query_to_xml(
        format('select count(*) as n from opengeni_private.%I', relname),
        false, true, '')))[1]::text::int > 0`;
  expect(left!.open).toBeNull();
}, 180_000);

/** Ann owns the automation, Bob (a workspace admin here) the chat it continues. */
async function world(client: DbClient) {
  const org = await provisionMemberOrganization(client, database.admin);
  return {
    client,
    accountId: org.organizationId,
    workspaceId: org.workspaceId,
    ann: org.targetSubject,
    bob: org.ownerSubject,
  };
}
type World = Awaited<ReturnType<typeof world>>;

const as = <T>(person: string, body: () => Promise<T>) =>
  withSessionRlsActorContext({ subjectId: person, privateFileOwnerSubjectId: person }, body);

async function chatOf(on: World, person: string) {
  return await as(person, () =>
    createSession(on.client.db, {
      accountId: on.accountId,
      workspaceId: on.workspaceId,
      initialMessage: "Secret plan",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId: person },
      subjectId: person,
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      visibility: "workspace_shared",
    }),
  );
}

async function automation(on: World, person: string, chatId: string | null, name = "nightly") {
  const task = await as(person, () =>
    createScheduledTask(on.client.db, {
      accountId: on.accountId,
      workspaceId: on.workspaceId,
      createdBy: { kind: "subject", subjectId: person },
      name,
      status: "active",
      schedule: { type: "interval", everySeconds: 3600 },
      temporalScheduleId: `hidden-chat-${crypto.randomUUID()}`,
      runMode: chatId ? "existing_session" : "new_session_per_run",
      ...(chatId ? { targetSessionId: chatId } : {}),
      overlapPolicy: "allow_concurrent",
      agentConfig: { prompt: "continue", resources: [], tools: [], metadata: {} },
      metadata: {},
    }),
  );
  await database.admin`update scheduled_tasks set owner_subject_id = ${person},
    reusable_session_id = ${chatId} where id = ${task.id}`;
  return task;
}

const hide = (on: World, chatId: string, person: string) =>
  as(person, () =>
    transitionSessionVisibility(on.client.db, {
      workspaceId: on.workspaceId,
      sessionId: chatId,
      actorSubjectId: person,
      targetVisibility: "user_private",
      expectedAuthorityEpoch: 1,
      operationKey: crypto.randomUUID(),
      stopActiveWork: true,
    }),
  );

/** Ann's automation in Bob's chat, which Bob then makes Only me. */
async function hidden(on: World) {
  const chat = await chatOf(on, on.bob);
  const task = await automation(on, on.ann, chat.id);
  await hide(on, chat.id, on.bob);
  return { chat, task };
}

const list = (on: World, person: string) =>
  as(person, () =>
    listHiddenChatScheduledTasks(on.client.db, {
      workspaceId: on.workspaceId,
      ownerSubjectId: person,
    }),
  );
const stop = (on: World, person: string, taskId: string, action: "pause" | "delete") =>
  as(person, () =>
    stopHiddenChatScheduledTask(on.client.db, {
      workspaceId: on.workspaceId,
      ownerSubjectId: person,
      taskId,
      action,
    }),
  );
const stored = async (taskId: string) => {
  const [row] = await database.admin`
    select status, deleted_at is not null as deleted from scheduled_tasks where id = ${taskId}`;
  return { ...row };
};
const running = { status: "active", deleted: false };

describe.each([...ownerPostures])("an automation in a hidden chat, owner %s", (posture) => {
  const under = (body: (on: World) => Promise<void>) => () =>
    underOwnerPosture(database, posture, async (client) => body(await world(client)));

  test(
    "its owner sees only what they made, and not through the ordinary queries",
    under(async (on) => {
      const { chat, task } = await hidden(on);
      await database.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`insert into scheduled_task_runs
          (id, account_id, workspace_id, task_id, trigger_type, status, scheduled_at, fired_at,
            created_at)
          select id, ${on.accountId}, ${on.workspaceId}, ${task.id}, 'schedule', 'failed',
            at, at, created
          from (values
            (gen_random_uuid(), '2026-01-01T03:04:05Z'::timestamptz,
              '2026-01-01T03:04:05Z'::timestamptz),
            -- Created together: the higher id is the newest, as in the ordinary list.
            (overlay(gen_random_uuid()::text placing 'ffff' from 1)::uuid, '2026-01-02T03:04:05Z',
              '2026-01-02T03:04:05Z'),
            (overlay(gen_random_uuid()::text placing '0000' from 1)::uuid, '2026-01-02T03:04:04Z',
              '2026-01-02T03:04:05Z'),
            (gen_random_uuid(), '2025-12-31T03:04:05Z', '2025-12-31T03:04:05Z')
          ) fired(id, at, created)`;
      });
      const rows = await list(on, on.ann);
      expect(rows).toEqual([
        {
          id: task.id,
          name: "nightly",
          status: "active",
          schedule: { type: "interval", everySeconds: 3600 },
          createdAt: task.createdAt,
          lastRunAt: "2026-01-02T03:04:05.000Z",
        },
      ]);
      expect(JSON.stringify(rows)).not.toContain(chat.id);
      await as(on.ann, async () => {
        expect(await getScheduledTask(on.client.db, on.workspaceId, task.id)).toBeNull();
        expect(await listScheduledTasks(on.client.db, on.workspaceId)).toEqual([]);
      });
    }),
    180_000,
  );

  test(
    "nobody else can list or stop it, the chat's owner and an admin included",
    under(async (on) => {
      const { task } = await hidden(on);
      const strangers = [on.bob, `user:${crypto.randomUUID()}`, `api_key:${crypto.randomUUID()}`];
      for (const person of strangers) {
        expect(await list(on, person)).toEqual([]);
        expect(await stop(on, person, task.id, "pause")).toBe(false);
        expect(await stop(on, person, task.id, "delete")).toBe(false);
      }
      expect(await stored(task.id)).toEqual(running);
    }),
    180_000,
  );

  test(
    "no person, an agent, or a wrong scope gets nothing",
    under(async (on) => {
      const { task } = await hidden(on);
      const call = (settings: Record<string, string>, account = on.accountId) =>
        withRlsContext(
          on.client.db,
          { accountId: on.accountId, workspaceId: on.workspaceId },
          async (db) => {
            if (settings.person) await setSubjectRlsContext(db, settings.person);
            for (const [name, value] of Object.entries(settings))
              if (name !== "person")
                await db.execute(sql`select set_config(${name}, ${value}, true)`);
            const listed = (await db.execute(
              sql`select id from opengeni_private.hidden_chat_scheduled_tasks_v1(
                ${account}::uuid, ${on.workspaceId}::uuid, 10)`,
            )) as unknown as { id: string }[];
            const [stopped] = (await db.execute(
              sql`select opengeni_private.stop_hidden_chat_scheduled_task_v1(
                ${account}::uuid, ${on.workspaceId}::uuid, ${task.id}::uuid, 'pause') as stopped`,
            )) as unknown as { stopped: boolean }[];
            return { listed: listed.length, stopped: stopped!.stopped };
          },
        );
      const nothing = { listed: 0, stopped: false };
      expect(await call({})).toEqual(nothing);
      expect(
        await call({ person: on.ann, "opengeni.agent_root_session_id": crypto.randomUUID() }),
      ).toEqual(nothing);
      expect(
        await call({ person: on.ann, "opengeni.initiating_human_subject_id": on.bob }),
      ).toEqual(nothing);
      await expect(call({ person: on.ann }, crypto.randomUUID())).rejects.toThrow();
      expect(await stored(task.id)).toEqual(running);
      // The same call as its owner answers, so the refusals above mean something.
      expect(await call({ person: on.ann })).toEqual({ listed: 1, stopped: true });
    }),
    180_000,
  );

  test(
    "another organization's automation is out of reach, also of the same person",
    under(async (on) => {
      const other = await world(on.client);
      const here = (await hidden(on)).task;
      const there = (await hidden(other)).task;
      const both = { here: await stored(here.id), there: await stored(there.id) };
      expect(both).toEqual({ here: running, there: running });
      // Ann owns both, so only the organization tells them apart.
      await database.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update scheduled_tasks set owner_subject_id = ${on.ann} where id = ${there.id}`;
      });
      expect((await list(on, on.ann)).map((row) => row.id)).toEqual([here.id]);
      expect((await list(other, on.ann)).map((row) => row.id)).toEqual([there.id]);
      expect(await list(other, other.ann)).toEqual([]);
      for (const action of ["pause", "delete"] as const) {
        expect(await stop(on, on.ann, there.id, action)).toBe(false);
        expect(await stop(other, on.ann, here.id, action)).toBe(false);
      }
      expect(await stored(here.id)).toEqual(running);
      expect(await stored(there.id)).toEqual(running);
      expect(await stop(on, on.ann, here.id, "pause")).toBe(true);
      expect(await stored(there.id)).toEqual(running);
    }),
    180_000,
  );

  test(
    "automations their owner can see are left to the ordinary queries",
    under(async (on) => {
      const shared = await automation(on, on.ann, (await chatOf(on, on.bob)).id, "shared chat");
      const none = await automation(on, on.ann, null, "no chat");
      const own = await chatOf(on, on.ann);
      const mine = await automation(on, on.ann, own.id, "my chat");
      await hide(on, own.id, on.ann);
      expect(await list(on, on.ann)).toEqual([]);
      for (const task of [shared, none, mine]) {
        expect(await stop(on, on.ann, task.id, "delete")).toBe(false);
        expect(await stored(task.id)).toEqual(running);
      }
    }),
    180_000,
  );

  test(
    "one locked to the app or key that made it stays with that app or key",
    under(async (on) => {
      const { task } = await hidden(on);
      const madeBy = (creator: string) =>
        database.admin.begin(async (tx) => {
          await tx`set local session_replication_role = replica`;
          await tx`update scheduled_tasks
            set creator_locked = true, created_by_subject_id = ${creator} where id = ${task.id}`;
        });
      await madeBy(`api_key:${crypto.randomUUID()}`);
      expect(await list(on, on.ann)).toEqual([]);
      expect(await stop(on, on.ann, task.id, "pause")).toBe(false);
      expect(await stop(on, on.ann, task.id, "delete")).toBe(false);
      expect(await stored(task.id)).toEqual(running);
      await madeBy(on.ann);
      expect(await list(on, on.ann)).toMatchObject([{ id: task.id }]);
      expect(await stop(on, on.ann, task.id, "pause")).toBe(true);
    }),
    180_000,
  );

  test(
    "a pause and a delete can be repeated, and a deleted one is gone",
    under(async (on) => {
      const { task } = await hidden(on);
      expect(await stop(on, on.ann, task.id, "pause")).toBe(true);
      expect(await stop(on, on.ann, task.id, "pause")).toBe(true);
      expect(await list(on, on.ann)).toMatchObject([{ id: task.id, status: "paused" }]);
      expect(await stop(on, on.ann, task.id, "delete")).toBe(true);
      expect(await stored(task.id)).toEqual({ status: "paused", deleted: true });
      expect(await list(on, on.ann)).toEqual([]);
      expect(await stop(on, on.ann, task.id, "delete")).toBe(false);
      expect(await stop(on, on.ann, crypto.randomUUID(), "delete")).toBe(false);
    }),
    180_000,
  );

  test.each(["pause", "delete"] as const)(
    "a %s leaves the rows an ordinary one does",
    async (action) => {
      await underOwnerPosture(database, posture, async (client) => {
        const after = async (ordinary: boolean) => {
          const on = await world(client);
          const chat = await chatOf(on, on.bob);
          const task = await automation(on, on.ann, chat.id);
          // As after a sync: the entry of the create is settled.
          await database.admin`delete from scheduled_task_schedule_outbox where task_id = ${task.id}`;
          if (ordinary) {
            await as(on.ann, async () => {
              if (action === "pause")
                await updateScheduledTask(client.db, on.workspaceId, task.id, { status: "paused" });
              else await deleteScheduledTask(client.db, on.workspaceId, task.id);
            });
            await hide(on, chat.id, on.bob);
          } else {
            await hide(on, chat.id, on.bob);
            expect(await stop(on, on.ann, task.id, action)).toBe(true);
          }
          const state = await readAccountState(database.admin, on.accountId, {
            [on.accountId]: "account",
            [on.workspaceId]: "workspace",
            [on.ann]: "ann",
            [on.bob]: "bob",
            [chat.id]: "chat",
            [task.id]: "task",
          });
          return Object.fromEntries(
            Object.entries(state).filter(([table]) => /schedul|event_/.test(table)),
          );
        };
        const difference = stateDifference(await after(true), await after(false));
        const rows = Object.values(difference).flatMap((entry) =>
          entry.left.map((row, at) => {
            const left = JSON.parse(row) as Record<string, unknown>;
            const right = JSON.parse(entry.right[at]!) as Record<string, unknown>;
            return Object.keys(left).filter(
              (key) => JSON.stringify(left[key]) !== JSON.stringify(right[key]),
            );
          }),
        );
        // The API claims its own clean-up for a moment to do it at once. This
        // one waits for the control worker, so it is unclaimed.
        expect(rows).toEqual(
          action === "pause" ? [] : [["claim_id", "claim_until", "attempt_count"]],
        );
      });
    },
    180_000,
  );

  test(
    "while the grant is withheld the list is empty and nothing is stopped",
    under(async (on) => {
      const { task } = await hidden(on);
      await allow(false);
      try {
        expect(await list(on, on.ann)).toEqual([]);
        expect(await stop(on, on.ann, task.id, "delete")).toBe(false);
        expect(await stored(task.id)).toEqual(running);
      } finally {
        await allow(true);
      }
    }),
    180_000,
  );
});
