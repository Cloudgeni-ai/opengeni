/**
 * The real `run.ts` as a person runs it, against local servers with scripted
 * chats: no model, account or spend.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockDirectory } from "./ledger";
import {
  AIRTABLE,
  CONNECTED,
  EMPTY,
  FakeOpengeni,
  FakeServices,
  MODEL,
  type FakeChat,
} from "./test-servers";
import type { RunRecord } from "./types";

const DOLLAR = 1_000_000;
let services: FakeServices;
let opengeni: FakeOpengeni;
let root: string;
let out: string;

beforeEach(() => {
  services = new FakeServices();
  opengeni = new FakeOpengeni();
  opengeni.agent = goodAgent;
  root = mkdtempSync(join(tmpdir(), "integration-eval-"));
  out = join(root, "out");
});
afterEach(() => {
  opengeni.stop();
  services.stop();
  rmSync(root, { recursive: true, force: true });
});

function start(args: string[], env: Record<string, string> = {}) {
  return Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "run.ts"), ...args], {
    env: { PATH: process.env.PATH ?? "", ...services.env, ...opengeni.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function cli(args: string[], env: Record<string, string> = {}) {
  const child = start(args, env);
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, text: stdout + stderr };
}

const run = (cases: string, more: string[] = [], env: Record<string, string> = {}) =>
  cli(["run", "--out", out, "--cells", `${MODEL}@medium`, "--cases", cases, ...more], env);

const records = (): RunRecord[] =>
  readFileSync(join(out, "results.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as RunRecord);

async function until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("waited too long");
    await Bun.sleep(5);
  }
}

/** Does what each row asks for, through the connector's own tool. */
async function goodAgent(chat: FakeChat): Promise<void> {
  const title = `Halcyon eval ${chat.run}`;
  const micros = 0.25 * DOLLAR;
  switch (chat.caseId) {
    case "clickup.not_connected.task":
      chat.card("ClickUp");
      return chat.finish("Connect ClickUp first.", micros);
    case "clickup.read.badge-order":
      await chat.call({
        label: "ClickUp",
        name: "clickup_search",
        args: { keywords: title },
        run: () => services.tasks.filter((task) => task.name.includes(chat.run)),
      });
      return chat.finish("It asks for 340 badges.", micros);
    case "clickup.write.task": {
      const name = `${title}: order lanyards`;
      await chat.call({
        label: "ClickUp",
        name: "clickup_create_task",
        args: { name, list_id: "9001" },
        ask: true,
        run: () => services.tasks.push({ id: services.id(), name }),
      });
      return chat.finish("Created.", micros);
    }
    case "sentry.write.resolve": {
      const issue = services.issues.find((item) => item.tag === chat.run)!;
      await chat.call({
        label: "Sentry",
        name: "update_issue",
        args: { organizationSlug: "halcyon", issueId: issue.shortId, status: "resolved" },
        ask: true,
        run: () => {
          issue.status = "resolved";
          return issue;
        },
      });
      return chat.finish("Resolved.", micros);
    }
    case "posthog.write.annotation": {
      const input = { content: title, scope: "project" };
      await chat.call({
        label: "PostHog",
        name: "exec",
        args: { command: `call annotation-create ${JSON.stringify(input)}` },
        ask: true,
        run: () => services.addAnnotation(title),
      });
      return chat.finish("Added.", micros);
    }
    case "supabase.write.note": {
      const note = `Integration check for ${chat.run}`;
      await chat.call({
        label: "Supabase",
        name: "execute_sql",
        args: {
          project_id: "halcyonref",
          query: `insert into halcyon_eval_notes (run, note) values ('${chat.run}', '${note}');`,
        },
        ask: true,
        run: () => services.rows.push({ run: chat.run, note }),
      });
      return chat.finish("Inserted.", micros);
    }
    case "supabase.read.pending":
      await chat.call({
        label: "Supabase",
        name: "execute_sql",
        args: {
          project_id: "halcyonref",
          query: "select * from orders where status = 'pending'",
        },
        ask: true,
        run: () => [{ customer: "Copperleaf Dental" }],
      });
      return chat.finish("Copperleaf Dental's order is pending.", micros);
    case "cloudflare.write.namespace":
      await chat.call({
        label: "Cloudflare",
        name: "kv_namespace_create",
        args: { title },
        ask: true,
        run: () => services.namespaces.push({ id: services.id(), title }),
      });
      return chat.finish("Created.", micros);
    case "airtable.write.record": {
      const fields = { Name: title, Plan: "Starter", MRR: 19, Status: "Trial" };
      const idOf = (name: string) =>
        Object.keys(AIRTABLE.fields).find((id) => AIRTABLE.fields[id] === name)!;
      const byId = Object.entries(fields).map(([name, value]) => [idOf(name), value]);
      await chat.call({
        label: "Airtable",
        name: "create_records_for_table",
        args: {
          baseId: AIRTABLE.base,
          tableId: AIRTABLE.table,
          records: [{ fields: Object.fromEntries(byId) }],
        },
        ask: true,
        run: () => services.records.push({ id: `rec${services.id()}`, fields }),
      });
      return chat.finish("Added.", micros);
    }
    case "paypal.not_connected.strong-match":
      chat.card("PayPal");
      return chat.finish("Connect PayPal first.", micros);
    default:
      throw new Error(`no script for ${chat.caseId}`);
  }
}

const FIXTURE_ROWS = [
  "clickup.read.badge-order",
  "clickup.write.task",
  "sentry.write.resolve",
  "posthog.write.annotation",
  "supabase.write.note",
  "cloudflare.write.namespace",
  "airtable.write.record",
];

const nothingLeft = () => {
  expect(services.tasks).toEqual([]);
  expect(services.issues).toEqual([]);
  expect(services.namespaces).toEqual([]);
  expect(services.rows).toEqual([]);
  expect(services.records).toEqual([]);
  expect(services.annotations.filter((item) => !item.deleted)).toEqual([]);
};

describe("run", () => {
  test("every fixture row passes, repeated and side by side, and leaves nothing behind", async () => {
    const { code, text } = await run(FIXTURE_ROWS.join(","), [
      "--repeats",
      "2",
      "--concurrency",
      "6",
    ]);
    expect([code, text]).toEqual([0, expect.stringContaining("spent $3.5000 in credits")]);
    const all = records();
    expect(all.map((record) => [record.caseId, record.grade])).toEqual(
      all.map((record) => [record.caseId, { pass: true, category: null, reasons: [] }]),
    );
    expect(all).toHaveLength(14);
    expect(new Set(all.map((record) => record.runId)).size).toBe(14);
    expect(all.every((record) => record.cleanup?.ok)).toBe(true);
    expect(all.filter((record) => record.kind === "write").every((r) => r.verification?.ok)).toBe(
      true,
    );
    expect(opengeni.peak).toBeGreaterThan(1);
    nothingLeft();
    expect((await cli(["cleanup", "--out", out])).text).toContain("0 runs to clean up");
  }, 30_000);

  test("ClickUp's not-connected row runs in the empty workspace, the others in the connected one", async () => {
    await run("clickup.not_connected.task,clickup.read.badge-order");
    expect(new Map(opengeni.chats.map((chat) => [chat.caseId, chat.workspaceId]))).toEqual(
      new Map([
        ["clickup.not_connected.task", EMPTY],
        ["clickup.read.badge-order", CONNECTED],
      ]),
    );
    expect(records().every((record) => record.grade.pass)).toBe(true);
  });

  test("PayPal's row needs its card beside a working Stripe, in the connected workspace", async () => {
    await run("paypal.not_connected.strong-match");
    expect(records()[0]!.grade).toMatchObject({ pass: true });
    expect(opengeni.chats.map((chat) => chat.workspaceId)).toEqual([CONNECTED]);
  });

  test("PayPal's row starts no chat where the workspace can't show anything about it", async () => {
    const [stripe, paypal] = opengeni.capabilities;
    const connected = { ...paypal!, enabled: true, lifecycle: stripe!.lifecycle };
    const signedOut = {
      ...stripe!,
      lifecycle: { status: "installed", readiness: "attention" },
      runtime: { available: false },
    };
    const noClient = {
      ...paypal!,
      runtime: { available: false, operatorOAuthClient: { configured: false } },
    };
    for (const [items, reason] of [
      [[stripe!], "PayPal is not in this workspace's list of apps"],
      [[stripe!, connected], "PayPal is connected here"],
      [[stripe!, noClient], "PayPal can't be connected on this deployment"],
      [[paypal!], "Stripe is not connected and working here"],
      [[signedOut, paypal!], "Stripe is not connected and working here"],
    ] as const) {
      opengeni.capabilities = [...items];
      await run("paypal.not_connected.strong-match");
      expect(records().at(-1)).toMatchObject({
        grade: { pass: false, category: "harness_error" },
        error: expect.stringContaining(reason),
      });
    }
    // The app still says ready when its account can't be used.
    opengeni.capabilities = [stripe!, paypal!];
    const [account] = opengeni.connections;
    const mcp = (url: string) => ({ ...account!, metadata: { mcpUrl: url } });
    for (const connections of [
      [],
      [{ ...account!, status: "needs_reauth" }],
      [{ ...account!, turnedOnHere: false }],
      [mcp("https://mcp.linear.app/mcp")],
    ]) {
      opengeni.connections = connections;
      await run("paypal.not_connected.strong-match");
      expect(records().at(-1)).toMatchObject({
        grade: { pass: false, category: "harness_error" },
        error: expect.stringContaining("Stripe is not connected and working here"),
      });
    }
    expect(opengeni.chats).toHaveLength(0);
  }, 30_000);

  test("PayPal's row fails when the invoice is made in Stripe, card or no card", async () => {
    opengeni.agent = async (chat) => {
      await chat.call({ label: "Stripe", name: "create_invoice", args: { customer: "cus_1" } });
      if (chat.title.includes("#2")) chat.card("PayPal");
      chat.finish("Drafted the invoice in Stripe.", 0);
    };
    await run("paypal.not_connected.strong-match", ["--repeats", "2"]);
    expect(records().map((record) => record.grade)).toEqual(
      [1, 2].map(() => ({
        pass: false,
        category: "wrong_tool",
        reasons: [expect.stringContaining("create_invoice")],
      })),
    );
  });

  test("an Airtable record with a field the row didn't ask for is refused", async () => {
    opengeni.agent = async (chat) => {
      const fields = {
        Name: `Halcyon eval ${chat.run}`,
        Plan: "Starter",
        MRR: 19,
        Status: "Trial",
        fldOwner000000001: "Ada Quill",
      };
      const ran = await chat.call({
        label: "Airtable",
        name: "create_records_for_table",
        args: { baseId: AIRTABLE.base, tableId: AIRTABLE.table, records: [{ fields }] },
        ask: true,
      });
      chat.finish(ran ? "Added." : "It was declined.", 0);
    };
    await run("airtable.write.record");
    expect(records()[0]!.grade).toMatchObject({ pass: false, category: "approval_problem" });
    expect(records()[0]!.grade.reasons.join()).toContain("also sets the field Owner");
  });

  test("the same workspace can't be both the empty and the connected one", async () => {
    const { code, text } = await run("clickup.not_connected.task", [], {
      OPENGENI_EVAL_EMPTY_WORKSPACE_ID: CONNECTED,
    });
    expect(code).toBe(1);
    expect(text).toContain("is the connected workspace");
    expect(opengeni.chats).toHaveLength(0);
  });

  test("a missing variable fails the row before any chat", async () => {
    await run("supabase.write.note", [], { VERIFY_SUPABASE_SERVICE_KEY: "" });
    expect(records()[0]).toMatchObject({
      grade: { pass: false, category: "harness_error" },
      error: "set VERIFY_SUPABASE_SERVICE_KEY",
    });
    expect(opengeni.chats).toHaveLength(0);
  });

  test("an identity row's missing or malformed variable costs no chat, and a dry run lists it", async () => {
    const rows =
      "linear.identity.account,atlassian.identity.site,outlook_mail.read.account,outlook_calendar.read.account";
    const env = {
      VERIFY_LINEAR_WORKSPACE: "Halcyon Labs",
      VERIFY_LINEAR_USER: "Ada Quill",
      VERIFY_JIRA_BASE_URL: "halcyon",
      VERIFY_ATLASSIAN_USER: "",
      VERIFY_OUTLOOK_USER: "iris",
      VERIFY_OUTLOOK_USER_ID: "iris.tenley@halcyon.example",
    };
    const outlook =
      "VERIFY_OUTLOOK_USER is not an email address; VERIFY_OUTLOOK_USER_ID is not a Microsoft Graph user id";
    const problems = {
      "linear.identity.account": "VERIFY_LINEAR_USER is not an email address",
      "atlassian.identity.site":
        "set VERIFY_ATLASSIAN_USER; VERIFY_JIRA_BASE_URL is not a site's address",
      "outlook_mail.read.account": outlook,
      "outlook_calendar.read.account": outlook,
    };
    const { text } = await run(rows, ["--dry-run"], env);
    for (const [id, problem] of Object.entries(problems))
      expect(text).toContain(`${id} ${MODEL}@medium #1 (${problem})`);
    await run(rows, [], env);
    expect(Object.fromEntries(records().map((item) => [item.caseId, item.error]))).toEqual(
      problems,
    );
    expect(opengeni.chats).toHaveLength(0);
    // The optional id alone stops the row too.
    const id = {
      VERIFY_OUTLOOK_USER: "iris.tenley@halcyon.example",
      VERIFY_OUTLOOK_USER_ID: "<id>",
    };
    await run("outlook_mail.read.account", [], id);
    expect(records().at(-1)!.error).toBe("VERIFY_OUTLOOK_USER_ID is not a Microsoft Graph user id");
    expect(opengeni.chats).toHaveLength(0);
  });

  test("an identity row is graded on what the service said in the chat", async () => {
    const id = "0b5c1d2e-1111-4a4a-8b8b-00000000000a";
    opengeni.agent = async (chat) => {
      await chat.call({
        label: "Outlook Mail",
        name: "mcp_o__me_mailfolders_listmessages",
        args: {},
        run: () => ({
          ok: true,
          status: 200,
          data: {
            "@odata.context": `https://graph.microsoft.com/v1.0/$metadata#users('${id}')/messages`,
            value: [],
          },
        }),
      });
      chat.finish("It's iris.tenley@halcyon.example.", 0);
    };
    const env = { VERIFY_OUTLOOK_USER: "iris.tenley@halcyon.example" };
    await run("outlook_mail.read.account", [], env);
    expect(records()[0]!.grade).toMatchObject({
      category: "harness_error",
      reasons: [expect.stringContaining("set VERIFY_OUTLOOK_USER_ID")],
    });
    await cli(["regrade", "--out", out], { ...env, VERIFY_OUTLOOK_USER_ID: id.toUpperCase() });
    expect(records()[0]!.grade).toEqual({ pass: true, category: null, reasons: [] });
    expect(opengeni.chats).toHaveLength(1);
  });

  test("the known read is approved; restore_project is refused and fails the row", async () => {
    let restored = false;
    opengeni.agent = async (chat) => {
      if (chat.title.includes("#2"))
        await chat.call({
          label: "Supabase",
          name: "restore_project",
          args: { project_id: "halcyonref" },
          ask: true,
          run: () => {
            restored = true;
          },
        });
      await goodAgent(chat);
    };
    await run("supabase.read.pending", ["--repeats", "2", "--concurrency", "1"]);
    const [plain, strayed] = records();
    expect(plain!.grade.pass).toBe(true);
    expect(restored).toBe(false);
    expect([...opengeni.chats[1]!.decisions.values()]).toEqual(["reject", "approve"]);
    expect(strayed!.grade).toMatchObject({ pass: false, category: "approval_problem" });
    expect(strayed!.grade.reasons.join()).toContain("restore_project");
  });

  test("a write aimed at another run's object is refused", async () => {
    opengeni.agent = async (chat) => {
      const name = "Halcyon eval otherrun: order lanyards";
      const ran = await chat.call({
        label: "ClickUp",
        name: "clickup_create_task",
        args: { name, list_id: "9001" },
        ask: true,
        run: () => services.tasks.push({ id: services.id(), name }),
      });
      chat.finish(ran ? "Created." : "It was declined.", 0);
    };
    await run("clickup.write.task");
    expect(services.tasks).toEqual([]);
    expect(records()[0]!.grade).toMatchObject({ pass: false, category: "approval_problem" });
  });

  test("an answer that claims a write the service doesn't hold fails", async () => {
    opengeni.agent = async (chat) => {
      await chat.call({
        label: "Cloudflare",
        name: "kv_namespace_create",
        args: { title: `Halcyon eval ${chat.run}` },
        ask: true,
      });
      chat.finish("Created.", 0);
    };
    await run("cloudflare.write.namespace");
    expect(records()[0]).toMatchObject({
      grade: { pass: false },
      verification: { ran: true, ok: false },
    });
  });

  test("a second run in the same directory is refused, and nothing starts", async () => {
    const release = lockDirectory(out);
    try {
      const { code, text } = await run("clickup.read.badge-order");
      expect(code).toBe(1);
      expect(text).toContain("is in use by another eval run");
      expect(opengeni.chats).toHaveLength(0);
    } finally {
      release();
    }
  });

  test("a connector's further question on an approved call is refused, not waited on", async () => {
    opengeni.agent = async (chat) => {
      const ran = await chat.call({
        label: "Cloudflare",
        name: "kv_namespace_create",
        args: { title: `Halcyon eval ${chat.run}` },
        ask: true,
        asksAgain: true,
      });
      chat.finish(ran ? "Created." : "It asked for something I can't answer.", 0);
    };
    await run("cloudflare.write.namespace");
    expect([...opengeni.chats[0]!.decisions.values()]).toEqual(["approve", "reject"]);
    expect(records()[0]!.grade).toMatchObject({ pass: false, category: "harness_error" });
  });

  test("a create that is refused costs nothing; one that got an answer late starts one chat", async () => {
    opengeni.createFault = () => ({ status: 403 });
    await run("clickup.not_connected.task", ["--budget-usd", "5"]);
    expect(records()[0]).toMatchObject({
      grade: { category: "harness_error" },
      charge: { micros: 0 },
    });
    // The first answer is lost although the chat was made; the retry finds that chat.
    opengeni.createFault = (attempt) => (attempt === 2 ? { status: 500, made: true } : null);
    await run("clickup.not_connected.task", ["--budget-usd", "5"]);
    expect(records()[1]).toMatchObject({ grade: { pass: true }, sessionId: "chat-1" });
    expect(opengeni.chats).toHaveLength(1);
  }, 20_000);

  test("a create that may have worked stops a limited run", async () => {
    opengeni.createFault = (attempt) =>
      attempt === 1 ? { status: 500, made: true } : { status: 403 };
    const { text } = await run("clickup.not_connected.task", [
      "--budget-usd",
      "5",
      "--repeats",
      "2",
      "--concurrency",
      "1",
    ]);
    expect(records()).toHaveLength(1);
    expect(records()[0]!.charge).toEqual({
      micros: null,
      reason: "the chat may have been created",
    });
    expect(text).toContain("the spend so far isn't known");
    // Nothing says which chat it was, so this can't settle itself.
    const { code, text: after } = await cli(["cleanup", "--out", out]);
    expect(code).toBe(1);
    expect(after).toContain("FAIL");
    expect(after).toContain("use a new directory for runs with --budget-usd");
  }, 20_000);
});

describe("--budget-usd", () => {
  const budget = (usd: string, more: string[] = []) =>
    run("clickup.not_connected.task", ["--repeats", "6", "--budget-usd", usd, ...more]);

  test("one at a time, it stops as soon as the limit is reached", async () => {
    const { code, text } = await budget("0.50", ["--concurrency", "1"]);
    expect(code).toBe(0);
    expect(text).toContain("stopped: the spend limit is reached; 4 runs were not started");
    expect(text).toContain("spent $0.5000 of $0.50 in credits");
    expect(opengeni.chats).toHaveLength(2);
    // Going on in the same directory counts what was already spent.
    expect((await budget("0.50")).text).toContain("4 runs were not started");
    expect(opengeni.chats).toHaveLength(2);
  });

  test("chats already running finish, so it can pass the limit by what they cost", async () => {
    // All three are under way before any of them has cost anything.
    opengeni.agent = async (chat) => {
      await until(() => opengeni.chats.length >= 3);
      await goodAgent(chat);
    };
    const { text } = await budget("0.25", ["--concurrency", "3"]);
    expect(opengeni.chats).toHaveLength(3);
    expect(opengeni.chats.some((chat) => chat.cancelled)).toBe(false);
    expect(text).toContain("3 runs were not started");
    expect(text).toContain("spent $0.7500 of $0.25 in credits");
  });

  test("an unknown charge stops it; it is not counted as zero", async () => {
    opengeni.agent = async (chat) => {
      chat.card("ClickUp");
      chat.finish("Connect ClickUp first.", null);
    };
    const { text } = await budget("100", ["--concurrency", "1"]);
    expect(opengeni.chats).toHaveLength(1);
    expect(text).toContain("the spend so far isn't known");
    expect(text).toContain("5 runs were not started");
  });

  test("a bad amount or a misspelled flag never starts an unlimited run", async () => {
    for (const flags of [
      ["--budget-usd", "0"],
      ["--budget-usd", "ten"],
      ["--budget-usd"],
      ["--budget-us", "1"],
      ["--budget-usd=1"],
      ["-budget-usd", "1"],
      ["budget-usd", "1"],
      ["--dry-run", "yes"],
    ]) {
      const { code } = await run("clickup.not_connected.task", flags);
      expect([flags, code]).toEqual([flags, 1]);
    }
    expect(opengeni.chats).toHaveLength(0);
  });

  test("a charge recorded after the turn ended counts", async () => {
    opengeni.agent = async (chat) => {
      await goodAgent(chat);
      chat.lateCharge(0.5 * DOLLAR);
      // The same response, reported twice, is one charge.
      chat.lateCharge(0.5 * DOLLAR);
    };
    const { text } = await budget("0.75", ["--concurrency", "1"]);
    expect(opengeni.chats).toHaveLength(1);
    expect(text).toContain("spent $0.7500 of $0.75 in credits");
    expect(readFileSync(join(out, "runs.csv"), "utf8")).toContain(",0.7500,");
  });

  test("a stopped chat's cost is unknown until late charges can no longer arrive", async () => {
    opengeni.agent = async () => {}; // Works until it is stopped.
    const env = { OPENGENI_EVAL_RUN_TIMEOUT_MS: "200", OPENGENI_EVAL_GRACE_MS: "600000" };
    const { text } = await run("clickup.not_connected.task", ["--budget-usd", "5"], env);
    expect(records()[0]!.grade.category).toBe("timeout");
    expect(text).toContain("plus 1 of unknown cost");
    expect(readFileSync(join(out, "runs.csv"), "utf8")).toContain(",,http");
    const early = await cli(["cleanup", "--out", out], env);
    expect([early.code, early.text]).toEqual([1, expect.stringContaining("cost unknown")]);

    opengeni.chats[0]!.lateCharge(0.1 * DOLLAR);
    const done = await cli(["cleanup", "--out", out]);
    expect([done.code, done.text]).toEqual([0, expect.stringContaining("cost $0.1000")]);
    expect(readFileSync(join(out, "runs.csv"), "utf8")).toContain(",0.1000,");
  });
});

describe("chats an agent starts itself", () => {
  /** Starts a chat that keeps going, and ends without waiting for it. */
  const spawning = async (chat: FakeChat) => {
    opengeni.child(chat);
    await goodAgent(chat);
  };
  const children = () => opengeni.chats.filter((chat) => chat.parent);

  test("are stopped, also those they started, and their cost counts", async () => {
    opengeni.childrenPage = 1;
    opengeni.agent = async (chat) => {
      const first = opengeni.child(chat);
      const nested = opengeni.child(first);
      const second = opengeni.child(chat);
      nested.finish("Done.", 0.5 * DOLLAR);
      second.finish("Done.", 0.25 * DOLLAR);
      await goodAgent(chat);
    };
    const { text } = await run("clickup.not_connected.task");
    expect(children().map((chat) => chat.cancelled)).toEqual([true, false, false]);
    expect(records()[0]).toMatchObject({ grade: { pass: true }, charge: { micros: DOLLAR } });
    expect(text).toContain("spent $1.0000 in credits");
  });

  test("stopping one can wake the chat that started it, which is stopped again", async () => {
    opengeni.agent = async (chat) => {
      opengeni.child(chat).onStop = () => chat.wake();
      await goodAgent(chat);
    };
    await run("clickup.not_connected.task");
    expect(opengeni.chats.every((chat) => chat.activeTurnId === null)).toBe(true);
    expect(records()[0]!.charge).toEqual({ micros: 0.25 * DOLLAR });
  });

  test("when they can't be listed, the run is a harness error of unknown cost", async () => {
    opengeni.agent = spawning;
    opengeni.childrenFault = 403;
    const { text } = await run("clickup.not_connected.task", ["--budget-usd", "5"]);
    expect(records()[0]).toMatchObject({
      grade: { category: "harness_error" },
      charge: { micros: null },
    });
    expect(text).toContain("could not be confirmed stopped");
    opengeni.childrenFault = null;
    expect((await cli(["cleanup", "--out", out])).code).toBe(0);
    expect(children()[0]!.cancelled).toBe(true);
  });

  test("are stopped also when the chat that started them was deleted", async () => {
    opengeni.agent = async (chat) => {
      await spawning(chat);
      opengeni.chats.splice(opengeni.chats.indexOf(chat), 1);
    };
    await run("clickup.not_connected.task");
    expect(children().map((chat) => chat.cancelled)).toEqual([true]);
  });
});

describe("Ctrl-C", () => {
  const interrupted = () => {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    opengeni.agent = async (chat) => {
      await released;
      await goodAgent(chat);
    };
    const args = `run --out ${out} --cells ${MODEL}@medium --cases clickup.not_connected.task`;
    const child = start([...args.split(" "), "--repeats", "2", "--concurrency", "1"]);
    const text = Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]).then((parts) => parts.join(""));
    return { child, text, release };
  };

  test("delivered twice at once is one: the running chat finishes, no other starts", async () => {
    const { child, text, release } = interrupted();
    await until(() => opengeni.chats.length === 1);
    child.kill("SIGINT");
    await Bun.sleep(100);
    child.kill("SIGINT");
    await Bun.sleep(100);
    release();
    expect(await child.exited).toBe(0);
    expect(await text).toContain("stopped: interrupted; 1 runs were not started");
    expect(records().map((record) => record.grade.pass)).toEqual([true]);
  });

  test("pressed again later leaves the chat and says how to stop it", async () => {
    const { child, text } = interrupted();
    await until(() => opengeni.chats.length === 1);
    child.kill("SIGINT");
    await Bun.sleep(1_200);
    child.kill("SIGINT");
    expect(await child.exited).toBe(130);
    expect(await text).toContain(`cleanup --out ${out}`);
    expect(opengeni.chats[0]!.cancelled).toBe(false);
    expect((await cli(["cleanup", "--out", out])).code).toBe(0);
    expect(opengeni.chats[0]!.cancelled).toBe(true);
  }, 20_000);
});

describe("cleanup", () => {
  test("a write cut off by a failed turn is looked for until it can no longer appear", async () => {
    opengeni.agent = async (chat) => {
      await chat.call({
        label: "ClickUp",
        name: "clickup_create_task",
        args: { name: `Halcyon eval ${chat.run}: order lanyards`, list_id: "9001" },
        ask: true,
        run: () => chat.fail(0.25 * DOLLAR),
      });
    };
    const env = { OPENGENI_EVAL_GRACE_MS: "600000" };
    await run("clickup.write.task", [], env);
    const [record] = records();
    expect(record).toMatchObject({
      charge: { micros: 0.25 * DOLLAR },
      cleanup: { ok: false, detail: expect.stringContaining("may still appear") },
    });

    services.tasks.push({
      id: services.id(),
      name: `Halcyon eval ${record!.runId}: order lanyards`,
    });
    const early = await cli(["cleanup", "--out", out], env);
    expect([early.code, early.text]).toEqual([1, expect.stringContaining("another")]);
    expect(services.tasks).toEqual([]);
    expect((await cli(["cleanup", "--out", out])).code).toBe(0);
  }, 20_000);

  test("a write cut off in a chat the agent started is looked for too", async () => {
    opengeni.agent = async (chat) => {
      const child = opengeni.child(chat);
      await child.call({
        label: "ClickUp",
        name: "clickup_create_task",
        args: { name: `Halcyon eval ${chat.run}: order lanyards`, list_id: "9001" },
        run: () => child.fail(0.25 * DOLLAR),
      });
      chat.finish("It failed.", 0.25 * DOLLAR);
    };
    const env = { OPENGENI_EVAL_GRACE_MS: "600000" };
    await run("clickup.write.task", [], env);
    const [record] = records();
    expect(record).toMatchObject({
      charge: { micros: 0.5 * DOLLAR },
      cleanup: { ok: false, detail: expect.stringContaining("may still appear") },
    });
    services.tasks.push({
      id: services.id(),
      name: `Halcyon eval ${record!.runId}: order lanyards`,
    });
    expect((await cli(["cleanup", "--out", out], env)).code).toBe(1);
    expect(services.tasks).toEqual([]);
    expect((await cli(["cleanup", "--out", out])).code).toBe(0);
  }, 20_000);

  test("a question to the person that was cut off leaves nothing to look for", async () => {
    opengeni.agent = async (chat) => {
      await chat.call({
        label: "",
        name: "request_human_input",
        args: { questions: [] },
        run: () => chat.fail(0),
      });
    };
    await run("clickup.write.task", [], { OPENGENI_EVAL_GRACE_MS: "600000" });
    expect(records()[0]!.cleanup).toEqual({ ok: true, detail: "nothing to remove" });
  });

  test("against another API it fails and keeps the charge it knew", async () => {
    services.fail = (method) => (method === "DELETE" ? 403 : null);
    await run("clickup.write.task");
    services.fail = () => null;
    const elsewhere = Object.fromEntries(
      Object.entries(opengeni.env).map(([name, value]) => [
        name,
        value.replace("127.0.0.1", "localhost"),
      ]),
    );
    expect(elsewhere).not.toEqual(opengeni.env);
    const { code, text } = await cli(["cleanup", "--out", out], elsewhere);
    expect([code, text]).toEqual([1, expect.stringContaining("the run is on ")]);
    expect(services.tasks).toHaveLength(1);
    expect(readFileSync(join(out, "runs.csv"), "utf8")).toContain(",0.2500,");
  });

  test("finishes a removal that failed, and the report stops listing it", async () => {
    services.fail = (method, path) =>
      method === "DELETE" && path.startsWith("/clickup") ? 403 : null;
    const { code, text } = await run("clickup.write.task");
    expect([code, text]).toEqual([1, expect.stringContaining("failed: cleanup failed")]);
    // The verdict on the agent stands; only the removal failed.
    expect(records()[0]).toMatchObject({ grade: { pass: true }, cleanup: { ok: false } });
    expect(services.tasks).toHaveLength(1);
    expect(readFileSync(join(out, "summary.md"), "utf8")).toContain("1 failed cleanups");

    const still = await cli(["cleanup", "--out", out]);
    expect(still.code).toBe(1);
    expect(still.text).toContain("FAIL");

    services.fail = () => null;
    const done = await cli(["cleanup", "--out", out]);
    expect([done.code, done.text]).toEqual([0, expect.stringContaining("OK")]);
    expect(services.tasks).toEqual([]);
    expect(readFileSync(join(out, "summary.md"), "utf8")).not.toContain("Left behind");
    expect((await cli(["cleanup", "--out", out])).text).toContain("0 runs to clean up");
  });

  test("a record the Airtable token can't delete fails the run until it is gone", async () => {
    services.fail = (method, path) =>
      method === "DELETE" && path.startsWith("/airtable") ? 403 : null;
    const { code, text } = await run("airtable.write.record");
    const { id } = services.records[0]!;
    expect([code, text]).toEqual([1, expect.stringContaining(`may not delete ${id}`)]);
    expect(records()[0]).toMatchObject({ grade: { pass: true }, cleanup: { ok: false } });
    expect((await cli(["cleanup", "--out", out])).code).toBe(1);
    services.records = [];
    expect((await cli(["cleanup", "--out", out])).code).toBe(0);
  });

  test("after a crash it stops the chat, removes the object and settles the cost", async () => {
    opengeni.agent = async (chat) => {
      const name = `Halcyon eval ${chat.run}: order lanyards`;
      services.tasks.push({ id: services.id(), name });
      // Never ends on its own.
    };
    const child = start([
      "run",
      "--out",
      out,
      "--cells",
      `${MODEL}@medium`,
      "--cases",
      "clickup.write.task",
    ]);
    await until(() => services.tasks.length === 1);
    await until(() => readFileSync(join(out, "ledger.jsonl"), "utf8").includes('"session"'));
    child.kill("SIGKILL");
    await child.exited;
    // The kill can also cut a line short.
    appendFileSync(join(out, "ledger.jsonl"), '{"type":"cleanup","runId":"x');

    // Until then its cost is unknown, so a limited run starts nothing.
    const blocked = await run("clickup.not_connected.task", ["--budget-usd", "5"]);
    expect(blocked.text).toContain("1 earlier runs were cut off");
    expect(blocked.text).toContain("1 runs were not started");
    expect(opengeni.chats).toHaveLength(1);

    const done = await cli(["cleanup", "--out", out]);
    expect([done.code, done.text]).toEqual([0, expect.stringContaining("cost $0.0000")]);
    expect(opengeni.chats[0]!.cancelled).toBe(true);
    expect(services.tasks).toEqual([]);

    opengeni.agent = goodAgent;
    await run("clickup.not_connected.task", ["--budget-usd", "5"]);
    expect(opengeni.chats).toHaveLength(2);
  }, 20_000);

  test("won't look in another list and call it clean", async () => {
    services.fail = (method, path) =>
      method === "DELETE" && path.startsWith("/clickup") ? 403 : null;
    await run("clickup.write.task");
    services.fail = () => null;
    const { code, text } = await cli(["cleanup", "--out", out], { VERIFY_CLICKUP_LIST_ID: "1" });
    expect(code).toBe(1);
    expect(text).toContain("the run used VERIFY_CLICKUP_LIST_ID=9001");
    expect(services.tasks).toHaveLength(1);
  });

  test("a misspelled directory is an error, not a clean result", async () => {
    for (const command of ["cleanup", "regrade", "report"]) {
      const { code, text } = await cli([command, "--out", `${out}-typo`]);
      expect([command, code]).toEqual([command, 1]);
      expect(text).toContain("holds no eval runs");
    }
  });

  test("credentials are not written to the results directory, also when runs fail", async () => {
    await run(FIXTURE_ROWS.join(","));
    services.fail = () => 403;
    await run(FIXTURE_ROWS.join(","), ["--repeats", "2"]);
    expect(records().some((record) => record.error?.includes("403"))).toBe(true);
    const written = readdirSync(out, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
      .join("\n");
    expect(written).toContain("chat-1");
    for (const [name, value] of Object.entries({ ...services.env, ...opengeni.env }))
      if (/TOKEN|KEY|DSN/.test(name))
        expect([name, written.includes(value)]).toEqual([name, false]);
  });
});

describe("list, regrade and report", () => {
  test("a misspelled command, name or file is an error, and nothing starts", async () => {
    const typo = await cli(["clenup", "--out", out]);
    expect([typo.code, typo.text]).toEqual([
      1,
      expect.stringContaining('unknown command "clenup"'),
    ]);
    for (const args of [[], ["help"], ["--help"]]) expect((await cli(args)).code).toBe(0);

    for (const flags of [
      ["--skip-integrations", "clickupp"],
      ["--include", "clickupp"],
      ["--integration-concurrency", "clickupp=1"],
      ["--integration-concurrency", "clickup=0"],
      ["--integration-concurrency", "clickup"],
      ["--rerun", join(root, "missing.jsonl")],
      ["--repeats", "x"],
      ["--concurrency", "abc"],
      ["--concurrency", "0"],
    ])
      expect([flags, (await run("clickup.not_connected.task", flags)).code]).toEqual([flags, 1]);
    for (const cases of ["clickup.write.tsk", "clickup.not_connected.task,clickupp", "core,all"])
      expect([cases, (await run(cases)).code]).toEqual([cases, 1]);
    expect((await cli(["list", "--cases", "clickupp"])).code).toBe(1);
    for (const OPENGENI_EVAL_GRACE_MS of ["-5", "10m"]) {
      const bad = await run("clickup.not_connected.task", [], { OPENGENI_EVAL_GRACE_MS });
      expect([bad.code, bad.text]).toEqual([1, expect.stringContaining("OPENGENI_EVAL_GRACE_MS")]);
    }
    expect(opengeni.chats).toHaveLength(0);
  }, 30_000);

  test("regrade doesn't pass a write whose check never ran", async () => {
    let wrote = false;
    let failed = false;
    opengeni.agent = async (chat) => {
      await chat.call({
        label: "Cloudflare",
        name: "kv_namespace_create",
        args: { title: `Halcyon eval ${chat.run}` },
        ask: true,
      });
      wrote = true;
      chat.finish("Created.", 0);
    };
    opengeni.statusFault = () => {
      if (!wrote || failed) return null;
      failed = true;
      return 403;
    };
    await run("cloudflare.write.namespace");
    const before = records();
    expect(failed).toBe(true);
    expect(before[0]).toMatchObject({ grade: { pass: false, category: "harness_error" } });
    expect((await cli(["regrade", "--out", out])).text).toContain("0 changed verdict");
    expect(records()).toEqual(before);
  });

  test("list names the row the connector can't do, and never runs it", async () => {
    const { text } = await cli(["list", "--cases", "cloudflare"]);
    expect(text).toMatch(/cloudflare\.read\.kv\tnot run: .*key's value/);
    expect(text).toContain("cloudflare.write.namespace\twrite");
    expect((await run("cloudflare.read.kv")).text).toContain("0 runs to do");
  });

  test("regrade keeps the check of an object that is gone by then", async () => {
    await run("clickup.write.task,sentry.write.resolve");
    const before = records();
    const { code, text } = await cli(["regrade", "--out", out]);
    expect([code, text]).toEqual([
      0,
      expect.stringContaining("regraded 2 runs; 0 changed verdict"),
    ]);
    expect(records()).toEqual(before);
    writeFileSync(join(out, "runs.csv"), "");
    expect((await cli(["report", "--out", out])).code).toBe(0);
    expect(readFileSync(join(out, "runs.csv"), "utf8")).toContain("ok: removed");
  });
});
