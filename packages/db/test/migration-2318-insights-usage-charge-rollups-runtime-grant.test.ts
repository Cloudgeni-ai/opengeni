import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { acquireOwnerMigratedTestDatabase, recordTestRoleOwner } from "@opengeni/testing/shared-pg";
import { createDb } from "../src/database";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
import { assertRuntimeDatabaseReadiness } from "../src/runtime-posture";

const signature = "opengeni_private.maintain_insights_usage_charge_rollups_v1(integer,boolean)";
const helper = "opengeni_insights_internal.insights_usage_charge_backfill_step(uuid,uuid,integer)";
const migration = "2318_insights_usage_charge_rollups_runtime_grant.sql";

test("2318 activates the fold only for configured roles, atomically and after migration", async () => {
  const owned = await acquireOwnerMigratedTestDatabase("charge-rollup-grant");
  if (!owned) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  const owner = postgres(owned.ownerUrl, { max: 1 });
  const dir = await mkdtemp(join(tmpdir(), "charge-rollup-grant-"));
  const roles: string[] = [];
  const shipped = join(import.meta.dir, "../drizzle");
  const provision = () =>
    provisionRoles(owned.adminUrl, { appPassword: owned.appPassword, rlsStrategy: "force" });
  const granted = async (role: string) =>
    (
      await owned.admin`select has_function_privilege(${role}, ${signature}::regprocedure, 'EXECUTE') as allowed`
    )[0]!.allowed;
  try {
    for (const file of await readdir(shipped)) {
      if (file.endsWith(".sql") && file < migration)
        await symlink(join(shipped, file), join(dir, file));
    }
    await migrate(owned.ownerUrl, undefined, { migrationsDirectory: dir });
    await provision();
    expect(await granted("opengeni_app")).toBe(false);
    // This release starts on a database without 2318 and waits for the grant.
    const appUrl = new URL(owned.adminUrl);
    appUrl.username = "opengeni_app";
    appUrl.password = owned.appPassword;
    const app = createDb(appUrl.toString());
    try {
      const { degraded } = await assertRuntimeDatabaseReadiness(app.db, {
        rlsStrategy: "force",
        targetSchema: "public",
      });
      expect(degraded).toContain(
        "runtime role lacks EXECUTE on private routine maintain_insights_usage_charge_rollups_v1(integer, boolean)",
      );
    } finally {
      await app.close();
    }
    const definition = async (routine = helper) =>
      (await owner`select pg_get_functiondef(${routine}::regprocedure) as body`)[0]!.body;
    const before = await definition();
    const workerBefore = await definition(signature);
    for (let i = 0; i < 3; i++) {
      const role = `rollup-${crypto.randomUUID()}`;
      await owned.admin.unsafe(`CREATE ROLE "${role}" NOSUPERUSER NOBYPASSRLS`);
      roles.push(role);
      await recordTestRoleOwner(owned.admin, role);
    }
    const source = await Bun.file(join(shipped, migration)).text();
    const rollback = new Error("rollback");
    await expect(
      owner.begin(async (tx) => {
        await tx.unsafe(source);
        expect(
          (await tx`select pg_get_functiondef(${helper}::regprocedure) as body`)[0]!.body,
        ).not.toBe(before);
        expect(
          (
            await tx`select has_function_privilege('opengeni_app', ${signature}::regprocedure, 'EXECUTE') as allowed`
          )[0]!.allowed,
        ).toBe(true);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await definition()).toBe(before);
    expect(await definition(signature)).toBe(workerBefore);
    expect(await granted("opengeni_app")).toBe(false);
    await symlink(join(shipped, migration), join(dir, migration));
    await migrate(owned.ownerUrl, undefined, {
      migrationsDirectory: dir,
      applicationDatabaseRoles: [...roles.slice(0, 2), "absent_rollup_role"],
    });
    expect(await granted("opengeni_app")).toBe(false);
    expect(await Promise.all(roles.map(granted))).toEqual([true, true, false]);
    // An owner needs no grant to have been folding, so the first pause must wait.
    expect(
      (await owner`select unsettled_since from opengeni_private.insights_usage_fold_control`)[0]!
        .unsettled_since,
    ).toBeInstanceOf(Date);
    const guarded = await definition();
    const workerGuarded = await definition(signature);
    expect(guarded).not.toBe(before);
    expect(workerGuarded).not.toBe(workerBefore);
    await owner.begin(async (tx) => {
      await tx`select set_config('opengeni.migration_application_roles',${JSON.stringify(roles.slice(0, 2))},true)`;
      await tx.unsafe(source);
    });
    expect(await definition()).toBe(guarded);
    expect(await definition(signature)).toBe(workerGuarded);
    expect(await granted("opengeni_app")).toBe(false);
    const [acl] =
      await owned.admin`select bool_or(a.grantee=0) as public, bool_or(a.is_grantable) as grantable
      from pg_proc p cross join lateral aclexplode(p.proacl) a
      where p.oid=${signature}::regprocedure and a.grantee<>p.proowner and a.privilege_type='EXECUTE'`;
    expect(acl).toEqual({ public: false, grantable: false });
    // A runtime created after migration gets the same grant by provisioning.
    await provision();
    expect(await granted("opengeni_app")).toBe(true);
    expect(
      (
        await owned.admin`select has_function_privilege('opengeni_app',${helper}::regprocedure,'EXECUTE') as allowed`
      )[0]!.allowed,
    ).toBe(false);
    expect(await granted(roles[2]!)).toBe(false);
  } finally {
    await owner.end();
    for (const role of roles) {
      await owned.admin.unsafe(`DROP OWNED BY "${role}"`);
      await owned.admin.unsafe(`DROP ROLE "${role}"`);
    }
    await owned.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 300_000);
