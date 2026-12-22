import postgres from "postgres";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { parseTemplateStamp, quoteIdent, quoteLiteral, templateStampComment } from "./ownership";
import { scrubScratchRoleGrants } from "./scratch-roles";
import { ADMIN_URL, APP_PASSWORD, databaseUrl } from "./server";
import { TEMPLATE_STAMP_REFRESH_MS, reaperNote } from "./state-files";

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
const PACKAGES_DIR = fileURLToPath(new URL("../../../", import.meta.url));

let templateDbNameMemo: string | undefined;

/** `og_test_template_<12-hex>` — the fingerprint of THIS checkout's migration
 *  chain and template contract. Memoized (it cannot change within a process
 *  lifetime). */
export async function templateDbName(): Promise<string> {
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
  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  const hasher = new Bun.CryptoHasher("sha256");
  for (const file of files) {
    hasher.update(file);
    hasher.update("\0");
    hasher.update(readFileSync(join(migrationsDir, file)));
    hasher.update("\0");
  }
  for (const file of await templateSourceFiles(packagesDir)) {
    hasher.update(file);
    hasher.update("\0");
    hasher.update(readFileSync(join(packagesDir, file)));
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
 *
 * Every database test process runs this before its first query, over more than
 * a thousand small files, so it reads them synchronously: one await per file
 * and per candidate path costs several times the work itself.
 */
export async function templateSourceFiles(packagesDir: string): Promise<string[]> {
  const packages = new Map<string, { directory: string; manifest: PackageManifest }>();
  for (const entry of readdirSync(packagesDir).sort()) {
    try {
      const manifest = JSON.parse(
        readFileSync(join(packagesDir, entry, "package.json"), "utf8"),
      ) as PackageManifest;
      if (typeof manifest.name !== "string") continue;
      packages.set(manifest.name, { directory: entry, manifest });
    } catch {
      // not a package
    }
  }
  const known = new Map<string, boolean>();
  const isFile = (relative: string): boolean => {
    let found = known.get(relative);
    if (found === undefined) {
      found = statSync(join(packagesDir, relative), { throwIfNoEntry: false })?.isFile() === true;
      known.set(relative, found);
    }
    return found;
  };
  const files = new Set<string>();
  const scanned = new Set<string>();
  const pending: string[] = [];
  const add = (relative: string) => {
    files.add(relative);
    if (scanned.has(relative)) return;
    scanned.add(relative);
    pending.push(relative);
  };
  const addTree = (directory: string) => {
    for (const file of sourceFiles(join(packagesDir, directory))) add(`${directory}/${file}`);
  };
  // Hashed, but only followed where the build actually imports them.
  for (const file of sourceFiles(join(packagesDir, "db/src"))) files.add(`db/src/${file}`);
  for (const entry of TEMPLATE_ENTRY_POINTS) if (isFile(entry)) add(entry);

  const resolveFile = (base: string): string | null => {
    const candidates = [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}/index.ts`,
      base.replace(/\.[cm]?js$/u, ".ts"),
      base.replace(/\.[cm]?js$/u, ".tsx"),
    ];
    for (const candidate of candidates) if (isFile(candidate)) return candidate;
    return null;
  };
  const resolveWorkspace = (specifier: string): void => {
    const match = /^(@[^/]+\/[^/]+|[^@./][^/]*)(\/.*)?$/u.exec(specifier);
    const target = match ? packages.get(match[1]!) : undefined;
    // External dependencies and the harness itself are not template inputs.
    if (!target || target.manifest.name === "@opengeni/testing") return;
    const subpath = match![2] ? `.${match![2]}` : ".";
    const exported = exportTarget(target.manifest, subpath);
    const resolved = exported
      ? resolveFile(posix.join(target.directory, exported))
      : resolveFile(posix.join(target.directory, "src", subpath));
    if (resolved) add(resolved);
    else addTree(`${target.directory}/src`);
  };

  const transpilers = {
    ts: new Bun.Transpiler({ loader: "ts" }),
    tsx: new Bun.Transpiler({ loader: "tsx" }),
  };
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (!SCANNABLE_SOURCE.test(file)) continue;
    let imports: { path: string }[];
    try {
      const code = readFileSync(join(packagesDir, file), "utf8");
      imports = transpilers[file.endsWith("x") ? "tsx" : "ts"].scanImports(code);
    } catch {
      continue; // still hashed; it just adds no imports
    }
    for (const { path: specifier } of imports) {
      if (specifier.startsWith(".")) {
        const resolved = resolveFile(posix.join(posix.dirname(file), specifier));
        if (resolved && !resolved.startsWith("..")) add(resolved);
      } else if (!specifier.startsWith("node:") && !specifier.startsWith("bun:")) {
        resolveWorkspace(specifier);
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
function sourceFiles(root: string, prefix = ""): string[] {
  const files: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(join(root, prefix)).sort();
  } catch {
    return files;
  }
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry}` : entry;
    if (/\.test\.|^__tests__$|^test$/u.test(entry)) continue;
    const info = statSync(join(root, relative), { throwIfNoEntry: false });
    if (info?.isDirectory()) files.push(...sourceFiles(root, relative));
    else if (info?.isFile()) files.push(relative);
  }
  return files;
}

/** Is the migrated template database present and marked ready? */
export async function templateReady(): Promise<boolean> {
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
export async function ensureTemplateBuilt(): Promise<void> {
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
export async function stampTemplateUse(root: postgres.Sql, template: string): Promise<void> {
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
