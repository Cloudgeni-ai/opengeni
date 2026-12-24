import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { appendSessionEvents, bootstrapWorkspace, createDb, createSession } from "../src";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-event-producer");
  if (!acquired) throw new Error("Session event producer tests require PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2 });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function chat() {
  const identity = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: identity,
    accountName: "Event producers",
    workspaceExternalSource: "test",
    workspaceExternalId: identity,
    workspaceName: "Event producers",
    subjectId: `event-producer-${identity}`,
  });
  const { accountId, workspaceId } = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none" as const,
  });
  const write = async (producerId: string, producerSeq: number, text: string) =>
    await appendSessionEvents(client.db, workspaceId, session.id, [
      { type: "agent.message.delta", payload: { text }, producerId, producerSeq },
    ]);
  const stored = async () =>
    (
      await shared.admin<{ text: string }[]>`
        select payload ->> 'text' as text from session_events
        where workspace_id = ${workspaceId} and session_id = ${session.id}
          and type = 'agent.message.delta' order by sequence`
    ).map((row) => row.text);
  return { sessionId: session.id, write, stored };
}

/** The constraint a refused write names, or null when it was stored. */
async function refusedBy(write: Promise<unknown>): Promise<string | null> {
  try {
    await write;
    return null;
  } catch (error) {
    for (let cause = error as Record<string, unknown> | undefined; cause;) {
      if (typeof cause.constraint_name === "string") return cause.constraint_name;
      cause = cause.cause as Record<string, unknown> | undefined;
    }
    throw error;
  }
}

test("an attempt's event is stored once, and each attempt counts from the start", async () => {
  const { write, stored } = await chat();
  const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
  await write(first, 1, "first attempt");
  expect(await refusedBy(write(first, 1, "the same write again"))).toBe(
    "session_events_workspace_producer_idx",
  );
  await write(second, 1, "second attempt");
  expect(await stored()).toEqual(["first attempt", "second attempt"]);
}, 60_000);

test("attempts of an earlier release, with the long producer ID, sit beside the new ones", async () => {
  const { sessionId, write, stored } = await chat();
  const long = `session-${sessionId}:${crypto.randomUUID()}:${crypto.randomUUID()}`;
  const short = crypto.randomUUID();
  await write(long, 1, "earlier release");
  await write(short, 1, "this release");
  await write(long, 2, "earlier release, still running");
  expect(await refusedBy(write(long, 2, "again"))).toBe("session_events_workspace_producer_idx");
  expect(await refusedBy(write(short, 1, "again"))).toBe("session_events_workspace_producer_idx");
  expect(await stored()).toEqual([
    "earlier release",
    "this release",
    "earlier release, still running",
  ]);
}, 60_000);
