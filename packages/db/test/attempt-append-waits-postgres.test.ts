import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { type PgWireProxy, startPgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { submitTestHumanPrompt } from "../../../test/integration/helpers/session-control";
import { rawRows } from "../src/database";
import { SessionEventPersistenceError } from "../src/persistence-errors";
import {
  type AppendEventInput,
  appendSessionEventsForTurnAttempt,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  withWorkspaceRls,
} from "../src/index";
import { refuseEachStatementOnce } from "./helpers/refuse-each-statement";

// An attempt's plain append waits on the database twice: the fence leaves with
// BEGIN, the events with COMMIT. The statements, their order, what is refused
// and what a failure leaves behind stay as when each answer was awaited.

let shared: SharedTestDatabase;
let proxy: PgWireProxy;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("attempt-append-waits");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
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
  proxy = await startPgWireProxy(shared.appUrl, { trace: true });
  client = createDb(proxy.url, { max: 1 });
}, 180_000);

beforeEach(async () => {
  await shared.admin.unsafe("alter sequence append_probe_failures restart");
});

afterAll(async () => {
  await client?.close();
  await proxy?.close();
  await shared?.release();
}, 60_000);

type Attempt = Awaited<ReturnType<typeof attempt>>;

async function attempt(withParent = false) {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: id,
    accountName: "Append waits",
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: "Append waits",
    subjectId: id,
  });
  const grant = access.workspaceGrants[0]!;
  const session = async (parentSessionId?: string) =>
    await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      ...(parentSessionId ? { parentSessionId } : {}),
      initialMessage: "Message",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
  const { id: sessionId } = await session(withParent ? (await session()).id : undefined);
  await submitTestHumanPrompt(client.db, {
    ...grant,
    sessionId,
    text: "Message",
    resources: [],
    tools: [],
    reasoningEffortFallback: "medium",
  });
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
    sessionId,
    attemptId,
    dispatchId: crypto.randomUUID(),
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error("Missing fixture claim");
  const { workspaceId } = grant;
  return {
    workspaceId,
    sessionId,
    turnId: claim.turn.id,
    append: (events: AppendEventInput[], db = client.db, by = attemptId) =>
      appendSessionEventsForTurnAttempt(
        db,
        workspaceId,
        sessionId,
        claim.turn.id,
        claim.turn.executionGeneration,
        by,
        events,
      ),
  };
}

const delta: AppendEventInput = { type: "agent.message.delta", payload: { text: "a" } };
const request = (phase: string, payload = {}): AppendEventInput => ({
  type: "agent.model.request",
  payload: { phase, ...payload },
});
const failing = (sqlstate: string, failures: number, type = delta.type): AppendEventInput => ({
  type,
  payload: { phase: "started", sqlstate, failures },
});

const stored = async ({ sessionId }: Attempt) =>
  await shared.admin<{ type: string; sequence: number; association: string }[]>`
    select type, sequence::int, turn_association as association from session_events
    where session_id = ${sessionId} order by sequence`;
const cursor = async ({ sessionId }: Attempt) =>
  (
    await shared.admin<{ last: number }[]>`
      select last_sequence::int as last from session_event_cursors where session_id = ${sessionId}`
  )[0]!.last;
const milestones = async ({ turnId }: Attempt) =>
  (
    await shared.admin<{ milestone: string }[]>`
      select milestone from session_turn_startup_milestones
      where turn_id = ${turnId} order by milestone`
  ).map(({ milestone }) => milestone);

/** What `run` costs once every statement it uses is prepared on the connection. */
async function measured<T>(run: () => Promise<T>) {
  await run();
  await run();
  proxy.reset();
  const result = await run();
  return {
    result,
    waits: proxy.flights(),
    statements: proxy
      .statements()
      .map((text) => text.replace(/\s+/g, " ").trim().toLowerCase())
      .map((text) =>
        text.startsWith("with parent")
          ? "scope"
          : text.startsWith("select pg_advisory_xact_lock_shared")
            ? "advisory lock"
            : text.startsWith("with recursive")
              ? "ancestry"
              : text.includes("opengeni.session_event_raw_cursor_range_v1")
                ? "range"
                : (/ for (?:no key update|key share|update|share)/.test(text) ? "lock " : "") +
                    (/(?:from|into) "?(?:opengeni_private\.)?(\w+)/.exec(text)?.[1] ?? "") || text,
      ),
  };
}

const LOCKS = [
  "begin",
  "scope",
  "advisory lock",
  "lock workspace_inference_controls",
  "lock workspaces",
  "lock sessions",
  "lock session_event_cursors",
];

test.each([false, true])("a stream of deltas waits twice (child session: %p)", async (child) => {
  const chat = await attempt(child);
  const { result, waits, statements } = await measured(() => chat.append([delta, delta]));
  expect(waits).toBe(2);
  expect(statements).toEqual([
    ...LOCKS,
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
  const semantic = [
    ...LOCKS,
    "lock session_turns",
    "lock session_turn_attempts",
    "session_attempt_interruptions",
  ];
  const root = await attempt();
  const first = await root.append([request("started"), request("first_byte")]);
  expect(first.canonicalStartupMilestones.map(({ milestone }) => milestone)).toEqual([
    "provider_dispatch",
    "first_byte",
  ]);
  const again = await measured(() => root.append([request("started"), request("first_byte")]));
  expect(again.waits).toBe(2);
  expect(again.statements).toEqual([
    ...semantic,
    "session_events",
    "session_turn_startup_milestones",
    "session_turn_startup_milestones",
    "commit",
  ]);
  // Only the transaction that inserted a milestone reports it.
  expect(again.result.canonicalStartupMilestones).toEqual([]);

  const child = await attempt(true);
  const ofChild = await measured(() => child.append([request("completed")]));
  expect(ofChild.waits).toBe(3);
  expect(ofChild.statements).toEqual([...semantic, "ancestry", "session_events", "commit"]);
});

test("events that need an answer inside the transaction still get it", async () => {
  const chat = await attempt();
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
  const chat = await attempt();
  const before = await stored(chat);
  const late = await chat.append([delta], client.db, crypto.randomUUID()).catch((error) => error);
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
  const { result, statements } = await measured(() => chat.append([delta]));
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
    const chat = await attempt();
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
  const chat = await attempt();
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
  const chat = await attempt();
  const before = await stored(chat);
  const undone = new Error("undone");
  await expect(
    withWorkspaceRls(client.db, chat.workspaceId, async (tx) => {
      expect((await chat.append([delta, request("started")], tx)).events).toHaveLength(2);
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
    await refuseEachStatementOnce(proxy, async () => {
      const chat = await attempt(true);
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
  const chat = await attempt();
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
