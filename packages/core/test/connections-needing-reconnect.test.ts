import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createConnection,
  createDb,
  createSession,
  enableCapabilityInstallation,
  grantWorkspaceAccess,
  initializeSessionStartAtomically,
  listInboxItems,
  listSessionEvents,
  persistProviderOAuthConnection,
  setConnectionStatus,
  upsertCapabilityCatalogItem,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import {
  connectionProviderName,
  connectionNeedsReauthNoticeKey,
  connectionReconnectDay,
  connectionsNeedingReconnectFor,
  listConnectionsNeedingReconnect,
  postConnectionNeedsReauthNotice,
} from "../src/domain/connections-needing-reconnect";

test("reconnect notices name the service, not its endpoint host", () => {
  expect(connectionProviderName("mcp.atlassian.com")).toBe("Atlassian");
  expect(connectionProviderName("MCP.Atlassian.com")).toBe("Atlassian");
  expect(connectionProviderName("gmailmcp.googleapis.com")).toBe("Gmail");
  expect(connectionProviderName("github.com")).toBe("Github");
  expect(connectionProviderName("api.example.com")).toBe("Example");
  expect(connectionProviderName("mcp.example.co.uk")).toBe("Example");
  expect(connectionProviderName("api.dev")).toBe("Api");
});

/* A connection that exists but stopped working is named to the agent (which
   account, since when) and its owner is told once, on their inbox. */

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
setDefaultTimeout(60_000);

const MAIL_DOMAIN = "mail.example.test";
const MAIL_MCP = "https://mail.example.test/mcp";

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("connections-needing-reconnect");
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

async function setup() {
  const db = client.db;
  const ada = `user:${crypto.randomUUID()}`;
  const bea = `user:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(db, {
    accountExternalSource: "connections-needing-reconnect",
    accountExternalId: `account:${crypto.randomUUID()}`,
    accountName: "Team",
    workspaceExternalSource: "connections-needing-reconnect",
    workspaceExternalId: `workspace:${crypto.randomUUID()}`,
    workspaceName: "Team",
    subjectId: ada,
    subjectLabel: "Ada",
  });
  const grant = access.workspaceGrants[0]!;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  await grantWorkspaceAccess(db, {
    ...scope,
    subjectId: bea,
    subjectLabel: "Bea",
    permissions: ["sessions:read"],
  });
  // Personal accounts follow their owner through the organization membership.
  const personalWorkspaces = new Map<string, string>();
  for (const subjectId of [ada, bea]) {
    const [personal] = await shared!.admin<{ id: string }[]>`
      insert into workspaces (account_id, name) values (${scope.accountId}, 'Personal')
      returning id
    `;
    await shared!.admin`
      insert into workspace_inference_controls (workspace_id, account_id)
      values (${personal!.id}, ${scope.accountId})
    `;
    await shared!.admin`
      insert into organization_memberships (account_id, subject_id, status, personal_workspace_id)
      values (${scope.accountId}, ${subjectId}, 'active', ${personal!.id})
    `;
    personalWorkspaces.set(subjectId, personal!.id);
  }
  const connect = async (
    subjectId: string | null,
    email: string,
    status: "active" | "needs_reauth",
    workspaceId = scope.workspaceId,
  ) => {
    const connection = await persistProviderOAuthConnection(db, {
      ...scope,
      workspaceId,
      subjectId,
      visibleToSubjectId: subjectId ?? ada,
      ...(subjectId
        ? { requireLiveUserAuthority: true, allowCanonicalPersonalWorkspaceOwner: true }
        : {}),
      providerDomain: MAIL_DOMAIN,
      kind: "oauth2",
      status: "active",
      credentialEncrypted: "test-ciphertext-never-resolved",
      grantedScopes: [],
      expiresAt: null,
      credentialRole: "mail_test_account",
      providerFamily: "mail",
      providerPrincipalId: email,
      metadata: {
        credentialRole: "mail_test_account",
        providerFamily: "mail",
        providerPrincipalId: email,
        email,
        mcpUrl: MAIL_MCP,
      },
    });
    if (!connection) throw new Error("connection was not created");
    if (status === "needs_reauth") {
      const moved = await setConnectionStatus(
        db,
        workspaceId,
        "needs_reauth",
        "connection refresh failed with HTTP 400",
        { id: connection.id, version: connection.version, subjectId },
      );
      if (!moved) throw new Error("connection status did not change");
    }
    return connection;
  };
  return { db, scope, ada, bea, connect, personalWorkspaces };
}

describe("connections that need reconnecting", () => {
  test("lists the workspace's and the person's own broken accounts, never others'", async () => {
    if (!shared) return;
    const { db, scope, ada, bea, connect, personalWorkspaces } = await setup();
    const adaBroken = await connect(ada, "ada@example.test", "needs_reauth");
    // Added in her Personal workspace: named here, reconnected there.
    const adaElsewhere = await connect(
      ada,
      "ada.home@example.test",
      "needs_reauth",
      personalWorkspaces.get(ada),
    );
    await connect(ada, "ada.active@example.test", "active");
    const sharedBroken = await connect(null, "team@example.test", "needs_reauth");
    await connect(bea, "bea@example.test", "needs_reauth");

    const forAda = await listConnectionsNeedingReconnect(db, { ...scope, subjectId: ada });
    expect(
      forAda.map(({ connectionId, account, ownership, providerDomain, mcpUrl, addedHere }) => ({
        connectionId,
        account,
        ownership,
        providerDomain,
        mcpUrl,
        addedHere,
      })),
    ).toEqual([
      {
        connectionId: adaElsewhere.id,
        account: "ada.home@example.test",
        ownership: "personal",
        providerDomain: MAIL_DOMAIN,
        mcpUrl: MAIL_MCP,
        addedHere: false,
      },
      {
        connectionId: adaBroken.id,
        account: "ada@example.test",
        ownership: "personal",
        providerDomain: MAIL_DOMAIN,
        mcpUrl: MAIL_MCP,
        addedHere: true,
      },
      {
        connectionId: sharedBroken.id,
        account: "team@example.test",
        ownership: "workspace",
        providerDomain: MAIL_DOMAIN,
        mcpUrl: MAIL_MCP,
        addedHere: true,
      },
    ]);
    expect(connectionReconnectDay(forAda[1]!.since)).toMatch(/^\d{4}-\d{2}-\d{2}$/u);

    // Without a person, only the shared account.
    expect(
      (await listConnectionsNeedingReconnect(db, { ...scope, subjectId: null })).map(
        (entry) => entry.connectionId,
      ),
    ).toEqual([sharedBroken.id]);

    // Matched to a connector or catalog entry by provider and endpoint.
    expect(
      connectionsNeedingReconnectFor(forAda, {
        providerDomain: MAIL_DOMAIN.toUpperCase(),
        mcpUrl: `${MAIL_MCP}/`,
      }),
    ).toHaveLength(3);
    expect(
      connectionsNeedingReconnectFor(forAda, {
        providerDomain: MAIL_DOMAIN,
        mcpUrl: "https://other.example.test/mcp",
      }),
    ).toEqual([]);
    expect(
      connectionsNeedingReconnectFor(forAda, { providerDomain: "other.example.test" }),
    ).toEqual([]);
  });

  test("tells the owner on their inbox once per connection, on the chat that found it", async () => {
    if (!shared) return;
    const { db, scope, ada, connect } = await setup();
    const broken = await connect(ada, "ada@example.test", "needs_reauth");
    const session = await createSession(db, {
      ...scope,
      initialMessage: "Read my mail",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: ada, label: "Ada" },
      createdByContext: { label: "Ada" },
    });
    await initializeSessionStartAtomically(db, {
      ...scope,
      sessionId: session.id,
      clientEventId: `initial:${session.id}`,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(db, scope.workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`expected a claim, got ${claimed.action}`);
    const bus = new MemoryEventBus();
    const breakFound = {
      workspaceId: scope.workspaceId,
      connectionId: broken.id,
      subjectId: ada,
      providerDomain: MAIL_DOMAIN,
      httpStatus: 400,
      use: {
        workspaceId: scope.workspaceId,
        sessionId: session.id,
        turnId: claimed.turn.id,
        attemptId,
        executionGeneration: claimed.turn.executionGeneration,
      },
    };
    await postConnectionNeedsReauthNotice({ db, bus }, breakFound);
    // A second report of the same connection updates the same item.
    await postConnectionNeedsReauthNotice({ db, bus }, breakFound);
    // A break found outside a chat has nowhere to post.
    await postConnectionNeedsReauthNotice({ db, bus }, { ...breakFound, use: undefined });

    const notices = (await listSessionEvents(db, scope.workspaceId, session.id)).filter(
      (event) => event.type === "session.notification.posted",
    );
    expect(notices).toHaveLength(2);
    expect(notices[0]!.payload).toMatchObject({
      key: connectionNeedsReauthNoticeKey(broken.id),
      title: "Mail needs reconnecting",
      urgency: "normal",
    });
    // Everyone in a shared chat sees it: it names the service, not the account.
    expect(JSON.stringify(notices[0]!.payload)).not.toContain("ada@example.test");
    // The platform wrote it, with the facts its text is built from (and, like
    // the text, no account in a shared chat).
    expect((notices[0]!.payload as { origin?: unknown }).origin).toEqual({
      kind: "platform",
      type: "connection_reconnect",
      facts: {
        service: "Mail",
        providerDomain: MAIL_DOMAIN.toLowerCase(),
        connectionId: broken.id,
      },
    });
    const inbox = (await listInboxItems(db, { accountId: scope.accountId, subjectId: ada })).filter(
      (item) => item.sessionId === session.id && item.kind === "notification",
    );
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ title: "Mail needs reconnecting" });
  });

  test("the notice names the connector as its workspace does, and asks for a key or a sign-in", async () => {
    if (!shared) return;
    const { db, scope: team, ada, connect, personalWorkspaces } = await setup();
    const home = { ...team, workspaceId: personalWorkspaces.get(ada)! };
    const add = async (
      id: string,
      name: string,
      endpointUrl: string,
      { connectionId, scope = team }: { connectionId?: string; scope?: typeof team } = {},
    ) => {
      await upsertCapabilityCatalogItem(db, {
        ...scope,
        id,
        kind: "mcp",
        source: "manual",
        name,
        endpointUrl,
        authModel: "credential_ref",
      });
      await enableCapabilityInstallation(db, {
        ...scope,
        capabilityId: id,
        kind: "mcp",
        config: {
          connectionRef: {
            providerDomain: new URL(endpointUrl).hostname,
            kind: "api_key",
            ...(connectionId ? { connectionId } : { subjectScope: "subject" }),
          },
        },
        metadata: { mcpConnectivity: { status: "ok" } },
      });
    };
    const key = async (
      mcpUrl: string,
      { scope = team, ...own }: { label?: string; subjectId?: string; scope?: typeof team } = {},
    ) =>
      await createConnection(db, {
        ...scope,
        providerDomain: new URL(mcpUrl).hostname,
        kind: "api_key",
        ...own,
        credentialEncrypted: "test-ciphertext-never-resolved",
        metadata: { mcpUrl },
        createdBySubjectId: ada,
      });
    /** What a person reads when this connection stops, in a chat of its workspace. */
    const notice = async (
      connection: Pick<
        Awaited<ReturnType<typeof key>>,
        "id" | "workspaceId" | "providerDomain" | "subjectId"
      >,
    ) => {
      const scope = { ...team, workspaceId: connection.workspaceId };
      const session = await createSession(db, {
        ...scope,
        initialMessage: "Go on",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium" as const,
        latencyMode: "standard" as const,
        sandboxBackend: "none",
        createdBy: { kind: "subject", subjectId: ada, label: "Ada" },
        createdByContext: { label: "Ada" },
      });
      await postConnectionNeedsReauthNotice(
        { db, bus: new MemoryEventBus() },
        {
          workspaceId: scope.workspaceId,
          connectionId: connection.id,
          subjectId: connection.subjectId,
          providerDomain: connection.providerDomain,
          use: { workspaceId: scope.workspaceId, sessionId: session.id },
        },
      );
      const [posted] = (await listSessionEvents(db, scope.workspaceId, session.id)).filter(
        (event) => event.type === "session.notification.posted",
      );
      return posted!.payload as {
        title: string;
        subtitle?: string;
        body: string;
        origin: { facts: Record<string, unknown> };
      };
    };

    // Two connectors to one service: each notice says which one it is.
    await add("mcp:crm-north", "CRM (North)", "https://api.crm.example.test/mcp");
    await add("mcp:crm-south", "CRM (South)", "https://api.crm.example.test/south/mcp");
    const north = await key("https://api.crm.example.test/mcp", { label: "Ada's key" });
    const south = await key("https://api.crm.example.test/south/mcp");
    const northNotice = await notice(north);
    expect(northNotice).toMatchObject({
      title: "CRM (North) needs a new key",
      body: "It stopped accepting the saved key, so agents can't use it. Add a new key under Connections in Capabilities. The connection keeps its settings.",
      origin: { facts: { service: "Crm", connector: "CRM (North)" } },
    });
    // What the person called the account stays out of a shared chat.
    expect(JSON.stringify(northNotice)).not.toContain("Ada's key");
    // In her own Personal workspace it says which account it is.
    await add("mcp:crm-north", "CRM (North)", "https://api.crm.example.test/mcp", { scope: home });
    const own = await key("https://api.crm.example.test/mcp", {
      label: "Ada's key",
      subjectId: ada,
      scope: home,
    });
    expect(await notice(own)).toMatchObject({
      title: "CRM (North) needs a new key",
      subtitle: "Ada's key",
      body: expect.stringContaining("the saved key for Ada's key, so agents"),
    });
    expect((await notice(south)).title).toBe("CRM (South) needs a new key");

    // Two connectors at one address: only one bound to this connection names it.
    await add("mcp:crm-east", "CRM (East)", "https://api.crm.example.test/mcp");
    expect((await notice(north)).title).toBe("Crm needs a new key");
    await add("mcp:crm-bound", "CRM (Bound)", "https://api.crm.example.test/mcp", {
      connectionId: north.id,
    });
    expect((await notice(north)).title).toBe("CRM (Bound) needs a new key");

    // A long name keeps the end of the title.
    await add("mcp:long", "Long ".repeat(30), "https://long.example.test/mcp");
    const long = (await notice(await key("https://long.example.test/mcp"))).title;
    expect(long).toHaveLength(80);
    expect(long).toEndWith("… needs a new key");

    // A sign-in keeps its own words, with the name in place.
    await add("mcp:mail", "Mail (Team)", MAIL_MCP);
    expect(await notice(await connect(null, "team@example.test", "needs_reauth"))).toMatchObject({
      title: "Mail (Team) needs reconnecting",
      body: "Mail (Team) stopped accepting its saved sign-in, so agents can't use it until it is reconnected. Reconnect it from Connections in settings, or from the card an agent shows when it needs it; reconnecting keeps the same connection and its settings.",
    });
  });
});
