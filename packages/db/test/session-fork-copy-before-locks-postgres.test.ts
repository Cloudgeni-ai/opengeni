import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  createSession,
  ensureManagedAccessForUser,
  forkSessionContent,
  SessionTenancyAccessError,
  SessionTenancyConflictError,
  type DbClient,
} from "../src/index";
import { rawRows, withWorkspaceSubjectRls } from "../src/database";
import {
  acquireOwnerPostureDatabase,
  ownerPostures,
  underOwnerPosture,
  type OwnerPostureDatabase,
} from "./helpers/owner-posture";

// A fork copies its history before it takes the workspace's locks and compares
// the source with the copy once it holds them. A test-only trigger stops the
// copy at its first row, so each test decides what happens meanwhile.
const ITEMS = 40;
const MESSAGE_AT = 30;
const PAUSE = 831_700_1;
let database: OwnerPostureDatabase;

beforeAll(async () => {
  database = await acquireOwnerPostureDatabase("session-fork-copy-before-locks");
  await database.admin.unsafe(`
    create table public.fork_copy_sources (session_id uuid primary key);
    grant select on public.fork_copy_sources to public;
    create function public.pause_fork_copy() returns trigger language plpgsql as $$
    begin
      if not exists (select 1 from public.fork_copy_sources s where s.session_id = new.session_id) then
        perform pg_advisory_xact_lock(${PAUSE});
      end if;
      return new;
    end $$;
    create trigger a_pause_fork_copy before insert on session_history_items
      for each row when (new.position = 1) execute function public.pause_fork_copy();`);
}, 900_000);

afterAll(async () => {
  await database?.release();
}, 180_000);

async function person(client: DbClient) {
  const userId = `fork-${crypto.randomUUID()}`;
  const email = `${userId}@example.test`;
  await database.admin`insert into auth_users(id, name, email) values (${userId}, 'Alex', ${email})`;
  const access = await ensureManagedAccessForUser(client.db, { userId, email, name: "Alex" });
  return { access, subjectId: `user:${userId}` };
}

/** A shared chat with a finished turn, and a colleague who may read it. */
async function chat(client: DbClient) {
  const owner = await person(client);
  const { accountId } = owner.access.workspaceGrants.find(
    (grant) => grant.workspaceId === owner.access.defaultWorkspaceId,
  )!;
  const workspaceId = crypto.randomUUID();
  const colleague = `user:colleague-${crypto.randomUUID()}`;
  const admin = database.admin;
  await admin.begin(async (tx) => {
    await tx`select set_config('opengeni.account_id', ${accountId}, true),
      set_config('opengeni.workspace_id', ${workspaceId}, true)`;
    await tx`insert into workspaces (id, account_id, name) values (${workspaceId}, ${accountId}, 'Shared')`;
    await tx`insert into workspace_inference_controls (workspace_id, account_id)
      values (${workspaceId}, ${accountId})`;
    await tx`insert into workspace_memberships (account_id, workspace_id, subject_id, role)
      values (${accountId}, ${workspaceId}, ${owner.subjectId}, 'admin')`;
    const personal = crypto.randomUUID();
    await tx`insert into workspaces (id, account_id, name) values (${personal}, ${accountId}, 'Colleague')`;
    await tx`insert into organization_memberships
      (account_id, subject_id, role, status, personal_workspace_id)
      values (${accountId}, ${colleague}, 'member', 'active', ${personal})`;
    await tx`insert into workspace_memberships (account_id, workspace_id, subject_id, role)
      values (${accountId}, ${workspaceId}, ${colleague}, 'admin')`;
  });
  const source = await newChat(client, { accountId, workspaceId, subjectId: owner.subjectId });
  await admin`insert into public.fork_copy_sources values (${source.id})`;
  const turnId = crypto.randomUUID();
  const eventId = crypto.randomUUID();
  await admin.begin(async (tx) => {
    await tx`select set_config('opengeni.session_variable_set_attachments_v1', '1', true),
      set_config('opengeni.account_id', ${accountId}, true),
      set_config('opengeni.workspace_id', ${workspaceId}, true)`;
    await tx`insert into session_turns (
      id, account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
      status, position, prompt, model, reasoning_effort, sandbox_backend
    ) values (${turnId}, ${accountId}, ${workspaceId}, ${source.id}, ${eventId},
      'fork-copy-test', 'completed', 1, 'Here', 'scripted-model', 'medium', 'none')`;
    await tx`insert into session_events (
      id, account_id, workspace_id, session_id, turn_id, sequence, type, payload
    ) select ${eventId}, ${accountId}, ${workspaceId}, ${source.id}, ${turnId},
      last_sequence + 1, 'user.message', '{"text":"Here"}'
      from session_event_cursors where session_id = ${source.id}`;
    await tx`insert into session_history_items
      (account_id, workspace_id, session_id, turn_id, position, item_ordered)
      select ${accountId}, ${workspaceId}, ${source.id},
        case when n = ${MESSAGE_AT} then ${turnId}::uuid end, n,
        jsonb_build_object('type', 'message', 'role', case when n = ${MESSAGE_AT} then 'user'
          else 'assistant' end, 'content', 'Item ' || n)
      from generate_series(1, ${ITEMS}) n`;
  });
  return { accountId, workspaceId, sourceId: source.id, turnId, eventId, colleague };
}

type Chat = Awaited<ReturnType<typeof chat>>;

const newChat = (
  client: DbClient,
  at: { accountId: string; workspaceId: string; subjectId: string },
) =>
  createSession(client.db, {
    accountId: at.accountId,
    workspaceId: at.workspaceId,
    visibility: "workspace_shared",
    initialMessage: "",
    resources: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: at.subjectId },
    subjectId: at.subjectId,
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });

const fork = (client: DbClient, at: Chat, sourceEventId?: string, operationKey?: string) =>
  forkSessionContent(client.db, {
    sourceWorkspaceId: at.workspaceId,
    sourceSessionId: at.sourceId,
    actorSubjectId: at.colleague,
    destinationWorkspaceId: at.workspaceId,
    destinationVisibility: "workspace_shared",
    workspaceSharedAcknowledged: false,
    operationKey: operationKey ?? `fork-${crypto.randomUUID()}`,
    ...(sourceEventId ? { sourceEventId } : {}),
  });

async function waitUntilPaused(copies: number) {
  for (let tries = 0; tries < 1_500; tries += 1) {
    const [row] = await database.admin<{ waiting: number }[]>`
      select count(*)::int as waiting from pg_locks
      where locktype = 'advisory' and objid = ${PAUSE} and not granted
        and pid <> pg_backend_pid()
        and database = (select oid from pg_database where datname = current_database())`;
    if (row!.waiting >= copies) return;
    await Bun.sleep(10);
  }
  throw new Error("The fork never reached its copy");
}

/** Runs `during` while the copies that `start` begins are stopped at their first row. */
async function whileCopying<T>(start: () => Promise<T>[], during: () => Promise<unknown>) {
  const gate = await database.admin.reserve();
  try {
    await gate`select pg_advisory_lock(${PAUSE})`;
    const running = start();
    const settled = Promise.allSettled(running);
    try {
      await waitUntilPaused(running.length);
      // A wait for the fork would never end: the fork waits for this.
      await Promise.race([
        during(),
        Bun.sleep(10_000).then(() => {
          throw new Error("Something waited for the fork");
        }),
      ]);
    } finally {
      await gate`select pg_advisory_unlock(${PAUSE})`;
    }
    return await settled;
  } finally {
    gate.release();
  }
}

const items = async (sessionId: string) => [
  ...(await database.admin`select position::int, item_ordered::text as item, active
    from session_history_items where session_id = ${sessionId} order by position`),
];
const forksOf = async (at: Chat) =>
  (await database.admin`select id from sessions where forked_from_session_id = ${at.sourceId}`)
    .length;
const rowsWithoutChat = async () =>
  (
    await database.admin`select 1 from session_history_items h
    where not exists (select 1 from sessions s where s.id = h.session_id)`
  ).length;

const changeItem = (at: Chat, position: number, content: string) =>
  database.admin`update session_history_items
    set item_ordered = json_build_object('type', 'message', 'role', 'assistant', 'content', ${content}::text)
    where session_id = ${at.sourceId} and position = ${position}`;
const appendItem = (at: Chat, position: number) =>
  database.admin`insert into session_history_items (account_id, workspace_id, session_id, position, item_ordered)
    values (${at.accountId}, ${at.workspaceId}, ${at.sourceId}, ${position},
      '{"type":"message","role":"assistant","content":"Later"}')`;

function rejection(result: PromiseSettledResult<unknown> | undefined): unknown {
  if (result?.status !== "rejected") throw new Error("The fork was expected to fail");
  return result.reason;
}

const kinds = [
  { kind: "a whole chat", at: (_: Chat): string | undefined => undefined, count: ITEMS },
  { kind: "a chat at a message", at: (source: Chat) => source.eventId, count: MESSAGE_AT },
];

for (const posture of ownerPostures) {
  describe(`routines' owner ${posture}`, () => {
    for (const { kind, at, count } of kinds) {
      test(`other work in the workspace carries on while ${kind} is copied`, async () => {
        await underOwnerPosture(database, posture, async (client) => {
          const source = await chat(client);
          const other = await newChat(client, { ...source, subjectId: source.colleague });
          const [result] = await whileCopying(
            () => [fork(client, source, at(source))],
            async () => {
              // The fork used to hold these locks while it copied.
              await withWorkspaceSubjectRls(
                client.db,
                source.workspaceId,
                source.colleague,
                async (tx) => {
                  await rawRows(
                    tx,
                    sql`select pg_advisory_xact_lock(
                    hashtextextended('session-tenancy:' || ${source.workspaceId}, 0))`,
                  );
                  await rawRows(
                    tx,
                    sql`select id from sessions
                    where id in (${other.id}::uuid, ${source.sourceId}::uuid) for update`,
                  );
                },
              );
              await newChat(client, { ...source, subjectId: source.colleague });
              expect(await forksOf(source)).toBe(0);
              expect(await rowsWithoutChat()).toBe(0);
            },
          );
          if (result?.status !== "fulfilled") throw rejection(result);
          expect(result.value.copiedHistoryItemCount).toBe(count);
          expect(await items(result.value.sessionId)).toEqual(
            (await items(source.sourceId)).slice(0, count),
          );
        });
      }, 120_000);

      test(`a change to what was copied of ${kind} is in the fork, whole`, async () => {
        await underOwnerPosture(database, posture, async (client) => {
          const source = await chat(client);
          const [result] = await whileCopying(
            () => [fork(client, source, at(source))],
            async () => {
              await changeItem(source, 5, "Changed during the copy");
              await database.admin`delete from session_history_items
                where session_id = ${source.sourceId} and position = 7`;
            },
          );
          if (result?.status !== "fulfilled") throw rejection(result);
          const copied = await items(result.value.sessionId);
          expect(result.value.copiedHistoryItemCount).toBe(count - 1);
          expect(copied).toEqual((await items(source.sourceId)).slice(0, count - 1));
          expect(JSON.stringify(copied)).toContain("Changed during the copy");
          expect(await rowsWithoutChat()).toBe(0);
        });
      }, 120_000);
    }
  });
}

describe("changes during the copy", () => {
  let client: DbClient;
  let source: Chat;
  beforeEach(async () => {
    source = await underOwnerPosture(database, "nobypassrls", chat);
  });
  const run = (body: () => Promise<void>) =>
    underOwnerPosture(database, "nobypassrls", async (opened) => {
      client = opened;
      await body();
      // Whatever happened, no history is left without its chat.
      expect(await rowsWithoutChat()).toBe(0);
    });

  test(
    "new rows end up in a fork of the whole chat, and don't disturb a fork at a message",
    () =>
      run(async () => {
        const [whole] = await whileCopying(
          () => [fork(client, source)],
          () => appendItem(source, ITEMS + 1),
        );
        if (whole?.status !== "fulfilled") throw rejection(whole);
        expect(whole.value.copiedHistoryItemCount).toBe(ITEMS + 1);
        const [message] = await whileCopying(
          () => [fork(client, source, source.eventId)],
          () => appendItem(source, ITEMS + 2),
        );
        if (message?.status !== "fulfilled") throw rejection(message);
        expect(message.value.copiedHistoryItemCount).toBe(MESSAGE_AT);
      }),
    120_000,
  );

  for (const { kind, at } of kinds) {
    test(
      `${kind} made private to its owner isn't forked`,
      () =>
        run(async () => {
          const [result] = await whileCopying(
            () => [fork(client, source, at(source))],
            () =>
              database.admin.begin(async (tx) => {
                await tx`set local session_replication_role = replica`;
                await tx`update sessions set visibility = 'user_private' where id = ${source.sourceId}`;
              }),
          );
          expect(rejection(result)).toBeInstanceOf(SessionTenancyAccessError);
          expect(await forksOf(source)).toBe(0);
        }),
      120_000,
    );

    test(
      `somebody who lost access to the workspace gets no fork of ${kind}`,
      () =>
        run(async () => {
          const [result] = await whileCopying(
            () => [fork(client, source, at(source))],
            () => database.admin`delete from workspace_memberships
            where workspace_id = ${source.workspaceId} and subject_id = ${source.colleague}`,
          );
          expect(rejection(result)).toBeInstanceOf(SessionTenancyAccessError);
          expect(await forksOf(source)).toBe(0);
        }),
      120_000,
    );

    test(
      `a deleted source gives no fork of ${kind}`,
      () =>
        run(async () => {
          const [result] = await whileCopying(
            () => [fork(client, source, at(source))],
            () => database.admin`delete from sessions where id = ${source.sourceId}`,
          );
          expect(rejection(result)).toBeInstanceOf(SessionTenancyAccessError);
        }),
      120_000,
    );

    test(
      `a deleted workspace gives no fork of ${kind}`,
      () =>
        run(async () => {
          const [result] = await whileCopying(
            () => [fork(client, source, at(source))],
            () =>
              database.admin.begin(async (tx) => {
                // Only the row the fork asks for; deleting a workspace has its own tests.
                await tx`set local session_replication_role = replica`;
                await tx`delete from workspaces where id = ${source.workspaceId}`;
              }),
          );
          expect(rejection(result)).toBeInstanceOf(SessionTenancyAccessError);
          expect(await forksOf(source)).toBe(0);
          await database.admin.begin(async (tx) => {
            await tx`set local session_replication_role = replica`;
            await tx`delete from session_history_items where workspace_id = ${source.workspaceId}`;
          });
        }),
      120_000,
    );

    test(
      `two requests with one key make one fork of ${kind}`,
      () =>
        run(async () => {
          const key = `fork-${crypto.randomUUID()}`;
          const results = await whileCopying(
            () => [fork(client, source, at(source), key), fork(client, source, at(source), key)],
            async () => undefined,
          );
          const done = results.map((result) => {
            if (result.status !== "fulfilled") throw result.reason;
            return result.value;
          });
          expect(done.map((result) => result.replay).sort()).toEqual([false, true]);
          expect(done[0]!.sessionId).toBe(done[1]!.sessionId);
          expect(await forksOf(source)).toBe(1);
        }),
      120_000,
    );

    test(
      `${kind} that keeps changing is refused after three copies`,
      () =>
        run(async () => {
          const attempts = 3;
          const gates = [await database.admin.reserve(), await database.admin.reserve()] as const;
          try {
            await gates[0]`select pg_advisory_lock(${PAUSE})`;
            const running = Promise.allSettled([fork(client, source, at(source))]);
            await waitUntilPaused(1);
            for (let attempt = 1; attempt <= attempts; attempt += 1) {
              await changeItem(source, 5, `Change ${attempt}`);
              const held = gates[(attempt - 1) % 2]!;
              if (attempt === attempts) {
                await held`select pg_advisory_unlock(${PAUSE})`;
                break;
              }
              // The next gate queues behind the copy, and gets the lock when the
              // failed copy has been rolled back. The copy after it stops again.
              const next = gates[attempt % 2]!`select pg_advisory_lock(${PAUSE})`.execute();
              await waitUntilPaused(2);
              await held`select pg_advisory_unlock(${PAUSE})`;
              await next;
              await waitUntilPaused(1);
            }
            const [result] = await running;
            const error = rejection(result);
            expect(error).toBeInstanceOf(SessionTenancyConflictError);
            expect((error as SessionTenancyConflictError).reason).toBe("not_quiescent");
            expect(await forksOf(source)).toBe(0);
          } finally {
            for (const gate of gates) {
              await gate`select pg_advisory_unlock_all()`;
              gate.release();
            }
          }
        }),
      120_000,
    );
  }

  test(
    "a chat that gets work is refused as a whole, and can be forked at a message",
    () =>
      run(async () => {
        const startWork = () =>
          database.admin.begin(async (tx) => {
            await tx`select set_config('opengeni.session_variable_set_attachments_v1', '1', true),
            set_config('opengeni.account_id', ${source.accountId}, true),
            set_config('opengeni.workspace_id', ${source.workspaceId}, true)`;
            await tx`insert into session_turns (
            account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
            status, position, prompt, model, reasoning_effort, sandbox_backend
          ) values (${source.accountId}, ${source.workspaceId}, ${source.sourceId},
            ${crypto.randomUUID()}, 'fork-copy-test', 'queued', 2, 'Next', 'scripted-model',
            'medium', 'none')`;
          });
        const [whole] = await whileCopying(() => [fork(client, source)], startWork);
        const error = rejection(whole);
        expect(error).toBeInstanceOf(SessionTenancyConflictError);
        expect((error as SessionTenancyConflictError).blocker).toBe("nonterminal_turn");
        expect(await forksOf(source)).toBe(0);
        expect((await fork(client, source, source.eventId)).copiedHistoryItemCount).toBe(
          MESSAGE_AT,
        );
      }),
    120_000,
  );
});

test("only a transaction that asks for it checks the history's keys late", async () => {
  const keys = await database.admin`select conname, condeferrable, condeferred, convalidated
    from pg_constraint where conrelid = 'session_history_items'::regclass and contype = 'f'
      -- Always checked late: deleting a chat removes the file and the item in either order.
      and conname <> 'session_history_items_item_file_fk'
    order by conname`;
  expect([...keys]).toEqual(
    ["account_id", "session_id", "turn_id", "workspace_id"].map((column) => ({
      conname: `session_history_items_${column}_fkey`,
      condeferrable: column !== "turn_id",
      condeferred: false,
      convalidated: true,
    })),
  );
  await underOwnerPosture(database, "nobypassrls", async (client) => {
    const source = await chat(client);
    let checked = false;
    const insertion = database.admin.begin(async (tx) => {
      await tx`insert into session_history_items (account_id, workspace_id, session_id, position, item_ordered)
        values (${source.accountId}, ${source.workspaceId}, ${crypto.randomUUID()}, 2, '{}')`.catch(
        (error: unknown) => {
          checked = true;
          throw error;
        },
      );
    });
    await expect(insertion).rejects.toMatchObject({ code: "23503" });
    expect(checked).toBe(true);
  });
});

test("the runtime role can neither write history without a chat nor call the copy", async () => {
  await underOwnerPosture(database, "nobypassrls", async (client) => {
    const source = await chat(client);
    const attempt = (statement: ReturnType<typeof sql>) =>
      withWorkspaceSubjectRls(client.db, source.workspaceId, source.colleague, (tx) =>
        rawRows(tx, statement),
      ).then(
        () => null,
        (error: { cause?: { code?: string }; code?: string }) => error.cause?.code ?? error.code,
      );
    expect(
      await attempt(sql`insert into session_history_items
        (account_id, workspace_id, session_id, position, item_ordered)
        values (${source.accountId}::uuid, ${source.workspaceId}::uuid, gen_random_uuid(), 2, '{}')`),
    ).toBe("42501");
    expect(
      await attempt(sql`select opengeni_private.copy_session_fork_history(
        ${source.accountId}::uuid, ${source.workspaceId}::uuid, ${source.sourceId}::uuid,
        null, gen_random_uuid())`),
    ).toBe("42501");
  });
});
