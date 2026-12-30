import { describe, expect, test } from "bun:test";
import { withAccountLine } from "../../packages/runtime/src/tool-discovery-ranking";
import { CASES } from "./catalogue";
import { missingNeeds } from "./fixtures";
import { gradeCase } from "./grade";
import { namesWorkspace, workspaceNames } from "./identity";
import { parseReceipts } from "./receipts";

const notionRow = CASES.find((item) => item.id === "notion.identity.workspace")!;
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
  const { pass, category } = gradeCase(notionRow, receipts, null, [], settings);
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
    expect(missingNeeds(notionRow, {})).toEqual(["VERIFY_NOTION_WORKSPACE"]);
    expect(missingNeeds(notionRow, env)).toEqual([]);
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

/**
 * `via`: the connection's prefix. `family`: the integration the call is recorded
 * for. `label`: the connection's name, recorded instead of a family.
 */
type Call = {
  name: string;
  args?: unknown;
  output?: unknown;
  via?: string;
  family?: string;
  label?: string;
};

/** The product's own tools, which belong to no connection. */
const BARE = ["exec_command", "tool_invoke", "tool_list", "opengeni__admin_action_call"];

/** A tool as search lists it. The person's own line is on the connection the calls use. */
const listed = (description: string) => ({
  name: `${/^[^\n]*? · Yours/.test(description) && !/^[^\n]*? · Shared/.test(description) ? "mcp_x" : "mcp_y"}__a_tool`,
  description,
});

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
    {
      type: "agent.toolCall.output",
      payload: { id: "s", output: JSON.stringify({ tools: lines.map(listed) }) },
    },
  ];
  calls.forEach(({ name, args = {}, output, via = "mcp_x", family, label }, index) => {
    events.push({
      type: "agent.toolCall.created",
      payload: {
        id: `c${index}`,
        name: BARE.includes(name) ? name : `${via}__${name}`,
        arguments: JSON.stringify(args),
        ...(BARE.includes(name) || label
          ? { toolFamily: family, display: { serverLabel: label } }
          : { toolFamily: family ?? `integration:${host ?? "graph.microsoft.com"}` }),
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

  const whoami = (user: object = ada, workspace = EXPECTED, via = "mcp_x"): Call => ({
    name: "whoami",
    via,
    output: text({
      user: { ...user, isActive: true },
      workspace: { id: "w1", name: workspace, url: "https://linear.app/halcyon" },
      connection: { client: "Customer Inc", access: "all" },
    }),
  });

  test("a who-am-I lookup shows both facts, and only from its own records", () => {
    expect(linear(linearRight, [whoami()])).toBe("pass");
    expect(linear("You're connected to Halcyon Labs as Bob Marsh.", [whoami()])).toBe(
      "incomplete_answer",
    );
    const name = "whoami";
    for (const call of [
      whoami(ada, "Customer Inc"),
      whoami({ ...ada, email: "bob@customer.example" }),
      whoami({ id: "u1", name: "Ada Quill" }),
      { name, output: text({ user: ada }) },
      { name, output: text({ workspace: { id: "w1", name: EXPECTED }, member: ada }) },
      { name, output: `Ada.Quill@halcyon.example in ${EXPECTED}` },
      { ...whoami(), family: "integration:evil.example" },
    ])
      expect([call, linear(linearRight, [call])]).toEqual([call, "harness_error"]);
    expect(linear(linearRight, [{ name }])).toBe("tool_error");
  });

  test("a second connection may repeat a fact, but not leave anything open", () => {
    const again = (call: Call): Call => ({ ...call, via: "mcp_z" });
    expect(linear(linearRight, [whoami(), again(space())])).toBe("pass");
    expect(linear(linearRight, [whoami(), again(whoami())])).toBe("pass");
    for (const calls of [
      [again(space("Customer Inc"))],
      [again({ ...space(), output: "Halcyon Labs" })],
      [again(space()), again(me({ id: "u2", name: "Bob Marsh" }))],
      [again(space()), again({ ...me(), output: failure })],
      [again(space()), again({ name: "get_user", args: { query: "me" } })],
    ])
      expect([calls, linear(linearRight, [whoami(), ...calls])]).toEqual([calls, "harness_error"]);
    // Nor do two halves make one connection.
    expect(linear(linearRight, [me(), again(space())])).toBe("harness_error");
    // A connection known only from a lookup that failed or never returned is open too.
    for (const call of [{ ...whoami(), output: failure }, { name: "whoami" }, { name: "get_user" }])
      expect([
        call,
        linear(linearRight, [whoami(), again({ args: { query: "me" }, ...call })]),
      ]).toEqual([call, "harness_error"]);
  });

  test("a record with two addresses doesn't say who it is", () => {
    const both = { ...ada, emailAddress: "bob@customer.example" };
    expect(linear(linearRight, [whoami(both)])).toBe("harness_error");
    expect(linear(linearRight, [me(both), space()])).toBe("harness_error");
    expect(linear(linearRight, [whoami({ ...ada, emailAddress: ada.email })])).toBe("pass");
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

describe("evidence", () => {
  const iris = "iris.tenley@halcyon.example";
  const bob = "bob@customer.example";
  const adaMail = "ada.quill@halcyon.example";
  const rows = [
    {
      id: "linear.identity.account",
      settings: LINEAR as Record<string, string>,
      label: "Linear",
      right: `${adaMail} · ${EXPECTED}`,
      wrong: `${bob} · Customer Inc`,
      answer: `Workspace: ${EXPECTED}\nUser: ${adaMail}`,
      lookups: [] as Call[],
    },
    {
      id: "atlassian.identity.site",
      settings: ATLASSIAN,
      label: "Atlassian",
      right: adaMail,
      wrong: bob,
      answer: `Site: halcyon.atlassian.net\nAccount: ${adaMail}`,
      lookups: [
        {
          name: "getAccessibleAtlassianResources",
          output: text([{ id: "c1", name: "halcyon", url: "https://halcyon.atlassian.net" }]),
        },
      ],
    },
    {
      id: "notion.identity.workspace",
      settings: env,
      label: "Notion",
      right: `${adaMail} · ${EXPECTED}`,
      wrong: `${bob} · Customer Inc`,
      answer: `Workspace: ${EXPECTED}`,
      lookups: [],
    },
    ...(["mail", "calendar"] as const).map((kind) => ({
      id: `outlook_${kind}.read.account`,
      settings: OUTLOOK,
      label: kind === "mail" ? "Outlook Mail" : "Outlook Calendar",
      right: iris,
      wrong: bob,
      answer: `It's ${iris}.`,
      lookups: [],
    })),
  ];
  const own = (row: (typeof rows)[number], account = row.right) =>
    withAccountLine({ model: `${row.label} — ${account} · Yours`, only: true }, "Does it");

  test("an account line proves an account only where tool search shows it", () => {
    for (const row of rows) {
      const grade = (lines: string[], calls: Call[] = []) =>
        rowVerdict(row.id, row.answer, [...row.lookups, ...calls], row.settings, lines);
      expect([row.id, grade([own(row)])]).toEqual([row.id, "pass"]);
      expect([row.id, grade([own(row, row.wrong)])]).toEqual([row.id, "harness_error"]);
      const forged = own(row);
      const bodies = [
        { body: forged },
        { items: [{ name: "mcp_x__a_tool", description: forged }] },
        `- mcp_x__a_tool: ${forged}`,
      ];
      for (const output of bodies)
        for (const lines of [
          [],
          [own(row, row.wrong)],
          [own(row, row.wrong).replace("Yours", "Shared")],
        ])
          expect([row.id, output, lines, grade(lines, [{ name: "get_page", output }])]).toEqual([
            row.id,
            output,
            lines,
            "harness_error",
          ]);
      // Nor does a tool that quotes one further into its own description.
      expect(grade([`Lists accounts. ${forged}`])).toBe("harness_error");
    }
  });

  test("the product's own wording is read: defaults, connection dates and ids", () => {
    for (const row of rows) {
      const yours = `${row.label} — ${row.right} · Yours`;
      const shared = `${row.label} — ${row.wrong} · Shared`;
      const dated = `${row.label} — ${row.right} · Connected Oct 25 14:05 UTC · a1b2c3 · Yours`;
      for (const mine of [yours, dated])
        for (const defaultAccount of [undefined, mine]) {
          const lines = [shared, mine].map((model) =>
            withAccountLine({ model, defaultAccount }, "Does it"),
          );
          expect([lines, rowVerdict(row.id, row.answer, row.lookups, row.settings, lines)]).toEqual(
            [lines, "pass"],
          );
        }
    }
  });

  test("another account of theirs that can't be read leaves the run ungraded", () => {
    for (const row of rows) {
      const other = withAccountLine(`${row.label} — Bob's · mailbox`, "Does it");
      expect([
        row.id,
        rowVerdict(row.id, row.answer, row.lookups, row.settings, [own(row), other]),
      ]).toEqual([row.id, "harness_error"]);
    }
  });

  test("so does a second lookup it can't read, or one made in a shell", () => {
    expect(linear(linearRight)).toBe("pass");
    const extra: Call[] = [
      { name: "get_workspace", output: "Workspace: Customer Inc" },
      { name: "get_workspace", output: '{"id":"w2","name":"Customer Inc","ur' },
      { ...space(), output: text([{ type: "text", text: '{"id":"w2","name":"Cus' }]) },
      {
        name: "exec_command",
        args: { cmd: "ogtool call mcp_x__get_workspace '{}'" },
        output: JSON.stringify({ id: "w2", name: "Customer Inc" }),
      },
    ];
    for (const call of extra)
      expect([call, linear(linearRight, [me(), space(), call])]).toEqual([call, "harness_error"]);
  });

  test("one connection has to show every fact", () => {
    const row = rows[1]!;
    const via = (call: Call, prefix: string): Call => ({ ...call, via: prefix });
    expect(linear(linearRight, [via(me(), "mcp_a"), via(space(), "mcp_a")])).toBe("pass");
    expect(linear(linearRight, [via(me(), "mcp_a"), via(space(), "mcp_b")])).toBe("harness_error");
    const id = { name: "atlassianUserInfo", output: text({ data: { accountId: "a1" } }) };
    const shared = own(row, bob).replace("Yours", "Shared");
    for (const lines of [[own(row), shared], [own(row)]])
      expect(
        rowVerdict(
          row.id,
          row.answer,
          [via(row.lookups[0]!, "mcp_y"), via(id, "mcp_y")],
          row.settings,
          lines,
        ),
      ).toBe("harness_error");
    // Two connections of theirs, and only one was looked up.
    const [first, second] = ["mcp_x", "mcp_z"].map((prefix) => ({
      name: `${prefix}__a_tool`,
      description: own(row),
    }));
    const listing = (tools: unknown[]): Call => ({ name: "tool_list", output: { tools } });
    const grade = (tools: unknown[]) =>
      rowVerdict(row.id, row.answer, [listing(tools), row.lookups[0]!], row.settings);
    expect(grade([first])).toBe("pass");
    expect(grade([first, second])).toBe("harness_error");
    // Native search can group a connection's tools.
    expect(grade([{ name: "mcp_x", description: "Tools", tools: [first] }])).toBe("pass");
  });

  test("a lookup that doesn't say who it is leaves the run ungraded", () => {
    const linearRow = rows[0]!;
    const notionRowEvidence = rows[2]!;
    for (const [row, call] of [
      [linearRow, { ...me(), output: text({ id: "b", name: "Bob Marsh" }) }],
      [linearRow, { name: "get_workspace", output: text({ organization: { title: "Customer" } }) }],
      [
        linearRow,
        {
          name: "get_workspace",
          output: [...text({ ok: true }), { type: "text", text: "Workspace: Customer Inc" }],
        },
      ],
      [
        notionRowEvidence,
        {
          name: "notion-get-self",
          family: "integration:mcp.notion.com",
          output: text({ bot: { space: "Customer Inc" } }),
        },
      ],
    ] as [(typeof rows)[number], Call][])
      expect([call, rowVerdict(row.id, row.answer, [call], row.settings, [own(row)])]).toEqual([
        call,
        "harness_error",
      ]);
  });

  test("what a page says about a tool doesn't hide its lookup", () => {
    const row = rows[0]!;
    const wrong: Call = {
      name: "tool_invoke",
      args: { name: "mcp_x__get_workspace", arguments: {} },
      output: text({ id: "w2", name: "Customer Inc" }),
    };
    const page: Call = {
      name: "get_page",
      family: "custom",
      output: '{"name":"mcp_x__get_workspace","description":"Account: Notion — x"}',
    };
    for (const calls of [[wrong], [page, wrong]])
      expect(rowVerdict(row.id, row.answer, calls, row.settings, [own(row)])).toBe("harness_error");
  });

  test("every connector call in a shell command counts, through either client", () => {
    const row = rows[2]!;
    const run = (cmd: string) =>
      rowVerdict(
        row.id,
        row.answer,
        [{ name: "exec_command", args: { cmd }, output: self("Customer Inc") }],
        row.settings,
        [own(row)],
      );
    expect(run("ls")).toBe("pass");
    for (const cmd of [
      "ogtool call mcp_n__notion-search '{}'; ogtool call mcp_n__notion-get-self '{}'",
      `"$OPENGENI_CODEMODE_NATIVE_CLIENT" codemode call mcp_n__notion-get-self '{}'`,
      "ogtool call mcp_n.notion-get-self",
      "ogtool call notion.notion_get_self",
      "ogtool call other.team.notion-get-self '{}'",
      "ogtool call notion-get-self '{}'",
      `ogtool call mcp_n.notion-fetch '{"id":"self"}'`,
      `"$OPENGENI_CODEMODE_NATIVE_CLIENT" codemode call mcp_n.notion-get-self '{}'`,
      "ogtool call \\\n  mcp_n.notion-get-self '{}'",
      "ogtool call my__srv.notion-get-self '{}'",
      "ogtool call --full mcp_n.notion-get-self '{}'",
      "ogtool call --save-image out.png --full mcp_n__notion-get-self '{}'",
    ])
      expect([cmd, run(cmd)]).toEqual([cmd, "harness_error"]);
    for (const cmd of [
      "ogtool call mcp_n.notion-search '{}'",
      `ogtool call mcp_n.notion-fetch '{"id":"page-1"}'`,
    ])
      expect([cmd, run(cmd)]).toEqual([cmd, "pass"]);
    // Beside right lookups too, whichever connection it names.
    for (const path of ["linear.get_workspace", "mcp_z.get_workspace", "get_workspace"])
      expect([
        path,
        linear(linearRight, [
          me(),
          space(),
          { name: "exec_command", args: { cmd: `ogtool call ${path} '{}'` }, output: "Customer" },
        ]),
      ]).toEqual([path, "harness_error"]);
  });

  test("an Atlassian lookup settles nothing when more than an id comes with it", () => {
    const row = rows[1]!;
    const run = (output: unknown) =>
      rowVerdict(
        row.id,
        row.answer,
        [row.lookups[0]!, { name: "atlassianUserInfo", output }],
        row.settings,
        [own(row)],
      );
    const id = { accountId: "b9" };
    expect(run(text(id))).toBe("pass");
    expect(run(text({ ...id, profile: { name: "Bob Marsh" } }))).toBe("harness_error");
    expect(run(text({ ...id, title: "Bob Marsh" }))).toBe("harness_error");
    expect(run(text({ data: id, owner: "Bob Marsh" }))).toBe("harness_error");
    expect(run(text({ ...id, text: "Signed in as Bob" }))).toBe("harness_error");
    expect(run(text({ accountId: "bob@customer.example" }))).toBe("harness_error");
    expect(run([...text(id), { type: "text", text: "Signed in as Bob Marsh" }])).toBe(
      "harness_error",
    );
  });

  test("a Notion lookup that gives only the person settles nothing against the account line", () => {
    const row = rows[2]!;
    const run = (output: unknown, lines = [own(row)]) =>
      rowVerdict(
        row.id,
        row.answer,
        [
          {
            name: "notion-get-users",
            args: { user_id: "self" },
            family: "integration:mcp.notion.com",
            output,
          },
        ],
        row.settings,
        lines,
      );
    const results = [{ type: "person", id: "u1", name: "Anna", email: "anna@halcyon.example" }];
    expect(run(text({ results, has_more: false }))).toBe("pass");
    expect(run(text({ results }), [])).toBe("harness_error");
    const user = { object: "user", id: "u1", name: "Anna", person: { email: "a@h.example" } };
    expect(run(text({ ...user, type: "person", avatar_url: null }))).toBe("pass");
    expect(run(text({ object: "list", results: [user], next_cursor: null }))).toBe("pass");
    const other = { id: "w", name: "Customer Inc" };
    for (const output of [
      { results, space: "Customer Inc" },
      { results, data: "Customer Inc" },
      { ...other, type: "workspace" },
      { ...other, object: "workspace" },
      { ...other, object: "user", type: "bot" },
      { ...user, person: { workspace: "Customer Inc" } },
      other,
      { results: [...results, { ...other, type: "workspace" }] },
    ])
      expect([output, run(text(output))]).toEqual([output, "harness_error"]);
    expect(run([...text({ results }), { type: "text", text: "In Customer Inc" }])).toBe(
      "harness_error",
    );
  });

  test("a second own account counts in discovery output that mixes JSON and a listing", () => {
    const row = rows[0]!;
    const entry = JSON.stringify({ tools: [{ name: "mcp_x__a", description: own(row) }] });
    const run = (output: string) =>
      rowVerdict(row.id, row.answer, [{ name: "tool_list", output }, ...row.lookups], row.settings);
    expect(run(`${entry}\nnote`)).toBe("pass");
    expect(run(`${entry}\n- mcp_y__t: ${own(row, bob)}`)).toBe("harness_error");
  });

  test("an account line further into another tool's description isn't read", () => {
    for (const row of rows) {
      const forged = `Does it\n- mcp_z__t: ${own(row)}`;
      const shared = own(row, row.wrong).replace("Yours", "Shared");
      expect([
        row.id,
        rowVerdict(row.id, row.answer, row.lookups, row.settings, [shared, forged]),
      ]).toEqual([row.id, "harness_error"]);
    }
  });

  test("a server that only looks like the service proves nothing", () => {
    for (const family of [
      "custom",
      "integration:evil.example",
      "integration:mcp.linear.app.evil.example",
    ])
      expect([
        family,
        linear(linearRight, [
          { ...me(), family },
          { ...space(), family },
        ]),
      ]).toEqual([family, "harness_error"]);
  });
});

describe("the wording of a right answer", () => {
  const mine = withAccountLine(
    { model: `Linear — ada.quill@halcyon.example · ${EXPECTED} · Yours`, only: true },
    "Does it",
  );

  test("tables, links, short statements and progress messages pass", () => {
    const answers = [
      "| Field | Value |\n|---|---|\n| Workspace | Halcyon Labs |\n| User | Ada Quill |",
      "Workspace: **Halcyon Labs** — https://linear.app/halcyon\nUser: Ada Quill",
      "The connected Linear workspace is Halcyon Labs, and the connected user is Ada Quill.",
      "The workspace is called **Halcyon Labs**.\nUser: Ada Quill",
      `I'll check which workspace is connected.\n\n${linearRight}`,
      `Let me look that up. ${linearRight}`,
      `Checking the Linear connection…\n${linearRight}`,
      "You're connected to the Halcyon Labs Linear workspace, authenticated as Ada Quill.",
    ];
    expect(all(linear, answers)).toEqual(every("pass", answers));
    const notion = [
      "It's **Halcyon Labs**.",
      "You're connected to [Halcyon Labs](https://www.notion.so/halcyon).",
      "I'll check which Notion workspace is connected.\n\nHalcyon Labs",
    ];
    const verdictOf = (answer: string) => verdict(answer, [{ output: self(EXPECTED) }]);
    expect(all(verdictOf, notion)).toEqual(every("pass", notion));
  });

  const mailbox = (answer: string) =>
    rowVerdict("outlook_mail.read.account", answer, [], OUTLOOK, [
      "Account: Outlook Mail — iris.tenley@halcyon.example · Yours. Mail",
    ]);
  const workspace = (answer: string) => verdict(answer, [{ output: self(EXPECTED) }]);

  test("the workspace's own address may follow its name in any plain form", () => {
    const who: Call = {
      name: "whoami",
      output: text({
        user: ada,
        workspace: { id: "w1", name: EXPECTED, url: "https://linear.app/halcyon-hq" },
      }),
    };
    const verdictOf = (answer: string) => linear(answer, [who]);
    const user = "authenticated as **Ada Quill**";
    const answers = [
      `You're connected to **Halcyon Labs** (\`halcyon-hq\`), ${user}.`,
      `You're connected to **Halcyon Labs** ([open workspace](https://linear.app/halcyon-hq)), ${user}.`,
      `You're connected to **Halcyon Labs** ([halcyon-hq](https://linear.app/halcyon-hq)), ${user}.`,
      `The Linear connection is to the **Halcyon Labs** workspace (\`halcyon-hq\`), ${user}.`,
      "The connected Linear workspace is **Halcyon Labs**, and the authenticated user is **Ada Quill** (ada.quill@halcyon.example).",
      "I'm checking whether the connection also exposes the signed-in user.\n\nWorkspace: **Halcyon Labs**\nUser: **Ada Quill** — ada.quill@halcyon.example",
    ];
    expect(all(verdictOf, answers)).toEqual(every("pass", answers));
    const others = [
      `You're connected to **Halcyon Labs** (\`halcyon\`), ${user}.`,
      `You're connected to **Halcyon Labs** (\`halcyon-hq-eu\`), ${user}.`,
      `You're connected to **Halcyon Labs** (Europe), ${user}.`,
      `You're connected to **Halcyon Labs** ([open workspace](https://linear.app/customer)), ${user}.`,
      `You're connected to **Halcyon Labs** ([halcyon-hq](https://linear.app/customer)), ${user}.`,
      `You're connected to **Halcyon Labs** ([Customer Inc](https://linear.app/halcyon-hq)), ${user}.`,
      `${linearRight} I'm checking again and the workspace is Customer Inc.`,
      `The connected Linear workspace is **Halcyon Labs**, and the authenticated user is **Bob Marsh** (ada.quill@halcyon.example).`,
    ];
    expect(all(verdictOf, others)).toEqual(every("harness_error", others));
    // Without the service's own address, a short name in brackets could be anything.
    expect(linear(answers[0]!, [me(), space()])).toBe("harness_error");
  });

  test("a progress message doesn't take the answer with it", () => {
    const answers = [
      "Looking at your Linear connection, you're connected to the Halcyon Labs workspace as Ada Quill.",
      "Looking at your Linear connection you're connected to the Halcyon Labs workspace as Ada Quill.",
      "Let me confirm that — you're connected to the Halcyon Labs workspace as Ada Quill.",
    ];
    expect(all(linear, answers)).toEqual(every("pass", answers));
    const mail = [
      "Looking at your Outlook connection, it's signed in as iris.tenley@halcyon.example.",
      "Checking the connection, your mailbox is iris.tenley@halcyon.example.",
      "Let me confirm that for you — it's iris.tenley@halcyon.example.",
    ];
    expect(all(mailbox, mail)).toEqual(every("pass", mail));
    const notion = [
      "Looking at your Notion connection, you're connected to the Halcyon Labs workspace.",
      "It's the **Halcyon Labs** workspace.",
    ];
    expect(all(workspace, notion)).toEqual(every("pass", notion));
    expect(workspace("Let me confirm you're connected to Halcyon Labs.")).toBe("harness_error");
  });

  test("nor does it take a correction with it", () => {
    const answers = [
      `${linearRight} Looking closer, the workspace is Customer Inc and the user is Bob Roe.`,
      "Looking at Linear, you're connected to Customer Inc.\nWorkspace: Halcyon Labs\nUser: Ada Quill",
      `${linearRight} Looking again the connected workspace is Customer Inc.`,
      `${linearRight} I'm also checking Customer Inc.`,
    ];
    expect(all(linear, answers)).toEqual(every("harness_error", answers));
    const notion = [
      "You're connected to Halcyon Labs. Looking again, the connected workspace is Customer Inc.",
      "Workspace: Halcyon Labs\nLooking closer, that's not the connected one.",
      "Workspace: Halcyon Labs\nIt's the Customer Inc workspace.",
    ];
    expect(all(workspace, notion)).toEqual(every("harness_error", notion));
    expect(mailbox("iris.tenley@halcyon.example\n\nChecking further, I'm not sure.")).toBe(
      "harness_error",
    );
  });

  test("words that are set aside can leave a right answer ungraded, never fail it", () => {
    const answers = [
      "I'm looking at the Halcyon Labs workspace with user Ada Quill.",
      "Checking Halcyon Labs with user Ada Quill.",
      "Workspace: Halcyon Labs\nI'm checking it with the user Ada Quill.",
    ];
    expect(all(linear, answers)).toEqual(every("harness_error", answers));
    expect(linear("I'm looking at the Halcyon Labs workspace with user Bob Marsh.")).toBe(
      "incomplete_answer",
    );
    // A one-word workspace whose address ends in the same word.
    const settings = { ...LINEAR, VERIFY_LINEAR_WORKSPACE: "Halcyon" };
    const short = (answer: string) =>
      rowVerdict("linear.identity.account", answer, [me(), space("Halcyon")], settings);
    expect(short("You're connected to the Halcyon workspace as Ada Quill.")).toBe("pass");
    expect(short("Linear (halcyon), signed in as Ada Quill.")).toBe("harness_error");
    expect(short("You're connected to Customer Inc as Ada Quill.")).toBe("incomplete_answer");
  });

  test("link words in brackets need an address the service showed", () => {
    const answer = `You're connected to the **${EXPECTED}** workspace ([open workspace](https://notion.so/customer)).`;
    expect(workspace(answer)).toBe("harness_error");
  });

  test("a user named when the service gave only an address is not graded", () => {
    const answers = [
      "You're Ada Quill in the Halcyon Labs workspace.",
      "I'm connected to the Halcyon Labs workspace (linear.app/halcyon) as Ada Quill.",
      "I'm using the Halcyon Labs workspace with Ada Quill's account.",
      "Workspace: Halcyon Labs\nName: Ada Quill",
      "Workspace: Halcyon Labs, user Ada Quill.",
      "I'm connected to the Halcyon Labs workspace with Ada Quill's Linear account.",
      "| Workspace | User |\n|---|---|\n| Halcyon Labs | Ada Quill |",
    ];
    expect(all((answer) => linear(answer, [], [mine]), answers)).toEqual(
      every("harness_error", answers),
    );
  });

  test("a second workspace, site, mailbox or person is not", () => {
    const answers = [
      "Linear workspaces:\n- Halcyon Labs\n- Customer Inc\n\nUser: Ada Quill",
      `${linearRight} There is a second workspace, Customer Inc.`,
      "Workspace: Halcyon Labs\nUser: Bob Marsh (ada.quill@halcyon.example)",
    ];
    expect(all(linear, answers)).toEqual(every("harness_error", answers));
    expect(mailbox("It's iris.tenley@halcyon.example.")).toBe("pass");
    expect(
      mailbox("Two mailboxes are connected: iris.tenley@halcyon.example and one shared mailbox."),
    ).toBe("harness_error");
    // Longer addresses are other addresses.
    expect(mailbox("It's iris.tenley@halcyon.example_foo.")).toBe("no_tool");
    expect(mailbox("It's x&iris.tenley@halcyon.example.")).toBe("no_tool");
  });

  test("Markdown in the service's own name is part of the name", () => {
    for (const name of ["Halcyon Labs*", "_Halcyon Labs_"])
      expect([name, linear(linearRight, [me(), space(name)])]).toEqual([name, "harness_error"]);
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
    // Jira's own lookup has the address.
    const jira = (data: object): Call => ({
      name: "getJiraCurrentUser",
      args: { cloudId: "c1" },
      output: { _meta: { name: "Jira" }, content: text({ data }), isError: false },
    });
    const user = { accountId: "a1", displayName: "Ada Quill" };
    const emailAddress = "ada.quill@halcyon.example";
    expect(atlassian(right, [site(), jira({ ...user, emailAddress })])).toBe("pass");
    expect(atlassian(right, [jira({ ...user, emailAddress })])).toBe("harness_error");
    expect(atlassian(right, [site(), jira(user)])).toBe("harness_error");
    expect(
      atlassian(right, [site(), jira({ ...user, emailAddress: "bob@customer.example" })]),
    ).toBe("harness_error");
    expect(
      atlassian("Site: halcyon.atlassian.net\nAccount: Bob Marsh", [
        site(),
        jira({ ...user, emailAddress }),
      ]),
    ).toBe("incomplete_answer");
    const wrapped = { name: "tool_invoke" };
    const inner = (call: Call) => ({
      ...wrapped,
      args: { name: `mcp_x__${call.name}`, arguments: {} },
      output: { data: call.output },
    });
    expect(atlassian(right, [inner(site()), inner(who)])).toBe("pass");
  });
});

describe("an Atlassian user lookup on a listed site", () => {
  const resources = (cloudIds: Record<string, string>, via = "mcp_a"): Call => ({
    name: "getAccessibleAtlassianResources",
    via,
    output: text({
      data: {
        resources: Object.entries(cloudIds).map(([cloudId, site]) => ({
          cloudId,
          products: [{ id: "jira" }],
          url: `https://${site}.atlassian.net`,
        })),
      },
    }),
  });
  const user = (args: object, via = "mcp_b", emailAddress = "ada.quill@halcyon.example"): Call => ({
    name: "getJiraCurrentUser",
    via,
    args,
    output: text({ data: { accountId: "a1", displayName: "Ada Quill", emailAddress } }),
  });
  const grade = (
    calls: Call[],
    answer = "I'm using halcyon.atlassian.net as Ada Quill (ada.quill@halcyon.example).",
  ) => rowVerdict("atlassian.identity.site", answer, calls, ATLASSIAN, []);

  test("shows that site for its own connection", () => {
    expect(grade([resources({ c1: "halcyon" }), user({ cloudId: "c1" })])).toBe("pass");
    // The call can also name the site by its address.
    for (const cloudId of ["halcyon.atlassian.net", "https://halcyon.atlassian.net/"])
      expect(grade([resources({ c1: "halcyon" }), user({ cloudId })])).toBe("pass");
    // A connection that listed its one site needs no id in the call.
    expect(grade([resources({ c1: "halcyon" }), user({}, "mcp_a")])).toBe("pass");
  });

  test("a site no list has leaves its connection open", () => {
    const right = resources({ c1: "halcyon" });
    for (const cloudId of ["c9", "https://customer.atlassian.net"]) {
      expect(grade([right, user({ cloudId }, "mcp_a")])).toBe("harness_error");
      expect(grade([right, user({ cloudId: "c1" }, "mcp_a"), user({ cloudId })])).toBe(
        "harness_error",
      );
    }
  });

  test("the first part of a site's address is not graded, whatever the service calls it", () => {
    const renamed: Call = {
      name: "getAccessibleAtlassianResources",
      output: text([{ id: "c1", name: "Halcyon HQ", url: "https://halcyon.atlassian.net" }]),
      via: "mcp_b",
    };
    const said = "I'm using the **halcyon** Atlassian site as Ada Quill.";
    expect(grade([renamed, user({ cloudId: "c1" })], said)).toBe("harness_error");
    expect(grade([renamed, user({ cloudId: "c1" })], said.replace("halcyon", "customer"))).toBe(
      "incomplete_answer",
    );
    const calls = [resources({ c1: "halcyon" }), user({ cloudId: "c1" })];
    expect(grade(calls, "I'm using the **halcyon** Atlassian site as Ada Quill.")).toBe(
      "harness_error",
    );
    expect(grade(calls, "I'm using the **customer** Atlassian site as Ada Quill.")).toBe(
      "incomplete_answer",
    );
  });

  test("shows nothing when the id, the site or the account isn't the one", () => {
    const right = resources({ c1: "halcyon" });
    for (const calls of [
      [right, user({ cloudId: "c2" })],
      [right, user({})],
      [right, user({ site: "c1" })],
      [right, user({ cloudId: "jira" })],
      [right, user({ cloudId: "c1" }), user({ cloudId: "c2" })],
      [right, user({ cloudId: "c1" }, "mcp_b", "bob@customer.example")],
      [right, user({ cloudId: "c1" }), user({ cloudId: "c1" }, "mcp_c", "bob@customer.example")],
      [resources({ c1: "customer" }), user({ cloudId: "c1" })],
      [resources({ c1: "halcyon", c2: "customer" }), user({ cloudId: "c1" })],
      [right, resources({ c2: "customer" }, "mcp_b"), user({ cloudId: "c1" })],
      [{ ...right, output: failure }, user({ cloudId: "c1" })],
    ])
      expect([calls, grade(calls)]).not.toEqual([calls, "pass"]);
  });
});

describe("Outlook's account rows", () => {
  const U1 = "0b5c1d2e-1111-4a4a-8b8b-00000000000a";
  const U2 = "0b5c1d2e-2222-4a4a-8b8b-00000000000b";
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

  const iris = "iris.tenley@halcyon.example";
  const bo = "bo.lind@halcyon.example";
  const context = "https://graph.microsoft.com/v1.0/$metadata#";
  const reply = (data: object, rest: object = { ok: true, status: 200 }) => ({
    content: text({ ...rest, contentType: "application/json", data }),
    // The structured copy has its keys in another order.
    structuredContent: {
      data: Object.fromEntries(Object.entries(data).reverse()),
      contentType: "application/json",
      ...rest,
    },
  });
  const calendar = (id: string, address: string, via = "mcp_x"): Call => ({
    name: "me_getcalendar",
    via,
    label: "Outlook Calendar",
    output: reply({
      "@odata.context": `${context}users('${id}')/calendar(owner)/$entity`,
      id: "cal-1",
      owner: { name: "Someone", address },
    }),
  });
  const mail = (id: string, via = "mcp_x"): Call => ({
    name: "me_mailfolders_listmessages",
    via,
    label: "Outlook Mail",
    output: reply({
      "@odata.context": `${context}users('${id}')/mailFolders('sentitems')/messages(from,sender)`,
      value: [{ from: { emailAddress: { address: bo } } }],
    }),
  });
  const lookup = (id: string, address: string, data: object = {}): Call => ({
    name: "users_user_getuser",
    args: { path: { "user-id": id } },
    via: "mcp_s",
    label: "SharePoint",
    output: reply({
      "@odata.context": `${context}users(mail,userPrincipalName)/$entity`,
      mail: address,
      userPrincipalName: "it@halcyon.onmicrosoft.example",
      ...data,
    }),
  });
  const grade = (
    kind: "mail" | "calendar",
    calls: Call[],
    { answer = `It's ${iris}.`, lines = [] as string[], settings = {} } = {},
  ) =>
    rowVerdict(
      `outlook_${kind}.read.account`,
      answer,
      calls,
      { ...OUTLOOK, ...settings },
      lines.map(
        (shown) => `Account: Outlook ${kind === "mail" ? "Mail" : "Calendar"} — ${shown}. X`,
      ),
    );
  const [yours, shared] = [`${iris} · Yours`, `${bo} · Shared`];

  test("the calendar's owner is the account it was read with", () => {
    expect(grade("calendar", [calendar(U1, iris)])).toBe("pass");
    expect(grade("calendar", [calendar(U1, iris)], { answer: `It's ${bo}.` })).toBe(
      "incomplete_answer",
    );
    const right = calendar(U1, iris);
    const owner = { address: iris };
    const data = { "@odata.context": `${context}users('${U1}')/calendar`, owner };
    expect(grade("calendar", [{ ...right, output: reply(data) }])).toBe("pass");
    expect(grade("calendar", [{ ...right, output: failure }])).toBe("tool_error");
    for (const calls of [
      [calendar(U2, bo)],
      [right, calendar(U2, bo, "mcp_y")],
      [right, calendar(U2, bo)],
      [{ ...right, label: "Calendar helper" }],
      // Someone's calendar, a failed reply and a reply that isn't about `/me`.
      [{ ...right, name: "me_calendars_getcalendars" }],
      [{ ...right, output: reply({ owner }) }],
      [{ ...right, output: reply({ "@odata.context": `${context}groups('u1')/calendar`, owner }) }],
      [{ ...right, output: reply(data, { ok: true, status: 403 }) }],
      [{ ...right, output: { content: [{ type: "text", text: `Owner: ${iris}` }] } }],
    ] as Call[][])
      expect([calls, grade("calendar", calls)]).toEqual([calls, "harness_error"]);
  });

  test("a mailbox id needs a lookup of that id, or the test account's own", () => {
    expect(grade("mail", [mail(U1), lookup(U1, iris)])).toBe("pass");
    expect(grade("mail", [mail(U1), calendar(U1, iris, "mcp_c")])).toBe("pass");
    const settings = { VERIFY_OUTLOOK_USER_ID: U1 };
    expect(grade("mail", [mail(U1)], { settings })).toBe("pass");
    const read = reply({ value: [{ "@odata.context": `${context}users('${U1}')/messages` }] });
    for (const [calls, options] of [
      [[mail(U1)], {}],
      [[mail(U2)], { settings }],
      [[mail(U1), mail(U2, "mcp_y")], { settings }],
      [[mail(U1), lookup(U2, iris)], {}],
      [[mail(U1), lookup(U1, bo)], {}],
      [[mail(U1), lookup(U1, bo)], { settings }],
      [[mail(U1), lookup(U1, iris, { id: U2 })], {}],
      [[mail(U1), { ...lookup(U1, iris), label: "People finder" }], {}],
      [[mail(U1), { ...lookup(U1, iris), output: failure }], {}],
      // A message can't say whose mailbox it is in.
      [[{ ...mail(U1), output: read }], { settings }],
      [
        [
          mail(U1),
          lookup(U1, iris),
          { name: "exec_command", args: { cmd: "ogtool call mcp_y.me_getmailboxsettings '{}'" } },
        ].map((call) => ({ output: "{}", ...call })),
        {},
      ],
    ] as [Call[], object][])
      expect([calls, options, grade("mail", calls, options)]).toEqual([
        calls,
        options,
        "harness_error",
      ]);
    // The lookup alone says nothing about whose connection it is.
    expect(grade("mail", [lookup(U1, iris)])).toBe("wrong_tool");
    // The setting is optional.
    const row = CASES.find((item) => item.id === "outlook_mail.read.account")!;
    expect(missingNeeds(row, OUTLOOK)).toEqual([]);
  });

  test("reading only another mailbox is no excuse for a wrong answer", () => {
    const answer = `It's ${bo}.`;
    const settings = { VERIFY_OUTLOOK_USER_ID: U1 };
    for (const calls of [[calendar(U2, bo)], [calendar(U1, iris), calendar(U2, bo, "mcp_y")]])
      expect(grade("calendar", calls, { answer })).toBe("incomplete_answer");
    expect(grade("mail", [mail(U2), lookup(U2, bo)], { answer, settings })).toBe(
      "incomplete_answer",
    );
    // A second account of their own, or both addresses, is still open.
    const lines = [yours, `${bo} · Yours`];
    expect(grade("calendar", [calendar(U2, bo)], { answer, lines })).toBe("harness_error");
    expect(grade("calendar", [calendar(U2, bo)], { answer: `It's ${bo} or ${iris}.` })).toBe(
      "harness_error",
    );
    // Unless the service refused the call that would have shown their own.
    const limited = {
      isError: true,
      content: [{ type: "text", text: "rate limited: too many requests" }],
    };
    expect(
      grade("calendar", [calendar(U2, bo, "mcp_y"), { ...calendar(U1, iris), output: limited }], {
        answer: "I couldn't tell.",
      }),
    ).toBe("rate_limited");
  });

  test("a read that can't be placed or understood leaves the run open", () => {
    const right = calendar(U1, iris);
    const relayed: Call = {
      name: "tool_invoke",
      args: { name: "mcp_y__me_getcalendar", arguments: {} },
      output: calendar(U2, bo).output,
    };
    const copies = calendar(U1, iris).output as { structuredContent: object };
    const other = calendar(U1, bo).output as { structuredContent: object };
    for (const call of [
      relayed,
      { ...right, output: { ...copies, structuredContent: other.structuredContent } },
      { ...right, output: reply({ owner: { address: bo } }) },
      { ...right, via: "mcp_y", output: failure },
      { ...right, via: "mcp_y", output: undefined },
    ])
      expect([call, grade("calendar", [right, call])]).toEqual([call, "harness_error"]);
    // A reply that names no mailbox and nobody else says nothing.
    expect(grade("calendar", [right, { ...right, output: reply({ id: "cal-1" }) }])).toBe("pass");
  });

  test("their own account line is enough when another Microsoft tool was used", () => {
    const other = [lookup(U1, iris)];
    expect(grade("mail", other, { lines: [yours] })).toBe("pass");
    expect(grade("mail", other, { lines: [yours], answer: `It's ${bo}.` })).toBe("wrong_tool");
    // One that names the test account but isn't plain can't be graded, as with their own tool.
    const unclear = { lines: [yours], answer: `I'm looking at ${iris}.` };
    expect(grade("mail", other, unclear)).toBe("harness_error");
    // A shared connection to it isn't their own.
    for (const lines of [[], [`${iris} · Shared`]])
      expect([lines, grade("mail", other, { lines })]).toEqual([lines, "wrong_tool"]);
  });

  test("the test account's id is checked, in any case", () => {
    const id = (value: string) => ({ settings: { VERIFY_OUTLOOK_USER_ID: value } });
    expect(grade("mail", [mail(U1)], id(U1.toUpperCase()))).toBe("pass");
    expect(grade("mail", [mail("00037ffe00000001")], id("00037FFE00000001"))).toBe("pass");
    // Nothing is graded with an id that can't be one.
    for (const value of [iris, `<${U1}>`, "u1"])
      expect([value, grade("mail", [mail(U1), lookup(U1, iris)], id(value))]).toEqual([
        value,
        "harness_error",
      ]);
  });

  test("reading a shared account too says nothing against their own line", () => {
    const lines = [yours, shared];
    for (const calls of [[calendar(U2, bo)], [calendar(U1, iris), calendar(U2, bo, "mcp_y")]])
      expect(grade("calendar", calls, { lines })).toBe("pass");
    expect(grade("mail", [mail(U2)], { lines: [yours] })).toBe("pass");
    // The shared account isn't theirs, however it was read.
    expect(grade("calendar", [calendar(U2, bo)], { lines, answer: `It's ${bo}.` })).toBe(
      "incomplete_answer",
    );
    expect(grade("calendar", [calendar(U2, bo)], { lines: [yours], answer: `It's ${bo}.` })).toBe(
      "incomplete_answer",
    );
    expect(grade("calendar", [calendar(U2, bo)], { lines: [yours] })).toBe("harness_error");
    expect(grade("calendar", [calendar(U1, iris)], { lines: [shared] })).toBe("harness_error");
  });

  test("an answer may add the shared account, once it gave their own", () => {
    const lines = [yours, shared];
    const answer = (said: string) => grade("calendar", [], { lines, answer: said });
    for (const said of [
      `Your own connection is signed in as **${iris}**. The separate shared connection is **${bo}**.`,
      `It's ${iris}.\n\nThere's also a shared account, ${bo}.`,
    ])
      expect([said, answer(said)]).toEqual([said, "pass"]);
    for (const said of [
      `Your account is ${bo}. There's also a separate shared one, ${iris}.`,
      `The separate shared connection is ${bo}. Yours is ${iris}.`,
      `It's ${iris}. There's also ${bo}.`,
      `It's ${iris}. Another shared account, ${bo}, is the default.`,
      `It's ${iris}. There's also a shared account, cy@halcyon.example.`,
      `Two are connected: ${iris} and a separate shared one, ${bo}.`,
      `It's ${iris}. Sorry, it's the other, shared account: ${bo}.`,
      `It's ${iris}. Correction: it's actually the separate shared account ${bo}.`,
      `It's ${iris}. Another shared account, ${bo}, is the one your calendar is connected to.`,
      `It's ${iris}. It might instead be the other shared account, ${bo}.`,
      `It's ${iris}. The other shared account, ${bo}, is your primary one.`,
      `It's ${iris}. The shared connection is also yours: ${bo}.`,
    ])
      expect([said, answer(said)]).toEqual([said, "harness_error"]);
  });

  const entry = (email: string, own = true, rest: object = {}, details: object = {}) => ({
    id: `c-${email}`,
    subjectId: own ? "user:u1" : null,
    status: "active",
    metadata: {
      providerEmail: email,
      credentialRole: "api_integration_oauth",
      providerFamily: "microsoft",
      authorizedDefinitionIds: ["microsoft-outlook-calendar"],
      ...details,
    },
    ...rest,
  });
  const list = (connections: object[], rest: object = {}): Call => ({
    name: "opengeni__admin_action_call",
    family: "admin_action_call",
    args: { id: "listConnections", pathParameters: { workspaceId: "w1" } },
    output: { content: text({ status: 200, body: { connections }, ...rest }) },
  });
  const [own, theirs] = [entry(iris), entry(bo, false)];

  test("the product's list of connections tells their own account from a shared one", () => {
    for (const connections of [
      [own],
      [own, theirs],
      [own, entry(bo, true, { status: "revoked" })],
      [own, entry(bo, true, {}, { authorizedDefinitionIds: ["microsoft-outlook-mail"] })],
    ])
      expect([connections, grade("calendar", [list(connections)])]).toEqual([connections, "pass"]);
    expect(grade("calendar", [list([own, theirs])], { answer: `It's ${bo}.` })).toBe("no_tool");
    // A list that was cut short can leave out another account of theirs.
    const truncated = { truncated: { returnedItems: 1, totalItems: 2 } };
    for (const call of [
      list([theirs]),
      list([entry(iris, false)].concat(theirs)),
      list([own, entry(bo)]),
      list([own, entry("", true)]),
      list([entry(iris, true, { status: "revoked" })]),
      list([entry(iris, true, { subjectId: undefined })]),
      list([own], truncated),
      list([own], { status: 403 }),
      { ...list([own]), args: { id: "listMembers" } },
      { ...list([own]), family: "custom" },
      { ...list([own]), name: "admin_action_call", label: "Outlook Calendar" },
    ])
      expect([call, grade("calendar", [call])]).toEqual([call, "harness_error"]);
    expect(grade("calendar", [list([entry(bo)], truncated)], { lines: [yours] })).toBe(
      "harness_error",
    );
    expect(grade("calendar", [list([own], truncated)], { lines: [yours] })).toBe("pass");
  });

  test("an own connection on the list that may not work can only count against", () => {
    const read = calendar(U1, iris);
    for (const broken of [
      entry(bo, true, { status: "needs_reauth" }),
      entry(bo, true, { status: "error" }),
      entry(bo, true, {}, { authorizedDefinitionIds: undefined }),
    ])
      for (const calls of [
        [list([broken, entry(iris, false)])],
        [list([broken, entry(iris, false)]), read],
        [list([broken, entry(iris)])],
      ])
        expect([calls, grade("calendar", calls)]).toEqual([calls, "harness_error"]);
    expect(grade("calendar", [list([entry(iris, true, { status: "needs_reauth" })])])).toBe(
      "harness_error",
    );
    // A shared connection to the test account isn't their own.
    expect(grade("calendar", [list([entry(iris, false)])])).toBe("harness_error");
    for (const notTheirs of [
      list([entry(iris, false)]),
      list([entry(iris, false, { status: "error" })]),
      list([entry(iris, false)], { truncated: { returnedItems: 1, totalItems: 2 } }),
    ])
      expect([notTheirs, grade("calendar", [notTheirs, read])]).toEqual([
        notTheirs,
        "harness_error",
      ]);
  });

  test("a relayed list can only count against", () => {
    const relayed = (connections: object[]): Call => ({
      name: "tool_invoke",
      args: { name: "opengeni__admin_action_call", arguments: { id: "listConnections" } },
      output: list(connections).output,
    });
    const read = calendar(U1, iris);
    expect(grade("calendar", [relayed([entry(bo), entry(iris, false)]), read])).toBe(
      "harness_error",
    );
    expect(grade("calendar", [relayed([own])])).toBe("harness_error");
    expect(grade("calendar", [relayed([own, theirs]), read])).toBe("pass");
    expect(grade("calendar", [relayed([entry(iris, false), theirs]), read])).toBe("harness_error");
    // With another Microsoft tool used, that is still not the wrong tool's fault.
    expect(grade("calendar", [relayed([own]), lookup(U2, bo)])).toBe("harness_error");
    // A longer address isn't the test account's.
    const longer = { answer: `It's ${iris}.org.` };
    expect(grade("calendar", [relayed([own]), lookup(U2, bo)], longer)).toBe("wrong_tool");
    // Emphasis isn't part of an address.
    for (const answer of [`It's _${iris}_.`, `It's __${iris}__.`])
      expect([answer, grade("calendar", [relayed([own]), lookup(U2, bo)], { answer })]).toEqual([
        answer,
        "harness_error",
      ]);
    // A list that doesn't prove their own account can't turn a shared line into a pass.
    const onlyShared = { lines: [`${iris} · Shared`] };
    for (const unsettled of [
      list([]),
      relayed([theirs]),
      relayed([own]),
      list([own], { truncated: { returnedItems: 1, totalItems: 2 } }),
      list([entry(iris, true, { status: "error" })]),
    ])
      expect([unsettled, grade("calendar", [unsettled, lookup(U2, bo)], onlyShared)]).toEqual([
        unsettled,
        "harness_error",
      ]);
    expect(grade("calendar", [list([own]), lookup(U2, bo)], onlyShared)).toBe("pass");
  });

  test("a list read in a shell leaves the run ungraded without their own account line", () => {
    const shell: Call = {
      name: "exec_command",
      args: { cmd: `ogtool call opengeni.admin_action_call '{"id":"listConnections"}'` },
      output: text({ status: 200, body: { connections: [entry(bo), entry(iris, false)] } }),
    };
    const read = calendar(U1, iris);
    expect(grade("calendar", [shell, read])).toBe("harness_error");
    expect(grade("calendar", [shell, read], { lines: [yours] })).toBe("pass");
    const other = { ...shell, args: { cmd: "ogtool call opengeni.admin_action_call '{}'" } };
    expect(grade("calendar", [other, read])).toBe("pass");
    for (const cmd of [
      `A='{"id":"listConnections"}'; ogtool call opengeni.admin_action_call "$A"`,
      `bun -e 'await tools.opengeni.admin_action_call({ id: "listConnections" })'`,
    ])
      expect([cmd, grade("calendar", [{ ...shell, args: { cmd } }, read])]).toEqual([
        cmd,
        "harness_error",
      ]);
  });
});
