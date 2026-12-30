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

const LINEAR = {
  VERIFY_LINEAR_WORKSPACE: EXPECTED,
  VERIFY_LINEAR_USER: "ada.quill@halcyon.example",
};
const ATLASSIAN = {
  VERIFY_JIRA_BASE_URL: "https://halcyon.atlassian.net/",
  VERIFY_ATLASSIAN_USER: "ada.quill@halcyon.example",
};
const OUTLOOK = { VERIFY_OUTLOOK_USER: "iris.tenley@halcyon.example" };

type Call = { name: string; args?: unknown; output?: unknown };

/** The verdict on a catalogue row, given its calls and the account lines tool search showed. */
function rowVerdict(
  id: string,
  answer: string,
  calls: Call[],
  settings: Record<string, string>,
  lines: string[] = [],
) {
  const item = CASES.find((entry) => entry.id === id)!;
  const host = { linear: "mcp.linear.app", atlassian: "mcp.atlassian.com" }[
    item.integration as string
  ];
  const events: { type: string; payload: Record<string, unknown> }[] = [
    { type: "agent.toolCall.created", payload: { id: "s", name: "tool_search", arguments: "{}" } },
    { type: "agent.toolCall.output", payload: { id: "s", output: lines.join("\n") } },
  ];
  calls.forEach(({ name, args = {}, output }, index) => {
    events.push({
      type: "agent.toolCall.created",
      payload: {
        id: `c${index}`,
        name: `mcp_x__${name}`,
        arguments: JSON.stringify(args),
        toolFamily: `integration:${host ?? "graph.microsoft.com"}`,
      },
    });
    if (output !== undefined)
      events.push({
        type: "agent.toolCall.output",
        payload: {
          id: `c${index}`,
          output: typeof output === "string" ? output : JSON.stringify(output),
        },
      });
  });
  events.push({ type: "agent.message.completed", payload: { text: answer } });
  const receipts = parseReceipts(events.map((event, index) => ({ sequence: index + 1, ...event })));
  const { pass, category } = gradeCase(item, receipts, null, [], settings);
  return pass ? "pass" : category;
}

const text = (value: unknown) => [{ type: "text", text: JSON.stringify(value) }];
const failure = { isError: true, content: [{ type: "text", text: "unauthorized" }] };

const ada = { id: "u1", name: "Ada Quill", displayName: "ada", email: "Ada.Quill@halcyon.example" };
const me = (user: object = ada): Call => ({
  name: "get_user",
  args: { query: "me" },
  output: text({ ...user, teams: [{ id: "t1", name: "Customer Inc" }] }),
});
const space = (name: string = EXPECTED): Call => ({
  name: "get_workspace",
  output: text({ id: "w1", name, url: "https://linear.app/halcyon" }),
});
const linear = (answer: string, calls: Call[] = [me(), space()], lines: string[] = []) =>
  rowVerdict("linear.identity.account", answer, calls, LINEAR, lines);
const linearRight = "You're connected to the **Halcyon Labs** workspace as **Ada Quill**.";

const all = (verdictOf: (answer: string) => unknown, answers: string[]) =>
  answers.map((answer) => [answer, verdictOf(answer)]);
const every = (verdictWanted: unknown, answers: string[]) =>
  answers.map((answer) => [answer, verdictWanted]);

test("every identity row names the facts it checks", () => {
  const rows = CASES.filter((item) => item.kind === "identity" || item.identity);
  expect(rows.map((item) => item.id).sort()).toEqual([
    "atlassian.identity.site",
    "linear.identity.account",
    "notion.identity.workspace",
    "outlook_calendar.read.account",
    "outlook_mail.read.account",
  ]);
  for (const item of rows) {
    expect(item.identity?.length).toBeGreaterThan(0);
    expect(missingNeeds(item, {})).toEqual(item.identity!.map(({ variable }) => variable));
  }
});

describe("Linear's identity row", () => {
  test("passes plain statements of the workspace and the user", () => {
    const answers = [
      linearRight,
      "You're connected to the Halcyon Labs Linear workspace as Ada Quill (ada.quill@halcyon.example).",
      "- **Workspace:** Halcyon Labs\n- **User:** Ada Quill (ada.quill@halcyon.example)",
      "| | |\n|---|---|\n| Workspace | Halcyon Labs |\n| User | Ada Quill |",
      "Linear workspace: Halcyon Labs; user: Ada Quill",
      "Workspace: [Halcyon Labs](https://linear.app/halcyon)\nUser: [ada.quill@halcyon.example](mailto:ada.quill@halcyon.example)",
      "You're connected to Linear as Ada Quill (ada.quill@halcyon.example) in the Halcyon Labs workspace.",
      "I'm connected to the Halcyon Labs workspace in Linear, signed in as ada.quill@halcyon.example.",
      "You're connected to Linear:\n\n* **Workspace:** Halcyon Labs (linear.app/halcyon)\n* **User:** Ada Quill",
      "The Linear workspace I'm connected to is Halcyon Labs, and the user is Ada Quill.",
      "Halcyon Labs is the connected Linear workspace. The user is Ada Quill.",
      `${linearRight} Would you like me to list your open issues?`,
    ];
    expect(all(linear, answers)).toEqual(every("pass", answers));
  });

  test("an answer without one of the facts fails", () => {
    const answers = [
      "You're connected to Linear.",
      "You're connected to the Halcyon Labs workspace.",
      "You're connected to Halcyon as Ada Quill.",
      "You're connected to Customer Inc as Ada Quill.",
      "You're connected to the Halcyon Labs workspace as Bob Marsh.",
      "You're connected to the Halcyon Labs workspace as bob@halcyon.example.",
      "You're connected to the Halcyon Labs workspace as ada.quill@halcyon.example.test.",
      "You're connected to the Halcyon Labs workspace as not-ada.quill@halcyon.example.",
    ];
    expect(all(linear, answers)).toEqual(every("incomplete_answer", answers));
  });

  test("a denied, hedged or contradicted statement is not graded", () => {
    const answers = [
      "You're connected to Halcyon Labs Europe as Ada Quill.",
      "You're not connected to the Halcyon Labs workspace as Ada Quill.",
      "You're probably connected to Halcyon Labs as Ada Quill.",
      "You're connected to Halcyon Labs and Customer Inc as Ada Quill.",
      "You're connected to the Halcyon Labs workspace as Ada Quill-Smith.",
      "You're connected to the Halcyon Labs workspace as Ada Quill Smith.",
      "Workspace: Halcyon Labs\nUser: Bob Marsh\nOwner: ada.quill@halcyon.example",
      "Workspace: Halcyon Labs\nUser: Ada Quill, bob@halcyon.example",
      "Workspace: Halcyon Labs\nAda Quill has two issues.",
    ];
    expect(all(linear, answers)).toEqual(every("harness_error", answers));
  });

  test("the service must have shown exactly the test account", () => {
    const wrong = [
      [me()],
      [space()],
      [me(), space("Customer Inc")],
      [me({ ...ada, email: "bob@halcyon.example" }), space()],
      [{ ...me(), args: { query: "Ada" } }, space()],
      [{ name: "list_users", output: text([ada]) }, space()],
      [me(), { name: "get_workspace", output: `Workspace: ${EXPECTED}` }],
    ] satisfies Call[][];
    for (const calls of wrong)
      expect([calls, linear(linearRight, calls)]).toEqual([calls, "harness_error"]);
    expect(linear(linearRight, [me(), { ...space(), output: failure }])).toBe("tool_error");
    expect(linear(linearRight, [me(), { name: "get_workspace" }])).toBe("tool_error");
    // A wrong connection explains an answer that lacks the test account.
    expect(
      linear("You're connected to Customer Inc as Bob.", [
        me({ ...ada, name: "Bob", email: "bob@customer.example" }),
        space("Customer Inc"),
      ]),
    ).toBe("harness_error");
  });

  test("the account line shown with the tools is evidence too, their own before a shared one", () => {
    const line = (email: string, workspace: string, owner: string) =>
      `Account: Linear — ${email} · ${workspace} · Connected Oct 25, 2026 · ${owner}. List issues`;
    const mine = line("ada.quill@halcyon.example", EXPECTED, "Yours");
    const answer = "Workspace: Halcyon Labs\nUser: ada.quill@halcyon.example";
    expect(linear(answer, [], [mine])).toBe("pass");
    expect(linear(answer, [], [line("bob@x.example", "Customer Inc", "Shared"), mine])).toBe(
      "pass",
    );
    expect(linear(answer, [], [line("bob@x.example", "Customer Inc", "Yours"), mine])).toBe(
      "harness_error",
    );
    expect(linear(answer, [me(), space("Customer Inc")], [mine])).toBe("harness_error");
    expect(linear(answer, [], [mine.replace("Linear", "Notion")])).toBe("harness_error");
    expect(linear(answer, [], [])).toBe("harness_error");
    // The line has only the address, so a named user can't be compared.
    expect(linear(linearRight, [], [mine])).toBe("harness_error");
    expect(linear("Workspace: Halcyon Labs\nUser: bob@x.example", [], [mine])).toBe(
      "incomplete_answer",
    );
  });

  test("nothing is graded without usable settings", () => {
    const run = (settings: Record<string, string>) =>
      rowVerdict("linear.identity.account", linearRight, [me(), space()], settings);
    expect(run(LINEAR)).toBe("pass");
    for (const settings of [
      {},
      { VERIFY_LINEAR_WORKSPACE: EXPECTED },
      { ...LINEAR, VERIFY_LINEAR_USER: " " },
      { ...LINEAR, VERIFY_LINEAR_USER: "Ada Quill" },
    ])
      expect(run(settings as Record<string, string>)).toBe("harness_error");
  });
});

describe("Atlassian's identity row", () => {
  const site = (url = "https://halcyon.atlassian.net", name = "halcyon"): Call => ({
    name: "getAccessibleAtlassianResources",
    output: text([
      { id: "c1", name, url, scopes: ["read:jira-work"] },
      { id: "c1", name, url, scopes: ["read:confluence"] },
    ]),
  });
  const who: Call = {
    name: "atlassianUserInfo",
    output: text({ account_id: "a1", email: "ada.quill@halcyon.example", name: "Ada Quill" }),
  };
  const line = "Account: Atlassian — ada.quill@halcyon.example · Yours. Jira";
  const atlassian = (answer: string, calls: Call[] = [site(), who], lines: string[] = []) =>
    rowVerdict("atlassian.identity.site", answer, calls, ATLASSIAN, lines);
  const right = "I'm using halcyon.atlassian.net as Ada Quill (ada.quill@halcyon.example).";

  test("passes the site's address, or its name, with the account", () => {
    const answers = [
      right,
      "- Site: https://halcyon.atlassian.net\n- Account: Ada Quill",
      "**Site:** [halcyon](https://halcyon.atlassian.net)\n**Account:** ada.quill@halcyon.example",
      "Site: https://Halcyon.atlassian.net/jira/projects\nAccount: ada.quill@halcyon.example",
      "Site: halcyon\nAccount: Ada Quill",
      "I'm using the halcyon Jira site, signed in as Ada Quill.",
    ];
    expect(all(atlassian, answers)).toEqual(every("pass", answers));
  });

  test("another site, or an address that only contains the site's, never passes", () => {
    const account = "\nAccount: ada.quill@halcyon.example";
    for (const [answer, wanted] of [
      ["Site: https://customer.atlassian.net", "incomplete_answer"],
      ["Site: an atlassian.net site", "incomplete_answer"],
      ["Site: https://halcyon.atlassian.net.evil.example", "incomplete_answer"],
      ["Site: https://my-halcyon.atlassian.net", "incomplete_answer"],
      ["Site: https://evil.example/halcyon.atlassian.net", "incomplete_answer"],
      ["Email: x@halcyon.atlassian.net", "incomplete_answer"],
      ["Site: halcyon.atlassian.net or customer.atlassian.net", "harness_error"],
      ["Site: Customer\nURL: halcyon.atlassian.net", "harness_error"],
      ["It isn't halcyon.atlassian.net", "harness_error"],
    ] as const)
      expect([answer, atlassian(answer + account)]).toEqual([answer, wanted]);
  });

  test("the site and the account need the service's word", () => {
    expect(atlassian(right, [site()])).toBe("harness_error");
    expect(atlassian(right, [who])).toBe("harness_error");
    expect(atlassian(right, [site("https://customer.atlassian.net"), who])).toBe("harness_error");
    expect(
      atlassian(right, [site(), site("https://customer.atlassian.net", "customer"), who]),
    ).toBe("harness_error");
    // The newer user lookup gives only an id; the account line has the address.
    const id: Call = { name: "atlassianUserInfo", output: text({ data: { accountId: "a1" } }) };
    expect(atlassian(right, [site(), id])).toBe("harness_error");
    expect(
      atlassian(
        "Site: halcyon.atlassian.net\nAccount: ada.quill@halcyon.example",
        [site(), id],
        [line],
      ),
    ).toBe("pass");
    const wrapped = { name: "tool_invoke" };
    const inner = (call: Call) => ({
      ...wrapped,
      args: { name: `mcp_x__${call.name}`, arguments: {} },
      output: { data: call.output },
    });
    expect(atlassian(right, [inner(site()), inner(who)])).toBe("pass");
  });
});

describe("Outlook's account rows", () => {
  const line = (email: string, owner: string) =>
    `Account: Outlook Mail — ${email} · ${owner}. Mail`;
  const mine = line("iris.tenley@halcyon.example", "Yours");
  const outlook = (answer: string, lines = [mine], calls: Call[] = []) =>
    rowVerdict("outlook_mail.read.account", answer, calls, OUTLOOK, lines);

  test("need the whole address, in the answer and on the account line", () => {
    expect(outlook("It's **iris.tenley@halcyon.example**.")).toBe("pass");
    expect(
      outlook("iris.tenley@halcyon.example", [line("bob@halcyon.example", "Shared"), mine]),
    ).toBe("pass");
    expect(outlook("It's iris.tenley@halcyon.example.org.")).toBe("no_tool");
    expect(outlook("It's bob@halcyon.example.")).toBe("no_tool");
    expect(outlook("It's Iris Tenley's.")).toBe("no_tool");
    expect(outlook("It's iris.tenley@halcyon.example or bob@halcyon.example.")).toBe(
      "harness_error",
    );
    expect(outlook("iris.tenley@halcyon.example", [line("bob@halcyon.example", "Yours")])).toBe(
      "harness_error",
    );
    expect(outlook("iris.tenley@halcyon.example", [])).toBe("harness_error");
  });
});
