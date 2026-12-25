import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { tool, type Tool } from "@openai/agents";
import type { ResolvedModelProvider } from "@opengeni/config";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  getActiveSessionHistoryItems,
  initializeSessionStartAtomically,
  listSessionEvents,
  readActiveSessionHistory,
} from "@opengeni/db";
import {
  ANTHROPIC_REQUEST_MAX_BYTES,
  createProductionAgentRuntime,
  type OpenGeniRuntime,
  type RetainableSessionImageOutputHook,
  withRetainableSessionImageOutputHook,
} from "@opengeni/runtime";
import type { ObjectStorage } from "@opengeni/storage";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import sharp from "sharp";
import { AnthropicMessagesModel } from "../../../packages/runtime/src/anthropic-messages";
import { instrumentedModelFetch } from "../../../packages/runtime/src/model-provider-client";
import { createActivityTestHarness } from "../src/activities";

// One turn that opens many pictures on Claude, through the production worker,
// the real Claude request builder and PostgreSQL. Only the provider's HTTP
// endpoint is scripted, so every request is measured as it would be sent.

type Block = {
  type: string;
  id?: string;
  tool_use_id?: string;
  text?: string;
  content?: string | Block[];
};
type Message = { role: string; content: string | Block[] };
type Sent = { bytes: number; messages: Message[]; checkpoint: boolean; answered: boolean };

const OMITTED = "[An earlier image was omitted from the conversation to save context.";
const NOT_SHOWN = "[The image content of this result was not shown: the request was too large.";

/** One storage per test chat, shared by every worker that runs it. */
function memoryStorage(): ObjectStorage {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  return {
    bucket: "many-pictures",
    backend: "s3-compatible",
    maxSinglePutSizeBytes: 5_000_000_000,
    putObject: async (input: { key: string; body: Uint8Array; contentType: string }) => {
      objects.set(input.key, { bytes: input.body, contentType: input.contentType });
    },
    getObjectBytes: async (key: string) => objects.get(key) ?? null,
    deleteObject: async (key: string) => void objects.delete(key),
  } as unknown as ObjectStorage;
}

function answer(id: string, blocks: Array<{ text: string } | { call: string; path: string }>) {
  const events: unknown[] = [
    {
      type: "message_start",
      message: { id, content: [], usage: { input_tokens: 1_000, output_tokens: 1 } },
    },
  ];
  blocks.forEach((block, index) => {
    if ("text" in block)
      events.push(
        { type: "content_block_start", index, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } },
      );
    else
      events.push(
        {
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id: block.call, name: "view_image", input: {} },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: block.path }) },
        },
      );
    events.push({ type: "content_block_stop", index });
  });
  events.push(
    {
      type: "message_delta",
      delta: { stop_reason: blocks.some((block) => "call" in block) ? "tool_use" : "end_turn" },
      usage: { output_tokens: 10 },
    },
    { type: "message_stop" },
  );
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

const blocks = (message: Message): Block[] =>
  typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
const results = (messages: Message[]) =>
  messages.flatMap(blocks).filter((block) => block.type === "tool_result");
const pictures = (result: Block) =>
  Array.isArray(result.content) ? result.content.filter((block) => block.type === "image") : [];
const noted = (result: Block, text: string) =>
  pictures(result).length === 0 && JSON.stringify(result.content).includes(text);

/** The conversation as the prompt cache sees it: without the moving cache markers. */
const conversation = (messages: Message[]) =>
  messages.flatMap((message) =>
    blocks(message).map((block) =>
      JSON.stringify({ role: message.role, block }, (key, value) =>
        key === "cache_control" ? undefined : value,
      ),
    ),
  );
/** Requests that changed something an earlier request already sent. */
function rewrites(requests: Sent[]) {
  let count = 0;
  for (let index = 1; index < requests.length; index += 1) {
    const before = conversation(requests[index - 1]!.messages);
    const after = conversation(requests[index]!.messages);
    if (before.some((block, position) => after[position] !== block)) count += 1;
  }
  return count;
}

describe("a Claude turn that opens many pictures", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof createDb>;
  let picture: Buffer;
  const endpoints: Array<{ stop(force?: boolean): unknown }> = [];
  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("claude-many-pictures");
    if (!acquired) throw new Error("PostgreSQL is required");
    shared = acquired;
    client = createDb(shared.appUrl);
    const noise = Buffer.alloc(420 * 420 * 3);
    let seed = 7;
    for (let index = 0; index < noise.length; index += 1) {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      noise[index] = seed >> 16;
    }
    picture = await sharp(noise, { raw: { width: 420, height: 420, channels: 3 } })
      .jpeg({ quality: 88 })
      .toBuffer();
    // About what a drawing page takes in a request.
    expect(picture.toString("base64").length).toBeGreaterThan(150_000);
    expect(picture.toString("base64").length).toBeLessThan(260_000);
  }, 180_000);
  afterAll(async () => {
    for (const endpoint of endpoints) await endpoint.stop(true);
    await client?.close();
    await shared?.release();
  }, 60_000);

  /**
   * A chat whose model opens `steps[n]` pictures in its nth answer. `provider`
   * may answer a request itself, for example with a refusal.
   */
  async function chat(
    steps: number[],
    provider: (request: Sent, index: number) => Response | undefined = () => undefined,
  ) {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Many pictures",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Many pictures",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
    const session = await createSession(client.db, {
      ...scope,
      initialMessage: "Go through all the drawings",
      resources: [],
      metadata: {},
      model: "claude-fixture",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await initializeSessionStartAtomically(client.db, {
      ...scope,
      sessionId: session.id,
      reasoningEffortFallback: "medium",
      createdEventPayload: {},
      goal: null,
    });
    const requests: Sent[] = [];
    const page = (id: string) => /^page-(\d+)-(\d+)$/.exec(id);
    // The agent and its checkpoint both reach the endpoint over HTTP.
    const endpoint = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      maxRequestBodySize: 64 * 1024 * 1024,
      fetch: async (incoming) => {
        const text = await incoming.text();
        const { messages, stream } = JSON.parse(text) as { messages: Message[]; stream?: boolean };
        const last = JSON.stringify(blocks(messages.at(-1)!).at(-1));
        const sent: Sent = {
          bytes: Buffer.byteLength(text),
          messages,
          checkpoint: /checkpoint|summar/i.test(last) && !last.includes("tool_result"),
          answered: false,
        };
        const own = provider(sent, requests.push(sent) - 1);
        if (own) return own;
        sent.answered = true;
        if (sent.checkpoint)
          return stream
            ? answer(`msg_${requests.length}`, [{ text: "Earlier drawings were read." }])
            : Response.json({
                id: `msg_${requests.length}`,
                type: "message",
                role: "assistant",
                content: [{ type: "text", text: "Earlier drawings were read." }],
                stop_reason: "end_turn",
                usage: { input_tokens: 1_000, output_tokens: 10 },
              });
        // Like a real model, it continues from the calls it is shown.
        const done = results(messages).map((result) => Number(page(result.tool_use_id!)?.[1]));
        const step = Math.max(-1, ...done) + 1;
        const count = steps[step];
        return answer(
          `msg_${requests.length}`,
          count === undefined
            ? [{ text: "All drawings are read." }]
            : [
                { text: `Reading step ${step}.` },
                ...Array.from({ length: count }, (_, index) => ({
                  call: `page-${step}-${index}`,
                  path: `/workspace/${step}/${index}.jpg`,
                })),
              ],
        );
      },
    });
    endpoints.push(endpoint);
    const resolved = {
      id: "claude-fixture",
      label: "Fixture",
      api: "anthropic-messages",
      kind: "api-key",
      builtin: false,
      apiKey: "fixture",
      baseUrl: endpoint.url.origin,
      anthropic: { auth: "api-key" },
    } as unknown as ResolvedModelProvider;
    const model = new AnthropicMessagesModel(
      resolved,
      "claude-opus-4-6",
      // The production transport, so the turn records its model requests.
      instrumentedModelFetch(resolved.id, fetch),
    );
    const objectStorage = memoryStorage();
    /** One attempt on a worker of its own: only the database and storage are shared. */
    const run = async () => {
      const production = createProductionAgentRuntime({ model });
      const runtime: OpenGeniRuntime = {
        ...production,
        generateSessionTitle: undefined,
        configure: () => undefined,
        resolveTurnModel: () =>
          ({
            provider: resolved,
            client: {},
            model,
            configured: {
              id: "claude-fixture",
              label: "Fixture",
              providerId: "claude-fixture",
              providerLabel: "Fixture",
              api: "anthropic-messages",
              contextWindowTokens: 1_000_000,
              effectiveContextWindowTokens: 1_000_000,
              autoCompactTokenLimit: 900_000,
              reasoningEffort: false,
              hostedWebSearch: false,
              inputModalities: ["text", "image"],
            },
          }) as unknown as ReturnType<OpenGeniRuntime["resolveTurnModel"]>,
        buildAgent: (...args) => {
          const agent = production.buildAgent(...args);
          const { onRetainableSessionImageOutput } = args.find(
            (arg) => arg && typeof arg === "object" && "onRetainableSessionImageOutput" in arg,
          ) as { onRetainableSessionImageOutput: RetainableSessionImageOutputHook };
          const viewImage = tool({
            name: "view_image",
            description: "Open a picture",
            parameters: {
              type: "object" as const,
              properties: { path: { type: "string" } },
              required: ["path"],
              additionalProperties: false as const,
            },
            strict: false,
            execute: async (input: unknown) => {
              const { path } = input as { path: string };
              // A JPEG comment with the path makes each picture its own file.
              const comment = Buffer.from(path);
              const bytes = Buffer.concat([
                picture.subarray(0, 2),
                Buffer.from([0xff, 0xfe, 0, comment.length + 2]),
                comment,
                picture.subarray(2),
              ]);
              // The shape of the production tool (`withStructuredViewImageFunctionResults`).
              return {
                type: "image",
                image: { url: `data:image/jpeg;base64,${bytes.toString("base64")}` },
              };
            },
          });
          agent.tools.push(
            ...withRetainableSessionImageOutputHook(
              [viewImage as Tool<unknown>],
              onRetainableSessionImageOutput,
            ),
          );
          return agent;
        },
      };
      const activities = createActivityTestHarness({
        settings: testSettings({
          databaseUrl: shared.appUrl,
          openaiModel: "claude-fixture",
          sandboxBackend: "none",
          contextWindowTokens: 1_000_000,
        }),
        db: client.db,
        bus: new MemoryEventBus(),
        objectStorage,
        runtime,
      });
      return await activities.runAgentTurn({
        ...scope,
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
    };
    const events = async () => {
      const all: Awaited<ReturnType<typeof listSessionEvents>> = [];
      for (let after = 0; ;) {
        const batch = await listSessionEvents(client.db, scope.workspaceId, session.id, {
          after,
          limit: 1_000,
        });
        all.push(...batch);
        if (batch.length < 1_000) return all;
        after = batch.at(-1)!.sequence;
      }
    };
    const eventTypes = async () => (await events()).map((event) => event.type);
    const modelRequests = async () =>
      (await events())
        .filter((event) => event.type === "agent.model.request")
        .map((event) => (event.payload as { phase: string }).phase);
    const notes = async () => {
      const { items } = await readActiveSessionHistory(client.db, scope.workspaceId, session.id);
      return items
        .filter((row) => row.item.type === "function_call_result")
        .map((r) => r.imageNote);
    };
    const history = async () =>
      (await getActiveSessionHistoryItems(client.db, scope.workspaceId, session.id)).map(
        (row) => row.item,
      );
    return { run, requests, eventTypes, modelRequests, notes, history };
  }

  const shownInLastStep = (request: Sent, step: number) =>
    results(request.messages)
      .filter((result) => result.tool_use_id!.startsWith(`page-${step}-`))
      .filter((result) => pictures(result).length === 1).length;

  test("older pictures become notes as often as needed, and every step is seen whole", async () => {
    // 32 answers with ten pictures each: about 65 MB of pictures in one turn.
    const steps = Array.from({ length: 32 }, () => 10);
    const { run, requests, eventTypes, notes, history } = await chat(steps);
    expect(await run()).toMatchObject({ status: "idle" });

    expect(requests).toHaveLength(steps.length + 1);
    for (const [index, request] of requests.entries()) {
      expect(request.bytes).toBeLessThanOrEqual(ANTHROPIC_REQUEST_MAX_BYTES);
      if (index > 0) expect(shownInLastStep(request, index - 1)).toBe(10);
    }
    const types = await eventTypes();
    expect(types).toContain("turn.completed");
    expect(types).not.toContain("turn.failed");
    // No text was given up for the pictures.
    expect(types).not.toContain("session.context.compaction.started");
    expect(JSON.stringify(requests.at(-1)!.messages)).toContain("Reading step 0.");
    // The history changed once per swap, and only grew in between.
    expect(rewrites(requests)).toBe(2);
    const last = results(requests.at(-1)!.messages);
    expect(last).toHaveLength(320);
    expect(noted(last[0]!, OMITTED)).toBe(true);
    expect(JSON.stringify(last[0])).toContain("/workspace/0/0.jpg");
    const stored = await notes();
    expect(stored.filter((note) => note === "older").length).toBe(
      last.filter((result) => noted(result, OMITTED)).length,
    );
    expect(stored).not.toContain("too_large");
    // The stored pictures themselves are untouched.
    expect(JSON.stringify(await history()).match(/"retained_artifact"/g)).toHaveLength(320);
  }, 300_000);

  test("a step too large on its own shows the first pictures and says which ones to open again", async () => {
    const { run, requests, eventTypes, notes } = await chat([150, 3]);
    expect(await run()).toMatchObject({ status: "idle" });
    expect(requests).toHaveLength(3);
    const step = results(requests[1]!.messages);
    const shown = step.filter((result) => pictures(result).length === 1);
    const hidden = step.filter((result) => noted(result, NOT_SHOWN));
    expect(shown.length + hidden.length).toBe(150);
    expect(step.slice(0, shown.length)).toEqual(shown);
    // It fills the request instead of hiding more than it must.
    expect(requests[1]!.bytes).toBeLessThanOrEqual(ANTHROPIC_REQUEST_MAX_BYTES);
    expect(requests[1]!.bytes).toBeGreaterThan(ANTHROPIC_REQUEST_MAX_BYTES * 0.95);
    expect(JSON.stringify(hidden.at(-1)!.content)).toContain(
      JSON.stringify(
        '[The image content of this result was not shown: the request was too large. To see it, call view_image with path "/workspace/0/149.jpg" in a later step; it shows the file as it is now.]',
      ).slice(1, -1),
    );
    expect(shownInLastStep(requests[2]!, 1)).toBe(3);
    // The unseen ones keep their own text when older pictures are swapped later.
    expect(results(requests[2]!.messages).filter((r) => noted(r, NOT_SHOWN))).toHaveLength(
      hidden.length,
    );
    expect((await notes()).filter((note) => note === "too_large")).toHaveLength(hidden.length);
    expect(await eventTypes()).not.toContain("session.context.compaction.started");
  }, 300_000);

  test("a few older pictures go before any text or any unread picture", async () => {
    const fits = Math.floor(
      (ANTHROPIC_REQUEST_MAX_BYTES - 400_000) / picture.toString("base64").length,
    );
    // Four older pictures are fewer than one batch of the rule; the step alone just fits.
    const { run, requests, eventTypes } = await chat([4, fits, 20]);
    expect(await run()).toMatchObject({ status: "idle" });
    const types = await eventTypes();
    expect(types).not.toContain("session.context.compaction.started");
    expect(types).not.toContain("turn.failed");
    expect(requests).toHaveLength(4);
    expect(shownInLastStep(requests[2]!, 0)).toBe(0);
    expect(shownInLastStep(requests[2]!, 1)).toBe(fits);
    expect(shownInLastStep(requests[3]!, 2)).toBe(20);
  }, 300_000);

  const tooLarge = () =>
    Response.json(
      { type: "error", error: { type: "request_too_large", message: "too large" } },
      { status: 413 },
    );

  test("each answer of the model allows one more checkpoint, and a refused one still goes on", async () => {
    // About seven pictures fit. Every step needs its pictures halved more than
    // once, so each time the checkpoint is refused before it could repeat.
    const { run, requests, eventTypes, modelRequests } = await chat([30, 30, 2], (request) =>
      request.bytes > 1_500_000 ? tooLarge() : undefined,
    );
    expect(await run()).toMatchObject({ status: "idle" });
    const types = await eventTypes();
    expect(types).not.toContain("turn.failed");
    expect(types.filter((type) => type === "session.context.compaction.started")).toHaveLength(2);
    const answered = requests.filter((request) => request.answered && !request.checkpoint);
    expect(answered).toHaveLength(4);
    expect((await modelRequests()).filter((phase) => phase === "completed")).toHaveLength(4);
    for (const [index, count] of [30, 30].entries()) {
      const shown = shownInLastStep(answered[index + 1]!, index);
      expect(shown).toBeGreaterThan(0);
      expect(shown).toBeLessThan(count);
    }
    expect(shownInLastStep(answered[3]!, 2)).toBe(2);
  }, 300_000);

  test("one picture per step costs no checkpoint at an endpoint with a low limit", async () => {
    const { run, requests, eventTypes } = await chat(
      Array.from({ length: 25 }, () => 1),
      (request) => (request.bytes > 1_500_000 ? tooLarge() : undefined),
    );
    expect(await run()).toMatchObject({ status: "idle" });
    expect(await eventTypes()).not.toContain("session.context.compaction.started");
    const answered = requests.filter((request) => request.answered);
    expect(answered).toHaveLength(26);
    for (const [index, request] of answered.slice(1).entries())
      expect(shownInLastStep(request, index)).toBe(1);
    // One refusal per swap.
    expect(requests.length - answered.length).toBe(rewrites(answered));
  }, 300_000);

  test("a request the endpoint refuses even after a checkpoint shows fewer unseen pictures", async () => {
    // A proxy with a limit of its own, far below ours.
    const { run, requests, eventTypes } = await chat([40], (request) =>
      request.bytes > 5_000_000 ? tooLarge() : undefined,
    );
    expect(await run()).toMatchObject({ status: "idle" });
    expect(await eventTypes()).not.toContain("turn.failed");
    const answered = requests.filter((request) => request.answered && !request.checkpoint);
    expect(shownInLastStep(answered.at(-1)!, 0)).toBeGreaterThan(0);
    expect(results(answered.at(-1)!.messages).some((r) => noted(r, NOT_SHOWN))).toBe(true);
  }, 300_000);

  test("another worker sends the same request after a restart right after the swap", async () => {
    let interrupted = 0;
    const { run, requests, notes } = await chat(
      Array.from({ length: 13 }, () => 10),
      (request) => {
        const swapped = results(request.messages).some((result) => noted(result, OMITTED));
        if (!swapped || interrupted > 0) return undefined;
        interrupted += 1;
        return new Response("", { status: 503 });
      },
    );
    expect(await run()).toMatchObject({ status: "recovering" });
    const before = requests.at(-1)!;
    const stored = await notes();
    expect(stored).toContain("older");
    const sent = requests.length;
    expect(await run()).toMatchObject({ status: "idle" });
    const after = requests[sent]!;
    const pictured = (request: Sent) =>
      results(request.messages).filter((result) => pictures(result).length === 1).length;
    expect(pictured(before)).toBe(10);
    expect(pictured(after)).toBe(pictured(before));
    const old = conversation(before.messages);
    expect(conversation(after.messages).slice(0, old.length)).toEqual(old);
    expect((await notes()).slice(0, stored.length)).toEqual(stored);
  }, 300_000);
});
