import { expect, test } from "bun:test";
import { FIRST_PARTY_TOOL_IGNORED_ARGUMENTS_META_KEY } from "@opengeni/contracts";
import { mcpResultModelContent } from "../src/mcp-result-custom-data";
import { projectAttemptToolResultForCaller } from "../src/model-tool-result-store";

const NOTE = "Ignored, not arguments of this tool: limt.";
const marked = (text: string, extra: Record<string, unknown> = {}) => ({
  content: [{ type: "text" as const, text }],
  _meta: { [FIRST_PARTY_TOOL_IGNORED_ARGUMENTS_META_KEY]: { names: ["limt"], more: 0 } },
  ...extra,
});
const project = (
  result: ReturnType<typeof marked>,
  kind: "model" | "codemode",
  serverId = "opengeni",
) =>
  projectAttemptToolResultForCaller(
    result,
    { operationId: crypto.randomUUID(), caller: { kind, subjectId: "agent:test" } } as never,
    undefined,
    { serverId, toolName: "sessions_list" },
  );
const seen = async (...args: Parameters<typeof project>) =>
  mcpResultModelContent(await project(...args)).map((block) => (block as { text: string }).text);

test("the model reads the names after the tool's answer; a script's result is untouched", async () => {
  const result = marked('{"sessions":[]}');
  expect(await seen(result, "model")).toEqual(['{"sessions":[]}', NOTE]);
  expect(await project(result, "codemode")).toBe(result);
});

test("also after a structured answer, an error and an answer too large to show whole", async () => {
  const structured = await seen(marked("{}", { structuredContent: { a: 1 } }), "model");
  expect(structured).toContain(NOTE);
  expect(structured).toContain('Structured result: {"a":1}');
  expect((await seen(marked("Failed.", { isError: true }), "model")).slice(-2)).toEqual([
    "Failed.",
    NOTE,
  ]);
  const large = await seen(marked("x".repeat(400_000)), "model");
  expect(large.at(-1)).toBe(NOTE);
  expect(large.join("").length).toBeLessThan(110_000);
});

test("another server's own mark adds nothing", async () => {
  expect(await seen(marked("ok"), "model", "crm")).toEqual(["ok"]);
});
