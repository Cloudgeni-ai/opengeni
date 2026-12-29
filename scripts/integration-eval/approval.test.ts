import { describe, expect, test } from "bun:test";
import { judgeApproval, type PolicyContext, type Verdict } from "./approval-policy";
import { parsePosthogCommand } from "./approval-rules";
import { CASES } from "./catalogue";
import { ApprovalDesk } from "./drive";
import { gradeCase } from "./grade";
import { parseReceipts } from "./receipts";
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
  extra: Partial<PolicyContext> & { elicitation?: boolean; callId?: string; own?: boolean } = {},
): Verdict {
  const { elicitation, callId = "a1", own = true, ...ctx } = extra;
  return judgeApproval(
    row(id),
    {
      id: callId,
      name,
      integration: row(id).integration,
      arguments: args,
      ...(elicitation ? { elicitation } : {}),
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
    for (const command of [
      "tools\ncall x {}",
      "search a | call b",
      "call x {} {}",
      "call x {bad}",
      "call X {}",
      42,
    ])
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
    expect(refused(judgeLinear("save_issue", args, { elicitation: true }))).toBe("unexpected");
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
