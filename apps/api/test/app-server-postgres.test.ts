import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { DrizzleQueryError } from "drizzle-orm";
import {
  APP_SERVER_MAX_TOTAL_BYTES,
  APP_SERVER_CODE_REQUIRED_CODE,
  APP_SERVER_RUN_TOKEN_HEADER,
  SitePlatformUsage,
  appServerHostSuffix,
  type AccessGrant,
  type AppServerGatewayRunRequest,
  type AppServerGatewayRunResult,
} from "@opengeni/contracts";
import type { ObjectStorageDependency, SessionWorkflowClient } from "@opengeni/core";
import {
  createDb,
  createOrganizationApiKey,
  createScheduledTaskRun,
  createSession,
  createWorkspace,
  engageSitePlatformBrake,
  enqueueAppSyncRun,
  ensureExternalIdentity,
  finishAppServerRun,
  getAppServerManifest,
  liftSitePlatformBrake,
  listScheduledTaskRuns,
  addAppServerRunOutboundBytes,
  readSitePlatformUsage,
  readSitePlatformTotals,
  startAppServerRun,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createApp, type AppDependencies } from "../src/app";
import {
  AppServerError,
  appServerActingSubject,
  type AppServerDeps,
} from "../src/app-server/context";
import { appServerRuns } from "../src/app-server/run-history";
import {
  resetAppServerInlineCode,
  runAppServer,
  runAppServerAs,
  testAppServer,
} from "../src/app-server/run";
import { drainAppSyncRuns } from "../src/app-sync/run";
import {
  resetSitePlatformBrakeCache,
  settleSitePlatformCharges,
  sitePlatformBillableMicros,
  sitePlatformEstimateMicros,
  type SitePlatformDeps,
} from "../src/site-publishing/platform-usage";
import { signSiteGatewayRequest } from "../src/site-publishing/gateway-signature";
import { liveMemberGrant } from "../src/site-tool-data";
import type { SiteToolAccountInventory } from "../src/site-tool-routing";

// App server code against PostgreSQL as the restricted application role:
// publish with a server upload, run from a member's page through a fake
// gateway that calls back over the signed host route, tool calls routed to
// the workspace's shared account only, runs and status for managers.
let shared: SharedTestDatabase;
let db: DbClient;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("app-server");
  if (!acquired) throw new Error("App server code tests require real PostgreSQL");
  shared = acquired;
  db = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await db?.close();
  await shared?.release();
});

const SECRET = "app-server-gateway-secret-0123456789abcdef";
const ORIGIN = "https://internal.sites.test";
const DOMAIN = "sites.example.test";
const VAULT_REFERENCE = ["{", "{", "secret", ":Shared/Linear/token}}"].join("");
const noop = async () => undefined;
const managerPermissions = [
  "workspace:read",
  "sessions:read",
  "sessions:create",
  "artifacts:read",
  "artifacts:publish",
] as const;
const viewerPermissions = ["workspace:read", "sessions:read", "artifacts:read"] as const;

function memoryObjectStorage() {
  const objects = new Map<string, Uint8Array>();
  const storage = {
    maxSinglePutSizeBytes: 5_000_000_000,
    headObject: async (key: string) => {
      const bytes = objects.get(key);
      return bytes ? { ContentLength: bytes.length, VersionToken: "v" } : null;
    },
    getObjectRange: async (input: { key: string; start: number; endInclusive: number }) => {
      const bytes = objects.get(input.key);
      return bytes
        ? { bytes: bytes.slice(input.start, input.endInclusive + 1), versionToken: "v" }
        : null;
    },
    putObject: async (input: { key: string; body: Uint8Array }) => {
      objects.set(input.key, input.body.slice());
    },
    putObjectStreamIfAbsent: async (input: { key: string; chunks: AsyncIterable<Uint8Array> }) => {
      if (objects.has(input.key)) return false;
      const parts: Uint8Array[] = [];
      for await (const part of input.chunks) parts.push(part);
      objects.set(input.key, Buffer.concat(parts));
      return true;
    },
    getObjectBytes: async (key: string) => {
      const bytes = objects.get(key);
      return bytes ? { bytes, contentType: "application/octet-stream" } : null;
    },
    createGetUrl: async (input: { key: string }) => ({
      url: `https://storage.example.test/${input.key}`,
      expiresAt: new Date(Date.now() + 60_000),
    }),
    createPutUrl: async (input: { key: string }) => ({
      url: `https://storage.example.test/${input.key}`,
      expiresAt: new Date(Date.now() + 60_000),
      requiredHeaders: {},
    }),
    deleteObject: async (key: string) => {
      objects.delete(key);
    },
  };
  return {
    storage: storage as unknown as ObjectStorageDependency,
    put: (url: string, body: string) =>
      objects.set(new URL(url).pathname.slice(1), new TextEncoder().encode(body)),
  };
}

type Who = { subjectId: string; headers: Record<string, string> };
type ToolCall = { serverId: string; toolName: string; subjectId: string; args: unknown };
type HostReply = { status: number; json: any };

/** What the fake gateway's isolate does with a request: calls back through HOST. */
type Isolate = (
  request: AppServerGatewayRunRequest,
  host: (op: string, input: Record<string, unknown>) => Promise<HostReply>,
) => Promise<Partial<AppServerGatewayRunResult>>;

async function fixture(overrides: Parameters<typeof testSettings>[0] = {}) {
  const [account] =
    await shared.admin`insert into managed_accounts (name) values ('App server fixture') returning id`;
  const accountId = String(account!.id);
  const workspace = await createWorkspace(db.db, { accountId, name: "Team workspace" });
  const token = crypto.randomUUID();
  await createOrganizationApiKey(db.db, {
    accountId,
    name: "Service fixture",
    prefix: "test",
    keyHash: createHash("sha256").update(token).digest("hex"),
    permissions: [
      "workspace:read",
      "workspace:admin",
      "members:manage",
      "sessions:read",
      "sessions:create",
      "artifacts:read",
      "artifacts:publish",
      "account:admin",
    ],
  });
  const settings = testSettings({
    productAccessMode: "configured",
    sandboxBackend: "none",
    sitesServerCodeEnabled: true,
    sitesGatewayInternalOrigin: ORIGIN,
    sitesGatewaySecret: SECRET,
    sitesDomain: DOMAIN,
    ...overrides,
  });
  const memory = memoryObjectStorage();
  const toolCalls: ToolCall[] = [];
  let toolResult: unknown = { issues: [{ identifier: "ENG-1", title: "Shared issue" }] };
  let isolate: Isolate = async () => ({ status: 200 });
  let outbound = async (_url: string, _init: RequestInit) => new Response("ok");
  let inventory: SiteToolAccountInventory | ((grant: AccessGrant) => SiteToolAccountInventory) = {
    canonical: new Map([["linear", { name: "Linear" } as never]]),
    plain: new Set(),
    accounts: [
      { serverId: "linear__owner", canonicalServerId: "linear", shared: false } as never,
      { serverId: "linear__team", canonicalServerId: "linear", shared: true } as never,
    ],
    capabilityServers: new Set(),
  };
  const holder: { app?: ReturnType<typeof createApp> } = {};
  const host = async (
    run: AppServerGatewayRunRequest,
    op: string,
    input: Record<string, unknown>,
    override: { siteId?: string; versionId?: string; token?: string } = {},
  ): Promise<HostReply> => {
    const path = `/v1/site-runtime${appServerHostSuffix(
      override.siteId ?? run.context.appId,
      override.versionId ?? run.context.versionId,
    )}`;
    const body = JSON.stringify({ op, input });
    const signed = signSiteGatewayRequest({
      secret: SECRET,
      method: "POST",
      pathWithQuery: path,
      host: DOMAIN,
      body,
    });
    const response = await holder.app!.request(path, {
      method: "POST",
      headers: {
        ...signed,
        "content-type": "application/json",
        [APP_SERVER_RUN_TOKEN_HEADER]: override.token ?? run.context.token,
      },
      body,
    });
    return { status: response.status, json: (await response.json().catch(() => null)) as any };
  };
  const runs: AppServerGatewayRunRequest[] = [];
  /** Every request the gateway got, as sent (with or without the code). */
  const sent: AppServerGatewayRunRequest[] = [];
  /** Like the real gateway: the code of runs that carried it, by app, version and digest. */
  const heldCode = new Map<string, Record<string, string>>();
  const seams: Partial<AppServerDeps> = {
    appServerGatewayFetch: async (url, init) => {
      expect(url).toStartWith(`${ORIGIN}/_og/internal/app-server/`);
      const request = JSON.parse(String(init.body)) as AppServerGatewayRunRequest;
      sent.push(request);
      const key = `${request.context.appId}:${request.versionId}:${request.digest}`;
      if (request.modules) heldCode.set(key, request.modules);
      const modules = request.modules ?? heldCode.get(key);
      if (!modules)
        return Response.json(
          { error: { code: APP_SERVER_CODE_REQUIRED_CODE, message: "Send the code" } },
          { status: 409 },
        );
      const run = { ...request, modules };
      runs.push(run);
      const result = await isolate(run, (op, input) => host(run, op, input));
      return Response.json({
        status: 200,
        headers: [["content-type", "application/json"]],
        bodyBase64: "",
        logs: "",
        error: null,
        ...result,
      } satisfies AppServerGatewayRunResult);
    },
    appServerOutboundFetch: async (url, init) => await outbound(url, init),
    appServerToolInventory: async (_deps, grant) =>
      typeof inventory === "function" ? inventory(grant) : inventory,
    appServerToolCaller: async (input) => {
      toolCalls.push({
        serverId: input.identity.serverId,
        toolName: input.identity.toolName,
        subjectId: input.grant.subjectId,
        args: input.arguments,
      });
      return toolResult as never;
    },
  };
  const deps = {
    db: db.db,
    bus: new MemoryEventBus(),
    settings,
    objectStorage: memory.storage,
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      requestSessionWorkflowWakeDispatch: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
      syncScheduledTask: noop,
      deleteScheduledTaskSchedule: noop,
      triggerScheduledTask: noop,
    } as unknown as SessionWorkflowClient,
    managedAuth: null,
    ...seams,
  } as unknown as AppDependencies;
  const app = createApp(deps);
  holder.app = app;
  const source = "example:instance";
  const service = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const person = async (permissions: readonly string[]): Promise<Who> => {
    const identity = await ensureExternalIdentity(db.db, {
      accountId,
      source,
      externalId: crypto.randomUUID(),
    });
    const added = await app.request(`/v1/workspaces/${workspace.id}/external-members`, {
      method: "POST",
      headers: service,
      body: JSON.stringify({
        identity: { source, externalId: identity.externalId },
        permissions,
        operationId: crypto.randomUUID(),
      }),
    });
    expect(added.status, await added.clone().text()).toBe(200);
    return {
      subjectId: identity.subjectId,
      headers: {
        ...service,
        "x-opengeni-external-actor": encodeURIComponent(
          JSON.stringify({
            mode: "external",
            identity: { source, externalId: identity.externalId },
          }),
        ),
      },
    };
  };
  const owner = await person(managerPermissions);
  const member = await person(viewerPermissions);
  await shared.admin`insert into session_tenancy_activations (account_id, activation_version, inventory_digest, parity_digest, activated_by)
    values (${accountId}, 1, ${"1".repeat(64)}, ${"2".repeat(64)}, 'app-server-test')`;
  const base = `/v1/workspaces/${workspace.id}/published-artifacts`;
  const request = async (who: Who, method: string, path: string, body?: unknown) => {
    const response = await app.request(`${base}${path}`, {
      method,
      headers: who.headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let json: any = text;
    try {
      json = JSON.parse(text);
    } catch {
      // Not JSON: keep the text.
    }
    return { status: response.status, json };
  };
  const created = await request(owner, "POST", "", {
    title: "Issues",
    html: "<!doctype html><h1>Issues</h1>",
    idempotencyKey: crypto.randomUUID(),
    visibility: "workspace",
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const siteId = String(created.json.artifact.id);
  let currentVersionId = String(created.json.version.id);
  /** Publish a new version through an upload, optionally with server code. */
  const publish = async (server?: unknown, who: Who = owner) => {
    const upload = await app.request(`${base}/uploads`, {
      method: "POST",
      headers: who.headers,
    });
    const uploadJson = (await upload.json().catch(() => null)) as any;
    expect(upload.status, JSON.stringify(uploadJson)).toBe(200);
    memory.put(uploadJson.html.putUrl, `<!doctype html><h1>Issues ${crypto.randomUUID()}</h1>`);
    if (server !== undefined) memory.put(uploadJson.server.putUrl, JSON.stringify(server));
    const published = await request(who, "POST", `/${siteId}/versions`, {
      uploadId: uploadJson.uploadId,
      expectedCurrentVersionId: currentVersionId,
      idempotencyKey: crypto.randomUUID(),
      requestedTools: [{ serverId: "linear", toolName: "list_issues" }],
    });
    if (published.status < 300) currentVersionId = String(published.json.version.id);
    return published;
  };
  /** A request to the published app's host, signed as the gateway signs it. */
  const runtime = async (hostname: string, path: string, body: unknown, visitor: string) => {
    const pathWithQuery = `/v1/site-runtime${path}`;
    const text = JSON.stringify(body);
    const signed = signSiteGatewayRequest({
      secret: SECRET,
      method: "POST",
      pathWithQuery,
      host: hostname,
      body: text,
      visitor,
      clientIp: "198.51.100.7",
    });
    const response = await app.request(pathWithQuery, {
      method: "POST",
      headers: { ...signed, "content-type": "application/json" },
      body: text,
    });
    return { status: response.status, json: (await response.json().catch(() => null)) as any };
  };
  return {
    app,
    base,
    scope: { accountId, workspaceId: workspace.id },
    /** Someone signed in to the same organization who isn't a workspace member. */
    outsider: async () =>
      (await ensureExternalIdentity(db.db, { accountId, source, externalId: crypto.randomUUID() }))
        .subjectId,
    runtime,
    owner,
    member,
    /** The organization key used directly: a manager without a person. */
    key: { subjectId: "", headers: service } as Who,
    siteId,
    request,
    publish,
    runs,
    sent,
    /** The gateway forgets every version's code (a new or evicted isolate). */
    forgetCode: () => heldCode.clear(),
    toolCalls,
    host,
    versionId: () => currentVersionId,
    setIsolate: (next: Isolate) => {
      isolate = next;
    },
    setToolResult: (next: unknown) => {
      toolResult = next;
    },
    setOutbound: (next: typeof outbound) => {
      outbound = next;
    },
    deps: deps as unknown as AppServerDeps,
    person,
    setInventory: (
      next: SiteToolAccountInventory | ((grant: AccessGrant) => SiteToolAccountInventory),
    ) => {
      inventory = next;
    },
    removeMember: async (who: Who) => {
      const removed = await app.request(
        `/v1/workspaces/${workspace.id}/members/${encodeURIComponent(who.subjectId)}`,
        { method: "DELETE", headers: service },
      );
      expect(removed.status, await removed.clone().text()).toBeLessThan(300);
    },
  };
}

const PLAIN_CODE = {
  main: "index.js",
  files: [
    {
      path: "index.js",
      content: 'export default { async fetch() { return Response.json({ hello: "world" }); } };',
    },
  ],
};

const SERVER_CODE = {
  main: "index.js",
  tools: ["linear/list_issues"],
  files: [
    {
      path: "index.js",
      content:
        'export default { async fetch(request, env) { return Response.json(await env.tools.call("linear/list_issues", {})); } };',
    },
  ],
};

test("a member without their own connection gets shared-account data from the app's server code", async () => {
  const f = await fixture();
  // Without code there is nothing to run.
  const none = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/issues" });
  expect(none.status).toBe(404);

  const published = await f.publish(SERVER_CODE);
  expect(published.status, JSON.stringify(published.json)).toBe(200);

  f.setIsolate(async (run, host) => {
    const called = await host("tools.call", { tool: "linear/list_issues", arguments: {} });
    expect(called.status, JSON.stringify(called.json)).toBe(200);
    expect(Buffer.from(run.modules["index.js"]!, "base64").toString("utf8")).toBe(
      SERVER_CODE.files[0]!.content,
    );
    return {
      bodyBase64: Buffer.from(JSON.stringify(called.json.result)).toString("base64"),
      logs: "listed\n",
    };
  });
  const ran = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/issues" });
  expect(ran.status, JSON.stringify(ran.json)).toBe(200);
  expect(JSON.parse(ran.json.body)).toEqual({
    issues: [{ identifier: "ENG-1", title: "Shared issue" }],
  });
  // The member's identity reaches the code; the call ran on the shared account
  // as the app's own principal, never the member's, the publisher's or a
  // personal account.
  const run = f.runs.at(-1)!;
  expect(run.context).not.toHaveProperty("syncRunId");
  expect(run.context.viewer).toMatchObject({ id: `user:${f.member.subjectId}`, kind: "member" });
  expect(f.toolCalls).toEqual([
    {
      serverId: "linear__team",
      toolName: "list_issues",
      subjectId: `server:${f.siteId}`,
      args: {},
    },
  ]);

  // Managers see the run; the member can't.
  const runs = await f.request(f.owner, "GET", `/${f.siteId}/server/runs`);
  expect(runs.status, JSON.stringify(runs.json)).toBe(200);
  expect(runs.json.runs[0]).toMatchObject({
    status: "ok",
    target: "GET /issues",
    logs: "listed\n",
    viewerSubjectId: `user:${f.member.subjectId}`,
  });
  expect((await f.request(f.member, "GET", `/${f.siteId}/server/runs`)).status).toBe(403);

  // A publish without a server upload keeps the code.
  expect((await f.publish()).status).toBe(200);
  const status = await f.request(f.owner, "GET", `/${f.siteId}/server/status`);
  expect(status.json).toMatchObject({
    hasCode: true,
    available: true,
    runsToday: 1,
    lastRunFailed: false,
    paused: null,
    tools: ["linear/list_issues"],
  });
});

test("what a run writes keeps the limit of the credential that started it", async () => {
  const f = await fixture();
  const signedIn = (await liveMemberGrant(f.deps, f.scope, f.owner.subjectId))!;
  const limited = { ...signedIn, metadata: { limitedCredential: true } };
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  const defined = await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared",
  });
  expect(defined.status, JSON.stringify(defined.json)).toBe(201);
  await shared.admin`insert into workspace_webhooks (account_id, workspace_id, url, secret_encrypted, event_types)
    values (${f.scope.accountId}, ${f.scope.workspaceId}, 'https://example.test', 'sealed', array['app.record.added'])`;
  let key = "";
  f.setIsolate(async (_run, host) => {
    const wrote = await host("data.write", {
      operations: [{ op: "put", collection: "orders", key, data: { id: key } }],
    });
    expect(wrote.status, JSON.stringify(wrote.json)).toBe(200);
    return {};
  });
  const marks: Array<boolean | null> = [];
  for (const grant of [signedIn, limited, signedIn]) {
    key = crypto.randomUUID();
    await runAppServerAs(f.deps, grant, f.siteId, { path: "/" });
    const [fact] = await shared.admin<{ limited_credential: boolean | null }[]>`
      select limited_credential from workspace_activity_events
      where workspace_id = ${f.scope.workspaceId} and data->>'recordKey' = ${key}`;
    marks.push(fact!.limited_credential);
  }
  expect(marks).toEqual([null, true, null]);
});

test("tool calls return the tool's value; older code and raw: true get the MCP result", async () => {
  const f = await fixture();
  const issues = { issues: [{ identifier: "ENG-2", title: "Shared issue" }] };
  f.setToolResult({
    content: [{ type: "text", text: JSON.stringify(issues) }],
    structuredContent: issues,
  });
  const call = { tool: "linear/list_issues", arguments: {} };
  const callAs = async (input: Record<string, unknown>) => {
    let reply: HostReply | undefined;
    f.setIsolate(async (_run, host) => {
      reply = await host("tools.call", input);
      return { status: 204 };
    });
    const ran = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/issues" });
    expect(ran.status, JSON.stringify(ran.json)).toBe(200);
    return reply!;
  };

  // New uploads read values; raw: true asks for the MCP result.
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  expect((await callAs(call)).json.result).toEqual(issues);
  expect((await callAs({ ...call, raw: true })).json.result).toMatchObject({
    structuredContent: issues,
  });

  // A tool error reaches the code as tool_error, with the tool's message.
  f.setToolResult({ isError: true, content: [{ type: "text", text: "Team not found" }] });
  const failed = await callAs(call);
  expect(failed.status).toBe(502);
  expect(failed.json.error.message).toBe("Team not found");
  expect(failed.json.error.details.reason).toBe("tool_error");
  f.setToolResult({
    content: [{ type: "text", text: JSON.stringify(issues) }],
    structuredContent: issues,
  });

  // A bundle can keep reading the MCP result.
  expect((await f.publish({ ...SERVER_CODE, toolResults: "raw" })).status).toBe(200);
  expect((await callAs(call)).json.result).toMatchObject({ structuredContent: issues });

  // A version stored before the field existed reads the MCP result.
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  // Version history is immutable; only a replica-role session can rewrite it.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      update workspace_artifact_versions
      set server_manifest = server_manifest - 'toolResults'
      where id = ${f.versionId()}`;
  });
  expect((await callAs(call)).json.result).toMatchObject({ structuredContent: issues });
});

test("without a shared account the tool call fails instead of using anyone's own connection", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  f.setInventory({
    canonical: new Map([["linear", { name: "Linear" } as never]]),
    plain: new Set(),
    accounts: [{ serverId: "linear__owner", canonicalServerId: "linear", shared: false } as never],
    capabilityServers: new Set(),
  });
  let refused: HostReply | undefined;
  f.setIsolate(async (_run, host) => {
    refused = await host("tools.call", { tool: "linear/list_issues", arguments: {} });
    return { status: 500, error: "no data" };
  });
  const ran = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/issues" });
  expect(ran.status).toBe(200);
  expect(ran.json.status).toBe(500);
  expect(refused?.status).toBe(403);
  expect(refused?.json.error.details.reason).toBe("shared_account_required");
  expect(f.toolCalls).toEqual([]);
  const status = await f.request(f.owner, "GET", `/${f.siteId}/server/status`);
  expect(status.json).toMatchObject({
    errorsToday: 1,
    lastRunFailed: true,
    lastError: { message: "no data" },
  });
});

test("a run's token works only for its own app, its current version and while it runs", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  const other = await fixture();
  expect((await other.publish(SERVER_CODE)).status).toBe(200);
  const defined = await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/mine`, {
    accessMode: "per_viewer",
  });
  expect(defined.status, JSON.stringify(defined.json)).toBe(201);
  const call = { tool: "linear/list_issues", arguments: {} };
  const seen: Record<string, HostReply> = {};
  let captured: AppServerGatewayRunRequest | undefined;
  f.setIsolate(async (run) => {
    captured = run;
    // Another app's path with this run's token.
    seen.crossApp = await f.host(run, "tools.call", call, {
      siteId: other.siteId,
      versionId: other.versionId(),
    });
    // A forged token.
    seen.forged = await f.host(run, "tools.call", call, { token: "x.y" });
    // Vault references never ride in tool arguments.
    seen.secretArgs = await f.host(run, "tools.call", {
      tool: "linear/list_issues",
      arguments: { q: VAULT_REFERENCE },
    });
    // Per-viewer data isn't the app's.
    seen.perViewer = await f.host(run, "data.query", { collection: "mine" });
    return {};
  });
  expect((await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" })).status).toBe(
    200,
  );
  expect(seen.crossApp!.status).toBe(403);
  expect(seen.forged!.status).toBe(403);
  expect(seen.secretArgs!.json.error.details?.reason).toBe("secret_in_arguments");
  expect(seen.perViewer!.json.error.details?.reason).toBe("collection_per_viewer");
  // Once the run has ended, its token is spent.
  const ended = await f.host(captured!, "tools.call", call);
  expect(ended.status).toBe(403);
  expect(ended.json.error.details?.reason).toBe("run_ended");
  expect(f.toolCalls).toEqual([]);
});

test("the API counts a run's calls back and stops them at the limit or a new version", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  const statuses: number[] = [];
  let reason: unknown;
  f.setIsolate(async (_run, host) => {
    // Whatever the code does in its isolate, the API counts each call.
    for (let index = 0; index < 52; index += 1) {
      const reply = await host("data.query", { collection: "none" });
      statuses.push(reply.status);
      if (reply.status === 429) {
        reason = reply.json.error.details?.reason;
        break;
      }
    }
    return {};
  });
  expect((await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" })).status).toBe(
    200,
  );
  expect(statuses.length).toBe(51);
  expect(reason).toBe("host_call_limit");

  let stale: HostReply | undefined;
  f.setIsolate(async (_run, host) => {
    // A new version is published while this run is live: its calls stop.
    expect((await f.publish()).status).toBe(200);
    stale = await host("tools.call", { tool: "linear/list_issues", arguments: {} });
    return {};
  });
  await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" });
  expect(stale?.status).toBe(409);
  expect(f.toolCalls).toEqual([]);
});

test("a data error reaches the code with its reason instead of a server error", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  const defined = await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/notes`, {
    accessMode: "shared",
  });
  expect(defined.status, JSON.stringify(defined.json)).toBe(201);
  let reply: HostReply | undefined;
  f.setIsolate(async (_run, host) => {
    reply = await host("data.write", {
      operations: [
        { op: "put", collection: "notes", key: "a", data: { text: "x" }, expectedVersion: 7 },
      ],
    });
    return {};
  });
  await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" });
  expect(reply!.status, JSON.stringify(reply!.json)).toBeLessThan(500);
  expect(reply!.status).toBeGreaterThanOrEqual(400);
  expect(typeof reply!.json.error.details?.reason).toBe("string");
});

test("guests together get only part of an app's runs, so members keep theirs", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  const limits = { perApp: 4, perViewer: 4, perGuests: 2 };
  const start = (viewerSubjectId: string) =>
    startAppServerRun(
      db.db,
      f.scope,
      {
        id: crypto.randomUUID(),
        siteId: f.siteId,
        versionId: f.versionId(),
        trigger: "request",
        target: "GET /",
        viewerSubjectId,
      },
      limits,
    );
  expect(await start("guest:a")).toBe("started");
  expect(await start("guest:b")).toBe("started");
  expect(await start("guest:c")).toBe("guest_limit");
  expect(await start(f.member.subjectId)).toBe("started");
  expect(await start(f.member.subjectId)).toBe("started");
  expect(await start(f.member.subjectId)).toBe("app_limit");
});

test("code that isn't granted yet pauses once the publisher can no longer manage the app", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  await f.removeMember(f.owner);
  const before = f.runs.length;
  // The run stops before the code starts, and the failure is recorded.
  const refused = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" });
  expect(refused.status).toBe(403);
  expect(refused.json.error.details?.reason).toBe("deployer_cannot_manage");
  expect(f.runs.length).toBe(before);
  expect(f.toolCalls).toEqual([]);
});

test("granted code keeps running after the person who granted it leaves", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  f.setIsolate(async (_run, host) => {
    const called = await host("tools.call", { tool: "linear/list_issues", arguments: {} });
    return { bodyBase64: Buffer.from(JSON.stringify(called.json)).toString("base64") };
  });
  // The first run grants the version's code to the app's principal.
  const first = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" });
  expect(first.status, JSON.stringify(first.json)).toBe(200);
  const grants = await shared.admin<{ granted_by_subject_id: string }[]>`
    select granted_by_subject_id from app_server_grants where site_id = ${f.siteId}`;
  expect(grants.map((row) => row.granted_by_subject_id)).toEqual([f.owner.subjectId]);

  // The publisher leaves: a staff change doesn't pause the app.
  await f.removeMember(f.owner);
  const after = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" });
  expect(after.status, JSON.stringify(after.json)).toBe(200);
  expect(f.toolCalls.at(-1)).toMatchObject({
    serverId: "linear__team",
    subjectId: `server:${f.siteId}`,
  });
  // Status reads the same grant and reports nothing paused.
  const admin = await f.person(managerPermissions);
  const status = await f.request(admin, "GET", `/${f.siteId}/server/status`);
  expect(status.status, JSON.stringify(status.json)).toBe(200);
  expect(status.json.paused).toBeNull();
});

test("a rollback to code granted on this app runs on its grant; changed code needs its own", async () => {
  const f = await fixture();
  f.setIsolate(async (_run, host) => {
    const called = await host("tools.call", { tool: "linear/list_issues", arguments: {} });
    return { bodyBase64: Buffer.from(JSON.stringify(called.json)).toString("base64") };
  });
  const grants = async () =>
    await shared.admin<{ granted_by_subject_id: string }[]>`
      select granted_by_subject_id from app_server_grants where site_id = ${f.siteId}`;
  const run = async () => await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" });

  // The owner publishes the code, and its first run grants it.
  const granted = await f.publish(SERVER_CODE);
  expect(granted.status, JSON.stringify(granted.json)).toBe(200);
  const grantedVersion = String(granted.json.version.id);
  expect((await run()).status).toBe(200);
  expect((await grants()).map((row) => row.granted_by_subject_id)).toEqual([f.owner.subjectId]);

  // Another manager publishes changed code and leaves before it is granted:
  // the changed code has no grant and its deployer can't give one.
  const editor = await f.person(managerPermissions);
  const changed = await f.publish(
    {
      ...SERVER_CODE,
      files: [{ ...SERVER_CODE.files[0]!, content: `${SERVER_CODE.files[0]!.content}\n// v2` }],
    },
    editor,
  );
  expect(changed.status, JSON.stringify(changed.json)).toBe(200);
  await f.removeMember(editor);
  const paused = await run();
  expect(paused.status).toBe(403);
  expect(paused.json.error.details?.reason).toBe("deployer_cannot_manage");
  expect(await grants()).toHaveLength(1);

  // A third manager rolls back to the granted code and leaves too: the
  // code runs on the grant it already has, and nothing new is granted.
  const restorer = await f.person(managerPermissions);
  const rolledBack = await f.request(restorer, "POST", `/${f.siteId}/rollback`, {
    versionId: grantedVersion,
    expectedCurrentVersionId: String(changed.json.version.id),
    reason: "Back to the code that worked",
    idempotencyKey: crypto.randomUUID(),
  });
  expect(rolledBack.status, JSON.stringify(rolledBack.json)).toBe(200);
  await f.removeMember(restorer);
  const restored = await run();
  expect(restored.status, JSON.stringify(restored.json)).toBe(200);
  expect(f.toolCalls.at(-1)).toMatchObject({ subjectId: `server:${f.siteId}` });
  expect((await grants()).map((row) => row.granted_by_subject_id)).toEqual([f.owner.subjectId]);
});

test("a personal account route the publisher declared runs on its connector's shared account", async () => {
  const f = await fixture();
  // The publisher declares their own account route, as their chats list it.
  const personal = {
    ...SERVER_CODE,
    tools: ["linear__owner/list_issues"],
    files: [
      {
        path: "index.js",
        content:
          'export default { async fetch(request, env) { return Response.json(await env.tools.call("linear__owner/list_issues", {})); } };',
      },
    ],
  };
  expect((await f.publish(personal)).status).toBe(200);
  // The app's principal sees only shared accounts; people see their own too.
  f.setInventory((grant) => ({
    canonical: new Map([["linear", { name: "Linear" } as never]]),
    plain: new Set(),
    accounts: [
      ...(grant.principalKind === "service"
        ? []
        : [{ serverId: "linear__owner", canonicalServerId: "linear", shared: false } as never]),
      { serverId: "linear__team", canonicalServerId: "linear", shared: true } as never,
    ],
    capabilityServers: new Set(),
  }));
  f.setIsolate(async (_run, host) => {
    const called = await host("tools.call", { tool: "linear__owner/list_issues", arguments: {} });
    expect(called.status, JSON.stringify(called.json)).toBe(200);
    return { bodyBase64: Buffer.from("{}").toString("base64") };
  });
  const ran = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" });
  expect(ran.status, JSON.stringify(ran.json)).toBe(200);
  expect(f.toolCalls.at(-1)).toMatchObject({
    serverId: "linear__team",
    subjectId: `server:${f.siteId}`,
  });
  const [grant] = await shared.admin<{ tool_connectors: Record<string, string> }[]>`
    select tool_connectors from app_server_grants where site_id = ${f.siteId}`;
  expect(grant!.tool_connectors).toEqual({ linear__owner: "linear" });
});

type AgentTurn = { sessionId: string; turnId: string; attemptId: string };

/**
 * A running agent turn in the owner's Only me chat, started by `subjectId`
 * (a person) or by a service (a schedule, a key).
 */
async function agentTurn(
  f: Awaited<ReturnType<typeof fixture>>,
  kind: "subject" | "service",
  subjectId: string,
): Promise<AgentTurn> {
  const session = await createSession(db.db, {
    ...f.scope,
    initialMessage: "Load the issues on the server",
    resources: [],
    tools: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId: f.owner.subjectId },
    subjectId: f.owner.subjectId,
    visibility: "user_private",
  });
  const [turn] = await shared.admin<{ id: string }[]>`
    insert into session_turns (
      account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
      status, position, prompt, model, reasoning_effort, sandbox_backend,
      execution_generation, initiator_kind, initiator_subject_id, initiator_context
    ) values (
      ${f.scope.accountId}, ${f.scope.workspaceId}, ${session.id}, gen_random_uuid(),
      ${`app-server-wf-${crypto.randomUUID()}`}, 'running', 0, 'Publish', 'test-model',
      'medium', 'none', 1, ${kind}, ${subjectId}, '{"accepted":true}'::jsonb
    ) returning id`;
  const attemptId = crypto.randomUUID();
  await shared.admin.begin(async (tx) => {
    await tx`update sessions set active_turn_id = ${turn!.id} where id = ${session.id}`;
    await tx`update session_turns set active_attempt_id = ${attemptId} where id = ${turn!.id}`;
    await tx`insert into session_turn_attempts (
      id, account_id, workspace_id, session_id, turn_id, execution_generation,
      state, temporal_workflow_id, temporal_workflow_run_id, temporal_activity_id,
      verified_control_revision, mcp_approval_policies
    ) values (
      ${attemptId}, ${f.scope.accountId}, ${f.scope.workspaceId}, ${session.id}, ${turn!.id},
      1, 'running', 'app-server-wf', ${`run-${attemptId}`}, ${`activity-${attemptId}`}, 0,
      '{}'::jsonb
    )`;
  });
  return { sessionId: session.id, turnId: turn!.id, attemptId };
}

test("code an agent published runs on the authority of the person it acted for", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  // An agent publishes with its worker's service subject and its turn, here
  // in the person's Only me chat, so the turn is private to them.
  const turnBy = (kind: "subject" | "service", subjectId: string) => agentTurn(f, kind, subjectId);
  const publishedBy = async (source: { sessionId: string; turnId: string; attemptId: string }) => {
    await shared.admin`
      insert into workspace_artifact_events (
        account_id, workspace_id, artifact_id, type, from_version_id, to_version_id,
        operation_key, actor_subject_id, reason, source_session_id, source_turn_id,
        source_attempt_id, source_execution_generation, created_at
      ) values (
        ${f.scope.accountId}, ${f.scope.workspaceId}, ${f.siteId}, 'published', null,
        ${f.versionId()}, ${`agent:${crypto.randomUUID()}`}, 'worker:first-party-mcp',
        'Published', ${source.sessionId}, ${source.turnId}, ${source.attemptId}, 1,
        now() + interval '1 second'
      )`;
  };
  f.setIsolate(async (_run, host) => {
    const called = await host("tools.call", { tool: "linear/list_issues", arguments: {} });
    return { bodyBase64: Buffer.from(JSON.stringify(called.json)).toString("base64") };
  });

  await publishedBy(await turnBy("subject", f.owner.subjectId));
  const ran = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/issues" });
  expect(ran.status, JSON.stringify(ran.json)).toBe(200);
  // The person the agent acted for granted the code; the call ran as the app.
  const grants = await shared.admin<{ granted_by_subject_id: string }[]>`
    select granted_by_subject_id from app_server_grants where site_id = ${f.siteId}`;
  expect(grants.map((row) => row.granted_by_subject_id)).toEqual([f.owner.subjectId]);
  expect(f.toolCalls.at(-1)?.subjectId).toBe(`server:${f.siteId}`);

  // New code made current by a turn without a person (a schedule, a key)
  // leaves only the service subject, which never manages the app: that
  // code can't be granted, so it stays paused.
  const changed = {
    ...SERVER_CODE,
    files: [{ path: "index.js", content: `${SERVER_CODE.files[0]!.content}\n// changed` }],
  };
  expect((await f.publish(changed)).status).toBe(200);
  await publishedBy(await turnBy("service", "api_key:fixture"));
  const refused = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/issues" });
  expect(refused.status).toBe(403);
  expect(refused.json.error.details?.reason).toBe("deployer_cannot_manage");
});

test("an agent tries the code and reads its runs as the person whose turn it is", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  f.setIsolate(async (_run, host) => {
    const called = await host("tools.call", { tool: "linear/list_issues", arguments: {} });
    return {
      logs: "listed shared issues\n",
      bodyBase64: Buffer.from(JSON.stringify(called.json)).toString("base64"),
    };
  });
  const owner = await liveMemberGrant(f.deps, f.scope, f.owner.subjectId);
  // An agent's grant carries its worker's subject, which is never a member.
  const agentGrant = (turn: AgentTurn) =>
    ({
      ...owner!,
      principalKind: "agent_attempt",
      subjectId: "worker:first-party-mcp",
      metadata: { ...turn, executionGeneration: 1 },
    }) as AccessGrant;
  const turn = await agentTurn(f, "subject", f.owner.subjectId);
  expect(await appServerActingSubject(f.deps, agentGrant(turn))).toBe(f.owner.subjectId);
  const ran = await testAppServer(f.deps, agentGrant(turn), f.siteId, { path: "/issues" });
  expect(ran.status, ran.body).toBe(200);
  expect(f.toolCalls.at(-1)?.serverId).toBe("linear__team");
  expect(f.runs.at(-1)?.context.viewer?.id).toBe(`user:${f.owner.subjectId}`);
  const runs = await appServerRuns(f.deps, agentGrant(turn), f.siteId, {});
  expect(runs.runs[0]?.logs).toContain("listed shared issues");

  // A turn without a person has no one to run as: refused, and its output isn't shown.
  const personless = await agentTurn(f, "service", "api_key:fixture");
  expect(await appServerActingSubject(f.deps, agentGrant(personless))).toBeNull();
  const refused = await testAppServer(f.deps, agentGrant(personless), f.siteId, {
    path: "/issues",
  }).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(AppServerError);
  const hidden = await appServerRuns(f.deps, agentGrant(personless), f.siteId, {}).catch(
    (error: unknown) => error,
  );
  expect(JSON.stringify(hidden)).not.toContain("listed shared issues");
});

test("publishing refuses a tool name that isn't a tool here and names the id to use", async () => {
  const f = await fixture();
  const route = `account-${"3f9a5c".padEnd(64, "0")}`;
  f.setInventory({
    canonical: new Map([["linear", { name: "Linear" } as never]]),
    plain: new Set(),
    accounts: [
      { serverId: route, canonicalServerId: "linear", shared: true, connector: "Linear" } as never,
    ],
    capabilityServers: new Set(),
  });
  // The model-facing name of the shared account's tools, not its identity.
  const refused = await f.publish({ ...SERVER_CODE, tools: ["linear_3f9a5c/list_issues"] });
  expect(refused.status, JSON.stringify(refused.json)).toBe(422);
  expect(JSON.stringify(refused.json)).toContain(`use ${route}/list_issues`);
  // The identity, or the connector, publishes.
  expect((await f.publish({ ...SERVER_CODE, tools: [`${route}/list_issues`] })).status).toBe(200);
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  // An account route the publisher can't see may be shared with others: runs decide.
  const unseen = `account-${"b".repeat(64)}/list_issues`;
  expect((await f.publish({ ...SERVER_CODE, tools: [unseen] })).status).toBe(200);
});

test("an upload of no files removes the code", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  expect((await f.publish({ files: [] })).status).toBe(200);
  const status = await f.request(f.owner, "GET", `/${f.siteId}/server/status`);
  expect(status.json.hasCode).toBe(false);
});

test("a public visitor is refused code that uses tools, and reaches code that doesn't", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  const published = await f.app.request(`${f.base}/${f.siteId}/publication`, {
    method: "PUT",
    headers: f.owner.headers,
    body: JSON.stringify({ access: "public" }),
  });
  expect(published.status, await published.clone().text()).toBe(201);
  const hostname = String(((await published.json()) as { hostname: string }).hostname);
  f.setIsolate(async () => ({ bodyBase64: Buffer.from("{}").toString("base64") }));
  const visitor = randomBytes(18).toString("base64url");
  const before = f.runs.length;
  const refused = await f.runtime(
    hostname,
    "/published-artifacts/current/server",
    { path: "/issues" },
    visitor,
  );
  expect(refused.status, JSON.stringify(refused.json)).toBe(403);
  expect(refused.json.error.details?.reason).toBe("not_permitted");
  expect(f.runs.length).toBe(before);
  expect(f.toolCalls).toEqual([]);

  // Code without tools or secrets keeps the app's usual access.
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  const ran = await f.runtime(
    hostname,
    "/published-artifacts/current/server",
    { path: "/hello" },
    visitor,
  );
  expect(ran.status, JSON.stringify(ran.json)).toBe(200);
  expect(f.runs.at(-1)!.context.viewer).toMatchObject({ kind: "guest", email: null });
  expect(f.runs.at(-1)!.context.viewer!.id).toStartWith("guest:");
});

test("a signed-in person outside the workspace is refused, whatever kind they claim", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  const outsider = await f.outsider();
  for (const kind of ["member", "invited", "user"] as const) {
    const refused = await runAppServer(f.deps, {
      scope: f.scope,
      siteId: f.siteId,
      viewer: { id: `user:${outsider}`, email: null, name: null, kind },
      trigger: "request",
      request: { path: "/issues" },
    }).catch((error: AppServerError) => error);
    expect(refused).toBeInstanceOf(AppServerError);
    expect((refused as AppServerError).details.reason).toBe("not_permitted");
  }
  // A member who has left is an outsider too.
  await f.removeMember(f.member);
  const left = await runAppServer(f.deps, {
    scope: f.scope,
    siteId: f.siteId,
    viewer: { id: `user:${f.member.subjectId}`, email: null, name: null, kind: "member" },
    trigger: "request",
    request: { path: "/issues" },
  }).catch((error: AppServerError) => error);
  expect((left as AppServerError).details?.reason).toBe("not_permitted");
  expect(f.runs).toEqual([]);
  expect(f.toolCalls).toEqual([]);
});

test("a member who can't use the shared connection themselves is refused the tool call", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  const teamLinear = {
    canonical: new Map([["linear", { name: "Linear" } as never]]),
    plain: new Set<string>(),
    accounts: [{ serverId: "linear__team", canonicalServerId: "linear", shared: true } as never],
    capabilityServers: new Set<string>(),
  };
  // The publisher reaches the shared account; this member doesn't.
  f.setInventory((grant) =>
    grant.subjectId === f.member.subjectId ? { ...teamLinear, accounts: [] } : teamLinear,
  );
  let refused: HostReply | undefined;
  f.setIsolate(async (_run, host) => {
    refused = await host("tools.call", { tool: "linear/list_issues", arguments: {} });
    return {};
  });
  await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/issues" });
  expect(refused?.status).toBe(403);
  expect(refused?.json.error.details.reason).toBe("not_permitted");
  expect(f.toolCalls).toEqual([]);
});

test("only a workspace admin publishes code that calls tools and lists outside hosts", async () => {
  const f = await fixture();
  // Tools plus outside hosts could send tool data out: only an admin may publish that.
  const refused = await f.publish({ ...SERVER_CODE, egress: ["api.example.com"] });
  expect(refused.status, JSON.stringify(refused.json)).toBe(422);
  expect(JSON.stringify(refused.json)).toContain("outside hosts");
  expect((await f.publish({ ...SERVER_CODE, egress: [] })).status).toBe(200);
});

test("a manager who can't use the code's tools doesn't see its run logs or errors", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  f.setIsolate(async (_run, host) => {
    const called = await host("tools.call", { tool: "linear/list_issues", arguments: {} });
    return { logs: `got ${JSON.stringify(called.json.result)}\n`, error: "Shared issue failed" };
  });
  await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/issues?team=ENG" });
  const visible = await f.request(f.owner, "GET", `/${f.siteId}/server/runs`);
  expect(visible.json.runs[0].logs).toContain("Shared issue");

  // The same manager, once they can no longer use the shared connection.
  const teamLinear = {
    canonical: new Map([["linear", { name: "Linear" } as never]]),
    plain: new Set<string>(),
    accounts: [{ serverId: "linear__team", canonicalServerId: "linear", shared: true } as never],
    capabilityServers: new Set<string>(),
  };
  f.setInventory((grant) =>
    grant.subjectId === f.owner.subjectId ? { ...teamLinear, accounts: [] } : teamLinear,
  );
  const hidden = await f.request(f.owner, "GET", `/${f.siteId}/server/runs`);
  expect(hidden.status, JSON.stringify(hidden.json)).toBe(200);
  expect(hidden.json.runs[0]).toMatchObject({ logs: "", target: "GET" });
  expect(JSON.stringify(hidden.json)).not.toContain("Shared issue");
  expect(JSON.stringify(hidden.json)).not.toContain("team=ENG");
  const status = await f.request(f.owner, "GET", `/${f.siteId}/server/status`);
  expect(JSON.stringify(status.json)).not.toContain("Shared issue");
});

test("code with tools stores only into members-only collections, its first write making one so, shown only to members who may use its connector", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  const define = (body: Record<string, unknown>) =>
    f.request(f.owner, "PUT", `/${f.siteId}/data/collections/issues`, {
      accessMode: "shared",
      guestAccess: "read",
      ...body,
    });
  const defined = await define({});
  expect(defined.status, JSON.stringify(defined.json)).toBe(201);
  // Never set, so it reads as for everyone the app reaches and none is shown.
  expect(defined.json.collection?.audience ?? defined.json.audience).toBeUndefined();
  // A guest form the code never writes.
  const form = await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/feedback`, {
    accessMode: "shared",
    guestAccess: "append",
  });
  expect(form.status, JSON.stringify(form.json)).toBe(201);
  const published = await f.app.request(`${f.base}/${f.siteId}/publication`, {
    method: "PUT",
    headers: f.owner.headers,
    body: JSON.stringify({ access: "public" }),
  });
  expect(published.status, await published.clone().text()).toBe(201);
  const hostname = String(((await published.json()) as { hostname: string }).hostname);
  let wrote: HostReply | undefined;
  f.setIsolate(async (_run, host) => {
    wrote = await host("data.write", {
      operations: [{ op: "put", collection: "issues", key: "ENG-1", data: { title: "Shared" } }],
    });
    return {};
  });

  // Its first write lands as it did before audiences: marking the
  // collection makes it members-only before the write is stored.
  await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/refresh" });
  expect(wrote?.status, JSON.stringify(wrote?.json)).toBe(200);
  const listed = await f.request(f.owner, "GET", `/${f.siteId}/data`);
  const audienceOf = (name: string) =>
    listed.json.collections.find((c: { name: string }) => c.name === name)?.audience;
  expect(audienceOf("issues")).toBe("members");
  // The guest form it never wrote keeps everyone the app reaches (never set).
  expect(audienceOf("feedback")).toBeUndefined();
  // Stating members again changes nothing.
  expect((await define({ audience: "members" })).status).toBe(200);
  // During a rolling deploy the previous release restricts it by its own mark.
  const marks = await shared.admin<{ target: string; marker: boolean }[]>`
    select target, (connector = 'vault' and route = 'members') as marker
    from site_tool_data_sources where site_id = ${f.siteId} order by 2, 1`;
  expect(marks).toEqual([
    { target: "collection:issues", marker: false },
    { target: "collection:issues", marker: true },
  ]);

  // Whatever the collection's guest access says, a visitor gets nothing.
  const visitor = randomBytes(18).toString("base64url");
  const guest = await f.runtime(
    hostname,
    "/published-artifacts/current/data/query",
    { collection: "issues" },
    visitor,
  );
  expect(guest.status, JSON.stringify(guest.json)).toBe(403);
  expect(JSON.stringify(guest.json)).not.toContain("Shared");
  // Nor through a write, which answers with the stored record.
  const guestWrite = await f.runtime(
    hostname,
    "/published-artifacts/current/data/write",
    { operations: [{ op: "patch", collection: "issues", key: "ENG-1", data: {} }] },
    visitor,
  );
  expect(guestWrite.status, JSON.stringify(guestWrite.json)).toBe(403);
  expect(JSON.stringify(guestWrite.json)).not.toContain("Shared");
  // The guest form still takes a visitor's entry.
  const entry = await f.runtime(
    hostname,
    "/published-artifacts/current/data/write",
    { operations: [{ op: "insert", collection: "feedback", data: { text: "Nice" } }] },
    visitor,
  );
  expect(entry.status, JSON.stringify(entry.json)).toBe(200);

  // The audience is a limit on top of the connector's: a member who
  // reaches the shared account reads it.
  const member = await f.request(f.member, "POST", `/${f.siteId}/data/query`, {
    collection: "issues",
  });
  expect(member.status, JSON.stringify(member.json)).toBe(200);
  expect(member.json.records[0].data).toEqual({ title: "Shared" });

  // A member who can't use the connection is refused.
  const other = await f.person(["workspace:read", "sessions:read", "artifacts:read"]);
  const reachable = {
    canonical: new Map([["linear", { name: "Linear" } as never]]),
    plain: new Set<string>(),
    accounts: [{ serverId: "linear__team", canonicalServerId: "linear", shared: true } as never],
    capabilityServers: new Set<string>(),
  };
  f.setInventory((grant) =>
    grant.subjectId === other.subjectId ? { ...reachable, accounts: [] } : reachable,
  );
  const refused = await f.request(other, "POST", `/${f.siteId}/data/query`, {
    collection: "issues",
  });
  expect(refused.status, JSON.stringify(refused.json)).toBe(403);
  expect(JSON.stringify(refused.json)).toContain("Linear");
  const refusedWrite = await f.request(other, "POST", `/${f.siteId}/data/write`, {
    operations: [{ op: "patch", collection: "issues", key: "ENG-1", data: {} }],
  });
  expect(refusedWrite.status, JSON.stringify(refusedWrite.json)).toBe(403);
  expect(JSON.stringify(refusedWrite.json)).not.toContain("Shared");
  expect(JSON.stringify(refusedWrite.json)).toContain("Linear");

  // It can't be widened while it holds records.
  const widened = await define({ audience: "app" });
  expect(widened.status, JSON.stringify(widened.json)).toBe(409);
  expect(JSON.stringify(widened.json)).toContain("audience_locked");

  // Server code without tools can't hand it to a visitor either.
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  let read: HostReply | undefined;
  f.setIsolate(async (_run, host) => {
    read = await host("data.query", { collection: "issues" });
    return {};
  });
  const ran = await f.runtime(
    hostname,
    "/published-artifacts/current/server",
    { path: "/issues" },
    visitor,
  );
  expect(ran.status, JSON.stringify(ran.json)).toBe(200);
  expect(read?.status).toBe(403);
  expect(read?.json.error.details?.reason).toBe("not_permitted");
});

test("a shared data sync runs the app's own server code on its schedule, as its owner", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  f.setIsolate(async (run, host) => {
    const called = await host("tools.call", { tool: "linear/list_issues", arguments: {} });
    expect(called.status, JSON.stringify(called.json)).toBe(200);
    return {
      bodyBase64: Buffer.from(
        JSON.stringify({ trigger: run.context.trigger, issues: called.json.result.issues }),
      ).toString("base64"),
    };
  });
  const syncOwner = await f.person([
    ...managerPermissions,
    "scheduled_tasks:manage",
    "scheduled_tasks:run",
  ]);
  const defined = await f.request(syncOwner, "PUT", `/${f.siteId}/data/collections/refreshes`, {
    accessMode: "shared_read",
    audience: "app",
  });
  expect(defined.status, JSON.stringify(defined.json)).toBe(201);
  const settings = {
    name: "Refresh",
    collection: "refreshes",
    tool: { serverId: "opengeni", toolName: "app_server_run" },
    arguments: { path: "/refresh", method: "POST" },
    recordsPath: "response",
    key: "runId",
    fields: ["runId", "status", "body"],
    removeMissing: true,
    schedule: { type: "interval", everySeconds: 900 },
  };
  // Only a shared sync of its own app's code.
  const personal = await f.request(syncOwner, "POST", `/${f.siteId}/syncs`, {
    ...settings,
    mode: "personal",
  });
  expect(personal.status, JSON.stringify(personal.json)).toBe(422);
  const otherApp = await f.request(syncOwner, "POST", `/${f.siteId}/syncs`, {
    ...settings,
    arguments: { ...settings.arguments, siteId: crypto.randomUUID() },
  });
  expect(otherApp.status, JSON.stringify(otherApp.json)).toBe(422);
  // One answer per run, and the arguments must be a request the code takes.
  const paged = await f.request(syncOwner, "POST", `/${f.siteId}/syncs`, {
    ...settings,
    paging: { mode: "page", pageArgument: "page" },
  });
  expect(paged.status, JSON.stringify(paged.json)).toBe(422);
  expect(JSON.stringify(paged.json)).toContain("leave out paging");
  for (const bad of [{ method: "POST" }, { path: "/refresh", extra: 1 }]) {
    const refused = await f.request(syncOwner, "POST", `/${f.siteId}/syncs`, {
      ...settings,
      arguments: bad,
    });
    expect(refused.status, JSON.stringify(refused.json)).toBe(422);
    expect(JSON.stringify(refused.json)).toContain("request for the app's server code");
  }
  // The code calls tools, so its answers never go into a collection set for everyone.
  const tooBroad = await f.request(syncOwner, "POST", `/${f.siteId}/syncs`, settings);
  expect(tooBroad.status, JSON.stringify(tooBroad.json)).toBe(422);
  expect(JSON.stringify(tooBroad.json)).toContain("must be for workspace members only");
  const narrowed = await f.request(syncOwner, "PUT", `/${f.siteId}/data/collections/refreshes`, {
    accessMode: "shared_read",
    audience: "members",
  });
  expect(narrowed.status, JSON.stringify(narrowed.json)).toBe(200);
  // Its own app's id is dropped, so an exported sync names no app.
  const created = await f.request(syncOwner, "POST", `/${f.siteId}/syncs`, {
    ...settings,
    arguments: { ...settings.arguments, siteId: f.siteId },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  expect(created.json.arguments).toEqual({ path: "/refresh", method: "POST" });
  const syncId = String(created.json.id);

  // What the worker does for a scheduled fire; no session or agent is involved.
  const fire = async (chainDepth?: number) => {
    const run = await createScheduledTaskRun(db.db, {
      workspaceId: f.scope.workspaceId,
      taskId: syncId,
      triggerType: "scheduled",
      producerKey: `test-fire:${crypto.randomUUID()}`,
    });
    await enqueueAppSyncRun(db.db, {
      ...f.scope,
      taskId: syncId,
      runId: run.id,
      ...(chainDepth ? { chainDepth } : {}),
    });
    // Drain until this run settles (another pass may have claimed it first).
    for (let pass = 0; pass < 20; pass += 1) {
      await drainAppSyncRuns(f.deps, { limit: 50 });
      const found = (await listScheduledTaskRuns(db.db, f.scope.workspaceId, syncId)).find(
        (item) => item.id === run.id,
      );
      if (found && !["queued", "dispatched", "running"].includes(found.status)) return found;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return (await listScheduledTaskRuns(db.db, f.scope.workspaceId, syncId)).find(
      (item) => item.id === run.id,
    );
  };
  const settled = await fire();
  expect(settled, JSON.stringify(settled)).toMatchObject({ status: "succeeded" });
  expect(settled!.syncSummary?.written).toBe(1);

  // The code ran as the app (its own principal on the workspace's shared
  // account) for the sync's owner, recorded as a `sync` run, and its answer
  // is the stored record.
  const run = f.runs.at(-1)!;
  expect(run.context.trigger).toBe("sync");
  expect(run.context.syncRunId).toBe(settled!.id);
  expect(run.context.viewer).toMatchObject({ id: `user:${syncOwner.subjectId}`, kind: "member" });
  expect(run.request).toMatchObject({ method: "POST", path: "/refresh" });
  expect(f.toolCalls.at(-1)).toMatchObject({
    serverId: "linear__team",
    subjectId: `server:${f.siteId}`,
  });
  const runs = await f.request(f.owner, "GET", `/${f.siteId}/server/runs`);
  expect(runs.json.runs[0]).toMatchObject({ trigger: "sync", target: "POST /refresh" });
  const read = await f.request(f.member, "POST", `/${f.siteId}/data/query`, {
    collection: "refreshes",
  });
  expect(read.status, JSON.stringify(read.json)).toBe(200);
  expect(read.json.records).toHaveLength(1);
  expect(read.json.records[0].data).toMatchObject({ runId: run.context.runId, status: 200 });
  expect(JSON.parse(read.json.records[0].data.body)).toEqual({
    trigger: "sync",
    issues: [{ identifier: "ENG-1", title: "Shared issue" }],
  });

  // Stored in a members-only collection, and still held to the code's
  // connector as before audiences: a member who can't use Linear is refused.
  const other = await f.person(viewerPermissions);
  const reachable = {
    canonical: new Map([["linear", { name: "Linear" } as never]]),
    plain: new Set<string>(),
    accounts: [{ serverId: "linear__team", canonicalServerId: "linear", shared: true } as never],
    capabilityServers: new Set<string>(),
  };
  f.setInventory((grant) =>
    grant.subjectId === other.subjectId ? { ...reachable, accounts: [] } : reachable,
  );
  const refused = await f.request(other, "POST", `/${f.siteId}/data/query`, {
    collection: "refreshes",
  });
  expect(refused.status, JSON.stringify(refused.json)).toBe(403);
  // Refused for the code's connector (Linear), so the run's own mark is what refuses it.
  expect(JSON.stringify(refused.json)).toContain("Linear");
  f.setInventory(reachable);

  // The first executor already ran the code when a second executor reclaims
  // its expired lease. Both executions belong to the same logical sync.
  let expire = true;
  const priorAttempts = f.runs.length;
  f.setIsolate(async () => {
    if (expire) {
      expire = false;
      await shared.admin`update app_sync_queue set lease_until = now() - interval '1 second'
        where task_id = ${syncId}`;
      await drainAppSyncRuns(f.deps, { limit: 50 });
    }
    return { bodyBase64: Buffer.from("{}").toString("base64") };
  });
  const reclaimed = await fire();
  expect(reclaimed?.status).toBe("succeeded");
  expect(reclaimed!.id).not.toBe(settled!.id);
  const attempts = f.runs.slice(priorAttempts).map((attempt) => attempt.context);
  expect(attempts.map((attempt) => attempt.syncRunId)).toEqual([reclaimed!.id, reclaimed!.id]);
  const executionIds = attempts.map((attempt) => attempt.runId).sort();
  expect(new Set(executionIds).size).toBe(2);
  const stored = await shared.admin<{ id: string }[]>`select id from app_server_runs
    where site_id = ${f.siteId} and sync_run_id = ${reclaimed!.id} order by id`;
  expect(stored.map((row) => row.id)).toEqual(executionIds);

  // The code's own writes carry the sync run's chain depth, so a sync woken
  // by its own changes stops at the chain limit.
  await shared.admin`insert into workspace_webhooks (account_id, workspace_id, url, secret_encrypted, event_types)
    values (${f.scope.accountId}, ${f.scope.workspaceId}, 'https://example.test', 'sealed', array['app.record.added'])`;
  let marker = 0;
  f.setIsolate(async (_run, host) => {
    const wrote = await host("data.write", {
      operations: [
        { op: "insert", collection: "refreshes", key: `marker-${(marker += 1)}`, data: {} },
      ],
    });
    expect(wrote.status, JSON.stringify(wrote.json)).toBe(200);
    return { bodyBase64: Buffer.from("{}").toString("base64") };
  });
  const codeWriteDepth = async () => {
    const [row] = await shared.admin<{ chain_depth: number }[]>`
      select chain_depth from workspace_activity_events
      where workspace_id = ${f.scope.workspaceId} and type = 'app.record.added'
        and data->>'recordKey' = ${`marker-${marker}`}
      order by created_at desc limit 1`;
    return Number(row?.chain_depth);
  };
  expect(await fire(3)).toMatchObject({ status: "succeeded" });
  expect(await codeWriteDepth()).toBe(3);
  // A scheduled run (depth 1) keeps server code's own hop.
  expect(await fire()).toMatchObject({ status: "succeeded" });
  expect(await codeWriteDepth()).toBe(1);

  // The sync stores the whole body, not the agent's 16,000-character preview.
  const long = "x".repeat(20_000);
  f.setIsolate(async () => ({
    bodyBase64: Buffer.from(JSON.stringify({ long })).toString("base64"),
  }));
  expect(await fire()).toMatchObject({ status: "succeeded" });
  const latest = await f.request(f.member, "POST", `/${f.siteId}/data/query`, {
    collection: "refreshes",
    where: [{ field: "runId", op: "eq", value: f.runs.at(-1)!.context.runId }],
  });
  expect(JSON.parse(latest.json.records[0].data.body)).toEqual({ long });
  // removeMissing keeps only the latest run's answer (and the code's own records).
  const kept = await f.request(f.owner, "POST", `/${f.siteId}/data/query`, {
    collection: "refreshes",
    where: [{ field: "runId", op: "exists", value: true }],
  });
  expect(kept.json.records.map((record: { key: string }) => record.key)).toEqual([
    f.runs.at(-1)!.context.runId,
  ]);

  // Code that fails, or answers 4xx or 5xx, fails the run, and nothing is written.
  // The sync's status names the server run, never the code's error or body,
  // which only managers who are live members read.
  for (const [answer, says] of [
    [{ status: 500, error: "secret detail" }, "failed"],
    [{ status: 502 }, "HTTP 502"],
    [{ status: 404, bodyBase64: Buffer.from("secret detail").toString("base64") }, "HTTP 404"],
  ] as const) {
    f.setIsolate(async () => answer);
    const failed = await fire();
    expect(failed).toMatchObject({ status: "failed" });
    expect(failed!.error).toContain(says);
    expect(failed!.error).toContain(f.runs.at(-1)!.context.runId);
    expect(failed!.error).not.toContain("secret detail");
    expect(failed!.syncSummary?.written ?? 0).toBe(0);
  }

  // A version published while the code ran: nothing from the old one is stored.
  f.setIsolate(async () => {
    expect((await f.publish(SERVER_CODE)).status).toBe(200);
    return { bodyBase64: Buffer.from("{}").toString("base64") };
  });
  const replaced = await fire();
  expect(replaced).toMatchObject({ status: "failed" });
  expect(replaced!.error).toContain("changed during this run");
  expect(replaced!.syncSummary?.written ?? 0).toBe(0);

  // A paused sync never runs the code.
  f.setIsolate(async () => ({ bodyBase64: Buffer.from("{}").toString("base64") }));
  const before = f.runs.length;
  const paused = await f.request(syncOwner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
    status: "paused",
  });
  expect(paused.status, JSON.stringify(paused.json)).toBe(200);
  const skipped = await fire().catch((error: unknown) => ({ status: "refused", error }));
  expect(["refused", "skipped"]).toContain(String(skipped?.status));
  expect(f.runs.length).toBe(before);
  expect(
    (await f.request(syncOwner, "PATCH", `/${f.siteId}/syncs/${syncId}`, { status: "active" }))
      .status,
  ).toBe(200);

  // The owner must still be a member: once they leave, the sync stops.
  await f.removeMember(syncOwner);
  // Its runs are refused at admission, or fail if one was already queued.
  const gone = await fire().catch((error: unknown) => ({ status: "refused", error }));
  expect(["refused", "failed"]).toContain(String(gone?.status));
  expect(f.runs.length).toBe(before);
});

test("a manager who widens an empty collection while a sync of tool-calling code runs keeps the widening; nothing is stored", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  const syncOwner = await f.person([
    ...managerPermissions,
    "scheduled_tasks:manage",
    "scheduled_tasks:run",
  ]);
  const define = (audience: "app" | "members") =>
    f.request(syncOwner, "PUT", `/${f.siteId}/data/collections/refreshes`, {
      accessMode: "shared_read",
      audience,
    });
  expect((await define("members")).status).toBe(201);
  const created = await f.request(syncOwner, "POST", `/${f.siteId}/syncs`, {
    name: "Refresh",
    collection: "refreshes",
    tool: { serverId: "opengeni", toolName: "app_server_run" },
    arguments: { path: "/refresh", method: "POST" },
    recordsPath: "response",
    key: "runId",
    fields: ["runId", "status", "body"],
    schedule: { type: "interval", everySeconds: 900 },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const syncId = String(created.json.id);
  // The code calls its tool; meanwhile the manager widens the still-empty collection.
  let widened: Awaited<ReturnType<typeof define>> | null = null;
  f.setIsolate(async (_run, host) => {
    const called = await host("tools.call", { tool: "linear/list_issues", arguments: {} });
    expect(called.status, JSON.stringify(called.json)).toBe(200);
    widened = await define("app");
    return { bodyBase64: Buffer.from(JSON.stringify(called.json.result)).toString("base64") };
  });
  const run = await createScheduledTaskRun(db.db, {
    workspaceId: f.scope.workspaceId,
    taskId: syncId,
    triggerType: "scheduled",
    producerKey: `test-fire:${crypto.randomUUID()}`,
  });
  await enqueueAppSyncRun(db.db, { ...f.scope, taskId: syncId, runId: run.id });
  let settled: Awaited<ReturnType<typeof listScheduledTaskRuns>>[number] | undefined;
  for (let pass = 0; pass < 20 && !settled; pass += 1) {
    await drainAppSyncRuns(f.deps, { limit: 50 });
    settled = (await listScheduledTaskRuns(db.db, f.scope.workspaceId, syncId)).find(
      (item) => item.id === run.id && !["queued", "dispatched", "running"].includes(item.status),
    );
    if (!settled) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(widened!.status, JSON.stringify(widened!.json)).toBe(200);
  // The code's answer is refused, not stored after narrowing the collection back.
  expect(settled, JSON.stringify(settled)).toMatchObject({ status: "failed" });
  expect(JSON.stringify(settled)).toContain("isn't for workspace members only");
  const [collection] = await shared.admin<{ audience: string; records: number }[]>`
    select audience, record_count::int as records from site_data_collections
    where site_id = ${f.siteId} and name = 'refreshes'`;
  expect(collection).toEqual({ audience: "app", records: 0 });
}, 30_000);

// --- app packages carry server code (docs/app-packages.md#server-code) ---------------

/** Export the app's package, install it as a new app, and the helpers to upgrade one. */
async function packageHelpers(f: Awaited<ReturnType<typeof fixture>>) {
  const workspaceId = f.scope.workspaceId;
  const exportPackage = async (appId = f.siteId) => {
    const exported = await f.request(f.owner, "POST", `/${appId}/package`, {});
    expect(exported.status, JSON.stringify(exported.json)).toBe(200);
    return exported.json.package as Record<string, any>;
  };
  const install = async (pkg: unknown, idempotencyKey: string = crypto.randomUUID()) => {
    const response = await f.app.request(`/v1/workspaces/${workspaceId}/app-packages/install`, {
      method: "POST",
      headers: f.owner.headers,
      body: JSON.stringify({ package: pkg, idempotencyKey }),
    });
    const json = (await response.json()) as any;
    // A replay answers 200 with the app the first attempt made.
    expect(response.status, JSON.stringify(json)).toBe(json.replayed ? 200 : 201);
    return json;
  };
  const upgrade = async (appId: string, body: Record<string, unknown>) =>
    await f.request(f.owner, "POST", `/${appId}/package/upgrade`, body);
  const manifestOf = async (appId: string) => {
    const current = await f.request(f.owner, "GET", `/${appId}`);
    expect(current.status, JSON.stringify(current.json)).toBe(200);
    const versionId = String(
      current.json.currentVersion?.id ?? current.json.artifact?.currentVersion?.id,
    );
    return await getAppServerManifest(db.db, workspaceId, appId, versionId);
  };
  return { exportPackage, install, upgrade, manifestOf };
}

test("an app package carries its server code through export, install, upgrade and going back", async () => {
  const f = await fixture();
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  const p = await packageHelpers(f);
  const original = await getAppServerManifest(db.db, f.scope.workspaceId, f.siteId, f.versionId());

  // Export writes the version's modules and what its manifest lists.
  const pkg = await p.exportPackage();
  expect(pkg.version).toBe(1);
  expect(pkg.app.server).toEqual({ ...PLAIN_CODE, toolResults: "value" });

  // Install publishes the same code with the new app.
  const installed = await p.install(pkg);
  expect(installed.installed.server).toBe(true);
  expect(installed.notInstalled.filter((entry: any) => entry.name === "server")).toEqual([]);
  const copyId = String(installed.app.id);
  expect((await p.manifestOf(copyId))?.digest).toBe(original!.digest);
  // And it runs.
  const ran = await f.request(f.owner, "POST", `/${copyId}/server`, { path: "/" });
  expect(ran.status, JSON.stringify(ran.json)).toBe(200);
  expect(f.runs.at(-1)?.context.appId).toBe(copyId);

  // A newer package's code is planned, then published with the new version.
  const changed = {
    ...pkg,
    app: {
      ...pkg.app,
      server: {
        ...pkg.app.server,
        files: [
          { path: "index.js", content: "export default { fetch: () => new Response('v2') };" },
        ],
      },
    },
  };
  const dry = await p.upgrade(copyId, { package: changed, dryRun: true });
  expect(dry.status, JSON.stringify(dry.json)).toBe(200);
  expect(dry.json.plan.version).toMatchObject({ changed: true, server: true, html: false });
  const applied = await p.upgrade(copyId, {
    package: changed,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(applied.status, JSON.stringify(applied.json)).toBe(200);
  expect(applied.json.upgraded.version).toBe(true);
  const upgradedManifest = await p.manifestOf(copyId);
  expect(upgradedManifest?.digest).not.toBe(original!.digest);
  expect(upgradedManifest?.files.map((file) => file.path)).toEqual(["index.js"]);

  // An older package (no server code) keeps the app's code.
  const { server: _server, ...appWithoutServer } = changed.app;
  const older = await p.upgrade(copyId, {
    package: { ...changed, app: appWithoutServer },
    dryRun: true,
  });
  expect(older.status, JSON.stringify(older.json)).toBe(200);
  expect(older.json.plan.version).toMatchObject({ changed: false, server: false });

  // Going back restores the code the app had before the upgrade.
  const back = await p.upgrade(copyId, { previous: true, idempotencyKey: crypto.randomUUID() });
  expect(back.status, JSON.stringify(back.json)).toBe(200);
  expect(back.json.plan.version.server).toBe(true);
  expect((await p.manifestOf(copyId))?.digest).toBe(original!.digest);
});

test("an older package without server code installs as before", async () => {
  const f = await fixture();
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  const p = await packageHelpers(f);
  const pkg = await p.exportPackage();
  const { server: _server, ...app } = pkg.app;
  const installed = await p.install({ ...pkg, app });
  expect(installed.installed.server).toBe(false);
  expect(installed.notInstalled).toEqual([]);
  expect(await p.manifestOf(String(installed.app.id))).toBeNull();
});

test("a package from before audiences with code that calls tools keeps its guest form open; the code's first write limits only what it writes", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  for (const [name, guestAccess] of [
    ["issues", "read"],
    ["feedback", "append"],
  ] as const) {
    const defined = await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/${name}`, {
      accessMode: "shared",
      guestAccess,
    });
    expect(defined.status, JSON.stringify(defined.json)).toBe(201);
  }
  const p = await packageHelpers(f);
  const pkg = await p.exportPackage();
  // As exported before collections declared an audience.
  for (const collection of pkg.data.collections) delete collection.audience;
  delete pkg.sql.audience;
  const installed = await p.install(pkg);
  expect(installed.installed.server).toBe(true);
  expect(installed.notInstalled).toEqual([]);
  const copyId = String(installed.app.id);
  const audiences = async () =>
    Object.fromEntries(
      ((await f.request(f.owner, "GET", `/${copyId}/data`)).json.collections as any[]).map((c) => [
        c.name,
        c.audience,
      ]),
    );
  // Nothing is limited for writes the code may never make: neither audience is set.
  expect(await audiences()).toEqual({ issues: undefined, feedback: undefined });

  let wrote: HostReply | undefined;
  f.setIsolate(async (_run, host) => {
    wrote = await host("data.write", {
      operations: [{ op: "put", collection: "issues", key: "ENG-1", data: { title: "Shared" } }],
    });
    return {};
  });
  const ran = await f.request(f.member, "POST", `/${copyId}/server`, { path: "/refresh" });
  expect(ran.status, JSON.stringify(ran.json)).toBe(200);
  expect(wrote?.status, JSON.stringify(wrote?.json)).toBe(200);
  // Its first write lands and marks what it wrote, as before audiences.
  expect(await audiences()).toEqual({ issues: "members", feedback: undefined });
  const marked = await shared.admin<{ target: string }[]>`
    select distinct target from site_tool_data_sources where site_id = ${copyId} order by 1`;
  expect(marked.map((row) => row.target)).toEqual(["collection:issues"]);
});

test("where server code can't run, or the installer can't publish it, the app installs without it", async () => {
  const f = await fixture();
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  const p = await packageHelpers(f);
  const pkg = await p.exportPackage();

  // Code that lists a vault secret needs a workspace admin to publish.
  const withSecret = await p.install({
    ...pkg,
    app: {
      ...pkg.app,
      server: { ...pkg.app.server, egress: ["api.example.com"], secrets: [VAULT_REFERENCE] },
    },
  });
  expect(withSecret.installed.server).toBe(false);
  expect(withSecret.notInstalled).toEqual([
    expect.objectContaining({ part: "version", name: "server" }),
  ]);
  expect(withSecret.notInstalled[0].reason).toContain("Only a workspace admin");
  expect(await p.manifestOf(String(withSecret.app.id))).toBeNull();

  // A deployment without server code: install reports it, upgrades with new code stop.
  (f.deps.settings as { sitesServerCodeEnabled: boolean }).sitesServerCodeEnabled = false;
  const unavailable = await p.install(pkg);
  expect(unavailable.installed.server).toBe(false);
  expect(unavailable.notInstalled).toEqual([
    expect.objectContaining({ part: "version", name: "server" }),
  ]);
  expect(unavailable.notInstalled[0].reason).toContain("app_server_unavailable");
  expect(await p.manifestOf(String(unavailable.app.id))).toBeNull();

  const newer = {
    ...pkg,
    app: {
      ...pkg.app,
      server: {
        ...pkg.app.server,
        files: [
          { path: "index.js", content: "export default { fetch: () => new Response('v2') };" },
        ],
      },
    },
  };
  const refused = await p.upgrade(f.siteId, {
    package: newer,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(refused.status, JSON.stringify(refused.json)).toBe(409);
  expect(refused.json.error.details.plan.conflicts).toEqual([
    expect.objectContaining({ part: "version", name: "server" }),
  ]);
  // The same code as the app's needs no publish, so it doesn't stop an upgrade.
  const same = await p.upgrade(f.siteId, { package: pkg, dryRun: true });
  expect(same.status, JSON.stringify(same.json)).toBe(200);
  expect(same.json.plan.conflicts).toEqual([]);
  expect(same.json.plan.version.server).toBe(false);

  // The copy installed without its code upgrades without it too: every later
  // package's code differs from none, and stopping would block it for good.
  const copyId = String(unavailable.app.id);
  const withPage = { ...newer, app: { ...newer.app, html: "<!doctype html><h1>Issues v2</h1>" } };
  const planned = await p.upgrade(copyId, { package: withPage, dryRun: true });
  expect(planned.status, JSON.stringify(planned.json)).toBe(200);
  expect(planned.json.plan.conflicts).toEqual([]);
  expect(planned.json.plan.version).toMatchObject({ changed: true, html: true, server: false });
  expect(planned.json.plan.problems).toEqual([
    expect.objectContaining({ part: "version", name: "server" }),
  ]);
  const upgraded = await p.upgrade(copyId, {
    package: withPage,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(upgraded.status, JSON.stringify(upgraded.json)).toBe(200);
  expect(upgraded.json.upgraded.version).toBe(true);
  expect(await p.manifestOf(copyId)).toBeNull();
});

test("an invalid server bundle installs the app without code but stops an upgrade", async () => {
  const f = await fixture();
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  const p = await packageHelpers(f);
  const pkg = await p.exportPackage();
  const broken = {
    ...pkg,
    app: {
      ...pkg.app,
      html: "<!doctype html><h1>Issues, new page</h1>",
      server: { ...pkg.app.server, main: "missing.js" },
    },
  };

  const installed = await p.install(broken);
  expect(installed.installed.server).toBe(false);
  expect(installed.notInstalled).toEqual([
    expect.objectContaining({ part: "version", name: "server" }),
  ]);
  expect(await p.manifestOf(String(installed.app.id))).toBeNull();

  // Not an older package without code: the new page would run with the old code.
  const dry = await p.upgrade(f.siteId, { package: broken, dryRun: true });
  expect(dry.status, JSON.stringify(dry.json)).toBe(200);
  expect(dry.json.plan.conflicts).toEqual([
    expect.objectContaining({ part: "version", name: "server" }),
  ]);
  const before = await p.manifestOf(f.siteId);
  const refused = await p.upgrade(f.siteId, {
    package: broken,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(refused.status, JSON.stringify(refused.json)).toBe(409);
  expect((await p.manifestOf(f.siteId))?.digest).toBe(before!.digest);

  // An explicit null isn't an older package without code either: it stops the upgrade.
  const nulled = { ...broken, app: { ...broken.app, server: null } };
  const nullDry = await p.upgrade(f.siteId, { package: nulled, dryRun: true });
  expect(nullDry.status, JSON.stringify(nullDry.json)).toBe(200);
  expect(nullDry.json.plan.conflicts).toEqual([
    expect.objectContaining({ part: "version", name: "server" }),
  ]);
  const nullRefused = await p.upgrade(f.siteId, {
    package: nulled,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(nullRefused.status, JSON.stringify(nullRefused.json)).toBe(409);
  expect((await p.manifestOf(f.siteId))?.digest).toBe(before!.digest);

  // A field a newer Opengeni adds to the bundle is ignored, not a reason to drop the code.
  const newer = await p.install({
    ...pkg,
    app: { ...pkg.app, server: { ...pkg.app.server, future: { cron: "0 * * * *" } } },
  });
  expect(newer.installed.server).toBe(true);
  expect(newer.notInstalled).toEqual([]);
});

test("server code a bundle check passes file by file but not in all stops an upgrade, even of an app without code", async () => {
  const f = await fixture();
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  const p = await packageHelpers(f);
  const pkg = await p.exportPackage();
  const half = "x".repeat(APP_SERVER_MAX_TOTAL_BYTES / 2 + 1);
  const oversized = {
    ...pkg,
    app: {
      ...pkg.app,
      html: "<!doctype html><h1>Issues, new page</h1>",
      server: {
        ...pkg.app.server,
        files: [
          { path: "index.js", content: `export default {}; // ${half}` },
          { path: "lib.js", content: half },
        ],
      },
    },
  };

  // Install leaves the code out and says why.
  const installed = await p.install(oversized);
  expect(installed.installed.server).toBe(false);
  expect(installed.notInstalled).toEqual([
    expect.objectContaining({ part: "version", name: "server" }),
  ]);
  expect(installed.notInstalled[0].reason).toContain("in all");

  // An upgrade stops, also of the copy that has no code: an invalid bundle
  // isn't code the destination can't publish, it's a broken package.
  const copyId = String(installed.app.id);
  expect(await p.manifestOf(copyId)).toBeNull();
  const dry = await p.upgrade(copyId, { package: oversized, dryRun: true });
  expect(dry.status, JSON.stringify(dry.json)).toBe(200);
  expect(dry.json.plan.conflicts).toEqual([
    expect.objectContaining({ part: "version", name: "server" }),
  ]);
  const refused = await p.upgrade(copyId, {
    package: oversized,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(refused.status, JSON.stringify(refused.json)).toBe(409);
});

test("a package's tool calls need a shared account here, and an unreadable inventory is retried", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  const p = await packageHelpers(f);
  const pkg = await p.exportPackage();
  expect(pkg.app.server.tools).toEqual(["linear/list_issues"]);

  // Linear is known here, but only as someone's own account: the code's call
  // would be refused, so install leaves the code out and says so.
  f.setInventory({
    canonical: new Map([["linear", { name: "Linear" } as never]]),
    plain: new Set(),
    accounts: [{ serverId: "linear__owner", canonicalServerId: "linear", shared: false } as never],
    capabilityServers: new Set(),
  });
  const installed = await p.install(pkg);
  expect(installed.installed.server).toBe(false);
  expect(installed.notInstalled).toEqual([
    expect.objectContaining({ part: "version", name: "server" }),
  ]);
  expect(installed.notInstalled[0].reason).toContain("no shared Linear account");
  expect(await p.manifestOf(String(installed.app.id))).toBeNull();

  // An inventory that can't be read isn't taken as verified: retry.
  f.setInventory(() => {
    throw new Error("connections unavailable");
  });
  const retry = await f.app.request(`/v1/workspaces/${f.scope.workspaceId}/app-packages/install`, {
    method: "POST",
    headers: f.owner.headers,
    body: JSON.stringify({ package: pkg, idempotencyKey: crypto.randomUUID() }),
  });
  expect(retry.status, await retry.clone().text()).toBe(503);
});

test("code exported, installed and exported again from another workspace keeps calling its tool", async () => {
  const f = await fixture();
  const hex = (digit: string) => digit.repeat(64);
  const route = (digit: string) => `account-${hex(digit)}`;
  const linearAt = (serverId: string): SiteToolAccountInventory => ({
    canonical: new Map([["linear", { name: "Linear" } as never]]),
    plain: new Set(),
    accounts: [
      { serverId, canonicalServerId: "linear", shared: true, connector: "Linear" } as never,
    ],
    capabilityServers: new Set(),
  });
  // The code builds its tool name from the account id, and imports a module
  // whose file is named after the route: both must survive as they are.
  const helper = `lib/${route("a")}.js`;
  const code = {
    main: "index.js",
    tools: [`${route("a")}/list_issues`],
    files: [
      {
        path: "index.js",
        content: `import { tool } from "./${helper}"; const id = "${hex("a")}"; export default { async fetch(request, env) { return Response.json(await env.tools.call("account-" + id + "/" + tool, {})); } };`,
      },
      { path: helper, content: `export const tool = "list_issues";` },
    ],
  };
  const p = await packageHelpers(f);
  // Runs the code as JavaScript would: the import must name a module, and the tool is computed.
  f.setIsolate(async (run, host) => {
    const source = Buffer.from(run.modules["index.js"]!, "base64").toString("utf8");
    const imported = /from "\.\/([^"]+)"/u.exec(source)![1]!;
    if (!run.modules[imported]) return { status: 500, error: `module not found: ${imported}` };
    const id = /const id = "([^"]+)"/u.exec(source)![1]!;
    const called = await host("tools.call", { tool: `account-${id}/list_issues`, arguments: {} });
    return { bodyBase64: Buffer.from(JSON.stringify(called.json)).toString("base64") };
  });
  const run = async (appId: string, serverId: string) => {
    const ran = await f.request(f.owner, "POST", `/${appId}/server`, { path: "/" });
    expect(ran.status, JSON.stringify(ran.json)).toBe(200);
    expect(JSON.parse(ran.json.body).error).toBeUndefined();
    expect(f.toolCalls.at(-1)).toMatchObject({ serverId, toolName: "list_issues" });
  };

  // Workspace A: the code calls its shared Linear account by its route.
  f.setInventory(linearAt(route("a")));
  const published = await f.publish(code);
  expect(published.status, JSON.stringify(published.json)).toBe(200);
  const fromA = await p.exportPackage();
  expect(fromA.app.server.tools).toEqual([`${route("a")}/list_issues`, "linear/list_issues"]);
  expect(fromA.app.server.files).toEqual(code.files);

  // Workspace B, with its own shared Linear account: installed exactly as it
  // came, A's route bound to Linear beside it, and its call runs on B's account.
  f.setInventory(linearAt(route("b")));
  const inB = await p.install(fromA);
  expect(inB.installed.server).toBe(true);
  const manifestInB = await p.manifestOf(String(inB.app.id));
  expect(manifestInB?.tools).toEqual([`${route("a")}/list_issues`, "linear/list_issues"]);
  expect(manifestInB?.accountRoutes).toEqual({ [route("a")]: "linear" });
  await run(String(inB.app.id), route("b"));
  // Exported again, the code and its tools are what A exported.
  const fromB = await p.exportPackage(String(inB.app.id));
  expect(fromB.app.server).toEqual(fromA.app.server);

  // Workspace C: the call runs on C's shared account.
  f.setInventory(linearAt(route("c")));
  const inC = await p.install(fromB);
  expect(inC.installed.server).toBe(true);
  await run(String(inC.app.id), route("c"));
});

test("a committed cross-workspace upgrade replays while the tools can't be read", async () => {
  const f = await fixture();
  const route = (digit: string) => `account-${digit.repeat(64)}`;
  const linearAt = (serverId: string): SiteToolAccountInventory => ({
    canonical: new Map([["linear", { name: "Linear" } as never]]),
    plain: new Set(),
    accounts: [
      { serverId, canonicalServerId: "linear", shared: true, connector: "Linear" } as never,
    ],
    capabilityServers: new Set(),
  });
  const calling = (tool: string, label: string) =>
    `export default { async fetch(request, env) { return Response.json({ label: ${JSON.stringify(label)}, result: await env.tools.call(${JSON.stringify(tool)}, {}) }); } };`;
  const p = await packageHelpers(f);

  // Made in A, installed in B.
  f.setInventory(linearAt(route("a")));
  const tool = `${route("a")}/list_issues`;
  expect(
    (
      await f.publish({
        main: "index.js",
        tools: [tool],
        files: [{ path: "index.js", content: calling(tool, "v1") }],
      })
    ).status,
  ).toBe(200);
  const v1 = await p.exportPackage();
  expect(
    (
      await f.publish({
        main: "index.js",
        tools: [tool],
        files: [{ path: "index.js", content: calling(tool, "v2") }],
      })
    ).status,
  ).toBe(200);
  const v2 = await p.exportPackage();
  f.setInventory(linearAt(route("b")));
  const inB = await p.install(v1);
  const appId = String(inB.app.id);
  expect(inB.installed.server).toBe(true);

  // Upgraded in B to A's next version.
  const key = crypto.randomUUID();
  const upgraded = await p.upgrade(appId, { package: v2, idempotencyKey: key });
  expect(upgraded.status, JSON.stringify(upgraded.json)).toBe(200);
  expect(upgraded.json.upgraded.version).toBe(true);
  const after = await p.manifestOf(appId);
  expect(after?.accountRoutes).toEqual({ [route("a")]: "linear" });

  // The same upgrade again, while B's tools can't be read: the code it
  // published is recognized as the package's, so it completes without a check.
  f.setInventory(() => {
    throw new Error("connections unavailable");
  });
  const retried = await p.upgrade(appId, { package: v2, idempotencyKey: key });
  expect(retried.status, JSON.stringify(retried.json)).toBe(200);
  expect(retried.json.plan.version.server).toBe(false);
  expect((await p.manifestOf(appId))?.digest).toBe(after!.digest);
});

test("a foreign account route whose tools pair with different connectors is reported, not installed", async () => {
  const f = await fixture();
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  const p = await packageHelpers(f);
  const pkg = await p.exportPackage();
  const route = (digit: string) => `account-${digit.repeat(64)}`;
  // Here both connectors have a shared account, so each tool alone would pair.
  f.setInventory({
    canonical: new Map([
      ["linear", { name: "Linear" } as never],
      ["jira", { name: "Jira" } as never],
    ]),
    plain: new Set(),
    accounts: [
      { serverId: route("b"), canonicalServerId: "linear", shared: true } as never,
      { serverId: route("c"), canonicalServerId: "jira", shared: true } as never,
    ],
    capabilityServers: new Set(),
  });
  const mixed = {
    ...pkg,
    app: {
      ...pkg.app,
      server: {
        ...pkg.app.server,
        tools: [
          `${route("a")}/list_issues`,
          `${route("a")}/list_projects`,
          "linear/list_issues",
          "jira/list_projects",
        ],
      },
    },
  };
  const installed = await p.install(mixed);
  expect(installed.installed.server).toBe(false);
  expect(installed.notInstalled).toEqual([
    expect.objectContaining({ part: "version", name: "server" }),
  ]);
  expect(installed.notInstalled[0].reason).toContain("different connectors");
  expect(installed.notInstalled[0].reason).toContain(`${route("a")}: jira, linear`);
  expect(await p.manifestOf(String(installed.app.id))).toBeNull();

  // An upgrade to it stops rather than pairing each tool on its own.
  const copy = await p.install(pkg);
  const upgrade = await p.upgrade(String(copy.app.id), { package: mixed, dryRun: true });
  expect(upgrade.status, JSON.stringify(upgrade.json)).toBe(200);
  expect(upgrade.json.plan.conflicts).toEqual([
    expect.objectContaining({ part: "version", name: "server" }),
  ]);
});

test("going back keeps a restored version's bound account routes when deriving them is now ambiguous", async () => {
  const f = await fixture();
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  const p = await packageHelpers(f);
  const pkg = await p.exportPackage();
  const route = (digit: string) => `account-${digit.repeat(64)}`;
  const withCode = (label: string) => ({
    ...pkg,
    app: {
      ...pkg.app,
      server: {
        main: "index.js",
        // Another workspace's route, its Linear tool, and Jira's tool of the same name.
        tools: [`${route("a")}/list_issues`, "linear/list_issues", "jira/list_issues"],
        files: [
          {
            path: "index.js",
            content: `export default { fetch: () => new Response(${JSON.stringify(label)}) };`,
          },
        ],
        toolResults: "value",
      },
    },
  });
  // Jira is a server the workspace configures without accounts: only Linear
  // pairs with the route, which is bound to it at install.
  f.setInventory({
    canonical: new Map([["linear", { name: "Linear" } as never]]),
    plain: new Set(["jira"]),
    servers: new Map([["jira", { url: "https://jira.example.test/mcp" }]]),
    accounts: [{ serverId: route("b"), canonicalServerId: "linear", shared: true } as never],
    capabilityServers: new Set(),
  });
  const installed = await p.install(withCode("v1"));
  expect(installed.installed.server).toBe(true);
  const appId = String(installed.app.id);
  const v1 = await p.manifestOf(appId);
  expect(v1?.accountRoutes).toEqual({ [route("a")]: "linear" });
  const upgraded = await p.upgrade(appId, {
    package: withCode("v2"),
    idempotencyKey: crypto.randomUUID(),
  });
  expect(upgraded.status, JSON.stringify(upgraded.json)).toBe(200);
  expect((await p.manifestOf(appId))?.digest).not.toBe(v1!.digest);

  // Jira becomes a connector with a shared account: deriving the route's
  // connector again would find two.
  f.setInventory({
    canonical: new Map([
      ["linear", { name: "Linear" } as never],
      ["jira", { name: "Jira" } as never],
    ]),
    plain: new Set(),
    accounts: [
      { serverId: route("b"), canonicalServerId: "linear", shared: true } as never,
      { serverId: route("c"), canonicalServerId: "jira", shared: true } as never,
    ],
    capabilityServers: new Set(),
  });
  // A package can't carry bindings: the same code from a package is refused.
  const supplied = withCode("v1");
  const fromPackage = await p.upgrade(appId, {
    package: {
      ...supplied,
      app: {
        ...supplied.app,
        server: { ...supplied.app.server, accountRoutes: { [route("a")]: "linear" } },
      },
    },
    dryRun: true,
  });
  expect(fromPackage.status, JSON.stringify(fromPackage.json)).toBe(200);
  expect(fromPackage.json.plan.conflicts).toEqual([
    expect.objectContaining({ part: "version", name: "server" }),
  ]);

  // Going back restores v1 with the binding it ran on.
  const back = await p.upgrade(appId, { previous: true, idempotencyKey: crypto.randomUUID() });
  expect(back.status, JSON.stringify(back.json)).toBe(200);
  expect(back.json.plan.version.server).toBe(true);
  const restored = await p.manifestOf(appId);
  expect(restored?.digest).toBe(v1!.digest);
  expect(restored?.accountRoutes).toEqual({ [route("a")]: "linear" });
});

test("going back to the same code restores the connector its saved version ran a route on", async () => {
  const f = await fixture();
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  const p = await packageHelpers(f);
  const pkg = await p.exportPackage();
  const route = (digit: string) => `account-${digit.repeat(64)}`;
  const withCode = (label: string) => ({
    ...pkg,
    app: {
      ...pkg.app,
      server: {
        main: "index.js",
        // Another workspace's route, and Linear's and Jira's tool of its name.
        tools: [`${route("a")}/list_issues`, "linear/list_issues", "jira/list_issues"],
        files: [
          {
            path: "index.js",
            content: `export default { fetch: () => new Response(${JSON.stringify(label)}) };`,
          },
        ],
        toolResults: "value",
      },
    },
  });
  const pairsWith = (connector: "linear" | "jira", other: "linear" | "jira") =>
    f.setInventory({
      canonical: new Map([[connector, { name: connector } as never]]),
      plain: new Set([other]),
      servers: new Map([[other, { url: `https://${other}.example.test/mcp` }]]),
      accounts: [{ serverId: route("b"), canonicalServerId: connector, shared: true } as never],
      capabilityServers: new Set(),
    });
  const statusPath = `/v1/workspaces/${f.scope.workspaceId}/app-packages/status`;
  const saved = async (appId: string) => {
    const status = await f.app.request(statusPath, { headers: f.owner.headers });
    const json = (await status.json()) as any;
    return json.apps.find((entry: any) => entry.appId === appId)?.previous ?? null;
  };

  // v1 is installed while only Linear pairs with the route.
  pairsWith("linear", "jira");
  const installed = await p.install(withCode("v1"));
  expect(installed.installed.server).toBe(true);
  const appId = String(installed.app.id);
  const v1 = await p.manifestOf(appId);
  expect(v1?.accountRoutes).toEqual({ [route("a")]: "linear" });
  // Then, while only Jira pairs, the app moves to v2 and back to v1's code,
  // which is now bound to Jira.
  pairsWith("jira", "linear");
  let savedV1: string | null = null;
  for (const label of ["v2", "v1"]) {
    const upgraded = await p.upgrade(appId, {
      package: withCode(label),
      idempotencyKey: crypto.randomUUID(),
    });
    expect(upgraded.status, JSON.stringify(upgraded.json)).toBe(200);
    // The state saved before v2: v1, bound to Linear.
    savedV1 ??= ((await saved(appId))?.id as string | undefined) ?? null;
  }
  expect(savedV1).toBeTruthy();
  const rebound = await p.manifestOf(appId);
  expect(rebound?.digest).toBe(v1!.digest);
  expect(rebound?.accountRoutes).toEqual({ [route("a")]: "jira" });

  // Going back to the state saved before v2 (v1 bound to Linear): the code
  // is the same, and its saved binding comes back with it.
  f.setInventory({
    canonical: new Map([
      ["linear", { name: "Linear" } as never],
      ["jira", { name: "Jira" } as never],
    ]),
    plain: new Set(),
    accounts: [
      { serverId: route("b"), canonicalServerId: "linear", shared: true } as never,
      { serverId: route("c"), canonicalServerId: "jira", shared: true } as never,
    ],
    capabilityServers: new Set(),
  });
  const key = crypto.randomUUID();
  const back = await p.upgrade(appId, { previous: savedV1, idempotencyKey: key });
  expect(back.status, JSON.stringify(back.json)).toBe(200);
  expect(back.json.plan.version.server).toBe(true);
  const restored = await p.manifestOf(appId);
  expect(restored?.digest).toBe(v1!.digest);
  expect(restored?.accountRoutes).toEqual({ [route("a")]: "linear" });
  // A retry finds the binding restored and publishes nothing more.
  const retried = await p.upgrade(appId, { previous: savedV1, idempotencyKey: key });
  expect(retried.status, JSON.stringify(retried.json)).toBe(200);
  expect(retried.json.plan.version.server).toBe(false);
});

test("going back stops, and keeps the saved state, when its server code can't be restored", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  const p = await packageHelpers(f);
  const pkg = await p.exportPackage();
  const installed = await p.install(pkg);
  expect(installed.installed.server).toBe(true);
  const appId = String(installed.app.id);
  const original = await p.manifestOf(appId);

  // A new version removes the code.
  const removed = await p.upgrade(appId, {
    package: {
      ...pkg,
      app: { ...pkg.app, html: `${pkg.app.html}<!-- v2 -->`, server: { files: [] } },
    },
    idempotencyKey: crypto.randomUUID(),
  });
  expect(removed.status, JSON.stringify(removed.json)).toBe(200);
  expect(await p.manifestOf(appId)).toBeNull();

  // The shared Linear account the old code needs is gone: going back would
  // bring back the old page without its code, so it is refused.
  const withShared = {
    canonical: new Map([["linear", { name: "Linear" } as never]]),
    plain: new Set<string>(),
    accounts: [
      { serverId: "linear__owner", canonicalServerId: "linear", shared: false } as never,
      { serverId: "linear__team", canonicalServerId: "linear", shared: true } as never,
    ],
    capabilityServers: new Set<string>(),
  };
  f.setInventory({ ...withShared, accounts: withShared.accounts.slice(0, 1) });
  const dry = await p.upgrade(appId, { previous: true, dryRun: true });
  expect(dry.status, JSON.stringify(dry.json)).toBe(200);
  expect(dry.json.plan.conflicts).toEqual([
    expect.objectContaining({ part: "version", name: "server" }),
  ]);
  const refused = await p.upgrade(appId, { previous: true, idempotencyKey: crypto.randomUUID() });
  expect(refused.status, JSON.stringify(refused.json)).toBe(409);
  expect(JSON.stringify(refused.json)).toContain("no shared Linear account");
  expect(await p.manifestOf(appId)).toBeNull();

  // The saved state is still there: once the account is back, going back works.
  f.setInventory(withShared);
  const back = await p.upgrade(appId, { previous: true, idempotencyKey: crypto.randomUUID() });
  expect(back.status, JSON.stringify(back.json)).toBe(200);
  expect(back.json.plan.version.server).toBe(true);
  expect((await p.manifestOf(appId))?.digest).toBe(original!.digest);
});

test("a committed install replays while the tools can't be checked; a fresh one waits", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  const p = await packageHelpers(f);
  const pkg = await p.exportPackage();
  const key = crypto.randomUUID();
  const first = await p.install(pkg, key);
  expect(first.installed.server).toBe(true);

  f.setInventory(() => {
    throw new Error("connections unavailable");
  });
  const replay = await p.install(pkg, key);
  expect(replay.replayed).toBe(true);
  expect(replay.app.id).toBe(first.app.id);
  expect(replay.installed.server).toBe(true);
  expect(replay.notInstalled).toEqual([]);

  const fresh = await f.app.request(`/v1/workspaces/${f.scope.workspaceId}/app-packages/install`, {
    method: "POST",
    headers: f.owner.headers,
    body: JSON.stringify({ package: pkg, idempotencyKey: crypto.randomUUID() }),
  });
  expect(fresh.status, await fresh.clone().text()).toBe(503);
});

test("a workspace key's install leaves server code out, since no one could run it", async () => {
  const f = await fixture();
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  const p = await packageHelpers(f);
  const pkg = await p.exportPackage();
  const { "x-opengeni-external-actor": _actor, ...keyHeaders } = f.owner.headers;
  const key: Who = { subjectId: "", headers: keyHeaders };

  // Code without tools too: every run needs a member who published it.
  const response = await f.app.request(
    `/v1/workspaces/${f.scope.workspaceId}/app-packages/install`,
    {
      method: "POST",
      headers: key.headers,
      body: JSON.stringify({ package: pkg, idempotencyKey: crypto.randomUUID() }),
    },
  );
  const installed = (await response.json()) as any;
  expect(response.status, JSON.stringify(installed)).toBe(201);
  expect(installed.installed.server).toBe(false);
  expect(installed.notInstalled).toEqual([
    expect.objectContaining({ part: "version", name: "server" }),
  ]);
  expect(installed.notInstalled[0].reason).toContain("API key");
  expect(await p.manifestOf(String(installed.app.id))).toBeNull();

  // A person installs the same package with its code.
  expect((await p.install(pkg)).installed.server).toBe(true);

  // An upgrade by the key that changes an app's code stops.
  const newer = {
    ...pkg,
    app: {
      ...pkg.app,
      server: {
        ...pkg.app.server,
        files: [
          { path: "index.js", content: "export default { fetch: () => new Response('v2') };" },
        ],
      },
    },
  };
  const refused = await f.request(key, "POST", `/${f.siteId}/package/upgrade`, {
    package: newer,
    dryRun: true,
  });
  expect(refused.status, JSON.stringify(refused.json)).toBe(200);
  expect(refused.json.plan.conflicts).toEqual([
    expect.objectContaining({ part: "version", name: "server" }),
  ]);
});

test("an install replay reports the server code the app was installed with", async () => {
  const f = await fixture();
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  const p = await packageHelpers(f);
  const pkg = await p.exportPackage();
  const settings = f.deps.settings as { sitesServerCodeEnabled: boolean };

  // Installed with its code; a replay where the check now fails still says so.
  const key = crypto.randomUUID();
  const first = await p.install(pkg, key);
  expect(first.installed.server).toBe(true);
  settings.sitesServerCodeEnabled = false;
  const replay = await p.install(pkg, key);
  expect(replay.app.id).toBe(first.app.id);
  expect(replay.installed.server).toBe(true);
  expect(replay.notInstalled).toEqual([]);

  // Installed without it; a replay where the check now passes doesn't claim it.
  const otherKey = crypto.randomUUID();
  const without = await p.install(pkg, otherKey);
  expect(without.installed.server).toBe(false);
  settings.sitesServerCodeEnabled = true;
  const replayed = await p.install(pkg, otherKey);
  expect(replayed.app.id).toBe(without.app.id);
  expect(replayed.installed.server).toBe(false);
  expect(replayed.notInstalled).toEqual([
    expect.objectContaining({ part: "version", name: "server" }),
  ]);
  expect(await p.manifestOf(String(replayed.app.id))).toBeNull();
});

test("server code that can't be read leaves it out of the export, not the whole export", async () => {
  const f = await fixture();
  const code = {
    main: "index.js",
    files: [
      {
        path: "index.js",
        // Its own text, so no earlier read has it cached.
        content: `export default { fetch: () => new Response(${JSON.stringify(crypto.randomUUID())}) };`,
      },
    ],
  };
  expect((await f.publish(code)).status).toBe(200);
  const p = await packageHelpers(f);
  const storage = f.deps.objectStorage as { getObjectBytes: (key: string) => Promise<unknown> };
  const read = storage.getObjectBytes.bind(storage);
  storage.getObjectBytes = async (key: string) => {
    if (key.includes("/app-server-files/")) throw new Error("storage read timed out");
    return await read(key);
  };
  try {
    const exported = await f.request(f.owner, "POST", `/${f.siteId}/package`, {});
    expect(exported.status, JSON.stringify(exported.json)).toBe(200);
    expect(exported.json.package.app.html).toContain("Issues");
    expect(exported.json.package.app.server).toBeUndefined();
    expect(
      exported.json.notExported.filter((entry: { part: string }) => entry.part === "version"),
    ).toEqual([expect.objectContaining({ part: "version", name: "server" })]);
    expect(JSON.stringify(exported.json.notExported)).not.toContain("timed out");
  } finally {
    storage.getObjectBytes = read;
  }
  expect((await p.exportPackage()).app.server).toEqual({ ...code, toolResults: "value" });
});

test("a run sends the app's code only when the gateway doesn't hold it", async () => {
  resetAppServerInlineCode();
  const f = await fixture();
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  const carried = () => f.sent.map((run) => run.modules !== undefined);
  const run = async () => {
    const ran = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" });
    expect(ran.status, JSON.stringify(ran.json)).toBe(200);
  };
  // The gateway doesn't hold it yet: it runs nothing, asks for it, and gets it.
  await run();
  expect(carried()).toEqual([false, true]);
  expect(f.runs).toHaveLength(1);
  // Held now: the code stays home.
  await run();
  await run();
  expect(carried()).toEqual([false, true, false, false]);
  expect(f.runs).toHaveLength(3);
  // A gateway that lost it (a new isolate) asks again.
  f.forgetCode();
  await run();
  expect(carried()).toEqual([false, true, false, false, false, true]);
  expect(f.runs).toHaveLength(4);
  expect(Buffer.from(f.runs[3]!.modules!["index.js"]!, "base64").toString("utf8")).toBe(
    PLAIN_CODE.files[0]!.content,
  );
});

test("a gateway that predates leaving the code out gets it again, and with every run for a while", async () => {
  resetAppServerInlineCode();
  const f = await fixture();
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  const sent: AppServerGatewayRunRequest[] = [];
  const deps: AppServerDeps = {
    ...f.deps,
    // The previous gateway: code is required, so a run without it is invalid.
    appServerGatewayFetch: async (_url, init) => {
      const run = JSON.parse(String(init.body)) as AppServerGatewayRunRequest;
      sent.push(run);
      if (!run.modules)
        return Response.json({ error: { code: "invalid_request" } }, { status: 400 });
      return Response.json({
        status: 200,
        headers: [],
        bodyBase64: "",
        logs: "",
        error: null,
      } satisfies AppServerGatewayRunResult);
    },
  };
  const input = {
    scope: f.scope,
    siteId: f.siteId,
    viewer: null,
    trigger: "request" as const,
    request: { path: "/" },
  };
  expect((await runAppServer(deps, input)).status).toBe(200);
  expect((await runAppServer(deps, input)).status).toBe(200);
  expect(sent.map((run) => run.modules !== undefined)).toEqual([false, true, true]);
  resetAppServerInlineCode();
});

test("only a gateway that asks for the code, or predates leaving it out, gets the run again", async () => {
  resetAppServerInlineCode();
  const f = await fixture();
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  const input = {
    scope: f.scope,
    siteId: f.siteId,
    viewer: null,
    trigger: "request" as const,
    request: { path: "/" },
  };
  const gateway = (answer: (run: AppServerGatewayRunRequest) => Response) => {
    const sent: AppServerGatewayRunRequest[] = [];
    const deps: AppServerDeps = {
      ...f.deps,
      appServerGatewayFetch: async (_url, init) => {
        const run = JSON.parse(String(init.body)) as AppServerGatewayRunRequest;
        sent.push(run);
        return answer(run);
      },
    };
    return { deps, carried: () => sent.map((run) => run.modules !== undefined) };
  };
  const refusal = (status: number, code: string) =>
    Response.json({ error: { status, code, message: "No" } }, { status });

  // A 409 or 400 that isn't about the code is the gateway's own failure: sent once.
  for (const [status, code] of [
    [409, "conflict"],
    [400, "https_required"],
  ] as const) {
    const other = gateway(() => refusal(status, code));
    await expect(runAppServer(other.deps, input)).rejects.toThrow(
      `The app gateway answered HTTP ${status}`,
    );
    expect(other.carried()).toEqual([false]);
  }

  // A 400 invalid_request that the code doesn't fix either: tried once more
  // with the code, and later runs don't carry it.
  const invalid = gateway(() => refusal(400, "invalid_request"));
  await expect(runAppServer(invalid.deps, input)).rejects.toThrow("HTTP 400");
  expect(invalid.carried()).toEqual([false, true]);
  const fixed = gateway((run) =>
    run.modules
      ? Response.json({
          status: 200,
          headers: [],
          bodyBase64: "",
          logs: "",
          error: null,
        } satisfies AppServerGatewayRunResult)
      : refusal(409, APP_SERVER_CODE_REQUIRED_CODE),
  );
  expect((await runAppServer(fixed.deps, input)).status).toBe(200);
  expect(fixed.carried()).toEqual([false, true]);
});

test("a run stopped by an internal failure records a plain error, never the failure's SQL or values", async () => {
  resetAppServerInlineCode();
  const f = await fixture();
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  const marker = `value-${crypto.randomUUID()}`;
  // What a query that failed while loading the deployer's access throws.
  const failure = new DrizzleQueryError(
    'select "role" from "workspace_members" where "subject_id" = $1',
    [marker],
    Object.assign(new Error("canceling statement due to statement timeout"), {
      name: "PostgresError",
      code: "57014",
      severity: "ERROR",
    }),
  );
  const input = {
    scope: f.scope,
    siteId: f.siteId,
    viewer: null,
    trigger: "request" as const,
    request: { path: "/" },
  };
  const before = f.runs.length;
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    // The caller still gets the failure itself, as before.
    await expect(
      runAppServer(
        {
          ...f.deps,
          appServerDeployerGrant: async () => {
            throw failure;
          },
        },
        input,
      ),
    ).rejects.toBe(failure);
    // The server log has the database's own message, not the SQL or its values.
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("canceling statement due to statement timeout");
    expect(logged).not.toContain(marker);
    expect(logged).not.toContain("workspace_members");
  } finally {
    warn.mockRestore();
  }
  expect(f.runs.length).toBe(before);
  const runs = await f.request(f.owner, "GET", `/${f.siteId}/server/runs`);
  expect(runs.status, JSON.stringify(runs.json)).toBe(200);
  expect(runs.json.runs[0]).toMatchObject({
    status: "error",
    error: "The app's server code could not run",
  });
  expect(JSON.stringify(runs.json)).not.toContain(marker);
  expect(JSON.stringify(runs.json)).not.toContain("workspace_members");

  // A refusal keeps its own message, which is written for the app's managers.
  await expect(
    runAppServer({ ...f.deps, appServerDeployerGrant: async () => null }, input),
  ).rejects.toThrow(AppServerError);
  const refused = await f.request(f.owner, "GET", `/${f.siteId}/server/runs`);
  expect(refused.json.runs[0].status).toBe("error");
  expect(refused.json.runs[0].error).toContain("manage");
});

test("server code runs are metered under the workspace's Site platform usage", async () => {
  resetAppServerInlineCode();
  const f = await fixture();
  expect((await f.publish({ ...PLAIN_CODE, egress: ["api.example.com"] })).status).toBe(200);
  f.setOutbound(async () => new Response("x".repeat(1_000)));
  f.setIsolate(async (_run, host) => {
    const fetched = await host("fetch", {
      url: "https://api.example.com/data",
      method: "POST",
      headers: [],
      bodyBase64: Buffer.from("y".repeat(200)).toString("base64"),
    });
    expect(fetched.status, JSON.stringify(fetched.json)).toBe(200);
    await Bun.sleep(40);
    return {};
  });
  const ran = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" });
  expect(ran.status, JSON.stringify(ran.json)).toBe(200);
  const runs = await f.request(f.owner, "GET", `/${f.siteId}/server/runs`);
  const [run] = runs.json.runs;
  const usage = await readSitePlatformUsage(db.db, f.scope);
  expect(usage.serverHostCalls).toBe(1);
  expect(usage.serverOutboundBytes).toBe(1_200);
  // The time the code ran, never more than the whole run.
  expect(usage.serverRunMs).toBeGreaterThanOrEqual(40);
  expect(usage.serverRunMs).toBeLessThanOrEqual(run.durationMs);
  // A fetch that outlives its run is metered at once.
  const late = await addAppServerRunOutboundBytes(db.db, f.scope, {
    runId: run.id,
    siteId: f.siteId,
    bytes: 300,
  });
  expect(late?.serverOutboundBytes).toBe(1_500);
  // Shown in the usage view, apart from the charged meters.
  const view = await f.app.request(`/v1/workspaces/${f.scope.workspaceId}/site-platform-usage`, {
    headers: f.owner.headers,
  });
  expect(view.status).toBe(200);
  const recorded = ((await view.json()) as { recorded: Array<{ meter: string; used: number }> })
    .recorded;
  expect(recorded.find((entry) => entry.meter === "server_outbound_bytes")?.used).toBe(1_500);
  expect(recorded.find((entry) => entry.meter === "server_host_calls")?.used).toBe(1);
});

test("code that never ran is charged nothing, though its run records how long it took", async () => {
  resetAppServerInlineCode();
  const f = await fixture();
  const recorded = async () =>
    (
      await shared.admin<{ status: string; duration_ms: number; error: string | null }[]>`
      select status, duration_ms, error from app_server_runs
      where workspace_id = ${f.scope.workspaceId} order by created_at`
    ).map((row) => ({
      ...row,
      duration_ms: Number(row.duration_ms),
    }));
  const charged = async () => (await readSitePlatformUsage(db.db, f.scope)).serverRunMs;

  // The code can't be read when the gateway asks for it: nothing ran.
  const unique = {
    ...PLAIN_CODE,
    files: [
      { path: "index.js", content: `${PLAIN_CODE.files[0]!.content}\n// ${crypto.randomUUID()}` },
    ],
  };
  expect((await f.publish(unique)).status).toBe(200);
  f.forgetCode();
  const storage = f.deps.objectStorage as { getObjectBytes: (key: string) => Promise<unknown> };
  const read = storage.getObjectBytes.bind(storage);
  storage.getObjectBytes = async (key: string) => {
    if (!key.includes("/app-server-files/")) return await read(key);
    await Bun.sleep(30);
    throw new Error("storage read timed out");
  };
  try {
    const missed = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" });
    expect(missed.status, JSON.stringify(missed.json)).toBe(503);
  } finally {
    storage.getObjectBytes = read;
  }
  expect(f.runs).toEqual([]);
  expect((await recorded())[0]).toMatchObject({ status: "error" });
  expect((await recorded())[0]!.duration_ms).toBeGreaterThanOrEqual(30);
  expect(await charged()).toBe(0);

  // The gateway answers an error of its own: nothing ran.
  const failing: AppServerDeps = {
    ...f.deps,
    appServerGatewayFetch: async () => {
      await Bun.sleep(20);
      return new Response("bad gateway", { status: 502 });
    },
  };
  await expect(
    runAppServer(failing, {
      scope: f.scope,
      siteId: f.siteId,
      viewer: null,
      trigger: "request",
      request: { path: "/" },
    }),
  ).rejects.toThrow("The app gateway answered HTTP 502");
  expect((await recorded())[1]!.duration_ms).toBeGreaterThanOrEqual(20);
  expect(await charged()).toBe(0);

  // Declined before the code starts: its publisher can't manage the app anymore.
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  await f.removeMember(f.owner);
  const sent = f.sent.length;
  const declined = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" });
  expect(declined.status).toBe(403);
  expect(declined.json.error.details?.reason).toBe("deployer_cannot_manage");
  expect(f.sent.length).toBe(sent);
  expect((await recorded())[2]).toMatchObject({ status: "error" });
  expect(await charged()).toBe(0);
  // Runs with nothing to meter write no usage at all.
  const [usageRows] = await shared.admin<{ count: string }[]>`
    select count(*) from site_platform_usage where workspace_id = ${f.scope.workspaceId}`;
  expect(Number(usageRows!.count)).toBe(0);
});

test("server code adds no refusal of its own: unpaid without a card, past its usage, braked", async () => {
  // Default settings, then subscription plans on with an unpaid organization
  // and no verified card, in credits mode with every platform allowance used
  // up and no credits: the code runs as it always has.
  for (const settings of [
    {},
    {
      subscriptionPlansEnabled: true,
      sitesPlatformBillingMode: "credits" as const,
      sitesPlatformAllowanceRequests: 0,
      sitesPlatformAllowanceSqlRowsRead: 0,
      sitesPlatformAllowanceSqlRowsWritten: 0,
      sitesPlatformAllowanceStorageBytes: 0,
    },
  ]) {
    resetAppServerInlineCode();
    const f = await fixture(settings);
    expect((await f.publish(PLAIN_CODE)).status).toBe(200);
    f.setIsolate(async () => {
      await Bun.sleep(10);
      return {};
    });
    const run = async () => {
      const ran = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" });
      expect(ran.status, JSON.stringify(ran.json)).toBe(200);
    };
    await run();
    await run();
    expect((await readSitePlatformUsage(db.db, f.scope)).serverRunMs).toBeGreaterThanOrEqual(20);
    // The Opengeni-wide platform brake doesn't stop it either.
    await engageSitePlatformBrake(db.db, { reason: "app server brake test" });
    resetSitePlatformBrakeCache();
    try {
      await run();
    } finally {
      await liftSitePlatformBrake(db.db, { by: "test", reason: "app server brake test" });
      resetSitePlatformBrakeCache();
    }
    expect(f.runs).toHaveLength(3);
  }
});

test("server code usage is recorded only: never charged or counted toward the brake, and kept out of meters", async () => {
  resetAppServerInlineCode();
  const f = await fixture({ sitesPlatformBillingMode: "credits" });
  expect((await f.publish({ ...PLAIN_CODE, egress: ["api.example.com"] })).status).toBe(200);
  f.setOutbound(async () => new Response("x".repeat(1_000)));
  f.setIsolate(async (_run, host) => {
    const fetched = await host("fetch", {
      url: "https://api.example.com/data",
      method: "GET",
      headers: [],
    });
    expect(fetched.status, JSON.stringify(fetched.json)).toBe(200);
    await Bun.sleep(20);
    return {};
  });
  const ran = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" });
  expect(ran.status, JSON.stringify(ran.json)).toBe(200);
  const usage = await readSitePlatformUsage(db.db, f.scope);
  expect(usage.serverRunMs).toBeGreaterThanOrEqual(20);
  expect(usage.serverHostCalls).toBe(1);
  expect(usage.serverOutboundBytes).toBeGreaterThan(0);
  const platform = f.deps as unknown as SitePlatformDeps;
  // Never charged, and left out of the brake's estimate: the same as with
  // no server code usage.
  const without = { ...usage, serverRunMs: 0, serverHostCalls: 0, serverOutboundBytes: 0 };
  await settleSitePlatformCharges(platform, f.scope, usage);
  const after = await readSitePlatformUsage(db.db, f.scope);
  expect(after.chargedMicros).toBe(0);
  expect(sitePlatformBillableMicros(platform.settings, after)).toBe(
    sitePlatformBillableMicros(platform.settings, without),
  );
  expect(sitePlatformEstimateMicros(platform.settings, after)).toBe(
    sitePlatformEstimateMicros(platform.settings, without),
  );
  // Shown apart from the meters, which stay as older clients know them.
  const view = await f.app.request(`/v1/workspaces/${f.scope.workspaceId}/site-platform-usage`, {
    headers: f.owner.headers,
  });
  expect(view.status).toBe(200);
  const shown = (await view.json()) as {
    estimatedMicros: number;
    chargedMicros: number;
    meters: Array<Record<string, unknown>>;
    recorded?: Array<{ meter: string; used: number }>;
  };
  expect(SitePlatformUsage.safeParse(shown).success).toBe(true);
  expect(shown.meters.map((meter) => meter.meter)).toEqual([
    "requests",
    "sql_rows_read",
    "sql_rows_written",
    "storage_bytes",
  ]);
  for (const meter of shown.meters)
    expect(Object.keys(meter)).toEqual([
      "meter",
      "used",
      "peak",
      "allowance",
      "priceMicros",
      "priceUnit",
      "estimatedMicros",
    ]);
  expect(shown.recorded).toEqual([
    { meter: "server_run_ms", used: after.serverRunMs },
    { meter: "server_host_calls", used: 1 },
    { meter: "server_outbound_bytes", used: after.serverOutboundBytes },
  ]);
  expect(shown.estimatedMicros).toBe(sitePlatformEstimateMicros(platform.settings, without));
  expect(shown.chargedMicros).toBe(0);
});

test("a scheduled server code sync is metered like any run of the code", async () => {
  resetAppServerInlineCode();
  const f = await fixture({ subscriptionPlansEnabled: true });
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  f.setIsolate(async () => {
    await Bun.sleep(15);
    return { bodyBase64: Buffer.from(JSON.stringify({ ok: true })).toString("base64") };
  });
  const syncOwner = await f.person([
    ...managerPermissions,
    "scheduled_tasks:manage",
    "scheduled_tasks:run",
  ]);
  const defined = await f.request(syncOwner, "PUT", `/${f.siteId}/data/collections/refreshes`, {
    accessMode: "shared_read",
  });
  expect(defined.status, JSON.stringify(defined.json)).toBe(201);
  const created = await f.request(syncOwner, "POST", `/${f.siteId}/syncs`, {
    name: "Refresh",
    collection: "refreshes",
    tool: { serverId: "opengeni", toolName: "app_server_run" },
    arguments: { path: "/refresh", method: "POST" },
    recordsPath: "response",
    key: "runId",
    fields: ["runId", "status"],
    schedule: { type: "interval", everySeconds: 900 },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const syncId = String(created.json.id);
  const fire = async () => {
    const run = await createScheduledTaskRun(db.db, {
      workspaceId: f.scope.workspaceId,
      taskId: syncId,
      triggerType: "scheduled",
      producerKey: `test-fire:${crypto.randomUUID()}`,
    });
    await enqueueAppSyncRun(db.db, { ...f.scope, taskId: syncId, runId: run.id });
    for (let pass = 0; pass < 20; pass += 1) {
      await drainAppSyncRuns(f.deps, { limit: 50 });
      const found = (await listScheduledTaskRuns(db.db, f.scope.workspaceId, syncId)).find(
        (item) => item.id === run.id,
      );
      if (found && !["queued", "dispatched", "running"].includes(found.status)) return found;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("the sync run did not settle");
  };

  // An unpaid organization without a verified card: it runs as before.
  const settled = await fire();
  expect(settled, JSON.stringify(settled)).toMatchObject({ status: "succeeded" });
  const runs = await f.request(f.owner, "GET", `/${f.siteId}/server/runs`);
  expect(runs.json.runs).toHaveLength(1);
  expect(runs.json.runs[0]).toMatchObject({ trigger: "sync" });
  // Metered under the app's workspace: the code's time, never more than the whole run.
  const metered = (await readSitePlatformUsage(db.db, f.scope)).serverRunMs;
  expect(metered).toBeGreaterThanOrEqual(15);
  expect(metered).toBeLessThanOrEqual(runs.json.runs[0].durationMs);
});

/**
 * Make this workspace's Site platform usage writes fail: the first `times`
 * of them, or every one. A sequence counts attempts outside any transaction,
 * so a rolled-back attempt still counts. Returns a function that removes it.
 */
async function failUsageWrites(workspaceId: string, times: number | "always") {
  const name = `fail_usage_${workspaceId.replaceAll("-", "")}`;
  const failNow = times === "always" ? "true" : `nextval('${name}_attempts') <= ${times}`;
  await shared.admin.unsafe(`create sequence ${name}_attempts`);
  await shared.admin.unsafe(
    `create function ${name}() returns trigger language plpgsql security definer as $$
      begin
        if ${failNow} then raise exception 'injected usage write failure'; end if;
        return new;
      end $$`,
  );
  await shared.admin.unsafe(
    `create trigger ${name} before update on site_platform_usage for each row
      when (new.workspace_id = '${workspaceId}') execute function ${name}()`,
  );
  return async () => {
    await shared.admin.unsafe(`drop trigger ${name} on site_platform_usage`);
    await shared.admin.unsafe(`drop function ${name}()`);
    await shared.admin.unsafe(`drop sequence ${name}_attempts`);
  };
}

async function meteredRun(f: Awaited<ReturnType<typeof fixture>>) {
  expect((await f.publish({ ...PLAIN_CODE, egress: ["api.example.com"] })).status).toBe(200);
  f.setOutbound(async () => new Response("x".repeat(1_000)));
  f.setIsolate(async (_run, host) => {
    const fetched = await host("fetch", {
      url: "https://api.example.com/data",
      method: "POST",
      headers: [],
      bodyBase64: Buffer.from("y".repeat(200)).toString("base64"),
    });
    expect(fetched.status, JSON.stringify(fetched.json)).toBe(200);
    await Bun.sleep(30);
    return { bodyBase64: Buffer.from("done").toString("base64") };
  });
  const ran = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" });
  expect(ran.status, JSON.stringify(ran.json)).toBe(200);
  const rows = await shared.admin<{ id: string; status: string; duration_ms: number }[]>`
    select id, status, duration_ms from app_server_runs
    where workspace_id = ${f.scope.workspaceId} order by created_at`;
  expect(rows).toHaveLength(1);
  return { ran, run: { ...rows[0]!, duration_ms: Number(rows[0]!.duration_ms) } };
}

test("a run ends and is metered once when its usage write fails once", async () => {
  resetAppServerInlineCode();
  const f = await fixture();
  const restore = await failUsageWrites(f.scope.workspaceId, 1);
  const totalsBefore = await readSitePlatformTotals(db.db);
  try {
    const { ran, run } = await meteredRun(f);
    expect(ran.json.body).toBe("done");
    // Ended, not left running.
    expect(run.status).toBe("ok");
    // Metered exactly once: the failed attempt counted nothing.
    const usage = await readSitePlatformUsage(db.db, f.scope);
    expect(usage.serverHostCalls).toBe(1);
    expect(usage.serverOutboundBytes).toBe(1_200);
    expect(usage.serverRunMs).toBeGreaterThanOrEqual(30);
    expect(usage.serverRunMs).toBeLessThanOrEqual(run.duration_ms);
    // Once in the Opengeni-wide totals too.
    const totals = await readSitePlatformTotals(db.db);
    expect(totals.serverHostCalls - totalsBefore.serverHostCalls).toBe(1);
    expect(totals.serverOutboundBytes - totalsBefore.serverOutboundBytes).toBe(1_200);
    expect(totals.serverRunMs - totalsBefore.serverRunMs).toBe(usage.serverRunMs);
  } finally {
    await restore();
  }
});

test("a run whose logs hold a NUL character still ends, keeps its logs and is metered", async () => {
  resetAppServerInlineCode();
  const f = await fixture();
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  f.setIsolate(async (_run, host) => {
    const fetched = await host("data.query", { collection: "missing" });
    expect(fetched.status).toBeGreaterThanOrEqual(400);
    await Bun.sleep(20);
    return {
      bodyBase64: Buffer.from("done").toString("base64"),
      logs: "before\u0000after\n",
      error: "failed\u0000here",
    };
  });
  const ran = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/\u0000" });
  expect(ran.status, JSON.stringify(ran.json)).toBe(200);
  const [run] = await shared.admin<{ status: string; logs: string; target: string }[]>`
    select status, logs, target from app_server_runs where workspace_id = ${f.scope.workspaceId}`;
  expect(run!.status).toBe("error");
  expect(run!.logs).toBe("beforeafter\n");
  expect(run!.target).toBe("GET /");
  const usage = await readSitePlatformUsage(db.db, f.scope);
  expect(usage.serverHostCalls).toBe(1);
  expect(usage.serverRunMs).toBeGreaterThanOrEqual(20);
});

test("a run still ends when its usage can't be written at all, and is never metered twice", async () => {
  resetAppServerInlineCode();
  const f = await fixture();
  const restore = await failUsageWrites(f.scope.workspaceId, "always");
  let runId: string;
  try {
    const { ran, run } = await meteredRun(f);
    runId = run.id;
    // The caller gets the code's answer, and the run's end is recorded.
    expect(ran.json.body).toBe("done");
    expect(run.status).toBe("ok");
  } finally {
    await restore();
  }
  expect((await readSitePlatformUsage(db.db, f.scope)).serverHostCalls).toBe(0);
  // Ending it again (a retried finish) meters nothing.
  const again = await finishAppServerRun(
    db.db,
    f.scope,
    {
      id: runId!,
      siteId: f.siteId,
      status: "ok",
      httpStatus: 200,
      durationMs: 50,
      ranMs: 50,
      error: null,
      logs: "",
    },
    30,
  );
  expect(again).toBeNull();
  const usage = await readSitePlatformUsage(db.db, f.scope);
  expect(usage.serverHostCalls).toBe(0);
  expect(usage.serverRunMs).toBe(0);
  // A fetch that outlives the ended run is metered at once, as for any ended run.
  const late = await addAppServerRunOutboundBytes(db.db, f.scope, {
    runId: runId!,
    siteId: f.siteId,
    bytes: 300,
  });
  expect(late?.serverOutboundBytes).toBe(300);
});

test("a sync of code without tools or secrets stores anywhere; once the code reaches shared accounts, only into members", async () => {
  resetAppServerInlineCode();
  const f = await fixture();
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  f.setIsolate(async () => ({
    bodyBase64: Buffer.from(JSON.stringify({ public: true })).toString("base64"),
  }));
  const syncOwner = await f.person([
    ...managerPermissions,
    "scheduled_tasks:manage",
    "scheduled_tasks:run",
  ]);
  // Set for everyone the app reaches.
  const defined = await f.request(syncOwner, "PUT", `/${f.siteId}/data/collections/snapshots`, {
    accessMode: "shared_read",
    audience: "app",
  });
  expect(defined.status, JSON.stringify(defined.json)).toBe(201);
  const created = await f.request(syncOwner, "POST", `/${f.siteId}/syncs`, {
    name: "Snapshot",
    collection: "snapshots",
    tool: { serverId: "opengeni", toolName: "app_server_run" },
    arguments: { path: "/snapshot" },
    recordsPath: "response",
    key: "runId",
    fields: ["runId", "status"],
    schedule: { type: "interval", everySeconds: 900 },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const syncId = String(created.json.id);
  const fire = async (taskId = syncId) => {
    const run = await createScheduledTaskRun(db.db, {
      workspaceId: f.scope.workspaceId,
      taskId,
      triggerType: "scheduled",
      producerKey: `test-fire:${crypto.randomUUID()}`,
    });
    await enqueueAppSyncRun(db.db, { ...f.scope, taskId, runId: run.id });
    for (let pass = 0; pass < 20; pass += 1) {
      await drainAppSyncRuns(f.deps, { limit: 50 });
      const found = (await listScheduledTaskRuns(db.db, f.scope.workspaceId, taskId)).find(
        (item) => item.id === run.id,
      );
      if (found && !["queued", "dispatched", "running"].includes(found.status)) return found;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("the sync run did not settle");
  };
  const stored = await fire();
  expect(stored, JSON.stringify(stored)).toMatchObject({ status: "succeeded" });
  expect(stored.syncSummary?.written).toBe(1);
  // No shared-account data, so the previous release's marks stay untouched.
  expect(
    await shared.admin`select 1 from site_tool_data_sources where site_id = ${f.siteId}`,
  ).toHaveLength(0);

  // Code that now calls tools: its answers may hold shared-account data, so
  // the next run stops before the code runs, and nothing is stored.
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  const before = f.runs.length;
  const refused = await fire();
  expect(refused.status).toBe("failed");
  expect(refused.error).toContain("must be for workspace members only");
  expect(f.runs.length).toBe(before);
  expect(refused.syncSummary?.written ?? 0).toBe(0);

  // Members only: it runs again, and the release before audiences restricts it too.
  const narrowed = await f.request(syncOwner, "PUT", `/${f.siteId}/data/collections/snapshots`, {
    accessMode: "shared_read",
    audience: "members",
  });
  expect(narrowed.status, JSON.stringify(narrowed.json)).toBe(200);
  f.setIsolate(async () => ({ bodyBase64: Buffer.from("{}").toString("base64") }));
  const ran = await fire();
  expect(ran, JSON.stringify(ran)).toMatchObject({ status: "succeeded" });
  expect(
    await shared.admin`select target, (connector = 'vault' and route = 'members') as marker
      from site_tool_data_sources where site_id = ${f.siteId} order by 2, 1`,
  ).toEqual([
    { target: "collection:snapshots", marker: false },
    { target: "collection:snapshots", marker: true },
  ]);

  // A collection whose audience was never set takes the sync as before
  // audiences; its first run makes it members-only before storing, as the
  // release before audiences restricted it with its mark.
  const fresh = await f.request(syncOwner, "PUT", `/${f.siteId}/data/collections/fresh`, {
    accessMode: "shared_read",
  });
  expect(fresh.status, JSON.stringify(fresh.json)).toBe(201);
  const freshSync = await f.request(syncOwner, "POST", `/${f.siteId}/syncs`, {
    name: "Fresh",
    collection: "fresh",
    tool: { serverId: "opengeni", toolName: "app_server_run" },
    arguments: { path: "/snapshot" },
    recordsPath: "response",
    key: "runId",
    fields: ["runId", "status"],
    schedule: { type: "interval", everySeconds: 900 },
  });
  expect(freshSync.status, JSON.stringify(freshSync.json)).toBe(201);
  const freshAudience = async () =>
    (
      await shared.admin<{ audience: string | null }[]>`
        select audience from site_data_collections where site_id = ${f.siteId} and name = 'fresh'`
    )[0]?.audience;
  // Saving narrows nothing.
  expect(await freshAudience()).toBeNull();
  const claimed = await fire(String(freshSync.json.id));
  expect(claimed, JSON.stringify(claimed)).toMatchObject({ status: "succeeded" });
  expect(claimed.syncSummary?.written).toBe(1);
  expect(await freshAudience()).toBe("members");
});
