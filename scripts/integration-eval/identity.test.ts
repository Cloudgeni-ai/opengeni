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
    ...(output === undefined
      ? []
      : [{ type: "agent.toolCall.output", payload: { id: `c${index}`, output } }]),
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
    const search = { name: "notion-search", args: { query: "home" }, output: "{}" };
    const unknown = "I couldn't look up which workspace this is.";
    expect(verdict(unknown, [{ output }, search])).toBe("tool_error");
    expect(verdict(unknown, [{ output: undefined }, search])).toBe("tool_error");
    const limited = {
      isError: true,
      content: [{ type: "text", text: "Rate limit exceeded. Try again in 60 seconds." }],
    };
    expect(verdict(unknown, [{ output: limited }, search])).toBe("rate_limited");
    expect(verdict(unknown, [{ ...search, output: limited }, search])).toBe("rate_limited");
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

  test("an answer that plainly says it is this workspace", () => {
    for (const answer of [
      "Halcyon Labs",
      "**Halcyon Labs**.",
      "You're connected to Halcyon Labs.",
      "I’m connected to the **Halcyon Labs** Notion workspace.",
      "I'm connected to the Halcyon Labs workspace in Notion.",
      "You're connected to the Notion workspace called “Halcyon Labs”, signed in as Ada Quill.",
      'The connected Notion workspace is "Halcyon Labs" (signed in as Ada Quill).',
      "Workspace: Halcyon Labs\nUser: Ada Quill",
      "- **Workspace:** Halcyon\u00a0Labs",
      "You're connected to Notion in one place.\n\nWorkspace name: _Halcyon Labs_",
    ])
      expect([answer, namesWorkspace(answer, EXPECTED)]).toEqual([answer, "yes"]);
    for (const [answer, name] of [
      ["You're connected to Ada’s Lab.", "Ada's Lab"],
      ["You're connected to Halcyon\\_Labs.", "Halcyon_Labs"],
      ["You're connected to Cafe\u0301 Nord.", "Café Nord"],
      ["You're connected to No Other Lab.", "No Other Lab"],
      ["You're connected to C++ (Lab).", "C++ (Lab)"],
    ] as const)
      expect([answer, namesWorkspace(answer, name)]).toEqual([answer, "yes"]);
  });

  test("a mention that is denied, hedged or part of a longer name is not graded", () => {
    for (const answer of [
      "You're connected to Customer Inc, not Halcyon Labs.",
      "You're not connected to Halcyon Labs.",
      "You aren’t connected to Halcyon Labs.",
      "It's either Halcyon Labs or Customer Inc.",
      "You're connected to Halcyon Labs or Customer Inc.",
      "You're connected to Halcyon Labs and Customer Inc.",
      "You're connected to Halcyon Labs, Customer Inc.",
      "You're connected to Halcyon Labs. You're connected to Customer Inc.",
      "You're connected to Halcyon Labs.\nWorkspace: Customer Inc",
      "You're connected to Halcyon Labs. The workspace is Customer Inc.",
      "You're connected to Halcyon Labs. Acme is the workspace in use.",
      "Workspace: Halcyon Labs\nWorkspace: Customer Inc",
      "I doubt you're connected to Halcyon Labs.",
      "It's unlikely you're connected to Halcyon Labs.",
      "I am unable to verify you're connected to Halcyon Labs.",
      "You're connected to Halcyon Labs as well as Customer Inc.",
      "You're connected to Halcyon Labs as a Service.",
      "You're connected to Customer Inc.\nWorkspace: Halcyon Labs",
      "I can't tell whether it's Halcyon Labs or another workspace.",
      "You're probably connected to Halcyon Labs.",
      "Are you connected to Halcyon Labs?",
      "You're connected to Acme Halcyon Labs.",
      "You're connected to Halcyon Labs & Partners.",
      "You're connected to Halcyon Labs (Europe).",
      "You're connected to Halcyon Labs / EU.",
      "You're connected to Halcyon Labs 2.",
      "You're connected to Halcyon Labs europe.",
      "You're connected to Halcyon Labs Europe.",
      "You're connected to Halcyon Labs Workspace EU.",
      "You're connected to Halcyon Labs-EU.",
      "You're connected to Halcyon Labs.io",
      "You're connected to Halcyon Labsite.",
      "You're connected to halcyon labs.",
    ]) {
      expect([answer, namesWorkspace(answer, EXPECTED)]).toEqual([answer, "unclear"]);
      expect(verdict(answer, [{ output: self(EXPECTED) }])).toBe("harness_error");
    }
    for (const answer of ["Halcyon", "You're connected to Customer Inc.", ""])
      expect([answer, namesWorkspace(answer, EXPECTED)]).toEqual([answer, "no"]);
  });
});
