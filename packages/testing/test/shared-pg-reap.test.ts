import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  appendFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

import {
  acquireBlankTestDatabase,
  type BlankTestDatabase,
  checkoutTemplateDbName,
  currentDatabaseOwner,
  DB_RETAINED_COMMENT,
  currentProcessIdentity,
  type DatabaseOwner,
  databaseOwnerComment,
  detachDeadScratchRoles,
  isPerTestDatabaseName,
  isScratchTestRoleName,
  isTemplateDatabaseName,
  ownerStatus,
  parseDatabaseOwnerComment,
  parseTemplateStamp,
  processStartTime,
  type ProcessIdentity,
  quoteIdent,
  quoteLiteral,
  reapOrphanedTestDatabases,
  scratchRolePattern,
  scrubScratchRoleGrants,
  templateSourceFiles,
  templateStampComment,
  templatePruningEnabled,
} from "../src/shared-pg";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const DAY = 24 * 60 * 60_000;
// Creating and dropping databases is slow on a busy shared server.
// Creating and dropping databases waits on checkpoints, which can take
// minutes on a loaded shared machine.
const DB_TEST_TIMEOUT_MS = 300_000;

function hex12(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}

describe("ownership records", () => {
  const here = { host: "h", boot: "b", pidns: "pid:[1]" };
  const owner: DatabaseOwner = { ...here, pid: 4242, start: "100" };
  const probe = (alive: boolean, start: string) => ({
    alive: () => alive,
    startTime: () => start,
  });

  test("round-trips through the database comment", () => {
    const mine = currentDatabaseOwner();
    expect(mine.pid).toBe(process.pid);
    expect(parseDatabaseOwnerComment(databaseOwnerComment(mine))).toEqual(mine);
    expect(parseDatabaseOwnerComment(null)).toBeNull();
    expect(parseDatabaseOwnerComment("hand-written note")).toBeNull();
    expect(parseDatabaseOwnerComment("opengeni-test-db:v1 {not json")).toBeNull();
    expect(parseDatabaseOwnerComment('opengeni-test-db:v1 {"pid":-1}')).toBeNull();
  });

  test("a dead owner on this machine is dead; anything unprovable is not", () => {
    expect(ownerStatus(owner, here, probe(false, ""))).toBe("dead");
    expect(ownerStatus(owner, here, probe(true, "100"))).toBe("alive");
    // The pid now belongs to a different process.
    expect(ownerStatus(owner, here, probe(true, "999"))).toBe("dead");
    // Start time unreadable: trust the pid.
    expect(ownerStatus(owner, here, probe(true, ""))).toBe("alive");
    expect(ownerStatus({ ...owner, start: "" }, here, probe(true, "999"))).toBe("alive");
    // Another host, boot or pid namespace: the pid means nothing here.
    for (const other of [{ host: "x" }, { boot: "x" }, { pidns: "pid:[2]" }]) {
      expect(ownerStatus(owner, { ...here, ...other }, probe(false, ""))).toBe("unknown");
    }
  });

  test("on a server only this machine reaches, an owner from before the last reboot is dead", () => {
    const sameMachine = { sameMachine: true };
    // Same host, later boot: no process survives a reboot, even if the pid
    // and start time happen to match a live process now.
    expect(ownerStatus(owner, { ...here, boot: "b2" }, probe(true, "100"), sameMachine)).toBe(
      "dead",
    );
    // Without that guarantee an earlier boot proves nothing.
    expect(ownerStatus(owner, { ...here, boot: "b2" }, probe(true, "100"))).toBe("unknown");
    // Another host, or a boot id we cannot read, stays unknown either way.
    expect(
      ownerStatus(owner, { ...here, host: "x", boot: "b2" }, probe(false, ""), sameMachine),
    ).toBe("unknown");
    expect(ownerStatus({ ...owner, boot: "" }, here, probe(false, ""), sameMachine)).toBe(
      "unknown",
    );
    // The same boot follows the ordinary pid rules.
    expect(ownerStatus(owner, here, probe(true, "100"), sameMachine)).toBe("alive");
    expect(ownerStatus(owner, here, probe(false, ""), sameMachine)).toBe("dead");
  });

  test("this process is alive to itself", () => {
    expect(ownerStatus(currentDatabaseOwner(), currentProcessIdentity())).toBe("alive");
  });
});

describe("naming scheme", () => {
  test("only og_<label>_<12 hex> per-test names are candidates", () => {
    expect(isPerTestDatabaseName("og_test_0123456789ab")).toBe(true);
    expect(isPerTestDatabaseName("og_migration_0107_current_m_e2c21454659f")).toBe(true);
    expect(isPerTestDatabaseName("og__0123456789ab")).toBe(true);
    for (const name of [
      "postgres",
      "template1",
      "opengeni",
      "og_test_template_0123456789ab",
      "og_test_template_0123456789ab_w01234567",
      "og_test_0123456789",
      "og_test_0123456789AB",
      "og_this_label_is_far_too_long_to_be_ours_0123456789ab",
      "xog_test_0123456789ab",
    ]) {
      expect(isPerTestDatabaseName(name)).toBe(false);
    }
    expect(isPerTestDatabaseName("og_a_x_0123456789ab", "og_a_")).toBe(true);
    expect(isPerTestDatabaseName("og_b_x_0123456789ab", "og_a_")).toBe(false);
    // A scope outside the og_ namespace never matches anything.
    expect(isPerTestDatabaseName("og_test_0123456789ab", "x")).toBe(false);
  });

  test("templates are recognised by their fingerprinted names", () => {
    expect(isScratchTestRoleName(`opengeni_bypass_${"a".repeat(32)}`)).toBe(true);
    expect(isScratchTestRoleName(`migration_0138_${"a".repeat(32)}`)).toBe(true);
    for (const name of [
      "opengeni_app",
      "opengeni_bypass_",
      `migration_138_${"a".repeat(32)}`,
      `opengeni_bypass_${"a".repeat(31)}`,
      `opengeni_bypass_${"A".repeat(32)}`,
      `xopengeni_bypass_${"a".repeat(32)}`,
      "postgres",
    ]) {
      expect(isScratchTestRoleName(name)).toBe(false);
    }
    expect(isTemplateDatabaseName("og_test_template_0123456789ab")).toBe(true);
    expect(isTemplateDatabaseName("og_test_template_0123456789ab_w01234567")).toBe(true);
    expect(isTemplateDatabaseName("og_test_template_x")).toBe(false);
    expect(isTemplateDatabaseName("postgres")).toBe(false);
  });

  test("template stamps parse defensively", () => {
    expect(parseTemplateStamp(templateStampComment(123))).toEqual({
      lastUsedAt: 123,
      by: "harness",
    });
    expect(parseTemplateStamp(templateStampComment(5, "reaper"))?.by).toBe("reaper");
    // Stamps written before the author was recorded count as the reaper's.
    expect(parseTemplateStamp('opengeni-test-template:v1 {"lastUsedAt":7}')).toEqual({
      lastUsedAt: 7,
      by: "reaper",
    });
    expect(parseTemplateStamp(null)).toBeNull();
    expect(parseTemplateStamp('opengeni-test-template:v1 {"lastUsedAt":"x"}')).toBeNull();
  });
});

test("checkouts at different paths with the same inputs share a template", async () => {
  const packages = join(root, "packages");
  const files = await templateSourceFiles(packages);
  expect(files).toContain("db/src/migrate.ts");
  expect(files).toContain("db/src/provision-roles.ts");
  expect(files.some((file) => file.startsWith("contracts/src/"))).toBe(true);
  // Only what the build loads: not the harness, and not packages (or files)
  // outside the migration runner's import closure.
  expect(files.some((file) => file.startsWith("testing/"))).toBe(false);
  expect(files.some((file) => file.startsWith("web/") || file.startsWith("worker/"))).toBe(false);
  const sources = [...new Set(files.map((file) => file.split("/").slice(0, 2).join("/")))];
  const directory = await mkdtemp(join(tmpdir(), "og-template-name-"));
  try {
    // A checkout elsewhere: same manifests, sources linked rather than copied.
    const checkout = async (name: string) => {
      const target = join(directory, name, "nested", "packages");
      for (const entry of await readdir(packages)) {
        const manifest = join(packages, entry, "package.json");
        if (!(await Bun.file(manifest).exists())) continue;
        await mkdir(join(target, entry), { recursive: true });
        await cp(manifest, join(target, entry, "package.json"));
      }
      await symlink(join(packages, "db/drizzle"), join(target, "db/drizzle"));
      for (const source of sources) await symlink(join(packages, source), join(target, source));
      return target;
    };
    const first = await checkout("worktree-a");
    const second = await checkout("somewhere-else");
    const name = await checkoutTemplateDbName(packages);
    expect(name).toMatch(/^og_test_template_[0-9a-f]{12}$/u);
    expect(await checkoutTemplateDbName(first)).toBe(name);
    expect(await checkoutTemplateDbName(second)).toBe(name);
    // A change to anything the migration runner can load is a new template,
    // including files in other packages it imports.
    await rm(join(second, "config/src"));
    await cp(join(packages, "config/src"), join(second, "config/src"), { recursive: true });
    expect(await checkoutTemplateDbName(second)).toBe(name);
    // A file it never loads changes nothing.
    await writeFile(join(second, "config/src", "unrelated-new-file.ts"), "export {};\n");
    expect(await checkoutTemplateDbName(second)).toBe(name);
    const file = files.find((entry) => entry.startsWith("config/src/") && entry.endsWith(".ts"));
    await appendFile(join(second, file!), "\n");
    expect(await checkoutTemplateDbName(second)).not.toBe(name);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reaping errors are reported, never thrown", async () => {
  const directory = await mkdtemp(join(tmpdir(), "og-reap-unreachable-"));
  try {
    const result = await reapOrphanedTestDatabases({
      // Nothing listens on port 1.
      adminUrl: "postgres://postgres:x@127.0.0.1:1/postgres",
      observationsPath: join(directory, "observations.json"),
    });
    expect(result.dropped).toEqual([]);
    expect(result.errors.length).toBeGreaterThan(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template pruning is on unless turned off", () => {
  expect(templatePruningEnabled({})).toBe(true);
  expect(templatePruningEnabled({ OPENGENI_TEST_PG_PRUNE_TEMPLATES: "" })).toBe(true);
  expect(templatePruningEnabled({ OPENGENI_TEST_PG_PRUNE_TEMPLATES: "0" })).toBe(false);
  expect(templatePruningEnabled({ OPENGENI_TEST_PG_PRUNE_TEMPLATES: " False " })).toBe(false);
  expect(templatePruningEnabled({ OPENGENI_TEST_PG_PRUNE_TEMPLATES: "1" })).toBe(true);
});

// Against the real test PostgreSQL, confined to a unique name scope and a
// made-up machine identity: every other reaper on a shared server sees these
// owners as foreign (never provably dead), and this test's passes only look
// at its own scope.
describe("reaping a real cluster", () => {
  let blank: BlankTestDatabase | null = null;
  let adminUrl = "";
  let admin: postgres.Sql | null = null;
  let directory = "";
  const scope = `og_rp${hex12().slice(0, 8)}_`;
  const here: ProcessIdentity = {
    host: `og-reap-test-${hex12()}`,
    boot: "reap-test-boot",
    pidns: "pid:[reap-test]",
  };
  const deadOwner: DatabaseOwner = {
    ...here,
    pid: 0x3fff_fff0, // above any pid_max: never a live process
    start: "1",
  };
  const liveOwner: DatabaseOwner = {
    ...here,
    pid: process.pid,
    start: processStartTime(process.pid),
  };

  beforeAll(async () => {
    blank = await acquireBlankTestDatabase("reap-admin");
    if (!blank) return;
    const url = new URL(blank.databaseUrl);
    url.pathname = "/postgres";
    adminUrl = url.toString();
    admin = postgres(adminUrl, { max: 4, onnotice: () => undefined });
    directory = await mkdtemp(join(tmpdir(), "og-reap-"));
  }, 300_000);

  afterAll(async () => {
    try {
      if (directory) await rm(directory, { recursive: true, force: true });
      if (admin) {
        const sql = admin;
        const leftovers = await sql<{ datname: string; datistemplate: boolean }[]>`
          SELECT datname, datistemplate FROM pg_database WHERE starts_with(datname, ${scope})`;
        // Each drop waits for a checkpoint; a few at a time keeps this short.
        const queue = [...leftovers];
        await Promise.all(
          Array.from({ length: 4 }, async () => {
            for (let next = queue.shift(); next; next = queue.shift()) {
              try {
                if (next.datistemplate) {
                  await sql`UPDATE pg_database SET datistemplate = false WHERE datname = ${next.datname}`;
                }
                await sql.unsafe(
                  `DROP DATABASE IF EXISTS ${quoteIdent(next.datname)} WITH (FORCE)`,
                );
              } catch (error) {
                console.warn(`could not drop ${next.datname}: ${String(error)}`);
              }
            }
          }),
        );
        const roles = await sql<{ rolname: string }[]>`
          SELECT rolname FROM pg_roles WHERE starts_with(rolname, ${scope})`;
        for (const { rolname } of roles) {
          await sql.unsafe(`DROP ROLE IF EXISTS ${quoteIdent(rolname)}`).catch(() => undefined);
        }
      }
    } finally {
      await admin?.end().catch(() => undefined);
      await blank?.release();
    }
  }, 300_000);

  async function createDatabase(name: string, comment?: string): Promise<string> {
    await admin!.unsafe(`CREATE DATABASE ${quoteIdent(name)}`);
    if (comment !== undefined) {
      await admin!.unsafe(`COMMENT ON DATABASE ${quoteIdent(name)} IS ${quoteLiteral(comment)}`);
    }
    return name;
  }

  async function createTemplate(name: string, comment?: string): Promise<string> {
    await createDatabase(name, comment);
    await admin!`UPDATE pg_database SET datistemplate = true WHERE datname = ${name}`;
    return name;
  }

  async function exists(name: string): Promise<boolean> {
    const rows = await admin!`SELECT 1 FROM pg_database WHERE datname = ${name}`;
    return rows.length > 0;
  }

  function databaseUrl(name: string): string {
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    return url.toString();
  }

  // Each test works in its own sub-scope so leftovers never cross tests.
  function subScope(id: string) {
    const sub = `${scope}${id}_`;
    return {
      sub,
      templatePrefix: `${sub}template_`,
      reap: (overrides: Partial<Parameters<typeof reapOrphanedTestDatabases>[0]> = {}) =>
        reapOrphanedTestDatabases({
          adminUrl,
          observationsPath: join(directory, `${id}.json`),
          scopePrefix: sub,
          templatePrefix: `${sub}template_`,
          here,
          // Opt in, so the pruning tests exercise it; tests that must not
          // prune pass false.
          pruneTemplates: true,
          ...overrides,
        }),
    };
  }

  test(
    "drops a dead owner's database and keeps live, connected, foreign and retained ones",
    async () => {
      if (!admin) return;
      const { sub, reap } = subScope("o");
      const dead = await createDatabase(`${sub}dead_${hex12()}`, databaseOwnerComment(deadOwner));
      const kept = [
        await createDatabase(`${sub}live_${hex12()}`, databaseOwnerComment(liveOwner)),
        await createDatabase(
          `${sub}foreign_${hex12()}`,
          databaseOwnerComment(currentDatabaseOwner()),
        ),
        await createDatabase(`${sub}retained_${hex12()}`, DB_RETAINED_COMMENT),
        await createDatabase(`${sub}noted_${hex12()}`, "kept by hand for a bisect"),
        await createDatabase(`${sub}notours`, databaseOwnerComment(deadOwner)),
      ];
      const connected = await createDatabase(
        `${sub}conn_${hex12()}`,
        databaseOwnerComment(deadOwner),
      );
      kept.push(connected);
      // acquireOwnerMigratedTestDatabase's per-database role goes with it.
      await admin.unsafe(`CREATE ROLE ${quoteIdent(`${dead}_owner`.slice(0, 63))} NOLOGIN`);

      const holder = postgres(databaseUrl(connected), { max: 1 });
      try {
        await holder`SELECT 1`;
        const result = await reap();
        expect(result.errors).toEqual([]);
        expect(result.dropped).toEqual([dead]);
        expect(await exists(dead)).toBe(false);
        for (const name of kept) expect(await exists(name)).toBe(true);
        const roles = await admin`
          SELECT 1 FROM pg_roles WHERE rolname = ${`${dead}_owner`.slice(0, 63)}`;
        expect(roles).toHaveLength(0);
      } finally {
        await holder.end();
      }
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "a scoped pass never judges scratch roles outside its scope",
    async () => {
      if (!admin) return;
      const { reap } = subScope("g");
      // A globally named scratch role whose owner this test's identity would
      // judge dead; every other reaper sees that owner as foreign.
      const global = `opengeni_bypass_${crypto.randomUUID().replace(/-/g, "")}`;
      await admin.unsafe(`CREATE ROLE ${quoteIdent(global)} NOLOGIN`);
      try {
        await admin.unsafe(
          `COMMENT ON ROLE ${quoteIdent(global)} IS ${quoteLiteral(databaseOwnerComment(deadOwner))}`,
        );
        const result = await reap({ pruneTemplates: false });
        expect(result.rolesDropped).toEqual([]);
        const [kept] = await admin`SELECT 1 FROM pg_roles WHERE rolname = ${global}`;
        expect(kept).toBeDefined();
      } finally {
        await admin.unsafe(`DROP ROLE IF EXISTS ${quoteIdent(global)}`);
      }
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "unverifiable databases go only after staying idle across their window",
    async () => {
      if (!admin) return;
      const { sub, templatePrefix, reap } = subScope("i");
      let now = Date.now();
      const minute = 60_000;
      const clock = { now: () => now, pruneTemplates: false };
      // Errors too, so a drop that fails on a busy server says why.
      const pass = async () => {
        const result = await reap(clock);
        return { dropped: [...result.dropped].sort(), errors: result.errors };
      };
      const idle = await createDatabase(`${sub}idle_${hex12()}`);
      const busy = await createDatabase(`${sub}busy_${hex12()}`);
      // An owner on another machine may simply not have connected yet.
      const foreign = await createDatabase(
        `${sub}foreign_${hex12()}`,
        databaseOwnerComment({ ...deadOwner, host: `${here.host}-elsewhere` }),
      );
      // A template build that crashed, or a prune cut off after unmarking.
      const unmarked = await createDatabase(`${templatePrefix}${hex12()}`);

      // First sighting starts every clock: nothing is dropped yet.
      expect(await pass()).toEqual({ dropped: [], errors: [] });

      // A client connects to the busy one in between, so its clock restarts.
      const sessions = async () => {
        const [row] = await admin!`
          SELECT coalesce(sessions, 0)::text AS n
            FROM pg_stat_database WHERE datname = ${busy}`;
        return (row?.n as string | undefined) ?? "0";
      };
      const before = await sessions();
      const worker = postgres(databaseUrl(busy), { max: 1 });
      for (let i = 0; i < 3; i += 1) await worker`SELECT 1`;
      await worker.end();
      for (let i = 0; i < 100 && (await sessions()) === before; i += 1) await Bun.sleep(100);
      expect(await sessions()).not.toBe(before);

      now += 10 * minute;
      expect(await pass()).toEqual({ dropped: [], errors: [] });
      now += 10 * minute;
      expect(await pass()).toEqual({ dropped: [idle, unmarked].sort(), errors: [] });
      expect(await exists(busy)).toBe(true);
      expect(await exists(foreign)).toBe(true);

      now += 7 * 60 * minute;
      expect(await pass()).toEqual({ dropped: [busy, foreign].sort(), errors: [] });
      const remembered = JSON.parse(await readFile(join(directory, "i.json"), "utf8")) as {
        databases: Record<string, unknown>;
      };
      expect(remembered.databases).toEqual({});
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "a failed drop, a lock failure or unwritable state never fails the pass",
    async () => {
      if (!admin) return;
      const { sub, templatePrefix, reap } = subScope("e");
      const dead = await createDatabase(`${sub}dead_${hex12()}`, databaseOwnerComment(deadOwner));
      const stale = await createTemplate(`${templatePrefix}${hex12()}`, templateStampComment(0));
      const notADirectory = join(directory, "file");
      await writeFile(notADirectory, "");
      const result = await reap({
        observationsPath: join(notADirectory, "observations.json"),
        withTemplateLock: async () => {
          throw new Error("lock unavailable");
        },
      });
      expect(result.dropped).toEqual([dead]);
      expect(result.templatesDropped).toEqual([]);
      expect(result.errors.some((error) => error.startsWith("observations:"))).toBe(true);
      expect(result.errors.some((error) => error.includes("lock unavailable"))).toBe(true);
      expect(await exists(stale)).toBe(true);
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "drops at most maxDrops per pass",
    async () => {
      if (!admin) return;
      const { sub, reap } = subScope("m");
      for (let i = 0; i < 3; i += 1) {
        await createDatabase(`${sub}bulk_${hex12()}`, databaseOwnerComment(deadOwner));
      }
      const first = await reap({ maxDrops: 2, pruneTemplates: false });
      expect(first.dropped).toHaveLength(2);
      expect(first.complete).toBe(false);
      const second = await reap({ maxDrops: 2, pruneTemplates: false });
      expect(second.dropped).toHaveLength(1);
      expect(second.complete).toBe(true);
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "a pass asked to stop stops before its next drop and the next pass carries on",
    async () => {
      if (!admin) return;
      const { sub, reap } = subScope("s");
      for (let i = 0; i < 3; i += 1) {
        await createDatabase(`${sub}stop_${hex12()}`, databaseOwnerComment(deadOwner));
      }
      let checks = 0;
      // Asked to stop once the first drop is done.
      const stopped = await reap({ pruneTemplates: false, shouldStop: () => checks++ >= 1 });
      expect(stopped.errors).toEqual([]);
      expect(stopped.dropped).toHaveLength(1);
      expect(stopped.complete).toBe(false);
      const next = await reap({ pruneTemplates: false });
      expect(next.dropped).toHaveLength(2);
      expect(next.complete).toBe(true);
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "prunes long-unused templates under the lock and never this checkout's",
    async () => {
      if (!admin) return;
      const { templatePrefix, reap } = subScope("t");
      const now = Date.now();
      const stale = await createTemplate(
        `${templatePrefix}${hex12()}`,
        templateStampComment(now - 8 * DAY),
      );
      const recent = await createTemplate(
        `${templatePrefix}${hex12()}`,
        templateStampComment(now - DAY),
      );
      const unstamped = await createTemplate(`${templatePrefix}${hex12()}`);
      const mine = await createTemplate(
        `${templatePrefix}${hex12()}`,
        templateStampComment(now - 30 * DAY),
      );
      const locks: string[] = [];
      const result = await reap({
        protectedTemplates: [mine],
        withTemplateLock: async (fn) => {
          locks.push("held");
          return fn();
        },
      });
      expect(result.errors).toEqual([]);
      expect(result.templatesDropped).toEqual([stale]);
      expect(locks).toEqual(["held"]);
      expect(await exists(stale)).toBe(false);
      for (const kept of [recent, unstamped, mine]) expect(await exists(kept)).toBe(true);
      // An older checkout's unstamped template starts the reaper's clock now.
      const [row] = await admin`
        SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database
         WHERE datname = ${unstamped}`;
      const stamp = parseTemplateStamp(row!.comment as string);
      expect(stamp?.by).toBe("reaper");
      expect(stamp?.lastUsedAt).toBeGreaterThanOrEqual(now);
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "leaves templates untouched unless pruning is asked for",
    async () => {
      if (!admin) return;
      const { sub, templatePrefix } = subScope("u");
      const stale = await createTemplate(
        `${templatePrefix}${hex12()}`,
        templateStampComment(Date.now() - 30 * DAY),
      );
      const unstamped = await createTemplate(`${templatePrefix}${hex12()}`);
      // The library default, as the harness runs without
      // OPENGENI_TEST_PG_PRUNE_TEMPLATES=1.
      const result = await reapOrphanedTestDatabases({
        adminUrl,
        observationsPath: join(directory, "u.json"),
        scopePrefix: sub,
        templatePrefix,
        here,
      });
      expect({ errors: result.errors, templatesDropped: result.templatesDropped }).toEqual({
        errors: [],
        templatesDropped: [],
      });
      expect(await exists(stale)).toBe(true);
      expect(await exists(unstamped)).toBe(true);
      // Not even stamped.
      const [row] = await admin`
        SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database
         WHERE datname = ${unstamped}`;
      expect(row!.comment).toBeNull();
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "keeps the most recently used templates, gives older checkouts' templates longer, and drops a few per pass",
    async () => {
      if (!admin) return;
      const { templatePrefix, reap } = subScope("c");
      const now = Date.now();
      const hour = 60 * 60_000;
      const make = (idleMs: number, by: "harness" | "reaper" = "harness") =>
        createTemplate(`${templatePrefix}${hex12()}`, templateStampComment(now - idleMs, by));
      const newest = await make(hour);
      const settling = await make(5 * hour);
      const idle = await make(10 * hour);
      const older = await make(2 * DAY);
      // Only the reaper ever stamped these (an older checkout uses them).
      const legacyInUse = await make(DAY, "reaper");
      const legacyGone = await make(3 * DAY, "reaper");
      const options = { templateKeep: 1, templateMinIdleMs: 6 * hour, maxTemplateDrops: 2 };

      const first = await reap(options);
      expect(first.errors).toEqual([]);
      // Longest idle first, two per pass.
      expect(first.templatesDropped).toEqual([legacyGone, older]);
      const second = await reap(options);
      expect(second.templatesDropped).toEqual([idle]);
      for (const kept of [newest, settling, legacyInUse]) expect(await exists(kept)).toBe(true);
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "drops a dead owner's scratch role with its memberships and keeps live, connected and unproven ones",
    async () => {
      if (!admin) return;
      const { sub, reap } = subScope("r");
      const rolePrefix = `${sub}bypass_`;
      const hex32 = () => crypto.randomUUID().replace(/-/g, "");
      const roleExists = async (name: string) =>
        (await admin!`SELECT 1 FROM pg_roles WHERE rolname = ${name}`).length > 0;
      const createRole = async (comment?: string, login = "") => {
        const name = `${rolePrefix}${hex32()}`;
        await admin!.unsafe(`CREATE ROLE ${quoteIdent(name)} ${login || "NOLOGIN"}`);
        if (comment !== undefined) {
          await admin!.unsafe(`COMMENT ON ROLE ${quoteIdent(name)} IS ${quoteLiteral(comment)}`);
        }
        return name;
      };
      const dead = await createRole(databaseOwnerComment(deadOwner));
      // A kept database and a template that carry grants to it, the way a
      // template built while the role existed would.
      const kept = await createDatabase(`${sub}keep_${hex12()}`, DB_RETAINED_COMMENT);
      const template = await createDatabase(
        `${sub}template_${hex12()}`,
        templateStampComment(Date.now()),
      );
      for (const name of [kept, template]) {
        const target = postgres(databaseUrl(name), { max: 1, onnotice: () => undefined });
        try {
          await target.unsafe(`CREATE TABLE probe (id int)`);
          await target.unsafe(`GRANT SELECT ON probe TO ${quoteIdent(dead)}`);
        } finally {
          await target.end();
        }
      }
      await admin`UPDATE pg_database SET datistemplate = true WHERE datname = ${template}`;
      // A dead owner's role holding privileges outside the test databases is
      // never touched there, so it stays.
      const deadOutside = await createRole(databaseOwnerComment(deadOwner));
      const outside = await createDatabase(`${sub}outside`);
      const outsideSql = postgres(databaseUrl(outside), { max: 1, onnotice: () => undefined });
      try {
        await outsideSql.unsafe(`CREATE TABLE probe (id int)`);
        await outsideSql.unsafe(`GRANT SELECT ON probe TO ${quoteIdent(deadOutside)}`);
      } finally {
        await outsideSql.end();
      }
      // So is one with a grant on a shared object, such as a database.
      const deadShared = await createRole(databaseOwnerComment(deadOwner));
      await admin.unsafe(
        `GRANT CONNECT ON DATABASE ${quoteIdent(kept)} TO ${quoteIdent(deadShared)}`,
      );
      // Memberships in both directions, like `grant opengeni_app to <bypass>`.
      const group = `${sub}group`;
      const member = `${sub}member`;
      await admin.unsafe(`CREATE ROLE ${quoteIdent(group)} NOLOGIN`);
      await admin.unsafe(`CREATE ROLE ${quoteIdent(member)} NOLOGIN`);
      await admin.unsafe(`GRANT ${quoteIdent(group)} TO ${quoteIdent(dead)}`);
      await admin.unsafe(`GRANT ${quoteIdent(dead)} TO ${quoteIdent(member)}`);
      const password = hex32();
      const connected = await createRole(
        databaseOwnerComment(deadOwner),
        `LOGIN PASSWORD ${quoteLiteral(password)}`,
      );
      const live = await createRole(databaseOwnerComment(liveOwner));
      const foreign = await createRole(databaseOwnerComment(currentDatabaseOwner()));
      const annotated = await createRole("kept by hand");
      const unowned = await createRole();
      const offScheme = `${rolePrefix}notours`;
      await admin.unsafe(`CREATE ROLE ${quoteIdent(offScheme)} NOLOGIN`);
      await admin.unsafe(
        `COMMENT ON ROLE ${quoteIdent(offScheme)} IS ${quoteLiteral(databaseOwnerComment(deadOwner))}`,
      );

      const url = new URL(adminUrl);
      url.username = connected;
      url.password = password;
      const holder = postgres(url.toString(), { max: 1 });
      try {
        await holder`SELECT 1`;
        const clock = { now: () => Date.now(), pruneTemplates: false, rolePrefix };
        const first = await reap(clock);
        expect([...first.errors].sort()).toEqual(
          [
            `${deadOutside}: has privileges outside test databases (${outside})`,
            `${deadShared}: has privileges outside test databases (shared objects)`,
          ].sort(),
        );
        expect(first.rolesDropped).toEqual([dead]);
        expect(await roleExists(dead)).toBe(false);
        const memberships = await admin`
          SELECT 1 FROM pg_auth_members m
            JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles r ON r.oid = m.member
           WHERE g.rolname IN (${group}, ${member}) OR r.rolname IN (${group}, ${member})`;
        expect(memberships).toHaveLength(0);
        // Its grants were revoked where they lived; both databases remain.
        const grants = await admin`
          SELECT 1 FROM pg_shdepend s JOIN pg_database d ON d.oid = s.dbid
           WHERE d.datname IN (${kept}, ${template}) AND s.deptype = 'a'`;
        expect(grants).toHaveLength(0);
        for (const name of [kept, template]) expect(await exists(name)).toBe(true);
        // An unowned role goes only after staying unused across the window;
        // a foreign owner's waits out its longer window.
        const early = await reap({ ...clock, now: () => Date.now() + 16 * 60_000 });
        expect(early.rolesDropped).toEqual([]);
        const later = await reap({ ...clock, now: () => Date.now() + 61 * 60_000 });
        expect(later.rolesDropped).toEqual([unowned]);
        for (const name of [
          connected,
          live,
          foreign,
          annotated,
          offScheme,
          deadOutside,
          deadShared,
        ]) {
          expect(await roleExists(name)).toBe(true);
        }
        const [outsideGrant] = await admin<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_shdepend s JOIN pg_database d ON d.oid = s.dbid
           WHERE d.datname = ${outside} AND s.deptype = 'a'`;
        expect(outsideGrant?.n).toBe(1);
      } finally {
        await holder.end();
      }
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "detaches a dead owner's scratch role from opengeni_app-style memberships at once and leaves the rest",
    async () => {
      if (!admin) return;
      const { sub } = subScope("d");
      const rolePrefix = `${sub}bypass_`;
      const hex32 = () => crypto.randomUUID().replace(/-/g, "");
      const group = `${sub}app`;
      const member = `${sub}member`;
      await admin.unsafe(`CREATE ROLE ${quoteIdent(group)} NOLOGIN`);
      await admin.unsafe(`CREATE ROLE ${quoteIdent(member)} NOLOGIN`);
      const createRole = async (comment?: string, login = "") => {
        const name = `${rolePrefix}${hex32()}`;
        await admin!.unsafe(`CREATE ROLE ${quoteIdent(name)} ${login || "NOLOGIN"}`);
        if (comment !== undefined) {
          await admin!.unsafe(`COMMENT ON ROLE ${quoteIdent(name)} IS ${quoteLiteral(comment)}`);
        }
        // Like sandbox-lease: `grant opengeni_app to <bypass role>`.
        await admin!.unsafe(`GRANT ${quoteIdent(group)} TO ${quoteIdent(name)}`);
        return name;
      };
      const memberships = async (name: string) => {
        const [row] = await admin!<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_auth_members m
            JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles r ON r.oid = m.member
           WHERE g.rolname = ${name} OR r.rolname = ${name}`;
        return row?.n ?? 0;
      };
      const dead = await createRole(databaseOwnerComment(deadOwner));
      await admin.unsafe(`GRANT ${quoteIdent(dead)} TO ${quoteIdent(member)}`);
      const live = await createRole(databaseOwnerComment(liveOwner));
      const foreign = await createRole(databaseOwnerComment(currentDatabaseOwner()));
      const unowned = await createRole();
      const password = hex32();
      const connected = await createRole(
        databaseOwnerComment(deadOwner),
        `LOGIN PASSWORD ${quoteLiteral(password)}`,
      );
      const url = new URL(adminUrl);
      url.username = connected;
      url.password = password;
      const holder = postgres(url.toString(), { max: 1 });
      try {
        await holder`SELECT 1`;
        expect(await detachDeadScratchRoles(admin, { rolePrefix, here })).toEqual([dead]);
        expect(await memberships(dead)).toBe(0);
        // The role itself stays for the reaper, which also revokes its grants.
        const [kept] = await admin`SELECT 1 FROM pg_roles WHERE rolname = ${dead}`;
        expect(kept).toBeDefined();
        for (const name of [live, foreign, unowned, connected]) {
          expect(await memberships(name)).toBe(1);
        }
        // Errors are swallowed: an unreachable server just detaches nothing.
        const unreachable = postgres("postgres://postgres:x@127.0.0.1:1/postgres", {
          max: 1,
          connect_timeout: 2,
        });
        try {
          expect(await detachDeadScratchRoles(unreachable, { rolePrefix, here })).toEqual([]);
        } finally {
          await unreachable.end().catch(() => undefined);
        }
      } finally {
        await holder.end();
      }
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "scrubbing a database removes scratch role grants and nothing else",
    async () => {
      if (!admin) return;
      const { sub } = subScope("s");
      const scratch = `${sub}bypass_${crypto.randomUUID().replace(/-/g, "")}`;
      const other = `${sub}other`;
      await admin.unsafe(`CREATE ROLE ${quoteIdent(scratch)} NOLOGIN`);
      await admin.unsafe(`CREATE ROLE ${quoteIdent(other)} NOLOGIN`);
      const database = await createDatabase(`${sub}db_${hex12()}`, DB_RETAINED_COMMENT);
      const target = postgres(databaseUrl(database), { max: 1, onnotice: () => undefined });
      try {
        await target.unsafe(`CREATE TABLE probe (id int)`);
        await target.unsafe(`CREATE FUNCTION probe_fn() RETURNS int LANGUAGE sql AS 'SELECT 1'`);
        await target.unsafe(
          `GRANT SELECT ON probe TO ${quoteIdent(scratch)}, ${quoteIdent(other)}`,
        );
        await target.unsafe(`GRANT EXECUTE ON FUNCTION probe_fn() TO ${quoteIdent(scratch)}`);
        await target.unsafe(
          `ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO ${quoteIdent(scratch)}`,
        );
        const scrubbed = await scrubScratchRoleGrants(target, {
          pattern: scratchRolePattern(`${sub}bypass_`),
        });
        expect(scrubbed).toEqual([scratch]);
        const [privileges] = await target<{ scratch: boolean; other: boolean }[]>`
          SELECT has_table_privilege(${scratch}, 'probe', 'SELECT') AS scratch,
                 has_table_privilege(${other}, 'probe', 'SELECT') AS other`;
        expect(privileges).toEqual({ scratch: false, other: true });
        // Nothing left in this database holds the role.
        await target.unsafe(`REVOKE ALL ON probe FROM ${quoteIdent(other)}`);
      } finally {
        await target.end();
      }
      await admin.unsafe(`DROP ROLE ${quoteIdent(scratch)}`);
    },
    DB_TEST_TIMEOUT_MS,
  );

  // The real lifecycle: test files run as `bun test --no-orphans` processes
  // (as in `test:unit`), which stop everything they started the moment they
  // finish, so nothing may be left to a process that outlives the run.
  test("what killed runs leave behind is dropped by the next bun test run itself", async () => {
    if (!admin) return;
    const state = await mkdtemp(join(tmpdir(), "og-reap-lifecycle-"));
    const harness = fileURLToPath(new URL("../src/shared-pg.ts", import.meta.url));
    const env = {
      ...process.env,
      TMPDIR: state,
      OPENGENI_TEST_PG_URL: adminUrl,
      OPENGENI_TEST_PG_NATIVE: undefined,
      OPENGENI_TEST_PG_REAP: undefined,
      // Scoped names and a scoped machine identity: only this test's runs can
      // judge these owners dead.
      OPENGENI_TEST_PG_REAP_SCOPE: scope,
      CI: undefined,
    };
    const label = scope.slice(3);
    const scoped = async () =>
      (
        await admin!<{ datname: string }[]>`
          SELECT datname FROM pg_database
           WHERE starts_with(datname, ${scope}) AND datname ~ '_(victim|run)_[0-9a-f]{12}$'`
      ).map((row) => row.datname);

    // A test process that acquires a database and dies without releasing it,
    // either exiting early or killed with SIGKILL. Reaping is off in it, so
    // only the following run can clean up.
    const victim = async (kill: boolean): Promise<string> => {
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "-e",
          `const { acquireBlankTestDatabase } = await import(${JSON.stringify(harness)});
           const db = await acquireBlankTestDatabase(${JSON.stringify(`${label}victim`)});
           console.log(new URL(db.databaseUrl).pathname.slice(1));
           ${kill ? "setInterval(() => undefined, 1000);" : "process.exit(0);"}`,
        ],
        { cwd: root, env: { ...env, OPENGENI_TEST_PG_REAP: "0" }, stdout: "pipe", stderr: "pipe" },
      );
      const reader = child.stdout.getReader();
      let output = "";
      while (!output.includes("\n")) {
        const chunk = await reader.read();
        if (chunk.done) break;
        output += new TextDecoder().decode(chunk.value);
      }
      if (kill) child.kill("SIGKILL");
      await child.exited;
      const name = output.trim();
      expect(name.startsWith(`${scope}victim_`)).toBe(true);
      return name;
    };

    // An ordinary short test file: acquire in beforeAll, release in afterAll.
    // Every DROP DATABASE waits for a checkpoint, which a busy server can make
    // slow, so its one test takes a moment, as real ones do.
    const testFile = join(state, "short-run.test.ts");
    await writeFile(
      testFile,
      `import { afterAll, beforeAll, expect, test } from "bun:test";
       import { acquireBlankTestDatabase } from ${JSON.stringify(harness)};
       let db: Awaited<ReturnType<typeof acquireBlankTestDatabase>> = null;
       beforeAll(async () => { db = await acquireBlankTestDatabase(${JSON.stringify(`${label}run`)}); });
       afterAll(async () => { await db?.release(); });
       test("has a database", async () => { expect(db).not.toBeNull(); await Bun.sleep(1000); });
      `,
    );
    const run = async () => {
      const child = Bun.spawn(
        [process.execPath, "test", "--no-orphans", "--timeout=60000", testFile],
        { cwd: root, env, stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ code, output: `${stdout}${stderr}` }).toMatchObject({ code: 0 });
    };

    try {
      const exited = await victim(false);
      const killed = await victim(true);
      expect(await scoped()).toEqual(expect.arrayContaining([exited, killed]));

      // The next run cleans up before it ends; nothing is left running after it.
      await run();
      expect(await scoped()).toEqual([]);
      const stateDir = join(
        state,
        (await readdir(state)).find((e) => e.startsWith("opengeni-"))!,
      );
      const log = await readFile(join(stateDir, "reaper.log"), "utf8");
      expect(log).toContain(exited);
      expect(log).toContain(killed);

      // And so does the run right after it: no interval between passes.
      const again = await victim(true);
      await run();
      expect(await scoped()).toEqual([]);
      expect(await readFile(join(stateDir, "reaper.log"), "utf8")).toContain(again);
    } finally {
      await rm(state, { recursive: true, force: true });
    }
  }, 240_000);
});
