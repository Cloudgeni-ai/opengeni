import { describe, expect, test } from "bun:test";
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
  answer: (path: string, body: Row, query: URLSearchParams) => Response,
  overrides: Partial<TextChoices> = {},
  options: Partial<SessionProxyHandlerOptions> = {},
) {
  const attempts: TextChoiceInput[] = [];
  const upstream: Row[] = [];
  const wire: string[] = [];
  const service = new OpenGeniEmbeddingClient({
    baseUrl: "https://api.example.test",
    apiKey: "test-key",
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const body = JSON.parse((await request.text()) || "{}");
      upstream.push(body);
      const url = new URL(request.url);
      return answer(url.pathname, body, url.searchParams);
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
  const browser = new OpenGeniBrowserClient({
    baseUrl,
    fetch: createTextChoiceFetch({
      baseUrl,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        wire.push(request.url, await request.clone().text());
        const response = await handler(request);
        if (!response.headers.get("content-type")?.includes("event-stream"))
          wire.push(await response.clone().text());
        return response;
      },
    }),
  });
  const call = (path: string, body?: Row, method = body ? "POST" : "GET") =>
    handler(
      new Request(`${baseUrl}/v1/text-choices${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
  return { handler, browser, attempts, upstream, wire, call, service };
}

function checkPublic(text: string) {
  expect(text).not.toContain(hidden);
  expect(text).not.toMatch(
    /"(?:model|models|provider|accountId|usage|metadata|tokens|reasoningEffort|latencyMode|future)"\s*:/,
  );
}

describe("text choices relay", () => {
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
    };
    const f = setup(() =>
      Response.json({
        ...internal,
        fields: [],
        samples: [{ ...sample, ...internal }],
        approvedBy: "account_owner",
        accountOwnerLabel: hidden,
        availableActions: ["reject"],
      }),
    );
    const review = await f.browser.getToolActionReview(WORKSPACE_ID, SESSION_ID, "approval");
    expect(review).toMatchObject({
      samples: [sample],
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
