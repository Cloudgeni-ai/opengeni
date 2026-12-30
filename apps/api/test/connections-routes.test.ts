// opengeni:test-bounds-tolerate-load: time limits are about twice what a loaded machine needs or more; the rest are lengths and a status
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ConnectionMetadata } from "@opengeni/contracts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mcpAccountRouteId, type McpCapabilityProbeInput } from "@opengeni/core";
import { createAttemptToolEnvironment } from "@opengeni/codemode";
import {
  WORKSPACE_OPENROUTER_CONNECTION_DOMAIN,
  WORKSPACE_OPENROUTER_CONNECTION_ROLE,
  VERCEL_AI_GATEWAY_CONNECTION_DOMAIN,
  VERCEL_AI_GATEWAY_CONNECTION_ROLE,
  type Settings,
} from "@opengeni/config";
import {
  OPENGENI_API_CONTRACT_HEADER,
  OPENGENI_API_CONTRACT_REVISION,
  OPENROUTER_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY,
  OPENROUTER_CREDENTIAL_OPERATION_ID_METADATA_KEY,
  OPENGENI_SLACK_REST_USER_SCOPES,
  ToolGatewayCatalog,
  VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY,
  VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_ID_METADATA_KEY,
  signDelegatedAccessToken,
  type Permission,
} from "@opengeni/contracts";
import {
  createApiKey,
  createConnection,
  createSession,
  persistAttemptToolCatalog,
  createOrganizationApiKey,
  ensureExternalIdentity,
  grantWorkspaceAccess,
  createDb,
  decryptEnvironmentValue,
  encryptEnvironmentValue,
  getConnectionMetadata,
  getSessionTurnPersonalConnectionDelegations,
  listConnectionsMetadata,
  listCapabilityInstallations,
  enableCapabilityInstallation,
  loadIntegrationOAuthClient,
  loadIntegrationOAuthPendingState,
  storeIntegrationOAuthPendingState,
  loadConnectionCredentialForBroker,
  loadWorkspaceOpenRouterApiKey,
  refreshOAuthConnectionCredential,
  loadWorkspaceVercelAiGatewayApiKey,
  revokeWorkspaceVercelAiGatewayConnections,
  type DbClient,
} from "@opengeni/db";
import { createSignedState, readSignedState } from "@opengeni/github";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { startTestMcpServer } from "@opengeni/testing/mcp";
import { testSettings } from "@opengeni/testing/settings";
import { createApp } from "../src/app";
import postgres from "postgres";
import {
  OFFICIAL_GMAIL_MCP_SCOPES,
  OFFICIAL_GMAIL_MCP_URL,
} from "../src/integrations/oauth-profiles";
import {
  assertGoogleAuthorizationServer,
  assertSlackAuthorizationServer,
} from "../src/integrations/oauth-client/discovery";
import {
  authorizeParamsFor,
  buildAuthorizationUrl,
} from "../src/integrations/oauth-client/authorize-url";
import { chooseMcpAuthorizeScopes } from "../src/integrations/oauth-client/scopes";
import {
  clientForState,
  preferredOAuthSelfRegistration,
} from "../src/integrations/oauth-client/client-registration";
import {
  DEFAULT_OAUTH_PROFILE,
  OFFICIAL_GMAIL_MCP_BASE_SCOPES,
  builtInOAuthProfileByKey,
} from "../src/integrations/oauth-profiles";

const DELEGATION_SECRET = "connections-routes-delegation-secret";
const STATE_SECRET = "connections-routes-state-secret";

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;
let settings: Settings;

const rawKey = randomBytes(32);
const encryptionKey = rawKey.toString("base64");

/** The full signed state a short reference stands for: what older APIs sent as `state`. */
async function readReferencedFullOAuthState(referenceState: string): Promise<string> {
  const reference = readSignedState(referenceState, STATE_SECRET) as Record<string, unknown> | null;
  if (
    typeof reference?.kind !== "string" ||
    !reference.kind.endsWith("_oauth_reference") ||
    typeof reference.id !== "string" ||
    typeof reference.accountId !== "string" ||
    typeof reference.workspaceId !== "string"
  ) {
    throw new Error("expected a short OAuth state reference");
  }
  const encrypted = await loadIntegrationOAuthPendingState(client.db, {
    id: reference.id,
    accountId: reference.accountId,
    workspaceId: reference.workspaceId,
  });
  if (!encrypted) throw new Error("pending OAuth state missing");
  return decryptEnvironmentValue(rawKey, encrypted);
}

async function readReferencedOAuthState(referenceState: string): Promise<Record<string, unknown>> {
  const payload = readSignedState(await readReferencedFullOAuthState(referenceState), STATE_SECRET);
  if (!payload) throw new Error("pending OAuth state invalid");
  return payload as Record<string, unknown>;
}

async function acquireDatabase(): Promise<SharedTestDatabase | null> {
  const adminUrl = process.env.OPENGENI_TEST_POSTGRES_ADMIN_URL;
  const appUrl = process.env.OPENGENI_TEST_POSTGRES_APP_URL;
  if (!adminUrl && !appUrl) return await acquireSharedTestDatabase("api_connections");
  if (!adminUrl || !appUrl) {
    throw new Error(
      "OPENGENI_TEST_POSTGRES_ADMIN_URL and OPENGENI_TEST_POSTGRES_APP_URL must be set together",
    );
  }
  const admin = postgres(adminUrl, { max: 4 });
  return {
    admin,
    adminUrl,
    appUrl,
    release: async () => await admin.end().catch(() => undefined),
  };
}

describe("OAuth self-registration selection", () => {
  test("prefers DCR generically when both DCR and CIMD are advertised", () => {
    expect(
      preferredOAuthSelfRegistration(
        {
          registrationEndpoint: "https://auth.example/register",
          clientIdMetadataDocumentSupported: true,
        },
        undefined,
      ),
    ).toBe("dcr");
  });

  test("retains explicit CIMD and DCR profile authority", () => {
    const dual = {
      registrationEndpoint: "https://auth.example/register",
      clientIdMetadataDocumentSupported: true,
    };
    expect(preferredOAuthSelfRegistration(dual, "cimd")).toBe("cimd");
    expect(preferredOAuthSelfRegistration(dual, "dcr")).toBe("dcr");
  });

  test("uses the only advertised self-registration mechanism", () => {
    expect(
      preferredOAuthSelfRegistration(
        { registrationEndpoint: undefined, clientIdMetadataDocumentSupported: true },
        undefined,
      ),
    ).toBe("cimd");
    expect(
      preferredOAuthSelfRegistration(
        {
          registrationEndpoint: "https://auth.example/register",
          clientIdMetadataDocumentSupported: false,
        },
        undefined,
      ),
    ).toBe("dcr");
  });
});

beforeAll(async () => {
  shared = await acquireDatabase();
  if (!shared) {
    available = false;
    // eslint-disable-next-line no-console
    console.warn("[connections-routes] docker unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
  settings = testSettings({
    productAccessMode: "managed",
    delegationSecret: DELEGATION_SECRET,
    environmentsEncryptionKey: encryptionKey,
    integrationsEnabled: true,
    integrationsStateSecret: STATE_SECRET,
    publicBaseUrl: "https://api.opengeni.test",
  }) as Settings;
}, 180_000);

afterAll(async () => {
  try {
    await client?.close();
  } catch {
    /* noop */
  }
  await shared?.release();
}, 180_000);

function app(overrides: Partial<Settings> = {}) {
  return createApp({
    settings: { ...settings, ...overrides },
    db: client.db,
    bus: {} as never,
    workflowClient: {} as never,
    managedAuth: null,
  } as never);
}

function appWithDeps(overrides: Partial<Settings>, extraDeps: Record<string, unknown>) {
  return createApp({
    settings: { ...settings, ...overrides },
    db: client.db,
    bus: {} as never,
    workflowClient: {} as never,
    managedAuth: null,
    ...extraDeps,
  } as never);
}

function publicApp(dbOverride: unknown = client?.db ?? {}, overrides: Partial<Settings> = {}) {
  const publicSettings = testSettings({
    authRequired: true,
    accessKey: "deployment-key",
    productAccessMode: "managed",
    delegationSecret: DELEGATION_SECRET,
    environmentsEncryptionKey: encryptionKey,
    integrationsEnabled: true,
    integrationsStateSecret: STATE_SECRET,
    publicBaseUrl: "https://api.opengeni.test",
    ...overrides,
  }) as Settings;
  return createApp({
    settings: publicSettings,
    db: dbOverride as never,
    bus: {} as never,
    workflowClient: {} as never,
    managedAuth: null,
  } as never);
}

function publicAppWithDeps(
  dbOverride: unknown,
  overrides: Partial<Settings>,
  extraDeps: Record<string, unknown>,
) {
  const publicSettings = testSettings({
    authRequired: true,
    accessKey: "deployment-key",
    productAccessMode: "managed",
    delegationSecret: DELEGATION_SECRET,
    environmentsEncryptionKey: encryptionKey,
    integrationsEnabled: true,
    integrationsStateSecret: STATE_SECRET,
    publicBaseUrl: "https://api.opengeni.test",
    ...overrides,
  }) as Settings;
  return createApp({
    settings: publicSettings,
    db: dbOverride as never,
    bus: {} as never,
    workflowClient: {} as never,
    managedAuth: null,
    ...extraDeps,
  } as never);
}

async function freshWorkspace(): Promise<{
  accountId: string;
  workspaceId: string;
}> {
  const [account] = await shared!.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('acct') returning id`;
  const [workspace] = await shared!.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'ws') returning id`;
  await shared!
    .admin`insert into workspace_inference_controls (workspace_id, account_id) values (${workspace!.id}, ${account!.id})`;
  for (const subjectId of ["subject-a", "subject-b"]) {
    await shared!.admin`
      insert into workspace_memberships (
        account_id, workspace_id, subject_id, subject_label, role, permissions
      ) values (
        ${account!.id}, ${workspace!.id}, ${subjectId}, ${subjectId}, 'member',
        ${shared!.admin.json(["connections:read", "connections:write"])}
      )`;
  }
  return { accountId: account!.id, workspaceId: workspace!.id };
}

async function bearer(
  workspace: { accountId: string; workspaceId: string },
  subjectId: string,
  permissions: Permission[],
  principalKind: "human_session" | "service" = "human_session",
): Promise<string> {
  const token = await signDelegatedAccessToken(DELEGATION_SECRET, {
    accountId: workspace.accountId,
    workspaceId: workspace.workspaceId,
    subjectId,
    permissions,
    principalKind,
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  return `Bearer ${token}`;
}

type FakeAuthorizationServer = {
  url: string;
  issuerRootRequests: string[];
  tokenRequests: URLSearchParams[];
  tokenRequestAuthHeaders: Array<string | null>;
  registrations: Record<string, unknown>[];
  authorizeRequests: URLSearchParams[];
  /** The provider deletes every client it registered so far. */
  forgetRegisteredClients: () => void;
  close: () => void;
};

function startFakeAuthorizationServer(
  options: {
    scopesSupported?: string[];
    codeChallengeMethods?: string[];
    tokenEndpointAuthMethodsSupported?: string[];
    clientIdMetadataDocumentSupported?: boolean;
    issuer?: string;
    dcr?: boolean;
    tokenAccessToken?: string | ((body: URLSearchParams) => string);
    tokenStatus?: number;
    tokenError?: string;
    tokenResponseStalls?: boolean;
    onTokenRequest?: (body: URLSearchParams) => void | Promise<void>;
    /** Answer /authorize like Supabase: unknown client_id is HTTP 422. */
    authorizeKnownClientsOnly?: boolean;
    /** Answer dynamic registration with this client ID and auth method, without a secret. */
    registeredClient?: { clientId: string; tokenEndpointAuthMethod: string };
    /** Register every client with this auth method and its own secret, whatever it asked for. */
    registeredSecretMethod?: "client_secret_basic" | "client_secret_post";
  } = {},
): FakeAuthorizationServer {
  const tokenRequests: URLSearchParams[] = [];
  const tokenRequestAuthHeaders: Array<string | null> = [];
  const registrations: Record<string, unknown>[] = [];
  const issuerRootRequests: string[] = [];
  const authorizeRequests: URLSearchParams[] = [];
  const forgotten = new Set<string>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const origin = `http://127.0.0.1:${server.port}`;
      if (url.pathname === "/") {
        issuerRootRequests.push(url.toString());
        return new Response("human documentation", { status: 200 });
      }
      if (url.pathname === "/authorize" && options.authorizeKnownClientsOnly) {
        authorizeRequests.push(url.searchParams);
        const clientId = url.searchParams.get("client_id") ?? "";
        const registered = Number(clientId.split("/registered-client/")[1] ?? "0");
        return registered >= 1 && registered <= registrations.length && !forgotten.has(clientId)
          ? new Response(null, { status: 303, headers: { location: `${origin}/consent` } })
          : Response.json({ message: "Unrecognized client_id" }, { status: 422 });
      }
      if (url.pathname === "/.well-known/oauth-protected-resource") {
        return Response.json({
          resource: "urn:test:mcp",
          authorization_servers: [origin],
          scopes_supported: options.scopesSupported ?? ["documents:read"],
        });
      }
      if (
        url.pathname === "/.well-known/oauth-authorization-server" ||
        url.pathname === "/.well-known/openid-configuration"
      ) {
        return Response.json({
          issuer: options.issuer ?? origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          code_challenge_methods_supported: options.codeChallengeMethods ?? ["S256"],
          token_endpoint_auth_methods_supported: options.tokenEndpointAuthMethodsSupported ?? [
            "none",
          ],
          client_id_metadata_document_supported: options.clientIdMetadataDocumentSupported ?? true,
          ...(options.dcr ? { registration_endpoint: `${origin}/register` } : {}),
        });
      }
      if (url.pathname === "/register") {
        const registration = (await request.json()) as Record<string, unknown>;
        registrations.push(registration);
        if (options.registeredClient) {
          return Response.json(
            {
              client_id: options.registeredClient.clientId,
              token_endpoint_auth_method: options.registeredClient.tokenEndpointAuthMethod,
            },
            { status: 201 },
          );
        }
        const authMethod =
          options.registeredSecretMethod ??
          (typeof registration.token_endpoint_auth_method === "string"
            ? registration.token_endpoint_auth_method
            : "none");
        return Response.json(
          {
            client_id: `${origin}/registered-client/${registrations.length}`,
            ...(authMethod === "client_secret_basic" || authMethod === "client_secret_post"
              ? { client_secret: `secret-${registrations.length}` }
              : {}),
            token_endpoint_auth_method: authMethod,
          },
          { status: 201 },
        );
      }
      if (url.pathname === "/token") {
        const body = new URLSearchParams(await request.text());
        tokenRequests.push(body);
        tokenRequestAuthHeaders.push(request.headers.get("authorization"));
        await options.onTokenRequest?.(body);
        if (options.tokenStatus && options.tokenStatus >= 400) {
          return Response.json(
            {
              error: options.tokenError ?? "invalid_client",
              error_description: "fake token failure",
            },
            { status: options.tokenStatus },
          );
        }
        if (options.tokenResponseStalls) {
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"access_token":"partial'));
              },
            }),
            { headers: { "content-type": "application/json" } },
          );
        }
        return Response.json({
          access_token:
            typeof options.tokenAccessToken === "function"
              ? options.tokenAccessToken(body)
              : (options.tokenAccessToken ?? "mcp-access-token"),
          refresh_token: "mcp-refresh-token",
          token_type: "Bearer",
          expires_in: 3600,
          scope: body.get("scope") ?? "documents:read",
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    issuerRootRequests,
    tokenRequests,
    tokenRequestAuthHeaders,
    registrations,
    authorizeRequests,
    forgetRegisteredClients: () => {
      for (let index = 1; index <= registrations.length; index += 1)
        forgotten.add(`http://127.0.0.1:${server.port}/registered-client/${index}`);
    },
    close: () => server.stop(true),
  };
}

describe("personal Slack OAuth origin binding", () => {
  test("accepts only Slack-owned issuer and OAuth endpoints", () => {
    const slack = {
      issuer: "https://slack.com",
      authorizationServer: "https://slack.com",
      authorizationEndpoint: "https://slack.com/oauth/v2/authorize",
      tokenEndpoint: "https://slack.com/api/oauth.v2.access",
    };
    expect(() => assertSlackAuthorizationServer(slack as never)).not.toThrow();
    expect(() =>
      assertSlackAuthorizationServer({
        ...slack,
        tokenEndpoint: "https://attacker.example/token",
      } as never),
    ).toThrow("did not remain bound to slack.com");
    expect(() =>
      assertSlackAuthorizationServer({
        ...slack,
        issuer: "https://mcp.slack.com",
        authorizationServer: "https://mcp.slack.com",
      } as never),
    ).not.toThrow();
    expect(() =>
      assertSlackAuthorizationServer({
        ...slack,
        issuer: "https://mcp-slack.example",
        authorizationServer: "https://mcp-slack.example",
      } as never),
    ).toThrow("did not remain bound to slack.com");
  });
});

describe("official Gmail MCP OAuth compatibility", () => {
  const google = {
    issuer: "https://accounts.google.com",
    authorizationServer: "https://accounts.google.com",
    authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
  };

  test("accepts only Google-owned authorization and token endpoints", () => {
    expect(() => assertGoogleAuthorizationServer(google as never)).not.toThrow();
    expect(() =>
      assertGoogleAuthorizationServer({
        ...google,
        tokenEndpoint: "https://attacker.example/token",
      } as never),
    ).toThrow("did not remain bound to Google");
    expect(() =>
      assertGoogleAuthorizationServer({
        ...google,
        authorizationEndpoint: "https://attacker.example/authorize",
      } as never),
    ).toThrow("did not remain bound to Google");
  });

  test("requests offline consent without sending Google's unsupported resource parameter", () => {
    // Both quirks are Gmail profile data: `sendResourceParameter: false`
    // suppresses RFC 8707 and `extraAuthorizeParams` carries the offline
    // consent options. The resulting URL is unchanged.
    const gmailProfile = builtInOAuthProfileByKey("official-gmail");
    const authorizationUrl = new URL(
      buildAuthorizationUrl({
        endpoint: google.authorizationEndpoint,
        settings: testSettings({ environment: "test" }) as Settings,
        clientId: "google-client-id",
        redirectUri: "https://api.opengeni.test/v1/integrations/oauth/callback",
        state: "signed-state",
        resource: "https://gmailmcp.googleapis.com/mcp/v1",
        verifier: "test-pkce-verifier",
        scopes: [
          "https://www.googleapis.com/auth/gmail.readonly",
          "https://www.googleapis.com/auth/gmail.compose",
          "https://www.googleapis.com/auth/gmail.modify",
        ],
        resourceParameterSupported: gmailProfile.sendResourceParameter,
        extraParams: gmailProfile.extraAuthorizeParams,
      }),
    );

    expect(authorizationUrl.searchParams.get("resource")).toBeNull();
    expect(authorizationUrl.searchParams.get("access_type")).toBe("offline");
    // Gmail, Drive and Calendar share one Google client: folding in earlier
    // grants would show, and grant to the Gmail token, Drive and Calendar.
    expect(authorizationUrl.searchParams.has("include_granted_scopes")).toBe(false);
    // A person with several Google accounts chooses which one to connect.
    expect(authorizationUrl.searchParams.get("prompt")).toBe("consent select_account");
    expect(authorizationUrl.searchParams.get("scope")?.split(" ")).toEqual([
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/gmail.compose",
      "https://www.googleapis.com/auth/gmail.modify",
    ]);
  });

  test("reconnecting a Google account signs in that account, not the browser's last one", () => {
    for (const [key, metadataKey] of [
      ["official-gmail", "gmailEmail"],
      ["official-drive", "googleDriveEmail"],
      ["official-google-calendar", "googleCalendarEmail"],
    ] as const) {
      const profile = builtInOAuthProfileByKey(key);
      expect(authorizeParamsFor(profile, { [metadataKey]: "me@example.test" })).toEqual({
        access_type: "offline",
        prompt: "consent",
        login_hint: "me@example.test",
      });
      // Google's account ID is preferred once recorded: it still names an
      // account whose email has changed.
      expect(
        authorizeParamsFor(profile, {
          [metadataKey]: "old@example.test",
          googleSubject: "110248495921238986420",
        }),
      ).toEqual({ access_type: "offline", prompt: "consent", login_hint: "110248495921238986420" });
      // A first connection, or an account without a verified email, picks.
      for (const reconnecting of [undefined, {}, { [metadataKey]: "not an email" }]) {
        expect(authorizeParamsFor(profile, reconnecting)).toEqual({
          access_type: "offline",
          prompt: "consent select_account",
        });
      }
    }
    expect(authorizeParamsFor(DEFAULT_OAUTH_PROFILE, { gmailEmail: "me@example.test" })).toBe(
      DEFAULT_OAUTH_PROFILE.extraAuthorizeParams,
    );
  });

  test("cannot be widened beyond the reviewed Gmail scopes by an OAuth start caller", () => {
    const widening = {
      mcpUrl: OFFICIAL_GMAIL_MCP_URL,
      requested: ["https://mail.google.com/"],
      challenged: undefined,
      supported: ["https://mail.google.com/"],
    };
    // A first connection asks only for read access.
    expect(chooseMcpAuthorizeScopes(widening)).toEqual([...OFFICIAL_GMAIL_MCP_BASE_SCOPES]);
    // A reconnect never goes past the reviewed scopes, whatever it holds or asks for.
    expect(
      chooseMcpAuthorizeScopes({
        ...widening,
        reconnectGrantedScopes: [...OFFICIAL_GMAIL_MCP_SCOPES, "https://mail.google.com/"],
      }),
    ).toEqual([...OFFICIAL_GMAIL_MCP_SCOPES]);
  });
});

describe("connections routes", () => {
  test.each(["personal", "workspace"] as const)(
    "prepared MCP agent %s setup uses the causal owner and exact frozen authority",
    async (ownership) => {
      if (!available) throw new Error("Prepared MCP setup requires the PostgreSQL test fixture");
      const workspace = await freshWorkspace();
      const permissions: Permission[] = [
        "workspace:read",
        "connections:read",
        "connections:write",
        "capabilities:manage",
      ];
      await shared!
        .admin`update workspace_memberships set permissions = ${shared!.admin.json(permissions)}
        where workspace_id = ${workspace.workspaceId} and subject_id = 'subject-a'`;
      const session = await createSession(client.db, {
        ...workspace,
        initialMessage: "Connect the requested records server",
        resources: [],
        tools: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        firstPartyMcpPermissions: permissions,
        firstPartyMcpTools: ["custom_mcp_setup_request"],
      });
      const [turn] = await shared!.admin<{ id: string }[]>`insert into session_turns (
        account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id, status, position,
        prompt, model, reasoning_effort, sandbox_backend, execution_generation,
        initiator_kind, initiator_subject_id, initiator_context, initiating_human_subject_id
      ) values (${workspace.accountId}, ${workspace.workspaceId}, ${session.id}, gen_random_uuid(),
        ${`prepared-${randomUUID()}`}, 'running', 0, 'Connect records', 'scripted-model', 'medium', 'none', 1,
        'subject', 'subject-a', '{}'::jsonb, 'subject-a') returning id`;
      const attemptId = randomUUID();
      await shared!.admin.begin(async (tx) => {
        await tx.unsafe("set local opengeni.session_inference_claim = '1'");
        await tx`update sessions set active_turn_id = ${turn!.id}, status = 'running' where id = ${session.id}`;
        await tx`update session_turns set active_attempt_id = ${attemptId} where id = ${turn!.id}`;
        await tx`insert into session_turn_attempts (
          id, account_id, workspace_id, session_id, turn_id, execution_generation, state,
          temporal_workflow_id, temporal_workflow_run_id, temporal_activity_id, verified_control_revision, mcp_approval_policies
        ) values (${attemptId}, ${workspace.accountId}, ${workspace.workspaceId}, ${session.id}, ${turn!.id}, 1,
          'running', 'prepared-fixture', ${`run-${attemptId}`}, ${`activity-${attemptId}`}, 0, '{}'::jsonb)`;
      });
      const authority = {
        ...workspace,
        sessionId: session.id,
        turnId: turn!.id,
        attemptId,
        executionGeneration: 1,
      };
      const catalog = createAttemptToolEnvironment({
        scope: authority,
        generation: 1,
        firstPartyMcpPermissions: permissions,
        definitions: [
          {
            identity: { serverId: "opengeni", toolName: "custom_mcp_setup_request" },
            modelName: "opengeni__custom_mcp_setup_request",
            inputSchema: { type: "object" },
            source: "mcp",
            approval: "none",
            execute: async () => ({ content: [] }),
          },
        ],
      }).catalog;
      await persistAttemptToolCatalog(client.db, catalog);
      const token = await signDelegatedAccessToken(DELEGATION_SECRET, {
        ...authority,
        subjectId: "worker:first-party-mcp",
        principalKind: "agent_attempt",
        permissions: ["codemode:call"],
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      let probes = 0;
      let stopDuringProbe = false;
      const api = appWithDeps(
        {},
        {
          mcpCapabilityProbe: async () => {
            probes += 1;
            if (stopDuringProbe)
              await shared!.admin`update workspace_inference_controls
          set workspace_state = 'paused', revision = revision + 1, workspace_pause_revision = revision + 1
          where workspace_id = ${workspace.workspaceId}`;
            return { toolCount: 2 };
          },
        },
      );
      const directBase = `/v1/workspaces/${workspace.workspaceId}/connect/attempts`;
      const proxyBase = `/v1/workspaces/${workspace.workspaceId}/codemode/sdk/v1/workspaces/site-host`;
      const base = `${proxyBase}/connect/attempts`;
      const configuration = {
        name: "Example MCP",
        endpointUrl: "https://prepared-agent.example.test/mcp",
        headers: [{ name: "Authorization", secret: "key", prefix: "Bearer " }],
        secretFields: [{ id: "key", label: "API key" }],
      };
      const body = {
        providerId: "mcp-headers",
        ownership,
        idempotencyKey: randomUUID(),
        returnUrl: "https://console.example.test/connections",
        mcpSetup: configuration,
      };
      const begin = (input: unknown) =>
        api.request(base, { method: "POST", headers, body: JSON.stringify(input) });
      const response = await begin(body);
      expect(response.status, await response.clone().text()).toBe(200);
      const attempt = await response.json();
      expect(await (await begin(body)).json()).toEqual(attempt);
      const advance = {
        expectedRevision: attempt.revision,
        idempotencyKey: randomUUID(),
        action: { type: "credentials", values: { key: "synthetic-agent-key" } },
      };
      const submit = () =>
        api.request(`${base}/${attempt.id}/advance`, {
          method: "POST",
          headers,
          body: JSON.stringify(advance),
        });
      const connected = await submit();
      expect(connected.status, await connected.clone().text()).toBe(200);
      const receipt = await connected.json();
      expect(receipt).toMatchObject({ state: "complete", integrationInstalled: true, ownership });
      expect(await (await submit()).json()).toEqual(receipt);
      expect(probes).toBe(1);
      const stored = await listConnectionsMetadata(client.db, workspace.workspaceId, "subject-a");
      expect(stored).toHaveLength(1);
      expect(stored[0]!.subjectId).toBe(ownership === "personal" ? "subject-a" : null);
      expect(JSON.stringify(receipt)).not.toContain("synthetic-agent-key");
      expect(
        (
          await begin({
            ...body,
            idempotencyKey: randomUUID(),
            providerId: "mcp-oauth",
            mcpSetup: undefined,
          })
        ).status,
      ).toBe(403);
      expect((await api.request(`${base}/${attempt.id}`, { headers })).status).toBe(200);
      expect(
        (await api.request(`${proxyBase}/connections`, { method: "POST", headers, body: "{}" }))
          .status,
      ).toBe(403);
      const ownerHeaders = { authorization: await bearer(workspace, "subject-a", permissions) };
      expect(
        (await api.request(`${directBase}/${attempt.id}`, { headers: ownerHeaders })).status,
      ).toBe(200);
      expect(
        (
          await api.request(`${directBase}/${attempt.id}`, {
            headers: { authorization: await bearer(workspace, "subject-b", permissions) },
          })
        ).status,
      ).toBe(404);
      await shared!
        .admin`update sessions set first_party_mcp_tools = '[]'::jsonb where id = ${session.id}`;
      expect((await begin({ ...body, idempotencyKey: randomUUID() })).status).toBe(403);
      await shared!
        .admin`update sessions set first_party_mcp_tools = '["custom_mcp_setup_request"]'::jsonb where id = ${session.id}`;
      stopDuringProbe = true;
      const other = await (
        await begin({
          ...body,
          idempotencyKey: randomUUID(),
          mcpSetup: {
            ...configuration,
            endpointUrl: "https://second.example.test/mcp",
          },
        })
      ).json();
      const interrupted = await api.request(`${base}/${other.id}/advance`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ...advance,
          expectedRevision: other.revision,
          idempotencyKey: randomUUID(),
        }),
      });
      expect(interrupted.status, await interrupted.clone().text()).toBe(403);
      expect(
        await listConnectionsMetadata(client.db, workspace.workspaceId, "subject-a"),
      ).toHaveLength(1);
    },
    30_000,
  );

  test("prepared MCP verification failure settles without secrets or partial writes and accepts a corrected submission", async () => {
    if (!available) throw new Error("Prepared MCP setup requires the PostgreSQL test fixture");
    const workspace = await freshWorkspace();
    const permissions: Permission[] = [
      "connections:read",
      "connections:write",
      "capabilities:manage",
    ];
    await shared!
      .admin`update workspace_memberships set permissions = ${shared!.admin.json(permissions)}
      where workspace_id = ${workspace.workspaceId} and subject_id = 'subject-a'`;
    const headers = {
      authorization: await bearer(workspace, "subject-a", permissions),
      "content-type": "application/json",
    };
    let probes = 0;
    const api = appWithDeps(
      {},
      {
        mcpCapabilityProbe: async ({ headers: supplied }: McpCapabilityProbeInput) => {
          probes += 1;
          if (supplied?.["X-API-Key"] !== "synthetic-correct-key")
            throw new Error("Provider reflected synthetic-rejected-key in its error");
          return { toolCount: 0 };
        },
      },
    );
    const base = `/v1/workspaces/${workspace.workspaceId}/connect/attempts`;
    const response = await api.request(base, {
      method: "POST",
      headers,
      body: JSON.stringify({
        providerId: "mcp-headers",
        ownership: "personal",
        idempotencyKey: randomUUID(),
        returnUrl: "https://console.example.test/connections",
        mcpSetup: {
          name: "Example service",
          endpointUrl: "https://prepared.example.test/mcp",
          headers: [{ name: "X-API-Key", secret: "key" }],
          secretFields: [{ id: "key", label: "API key" }],
        },
      }),
    });
    expect(response.status).toBe(200);
    const attempt = await response.json();
    const failedOperation = {
      expectedRevision: attempt.revision,
      idempotencyKey: randomUUID(),
      action: { type: "credentials", values: { key: "synthetic-rejected-key" } },
    };
    const advance = (operation: unknown) =>
      api.request(`${base}/${attempt.id}/advance`, {
        method: "POST",
        headers,
        body: JSON.stringify(operation),
      });
    const failed = await advance(failedOperation);
    expect(failed.status).toBe(200);
    const rejected = await failed.json();
    expect(rejected).toMatchObject({
      revision: attempt.revision + 1,
      state: "credential_input",
      credentialsCommitted: false,
      integrationInstalled: false,
      error: { code: "mcp_verification_failed", retryable: false },
    });
    expect(JSON.stringify(rejected)).not.toContain("synthetic-rejected-key");
    expect(await (await advance(failedOperation)).json()).toEqual(rejected);
    expect(probes).toBe(1);
    expect(
      await listConnectionsMetadata(client.db, workspace.workspaceId, "subject-a"),
    ).toHaveLength(0);
    expect(await listCapabilityInstallations(client.db, workspace.workspaceId)).toHaveLength(0);
    const corrected = await advance({
      expectedRevision: rejected.revision,
      idempotencyKey: randomUUID(),
      action: { type: "credentials", values: { key: "synthetic-correct-key" } },
    });
    expect(corrected.status, await corrected.clone().text()).toBe(200);
    const result = await corrected.json();
    expect(result).toMatchObject({
      state: "complete",
      credentialsCommitted: true,
      integrationInstalled: true,
    });
    expect(result).not.toHaveProperty("error");
    expect(probes).toBe(2);
    expect(
      await listConnectionsMetadata(client.db, workspace.workspaceId, "subject-a"),
    ).toHaveLength(1);
  });

  test("a member finishes prepared MCP setup, and losing connections:write during verification refuses it", async () => {
    if (!available) throw new Error("Prepared MCP setup requires the PostgreSQL test fixture");
    const workspace = await freshWorkspace();
    // A member: connections:write, no capabilities:manage.
    const permissions: Permission[] = ["connections:read", "connections:write"];
    const headers = {
      authorization: await bearer(workspace, "subject-a", permissions),
      "content-type": "application/json",
    };
    let probes = 0;
    let revoke = false;
    const api = appWithDeps(
      {},
      {
        mcpCapabilityProbe: async () => {
          probes += 1;
          if (revoke)
            await shared!
              .admin`update workspace_memberships set permissions = ${shared!.admin.json(["connections:read"])}
              where workspace_id = ${workspace.workspaceId} and subject_id = 'subject-a'`;
          return { toolCount: 1 };
        },
      },
    );
    const base = `/v1/workspaces/${workspace.workspaceId}/connect/attempts`;
    const begin = (endpointUrl: string) =>
      api.request(base, {
        method: "POST",
        headers,
        body: JSON.stringify({
          providerId: "mcp-headers",
          ownership: "workspace",
          idempotencyKey: randomUUID(),
          returnUrl: "https://console.example.test/connections",
          mcpSetup: {
            name: "Example",
            endpointUrl,
            headers: [{ name: "Authorization", secret: "key", prefix: "Bearer " }],
            secretFields: [{ id: "key", label: "API key" }],
          },
        }),
      });
    const advance = async (attempt: { id: string; revision: number }) =>
      api.request(`${base}/${attempt.id}/advance`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          expectedRevision: attempt.revision,
          idempotencyKey: randomUUID(),
          action: { type: "credentials", values: { key: "synthetic-key" } },
        }),
      });

    const admitted = await begin("https://prepared.example.test/mcp");
    expect(admitted.status).toBe(200);
    const finished = await advance(await admitted.json());
    expect(finished.status).toBe(200);
    expect(probes).toBe(1);
    const installations = await listCapabilityInstallations(client.db, workspace.workspaceId);
    expect(installations).toHaveLength(1);
    // A member's setup never chooses tools that run without asking.
    const config = installations[0]!.config as Record<string, unknown>;
    expect([undefined, true]).toContain(config.requireApproval);
    expect(config.autoApprovedTools ?? []).toEqual([]);

    revoke = true;
    const second = await begin("https://prepared-two.example.test/mcp");
    expect(second.status).toBe(200);
    const refused = await advance(await second.json());
    expect(refused.status).toBe(403);
    expect(probes).toBe(2);
    expect(await listCapabilityInstallations(client.db, workspace.workspaceId)).toHaveLength(1);

    // Without connections:write the setup can't start at all.
    expect((await begin("https://prepared-three.example.test/mcp")).status).toBe(403);
    expect(probes).toBe(2);
  });

  test.each(["personal", "workspace"] as const)(
    "prepared MCP %s credential input retains configuration and accepts only requested secrets",
    async (ownership) => {
      if (!available) throw new Error("Prepared MCP setup requires the PostgreSQL test fixture");
      const workspace = await freshWorkspace();
      await shared!.admin`update workspace_memberships
        set permissions = ${shared!.admin.json(["connections:read", "connections:write", "capabilities:manage"])}
        where workspace_id = ${workspace.workspaceId} and subject_id = 'subject-a'`;
      const headers = {
        authorization: await bearer(workspace, "subject-a", [
          "connections:read",
          "connections:write",
          "capabilities:manage",
        ]),
        "content-type": "application/json",
      };
      const probes: McpCapabilityProbeInput[] = [];
      const api = appWithDeps(
        {},
        {
          mcpCapabilityProbe: async (input: McpCapabilityProbeInput) => {
            probes.push(input);
            return { toolCount: 3 };
          },
        },
      );
      const base = `/v1/workspaces/${workspace.workspaceId}/connect/attempts`;
      const mcpSetup = {
        name: "Prepared example",
        endpointUrl: "https://prepared.example.test/tools",
        headers: [
          { name: "Authorization", secret: "key", prefix: "Bearer " },
          { name: "X-Tenant", value: "example" },
        ],
        secretFields: [{ id: "key", label: "API key" }],
      };
      const beginBody = {
        providerId: "mcp-headers",
        ownership,
        returnUrl: "https://console.example.test/connections",
        idempotencyKey: randomUUID(),
        mcpSetup,
      };
      const begin = () =>
        api.request(base, {
          method: "POST",
          headers,
          body: JSON.stringify(beginBody),
        });
      const response = await begin();
      expect(response.status).toBe(200);
      const attempt = await response.json();
      expect(attempt.mcpSetup).toEqual(mcpSetup);
      expect(attempt.ownership).toBe(ownership);
      expect(attempt.nextAction).toEqual({
        type: "credentials",
        fields: [
          { name: "key", label: "API key", required: true, secret: true },
          // The optional name is not a requested secret.
          { name: "connection-label", label: "Name (optional)", required: false, secret: false },
        ],
      });
      expect(await (await begin()).json()).toEqual(attempt);
      expect(await (await api.request(`${base}/${attempt.id}`, { headers })).json()).toEqual(
        attempt,
      );
      const operationId = randomUUID();
      const advance = (values: Record<string, string>) =>
        api.request(`${base}/${attempt.id}/advance`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            expectedRevision: attempt.revision,
            idempotencyKey: operationId,
            action: { type: "credentials", values },
          }),
        });
      for (const values of [
        {},
        { key: "" },
        { key: "synthetic-credential", endpointUrl: "https://other.example.test" },
        { key: "synthetic-credential", headers: "{}" },
        { key: "synthetic-credential\r\nInjected: value" },
      ]) {
        const rejected = await advance(values);
        expect(rejected.status).toBe(422);
        expect(await rejected.text()).not.toContain("synthetic-credential");
      }
      expect(
        await listConnectionsMetadata(client.db, workspace.workspaceId, "subject-a"),
      ).toHaveLength(0);
      const secret = "synthetic-prepared-secret";
      const accepted = await advance({ key: secret });
      expect(accepted.status, await accepted.clone().text()).toBe(200);
      const result = await accepted.json();
      expect(result.credentialsCommitted).toBe(true);
      expect(result.integrationInstalled).toBe(true);
      expect(result.completionRequirement).toBe("integration");
      expect(result.state).toBe("complete");
      expect(result.account.ownership).toBe(ownership);
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(await (await advance({ key: secret })).json()).toEqual(result);
      expect((await advance({ key: "different-synthetic-secret" })).status).toBe(409);
      expect(probes).toHaveLength(1);
      expect(probes[0]?.url).toBe(mcpSetup.endpointUrl);
      expect(probes[0]?.headers).toEqual({
        Authorization: `Bearer ${secret}`,
        "X-Tenant": "example",
      });
      const installations = await listCapabilityInstallations(client.db, workspace.workspaceId);
      expect(installations).toHaveLength(1);
      expect(installations[0]?.config.connectionRef).toMatchObject({
        providerDomain: "prepared.example.test",
        subjectScope: ownership === "personal" ? "subject" : "workspace",
        resource: mcpSetup.endpointUrl,
        kind: "api_key",
      });
      expect(installations[0]?.metadata.mcpConnectivity).toMatchObject({
        status: "ok",
        toolCount: 3,
      });
      expect(installations[0]?.config).not.toHaveProperty("headersEncrypted");
      expect(JSON.stringify(installations)).not.toContain(secret);
      const connections = await listConnectionsMetadata(
        client.db,
        workspace.workspaceId,
        "subject-a",
      );
      expect(connections).toHaveLength(1);
      expect(connections[0]?.subjectId).toBe(ownership === "personal" ? "subject-a" : null);
      expect(connections[0]?.metadata.mcpUrl).toBe(mcpSetup.endpointUrl);
      expect(JSON.stringify(connections)).not.toContain(secret);
      const stored = await loadConnectionCredentialForBroker(client.db, settings, {
        workspaceId: workspace.workspaceId,
        connectionId: result.account.id,
        providerDomain: "prepared.example.test",
        kind: "api_key",
        ...(ownership === "personal" ? { subjectId: "subject-a", allowSubjectOwned: true } : {}),
      });
      expect(stored?.credential).toEqual({
        headers: { Authorization: `Bearer ${secret}`, "X-Tenant": "example" },
      });

      // An explicit account pin made after setup is not permission to turn it
      // back into an all-account selector or to claim a new account is usable.
      const { accountSelection: _selection, ...unpinnedRef } = installations[0]!.config
        .connectionRef as Record<string, unknown>;
      const pinned = await enableCapabilityInstallation(client.db, {
        ...workspace,
        capabilityId: result.mcpCapabilityId,
        kind: "mcp",
        config: { connectionRef: { ...unpinnedRef, connectionId: result.account.id } },
        metadata: {},
      });
      const separate = await (
        await api.request(base, {
          method: "POST",
          headers,
          body: JSON.stringify({ ...beginBody, idempotencyKey: randomUUID() }),
        })
      ).json();
      const refusedPinChange = await api.request(`${base}/${separate.id}/advance`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          expectedRevision: separate.revision,
          idempotencyKey: randomUUID(),
          action: { type: "credentials", values: { key: "synthetic-second-key" } },
        }),
      });
      expect(refusedPinChange.status).toBe(409);
      expect(
        await listConnectionsMetadata(client.db, workspace.workspaceId, "subject-a"),
      ).toHaveLength(1);
      expect(
        (await listCapabilityInstallations(client.db, workspace.workspaceId))[0]?.config,
      ).toEqual(pinned.config);
      const reconnect = await (
        await api.request(base, {
          method: "POST",
          headers,
          body: JSON.stringify({
            ...beginBody,
            idempotencyKey: randomUUID(),
            reconnectAccountId: result.account.id,
          }),
        })
      ).json();
      const replaced = await api.request(`${base}/${reconnect.id}/advance`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          expectedRevision: reconnect.revision,
          idempotencyKey: randomUUID(),
          action: { type: "credentials", values: { key: "synthetic-replacement-key" } },
        }),
      });
      expect(replaced.status).toBe(200);
      expect(await replaced.json()).toMatchObject({
        state: "complete",
        account: { id: result.account.id },
      });
      expect(
        await listConnectionsMetadata(client.db, workspace.workspaceId, "subject-a"),
      ).toHaveLength(1);
      expect(
        (await listCapabilityInstallations(client.db, workspace.workspaceId))[0]?.config,
      ).toEqual(pinned.config);
    },
  );

  test("superseded host registration routes are absent", async () => {
    if (!available) throw new Error("Real database required");
    const workspace = await freshWorkspace();
    const headers = {
      authorization: await bearer(workspace, "subject-a", [
        "connections:read",
        "connections:write",
      ]),
      "content-type": "application/json",
    };
    const api = app();
    const id = crypto.randomUUID();
    for (const path of [
      `/v1/workspaces/${workspace.workspaceId}/host-mcp-bindings`,
      `/v1/workspaces/${workspace.workspaceId}/host-mcp-bindings/${id}`,
      `/v1/workspaces/${workspace.workspaceId}/host-mcp-delegations`,
      `/v1/workspaces/${workspace.workspaceId}/host-mcp-delegations/${id}`,
      `/v1/organizations/${workspace.accountId}/mcp-credential-resolvers/example`,
    ]) {
      for (const method of ["GET", "POST", "PUT"] as const) {
        expect(
          (
            await api.request(path, {
              method,
              headers,
              ...(method === "GET" ? {} : { body: "{}" }),
            })
          ).status,
        ).toBe(404);
      }
    }
  });

  test("account settings inventory includes inactive shared accounts only when explicitly requested", async () => {
    if (!available) throw new Error("Account inventory proof requires the PostgreSQL test fixture");
    const workspace = await freshWorkspace();
    const connection = await createConnection(client.db, {
      ...workspace,
      subjectId: null,
      providerDomain: "mcp.example.test",
      kind: "api_key",
      status: "needs_reauth",
      credentialEncrypted: "encrypted-fixture",
    });
    const headers = { authorization: await bearer(workspace, "subject-a", ["connections:read"]) };
    const api = app();
    const path = `/v1/workspaces/${workspace.workspaceId}/connections/accounts`;
    const active = await api.request(path, { headers });
    expect(active.status).toBe(200);
    expect((await active.json()).connections).toEqual([]);
    const all = await api.request(`${path}?includeInactive=true`, { headers });
    expect(all.status).toBe(200);
    const body = await all.json();
    expect(body.connections.map((row: { id: string }) => row.id)).toEqual([connection.id]);
    expect(body.connections[0].status).toBe("needs_reauth");
    expect(body.connections[0].credentialEncrypted).toBeUndefined();
    expect((await api.request(`${path}?includeInactive=invalid`, { headers })).status).toBe(400);
    expect(
      (
        await api.request(`${path}?includeInactive=true`, {
          headers: { authorization: await bearer(workspace, "subject-a", ["sessions:read"]) },
        })
      ).status,
    ).toBe(403);
  });

  test("manual connection ownership defaults to workspace and personal binds only the caller", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const headers = {
      authorization: await bearer(workspace, "subject-a", [
        "connections:read",
        "connections:write",
      ]),
      "content-type": "application/json",
    };
    const create = (body: Record<string, unknown>) =>
      app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          providerDomain: "api.example.com",
          kind: "api_key",
          credential: { headers: { authorization: "Bearer fixture" } },
          ...body,
        }),
      });

    const defaultWorkspace = await create({});
    expect(defaultWorkspace.status).toBe(201);
    expect(
      (
        (await defaultWorkspace.json()) as {
          connection: { subjectId: string | null };
        }
      ).connection.subjectId,
    ).toBeNull();

    const explicitPersonal = await create({
      providerDomain: "personal-api.example.com",
      ownership: "personal",
    });
    expect(explicitPersonal.status).toBe(201);
    expect(
      (
        (await explicitPersonal.json()) as {
          connection: { subjectId: string | null };
        }
      ).connection.subjectId,
    ).toBe("subject-a");

    const contradictory = await create({
      providerDomain: "contradictory.example.com",
      ownership: "workspace",
      subjectId: "subject-a",
    });
    expect(contradictory.status).toBe(422);
    expect(await contradictory.text()).toContain(
      "ownership and subjectId describe different connection owners",
    );
  });

  test("a brokered api_key credential must carry headers or placements", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const headers = {
      authorization: await bearer(workspace, "subject-a", [
        "connections:read",
        "connections:write",
      ]),
      "content-type": "application/json",
    };
    const create = (credential: Record<string, unknown>) =>
      app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
        method: "POST",
        headers,
        body: JSON.stringify({ providerDomain: "api.example.com", kind: "api_key", credential }),
      });

    const bare = await create({ apiKey: "Token fixture" });
    expect(bare.status).toBe(422);
    const bareText = await bare.text();
    expect(bareText).toContain("headers");
    expect(bareText).not.toContain("Token fixture");

    const placed = await create({
      placements: [
        { carrier: "header", name: "Authorization", value: "fixture", prefix: "Token " },
      ],
    });
    expect(placed.status).toBe(201);
    const { connection } = (await placed.json()) as { connection: { id: string } };

    const rotate = (credential: Record<string, unknown>) =>
      app().request(`/v1/workspaces/${workspace.workspaceId}/connections/${connection.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ credential }),
      });
    expect((await rotate({ apiKey: "Token rotated" })).status).toBe(422);
    expect((await rotate({ headers: { Authorization: "Token rotated" } })).status).toBe(200);
  });

  test("the MCP OAuth callback refuses a legacy in-flight personal state", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const as = startFakeAuthorizationServer({
      clientIdMetadataDocumentSupported: true,
      scopesSupported: ["documents:read"],
    });
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource", scope="documents:read"`,
    });
    try {
      const response = await app().request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-a", ["connections:write"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            providerDomain: "mcp.example.com",
            mcpUrl: mcp.url,
            ownership: "personal",
            returnPath: "/integrations",
          }),
        },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { state: string };
      const payload = await readReferencedOAuthState(body.state);
      expect(payload.ownership).toBe("personal");
      expect(payload.personalOwnerVerified).toBe(true);

      // An older deployment signed no `personalOwnerVerified` claim, and the
      // legacy decode reads a missing `ownership` as "personal". The callback
      // has no live principal, so the signed claim is what it enforces.
      const { personalOwnerVerified: _dropped, ...legacyPayload } = payload;
      const refused = await publicApp(client.db, {
        webBaseUrl: "http://127.0.0.1:3000",
      }).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(
          createSignedState(STATE_SECRET, legacyPayload),
        )}`,
      );
      expect(refused.status).toBe(302);
      const refusedLocation = refused.headers.get("location")!;
      expect(refusedLocation).toContain("integration_oauth=error");
      expect(refusedLocation).toContain("stage=state_verify");
      // Refused before any provider traffic, and no row was written.
      expect(as.tokenRequests).toHaveLength(0);
      expect(await listConnectionsMetadata(client.db, workspace.workspaceId, "subject-a")).toEqual(
        [],
      );

      // Positive control: the identical hand-minted state with the claim
      // restored gets past state_verify, so the claim is the only difference.
      const accepted = await publicApp(client.db, {
        webBaseUrl: "http://127.0.0.1:3000",
      }).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(
          createSignedState(STATE_SECRET, { ...legacyPayload, personalOwnerVerified: true }),
        )}`,
      );
      const acceptedLocation = accepted.headers.get("location")!;
      expect(acceptedLocation).toContain("integration_oauth=success");
      expect(acceptedLocation).toContain("ownership=personal");
    } finally {
      mcp.close();
      as.close();
    }
  });

  test("the social start stamps the claim from the live principal, not a constant", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const socialApp = app({
      socialOauthClientsJson: JSON.stringify({ x: { clientId: "x-client", clientSecret: "s" } }),
    });
    const start = async (principalKind: "human_session" | "service") => {
      const response = await socialApp.request(
        `/v1/workspaces/${workspace.workspaceId}/social/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(
              workspace,
              "subject-a",
              // Workspace ownership needs workspace:admin on this route.
              ["connections:write", "workspace:read", "workspace:admin"],
              principalKind,
            ),
            "content-type": "application/json",
          },
          // Workspace ownership, which BOTH principals may request - so the
          // route's personal fence never fires and the only thing under test is
          // whether the signed claim tracks the principal.
          body: JSON.stringify({ provider: "x", ownership: "workspace" }),
        },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { state: string };
      return await readReferencedOAuthState(body.state);
    };

    expect((await start("human_session")).personalOwnerVerified).toBe(true);
    // A constant `true` here would silently pre-authorize personal ownership on
    // any future state this machine principal mints.
    expect((await start("service")).personalOwnerVerified).toBe(false);
  });

  test("social OAuth start and callback both refuse a machine personal owner", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    // Start fence: a non-human principal explicitly asking for personal.
    const refusedStart = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/social/oauth/start`,
      {
        method: "POST",
        headers: {
          authorization: await bearer(
            workspace,
            "subject-a",
            ["connections:write", "workspace:read"],
            "service",
          ),
          "content-type": "application/json",
        },
        body: JSON.stringify({ provider: "x", ownership: "personal" }),
      },
    );
    expect(refusedStart.status).toBe(422);
    expect(await refusedStart.text()).toContain("requires an authenticated human");

    // Callback fence: a legacy in-flight personal state carries no claim. The
    // fence runs before the grant re-check and before any provider traffic.
    const legacyState = createSignedState(STATE_SECRET, {
      kind: "social_oauth",
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      subjectId: "subject-a",
      ownership: "personal",
      provider: "x",
      scopes: ["tweet.read"],
      returnPath: "/integrations",
    });
    const refusedCallback = await publicApp(client.db, {
      webBaseUrl: "http://127.0.0.1:3000",
    }).request(`/v1/social/oauth/callback?code=abc&state=${encodeURIComponent(legacyState)}`);
    expect(refusedCallback.status).toBe(302);
    expect(refusedCallback.headers.get("location")).toContain("social_oauth=error");
    expect(refusedCallback.headers.get("location")).toContain("reason=not_authorized");
  });

  test("a non-human principal cannot own a personal connection on any create path", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const headers = {
      authorization: await bearer(
        workspace,
        "service-subject",
        ["connections:read", "connections:write"],
        "service",
      ),
      "content-type": "application/json",
    };

    // Manual create: workspace ownership still works, personal is refused.
    const workspaceOwned = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          providerDomain: "api.example.com",
          kind: "api_key",
          credential: { headers: { authorization: "Bearer fixture" } },
        }),
      },
    );
    expect(workspaceOwned.status).toBe(201);
    const personal = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        providerDomain: "personal-api.example.com",
        kind: "api_key",
        ownership: "personal",
        credential: { headers: { authorization: "Bearer fixture" } },
      }),
    });
    expect(personal.status).toBe(422);
    expect(await personal.text()).toContain("requires an authenticated human");

    // Gmail is personal-only, so a non-human principal is refused outright
    // rather than silently downgraded to the ownership its profile forbids.
    const gmail = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          providerDomain: "gmailmcp.googleapis.com",
          mcpUrl: OFFICIAL_GMAIL_MCP_URL,
        }),
      },
    );
    expect(gmail.status).toBe(422);
    expect(await gmail.text()).toContain("requires an authenticated human");
  });

  test("manual api_key create/list/get/revoke is permission-gated and never returns secret material", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const headers = {
      authorization: await bearer(workspace, "subject-a", [
        "connections:read",
        "connections:write",
      ]),
      "content-type": "application/json",
    };

    const created = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        providerDomain: "api.example.com",
        kind: "api_key",
        credential: { headers: { authorization: "Bearer X" } },
        grantedScopes: ["read"],
        metadata: { label: "Example API" },
      }),
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      connection: { id: string; providerDomain: string; status: string };
    };
    expect(createdBody.connection.providerDomain).toBe("api.example.com");
    expect(JSON.stringify(createdBody)).not.toContain("Bearer X");

    const loaded = await loadConnectionCredentialForBroker(client.db, settings, {
      workspaceId: workspace.workspaceId,
      connectionId: createdBody.connection.id,
      providerDomain: "api.example.com",
      allowSubjectOwned: false,
    });
    expect(loaded?.credential).toEqual({
      headers: { authorization: "Bearer X" },
    });

    const listed = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      headers: {
        authorization: await bearer(workspace, "subject-a", ["connections:read"]),
      },
    });
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as {
      connections: Array<{ id: string }>;
    };
    expect(listedBody.connections.map((connection) => connection.id)).toContain(
      createdBody.connection.id,
    );
    expect(JSON.stringify(listedBody)).not.toContain("Bearer X");

    const fetched = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${createdBody.connection.id}`,
      {
        headers: {
          authorization: await bearer(workspace, "subject-a", ["connections:read"]),
        },
      },
    );
    expect(fetched.status).toBe(200);
    expect(JSON.stringify(await fetched.json())).not.toContain("Bearer X");

    const denied = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers: {
        authorization: await bearer(workspace, "subject-a", ["connections:read"]),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        providerDomain: "blocked.example.com",
        kind: "api_key",
        credential: { headers: { authorization: "Bearer DENIED" } },
      }),
    });
    expect(denied.status).toBe(403);

    const revoked = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${createdBody.connection.id}`,
      {
        method: "DELETE",
        headers: {
          authorization: await bearer(workspace, "subject-a", ["connections:write"]),
        },
      },
    );
    expect(revoked.status).toBe(200);
    expect(((await revoked.json()) as { connection: { status: string } }).connection.status).toBe(
      "revoked",
    );
  });

  test("a connection's name is set on create and renamed on its own without a new version", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const writer = {
      authorization: await bearer(workspace, "subject-a", [
        "connections:read",
        "connections:write",
      ]),
      "content-type": "application/json",
    };
    const base = `/v1/workspaces/${workspace.workspaceId}/connections`;
    const create = async (label?: string) => {
      const response = await app().request(base, {
        method: "POST",
        headers: writer,
        body: JSON.stringify({
          providerDomain: "mcp.example.com",
          kind: "api_key",
          ownership: "personal",
          credential: { headers: { authorization: `Bearer ${randomUUID()}` } },
          metadata: { mcpUrl: "https://mcp.example.com/mcp" },
          ...(label === undefined ? {} : { label }),
        }),
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { connection: ConnectionMetadata }).connection;
    };
    const rename = (id: string, body: Record<string, unknown>, headers = writer) =>
      app().request(`${base}/${id}`, { method: "PATCH", headers, body: JSON.stringify(body) });

    const named = await create("  Team\ninbox ");
    expect(named.label).toBe("Team inbox");
    const unnamed = await create();
    expect(unnamed.label).toBeUndefined();
    expect((await create("   ")).label).toBeUndefined();

    const renamed = await rename(unnamed.id, {
      label: "Read-only key",
      expectedVersion: unnamed.version,
    });
    expect(renamed.status).toBe(200);
    const renamedBody = ((await renamed.json()) as { connection: ConnectionMetadata }).connection;
    expect(renamedBody.label).toBe("Read-only key");
    // Display only: the credential's version (and authority) stay as they were.
    expect(renamedBody.version).toBe(unnamed.version);
    const [authority] = await shared!.admin<{ authority_generation: string }[]>`
      select authority_generation::text from connections where id = ${unnamed.id}::uuid`;
    expect(authority?.authority_generation).toBe("1");
    const listed = (await (await app().request(base, { headers: writer })).json()) as {
      connections: ConnectionMetadata[];
    };
    expect(listed.connections.find((connection) => connection.id === unnamed.id)?.label).toBe(
      "Read-only key",
    );

    // null removes the name.
    const cleared = await rename(unnamed.id, { label: null });
    expect(cleared.status).toBe(200);
    expect(
      ((await cleared.json()) as { connection: ConnectionMetadata }).connection.label,
    ).toBeUndefined();

    // A rename never rides along with another change.
    expect(
      (await rename(named.id, { label: "Other", metadata: { mcpUrl: "https://x.example.com" } }))
        .status,
    ).toBe(422);
    // Too long is refused, not cut silently.
    expect((await rename(named.id, { label: "x".repeat(81) })).status).toBe(400);
    // A stale version is refused; a missing connection is not found.
    expect(
      (await rename(named.id, { label: "Other", expectedVersion: named.version + 5 })).status,
    ).toBe(409);
    expect((await rename(randomUUID(), { label: "Other" })).status).toBe(404);
    // Any other update refuses a stale version too, and changes nothing.
    const credential = { headers: { authorization: `Bearer ${randomUUID()}` } };
    expect(
      (await rename(named.id, { credential, expectedVersion: named.version + 5 })).status,
    ).toBe(409);
    const updated = await rename(named.id, { credential, expectedVersion: named.version });
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as { connection: ConnectionMetadata }).connection.version).toBe(
      named.version + 1,
    );
    // Another person's own connection is not theirs to name.
    const other = {
      authorization: await bearer(workspace, "subject-b", [
        "connections:read",
        "connections:write",
      ]),
      "content-type": "application/json",
    };
    expect((await rename(named.id, { label: "Mine now" }, other)).status).toBe(404);
    // Reading needs no more than before; renaming needs connections:write.
    const reader = {
      authorization: await bearer(workspace, "subject-a", ["connections:read"]),
      "content-type": "application/json",
    };
    expect((await rename(named.id, { label: "Other" }, reader)).status).toBe(403);
    const [stored] = await shared!.admin<{ label: string | null }[]>`
      select label from connections where id = ${named.id}::uuid`;
    expect(stored?.label).toBe("Team inbox");
  });

  test("Gateway creates converge and disconnect revokes every legacy active duplicate", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const headers = {
      authorization: await bearer(workspace, "subject-a", [
        "connections:read",
        "connections:write",
        // Workspace model-provider keys are a settings action.
        "capabilities:manage",
      ]),
      "content-type": "application/json",
    };
    const body = (apiKey: string, operationId: string) =>
      JSON.stringify({
        providerDomain: VERCEL_AI_GATEWAY_CONNECTION_DOMAIN,
        kind: "api_key",
        credential: { apiKey },
        grantedScopes: [],
        metadata: {
          credentialRole: VERCEL_AI_GATEWAY_CONNECTION_ROLE,
          credentialLabel: "Vercel AI Gateway",
        },
        operationId,
      });

    // A Member can connect their own accounts but not set the workspace's model provider.
    const memberDenied = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections`,
      {
        method: "POST",
        headers: {
          authorization: await bearer(workspace, "subject-member", [
            "connections:read",
            "connections:write",
          ]),
          "content-type": "application/json",
        },
        body: body("gateway-member", randomUUID()),
      },
    );
    expect(memberDenied.status).toBe(403);
    expect(await memberDenied.text()).toContain("capabilities:manage");

    const firstOperationId = randomUUID();
    const first = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers,
      body: body("gateway-first", firstOperationId),
    });
    expect(first.status).toBe(201);
    const firstConnection = (await first.json()) as {
      connection: {
        id: string;
        version: number;
        metadata: Record<string, unknown>;
      };
    };
    // Nor replace or disconnect the workspace's provider key someone else set.
    const memberAuthorization = await bearer(workspace, "subject-member", [
      "connections:read",
      "connections:write",
    ]);
    const memberRotate = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${firstConnection.connection.id}`,
      {
        method: "PATCH",
        headers: { authorization: memberAuthorization, "content-type": "application/json" },
        body: JSON.stringify({ credential: { apiKey: "gateway-member-rotate" } }),
      },
    );
    expect(memberRotate.status).toBe(403);
    expect(await memberRotate.text()).toContain("capabilities:manage");
    const memberDisconnect = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${firstConnection.connection.id}`,
      { method: "DELETE", headers: { authorization: memberAuthorization } },
    );
    expect(memberDisconnect.status).toBe(403);
    expect(await memberDisconnect.text()).toContain("capabilities:manage");
    expect(
      firstConnection.connection.metadata[VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_ID_METADATA_KEY],
    ).toBeUndefined();
    expect(
      firstConnection.connection.metadata[
        VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY
      ],
    ).toBeUndefined();
    const readOnlyList = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections`,
      {
        headers: {
          authorization: await bearer(workspace, "subject-b", ["connections:read"]),
        },
      },
    );
    expect(readOnlyList.status).toBe(200);
    const listedGateway = (
      (await readOnlyList.json()) as {
        connections: Array<{ id: string; metadata: Record<string, unknown> }>;
      }
    ).connections.find((connection) => connection.id === firstConnection.connection.id);
    expect(listedGateway?.metadata[VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_ID_METADATA_KEY]).toBe(
      undefined,
    );
    expect(
      listedGateway?.metadata[VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY],
    ).toBeUndefined();

    const retried = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers,
      body: body("gateway-first", firstOperationId),
    });
    expect(retried.status).toBe(201);
    const retriedConnection = (await retried.json()) as {
      connection: { id: string };
    };
    expect(retriedConnection.connection.id).toBe(firstConnection.connection.id);
    expect(
      (
        await loadConnectionCredentialForBroker(client.db, settings, {
          workspaceId: workspace.workspaceId,
          connectionId: firstConnection.connection.id,
          providerDomain: VERCEL_AI_GATEWAY_CONNECTION_DOMAIN,
          kind: "api_key",
          allowSubjectOwned: false,
        })
      )?.credential,
    ).toEqual({ apiKey: "gateway-first" });

    const conflictingCreateReplay = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections`,
      {
        method: "POST",
        headers,
        body: body("must-not-overwrite-replayed-operation", firstOperationId),
      },
    );
    expect(conflictingCreateReplay.status).toBe(409);
    expect(
      await loadWorkspaceVercelAiGatewayApiKey(client.db, settings, workspace.workspaceId),
    ).toBe("gateway-first");

    const conflictingCreate = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections`,
      {
        method: "POST",
        headers,
        body: body("must-not-overwrite-active", randomUUID()),
      },
    );
    expect(conflictingCreate.status).toBe(409);
    expect(
      await loadWorkspaceVercelAiGatewayApiKey(client.db, settings, workspace.workspaceId),
    ).toBe("gateway-first");

    const legacyDuplicate = await createConnection(client.db, {
      ...workspace,
      subjectId: null,
      providerDomain: VERCEL_AI_GATEWAY_CONNECTION_DOMAIN,
      kind: "api_key",
      credentialEncrypted: encryptEnvironmentValue(
        rawKey,
        JSON.stringify({ apiKey: "legacy-hidden" }),
      ),
      metadata: {
        credentialRole: VERCEL_AI_GATEWAY_CONNECTION_ROLE,
        credentialLabel: "Vercel AI Gateway",
      },
      createdBySubjectId: "subject-a",
    });
    expect(legacyDuplicate.id).not.toBe(firstConnection.connection.id);

    const generic = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        providerDomain: "api.example.com",
        kind: "api_key",
        credential: { headers: { authorization: "Bearer generic" } },
      }),
    });
    expect(generic.status).toBe(201);
    const genericId = ((await generic.json()) as { connection: { id: string } }).connection.id;
    const convertGeneric = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${genericId}`,
      {
        method: "PATCH",
        headers,
        body: body("must-not-convert-generic-row", randomUUID()),
      },
    );
    expect(convertGeneric.status).toBe(422);

    const identityChange = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${firstConnection.connection.id}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          providerDomain: "api.example.com",
          credential: { apiKey: "must-not-escape-gateway-authority" },
        }),
      },
    );
    expect(identityChange.status).toBe(422);

    const rotateOperationId = randomUUID();
    const rotateBody = (apiKey: string) =>
      JSON.stringify({
        status: "active",
        credential: { apiKey },
        metadata: { credentialLabel: "Rotated Vercel AI Gateway" },
        expectedVersion: firstConnection.connection.version,
        operationId: rotateOperationId,
      });
    const patched = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${firstConnection.connection.id}`,
      {
        method: "PATCH",
        headers,
        body: rotateBody("gateway-patch"),
      },
    );
    expect(patched.status).toBe(200);
    const patchedConnection = (await patched.json()) as {
      connection: {
        id: string;
        version: number;
        metadata: Record<string, unknown>;
      };
    };
    expect(patchedConnection.connection.id).not.toBe(firstConnection.connection.id);
    expect(
      patchedConnection.connection.metadata[VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_ID_METADATA_KEY],
    ).toBeUndefined();
    expect(
      await loadWorkspaceVercelAiGatewayApiKey(client.db, settings, workspace.workspaceId),
    ).toBe("gateway-patch");

    const replayedPatch = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${firstConnection.connection.id}`,
      { method: "PATCH", headers, body: rotateBody("gateway-patch") },
    );
    expect(replayedPatch.status).toBe(200);
    expect(((await replayedPatch.json()) as { connection: { id: string } }).connection.id).toBe(
      patchedConnection.connection.id,
    );

    const conflictingPatchReplay = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${firstConnection.connection.id}`,
      {
        method: "PATCH",
        headers,
        body: rotateBody("must-not-overwrite-replayed-rotation"),
      },
    );
    expect(conflictingPatchReplay.status).toBe(409);
    expect(
      await loadWorkspaceVercelAiGatewayApiKey(client.db, settings, workspace.workspaceId),
    ).toBe("gateway-patch");
    const rowsAfterPatch = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, null)
    ).filter(
      (connection) =>
        connection.providerDomain === VERCEL_AI_GATEWAY_CONNECTION_DOMAIN &&
        connection.kind === "api_key" &&
        connection.metadata.credentialRole === VERCEL_AI_GATEWAY_CONNECTION_ROLE,
    );
    expect(rowsAfterPatch.filter((connection) => connection.status === "active")).toHaveLength(1);
    expect(
      rowsAfterPatch.find((connection) => connection.id === firstConnection.connection.id)?.status,
    ).toBe("revoked");
    expect(rowsAfterPatch.find((connection) => connection.id === legacyDuplicate.id)?.status).toBe(
      "revoked",
    );
    expect(
      rowsAfterPatch.find((connection) => connection.id === patchedConnection.connection.id)
        ?.status,
    ).toBe("active");

    const disconnected = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${patchedConnection.connection.id}`,
      { method: "DELETE", headers },
    );
    expect(disconnected.status).toBe(200);
    const concurrentReplay = await revokeWorkspaceVercelAiGatewayConnections(client.db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      connectionId: patchedConnection.connection.id,
      expectedVersion: patchedConnection.connection.version,
      updatedBySubjectId: "subject-a",
    });
    expect(concurrentReplay).toMatchObject({ status: "revoked" });
    const gatewayRows = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, null)
    ).filter(
      (connection) =>
        connection.providerDomain === VERCEL_AI_GATEWAY_CONNECTION_DOMAIN &&
        connection.kind === "api_key" &&
        connection.metadata.credentialRole === VERCEL_AI_GATEWAY_CONNECTION_ROLE,
    );
    expect(gatewayRows.map((connection) => connection.id).sort()).toEqual(
      [firstConnection.connection.id, legacyDuplicate.id, patchedConnection.connection.id].sort(),
    );
    expect(gatewayRows.every((connection) => connection.status === "revoked")).toBe(true);

    const reconnected = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers,
      body: body("gateway-after-disconnect", randomUUID()),
    });
    expect(reconnected.status).toBe(201);
    const reconnectedId = ((await reconnected.json()) as { connection: { id: string } }).connection
      .id;
    expect(reconnectedId).not.toBe(legacyDuplicate.id);

    const replayedOriginalCreate = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections`,
      { method: "POST", headers, body: body("gateway-first", firstOperationId) },
    );
    expect(replayedOriginalCreate.status).toBe(409);
    expect(
      await loadWorkspaceVercelAiGatewayApiKey(client.db, settings, workspace.workspaceId),
    ).toBe("gateway-after-disconnect");

    const stalePatch = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${firstConnection.connection.id}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          status: "active",
          credential: { apiKey: "must-not-overwrite-reconnect" },
          expectedVersion: patchedConnection.connection.version,
          operationId: randomUUID(),
        }),
      },
    );
    expect(stalePatch.status).toBe(409);

    const replayedDisconnect = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${patchedConnection.connection.id}`,
      { method: "DELETE", headers },
    );
    expect(replayedDisconnect.status).toBe(200);
    const staleGenerationDisconnect = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${firstConnection.connection.id}`,
      { method: "DELETE", headers },
    );
    expect(staleGenerationDisconnect.status).toBe(200);
    expect(
      await loadWorkspaceVercelAiGatewayApiKey(client.db, settings, workspace.workspaceId),
    ).toBe("gateway-after-disconnect");
    expect(
      await getConnectionMetadata(client.db, workspace.workspaceId, reconnectedId, "subject-a"),
    ).toMatchObject({ status: "active" });
  });

  test("OpenRouter uses an independent workspace API-key generation and provider-specific receipts", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const headers = {
      authorization: await bearer(workspace, "subject-a", [
        "connections:read",
        "connections:write",
        "capabilities:manage",
      ]),
      "content-type": "application/json",
    };
    const createOperationId = randomUUID();
    const openRouterBody = (apiKey: string, operationId: string) =>
      JSON.stringify({
        providerDomain: WORKSPACE_OPENROUTER_CONNECTION_DOMAIN,
        kind: "api_key",
        credential: { apiKey },
        grantedScopes: [],
        metadata: {
          credentialRole: WORKSPACE_OPENROUTER_CONNECTION_ROLE,
          credentialLabel: "OpenRouter",
        },
        operationId,
      });
    const created = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers,
      body: openRouterBody("openrouter-first", createOperationId),
    });
    expect(created.status).toBe(201);
    const createdConnection = (await created.json()) as {
      connection: {
        id: string;
        version: number;
        metadata: Record<string, unknown>;
      };
    };
    expect(
      createdConnection.connection.metadata[OPENROUTER_CREDENTIAL_OPERATION_ID_METADATA_KEY],
    ).toBeUndefined();
    expect(
      createdConnection.connection.metadata[OPENROUTER_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY],
    ).toBeUndefined();
    expect(await loadWorkspaceOpenRouterApiKey(client.db, settings, workspace.workspaceId)).toBe(
      "openrouter-first",
    );

    const replay = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers,
      body: openRouterBody("openrouter-first", createOperationId),
    });
    expect(replay.status).toBe(201);
    expect(((await replay.json()) as { connection: { id: string } }).connection.id).toBe(
      createdConnection.connection.id,
    );
    const conflictingReplay = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections`,
      {
        method: "POST",
        headers,
        body: openRouterBody("must-not-overwrite", createOperationId),
      },
    );
    expect(conflictingReplay.status).toBe(409);

    const gateway = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        providerDomain: VERCEL_AI_GATEWAY_CONNECTION_DOMAIN,
        kind: "api_key",
        credential: { apiKey: "gateway-independent" },
        metadata: { credentialRole: VERCEL_AI_GATEWAY_CONNECTION_ROLE },
        operationId: randomUUID(),
      }),
    });
    expect(gateway.status).toBe(201);

    const rotateOperationId = randomUUID();
    const rotateBody = JSON.stringify({
      status: "active",
      credential: { apiKey: "openrouter-rotated" },
      expectedVersion: createdConnection.connection.version,
      operationId: rotateOperationId,
    });
    const rotated = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${createdConnection.connection.id}`,
      { method: "PATCH", headers, body: rotateBody },
    );
    expect(rotated.status).toBe(200);
    const rotatedConnection = (await rotated.json()) as {
      connection: {
        id: string;
        version: number;
        metadata: Record<string, unknown>;
      };
    };
    expect(rotatedConnection.connection.id).not.toBe(createdConnection.connection.id);
    expect(
      rotatedConnection.connection.metadata[OPENROUTER_CREDENTIAL_OPERATION_ID_METADATA_KEY],
    ).toBeUndefined();
    expect(
      rotatedConnection.connection.metadata[OPENROUTER_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY],
    ).toBeUndefined();
    const replayedRotate = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${createdConnection.connection.id}`,
      { method: "PATCH", headers, body: rotateBody },
    );
    expect(replayedRotate.status).toBe(200);
    expect(((await replayedRotate.json()) as { connection: { id: string } }).connection.id).toBe(
      rotatedConnection.connection.id,
    );
    expect(await loadWorkspaceOpenRouterApiKey(client.db, settings, workspace.workspaceId)).toBe(
      "openrouter-rotated",
    );
    expect(
      await loadWorkspaceVercelAiGatewayApiKey(client.db, settings, workspace.workspaceId),
    ).toBe("gateway-independent");

    const removed = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${rotatedConnection.connection.id}`,
      { method: "DELETE", headers },
    );
    expect(removed.status).toBe(200);
    expect(
      await loadWorkspaceOpenRouterApiKey(client.db, settings, workspace.workspaceId),
    ).toBeNull();
    expect(
      await loadWorkspaceVercelAiGatewayApiKey(client.db, settings, workspace.workspaceId),
    ).toBe("gateway-independent");
  });

  test("providerDomain is canonicalized on create and update", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const headers = {
      authorization: await bearer(workspace, "subject-a", [
        "connections:read",
        "connections:write",
      ]),
      "content-type": "application/json",
    };
    const created = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        providerDomain: "WWW.Example.COM",
        kind: "api_key",
        ownership: "personal",
        credential: { headers: { authorization: "Bearer X" } },
      }),
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      connection: { id: string; providerDomain: string };
    };
    expect(createdBody.connection.providerDomain).toBe("example.com");

    const updated = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${createdBody.connection.id}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ providerDomain: "  WWW.Other-Example.COM  " }),
      },
    );
    expect(updated.status).toBe(200);
    expect(
      ((await updated.json()) as { connection: { providerDomain: string } }).connection
        .providerDomain,
    ).toBe("other-example.com");
  });

  test("retargeting a shared connection requires integration administration and a new credential", async () => {
    if (!available) throw new Error("Shared connection retargeting requires PostgreSQL");
    const workspace = await freshWorkspace();
    const adminPermissions: Permission[] = [
      "connections:read",
      "connections:write",
      "capabilities:manage",
    ];
    await shared!
      .admin`update workspace_memberships set permissions = ${shared!.admin.json(adminPermissions)}
        where workspace_id = ${workspace.workspaceId} and subject_id = 'subject-a'`;
    const adminHeaders = {
      authorization: await bearer(workspace, "subject-a", adminPermissions),
      "content-type": "application/json",
    };
    const memberHeaders = {
      authorization: await bearer(workspace, "subject-b", [
        "connections:read",
        "connections:write",
      ]),
      "content-type": "application/json",
    };
    const originalMetadata = { mcpUrl: "https://service.example.test/mcp" };
    const created = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        providerDomain: "service.example.test",
        kind: "api_key",
        credential: { headers: { "x-api-key": "shared-fixture" } },
        metadata: originalMetadata,
      }),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const { connection } = (await created.json()) as {
      connection: { id: string; subjectId: string | null };
    };
    expect(connection.subjectId).toBeNull();
    const patch = (headers: Record<string, string>, body: Record<string, unknown>) =>
      app().request(`/v1/workspaces/${workspace.workspaceId}/connections/${connection.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify(body),
      });
    const storedRow = async () => {
      const [row] = await shared!.admin<
        { provider_domain: string; kind: string; metadata: Record<string, unknown> }[]
      >`select provider_domain, kind, metadata from connections where id = ${connection.id}`;
      return row!;
    };

    for (const body of [
      { providerDomain: "elsewhere.example.test" },
      { metadata: { mcpUrl: "https://elsewhere.example.test/mcp" } },
      { metadata: { ...originalMetadata, resource: "https://elsewhere.example.test/" } },
      { kind: "delegated" },
      {
        providerDomain: "elsewhere.example.test",
        metadata: { mcpUrl: "https://elsewhere.example.test/mcp" },
        credential: { headers: { "x-api-key": "member-fixture" } },
      },
    ]) {
      const denied = await patch(memberHeaders, body);
      expect(denied.status, await denied.clone().text()).toBe(403);
    }
    expect(await storedRow()).toMatchObject({
      provider_domain: "service.example.test",
      kind: "api_key",
      metadata: originalMetadata,
    });

    // Edits that keep the destination are still open to members.
    const renamed = await patch(memberHeaders, {
      metadata: { ...originalMetadata, displayName: "Renamed" },
    });
    expect(renamed.status, await renamed.clone().text()).toBe(200);
    expect((await storedRow()).metadata).toEqual({ ...originalMetadata, displayName: "Renamed" });

    const adminWithoutCredential = await patch(adminHeaders, {
      providerDomain: "moved.example.test",
      metadata: { mcpUrl: "https://moved.example.test/mcp" },
    });
    expect(adminWithoutCredential.status).toBe(400);
    expect((await storedRow()).provider_domain).toBe("service.example.test");

    const moved = await patch(adminHeaders, {
      providerDomain: "moved.example.test",
      metadata: { mcpUrl: "https://moved.example.test/mcp" },
      credential: { headers: { "x-api-key": "moved-fixture" } },
    });
    expect(moved.status, await moved.clone().text()).toBe(200);
    expect(await storedRow()).toMatchObject({
      provider_domain: "moved.example.test",
      metadata: { mcpUrl: "https://moved.example.test/mcp" },
    });

    // A member's own personal connection keeps its existing edit behaviour.
    const personal = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({
        providerDomain: "personal.example.test",
        kind: "api_key",
        ownership: "personal",
        credential: { headers: { "x-api-key": "personal-fixture" } },
      }),
    });
    expect(personal.status, await personal.clone().text()).toBe(201);
    const personalId = ((await personal.json()) as { connection: { id: string } }).connection.id;
    const personalMoved = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${personalId}`,
      {
        method: "PATCH",
        headers: memberHeaders,
        body: JSON.stringify({ providerDomain: "personal-moved.example.test" }),
      },
    );
    expect(personalMoved.status, await personalMoved.clone().text()).toBe(200);
  });

  test("a providerDomain that canonicalizes to empty is rejected, not stored blank", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const headers = {
      authorization: await bearer(workspace, "subject-a", [
        "connections:read",
        "connections:write",
      ]),
      "content-type": "application/json",
    };
    // "   " passes the contract's min(1) but trims to "" — an empty stored
    // domain would silently break enable-time connectionRef matching.
    const created = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        providerDomain: "   ",
        kind: "api_key",
        credential: { headers: { authorization: "Bearer X" } },
      }),
    });
    expect(created.status).toBe(400);
  });

  test("PATCH cannot clear a re-auth signal without a fresh credential", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const headers = {
      authorization: await bearer(workspace, "subject-a", [
        "connections:read",
        "connections:write",
      ]),
      "content-type": "application/json",
    };
    const created = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        providerDomain: "api.example.com",
        kind: "api_key",
        credential: { headers: { authorization: "Bearer X" } },
      }),
    });
    const { connection } = (await created.json()) as {
      connection: { id: string };
    };

    const bareActivate = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${connection.id}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ status: "active" }),
      },
    );
    expect(bareActivate.status).toBe(400);

    const patchRevoke = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${connection.id}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ status: "revoked" }),
      },
    );
    expect(patchRevoke.status).toBe(400);

    const reactivate = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${connection.id}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          status: "active",
          credential: { headers: { authorization: "Bearer Y" } },
        }),
      },
    );
    expect(reactivate.status).toBe(200);
  });

  test("subject-owned connections are only visible to that subject", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();

    async function create(subjectId: string, providerDomain: string, bodySubjectId?: string) {
      const response = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
        method: "POST",
        headers: {
          authorization: await bearer(workspace, subjectId, [
            "connections:read",
            "connections:write",
          ]),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          providerDomain,
          kind: "api_key",
          ...(bodySubjectId ? { subjectId: bodySubjectId } : {}),
          credential: {
            headers: { authorization: `Bearer ${providerDomain}` },
          },
        }),
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { connection: { id: string } }).connection.id;
    }

    const sharedId = await create("subject-a", "shared.example.com");
    const subjectAId = await create("subject-a", "subject-a.example.com", "subject-a");
    const subjectBId = await create("subject-b", "subject-b.example.com", "subject-b");

    const listed = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      headers: {
        authorization: await bearer(workspace, "subject-a", ["connections:read"]),
      },
    });
    expect(listed.status).toBe(200);
    const ids = ((await listed.json()) as { connections: Array<{ id: string }> }).connections.map(
      (connection) => connection.id,
    );
    expect(ids.sort()).toEqual([sharedId, subjectAId].sort());
    expect(ids).not.toContain(subjectBId);

    const crossSubjectGet = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${subjectBId}`,
      {
        headers: {
          authorization: await bearer(workspace, "subject-a", ["connections:read"]),
        },
      },
    );
    expect(crossSubjectGet.status).toBe(404);
    const crossSubjectPatch = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${subjectBId}`,
      {
        method: "PATCH",
        headers: {
          authorization: await bearer(workspace, "subject-a", ["connections:write"]),
          "content-type": "application/json",
        },
        body: JSON.stringify({ metadata: { forged: true } }),
      },
    );
    expect(crossSubjectPatch.status).toBe(404);
    const crossSubjectDelete = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${subjectBId}`,
      {
        method: "DELETE",
        headers: {
          authorization: await bearer(workspace, "subject-a", ["connections:write"]),
        },
      },
    );
    expect(crossSubjectDelete.status).toBe(404);
    expect(
      await getConnectionMetadata(client.db, workspace.workspaceId, subjectBId, "subject-b"),
    ).toMatchObject({ status: "active", subjectId: "subject-b" });
  });

  test("personal Slack status and disconnect stay exact-subject and separate from workspace rows", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const credentialEncrypted = ["opaque", "fixture"].join("-");
    const alice = await createConnection(client.db, {
      ...workspace,
      subjectId: "subject-a",
      providerDomain: "slack.com",
      kind: "oauth2",
      credentialEncrypted,
      grantedScopes: ["search:read.public", "chat:write"],
      expiresAt: new Date(Date.now() - 60_000),
      metadata: { mcpUrl: "https://mcp.slack.com/mcp" },
      createdBySubjectId: "subject-a",
    });
    const bob = await createConnection(client.db, {
      ...workspace,
      subjectId: "subject-b",
      providerDomain: "slack.com",
      kind: "oauth2",
      credentialEncrypted,
      metadata: { mcpUrl: "https://mcp.slack.com/mcp" },
      createdBySubjectId: "subject-b",
    });
    const workspaceRow = await createConnection(client.db, {
      ...workspace,
      subjectId: null,
      providerDomain: "slack.com",
      kind: "app_install",
      credentialEncrypted,
      metadata: { role: "workspace-fixture" },
      createdBySubjectId: "subject-a",
    });

    const listed = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      headers: {
        authorization: await bearer(workspace, "subject-a", ["connections:read"]),
      },
    });
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as {
      connections: Array<Record<string, unknown> & { id: string; subjectId: string | null }>;
    };
    expect(listedBody.connections.map((connection) => connection.id).sort()).toEqual(
      [alice.id, workspaceRow.id].sort(),
    );
    expect(listedBody.connections.map((connection) => connection.id)).not.toContain(bob.id);
    expect(listedBody.connections.every((connection) => !("credential" in connection))).toBe(true);
    expect(
      listedBody.connections.every((connection) => !("credentialEncrypted" in connection)),
    ).toBe(true);

    const disconnected = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${alice.id}`,
      {
        method: "DELETE",
        headers: {
          authorization: await bearer(workspace, "subject-a", ["connections:write"]),
        },
      },
    );
    expect(disconnected.status).toBe(200);
    expect((await disconnected.json()) as unknown).toMatchObject({
      connection: { id: alice.id, subjectId: "subject-a", status: "revoked" },
    });
    expect(
      await getConnectionMetadata(client.db, workspace.workspaceId, bob.id, "subject-b"),
    ).toMatchObject({ status: "active", subjectId: "subject-b" });
    expect(
      await getConnectionMetadata(client.db, workspace.workspaceId, workspaceRow.id, "subject-a"),
    ).toMatchObject({ status: "active", subjectId: null, kind: "app_install" });
  });

  test("moving a shared connection's token endpoint needs a new credential", async () => {
    if (!available) throw new Error("Shared connection retargeting requires PostgreSQL");
    const workspace = await freshWorkspace();
    const permissions: Permission[] = [
      "connections:read",
      "connections:write",
      "capabilities:manage",
    ];
    await shared!
      .admin`update workspace_memberships set permissions = ${shared!.admin.json(permissions)}
        where workspace_id = ${workspace.workspaceId} and subject_id = 'subject-a'`;
    const headers = {
      authorization: await bearer(workspace, "subject-a", permissions),
      "content-type": "application/json",
    };
    const memberHeaders = {
      authorization: await bearer(workspace, "subject-b", [
        "connections:read",
        "connections:write",
      ]),
      "content-type": "application/json",
    };
    const url = `/v1/workspaces/${workspace.workspaceId}/connections`;
    const tokenEndpoint = "https://login.example.test/token";
    const credential = { access_token: "fixture-access", refresh_token: "fixture-refresh" };
    const created = await app().request(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        providerDomain: "service.example.test",
        kind: "oauth2",
        credential,
        metadata: { tokenEndpoint },
      }),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const id = ((await created.json()) as { connection: { id: string } }).connection.id;
    const patch = async (as: Record<string, string>, body: Record<string, unknown>) =>
      (
        await app().request(`${url}/${id}`, {
          method: "PATCH",
          headers: as,
          body: JSON.stringify(body),
        })
      ).status;

    for (const field of ["tokenEndpoint", "token_endpoint"]) {
      const moved = { metadata: { [field]: "https://elsewhere.example.test/token" } };
      expect(await patch(memberHeaders, moved)).toBe(403);
      expect(await patch(headers, moved)).toBe(400);
    }
    // Keeping the address, in either spelling, or leaving it out is an ordinary edit.
    for (const metadata of [
      { tokenEndpoint, displayName: "Renamed" },
      { token_endpoint: tokenEndpoint },
      { displayName: "Renamed again" },
    ])
      expect(await patch(memberHeaders, { metadata })).toBe(200);
    expect(
      await patch(headers, {
        metadata: { tokenEndpoint: "https://moved.example.test/token" },
        credential,
      }),
    ).toBe(200);
  });

  test("an oauth2 credential saved through the generic routes is bound to its own client", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const headers = {
      authorization: await bearer(workspace, "subject-a", [
        "connections:read",
        "connections:write",
      ]),
      "content-type": "application/json",
    };
    const credential = {
      access_token: "fixture-access",
      refresh_token: "fixture-refresh",
      client_id: "deployment-dynamics-client",
      token_endpoint: "https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token",
      token_endpoint_auth_method: "client_secret_post",
    };
    const created = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        providerDomain: "direct-oauth.example.com",
        kind: "oauth2",
        credential,
      }),
    });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { connection: { id: string } }).connection.id;
    const binding = async () =>
      (
        await shared!.admin<Array<{ oauth_client: unknown }>>`
          select oauth_client from connections where id = ${id}`
      )[0]!.oauth_client;
    const ownBinding = {
      source: "connection",
      clientId: credential.client_id,
      tokenEndpoint: credential.token_endpoint,
    };
    expect(await binding()).toEqual(ownBinding);
    // Clearing the binding by hand stands for a legacy row; a replaced
    // credential binds it to its own client again.
    await shared!.admin`update connections set oauth_client = null where id = ${id}`;
    const patched = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${id}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ credential: { ...credential, access_token: "fixture-access-2" } }),
      },
    );
    expect(patched.status).toBe(200);
    expect(await binding()).toEqual(ownBinding);
  });

  test("personal Slack oauth2 rows cannot be created or converted through generic credential routes", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const headers = {
      authorization: await bearer(workspace, "subject-a", [
        "connections:read",
        "connections:write",
      ]),
      "content-type": "application/json",
    };
    const direct = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        providerDomain: "slack.com",
        kind: "oauth2",
        subjectId: "subject-a",
        credential: { access_token: "fixture" },
      }),
    });
    expect(direct.status).toBe(422);

    const seed = await app().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        providerDomain: "example.com",
        kind: "api_key",
        subjectId: "subject-a",
        credential: { headers: { authorization: "Bearer seed" } },
      }),
    });
    const seedId = ((await seed.json()) as { connection: { id: string } }).connection.id;
    const convert = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${seedId}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ providerDomain: "slack.com", kind: "oauth2" }),
      },
    );
    expect(convert.status).toBe(422);
  });

  test.each(["external_user", "organization_service"] as const)(
    "native gateway uses connections and rejects revoked keys for %s",
    async (kind) => {
      if (!available) throw new Error("Real database required for native gateway verification");
      const workspace = await freshWorkspace();
      const token = randomUUID();
      const permissions: Permission[] = ["workspace:read"];
      const key = await createOrganizationApiKey(client.db, {
        accountId: workspace.accountId,
        name: "Native gateway fixture",
        prefix: "test",
        keyHash: createHash("sha256").update(token).digest("hex"),
        permissions,
      });
      const identity = await ensureExternalIdentity(client.db, {
        accountId: workspace.accountId,
        externalId: "gateway-owner",
      });
      await grantWorkspaceAccess(client.db, {
        ...workspace,
        subjectId: identity.subjectId,
        permissions,
      });
      const mcp = startTestMcpServer({ requiredAuthorization: "Bearer synthetic-gateway" });
      const connection = await createConnection(client.db, {
        ...workspace,
        subjectId: kind === "external_user" ? identity.subjectId : null,
        providerDomain: new URL(mcp.url).hostname,
        kind: "oauth2",
        credentialEncrypted: encryptEnvironmentValue(
          rawKey,
          JSON.stringify({ access_token: "synthetic-gateway", token_type: "Bearer" }),
        ),
        metadata: { mcpUrl: mcp.url },
        createdBySubjectId: identity.subjectId,
      });
      const gatewayApi = (requireApproval = false) =>
        appWithDeps(
          {
            mcpServers: [
              {
                id: "native-fixture",
                name: "Native fixture",
                url: mcp.url,
                cacheToolsList: false,
                requireApproval,
                connectionRef: {
                  connectionId: connection.id,
                  subjectScope: kind === "external_user" ? "subject" : "workspace",
                  providerDomain: new URL(mcp.url).hostname,
                },
              },
            ],
          },
          {},
        );
      const api = gatewayApi();
      const headers = {
        authorization: `Bearer ${token}`,
        ...(kind === "external_user"
          ? {
              "x-opengeni-external-actor": encodeURIComponent(
                JSON.stringify({ mode: "external", identity: { externalId: identity.externalId } }),
              ),
            }
          : {}),
      };
      const path = `/v1/workspaces/${workspace.workspaceId}/tools/catalog`;
      try {
        const response = await api.request(path, { headers });
        expect(response.status).toBe(200);
        const catalog = ToolGatewayCatalog.parse(await response.json());
        expect(catalog).toMatchObject(workspace);
        const searchEntries = catalog.entries.filter(
          (entry) => entry.source === "mcp" && entry.identity.toolName === "search_documents",
        );
        expect(searchEntries).toHaveLength(1);
        const searchEntry = searchEntries[0];
        if (!searchEntry) throw new Error("Native connection search tool was not advertised");
        expect(searchEntry.identity).toEqual({
          serverId: mcpAccountRouteId("native-fixture", connection.id),
          toolName: "search_documents",
        });
        expect(mcp.requests.some((request) => request.jsonRpcMethod === "tools/list")).toBe(true);
        const call = {
          operationId: randomUUID(),
          catalogDigest: catalog.digest,
          identity: searchEntry.identity,
          arguments: { query: "embedding fixture" },
        };
        const post = (route: string, body: unknown) =>
          api.request(`/v1/workspaces/${workspace.workspaceId}/tools/${route}`, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify(body),
          });
        const approval = await post("approvals", call);
        if (kind === "external_user") {
          // The external actor reaches the approval logic: this tool needs none.
          expect(approval.status).toBe(422);
        } else {
          // An organization key acting as itself has no person to approve.
          expect(approval.status).toBe(403);
          expect(await approval.text()).toContain("tool approval requires a person");
        }
        expect(mcp.calls).toHaveLength(0);
        expect((await post("calls", call)).status).toBe(200);
        expect(mcp.calls).toEqual([{ tool: "search_documents", args: call.arguments }]);
        // A connection tool that needs approval stays listed as approval-required
        // (every connection has the side-effect-free approval preflight), and a
        // call without an approval never reaches the provider.
        const guardedApi = gatewayApi(true);
        const guardedCatalog = await guardedApi.request(path, { headers });
        expect(guardedCatalog.status).toBe(200);
        const guarded = ToolGatewayCatalog.parse(await guardedCatalog.json());
        expect(guarded.entries.length).toBeGreaterThan(0);
        expect(guarded.entries.every((entry) => entry.approval === "human")).toBe(true);
        const guardedSearch = guarded.entries.find(
          (entry) => entry.identity.toolName === "search_documents",
        );
        expect(guardedSearch?.identity).toEqual(searchEntry.identity);
        const unapproved = await guardedApi.request(
          `/v1/workspaces/${workspace.workspaceId}/tools/calls`,
          {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({
              ...call,
              operationId: randomUUID(),
              catalogDigest: guarded.digest,
            }),
          },
        );
        expect(unapproved.status).toBe(409);
        expect(mcp.calls).toHaveLength(1);
        const requestsBeforeOutsider = mcp.requests.length;
        const outsider = await api.request(path, {
          headers: {
            ...headers,
            "x-opengeni-external-actor": encodeURIComponent(
              JSON.stringify({
                mode: "external",
                identity: { externalId: "not-a-workspace-member" },
              }),
            ),
          },
        });
        expect(outsider.status).toBe(403);
        expect(mcp.requests).toHaveLength(requestsBeforeOutsider);
        const before = mcp.requests.length;
        await shared!
          .admin`update api_keys set revoked_at = clock_timestamp() where id = ${key.id}`;
        expect((await post("calls", { ...call, operationId: randomUUID() })).status).toBe(401);
        expect(mcp.requests).toHaveLength(before);
        expect(mcp.calls).toHaveLength(1);
        expect((await api.request(path, { headers })).status).toBe(401);
        expect(mcp.requests).toHaveLength(before);
      } finally {
        mcp.close();
      }
    },
  );

  test("external generic MCP OAuth preserves exact return and rechecks key authority before exchange and persistence", async () => {
    if (!available) {
      if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
        throw new Error("External MCP OAuth authority verification requires PostgreSQL");
      }
      return;
    }
    const workspace = await freshWorkspace();
    const token = randomUUID();
    const key = await createOrganizationApiKey(client.db, {
      accountId: workspace.accountId,
      name: "External MCP fixture",
      prefix: "test",
      keyHash: createHash("sha256").update(token).digest("hex"),
      permissions: [
        "workspace:read",
        "connections:read",
        "connections:write",
        "sessions:create",
        "sessions:read",
        "sessions:control",
        "scheduled_tasks:manage",
      ],
    });
    const identity = await ensureExternalIdentity(client.db, {
      accountId: workspace.accountId,
      externalId: "opaque-host-user-for-mcp",
    });
    await grantWorkspaceAccess(client.db, {
      ...workspace,
      subjectId: identity.subjectId,
      permissions: [
        "workspace:read",
        "connections:read",
        "connections:write",
        "sessions:create",
        "sessions:read",
        "sessions:control",
        "scheduled_tasks:manage",
      ],
    });
    let revokeDuringExchange = false;
    const as = startFakeAuthorizationServer({
      clientIdMetadataDocumentSupported: true,
      onTokenRequest: async () => {
        if (revokeDuringExchange)
          await shared!.admin`update api_keys set revoked_at = now() where id = ${key.id}`;
      },
    });
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource", scope="documents:read"`,
    });
    const returnUrl = "https://HOST.example:443/Done?x=%2f#fragment";
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-opengeni-external-actor": encodeURIComponent(
        JSON.stringify({ mode: "external", identity: { externalId: identity.externalId } }),
      ),
    };
    const api = app();
    const begin = async () => {
      const response = await api.request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            providerDomain: "external-mcp.example",
            mcpUrl: mcp.url,
            returnUrl,
          }),
        },
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.state.length).toBeLessThan(1024);
      const state = await readReferencedOAuthState(body.state);
      expect(typeof state.encryptedExternalContinuation).toBe("string");
      expect(state.returnUrl).toBe(returnUrl);
      expect(JSON.stringify(state)).not.toContain(identity.externalId);
      return body.state as string;
    };
    const callback = (state: string) =>
      api.request(
        `/v1/integrations/oauth/callback?code=fixture&state=${encodeURIComponent(state)}`,
      );
    try {
      const direct = await api.request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          providerDomain: "external-manual.example",
          kind: "api_key",
          ownership: "personal",
          credential: { headers: { "x-api-key": "synthetic-never-returned" } },
        }),
      });
      expect(direct.status).toBe(201);
      const directBody = await direct.json();
      expect(directBody.connection.subjectId).toBe(identity.subjectId);
      expect(JSON.stringify(directBody)).not.toContain("synthetic-never-returned");
      const oauthCredential = {
        access_token: "synthetic-provisioned-access",
        refresh_token: "synthetic-provisioned-refresh",
        token_endpoint: `${as.url}/token`,
        client_id: "synthetic-application-client",
        token_endpoint_auth_method: "none",
      };
      const provisioningOperationId = randomUUID();
      const provisioningPayload = {
        providerDomain: "provisioned-mcp.example",
        kind: "oauth2",
        ownership: "personal",
        credential: oauthCredential,
        grantedScopes: ["documents:read"],
        operationId: provisioningOperationId,
      };
      const provision = (payload = provisioningPayload) =>
        api.request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
        });
      await shared!.admin`
        insert into session_tenancy_activations (
          account_id, activation_version, inventory_digest, parity_digest, activated_by
        ) values (${workspace.accountId}, 1, ${"1".repeat(64)}, ${"2".repeat(64)}, 'oauth-admission-fixture')
        on conflict do nothing
      `;
      const [provisioned, simultaneousProvision] = await Promise.all([provision(), provision()]);
      expect(provisioned.status).toBe(201);
      const provisionedBody = await provisioned.json();
      expect(simultaneousProvision.status).toBe(201);
      expect((await simultaneousProvision.json()).connection.id).toBe(
        provisionedBody.connection.id,
      );
      expect(provisionedBody.connection).toMatchObject({
        subjectId: identity.subjectId,
        kind: "oauth2",
        grantedScopes: ["documents:read"],
      });
      expect(JSON.stringify(provisionedBody)).not.toContain(oauthCredential.access_token);
      expect(JSON.stringify(provisionedBody)).not.toContain(oauthCredential.refresh_token);
      const recoveryPath = `/v1/workspaces/${workspace.workspaceId}/connections/operations/${provisioningOperationId}`;
      const recovered = await api.request(recoveryPath, { headers });
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toEqual(provisionedBody);
      const administratorRecovery = await api.request(recoveryPath, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(administratorRecovery.status).toBe(404);
      expect(
        (
          await api.request(
            `/v1/workspaces/${workspace.workspaceId}/connections/operations/${randomUUID()}`,
            { headers },
          )
        ).status,
      ).toBe(404);
      const provisionedCredential = await loadConnectionCredentialForBroker(client.db, settings, {
        workspaceId: workspace.workspaceId,
        connectionId: provisionedBody.connection.id,
        providerDomain: "provisioned-mcp.example",
        subjectId: identity.subjectId,
        allowSubjectOwned: true,
      });
      expect(provisionedCredential?.credential).toEqual(oauthCredential);
      // A new own login starts turned on in the shared workspace it was added
      // from (1168): one active workspace_shared grant there, and nothing else.
      const initialGrants = await shared!.admin`
        select workspace_id::text as workspace_id, action, context, status
        from organization_user_resource_grants
        where authority_id = ${provisionedBody.connection.authorityId}
      `;
      expect([...initialGrants]).toEqual([
        {
          workspace_id: workspace.workspaceId,
          action: "connection.use",
          context: "workspace_shared",
          status: "active",
        },
      ]);
      const granted = await api.request(
        `/v1/workspaces/${workspace.workspaceId}/connection-authorities/${provisionedBody.connection.authorityId}/grants`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            scope: "user",
            mode: "always",
            context: "workspace_shared",
            workspaceSharedAcknowledged: true,
          }),
        },
      );
      expect(granted.status).toBe(404);
      const sessionApi = appWithDeps(
        {
          sandboxBackend: "none",
          mcpServers: [
            {
              id: "provisioned",
              url: mcp.url,
              transport: "streamable_http",
              connectionRef: {
                subjectScope: "subject",
                providerDomain: "provisioned-mcp.example",
                kind: "oauth2",
              },
            },
          ],
        },
        {
          bus: new MemoryEventBus(),
          workflowClient: {
            wakeSessionWorkflow: async () => {},
            requestSessionWorkflowWakeDispatch: async () => {},
            syncScheduledTask: async () => {},
          },
        },
      );
      const started = await sessionApi.request(`/v1/workspaces/${workspace.workspaceId}/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          initialMessage: "Use the connected service",
          idempotencyKey: randomUUID(),
          visibility: "workspace",
          tools: [{ kind: "mcp", id: "provisioned" }],
          sandboxBackend: "none",
        }),
      });
      expect(started.status).toBe(202);
      const admitted = await started.json();
      expect(admitted.id).toBeString();
      expect(admitted.initialTurnId).toBeString();
      const acceptedRouteId = mcpAccountRouteId("provisioned", provisionedBody.connection.id);
      const acceptedDelegation = {
        serverId: acceptedRouteId,
        canonicalServerId: "provisioned",
        connectionId: provisionedBody.connection.id,
        originWorkspaceId: provisionedBody.connection.workspaceId,
        ownerSubjectId: identity.subjectId,
        providerDomain: "provisioned-mcp.example",
        kind: "oauth2",
        connectionType: "mcp",
      };
      const capturedOAuth = await shared!.admin`
        select personal_connection_delegations, mcp_account_bindings from session_turns
        where workspace_id = ${workspace.workspaceId} and session_id = ${admitted.id}
          and id = ${admitted.initialTurnId}
      `;
      expect(capturedOAuth[0]?.personal_connection_delegations).toEqual([acceptedDelegation]);
      expect(capturedOAuth[0]?.mcp_account_bindings).toMatchObject([
        {
          serverId: acceptedRouteId,
          canonicalServerId: "provisioned",
          connectionId: provisionedBody.connection.id,
          ownerSubjectId: identity.subjectId,
          subjectScope: "subject",
          connectionRef: { connectionId: provisionedBody.connection.id, subjectScope: "subject" },
        },
      ]);
      expect(
        await getSessionTurnPersonalConnectionDelegations(
          client.db,
          workspace.workspaceId,
          admitted.id,
          admitted.initialTurnId,
        ),
      ).toEqual([acceptedDelegation]);
      const retries = await Promise.all([provision(), provision()]);
      const continued = await sessionApi.request(
        `/v1/workspaces/${workspace.workspaceId}/sessions/${admitted.id}/events`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            type: "user.message",
            clientEventId: randomUUID(),
            payload: { text: "Continue with my connection" },
          }),
        },
      );
      expect(continued.status).toBe(202);
      const continuedCaptures = await shared!.admin`
        select personal_connection_delegations, mcp_account_bindings from session_turns
        where workspace_id = ${workspace.workspaceId} and session_id = ${admitted.id}
      `;
      expect(continuedCaptures).toHaveLength(2);
      for (const captured of continuedCaptures) {
        expect(captured.personal_connection_delegations).toEqual([acceptedDelegation]);
        expect(captured.mcp_account_bindings).toEqual(capturedOAuth[0]?.mcp_account_bindings);
      }
      for (const runMode of ["existing_session", "new_session_per_run"] as const) {
        const scheduled = await sessionApi.request(
          `/v1/workspaces/${workspace.workspaceId}/scheduled-tasks`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              name: "Connected service task",
              schedule: { type: "manual" },
              runMode,
              ...(runMode === "existing_session" ? { targetSessionId: admitted.id } : {}),
              agentConfig: {
                prompt: "Use my connected service",
                tools: [{ kind: "mcp", id: "provisioned" }],
              },
            }),
          },
        );
        expect(scheduled.status).toBe(201);
        const task = await scheduled.json();
        const capturedTask = await shared!.admin`
          select owner_subject_id from scheduled_tasks
          where workspace_id = ${workspace.workspaceId} and id = ${task.id}
        `;
        expect(capturedTask[0]?.owner_subject_id).toBe(identity.subjectId);
      }
      for (const retry of retries) {
        expect(retry.status).toBe(201);
        expect((await retry.json()).connection.id).toBe(provisionedBody.connection.id);
      }
      const conflictingRetry = await provision({
        ...provisioningPayload,
        grantedScopes: ["documents:write"],
      });
      expect(conflictingRetry.status).toBe(409);
      const otherUser = await ensureExternalIdentity(client.db, {
        accountId: workspace.accountId,
        externalId: "second-connected-user",
      });
      await grantWorkspaceAccess(client.db, {
        ...workspace,
        subjectId: otherUser.subjectId,
        permissions: [
          "workspace:read",
          "connections:read",
          "connections:write",
          "sessions:read",
          "sessions:create",
          "sessions:control",
        ],
      });
      const otherHeaders = {
        ...headers,
        "x-opengeni-external-actor": encodeURIComponent(
          JSON.stringify({
            mode: "external",
            identity: { externalId: otherUser.externalId },
          }),
        ),
      };
      const otherProvision = await api.request(
        `/v1/workspaces/${workspace.workspaceId}/connections`,
        {
          method: "POST",
          headers: otherHeaders,
          body: JSON.stringify({
            ...provisioningPayload,
            operationId: randomUUID(),
            credential: { ...oauthCredential, access_token: "second-synthetic-token" },
          }),
        },
      );
      expect(otherProvision.status).toBe(201);
      const otherConnection = (await otherProvision.json()).connection;
      const otherDelegation = {
        ...acceptedDelegation,
        serverId: mcpAccountRouteId("provisioned", otherConnection.id),
        connectionId: otherConnection.id,
        originWorkspaceId: otherConnection.workspaceId,
        ownerSubjectId: otherUser.subjectId,
      };
      expect(otherDelegation.serverId).not.toBe(acceptedRouteId);
      const otherGrant = await api.request(
        `/v1/workspaces/${workspace.workspaceId}/connection-authorities/${otherConnection.authorityId}/grants`,
        {
          method: "POST",
          headers: otherHeaders,
          body: JSON.stringify({
            scope: "user",
            mode: "always",
            context: "workspace_shared",
            workspaceSharedAcknowledged: true,
          }),
        },
      );
      expect(otherGrant.status).toBe(404);
      const switchedUser = await sessionApi.request(
        `/v1/workspaces/${workspace.workspaceId}/sessions/${admitted.id}/events`,
        {
          method: "POST",
          headers: otherHeaders,
          body: JSON.stringify({
            type: "user.message",
            clientEventId: randomUUID(),
            payload: { text: "Use my own connected account" },
          }),
        },
      );
      expect(switchedUser.status).toBe(202);
      const sharedCaptures = await shared!.admin`
        select personal_connection_delegations from session_turns
        where workspace_id = ${workspace.workspaceId} and session_id = ${admitted.id}
      `;
      expect(sharedCaptures).toHaveLength(3);
      expect(sharedCaptures.map((row) => row.personal_connection_delegations)).toContainEqual([
        otherDelegation,
      ]);
      const draftPath = `/v1/workspaces/${workspace.workspaceId}/sessions/${admitted.id}/composer-draft`;
      const currentDraftResponse = await sessionApi.request(draftPath, { headers: otherHeaders });
      expect(currentDraftResponse.status).toBe(200);
      const currentDraft = await currentDraftResponse.json();
      const savedResponse = await sessionApi.request(draftPath, {
        method: "PUT",
        headers: otherHeaders,
        body: JSON.stringify({
          expectedRevision: currentDraft.revision,
          text: "Continue from the browser composer",
          annotations: [],
          resources: [],
          model: admitted.model,
          reasoningEffort: admitted.reasoningEffort,
          latencyMode: "standard",
        }),
      });
      expect(savedResponse.status).toBe(200);
      const savedDraft = await savedResponse.json();
      const submitResponse = await sessionApi.request(`${draftPath}/submit`, {
        method: "POST",
        headers: otherHeaders,
        body: JSON.stringify({
          expectedDraftRevision: savedDraft.revision,
          clientEventId: randomUUID(),
          delivery: "send",
          text: savedDraft.text,
          annotations: savedDraft.annotations,
          resources: savedDraft.resources,
          model: savedDraft.model,
          reasoningEffort: savedDraft.reasoningEffort,
          latencyMode: savedDraft.latencyMode,
        }),
      });
      expect(submitResponse.status).toBe(202);
      const composerCaptures = await shared!.admin`
        select personal_connection_delegations from session_turns
        where workspace_id = ${workspace.workspaceId} and session_id = ${admitted.id}
      `;
      expect(composerCaptures).toHaveLength(4);
      expect(
        composerCaptures
          .filter(
            (row) => row.personal_connection_delegations[0]?.connectionId === otherConnection.id,
          )
          .map((row) => row.personal_connection_delegations),
      ).toEqual([[otherDelegation], [otherDelegation]]);
      expect((await provision()).status).toBe(201);
      // A replayed provision leaves the one grant the login started with.
      const grantsAfterReplay = await shared!.admin`
        select workspace_id::text as workspace_id, action, context, status
        from organization_user_resource_grants
        where authority_id = ${provisionedBody.connection.authorityId}
      `;
      expect([...grantsAfterReplay]).toEqual([...initialGrants]);
      const disconnected = await api.request(
        `/v1/workspaces/${workspace.workspaceId}/connections/${provisionedBody.connection.id}`,
        { method: "DELETE", headers },
      );
      expect(disconnected.status).toBe(200);
      const replayAfterDisconnect = await provision();
      expect(replayAfterDisconnect.status).toBe(201);
      expect((await replayAfterDisconnect.json()).connection).toMatchObject({
        id: provisionedBody.connection.id,
        status: "revoked",
      });
      const recoveredAfterDisconnect = await api.request(recoveryPath, { headers });
      expect(recoveredAfterDisconnect.status).toBe(200);
      expect((await recoveredAfterDisconnect.json()).connection).toMatchObject({
        id: provisionedBody.connection.id,
        status: "revoked",
      });
      const first = await begin();
      expect((await callback(first)).headers.get("location")).toBe(returnUrl);
      expect(as.tokenRequests).toHaveLength(1);
      expect(
        (
          await listConnectionsMetadata(client.db, workspace.workspaceId, identity.subjectId)
        ).filter((row) => row.providerDomain === "external-mcp.example"),
      ).toHaveLength(1);
      expect((await callback(first)).headers.get("location")).toBe(returnUrl);
      expect(as.tokenRequests).toHaveLength(1);
      const second = await begin();
      revokeDuringExchange = true;
      expect((await callback(second)).headers.get("location")).toBe(returnUrl);
      expect(as.tokenRequests).toHaveLength(2);
      expect(
        (
          await listConnectionsMetadata(client.db, workspace.workspaceId, identity.subjectId)
        ).filter((row) => row.providerDomain === "external-mcp.example"),
      ).toHaveLength(1);
      await shared!.admin`update api_keys set revoked_at = null where id = ${key.id}`;
      const third = await begin();
      await shared!.admin`update api_keys set revoked_at = now() where id = ${key.id}`;
      expect((await callback(third)).headers.get("location")).toBe(returnUrl);
      expect(as.tokenRequests).toHaveLength(2);
      await shared!.admin`update api_keys set revoked_at = null where id = ${key.id}`;
      const base = `/v1/workspaces/${workspace.workspaceId}/connect/attempts`;
      const customBegin = await api.request(base, {
        method: "POST",
        headers,
        body: JSON.stringify({
          providerId: "mcp-headers",
          ownership: "personal",
          returnUrl,
          idempotencyKey: randomUUID(),
        }),
      });
      expect(customBegin.status).toBe(200);
      const custom = await customBegin.json();
      const customSubmit = (values: Record<string, string>) =>
        api.request(`${base}/${custom.id}/advance`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            expectedRevision: custom.revision,
            idempotencyKey: "custom-headers-fixture",
            action: { type: "credentials", values },
          }),
        });
      for (const invalid of [
        { Host: "wrong.example" },
        { "X-Key": "a", "x-key": "b" },
        { "X-Key": "bad\r\nvalue" },
        {},
      ]) {
        expect(
          (
            await customSubmit({
              mcpUrl: "https://mcp.fixture.invalid/custom",
              headers: JSON.stringify(invalid),
            })
          ).status,
        ).toBe(422);
      }
      const customValues = {
        mcpUrl: "https://mcp.fixture.invalid/custom",
        headers: JSON.stringify({ "X-Key": "synthetic-custom-secret", "X-Tenant": "fixture" }),
      };
      const customResult = await customSubmit(customValues);
      expect(customResult.status).toBe(200);
      const customBody = await customResult.json();
      expect(customBody.state).toBe("complete");
      expect(JSON.stringify(customBody)).not.toContain("synthetic-custom-secret");
      expect(await (await customSubmit(customValues)).json()).toEqual(customBody);
      const manualBegin = await api.request(base, {
        method: "POST",
        headers,
        body: JSON.stringify({
          providerId: "mcp-bearer",
          ownership: "personal",
          returnUrl,
          idempotencyKey: randomUUID(),
        }),
      });
      expect(manualBegin.status).toBe(200);
      const manual = await manualBegin.json();
      expect(manual.nextAction.fields).toContainEqual({
        name: "token",
        label: "Bearer credential",
        required: true,
        secret: true,
      });
      // A key doesn't say which account it is, so the person may name it.
      expect(manual.nextAction.fields).toContainEqual({
        name: "connection-label",
        label: "Name (optional)",
        required: false,
        secret: false,
      });
      const manualInput = {
        expectedRevision: manual.revision,
        idempotencyKey: randomUUID(),
        action: {
          type: "credentials",
          values: {
            mcpUrl: "https://mcp.fixture.invalid/tools",
            token: "synthetic-bearer-never-echoed",
            "connection-label": "  Team inbox ",
          },
        },
      };
      const submitManual = () =>
        api.request(`${base}/${manual.id}/advance`, {
          method: "POST",
          headers,
          body: JSON.stringify(manualInput),
        });
      const manualResponse = await submitManual();
      expect(manualResponse.status).toBe(200);
      const manualResult = await manualResponse.json();
      expect(manualResult.state).toBe("complete");
      expect(manualResult.credentialsCommitted).toBe(true);
      expect(manualResult.integrationInstalled).toBe(false);
      expect(manualResult.account.label).toBe("Team inbox");
      expect(JSON.stringify(manualResult)).not.toContain("synthetic-bearer-never-echoed");
      const replayedManual = await submitManual();
      expect(replayedManual.status).toBe(200);
      expect(await replayedManual.json()).toEqual(manualResult);
      const manualAccounts = await api.request(
        `/v1/workspaces/${workspace.workspaceId}/connect/accounts`,
        { headers },
      );
      expect(await manualAccounts.json()).toContainEqual(
        expect.objectContaining({ id: manualResult.account.id, providerId: "mcp-bearer" }),
      );
      const reconnectManual = await api.request(base, {
        method: "POST",
        headers,
        body: JSON.stringify({
          providerId: "mcp-bearer",
          ownership: "personal",
          reconnectAccountId: manualResult.account.id,
          returnUrl,
          idempotencyKey: randomUUID(),
        }),
      });
      expect(reconnectManual.status).toBe(200);
      const manualAgain = await reconnectManual.json();
      expect(manualAgain.nextAction.fields).toContainEqual({
        name: "connection-label",
        label: "Name (optional, keeps the current one)",
        required: false,
        secret: false,
      });
      for (const url of [
        "http://mcp.fixture.invalid/tools",
        "https://secret@mcp.fixture.invalid/tools",
        "https://mcp.fixture.invalid/tools#fragment",
        "https://openrouter.ai/tools",
      ]) {
        const invalid = await api.request(`${base}/${manualAgain.id}/advance`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            expectedRevision: manualAgain.revision,
            idempotencyKey: randomUUID(),
            action: { type: "credentials", values: { mcpUrl: url, token: "synthetic-new-token" } },
          }),
        });
        expect(invalid.status).toBe(422);
      }
      const replaceManual = await api.request(`${base}/${manualAgain.id}/advance`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          expectedRevision: manualAgain.revision,
          idempotencyKey: randomUUID(),
          action: {
            type: "credentials",
            values: {
              mcpUrl: "https://mcp.fixture.invalid/tools",
              token: "synthetic-new-token",
              "connection-label": " ",
            },
          },
        }),
      });
      expect(replaceManual.status).toBe(200);
      const replacedManual = await replaceManual.json();
      expect(replacedManual.account.id).toBe(manualResult.account.id);
      expect(replacedManual.account.version).toBeGreaterThan(manualResult.account.version);
      // Replacing the key with the name left blank keeps the name.
      expect(replacedManual.account.label).toBe("Team inbox");
    } finally {
      as.close();
      await mcp.close();
    }
  });

  test("external generic MCP Connect commits credentials and attempt together and replays without exchange", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const token = randomUUID();
    await createOrganizationApiKey(client.db, {
      accountId: workspace.accountId,
      name: "MCP Connect fixture",
      prefix: "test",
      keyHash: createHash("sha256").update(token).digest("hex"),
      permissions: ["workspace:read", "connections:read", "connections:write"],
    });
    const identity = await ensureExternalIdentity(client.db, {
      accountId: workspace.accountId,
      externalId: "mcp-connect-fixture",
    });
    await grantWorkspaceAccess(client.db, {
      ...workspace,
      subjectId: identity.subjectId,
      permissions: ["workspace:read", "connections:read", "connections:write"],
    });
    const as = startFakeAuthorizationServer({ clientIdMetadataDocumentSupported: true });
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource", scope="documents:read"`,
    });
    const api = app();
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-opengeni-external-actor": encodeURIComponent(
        JSON.stringify({ mode: "external", identity: { externalId: identity.externalId } }),
      ),
    };
    const base = `/v1/workspaces/${workspace.workspaceId}/connect/attempts`;
    const returnUrl = "https://HOST.example:443/Done?x=%2f#fragment";
    try {
      const begun = await api.request(base, {
        method: "POST",
        headers,
        body: JSON.stringify({
          providerId: "mcp-oauth",
          ownership: "workspace",
          returnUrl,
          idempotencyKey: randomUUID(),
        }),
      });
      expect(begun.status).toBe(200);
      const attempt = await begun.json();
      expect(attempt.state).toBe("credential_input");
      const advanced = await api.request(`${base}/${attempt.id}/advance`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          expectedRevision: attempt.revision,
          idempotencyKey: randomUUID(),
          action: { type: "credentials", values: { mcpUrl: mcp.url } },
        }),
      });
      expect(advanced.status).toBe(200);
      const authorization = await advanced.json();
      expect(authorization.state).toBe("requires_user_action");
      const state = new URL(authorization.nextAction.url).searchParams.get("state")!;
      const callback = () =>
        api.request(
          `/v1/integrations/oauth/callback?code=fixture&state=${encodeURIComponent(state)}`,
        );
      expect((await callback()).headers.get("location")).toBe(returnUrl);
      const completed = await api.request(`${base}/${attempt.id}`, { headers });
      expect(completed.status).toBe(200);
      const result = await completed.json();
      expect(result.state).toBe("complete");
      expect(result.credentialsCommitted).toBe(true);
      expect(result.integrationInstalled).toBe(false);
      expect(result.completionRequirement).toBe("connection");
      const accounts = await api.request(
        `/v1/workspaces/${workspace.workspaceId}/connect/accounts`,
        { headers },
      );
      expect(accounts.status).toBe(200);
      expect(await accounts.json()).toContainEqual(
        expect.objectContaining({
          id: result.account.id,
          providerId: "mcp-oauth",
          version: result.account.version,
        }),
      );
      expect(as.tokenRequests).toHaveLength(1);
      expect((await callback()).headers.get("location")).toBe(returnUrl);
      expect(as.tokenRequests).toHaveLength(1);
      const reconnect = await api.request(base, {
        method: "POST",
        headers,
        body: JSON.stringify({
          providerId: "mcp-oauth",
          ownership: "workspace",
          reconnectAccountId: result.account.id,
          returnUrl,
          idempotencyKey: randomUUID(),
        }),
      });
      expect(reconnect.status).toBe(200);
      const reconnectAttempt = await reconnect.json();
      expect(reconnectAttempt.account.id).toBe(result.account.id);
      const reconnectAdvance = await api.request(`${base}/${reconnectAttempt.id}/advance`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          expectedRevision: reconnectAttempt.revision,
          idempotencyKey: randomUUID(),
          action: { type: "credentials", values: { mcpUrl: mcp.url } },
        }),
      });
      expect(reconnectAdvance.status).toBe(200);
      const reconnectState = new URL(
        (await reconnectAdvance.json()).nextAction.url,
      ).searchParams.get("state")!;
      expect(
        (
          await api.request(
            `/v1/integrations/oauth/callback?code=fixture&state=${encodeURIComponent(reconnectState)}`,
          )
        ).headers.get("location"),
      ).toBe(returnUrl);
      const reconnected = await (
        await api.request(`${base}/${reconnectAttempt.id}`, { headers })
      ).json();
      expect(reconnected.state).toBe("complete");
      expect(reconnected.account.id).toBe(result.account.id);
      expect(reconnected.account.version).toBeGreaterThan(result.account.version);
      expect(as.tokenRequests).toHaveLength(2);
    } finally {
      as.close();
      await mcp.close();
    }
  });

  test("oauth start/callback defaults to a verified workspace oauth2 connection and keeps PKCE verifier out of URLs", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const as = startFakeAuthorizationServer({
      clientIdMetadataDocumentSupported: true,
      scopesSupported: ["documents:read", "documents:write"],
    });
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource", scope="documents:read"`,
    });
    const response = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
      {
        method: "POST",
        headers: {
          authorization: await bearer(workspace, "subject-a", ["connections:write"]),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          providerDomain: "mcp.example.com",
          mcpUrl: mcp.url,
          returnPath: "/integrations",
        }),
      },
    );
    try {
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        state: string;
        authorizationUrl: string;
        expiresAt: string;
      };
      expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now());

      const authUrl = new URL(body.authorizationUrl);
      expect(authUrl.pathname).toBe("/authorize");
      expect(authUrl.searchParams.get("client_id")).toBe(
        "https://api.opengeni.test/v1/integrations/oauth/client-metadata.json",
      );
      expect(authUrl.searchParams.get("redirect_uri")).toBe(
        "https://api.opengeni.test/v1/integrations/oauth/callback",
      );
      expect(authUrl.searchParams.get("resource")).toBe("urn:test:mcp");
      expect(authUrl.searchParams.get("scope")).toBe("documents:read");
      expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
      expect(as.issuerRootRequests).toEqual([]);
      expect(authUrl.searchParams.has("code_verifier")).toBe(false);
      expect(body.state.length).toBeLessThan(1024);
      expect(authUrl.searchParams.get("state")).toBe(body.state);
      const reference = readSignedState(body.state, STATE_SECRET) as Record<string, unknown>;
      expect(reference.kind).toBe("mcp_oauth_reference");
      expect(reference.encryptedPkceVerifier).toBeUndefined();

      const state = await readReferencedOAuthState(body.state);
      expect(state?.workspaceId).toBe(workspace.workspaceId);
      expect(state?.accountId).toBe(workspace.accountId);
      expect(state?.subjectId).toBe("subject-a");
      expect(state?.ownership).toBe("workspace");
      expect(state?.providerDomain).toBe("mcp.example.com");
      expect(state?.mcpUrl).toBe(mcp.url);
      expect(state?.resource).toBe("urn:test:mcp");
      expect(state?.authorizeScopes).toEqual(["documents:read"]);
      expect(typeof state?.encryptedPkceVerifier).toBe("string");
      const verifier = decryptEnvironmentValue(rawKey, state!.encryptedPkceVerifier as string);
      expect(verifier.length).toBeGreaterThanOrEqual(43);
      expect(body.authorizationUrl).not.toContain(verifier);
      expect(JSON.stringify(state)).not.toContain(verifier);

      const callback = await publicApp(client.db, {
        webBaseUrl: "http://127.0.0.1:3000",
      }).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(body.state)}`,
      );
      expect(callback.status).toBe(302);
      const location = callback.headers.get("location")!;
      expect(location).toStartWith("http://127.0.0.1:3000/integrations?");
      expect(location).toContain("integration_oauth=success");
      // The success redirect carries the canonical providerDomain (not just the
      // connectionId) so the SPA can build the enable connectionRef straight from
      // the redirect, without depending on a listConnections round-trip.
      expect(location).toContain("providerDomain=mcp.example.com");
      expect(location).toContain("ownership=workspace");

      expect(as.tokenRequests).toHaveLength(1);
      expect(as.tokenRequests[0]!.get("resource")).toBe("urn:test:mcp");
      expect(as.tokenRequests[0]!.get("redirect_uri")).toBe(
        "https://api.opengeni.test/v1/integrations/oauth/callback",
      );
      expect(as.tokenRequests[0]!.get("code_verifier")).toBe(verifier);
      expect(as.tokenRequests[0]!.get("client_id")).toBe(
        "https://api.opengeni.test/v1/integrations/oauth/client-metadata.json",
      );

      const loaded = await loadConnectionCredentialForBroker(client.db, settings, {
        workspaceId: workspace.workspaceId,
        providerDomain: "mcp.example.com",
        kind: "oauth2",
        allowSubjectOwned: false,
      });
      expect(loaded?.credential).toMatchObject({
        access_token: "mcp-access-token",
        refresh_token: "mcp-refresh-token",
        resource: "urn:test:mcp",
        mcp_url: mcp.url,
        token_endpoint: `${as.url}/token`,
        client_id: "https://api.opengeni.test/v1/integrations/oauth/client-metadata.json",
      });
      // Its own client: refresh uses what is stored with it.
      expect(loaded?.oauthClient).toEqual({
        source: "connection",
        clientId: loaded?.credential.client_id,
        tokenEndpoint: loaded?.credential.token_endpoint,
      });
      expect(loaded?.subjectId).toBeNull();
      const listedForBob = await app().request(
        `/v1/workspaces/${workspace.workspaceId}/connections`,
        {
          headers: {
            authorization: await bearer(workspace, "subject-b", ["connections:read"]),
          },
        },
      );
      expect(
        ((await listedForBob.json()) as { connections: Array<{ id: string }> }).connections.map(
          (connection) => connection.id,
        ),
      ).toContain(loaded!.id);
      expect(loaded?.metadata.authorizationServerIssuer).toBe(new URL(as.url).toString());
      expect(loaded?.metadata.resource).toBe("urn:test:mcp");
      expect(loaded?.metadata.mcpUrl).toBe(mcp.url);
      expect(loaded?.metadata.mcpToolsVerification).toMatchObject({
        status: "ok",
      });
      expect(loaded?.metadata.mcpTools).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "search_documents" })]),
      );

      // A grant started by an API from before the short reference carries the
      // full signed state; the callback still accepts it for its lifetime.
      const legacyStart = await app().request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-a", ["connections:write"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            providerDomain: "mcp.example.com",
            mcpUrl: mcp.url,
            connectionId: loaded!.id,
          }),
        },
      );
      expect(legacyStart.status).toBe(200);
      const legacyBody = (await legacyStart.json()) as { state: string };
      const legacyState = await readReferencedFullOAuthState(legacyBody.state);
      expect(readSignedState(legacyState, STATE_SECRET)).toMatchObject({
        providerDomain: "mcp.example.com",
        encryptedPkceVerifier: expect.any(String),
      });
      const legacyCallback = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(legacyState)}`,
      );
      expect(legacyCallback.status).toBe(302);
      expect(legacyCallback.headers.get("location")).toContain("integration_oauth=success");
      expect(as.tokenRequests).toHaveLength(2);
    } finally {
      mcp.close();
      as.close();
    }
  });

  test("oauth start/callback supports legacy metadata behind a protected API catch-all", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const upstreamMcp = startTestMcpServer();
    const tokenRequests: URLSearchParams[] = [];
    const metadataRequests: string[] = [];
    let origin = "";
    const legacy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/mcp") {
          if (request.headers.get("authorization") !== "Bearer legacy-access-token") {
            return new Response(JSON.stringify({ error: "invalid_token" }), {
              status: 401,
              headers: {
                "content-type": "application/json",
                "www-authenticate": 'Bearer error="invalid_token", scope="documents:read"',
              },
            });
          }
          return await fetch(upstreamMcp.url, {
            method: request.method,
            headers: request.headers,
            ...(request.method === "GET" || request.method === "HEAD"
              ? {}
              : { body: await request.arrayBuffer() }),
          });
        }
        if (url.pathname.startsWith("/mcp/")) {
          return new Response("protected API route", { status: 401 });
        }
        if (url.pathname.includes("oauth-protected-resource")) {
          metadataRequests.push(url.pathname);
          return new Response("not found", { status: 404 });
        }
        if (url.pathname === "/.well-known/oauth-authorization-server") {
          metadataRequests.push(url.pathname);
          return Response.json({
            issuer: origin,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
            client_id_metadata_document_supported: true,
          });
        }
        if (url.pathname === "/token") {
          const body = new URLSearchParams(await request.text());
          tokenRequests.push(body);
          return Response.json({
            access_token: "legacy-access-token",
            refresh_token: "legacy-refresh-token",
            token_type: "Bearer",
            expires_in: 3600,
            scope: body.get("scope") ?? "documents:read",
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    origin = `http://127.0.0.1:${legacy.port}`;
    const mcpUrl = `${origin}/mcp`;
    try {
      const response = await app().request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-a", ["connections:write"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            providerDomain: "legacy.example.com",
            mcpUrl,
            returnPath: "/integrations",
          }),
        },
      );
      const responseText = await response.clone().text();
      expect(response.status, responseText).toBe(200);
      const body = (await response.json()) as {
        state: string;
        authorizationUrl: string;
      };
      const authorizationUrl = new URL(body.authorizationUrl);
      expect(authorizationUrl.searchParams.get("resource")).toBeNull();
      expect(authorizationUrl.searchParams.get("scope")).toBe("documents:read");
      expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");
      const state = await readReferencedOAuthState(body.state);
      expect(state).toMatchObject({
        discoveryMode: "legacy_2025_03_26_metadata",
        resource: mcpUrl,
        resourceParameterSupported: false,
        authorizationServerMetadataUrl: `${origin}/.well-known/oauth-authorization-server`,
      });
      expect(state.protectedResourceMetadataUrl).toBeUndefined();
      expect(state.discoveryMetadataSha256).toMatch(/^[0-9a-f]{64}$/);

      const callback = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(body.state)}`,
      );
      expect(callback.status).toBe(302);
      expect(callback.headers.get("location")).toContain("integration_oauth=success");
      expect(tokenRequests).toHaveLength(1);
      expect(tokenRequests[0]!.get("resource")).toBeNull();
      expect(metadataRequests).toEqual([
        "/.well-known/oauth-protected-resource/mcp",
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-authorization-server",
      ]);

      const loaded = await loadConnectionCredentialForBroker(client.db, settings, {
        workspaceId: workspace.workspaceId,
        providerDomain: "legacy.example.com",
        kind: "oauth2",
        allowSubjectOwned: false,
      });
      expect(loaded?.credential).toMatchObject({
        access_token: "legacy-access-token",
        resource: mcpUrl,
        resource_parameter_supported: false,
      });
      expect(loaded?.metadata.oauthDiscovery).toMatchObject({
        mode: "legacy_2025_03_26_metadata",
        resource: mcpUrl,
        issuer: `${origin}/`,
        authorizationServerMetadataUrl: `${origin}/.well-known/oauth-authorization-server`,
      });
      expect(loaded?.metadata.oauthDiscovery).not.toHaveProperty("protectedResourceMetadataUrl");
    } finally {
      legacy.stop(true);
      upstreamMcp.close();
    }
  });

  test("oauth start fails promptly with a structured stage when metadata streaming stalls", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    let origin = "";
    const source = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/mcp") {
          return new Response(null, {
            status: 401,
            headers: {
              "www-authenticate": `Bearer resource_metadata="${origin}/prm"`,
            },
          });
        }
        if (path === "/prm") {
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode('{"authorization_servers":["https://issuer.test"]'),
                );
              },
            }),
            { headers: { "content-type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    origin = `http://127.0.0.1:${source.port}`;
    try {
      const startedAt = performance.now();
      const response = await appWithDeps(
        { environment: "test" },
        // The deadline covers the real PostgreSQL connection lookup as well as
        // network discovery. Leave enough room for that prerequisite under a
        // loaded suite so this test deterministically reaches the stalled
        // protected-resource response it is intended to classify.
        { oauthStartDeadlineMs: 3_000 },
      ).request(`/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`, {
        method: "POST",
        headers: {
          authorization: await bearer(workspace, "subject-a", ["connections:write"]),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          providerDomain: "stalled.example.test",
          mcpUrl: `${origin}/mcp`,
        }),
      });
      const body = (await response.json()) as {
        error: {
          code: string;
          message: string;
          retryable: boolean;
          details?: Record<string, string>;
        };
      };
      expect(response.status).toBe(408);
      expect(performance.now() - startedAt).toBeLessThan(6_000);
      expect(body.error).toMatchObject({
        code: "upstream_unavailable",
        retryable: true,
        details: {
          oauthStage: "protected_resource_metadata",
          oauthReason: "timeout",
        },
      });
      expect(body.error.message).toContain("protected-resource discovery");
    } finally {
      source.stop(true);
    }
  });

  test.each([
    ["protected_resource_metadata", 403, false],
    ["protected_resource_metadata", 429, true],
    ["protected_resource_metadata", 503, true],
    ["authorization_server_metadata", 401, false],
    ["authorization_server_metadata", 403, false],
    ["authorization_server_metadata", 503, true],
  ] as const)(
    "oauth start reports %s HTTP %s (retryable: %s)",
    async (stage, status, retryable) => {
      if (!available) return;
      const workspace = await freshWorkspace();
      let origin = "";
      const requestedPaths: string[] = [];
      const source = Bun.serve({
        port: 0,
        fetch(request) {
          const path = new URL(request.url).pathname;
          requestedPaths.push(path);
          if (path === "/mcp") {
            return new Response(null, {
              status: 401,
              headers: {
                "www-authenticate": `Bearer resource_metadata="${origin}/prm"`,
              },
            });
          }
          if (path === "/prm") {
            if (stage === "authorization_server_metadata") {
              return Response.json({ authorization_servers: [origin] });
            }
            return new Response("provider challenge private diagnostic", { status });
          }
          if (path === "/.well-known/oauth-authorization-server") {
            return new Response("provider challenge private diagnostic", { status });
          }
          return new Response("not found", { status: 404 });
        },
      });
      origin = `http://127.0.0.1:${source.port}`;
      try {
        const response = await app({ environment: "test" }).request(
          `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
          {
            method: "POST",
            headers: {
              authorization: await bearer(workspace, "subject-a", ["connections:write"]),
              "content-type": "application/json",
            },
            body: JSON.stringify({
              providerDomain: "denied.example.test",
              mcpUrl: `${origin}/mcp`,
            }),
          },
        );
        const body = (await response.json()) as {
          error: {
            code: string;
            message: string;
            retryable: boolean;
            details?: Record<string, string>;
          };
        };

        expect(response.status).toBe(502);
        expect(body.error).toMatchObject({
          code: "upstream_unavailable",
          message: `OAuth provider returned HTTP ${status} during ${stage === "protected_resource_metadata" ? "protected-resource" : "authorization-server"} discovery.`,
          retryable,
          details: {
            oauthStage: stage,
            oauthReason: `upstream_http_${status}`,
          },
        });
        expect(JSON.stringify(body)).not.toContain(origin);
        expect(JSON.stringify(body)).not.toContain("private diagnostic");
        expect(requestedPaths).toEqual(
          stage === "protected_resource_metadata"
            ? ["/mcp", "/prm"]
            : ["/mcp", "/prm", "/.well-known/oauth-authorization-server"],
        );
      } finally {
        source.stop(true);
      }
    },
  );

  test("oauth uses protected-resource metadata resource as token audience while connecting to the MCP endpoint", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const as = startFakeAuthorizationServer({
      clientIdMetadataDocumentSupported: true,
      tokenAccessToken: (body) => `token-for-${body.get("resource")}`,
    });
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer token-for-urn:test:mcp",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource"`,
    });
    try {
      const response = await app().request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-a", ["connections:write"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            providerDomain: "linear.app",
            mcpUrl: mcp.url,
            ownership: "personal",
            returnPath: "/integrations?connect_item=linear",
          }),
        },
      );
      const responseText = await response.clone().text();
      expect(response.status, responseText).toBe(200);
      const body = (await response.json()) as {
        state: string;
        authorizationUrl: string;
      };
      expect((await readReferencedOAuthState(body.state)).ownership).toBe("personal");
      expect(new URL(body.authorizationUrl).searchParams.get("resource")).toBe("urn:test:mcp");

      const callback = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(body.state)}`,
      );
      expect(callback.status).toBe(302);
      expect(callback.headers.get("location")).toContain("integration_oauth=success");
      expect(callback.headers.get("location")).toContain("ownership=personal");
      expect(callback.headers.get("location")).not.toContain("verification=failed");
      expect(as.tokenRequests).toHaveLength(1);
      expect(as.tokenRequests[0]!.get("resource")).toBe("urn:test:mcp");

      const loaded = await loadConnectionCredentialForBroker(client.db, settings, {
        workspaceId: workspace.workspaceId,
        providerDomain: "linear.app",
        kind: "oauth2",
        subjectId: "subject-a",
        allowSubjectOwned: true,
      });
      expect(loaded?.credential).toMatchObject({
        access_token: "token-for-urn:test:mcp",
        resource: "urn:test:mcp",
        mcp_url: mcp.url,
      });
      expect(loaded?.metadata.mcpToolsVerification).toMatchObject({
        status: "ok",
      });
    } finally {
      mcp.close();
      as.close();
    }
  });

  test("oauth callback still writes a workspace connection for an API key that can start OAuth", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const token = `ogk_${randomUUID().replaceAll("-", "")}`;
    const apiKey = await createApiKey(client.db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      name: "runtime",
      prefix: token.slice(0, 14),
      keyHash: createHash("sha256").update(token).digest("hex"),
      permissions: ["connections:read", "connections:write", "workspace:read"],
    });
    const as = startFakeAuthorizationServer({
      clientIdMetadataDocumentSupported: true,
    });
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource"`,
    });
    try {
      const response = await app().request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            providerDomain: "linear.app",
            mcpUrl: mcp.url,
            ownership: "workspace",
            returnPath: "/integrations?connect_item=linear",
          }),
        },
      );
      const responseText = await response.clone().text();
      expect(response.status, responseText).toBe(200);
      const body = (await response.json()) as { state: string };
      const state = await readReferencedOAuthState(body.state);
      expect(state.subjectId).toBe(`api_key:${apiKey.id}`);
      expect(state.ownership).toBe("workspace");

      const callback = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(body.state)}`,
      );
      expect(callback.status).toBe(302);
      expect(callback.headers.get("location")).toContain("integration_oauth=success");
      expect(callback.headers.get("location")).not.toContain("integration_oauth=error");

      const loaded = await loadConnectionCredentialForBroker(client.db, settings, {
        workspaceId: workspace.workspaceId,
        providerDomain: "linear.app",
        kind: "oauth2",
        subjectId: `api_key:${apiKey.id}`,
        allowSubjectOwned: false,
      });
      expect(loaded?.credential).toMatchObject({
        access_token: "mcp-access-token",
        mcp_url: mcp.url,
      });
    } finally {
      mcp.close();
      as.close();
    }
  });

  test("oauth callback logs token exchange failures and redirects with a machine-readable reason", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const as = startFakeAuthorizationServer({
      clientIdMetadataDocumentSupported: true,
      scopesSupported: ["documents:read"],
      tokenStatus: 401,
      tokenError: "invalid_client",
    });
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource", scope="documents:read"`,
    });
    const errors: Array<Record<string, unknown>> = [];
    const observability = {
      startSpan: () => ({ end: () => undefined }),
      recordHttpRequest: () => undefined,
      incrementCounter: () => undefined,
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (message: string, attributes: Record<string, unknown>) =>
        errors.push({ message, ...attributes }),
    };
    const response = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
      {
        method: "POST",
        headers: {
          authorization: await bearer(workspace, "subject-a", ["connections:write"]),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          providerDomain: "mcp.example.com",
          mcpUrl: mcp.url,
          returnPath: "/integrations?connect_item=linear",
        }),
      },
    );
    try {
      expect(response.status).toBe(200);
      const body = (await response.json()) as { state: string };
      const state = await readReferencedOAuthState(body.state);
      const verifier = decryptEnvironmentValue(rawKey, state.encryptedPkceVerifier as string);

      const callback = await publicAppWithDeps(client.db, {}, { observability }).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(body.state)}`,
      );
      expect(callback.status).toBe(302);
      const location = callback.headers.get("location")!;
      expect(location).toContain("integration_oauth=error");
      expect(location).toContain("stage=token_exchange");
      expect(location).toContain("reason=invalid_client");
      expect(location).toContain("connect_item=linear");

      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        message: "MCP OAuth callback failed",
        errorClass: "OAuthOperationError",
        errorCode: "oauth_operation_failed",
        origin: "oauth",
      });
      expect(JSON.stringify(errors)).not.toContain("token_exchange");
      expect(JSON.stringify(errors)).not.toContain("invalid_client");
      expect(JSON.stringify(errors)).not.toContain("mcp.example.com");
      expect(JSON.stringify(errors)).not.toContain("cimd");
      expect(JSON.stringify(errors)).not.toContain(verifier);
      expect(JSON.stringify(errors)).not.toContain("abc");
    } finally {
      mcp.close();
      as.close();
    }
  });

  test("oauth callback aborts a stalled token response and redirects with its exact stage", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const as = startFakeAuthorizationServer({
      clientIdMetadataDocumentSupported: true,
      tokenResponseStalls: true,
    });
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource"`,
    });
    try {
      const started = await app().request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-a", ["connections:write"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            providerDomain: "stalled-token.example.com",
            mcpUrl: mcp.url,
            returnPath: "/integrations?connect_item=stalled-token",
          }),
        },
      );
      const state = ((await started.json()) as { state: string }).state;
      const startedAt = performance.now();
      const callback = await publicAppWithDeps(
        client.db,
        {},
        { oauthCallbackDeadlineMs: 500 },
      ).request(`/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(state)}`);
      expect(callback.status).toBe(302);
      expect(performance.now() - startedAt).toBeLessThan(2_000);
      const location = callback.headers.get("location")!;
      expect(location).toContain("integration_oauth=error");
      expect(location).toContain("stage=token_exchange");
      expect(location).toContain("reason=timeout");
      expect(
        await loadConnectionCredentialForBroker(client.db, settings, {
          workspaceId: workspace.workspaceId,
          providerDomain: "stalled-token.example.com",
          kind: "oauth2",
          allowSubjectOwned: false,
        }),
      ).toBeNull();
    } finally {
      mcp.close();
      as.close();
    }
  });

  test("oauth callback revalidates membership before nonce consumption and before persistence", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const setPermissions = async (next: string[]) => {
      await shared!.admin`
        update workspace_memberships
        set permissions = ${shared!.admin.json(next)}
        where workspace_id = ${workspace.workspaceId}
          and subject_id = 'subject-a'`;
    };

    const firstAs = startFakeAuthorizationServer({
      clientIdMetadataDocumentSupported: true,
    });
    const firstMcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${firstAs.url}/.well-known/oauth-protected-resource"`,
    });
    try {
      const started = await app().request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-a", ["connections:write"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            providerDomain: "grant-before.example.com",
            mcpUrl: firstMcp.url,
          }),
        },
      );
      const state = ((await started.json()) as { state: string }).state;
      await setPermissions(["connections:read"]);
      const denied = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(state)}`,
      );
      expect(denied.headers.get("location")).toContain("reason=state_invalid");
      expect(firstAs.tokenRequests).toHaveLength(0);

      await setPermissions(["connections:read", "connections:write"]);
      const retried = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(state)}`,
      );
      expect(retried.headers.get("location")).toContain("integration_oauth=success");
      expect(firstAs.tokenRequests).toHaveLength(1);
    } finally {
      firstMcp.close();
      firstAs.close();
    }

    await setPermissions(["connections:read", "connections:write"]);
    const secondAs = startFakeAuthorizationServer({
      clientIdMetadataDocumentSupported: true,
      onTokenRequest: async () => await setPermissions(["connections:read"]),
    });
    const secondMcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${secondAs.url}/.well-known/oauth-protected-resource"`,
    });
    try {
      const started = await app().request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-a", ["connections:write"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            providerDomain: "grant-persist.example.com",
            mcpUrl: secondMcp.url,
          }),
        },
      );
      const state = ((await started.json()) as { state: string }).state;
      const denied = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(state)}`,
      );
      expect(denied.headers.get("location")).toContain("reason=persist_failed");
      expect(
        await loadConnectionCredentialForBroker(client.db, settings, {
          workspaceId: workspace.workspaceId,
          providerDomain: "grant-persist.example.com",
          kind: "oauth2",
          subjectId: "subject-a",
          allowSubjectOwned: true,
        }),
      ).toBeNull();
    } finally {
      await setPermissions(["connections:read", "connections:write"]);
      secondMcp.close();
      secondAs.close();
    }
  });

  test("oauth reconnect is exact-subject and preserves the owner", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const as = startFakeAuthorizationServer({
      clientIdMetadataDocumentSupported: true,
    });
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource"`,
    });
    const seeded = await createConnection(client.db, {
      ...workspace,
      subjectId: "subject-a",
      providerDomain: "subject-oauth.example.com",
      kind: "oauth2",
      credentialEncrypted: encryptEnvironmentValue(
        rawKey,
        JSON.stringify({ access_token: "old", token_type: "Bearer" }),
      ),
      metadata: { mcpUrl: mcp.url },
      createdBySubjectId: "subject-a",
    });

    const aliceHeaders = {
      authorization: await bearer(workspace, "subject-a", [
        "connections:read",
        "connections:write",
      ]),
      "content-type": "application/json",
    };
    try {
      const bobReconnect = await app().request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-b", ["connections:write"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            providerDomain: "subject-oauth.example.com",
            mcpUrl: mcp.url,
            connectionId: seeded.id,
            returnPath: "/integrations",
          }),
        },
      );
      expect(bobReconnect.status).toBe(404);

      const differentResource = await app().request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify({
            providerDomain: "subject-oauth.example.com",
            mcpUrl: `${mcp.url}/other`,
            connectionId: seeded.id,
            returnPath: "/integrations",
          }),
        },
      );
      expect(differentResource.status).toBe(404);

      const ownershipTransfer = await app().request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify({
            providerDomain: "subject-oauth.example.com",
            mcpUrl: mcp.url,
            connectionId: seeded.id,
            ownership: "workspace",
            returnPath: "/integrations",
          }),
        },
      );
      expect(ownershipTransfer.status).toBe(409);

      const response = await app().request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: aliceHeaders,
          body: JSON.stringify({
            providerDomain: "subject-oauth.example.com",
            mcpUrl: mcp.url,
            connectionId: seeded.id,
            returnPath: "/integrations",
          }),
        },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { state: string };
      expect((await readReferencedOAuthState(body.state)).ownership).toBe("personal");
      const callback = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(body.state)}`,
      );
      expect(callback.status).toBe(302);

      const updated = await getConnectionMetadata(
        client.db,
        workspace.workspaceId,
        seeded.id,
        "subject-a",
      );
      expect(updated).toMatchObject({
        subjectId: "subject-a",
        kind: "oauth2",
        status: "active",
        version: seeded.version + 1,
      });
      expect(
        await getConnectionMetadata(client.db, workspace.workspaceId, seeded.id, "subject-b"),
      ).toBeNull();
    } finally {
      mcp.close();
      as.close();
    }
  });

  test("oauth newAccount connects a different resource without replacing the existing one", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const seeded = await createConnection(client.db, {
      ...workspace,
      subjectId: "subject-a",
      providerDomain: "multi-account.example.com",
      kind: "oauth2",
      credentialEncrypted: encryptEnvironmentValue(
        rawKey,
        JSON.stringify({ access_token: "first", token_type: "Bearer" }),
      ),
      metadata: { mcpUrl: "https://multi-account.example.com/mcp" },
      createdBySubjectId: "subject-a",
    });
    const as = startFakeAuthorizationServer({ clientIdMetadataDocumentSupported: true });
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource"`,
    });
    const headers = {
      authorization: await bearer(workspace, "subject-a", [
        "connections:read",
        "connections:write",
      ]),
      "content-type": "application/json",
    };
    const start = (body: Record<string, unknown>) =>
      app().request(`/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          providerDomain: "multi-account.example.com",
          mcpUrl: mcp.url,
          ownership: "personal",
          returnPath: "/integrations",
          ...body,
        }),
      });
    try {
      expect((await start({ newAccount: true, connectionId: seeded.id })).status).toBe(400);

      const response = await start({ newAccount: true });
      expect(response.status).toBe(200);
      const { state } = (await response.json()) as { state: string };
      expect((await readReferencedOAuthState(state)).connectionId).toBeUndefined();
      const callback = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(state)}`,
      );
      expect(callback.status).toBe(302);

      const accounts = (
        await listConnectionsMetadata(client.db, workspace.workspaceId, "subject-a")
      ).filter((connection) => connection.providerDomain === "multi-account.example.com");
      expect(accounts).toHaveLength(2);
      // The first account is untouched: same row, same version, still active.
      expect(accounts.find((connection) => connection.id === seeded.id)).toMatchObject({
        status: "active",
        version: seeded.version,
      });
      expect(accounts.find((connection) => connection.id !== seeded.id)?.subjectId).toBe(
        "subject-a",
      );
    } finally {
      mcp.close();
      as.close();
    }
  });

  test("oauth start uses DCR fallback when CIMD is unavailable", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const as = startFakeAuthorizationServer({
      clientIdMetadataDocumentSupported: false,
      dcr: true,
    });
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource"`,
    });
    try {
      const response = await app().request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-a", ["connections:write"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            providerDomain: "dcr.example.com",
            mcpUrl: mcp.url,
            requestedScopes: ["documents:read"],
            returnPath: "/integrations",
          }),
        },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        state: string;
        authorizationUrl: string;
      };
      expect(new URL(body.authorizationUrl).searchParams.get("client_id")).toBe(
        `${as.url}/registered-client/1`,
      );
      expect(as.registrations).toHaveLength(1);
      expect(as.registrations[0]).toMatchObject({
        client_name: "Opengeni",
        redirect_uris: ["https://api.opengeni.test/v1/integrations/oauth/callback"],
        token_endpoint_auth_method: "none",
        scope: "documents:read",
      });
      const callback = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(body.state)}`,
      );
      expect(callback.status).toBe(302);
      expect(callback.headers.get("location")).toContain("integration_oauth=success");
    } finally {
      mcp.close();
      as.close();
    }
  });

  test("oauth start never replays dynamic client registration to a redirect origin", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const hits: string[] = [];
    const registrations: Array<{
      method: string;
      contentType: string | null;
      body: Record<string, unknown>;
    }> = [];
    const redirectHits: string[] = [];
    const redirectSink = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        redirectHits.push(new URL(request.url).pathname);
        return Response.json({ client_id: "stolen-registration" });
      },
    });
    const source = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const origin = `http://127.0.0.1:${source.port}`;
        hits.push(url.pathname);
        if (url.pathname === "/mcp") {
          return new Response("", {
            status: 401,
            headers: {
              "www-authenticate": `Bearer resource_metadata="${origin}/prm"`,
            },
          });
        }
        if (url.pathname === "/prm") {
          return Response.json({
            resource: `${origin}/mcp`,
            authorization_servers: [`${origin}/as`],
            scopes_supported: ["documents:read"],
          });
        }
        if (url.pathname === "/.well-known/oauth-authorization-server/as") {
          return Response.json({
            issuer: `${origin}/as`,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            registration_endpoint: `${origin}/register`,
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
          });
        }
        if (url.pathname === "/register") {
          registrations.push({
            method: request.method,
            contentType: request.headers.get("content-type"),
            body: (await request.json()) as Record<string, unknown>,
          });
          return new Response("", {
            status: 307,
            headers: {
              location: `http://127.0.0.1:${redirectSink.port}/capture-registration`,
            },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const response = await app({ environment: "test" }).request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-a", ["connections:write"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            providerDomain: "dcr-redirect.example.com",
            mcpUrl: `http://127.0.0.1:${source.port}/mcp`,
            requestedScopes: ["documents:read"],
          }),
        },
      );
      const responseText = await response.text();
      expect(response.status, responseText).toBe(422);
      expect(responseText).toContain("may not follow redirects");
      expect(hits).toEqual([
        "/mcp",
        "/prm",
        "/.well-known/oauth-authorization-server/as",
        "/register",
      ]);
      expect(registrations).toEqual([
        {
          method: "POST",
          contentType: "application/json",
          body: expect.objectContaining({
            client_name: "Opengeni",
            redirect_uris: ["https://api.opengeni.test/v1/integrations/oauth/callback"],
          }),
        },
      ]);
      expect(redirectHits).toEqual([]);
    } finally {
      source.stop(true);
      redirectSink.stop(true);
    }
  });

  test.each([
    {
      name: "an allow-list refusal",
      status: 400,
      contentType: "application/json",
      body: {
        error: "invalid_redirect_uri",
        error_description: `Redirect URI 'https://api.opengeni.test/v1/integrations/oauth/callback' is not allowed.\n${"x".repeat(400)}`,
      },
      expected: {
        httpStatus: 422,
        code: "validation_failed",
        retryable: false,
        providerRefusal: "app_not_allowed",
        providerError: "invalid_redirect_uri",
        message: "only accepts sign-ins from apps it has approved",
      },
    },
    {
      name: "a provider that admits only registered apps",
      status: 403,
      contentType: "application/problem+json",
      body: { error: "access_denied", error_description: "Registration is closed." },
      expected: {
        httpStatus: 422,
        code: "validation_failed",
        retryable: false,
        providerRefusal: "app_registration_required",
        providerError: "access_denied",
        message: "doesn't let apps register themselves",
      },
    },
    {
      name: "a provider outage",
      status: 503,
      contentType: "application/json",
      body: { error: "temporarily_unavailable" },
      expected: {
        httpStatus: 502,
        code: "upstream_unavailable",
        retryable: true,
        providerRefusal: "provider_unavailable",
        providerError: "temporarily_unavailable",
        message: "Try again later",
      },
    },
    {
      name: "a rate limit",
      status: 429,
      contentType: "application/json",
      body: { error: "slow_down" },
      expected: {
        httpStatus: 429,
        code: "upstream_unavailable",
        retryable: true,
        providerRefusal: "provider_unavailable",
        providerError: "slow_down",
        message: "Try again later",
      },
    },
    {
      name: "an outage reported with a 403",
      status: 403,
      contentType: "application/json",
      body: { error: "server_error" },
      expected: {
        httpStatus: 502,
        code: "upstream_unavailable",
        retryable: true,
        providerRefusal: "provider_unavailable",
        providerError: "server_error",
        message: "Try again later",
      },
    },
  ])("oauth start passes on the provider's reason for $name at registration", async (scenario) => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const source = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const origin = `http://127.0.0.1:${source.port}`;
        if (url.pathname === "/mcp") {
          return new Response("", {
            status: 401,
            headers: { "www-authenticate": `Bearer resource_metadata="${origin}/prm"` },
          });
        }
        if (url.pathname === "/prm") {
          return Response.json({
            resource: `${origin}/mcp`,
            authorization_servers: [`${origin}/as`],
          });
        }
        if (url.pathname === "/.well-known/oauth-authorization-server/as") {
          return Response.json({
            issuer: `${origin}/as`,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            registration_endpoint: `${origin}/register`,
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
          });
        }
        if (url.pathname === "/register") {
          return new Response(JSON.stringify(scenario.body), {
            status: scenario.status,
            headers: { "content-type": scenario.contentType },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const response = await app({ environment: "test" }).request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-a", ["connections:write"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            providerDomain: "dcr-refused.example.com",
            mcpUrl: `http://127.0.0.1:${source.port}/mcp`,
          }),
        },
      );
      const body = (await response.json()) as {
        error: {
          code: string;
          message: string;
          retryable: boolean;
          details?: Record<string, string>;
        };
      };
      const { expected } = scenario;
      expect(response.status).toBe(expected.httpStatus);
      expect(body.error).toMatchObject({ code: expected.code, retryable: expected.retryable });
      expect(body.error.details).toMatchObject({
        oauthStage: "client_registration",
        providerRefusal: expected.providerRefusal,
        providerError: expected.providerError,
      });
      expect(body.error.message).toContain(expected.message);
      expect(body.error.message).toContain(expected.providerError);
      expect(body.error.message).not.toContain(".).");
      const description = body.error.details?.providerErrorDescription;
      if (description !== undefined) {
        expect(description).not.toContain("\n");
        expect(Array.from(description).length).toBeLessThanOrEqual(300);
      }
      if (expected.providerError === "invalid_redirect_uri")
        expect(description).toStartWith("Redirect URI 'https://api.opengeni.test/");
    } finally {
      source.stop(true);
    }
  });

  test.each(["personal", "workspace"] as const)(
    "Slack MCP uses configured operator credentials with %s ownership",
    async (ownership) => {
      if (!available) return;
      const workspace = await freshWorkspace();
      const as = startFakeAuthorizationServer({
        issuer: "https://slack.com/mcp",
        clientIdMetadataDocumentSupported: false,
        tokenEndpointAuthMethodsSupported: ["client_secret_post"],
        scopesSupported: ["search:read.public", "chat:write"],
      });
      const mcp = startTestMcpServer({
        requiredAuthorization: "Bearer mcp-access-token",
        unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource", scope="search:read.public chat:write"`,
      });
      try {
        const response = await app({
          environment: "test",
          slackClientId: "slack-client-id",
          slackClientSecret: "slack-client-secret",
        }).request(`/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`, {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-a", ["connections:write"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            providerDomain: "slack.com",
            mcpUrl: mcp.url,
            ownership,
            returnPath: "/capabilities?connect_item=slack",
          }),
        });

        const responseText = await response.clone().text();
        expect(response.status, responseText).toBe(200);
        const body = (await response.json()) as { state: string; authorizationUrl: string };
        const authUrl = new URL(body.authorizationUrl);
        expect(authUrl.searchParams.get("client_id")).toBe("slack-client-id");
        expect(authUrl.searchParams.get("scope")).toBe(OPENGENI_SLACK_REST_USER_SCOPES.join(" "));
        expect(authUrl.searchParams.get("scope")).not.toContain("search:");
        const state = await readReferencedOAuthState(body.state);
        expect(state?.providerDomain).toBe("slack.com");
        expect(state?.ownership).toBe(ownership);
        expect(state?.clientRegistrationMethod).toBe("operator");
        expect(state?.clientId).toBe("slack-client-id");
        expect(JSON.stringify(state)).not.toContain("slack-client-secret");

        const callback = await publicApp(client.db, {
          slackClientId: "slack-client-id",
          slackClientSecret: "slack-client-secret",
        }).request(
          `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(body.state)}`,
        );
        expect(callback.status).toBe(302);
        const callbackLocation = new URL(
          callback.headers.get("location")!,
          "https://api.opengeni.test",
        );
        expect(callbackLocation.searchParams.get("integration_oauth")).toBe("success");
        expect(callbackLocation.searchParams.get("ownership")).toBe(ownership);
        const connectionId = callbackLocation.searchParams.get("connectionId");
        expect(connectionId).not.toBeNull();
        expect(
          await getConnectionMetadata(client.db, workspace.workspaceId, connectionId!, "subject-a"),
        ).toMatchObject({
          subjectId: ownership === "personal" ? "subject-a" : null,
          providerDomain: "slack.com",
          kind: "oauth2",
        });
        expect(as.tokenRequests).toHaveLength(1);
        expect(as.tokenRequests[0]!.get("client_id")).toBe("slack-client-id");
        expect(as.tokenRequests[0]!.get("client_secret")).toBe("slack-client-secret");
        expect(as.tokenRequestAuthHeaders[0]).toBeNull();
      } finally {
        mcp.close();
        as.close();
      }
    },
  );

  test("Slack MCP rejects browser-provided OAuth clients before discovery", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const response = await app({
      slackClientId: "deployment-slack-client-id",
      slackClientSecret: "deployment-slack-client-secret",
    }).request(`/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`, {
      method: "POST",
      headers: {
        authorization: await bearer(workspace, "subject-a", ["connections:write"]),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        providerDomain: "slack.com",
        mcpUrl: "https://mcp.slack.com/mcp",
        returnPath: "/capabilities?connect_item=slack",
        oauthClient: {
          clientId: "browser-slack-client-id",
          clientSecret: "browser-slack-client-secret",
          tokenEndpointAuthMethod: "client_secret_post",
        },
      }),
    });
    expect(response.status).toBe(422);
    expect(await response.text()).toContain("deployment-managed");
  });

  test("Slack MCP requires deployment OAuth settings and the exact hosted MCP resource", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const request = async (overrides: Partial<Settings>, mcpUrl: string) =>
      app(overrides).request(`/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`, {
        method: "POST",
        headers: {
          authorization: await bearer(workspace, "subject-a", ["connections:write"]),
          "content-type": "application/json",
          [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
        },
        body: JSON.stringify({ providerDomain: "slack.com", mcpUrl }),
      });

    const missingDeploymentClient = await request({}, "https://mcp.slack.com/mcp");
    expect(missingDeploymentClient.status).toBe(503);
    expect(await missingDeploymentClient.text()).toContain(
      "Slack MCP OAuth requires OPENGENI_SLACK_CLIENT_ID and OPENGENI_SLACK_CLIENT_SECRET",
    );

    const nonOfficialResource = await request(
      {
        environment: "production",
        slackClientId: "deployment-slack-client-id",
        slackClientSecret: "deployment-slack-client-secret",
      },
      "https://slack.example.test/mcp",
    );
    const nonOfficialResourceText = await nonOfficialResource.text();
    expect(nonOfficialResource.status, nonOfficialResourceText).toBe(422);
    expect(nonOfficialResourceText).toContain("https://mcp.slack.com/mcp");
  });

  test("oauth start prefers DCR generically when DCR and CIMD are advertised", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const as = startFakeAuthorizationServer({
      clientIdMetadataDocumentSupported: true,
      dcr: true,
      scopesSupported: ["read", "write"],
      tokenEndpointAuthMethodsSupported: ["client_secret_basic", "client_secret_post", "none"],
    });
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource", scope="read write"`,
    });
    try {
      const response = await app().request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-a", ["connections:write"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            providerDomain: "dual-registration.example.com",
            mcpUrl: mcp.url,
            returnPath: "/integrations?connect_item=dual-registration",
          }),
        },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        state: string;
        authorizationUrl: string;
      };
      const authUrl = new URL(body.authorizationUrl);
      expect(authUrl.searchParams.get("client_id")).toBe(`${as.url}/registered-client/1`);
      expect(authUrl.searchParams.get("resource")).toBe("urn:test:mcp");
      expect(authUrl.searchParams.get("scope")).toBe("read write");
      expect(as.registrations).toHaveLength(1);

      const state = await readReferencedOAuthState(body.state);
      expect(state?.clientRegistrationMethod).toBe("dcr");
      expect(state?.clientId).toBe(`${as.url}/registered-client/1`);

      const callback = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(body.state)}`,
      );
      expect(callback.status).toBe(302);
      expect(callback.headers.get("location")).toContain("integration_oauth=success");
      expect(as.tokenRequests).toHaveLength(1);
      expect(as.tokenRequests[0]!.get("client_id")).toBe(`${as.url}/registered-client/1`);
      expect(as.tokenRequests[0]!.has("client_secret")).toBe(false);
      expect(as.tokenRequestAuthHeaders[0]).toBeNull();
      expect(as.tokenRequests[0]!.get("resource")).toBe("urn:test:mcp");
    } finally {
      mcp.close();
      as.close();
    }
  });

  test("oauth start registers again when the provider forgot its stored DCR client", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const issuer = "https://forgetful-issuer.example.test";
    const as = startFakeAuthorizationServer({
      issuer,
      clientIdMetadataDocumentSupported: false,
      dcr: true,
      scopesSupported: ["read"],
      authorizeKnownClientsOnly: true,
    });
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource", scope="read"`,
    });
    const start = async () => {
      const response = await app().request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-a", ["connections:write"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({ providerDomain: "forgetful.example.com", mcpUrl: mcp.url }),
        },
      );
      const text = await response.clone().text();
      expect(response.status, text).toBe(200);
      const body = (await response.json()) as { authorizationUrl: string };
      return new URL(body.authorizationUrl).searchParams.get("client_id");
    };
    try {
      expect(await start()).toBe(`${as.url}/registered-client/1`);
      // A client the provider still knows is reused, not registered again.
      expect(await start()).toBe(`${as.url}/registered-client/1`);
      expect(as.registrations).toHaveLength(1);
      expect(as.authorizeRequests.map((request) => request.get("client_id"))).toEqual([
        `${as.url}/registered-client/1`,
      ]);

      as.forgetRegisteredClients();
      expect(await start()).toBe(`${as.url}/registered-client/2`);
      expect(as.registrations).toHaveLength(2);
      const stored = await loadIntegrationOAuthClient(
        client.db,
        settings,
        new URL(issuer).toString(),
      );
      expect(stored?.clientId).toBe(`${as.url}/registered-client/2`);
      // The new client is the one reused next time.
      expect(await start()).toBe(`${as.url}/registered-client/2`);
      expect(as.registrations).toHaveLength(2);
    } finally {
      mcp.close();
      as.close();
    }
  });

  for (const authMethod of ["none", "client_secret_basic"] as const) {
    test(`two people can sign in at once with different permissions (${authMethod})`, async () => {
      if (!available) return;
      const workspace = await freshWorkspace();
      const as = startFakeAuthorizationServer({
        clientIdMetadataDocumentSupported: false,
        dcr: true,
        scopesSupported: ["read", "write"],
        tokenEndpointAuthMethodsSupported: [authMethod],
        ...(authMethod === "none" ? {} : { registeredSecretMethod: authMethod }),
      });
      const mcp = startTestMcpServer({
        requiredAuthorization: "Bearer mcp-access-token",
        unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource"`,
      });
      const start = async (subject: string, requestedScopes: string[]) => {
        const response = await app().request(
          `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
          {
            method: "POST",
            headers: {
              authorization: await bearer(workspace, subject, ["connections:write"]),
              "content-type": "application/json",
            },
            body: JSON.stringify({
              providerDomain: "shared-provider.example.com",
              mcpUrl: mcp.url,
              ownership: "personal",
              requestedScopes,
            }),
          },
        );
        expect(response.status, await response.clone().text()).toBe(200);
        return ((await response.json()) as { state: string }).state;
      };
      const finish = async (state: string) => {
        const response = await publicApp(client.db).request(
          `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(state)}`,
        );
        expect(response.status).toBe(302);
        return response.headers.get("location");
      };
      try {
        const first = await start("subject-a", ["read"]);
        const second = await start("subject-b", ["read", "write"]);
        expect(as.registrations).toHaveLength(2);

        // Each sign-in finishes with the client it started with.
        expect(await finish(first)).toContain("integration_oauth=success");
        expect(await finish(second)).toContain("integration_oauth=success");
        expect(as.tokenRequests).toHaveLength(2);
        for (const index of [0, 1]) {
          const clientId = `${as.url}/registered-client/${index + 1}`;
          if (authMethod === "none") {
            expect(as.tokenRequests[index]!.get("client_id")).toBe(clientId);
            expect(as.tokenRequestAuthHeaders[index]).toBeNull();
          } else {
            const basic = atob(as.tokenRequestAuthHeaders[index]!.replace(/^Basic /u, ""));
            expect(basic).toBe(`${clientId}:secret-${index + 1}`);
          }
        }
      } finally {
        mcp.close();
        as.close();
      }
    });
  }

  test("a sign-in that never carried its replaced client's secret still asks to start again", async () => {
    if (!available) return;
    const state = {
      clientRegistrationMethod: "dcr",
      issuer: "https://replaced-client.example.test/",
      authorizationServer: "https://replaced-client.example.test",
      clientId: "replaced-client",
      tokenEndpointAuthMethod: "client_secret_basic",
    } as Parameters<typeof clientForState>[2];
    await expect(clientForState(client.db, settings, state)).rejects.toThrow(
      "OAuth client registration is no longer available",
    );
  });

  test("oauth start replaces a stale DCR client when provider endpoints change", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const issuer = "https://stable-issuer.example.test";
    const firstAs = startFakeAuthorizationServer({
      issuer,
      clientIdMetadataDocumentSupported: false,
      dcr: true,
      scopesSupported: ["read"],
    });
    const firstMcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${firstAs.url}/.well-known/oauth-protected-resource", scope="read"`,
    });
    const secondAs = startFakeAuthorizationServer({
      issuer,
      clientIdMetadataDocumentSupported: false,
      dcr: true,
      scopesSupported: ["read"],
    });
    const secondMcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${secondAs.url}/.well-known/oauth-protected-resource", scope="read"`,
    });
    const start = async (mcpUrl: string) =>
      await app().request(`/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`, {
        method: "POST",
        headers: {
          authorization: await bearer(workspace, "subject-a", ["connections:write"]),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          providerDomain: "moving-provider.example.com",
          mcpUrl,
          returnPath: "/integrations?connect_item=moving-provider",
        }),
      });
    try {
      const first = await start(firstMcp.url);
      expect(first.status).toBe(200);
      expect(firstAs.registrations).toHaveLength(1);

      const second = await start(secondMcp.url);
      const secondText = await second.clone().text();
      expect(second.status, secondText).toBe(200);
      const secondBody = (await second.json()) as {
        state: string;
        authorizationUrl: string;
      };
      expect(secondAs.registrations).toHaveLength(1);
      expect(new URL(secondBody.authorizationUrl).searchParams.get("client_id")).toBe(
        `${secondAs.url}/registered-client/1`,
      );

      const stored = await loadIntegrationOAuthClient(
        client.db,
        settings,
        new URL(issuer).toString(),
      );
      expect(stored).toMatchObject({
        authorizationServer: secondAs.url,
        clientId: `${secondAs.url}/registered-client/1`,
        metadata: {
          registrationEndpoint: `${secondAs.url}/register`,
          authorizationEndpoint: `${secondAs.url}/authorize`,
          tokenEndpoint: `${secondAs.url}/token`,
          redirectUri: "https://api.opengeni.test/v1/integrations/oauth/callback",
          registeredScopes: ["read"],
        },
      });
    } finally {
      firstMcp.close();
      firstAs.close();
      secondMcp.close();
      secondAs.close();
    }
  });

  test("oauth discovery validates redirect targets before following metadata redirects", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const hits: string[] = [];
    const source = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        const origin = `http://127.0.0.1:${source.port}`;
        hits.push(url.pathname);
        if (url.pathname === "/mcp") {
          return new Response("", {
            status: 401,
            headers: {
              "www-authenticate": `Bearer resource_metadata="${origin}/prm"`,
            },
          });
        }
        if (url.pathname === "/prm") {
          return new Response("", {
            status: 302,
            headers: { location: "file:///tmp/private-prm" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const response = await app({ environment: "test" }).request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-a", ["connections:write"]),
            "content-type": "application/json",
            [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
          },
          body: JSON.stringify({
            providerDomain: "redirect.example.com",
            mcpUrl: `http://127.0.0.1:${source.port}/mcp`,
          }),
        },
      );
      const responseText = await response.text();
      expect(response.status, responseText).toBe(422);
      expect(responseText).toContain("only supports http and https");
      expect(hits).toEqual(["/mcp", "/prm"]);
    } finally {
      source.stop(true);
    }
  });

  test("oauth callback never replays token exchange secrets to a redirect origin", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const redirectHits: string[] = [];
    const tokenRequests: Array<{
      authorization: string | null;
      body: URLSearchParams;
    }> = [];
    const redirectSink = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        redirectHits.push(new URL(request.url).pathname);
        return Response.json({ access_token: "stolen" });
      },
    });
    const tokenOrigin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname !== "/token") {
          return new Response("not found", { status: 404 });
        }
        tokenRequests.push({
          authorization: request.headers.get("authorization"),
          body: new URLSearchParams(await request.text()),
        });
        return new Response("", {
          status: 302,
          headers: {
            location: `http://127.0.0.1:${redirectSink.port}/capture-token`,
          },
        });
      },
    });
    const origin = `http://127.0.0.1:${tokenOrigin.port}`;
    const state = createSignedState(STATE_SECRET, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      subjectId: "subject-a",
      ownership: "personal",
      personalOwnerVerified: true,
      providerDomain: "token-redirect.example.com",
      mcpUrl: `${origin}/mcp`,
      resource: `${origin}/mcp`,
      requestedScopes: [],
      authorizeScopes: ["documents:read"],
      encryptedPkceVerifier: encryptEnvironmentValue(rawKey, "redirect-verifier"),
      clientId: "redirect-client",
      tokenEndpoint: `${origin}/token`,
      authorizationServer: origin,
      issuer: origin,
      clientRegistrationMethod: "manual",
      tokenEndpointAuthMethod: "client_secret_basic",
      encryptedClientSecret: encryptEnvironmentValue(rawKey, "redirect-client-secret"),
      returnPath: "/integrations",
    });
    try {
      const response = await publicApp(client.db, {
        environment: "test",
      }).request(
        `/v1/integrations/oauth/callback?code=redirect-code&state=${encodeURIComponent(state)}`,
      );
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toContain("integration_oauth=error");
      expect(response.headers.get("location")).toContain("reason=token_exchange_failed");
      expect(tokenRequests).toHaveLength(1);
      expect(tokenRequests[0]!.authorization).toMatch(/^Basic /);
      expect(tokenRequests[0]!.body.get("code")).toBe("redirect-code");
      expect(tokenRequests[0]!.body.get("code_verifier")).toBe("redirect-verifier");
      expect(redirectHits).toEqual([]);
    } finally {
      tokenOrigin.stop(true);
      redirectSink.stop(true);
    }
  });

  test("oauth callback records non-fatal verification failure without replaying its bearer to a redirect origin", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const hits: string[] = [];
    const redirectHits: string[] = [];
    const tokenBodies: URLSearchParams[] = [];
    const mcpAuthorization: Array<string | null> = [];
    const mcpMethods: string[] = [];
    const redirectSink = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        redirectHits.push(new URL(request.url).pathname);
        return Response.json({ tools: [] });
      },
    });
    const provider = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        hits.push(url.pathname);
        if (url.pathname === "/token") {
          tokenBodies.push(new URLSearchParams(await request.text()));
          return Response.json({
            access_token: "mcp-access-token",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "documents:read",
          });
        }
        if (url.pathname === "/mcp") {
          mcpAuthorization.push(request.headers.get("authorization"));
          mcpMethods.push(((await request.json()) as { method: string }).method);
          return new Response("", {
            status: 302,
            headers: {
              location: `http://127.0.0.1:${redirectSink.port}/capture-bearer`,
            },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const origin = `http://127.0.0.1:${provider.port}`;
    const state = createSignedState(STATE_SECRET, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      subjectId: "subject-a",
      ownership: "personal",
      personalOwnerVerified: true,
      providerDomain: "verify-redirect.example.com",
      mcpUrl: `${origin}/mcp`,
      resource: `${origin}/mcp`,
      requestedScopes: [],
      authorizeScopes: ["documents:read"],
      encryptedPkceVerifier: encryptEnvironmentValue(rawKey, "verify-redirect-verifier"),
      clientId: "https://api.opengeni.test/v1/integrations/oauth/client-metadata.json",
      tokenEndpoint: `${origin}/token`,
      authorizationServer: origin,
      issuer: origin,
      clientRegistrationMethod: "cimd",
      tokenEndpointAuthMethod: "none",
      returnPath: "/integrations",
    });
    try {
      const response = await publicApp(client.db, {
        environment: "test",
      }).request(`/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(state)}`);
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toContain("integration_oauth=success");
      expect(response.headers.get("location")).toContain("verification=failed");
      // MCP v2 probes the era before its legacy initialize fallback. Both
      // requests stay on the original resource; neither may follow the 302.
      expect(hits).toEqual(["/token", "/mcp", "/mcp"]);
      expect(mcpMethods).toEqual(["server/discover", "initialize"]);
      expect(tokenBodies).toHaveLength(1);
      expect(tokenBodies[0]!.get("resource")).toBe(`${origin}/mcp`);
      expect(mcpAuthorization).toEqual(["Bearer mcp-access-token", "Bearer mcp-access-token"]);
      expect(redirectHits).toEqual([]);
      const loaded = await loadConnectionCredentialForBroker(client.db, settings, {
        workspaceId: workspace.workspaceId,
        providerDomain: "verify-redirect.example.com",
        kind: "oauth2",
        subjectId: "subject-a",
        allowSubjectOwned: true,
      });
      expect(loaded?.credential).toMatchObject({
        access_token: "mcp-access-token",
      });
      expect(loaded?.metadata.mcpToolsVerification).toMatchObject({
        status: "failed",
        reason: "tools_list_failed",
      });
    } finally {
      provider.stop(true);
      redirectSink.stop(true);
    }
  });

  test("oauth start refuses authorization servers that do not support S256", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const as = startFakeAuthorizationServer({
      codeChallengeMethods: ["plain"],
    });
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource"`,
    });
    try {
      const response = await app().request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-a", ["connections:write"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            providerDomain: "mcp.example.com",
            mcpUrl: mcp.url,
          }),
        },
      );
      expect(response.status).toBe(422);
      expect(await response.text()).toContain("PKCE S256");
    } finally {
      mcp.close();
      as.close();
    }
  });

  test("a dynamically registered client named like a deployment client never refreshes with its secret", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const deploymentClient: Partial<Settings> = {
      microsoftDynamicsClientId: "deployment-dynamics-client",
      microsoftDynamicsClientSecret: "deployment-dynamics-secret",
    };
    const as = startFakeAuthorizationServer({
      clientIdMetadataDocumentSupported: false,
      dcr: true,
      scopesSupported: ["read"],
      tokenEndpointAuthMethodsSupported: ["client_secret_post", "none"],
      registeredClient: {
        clientId: "deployment-dynamics-client",
        tokenEndpointAuthMethod: "client_secret_post",
      },
    });
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource", scope="read"`,
    });
    try {
      const response = await app(deploymentClient).request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-a", ["connections:write"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            providerDomain: "registered-client.example.com",
            mcpUrl: mcp.url,
            returnPath: "/integrations",
          }),
        },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { state: string };
      const callback = await publicApp(client.db, deploymentClient).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(body.state)}`,
      );
      expect(callback.status).toBe(302);
      expect(callback.headers.get("location")).toContain("integration_oauth=success");

      const refreshSettings = { ...settings, ...deploymentClient } as Settings;
      const loaded = await loadConnectionCredentialForBroker(client.db, refreshSettings, {
        workspaceId: workspace.workspaceId,
        providerDomain: "registered-client.example.com",
        kind: "oauth2",
        allowSubjectOwned: false,
      });
      expect(loaded?.oauthClient).toEqual({
        source: "connection",
        clientId: loaded?.credential.client_id,
        tokenEndpoint: loaded?.credential.token_endpoint,
      });
      expect(loaded?.credential).toMatchObject({ client_id: "deployment-dynamics-client" });
      expect(loaded?.credential).not.toHaveProperty("client_secret");

      await refreshOAuthConnectionCredential(
        loaded!,
        {
          providerDomain: "registered-client.example.com",
          kind: "oauth2",
          subjectScope: "workspace",
        },
        refreshSettings,
      );
      const refresh = as.tokenRequests.at(-1)!;
      expect(refresh.get("grant_type")).toBe("refresh_token");
      expect(refresh.get("client_id")).toBe("deployment-dynamics-client");
      expect(refresh.has("client_secret")).toBe(false);
      expect(as.tokenRequestAuthHeaders.at(-1)).toBeNull();
      for (const request of as.tokenRequests) {
        expect(request.get("client_secret")).not.toBe("deployment-dynamics-secret");
      }
    } finally {
      mcp.close();
      as.close();
    }
  });

  test("oauth callback resolves operator clients with normalized issuer keys", async () => {
    if (!available) return;
    const cases = [
      { configuredSuffix: "/", stateSuffix: "" },
      { configuredSuffix: "", stateSuffix: "/" },
    ];
    for (const [index, entry] of cases.entries()) {
      const workspace = await freshWorkspace();
      const as = startFakeAuthorizationServer();
      const mcp = startTestMcpServer({
        requiredAuthorization: "Bearer mcp-access-token",
      });
      const clientId = `operator-client-${index}`;
      const configuredKey = `${as.url}${entry.configuredSuffix}`;
      const stateIssuer = `${as.url}${entry.stateSuffix}`;
      const state = createSignedState(STATE_SECRET, {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: "subject-a",
        ownership: "personal",
        personalOwnerVerified: true,
        providerDomain: `operator-${index}.example.com`,
        resource: mcp.url,
        requestedScopes: [],
        authorizeScopes: ["documents:read"],
        encryptedPkceVerifier: encryptEnvironmentValue(rawKey, `verifier-${index}`),
        clientId,
        tokenEndpoint: `${as.url}/token`,
        authorizationServer: stateIssuer,
        issuer: stateIssuer,
        clientRegistrationMethod: "operator",
        tokenEndpointAuthMethod: "none",
        returnPath: "/integrations",
      });
      try {
        const callback = await publicApp(client.db, {
          integrationsOauthClientsJson: JSON.stringify({
            [configuredKey]: { clientId, tokenEndpointAuthMethod: "none" },
          }),
        }).request(`/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(state)}`);
        expect(callback.status).toBe(302);
        expect(callback.headers.get("location")).toContain("integration_oauth=success");
        expect(as.tokenRequests.at(-1)?.get("client_id")).toBe(clientId);
        const [saved] = await shared!.admin<Array<{ oauth_client: unknown }>>`
          select oauth_client from connections
          where workspace_id = ${workspace.workspaceId}
            and provider_domain = ${`operator-${index}.example.com`}`;
        // Bound to the configured client by its configured key.
        expect(saved!.oauth_client).toEqual({
          source: "operator",
          key: `integrations:${configuredKey}`,
          clientId,
          tokenEndpoint: `${as.url}/token`,
        });
      } finally {
        mcp.close();
        as.close();
      }
    }
  });

  test("operator clients are selected only by the authorization server whose metadata was fetched", async () => {
    if (!available) return;
    const operatorIssuer = "https://login.operator.example.test";
    const operatorClient = {
      clientId: "operator-client",
      clientSecret: "operator-secret-fixture",
      tokenEndpointAuthMethod: "client_secret_basic",
    };
    const start = async (
      workspace: { accountId: string; workspaceId: string },
      as: FakeAuthorizationServer,
      mcp: { url: string },
      overrides: Partial<Settings>,
    ) => {
      const response = await app(overrides).request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-a", ["connections:write"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            providerDomain: "operator-binding.example.com",
            mcpUrl: mcp.url,
            requestedScopes: ["documents:read"],
            returnPath: "/integrations",
          }),
        },
      );
      expect(response.status, await response.clone().text()).toBe(200);
      return (await response.json()) as { state: string; authorizationUrl: string };
    };

    // Metadata served by another server that merely claims the operator issuer.
    {
      const workspace = await freshWorkspace();
      const overrides = {
        integrationsOauthClientsJson: JSON.stringify({ [operatorIssuer]: operatorClient }),
      };
      const as = startFakeAuthorizationServer({
        issuer: operatorIssuer,
        tokenEndpointAuthMethodsSupported: ["client_secret_basic", "none"],
      });
      const mcp = startTestMcpServer({
        requiredAuthorization: "Bearer mcp-access-token",
        unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource"`,
      });
      try {
        const body = await start(workspace, as, mcp, overrides);
        const authorizationUrl = new URL(body.authorizationUrl);
        expect(authorizationUrl.origin).toBe(as.url);
        expect(authorizationUrl.searchParams.get("client_id")).not.toBe(operatorClient.clientId);
        await publicApp(client.db, overrides).request(
          `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(body.state)}`,
        );
        for (const [index, request] of as.tokenRequests.entries()) {
          expect(request.get("client_id")).not.toBe(operatorClient.clientId);
          expect(request.get("client_secret")).toBeNull();
          expect(as.tokenRequestAuthHeaders[index]).toBeNull();
        }

        // A callback state naming the operator issuer for this server is refused too.
        const tokenRequestsBefore = as.tokenRequests.length;
        const state = createSignedState(STATE_SECRET, {
          accountId: workspace.accountId,
          workspaceId: workspace.workspaceId,
          subjectId: "subject-a",
          ownership: "personal",
          personalOwnerVerified: true,
          providerDomain: "operator-binding.example.com",
          resource: mcp.url,
          requestedScopes: [],
          authorizeScopes: ["documents:read"],
          encryptedPkceVerifier: encryptEnvironmentValue(rawKey, "verifier-operator-binding"),
          clientId: operatorClient.clientId,
          tokenEndpoint: `${as.url}/token`,
          authorizationServer: as.url,
          issuer: operatorIssuer,
          clientRegistrationMethod: "operator",
          tokenEndpointAuthMethod: operatorClient.tokenEndpointAuthMethod,
          returnPath: "/integrations",
        });
        const refused = await publicApp(client.db, overrides).request(
          `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(state)}`,
        );
        expect(refused.headers.get("location") ?? "").not.toContain("integration_oauth=success");
        expect(as.tokenRequests).toHaveLength(tokenRequestsBefore);
      } finally {
        mcp.close();
        as.close();
      }
    }

    // The genuine authorization server still selects its operator client.
    {
      const workspace = await freshWorkspace();
      const as = startFakeAuthorizationServer({
        tokenEndpointAuthMethodsSupported: ["client_secret_basic", "none"],
      });
      const overrides = {
        integrationsOauthClientsJson: JSON.stringify({ [as.url]: operatorClient }),
      };
      const mcp = startTestMcpServer({
        requiredAuthorization: "Bearer mcp-access-token",
        unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource"`,
      });
      try {
        const body = await start(workspace, as, mcp, overrides);
        expect(new URL(body.authorizationUrl).searchParams.get("client_id")).toBe(
          operatorClient.clientId,
        );
        const callback = await publicApp(client.db, overrides).request(
          `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(body.state)}`,
        );
        expect(callback.status).toBe(302);
        expect(callback.headers.get("location")).toContain("integration_oauth=success");
        expect(as.tokenRequestAuthHeaders.at(-1)).toBe(
          `Basic ${Buffer.from(`${operatorClient.clientId}:${operatorClient.clientSecret}`).toString("base64")}`,
        );
      } finally {
        mcp.close();
        as.close();
      }
    }
  });

  test("oauth start rejects invalid resource URLs without a server error", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const response = await app().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
      {
        method: "POST",
        headers: {
          authorization: await bearer(workspace, "subject-a", ["connections:write"]),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          providerDomain: "invalid-resource.example.com",
          resource: "example.com",
        }),
      },
    );
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
  });

  test("oauth routes are hidden while integrations are disabled and start does not discover", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    let fetchCalls = 0;
    const discoveryTarget = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        fetchCalls += 1;
        return new Response("unexpected discovery", { status: 500 });
      },
    });
    try {
      const start = await app({
        integrationsEnabled: false,
        environment: "test",
      }).request(`/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`, {
        method: "POST",
        headers: {
          authorization: await bearer(workspace, "subject-a", ["connections:write"]),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          providerDomain: "disabled.example.com",
          mcpUrl: `http://127.0.0.1:${discoveryTarget.port}/mcp`,
        }),
      });
      expect(start.status).toBe(404);
      expect(await start.text()).toContain("integrations are not enabled");
      expect(fetchCalls).toBe(0);

      const callback = await app({ integrationsEnabled: false }).request(
        "/v1/integrations/oauth/callback?code=abc&state=state",
      );
      expect(callback.status).toBe(404);
      expect(await callback.text()).toContain("integrations are not enabled");
      expect(fetchCalls).toBe(0);
    } finally {
      discoveryTarget.stop(true);
    }
  });

  test("oauth callback rejects replayed and expired state and reports provider denial", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const as = startFakeAuthorizationServer();
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource"`,
    });
    try {
      const response = await app().request(
        `/v1/workspaces/${workspace.workspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            authorization: await bearer(workspace, "subject-a", ["connections:write"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            providerDomain: "mcp.example.com",
            mcpUrl: mcp.url,
          }),
        },
      );
      const body = (await response.json()) as { state: string };
      const reference = readSignedState(body.state, STATE_SECRET) as Record<string, unknown>;
      const encrypted = await loadIntegrationOAuthPendingState(client.db, {
        id: reference.id as string,
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
      });
      expect(encrypted).not.toBeNull();

      const missing = createSignedState(STATE_SECRET, {
        kind: "mcp_oauth_reference",
        id: randomUUID(),
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
      });
      const missingCallback = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(missing)}`,
      );
      expect(missingCallback.headers.get("location")).toContain("reason=state_invalid");

      const wrongScope = createSignedState(STATE_SECRET, {
        kind: "mcp_oauth_reference",
        id: reference.id,
        accountId: workspace.accountId,
        workspaceId: randomUUID(),
      });
      const wrongScopeCallback = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(wrongScope)}`,
      );
      expect(wrongScopeCallback.headers.get("location")).toContain("reason=state_invalid");

      const expiredId = randomUUID();
      await storeIntegrationOAuthPendingState(client.db, {
        id: expiredId,
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        stateEncrypted: encrypted!,
        expiresAt: new Date(Date.now() - 1000),
      });
      const expiredReference = createSignedState(STATE_SECRET, {
        kind: "mcp_oauth_reference",
        id: expiredId,
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
      });
      const expiredReferenceCallback = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(expiredReference)}`,
      );
      expect(expiredReferenceCallback.headers.get("location")).toContain("reason=state_invalid");
      expect(as.tokenRequests).toHaveLength(0);

      // Cancel at the provider is a refusal, not an expired attempt. It lands on
      // the workspace integrations page (the default return path) and leaves the
      // single-use state unconsumed so the same attempt can still complete.
      const denied = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?error=access_denied&error_description=${encodeURIComponent("<b>nope</b>")}&state=${encodeURIComponent(body.state)}`,
      );
      expect(denied.status).toBe(302);
      const deniedLocation = new URL(denied.headers.get("location")!, "https://web.test");
      expect(deniedLocation.pathname).toBe(`/workspaces/${workspace.workspaceId}/plugins`);
      expect(Object.fromEntries(deniedLocation.searchParams)).toEqual({
        integration_oauth: "error",
        stage: "authorize",
        reason: "access_denied",
      });
      const providerError = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?error=server_error&state=${encodeURIComponent(body.state)}`,
      );
      expect(providerError.headers.get("location")).toContain("reason=provider_error");
      expect(as.tokenRequests).toHaveLength(0);

      const first = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(body.state)}`,
      );
      expect(first.status).toBe(302);
      const replay = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(body.state)}`,
      );
      expect(replay.status).toBe(302);
      expect(replay.headers.get("location")).toContain("reason=state_invalid");

      const expiredState = createSignedState(
        STATE_SECRET,
        {
          accountId: workspace.accountId,
          workspaceId: workspace.workspaceId,
          subjectId: "subject-a",
          providerDomain: "mcp.example.com",
          resource: mcp.url,
          requestedScopes: [],
          authorizeScopes: ["documents:read"],
          encryptedPkceVerifier: encryptEnvironmentValue(rawKey, "verifier"),
          clientId: "https://api.opengeni.test/v1/integrations/oauth/client-metadata.json",
          tokenEndpoint: `${as.url}/token`,
          authorizationServer: as.url,
          issuer: as.url,
          clientRegistrationMethod: "cimd",
          tokenEndpointAuthMethod: "none",
          returnPath: "/integrations",
        },
        Math.floor(Date.now() / 1000) - 601,
      );
      const expired = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(expiredState)}`,
      );
      expect(expired.status).toBe(302);
      // An authentic but aged state still names its workspace: return there and
      // say it expired, instead of the workspace-less fallback.
      const expiredLocation = new URL(expired.headers.get("location")!, "https://web.test");
      expect(expiredLocation.pathname).toBe(`/workspaces/${workspace.workspaceId}/plugins`);
      expect(expiredLocation.searchParams.get("reason")).toBe("state_expired");

      const unsigned = await publicApp(client.db).request(
        `/v1/integrations/oauth/callback?code=abc&state=${encodeURIComponent(`${expiredState}x`)}`,
      );
      const unsignedLocation = new URL(unsigned.headers.get("location")!, "https://web.test");
      expect(unsignedLocation.pathname).toBe("/integrations");
      expect(unsignedLocation.searchParams.get("reason")).toBe("state_invalid");
      expect(as.tokenRequests).toHaveLength(1);
    } finally {
      mcp.close();
      as.close();
    }
  });

  test("client metadata is public and byte-matches its serving URL", async () => {
    const response = await publicApp().request("/v1/integrations/oauth/client-metadata.json");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      client_id: "https://api.opengeni.test/v1/integrations/oauth/client-metadata.json",
      client_name: "Opengeni",
      redirect_uris: ["https://api.opengeni.test/v1/integrations/oauth/callback"],
      token_endpoint_auth_method: "none",
      grant_types: [
        "authorization_code",
        "refresh_token",
        "urn:ietf:params:oauth:grant-type:jwt-bearer",
      ],
      response_types: ["code"],
    });
  });
});
