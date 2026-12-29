import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb } from "../src/database";
import { assertRuntimeDatabasePosture } from "../src/runtime-posture/readiness";
import {
  materializeRuntimePostureBaseline,
  readRuntimePostureBaseline,
} from "../../../scripts/runtime-posture-baseline";

// Someone installs an older release's chart over a database this release has
// upgraded, so the older release's own upgrade job runs on it. It must change no
// permission this release set. Releases shipped before that rule do change them,
// and then this release's own job must put everything back.
const enabled = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const ROOT = resolve(import.meta.dir, "../../..");

// The revision production actually reports, when CI could read and fetch it. The
// pinned release can lag it.
const live = process.env.OPENGENI_RUNTIME_POSTURE_LIVE_SOURCE?.trim() || null;
// The commit this source is a change to, so a permission change that ships
// without a migration fails here even though the pinned release is older.
const base = process.env.OPENGENI_PROVISIONING_BASE?.trim() || null;
// Production can change without a commit, so pushes only warn on a live failure.
const liveAdvisory = process.env.OPENGENI_RUNTIME_POSTURE_LIVE_ADVISORY === "1";
const ARTIFACT_ROLES = ["opengeni_artifact_outbox_test", "opengeni_artifact_materializer_test"];

let database: RestrictedRuntimeTestDatabase | null = null;

beforeAll(async () => {
  // Explicit opt-in, like the previous-binary readiness test: the isolated
  // unit runner may discover and skip this suite.
  if (!enabled) return;
  database = await acquireRestrictedRuntimeTestDatabase("previous-upgrade-job");
  if (!database) throw new Error("PostgreSQL unavailable");
}, 600_000);

afterAll(async () => {
  if (!database) return;
  for (const role of ARTIFACT_ROLES) {
    await database.admin.unsafe(`do $$ begin
      if exists (select 1 from pg_roles where rolname = '${role}') then
        drop owned by ${role};
        drop role ${role};
      end if;
    end $$`);
  }
  await database.release();
}, 120_000);

async function posture(): Promise<string> {
  const client = createDb(database!.appUrl, { searchPath: database!.schema, max: 1 });
  try {
    await assertRuntimeDatabasePosture(client.db, {
      rlsStrategy: "force",
      targetSchema: database!.schema,
    });
    return "ready";
  } catch (error) {
    return String(error);
  } finally {
    await client.close();
  }
}

/** Every explicit grant and default privilege of the provisioned roles. */
async function permissions(): Promise<string[]> {
  const rows = await database!.admin<{ grant: string }[]>`
    select format('%s: %s on %s', r.rolname, a.privilege_type, o.name) as grant
    from (
      select 'relation ' || oid::regclass::text as name, relacl as acl from pg_class
      union all
      select 'column ' || attrelid::regclass::text || '.' || attname, attacl from pg_attribute
      union all
      select 'routine ' || oid::regprocedure::text, proacl from pg_proc
      union all
      select 'schema ' || nspname, nspacl from pg_namespace
      union all
      select format('default %s in %s by %s', defaclobjtype, defaclnamespace::regnamespace,
        defaclrole::regrole), defaclacl from pg_default_acl
    ) o
    cross join lateral aclexplode(o.acl) a
    join pg_roles r on r.oid = a.grantee
    where r.rolname in ${database!.admin(["opengeni_app", ...ARTIFACT_ROLES])}
    order by 1`;
  return rows.map((row) => row.grant);
}

/** Runs one step of a release's upgrade job. Returns its error output if it failed. */
async function upgradeJob(
  packageRoot: string,
  script: "migrate" | "provision-roles",
): Promise<string | null> {
  const child = Bun.spawn(["bun", `src/${script}.ts`], {
    cwd: packageRoot,
    env: {
      ...process.env,
      OPENGENI_MIGRATIONS_DATABASE_URL:
        script === "migrate" ? database!.ownerUrl : database!.adminUrl,
      OPENGENI_DB_SCHEMA: database!.schema,
      OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES: "opengeni_app",
      OPENGENI_APP_DATABASE_PASSWORD: decodeURIComponent(new URL(database!.appUrl).password),
      OPENGENI_ARTIFACT_OUTBOX_DATABASE_USER: ARTIFACT_ROLES[0],
      OPENGENI_ARTIFACT_OUTBOX_DATABASE_PASSWORD: "outbox-test",
      OPENGENI_ARTIFACT_MATERIALIZER_DATABASE_USER: ARTIFACT_ROLES[1],
      OPENGENI_ARTIFACT_MATERIALIZER_DATABASE_PASSWORD: "materializer-test",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return code === 0 ? null : `${script} failed: ${out}${err}`;
}

const ownJob = () => upgradeJob(join(ROOT, "packages/db"), "provision-roles");

const migrations = (packageRoot: string) =>
  readdirSync(join(packageRoot, "drizzle")).filter((file) => file.endsWith(".sql"));

/** Runs one older release's upgrade job. Returns the damage, or null. */
async function damageBy(name: string, root: string): Promise<string | null> {
  expect(await ownJob()).toBeNull();
  expect(await posture()).toBe("ready");
  const before = await permissions();
  for (const role of ARTIFACT_ROLES) {
    expect(before.some((grant) => grant.startsWith(`${role}: `))).toBe(true);
  }
  const release = join(root, "packages/db");
  const failed =
    (await upgradeJob(release, "migrate")) ?? (await upgradeJob(release, "provision-roles"));
  const after = await permissions();
  const had = new Set(before);
  const has = new Set(after);
  const changes = [
    ...before.filter((grant) => !has.has(grant)).map((grant) => `lost ${grant}`),
    ...after.filter((grant) => !had.has(grant)).map((grant) => `gained ${grant}`),
  ];
  console.log(`${name}'s upgrade job: ${failed ?? "ran"}; ${changes.length} permission changes`);
  // Whatever an older release's job did, this release's job must undo it all.
  expect(await ownJob()).toBeNull();
  expect(await permissions()).toEqual(before);
  expect(await posture()).toBe("ready");
  if (changes.length === 0) return null;
  const shipped = new Set(migrations(release));
  const newer = migrations(join(ROOT, "packages/db")).some((file) => !shipped.has(file));
  if (newer && !existsSync(join(release, "src/newer-database.ts"))) {
    // Shipped before older jobs recognized a newer database, so nothing here
    // can stop it: the rollback instructions warn about it instead.
    console.log(`${name} converges permissions on any database.`);
    return null;
  }
  return `${name}'s upgrade job changed permissions this release set. A change to what provisioning grants or withholds must ship with a migration, so older jobs recognize the newer database:\n${changes.join("\n")}`;
}

test.skipIf(!enabled)(
  "the pinned release's upgrade job changes no permission, or this release's job restores them",
  async () => {
    const pin = await readRuntimePostureBaseline(ROOT);
    const release = await materializeRuntimePostureBaseline(ROOT, pin.sourceCommit);
    try {
      expect(await damageBy(`The pinned release ${pin.sourceCommit}`, release.root)).toBeNull();
    } finally {
      await release.cleanup();
    }
  },
  600_000,
);

test.skipIf(!enabled || !live)(
  "the live production release's upgrade job changes no permission, or this release's job restores them",
  async () => {
    const pin = await readRuntimePostureBaseline(ROOT);
    if (live === pin.sourceCommit) return;
    const release = await materializeRuntimePostureBaseline(ROOT, live!);
    try {
      const damage = await damageBy(`Live production ${live}`, release.root);
      if (damage && liveAdvisory) {
        console.log(`::warning title=Live production's upgrade job changes permissions::${live}`);
        return;
      }
      expect(damage).toBeNull();
    } finally {
      await release.cleanup();
    }
  },
  600_000,
);

test.skipIf(!enabled || !base)(
  "the upgrade job of the commit this change starts from changes no permission",
  async () => {
    const release = await materializeRuntimePostureBaseline(ROOT, base!);
    try {
      expect(await damageBy(`The base commit ${base}`, release.root)).toBeNull();
    } finally {
      await release.cleanup();
    }
  },
  600_000,
);
