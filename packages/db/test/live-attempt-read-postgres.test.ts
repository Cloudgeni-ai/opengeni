import { afterAll, beforeAll, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  type Database,
  getActiveSessionTurnForExecution,
  getSessionTurnForAttempt,
  initializeSessionStartAtomically,
} from "../src";
import * as schema from "../src/schema";

// A running turn is checked before nearly every tool call and MCP request, so
// each statement here is multiplied by every running agent.

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let traced: ReturnType<typeof postgres>;
const statements: string[] = [];

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("live-attempt-read");
  if (!acquired) throw new Error("These tests require PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl);
  traced = postgres(shared.appUrl, {
    max: 1,
    prepare: false,
    debug: (_connection, query) => {
      statements.push(query.trim().split(/\s+/).slice(0, 2).join(" ").toLowerCase());
    },
  });
  await traced`select 1`;
}, 180_000);

afterAll(async () => {
  await traced?.end();
  await client?.close();
  await shared?.release();
}, 60_000);

test("a running attempt and its external link are read in one statement", async () => {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "live-attempt",
    accountExternalId: `account-${suffix}`,
    accountName: "Live attempt",
    workspaceExternalSource: "live-attempt",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Live attempt",
    subjectId: `user:${suffix}`,
  });
  const { accountId, workspaceId } = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "go",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(client.db, {
    accountId,
    workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
    goal: null,
  });
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("the attempt was not claimed");

  const db = drizzle(traced, { schema }) as unknown as Database;
  const oneRead = ["begin", "with parent", 'select "session_turns"."id",', "commit"];
  for (const read of [
    () => getSessionTurnForAttempt(db, workspaceId, session.id, attemptId),
    () => getActiveSessionTurnForExecution(db, workspaceId, session.id),
  ]) {
    statements.length = 0;
    expect((await read())?.id).toBe(claimed.turn.id);
    expect(statements).toEqual(oneRead);
  }
  expect(
    await getSessionTurnForAttempt(db, workspaceId, session.id, crypto.randomUUID()),
  ).toBeNull();
});
