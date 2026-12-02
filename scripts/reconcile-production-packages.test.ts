import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  candidatePackages,
  deployedSource,
  reconcile,
  runGhCommand,
} from "./reconcile-production-packages";

const sha = "a".repeat(40);

/** A stand-in `gh` that runs `body` as a shell script. */
function fakeGh(body: string): { command: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "reconcile-gh-"));
  const command = join(dir, "gh");
  writeFileSync(command, `#!/bin/sh\n${body}\n`);
  chmodSync(command, 0o755);
  return { command, dir };
}

test("a gh listing over 1 MB is read whole", () => {
  const { command, dir } = fakeGh(`head -c 1200000 /dev/zero | tr '\\0' a`);
  try {
    expect(runGhCommand(["api", "x"], { command })).toHaveLength(1_200_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a gh failure names its cause, even without a message", () => {
  const silent = fakeGh("exit 4");
  const loud = fakeGh("echo 'release not found' >&2; exit 1");
  try {
    expect(() => runGhCommand(["api", "x"], { command: silent.command })).toThrow(
      "gh api x exited with 4 and no message",
    );
    expect(() => runGhCommand(["release", "download"], { command: loud.command })).toThrow(
      "release not found",
    );
    expect(() => runGhCommand(["api", "x"], { command: join(silent.dir, "missing") })).toThrow(
      /gh api x failed: .*ENOENT/,
    );
  } finally {
    rmSync(silent.dir, { recursive: true, force: true });
    rmSync(loud.dir, { recursive: true, force: true });
  }
});

test("a gh api read answered with a 5xx is retried, a 4xx is not", () => {
  const flaky = fakeGh(
    `count=$(cat "$0.count" 2>/dev/null || echo 0); echo $((count + 1)) > "$0.count"\n` +
      `if [ "$count" -lt 2 ]; then echo 'gh: Server Error (HTTP 502)' >&2; exit 1; fi\necho ok`,
  );
  const missing = fakeGh("echo 'gh: Not Found (HTTP 404)' >&2; exit 1");
  try {
    const waits: number[] = [];
    const sleep = (ms: number) => void waits.push(ms);
    expect(runGhCommand(["api", "x"], { command: flaky.command, sleep }).trim()).toBe("ok");
    expect(waits).toEqual([1_000, 2_000]);
    expect(() => runGhCommand(["api", "x"], { command: missing.command, sleep })).toThrow(
      "HTTP 404",
    );
    expect(waits).toHaveLength(2);
  } finally {
    rmSync(flaky.dir, { recursive: true, force: true });
    rmSync(missing.dir, { recursive: true, force: true });
  }
});

test("registry outages fail visibly rather than dispatching or declaring success", async () => {
  const request = (async (url: string) =>
    url.endsWith("/healthz")
      ? Response.json({ ok: true, service: "opengeni", deploymentRevision: sha })
      : new Response("unavailable", { status: 503 })) as typeof fetch;
  const gh = (...args: string[]) => {
    expect(args[0]).toBe("release");
    return JSON.stringify({
      schemaVersion: 2,
      sourceSha: sha,
      packages: [{ name: "@opengeni/sdk", version: "5.0.3" }],
    });
  };
  await expect(reconcile(gh, request)).rejects.toThrow("Registry probe failed: HTTP 503");
});
test("requires a healthy exact production revision", () => {
  expect(deployedSource({ ok: true, service: "opengeni", deploymentRevision: sha })).toBe(sha);
  for (const value of [
    null,
    {},
    { ok: false },
    { ok: true, service: "opengeni", deploymentRevision: "main" },
  ]) {
    expect(() => deployedSource(value)).toThrow();
  }
});

test("retries failed publication, avoids active duplicates, and stops when available", async () => {
  for (const [registryStatus, status, shouldDispatch] of [
    [404, "completed", true],
    [404, "in_progress", false],
    [200, "completed", false],
  ] as const) {
    const calls: string[][] = [];
    const gh = (...args: string[]) => {
      calls.push(args);
      if (args[0] === "release")
        return JSON.stringify({
          schemaVersion: 2,
          sourceSha: sha,
          packages: [{ name: "@opengeni/sdk", version: "5.0.3" }],
        });
      if (args[0] === "api")
        return JSON.stringify({
          workflow_runs: [
            { display_title: `publish-packages:${sha}`, status, conclusion: "failure" },
          ],
        });
      return "";
    };
    const request = (async (url: string) =>
      url.endsWith("/healthz")
        ? Response.json({ ok: true, service: "opengeni", deploymentRevision: sha })
        : new Response("{}", { status: registryStatus })) as typeof fetch;
    await reconcile(gh, request);
    const dispatch = calls.find((args) => args[0] === "workflow");
    expect(Boolean(dispatch)).toBe(shouldDispatch);
    if (dispatch) {
      expect(dispatch).toContain(`source_sha=${sha}`);
      expect(dispatch).toContain("expected_packages=@opengeni/sdk@5.0.3");
    }
  }
});
test("publication uses immutable candidate versions, not latest tags", () => {
  const candidate = {
    schemaVersion: 2,
    sourceSha: sha,
    packages: [{ name: "@opengeni/sdk", version: "5.0.3" }],
  };
  expect(candidatePackages(candidate, sha)).toEqual(["@opengeni/sdk@5.0.3"]);
  expect(
    candidatePackages(
      { ...candidate, packages: [...candidate.packages, { name: "opengeni", version: "5.0.3" }] },
      sha,
    ),
  ).toEqual(["@opengeni/sdk@5.0.3", "opengeni@5.0.3"]);
  for (const name of ["react", "opengeni-web", "@other/sdk"]) {
    expect(() =>
      candidatePackages({ ...candidate, packages: [{ name, version: "5.0.3" }] }, sha),
    ).toThrow();
  }
  expect(() => candidatePackages(candidate, "b".repeat(40))).toThrow();
  for (const version of ["latest", "5.0.3-canary.0", "^5.0.3"]) {
    expect(() =>
      candidatePackages({ ...candidate, packages: [{ name: "@opengeni/sdk", version }] }, sha),
    ).toThrow();
  }
  expect(() =>
    candidatePackages(
      { ...candidate, packages: [...candidate.packages, ...candidate.packages] },
      sha,
    ),
  ).toThrow();
});
test("a deploy without a release candidate is skipped, other release errors still fail", async () => {
  const request = (async () =>
    Response.json({ ok: true, service: "opengeni", deploymentRevision: sha })) as typeof fetch;
  const calls: string[][] = [];
  const missing = (...args: string[]) => {
    calls.push(args);
    throw new Error("release not found\n");
  };
  await expect(reconcile(missing, request)).resolves.toBeUndefined();
  expect(calls.map((args) => args[0])).toEqual(["release"]);
  const broken = () => {
    throw new Error("HTTP 502: Bad Gateway");
  };
  await expect(reconcile(broken, request)).rejects.toThrow("HTTP 502");
});
