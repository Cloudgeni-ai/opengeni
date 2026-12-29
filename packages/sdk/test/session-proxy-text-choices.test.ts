import { describe, expect, test } from "bun:test";
import { deepStrictEqual } from "node:assert/strict";
import type { ConnectAccount, ConnectAttempt, ConnectProvider } from "@opengeni/connect";
import {
  SaveComposerDraftRequest,
  SessionEvent,
  SubmitComposerDraftRequest,
  ToolActionReview,
} from "@opengeni/contracts";
import { OpenGeniBrowserClient, createTextChoiceFetch } from "../src/browser";
import { OpenGeniEmbeddingClient } from "../src/embedding-client";
import {
  createSessionProxyHandler,
  type SessionProxyHandlerOptions,
  type TextChoiceInput,
  type TextChoices,
} from "../src/session-proxy";
import { parseSseStream } from "../src/sse";
import { textChoiceFeatures } from "../src/text-choice-features";
import { createSiteToolBridge } from "../src/site-tool-bridge";
import { makeEvent, SESSION_ID, sseBlock, WORKSPACE_ID } from "./helpers";

const baseUrl = "https://example.test/chat";
const root = `/workspaces/${WORKSPACE_ID}`;
const chat = `${root}/sessions/${SESSION_ID}`;
const turnId = "33333333-3333-4333-8333-333333333333";
const hidden = "private-engine-name";
const policy = { model: hidden, reasoningEffort: "xhigh", latencyMode: "fast" } as const;
const internal = {
  ...policy,
  accountId: hidden,
  metadata: { private: hidden },
  usage: { tokens: 13 },
  future: hidden,
};
const session = {
  ...internal,
  id: SESSION_ID,
  workspaceId: WORKSPACE_ID,
  status: "running",
  lastSequence: 2,
};
const turn = {
  ...internal,
  id: turnId,
  sessionId: SESSION_ID,
  source: "user",
  prompt: "Hello",
  version: 4,
  initiator: { kind: "subject", subjectId: "reader", label: hidden },
  initiatorContext: internal,
};
const draft = {
  ...internal,
  text: "saved",
  revision: 9,
  sourceTurnId: null,
  resources: [],
  updatedAt: null,
};
const queue = {
  ...internal,
  version: 3,
  items: [turn],
  pendingInputs: [{ kind: "background_command_result", sourceId: hidden, summary: hidden }],
  effectiveControl: { ...internal, state: "active", controlEtag: "current" },
};
const accepted = makeEvent(1, "user.message", { ...internal, text: "Hello" });
const result = {
  ...internal,
  accepted,
  turn,
  draft,
  receipt: { ...internal, id: "receipt" },
  routing: "queued_for_execution",
  replay: true,
};
const choices = [
  { id: "a", label: "Quick", available: true },
  { id: "b", label: "Detailed", available: true },
  { id: "c", label: "Old", available: false },
];
type Row = Record<string, unknown>;

function setup(
  answer: (path: string, body: Row, query: URLSearchParams, headers: Headers) => Response,
  overrides: Partial<TextChoices> = {},
  options: Partial<SessionProxyHandlerOptions> = {},
  speedChoices?: Parameters<typeof createTextChoiceFetch>[0]["speedChoices"],
) {
  const attempts: TextChoiceInput[] = [];
  const upstream: Row[] = [];
  const wire: string[] = [];
  const service = new OpenGeniEmbeddingClient({
    baseUrl: "https://api.example.test",
    apiKey: "test-key",
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const body =
        request.headers.get("content-type") === "application/octet-stream"
          ? { bytes: Array.from(new Uint8Array(await request.arrayBuffer())) }
          : JSON.parse((await request.text()) || "{}");
      upstream.push(body);
      const url = new URL(request.url);
      return answer(url.pathname, body, url.searchParams, request.headers);
    },
  });
  const handler = createSessionProxyHandler(service, {
    resolve: () => ({ user: "viewer", workspaceId: WORKSPACE_ID }),
    createSession: ({ initialMessage }) => ({ initialMessage, ...policy }),
    textChoices: {
      catalog: async () => ({
        choices: choices.map((c) => ({ ...c, ...internal })),
        defaultChoiceId: "a",
        ...internal,
      }),
      resolve(input) {
        attempts.push(input);
        return input.choiceId === null ? "inherit" : policy;
      },
      identify: async (input) => (input.kind === "session" ? "a" : "b"),
      ...overrides,
    },
    ...options,
  });
  const relayFetch = createTextChoiceFetch({
    baseUrl,
    speedChoices,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      wire.push(request.url, await request.clone().text());
      const response = await handler(request);
      if (!response.headers.get("content-type")?.includes("event-stream"))
        wire.push(await response.clone().text());
      return response;
    },
  });
  const browser = new OpenGeniBrowserClient({ baseUrl, fetch: relayFetch });
  const call = (path: string, body?: Row, method = body ? "POST" : "GET") =>
    handler(
      new Request(`${baseUrl}/v1/text-choices${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
  return { handler, browser, attempts, upstream, wire, call, service, relayFetch };
}

function checkPublic(text: string) {
  expect(text).not.toContain(hidden);
  expect(text).not.toMatch(
    /"(?:model|models|provider|accountId|usage|metadata|tokens|reasoningEffort|latencyMode|future)"\s*:/,
  );
}

describe("text choices relay", () => {
  test("only the host can enable chat features, and a separate creator owns new sessions", async () => {
    const old = setup(() => Response.json(internal));
    for (const path of [
      `${root}/machines`,
      `${root}/browser-sessions`,
      `${root}/interaction-interventions`,
      `${root}/connect/accounts`,
      `${root}/user-resource-authorities?scope=user&resourceKind=connected_machine`,
      `${root}/artifacts/${turnId}`,
      `${root}/published-artifacts/${turnId}`,
      `${root}/tools/catalog`,
      `${chat}/artifacts/${turnId}/content`,
    ])
      expect((await old.call(path)).status).toBe(404);
    expect((await old.call(`${chat}/fs/read`, {})).status).toBe(404);
    expect((await old.call(`${chat}/visibility`, {}, "PUT")).status).toBe(404);
    await expect(old.browser.listMachines(WORKSPACE_ID)).rejects.toMatchObject({ status: 404 });
    expect(old.upstream).toHaveLength(0);
    expect(() =>
      setup(() => Response.json({}), { features: textChoiceFeatures("sharing") }),
    ).toThrow("Sharing requires");
    expect(() => setup(() => Response.json({}), { existingSessionsOnly: true })).toThrow();
    const f = setup(
      () => Response.json({ ...internal, sessionCreation: true }),
      { existingSessionsOnly: true, features: textChoiceFeatures("sharing") },
      { createSession: undefined },
    );
    expect((await f.call(`${root}/sessions`, { initialMessage: "hi" })).status).toBe(404);
    expect(f.upstream).toHaveLength(0);
    expect(await f.browser.getClientConfig()).toMatchObject({
      sessionCreation: false,
      chatConnections: false,
    });
    checkPublic(f.wire.join("\n"));
  });

  test("stock chat offers file links and inline previews only for their own opt-ins, never the editor", async () => {
    for (const feature of ["apps", "fileReads", "artifacts", null] as const) {
      const f = setup(
        () =>
          Response.json({
            ...internal,
            sandboxFiles: true,
            appPreviews: true,
            artifacts: internal,
          }),
        feature ? { features: textChoiceFeatures(feature) } : {},
      );
      const config = await f.browser.getClientConfig();
      expect(config.sandboxFiles).toBe(feature === "fileReads");
      expect(config.artifacts).toBe(feature === "apps" ? undefined : false);
      expect(config.chatConnections).toBe(false);
      checkPublic(f.wire.join("\n"));
    }
  });

  test("app snapshots pin display HTML, without returning source, history or wrong-version data", async () => {
    const app = `${root}/published-artifacts/${turnId}`;
    const version = {
      ...internal,
      id: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      artifactId: turnId,
      requestedTools: [{ serverId: "public", toolName: "lookup", future: hidden }],
      revision: 3,
    };
    let wrong = false;
    const f = setup(
      (path) => {
        if (path.endsWith("/html"))
          return wrong
            ? Response.json(internal)
            : new Response("<p>Hi</p>", {
                headers: {
                  "content-type": "text/html; charset=utf-8",
                  "x-opengeni-provider": hidden,
                },
              });
        if (path.endsWith("/content"))
          return Response.json({
            ...version,
            versionId: wrong ? turnId : SESSION_ID,
            source: internal,
            contentType: "text/html",
            html: "<p>Hi</p>",
          });
        return Response.json({
          artifact: {
            ...internal,
            id: turnId,
            workspaceId: WORKSPACE_ID,
            status: "active",
            currentVersion: version,
          },
          versions: [version],
          events: [internal],
        });
      },
      { features: textChoiceFeatures("apps") },
    );
    const detail = await f.browser.getWorkspaceArtifact(WORKSPACE_ID, turnId);
    expect(detail.artifact.currentVersion?.id).toBe(SESSION_ID);
    expect(detail.artifact.currentVersion?.requestedTools).toEqual([
      { serverId: "public", toolName: "lookup" },
    ]);
    expect(detail.events).toEqual([]);
    expect(
      await f.browser.getWorkspaceArtifactHtml(WORKSPACE_ID, turnId, { versionId: SESSION_ID }),
    ).toBe("<p>Hi</p>");
    const html = await f.call(`${app}/html?versionId=${SESSION_ID}`);
    expect(html.headers.get("content-disposition")).toBe("attachment");
    expect(html.headers.get("content-security-policy")).toBe("sandbox");
    expect(html.headers.has("x-opengeni-provider")).toBe(false);
    const content = await f.call(`${app}/content?versionId=${SESSION_ID}`);
    checkPublic(await content.text());
    expect((await f.call(`${app}/content`)).status).toBe(404);
    expect((await f.call(`${app}/content?versionId=a&versionId=b`)).status).toBe(404);
    wrong = true;
    for (const part of ["html", "content"])
      expect((await f.call(`${app}/${part}?versionId=${SESSION_ID}`)).status).toBe(502);
    checkPublic(f.wire.join("\n"));
  });

  test("app bridge retains immutable frame scope through the public fetch adapter, including binary files", async () => {
    const received: Headers[] = [];
    const f = setup(
      (path, _body, query, headers) => {
        received.push(headers);
        if (path.endsWith("/sessions")) {
          expect(query.get("originSiteId")).toBe(turnId);
          return Response.json([session]);
        }
        if (path.endsWith("/files")) return Response.json({ ...internal, id: "file" });
        return Response.json({
          ...internal,
          records: [{ ...internal, id: "record", data: { quantity: 2 } }],
          nextCursor: null,
        });
      },
      { features: textChoiceFeatures("apps") },
    );
    const bridge = createSiteToolBridge({
      workspaceId: WORKSPACE_ID,
      artifactId: turnId,
      siteVersionId: SESSION_ID,
      requestedTools: [],
      workspaceTools: f.browser.tools.forWorkspace(WORKSPACE_ID),
      callTool: async () => {
        throw new Error("unexpected");
      },
      fetchResponse: async (path, init) =>
        f.relayFetch(`${baseUrl}${path}`, init) as Promise<Response>,
    });
    const message = {
      type: "opengeni.site.http" as const,
      requestId: "one",
      path: "/v1/workspaces/site-host/sessions?originSiteId=current",
      method: "GET",
      headers: [["x-opengeni-site-id", "other"]] as [string, string][],
    };
    const signal = new AbortController().signal;
    const list = await bridge.fetch!(message, signal);
    expect(await list.json()).toMatchObject([{ id: SESSION_ID, model: "a" }]);
    const path = "/v1/workspaces/site-host/published-artifacts/current";
    const page = await bridge.fetch!(
      {
        ...message,
        method: "POST",
        path: `${path}/data/query`,
        headers: [["content-type", "application/json"]],
        body: JSON.stringify({ collection: "items" }),
      },
      signal,
    );
    expect(await page.json()).toEqual({
      records: [{ id: "record", data: { quantity: 2 } }],
      nextCursor: null,
    });
    const upload = await bridge.fetch!(
      {
        ...message,
        method: "POST",
        path: `${path}/files?name=test`,
        headers: [["content-type", "application/octet-stream"]],
        body: new Uint8Array([0, 255, 3]).buffer,
      },
      signal,
    );
    expect(await upload.json()).toEqual({ id: "file" });
    expect(f.upstream.at(-1)).toEqual({ bytes: [0, 255, 3] });
    expect(received).toHaveLength(3);
    for (const h of received) {
      expect(h.get("x-opengeni-site-id")).toBe(turnId);
      expect(h.get("x-opengeni-site-version")).toBe(SESSION_ID);
      expect(h.get("x-opengeni-site-frame")).toBe("1");
      expect(h.get("x-opengeni-site-frame-id")).toBe(received[0]!.get("x-opengeni-site-frame-id"));
    }
    const app = `${root}/published-artifacts/${turnId}`;
    expect((await f.call(`${app}/data/query`, {})).status).toBe(404);
    expect((await f.call(`${app}/data/collections/items/reset`, {})).status).toBe(404);
    for (const endpoint of [`${app}/data/write`, `${chat}/retry`]) {
      const denied = await f.handler(
        new Request(`${baseUrl}/v1/text-choices${endpoint}`, {
          method: "POST",
          body: "{}",
          headers: {
            "x-opengeni-site-id": SESSION_ID,
            "x-opengeni-site-version": turnId,
            "x-opengeni-site-frame": "1",
            "x-opengeni-site-frame-id": "frame",
          },
        }),
      );
      expect(denied.status).toBe(404);
    }
    expect(f.upstream).toHaveLength(3);
    checkPublic(f.wire.join("\n"));
  });

  test("the app gateway resolves before execution, pins the approved identity and projects results once", async () => {
    const identity = { serverId: "public", toolName: "lookup" };
    const other = { serverId: "private", toolName: hidden };
    const entry = {
      identity,
      modelName: "public__lookup",
      codemodePath: ["public", "lookup"],
      inputSchema: { type: "object" },
      source: "mcp" as const,
      approval: "none" as const,
    };
    const digest = "a".repeat(64);
    const tool = { version: 1 as const, definitionDigest: digest, entry };
    const newerTool = {
      ...tool,
      future: hidden,
      entry: { ...entry, identity: { ...identity, future: hidden } },
    };
    const invoked: string[] = [];
    const toolResult = {
      content: [{ type: "text", text: hidden }],
      structuredContent: { ...internal, quantity: 2 },
      _meta: internal,
    };
    const f = setup(
      (path, body) => {
        const end = path.split("/").at(-1)!;
        invoked.push(end);
        if (end === "catalog")
          return Response.json({
            version: 1,
            accountId: SESSION_ID,
            workspaceId: WORKSPACE_ID,
            generation: 1,
            createdAt: "2026-01-01T00:00:00Z",
            digest,
            accounts: { [identity.serverId]: digest },
            entries: [
              entry,
              { ...entry, identity: other, codemodePath: ["private", "other"], modelName: "other" },
            ],
          });
        if (end === "manifest") return Response.json({ version: 1, digest, tools: [newerTool] });
        if (end === "resolve")
          return Response.json(
            JSON.stringify(body).includes("private")
              ? { ...tool, entry: { ...entry, identity: other } }
              : newerTool,
          );
        if (end === "calls")
          return Response.json({
            operationId: turnId,
            catalogDigest: digest,
            result: toolResult,
            future: hidden,
          });
        if (end !== "invoke") throw new Error("unexpected tool route");
        return Response.json({
          operationId: body.operationId,
          tool: newerTool,
          result: toolResult,
          future: hidden,
        });
      },
      {
        features: textChoiceFeatures("apps"),
        appTools: {
          identities: () => [identity],
          project: (id, output) => {
            expect(id).toEqual(identity);
            return { structuredContent: { quantity: output.structuredContent?.quantity } };
          },
        },
      },
    );
    const api = `${root}/tools`;
    const req = {
      target: { path: ["public", "lookup"] },
      arguments: {},
      operationId: turnId,
      siteArtifactId: turnId,
      siteVersionId: SESSION_ID,
    };
    const tools = f.browser.tools.forWorkspace(WORKSPACE_ID);
    const catalog = await tools.$catalog();
    expect(catalog.entries).toEqual([entry]);
    expect(catalog).not.toHaveProperty("accountId");
    expect(catalog).not.toHaveProperty("accounts");
    expect(
      (
        await tools.$manifest!({
          identities: [identity],
          siteArtifactId: turnId,
          siteVersionId: SESSION_ID,
        })
      ).tools,
    ).toEqual([tool]);
    const answer = await tools.$invoke!(req);
    expect(answer.tool).toEqual(tool);
    expect(answer.result).toEqual({ content: [], structuredContent: { quantity: 2 } });
    expect(f.upstream.at(-2)).toEqual({
      target: req.target,
      siteArtifactId: req.siteArtifactId,
      siteVersionId: req.siteVersionId,
    });
    expect(f.upstream.at(-1)).toEqual({ ...req, expectedDefinitionDigest: digest });
    expect(invoked).toEqual(["catalog", "manifest", "resolve", "invoke"]);
    const call = await f.call(`${api}/calls`, {
      operationId: turnId,
      catalogDigest: digest,
      identity,
      arguments: {},
    });
    expect(call.status).toBe(200);
    checkPublic(await call.text());
    expect((await f.call(`${api}/invoke`, { ...req, future: true })).status).toBe(404);
    expect(
      (await f.call(`${api}/invoke`, { ...req, expectedDefinitionDigest: "b".repeat(64) })).status,
    ).toBe(409);
    expect(
      (await f.call(`${api}/invoke`, { ...req, target: { path: ["private", "other"] } })).status,
    ).toBe(404);
    expect((await f.call(`${api}/invoke`, { ...req, target: { identity: other } })).status).toBe(
      404,
    );
    expect(
      (
        await f.call(`${api}/calls`, {
          operationId: turnId,
          catalogDigest: digest,
          identity: other,
          arguments: {},
        })
      ).status,
    ).toBe(404);
    expect((await f.call(`${api}/approvals`, req)).status).toBe(404);
    expect(invoked.filter((x) => x === "invoke" || x === "calls")).toEqual(["invoke", "calls"]);
    const disabled = setup(() => Response.json(internal), { features: textChoiceFeatures("apps") });
    expect((await disabled.call(`${api}/invoke`, req)).status).toBe(404);
    expect(disabled.upstream).toHaveLength(0);
    checkPublic(f.wire.join("\n"));
  });

  test("a withheld result, missing reply or transport failure never invites another tool execution", async () => {
    const identity = { serverId: "public", toolName: "save" };
    const catalogDigest = "a".repeat(64);
    const body = { operationId: turnId, catalogDigest, identity, arguments: {} };
    for (const reply of [
      () => Response.json({ operationId: turnId, catalogDigest, result: { content: [] } }),
      () => new Response(null, { status: 204 }),
      () => new Response(hidden, { status: 502 }),
      () =>
        Response.json(
          { error: { message: hidden, outcomeUnknown: true, retryable: true } },
          { status: 409 },
        ),
    ]) {
      const f = setup(reply, {
        features: textChoiceFeatures("apps"),
        appTools: { identities: () => [identity], project: () => null },
      });
      const response = await f.call(`${root}/tools/calls`, body);
      expect(response.ok).toBe(false);
      const wire = await response.text();
      checkPublic(wire);
      expect(JSON.parse(wire).error).toMatchObject({ outcomeUnknown: true, retryable: false });
      expect(f.upstream).toEqual([body]);
    }
  });

  test("browser intervention decisions bind the actual originating chat before forwarding", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const entry = {
      id: turnId,
      accountId: WORKSPACE_ID,
      workspaceId: WORKSPACE_ID,
      resourceKind: "browser_session",
      resourceId: SESSION_ID,
      targetId: "page",
      controllerGeneration: "one",
      targetGeneration: "one",
      documentGeneration: null,
      kind: "confirmation",
      reason: "Continue?",
      status: "open",
      authRunId: null,
      originatingSessionId: SESSION_ID,
      originatingTurnId: null,
      originatingAttemptId: null,
      originatingToolOperationId: null,
      responseActorSubjectId: hidden,
      future: hidden,
      version: 1,
      operationId: turnId,
      expiresAt: now,
      createdAt: now,
      updatedAt: now,
      settledAt: null,
    };
    const foreign = { ...entry, originatingSessionId: turnId };
    const computer = { ...entry, resourceKind: "computer_session" };
    const decision = { operationId: turnId, expectedVersion: 1, outcome: "completed" as const };
    const forwarded: string[] = [];
    let current = entry;
    const f = setup(
      (path, body, _query, headers) => {
        expect(headers.get("x-opengeni-external-actor")).toContain("viewer");
        if (path.endsWith("/resolve")) {
          expect(body).toEqual(decision);
          return Response.json({
            intervention: { ...entry, status: "completed" },
            operationId: turnId,
            replayed: false,
          });
        }
        return Response.json(
          path.endsWith(turnId) ? current : { interventions: [entry, foreign, computer] },
        );
      },
      { features: textChoiceFeatures("browserViewer") },
      {
        authorizeSession: (id) => id === SESSION_ID,
        afterForward(route) {
          if (route.method === "POST") forwarded.push(route.sessionId!);
        },
      },
    );
    const list = await f.browser.listInteractionInterventions(WORKSPACE_ID);
    expect(list.interventions.map((i) => i.originatingSessionId)).toEqual([SESSION_ID]);
    const resolve = () => f.browser.resolveInteractionIntervention(WORKSPACE_ID, turnId, decision);
    for (current of [
      foreign,
      computer,
      { ...entry, workspaceId: turnId },
      { ...entry, id: SESSION_ID },
    ]) {
      await expect(resolve()).rejects.toMatchObject({ status: 404 });
    }
    current = entry;
    expect(f.upstream.every((body) => Object.keys(body).length === 0)).toBe(true);
    expect(forwarded).toEqual([]);
    expect((await resolve()).intervention.status).toBe("completed");
    expect(forwarded).toEqual([SESSION_ID]);
    expect(f.upstream.at(-1)).toEqual(decision);
    checkPublic(f.wire.join("\n"));
  });

  test("browser inventory, tabs, viewer grants and action receipts share the actor but not private metadata", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const association = {
      sessionId: SESSION_ID,
      turnId: null,
      attemptId: null,
      relationship: "created",
      actorSubjectId: hidden,
      lastUsedAt: now,
    };
    const item = {
      id: turnId,
      accountId: WORKSPACE_ID,
      workspaceId: WORKSPACE_ID,
      name: "Review",
      lifecycle: "active",
      placement: { kind: "sandbox_group", sandboxGroupId: SESSION_ID, future: hidden },
      controller: null,
      driverId: "chromium",
      engine: "chromium",
      engineVersion: null,
      headless: true,
      identityId: null,
      baseRevisionId: null,
      networkRouteId: null,
      linkedComputerSessionId: null,
      capabilities: {
        semanticObservation: true,
        screenshots: true,
        liveFrames: true,
        humanInput: true,
        tabs: true,
        downloads: false,
        uploads: false,
        clipboard: true,
        permissions: false,
        diagnostics: false,
        rawCdp: false,
        linkedComputer: false,
        privateCheckpoint: false,
        identityPublication: false,
        parallelTargets: false,
      },
      associations: [association, { ...association, sessionId: turnId }],
      createdBySubjectId: hidden,
      createdAt: now,
      lastUsedAt: now,
      failureCode: null,
    };
    const binding = { browserSessionId: turnId, controllerGeneration: "one" };
    const tab = {
      ...binding,
      id: "tab",
      targetGeneration: "one",
      documentGeneration: "one",
      kind: "page" as const,
      title: "Test",
      url: "https://example.test/",
      selected: true,
      attached: true,
      createdAt: now,
    };
    const observation = {
      protocolVersion: 1,
      observationId: "one",
      browserSessionId: turnId,
      target: tab,
      frameId: "one",
      semantic: {
        kind: "snapshot",
        roots: [
          {
            ref: "x",
            role: "div",
            states: [],
            actions: [],
            native: { platform: "dom", data: internal },
          },
        ],
        nodeCount: 1,
      },
      screenshot: null,
      focusedRef: null,
      changedRegions: [],
      diagnostics: {
        consoleErrorCount: 0,
        failedRequestCount: 0,
        downloadCount: 0,
        pageErrorCount: 0,
      },
      dialog: null,
      observedAt: now,
    };
    const inventory = { ...binding, targets: [tab] };
    const attachment = {
      ...binding,
      targetId: "tab",
      expiresAt: now,
      stream: {
        kind: "direct_websocket" as const,
        url: "wss://example.test/view",
        protocols: ["binary", "ticket"],
      },
    };
    let checks = 0;
    const f = setup(
      (path, body) => {
        if (path.endsWith("/browser-sessions"))
          return Response.json({ revision: 4, sessions: [item, { ...item, id: SESSION_ID }] });
        if (path.endsWith("/attachments")) return Response.json(attachment);
        if (path.endsWith("/heartbeat")) return Response.json({ ...binding, alive: true });
        if (path.endsWith("/actions"))
          return Response.json({
            ...binding,
            protocolVersion: 1,
            operationId: SESSION_ID,
            targetId: "tab",
            state: "failed",
            dispatchedAt: now,
            settledAt: now,
            observation,
            error: { code: "target_stale", message: hidden, retryable: true, details: internal },
          });
        if ((path.endsWith("/targets") && !body.url) || path.endsWith("/tab"))
          return Response.json(inventory);
        if (path.includes("/targets")) return Response.json(observation);
        return Response.json(item);
      },
      { features: textChoiceFeatures("browserViewer") },
      {
        authorizeSession: (id) => {
          checks++;
          return id === SESSION_ID;
        },
      },
    );
    const b = f.browser;
    expect(
      (await b.listBrowserSessions(WORKSPACE_ID)).sessions.map((s) =>
        s.associations.map((a) => a.sessionId),
      ),
    ).toEqual([[SESSION_ID], [SESSION_ID]]);
    expect(checks).toBe(2);
    await expect(
      b.listBrowserSessions(WORKSPACE_ID, { associatedSessionId: turnId }),
    ).rejects.toMatchObject({ status: 404 });
    expect((await b.getBrowserSession(WORKSPACE_ID, turnId)).name).toBe("Review");
    expect(await b.listBrowserTargets(WORKSPACE_ID, turnId)).toEqual(inventory);
    expect((await b.selectBrowserTarget(WORKSPACE_ID, turnId, "tab")).target).toEqual(tab);
    expect((await b.openBrowserTarget(WORKSPACE_ID, turnId, { url: tab.url })).target).toEqual(tab);
    expect((await b.observeBrowserTarget(WORKSPACE_ID, turnId, "tab")).semantic).toBeNull();
    expect(await b.attachBrowserSession(WORKSPACE_ID, turnId, { targetId: "tab" })).toEqual(
      attachment,
    );
    expect((await b.heartbeatBrowserSession(WORKSPACE_ID, turnId)).alive).toBe(true);
    const receipt = await b.actInBrowser(WORKSPACE_ID, turnId, {
      targetId: "tab",
      operationId: SESSION_ID,
      action: { type: "press", key: "Enter" },
    });
    expect(receipt.error?.code).toBe("target_stale");
    expect(await b.closeBrowserTarget(WORKSPACE_ID, turnId, "tab")).toEqual(inventory);
    expect((await f.call(`${root}/browser-sessions/${SESSION_ID}`)).status).toBe(502);
    expect((await f.call(`${root}/browser-sessions/${turnId}/diagnostics`)).status).toBe(404);
    const denied = setup(
      () => Response.json(attachment),
      { features: textChoiceFeatures("browserViewer") },
      { interactionViewerOrigin: "https://example.test" },
    );
    await expect(
      denied.browser.attachBrowserSession(WORKSPACE_ID, turnId, { targetId: "tab" }),
    ).rejects.toMatchObject({ status: 403 });
    expect(denied.upstream).toHaveLength(0);
    checkPublic(f.wire.join("\n"));
  });

  test("interaction invalidations keep the SDK cursor and discard unrelated frames", async () => {
    const event = {
      type: "workspace.interaction.changed" as const,
      workspaceId: WORKSPACE_ID,
      sequence: 8,
      revision: 8,
      occurredAt: "2026-01-01T00:00:00Z",
    };
    const f = setup(
      (_path, _body, query) => {
        expect(query.get("after")).toBe("7");
        return new Response(
          [
            { ...event, workspaceId: turnId },
            { ...event, type: "workspace.control.cursor" },
            { ...event, ...internal },
          ]
            .map((v) => `data: ${JSON.stringify(v)}\n\n`)
            .join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
      { features: textChoiceFeatures("browserViewer") },
    );
    const stream = f.browser.streamWorkspaceInteractionRevisions(WORKSPACE_ID, { after: 7 });
    try {
      expect((await stream.next()).value).toEqual(event);
    } finally {
      await stream.return();
    }
  });

  test("Connect keeps revision, request identity and ordinary setup steps, not raw errors or disconnect metadata", async () => {
    const provider: ConnectProvider = {
      id: "gmail",
      label: "Mail",
      family: "email",
      readiness: "available",
      ownership: ["personal"],
      setup: ["oauth"],
    };
    const account: ConnectAccount = {
      id: turnId,
      providerId: provider.id,
      ownership: "personal",
      version: 4,
      label: "Inbox",
      status: "connected",
    };
    const attempt = {
      id: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      providerId: provider.id,
      ownership: "personal",
      revision: 2,
      state: "requires_user_action",
      credentialsCommitted: false,
      integrationInstalled: false,
      completionRequirement: "connection",
      nextAction: { type: "authorize", url: "https://example.test/login" },
      expiresAt: "2026-01-01T00:00:00Z",
    } satisfies ConnectAttempt;
    const f = setup(
      (path, body, query) => {
        if (path.endsWith("/catalog")) return Response.json([{ ...provider, iconUrl: hidden }]);
        if (path.endsWith("/accounts")) return Response.json([{ ...account, future: hidden }]);
        if ((path.endsWith("/attempts") && !body.providerId) || path.endsWith("/finish"))
          return Response.json([
            { ...attempt, future: hidden, nextAction: { ...attempt.nextAction, future: hidden } },
          ]);
        if (path.endsWith("/cancel"))
          return Response.json({ ...attempt, state: "cancelled", nextAction: { type: "none" } });
        if (path.endsWith("/advance"))
          return Response.json({
            ...attempt,
            error: { code: "setup_failed", retryable: true, message: hidden },
          });
        if (path.includes("/connections/")) {
          expect(query.get("expectedVersion")).toBe("4");
          return Response.json(internal);
        }
        return Response.json(attempt);
      },
      { features: textChoiceFeatures("connections") },
    );
    const c = f.browser.connectTransport();
    expect(await c.catalog(WORKSPACE_ID)).toEqual([provider]);
    const malformed = setup(() => Response.json([{ ...provider, label: 42, iconUrl: hidden }]), {
      features: textChoiceFeatures("connections"),
    });
    await expect(malformed.browser.connectTransport().catalog(WORKSPACE_ID)).rejects.toMatchObject({
      status: 502,
    });
    checkPublic(malformed.wire.join("\n"));
    expect(await c.accounts(WORKSPACE_ID)).toEqual([account]);
    expect(await c.pending(WORKSPACE_ID)).toEqual([attempt]);
    const start = {
      providerId: provider.id,
      ownership: "personal" as const,
      returnUrl: baseUrl,
      idempotencyKey: "one",
    };
    expect(await f.browser.beginConnect(WORKSPACE_ID, start)).toEqual(attempt);
    expect(f.upstream.at(-1)).toEqual(start);
    const step = { expectedRevision: 2, idempotencyKey: "two", action: { type: "retry" as const } };
    expect((await c.advance(WORKSPACE_ID, SESSION_ID, step)).error?.retryable).toBe(true);
    expect(f.upstream.at(-1)).toEqual(step);
    expect(
      (await c.cancel(WORKSPACE_ID, SESSION_ID, { expectedRevision: 2, idempotencyKey: "three" }))
        .state,
    ).toBe("cancelled");
    await c.disconnect(WORKSPACE_ID, turnId, { expectedVersion: 4 });
    const newer = setup(() => Response.json({ ...attempt, ...internal }), {
      features: textChoiceFeatures("connections"),
    });
    const projected = await newer.call(`${root}/connect/attempts/${SESSION_ID}`);
    expect(projected.status).toBe(200);
    expect(await projected.json()).toEqual(attempt);
    for (const bad of [
      { ...attempt, id: turnId },
      { ...attempt, workspaceId: turnId },
      { ...attempt, ...internal, nextAction: { type: "future", url: hidden } },
    ]) {
      const invalid = setup(() => Response.json(bad), {
        features: textChoiceFeatures("connections"),
      });
      const response = await invalid.call(`${root}/connect/attempts/${SESSION_ID}`);
      expect(response.status).toBe(502);
      checkPublic(await response.text());
    }
    checkPublic(f.wire.join("\n"));
  });

  test("machine and file requests respect workspace, session and host admission before forwarding", async () => {
    const f = setup(
      () => Response.json(internal),
      { features: textChoiceFeatures("machines", "artifacts", "fileReads") },
      {
        authorizeSession: (id) => id === SESSION_ID,
        refuse: (route) => route.segments.includes("read-workspace"),
      },
    );
    for (const path of [
      `/workspaces/${turnId}/machines`,
      `${root}/machines?sessionId=other`,
      `${root}/machines?sessionId=${SESSION_ID}&sessionId=other`,
      `${root}/sessions/other/artifacts/${turnId}`,
      `${root}/user-resource-authorities?scope=user&resourceKind=subscription_connection`,
      `${root}/user-resource-authorities?scope=user&resourceKind=connected_machine&resourceKind=other`,
    ])
      expect([403, 404]).toContain((await f.call(path)).status);
    expect(
      (
        await f.handler(
          new Request(`${baseUrl}/v1/text-choices${root}/machines?sessionId=${SESSION_ID}`, {
            headers: { "x-opengeni-session-id": "other" },
          }),
        )
      ).status,
    ).toBe(404);
    expect((await f.call(`${root}/files/${turnId}/download-url?sessionId=other`, {})).status).toBe(
      404,
    );
    expect((await f.call(`${chat}/fs/read-workspace`, { path: "a" })).status).toBe(404);
    expect((await f.call(`${chat}/fs/write`, { path: "a" })).status).toBe(404);
    expect(f.upstream).toHaveLength(0);
  });

  test("machine picker sees only machine grants for this workspace; both file read methods work", async () => {
    const machine = { sandboxId: "runner", enrollmentId: "desk", state: "online", name: "Desktop" };
    const grant = {
      action: "connected_machine.use",
      mode: "always",
      targetWorkspaceId: WORKSPACE_ID,
      targetSessionId: null,
      status: "active",
    };
    const file = {
      path: "note",
      content: "YWJj",
      encoding: "base64" as const,
      revision: 4,
      sizeBytes: 3,
      isBinary: false,
      truncated: false,
    };
    const f = setup(
      (path, body, query) => {
        if (path.endsWith("/machines"))
          return Response.json({
            ...internal,
            machines: [{ ...machine, ...internal }],
            activeSandboxId: query.get("sessionId"),
          });
        if (path.endsWith("/user-resource-authorities"))
          return Response.json({
            ...internal,
            nextCursor: "next",
            authorities: [
              { resourceKind: "subscription_connection", resourceId: hidden, grants: [] },
              {
                ...internal,
                resourceKind: "connected_machine",
                resourceId: "desk",
                grants: [
                  { ...internal, ...grant },
                  { ...grant, targetWorkspaceId: hidden },
                  { ...grant, targetSessionId: hidden },
                  { ...grant, mode: "once" },
                ],
              },
            ],
          });
        return path.endsWith(body.workspaceOnly ? "/read-workspace" : "/read")
          ? Response.json({ ...internal, ...file })
          : Response.json(internal, { status: 404 });
      },
      { features: textChoiceFeatures("machines", "fileReads") },
    );
    // Compare the exact public subsets, not a full dashboard MachineView or grant.
    deepStrictEqual(await f.browser.listMachines(WORKSPACE_ID, { sessionId: SESSION_ID }), {
      activeSandboxId: SESSION_ID,
      machines: [machine],
    });
    deepStrictEqual(
      await f.browser.listUserResourceAuthorities(WORKSPACE_ID, {
        resourceKind: "connected_machine",
      }),
      {
        scope: "user",
        nextCursor: "next",
        authorities: [{ resourceId: "desk", resourceKind: "connected_machine", grants: [grant] }],
      },
    );
    for (const workspaceOnly of [true, false])
      expect(
        await f.browser.fsRead(WORKSPACE_ID, SESSION_ID, {
          path: "note",
          encoding: "base64",
          workspaceOnly,
        }),
      ).toEqual(file);
    checkPublic(f.wire.join("\n"));
  });

  test("sharing keeps the exact operation and conflict reason without private details", async () => {
    const tenancy = {
      visibility: "private" as const,
      authorityEpoch: 3,
      ownedByCurrentUser: true,
      fork: null,
    };
    const change = {
      visibility: "workspace",
      expectedAuthorityEpoch: 3,
      idempotencyKey: "share",
    } as const;
    const shared = {
      operationId: turnId,
      eventId: SESSION_ID,
      eventSequence: 8,
      authorityEpoch: 4,
      visibility: change.visibility,
      changed: true,
      revokedGrantCount: 0,
    };
    let calls = 0;
    const f = setup(
      (path) => {
        if (!path.endsWith("/visibility"))
          return Response.json({ ...session, tenancy: { ...tenancy, ...internal } });
        if (++calls === 1)
          return Response.json(
            {
              error: {
                code: "conflict",
                message: hidden,
                details: { reason: "not_quiescent", ...internal },
              },
            },
            { status: 409 },
          );
        return Response.json({
          ...internal,
          ...shared,
          replay: calls > 2,
        });
      },
      { existingSessionsOnly: true, features: textChoiceFeatures("sharing") },
      { createSession: undefined },
    );
    expect((await f.browser.getSession(WORKSPACE_ID, SESSION_ID)).tenancy).toEqual(tenancy);
    const send = () => f.browser.updateSessionVisibility(WORKSPACE_ID, SESSION_ID, change);
    await expect(send()).rejects.toMatchObject({
      status: 409,
      code: "conflict",
      details: { reason: "not_quiescent" },
    });
    expect(await send()).toEqual({ ...shared, replay: false });
    expect(await send()).toEqual({ ...shared, replay: true });
    expect(f.upstream.slice(1)).toEqual([change, change, change]);
    checkPublic(f.wire.join("\n"));
  });

  test("retained files and screenshots download through the real SDK with range and checksum validation", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const ranges: (string | null)[] = [];
    let corrupt = false;
    const f = setup(
      (path, _body, _query, headers) => {
        const screenshot = path.includes("/sessions/");
        const contentType = screenshot ? "image/png" : "application/octet-stream";
        if (path.endsWith("/content")) {
          ranges.push(headers.get("range"));
          return new Response(corrupt ? new Uint8Array([1, 2, 4]) : bytes, {
            status: 206,
            headers: {
              "content-type": contentType,
              "accept-ranges": "bytes",
              "content-length": "3",
              "content-range": "bytes 0-2/3",
              "x-opengeni-model": hidden,
              "content-disposition": hidden,
              etag: hidden,
            },
          });
        }
        return Response.json({
          ...internal,
          available: true,
          artifactId: turnId,
          kind: screenshot ? "browser_screenshot" : "file",
          contentType,
          originalBytes: 3,
          sha256,
          retainedAt: "2026-01-01T00:00:00Z",
          retention: { ...internal, policy: "workspace_file", expiresAt: null },
          ...(screenshot ? { dimensions: { ...internal, width: 1, height: 1 } } : {}),
          retrieval: {
            ...internal,
            path: `${path}/content`,
            method: "GET",
            acceptRanges: "bytes",
            maxRangeBytes: 1048576,
          },
        });
      },
      { features: textChoiceFeatures("artifacts") },
    );
    const metadata = await f.browser.getRetainedArtifact(WORKSPACE_ID, turnId);
    if (!metadata.available) throw new Error("missing file");
    expect((await f.browser.downloadRetainedArtifact(WORKSPACE_ID, metadata)).bytes).toEqual(bytes);
    expect(
      (await f.browser.downloadRetainedScreenshot(WORKSPACE_ID, SESSION_ID, turnId)).bytes,
    ).toEqual(bytes);
    expect(ranges).toEqual(["bytes=0-2", "bytes=0-2"]);
    const response = await f.call(`${root}/artifacts/${turnId}/content`);
    expect(JSON.stringify([...response.headers])).not.toContain(hidden);
    expect(response.headers.get("content-disposition")).toBe("attachment");
    corrupt = true;
    await expect(f.browser.downloadRetainedArtifact(WORKSPACE_ID, metadata)).rejects.toThrow(
      "checksum",
    );
    checkPublic(f.wire.join("\n"));
    const bad = setup(
      () =>
        Response.json({
          ...internal,
          available: true,
          artifactId: turnId,
          retrieval: { path: "/other" },
        }),
      { features: textChoiceFeatures("artifacts") },
    );
    for (const tail of ["", "/content"]) {
      const denied = await bad.call(`${root}/artifacts/${turnId}${tail}`);
      expect(denied.status).toBe(502);
      checkPublic(await denied.text());
    }
  });

  test("speeds round-trip as stable public choices, even before a catalog read or after retirement", async () => {
    const seen: TextChoiceInput[] = [];
    const speeds = [
      { levelId: "b", choiceId: "rush", speed: "ultrafast" as const },
      { levelId: null, choiceId: "implicit", speed: "ultrafast" as const },
    ];
    let retired = false;
    const f = setup(
      (path) =>
        Response.json(
          path.endsWith("/submit")
            ? result
            : path.endsWith("/composer-draft")
              ? draft
              : path.endsWith("/events")
                ? accepted
                : path.endsWith("/queue")
                  ? queue
                  : session,
        ),
      {
        catalog: () => ({
          choices: [
            ...choices,
            ...["rush", "implicit"].map((id) => ({
              id,
              label: "Quick delivery",
              available: !retired,
            })),
          ],
          defaultChoiceId: "a",
        }),
        identify: () => "rush",
        resolve(input) {
          seen.push(input);
          if (input.choiceId === null) return "inherit";
          if (
            !input.available &&
            input.operationId === "original" &&
            input.choiceId === "rush" &&
            input.revision === 9
          )
            return { replay: true, policy };
          return input.available ? policy : null;
        },
      },
      {},
      speeds,
    );
    const selected = { model: "b", reasoningEffort: "low", latencyMode: "ultrafast" } as const;
    const saved = await f.browser.saveComposerDraft(WORKSPACE_ID, SESSION_ID, {
      text: "saved",
      resources: [],
      expectedRevision: 8,
      ...selected,
    });
    expect(saved).toMatchObject({ ...selected, revision: 9 });
    expect(f.upstream[0]).toEqual({ text: "saved", resources: [], expectedRevision: 8, ...policy });
    const submit = {
      ...selected,
      clientEventId: "original",
      text: "saved",
      resources: [],
      delivery: "send" as const,
      expectedDraftRevision: saved.revision,
    };
    expect(await f.browser.submitComposerDraft(WORKSPACE_ID, SESSION_ID, submit)).toMatchObject({
      draft: selected,
      turn: selected,
    });
    const config = await f.browser.getClientConfig();
    expect(config.allowedModels).toEqual(["a", "b"]);
    const level = config.models?.find((m) => m.id === "b");
    expect(level?.choiceSpeeds).toEqual(["standard", "ultrafast"]);
    expect(level?.capabilities).toBeUndefined();
    expect(await f.browser.getQueue(WORKSPACE_ID, SESSION_ID)).toMatchObject({ items: [selected] });
    await f.browser.createSession(WORKSPACE_ID, {
      initialMessage: "first",
      latencyMode: "ultrafast",
      idempotencyKey: "implicit-create",
    });
    await f.browser.sendMessage(WORKSPACE_ID, SESSION_ID, "follow");
    expect(seen.map((i) => i.choiceId)).toEqual(["rush", "rush", "implicit", null]);
    expect(f.upstream.at(-1)?.payload).not.toHaveProperty("model");
    retired = true;
    speeds[0]!.choiceId = "changed";
    const catalog = await f.browser.getWorkspaceModelCatalog(WORKSPACE_ID);
    expect(catalog.models.map((m) => m.id)).toEqual(["a", "b", "c"]);
    expect(catalog.models[1]!.choiceSpeeds).toEqual(["standard"]);
    expect(await f.browser.getSession(WORKSPACE_ID, SESSION_ID)).toMatchObject(selected);
    await f.browser.submitComposerDraft(WORKSPACE_ID, SESSION_ID, submit);
    expect(f.upstream.at(-1)).toEqual(f.upstream[1]);
    expect(seen.at(-1)?.publicRequest).toEqual(seen[1]?.publicRequest);
    await expect(
      f.browser.submitComposerDraft(WORKSPACE_ID, SESSION_ID, { ...submit, clientEventId: "new" }),
    ).rejects.toMatchObject({ status: 400 });
    checkPublic(f.wire.join("\n"));
    expect(f.wire.join("\n")).not.toContain("ultrafast");
  });

  test("ambiguous or missing speed choices cannot silently send a different policy", async () => {
    const speed = { levelId: "b", choiceId: "rush", speed: "fast" } as const;
    for (const duplicate of [
      speed,
      { ...speed, choiceId: "other" },
      { ...speed, levelId: "rush", choiceId: "other" },
      { ...speed, levelId: "a" },
    ]) {
      expect(() => createTextChoiceFetch({ baseUrl, speedChoices: [speed, duplicate] })).toThrow(
        "Invalid speed choices",
      );
    }
    const f = setup(() => Response.json(session), {}, {}, [speed]);
    await expect(
      f.browser.createSession(WORKSPACE_ID, {
        initialMessage: "first",
        model: "a",
        latencyMode: "fast",
      }),
    ).rejects.toThrow();
    expect(f.upstream).toHaveLength(0);
  });

  test("an empty selection inherits; an explicit ordinary level and a speed-only retry are different receipts", async () => {
    const receipts: (string | null)[] = [];
    const f = setup(
      () => Response.json(result),
      {
        existingSessionsOnly: true,
        catalog: () => ({ choices, defaultChoiceId: "a" }),
        resolve: ({ choiceId }) => {
          receipts.push(choiceId);
          return choiceId === null
            ? "inherit"
            : choiceId === "a"
              ? { ...policy, latencyMode: "standard" }
              : policy;
        },
      },
      { createSession: undefined },
      [{ levelId: null, choiceId: "b", speed: "fast" }],
    );
    for (const [clientEventId, model, latencyMode] of [
      ["unset", "", "standard"],
      ["ordinary", "a", "standard"],
      ["urgent", "", "fast"],
    ] as const) {
      await f.browser.retrySession(WORKSPACE_ID, SESSION_ID, {
        clientEventId,
        failureEventId: accepted.id,
        model,
        latencyMode,
      });
    }
    expect(receipts).toEqual([null, "a", "b"]);
    expect(f.upstream[0]).toEqual({ clientEventId: "unset", failureEventId: accepted.id });
    expect(f.upstream[1]).toMatchObject({ ...policy, latencyMode: "standard" });
    expect(f.upstream[2]).toMatchObject(policy);
    checkPublic(f.wire.join("\n"));
  });

  test("public config and catalog, local SDK choices, and identical resolved policy on creation", async () => {
    const f = setup((path) =>
      Response.json(
        path === "/v1/config/client"
          ? {
              ...internal,
              models: [internal],
              fileUploads: { enabled: true, maxSizeBytes: 4096, ...internal },
            }
          : session,
      ),
    );
    expect(await f.browser.getClientConfig()).toMatchObject({
      modelSelection: true,
      defaultModel: "a",
      fileUploads: { enabled: true },
    });
    const catalog = await f.browser.getWorkspaceModelCatalog(WORKSPACE_ID);
    expect(catalog.models.map((m) => m.id)).toEqual(["a", "b", "c"]);
    expect(catalog.models[2]!.availability.selectable).toBe(false);
    expect(catalog.models[2]!.credentialReadiness.status).toBe("ready");
    expect(f.upstream).toHaveLength(1);
    expect(
      await f.browser.createSession(WORKSPACE_ID, {
        model: "a",
        reasoningEffort: "low",
        latencyMode: "standard",
        initialMessage: "Hello",
        idempotencyKey: "op1",
      }),
    ).toMatchObject({ id: SESSION_ID, model: "a" });
    expect(f.attempts[0]).toMatchObject({ action: "create", operationId: "op1", choiceId: "a" });
    expect(f.upstream[1]).toMatchObject({
      initialMessage: "Hello",
      idempotencyKey: "op1",
      ...policy,
    });
    checkPublic(f.wire.join("\n"));
  });

  test("no picker keeps a session-following draft unset even after a round trip", async () => {
    const f = setup(
      (path) =>
        Response.json(
          path.endsWith("/submit")
            ? result
            : path.endsWith("/client")
              ? internal
              : { ...draft, policyFollowsSession: true },
        ),
      {
        catalog: () => ({ choices: [], defaultChoiceId: null }),
        identify: () => {
          throw new Error("No selection to identify");
        },
      },
    );
    expect((await f.browser.getClientConfig()).modelSelection).toBe(false);
    const saved = await f.browser.saveComposerDraft(WORKSPACE_ID, SESSION_ID, {
      text: "saved",
      resources: [],
      expectedRevision: 8,
    });
    expect(saved).toMatchObject({ model: "", policyFollowsSession: true });
    await f.browser.submitComposerDraft(WORKSPACE_ID, SESSION_ID, {
      expectedDraftRevision: saved.revision,
      text: saved.text,
      resources: [],
      delivery: "send",
      clientEventId: "omit",
    });
    expect(f.attempts.map((a) => a.choiceId)).toEqual([null, null]);
    SaveComposerDraftRequest.parse(f.upstream[1]);
    SubmitComposerDraftRequest.parse(f.upstream[2]);
    for (const body of f.upstream.slice(1)) expect(body).not.toHaveProperty("model");
    checkPublic(f.wire.join("\n"));
  });

  test("old handlers refuse the new namespace, new ones refuse raw routes and paths outside text", async () => {
    const f = setup(() => Response.json(internal));
    const old = createSessionProxyHandler(f.service, {
      resolve: () => ({ workspaceId: WORKSPACE_ID, user: "viewer" }),
    });
    expect((await old(new Request(`${baseUrl}/v1/text-choices${chat}`))).status).toBe(404);
    expect((await f.handler(new Request(`${baseUrl}/v1${chat}`))).status).toBe(404);
    for (const path of [
      "/access/me",
      `${root}/usage`,
      `${root}/control-events/stream`,
      `${root}/new-session-draft`,
      `${chat}/configuration`,
      `${chat}/unknown`,
      `${chat}/events%2fstream`,
    ])
      expect((await f.call(path)).status).toBe(404);
    expect((await f.call(`${chat}/realtime`, {})).status).toBe(404);
    expect((await f.call(`${chat}/events?latest=receipt&resultMode=compact`)).status).toBe(404);
    expect((await f.call(`${chat}/events?latest=receipt&result=compact`)).status).toBe(404);
    expect((await f.call(`${chat}/tool-event-bindings`, {})).status).toBe(404);
    expect((await f.call(`${root}/sessions`, { startMode: "realtime" })).status).toBe(400);
    expect(f.upstream).toHaveLength(0);
    expect(() => setup(() => Response.json({}), {}, { createSession: undefined })).toThrow(
      "requires createSession",
    );
  });

  test("an unknown, disabled, malformed or raw selection cannot be forwarded; session authorization runs first", async () => {
    const f = setup(() => Response.json(accepted));
    for (const input of [
      { choiceId: "c" },
      { choiceId: "missing" },
      { choiceId: {} },
      { model: "a" },
      { reasoningEffort: "low" },
      { latencyMode: "fast" },
    ]) {
      expect(
        (
          await f.call(`${chat}/events`, {
            type: "user.message",
            payload: { text: "hello", ...input },
          })
        ).status,
      ).toBe(400);
    }
    expect(f.upstream).toHaveLength(0);
    const blocked = setup(() => Response.json(accepted), {}, { authorizeSession: () => false });
    expect((await blocked.call(`${chat}/steer`, { text: "now", choiceId: "a" })).status).toBe(404);
    expect(blocked.attempts).toHaveLength(0);
    expect(blocked.upstream).toHaveLength(0);
  });

  test("malformed catalogs, partial policies and unkeyed replays fail closed", async () => {
    const invalid = setup(() => Response.json(session), {
      catalog: () => ({ choices: [choices[0]!, choices[0]!], defaultChoiceId: "a" }),
    });
    expect((await invalid.call(`${root}/model-catalog`)).status).toBe(502);
    for (const value of [{ model: hidden }, { replay: true, policy }, { replay: false, policy }]) {
      const f = setup(() => Response.json(accepted), { resolve: () => value as typeof policy });
      expect(
        (
          await f.call(`${chat}/events`, {
            type: "user.message",
            payload: { text: "hello", choiceId: "a" },
          })
        ).status,
      ).toBe(400);
      expect(f.upstream).toHaveLength(0);
    }
  });

  test("SDK send, steer and retry keep exact operation identity; omission stays omitted", async () => {
    const f = setup((path) =>
      Response.json(
        path.endsWith("/steer")
          ? result
          : path.endsWith("/retry")
            ? { ...internal, outcome: "accepted", turnId, failureEventId: accepted.id }
            : accepted,
      ),
    );
    await f.browser.sendMessage(WORKSPACE_ID, SESSION_ID, {
      text: "Hello",
      clientEventId: "send-1",
      model: "b",
    });
    await f.browser.steerMessage(WORKSPACE_ID, SESSION_ID, {
      text: "now",
      clientEventId: "steer-1",
      model: "a",
    });
    await f.browser.retrySession(WORKSPACE_ID, SESSION_ID, {
      clientEventId: "retry-1",
      failureEventId: accepted.id,
      model: "b",
    });
    await f.browser.sendMessage(WORKSPACE_ID, SESSION_ID, "Inherited");
    expect(f.attempts.map((a) => [a.action, a.operationId, a.choiceId])).toEqual([
      ["send", "send-1", "b"],
      ["steer", "steer-1", "a"],
      ["retry", "retry-1", "b"],
      ["send", undefined, null],
    ]);
    expect(f.upstream[0]!.payload).toMatchObject({ text: "Hello", ...policy });
    expect(f.upstream[1]).toMatchObject({ text: "now", ...policy });
    expect(f.upstream[2]).toMatchObject({ failureEventId: accepted.id, ...policy });
    expect(f.upstream[3]!.payload).not.toHaveProperty("model");
    checkPublic(f.wire.join("\n"));
  });

  test("draft revision and public request bind a retry even after the original selection is retired", async () => {
    const seen: TextChoiceInput[] = [];
    const f = setup(
      (path, body) => {
        if (!path.endsWith("/submit")) {
          SaveComposerDraftRequest.parse(body);
          return Response.json(draft);
        }
        SubmitComposerDraftRequest.parse(body);
        return Response.json(result);
      },
      {
        resolve(input) {
          seen.push(input);
          if (input.action === "save") return policy;
          if (
            input.operationId !== "submit-1" ||
            input.revision !== 9 ||
            input.choiceId !== "c" ||
            input.publicRequest.text !== "saved"
          )
            return null;
          return { replay: true, policy };
        },
        identify: ({ kind, revision }) => (kind === "draft" && revision === 9 ? "c" : null),
      },
    );
    const saved = await f.browser.saveComposerDraft(WORKSPACE_ID, SESSION_ID, {
      expectedRevision: 8,
      text: "saved",
      resources: [],
      model: "a",
    });
    expect(saved.model).toBe("c");
    expect(seen[0]).toMatchObject({ action: "save", revision: 8 });
    const input = {
      clientEventId: "submit-1",
      delivery: "send" as const,
      expectedDraftRevision: saved.revision,
      text: saved.text,
      resources: [],
      model: saved.model,
    };
    expect(await f.browser.submitComposerDraft(WORKSPACE_ID, SESSION_ID, input)).toMatchObject({
      replay: true,
      draft: { model: "c" },
      turn: { model: "" },
    });
    expect(f.upstream[1]).toMatchObject({
      ...policy,
      clientEventId: "submit-1",
      expectedDraftRevision: 9,
    });
    for (const change of [{ model: "b" }, { model: "" }, { text: "different" }]) {
      await expect(
        f.browser.submitComposerDraft(WORKSPACE_ID, SESSION_ID, { ...input, ...change }),
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(f.upstream).toHaveLength(2);
    checkPublic(f.wire.join("\n"));
  });

  test("history, queue, nested snapshots, unknown identities and attachments use the public projection", async () => {
    const f = setup(
      (path) => {
        if (path.endsWith("/sessions"))
          return Response.json({
            ...internal,
            pinned: [],
            sessions: [session],
            nextCursor: "next",
          });
        if (path.endsWith("/turns"))
          return Response.json([turn, { ...turn, source: "system", prompt: hidden }]);
        if (path.endsWith("/queue")) return Response.json(queue);
        if (path.endsWith("/edit")) return Response.json({ ...result, snapshot: queue });
        if (path.endsWith("/composer-draft"))
          return Response.json({ ...draft, policyFollowsSession: true });
        if (path.endsWith("/uploads"))
          return Response.json({
            ...internal,
            fileId: "file",
            requiredHeaders: {
              "content-type": "text/plain",
              "x-ms-meta-sha256": "abc",
              "x-amz-meta-sha256": "def",
              "x-private": hidden,
            },
            parts: [
              {
                ...internal,
                partNumber: 1,
                offset: 0,
                sizeBytes: 8,
                url: "https://storage.example.test/part/1",
                requiredHeaders: { "x-private": hidden },
              },
            ],
          });
        return Response.json({
          ...session,
          resources: [{ ...internal, kind: "file", fileId: "file" }],
        });
      },
      { identify: (i) => (i.kind === "turn" && i.turnId === turnId ? "b" : hidden) },
    );
    expect(await f.browser.getSession(WORKSPACE_ID, SESSION_ID)).toMatchObject({
      model: "",
      resources: [{ kind: "file", fileId: "file" }],
    });
    const snapshot = await f.browser.getQueue(WORKSPACE_ID, SESSION_ID);
    expect(snapshot.items[0]).toMatchObject({
      model: "b",
      prompt: "Hello",
      initiator: { kind: "subject", subjectId: "reader" },
    });
    expect(snapshot.pendingInputs[0]?.summary).toBe("");
    const turns = await f.browser.listTurns(WORKSPACE_ID, SESSION_ID);
    expect(turns[0]!.model).toBe("b");
    expect(turns[1]!.prompt).toBe("");
    expect((await f.browser.getComposerDraft(WORKSPACE_ID, SESSION_ID)).policyFollowsSession).toBe(
      true,
    );
    expect(
      await f.browser.editQueueItem(WORKSPACE_ID, SESSION_ID, turnId, {
        clientEventId: "edit",
        expectedTurnVersion: 4,
        expectedDraftRevision: 9,
        replaceDraft: true,
      }),
    ).toMatchObject({ draft: { revision: 9 }, snapshot: { items: [{ model: "b" }] } });
    checkPublic(f.wire.join("\n"));
    const page = await (await f.call(`${root}/sessions?page=1`)).text();
    checkPublic(page);
    expect(JSON.parse(page)).toMatchObject({ nextCursor: "next", sessions: [{ choiceId: null }] });
    const upload = await (await f.call(`${root}/files/uploads`, { filename: "a.txt" })).text();
    checkPublic(upload);
    expect(JSON.parse(upload).requiredHeaders["x-ms-meta-sha256"]).toBe("abc");
    expect(JSON.parse(upload).requiredHeaders["x-amz-meta-sha256"]).toBe("def");
    // A large file's parts reach the client, each with only its signed headers.
    expect(JSON.parse(upload).parts).toEqual([
      {
        partNumber: 1,
        offset: 0,
        sizeBytes: 8,
        url: "https://storage.example.test/part/1",
        requiredHeaders: {},
      },
    ]);
  });

  test("an action review keeps the selected records and the server's decision restrictions", async () => {
    const sample = {
      id: "item",
      title: "Example",
      subtitle: "Selected record",
      provenance: "host",
      unread: "message",
    };
    const time = {
      text: "Mon 28 Dec 2026, 10:00–11:00 (Europe/Oslo)",
      start: "2026-12-28T09:00:00.000Z",
      end: "2026-12-28T10:00:00.000Z",
      zone: "Europe/Oslo",
    };
    const f = setup(() =>
      Response.json({
        ...internal,
        fields: [],
        samples: [{ ...sample, ...internal }],
        times: [{ ...time, ...internal }],
        approvedBy: "account_owner",
        accountOwnerLabel: hidden,
        availableActions: ["reject"],
      }),
    );
    const review = await f.browser.getToolActionReview(WORKSPACE_ID, SESSION_ID, "approval");
    expect(review).toMatchObject({
      samples: [sample],
      times: [time],
      approvedBy: "account_owner",
      availableActions: ["reject"],
    });
    checkPublic(f.wire.join("\n"));
  });

  test("host cards retain public previews and warnings but never replace the viewer's decision rights", async () => {
    const connection = { serverId: "records", connectionId: crypto.randomUUID() };
    const fields = [{ path: "/to", label: "Recipient", preview: "Sam", truncated: false }];
    const samples = [
      { id: "/item", title: "Record 42", subtitle: "Subject", provenance: "host" as const },
    ];
    const wording: ToolActionReview = {
      version: 1,
      id: "c",
      title: "Send record to Sam",
      fields,
      samples,
      actionDigest: "",
      revision: "legacy",
      status: "pending",
      effects: [],
      moreFields: 0,
      reason: "",
      createdAt: "",
      updatedAt: "",
      approveLabel: "Send",
      consequenceKind: "external",
      consequence: "Sends a copy outside the team.",
      availableActions: ["approve", "reject"],
      approvedBy: "you",
      detailsAvailable: true,
    };
    const events = [1, 2].map((i) => ({
      ...makeEvent(i, "session.requiresAction", { approvals: [{ id: "c", arguments: internal }] }),
      turnId,
    }));
    let reads = 0;
    let hostId = "c";
    let savedId = "c";
    let savedWarning: ToolActionReview["consequenceKind"];
    let settled = false;
    const f = setup(
      (path, body, query) => {
        if (path.endsWith("/tool-event-bindings"))
          return Response.json(
            (body.eventIds as string[]).map((eventId) => ({
              eventId,
              turnId,
              callId: "c",
              toolName: "send",
              connectionIndex: 0,
              created: null,
            })),
          );
        if (path.endsWith("/tool-reviews/c")) {
          reads++;
          expect(query.get("expectedTurnId")).toBe(turnId);
          if (!savedId) return Response.json({ message: hidden }, { status: 404 });
          return Response.json({
            ...wording,
            ...internal,
            id: savedId,
            actionDigest: "a".repeat(64),
            revision: "2",
            status: settled ? "rejected" : "pending",
            title: hidden,
            fields: [{ ...fields[0], preview: hidden }],
            consequence: hidden,
            consequenceKind: savedWarning,
            ...(savedWarning ? { approveOnCard: true } : {}),
            approvedBy: "account_owner",
            accountOwnerLabel: hidden,
            availableActions: settled ? [] : ["reject"],
          });
        }
        if (path.endsWith("/stream"))
          return new Response(sseBlock(events[0]!), {
            headers: { "content-type": "text/event-stream" },
          });
        return Response.json(events);
      },
      {
        toolPresentation: {
          connections: () => [connection],
          project: () => ({
            review: {
              ...wording,
              ...internal,
              id: hostId,
              accountLabel: hidden,
              fields: fields.map((field) => ({ ...field, ...internal })),
              samples: samples.map((sample) => ({ ...sample, ...internal })),
            },
          }),
        },
      },
    );
    const page = async () => {
      const text = await (await f.call(`${chat}/events`)).text();
      checkPublic(text);
      const pauseEvents = JSON.parse(text);
      expect(pauseEvents[1].payload).toEqual(pauseEvents[0].payload);
      return pauseEvents[0].payload.approvals[0].presentation.review;
    };
    const card = await page();
    expect(reads).toBe(1);
    expect(card).not.toHaveProperty("approveOnCard");
    expect(ToolActionReview.parse(card)).toEqual({
      ...wording,
      actionDigest: "a".repeat(64),
      revision: "2",
      availableActions: ["reject"],
      approvedBy: "account_owner",
      detailsAvailable: false,
    });
    const frames = [];
    for await (const frame of parseSseStream((await f.call(`${chat}/events/stream`)).body!)) {
      checkPublic(frame.data);
      frames.push(JSON.parse(frame.data).payload.approvals[0].presentation.review);
    }
    expect(frames).toEqual([card]);
    savedWarning = "irreversible";
    delete wording.consequenceKind;
    delete wording.consequence;
    const warned = await page();
    expect(warned.consequenceKind).toBe("irreversible");
    // The host's own wording doesn't say whom the action reaches; the server does.
    expect(warned.approveOnCard).toBe(true);
    expect(warned).not.toHaveProperty("consequence");
    wording.availableActions = ["approve"];
    expect(await page()).toMatchObject({ status: "pending", availableActions: [] });
    wording.availableActions = ["approve", "reject"];
    settled = true;
    expect(await page()).toMatchObject({ status: "rejected", availableActions: [] });
    hostId = "other";
    expect(await page()).toBeUndefined();
    expect(reads).toBe(5);
    hostId = "c";
    savedId = "other";
    expect(await page()).toBeUndefined();
    savedId = "";
    expect(await page()).toBeUndefined();
  });

  test("error and hook responses keep conflicts, never upstream details or arbitrary headers", async () => {
    const f = setup(() =>
      Response.json(
        { ...internal, code: "DRAFT_CHANGED", message: hidden, current: draft },
        { status: 409, headers: { "x-opengeni-telemetry": hidden } },
      ),
    );
    await expect(
      f.browser.saveComposerDraft(WORKSPACE_ID, SESSION_ID, {
        expectedRevision: 0,
        text: "abc",
        resources: [],
      }),
    ).rejects.toMatchObject({ status: 409, code: "DRAFT_CHANGED" });
    checkPublic(f.wire.join("\n"));
    const hook = setup(
      () => Response.json(session),
      {},
      {
        afterForward: () =>
          Response.json({ ...session, title: "ok" }, { headers: { "x-opengeni-debug": hidden } }),
      },
    );
    const response = await hook.call(chat);
    expect(response.headers.has("x-opengeni-debug")).toBe(false);
    checkPublic(await response.text());
  });

  test("only host admission refusals can name a public product code", async () => {
    const refused = (code: string) =>
      Response.json(
        { error: { code, message: hidden, ...internal } },
        { status: 403, headers: { "x-opengeni-debug": hidden } },
      );
    const admissionCodes = ["individual_balance", "group_balance"];
    for (const code of [...admissionCodes, hidden]) {
      const f = setup(
        () => Response.json(accepted),
        { admissionCodes },
        { beforeForwardMessage: () => refused(code) },
      );
      await expect(
        f.browser.sendEvent(WORKSPACE_ID, SESSION_ID, {
          type: "user.message",
          payload: { text: "Hello" },
        }),
      ).rejects.toMatchObject({ status: 403, code: code === hidden ? "request_failed" : code });
      expect(f.upstream).toHaveLength(0);
      checkPublic(f.wire.join("\n"));
    }
    const upstream = setup(() => refused("group_balance"), { admissionCodes });
    const response = await upstream.call(chat);
    expect(response.headers.has("x-opengeni-debug")).toBe(false);
    expect(await response.json()).toMatchObject({ error: { code: "request_failed" } });
  });

  test("the stock approval hook reads, changes and refreshes only the named policy", async () => {
    const server = {
      id: "records",
      url: hidden,
      connectionRef: internal,
      headerNames: [hidden],
      requireApproval: ["edit"],
    };
    const f = setup(
      (path, body) => {
        if (path.endsWith("/events"))
          return Response.json(
            [
              makeEvent(1, "session.mcp.approval_policy.updated", {
                serverId: "records",
                ...internal,
              }),
              makeEvent(2, "session.mcp.approval_policy.updated", { serverId: hidden }),
            ],
            {
              headers: {
                "x-opengeni-has-more": "false",
                "x-opengeni-page-max-bytes": "10000",
                "x-opengeni-page-truncated": "false",
                "x-opengeni-event-mode": "monitoring",
                "x-opengeni-event-direction": "before",
                "x-opengeni-payload-mode": "summary",
                "x-opengeni-covered-first": "1",
                "x-opengeni-covered-last": "2",
              },
            },
          );
        if (path.endsWith("/approval-policy"))
          return Response.json({
            server: { ...server, requireApproval: body.requireApproval },
            effectiveFrom: "next_attempt",
            ...internal,
          });
        return Response.json({
          ...session,
          mcpServers: [server, { ...server, id: hidden }],
          mcpApprovalPolicies: { shared: true, [hidden]: false },
        });
      },
      { approvalServerIds: ["records", "shared"] },
    );
    const current = await f.browser.getSession(WORKSPACE_ID, SESSION_ID);
    expect(current.mcpServers).toHaveLength(1);
    expect(current.mcpServers[0]).toMatchObject({ id: "records", requireApproval: ["edit"] });
    expect(current.mcpApprovalPolicies).toEqual({ shared: true });
    const changed = await f.browser.updateSessionMcpApprovalPolicy(
      WORKSPACE_ID,
      SESSION_ID,
      "records",
      { requireApproval: false },
    );
    expect(changed).toMatchObject({
      server: { id: "records", requireApproval: false },
      effectiveFrom: "next_attempt",
    });
    expect(f.upstream[1]).toEqual({ requireApproval: false });
    const events = await f.browser.listEvents(WORKSPACE_ID, SESSION_ID);
    expect(events[0]).toMatchObject({
      type: "session.mcp.approval_policy.updated",
      payload: { serverId: "records" },
    });
    expect(events[1]?.type).toBe("session.event.envelope_omitted");
    expect(
      (
        await f.call(
          `${chat}/mcp-servers/other/approval-policy`,
          { requireApproval: false },
          "PATCH",
        )
      ).status,
    ).toBe(404);
    expect((await f.call(`${chat}/tool-policy`, {}, "PUT")).status).toBe(404);
    expect(f.upstream).toHaveLength(3);
    checkPublic(f.wire.join("\n"));
  });

  test("provider bootstrap and workspace invalidations have independent cursors without settings or actor data", async () => {
    const hints = [
      { type: "workspace.control.cursor", sequence: 7 },
      {
        type: "workspace.control.changed",
        id: "event",
        workspaceId: WORKSPACE_ID,
        sequence: 8,
        revision: 8,
        actor: hidden,
        reason: hidden,
      },
      {
        type: "workspace.interaction.changed",
        workspaceId: WORKSPACE_ID,
        sequence: 3,
        revision: 3,
        occurredAt: "2026-01-01",
      },
      {
        type: "workspace.drafts.changed",
        workspaceId: WORKSPACE_ID,
        sessionIds: [SESSION_ID],
        newSession: false,
      },
      {
        type: "workspace.sessions.changed",
        workspaceId: WORKSPACE_ID,
        available: true,
        sessionIds: null,
      },
      {
        type: "workspace.sessions.changed",
        workspaceId: "other",
        available: true,
        sessionIds: [hidden],
      },
      { type: "workspace.unknown", workspaceId: WORKSPACE_ID },
    ];
    const f = setup((path) =>
      path.endsWith("/stream")
        ? new Response(
            hints.map((hint) => `data: ${JSON.stringify({ ...internal, ...hint })}\n\n`).join(""),
            { headers: { "content-type": "text/event-stream" } },
          )
        : Response.json({
            ...internal,
            id: WORKSPACE_ID,
            settings: internal,
            inferenceControl: { state: "active", revision: 6, changedBy: hidden },
          }),
    );
    expect((await f.browser.getWorkspace(WORKSPACE_ID)).inferenceControl.revision).toBe(6);
    const live = await f.browser.openWorkspaceLiveEventStream(WORKSPACE_ID, { controlAfter: 6 });
    const frames = [];
    for await (const frame of parseSseStream(live)) frames.push(frame);
    expect(frames.map((frame) => frame.event)).toEqual(hints.slice(0, 5).map((hint) => hint.type));
    expect(frames.every((frame) => frame.id === undefined)).toBe(true);
    expect(JSON.parse(frames[1]!.data)).toMatchObject({ sequence: 8, reason: null, actor: "" });
    expect(JSON.parse(frames[3]!.data).sessionIds).toEqual([SESSION_ID]);
    checkPublic(f.wire.join("\n") + JSON.stringify(frames));
  });

  test("native session companion reads keep ordinary questions, goal and related chat summaries", async () => {
    const f = setup((path) => {
      if (path.endsWith("/lineage"))
        return Response.json({
          ...internal,
          ancestors: [session],
          children: [{ session, children: [], ...internal }],
          truncated: false,
        });
      if (path.endsWith("/goal"))
        return Response.json({
          ...internal,
          status: "active",
          text: "A goal",
          rootConstraints: [hidden],
        });
      const question = { id: "q", kind: "text", prompt: "Which?", ...internal };
      return Response.json({
        requests: [
          { ...internal, id: SESSION_ID, questions: [question], status: "pending" },
          { id: turnId, questions: [{ ...question, kind: "secret", prompt: hidden }] },
        ],
      });
    });
    const lineage = await f.browser.getSessionLineage(WORKSPACE_ID, SESSION_ID);
    expect(lineage.children[0]?.session.model).toEqual("a");
    expect(lineage.ancestors[0]?.model).toEqual("a");
    expect(await f.browser.findGoal(WORKSPACE_ID, SESSION_ID)).toMatchObject({ text: "A goal" });
    const pending = await f.browser.listHumanInputRequests(WORKSPACE_ID, SESSION_ID, {
      status: "pending",
    });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.questions[0]?.prompt).toEqual("Which?");
    checkPublic(f.wire.join("\n"));
  });

  test("only verified calls get public effects, including approval, failed writes and output-only replay", async () => {
    const connection = { serverId: "records", connectionId: crypto.randomUUID() };
    const created = {
      ...makeEvent(1, "agent.toolCall.created", { id: "c", name: "alias", arguments: internal }),
      turnId,
    };
    const events = [
      created,
      {
        ...makeEvent(2, "session.requiresAction", {
          approvals: [
            { id: "c", arguments: null },
            { id: "other", name: "alias" },
          ],
        }),
        turnId,
      },
      {
        ...makeEvent(3, "agent.toolCall.output", {
          id: "c",
          output: { isError: true, ...internal },
        }),
        turnId,
      },
      { ...makeEvent(4, "agent.toolCall.output", { id: "other", output: internal }), turnId },
      { ...makeEvent(5, "agent.toolCall.output", { id: "c", output: internal }), turnId },
    ];
    const target = { kind: "record", id: "42" };
    const highlight = {
      ...target,
      domain: "library",
      parentKind: "folder",
      parentId: "12",
      related: [
        { kind: "collection", id: "3" },
        { kind: "item", id: "4" },
      ],
    };
    const show = { link: "example:record/42", forMessage: "sender-tab" };
    let linkFields: Row = {};
    let here = false;
    let batches = 0;
    const f = setup(
      (path, body) => {
        if (path.endsWith("/tool-event-bindings")) {
          batches++;
          expect(body.connections).toEqual([connection]);
          return Response.json(
            (body.eventIds as string[])
              .filter((id) => id !== events[3]!.id)
              .map((eventId) => ({
                eventId,
                turnId,
                connectionIndex: 0,
                toolName: "edit",
                callId: "c",
                created: { id: created.id, sequence: 1 },
              })),
          );
        }
        if (path.endsWith("/stream"))
          return new Response(
            events
              .slice(1)
              .map((e) => sseBlock(e))
              .join(""),
            { headers: { "content-type": "text/event-stream" } },
          );
        return Response.json(events);
      },
      {
        toolPresentation: {
          connections: () => [connection],
          async project(input) {
            expect(input.connection).toEqual(connection);
            expect(input.toolName).toBe("edit");
            expect(await input.readArguments()).toEqual(internal);
            if (input.kind === "output") expect(input.output).toMatchObject(internal);
            return {
              ...internal,
              title: "Edit record",
              target: "Record 42",
              action: "Edit",
              refresh: { records: ["record"], jobs: [{ ...target, ...internal }] },
              highlights: [
                {
                  ...highlight,
                  ...internal,
                  related: highlight.related.map((r) => ({ ...r, ...internal })),
                },
              ],
              ...linkFields,
              open: { ...target, ...internal },
            };
          },
          initiatedHere: () => here,
        },
      },
    );
    const text = await (await f.call(`${chat}/events`)).text();
    checkPublic(text);
    expect(text).not.toContain(connection.connectionId);
    const page = JSON.parse(text);
    expect(batches).toBe(1);
    expect(page[0].payload.presentation).toEqual({
      title: "Edit record",
      action: "Edit",
      target: "Record 42",
    });
    expect(page[1].payload.approvals[0].presentation).toEqual(page[0].payload.presentation);
    expect(page[1].payload.approvals[1]).not.toHaveProperty("presentation");
    expect(page[2].payload.presentation.refresh).toEqual({
      records: ["record"],
      jobs: [target],
      all: false,
    });
    expect(page[2].payload.presentation).not.toHaveProperty("highlights");
    expect(page[3].payload).toEqual({ id: "other" });
    expect(page[4].payload.presentation.highlights).toEqual([highlight]);
    expect(page[4].payload.presentation).not.toHaveProperty("open");
    const frames = [];
    for await (const frame of parseSseStream((await f.call(`${chat}/events/stream`)).body!))
      frames.push(JSON.parse(frame.data));
    expect(frames).toEqual(page.slice(1));
    here = true;
    const mine = JSON.parse(await (await f.call(`${chat}/events`)).text());
    expect(mine[4].payload.presentation.open).toEqual(target);
    expect(mine[2].payload.presentation).not.toHaveProperty("open");
    // Two tabs on one device get the same inert data. A replay is not a
    // navigation instruction, even when the device check would have passed.
    for (const hint of [show, { ...show, onCall: true }, { ...show, forMessage: "" }, null]) {
      linkFields = { show: hint && { ...hint, ...internal } };
      const history = await (await f.call(`${chat}/events`)).text();
      checkPublic(history);
      const items = JSON.parse(history);
      expect(items[0].payload.presentation).not.toHaveProperty("show");
      expect(items[2].payload.presentation).not.toHaveProperty("show");
      expect(items[4].payload.presentation).not.toHaveProperty("open");
      expect(items[4].payload.presentation.show).toEqual(hint?.forMessage ? hint : undefined);
      here = false;
      const live = [];
      for await (const frame of parseSseStream((await f.call(`${chat}/events/stream`)).body!))
        live.push(JSON.parse(frame.data));
      expect(live).toEqual(items.slice(1));
      here = true;
    }
  });

  test("related chats and workspace changes also respect host session access", async () => {
    const other = { ...session, id: "excluded", title: hidden };
    const f = setup(
      (path) => {
        if (path.endsWith("/stream"))
          return new Response(
            `data: ${JSON.stringify({ type: "workspace.sessions.changed", workspaceId: WORKSPACE_ID, sessionIds: [SESSION_ID, other.id] })}\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        if (path.endsWith("/lineage"))
          return Response.json({
            ancestors: [other],
            children: [{ session: other, children: [] }],
          });
        return Response.json([{ ...session, parentSessionId: other.id }, other]);
      },
      {},
      { authorizeSession: (id) => id === SESSION_ID },
    );
    for (const path of [`${root}/sessions`, `${chat}/lineage`, `${root}/live-events/stream`]) {
      const response = await f.call(path);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain("excluded");
      checkPublic(text);
    }
  });

  test("live frames and replay have identical public events including UTF-8, gaps, and compact cursors", async () => {
    const events = [
      {
        ...makeEvent(1, "agent.message.delta", { text: "hi 🫐", coalescedUntil: 2, ...internal }),
        coveredThrough: 2,
      },
      makeEvent(3, "agent.model.usage", internal),
      makeEvent(4, "future.private", internal),
    ];
    const bytes = new TextEncoder().encode(
      `: ${hidden}\n\n${sseBlock(events[0]!, 2)}${sseBlock(events[1]!)}${sseBlock(events[2]!)}`.replaceAll(
        "\n",
        "\r\n",
      ),
    );
    const f = setup((path) =>
      path.endsWith("/stream")
        ? new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
                controller.close();
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          )
        : Response.json(events, {
            headers: {
              "x-opengeni-forensic-exact": "true",
              "x-opengeni-covered-last": "4",
              "x-opengeni-page-bytes": "99999",
              "x-opengeni-has-more": "true",
              "x-opengeni-next-after": "4",
              "x-opengeni-usage": hidden,
            },
          }),
    );
    const page = await f.call(`${chat}/events?compact=1`);
    const text = await page.text();
    checkPublic(text);
    expect(page.headers.get("x-opengeni-page-bytes")).toBe(
      String(new TextEncoder().encode(text).length),
    );
    expect(page.headers.get("x-opengeni-forensic-exact")).toBe("false");
    expect(page.headers.get("x-opengeni-next-after")).toBe("4");
    expect(page.headers.has("x-opengeni-usage")).toBe(false);
    const response = await f.call(`${chat}/events/stream`);
    const frames = [];
    for await (const frame of parseSseStream(response.body!)) frames.push(frame);
    checkPublic(JSON.stringify(frames));
    expect(frames.map((frame) => frame.id)).toEqual(["2", "3", "4"]);
    expect(frames.map((frame) => frame.event)).toEqual([
      "agent.message.delta",
      "session.event.envelope_omitted",
      "session.event.envelope_omitted",
    ]);
    expect(frames.map((frame) => SessionEvent.parse(JSON.parse(frame.data)))).toEqual(
      JSON.parse(text),
    );
    expect(JSON.parse(text)[0].payload.text).toBe("hi 🫐");
  });

  test("SDK event pages retain count truncation, coverage and resume cursors", async () => {
    const f = setup(() =>
      Response.json([{ ...makeEvent(7, "agent.reasoning.delta", internal), coveredThrough: 12 }], {
        headers: {
          "x-opengeni-page-max-bytes": "10000",
          "x-opengeni-page-truncated": "true",
          "x-opengeni-has-more": "true",
          "x-opengeni-truncated-by": "count",
          "x-opengeni-next-after": "12",
          "x-opengeni-event-mode": "monitoring",
          "x-opengeni-event-direction": "after",
          "x-opengeni-covered-first": "7",
          "x-opengeni-covered-last": "12",
          "x-opengeni-payload-mode": "summary",
        },
      }),
    );
    const page = await f.browser.listEventPage(WORKSPACE_ID, SESSION_ID, {
      after: 6,
      compact: true,
    });
    expect(page).toMatchObject({
      truncatedBy: "count",
      hasMore: true,
      nextAfter: 12,
      coveredSequence: { first: 7, last: 12 },
      events: [{ sequence: 7, coveredThrough: 12, type: "session.event.envelope_omitted" }],
    });
    checkPublic(f.wire.join("\n"));
  });

  test("cancelling during an idle read reaches the source; heartbeats reveal no private bytes", async () => {
    let stopped!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      stopped = resolve;
    });
    const f = setup(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              stopped();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
      {},
      { heartbeatMs: 10 },
    );
    const reader = (await f.call(`${chat}/events/stream`)).body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(": ping\n\n");
    await reader.cancel();
    await cancelled;
  });
});
