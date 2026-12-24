import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  dockerFailureReason,
  ensureTestImage,
  mirrorReference,
  type TestImageOptions,
} from "../src/test-image";
import { SHARED_TEST_PG_IMAGE } from "../src/shared-pg";

const DIGEST = `sha256:${"a".repeat(64)}`;
const PINNED = `pgvector/pgvector:0.8.7-pg16@${DIGEST}`;
const MIRRORED = `mirror.gcr.io/pgvector/pgvector@${DIGEST}`;
const CHALLENGE =
  'Error response from daemon: Get "https://registry-1.docker.io/v2/": denied: <!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title></head><body>token=abc</body></html>';

/** Docker whose pulls fail with the text `refusal` gives, and succeed without one. */
function fakeDocker(input: {
  local?: string[];
  refusal?: (reference: string, pull: number) => string | undefined;
}) {
  const local = new Set(input.local);
  const pulls: string[] = [];
  const waits: number[] = [];
  const log: string[] = [];
  const options: TestImageOptions = {
    sleep: async (ms) => void waits.push(ms),
    log: (line) => void log.push(line),
    docker: async (args) => {
      const reference = args.at(-1)!;
      if (args[0] === "image") {
        return local.has(reference)
          ? { exitCode: 0, stdout: `${DIGEST}\n`, stderr: "" }
          : { exitCode: 1, stdout: "", stderr: `No such image: ${reference}` };
      }
      pulls.push(reference);
      const stderr = input.refusal?.(reference, pulls.length);
      return { exitCode: stderr === undefined ? 0 : 1, stdout: "", stderr: stderr ?? "" };
    },
  };
  return { options, pulls, waits, log };
}

const isMirror = (reference: string) => reference.startsWith("mirror.gcr.io/");

test("an image that is here, from either registry, is used without a pull", async () => {
  for (const reference of [PINNED, MIRRORED]) {
    const docker = fakeDocker({ local: [reference] });
    expect(await ensureTestImage(PINNED, docker.options)).toBe(reference);
    expect(docker.pulls).toEqual([]);
  }
});

test("a first pull that works asks Docker Hub only", async () => {
  const docker = fakeDocker({});
  expect(await ensureTestImage(PINNED, docker.options)).toBe(PINNED);
  expect(docker).toMatchObject({ pulls: [PINNED], waits: [], log: [] });
});

test("a refused first registry falls back to the mirror without waiting", async () => {
  const docker = fakeDocker({ refusal: (ref) => (isMirror(ref) ? undefined : CHALLENGE) });
  expect(await ensureTestImage(PINNED, docker.options)).toBe(MIRRORED);
  expect(docker).toMatchObject({ pulls: [PINNED, MIRRORED], waits: [] });
});

test("both registries are asked again after real waits, then both reasons are shown", async () => {
  const docker = fakeDocker({
    refusal: (ref) => (isMirror(ref) ? "503 Service Unavailable" : CHALLENGE),
  });
  const error: Error = await ensureTestImage(PINNED, docker.options).then(
    () => new Error("resolved"),
    (reason) => reason,
  );
  expect(error.message).toContain(
    `${PINNED}: Error response from daemon: Get "https://registry-1.docker.io/v2/": denied: [a web page titled "Just a moment..."]`,
  );
  expect(error.message).toContain(`${MIRRORED}: 503 Service Unavailable`);
  expect(error.message).not.toContain("token=abc");
  expect(docker.pulls).toEqual([PINNED, MIRRORED, PINNED, MIRRORED, PINNED, MIRRORED]);
  expect(docker.waits).toEqual([2_000, 18_000]);
});

test("an optional database asks each registry once and stays quiet", async () => {
  const docker = fakeDocker({ refusal: () => CHALLENGE });
  await expect(ensureTestImage(PINNED, { ...docker.options, once: true })).rejects.toThrow(
    "failed to pull required image",
  );
  expect(docker).toMatchObject({ pulls: [PINNED, MIRRORED], waits: [], log: [] });
});

test("an image without a digest never goes to the mirror", async () => {
  const docker = fakeDocker({ refusal: () => CHALLENGE });
  await expect(ensureTestImage("nats:2-alpine", docker.options)).rejects.toThrow("nats:2-alpine");
  expect(docker.pulls).toEqual(["nats:2-alpine", "nats:2-alpine", "nats:2-alpine"]);
});

test("only Docker Hub images pinned by digest have a mirror", () => {
  expect(mirrorReference(PINNED)).toBe(MIRRORED);
  expect(mirrorReference(`nats:2-alpine@${DIGEST}`)).toBe(`mirror.gcr.io/library/nats@${DIGEST}`);
  for (const image of [
    "nats:2-alpine",
    "pgvector/pgvector:pg16",
    DIGEST,
    `ghcr.io/example/tool:1@${DIGEST}`,
    `localhost/tool:1@${DIGEST}`,
    `registry.example:5000/tool@${DIGEST}`,
  ]) {
    expect(mirrorReference(image)).toBeNull();
  }
});

test("a long reason is cut", () => {
  expect(dockerFailureReason("x".repeat(5_000)).length).toBeLessThan(700);
});

test("the shared server runs the mirror's copy, and a failed start says why", async () => {
  const directory = await mkdtemp(join(tmpdir(), "opengeni-refused-pg-"));
  try {
    const calls = join(directory, "calls");
    // A new machine: no container, no image, Docker Hub refuses, and the start fails.
    await writeFile(
      join(directory, "docker"),
      `#!/bin/sh
echo "$*" >> "${calls}"
case "$1 $2" in
  "inspect "*) echo "Error: No such container" >&2; exit 1 ;;
  "image "*) echo "No such image" >&2; exit 1 ;;
  "pull mirror.gcr.io/"*) exit 0 ;;
  "pull "*) echo "denied: <html><title>Just a moment...</title>" >&2; exit 1 ;;
  "run "*) echo "driver failed: synthetic start failure" >&2; exit 125 ;;
esac
`,
    );
    await chmod(join(directory, "docker"), 0o755);
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `const { acquireSharedTestDatabase } = await import("@opengeni/testing/shared-pg"); await acquireSharedTestDatabase("refused");`,
      ],
      {
        cwd: fileURLToPath(new URL("../../../", import.meta.url)),
        env: {
          ...process.env,
          PATH: `${directory}:/usr/bin:/bin`,
          TMPDIR: directory,
          OPENGENI_TEST_PG_URL: undefined,
          OPENGENI_TEST_PG_NATIVE: undefined,
          OPENGENI_REQUIRE_REAL_DB: "1",
        },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain(
      "disposable PostgreSQL is unavailable: driver failed: synthetic start failure",
    );
    const mirrored = mirrorReference(SHARED_TEST_PG_IMAGE)!;
    const runs = (await Bun.file(calls).text()).split("\n").filter((call) => /^run /.test(call));
    expect(runs.length).toBeGreaterThan(0);
    for (const run of runs) expect(run).toContain(` ${mirrored} `);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
