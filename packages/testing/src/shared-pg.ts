import { execFile } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat as statPath,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import postgres from "postgres";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Shared single-container postgres harness for the DB/API/worker integration
// tests.
//
// WHY THIS EXISTS
// ---------------
// CI runs the whole suite as one parallel `bun test` from the repo root: every
// `*.test.ts` is launched in its own process, all at once. The sandbox/BYO-compute
// integration tests each used to `docker run` their OWN pgvector container on a
// fixed host port. Under full parallelism ~15+ heavy postgres containers spun up
// simultaneously and exhausted the runner (CPU/mem/docker-daemon) — DB ops went
// slow/failed, producing wrong state and flaky assertion failures. (Some fixed
// ports also collided across files, so the second `-p PORT:5432` bind failed.)
//
// THE FIX
// -------
// All of these files now share ONE pgvector container (deterministic name +
// port), started exactly once across the parallel worker processes via a
// filesystem lock, and each test FILE gets its own freshly-created DATABASE
// inside that container. Per-database isolation preserves the previous
// per-container data isolation (separate schema + rows) while collapsing the
// concurrent-container count from ~15 to 1. A lock-guarded holder set tracks
// exact acquisitions against the current container id. The container stays up
// for the test command (and can be reused by the next command); removing and
// immediately rebinding its fixed port is racy on Docker Desktop/OrbStack.
//
// Tests connect as the NON-superuser `opengeni_app` login role (so FORCE RLS is
// genuinely enforced, exactly as before), with a separate superuser `admin`
// handle used to seed accounts/workspaces (bypassing RLS).
//
// OPENGENI_TEST_PG_URL explicitly selects an existing native PostgreSQL cluster
// with pgvector installed. It must name a superuser maintenance connection:
// this harness creates isolated test databases and restricted roles there, but
// never starts/stops the server or changes the supplied maintenance database.
//
// REAPING ORPHANS
// ---------------
// A test process that is killed or crashes never drops its database, and the
// server outlives every run, so orphans used to pile up until the disk filled.
// Every database the harness creates now carries its owner (host, boot id, pid
// namespace, pid, process start time) as its database comment. Cleanup is part
// of every run's own lifecycle: a test process's acquisition starts one
// cleanup pass inside that process (at most one pass at a time per state
// directory; logic in reapOrphanedTestDatabases), and its last release waits
// for the pass for up to REAPER_RELEASE_GRACE_MS before asking it to stop at
// its next step. A stopped or killed pass resumes with the next run's
// acquisition. It never runs as a separate process, which `bun test
// --no-orphans` would kill as soon as the test file finishes. It drops,
// without FORCE:
//   - per-test `og_<label>_<12 hex>` databases with no connections whose owner
//     provably died on this machine (also any owner from before the machine's
//     last reboot, for the loopback Docker fixture);
//   - unowned ones (older checkouts) idle with no connections and no new
//     client sessions across a 15-minute window of reaper passes, and ones whose
//     owner it cannot check (another host or pid namespace) across 6 hours;
//   - migrated templates no run has used for 6 hours beyond the 10 most
//     recently used, any template unused for 7 days, and templates only older
//     checkouts use after 2 days, a few per pass, never this checkout's own.
//     Every clone stamps its template with a last-used time (at most hourly).
//     OPENGENI_TEST_PG_PRUNE_TEMPLATES=0 leaves templates untouched. A clone
//     whose template vanished rebuilds it under the lock either way.
// A database with any other comment is kept: retainTestDatabase() marks one a
// caller deliberately leaves behind. Reaping is best effort: it never blocks
// or fails a test, and its notes go to `reaper.log` in the state directory.
// `bun packages/testing/src/shared-pg.ts --reap [--dry-run]` runs one pass by
// hand. OPENGENI_TEST_PG_REAP=0 turns it off; it is off under CI (fresh
// machines) unless OPENGENI_TEST_PG_REAP=1.
// ---------------------------------------------------------------------------

// Keep the fixed cross-process listener outside Linux's default ephemeral client
// range (32768-60999). A long-lived outbound HTTPS connection can otherwise own
// the same source port and make Docker fail before PostgreSQL ever starts.
const PORT = 61440;
// The container and lock identities include the listener contract. Otherwise a
// long-lived container created by an older worktree on another port can be
// mistaken for this harness merely because its old name still exists.
const CONTAINER = `opengeni-shared-test-pg-${PORT}`;
const PASSWORD = "x";
const APP_PASSWORD = "apppw";
// Pinned by digest: the floating tag moves on every PostgreSQL minor and
// pgvector release, and planner-sensitive tests must not change under CI.
// Move it on purpose, together with any test that the new version affects.
const IMAGE =
  "pgvector/pgvector:0.8.7-pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f";
const NATIVE_PG_URL = process.env.OPENGENI_TEST_PG_URL?.trim() || undefined;
const ADMIN_URL = NATIVE_PG_URL ?? `postgres://postgres:${PASSWORD}@127.0.0.1:${PORT}/postgres`;
const adminConnection = new URL(ADMIN_URL);
if (!["postgres:", "postgresql:"].includes(adminConnection.protocol)) {
  throw new Error("shared-pg: OPENGENI_TEST_PG_URL must be a PostgreSQL connection URL");
}

/** Replace only the database/role, preserving native TLS and connection options. */
function databaseUrl(database: string, role?: string, password?: string): string {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${database}`;
  if (role !== undefined) url.username = role;
  if (password !== undefined) url.password = password;
  return url.toString();
}
// A once-migrated database every test file clones from via `CREATE DATABASE ...
// TEMPLATE`. Postgres clones a template with a file-level copy, so each file
// gets a fully-migrated + app-granted database in ~100ms instead of replaying
// the whole 55-migration chain (seconds) per file. Built exactly once per
// container (lock-guarded); `datistemplate=true` is the "ready" sentinel.
//
// INVARIANT: after its one-time build the template is NEVER connected to or
// mutated again — every test file reads/writes only its own clone. This is
// load-bearing: `CREATE DATABASE ... TEMPLATE` requires that no session is
// connected to the source during the copy, so keeping the template quiescent
// is what lets concurrent clones proceed (they serialize on the source but do
// not error) and guarantees every clone is byte-identical to the migrated schema.
//
// The name carries a FINGERPRINT of every input that defines the template:
// migration files, the migration runner, and the runtime-role provisioning
// contract. The container OUTLIVES checkouts — it persists across sessions and
// is shared by every worktree on the machine — so a bare name would freeze the
// schema/ACLs at whichever checkout first built it. Baking every template input
// into the name gives each exact contract its own immutable template.
// The inputs are the migrations plus the source of @opengeni/db and every
// workspace package it depends on. Only contents and names relative to
// `packages/` count, never the checkout's location, so worktrees with the
// same inputs share one template.
const TEMPLATE_DB_PREFIX = "og_test_template_";

/** This checkout's `packages/` directory. */
const PACKAGES_DIR = fileURLToPath(new URL("../../", import.meta.url));

let templateDbNameMemo: string | undefined;

/** `og_test_template_<12-hex>` — the fingerprint of THIS checkout's migration
 *  chain and template contract. Memoized (it cannot change within a process
 *  lifetime). */
async function templateDbName(): Promise<string> {
  templateDbNameMemo ??= await checkoutTemplateDbName(PACKAGES_DIR);
  return templateDbNameMemo;
}

/**
 * The template name for the @opengeni/db package at `dbPackageDir`, looking
 * up the workspace packages it imports next to it. Same as
 * `checkoutTemplateDbName(dirname(dbPackageDir))`.
 */
export async function sharedTestTemplateName(dbPackageDir: string): Promise<string> {
  return checkoutTemplateDbName(dirname(dbPackageDir.replace(/[\\/]+$/u, "")));
}

/**
 * The base template name for the checkout whose `packages/` directory is
 * given. It depends only on file names relative to `packages/` and their
 * contents, never on where the checkout lives, so every worktree with the
 * same schema contract shares one template instead of building its own.
 */
export async function checkoutTemplateDbName(packagesDir: string): Promise<string> {
  const migrationsDir = join(packagesDir, "db/drizzle");
  const files = (await readdir(migrationsDir)).filter((file) => file.endsWith(".sql")).sort();
  const hasher = new Bun.CryptoHasher("sha256");
  for (const file of files) {
    hasher.update(file);
    hasher.update("\0");
    hasher.update(await readFile(join(migrationsDir, file)));
    hasher.update("\0");
  }
  for (const file of await templateSourceFiles(packagesDir)) {
    hasher.update(file);
    hasher.update("\0");
    hasher.update(await readFile(join(packagesDir, file)));
    hasher.update("\0");
  }
  return `${TEMPLATE_DB_PREFIX}${hasher.digest("hex").slice(0, 12)}`;
}

/** What a template build loads: the migration runner and role provisioning. */
const TEMPLATE_ENTRY_POINTS = ["db/src/migrate.ts", "db/src/provision-roles.ts"];
const SCANNABLE_SOURCE = /\.(?:[cm]?[jt]sx?)$/u;

/**
 * The files (relative to `packages/`, sorted) a template build can load: the
 * static and literal dynamic import closure of the migration runner and role
 * provisioning across workspace packages, plus every non-test file under
 * `db/src` (which also covers files it reads at runtime). Other files, and
 * packages the build never imports, do not affect the template name, so
 * editing them does not force a rebuild. A workspace import that cannot be
 * resolved precisely pulls in that
 * package's whole `src`, erring toward a new template rather than a stale one.
 */
export async function templateSourceFiles(packagesDir: string): Promise<string[]> {
  const packages = new Map<string, { directory: string; manifest: PackageManifest }>();
  for (const entry of (await readdir(packagesDir)).sort()) {
    try {
      const manifest = JSON.parse(
        await readFile(join(packagesDir, entry, "package.json"), "utf8"),
      ) as PackageManifest;
      if (typeof manifest.name !== "string") continue;
      packages.set(manifest.name, { directory: entry, manifest });
    } catch {
      // not a package
    }
  }
  const isFile = async (relative: string) =>
    (await statPath(join(packagesDir, relative)).catch(() => null))?.isFile() === true;
  const files = new Set<string>();
  const scanned = new Set<string>();
  const pending: string[] = [];
  const add = (relative: string) => {
    files.add(relative);
    if (scanned.has(relative)) return;
    scanned.add(relative);
    pending.push(relative);
  };
  const addTree = async (directory: string) => {
    for (const file of await sourceFiles(join(packagesDir, directory))) add(`${directory}/${file}`);
  };
  // Hashed, but only followed where the build actually imports them.
  for (const file of await sourceFiles(join(packagesDir, "db/src"))) files.add(`db/src/${file}`);
  for (const entry of TEMPLATE_ENTRY_POINTS) if (await isFile(entry)) add(entry);

  const resolveFile = async (base: string): Promise<string | null> => {
    const candidates = [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}/index.ts`,
      base.replace(/\.[cm]?js$/u, ".ts"),
      base.replace(/\.[cm]?js$/u, ".tsx"),
    ];
    for (const candidate of candidates) if (await isFile(candidate)) return candidate;
    return null;
  };
  const resolveWorkspace = async (specifier: string): Promise<void> => {
    const match = /^(@[^/]+\/[^/]+|[^@./][^/]*)(\/.*)?$/u.exec(specifier);
    const target = match ? packages.get(match[1]!) : undefined;
    // External dependencies and the harness itself are not template inputs.
    if (!target || target.manifest.name === "@opengeni/testing") return;
    const subpath = match![2] ? `.${match![2]}` : ".";
    const exported = exportTarget(target.manifest, subpath);
    const resolved = exported
      ? await resolveFile(posix.join(target.directory, exported))
      : await resolveFile(posix.join(target.directory, "src", subpath));
    if (resolved) add(resolved);
    else await addTree(`${target.directory}/src`);
  };

  while (pending.length > 0) {
    const file = pending.pop()!;
    if (!SCANNABLE_SOURCE.test(file)) continue;
    let imports: { path: string }[];
    try {
      const code = await readFile(join(packagesDir, file), "utf8");
      imports = new Bun.Transpiler({
        loader: file.endsWith("x") ? "tsx" : "ts",
      }).scanImports(code);
    } catch {
      continue; // still hashed; it just adds no imports
    }
    for (const { path: specifier } of imports) {
      if (specifier.startsWith(".")) {
        const resolved = await resolveFile(posix.join(posix.dirname(file), specifier));
        if (resolved && !resolved.startsWith("..")) add(resolved);
      } else if (!specifier.startsWith("node:") && !specifier.startsWith("bun:")) {
        await resolveWorkspace(specifier);
      }
    }
  }
  return [...files].sort();
}

type PackageManifest = {
  name?: unknown;
  main?: unknown;
  exports?: unknown;
};

/** The file a package export maps `subpath` (`.` or `./x`) to, if declared. */
function exportTarget(manifest: PackageManifest, subpath: string): string | null {
  const pick = (value: unknown): string | null => {
    if (typeof value === "string") return value;
    if (value && typeof value === "object") {
      const conditions = value as Record<string, unknown>;
      for (const key of ["bun", "import", "default", "types"]) {
        const picked = pick(conditions[key]);
        if (picked) return picked;
      }
    }
    return null;
  };
  const exports = manifest.exports;
  if (typeof exports === "string") return subpath === "." ? exports : null;
  if (exports && typeof exports === "object") {
    const picked = pick((exports as Record<string, unknown>)[subpath]);
    if (picked) return picked;
  }
  return subpath === "." && typeof manifest.main === "string" ? manifest.main : null;
}

/** Non-test files under `root`, as sorted `/`-separated relative paths. */
async function sourceFiles(root: string, prefix = ""): Promise<string[]> {
  const files: string[] = [];
  let entries: string[];
  try {
    entries = (await readdir(join(root, prefix))).sort();
  } catch {
    return files;
  }
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry}` : entry;
    if (/\.test\.|^__tests__$|^test$/u.test(entry)) continue;
    const info = await statPath(join(root, relative)).catch(() => null);
    if (info?.isDirectory()) files.push(...(await sourceFiles(root, relative)));
    else if (info?.isFile()) files.push(relative);
  }
  return files;
}

const STATE_DIR = join(
  tmpdir(),
  NATIVE_PG_URL
    ? `opengeni-native-test-pg-${Bun.hash(`${adminConnection.hostname}:${adminConnection.port || "5432"}`).toString(16)}`
    : `opengeni-shared-pg-${PORT}`,
);
const LOCK_DIR = join(STATE_DIR, "lock");
const LOCK_OWNER_FILE = join(LOCK_DIR, "owner.json");
const CONTAINER_STATE_FILE = join(STATE_DIR, "container.json");
const REAPER_MARKER_FILE = join(STATE_DIR, "reaper.json");
const REAPER_OBSERVATIONS_FILE = join(STATE_DIR, "reaper-observations.json");
const REAPER_LOG_FILE = join(STATE_DIR, "reaper.log");
/**
 * How long a test process's last release lets its cleanup pass keep working
 * before asking it to stop. Leftovers from a crashed run are usually gone well
 * within it; a large backlog continues in the following runs instead of
 * holding up this one's teardown.
 */
const REAPER_RELEASE_GRACE_MS = 2_000;
const TEMPLATE_STAMP_REFRESH_MS = 60 * 60_000;

type LockOwner = {
  pid: number;
  token: string;
};

type ContainerHandle = {
  generation: string;
  token: string;
  native?: true;
};

type ContainerState = {
  generation: string;
  holders: Record<string, { pid: number }>;
};

export type SharedTestDatabase = {
  /** Superuser connection scoped to this file's own database (bypasses RLS). */
  admin: postgres.Sql;
  /** Superuser URL for this file's database (e.g. to pass to migrate()). */
  adminUrl: string;
  /** opengeni_app (non-superuser) URL for createDb() — FORCE RLS applies. */
  appUrl: string;
  /** Release this file's exact holder and close its admin pool. */
  release: () => Promise<void>;
};

export type BlankTestDatabase = {
  /** Superuser URL for this file's pristine (un-migrated) database. */
  databaseUrl: string;
  /**
   * The shared cluster's real app-role password. Pass this to `provisionRoles`
   * instead of rotating the cluster-wide `opengeni_app` role from one test.
   */
  appPassword?: string;
  /** Release this file's handle: drops the database + decrements the refcount. */
  release: () => Promise<void>;
};

export type OwnerMigratedTestDatabase = {
  /**
   * URL of the NOSUPERUSER NOBYPASSRLS role that OWNS this database. Drive
   * `migrate()` through this URL to reproduce Opengeni's production migration
   * principal, for whom `FORCE ROW LEVEL SECURITY` genuinely engages.
   */
  ownerUrl: string;
  /** Name of that owner role (useful for catalog assertions). */
  ownerRole: string;
  /** Superuser URL for the same database — seeding + RLS-free ground truth. */
  adminUrl: string;
  /** Superuser pool scoped to the same database. */
  admin: postgres.Sql;
  /**
   * The password the shared container's `opengeni_app` role actually has.
   *
   * PostgreSQL roles are CLUSTER-wide, not per-database, so `provisionRoles`
   * with `rlsStrategy: "force"` issues `ALTER ROLE opengeni_app … PASSWORD` that
   * takes effect for EVERY database in the container - including the shared
   * template every other test file connects to. Passing a fresh password there
   * makes concurrent shared-harness tests fail `28P01`, and passes in isolation,
   * so pass this value instead and keep the ALTER an idempotent re-assertion.
   */
  appPassword: string;
  /** Drops the database, then the owner role, and decrements the refcount. */
  release: () => Promise<void>;
};

function docker(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("docker", args, { encoding: "utf8" });
}

async function dockerOk(args: string[]): Promise<boolean> {
  try {
    await docker(args);
    return true;
  } catch {
    return false;
  }
}

async function startSharedContainer(args: string[], minimumAttempts = 1): Promise<string | null> {
  const attempts = Math.max(process.env.OPENGENI_REQUIRE_REAL_DB === "1" ? 5 : 1, minimumAttempts);
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const started = await docker(args).catch(() => null);
    const startedId = started?.stdout.trim() ?? "";
    if (/^[a-f0-9]{64}$/u.test(startedId)) {
      return startedId;
    }

    // `docker run` is outcome-ambiguous when the daemon briefly stops
    // answering: the named container may have been created despite the failed
    // client call. Re-probe that exact name before attempting another create.
    const probe = await probeContainer();
    if (probe.available && probe.id) {
      if (probe.status === "running" || probe.status === "restarting") {
        return probe.id;
      }
      const resumed =
        probe.status === "paused"
          ? await dockerOk(["unpause", probe.id])
          : await dockerOk(["start", probe.id]);
      if (resumed) {
        return probe.id;
      }
      await dockerOk(["rm", "-f", "-v", probe.id]);
    }

    if (attempt < attempts) {
      await Bun.sleep(250 * attempt);
    }
  }
  return null;
}

async function readLockOwner(): Promise<LockOwner | null> {
  try {
    const parsed = JSON.parse(await readFile(LOCK_OWNER_FILE, "utf8")) as Partial<LockOwner>;
    return typeof parsed.pid === "number" &&
      Number.isSafeInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === "string"
      ? { pid: parsed.pid, token: parsed.token }
      : null;
  } catch {
    return null;
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Cooperative cross-process lock via atomic mkdir.
 *
 * A migration-template build can legitimately take minutes on a loaded CI host.
 * Lock age therefore cannot prove abandonment: only a missing/dead owner may be
 * reclaimed. The token also prevents an old holder from deleting a successor's
 * lock during cleanup.
 */
async function withLock<T>(fn: () => Promise<T>, timeoutMs = 600_000): Promise<T> {
  await mkdir(STATE_DIR, { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const token = crypto.randomUUID();
  for (;;) {
    let acquired = false;
    try {
      await mkdir(LOCK_DIR); // atomic: fails if another holder exists
      acquired = true;
    } catch {
      // Reclaim only a lock whose owner is provably gone. A holder can remain
      // healthy past any wall-clock threshold while it builds the template.
      try {
        const stat = await import("node:fs/promises").then((m) => m.stat(LOCK_DIR));
        const owner = await readLockOwner();
        const ownerGone = owner ? !processIsAlive(owner.pid) : Date.now() - stat.mtimeMs > 30_000;
        if (ownerGone) {
          await rm(LOCK_DIR, { recursive: true, force: true });
          continue;
        }
      } catch {
        // lock vanished between checks — retry the mkdir
      }
    }
    if (acquired) {
      try {
        await writeFile(LOCK_OWNER_FILE, JSON.stringify({ pid: process.pid, token }), "utf8");
      } catch (error) {
        await rm(LOCK_DIR, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      break;
    }
    if (Date.now() > deadline) {
      throw new Error("shared-pg: timed out acquiring the container lock");
    }
    await Bun.sleep(50 + Math.random() * 100);
  }
  try {
    return await fn();
  } finally {
    const owner = await readLockOwner();
    if (owner?.token === token) {
      await rm(LOCK_DIR, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function readContainerState(): Promise<ContainerState | null> {
  let source: string;
  try {
    source = await readFile(CONTAINER_STATE_FILE, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  let parsed: Partial<ContainerState>;
  try {
    parsed = JSON.parse(source) as Partial<ContainerState>;
  } catch (error) {
    throw new Error("shared-pg: container holder state is malformed", { cause: error });
  }
  if (
    typeof parsed.generation !== "string" ||
    !/^[a-f0-9]{64}$/u.test(parsed.generation) ||
    !parsed.holders ||
    typeof parsed.holders !== "object" ||
    Array.isArray(parsed.holders)
  ) {
    throw new Error("shared-pg: container holder state has an invalid shape");
  }
  const holders: ContainerState["holders"] = {};
  for (const [token, holder] of Object.entries(parsed.holders)) {
    if (
      !/^[0-9a-f-]{36}$/iu.test(token) ||
      !holder ||
      typeof holder !== "object" ||
      typeof (holder as { pid?: unknown }).pid !== "number" ||
      !Number.isSafeInteger((holder as { pid: number }).pid) ||
      (holder as { pid: number }).pid <= 0
    ) {
      throw new Error("shared-pg: container holder state has an invalid holder");
    }
    holders[token] = { pid: (holder as { pid: number }).pid };
  }
  return { generation: parsed.generation, holders };
}

async function writeContainerState(state: ContainerState): Promise<void> {
  const temporaryPath = join(STATE_DIR, `.container-${process.pid}-${crypto.randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, `${JSON.stringify(state)}\n`, "utf8");
    await rename(temporaryPath, CONTAINER_STATE_FILE);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

type ContainerProbe =
  | { available: true; id: string | null; status: string | null }
  | { available: false };

async function probeContainer(): Promise<ContainerProbe> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const result = await docker([
        "inspect",
        "--type",
        "container",
        "--format",
        "{{.Id}}\t{{.State.Status}}",
        CONTAINER,
      ]);
      const [id, status, ...extra] = result.stdout.trim().split("\t");
      if (extra.length > 0 || !id || !/^[a-f0-9]{64}$/u.test(id) || !status) {
        throw new Error("shared-pg: Docker returned an invalid container inspection");
      }
      return { available: true, id, status };
    } catch (error) {
      const stderr = String((error as { stderr?: unknown })?.stderr ?? "");
      if (/no such (object|container)/iu.test(stderr)) {
        return { available: true, id: null, status: null };
      }
    }
    await Bun.sleep(100 * (attempt + 1));
  }
  return { available: false };
}

async function waitForReady(url: string): Promise<void> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      const probe = postgres(url, { max: 1, connect_timeout: 2 });
      try {
        await probe`SELECT 1`;
        return;
      } finally {
        await probe.end();
      }
    } catch (err) {
      if (Date.now() > deadline) {
        throw new Error(`shared-pg: postgres did not become ready in time: ${String(err)}`, {
          cause: err,
        });
      }
      await Bun.sleep(500);
    }
  }
}

/** Is the migrated template database present and marked ready? */
async function templateReady(): Promise<boolean> {
  const root = postgres(ADMIN_URL, { max: 1 });
  try {
    const rows = await root`
      SELECT 1 FROM pg_database WHERE datname = ${await templateDbName()} AND datistemplate`;
    return rows.length > 0;
  } catch {
    return false;
  } finally {
    await root.end().catch(() => undefined);
  }
}

/**
 * Build the once-per-container template database: CREATE it, run the full
 * migration chain, apply the opengeni_app GRANTs, then flip datistemplate=true
 * as the ready sentinel. Every test file's database is later cloned from it via
 * `CREATE DATABASE ... TEMPLATE`, which skips the migration replay entirely.
 * Called only inside the container lock, so exactly one process builds it; the
 * `datistemplate` guard makes it idempotent and self-healing after a crash
 * mid-build (a leftover non-template DB of the same name is dropped + rebuilt).
 */
async function ensureTemplateBuilt(): Promise<void> {
  if (await templateReady()) {
    return;
  }
  const { migrate } = await import("@opengeni/db/migrate");
  const { provisionRoles } = await import("@opengeni/db/provision-roles");
  // Drop a partial/crashed leftover (not yet marked as a template) and rebuild.
  const TEMPLATE_DB = await templateDbName();
  const root = postgres(ADMIN_URL, { max: 1 });
  try {
    await root.unsafe(`DROP DATABASE IF EXISTS "${TEMPLATE_DB}" WITH (FORCE)`);
    await root.unsafe(`CREATE DATABASE "${TEMPLATE_DB}"`);
  } finally {
    await root.end().catch(() => undefined);
  }

  const templateUrl = databaseUrl(TEMPLATE_DB);
  // Apply the full migration chain once (the baseline creates the pgvector
  // extension inside migrate()).
  await migrate(templateUrl);

  // Apply the exact production role/DML contract. Clones inherit these object
  // grants from the template, including the intentional absence of access to
  // schema_migrations and one-time repair-audit tables.
  await provisionRoles(templateUrl, {
    appRole: "opengeni_app",
    appPassword: APP_PASSWORD,
    rlsStrategy: "force",
  });

  // Some migrations copy grants to every role that already holds certain
  // privileges, including another test's live scratch role (a member of
  // opengeni_app). Keep those out of the template: every clone would inherit
  // them, and the scratch role could then never be dropped. Best effort.
  const scrubber = postgres(templateUrl, { max: 1, onnotice: () => undefined });
  try {
    const scrubbed = await scrubScratchRoleGrants(scrubber);
    if (scrubbed.length > 0) {
      void reaperNote(`removed scratch role grants from ${TEMPLATE_DB}: ${scrubbed.join(" ")}`);
    }
  } catch (error) {
    void reaperNote(`could not scrub scratch role grants from ${TEMPLATE_DB}: ${String(error)}`);
  } finally {
    await scrubber.end().catch(() => undefined);
  }

  // Flip the ready sentinel. This must run with NO open connections to the
  // template; the migrate + grant pools above are already closed. Marking it a
  // template also lets the subsequent `CREATE DATABASE ... TEMPLATE` proceed.
  const marker = postgres(ADMIN_URL, { max: 1 });
  try {
    await marker.unsafe(
      `UPDATE pg_database SET datistemplate = true WHERE datname = '${TEMPLATE_DB}'`,
    );
  } finally {
    await marker.end().catch(() => undefined);
  }
}

/**
 * Ensure the single shared container is up and the cluster-global opengeni_app
 * role exists, then register one exact holder. Lock-guarded so exactly one
 * parallel worker starts it. Returns null (and registers no holder) if Docker is
 * unavailable and PostgreSQL is optional. Required database runs fail instead
 * of reporting unexecuted assertions as passing. An explicit OPENGENI_TEST_PG_URL uses the
 * externally owned cluster instead and fails on unavailable/invalid fixtures.
 */
async function ensureContainerAndAcquire(): Promise<ContainerHandle | null> {
  let claimedCleanup = false;
  const handle = await withLock(async (): Promise<ContainerHandle | null> => {
    if (NATIVE_PG_URL) {
      const admin = postgres(ADMIN_URL, { max: 1, connect_timeout: 5 });
      try {
        const [role] = await admin`
          SELECT rolsuper FROM pg_roles WHERE rolname = current_user`;
        if (!role?.rolsuper) {
          throw new Error(
            "shared-pg: OPENGENI_TEST_PG_URL requires a superuser test-cluster login",
          );
        }
        const [vector] = await admin`
          SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`;
        if (!vector) {
          throw new Error("shared-pg: native PostgreSQL requires the pgvector extension installed");
        }
      } finally {
        await admin.end().catch(() => undefined);
      }
      await detachDeadScratchRolesOnce();
      await ensureAppRole();
      await ensureTemplateBuilt();
      claimedCleanup = await claimReaperPass();
      // Native servers are externally owned, not Docker generations. Release
      // drops only the database allocated by this acquisition, never the server.
      return { generation: "native", token: crypto.randomUUID(), native: true };
    }
    const priorState = await readContainerState();
    // Explicitly opt into a prestarted, disposable native PostgreSQL fixture
    // with this harness's loopback port and role/password contract. Never
    // control or remove that server through Docker.
    const native = process.env.OPENGENI_TEST_PG_NATIVE === "1";
    let replacedStaleContainer = false;
    if (!native) {
      const liveHolders = priorState
        ? Object.values(priorState.holders).filter((holder) => processIsAlive(holder.pid)).length
        : 0;
      if (liveHolders === 0) {
        const running = await probeContainerSpec();
        if (
          running &&
          sharedTestContainerNeedsReplacement({ runningSpec: running.spec, liveHolders })
        ) {
          replacedStaleContainer = await dockerOk(["rm", "-f", "-v", running.id]);
        }
      }
    }
    // A warm fixture's data plane is the authoritative fast path. Docker
    // Desktop/OrbStack's control API can briefly stop answering under a heavily
    // parallel suite even while PostgreSQL remains completely healthy. The
    // fingerprinted immutable template proves this is our exact fixture, so a
    // transient `docker inspect` outage must not turn into skipped DB tests.
    let generation = native
      ? new Bun.CryptoHasher("sha256").update(`native:${ADMIN_URL}`).digest("hex")
      : priorState && !replacedStaleContainer && (await templateReady())
        ? priorState.generation
        : null;
    if (!generation) {
      const probe = await probeContainer();
      if (!probe.available) {
        return unavailableSharedTestDatabase();
      }
      generation = probe.id;
      if (generation && probe.status !== "running" && probe.status !== "restarting") {
        const resumed =
          probe.status === "paused"
            ? await dockerOk(["unpause", generation])
            : await dockerOk(["start", generation]);
        if (!resumed) {
          await dockerOk(["rm", "-f", "-v", generation]);
          generation = null;
        }
      }
    }
    if (!generation) {
      // Remove only an inspect-confirmed stopped leftover, then start fresh.
      // NOT --rm: the container must survive across test-file waves and later
      // commands so the fixed port is never rebound while its proxy tears down.
      // The postgres image declares an anonymous data volume. Remove it with
      // an unusable leftover so failed generations do not leak full clusters.
      await dockerOk(["rm", "-f", "-v", CONTAINER]);
      // ONE container is shared by every DB/API/worker integration test FILE in
      // the parallel `bun test` run. Each file opens its own connection pool (the
      // createDb pool + a superuser admin pool), so dozens of files together can
      // demand many hundreds of simultaneous server connections. Default
      // postgres max_connections=100 would be exhausted ("too many clients"),
      // which surfaces as silently-wrong RLS reads (a freshly-written row not
      // visible) rather than a clean error. Give the throwaway test server a
      // generous ceiling so the whole suite fits. `MAX_CONNECTIONS` keeps the
      // per-file pools small as a second line of defence.
      // A just-replaced container's port can take a moment to free up.
      generation = await startSharedContainer(
        sharedTestContainerRunArgs(),
        replacedStaleContainer ? 5 : 1,
      );
      if (!generation) {
        return unavailableSharedTestDatabase();
      }
    }
    if (!generation) {
      throw new Error("shared-pg: running container has no generation id");
    }
    await waitForReady(ADMIN_URL);
    // A killed test process can leave Docker's independently-running container
    // alive after `docker run` but before cluster bootstrap. Repair the
    // cluster-global role on EVERY acquisition, not only the fresh-start branch;
    // otherwise the running container looks healthy while every FORCE-RLS clone
    // fails with `role opengeni_app does not exist`.
    await detachDeadScratchRolesOnce();
    await ensureAppRole();
    // Build the once-per-container migrated template (idempotent; self-heals a
    // crashed partial). Inside the lock so exactly one process pays the
    // migration; every acquire after that just clones from it.
    await ensureTemplateBuilt();
    const latestState = await readContainerState();
    const holders = latestState?.generation === generation ? latestState.holders : {};
    for (const [token, holder] of Object.entries(holders)) {
      if (!processIsAlive(holder.pid)) {
        delete holders[token];
      }
    }
    const token = crypto.randomUUID();
    holders[token] = { pid: process.pid };
    await writeContainerState({ generation, holders });
    claimedCleanup = await claimReaperPass();
    return { generation, token };
  });
  if (handle) {
    openAcquisitions += 1;
    if (claimedCleanup) startCleanupPass();
  }
  return handle;
}

async function ensureAppRole(): Promise<void> {
  const admin = postgres(ADMIN_URL, { max: 1 });
  try {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await admin.unsafe(`
            DO $$ BEGIN
              IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='opengeni_app') THEN
                CREATE ROLE opengeni_app WITH LOGIN NOSUPERUSER NOBYPASSRLS
                  NOCREATEROLE NOCREATEDB NOREPLICATION NOINHERIT PASSWORD '${APP_PASSWORD}';
              ELSE
                ALTER ROLE opengeni_app WITH LOGIN NOSUPERUSER NOBYPASSRLS
                  NOCREATEROLE NOCREATEDB NOREPLICATION NOINHERIT PASSWORD '${APP_PASSWORD}';
              END IF;
            END $$;`);
        break;
      } catch (error) {
        const details = error as { code?: unknown; message?: unknown; routine?: unknown };
        const concurrentCatalogUpdate =
          details.code === "XX000" &&
          details.message === "tuple concurrently updated" &&
          details.routine === "simple_heap_update";
        const concurrentRoleCreate =
          details.code === "42710" &&
          typeof details.message === "string" &&
          /^role ".+" already exists$/u.test(details.message);
        if ((!concurrentCatalogUpdate && !concurrentRoleCreate) || attempt === 20) throw error;
        await Bun.sleep(Math.min(25 * attempt, 250));
      }
    }
  } finally {
    await admin.end().catch(() => undefined);
  }
}

async function releaseContainer(handle: ContainerHandle): Promise<void> {
  try {
    if (handle.native) return;
    await withLock(async () => {
      const state = await readContainerState();
      if (state?.generation !== handle.generation || !state.holders[handle.token]) {
        return;
      }
      delete state.holders[handle.token];
      // Keep the exact generation warm even when the holder set becomes empty.
      // A later file/command can safely reuse its immutable fingerprinted
      // template. Eager removal made the next `docker run -p 61440:5432` race the
      // desktop runtime's asynchronous port-proxy teardown, causing every later
      // PostgreSQL test to report the database unavailable.
      await writeContainerState(state);
    });
  } finally {
    await finishAcquisition();
  }
}

/** CREATE a uniquely-named database in the shared container. */
async function createDatabase(dbName: string): Promise<void> {
  // CREATE DATABASE cannot run in a transaction and is safe to issue
  // concurrently from many processes.
  const root = postgres(ADMIN_URL, { max: 1 });
  try {
    await root.unsafe(`CREATE DATABASE "${dbName}"`);
    await recordDatabaseOwner(root, dbName);
  } finally {
    await root.end().catch(() => undefined);
  }
}

/**
 * CREATE a uniquely-named database as a clone of the migrated template. Under
 * parallel test-file processes two clones can race and Postgres briefly reports
 * the template as "being accessed by other users" — a transient that clears in
 * milliseconds — so retry a few times before giving up.
 */
async function cloneFromTemplate(dbName: string): Promise<void> {
  const root = postgres(ADMIN_URL, { max: 1 });
  try {
    const deadline = Date.now() + 30_000;
    let rebuilt = false;
    for (;;) {
      try {
        await root.unsafe(`CREATE DATABASE "${dbName}" TEMPLATE "${await templateDbName()}"`);
        await recordDatabaseOwner(root, dbName);
        if (templatePruningEnabled()) await stampTemplateUse(root, await templateDbName());
        return;
      } catch (err) {
        const message = String((err as { message?: string })?.message ?? err);
        if (!rebuilt && isMissingTemplateError(err)) {
          // The reaper pruned a long-unused template (or someone dropped it)
          // after this process checked it: rebuild it under the lock, once.
          rebuilt = true;
          await withLock(() => ensureTemplateBuilt());
          continue;
        }
        if (
          /being accessed by other users|source database/i.test(message) &&
          Date.now() < deadline
        ) {
          await Bun.sleep(50 + Math.random() * 100);
          continue;
        }
        throw err;
      }
    }
  } finally {
    await root.end().catch(() => undefined);
  }
}

/** Best-effort DROP of this file's database, then release its exact holder. */
async function dropDatabaseAndRelease(dbName: string, handle: ContainerHandle): Promise<void> {
  const dropper = postgres(ADMIN_URL, { max: 1 });
  await dropper.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
  await dropper.end().catch(() => undefined);
  await releaseContainer(handle);
}

/**
 * Record this process as the database's owner so the reaper can tell an
 * orphan (owner provably dead) from a database a live test is using. Best
 * effort: without the record the reaper falls back to its idle-window rule.
 */
async function recordDatabaseOwner(root: postgres.Sql, dbName: string): Promise<void> {
  await root
    .unsafe(`COMMENT ON DATABASE ${quoteIdent(dbName)} IS ${quoteLiteral(databaseOwnerComment())}`)
    .catch(
      (error: unknown) => void reaperNote(`could not record owner of ${dbName}: ${String(error)}`),
    );
}

/**
 * Keep a per-test database the caller deliberately leaves behind (for example
 * a benchmark fixture reused across runs): the reaper never drops a database
 * whose comment is anything other than a harness owner record. Throws when
 * the marker cannot be written, because the database would then be reaped.
 */
export async function retainTestDatabase(databaseName: string): Promise<void> {
  const root = postgres(ADMIN_URL, { max: 1, onnotice: () => undefined });
  try {
    await root.unsafe(
      `COMMENT ON DATABASE ${quoteIdent(databaseName)} IS ${quoteLiteral(DB_RETAINED_COMMENT)}`,
    );
  } finally {
    await root.end().catch(() => undefined);
  }
}

function isMissingTemplateError(error: unknown): boolean {
  const details = error as { code?: unknown; message?: unknown };
  return (
    details?.code === "3D000" &&
    typeof details.message === "string" &&
    /template database .* does not exist/iu.test(details.message)
  );
}

const templateStampedAt = new Map<string, number>();

/**
 * Template pruning, and the last-use stamps it relies on, is on unless
 * `OPENGENI_TEST_PG_PRUNE_TEMPLATES=0` (or `false`), which leaves templates
 * untouched. Every template input change (migrations, the migration runner and
 * what it loads) builds a new template, so without pruning a long-lived
 * server keeps one full migrated database per change it ever tested.
 */
export function templatePruningEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const setting = env.OPENGENI_TEST_PG_PRUNE_TEMPLATES?.trim().toLowerCase();
  return setting !== "0" && setting !== "false";
}

/**
 * Refresh the template's last-used stamp (when it is over an hour old, checked
 * at most hourly per process) so the reaper keeps templates checkouts use.
 * Writes only the shared catalog comment; it never connects to the template.
 * Best effort.
 */
async function stampTemplateUse(root: postgres.Sql, template: string): Promise<void> {
  const last = templateStampedAt.get(template);
  if (last !== undefined && Date.now() - last < TEMPLATE_STAMP_REFRESH_MS) return;
  templateStampedAt.set(template, Date.now());
  try {
    const [row] = await root`
      SELECT shobj_description(oid, 'pg_database') AS comment
        FROM pg_database WHERE datname = ${template} AND datistemplate`;
    if (!row) return;
    const stamp = parseTemplateStamp(row.comment as string | null);
    if (stamp?.by === "harness" && Date.now() - stamp.lastUsedAt < TEMPLATE_STAMP_REFRESH_MS) {
      return;
    }
    // Never queue behind a clone holding the template: try again next time.
    await root.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL lock_timeout = '1s'`);
      await tx.unsafe(
        `COMMENT ON DATABASE ${quoteIdent(template)} IS ${quoteLiteral(templateStampComment(Date.now()))}`,
      );
    });
  } catch (error) {
    void reaperNote(`could not stamp template ${template}: ${String(error)}`);
  }
}

function reaperNote(note: string): Promise<void> {
  return (async () => {
    await mkdir(STATE_DIR, { recursive: true });
    const size = await statPath(REAPER_LOG_FILE).then(
      (info) => info.size,
      () => 0,
    );
    if (size > 256 * 1024) await rm(REAPER_LOG_FILE, { force: true });
    await appendFile(
      REAPER_LOG_FILE,
      `${new Date().toISOString()} pid=${process.pid} ${note.split("\n")[0]}\n`,
    );
  })().catch(() => undefined);
}

/** Is reaping on for this process? OPENGENI_TEST_PG_REAP=0 turns it off. */
function reapingEnabled(): boolean {
  const setting = process.env.OPENGENI_TEST_PG_REAP?.trim();
  if (setting === "0") return false;
  // CI machines are discarded after each job, so there is nothing to keep tidy.
  const ci = process.env.CI?.trim();
  return !(ci && ci !== "0" && ci !== "false" && setting !== "1");
}

/**
 * Who runs (or last ran) a cleanup pass for this state directory. `start` and
 * `finishedAt` are absent in markers written by checkouts whose reaper ran as
 * a detached process.
 */
type ReaperMarker = { pid: number; start?: string; startedAt: number; finishedAt?: number };

/** A pass never runs longer than its own deadline; past this its pid is stale. */
const REAPER_PASS_STALE_MS = 20 * 60_000;

async function readReaperMarker(): Promise<ReaperMarker | null> {
  try {
    const value = JSON.parse(await readFile(REAPER_MARKER_FILE, "utf8")) as Partial<ReaperMarker>;
    if (typeof value.pid !== "number" || typeof value.startedAt !== "number") return null;
    return {
      pid: value.pid,
      startedAt: value.startedAt,
      ...(typeof value.start === "string" ? { start: value.start } : {}),
      ...(typeof value.finishedAt === "number" ? { finishedAt: value.finishedAt } : {}),
    };
  } catch {
    return null;
  }
}

async function writeReaperMarker(marker: ReaperMarker): Promise<void> {
  const temporaryPath = join(STATE_DIR, `.reaper-${process.pid}-${crypto.randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, JSON.stringify(marker), "utf8");
    await rename(temporaryPath, REAPER_MARKER_FILE);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

/** Is the pass this marker records still running in a live process? */
function reaperPassRunning(marker: ReaperMarker): boolean {
  if (marker.finishedAt !== undefined || marker.pid <= 0) return false;
  if (Date.now() - marker.startedAt >= REAPER_PASS_STALE_MS) return false;
  if (!processIsAlive(marker.pid)) return false;
  const start = marker.start ? processStartTime(marker.pid) : "";
  // A readable, different start time means the pid now belongs to another process.
  return !(marker.start && start !== "" && start !== marker.start);
}

/** The cleanup pass this process runs, if any. */
let cleanupPass: { stop: boolean; done: Promise<void> } | null = null;
/** Acquisitions this process has not released yet. */
let openAcquisitions = 0;
let claimedMarker: ReaperMarker | null = null;

/**
 * Claim the next cleanup pass for this process unless another live process is
 * running one. Every run's acquisition gets one when none is running, so what
 * a killed or crashed run left behind is cleaned up by the next run. Called
 * under the container lock, which makes the check and the claim atomic across
 * this state directory's processes. Never throws.
 */
async function claimReaperPass(): Promise<boolean> {
  if (!reapingEnabled() || cleanupPass || claimedMarker) return false;
  try {
    const marker = await readReaperMarker();
    if (marker && reaperPassRunning(marker)) return false;
    claimedMarker = {
      pid: process.pid,
      start: processStartTime(process.pid),
      startedAt: Date.now(),
    };
    await writeReaperMarker(claimedMarker);
    return true;
  } catch (error) {
    claimedMarker = null;
    void reaperNote(`could not claim a cleanup pass: ${String(error)}`);
    return false;
  }
}

/**
 * Run the claimed pass inside this process, alongside its tests. It stops at
 * its next step once asked to (see finishAcquisition); anything left for later
 * is picked up by the next run, because a finished, stopped or dead pass never
 * keeps another process from claiming one.
 */
function startCleanupPass(): void {
  const claim = claimedMarker;
  claimedMarker = null;
  if (!claim) return;
  const pass = { stop: false, done: Promise.resolve() };
  pass.done = reapSharedTestDatabases({ shouldStop: () => pass.stop })
    .then(
      () => undefined,
      (error: unknown) => reaperNote(`cleanup pass failed: ${String(error)}`),
    )
    .then(() => writeReaperMarker({ ...claim, finishedAt: Date.now() }))
    .catch(() => undefined)
    .finally(() => {
      if (cleanupPass === pass) cleanupPass = null;
    });
  cleanupPass = pass;
}

/**
 * Called when an acquisition is released. When it was this process's last
 * one, the test file is about to end (and with it this process, which is when
 * `bun test` stops anything still running), so give the cleanup pass up to
 * REAPER_RELEASE_GRACE_MS to finish, then ask it to stop at its next step.
 */
async function finishAcquisition(): Promise<void> {
  openAcquisitions = Math.max(0, openAcquisitions - 1);
  const pass = cleanupPass;
  if (openAcquisitions > 0 || !pass) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    pass.done,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, REAPER_RELEASE_GRACE_MS);
    }),
  ]);
  clearTimeout(timer);
  pass.stop = true;
}

/** One reaper pass for this harness's cluster; see reapOrphanedTestDatabases. */
export async function reapSharedTestDatabases(
  options: { dryRun?: boolean; shouldStop?: () => boolean } = {},
): Promise<ReapResult> {
  // Test-only: confine a pass to one uniquely named scope so regression tests
  // never touch other runs' databases on a shared server.
  const scope = process.env.OPENGENI_TEST_PG_REAP_SCOPE?.trim();
  const scoped = scope && /^og_[a-z0-9_]+$/u.test(scope) ? scope : undefined;
  const result = await reapOrphanedTestDatabases({
    ...options,
    ...(scoped
      ? {
          scopePrefix: scoped,
          templatePrefix: `${scoped}template_`,
          rolePrefix: `${scoped}bypass_`,
        }
      : {}),
    adminUrl: ADMIN_URL,
    observationsPath: REAPER_OBSERVATIONS_FILE,
    sameMachineServer: !NATIVE_PG_URL,
    pruneTemplates: templatePruningEnabled(),
    protectedTemplates: [await templateDbName().catch(() => "")],
    // Never queue behind a long template build: skip pruning this pass instead.
    withTemplateLock: (fn) => withLock(fn, 30_000),
  });
  const removed = [...result.dropped, ...result.templatesDropped, ...result.rolesDropped];
  if (!options.dryRun && (removed.length > 0 || result.errors.length > 0)) {
    await reaperNote(
      `reaped ${result.dropped.length} database(s), ${result.templatesDropped.length} template(s) and ${result.rolesDropped.length} role(s), kept ${result.kept}` +
        (removed.length > 0 ? ` [${removed.slice(0, 20).join(" ")}]` : "") +
        (result.errors.length > 0
          ? `; ${result.errors.length} note(s): ${result.errors.slice(0, 5).join("; ")}`
          : "") +
        (result.complete ? "" : "; the next pass continues"),
    );
  }
  return result;
}

function unavailableSharedTestDatabase(): null {
  if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
    throw new Error("OPENGENI_REQUIRE_REAL_DB=1 but disposable PostgreSQL is unavailable");
  }
  return null;
}

function uniqueDbName(label: string): string {
  return `og_${label
    .replace(/[^a-z0-9]/gi, "_")
    .toLowerCase()
    .slice(0, 24)}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/**
 * Acquire a fresh, fully-migrated database in the shared container for the
 * calling test file. Returns `null` if docker is unavailable so the caller can
 * skip, unless OPENGENI_REQUIRE_REAL_DB=1 makes missing PostgreSQL fatal.
 * OPENGENI_TEST_PG_URL opts into an existing PostgreSQL test cluster instead;
 * an unavailable native fixture throws rather than falling back to Docker.
 *
 * The returned database has: the full migration chain applied, the
 * `opengeni_app` role GRANTed on its public/opengeni_private schemas, and a
 * superuser `admin` handle scoped to it. Call `release()` in afterAll.
 */
export async function acquireSharedTestDatabase(
  label = "test",
): Promise<SharedTestDatabase | null> {
  const acquired = await ensureContainerAndAcquire();
  if (!acquired) {
    return null;
  }
  const dbName = uniqueDbName(label);
  const adminUrl = databaseUrl(dbName);
  const appUrl = databaseUrl(dbName, "opengeni_app", APP_PASSWORD);

  try {
    // Clone this file's database from the once-migrated template. Postgres does a
    // file-level copy, so the fully-migrated schema + opengeni_app grants land in
    // ~100ms instead of replaying the whole migration chain per file.
    await cloneFromTemplate(dbName);

    const admin = postgres(adminUrl, { max: 4 });

    let released = false;
    return {
      admin,
      adminUrl,
      appUrl,
      release: async () => {
        if (released) {
          return;
        }
        released = true;
        await admin.end().catch(() => undefined);
        await dropDatabaseAndRelease(dbName, acquired);
      },
    };
  } catch (err) {
    await releaseContainer(acquired).catch(() => undefined);
    throw err;
  }
}

/**
 * Grant the runtime role what a migration withholds until the previous
 * release knows it (runtime-posture DEFERRED_RUNTIME_PRIVATE_ROUTINES):
 * EXECUTE on the personal-machine owner lookup (0978), the held browser
 * routines (1002), the secret history scrub's reader and cell writer (1091),
 * the agent call and native push v2 routines (1107), the lock-free external
 * identity read (1172), the names-only member list (1211) and the inventory
 * of meeting tracks not yet kept compact (1240, withheld again by 1283; 1361 grants it). Tests that
 * exercise them run as they will once they are granted.
 */
export async function grantDeferredRuntimeAccess(
  admin: postgres.Sql,
  role = "opengeni_app",
): Promise<void> {
  const grantee = `"${role.replaceAll('"', '""')}"`;
  await admin.unsafe(`
    GRANT EXECUTE ON FUNCTION opengeni_private.session_machine_owner_subject_v1(uuid, uuid, uuid)
      TO ${grantee};
    GRANT EXECUTE ON FUNCTION opengeni_private.session_secret_redaction_rows_v1(uuid, uuid[], text, uuid, integer)
      TO ${grantee};
    GRANT EXECUTE ON FUNCTION opengeni_private.redact_session_secret_cells_v1(uuid, text, jsonb)
      TO ${grantee};
    GRANT EXECUTE ON FUNCTION opengeni_private.read_external_identity_v1(uuid, text, text)
      TO ${grantee};
    GRANT EXECUTE ON FUNCTION
      opengeni_private.native_push_device_v2(text),
      opengeni_private.register_native_push_device_v2(text, text, text, text, text, text[], text),
      opengeni_private.claim_native_push_deliveries_v2(uuid, integer, integer),
      opengeni_private.agent_call_device_count_v1(text, boolean),
      opengeni_private.agent_call_ringing_v1(text),
      opengeni_private.ring_agent_call_v1(uuid, boolean)
      TO ${grantee};
    GRANT EXECUTE ON FUNCTION opengeni_private.list_organization_member_names_v1(uuid)
      TO ${grantee};
    GRANT EXECUTE ON FUNCTION opengeni_private.list_uncompacted_recording_tracks_v1(integer, text)
      TO ${grantee};
    GRANT EXECUTE ON FUNCTION opengeni_private.end_agent_call_rings_v1(uuid)
      TO ${grantee};
    GRANT EXECUTE ON FUNCTION
      opengeni_private.cold_sandboxes_of_archived_chats_v1(integer, uuid, uuid, integer)
      TO ${grantee};
    GRANT EXECUTE ON FUNCTION
      opengeni_private.workspace_content_garbage_candidates_v1(integer),
      opengeni_private.collect_workspace_content_garbage_v1(uuid, integer)
      TO ${grantee};
    GRANT EXECUTE ON FUNCTION
      opengeni_private.observe_sandbox_archive_objects_v1(jsonb, bigint),
      opengeni_private.sandbox_archive_retirement_due_v1(bigint, bigint, integer),
      opengeni_private.claim_sandbox_archive_retirements_v1(uuid, integer, bigint, bigint),
      opengeni_private.settle_sandbox_archive_retirement_v1(text, uuid, boolean, text, bigint),
      opengeni_private.prune_sandbox_archive_retirements_v1(bigint, integer),
      opengeni_private.sandbox_archive_retirement_summary_v1(bigint, integer)
      TO ${grantee};
  `);
}

/**
 * Applies a workspace's queued allowance debits and unbilled usage (2020) to
 * the private counters, grants and video allocations, as the worker's fold
 * does, so a test can read those tables directly. Allowance reads through
 * usage_allowance_command include the queue already.
 */
export async function foldUsageAllowances(admin: postgres.Sql, workspaceId: string): Promise<void> {
  await admin.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${`usage-allowance:${workspaceId}`}, 0))`;
    await tx`select fold_usage_allowance_pending(w.account_id, w.id, null)
      from workspaces w where w.id = ${workspaceId}::uuid`;
  });
}

/**
 * Acquire a fresh, PRISTINE (un-migrated, no app role grants) database in the
 * shared container. For tests that drive the migration chain themselves (e.g.
 * applying individual .sql files to assert a single migration's behaviour). The
 * caller owns connecting to `databaseUrl` (as the superuser) and applying
 * whatever schema it wants. Returns `null` if docker is unavailable, unless
 * OPENGENI_REQUIRE_REAL_DB=1 requires failure; an explicit
 * OPENGENI_TEST_PG_URL selects the native fixture and fails if unavailable.
 */
export async function acquireBlankTestDatabase(label = "blank"): Promise<BlankTestDatabase | null> {
  const acquired = await ensureContainerAndAcquire();
  if (!acquired) {
    return null;
  }

  const dbName = uniqueDbName(label);
  const url = databaseUrl(dbName);

  try {
    await createDatabase(dbName);
    let released = false;
    return {
      databaseUrl: url,
      appPassword: APP_PASSWORD,
      release: async () => {
        if (released) {
          return;
        }
        released = true;
        await dropDatabaseAndRelease(dbName, acquired);
      },
    };
  } catch (err) {
    await releaseContainer(acquired).catch(() => undefined);
    throw err;
  }
}

/**
 * Acquire a fresh, pristine database whose OWNER is a dedicated
 * `NOSUPERUSER NOBYPASSRLS` login role - Opengeni's documented production
 * migration principal (`docs/deployment.md`).
 *
 * Why this exists: `acquireSharedTestDatabase` and
 * `acquireBlankTestDatabase` both hand out the container SUPERUSER, for whom
 * `FORCE ROW LEVEL SECURITY` never engages. A migration-time backfill over a
 * FORCE-RLS table therefore looks correct in CI while matching ZERO rows on a
 * real deployment, because FORCE RLS binds the table owner and no tenant GUC is
 * set during a migration. Drive `migrate()` through `ownerUrl` to reproduce the
 * real boundary; seed fixtures and read ground truth through `admin`.
 *
 * The superuser pre-installs `pgcrypto` and `vector` (a non-superuser owner
 * cannot `CREATE EXTENSION`), exactly as a managed-Postgres operator does, and
 * grants the owner `CREATE, USAGE` on `public`. Returns `null` when docker is
 * unavailable so callers can skip, unless OPENGENI_REQUIRE_REAL_DB=1 requires
 * failure. OPENGENI_TEST_PG_URL uses the same role and
 * extension posture on an existing native test cluster without Docker.
 */
export async function acquireOwnerMigratedTestDatabase(
  label = "owner-migrated",
): Promise<OwnerMigratedTestDatabase | null> {
  const acquired = await ensureContainerAndAcquire();
  if (!acquired) {
    return null;
  }

  const dbName = uniqueDbName(label);
  const ownerRole = `${dbName}_owner`.slice(0, 63);
  const ownerPassword = crypto.randomUUID().replace(/-/g, "");
  const adminUrl = databaseUrl(dbName);
  const ownerUrl = databaseUrl(dbName, ownerRole, ownerPassword);

  const root = postgres(ADMIN_URL, { max: 1 });
  let admin: postgres.Sql | null = null;
  try {
    // NOCREATEROLE/NOCREATEDB/NOREPLICATION mirror `provision-roles`' posture for
    // the app role; the owner additionally needs nothing beyond object ownership
    // because the superuser creates the database and the extensions for it.
    await root.unsafe(
      `CREATE ROLE "${ownerRole}" WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE
         NOCREATEDB NOREPLICATION PASSWORD '${ownerPassword}'`,
    );
    await root.unsafe(`CREATE DATABASE "${dbName}" OWNER "${ownerRole}"`);
    await recordDatabaseOwner(root, dbName);
    await root.end().catch(() => undefined);

    admin = postgres(adminUrl, { max: 2 });
    await admin.unsafe(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);
    await admin.unsafe(`CREATE EXTENSION IF NOT EXISTS vector`);
    await admin.unsafe(`GRANT CREATE, USAGE ON SCHEMA public TO "${ownerRole}"`);

    let released = false;
    return {
      ownerUrl,
      ownerRole,
      adminUrl,
      admin,
      appPassword: APP_PASSWORD,
      release: async () => {
        if (released) {
          return;
        }
        released = true;
        await admin?.end().catch(() => undefined);
        // The database must go first: a role cannot be dropped while it owns one.
        await dropDatabaseAndRelease(dbName, acquired);
        const dropper = postgres(ADMIN_URL, { max: 1 });
        await dropper.unsafe(`DROP ROLE IF EXISTS "${ownerRole}"`).catch(() => undefined);
        await dropper.end().catch(() => undefined);
      },
    };
  } catch (err) {
    await admin?.end().catch(() => undefined);
    await root.end().catch(() => undefined);
    const cleanup = postgres(ADMIN_URL, { max: 1 });
    await cleanup.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
    await cleanup.unsafe(`DROP ROLE IF EXISTS "${ownerRole}"`).catch(() => undefined);
    await cleanup.end().catch(() => undefined);
    await releaseContainer(acquired).catch(() => undefined);
    throw err;
  }
}

export type RestrictedRuntimeTestDatabase = {
  /** Dedicated data schema the migration owner migrated into. */
  schema: string;
  /** opengeni_app URL; pass `{ searchPath: schema }` to createDb. */
  appUrl: string;
  /** Non-superuser migration owner URL; set `search_path` to `schema`. */
  ownerUrl: string;
  /** Superuser pool on the same database with `search_path` set to the schema. */
  admin: postgres.Sql;
  /** Superuser URL for the same database (e.g. for a child process); set `search_path` to `schema`. */
  adminUrl: string;
  /** Name of the NOSUPERUSER NOBYPASSRLS migration owner. */
  ownerRole: string;
  release: () => Promise<void>;
};

/**
 * The production database posture in one call: a NOSUPERUSER NOBYPASSRLS
 * migration owner, a dedicated (non-public) data schema migrated by that
 * owner, and the restricted application role provisioned with FORCE RLS.
 * SECURITY DEFINER routines then run as a role that FORCE RLS binds, exactly
 * as deployed, unlike the superuser-owned shared template. Returns null when
 * no test PostgreSQL is available.
 */
export async function acquireRestrictedRuntimeTestDatabase(
  label = "restricted-runtime",
  schema = "og_data",
): Promise<RestrictedRuntimeTestDatabase | null> {
  if (!/^[a-z_][a-z0-9_]{0,40}$/.test(schema)) throw new Error("Invalid test schema name");
  const owner = await acquireOwnerMigratedTestDatabase(label);
  if (!owner) return null;
  let admin: postgres.Sql | null = null;
  try {
    const { migrate } = await import("@opengeni/db/migrate");
    const { provisionRoles } = await import("@opengeni/db/provision-roles");
    await owner.admin.unsafe(
      `CREATE SCHEMA IF NOT EXISTS ${schema} AUTHORIZATION "${owner.ownerRole}"`,
    );
    await owner.admin.unsafe(`ALTER EXTENSION vector SET SCHEMA ${schema}`);
    await migrate(owner.ownerUrl, schema, { applicationDatabaseRoles: ["opengeni_app"] });
    await provisionRoles(owner.adminUrl, {
      targetSchema: schema,
      appRole: "opengeni_app",
      appPassword: owner.appPassword,
      rlsStrategy: "force",
    });
    const appUrl = new URL(owner.adminUrl);
    appUrl.username = "opengeni_app";
    appUrl.password = owner.appPassword;
    admin = postgres(owner.adminUrl, { max: 4, connection: { search_path: schema } });
    const pool = admin;
    return {
      schema,
      appUrl: appUrl.toString(),
      ownerUrl: owner.ownerUrl,
      admin: pool,
      adminUrl: owner.adminUrl,
      ownerRole: owner.ownerRole,
      release: async () => {
        await pool.end().catch(() => undefined);
        await owner.release();
      },
    };
  } catch (error) {
    await admin?.end().catch(() => undefined);
    await owner.release();
    throw error;
  }
}

// Re-export so callers don't need to import the constant from elsewhere.
export const SHARED_TEST_PG_IMAGE = IMAGE;

const SHARED_TEST_CONTAINER_SPEC_LABEL = "com.opengeni.shared-pg-spec";

/*
 * Parallel queries allocate dynamic shared memory in /dev/shm, and Docker's
 * 64 MB default is too small for hundreds of concurrent test connections: a
 * single parallel hash can ask for 32 MB, the allocation fails with "No space
 * left on device", and a FORCE drop issued right after such a failure has
 * crashed the whole server into recovery. 1 GB is a tmpfs ceiling, not a
 * reservation; only used pages count.
 */
function sharedTestContainerOptions(): string[] {
  return [
    "--shm-size=1g",
    "-e",
    `POSTGRES_PASSWORD=${PASSWORD}`,
    "-p",
    `${PORT}:5432`,
    "--name",
    CONTAINER,
  ];
}

const SHARED_TEST_SERVER_ARGS = ["-c", "max_connections=1000", "-c", "shared_buffers=256MB"];

/** Fingerprint of everything that shapes the container; stamped on it as a label. */
export function sharedTestContainerSpec(): string {
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([sharedTestContainerOptions(), IMAGE, SHARED_TEST_SERVER_ARGS]))
    .digest("hex")
    .slice(0, 16);
}

/** `docker run` arguments for the shared test server. */
export function sharedTestContainerRunArgs(): string[] {
  return [
    "run",
    "-d",
    ...sharedTestContainerOptions(),
    "--label",
    `${SHARED_TEST_CONTAINER_SPEC_LABEL}=${sharedTestContainerSpec()}`,
    IMAGE,
    ...SHARED_TEST_SERVER_ARGS,
  ];
}

/**
 * The container is kept warm indefinitely, so a changed run spec (for example
 * more shared memory) would otherwise never reach a long-lived machine. Replace
 * a container built from another spec, but only while nobody holds it: a
 * container in use is never disturbed, and the next idle acquire upgrades it.
 */
export function sharedTestContainerNeedsReplacement(input: {
  runningSpec: string | null;
  liveHolders: number;
}): boolean {
  return (
    input.liveHolders === 0 &&
    input.runningSpec !== null &&
    input.runningSpec !== sharedTestContainerSpec()
  );
}

/**
 * The spec label of the running container, "" for a container without one, or
 * null when there is no container or Docker cannot answer (never replace then).
 */
async function probeContainerSpec(): Promise<{ id: string; spec: string } | null> {
  try {
    const result = await docker([
      "inspect",
      "--type",
      "container",
      "--format",
      "{{.Id}}\t{{json .Config.Labels}}",
      CONTAINER,
    ]);
    const [id, labelsJson, ...extra] = result.stdout.trim().split("\t");
    if (extra.length > 0 || !id || !/^[a-f0-9]{64}$/u.test(id) || labelsJson === undefined) {
      return null;
    }
    const labels = JSON.parse(labelsJson) as Record<string, unknown> | null;
    const spec = labels?.[SHARED_TEST_CONTAINER_SPEC_LABEL];
    return { id, spec: typeof spec === "string" ? spec : "" };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Best-effort reaping of orphaned per-test databases and stale templates in
// the shared test PostgreSQL (see REAPING ORPHANS in the header).
//
// Every per-test database is created by a live test process and normally
// dropped by its `release()`. A process that is killed, crashes or times out
// never drops it, and on a long-lived shared server those orphans fill the
// disk. The reaper finds them and drops them, with one safety rule: never
// drop a database a live test may be using or about to use.
//
// - Ownership. Right after creating a database the harness records its owner
//   (host, boot id, pid namespace, pid and process start time) as the
//   database comment. A database whose owner ran on this same host, boot and
//   pid namespace and is no longer running (or whose pid now belongs to a
//   different process) is an orphan. With `sameMachineServer` (the loopback
//   Docker fixture, which only this machine can reach) so is one whose owner
//   ran on this host before its last reboot.
// - A database without any comment (made by an older checkout) is an orphan
//   only after it stays without connections and without any new client
//   session (autovacuum does not count) across reaper passes spanning
//   `idleWindowMs`; one whose owner
//   runs where we cannot check it gets `foreignIdleWindowMs`. A database with
//   any other comment (for example retainTestDatabase()) is never dropped.
// - Drops never use FORCE, so a database that gains a connection is skipped
//   instead of broken. Only `og_<label>_<12 hex>` names and unmarked
//   template-named leftovers are considered; `postgres` and every other
//   database are never candidates.
// - Template pruning runs when `pruneTemplates` is set (the harness sets it
//   unless OPENGENI_TEST_PG_PRUNE_TEMPLATES=0). Templates carry a last-used
//   stamp written by each clone. A template idle
//   for `templateMinIdleMs` outside the `templateKeep` most recently used, or
//   idle for `templateRetentionMs`, is pruned; one only the reaper has stamped
//   (an older checkout's) after `templateReaperStampRetentionMs`. At most
//   `maxTemplateDrops` go per pass, never the templates this checkout uses. A
//   clone whose template vanished rebuilds it (cloneFromTemplate), and the
//   template build is lock-guarded.
// - Scratch login roles named `opengeni_bypass_<32 hex>` or
//   `migration_<4 digits>_<32 hex>` (a test records its owner with
//   recordTestRoleOwner()) follow the database owner and idle rules; one with
//   a current connection is never dropped; one without an owner record waits
//   `unownedRoleIdleWindowMs`. Before DROP ROLE, which also removes their
//   memberships, privileges they hold are revoked in the harness's own
//   databases (templates under the container lock); a role with privileges
//   anywhere else, or owning objects, is kept with a note. Template builds also
//   strip grants to scratch roles that some migrations copy to every
//   privileged role, so templates never carry them (scrubScratchRoleGrants).
//   Each process's first acquisition also removes the memberships of
//   unconnected scratch roles whose owner provably died
//   (detachDeadScratchRoles), so a leftover member of opengeni_app cannot
//   block role provisioning while it waits for the reaper.
// - `shouldStop` is checked before every drop; a pass that stops early, or
//   reaches `maxDrops`, `maxTemplateDrops` or its deadline, reports
//   `complete: false`, and the next pass carries on.
// Every failure is reported in the result and never thrown.
// ---------------------------------------------------------------------------

export const DB_OWNER_COMMENT_PREFIX = "opengeni-test-db:v1 ";
export const DB_RETAINED_COMMENT = "opengeni-test-db:retained";
export const TEMPLATE_COMMENT_PREFIX = "opengeni-test-template:v1 ";

export type ProcessIdentity = {
  host: string;
  /** Linux boot id; "" where unavailable. */
  boot: string;
  /** Linux pid namespace (`pid:[inode]`); "" where unavailable. */
  pidns: string;
};

export type DatabaseOwner = ProcessIdentity & {
  pid: number;
  /** Process start time in clock ticks since boot (Linux); "" where unavailable. */
  start: string;
};

function readTrimmed(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

/** The machine-and-namespace identity a pid is meaningful in. */
export function currentProcessIdentity(): ProcessIdentity {
  let pidns = "";
  try {
    pidns = readlinkSync("/proc/self/ns/pid");
  } catch {
    // not Linux
  }
  // Test-only: a scoped run looks like another machine to every other
  // reaper, so only the scoped reaper can ever judge its owners dead.
  const scope = process.env.OPENGENI_TEST_PG_REAP_SCOPE?.trim();
  return {
    host: scope ? `${hostname()}#${scope}` : hostname(),
    boot: readTrimmed("/proc/sys/kernel/random/boot_id"),
    pidns,
  };
}

/** Start time of `pid` (field 22 of /proc/<pid>/stat), "" if unknown. */
export function processStartTime(pid: number): string {
  const stat = readTrimmed(`/proc/${pid}/stat`);
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return fields[19] ?? "";
}

export function currentDatabaseOwner(): DatabaseOwner {
  return {
    ...currentProcessIdentity(),
    pid: process.pid,
    start: processStartTime(process.pid),
  };
}

export function databaseOwnerComment(owner: DatabaseOwner = currentDatabaseOwner()): string {
  return `${DB_OWNER_COMMENT_PREFIX}${JSON.stringify(owner)}`;
}

export function parseDatabaseOwnerComment(comment: string | null): DatabaseOwner | null {
  if (!comment?.startsWith(DB_OWNER_COMMENT_PREFIX)) return null;
  try {
    const value = JSON.parse(comment.slice(DB_OWNER_COMMENT_PREFIX.length)) as Partial<
      Record<keyof DatabaseOwner, unknown>
    >;
    if (
      typeof value.host !== "string" ||
      typeof value.boot !== "string" ||
      typeof value.pidns !== "string" ||
      typeof value.start !== "string" ||
      typeof value.pid !== "number" ||
      !Number.isSafeInteger(value.pid) ||
      value.pid <= 0
    ) {
      return null;
    }
    return {
      host: value.host,
      boot: value.boot,
      pidns: value.pidns,
      pid: value.pid,
      start: value.start,
    };
  } catch {
    return null;
  }
}

export type OwnerStatus = "alive" | "dead" | "unknown";

/**
 * "dead" only when the owner provably ran in this exact host, boot and pid
 * namespace and its pid is gone or now belongs to a different process.
 * With `sameMachine` (the server is the loopback Docker fixture, which only
 * this machine's processes can reach), an owner on this host from an earlier
 * boot is dead too: no process survives a reboot.
 * Anything we cannot see from here is "unknown", never "dead".
 */
export function ownerStatus(
  owner: DatabaseOwner,
  here: ProcessIdentity = currentProcessIdentity(),
  probe: { alive: (pid: number) => boolean; startTime: (pid: number) => string } = {
    alive: processIsAlive,
    startTime: processStartTime,
  },
  options: { sameMachine?: boolean } = {},
): OwnerStatus {
  if (
    options.sameMachine === true &&
    owner.host === here.host &&
    owner.boot !== "" &&
    here.boot !== "" &&
    owner.boot !== here.boot
  ) {
    return "dead";
  }
  if (owner.host !== here.host || owner.boot !== here.boot || owner.pidns !== here.pidns) {
    return "unknown";
  }
  if (!probe.alive(owner.pid)) return "dead";
  if (owner.start !== "") {
    const start = probe.startTime(owner.pid);
    // A readable, different start time means the pid was reused.
    if (start !== "" && start !== owner.start) return "dead";
  }
  return "alive";
}

/**
 * `by: "harness"` when an acquisition cloned the template; `"reaper"` when the
 * reaper first saw a template that an older checkout built and never stamps.
 */
export type TemplateStamp = { lastUsedAt: number; by: "harness" | "reaper" };

export function templateStampComment(now: number, by: TemplateStamp["by"] = "harness"): string {
  return `${TEMPLATE_COMMENT_PREFIX}${JSON.stringify({ lastUsedAt: now, by })}`;
}

export function parseTemplateStamp(comment: string | null): TemplateStamp | null {
  if (!comment?.startsWith(TEMPLATE_COMMENT_PREFIX)) return null;
  try {
    const value = JSON.parse(comment.slice(TEMPLATE_COMMENT_PREFIX.length)) as {
      lastUsedAt?: unknown;
      by?: unknown;
    };
    return typeof value.lastUsedAt === "number" && Number.isFinite(value.lastUsedAt)
      ? { lastUsedAt: value.lastUsedAt, by: value.by === "harness" ? "harness" : "reaper" }
      : null;
  } catch {
    return null;
  }
}

export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** `og_<label up to 24>_<12 hex>`, the harness's per-test naming scheme. */
export function isPerTestDatabaseName(
  name: string,
  scopePrefix = "og_",
  templatePrefix = "og_test_template_",
): boolean {
  if (!scopePrefix.startsWith("og_") || !name.startsWith(scopePrefix)) return false;
  if (name.startsWith(templatePrefix)) return false;
  return /^og_[a-z0-9_]{0,24}_[0-9a-f]{12}$/u.test(name);
}

/**
 * Scratch login roles tests create on the shared cluster:
 * `opengeni_bypass_<32 hex>` and `migration_<4 digits>_<32 hex>`. A PostgreSQL
 * regular expression (also valid in JavaScript).
 */
export const SCRATCH_ROLE_PATTERN = "^(opengeni_bypass_|migration_[0-9]{4}_)[0-9a-f]{32}$";

/** The scratch-role pattern, or `<rolePrefix><32 hex>` for a scoped prefix. */
export function scratchRolePattern(rolePrefix?: string): string {
  return rolePrefix ? `^${escapeRegExp(rolePrefix)}[0-9a-f]{32}$` : SCRATCH_ROLE_PATTERN;
}

export function isScratchTestRoleName(name: string, rolePrefix?: string): boolean {
  return new RegExp(scratchRolePattern(rolePrefix), "u").test(name);
}

/**
 * In the database `sql` is connected to, revoke every privilege held by
 * scratch roles matching `pattern` (or only `onlyRole`), with DROP OWNED BY.
 * Some migrations copy grants to every existing role that already has certain
 * privileges, so a template built while a test's scratch role exists would
 * otherwise carry grants to it into every clone, and the role could then
 * never be dropped. A role that owns objects here is left alone, since DROP
 * OWNED BY would drop them. Returns the roles scrubbed.
 */
export async function scrubScratchRoleGrants(
  sql: postgres.Sql,
  options: { pattern?: string; onlyRole?: string } = {},
): Promise<string[]> {
  const roles = await sql<{ rolname: string }[]>`
    SELECT r.rolname
      FROM pg_roles r
     WHERE r.rolname ~ ${options.pattern ?? SCRATCH_ROLE_PATTERN}
       AND (${options.onlyRole ?? null}::text IS NULL OR r.rolname = ${options.onlyRole ?? null})
       AND EXISTS (
             SELECT 1 FROM pg_shdepend s
              WHERE s.refclassid = 'pg_authid'::regclass AND s.refobjid = r.oid
                AND s.deptype IN ('a', 'r')
                AND s.dbid IN (0, (SELECT oid FROM pg_database WHERE datname = current_database())))
       AND NOT EXISTS (
             SELECT 1 FROM pg_shdepend s
              WHERE s.refclassid = 'pg_authid'::regclass AND s.refobjid = r.oid
                AND s.deptype = 'o'
                AND s.dbid IN (0, (SELECT oid FROM pg_database WHERE datname = current_database())))
     ORDER BY r.rolname`;
  const scrubbed: string[] = [];
  for (const { rolname } of roles) {
    await sql.unsafe(`DROP OWNED BY ${quoteIdent(rolname)}`);
    scrubbed.push(rolname);
  }
  return scrubbed;
}

/**
 * Remove every role membership (both directions) of scratch test roles whose
 * owner provably died and that have no connection. A run killed mid-test can
 * leave its scratch role a member of `opengeni_app`, which makes every other
 * run's role provisioning refuse to normalize `opengeni_app` until the role
 * is gone. This is quick (catalog only) and runs on acquisition; the
 * background reaper drops the role and its grants later. Roles without an
 * owner record, or with an owner this process cannot verify, are left alone.
 * Best effort: never throws. Returns the roles it detached.
 */
export async function detachDeadScratchRoles(
  sql: postgres.Sql,
  options: {
    rolePrefix?: string;
    here?: ProcessIdentity;
    probe?: ReapOptions["probe"];
    sameMachineServer?: boolean;
  } = {},
): Promise<string[]> {
  const detached: string[] = [];
  try {
    const roles = await sql<{ rolname: string; comment: string | null; connections: number }[]>`
      SELECT r.rolname, shobj_description(r.oid, 'pg_authid') AS comment,
             (SELECT count(*)::int FROM pg_stat_activity a WHERE a.usesysid = r.oid) AS connections
        FROM pg_roles r
       WHERE r.rolname ~ ${scratchRolePattern(options.rolePrefix)}
         AND EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid OR m.roleid = r.oid)`;
    const here = options.here ?? currentProcessIdentity();
    for (const role of roles) {
      if (!isScratchTestRoleName(role.rolname, options.rolePrefix) || role.connections > 0)
        continue;
      const owner = parseDatabaseOwnerComment(role.comment);
      if (
        !owner ||
        ownerStatus(owner, here, options.probe, {
          sameMachine: options.sameMachineServer === true,
        }) !== "dead"
      ) {
        continue;
      }
      try {
        const memberships = await sql<{ granted: string; member: string; grantor: string }[]>`
          SELECT g.rolname AS granted, r.rolname AS member, gr.rolname AS grantor
            FROM pg_auth_members m
            JOIN pg_roles g ON g.oid = m.roleid
            JOIN pg_roles r ON r.oid = m.member
            JOIN pg_roles gr ON gr.oid = m.grantor
           WHERE g.rolname = ${role.rolname} OR r.rolname = ${role.rolname}`;
        for (const { granted, member, grantor } of memberships) {
          const revoke = `REVOKE ${quoteIdent(granted)} FROM ${quoteIdent(member)}`;
          // GRANTED BY another role needs PostgreSQL 16; older servers only
          // know grants by the current user.
          await sql
            .unsafe(`${revoke} GRANTED BY ${quoteIdent(grantor)}`)
            .catch(() => sql.unsafe(revoke));
        }
        // A plain REVOKE of someone else's grant only warns: report what is
        // actually gone.
        const [left] = await sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_auth_members m
            JOIN pg_roles r ON r.rolname = ${role.rolname}
           WHERE m.member = r.oid OR m.roleid = r.oid`;
        if ((left?.n ?? 0) > 0) {
          void reaperNote(`could not detach ${role.rolname}: ${left?.n} membership(s) remain`);
          continue;
        }
        detached.push(role.rolname);
      } catch (error) {
        void reaperNote(`could not detach ${role.rolname}: ${String(error)}`);
      }
    }
  } catch (error) {
    void reaperNote(`could not check scratch roles: ${String(error)}`);
  }
  if (detached.length > 0) {
    void reaperNote(`detached dead scratch role(s) from their memberships: ${detached.join(" ")}`);
  }
  return detached;
}

let scratchRolesDetached = false;

/** detachDeadScratchRoles once per process on this harness's cluster. */
async function detachDeadScratchRolesOnce(): Promise<void> {
  if (scratchRolesDetached || process.env.OPENGENI_TEST_PG_REAP?.trim() === "0") return;
  scratchRolesDetached = true;
  const scope = process.env.OPENGENI_TEST_PG_REAP_SCOPE?.trim();
  const scoped = scope && /^og_[a-z0-9_]+$/u.test(scope) ? scope : undefined;
  let sql: postgres.Sql | null = null;
  try {
    sql = postgres(ADMIN_URL, {
      max: 1,
      connect_timeout: 10,
      onnotice: () => undefined,
      connection: { lock_timeout: 2000, statement_timeout: 30_000, application_name: "og-reaper" },
    });
    await detachDeadScratchRoles(sql, {
      ...(scoped ? { rolePrefix: `${scoped}bypass_` } : {}),
      sameMachineServer: !NATIVE_PG_URL,
    });
  } catch (error) {
    void reaperNote(`could not check scratch roles: ${String(error)}`);
  } finally {
    await sql?.end({ timeout: 5 }).catch(() => undefined);
  }
}

/**
 * Record this process as the owner of a scratch role a test just created on
 * the shared cluster (named to match SCRATCH_ROLE_PATTERN), so the reaper can
 * drop it, with its memberships, if the test dies before dropping it. Best
 * effort: without the record the reaper falls back to its idle-window rule.
 */
export async function recordTestRoleOwner(sql: postgres.Sql, roleName: string): Promise<void> {
  await sql
    .unsafe(`COMMENT ON ROLE ${quoteIdent(roleName)} IS ${quoteLiteral(databaseOwnerComment())}`)
    .catch(
      (error: unknown) =>
        void reaperNote(`could not record owner of ${roleName}: ${String(error)}`),
    );
}

export function isTemplateDatabaseName(
  name: string,
  templatePrefix = "og_test_template_",
): boolean {
  return new RegExp(`^${escapeRegExp(templatePrefix)}[0-9a-f]{12}(_w[0-9a-f]{8})?$`, "u").test(
    name,
  );
}

type Observation = { oid: string; sessions: string; since: number };
type ObservationState = {
  databases: Record<string, Observation>;
  /** Scratch login roles; `sessions` is unused ("0"). */
  roles: Record<string, Observation>;
};

async function readObservations(path: string): Promise<ObservationState> {
  const valid = (entries: unknown): Record<string, Observation> => {
    const kept: Record<string, Observation> = {};
    if (!entries || typeof entries !== "object") return kept;
    for (const [name, entry] of Object.entries(entries as Record<string, Partial<Observation>>)) {
      if (
        entry &&
        typeof entry.oid === "string" &&
        typeof entry.sessions === "string" &&
        typeof entry.since === "number"
      ) {
        kept[name] = entry as Observation;
      }
    }
    return kept;
  };
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<ObservationState>;
    return { databases: valid(parsed.databases), roles: valid(parsed.roles) };
  } catch {
    // missing or unreadable: start over (only delays legacy reaping)
  }
  return { databases: {}, roles: {} };
}

async function writeObservations(path: string, state: ObservationState): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(state), "utf8");
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export type ReapOptions = {
  /** Superuser maintenance URL of the shared cluster. */
  adminUrl: string;
  /** Where idle observations of unowned databases persist between passes. */
  observationsPath: string;
  /** Only databases whose names start with this (and match the scheme). */
  scopePrefix?: string;
  templatePrefix?: string;
  /**
   * Scratch roles considered: `<rolePrefix><32 hex>`. Defaults to
   * `<scopePrefix>bypass_` when `scopePrefix` is set, else the global
   * SCRATCH_ROLE_PATTERN.
   */
  rolePrefix?: string;
  /** Idle window for scratch roles without an owner record. */
  unownedRoleIdleWindowMs?: number;
  /** Templates never pruned (this checkout's). */
  protectedTemplates?: readonly string[];
  /** Run template pruning under the harness's container lock. */
  withTemplateLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Prune stale templates. Off unless `true` (the harness sets it from templatePruningEnabled). */
  pruneTemplates?: boolean;
  /**
   * The server is reachable only from this machine (the loopback Docker
   * fixture), so owners recorded on this host before its last reboot are dead.
   */
  sameMachineServer?: boolean;
  /** Checked before every drop: once true, the pass stops and reports itself incomplete. */
  shouldStop?: () => boolean;
  /** Classify and report without dropping or stamping anything. */
  dryRun?: boolean;
  idleWindowMs?: number;
  templateRetentionMs?: number;
  /**
   * Idle time after which a template goes when only the reaper has stamped it
   * (built by a checkout that predates stamping and so never stamps it).
   */
  templateReaperStampRetentionMs?: number;
  /** Template drops per pass; each holds the container lock briefly. */
  maxTemplateDrops?: number;
  /** Idle window for owner records this reaper cannot verify. */
  foreignIdleWindowMs?: number;
  /** How many most recently used templates may idle up to the retention. */
  templateKeep?: number;
  /** Idle time after which a template outside the most recent `templateKeep` goes. */
  templateMinIdleMs?: number;
  maxDrops?: number;
  deadlineMs?: number;
  now?: () => number;
  here?: ProcessIdentity;
  probe?: { alive: (pid: number) => boolean; startTime: (pid: number) => string };
};

export type ReapResult = {
  /** Dropped (or, in a dry run, would drop). */
  dropped: string[];
  kept: number;
  templatesDropped: string[];
  /** Scratch test roles dropped (or, in a dry run, would drop). */
  rolesDropped: string[];
  errors: string[];
  /**
   * False when the pass left work for a later one: it was asked to stop, or
   * reached `maxDrops`, `maxTemplateDrops` or its deadline.
   */
  complete: boolean;
};

export const DEFAULT_IDLE_WINDOW_MS = 15 * 60_000;
export const DEFAULT_TEMPLATE_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const DEFAULT_TEMPLATE_KEEP = 10;
export const DEFAULT_TEMPLATE_REAPER_STAMP_RETENTION_MS = 2 * 24 * 60 * 60_000;
export const DEFAULT_MAX_TEMPLATE_DROPS = 5;
export const DEFAULT_FOREIGN_IDLE_WINDOW_MS = 6 * 60 * 60_000;
export const DEFAULT_TEMPLATE_MIN_IDLE_MS = 6 * 60 * 60_000;
export const DEFAULT_UNOWNED_ROLE_IDLE_WINDOW_MS = 60 * 60_000;

type DatabaseRow = {
  oid: string;
  datname: string;
  datistemplate: boolean;
  comment: string | null;
  connections: number;
  /** Client sessions ever opened (autovacuum workers do not count). */
  sessions: string;
};

function short(error: unknown): string {
  const message = String((error as { message?: unknown })?.message ?? error);
  return message.split("\n")[0]!.slice(0, 200);
}

/**
 * One reaping pass. Never throws: every failure (unreachable server, failed
 * drop, lock timeout, missing privilege) is recorded in `errors`.
 */
export async function reapOrphanedTestDatabases(options: ReapOptions): Promise<ReapResult> {
  const result: ReapResult = {
    dropped: [],
    kept: 0,
    templatesDropped: [],
    rolesDropped: [],
    errors: [],
    complete: true,
  };
  const now = options.now ?? Date.now;
  const started = now();
  const scopePrefix = options.scopePrefix ?? "og_";
  const templatePrefix = options.templatePrefix ?? "og_test_template_";
  const idleWindowMs = options.idleWindowMs ?? DEFAULT_IDLE_WINDOW_MS;
  const foreignIdleWindowMs = Math.max(
    idleWindowMs,
    options.foreignIdleWindowMs ?? DEFAULT_FOREIGN_IDLE_WINDOW_MS,
  );
  const maxDrops = options.maxDrops ?? 200;
  const deadline = started + (options.deadlineMs ?? 5 * 60_000);
  const halted = () => now() > deadline || options.shouldStop?.() === true;
  const here = options.here ?? currentProcessIdentity();
  const sameMachine = options.sameMachineServer === true;
  let sql: postgres.Sql | null = null;
  try {
    sql = postgres(options.adminUrl, {
      max: 1,
      connect_timeout: 10,
      onnotice: () => undefined,
      // Never wait on a database someone is creating, cloning or dropping.
      connection: { lock_timeout: 2000, statement_timeout: 120_000, application_name: "og-reaper" },
    });
    const rows = (await sql`
      SELECT d.oid::text AS oid, d.datname, d.datistemplate,
             shobj_description(d.oid, 'pg_database') AS comment,
             -- Autovacuum is not a user (it visits any database that was ever
             -- connected to, and DROP DATABASE stops it); anything else counts.
             (SELECT count(*)::int FROM pg_stat_activity a
               WHERE a.datid = d.oid
                 AND a.backend_type IS DISTINCT FROM 'autovacuum worker') AS connections,
             coalesce(s.sessions, 0)::text AS sessions
        FROM pg_database d
        LEFT JOIN pg_stat_database s ON s.datid = d.oid
       WHERE starts_with(d.datname, ${scopePrefix})
    `) as unknown as DatabaseRow[];

    const observations = await readObservations(options.observationsPath);
    const nextObservations: ObservationState = { databases: {}, roles: {} };
    const candidates: DatabaseRow[] = [];
    for (const row of rows) {
      if (row.datistemplate) continue;
      // A template-named database that is not (or no longer) marked as a
      // template: a crashed build or a prune interrupted after unmarking.
      // A build in progress opens separate connections with short gaps
      // between them, but each one starts a new session, so the idle rule
      // (no new session across the whole window) still never drops it.
      const unmarkedTemplate = isTemplateDatabaseName(row.datname, templatePrefix);
      if (!unmarkedTemplate && !isPerTestDatabaseName(row.datname, scopePrefix, templatePrefix)) {
        continue;
      }
      if (row.connections > 0) {
        result.kept += 1;
        continue;
      }
      // A half-dropped ("invalid") database is usually its owner's drop in
      // progress, so it takes the same owner and idle rules as any other.
      const owner = parseDatabaseOwnerComment(row.comment);
      if (!owner && row.comment && !unmarkedTemplate) {
        // Someone annotated it, for example retainTestDatabase(): keep it.
        result.kept += 1;
        continue;
      }
      const status = owner ? ownerStatus(owner, here, options.probe, { sameMachine }) : "unknown";
      if (status === "dead") {
        candidates.push(row);
        continue;
      }
      if (status === "alive") {
        result.kept += 1;
        continue;
      }
      // Unknown owner: orphan only after staying idle across the window. An
      // owner we cannot check (another host or pid namespace) may simply not
      // have connected yet, so it gets a much longer window.
      const window = owner ? foreignIdleWindowMs : idleWindowMs;
      const previous = observations.databases[row.datname];
      const since =
        previous && previous.oid === row.oid && previous.sessions === row.sessions
          ? previous.since
          : now();
      nextObservations.databases[row.datname] = { oid: row.oid, sessions: row.sessions, since };
      if (now() - since >= window) {
        candidates.push(row);
      } else {
        result.kept += 1;
      }
    }

    for (const row of candidates) {
      if (result.dropped.length >= maxDrops || halted()) {
        result.kept += 1;
        result.complete = false;
        continue;
      }
      if (options.dryRun) {
        result.dropped.push(row.datname);
        continue;
      }
      try {
        // No FORCE: a database that gained a connection fails here and is kept.
        await sql.unsafe(`DROP DATABASE ${quoteIdent(row.datname)}`);
        result.dropped.push(row.datname);
        delete nextObservations.databases[row.datname];
      } catch (error) {
        delete nextObservations.databases[row.datname];
        // Already gone (its owner or another reaper dropped it): not ours.
        if ((error as { code?: unknown })?.code === "3D000") continue;
        result.kept += 1;
        nextObservations.databases[row.datname] = observations.databases[row.datname] ?? {
          oid: row.oid,
          sessions: row.sessions,
          since: now(),
        };
        result.errors.push(`${row.datname}: ${short(error)}`);
        continue;
      }
      // acquireOwnerMigratedTestDatabase's per-database login role.
      const ownerRole = `${row.datname}_owner`.slice(0, 63);
      try {
        const [role] = await sql`SELECT 1 FROM pg_roles WHERE rolname = ${ownerRole}`;
        if (role) await sql.unsafe(`DROP ROLE IF EXISTS ${quoteIdent(ownerRole)}`);
      } catch (error) {
        result.errors.push(`${ownerRole}: ${short(error)}`);
      }
    }

    await reapScratchRoles(sql, {
      // A pass confined to a scope never judges roles outside it either.
      rolePrefix:
        options.rolePrefix ??
        (options.scopePrefix && options.scopePrefix !== "og_"
          ? `${options.scopePrefix}bypass_`
          : undefined),
      scopePrefix,
      templatePrefix,
      adminUrl: options.adminUrl,
      withTemplateLock: options.withTemplateLock ?? ((fn) => fn()),
      observations,
      nextObservations,
      idleWindowMs,
      foreignIdleWindowMs,
      unownedRoleIdleWindowMs:
        options.unownedRoleIdleWindowMs ?? DEFAULT_UNOWNED_ROLE_IDLE_WINDOW_MS,
      maxDrops,
      halted,
      dryRun: options.dryRun === true,
      here,
      sameMachine,
      probe: options.probe,
      now,
      result,
    });

    try {
      if (!options.dryRun) await writeObservations(options.observationsPath, nextObservations);
    } catch (error) {
      result.errors.push(`observations: ${short(error)}`);
    }

    if (options.pruneTemplates === true && !options.dryRun) {
      await pruneStaleTemplates(sql, rows, {
        templatePrefix,
        protectedTemplates: new Set(options.protectedTemplates ?? []),
        retentionMs: options.templateRetentionMs ?? DEFAULT_TEMPLATE_RETENTION_MS,
        reaperStampRetentionMs: Math.min(
          options.templateReaperStampRetentionMs ?? DEFAULT_TEMPLATE_REAPER_STAMP_RETENTION_MS,
          options.templateRetentionMs ?? DEFAULT_TEMPLATE_RETENTION_MS,
        ),
        maxDrops: options.maxTemplateDrops ?? DEFAULT_MAX_TEMPLATE_DROPS,
        keep: options.templateKeep ?? DEFAULT_TEMPLATE_KEEP,
        minIdleMs: Math.min(
          options.templateMinIdleMs ?? DEFAULT_TEMPLATE_MIN_IDLE_MS,
          options.templateRetentionMs ?? DEFAULT_TEMPLATE_RETENTION_MS,
        ),
        withLock: options.withTemplateLock ?? ((fn) => fn()),
        now,
        halted,
        result,
      });
    }
  } catch (error) {
    result.errors.push(short(error));
  } finally {
    await sql?.end({ timeout: 5 }).catch(() => undefined);
  }
  return result;
}

/**
 * Drop scratch login roles (see SCRATCH_ROLE_PATTERN) that tests left behind,
 * with the same rules as databases: a provably dead owner, or, without a
 * checkable owner, no connection at any pass across the idle window. A role
 * with a live owner, a current connection or any other comment is kept.
 * Privileges it still holds in any database (for example grants a template
 * build copied to it) are revoked there first, a template only under the
 * container lock; a role that owns objects anywhere is kept and noted. DROP
 * ROLE also removes the role's memberships in both directions.
 */
async function reapScratchRoles(
  sql: postgres.Sql,
  context: {
    rolePrefix: string | undefined;
    scopePrefix: string;
    templatePrefix: string;
    adminUrl: string;
    withTemplateLock: <T>(fn: () => Promise<T>) => Promise<T>;
    observations: ObservationState;
    nextObservations: ObservationState;
    idleWindowMs: number;
    foreignIdleWindowMs: number;
    unownedRoleIdleWindowMs: number;
    maxDrops: number;
    halted: () => boolean;
    dryRun: boolean;
    here: ProcessIdentity;
    sameMachine: boolean;
    probe: ReapOptions["probe"];
    now: () => number;
    result: ReapResult;
  },
): Promise<void> {
  const { result, now } = context;
  const pattern = scratchRolePattern(context.rolePrefix);
  let roles: { oid: string; rolname: string; comment: string | null; connections: number }[];
  try {
    roles = (await sql`
      SELECT r.oid::text AS oid, r.rolname,
             shobj_description(r.oid, 'pg_authid') AS comment,
             (SELECT count(*)::int FROM pg_stat_activity a WHERE a.usesysid = r.oid) AS connections
        FROM pg_roles r
       WHERE r.rolname ~ ${pattern}
    `) as unknown as typeof roles;
  } catch (error) {
    result.errors.push(`roles: ${short(error)}`);
    return;
  }
  for (const role of roles) {
    if (!isScratchTestRoleName(role.rolname, context.rolePrefix)) continue;
    if (role.connections > 0) {
      result.kept += 1;
      continue;
    }
    const owner = parseDatabaseOwnerComment(role.comment);
    if (!owner && role.comment) {
      result.kept += 1; // annotated by someone: leave it
      continue;
    }
    const status = owner
      ? ownerStatus(owner, context.here, context.probe, { sameMachine: context.sameMachine })
      : "unknown";
    if (status === "alive") {
      result.kept += 1;
      continue;
    }
    if (status !== "dead") {
      // Roles have no session counter, so passes only see connections at
      // that moment: an unowned role (from a checkout that predates owner
      // records) waits well past any test's lifetime.
      const window = owner
        ? context.foreignIdleWindowMs
        : Math.max(context.idleWindowMs, context.unownedRoleIdleWindowMs);
      const previous = context.observations.roles[role.rolname];
      const since = previous && previous.oid === role.oid ? previous.since : now();
      context.nextObservations.roles[role.rolname] = { oid: role.oid, sessions: "0", since };
      if (now() - since < window) {
        result.kept += 1;
        continue;
      }
    }
    if (result.rolesDropped.length >= context.maxDrops || context.halted()) {
      result.kept += 1;
      result.complete = false;
      continue;
    }
    if (context.dryRun) {
      result.rolesDropped.push(role.rolname);
      continue;
    }
    try {
      // Re-check right before dropping: DROP ROLE does not wait for sessions.
      const [busy] = await sql`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE usesysid = ${role.oid}::oid`;
      if ((busy?.n as number) > 0) {
        result.kept += 1;
        continue;
      }
      if (!(await revokeScratchRoleEverywhere(sql, role, context))) {
        result.kept += 1;
        continue;
      }
      await sql.unsafe(`DROP ROLE ${quoteIdent(role.rolname)}`);
      result.rolesDropped.push(role.rolname);
      delete context.nextObservations.roles[role.rolname];
    } catch (error) {
      // Already gone: its test or another reaper dropped it.
      if ((error as { code?: unknown })?.code === "42704") {
        delete context.nextObservations.roles[role.rolname];
        continue;
      }
      result.kept += 1;
      result.errors.push(`${role.rolname}: ${short(error)}`);
    }
  }
}

/**
 * Revoke a dead scratch role's privileges in every database that records any
 * (pg_shdepend), so DROP ROLE can succeed. Returns false (with a note) when
 * it cannot: the role owns objects, a database refuses connections, or a
 * revoke fails. A template is changed only under the container lock, so no
 * build or prune runs meanwhile; a concurrent clone retries until this short
 * connection ends.
 */
async function revokeScratchRoleEverywhere(
  sql: postgres.Sql,
  role: { oid: string; rolname: string },
  context: {
    rolePrefix: string | undefined;
    scopePrefix: string;
    templatePrefix: string;
    adminUrl: string;
    withTemplateLock: <T>(fn: () => Promise<T>) => Promise<T>;
    halted: () => boolean;
    now: () => number;
    result: ReapResult;
  },
): Promise<boolean> {
  const databases = await sql<
    {
      datname: string | null;
      datistemplate: boolean | null;
      datallowconn: boolean | null;
      owns: boolean;
    }[]
  >`
    SELECT d.datname, d.datistemplate, d.datallowconn, bool_or(s.deptype = 'o') AS owns
      FROM pg_shdepend s
      LEFT JOIN pg_database d ON d.oid = s.dbid
     WHERE s.refclassid = 'pg_authid'::regclass AND s.refobjid = ${role.oid}::oid
     GROUP BY d.datname, d.datistemplate, d.datallowconn
     ORDER BY d.datname`;
  // A null name is a dependency on a shared object (a database, tablespace
  // or the role catalog itself), which is outside the test databases too.
  const owned = databases
    .filter((database) => database.owns)
    .map((database) => database.datname ?? "shared objects");
  if (owned.length > 0) {
    context.result.errors.push(`${role.rolname}: owns objects in ${owned.slice(0, 3).join(", ")}`);
    return false;
  }
  // Only ever connect to the harness's own databases: never `postgres`,
  // `template1` or anything else on a shared or developer cluster.
  const foreign = databases
    .map((database) => database.datname ?? "shared objects")
    .filter(
      (name) =>
        !isPerTestDatabaseName(name, context.scopePrefix, context.templatePrefix) &&
        !isTemplateDatabaseName(name, context.templatePrefix),
    );
  if (foreign.length > 0) {
    context.result.errors.push(
      `${role.rolname}: has privileges outside test databases (${foreign.slice(0, 3).join(", ")})`,
    );
    return false;
  }
  for (const database of databases) {
    if (context.halted()) {
      context.result.complete = false;
      return false;
    }
    if (!database.datallowconn) {
      context.result.errors.push(`${role.rolname}: ${database.datname} refuses connections`);
      return false;
    }
    const revoke = async () => {
      const url = new URL(context.adminUrl);
      url.pathname = `/${database.datname}`;
      const target = postgres(url.toString(), {
        max: 1,
        connect_timeout: 10,
        onnotice: () => undefined,
        connection: {
          lock_timeout: 2000,
          statement_timeout: 60_000,
          application_name: "og-reaper",
        },
      });
      try {
        await scrubScratchRoleGrants(target, {
          pattern: scratchRolePattern(context.rolePrefix),
          onlyRole: role.rolname,
        });
      } finally {
        await target.end({ timeout: 5 }).catch(() => undefined);
      }
    };
    try {
      if (database.datistemplate) await context.withTemplateLock(revoke);
      else await revoke();
    } catch (error) {
      // Dropped meanwhile: nothing left to revoke there.
      if ((error as { code?: unknown })?.code === "3D000") continue;
      context.result.errors.push(`${role.rolname} in ${database.datname}: ${short(error)}`);
      return false;
    }
  }
  return true;
}

async function pruneStaleTemplates(
  sql: postgres.Sql,
  rows: DatabaseRow[],
  context: {
    templatePrefix: string;
    protectedTemplates: Set<string>;
    retentionMs: number;
    reaperStampRetentionMs: number;
    maxDrops: number;
    keep: number;
    minIdleMs: number;
    withLock: <T>(fn: () => Promise<T>) => Promise<T>;
    now: () => number;
    halted: () => boolean;
    result: ReapResult;
  },
): Promise<void> {
  const { result } = context;
  const templates = rows
    .filter(
      (row) => row.datistemplate && isTemplateDatabaseName(row.datname, context.templatePrefix),
    )
    .map((row) => ({ row, stamp: parseTemplateStamp(row.comment) }));
  // The `keep` most recently cloned templates stay unless unused for the full
  // retention; any other template current code uses goes once idle for
  // `minIdleMs`. Templates only the reaper stamped belong to checkouts that
  // predate stamping, which keep using them without refreshing the stamp, so
  // they get their own, longer clock.
  const recent = new Set(
    templates
      .filter(({ stamp }) => stamp?.by === "harness")
      .sort((left, right) => right.stamp!.lastUsedAt - left.stamp!.lastUsedAt)
      .slice(0, context.keep)
      .map(({ row }) => row.datname),
  );
  const prunable: {
    row: DatabaseRow;
    lastUsedAt: number;
    minIdleMs: number;
  }[] = [];
  for (const { row, stamp } of templates) {
    if (context.protectedTemplates.has(row.datname)) continue;
    if (!stamp) {
      // Built by a checkout that predates stamping: start its clock now.
      try {
        await sql.unsafe(
          `COMMENT ON DATABASE ${quoteIdent(row.datname)} IS ${quoteLiteral(templateStampComment(context.now(), "reaper"))}`,
        );
      } catch (error) {
        result.errors.push(`${row.datname}: ${short(error)}`);
      }
      continue;
    }
    const idle = context.now() - stamp.lastUsedAt;
    const minIdleMs =
      stamp.by === "reaper"
        ? context.reaperStampRetentionMs
        : recent.has(row.datname)
          ? context.retentionMs
          : Math.min(context.minIdleMs, context.retentionMs);
    if (idle >= minIdleMs) prunable.push({ row, lastUsedAt: stamp.lastUsedAt, minIdleMs });
  }
  // Longest idle first, a few per pass: each drop briefly holds the lock that
  // every test acquisition on this machine takes. The next pass continues.
  prunable.sort((left, right) => left.lastUsedAt - right.lastUsedAt);
  if (prunable.length > context.maxDrops) result.complete = false;
  for (const { row, lastUsedAt, minIdleMs } of prunable.slice(0, context.maxDrops)) {
    if (context.halted()) {
      result.complete = false;
      break;
    }
    try {
      const dropped = await context.withLock(() =>
        dropTemplate(sql, row, lastUsedAt, { ...context, minIdleMs }),
      );
      if (dropped) result.templatesDropped.push(row.datname);
    } catch (error) {
      result.errors.push(`${row.datname}: ${short(error)}`);
    }
  }
}

/**
 * Drop one stale template. Called under the container lock, so no harness
 * process is building templates meanwhile. Every step is pinned to the oid
 * observed earlier, and a template that was used again (its stamp changed),
 * has a connection or a clone in progress is kept.
 */
async function dropTemplate(
  sql: postgres.Sql,
  row: DatabaseRow,
  observedLastUsedAt: number,
  context: { minIdleMs: number; now: () => number; result: ReapResult },
): Promise<boolean> {
  const [current] = await sql`
    SELECT shobj_description(d.oid, 'pg_database') AS comment,
           (SELECT count(*)::int FROM pg_stat_activity a
             WHERE (a.datid = d.oid AND a.backend_type IS DISTINCT FROM 'autovacuum worker')
                OR (position(d.datname IN coalesce(a.query, '')) > 0
                    AND a.state = 'active' AND a.pid <> pg_backend_pid())) AS busy
      FROM pg_database d
     WHERE d.oid = ${row.oid}::oid AND d.datname = ${row.datname} AND d.datistemplate`;
  if (!current) return false;
  const stamp = parseTemplateStamp(current.comment as string | null);
  if (
    !stamp ||
    stamp.lastUsedAt !== observedLastUsedAt ||
    context.now() - stamp.lastUsedAt < context.minIdleMs ||
    current.busy > 0
  ) {
    return false;
  }
  // PostgreSQL refuses to drop a template; unmark it first, and restore the
  // mark if the drop does not go through (for example a clone holds it).
  await sql`UPDATE pg_database SET datistemplate = false WHERE oid = ${row.oid}::oid AND datistemplate`;
  try {
    await sql.unsafe(`DROP DATABASE IF EXISTS ${quoteIdent(row.datname)}`);
    return true;
  } catch (error) {
    await sql`UPDATE pg_database SET datistemplate = true WHERE oid = ${row.oid}::oid`.catch(
      () => undefined,
    );
    context.result.errors.push(`${row.datname}: ${short(error)}`);
    return false;
  }
}

// Manual entry point: `bun packages/testing/src/shared-pg.ts --reap [--dry-run]`.
if (import.meta.main && process.argv.includes("--reap")) {
  const dryRun = process.argv.includes("--dry-run");
  await reapSharedTestDatabases({ dryRun }).then(
    (result) => {
      if (dryRun) console.log(JSON.stringify(result, null, 2));
    },
    (error: unknown) => reaperNote(`reaper failed: ${String(error)}`),
  );
  process.exit(0);
}
