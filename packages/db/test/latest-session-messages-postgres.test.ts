import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { bootstrapWorkspace, createDb, createSession, withWorkspaceSubjectRls } from "../src";
import type { Database } from "../src/database";
import { toPostgresLosslessJson } from "../src/lossless-json";
import * as schema from "../src/schema";
import {
  projectSessionTextPrefix,
  sessionMcpProgressScalarIsEncodedSql,
  sessionTextStoragePrefixChars,
} from "../src/session-mcp-progress";
import { excludeUnclaimedHumanPromptEventFilter } from "../src/session-prompt-visibility";
import {
  listSessionDiscoverySummaries,
  SESSION_DISCOVERY_MESSAGE_MAX_CHARS,
} from "../src/sessions/discovery";
import { latestSessionMessagesQuery } from "../src/sessions/latest-messages";
import { sqlParameterLiteral } from "./helpers/sql-literal";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("latest-session-messages");
  if (!acquired) throw new Error("PostgreSQL application-role plan fixture unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2 });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const MAX_CHARS = SESSION_DISCOVERY_MESSAGE_MAX_CHARS;
const PLAN_MODES = ["force_generic_plan", "force_custom_plan"] as const;
// Leave room for whatever events session creation appended.
const FIRST_SEQUENCE = 1000;

type Grant = { accountId: string; workspaceId: string; subjectId: string };
type Statement = typeof latestSessionMessagesQuery;

/** The statement {@link latestSessionMessagesQuery} replaced: it read every
 * event of each session and kept the newest message. */
function previousLatestMessagesQuery(
  db: Database,
  workspaceId: string,
  sessionIds: readonly string[],
  maxChars: number,
) {
  const event = schema.sessionEvents;
  const text = sql`coalesce(
    ${event.payload}->>'text', ${event.payload}->>'message', ${event.payload}->>'content'
  )`;
  return db
    .selectDistinctOn([event.sessionId], {
      sessionId: event.sessionId,
      type: event.type,
      codecVersion: event.payloadCodecVersion,
      storedPrefix: sql<string | null>`left(${text}, case
        when ${event.payloadCodecVersion} is null then ${maxChars}::integer
        else ${sessionTextStoragePrefixChars(maxChars)}::integer
      end)`,
      storedChars: sql<number | null>`char_length(${text})::integer`,
      encoded: sessionMcpProgressScalarIsEncodedSql(text, event.payloadCodecVersion),
    })
    .from(event)
    .where(
      and(
        eq(event.workspaceId, workspaceId),
        inArray(event.sessionId, [...sessionIds]),
        inArray(event.type, ["user.message", "agent.message.completed"]),
        excludeUnclaimedHumanPromptEventFilter(workspaceId),
      ),
    )
    .orderBy(event.sessionId, desc(event.sequence));
}

async function workspace(name: string): Promise<Grant> {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: name,
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: name,
    subjectId: `latest-message-${suffix}`,
  });
  return access.workspaceGrants[0]!;
}

async function chat(grant: Grant): Promise<string> {
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "stored-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  return session.id;
}

type SyntheticEvent = {
  id?: string;
  sessionId: string;
  turnId?: string;
  sequence: number;
  type: string;
  payload?: unknown;
  codecVersion?: number;
};
type SyntheticTurn = {
  id: string;
  sessionId: string;
  triggerEventId: string;
  source: string;
  status: string;
  started: boolean;
};

/** Synthetic history from the harness administrator, writer triggers off. */
async function insertHistory(grant: Grant, events: SyntheticEvent[], turns: SyntheticTurn[] = []) {
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    if (turns.length > 0) {
      await tx`
        insert into session_turns (
          id, account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
          status, source, position, prompt, model, reasoning_effort, latency_mode,
          sandbox_backend, resources, tools, metadata, subscription_authority, started_at
        ) select turn.id, ${grant.accountId}::uuid, ${grant.workspaceId}::uuid, turn.session_id,
          turn.trigger_event_id, 'synthetic', turn.status, turn.source, turn.position, 'turn',
          'model', 'medium', 'standard', 'none', '[]'::jsonb, '[]'::jsonb, '{}'::jsonb,
          '{"version":2,"personal":[]}'::jsonb,
          case when turn.started then now() end
        from unnest(
          ${turns.map((turn) => turn.id)}::uuid[], ${turns.map((turn) => turn.sessionId)}::uuid[],
          ${turns.map((turn) => turn.triggerEventId)}::uuid[],
          ${turns.map((turn) => turn.status)}::text[], ${turns.map((turn) => turn.source)}::text[],
          ${turns.map((turn) => String(turn.started))}::text[]::boolean[],
          ${turns.map((_, index) => index + 1)}::bigint[]
        ) as turn(id, session_id, trigger_event_id, status, source, started, position)`;
    }
    if (events.length > 0) {
      await tx`
        insert into session_events (
          id, account_id, workspace_id, session_id, turn_id, sequence, type, payload,
          payload_codec_version
        ) select event.id, ${grant.accountId}::uuid, ${grant.workspaceId}::uuid, event.session_id,
          event.turn_id, event.sequence, event.type, event.payload::jsonb, event.codec_version
        from unnest(
          ${events.map((event) => event.id ?? crypto.randomUUID())}::uuid[],
          ${events.map((event) => event.sessionId)}::uuid[],
          ${events.map((event) => event.turnId ?? null)}::uuid[],
          ${events.map((event) => event.sequence)}::bigint[],
          ${events.map((event) => event.type)}::text[],
          ${events.map((event) => JSON.stringify(event.payload ?? {}))}::text[],
          ${events.map((event) => event.codecVersion ?? null)}::integer[]
        ) as event(id, session_id, turn_id, sequence, type, payload, codec_version)`;
    }
  });
}

/** `count` events that are not messages, from `firstSequence` on. */
async function insertNoise(
  grant: Grant,
  sessionId: string,
  firstSequence: number,
  count: number,
  messageEvery = 0,
) {
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into session_events (account_id, workspace_id, session_id, sequence, type, payload)
      select ${grant.accountId}::uuid, ${grant.workspaceId}::uuid, ${sessionId}::uuid,
        ${firstSequence}::integer + n,
        case when ${messageEvery}::integer > 0 and n % greatest(${messageEvery}::integer, 1) = 0
          then 'agent.message.completed'
          else (array['agent.toolCall.created', 'agent.toolCall.output', 'agent.model.usage',
            'turn.started'])[1 + n % 4] end,
        jsonb_build_object('text', 'event ' || n, 'padding', repeat('x', 200))
      from generate_series(0, ${count}::integer - 1) n`;
  });
}

async function analyze() {
  await shared.admin`analyze session_events`;
  await shared.admin`analyze session_turns`;
  await shared.admin`analyze sessions`;
}

/** Rows and blocks read by one statement as the application role. */
async function measure(
  grant: Grant,
  sessionIds: readonly string[],
  mode: (typeof PLAN_MODES)[number],
  statement: Statement | typeof previousLatestMessagesQuery,
) {
  const query = statement(client.db, grant.workspaceId, sessionIds, MAX_CHARS).toSQL();
  return await withWorkspaceSubjectRls(
    client.db,
    grant.workspaceId,
    grant.subjectId,
    async (tx) => {
      await tx.execute(sql.raw(`set local plan_cache_mode = ${mode}`));
      const rows = await statement(tx, grant.workspaceId, sessionIds, MAX_CHARS);
      await tx.execute(sql.raw(`prepare latest_messages as ${query.sql}`));
      try {
        const explained = await tx.execute(
          sql.raw(
            `explain (analyze, buffers, format json) execute latest_messages(${query.params
              .map(sqlParameterLiteral)
              .join(", ")})`,
          ),
        );
        const [plan] = explained[0]!["QUERY PLAN"] as Array<{
          Plan: Record<string, unknown>;
          "Execution Time": number;
        }>;
        return {
          rows: new Map(rows.map((row) => [row.sessionId, row])),
          blocks:
            Number(plan!.Plan["Shared Hit Blocks"] ?? 0) +
            Number(plan!.Plan["Shared Read Blocks"] ?? 0),
          ms: plan!["Execution Time"],
        };
      } finally {
        await tx.execute(sql.raw("deallocate latest_messages"));
      }
    },
  );
}

test("the newest message is the same as from the whole history, for any history", async () => {
  const grant = await workspace("Latest message equivalence");
  const other = await workspace("Latest message other workspace");
  // Deterministic pseudo-random histories.
  let seed = 0x5eed;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
  const text = () =>
    pick([
      "short",
      "",
      "é😀".repeat(400),
      "long ".repeat(500),
      "nul \u0000 inside",
      `${"😀".repeat(700)}\u0000`,
      "lone \ud800 surrogate",
    ]);
  const payload = (): Record<string, unknown> =>
    pick([
      () => ({ text: text() }),
      () => ({ message: text() }),
      () => ({ content: text() }),
      () => ({ text: null, content: text() }),
      () => ({ text: null }),
      () => ({ parts: [text()] }),
    ])();
  const events: SyntheticEvent[] = [];
  const turns: SyntheticTurn[] = [];
  /** What the newest visible message must be, kept while writing. */
  const expected = new Map<string, { type: string; hiddenAfter: boolean }>();

  const generate = async (owner: Grant, seen: SyntheticEvent[], ownTurns: SyntheticTurn[]) => {
    const sessionId = await chat(owner);
    let sequence = FIRST_SEQUENCE;
    const add = (event: Omit<SyntheticEvent, "sessionId" | "sequence">) => {
      const stored = toPostgresLosslessJson(event.payload ?? {});
      const encoded = JSON.stringify(stored) !== JSON.stringify(event.payload ?? {});
      seen.push({
        ...event,
        sessionId,
        sequence: sequence++,
        payload: stored,
        ...(encoded || random() < 0.2 ? { codecVersion: 1 } : {}),
      });
    };
    const count = pick([0, 1, 3, 12, 40]);
    const messageShare = pick([0, 0.1, 0.5, 1]);
    for (let index = 0; index < count; index += 1) {
      if (random() >= messageShare) {
        add({ type: pick(["turn.started", "agent.toolCall.output", "agent.message.delta"]) });
        continue;
      }
      if (random() < 0.4) {
        add({ type: "agent.message.completed", payload: payload() });
        expected.set(sessionId, { type: "agent.message.completed", hiddenAfter: false });
        continue;
      }
      const id = crypto.randomUUID();
      add({ id, type: "user.message", payload: payload() });
      const turnId = crypto.randomUUID();
      const kind = pick(["none", "started", "queued", "withdrawn", "steered", "unproven", "goal"]);
      if (kind !== "none") {
        ownTurns.push({
          id: turnId,
          sessionId,
          triggerEventId: id,
          source: kind === "goal" ? "goal" : pick(["user", "api"]),
          status:
            kind === "started"
              ? "completed"
              : kind === "withdrawn" || kind === "goal"
                ? "cancelled"
                : kind === "steered" || kind === "unproven"
                  ? "superseded"
                  : "queued",
          started: kind === "started",
        });
      }
      if (kind === "steered" || kind === "unproven") {
        add({
          type: "turn.superseded",
          turnId,
          payload:
            kind === "steered"
              ? { reason: "steer", beforeAttempt: true }
              : { reason: "steer", beforeAttempt: false },
        });
      }
      if (kind === "queued" || kind === "withdrawn" || kind === "unproven") {
        const before = expected.get(sessionId);
        if (before) before.hiddenAfter = true;
      } else {
        expected.set(sessionId, { type: "user.message", hiddenAfter: false });
      }
    }
    return sessionId;
  };

  const sessionIds: string[] = [];
  for (let index = 0; index < 150; index += 1) {
    sessionIds.push(await generate(grant, events, turns));
  }
  await insertHistory(grant, events, turns);
  // A chat of another workspace, and someone else's private chat, both with a message.
  const otherChat = await chat(other);
  await insertHistory(other, [
    { sessionId: otherChat, sequence: 1000, type: "user.message", payload: { text: "other" } },
  ]);
  const privateChat = await chat(grant);
  await insertHistory(grant, [
    { sessionId: privateChat, sequence: 1000, type: "user.message", payload: { text: "private" } },
  ]);
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set visibility = 'user_private',
      owner_organization_membership_id = gen_random_uuid(), owner_subject_id = 'user:someone'
      where id = ${privateChat}`;
  });
  await analyze();

  // The generated histories cover what the comparison is for.
  expect(expected.size).toBeGreaterThan(30);
  expect(expected.size).toBeLessThan(sessionIds.length - 30);
  const newest = [...expected.values()];
  expect(newest.filter((entry) => entry.hiddenAfter).length).toBeGreaterThan(5);
  expect(newest.filter((entry) => entry.type === "user.message").length).toBeGreaterThan(5);

  const asked = [...sessionIds, otherChat, crypto.randomUUID()];
  for (const mode of PLAN_MODES) {
    const previous = await measure(grant, asked, mode, previousLatestMessagesQuery);
    const current = await measure(grant, asked, mode, latestSessionMessagesQuery);
    expect(current.rows).toEqual(previous.rows);
    expect(new Map([...current.rows].map(([id, row]) => [id, row.type as string]))).toEqual(
      new Map([...expected].map(([id, entry]) => [id, entry.type])),
    );
    expect([...current.rows.values()].filter((row) => row.encoded).length).toBeGreaterThan(3);
    expect(
      [...current.rows.values()].filter((row) => row.storedPrefix === null).length,
    ).toBeGreaterThan(3);
    for (const id of asked.slice(0, 20)) {
      const one = await measure(grant, [id], mode, latestSessionMessagesQuery);
      expect(one.rows.get(id)).toEqual(previous.rows.get(id));
    }
  }

  // The list itself: same chats in the same order as without messages, and
  // each one's message is what the previous statement gives.
  const previous = await measure(
    grant,
    sessionIds,
    "force_custom_plan",
    previousLatestMessagesQuery,
  );
  for (const orderBy of ["createdAt", "updatedAt"] as const) {
    const list = async (includeLastMessage: boolean) => {
      const sessions = [];
      let cursor: Awaited<ReturnType<typeof listSessionDiscoverySummaries>>["nextCursor"] = null;
      do {
        const page = await listSessionDiscoverySummaries(client.db, grant.workspaceId, {
          limit: 40,
          orderBy,
          subjectId: grant.subjectId,
          includeLastMessage,
          ...(cursor ? { cursor } : {}),
        });
        sessions.push(...page.sessions);
        cursor = page.nextCursor;
      } while (cursor);
      return sessions;
    };
    const plain = await list(false);
    expect(plain.map((row) => row.id).sort()).toEqual([...sessionIds].sort());
    expect(await list(true)).toEqual(
      plain.map((row) => {
        const latest = previous.rows.get(row.id);
        if (!latest) return row;
        const preview = projectSessionTextPrefix(
          latest.storedPrefix,
          latest.storedChars,
          latest.codecVersion,
          latest.encoded,
          MAX_CHARS,
        );
        return {
          ...row,
          latestMessage: {
            type: latest.type as "user.message",
            preview: preview.text,
            previewOriginalChars: preview.originalChars,
            ...(preview.textTruncated ? { previewTruncated: true as const } : {}),
          },
        };
      }),
    );
  }
}, 180_000);

const LONG = 40_000;

/** Chats of one workspace, each a different length and shape. */
async function plannedChats(name: string) {
  const grant = await workspace(name);
  const message = (sessionId: string, sequence: number, type = "agent.message.completed") => ({
    sessionId,
    sequence,
    type,
    payload: { text: `message ${sequence}` },
  });
  const short = await chat(grant);
  await insertHistory(grant, [
    message(short, FIRST_SEQUENCE, "user.message"),
    message(short, FIRST_SEQUENCE + 1),
  ]);
  const long = await chat(grant);
  await insertNoise(grant, long, FIRST_SEQUENCE, LONG, 70);
  // Its only messages are its oldest events.
  const quiet = await chat(grant);
  await insertHistory(grant, [
    message(quiet, FIRST_SEQUENCE, "user.message"),
    message(quiet, FIRST_SEQUENCE + 1),
  ]);
  await insertNoise(grant, quiet, FIRST_SEQUENCE + 2, LONG);
  const silent = await chat(grant);
  await insertNoise(grant, silent, FIRST_SEQUENCE, LONG);
  // A person has written often, and the newest prompt still waits.
  const prompted = await chat(grant);
  const prompts = Array.from({ length: 2_000 }, (_, index) => ({
    ...message(prompted, FIRST_SEQUENCE + index, "user.message"),
    id: crypto.randomUUID(),
  }));
  await insertHistory(
    grant,
    prompts,
    prompts.map((prompt, index) => ({
      id: crypto.randomUUID(),
      sessionId: prompted,
      triggerEventId: prompt.id,
      source: "user",
      status: index === prompts.length - 1 ? "queued" : "completed",
      started: index < prompts.length - 1,
    })),
  );
  // Prompts that wait in other chats must not be read for each of these.
  const waiting: SyntheticTurn[] = Array.from({ length: 5_000 }, () => ({
    id: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    triggerEventId: crypto.randomUUID(),
    source: "user",
    status: "queued",
    started: false,
  }));
  await insertHistory(grant, [], waiting);
  return { grant, chats: { short, long, quiet, silent, prompted } };
}

async function expectFewBlocks(
  label: string,
  { grant, chats }: Awaited<ReturnType<typeof plannedChats>>,
) {
  for (const mode of PLAN_MODES) {
    for (const [name, ids] of [
      ...Object.entries(chats).map(([key, id]) => [key, [id]] as const),
      ["all", Object.values(chats)] as const,
    ]) {
      const current = await measure(grant, ids, mode, latestSessionMessagesQuery);
      const previous = await measure(grant, ids, mode, previousLatestMessagesQuery);
      console.info(
        "latest-session-messages",
        JSON.stringify({
          label,
          mode,
          name,
          blocks: current.blocks,
          ms: current.ms,
          previousBlocks: previous.blocks,
          previousMs: previous.ms,
        }),
      );
      expect(current.rows).toEqual(previous.rows);
      // Finding out that the newest prompt still waits may read the person's
      // turns of that one chat, never its events or other chats' prompts.
      const waiting = ids.includes(chats.prompted) ? 400 : 0;
      expect(current.blocks).toBeLessThan(40 * ids.length + waiting);
    }
  }
}

test("the newest message is read without the rest of a long chat", async () => {
  const planned = await plannedChats("Latest message plans");
  await analyze();
  await expectFewBlocks("known", planned);
}, 180_000);

test("nor in a workspace the statistics do not know yet", async () => {
  await plannedChats("Latest message settled workspace");
  await analyze();
  await expectFewBlocks("unknown", await plannedChats("Latest message new workspace"));
}, 180_000);

test("nor among many small workspaces", async () => {
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into session_events (account_id, workspace_id, session_id, sequence, type, payload)
      select gen_random_uuid(), small.workspace_id, small.session_id, step.sequence,
        case when step.sequence % 2 = 0 then 'user.message' else 'turn.started' end, '{}'::jsonb
      from (
        select gen_random_uuid() as workspace_id, gen_random_uuid() as session_id
        from generate_series(1, 20000)
      ) small cross join generate_series(1, 4) step(sequence)`;
  });
  const planned = await plannedChats("Latest message large workspace");
  await analyze();
  await expectFewBlocks("small workspaces", planned);
}, 180_000);
