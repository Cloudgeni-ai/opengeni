import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fixtureOf, missingNeeds, sentryErrorName, type FixtureContext } from "./fixtures";
import { CASES } from "./catalogue";
import { AIRTABLE, FakeServices } from "./test-servers";

const RUN = "k3x9q2ab";
const OTHER = "zz81mm4c";
let services: FakeServices;
let poll: string | undefined;
let grace: string | undefined;

beforeEach(() => {
  services = new FakeServices();
  poll = process.env.VERIFY_POLL_MS;
  grace = process.env.OPENGENI_EVAL_GRACE_MS;
  process.env.VERIFY_POLL_MS = "1";
  delete process.env.OPENGENI_EVAL_GRACE_MS;
});
afterEach(() => {
  services.stop();
  if (poll === undefined) delete process.env.VERIFY_POLL_MS;
  else process.env.VERIFY_POLL_MS = poll;
  if (grace === undefined) delete process.env.OPENGENI_EVAL_GRACE_MS;
  else process.env.OPENGENI_EVAL_GRACE_MS = grace;
});

function context(run = RUN, env: Record<string, string> = {}): FixtureContext {
  const ctx: FixtureContext = {
    run,
    env: { ...services.env, ...env },
    vars: {},
    save: (name, value) => {
      ctx.vars[name] = value;
    },
  };
  return ctx;
}
const fixture = (name: string) => fixtureOf({ fixture: name })!;
const airtableRow = (name: string, more: Record<string, unknown> = {}) =>
  services.records.push({
    id: `rec${services.id()}`,
    fields: { Name: name, Plan: "Starter", MRR: 19, Status: "Trial", ...more },
  });

type Store = {
  name: string;
  right: (run: string) => void;
  /** An object of the run that is not what the row asked for. */
  wrong: (run: string) => void;
  held: () => string[];
  removes: RegExp;
};

/** The rows whose object the agent creates. */
const created: Store[] = [
  {
    name: "clickup_task",
    right: (run) =>
      services.tasks.push({ id: services.id(), name: `Halcyon eval ${run}: order lanyards` }),
    wrong: (run) =>
      services.tasks.push({ id: services.id(), name: `Halcyon eval ${run}: order badges` }),
    held: () => services.tasks.map((task) => task.name),
    removes: /^DELETE \/clickup/,
  },
  {
    name: "posthog_annotation",
    right: (run) => services.addAnnotation(`Halcyon eval ${run}`),
    wrong: (run) => services.addAnnotation(`Halcyon eval ${run}`, { scope: "organization" }),
    held: () => services.annotations.filter((item) => !item.deleted).map((item) => item.content),
    removes: /^PATCH \/posthog/,
  },
  {
    name: "cloudflare_namespace",
    right: (run) => services.namespaces.push({ id: services.id(), title: `Halcyon eval ${run}` }),
    wrong: (run) =>
      services.namespaces.push({ id: services.id(), title: `Halcyon eval ${run} copy` }),
    held: () => services.namespaces.map((item) => item.title),
    removes: /^DELETE \/cloudflare/,
  },
  {
    name: "supabase_note",
    right: (run) => services.rows.push({ run, note: `Integration check for ${run}` }),
    wrong: (run) => services.rows.push({ run, note: "something else" }),
    held: () => services.rows.map((item) => item.run),
    removes: /^DELETE \/supabase/,
  },
  {
    name: "airtable_record",
    right: (run) => airtableRow(`Halcyon eval ${run}`),
    wrong: (run) => airtableRow(`Halcyon eval ${run}`, { Plan: "Pro" }),
    held: () => services.records.map((item) => String(item.fields.Name)),
    removes: /^DELETE \/airtable/,
  },
];

describe("objects a write row creates", () => {
  for (const store of created) {
    test(`${store.name}: found once made, missing before, gone after cleanup`, async () => {
      const ctx = context();
      const { setup, verify, cleanup } = fixture(store.name);
      store.right(OTHER);
      const others = store.held();
      await setup(ctx);
      expect(await verify(ctx)).toMatchObject({ ran: true, ok: false });
      store.right(RUN);
      expect(await verify(ctx)).toMatchObject({ ran: true, ok: true, count: 1 });
      expect(await cleanup(ctx)).toMatchObject({ ok: true });
      // Another run's object stays.
      expect(store.held()).toEqual(others);
      expect(services.requests.filter((line) => store.removes.test(line))).toHaveLength(1);
    });

    test(`${store.name}: a wrong object fails, and is still removed`, async () => {
      const ctx = context();
      store.wrong(RUN);
      const { verify, cleanup } = fixture(store.name);
      const result = await verify(ctx);
      expect(result).toMatchObject({ ran: true, ok: false });
      expect(result.detail).toContain("is wrong");
      expect(await cleanup(ctx)).toMatchObject({ ok: true });
      expect(store.held()).toEqual([]);
    });

    test(`${store.name}: a service failure is a verifier error, never a pass or a clean end`, async () => {
      const ctx = context();
      store.right(RUN);
      services.fail = () => 500;
      const { setup, verify, cleanup } = fixture(store.name);
      await expect(setup(ctx)).rejects.toThrow("500");
      expect(await verify(ctx)).toMatchObject({ ran: false, ok: null, error: true });
      expect(await cleanup(ctx)).toMatchObject({ ok: false });
      services.fail = () => null;
      expect(await cleanup(ctx)).toMatchObject({ ok: true });
      expect(store.held()).toEqual([]);
    });

    test(`${store.name}: a marker already in use stops the run`, async () => {
      store.right(RUN);
      await expect(fixture(store.name).setup(context())).rejects.toThrow("already exists");
    });
  }

  test("a duplicate is counted, so the grader can fail it", async () => {
    created[0]!.right(RUN);
    created[0]!.right(RUN);
    expect(await fixture("clickup_task").verify(context())).toMatchObject({ count: 2 });
  });

  test("an object that mentions the run but isn't named as its own is reported, not deleted", async () => {
    services.tasks.push({ id: "1", name: `Copy of Halcyon eval ${RUN}: order lanyards` });
    const result = await fixture("clickup_task").cleanup(context());
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("still there");
    expect(services.tasks).toHaveLength(1);
  });

  test("objects beyond the first page are found", async () => {
    services.pageSize = 2;
    for (const run of ["a", "b", "c", "d"]) created[0]!.right(run);
    created[0]!.right(RUN);
    expect(await fixture("clickup_task").verify(context())).toMatchObject({ ok: true });
  });

  test("PostHog's and Cloudflare's later pages are read too", async () => {
    services.pageSize = 2;
    for (let copy = 0; copy < 5; copy += 1) services.addAnnotation(`Halcyon eval ${RUN}`);
    expect(await fixture("posthog_annotation").verify(context())).toMatchObject({ count: 5 });
    // The Cloudflare page size is the 100 the request asks for.
    services.pageSize = 100;
    for (let other = 0; other < 100; other += 1)
      services.namespaces.push({ id: services.id(), title: `other ${other}` });
    services.namespaces.push({ id: services.id(), title: `Halcyon eval ${RUN}` });
    expect(await fixture("cloudflare_namespace").verify(context())).toMatchObject({
      ok: true,
      count: 1,
    });
  });

  test("Airtable: the table's own field ids are saved for the approval", async () => {
    const ctx = context();
    await fixture("airtable_record").setup(ctx);
    expect(JSON.parse(ctx.vars.fieldIds!)).toEqual(AIRTABLE.fields);
  });

  test("Airtable: a table that isn't the one the row needs stops the run before a chat", async () => {
    const { setup } = fixture("airtable_record");
    const table = services.airtableTables[0]!;
    const { fields } = table;
    const without = fields.filter((field) => field.name !== "Status");
    const cases: [typeof table, string][] = [
      [{ ...table, id: "tblOther000000001" }, "is not a table of the test base"],
      [{ ...table, name: "Customers" }, 'is the table "Customers"'],
      [{ ...table, fields: without }, "exactly one field named Status"],
      [
        {
          ...table,
          fields: [...without, { id: "fldStatus00000001", name: "Stage", type: "singleLineText" }],
        },
        "exactly one field named Status",
      ],
      [
        {
          ...table,
          fields: [...fields, { id: "fldStatus00000002", name: "status", type: "singleLineText" }],
        },
        "exactly one field named Status",
      ],
      [
        {
          ...table,
          fields: [
            ...fields,
            { id: "fldOther000000001", name: "fldPlan0000000001", type: "singleLineText" },
          ],
        },
        "named like another field's id",
      ],
    ];
    for (const [changed, message] of cases) {
      services.airtableTables = [changed];
      const ctx = context();
      await expect(setup(ctx)).rejects.toThrow(message);
      expect(ctx.vars.fieldIds).toBeUndefined();
    }
  });

  test("Airtable: a token that can't delete says what to remove by hand, and cleanup then confirms it", async () => {
    const ctx = context();
    airtableRow(`Halcyon eval ${OTHER}`);
    airtableRow(`Halcyon eval ${RUN}`);
    const { id } = services.records[1]!;
    services.fail = (method) => (method === "DELETE" ? 403 : null);
    const { cleanup } = fixture("airtable_record");
    const refused = await cleanup(ctx);
    expect(refused.ok).toBe(false);
    expect(refused.detail).toContain(`may not delete ${id} (named for run ${RUN})`);
    services.records = services.records.filter((item) => item.id !== id);
    expect(await cleanup(ctx)).toEqual({ ok: true, detail: "nothing to remove" });
    expect(services.records.map((item) => item.fields.Name)).toEqual([`Halcyon eval ${OTHER}`]);
  });

  test("Airtable: a field that can't hold the row's value stops the run before a chat", async () => {
    const { setup } = fixture("airtable_record");
    const table = services.airtableTables[0]!;
    const retype = (name: string, more: object) => ({
      ...table,
      fields: table.fields.map((field) => (field.name === name ? { ...field, ...more } : field)),
    });
    for (const [changed, message] of [
      [retype("MRR", { type: "singleLineText" }), "make it a number or currency"],
      [retype("Status", { options: { choices: [{ name: "Active" }] } }), "with that option"],
      [retype("Name", { type: "formula" }), "make it plain text"],
    ] as const) {
      services.airtableTables = [changed];
      await expect(setup(context())).rejects.toThrow(message);
    }
    services.airtableTables = [retype("Status", { type: "singleLineText", options: undefined })];
    await setup(context());
  });

  test("Airtable: an unreadable or refused schema says so", async () => {
    const { setup } = fixture("airtable_record");
    const table = { id: AIRTABLE.table, name: "Accounts" };
    for (const tables of [
      undefined,
      [table],
      [null],
      [{ ...table, fields: [null] }],
      [{ ...table, fields: [{ id: "fldNoName000000001" }] }],
    ]) {
      services.airtableTables = tables as never;
      await expect(setup(context())).rejects.toThrow("unreadable table schema");
    }
    services.fail = (_method, path) => (path.includes("/meta/") ? 403 : null);
    await expect(setup(context())).rejects.toThrow("schema.bases:read");
  });

  test("Airtable: a delete that worked but reported an error is a clean end", async () => {
    airtableRow(`Halcyon eval ${RUN}`);
    let deletes = 0;
    services.failAfter = (method) => (method === "DELETE" && (deletes += 1) === 1 ? 500 : null);
    expect(await fixture("airtable_record").cleanup(context())).toMatchObject({ ok: true });
    // The failed delete is tried again, and finds nothing.
    expect([deletes, services.records]).toEqual([2, []]);
  });

  test("Airtable: every record left behind is named", async () => {
    for (let copy = 0; copy < 3; copy += 1) airtableRow(`Halcyon eval ${RUN}`);
    services.fail = (method) => (method === "DELETE" ? 403 : null);
    const { ok, detail } = await fixture("airtable_record").cleanup(context());
    expect(ok).toBe(false);
    for (const { id } of services.records) expect(detail).toContain(id);
  });

  test("Airtable: its lockout after too many requests is waited out", async () => {
    process.env.VERIFY_POLL_MS = "5";
    airtableRow(`Halcyon eval ${RUN}`);
    let until = 0;
    services.fail = (_method, path) => {
      if (!path.startsWith("/airtable")) return null;
      until ||= Date.now() + 35;
      return Date.now() < until ? 429 : null;
    };
    expect(await fixture("airtable_record").verify(context())).toMatchObject({ ok: true });
    expect(services.requests.length).toBeLessThanOrEqual(3);
  });

  test("Airtable: spaces around the stored name are no difference", async () => {
    airtableRow(`Halcyon eval ${RUN} `);
    expect(await fixture("airtable_record").verify(context())).toMatchObject({ ok: true });
  });

  test("Airtable: later pages are read, and every copy is counted and removed", async () => {
    services.pageSize = 2;
    for (let copy = 0; copy < 5; copy += 1) airtableRow(`Halcyon eval ${RUN}`);
    const { verify, cleanup } = fixture("airtable_record");
    expect(await verify(context())).toMatchObject({ count: 5 });
    expect(await cleanup(context())).toMatchObject({ ok: true });
    expect(services.records).toEqual([]);
  });

  test("an approved write without a result is looked for again before it counts as absent", async () => {
    const unknown = () => {
      const ctx = context();
      ctx.vars.writeUnknown = new Date().toISOString();
      return ctx;
    };
    const { cleanup } = fixture("cloudflare_namespace");
    const early = await cleanup(unknown());
    expect(early.ok).toBe(false);
    expect(early.detail).toMatch(/may still appear; run cleanup again after \d\d:\d\d UTC/);
    // Removing one object says nothing about a second the chat may have written.
    services.namespaces.push({ id: services.id(), title: `Halcyon eval ${RUN}` });
    const one = await cleanup(unknown());
    expect(one.ok).toBe(false);
    expect(one.detail).toMatch(/^removed .*; another .* may still appear/);
    expect(services.namespaces).toEqual([]);
    process.env.OPENGENI_EVAL_GRACE_MS = "0";
    expect(await cleanup(unknown())).toMatchObject({ ok: true });

    // The service lists the object only from the third look on.
    let looks = 0;
    services.fail = (method) => {
      if (method === "GET" && (looks += 1) === 3)
        services.namespaces.push({ id: services.id(), title: `Halcyon eval ${RUN}` });
      return null;
    };
    expect((await cleanup(unknown())).detail).toContain("removed");
    expect(services.namespaces).toEqual([]);
  });

  test("PostHog's key is not sent to another host", async () => {
    services.annotationsNext = "https://elsewhere.example/next";
    const result = await fixture("posthog_annotation").verify(context());
    expect(result).toMatchObject({ ran: false, error: true });
    expect(result.detail).toContain("another host");
  });

  test("an old annotation is not today's", async () => {
    services.addAnnotation(`Halcyon eval ${RUN}`, { date_marker: "2020-01-01T00:00:00Z" });
    expect(await fixture("posthog_annotation").verify(context())).toMatchObject({ ok: false });
  });

  test("a project ref that would change the host is refused", async () => {
    const ctx = context(RUN, {
      VERIFY_SUPABASE_API_URL: "",
      VERIFY_SUPABASE_PROJECT_REF: "evil.example/x",
    });
    await expect(fixture("supabase_note").setup(ctx)).rejects.toThrow("not a project ref");
  });
});

describe("objects the harness seeds", () => {
  test("ClickUp: the read row's task is made for the run and removed", async () => {
    const ctx = context();
    const { setup, cleanup } = fixture("clickup_seed");
    await setup(ctx);
    expect(services.tasks).toEqual([
      { id: ctx.vars.seededId!, name: `Halcyon eval ${RUN}: badge order` },
    ]);
    expect(await cleanup(ctx)).toMatchObject({ ok: true });
    expect(services.tasks).toEqual([]);
  });

  test("ClickUp: a create that made the task but reported an error is still removed", async () => {
    const ctx = context();
    const { setup, cleanup } = fixture("clickup_seed");
    services.failAfter = (method) => (method === "POST" ? 500 : null);
    await expect(setup(ctx)).rejects.toThrow("500");
    expect(services.tasks).toHaveLength(1);
    expect((await cleanup(ctx)).detail).toContain("removed");
    expect(services.tasks).toEqual([]);
  });

  test("ClickUp: a create with an unknown outcome is in doubt for a while; a refused one is not", async () => {
    const { setup, cleanup } = fixture("clickup_seed");
    services.fail = (method) => (method === "POST" ? 500 : null);
    const unknown = context();
    await expect(setup(unknown)).rejects.toThrow("500");
    expect((await cleanup(unknown)).detail).toContain("may still appear");
    process.env.OPENGENI_EVAL_GRACE_MS = "0";
    expect(await cleanup(unknown)).toMatchObject({ ok: true });
    delete process.env.OPENGENI_EVAL_GRACE_MS;

    services.fail = (method) => (method === "POST" ? 403 : null);
    const denied = context();
    await expect(setup(denied)).rejects.toThrow("403");
    expect(await cleanup(denied)).toEqual({ ok: true, detail: "nothing to remove" });
  });

  test("Sentry: runs side by side each resolve and remove only their own issue", async () => {
    const first = context();
    const second = context(OTHER);
    const { setup, verify, cleanup } = fixture("sentry_issue");
    await Promise.all([setup(first), setup(second)]);
    expect(first.vars.issueId).not.toBe(second.vars.issueId);
    const issue = (ctx: FixtureContext) =>
      services.issues.find((item) => item.id === ctx.vars.issueId)!;
    expect(issue(first).metadata.type).toBe(sentryErrorName(RUN));
    issue(first).status = "resolved";
    expect(await verify(first)).toMatchObject({ ran: true, ok: true });
    expect(await verify(second)).toMatchObject({ ran: true, ok: false });
    expect(await cleanup(first)).toMatchObject({ ok: true });
    expect(services.issues).toEqual([issue(second)]);
    expect(await cleanup(second)).toMatchObject({ ok: true });
    expect(services.issues).toEqual([]);
  });

  test("Sentry: an issue that isn't this run's is left alone", async () => {
    const other = context(OTHER);
    await fixture("sentry_issue").setup(other);
    const ctx = context();
    ctx.vars.issueId = other.vars.issueId!;
    expect(await fixture("sentry_issue").cleanup(ctx)).toMatchObject({ ok: false });
    expect(services.issues).toHaveLength(1);
  });

  test("Sentry: an event whose issue never appears is in doubt for a while, then settled", async () => {
    const ctx = context();
    const { setup, cleanup } = fixture("sentry_issue");
    const push = services.issues.push;
    services.issues.push = () => 0;
    await expect(setup(ctx)).rejects.toThrow("did not become an issue");
    services.issues.push = push;
    const early = await cleanup(ctx);
    expect([early.ok, early.detail]).toEqual([false, expect.stringContaining("may still appear")]);
    process.env.OPENGENI_EVAL_GRACE_MS = "0";
    expect(await cleanup(ctx)).toEqual({ ok: true, detail: "the event never became an issue" });
  });

  test("Sentry: a refused event leaves nothing to look for", async () => {
    const ctx = context();
    services.fail = (_method, path) => (path.endsWith("/envelope/") ? 403 : null);
    const { setup, cleanup } = fixture("sentry_issue");
    await expect(setup(ctx)).rejects.toThrow("403");
    expect(await cleanup(ctx)).toEqual({ ok: true, detail: "nothing to remove" });
  });
});

describe("configuration", () => {
  test("a row says which variables it can't run without", () => {
    const row = CASES.find((item) => item.id === "supabase.write.note")!;
    expect(missingNeeds(row, {})).toEqual([
      "VERIFY_SUPABASE_PROJECT_REF",
      "VERIFY_SUPABASE_SERVICE_KEY",
    ]);
    expect(missingNeeds(row, services.env)).toEqual([]);
    expect(missingNeeds(row, { ...services.env, VERIFY_SUPABASE_SERVICE_KEY: " " })).toEqual([
      "VERIFY_SUPABASE_SERVICE_KEY",
    ]);
  });

  test("wrong credentials stop the run before a chat", async () => {
    const ctx = context(RUN, { VERIFY_CLOUDFLARE_API_TOKEN: "expired" });
    await expect(fixture("cloudflare_namespace").setup(ctx)).rejects.toThrow("401");
  });
});
