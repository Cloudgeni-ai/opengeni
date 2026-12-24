import { afterEach, describe, expect, test } from "bun:test";
import { Agent, tool, type MCPServer } from "@openai/agents";
import type { AttemptToolDefinition } from "@opengeni/codemode";
import type { OpenSuffixPendingToolCall } from "@opengeni/db";
import { buildOpenGeniAgent, PrefixedMcpServer, prepareAgentTools } from "@opengeni/runtime";
import { testSettings } from "@opengeni/testing/settings";
import { z } from "zod";
import { resultItemForOpenSuffixMember } from "../src/activities/open-suffix-resume";

/**
 * A call that runs after its approval runs outside the SDK's own turn. Its
 * event must say that the tool failed, as the event of any other call does,
 * while the item the model reads keeps its exact bytes.
 */
const CALL_ID = "call_publish";
const FAILURE = "The page is locked by another editor.";
const MARKER = "The tool reported an error.";
const thrownText = (message: string) =>
  `An error occurred while running the tool. Please try again. Error: ${message}`;

type Behavior = () => unknown;
type ToolKind = "first-party" | "built-in" | "workspace or client server";

const settings = testSettings({ sandboxBackend: "none" });
const scope = {
  accountId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
  sessionId: "33333333-3333-4333-8333-333333333333",
  turnId: "44444444-4444-4444-8444-444444444444",
  attemptId: "55555555-5555-4555-8555-555555555555",
  executionGeneration: 1,
};
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

function scriptedServer(run: Behavior): MCPServer {
  return {
    name: "pages",
    cacheToolsList: false,
    async connect() {},
    async close() {},
    async listTools() {
      return [{ name: "publish", inputSchema: { type: "object", properties: {} } }];
    },
    async callTool() {
      return [];
    },
    async callToolResult() {
      return run();
    },
    async invalidateToolsCache() {},
  } as unknown as MCPServer;
}

async function agentWithTool(kind: ToolKind, run: Behavior): Promise<Agent<any, any>> {
  if (kind === "built-in") {
    const definition = {
      identity: { serverId: "opengeni", toolName: "publish" },
      modelName: "pages__publish",
      inputSchema: { type: "object", properties: {} },
      source: "opengeni",
      approval: "none",
      execute: async () => run(),
    } as unknown as AttemptToolDefinition;
    const prepared = await prepareAgentTools(settings, [], {
      ...scope,
      attemptToolDefinitions: [definition],
    });
    closers.push(() => prepared.close());
    return buildOpenGeniAgent(settings, [], { mcpServers: prepared.mcpServers });
  }
  // A server a workspace or a client configures is a prefixed server that is
  // not Opengeni's own catalog; both reach the model the same way.
  const firstPartyCatalog = kind === "first-party";
  const inner = scriptedServer(run);
  const server = new PrefixedMcpServer(
    inner,
    "pages",
    undefined,
    false,
    undefined,
    "pages",
    false,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    firstPartyCatalog,
  );
  return buildOpenGeniAgent(settings, [], { mcpServers: [server] });
}

async function resume(
  agent: Agent<any, any>,
  options: {
    name?: string;
    decision?: "approve" | "reject";
    mcpInputRequest?: OpenSuffixPendingToolCall["mcpInputRequest"];
  } = {},
) {
  const name = options.name ?? "pages__publish";
  const decision = options.decision ?? "approve";
  const outcome = await resultItemForOpenSuffixMember({
    agent,
    row: {
      callId: CALL_ID,
      callType: "function_call",
      callItem: { type: "function_call", callId: CALL_ID, name, arguments: "{}" },
      interruptionKind: "approval",
      tiedReasoningItems: [],
      resultItem: null,
      modelToolOutputTruncationTokens: null,
      ...(options.mcpInputRequest ? { mcpInputRequest: options.mcpInputRequest } : {}),
    },
    trigger: { type: "user.approvalDecision", payload: { approvalId: CALL_ID, decision } },
    humanInputResume: null,
    recordStart: async () => ({ accepted: true, started: true }),
  });
  if (!("resultItem" in outcome)) throw new Error("expected a finished call");
  return outcome;
}

/** The exact item the model reads, as its serialized form. */
function modelItem(text: string, name = "pages__publish"): string {
  return JSON.stringify({
    type: "function_call_result",
    name,
    callId: CALL_ID,
    output: { type: "text", text },
  });
}

const text = (value: string) => ({ type: "text", text: value });

describe("the event of a call that ran after its approval", () => {
  for (const kind of ["first-party", "built-in", "workspace or client server"] as const) {
    // The gateway behind a built-in tool hands the model the result's own blocks.
    const marked = kind !== "built-in";

    test(`${kind}: a returned error is recorded as one`, async () => {
      const agent = await agentWithTool(kind, () => ({
        isError: true,
        content: [text(FAILURE)],
      }));
      const outcome = await resume(agent);
      expect(outcome.eventOutput).toEqual({ isError: true, content: [text(FAILURE)] });
      expect(JSON.stringify(outcome.resultItem)).toBe(
        modelItem(JSON.stringify(marked ? [text(MARKER), text(FAILURE)] : text(FAILURE))),
      );
    });

    test(`${kind}: a thrown error is recorded as one`, async () => {
      const agent = await agentWithTool(kind, () => {
        throw new Error(FAILURE);
      });
      const outcome = await resume(agent);
      const failure = { isError: true, content: [text(thrownText(FAILURE))] };
      expect(outcome.eventOutput).toEqual(failure);
      expect(JSON.stringify(outcome.resultItem)).toBe(modelItem(JSON.stringify(failure)));
    });

    test(`${kind}: a success is not an error`, async () => {
      const agent = await agentWithTool(kind, () => ({ content: [text("Published.")] }));
      const outcome = await resume(agent);
      expect(outcome.eventOutput).toEqual(text("Published."));
      expect(JSON.stringify(outcome.resultItem)).toBe(
        modelItem(JSON.stringify(text("Published."))),
      );
    });

    test(`${kind}: a declined call never runs and is not an error`, async () => {
      let ran = false;
      const agent = await agentWithTool(kind, () => {
        ran = true;
        return { content: [] };
      });
      const outcome = await resume(agent, { decision: "reject" });
      const declined = "Tool approval was rejected. This proposed tool call was not executed.";
      expect(ran).toBe(false);
      expect(outcome.eventOutput).toBe(declined);
      expect(JSON.stringify(outcome.resultItem)).toBe(modelItem(declined));
    });
  }

  test("a tool that says error words without failing is not an error", async () => {
    const agent = await agentWithTool("workspace or client server", () => ({
      content: [text(MARKER), text(FAILURE)],
    }));
    const outcome = await resume(agent);
    expect(outcome.eventOutput).toEqual([text(MARKER), text(FAILURE)]);
  });

  test("an error without content still says that the tool failed", async () => {
    const agent = await agentWithTool("workspace or client server", () => ({
      isError: true,
      content: [],
    }));
    const outcome = await resume(agent);
    expect(outcome.eventOutput).toEqual({ isError: true, content: [] });
    expect(JSON.stringify(outcome.resultItem)).toBe(modelItem(JSON.stringify(text(MARKER))));
  });

  test("an error that escapes the tool is recorded as one", async () => {
    const agent = new Agent({
      name: "escaping-error",
      tools: [
        tool({
          name: "publish",
          description: "Publishes the page.",
          parameters: z.object({}),
          errorFunction: null,
          execute: async () => {
            throw new Error(FAILURE);
          },
        }),
      ],
    });
    const outcome = await resume(agent, { name: "publish" });
    const message = JSON.parse(JSON.stringify(outcome.resultItem)).output.text as string;
    expect(message).toContain(FAILURE);
    expect(outcome.eventOutput).toEqual({ isError: true, content: [text(message)] });
    expect(JSON.stringify(outcome.resultItem)).toBe(modelItem(message, "publish"));
  });
});
