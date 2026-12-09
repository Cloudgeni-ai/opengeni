import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { TurnExecutionPolicyV1 } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import * as db from "../src/index";
import {
  appendSessionEvents,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  requestSessionCompaction,
} from "../src/index";

// PEL-6655: every session turn is created by `insertSessionTurn`, and a turn
// that can still run always carries its accepted v2 subscription authority
// (migrations 1941/1942). Real PostgreSQL: the rule lives in a check
// constraint and a fill trigger for previous-release writers.

let shared: SharedTestDatabase;
let app: ReturnType<typeof createDb>;

setDefaultTimeout(180_000);

const EMPTY_V2 = { version: 2, personal: [] };
const SETTLED = ["completed", "failed", "cancelled", "superseded", "withdrawn_for_edit"];

function policy() {
  return TurnExecutionPolicyV1.parse({
    schemaVersion: 1,
    productModelId: "codex/gpt-5.6-sol",
    requestedModelId: "codex/gpt-5.6-sol",
    modelSource: "explicit",
    reasoningEffort: "medium",
    reasoningSource: "explicit",
    providerId: "codex-subscription",
    upstreamModelId: "gpt-5.6-sol",
    wireApi: "responses",
    credentialSource: { kind: "connected_subscription", provider: "codex" },
    billing: { upstreamPayer: "connected_subscription", metering: "external" },
    definitionVersion: `sha256:${"c".repeat(64)}`,
  });
}

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-turn-creation");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  app = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await Promise.allSettled([app?.close()]);
  await shared?.release();
});

async function startedSession(label: string) {
  const subjectId = `subject:${label}:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "turn-creation-test",
    accountExternalId: `account:${label}:${crypto.randomUUID()}`,
    accountName: `Turn creation ${label}`,
    workspaceExternalSource: "turn-creation-test",
    workspaceExternalId: `workspace:${label}:${crypto.randomUUID()}`,
    workspaceName: `Turn creation ${label}`,
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(app.db, {
    accountId: grant.accountId,
    workspaceId,
    initialMessage: `initial ${label}`,
    resources: [],
    metadata: {},
    model: "codex/gpt-5.6-sol",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId },
  });
  const started = await initializeSessionStartAtomically(app.db, {
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "medium",
    turnExecutionPolicy: policy(),
    createdEventPayload: {},
    goal: null,
  });
  if (!started.turn) throw new Error("session did not create an initial turn");
  return { grant, workspaceId, session, turn: started.turn, subjectId };
}

type Started = Awaited<ReturnType<typeof startedSession>>;

async function claimNext(ctx: Started) {
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(app.db, ctx.workspaceId, {
    sessionId: ctx.session.id,
    workflowId: `session-${ctx.session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `dispatch-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`expected a claim, got ${claimed.action}`);
  await appendSessionEvents(app.db, ctx.workspaceId, ctx.session.id, [
    { type: "turn.started", payload: {}, turnId: claimed.turn.id },
  ]);
  return { claimed, attemptId };
}

async function settleIdle(ctx: Started, claim: Awaited<ReturnType<typeof claimNext>>) {
  const settled = await applySessionTurnSettlement(app.db, ctx.workspaceId, {
    sessionId: ctx.session.id,
    turnId: claim.claimed.turn.id,
    triggerEventId: claim.claimed.turn.triggerEventId,
    attemptId: claim.attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [{ type: "turn.completed", payload: { reason: "test" } }],
  });
  expect(settled.action).toBe("settled");
}

async function storedAuthority(turnId: string): Promise<unknown> {
  const [row] = await shared.admin<Array<{ authority: unknown }>>`
    select subscription_authority as authority from session_turns where id = ${turnId}`;
  if (!row) throw new Error(`turn ${turnId} not found`);
  return row.authority;
}

describe("session turn creation", () => {
  test("a compaction after a turn accepted before v2 authority carries the empty value, not NULL", async () => {
    const ctx = await startedSession("pre-v2-compaction");
    const initial = await claimNext(ctx);
    await settleIdle(ctx, initial);
    // A turn accepted before the v2 cutover kept NULL; it stays settled history.
    await shared.admin`
      update session_turns set subscription_authority = null where id = ${ctx.turn.id}`;
    expect(await storedAuthority(ctx.turn.id)).toBeNull();

    // Only this release's own write is under test, not the previous-release
    // fill trigger: with the trigger off, a NULL write would be refused.
    const setFillTrigger = (enabled: boolean) =>
      shared.admin.unsafe(`do $$ begin
        if exists (select 1 from pg_trigger
          where tgname = 'session_turns_subscription_authority_fill'
            and tgrelid = 'session_turns'::regclass) then
          alter table session_turns ${enabled ? "enable" : "disable"}
            trigger session_turns_subscription_authority_fill;
        end if;
      end $$`);
    await setFillTrigger(false);
    try {
      await requestSessionCompaction(app.db, ctx.workspaceId, ctx.session.id);
      const compaction = await claimNext(ctx);
      expect(compaction.claimed.turn.source).toBe("compaction");
      expect(await storedAuthority(compaction.claimed.turn.id)).toEqual(EMPTY_V2);
    } finally {
      await setFillTrigger(true);
    }
  });

  test("a previous-release write of NULL is filled with the empty value", async () => {
    const ctx = await startedSession("previous-release-fill");
    const turnId = crypto.randomUUID();
    // The previous release's compaction wrote `?? null`; copy the queued
    // initial turn as such a write, under the same tenancy context.
    await shared.admin.begin(async (sql) => {
      await sql`select set_config('opengeni.account_id', ${ctx.grant.accountId}, true)`;
      await sql`select set_config('opengeni.workspace_id', ${ctx.workspaceId}, true)`;
      await sql`
        insert into session_turns (
          id, account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
          status, source, position, prompt, prompt_codec_version, resources, tools, model,
          reasoning_effort, sandbox_backend, metadata, subscription_authority
        )
        select ${turnId}, account_id, workspace_id, session_id, trigger_event_id,
          temporal_workflow_id, 'queued', 'user', position + 1, prompt, prompt_codec_version,
          resources, tools, model, reasoning_effort, sandbox_backend, '{}'::jsonb, null
        from session_turns where id = ${ctx.turn.id}`;
    });
    expect(await storedAuthority(turnId)).toEqual(EMPTY_V2);
  });

  test("the check refuses a turn that can still run without accepted authority", async () => {
    const ctx = await startedSession("check");
    const [constraint] = await shared.admin<Array<{ validated: boolean }>>`
      select convalidated as validated from pg_constraint
      where conname = 'session_turns_live_subscription_authority_check'`;
    expect(constraint?.validated).toBe(true);

    // Triggers off (replica role), so only the constraint decides.
    const asReplica = async (statement: (sql: typeof shared.admin) => Promise<unknown>) =>
      await shared.admin.begin(async (sql) => {
        await sql`set local session_replication_role = replica`;
        await statement(sql as unknown as typeof shared.admin);
      });
    for (const status of [
      "queued",
      "running",
      "requires_action",
      "recovering",
      "waiting_capacity",
    ]) {
      await expect(
        asReplica(
          (sql) => sql`
            update session_turns set subscription_authority = null, status = ${status}
            where id = ${ctx.turn.id}`,
        ),
      ).rejects.toMatchObject({ code: "23514" });
    }
    // Settled history from before v2 authority keeps NULL.
    for (const status of SETTLED) {
      await asReplica(
        (sql) => sql`
          update session_turns set subscription_authority = null, status = ${status}
          where id = ${ctx.turn.id}`,
      );
    }
    // A settled NULL turn can never run again.
    await expect(
      asReplica((sql) => sql`update session_turns set status = 'queued' where id = ${ctx.turn.id}`),
    ).rejects.toMatchObject({ code: "23514" });
  });
});

describe("one turn-creation path", () => {
  const repoRoot = resolve(import.meta.dir, "../../..");
  const productionRoots = ["apps", "packages"].map((root) => join(repoRoot, root));

  function productionSources(dir: string, found: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) {
        // Tests, fixtures and operator scripts seed rows directly; only
        // product code paths are held to the one creation function.
        if (["test", "tests", "e2e", "scripts"].includes(entry)) continue;
        productionSources(path, found);
      } else if (/\.(ts|tsx)$/.test(entry) && !/\.(test|spec|bench)\.tsx?$/.test(entry)) {
        found.push(path);
      }
    }
    return found;
  }

  test("only insertSessionTurn writes a session_turns row", () => {
    const writers = productionRoots
      .flatMap((root) => productionSources(root))
      .filter((path) => {
        const source = readFileSync(path, "utf8");
        return (
          /\.insert\(\s*(?:schema\.)?sessionTurns\s*\)/.test(source) ||
          /insert\s+into\s+(?:[a-z_"]+\.)?"?session_turns"?\s*\(/i.test(source)
        );
      })
      .map((path) => relative(repoRoot, path));
    expect(writers).toEqual(["packages/db/src/session-turn-creation.ts"]);
  });

  test("the package exports no test-only turn writer", () => {
    expect("enqueueSessionTurn" in db).toBe(false);
    expect(typeof db.insertSessionTurn).toBe("function");
  });
});
