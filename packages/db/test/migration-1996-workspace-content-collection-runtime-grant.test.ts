import { expect, test } from "bun:test";
import postgres from "postgres";
import { acquireOwnerMigratedTestDatabase, recordTestRoleOwner } from "@opengeni/testing/shared-pg";
import { migrate } from "../src/migrate";

const signatures = [
  "opengeni_private.workspace_content_garbage_candidates_v1(integer)",
  "opengeni_private.collect_workspace_content_garbage_v1(uuid, integer)",
];

test("1996 grants the workspace content collector to every configured role without PUBLIC", async () => {
  const owned = await acquireOwnerMigratedTestDatabase("workspace-content-collection-grant");
  if (!owned) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL is required");
    return;
  }
  const owner = postgres(owned.ownerUrl, { max: 1 });
  const roles: string[] = [];
  try {
    await migrate(owned.ownerUrl);
    for (let index = 0; index < 2; index++) {
      const role = `migration_1996_${crypto.randomUUID().replaceAll("-", "")}`;
      await owned.admin.unsafe(`CREATE ROLE "${role}" NOSUPERUSER NOBYPASSRLS`);
      roles.push(role);
      await recordTestRoleOwner(owned.admin, role);
    }
    const source = await Bun.file(
      new URL("../drizzle/1996_workspace_content_collection_runtime_grant.sql", import.meta.url),
    ).text();
    expect(source).toStartWith("-- deployment-mode: rolling");
    expect(source).not.toMatch(/\b(DROP|REVOKE)\b/i);
    // Start from 1991's withheld state, then replay as the non-superuser
    // migration owner. Missing roles are ignored and duplicates are harmless.
    for (const signature of signatures) {
      await owner.unsafe(`REVOKE EXECUTE ON FUNCTION ${signature} FROM opengeni_app`);
    }
    await owner`select set_config('opengeni.migration_application_roles', ${JSON.stringify([
      ...roles,
      roles[0],
      "missing_workspace_content_collection_role",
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
            ) as public_execute
          from pg_proc p where p.oid = ${signature}::regprocedure`;
        expect(row).toEqual({ granted: true, public_execute: false });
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
