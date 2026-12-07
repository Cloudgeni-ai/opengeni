import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { bootstrapWorkspace, createDb, createSession, type DbClient } from "@opengeni/db";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { PostgresSessionCoordinator } from "../src/orchestrator/coordinator";

// The coordinator's retention pass (removeDeletedSessions) on real PostgreSQL
// with the production posture. It removes idle orchestrator rows whose session
// is gone. Idle rows of sessions that still exist stay idle, so the pass must
// page past them: otherwise, once a page's worth of live sessions is older
// than a deleted one, every pass reads the same live rows and the deleted
// session's row is never removed.

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
const CONTROL_QUEUE = "rs-retention";

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("orchestrator-retention", "og_retain");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 6, searchPath: shared.schema });
}, 300_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 120_000);

async function workspaceWithSessions(count: number) {
  const id = randomUUID();
  const access = await bootstrapWorkspace(client!.db, {
    accountExternalSource: "retention-test",
    accountExternalId: id,
    accountName: "Retention test",
    workspaceExternalSource: "retention-test",
    workspaceExternalId: id,
    workspaceName: "Retention test",
    subjectId: `subject-${id}`,
  });
  const grant = access.workspaceGrants[0]!;
  const sessionIds: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const session = await createSession(client!.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "",
      createdBy: { kind: "subject", subjectId: grant.subjectId },
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    sessionIds.push(session.id);
  }
  return { accountId: grant.accountId, workspaceId: grant.workspaceId!, sessionIds };
}

/** An idle Postgres-owned orchestrator row (no lease, no timer) last changed `ageSeconds` ago. */
async function idleRow(
  scope: { accountId: string; workspaceId: string },
  sessionId: string,
  ageSeconds: number,
) {
  await shared!.admin.unsafe(
    `insert into ${shared!.schema}.orchestrator_sessions
       (session_id, account_id, workspace_id, workflow_id, task_queue, backend, updated_at)
     values ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'postgres', now() - $6 * interval '1 second')`,
    [
      sessionId,
      scope.accountId,
      scope.workspaceId,
      `session-${sessionId}`,
      CONTROL_QUEUE,
      ageSeconds,
    ],
  );
}

async function rowExists(sessionId: string): Promise<boolean> {
  const rows = await shared!.admin.unsafe(
    `select 1 from ${shared!.schema}.orchestrator_sessions where session_id = $1::uuid`,
    [sessionId],
  );
  return rows.length > 0;
}

function coordinator() {
  return new PostgresSessionCoordinator({
    db: client!.db,
    taskQueue: CONTROL_QUEUE,
    activities: {},
    retentionIdleMs: 60 * 60_000,
  });
}

async function retentionPass(subject: PostgresSessionCoordinator) {
  await (subject as unknown as { removeDeletedSessions(): Promise<void> }).removeDeletedSessions();
}

describe("orchestrator session retention", () => {
  test("a deleted session's idle row is removed when few live sessions are idle", async () => {
    if (!client) return;
    const scope = await workspaceWithSessions(3);
    for (const [index, sessionId] of scope.sessionIds.entries()) {
      await idleRow(scope, sessionId, 4 * 3600 + index);
    }
    const deleted = randomUUID();
    await idleRow(scope, deleted, 2 * 3600);
    await retentionPass(coordinator());
    expect(await rowExists(deleted)).toBe(false);
    for (const sessionId of scope.sessionIds) expect(await rowExists(sessionId)).toBe(true);
  }, 120_000);

  test("a deleted session's idle row is removed even when 100 older idle sessions still exist", async () => {
    if (!client) return;
    // Clear the previous case's rows so only this case's rows are idle.
    await shared!.admin.unsafe(`delete from ${shared!.schema}.orchestrator_sessions`);
    const scope = await workspaceWithSessions(100);
    for (const [index, sessionId] of scope.sessionIds.entries()) {
      await idleRow(scope, sessionId, 4 * 3600 + index);
    }
    const deleted = randomUUID();
    await idleRow(scope, deleted, 2 * 3600);
    const subject = coordinator();
    // Each production pass runs every retentionIdleMs / 4; several passes
    // must eventually reach the deleted session's row.
    for (let pass = 0; pass < 5; pass += 1) await retentionPass(subject);
    // Failed at 2df52bd: every pass listed the same 100 oldest (live) rows.
    expect(await rowExists(deleted)).toBe(false);
    for (const sessionId of scope.sessionIds) expect(await rowExists(sessionId)).toBe(true);
  }, 300_000);
});
