import { afterAll, beforeAll, expect, test } from "bun:test";
import { LOSSLESS_JSON_STRING_PREFIX } from "../src/lossless-json";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  appendSessionEventsAndUpdateSession,
  bootstrapWorkspace,
  createDb,
  createSession,
  getSessionForSubject,
  listSessionEvents,
} from "../src/index";
let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-failure-diagnostics");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

test("detail failure survives timeline paging and later pre-claim failure replaces it", async () => {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: id,
    accountName: "Failure diagnostics",
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: "Failure diagnostics",
    subjectId: id,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "test",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "low",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const read = () => getSessionForSubject(client.db, grant.workspaceId!, session.id, id);
  const events = await appendSessionEventsAndUpdateSession(
    client.db,
    grant.workspaceId!,
    session.id,
    [
      { type: "turn.failed", payload: { error: "Old failure", providerRecoveryCount: 4 } },
      {
        type: "turn.failed",
        payload: { error: "Current failure", providerRecoveryCount: 1, stack: "x".repeat(10000) },
      },
      ...Array.from({ length: 20 }, () => ({
        type: "agent.message.delta" as const,
        payload: { delta: "historical output" },
      })),
    ],
    { status: "failed" },
  );
  const before = await read();
  expect(before?.failureDiagnostics).toMatchObject({
    eventId: events[1]!.id,
    payload: { error: "Current failure", providerRecoveryCount: 1 },
  });
  const tail = await listSessionEvents(client.db, grant.workspaceId!, session.id, {
    direction: "before",
    limit: 3,
  });
  expect(tail.every((e) => e.type !== "turn.failed")).toBe(true);
  expect((await read())?.failureDiagnostics).toEqual(before?.failureDiagnostics);
  expect(
    await getSessionForSubject(client.db, grant.workspaceId!, crypto.randomUUID(), id),
  ).toBeNull();
  // READ COMMITTED can pair an older failed status row with a newer cursor.
  await appendSessionEventsAndUpdateSession(
    client.db,
    grant.workspaceId!,
    session.id,
    [{ type: "session.status.changed", payload: { status: "running" } }],
    { status: "failed" },
  );
  expect((await read())?.failureDiagnostics).toBeNull();
  const longError = "🧪".repeat(3000);
  await appendSessionEventsAndUpdateSession(
    client.db,
    grant.workspaceId!,
    session.id,
    [
      {
        type: "turn.failed",
        payload: { error: longError, code: "provider_unavailable", providerRecoveryCount: 5 },
      },
    ],
    { status: "failed" },
  );
  const projected = (await read())!.failureDiagnostics!;
  expect(projected.payload).toMatchObject({
    error: "🧪".repeat(1024),
    providerRecoveryCount: 5,
    code: "provider_unavailable",
    projection: { truncatedFields: ["error"] },
  });
  expect(new TextEncoder().encode(JSON.stringify(projected)).length).toBeLessThan(40 * 1024);
  expect(projected.payload).not.toHaveProperty("quotaScope");
  // The closed exhausted-quota marker projects only as one of its literal values.
  for (const [quotaScope, expected] of [
    ["daily", "daily"],
    ["credits", "credits"],
    ["weekly", undefined],
    [{ scope: "daily" }, undefined],
  ] as const) {
    await appendSessionEventsAndUpdateSession(
      client.db,
      grant.workspaceId!,
      session.id,
      [
        {
          type: "turn.failed",
          payload: { error: "quota", code: "context_compaction_failed", quotaScope },
        },
      ],
      { status: "failed" },
    );
    const quotaPayload = (await read())!.failureDiagnostics!.payload as Record<string, unknown>;
    expect(quotaPayload.quotaScope).toBe(expected);
  }
  expect(projected.payload).not.toHaveProperty("providerCondition");
  // The provider condition projects only as one of its literal values.
  for (const [providerCondition, expected] of [
    ["blocked", "blocked"],
    ["overloaded", "overloaded"],
    ["someone_else", undefined],
    [{ condition: "blocked" }, undefined],
  ] as const) {
    await appendSessionEventsAndUpdateSession(
      client.db,
      grant.workspaceId!,
      session.id,
      [
        {
          type: "turn.failed",
          payload: { error: "stopped", code: "provider_unavailable", providerCondition },
        },
      ],
      { status: "failed" },
    );
    const payload = (await read())!.failureDiagnostics!.payload as Record<string, unknown>;
    expect(payload.providerCondition).toBe(expected);
  }
  expect(projected.payload).not.toHaveProperty("failureOrigin");
  // The failure origin projects only as one of its literal values.
  for (const [failureOrigin, expected] of [
    ["customer_provider", "customer_provider"],
    ["platform", "platform"],
    ["someone_else", undefined],
    [{ origin: "platform" }, undefined],
  ] as const) {
    await appendSessionEventsAndUpdateSession(
      client.db,
      grant.workspaceId!,
      session.id,
      [
        {
          type: "turn.failed",
          payload: { error: "gone", code: "model_unavailable", failureOrigin },
        },
      ],
      { status: "failed" },
    );
    const originPayload = (await read())!.failureDiagnostics!.payload as Record<string, unknown>;
    expect(originPayload.failureOrigin).toBe(expected);
  }
  const escaped = Object.fromEntries(
    ["error", "message", "detail", "lastRetryableError", "code", "status"].map((key) => [
      key,
      "\u0001".repeat(3000),
    ]),
  );
  await appendSessionEventsAndUpdateSession(
    client.db,
    grant.workspaceId!,
    session.id,
    [{ type: "turn.failed", payload: escaped }],
    { status: "failed" },
  );
  const escapedProjection = (await read())!.failureDiagnostics!;
  expect(new TextEncoder().encode(JSON.stringify(escapedProjection)).length).toBeLessThan(
    40 * 1024,
  );
  expect(escapedProjection.payload).toMatchObject({
    projection: {
      fieldLimitChars: 1024,
      truncatedFields: ["error", "message", "detail", "lastRetryableError", "code", "status"],
    },
  });
  for (const logical of [
    "before\u0000after",
    "before\ud800after\udc00",
    `${LOSSLESS_JSON_STRING_PREFIX}literal`,
    "🙂".repeat(2000) + "\u0000",
    "x".repeat(5000) + "\u0000",
  ]) {
    const [exact] = await appendSessionEventsAndUpdateSession(
      client.db,
      grant.workspaceId!,
      session.id,
      [
        {
          type: "turn.failed",
          payload: { error: logical, detail: logical, providerRecoveryCount: 2 },
        },
      ],
      { status: "failed" },
    );
    const projection = (await read())!.failureDiagnostics!;
    expect(projection.payload).toMatchObject({
      error: Array.from(logical).slice(0, 1024).join(""),
      detail: Array.from(logical).slice(0, 1024).join(""),
      providerRecoveryCount: 2,
    });
    const [event] = await listSessionEvents(client.db, grant.workspaceId!, session.id, {
      after: exact!.sequence - 1,
      limit: 1,
    });
    expect(event!.payload).toMatchObject({ error: logical, detail: logical });
  }
  const [unclaimed] = await appendSessionEventsAndUpdateSession(
    client.db,
    grant.workspaceId!,
    session.id,
    [
      {
        type: "session.status.changed",
        payload: { status: "failed", code: "pre_claim_failure", error: "Admission unavailable" },
      },
    ],
    { status: "failed" },
  );
  expect((await read())?.failureDiagnostics).toMatchObject({
    eventId: unclaimed!.id,
    payload: { error: "Admission unavailable" },
  });
  await appendSessionEventsAndUpdateSession(
    client.db,
    grant.workspaceId!,
    session.id,
    [{ type: "session.status.changed", payload: { status: "queued" } }],
    { status: "queued" },
  );
  expect((await read())?.failureDiagnostics).toBeNull();
}, 30_000);
