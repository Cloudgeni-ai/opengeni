import { describe, expect, test } from "bun:test";
import {
  SaveComposerDraftRequest,
  SessionEvent,
  SubmitComposerDraftRequest,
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
  answer: (path: string, body: Row) => Response,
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
      return answer(new URL(request.url).pathname, body);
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
      `${root}/live-events/stream`,
      `${chat}/configuration`,
      `${chat}/unknown`,
      `${chat}/events%2fstream`,
    ])
      expect((await f.call(path)).status).toBe(404);
    expect((await f.call(`${chat}/realtime`, {})).status).toBe(404);
    expect((await f.call(`${chat}/events?latest=receipt&resultMode=compact`)).status).toBe(404);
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
              "x-private": hidden,
            },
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
