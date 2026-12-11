import { afterEach, describe, expect, test } from "bun:test";
import type { Tool } from "@openai/agents";
import { Manifest, shell } from "@openai/agents/sandbox";
import { UnixLocalSandboxClient } from "@openai/agents/sandbox/local";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  cancellableShellCommand,
  cancellableSynchronousShellCommand,
  createTurnToolCancellationController,
  isTurnShellMarkerPath,
  processGroupStopCommand,
  PROCESS_GROUP_STOP_EXIT,
  TURN_SCOPED_STEER_GRACE_MS,
} from "../src/sandbox/turn-tool-cancellation";
import {
  nextDurableOpId,
  notifyDurableOpOwnershipTransferStarted,
  notifyDurableOpOwnershipTransferred,
} from "../src/sandbox/op-correlation";
import { parseExecResponseBanner } from "../src/sandbox/exec-banner";
import {
  RoutingMutationOutcomeUnknownError,
  RoutingSandboxSession,
} from "../src/sandbox/routing/routing-session";
import { createSandboxClientForBackend } from "../src/index";
import { testSettings } from "@opengeni/testing/settings";
import {
  markPendingCommandSupervised,
  ProviderCommandObservationUnavailableError,
} from "../src/sandbox/provider-command-session";
import { ModalCommandStartNotDispatchedError } from "../src/sandbox/providers/modal-command-router-wire";
import { SandboxChannelAService } from "../src/sandbox/channel-a";
import { synchronousNativeOutputFixture } from "./synchronous-output-fixture";

const runContext = {} as never;

function running(sessionId: number, output = ""): string {
  return [
    "Chunk ID: abc123",
    "Wall time: 0.2500 seconds",
    `Process running with session ID ${sessionId}`,
    "Output:",
    output,
  ].join("\n");
}

function exited(exitCode: number, output = ""): string {
  return [
    "Chunk ID: abc123",
    "Wall time: 0.0100 seconds",
    `Process exited with code ${exitCode}`,
    "Output:",
    output,
  ].join("\n");
}

function functionTool(
  name: string,
  invoke: Extract<Tool<unknown>, { type: "function" }>["invoke"],
): Extract<Tool<unknown>, { type: "function" }> {
  return {
    type: "function",
    name,
    description: name,
    parameters: { type: "object", properties: {}, required: [], additionalProperties: true },
    strict: false,
    needsApproval: async () => false,
    invoke,
  };
}

async function pendingAfterMicrotasks(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.finally(() => {
    settled = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  return !settled;
}

describe("turn sandbox-tool physical cancellation fence", () => {
  test.each(["legacy_retry", "legacy_hang", "native_hang"] as const)(
    "cleanup consumes exact reaper settlement after initial capture fails (%s)",
    async (mode) => {
      const controller = createTurnToolCancellationController();
      let providerCalls = 0;
      let controls = 0;
      let recovered = false;
      let reaped = false;
      let releaseControl!: () => void;
      const pendingControl = new Promise<void>((resolve) => {
        releaseControl = resolve;
      });
      const invocationId = crypto.randomUUID();
      const command = {
        kind: "modal-router-v1" as const,
        sandboxId: "sb-original",
        taskId: "ta-original",
        execId: crypto.randomUUID(),
        ...(mode === "native_hang"
          ? {
              supervision: {
                protocol: "native-subreaper-v1" as const,
                invocationId,
                nonce: "a".repeat(64),
                controlPath: `/tmp/opengeni-supervision/${invocationId}.sock`,
              },
            }
          : {}),
        streams: {
          stdout: { byteOffset: 0, utf8Remainder: "", eof: false, exitCode: null },
          stderr: { byteOffset: 0, utf8Remainder: "", eof: false, exitCode: null },
        },
      };
      const backend = {
        supportsPty: () => true,
        execCommand: async () => {
          if (providerCalls++ === 0) return running(116, "initial output");
          controls++;
          if (mode === "legacy_hang") await pendingControl;
          if (!recovered) throw new Error("original provider control unavailable");
          return exited(0);
        },
        getProviderCommand: () => command,
        bindProviderCommand() {},
        cancelSupervisedCommand: async () => {
          if (mode !== "native_hang") return false;
          controls++;
          await pendingControl;
          throw new Error("late native control failure");
        },
        getProviderCommandOutput: () => ({ command, chunks: [] }),
        captureCommandOutput: async () => {
          if (!recovered) throw new Error("atomic output capture unavailable");
          return true;
        },
        writeStdin: async () => exited(1),
      };
      const route = { session: backend, sandboxId: null, kind: "modal", activeEpoch: 3 };
      const session = new RoutingSandboxSession({
        defaultResolved: route,
        readPointer: async () => ({ activeSandboxId: null, activeEpoch: 3 }),
        resolveActiveBackend: async () => route,
        beforeMutation: async () => "parent",
        afterMutation: async () => {},
        captureProcessOutput: async () => {},
        providerCommandPersistence: () => ({
          load: async () => command,
          reserveInput: async () => 1,
        }),
        // Represents the exact durable row settled by the independent reaper.
        isProcessSettled: async () => reaped,
      });
      const exec = functionTool("exec_command", async (_context, input) =>
        session.execCommand(JSON.parse(input)),
      );
      const [wrapped] = controller.wrapTools([exec], session) as Array<
        Extract<Tool<unknown>, { type: "function" }>
      >;
      const result = await wrapped!.invoke(
        runContext,
        JSON.stringify({ cmd: "node reconcile.mjs", tty: false, yield_time_ms: 0 }),
      );
      expect(result).toContain("Provider output atomic capture remains pending");
      expect(session.hasRetainedProcess(116)).toBe(true);
      controller.cancel(new Error("turn completed"));
      const drain = controller.waitForQuiescence();
      try {
        expect(
          await Promise.race([drain.then(() => "drained"), Bun.sleep(150).then(() => "pending")]),
        ).toBe("pending");
        const controlsBeforeSettlement = controls;
        reaped = true;
        expect(
          await Promise.race([drain.then(() => "drained"), Bun.sleep(500).then(() => "stuck")]),
        ).toBe("drained");
        expect(session.hasRetainedProcess(116)).toBe(false);
        expect(controls).toBe(controlsBeforeSettlement);
        expect(providerCalls - (mode === "native_hang" ? 0 : controls)).toBe(1);
      } finally {
        // Also release the old implementation's retry loop when reproducing red.
        recovered = true;
        releaseControl();
        await drain;
      }
    },
  );

  test("command_input preserves stdin approval and cancellation and is absent without a shell", async () => {
    const controller = createTurnToolCancellationController();
    const write = functionTool("write_stdin", async () => exited(0));
    write.needsApproval = async () => true;
    const tools = controller.wrapTools([
      functionTool("exec_command", async () => exited(0)),
      write,
    ]) as Array<Extract<Tool<unknown>, { type: "function" }>>;
    const input = tools.find((tool) => tool.name === "command_input")!;
    expect(input.needsApproval).toBe(write.needsApproval);
    expect(
      controller.wrapTools(tools).filter((tool) => tool.name === "command_input"),
    ).toHaveLength(1);
    expect(controller.wrapTools([functionTool("read_file", async () => "read")])).toHaveLength(1);
    controller.cancel(new Error("steered"));
    await expect(
      input.invoke(runContext, JSON.stringify({ session_id: 18, chars: "no" })),
    ).rejects.toThrow("steered");
  });

  test("command_input is a callable native capability using exact owning stdin admission", async () => {
    const controller = createTurnToolCancellationController();
    const inputs: unknown[] = [];
    const tools = controller.wrapTools(
      [
        functionTool("exec_command", async () => exited(0)),
        functionTool("write_stdin", async () => {
          throw new Error("must use pinned mutation");
        }),
      ],
      {
        hasRetainedProcess: () => true,
        supportsCommandInput: () => true,
        writeStdinForProcessMutation: async (input) => {
          inputs.push(input);
          return exited(0, "received");
        },
      },
    ) as Array<Extract<Tool<unknown>, { type: "function" }>>;
    const input = tools.find((tool) => tool.name === "command_input")!;
    expect(input).toBeDefined();
    expect(
      await input.invoke(runContext, JSON.stringify({ session_id: 18, chars: "hello\n" })),
    ).toContain("received");
    expect(inputs).toEqual([{ sessionId: 18, chars: "hello\n", yieldTimeMs: 0 }]);
    expect(await input.invoke(runContext, JSON.stringify({ session_id: 18, chars: "" }))).toContain(
      "nonempty",
    );
  });

  test("command_input on Connected Machine shells reports unsupported without inventing stdin", async () => {
    const controller = createTurnToolCancellationController();
    const tools = controller.wrapTools([functionTool("exec_command", async () => exited(0))], {
      commandCancellationTransport: async () => "remote_operation",
    }) as Array<Extract<Tool<unknown>, { type: "function" }>>;
    const input = tools.find((tool) => tool.name === "command_input")!;
    expect(
      await input.invoke(runContext, JSON.stringify({ session_id: 1, chars: "hello" })),
    ).toContain("no stdin transport");
  });

  test("waits internally for a short command instead of returning a pollable session", async () => {
    const controller = createTurnToolCancellationController();
    const writes: Array<Record<string, unknown>> = [];
    const exec = functionTool("exec_command", async () => running(6, "starting\n"));
    const write = functionTool("write_stdin", async (_context, rawInput) => {
      writes.push(JSON.parse(rawInput) as Record<string, unknown>);
      return exited(0, "finished\n");
    });
    const [wrappedExec] = controller.wrapTools([exec, write]) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    const output = await wrappedExec!.invoke(runContext, JSON.stringify({ cmd: "quick-task" }));

    expect(output).toContain("Process exited with code 0");
    expect(output).toContain("starting\nfinished");
    expect(writes).toEqual([
      {
        session_id: 6,
        chars: "",
        yield_time_ms: 250,
        max_output_tokens: 20_000,
      },
    ]);
  });

  test("an explicit short yield still returns a controllable running process", async () => {
    const controller = createTurnToolCancellationController();
    let writes = 0;
    const exec = functionTool("exec_command", async () => running(16, "ready\n"));
    const write = functionTool("write_stdin", async () => {
      writes += 1;
      return running(16);
    });
    const [wrappedExec] = controller.wrapTools([exec, write]) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    const output = await wrappedExec!.invoke(
      runContext,
      JSON.stringify({ cmd: "long-task", yield_time_ms: 0 }),
    );

    expect(output).toContain("Process running with session ID 16");
    expect(writes).toBe(0);
  });

  test("a retained process becomes a background command only before its receipt is returned", async () => {
    const controller = createTurnToolCancellationController();
    let adoptions = 0;
    const exec = functionTool("exec_command", async () => running(116, "ready\n"));
    const session = {
      hasRetainedProcess: (sessionId: number) => sessionId === 116,
      adoptRetainedProcessAsBackgroundCommand: async (sessionId: number, command?: string) => {
        expect(sessionId).toBe(116);
        expect(command).toBe("long-task");
        adoptions += 1;
      },
    };
    const [wrappedExec] = controller.wrapTools([exec], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    const output = await wrappedExec!.invoke(
      runContext,
      JSON.stringify({ cmd: "long-task", yield_time_ms: 0 }),
    );

    expect(output).toContain("Process running with session ID 116");
    expect(adoptions).toBe(1);
  });

  // Production regression (release 6.35.0 live acceptance): Pause moved an
  // adopted Modal command to `stopping`, but only the turn that wrapped it knew
  // its process-group marker, so nothing could signal it and a command that
  // ignores INT/TERM wrote after Pause. Adoption must hand the marker on, and
  // the marker alone must be enough to stop the whole group later.
  test("adoption hands on the process-group marker that later stops an INT/TERM-ignoring command", async () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-adopted-stop-"));
    const zombie = join(root, "zombie.txt");
    const children: Array<ReturnType<typeof Bun.spawn>> = [];
    try {
      const controller = createTurnToolCancellationController(undefined, {
        sandboxTemporaryDirectory: root,
      });
      let adoptedMarker: string | undefined;
      const exec = functionTool("exec_command", async (_context, rawInput) => {
        const { cmd } = JSON.parse(rawInput) as { cmd: string };
        const child = Bun.spawn(["/bin/sh", "-c", cmd], {
          cwd: root,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
        });
        children.push(child);
        const reader = child.stdout.getReader();
        let printed = "";
        while (!printed.includes("READY")) {
          const { value, done } = await reader.read();
          if (done) throw new Error(`fixture exited early: ${printed}`);
          printed += new TextDecoder().decode(value);
        }
        reader.releaseLock();
        return running(121, printed);
      });
      const session = {
        hasRetainedProcess: (sessionId: number) => sessionId === 121,
        adoptRetainedProcessAsBackgroundCommand: async (
          _sessionId: number,
          _command?: string,
          processGroupMarker?: string,
        ) => {
          adoptedMarker = processGroupMarker;
        },
      };
      const [wrappedExec] = controller.wrapTools([exec], session) as Array<
        Extract<Tool<unknown>, { type: "function" }>
      >;
      const output = await wrappedExec!.invoke(
        runContext,
        JSON.stringify({
          cmd: `trap '' INT TERM; printf 'READY\\n'; sleep 2; printf zombie > '${zombie}'`,
          yield_time_ms: 0,
          tty: false,
          background: true,
        }),
      );
      expect(output).toContain("Process running with session ID 121");
      // Adoption detached the turn: its own cancellation no longer stops it.
      await controller.waitForQuiescence();
      expect(adoptedMarker).toBeDefined();
      expect(isTurnShellMarkerPath(adoptedMarker)).toBe(true);
      expect(adoptedMarker!.startsWith(`${root}/opengeni-turn-shell/`)).toBe(true);

      // Spawn asynchronously so this process keeps reaping its killed child,
      // as the sandbox's own process tree does.
      const stopGroup = async () =>
        await Bun.spawn(
          ["/bin/sh", "-c", processGroupStopCommand(adoptedMarker!, { termGraceMs: 300 })],
          { stdout: "ignore", stderr: "ignore" },
        ).exited;
      expect(await stopGroup()).toBe(PROCESS_GROUP_STOP_EXIT.stopped);
      expect(
        await Promise.race([
          children[0]!.exited.then(() => true),
          Bun.sleep(2_000).then(() => false),
        ]),
      ).toBe(true);
      await Bun.sleep(2_500);
      expect(existsSync(zombie)).toBe(false);
      // A later stop leaves no start tombstone behind, however often it runs.
      expect(existsSync(`${adoptedMarker}.cancelled`)).toBe(false);
      // A repeated stop is idempotent once the group is gone.
      expect([PROCESS_GROUP_STOP_EXIT.stopped, PROCESS_GROUP_STOP_EXIT.markerAbsent]).toContain(
        (await stopGroup()) as never,
      );
      expect(existsSync(`${adoptedMarker}.cancelled`)).toBe(false);
    } finally {
      for (const child of children) child.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  test("a process-group stop gives TERM its grace before KILL", async () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-stop-grace-"));
    const marker = join(root, "opengeni-turn-shell", crypto.randomUUID());
    const cleaned = join(root, "cleaned.txt");
    const child = Bun.spawn(
      [
        "/bin/sh",
        "-c",
        cancellableShellCommand(
          `trap 'sleep 0.5; printf cleaned > '"'${cleaned}'"'; exit 0' TERM; printf 'READY\\n'; while :; do sleep 0.1; done`,
          marker,
        ),
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
    );
    try {
      const reader = child.stdout.getReader();
      let printed = "";
      while (!printed.includes("READY")) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`fixture exited early: ${printed}`);
        printed += new TextDecoder().decode(value);
      }
      reader.releaseLock();
      const stopped = await Bun.spawn(
        ["/bin/sh", "-c", processGroupStopCommand(marker, { termGraceMs: 3_000 })],
        { stdout: "ignore", stderr: "ignore" },
      ).exited;
      expect(stopped).toBe(PROCESS_GROUP_STOP_EXIT.stopped);
      // The command's TERM handler ran to completion instead of being killed.
      expect(existsSync(cleaned)).toBe(true);
    } finally {
      child.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  test("a process-group stop accepts only an exact turn shell marker path", () => {
    const marker = "/tmp/opengeni-turn-shell/0f8fad5b-d9cb-469f-a165-70867728950e";
    expect(isTurnShellMarkerPath(marker)).toBe(true);
    for (const invalid of [
      "opengeni-turn-shell/0f8fad5b-d9cb-469f-a165-70867728950e",
      "/tmp/../etc/opengeni-turn-shell/0f8fad5b-d9cb-469f-a165-70867728950e",
      "/tmp/opengeni-turn-shell/not-a-token",
      "/tmp/x'y/opengeni-turn-shell/0f8fad5b-d9cb-469f-a165-70867728950e",
      `${marker}\n`,
      null,
    ]) {
      expect(isTurnShellMarkerPath(invalid)).toBe(false);
    }
    expect(() =>
      processGroupStopCommand("/tmp/opengeni-turn-shell/x", { termGraceMs: 5_000 }),
    ).toThrow();
    const stop = processGroupStopCommand(marker, { termGraceMs: 5_000 });
    expect(stop).toContain("0f8fad5b-d9cb-469f-a165-70867728950e");
    // 5 s of TERM grace in 100 ms polls, and no start tombstone.
    expect(stop).toContain('[ "$__opengeni_poll" -lt 50 ]');
    expect(stop).not.toContain(".cancelled");
  });

  test("an adopted native handle exposes its UUID and a later read honors the foreground wait", async () => {
    const controller = createTurnToolCancellationController();
    let reads = 0;
    let observations = 0;
    const session = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({
        sandboxId: null,
        kind: "modal",
        session: {
          execCommand: async () => running(117, "start\n"),
          writeStdin: async () => (++reads === 1 ? running(117, "middle\n") : exited(0, "done\n")),
        },
      }),
      adoptProcessAsBackgroundCommand: async ({ command }) => {
        expect(command).toBe("work");
      },
      observeProcessTerminal: async () => {
        observations += 1;
      },
    });
    const exec = functionTool("exec_command", async () => session.execCommand({ cmd: "work" }));
    const write = functionTool("write_stdin", async () => {
      throw new Error("must use pinned route");
    });
    const [wrappedExec, wrappedWrite] = controller.wrapTools([exec, write], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;
    const started = await wrappedExec!.invoke(
      runContext,
      JSON.stringify({ cmd: "work", yield_time_ms: 0 }),
    );
    expect(started).toContain(`Command ID: ${session.retainedProcessIdentity(117)!.id}`);
    const result = await wrappedWrite!.invoke(
      runContext,
      JSON.stringify({ session_id: 117, chars: "", yield_time_ms: 1000 }),
    );
    expect(result).toContain("Process exited with code 0");
    expect(result).toContain("middle\ndone");
    expect(reads).toBe(2);
    expect(observations).toBe(1);
    await controller.waitForQuiescence();
  });

  test("a failed eager read cannot cause adoption before the requested deadline", async () => {
    const controller = createTurnToolCancellationController();
    let adoptions = 0;
    const session = {
      hasRetainedProcess: () => true,
      writeStdinForProcessRead: async () => {
        throw new Error("read unavailable");
      },
      writeStdinForProcessControl: async () => exited(0),
      adoptRetainedProcessAsBackgroundCommand: async () => {
        adoptions += 1;
      },
    };
    const [exec] = controller.wrapTools(
      [functionTool("exec_command", async () => running(118))],
      session,
    ) as Array<Extract<Tool<unknown>, { type: "function" }>>;
    await expect(
      exec!.invoke(runContext, JSON.stringify({ cmd: "work", yield_time_ms: 1000 })),
    ).rejects.toThrow("read unavailable");
    expect(adoptions).toBe(0);
  });

  test.each(["adoption_failed", "turn_scoped"] as const)(
    "unknown observation preserves the turn writer when %s",
    async (mode) => {
      const controller = createTurnToolCancellationController();
      let settled = false;
      let adoptions = 0;
      const [exec] = controller.wrapTools(
        [functionTool("exec_command", async () => running(118))],
        {
          hasRetainedProcess: () => !settled,
          reconcileRetainedProcess: async () => settled,
          canAdoptRetainedProcessAsBackgroundCommand: () => mode !== "turn_scoped",
          writeStdinForProcessRead: async () => {
            throw new ProviderCommandObservationUnavailableError(
              {} as never,
              new Error("unavailable"),
              false,
            );
          },
          adoptRetainedProcessAsBackgroundCommand: async () => {
            adoptions++;
            throw new Error("durable adoption failed");
          },
        },
      ) as Array<Extract<Tool<unknown>, { type: "function" }>>;
      try {
        const result = exec!.invoke(
          runContext,
          JSON.stringify({ cmd: "work", yield_time_ms: 1_000 }),
        );
        if (mode === "adoption_failed")
          await expect(result).rejects.toThrow("durable adoption failed");
        else expect(await result).toContain("observation unavailable");
        expect(adoptions).toBe(mode === "adoption_failed" ? 1 : 0);
        expect(controller.outstandingWriters?.()).toEqual([{ kind: "shell_session", count: 1 }]);
      } finally {
        settled = true;
        await controller.waitForQuiescence();
      }
    },
  );

  test("OpenSandbox numeric handles stay observable in their owning context despite remote-op cancellation", async () => {
    const controller = createTurnToolCancellationController();
    let writes = 0;
    const session = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({
        sandboxId: null,
        kind: "opensandbox",
        session: {
          commandCancellationTransport: async () => "remote_operation",
          cancelExecCommand: async () => true,
          execCommand: async () => running(119, "started\n"),
          writeStdin: async () => {
            writes += 1;
            return exited(0, "finished\n");
          },
        },
      }),
    });
    const [exec] = controller.wrapTools(
      [functionTool("exec_command", async () => session.execCommand({ cmd: "work" }))],
      session,
    ) as Array<Extract<Tool<unknown>, { type: "function" }>>;
    const result = await exec!.invoke(
      runContext,
      JSON.stringify({ cmd: "work", yield_time_ms: 1000 }),
    );
    expect(result).toContain("Process exited with code 0");
    expect(result).toContain("started\nfinished");
    expect(writes).toBe(1);
    expect(session.hasRetainedProcess(119)).toBe(false);
    await controller.waitForQuiescence();
  });

  test("a process-local retained command yields a turn-scoped handle without background adoption", async () => {
    const controller = createTurnToolCancellationController();
    let writes = 0;
    let adoptions = 0;
    const exec = functionTool("exec_command", async () => running(118, "ready\n"));
    const write = functionTool("write_stdin", async () => {
      writes += 1;
      return exited(0, "finished\n");
    });
    const session = {
      hasRetainedProcess: (sessionId: number) => sessionId === 118,
      canAdoptRetainedProcessAsBackgroundCommand: () => false,
      adoptRetainedProcessAsBackgroundCommand: async () => {
        adoptions += 1;
      },
    };
    const [wrappedExec, wrappedWrite] = controller.wrapTools([exec, write], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    const output = await wrappedExec!.invoke(
      runContext,
      JSON.stringify({ cmd: "local-task", yield_time_ms: 0 }),
    );

    expect(output).toContain("Process running with session ID 118");
    expect(output).toContain("turn-scoped");
    expect(output).toContain("ready");
    expect(writes).toBe(0);
    const completed = await wrappedWrite!.invoke(
      runContext,
      JSON.stringify({ session_id: 118, chars: "", yield_time_ms: 0 }),
    );
    expect(completed).toContain("Process exited with code 0");
    expect(writes).toBe(1);
    expect(adoptions).toBe(0);
  });

  test("a waiting Steer cuts a long foreground wait short; the process keeps running in the background", async () => {
    const controller = createTurnToolCancellationController();
    let reads = 0;
    let adoptions = 0;
    const exec = functionTool("exec_command", async () => running(120, "building\n"));
    // Every read reports the process still running, as a long build would.
    const write = functionTool("write_stdin", async () => {
      reads += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return running(120, "");
    });
    const session = {
      hasRetainedProcess: (sessionId: number) => sessionId === 120,
      canAdoptRetainedProcessAsBackgroundCommand: () => true,
      adoptRetainedProcessAsBackgroundCommand: async () => {
        adoptions += 1;
      },
    };
    const [wrappedExec] = controller.wrapTools([exec, write], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    const startedAt = performance.now();
    const pending = wrappedExec!.invoke(
      runContext,
      JSON.stringify({ cmd: "long-build", yield_time_ms: 30_000 }),
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await pendingAfterMicrotasks(pending)).toBe(true);
    controller.setForegroundWaitYield(true);
    const output = String(await pending);

    // Returned within a slice, with the same running receipt a finished wait
    // window produces, and the process was handed to the session, not stopped.
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(output).toContain("Process running with session ID 120");
    expect(output).toContain("building");
    expect(reads).toBeGreaterThan(0);
    expect(adoptions).toBe(1);
  });

  test("a waiting Steer gives a short turn-scoped command its grace to finish and keep its result", async () => {
    const controller = createTurnToolCancellationController();
    let reads = 0;
    const exec = functionTool("exec_command", async () => running(121, "compiling\n"));
    // The third read reports the short command finished.
    const write = functionTool("write_stdin", async () => {
      reads += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return reads >= 3 ? "Process exited with code 0\n\nOutput:\ndone\n" : running(121, "");
    });
    const session = {
      hasRetainedProcess: (sessionId: number) => sessionId === 121,
      canAdoptRetainedProcessAsBackgroundCommand: () => false,
    };
    const [wrappedExec] = controller.wrapTools([exec, write], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    controller.setForegroundWaitYield(true);
    const output = String(
      await wrappedExec!.invoke(
        runContext,
        JSON.stringify({ cmd: "short-build", yield_time_ms: 30_000 }),
      ),
    );

    // The wait ran on to the command's own exit instead of returning a
    // turn-scoped handle that the Steer's handover would stop.
    expect(reads).toBe(3);
    expect(output).toContain("Process exited with code 0");
    expect(output).toContain("done");
  });

  test("a waiting Steer returns a long turn-scoped wait after its grace, not after the requested window", async () => {
    const controller = createTurnToolCancellationController();
    const exec = functionTool("exec_command", async () => running(122, "serving\n"));
    const write = functionTool("write_stdin", async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return running(122, "");
    });
    const session = {
      hasRetainedProcess: (sessionId: number) => sessionId === 122,
      canAdoptRetainedProcessAsBackgroundCommand: () => false,
    };
    const [wrappedExec] = controller.wrapTools([exec, write], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    controller.setForegroundWaitYield(true);
    const began = performance.now();
    const output = String(
      await wrappedExec!.invoke(
        runContext,
        JSON.stringify({ cmd: "long-server", yield_time_ms: 30_000 }),
      ),
    );
    const elapsed = performance.now() - began;

    // Returned within the grace (plus one provider slice), still running.
    expect(elapsed).toBeGreaterThanOrEqual(TURN_SCOPED_STEER_GRACE_MS - 50);
    expect(elapsed).toBeLessThan(TURN_SCOPED_STEER_GRACE_MS + 2_000);
    expect(output).toContain("serving");
    expect(output).not.toContain("Process exited");
  }, 20_000);

  test("a bare interactive shell is adopted like any other command and outlives the turn", async () => {
    const controller = createTurnToolCancellationController();
    let adoptions = 0;
    const signals: string[] = [];
    const exec = functionTool("exec_command", async (_context, rawInput) => {
      const cmd = String((JSON.parse(rawInput) as Record<string, unknown>).cmd);
      if (cmd.includes("command kill")) signals.push(cmd);
      return running(120);
    });
    const write = functionTool("write_stdin", async () => running(120, "ok\n"));
    const [wrappedExec, wrappedWrite] = controller.wrapTools([exec, write], {
      hasRetainedProcess: (id: number) => id === 120,
      canAdoptRetainedProcessAsBackgroundCommand: () => true,
      adoptRetainedProcessAsBackgroundCommand: async () => {
        adoptions += 1;
      },
    }) as Array<Extract<Tool<unknown>, { type: "function" }>>;

    const started = await wrappedExec!.invoke(
      runContext,
      JSON.stringify({
        cmd: "bash --noprofile --norc",
        tty: false,
        background: true,
        yield_time_ms: 0,
      }),
    );
    expect(started).toContain("Process running with session ID 120");
    expect(started).not.toContain("turn-scoped");
    expect(adoptions).toBe(1);
    const driven = await wrappedWrite!.invoke(
      runContext,
      JSON.stringify({ session_id: 120, chars: "echo ok\n", yield_time_ms: 0 }),
    );
    expect(driven).toContain("ok");
    expect(driven).not.toContain("turn-scoped");

    await controller.waitForQuiescence();
    expect(signals).toEqual([]);
  });

  test("a later turn's stdin attaches a session command before reading it and never stops it", async () => {
    const controller = createTurnToolCancellationController();
    const attached = new Set<number>();
    const attachCalls: number[] = [];
    const signals: string[] = [];
    const exec = functionTool("exec_command", async (_context, rawInput) => {
      const cmd = String((JSON.parse(rawInput) as Record<string, unknown>).cmd);
      if (cmd.includes("command kill")) signals.push(cmd);
      return exited(0);
    });
    const write = functionTool("write_stdin", async () => running(1_234_567, "hi\n"));
    const [, wrappedWrite] = controller.wrapTools([exec, write], {
      hasRetainedProcess: (id: number) => attached.has(id),
      attachSessionProcess: async (id: number) => {
        attachCalls.push(id);
        if (id !== 1_234_567) return false;
        attached.add(id);
        return true;
      },
      canAdoptRetainedProcessAsBackgroundCommand: () => true,
      adoptRetainedProcessAsBackgroundCommand: async () => {},
    }) as Array<Extract<Tool<unknown>, { type: "function" }>>;

    const output = await wrappedWrite!.invoke(
      runContext,
      JSON.stringify({ session_id: 1_234_567, chars: "echo hi\n", yield_time_ms: 0 }),
    );
    expect(attachCalls).toEqual([1_234_567]);
    expect(output).toContain("Process running with session ID 1234567");
    expect(output).toContain("hi");
    expect(output).not.toContain("turn-scoped");

    await controller.waitForQuiescence();
    expect(signals).toEqual([]);
  });

  test("failed background adoption never exposes a live process receipt", async () => {
    const controller = createTurnToolCancellationController();
    const exec = functionTool("exec_command", async () => running(117, "ready\n"));
    const session = {
      hasRetainedProcess: (sessionId: number) => sessionId === 117,
      adoptRetainedProcessAsBackgroundCommand: async () => {
        throw new Error("durable adoption failed");
      },
    };
    const [wrappedExec] = controller.wrapTools([exec], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    await expect(
      wrappedExec!.invoke(runContext, JSON.stringify({ cmd: "long-task", yield_time_ms: 0 })),
    ).rejects.toThrow("durable adoption failed");
  });

  test.skipIf(Bun.which("setsid") === null && Bun.which("python3") === null)(
    "promotes a provider shell into an isolated process group before user code",
    async () => {
      const markerPath = `/tmp/opengeni-turn-shell/test-${crypto.randomUUID()}`;
      const command = cancellableShellCommand(
        'test "$$" = "$(ps -o pgid= -p "$$" | tr -d \'[:space:]\')" && printf isolated',
        markerPath,
      );
      const process = Bun.spawn(["/bin/sh", "-c", command], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(process.stdout).text(),
        new Response(process.stderr).text(),
        process.exited,
      ]);
      expect(exitCode, stderr).toBe(0);
      expect(stdout).toBe("isolated");
      expect(existsSync(markerPath)).toBe(false);
    },
  );

  test.skipIf(Bun.which("setsid") === null && Bun.which("python3") === null)(
    "compact synchronous wrapper isolates its group and propagates the original exit status",
    async () => {
      const markerPath = `/tmp/opengeni-turn-shell/test-${crypto.randomUUID()}`;
      const command = cancellableSynchronousShellCommand(
        'test "$$" = "$(ps -o pgid= -p "$$" | tr -d \'[:space:]\')" && printf isolated && exit 23',
        markerPath,
      );
      const child = Bun.spawn(["/bin/sh", "-c", command], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(exitCode, stderr).toBe(23);
      expect(stdout).toBe("isolated");
      expect(existsSync(markerPath)).toBe(false);
    },
  );

  test.skipIf(Bun.which("python3") === null)(
    "uses Python without setsid and refuses both wrappers without either isolation helper",
    async () => {
      const binDir = mkdtempSync(join(tmpdir(), "opengeni-shell-session-"));
      const markerPath = `/tmp/opengeni-turn-shell/test-${crypto.randomUUID()}`;
      const shellCommand = cancellableShellCommand(
        'test "$$" = "$(ps -o pgid= -p "$$" | tr -d \'[:space:]\')" && printf isolated',
        markerPath,
      );
      const synchronousCommand = cancellableSynchronousShellCommand(
        'test "$$" = "$(ps -o pgid= -p "$$" | tr -d \'[:space:]\')" && printf isolated',
        `${markerPath}-sync`,
      );
      try {
        for (const executable of ["mkdir", "rm", "ps", "tr", "python3"]) {
          symlinkSync(Bun.which(executable)!, join(binDir, executable));
        }
        const run = async (cmd: string) => {
          const child = Bun.spawn(["/bin/sh", "-c", cmd], {
            env: { ...process.env, PATH: binDir },
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          });
          const [stdout, stderr, exitCode] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
          ]);
          return { stdout, stderr, exitCode };
        };
        const isolated = await run(shellCommand);
        expect(isolated.exitCode, isolated.stderr).toBe(0);
        expect(isolated.stdout).toBe("isolated");
        expect(existsSync(markerPath)).toBe(false);
        const synchronousIsolated = await run(synchronousCommand);
        expect(synchronousIsolated.exitCode, synchronousIsolated.stderr).toBe(0);
        expect(synchronousIsolated.stdout).toBe("isolated");
        expect(existsSync(`${markerPath}-sync`)).toBe(false);
        rmSync(join(binDir, "python3"));
        const refused = await run(shellCommand);
        expect(refused.exitCode).toBe(125);
        expect(refused.stdout).toBe("");
        expect(existsSync(markerPath)).toBe(false);
        const synchronousRefused = await run(synchronousCommand);
        expect(synchronousRefused.exitCode).toBe(125);
        expect(synchronousRefused.stdout).toBe("");
        expect(existsSync(`${markerPath}-sync`)).toBe(false);
      } finally {
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(Bun.which("setsid") === null || Bun.which("python3") === null)(
    "starts the agent's fallback shell from OPENGENI_SYSTEM_SHELL in a new session",
    async () => {
      const binDir = mkdtempSync(join(tmpdir(), "opengeni-fallback-shell-"));
      const markerPath = `/tmp/opengeni-turn-shell/test-${crypto.randomUUID()}`;
      const fallback = join(binDir, "fallback-sh");
      const started = join(binDir, "started");
      // Stands in for the dash the agent found: records each start, then runs
      // the real shell.
      writeFileSync(fallback, `#!/bin/sh\nprintf x >> '${started}'\nexec /bin/sh "$@"\n`);
      chmodSync(fallback, 0o755);
      try {
        for (const executable of ["mkdir", "rm", "ps", "tr", "setsid", "python3"]) {
          symlinkSync(Bun.which(executable)!, join(binDir, executable));
        }
        const run = async (cmd: string) => {
          const child = Bun.spawn(["/bin/sh", "-c", cmd], {
            env: { ...process.env, PATH: binDir, OPENGENI_SYSTEM_SHELL: fallback },
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          });
          const [stdout, stderr, exitCode] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
          ]);
          return { stdout, stderr, exitCode };
        };
        const command = "printf isolated";
        for (const [wrapper, marker] of [
          [cancellableShellCommand, markerPath],
          [cancellableSynchronousShellCommand, `${markerPath}-sync`],
        ] as const) {
          const viaSetsid = await run(wrapper(command, marker));
          expect(viaSetsid.exitCode, viaSetsid.stderr).toBe(0);
          expect(viaSetsid.stdout).toBe("isolated");
        }
        expect(readFileSync(started, "utf8")).toBe("xx");
        // macOS has no setsid executable; the Python fallback reads it too.
        rmSync(join(binDir, "setsid"));
        for (const [wrapper, marker] of [
          [cancellableShellCommand, markerPath],
          [cancellableSynchronousShellCommand, `${markerPath}-sync`],
        ] as const) {
          const viaPython = await run(wrapper(command, marker));
          expect(viaPython.exitCode, viaPython.stderr).toBe(0);
          expect(viaPython.stdout).toBe("isolated");
        }
        expect(readFileSync(started, "utf8")).toBe("xxxx");
      } finally {
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(Bun.which("setsid") === null)(
    "compact synchronous wrapper preserves an already-group-leader shell and nonzero status",
    async () => {
      const binDir = mkdtempSync(join(tmpdir(), "opengeni-shell-leader-"));
      const markerPath = `/tmp/opengeni-turn-shell/test-${crypto.randomUUID()}`;
      try {
        for (const executable of ["mkdir", "rm", "ps", "tr"]) {
          symlinkSync(Bun.which(executable)!, join(binDir, executable));
        }
        const command = cancellableSynchronousShellCommand(
          'test "$$" = "$(ps -o pgid= -p "$$" | tr -d \'[:space:]\')" && printf isolated && exit 23',
          markerPath,
        );
        const child = Bun.spawn([Bun.which("setsid")!, "/bin/sh", "-c", command], {
          env: { ...process.env, PATH: binDir },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect(exitCode, stderr).toBe(23);
        expect(stdout).toBe("isolated");
        expect(existsSync(markerPath)).toBe(false);
      } finally {
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(!existsSync("/proc/self/stat") || Bun.which("setsid") === null)(
    "uses Linux procfs when a minimal sandbox image omits ps",
    async () => {
      const markerPath = `/tmp/opengeni-turn-shell/test-${crypto.randomUUID()}`;
      const command = cancellableShellCommand("printf isolated", markerPath);
      const binDir = mkdtempSync(join(tmpdir(), "opengeni-procless-"));
      try {
        for (const executable of ["mkdir", "rm", "setsid"]) {
          const resolved = Bun.which(executable);
          expect(resolved).not.toBeNull();
          symlinkSync(resolved!, join(binDir, executable));
        }
        const child = Bun.spawn(["/bin/sh", "-c", command], {
          env: { ...process.env, PATH: binDir },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect(exitCode, stderr).toBe(0);
        expect(stdout).toBe("isolated");
        expect(command).toContain("/proc/$__opengeni_lookup_pid/stat");
        expect(existsSync(markerPath)).toBe(false);
      } finally {
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  test("preserves explicit non-TTY execution and escalates without injecting Ctrl-C", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    let processAlive = true;
    let execInput: Record<string, unknown> | null = null;
    const signals: string[] = [];
    const writes: string[] = [];

    const exec = functionTool("exec_command", async (_context, rawInput) => {
      const input = JSON.parse(rawInput) as Record<string, unknown>;
      const cmd = String(input.cmd);
      if (cmd.includes("command cat '/tmp/opengeni-turn-shell/")) {
        return exited(0, "4200 4200\n");
      }
      if (cmd.includes("command kill -TERM")) {
        signals.push("TERM");
        return exited(0);
      }
      if (cmd.includes("command kill -KILL")) {
        signals.push("KILL");
        processAlive = false;
        return exited(0);
      }
      if (cmd.includes("command kill -0")) {
        return exited(processAlive ? 75 : 0);
      }
      execInput = input;
      return running(7, "started\n");
    });
    const write = functionTool("write_stdin", async (_context, rawInput) => {
      const input = JSON.parse(rawInput) as { chars?: string };
      writes.push(input.chars ?? "");
      return processAlive ? running(7) : exited(137);
    });
    const wrapped = controller.wrapTools([exec, write], {
      hasRetainedProcess: (id: number) => id === 7,
      canAdoptRetainedProcessAsBackgroundCommand: () => false,
    }) as Array<Extract<Tool<unknown>, { type: "function" }>>;

    const output = await wrapped[0]!.invoke(
      runContext,
      JSON.stringify({ cmd: "sleep 60", tty: false, background: true, yield_time_ms: 0 }),
    );
    expect(output).toContain("Process running with session ID 7");
    expect(execInput?.tty).toBe(false);
    expect(execInput?.yield_time_ms).toBe(0);
    expect(String(execInput?.cmd)).toContain("sleep 60");
    expect(String(execInput?.cmd)).toContain("/tmp/opengeni-turn-shell/");

    abort.abort(new Error("steered"));
    await controller.waitForQuiescence();

    expect(writes).not.toContain("\u0003");
    expect(signals).toEqual(["TERM", "KILL"]);
    expect(processAlive).toBe(false);
  });

  test("preserves explicit PTY execution and uses Ctrl-C before process-group escalation", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    let processAlive = true;
    let execInput: Record<string, unknown> | null = null;
    const signals: string[] = [];
    const writes: string[] = [];

    const exec = functionTool("exec_command", async (_context, rawInput) => {
      const input = JSON.parse(rawInput) as Record<string, unknown>;
      const cmd = String(input.cmd);
      if (cmd.includes("command cat '/tmp/opengeni-turn-shell/")) {
        return exited(0, "4300 4300\n");
      }
      if (cmd.includes("command kill -TERM")) {
        signals.push("TERM");
        return exited(0);
      }
      if (cmd.includes("command kill -KILL")) {
        signals.push("KILL");
        processAlive = false;
        return exited(0);
      }
      if (cmd.includes("command kill -0")) {
        return exited(processAlive ? 75 : 0);
      }
      execInput = input;
      return running(8, "started\n");
    });
    const write = functionTool("write_stdin", async (_context, rawInput) => {
      const input = JSON.parse(rawInput) as { chars?: string };
      const chars = input.chars ?? "";
      writes.push(chars);
      if (chars === "\u0003") processAlive = false;
      return processAlive ? running(8) : exited(130);
    });
    const wrapped = controller.wrapTools([exec, write]) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    const output = await wrapped[0]!.invoke(
      runContext,
      JSON.stringify({ cmd: "sleep 60", tty: true, yield_time_ms: 0 }),
    );
    expect(output).toContain("Process running with session ID 8");
    expect(execInput?.tty).toBe(true);
    expect(execInput?.yield_time_ms).toBe(0);

    abort.abort(new Error("steered"));
    await controller.waitForQuiescence();

    expect(writes[0]).toBe("\u0003");
    expect(signals).toEqual([]);
    expect(processAlive).toBe(false);
  });

  test("model-facing stdin uses retained-process mutation routing, never control or generic write", async () => {
    const controller = createTurnToolCancellationController();
    let rawWrites = 0;
    const mutations: Array<Record<string, unknown>> = [];
    let controls = 0;
    const exec = functionTool("exec_command", async () => running(31));
    const write = functionTool("write_stdin", async () => {
      rawWrites += 1;
      return exited(0);
    });
    const session = {
      hasRetainedProcess: (sessionId: number) => sessionId === 31,
      writeStdinForProcessMutation: async (args: Record<string, unknown>) => {
        mutations.push(args);
        return exited(0, "done");
      },
      writeStdinForProcessControl: async () => {
        controls += 1;
        return exited(0);
      },
    };
    const [wrappedExec, wrappedWrite] = controller.wrapTools([exec, write], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    await wrappedExec!.invoke(runContext, JSON.stringify({ cmd: "sleep 60", yield_time_ms: 0 }));
    expect(
      await wrappedWrite!.invoke(
        runContext,
        JSON.stringify({
          session_id: 31,
          chars: "hello",
          yield_time_ms: 30_000,
          max_output_tokens: 256,
        }),
      ),
    ).toContain("done");

    expect(mutations).toEqual([
      { sessionId: 31, chars: "hello", yieldTimeMs: 250, maxOutputTokens: 256 },
    ]);
    expect(controls).toBe(0);
    expect(rawWrites).toBe(0);
  });

  test("Steer leaves a durably adopted retained process under session ownership", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    let processAlive = true;
    let rawExecs = 0;
    let mutations = 0;
    const controlWrites: Array<Record<string, unknown>> = [];
    const helperCommands: string[] = [];
    const settlementOrder: string[] = [];
    const exec = functionTool("exec_command", async () => {
      rawExecs += 1;
      return running(32);
    });
    const session = {
      hasRetainedProcess: (sessionId: number) => sessionId === 32,
      adoptRetainedProcessAsBackgroundCommand: async () => {},
      writeStdinForProcessMutation: async () => {
        mutations += 1;
        return running(32);
      },
      writeStdinForProcessControl: async (args: Record<string, unknown>) => {
        controlWrites.push(args);
        settlementOrder.push("provider-control");
        return processAlive ? running(32) : exited(137);
      },
      execCommandForProcessControl: async (
        sessionId: number,
        args: { cmd: string; yieldTimeMs?: number; maxOutputTokens?: number },
      ) => {
        expect(sessionId).toBe(32);
        expect(args.yieldTimeMs).toBe(1_000);
        expect(args.maxOutputTokens).toBe(128);
        expect("yield_time_ms" in args).toBe(false);
        helperCommands.push(args.cmd);
        if (args.cmd.includes("command cat '/tmp/opengeni-turn-shell/")) {
          return exited(0, "5200 5200\n");
        }
        if (args.cmd.includes("command kill -KILL")) {
          settlementOrder.push("group-kill");
          processAlive = false;
          return exited(0);
        }
        if (args.cmd.includes("command kill -0")) {
          settlementOrder.push(processAlive ? "group-live" : "group-absent");
          return exited(processAlive ? 75 : 0);
        }
        return exited(0);
      },
    };
    const [wrappedExec] = controller.wrapTools([exec], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    await wrappedExec!.invoke(runContext, JSON.stringify({ cmd: "sleep 60", yield_time_ms: 0 }));
    abort.abort(new Error("steered"));
    await controller.waitForQuiescence();

    expect(rawExecs).toBe(1);
    expect(mutations).toBe(0);
    expect(controlWrites).toHaveLength(0);
    expect(helperCommands).toHaveLength(0);
    expect(settlementOrder).toHaveLength(0);
    expect(processAlive).toBe(true);
  });

  test("Steer quiesces immediately without waiting on an adopted retained process", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    let retained = true;
    let helperCalls = 0;
    let settlementCalls = 0;
    const providerLatencyMs = 60;
    const exec = functionTool("exec_command", async () => running(320));
    const session = {
      hasRetainedProcess: (sessionId: number) => sessionId === 320 && retained,
      adoptRetainedProcessAsBackgroundCommand: async () => {},
      execCommandForProcessControl: async () => {
        helperCalls += 1;
        await Bun.sleep(providerLatencyMs);
        return exited(0);
      },
      writeStdinForProcessControl: async () => {
        settlementCalls += 1;
        await Bun.sleep(providerLatencyMs);
        retained = false;
        return exited(137);
      },
    };
    const [wrappedExec] = controller.wrapTools([exec], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    await wrappedExec!.invoke(runContext, JSON.stringify({ cmd: "sleep 60", yield_time_ms: 0 }));
    const startedAt = performance.now();
    abort.abort(new Error("steered"));
    await controller.waitForQuiescence();

    expect(helperCalls).toBe(0);
    expect(settlementCalls).toBe(0);
    expect(retained).toBe(true);
    expect(performance.now() - startedAt).toBeLessThan(providerLatencyMs);
  });

  test("Steer never runs process-group retries for an adopted retained process", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    let retained = true;
    const helperCommands: string[] = [];
    const exec = functionTool("exec_command", async () => running(321));
    const session = {
      hasRetainedProcess: (sessionId: number) => sessionId === 321 && retained,
      adoptRetainedProcessAsBackgroundCommand: async () => {},
      execCommandForProcessControl: async (_sessionId: number, args: { cmd: string }) => {
        helperCommands.push(args.cmd);
        return exited(helperCommands.length === 1 ? 76 : helperCommands.length === 2 ? 75 : 0);
      },
      writeStdinForProcessControl: async () => {
        retained = false;
        return exited(137);
      },
    };
    const [wrappedExec] = controller.wrapTools([exec], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    await wrappedExec!.invoke(runContext, JSON.stringify({ cmd: "sleep 60", yield_time_ms: 0 }));
    abort.abort(new Error("steered"));
    await controller.waitForQuiescence();

    expect(helperCommands).toHaveLength(0);
    expect(retained).toBe(true);
  });

  test("preserves the original command when an ambiguous launch is adopted by a later read", async () => {
    const controller = createTurnToolCancellationController();
    const command = "printf 'two  spaces\\n'\nbun run render --composition Intro";
    const adopted: Array<string | undefined> = [];
    const exec = functionTool("exec_command", async () => {
      throw new RoutingMutationOutcomeUnknownError("execCommand", "promotion transaction lost", {
        retainedProcess: {
          id: "77777777-7777-4777-8777-777777777777",
          providerSessionId: 34,
        },
      });
    });
    const session = {
      hasRetainedProcess: (id: number) => id === 34,
      writeStdinForProcessMutation: async () => running(34),
      adoptRetainedProcessAsBackgroundCommand: async (_id: number, text?: string) => {
        adopted.push(text);
      },
    };
    const [wrappedExec, wrappedWrite] = controller.wrapTools(
      [exec, functionTool("write_stdin", async () => running(34))],
      session,
    ) as Array<Extract<Tool<unknown>, { type: "function" }>>;
    const result = await wrappedExec!.invoke(
      runContext,
      JSON.stringify({ cmd: command, yield_time_ms: 0 }),
    );
    expect(result).toContain("outcome unknown");
    expect(result).toContain("session_id 34");
    await wrappedWrite!.invoke(
      runContext,
      JSON.stringify({ session_id: 34, chars: "", yield_time_ms: 0 }),
    );
    expect(adopted).toEqual([command]);
  });

  test("registers a durably promoted process even when stale authority rejects the exec output", async () => {
    const controller = createTurnToolCancellationController();
    let processAlive = true;
    let retained = true;
    let providerCalls = 0;
    let controlPolls = 0;
    const exec = functionTool("exec_command", async () => {
      providerCalls += 1;
      throw new RoutingMutationOutcomeUnknownError(
        "execCommand",
        "durable promotion succeeded but output was rejected",
        {
          retainedProcess: {
            id: "77777777-7777-4777-8777-777777777777",
            providerSessionId: 34,
          },
        },
      );
    });
    const session = {
      hasRetainedProcess: (sessionId: number) => sessionId === 34 && retained,
      writeStdinForProcessControl: async () => {
        controlPolls += 1;
        retained = false;
        return exited(143);
      },
      execCommandForProcessControl: async (sessionId: number, args: { cmd: string }) => {
        expect(sessionId).toBe(34);
        if (args.cmd.includes("command cat '/tmp/opengeni-turn-shell/")) {
          return exited(0, "6200 6200\n");
        }
        if (args.cmd.includes("command kill -TERM")) {
          processAlive = false;
          return exited(0);
        }
        if (args.cmd.includes("command kill -0")) return exited(processAlive ? 75 : 0);
        return exited(0);
      },
    };
    const [wrappedExec] = controller.wrapTools([exec], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    expect(
      await wrappedExec!.invoke(runContext, JSON.stringify({ cmd: "sleep 60", yield_time_ms: 0 })),
    ).toContain("outcome unknown");
    controller.cancel(new Error("turn finalized"));
    await controller.waitForQuiescence();

    expect(providerCalls).toBe(1);
    expect(controlPolls).toBe(1);
    expect(retained).toBe(false);
  });

  test("retries ambiguous process promotion on the exact route before finalization drains it", async () => {
    const controller = createTurnToolCancellationController();
    let providerCalls = 0;
    let promotions = 0;
    let controlPolls = 0;
    let processAlive = true;
    const retainedIds: string[] = [];
    const backend = {
      supportsPty: () => true,
      execCommand: async (args: unknown) => {
        const cmd =
          args && typeof args === "object" && typeof (args as { cmd?: unknown }).cmd === "string"
            ? ((args as { cmd: string }).cmd ?? "")
            : "";
        if (cmd.includes("command cat '/tmp/opengeni-turn-shell/")) {
          return exited(0, "6200 6200\n");
        }
        if (cmd.includes("command kill -TERM")) {
          processAlive = false;
          return exited(0);
        }
        if (cmd.includes("command kill -0")) {
          return exited(processAlive ? 75 : 0);
        }
        providerCalls += 1;
        return running(34, "started");
      },
      writeStdin: async () => {
        controlPolls += 1;
        processAlive = false;
        return exited(143);
      },
    };
    const session = new RoutingSandboxSession({
      defaultResolved: {
        session: backend,
        sandboxId: null,
        kind: "modal",
        activeEpoch: 0,
      },
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({
        session: backend,
        sandboxId: null,
        kind: "modal",
      }),
      beforeMutation: async () => "parent",
      afterMutation: async ({ retainedProcess }) => {
        promotions += 1;
        retainedIds.push(retainedProcess!.id);
        if (promotions === 1) throw new Error("promotion transaction lost");
      },
    });
    const exec = functionTool("exec_command", async (_runContext, input) => {
      return await session.execCommand(JSON.parse(input) as Record<string, unknown>);
    });
    const [wrappedExec] = controller.wrapTools([exec], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    const result = await wrappedExec!
      .invoke(runContext, JSON.stringify({ cmd: "sleep 60", yield_time_ms: 0 }))
      .catch((caught) => caught);
    expect(result).toContain("outcome unknown");
    expect(result).toContain("session_id 34");

    controller.cancel(new Error("turn finalized"));
    await controller.waitForQuiescence();

    expect(providerCalls).toBe(1);
    expect(promotions).toBe(2);
    expect(new Set(retainedIds).size).toBe(1);
    expect(controlPolls).toBe(1);
    expect(session.hasRetainedProcess(34)).toBe(false);
  });

  test("resolves a lazy routing backend before choosing its cancellation transport", async () => {
    const controller = createTurnToolCancellationController();
    let resolves = 0;
    let backgroundAdoptions = 0;
    let wrappedInput: Record<string, unknown> | null = null;
    const backend = {
      supportsPty: () => true,
      execCommand: async () => running(41, "started"),
      writeStdin: async () => "write_stdin failed: session not found: 41",
    };
    const session = new RoutingSandboxSession({
      defaultResolved: {
        session: { state: { manifest: {} }, supportsPty: () => false },
        sandboxId: null,
        kind: "unprovisioned",
      },
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => {
        resolves += 1;
        return { session: backend, sandboxId: null, kind: "modal" };
      },
      adoptProcessAsBackgroundCommand: async () => {
        backgroundAdoptions += 1;
      },
    });
    const exec = functionTool("exec_command", async (_runContext, input) => {
      wrappedInput = JSON.parse(input) as Record<string, unknown>;
      return await session.execCommand({
        cmd: wrappedInput.cmd,
        tty: wrappedInput.tty,
        yieldTimeMs: wrappedInput.yield_time_ms,
      });
    });
    const write = functionTool("write_stdin", async (_runContext, input) => {
      const parsed = JSON.parse(input) as { session_id: number };
      return await session.writeStdin({ sessionId: parsed.session_id });
    });
    const [wrappedExec, wrappedWrite] = controller.wrapTools([exec, write], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    expect(
      await wrappedExec!.invoke(
        runContext,
        JSON.stringify({ cmd: "sleep 60", tty: false, background: true, yield_time_ms: 0 }),
      ),
    ).toContain("Process running with session ID 41");
    expect(resolves).toBe(1);
    expect(backgroundAdoptions).toBe(1);
    expect(wrappedInput?.yield_time_ms).toBe(0);
    expect(String(wrappedInput?.cmd)).toContain("/tmp/opengeni-turn-shell/");

    await wrappedWrite!.invoke(runContext, JSON.stringify({ session_id: 41, chars: "" }));
    controller.cancel(new Error("turn finalized"));
    await controller.waitForQuiescence();
  });

  test("does not start a command after cancellation wins transport resolution", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    let releaseTransport!: () => void;
    const transport = new Promise<void>((resolve) => {
      releaseTransport = resolve;
    });
    let execCalls = 0;
    const exec = functionTool("exec_command", async () => {
      execCalls += 1;
      return exited(0);
    });
    const [wrappedExec] = controller.wrapTools([exec], {
      commandCancellationTransport: async () => {
        await transport;
        return "shell_session";
      },
    }) as Array<Extract<Tool<unknown>, { type: "function" }>>;

    const invocation = wrappedExec!
      .invoke(runContext, JSON.stringify({ cmd: "printf late" }))
      .catch((error) => error);
    await Promise.resolve();
    abort.abort(new Error("steered while resolving"));
    releaseTransport();
    await controller.waitForQuiescence();

    expect(await invocation).toBeInstanceOf(Error);
    expect(execCalls).toBe(0);
  });

  test("lifecycle command finalization drains an exact process whose promotion was ambiguous", async () => {
    const controller = createTurnToolCancellationController();
    let providerMutationCalls = 0;
    let promotions = 0;
    let controlPolls = 0;
    const retainedIds: string[] = [];
    const backend = {
      supportsPty: () => true,
      execCommand: async (args: unknown) => {
        const cmd =
          args && typeof args === "object" && typeof (args as { cmd?: unknown }).cmd === "string"
            ? ((args as { cmd: string }).cmd ?? "")
            : "";
        if (!cmd.includes("sleep 60")) return exited(0, "6200 6200\n");
        providerMutationCalls += 1;
        return running(35, "started");
      },
      writeStdin: async () => {
        controlPolls += 1;
        return exited(143);
      },
    };
    const session = new RoutingSandboxSession({
      defaultResolved: {
        session: backend,
        sandboxId: null,
        kind: "modal",
        activeEpoch: 0,
      },
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({
        session: backend,
        sandboxId: null,
        kind: "modal",
      }),
      beforeMutation: async () => "parent",
      afterMutation: async ({ retainedProcess }) => {
        promotions += 1;
        retainedIds.push(retainedProcess!.id);
        if (promotions === 1) throw new Error("promotion transaction lost");
      },
    });

    const error = await controller
      .runSandboxCommandStructured(session, { cmd: "sleep 60", yieldTimeMs: 100 })
      .catch((caught) => caught);
    expect(error).toBeInstanceOf(RoutingMutationOutcomeUnknownError);
    expect((error as RoutingMutationOutcomeUnknownError).retainedProcess).toEqual({
      id: expect.any(String),
      providerSessionId: 35,
    });

    controller.cancel(new Error("lifecycle request finalized"));
    await controller.waitForQuiescence();

    expect(providerMutationCalls).toBe(1);
    expect(promotions).toBe(2);
    expect(new Set(retainedIds).size).toBe(1);
    expect(controlPolls).toBe(1);
    expect(session.hasRetainedProcess(35)).toBe(false);
  });

  test("a retained write that stays running remains session-owned across Steer", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    let rawWrites = 0;
    let controlAttempts = 0;
    const write = functionTool("write_stdin", async () => {
      rawWrites += 1;
      return running(33);
    });
    const session = {
      hasRetainedProcess: (sessionId: number) => sessionId === 33,
      writeStdinForProcessMutation: async () => running(33),
      writeStdinForProcessControl: async () => {
        controlAttempts += 1;
        return "write_stdin failed: session not found: 33";
      },
    };
    const [wrappedWrite] = controller.wrapTools([write], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    await wrappedWrite!.invoke(
      runContext,
      JSON.stringify({ session_id: 33, chars: "input", yield_time_ms: 0 }),
    );
    abort.abort(new Error("steered"));
    await controller.waitForQuiescence();
    expect(controlAttempts).toBe(0);
    expect(rawWrites).toBe(0);
  });

  test("abort cancels an exec invocation that has not yielded its provider session yet", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    let rejectExec!: (error: Error) => void;
    let execStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      execStarted = resolve;
    });
    const delayedOutput = new Promise<string>((_resolve, reject) => {
      rejectExec = reject;
    });
    let firstExec = true;
    const cancellationCommands: string[] = [];
    const exec = functionTool("exec_command", async (_context, rawInput) => {
      const cmd = String((JSON.parse(rawInput) as { cmd?: unknown }).cmd);
      if (firstExec) {
        firstExec = false;
        execStarted();
        return await delayedOutput;
      }
      cancellationCommands.push(cmd);
      return exited(0);
    });
    const write = functionTool("write_stdin", async () => exited(130));
    let providerCancellations = 0;
    const wrapped = controller.wrapTools([exec, write], {
      supportsPty: () => true,
      cancelPendingExecCommand: async () => {
        providerCancellations += 1;
        rejectExec(new Error("Modal command-router transport closed"));
      },
    }) as Array<Extract<Tool<unknown>, { type: "function" }>>;

    const invocation = wrapped[0]!
      .invoke(runContext, JSON.stringify({ cmd: "sleep 60", yield_time_ms: 0 }))
      .catch((error) => error);
    await started;
    abort.abort(new Error("steered"));
    await controller.waitForQuiescence();

    expect(await invocation).toBeInstanceOf(Error);
    expect(providerCancellations).toBe(1);
    expect(cancellationCommands).toHaveLength(1);
    expect(cancellationCommands[0]).toContain(".cancelled");
    expect(cancellationCommands[0]).toContain("command kill -TERM");
    expect(cancellationCommands[0]).toContain("command kill -KILL");
  });

  test("a terminal no-session receipt after cancellation rejects only after pending-start cleanup", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    const output = synchronousNativeOutputFixture();
    const originalCommand = "printf 'synchronous write complete\\n'";
    let releaseStart!: (output: string) => void;
    let releaseCleanup!: (output: string) => void;
    let markStarted!: () => void;
    let markCleanupStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const cleanupStarted = new Promise<void>((resolve) => {
      markCleanupStarted = resolve;
    });
    const pendingStart = new Promise<string>((resolve) => {
      releaseStart = resolve;
    });
    const pendingCleanup = new Promise<string>((resolve) => {
      releaseCleanup = resolve;
    });
    const starts: string[] = [];
    const cleanupCommands: string[] = [];
    const session = {
      getSynchronousCommandOutput: output.getSynchronousCommandOutput,
      supportsPty: () => true,
      execCommand: async (args: { cmd: string }) => {
        if (args.cmd.includes(originalCommand)) {
          starts.push(args.cmd);
          markStarted();
          return output.record(await pendingStart, "synchronous write complete", "", 0);
        }
        cleanupCommands.push(args.cmd);
        markCleanupStarted();
        return await pendingCleanup;
      },
    };

    const operation = controller.runSandboxCommandSynchronous(session, {
      cmd: originalCommand,
    });
    await started;
    abort.abort(new Error("steered during pending synchronous start"));
    await cleanupStarted;
    releaseStart(exited(0, "synchronous write complete"));
    const outcome = await operation.then(
      (value) => ({ kind: "fulfilled" as const, value }),
      (error: unknown) => ({ kind: "rejected" as const, error }),
    );
    const quiescence = controller.waitForQuiescence();
    expect(await pendingAfterMicrotasks(quiescence)).toBe(true);
    releaseCleanup(exited(0));
    await quiescence;

    expect(outcome.kind).toBe("rejected");
    if (outcome.kind === "rejected")
      expect(outcome.error).toMatchObject({
        name: "TurnSandboxCommandCancelledError",
        message: "steered during pending synchronous start",
      });
    expect(starts).toHaveLength(1);
    expect(cleanupCommands).toHaveLength(1);
    expect(cleanupCommands[0]).toContain(".cancelled");
    expect(cleanupCommands[0]).toContain("command kill -TERM");
  });

  test.each([0, 7])(
    "uncancelled synchronous commands preserve terminal no-session exit %s",
    async (exitCode) => {
      const controller = createTurnToolCancellationController();
      const output = synchronousNativeOutputFixture();
      let starts = 0;
      const result = await controller.runSandboxCommandSynchronous(
        {
          getSynchronousCommandOutput: output.getSynchronousCommandOutput,
          supportsPty: () => true,
          execCommand: async () => {
            starts++;
            return output.record(
              exited(exitCode, "combined presentation"),
              "terminal output",
              "terminal diagnostic",
              exitCode,
            );
          },
        },
        { cmd: "printf terminal" },
      );

      expect(result).toMatchObject({
        stdout: "terminal output",
        stderr: "terminal diagnostic",
        exitCode,
      });
      expect(starts).toBe(1);
      controller.cancel();
      await controller.waitForQuiescence();
    },
  );

  test.each([0, 7])(
    "synchronous remote-operation commands observe their exact numeric handle through exit %s",
    async (exitCode) => {
      const controller = createTurnToolCancellationController();
      const output = synchronousNativeOutputFixture();
      let starts = 0;
      const reads: number[] = [];
      let readCount = 0;
      const session = {
        getSynchronousCommandOutput: output.getSynchronousCommandOutput,
        commandCancellationTransport: async () => "remote_operation" as const,
        cancelExecCommand: async () => true,
        exec: async () => {
          starts++;
          return output.record(
            running(219, "presentation prefix"),
            "started\n",
            "start warning\n",
            null,
            219,
          );
        },
        writeStdin: async () => {
          throw new Error("must use the exact process-control read");
        },
        writeStdinForProcessControl: async ({ sessionId }: { sessionId: number }) => {
          reads.push(sessionId);
          return readCount++ === 0
            ? output.record(
                running(sessionId, "presentation middle"),
                "middle\n",
                "middle warning\n",
                null,
                sessionId,
              )
            : output.record(
                exited(exitCode, "presentation tail"),
                "finished\n",
                "final warning\n",
                exitCode,
              );
        },
      };

      const result = await controller.runSandboxCommandSynchronous(session, { cmd: "write once" });
      await controller.waitForQuiescence();

      expect(result).toMatchObject({
        stdout: "started\nmiddle\nfinished\n",
        stderr: "start warning\nmiddle warning\nfinal warning\n",
        exitCode,
      });
      expect(starts).toBe(1);
      expect(reads).toEqual([219, 219]);
    },
  );

  test("remote numeric-handle cancellation waits for its exact terminal read", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    const output = synchronousNativeOutputFixture();
    let markReadStarted!: () => void;
    let releaseRead!: (result: string) => void;
    let markCancelRequested!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve;
    });
    const cancelRequested = new Promise<void>((resolve) => {
      markCancelRequested = resolve;
    });
    const pendingRead = new Promise<string>((resolve) => {
      releaseRead = resolve;
    });
    let starts = 0;
    let cancellations = 0;
    const readHandles: number[] = [];
    const session = {
      getSynchronousCommandOutput: output.getSynchronousCommandOutput,
      commandCancellationTransport: async () => "remote_operation" as const,
      cancelExecCommand: async () => {
        cancellations++;
        markCancelRequested();
        return true;
      },
      exec: async () => {
        starts++;
        // A remote operation provider mints its op id before it sends anything.
        nextDurableOpId();
        return output.record(
          running(220, "presentation prefix"),
          "initial\n",
          "warning",
          null,
          220,
        );
      },
      writeStdinForProcessControl: async ({ sessionId }: { sessionId: number }) => {
        readHandles.push(sessionId);
        markReadStarted();
        return await pendingRead;
      },
    };

    const operation = controller.runSandboxCommandSynchronous(session, { cmd: "write once" });
    await readStarted;
    abort.abort(new Error("cancel while observing original command"));
    const drain = controller.waitForQuiescence();
    await cancelRequested;
    expect(await pendingAfterMicrotasks(drain)).toBe(true);

    releaseRead(output.record(exited(0, "presentation tail"), "terminal\n", "final warning", 0));
    await expect(operation).rejects.toMatchObject({
      name: "TurnSandboxCommandCancelledError",
      message: "cancel while observing original command",
    });
    await drain;

    expect(starts).toBe(1);
    expect(cancellations).toBe(1);
    expect(readHandles).toEqual([220]);
  });

  test("native pending launch cancellation waits for its retained handoff without numeric helpers", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    let resolveStart!: (value: string) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = new Promise<string>((resolve) => {
      resolveStart = resolve;
    });
    let invocations = 0;
    let retained = true;
    let nativeCancels = 0;
    const exec = functionTool("exec_command", async () => {
      invocations++;
      markPendingCommandSupervised();
      entered();
      return pending;
    });
    const [wrapped] = controller.wrapTools([exec], {
      supportsPty: () => true,
      hasRetainedProcess: () => retained,
      cancelPendingExecCommand: async () => {
        resolveStart(running(411));
      },
      cancelSupervisedCommand: async () => {
        nativeCancels++;
        return true;
      },
      writeStdinForProcessControl: async () => {
        retained = false;
        return exited(137);
      },
      execCommandForProcessControl: async () => {
        throw new Error("numeric helper forbidden");
      },
    }) as Array<Extract<Tool<unknown>, { type: "function" }>>;
    const invocation = wrapped!
      .invoke(runContext, JSON.stringify({ cmd: "sleep 60", tty: false, yield_time_ms: 0 }))
      .catch((error) => error);
    await started;
    abort.abort(new Error("stopped"));
    await controller.waitForQuiescence();
    await invocation;
    expect(invocations).toBe(1);
    expect(nativeCancels).toBe(1);
    expect(retained).toBe(false);
  });

  test("abort joins cleanup start cancellation before retrying a proven non-dispatch", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    let rejectOriginal!: (error: Error) => void;
    let rejectCleanup!: (error: Error) => void;
    let execStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      execStarted = resolve;
    });
    const original = new Promise<string>((_resolve, reject) => {
      rejectOriginal = reject;
    });
    const cleanup = new Promise<string>((_resolve, reject) => {
      rejectCleanup = reject;
    });
    let releaseCleanupCancellation!: () => void;
    const cleanupCancellation = new Promise<void>((resolve) => {
      releaseCleanupCancellation = resolve;
    });
    let markCleanupCancellationStarted!: () => void;
    const cleanupCancellationStarted = new Promise<void>((resolve) => {
      markCleanupCancellationStarted = resolve;
    });
    const cancellationCommands: string[] = [];
    let execCalls = 0;
    const exec = functionTool("exec_command", async (_context, rawInput) => {
      execCalls += 1;
      const cmd = String((JSON.parse(rawInput) as { cmd?: unknown }).cmd);
      if (execCalls === 1) {
        execStarted();
        return await original;
      }
      cancellationCommands.push(cmd);
      if (execCalls === 2) return await cleanup;
      return exited(0);
    });
    const write = functionTool("write_stdin", async () => exited(130));
    let providerCancellations = 0;
    const wrapped = controller.wrapTools([exec, write], {
      supportsPty: () => true,
      cancelPendingExecCommand: async () => {
        providerCancellations += 1;
        if (providerCancellations === 1) {
          rejectOriginal(new Error("original Modal command-router transport closed"));
        } else if (providerCancellations === 2) {
          rejectCleanup(
            new ModalCommandStartNotDispatchedError(new Error("cleanup Start was never sent")),
          );
          markCleanupCancellationStarted();
          await cleanupCancellation;
        }
      },
    }) as Array<Extract<Tool<unknown>, { type: "function" }>>;

    const invocation = wrapped[0]!
      .invoke(runContext, JSON.stringify({ cmd: "sleep 60", yield_time_ms: 0 }))
      .catch((error) => error);
    await started;
    abort.abort(new Error("steered"));
    const quiescence = controller.waitForQuiescence();
    await cleanupCancellationStarted;
    expect(await pendingAfterMicrotasks(quiescence)).toBe(true);
    releaseCleanupCancellation();
    await quiescence;

    expect(await invocation).toBeInstanceOf(Error);
    expect(providerCancellations).toBe(2);
    expect(cancellationCommands).toHaveLength(2);
    expect(cancellationCommands[0]).toContain(".cancelled");
    expect(cancellationCommands[1]).toContain(".cancelled");
  });

  test("matching lost-session banners unregister ordinary and cancellation-finalizer PTYs", async () => {
    const ordinaryController = createTurnToolCancellationController();
    let ordinaryWrites = 0;
    const ordinaryExec = functionTool("exec_command", async () => running(17));
    const ordinaryWrite = functionTool("write_stdin", async () => {
      ordinaryWrites += 1;
      return "write_stdin failed: session not found: 17";
    });
    const ordinaryTools = ordinaryController.wrapTools([ordinaryExec, ordinaryWrite]) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;
    await ordinaryTools[0]!.invoke(
      runContext,
      JSON.stringify({ cmd: "sleep 60", yield_time_ms: 0 }),
    );
    await ordinaryTools[1]!.invoke(runContext, JSON.stringify({ session_id: 17, chars: "" }));
    ordinaryController.cancel(new Error("steered"));
    await ordinaryController.waitForQuiescence();
    expect(ordinaryWrites).toBe(1);

    const finalizerAbort = new AbortController();
    const finalizerController = createTurnToolCancellationController(finalizerAbort.signal);
    let finalizerWrites = 0;
    const finalizerExec = functionTool("exec_command", async (_context, rawInput) => {
      const cmd = String((JSON.parse(rawInput) as { cmd?: unknown }).cmd);
      if (cmd.includes("command cat '/tmp/opengeni-turn-shell/")) return exited(0);
      return running(18);
    });
    const finalizerWrite = functionTool("write_stdin", async () => {
      finalizerWrites += 1;
      return "write_stdin failed: session not found: 18";
    });
    const [wrappedFinalizerExec] = finalizerController.wrapTools([
      finalizerExec,
      finalizerWrite,
    ]) as Array<Extract<Tool<unknown>, { type: "function" }>>;
    await wrappedFinalizerExec!.invoke(
      runContext,
      JSON.stringify({ cmd: "sleep 60", yield_time_ms: 0 }),
    );
    finalizerAbort.abort(new Error("steered"));
    await finalizerController.waitForQuiescence();
    expect(finalizerWrites).toBe(1);
  });

  test("ID-less, malformed, mismatched, and ambiguous writes cannot open either PTY fence", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    let response: "idless" | "malformed" | "mismatched" | "ambiguous" | "matching" = "idless";
    let writes = 0;
    const exec = functionTool("exec_command", async (_context, rawInput) => {
      const cmd = String((JSON.parse(rawInput) as { cmd?: unknown }).cmd);
      if (cmd.includes("command cat '/tmp/opengeni-turn-shell/")) return exited(0);
      return running(19);
    });
    const write = functionTool("write_stdin", async () => {
      writes += 1;
      if (response === "idless") return "write_stdin failed: session not found";
      if (response === "malformed") return "write_stdin failed: session not found: unknown";
      if (response === "mismatched") return "write_stdin failed: session not found: 91";
      if (response === "ambiguous") throw new Error("provider temporarily unavailable");
      return "write_stdin failed: session not found: 19";
    });
    const [wrappedExec, wrappedWrite] = controller.wrapTools([exec, write]) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;
    await wrappedExec!.invoke(runContext, JSON.stringify({ cmd: "sleep 60", yield_time_ms: 0 }));
    expect(
      await wrappedWrite!.invoke(runContext, JSON.stringify({ session_id: 19, chars: "" })),
    ).toBe("write_stdin failed: session not found");
    // The ordinary model-facing write must retain the tracker on an ID-less
    // response. Cancellation's rawWrite sees the same response and must also
    // keep the physical fence closed.
    abort.abort(new Error("steered"));
    const quiescence = controller.waitForQuiescence();
    await Bun.sleep(125);
    expect(await pendingAfterMicrotasks(quiescence)).toBe(true);
    response = "malformed";
    await Bun.sleep(125);
    expect(await pendingAfterMicrotasks(quiescence)).toBe(true);
    response = "mismatched";
    await Bun.sleep(125);
    expect(await pendingAfterMicrotasks(quiescence)).toBe(true);
    response = "ambiguous";
    await Bun.sleep(125);
    expect(await pendingAfterMicrotasks(quiescence)).toBe(true);
    response = "matching";
    await quiescence;
    expect(writes).toBeGreaterThanOrEqual(5);
  });

  test("cancels a connected-machine op by its durable tool-call id before waiting for output", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    let finishExec!: (output: string) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const output = new Promise<string>((resolve) => {
      finishExec = resolve;
    });
    const cancelledOpIds: string[] = [];
    let terminalObserved = false;
    const session = {
      supportsPty: () => false,
      cancelExecCommand: async (opId: string) => {
        cancelledOpIds.push(opId);
        terminalObserved = true;
        finishExec(exited(130, "cancelled"));
        return true;
      },
      observeExecCommand: async () =>
        terminalObserved
          ? { status: "completed" as const, result: exited(130, "cancelled") }
          : { status: "running" as const },
    };
    const exec = functionTool("exec_command", async () => {
      markStarted();
      return await output;
    });
    const [wrapped] = controller.wrapTools([exec], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    const invocation = wrapped!.invoke(
      runContext,
      JSON.stringify({ cmd: "sleep 60", yield_time_ms: 0 }),
      {
        toolCall: {
          type: "function_call",
          callId: "call.machine/1",
          name: "exec_command",
          arguments: "{}",
        },
      },
    );
    await started;
    abort.abort(new Error("steered"));
    await controller.waitForQuiescence();
    await expect(invocation).rejects.toThrow("steered");

    expect(cancelledOpIds).toEqual(["call_2e_machine_2f_1:0"]);
  });

  test("Steer joins a pending connected-machine adoption until durable commit without cancelling it", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    let finishExec!: (output: string) => void;
    let markTransferred!: () => void;
    const transferred = new Promise<void>((resolve) => {
      markTransferred = resolve;
    });
    const output = new Promise<string>((resolve) => {
      finishExec = resolve;
    });
    const cancelledOpIds: string[] = [];
    const session = {
      supportsPty: () => false,
      cancelExecCommand: async (opId: string) => {
        cancelledOpIds.push(opId);
        return true;
      },
    };
    const exec = functionTool("exec_command", async () => {
      notifyDurableOpOwnershipTransferStarted("call_2e_machine_2f_adopted:0");
      markTransferred();
      const result = await output;
      notifyDurableOpOwnershipTransferred("call_2e_machine_2f_adopted:0");
      return result;
    });
    const [wrapped] = controller.wrapTools([exec], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    const invocation = wrapped!.invoke(
      runContext,
      JSON.stringify({ cmd: "sleep 60", yield_time_ms: 0 }),
      {
        toolCall: {
          type: "function_call",
          callId: "call.machine/adopted",
          name: "exec_command",
          arguments: "{}",
        },
      },
    );
    await transferred;
    abort.abort(new Error("steered after adoption"));
    const drain = controller.waitForQuiescence();
    expect(await pendingAfterMicrotasks(drain)).toBe(true);
    expect(cancelledOpIds).toEqual([]);
    finishExec("Command running in background");
    await invocation;
    await drain;

    expect(cancelledOpIds).toEqual([]);
  });

  test("drains a parallel capability operation and rejects any operation admitted after cancellation", async () => {
    const controller = createTurnToolCancellationController();
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const mutate = functionTool("mutate_workspace", async () => {
      await held;
      return "done";
    });
    const [wrapped] = controller.wrapTools([mutate]) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;

    const first = wrapped!.invoke(runContext, "{}");
    await Promise.resolve();
    controller.cancel(new Error("steered"));
    const quiescence = controller.waitForQuiescence();
    expect(await pendingAfterMicrotasks(quiescence)).toBe(true);
    await expect(wrapped!.invoke(runContext, "{}")).rejects.toThrow("steered");

    finish();
    await first;
    await quiescence;
  });

  test("cancels a lifecycle/setup command through the same physical process fence", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    let processAlive = true;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const signals: string[] = [];
    const session = {
      supportsPty: () => true,
      exec: async (input: { cmd: string; tty?: boolean; yieldTimeMs?: number }) => {
        if (input.cmd.includes(": >")) {
          signals.push("TERM", "KILL");
          processAlive = false;
          return { exitCode: 0, output: "" };
        }
        if (input.cmd.includes("command cat '/tmp/opengeni-turn-shell/")) {
          return { exitCode: 0, output: "4400 4400\n" };
        }
        if (input.cmd.includes("command kill -TERM")) {
          signals.push("TERM");
          return { exitCode: 0, output: "" };
        }
        if (input.cmd.includes("command kill -KILL")) {
          signals.push("KILL");
          processAlive = false;
          return { exitCode: 0, output: "" };
        }
        if (input.cmd.includes("command kill -0")) {
          return { exitCode: processAlive ? 75 : 0, output: "" };
        }
        expect(input.tty).toBe(true);
        expect(input.yieldTimeMs).toBe(250);
        markStarted();
        return { sessionId: 12, output: "started\n" };
      },
      writeStdin: async ({ chars }: { chars?: string }) => {
        if (chars === "\u0003") return running(12);
        return processAlive ? running(12) : exited(137);
      },
    };

    const command = controller.runSandboxCommand(session, {
      cmd: "trap '' INT TERM; sleep 60",
      yieldTimeMs: 120_000,
    });
    await started;
    abort.abort(new Error("steered during setup"));
    await expect(command).rejects.toThrow("steered during setup");
    await controller.waitForQuiescence();

    expect(signals).toEqual(["TERM", "KILL"]);
    expect(processAlive).toBe(false);
  });

  test("a setup command that exits as the turn is paused still settles the fence", async () => {
    // A lifecycle command yields, then the turn is paused while its eager
    // read is in flight and the command finishes on its own. Its wrapper
    // removes the identity marker on exit, so only a provider read can prove
    // the exit. That read is control, not the cancelled eager observation.
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    let processAlive = true;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const reads: Array<{ aborted: boolean }> = [];
    const session = {
      supportsPty: () => true,
      exec: async (input: { cmd: string; tty?: boolean; yieldTimeMs?: number }) => {
        if (input.cmd.includes("command cat '/tmp/opengeni-turn-shell/")) {
          // The EXIT trap already removed the marker.
          return { exitCode: processAlive ? 0 : 1, output: processAlive ? "4600 4600\n" : "" };
        }
        if (input.cmd.includes("command kill")) return { exitCode: 0, output: "" };
        markStarted();
        return { sessionId: 14, output: "installing\n" };
      },
      writeStdin: async ({ signal }: { chars?: string; signal?: AbortSignal }) => {
        reads.push({ aborted: signal?.aborted === true });
        // A conforming provider read stops at once when its signal is aborted.
        signal?.throwIfAborted();
        if (!processAlive) return exited(0, "installed\n");
        return await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => resolve(running(14)), 5_000);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(signal.reason);
            },
            { once: true },
          );
        });
      },
    };

    const command = controller.runSandboxCommand(session, {
      cmd: "install-client",
      yieldTimeMs: 120_000,
    });
    await started;
    await Bun.sleep(5);
    processAlive = false;
    abort.abort(new Error("paused during setup"));
    await expect(command).rejects.toThrow("paused during setup");

    expect(
      await Promise.race([
        controller.waitForQuiescence().then(() => "quiesced"),
        Bun.sleep(1_000).then(() => "stalled"),
      ]),
    ).toBe("quiesced");
    expect(controller.outstandingWriters()).toEqual([]);
    // The proving read was not bound to the cancelled eager observation.
    expect(reads.at(-1)).toEqual({ aborted: false });
  });

  test("preserves explicit non-TTY lifecycle commands and cancels them without Ctrl-C", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    let processAlive = true;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const signals: string[] = [];
    const writes: string[] = [];
    const session = {
      supportsPty: () => true,
      exec: async (input: { cmd: string; tty?: boolean; yieldTimeMs?: number }) => {
        if (input.cmd.includes(": >")) {
          signals.push("TERM", "KILL");
          processAlive = false;
          return { exitCode: 0, output: "" };
        }
        if (input.cmd.includes("command cat '/tmp/opengeni-turn-shell/")) {
          return { exitCode: 0, output: "4500 4500\n" };
        }
        if (input.cmd.includes("command kill -TERM")) {
          signals.push("TERM");
          return { exitCode: 0, output: "" };
        }
        if (input.cmd.includes("command kill -KILL")) {
          signals.push("KILL");
          processAlive = false;
          return { exitCode: 0, output: "" };
        }
        if (input.cmd.includes("command kill -0")) {
          return { exitCode: processAlive ? 75 : 0, output: "" };
        }
        expect(input.tty).toBe(false);
        expect(input.yieldTimeMs).toBe(250);
        markStarted();
        return { sessionId: 13, output: "started\n" };
      },
      writeStdin: async ({ chars }: { chars?: string }) => {
        writes.push(chars ?? "");
        return processAlive ? running(13) : exited(137);
      },
    };

    const command = controller.runSandboxCommand(session, {
      cmd: "trap '' INT TERM; sleep 60",
      tty: false,
      yieldTimeMs: 120_000,
    });
    await started;
    abort.abort(new Error("steered during non-TTY setup"));
    await expect(command).rejects.toThrow("steered during non-TTY setup");
    await controller.waitForQuiescence();

    expect(writes).not.toContain("\u0003");
    expect(signals).toEqual(["TERM", "KILL"]);
    expect(processAlive).toBe(false);
  });

  test("cancels a connected-machine lifecycle command by a durable op id", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    let finish!: (result: unknown) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const result = new Promise<unknown>((resolve) => {
      finish = resolve;
    });
    const cancelledOpIds: string[] = [];
    let terminalObserved = false;
    const session = {
      supportsPty: () => false,
      exec: async () => {
        markStarted();
        return await result;
      },
      cancelExecCommand: async (opId: string) => {
        cancelledOpIds.push(opId);
        terminalObserved = true;
        finish({ exitCode: 130, output: "cancelled" });
        return true;
      },
      observeExecCommand: async () =>
        terminalObserved
          ? { status: "completed" as const, result: { exitCode: 130, output: "cancelled" } }
          : { status: "running" as const },
    };

    const command = controller.runSandboxCommand(session, { cmd: "sleep 60" });
    await started;
    abort.abort(new Error("steered during setup"));
    await controller.waitForQuiescence();
    await expect(command).rejects.toThrow("steered during setup");

    expect(cancelledOpIds).toHaveLength(1);
    expect(cancelledOpIds[0]).toMatch(/^turn_lifecycle_[a-zA-Z0-9_-]+:0$/);
  });

  test("drains the hosted apply_patch editor path before opening the fence", async () => {
    const controller = createTurnToolCancellationController();
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const applyPatch = {
      type: "apply_patch" as const,
      name: "apply_patch",
      needsApproval: async () => false,
      editor: {
        createFile: async () => undefined,
        updateFile: async () => {
          await held;
        },
        deleteFile: async () => undefined,
      },
    } as Extract<Tool<unknown>, { type: "apply_patch" }>;
    const [wrapped] = controller.wrapTools([applyPatch]) as Array<
      Extract<Tool<unknown>, { type: "apply_patch" }>
    >;

    const operation = wrapped!.editor.updateFile({
      type: "update_file",
      path: "/workspace/file.txt",
      diff: "@@\n-old\n+new",
    });
    await Promise.resolve();
    controller.cancel(new Error("steered"));
    const quiescence = controller.waitForQuiescence();
    expect(await pendingAfterMicrotasks(quiescence)).toBe(true);

    finish();
    await operation;
    await quiescence;
  });
});

describe("turn sandbox-tool cancellation against a real local process", () => {
  const sessions: Array<{ close(): Promise<void> }> = [];
  const originalPython = process.env.OPENAI_AGENTS_PYTHON;

  afterEach(async () => {
    await Promise.all(sessions.splice(0).map(async (session) => await session.close()));
    if (originalPython === undefined) delete process.env.OPENAI_AGENTS_PYTHON;
    else process.env.OPENAI_AGENTS_PYTHON = originalPython;
  });

  test("direct synchronous local controller joins fresh and unchanged multi-batch filesystem writes", async () => {
    const session = await new UnixLocalSandboxClient().create(new Manifest());
    sessions.push(session);
    const controller = createTurnToolCancellationController();
    const commands: string[] = [];
    const exec = session.execCommand.bind(session);
    session.execCommand = async (args) => {
      commands.push(args.cmd);
      expect(args.tty).toBe(false);
      return await exec(args);
    };
    const events: unknown[] = [];
    const service = new SandboxChannelAService({
      session,
      commandRunner: (owningSession, args) =>
        controller.runSandboxCommandSynchronous(owningSession, args),
      emit: async (batch) => {
        events.push(...batch);
      },
    });
    const directory = "skills/direct-controller";
    const files = [
      { path: "SKILL.md", content: "# Direct synchronous checkout\n" },
      { path: "empty.txt", content: "" },
      ...Array.from({ length: 6 }, (_, index) => ({
        path: `references/chunk-${index}.txt`,
        content: `${index}:` + "x".repeat(12_000),
      })),
    ];
    try {
      const fresh = await service.fsWriteFiles({ directory, files });
      expect(fresh).toMatchObject({
        written: files.map((file) => file.path),
        unchanged: [],
        createdDirectory: true,
        revision: 1,
      });
      expect(
        commands.filter((command) => command.includes("__OPENGENI_FS_BATCH_OK__")).length,
      ).toBeGreaterThan(1);
      const paths = files.map((file) =>
        join(session.state.workspaceRootPath, directory, file.path),
      );
      const times = paths.map((path) => statSync(path).mtimeMs);
      const repeated = await service.fsWriteFiles({ directory, files });
      expect(repeated).toMatchObject({
        written: [],
        unchanged: files.map((file) => file.path),
        createdDirectory: false,
        revision: 1,
      });
      expect(paths.map((path) => statSync(path).mtimeMs)).toEqual(times);
      for (let index = 0; index < paths.length; index++) {
        expect(readFileSync(paths[index]!, "utf8")).toBe(files[index]!.content);
      }
      expect(events).toHaveLength(1);
    } finally {
      controller.cancel();
      await controller.waitForQuiescence();
    }
  }, 30_000);

  test.each([1, 1_000])(
    "direct synchronous local controller preserves oversized separate streams at token limit 1 and yield %s",
    async (yieldTimeMs) => {
      const session = await new UnixLocalSandboxClient().create(new Manifest());
      sessions.push(session);
      const controller = createTurnToolCancellationController();
      const stdout = `sync_output_begin🚀${"0".repeat(2_000_000)}`;
      const stderr = `stderr€${"0".repeat(2_000_000)}`;
      const command =
        "printf 'sync_output_begin🚀'; sleep 0.05; printf '%02000000d' 0; printf 'stderr€' >&2; printf '%02000000d' 0 >&2; exit 7";
      const exec = session.execCommand.bind(session);
      const write = session.writeStdin.bind(session);
      let starts = 0;
      let reads = 0;
      let originalHandle: number | undefined;
      session.execCommand = async (args) => {
        if (args.cmd.includes("sync_output_begin")) {
          starts++;
          expect(args.tty).toBe(false);
          expect(args.maxOutputTokens).toBe(1);
        }
        const raw = await exec(args);
        const banner = parseExecResponseBanner(raw);
        if (banner.kind === "running") originalHandle = banner.sessionId;
        return raw;
      };
      session.writeStdin = async (args) => {
        reads++;
        expect(args.sessionId).toBe(originalHandle);
        expect(args.chars).toBe("");
        return await write(args);
      };
      try {
        const result = await controller.runSandboxCommandSynchronous(session, {
          cmd: command,
          yieldTimeMs,
          maxOutputTokens: 1,
          login: false,
        });
        expect(result.stdout.length).toBe(stdout.length);
        expect(result.stdout === stdout).toBe(true);
        expect(result.stderr.length).toBe(stderr.length);
        expect(result.stderr === stderr).toBe(true);
        expect(result.exitCode).toBe(7);
        expect(starts).toBe(1);
        if (yieldTimeMs === 1) expect(reads).toBeGreaterThan(0);
      } finally {
        controller.cancel();
        await controller.waitForQuiescence();
      }
    },
    30_000,
  );

  test("direct synchronous local controller cancellation drains before a delayed write can occur", async () => {
    const session = await new UnixLocalSandboxClient().create(new Manifest());
    sessions.push(session);
    const zombiePath = join(session.state.workspaceRootPath, `sync-zombie-${crypto.randomUUID()}`);
    const controller = createTurnToolCancellationController();
    const exec = session.execCommand.bind(session);
    const write = session.writeStdin.bind(session);
    let originalHandle: number | undefined;
    let starts = 0;
    let observeEntered!: () => void;
    const observing = new Promise<void>((resolve) => {
      observeEntered = resolve;
    });
    session.execCommand = async (args) => {
      const raw = await exec(args);
      if (args.cmd.includes("sync_cancel_ready")) {
        starts++;
        const banner = parseExecResponseBanner(raw);
        expect(banner.kind).toBe("running");
        if (banner.kind === "running") originalHandle = banner.sessionId;
      }
      return raw;
    };
    session.writeStdin = async (args) => {
      if (args.sessionId === originalHandle) observeEntered();
      return await write(args);
    };
    const operation = controller.runSandboxCommandSynchronous(session, {
      cmd: `printf sync_cancel_ready; printf diagnostic >&2; trap '' INT TERM; sleep 2; printf zombie > '${zombiePath}'`,
      yieldTimeMs: 1,
      maxOutputTokens: 1,
      login: false,
    });
    void operation.catch(() => undefined);
    try {
      await observing;
      controller.cancel(new Error("cancelled direct synchronous command"));
      await expect(operation).rejects.toMatchObject({ name: "TurnSandboxCommandCancelledError" });
      await controller.waitForQuiescence();
      expect(starts).toBe(1);
      expect(existsSync(zombiePath)).toBe(false);
      await Bun.sleep(2_100);
      expect(existsSync(zombiePath)).toBe(false);
    } finally {
      controller.cancel();
      await controller.waitForQuiescence();
    }
  }, 30_000);

  test.skipIf(process.platform !== "linux" || Bun.which("git") === null)(
    "explicit non-TTY execution exposes pipe descriptors and bypasses the Git pager",
    async () => {
      const python = Bun.which("python3");
      expect(python).not.toBeNull();
      process.env.OPENAI_AGENTS_PYTHON = python!;
      const settings = testSettings({ sandboxBackend: "local", webSearchEnabled: false });
      const client = createSandboxClientForBackend("local", settings) as {
        create(manifest?: unknown): Promise<{
          close(): Promise<void>;
          state: { workspaceRootPath: string };
        }>;
      };
      const session = await client.create({});
      sessions.push(session);
      const repoPath = `${session.state.workspaceRootPath}/non-tty-repo-${crypto.randomUUID()}`;
      const pagerMarker = `${session.state.workspaceRootPath}/pager-${crypto.randomUUID()}`;
      const controller = createTurnToolCancellationController();
      const capability = shell({ configureTools: (tools) => controller.wrapTools(tools) });
      const tools = capability
        .clone()
        .bind(session as never)
        .tools();
      const exec = tools.find(
        (tool): tool is Extract<Tool<unknown>, { type: "function" }> =>
          tool.type === "function" && tool.name === "exec_command",
      );
      const write = tools.find(
        (tool): tool is Extract<Tool<unknown>, { type: "function" }> =>
          tool.type === "function" && tool.name === "write_stdin",
      );
      expect(exec).toBeDefined();
      expect(write).toBeDefined();

      let current = await exec!.invoke(
        runContext,
        JSON.stringify({
          tty: false,
          cmd: [
            "set -eu",
            `rm -rf '${repoPath}' '${pagerMarker}'`,
            `mkdir -p '${repoPath}'`,
            `git -C '${repoPath}' init -q`,
            `git -C '${repoPath}' config user.name Opengeni`,
            `git -C '${repoPath}' config user.email opengeni@example.invalid`,
            `printf first > '${repoPath}/file.txt'`,
            `git -C '${repoPath}' add file.txt`,
            `git -C '${repoPath}' commit -qm first`,
            'printf "stdin=%s stdout=%s stderr=%s\\n" "$([ -t 0 ] && echo tty || echo pipe)" "$([ -t 1 ] && echo tty || echo pipe)" "$([ -t 2 ] && echo tty || echo pipe)"',
            `GIT_PAGER="tee '${pagerMarker}'" git -C '${repoPath}' log --oneline`,
            `test ! -e '${pagerMarker}'`,
            "printf 'pager=not-invoked\\n'",
          ].join("\n"),
        }),
      );
      let output = current;
      for (let attempt = 0; attempt < 120; attempt += 1) {
        const banner = parseExecResponseBanner(current);
        if (banner.kind !== "running") break;
        current = await write!.invoke(
          runContext,
          JSON.stringify({
            session_id: banner.sessionId,
            chars: "",
            yield_time_ms: 250,
            max_output_tokens: 4_096,
          }),
        );
        output += `\n${current}`;
      }

      expect(parseExecResponseBanner(current)).toEqual({ kind: "exited", exitCode: 0 });
      expect(output).toContain("stdin=pipe stdout=pipe stderr=pipe");
      expect(output).toContain("pager=not-invoked");
      expect(existsSync(pagerMarker)).toBe(false);
    },
  );

  test("a signal-ignoring process cannot write after the fence resolves", async () => {
    const python = Bun.which("python3");
    expect(python).not.toBeNull();
    process.env.OPENAI_AGENTS_PYTHON = python!;
    const settings = testSettings({ sandboxBackend: "local", webSearchEnabled: false });
    const client = createSandboxClientForBackend("local", settings) as {
      create(manifest?: unknown): Promise<{
        close(): Promise<void>;
        state: { workspaceRootPath: string };
      }>;
    };
    const session = await client.create({});
    sessions.push(session);
    const zombiePath = `${session.state.workspaceRootPath}/steer-zombie-${crypto.randomUUID()}`;
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    const capability = shell({ configureTools: (tools) => controller.wrapTools(tools) });
    const tools = capability
      .clone()
      .bind(session as never)
      .tools();
    const exec = tools.find(
      (tool): tool is Extract<Tool<unknown>, { type: "function" }> =>
        tool.type === "function" && tool.name === "exec_command",
    );
    expect(exec).toBeDefined();

    const started = performance.now();
    const output = await exec!.invoke(
      runContext,
      JSON.stringify({
        cmd: `trap '' INT TERM; sleep 3; printf zombie > '${zombiePath}'`,
        yield_time_ms: 0,
      }),
    );
    expect(output).toContain("Process running with session ID");

    abort.abort(new Error("steered"));
    await controller.waitForQuiescence();
    expect(performance.now() - started).toBeLessThan(2_000);
    await Bun.sleep(3_250);
    expect(existsSync(zombiePath)).toBe(false);
  });

  test("a retained local process uses the exact-backend single-helper cancellation path", async () => {
    const python = Bun.which("python3");
    expect(python).not.toBeNull();
    process.env.OPENAI_AGENTS_PYTHON = python!;
    const settings = testSettings({ sandboxBackend: "local", webSearchEnabled: false });
    const client = createSandboxClientForBackend("local", settings) as {
      create(manifest?: unknown): Promise<{
        close(): Promise<void>;
        state: { workspaceRootPath: string };
      }>;
    };
    const session = await client.create({});
    sessions.push(session);
    const routed = new RoutingSandboxSession({
      defaultResolved: {
        session: session as never,
        sandboxId: null,
        kind: "local",
        activeEpoch: 0,
      },
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({
        session: session as never,
        sandboxId: null,
        kind: "local",
      }),
      beforeMutation: async () => "parent",
      afterMutation: async () => undefined,
    });
    const zombiePath = `${session.state.workspaceRootPath}/retained-steer-zombie-${crypto.randomUUID()}`;
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    const capability = shell({ configureTools: (tools) => controller.wrapTools(tools) });
    const tools = capability
      .clone()
      .bind(routed as never)
      .tools();
    const exec = tools.find(
      (tool): tool is Extract<Tool<unknown>, { type: "function" }> =>
        tool.type === "function" && tool.name === "exec_command",
    );
    expect(exec).toBeDefined();

    const output = await exec!.invoke(
      runContext,
      JSON.stringify({
        cmd: `trap '' INT TERM; sleep 3; printf zombie > '${zombiePath}'`,
        yield_time_ms: 0,
      }),
    );
    const providerSessionId = parseExecResponseBanner(String(output));
    expect(providerSessionId.kind).toBe("running");
    expect(
      providerSessionId.kind === "running" &&
        routed.hasRetainedProcess(providerSessionId.sessionId),
    ).toBe(true);

    const startedAt = performance.now();
    abort.abort(new Error("steered"));
    await controller.waitForQuiescence();
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(
      providerSessionId.kind === "running" &&
        routed.hasRetainedProcess(providerSessionId.sessionId),
    ).toBe(false);
    await Bun.sleep(3_250);
    expect(existsSync(zombiePath)).toBe(false);
  });

  test("a signal-ignoring lifecycle command cannot write after the fence resolves", async () => {
    const python = Bun.which("python3");
    expect(python).not.toBeNull();
    process.env.OPENAI_AGENTS_PYTHON = python!;
    const settings = testSettings({ sandboxBackend: "local", webSearchEnabled: false });
    const client = createSandboxClientForBackend("local", settings) as {
      create(manifest?: unknown): Promise<{
        close(): Promise<void>;
        state: { workspaceRootPath: string };
      }>;
    };
    const session = await client.create({});
    sessions.push(session);
    const zombiePath = `${session.state.workspaceRootPath}/setup-zombie-${crypto.randomUUID()}`;
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    const started = performance.now();
    const command = controller.runSandboxCommand(session as never, {
      cmd: `trap '' INT TERM; sleep 3; printf zombie > '${zombiePath}'`,
      yieldTimeMs: 120_000,
    });
    await Bun.sleep(350);

    abort.abort(new Error("steered during setup"));
    await expect(command).rejects.toThrow("steered during setup");
    await controller.waitForQuiescence();
    expect(performance.now() - started).toBeLessThan(2_000);
    await Bun.sleep(3_250);
    expect(existsSync(zombiePath)).toBe(false);
  });
});

describe("retained-process stdin faults stay model-visible", () => {
  test("a durable terminal retained process replays its known result without a retryable fault", async () => {
    for (const terminal of [
      {
        sessionId: 42,
        state: "exited",
        exitCode: 23,
        expected: "Process exited with code 23\n\nOutput:\n",
      },
      {
        sessionId: 43,
        state: "lost",
        exitCode: null,
        expected: "write_stdin failed: session not found: 43",
      },
    ] as const) {
      const controller = createTurnToolCancellationController();
      const exec = functionTool("exec_command", async () => running(terminal.sessionId));
      let rawWrites = 0;
      const write = functionTool("write_stdin", async () => {
        rawWrites += 1;
        return exited(0);
      });
      const terminalFence = Object.assign(new Error("retained process is terminal"), {
        name: "SandboxRetainedProcessTerminalError",
        code: "process_fenced",
        state: terminal.state,
        exitCode: terminal.exitCode,
      });
      let mutations = 0;
      const session = {
        hasRetainedProcess: (sessionId: number) => sessionId === terminal.sessionId,
        writeStdinForProcessMutation: async () => {
          mutations += 1;
          throw terminalFence;
        },
        writeStdinForProcessControl: async () => terminal.expected,
      };
      const [wrappedExec, wrappedWrite] = controller.wrapTools([exec, write], session) as Array<
        Extract<Tool<unknown>, { type: "function" }>
      >;
      await wrappedExec!.invoke(runContext, JSON.stringify({ cmd: "sleep 60", yield_time_ms: 0 }));

      const result = await wrappedWrite!.invoke(
        runContext,
        JSON.stringify({
          session_id: terminal.sessionId,
          chars: "status\n",
          yield_time_ms: 100,
        }),
      );

      expect(result).toBe(terminal.expected);
      expect(mutations).toBe(1);
      expect(rawWrites).toBe(0);
      await controller.waitForQuiescence().catch(() => undefined);
    }
  });

  test("a fenced retained-process stdin write is rendered as the tool's error string, never thrown", async () => {
    const controller = createTurnToolCancellationController();
    const exec = functionTool("exec_command", async () => running(44));
    let rawWrites = 0;
    const write = functionTool("write_stdin", async () => {
      rawWrites += 1;
      return exited(0);
    });
    // The shape @opengeni/db throws from workspace-mutation admission while a
    // provider-deadline rotation fences the lease at the same epoch/instance.
    const fence = Object.assign(
      new Error("Workspace mutation is waiting for the sandbox rotation to complete"),
      { name: "SandboxWorkspaceMutationFencedError", code: "rotation_in_progress" },
    );
    let mutations = 0;
    const session = {
      hasRetainedProcess: (sessionId: number) => sessionId === 44,
      writeStdinForProcessMutation: async () => {
        mutations += 1;
        throw fence;
      },
      writeStdinForProcessControl: async () => exited(0),
    };
    const [wrappedExec, wrappedWrite] = controller.wrapTools([exec, write], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;
    await wrappedExec!.invoke(runContext, JSON.stringify({ cmd: "sleep 60", yield_time_ms: 0 }));

    const result = await wrappedWrite!.invoke(
      runContext,
      JSON.stringify({ session_id: 44, chars: "status\n", yield_time_ms: 100 }),
    );
    // Same contract as exec_command on the same fenced lease: the SDK-built
    // tool's default errorFunction wording, returned as the tool result.
    expect(typeof result).toBe("string");
    expect(result).toBe(
      "An error occurred while running the tool. Please try again. Error: SandboxWorkspaceMutationFencedError: Workspace mutation is waiting for the sandbox rotation to complete",
    );
    expect(mutations).toBe(1);
    expect(rawWrites).toBe(0);
    // The retained PTY registration is untouched so finalization still drains it.
    await controller.waitForQuiescence().catch(() => undefined);
  });

  test("an outcome-unknown retained-process stdin write is rendered, not thrown", async () => {
    const controller = createTurnToolCancellationController();
    const exec = functionTool("exec_command", async () => running(45));
    const write = functionTool("write_stdin", async () => exited(0));
    const session = {
      hasRetainedProcess: (sessionId: number) => sessionId === 45,
      writeStdinForProcessMutation: async () => {
        throw new RoutingMutationOutcomeUnknownError(
          "writeStdin",
          'Platform workspace mutation "writeStdin" rejected at the provider but lost its durable physical settlement; its outcome is unknown and it was not replayed',
        );
      },
      writeStdinForProcessControl: async () => exited(0),
    };
    const [wrappedExec, wrappedWrite] = controller.wrapTools([exec, write], session) as Array<
      Extract<Tool<unknown>, { type: "function" }>
    >;
    await wrappedExec!.invoke(runContext, JSON.stringify({ cmd: "sleep 60", yield_time_ms: 0 }));
    const result = await wrappedWrite!.invoke(
      runContext,
      JSON.stringify({ session_id: 45, chars: "q", yield_time_ms: 0 }),
    );
    expect(typeof result).toBe("string");
    expect(result).toContain("RoutingMutationOutcomeUnknownError");
    expect(result).toContain("outcome unknown");
    expect(result).not.toContain("Please try again");
  });
});
