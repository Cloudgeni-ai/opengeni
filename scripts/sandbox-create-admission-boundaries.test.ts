import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

// A provider box is created only by the holder lease admission elected, under
// the request's compute policy: acquireLease issues a SandboxCreateAdmission
// to the spawner, and establishSandboxSessionFromEnvelope requires it for a
// create. These checks keep every other path from creating a box directly.
const root = fileURLToPath(new URL("..", import.meta.url));

const SOURCE_ROOTS = ["apps", "packages"];
const SKIPPED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".turbo",
  "target",
  "test",
  "tests",
  "__tests__",
  "fixtures",
]);

// Only lease admission issues a create admission.
const ADMISSION_ISSUERS = new Set([
  "packages/config/src/sandbox/compute-policy.ts",
  "packages/db/src/sandbox/lease-acquisition.ts",
]);

// The one generic create of a provider box: establishSandboxSessionFromEnvelope.
// Provider implementations create inside their own client.
const CREATE_CALLERS = new Set(["packages/runtime/src/sandbox/session-establishment.ts"]);
const PROVIDER_IMPLEMENTATIONS =
  /^packages\/runtime\/src\/sandbox\/(providers|compute|selfhosted)\//;

// Code outside the sandbox runtime that builds a raw provider client. Each
// only resumes an existing box and must never create one.
const RAW_CLIENT_BUILDERS: Record<string, string> = {
  "apps/worker/src/activities/sandbox-lease/maintenance.ts":
    "resumes the exact idle-checkpoint box of a lease",
  "apps/worker/src/activities/sandbox-lease/retained-process-probe.ts":
    "resumes the exact retained-process box of a lease",
  "apps/worker/src/activities/browser-deadline-checkpoint.ts":
    "resumes the exact box whose browser is checkpointed",
  "apps/worker/src/activities/background-command-credentials.ts":
    "resumes the exact box of a lease to renew a running command's cloud credentials",
  "apps/api/src/sandbox/access.ts": "resumes a box by its lease envelope for one operation",
  "apps/api/src/sandbox/viewer.ts": "resumes the enrolled Connected Machine of a session",
  "packages/runtime/src/runs/run-agent-stream.ts":
    "the unowned per-run path, refused while compute bounds are configured (unownedSandboxCreateIssue)",
};

const ADMIT_CALL = /\badmitSandboxCreate\(/;
const RAW_CLIENT =
  /\bcreateSandboxClient(ForBackend)?\(|\bnew [A-Z][A-Za-z]*SandboxClient\(|\bPROVIDER_REGISTRY\[[^\]]*\]\.build\b/;
const CLIENT_CREATE =
  /\b(?:client|candidate|provider|restoreClient|sandboxClient)\??\.create!?\??\(/;

function posix(path: string): string {
  return relative(root, path).split(sep).join("/");
}

function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (path: string) => {
    const stats = statSync(path);
    if (stats.isFile()) {
      if (/\.(ts|tsx)$/.test(path) && !/\.(test|spec)\.tsx?$/.test(path)) out.push(path);
      return;
    }
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory() && SKIPPED_DIRECTORIES.has(entry.name)) continue;
      walk(join(path, entry.name));
    }
  };
  for (const sourceRoot of SOURCE_ROOTS) walk(join(root, sourceRoot));
  return out.map(posix).filter((file) => /^(apps|packages)\/[^/]+\/src\//.test(file));
}

function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const files = sourceFiles().map((file) => ({
  file,
  text: withoutComments(readFileSync(join(root, file), "utf8")),
}));

describe("sandbox create admission boundaries", () => {
  test("scans the product source", () => {
    expect(
      files.some(({ file }) => file === "packages/runtime/src/sandbox/session-establishment.ts"),
    ).toBe(true);
    expect(files.some(({ file }) => file === "packages/db/src/sandbox/lease-acquisition.ts")).toBe(
      true,
    );
  });

  test("only lease admission issues a create admission", () => {
    const issuers = files
      .filter(({ text }) => ADMIT_CALL.test(text))
      .map(({ file }) => file)
      .filter((file) => !ADMISSION_ISSUERS.has(file));
    expect(issuers).toEqual([]);
  });

  test("only the admitted establish path creates a provider box", () => {
    const creators = files
      .filter(({ file, text }) => !PROVIDER_IMPLEMENTATIONS.test(file) && CLIENT_CREATE.test(text))
      .map(({ file }) => file)
      .filter((file) => !CREATE_CALLERS.has(file));
    expect(creators).toEqual([]);
  });

  test("raw provider clients outside the sandbox runtime only resume", () => {
    const builders = files
      .filter(({ file }) => !file.startsWith("packages/runtime/src/sandbox/"))
      .filter(({ text }) => RAW_CLIENT.test(text))
      .map(({ file }) => file);
    expect(builders.filter((file) => !(file in RAW_CLIENT_BUILDERS))).toEqual([]);
    // Every listed builder still builds one (a stale entry would hide a new one).
    expect(Object.keys(RAW_CLIENT_BUILDERS).filter((file) => !builders.includes(file))).toEqual([]);
  });
});
