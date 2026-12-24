import { describe, expect, test } from "bun:test";
import type { Tool } from "@openai/agents";
import { shell } from "@openai/agents/sandbox";
import {
  ErrorCode,
  OpFrame,
  type ControlRequest,
  type ControlResponse,
  type ExecRequest,
} from "@opengeni/agent-proto";
import { createStaticSecretResolver } from "@opengeni/vaults/testing";
import { SelfhostedControlError, type ControlRpc } from "../src/sandbox/selfhosted/control-rpc";
import {
  FakeOpRunner,
  InMemoryOpStreamTransport,
  type FakeOpScript,
} from "../src/sandbox/selfhosted/op-testing";
import { OP_STREAM_EARLY_YIELD_GRACE_MS } from "../src/sandbox/selfhosted/op-stream/types";
import { SELFHOSTED_BACKGROUND_MAX_YIELD_MS } from "../src/sandbox/selfhosted/session/constants";
import { SelfhostedSession } from "../src/sandbox/selfhosted/session";
import {
  type SelfhostedBackgroundCommandAdoption,
  type SelfhostedSessionDeps,
} from "../src/sandbox/selfhosted/session/types";
import { SandboxChannelAService } from "../src/sandbox/channel-a";
import { RoutingSandboxSession } from "../src/sandbox/routing/routing-session";
import { COMMAND_FINISH_FLOOR_MS } from "../src/sandbox/turn-tool-cancellation/model-wait";
import { createTurnToolCancellationController } from "../src/sandbox/turn-tool-cancellation";
import { TurnSandboxCommandCancelledError } from "../src/sandbox/turn-tool-cancellation/types";

const WORKSPACE = "remote-custody-workspace";
const AGENT = "remote-custody-agent";
const CONNECTION = "remote-custody-connection";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean, description: string): Promise<void> {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    if (predicate()) return;
    await Bun.sleep(2);
  }
  throw new Error(`timed out waiting for ${description}`);
}

async function remainsPending(promise: Promise<unknown>): Promise<boolean> {
  return await Promise.race([
    promise.then(
      () => false,
      () => false,
    ),
    Bun.sleep(25).then(() => true),
  ]);
}

function makeRig(input: {
  beforeRequest?: (request: ControlRequest) => void | Promise<void>;
  /** Answer a request the fake runner does not serve (a file write). */
  answerRequest?: (request: ControlRequest) => ControlResponse | undefined;
  defaultScript?: (exec: ExecRequest, opId: string) => FakeOpScript | Promise<FakeOpScript>;
  withOpStream?: boolean;
  sessionDeps?: Pick<
    SelfhostedSessionDeps,
    "adoptBackgroundCommand" | "resolveOperationAdmission" | "execTimeoutMs"
  >;
}) {
  const transport = new InMemoryOpStreamTransport();
  const runner = new FakeOpRunner({
    transport,
    workspaceId: WORKSPACE,
    agentId: AGENT,
    connectionInstanceId: CONNECTION,
    ...(input.defaultScript ? { defaultScript: input.defaultScript } : {}),
  });
  const requests: ControlRequest[] = [];
  const controlRpc: ControlRpc = {
    request: async (subject, request, options) => {
      requests.push(request);
      await input.beforeRequest?.(request);
      return input.answerRequest?.(request) ?? (await runner.request(subject, request, options));
    },
  };
  const session = new SelfhostedSession({
    workspaceId: WORKSPACE,
    workspaceRoot: "/workspace",
    agentId: AGENT,
    connectionInstanceId: CONNECTION,
    relay: { host: "relay.test", tls: true },
    controlRpc,
    timeoutMs: 100,
    execTimeoutMs: 5_000,
    retryClock: { sleep: async () => {}, jitter: () => 0.5 },
    ...(input.withOpStream === false
      ? {}
      : {
          opStream: {
            transport,
            ackIntervalMs: 10,
            silenceTimeoutMs: 100,
            reconnectHoldMs: 600,
          },
        }),
    ...input.sessionDeps,
  });
  return { transport, runner, requests, session };
}

function sdkExec(
  controller: ReturnType<typeof createTurnToolCancellationController>,
  session: SelfhostedSession,
): Extract<Tool<unknown>, { type: "function" }> {
  const exec = shell({ configureTools: (tools) => controller.wrapTools(tools, session) })
    .clone()
    .bind(session)
    .tools()
    .find(
      (tool): tool is Extract<Tool<unknown>, { type: "function" }> =>
        tool.type === "function" && tool.name === "exec_command",
    );
  if (!exec) throw new Error("SDK shell did not expose exec_command");
  return exec;
}

function opIdFromStart(request: ControlRequest): string | null {
  return request.op?.$case === "opStart" ? request.requestId : null;
}

function machineOfflineError(): SelfhostedControlError {
  return new SelfhostedControlError({
    message: "machine offline",
    code: ErrorCode.ERROR_CODE_AGENT_OFFLINE,
    reason: "agent_offline",
    retryable: false,
    agentOffline: true,
  });
}

describe("remote synchronous command custody", () => {
  test("a command whose machine stops answering fails alone and does not hold the turn open", async () => {
    let machineAnswers = true;
    const adoptions: SelfhostedBackgroundCommandAdoption[] = [];
    const commandId = "22222222-2222-4222-8222-222222222222";
    const opId = "machine_went_away:0";
    const rig = makeRig({
      beforeRequest: (request) => {
        if (request.op?.$case === "opStart") {
          machineAnswers = false;
          return;
        }
        if (!machineAnswers) throw machineOfflineError();
      },
      defaultScript: () => ({ frames: [], live: true, holdUntilCancel: true }),
      sessionDeps: {
        execTimeoutMs: 0,
        adoptBackgroundCommand: async (input) => {
          adoptions.push(input);
          return { commandId };
        },
      },
    });
    const controller = createTurnToolCancellationController();
    const result = await sdkExec(controller, rig.session).invoke(
      {} as never,
      JSON.stringify({ cmd: "long running command" }),
      {
        toolCall: {
          type: "function_call",
          callId: "machine_went_away",
          name: "exec_command",
          arguments: "{}",
        },
      },
    );

    expect(result).toContain("machine offline");
    expect(adoptions).toEqual([
      {
        controlWorkspaceId: WORKSPACE,
        enrollmentId: AGENT,
        connectionInstanceId: CONNECTION,
        opId,
        command: "long running command",
        abandoned: true,
      },
    ]);
    // The turn finishes while the machine is still unreachable: the ledger,
    // not this turn, now owns stopping the command.
    const drain = controller.waitForQuiescence();
    expect(await remainsPending(drain)).toBe(false);
    await drain;
    expect(rig.runner.starts.map((start) => start.opId)).toEqual([opId]);
    expect(rig.runner.runs.get(opId)?.exit.cancelled).toBe(false);
    machineAnswers = true;
    await rig.session.cancelExecCommand(opId);
  });

  test("an unreachable command stays with the turn when the ledger cannot record it", async () => {
    let machineAnswers = true;
    let adoptionAttempts = 0;
    const opId = "unrecorded_unreachable:0";
    const rig = makeRig({
      beforeRequest: (request) => {
        if (request.op?.$case === "opStart") {
          machineAnswers = false;
          return;
        }
        if (!machineAnswers) throw machineOfflineError();
      },
      defaultScript: () => ({ frames: [], live: true, holdUntilCancel: true }),
      sessionDeps: {
        execTimeoutMs: 0,
        adoptBackgroundCommand: async () => {
          adoptionAttempts++;
          throw new Error("ledger unavailable");
        },
      },
    });
    const controller = createTurnToolCancellationController();
    const result = await sdkExec(controller, rig.session).invoke(
      {} as never,
      JSON.stringify({ cmd: "long running command" }),
      {
        toolCall: {
          type: "function_call",
          callId: "unrecorded_unreachable",
          name: "exec_command",
          arguments: "{}",
        },
      },
    );

    expect(result).toContain("machine offline");
    expect(adoptionAttempts).toBe(1);
    const drain = controller.waitForQuiescence();
    expect(await remainsPending(drain)).toBe(true);
    machineAnswers = true;
    await drain;
    expect(rig.runner.runs.get(opId)?.exit.cancelled).toBe(true);
  });

  test.each(["unreachable", "blocked"] as const)(
    "finalization retries durable custody independently of transport state: %s",
    async (transportState) => {
      let machineAnswers = true;
      let finalizing = false;
      let adoptionAttempts = 0;
      const blockTransport = deferred();
      const commitCustody = deferred();
      const adoptions: SelfhostedBackgroundCommandAdoption[] = [];
      const opId = `retry_custody_${transportState}:0`;
      const rig = makeRig({
        beforeRequest: async (request) => {
          if (request.op?.$case === "opStart") {
            machineAnswers = false;
            return;
          }
          if (finalizing && transportState === "blocked") await blockTransport.promise;
          if (!machineAnswers) throw machineOfflineError();
        },
        defaultScript: () => ({ frames: [], live: true, holdUntilCancel: true }),
        sessionDeps: {
          execTimeoutMs: 0,
          adoptBackgroundCommand: async (input) => {
            adoptionAttempts++;
            if (!finalizing) throw new Error("ledger temporarily unavailable");
            adoptions.push(input);
            await commitCustody.promise;
            return { commandId: "33333333-3333-4333-8333-333333333333" };
          },
        },
      });
      const controller = createTurnToolCancellationController();
      try {
        const result = await sdkExec(controller, rig.session).invoke(
          {} as never,
          JSON.stringify({ cmd: "long running command" }),
          {
            toolCall: {
              type: "function_call",
              callId: `retry_custody_${transportState}`,
              name: "exec_command",
              arguments: "{}",
            },
          },
        );
        expect(result).toContain("machine offline");
        expect(adoptionAttempts).toBe(1);
        finalizing = true;
        const drain = controller.waitForQuiescence();
        await waitFor(() => adoptions.length === 1, "finalizer custody retry");
        expect(await remainsPending(drain)).toBe(true);
        commitCustody.resolve();
        expect(await remainsPending(drain)).toBe(false);
        await drain;
        expect(adoptions).toEqual([
          {
            controlWorkspaceId: WORKSPACE,
            enrollmentId: AGENT,
            connectionInstanceId: CONNECTION,
            opId,
            command: "long running command",
            abandoned: true,
          },
        ]);
        expect(rig.runner.starts.map((start) => start.opId)).toEqual([opId]);
        expect(rig.runner.runs.get(opId)?.exit.cancelled).toBe(false);
        expect(rig.runner.runs.get(opId)?.finalAcked).toBe(false);
      } finally {
        machineAnswers = true;
        blockTransport.resolve();
        commitCustody.resolve();
        await rig.session.cancelExecCommand(opId);
        await controller.waitForQuiescence();
      }
    },
  );

  test.each(["synchronous", "model"] as const)(
    "trusted local admission refusal settles an unstarted %s command with no RPC",
    async (mode) => {
      let admissionCalls = 0;
      const rig = makeRig({
        sessionDeps: {
          resolveOperationAdmission: async () => {
            admissionCalls++;
            return null;
          },
        },
      });
      const controller = createTurnToolCancellationController();

      if (mode === "synchronous") {
        await expect(
          controller.runSandboxCommandSynchronous(rig.session, { cmd: "must not start" }),
        ).rejects.toThrow("no authoritative live runner connection");
      } else {
        const result = await sdkExec(controller, rig.session).invoke(
          {} as never,
          JSON.stringify({ cmd: "must not start" }),
          {
            toolCall: {
              type: "function_call",
              callId: "unstarted_model",
              name: "exec_command",
              arguments: "{}",
            },
          },
        );
        expect(result).toContain("no authoritative live runner connection");
      }

      const drain = controller.waitForQuiescence();
      expect(await remainsPending(drain)).toBe(false);
      await drain;
      expect(admissionCalls).toBe(1);
      expect(rig.requests).toEqual([]);
      expect(rig.runner.starts).toEqual([]);
      expect(rig.runner.runs.size).toBe(0);
      expect(rig.transport.decodedAcks()).toEqual([]);
    },
  );

  test.each(["synchronous", "model"] as const)(
    "missing op-stream settles an unstarted %s command with no RPC",
    async (mode) => {
      const rig = makeRig({ withOpStream: false });
      const controller = createTurnToolCancellationController();
      const message = "streaming command protocol required for exec";

      if (mode === "synchronous") {
        await expect(
          controller.runSandboxCommandSynchronous(rig.session, { cmd: "must not start" }),
        ).rejects.toThrow(message);
      } else {
        const result = await sdkExec(controller, rig.session).invoke(
          {} as never,
          JSON.stringify({ cmd: "must not start" }),
          {
            toolCall: {
              type: "function_call",
              callId: "unstarted_missing_stream",
              name: "exec_command",
              arguments: "{}",
            },
          },
        );
        expect(result).toContain(message);
      }

      const drain = controller.waitForQuiescence();
      expect(await remainsPending(drain)).toBe(false);
      await drain;
      expect(rig.requests).toEqual([]);
      expect(rig.runner.starts).toEqual([]);
      expect(rig.runner.runs.size).toBe(0);
      expect(rig.transport.decodedAcks()).toEqual([]);
    },
  );

  test("failed durable transfer keeps exact cleanup joined until cancellation recovers", async () => {
    let cancellationAvailable = false;
    let adoptionAttempts = 0;
    const rig = makeRig({
      beforeRequest: (request) => {
        if (request.op?.$case === "opCancel" && !cancellationAvailable) {
          throw new Error("cancellation receipt unavailable");
        }
      },
      defaultScript: () => ({
        frames: [{ channel: "stdout", bytes: "retained during failed transfer" }],
        live: true,
        holdUntilCancel: true,
      }),
      sessionDeps: {
        execTimeoutMs: 0,
        adoptBackgroundCommand: async () => {
          adoptionAttempts++;
          throw new Error("adoption did not commit");
        },
      },
    });
    const controller = createTurnToolCancellationController();
    const opId = "failed_transfer:0";
    try {
      const result = await sdkExec(controller, rig.session).invoke(
        {} as never,
        JSON.stringify({ cmd: "long running command", yield_time_ms: 1 }),
        {
          toolCall: {
            type: "function_call",
            callId: "failed_transfer",
            name: "exec_command",
            arguments: "{}",
          },
        },
      );
      expect(result).toContain("cancellation receipt unavailable");
      expect(adoptionAttempts).toBe(1);
      expect(rig.runner.starts.map((start) => start.opId)).toEqual([opId]);
      expect(rig.runner.runs.get(opId)?.exit.cancelled).toBe(false);

      const drain = controller.waitForQuiescence();
      expect(await remainsPending(drain)).toBe(true);
      expect(rig.runner.runs.get(opId)?.exit.cancelled).toBe(false);
      cancellationAvailable = true;
      await drain;

      const run = rig.runner.runs.get(opId)!;
      expect(run.exit.cancelled).toBe(true);
      expect(run.startCount).toBe(1);
      expect(run.finalAcked).toBe(false);
      expect(run.acks.some((ack) => ack.final)).toBe(false);
      expect(run.frames.some((frame) => frame.body?.$case === "data")).toBe(true);
      expect(
        rig.requests
          .filter((request) => request.op?.$case === "opCancel")
          .every(
            (request) => request.op?.$case === "opCancel" && request.op.opCancel.opId === opId,
          ),
      ).toBe(true);
      expect(rig.runner.starts).toHaveLength(1);
    } finally {
      cancellationAvailable = true;
      await rig.session.cancelExecCommand(opId);
    }
  });

  test("a failed hand-off on a machine that went away ends the call and does not hold the turn open", async () => {
    let offline = false;
    const adoptions: SelfhostedBackgroundCommandAdoption[] = [];
    const rig = makeRig({
      beforeRequest: async () => {
        if (!offline) return;
        await Bun.sleep(5);
        throw machineOfflineError();
      },
      defaultScript: () => ({ frames: [], live: true, holdUntilCancel: true }),
      sessionDeps: {
        execTimeoutMs: 0,
        adoptBackgroundCommand: async (input) => {
          adoptions.push(input);
          if (adoptions.length === 1) {
            offline = true;
            throw new Error("adoption did not commit");
          }
          return { commandId: "55555555-5555-4555-8555-555555555555" };
        },
      },
    });
    const controller = createTurnToolCancellationController();
    const opId = "handoff_offline:0";
    try {
      const call = sdkExec(controller, rig.session).invoke(
        {} as never,
        JSON.stringify({ cmd: "long running command", yield_time_ms: 1 }),
        {
          toolCall: {
            type: "function_call",
            callId: "handoff_offline",
            name: "exec_command",
            arguments: "{}",
          },
        },
      );
      const result = await Promise.race([call, Bun.sleep(4_000).then(() => "still waiting")]);
      expect(result).not.toBe("still waiting");
      expect(result).toContain("offline");
      // The command may still run there, so stopping it is left to the durable record.
      expect(adoptions).toHaveLength(2);
      expect(adoptions[1]).toMatchObject({ abandoned: true });
      expect(await remainsPending(controller.waitForQuiescence())).toBe(false);
      expect(rig.runner.starts.map((start) => start.opId)).toEqual([opId]);
    } finally {
      offline = false;
      await rig.session.cancelExecCommand(opId);
    }
  });

  test("finalization hands off an unresolved protocol failure without waiting for cancellation", async () => {
    let finalizing = false;
    let cancellationAvailable = false;
    const adoptions: SelfhostedBackgroundCommandAdoption[] = [];
    const opId = "protocol_failure:0";
    const rig = makeRig({
      beforeRequest: (request) => {
        if (request.op?.$case === "opCancel" && !cancellationAvailable) {
          throw new Error("cancellation receipt unavailable");
        }
      },
      defaultScript: () => ({ frames: [], live: true, holdUntilCancel: true }),
      sessionDeps: {
        execTimeoutMs: 0,
        adoptBackgroundCommand: async (input) => {
          if (!finalizing) throw new Error("adoption did not commit");
          adoptions.push(input);
          return { commandId: "44444444-4444-4444-8444-444444444444" };
        },
      },
    });
    const controller = createTurnToolCancellationController();
    try {
      const result = await sdkExec(controller, rig.session).invoke(
        {} as never,
        JSON.stringify({ cmd: "long running command", yield_time_ms: 1 }),
        {
          toolCall: {
            type: "function_call",
            callId: "protocol_failure",
            name: "exec_command",
            arguments: "{}",
          },
        },
      );
      expect(result).toContain("cancellation receipt unavailable");
      finalizing = true;
      const drain = controller.waitForQuiescence();
      expect(await remainsPending(drain)).toBe(false);
      await drain;
      expect(adoptions).toEqual([
        {
          controlWorkspaceId: WORKSPACE,
          enrollmentId: AGENT,
          connectionInstanceId: CONNECTION,
          opId,
          command: "long running command",
          abandoned: true,
        },
      ]);
      expect(rig.runner.starts).toHaveLength(1);
      expect(rig.runner.runs.get(opId)?.exit.cancelled).toBe(false);
      expect(rig.runner.runs.get(opId)?.finalAcked).toBe(false);
    } finally {
      cancellationAvailable = true;
      await rig.session.cancelExecCommand(opId);
      await controller.waitForQuiescence();
    }
  });

  test("pending durable transfer stays joined without cancelling a committed background command", async () => {
    const adoptionStarted = deferred();
    const releaseAdoption = deferred();
    let adoptionCommits = 0;
    const commandId = "11111111-1111-4111-8111-111111111111";
    const opId = "committed_transfer:0";
    const rig = makeRig({
      defaultScript: () => ({ frames: [], live: true, holdUntilCancel: true }),
      sessionDeps: {
        execTimeoutMs: 0,
        adoptBackgroundCommand: async () => {
          adoptionStarted.resolve();
          await releaseAdoption.promise;
          adoptionCommits++;
          return { commandId };
        },
      },
    });
    const controller = createTurnToolCancellationController();
    const invocation = sdkExec(controller, rig.session).invoke(
      {} as never,
      JSON.stringify({ cmd: "long running command", yield_time_ms: 1 }),
      {
        toolCall: {
          type: "function_call",
          callId: "committed_transfer",
          name: "exec_command",
          arguments: "{}",
        },
      },
    );
    await adoptionStarted.promise;
    const drain = controller.waitForQuiescence();
    expect(await remainsPending(drain)).toBe(true);
    expect(rig.requests.some((request) => request.op?.$case === "opCancel")).toBe(false);
    releaseAdoption.resolve();
    const result = await invocation;
    await drain;

    expect(result).toContain(`command ID ${commandId}`);
    expect(adoptionCommits).toBe(1);
    expect(rig.runner.starts.map((start) => start.opId)).toEqual([opId]);
    expect(rig.runner.runs.get(opId)?.exit.cancelled).toBe(false);
    expect(rig.requests.some((request) => request.op?.$case === "opCancel")).toBe(false);
    expect(rig.runner.runs.get(opId)?.finalAcked).toBe(false);
    await rig.session.cancelExecCommand(opId);
  });

  test("recovers exact terminal output after an observation transport loss without restarting", async () => {
    let failFirstAttach = true;
    const rig = makeRig({
      beforeRequest: (request) => {
        if (request.op?.$case === "opAttach" && failFirstAttach) {
          failFirstAttach = false;
          throw new Error("temporary attach loss");
        }
      },
      defaultScript: () => ({
        frames: [
          { channel: "stdout", bytes: "recovered stdout\n" },
          { channel: "stderr", bytes: "recovered stderr\n" },
        ],
        exit: { exitCode: 0 },
      }),
    });
    const controller = createTurnToolCancellationController();

    const result = await controller.runSandboxCommandSynchronous(rig.session, {
      cmd: "print captured output",
    });
    await controller.waitForQuiescence();

    expect(result).toMatchObject({
      stdout: "recovered stdout\n",
      stderr: "recovered stderr\n",
      exitCode: 0,
    });
    expect(rig.runner.starts).toHaveLength(1);
    const opId = rig.runner.starts[0]!.opId;
    expect(rig.requests.filter((request) => request.op?.$case === "opAttach")).not.toHaveLength(0);
    expect(rig.requests.map(opIdFromStart).filter((id): id is string => id !== null)).toEqual([
      opId,
    ]);
    expect(rig.runner.runs.get(opId)?.finalAcked).toBe(false);
    expect(rig.runner.runs.get(opId)?.acks.some((ack) => ack.final)).toBe(false);
  });

  test.each([false, true])(
    "keeps quiescence closed after lost observation until the same op is terminal (cancelled first: %s)",
    async (cancelBeforeFirstAttachReturns) => {
      const firstAttachEntered = deferred();
      const firstAttachRelease = deferred();
      let failAttachments = true;
      let attachCount = 0;
      const rig = makeRig({
        beforeRequest: async (request) => {
          if (request.op?.$case !== "opAttach") return;
          attachCount += 1;
          if (cancelBeforeFirstAttachReturns && attachCount === 1) {
            firstAttachEntered.resolve();
            await firstAttachRelease.promise;
          }
          if (failAttachments)
            throw new SelfhostedControlError({
              message: "observer temporarily unavailable",
              code: ErrorCode.ERROR_CODE_AGENT_OFFLINE,
              reason: "agent_offline",
              retryable: false,
              agentOffline: true,
            });
        },
        defaultScript: () => ({
          frames: [{ channel: "stdout", bytes: "retained-before-terminal" }],
          live: true,
          holdUntilCancel: true,
        }),
      });
      const abort = new AbortController();
      const controller = createTurnToolCancellationController(abort.signal);
      const operation = controller.runSandboxCommandSynchronous(rig.session, {
        cmd: "long running command",
      });
      void operation.catch(() => undefined);

      await waitFor(() => rig.runner.starts.length === 1, "the original OpStart");
      const opId = rig.runner.starts[0]!.opId;
      if (cancelBeforeFirstAttachReturns) {
        await firstAttachEntered.promise;
        abort.abort(new Error("cancelled while attach was pending"));
        const drain = controller.waitForQuiescence();
        firstAttachRelease.resolve();
        await expect(operation).rejects.toBeInstanceOf(TurnSandboxCommandCancelledError);
        await waitFor(
          () => rig.runner.runs.get(opId)?.exit.cancelled === true,
          "runner cancellation of the accepted op",
        );
        expect(await remainsPending(drain)).toBe(true);
        failAttachments = false;
        await drain;
      } else {
        await expect(operation).rejects.toThrow("observer temporarily unavailable");
        abort.abort(new Error("cancelled after observation loss"));
        const drain = controller.waitForQuiescence();
        await waitFor(
          () => rig.runner.runs.get(opId)?.exit.cancelled === true,
          "runner cancellation of the accepted op",
        );
        expect(await remainsPending(drain)).toBe(true);
        failAttachments = false;
        await drain;
      }

      const run = rig.runner.runs.get(opId)!;
      expect(rig.runner.starts.map((start) => start.opId)).toEqual([opId]);
      expect(rig.requests.filter((request) => request.op?.$case === "opStart")).toHaveLength(1);
      expect(
        rig.requests
          .filter((request) => request.op?.$case === "opAttach")
          .every(
            (request) => request.op?.$case === "opAttach" && request.op.opAttach.opId === opId,
          ),
      ).toBe(true);
      expect(run.exit.cancelled).toBe(true);
      expect(run.finalAcked).toBe(false);
      expect(run.acks.some((ack) => ack.final)).toBe(false);
      expect(run.frames.some((frame) => frame.body?.$case === "data")).toBe(true);
    },
  );

  test("model exec keeps the same remote custody after its initial observer fails", async () => {
    let failAttachments = true;
    const rig = makeRig({
      beforeRequest: (request) => {
        if (request.op?.$case === "opAttach" && failAttachments) {
          throw new Error("model command observer unavailable");
        }
      },
      defaultScript: () => ({
        frames: [{ channel: "stdout", bytes: "model command retained" }],
        live: true,
        holdUntilCancel: true,
      }),
    });
    const abort = new AbortController();
    const controller = createTurnToolCancellationController(abort.signal);
    const execTool = {
      type: "function" as const,
      name: "exec_command",
      description: "test exec command",
      parameters: { type: "object", properties: {}, additionalProperties: true },
      strict: false,
      needsApproval: async () => false,
      invoke: async (_context: unknown, input: string) =>
        await rig.session.exec(JSON.parse(input) as { cmd: string }),
    };
    const [wrapped] = controller.wrapTools([execTool], rig.session);
    const invocation = wrapped!.invoke({} as never, JSON.stringify({ cmd: "long command" }));
    await expect(invocation).rejects.toThrow("model command observer unavailable");

    const opId = rig.runner.starts[0]!.opId;
    abort.abort(new Error("turn ended after observer loss"));
    const drain = controller.waitForQuiescence();
    await waitFor(
      () => rig.runner.runs.get(opId)?.exit.cancelled === true,
      "runner cancellation of the model command",
    );
    expect(await remainsPending(drain)).toBe(true);
    failAttachments = false;
    await drain;

    expect(rig.runner.starts.map((start) => start.opId)).toEqual([opId]);
    expect(rig.runner.runs.get(opId)?.finalAcked).toBe(false);
    expect(rig.runner.runs.get(opId)?.acks.some((ack) => ack.final)).toBe(false);
  });

  test.each([
    { exitCode: 0, stdout: "complete output", stderr: "" },
    { exitCode: 7, stdout: "partial output", stderr: "command failed" },
  ])("preserves uncancelled terminal result $exitCode", async ({ exitCode, stdout, stderr }) => {
    const rig = makeRig({
      defaultScript: () => ({
        frames: [
          ...(stdout ? [{ channel: "stdout" as const, bytes: stdout }] : []),
          ...(stderr ? [{ channel: "stderr" as const, bytes: stderr }] : []),
        ],
        exit: { exitCode },
      }),
    });
    const controller = createTurnToolCancellationController();

    const result = await controller.runSandboxCommandSynchronous(rig.session, {
      cmd: "finish normally",
    });
    await controller.waitForQuiescence();

    expect(result).toMatchObject({ stdout, stderr, exitCode });
    expect(rig.runner.starts).toHaveLength(1);
    expect(rig.runner.runs.get(rig.runner.starts[0]!.opId)?.finalAcked).toBe(false);
  });

  test.each([0, 7])(
    "cancellation wins over remote terminal exit %s before Channel-A emits an fs revision",
    async (exitCode) => {
      let finalOpId: string | null = null;
      const heldFrames: Array<{ subject: string; payload: Uint8Array }> = [];
      let releaseFinalFrames = false;
      const rig = makeRig({
        defaultScript: (exec, opId) => {
          const command = exec.command.join(" ");
          if (command.includes("base64 -d >")) {
            finalOpId = opId;
            return { frames: [], exit: { exitCode } };
          }
          return command.includes("__OPENGENI_FS_CONFINED_OK__")
            ? {
                frames: [{ channel: "stdout", bytes: "__OPENGENI_FS_CONFINED_OK__" }],
                exit: { exitCode: 0 },
              }
            : { frames: [], exit: { exitCode: 0 } };
        },
      });
      const deliver = rig.transport.deliver.bind(rig.transport);
      rig.transport.deliver = (subject, payload) => {
        const frame = OpFrame.decode(payload);
        if (frame.opId === finalOpId && !releaseFinalFrames) {
          heldFrames.push({ subject, payload });
          return;
        }
        deliver(subject, payload);
      };
      const abort = new AbortController();
      const controller = createTurnToolCancellationController(abort.signal);
      const events: unknown[] = [];
      const service = new SandboxChannelAService({
        session: rig.session,
        workspaceRoot: "/workspace",
        commandRunner: (session, args) => controller.runSandboxCommandSynchronous(session, args),
        emit: async (batch) => {
          events.push(...batch);
        },
      });
      const settled = service
        .fsWrite({
          path: "target.txt",
          content: "do not report success after cancellation",
          encoding: "utf8",
          overwrite: true,
          createParents: false,
        })
        .then(
          () => ({ status: "fulfilled" as const }),
          (reason: unknown) => ({ status: "rejected" as const, reason }),
        );

      await waitFor(() => finalOpId !== null && heldFrames.length > 0, "held terminal frames");
      const originalOpId = finalOpId!;
      abort.abort(new Error("filesystem operation cancelled"));
      await waitFor(
        () =>
          rig.requests.some(
            (request) =>
              request.op?.$case === "opCancel" && request.op.opCancel.opId === originalOpId,
          ),
        "OpCancel for the original filesystem command",
      );
      await waitFor(
        () => (rig.runner.runs.get(originalOpId)?.attachCount ?? 0) >= 2,
        "same-op terminal observer",
      );
      releaseFinalFrames = true;
      for (const frame of heldFrames.splice(0)) deliver(frame.subject, frame.payload);

      const outcome = await settled;
      await controller.waitForQuiescence();
      expect(outcome.status).toBe("rejected");
      if (outcome.status === "rejected") {
        expect(outcome.reason).toBeInstanceOf(TurnSandboxCommandCancelledError);
      }
      expect(events).toEqual([]);
      expect((service as unknown as { revision: number }).revision).toBe(0);
      expect(rig.runner.starts.filter((start) => start.opId === originalOpId)).toHaveLength(1);
      expect(rig.runner.runs.get(originalOpId)?.finalAcked).toBe(false);
    },
  );
});

describe("a command that fails before its operation exists", () => {
  // Built from parts so this file holds no literal reference.
  const SECRET_REFERENCE = ["{", "{secret:Token}}"].join("");

  /** A workspace machine behind the routing session, as a turn sees it. A
   *  command with a secret reference first writes its private env file there,
   *  before the command itself is started. */
  async function routedWorkspaceMachine(failEnvFileWrite: boolean) {
    const rig = makeRig({
      beforeRequest: (request) => {
        if (request.op?.$case === "fsWrite" && failEnvFileWrite) throw machineOfflineError();
      },
      answerRequest: (request) =>
        request.op?.$case === "fsWrite"
          ? {
              requestId: request.requestId,
              result: {
                $case: "fsWrite",
                fsWrite: { bytesWritten: String(request.op.fsWrite.content.byteLength) },
              },
            }
          : undefined,
      defaultScript: () => ({ frames: [], live: true, holdUntilCancel: true }),
      sessionDeps: { execTimeoutMs: 0 },
    });
    const routing = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({
        session: rig.session as never,
        sandboxId: null,
        kind: "compute",
        leaseEpoch: 1,
        providerInstanceId: "instance",
        activeEpoch: 0,
      }),
      beforeMutation: async () => ({}),
      afterMutation: async () => undefined,
    });
    await routing.prime();
    const controller = createTurnToolCancellationController(undefined, {
      secretResolver: createStaticSecretResolver({ Token: "token-value" }),
    });
    const exec = shell({ configureTools: (tools) => controller.wrapTools(tools, routing as never) })
      .clone()
      .bind(routing as never)
      .tools()
      .find(
        (tool): tool is Extract<Tool<unknown>, { type: "function" }> =>
          tool.type === "function" && tool.name === "exec_command",
      );
    if (!exec) throw new Error("SDK shell did not expose exec_command");
    const invoke = (callId: string) =>
      exec.invoke({} as never, JSON.stringify({ cmd: `use ${SECRET_REFERENCE}` }), {
        toolCall: { type: "function_call", callId, name: "exec_command", arguments: "{}" },
      });
    return { rig, controller, invoke };
  }

  test("a failed secret delivery does not hold the turn open", async () => {
    const { rig, controller, invoke } = await routedWorkspaceMachine(true);
    const result = await invoke("secret_delivery_failed");

    expect(result).toContain("[workspace machine]");
    // The command itself was never started anywhere.
    expect(rig.runner.starts).toEqual([]);
    const drain = controller.waitForQuiescence();
    expect(await remainsPending(drain)).toBe(false);
    await drain;
  });

  test("a started command still holds the turn until it is stopped", async () => {
    const { rig, controller, invoke } = await routedWorkspaceMachine(false);
    const result = invoke("secret_delivered");
    await waitFor(() => rig.runner.starts.length === 1, "command start");
    expect(rig.runner.starts.map((start) => start.opId)).toEqual(["secret_delivered:0"]);

    const drain = controller.waitForQuiescence();
    await drain;
    // Finalization stopped the exact running operation before it settled.
    expect(rig.runner.runs.get("secret_delivered:0")?.exit.cancelled).toBe(true);
    await result.catch(() => undefined);
  });
});

describe("a Steer during a Connected Machine command's foreground wait", () => {
  const commandId = "33333333-3333-4333-8333-333333333333";
  const steerRig = (options: { adopt?: boolean; script?: FakeOpScript } = {}) => {
    const adoptions: SelfhostedBackgroundCommandAdoption[] = [];
    const rig = makeRig({
      defaultScript: () => options.script ?? { frames: [], live: true, holdUntilCancel: true },
      sessionDeps: {
        execTimeoutMs: 0,
        ...(options.adopt === false
          ? {}
          : {
              adoptBackgroundCommand: async (input: SelfhostedBackgroundCommandAdoption) => {
                adoptions.push(input);
                return { commandId };
              },
            }),
      },
    });
    // The finish floor raises the short requested wait to the full window.
    const controller = createTurnToolCancellationController();
    // The background yield the session hands the op stream, per op.
    const yields = new Map<string, number>();
    const session = rig.session as unknown as {
      execViaOpStream: (...args: unknown[]) => Promise<unknown>;
    };
    const execViaOpStream = session.execViaOpStream.bind(rig.session);
    session.execViaOpStream = async (...args: unknown[]) => {
      yields.set(args[6] as string, args[4] as number);
      return await execViaOpStream(...args);
    };
    const invoke = (callId: string, yieldTimeMs = 1000) =>
      sdkExec(controller, rig.session).invoke(
        {} as never,
        JSON.stringify({ cmd: "npm test", tty: false, yield_time_ms: yieldTimeMs }),
        { toolCall: { type: "function_call", callId, name: "exec_command", arguments: "{}" } },
      );
    return { rig, controller, invoke, adoptions, yields };
  };

  test("the Connected Machine window is the finish floor", async () => {
    expect(SELFHOSTED_BACKGROUND_MAX_YIELD_MS).toBe(COMMAND_FINISH_FLOOR_MS);
    const done: FakeOpScript = {
      frames: [{ channel: "stdout", bytes: "ok\n" }],
      exit: { exitCode: 0 },
    };
    const floored = steerRig({ script: done });
    expect(await floored.invoke("floored", 1000)).toContain("ok");
    expect(await floored.invoke("long_request", 200_000)).toContain("ok");
    expect(floored.yields.get("floored:0")).toBe(COMMAND_FINISH_FLOOR_MS);
    expect(floored.yields.get("long_request:0")).toBe(SELFHOSTED_BACKGROUND_MAX_YIELD_MS);
  });

  test("returns the background handle promptly and leaves the command running", async () => {
    const { rig, controller, invoke, adoptions } = steerRig();
    const invocation = invoke("steered_wait");
    await waitFor(() => rig.runner.starts.length === 1, "the command to start");
    expect(await remainsPending(invocation)).toBe(true);
    const steeredAt = performance.now();
    controller.setForegroundWaitYield(true);
    const result = await invocation;
    expect(performance.now() - steeredAt).toBeLessThan(5_000);
    expect(result).toContain(`command ID ${commandId}`);
    expect(adoptions.map((adoption) => adoption.opId)).toEqual(["steered_wait:0"]);
    expect(rig.runner.runs.get("steered_wait:0")?.exit.cancelled).toBe(false);
    expect(rig.requests.some((request) => request.op?.$case === "opCancel")).toBe(false);
    await controller.waitForQuiescence();
    await rig.session.cancelExecCommand("steered_wait:0");
  });

  test("a command started while a Steer waits yields after a short grace, not its window", async () => {
    const { rig, controller, invoke, adoptions } = steerRig();
    controller.setForegroundWaitYield(true);
    const startedAt = performance.now();
    const result = await invoke("already_steered");
    const waited = performance.now() - startedAt;
    expect(waited).toBeGreaterThanOrEqual(OP_STREAM_EARLY_YIELD_GRACE_MS - 50);
    expect(waited).toBeLessThan(5_000);
    expect(result).toContain(`command ID ${commandId}`);
    expect(adoptions).toHaveLength(1);
    expect(rig.runner.runs.get("already_steered:0")?.exit.cancelled).toBe(false);
    await controller.waitForQuiescence();
    await rig.session.cancelExecCommand("already_steered:0");
  });

  test("a quick command started while a Steer waits still returns its result inline", async () => {
    const { controller, invoke, adoptions } = steerRig({
      script: { frames: [{ channel: "stdout", bytes: "clean\n" }], exit: { exitCode: 0 } },
    });
    controller.setForegroundWaitYield(true);
    const result = await invoke("quick_while_steered");
    expect(result).toContain("clean");
    expect(result).not.toContain(`command ID ${commandId}`);
    expect(adoptions).toHaveLength(0);
    await controller.waitForQuiescence();
  });

  test("a withdrawn Steer does not end a later wait", async () => {
    const { rig, controller, invoke, adoptions } = steerRig();
    controller.setForegroundWaitYield(true);
    controller.setForegroundWaitYield(false);
    const invocation = invoke("withdrawn");
    await waitFor(() => rig.runner.starts.length === 1, "the command to start");
    await Bun.sleep(OP_STREAM_EARLY_YIELD_GRACE_MS + 200);
    expect(await remainsPending(invocation)).toBe(true);
    expect(adoptions).toHaveLength(0);
    // A new Steer still ends it.
    controller.setForegroundWaitYield(true);
    expect(await invocation).toContain(`command ID ${commandId}`);
    await controller.waitForQuiescence();
    await rig.session.cancelExecCommand("withdrawn:0");
  });

  test("a command without background adoption is not cut short; cancellation still stops it", async () => {
    const { rig, controller, invoke } = steerRig({ adopt: false });
    const invocation = invoke("not_backgroundable");
    await waitFor(() => rig.runner.starts.length === 1, "the command to start");
    controller.setForegroundWaitYield(true);
    await Bun.sleep(OP_STREAM_EARLY_YIELD_GRACE_MS + 200);
    expect(await remainsPending(invocation)).toBe(true);
    const drain = controller.waitForQuiescence();
    await expect(invocation).rejects.toThrow();
    await drain;
    expect(rig.runner.runs.get("not_backgroundable:0")?.exit.cancelled).toBe(true);
  });
});

describe("a worker shutdown during a Connected Machine command's foreground wait", () => {
  const commandId = "44444444-4444-4444-8444-444444444444";
  // The machine accepts the start and then answers nothing: no frames, no
  // control replies (cancel, observe, query). Production silence detection,
  // reconnect hold and control timeouts all take far longer than the few
  // seconds between WORKER_SHUTDOWN and the worker's force stop.
  const silentMachineRig = () => {
    const machineSilent = deferred();
    let silent = false;
    const transport = new InMemoryOpStreamTransport();
    const runner = new FakeOpRunner({
      transport,
      workspaceId: WORKSPACE,
      agentId: AGENT,
      connectionInstanceId: CONNECTION,
      defaultScript: () => ({ frames: [], live: true, holdUntilCancel: true }),
    });
    const requests: ControlRequest[] = [];
    const controlRpc: ControlRpc = {
      request: async (subject, request, options) => {
        requests.push(request);
        if (silent) await machineSilent.promise;
        if (request.op?.$case === "opStart") silent = true;
        return await runner.request(subject, request, options);
      },
    };
    const adoptions: SelfhostedBackgroundCommandAdoption[] = [];
    const session = new SelfhostedSession({
      workspaceId: WORKSPACE,
      workspaceRoot: "/workspace",
      agentId: AGENT,
      connectionInstanceId: CONNECTION,
      relay: { host: "relay.test", tls: true },
      controlRpc,
      timeoutMs: 30_000,
      execTimeoutMs: 120_000,
      retryClock: { sleep: async () => {}, jitter: () => 0.5 },
      opStream: { transport, ackIntervalMs: 10 },
      adoptBackgroundCommand: async (input) => {
        adoptions.push(input);
        return { commandId };
      },
    });
    const release = () => {
      silent = false;
      machineSilent.resolve();
    };
    return { runner, requests, session, adoptions, release };
  };

  test("hands a lifecycle command to the command ledger instead of waiting for the machine", async () => {
    const rig = silentMachineRig();
    const controller = createTurnToolCancellationController();
    try {
      const invocation = controller.runSandboxCommand(rig.session, {
        cmd: "download a generated file",
        yieldTimeMs: 120_000,
      });
      const invocationSettled = invocation.then(
        () => "returned",
        (error: unknown) => error,
      );
      await waitFor(() => rig.runner.starts.length === 1, "the command to start");
      const opId = rig.runner.starts[0]!.opId;
      controller.handOffRemoteOperations?.();
      const drain = controller.waitForQuiescence();
      await Promise.race([
        drain,
        Bun.sleep(2_000).then(() => {
          throw new Error("the shutdown drain waited for a silent machine");
        }),
      ]);
      expect(controller.outstandingWriters()).toEqual([]);
      expect(await invocationSettled).toBeInstanceOf(TurnSandboxCommandCancelledError);
      expect(rig.adoptions).toEqual([
        {
          controlWorkspaceId: WORKSPACE,
          enrollmentId: AGENT,
          connectionInstanceId: CONNECTION,
          opId,
          command: "download a generated file",
          abandoned: true,
        },
      ]);
    } finally {
      rig.release();
    }
  });

  test("hands a model exec_command to the command ledger before its yield window ends", async () => {
    const rig = silentMachineRig();
    const controller = createTurnToolCancellationController();
    try {
      const invocation = sdkExec(controller, rig.session)
        .invoke({} as never, JSON.stringify({ cmd: "npm test", tty: false }), {
          toolCall: {
            type: "function_call",
            callId: "shutdown_wait",
            name: "exec_command",
            arguments: "{}",
          },
        })
        .catch((error: unknown) => error);
      await waitFor(() => rig.runner.starts.length === 1, "the command to start");
      controller.handOffRemoteOperations?.();
      const drain = controller.waitForQuiescence();
      await Promise.race([
        drain,
        Bun.sleep(2_000).then(() => {
          throw new Error("the shutdown drain waited for a silent machine");
        }),
      ]);
      expect(controller.outstandingWriters()).toEqual([]);
      expect(await remainsPending(invocation)).toBe(false);
      expect(rig.adoptions.map(({ opId, abandoned }) => ({ opId, abandoned }))).toEqual([
        { opId: "shutdown_wait:0", abandoned: true },
      ]);
    } finally {
      rig.release();
    }
  });

  test("without a hand-off, cancellation still waits for the machine's exit proof", async () => {
    const rig = silentMachineRig();
    const controller = createTurnToolCancellationController();
    const invocation = controller
      .runSandboxCommand(rig.session, { cmd: "download a generated file", yieldTimeMs: 120_000 })
      .catch((error: unknown) => error);
    await waitFor(() => rig.runner.starts.length === 1, "the command to start");
    const drain = controller.waitForQuiescence();
    expect(await remainsPending(drain)).toBe(true);
    await Bun.sleep(250);
    expect(await remainsPending(drain)).toBe(true);
    expect(rig.adoptions).toEqual([]);
    rig.release();
    await drain;
    await invocation;
    expect(rig.runner.runs.get(rig.runner.starts[0]!.opId)?.exit.cancelled).toBe(true);
    expect(rig.adoptions).toEqual([]);
  });
});

describe("an abandoned direct request's Connected Machine command", () => {
  test("is still cancelled on the machine, and quiescence ends without waiting for exit proof", async () => {
    const rig = makeRig({
      defaultScript: () => ({ frames: [], live: true, holdUntilCancel: true }),
      sessionDeps: { execTimeoutMs: 0 },
    });
    const abandon = new AbortController();
    const controller = createTurnToolCancellationController(undefined, {
      abandonSignal: abandon.signal,
    });
    const invocation = sdkExec(controller, rig.session)
      .invoke({} as never, JSON.stringify({ cmd: "long running command" }), {
        toolCall: {
          type: "function_call",
          callId: "abandoned_direct",
          name: "exec_command",
          arguments: "{}",
        },
      })
      .catch((error: unknown) => error);
    await waitFor(() => rig.runner.starts.length === 1, "the command to start");
    const abandoned = new Error("direct operation abandoned");
    abandon.abort(abandoned);
    await expect(controller.waitForQuiescence()).rejects.toBe(abandoned);
    await waitFor(
      () =>
        rig.requests.some(
          (request) =>
            request.op?.$case === "opCancel" && request.op.opCancel.opId === "abandoned_direct:0",
        ),
      "OpCancel for the abandoned command",
    );
    await waitFor(
      () => rig.runner.runs.get("abandoned_direct:0")?.exit.cancelled === true,
      "the machine to stop the command",
    );
    await invocation;
  });

  test("a direct terminal exec sends its OpCancel as soon as the request is abandoned", async () => {
    const rig = makeRig({
      defaultScript: () => ({ frames: [], live: true, holdUntilCancel: true }),
      sessionDeps: { execTimeoutMs: 0 },
    });
    const abandon = new AbortController();
    const service = new SandboxChannelAService({
      session: rig.session,
      workspaceRoot: "/workspace",
      abandonSignal: abandon.signal,
    });
    // The command's own timeout is far away; only the abandonment stops it.
    const exec = service
      .terminalExec({
        command: "long running command",
        cwd: "",
        timeoutMs: 60_000,
        emitStream: false,
      })
      .catch((error: unknown) => error);
    await waitFor(() => rig.runner.starts.length === 1, "the command to start");
    const abandoned = new Error("direct operation abandoned");
    abandon.abort(abandoned);
    await waitFor(
      () => rig.requests.some((request) => request.op?.$case === "opCancel"),
      "OpCancel for the abandoned command",
    );
    expect(await exec).toBe(abandoned);
  });
});
