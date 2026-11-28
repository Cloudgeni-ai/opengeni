/* ----------------------------------------------------------------------------
   One skill reads as one skill: once the timeline holds its SKILL.md, its
   reference reads and running reads show the same title, never the folder
   name beside it.
   -------------------------------------------------------------------------- */
import { expect, test } from "bun:test";
import { flush, registerDom, renderComponent } from "./render-hook";
import { MessageTimeline } from "../src/components/message-timeline";
import type { ToolCallItem } from "../src/timeline";

registerDom();

function skillRead(overrides: Partial<ToolCallItem>): ToolCallItem {
  return {
    kind: "tool-call",
    id: "read",
    turnId: null,
    callId: "call",
    name: "skill_read",
    arguments: { skill: "workplace-safety" },
    output: undefined,
    raw: undefined,
    status: "complete",
    occurredAt: new Date(0).toISOString(),
    ...overrides,
  };
}

const files = (...entries: { path: string; content: string }[]) => ({
  content: [{ type: "text", text: JSON.stringify({ files: entries }) }],
});

test("a reference read and a running read show the title the timeline already has", async () => {
  const items = [
    skillRead({
      id: "plain",
      callId: "plain",
      output: files({
        path: "SKILL.md",
        content: "---\nname: workplace-safety\n---\n# Working safely",
      }),
    }),
    skillRead({
      id: "reference",
      callId: "reference",
      arguments: { skill: "workplace-safety", paths: ["references/site-plan.md"] },
      output: files({ path: "references/site-plan.md", content: "# Site plan" }),
    }),
    skillRead({ id: "running", callId: "running", status: "running" }),
  ];
  const r = await renderComponent(<MessageTimeline items={items} />);
  await flush(5);
  const text = r.container.textContent ?? "";
  expect(text).toContain("Working safely · site-plan.md");
  // Each row, and the live step line for the running read, names the title.
  expect(text.match(/Read(ing)? skill(?!Working safely)/g)).toBeNull();
  expect(text).not.toContain("Workplace safety");
  await r.unmount();
});
