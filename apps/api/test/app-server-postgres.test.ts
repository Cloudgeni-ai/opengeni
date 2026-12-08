import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  APP_SERVER_CODE_REQUIRED_CODE,
  APP_SERVER_RUN_TOKEN_HEADER,
  appServerHostSuffix,
  type AccessGrant,
  type AppServerGatewayRunRequest,
  type AppServerGatewayRunResult,
} from "@opengeni/contracts";
import type { ObjectStorageDependency, SessionWorkflowClient } from "@opengeni/core";
import {
  createDb,
  createOrganizationApiKey,
  createSession,
  createWorkspace,
  ensureExternalIdentity,
  addAppServerRunOutboundBytes,
  readSitePlatformUsage,
  recordCardVerification,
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
  appServerRuns,
  resetAppServerInlineCode,
  runAppServer,
  testAppServer,
  type AppServerDeps,
} from "../src/app-server/service";
import { resetAppServerStandingCache } from "../src/app-server/admission";
import { signSiteGatewayRequest } from "../src/site-publishing/gateway-signature";
import { liveMemberGrant } from "../src/app-data-audience";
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

test("only a live member manager sees the run logs or errors of code with tools", async () => {
  const f = await fixture();
  expect((await f.publish(SERVER_CODE)).status).toBe(200);
  f.setIsolate(async (_run, host) => {
    const called = await host("tools.call", { tool: "linear/list_issues", arguments: {} });
    return { logs: `got ${JSON.stringify(called.json.result)}\n`, error: "Shared issue failed" };
  });
  await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/issues?team=ENG" });
  const visible = await f.request(f.owner, "GET", `/${f.siteId}/server/runs`);
  expect(visible.json.runs[0].logs).toContain("Shared issue");

  // A manager without a person (the organization key used directly) isn't a member.
  const hidden = await f.request(f.key, "GET", `/${f.siteId}/server/runs`);
  expect(hidden.status, JSON.stringify(hidden.json)).toBe(200);
  expect(hidden.json.runs[0]).toMatchObject({ logs: "", target: "GET" });
  expect(JSON.stringify(hidden.json)).not.toContain("Shared issue");
  expect(JSON.stringify(hidden.json)).not.toContain("team=ENG");
  const status = await f.request(f.key, "GET", `/${f.siteId}/server/status`);
  expect(JSON.stringify(status.json)).not.toContain("Shared issue");
});

test("code with tools stores only into members-only collections, which only live members read", async () => {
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
  expect(defined.json.collection?.audience ?? defined.json.audience).toBe("app");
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

  // A collection for everyone the app reaches can't take shared-account data.
  await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/refresh" });
  expect(wrote?.status, JSON.stringify(wrote?.json)).toBe(403);
  expect(JSON.stringify(wrote?.json)).toContain("members");
  const empty = await f.request(f.owner, "POST", `/${f.siteId}/data/query`, {
    collection: "issues",
  });
  expect(empty.json.records).toEqual([]);

  // Members only: the write lands.
  expect((await define({ audience: "members" })).status).toBe(200);
  await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/refresh" });
  expect(wrote?.status, JSON.stringify(wrote?.json)).toBe(200);
  // During a rolling deploy the previous release restricts it by its own mark.
  const marks = await shared.admin<{ target: string }[]>`
    select target from site_tool_data_sources where site_id = ${f.siteId}`;
  expect(marks.map((row) => row.target)).toEqual(["collection:issues"]);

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

  // Any live member reads it, with or without the connection.
  for (const who of [f.member, await f.person(viewerPermissions)]) {
    const read = await f.request(who, "POST", `/${f.siteId}/data/query`, {
      collection: "issues",
    });
    expect(read.status, JSON.stringify(read.json)).toBe(200);
    expect(read.json.records[0].data).toEqual({ title: "Shared" });
  }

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
    return {};
  });
  const ran = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" });
  expect(ran.status, JSON.stringify(ran.json)).toBe(200);
  const runs = await f.request(f.owner, "GET", `/${f.siteId}/server/runs`);
  const [run] = runs.json.runs;
  const usage = await readSitePlatformUsage(db.db, f.scope);
  expect(usage.serverHostCalls).toBe(1);
  expect(usage.serverOutboundBytes).toBe(1_200);
  expect(usage.serverRunMs).toBe(run.durationMs);
  // A fetch that outlives its run is metered at once.
  const late = await addAppServerRunOutboundBytes(db.db, f.scope, {
    runId: run.id,
    siteId: f.siteId,
    bytes: 300,
  });
  expect(late?.serverOutboundBytes).toBe(1_500);
  // Shown with the other meters.
  const view = await f.app.request(`/v1/workspaces/${f.scope.workspaceId}/site-platform-usage`, {
    headers: f.owner.headers,
  });
  expect(view.status).toBe(200);
  const meters = ((await view.json()) as { meters: Array<{ meter: string; used: number }> }).meters;
  expect(meters.find((meter) => meter.meter === "server_outbound_bytes")?.used).toBe(1_500);
  expect(meters.find((meter) => meter.meter === "server_host_calls")?.used).toBe(1);
});

test("an unpaid organization runs server code only once it has a verified card", async () => {
  resetAppServerInlineCode();
  resetAppServerStandingCache();
  const f = await fixture({ subscriptionPlansEnabled: true });
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  const refused = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" });
  expect(refused.status, JSON.stringify(refused.json)).toBe(402);
  expect(refused.json.error.details.reason).toBe("standing_required");
  // Refused before anything ran or counted.
  expect(f.sent).toEqual([]);
  expect((await f.request(f.owner, "GET", `/${f.siteId}/server/runs`)).json.runs).toEqual([]);
  await recordCardVerification(db.db, {
    accountId: f.scope.accountId,
    subjectId: f.owner.subjectId,
    provider: "stripe:test",
    customerId: "cus_test",
    paymentMethodId: "pm_test",
    setupIntentId: `seti_${crypto.randomUUID()}`,
    setupIntentCreatedAt: new Date(),
    fingerprint: `fp_${crypto.randomUUID()}`,
    brand: "visa",
    last4: "4242",
  });
  resetAppServerStandingCache();
  const ran = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" });
  expect(ran.status, JSON.stringify(ran.json)).toBe(200);
  resetAppServerStandingCache();
});

test("in credits mode a workspace past its server code allowance without credits is refused", async () => {
  resetAppServerInlineCode();
  const f = await fixture({
    sitesPlatformBillingMode: "credits",
    sitesPlatformAllowanceServerRunMs: 0,
  });
  expect((await f.publish(PLAIN_CODE)).status).toBe(200);
  const refused = await f.request(f.member, "POST", `/${f.siteId}/server`, { path: "/" });
  expect(refused.status, JSON.stringify(refused.json)).toBe(402);
  expect(refused.json.error.details).toMatchObject({
    reason: "app_usage_exhausted",
    meter: "server_run_ms",
  });
  expect(f.sent).toEqual([]);
});
