import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import postgres from "postgres";
import { sql } from "drizzle-orm";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  appendSessionEvents,
  bootstrapWorkspace,
  claimNativePushDeliveries,
  createDb,
  createSession,
  nativePushReplyRead,
  registerNativePushDevice,
  setSessionAttention,
  type DbClient,
} from "../src/index";
import {
  ensureCanonicalHumanIdentityForAuthUser,
  getCanonicalHumanExactLoginBindingForAuthUser,
  getCanonicalHumanIdentityProjection,
  synchronizeCanonicalHumanLoginBindings,
} from "../src/canonical-human-identities";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
import { OWNER_TRIGGER_GUARD_PREFIX } from "../src/runtime-posture/maintenance-probes";
import { withSessionActivityRlsContext } from "../src/database";

const MIGRATION = "1987_reply_push_waits_for_reading.sql";
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

setDefaultTimeout(60_000);

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("reply-push");
  if (!owned) {
    if (requireRealDatabase) throw new Error("reply push PostgreSQL fixture is unavailable");
    return;
  }
  // As in production: the NOSUPERUSER NOBYPASSRLS owner runs the triggers
  // under FORCE RLS, and the application role writes events and claims pushes.
  await migrate(owned.ownerUrl);
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword, rlsStrategy: "force" });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 4, rlsStrategy: "force" });
}, 900_000);

afterAll(async () => {
  await client?.close();
  await owned?.release();
}, 60_000);

const db = () => client!.db;

/** A person signed in to the phone app with reply alerts on, and their session's first turn. */
async function person(label: string) {
  const userId = crypto.randomUUID();
  const subjectId = `user:${userId}`;
  await owned!.admin`
    insert into auth_users (id, name, email, email_verified)
    values (${userId}, ${`Reply ${label}`}, ${`reply-${userId}@example.test`}, true)`;
  await owned!.admin`
    insert into auth_identities (id, user_id, account_id, provider_id, created_at, updated_at)
    values (${crypto.randomUUID()}, ${userId}, ${userId}, 'credential', now(), now())`;
  await ensureCanonicalHumanIdentityForAuthUser(db(), userId);
  await synchronizeCanonicalHumanLoginBindings(db(), userId);
  const projection = await getCanonicalHumanIdentityProjection(db(), userId);
  const binding = await getCanonicalHumanExactLoginBindingForAuthUser(db(), {
    authUserId: userId,
    providerId: "credential",
  });
  const authSessionId = crypto.randomUUID();
  await owned!.admin`
    insert into auth_sessions (
      id, user_id, token, expires_at, user_agent,
      identity_id, identity_revision, auth_revision, login_binding_id, login_binding_revision
    ) values (
      ${authSessionId}, ${userId}, ${crypto.randomUUID()}, now() + interval '7 days',
      'OpenGeni app (iOS)', ${projection.activeIdentity.id},
      ${projection.activeIdentity.identityRevision}, ${projection.activeIdentity.authRevision},
      ${binding.id}, ${binding.revision}
    )`;
  const access = await bootstrapWorkspace(db(), {
    accountExternalSource: "migration-1987",
    accountExternalId: `account:${label}:${crypto.randomUUID()}`,
    accountName: `Reply ${label}`,
    workspaceExternalSource: "migration-1987",
    workspaceExternalId: `workspace:${label}:${crypto.randomUUID()}`,
    workspaceName: `Reply ${label}`,
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  const session = await createSession(db(), {
    ...scope,
    initialMessage: `initial ${label}`,
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId, label: `User ${label}` },
    createdByContext: { label: `User ${label}` },
  });
  await registerNativePushDevice(db(), {
    authSessionId,
    platform: "ios",
    appId: "ai.opengeni.app",
    environment: "development",
    token: "e".repeat(64),
    rules: ["needs_input", "reply_ready", "failed"],
  });
  const turnId = crypto.randomUUID();
  await withSessionActivityRlsContext(db(), scope, async (tx) => {
    await tx.execute(
      sql`insert into session_turns (id, account_id, workspace_id, session_id,
        trigger_event_id, temporal_workflow_id, status, source, position, prompt, model,
        reasoning_effort, latency_mode, sandbox_backend, finished_at)
      values (${turnId}::uuid, ${scope.accountId}::uuid, ${scope.workspaceId}::uuid,
        ${session.id}::uuid, gen_random_uuid(), ${`reply-${turnId}`}, 'completed', 'user', 1,
        'go', 'scripted-model', 'medium', 'standard', 'none', now())`,
    );
  });
  return { scope, session, subjectId, authSessionId, turnId };
}

type Person = Awaited<ReturnType<typeof person>>;

/** The turn answers and ends, as a worker settles it; something trails the answer. */
async function answer(owner: Person, text: string) {
  const events = await appendSessionEvents(db(), owner.scope.workspaceId, owner.session.id, [
    { type: "agent.message.completed", payload: { text }, turnId: owner.turnId },
    {
      type: "agent.message.completed",
      payload: { text: "Wrapping up.", phase: "commentary" },
      turnId: owner.turnId,
    },
    { type: "turn.completed", payload: { output: text }, turnId: owner.turnId },
    { type: "session.status.changed", payload: { status: "idle" }, turnId: owner.turnId },
  ]);
  return {
    answer: events.find((event) => event.type === "agent.message.completed")!,
    completed: events.find((event) => event.type === "turn.completed")!,
  };
}

async function pushes(owner: Person) {
  return [
    ...(await owned!.admin<
      Array<{
        id: string;
        rule: string;
        payload: Record<string, unknown>;
        wait_ms: number;
      }>
    >`
      select id, rule, payload,
        (extract(epoch from next_attempt_at - created_at) * 1000)::integer as wait_ms
      from opengeni_private.native_push_deliveries
      where auth_session_id = ${owner.authSessionId}
      order by created_at`),
  ];
}

describe("1987 a reply push opens the answer and waits for a reader", () => {
  test("is a rolling migration that replaces functions in place", async () => {
    if (!client) return;
    const source = await Bun.file(new URL(`../drizzle/${MIGRATION}`, import.meta.url)).text();
    expect(source).toStartWith("-- deployment-mode: rolling");
    expect(source).not.toMatch(/\bDROP\s+(TABLE|COLUMN|FUNCTION|INDEX)\b/i);
    expect(source).not.toMatch(/CREATE\s+FUNCTION/i);
  });

  test("the push trigger keeps the owner-table guard and the runtime role cannot execute it (1989)", async () => {
    if (!client) return;
    const [routine] = await owned!.admin<Array<{ source: string; runtime: boolean }>>`
      select p.prosrc as source,
        has_function_privilege('opengeni_app', p.oid, 'EXECUTE') as runtime
      from pg_proc p
      where p.oid = 'opengeni_private.enqueue_native_push_for_session_event_v1()'::regprocedure`;
    expect(routine!.source.startsWith(OWNER_TRIGGER_GUARD_PREFIX)).toBe(true);
    // 1989 revokes the grant 1968 kept; the trigger still fires without it.
    expect(routine!.runtime).toBe(false);
  });

  test("the push carries the answer's sequence, so a tap lands on the answer", async () => {
    if (!client) return;
    const owner = await person("lands");
    const { answer: answered, completed } = await answer(owner, "The deploy is green.");
    const [push] = await pushes(owner);
    expect(push).toMatchObject({
      rule: "reply_ready",
      payload: {
        eventType: "turn.completed",
        body: "The deploy is green.",
        sequence: answered.sequence,
      },
    });
    expect(answered.sequence).toBeLessThan(completed.sequence);
  });

  test("a reply push is due ten seconds later and hints the pump when; other pushes are due now", async () => {
    if (!client) return;
    const owner = await person("held");
    const listener = postgres(owned!.adminUrl, { max: 1 });
    const hints: Array<{ queue: string; in?: number }> = [];
    try {
      await listener.listen("opengeni_queue_wakes", (payload) => hints.push(JSON.parse(payload)));
      await answer(owner, "Done.");
      await appendSessionEvents(db(), owner.scope.workspaceId, owner.session.id, [
        {
          type: "session.humanInput.requested",
          payload: { request: { id: "q1", questions: [{ prompt: "Which account?" }] } },
          turnId: owner.turnId,
        },
      ]);
      const all = await pushes(owner);
      expect(all.map((push) => [push.rule, push.wait_ms])).toEqual([
        ["reply_ready", 10_000],
        ["needs_input", 0],
      ]);
      // Nothing is due yet but the question.
      const claimed = await claimNativePushDeliveries(db(), { claimId: crypto.randomUUID() });
      expect(claimed.map((delivery) => delivery.payload.rule)).toEqual(["needs_input"]);
      const deadline = Date.now() + 5_000;
      while (!hints.some((hint) => hint.in !== undefined) && Date.now() < deadline) {
        await Bun.sleep(50);
      }
      const due = hints.find((hint) => hint.queue === "native_push" && hint.in !== undefined);
      expect(due?.in).toBeGreaterThan(9_000);
      expect(due?.in).toBeLessThanOrEqual(10_000);
    } finally {
      await listener.end();
    }
  });

  test("a reply counts as read once the person's read marker covers its answer", async () => {
    if (!client) return;
    const owner = await person("read");
    const { answer: answered } = await answer(owner, "Here is the summary.");
    const read = () =>
      nativePushReplyRead(db(), {
        workspaceId: owner.scope.workspaceId,
        subjectId: owner.subjectId,
        sessionId: owner.session.id,
        sequence: answered.sequence,
      });
    expect(await read()).toBe(false);
    // Read up to just before the answer: not read yet.
    await setSessionAttention(db(), {
      workspaceId: owner.scope.workspaceId,
      subjectId: owner.subjectId,
      sessionId: owner.session.id,
      unread: false,
      acknowledgedThroughSequence: answered.sequence - 1,
    });
    expect(await read()).toBe(false);
    // The chat is on screen through the answer (web or phone).
    await setSessionAttention(db(), {
      workspaceId: owner.scope.workspaceId,
      subjectId: owner.subjectId,
      sessionId: owner.session.id,
      unread: false,
      acknowledgedThroughSequence: answered.sequence,
    });
    expect(await read()).toBe(true);
    // Another person's marker never counts.
    expect(
      await nativePushReplyRead(db(), {
        workspaceId: owner.scope.workspaceId,
        subjectId: `user:${crypto.randomUUID()}`,
        sessionId: owner.session.id,
        sequence: answered.sequence,
      }),
    ).toBe(false);
  });
});
