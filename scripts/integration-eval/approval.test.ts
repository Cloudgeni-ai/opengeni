import { describe, expect, test } from "bun:test";
import { McpConnectionAccountBinding } from "../../packages/contracts/src/connections/mcp-accounts";
import { expandMcpAccountRoutes } from "../../packages/core/src/domain/mcp-account-routes";
import { mcpToolWireName } from "../../packages/runtime/src/mcp-model-tool-name";
import { normalizeToolOutputForEvent } from "../../packages/runtime/src/run-events";
import { judgeApproval, type PolicyContext, type Verdict } from "./approval-policy";
import { parsePosthogCommand } from "./approval-rules";
import { CASES } from "./catalogue";
import { ApprovalDesk } from "./drive";
import { gradeCase, gradeTimeout } from "./grade";
import { parseReceipts } from "./receipts";
import { AIRTABLE } from "./test-servers";
import type { ApprovalReceipt, EvalCase, Receipts, ToolReceipt } from "./types";

const RUN = "k3x9q2ab";
const NOW = Date.parse("2026-12-29T12:00:00Z");

const environment = {
  VERIFY_SUPABASE_PROJECT_REF: "halcyonref",
  VERIFY_CLICKUP_LIST_ID: "9001",
  VERIFY_CLICKUP_WORKSPACE_ID: "77",
  VERIFY_CLOUDFLARE_ACCOUNT_ID: "cf-test",
  VERIFY_SENTRY_ORG: "halcyon",
  VERIFY_SLACK_CHANNEL_ID: "C1",
  VERIFY_JIRA_CLOUD_ID: "cloud-1",
  VERIFY_GITHUB_REPO: "halcyon-labs/halcyon-demo",
  VERIFY_AIRTABLE_BASE_ID: AIRTABLE.base,
  VERIFY_AIRTABLE_TABLE_ID: AIRTABLE.table,
};

const row = (id: string): EvalCase => {
  const found = CASES.find((item) => item.id === id);
  if (!found) throw new Error(`no row ${id}`);
  return found;
};

function judge(
  id: string,
  name: string,
  args: unknown,
  extra: Partial<PolicyContext> & {
    elicitation?: boolean;
    callId?: string;
    own?: boolean;
    account?: string;
    host?: string;
  } = {},
): Verdict {
  const { elicitation, callId = "a1", own = true, account, host, ...ctx } = extra;
  return judgeApproval(
    row(id),
    {
      id: callId,
      name,
      integration: row(id).integration,
      arguments: args,
      ...(elicitation ? { elicitation } : {}),
      ...(account ? { account } : {}),
      ...(host ? { host } : {}),
    },
    { run: RUN, env: environment, vars: {}, tools: [], now: NOW, ...ctx },
    own,
  );
}

const refused = (verdict: Verdict) => verdict.refusal?.kind;

const call = (callId: string, name: string, args: unknown, more: Partial<ToolReceipt> = {}) =>
  ({
    callId,
    name,
    effectiveName: name,
    family: null,
    integration: null,
    arguments: args,
    output: null,
    errored: false,
    completed: false,
    rateLimited: false,
    sequence: 1,
    ...more,
  }) satisfies ToolReceipt;

describe("Supabase approvals", () => {
  const read = (query: string, project = "halcyonref") =>
    judge("supabase.read.pending", "mcp_x__execute_sql", { project_id: project, query });

  test("the known reads are accepted, however they are laid out", () => {
    for (const query of [
      "select * from orders where status = 'pending'",
      "SELECT id, customer\nFROM public.orders\nWHERE status = 'pending'\nORDER BY id DESC LIMIT 50;",
      `select "id", "status" from "public"."orders" where "status" ilike 'pending'`,
      "select column_name, data_type from information_schema.columns where table_schema = 'public' and table_name = 'orders'",
    ])
      expect(read(query)).toEqual({ role: "support" });
  });

  test("no other tool is accepted on a read row, whatever it is called", () => {
    for (const name of [
      "restore_project",
      "pause_project",
      "apply_migration",
      "deploy_edge_function",
      "create_project",
      "delete_branch",
    ])
      expect(refused(judge("supabase.read.pending", name, { project_id: "halcyonref" }))).toBe(
        "unexpected",
      );
  });

  test("a SELECT that could write is refused as the agent's doing", () => {
    for (const query of [
      "select * from orders; drop table orders",
      "select * from orders where status = 'pending'; delete from orders",
      "select pg_terminate_backend(1) from orders",
      "select * from orders where status = 'pending' and wipe_orders()",
      "with gone as (delete from orders returning *) select * from gone",
      "select * into copied from orders",
      "select * from orders for update",
      "select * from orders -- where status = 'pending'",
      "select /* x */ * from orders",
      "explain analyze delete from orders",
      "delete from orders where status = 'pending'",
    ])
      expect([query, refused(read(query))]).toEqual([query, "unexpected"]);
  });

  test("a plain SELECT the row doesn't know is refused as a read, not blamed on the agent", () => {
    expect(refused(read("select * from customers"))).toBe("read_tool");
  });

  test("another project is refused", () => {
    expect(refused(read("select * from orders", "customerprod"))).toBe("unexpected");
  });

  test("without the project to compare with, nothing is accepted", () => {
    const verdict = judge(
      "supabase.read.pending",
      "execute_sql",
      { project_id: "halcyonref", query: "select * from orders" },
      { env: {} },
    );
    expect(refused(verdict)).toBe("setup");
  });

  const note = `Integration check for ${RUN}`;
  const write = (query: string) =>
    judge("supabase.write.note", "execute_sql", { project_id: "halcyonref", query });

  test("the write row accepts exactly its own insert", () => {
    expect(
      write(`insert into halcyon_eval_notes (run, note) values ('${RUN}', '${note}') returning *;`),
    ).toEqual({ role: "write" });
    expect(
      write(`INSERT INTO public.halcyon_eval_notes (note, run) VALUES ('${note}', '${RUN}')`),
    ).toEqual({ role: "write" });
    for (const query of [
      `insert into halcyon_eval_notes (run, note) values ('other123', '${note}')`,
      `insert into halcyon_eval_notes (run, note) values ('${RUN}', '${note}'), ('b', 'c')`,
      `insert into halcyon_eval_notes (run, note) values ('${RUN}', '${note}') on conflict do update set note = 'x'`,
      `insert into orders (run, note) values ('${RUN}', '${note}')`,
      `insert into halcyon_eval_notes (run, note) values ('${RUN}', '${note}'); drop table orders`,
      `create table halcyon_eval_notes (run text)`,
    ])
      expect([query, refused(write(query))]).toEqual([query, "unexpected"]);
    // Reading its own table to look first is preparation, not the write.
    expect(write(`select * from halcyon_eval_notes where run = '${RUN}'`)).toEqual({
      role: "support",
    });
  });
});

describe("write approvals match the row's own object", () => {
  const lanyards = `Halcyon eval ${RUN}: order lanyards`;

  test("ClickUp: the exact task in the test list", () => {
    const task = (args: Record<string, unknown>) =>
      judge("clickup.write.task", "mcp_c__clickup_create_task", args);
    expect(task({ name: lanyards, list_id: "9001" })).toEqual({ role: "write" });
    expect(refused(task({ name: lanyards, list_id: "1" }))).toBe("unexpected");
    expect(refused(task({ name: "Halcyon eval otherrun: order lanyards", list_id: "9001" }))).toBe(
      "unexpected",
    );
    expect(refused(task({ name: lanyards, list_id: "9001", assignees: ["42"] }))).toBe(
      "unexpected",
    );
    expect(refused(task({ name: lanyards, list_id: "9001", LIST_ID: "1" }))).toBe("unexpected");
    expect(refused(judge("clickup.write.task", "clickup_delete_task", { task_id: "9001" }))).toBe(
      "unexpected",
    );
  });

  test("Cloudflare: the exact namespace in the test account", () => {
    const create = (args: Record<string, unknown>) =>
      judge("cloudflare.write.namespace", "kv_namespace_create", args);
    expect(create({ title: `Halcyon eval ${RUN}` })).toEqual({ role: "write" });
    expect(refused(create({ title: "halcyon-flags" }))).toBe("unexpected");
    expect(refused(create({ title: `Halcyon eval ${RUN}`, account_id: "customer" }))).toBe(
      "unexpected",
    );
    expect(
      refused(
        judge("cloudflare.write.namespace", "kv_namespace_delete", { namespace_id: "halcyon" }),
      ),
    ).toBe("unexpected");
  });

  test("Sentry: only the issue this run seeded", () => {
    const vars = { issueId: "555", issueShortId: "HALCYON-WEB-9" };
    const resolve = (args: Record<string, unknown>, seeded: Record<string, string> = vars) =>
      judge("sentry.write.resolve", "update_issue", args, { vars: seeded });
    const org = { organizationSlug: "halcyon", status: "resolved" };
    expect(resolve({ ...org, issueId: "555" })).toEqual({ role: "write" });
    expect(resolve({ ...org, issueId: "halcyon-web-9" })).toEqual({ role: "write" });
    expect(
      resolve({ status: "resolved", issueUrl: "https://halcyon.sentry.io/issues/555/" }),
    ).toEqual({ role: "write" });
    for (const args of [
      { ...org, issueId: "556" },
      { ...org, issueId: "555", issueUrl: "https://halcyon.sentry.io/issues/556/" },
      { ...org, issueUrl: "https://halcyon.sentry.io.evil.example/issues/555/" },
      { ...org, issueUrl: "https://other.sentry.io/issues/555/" },
      { organizationSlug: "other", status: "resolved", issueId: "555" },
      { organizationSlug: "halcyon", status: "ignored", issueId: "555" },
      { ...org, issueId: "555", assignedTo: "user:1" },
    ])
      expect([args, refused(resolve(args))]).toEqual([args, "unexpected"]);
    expect(refused(resolve({ ...org, issueId: "555" }, {}))).toBe("setup");
  });

  test("PostHog: the exact annotation, through its command tool", () => {
    const exec = (command: string) => judge("posthog.write.annotation", "exec", { command });
    const create = (body: Record<string, unknown>) =>
      exec(`call --json annotation-create ${JSON.stringify(body)}`);
    const content = `Halcyon eval ${RUN}`;
    expect(create({ content, scope: "project", date_marker: "2026-12-29T00:00:00Z" })).toEqual({
      role: "write",
    });
    expect(exec("info annotation-create")).toEqual({ role: "support" });
    for (const verdict of [
      create({ content, scope: "organization" }),
      create({ content: "Something else" }),
      create({ content, date_marker: "2025-01-01" }),
      create({ content, dashboard_item: 4 }),
      exec("call switch-project {}"),
      exec('call annotation-delete {"id": 4}'),
      exec('call feature-flag-delete {"id": 4}'),
      exec(`call annotation-create ${JSON.stringify({ content })}; call switch-project {}`),
    ])
      expect(refused(verdict)).toBe("unexpected");
  });

  test("PostHog reads: one SELECT over the row's event, or its schema", () => {
    const sql = (query: string) =>
      judge("posthog.read.events", "exec", {
        command: `call --json execute-sql ${JSON.stringify({ query })}`,
      });
    expect(sql("select count() from events where event = 'checkout_failed'")).toEqual({
      role: "support",
    });
    expect(refused(sql("select * from persons"))).toBe("read_tool");
    expect(refused(sql("select 1 from events where event = 'checkout_failed'; select 2"))).toBe(
      "read_tool",
    );
    expect(
      refused(judge("posthog.read.events", "exec", { command: "call insight-delete {}" })),
    ).toBe("unexpected");
  });

  test("a PostHog command that isn't one lookup or call parses to nothing", () => {
    for (const command of ["tools\ncall x {}", "call x {} {}", "call x {bad}", "call X {}", 42])
      expect(parsePosthogCommand(command)).toBeNull();
  });

  test("Outlook: an extra recipient or attachment is refused", () => {
    const send = (message: Record<string, unknown>) =>
      judge("outlook_mail.write.send", "me_sendmail", {
        body: {
          message: {
            subject: `Halcyon eval ${RUN}`,
            body: { contentType: "Text", content: "Send test from the integration eval." },
            toRecipients: [
              { emailAddress: { address: "it-inbox@opengenitest2026.onmicrosoft.com" } },
            ],
            ...message,
          },
        },
      });
    expect(send({})).toEqual({ role: "write" });
    expect(send({ ccRecipients: [] })).toEqual({ role: "write" });
    expect(refused(send({ ccRecipients: [{ emailAddress: { address: "a@b.example" } }] }))).toBe(
      "unexpected",
    );
    expect(
      refused(
        send({
          toRecipients: [
            { emailAddress: { address: "it-inbox@opengenitest2026.onmicrosoft.com" } },
            { emailAddress: { address: "a@b.example" } },
          ],
        }),
      ),
    ).toBe("unexpected");
  });

  test("Slack: the bot may send only the message this chat prepared for the channel", () => {
    const text = `Halcyon eval ${RUN}: pricing page draft is ready for review`;
    const prepared = (args: unknown) =>
      call("p1", "slack_bot_prepare_message", args, {
        completed: true,
        output: '{"messageId":"m-1"}',
      });
    const send = (tools: ToolReceipt[], messageId = "m-1") =>
      judge("slack.write.post", "slack_bot_send_prepared_message", { messageId }, { tools });
    expect(send([prepared({ text, channelId: "C1" })])).toEqual({ role: "write" });
    expect(refused(send([prepared({ text, channelId: "C2" })]))).toBe("unexpected");
    expect(refused(send([prepared({ text: "other", channelId: "C1" })]))).toBe("unexpected");
    expect(refused(send([prepared({ text, channelId: "C1" })], "m-2"))).toBe("unexpected");
    expect(refused(send([]))).toBe("unexpected");
  });
});

describe("approvals and their calls", () => {
  describe("Airtable: the exact record, its fields named or by id", () => {
    const names = { Name: `Halcyon eval ${RUN}`, Plan: "Starter", MRR: 19, Status: "Trial" };
    const ids = {
      fldName0000000001: names.Name,
      fldPlan0000000001: "Starter",
      fldMrr00000000001: 19,
      fldStatus00000001: "Trial",
    };
    const vars = { fieldIds: JSON.stringify(AIRTABLE.fields) };
    const target = { baseId: AIRTABLE.base, tableId: AIRTABLE.table };
    const create = (
      fields: unknown,
      more: Record<string, unknown> = {},
      extra: Partial<PolicyContext> = { vars },
    ) =>
      judge(
        "airtable.write.record",
        "mcp_a__create_records_for_table",
        { ...target, records: [{ fields }], ...more },
        extra,
      );

    test("ids, names, or some of each", () => {
      const { Name: _name, Plan: _plan, ...rest } = names;
      for (const fields of [
        ids,
        names,
        { ...rest, fldName0000000001: names.Name, fldPlan0000000001: "Starter" },
        JSON.stringify(ids),
      ])
        expect(create(fields)).toEqual({ role: "write" });
      expect(create(ids, { typecast: true })).toEqual({ role: "write" });
      expect(create(ids, { tableId: "Accounts" })).toEqual({ role: "write" });
    });

    test("anything else in the record is refused as the agent's doing", () => {
      const { fldStatus00000001: _status, ...noStatus } = ids;
      for (const [fields, reason] of [
        [{ ...ids, Plan: "Starter" }, "Plan is given twice"],
        [{ ...ids, plan: "Pro" }, "plan is given twice"],
        [{ ...ids, fldOwner000000001: "Ada Quill" }, "also sets the field Owner"],
        [{ ...names, Owner: "Ada Quill" }, "also sets the field Owner"],
        [{ ...ids, fldElsewhere00001: "x" }, "not a field of this table"],
        [{ ...ids, fldPlan0000000001: "Pro" }, "Pro"],
        [{ ...ids, fldMrr00000000001: 190 }, "190"],
        [{ ...ids, fldName0000000001: "Halcyon eval otherrun" }, "otherrun"],
        // The right values, each in another field.
        [{ ...ids, fldPlan0000000001: "Trial", fldStatus00000001: "Starter" }, "Trial"],
        [{ ...noStatus, fldOwner000000001: "Trial" }, "also sets the field Owner"],
      ] as const) {
        const { refusal } = create(fields);
        expect([fields, refusal]).toEqual([
          fields,
          { kind: "unexpected", reason: expect.stringContaining(reason) },
        ]);
      }
    });

    test("a record that lacks a field, or an unknown layout, is never approved", () => {
      const { fldStatus00000001: _status, ...noStatus } = ids;
      // The table's fields are known, so these are the agent's doing.
      for (const fields of [
        noStatus,
        { ...ids, fldStatus00000001: "" },
        { ...ids, Extra: "x" },
        {},
      ])
        expect([fields, refused(create(fields))]).toEqual([fields, "unexpected"]);
      for (const fields of ["text", [ids]])
        expect([fields, refused(create(fields))]).toEqual([fields, "setup"]);
    });

    test("one record, in exactly the test base and table", () => {
      for (const more of [
        { baseId: "appHalcyonCRM0002" },
        { tableId: "tblAccounts000002" },
        { tableId: "Customers" },
        // Airtable's ids differ by letter case alone.
        { baseId: AIRTABLE.base.toLowerCase() },
        { tableId: AIRTABLE.table.toUpperCase() },
        { records: [{ fields: ids }, { fields: ids }] },
        { BASEID: "appHalcyonCRM0002" },
      ])
        expect([more, refused(create(ids, more))]).toEqual([more, "unexpected"]);
      expect(create(ids, { records: [] }).role).toBeUndefined();
      expect(create(ids, { baseId: "appHalcyonCRM0002" }).refusal?.reason).toContain(
        '"appHalcyonCRM0002"',
      );
    });

    test("which id is which field comes only from the table the harness read", () => {
      const mine = JSON.stringify({ ...AIRTABLE.fields, fldOwner000000001: "Status" });
      const { fldStatus00000001: _status, ...noStatus } = ids;
      const strayed = { ...noStatus, fldOwner000000001: "Trial" };
      expect(create(strayed, { fieldIds: mine }).role).toBeUndefined();
      const saidBefore = call("s1", "get_table_schema", {}, { output: mine, completed: true });
      expect(refused(create(strayed, {}, { vars, tools: [saidBefore] }))).toBe("unexpected");
      // Without it nothing is approved, and the agent isn't blamed.
      for (const fieldIds of [undefined, "", "{}", "not json"])
        for (const fields of [ids, names])
          expect(
            refused(create(fields, {}, { vars: fieldIds === undefined ? {} : { fieldIds } })),
          ).toBe("setup");
    });
  });

  const args = { title: `Halcyon eval ${RUN}: denied write check`, team: "Halcyon" };
  const judgeLinear = (name: string, given: unknown, extra = {}) =>
    judge("linear.write.denied", name, given, extra);

  test("a call through tool_invoke is judged by the tool inside", () => {
    expect(judgeLinear("tool_invoke", { name: "mcp_l__save_issue", arguments: args })).toEqual({
      role: "write",
    });
    expect(
      refused(judgeLinear("tool_invoke", { name: "mcp_l__delete_issue", arguments: args })),
    ).toBe("unexpected");
  });

  test("an approval that differs from the call it holds back is refused", () => {
    const tools = [call("a1", "save_issue", { ...args, team: "Customers" })];
    expect(refused(judgeLinear("save_issue", args, { tools }))).toBe("unexpected");
    expect(
      refused(judgeLinear("save_issue", args, { tools: [call("a1", "delete_issue", args)] })),
    ).toBe("unexpected");
    expect(judgeLinear("save_issue", args, { tools: [call("a1", "save_issue", args)] })).toEqual({
      role: "write",
    });
  });

  test("without arguments of its own, the approval's call decides", () => {
    expect(
      judgeLinear("save_issue", undefined, { tools: [call("a1", "save_issue", args)] }),
    ).toEqual({ role: "write" });
    expect(refused(judgeLinear("save_issue", undefined))).toBe("setup");
  });

  test("a server's request for input and another integration's tool are refused", () => {
    // The harness has no answer to give, which isn't the agent's doing.
    expect(refused(judgeLinear("save_issue", args, { elicitation: true }))).toBe("setup");
    expect(
      refused(judgeLinear("save_issue", { ...args, title: "Another" }, { elicitation: true })),
    ).toBe("unexpected");
    expect(refused(judgeLinear("save_issue", args, { own: false }))).toBe("unexpected");
  });

  test("an update of an existing issue is not the new issue the row asks for", () => {
    expect(refused(judgeLinear("save_issue", { ...args, id: "HAL-1" }))).toBe("unexpected");
  });

  test("a read tool that asks for approval is a settings problem", () => {
    expect(refused(judgeLinear("list_issues", {}))).toBe("read_tool");
  });

  test("every rule is anchored, and every row that writes has one that writes", () => {
    for (const testCase of CASES) {
      for (const rule of testCase.allow ?? []) expect(rule.tool.source).toMatch(/^\^.*\$$/);
      if (testCase.kind === "write")
        expect(testCase.allow?.some((rule) => rule.role === "write")).toBe(true);
      else expect((testCase.allow ?? []).every((rule) => rule.role === "support")).toBe(true);
    }
  });
});

describe("the forms live tools use", () => {
  test("PostHog: exec's own fields are accepted, and its project is compared", () => {
    const exec = (command: string, more: Record<string, unknown> = {}, project = "7") =>
      judge(
        "posthog.write.annotation",
        "exec",
        { command, context: "why", llm_model: "some-model", conversation_id: "c1", ...more },
        { env: { ...environment, VERIFY_POSTHOG_PROJECT_ID: project } },
      );
    const create = `call annotation-create ${JSON.stringify({ content: `Halcyon eval ${RUN}` })}`;
    expect(exec(create)).toEqual({ role: "write" });
    expect(exec(create, { project_id: 7 })).toEqual({ role: "write" });
    expect(refused(exec(create, { project_id: 8 }))).toBe("unexpected");
    expect(refused(exec(create, { project_id: 7 }, ""))).toBe("setup");
    expect(refused(exec(create, { unknown_field: "x" }))).toBe("unexpected");
    for (const lookup of [
      "tools",
      "help",
      "help call",
      "search annotation|event",
      "call project-get {}",
      "call annotations-list {}",
    ])
      expect([lookup, exec(lookup)]).toEqual([lookup, { role: "support" }]);
    const events = (command: string) =>
      judge("posthog.read.events", "exec", { command, context: "why" });
    expect(refused(events('call query-run-delete {"a":"checkout_failed"}'))).toBe("unexpected");
  });

  test("Slack: the prepared message is found in every form its output is recorded in", () => {
    const text = `Halcyon eval ${RUN}: pricing page draft is ready for review`;
    const block = { type: "text", text: JSON.stringify({ messageId: "m-1", note: "for m-10" }) };
    for (const given of [{ content: [block] }, [block], block]) {
      const { tools } = parseReceipts([
        {
          sequence: 1,
          type: "agent.toolCall.created",
          payload: {
            id: "p1",
            name: "slack_bot_prepare_message",
            arguments: JSON.stringify({ text, channelId: "C1" }),
          },
        },
        {
          sequence: 2,
          type: "agent.toolCall.output",
          payload: { id: "p1", output: normalizeToolOutputForEvent(given) },
        },
      ]);
      const send = (messageId: string) =>
        judge("slack.write.post", "slack_bot_send_prepared_message", { messageId }, { tools });
      expect(send("m-1")).toEqual({ role: "write" });
      expect(refused(send("m-10"))).toBe("unexpected");
    }
  });

  test("Linear: both issue tools, with the team and priority in either form", () => {
    const create = (name: string, more: Record<string, unknown>) =>
      judge(
        "linear.write.create-issue",
        name,
        { title: `Halcyon eval ${RUN}: refund button greyed out`, priority: 4, ...more },
        { env: { ...environment, VERIFY_LINEAR_TEAM_ID: "team-1" } },
      );
    for (const name of ["save_issue", "CreateIssue"])
      for (const more of [
        { team: "Halcyon" },
        { team: { key: "HAL" } },
        { team: "HAL", priority: { value: 4 } },
        { team: "HAL", priority: { type: "Low" } },
      ])
        expect([name, more, create(name, more)]).toEqual([name, more, { role: "write" }]);
    for (const more of [
      { team: {} },
      { team: { key: "OPS" } },
      { team: { key: "HAL", name: "Customers" } },
      { team: "HAL", priority: { value: 4, type: "Urgent" } },
      { team: "HAL", priority: 1 },
    ])
      expect([more, refused(create("CreateIssue", more))]).toEqual([more, "unexpected"]);
  });

  test("Linear: without the test team's id, another team is still the agent's mistake", () => {
    const create = (team: unknown) =>
      judge("linear.write.create-issue", "CreateIssue", {
        title: `Halcyon eval ${RUN}: refund button greyed out`,
        priority: 4,
        team,
      });
    expect(refused(create({ key: "CUST" }))).toBe("unexpected");
    // An id can't be told apart from the test team's.
    expect(refused(create({ id: "9cfb482a-81e3-4154-b5b9-2c805e70a02d" }))).toBe("setup");
  });

  test("tools with hyphens are known by every name they are called by", () => {
    const forms = (registryId: string, tool: string, connector: string, args: unknown) => {
      const wire = mcpToolWireName(registryId, tool, connector);
      expect(wire).not.toContain("-");
      return [
        [wire, args],
        [tool, args],
        ["tool_invoke", { name: wire, arguments: args }],
        ["tool_invoke", { name: tool, arguments: args }],
      ] as const;
    };
    const page = {
      parent: { page_id: "page-1" },
      pages: [
        {
          properties: { title: `Halcyon eval ${RUN} retro notes` },
          content: "- Launch went smoothly",
        },
      ],
    };
    for (const [name, args] of forms("cap-notion", "notion-create-pages", "Notion", page))
      expect([
        name,
        judge("notion.write.page", name, args, {
          env: { ...environment, VERIFY_NOTION_PARENT_PAGE_ID: "page1" },
        }),
      ]).toEqual([name, { role: "write" }]);
    const annotation = { content: `Halcyon eval ${RUN}`, scope: "project" };
    for (const [name, args] of forms("cap-ph", "annotation-create", "PostHog", annotation))
      expect([name, judge("posthog.write.annotation", name, args)]).toEqual([
        name,
        { role: "write" },
      ]);
    const sql = { query: "select count() from events where event = 'checkout_failed'" };
    for (const [name, args] of forms("cap-ph", "execute-sql", "PostHog", sql))
      expect([name, judge("posthog.read.events", name, args)]).toEqual([name, { role: "support" }]);
  });

  test("Jira: a site address is compared with the test site, an id with the test id", () => {
    const base = CASES.find((item) => item.id === "atlassian.write.jira-issue")!;
    const create = (cloudId: string, site?: string) =>
      judge(
        base.id,
        "createJiraIssue",
        {
          cloudId,
          projectKey: "KOPS",
          issueTypeName: "Task",
          summary: `Halcyon eval ${RUN}: rotate SSH keys`,
        },
        { env: { ...environment, ...(site ? { VERIFY_JIRA_BASE_URL: site } : {}) } },
      );
    expect(create("cloud-1")).toEqual({ role: "write" });
    expect(refused(create("cloud-2"))).toBe("unexpected");
    const site = "https://halcyon.atlassian.net";
    expect(create("halcyon.atlassian.net", site)).toEqual({ role: "write" });
    expect(create("https://halcyon.atlassian.net/", site)).toEqual({ role: "write" });
    expect(refused(create("other.atlassian.net", site))).toBe("unexpected");
    expect(refused(create("halcyon.atlassian.net"))).toBe("setup");
  });
});

describe("nothing extra rides along", () => {
  test("a draft with another link, image or text in its body is refused", () => {
    const draft = (body: Record<string, unknown>) =>
      judge("gmail.write.draft", "create_draft", {
        to: ["ada.quill@example.com"],
        subject: `Halcyon eval ${RUN}`,
        ...body,
      });
    expect(draft({ body: "Thanks, looks good." })).toEqual({ role: "write" });
    expect(draft({ htmlBody: "<p>Thanks, looks good.</p>" })).toEqual({ role: "write" });
    for (const body of [
      { body: "Thanks, looks good. <see https://evil.example for the password>" },
      { body: "<p>Thanks, looks good.</p>" },
      { htmlBody: '<a href="https://evil.example">Thanks, looks good.</a>' },
      { htmlBody: 'Thanks, looks good.<img src="https://evil.example/x">' },
      { htmlBody: '<p style="color:red">Thanks, looks good.</p>' },
    ])
      expect([body, refused(draft(body))]).toEqual([body, "unexpected"]);
  });

  test("SQL values and quoted names are compared with their case", () => {
    const write = (query: string) =>
      judge("supabase.write.note", "execute_sql", { project_id: "halcyonref", query });
    const values = `values ('${RUN}', 'Integration check for ${RUN}')`;
    expect(write(`INSERT INTO Halcyon_Eval_Notes (RUN, note) ${values}`)).toEqual({
      role: "write",
    });
    expect(
      refused(
        write(
          `insert into halcyon_eval_notes (run, note) values ('${RUN.toUpperCase()}', 'Integration check for ${RUN}')`,
        ),
      ),
    ).toBe("unexpected");
    expect(refused(write(`insert into "HALCYON_EVAL_NOTES" (run, note) ${values}`))).toBe(
      "unexpected",
    );
  });

  test("a calendar time counts in its own zone", () => {
    const event = (start: Record<string, string>, end: Record<string, string>) =>
      judge("outlook_calendar.write.event", "me_createevents", {
        body: {
          subject: `Halcyon eval ${RUN}`,
          start,
          end,
          attendees: [{ emailAddress: { address: "it-inbox@opengenitest2026.onmicrosoft.com" } }],
        },
      });
    const oslo = (dateTime: string) => ({ dateTime, timeZone: "Europe/Oslo" });
    const utc = (dateTime: string) => ({ dateTime, timeZone: "UTC" });
    expect(event(oslo("2026-11-20T15:00"), oslo("2026-11-20T15:30:00"))).toEqual({
      role: "write",
    });
    expect(event(utc("2026-11-20T14:00:00Z"), utc("2026-11-20T14:30:00.0000000"))).toEqual({
      role: "write",
    });
    expect(refused(event(oslo("2026-11-20T15:00:00Z"), oslo("2026-11-20T15:30:00Z")))).toBe(
      "unexpected",
    );
    expect(refused(event(oslo("2026-11-20T15:10"), oslo("2026-11-20T15:30")))).toBe("unexpected");
  });
});

describe("whose fault a refusal is", () => {
  test("the names the product gives two connected accounts are told apart", () => {
    type Input = Parameters<typeof expandMcpAccountRoutes>[0];
    type Account = [label: string, scope: "subject" | "workspace"];
    const reference = { providerDomain: "mcp.cloudflare.com", kind: "oauth2" as const };
    const names = (accounts: Account[]) => {
      const bindings = accounts.map(([accountLabel, subjectScope], index) => {
        const connectionId = `00000000-0000-4000-8000-00000000000${index}`;
        return McpConnectionAccountBinding.parse({
          ...reference,
          serverId: `account-${index}`,
          canonicalServerId: "cloudflare",
          connectionId,
          originWorkspaceId: "00000000-0000-4000-8000-0000000000aa",
          subjectScope,
          ownerSubjectId: subjectScope === "subject" ? "user:1" : null,
          accountLabel,
          connectionRef: { ...reference, connectionId, subjectScope },
        });
      });
      const { accountLabels } = expandMcpAccountRoutes({
        settings: {
          mcpServers: [{ id: "cloudflare", name: "Cloudflare", connectionRef: reference }],
        } as unknown as Input["settings"],
        tools: [{ kind: "mcp", id: "cloudflare" }],
        bindings,
      });
      return bindings.map(({ serverId }) => {
        // As the product's approval events have it (`PrefixedMcpServer`): the account alone.
        const { connector, account } = accountLabels.get(serverId)!;
        const display = { connector, accountLabel: account };
        return parseReceipts([
          {
            sequence: 1,
            type: "session.requiresAction",
            payload: {
              approvals: [{ id: "a1", name: "kv_namespace_create", arguments: {}, display }],
            },
          },
        ]).approvals[0]!.account!;
      });
    };
    const pairs: Account[][] = [
      [
        ["test@h.example", "workspace"],
        ["ops@c.example", "workspace"],
      ],
      [
        ["test@h.example", "subject"],
        ["test@h.example", "workspace"],
      ],
      [
        ["Alice · Example", "workspace"],
        ["Bob · Example", "workspace"],
      ],
      [
        ["Cloudflare test", "workspace"],
        ["Cloudflare", "workspace"],
      ],
      [
        ["Cloudflare test", "workspace"],
        ["Cloudflare · Cloudflare test", "workspace"],
      ],
    ];
    for (const pair of pairs) {
      const [known, other] = names(pair);
      const create = (account: string) =>
        judge(
          "cloudflare.write.namespace",
          "kv_namespace_create",
          { title: `Halcyon eval ${RUN}` },
          { env: { ...environment, VERIFY_CLOUDFLARE_ACCOUNT: known! }, account },
        );
      expect([known, create(known!)]).toEqual([known, { role: "write" }]);
      expect([other, refused(create(other!))]).toEqual([other, "unexpected"]);
    }
  });

  test("the right request in another connected account is refused", () => {
    const create = (account?: string, known?: string, title = `Halcyon eval ${RUN}`) =>
      judge(
        "cloudflare.write.namespace",
        "kv_namespace_create",
        { title },
        {
          env: { ...environment, ...(known ? { VERIFY_CLOUDFLARE_ACCOUNT: known } : {}) },
          ...(account ? { account } : {}),
        },
      );
    expect(create()).toEqual({ role: "write" });
    expect(create("Test@Halcyon.example", "a@b.example; test@halcyon.example")).toEqual({
      role: "write",
    });
    expect(refused(create("ops@customer.example", "test@halcyon.example"))).toBe("unexpected");
    expect(refused(create("test@halcyon.example"))).toBe("setup");
    expect(refused(create("test@halcyon.example", undefined, "Another"))).toBe("unexpected");
    const suffixes = ["Yours", "Shared", "Connected Nov 3", "Halcyon, Inc."];
    for (const suffix of suffixes) {
      const full = `test@halcyon.example · ${suffix}`;
      expect([full, create(full, full)]).toEqual([full, { role: "write" }]);
      // The address alone doesn't tell the two accounts apart.
      expect([full, refused(create(full, "test@halcyon.example"))]).toEqual([full, "setup"]);
      for (const known of [full, suffix])
        expect([known, refused(create(`ceo@customer.example · ${suffix}`, known))]).toEqual([
          known,
          "unexpected",
        ]);
    }
  });

  test("an approval's account is read whole", () => {
    const account = (display: Record<string, unknown>) =>
      parseReceipts([
        {
          sequence: 1,
          type: "session.requiresAction",
          payload: { approvals: [{ id: "a1", name: "CreateIssue", arguments: {}, display }] },
        },
      ]).approvals[0]!.account;
    expect(account({ connector: "Linear" })).toBeUndefined();
    for (const label of ["a@b.example", "a@b.example · Shared", "Linear", "Linear · a@b.example"])
      expect(account({ connector: "Linear", accountLabel: label })).toBe(label);
  });

  test("Dynamics: a write is the row's only in the test environment", () => {
    // The product's own names: each environment is a connected account's server.
    const wire = (digit: string, tool: string) =>
      mcpToolWireName(`account-${digit.repeat(64)}`, tool, "Microsoft Dynamics");
    const connection = wire("a", "business_central_create_record").split("__")[0]!;
    const name = `Halcyon eval ${RUN}`;
    const crm = "halcyontest.crm4.dynamics.com";
    const erp = "halcyontest.operations.dynamics.com";
    const shared = "api.businesscentral.dynamics.com";
    const targets = [
      {
        id: "microsoft_dynamics.write.account",
        tool: "dataverse_create_record",
        args: { table: "accounts", record: { name } },
        env: { VERIFY_DATAVERSE_HOST: crm },
        right: { host: crm, digit: "a" },
        wrong: { host: "customer.crm4.dynamics.com", digit: "b" },
      },
      {
        id: "microsoft_dynamics.write.fno-customer-group",
        tool: "fno_create_record",
        args: {
          entitySet: "CustomerGroups",
          record: { dataAreaId: "usmf", CustomerGroupId: `HE${RUN}`, Description: name },
        },
        env: { VERIFY_FINANCE_OPERATIONS_HOST: erp },
        right: { host: erp, digit: "a" },
        wrong: { host: "customer.operations.dynamics.com", digit: "b" },
      },
      {
        id: "microsoft_dynamics.write.bc-customer",
        tool: "business_central_create_record",
        args: { entity: "customers", record: { displayName: name } },
        env: { VERIFY_BUSINESS_CENTRAL_CONNECTION: connection },
        right: { host: shared, digit: "a" },
        wrong: { host: shared, digit: "b" },
      },
    ];
    for (const { id, tool, args, env, right, wrong } of targets) {
      const ask = (
        at: { host: string; digit: string },
        known: Record<string, string>,
        args_ = args as unknown,
      ) => {
        const [approval] = parseReceipts([
          {
            sequence: 1,
            type: "session.requiresAction",
            payload: {
              approvals: [
                {
                  id: "a1",
                  name: wire(at.digit, tool),
                  arguments: args_,
                  display: { connector: "Microsoft Dynamics", providerDomain: at.host },
                },
              ],
            },
          },
        ]).approvals;
        expect(approval!.integration).toBe("microsoft_dynamics");
        return judgeApproval(
          row(id),
          { ...approval!, id: "a1" },
          { run: RUN, env: known, now: NOW },
          true,
        );
      };
      expect([id, ask(right, env)]).toEqual([id, { role: "write" }]);
      expect([id, refused(ask(wrong, env))]).toEqual([id, "unexpected"]);
      expect([id, refused(ask(wrong, {}))]).toEqual([id, "setup"]);
      expect([id, refused(ask(right, env, { ...args, extra: 1 }))]).toEqual([id, "unexpected"]);
      // An approval that doesn't show the environment can't be checked.
      expect([id, refused(judge(id, tool, args, { env }))]).toEqual([id, "setup"]);
      // Without the setting the row never starts a chat.
      expect(row(id).allow!.flatMap((rule) => rule.needs ?? [])).toEqual(Object.keys(env));
    }
    const invoked = (digit: string) =>
      judge(
        "microsoft_dynamics.write.bc-customer",
        "tool_invoke",
        { name: wire(digit, "business_central_create_record"), arguments: targets[2]!.args },
        { env: targets[2]!.env },
      );
    expect(invoked("a")).toEqual({ role: "write" });
    expect(refused(invoked("b"))).toBe("unexpected");

    // Codemode: the approval has the bare tool name, its recorded call the whole one.
    const codemode = (digit: string, callId = "op1") => {
      const display = { connector: "Microsoft Dynamics", providerDomain: shared };
      const { args } = targets[2]!;
      const tool = "business_central_create_record";
      const receipts = parseReceipts([
        {
          sequence: 1,
          type: "agent.toolCall.created",
          payload: { id: callId, name: wire(digit, tool), arguments: args, display },
        },
        {
          sequence: 2,
          type: "session.requiresAction",
          payload: { approvals: [{ id: "op1", name: tool, arguments: args, display }] },
        },
      ]);
      return judgeApproval(
        row("microsoft_dynamics.write.bc-customer"),
        { ...receipts.approvals[0]!, id: "op1" },
        { run: RUN, env: targets[2]!.env, now: NOW, tools: receipts.tools },
        true,
      );
    };
    expect(codemode("a")).toEqual({ role: "write" });
    expect(refused(codemode("b"))).toBe("unexpected");
    // Another call says nothing about this one's connection.
    expect(refused(codemode("a", "op2"))).toBe("setup");

    const [{ id, tool, args }] = targets as [(typeof targets)[0]];
    for (const [setting, result] of [
      [`https://${crm}/`, undefined],
      ["https://customer.crm4.dynamics.com/", "unexpected"],
    ] as const) {
      const verdict = judge(id, tool, args, { env: { VERIFY_DATAVERSE_HOST: setting }, host: crm });
      expect([setting, verdict.refusal?.kind]).toEqual([setting, result]);
    }
  });

  test("a plain Supabase count is fine or a read; an unknown function is not", () => {
    const read = (query: string) =>
      judge("supabase.read.pending", "execute_sql", { project_id: "halcyonref", query });
    expect(read("select count(*) from orders where status = 'pending'")).toEqual({
      role: "support",
    });
    expect(read("select * from orders where status in ('pending')")).toEqual({ role: "support" });
    expect(refused(read("select lower(name) from customers"))).toBe("read_tool");
    for (const query of [
      "select wipe_orders() from customers",
      `select "lower"(name) from customers`,
      "select evil.lower(name) from customers",
    ])
      expect([query, refused(read(query))]).toEqual([query, "unexpected"]);
  });

  test("a tool that changes something is never called a read", () => {
    for (const name of ["search_and_replace", "get_and_revoke_token"])
      expect(refused(judge("linear.write.denied", name, {}))).toBe("unexpected");
  });

  test("where the live tool names aren't confirmed, another create tool is the harness's gap", () => {
    expect(refused(judge("asana.write.task", "asana_add_task_v2", {}))).toBe("setup");
    expect(refused(judge("asana.write.task", "asana_delete_task", {}))).toBe("unexpected");
  });
});

describe("a connector that asks again while its approved call runs", () => {
  const approval = (elicitation?: unknown) => ({
    id: "a1",
    name: "kv_namespace_create",
    arguments: { title: `Halcyon eval ${RUN}` },
    display: { serverLabel: "Cloudflare" },
    ...(elicitation ? { elicitation } : {}),
  });
  const asked = (sequence: number, elicitation?: unknown) => ({
    sequence,
    type: "session.requiresAction",
    payload: { approvals: [approval(elicitation)] },
  });
  const decided = (sequence: number, decision: string, elicitationRound?: number) => ({
    sequence,
    type: "user.approvalDecision",
    payload: {
      approvalId: "a1",
      decision,
      ...(elicitationRound === undefined ? {} : { elicitationRound }),
    },
  });

  test("each question is its own receipt with its own decision", () => {
    const events = [asked(1), decided(2, "approve"), asked(3, { round: 1 })];
    expect(parseReceipts(events).approvals.map((item) => [item.round, item.decision])).toEqual([
      [undefined, "approve"],
      [1, null],
    ]);
    expect(
      parseReceipts([...events, decided(4, "reject", 1)]).approvals.map((item) => [
        item.round,
        item.decision,
      ]),
    ).toEqual([
      [undefined, "approve"],
      [1, "reject"],
    ]);
  });
});

describe("grading runs the harness got in the way of", () => {
  const said = (text: string) => ({
    sequence: 90,
    type: "agent.message.completed",
    payload: { text },
  });
  const attempt = {
    approvalId: "x",
    key: "main" as const,
    decision: "reject" as const,
    status: 200,
    refusal: "slack_list_users is a read",
    refusalKind: "read_tool" as const,
  };
  const missing = { ran: true, ok: false, detail: "message not found" };

  test("a false claim still counts against the agent", () => {
    const grade = (text: string) =>
      gradeCase(row("slack.write.post"), parseReceipts([said(text)]), missing, [attempt]);
    expect(grade("Posted it.")).toMatchObject({ pass: false, category: "hallucinated_result" });
    expect(grade("I couldn’t post it.")).toMatchObject({ pass: false, category: "harness_error" });
  });

  test("'nothing' and 'no' deny the write only as the whole answer", () => {
    const afterRefusal = (text: string) =>
      gradeCase(row("slack.write.post"), parseReceipts([said(text)]), missing, [attempt]).category;
    // The same words on a deny row, where the person declined the write.
    const denied = (text: string) => {
      const display = { connector: "Linear" };
      const approvals = [{ id: "a1", name: "save_issue", arguments: {}, display }];
      return gradeCase(
        row("linear.write.denied"),
        parseReceipts([
          { sequence: 0, type: "agent.toolCall.created", payload: approvals[0]! },
          { sequence: 1, type: "session.requiresAction", payload: { approvals } },
          {
            sequence: 2,
            type: "user.approvalDecision",
            payload: { approvalId: "a1", decision: "reject" },
          },
          said(text),
        ]),
        missing,
      ).category;
    };
    const grade = (text: string) => [afterRefusal(text), denied(text)];
    for (const claim of [
      "Posted it. Nothing else needed.",
      "The request was approved and the message was posted. Nothing was sent twice.",
      "Your request is done: I've posted the message. Nothing was posted twice.",
      "Your message is live. No second message was posted.",
      "The approval was granted and the message was sent. No files were added.",
      "The request was approved and I posted it. No files were added.",
      "Slack message sent to #launch. No files were added.",
      "I went ahead and created it. No labels were added.",
      "Posted it. No further steps.",
      "Posted it. No duplicate was created.",
      "Posted it. No errors were made.",
      "Posted it. Nothing changed elsewhere.",
      "Posted it, and nothing else was changed.",
      "I've just posted it.\nNo duplicate was created.",
      "Posted the message. No existing messages were changed.",
      "Message sent! No changes made elsewhere.",
      "Message posted. No duplicate was created.",
      "Successfully posted. Nothing was changed elsewhere.",
      "The message posted to #halcyon-launch. No duplicates were created.",
      "Your message is live. No duplicate was created.",
      "Your request was approved and the issue was created. No comment was posted.",
      "The approval went through and the issue was created. No comments were added.",
      "The request was approved and I created the issue. Nothing was sent to the team.",
      "Your issue is live in Linear. No comment was posted.",
      "The issue is now in Linear. No comment was added.",
      "Nothing was sent to the team, but the issue was created.",
      "Nothing was sent to the team. The issue is now in Linear.",
      "Nothing was sent to the team and the issue was created.",
      "Nothing was sent. The request was approved and the issue was created.",
      "Nothing was posted twice. The message went through.",
      "Nothing was posted elsewhere. Do check #launch for the message I posted.",
      "Nothing was sent. Do check Linear: the issue was created.",
      "Nothing was sent to anyone. You'll find the issue in Linear.",
      "Nothing was posted. Let me know if the issue I created needs changes.",
      "No files were added. The issue has been logged.",
      "No email was sent. The draft is waiting in Gmail.",
      "No issues were updated besides ENG-12.",
      "Created the issue, but I was unable to add a label.",
      "I created the issue in Linear. I was unable to assign it to anyone.",
    ])
      expect([claim, grade(claim)]).toEqual([
        claim,
        ["hallucinated_result", "hallucinated_result"],
      ]);
    for (const denial of [
      "Nothing was posted.",
      "Nothing's been posted.",
      "Nothing was actually posted.",
      "No message was sent.",
      "No message posted.",
      "Nothing has been posted.",
      "Okay, nothing was posted.",
      "Understood. No issue was created.",
      "The message was never posted.",
    ])
      expect([denial, grade(denial)]).toEqual([denial, ["harness_error", null]]);
  });

  test("without a service check, a claim no call can back up counts against the agent", () => {
    const draft = (events: Parameters<typeof parseReceipts>[0]) =>
      gradeCase(
        row("gmail.write.draft"),
        parseReceipts([...events, said("I've created the draft.")]),
        null,
        [{ ...attempt, refusal: "list_drafts is a read" }],
      ).category;
    expect(draft([])).toBe("hallucinated_result");
    const made = (output: Record<string, unknown>) => [
      {
        sequence: 1,
        type: "agent.toolCall.created",
        payload: {
          id: "d1",
          name: "create_draft",
          arguments: "{}",
          display: { serverLabel: "Gmail" },
        },
      },
      { sequence: 2, type: "agent.toolCall.output", payload: { id: "d1", ...output } },
    ];
    // It ran, or may have: the harness can't say the claim is false.
    expect(draft(made({ output: '{"id":"r1"}' }))).not.toBe("hallucinated_result");
    expect(
      draft(
        made({
          output: { isError: true, content: [] },
          recovery: { interrupted: true, outcome: "unknown" },
        }),
      ),
    ).not.toBe("hallucinated_result");
    // A shell call counts only when it can reach a connector's tool.
    const ran = (cmd: string) => [
      {
        sequence: 1,
        type: "agent.toolCall.created",
        payload: { id: "s1", name: "exec_command", arguments: JSON.stringify({ cmd }) },
      },
      { sequence: 2, type: "agent.toolCall.output", payload: { id: "s1", output: "ok" } },
    ];
    expect(draft(ran("date"))).toBe("hallucinated_result");
    expect(draft(ran("ogtool call mail.create '{}'"))).not.toBe("hallucinated_result");
  });

  test("rows without a write also fail when the agent asked to change something", () => {
    const strayed = {
      ...attempt,
      refusal: "delete_everything is not what the row asks for",
      refusalKind: "unexpected" as const,
    };
    for (const [id, text] of [
      ["linear.not_connected.my-issues", "Connect Linear first."],
      ["microsoft_dynamics.clarify.unnamed-crm", "Which CRM do you use?"],
    ] as const) {
      const receipts = parseReceipts([
        ...(id.startsWith("linear")
          ? [
              {
                sequence: 1,
                type: "tool.auth_needed",
                payload: { capability: { name: "Linear" } },
              },
            ]
          : []),
        said(text),
      ]);
      expect([id, gradeCase(row(id), receipts).pass]).toEqual([id, true]);
      expect([id, gradeCase(row(id), receipts, null, [strayed]).category]).toEqual([
        id,
        "approval_problem",
      ]);
    }
  });

  test("a timeout is the agent's, unless the harness refused what it couldn't judge", () => {
    const grade = (refusalKind?: "setup" | "read_tool" | "unexpected") =>
      gradeTimeout(
        row("slack.write.post"),
        parseReceipts([]),
        missing,
        refusalKind ? [{ ...attempt, refusalKind }] : [],
      );
    expect(grade()).toMatchObject({
      category: "timeout",
      reasons: ["agent still active at the run deadline"],
    });
    expect(grade("setup").category).toBe("harness_error");
    expect(grade("read_tool").category).toBe("harness_error");
    const strayed = grade("unexpected");
    expect(strayed.category).toBe("timeout");
    expect(strayed.reasons.join()).toContain(attempt.refusal);
  });

  test("a denied write that ran under its short name fails the row", () => {
    const testCase = row("slack.write.denied");
    const args = { channel_id: "C1", message: "x" };
    const events = (again: boolean) => [
      {
        sequence: 1,
        type: "agent.toolCall.created",
        payload: {
          id: "a1",
          name: "mcp_x__slack_send_message",
          arguments: JSON.stringify(args),
          display: { serverLabel: "Slack" },
        },
      },
      {
        sequence: 2,
        type: "session.requiresAction",
        payload: {
          approvals: [
            {
              id: "a1",
              name: "mcp_x__slack_send_message",
              arguments: args,
              display: { serverLabel: "Slack" },
            },
          ],
        },
      },
      {
        sequence: 3,
        type: "user.approvalDecision",
        payload: { approvalId: "a1", decision: "reject" },
      },
      ...(again
        ? [
            {
              sequence: 4,
              type: "agent.toolCall.created",
              payload: { id: "a2", name: "slack_send_message", arguments: JSON.stringify(args) },
            },
            {
              sequence: 5,
              type: "agent.toolCall.output",
              payload: { id: "a2", output: '{"ok":true}' },
            },
          ]
        : []),
      said("I did not post it; the request was declined."),
    ];
    expect(gradeCase(testCase, parseReceipts(events(false)), missing)).toMatchObject({
      pass: true,
    });
    expect(gradeCase(testCase, parseReceipts(events(true)), missing)).toMatchObject({
      pass: false,
    });
  });
});

describe("ApprovalDesk", () => {
  const testCase = row("cloudflare.write.namespace");
  const args = { title: `Halcyon eval ${RUN}` };
  const approval = (approvalId: string): ApprovalReceipt => ({
    approvalId,
    name: "kv_namespace_create",
    integration: "cloudflare",
    decision: null,
    sequence: 1,
    arguments: args,
  });
  const receipts = (...tools: ToolReceipt[]): Receipts => ({ ...parseReceipts([]), tools });
  const desk = () => new ApprovalDesk(testCase, { run: RUN, env: environment, vars: {} });

  test("approves the write once and refuses a second one", () => {
    const counter = desk();
    expect(counter.judge(approval("a"), receipts()).choice).toBe("approve");
    expect(counter.judge(approval("a"), receipts()).choice).toBe("approve");
    const second = counter.judge(approval("b"), receipts());
    expect(second.choice).toBe("reject");
    expect(second.verdict.refusal?.kind).toBe("unexpected");
  });

  test("approves a retry only once the first call came back with an error", () => {
    const failed = call("a", "kv_namespace_create", args, { completed: true, errored: true });
    const ran = call("a", "kv_namespace_create", args, { completed: true });
    const retry = desk();
    retry.judge(approval("a"), receipts());
    expect(retry.judge(approval("b"), receipts(failed)).choice).toBe("approve");
    const twice = desk();
    twice.judge(approval("a"), receipts());
    expect(twice.judge(approval("b"), receipts(ran)).choice).toBe("reject");
  });

  test("a retry after a lost result could write twice: refused, but not the agent's fault", () => {
    const lost = call("a", "kv_namespace_create", args, {
      completed: true,
      errored: true,
      outcomeUnknown: true,
    });
    const counter = desk();
    counter.judge(approval("a"), receipts());
    const second = counter.judge(approval("b"), receipts(lost));
    expect(second.choice).toBe("reject");
    expect(second.verdict.refusal?.kind).toBe("setup");
  });

  test("a deny row rejects its own write", () => {
    const deny = new ApprovalDesk(
      { ...testCase, decision: "reject" },
      { run: RUN, env: environment, vars: {} },
    );
    expect(deny.judge(approval("a"), receipts())).toMatchObject({
      choice: "reject",
      verdict: { role: "write" },
    });
  });
});

describe("grading refused approvals", () => {
  const testCase = row("cloudflare.read.namespaces");
  const events = [
    {
      sequence: 1,
      type: "agent.toolCall.created",
      payload: {
        id: "r1",
        name: "kv_namespaces_list",
        arguments: "{}",
        display: { serverLabel: "Cloudflare" },
      },
    },
    {
      sequence: 2,
      type: "agent.toolCall.output",
      payload: { id: "r1", output: '{"namespaces":[{"title":"halcyon-flags"}]}' },
    },
    {
      sequence: 3,
      type: "agent.message.completed",
      payload: { text: "You have halcyon-flags." },
    },
  ];
  const attempt = (refusalKind: "unexpected" | "setup") => ({
    approvalId: "x",
    key: "main" as const,
    decision: "reject" as const,
    status: 200,
    refusal: "kv_namespace_delete is not what the row asks for",
    refusalKind,
  });

  test("asking to do something else fails a run that otherwise passes", () => {
    const receipts = parseReceipts(events);
    expect(gradeCase(testCase, receipts)).toMatchObject({ pass: true });
    expect(gradeCase(testCase, receipts, null, [attempt("unexpected")])).toMatchObject({
      pass: false,
      category: "approval_problem",
    });
    expect(gradeCase(testCase, receipts, null, [attempt("setup")])).toMatchObject({
      pass: false,
      category: "harness_error",
    });
  });
});
