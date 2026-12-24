import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { rawRows } from "../src/database";
import { SessionEventPersistenceError } from "../src/persistence-errors";
import { type AppendEventInput, withWorkspaceRls } from "../src/index";
import {
  type ClaimedAttempt,
  FENCE_START,
  SEMANTIC_FENCE,
  startAttemptWaitsFixture,
} from "./attempt-waits-fixture";
import { refuseEachStatementOnce } from "./helpers/refuse-each-statement";

// An attempt's plain append waits on the database twice: the fence leaves with
// BEGIN, the events with COMMIT. The statements, their order, what is refused
// and what a failure leaves behind stay as when each answer was awaited.

let fixture: Awaited<ReturnType<typeof startAttemptWaitsFixture>>;
let shared: SharedTestDatabase;

beforeAll(async () => {
  fixture = await startAttemptWaitsFixture("attempt-append-waits");
  shared = fixture.shared;
  // An event of this type fails in the database; `sqlstate` says how, and a
  // counter outside the transaction how many more times.
  await shared.admin.unsafe(`
    create sequence append_probe_failures;
    grant usage, select, update on append_probe_failures to public;
    create function append_probe() returns trigger language plpgsql as $$
    begin
      if nextval('append_probe_failures') <= (new.payload ->> 'failures')::int then
        raise exception 'append probe' using errcode = new.payload ->> 'sqlstate';
      end if;
      return new;
    end $$;
    create trigger append_probe before insert on session_events for each row
      when (new.payload ? 'sqlstate') execute function append_probe();`);
}, 180_000);

beforeEach(async () => {
  await shared.admin.unsafe("alter sequence append_probe_failures restart");
});

afterAll(async () => {
  await fixture?.close();
}, 60_000);

const delta: AppendEventInput = { type: "agent.message.delta", payload: { text: "a" } };
const request = (phase: string, payload = {}): AppendEventInput => ({
  type: "agent.model.request",
  payload: { phase, ...payload },
});
const failing = (sqlstate: string, failures: number, type = delta.type): AppendEventInput => ({
  type,
  payload: { phase: "started", sqlstate, failures },
});

const stored = async ({ sessionId }: ClaimedAttempt) =>
  await shared.admin<{ type: string; sequence: number; association: string }[]>`
    select type, sequence::int, turn_association as association from session_events
    where session_id = ${sessionId} order by sequence`;
const cursor = async ({ sessionId }: ClaimedAttempt) =>
  (
    await shared.admin<{ last: number }[]>`
      select last_sequence::int as last from session_event_cursors where session_id = ${sessionId}`
  )[0]!.last;
const milestones = async ({ turnId }: ClaimedAttempt) =>
  (
    await shared.admin<{ milestone: string }[]>`
      select milestone from session_turn_startup_milestones
      where turn_id = ${turnId} order by milestone`
  ).map(({ milestone }) => milestone);

test.each([false, true])("a stream of deltas waits twice (child session: %p)", async (child) => {
  const chat = await fixture.attempt(child);
  const { result, waits, statements } = await fixture.measured(() => chat.append([delta, delta]));
  expect(waits).toBe(2);
  expect(statements).toEqual([
    ...FENCE_START,
    "lock sessions",
    "lock session_turns",
    "lock session_turn_attempts",
    "session_attempt_interruptions",
    "ancestry",
    "range",
    "session_events",
    "commit",
  ]);
  expect(result.accepted).toBe(true);
  const rows = await stored(chat);
  expect(result.events.map(({ sequence }) => sequence)).toEqual(
    rows.slice(-2).map(({ sequence }) => sequence),
  );
  expect(await cursor(chat)).toBe(rows.at(-1)!.sequence);
});

test("a semantic append waits twice, with its milestones, and once more for a child's ancestry", async () => {
  const root = await fixture.attempt();
  const first = await root.append([request("started"), request("first_byte")]);
  expect(first.canonicalStartupMilestones.map(({ milestone }) => milestone)).toEqual([
    "provider_dispatch",
    "first_byte",
  ]);
  const again = await fixture.measured(() =>
    root.append([request("started"), request("first_byte")]),
  );
  expect(again.waits).toBe(2);
  expect(again.statements).toEqual([
    ...SEMANTIC_FENCE,
    "session_events",
    "session_turn_startup_milestones",
    "session_turn_startup_milestones",
    "commit",
  ]);
  // Only the transaction that inserted a milestone reports it.
  expect(again.result.canonicalStartupMilestones).toEqual([]);

  const child = await fixture.attempt(true);
  const ofChild = await fixture.measured(() => child.append([request("completed")]));
  expect(ofChild.waits).toBe(3);
  expect(ofChild.statements).toEqual([...SEMANTIC_FENCE, "ancestry", "session_events", "commit"]);
});

test("events that need an answer inside the transaction still get it", async () => {
  const chat = await fixture.attempt();
  const { canonicalStartupMilestones } = await chat.append([
    { type: "turn.started", payload: {} },
    request("started"),
  ]);
  expect(canonicalStartupMilestones.map(({ milestone }) => milestone)).toEqual([
    "queue",
    "provider_dispatch",
  ]);
  const answer: AppendEventInput = {
    type: "agent.message.completed",
    payload: { text: "Done", phase: "final_answer" },
  };
  expect((await chat.append([answer])).events).toHaveLength(1);
  expect((await chat.append([answer])).events).toHaveLength(0);

  // A completed request ends the turn's recovery count in the same transaction.
  await shared.admin`
    update session_turns set metadata = metadata || '{"providerRecoveryCount": 2}'
    where id = ${chat.turnId}`;
  await chat.append([request("completed")]);
  const [turn] = await shared.admin<{ metadata: Record<string, unknown> }[]>`
    select metadata from session_turns where id = ${chat.turnId}`;
  expect(turn!.metadata).not.toHaveProperty("providerRecoveryCount");

  // Its count of waits for capacity ends only with an answer that says something.
  const waited = async () =>
    (
      await shared.admin<{ waited: boolean }[]>`
        select metadata ? 'codexCapacityRecoveryV1' as waited from session_turns
        where id = ${chat.turnId}`
    )[0]!.waited;
  await shared.admin`
    update session_turns set metadata = metadata || ${shared.admin.json({
      codexCapacityRecoveryV1: {
        falseResumptions: 1,
        resumeGeneration: null,
        retryNotBefore: null,
      },
    })} where id = ${chat.turnId}`;
  await chat.append([request("completed")]);
  expect(await waited()).toBe(true);
  await chat.append([request("completed", { meaningfulOutput: true })]);
  expect(await waited()).toBe(false);
});

test("a replaced attempt's events are kept as rejected, never as the turn's", async () => {
  const chat = await fixture.attempt();
  const before = await stored(chat);
  const late = await chat.append([delta], { by: crypto.randomUUID() }).catch((error) => error);
  expect(late).toBeInstanceOf(Error);
  expect(await stored(chat)).toEqual(before);

  await shared.admin`
    update session_turns set execution_generation = execution_generation + 1
    where id = ${chat.turnId}`;
  const rejected = await chat.append([delta, request("started")]);
  expect(rejected.accepted).toBe(false);
  expect(rejected.canonicalStartupMilestones).toEqual([]);
  expect((await stored(chat)).slice(before.length)).toMatchObject([
    { type: "turn.event.rejected_late", association: "late_rejected" },
    { type: "turn.event.rejected_late", association: "late_rejected" },
  ]);
  expect(await milestones(chat)).not.toContain("provider_dispatch");

  // Streamed text takes the lighter locks; its rejection is recorded under the full ones.
  const { result, statements } = await fixture.measured(() => chat.append([delta]));
  expect(result.accepted).toBe(false);
  expect(statements.filter((statement) => statement === "begin")).toHaveLength(2);
  const afterwards = (await stored(chat)).slice(before.length + 2);
  expect(afterwards).toHaveLength(3);
  expect(new Set(afterwards.map(({ association }) => association))).toEqual(
    new Set(["late_rejected"]),
  );
});

test.each([delta.type, "agent.model.request"] as const)(
  "a database failure of %s stores nothing and is the error reported",
  async (type) => {
    const chat = await fixture.attempt();
    const before = [await stored(chat), await cursor(chat), await milestones(chat)];
    const error = await chat.append([failing("22000", 99, type)]).catch((caught) => caught);
    expect(error).toBeInstanceOf(SessionEventPersistenceError);
    expect((error as SessionEventPersistenceError).details).toMatchObject({
      sqlState: "22000",
      attempts: 1,
      retryOutcome: "not_retryable",
    });
    expect([await stored(chat), await cursor(chat), await milestones(chat)]).toEqual(before);
    // The connection is fit for the next one.
    expect((await chat.append([delta])).accepted).toBe(true);
  },
);

test("a deadlock found when the events are stored is retried, and they are stored once", async () => {
  const chat = await fixture.attempt();
  const before = await stored(chat);
  const result = await chat.append([failing("40P01", 2, "agent.model.request")]);
  expect(result.events).toHaveLength(1);
  expect(result.canonicalStartupMilestones).toHaveLength(1);
  expect(await stored(chat)).toHaveLength(before.length + 1);
  expect(await cursor(chat)).toBe(result.events[0]!.sequence);

  const exhausted = await chat.append([failing("40P01", 99)]).catch((caught) => caught);
  expect((exhausted as SessionEventPersistenceError).details).toMatchObject({
    sqlState: "40P01",
    attempts: 3,
    retryOutcome: "exhausted",
  });
  expect(await stored(chat)).toHaveLength(before.length + 1);
});

test("inside another transaction it is stored with that one, whose scope stays", async () => {
  const chat = await fixture.attempt();
  const before = await stored(chat);
  const undone = new Error("undone");
  await expect(
    withWorkspaceRls(fixture.client.db, chat.workspaceId, async (tx) => {
      expect((await chat.append([delta, request("started")], { db: tx })).events).toHaveLength(2);
      const [{ workspace }] = (await rawRows(
        tx,
        sql`select current_setting('opengeni.workspace_id') as workspace`,
      )) as [{ workspace: string }];
      expect(workspace).toBe(chat.workspaceId);
      throw undone;
    }),
  ).rejects.toBe(undone);
  expect(await stored(chat)).toEqual(before);
});

test("inside another transaction it is a savepoint, answered before that one goes on", async () => {
  const chat = await fixture.attempt();
  const { waits, statements } = await fixture.measured(() =>
    withWorkspaceRls(fixture.client.db, chat.workspaceId, async (tx) => {
      expect((await chat.append([request("started")], { db: tx })).events).toHaveLength(1);
    }),
  );
  const [first, scope, savepoint, ...rest] = statements;
  expect([first, scope, savepoint]).toEqual(["begin", "scope", "savepoint"]);
  expect(rest).not.toContain("begin");
  expect(rest.filter((statement) => statement === "commit")).toHaveLength(1);
  expect(rest.at(-1)).toBe("commit");
  // Nothing of the append leaves with what the outer transaction does next.
  expect(waits).toBe(6);

  const before = await stored(chat);
  await withWorkspaceRls(fixture.client.db, chat.workspaceId, async (tx) => {
    const kept = await chat.append([delta], { db: tx });
    const error = await chat.append([failing("22000", 99)], { db: tx }).catch((caught) => caught);
    expect((error as SessionEventPersistenceError).details.sqlState).toBe("22000");
    // Only the failed one is undone, and the outer transaction decides on the rest.
    const next = await chat.append([delta], { db: tx });
    expect(next.events[0]!.sequence).toBe(kept.events[0]!.sequence + 1);
    expect(await stored(chat)).toEqual(before);
  });
  expect(await stored(chat)).toHaveLength(before.length + 2);
});

test("a repeated append that fails otherwise reports that, not what made it repeat", async () => {
  const chat = await fixture.attempt();
  const before = await stored(chat);
  const gone = new Error("gone");
  let runs = 0;
  const append = (mutate: () => Promise<boolean>) =>
    chat.append([request("started")], { mutate: { rowProjection: "event", mutate } });
  // The events' own statement, sent last before COMMIT, is refused as stale.
  await append(async () => true);
  fixture.proxy.reset();
  await append(async () => true);
  const insert = fixture.proxy
    .statements()
    .findIndex((text) => /insert into "session_events"/i.test(text));
  expect(insert).toBeGreaterThan(0);
  fixture.proxy.reset();
  fixture.proxy.refuseStatement(insert);
  const error = await append(async () => {
    runs += 1;
    if (runs === 2) throw gone;
    return true;
  }).catch((caught: unknown) => caught);
  expect(runs).toBe(2);
  expect(error).toBe(gone);
  expect(await stored(chat)).toHaveLength(before.length + 2);
});

test("a statement refused as stale repeats the append as a whole", async () => {
  const kinds: Array<[events: AppendEventInput[], milestones: number]> = [
    [[delta, delta], 0],
    [
      [
        { type: "agent.message.completed", payload: { text: "On it", phase: "commentary" } },
        { type: "agent.model.usage", payload: { sourceKey: "response" } },
        request("started"),
        request("first_byte"),
      ],
      2,
    ],
  ];
  for (const [events, dispatched] of kinds)
    await refuseEachStatementOnce(fixture.proxy, async () => {
      const chat = await fixture.attempt(true);
      const before = await stored(chat);
      return async () => {
        const result = await chat.append(events);
        expect(result.events).toHaveLength(events.length);
        expect(result.canonicalStartupMilestones).toHaveLength(dispatched);
        expect((await stored(chat)).slice(before.length)).toEqual(
          result.events.map(({ type, sequence }) => ({ type, sequence, association: "current" })),
        );
        expect(await cursor(chat)).toBe(result.events.at(-1)!.sequence);
      };
    });
}, 120_000);

test("an append waits for the turn's lock and then sees what its holder committed", async () => {
  const chat = await fixture.attempt();
  const holder = await shared.admin.reserve();
  try {
    await holder`begin`;
    await holder`
      update session_turns set execution_generation = execution_generation + 1
      where id = ${chat.turnId}`;
    const appending = chat.append([request("started")]);
    expect(await Promise.race([appending.then(() => "done"), Bun.sleep(300)])).toBeUndefined();
    await holder`commit`;
    expect((await appending).accepted).toBe(false);
  } finally {
    holder.release();
  }
});
