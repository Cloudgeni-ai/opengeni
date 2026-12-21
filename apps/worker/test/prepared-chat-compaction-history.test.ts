/**
 * Moving Chat Completions routes (Gemini through Antigravity among them) to
 * the prepared-prefix checkpoint changes only the request that asks for the
 * summary. The history a compaction stores, and so every request after it,
 * must be exactly what the standalone checkpoint request stored before.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ModelRequest } from "@openai/agents";
import OpenAI from "openai";
import {
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getActiveSessionHistoryItems,
  requestSessionCompaction,
  withWorkspaceRls,
} from "@opengeni/db";
import * as schema from "@opengeni/db/schema";
import type { ResolvedModelProvider } from "@opengeni/config";
import { OpenGeniChatCompletionsModel, summarizeForCompaction } from "@opengeni/runtime";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  maybeCompactContext,
  type CompactionSummarizer,
} from "../src/activities/context-compaction";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("prepared-chat-compaction-history");
  if (!acquired) throw new Error("PostgreSQL is required");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const PROVIDER_ID = "antigravity-subscription";
const MODEL = "gemini-3-flash";
const SUMMARY = "Release 4 ships Friday; the notes are checked. Continue with the changelog.";
const provider = {
  id: PROVIDER_ID,
  label: "Google Antigravity",
  kind: "antigravity-subscription",
  api: "chat",
  wireProfile: "openai",
  builtin: false,
  baseUrl: "https://chat-history.example.test/v1",
} as unknown as ResolvedModelProvider;

const items = [
  { type: "message", role: "user", content: "Check the release notes." },
  {
    type: "function_call",
    callId: "call-read",
    name: "read_file",
    arguments: '{"path":"NOTES.md"}',
    status: "completed",
    providerData: {
      extra_content: { google: { thought_signature: "sig-read" } },
      "opengeni.artifact_origin.v1": PROVIDER_ID,
    },
  },
  {
    type: "function_call_result",
    callId: "call-read",
    name: "read_file",
    status: "completed",
    output: { type: "text", text: "Release 4 ships Friday. ".repeat(200) },
  },
  {
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "Release 4 ships Friday." }],
  },
  { type: "message", role: "user", content: "Now update the changelog." },
];

const prepared: Omit<ModelRequest, "input"> = {
  systemInstructions: "Fixed leading instructions",
  modelSettings: {},
  tools: [
    {
      type: "function",
      name: "read_file",
      description: "Read a workspace file",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      strict: false,
    },
  ],
  handoffs: [],
  outputType: "text",
  tracing: false,
};

/** A provider that answers every request with SUMMARY, in either response form. */
function providerClient(bodies: Array<Record<string, unknown>>) {
  return new OpenAI({
    apiKey: "fixture",
    baseURL: provider.baseUrl,
    maxRetries: 0,
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      if (body.stream !== true)
        return Response.json({
          id: "c",
          object: "chat.completion",
          created: 0,
          model: MODEL,
          choices: [
            { index: 0, message: { role: "assistant", content: SUMMARY }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        });
      const chunk = (choices: unknown[], extra = {}) =>
        `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: MODEL, choices, ...extra })}\n\n`;
      return new Response(
        chunk([{ index: 0, delta: { content: SUMMARY }, finish_reason: null }]) +
          chunk([{ index: 0, delta: {}, finish_reason: "stop" }]) +
          chunk([], { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }) +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
}

async function compactedHistory(mode: "standalone" | "prepared") {
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Chat compaction",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Chat compaction",
    subjectId: "synthetic-chat-compaction-owner",
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "scripted",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await withWorkspaceRls(client.db, grant.workspaceId, async (db) => {
    await db.insert(schema.sessionHistoryItems).values(
      items.map((item, position) => ({
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: session.id,
        item,
        position,
      })),
    );
  });
  await requestSessionCompaction(client.db, grant.workspaceId, session.id);
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("Expected a claimed compaction");
  const bodies: Array<Record<string, unknown>> = [];
  const openai = providerClient(bodies);
  const options = { api: "chat" as const, client: openai, provider, model: MODEL };
  // Before: the standalone request (system prompt and a flattened transcript).
  // After: the agent's prepared prefix, extending the withheld ordinary request.
  const summarize: CompactionSummarizer =
    mode === "standalone"
      ? (settings, input) =>
          summarizeForCompaction(settings, input, {
            ...options,
            systemInstructions: "Fixed leading instructions",
          })
      : (settings, input) =>
          summarizeForCompaction(settings, input, {
            ...options,
            preparedRequest: prepared,
            routeModel: new OpenGeniChatCompletionsModel(openai, MODEL, undefined, PROVIDER_ID),
          });
  if (mode === "prepared") summarize.withheldWireHistory = () => [...items];
  const result = await maybeCompactContext(
    client.db,
    testSettings(),
    {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      turnId: claimed.turn.id,
      attemptId,
      executionGeneration: claimed.turn.executionGeneration,
    },
    null,
    summarize,
    { force: true, trigger: "operator" },
  );
  expect(result.compacted).toBe(true);
  expect(bodies).toHaveLength(1);
  const stored = (await getActiveSessionHistoryItems(client.db, grant.workspaceId, session.id)).map(
    (row) => row.item,
  );
  // Ids that differ only because each run is its own chat.
  return {
    body: bodies[0]!,
    stored: JSON.parse(
      JSON.stringify(stored)
        .replaceAll(claimed.turn.id, "<turn>")
        .replaceAll(session.id, "<session>"),
    ) as unknown[],
  };
}

test("a prepared-prefix checkpoint stores the same history the standalone checkpoint stored", async () => {
  const before = await compactedHistory("standalone");
  const after = await compactedHistory("prepared");
  // The requests differ as intended: a flattened transcript before, the
  // chat's own messages, tools and the appended instruction after.
  expect(before.body.tools).toBeUndefined();
  expect((before.body.messages as unknown[]).length).toBe(2);
  expect(after.body.tools).toEqual([
    expect.objectContaining({
      type: "function",
      function: expect.objectContaining({ name: "read_file" }),
    }),
  ]);
  expect((after.body.messages as unknown[]).length).toBeGreaterThan(items.length);
  // The stored history is identical, so every later request is unchanged.
  expect(JSON.stringify(after.stored)).toContain(SUMMARY);
  expect(after.stored).toEqual(before.stored);
}, 60_000);
