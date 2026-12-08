import { existsSync } from "node:fs";
import { describe, expect, test } from "bun:test";

import {
  EDITABLE_ARTIFACT_RUNTIME_ADDRESS_SPACE_BYTES,
  editableArtifactAddressSpaceLimitBytes,
  linuxEditableArtifactChildEnvironment,
  linuxEditableArtifactPrlimitArguments,
  linuxEditableArtifactSandboxArguments,
  linuxEditableArtifactSandboxRootEntries,
} from "../src/editable-artifact-materializer-launcher";

describe("editable artifact Linux sandbox command", () => {
  test("mounts only the executable, runtime, and read-only system libraries", () => {
    const executable = "/opt/opengeni/bin/opengeni-artifact-materializer";
    const runtimeRoot = "/app/artifact-runtime";
    const args = linuxEditableArtifactSandboxArguments({
      executable,
      runtimeRoot,
      scratchLimitBytes: 536_870_912,
      args: ["--opengeni-materialize-v1"],
    });

    expect(args).not.toContain("/var");
    expect(args).not.toContain("/run");
    expect(args).not.toContain("/home");
    expect(args).not.toContain("/root");
    expect(bindMounts(args)).not.toContainEqual(["/", "/"]);
    expect(bindMounts(args)).toContainEqual([runtimeRoot, runtimeRoot]);
    expect(bindMounts(args)).toContainEqual([executable, executable]);
    expect(args).toContain("--remount-ro");
    expect(args.slice(args.indexOf("--size"), args.indexOf("--size") + 4)).toEqual([
      "--size",
      "536870912",
      "--tmpfs",
      "/tmp",
    ]);
    expect(args.slice(-3)).toEqual(["--", executable, "--opengeni-materialize-v1"]);
    expect(linuxEditableArtifactSandboxRootEntries({ executable, runtimeRoot })).toEqual([
      "app",
      "dev",
      "etc",
      "lib",
      "lib64",
      "opt",
      "proc",
      "tmp",
      "usr",
    ]);
  });

  test("sets every independently probed process resource ceiling", () => {
    expect(
      linuxEditableArtifactPrlimitArguments({
        memoryLimitBytes: 536_870_912,
        cpuSeconds: 60,
        fileDescriptorLimit: 64,
        processLimit: 64,
        fileSizeLimitBytes: 536_870_912,
      }),
    ).toEqual(["--as=1744830464", "--cpu=60", "--nofile=64", "--nproc=64", "--fsize=536870912"]);
    expect(editableArtifactAddressSpaceLimitBytes(536_870_912)).toBe(
      536_870_912 + EDITABLE_ARTIFACT_RUNTIME_ADDRESS_SPACE_BYTES,
    );
  });

  // A Bun child reserves a few hundred MiB of address space before it does any
  // work. Under the address-space limit for a memory budget, the child must
  // still start and be able to use that whole budget as memory.
  const prlimit = "/usr/bin/prlimit";
  const linuxTest = process.platform === "linux" && existsSync(prlimit) ? test : test.skip;
  linuxTest(
    "a runtime child can use its whole memory budget under the address-space limit",
    async () => {
      const budgetBytes = 256 * 1024 * 1024;
      const program = [
        "const keep = [];",
        `for (let i = 0; i < ${budgetBytes / (1024 * 1024)}; i++) { const b = new Uint8Array(1024 * 1024); b.fill(1); keep.push(b); }`,
        "process.stdout.write(String(keep.length));",
      ].join(" ");
      const child = Bun.spawn(
        [
          prlimit,
          `--as=${editableArtifactAddressSpaceLimitBytes(budgetBytes)}`,
          "--",
          process.execPath,
          "-e",
          program,
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, ...linuxEditableArtifactChildEnvironment({}) },
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ exitCode, stdout, stderr: stderr.slice(0, 500) }).toEqual({
        exitCode: 0,
        stdout: "256",
        stderr: "",
      });
    },
    30_000,
  );

  // Without a reservation that fits, JavaScriptCore runs a limited child in
  // its interpreter, which turns a few seconds of export work into minutes.
  linuxTest(
    "a runtime child keeps its JIT under the address-space limit",
    async () => {
      const program = [
        "const bytes = new Uint8Array(50_000_000);",
        "let sum = 0;",
        "const started = performance.now();",
        "for (let i = 0; i < bytes.length; i++) sum = (sum + bytes[i] * 31 + i) | 0;",
        "process.stdout.write(String(Math.round(performance.now() - started)) + ' ' + sum);",
      ].join(" ");
      const child = Bun.spawn(
        [
          prlimit,
          `--as=${editableArtifactAddressSpaceLimitBytes(512 * 1024 * 1024)}`,
          "--",
          process.execPath,
          "-e",
          program,
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { PATH: process.env.PATH ?? "", ...linuxEditableArtifactChildEnvironment({}) },
        },
      );
      const [stdout, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        child.exited,
      ]);
      expect(exitCode).toBe(0);
      // About 0.1 s compiled; the interpreter needs several seconds.
      expect(Number(stdout.split(" ")[0])).toBeLessThan(1_500);
    },
    30_000,
  );
});

function bindMounts(args: readonly string[]): readonly (readonly [string, string])[] {
  const mounts: Array<readonly [string, string]> = [];
  for (let index = 0; index < args.length - 2; index += 1) {
    if (args[index] === "--ro-bind" || args[index] === "--ro-bind-try") {
      mounts.push([args[index + 1]!, args[index + 2]!]);
    }
  }
  return mounts;
}
