import { existsSync, statSync } from "node:fs";
import { describe, expect, test } from "bun:test";

import {
  EDITABLE_ARTIFACT_CHILD_STARTUP_TASKS,
  EDITABLE_ARTIFACT_MIN_CHILD_MEMORY_BYTES,
  EDITABLE_ARTIFACT_MIN_CHILD_PROCESSES,
  describeLinuxEditableArtifactChildLimits,
  editableArtifactAddressSpaceLimitBytes,
  editableArtifactRuntimeAddressSpaceBytes,
  linuxEditableArtifactChildCommand,
  linuxEditableArtifactChildEnvironment,
  linuxEditableArtifactPrlimitArguments,
  linuxEditableArtifactSandboxArguments,
  linuxEditableArtifactSandboxRootEntries,
  readLinuxEditableArtifactChildLimits,
} from "../src/editable-artifact-materializer-launcher";

const MiB = 1024 * 1024;
/** A compiled materializer of the Bun 1.5 generation. */
const EXECUTABLE_BYTES = 165_087_760;

describe("editable artifact Linux sandbox command", () => {
  test("mounts only the executable, runtime, and read-only system libraries", () => {
    const executable = "/opt/opengeni/bin/opengeni-artifact-materializer";
    const runtimeRoot = "/app/artifact-runtime";
    const args = linuxEditableArtifactSandboxArguments({
      executable,
      runtimeRoot,
      scratchLimitBytes: 536_870_912,
      args: ["--opengeni-materialize-v1"],
      prlimitExecutable: "/usr/bin/prlimit",
      processLimit: 64,
    });

    expect(args).not.toContain("/var");
    expect(args).not.toContain("/run");
    expect(args).not.toContain("/home");
    expect(args).not.toContain("/root");
    expect(bindMounts(args)).not.toContainEqual(["/", "/"]);
    expect(bindMounts(args)).toContainEqual([runtimeRoot, runtimeRoot]);
    expect(bindMounts(args)).toContainEqual([executable, executable]);
    expect(bindMounts(args)).toContainEqual(["/usr/bin/prlimit", "/usr/bin/prlimit"]);
    expect(args).toContain("--remount-ro");
    expect(args.slice(args.indexOf("--size"), args.indexOf("--size") + 4)).toEqual([
      "--size",
      "536870912",
      "--tmpfs",
      "/tmp",
    ]);
    // The process limit is set inside the child's own user namespace, so it
    // counts the child's tasks rather than every task of the user.
    expect(args.slice(-6)).toEqual([
      "--",
      "/usr/bin/prlimit",
      "--nproc=64",
      "--",
      executable,
      "--opengeni-materialize-v1",
    ]);
    expect(
      linuxEditableArtifactSandboxRootEntries({
        executable,
        runtimeRoot,
        prlimitExecutable: "/usr/bin/prlimit",
      }),
    ).toEqual(["app", "dev", "etc", "lib", "lib64", "opt", "proc", "tmp", "usr"]);
  });

  test("sets every independently probed resource ceiling before the sandbox starts", () => {
    expect(
      linuxEditableArtifactPrlimitArguments({
        memoryLimitBytes: 536_870_912,
        runtimeExecutableBytes: EXECUTABLE_BYTES,
        cpuSeconds: 60,
        fileDescriptorLimit: 64,
        fileSizeLimitBytes: 536_870_912,
      }),
    ).toEqual(["--as=1306525696", "--cpu=60", "--nofile=64", "--fsize=536870912"]);
    expect(editableArtifactAddressSpaceLimitBytes(536_870_912, EXECUTABLE_BYTES)).toBe(
      536_870_912 + editableArtifactRuntimeAddressSpaceBytes(EXECUTABLE_BYTES),
    );
  });

  test("the runtime allowance is the executable image plus every pinned reservation", () => {
    // 158 MiB image + 128 MiB JIT + 2 x 128 MiB structure heap (mapped twice
    // its size while aligned) + 64 MiB first allocator arena + 128 MiB threads
    // and libraries.
    expect(editableArtifactRuntimeAddressSpaceBytes(EXECUTABLE_BYTES)).toBe(734 * MiB);
    // A larger runtime gets a larger allowance; the budget is unchanged.
    expect(
      editableArtifactRuntimeAddressSpaceBytes(EXECUTABLE_BYTES + 100 * MiB) -
        editableArtifactRuntimeAddressSpaceBytes(EXECUTABLE_BYTES),
    ).toBe(100 * MiB);
    expect(() => editableArtifactRuntimeAddressSpaceBytes(0)).toThrow();
  });

  test("pins every runtime reservation and thread pool that would otherwise size itself from the host", () => {
    expect(linuxEditableArtifactChildEnvironment({ LANG: "C" })).toEqual({
      LANG: "C",
      BUN_JSC_jitMemoryReservationSize: String(128 * MiB),
      BUN_JSC_structureHeapSizeInKB: String(128 * 1024),
      MIMALLOC_ARENA_RESERVE: "64MiB",
      MALLOC_ARENA_MAX: "1",
      UV_THREADPOOL_SIZE: "2",
      BUN_JSC_numberOfGCMarkers: "2",
      BUN_JSC_numberOfBaselineCompilerThreads: "1",
      BUN_JSC_numberOfDFGCompilerThreads: "1",
      BUN_JSC_numberOfFTLCompilerThreads: "1",
      BUN_JSC_numberOfWasmCompilerThreads: "1",
    });
    // The caller cannot override a pinned reservation or thread pool.
    const overridden = linuxEditableArtifactChildEnvironment({
      BUN_JSC_structureHeapSizeInKB: "4194304",
      UV_THREADPOOL_SIZE: "64",
      BUN_JSC_numberOfGCMarkers: "32",
    });
    expect(overridden.BUN_JSC_structureHeapSizeInKB).toBe(String(128 * 1024));
    expect(overridden.UV_THREADPOOL_SIZE).toBe("2");
    expect(overridden.BUN_JSC_numberOfGCMarkers).toBe("2");
  });

  test("runs prlimit around bubblewrap and the process limit inside it, and names the limits", () => {
    const limits = readLinuxEditableArtifactChildLimits({});
    const input = {
      prlimitExecutable: "/usr/bin/prlimit",
      runtimeRoot: "/app/artifact-runtime",
      executable: "/opt/opengeni/bin/opengeni-artifact-materializer",
      args: ["--opengeni-materializer-identity-v1"],
      environment: { LANG: "C" },
      limits,
      runtimeExecutableBytes: EXECUTABLE_BYTES,
    };
    const sandboxed = linuxEditableArtifactChildCommand({
      ...input,
      bubblewrapExecutable: "/usr/bin/bwrap",
    });
    const limitsOnly = linuxEditableArtifactChildCommand({ ...input, bubblewrapExecutable: null });
    const prlimitArguments = [
      "--as=1843396608",
      "--cpu=60",
      "--nofile=64",
      "--fsize=536870912",
      "--",
    ];
    expect(sandboxed.command).toBe("/usr/bin/prlimit");
    expect(sandboxed.args.slice(0, 6)).toEqual([...prlimitArguments, "/usr/bin/bwrap"]);
    expect(sandboxed.args.filter((argument) => argument.startsWith("--nproc"))).toEqual([
      "--nproc=64",
    ]);
    expect(sandboxed.args.slice(-6)).toEqual([
      "--",
      "/usr/bin/prlimit",
      "--nproc=64",
      "--",
      input.executable,
      ...input.args,
    ]);
    // Without a user namespace a process limit would count every task of the
    // user, so the image build's limits-only check sets none.
    expect(limitsOnly.args).toEqual([...prlimitArguments, input.executable, ...input.args]);
    expect(limitsOnly.environment).toEqual(sandboxed.environment);
    expect(sandboxed.environment.MALLOC_ARENA_MAX).toBe("1");
    expect(describeLinuxEditableArtifactChildLimits(limits, EXECUTABLE_BYTES)).toBe(
      "prlimit --as=1843396608 (memory budget 1073741824 + runtime allowance 769654784 for a " +
        "165087760-byte executable), --cpu=60 --nofile=64 --fsize=536870912, " +
        "--nproc=64 per child, in its own user namespace",
    );
    expect(describeLinuxEditableArtifactChildLimits(limits, EXECUTABLE_BYTES, false)).toBe(
      "prlimit --as=1843396608 (memory budget 1073741824 + runtime allowance 769654784 for a " +
        "165087760-byte executable), --cpu=60 --nofile=64 --fsize=536870912, " +
        "no process limit outside a user namespace",
    );
  });

  test("reads the configured child limits with the documented bounds", () => {
    expect(readLinuxEditableArtifactChildLimits({})).toEqual({
      memoryLimitBytes: 1024 * MiB,
      cpuTimeLimitMs: 60_000,
      fileDescriptorLimit: 64,
      processLimit: 64,
      fileSizeLimitBytes: 512 * MiB,
    });
    // Helm used to render large integers as floats; they still parse exactly.
    expect(
      readLinuxEditableArtifactChildLimits({
        OPENGENI_ARTIFACT_MATERIALIZER_MEMORY_BYTES: "5.36870912e+08",
      }).memoryLimitBytes,
    ).toBe(536_870_912);
    expect(() =>
      readLinuxEditableArtifactChildLimits({
        OPENGENI_ARTIFACT_MATERIALIZER_MEMORY_BYTES: String(
          EDITABLE_ARTIFACT_MIN_CHILD_MEMORY_BYTES - 1,
        ),
      }),
    ).toThrow("OPENGENI_ARTIFACT_MATERIALIZER_MEMORY_BYTES is outside its allowed range");
    // A child that reaches its process limit can hang rather than fail, so the
    // limit always leaves the pinned runtime room to spare.
    expect(EDITABLE_ARTIFACT_MIN_CHILD_PROCESSES).toBeGreaterThan(
      EDITABLE_ARTIFACT_CHILD_STARTUP_TASKS,
    );
    expect(
      readLinuxEditableArtifactChildLimits({
        OPENGENI_ARTIFACT_MATERIALIZER_PROCESSES: String(EDITABLE_ARTIFACT_MIN_CHILD_PROCESSES),
      }).processLimit,
    ).toBe(EDITABLE_ARTIFACT_MIN_CHILD_PROCESSES);
    expect(() =>
      readLinuxEditableArtifactChildLimits({
        OPENGENI_ARTIFACT_MATERIALIZER_PROCESSES: String(EDITABLE_ARTIFACT_MIN_CHILD_PROCESSES - 1),
      }),
    ).toThrow("OPENGENI_ARTIFACT_MATERIALIZER_PROCESSES is outside its allowed range");
  });

  // A Bun child reserves a few hundred MiB of address space before it does any
  // work. Under the address-space limit for a memory budget, the child must
  // still start and be able to use that whole budget as memory.
  const prlimit = "/usr/bin/prlimit";
  const linuxTest = process.platform === "linux" && existsSync(prlimit) ? test : test.skip;
  const runtimeBytes = () => statSync(process.execPath).size;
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
          `--as=${editableArtifactAddressSpaceLimitBytes(budgetBytes, runtimeBytes())}`,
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

  // The runtime's reservations used to size themselves from what the limit
  // left, so whether a child started was a sawtooth in the budget, and it
  // depended on the CPU count and on thread timing. With every reservation
  // pinned, a child starts at every budget, from the smallest allowed.
  linuxTest(
    "a runtime child starts at every memory budget from the smallest allowed one",
    async () => {
      const failures: string[] = [];
      for (
        let budgetBytes = EDITABLE_ARTIFACT_MIN_CHILD_MEMORY_BYTES;
        budgetBytes <= 2048 * MiB;
        budgetBytes += 64 * MiB
      ) {
        for (let run = 0; run < 3; run += 1) {
          const child = Bun.spawn(
            [
              prlimit,
              `--as=${editableArtifactAddressSpaceLimitBytes(budgetBytes, runtimeBytes())}`,
              "--",
              process.execPath,
              "-e",
              "await Promise.all(Array.from({ length: 8 }, () => new Promise((r) => setTimeout(r, 1)))); process.stdout.write('ok')",
            ],
            {
              stdout: "pipe",
              stderr: "pipe",
              env: { PATH: process.env.PATH ?? "", ...linuxEditableArtifactChildEnvironment({}) },
            },
          );
          const [stdout, stderr] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
          ]);
          if (child.exitCode !== 0 || stdout !== "ok") {
            failures.push(
              `${budgetBytes}: ${child.exitCode ?? child.signalCode} ${stderr.slice(0, 200)}`,
            );
          }
        }
      }
      expect(failures).toEqual([]);
    },
    120_000,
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
          `--as=${editableArtifactAddressSpaceLimitBytes(512 * 1024 * 1024, runtimeBytes())}`,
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
