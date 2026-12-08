import { createHash } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import pinnedTestTools from "./test-tools.json";

// Test tools only. Never modify application dependencies or the Bun lockfile.
// CI discovers deployment tests automatically; do not silently skip promtool.
export async function run(command: string[], cwd?: string, env?: NodeJS.ProcessEnv) {
  const child = Bun.spawn(command, {
    ...(cwd === undefined ? {} : { cwd }),
    ...(env === undefined ? {} : { env }),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

// GitHub release downloads intermittently answer with a 5xx (or a nonstandard
// 6xx from its CDN) or drop the connection. Retry those a bounded number of
// times; a 4xx other than 408/425/429 is a wrong URL and fails at once. The
// caller still verifies every archive against the official checksums. All
// attempts share one 120 s budget, the single attempt's limit before retries,
// so a stalled mirror cannot hold a test longer than it did.
const DOWNLOAD_ATTEMPTS = 4;
const DOWNLOAD_BUDGET_MS = 120_000;

function transientStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export async function download(
  url: string,
  options: {
    fetch?: (url: string, init: RequestInit) => Promise<Response>;
    sleep?: (ms: number) => Promise<unknown>;
    now?: () => number;
  } = {},
): Promise<Uint8Array> {
  const get = options.fetch ?? fetch;
  const sleep = options.sleep ?? Bun.sleep;
  const now = options.now ?? Date.now;
  const deadline = now() + DOWNLOAD_BUDGET_MS;
  for (let attempt = 1; ; attempt += 1) {
    let failure: string;
    let retryable: boolean;
    let cause: unknown;
    try {
      const response = await get(url, {
        signal: AbortSignal.timeout(Math.max(1, deadline - now())),
      });
      if (response.ok) return new Uint8Array(await response.arrayBuffer());
      await response.body?.cancel().catch(() => undefined);
      failure = `${response.status}`;
      retryable = transientStatus(response.status);
    } catch (error) {
      // A refused or reset connection, or a body cut off mid-transfer.
      failure = error instanceof Error ? error.message : String(error);
      retryable = true;
      cause = error;
    }
    // 1 s, 2 s, 4 s: about 7 s in total before the last attempt.
    const delayMs = 1_000 * 2 ** (attempt - 1);
    if (!retryable || attempt >= DOWNLOAD_ATTEMPTS || now() + delayMs >= deadline) {
      throw new Error(
        `Cannot download test tool: ${failure} ${url}`,
        cause === undefined ? undefined : { cause },
      );
    }
    console.warn(
      `test tool download attempt ${attempt} failed (${failure}); retrying in ${delayMs} ms: ${url}`,
    );
    await sleep(delayMs);
  }
}

type PinnedTestTool = {
  /** The official Linux x64 release archive. */
  url: string;
  /** The archive's official sha256, pinned here instead of read at download time. */
  sha256: string;
  /** The binary's path inside the archive. */
  binary: string;
  /** The variable that names an already installed binary. */
  env: string;
};
export type TestToolId = keyof typeof pinnedTestTools;
export const PINNED_TEST_TOOLS: Readonly<Record<TestToolId, PinnedTestTool>> = pinnedTestTools;
/** The engine `testTool("promtool")` means when no version is asked for. */
export const DEFAULT_PROMTOOL: TestToolId = "promtool-3.5.0";

/** Every variable that should name the installed tool. */
export function testToolVariables(id: TestToolId): string[] {
  const own = PINNED_TEST_TOOLS[id].env;
  return id === DEFAULT_PROMTOOL ? [own, "OPENGENI_PROMTOOL"] : [own];
}

/** Every variable any pinned tool sets; test runners pass these through. */
export const TEST_TOOL_VARIABLES: readonly string[] = [
  ...new Set(
    (Object.keys(PINNED_TEST_TOOLS) as TestToolId[]).flatMap((id) => testToolVariables(id)),
  ),
];

async function sha256File(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
  return hasher.digest("hex");
}

/**
 * Installs a pinned Linux x64 tool under `root`: its official archive must
 * match the sha256 pinned in test-tools.json, only the binary is extracted,
 * and the binary's hash is recorded. A previous install is reused only while
 * its binary still matches that record.
 */
export async function installTestTool(
  id: TestToolId,
  root: string,
  fetchArchive: (url: string) => Promise<Uint8Array> = download,
): Promise<string> {
  const tool = PINNED_TEST_TOOLS[id];
  const dir = join(root, `opengeni-${id}-linux-amd64`);
  const binary = join(dir, tool.binary);
  const record = Bun.file(join(dir, "verified.sha256"));
  if (await record.exists()) {
    if ((await sha256File(binary)) === (await record.text()).trim()) return binary;
    throw new Error(`Cached ${id} checksum mismatch`);
  }
  await mkdir(dir, { recursive: true });
  const archive = await fetchArchive(tool.url);
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== tool.sha256)
    throw new Error(`${id} archive is sha256 ${actual}, but test-tools.json pins ${tool.sha256}`);
  const archivePath = join(dir, basename(new URL(tool.url).pathname));
  await Bun.write(archivePath, archive);
  try {
    const extracted = await run(["tar", "-xzf", archivePath, "-C", dir, tool.binary]);
    if (extracted.code !== 0) throw new Error(extracted.stderr);
  } finally {
    await rm(archivePath, { force: true });
  }
  await Bun.write(join(dir, "verified.sha256"), await sha256File(binary));
  return binary;
}

export async function testTool(
  name: "helm" | "promtool",
  promtoolVersion?: "2.55.1" | "3.5.0",
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  if (promtoolVersion && name !== "promtool") throw new Error("Version override is promtool-only");
  const id: TestToolId =
    name === "helm"
      ? "helm-3.19.0"
      : promtoolVersion
        ? `promtool-${promtoolVersion}`
        : DEFAULT_PROMTOOL;
  const override = promtoolVersion ? PINNED_TEST_TOOLS[id].env : `OPENGENI_${name.toUpperCase()}`;
  // A generic PATH/override must not substitute a different engine for a
  // versioned compatibility check. Specific overrides are checked by tests.
  const explicit = env[override] ?? (promtoolVersion ? undefined : Bun.which(name));
  if (explicit) return explicit;
  // On a CI runner a download here would make every test that needs the tool
  // depend on the release host answering at that moment; the workflow
  // installs the pinned tools before the tests run.
  if (env.GITHUB_ACTIONS === "true")
    throw new Error(
      `${override} is not set: CI installs the pinned test tools with ./.github/actions/test-tools before tests run, and tests never download them`,
    );
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error(`Install ${name} or set ${override}`);
  }
  return installTestTool(id, tmpdir());
}
