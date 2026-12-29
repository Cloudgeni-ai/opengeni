import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  appendSessionHistoryItems,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  recordPendingSessionToolCallResult,
  registerPendingSessionToolCall,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
  type PendingSessionToolCallInput,
} from "../src";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
import { dropAgentTaskStandIns, standInAgentTasks } from "./fixtures/before-agent-tasks";

// The database stops before the settlement: the column, its trigger and its
// index exist (the application writes history with them), and the turn's
// earlier rows are written with the trigger disabled, as rows from before 1979.
const firstMigration = "1981_settle_durable_pending_tool_receipts.sql";
const realDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let prefix: string | null = null;

beforeAll(async () => {
  if (!realDatabase) return;
  owned = await acquireOwnerMigratedTestDatabase("history-tool-call-id");
  if (!owned) throw new Error("Real PostgreSQL is required for the receipt settlement");
  prefix = await mkdtemp(join(tmpdir(), "opengeni-before-history-tool-call-id-"));
  const source = join(import.meta.dir, "../drizzle");
  for (const name of await readdir(source)) {
    if (name.endsWith(".sql") && name < firstMigration) {
      await copyFile(join(source, name), join(prefix, name));
    }
  }
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: prefix });
  // Today's claim stamps pasted_text_projection, which 2040 adds (idempotently).
  await owned.admin`alter table session_history_items add column if not exists pasted_text_projection jsonb`;
  await owned.admin`alter table session_history_items add column if not exists image_note text`;
  // And item_file_id, which 2303 adds.
  await owned.admin`alter table session_history_items add column item_file_id uuid`;
  // It also reads realtime owners, whose video_intervals 2053 adds.
  await owned.admin`alter table session_realtime_modes add column if not exists video_intervals jsonb`;
  // And it counts visible background commands, which 2075's purpose marks.
  await owned.admin`alter table session_background_commands add column if not exists purpose text`;
  // Today's claim asks whether an automation run interrupts the chat, which
  // 2184's columns record. No fixture has a run.
  await owned.admin`alter table scheduled_tasks
    add column if not exists steers_any_turn boolean not null default false`;
  await owned.admin`alter table scheduled_tasks add column if not exists limited_credential boolean`;
  await owned.admin`alter table session_realtime_modes add column if not exists limited_credential boolean`;
  await owned.admin`alter table scheduled_task_runs add column if not exists steer_outcome text`;
  // And it writes the attempt, whose provider_refusal 2278 adds.
  await owned.admin`alter table session_turn_attempts add column if not exists provider_refusal jsonb`;
  // And it registers pending calls, whose resume_started_at 2154 adds.
  await owned.admin`alter table session_pending_tool_calls add column if not exists resume_started_at timestamptz`;
  await standInAgentTasks(owned.admin);
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 2 });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await owned?.release();
  if (prefix) await rm(prefix, { recursive: true, force: true });
}, 180_000);

async function claimedTurn(label: string) {
  const db = client!.db;
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(db, {
    accountExternalSource: "history-tool-call-id-test",
    accountExternalId: suffix,
    accountName: label,
    workspaceExternalSource: "history-tool-call-id-test",
    workspaceExternalId: suffix,
    workspaceName: label,
    subjectId: `user:${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await withWorkspaceSubjectSessionActivityRls(db, grant.workspaceId, grant.subjectId, (tx) =>
    submitHumanPromptInTransaction(tx, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
      actor: { type: "human", subjectId: grant.subjectId },
      operationKey: crypto.randomUUID(),
      delivery: "send",
      text: "Search the tools",
      resources: [],
      reasoningEffortFallback: "medium",
      source: "user",
    }),
  );
  const claim = await claimSessionWorkForAttempt(db, grant.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error("Fixture turn not claimed");
  let position = 100;
  const scope = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: session.id,
    turnId: claim.turn.id,
    executionGeneration: claim.turn.executionGeneration,
    attemptId: claim.turn.activeAttemptId!,
  };
  const history = async (legacy: boolean, ...items: Record<string, unknown>[]) => {
    await owned!.admin.begin(async (tx) => {
      if (legacy)
        await tx`alter table session_history_items disable trigger session_history_items_tool_call_id`;
      for (const item of items)
        await tx`insert into session_history_items(account_id,workspace_id,session_id,turn_id,position,item_ordered)
          values (${scope.accountId},${scope.workspaceId},${scope.sessionId},${scope.turnId},${position++},${tx.json(item as never)})`;
      if (legacy)
        await tx`alter table session_history_items enable trigger session_history_items_tool_call_id`;
    });
  };
  const receipt = async (
    callType: string,
    callItem: Record<string, unknown>,
    resultItem: Record<string, unknown> | null,
  ) => {
    const input: PendingSessionToolCallInput = {
      ...scope,
      callId: String(callItem.call_id ?? callItem.callId),
      callType,
      callItem,
    };
    expect(await registerPendingSessionToolCall(db, input)).toEqual({
      accepted: true,
      registered: true,
    });
    if (resultItem)
      expect(
        await recordPendingSessionToolCallResult(db, { ...input, resultItem, eventOutput: "ok" }),
      ).toMatchObject({ accepted: true, recorded: true });
    return input.callId;
  };
  return { scope, history, receipt };
}

const call = (callId: string) => ({
  type: "function_call",
  callId,
  name: "effect",
  arguments: "{}",
});
const result = (callId: string) => ({ type: "function_call_result", callId, output: "done" });

describe.skipIf(!realDatabase)("1981 settles durable pending tool receipts", () => {
  test("settles completed receipts whose pair is durable, from legacy and derived rows, despite FORCE RLS", async () => {
    const admin = owned!.admin;
    const first = await claimedTurn("first");
    const second = await claimedTurn("second");

    // Leaked: the call and its later result are both in the turn's history.
    const leaked = await first.receipt("function_call", call("leaked"), result("leaked"));
    await first.history(true, call("leaked"), result("leaked"));
    // A native tool search whose correlation ID is call_id, not its item id.
    const searchCall = {
      type: "tool_search_call",
      id: "ts_item",
      call_id: "search",
      arguments: {},
    };
    const searchOutput = { type: "tool_search_output", call_id: "search", tools: [] };
    const search = await first.receipt("tool_search_call", searchCall, searchOutput);
    await first.history(true, { type: "message", role: "assistant", content: "between" });
    await first.history(true, searchCall, searchOutput);
    // Unproven: only the call is in history.
    const callOnly = await first.receipt("function_call", call("call-only"), result("call-only"));
    await first.history(true, call("call-only"));
    // Unproven: the result is before the call.
    const reversed = await first.receipt("function_call", call("reversed"), result("reversed"));
    await first.history(true, result("reversed"), call("reversed"));
    // In flight: no recorded result yet.
    const inFlight = await first.receipt("function_call", call("in-flight"), null);
    await first.history(true, call("in-flight"), result("in-flight"));
    // An interruption stays for its own settlement.
    const interrupted = await first.receipt("function_call", call("paused"), result("paused"));
    await first.history(true, call("paused"), result("paused"));
    await admin`update session_pending_tool_calls set interruption_kind = 'approval'
      where turn_id = ${first.scope.turnId} and call_id = 'paused'`;
    // Another workspace of another account.
    const otherLeaked = await second.receipt("function_call", call("leaked"), result("leaked"));
    await second.history(false, call("leaked"), result("leaked"));

    const receipts = async () =>
      (
        await admin<{ turn_id: string; call_id: string }[]>`
          select turn_id, call_id from session_pending_tool_calls
          where turn_id in (${first.scope.turnId}, ${second.scope.turnId})
          order by turn_id, call_id`
      ).map((row) => `${row.turn_id === first.scope.turnId ? "first" : "second"}:${row.call_id}`);
    expect(await receipts()).toHaveLength(7);

    await dropAgentTaskStandIns(owned!.admin);
    await owned!.admin`alter table session_history_items drop column item_file_id`;
    await migrate(owned!.ownerUrl);

    expect(await receipts()).toEqual(
      [
        `first:${callOnly}`,
        `first:${inFlight}`,
        `first:${interrupted}`,
        `first:${reversed}`,
      ].sort(),
    );
    expect([leaked, search, otherLeaked]).toEqual(["leaked", "search", "leaked"]);

    const [state] = await admin<
      { index_valid: boolean | null; security_definer: boolean; trigger_enabled: boolean }[]
    >`
      select (select i.indisvalid from pg_index i
          where i.indexrelid = to_regclass('public.session_history_items_scope_turn_tool_call_idx'))
          as index_valid,
        (select p.prosecdef from pg_proc p
          where p.oid = 'public.derive_session_history_item_tool_call_id()'::regprocedure)
          as security_definer,
        exists(select 1 from pg_trigger t
          where t.tgrelid = 'public.session_history_items'::regclass
            and t.tgname = 'session_history_items_tool_call_id' and t.tgenabled <> 'D')
          as trigger_enabled`;
    expect(state).toEqual({ index_valid: true, security_definer: false, trigger_enabled: true });

    // Rows written before 1979 keep a NULL call ID; every later write derives it.
    const filled = async (turnId: string) =>
      (
        await admin<{ filled: number }[]>`
          select count(*)::int as filled from session_history_items
          where turn_id = ${turnId} and tool_call_id is not null`
      )[0]!.filled;
    expect(await filled(first.scope.turnId)).toBe(0);
    expect(await filled(second.scope.turnId)).toBe(2);
    expect(
      await appendSessionHistoryItems(client!.db, {
        accountId: first.scope.accountId,
        workspaceId: first.scope.workspaceId,
        sessionId: first.scope.sessionId,
        turnId: first.scope.turnId,
        expectedExecutionGeneration: first.scope.executionGeneration,
        expectedAttemptId: first.scope.attemptId,
        items: [
          { position: 500, item: searchCall },
          { position: 501, item: { type: "message", role: "assistant", content: "done" } },
        ],
      }),
    ).toBe(true);
    const derived = await admin<{ position: string; tool_call_id: string | null }[]>`
      select position, tool_call_id from session_history_items
      where turn_id = ${first.scope.turnId} and position >= 500 order by position`;
    expect(derived.map((row) => row.tool_call_id)).toEqual(["search", null]);
    // The column cannot be written around the trigger.
    await admin`update session_history_items set tool_call_id = 'forged'
      where turn_id = ${first.scope.turnId} and position = 500`;
    const [kept] = await admin<{ tool_call_id: string }[]>`
      select tool_call_id from session_history_items
      where turn_id = ${first.scope.turnId} and position = 500`;
    expect(kept!.tool_call_id).toBe("search");
  }, 300_000);
});
