import { expect, test } from "bun:test";
import postgres from "postgres";
import { acquireOwnerMigratedTestDatabase, recordTestRoleOwner } from "@opengeni/testing/shared-pg";
import { migrate } from "../src/migrate";

const ROUTINES = [
  "opengeni_private.sync_decision_card_pushes_v1(uuid)",
  "opengeni_private.list_due_decision_cards_v1(integer)",
];

test("2235 lets every configured role alert phones about cards and list the due ones, and nobody else", async () => {
  const owned = await acquireOwnerMigratedTestDatabase("decision-card-alerts-grant");
  if (!owned) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL is required");
    return;
  }
  const owner = postgres(owned.ownerUrl, { max: 1 });
  const configured = `migration_2235_${crypto.randomUUID().replaceAll("-", "")}`;
  const other = `migration_2235_${crypto.randomUUID().replaceAll("-", "")}`;
  const may = async (role: string) => {
    const rows = await owned.admin`
      select has_function_privilege(${role}, routine::regprocedure, 'EXECUTE') as granted
      from unnest(${ROUTINES}::text[]) routine`;
    return rows.map((row) => row.granted as boolean);
  };
  const created: string[] = [];
  try {
    await migrate(owned.ownerUrl);
    for (const role of [configured, other]) {
      await owned.admin.unsafe(`CREATE ROLE "${role}" NOSUPERUSER NOBYPASSRLS`);
      created.push(role);
      await recordTestRoleOwner(owned.admin, role);
    }
    // Back to what 2143 and 2233 leave, then replayed as the migration owner, twice.
    for (const routine of ROUTINES) {
      await owner.unsafe(`REVOKE EXECUTE ON FUNCTION ${routine} FROM opengeni_app`);
    }
    expect(await may("opengeni_app")).toEqual([false, false]);
    const source = await Bun.file(
      new URL("../drizzle/2235_decision_card_alerts_and_archive.sql", import.meta.url),
    ).text();
    await owner`select set_config('opengeni.migration_application_roles', ${JSON.stringify([
      configured,
      "missing_decision_card_role",
    ])}, false)`;
    await owner.unsafe(source);
    await owner.unsafe(source);
    expect(await may("opengeni_app")).toEqual([true, true]);
    expect(await may(configured)).toEqual([true, true]);
    // PUBLIC has nothing, so a role no one configured has nothing either.
    expect(await may(other)).toEqual([false, false]);
  } finally {
    await owner.end();
    for (const role of created) {
      for (const routine of ROUTINES) {
        await owned.admin.unsafe(`REVOKE EXECUTE ON FUNCTION ${routine} FROM "${role}"`);
      }
      await owned.admin.unsafe(`DROP ROLE "${role}"`);
    }
    await owned.release();
  }
}, 180_000);
