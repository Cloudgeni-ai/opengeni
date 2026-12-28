import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import type postgres from "postgres";
import { bootstrapWorkspace, createDb, createSession, type DbClient } from "../src";

// sessions_owner_policies_to_owner declares nine owner-only policies of sessions
// TO the owner instead of PUBLIC. Every role must read and write exactly what
// it did before, and the runtime role's plans must no longer carry them. The
// owner here is NOSUPERUSER NOBYPASSRLS, so the policies bind it too.

const SCHEMA = "session_policy_data";
const MIGRATION = readFileSync(
  join(import.meta.dir, "../drizzle/2150_sessions_owner_policies_to_owner.sql"),
  "utf8",
);
const POLICIES = [
  "organization_tenancy_inventory_capability_read",
  "organization_tenancy_parity_capability_read",
  "personal_document_authority_capability_read",
  "scoped_compute_capability_insert",
  "scoped_compute_capability_read",
  "scoped_compute_capability_update",
  "session_tenancy_fence_inventory_read",
  "session_tenancy_fenced_owner_read",
  "sessions_automatic_title_quarantine_v1",
];
// Declared for everyone on purpose: it keeps the row filter an OR (see the migration).
const KEPT_FOR_EVERYONE = "session_ownership_capability_write";

type Tx = postgres.TransactionSql;
type Workspace = { accountId: string; workspaceId: string; subjectId: string };
let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;
let mine: Workspace;
let other: Workspace;

async function workspace(): Promise<Workspace> {
  const id = crypto.randomUUID();
  const subjectId = `user:${id}`;
  const created = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: id,
    accountName: "Session policies",
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: "Session policies",
    subjectId,
  });
  const { accountId, workspaceId } = created.workspaceGrants[0]!;
  for (const title of ["first", "second"]) {
    await createSession(client.db, {
      accountId,
      workspaceId,
      initialMessage: title,
      resources: [],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    } as Parameters<typeof createSession>[1]);
  }
  return { accountId, workspaceId, subjectId };
}

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("sessions-owner-policies", SCHEMA);
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2, searchPath: shared.schema });
  mine = await workspace();
  other = await workspace();
  // The second chat of each workspace is private to its person; every chat has one event.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`set local application_name = 'opengeni-lossless-v1-session-variable-sets-v1'`;
    for (const { accountId, workspaceId, subjectId } of [mine, other]) {
      const [member] = await tx<{ id: string }[]>`
        insert into organization_memberships (account_id, subject_id, status, personal_workspace_id)
        values (${accountId}, ${subjectId}, 'active', ${workspaceId})
        on conflict (account_id, subject_id) do update
          set status = 'active', personal_workspace_id = excluded.personal_workspace_id
        returning id`;
      const hidden = await tx`
        update sessions set visibility = 'user_private',
          owner_organization_membership_id = ${member!.id}, owner_subject_id = ${subjectId}
        where workspace_id = ${workspaceId} and initial_message = 'second' returning id`;
      expect(hidden).toHaveLength(1);
      await tx`insert into session_events (session_id, sequence, type, account_id, workspace_id)
        select id, 1000, 'test.event', account_id, workspace_id from sessions
        where workspace_id = ${workspaceId}`;
    }
  });
}, 300_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

class Rollback extends Error {}

/** Run `body` as the superuser in one transaction and roll it back. */
async function rolledBack<T>(body: (tx: Tx) => Promise<T>): Promise<T> {
  let result: T | undefined;
  await shared.admin
    .begin(async (tx) => {
      await tx`set local application_name = 'opengeni-lossless-v1-session-variable-sets-v1'`;
      result = await body(tx);
      throw new Rollback();
    })
    .catch((error) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return result as T;
}

const asPublic = async (tx: Tx) => {
  for (const policy of POLICIES) await tx.unsafe(`alter policy "${policy}" on sessions to public`);
};

const readPolicies = (tx: Tx) => tx<
  { name: string; roles: string; body: string }[]
>`select polname as name,
    coalesce((select string_agg(rolname, ',' order by rolname) from pg_roles
      where oid = any(polroles)), 'public') as roles,
    concat_ws(' | ', polcmd, polpermissive::text, pg_get_expr(polqual, polrelid),
      pg_get_expr(polwithcheck, polrelid)) as body
  from pg_policy where polrelid = 'sessions'::regclass order by polname`;

const scope = (settings: Record<string, string>) => async (tx: Tx) => {
  for (const [name, value] of Object.entries(settings))
    await tx`select set_config(${`opengeni.${name}`}, ${value}, true)`;
};
const capability = (table: string, kind?: string) => async (tx: Tx) => {
  await tx.unsafe(
    `insert into opengeni_private.${table} (backend_pid, transaction_id${kind ? ", capability_kind" : ""})
     values (pg_backend_pid(), pg_current_xact_id()${kind ? `, '${kind}'` : ""})`,
  );
};

/** What a transaction may have set or opened before it reads or writes sessions. */
const situations = (): Record<string, (tx: Tx) => Promise<unknown>> => {
  const { accountId, workspaceId, subjectId } = mine;
  const tenant = { account_id: accountId, workspace_id: workspaceId };
  return {
    nothing: async () => undefined,
    workspace: scope(tenant),
    member: scope({ ...tenant, subject_id: subjectId }),
    "someone else": scope({ ...tenant, subject_id: other.subjectId }),
    "a foreign workspace": scope({ ...tenant, account_id: other.accountId }),
    "title quarantine": scope({ automatic_session_title_quarantine_v1: "1" }),
    inventory: capability("organization_tenancy_inventory_capabilities"),
    parity: capability("organization_tenancy_parity_capabilities"),
    documents: capability("personal_document_authority_capabilities", "resolve"),
    "compute read": capability("scoped_compute_capabilities", "read"),
    "compute write": capability("scoped_compute_capabilities", "write"),
    ownership: capability("session_ownership_capabilities"),
  };
};

const STATEMENTS = {
  read: "select id::text from sessions",
  "read children": "select session_id::text as id from session_events",
  lock: "select id::text from sessions for update",
  update: "update sessions set title = 'changed' returning id::text",
  move: `update sessions set workspace_id = gen_random_uuid() returning id::text`,
  delete: "delete from sessions returning id::text",
  copy: `insert into sessions select (jsonb_populate_record(null::sessions,
    to_jsonb(s) || jsonb_build_object('id', gen_random_uuid()))).* from sessions s returning 'copied' as id`,
};

/** Every statement's rows, or the error that refused it, per role and situation. */
async function access(tx: Tx): Promise<Record<string, string>> {
  const seen: Record<string, string> = {};
  // Policies alone decide here: no trigger or foreign key refuses first.
  await tx`set local session_replication_role = replica`;
  for (const [situation, prepare] of Object.entries(situations()))
    for (const role of ["opengeni_app", shared.ownerRole])
      for (const [name, statement] of Object.entries(STATEMENTS)) {
        const key = `${role === "opengeni_app" ? "runtime" : "owner"}, ${situation}: ${name}`;
        await tx
          .savepoint(async (step) => {
            await prepare(step as unknown as Tx);
            await step.unsafe(`set local role "${role}"`);
            const rows = await step.unsafe<{ id: string }[]>(statement);
            seen[key] = JSON.stringify(rows.map((row) => row.id).sort());
            throw new Rollback();
          })
          .catch((error) => {
            if (error instanceof Rollback) return;
            seen[key] = `refused: ${(error as Error).message}`;
          });
      }
  return seen;
}

test("the migration changes who a policy is for and nothing else, once", async () => {
  await rolledBack(async (tx) => {
    const shipped = await readPolicies(tx);
    await asPublic(tx);
    const before = await readPolicies(tx);
    expect(before.filter((p) => POLICIES.includes(p.name)).map((p) => p.roles)).toEqual(
      POLICIES.map(() => "public"),
    );
    await tx.unsafe(`set local role "${shared.ownerRole}"`);
    for (let run = 0; run < 2; run++) {
      await tx.unsafe(MIGRATION);
      const after = await readPolicies(tx);
      expect([...after]).toEqual([...shipped]);
      expect(after.map(({ name, body }) => ({ name, body }))).toEqual(
        before.map(({ name, body }) => ({ name, body })),
      );
      expect(after.filter((p) => POLICIES.includes(p.name)).map((p) => p.roles)).toEqual(
        POLICIES.map(() => shared.ownerRole),
      );
    }
  });
});

test("a policy that is more than the owner condition stops the migration", async () => {
  for (const using of [
    "CURRENT_USER = 'someone_else' AND id IS NOT NULL",
    `(CURRENT_USER = '${shared.ownerRole}' AND id IS NOT NULL) OR visibility = 'workspace_shared'`,
    `NOT (CURRENT_USER = '${shared.ownerRole}')`,
  ])
    await expect(
      rolledBack(async (tx) => {
        await asPublic(tx);
        await tx.unsafe(
          `alter policy "scoped_compute_capability_read" on sessions using (${using})`,
        );
        await tx.unsafe(MIGRATION);
      }),
    ).rejects.toThrow("scoped_compute_capability_read on sessions is not an owner-only");
});

test("the runtime role and the owner read and write the same rows as before", async () => {
  const before = await rolledBack(async (tx) => {
    await asPublic(tx);
    return access(tx);
  });
  const after = await rolledBack(access);
  expect(after).toEqual(before);

  // The comparison means something: workspaces, people and capabilities differ in it.
  const rows = (key: string) => {
    expect(after[key]).toStartWith("[");
    return JSON.parse(after[key]!) as string[];
  };
  expect(rows("runtime, nothing: read")).toHaveLength(0);
  expect(rows("runtime, workspace: read")).toHaveLength(2);
  expect(rows("runtime, member: update")).toHaveLength(2);
  expect(rows("runtime, member: read children")).toHaveLength(2);
  expect(rows("runtime, someone else: read")).toHaveLength(1);
  expect(rows("runtime, someone else: read children")).toHaveLength(1);
  expect(rows("runtime, a foreign workspace: read")).toHaveLength(0);
  expect(rows("runtime, ownership: read")).toHaveLength(0);
  expect(rows("owner, nothing: read")).toHaveLength(0);
  expect(rows("owner, title quarantine: update")).toHaveLength(4);
  for (const open of ["inventory", "parity", "documents", "compute read", "ownership"])
    expect(rows(`owner, ${open}: read`)).toHaveLength(4);
  expect(rows("owner, compute read: update")).toHaveLength(0);
  expect(rows("owner, compute write: update")).toHaveLength(4);
  expect(rows("owner, compute write: copy")).toHaveLength(4);
  expect(after["runtime, member: move"]).toContain("row-level security policy");
}, 120_000);

test("the runtime role's plans no longer carry the owner's policies", async () => {
  const OWNER_ONLY =
    /scoped_compute_policy_capability_active|organization_tenancy_(?:inventory|parity)_capability_active|personal_document_authority_capability_active/g;
  const plans = (tx: Tx) =>
    tx.unsafe("set local role opengeni_app").then(async () => {
      const found: { statement: string; ownerOnly: number }[] = [];
      for (const statement of ["select id from sessions", "select id from session_events"]) {
        const plan = await tx.unsafe<{ "QUERY PLAN": string }[]>(`explain (verbose) ${statement}`);
        const text = plan.map((line) => line["QUERY PLAN"]).join("\n");
        found.push({ statement, ownerOnly: text.match(OWNER_ONLY)?.length ?? 0 });
      }
      return found;
    });
  const before = await rolledBack(async (tx) => {
    await asPublic(tx);
    return plans(tx);
  });
  for (const plan of before) expect(plan.ownerOnly).toBeGreaterThan(3);
  for (const plan of await rolledBack(plans)) expect(plan.ownerOnly).toBe(0);
});

test("row security of sessions gives the runtime role's reads no index condition", async () => {
  // Otherwise a read may walk a whole workspace by it instead of using its own condition.
  const conditions = (tx: Tx) =>
    tx.unsafe("set local role opengeni_app; set local enable_seqscan = off").then(async () => {
      const found: string[] = [];
      for (const statement of ["select id from sessions", "update sessions set title = 'x'"]) {
        const plan = await tx.unsafe<{ "QUERY PLAN": string }[]>(`explain ${statement}`);
        found.push(
          ...plan.map((line) => line["QUERY PLAN"]).filter((line) => /Index Cond/.test(line)),
        );
      }
      return found.filter((line) => line.includes("current_setting"));
    });
  expect(await rolledBack(conditions)).toEqual([]);
  const without = await rolledBack(async (tx) => {
    await tx.unsafe(`alter policy "${KEPT_FOR_EVERYONE}" on sessions to "${shared.ownerRole}"`);
    return conditions(tx);
  });
  expect(without).not.toEqual([]);
});

test("one owner-only policy of sessions is declared for everyone", async () => {
  const everyone = await shared.admin<{ name: string }[]>`
    select polname as name from pg_policy
    where polrelid = 'sessions'::regclass and polpermissive and polroles = '{0}'
      and coalesce(pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid))
        ~ '^[(]+CURRENT_USER([)]::text)? = '`;
  expect(everyone.map((policy) => policy.name)).toEqual([KEPT_FOR_EVERYONE]);
});
