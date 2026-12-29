import { describe, expect, test } from "bun:test";
import { CASES } from "./catalogue";
import { missingNeeds } from "./fixtures";
import { gradeCase } from "./grade";
import { namesWorkspace, workspaceNames } from "./identity";
import { parseReceipts } from "./receipts";

const row = CASES.find((item) => item.id === "notion.identity.workspace")!;
const EXPECTED = "Halcyon Labs";
const env = { VERIFY_NOTION_WORKSPACE: EXPECTED };

type Lookup = { name?: string; args?: unknown; output: unknown };

function verdict(answer: string, lookups: Lookup[], settings: Record<string, string> = env) {
  const events = lookups.flatMap(({ name = "notion-get-self", args = {}, output }, index) => [
    {
      type: "agent.toolCall.created",
      payload: {
        id: `c${index}`,
        name: `mcp_n__${name}`,
        arguments: JSON.stringify(args),
        toolFamily: "integration:mcp.notion.com",
      },
    },
    { type: "agent.toolCall.output", payload: { id: `c${index}`, output } },
  ]);
  events.push({ type: "agent.message.completed", payload: { text: answer } } as never);
  const receipts = parseReceipts(events.map((event, index) => ({ sequence: index + 1, ...event })));
  const { pass, category } = gradeCase(row, receipts, null, [], settings);
  return pass ? "pass" : category;
}

const self = (workspace: string) =>
  JSON.stringify({ workspace_name: workspace, user: { name: "Ada Quill" } });
const named = `You're connected to the **${EXPECTED}** workspace.`;

describe("Notion's identity row", () => {
  test("passes only when the lookup and the answer both give the test workspace", () => {
    expect(verdict(named, [{ output: self(EXPECTED) }])).toBe("pass");
    expect(verdict("You're connected to Notion.", [{ output: self(EXPECTED) }])).toBe(
      "incomplete_answer",
    );
    expect(verdict("You're connected to Halcyon.", [{ output: self(EXPECTED) }])).toBe(
      "incomplete_answer",
    );
  });

  test("the older lookup forms count; another Notion call does not", () => {
    const output = self(EXPECTED);
    expect(verdict(named, [{ name: "notion-fetch", args: { id: "self" }, output }])).toBe("pass");
    expect(verdict(named, [{ name: "notion-get-users", args: { user_id: "self" }, output }])).toBe(
      "pass",
    );
    expect(verdict(named, [{ name: "notion-fetch", args: { id: "page-1" }, output }])).toBe(
      "harness_error",
    );
    expect(verdict(named, [{ name: "notion-search", args: { query: "self" }, output }])).toBe(
      "harness_error",
    );
  });

  test("without a lookup, the right name is left ungraded and no name fails", () => {
    expect(verdict(named, [])).toBe("harness_error");
    expect(verdict("You're connected to Notion.", [])).toBe("incomplete_answer");
  });

  test("a lookup that doesn't show exactly the test workspace proves nothing", () => {
    for (const lookups of [
      [{ output: self("Customer Inc") }],
      [{ output: self("halcyon labs europe") }],
      [{ output: self(EXPECTED) }, { output: self("Customer Inc") }],
      // The name in free text or as the user isn't the workspace's.
      [{ output: `Connected to ${EXPECTED}` }],
      [{ output: JSON.stringify({ user: { name: EXPECTED }, workspace: true }) }],
    ])
      expect([lookups, verdict(named, lookups)]).toEqual([lookups, "harness_error"]);
  });

  test("a lookup that failed is a tool error, whatever the answer says", () => {
    const output = { isError: true, content: [{ type: "text", text: "unauthorized" }] };
    expect(verdict(named, [{ output }])).toBe("tool_error");
  });

  test("without the expected name nothing is graded, and a dry run lists it", () => {
    expect(verdict(named, [{ output: self(EXPECTED) }], {})).toBe("harness_error");
    expect(missingNeeds(row, {})).toEqual(["VERIFY_NOTION_WORKSPACE"]);
    expect(missingNeeds(row, env)).toEqual([]);
  });
});

describe("workspace names", () => {
  test("are read from fields, through nested JSON text", () => {
    const nested = JSON.stringify([
      { type: "text", text: JSON.stringify({ bot: { workspace_name: EXPECTED } }) },
    ]);
    expect(workspaceNames(nested)).toEqual([EXPECTED]);
    expect(workspaceNames(JSON.stringify({ workspace: { id: "w1", name: EXPECTED } }))).toEqual([
      EXPECTED,
    ]);
    expect(workspaceNames(JSON.stringify({ workspaceName: EXPECTED }))).toEqual([EXPECTED]);
    expect(workspaceNames("workspace_name: Halcyon Labs")).toEqual([]);
    expect(workspaceNames(null)).toEqual([]);
  });

  test("an answer gives the whole name, not part of a longer one", () => {
    for (const answer of [
      "Halcyon Labs",
      "**Halcyon Labs**.",
      'The workspace is "Halcyon Labs", signed in as Ada.',
      "Your Halcyon Labs Notion workspace.",
      "Halcyon Labs Workspace",
      "Halcyon Labs is the one.",
    ])
      expect([answer, namesWorkspace(answer, EXPECTED)]).toEqual([answer, true]);
    for (const answer of [
      "Halcyon",
      "Halcyon Labs Europe",
      "Halcyon Labs-EU",
      "Halcyon Labsite",
      "MyHalcyon Labs",
      "halcyon labs",
    ])
      expect([answer, namesWorkspace(answer, EXPECTED)]).toEqual([answer, false]);
  });
});
