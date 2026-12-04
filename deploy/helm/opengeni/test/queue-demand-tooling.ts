import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Test tools only. Never modify application dependencies or the Bun lockfile.
// CI discovers deployment tests automatically; do not silently skip promtool.
export async function run(command: string[], cwd?: string, env?: NodeJS.ProcessEnv) {
  const child = Bun.spawn(command, { cwd, env, stdout: "pipe", stderr: "pipe" });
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

export async function testTool(
  name: "helm" | "promtool",
  promtoolVersion?: "2.55.1" | "3.5.0",
): Promise<string> {
  if (promtoolVersion && name !== "promtool") throw new Error("Version override is promtool-only");
  const override = promtoolVersion
    ? `OPENGENI_PROMTOOL_${promtoolVersion.replaceAll(".", "_")}`
    : `OPENGENI_${name.toUpperCase()}`;
  // A generic PATH/override must not substitute a different engine for a
  // versioned compatibility check. Specific overrides are checked by tests.
  const explicit = process.env[override] ?? (promtoolVersion ? undefined : Bun.which(name));
  if (explicit) return explicit;
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error(`Install ${name} or set ${override}`);
  }
  const version = name === "helm" ? "3.19.0" : (promtoolVersion ?? "3.5.0");
  const dir = join(tmpdir(), `opengeni-${name}-${version}-linux-amd64`);
  const binary = join(
    dir,
    name === "helm" ? "linux-amd64/helm" : `prometheus-${version}.linux-amd64/promtool`,
  );
  // Only reuse a previously verified install, not an unvalidated partial tar.
  if (await Bun.file(join(dir, "verified.sha256")).exists()) {
    const expected = (await Bun.file(join(dir, "verified.sha256")).text()).trim();
    const actual = createHash("sha256")
      .update(new Uint8Array(await Bun.file(binary).arrayBuffer()))
      .digest("hex");
    if (actual === expected) return binary;
    throw new Error(`Cached ${name} checksum mismatch`);
  }
  await mkdir(dir, { recursive: true });
  const archiveName =
    name === "helm"
      ? `helm-v${version}-linux-amd64.tar.gz`
      : `prometheus-${version}.linux-amd64.tar.gz`;
  const base =
    name === "helm"
      ? "https://get.helm.sh"
      : `https://github.com/prometheus/prometheus/releases/download/v${version}`;
  const [archive, checksumBytes] = await Promise.all([
    download(`${base}/${archiveName}`),
    download(`${base}/${name === "helm" ? `${archiveName}.sha256sum` : "sha256sums.txt"}`),
  ]);
  const checksumText = new TextDecoder().decode(checksumBytes);
  const expected = checksumText
    .split("\n")
    .find((line) => line.includes(archiveName))
    ?.split(/\s+/)[0];
  const actual = createHash("sha256").update(archive).digest("hex");
  if (!expected || actual !== expected)
    throw new Error(`Official ${name} archive checksum mismatch`);
  const archivePath = join(dir, archiveName);
  await Bun.write(archivePath, archive);
  const extracted = await run([
    "tar",
    "-xzf",
    archivePath,
    "-C",
    dir,
    name === "helm" ? "linux-amd64/helm" : `prometheus-${version}.linux-amd64/promtool`,
  ]);
  if (extracted.code !== 0) throw new Error(extracted.stderr);
  await Bun.write(
    join(dir, "verified.sha256"),
    createHash("sha256")
      .update(new Uint8Array(await Bun.file(binary).arrayBuffer()))
      .digest("hex"),
  );
  return binary;
}
