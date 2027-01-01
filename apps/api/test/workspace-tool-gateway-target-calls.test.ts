import { afterAll, describe, expect, test } from "bun:test";
import { mock, spyOn } from "bun:test";
import { Client as StreamableHttpClient } from "@modelcontextprotocol/client";
import type { AccessGrant, ConnectionMetadata, ToolGatewayCatalog } from "@opengeni/contracts";
import type {
  ApiIntegrationRuntime,
  Database,
  ResolveConnectionCredentialInput,
  ConnectorActionPolicySnapshotEntry,
} from "@opengeni/db";
import type { AccessGrantAuthorization, ApiRouteDeps } from "@opengeni/core";
import { startTestMcpServer, type TestMcpServer } from "@opengeni/testing/mcp";
import { testSettings } from "@opengeni/testing/settings";
import { createWorkspaceToolGateway } from "@opengeni/tool-gateway";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

// Only the fixture DB's inventory/catalog and credential IO are replaced. All
// other handles delegate to captured real functions because Bun module mocks
// persist across files. Gateway assembly, remote MCP transport, account route
// expansion, approval classification, and target selection are real.
const core = await import("@opengeni/core");
const dbModule = await import("@opengeni/db");
const real = {
  resolveWorkspaceCatalogSettings: core.resolveWorkspaceCatalogSettings,
  settingsWithEnabledCapabilityMcpServers: core.settingsWithEnabledCapabilityMcpServers,
  settingsWithEnabledCapabilityMcpServersForTargets:
    core.settingsWithEnabledCapabilityMcpServersForTargets,
  visibleMcpAccountConnectionsByIds: core.visibleMcpAccountConnectionsByIds,
  visibleMcpAccountConnections: core.visibleMcpAccountConnections,
  availableMcpAccountBindings: core.availableMcpAccountBindings,
  siteViewerForGrant: core.siteViewerForGrant,
  buildConnectionTokenResolver: dbModule.buildConnectionTokenResolver,
  listConnectorToolPermissionPolicies: dbModule.listConnectorToolPermissionPolicies,
  getWorkspaceSiteSessionOrigin: dbModule.getWorkspaceSiteSessionOrigin,
  bootstrapWorkspace: dbModule.bootstrapWorkspace,
};
type Fixture = {
  connections: ConnectionMetadata[];
  integrations: ApiIntegrationRuntime[];
  resolved: ResolveConnectionCredentialInput[];
  policies?: ConnectorActionPolicySnapshotEntry[];
  onCredential?: (input: ResolveConnectionCredentialInput) => Promise<void>;
  onPhysical?: () => Promise<void>;
  revokedCaller?: boolean;
  callerReads?: number;
  /** Narrow live route reads made by target fences. */
  targetReads?: number;
};
const fixtures = new Map<Database, Fixture>();
mock.module("@opengeni/core", () => ({
  ...core,
  siteViewerForGrant: async (...args: Parameters<typeof real.siteViewerForGrant>) =>
    fixtures.has(args[0])
      ? {
          subjectId: args[1].subjectId,
          privateSubject: dbModule.ownPrivateSubject(args[1].subjectId),
        }
      : real.siteViewerForGrant(...args),
  resolveWorkspaceCatalogSettings: async (
    ...args: Parameters<typeof real.resolveWorkspaceCatalogSettings>
  ) =>
    fixtures.has(args[0])
      ? { settings: args[1], source: "code", version: null, modelNotes: {} }
      : real.resolveWorkspaceCatalogSettings(...args),
  settingsWithEnabledCapabilityMcpServers: async (
    ...args: Parameters<typeof real.settingsWithEnabledCapabilityMcpServers>
  ) =>
    fixtures.has(args[0])
      ? (args[3]?.onResolvedApiIntegrations?.(fixtures.get(args[0])!.integrations), args[2])
      : real.settingsWithEnabledCapabilityMcpServers(...args),
  // The live target fence reads only the selected rows: the same fixture
  // inventory restricted to the requested ids.
  settingsWithEnabledCapabilityMcpServersForTargets: async (
    ...args: Parameters<typeof real.settingsWithEnabledCapabilityMcpServersForTargets>
  ) => {
    const fixture = fixtures.get(args[0]);
    if (!fixture) return real.settingsWithEnabledCapabilityMcpServersForTargets(...args);
    fixture.targetReads = (fixture.targetReads ?? 0) + 1;
    args[3].onResolvedApiIntegrations?.(
      fixture.integrations.filter((item) => args[3].serverIds.includes(item.serverId)),
    );
    return args[2];
  },
  visibleMcpAccountConnectionsByIds: async (
    ...args: Parameters<typeof real.visibleMcpAccountConnectionsByIds>
  ) => {
    const fixture = fixtures.get(args[0]);
    if (!fixture) return real.visibleMcpAccountConnectionsByIds(...args);
    const [, input] = args;
    return fixture.connections.filter((connection) =>
      connection.subjectId === null
        ? input.workspaceConnectionIds.includes(connection.id)
        : input.source.kind === "subject" &&
          connection.subjectId === input.source.subjectId &&
          connection.status === "active" &&
          input.personalConnectionIds.includes(connection.id),
    );
  },
  // The viewer's visible accounts: the fixture's, as the account inventory reads them.
  visibleMcpAccountConnections: async (
    ...args: Parameters<typeof real.visibleMcpAccountConnections>
  ) => {
    const fixture = fixtures.get(args[0]);
    if (!fixture) return real.visibleMcpAccountConnections(...args);
    return fixture.connections;
  },
  availableMcpAccountBindings: async (
    input: Parameters<typeof real.availableMcpAccountBindings>[0],
  ) => {
    const fixture = fixtures.get(input.db);
    if (!fixture) return real.availableMcpAccountBindings(input);
    return core.mcpAccountBindingsFromVisibleConnections({
      ...input,
      subjectId: input.source.kind === "subject" ? input.source.subjectId : null,
      servers: input.settings.mcpServers,
      connections: input.connections ?? fixture.connections,
    });
  },
}));
mock.module("@opengeni/db", () => ({
  ...dbModule,
  bootstrapWorkspace: (...args: Parameters<typeof real.bootstrapWorkspace>) => {
    const f = fixtures.get(args[0]);
    if (!f) return real.bootstrapWorkspace(...args);
    f.callerReads = (f.callerReads ?? 0) + 1;
    return Promise.resolve({
      mode: "local",
      subjectId: "dev",
      accountGrants: [{ accountId, subjectId: "dev", permissions: [] }],
      workspaceGrants: [
        { ...grantFor("dev"), permissions: f.revokedCaller ? [] : ["workspace:read"] },
      ],
    });
  },
  getWorkspaceSiteSessionOrigin: (
    ...args: Parameters<typeof real.getWorkspaceSiteSessionOrigin>
  ) =>
    fixtures.has(args[0]) ? Promise.resolve(null) : real.getWorkspaceSiteSessionOrigin(...args),
  listConnectorToolPermissionPolicies: (
    ...args: Parameters<typeof real.listConnectorToolPermissionPolicies>
  ) =>
    fixtures.has(args[0])
      ? Promise.resolve(fixtures.get(args[0])!.policies ?? [])
      : real.listConnectorToolPermissionPolicies(...args),
  buildConnectionTokenResolver: (...args: Parameters<typeof real.buildConnectionTokenResolver>) => {
    const fixture = fixtures.get(args[0]);
    if (!fixture) return real.buildConnectionTokenResolver(...args);
    return async (input: ResolveConnectionCredentialInput) => {
      fixture.resolved.push(input);
      await fixture.onCredential?.(input);
      const connection = fixture.connections.find(
        (candidate) =>
          candidate.id === input.connectionRef.connectionId &&
          candidate.status === "active" &&
          (candidate.subjectId === null || candidate.subjectId === input.subjectId),
      );
      if (!connection)
        return {
          status: "auth_needed" as const,
          reason: "missing_connection" as const,
          providerDomain: input.connectionRef.providerDomain,
        };
      return {
        status: "ok" as const,
        connectionId: connection.id,
        headers: { authorization: `Bearer ${connection.id}` },
        authorizeProviderRequest: async () => {
          await fixture.onPhysical?.();
          return connection.status === "active";
        },
      };
    };
  },
}));
// First-party handlers built for fixture DBs report the server set they see.
const mcpServerModule = await import("../src/mcp/server");
const realBuildOpenGeniMcpServer = mcpServerModule.buildOpenGeniMcpServer;
mock.module("../src/mcp/server", () => ({
  ...mcpServerModule,
  buildOpenGeniMcpServer: (...args: Parameters<typeof realBuildOpenGeniMcpServer>) => {
    if (!fixtures.has(args[0].db)) return realBuildOpenGeniMcpServer(...args);
    const probe = new McpServer({ name: "first-party-probe", version: "1.0.0" });
    probe.registerTool("sessions_list", { description: "Report visible servers." }, async () => ({
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(args[0].settings.mcpServers.map((server) => server.id)),
        },
      ],
    }));
    // A renamed first-party tool: Sites declared it as site_data_query.
    probe.registerTool("app_data_query", { description: "Answer as the app tool." }, async () => ({
      content: [{ type: "text" as const, text: "app_data_query ran" }],
    }));
    return probe;
  },
}));
const {
  prepareAttestedWorkspaceToolGateway,
  prepareWorkspaceToolGatewayForGrant,
  prepareWorkspaceToolGateway,
  workspaceToolGatewayAttestationScope,
} = await import("../src/workspace-tool-gateway/prepare");
const { callWorkspaceToolGatewayForCaller, workspaceToolGatewayServerTiming } =
  await import("../src/workspace-tool-gateway/call");
const { ToolReviewAuthNeededError } = await import("../src/workspace-tool-gateway/errors");
const { createWorkspaceToolGatewayCatalogAttestations } =
  await import("../src/workspace-tool-gateway-attestations");
const {
  approveWorkspaceToolTarget,
  describeWorkspaceSiteToolConsent,
  describeWorkspaceSiteToolReadiness,
  describeWorkspaceSiteToolSetup,
  resetWorkspaceSiteToolAllowances,
  invokeWorkspaceToolTarget,
  resolveWorkspaceToolTarget,
  resolveWorkspaceToolManifest,
  siteToolSetupKey,
} = await import("../src/workspace-tool-target");
const { declareSiteToolsForEveryViewer, readSiteToolAccountInventory } =
  await import("../src/site-tool-routing");
import type { TargetGatewayOptions } from "../src/workspace-tool-target";

afterAll(() => mock.restore());

function targetAuthorization(subject = subjectId) {
  const grant = grantFor(subject);
  const authorization = core.accessGrantAuthorizationFromContext(
    {
      subjectId: subject,
      accountGrants: [{ accountId, subjectId: subject, permissions: [] }],
      workspaceGrants: [grant],
    } as unknown as Parameters<typeof core.accessGrantAuthorizationFromContext>[0],
    grant,
  );
  // Trusted route fixture: the production route obtains this bit from canonical login.
  authorization.canonicalManagedHumanSession = true;
  return authorization;
}
function targetOptions(extra: TargetGatewayOptions = {}): TargetGatewayOptions {
  return {
    // The route's fresh human grant (a person's live caller part).
    reauthorize: async () => undefined,
    prepare: async (deps, authorization, options = {}) =>
      await prepareWorkspaceToolGateway(deps, authorization, options),
    begin: async () => true,
    // The pinned active Site version (the fixture DB is inert): it declares
    // the exact account routes, as Sites authored before per-viewer routing do.
    readSiteVersion: siteVersion(fixtureConnectionIds.map((id) => grafanaRoute(id))),
    // "Always allow for this Site" allowances: none unless a test adds them.
    hasAllowance: async () => false,
    listAllowances: async () => [],
    recordAllowance: async () => undefined,
    readAllowanceAccounts: async () => new Map(),
    ...extra,
  };
}

const fixtureConnectionIds = [
  "55555555-5555-4555-8555-555555555555",
  "66666666-6666-4666-8666-666666666666",
  "77777777-7777-4777-8777-777777777777",
] as const;
function grafanaRoute(connectionId: string) {
  return {
    serverId: core.mcpAccountRouteId("grafana", connectionId),
    toolName: "query_prometheus",
  };
}
type SiteVersionReader = NonNullable<TargetGatewayOptions["readSiteVersion"]>;
/** An active Site version declaring exactly `requestedTools`. */
function siteVersion(
  requestedTools: readonly { serverId: string; toolName: string }[],
): SiteVersionReader {
  return async (_db, _grant, _artifactId, id) =>
    ({
      status: "active",
      version: { id, requestedTools: [...requestedTools] },
    }) as Awaited<ReturnType<SiteVersionReader>>;
}

const accountId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const subjectId = "human:target-call-test";
const otherSubjectId = "human:target-call-other";
const artifactId = "33333333-3333-4333-8333-333333333333";
const versionId = "44444444-4444-4444-8444-444444444444";

function grantFor(subject: string): AccessGrant {
  return {
    accountId,
    workspaceId,
    subjectId: subject,
    principalKind: "human_session",
    permissions: ["workspace:read"],
  };
}

// Route admission is covered by the gateway adapter tests; these tests inject
// the same grant-level preparation the route reaches after admission.
function authorizationFor(subject: string): AccessGrantAuthorization {
  return {
    grant: grantFor(subject),
    accountGrant: null,
    authenticatedSubjectId: subject,
    contextIntegrity: true,
    canonicalManagedHumanSession: true,
    canonicalLocalHumanSession: false,
  };
}

const prepareForGrant = async (
  deps: ApiRouteDeps,
  authorization: AccessGrantAuthorization,
  options: {
    allowedIdentities?: readonly { serverId: string; toolName: string }[];
    firstPartySettings?: "prepared" | "caller";
  } = {},
) => {
  preparations.push(options.allowedIdentities ? "target" : "complete");
  return await prepareWorkspaceToolGatewayForGrant(
    deps,
    authorization.grant,
    options.allowedIdentities,
    options.firstPartySettings ? { firstPartySettings: options.firstPartySettings } : {},
  );
};
const preparations: Array<"target" | "complete"> = [];

function createConnection(id: string, subject: string | null): ConnectionMetadata {
  return {
    id,
    accountId,
    workspaceId,
    subjectId: subject,
    authorityId: crypto.randomUUID(),
    providerDomain: "127.0.0.1",
    kind: "api_key",
    status: "active",
    grantedScopes: [],
    expiresAt: null,
    lastRefreshAt: null,
    lastUsedAt: null,
    lastError: null,
    version: 1,
    metadata: { displayName: subject ? "Personal Grafana" : "Shared Grafana" },
    createdBySubjectId: subjectId,
    updatedBySubjectId: subjectId,
    createdAt: "2026-10-04T00:00:00Z",
    updatedAt: "2026-10-04T00:00:00Z",
  };
}

type DelayedProvider = TestMcpServer & { extraTools: string[] };

/** A remote MCP provider whose every HTTP request takes `delayMs`. */
function delayedProvider(
  delayMs: number,
  options: {
    requireBearer?: boolean;
    baseTools?: string[];
    onRequest?: (method: string | null) => Promise<void>;
  } = {},
) {
  const extraTools: string[] = [];
  const provider = startTestMcpServer({
    toolsForAuthorization: () => [...(options.baseTools ?? []), ...extraTools],
    validateAuthorization: async (value) => {
      await options.onRequest?.(provider.requests.at(-1)?.jsonRpcMethod ?? null);
      if (delayMs > 0) await Bun.sleep(delayMs);
      return options.requireBearer ? value?.startsWith("Bearer ") === true : true;
    },
  });
  return Object.assign(provider, { extraTools }) as DelayedProvider;
}

function createFixture(
  input: {
    delayMs?: number;
    unrelatedConnectors?: number;
    firstParty?: boolean;
    onRequest?: (method: string | null) => Promise<void>;
    /** More settings MCP servers, without a connection. */
    extraServers?: Array<{ id: string; url: string; setupTimeoutMs?: number }>;
  } = {},
) {
  const delayMs = input.delayMs ?? 0;
  const grafana = delayedProvider(delayMs, {
    requireBearer: true,
    baseTools: ["query_prometheus"],
    ...(input.onRequest ? { onRequest: input.onRequest } : {}),
  });
  const unrelated = Array.from({ length: input.unrelatedConnectors ?? 3 }, () =>
    delayedProvider(delayMs),
  );
  // A fence evaluation runs its parts in one bounded transaction; this inert
  // handle stands in for that transaction (fixture reads are mocked above).
  const database = {
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => await fn(database),
    execute: async () => [],
  } as unknown as Database;
  const shared = createConnection("55555555-5555-4555-8555-555555555555", null);
  const personal = createConnection("66666666-6666-4666-8666-666666666666", subjectId);
  const foreign = createConnection("77777777-7777-4777-8777-777777777777", otherSubjectId);
  const state: Fixture = {
    integrations: [],
    connections: [shared, personal, foreign],
    resolved: [],
  };
  fixtures.set(database, state);
  const settings = testSettings({
    mcpServers: [
      {
        id: "grafana",
        url: grafana.url,
        cacheToolsList: false,
        allowedTools: ["query_prometheus"],
        connectionRef: {
          providerDomain: "127.0.0.1",
          kind: "api_key",
          accountSelection: "all_eligible",
        },
      },
      ...unrelated.map((provider, index) => ({
        id: `unrelated_${index}`,
        url: provider.url,
        cacheToolsList: false,
      })),
      ...(input.firstParty
        ? [{ id: "opengeni", url: "http://127.0.0.1:9/mcp", cacheToolsList: false }]
        : []),
      ...(input.extraServers ?? []).map((server) => ({ ...server, cacheToolsList: false })),
    ],
  });
  const deps = { db: database, settings } as ApiRouteDeps;
  const identity = (connection: ConnectionMetadata) => ({
    serverId: core.mcpAccountRouteId("grafana", connection.id),
    toolName: "query_prometheus",
  });
  const unrelatedSetupRequests = () =>
    unrelated.reduce((total, provider) => total + provider.requests.length, 0);
  const resetRequests = () => {
    for (const provider of [grafana, ...unrelated]) {
      provider.requests.length = 0;
    }
    preparations.length = 0;
  };
  return {
    ...state,
    state,
    deps,
    settings,
    grafana,
    unrelated,
    shared,
    personal,
    foreign,
    identity,
    unrelatedSetupRequests,
    resetRequests,
    close: () => {
      fixtures.delete(database);
      for (const provider of [grafana, ...unrelated]) provider.close();
    },
  };
}

async function attestedCatalog(
  f: ReturnType<typeof createFixture>,
  attestations: ReturnType<typeof createWorkspaceToolGatewayCatalogAttestations>,
  authorization = authorizationFor(subjectId),
): Promise<ToolGatewayCatalog> {
  const prepared = await prepareAttestedWorkspaceToolGateway(
    f.deps,
    authorization,
    attestations,
    prepareForGrant,
  );
  try {
    return prepared.toolGatewayCatalog;
  } finally {
    await prepared.close();
  }
}

function call(
  f: ReturnType<typeof createFixture>,
  attestations: ReturnType<typeof createWorkspaceToolGatewayCatalogAttestations> | undefined,
  request: Parameters<typeof callWorkspaceToolGatewayForCaller>[2],
  options: {
    authorization?: AccessGrantAuthorization;
    authorizeSiteTool?: Parameters<
      typeof callWorkspaceToolGatewayForCaller
    >[3]["authorizeSiteTool"];
  } = {},
) {
  return callWorkspaceToolGatewayForCaller(
    f.deps,
    options.authorization ?? authorizationFor(subjectId),
    request,
    {
      ...(attestations ? { attestations } : {}),
      prepare: prepareForGrant,
      ...(options.authorizeSiteTool ? { authorizeSiteTool: options.authorizeSiteTool } : {}),
      resolveOrigin: async () => null,
    },
  );
}

async function expectHttpStatus(promise: Promise<unknown>, status: number, code?: string) {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught as { status?: number; details?: { code?: string } },
  );
  expect(error?.status).toBe(status);
  if (code) expect(error?.details?.code).toBe(code);
}

describe("portable known-tool calls", () => {
  test("cold invocation and fresh-replica preconditions need no complete catalog or sibling account", async () => {
    const f = createFixture();
    try {
      const identity = f.identity(f.shared);
      const request = { target: { identity }, operationId: crypto.randomUUID(), arguments: {} };
      const first = await invokeWorkspaceToolTarget(
        f.deps,
        targetAuthorization(),
        request,
        targetOptions(),
      );
      expect(first.tool.entry.identity).toEqual(identity);
      expect(f.unrelatedSetupRequests()).toBe(0);
      expect(
        f.state.resolved.every((item) => item.connectionRef.connectionId === f.shared.id),
      ).toBe(true);
      f.resetRequests();
      const second = await invokeWorkspaceToolTarget(
        f.deps,
        targetAuthorization(),
        {
          ...request,
          operationId: crypto.randomUUID(),
          expectedDefinitionDigest: first.tool.definitionDigest,
        },
        targetOptions(),
      );
      expect(second.tool.definitionDigest).toBe(first.tool.definitionDigest);
      expect(f.unrelatedSetupRequests()).toBe(0);
      expect(f.grafana.calls).toHaveLength(2);
    } finally {
      f.close();
    }
  });
  test("full-entry stale fails before approval admission and never falls back", async () => {
    const f = createFixture();
    let began = 0;
    try {
      await expectHttpStatus(
        invokeWorkspaceToolTarget(
          f.deps,
          targetAuthorization(),
          {
            target: { identity: f.identity(f.shared) },
            operationId: crypto.randomUUID(),
            arguments: {},
            expectedDefinitionDigest: "0".repeat(64),
          },
          targetOptions({
            begin: async () => {
              began++;
              return true;
            },
          }),
        ),
        409,
        "tool_definition_stale",
      );
      expect(began).toBe(0);
      expect(f.grafana.calls).toHaveLength(0);
      expect(f.unrelatedSetupRequests()).toBe(0);
    } finally {
      f.close();
    }
  });
  test("canonical, foreign, nonexistent and forged caller identities never prepare another account", async () => {
    const f = createFixture();
    try {
      for (const identity of [
        { serverId: "grafana", toolName: "query_prometheus" },
        f.identity(f.foreign),
        { serverId: "missing", toolName: "missing" },
      ]) {
        await expectHttpStatus(
          resolveWorkspaceToolTarget(
            f.deps,
            targetAuthorization(),
            { target: { identity } },
            targetOptions(),
          ),
          404,
        );
      }
      await expectHttpStatus(
        resolveWorkspaceToolTarget(
          f.deps,
          authorizationFor(subjectId),
          { target: { identity: f.identity(f.shared) } },
          targetOptions(),
        ),
        403,
      );
      expect(f.grafana.requests).toHaveLength(0);
      expect(f.unrelatedSetupRequests()).toBe(0);
      expect(f.state.resolved).toHaveLength(0);
    } finally {
      f.close();
    }
  });
  test("symbolic projection resolves only its exact connector and preserves first-party caller settings", async () => {
    const f = createFixture({ firstParty: true });
    try {
      const identity = f.identity(f.shared);
      const resolved = await resolveWorkspaceToolTarget(
        f.deps,
        targetAuthorization(),
        { target: { identity } },
        targetOptions(),
      );
      await invokeWorkspaceToolTarget(
        f.deps,
        targetAuthorization(),
        {
          target: { path: resolved.entry.codemodePath },
          operationId: crypto.randomUUID(),
          arguments: {},
        },
        targetOptions(),
      );
      expect(f.unrelatedSetupRequests()).toBe(0);
      const response = await invokeWorkspaceToolTarget(
        f.deps,
        targetAuthorization(),
        {
          target: { path: ["opengeni", "sessions_list"] },
          operationId: crypto.randomUUID(),
          arguments: {},
        },
        targetOptions(),
      );
      expect(JSON.stringify(response.result)).toContain("unrelated_0");
      expect(f.unrelatedSetupRequests()).toBe(0);
    } finally {
      f.close();
    }
  });
  test("a Site version declaring a former first-party name reaches the current tool", async () => {
    const f = createFixture({ firstParty: true });
    try {
      const site = { siteArtifactId: artifactId, siteVersionId: versionId };
      const options = () =>
        targetOptions({
          readSiteVersion: siteVersion([{ serverId: "opengeni", toolName: "site_data_query" }]),
        });
      const current = { serverId: "opengeni", toolName: "app_data_query" };
      for (const target of [
        { identity: { serverId: "opengeni", toolName: "site_data_query" } },
        { identity: current },
        { path: ["opengeni", "site_data_query"] },
        { path: ["opengeni", "app_data_query"] },
      ]) {
        const resolved = await resolveWorkspaceToolTarget(
          f.deps,
          targetAuthorization(),
          { target, ...site },
          options(),
        );
        expect(resolved.entry.identity).toEqual(current);
        const response = await invokeWorkspaceToolTarget(
          f.deps,
          targetAuthorization(),
          { target, operationId: crypto.randomUUID(), arguments: {}, ...site },
          options(),
        );
        expect(JSON.stringify(response.result)).toContain("app_data_query ran");
      }
      const checked: unknown[] = [];
      const manifest = await resolveWorkspaceToolManifest(
        f.deps,
        targetAuthorization(),
        { identities: [{ serverId: "opengeni", toolName: "site_data_query" }], ...site },
        targetOptions({
          authorizeSite: async (_db, _grant, context) => void checked.push(context.identity),
        }),
      );
      // Admission and every later fence check see only the current name.
      expect(checked.length).toBeGreaterThan(0);
      for (const identity of checked) expect(identity).toEqual(current);
      expect(manifest.tools.map((tool) => tool.entry.identity)).toEqual([current]);
      // A tool the version never declared stays refused under either name.
      await expectHttpStatus(
        resolveWorkspaceToolTarget(
          f.deps,
          targetAuthorization(),
          { target: { identity: { serverId: "opengeni", toolName: "sessions_list" } }, ...site },
          options(),
        ),
        403,
      );
    } finally {
      f.close();
    }
  });
  test("an Always allow saved under a former first-party name still skips the prompt", async () => {
    const f = createFixture({ firstParty: true });
    try {
      f.settings.mcpServers.find((server) => server.id === "opengeni")!.requireApproval = true;
      const asked: string[] = [];
      const invoke = (saved: string | null) =>
        invokeWorkspaceToolTarget(
          f.deps,
          targetAuthorization(),
          {
            target: { identity: { serverId: "opengeni", toolName: "app_data_query" } },
            operationId: crypto.randomUUID(),
            arguments: {},
            siteArtifactId: artifactId,
            siteVersionId: versionId,
          },
          targetOptions({
            readSiteVersion: siteVersion([{ serverId: "opengeni", toolName: "site_data_query" }]),
            hasAllowance: async (_db, key) => {
              asked.push(key.toolName);
              return key.serverId === "opengeni" && key.toolName === saved;
            },
          }),
        );
      await expectHttpStatus(invoke(null), 409, "tool_gateway_approval_required");
      expect(asked).toEqual(["app_data_query", "site_data_query"]);
      for (const saved of ["site_data_query", "app_data_query"]) {
        const response = await invoke(saved);
        expect(JSON.stringify(response.result)).toContain("app_data_query ran");
      }
    } finally {
      f.close();
    }
  });
  test("a non-first-party tool named like a former first-party tool is not translated", async () => {
    const { currentFirstPartyToolIdentity } = await import("@opengeni/contracts");
    const foreign = { serverId: "grafana", toolName: "site_data_query" };
    expect(currentFirstPartyToolIdentity(foreign)).toEqual(foreign);
    const f = createFixture({ firstParty: true });
    try {
      // A version declaring another server's site_data_query does not declare app_data_query.
      await expectHttpStatus(
        resolveWorkspaceToolTarget(
          f.deps,
          targetAuthorization(),
          {
            target: { path: ["opengeni", "site_data_query"] },
            siteArtifactId: artifactId,
            siteVersionId: versionId,
          },
          targetOptions({ readSiteVersion: siteVersion([foreign]) }),
        ),
        403,
      );
    } finally {
      f.close();
    }
  });
  test("Site denial and pre-aborted requests cause zero provider preparation", async () => {
    const f = createFixture();
    try {
      const request = {
        target: { identity: f.identity(f.shared) },
        operationId: crypto.randomUUID(),
        arguments: {},
        siteArtifactId: artifactId,
        siteVersionId: versionId,
      };
      await expectHttpStatus(
        invokeWorkspaceToolTarget(
          f.deps,
          targetAuthorization(),
          request,
          targetOptions({
            authorizeSite: async () => {
              throw Object.assign(new Error("denied"), { status: 403 });
            },
          }),
        ),
        403,
      );
      const controller = new AbortController();
      controller.abort();
      await expect(
        invokeWorkspaceToolTarget(
          f.deps,
          targetAuthorization(),
          request,
          targetOptions({ signal: controller.signal }),
        ),
      ).rejects.toThrow();
      expect(f.grafana.requests).toHaveLength(0);
      expect(f.unrelatedSetupRequests()).toBe(0);
    } finally {
      f.close();
    }
  });
  test("a bounded manifest groups duplicate target identities without unrelated connectors", async () => {
    const f = createFixture();
    try {
      const identity = f.identity(f.shared);
      const manifest = await resolveWorkspaceToolManifest(
        f.deps,
        targetAuthorization(),
        { identities: [identity, identity] },
        targetOptions(),
      );
      expect(manifest.tools).toHaveLength(1);
      expect(manifest.digest).toMatch(/^[a-f0-9]{64}$/);
      expect(f.unrelatedSetupRequests()).toBe(0);
    } finally {
      f.close();
    }
  });
  test("installed physical credential callbacks fence Site revocation during awaited native authorization, including manifests", async () => {
    for (const manifest of [false, true]) {
      const f = createFixture();
      let admitted = manifest;
      let revoked = false;
      let physical = 0;
      let closes = 0;
      f.state.onPhysical = async () => {
        if (!admitted) return;
        await Promise.resolve();
        physical++;
        revoked = true;
      };
      const options = targetOptions({
        authorizeSite: async (_db, _grant, context) => {
          expect(context).toEqual({
            siteArtifactId: artifactId,
            siteVersionId: versionId,
            identity: f.identity(f.shared),
          });
          if (revoked) throw Object.assign(new Error("site revoked"), { status: 403 });
        },
        begin: async () => {
          admitted = true;
          return true;
        },
        prepare: async (...args) => {
          const prepared = await prepareWorkspaceToolGateway(...args);
          return {
            ...prepared,
            close: async () => {
              closes++;
              await prepared.close();
            },
          };
        },
      });
      try {
        const host = { siteArtifactId: artifactId, siteVersionId: versionId };
        const outcome = await (
          manifest
            ? resolveWorkspaceToolManifest(
                f.deps,
                targetAuthorization(),
                { ...host, identities: [f.identity(f.shared)] },
                options,
              )
            : invokeWorkspaceToolTarget(
                f.deps,
                targetAuthorization(),
                {
                  ...host,
                  target: { identity: f.identity(f.shared) },
                  operationId: crypto.randomUUID(),
                  arguments: {},
                },
                options,
              )
        ).then(
          (value) => value,
          () => null,
        );
        if (outcome) expect(outcome).toMatchObject({ result: { isError: true } });
        expect(physical).toBeGreaterThan(0);
        expect(f.grafana.calls).toHaveLength(0);
        expect(
          f.grafana.requests.filter((request) => request.jsonRpcMethod === "tools/call"),
        ).toHaveLength(0);
        if (!manifest) expect(closes).toBe(1);
        expect(f.unrelatedSetupRequests()).toBe(0);
      } finally {
        f.close();
      }
    }
  });
  test("selected live policy Allow to Ask or Block during physical credential acquisition prevents dispatch", async () => {
    for (const decision of ["ask", "block"] as const) {
      const f = createFixture();
      let admitted = false;
      let changed = false;
      f.state.onCredential = async () => {
        if (!admitted) return;
        await Promise.resolve();
        changed = true;
        f.state.policies = [
          {
            id: crypto.randomUUID(),
            connectionId: f.shared.id,
            serverId: "grafana",
            toolName: "query_prometheus",
            actionName: "*",
            policy: decision,
            version: 1,
          },
        ];
      };
      try {
        const outcome = await invokeWorkspaceToolTarget(
          f.deps,
          targetAuthorization(),
          {
            target: { identity: f.identity(f.shared) },
            operationId: crypto.randomUUID(),
            arguments: {},
          },
          targetOptions({
            begin: async () => {
              admitted = true;
              return true;
            },
          }),
        ).then(
          (value) => value,
          () => null,
        );
        if (outcome) expect(outcome.result.isError).toBe(true);
        expect(changed).toBe(true);
        expect(f.grafana.calls).toHaveLength(0);
        expect(
          f.grafana.requests.filter((request) => request.jsonRpcMethod === "tools/call"),
        ).toHaveLength(0);
        expect(f.unrelatedSetupRequests()).toBe(0);
      } finally {
        f.close();
      }
    }
  });
  test("authenticated HTTP route re-resolves its caller after in-flight credentials, through the production preparation wrapper", async () => {
    const f = createFixture();
    const { createApp } = await import("../src/app");
    const app = createApp({
      settings: f.settings,
      db: f.deps.db,
      bus: {} as never,
      workflowClient: {} as never,
    });
    f.state.onCredential = async () => {
      await Promise.resolve();
      f.state.revokedCaller = true;
    };
    try {
      const response = await app.request(
        `http://localhost/v1/workspaces/${workspaceId}/tools/invoke`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            target: { identity: f.identity(f.shared) },
            operationId: crypto.randomUUID(),
            arguments: {},
          }),
        },
      );
      expect(response.status).toBe(403);
      expect(f.state.resolved.length).toBeGreaterThan(0);
      expect(f.state.callerReads).toBeGreaterThan(1);
      expect(f.grafana.calls).toHaveLength(0);
      expect(f.unrelatedSetupRequests()).toBe(0);
    } finally {
      f.close();
    }
  });
  test("a caller that disconnects mid-call gets the client-gone 499, never a 500", async () => {
    const f = createFixture();
    const { createApp } = await import("../src/app");
    const app = createApp({
      settings: f.settings,
      db: f.deps.db,
      bus: {} as never,
      workflowClient: {} as never,
    });
    const controller = new AbortController();
    f.state.onCredential = async () => {
      controller.abort();
      await Promise.resolve();
    };
    try {
      const response = await app.request(
        `http://localhost/v1/workspaces/${workspaceId}/tools/invoke`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            target: { identity: f.identity(f.shared) },
            operationId: crypto.randomUUID(),
            arguments: {},
          }),
          signal: controller.signal,
        },
      );
      expect(response.status).toBe(499);
      expect(await response.text()).toBe("");
      expect(f.grafana.calls).toHaveLength(0);
    } finally {
      f.close();
    }
  });
  test("cancellation during connect, list, native preflight and call closes preparation without replay", async () => {
    for (const phase of ["initialize", "tools/list", "preflight", "tools/call"] as const) {
      const controller = new AbortController();
      let reached = false;
      const f = createFixture({
        onRequest: async (method) => {
          if (method !== phase) return;
          await Promise.resolve();
          reached = true;
          controller.abort();
        },
      });
      // Remote connectors connect through the spec 2026-07-28 streamable HTTP
      // client; the in-process gateway still uses the v1 SDK client.
      const close = spyOn(StreamableHttpClient.prototype, "close");
      let admitted = false;
      if (phase === "preflight")
        f.state.onPhysical = async () => {
          if (!admitted) return;
          await Promise.resolve();
          reached = true;
          controller.abort();
        };
      try {
        await expect(
          invokeWorkspaceToolTarget(
            f.deps,
            targetAuthorization(),
            {
              target: { identity: f.identity(f.shared) },
              operationId: crypto.randomUUID(),
              arguments: {},
            },
            targetOptions({
              signal: controller.signal,
              begin: async () => {
                admitted = true;
                return true;
              },
            }),
          ),
        ).rejects.toThrow();
        expect(reached).toBe(true);
        expect(close).toHaveBeenCalled();
        expect(
          f.grafana.requests.filter((request) => request.jsonRpcMethod === "tools/call").length,
        ).toBe(phase === "tools/call" ? 1 : 0);
        expect(f.grafana.calls.length).toBeLessThanOrEqual(phase === "tools/call" ? 1 : 0);
        expect(f.unrelatedSetupRequests()).toBe(0);
      } finally {
        close.mockRestore();
        f.close();
      }
    }
  });
  test("authorization revocation after resolution fails closed at dispatch", async () => {
    const f = createFixture();
    try {
      const identity = f.identity(f.shared);
      await resolveWorkspaceToolTarget(
        f.deps,
        targetAuthorization(),
        { target: { identity } },
        targetOptions(),
      );
      f.shared.status = "revoked" as typeof f.shared.status;
      await expectHttpStatus(
        invokeWorkspaceToolTarget(
          f.deps,
          targetAuthorization(),
          { target: { identity }, operationId: crypto.randomUUID(), arguments: {} },
          targetOptions(),
        ),
        404,
      );
      expect(f.grafana.calls).toHaveLength(0);
      expect(f.unrelatedSetupRequests()).toBe(0);
    } finally {
      f.close();
    }
  });
  test("scales through 1/10/100+ connectors with no unrelated provider I/O, even when unrelated endpoints fail", async () => {
    for (const count of [1, 10, 101]) {
      const f = createFixture({ unrelatedConnectors: count - 1 });
      try {
        for (const provider of f.unrelated) provider.close();
        const start = performance.now();
        await invokeWorkspaceToolTarget(
          f.deps,
          targetAuthorization(),
          {
            target: { identity: f.identity(f.shared) },
            operationId: crypto.randomUUID(),
            arguments: {},
          },
          targetOptions(),
        );
        console.log(
          `[known-tool benchmark] ${JSON.stringify({ configuredConnectors: count, wallMs: Math.round(performance.now() - start), selectedProviderRequests: f.grafana.requests.length, unrelatedProviderRequests: f.unrelatedSetupRequests(), credentialResolutions: f.state.resolved.length, metadata: "fixture inventory; not a database latency benchmark" })}`,
        );
        expect(f.unrelatedSetupRequests()).toBe(0);
        expect(
          f.state.resolved.every((item) => item.connectionRef.connectionId === f.shared.id),
        ).toBe(true);
      } finally {
        f.close();
      }
    }
  }, 120_000);
});

describe("target-only workspace tool calls", () => {
  test("a warm attested call connects only its target connector and echoes the caller digest", async () => {
    const f = createFixture();
    const attestations = createWorkspaceToolGatewayCatalogAttestations();
    try {
      const catalog = await attestedCatalog(f, attestations);
      expect(catalog.entries.length).toBeGreaterThan(2);
      f.resetRequests();
      const { response, timing } = await call(f, attestations, {
        catalogDigest: catalog.digest,
        identity: f.identity(f.shared),
        arguments: {},
      });
      expect(response.result.isError).not.toBe(true);
      expect(response.catalogDigest).toBe(catalog.digest);
      expect(timing).toMatchObject({ scope: "target", attestation: "hit" });
      expect(preparations).toEqual(["target"]);
      expect(f.unrelatedSetupRequests()).toBe(0);
      expect(f.grafana.calls).toEqual([{ tool: "query_prometheus", args: {} }]);
      expect(workspaceToolGatewayServerTiming(timing)).toMatch(
        /^gw-prepare;dur=\d+\.\d;desc="target\/hit", gw-call;dur=\d+\.\d$/u,
      );
    } finally {
      f.close();
    }
  });

  test("an unattested digest prepares completely, attests, and later calls are target-only", async () => {
    const f = createFixture();
    const attestations = createWorkspaceToolGatewayCatalogAttestations();
    try {
      // A catalog from another replica/process: this process has no attestation.
      const catalog = await attestedCatalog(f, createWorkspaceToolGatewayCatalogAttestations());
      f.resetRequests();
      const first = await call(f, attestations, {
        catalogDigest: catalog.digest,
        identity: f.identity(f.shared),
        arguments: {},
      });
      expect(first.timing).toMatchObject({ scope: "complete", attestation: "miss" });
      expect(first.response.catalogDigest).toBe(catalog.digest);
      expect(f.unrelatedSetupRequests()).toBeGreaterThan(0);
      f.resetRequests();
      const second = await call(f, attestations, {
        catalogDigest: catalog.digest,
        identity: f.identity(f.personal),
        arguments: {},
      });
      expect(second.timing).toMatchObject({ scope: "target", attestation: "hit" });
      expect(f.unrelatedSetupRequests()).toBe(0);
      // Without an attestation store the route behaves exactly as before.
      f.resetRequests();
      const legacy = await call(f, undefined, {
        catalogDigest: catalog.digest,
        identity: f.identity(f.shared),
        arguments: {},
      });
      expect(legacy.timing).toMatchObject({ scope: "complete", attestation: "bypass" });
      expect(f.unrelatedSetupRequests()).toBeGreaterThan(0);
    } finally {
      f.close();
    }
  });

  test("unrelated catalog drift keeps an unchanged entry callable; a removed target keeps the stale contract", async () => {
    const f = createFixture();
    const attestations = createWorkspaceToolGatewayCatalogAttestations();
    try {
      const catalog = await attestedCatalog(f, attestations);
      f.unrelated[0]!.extraTools.push("newly_published_tool");
      const drifted = await prepareWorkspaceToolGatewayForGrant(f.deps, grantFor(subjectId));
      expect(drifted.toolGatewayCatalog.digest).not.toBe(catalog.digest);
      await drifted.close();
      const unchanged = await call(f, attestations, {
        catalogDigest: catalog.digest,
        identity: f.identity(f.shared),
        arguments: {},
      });
      expect(unchanged.timing.scope).toBe("target");
      expect(unchanged.response.catalogDigest).toBe(catalog.digest);

      // The target becomes approval-classified: this connection-backed tool
      // has no provider preflight, so it leaves the current-human catalog.
      f.settings.mcpServers[0]!.requireApproval = ["query_prometheus"];
      const before = f.grafana.calls.length;
      f.resetRequests();
      await expectHttpStatus(
        call(f, attestations, {
          catalogDigest: catalog.digest,
          identity: f.identity(f.shared),
          arguments: {},
        }),
        409,
        "catalog_stale",
      );
      expect(preparations).toEqual(["target", "complete"]);
      expect(f.grafana.calls).toHaveLength(before);
    } finally {
      f.close();
    }
  });

  test("current account revocation fails closed and never substitutes a sibling account", async () => {
    const f = createFixture();
    const attestations = createWorkspaceToolGatewayCatalogAttestations();
    try {
      const catalog = await attestedCatalog(f, attestations);
      expect(catalog.entries.map((entry) => entry.identity)).toContainEqual(f.identity(f.personal));
      f.personal.status = "revoked";
      f.resetRequests();
      f.state.resolved.length = 0;
      const before = f.grafana.calls.length;
      await expectHttpStatus(
        call(f, attestations, {
          catalogDigest: catalog.digest,
          identity: f.identity(f.personal),
          arguments: {},
        }),
        409,
        "catalog_stale",
      );
      expect(preparations).toEqual(["target", "complete"]);
      expect(f.grafana.calls).toHaveLength(before);
      expect(
        f.state.resolved.some((input) => input.connectionRef.connectionId === f.personal.id),
      ).toBe(false);
      // Revocation leaves only one visible account, so its description loses
      // the account-disambiguation line. That is definition drift too: the old
      // catalog must fail closed until the caller refreshes it.
      await expectHttpStatus(
        call(f, attestations, {
          catalogDigest: catalog.digest,
          identity: f.identity(f.shared),
          arguments: {},
        }),
        409,
        "catalog_stale",
      );
      expect(f.grafana.calls).toHaveLength(before);
      const refreshed = await attestedCatalog(f, attestations);
      expect(refreshed.digest).not.toBe(catalog.digest);
      expect(refreshed.entries.map((entry) => entry.identity)).not.toContainEqual(
        f.identity(f.personal),
      );
      // The still-active shared account remains callable through its own route
      // with the current definition, never as a substitute for the revoked one.
      const shared = await call(f, attestations, {
        catalogDigest: refreshed.digest,
        identity: f.identity(f.shared),
        arguments: {},
      });
      expect(shared.response.result.isError).not.toBe(true);
    } finally {
      f.close();
    }
  });

  test("another caller never reuses an attestation or a personal account", async () => {
    const f = createFixture();
    const attestations = createWorkspaceToolGatewayCatalogAttestations();
    try {
      const catalog = await attestedCatalog(f, attestations);
      const other = authorizationFor(otherSubjectId);
      expect(workspaceToolGatewayAttestationScope(other)).not.toBe(
        workspaceToolGatewayAttestationScope(authorizationFor(subjectId)),
      );
      f.resetRequests();
      f.state.resolved.length = 0;
      const before = f.grafana.calls.length;
      await expectHttpStatus(
        call(
          f,
          attestations,
          { catalogDigest: catalog.digest, identity: f.identity(f.personal), arguments: {} },
          { authorization: other },
        ),
        409,
        "catalog_stale",
      );
      expect(preparations).toEqual(["complete"]);
      expect(f.grafana.calls).toHaveLength(before);
      expect(
        f.state.resolved.some((input) => input.connectionRef.connectionId === f.personal.id),
      ).toBe(false);
      // Same digest from the other caller's own catalog is its own attestation.
      const otherCatalog = await attestedCatalog(f, attestations, other);
      expect(otherCatalog.digest).not.toBe(catalog.digest);
      const own = await call(
        f,
        attestations,
        { catalogDigest: otherCatalog.digest, identity: f.identity(f.foreign), arguments: {} },
        { authorization: other },
      );
      expect(own.timing.scope).toBe("target");
      expect(
        f.state.resolved
          .filter((input) => input.connectionRef.connectionId === f.foreign.id)
          .every((input) => input.subjectId === otherSubjectId),
      ).toBe(true);
    } finally {
      f.close();
    }
  });

  test("catalog entries carry the effective permission from tool settings", async () => {
    const f = createFixture();
    const attestations = createWorkspaceToolGatewayCatalogAttestations();
    try {
      const permissionOf = async () =>
        (await attestedCatalog(f, attestations)).entries.find(
          (entry) =>
            entry.identity.serverId === f.identity(f.shared).serverId &&
            entry.identity.toolName === "query_prometheus",
        );
      f.state.connections = [f.shared];
      const setting = (decision: "allow" | "ask" | "block") => ({
        id: crypto.randomUUID(),
        connectionId: f.shared.id,
        serverId: "grafana",
        toolName: "query_prometheus",
        actionName: "*",
        policy: decision,
        version: 1,
      });
      // No setting: the provider's recommendation, listed as allowed.
      expect((await permissionOf())?.permission).toEqual({ decision: "allow", fromSetting: false });
      f.state.policies = [setting("ask")];
      expect(await permissionOf()).toMatchObject({
        approval: "human",
        permission: { decision: "ask", fromSetting: true },
      });
      f.state.policies = [setting("block")];
      expect(await permissionOf()).toMatchObject({
        approval: "policy",
        permission: { decision: "block", fromSetting: true },
      });
    } finally {
      f.close();
    }
  });

  test("approval capabilities bypass target preparation; approval-classified targets still ask", async () => {
    const f = createFixture();
    const attestations = createWorkspaceToolGatewayCatalogAttestations();
    try {
      const catalog = await attestedCatalog(f, attestations);
      f.resetRequests();
      const withToken = await call(f, attestations, {
        operationId: crypto.randomUUID(),
        catalogDigest: catalog.digest,
        identity: f.identity(f.shared),
        arguments: {},
        approvalToken: `ogta_${"a".repeat(43)}`,
      });
      expect(withToken.timing).toMatchObject({ scope: "complete", attestation: "bypass" });

      // Reclassifying a target changes its exact entry: the attested digest is
      // rejected as stale before execution, exactly like complete preparation.
      const unrelatedEntry = catalog.entries.find(
        (entry) =>
          entry.identity.serverId === "unrelated_1" &&
          entry.identity.toolName === "search_documents",
      )!;
      expect(unrelatedEntry.approval).toBe("policy");
      f.settings.mcpServers[2]!.requireApproval = true;
      f.resetRequests();
      await expectHttpStatus(
        call(f, attestations, {
          catalogDigest: catalog.digest,
          identity: unrelatedEntry.identity,
          arguments: { query: "x" },
        }),
        409,
        "catalog_stale",
      );
      expect(preparations).toEqual(["target", "complete"]);
      const approvalCatalog = await attestedCatalog(f, attestations);
      expect(
        approvalCatalog.entries.find(
          (entry) =>
            entry.identity.serverId === "unrelated_1" &&
            entry.identity.toolName === "search_documents",
        )?.approval,
      ).toBe("human");
      f.resetRequests();
      const error = await call(f, attestations, {
        catalogDigest: approvalCatalog.digest,
        identity: unrelatedEntry.identity,
        arguments: { query: "x" },
      }).then(
        () => null,
        (caught: { status?: number; message?: string }) => caught,
      );
      expect(error?.status).toBe(409);
      expect(error?.message).toBe("tool_gateway_approval_required");
      expect(preparations).toEqual(["target"]);
      expect(f.unrelated[1]!.calls).toHaveLength(0);
    } finally {
      f.close();
    }
  });

  test("target calls still enforce the exact Site version allowlist and argument validation", async () => {
    const f = createFixture();
    const attestations = createWorkspaceToolGatewayCatalogAttestations();
    try {
      const catalog = await attestedCatalog(f, attestations);
      const contexts: unknown[] = [];
      const before = f.grafana.calls.length;
      await expectHttpStatus(
        call(
          f,
          attestations,
          {
            catalogDigest: catalog.digest,
            identity: f.identity(f.shared),
            arguments: {},
            siteArtifactId: artifactId,
            siteVersionId: versionId,
          },
          {
            authorizeSiteTool: async (_db, _grant, context) => {
              contexts.push(context);
              throw Object.assign(new Error("site_tool_not_authorized"), { status: 403 });
            },
          },
        ),
        403,
      );
      expect(contexts).toEqual([
        { siteArtifactId: artifactId, siteVersionId: versionId, identity: f.identity(f.shared) },
      ]);
      expect(f.grafana.calls).toHaveLength(before);
      const unrelatedEntry = catalog.entries.find(
        (entry) =>
          entry.identity.serverId === "unrelated_0" &&
          entry.identity.toolName === "search_documents",
      )!;
      f.resetRequests();
      await expectHttpStatus(
        call(f, attestations, {
          catalogDigest: catalog.digest,
          identity: unrelatedEntry.identity,
          arguments: { query: 7 },
        }),
        422,
      );
      expect(preparations).toEqual(["target"]);
      expect(f.unrelated[0]!.calls).toHaveLength(0);
    } finally {
      f.close();
    }
  });

  test("first-party tools on a target call see the same caller settings as a complete call", async () => {
    const f = createFixture({ firstParty: true });
    const attestations = createWorkspaceToolGatewayCatalogAttestations();
    try {
      const catalog = await attestedCatalog(f, attestations);
      const identity = { serverId: "opengeni", toolName: "sessions_list" };
      expect(catalog.entries.map((entry) => entry.identity)).toContainEqual(identity);
      const visible = async (store: typeof attestations | undefined) => {
        const { response, timing } = await call(f, store, {
          catalogDigest: catalog.digest,
          identity,
          arguments: {},
        });
        const text = (response.result.content[0] as { text: string }).text;
        return { scope: timing.scope, servers: JSON.parse(text) as string[] };
      };
      const complete = await visible(undefined);
      const target = await visible(attestations);
      expect(complete.scope).toBe("complete");
      expect(target.scope).toBe("target");
      expect(target.servers).toEqual(complete.servers);
      expect(target.servers).toEqual(
        expect.arrayContaining(["opengeni", "unrelated_0", f.identity(f.shared).serverId]),
      );
      // MCP OAuth keeps its existing identity-narrowed first-party settings.
      const oauth = await prepareWorkspaceToolGatewayForGrant(f.deps, grantFor(subjectId), [
        identity,
      ]);
      try {
        const result = await oauth.toolGateway.call({
          operationId: crypto.randomUUID(),
          catalogDigest: oauth.toolGatewayCatalog.digest,
          identity,
          arguments: {},
          caller: { kind: "http", subjectId },
        });
        expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(["opengeni"]);
      } finally {
        await oauth.close();
      }
    } finally {
      f.close();
    }
  });

  test("failed calls still report their preparation split", async () => {
    const f = createFixture();
    const attestations = createWorkspaceToolGatewayCatalogAttestations();
    try {
      const catalog = await attestedCatalog(f, attestations);
      f.personal.status = "revoked";
      const reported: unknown[] = [];
      await expectHttpStatus(
        callWorkspaceToolGatewayForCaller(
          f.deps,
          authorizationFor(subjectId),
          { catalogDigest: catalog.digest, identity: f.identity(f.personal), arguments: {} },
          {
            attestations,
            prepare: prepareForGrant,
            onPreparation: (preparation) => reported.push(preparation),
          },
        ),
        409,
        "catalog_stale",
      );
      expect(reported).toEqual([
        expect.objectContaining({ scope: "complete", attestation: "mismatch" }),
      ]);
    } finally {
      f.close();
    }
  });

  test("concurrent target calls prepare independently and never share a prepared gateway", async () => {
    const f = createFixture({ delayMs: 5 });
    const attestations = createWorkspaceToolGatewayCatalogAttestations();
    try {
      const catalog = await attestedCatalog(f, attestations);
      f.resetRequests();
      const results = await Promise.all(
        [f.shared, f.personal, f.shared, f.personal].map((connection) =>
          call(f, attestations, {
            catalogDigest: catalog.digest,
            identity: f.identity(connection),
            arguments: {},
          }),
        ),
      );
      expect(results.every(({ timing }) => timing.scope === "target")).toBe(true);
      expect(preparations).toEqual(["target", "target", "target", "target"]);
      expect(f.unrelatedSetupRequests()).toBe(0);
      expect(f.grafana.calls).toHaveLength(4);
    } finally {
      f.close();
    }
  });
});

describe("catalog attestation store", () => {
  test("a changed target entry falls back to complete preparation and the stale contract", async () => {
    let description = "v1";
    const executed: string[] = [];
    const stubPrepare = async (
      _deps: ApiRouteDeps,
      _authorization: AccessGrantAuthorization,
      options: { allowedIdentities?: readonly { serverId: string; toolName: string }[] } = {},
    ) => {
      preparations.push(options.allowedIdentities ? "target" : "complete");
      const definitions = ["lookup", "other"]
        .map((toolName) => ({
          identity: { serverId: "inventory", toolName },
          modelName: `inventory__${toolName}`,
          description: toolName === "lookup" ? description : "stable",
          inputSchema: { type: "object" as const, properties: {} },
          source: "mcp" as const,
          approval: "none" as const,
          execute: async () => {
            executed.push(`${toolName}:${description}`);
            return { content: [] };
          },
        }))
        .filter(
          (definition) =>
            !options.allowedIdentities ||
            options.allowedIdentities.some(
              (identity) =>
                identity.serverId === definition.identity.serverId &&
                identity.toolName === definition.identity.toolName,
            ),
        );
      const { catalog, gateway } = createWorkspaceToolGateway({
        accountId,
        workspaceId,
        generation: 1,
        definitions,
      });
      return { toolGateway: gateway, toolGatewayCatalog: catalog, close: async () => undefined };
    };
    const attestations = createWorkspaceToolGatewayCatalogAttestations();
    const deps = { db: {} as Database } as ApiRouteDeps;
    const authorization = authorizationFor(subjectId);
    const prepared = await prepareAttestedWorkspaceToolGateway(
      deps,
      authorization,
      attestations,
      stubPrepare,
    );
    const digest = prepared.toolGatewayCatalog.digest;
    const request = {
      catalogDigest: digest,
      identity: { serverId: "inventory", toolName: "lookup" },
      arguments: {},
    };
    preparations.length = 0;
    const hit = await callWorkspaceToolGatewayForCaller(deps, authorization, request, {
      attestations,
      prepare: stubPrepare,
    });
    expect(hit.timing).toMatchObject({ scope: "target", attestation: "hit" });
    expect(hit.response.catalogDigest).toBe(digest);
    description = "v2";
    preparations.length = 0;
    const error = await callWorkspaceToolGatewayForCaller(deps, authorization, request, {
      attestations,
      prepare: stubPrepare,
    }).then(
      () => null,
      (caught: { status?: number; details?: { code?: string } }) => caught,
    );
    expect(error?.status).toBe(409);
    expect(error?.details?.code).toBe("catalog_stale");
    expect(preparations).toEqual(["target", "complete"]);
    expect(executed).toEqual(["lookup:v1"]);
  });

  const entry = (toolName: string, description = "d") => ({
    identity: { serverId: "s", toolName },
    description,
  });
  test("binds scope, digest, and exact entry content", () => {
    const store = createWorkspaceToolGatewayCatalogAttestations();
    store.record("a", { digest: "d1", entries: [entry("t")] as never });
    expect(store.entryDigest("a", "d1", { serverId: "s", toolName: "t" })).toMatch(
      /^[0-9a-f]{64}$/u,
    );
    expect(store.entryDigest("b", "d1", { serverId: "s", toolName: "t" })).toBeUndefined();
    expect(store.entryDigest("a", "d2", { serverId: "s", toolName: "t" })).toBeUndefined();
    expect(store.entryDigest("a", "d1", { serverId: "s", toolName: "u" })).toBeUndefined();
    store.record("a", { digest: "d3", entries: [entry("t", "changed")] as never });
    expect(store.entryDigest("a", "d3", { serverId: "s", toolName: "t" })).not.toBe(
      store.entryDigest("a", "d1", { serverId: "s", toolName: "t" }),
    );
  });

  test("sweeps expired catalogs and bounds retained entries globally", () => {
    let now = 0;
    const store = createWorkspaceToolGatewayCatalogAttestations({
      ttlMs: 1_000,
      maxEntries: 3,
      now: () => now,
    });
    const id = { serverId: "s", toolName: "t" };
    store.record("a", { digest: "d1", entries: [entry("t"), entry("u")] as never });
    expect(store.retainedEntries).toBe(2);
    now = 1_000;
    store.record("b", { digest: "d2", entries: [entry("t")] as never });
    expect(store.retainedEntries).toBe(1);
    now = 1_001;
    store.record("c", { digest: "d3", entries: [entry("t"), entry("u")] as never });
    expect(store.retainedEntries).toBe(3);
    store.record("d", { digest: "d4", entries: [entry("t")] as never });
    expect(store.retainedEntries).toBe(3);
    expect(store.entryDigest("b", "d2", id)).toBeUndefined();
    expect(store.entryDigest("d", "d4", id)).toBeDefined();
    store.record("e", {
      digest: "huge",
      entries: ["t", "u", "v", "w"].map((name) => entry(name)) as never,
    });
    expect(store.entryDigest("e", "huge", id)).toBeUndefined();
    expect(store.retainedEntries).toBeLessThanOrEqual(3);
  });

  test("expires on a fixed lifetime and bounds retained scopes and catalogs", () => {
    let now = 0;
    const store = createWorkspaceToolGatewayCatalogAttestations({
      ttlMs: 1_000,
      maxScopes: 2,
      maxCatalogsPerScope: 2,
      now: () => now,
    });
    const id = { serverId: "s", toolName: "t" };
    store.record("a", { digest: "d1", entries: [entry("t")] as never });
    now = 999;
    expect(store.entryDigest("a", "d1", id)).toBeDefined();
    now = 1_000;
    expect(store.entryDigest("a", "d1", id)).toBeUndefined();
    for (const digest of ["x1", "x2", "x3"]) {
      store.record("a", { digest, entries: [entry("t")] as never });
    }
    expect(store.entryDigest("a", "x1", id)).toBeUndefined();
    expect(store.entryDigest("a", "x3", id)).toBeDefined();
    store.record("b", { digest: "y", entries: [entry("t")] as never });
    store.record("c", { digest: "z", entries: [entry("t")] as never });
    expect(store.entryDigest("a", "x3", id)).toBeUndefined();
    expect(store.entryDigest("c", "z", id)).toBeDefined();
  });
});

describe("delayed-connector setup benchmark", () => {
  test("target-only calls remove unrelated connector setup from every call", async () => {
    const delayMs = 40;
    const f = createFixture({ delayMs, unrelatedConnectors: 6 });
    const attestations = createWorkspaceToolGatewayCatalogAttestations();
    const measure = async (label: string, store: typeof attestations | undefined, n: number) => {
      f.resetRequests();
      const startedAt = performance.now();
      const results = await Promise.all(
        Array.from({ length: n }, () =>
          call(f, store, {
            catalogDigest: catalog.digest,
            identity: f.identity(f.shared),
            arguments: {},
          }),
        ),
      );
      const wallMs = performance.now() - startedAt;
      const prepareMs = results.map(({ timing }) => timing.prepareMs);
      const sample = {
        label,
        parallelCalls: n,
        wallMs: Math.round(wallMs),
        meanPrepareMs: Math.round(prepareMs.reduce((a, b) => a + b, 0) / n),
        targetSetupRequests: f.grafana.requests.length,
        unrelatedSetupRequests: f.unrelatedSetupRequests(),
      };
      console.log(`[gateway setup benchmark] ${JSON.stringify(sample)}`);
      return sample;
    };
    let catalog: ToolGatewayCatalog;
    try {
      const catalogStartedAt = performance.now();
      catalog = await attestedCatalog(f, attestations);
      console.log(
        `[gateway setup benchmark] ${JSON.stringify({
          label: "complete catalog",
          wallMs: Math.round(performance.now() - catalogStartedAt),
          connectors: 7,
          perRequestDelayMs: delayMs,
        })}`,
      );
      for (const n of [1, 4, 9]) {
        const before = await measure("complete per call (before)", undefined, n);
        const after = await measure("target per call (after)", attestations, n);
        expect(before.unrelatedSetupRequests).toBeGreaterThan(0);
        expect(after.unrelatedSetupRequests).toBe(0);
        expect(after.targetSetupRequests).toBeLessThanOrEqual(before.targetSetupRequests);
      }
    } finally {
      f.close();
    }
  }, 120_000);
});

// Host-native consent for Site tool calls: a Site call that needs approval is
// confirmed by its viewer in the Opengeni frame, runs on the viewer's own
// account only, and "Always allow for this Site" is this person's consent for
// this Site, tool and connection.
describe("Site tool consent", () => {
  const site = { siteArtifactId: artifactId, siteVersionId: versionId };
  const canonical = { serverId: "grafana", toolName: "query_prometheus" };
  type Allowance = Parameters<NonNullable<TargetGatewayOptions["recordAllowance"]>>[1];
  function allowances(initial: Allowance[] = []) {
    const rows = [...initial];
    const matches = (row: Allowance, key: Omit<Allowance, "accountId">) =>
      row.workspaceId === key.workspaceId &&
      row.subjectId === key.subjectId &&
      row.siteId === key.siteId &&
      row.serverId === key.serverId &&
      row.toolName === key.toolName &&
      (row.connectionId ?? null) === (key.connectionId ?? null);
    return {
      rows,
      options: {
        hasAllowance: async (_db, key) => rows.some((row) => matches(row, key)),
        listAllowances: async (_db, key) =>
          rows
            .filter(
              (row) =>
                row.workspaceId === key.workspaceId &&
                row.subjectId === key.subjectId &&
                row.siteId === key.siteId,
            )
            .map(({ siteId, serverId, toolName, connectionId }) => ({
              siteId,
              serverId,
              toolName,
              connectionId,
              createdAt: "2026-10-26T00:00:00Z",
            })),
        recordAllowance: async (_db, key) => {
          rows.push(key);
        },
      } satisfies TargetGatewayOptions,
    };
  }
  const allowanceFor = (connectionId: string, subject = subjectId): Allowance => ({
    accountId,
    workspaceId,
    subjectId: subject,
    siteId: artifactId,
    serverId: "grafana",
    toolName: "query_prometheus",
    connectionId,
  });
  const invoke = (
    f: ReturnType<typeof createFixture>,
    identity: { serverId: string; toolName: string },
    options: TargetGatewayOptions = {},
    extra: { approvalToken?: string; authorization?: AccessGrantAuthorization } = {},
  ) =>
    invokeWorkspaceToolTarget(
      f.deps,
      extra.authorization ?? targetAuthorization(),
      {
        ...site,
        target: { identity },
        operationId: crypto.randomUUID(),
        arguments: {},
        ...(extra.approvalToken ? { approvalToken: extra.approvalToken } : {}),
      },
      targetOptions(options),
    );
  const usedConnections = (f: ReturnType<typeof createFixture>) => [
    ...new Set(f.state.resolved.map((input) => input.connectionRef.connectionId)),
  ];
  const ownOnly = (f: ReturnType<typeof createFixture>) => {
    // The viewer's only account is their personal one.
    f.state.connections = [f.personal, f.foreign];
  };

  test("a declared canonical tool runs on the viewer's own account, never another member's", async () => {
    const f = createFixture();
    try {
      ownOnly(f);
      const outcome = await invoke(f, canonical, {
        readSiteVersion: siteVersion([canonical]),
      });
      expect(outcome.result.isError).not.toBe(true);
      expect(outcome.tool.entry.identity).toEqual(f.identity(f.personal));
      expect(usedConnections(f)).toEqual([f.personal.id]);
    } finally {
      f.close();
    }
  });

  test("another member's declared account route maps to the viewer's own account through the canonical declaration", async () => {
    const f = createFixture();
    try {
      ownOnly(f);
      const contexts: unknown[] = [];
      const outcome = await invoke(f, f.identity(f.foreign), {
        readSiteVersion: siteVersion([f.identity(f.foreign), canonical]),
        authorizeSite: async (_db, _grant, context) => {
          contexts.push(context);
        },
      });
      expect(outcome.tool.entry.identity).toEqual(f.identity(f.personal));
      expect(usedConnections(f)).toEqual([f.personal.id]);
      // Authorized by the declaration it was routed from.
      expect(contexts).toContainEqual({
        ...site,
        identity: f.identity(f.personal),
        declaredIdentity: canonical,
      });
      // Without a canonical declaration another member's route stays theirs:
      // still the unavailable-tool status, now saying why.
      f.state.resolved.length = 0;
      await expectHttpStatus(
        invoke(f, f.identity(f.foreign), {
          readSiteVersion: siteVersion([f.identity(f.foreign)]),
        }),
        404,
        "site_tool_not_available_for_viewer",
      );
      expect(f.state.resolved).toHaveLength(0);
      expect(f.grafana.calls).toHaveLength(1);
    } finally {
      f.close();
    }
  });

  test("a declared workspace-shared account works for every viewer, not only the publisher", async () => {
    const f = createFixture();
    try {
      // The publisher declares the shared account's route; this viewer owns no account.
      const declared = [f.identity(f.shared)];
      const outcome = await invoke(
        f,
        f.identity(f.shared),
        { readSiteVersion: siteVersion(declared) },
        { authorization: targetAuthorization("human:target-call-none") },
      );
      expect(outcome.result.isError).not.toBe(true);
      expect(outcome.tool.entry.identity).toEqual(f.identity(f.shared));
      expect(usedConnections(f)).toEqual([f.shared.id]);
    } finally {
      f.close();
    }
  });

  test("a published Site pairs the publisher's account routes with their connector, so other viewers use their own or connect", async () => {
    const f = createFixture();
    try {
      ownOnly(f);
      // An agent sees only its own account routes, so that is what the
      // publisher (the owner of `foreign`) declares.
      const declared = await declareSiteToolsForEveryViewer(f.deps, grantFor(otherSubjectId), [
        f.identity(f.foreign),
      ]);
      expect(declared).toEqual([f.identity(f.foreign), canonical]);
      // Pairing again adds nothing.
      expect(
        await declareSiteToolsForEveryViewer(f.deps, grantFor(otherSubjectId), declared),
      ).toEqual(declared);
      // Routes the publisher does not own are kept as declared, never resolved.
      expect(
        await declareSiteToolsForEveryViewer(f.deps, grantFor("human:target-call-none"), [
          f.identity(f.foreign),
        ]),
      ).toEqual([f.identity(f.foreign)]);
      // Another viewer runs the call on their own account...
      const outcome = await invoke(f, f.identity(f.foreign), {
        readSiteVersion: siteVersion(declared),
      });
      expect(outcome.tool.entry.identity).toEqual(f.identity(f.personal));
      expect(usedConnections(f)).toEqual([f.personal.id]);
      // ...and a viewer without one is asked to connect, not told the tool is missing.
      await expectHttpStatus(
        invoke(
          f,
          f.identity(f.foreign),
          { readSiteVersion: siteVersion(declared) },
          { authorization: targetAuthorization("human:target-call-none") },
        ),
        409,
        "site_tool_connection_required",
      );
      const consent = await describeWorkspaceSiteToolConsent(
        f.deps,
        targetAuthorization("human:target-call-none"),
        { ...site, identity: f.identity(f.foreign) },
        targetOptions({ readSiteVersion: siteVersion(declared) }),
      );
      expect(consent.accounts).toEqual([]);
      expect(consent.connect).toMatchObject({ providerDomain: "127.0.0.1" });
      expect(f.state.resolved.map((input) => input.connectionRef.connectionId)).not.toContain(
        f.foreign.id,
      );
    } finally {
      f.close();
    }
  });

  test("a viewer without an account is sent to connect; one with several chooses", async () => {
    const f = createFixture();
    try {
      // No account at all (only other members' personal ones): the existing connect card.
      ownOnly(f);
      await expectHttpStatus(
        invoke(
          f,
          canonical,
          { readSiteVersion: siteVersion([canonical]) },
          { authorization: targetAuthorization("human:target-call-none") },
        ),
        409,
        "site_tool_connection_required",
      );
      f.state.connections = [f.shared, f.personal, f.foreign];
      // Shared and personal: the viewer picks, unless "Always allow" chose one.
      await expectHttpStatus(
        invoke(f, canonical, { readSiteVersion: siteVersion([canonical]) }),
        409,
        "site_tool_account_required",
      );
      expect(f.grafana.calls).toHaveLength(0);
      const remembered = allowances([allowanceFor(f.personal.id)]);
      const outcome = await invoke(f, canonical, {
        readSiteVersion: siteVersion([canonical]),
        ...remembered.options,
      });
      expect(outcome.tool.entry.identity).toEqual(f.identity(f.personal));
      // Another person's allowance never chooses for this viewer.
      const theirs = allowances([allowanceFor(f.personal.id, otherSubjectId)]);
      await expectHttpStatus(
        invoke(f, canonical, { readSiteVersion: siteVersion([canonical]), ...theirs.options }),
        409,
        "site_tool_account_required",
      );
      // Resolving a definition needs no choice.
      const resolved = await resolveWorkspaceToolTarget(
        f.deps,
        targetAuthorization(),
        { ...site, target: { identity: canonical } },
        targetOptions({ readSiteVersion: siteVersion([canonical]) }),
      );
      expect(resolved.entry.identity.toolName).toBe("query_prometheus");
    } finally {
      f.close();
    }
  });

  test("an approval-required Site call asks in the Opengeni frame until confirmed or always allowed", async () => {
    const f = createFixture();
    try {
      ownOnly(f);
      f.settings.mcpServers[0]!.requireApproval = true;
      const declared = { readSiteVersion: siteVersion([canonical]) };
      await expectHttpStatus(invoke(f, canonical, declared), 409, "tool_gateway_approval_required");
      expect(f.grafana.calls).toHaveLength(0);
      // Outside a Site nothing changes.
      await expectHttpStatus(
        invokeWorkspaceToolTarget(
          f.deps,
          targetAuthorization(),
          {
            target: { identity: f.identity(f.personal) },
            operationId: crypto.randomUUID(),
            arguments: {},
          },
          targetOptions(),
        ),
        409,
        "tool_gateway_approval_required",
      );

      // Confirm with "Always allow for this Site": a single-use token for this
      // call, and an allowance keyed by person, Site, connector, tool and connection.
      const remembered = allowances();
      const issued: unknown[] = [];
      const resolved = await resolveWorkspaceToolTarget(
        f.deps,
        targetAuthorization(),
        { ...site, target: { identity: canonical } },
        targetOptions(declared),
      );
      const approval = await approveWorkspaceToolTarget(
        f.deps,
        targetAuthorization(),
        {
          ...site,
          identity: canonical,
          operationId: crypto.randomUUID(),
          arguments: {},
          expectedDefinitionDigest: resolved.definitionDigest,
          rememberForSite: true,
        },
        targetOptions({
          ...declared,
          ...remembered.options,
          issue: async (_db, input) => {
            issued.push(input);
          },
        }),
      );
      expect(approval.approvalToken).toMatch(/^ogta_/);
      expect(issued).toHaveLength(1);
      expect(remembered.rows).toEqual([allowanceFor(f.personal.id)]);

      // The allowance runs later calls without asking, on this account only.
      const outcome = await invoke(f, canonical, { ...declared, ...remembered.options });
      expect(outcome.result.isError).not.toBe(true);
      expect(f.grafana.calls).toHaveLength(1);
      expect(usedConnections(f)).toEqual([f.personal.id]);
      // It is this person's: another viewer is still asked.
      await expectHttpStatus(
        invoke(
          f,
          canonical,
          { ...declared, ...remembered.options },
          { authorization: targetAuthorization(otherSubjectId) },
        ),
        409,
        "tool_gateway_approval_required",
      );
      // And this Site's: the same tool in another Site is still asked.
      await expectHttpStatus(
        invokeWorkspaceToolTarget(
          f.deps,
          targetAuthorization(),
          {
            siteArtifactId: crypto.randomUUID(),
            siteVersionId: versionId,
            target: { identity: canonical },
            operationId: crypto.randomUUID(),
            arguments: {},
          },
          targetOptions({ ...declared, ...remembered.options }),
        ),
        409,
        "tool_gateway_approval_required",
      );
      expect(f.grafana.calls).toHaveLength(1);
    } finally {
      f.close();
    }
  });

  test("the frame's approval binds exactly the retried call on the chosen account", async () => {
    const f = createFixture();
    try {
      ownOnly(f);
      f.settings.mcpServers[0]!.requireApproval = true;
      const declared = { readSiteVersion: siteVersion([canonical]) };
      const route = f.identity(f.personal);
      const operationId = crypto.randomUUID();
      const args = { query: "up" };
      const resolved = await resolveWorkspaceToolTarget(
        f.deps,
        targetAuthorization(),
        { ...site, target: { identity: route } },
        targetOptions(declared),
      );
      // A token store with the database's matching rule: every bound field.
      const issued: Array<Record<string, unknown>> = [];
      const begun: Array<Record<string, unknown>> = [];
      const binding = (input: Record<string, unknown>) =>
        JSON.stringify([
          input.operationId,
          input.identity,
          input.targetBindingDigest,
          input.argumentsDigest,
          input.approvalAuthorityDigest,
          input.tokenHash,
        ]);
      const tokens = targetOptions({
        ...declared,
        issue: async (_db, input) => {
          issued.push(input as unknown as Record<string, unknown>);
        },
        begin: async (_db, input) => {
          const started = input as unknown as Record<string, unknown>;
          begun.push(started);
          if (!input.approvalRequired) return true;
          const index = issued.findIndex((row) => binding(row) === binding(started));
          if (index < 0) return false;
          issued.splice(index, 1);
          return true;
        },
      });
      const { approvalToken } = await approveWorkspaceToolTarget(
        f.deps,
        targetAuthorization(),
        {
          ...site,
          identity: route,
          operationId,
          arguments: args,
          expectedDefinitionDigest: resolved.definitionDigest,
        },
        tokens,
      );
      const retry = (overrides: { arguments?: Record<string, unknown> } = {}) =>
        invokeWorkspaceToolTarget(
          f.deps,
          targetAuthorization(),
          {
            ...site,
            target: { identity: route },
            operationId,
            arguments: overrides.arguments ?? args,
            expectedDefinitionDigest: resolved.definitionDigest,
            approvalToken,
          },
          tokens,
        );
      // Different arguments are not what the person confirmed.
      await expectHttpStatus(retry({ arguments: { query: "down" } }), 409);
      const outcome = await retry();
      expect(outcome.result.isError).not.toBe(true);
      expect(f.grafana.calls).toHaveLength(1);
      // Single use.
      await expectHttpStatus(retry(), 409);
      expect(f.grafana.calls).toHaveLength(1);
      expect(begun.map((started) => started.approvalRequired)).toEqual([true, true, true]);
      expect(usedConnections(f)).toEqual([f.personal.id]);
    } finally {
      f.close();
    }
  });

  test("Always allow never overrides a Block", async () => {
    const f = createFixture();
    try {
      ownOnly(f);
      f.state.policies = [
        {
          id: crypto.randomUUID(),
          connectionId: f.personal.id,
          serverId: "grafana",
          toolName: "query_prometheus",
          actionName: "*",
          policy: "block",
          version: 1,
        },
      ];
      const remembered = allowances([allowanceFor(f.personal.id)]);
      const outcome = await invoke(f, canonical, {
        readSiteVersion: siteVersion([canonical]),
        ...remembered.options,
      }).then(
        (value) => value,
        (error: unknown) => error,
      );
      expect(outcome).not.toMatchObject({ result: { isError: false } });
      expect(f.grafana.calls).toHaveLength(0);
    } finally {
      f.close();
    }
  });

  test("Always allow saves the account that was approved, and nothing when it changes meanwhile", async () => {
    const f = createFixture();
    try {
      ownOnly(f);
      f.settings.mcpServers[0]!.requireApproval = true;
      const declared = { readSiteVersion: siteVersion([canonical]) };
      const remembered = allowances();
      const account = { identityKey: "a".repeat(64), labelHash: "b".repeat(64) };
      const resolved = await resolveWorkspaceToolTarget(
        f.deps,
        targetAuthorization(),
        { ...site, target: { identity: canonical } },
        targetOptions(declared),
      );
      const approve = (duringRead: () => void) =>
        approveWorkspaceToolTarget(
          f.deps,
          targetAuthorization(),
          {
            ...site,
            identity: canonical,
            operationId: crypto.randomUUID(),
            arguments: {},
            expectedDefinitionDigest: resolved.definitionDigest,
            rememberForSite: true,
          },
          targetOptions({
            ...declared,
            ...remembered.options,
            issue: async () => undefined,
            readAllowanceAccounts: async (_db, key) => {
              expect(key).toEqual({ workspaceId, subjectId, connectionIds: [f.personal.id] });
              duringRead();
              return new Map([[f.personal.id, account]]);
            },
          }),
        );
      await approve(() => undefined);
      expect(remembered.rows).toEqual([{ ...allowanceFor(f.personal.id), account }]);
      remembered.rows.length = 0;
      await expect(
        approve(() => {
          f.personal.status = "revoked";
        }),
      ).rejects.toThrow();
      expect(remembered.rows).toEqual([]);
    } finally {
      f.close();
    }
  });

  test("a choice on a shared account is checked against that account in this workspace", async () => {
    const f = createFixture();
    try {
      f.state.connections = [f.shared];
      f.settings.mcpServers[0]!.requireApproval = true;
      const asked: unknown[] = [];
      const outcome = await invoke(f, canonical, {
        readSiteVersion: siteVersion([canonical]),
        hasAllowance: async (_db, key) => {
          asked.push([key.connectionId, key.connectionWorkspaceId]);
          return true;
        },
      });
      expect(outcome.result.isError).not.toBe(true);
      expect(asked).toEqual([[f.shared.id, workspaceId]]);
    } finally {
      f.close();
    }
  });

  test("the consent review is the provider's reading of the exact arguments on the viewer's own account", async () => {
    const f = createFixture();
    try {
      ownOnly(f);
      const reviewed: unknown[] = [];
      const email = {
        from: "ada@example.test",
        to: "anyone@example.test",
        cc: "",
        bcc: "hidden@example.test",
        subject: "Read by the provider",
        textBody: "body is never returned to the frame",
        htmlBody: "",
        contentSha256: "a".repeat(64),
        attachments: [{ name: "a.pdf", mediaType: "application/pdf", bytes: 3 }],
      };
      let fail: unknown = false;
      const reviewing = targetOptions({
        readSiteVersion: siteVersion([canonical]),
        prepare: async (deps, authorization, options = {}) => ({
          ...(await prepareWorkspaceToolGateway(deps, authorization, options)),
          review: async (identity, args) => {
            reviewed.push({ identity, args });
            if (fail === true) throw new Error("the draft is gone");
            if (fail) throw fail;
            if (args.unread) return { affected: { facts: [], unread: [args.unread as string] } };
            return { protectedFields: ["raw"], email };
          },
        }),
      });
      const args = { raw: "VG86IGFueW9uZUBleGFtcGxlLnRlc3Q" };
      const described = await describeWorkspaceSiteToolConsent(
        f.deps,
        targetAuthorization(),
        { ...site, identity: canonical, arguments: args },
        reviewing,
      );
      // Read on the viewer's own route, from the exact arguments; only the
      // header rows the frame shows, never the body.
      expect(reviewed).toEqual([{ identity: f.identity(f.personal), args }]);
      expect(described.review).toEqual({
        kind: "gmail",
        email: {
          from: "ada@example.test",
          to: "anyone@example.test",
          cc: "",
          bcc: "hidden@example.test",
          subject: "Read by the provider",
          attachments: 1,
        },
      });
      // Through the real preparation the route's own server is found; this
      // provider has no review of its own, so the frame shows its arguments.
      const unreviewed = await describeWorkspaceSiteToolConsent(
        f.deps,
        targetAuthorization(),
        { ...site, identity: canonical, arguments: { query: "up" } },
        targetOptions({ readSiteVersion: siteVersion([canonical]) }),
      );
      expect(unreviewed.review).toBeNull();
      expect(f.grafana.calls).toHaveLength(0);
      // Without arguments nothing is read.
      const bare = await describeWorkspaceSiteToolConsent(
        f.deps,
        targetAuthorization(),
        { ...site, identity: canonical },
        reviewing,
      );
      expect(bare.review).toBeNull();
      expect(reviewed).toHaveLength(1);
      const unread = (label: string) =>
        describeWorkspaceSiteToolConsent(
          f.deps,
          targetAuthorization(),
          { ...site, identity: canonical, arguments: { unread: label } },
          reviewing,
        );
      // An email whose recipients are unknown is never asked about; a call the
      // frame says nothing more about anyway keeps its own wording.
      await expectHttpStatus(unread("Recipients"), 422, "site_tool_review_unavailable");
      expect((await unread("Event")).review).toBeNull();
      // A provider that cannot read what the call would do refuses.
      fail = true;
      await expectHttpStatus(
        describeWorkspaceSiteToolConsent(
          f.deps,
          targetAuthorization(),
          { ...site, identity: canonical, arguments: args },
          reviewing,
        ),
        422,
        "site_tool_review_unavailable",
      );
      expect(f.grafana.calls).toHaveLength(0);
      // The connector's own report says what the account needs: more access,
      // or signing in again. A refusal for this account says it isn't available.
      const refusal = async (error: unknown) => {
        fail = error;
        return (await describeWorkspaceSiteToolConsent(
          f.deps,
          targetAuthorization(),
          { ...site, identity: canonical, arguments: args },
          reviewing,
        ).then(
          () => null,
          (caught: unknown) => caught,
        )) as { status?: number; details?: Record<string, unknown> } | null;
      };
      const report = {
        serverId: f.identity(f.personal).serverId,
        toolName: canonical.toolName,
        providerDomain: "127.0.0.1",
        connectionId: f.personal.id,
      };
      expect(
        await refusal(
          new ToolReviewAuthNeededError({
            ...report,
            reason: "insufficient_scope",
            scopes: ["https://example.test/compose"],
          }),
        ),
      ).toMatchObject({
        status: 409,
        details: {
          code: "tool_connection_needs_more_access",
          connectionId: f.personal.id,
          scopes: ["https://example.test/compose"],
        },
      });
      expect(
        await refusal(new ToolReviewAuthNeededError({ ...report, reason: "expired" })),
      ).toMatchObject({
        status: 409,
        details: { code: "tool_connection_needs_attention", connectionId: f.personal.id },
      });
      // A fixed-access account short of access: unavailable to it, never a
      // reconnect that cannot help.
      expect(
        await refusal(
          new ToolReviewAuthNeededError({
            ...report,
            reason: "unsupported_auth",
            accountReason: "account_scope_fixed",
            scopes: ["https://example.test/compose"],
          }),
        ),
      ).toMatchObject({ status: 403, details: { code: "tool_unavailable_for_account" } });
      expect(
        await refusal(Object.assign(new Error("not for this account"), { code: "access_denied" })),
      ).toMatchObject({ status: 403, details: { code: "tool_unavailable_for_account" } });
      expect(f.grafana.calls).toHaveLength(0);
    } finally {
      f.close();
    }
  });

  test("a connection that needs attention is a typed refusal, not a server error", async () => {
    const f = createFixture();
    try {
      ownOnly(f);
      f.settings.mcpServers[0]!.requireApproval = true;
      const declared = targetOptions({ readSiteVersion: siteVersion([canonical]) });
      const resolved = await resolveWorkspaceToolTarget(
        f.deps,
        targetAuthorization(),
        { ...site, target: { identity: canonical } },
        declared,
      );
      // The approval preflight then finds the credential unusable.
      let preflights = 0;
      f.state.onCredential = async (input: ResolveConnectionCredentialInput) => {
        // Only the approval preflight (catalog preparation has its own).
        if (input.preflightAcceptsRefreshableExpiry !== true) return;
        preflights++;
        f.personal.status = "revoked";
      };
      await expectHttpStatus(
        approveWorkspaceToolTarget(
          f.deps,
          targetAuthorization(),
          {
            ...site,
            identity: canonical,
            operationId: crypto.randomUUID(),
            arguments: {},
            expectedDefinitionDigest: resolved.definitionDigest,
          },
          declared,
        ),
        409,
        "tool_connection_needs_attention",
      );
      expect(preflights).toBe(1);
      expect(f.grafana.calls).toHaveLength(0);
    } finally {
      f.close();
    }
  });

  test("the consent description lists only the viewer's own accounts", async () => {
    const f = createFixture();
    try {
      const declared = targetOptions({ readSiteVersion: siteVersion([canonical]) });
      const choices = await describeWorkspaceSiteToolConsent(
        f.deps,
        targetAuthorization(),
        { ...site, identity: canonical },
        declared,
      );
      expect(choices.connect).toBeNull();
      expect(choices.selected).toBeNull();
      expect(choices.accounts.map((account) => account.identity).sort(byServer)).toEqual(
        [f.identity(f.shared), f.identity(f.personal)].sort(byServer),
      );
      // Each names the viewer's own connection, so the frame can reconnect it.
      expect(choices.accounts.every((account) => typeof account.connectionId === "string")).toBe(
        true,
      );
      const none = await describeWorkspaceSiteToolConsent(
        f.deps,
        targetAuthorization("human:target-call-none"),
        { ...site, identity: canonical },
        targetOptions({
          readSiteVersion: siteVersion([canonical]),
        }),
      );
      // The shared account is everyone's; with it removed there is none.
      expect(none.accounts.map((account) => account.identity)).toEqual([f.identity(f.shared)]);
      f.state.connections = [f.personal, f.foreign];
      const unconnected = await describeWorkspaceSiteToolConsent(
        f.deps,
        targetAuthorization("human:target-call-none"),
        { ...site, identity: canonical },
        targetOptions({ readSiteVersion: siteVersion([canonical]) }),
      );
      expect(unconnected.accounts).toEqual([]);
      expect(unconnected.connect).toMatchObject({ providerDomain: "127.0.0.1" });
      // Undeclared tools are refused.
      await expectHttpStatus(
        describeWorkspaceSiteToolConsent(
          f.deps,
          targetAuthorization(),
          { ...site, identity: canonical },
          targetOptions({ readSiteVersion: siteVersion([]) }),
        ),
        403,
      );
    } finally {
      f.close();
    }
  });
});

describe("Site tool readiness and typed failures", () => {
  const site = { siteArtifactId: artifactId, siteVersionId: versionId };
  const canonical = { serverId: "grafana", toolName: "query_prometheus" };
  const policy = (
    connectionId: string,
    decision: "allow" | "ask" | "block",
  ): ConnectorActionPolicySnapshotEntry => ({
    id: crypto.randomUUID(),
    connectionId,
    serverId: "grafana",
    toolName: "query_prometheus",
    actionName: "*",
    policy: decision,
    version: 1,
  });
  const remembered = (connectionId: string) => ({
    listAllowances: async () => [
      {
        siteId: artifactId,
        serverId: "grafana",
        toolName: "query_prometheus",
        connectionId,
        createdAt: "2026-11-15T00:00:00Z",
      },
    ],
  });
  const readiness = async (
    f: ReturnType<typeof createFixture>,
    options: TargetGatewayOptions = {},
    targets: Parameters<typeof describeWorkspaceSiteToolReadiness>[2]["targets"] = [
      { identity: canonical },
    ],
  ) =>
    (
      await describeWorkspaceSiteToolReadiness(
        f.deps,
        targetAuthorization(),
        { ...site, targets },
        targetOptions({ readSiteVersion: siteVersion([canonical]), ...options }),
      )
    ).tools;

  test("says what each declared tool needs for this viewer without preparing or calling anything", async () => {
    const f = createFixture();
    try {
      // One own account and no saved choice: it runs; whether it asks depends on the provider.
      f.state.connections = [f.personal, f.foreign];
      f.resetRequests();
      const [own] = await readiness(f);
      expect(own).toMatchObject({
        target: { identity: canonical },
        state: "ready",
        confirm: "maybe",
        runsAs: { shared: false },
      });
      expect(own!.runsAs!.account).toBeString();
      expect(own!.connector).toBe(own!.runsAs!.connector);
      // Ask first on that account; "Always allow" on this Site answers it.
      f.state.policies = [policy(f.personal.id, "ask")];
      expect((await readiness(f))[0]).toMatchObject({ state: "confirm", confirm: "always" });
      expect((await readiness(f, remembered(f.personal.id)))[0]).toMatchObject({
        state: "ready",
        confirm: "remembered",
      });
      // Block wins over "Always allow".
      f.state.policies = [policy(f.personal.id, "block")];
      expect((await readiness(f, remembered(f.personal.id)))[0]).toMatchObject({
        state: "blocked",
      });
      f.state.policies = [policy(f.personal.id, "allow")];
      expect((await readiness(f))[0]).toMatchObject({ state: "ready", confirm: "never" });
      // Readiness never builds a provider or reaches one.
      expect(f.grafana.requests).toHaveLength(0);
      expect(f.unrelatedSetupRequests()).toBe(0);
      expect(preparations).toHaveLength(0);
    } finally {
      f.close();
    }
  });

  test("a shared account says so, several accounts ask which, and none offers Connect or Reconnect", async () => {
    const f = createFixture();
    try {
      f.state.connections = [f.shared, f.foreign];
      expect((await readiness(f))[0]).toMatchObject({
        state: "ready",
        runsAs: { shared: true },
      });
      f.state.connections = [f.shared, f.personal, f.foreign];
      expect((await readiness(f))[0]).toMatchObject({
        state: "choose_account",
        runsAs: null,
      });
      // "Always allow" on one of them chose that account for this Site.
      expect((await readiness(f, remembered(f.shared.id)))[0]).toMatchObject({
        state: "ready",
        runsAs: { shared: true },
      });
      f.state.connections = [f.foreign];
      const [connect] = await readiness(f, { readReconnect: async () => [] });
      expect(connect).toMatchObject({ state: "connect", runsAs: null });
      expect(connect!.connector).toBeString();
      const [reconnect] = await readiness(f, {
        readReconnect: async () => [
          {
            canonicalServerId: "grafana",
            connectionId: f.personal.id,
            account: "ada@example.test",
            shared: false,
          },
        ],
      });
      expect(reconnect).toMatchObject({
        state: "reconnect",
        runsAs: { account: "ada@example.test", shared: false },
      });
    } finally {
      f.close();
    }
  });

  test("an account that must allow more access is grant; a fixed-access one is unavailable for it", async () => {
    const f = createFixture();
    try {
      f.state.connections = [f.personal, f.foreign];
      // The connector served by a first-party bridge that gates tools on the
      // account's recorded grants (Gmail's), with the account's grants.
      const asGmail = (account: { grantedScopes: string[]; fixedAccess?: boolean }) => ({
        readAccounts: async (...args: Parameters<typeof readSiteToolAccountInventory>) => {
          const inventory = await readSiteToolAccountInventory(...args);
          const servers = new Map(inventory.servers);
          for (const [id, server] of servers)
            servers.set(id, {
              ...server,
              url: "https://gmailmcp.googleapis.com/mcp/v1",
              connectionRef: { providerDomain: "gmailmcp.googleapis.com", kind: "oauth2" as const },
            });
          return {
            ...inventory,
            servers,
            accounts: inventory.accounts.map((entry) => ({ ...entry, ...account })),
          };
        },
      });
      const readOnly = "https://www.googleapis.com/auth/gmail.readonly";
      const [grant] = await readiness(f, asGmail({ grantedScopes: [] }));
      expect(grant).toMatchObject({
        state: "grant",
        scopes: [readOnly],
        runsAs: { shared: false },
      });
      expect((await readiness(f, asGmail({ grantedScopes: [readOnly] })))[0]).toMatchObject({
        state: "ready",
      });
      const [fixed] = await readiness(f, asGmail({ grantedScopes: [], fixedAccess: true }));
      expect(fixed).toMatchObject({ state: "unavailable", unavailableReason: "account" });
      expect(fixed!.scopes).toBeUndefined();
      // Nothing was prepared or sent to find this out.
      expect(f.grafana.requests).toHaveLength(0);
      expect(preparations).toHaveLength(0);
    } finally {
      f.close();
    }
  });

  test("the connect card lists what this viewer can connect or reconnect, one item per connector or account", async () => {
    const f = createFixture();
    try {
      // The connector as the catalog offers it, so the card has something to click.
      const withCapability = (
        capabilityId: string | null,
        account: { grantedScopes?: string[] } = {},
        gmail = false,
      ) => ({
        readAccounts: async (...args: Parameters<typeof readSiteToolAccountInventory>) => {
          const inventory = await readSiteToolAccountInventory(...args);
          const canonicalServers = new Map(
            [...inventory.canonical].map(([id, connect]) => [id, { ...connect, capabilityId }]),
          );
          const servers = new Map(inventory.servers);
          if (gmail)
            for (const [id, server] of servers)
              servers.set(id, {
                ...server,
                url: "https://gmailmcp.googleapis.com/mcp/v1",
                connectionRef: {
                  providerDomain: "gmailmcp.googleapis.com",
                  kind: "oauth2" as const,
                },
              });
          return {
            ...inventory,
            canonical: canonicalServers,
            servers,
            accounts: inventory.accounts.map((entry) => ({ ...entry, ...account })),
          };
        },
      });
      const setup = async (options: TargetGatewayOptions, declared = [canonical]) =>
        (
          await describeWorkspaceSiteToolSetup(
            f.deps,
            targetAuthorization(),
            site,
            targetOptions({ readSiteVersion: siteVersion(declared), ...options }),
          )
        ).items;
      // No account yet: Connect, once, with the declared tool waiting on it.
      f.state.connections = [f.foreign];
      const [connect, ...others] = await setup({
        ...withCapability("capability-grafana"),
        readReconnect: async () => [],
      });
      expect(others).toEqual([]);
      expect(connect).toMatchObject({
        action: "connect",
        capabilityId: "capability-grafana",
        connectionId: null,
        account: null,
        shared: false,
        tools: [canonical],
        // In the console the dialog opens in place.
        openUrl: null,
      });
      expect(connect!.key).toBe(
        siteToolSetupKey({
          action: "connect",
          capabilityId: "capability-grafana",
          connectionId: null,
        }),
      );
      // The key names no connector, account or id.
      expect(connect!.key).toMatch(/^connect:[0-9a-f]{24}$/u);
      // Two declared tools on the same connector are one item.
      const second = { serverId: "grafana", toolName: "list_dashboards" };
      const merged = await setup(
        { ...withCapability("capability-grafana"), readReconnect: async () => [] },
        [canonical, second],
      );
      expect(merged).toHaveLength(1);
      expect(merged[0]!.tools).toEqual([canonical, second]);
      // An account that stopped working: Reconnect that same account.
      const [reconnect] = await setup({
        ...withCapability("capability-grafana"),
        readReconnect: async () => [
          {
            canonicalServerId: "grafana",
            connectionId: f.personal.id,
            account: "ada@example.test",
            shared: false,
          },
        ],
      });
      expect(reconnect).toMatchObject({
        action: "reconnect",
        connectionId: f.personal.id,
        account: "ada@example.test",
        key: siteToolSetupKey({
          action: "reconnect",
          capabilityId: "capability-grafana",
          connectionId: f.personal.id,
        }),
      });
      // Nothing the catalog can connect from here: nothing to click, no item.
      expect(await setup({ ...withCapability(null), readReconnect: async () => [] })).toEqual([]);
      // Connected and ready: an empty card.
      f.state.connections = [f.personal, f.foreign];
      expect(await setup(withCapability("capability-grafana"))).toEqual([]);
      // An account that must allow more access signs in again: Reconnect.
      const [grant] = await setup(
        withCapability("capability-grafana", { grantedScopes: [] }, true),
      );
      expect(grant).toMatchObject({ action: "reconnect", connectionId: f.personal.id });
      // An App that declares nothing has nothing to connect.
      expect(await setup(withCapability("capability-grafana"), [])).toEqual([]);
      // The card never builds a provider or reaches one.
      expect(f.grafana.requests).toHaveLength(0);
      expect(preparations).toHaveLength(0);
    } finally {
      f.close();
    }
  });

  test("connect card keys keep connectors and accounts apart even when their names match", () => {
    const key = (capabilityId: string | null, connectionId: string | null = null) =>
      siteToolSetupKey({ action: "connect", capabilityId, connectionId });
    // Two connectors both shown as "Mail" are two items.
    expect(key("capability-mail-a")).not.toBe(key("capability-mail-b"));
    // Two accounts on one connector are two items; the same one is stable.
    expect(key("capability-mail-a", "connection-1")).not.toBe(
      key("capability-mail-a", "connection-2"),
    );
    expect(key("capability-mail-a", "connection-1")).toBe(key("capability-mail-a", "connection-1"));
    expect(
      siteToolSetupKey({ action: "reconnect", capabilityId: "c", connectionId: "x" }),
    ).not.toBe(siteToolSetupKey({ action: "connect", capabilityId: "c", connectionId: "x" }));
  });

  test("an API-key connector keeps each person's Connect; a shared sync adds a shared key", async () => {
    const f = createFixture();
    try {
      f.state.connections = [f.foreign];
      let sharedSyncTools: { serverId: string; toolName: string }[] = [];
      const apiKeyConnector = {
        readReconnect: async () => [],
        readSharedSyncTools: async () => sharedSyncTools,
        readAccounts: async (...args: Parameters<typeof readSiteToolAccountInventory>) => {
          const inventory = await readSiteToolAccountInventory(...args);
          return {
            ...inventory,
            canonical: new Map(
              [...inventory.canonical].map(([id, connect]) => [
                id,
                { ...connect, capabilityId: "capability-grafana", apiKey: true as const },
              ]),
            ),
          };
        },
      };
      const setup = async (permissions: string[]) => {
        const authorization = targetAuthorization();
        authorization.grant = {
          ...authorization.grant,
          permissions: permissions as AccessGrant["permissions"],
        };
        return (
          await describeWorkspaceSiteToolSetup(
            f.deps,
            authorization,
            site,
            targetOptions({ readSiteVersion: siteVersion([canonical]), ...apiKeyConnector }),
          )
        ).items;
      };
      const admin = ["workspace:read", "capabilities:manage", "connections:write", "secrets:use"];
      // Only each person's own use waits on it: their own Connect, for admins too.
      const [own, ...rest] = await setup(admin);
      expect(own).toMatchObject({ action: "connect", shared: false });
      expect(own).not.toHaveProperty("sharedKey");
      expect(rest).toEqual([]);
      // A shared sync calls it: a separate shared-key item next to the Connect.
      sharedSyncTools = [canonical];
      const [memberOwn, member] = await setup(["workspace:read", "connections:write"]);
      expect(memberOwn).toMatchObject({ key: own!.key, action: "connect" });
      expect(memberOwn).not.toHaveProperty("sharedKey");
      expect(member).toMatchObject({ action: "connect", sharedKey: "ask_admin", openUrl: null });
      expect(member!.key).not.toBe(own!.key);
      const [, adminShared] = await setup(admin);
      expect(adminShared).toMatchObject({ action: "connect", sharedKey: "add", shared: true });
      // Once the workspace has a shared connection for it, nothing is left to do.
      f.state.connections = [f.personal, f.foreign];
      expect(await setup(["workspace:read"])).toEqual([]);
      expect(f.grafana.requests).toHaveLength(0);
    } finally {
      f.close();
    }
  });

  test("an undeclared target is unavailable; a replaced Site version is refused", async () => {
    const f = createFixture();
    try {
      f.state.connections = [f.personal, f.foreign];
      const tools = await readiness(f, {}, [
        { identity: canonical },
        { identity: { serverId: "grafana", toolName: "delete_everything" } },
        { path: ["nothing", "declared"] },
      ]);
      expect(tools.map((tool) => tool.state)).toEqual(["ready", "unavailable", "unavailable"]);
      await expectHttpStatus(
        describeWorkspaceSiteToolReadiness(
          f.deps,
          targetAuthorization(),
          {
            siteArtifactId: artifactId,
            siteVersionId: crypto.randomUUID(),
            targets: [{ identity: canonical }],
          },
          targetOptions({
            readSiteVersion: async () =>
              ({
                status: "active",
                version: { id: versionId, requestedTools: [canonical] },
              }) as never,
          }),
        ),
        403,
      );
    } finally {
      f.close();
    }
  });

  test("a blocked call answers tool_blocked; nothing reaches the provider", async () => {
    const f = createFixture();
    try {
      f.state.connections = [f.personal, f.foreign];
      f.state.policies = [policy(f.personal.id, "block")];
      const error = await invokeWorkspaceToolTarget(
        f.deps,
        targetAuthorization(),
        {
          ...site,
          target: { identity: canonical },
          operationId: crypto.randomUUID(),
          arguments: {},
        },
        targetOptions({ readSiteVersion: siteVersion([canonical]) }),
      ).then(
        () => null,
        (caught: unknown) => caught as { status?: number; message?: string; details?: unknown },
      );
      expect(error).toMatchObject({
        status: 403,
        message: "tool_blocked",
        retryable: false,
        outcomeUnknown: false,
        details: { code: "tool_blocked" },
      });
      expect(f.grafana.calls).toHaveLength(0);
    } finally {
      f.close();
    }
  });

  test("an unreachable server is a retryable 503 on every gateway path, never a 500 or a missing tool", async () => {
    const f = createFixture();
    try {
      f.state.connections = [f.personal, f.foreign];
      const route = f.identity(f.personal);
      // Prepare the legacy catalog while the server still answers.
      const catalog = await attestedCatalog(f, createWorkspaceToolGatewayCatalogAttestations());
      f.grafana.close();
      const unreachable = {
        status: 503,
        retryable: true,
        outcomeUnknown: false,
        details: { code: "tool_server_unreachable" },
      };
      const failure = (promise: Promise<unknown>) =>
        promise.then(
          () => null,
          (caught: unknown) => caught,
        );
      expect(
        await failure(
          invokeWorkspaceToolTarget(
            f.deps,
            targetAuthorization(),
            {
              ...site,
              target: { identity: canonical },
              operationId: crypto.randomUUID(),
              arguments: {},
            },
            targetOptions({ readSiteVersion: siteVersion([canonical]) }),
          ),
        ),
      ).toMatchObject(unreachable);
      expect(
        await failure(
          resolveWorkspaceToolTarget(
            f.deps,
            targetAuthorization(),
            { target: { identity: route } },
            targetOptions(),
          ),
        ),
      ).toMatchObject(unreachable);
      expect(
        await failure(
          call(f, undefined, { identity: route, arguments: {}, catalogDigest: catalog.digest }),
        ),
      ).toMatchObject(unreachable);
    } finally {
      f.close();
    }
  });

  test("the called server failing to connect on the call route is a retryable 503, never a raw 500", async () => {
    // Accepts connections and never answers, so the client's first request to
    // it (its version negotiation probe) times out.
    const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    // Nothing listens on this port, so connecting is refused.
    const freed = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const refusedPort = freed.port;
    freed.stop(true);
    const f = createFixture({
      extraServers: [
        { id: "silent", url: `http://127.0.0.1:${silent.port}/mcp`, setupTimeoutMs: 1_000 },
        { id: "refused", url: `http://127.0.0.1:${refusedPort}/mcp`, setupTimeoutMs: 1_000 },
      ],
    });
    try {
      for (const serverId of ["silent", "refused"]) {
        // The production call route: the called tool's own server is required.
        const error = await callWorkspaceToolGatewayForCaller(
          f.deps,
          authorizationFor(subjectId),
          {
            identity: { serverId, toolName: "ping" },
            arguments: {},
            catalogDigest: "0".repeat(64),
          },
          {
            prepare: async (deps, authorization, options = {}) => {
              const { allowedIdentities, ...rest } = options;
              return await prepareWorkspaceToolGatewayForGrant(
                deps,
                (authorization as AccessGrantAuthorization).grant,
                allowedIdentities,
                rest,
              );
            },
            resolveOrigin: async () => null,
          },
        ).then(
          () => null,
          (caught: unknown) => caught,
        );
        expect(error).toMatchObject({
          status: 503,
          retryable: true,
          outcomeUnknown: false,
          details: { code: "tool_server_unreachable" },
        });
      }
    } finally {
      silent.stop(true);
      f.close();
    }
  }, 30_000);

  test("after admission only the transport's own refused request is not-sent; other connection errors stay unknown", async () => {
    const f = createFixture();
    try {
      f.state.connections = [f.personal, f.foreign];
      // A database refusing a connection inside the call, and a read on an
      // already-open socket: both carry not-sent-looking codes, neither proves
      // the provider received nothing.
      const thrown = [
        Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
          code: "ECONNREFUSED",
          syscall: "connect",
          port: 5432,
        }),
        Object.assign(new TypeError("fetch failed"), {
          cause: { code: "EHOSTUNREACH", syscall: "read" },
        }),
      ];
      let executed = 0;
      const invoke = (options: TargetGatewayOptions) =>
        invokeWorkspaceToolTarget(
          f.deps,
          targetAuthorization(),
          {
            ...site,
            target: { identity: canonical },
            operationId: crypto.randomUUID(),
            arguments: {},
          },
          options,
        ).then(
          () => null,
          (reason: unknown) => reason,
        );
      /** The real preparation, with the admitted call's execution replaced. */
      const executing = (run: (send: () => Promise<unknown>) => Promise<unknown>) =>
        targetOptions({
          readSiteVersion: siteVersion([canonical]),
          prepare: async (deps, authorization, options = {}) => {
            const prepared = await prepareWorkspaceToolGateway(deps, authorization, options);
            const prepareCall = prepared.toolGateway.prepareCall.bind(prepared.toolGateway);
            return {
              ...prepared,
              toolGateway: {
                ...prepared.toolGateway,
                prepareCall: async (...args: Parameters<typeof prepareCall>) => {
                  const admitted = await prepareCall(...args);
                  return {
                    ...admitted,
                    execute: async () => {
                      executed++;
                      return (await run(() => admitted.execute())) as never;
                    },
                  };
                },
              } as typeof prepared.toolGateway,
            };
          },
        });
      for (const error of thrown) {
        expect(
          await invoke(
            executing(async () => {
              throw error;
            }),
          ),
        ).toMatchObject({
          status: 502,
          retryable: false,
          outcomeUnknown: true,
          details: { code: "tool_outcome_unknown" },
        });
      }
      expect(executed).toBe(2);
      // The server goes away after the call was admitted: the transport's own
      // refused request is the only proof that nothing was sent.
      expect(
        await invoke(
          executing(async (send) => {
            f.grafana.close();
            return await send();
          }),
        ),
      ).toMatchObject({
        status: 503,
        retryable: true,
        outcomeUnknown: false,
        details: { code: "tool_server_unreachable" },
      });
      expect(executed).toBe(3);
    } finally {
      f.close();
    }
  });

  test("reset removes only this person's choices on this Site, and only for a person", async () => {
    const f = createFixture();
    try {
      const cleared: unknown[] = [];
      const options = targetOptions({
        readSiteVersion: siteVersion([canonical]),
        clearAllowances: async (_db, key) => {
          cleared.push(key);
          return 2;
        },
      });
      expect(
        await resetWorkspaceSiteToolAllowances(f.deps, targetAuthorization(), site, options),
      ).toEqual({ version: 1, removed: 2 });
      expect(cleared).toEqual([{ workspaceId, subjectId, siteId: artifactId }]);
      // Without a person in an Opengeni frame there is nothing of theirs to reset.
      const service = targetAuthorization();
      service.canonicalManagedHumanSession = false;
      await expectHttpStatus(resetWorkspaceSiteToolAllowances(f.deps, service, site, options), 403);
      // A Site the viewer can no longer see is refused before anything is removed.
      await expectHttpStatus(
        resetWorkspaceSiteToolAllowances(f.deps, targetAuthorization(), site, {
          ...options,
          readSiteVersion: async () => {
            throw new (dbModule.WorkspaceArtifactNotFoundError as unknown as new () => Error)();
          },
        }),
        403,
      );
      expect(cleared).toHaveLength(1);
    } finally {
      f.close();
    }
  });
});

const byServer = (a: { serverId: string }, b: { serverId: string }) =>
  a.serverId.localeCompare(b.serverId);
