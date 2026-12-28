import { expect, test } from "bun:test";
import type { SessionEvent } from "@opengeni/sdk";
// What the storage pass leaves in the row of an old JSON result.
import { RESULT_DRAWING_TOOLS } from "../../db/src/session-tool-call-files";
import { shortJsonResult } from "../../db/src/sessions/stored-payload";
import { createOpenGeniText } from "../src/messages/runtime";
import { toolRowPresentation } from "../src/timeline-model";
import { buildTimeline } from "../src/timeline/projection";
import { presentsToolOutputPreview } from "../src/timeline/tool-presentation";
import { PRESENTERS_BY_NAME } from "../src/timeline/tool-presentation/presenters";
import { defaultToolRegistry, rendersToolOutputPreview } from "../src/timeline/tool-renderers";
import type { ToolCallItem } from "../src/timeline/types";

const t = createOpenGeniText();
const long = "word ".repeat(3_000);
const text = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const failure = { error: { code: "not_found", message: "That file doesn't exist." }, trace: long };

/** The result as it was, and as its row keeps it. */
function versions(output: unknown): { whole: object; short: object } {
  const whole = { id: "c1", output };
  const kept = shortJsonResult(JSON.stringify(whole));
  if (!kept) throw new Error("this result can't stay readable");
  const short = structuredClone(whole) as Record<string, any>;
  let holder = short;
  for (const key of kept.path.slice(0, -1)) holder = holder[key];
  holder[kept.path.at(-1)!] = kept.text;
  short.outputPreview = {
    truncated: true,
    reason: "tool_output_preview",
    shape: "structured",
    originalBytes: JSON.stringify(whole).length,
    previewBytes: kept.text.length,
  };
  expect(JSON.stringify(short).length).toBeLessThan(3_000);
  return { whole, short };
}

const event = (sequence: number, type: SessionEvent["type"], payload: unknown): SessionEvent => ({
  id: `e${sequence}`,
  workspaceId: "w",
  sessionId: "s",
  sequence,
  type,
  payload,
  occurredAt: new Date(sequence * 1_000).toISOString(),
  clientEventId: null,
  turnId: "t",
});

const workerRow = (events: SessionEvent[]) =>
  buildTimeline(t, events).find((one) => one.kind === "worker");

function row(name: string, output: object) {
  const items = buildTimeline(t, [
    event(1, "agent.toolCall.created", { id: "c1", name, arguments: { skill: "s1" } }),
    event(2, "agent.toolCall.output", output),
  ]);
  const item = items.find((one): one is ToolCallItem => one.kind === "tool-call")!;
  // The body is only drawn from the exact output, once the row is opened.
  const { body: _body, ...closed } = toolRowPresentation(t, item);
  return { item, closed, notices: items.filter((one) => one.kind === "notice") };
}

test("a closed row says the same of an old JSON result as of the whole", () => {
  const rows = Array.from({ length: 400 }, (_, n) => ({ n, title: `Issue ${n}`, body: "b" }));
  const skill = {
    skillId: "s1",
    files: [{ path: "SKILL.md", content: `---\nname: a-name\n---\n# Working safely\n\n${long}` }],
  };
  const cases: Array<[string, unknown, "complete" | "failed"]> = [
    ["mcp__issues__list", text({ issues: rows, next: null }), "complete"],
    ["mcp__issues__list", JSON.stringify(rows), "complete"],
    ["mcp__files__get", { ...text(failure), isError: true }, "failed"],
    // The error flag is inside the JSON text alone.
    [
      "mcp__files__get",
      { type: "text", text: JSON.stringify({ isError: true, ...text(failure) }) },
      "failed",
    ],
    ["skill_read", text(skill), "complete"],
    ["machines__run_on", text({ targetName: "build-host", output: long }), "complete"],
    ["machines__run_on", { ...text(failure), isError: true }, "failed"],
    ["knowledge_save", text({ entryId: "k1", body: long }), "complete"],
  ];
  for (const [name, output, status] of cases) {
    const { whole, short } = versions(output);
    const before = row(name, whole);
    const after = row(name, short);
    expect(before.item.status).toBe(status);
    expect(after.item.status).toBe(status);
    expect(after.closed).toEqual(before.closed);
    expect(after.notices).toEqual(before.notices);
    // Without asking for the exact output first.
    expect(after.item.outputPreview).not.toBeNull();
    expect(presentsToolOutputPreview(after.item)).toBe(true);
  }
});

test("a worker that could not start still says why", () => {
  // JSON inside JSON text.
  for (const output of [
    { type: "text", text: JSON.stringify({ isError: true, ...text(failure) }) },
    { ...text({ result: JSON.stringify(failure) }), isError: true },
  ]) {
    const { whole, short } = versions(output);
    const worker = (payload: object) =>
      workerRow([
        event(1, "agent.toolCall.created", {
          id: "c1",
          name: "session_create",
          arguments: { initialMessage: "go" },
        }),
        event(2, "agent.toolCall.output", payload),
      ]);
    expect(worker(whole)).toMatchObject({ status: "failed" });
    expect(worker(short)).toEqual(worker(whole));
  }
});

test("the server knows every tool whose closed row needs the whole result", async () => {
  const source = await Bun.file(
    new URL("../src/timeline/tool-renderers.tsx", import.meta.url),
  ).text();
  const names = new Set([
    ...[...source.matchAll(/\bname: "([a-z_]+)"/gu)].map(([, name]) => name!),
    ...Object.keys(PRESENTERS_BY_NAME),
    ...RESULT_DRAWING_TOOLS,
  ]);
  const { short } = versions(text({ rows: long }));
  const drawing = [...names].filter((name) => {
    const item = { ...row("mcp__issues__list", short).item, name, raw: undefined };
    const web = rendersToolOutputPreview(defaultToolRegistry.resolve(item), item);
    return !web || !presentsToolOutputPreview(item);
  });
  // Apps that aren't updated still ask for a `run_on` result.
  const leaves = new Set([...drawing.map((name) => name.replace(/^.*__/u, "")), "run_on"]);
  expect([...leaves].sort()).toEqual([...RESULT_DRAWING_TOOLS]);
});

test("a credential in an old JSON result is never cut in two", () => {
  const token = `ghp_${"A1b2C3d4".repeat(5)}`;
  const { short } = versions(text({ log: `${"x".repeat(1_000)} ${token} ${long}`, token }));
  const kept = JSON.parse((short as any).output.content[0].text);
  expect(kept.log).not.toContain("ghp_");
  expect(kept.token).toBe(token);
  expect(JSON.stringify(row("mcp__logs__read", short).closed)).not.toContain("ghp_");
});
