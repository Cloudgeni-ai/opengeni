import { describe, expect, spyOn, test } from "bun:test";
import { type ControlRequest, type ControlResponse } from "@opengeni/agent-proto";
import {
  FakeOpRunner,
  type FakeOpScript,
  InMemoryOpStreamTransport,
  timeoutAgentError,
  agentErrorToControlError,
  type ControlRpc,
  githubGatewayRequestEnvironment,
} from "@opengeni/runtime/sandbox";
import {
  executeRunOnSelfhostedMachine,
  GH_BLOCKED_ON_OLDER_CONNECTOR,
  type RunOnOp,
  type RunOnResult,
} from "../src/sandbox/fleet";

const encoder = new TextEncoder();
const TARGET = "33333333-3333-4333-8333-333333333333";
const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const AGENT = "22222222-2222-4222-8222-222222222222";
const CONNECTION_INSTANCE = "connection-run-on";

type ExecPlan = {
  durationMs: number;
  exitCode: number | null;
  stdout?: string;
  stderr?: string;
  healAfterLiveLoss?: boolean;
  failureCode?: "OP_OVERFLOW" | "OP_SPOOL_IO" | "OP_PIPE_IO";
  failureDetail?: Record<string, string>;
  sideEffect?: boolean;
  holdUntilCancel?: boolean;
};

/**
 * A deterministic in-memory Connected Machine runner. Duration is logical, not
 * wall-clock time: a plan longer than ExecRequest.timeoutMs returns the exact
 * typed deadline-kill outcome the Rust runner produces and suppresses the
 * planned side effect. Exec always uses the production op-stream protocol;
 * request/reply remains only for non-exec control operations such as fsRead.
 */
class InMemoryMachineRunner implements ControlRpc {
  readonly requests: Array<{ req: ControlRequest; wireTimeoutMs: number }> = [];
  readonly transport = new InMemoryOpStreamTransport();
  readonly opStream = { transport: this.transport };
  readonly opRunner: FakeOpRunner;
  executions = 0;
  completedSideEffects = 0;
  onStart?: () => void;
  unavailable = false;

  constructor(private readonly plans: Record<string, ExecPlan>) {
    this.opRunner = new FakeOpRunner({
      transport: this.transport,
      workspaceId: WORKSPACE,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      workspaceRoot: "/home/user/project",
      defaultScript: (exec) => this.scriptExec(exec),
    });
  }

  async request(
    _subject: string,
    req: ControlRequest,
    opts: { timeoutMs: number },
  ): Promise<ControlResponse> {
    this.requests.push({ req, wireTimeoutMs: opts.timeoutMs });
    if (this.unavailable) throw agentErrorToControlError(timeoutAgentError());
    const op = req.op;
    if (op?.$case === "fsRead") {
      const content = encoder.encode("machine-file");
      return {
        requestId: req.requestId,
        result: {
          $case: "fsRead",
          fsRead: { content, totalSize: String(content.length) },
        },
      };
    }
    const response = await this.opRunner.request(_subject, req, opts);
    if (op?.$case === "opStart") this.onStart?.();
    return response;
  }

  private scriptExec(exec: { command: string[]; timeoutMs: number }): FakeOpScript {
    this.executions += 1;
    const command = exec.command.join(" ");
    const plan = this.plans[command];
    if (!plan) {
      throw new Error(`missing test plan for ${command}`);
    }
    const frames: FakeOpScript["frames"] = [
      ...(plan.stdout ? [{ channel: "stdout" as const, bytes: plan.stdout }] : []),
      ...(plan.stderr ? [{ channel: "stderr" as const, bytes: plan.stderr }] : []),
    ];
    if (exec.timeoutMs > 0 && plan.durationMs > exec.timeoutMs) {
      return {
        frames,
        exit: {
          exitCode: -1,
          timedOut: true,
          durationMs: String(exec.timeoutMs),
        },
      };
    }
    if (plan.sideEffect) {
      this.completedSideEffects += 1;
    }
    return {
      frames,
      ...(plan.holdUntilCancel ? { live: true, holdUntilCancel: true } : {}),
      ...(plan.healAfterLiveLoss
        ? {
            live: true,
            dropLiveSeqs: new Set(frames.map((_, index) => index + 1)),
          }
        : {}),
      exit: {
        exitCode: plan.exitCode ?? -1,
        timedOut: false,
        durationMs: String(plan.durationMs),
        ...(plan.failureCode
          ? {
              failureCode: plan.failureCode,
              failureDetail: plan.failureDetail ?? {},
            }
          : {}),
      },
    };
  }
}

async function run(
  runner: InMemoryMachineRunner,
  op: RunOnOp,
  timeouts: { controlTimeoutMs?: number; execTimeoutMs?: number } = {},
  transientExecEnvironment?: Readonly<Record<string, string>>,
): Promise<RunOnResult> {
  return executeRunOnSelfhostedMachine(
    {
      workspaceId: WORKSPACE,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      workspaceRoot: "/home/user/project",
      controlRpc: runner,
      opStream: runner.opStream,
      relay: { host: "relay.test", tls: true },
      controlTimeoutMs: timeouts.controlTimeoutMs ?? 30_000,
      execTimeoutMs: timeouts.execTimeoutMs ?? 120_000,
      ...(transientExecEnvironment ? { transientExecEnvironment } : {}),
    },
    TARGET,
    op,
  );
}

describe("run_on Connected Machine exec receipts", () => {
  test("a replaced runner transfers the abandoned one-off to exact-connection cleanup", async () => {
    const runner = new InMemoryMachineRunner({
      "blocked read": { durationMs: 0, exitCode: 0, holdUntilCancel: true },
    });
    let live = CONNECTION_INSTANCE;
    const abandoned: { connectionInstanceId: string; opId: string }[] = [];
    runner.onStart = () => {
      live = "replacement-connection";
      runner.unavailable = true;
    };
    const opStream = {
      ...runner.opStream,
      silenceTimeoutMs: 120,
      reconnectHoldMs: 600,
      ackIntervalMs: 20,
    };
    const result = await executeRunOnSelfhostedMachine(
      {
        workspaceId: WORKSPACE,
        agentId: AGENT,
        connectionInstanceId: CONNECTION_INSTANCE,
        workspaceRoot: "/home/user/project",
        controlRpc: runner,
        opStream,
        relay: { host: "relay.test", tls: true },
        controlTimeoutMs: 2_000,
        execTimeoutMs: 0,
        resolveOperationAdmission: async () => ({
          connectionInstanceId: live,
          workspaceRoot: "/home/user/project",
          opStream,
        }),
        abandonCommand: async (input) => {
          abandoned.push(input);
          return { commandId: "retained-command" };
        },
      },
      TARGET,
      { kind: "exec", cmd: "blocked read" },
    );
    expect(result.ok).toBe(false);
    expect(abandoned, JSON.stringify(result)).toHaveLength(1);
    const starts = runner.requests.filter(({ req }) => req.op?.$case === "opStart");
    expect(starts).toHaveLength(1);
    expect(abandoned[0]).toMatchObject({
      connectionInstanceId: CONNECTION_INSTANCE,
      opId: starts[0]!.req.requestId,
    });
  });
  test("a live one-off yields only after durable adoption without stopping it or a sibling", async () => {
    const runner = new InMemoryMachineRunner({
      "blocked read": { durationMs: 0, exitCode: 0, holdUntilCancel: true },
      sibling: { durationMs: 0, exitCode: 0, stdout: "still working" },
    });
    const adoption = Promise.withResolvers<{ commandId: string }>();
    const requested = Promise.withResolvers<void>();
    let returned = false;
    const blocked = executeRunOnSelfhostedMachine(
      {
        yieldTimeMs: 1,
        backgroundCommands: {
          adoptBackgroundCommand: async () => {
            requested.resolve();
            return await adoption.promise;
          },
        },
        workspaceId: WORKSPACE,
        agentId: AGENT,
        connectionInstanceId: CONNECTION_INSTANCE,
        workspaceRoot: "/home/user/project",
        controlRpc: runner,
        opStream: runner.opStream,
        relay: { host: "relay.test", tls: true },
        controlTimeoutMs: 30_000,
        execTimeoutMs: 0,
      },
      TARGET,
      { kind: "exec", cmd: "blocked read" },
    ).then((result) => {
      returned = true;
      return result;
    });
    await requested.promise;
    expect(returned).toBe(false);
    const sibling = await run(runner, { kind: "exec", cmd: "sibling" }, { execTimeoutMs: 0 });
    expect(sibling).toMatchObject({ ok: true, stdout: "still working", deadlineMs: 0 });
    adoption.resolve({ commandId: "retained-command" });
    expect(await blocked).toMatchObject({
      ok: true,
      state: "running",
      commandId: "retained-command",
      exitCode: null,
      timedOut: false,
      deadlineMs: 0,
    });
    const cancellations = runner.requests.filter(({ req }) => req.op?.$case === "opCancel");
    expect(cancellations).toHaveLength(0);
  });
  test("an unlimited one-off keeps its native receipt without gaining a deadline", async () => {
    const runner = new InMemoryMachineRunner({
      "long work": { durationMs: 86_400_000, exitCode: 0, stdout: "complete", sideEffect: true },
    });
    const result = await run(runner, { kind: "exec", cmd: "long work" }, { execTimeoutMs: 0 });
    expect(result).toMatchObject({
      ok: true,
      exitCode: 0,
      timedOut: false,
      deadlineMs: 0,
      stdout: "complete",
    });
    expect(runner.completedSideEffects).toBe(1);
    expect(runner.requests.filter(({ req }) => req.op?.$case === "opCancel")).toHaveLength(0);
  });

  test("failed custody adoption stops the exact unowned one-off rather than returning a running receipt", async () => {
    const runner = new InMemoryMachineRunner({
      "blocked read": { durationMs: 0, exitCode: 0, holdUntilCancel: true },
    });
    const result = await executeRunOnSelfhostedMachine(
      {
        yieldTimeMs: 1,
        backgroundCommands: {
          adoptBackgroundCommand: async () => {
            throw new Error("owner no longer active");
          },
        },
        workspaceId: WORKSPACE,
        agentId: AGENT,
        connectionInstanceId: CONNECTION_INSTANCE,
        workspaceRoot: "/home/user/project",
        controlRpc: runner,
        opStream: runner.opStream,
        relay: { host: "relay.test", tls: true },
        controlTimeoutMs: 30_000,
        execTimeoutMs: 0,
      },
      TARGET,
      { kind: "exec", cmd: "blocked read" },
    );
    expect(result.ok).toBe(false);
    expect(result.commandId).toBeUndefined();
    expect(runner.executions).toBe(1);
    expect(runner.requests.some(({ req }) => req.op?.$case === "opCancel")).toBe(true);
  });
  test("a grant revoked after snapshot fences exec/read/write at the last boundary with zero dispatch", async () => {
    for (const op of [
      { kind: "exec", cmd: "true" },
      { kind: "read", path: "/workspace/input.txt" },
      { kind: "write", path: "/workspace/output.txt", content: "blocked" },
    ] satisfies RunOnOp[]) {
      const runner = new InMemoryMachineRunner({
        true: { durationMs: 1, exitCode: 0, sideEffect: true },
      });
      let gateReads = 0;
      const result = await executeRunOnSelfhostedMachine(
        {
          workspaceId: WORKSPACE,
          agentId: AGENT,
          connectionInstanceId: "snapshotted-before-revoke",
          workspaceRoot: "/home/user/project",
          controlRpc: runner,
          relay: { host: "relay.test", tls: true },
          controlTimeoutMs: 30_000,
          execTimeoutMs: 120_000,
          resolveOperationAdmission: async () => {
            gateReads += 1;
            return null;
          },
        },
        TARGET,
        op,
      );
      expect(result.ok).toBe(false);
      expect(gateReads).toBe(1);
      expect(runner.requests).toHaveLength(0);
      expect(runner.executions).toBe(0);
      expect(runner.completedSideEffects).toBe(0);
    }
  });

  test("threads the enrollment command policy and fails closed without support", async () => {
    const supported = new InMemoryMachineRunner({ true: { durationMs: 1, exitCode: 0 } });
    const base = {
      workspaceId: WORKSPACE,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      workspaceRoot: "/home/user/project",
      relay: { host: "relay.test", tls: true } as const,
      controlTimeoutMs: 30_000,
      execTimeoutMs: 120_000,
      operationResourcePolicy: { memoryMaxBytes: 1_073_741_824 },
    };

    const accepted = await executeRunOnSelfhostedMachine(
      {
        ...base,
        controlRpc: supported,
        opStream: supported.opStream,
        operationResourcePolicySupported: true,
      },
      TARGET,
      { kind: "exec", cmd: "true" },
    );
    expect(accepted.ok).toBe(true);
    const policyStart = supported.requests.find(({ req }) => req.op?.$case === "opStart");
    expect(policyStart?.req.resourcePolicy?.memoryMaxBytes).toBe("1073741824");

    const incapable = new InMemoryMachineRunner({ true: { durationMs: 1, exitCode: 0 } });
    const rejected = await executeRunOnSelfhostedMachine(
      {
        ...base,
        controlRpc: incapable,
        operationResourcePolicySupported: false,
      },
      TARGET,
      { kind: "exec", cmd: "true" },
    );
    expect(rejected).toMatchObject({ ok: false, kind: "exec" });
    expect(rejected.reason).toContain("cannot enforce");
    expect(incapable.requests).toHaveLength(0);
  });

  test("projects exact-attempt values only onto the one-off child exec", async () => {
    const runner = new InMemoryMachineRunner({
      inspect: { durationMs: 1, exitCode: 0 },
    });
    const environment = {
      OPENGENI_CODEMODE_URL: "https://control.example/v1/workspaces/test/codemode",
      OPENGENI_CODEMODE_TOKEN: "attempt-bearer",
    } as const;

    await run(runner, { kind: "exec", cmd: "inspect" }, {}, environment);

    expect(runner.opRunner.starts[0]?.exec.env).toEqual(environment);
    expect(environment).toEqual({
      OPENGENI_CODEMODE_URL: "https://control.example/v1/workspaces/test/codemode",
      OPENGENI_CODEMODE_TOKEN: "attempt-bearer",
    });
  });

  test("the person's gh gateway request reaches only a runner that supports it, and gh is blocked on any other", async () => {
    const environment = {
      OPENGENI_PERSONAL_GIT_PASS_0: "broker-pass",
      ...githubGatewayRequestEnvironment({
        origin: "https://api.example.test",
        passEnv: "OPENGENI_PERSONAL_GIT_PASS_0",
      }),
    };
    const execOn = async (githubGatewayProxySupported: boolean, resolvedWithProxy = false) => {
      const runner = new InMemoryMachineRunner({ "gh api user": { durationMs: 1, exitCode: 0 } });
      const result = await executeRunOnSelfhostedMachine(
        {
          workspaceId: WORKSPACE,
          agentId: AGENT,
          connectionInstanceId: CONNECTION_INSTANCE,
          workspaceRoot: "/home/user/project",
          controlRpc: runner,
          opStream: runner.opStream,
          relay: { host: "relay.test", tls: true },
          controlTimeoutMs: 30_000,
          execTimeoutMs: 120_000,
          transientExecEnvironment: environment,
          githubGatewayProxySupported: resolvedWithProxy,
          resolveOperationAdmission: async () => ({
            workspaceId: WORKSPACE,
            connectionInstanceId: CONNECTION_INSTANCE,
            workspaceRoot: "/home/user/project",
            opStream: runner.opStream,
            githubGatewayProxySupported,
          }),
        },
        TARGET,
        { kind: "exec", cmd: "gh api user" },
      );
      expect(result.ok).toBe(true);
      return { ...runner.opRunner.starts[0]?.exec, githubNote: result.githubNote };
    };
    const blocked = {
      OPENGENI_PERSONAL_GIT_PASS_0: "broker-pass",
      GH_CONFIG_DIR: "/nonexistent/opengeni-gh-unavailable",
      GH_TOKEN: "opengeni-gateway",
      GITHUB_TOKEN: "",
      GH_HOST: "",
    };

    const supported = await execOn(true);
    expect(supported?.env).toEqual({ OPENGENI_PERSONAL_GIT_PASS_0: "broker-pass" });
    expect(supported.githubNote).toBeUndefined();
    expect(supported?.githubGateway).toEqual({
      origin: "https://api.example.test",
      passEnv: "OPENGENI_PERSONAL_GIT_PASS_0",
      unavailableMessage: "",
      pass: "",
    });
    // An older connector: the command runs, but gh fails instead of using
    // the machine's own login, and the result says why.
    const older = await execOn(false);
    expect(older?.githubGateway).toBeUndefined();
    expect(older?.env).toEqual(blocked);
    expect(older.githubNote).toBe(GH_BLOCKED_ON_OLDER_CONNECTOR);
    // Resolved on a machine with the proxy, but an older runner took over
    // before dispatch: the same.
    const replaced = await execOn(false, true);
    expect(replaced?.githubGateway).toBeUndefined();
    expect(replaced?.env).toEqual(blocked);
    expect(replaced.githubNote).toBe(GH_BLOCKED_ON_OLDER_CONNECTOR);
  });

  test("without Your GitHub, a command on an older connector keeps the machine's gh", async () => {
    const runner = new InMemoryMachineRunner({ "gh api user": { durationMs: 1, exitCode: 0 } });
    const result = await run(
      runner,
      { kind: "exec", cmd: "gh api user" },
      {},
      { OPENGENI_PERSONAL_GIT_PASS_0: "broker-pass" },
    );
    expect(result.ok).toBe(true);
    expect(result.githubNote).toBeUndefined();
    expect(runner.opRunner.starts[0]?.exec.env).toEqual({
      OPENGENI_PERSONAL_GIT_PASS_0: "broker-pass",
    });
  });

  test("<deadline exit 0 and nonzero preserve exact terminal status", async () => {
    const runner = new InMemoryMachineRunner({
      clean: { durationMs: 31_000, exitCode: 0, stdout: "clean\n" },
      nonzero: { durationMs: 1, exitCode: 7, stderr: "failed\n" },
    });

    const clean = await run(runner, { kind: "exec", cmd: "clean" });
    expect(clean).toMatchObject({
      target: TARGET,
      kind: "exec",
      ok: true,
      exitCode: 0,
      timedOut: false,
      deadlineMs: 120_000,
      stdout: "clean\n",
    });

    const nonzero = await run(runner, { kind: "exec", cmd: "nonzero" });
    expect(nonzero).toMatchObject({
      kind: "exec",
      ok: true,
      exitCode: 7,
      timedOut: false,
      deadlineMs: 120_000,
      stderr: "failed\n",
    });
    expect(runner.executions).toBe(2);
  });

  test.each([
    [0, 0],
    [1, 0],
    [0, 25],
    [1, 25],
  ])(
    "configured exec deadline deducts %dms initial admission and %dms before-send revalidation",
    async (admissionMs, revalidationMs) => {
      const runner = new InMemoryMachineRunner({
        build: { durationMs: 31_000, exitCode: 0, stdout: "built\n" },
      });
      let now = 1_000_000;
      let admissions = 0;
      const clock = spyOn(Date, "now").mockImplementation(() => now);
      try {
        const exec = await executeRunOnSelfhostedMachine(
          {
            workspaceId: WORKSPACE,
            agentId: AGENT,
            connectionInstanceId: CONNECTION_INSTANCE,
            workspaceRoot: "/home/user/project",
            controlRpc: runner,
            opStream: runner.opStream,
            relay: { host: "relay.test", tls: true },
            controlTimeoutMs: 30_000,
            execTimeoutMs: 120_000,
            resolveOperationAdmission: async () => {
              // Admission and the final route check share one absolute deadline.
              now += admissions++ === 0 ? admissionMs : revalidationMs;
              return {
                connectionInstanceId: CONNECTION_INSTANCE,
                workspaceRoot: "/home/user/project",
                opStream: runner.opStream,
                operationResourcePolicySupported: true,
                operationCpuQuotaSupported: true,
                operationResourcePolicy: {
                  memoryMaxBytes: null,
                  memoryHighBytes: null,
                  cpuMaxMillicores: null,
                  revision: 0,
                },
              };
            },
          },
          TARGET,
          { kind: "exec", cmd: "build" },
        );
        expect(exec.deadlineMs).toBe(120_000);
        expect(admissions).toBe(2);
        expect(exec).toMatchObject({ ok: true, exitCode: 0, stdout: "built\n" });
        const execRequest = runner.requests.find(({ req }) => req.op?.$case === "opStart");
        if (execRequest?.req.op?.$case !== "opStart") throw new Error("expected OpStart request");
        if (execRequest.req.op.opStart.op?.$case !== "exec") {
          throw new Error("expected op-stream exec request");
        }
        expect(execRequest.req.op.opStart.op.exec.timeoutMs).toBe(
          120_000 - admissionMs - revalidationMs,
        );
        expect(execRequest.wireTimeoutMs).toBe(30_000);

        const read = await run(runner, { kind: "read", path: "/tmp/result" });
        expect(read).toMatchObject({ kind: "read", ok: true, content: "machine-file" });
        const readRequest = runner.requests.find(({ req }) => req.op?.$case === "fsRead");
        expect(readRequest?.req.op?.$case).toBe("fsRead");
        expect(readRequest?.wireTimeoutMs).toBe(30_000);
      } finally {
        clock.mockRestore();
      }
    },
  );

  test(">deadline execution is killed, typed, and never ok:true", async () => {
    const runner = new InMemoryMachineRunner({
      delayed: {
        durationMs: 120_001,
        exitCode: 0,
        stdout: "partial\n",
        sideEffect: true,
      },
    });

    const result = await run(runner, { kind: "exec", cmd: "delayed" });
    expect(result).toMatchObject({
      kind: "exec",
      ok: false,
      exitCode: -1,
      timedOut: true,
      deadlineMs: 120_000,
      stdout: "partial\n",
    });
    expect(result.stderr).toContain("120-second execution limit");
    expect(result.reason).toContain("120000 ms execution deadline");
    // Someone at that computer may need to answer a prompt on its screen.
    expect(result.reason).toContain("permission prompt or dialog on their screen");
    expect(runner.executions).toBe(1);
    expect(runner.completedSideEffects).toBe(0);
  });

  test("live stream loss heals from runner retention and the exec is not duplicated", async () => {
    const runner = new InMemoryMachineRunner({
      healed: {
        durationMs: 1,
        exitCode: 0,
        stdout: "recovered\n",
        healAfterLiveLoss: true,
      },
    });

    const result = await run(runner, { kind: "exec", cmd: "healed" });
    expect(result).toMatchObject({
      kind: "exec",
      ok: true,
      deadlineMs: 120_000,
      stdout: "recovered\n",
    });
    expect(runner.executions).toBe(1);
    expect(runner.opRunner.runs.size).toBe(1);
  });

  test("a runner capture failure is typed and never reported ok:true", async () => {
    const runner = new InMemoryMachineRunner({
      captureFailure: {
        durationMs: 1,
        exitCode: 0,
        failureCode: "OP_PIPE_IO",
        failureDetail: { stream: "stdout" },
      },
    });

    const result = await run(runner, { kind: "exec", cmd: "captureFailure" });
    expect(result).toMatchObject({
      kind: "exec",
      ok: false,
      deadlineMs: 120_000,
    });
    expect(result.reason).toContain("OP_PIPE_IO");
    expect(runner.executions).toBe(1);
  });

  test("runner retention overflow fails typed and is not duplicated", async () => {
    const runner = new InMemoryMachineRunner({
      capped: {
        durationMs: 1,
        exitCode: 0,
        failureCode: "OP_OVERFLOW",
        failureDetail: { retained_bytes: "9", retained_limit_bytes: "8" },
      },
    });

    const result = await run(runner, { kind: "exec", cmd: "capped" });
    expect(result).toMatchObject({ kind: "exec", ok: false, deadlineMs: 120_000 });
    expect(result.reason).toContain("more output than the machine link can retain");
    expect(result.reason).toContain("/tmp/out.log");
    expect(runner.executions).toBe(1);
    expect(runner.opRunner.runs.size).toBe(1);
  });
});
