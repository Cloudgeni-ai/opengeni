import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  appendSessionEvents,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createOrganizationWebhook,
  createSession,
  createWorkspaceWebhook,
  initializeSessionStartAtomically,
  type AppendEventInput,
  type DbClient,
} from "../src/index";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";

// 1712: webhook `session.notification.posted` names the person a notice to
// "the person the chat works for" reaches, resolved as the native inbox
// resolves it (1553), on both the workspace and the organization lane.

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const NOTIFICATION_TYPES = ["session.notification.posted", "session.notification.withdrawn"];

setDefaultTimeout(180_000);

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("notification-webhook-recipient");
  if (!owned) {
    if (requireRealDatabase)
      throw new Error("notification webhook recipient PostgreSQL fixture is unavailable");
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
const admin = () => owned!.admin;

function rowsOf<T>(result: unknown): T[] {
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
}

type Scope = { accountId: string; workspaceId: string; ownerSubjectId: string };
type WebhookPayload = {
  lane: string;
  turnId: string | null;
  data: Record<string, unknown>;
};

/** A workspace with both a workspace and an organization notification webhook. */
async function workspaceWithWebhooks(ownerSubjectId: string): Promise<Scope> {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(db(), {
    accountExternalSource: "migration-1712",
    accountExternalId: `account:${suffix}`,
    accountName: "Notification recipients",
    workspaceExternalSource: "migration-1712",
    workspaceExternalId: `workspace:${suffix}`,
    workspaceName: "Notification recipients",
    subjectId: ownerSubjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const scope = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    ownerSubjectId,
  };
  await createWorkspaceWebhook(db(), {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    url: "https://example.test/workspace-hooks",
    secretEncrypted: "encrypted",
    eventTypes: NOTIFICATION_TYPES,
    enabled: true,
    description: null,
    createdBySubjectId: ownerSubjectId,
  });
  await createOrganizationWebhook(db(), {
    accountId: scope.accountId,
    url: "https://example.test/organization-hooks",
    secretEncrypted: "encrypted",
    eventTypes: NOTIFICATION_TYPES,
    enabled: true,
    description: null,
    workspaceFilter: null,
    createdBySubjectId: ownerSubjectId,
  });
  return scope;
}

async function addMember(scope: Scope, subjectId: string, label: string | null) {
  await admin()`
    insert into workspace_memberships (account_id, workspace_id, subject_id, subject_label, role)
    values (${scope.accountId}::uuid, ${scope.workspaceId}::uuid, ${subjectId}, ${label}, 'member')`;
}

async function setMemberLabel(scope: Scope, subjectId: string, label: string | null) {
  await admin()`
    update workspace_memberships set subject_label = ${label}
    where workspace_id = ${scope.workspaceId}::uuid and subject_id = ${subjectId}`;
}

async function addAccountUser(subjectId: string, name: string, email: string) {
  await admin()`
    insert into auth_users (id, name, email) values (${subjectId.slice("user:".length)}, ${name}, ${email})`;
}

/** A chat owned by the scope's owner, with its first turn claimed. */
async function chatWithTurn(scope: Scope, initiatingHuman: string | null) {
  const session = await createSession(db(), {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    initialMessage: "first message",
    resources: [],
    tools: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: scope.ownerSubjectId },
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(db(), {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    sessionId: session.id,
    clientEventId: `initial:${session.id}`,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
    goal: null,
  });
  const claimed = await claimSessionWorkForAttempt(db(), scope.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    dispatchId: `dispatch-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("turn was not claimed");
  // The person this turn works for (a member's message, an embedded user's
  // request, or none: a key or an automation). It is fixed once a turn is
  // accepted, so the fixture sets it with triggers off.
  await admin().begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      update session_turns set initiating_human_subject_id = ${initiatingHuman}
      where id = ${claimed.turn.id}::uuid`;
  });
  return { sessionId: session.id, turnId: claimed.turn.id };
}

async function post(
  scope: Scope,
  sessionId: string,
  turnId: string | null,
  payload: Record<string, unknown>,
  type: AppendEventInput["type"] = "session.notification.posted",
) {
  const [event] = await appendSessionEvents(db(), scope.workspaceId, sessionId, [
    { type, payload, ...(turnId ? { turnId } : {}) },
  ]);
  return event!.id;
}

/** The event's webhook payload on each lane, which must agree. */
async function delivered(eventId: string): Promise<WebhookPayload> {
  const workspace = rowsOf<{ payload: WebhookPayload }>(
    await admin()`select payload from workspace_webhook_deliveries where event_id = ${eventId}::uuid`,
  );
  const organization = rowsOf<{ payload: WebhookPayload }>(
    await admin()`select payload from organization_webhook_deliveries
      where payload->>'id' = ${eventId}`,
  );
  expect(workspace).toHaveLength(1);
  expect(organization).toHaveLength(1);
  expect(workspace[0]!.payload.lane).toBe("workspace");
  expect(organization[0]!.payload.lane).toBe("organization");
  expect(organization[0]!.payload.data).toEqual(workspace[0]!.payload.data);
  return workspace[0]!.payload;
}

async function inboxRecipients(sessionId: string, key: string): Promise<string[]> {
  return rowsOf<{ recipient_subject_id: string }>(
    await admin()`select recipient_subject_id from opengeni_private.inbox_items
      where session_id = ${sessionId}::uuid and kind = 'notification' and source_key = ${key}
      order by recipient_subject_id`,
  ).map((row) => row.recipient_subject_id);
}

const notice = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  title: "Report ready",
  body: "The weekly report is ready.",
  urgency: "normal",
  replaced: false,
  ...extra,
});

describe("1712 notification webhook recipient", () => {
  test("a notice outside a turn names the chat's owner, labelled from their account", async () => {
    if (!client) return;
    const owner = `user:${crypto.randomUUID()}`;
    const scope = await workspaceWithWebhooks(owner);
    await setMemberLabel(scope, owner, null);
    await addAccountUser(owner, "Olive Owner", "olive@example.test");
    const { sessionId } = await chatWithTurn(scope, owner);

    const eventId = await post(scope, sessionId, null, notice("outside-turn"));
    const payload = await delivered(eventId);
    expect(payload.turnId).toBeNull();
    expect(payload.data).toMatchObject({
      key: "outside-turn",
      recipientSubjectId: owner,
      sender: { subjectId: owner, label: "Olive Owner" },
    });
    // The native inbox routes it to the same person, as before.
    expect(await inboxRecipients(sessionId, "outside-turn")).toEqual([owner]);
  });

  test("a turn's notice names the member who started the turn, not the chat's owner", async () => {
    if (!client) return;
    const owner = `user:${crypto.randomUUID()}`;
    const member = `user:${crypto.randomUUID()}`;
    const scope = await workspaceWithWebhooks(owner);
    await addMember(scope, member, "Mona Member");
    await addAccountUser(member, "Account name is not used", "mona@example.test");
    const { sessionId, turnId } = await chatWithTurn(scope, member);

    const eventId = await post(scope, sessionId, turnId, notice("member-turn"));
    const payload = await delivered(eventId);
    expect(payload.turnId).toBe(turnId);
    expect(payload.data).toMatchObject({
      recipientSubjectId: member,
      sender: { subjectId: member, label: "Mona Member" },
    });
    expect(await inboxRecipients(sessionId, "member-turn")).toEqual([member]);
  });

  test("a turn that works for no person names nobody, even on an owned chat", async () => {
    if (!client) return;
    const owner = `user:${crypto.randomUUID()}`;
    const scope = await workspaceWithWebhooks(owner);
    const { sessionId, turnId } = await chatWithTurn(scope, null);

    const eventId = await post(scope, sessionId, turnId, notice("ownerless-turn"));
    const payload = await delivered(eventId);
    expect(payload.data).not.toHaveProperty("recipientSubjectId");
    expect(payload.data).not.toHaveProperty("sender");
    expect(payload.data).toMatchObject({ key: "ownerless-turn", title: "Report ready" });
    expect(await inboxRecipients(sessionId, "ownerless-turn")).toEqual([]);
  });

  test("a notice recorded as undelivered keeps naming nobody", async () => {
    if (!client) return;
    const owner = `user:${crypto.randomUUID()}`;
    const scope = await workspaceWithWebhooks(owner);
    const { sessionId, turnId } = await chatWithTurn(scope, null);

    const eventId = await post(
      scope,
      sessionId,
      turnId,
      notice("undelivered", { undeliveredReason: "no_human_recipient" }),
    );
    const payload = await delivered(eventId);
    expect(payload.data.undeliveredReason).toBe("no_human_recipient");
    expect(payload.data).not.toHaveProperty("recipientSubjectId");
    expect(payload.data).not.toHaveProperty("sender");
  });

  test("an embedded user's turn names that external user", async () => {
    if (!client) return;
    const embedded = `external_user:${crypto.randomUUID()}`;
    const scope = await workspaceWithWebhooks(embedded);
    await setMemberLabel(scope, embedded, null);
    const { sessionId, turnId } = await chatWithTurn(scope, embedded);

    const eventId = await post(scope, sessionId, turnId, notice("embedded"));
    const payload = await delivered(eventId);
    expect(payload.data).toMatchObject({
      recipientSubjectId: embedded,
      // No member label and no Opengeni account: the default label.
      sender: { subjectId: embedded, label: "A teammate" },
    });
    expect(await inboxRecipients(sessionId, "embedded")).toEqual([embedded]);
  });

  test("an update by key names the same person each time", async () => {
    if (!client) return;
    const owner = `user:${crypto.randomUUID()}`;
    const scope = await workspaceWithWebhooks(owner);
    await setMemberLabel(scope, owner, "Oscar Owner");
    const { sessionId, turnId } = await chatWithTurn(scope, owner);

    const first = await delivered(await post(scope, sessionId, turnId, notice("progress")));
    const second = await delivered(
      await post(
        scope,
        sessionId,
        turnId,
        notice("progress", { title: "Report updated", replaced: true }),
      ),
    );
    for (const payload of [first, second]) {
      expect(payload.data).toMatchObject({
        key: "progress",
        recipientSubjectId: owner,
        sender: { subjectId: owner, label: "Oscar Owner" },
      });
    }
    expect(second.data).toMatchObject({ title: "Report updated", replaced: true });
    expect(await inboxRecipients(sessionId, "progress")).toEqual([owner]);
  });

  test("a notice to another member keeps its explicit recipient and sender", async () => {
    if (!client) return;
    const owner = `user:${crypto.randomUUID()}`;
    const member = `user:${crypto.randomUUID()}`;
    const scope = await workspaceWithWebhooks(owner);
    await addMember(scope, member, "Mona Member");
    const { sessionId, turnId } = await chatWithTurn(scope, owner);

    const eventId = await post(
      scope,
      sessionId,
      turnId,
      notice("colleague", {
        recipientSubjectId: member,
        sender: { subjectId: owner, label: "As the tool labelled the sender" },
      }),
    );
    const payload = await delivered(eventId);
    expect(payload.data).toMatchObject({
      recipientSubjectId: member,
      sender: { subjectId: owner, label: "As the tool labelled the sender" },
    });
  });

  test("a targeted withdrawal keeps its recipient; a broadcast one names nobody", async () => {
    if (!client) return;
    const owner = `user:${crypto.randomUUID()}`;
    const member = `user:${crypto.randomUUID()}`;
    const scope = await workspaceWithWebhooks(owner);
    await addMember(scope, member, "Mona Member");
    const { sessionId, turnId } = await chatWithTurn(scope, owner);
    await post(scope, sessionId, turnId, notice("withdrawn-all"));

    const targeted = await delivered(
      await post(
        scope,
        sessionId,
        turnId,
        { key: "withdrawn-one", recipientSubjectId: member },
        "session.notification.withdrawn",
      ),
    );
    // 2029: a withdrawal also names the origin of what it withdrew.
    expect(targeted.data).toEqual({
      key: "withdrawn-one",
      recipientSubjectId: member,
      origin: { kind: "agent" },
    });

    // No recipient withdraws every copy of the key in the chat: the turn's
    // person is not added to it.
    const broadcast = await delivered(
      await post(
        scope,
        sessionId,
        turnId,
        { key: "withdrawn-all" },
        "session.notification.withdrawn",
      ),
    );
    expect(broadcast.data).toEqual({ key: "withdrawn-all", origin: { kind: "agent" } });
    const statuses = rowsOf<{ status: string }>(
      await admin()`select status from opengeni_private.inbox_items
        where session_id = ${sessionId}::uuid and source_key = 'withdrawn-all'`,
    );
    expect(statuses.map((row) => row.status)).toEqual(["withdrawn"]);
  });
});
