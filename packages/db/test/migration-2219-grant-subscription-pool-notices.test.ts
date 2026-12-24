import { expect, test } from "bun:test";
import postgres from "postgres";
import { acquireOwnerMigratedTestDatabase, recordTestRoleOwner } from "@opengeni/testing/shared-pg";
import { migrate } from "../src/migrate";

const signatures = [
  "claim_subscription_pool_notice_sweep_v1(integer)",
  "sync_subscription_pool_notice_v1(uuid, text, text, uuid, uuid[], text, timestamptz, timestamptz, text, text, text, jsonb)",
];
const routines = signatures.map((signature) => `opengeni_private.${signature}`);

test("2219 grants the subscription pool check and its notice to every configured role without PUBLIC", async () => {
  const owned = await acquireOwnerMigratedTestDatabase("subscription-pool-notices-grant");
  if (!owned) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL is required");
    return;
  }
  const owner = postgres(owned.ownerUrl, { max: 1 });
  const roles: string[] = [];
  try {
    await migrate(owned.ownerUrl);
    for (let index = 0; index < 2; index++) {
      const role = `migration_2219_${crypto.randomUUID().replaceAll("-", "")}`;
      await owned.admin.unsafe(`CREATE ROLE "${role}" NOSUPERUSER NOBYPASSRLS`);
      roles.push(role);
      await recordTestRoleOwner(owned.admin, role);
    }
    const source = await Bun.file(
      new URL("../drizzle/2219_grant_subscription_pool_notices.sql", import.meta.url),
    ).text();
    expect(source).toStartWith("-- deployment-mode: rolling");
    expect(source).not.toMatch(/\b(DROP|REVOKE)\b/i);
    // Start from 2111's withheld state, then replay as the non-superuser
    // migration owner. Missing roles are ignored and duplicates are harmless.
    await owner.unsafe(`REVOKE EXECUTE ON FUNCTION ${routines.join(", ")} FROM opengeni_app`);
    await owner`select set_config('opengeni.migration_application_roles', ${JSON.stringify([
      ...roles,
      roles[0],
      "missing_subscription_pool_role",
    ])}, false)`;
    await owner.unsafe(source);
    await owner.unsafe(source);
    for (const role of ["opengeni_app", ...roles]) {
      for (const routine of routines) {
        const [row] = await owned.admin`
          select has_function_privilege(${role}, p.oid, 'EXECUTE') as granted,
            exists (
              select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
              where acl.grantee = 0 and acl.privilege_type = 'EXECUTE'
            ) as public_execute
          from pg_proc p where p.oid = ${routine}::regprocedure`;
        expect(row).toEqual({ granted: true, public_execute: false });
      }
    }
  } finally {
    await owner.end();
    for (const role of roles) {
      await owned.admin.unsafe(`REVOKE EXECUTE ON FUNCTION ${routines.join(", ")} FROM "${role}"`);
      await owned.admin.unsafe(`DROP ROLE "${role}"`);
    }
    await owned.release();
  }
}, 180_000);
