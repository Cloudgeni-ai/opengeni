import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  appendSessionEvents,
  bootstrapWorkspace,
  createDb,
  createSession,
  registerNativePushDevice,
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
import { enqueueSessionTurnForTest } from "../src/session-turn-fixtures";

const MIGRATION = "2024_approval_push_once.sql";
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

setDefaultTimeout(60_000);

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("approval-push-once");
  if (!owned) {
    if (requireRealDatabase) throw new Error("approval push PostgreSQL fixture is unavailable");
    return;
  }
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

/** A person signed in to the phone app with needs-you alerts on, and their session. */
async function person(label: string) {
  const userId = crypto.randomUUID();
  const subjectId = `user:${userId}`;
  await owned!.admin`
    insert into auth_users (id, name, email, email_verified)
    values (${userId}, ${`Push ${label}`}, ${`push-${userId}@example.test`}, true)`;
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
    accountExternalSource: "migration-2011",
    accountExternalId: `account:${label}:${crypto.randomUUID()}`,
    accountName: `Push ${label}`,
    workspaceExternalSource: "migration-2011",
    workspaceExternalId: `workspace:${label}:${crypto.randomUUID()}`,
    workspaceName: `Push ${label}`,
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
    token: "f".repeat(64),
    rules: ["needs_input"],
  });
  return { scope, session, authSessionId, subjectId };
}

type Person = Awaited<ReturnType<typeof person>>;

function approval(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: "send_message",
    arguments: '{"to":"Design team"}',
    display: { toolName: "send_message", title: "Send message", serverName: "Messages" },
    ...extra,
  };
}

async function pause(owner: Person, approvals: unknown[], turnId?: string) {
  await appendSessionEvents(db(), owner.scope.workspaceId, owner.session.id, [
    { type: "session.requiresAction", payload: { approvals }, ...(turnId ? { turnId } : {}) },
  ]);
}

/** A turn of the owner's session, as a later message starts one. */
async function turn(owner: Person): Promise<string> {
  const queued = await enqueueSessionTurnForTest(db(), {
    ...owner.scope,
    sessionId: owner.session.id,
    triggerEventId: crypto.randomUUID(),
    temporalWorkflowId: `session-${owner.session.id}`,
    source: "user",
    prompt: "send it again",
    resources: [],
    tools: [],
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    metadata: {},
    initiator: { kind: "subject", subjectId: owner.subjectId },
  });
  return queued.id;
}

async function bodies(owner: Person) {
  const rows = await owned!.admin<Array<{ payload: { body?: string } }>>`
    select payload from opengeni_private.native_push_deliveries
    where auth_session_id = ${owner.authSessionId}
    order by created_at`;
  return rows.map((row) => row.payload.body);
}

describe("2024 one phone push per approval", () => {
  test("is a rolling migration that replaces the trigger in place and keeps its guard", async () => {
    if (!client) return;
    const source = await Bun.file(new URL(`../drizzle/${MIGRATION}`, import.meta.url)).text();
    expect(source).toStartWith("-- deployment-mode: rolling");
    expect(source).not.toMatch(/\bDROP\s+(TABLE|COLUMN|FUNCTION|INDEX)\b/i);
    expect(source).not.toMatch(/CREATE\s+FUNCTION/i);
    const [routine] = await owned!.admin<Array<{ source: string }>>`
      select p.prosrc as source from pg_proc p
      where p.oid = 'opengeni_private.enqueue_native_push_for_session_event_v1()'::regprocedure`;
    expect(routine!.source.startsWith(OWNER_TRIGGER_GUARD_PREFIX)).toBe(true);
  });

  test("a pause raised again for the same approvals alerts once", async () => {
    if (!client) return;
    const owner = await person("again");
    const current = await turn(owner);
    await pause(owner, [approval("call_a"), approval("call_b")], current);
    expect(await bodies(owner)).toEqual(["Needs your approval: Send message (Messages)"]);
    // A resumed or retried attempt pauses again for the same calls.
    await pause(owner, [approval("call_a"), approval("call_b")], current);
    // One was decided; the turn re-freezes for the other, without display.
    await pause(owner, [{ id: "call_b", name: "send_message", arguments: "{}" }], current);
    expect(await bodies(owner)).toHaveLength(1);
  });

  test("a pause for a new approval alerts, and a server's question still does", async () => {
    if (!client) return;
    const owner = await person("new");
    const current = await turn(owner);
    await pause(owner, [approval("call_c")], current);
    // The new pause names its new approval, not the one already pushed.
    await pause(
      owner,
      [
        approval("call_c"),
        approval("call_d", {
          display: { toolName: "send_message", title: "Send reminder", serverName: "Messages" },
        }),
      ],
      current,
    );
    await pause(
      owner,
      [
        approval("call_d", {
          elicitation: {
            server: "Messages",
            round: 1,
            requests: [
              {
                id: "confirm",
                message: "Send it to Design team?",
                requestedSchema: { type: "object", properties: {} },
              },
            ],
          },
        }),
      ],
      current,
    );
    expect(await bodies(owner)).toEqual([
      "Needs your approval: Send message (Messages)",
      "Needs your approval: Send reminder (Messages)",
      "Messages asks: Send it to Design team?",
    ]);
  });

  test("a server's question in a pause with a new approval is what the push says", async () => {
    if (!client) return;
    const owner = await person("asks");
    const current = await turn(owner);
    await pause(owner, [approval("call_q")], current);
    // One pause: a server's question about the call already pushed, and a new
    // approval. The push asks the question, as the app does.
    await pause(
      owner,
      [
        approval("call_r", {
          display: { toolName: "send_message", title: "Send reminder", serverName: "Messages" },
        }),
        approval("call_q", {
          elicitation: {
            server: "Messages",
            round: 1,
            requests: [
              {
                id: "confirm",
                message: "Send it to Design team?",
                requestedSchema: { type: "object", properties: {} },
              },
            ],
          },
        }),
      ],
      current,
    );
    expect(await bodies(owner)).toEqual([
      "Needs your approval: Send message (Messages)",
      "Messages asks: Send it to Design team?",
    ]);
  });

  test("a pause with no turn always alerts", async () => {
    if (!client) return;
    const owner = await person("turnless");
    await pause(owner, [approval("call_e")]);
    await pause(owner, [approval("call_e")]);
    expect(await bodies(owner)).toEqual([
      "Needs your approval: Send message (Messages)",
      "Needs your approval: Send message (Messages)",
    ]);
  });

  test("a later turn's approval alerts even when the provider reuses the call id", async () => {
    if (!client) return;
    const owner = await person("reused");
    // Some providers number calls per response (functions.send_message:0).
    const first = await turn(owner);
    const second = await turn(owner);
    await pause(owner, [approval("functions.send_message:0")], first);
    await pause(owner, [approval("functions.send_message:0")], first);
    await pause(owner, [approval("functions.send_message:0")], second);
    expect(await bodies(owner)).toEqual([
      "Needs your approval: Send message (Messages)",
      "Needs your approval: Send message (Messages)",
    ]);
  });
});
