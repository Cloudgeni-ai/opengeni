import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  listSessionEvents,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { postTriggerNotices } from "../src/domain/event-triggers/trigger-notices";

/* An automation whose trigger stopped receiving events tells its owner on the
   automation's chat. The platform wrote that notice: it records its type and
   the facts its text is built from, and its withdrawal names the same origin. */

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
setDefaultTimeout(60_000);

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("trigger-notice-origin");
  if (!shared) {
    if (requireRealDatabase) throw new Error("PostgreSQL test database unavailable");
    return;
  }
  client = createDb(shared.appUrl, { max: 4 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

describe("automation trigger notices", () => {
  test("record a platform origin with the task and reason code, also on withdrawal", async () => {
    if (!shared) return;
    const db = client.db;
    const owner = `user:${crypto.randomUUID()}`;
    const access = await bootstrapWorkspace(db, {
      accountExternalSource: "trigger-notice-origin",
      accountExternalId: `account:${crypto.randomUUID()}`,
      accountName: "Team",
      workspaceExternalSource: "trigger-notice-origin",
      workspaceExternalId: `workspace:${crypto.randomUUID()}`,
      workspaceName: "Team",
      subjectId: owner,
    });
    const grant = access.workspaceGrants[0]!;
    const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
    const session = await createSession(db, {
      ...scope,
      initialMessage: "Triage new issues",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: owner },
    });
    const deps = { db, bus: new MemoryEventBus() };
    const taskId = crypto.randomUUID();
    const notices = [{ taskId, taskName: "  Triage issues  ", sessionId: session.id }];

    await postTriggerNotices(deps, scope.workspaceId, notices, {
      blocked: true,
      reason: "The app isn't answering",
      reasonCode: "not_answering",
    });
    await postTriggerNotices(deps, scope.workspaceId, notices, { blocked: false });

    const events = (await listSessionEvents(db, scope.workspaceId, session.id)).filter((event) =>
      event.type.startsWith("session.notification."),
    );
    const origin = {
      kind: "platform",
      type: "automation_trigger",
      facts: { taskId, taskName: "Triage issues", reason: "not_answering" },
    };
    expect(events.map((event) => event.type)).toEqual([
      "session.notification.posted",
      "session.notification.withdrawn",
    ]);
    expect((events[0]!.payload as { origin?: unknown }).origin).toEqual(origin);
    // The withdrawal is written without one; the store names what it withdrew.
    expect((events[1]!.payload as { origin?: unknown }).origin).toEqual(origin);
  });
});
