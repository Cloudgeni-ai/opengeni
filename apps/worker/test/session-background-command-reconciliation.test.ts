import { describe, expect, test, spyOn } from "bun:test";
import {
  OpLostReason,
  OpState,
  type ControlRequest,
  type ControlResponse,
  type OpStatus,
} from "@opengeni/agent-proto";
import type {
  ConnectedMachineBackgroundCommandClaim,
  ConnectedMachineBackgroundCommandProof,
} from "@opengeni/db/session-background-commands";
import type { ControlRpc } from "@opengeni/runtime/sandbox";
import {
  CONNECTED_COMMAND_LOSS_REASONS,
  connectedCommandLostReason,
  connectedCommandProofFromStatus,
  probeConnectedMachineBackgroundCommand,
} from "../src/activities/sandbox-lease/connected-commands";
import { replayConnectedCommandOutput } from "../src/activities/sandbox-lease";

function claim(state: "running" | "stopping"): ConnectedMachineBackgroundCommandClaim {
  return {
    commandId: "11111111-1111-4111-8111-111111111111",
    accountId: "22222222-2222-4222-8222-222222222222",
    workspaceId: "33333333-3333-4333-8333-333333333333",
    sessionId: "44444444-4444-4444-8444-444444444444",
    claimId: "55555555-5555-4555-8555-555555555555",
    state,
    controlWorkspaceId: "66666666-6666-4666-8666-666666666666",
    enrollmentId: "77777777-7777-4777-8777-777777777777",
    connectionInstanceId: "launch-instance",
    opId: "durable-op",
    reconcileAttempts: 1,
    proof: null,
  };
}

function status(state: OpState, overrides: Partial<OpStatus> = {}): OpStatus {
  return {
    opId: "durable-op",
    state,
    nextSeq: "1",
    exit: undefined,
    lostReason: OpLostReason.OP_LOST_REASON_UNSPECIFIED,
    ...overrides,
  };
}

function rpc(answer: OpStatus) {
  const requests: Array<{ subject: string; request: ControlRequest; timeoutMs: number }> = [];
  const controlRpc: ControlRpc = {
    request: async (subject, request, opts): Promise<ControlResponse> => {
      requests.push({ subject, request, timeoutMs: opts.timeoutMs });
      return {
        requestId: request.requestId,
        error: undefined,
        result: { $case: "opStatus", opStatus: answer },
      };
    },
  };
  return { controlRpc, requests };
}

describe("Connected Machine background-command reconciliation", () => {
  test("a large captured batch checks collector ownership between durable writes", async () => {
    let now = 0;
    let writes = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      await expect(
        replayConnectedCommandOutput(
          {
            readExisting: async (_op, _wait, capture) => {
              await capture([
                { sequence: "1", stream: "stdout", chunk: "first" },
                { sequence: "2", stream: "stdout", chunk: "second" },
              ]);
              throw new Error("must yield before a second write");
            },
          },
          "op",
          true,
          async () => {
            writes++;
            now = 1_000;
          },
          1_000,
        ),
      ).rejects.toThrow("claim deadline");
      expect(writes).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });
  test("a push collector relinquishes its existing claim budget even while replay advances", async () => {
    let reads = 0;
    const clock = spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(1_000);
    try {
      await expect(
        replayConnectedCommandOutput(
          {
            readExisting: async () => {
              reads++;
              return {
                status: "running",
                opId: "op",
                stdout: new Uint8Array(),
                stderr: new Uint8Array(),
                heals: 0,
                startRetries: 0,
                replyBytes: 0,
                replaySequence: String(reads),
              };
            },
          },
          "op",
          true,
          async () => {},
          1_000,
        ),
      ).rejects.toThrow("claim deadline");
      expect(reads).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });
  for (const mode of ["empty", "duplicate", "capture-failure", "running"] as const) {
    test(`replay preserves ${mode} boundaries without claiming terminal completion`, async () => {
      let reads = 0;
      const reader = {
        readExisting: async (
          _id: string,
          _wait: number,
          capture: Parameters<
            Parameters<typeof replayConnectedCommandOutput>[0]["readExisting"]
          >[2],
        ) => {
          reads += 1;
          await capture(
            mode === "empty" ? [] : [{ sequence: "1", stream: "stdout", chunk: "part" }],
          );
          return { status: "running", replaySequence: mode === "empty" ? "0" : "1" };
        },
      } as unknown as Parameters<typeof replayConnectedCommandOutput>[0];
      const result = replayConnectedCommandOutput(
        reader,
        "durable-op",
        mode !== "running",
        async () => {
          if (mode === "capture-failure") throw new Error("capture failed");
        },
        Date.now() + 60_000,
      );
      if (mode === "running") await result;
      else
        await expect(result).rejects.toThrow(
          mode === "capture-failure" ? "capture failed" : "exit frontier",
        );
      expect(reads).toBe(mode === "duplicate" ? 2 : 1);
    });
  }

  test("completed output drains successive retained batches through one reader before settlement", async () => {
    const captured: string[] = [];
    let reads = 0;
    const reader = {
      readExisting: async (
        opId: string,
        _wait: number,
        capture: (
          frames: Array<{ sequence: string; stream: "stdout"; chunk: string }>,
        ) => Promise<void>,
      ) => {
        expect(opId).toBe("durable-op");
        reads += 1;
        await capture([{ sequence: String(reads), stream: "stdout", chunk: "part" }]);
        return reads === 5
          ? { status: "completed", outcome: {}, replaySequence: String(reads) }
          : { status: "running", replaySequence: String(reads) };
      },
    } as unknown as Parameters<typeof replayConnectedCommandOutput>[0];
    await replayConnectedCommandOutput(
      reader,
      "durable-op",
      true,
      async (frames) => {
        captured.push(...frames.map((frame) => frame.sequence));
      },
      Date.now() + 60_000,
    );
    expect(captured).toEqual(["1", "2", "3", "4", "5"]);
    expect(reads).toBe(5);
  });

  test("terminal replay advances across progress-only batches before the exit frame", async () => {
    let reads = 0;
    const reader = {
      readExisting: async (_id: string, _wait: number, capture: (frames: []) => Promise<void>) => {
        reads += 1;
        await capture([]);
        return reads === 4
          ? { status: "completed", outcome: {}, replaySequence: "3073" }
          : { status: "running", replaySequence: String(reads * 1024) };
      },
    } as unknown as Parameters<typeof replayConnectedCommandOutput>[0];
    await replayConnectedCommandOutput(
      reader,
      "quiet-completed-command",
      true,
      async () => {},
      Date.now() + 60_000,
    );
    expect(reads).toBe(4);
  });

  test("runner failure remains typed with zero exit even when cancellation or timeout also occurred", () => {
    for (const failureCode of ["OP_OVERFLOW", "OP_PIPE_IO", "OP_SPOOL_IO"]) {
      expect(
        connectedCommandProofFromStatus(
          status(OpState.OP_STATE_COMPLETE, {
            exit: {
              exitCode: 0,
              cancelled: true,
              timedOut: true,
              durationMs: "1",
              totals: {},
              digests: {},
              failureCode,
              failureDetail: { retained_bytes: "1024" },
            },
          }),
          new Date(),
        ),
      ).toMatchObject({ outcome: "exited", exitCode: 0, reason: `op_failure_${failureCode}` });
    }
  });

  test("running commands query only the immutable launch subject with epoch zero", async () => {
    const { controlRpc, requests } = rpc(status(OpState.OP_STATE_RUNNING));

    expect(await probeConnectedMachineBackgroundCommand(claim("running"), controlRpc, 4_000)).toBe(
      null,
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      subject:
        "agent.66666666-6666-4666-8666-666666666666.77777777-7777-4777-8777-777777777777.connection.launch-instance.rpc",
      timeoutMs: 4_000,
      request: {
        epoch: 0,
        op: { $case: "opQuery", opQuery: { opId: "durable-op" } },
      },
    });
  });

  test("stopping commands issue exact idempotent OpCancel and classify its terminal exit", async () => {
    const observedAt = new Date("2026-08-23T00:00:00.000Z");
    const { controlRpc, requests } = rpc(
      status(OpState.OP_STATE_COMPLETE, {
        exit: {
          exitCode: -1,
          timedOut: false,
          cancelled: true,
          durationMs: "25",
          digests: {},
          totals: {},
          failureCode: "",
          failureDetail: {},
        },
      }),
    );

    expect(
      await probeConnectedMachineBackgroundCommand(
        claim("stopping"),
        controlRpc,
        5_000,
        observedAt,
      ),
    ).toEqual({
      outcome: "exited",
      exitCode: -1,
      reason: "op_cancelled",
      observedAt,
    } satisfies ConnectedMachineBackgroundCommandProof);
    expect(requests[0]?.request).toMatchObject({
      epoch: 0,
      op: { $case: "opCancel", opCancel: { opId: "durable-op" } },
    });
  });

  test("typed runner loss remains loss proof instead of being rebound or replayed", () => {
    const observedAt = new Date("2026-08-23T00:00:00.000Z");
    expect(
      connectedCommandProofFromStatus(
        status(OpState.OP_STATE_LOST, {
          lostReason: OpLostReason.OP_LOST_REASON_AGENT_RESTARTED,
        }),
        observedAt,
      ),
    ).toEqual({
      outcome: "lost",
      exitCode: null,
      reason: "op_lost_agent_restarted",
      observedAt,
    });
  });

  test("a command lost to a machine restart says so, and unknown reasons stay unspecified", () => {
    const observedAt = new Date("2026-12-22T00:00:00.000Z");
    expect(
      connectedCommandProofFromStatus(
        status(OpState.OP_STATE_LOST, {
          lostReason: OpLostReason.OP_LOST_REASON_MACHINE_RESTARTED,
        }),
        observedAt,
      ),
    ).toEqual({
      outcome: "lost",
      exitCode: null,
      reason: "op_lost_machine_restarted",
      observedAt,
    });
    // A newer runner's reason this release does not know.
    expect(
      connectedCommandProofFromStatus(
        status(OpState.OP_STATE_LOST, { lostReason: 99 as OpLostReason }),
        observedAt,
      ),
    ).toMatchObject({ outcome: "lost", reason: "op_lost_unspecified" });
  });

  test("a malformed complete status is never accepted as physical proof", () => {
    expect(() =>
      connectedCommandProofFromStatus(status(OpState.OP_STATE_COMPLETE), new Date()),
    ).toThrow("completed without an exit record");
  });

  test("every loss reason a runner can report is classified and counted by name", () => {
    const values = Object.values(OpLostReason).filter(
      (value): value is OpLostReason => typeof value === "number",
    );
    // A runner reason added to the protocol fails here until it is classified.
    expect(
      Object.fromEntries(
        values.map((value) => [OpLostReason[value], connectedCommandLostReason(value)]),
      ),
    ).toEqual({
      OP_LOST_REASON_UNSPECIFIED: "op_lost_unspecified",
      OP_LOST_REASON_EVICTED: "op_lost_evicted",
      OP_LOST_REASON_AGENT_RESTARTED: "op_lost_agent_restarted",
      OP_LOST_REASON_RELEASED: "op_lost_unspecified",
      OP_LOST_REASON_MACHINE_RESTARTED: "op_lost_machine_restarted",
    });
    for (const value of values) {
      expect(CONNECTED_COMMAND_LOSS_REASONS).toContain(connectedCommandLostReason(value));
    }
  });
});
