// 2185 moves subscription_effective_settings from LANGUAGE sql to PL/pgSQL so a
// connection keeps its plan. These tests hold it to the 0977 definition's
// answers, under the restricted application role and row security.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";

setDefaultTimeout(180_000);
const realDb = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const pgTest = realDb ? test : test.skip;
const NAME = "subscription_effective_settings";
const MIGRATION = "../drizzle/2185_subscription_settings_keep_their_plan.sql";
let shared: OwnerMigratedTestDatabase;
let admin: postgres.Sql;
let app: postgres.Sql;

/** The function as 0977 created it, under another name or schema. */
function originalDefinition(create: string, schema = "public"): string {
  const baseline = readFileSync(
    new URL("../drizzle/0977_baseline_01.sql", import.meta.url),
    "utf8",
  );
  const start = baseline.indexOf(`CREATE FUNCTION ${NAME}(`);
  const body = baseline.indexOf("$$", start);
  const end = baseline.indexOf("$$;", body + 2) + 3;
  expect(start).toBeGreaterThan(0);
  return baseline
    .slice(start, end)
    .replace(`CREATE FUNCTION ${NAME}(`, create)
    .replaceAll("{{schema}}", schema);
}

async function attributes(sql: postgres.Sql, name: string) {
  const [row] = await sql`
    select language.lanname as language, provolatile as volatility, prosecdef as definer,
      proparallel as parallel, proisstrict as strict, proowner::regrole::text as owner,
      pg_get_function_arguments(proc.oid) as arguments, prorettype::regtype::text as result,
      (select array_agg(setting order by setting) from unnest(proconfig) setting) as settings,
      proacl::text as grants
    from pg_proc proc join pg_language language on language.oid = prolang
    where proc.oid = to_regprocedure(${`${name}(uuid,uuid)`})`;
  return row!;
}

beforeAll(async () => {
  if (!realDb) return;
  const acquired = await acquireOwnerMigratedTestDatabase("subscription-settings-plan");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  admin = shared.admin as unknown as postgres.Sql;
  await migrate(shared.ownerUrl);
  await provisionRoles(shared.adminUrl, { appPassword: shared.appPassword });
  await admin.unsafe(originalDefinition(`CREATE FUNCTION ${NAME}_before(`));
  await admin.unsafe(`grant execute on function ${NAME}_before(uuid, uuid) to opengeni_app`);
  const url = new URL(shared.ownerUrl);
  url.username = "opengeni_app";
  url.password = shared.appPassword;
  app = postgres(url.toString(), { max: 1 });
}, 600_000);

afterAll(async () => {
  await app?.end();
  await shared?.release();
}, 180_000);

function random(seed: number) {
  let state = seed;
  return () => {
    state = (Math.imul(state ^ (state >>> 15), 1 | state) + 0x6d2b79f5) | 0;
    return ((state ^ (state >>> 14)) >>> 0) / 4294967296;
  };
}

pgTest("answers exactly as the 0977 definition for every shape of settings", async () => {
  const next = random(2185);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!;
  const some = <T>(values: readonly T[]): T[] => values.filter(() => next() < 0.5);
  const providers = ["codex", "claude", "xai", "retired"];
  const byProvider = (value: () => unknown) =>
    Object.fromEntries(some(providers).map((provider) => [provider, value()]));
  const rotation = () =>
    byProvider(() => pick([{ mode: "primary_first" }, { mode: "balanced" }, { mode: null }, {}]));
  const providerSettings = () =>
    byProvider(() => ({
      ...(next() < 0.4
        ? { inferenceSource: pick(["workspace", "organization", "automatic"]) }
        : {}),
      ...(next() < 0.4 ? { useOrganizationAccounts: next() < 0.5 } : {}),
      ...(next() < 0.4 ? { enabled: next() < 0.5 } : {}),
    }));
  const fallback = () => byProvider(() => some(["codex", "claude", "gateway"]));
  const locks = [
    "rotation",
    "providers",
    "crossProviderFailover",
    "fallbackOrder",
    "personalConnectionsAllowed",
    "personalFallbackAllowed",
  ];
  const maybe = <T>(value: T): T | null => (next() < 0.4 ? null : value);
  const cases: { accountId: string; workspaceId: string; organization: boolean }[] = [];
  await admin.begin(async (tx) => {
    // Rows the triggers would tidy (an override of a locked setting) and
    // references that do not exist must also read the same.
    await tx`set local session_replication_role = replica`;
    for (let index = 0; index < 400; index += 1) {
      const accountId = crypto.randomUUID();
      const workspaceId = crypto.randomUUID();
      const organization = next() < 0.92;
      cases.push({ accountId, workspaceId, organization });
      const connection = () => maybe(crypto.randomUUID());
      if (organization) {
        await tx`insert into subscription_settings (account_id, workspace_id, rotation, providers,
            cross_provider_failover, fallback_order, personal_connections_allowed,
            personal_fallback_allowed, locked_settings, codex_primary_connection_id,
            claude_primary_connection_id, xai_primary_connection_id)
          values (${accountId}, null, ${tx.json(rotation() as never)},
            ${tx.json(providerSettings() as never)}, ${next() < 0.5},
            ${tx.json(fallback() as never)}, ${next() < 0.5}, ${next() < 0.5},
            ${next() < 0.5 ? [] : some(locks)}, ${connection()}, ${connection()}, ${connection()})`;
      }
      if (next() < 0.7) {
        const json = (value: unknown) => (next() < 0.3 ? null : tx.json(value as never));
        await tx`insert into subscription_settings (account_id, workspace_id, rotation, providers,
            cross_provider_failover, fallback_order, personal_connections_allowed,
            personal_fallback_allowed, codex_primary_connection_id,
            claude_primary_connection_id, xai_primary_connection_id)
          values (${accountId}, ${workspaceId}, ${json(rotation())}, ${json(providerSettings())},
            ${maybe(next() < 0.5)}, ${json(fallback())}, ${maybe(next() < 0.5)},
            ${maybe(next() < 0.5)}, ${connection()}, ${connection()}, ${connection()})`;
      }
    }
  });
  const answers = new Set<string>();
  let nulls = 0;
  // One connection throughout, so every answer after the first uses a kept plan.
  for (const [index, { accountId, workspaceId, organization }] of cases.entries()) {
    const other = cases[(index + 1) % cases.length]!;
    // Its own scope, the organization's, another tenant's, and none.
    for (const scope of [
      { accountId, workspaceId },
      { accountId, workspaceId: "" },
      other,
      { accountId: "", workspaceId: "" },
    ]) {
      const row = await app.begin(async (tx) => {
        await tx`select set_config('opengeni.account_id', ${scope.accountId}, true),
          set_config('opengeni.workspace_id', ${scope.workspaceId}, true)`;
        const [result] = await tx`
          select subscription_effective_settings(${accountId}, ${workspaceId})::text as after,
            subscription_effective_settings_before(${accountId}, ${workspaceId})::text as before`;
        return result!;
      });
      expect(row.after).toBe(row.before);
      if (scope.accountId !== accountId || !organization) expect(row.after).toBeNull();
      else if (scope.workspaceId) expect(row.after).not.toBeNull();
      if (row.after === null) nulls += 1;
      else answers.add(row.after);
    }
  }
  expect(answers.size).toBeGreaterThan(300);
  expect(nulls).toBeGreaterThan(800);
});

pgTest("a kept plan follows a change of role and of settings", async () => {
  const accountId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  await admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`insert into subscription_settings (account_id, rotation, providers,
        cross_provider_failover, fallback_order, personal_connections_allowed,
        personal_fallback_allowed) values (${accountId}, '{}', '{}', false, '{}', true, false)`;
  });
  const connection = await admin.reserve();
  try {
    const read = async () =>
      (
        await connection`select subscription_effective_settings(${accountId}, ${workspaceId}) as s`
      )[0]!.s;
    const failover = async () => (await read())?.values.crossProviderFailover;
    // Planned first by a superuser, whom row security does not restrict.
    expect(await failover()).toBe(false);
    await connection`set role opengeni_app`;
    expect(await read()).toBeNull();
    await connection`select set_config('opengeni.account_id', ${accountId}, false)`;
    expect(await failover()).toBe(false);
    await connection`reset role`;
    await connection`update subscription_settings set cross_provider_failover = true
      where account_id = ${accountId}`;
    await connection`set role opengeni_app`;
    expect(await failover()).toBe(true);
    await connection`select set_config('opengeni.account_id', ${crypto.randomUUID()}, false)`;
    expect(await read()).toBeNull();
  } finally {
    await connection`reset all`;
    await connection`reset role`;
    connection.release();
  }
});

pgTest("one plan is kept per connection, from the first call, where 0977 kept none", async () => {
  const own = postgres(shared.adminUrl, { max: 1 });
  try {
    // pg_backend_memory_contexts names each saved plan by the start of its query. The
    // second condition leaves out this read itself.
    const kept = async () =>
      (
        await own`select name from pg_backend_memory_contexts
          where name = 'CachedPlan' and ident like '%WITH org AS (%FROM subscription_settings%'
            and ident not like '%pg_backend_memory_contexts%'`
      ).length;
    const call = async (name: string) =>
      await own.unsafe(`select ${name}(gen_random_uuid(), gen_random_uuid())`);
    for (let index = 0; index < 8; index += 1) await call(`${NAME}_before`);
    expect(await kept()).toBe(0);
    await call(NAME);
    expect(await kept()).toBe(1);
    for (let index = 0; index < 20; index += 1) await call(NAME);
    expect(await kept()).toBe(1);
    // The setting stays inside the function.
    expect((await own`show plan_cache_mode`)[0]!.plan_cache_mode).toBe("auto");
  } finally {
    await own.end();
  }
});

pgTest("only the language and the plan setting change, in whichever schema it lives", async () => {
  const migration = readFileSync(new URL(MIGRATION, import.meta.url), "utf8");
  await admin.begin(async (tx) => {
    const sql = tx as unknown as postgres.Sql;
    await tx`create schema elsewhere`;
    await tx`create table elsewhere.subscription_settings (like public.subscription_settings)`;
    await tx`set local search_path = elsewhere, opengeni_private`;
    await tx.unsafe(originalDefinition(`CREATE FUNCTION ${NAME}(`, "elsewhere"));
    await tx.unsafe(`grant execute on function elsewhere.${NAME}(uuid, uuid) to opengeni_app`);
    const before = await attributes(sql, `elsewhere.${NAME}`);
    const publicBefore = await attributes(sql, `public.${NAME}`);
    await tx.unsafe(migration);
    const after = await attributes(sql, `elsewhere.${NAME}`);
    expect(before.language).toBe("sql");
    expect(after).toEqual({
      ...before,
      language: "plpgsql",
      settings: ["plan_cache_mode=force_generic_plan", ...(before.settings as string[])],
    });
    expect((after.settings as string[]).some((value) => value.includes("elsewhere"))).toBe(true);
    // Running it again changes nothing.
    await tx.unsafe(migration);
    expect(await attributes(sql, `elsewhere.${NAME}`)).toEqual(after);
    expect(await attributes(sql, `public.${NAME}`)).toEqual(publicBefore);
    await tx`drop schema elsewhere cascade`;
  });
  const installed = await attributes(admin, NAME);
  expect(installed.language).toBe("plpgsql");
  expect(installed.definer).toBe(false);
  expect(installed.volatility).toBe("s");
});
