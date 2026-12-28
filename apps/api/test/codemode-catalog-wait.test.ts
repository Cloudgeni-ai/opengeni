import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { signDelegatedAccessToken, type AttemptToolCatalog } from "@opengeni/contracts";
import { digestAttemptToolCatalog } from "@opengeni/codemode";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  persistAttemptToolCatalog,
  type DbClient,
} from "@opengeni/db";
import type { SessionWorkflowClient } from "@opengeni/core";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createApp } from "../src/app";
import { CODEMODE_CATALOG_WAIT } from "../src/codemode";

const SECRET = "codemode-catalog-wait-test-secret";
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;

setDefaultTimeout(60_000);

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-codemode-catalog-wait");
  if (!shared) {
    if (requireRealDatabase) {
      throw new Error("PostgreSQL test database unavailable while OPENGENI_REQUIRE_REAL_DB=1");
    }
    available = false;
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Attempt = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
};

/** A running attempt whose worker has not stored its tool catalog yet. */
async function runningAttempt(): Promise<{ attempt: Attempt; subjectId: string }> {
  const suffix = crypto.randomUUID();
  const grant = (
    await bootstrapWorkspace(client.db, {
      accountExternalSource: "codemode-catalog-wait-test",
      accountExternalId: `account-${suffix}`,
      accountName: "Codemode catalog wait",
      workspaceExternalSource: "codemode-catalog-wait-test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Codemode catalog wait",
      subjectId: `user:${suffix}`,
    })
  ).workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "wait for the catalog",
    resources: [],
    tools: [],
    metadata: {},
    model: testSettings().openaiModel,
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId: grant.subjectId, label: "Test owner" },
    createdByContext: {},
  });
  const executionGeneration = 1;
  const [turn] = await shared!.admin<{ id: string }[]>`
    INSERT INTO session_turns (
      account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
      status, position, prompt, model, reasoning_effort, sandbox_backend,
      execution_generation, initiator_kind, initiator_subject_id, initiator_context
    ) VALUES (
      ${grant.accountId}, ${grant.workspaceId}, ${session.id}, gen_random_uuid(),
      ${`codemode-wait-${crypto.randomUUID()}`}, 'running', 0, 'Run a command',
      'test-model', 'medium', 'none', ${executionGeneration}, 'subject',
      ${grant.subjectId}, '{"accepted":true}'::jsonb
    ) RETURNING id`;
  const attemptId = crypto.randomUUID();
  await shared!.admin.begin(async (tx) => {
    await tx`UPDATE sessions SET active_turn_id = ${turn!.id} WHERE id = ${session.id}`;
    await tx`UPDATE session_turns SET active_attempt_id = ${attemptId} WHERE id = ${turn!.id}`;
    await tx`
      INSERT INTO session_turn_attempts (
        id, account_id, workspace_id, session_id, turn_id, execution_generation,
        state, temporal_workflow_id, temporal_workflow_run_id, temporal_activity_id,
        verified_control_revision, mcp_approval_policies
      ) VALUES (
        ${attemptId}, ${grant.accountId}, ${grant.workspaceId}, ${session.id},
        ${turn!.id}, ${executionGeneration}, 'running', 'codemode-wait', ${`run-${attemptId}`},
        ${`activity-${attemptId}`}, 0, '{}'::jsonb
      )`;
  });
  return {
    attempt: {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      turnId: turn!.id,
      attemptId,
      executionGeneration,
    },
    subjectId: grant.subjectId,
  };
}

async function storeCatalog(
  attempt: Attempt,
  entries: AttemptToolCatalog["entries"] = [],
): Promise<string> {
  const unsigned: Omit<AttemptToolCatalog, "digest"> = {
    version: 1,
    ...attempt,
    generation: 1,
    createdAt: new Date().toISOString(),
    entries,
  };
  const digest = digestAttemptToolCatalog(unsigned);
  await persistAttemptToolCatalog(client.db, { ...unsigned, digest });
  return digest;
}

/** Builds the app and token first, so only the request itself is timed by callers. */
async function prepareCatalogRequest(
  attempt: Attempt,
): Promise<(query?: string) => Promise<Response>> {
  const authorization = `Bearer ${await signDelegatedAccessToken(SECRET, {
    accountId: attempt.accountId,
    workspaceId: attempt.workspaceId,
    subjectId: `sandbox:${attempt.attemptId}`,
    subjectLabel: "sandbox Codemode",
    permissions: ["codemode:call"],
    sessionId: attempt.sessionId,
    turnId: attempt.turnId,
    attemptId: attempt.attemptId,
    executionGeneration: attempt.executionGeneration,
    principalKind: "agent_attempt",
    exp: Math.floor(Date.now() / 1000) + 3_600,
  })}`;
  const app = createApp({
    settings: testSettings({
      productAccessMode: "managed",
      delegationSecret: SECRET,
      sandboxBackend: "none",
    }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {} as SessionWorkflowClient,
  });
  return async (query = "") =>
    await app.request(`/v1/workspaces/${attempt.workspaceId}/codemode/catalog${query}`, {
      headers: { authorization },
    });
}

async function catalogRequest(attempt: Attempt): Promise<Response> {
  return await (
    await prepareCatalogRequest(attempt)
  )();
}

async function withWait<T>(timeoutMs: number, run: () => Promise<T>): Promise<T> {
  const previous = { ...CODEMODE_CATALOG_WAIT };
  CODEMODE_CATALOG_WAIT.timeoutMs = timeoutMs;
  try {
    return await run();
  } finally {
    Object.assign(CODEMODE_CATALOG_WAIT, previous);
  }
}

describe("a Codemode request before the attempt catalog is stored (real PostgreSQL)", () => {
  test("waits for the catalog the worker stores meanwhile", async () => {
    if (!available) return;
    const { attempt } = await runningAttempt();
    const response = catalogRequest(attempt);
    await Bun.sleep(400);
    const digest = await storeCatalog(attempt);
    const answered = await response;
    expect(answered.status).toBe(200);
    expect(((await answered.json()) as { digest: string }).digest).toBe(digest);
  });

  test("still answers the same retryable not-ready conflict when no catalog arrives", async () => {
    if (!available) return;
    const { attempt } = await runningAttempt();
    const started = Date.now();
    const answered = await withWait(600, () => catalogRequest(attempt));
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    expect(answered.status).toBe(409);
    expect(await answered.json()).toMatchObject({
      error: { retryable: true, details: { code: "codemode_catalog_not_ready" } },
    });
  });

  test("stops waiting with the inactive-attempt refusal when the attempt ends", async () => {
    if (!available) return;
    const { attempt } = await runningAttempt();
    const send = await prepareCatalogRequest(attempt);
    const response = send();
    // Long enough for the request to pass authorization and enter the wait;
    // an attempt that ends before that is refused earlier, as it is today.
    await Bun.sleep(1_500);
    await shared!.admin`UPDATE session_turns SET status = 'completed' WHERE id = ${attempt.turnId}`;
    const started = Date.now();
    const answered = await response;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(answered.status).toBe(409);
    expect(JSON.stringify(await answered.json())).toContain("inactive");
  });
});

test("a catalog request that names tools gets those entries and the whole catalog's digest (real PostgreSQL)", async () => {
  if (!available) return;
  const { attempt } = await runningAttempt();
  const entry = (server: string, tool: string): AttemptToolCatalog["entries"][number] => ({
    identity: { serverId: server, toolName: tool },
    modelName: `${server}__${tool}`,
    codemodePath: [server, tool],
    inputSchema: { type: "object", properties: {} },
    source: "mcp",
    approval: "none",
  });
  const digest = await storeCatalog(attempt, [
    entry("chat", "send"),
    entry("mail", "read"),
    entry("mail", "send"),
  ]);
  const send = await prepareCatalogRequest(attempt);
  const read = async (query: string) => {
    const response = await send(query);
    expect(response.status).toBe(200);
    const catalog = (await response.json()) as AttemptToolCatalog;
    expect(catalog.digest).toBe(digest);
    expect(catalog.attemptId).toBe(attempt.attemptId);
    return catalog.entries.map((found) => found.codemodePath.join("."));
  };
  const whole = ["chat.send", "mail.read", "mail.send"];
  expect(await read("")).toEqual(whole);
  expect(await read("?tool=mail.send")).toEqual(["mail.send"]);
  expect(await read("?tool=mail__send&tool=mail.read")).toEqual(["mail.read", "mail.send"]);
  // A name two tools share keeps both, and a miss needs the whole catalog.
  expect(await read("?tool=send")).toEqual(["chat.send", "mail.send"]);
  expect(await read("?tool=mail.missing")).toEqual(whole);
  // The catalog kept in memory is not changed by a narrower answer.
  expect(await read("")).toEqual(whole);
});
