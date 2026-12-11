import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  ensureSessionTurnContextSnapshots,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
} from "../src/index";
import { rawRows } from "../src/database";

// A turn start reads the newest item of each context channel from the live
// history, under the session's write fence. The lookup bound `active` as a
// parameter (`active = $3`), which the partial session_history_items_active_idx
// (`WHERE active`) cannot serve once the prepared statement runs its generic
// plan: the plan then walked the session's whole (workspace, session,
// position) index and filtered every row it ever had. In production a session
// with 295 live rows and 361,914 rows in total took 2.4 s per lookup as the
// owner, and 20-27 s as the runtime role, holding the session row the whole
// time; its custom plan read the 295 live rows in 3 ms.

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-history-live-plan");
  if (!acquired) throw new Error("test postgres unavailable");
  shared = acquired;
  // One prepared connection, so pg_prepared_statements below lists exactly
  // the statements the snapshot ran.
  client = createDb(shared.appUrl, { max: 1, preparedStatements: true });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const INACTIVE_ROWS = 5000;

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Filter?: string;
  Plans?: PlanNode[];
};

function historyScans(node: PlanNode, found: PlanNode[] = []): PlanNode[] {
  if (node["Relation Name"] === "session_history_items") found.push(node);
  for (const child of node.Plans ?? []) historyScans(child, found);
  return found;
}

test("context channel lookups read only live history in their generic plan", async () => {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "live history plan",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "live history plan",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "low",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  // A long-lived session: most of its history was compacted away long ago.
  await shared.admin`
    insert into session_history_items
      (account_id, workspace_id, session_id, position, item_ordered, active)
    select ${grant.accountId}::uuid, ${workspaceId}::uuid, ${session.id}::uuid,
      g - ${INACTIVE_ROWS + 1000}, jsonb_build_object(
        'type', 'message', 'role', 'assistant', 'content', 'compacted ' || g),
      false
    from generate_series(1, ${INACTIVE_ROWS}) g`;
  await shared.admin`analyze session_history_items`;

  await withWorkspaceSubjectSessionActivityRls(client.db, workspaceId, grant.subjectId, (db) =>
    submitHumanPromptInTransaction(db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
      actor: { type: "human", subjectId: grant.subjectId },
      operationKey: crypto.randomUUID(),
      delivery: "send",
      text: "work",
      resources: [],
      reasoningEffort: "low",
      reasoningEffortFallback: "low",
      source: "user",
    }),
  );
  const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("not claimed");
  const turn = claimed.turn;
  // Every channel, the session instructions included, is absent: each lookup
  // finds nothing, the case that reads the most.
  await ensureSessionTurnContextSnapshots(client.db, {
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    turnId: turn.id,
    expectedExecutionGeneration: turn.executionGeneration,
    expectedAttemptId: turn.activeAttemptId!,
    catalog: "## Skills",
    omitEmptyCatalog: true,
    governance: null,
    layout: null,
    promptEpoch: { modelKey: "model", sessionInstructions: null },
  });

  const statements = await rawRows<{ statement: string }>(
    client.db,
    sql`select statement from pg_prepared_statements
      where statement like '%from "session_history_items"%'
        and statement like '%starts_with(%'`,
  );
  expect(statements.length).toBeGreaterThan(0);
  for (const { statement } of statements) {
    const [row] = await shared.admin
      .unsafe<Array<{ "QUERY PLAN": Array<{ Plan: PlanNode }> }>>(
        `explain (generic_plan, format json) ${statement}`,
      )
      .simple();
    const scans = historyScans(row!["QUERY PLAN"][0]!.Plan);
    expect(scans.length).toBeGreaterThan(0);
    for (const scan of scans) {
      // The partial index serves the live rows; nothing filters `active` row
      // by row after reading the session's inactive history.
      expect({ index: scan["Index Name"], filter: scan.Filter ?? "" }).toMatchObject({
        index: "session_history_items_active_idx",
      });
      expect(scan.Filter ?? "").not.toMatch(/\bactive\b/);
    }
  }
});

test("no session_history_items read binds `active` as a parameter", () => {
  // eq(sessionHistoryItems.active, true) renders `active = $n`, which no plan
  // reused across executions can serve from the partial index; use
  // liveSessionHistoryItem() instead.
  const source = join(import.meta.dir, "../src");
  const offenders: string[] = [];
  for (const name of readdirSync(source, { recursive: true }) as string[]) {
    if (!name.endsWith(".ts")) continue;
    const text = readFileSync(join(source, name), "utf8");
    if (/eq\(\s*(schema\.)?sessionHistoryItems\.active\s*,/.test(text)) offenders.push(name);
  }
  expect(offenders).toEqual([]);
});
