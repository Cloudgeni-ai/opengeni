import { describe, expect, spyOn, test } from "bun:test";
import type { Tool } from "@openai/agents";

import {
  COMMAND_FINISH_FLOOR_MS,
  execCommandForegroundWait,
  looksLikeInputPrompt,
  modelWaitMs,
} from "../src/sandbox/turn-tool-cancellation/model-wait";
import { createTurnToolCancellationController } from "../src/sandbox/turn-tool-cancellation";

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

/**
 * A retained command that exits after `runtimeMs` of virtual time. Each
 * internal provider read advances a virtual clock by `stepMs`, so a long
 * foreground wait runs in a few real milliseconds per read.
 */
function virtualCommand(runtimeMs: number | null, stepMs = 30_000) {
  let now = 0;
  const base = 1_000_000;
  const clock = spyOn(performance, "now").mockImplementation(() => base + now);
  const state = { reads: 0, adoptions: 0 };
  const session = {
    hasRetainedProcess: () => true,
    canAdoptRetainedProcessAsBackgroundCommand: () => true,
    writeStdinForProcessRead: async () => {
      state.reads += 1;
      now += stepMs;
      return runtimeMs !== null && now >= runtimeMs
        ? exited(0, `done after ${now}\n`)
        : running(7, `tick ${now}\n`);
    },
    adoptRetainedProcessAsBackgroundCommand: async () => {
      state.adoptions += 1;
    },
  };
  return { session, state, restore: () => clock.mockRestore() };
}

/**
 * A retained command scripted against virtual time: `script(now)` returns the
 * output produced during the slice ending at `now` and whether it has exited.
 */
function scriptedCommand(
  script: (now: number) => { output?: string; exitCode?: number },
  stepMs: number,
) {
  let now = 0;
  // An integer base keeps virtual-time differences exact.
  const base = 1_000_000;
  const clock = spyOn(performance, "now").mockImplementation(() => base + now);
  const state = { reads: 0, adoptions: 0 };
  const session = {
    hasRetainedProcess: () => true,
    canAdoptRetainedProcessAsBackgroundCommand: () => true,
    writeStdinForProcessRead: async () => {
      state.reads += 1;
      now += stepMs;
      const slice = script(now);
      return slice.exitCode !== undefined
        ? exited(slice.exitCode, slice.output ?? "")
        : running(7, slice.output ?? "");
    },
    adoptRetainedProcessAsBackgroundCommand: async () => {
      state.adoptions += 1;
    },
  };
  return {
    session,
    state,
    now: () => now,
    restore: () => clock.mockRestore(),
  };
}

async function runExec(
  session: object,
  cmd: string,
  yieldTimeMs: number,
  initialOutput = "",
  extraArgs: Record<string, unknown> = {},
): Promise<string> {
  const controller = createTurnToolCancellationController();
  const [exec] = controller.wrapTools(
    [functionTool("exec_command", async () => running(7, initialOutput))],
    session,
  ) as Array<Extract<Tool<unknown>, { type: "function" }>>;
  return String(
    await exec!.invoke(
      runContext,
      JSON.stringify({ cmd, yield_time_ms: yieldTimeMs, ...extraArgs }),
    ),
  );
}

describe("cut polling", () => {
  test("honors requested waits up to 4 minutes", () => {
    expect(modelWaitMs(undefined)).toBe(10_000);
    expect(modelWaitMs(5_000)).toBe(5_000);
    expect(modelWaitMs(200_000)).toBe(200_000);
    expect(modelWaitMs(290_000)).toBe(240_000);
    expect(modelWaitMs(1_200_000)).toBe(240_000);
    expect(modelWaitMs(-1)).toBe(10_000);
  });

  test("the same command returns its terminal result from the original call", async () => {
    const fake = virtualCommand(90_000);
    try {
      const controller = createTurnToolCancellationController();
      const [exec] = controller.wrapTools(
        [functionTool("exec_command", async () => running(7, "start\n"))],
        fake.session,
      ) as Array<Extract<Tool<unknown>, { type: "function" }>>;
      const result = await exec!.invoke(
        runContext,
        JSON.stringify({ cmd: "go test ./...", yield_time_ms: 290_000 }),
      );
      expect(result).toContain("Process exited with code 0");
      expect(result).toContain("start\ntick 30000\ntick 60000\ndone after 90000");
      expect(fake.state.reads).toBe(3);
      expect(fake.state.adoptions).toBe(0);
      await controller.waitForQuiescence();
    } finally {
      fake.restore();
    }
  });

  test("an explicit short yield still returns early", async () => {
    const fake = virtualCommand(90_000, 5_000);
    try {
      const controller = createTurnToolCancellationController();
      const [exec] = controller.wrapTools(
        [functionTool("exec_command", async () => running(7))],
        fake.session,
      ) as Array<Extract<Tool<unknown>, { type: "function" }>>;
      const result = await exec!.invoke(
        runContext,
        JSON.stringify({ cmd: "npm run dev", yield_time_ms: 10_000 }),
      );
      expect(result).toContain("Process running with session ID 7");
      expect(fake.state.reads).toBe(2);
    } finally {
      fake.restore();
    }
  });

  test("a write_stdin poll honors its long requested wait", async () => {
    const fake = virtualCommand(120_000);
    try {
      const controller = createTurnToolCancellationController();
      const [, write] = controller.wrapTools(
        [
          functionTool("exec_command", async () => running(7)),
          functionTool("write_stdin", async () => running(7)),
        ],
        fake.session,
      ) as Array<Extract<Tool<unknown>, { type: "function" }>>;
      const result = await write!.invoke(
        runContext,
        JSON.stringify({ session_id: 7, chars: "", yield_time_ms: 300_000 }),
      );
      expect(result).toContain("Process exited with code 0");
      expect(fake.state.reads).toBe(4);
    } finally {
      fake.restore();
    }
  });

  test("a command that never exits returns control at the 4-minute ceiling", async () => {
    const fake = virtualCommand(null, 60_000);
    try {
      const controller = createTurnToolCancellationController();
      const [exec] = controller.wrapTools(
        [functionTool("exec_command", async () => running(7))],
        fake.session,
      ) as Array<Extract<Tool<unknown>, { type: "function" }>>;
      const result = await exec!.invoke(
        runContext,
        JSON.stringify({ cmd: "git clone big", yield_time_ms: 1_200_000 }),
      );
      expect(result).toContain("Process running with session ID 7");
      expect(fake.state.reads).toBe(4);
      expect(fake.state.adoptions).toBe(1);
    } finally {
      fake.restore();
    }
  });

  // Reads advance a virtual clock; the pause between reads is a real timer,
  // so real elapsed time counts the pauses.
  test("reads that block for their slice follow each other without a pause", async () => {
    // Each read blocks for its whole 250 ms slice; the command exits on the 20th.
    const fake = virtualCommand(5_000, 250);
    const realStartedAt = Date.now();
    try {
      const result = await runExec(fake.session, "make", 10_000);
      expect(result).toContain("Process exited with code 0");
      expect(fake.state.reads).toBe(20);
      // A 100 ms pause after every running read took at least 1.9 s here, and
      // an exit during any pause went unseen until it ended.
      expect(Date.now() - realStartedAt).toBeLessThan(1_000);
    } finally {
      fake.restore();
    }
  });

  test("reads that return well before their slice still pause, so an adapter cannot hot-loop", async () => {
    // Each read returns after 10 ms of its 250 ms slice.
    const fake = virtualCommand(50, 10);
    const realStartedAt = Date.now();
    try {
      const result = await runExec(fake.session, "make", 10_000);
      expect(result).toContain("Process exited with code 0");
      expect(fake.state.reads).toBe(5);
      expect(Date.now() - realStartedAt).toBeGreaterThanOrEqual(380);
    } finally {
      fake.restore();
    }
  });
});

describe("cut-polling quiet return for servers, watchers and prompts", () => {
  test("recognizes input prompts but not progress output", () => {
    for (const prompt of [
      ">>> ",
      "> ",
      "bash-5.2$ ",
      "root@box:/# ",
      "Password: ",
      "Proceed? ",
      "Overwrite file? [y/N] ",
      "Continue (yes/no) ",
      "line one\n\u001b[32m?\u001b[0m Pick a template: ",
      "\u001b]0;my title\u0007$ ",
      "\u001b]0;my title\u001b\\$ ",
      "\u001b]8;;https://example.com\u001b\\docs\u001b]8;;\u001b\\ Continue? ",
      "\u001b]133;A\u001b\\~/x > \u001b]133;B\u001b\\",
    ]) {
      expect(looksLikeInputPrompt(prompt)).toBe(true);
    }
    for (const notPrompt of [
      "",
      "ready in 312 ms\n",
      ">>> \n",
      "tests/test_api.py ......",
      "[ 45%] Building CXX object foo.o",
      "Compiling serde v1.0.0\r[=====>     ] 12/80",
      "downloading 45%",
    ]) {
      expect(looksLikeInputPrompt(notPrompt)).toBe(false);
    }
  });

  test("checks a long line of unfinished escape sequences in time proportional to its length", () => {
    const output = "\u001b]".repeat(40_000);
    const startedAt = performance.now();
    expect(looksLikeInputPrompt(output)).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  test("a dev server that printed ready returns at the default window, not the requested 4 minutes", async () => {
    const fake = scriptedCommand(
      (now) =>
        now === 1_000 ? { output: "  VITE ready in 312 ms\n  Local: http://0.0.0.0:5173/\n" } : {},
      1_000,
    );
    try {
      const result = await runExec(fake.session, "npm run dev", 300_000);
      expect(result).toContain("Process running with session ID 7");
      expect(result).toContain("VITE ready");
      expect(fake.now()).toBe(30_000);
      expect(fake.state.adoptions).toBe(1);
    } finally {
      fake.restore();
    }
  });

  test("output that keeps streaming past the default window keeps the wait open until exit", async () => {
    const fake = scriptedCommand(
      (now) =>
        now >= 80_000 ? { output: "PASS all\n", exitCode: 0 } : { output: `test ${now / 4_000}\n` },
      4_000,
    );
    try {
      const result = await runExec(fake.session, "npm test", 300_000);
      expect(result).toContain("Process exited with code 0");
      expect(result).toContain("PASS all");
      expect(fake.state.adoptions).toBe(0);
    } finally {
      fake.restore();
    }
  });

  test("a command that printed early and then runs silently returns at the default window, then a re-check waits for exit", async () => {
    const fake = scriptedCommand(
      (now) =>
        now === 5_000
          ? { output: "# Query 1\n" }
          : now >= 235_000
            ? { output: "done\n", exitCode: 0 }
            : {},
      5_000,
    );
    try {
      const first = await runExec(fake.session, "opa eval --partial ...", 290_000);
      expect(first).toContain("Process running with session ID 7");
      expect(fake.now()).toBe(30_000);
      // The re-check produces no new output until exit, so it waits for it.
      const controller = createTurnToolCancellationController();
      const [, write] = controller.wrapTools(
        [
          functionTool("exec_command", async () => running(7)),
          functionTool("write_stdin", async () => running(7)),
        ],
        fake.session,
      ) as Array<Extract<Tool<unknown>, { type: "function" }>>;
      const second = await write!.invoke(
        runContext,
        JSON.stringify({ session_id: 7, chars: "", yield_time_ms: 290_000 }),
      );
      expect(second).toContain("Process exited with code 0");
      expect(fake.now()).toBe(235_000);
    } finally {
      fake.restore();
    }
  });

  test("an output gap inside the default window does not return early", async () => {
    const fake = scriptedCommand(
      (now) =>
        now === 2_000
          ? { output: "collected 40 items\ntests/test_api.py ...." }
          : now >= 24_000
            ? { output: "\n40 passed\n", exitCode: 0 }
            : {},
      2_000,
    );
    try {
      const result = await runExec(fake.session, "pytest -q", 120_000);
      expect(result).toContain("Process exited with code 0");
      expect(result).toContain("40 passed");
    } finally {
      fake.restore();
    }
  });

  test("a command waiting at an input prompt returns after a short silence", async () => {
    const fake = scriptedCommand(
      (now) => (now === 1_000 ? { output: "Python 3.12.3\n>>> " } : {}),
      1_000,
    );
    try {
      const result = await runExec(fake.session, "python3", 300_000);
      expect(result).toContain("Process running with session ID 7");
      expect(result).toContain(">>> ");
      expect(fake.now()).toBe(3_000);
    } finally {
      fake.restore();
    }
  });

  test("a silent long build waits for exit", async () => {
    const fake = scriptedCommand(
      (now) => (now >= 150_000 ? { output: "built\n", exitCode: 0 } : {}),
      10_000,
    );
    try {
      const result = await runExec(fake.session, "go build ./... 2>&1 | tail -3", 290_000);
      expect(result).toContain("Process exited with code 0");
      expect(fake.now()).toBe(150_000);
    } finally {
      fake.restore();
    }
  });

  test("a Pause/Steer that lands while a prompt goes quiet cancels instead of adopting", async () => {
    const controller = createTurnToolCancellationController();
    const fake = scriptedCommand((now) => {
      if (now === 1_000) return { output: "Continue? [y/N] " };
      // Lands during the inter-slice delay, after this read's own cancel check.
      if (now === 3_000) setTimeout(() => controller.cancel(new Error("steer")), 0);
      return {};
    }, 1_000);
    try {
      const [exec] = controller.wrapTools(
        [functionTool("exec_command", async () => running(7))],
        fake.session,
      ) as Array<Extract<Tool<unknown>, { type: "function" }>>;
      await expect(
        exec!.invoke(runContext, JSON.stringify({ cmd: "./install.sh", yield_time_ms: 200_000 })),
      ).rejects.toThrow("steer");
      expect(fake.state.adoptions).toBe(0);
    } finally {
      fake.restore();
    }
  });
});

describe("finish floor for commands without a TTY", () => {
  test("the floor applies without a TTY or background", () => {
    expect(COMMAND_FINISH_FLOOR_MS).toBe(60_000);
    expect(execCommandForegroundWait({ yield_time_ms: 1_000, tty: false })).toEqual({
      waitMs: 60_000,
      quietReturnAfterMs: 60_000,
    });
    // A longer requested wait is kept, with its ordinary quiet return.
    expect(execCommandForegroundWait({ yield_time_ms: 200_000, tty: false })).toEqual({
      waitMs: 200_000,
      quietReturnAfterMs: 30_000,
    });
    // A requested wait past the ordinary window but under the floor is raised
    // to the floor and keeps the ordinary quiet return.
    expect(execCommandForegroundWait({ yield_time_ms: 45_000, tty: false })).toEqual({
      waitMs: 60_000,
      quietReturnAfterMs: 30_000,
    });
    expect(execCommandForegroundWait({ yield_time_ms: 30_000, tty: false })).toEqual({
      waitMs: 60_000,
      quietReturnAfterMs: 60_000,
    });
    expect(execCommandForegroundWait({ yield_time_ms: 900_000, tty: false }).waitMs).toBe(240_000);
    expect(execCommandForegroundWait({ tty: false }).waitMs).toBe(60_000);
    expect(
      execCommandForegroundWait({ yield_time_ms: 1_000, tty: false, background: true }),
    ).toEqual({ waitMs: 1_000, quietReturnAfterMs: 1_000 });
    expect(execCommandForegroundWait({ yield_time_ms: 1_000, tty: true })).toEqual({
      waitMs: 1_000,
      quietReturnAfterMs: 1_000,
    });
    // An omitted tty keeps this layer's historical interactive default.
    expect(execCommandForegroundWait({ yield_time_ms: 1_000 }).waitMs).toBe(1_000);
  });

  test("a short command asked to yield after 1 s returns its result in one call", async () => {
    const fake = scriptedCommand(
      (now) =>
        now === 2_000
          ? { output: "RUN   TestParse\n" }
          : now >= 42_000
            ? { output: "ok  \tgithub.com/example/parser\t40.1s\n", exitCode: 0 }
            : {},
      2_000,
    );
    try {
      const result = await runExec(fake.session, "go test ./...", 1_000, "", { tty: false });
      expect(result).toContain("Process exited with code 0");
      expect(result).toContain("RUN   TestParse\nok  \tgithub.com/example/parser");
      expect(fake.now()).toBe(42_000);
      expect(fake.state.adoptions).toBe(0);
    } finally {
      fake.restore();
    }
  });

  test("a long silent command still goes to the background at the floor", async () => {
    const fake = scriptedCommand(
      (now) => (now >= 300_000 ? { output: "done\n", exitCode: 0 } : {}),
      5_000,
    );
    try {
      const result = await runExec(fake.session, "cargo build --release", 1_000, "", {
        tty: false,
      });
      expect(result).toContain("Process running with session ID 7");
      expect(fake.now()).toBe(60_000);
      expect(fake.state.adoptions).toBe(1);
    } finally {
      fake.restore();
    }
  });

  test("background: true keeps the requested short wait and reaches no inner layer", async () => {
    const fake = scriptedCommand(() => ({ output: "listening on :8080\n" }), 500);
    const forwarded: string[] = [];
    try {
      const controller = createTurnToolCancellationController();
      const [exec] = controller.wrapTools(
        [
          functionTool("exec_command", async (_context, input) => {
            forwarded.push(String(input));
            return running(7);
          }),
        ],
        fake.session,
      ) as Array<Extract<Tool<unknown>, { type: "function" }>>;
      const result = String(
        await exec!.invoke(
          runContext,
          JSON.stringify({ cmd: "./server", yield_time_ms: 1_000, tty: false, background: true }),
        ),
      );
      expect(result).toContain("Process running with session ID 7");
      expect(result).toContain("listening on :8080");
      expect(fake.now()).toBe(1_000);
      expect(fake.state.adoptions).toBe(1);
      expect(JSON.parse(forwarded[0]!)).not.toHaveProperty("background");
    } finally {
      fake.restore();
    }
  });

  test("background: false gets the floor and reaches no inner layer", async () => {
    const fake = scriptedCommand(
      (now) => (now >= 2_000 ? { output: "ok\n", exitCode: 0 } : {}),
      500,
    );
    const forwarded: string[] = [];
    try {
      const controller = createTurnToolCancellationController();
      const [exec] = controller.wrapTools(
        [
          functionTool("exec_command", async (_context, input) => {
            forwarded.push(String(input));
            return running(7);
          }),
        ],
        fake.session,
      ) as Array<Extract<Tool<unknown>, { type: "function" }>>;
      const result = String(
        await exec!.invoke(
          runContext,
          JSON.stringify({ cmd: "make", yield_time_ms: 1_000, tty: false, background: false }),
        ),
      );
      expect(result).toContain("Process exited with code 0");
      expect(fake.now()).toBe(2_000);
      expect(forwarded).toHaveLength(1);
      expect(JSON.parse(forwarded[0]!)).not.toHaveProperty("background");
    } finally {
      fake.restore();
    }
  });

  test("a server started with a short yield and without background returns at the floor", async () => {
    const fake = scriptedCommand(
      (now) => (now === 3_000 ? { output: "ready on http://127.0.0.1:3000\n" } : {}),
      3_000,
    );
    try {
      const result = await runExec(fake.session, "npm run dev", 1_000, "", { tty: false });
      expect(result).toContain("Process running with session ID 7");
      expect(result).toContain("ready on http://127.0.0.1:3000");
      expect(fake.now()).toBe(60_000);
      expect(fake.state.adoptions).toBe(1);
    } finally {
      fake.restore();
    }
  });

  test("a requested wait above the floor keeps its ordinary quiet return", async () => {
    const fake = scriptedCommand(
      (now) => (now === 3_000 ? { output: "ready on http://127.0.0.1:3000\n" } : {}),
      1_000,
    );
    try {
      const result = await runExec(fake.session, "npm run dev", 120_000, "", { tty: false });
      expect(result).toContain("Process running with session ID 7");
      // The ordinary 30 s quiet return, not the 60 s floor or the requested 120 s.
      expect(fake.now()).toBe(30_000);
      expect(fake.state.adoptions).toBe(1);
    } finally {
      fake.restore();
    }
  });

  test("a Pause or cancellation ends a floored wait", async () => {
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    const fake = scriptedCommand((now) => {
      if (now === 5_000) abort.abort(new Error("paused"));
      return {};
    }, 1_000);
    try {
      const [exec] = controller.wrapTools(
        [functionTool("exec_command", async () => running(7))],
        fake.session,
      ) as Array<Extract<Tool<unknown>, { type: "function" }>>;
      await expect(
        exec!.invoke(
          runContext,
          JSON.stringify({ cmd: "pytest", yield_time_ms: 1_000, tty: false }),
        ),
      ).rejects.toThrow();
      expect(fake.now()).toBeLessThan(10_000);
    } finally {
      fake.restore();
    }
  });

  test("a floored command waiting at an input prompt still returns after a short silence", async () => {
    const fake = scriptedCommand(
      (now) => (now === 1_000 ? { output: "Overwrite existing file? [y/N] " } : {}),
      1_000,
    );
    try {
      const result = await runExec(fake.session, "./setup.sh", 1_000, "", { tty: false });
      expect(result).toContain("Process running with session ID 7");
      expect(fake.now()).toBe(3_000);
    } finally {
      fake.restore();
    }
  });

  test("an interactive (TTY) command keeps its requested short wait", async () => {
    const fake = scriptedCommand(() => ({}), 500);
    try {
      const result = await runExec(fake.session, "python3", 1_000, "", { tty: true });
      expect(result).toContain("Process running with session ID 7");
      expect(fake.now()).toBe(1_000);
    } finally {
      fake.restore();
    }
  });

  test("a waiting Steer still ends a floored wait at the next slice", async () => {
    const controller = createTurnToolCancellationController();
    const fake = scriptedCommand((now) => {
      if (now === 4_000) controller.setForegroundWaitYield(true);
      return {};
    }, 1_000);
    try {
      const [exec] = controller.wrapTools(
        [functionTool("exec_command", async () => running(7))],
        fake.session,
      ) as Array<Extract<Tool<unknown>, { type: "function" }>>;
      const result = String(
        await exec!.invoke(
          runContext,
          JSON.stringify({ cmd: "pytest", yield_time_ms: 1_000, tty: false }),
        ),
      );
      expect(result).toContain("Process running with session ID 7");
      expect(fake.now()).toBe(4_000);
      expect(fake.state.adoptions).toBe(1);
    } finally {
      fake.restore();
    }
  });

  test("a remote operation receives the floored yield and no background argument", async () => {
    const forwarded: Record<string, unknown>[] = [];
    const controller = createTurnToolCancellationController();
    const session = {
      commandCancellationTransport: async () => "remote_operation" as const,
      cancelExecCommand: async () => true,
      supportsPty: () => false,
    };
    const [exec] = controller.wrapTools(
      [
        functionTool("exec_command", async (_context, input) => {
          forwarded.push(JSON.parse(String(input)) as Record<string, unknown>);
          return exited(0, "ok\n");
        }),
      ],
      session,
    ) as Array<Extract<Tool<unknown>, { type: "function" }>>;
    await exec!.invoke(
      runContext,
      JSON.stringify({ cmd: "make test", yield_time_ms: 500, tty: false }),
    );
    await exec!.invoke(
      runContext,
      JSON.stringify({ cmd: "make serve", yield_time_ms: 500, tty: false, background: true }),
    );
    await exec!.invoke(
      runContext,
      JSON.stringify({ cmd: "make lint", yield_time_ms: 500, tty: false, background: false }),
    );
    await exec!.invoke(
      runContext,
      JSON.stringify({ cmd: "make bench", yield_time_ms: 120_000, tty: false }),
    );
    expect(forwarded[0]).toEqual({ cmd: "make test", yield_time_ms: 60_000, tty: false });
    expect(forwarded[1]).toEqual({ cmd: "make serve", yield_time_ms: 500, tty: false });
    expect(forwarded[2]).toEqual({ cmd: "make lint", yield_time_ms: 60_000, tty: false });
    // A yield already above the floor reaches the provider unchanged.
    expect(forwarded[3]).toEqual({ cmd: "make bench", yield_time_ms: 120_000, tty: false });
    await controller.waitForQuiescence();
  });
});
