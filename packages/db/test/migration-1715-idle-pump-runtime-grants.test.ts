import { expect, test } from "bun:test";
import postgres from "postgres";
import { acquireOwnerMigratedTestDatabase, recordTestRoleOwner } from "@opengeni/testing/shared-pg";
import { migrate } from "../src/migrate";

const signatures = [
  "opengeni_private.queue_earliest_due_v1(text)",
  "opengeni_private.slack_interaction_delivery_open_v1()",
];

test("1715 grants the idle pumps' definers to every configured role without PUBLIC", async () => {
  const owned = await acquireOwnerMigratedTestDatabase("idle-pump-runtime-grants");
  if (!owned) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL is required");
    return;
  }
  const owner = postgres(owned.ownerUrl, { max: 1 });
  const roles: string[] = [];
  try {
    await migrate(owned.ownerUrl);
    for (let index = 0; index < 2; index++) {
      const role = `migration_1715_${crypto.randomUUID().replaceAll("-", "")}`;
      await owned.admin.unsafe(`CREATE ROLE "${role}" NOSUPERUSER NOBYPASSRLS`);
      roles.push(role);
      await recordTestRoleOwner(owned.admin, role);
    }
    const source = await Bun.file(
      new URL("../drizzle/1715_idle_pump_runtime_grants.sql", import.meta.url),
    ).text();
    expect(source).toStartWith("-- deployment-mode: rolling");
    expect(source).not.toMatch(/\b(DROP|REVOKE)\b/i);
    // Start from 1711's and 1714's withheld state, then replay as the non-superuser
    // migration owner. Missing roles are ignored and duplicates are harmless.
    for (const signature of signatures) {
      await owner.unsafe(`REVOKE EXECUTE ON FUNCTION ${signature} FROM opengeni_app`);
      const [withheld] = await owned.admin`
        select has_function_privilege('opengeni_app', ${signature}::regprocedure, 'EXECUTE') as granted`;
      expect(withheld).toEqual({ granted: false });
    }
    await owner`select set_config('opengeni.migration_application_roles', ${JSON.stringify([
      ...roles,
      roles[0],
      "missing_idle_pump_role",
    ])}, false)`;
    await owner.unsafe(source);
    await owner.unsafe(source);
    for (const signature of signatures) {
      for (const role of ["opengeni_app", ...roles]) {
        const [row] = await owned.admin`
          select has_function_privilege(${role}, p.oid, 'EXECUTE') as granted,
            exists (
              select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
              where acl.grantee = 0 and acl.privilege_type = 'EXECUTE'
            ) as public_execute,
            p.prosecdef as security_definer
          from pg_proc p where p.oid = ${signature}::regprocedure`;
        expect({ signature, role, ...row } as Record<string, unknown>).toEqual({
          signature,
          role,
          granted: true,
          public_execute: false,
          security_definer: true,
        });
      }
    }
  } finally {
    await owner.end();
    for (const role of roles) {
      for (const signature of signatures) {
        await owned.admin.unsafe(`REVOKE EXECUTE ON FUNCTION ${signature} FROM "${role}"`);
      }
      await owned.admin.unsafe(`DROP ROLE "${role}"`);
    }
    await owned.release();
  }
}, 180_000);
