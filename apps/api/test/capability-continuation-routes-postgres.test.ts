import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  connectionCardNotice,
  FIKEN_CREDENTIAL_LABEL,
  FIKEN_CREDENTIAL_ROLE,
  FIKEN_PROVIDER_DOMAIN,
  FIRST_PARTY_MCP_TOOL_NAMES,
  signDelegatedAccessToken,
  type Permission,
  type Session,
} from "@opengeni/contracts";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import {
  appendSessionEvents,
  appendSessionEventsForTurnAttempt,
  appendSessionEventsIfLatestAuthCard,
  applySessionTurnSettlement,
  claimSessionWorkForAttempt,
  createConnection,
  createDb,
  installApiIntegration,
  createOrganizationApiKey,
  encryptEnvironmentValue,
  latestCapabilityAuthNotice,
  listSessionSystemUpdatesForTurn,
  peekSessionWork,
  reconcileAttachedBrowserInventory,
} from "@opengeni/db";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createApp } from "../src/app";

// After a person finishes setup from the agent's capability card, the client
// asks the chat to continue. Through the real HTTP app and PostgreSQL in the
// production posture: who may ask, when the capability counts as usable in
// the chat, the wake, and at most one continuation per card.
setDefaultTimeout(120_000);
const SECRET = "capability-continuation-api-secret";
const ENCRYPTION_KEY = randomBytes(32).toString("base64");
let shared: RestrictedRuntimeTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("capability-continuation-api");
  if (!acquired) throw new Error("Capability continuation API tests require PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

class WorkflowRecorder implements SessionWorkflowClient {
  calls: string[] = [];
  async signalUserMessage(): Promise<void> {
    this.calls.push("signalUserMessage");
  }
  async wakeSessionWorkflow(): Promise<void> {
    this.calls.push("wakeSessionWorkflow");
  }
  async requestSessionWorkflowWakeDispatch(): Promise<void> {
    this.calls.push("requestSessionWorkflowWakeDispatch");
  }
  async signalApprovalDecision(): Promise<void> {
    this.calls.push("signalApprovalDecision");
  }
  async signalSessionControl(): Promise<void> {
    this.calls.push("signalSessionControl");
  }
  async syncScheduledTask(): Promise<void> {}
  async deleteScheduledTaskSchedule(): Promise<void> {}
  async triggerScheduledTask(): Promise<void> {}
}

const PERMISSIONS: Permission[] = [
  "workspace:read",
  "sessions:read",
  "sessions:create",
  "sessions:control",
];

const FIKEN_TOOLS = FIRST_PARTY_MCP_TOOL_NAMES.filter((name) => name.startsWith("fiken_"));

async function fixture(settings: { decisionCardsEnabled?: boolean } = {}) {
  const [account] = await shared.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('Capability continuation API') returning id`;
  const accountId = account!.id;
  const [workspace] = await shared.admin<{ id: string }[]>`
    insert into workspaces (account_id, name, settings)
    values (${accountId}, 'Capability continuation API', ${shared.admin.json(settings)})
    returning id`;
  const workspaceId = workspace!.id;
  await shared.admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspaceId}, ${accountId})`;
  const token = `ogk_${crypto.randomUUID()}`;
  await createOrganizationApiKey(client.db, {
    accountId,
    name: "Capability continuation host",
    prefix: "test",
    keyHash: createHash("sha256").update(token).digest("hex"),
    permissions: PERMISSIONS,
  });
  const workflow = new WorkflowRecorder();
  const app = createApp({
    settings: testSettings({
      databaseUrl: shared.appUrl,
      productAccessMode: "managed",
      delegationSecret: SECRET,
      sandboxBackend: "none",
      environmentsEncryptionKey: ENCRYPTION_KEY,
      // Microsoft sign-in configured, so reviewed Microsoft integrations are connectable.
      integrationsEnabled: true,
      integrationsStateSecret: "capability-continuation-integrations-state",
      integrationsOauthClientsJson: JSON.stringify({
        "https://login.microsoftonline.com/common/v2.0": {
          clientId: "microsoft-client",
          clientSecret: "microsoft-secret",
          tokenEndpointAuthMethod: "client_secret_post",
        },
      }),
    }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: workflow,
    objectStorage: null,
    githubStateSecret: "capability-continuation-test",
    documentIndexer: { indexDocument: async () => undefined },
    getDocumentServices: () => {
      throw new Error("unused");
    },
    resumeBoxById: async () => {
      throw new Error("unused");
    },
  } as unknown as ApiRouteDeps);
  return {
    accountId,
    workspaceId,
    workflow,
    app,
    host: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

function sessionsPath(f: Fixture, suffix = "") {
  return `/v1/workspaces/${f.workspaceId}/sessions${suffix}`;
}

async function agentBearer(f: Fixture, sessionId: string) {
  const token = await signDelegatedAccessToken(SECRET, {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    subjectId: "user:capability-continuation:agent",
    subjectLabel: "agent",
    principalKind: "agent_attempt",
    permissions: PERMISSIONS,
    sessionId,
    turnId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    executionGeneration: 1,
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

async function claim(f: Fixture, sessionId: string) {
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, f.workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `dispatch-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`turn was not claimed: ${claimed.action}`);
  return { turn: claimed.turn, attemptId };
}

async function settle(
  f: Fixture,
  sessionId: string,
  claimed: Awaited<ReturnType<typeof claim>>,
  started: boolean,
) {
  const settled = await applySessionTurnSettlement(client.db, f.workspaceId, {
    sessionId,
    turnId: claimed.turn.id,
    triggerEventId: claimed.turn.triggerEventId,
    attemptId: claimed.attemptId,
    turnStatus: started ? "running" : "completed",
    sessionStatus: started ? "running" : "idle",
    activeTurnId: started ? claimed.turn.id : null,
    events: started
      ? [{ type: "turn.started", payload: { turnId: claimed.turn.id } }]
      : [{ type: "turn.completed", payload: { reason: "test" } }],
  });
  expect(settled.action).toBe("settled");
}

const FIKEN_CARD = {
  providerDomain: FIKEN_PROVIDER_DOMAIN,
  capability: {
    id: "api:fiken",
    name: "Fiken",
    kind: "api",
    source: "built_in",
    action: "connect",
    rationale: "Sending the invoice needs Fiken.",
    requiredVariables: [],
  },
};

/**
 * The agent asks for a capability (Fiken by default) with a connect card and
 * ends its turn. With `notice`, the card also marks the chat as waiting on the
 * person, as a live card does.
 */
async function idleSessionWithFikenCard(
  f: Fixture,
  card: typeof FIKEN_CARD = FIKEN_CARD,
  options: { notice?: boolean } = {},
) {
  const created = await f.app.request(sessionsPath(f), {
    method: "POST",
    headers: f.host,
    body: JSON.stringify({ initialMessage: "send the invoice", model: "scripted-model" }),
  });
  expect(created.status, await created.clone().text()).toBe(202);
  const session = (await created.json()) as Session;
  const first = await claim(f, session.id);
  await settle(f, session.id, first, true);
  await appendSessionEventsForTurnAttempt(
    client.db,
    f.workspaceId,
    session.id,
    first.turn.id,
    first.turn.executionGeneration,
    first.attemptId,
    [
      {
        type: "tool.auth_needed",
        payload: {
          serverId: "opengeni",
          toolName: "capability_authorization_request",
          providerDomain: card.providerDomain,
          reason: "missing_connection",
          capability: card.capability,
        },
      },
      ...(options.notice
        ? [
            {
              type: "session.notification.posted" as const,
              payload: connectionCardNotice({
                providerDomain: card.providerDomain,
                reason: "missing_connection",
                capability: card.capability,
              })!,
            },
          ]
        : []),
    ],
  );
  await settle(f, session.id, first, false);
  return { ...session, cardTurnId: first.turn.id };
}

async function continueAfterSetup(
  f: Fixture,
  sessionId: string,
  capabilityId: string,
  headers: Record<string, string> = f.host,
  extra: { alreadyDone?: true } = {},
) {
  return await f.app.request(sessionsPath(f, `/${sessionId}/capability-continuations`), {
    method: "POST",
    headers,
    body: JSON.stringify({ capabilityId, ...extra }),
  });
}

async function connectFiken(f: Fixture) {
  await createConnection(client.db, {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    subjectId: null,
    providerDomain: FIKEN_PROVIDER_DOMAIN,
    kind: "api_key",
    credentialEncrypted: encryptEnvironmentValue(
      Buffer.from(ENCRYPTION_KEY, "base64"),
      JSON.stringify({ headers: { authorization: "Bearer fiken-test" } }),
    ),
    grantedScopes: [],
    expiresAt: null,
    // The verified install route's metadata.
    metadata: {
      credentialRole: FIKEN_CREDENTIAL_ROLE,
      credentialLabel: FIKEN_CREDENTIAL_LABEL,
      companies: [],
      defaultCompanySlug: null,
      verifiedAt: new Date().toISOString(),
    },
    createdBySubjectId: "subject-capability-continuation",
  });
}

/** What the clients' attach step writes: Fiken's tools selected in this chat. */
async function attachFiken(f: Fixture, sessionId: string) {
  const read = await f.app.request(sessionsPath(f, `/${sessionId}`), { headers: f.host });
  const session = (await read.json()) as Session;
  const response = await f.app.request(sessionsPath(f, `/${sessionId}/tool-policy`), {
    method: "PUT",
    headers: f.host,
    body: JSON.stringify({
      mode: "explicit",
      tools: session.tools.filter(
        (tool) => !session.effectiveToolPolicy?.mandatoryIds.includes(tool.id),
      ),
      firstPartyMcpTools: [...new Set([...session.firstPartyMcpTools, ...FIKEN_TOOLS])],
      expectedVersion: session.toolPolicyVersion,
    }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
}

describe("capability continuation API", () => {
  test("continues once after the capability is usable in the chat, and wakes the session", async () => {
    const f = await fixture();
    const session = await idleSessionWithFikenCard(f);
    const wakes = () => f.workflow.calls.filter((call) => call === "wakeSessionWorkflow").length;
    const wakesBefore = wakes();

    // Not connected yet: nothing is sent.
    const early = await continueAfterSetup(f, session.id, "api:fiken");
    expect(early.status, await early.clone().text()).toBe(200);
    expect(await early.json()).toEqual({ outcome: "not_needed", reason: "not_ready" });

    // Connected, but its tools are not in this chat yet.
    await connectFiken(f);
    const unattached = await continueAfterSetup(f, session.id, "api:fiken");
    expect(await unattached.json()).toEqual({ outcome: "not_needed", reason: "not_ready" });
    expect(wakes()).toBe(wakesBefore);

    await attachFiken(f, session.id);
    const queued = await continueAfterSetup(f, session.id, "api:fiken");
    expect(queued.status, await queued.clone().text()).toBe(200);
    const body = (await queued.json()) as { outcome: string; updateId: string };
    expect(body.outcome).toBe("queued");
    expect(wakes()).toBe(wakesBefore + 1);
    expect(await peekSessionWork(client.db, f.workspaceId, session.id)).toEqual({
      kind: "runnable",
    });

    // Another tab or a retry: the same continuation, no second wake.
    const repeated = await continueAfterSetup(f, session.id, "api:fiken");
    expect(await repeated.json()).toEqual({ outcome: "already_queued", updateId: body.updateId });
    expect(wakes()).toBe(wakesBefore + 1);

    const resumed = await claim(f, session.id);
    const delivered = await listSessionSystemUpdatesForTurn(
      client.db,
      f.workspaceId,
      session.id,
      resumed.turn.id,
    );
    expect(delivered.map((update) => [update.id, update.summary])).toEqual([
      [
        body.updateId,
        "The person finished setting up Fiken from your request. Its tools are now available, so continue the request that needed it.",
      ],
    ]);
  });

  for (const decisionCardsEnabled of [true, false])
    test(`after setup on the card, when the person wrote and the agent answered first, the agent ${decisionCardsEnabled ? "goes on with decision cards on" : "stays idle with them off"}`, async () => {
      const f = await fixture({ decisionCardsEnabled });
      const session = await idleSessionWithFikenCard(f, FIKEN_CARD, { notice: true });
      const sent = await f.app.request(sessionsPath(f, `/${session.id}/events`), {
        method: "POST",
        headers: f.host,
        body: JSON.stringify({
          type: "user.message",
          payload: { text: "I'm connecting it now. Go on when it is connected." },
        }),
      });
      expect(sent.status, await sent.clone().text()).toBeLessThan(300);
      const answering = await claim(f, session.id);
      await settle(f, session.id, answering, true);
      await settle(f, session.id, answering, false);
      expect(await peekSessionWork(client.db, f.workspaceId, session.id)).not.toEqual({
        kind: "runnable",
      });

      await connectFiken(f);
      await attachFiken(f, session.id);
      const told = await continueAfterSetup(f, session.id, "api:fiken");
      if (!decisionCardsEnabled) {
        expect(await told.json()).toEqual({ outcome: "not_needed", reason: "later_message" });
        expect(await peekSessionWork(client.db, f.workspaceId, session.id)).not.toEqual({
          kind: "runnable",
        });
        return;
      }
      expect(((await told.json()) as { outcome: string }).outcome).toBe("queued");
      expect(await peekSessionWork(client.db, f.workspaceId, session.id)).toEqual({
        kind: "runnable",
      });
      const again = await continueAfterSetup(f, session.id, "api:fiken");
      expect(((await again.json()) as { outcome: string }).outcome).toBe("already_queued");
    });

  test("cards that report themselves, unknown capabilities and agents send nothing", async () => {
    const f = await fixture();
    const session = await idleSessionWithFikenCard(f);
    const wakesBefore = f.workflow.calls.filter((call) => call === "wakeSessionWorkflow").length;

    const github = await continueAfterSetup(f, session.id, "api:github-app");
    expect(await github.json()).toEqual({ outcome: "not_needed", reason: "not_applicable" });
    const unknown = await continueAfterSetup(f, session.id, "mcp:not-in-the-catalog");
    expect(await unknown.json()).toEqual({ outcome: "not_needed", reason: "not_ready" });

    await connectFiken(f);
    await attachFiken(f, session.id);
    const agent = await continueAfterSetup(
      f,
      session.id,
      "api:fiken",
      await agentBearer(f, session.id),
    );
    expect(agent.status).toBe(403);
    const [pending] = await shared.admin<Array<{ count: string }>>`
      select count(*) from session_system_updates where session_id = ${session.id}`;
    expect(Number(pending!.count)).toBe(0);
    expect(f.workflow.calls.filter((call) => call === "wakeSessionWorkflow")).toHaveLength(
      wakesBefore,
    );
  });

  test("a reviewed integration's card continues once the person's own account is connected", async () => {
    const f = await fixture();
    const session = await idleSessionWithFikenCard(f, {
      providerDomain: "graph.microsoft.com",
      capability: {
        id: "api:integration:microsoft-outlook-mail",
        name: "Outlook Mail",
        kind: "api",
        source: "built_in",
        action: "connect",
        rationale: "Reading your newest emails needs Outlook Mail.",
        requiredVariables: [],
      },
    });
    const capabilityId = "api:integration:microsoft-outlook-mail";
    const subjectId = (session.createdBy as { subjectId: string }).subjectId;

    // Nothing connected yet.
    const early = await continueAfterSetup(f, session.id, capabilityId);
    expect(await early.json()).toEqual({ outcome: "not_needed", reason: "not_ready" });

    // What the card's sign-in leaves behind: the person's own Microsoft
    // account and an instance of the reviewed definition bound to it.
    const connection = await createConnection(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      subjectId,
      providerDomain: "graph.microsoft.com",
      kind: "oauth2",
      credentialEncrypted: encryptEnvironmentValue(
        Buffer.from(ENCRYPTION_KEY, "base64"),
        JSON.stringify({ accessToken: "microsoft-test" }),
      ),
      grantedScopes: [],
      expiresAt: null,
      metadata: {},
      createdBySubjectId: subjectId,
    });
    await installApiIntegration(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      subjectId,
      capabilityId: "api:microsoft-outlook-mail",
      pluginKey: "integration/microsoft-outlook-mail",
      serverId: "outlook_mail_test",
      name: "Outlook Mail",
      description: "Read mail.",
      category: "integrations",
      tags: ["openapi", "microsoft"],
      definitionId: "microsoft-outlook-mail",
      definitionProvenance: "curated",
      providerDomain: "graph.microsoft.com",
      protocol: "openapi",
      baseUrl: "https://graph.microsoft.com/v1.0/",
      sourceUrl: null,
      authScheme: { kind: "oauth2" },
      connectionId: connection.id,
      requiredScopes: [],
      ownership: "subject",
      revision: {
        id: "openapi:222222222222222222222222",
        protocol: "openapi",
        definitionId: "microsoft-outlook-mail",
        contentSha256: "2".repeat(64),
        source: { url: "https://graph.microsoft.com/v1.0/" },
        title: "Outlook Mail",
        tools: [
          {
            id: "list_messages",
            operationKey: "listMessages",
            name: "List messages",
            description: "List messages.",
            inputSchema: { type: "object", properties: {} },
            safety: "read",
            approvalMode: "never",
            deprecated: false,
          },
        ],
        bindings: {
          list_messages: {
            method: "get",
            pathTemplate: "/me/messages",
            serverUrl: "https://graph.microsoft.com/v1.0/",
            parameters: [],
          },
        },
      },
    } as Parameters<typeof installApiIntegration>[1]);

    const listed = async () =>
      (
        (await (
          await f.app.request(`/v1/workspaces/${f.workspaceId}/integrations`, { headers: f.host })
        ).json()) as {
          integrations: Array<{
            definitionId: string;
            connected: boolean;
            connectionId: string | null;
            ownership: string;
          }>;
        }
      ).integrations.find((instance) => instance.definitionId === "microsoft-outlook-mail");

    // An expired or revoked sign-in is not connected: the card reconnects
    // that same account, and the agent is not woken for it.
    await shared.admin`UPDATE connections SET status = 'needs_reauth' WHERE id = ${connection.id}`;
    expect(await listed()).toMatchObject({
      connected: false,
      connectionId: connection.id,
      ownership: "personal",
    });
    const expired = await continueAfterSetup(f, session.id, capabilityId);
    expect(await expired.json()).toEqual({ outcome: "not_needed", reason: "not_ready" });
    await shared.admin`UPDATE connections SET status = 'active' WHERE id = ${connection.id}`;
    expect(await listed()).toMatchObject({ connected: true, ownership: "personal" });

    const queued = await continueAfterSetup(f, session.id, capabilityId);
    expect(queued.status, await queued.clone().text()).toBe(200);
    const body = (await queued.json()) as { outcome: string; updateId: string };
    expect(body.outcome).toBe("queued");
    const resumed = await claim(f, session.id);
    const delivered = await listSessionSystemUpdatesForTurn(
      client.db,
      f.workspaceId,
      session.id,
      resumed.turn.id,
    );
    expect(delivered.map((update) => update.summary)).toEqual([
      "The person finished setting up Outlook Mail from your request. Its tools are now available, so continue the request that needed it.",
    ]);
  });

  test("an account's own card continues once the account holds the access it asked for", async () => {
    const f = await fixture();
    const created = await f.app.request(sessionsPath(f), {
      method: "POST",
      headers: f.host,
      body: JSON.stringify({ initialMessage: "reply to Anna", model: "scripted-model" }),
    });
    expect(created.status, await created.clone().text()).toBe(202);
    const session = (await created.json()) as Session;
    const subjectId = (session.createdBy as { subjectId: string }).subjectId;
    const readonly = "https://www.googleapis.com/auth/gmail.readonly";
    const compose = "https://www.googleapis.com/auth/gmail.compose";
    // The person's own mailbox, connected with read access only.
    const connection = await createConnection(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      subjectId,
      providerDomain: "gmailmcp.googleapis.com",
      kind: "oauth2",
      credentialEncrypted: encryptEnvironmentValue(
        Buffer.from(ENCRYPTION_KEY, "base64"),
        JSON.stringify({ accessToken: "gmail-test" }),
      ),
      grantedScopes: [readonly],
      expiresAt: null,
      metadata: {},
      createdBySubjectId: subjectId,
    });
    const continueAccount = async (connectionId: string) =>
      await f.app.request(sessionsPath(f, `/${session.id}/capability-continuations`), {
        method: "POST",
        headers: f.host,
        body: JSON.stringify({ connectionId }),
      });

    // No card for this account in the chat yet.
    expect(await (await continueAccount(connection.id)).json()).toEqual({
      outcome: "not_needed",
      reason: "no_card",
    });

    // A draft needed compose access: the bridge showed the account's own card.
    const first = await claim(f, session.id);
    await settle(f, session.id, first, true);
    await appendSessionEventsForTurnAttempt(
      client.db,
      f.workspaceId,
      session.id,
      first.turn.id,
      first.turn.executionGeneration,
      first.attemptId,
      [
        {
          type: "tool.auth_needed",
          payload: {
            serverId: "gmail",
            toolName: "create_draft",
            providerDomain: "gmailmcp.googleapis.com",
            connectionId: connection.id,
            reason: "insufficient_scope",
            scopes: [compose],
          },
        },
      ],
    );
    await settle(f, session.id, first, false);
    const wakes = () => f.workflow.calls.filter((call) => call === "wakeSessionWorkflow").length;
    const wakesBefore = wakes();

    // The person unticked the permission on the provider's screen: the next
    // call would only stop again, so nothing is sent.
    const declined = await continueAccount(connection.id);
    expect(declined.status, await declined.clone().text()).toBe(200);
    expect(await declined.json()).toEqual({ outcome: "not_needed", reason: "not_ready" });
    // An inactive account is not ready either.
    await shared.admin`
      UPDATE connections SET status = 'needs_reauth', granted_scopes = jsonb_build_array(${readonly}::text, ${compose}::text)
      WHERE id = ${connection.id}`;
    expect(await (await continueAccount(connection.id)).json()).toEqual({
      outcome: "not_needed",
      reason: "not_ready",
    });
    expect(wakes()).toBe(wakesBefore);

    // Allowed: the agent is woken once and carries on.
    await shared.admin`UPDATE connections SET status = 'active' WHERE id = ${connection.id}`;
    const queued = await continueAccount(connection.id);
    expect(queued.status, await queued.clone().text()).toBe(200);
    const body = (await queued.json()) as { outcome: string; updateId: string };
    expect(body.outcome).toBe("queued");
    expect(wakes()).toBe(wakesBefore + 1);
    expect(await (await continueAccount(connection.id)).json()).toEqual({
      outcome: "already_queued",
      updateId: body.updateId,
    });
    expect(wakes()).toBe(wakesBefore + 1);
    // Another account's id finds no card in this chat.
    expect(await (await continueAccount(crypto.randomUUID())).json()).toEqual({
      outcome: "not_needed",
      reason: "no_card",
    });

    const resumed = await claim(f, session.id);
    const delivered = await listSessionSystemUpdatesForTurn(
      client.db,
      f.workspaceId,
      session.id,
      resumed.turn.id,
    );
    expect(delivered.map((update) => update.summary)).toEqual([
      "The person finished setting up gmailmcp.googleapis.com from your request, so continue the request that needed it.",
    ]);
  });

  test("an account continuation needs the account's own person and a card", async () => {
    const f = await fixture();
    const created = await f.app.request(sessionsPath(f), {
      method: "POST",
      headers: f.host,
      body: JSON.stringify({ initialMessage: "reply to Anna", model: "scripted-model" }),
    });
    expect(created.status, await created.clone().text()).toBe(202);
    const session = (await created.json()) as Session;
    const other = await createConnection(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      subjectId: "user:someone-else",
      providerDomain: "gmailmcp.googleapis.com",
      kind: "oauth2",
      credentialEncrypted: encryptEnvironmentValue(
        Buffer.from(ENCRYPTION_KEY, "base64"),
        JSON.stringify({ accessToken: "gmail-other" }),
      ),
      grantedScopes: [],
      expiresAt: null,
      metadata: {},
      createdBySubjectId: "user:someone-else",
    });
    // A card naming someone else's account, as a shared chat could show.
    const first = await claim(f, session.id);
    await settle(f, session.id, first, true);
    await appendSessionEventsForTurnAttempt(
      client.db,
      f.workspaceId,
      session.id,
      first.turn.id,
      first.turn.executionGeneration,
      first.attemptId,
      [
        {
          type: "tool.auth_needed",
          payload: {
            serverId: "gmail",
            providerDomain: "gmailmcp.googleapis.com",
            connectionId: other.id,
            reason: "expired",
          },
        },
      ],
    );
    await settle(f, session.id, first, false);
    const response = await f.app.request(
      sessionsPath(f, `/${session.id}/capability-continuations`),
      { method: "POST", headers: f.host, body: JSON.stringify({ connectionId: other.id }) },
    );
    expect(await response.json()).toEqual({ outcome: "not_needed", reason: "not_ready" });
    // Both names at once, or neither, are refused.
    const both = await f.app.request(sessionsPath(f, `/${session.id}/capability-continuations`), {
      method: "POST",
      headers: f.host,
      body: JSON.stringify({ capabilityId: "api:fiken", connectionId: other.id }),
    });
    expect(both.status).toBe(400);
  });

  test("a Chrome card stops waiting on the person once their Chrome is linked", async () => {
    const f = await fixture();
    const chromeCard = { id: "api:connected-machine", name: "Connected Machine" };
    // The notice the Chrome card posted when the agent asked for the person's Chrome.
    const notice = connectionCardNotice({
      providerDomain: "opengeni.ai",
      reason: "missing_connection",
      capability: chromeCard,
    })!;
    const machineCard = (purpose?: "chrome") => ({
      type: "tool.auth_needed" as const,
      payload: {
        serverId: "opengeni",
        toolName: "browser_open",
        providerDomain: "",
        reason: "missing_connection",
        capability: { ...chromeCard, kind: "api", action: "connect", rationale: "Connect." },
        ...(purpose ? { purpose } : {}),
      },
    });
    // A chat whose agent posted these machine cards, in order, and the notice.
    const waitingChat = async (cards: Array<ReturnType<typeof machineCard>>) => {
      const created = await f.app.request(sessionsPath(f), {
        method: "POST",
        headers: f.host,
        body: JSON.stringify({ initialMessage: "use my Chrome", model: "scripted-model" }),
      });
      expect(created.status, await created.clone().text()).toBe(202);
      const session = (await created.json()) as Session;
      const wait = await claim(f, session.id);
      await settle(f, session.id, wait, true);
      await appendSessionEventsForTurnAttempt(
        client.db,
        f.workspaceId,
        session.id,
        wait.turn.id,
        wait.turn.executionGeneration,
        wait.attemptId,
        [...cards, { type: "session.notification.posted", payload: notice }],
      );
      await settle(f, session.id, wait, false);
      return session;
    };
    const waitingIn = async (sessionId: string) => {
      const [row] = await shared.admin<Array<{ since: Date | null }>>`
        select awaiting_connection_since as since from sessions where id = ${sessionId}`;
      return row!.since !== null;
    };
    const session = await waitingChat([machineCard("chrome")]);
    // A Chrome card followed by a newer request for a computer: that one
    // still needs the person after Chrome links.
    const computerAfter = await waitingChat([machineCard("chrome"), machineCard()]);
    const waiting = () => waitingIn(session.id);
    expect(await waiting()).toBe(true);
    const wakesBefore = f.workflow.calls.filter((call) => call === "wakeSessionWorkflow").length;

    // No Chrome yet: the card still needs the person.
    const early = await continueAfterSetup(f, session.id, chromeCard.id);
    expect(await early.json()).toEqual({ outcome: "not_needed", reason: "not_applicable" });
    expect(await waiting()).toBe(true);

    // The person's Chrome links up on a workspace computer.
    const enrollment = (await shared.admin.begin(async (tx) => {
      await tx`select
        set_config('opengeni.account_id', ${f.accountId}, true),
        set_config('opengeni.workspace_id', ${f.workspaceId}, true),
        set_config('opengeni.subject_id', 'user:chrome-owner', true)`;
      const [row] = await tx<Array<{ id: string }>>`
        select enrollment_id as id from finalize_scoped_enrollment(
          ${f.accountId}::uuid, ${f.workspaceId}::uuid, 'workspace',
          ${`ed25519:chrome-${crypto.randomUUID()}`}, true, false, 'macos', 'arm64', 'Laptop', false
        )`;
      return row!;
    })) as { id: string };
    await shared.admin`
      update enrollments set connection_instance_id = 'connection-1',
        connection_lease_expires_at = now() + interval '1 hour', workspace_root = '/srv/workspace'
      where id = ${enrollment.id}`;
    await reconcileAttachedBrowserInventory(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      enrollmentId: enrollment.id,
      snapshot: {
        bridgeGeneration: "bridge-1",
        revision: 1,
        devices: [
          {
            id: crypto.randomUUID(),
            name: "Chrome",
            profileLabel: "Work",
            browserName: "Google Chrome",
            browserVersion: "151.0.7922.108",
            extensionVersion: "1.0.0",
            platform: "macos",
            architecture: "arm64",
            connectionGeneration: "extension-1",
            inventoryRevision: 1,
            tabCount: 1,
            capabilities: {
              tabInventory: true,
              debuggerAttachment: true,
              semanticObservation: true,
              screenshots: true,
              liveFrames: true,
              humanInput: true,
              diagnostics: true,
              rawCdp: false,
              linkedComputer: true,
            },
          },
        ],
      },
    });
    const linked = await continueAfterSetup(f, session.id, chromeCard.id);
    expect(linked.status, await linked.clone().text()).toBe(200);
    // Still nothing for the agent: the card continues through its own message.
    expect(await linked.json()).toEqual({ outcome: "not_needed", reason: "not_applicable" });
    expect(await waiting()).toBe(false);
    expect(f.workflow.calls.filter((call) => call === "wakeSessionWorkflow")).toHaveLength(
      wakesBefore,
    );
    expect(await waitingIn(computerAfter.id)).toBe(true);
    const computer = await continueAfterSetup(f, computerAfter.id, chromeCard.id);
    expect(await computer.json()).toEqual({ outcome: "not_needed", reason: "not_applicable" });
    expect(await waitingIn(computerAfter.id)).toBe(true);
  });

  test("a card that finds setup already done settles its own chat's wait, once, for the person it asked", async () => {
    // Setup finished where no card saw it (the system browser after the card
    // closed, another window): the chat still read "Waiting on you" next to a
    // card that said Connected, until something withdrew the card's notice.
    const f = await fixture();
    const waitingIn = async (sessionId: string) => {
      const [row] = await shared.admin<Array<{ since: Date | null }>>`
        select awaiting_connection_since as since from sessions where id = ${sessionId}`;
      return row!.since !== null;
    };
    const wakes = () => f.workflow.calls.filter((call) => call === "wakeSessionWorkflow").length;
    const session = await idleSessionWithFikenCard(f, FIKEN_CARD, { notice: true });
    // The same person's other chat asking for Fiken: its own card settles it.
    const sameAsk = await idleSessionWithFikenCard(f, FIKEN_CARD, { notice: true });
    // A shared chat whose card asked someone else.
    const othersCard = await idleSessionWithFikenCard(f, FIKEN_CARD, { notice: true });
    // The turn's human is immutable once accepted; rewrite the fixture row.
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`
        update session_turns set initiating_human_subject_id = 'user:someone-else'
        where id = ${othersCard.cardTurnId}`;
    });
    // A chat whose card no longer waits on anyone.
    const notWaiting = await idleSessionWithFikenCard(f);
    // A chat that has waited for days: cleared, but its agent isn't started.
    const old = await idleSessionWithFikenCard(f, FIKEN_CARD, { notice: true });
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`
        update sessions set awaiting_connection_since = now() - interval '3 days'
        where id = ${old.id}`;
      await tx`
        update session_events set occurred_at = now() - interval '3 days'
        where session_id = ${old.id} and type = 'tool.auth_needed'`;
    });
    // A fresh card in a chat that also waits on an older card: the fresh
    // card's own age counts, so its agent continues and the older wait stays.
    const freshBesideOld = await idleSessionWithFikenCard(f, FIKEN_CARD, { notice: true });
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`
        update sessions set awaiting_connection_since = now() - interval '3 days',
          awaiting_connection_keys = array_append(awaiting_connection_keys, 'older-card')
        where id = ${freshBesideOld.id}`;
    });
    expect(await waitingIn(session.id)).toBe(true);
    expect(await waitingIn(old.id)).toBe(true);
    expect(await waitingIn(notWaiting.id)).toBe(false);
    await connectFiken(f);
    for (const chat of [session, sameAsk, othersCard, notWaiting, old, freshBesideOld])
      await attachFiken(f, chat.id);
    const wakesBefore = wakes();
    const alreadyDone = (sessionId: string) =>
      continueAfterSetup(f, sessionId, "api:fiken", f.host, { alreadyDone: true });

    const others = await alreadyDone(othersCard.id);
    expect(others.status, await others.clone().text()).toBe(200);
    expect(await others.json()).toEqual({ outcome: "not_needed", reason: "not_requester" });
    expect(await waitingIn(othersCard.id)).toBe(true);

    const idle = await alreadyDone(notWaiting.id);
    expect(await idle.json()).toEqual({ outcome: "not_needed", reason: "not_waiting" });
    expect(wakes()).toBe(wakesBefore);

    const settled = await alreadyDone(session.id);
    expect(settled.status, await settled.clone().text()).toBe(200);
    expect(((await settled.json()) as { outcome: string }).outcome).toBe("queued");
    expect(await waitingIn(session.id)).toBe(false);
    expect(wakes()).toBe(wakesBefore + 1);
    // Only this chat: the other chat's card settles when it is seen.
    expect(await waitingIn(sameAsk.id)).toBe(true);

    // Seen again (another window, a reload): nothing left to settle.
    const again = await alreadyDone(session.id);
    expect(await again.json()).toEqual({ outcome: "not_needed", reason: "not_waiting" });
    expect(wakes()).toBe(wakesBefore + 1);

    const stale = await alreadyDone(old.id);
    expect(stale.status, await stale.clone().text()).toBe(200);
    expect(await stale.json()).toEqual({
      outcome: "not_needed",
      reason: "not_waiting",
    });
    expect(await waitingIn(old.id)).toBe(false);
    expect(wakes()).toBe(wakesBefore + 1);

    const fresh = await alreadyDone(freshBesideOld.id);
    expect(fresh.status, await fresh.clone().text()).toBe(200);
    expect(((await fresh.json()) as { outcome: string }).outcome).toBe("queued");
    expect(wakes()).toBe(wakesBefore + 2);
    const [beside] = await shared.admin<Array<{ keys: string[] | null }>>`
      select awaiting_connection_keys as keys from sessions where id = ${freshBesideOld.id}`;
    expect(beside!.keys).toEqual(["older-card"]);
  });

  test("a card whose continuation fails to queue keeps its chat's wait for the next view", async () => {
    const f = await fixture();
    const waitingIn = async (sessionId: string) => {
      const [row] = await shared.admin<Array<{ since: Date | null }>>`
        select awaiting_connection_since as since from sessions where id = ${sessionId}`;
      return row!.since !== null;
    };
    const wakes = () => f.workflow.calls.filter((call) => call === "wakeSessionWorkflow").length;
    const session = await idleSessionWithFikenCard(f, FIKEN_CARD, { notice: true });
    await connectFiken(f);
    await attachFiken(f, session.id);
    const wakesBefore = wakes();
    const alreadyDone = () =>
      continueAfterSetup(f, session.id, "api:fiken", f.host, { alreadyDone: true });
    // A transient database failure while queueing this chat's continuation.
    const failQueue = `fail_capability_continuation_${session.id.replaceAll("-", "")}`;
    await shared.admin.unsafe(
      `create function ${failQueue}() returns trigger language plpgsql as $$
       begin raise exception 'transient failure'; end $$`,
    );
    await shared.admin.unsafe(
      `create trigger ${failQueue} before insert on session_system_updates for each row
       when (new.session_id = '${session.id}'::uuid) execute function ${failQueue}()`,
    );
    try {
      const failed = await alreadyDone();
      expect(failed.status).toBeGreaterThanOrEqual(500);
      expect(await waitingIn(session.id)).toBe(true);
      expect(wakes()).toBe(wakesBefore);
    } finally {
      await shared.admin.unsafe(`drop trigger ${failQueue} on session_system_updates`);
      await shared.admin.unsafe(`drop function ${failQueue}()`);
    }

    // The next view retries: the agent continues and the wait clears.
    const retried = await alreadyDone();
    expect(retried.status, await retried.clone().text()).toBe(200);
    expect(((await retried.json()) as { outcome: string }).outcome).toBe("queued");
    expect(await waitingIn(session.id)).toBe(false);
    expect(wakes()).toBe(wakesBefore + 1);
  });

  test("a card whose wait fails to clear after queueing answers retryable, and the retry clears it once", async () => {
    const f = await fixture();
    const waitingIn = async (sessionId: string) => {
      const [row] = await shared.admin<Array<{ since: Date | null }>>`
        select awaiting_connection_since as since from sessions where id = ${sessionId}`;
      return row!.since !== null;
    };
    const wakes = () => f.workflow.calls.filter((call) => call === "wakeSessionWorkflow").length;
    const session = await idleSessionWithFikenCard(f, FIKEN_CARD, { notice: true });
    await connectFiken(f);
    await attachFiken(f, session.id);
    const wakesBefore = wakes();
    const alreadyDone = () =>
      continueAfterSetup(f, session.id, "api:fiken", f.host, { alreadyDone: true });
    // A transient database failure while clearing this chat's wait.
    const failClear = `fail_card_withdrawal_${session.id.replaceAll("-", "")}`;
    await shared.admin.unsafe(
      `create function ${failClear}() returns trigger language plpgsql as $$
       begin raise exception 'transient failure'; end $$`,
    );
    await shared.admin.unsafe(
      `create trigger ${failClear} before insert on session_events for each row
       when (new.session_id = '${session.id}'::uuid
         and new.type = 'session.notification.withdrawn')
       execute function ${failClear}()`,
    );
    try {
      const failed = await alreadyDone();
      expect(failed.status).toBe(503);
      expect(await waitingIn(session.id)).toBe(true);
      // The continuation was queued before the clear failed.
      expect(wakes()).toBe(wakesBefore + 1);
    } finally {
      await shared.admin.unsafe(`drop trigger ${failClear} on session_events`);
      await shared.admin.unsafe(`drop function ${failClear}()`);
    }

    // The next view clears the wait without waking the agent again.
    const retried = await alreadyDone();
    expect(retried.status, await retried.clone().text()).toBe(200);
    expect(((await retried.json()) as { outcome: string }).outcome).toBe("already_queued");
    expect(await waitingIn(session.id)).toBe(false);
    expect(wakes()).toBe(wakesBefore + 1);
  });

  test("a reconnect card found done settles the wait it opened, by its account", async () => {
    const f = await fixture();
    const created = await f.app.request(sessionsPath(f), {
      method: "POST",
      headers: f.host,
      body: JSON.stringify({ initialMessage: "reply to Anna", model: "scripted-model" }),
    });
    expect(created.status, await created.clone().text()).toBe(202);
    const session = (await created.json()) as Session;
    const subjectId = (session.createdBy as { subjectId: string }).subjectId;
    const connection = await createConnection(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      subjectId,
      providerDomain: "gmailmcp.googleapis.com",
      kind: "oauth2",
      credentialEncrypted: encryptEnvironmentValue(
        Buffer.from(ENCRYPTION_KEY, "base64"),
        JSON.stringify({ accessToken: "gmail-test" }),
      ),
      grantedScopes: [],
      expiresAt: null,
      metadata: {},
      createdBySubjectId: subjectId,
    });
    // The account lapsed: the agent's reconnect card for its capability, so
    // the card's notice is keyed by the capability, not the account.
    const card = {
      serverId: "gmail",
      toolName: "create_draft",
      providerDomain: "gmailmcp.googleapis.com",
      connectionId: connection.id,
      reason: "expired",
      capability: { ...FIKEN_CARD.capability, id: "mcp:gmail", name: "Gmail", kind: "mcp" },
    };
    const first = await claim(f, session.id);
    await settle(f, session.id, first, true);
    await appendSessionEventsForTurnAttempt(
      client.db,
      f.workspaceId,
      session.id,
      first.turn.id,
      first.turn.executionGeneration,
      first.attemptId,
      [
        { type: "tool.auth_needed", payload: card },
        { type: "session.notification.posted", payload: connectionCardNotice(card)! },
      ],
    );
    await settle(f, session.id, first, false);
    const waiting = async () => {
      const [row] = await shared.admin<Array<{ since: Date | null }>>`
        select awaiting_connection_since as since from sessions where id = ${session.id}`;
      return row!.since !== null;
    };
    expect(await waiting()).toBe(true);
    // Reconnected in another window while the chat was closed; opening it:
    const settled = await f.app.request(
      sessionsPath(f, `/${session.id}/capability-continuations`),
      {
        method: "POST",
        headers: f.host,
        body: JSON.stringify({ connectionId: connection.id, alreadyDone: true }),
      },
    );
    expect(settled.status, await settled.clone().text()).toBe(200);
    expect(((await settled.json()) as { outcome: string }).outcome).toBe("queued");
    expect(await waiting()).toBe(false);
  });

  test("a settle that read an older card never clears a newer card's wait", async () => {
    const f = await fixture();
    const session = await idleSessionWithFikenCard(f, FIKEN_CARD, { notice: true });
    const older = await latestCapabilityAuthNotice(client.db, {
      workspaceId: f.workspaceId,
      sessionId: session.id,
      capabilityId: "api:fiken",
    });
    expect(older).not.toBeNull();
    // A newer Fiken card lands before the older read's clear commits.
    await appendSessionEvents(client.db, f.workspaceId, session.id, [
      {
        type: "tool.auth_needed",
        payload: {
          serverId: "opengeni",
          toolName: "capability_authorization_request",
          providerDomain: FIKEN_CARD.providerDomain,
          reason: "missing_connection",
          capability: FIKEN_CARD.capability,
        },
      },
      {
        type: "session.notification.posted",
        payload: connectionCardNotice({
          providerDomain: FIKEN_CARD.providerDomain,
          reason: "missing_connection",
          capability: FIKEN_CARD.capability,
        })!,
      },
    ]);
    const newer = await latestCapabilityAuthNotice(client.db, {
      workspaceId: f.workspaceId,
      sessionId: session.id,
      capabilityId: "api:fiken",
    });
    expect(newer!.id).not.toBe(older!.id);
    const key = connectionCardNotice({
      providerDomain: FIKEN_CARD.providerDomain,
      reason: "missing_connection",
      capability: FIKEN_CARD.capability,
    })!.key;
    const stale = await appendSessionEventsIfLatestAuthCard(
      client.db,
      f.workspaceId,
      session.id,
      { eventId: older!.id, capabilityId: "api:fiken" },
      [{ type: "session.notification.withdrawn", payload: { key } }],
    );
    expect(stale).toEqual([]);
    const [row] = await shared.admin<Array<{ keys: string[] | null }>>`
      select awaiting_connection_keys as keys from sessions where id = ${session.id}`;
    expect(row!.keys).toEqual([key]);
  });

  test("an account's card keyed by a capability never clears a newer card's wait for it", async () => {
    const f = await fixture();
    const session = await idleSessionWithFikenCard(f, FIKEN_CARD, { notice: true });
    // The agent's reconnect card for Fiken on account A.
    const reconnect = {
      serverId: "opengeni",
      toolName: "capability_authorization_request",
      providerDomain: FIKEN_CARD.providerDomain,
      connectionId: "account-a",
      reason: "expired",
      capability: FIKEN_CARD.capability,
    };
    await appendSessionEvents(client.db, f.workspaceId, session.id, [
      { type: "tool.auth_needed", payload: reconnect },
      { type: "session.notification.posted", payload: connectionCardNotice(reconnect)! },
    ]);
    const accountCard = await latestCapabilityAuthNotice(client.db, {
      workspaceId: f.workspaceId,
      sessionId: session.id,
      capabilityId: "api:fiken",
      connectionId: "account-a",
    });
    expect(accountCard).not.toBeNull();
    const key = connectionCardNotice(reconnect)!.key;
    // A first connection for Fiken (another account) now uses the same key.
    await appendSessionEvents(client.db, f.workspaceId, session.id, [
      {
        type: "tool.auth_needed",
        payload: {
          serverId: "opengeni",
          toolName: "capability_authorization_request",
          providerDomain: FIKEN_CARD.providerDomain,
          reason: "missing_connection",
          capability: FIKEN_CARD.capability,
        },
      },
    ]);
    const settleAccountCard = () =>
      appendSessionEventsIfLatestAuthCard(
        client.db,
        f.workspaceId,
        session.id,
        {
          eventId: accountCard!.id,
          capabilityId: "api:fiken",
          connectionId: "account-a",
          ownCapabilityId: "api:fiken",
        },
        [{ type: "session.notification.withdrawn", payload: { key } }],
      );
    expect(await settleAccountCard()).toEqual([]);
    const [row] = await shared.admin<Array<{ keys: string[] | null }>>`
      select awaiting_connection_keys as keys from sessions where id = ${session.id}`;
    expect(row!.keys).toContain(key);
  });

  test("a request to add a server counts as the card of the capability it became", async () => {
    const f = await fixture();
    const created = await f.app.request(sessionsPath(f), {
      method: "POST",
      headers: f.host,
      body: JSON.stringify({ initialMessage: "connect our tools", model: "scripted-model" }),
    });
    expect(created.status, await created.clone().text()).toBe(202);
    const session = (await created.json()) as Session;
    const turn = await claim(f, session.id);
    await settle(f, session.id, turn, true);
    await appendSessionEventsForTurnAttempt(
      client.db,
      f.workspaceId,
      session.id,
      turn.turn.id,
      turn.turn.executionGeneration,
      turn.attemptId,
      [
        {
          type: "tool.auth_needed",
          payload: {
            serverId: "opengeni",
            toolName: "custom_mcp_setup_request",
            providerDomain: "mcp.example.test",
            reason: "missing_connection",
            setupRequest: {
              kind: "mcp",
              name: "Internal Tools",
              endpointUrl: "https://mcp.example.test/mcp",
              rationale: "Find the records.",
            },
          },
        },
      ],
    );
    await settle(f, session.id, turn, false);
    const lookup = (endpointUrl?: string) =>
      latestCapabilityAuthNotice(client.db, {
        workspaceId: f.workspaceId,
        sessionId: session.id,
        capabilityId: "mcp:internal-tools",
        ...(endpointUrl ? { endpointUrl } : {}),
      });
    // Matched by address, as the continuation matches it, whatever the case
    // or a trailing slash.
    const card = await lookup("https://MCP.example.test/mcp/");
    expect(card?.payload.setupRequest).toMatchObject({ name: "Internal Tools" });
    expect(await lookup("https://other.example.test/mcp")).toBeNull();
    expect(await lookup()).toBeNull();
  });
});
