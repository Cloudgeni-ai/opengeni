import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  connect as connectHttp2,
  createServer as createHttp2Server,
  type ClientHttp2Session,
  type Http2Server,
} from "node:http2";
import type { AddressInfo } from "node:net";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getSessionTurn,
  listPauseApprovals,
  prepareConnectorActionApproval,
  registerNativePushDevice,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
} from "@opengeni/db";
import {
  ensureCanonicalHumanIdentityForAuthUser,
  getCanonicalHumanExactLoginBindingForAuthUser,
  getCanonicalHumanIdentityProjection,
  synchronizeCanonicalHumanLoginBindings,
} from "@opengeni/db/canonical-human-identities";
import { migrate } from "@opengeni/db/migrate";
import { provisionRoles } from "@opengeni/db/provision-roles";
import { createApnsSender, drainNativePushDeliveries } from "../src/native-push-dispatch";

// A turn that pauses for approval, the push its event queues, and what Apple's
// push service is sent for it, against a local stand-in for that service.
setDefaultTimeout(60_000);

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let apns: Http2Server;
let connection: ClientHttp2Session | null = null;
type Push = { headers: Record<string, unknown>; body: { aps: Record<string, unknown>; body: any } };
const pushes: Push[] = [];

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("native-push-approve");
  if (!owned) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  await migrate(owned.ownerUrl);
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword, rlsStrategy: "force" });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 4, rlsStrategy: "force" });
  apns = createHttp2Server();
  apns.on("stream", (stream, headers) => {
    let text = "";
    stream.on("data", (chunk) => (text += String(chunk)));
    stream.on("end", () => {
      pushes.push({ headers: { ...headers }, body: JSON.parse(text) });
      stream.respond({ ":status": 200 });
      stream.end();
    });
  });
  await new Promise<void>((resolve) => apns.listen(0, "127.0.0.1", resolve));
}, 900_000);

afterAll(async () => {
  connection?.destroy();
  apns?.close();
  await client?.close();
  await owned?.release();
}, 60_000);

const db = () => client!.db;

/** Someone signed in to the iPhone app, whose turn is running. */
async function runningTurn(settings: Record<string, unknown> = {}) {
  const sql = owned!.admin;
  const userId = crypto.randomUUID();
  const subjectId = `user:${userId}`;
  await sql`
    insert into auth_users (id, name, email, email_verified)
    values (${userId}, 'Mia', ${`push-${userId}@example.test`}, true)`;
  await sql`
    insert into auth_identities (id, user_id, account_id, provider_id, created_at, updated_at)
    values (${crypto.randomUUID()}, ${userId}, ${userId}, 'credential', now(), now())`;
  await ensureCanonicalHumanIdentityForAuthUser(db(), userId);
  await synchronizeCanonicalHumanLoginBindings(db(), userId);
  const { activeIdentity } = await getCanonicalHumanIdentityProjection(db(), userId);
  const binding = await getCanonicalHumanExactLoginBindingForAuthUser(db(), {
    authUserId: userId,
    providerId: "credential",
  });
  const authSessionId = crypto.randomUUID();
  await sql`
    insert into auth_sessions (
      id, user_id, token, expires_at, user_agent,
      identity_id, identity_revision, auth_revision, login_binding_id, login_binding_revision
    ) values (
      ${authSessionId}, ${userId}, ${crypto.randomUUID()}, now() + interval '7 days',
      'OpenGeni app (iOS)', ${activeIdentity.id}, ${activeIdentity.identityRevision},
      ${activeIdentity.authRevision}, ${binding.id}, ${binding.revision}
    )`;
  const access = await bootstrapWorkspace(db(), {
    accountExternalSource: "native-push-approve",
    accountExternalId: `account:${userId}`,
    accountName: "Push",
    workspaceExternalSource: "native-push-approve",
    workspaceExternalId: `workspace:${userId}`,
    workspaceName: "Push",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  if (Object.keys(settings).length > 0)
    await sql`update workspaces set settings = settings || ${sql.json(settings as never)} where id = ${scope.workspaceId}`;
  const session = await createSession(db(), {
    ...scope,
    subjectId,
    createdBy: { kind: "subject", subjectId },
    initialMessage: "",
    resources: [],
    tools: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "low",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await registerNativePushDevice(db(), {
    authSessionId,
    platform: "ios",
    appId: "ai.opengeni.app",
    environment: "development",
    token: "f".repeat(64),
    rules: ["needs_input"],
  });
  await withWorkspaceSubjectSessionActivityRls(db(), scope.workspaceId, subjectId, (tx) =>
    submitHumanPromptInTransaction(tx, {
      ...scope,
      sessionId: session.id,
      subjectId,
      actor: { type: "human", subjectId },
      operationKey: crypto.randomUUID(),
      delivery: "send",
      text: "Do it",
      resources: [],
      model: "test-model",
      reasoningEffort: "low",
      reasoningEffortFallback: "low",
      source: "user",
    }),
  );
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(db(), scope.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`claim failed: ${claimed.action}`);
  const turn = (await getSessionTurn(db(), scope.workspaceId, claimed.turn.id))!;
  return { scope, subjectId, sessionId: session.id, turn, attemptId, claimed };
}

type Call = {
  toolName: string;
  arguments: Record<string, unknown>;
  reviewContext?: Record<string, unknown>;
  /** Held without a saved review, as another kind of approval is. */
  noReview?: boolean;
};

/** Pauses a turn for these calls and returns the one push the phone is sent. */
async function pushFor(calls: Call[], settings?: Record<string, unknown>) {
  const { scope, subjectId, sessionId, turn, attemptId, claimed } = await runningTurn(settings);
  const approvals: Array<{ id: string; name: string }> = [];
  for (const { noReview, reviewContext, ...call } of calls) {
    const id = crypto.randomUUID();
    approvals.push({ id, name: `connector__${call.toolName}` });
    if (noReview) continue;
    await prepareConnectorActionApproval(
      db(),
      {
        ...scope,
        sessionId,
        turnId: turn.id,
        attemptId,
        executionGeneration: claimed.turn.executionGeneration,
        initiator: turn.initiator,
      },
      {
        approvalId: id,
        serverId: "connector",
        connectionId: "session-mcp:connector:synthetic",
        approvalMode: "session_mcp",
        defaultDecision: "ask",
        reviewContext: { kind: "generic", title: "Run", server: GMAIL, ...reviewContext },
        ...call,
      } as never,
    );
  }
  const settled = await applySessionTurnSettlement(db(), scope.workspaceId, {
    sessionId,
    turnId: turn.id,
    triggerEventId: turn.triggerEventId,
    attemptId,
    turnStatus: "requires_action",
    sessionStatus: "requires_action",
    activeTurnId: turn.id,
    runState: { serializedRunState: "{}", pendingApprovals: approvals, humanInputRequests: [] },
    events: [{ type: "session.requiresAction", payload: { approvals } }],
  });
  expect(settled.action).toBe("settled");
  pushes.length = 0;
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const send = createApnsSender({
    keyId: "KEY",
    teamId: "TEAM",
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    connect: () =>
      (connection = connectHttp2(`http://127.0.0.1:${(apns.address() as AddressInfo).port}`)),
  });
  await drainNativePushDeliveries({
    db: db(),
    settings: testSettings(),
    senders: { ios: send },
  });
  connection?.destroy();
  expect(pushes).toHaveLength(1);
  const push = pushes[0]!;
  // Whatever it offers, it alerts as before and its tap opens this session.
  expect(push.headers).toMatchObject({
    ":path": `/3/device/${"f".repeat(64)}`,
    "apns-push-type": "alert",
    "apns-priority": "10",
    "apns-topic": "ai.opengeni.app",
  });
  expect(push.body.aps).toMatchObject({ sound: "default", "interruption-level": "active" });
  expect((push.body.aps.alert as { body: string }).body).toContain("Needs your approval");
  expect(push.body.body).toMatchObject({ sessionId, workspaceId: scope.workspaceId });
  return { push, scope, subjectId, sessionId, approvals };
}

const category = async (calls: Call[], settings?: Record<string, unknown>) =>
  (await pushFor(calls, settings)).push.body.aps.category;

const GMAIL = "https://gmailmcp.googleapis.com";
const label: Call = { toolName: "create_label", arguments: { name: "Receipts" } };
const email = { to: ["anna@example.test"], subject: "Friday", body: "See you Friday." };
/** Names nobody yet, so only its card's editing can hold it back. */
const draft: Call = {
  toolName: "create_draft",
  arguments: { subject: "Friday", body: "See you Friday." },
  reviewContext: {
    kind: "gmail",
    email: {
      from: "mia@example.test",
      to: "",
      cc: "",
      bcc: "",
      subject: "Friday",
      textBody: "See you Friday.",
      htmlBody: "",
      contentSha256: "0".repeat(64),
      attachments: [],
    },
  },
};

test("an action that reaches nobody can still be approved on the lock screen", async () => {
  if (!client) return;
  expect(await category([label])).toBe("og.approval");
  expect(await category([label, { ...label, arguments: { name: "Travel" } }])).toBe("og.approval");
});

test("an action that reaches people offers no Approve, alone or beside another", async () => {
  if (!client) return;
  const send: Call = { toolName: "send_email", arguments: email };
  expect(await category([send])).toBeUndefined();
  expect(await category([label, send])).toBeUndefined();
});

test("an action that isn't known to be harmless offers no Approve", async () => {
  if (!client) return;
  const save: Call = { toolName: "save_issue", arguments: { title: "Fix login", team: "Web" } };
  expect(await category([save])).toBeUndefined();
  expect(await category([label, save])).toBeUndefined();
});

test("a known tool's name on another server, or on none, offers no Approve", async () => {
  if (!client) return;
  for (const server of ["https://mail.example.com", undefined]) {
    const same: Call = { ...label, reviewContext: { server } };
    expect(await category([same])).toBeUndefined();
    expect(await category([label, same])).toBeUndefined();
  }
});

test("an email that can be changed on its card offers no Approve", async () => {
  if (!client) return;
  expect(await category([draft], { decisionCardsEnabled: true })).toBeUndefined();
  // Without decision cards it can't be changed, and a draft reaches nobody.
  expect(await category([draft])).toBe("og.approval");
});

test("an approval nothing is known about offers no Approve", async () => {
  if (!client) return;
  expect(await category([{ ...label, noReview: true }])).toBeUndefined();
});

test("a pause's approvals are read from its own event only", async () => {
  if (!client) return;
  const { push, scope, subjectId, sessionId, approvals } = await pushFor([label]);
  const [event] = await owned!.admin<Array<{ sequence: number }>>`
    select sequence from session_events
    where session_id = ${sessionId} and type = 'session.requiresAction'`;
  const pause = { workspaceId: scope.workspaceId, sessionId, sequence: Number(event!.sequence) };
  expect(push.body.aps.category).toBe("og.approval");
  expect(await listPauseApprovals(db(), { ...pause, subjectId })).toEqual({
    accountId: scope.accountId,
    approvalIds: approvals.map(({ id }) => id),
  });
  expect(await listPauseApprovals(db(), { ...pause, subjectId, sequence: 1 })).toBeNull();
});
