import { expect, test } from "bun:test";
import type { SessionPromptEpoch } from "@opengeni/db";
import { createPromptEpochBinding } from "../src/activities/agent-turn/prompt-epoch";

// Most chats of a release send the same system text and tools, and a running
// turn holds what it sends until it ends. The process holds that once.

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, "0")}`;
const tool = (name: string) => ({
  type: "function",
  name,
  description: `Does ${name}.`,
  parameters: { type: "object", properties: { text: { type: "string" } } },
  settings: { strict: false },
});

function epochOf(session: number, overrides: Partial<SessionPromptEpoch> = {}): SessionPromptEpoch {
  return {
    generation: session,
    modelKey: "model",
    instructions: ["You are", "an agent."].join(" "),
    tools: JSON.stringify([tool("read"), tool("write")]),
    sessionInstructions: `Session ${session}`,
    historyProjectionRevision: 2,
    skillVersions: "{}",
    ...overrides,
  };
}

function resolverOf(session: number, epoch: SessionPromptEpoch) {
  const writes: unknown[] = [];
  const resolver = createPromptEpochBinding({
    db: {} as never,
    accountId: id(1),
    workspaceId: id(2),
    sessionId: id(100 + session),
    turnId: id(200 + session),
    executionGeneration: 1,
    attemptId: id(300 + session),
    modelKey: "model",
    sessionInstructions: "",
    skills: [],
    settle: async () => epoch,
    extend: async (_db, input) => {
      writes.push(input);
      return { ...epoch, tools: input.tools };
    },
  }).resolver();
  return { resolver, writes };
}

test("turns of different chats hold one copy of an equal prefix", async () => {
  const fresh = { instructions: "Newer text.", tools: [tool("read"), tool("write")] };
  const [first, second, other] = await Promise.all([
    resolverOf(1, epochOf(1)).resolver(fresh),
    resolverOf(2, epochOf(2)).resolver(fresh),
    resolverOf(3, epochOf(3, { instructions: "Another agent." })).resolver(fresh),
  ]);
  expect(first).toEqual({
    instructions: "You are an agent.",
    tools: [tool("read"), tool("write")],
  });
  expect(second).toBe(first);
  expect(other!.instructions).toBe("Another agent.");
});

test("a chat that adds a tool changes only its own prefix", async () => {
  const fresh = { instructions: "", tools: [tool("read"), tool("write")] };
  const grows = resolverOf(4, epochOf(4));
  const stays = resolverOf(5, epochOf(5));
  const before = await stays.resolver(fresh);
  const more = { instructions: "", tools: [...fresh.tools, tool("search")] };
  expect((await grows.resolver(more))!.tools.map(({ name }) => name)).toEqual([
    "read",
    "write",
    "search",
  ]);
  expect((await grows.resolver(more))!.tools).toHaveLength(3);
  // The write is checked against the text the chat's own epoch had.
  expect(grows.writes).toHaveLength(1);
  expect(grows.writes[0]).toMatchObject({ generation: 4, expectedTools: epochOf(4).tools });
  expect(await stays.resolver(fresh)).toBe(before);
  expect(before!.tools).toHaveLength(2);
});
