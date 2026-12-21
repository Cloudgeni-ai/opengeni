import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import type { Model, ModelRequest, ModelResponse, StreamEvent } from "@openai/agents";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { assistantMessage } from "@opengeni/testing/scripted-model";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  getActiveSessionHistoryItemsPaged,
  initializeSessionStartAtomically,
  listSessionEvents,
} from "@opengeni/db";
import { createProductionAgentRuntime, type OpenGeniRuntime } from "@opengeni/runtime";
import { createActivityTestHarness } from "../src/activities";

// A model that searched the web can end sentences with the provider's private
// citation handles, which name no page anyone can open, and cite links that
// carry the search's tracking. The session's events (what every client,
// integration and export reads) carry the answer without either, streamed or
// completed, while model history keeps the provider's exact bytes. Real worker
// turn path, real PostgreSQL in the production RLS posture, an offline
// streaming model.
setDefaultTimeout(120_000);
let shared: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("provider-answer-text");
  if (!acquired) throw new Error("Native PostgreSQL required for provider answer text tests");
  shared = acquired;
  app = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);
afterAll(async () => {
  await app?.close();
  await shared?.release();
}, 60_000);

/** A handle's UTF-8 bytes exactly as a Codex model wrote it in a stored answer. */
const HANDLE = Buffer.from(
  "ee888063697465ee88827475726e32313132383373656172636830ee8881",
  "hex",
).toString("utf8");
const GROUPED = "\uE200cite\uE202turn3search1\uE202turn3view0\uE201";
/**
 * A handle the model never closed, ended by the paragraph break after it; a
 * stray closing delimiter comes later, after a complete handle.
 */
const UNCLOSED = "\uE200cite\uE202\uE202";
const ANSWER = `The permit is required from 1 July. ${HANDLE}\n\nApply before the work starts: [form](https://www.example.org/permits/apply?lang=en&utm_source=openai). ${GROUPED} That is all. ${UNCLOSED}\n\nAsk again ${HANDLE} any time.\uE201 citeturn0search1turn0news2`;
const CLEAN =
  "The permit is required from 1 July.\n\nApply before the work starts: [form](https://www.example.org/permits/apply?lang=en). That is all.\n\nAsk again any time.";

/** Streams one answer in small fragments that split both handles and the link. */
class StreamingAnswerModel implements Model {
  async getResponse(): Promise<ModelResponse> {
    throw new Error("streamed only");
  }
  async *getStreamedResponse(_request: ModelRequest): AsyncIterable<StreamEvent> {
    yield { type: "response_started" };
    for (let at = 0; at < ANSWER.length; at += 5) {
      yield {
        type: "output_text_delta",
        itemId: "msg-answer",
        delta: ANSWER.slice(at, at + 5),
      } as StreamEvent;
    }
    yield {
      type: "response_done",
      response: {
        id: "done-answer",
        output: [assistantMessage(ANSWER, "msg-answer")],
        usage: { requests: 1, inputTokens: 40, outputTokens: 30, totalTokens: 70 },
      },
    } as StreamEvent;
  }
}

function offlineRuntime(model: Model): OpenGeniRuntime {
  const production = createProductionAgentRuntime({ model });
  return {
    ...production,
    configure: () => {},
    resolveTurnModel: () => ({
      provider: { id: "test-chat", label: "Offline", kind: "api-key", api: "chat", builtin: false },
      client: {} as NonNullable<ReturnType<OpenGeniRuntime["resolveTurnModel"]>>["client"],
      model,
      configured: {
        id: "scripted-model",
        label: "Offline",
        providerId: "test-chat",
        providerLabel: "Offline",
        api: "chat",
        contextWindowTokens: 250_000,
        effectiveContextWindowTokens: 250_000,
        autoCompactTokenLimit: 225_000,
        reasoningEffort: false,
        hostedWebSearch: false,
      },
    }),
  };
}

test("events carry the answer without citation handles or link tracking; model history keeps them", async () => {
  const subjectId = `user:citation-handles:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "citation-handles",
    accountExternalId: crypto.randomUUID(),
    accountName: "Citation handles",
    workspaceExternalSource: "citation-handles",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Citation handles",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(app.db, {
    accountId: grant.accountId,
    workspaceId,
    createdBy: { kind: "subject", subjectId },
    initialMessage: "Do I need a permit?",
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(app.db, {
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
    goal: null,
  });
  const bus = new MemoryEventBus();

  const result = await createActivityTestHarness({
    settings: testSettings({
      databaseUrl: shared.appUrl,
      openaiModel: "scripted-model",
      sandboxBackend: "none",
    }),
    db: app.db,
    bus,
    runtime: offlineRuntime(new StreamingAnswerModel()),
  }).runAgentTurn({
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  expect(result.status).toBe("idle");

  const stored = await listSessionEvents(app.db, workspaceId, session.id, {
    after: 0,
    limit: 500,
  });
  // What live subscribers received, and what any later reader gets.
  const live = bus.published.flat().filter((event) => event.sessionId === session.id);
  for (const events of [stored, live]) {
    const text = (type: string) =>
      events
        .filter((event) => event.type === type)
        .map((event) => (event.payload as { text: string }).text);
    expect(text("agent.message.delta").join("")).toBe(CLEAN);
    expect(text("agent.message.completed")).toEqual([CLEAN]);
    const completed = events.find((event) => event.type === "turn.completed");
    expect((completed?.payload as { output?: string } | undefined)?.output).toBe(CLEAN);
  }
  expect(JSON.stringify(stored)).not.toMatch(
    /[\uE200-\uE202]|turn\d+(?:search|view)\d|utm_source/u,
  );

  const history = await getActiveSessionHistoryItemsPaged(app.db, workspaceId, session.id);
  const answer = history
    .map((row) => row.item as { role?: string; content?: Array<{ text?: string }> })
    .find((item) => item.role === "assistant");
  expect(answer?.content?.[0]?.text).toBe(ANSWER);
});
