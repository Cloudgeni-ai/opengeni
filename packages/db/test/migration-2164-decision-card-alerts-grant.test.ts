import { expect, test } from "bun:test";
import postgres from "postgres";
import { acquireOwnerMigratedTestDatabase, recordTestRoleOwner } from "@opengeni/testing/shared-pg";
import { migrate } from "../src/migrate";

const SYNC = "opengeni_private.sync_decision_card_pushes_v1(uuid)";

test("2164 lets every configured role alert phones about cards, and nobody else", async () => {
  const owned = await acquireOwnerMigratedTestDatabase("decision-card-alerts-grant");
  if (!owned) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL is required");
    return;
  }
  const owner = postgres(owned.ownerUrl, { max: 1 });
  const configured = `migration_2164_${crypto.randomUUID().replaceAll("-", "")}`;
  const other = `migration_2164_${crypto.randomUUID().replaceAll("-", "")}`;
  const mayAlert = async (role: string) => {
    const [row] = await owned.admin`
      select has_function_privilege(${role}, ${SYNC}::regprocedure, 'EXECUTE') as granted`;
    return row!.granted as boolean;
  };
  const created: string[] = [];
  try {
    await migrate(owned.ownerUrl);
    for (const role of [configured, other]) {
      await owned.admin.unsafe(`CREATE ROLE "${role}" NOSUPERUSER NOBYPASSRLS`);
      created.push(role);
      await recordTestRoleOwner(owned.admin, role);
    }
    // Back to what 2143 leaves, then replayed as the migration owner, twice.
    await owner.unsafe(`REVOKE EXECUTE ON FUNCTION ${SYNC} FROM opengeni_app`);
    expect(await mayAlert("opengeni_app")).toBe(false);
    const source = await Bun.file(
      new URL("../drizzle/2164_decision_card_alerts_and_archive.sql", import.meta.url),
    ).text();
    await owner`select set_config('opengeni.migration_application_roles', ${JSON.stringify([
      configured,
      "missing_decision_card_role",
    ])}, false)`;
    await owner.unsafe(source);
    await owner.unsafe(source);
    expect(await mayAlert("opengeni_app")).toBe(true);
    expect(await mayAlert(configured)).toBe(true);
    // PUBLIC has nothing, so a role no one configured has nothing either.
    expect(await mayAlert(other)).toBe(false);
  } finally {
    await owner.end();
    for (const role of created) {
      await owned.admin.unsafe(`REVOKE EXECUTE ON FUNCTION ${SYNC} FROM "${role}"`);
      await owned.admin.unsafe(`DROP ROLE "${role}"`);
    }
    await owned.release();
  }
}, 180_000);
