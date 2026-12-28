// What the chats' own records say about a chat that owns tasks, against the
// table in docs/design/agent-tasks.md and against the code that pauses chats.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { createDb, type Database, type DbClient, withWorkspaceRls } from "../src";
import { rawRows } from "../src/database";
import { AGENT_TASK_CHAT_FACTS } from "../src/agent-tasks/chat-facts";
import { CODEX_CAPACITY_RECOVERY_KEY } from "../src/codex-capacity-recovery";
import { evaluateSessionControls } from "../src/session-control/effective-control";
import { decisionCardFixture } from "./fixtures/decision-cards";

setDefaultTimeout(120_000);

let shared: SharedTestDatabase | null = null;
let client: DbClient;
let world: Awaited<ReturnType<typeof decisionCardFixture>>;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("agent-task-chat-facts");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl, { max: 4 });
  world = await decisionCardFixture(client.db, shared.admin);
}, 600_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

const run = <T>(act: (tx: Database) => Promise<T>) =>
  withWorkspaceRls(client.db, world.scope.workspaceId, (tx) => act(tx as unknown as Database));

type Turn = {
  status: string;
  source?: string;
  events?: Record<string, Record<string, unknown>>;
  metadata?: Record<string, unknown>;
};
type Records = {
  /** Oldest first. A turn that isn't over is the chat's running one. */
  turns?: Turn[];
  session?: Record<string, unknown>;
  goal?: Record<string, unknown>;
  /** The chat waits, as the turn at this place asked. */
  waitOf?: number;
  card?: "waiting" | "withdrawn" | "fyi";
  /** The card was posted by the turn at this place. */
  cardOf?: number;
};

const OVER = ["completed", "failed", "cancelled", "superseded", "withdrawn_for_edit"];
const at = (minute: number) => new Date(Date.UTC(2020, 0, 1, 0, minute)).toISOString();

/** Writes the records of one chat as they are left by the code that runs it. */
async function records({ turns = [], session = {}, goal, waitOf, card, cardOf }: Records) {
  const { id } = await world.chat();
  const ids = turns.map(() => crypto.randomUUID());
  await shared!.admin.begin(async (tx) => {
    for (const [index, turn] of turns.entries()) {
      const over = OVER.includes(turn.status);
      await tx`insert into session_turns (id, account_id, workspace_id, session_id, trigger_event_id,
          temporal_workflow_id, status, position, prompt, model, reasoning_effort, sandbox_backend,
          source, metadata, execution_generation, finished_at, billing_origin)
        values (${ids[index]!}, ${world.scope.accountId}, ${world.scope.workspaceId}, ${id}, ${crypto.randomUUID()},
          'test', ${turn.status}, ${index}, '', 'scripted-model', 'low', 'none',
          ${turn.source ?? "user"}, ${tx.json((turn.metadata ?? {}) as never)}, 3, ${over ? at(index) : null}, 'app')`;
    }
    await tx`set local session_replication_role = replica`;
    for (const [index, turn] of turns.entries()) {
      for (const [place, [type, payload]] of Object.entries(turn.events ?? {}).entries()) {
        await tx`insert into session_events (account_id, workspace_id, session_id, turn_id, sequence, type, payload)
          values (${world.scope.accountId}, ${world.scope.workspaceId}, ${id}, ${ids[index]!},
            ${1000 + index * 10 + place}, ${type}, ${tx.json(payload as never)})`;
      }
    }
    const last = turns.at(-1);
    const row = {
      status: "idle",
      active_turn_id: last && !OVER.includes(last.status) ? ids.at(-1)! : null,
      ...(waitOf === undefined
        ? {}
        : {
            input_wait_turn_id: ids[waitOf]!,
            input_wait_until: at(600),
            input_wait_reason: "A build",
            input_wait_set_at: at(0),
          }),
      ...session,
    };
    await tx`update sessions set ${tx(row as never)} where id = ${id}`;
    if (goal) {
      await tx`insert into session_goals ${tx({
        account_id: world.scope.accountId,
        workspace_id: world.scope.workspaceId,
        session_id: id,
        text: "Finish",
        ...goal,
      } as never)}`;
    }
  });
  if (card) {
    const { cardId } = await world.post(id, "Which one?");
    if (cardOf !== undefined)
      await shared!
        .admin`update decision_cards set posted_turn_id = ${ids[cardOf]!} where id = ${cardId}`;
    if (card === "fyi")
      await shared!.admin`update decision_cards set kind = 'fyi' where id = ${cardId}`;
    if (card === "withdrawn")
      await shared!
        .admin`update decision_cards set state = 'withdrawn', settled_at = now() where id = ${cardId}`;
  }
  return { id, turns: ids };
}

type Facts = {
  stopped: string | null;
  gave_up: string | null;
  turn_id: string | null;
  wait_turn_ids: string[];
};
async function factsOf(chat: string): Promise<Facts> {
  const [row] = await run((tx) =>
    rawRows<Facts>(
      tx,
      sql`select stopped, gave_up, turn_id, to_json(wait_turn_ids) as wait_turn_ids
      from ${AGENT_TASK_CHAT_FACTS.chats} chat
      where chat.workspace_id = ${world.scope.workspaceId} and chat.id = ${chat}`,
    ),
  );
  return row!;
}

async function endsOf(turns: string[]): Promise<(string | null | undefined)[]> {
  const rows = await run((tx) =>
    rawRows<{ id: string; ended: string | null }>(
      tx,
      sql`select turn.id, turn.ended from ${AGENT_TASK_CHAT_FACTS.turns} turn
      where turn.workspace_id = ${world.scope.workspaceId}`,
    ),
  );
  const ended = new Map(rows.map((row) => [row.id, row.ended]));
  return turns.map((id) => ended.get(id));
}

const done: Turn = { status: "completed", events: { "turn.completed": { output: "Here it is." } } };
const running: Turn = { status: "running" };
const failed: Turn = { status: "failed", events: { "turn.failed": { code: "provider_error" } } };
const refused = (segmentLimit: string): Turn => ({
  status: "completed",
  events: { "turn.completed": { output: "", segmentLimit } },
});
const paused = { status: "paused", paused_reason: "agent", version: 4 };
const admissionBlock = {
  reason: "database_claim_rejected",
  sqlState: null,
  retryPolicy: "explicit_recheck",
  blockedAt: at(1),
  attemptId: "00000000-0000-4000-8000-000000000007",
  fence: { lastSequence: 0, controlVersion: 0 },
  previousStatus: "idle",
};

describe("a chat goes on", () => {
  const cases: Record<string, Records> = {
    "that never ran": {},
    "that works": { session: { status: "running" }, turns: [done, running] },
    "with a turn waiting": { session: { status: "queued" }, goal: paused, turns: [done] },
    "between two turns, with a goal": { goal: { status: "active" }, turns: [done] },
    "between two turns, without one": { turns: [done] },
    "whose turn failed, with a goal": { goal: { status: "active" }, turns: [failed] },
    "whose turn has worked since one failed": { turns: [failed, done] },
    "after its goal is done": { goal: { status: "completed" }, turns: [done] },
    "that waits for an approval": {
      session: { status: "requires_action" },
      turns: [{ status: "requires_action" }],
    },
    "that waits for somebody to connect an account": {
      session: { awaiting_connection_since: at(1), awaiting_connection_keys: ["x"] },
      goal: paused,
      turns: [done],
    },
    "that waits for the answer to a decision card": {
      goal: paused,
      turns: [done],
      card: "waiting",
    },
    "that waits with wait_for_input, also with its goal paused": {
      goal: paused,
      turns: [done],
      waitOf: 0,
    },
    "that waits with wait_for_input, though a person's turn failed meanwhile": {
      turns: [done, failed],
      waitOf: 0,
    },
    "that waits for the answer to a card, though a turn failed meanwhile": {
      turns: [done, failed],
      card: "waiting",
    },
    "that waits a few minutes for model capacity": {
      session: { status: "waiting_capacity" },
      turns: [{ status: "waiting_capacity" }],
    },
    "that recovers": { session: { status: "recovering" }, turns: [{ status: "recovering" }] },
    "whose turn reached its number of steps, with a goal": {
      goal: { status: "active" },
      turns: [refused("max_turns")],
    },
  };
  for (const [name, input] of Object.entries(cases)) {
    test(name, async () => {
      const chat = await records(input);
      expect(await factsOf(chat.id)).toMatchObject({ stopped: null, gave_up: null });
    });
  }
});

describe("a chat has stopped", () => {
  const notice = { capacityWaitParentNoticeV1: { key: "x" } };
  const cases: [string, Records, (turns: string[]) => string | RegExp][] = [
    [
      "archived",
      { session: { archived_at: at(5) }, turns: [done] },
      () => /^archived:15778[0-9.]+$/,
    ],
    ["cancelled", { session: { status: "cancelled" }, turns: [done] }, () => "cancelled"],
    [
      "failed",
      { session: { status: "failed" }, turns: [done, failed] },
      (turns) => `failed:${turns[1]}`,
    ],
    [
      "refused before it started",
      { session: { admission_block: admissionBlock }, turns: [done] },
      () => `blocked:${admissionBlock.attemptId}`,
    ],
    [
      "without model capacity for long, as a worker",
      {
        session: { status: "waiting_capacity" },
        turns: [{ status: "waiting_capacity", metadata: notice }],
      },
      () => "capacity:x",
    ],
    [
      "without model capacity for long, at the top",
      {
        session: { status: "waiting_capacity" },
        turns: [{ status: "waiting_capacity", metadata: { capacityWaitNoticeV1: { key: "x" } } }],
      },
      () => "capacity:x.3",
    ],
    [
      "without its API key for long, however often it is checked",
      {
        session: { status: "waiting_capacity" },
        turns: [
          {
            status: "waiting_capacity",
            metadata: {
              capacityWaitNoticeV1: { key: "x" },
              [CODEX_CAPACITY_RECOVERY_KEY]: { apiKeyRecheck: true },
            },
          },
        ],
      },
      () => "capacity:x",
    ],
    [
      "out of budget",
      { turns: [done, refused("budget_exhausted")] },
      (turns) => `limit:${turns[1]}`,
    ],
    [
      "at the limit of its task",
      { turns: [refused("session_usage_limit")] },
      (turns) => `limit:${turns[0]}`,
    ],
    [
      "with a goal that ran out of credits",
      { goal: { ...paused, paused_reason: "credits" }, turns: [done] },
      () => "limit:4",
    ],
    [
      "with a last turn that failed and no goal that would start another",
      { turns: [done, failed] },
      (turns) => `failed:${turns[1]}`,
    ],
    [
      "with a last turn that failed and its goal paused",
      { goal: paused, turns: [failed] },
      (turns) => `failed:${turns[0]}`,
    ],
  ];
  for (const [name, input, event] of cases) {
    test(name, async () => {
      const chat = await records(input);
      const { stopped, gave_up } = await factsOf(chat.id);
      const wanted = event(chat.turns);
      if (typeof wanted === "string") expect(stopped).toBe(wanted);
      else expect(stopped).toMatch(wanted);
      // One or the other, or the standstill would have two names.
      expect(gave_up).toBeNull();
    });
  }
});

describe("a chat has given up", () => {
  test("when its goal is paused, once for each time", async () => {
    const chat = await records({ goal: paused, turns: [done], card: "withdrawn" });
    const [turn] = chat.turns;
    expect(await factsOf(chat.id)).toMatchObject({ stopped: null, gave_up: `goal:4.${turn}` });
    await shared!.admin`update session_goals set version = 6 where session_id = ${chat.id}`;
    expect((await factsOf(chat.id)).gave_up).toBe(`goal:6.${turn}`);
  });
  test("again when it has worked and left its goal paused", async () => {
    const chat = await records({ goal: paused, turns: [done, done] });
    expect((await factsOf(chat.id)).gave_up).toBe(`goal:4.${chat.turns[1]}`);
  });
  test("once a turn has worked after the limit that paused its goal", async () => {
    const goal = { ...paused, paused_reason: "credits", updated_at: at(1) };
    // The turn that ended when the goal was paused shows nothing.
    const before = await records({ goal, turns: [done, done] });
    expect(await factsOf(before.id)).toMatchObject({ stopped: "limit:4", gave_up: null });
    const after = await records({ goal, turns: [done, done, done] });
    expect(await factsOf(after.id)).toMatchObject({
      stopped: null,
      gave_up: `goal:4.${after.turns[2]}`,
    });
  });
  test("also with a card that asks for nothing", async () => {
    const chat = await records({ goal: paused, turns: [done], card: "fyi" });
    expect((await factsOf(chat.id)).gave_up).toBe(`goal:4.${chat.turns[0]}`);
  });
  test("when the engine doesn't continue its goal after this turn, until another turn has ended", async () => {
    const chat = await records({ goal: { status: "active" }, turns: [done, done] });
    const hold = (turn: string) =>
      shared!
        .admin`update session_goals set continuation_suppressed_turn_id = ${turn} where session_id = ${chat.id}`;
    await hold(chat.turns[1]!);
    expect((await factsOf(chat.id)).gave_up).toBe(`held:${chat.turns[1]}`);
    await hold(chat.turns[0]!);
    expect((await factsOf(chat.id)).gave_up).toBeNull();
  });
  test("when its history can't be shortened", async () => {
    const chat = await records({
      goal: { status: "active" },
      turns: [
        { status: "failed", events: { "turn.failed": { code: "context_compaction_failed" } } },
      ],
    });
    expect((await factsOf(chat.id)).gave_up).toBe(`held:${chat.turns[0]}`);
  });
});

test("a chat's turn and its wait", async () => {
  const waits = await records({ turns: [done, done], waitOf: 1 });
  expect(await factsOf(waits.id)).toMatchObject({
    turn_id: null,
    wait_turn_ids: [waits.turns[1]!],
  });
  // A turn that something else started ends the wait, from its beginning.
  const works = await records({
    session: { status: "running" },
    turns: [done, { ...running, source: "system" }],
    waitOf: 0,
  });
  expect(await factsOf(works.id)).toMatchObject({ turn_id: works.turns[1]!, wait_turn_ids: [] });
  const later = await records({
    goal: paused,
    turns: [done, { ...done, source: "system" }],
    waitOf: 0,
  });
  expect(await factsOf(later.id)).toMatchObject({
    gave_up: `goal:4.${later.turns[1]}`,
    wait_turn_ids: [],
  });
  // A person who asks how it goes doesn't, neither while the chat answers nor after.
  for (const answer of [running, done]) {
    const asked = await records({
      session: { status: answer === running ? "running" : "idle" },
      goal: paused,
      turns: [done, answer],
      waitOf: 0,
    });
    expect(await factsOf(asked.id)).toMatchObject({
      gave_up: null,
      wait_turn_ids: [asked.turns[0]!],
    });
  }
});

test("a turn that asked a person counts as a wait until the answer, also while the chat works", async () => {
  const asks = await records({
    session: { status: "running" },
    turns: [done, done, running],
    card: "waiting",
    cardOf: 0,
  });
  expect(await factsOf(asks.id)).toMatchObject({
    turn_id: asks.turns[2]!,
    wait_turn_ids: [asks.turns[0]!],
  });
  expect(await endsOf(asks.turns)).toEqual(["waited", "done", null]);
  // Answered or taken back: the wait is over, and the turn still ended with one.
  const over = await records({ turns: [done], card: "withdrawn", cardOf: 0 });
  expect((await factsOf(over.id)).wait_turn_ids).toEqual([]);
  expect(await endsOf(over.turns)).toEqual(["waited"]);
  // A card that asks for nothing is no wait.
  const tells = await records({ turns: [done], card: "fyi", cardOf: 0 });
  expect((await factsOf(tells.id)).wait_turn_ids).toEqual([]);
  expect(await endsOf(tells.turns)).toEqual(["done"]);
});

test("how a turn ended", async () => {
  const large = { output: "x".repeat(200_000) };
  const turns: [Turn, string | null][] = [
    [done, "done"],
    [{ status: "completed", events: { "turn.completed": large } }, "done"],
    [
      {
        status: "completed",
        events: { "session.wait.started": {}, "turn.completed": { output: "" } },
      },
      "waited",
    ],
    [refused("max_turns"), "cut_off"],
    [refused("budget_exhausted"), "cut_off"],
    [failed, "cut_off"],
    [{ status: "cancelled" }, "cut_off"],
    [{ status: "superseded" }, "cut_off"],
    [running, null],
  ];
  const chat = await records({
    session: { status: "running" },
    turns: turns.map(([turn]) => turn),
  });
  expect(await endsOf(chat.turns)).toEqual(turns.map(([, wanted]) => wanted));
});

test("pauses hold exactly the chats that the session control holds", async () => {
  const random = (() => {
    let state = 11;
    // The low bits repeat after a few numbers, so they are left out.
    return (below: number) => ((state = (state * 48271) % 2147483647) >> 8) % below;
  })();
  const chats: string[] = [];
  for (let index = 0; index < 60; index += 1) chats.push((await world.chat()).id);
  await shared!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    for (const [index, id] of chats.entries()) {
      const parent = index % 12 === 0 ? null : chats[index - 1 - random(Math.min(2, index % 12))]!;
      const isPaused = random(4) === 0;
      await tx`update sessions set ${tx({
        parent_session_id: parent,
        root_session_id: chats[index - (index % 12)]!,
        direct_control_state: isPaused ? "paused" : "active",
        direct_pause_revision: isPaused ? 1 + random(40) : null,
        control_version: 40,
        subtree_run_override_revision: random(3) === 0 ? 1 + random(40) : null,
      })} where id = ${id}`;
    }
  });
  const control = await run((tx) => evaluateSessionControls(tx, world.scope.workspaceId, chats));
  let held = 0;
  for (const id of chats) {
    const [nearest] = control.get(id)!.blockers;
    if (nearest) held += 1;
    expect((await factsOf(id)).stopped).toBe(
      nearest ? `paused:${nearest.sessionId}.${nearest.revision}` : null,
    );
  }
  expect(held).toBeGreaterThan(15);
  expect(held).toBeLessThan(55);
  // A paused workspace resumes everything together, so it isn't a stop.
  await shared!
    .admin`update workspace_inference_controls set workspace_state = 'paused', revision = 99, workspace_pause_revision = 99
    where workspace_id = ${world.scope.workspaceId}`;
  const free = chats.find((id) => control.get(id)!.state === "active")!;
  expect((await factsOf(free)).stopped).toBeNull();
});
