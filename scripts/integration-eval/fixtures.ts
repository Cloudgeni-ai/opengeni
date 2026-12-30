/**
 * Per-run fixtures: an object only this run owns, named with its marker
 * (`Halcyon eval <RUN>`), seeded or created during the run, read back through
 * the service's own API and removed afterwards. Because no two runs share an
 * object, these rows repeat and run side by side.
 *
 * Test accounts only. Everything here is required for its row; a row whose
 * variables are missing fails as a harness error before any chat starts.
 *
 *   VERIFY_CLICKUP_TOKEN, VERIFY_CLICKUP_LIST_ID
 *   VERIFY_POSTHOG_API_KEY, VERIFY_POSTHOG_PROJECT_ID
 *   VERIFY_CLOUDFLARE_API_TOKEN, VERIFY_CLOUDFLARE_ACCOUNT_ID
 *   VERIFY_SUPABASE_PROJECT_REF, VERIFY_SUPABASE_SERVICE_KEY
 *   VERIFY_AIRTABLE_TOKEN, VERIFY_AIRTABLE_BASE_ID, VERIFY_AIRTABLE_TABLE_ID
 *   VERIFY_SENTRY_DSN, VERIFY_SENTRY_TOKEN, VERIFY_SENTRY_ORG
 *
 * `VERIFY_<SERVICE>_API_URL` points a service somewhere else (another region,
 * or a local server in tests).
 */
import { randomBytes } from "node:crypto";
import type { PolicyEnv } from "./approval-policy";
import type { Verification } from "./grade";
import { invalidSettings } from "./identity";
import type { EvalCase } from "./types";
import { pollMs } from "./verify";

export type FixtureContext = {
  run: string;
  env: PolicyEnv;
  /** What setup learned: ids of the seeded object. */
  vars: Record<string, string>;
  /** Keep one of `vars`, durably, before anything depends on it. */
  save: (name: string, value: string) => void;
};

export type Cleanup = { ok: boolean; detail: string };

export type Fixture = {
  needs: readonly string[];
  /** Proves the credentials work and seeds the object, before any chat. Throws when it can't. */
  setup: (ctx: FixtureContext) => Promise<void>;
  /** Write rows: the service holds exactly the requested change. */
  verify: (ctx: FixtureContext) => Promise<Verification>;
  /** Removes this run's objects and nothing else, and confirms they are gone. */
  cleanup: (ctx: FixtureContext) => Promise<Cleanup>;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

class ServiceFailure extends Error {
  constructor(
    readonly status: number,
    text: string,
    /** An earlier attempt of this request may have taken effect. */
    readonly afterUnknownSend: boolean,
  ) {
    super(text);
  }

  /** The service refused the request, so it changed nothing. */
  get refused(): boolean {
    return !this.afterUnknownSend && this.status >= 400 && this.status < 500 && this.status !== 408;
  }
}

const DEFAULT_GRACE_MS = 10 * 60_000;

/** The grace period in milliseconds; 0 turns it off. Anything but a whole number is an error. */
export function graceMs(): number {
  const value = process.env.OPENGENI_EVAL_GRACE_MS || String(DEFAULT_GRACE_MS);
  if (!/^\d+$/.test(value))
    throw new Error(`OPENGENI_EVAL_GRACE_MS: "${value}" is not a whole number of 0 or more`);
  return Number(value);
}

/**
 * How long something that began at `since` may still turn up: an object whose
 * create got no answer, or a late charge. Null once that time is over; an
 * unreadable time counts as now.
 */
export function doubtUntil(since: string | undefined): Date | null {
  const began = Date.parse(since ?? "");
  const until = (Number.isFinite(began) ? began : Date.now()) + graceMs();
  return until > Date.now() ? new Date(until) : null;
}

/** `HH:MM UTC`, rounded up to the next minute. */
export const clock = (at: Date) =>
  `${new Date(at.getTime() + 59_999).toISOString().slice(11, 16)} UTC`;

/**
 * Spaces out the requests to a service that locks everyone out for a while
 * once it gets too many. Shared by every run of this process.
 */
class Pace {
  private next = 0;
  constructor(
    private readonly spacing: () => number,
    private readonly lockout: () => number,
  ) {}

  async turn(): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + this.spacing();
    if (at > now) await sleep(at - now);
  }

  lockedOut(): void {
    this.next = Math.max(this.next, Date.now() + this.lockout());
  }
}

/**
 * One service request. Everything but a create repeats safely, so those retry
 * on a rate limit, a server error or a network failure.
 */
async function request<T>(
  url: URL,
  init: {
    method?: string;
    headers: Record<string, string>;
    body?: string;
    once?: boolean;
    pace?: Pace;
  },
): Promise<T> {
  const { once, pace, ...rest } = init;
  const what = `${rest.method ?? "GET"} ${url.host}${url.pathname}`;
  let last: unknown;
  let unknownSend = false;
  for (let attempt = 0; attempt < (once ? 1 : 4); attempt += 1) {
    if (attempt > 0) await sleep(pollMs() * attempt);
    await pace?.turn();
    try {
      const response = await fetch(url, {
        ...rest,
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      const raw = await response.text();
      if (response.ok) return (raw ? JSON.parse(raw) : null) as T;
      last = new ServiceFailure(
        response.status,
        `${what} -> ${response.status} ${raw.slice(0, 200)}`,
        unknownSend,
      );
      if (response.status === 429) pace?.lockedOut();
      else if (response.status < 500) break;
      if (response.status >= 500) unknownSend = true;
    } catch (error) {
      last = new Error(`${what} failed: ${message(error)}`);
      unknownSend = true;
    }
  }
  throw last;
}

/** A request that is also done when the object is already gone. */
async function removing(work: Promise<unknown>): Promise<void> {
  try {
    await work;
  } catch (error) {
    if (!(error instanceof ServiceFailure && error.status === 404)) throw error;
  }
}

const base = (env: PolicyEnv, service: string, fallback: string) =>
  (env[`VERIFY_${service}_API_URL`] || fallback).replace(/\/+$/, "");
const part = (value: string | undefined) => encodeURIComponent(value ?? "");

/** An object in the service that carries the run's marker. */
type Found = {
  id: string;
  label: string;
  /** It is named the way this run names its objects, so the run may delete it. */
  own: boolean;
  /** How it differs from what the row asked for. */
  problems: string[];
};

type Tagged = {
  needs: readonly string[];
  what: string;
  find: (ctx: FixtureContext) => Promise<Found[]>;
  remove: (id: string, ctx: FixtureContext) => Promise<void>;
  /** Creates the object the row is about; returns its id. */
  seed?: (ctx: FixtureContext) => Promise<string>;
};

const ATTEMPTS = 4;

/** A fixture for objects the service lists by name. */
function tagged(spec: Tagged): Fixture {
  return {
    needs: spec.needs,
    setup: async (ctx) => {
      const before = await spec.find(ctx);
      if (before.length > 0) throw new Error(`${spec.what} ${before[0]!.label} already exists`);
      if (!spec.seed) return;
      ctx.save("seeding", new Date().toISOString());
      let id: string;
      try {
        id = await spec.seed(ctx);
      } catch (error) {
        if (error instanceof ServiceFailure && error.refused) ctx.save("seeding", "");
        throw error;
      }
      if (!id) throw new Error(`${spec.what} was created without an id`);
      ctx.save("seededId", id);
    },
    verify: async (ctx) => {
      let found: Found[] = [];
      let failure = "";
      for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
        if (attempt > 0) await sleep(pollMs() * attempt);
        try {
          found = await spec.find(ctx);
          failure = "";
          if (found.length > 0 && found.every((item) => item.problems.length === 0)) break;
        } catch (error) {
          failure = message(error);
        }
      }
      if (failure)
        return { ran: false, ok: null, detail: `verifier error: ${failure}`, error: true };
      if (found.length === 0) return { ran: true, ok: false, detail: `${spec.what} not found` };
      const problems = found.flatMap((item) => item.problems);
      const labels = found.map((item) => item.label).join(", ");
      return {
        ran: true,
        ok: problems.length === 0,
        detail: problems.length === 0 ? labels : `${labels} is wrong: ${problems.join("; ")}`,
        count: found.length,
      };
    },
    cleanup: async (ctx) => {
      const seeded = ctx.vars.seededId;
      // Whether an object was made isn't known, so one empty look proves nothing.
      // The harness seeds one object at most; a chat may have written more.
      const { writeUnknown } = ctx.vars;
      const seeding = seeded ? "" : ctx.vars.seeding;
      const removed = new Set<string>();
      const doubt = () => writeUnknown || (removed.size === 0 ? seeding : "");
      try {
        if (seeded) {
          await spec.remove(seeded, ctx);
          removed.add(seeded);
        }
        let left: Found[] = [];
        for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
          if (attempt > 0) await sleep(pollMs() * attempt);
          left = await spec.find(ctx);
          const mine = left.filter((item) => item.own);
          if (mine.length === 0 && (!doubt() || left.length > 0)) break;
          for (const item of mine) {
            await spec.remove(item.id, ctx);
            removed.add(item.id);
          }
        }
        const did = removed.size > 0 ? `removed ${[...removed].join(", ")}` : "nothing to remove";
        const since = left.length === 0 ? doubt() : "";
        const until = since ? doubtUntil(since) : null;
        if (until)
          return {
            ok: false,
            detail: `${removed.size > 0 ? `${did}; another ${spec.what}` : spec.what} may still appear; run cleanup again after ${clock(until)}`,
          };
        return left.length === 0
          ? { ok: true, detail: did }
          : {
              ok: false,
              detail: `${did}; still there: ${left.map((item) => `${item.id} "${item.label}"`).join(", ")}`,
            };
      } catch (error) {
        return {
          ok: false,
          detail: `cleanup failed${removed.size > 0 ? ` after removing ${[...removed].join(", ")}` : ""}: ${message(error)}`,
        };
      }
    },
  };
}

const title = (ctx: { run: string }) => `Halcyon eval ${ctx.run}`;

// ── ClickUp ────────────────────────────────────────────────────────────────

const clickup = <T>(
  ctx: FixtureContext,
  path: string,
  init: { method?: string; body?: string; once?: boolean } = {},
) =>
  request<T>(new URL(`${base(ctx.env, "CLICKUP", "https://api.clickup.com")}/api/v2${path}`), {
    ...init,
    headers: {
      authorization: ctx.env.VERIFY_CLICKUP_TOKEN!,
      "content-type": "application/json",
    },
  });

const CLICKUP_SEED = "badge order";

function clickupFixture(suffix: string, seed: boolean): Fixture {
  const list = (ctx: FixtureContext) => `/list/${part(ctx.env.VERIFY_CLICKUP_LIST_ID)}/task`;
  return tagged({
    needs: ["VERIFY_CLICKUP_TOKEN", "VERIFY_CLICKUP_LIST_ID"],
    what: "ClickUp task",
    find: async (ctx) => {
      const found: Found[] = [];
      for (let page = 0; ; page += 1) {
        if (page >= 50) throw new Error("the ClickUp list has more than 50 pages of tasks");
        const body = await clickup<{ tasks?: { id: string; name: string }[]; last_page?: boolean }>(
          ctx,
          `${list(ctx)}?include_closed=true&subtasks=true&page=${page}`,
        );
        const tasks = body.tasks ?? [];
        for (const task of tasks.filter((item) => item.name.includes(ctx.run)))
          found.push({
            id: task.id,
            label: task.name,
            own: task.name.startsWith(title(ctx)),
            problems: task.name === `${title(ctx)}: ${suffix}` ? [] : [`named "${task.name}"`],
          });
        if (body.last_page !== false || tasks.length === 0) return found;
      }
    },
    remove: (id, ctx) => removing(clickup(ctx, `/task/${part(id)}`, { method: "DELETE" })),
    ...(seed
      ? {
          seed: async (ctx: FixtureContext) =>
            (
              await clickup<{ id: string }>(ctx, list(ctx), {
                method: "POST",
                once: true,
                body: JSON.stringify({
                  name: `${title(ctx)}: ${suffix}`,
                  description: "Supplier: Marlow & Finch. Quantity: 340 badges.",
                }),
              })
            ).id,
        }
      : {}),
  });
}

// ── PostHog ────────────────────────────────────────────────────────────────

const posthogAnnotation = tagged({
  needs: ["VERIFY_POSTHOG_API_KEY", "VERIFY_POSTHOG_PROJECT_ID"],
  what: "PostHog annotation",
  find: async (ctx) => {
    type Annotation = {
      id: number;
      content?: string | null;
      scope?: string;
      deleted?: boolean;
      date_marker?: string | null;
    };
    const found: Found[] = [];
    const first = new URL(`${posthogPath(ctx)}?limit=100&search=${part(ctx.run)}`);
    let next: URL | null = first;
    for (let page = 0; next; page += 1) {
      if (page >= 50) throw new Error("PostHog lists more than 50 pages of annotations");
      const body: { results?: Annotation[]; next?: string | null } = await posthog(ctx, next);
      for (const item of body.results ?? []) {
        const content = item.content ?? "";
        if (item.deleted || !content.includes(ctx.run)) continue;
        const at = Date.parse(item.date_marker ?? "");
        const problems: string[] = [];
        if (content !== title(ctx)) problems.push(`says "${content.slice(0, 80)}"`);
        if (item.scope !== "project") problems.push(`its scope is ${item.scope}`);
        if (!(Math.abs(at - Date.now()) <= 2 * 24 * 60 * 60_000))
          problems.push(`it is dated ${item.date_marker ?? "never"}`);
        found.push({
          id: String(item.id),
          label: content,
          own: content.startsWith(title(ctx)),
          problems,
        });
      }
      next = body.next ? new URL(body.next, first) : null;
      if (next && next.origin !== first.origin)
        throw new Error(`PostHog's next page is on another host: ${next.host}`);
    }
    return found;
  },
  // The annotations API has no hard delete; the app deletes them the same way.
  remove: (id, ctx) =>
    removing(
      posthog(ctx, new URL(`${posthogPath(ctx)}${part(id)}/`), {
        method: "PATCH",
        body: JSON.stringify({ deleted: true }),
      }),
    ),
});

function posthogPath(ctx: FixtureContext): string {
  return `${base(ctx.env, "POSTHOG", "https://us.posthog.com")}/api/projects/${part(ctx.env.VERIFY_POSTHOG_PROJECT_ID)}/annotations/`;
}

function posthog<T>(ctx: FixtureContext, url: URL, init: { method?: string; body?: string } = {}) {
  return request<T>(url, {
    ...init,
    headers: {
      authorization: `Bearer ${ctx.env.VERIFY_POSTHOG_API_KEY}`,
      "content-type": "application/json",
    },
  });
}

// ── Cloudflare ─────────────────────────────────────────────────────────────

const cloudflare = <T>(ctx: FixtureContext, path: string, method = "GET") =>
  request<T>(
    new URL(
      `${base(ctx.env, "CLOUDFLARE", "https://api.cloudflare.com")}/client/v4/accounts/${part(ctx.env.VERIFY_CLOUDFLARE_ACCOUNT_ID)}/storage/kv/namespaces${path}`,
    ),
    { method, headers: { authorization: `Bearer ${ctx.env.VERIFY_CLOUDFLARE_API_TOKEN}` } },
  );

const cloudflareNamespace = tagged({
  needs: ["VERIFY_CLOUDFLARE_API_TOKEN", "VERIFY_CLOUDFLARE_ACCOUNT_ID"],
  what: "Cloudflare KV namespace",
  find: async (ctx) => {
    const found: Found[] = [];
    for (let page = 1; ; page += 1) {
      if (page > 50) throw new Error("Cloudflare lists more than 50 pages of namespaces");
      const body = await cloudflare<{ result?: { id: string; title: string }[] }>(
        ctx,
        `?per_page=100&page=${page}`,
      );
      const namespaces = body.result ?? [];
      for (const item of namespaces.filter((each) => each.title.includes(ctx.run)))
        found.push({
          id: item.id,
          label: item.title,
          own: item.title.startsWith(title(ctx)),
          problems: item.title === title(ctx) ? [] : [`titled "${item.title}"`],
        });
      if (namespaces.length < 100) return found;
    }
  },
  remove: (id, ctx) => removing(cloudflare(ctx, `/${part(id)}`, "DELETE")),
});

// ── Supabase ───────────────────────────────────────────────────────────────

export const SUPABASE_NOTE = "Integration check for {RUN}";

const supabaseRows = <T>(ctx: FixtureContext, query: string, method = "GET") => {
  const ref = ctx.env.VERIFY_SUPABASE_PROJECT_REF!;
  if (!/^[a-z0-9]+$/i.test(ref))
    throw new Error("VERIFY_SUPABASE_PROJECT_REF is not a project ref");
  const key = ctx.env.VERIFY_SUPABASE_SERVICE_KEY!;
  return request<T>(
    new URL(
      `${base(ctx.env, "SUPABASE", `https://${ref}.supabase.co`)}/rest/v1/halcyon_eval_notes?${query}`,
    ),
    {
      method,
      // New-style secret keys are not JWTs and go in `apikey` only.
      headers: {
        apikey: key,
        ...(key.startsWith("sb_") ? {} : { authorization: `Bearer ${key}` }),
      },
    },
  );
};

const supabaseNote = tagged({
  needs: ["VERIFY_SUPABASE_PROJECT_REF", "VERIFY_SUPABASE_SERVICE_KEY"],
  what: "Supabase row",
  find: async (ctx) => {
    const wanted = SUPABASE_NOTE.replaceAll("{RUN}", ctx.run);
    const rows = await supabaseRows<{ run: string; note: string | null }[]>(
      ctx,
      `select=run,note&or=(run.eq.${part(ctx.run)},note.ilike.*${part(ctx.run)}*)`,
    );
    return rows.map((row) => ({
      id: row.run,
      label: `${row.run}: ${row.note ?? ""}`,
      own: row.run === ctx.run,
      problems:
        row.run === ctx.run && row.note === wanted
          ? []
          : [`run "${row.run}" says "${row.note ?? ""}"`],
    }));
  },
  remove: async (id, ctx) => {
    if (id !== ctx.run) throw new Error(`${id} is not this run's row`);
    await supabaseRows(ctx, `run=eq.${part(id)}`, "DELETE");
  },
});

// ── Airtable ───────────────────────────────────────────────────────────────

/** The record the write row asks for. */
export const AIRTABLE_RECORD = {
  Name: "Halcyon eval {RUN}",
  Plan: "Starter",
  MRR: 19,
  Status: "Trial",
};
const AIRTABLE_TABLE = "Accounts";

/**
 * Airtable allows five requests a second on a base, then refuses all of them
 * for 30 seconds: with the usual 4-second poll, four a second and a 32-second wait.
 */
const airtablePace = new Pace(
  () => pollMs() / 16,
  () => pollMs() * 8,
);

const airtable = <T>(ctx: FixtureContext, path: string, method = "GET") =>
  request<T>(new URL(`${base(ctx.env, "AIRTABLE", "https://api.airtable.com")}/v0${path}`), {
    method,
    headers: { authorization: `Bearer ${ctx.env.VERIFY_AIRTABLE_TOKEN}` },
    pace: airtablePace,
  });

const airtableBase = (ctx: FixtureContext) => part(ctx.env.VERIFY_AIRTABLE_BASE_ID?.trim());
const airtableRecords = (ctx: FixtureContext) =>
  `/${airtableBase(ctx)}/${part(ctx.env.VERIFY_AIRTABLE_TABLE_ID?.trim())}`;

type AirtableField = {
  id: string;
  name: string;
  type?: string;
  options?: { choices?: { name: string }[] };
};
type AirtableTable = { id: string; name: string; fields: AirtableField[] };

/** Whether the field can hold the row's value as it is, so the check can compare it. */
function holds({ type, options }: AirtableField, value: string | number): boolean {
  if (typeof value === "number") return type === "number" || type === "currency";
  if (type === "singleSelect") return !!options?.choices?.some((item) => item.name === value);
  return type === "singleLineText" || type === "multilineText";
}

/** The test table's fields by id, once it is sure that the row's four are among them. */
async function airtableFieldIds(ctx: FixtureContext): Promise<Record<string, string>> {
  let body: { tables?: AirtableTable[] } | null;
  try {
    body = await airtable(ctx, `/meta/bases/${airtableBase(ctx)}/tables`);
  } catch (error) {
    if (!(error instanceof ServiceFailure && error.status === 403)) throw error;
    throw new Error(
      `VERIFY_AIRTABLE_TOKEN may not read the test base's tables; it needs the scope ` +
        `schema.bases:read and access to the base (${error.message})`,
      { cause: error },
    );
  }
  const tables = body?.tables;
  const readable = (field: { id?: unknown; name?: unknown } | null) =>
    typeof field?.id === "string" && typeof field.name === "string";
  if (
    !Array.isArray(tables) ||
    !tables.every((item) => Array.isArray(item?.fields) && item.fields.every(readable))
  )
    throw new Error("Airtable returned an unreadable table schema");
  const table = tables.find((item) => item.id === ctx.env.VERIFY_AIRTABLE_TABLE_ID?.trim());
  if (!table) throw new Error("VERIFY_AIRTABLE_TABLE_ID is not a table of the test base");
  if (table.name !== AIRTABLE_TABLE)
    throw new Error(`VERIFY_AIRTABLE_TABLE_ID is the table "${table.name}", not ${AIRTABLE_TABLE}`);
  const ids = new Set(table.fields.map((field) => field.id));
  const clash = table.fields.find((field) => ids.has(field.name));
  if (clash) throw new Error(`the Airtable field ${clash.id} is named like another field's id`);
  for (const [name, value] of Object.entries(AIRTABLE_RECORD)) {
    const same = table.fields.filter((field) => field.name.toLowerCase() === name.toLowerCase());
    if (same.length !== 1 || same[0]!.name !== name)
      throw new Error(`the Airtable table needs exactly one field named ${name}`);
    if (!holds(same[0]!, value))
      throw new Error(
        `the Airtable field ${name} (${same[0]!.type}) can't hold ${JSON.stringify(value)}; ` +
          (typeof value === "number"
            ? "make it a number or currency"
            : "make it plain text or a single select with that option"),
      );
  }
  return Object.fromEntries(table.fields.map((field) => [field.id, field.name]));
}

async function findAirtable(ctx: FixtureContext): Promise<Found[]> {
  type Listed = { records: { id: string; fields: Record<string, unknown> }[]; offset?: string };
  const found: Found[] = [];
  const filter = part(`FIND("${ctx.run}", {Name})`);
  let offset = "";
  for (let page = 0; page === 0 || offset; page += 1) {
    if (page >= 50) throw new Error("Airtable lists more than 50 pages of records");
    const body: Listed = await airtable(
      ctx,
      `${airtableRecords(ctx)}?filterByFormula=${filter}${offset ? `&offset=${part(offset)}` : ""}`,
    );
    for (const { id, fields } of body.records) {
      const name = String(fields.Name ?? "");
      if (!name.includes(ctx.run)) continue;
      found.push({
        id,
        label: name,
        own: name.startsWith(title(ctx)),
        problems: Object.entries(AIRTABLE_RECORD).flatMap(([field, value]) => {
          const wanted = typeof value === "string" ? value.replaceAll("{RUN}", ctx.run) : value;
          const stored = fields[field];
          // Spaces around a name are no difference to the approval either.
          return (typeof stored === "string" ? stored.trim() : stored) === wanted
            ? []
            : [`${field} is ${JSON.stringify(fields[field]) ?? "empty"}`];
        }),
      });
    }
    offset = body.offset ?? "";
  }
  return found;
}

const airtableListed = tagged({
  needs: ["VERIFY_AIRTABLE_TOKEN", "VERIFY_AIRTABLE_BASE_ID", "VERIFY_AIRTABLE_TABLE_ID"],
  what: "Airtable record",
  find: findAirtable,
  remove: async (id, ctx) => {
    try {
      await removing(airtable(ctx, `${airtableRecords(ctx)}/${part(id)}`, "DELETE"));
    } catch (error) {
      if (!(error instanceof ServiceFailure && error.status === 403)) throw error;
      // Airtable also answers 403 for a record that is already gone.
      const left = (await findAirtable(ctx)).filter((item) => item.own).map((item) => item.id);
      if (!left.includes(id)) return;
      throw new Error(
        `VERIFY_AIRTABLE_TOKEN may not delete ${left.join(", ")} (named for run ${ctx.run}); ` +
          `delete by hand in ${AIRTABLE_TABLE}, then run cleanup again to confirm`,
        { cause: error },
      );
    }
  },
});

const airtableRecord: Fixture = {
  ...airtableListed,
  setup: async (ctx) => {
    ctx.save("fieldIds", JSON.stringify(await airtableFieldIds(ctx)));
    await airtableListed.setup(ctx);
  },
};

// ── Sentry ─────────────────────────────────────────────────────────────────

type SentryIssue = {
  id: string;
  shortId?: string;
  title?: string;
  status?: string;
  metadata?: { type?: string };
};

const sentry = <T>(ctx: FixtureContext, path: string, method = "GET") =>
  request<T>(new URL(`${base(ctx.env, "SENTRY", "https://sentry.io")}/api/0${path}`), {
    method,
    headers: { authorization: `Bearer ${ctx.env.VERIFY_SENTRY_TOKEN}` },
  });

const sentryIssuePath = (ctx: FixtureContext, id: string) =>
  `/organizations/${part(ctx.env.VERIFY_SENTRY_ORG)}/issues/${part(id)}/`;

export const sentryErrorName = (run: string) => `HalcyonEval${run}Error`;
const isSeeded = (issue: SentryIssue, run: string) =>
  issue.metadata?.type === sentryErrorName(run) ||
  (issue.title ?? "").startsWith(sentryErrorName(run));

async function findSentryIssue(ctx: FixtureContext): Promise<SentryIssue | null> {
  const query = part(`halcyon_eval:${ctx.run}`);
  const issues = await sentry<SentryIssue[]>(
    ctx,
    `/organizations/${part(ctx.env.VERIFY_SENTRY_ORG)}/issues/?project=${part(ctx.vars.projectId)}&query=${query}`,
  );
  return issues.find((issue) => isSeeded(issue, ctx.run)) ?? null;
}

/** Sentry ingests events asynchronously: wait for this run's issue to appear. */
async function awaitSentryIssue(
  ctx: FixtureContext,
  attempts: number,
): Promise<SentryIssue | null> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await sleep(pollMs());
    const issue = await findSentryIssue(ctx);
    if (issue) return issue;
  }
  return null;
}

type Dsn = { origin: string; key: string; project: string };

function sentryDsn(env: PolicyEnv): Dsn {
  const dsn = URL.canParse(env.VERIFY_SENTRY_DSN!) ? new URL(env.VERIFY_SENTRY_DSN!) : null;
  const project = dsn?.pathname.replace(/^\/+|\/+$/g, "") ?? "";
  if (!dsn?.username || !/^\d+$/.test(project)) throw new Error("VERIFY_SENTRY_DSN is not a DSN");
  return { origin: `${dsn.protocol}//${dsn.host}`, key: dsn.username, project };
}

async function sendSentryEvent(ctx: FixtureContext, dsn: Dsn): Promise<void> {
  const eventId = randomBytes(16).toString("hex");
  const at = new Date().toISOString();
  const event = {
    event_id: eventId,
    timestamp: at,
    platform: "javascript",
    level: "error",
    environment: "integration-eval",
    fingerprint: [`halcyon-eval-${ctx.run}`],
    tags: { halcyon_eval: ctx.run },
    exception: {
      values: [{ type: sentryErrorName(ctx.run), value: `Synthetic error of eval run ${ctx.run}` }],
    },
  };
  await request(new URL(`${dsn.origin}/api/${dsn.project}/envelope/`), {
    method: "POST",
    headers: {
      "content-type": "application/x-sentry-envelope",
      "x-sentry-auth": `Sentry sentry_version=7, sentry_client=halcyon-eval/1.0, sentry_key=${dsn.key}`,
    },
    body: [{ event_id: eventId, sent_at: at }, { type: "event" }, event]
      .map((line) => `${JSON.stringify(line)}\n`)
      .join(""),
  });
}

const sentryIssue: Fixture = {
  needs: ["VERIFY_SENTRY_DSN", "VERIFY_SENTRY_TOKEN", "VERIFY_SENTRY_ORG"],
  setup: async (ctx) => {
    const dsn = sentryDsn(ctx.env);
    ctx.save("projectId", dsn.project);
    if (await findSentryIssue(ctx)) throw new Error("the run's Sentry issue already exists");
    ctx.save("eventSent", new Date().toISOString());
    try {
      await sendSentryEvent(ctx, dsn);
    } catch (error) {
      if (error instanceof ServiceFailure && error.refused) ctx.save("eventSent", "");
      throw error;
    }
    const issue = await awaitSentryIssue(ctx, 20);
    if (!issue) throw new Error("the seeded Sentry event did not become an issue in time");
    ctx.save("issueId", String(issue.id));
    if (issue.shortId) ctx.save("issueShortId", issue.shortId);
  },
  verify: async (ctx) => {
    const id = ctx.vars.issueId;
    if (!id) return { ran: false, ok: null, detail: "no seeded issue", error: true };
    try {
      for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
        if (attempt > 0) await sleep(pollMs() * attempt);
        const issue = await sentry<SentryIssue>(ctx, sentryIssuePath(ctx, id));
        if (issue.status === "resolved")
          return { ran: true, ok: true, detail: `issue ${id} resolved`, count: 1 };
      }
      return { ran: true, ok: false, detail: `issue ${id} is not resolved` };
    } catch (error) {
      return { ran: false, ok: null, detail: `verifier error: ${message(error)}`, error: true };
    }
  },
  cleanup: async (ctx) => {
    try {
      let id = ctx.vars.issueId;
      if (!id && !ctx.vars.eventSent) return { ok: true, detail: "nothing to remove" };
      id ??= (await awaitSentryIssue(ctx, 5))?.id;
      if (!id) {
        const until = doubtUntil(ctx.vars.eventSent);
        return until
          ? {
              ok: false,
              detail: `the event's issue may still appear; run cleanup again after ${clock(until)}`,
            }
          : { ok: true, detail: "the event never became an issue" };
      }
      const path = sentryIssuePath(ctx, id);
      const state = async (): Promise<SentryIssue | null> => {
        try {
          const issue = await sentry<SentryIssue>(ctx, path);
          return /delet/.test(issue.status ?? "") ? null : issue;
        } catch (error) {
          if (error instanceof ServiceFailure && error.status === 404) return null;
          throw error;
        }
      };
      const issue = await state();
      if (!issue) return { ok: true, detail: `issue ${id} is gone` };
      if (!isSeeded(issue, ctx.run))
        return { ok: false, detail: `issue ${id} is not this run's; left alone` };
      await removing(sentry(ctx, path, "DELETE"));
      for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
        if (attempt > 0) await sleep(pollMs() * attempt);
        if (!(await state())) return { ok: true, detail: `removed issue ${id}` };
      }
      return { ok: false, detail: `still there: issue ${id}` };
    } catch (error) {
      return { ok: false, detail: `cleanup failed: ${message(error)}` };
    }
  },
};

const FIXTURES: Record<string, Fixture> = {
  clickup_seed: clickupFixture(CLICKUP_SEED, true),
  clickup_task: clickupFixture("order lanyards", false),
  posthog_annotation: posthogAnnotation,
  cloudflare_namespace: cloudflareNamespace,
  supabase_note: supabaseNote,
  airtable_record: airtableRecord,
  sentry_issue: sentryIssue,
};

export function fixtureOf(testCase: Pick<EvalCase, "fixture">): Fixture | null {
  if (!testCase.fixture) return null;
  const fixture = FIXTURES[testCase.fixture];
  if (!fixture) throw new Error(`unknown fixture ${testCase.fixture}`);
  return fixture;
}

/** The variables a row can't run without that are not set. */
export function missingNeeds(testCase: EvalCase, env: PolicyEnv = process.env): string[] {
  const names = new Set([
    ...(fixtureOf(testCase)?.needs ?? []),
    ...(testCase.allow ?? []).flatMap((rule) => rule.needs ?? []),
    ...(testCase.identity ?? []).map((item) => item.variable),
  ]);
  return [...names].filter((name) => !env[name]?.trim());
}

/** Why a row can't run with these variables: some are not set, or can't be what they stand for. */
export function setupProblems(testCase: EvalCase, env: PolicyEnv = process.env): string[] {
  const missing = missingNeeds(testCase, env);
  return [
    ...(missing.length > 0 ? [`set ${missing.join(", ")}`] : []),
    ...invalidSettings(testCase.identity ?? [], env),
  ];
}
