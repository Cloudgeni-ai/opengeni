import { describe, expect, test } from "bun:test";
import { AgentError, ControlRequest, ControlResponse, ErrorCode } from "@opengeni/agent-proto";
import {
  type ControlRpc,
  MockAgentResponder,
  SelfhostedControlError,
  type SelfhostedOperationAdmission,
  type SelfhostedSessionDeps,
  SelfhostedSandboxClient,
  SelfhostedSession,
  agentErrorToControlError,
  githubGatewayRequestEnvironment,
  isProviderSandboxNotFoundError,
  offlineControlResponse,
  parseExecBannerExitCode,
  stripExecBanner,
  subjectFor,
  timeoutControlResponse,
} from "../src/sandbox";
import { FakeOpRunner, InMemoryOpStreamTransport } from "../src/sandbox/selfhosted/op-testing";
import { parseExecResponseBanner } from "../src/sandbox/exec-banner";
import { prepareSecretExec, runWithSecretCarry } from "../src/sandbox/secret-delivery";
import { createCredentialEnvironment } from "../src/sandbox/credential-profile-delivery";
import { isSecretReferenceError, type SecretReferenceError } from "@opengeni/contracts";
import { createStaticSecretResolver } from "@opengeni/vaults/testing";

const RELAY = { host: "relay.test", port: 443, tls: true } as const;
const WS = "11111111-1111-1111-1111-111111111111";
const AGENT = "agent-abc";
const CONNECTION_INSTANCE = "22222222-2222-4222-8222-222222222222";

type SessionOverrides = Partial<
  Omit<SelfhostedSessionDeps, "workspaceId" | "agentId" | "controlRpc" | "relay">
>;

function sessionWith(
  rpc: ControlRpc,
  epoch = 0,
  terminalScopeId?: string,
  overrides: SessionOverrides = {},
): SelfhostedSession {
  const workspaceRoot = overrides.workspaceRoot ?? "/home/user/project";
  if (rpc instanceof MockAgentResponder) {
    const transport = new InMemoryOpStreamTransport();
    const runner = new FakeOpRunner({
      transport,
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: overrides.connectionInstanceId ?? CONNECTION_INSTANCE,
      defaultScript: async (exec) => {
        const response = await rpc.runExec(exec);
        return {
          frames: [
            ...(response.stdout.length > 0
              ? [{ channel: "stdout" as const, bytes: response.stdout }]
              : []),
            ...(response.stderr.length > 0
              ? [{ channel: "stderr" as const, bytes: response.stderr }]
              : []),
          ],
          exit: {
            exitCode: response.exitCode,
            timedOut: response.timedOut,
            durationMs: response.durationMs,
            backgroundChildrenStopped: response.backgroundChildrenStopped,
          },
        };
      },
    });
    const controlRpc: ControlRpc = {
      request: async (subject, request, opts) => {
        const gate = await rpc.request(subject, request, opts);
        if (gate.error?.code !== ErrorCode.ERROR_CODE_UNSUPPORTED) return gate;
        return await runner.request(subject, request, opts);
      },
    };
    const resolveOperationAdmission = overrides.resolveOperationAdmission
      ? async () => {
          const admission = await overrides.resolveOperationAdmission?.();
          return admission
            ? {
                ...admission,
                workspaceRoot: admission.workspaceRoot ?? workspaceRoot,
                opStream: admission.opStream ?? { transport },
              }
            : null;
        }
      : undefined;
    return new SelfhostedSession({
      ...overrides,
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: overrides.connectionInstanceId ?? CONNECTION_INSTANCE,
      controlRpc,
      relay: RELAY,
      workspaceRoot,
      epoch: overrides.epoch ?? epoch,
      opStream: { ...overrides.opStream, transport },
      ...(resolveOperationAdmission ? { resolveOperationAdmission } : {}),
      ...(terminalScopeId !== undefined ? { terminalScopeId } : {}),
    });
  }
  return new SelfhostedSession({
    ...overrides,
    workspaceId: WS,
    agentId: AGENT,
    connectionInstanceId: overrides.connectionInstanceId ?? CONNECTION_INSTANCE,
    controlRpc: rpc,
    relay: RELAY,
    workspaceRoot,
    epoch: overrides.epoch ?? epoch,
    ...(terminalScopeId !== undefined ? { terminalScopeId } : {}),
  });
}

function streamedExecRequest(mock: MockAgentResponder, index = 0) {
  const starts = mock.requests
    .map((request) => request.req.op)
    .filter((op) => op?.$case === "opStart");
  const start = starts[index];
  if (start?.$case !== "opStart" || start.opStart.op?.$case !== "exec") {
    throw new Error(`expected streamed exec request ${index}`);
  }
  return start.opStart.op.exec;
}

describe("SelfhostedSession — structural surface over a ControlRpc (mock)", () => {
  test("live routing addresses the exact claimed daemon instance", () => {
    expect(subjectFor(WS, AGENT, CONNECTION_INSTANCE)).toBe(
      `agent.${WS}.${AGENT}.connection.${CONNECTION_INSTANCE}.rpc`,
    );
  });

  test("live routing rejects an absent connection instance before dispatch", () => {
    expect(() => subjectFor(WS, AGENT, "")).toThrow("requires an exact connection instance");
  });

  test("construction rejects missing or non-normalized workspace roots", () => {
    const base = {
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      controlRpc: new MockAgentResponder(),
      relay: RELAY,
    };
    expect(() => new SelfhostedSession({ ...base, workspaceRoot: undefined as never })).toThrow(
      "workspaceRoot is required",
    );
    expect(() => new SelfhostedSession({ ...base, workspaceRoot: "/home/user/project/" })).toThrow(
      "normalized absolute path",
    );
  });

  test("exec runs through the agent and returns stdout/exitCode", async () => {
    const mock = new MockAgentResponder({ hostname: "vm-1" });
    const session = sessionWith(mock);
    const res = await session.exec({ cmd: "echo hi" });
    expect(res.exitCode).toBe(0);
    expect(res.stdout.trim()).toBe("echo hi");
    // The request was addressed to the agent subject.
    expect(mock.requests[0]?.subject).toBe(subjectFor(WS, AGENT, CONNECTION_INSTANCE));
    expect(mock.requests[0]?.req.op?.$case).toBe("opStart");
  });

  test("configured command policy carries exact memory and CPU limits", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock, 0, undefined, {
      operationResourcePolicy: {
        memoryMaxBytes: 134_217_728,
        memoryHighBytes: 100_663_296,
        cpuMaxMillicores: 1_500,
        revision: 3,
      },
      operationResourcePolicySupported: true,
      operationCpuQuotaSupported: true,
    });

    await session.exec({ cmd: "true" });

    expect(mock.requests[0]?.req.resourcePolicy).toEqual({
      memoryMaxBytes: "134217728",
      memoryHighBytes: "100663296",
      cpuMaxMillicores: 1_500,
    });
  });

  test("cached sessions admit each command against current policy and connection truth", async () => {
    const mock = new MockAgentResponder();
    let reads = 0;
    let admission: SelfhostedOperationAdmission = {
      connectionInstanceId: "instance-a",
      operationResourcePolicy: {
        memoryMaxBytes: 134_217_728,
        memoryHighBytes: null,
        cpuMaxMillicores: null,
        revision: 1,
      },
      operationResourcePolicySupported: true,
      operationCpuQuotaSupported: false,
    };
    const session = sessionWith(mock, 0, undefined, {
      connectionInstanceId: "stale-constructor-instance",
      resolveOperationAdmission: async () => {
        reads += 1;
        return admission;
      },
    });

    await session.exec({ cmd: "first" });
    admission = {
      connectionInstanceId: "instance-b",
      operationResourcePolicy: {
        memoryMaxBytes: 268_435_456,
        memoryHighBytes: null,
        cpuMaxMillicores: 2_000,
        revision: 2,
      },
      operationResourcePolicySupported: true,
      operationCpuQuotaSupported: true,
    };
    await session.exec({ cmd: "second" });
    admission = {
      connectionInstanceId: "instance-b",
      operationResourcePolicy: {
        memoryMaxBytes: null,
        memoryHighBytes: null,
        cpuMaxMillicores: null,
        revision: 3,
      },
      operationResourcePolicySupported: true,
      operationCpuQuotaSupported: true,
    };
    await session.exec({ cmd: "third" });

    // Each streamed command takes one launch admission plus one control-plane
    // revalidation before OpStart. Both must resolve to the same pinned target.
    expect(reads).toBe(6);
    const starts = mock.requests.filter((request) => request.req.op?.$case === "opStart");
    expect(starts.map((request) => request.subject)).toEqual([
      subjectFor(WS, AGENT, "instance-a"),
      subjectFor(WS, AGENT, "instance-b"),
      subjectFor(WS, AGENT, "instance-b"),
    ]);
    expect(starts.map((request) => request.req.resourcePolicy)).toEqual([
      { memoryMaxBytes: "134217728" },
      { memoryMaxBytes: "268435456", cpuMaxMillicores: 2_000 },
      undefined,
    ]);

    await session.ping();
    await session.writeFile({ path: "/tmp/no-policy-read", content: "ok" });
    expect(reads).toBe(8);
  });

  test("a revoked live-authority resolver fences every operation family before dispatch", async () => {
    const operations: Array<(session: SelfhostedSession) => Promise<unknown>> = [
      (session) => session.exec({ cmd: "true" }),
      (session) => session.readFile({ path: "/workspace/read.txt" }),
      (session) => session.writeFile({ path: "/workspace/write.txt", content: "x" }),
      (session) => session.listFiles({ path: "/workspace" }),
      (session) => session.statFile({ path: "/workspace/read.txt" }),
      (session) => session.materializeEntry({ path: "/workspace/staged", entry: {} }),
      (session) => session.resolveExposedPort(7681),
      (session) => session.resolveExposedPort(6080),
    ];

    for (const operation of operations) {
      const mock = new MockAgentResponder();
      const session = new SelfhostedSession({
        workspaceId: WS,
        agentId: AGENT,
        connectionInstanceId: "stale-instance",
        controlRpc: mock,
        relay: RELAY,
        workspaceRoot: "/home/user/project",
        resolveOperationAdmission: async () => null,
      });
      const failure = await operation(session).catch((error: unknown) => error);
      expect(failure).toMatchObject({
        name: "SelfhostedControlError",
        code: ErrorCode.ERROR_CODE_AGENT_OFFLINE,
      });
      expect(mock.requests).toHaveLength(0);
    }
  });

  test("configured CPU fails closed on capability drift and never reaches the runner", async () => {
    const mock = new MockAgentResponder();
    const session = new SelfhostedSession({
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: "instance-a",
      controlRpc: mock,
      relay: RELAY,
      workspaceRoot: "/home/user/project",
      resolveOperationAdmission: async () => ({
        connectionInstanceId: "instance-b",
        workspaceRoot: "/home/user/project",
        operationResourcePolicy: {
          memoryMaxBytes: null,
          memoryHighBytes: null,
          cpuMaxMillicores: 1_000,
          revision: 8,
        },
        operationResourcePolicySupported: true,
        operationCpuQuotaSupported: false,
      }),
    });

    const failure = await session.exec({ cmd: "true" }).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: ErrorCode.ERROR_CODE_UNSUPPORTED,
      retryable: false,
    });
    expect(String((failure as Error).message)).toContain("CPU quotas");
    expect(mock.requests).toHaveLength(0);
  });

  test("configured policy fails closed before dispatch to an incapable runner", async () => {
    const mock = new MockAgentResponder();
    const session = new SelfhostedSession({
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      controlRpc: mock,
      relay: RELAY,
      workspaceRoot: "/home/user/project",
      operationResourcePolicy: { memoryMaxBytes: 134_217_728 },
      operationResourcePolicySupported: false,
    });

    const failure = await session.exec({ cmd: "true" }).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      name: "SelfhostedControlError",
      code: ErrorCode.ERROR_CODE_UNSUPPORTED,
      retryable: false,
    });
    expect(String((failure as Error).message)).toContain("cannot enforce");
    expect(mock.requests).toHaveLength(0);
  });

  test("configured command policy does not disable typed non-command capabilities", async () => {
    const mock = new MockAgentResponder();
    const session = new SelfhostedSession({
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      controlRpc: mock,
      relay: RELAY,
      workspaceRoot: "/home/user/project",
      operationResourcePolicy: { memoryMaxBytes: 134_217_728 },
      operationResourcePolicySupported: false,
    });

    expect(await session.ping()).toBe(true);
    expect(mock.requests[0]?.req.op?.$case).toBe("ping");
    expect(mock.requests[0]?.req.resourcePolicy).toBeUndefined();

    await session.writeFile({ path: "/tmp/policy-independent", content: "ok" });
    expect(mock.requests[1]?.req.op?.$case).toBe("fsWrite");
    expect(mock.requests[1]?.req.resourcePolicy).toBeUndefined();
  });

  test("invalid byte policy is rejected when the session is constructed", () => {
    expect(
      () =>
        new SelfhostedSession({
          workspaceId: WS,
          agentId: AGENT,
          connectionInstanceId: CONNECTION_INSTANCE,
          controlRpc: new MockAgentResponder(),
          relay: RELAY,
          workspaceRoot: "/home/user/project",
          operationResourcePolicy: {
            memoryMaxBytes: 1_000,
            memoryHighBytes: 1_001,
          },
          operationResourcePolicySupported: true,
        }),
    ).toThrow("memoryHighBytes cannot exceed memoryMaxBytes");
  });

  test("exec snapshots renewed transient values without persisting them", async () => {
    const mock = new MockAgentResponder();
    let bearer = "first-attempt-bearer";
    const session = sessionWith(mock, 0, undefined, {
      transientExecEnvironment: () => ({
        OPENGENI_CODEMODE_URL: "https://api.example.test/codemode",
        OPENGENI_CODEMODE_TOKEN: bearer,
      }),
    });

    await session.exec({ cmd: "first" });
    bearer = "renewed-attempt-bearer";
    await session.exec({ cmd: "second" });

    const first = streamedExecRequest(mock, 0);
    const second = streamedExecRequest(mock, 1);
    expect(first.env).toEqual({
      OPENGENI_CODEMODE_URL: "https://api.example.test/codemode",
      OPENGENI_CODEMODE_TOKEN: "first-attempt-bearer",
    });
    expect(second.env.OPENGENI_CODEMODE_TOKEN).toBe("renewed-attempt-bearer");
    expect(session.state.environment).toEqual({});
    expect(session.state.manifest.environment).toEqual({});
    expect(await session.serializeSessionState()).toEqual({ agentId: AGENT });
    expect(JSON.stringify(await session.serializeSessionState())).not.toContain("bearer");
  });

  test("exec sends a runner-enforced absolute process deadline over op-stream", async () => {
    const mock = new MockAgentResponder();
    const before = Date.now();
    const session = sessionWith(mock, 0, undefined, {
      timeoutMs: 12_000,
      execTimeoutMs: 12_000,
    });

    await session.exec({ cmd: "true" });

    const start = mock.requests.find((request) => request.req.op?.$case === "opStart")?.req.op;
    if (start?.$case !== "opStart") throw new Error("expected OpStart");
    expect(Number(start.opStart.deadlineMs)).toBeGreaterThanOrEqual(before + 12_000);
    expect(Number(start.opStart.deadlineMs)).toBeLessThanOrEqual(Date.now() + 12_000);
  });

  test("an explicit unbounded deadline never starts without op-stream", async () => {
    const mock = new MockAgentResponder();
    const session = new SelfhostedSession({
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      controlRpc: mock,
      relay: RELAY,
      workspaceRoot: "/home/user/project",
      execTimeoutMs: 0,
    });

    const error = await session.exec({ cmd: "sleep 999" }).then(
      () => null,
      (reason: unknown) => reason,
    );

    expect(error).toMatchObject({
      name: "SelfhostedControlError",
      code: ErrorCode.ERROR_CODE_UNSUPPORTED,
      retryable: false,
    });
    expect(String((error as Error).message)).toContain("streaming command protocol");
    expect(mock.requests).toHaveLength(0);
  });

  test("exec preserves the ambient machine shell only when no shell is requested", async () => {
    const mock = new MockAgentResponder();
    await sessionWith(mock).exec({ cmd: "printf ambient" });

    const exec = streamedExecRequest(mock);
    expect(exec.command).toEqual(["printf ambient"]);
    expect(exec.shell).toBe(true);
  });

  test("controller stdin is exact, snapshotted before admission, and absent from argv/environment", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock);
    const stdin = new TextEncoder().encode("private synthetic input\n");
    const expected = stdin.slice();
    const pending = session.execWithInput({ cmd: "cat", stdin, shell: "/bin/sh", login: false });
    stdin.fill(0);
    await pending;
    const request = streamedExecRequest(mock, 0);
    expect(request.stdin).toEqual(expected);
    expect(request.command).toEqual(["/bin/sh", "-c", "cat"]);
    expect(request.env).toEqual({});
    await expect(
      session.execWithInput({ cmd: "cat", stdin: new Uint8Array(128 * 1024 + 1) }),
    ).rejects.toThrow("input is too large");
    expect(mock.requests.filter((call) => call.req.op?.$case === "opStart")).toHaveLength(1);
  });

  test("exec honors explicit POSIX shell and login choices through direct argv", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock);

    await session.exec({
      cmd: "printf non-login",
      shell: "/bin/bash",
      login: false,
    });
    await session.execCommand({
      cmd: "printf login",
      shell: "/bin/zsh",
      login: true,
    });

    const first = streamedExecRequest(mock, 0);
    const second = streamedExecRequest(mock, 1);
    expect(first).toMatchObject({
      command: ["/bin/bash", "-c", "printf non-login"],
      shell: false,
    });
    expect(second).toMatchObject({
      command: ["/bin/zsh", "-l", "-c", "printf login"],
      shell: false,
    });
  });

  test("execCommand returns the SDK banner with stderr and exit code", async () => {
    const stderr = "ls: cannot access '/workspace/missing': No such file or directory\n";
    const mock = new MockAgentResponder({
      exec: () => ({
        exitCode: 2,
        stdout: new Uint8Array(0),
        stderr: new TextEncoder().encode(stderr),
        timedOut: false,
        durationMs: "4",
      }),
    });
    const session = sessionWith(mock);
    const banner = await session.execCommand({ cmd: "ls /workspace/missing" });
    expect(parseExecBannerExitCode(banner)).toBe(2);
    expect(stripExecBanner(banner)).toBe(stderr);
    const structured = await session.exec({ cmd: "ls /workspace/missing" });
    expect(structured.stdout).toBe("");
    expect(structured.stderr).toBe(stderr);
    expect(structured.exitCode).toBe(2);
  });

  test("execCommand bounds output to maxOutputTokens with head, tail and the original count", async () => {
    const lines = Array.from({ length: 3000 }, (_, index) => `${index + 1}`).join("\n") + "\n";
    const mock = new MockAgentResponder({
      exec: () => ({
        exitCode: 3,
        stdout: new TextEncoder().encode(lines),
        stderr: new TextEncoder().encode("warning: tail\n"),
        timedOut: false,
        durationMs: "4",
        backgroundChildrenStopped: true,
      }),
    });
    const session = sessionWith(mock);

    const bounded = await session.execCommand({ cmd: "seq 1 3000", maxOutputTokens: 50 });
    expect(parseExecBannerExitCode(bounded)).toBe(3);
    expect(bounded).toMatch(/\nOriginal token count: \d+\nOutput:\n/);
    const body = bounded.slice(bounded.indexOf("\nOutput:\n") + "\nOutput:\n".length);
    const [output, notice] = body.split("\n\nStopped background child processes");
    expect(notice).toBeDefined();
    expect(new TextEncoder().encode(output).byteLength).toBeLessThanOrEqual(50 * 4);
    expect(output).toContain("\n1\n2\n");
    expect(output).toContain("warning: tail");
    expect(output).toContain("tokens truncated");
    expect(output).not.toContain("\n1500\n");

    const full = await session.execCommand({ cmd: "seq 1 3000" });
    expect(full).not.toContain("Original token count");
    expect(full).toContain(lines);
  });

  test("a backgrounded execCommand keeps its handles and bounds the early output", async () => {
    const early = Array.from({ length: 3000 }, (_, index) => `${index + 1}`).join("\n") + "\n";
    const session = sessionWith(new MockAgentResponder());
    session.execWithYield = async () => ({
      output: early,
      stdout: early,
      stderr: "",
      exitCode: null,
      backgroundCommandId: "cmd-1",
      backgroundOpId: "op-1",
    });

    const bounded = await session.execCommand({
      cmd: "seq 1 3000; sleep 600",
      maxOutputTokens: 50,
    });
    const [header, output] = bounded.split("\n\nOutput:\n");
    expect(header).toMatch(
      /^Command running in background with command ID cmd-1\.\nConnected Machine operation op-1 remains pinned to its launch daemon\.\nOriginal token count: \d+$/,
    );
    expect(new TextEncoder().encode(output).byteLength).toBeLessThanOrEqual(50 * 4);
    expect(output).toContain("\n1\n2\n");
    expect(output).toContain("\n3000\n");
    expect(output).toContain("tokens truncated");
    // A backgrounded result never reads as a finished command, bounded or not.
    expect(parseExecResponseBanner(bounded).kind).toBe("invalid");

    const full = await session.execCommand({ cmd: "seq 1 3000; sleep 600" });
    expect(parseExecResponseBanner(full).kind).toBe("invalid");
    expect(full).toBe(
      [
        "Command running in background with command ID cmd-1.",
        "Connected Machine operation op-1 remains pinned to its launch daemon.",
        "",
        "Output:",
        early,
      ].join("\n"),
    );
  });

  test("native child cleanup appends a notice without changing structured output", async () => {
    const mock = new MockAgentResponder({
      exec: () => ({
        exitCode: 0,
        stdout: new TextEncoder().encode("done\n"),
        stderr: new Uint8Array(),
        timedOut: false,
        durationMs: "4",
        backgroundChildrenStopped: true,
      }),
    });
    const session = sessionWith(mock);
    const structured = await session.exec({ cmd: "sleep 60 & printf done" });
    expect(structured.stdout).toBe("done\n");
    expect(structured.stderr).toBe("");
    const text = await session.execCommand({ cmd: "sleep 60 & printf done" });
    expect(text).toContain("done\n");
    expect(
      text.endsWith(
        "Stopped background child processes when the shell exited. For long jobs, use exec_command on this machine with the job in the foreground, then command_read or command_wait with the returned command ID.",
      ),
    ).toBe(true);
  });

  test("exec maps explicit Windows shell families without POSIX flags", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock);

    await session.exec({
      cmd: "echo cmd",
      shell: String.raw`C:\Windows\System32\cmd.exe`,
    });
    await session.exec({
      cmd: "Write-Output profile",
      shell: "pwsh.exe",
      login: true,
    });
    await session.exec({
      cmd: "Write-Output clean",
      shell: "powershell.exe",
      login: false,
    });

    const requests = [0, 1, 2].map((index) => streamedExecRequest(mock, index));
    expect(requests[0]).toMatchObject({
      command: [String.raw`C:\Windows\System32\cmd.exe`, "/D", "/S", "/C", "echo cmd"],
      shell: false,
    });
    expect(requests[1]).toMatchObject({
      command: ["pwsh.exe", "-NoLogo", "-NonInteractive", "-Command", "Write-Output profile"],
      shell: false,
    });
    expect(requests[2]).toMatchObject({
      command: [
        "powershell.exe",
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Write-Output clean",
      ],
      shell: false,
    });
  });

  test("exec_command without a shell runs PowerShell on a Windows machine", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock, 0, undefined, { workspaceRoot: "C:/Users/user/project" });

    await session.execCommand({ cmd: "Get-ChildItem" });
    await session.execCommand({ cmd: "dir", shell: "cmd.exe" });
    await session.exec({ cmd: "echo internal" });

    const requests = [0, 1, 2].map((index) => streamedExecRequest(mock, index));
    expect(requests[0]).toMatchObject({
      command: [
        "powershell.exe",
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-ChildItem",
      ],
      shell: false,
    });
    // An explicit shell is honoured as before.
    expect(requests[1]).toMatchObject({
      command: ["cmd.exe", "/D", "/S", "/C", "dir"],
      shell: false,
    });
    // Internal Channel-A commands keep the machine's own default shell.
    expect(requests[2]).toMatchObject({ command: ["echo internal"], shell: true });
  });

  test("exec_command without a shell keeps the machine default off Windows", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock, 0, undefined, { workspaceRoot: "/home/user/project" });
    await session.execCommand({ cmd: "ls" });
    expect(streamedExecRequest(mock)).toMatchObject({ command: ["ls"], shell: true });
  });

  test("exec surfaces $HOSTNAME from the machine", async () => {
    const mock = new MockAgentResponder({ hostname: "the-vm" });
    const res = await sessionWith(mock).exec({ cmd: "echo $HOSTNAME" });
    expect(res.stdout.trim()).toBe("the-vm");
  });

  test("runAs reaches only a runner that advertises run-as", async () => {
    const fsOps = (mock: MockAgentResponder) =>
      mock.requests
        .map((request) => request.req.op)
        .filter(
          (op) => op?.$case === "fsRead" || op?.$case === "fsWrite" || op?.$case === "fsStat",
        );

    const supported = new MockAgentResponder();
    const runAsSession = sessionWith(supported, 0, undefined, { runAsSupported: true });
    await runAsSession.exec({ cmd: "id -u", runAs: "dev" });
    expect(streamedExecRequest(supported).runAs).toBe("dev");
    await runAsSession.writeFile({ path: "/tmp/as-dev", content: "x", runAs: "dev" });
    await runAsSession.readFile({ path: "/tmp/as-dev", runAs: "dev" });
    await runAsSession.pathExists("/tmp/as-dev", "dev");
    expect(
      fsOps(supported).map((op) =>
        op?.$case === "fsRead"
          ? op.fsRead.runAs
          : op?.$case === "fsWrite"
            ? op.fsWrite.runAs
            : op?.$case === "fsStat"
              ? op.fsStat.runAs
              : null,
      ),
    ).toEqual(["dev", "dev", "dev"]);

    // An older runner would ignore the field and act as its own account, so it
    // never receives one: commands and reads keep their legacy behavior and
    // writes keep refusing.
    const legacy = new MockAgentResponder();
    const legacySession = sessionWith(legacy);
    await legacySession.exec({ cmd: "id -u", runAs: "dev" });
    expect(streamedExecRequest(legacy).runAs).toBe("");
    await legacySession.writeFile({ path: "/tmp/plain", content: "x" });
    await legacySession.readFile({ path: "/tmp/plain", runAs: "dev" });
    expect(
      fsOps(legacy).map((op) =>
        op?.$case === "fsRead"
          ? op.fsRead.runAs
          : op?.$case === "fsWrite"
            ? op.fsWrite.runAs
            : null,
      ),
    ).toEqual(["", ""]);
    await expect(
      legacySession.writeFile({ path: "/tmp/refused", content: "x", runAs: "dev" }),
    ).rejects.toThrow("Native file writes do not support runAs impersonation");
  });

  test("a runAs write is refused, never stripped, when a reconnect swaps in a runner without run-as", async () => {
    const mock = new MockAgentResponder();
    let dropped = false;
    const rpc: ControlRpc = {
      request: async (subject, request, opts) => {
        if (!dropped && request.op?.$case === "fsWrite") {
          dropped = true;
          return offlineControlResponse(request.requestId, true);
        }
        return await mock.request(subject, request, opts);
      },
    };
    const admissions = [
      { connectionInstanceId: CONNECTION_INSTANCE, runAsSupported: true },
      { connectionInstanceId: "33333333-3333-4333-8333-333333333333", runAsSupported: false },
    ];
    let reads = 0;
    const session = sessionWith(rpc, 0, undefined, {
      retryClock: { sleep: async () => {}, jitter: () => 0.5 },
      resolveOperationAdmission: async () => ({
        ...admissions[Math.min(reads++, admissions.length - 1)]!,
        workspaceRoot: "/home/user/project",
        operationResourcePolicy: {
          memoryMaxBytes: null,
          memoryHighBytes: null,
          cpuMaxMillicores: null,
          revision: 0,
        },
        operationResourcePolicySupported: true,
        operationCpuQuotaSupported: true,
      }),
    });

    const error = await session
      .writeFile({ path: "/tmp/as-dev", content: "x", runAs: "dev" })
      .catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(SelfhostedControlError);
    expect((error as SelfhostedControlError).code).toBe(ErrorCode.ERROR_CODE_UNSUPPORTED);
    expect((error as Error).message).toContain("no file was written");
    // The write was checked and dispatched on one admission; only the retry
    // re-admitted, and it refused the replacement runner.
    expect(reads).toBe(2);
    expect(mock.requests.filter((r) => r.req.op?.$case === "fsWrite")).toHaveLength(0);
  });

  test("writeFile then readFile round-trips through the mock (binary-safe)", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock);
    const wrote = await session.writeFile({
      path: "/tmp/marker",
      content: "hello machine",
    });
    expect(wrote).toBe("hello machine".length);
    const bytes = await session.readFile({ path: "/tmp/marker" });
    expect(new TextDecoder().decode(bytes)).toBe("hello machine");
    // And the mock observed the bytes.
    expect(mock.fileText("/tmp/marker")).toBe("hello machine");
  });

  test("readFile of a missing path surfaces an OS NotFound (not a box-gone NotFound)", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock);
    let missingPathError: unknown;
    try {
      await session.readFile({ path: "/tmp/does-not-exist" });
    } catch (e) {
      missingPathError = e;
    }
    expect(missingPathError).toBeInstanceOf(SelfhostedControlError);
    expect((missingPathError as SelfhostedControlError).code).toBe(ErrorCode.ERROR_CODE_NOT_FOUND);
    expect((missingPathError as SelfhostedControlError).osNotFound).toBe(true);
  });

  test("resolveExposedPort returns the relay URL shape + the M8b channel-key routing query", async () => {
    const mock = new MockAgentResponder();
    const endpoint = await sessionWith(mock).resolveExposedPort(6080);
    expect(endpoint.host).toBe("relay.test");
    expect(endpoint.port).toBe(443);
    expect(endpoint.tls).toBe(true);
    // The relay's wss route path (M8b).
    expect(endpoint.path).toBe("/stream");
    // The relay routes by `{ws, agent, port}` (the agent's ChannelKey::query) +
    // the agent-registered channel-id correlation hint.
    expect(endpoint.query).toContain(`ws=${WS}`);
    expect(endpoint.query).toContain(`agent=${AGENT}`);
    expect(endpoint.query).toContain("port=6080");
    expect(endpoint.query).toContain("channel=");
  });

  test("resolveExposedPort(7681) routes to ptyOpen (NOT desktopEnsure) — the PTY plane is display-independent", async () => {
    const mock = new MockAgentResponder();
    const terminalScopeId = "77777777-7777-4777-8777-777777777777";
    const endpoint = await sessionWith(mock, 0, terminalScopeId).resolveExposedPort(7681);
    // The terminal port resolves a relay endpoint on 7681 …
    expect(endpoint.host).toBe("relay.test");
    expect(endpoint.path).toBe("/stream");
    expect(endpoint.query).toContain("port=7681");
    expect(endpoint.query).toContain("channel=mock-pty");
    // … and crucially the agent op was `ptyOpen`, NEVER `desktopEnsure` — the
    // terminal must not inherit the desktop's live-display requirement (the gap).
    const op = mock.requests.at(-1)?.req.op?.$case;
    expect(op).toBe("ptyOpen");
    const request = mock.requests.at(-1)?.req.op;
    if (request?.$case !== "ptyOpen") throw new Error("expected ptyOpen");
    expect(request.ptyOpen.scopeId).toBe(terminalScopeId);
    expect(mock.requests.some((r) => r.req.op?.$case === "desktopEnsure")).toBe(false);
  });

  test("SelfhostedSandboxClient threads the durable terminal scope into every resumed session", async () => {
    const mock = new MockAgentResponder();
    const terminalScopeId = "88888888-8888-4888-8888-888888888888";
    const client = new SelfhostedSandboxClient({
      workspaceId: WS,
      relay: RELAY,
      workspaceRoot: "/home/user/project",
      controlRpcFactory: () => mock,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      terminalScopeId,
    });
    const session = await client.resume({ agentId: AGENT });
    await session.resolveExposedPort(7681);
    const request = mock.requests.at(-1)?.req.op;
    if (request?.$case !== "ptyOpen") throw new Error("expected ptyOpen");
    expect(request.ptyOpen.scopeId).toBe(terminalScopeId);
  });

  test("relay endpoint carries the producer-selected owner route through the public edge", async () => {
    const mock = new MockAgentResponder();
    const rpc: ControlRpc = {
      request: async (subject, request, options) => {
        const response = await mock.request(subject, request, options);
        if (response.result?.$case === "ptyOpen" && response.result.ptyOpen.channel) {
          response.result.ptyOpen.channel.relayRoute = "signed.owner-route";
        }
        return response;
      },
    };
    const endpoint = await sessionWith(rpc).resolveExposedPort(7681);
    expect(endpoint.host).toBe("relay.test");
    expect(new URLSearchParams(endpoint.query).get("route")).toBe("signed.owner-route");
    expect(new URLSearchParams(endpoint.query).get("channel")).toBe("mock-pty");
  });

  test("relay endpoint names the machine's own channel so the viewer token is bound to it", async () => {
    const endpoint = await sessionWith(new MockAgentResponder()).resolveExposedPort(7681);
    expect(endpoint.relayChannel).toEqual({
      workspaceId: WS,
      agentId: AGENT,
      channelId: "mock-pty",
    });
  });

  test("relay endpoint refuses a channel registered by another machine or workspace", async () => {
    for (const foreign of [{ workspaceId: "other-workspace" }, { agentId: "other-agent" }]) {
      const mock = new MockAgentResponder();
      const rpc: ControlRpc = {
        request: async (subject, request, options) => {
          const response = await mock.request(subject, request, options);
          if (response.result?.$case === "ptyOpen" && response.result.ptyOpen.channel) {
            Object.assign(response.result.ptyOpen.channel, foreign);
          }
          return response;
        },
      };
      await expect(sessionWith(rpc).resolveExposedPort(7681)).rejects.toThrow(
        "selfhosted stream channel does not belong to this machine",
      );
    }
  });

  test("resolveExposedPort(6080) still routes to desktopEnsure (the desktop plane)", async () => {
    const mock = new MockAgentResponder();
    await sessionWith(mock).resolveExposedPort(6080);
    expect(mock.requests.at(-1)?.req.op?.$case).toBe("desktopEnsure");
  });

  test("interaction sidecar and Browser/Computer frame relays use typed control ops", async () => {
    const mock = new MockAgentResponder();
    const session = new SelfhostedSession({
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      controlRpc: mock,
      relay: RELAY,
      workspaceRoot: "/home/user/project",
      // A command policy on an incapable runner must not disable or rewrite the
      // independent typed Browser/Computer planes.
      operationResourcePolicy: { memoryMaxBytes: 134_217_728 },
      operationResourcePolicySupported: false,
    });
    const ensured = await session.ensureBrowserControl({
      scopeId: `${WS}:attached:device-1`,
      scopeGeneration: "connection-1",
      adminToken: "a".repeat(32),
      allowedOrigins: ["https://app.example"],
    });
    expect(ensured).toEqual({
      port: 17_321,
      sidecarGeneration: "mock-sidecar-1",
    });
    const opened = await session.openBrowserFrames({
      scopeId: `${WS}:attached:device-1`,
      scopeGeneration: "connection-1",
      browserSessionId: "22222222-2222-2222-2222-222222222222",
      controllerGeneration: "controller-1",
      targetId: "target-1",
      viewToken: "b".repeat(32),
      expiresAtMs: String(Date.now() + 60_000),
      format: "jpeg",
      quality: 70,
      maxWidth: 1_440,
      maxHeight: 900,
      everyNthFrame: 1,
    });
    expect(mock.requests.map((request) => request.req.op?.$case).slice(-2)).toEqual([
      "browserControlEnsure",
      "browserFramesOpen",
    ]);
    expect(opened.channel).toMatchObject({ kind: 3, port: 20_000 });
    expect(opened.endpoint).toMatchObject({
      host: "relay.test",
      path: "/stream",
    });
    expect(opened.endpoint.query).toContain("port=20000");
    expect(opened.endpoint.query).toContain("channel=mock-browser-target-1");

    const openedComputer = await session.openComputerFrames({
      scopeId: `${WS}:connected_machine:machine-1`,
      scopeGeneration: "connection-1",
      computerSessionId: "33333333-3333-4333-8333-333333333333",
      controllerGeneration: "controller-2",
      targetId: "window-1",
      viewToken: "c".repeat(32),
      expiresAtMs: String(Date.now() + 60_000),
      format: "png",
      quality: 80,
      maxWidth: 1_200,
      maxHeight: 800,
      everyNthFrame: 2,
    });
    expect(mock.requests.at(-1)?.req.op?.$case).toBe("computerFramesOpen");
    expect(openedComputer.channel).toMatchObject({ kind: 4, port: 20_001 });
    expect(openedComputer.endpoint.query).toContain("port=20001");
    expect(openedComputer.endpoint.query).toContain("channel=mock-computer-window-1");
    expect(mock.requests.every((request) => request.req.resourcePolicy === undefined)).toBe(true);
  });

  test("frame startup failures retain the exact inner control request correlation", async () => {
    let dispatchedRequestId: string | null = null;
    const rpc: ControlRpc = {
      request: async (_subject, req) => {
        dispatchedRequestId = req.requestId;
        return {
          requestId: req.requestId,
          error: {
            code: ErrorCode.ERROR_CODE_STREAM,
            message: "private local capture failure",
            retryable: false,
            detail: { path: "/home/user/capture" },
          },
        };
      },
    };

    const failure = await sessionWith(rpc)
      .openBrowserFrames({
        scopeId: `${WS}:attached:device-1`,
        scopeGeneration: "connection-1",
        browserSessionId: "22222222-2222-2222-2222-222222222222",
        controllerGeneration: "controller-1",
        targetId: "target-1",
        viewToken: "b".repeat(32),
        expiresAtMs: String(Date.now() + 60_000),
        format: "jpeg",
        quality: 70,
        maxWidth: 1_440,
        maxHeight: 900,
        everyNthFrame: 1,
      })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SelfhostedControlError);
    expect((failure as SelfhostedControlError).code).toBe(ErrorCode.ERROR_CODE_STREAM);
    expect((failure as SelfhostedControlError).controlRequestId).toBe(dispatchedRequestId);
    expect(dispatchedRequestId).toMatch(/^[0-9a-f-]{36}$/u);
  });

  test("ping returns true against a live responder, false when offline", async () => {
    const mock = new MockAgentResponder();
    expect(await sessionWith(mock).ping()).toBe(true);
    mock.setOnline(false);
    expect(await sessionWith(mock).ping()).toBe(false);
  });

  test("the ControlRequest carries the session epoch (the fence)", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock, 7);
    await session.exec({ cmd: "true" });
    expect(mock.requests[0]?.req.epoch).toBe(7);
  });

  test("state.manifest is a valid empty Manifest the @openai/agents SDK can read (defined root + object environment)", () => {
    // The per-turn crash root cause: when the routing proxy resolves a selfhosted
    // ACTIVE backend, the SDK reads `session.state.manifest` (validateProvided-
    // SessionManifestUpdate reads `current.root`; serializeManifestEnvironment
    // iterates `current.environment`). Both must be present/well-formed, else the
    // turn crashes with `undefined is not an object (evaluating 'current.root')`.
    const session = sessionWith(new MockAgentResponder());
    const manifest = session.state.manifest;
    expect(manifest).toBeDefined();
    // `current.root` is a defined string (no root-delta crash).
    expect(typeof manifest.root).toBe("string");
    expect(manifest.root.length).toBeGreaterThan(0);
    // `Object.entries(manifest.environment)` works (an object, empty is fine).
    expect(typeof manifest.environment).toBe("object");
    expect(manifest.environment).not.toBeNull();
    expect(Object.entries(manifest.environment)).toEqual([]);
    // The slice is a mutable field so the SDK's `state.manifest = next` write lands
    // on the real backend state (the proxy returns `state` by reference).
    const next = manifest;
    session.state.manifest = next;
    expect(session.state.manifest).toBe(next);
  });

  test("state.environment is a defined object (the GROUP client's end-of-turn serialize reads it)", () => {
    // The post-turn cross-backend serialize bug: the non-owned injected session is
    // serialized via the CONFIGURED (modal) client, whose serializeRemoteSandboxSessionState
    // does `Object.entries(state.environment)`. An absent field crashes the post-turn
    // RunState serialize with "Object.entries requires that input parameter not be
    // null or undefined". So `state.environment` must always be a defined object.
    const threaded = new SelfhostedSession({
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      controlRpc: new MockAgentResponder(),
      relay: RELAY,
      workspaceRoot: "/home/user/project",
      environment: { HOME: "/workspace", FOO: "bar" },
    });
    expect(threaded.state.environment).toEqual({
      HOME: "/workspace",
      FOO: "bar",
    });
    // The negotiation/test path (no env) defaults to `{}` — still a defined object.
    const bare = sessionWith(new MockAgentResponder());
    expect(bare.state.environment).toEqual({});
    expect(Object.entries(bare.state.environment)).toEqual([]);
  });

  test("state.manifest.environment carries the threaded run environment (env-parity → no validateNoEnvironmentDelta throw)", async () => {
    // The pin-to-vm env-delta bug: the SDK injects the selfhosted session NON-OWNED
    // and applies the agent's TARGET manifest as a provided-session delta;
    // validateNoEnvironmentDelta throws "Live sandbox sessions cannot change manifest
    // environment variables" unless the session manifest's environment EQUALS the
    // turn's. The session must carry the run's declared environment for parity.
    const env = {
      GIT_AUTHOR_NAME: "Opengeni Bot",
      HOME: "/workspace",
      DEPLOY_TARGET: "vm2",
    };
    const session = new SelfhostedSession({
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      controlRpc: new MockAgentResponder(),
      relay: RELAY,
      workspaceRoot: "/home/user/project",
      environment: env,
    });
    // The manifest resolves the SAME values the turn declares (the parity the SDK
    // delta-check requires). Manifest.resolveEnvironment() is the public surface
    // over the per-key Environment wrappers serializeManifestEnvironment compares.
    const resolved = await session.state.manifest.resolveEnvironment();
    expect(resolved).toEqual(env);
    // Root parity is also truthful: both the session and target manifest carry
    // the machine's exact effective root.
    expect(session.state.manifest.root).toBe("/home/user/project");
  });

  test("a reconnect that changes the effective root is fenced before dispatch", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock, 0, undefined, {
      workspaceRoot: "/home/user/project",
      resolveOperationAdmission: async () => ({
        connectionInstanceId: CONNECTION_INSTANCE,
        workspaceRoot: "/srv/other-project",
        operationResourcePolicy: {
          memoryMaxBytes: null,
          memoryHighBytes: null,
          cpuMaxMillicores: null,
          revision: 0,
        },
        operationResourcePolicySupported: true,
        operationCpuQuotaSupported: true,
      }),
    });

    const error = await session.exec({ cmd: "pwd" }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: "SelfhostedWorkspaceRootChangedError",
      expectedWorkspaceRoot: "/home/user/project",
      actualWorkspaceRoot: "/srv/other-project",
      retryable: true,
    });
    expect(mock.requests).toHaveLength(0);
  });

  test("the SelfhostedSandboxClient threads its environment into bound sessions' manifests", async () => {
    const env = { API_KEY: "wsval-123", HOME: "/workspace" };
    const rpc: ControlRpc = new MockAgentResponder();
    const client = new SelfhostedSandboxClient({
      workspaceId: WS,
      relay: RELAY,
      workspaceRoot: "/home/user/project",
      controlRpcFactory: () => rpc,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      environment: env,
    });
    // Both create() and resume() bind a session whose manifest carries the env.
    const created = await client.create();
    expect(await created.state.manifest.resolveEnvironment()).toEqual(env);
    const resumed = await client.resume({ agentId: "other-agent" });
    expect(await resumed.state.manifest.resolveEnvironment()).toEqual(env);
    // The persistable state is STILL {agentId} only — env lives only on the live slice.
    expect(await created.serializeSessionState()).toEqual({ agentId: AGENT });
  });
});

describe("host-native Connected Machine path contract", () => {
  // The model/session root is the machine's real absolute root. Relative paths
  // resolve from it; absolute paths remain literal. There is no /workspace alias.

  function execCwdFor(workdir: string | undefined): Promise<string> {
    const mock = new MockAgentResponder({ hostname: "vm" });
    return sessionWith(mock)
      .exec({ cmd: "hostname", ...(workdir !== undefined ? { workdir } : {}) })
      .then(() => {
        return streamedExecRequest(mock).cwd;
      });
  }

  test("an omitted workdir resolves to the exact reported root", async () => {
    expect(await execCwdFor(undefined)).toBe("/home/user/project");
  });

  test("a relative workdir resolves beneath the exact reported root", async () => {
    expect(await execCwdFor("sub/dir")).toBe("/home/user/project/sub/dir");
  });

  test("literal '/workspace' remains literal instead of aliasing the machine root", async () => {
    expect(await execCwdFor("/workspace")).toBe("/workspace");
  });

  test("another absolute workdir remains absolute", async () => {
    expect(await execCwdFor("/tmp")).toBe("/tmp");
  });

  test("absolute filesystem paths are sent unchanged and round-trip", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock);
    await session.writeFile({ path: "/workspace/notes.md", content: "hi" });
    const wop = mock.requests[0]?.req.op;
    if (wop?.$case !== "fsWrite") throw new Error("expected fsWrite");
    expect(wop.fsWrite.path).toBe("/workspace/notes.md");
    const bytes = await session.readFile({ path: "/workspace/notes.md" });
    expect(new TextDecoder().decode(bytes)).toBe("hi");
    const rop = mock.requests[1]?.req.op;
    if (rop?.$case !== "fsRead") throw new Error("expected fsRead");
    expect(rop.fsRead.path).toBe("/workspace/notes.md");
  });

  test("relative filesystem paths resolve beneath the exact root", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock);
    await session.writeFile({ path: "notes.md", content: "hi" });
    const op = mock.requests[0]?.req.op;
    if (op?.$case !== "fsWrite") throw new Error("expected fsWrite");
    expect(op.fsWrite.path).toBe("/home/user/project/notes.md");
  });

  test("placement-private staging uses mode 0600 and idempotent host-side removal", async () => {
    const privatePath = "/tmp/opengeni-private/workspace-imports/authority.curl";
    const signedUrl = "https://files.example.test/download?signature=private";
    const mock = new MockAgentResponder();
    const session = sessionWith(mock);

    await session.writePlacementPrivate({
      path: privatePath,
      content: signedUrl,
      createParents: true,
    });
    const write = mock.requests[0]?.req.op;
    if (write?.$case !== "fsWrite") throw new Error("expected private fsWrite");
    expect(write.fsWrite).toMatchObject({
      path: privatePath,
      createParents: true,
      append: false,
      mode: 0o600,
    });
    expect(new TextDecoder().decode(write.fsWrite.content)).toBe(signedUrl);
    expect(mock.fileText(privatePath)).toBe(signedUrl);

    await session.deletePlacementPrivate(privatePath);
    expect(mock.requests[1]?.req.op).toMatchObject({
      $case: "fsRemove",
      fsRemove: { path: privatePath, recursive: false },
    });
    expect(mock.fileText(privatePath)).toBeUndefined();
    await expect(session.deletePlacementPrivate(privatePath)).resolves.toBeUndefined();
    await expect(
      session.writePlacementPrivate({
        path: "/workspace/not-private",
        content: signedUrl,
      }),
    ).rejects.toThrow(/placement-private path/);
  });
});

describe("effective workspace root threading", () => {
  function wireExecCwd(workspaceRoot: string, workdir: string | undefined): Promise<string> {
    const mock = new MockAgentResponder({ hostname: "vm" });
    const session = sessionWith(mock, 0, undefined, { workspaceRoot });
    return session
      .exec({ cmd: "hostname", ...(workdir !== undefined ? { workdir } : {}) })
      .then(() => {
        return streamedExecRequest(mock).cwd;
      });
  }

  test("the effective root is the default cwd and relative base", async () => {
    expect(await wireExecCwd("/home/u/proj", undefined)).toBe("/home/u/proj");
    expect(await wireExecCwd("/home/u/proj", "sub")).toBe("/home/u/proj/sub");
  });

  test("the filesystem boundary uses the same exact root", async () => {
    const mock = new MockAgentResponder();
    const session = new SelfhostedSession({
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      controlRpc: mock,
      relay: RELAY,
      workspaceRoot: "/home/u/proj",
    });
    await session.writeFile({ path: "sub/file.txt", content: "x" });
    const op = mock.requests[0]?.req.op;
    if (op?.$case !== "fsWrite") throw new Error("expected an fsWrite op on the wire");
    expect(op.fsWrite.path).toBe("/home/u/proj/sub/file.txt");
  });

  test("SelfhostedSandboxClient threads the exact root into every bound session", async () => {
    const rpc = new MockAgentResponder();
    const client = new SelfhostedSandboxClient({
      workspaceId: WS,
      relay: RELAY,
      controlRpcFactory: () => rpc,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      workspaceRoot: "/home/u/proj",
    });
    const resumed = await client.resume({ agentId: AGENT });
    await resumed.writeFile({ path: "notes.md", content: "hi" });
    const op = rpc.requests.at(-1)?.req.op;
    if (op?.$case !== "fsWrite") throw new Error("expected an fsWrite op on the wire");
    expect(op.fsWrite.path).toBe("/home/u/proj/notes.md");
  });
});

describe("AgentError → runtime reason mapping (the M3 ruling)", () => {
  const err = (code: ErrorCode, retryable = false): AgentError => ({
    code,
    message: `e${code}`,
    retryable,
    detail: {},
  });

  test("an offline Connected Machine names itself for telemetry, a compute sandbox does not", async () => {
    class ComputeLike extends SelfhostedSession {
      override readonly backendId = "compute" as const;
    }
    const deps = {
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      workspaceRoot: "/home/user/project",
      relay: RELAY,
      controlRpc: {
        request: async (_subject: string, req: ControlRequest) => ({
          requestId: req.requestId,
          error: err(ErrorCode.ERROR_CODE_AGENT_OFFLINE),
          result: undefined,
        }),
      },
    };
    for (const [Session, machine] of [
      [SelfhostedSession, AGENT],
      [ComputeLike, null],
    ] as const) {
      for (const admission of [{}, { resolveOperationAdmission: async () => null }]) {
        const error = await new Session({ ...deps, ...admission }).pathExists("a.txt").then(
          () => null,
          (thrown) => thrown,
        );
        expect(error).toBeInstanceOf(SelfhostedControlError);
        expect(error.agentOffline).toBe(true);
        expect(error.offlineConnectedMachineId).toBe(machine);
      }
    }
  });

  test("AGENT_OFFLINE → agent_offline, NOT a NotFound", () => {
    const mapped = agentErrorToControlError(err(ErrorCode.ERROR_CODE_AGENT_OFFLINE));
    expect(mapped.reason).toBe("agent_offline");
    expect(mapped.agentOffline).toBe(true);
    expect(mapped.osNotFound).toBe(false);
    expect(isProviderSandboxNotFoundError("selfhosted", mapped)).toBe(false);
  });

  test("TIMEOUT → agent_reconnecting + retryable (the turn pauses + retries)", () => {
    const mapped = agentErrorToControlError(
      err(ErrorCode.ERROR_CODE_TIMEOUT, true),
      "inner-control-request",
    );
    expect(mapped.reason).toBe("agent_reconnecting");
    expect(mapped.retryable).toBe(true);
    expect(mapped.controlRequestId).toBe("inner-control-request");
  });

  test("CONSENT_REQUIRED → consent_required", () => {
    expect(agentErrorToControlError(err(ErrorCode.ERROR_CODE_CONSENT_REQUIRED)).reason).toBe(
      "consent_required",
    );
  });

  test("DRAINING → no capability reason, retryable + draining", () => {
    const mapped = agentErrorToControlError(err(ErrorCode.ERROR_CODE_DRAINING));
    expect(mapped.reason).toBeNull();
    expect(mapped.retryable).toBe(true);
    expect(mapped.draining).toBe(true);
  });

  test("FENCED → no capability reason, retryable + fenced (epoch re-resolve)", () => {
    const mapped = agentErrorToControlError(err(ErrorCode.ERROR_CODE_FENCED));
    expect(mapped.reason).toBeNull();
    expect(mapped.retryable).toBe(true);
    expect(mapped.fenced).toBe(true);
  });

  test("NOT_FOUND → osNotFound, no machine-liveness reason", () => {
    const mapped = agentErrorToControlError(err(ErrorCode.ERROR_CODE_NOT_FOUND));
    expect(mapped.reason).toBeNull();
    expect(mapped.osNotFound).toBe(true);
  });

  test("PAYLOAD_TOO_LARGE stays an operation error and does not poison liveness", () => {
    const mapped = agentErrorToControlError(err(ErrorCode.ERROR_CODE_PAYLOAD_TOO_LARGE));
    expect(mapped.reason).toBeNull();
    expect(mapped.agentOffline).toBe(false);
    expect(mapped.retryable).toBe(false);
  });

  test("a no-responder ControlResponse maps to agent_offline", () => {
    const res = offlineControlResponse("req-1");
    expect(res.error?.code).toBe(ErrorCode.ERROR_CODE_AGENT_OFFLINE);
    expect(agentErrorToControlError(res.error!).reason).toBe("agent_offline");
  });

  test("a request-timeout ControlResponse maps to agent_reconnecting", () => {
    const res = timeoutControlResponse("req-1");
    expect(res.error?.code).toBe(ErrorCode.ERROR_CODE_TIMEOUT);
    expect(agentErrorToControlError(res.error!).reason).toBe("agent_reconnecting");
  });

  test("an offline mock surfaces agent_offline on exec (never a NotFound)", async () => {
    const mock = new MockAgentResponder({ online: false });
    let offlineError: unknown;
    try {
      await sessionWith(mock).exec({ cmd: "true" });
    } catch (e) {
      offlineError = e;
    }
    expect(offlineError).toBeInstanceOf(SelfhostedControlError);
    expect((offlineError as SelfhostedControlError).reason).toBe("agent_offline");
    expect(isProviderSandboxNotFoundError("selfhosted", offlineError)).toBe(false);
  });
});

describe("isProviderSandboxNotFoundError — selfhosted ALWAYS false (no rival cold-create)", () => {
  test("returns false for every selfhosted error shape (offline / 404 / terminated text)", () => {
    // Even a literal '404'/'not found'/'terminated' that flips Modal stays FALSE
    // for selfhosted — the machine is not recreatable.
    for (const e of [
      { status: 404 },
      new Error("sandbox not found"),
      new Error("box no longer running"),
      new Error("has been terminated"),
      { code: "AGENT_OFFLINE", message: "no responders" },
      undefined,
    ]) {
      expect(isProviderSandboxNotFoundError("selfhosted", e)).toBe(false);
    }
  });

  test("Modal requires typed or exact terminal evidence before declaring NotFound", () => {
    expect(isProviderSandboxNotFoundError("modal", { status: 404 })).toBe(true);
    expect(
      isProviderSandboxNotFoundError(
        "modal",
        new Error("Modal sandbox sb-selfhosted-test not found (has been terminated)"),
      ),
    ).toBe(true);
    expect(isProviderSandboxNotFoundError("modal", new Error("sandbox not found"))).toBe(false);
  });
});

describe("SelfhostedSandboxClient — create/resume bind + serialize round-trips {agentId}", () => {
  function client(agentId?: string): SelfhostedSandboxClient {
    const rpc: ControlRpc = new MockAgentResponder();
    return new SelfhostedSandboxClient({
      workspaceId: WS,
      relay: RELAY,
      workspaceRoot: "/home/user/project",
      controlRpcFactory: () => rpc,
      ...(agentId ? { agentId } : {}),
      connectionInstanceId: CONNECTION_INSTANCE,
    });
  }

  test("backendId is selfhosted (the resume fence + registry invariant)", () => {
    expect(client(AGENT).backendId).toBe("selfhosted");
  });

  test("create() binds a session to the live subject", async () => {
    const session = await client(AGENT).create();
    expect(session).toBeInstanceOf(SelfhostedSession);
    expect(session.agentId).toBe(AGENT);
  });

  test("resume(state) re-addresses the subject from {agentId} (no provider state)", async () => {
    const session = await client().resume({ agentId: "agent-from-state" });
    expect(session.agentId).toBe("agent-from-state");
  });

  test("serializeSessionState → {agentId} ONLY; deserialize round-trips it", async () => {
    const c = client(AGENT);
    const serialized = await c.serializeSessionState({ agentId: AGENT });
    expect(serialized).toEqual({ agentId: AGENT });
    const back = await c.deserializeSessionState(serialized as unknown as Record<string, unknown>);
    expect(back).toEqual({ agentId: AGENT });
  });

  test("deserialize reads agentId nested under providerState (envelope shape)", async () => {
    const back = await client().deserializeSessionState({
      providerState: { agentId: "nested" },
    });
    expect(back).toEqual({ agentId: "nested" });
  });

  test("selfhosted is not persistable (no owned state to snapshot)", async () => {
    expect(await client(AGENT).canPersistOwnedSessionState()).toBe(false);
  });

  test("a live SelfhostedSession serializes its own state to {agentId}", async () => {
    const session = sessionWith(new MockAgentResponder());
    expect(await session.serializeSessionState()).toEqual({ agentId: AGENT });
  });
});

describe("NatsControlRpc — offline-until-NATS (boot never requires a live NATS)", () => {
  test("transient thrown/null connection acquisition is retried on later requests", async () => {
    const { NatsControlRpc } = await import("../src/sandbox");
    let attempts = 0;
    const rpc = new NatsControlRpc(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("bus starting");
      if (attempts === 2) return null;
      return {
        request: async (_subject, payload) => {
          const req = ControlRequest.decode(payload);
          return {
            data: ControlResponse.encode({
              requestId: req.requestId,
              result: {
                $case: "ping",
                ping: { nonce: "1", agentMonotonicMs: "1", controlReplayTokens: [] },
              },
            }).finish(),
          };
        },
      };
    });
    const req = {
      requestId: "retry-connection",
      epoch: 0,
      op: { $case: "ping", ping: { nonce: "1", controlReplayWindowMs: "0" } },
    } as ControlRequest;

    expect((await rpc.request("agent.x.y.rpc", req, { timeoutMs: 10 })).error?.code).toBe(
      ErrorCode.ERROR_CODE_AGENT_OFFLINE,
    );
    expect((await rpc.request("agent.x.y.rpc", req, { timeoutMs: 10 })).error?.code).toBe(
      ErrorCode.ERROR_CODE_AGENT_OFFLINE,
    );
    expect((await rpc.request("agent.x.y.rpc", req, { timeoutMs: 10 })).result?.$case).toBe("ping");
    expect(attempts).toBe(3);
  });

  test("concurrent first requests share one connection acquisition", async () => {
    const { NatsControlRpc } = await import("../src/sandbox");
    let attempts = 0;
    const rpc = new NatsControlRpc(async () => {
      attempts += 1;
      await Promise.resolve();
      return {
        request: async (_subject, payload) => {
          const req = ControlRequest.decode(payload);
          return {
            data: ControlResponse.encode({
              requestId: req.requestId,
              result: {
                $case: "ping",
                ping: { nonce: "1", agentMonotonicMs: "1", controlReplayTokens: [] },
              },
            }).finish(),
          };
        },
      };
    });
    const req = {
      requestId: "shared-connect",
      epoch: 0,
      op: { $case: "ping", ping: { nonce: "1", controlReplayWindowMs: "0" } },
    } as ControlRequest;

    const [first, second] = await Promise.all([
      rpc.request("agent.x.y.rpc", req, { timeoutMs: 10 }),
      rpc.request("agent.x.y.rpc", { ...req, requestId: "shared-connect-2" }, { timeoutMs: 10 }),
    ]);
    expect(first.result?.$case).toBe("ping");
    expect(second.result?.$case).toBe("ping");
    expect(attempts).toBe(1);
  });

  test("a no-responders transport error maps to agent_offline (never NotFound)", async () => {
    const { NatsControlRpc } = await import("../src/sandbox");
    const rpc = new NatsControlRpc(async () => ({
      request: async () => {
        const e = new Error("503 no responders");
        (e as { code?: string }).code = "503";
        throw e;
      },
    }));
    const res = await rpc.request(
      "agent.x.y.rpc",
      {
        requestId: "r",
        epoch: 0,
        op: { $case: "ping", ping: { nonce: "1", controlReplayWindowMs: "0" } },
      } as ControlRequest,
      { timeoutMs: 10 },
    );
    expect(res.error?.code).toBe(ErrorCode.ERROR_CODE_AGENT_OFFLINE);
  });

  test("a request-timeout transport error maps to agent_reconnecting", async () => {
    const { NatsControlRpc } = await import("../src/sandbox");
    const rpc = new NatsControlRpc(async () => ({
      request: async () => {
        const e = new Error("TIMEOUT");
        (e as { code?: string }).code = "TIMEOUT";
        throw e;
      },
    }));
    const res = await rpc.request(
      "agent.x.y.rpc",
      {
        requestId: "r",
        epoch: 0,
        op: { $case: "ping", ping: { nonce: "1", controlReplayWindowMs: "0" } },
      } as ControlRequest,
      { timeoutMs: 10 },
    );
    expect(res.error?.code).toBe(ErrorCode.ERROR_CODE_TIMEOUT);
  });

  test("a live connection round-trips an encoded ControlRequest/Response", async () => {
    const { NatsControlRpc } = await import("../src/sandbox");
    // A fake NATS connection that decodes the request, answers a ping, re-encodes.
    const rpc = new NatsControlRpc(async () => ({
      request: async (_subject: string, payload: Uint8Array) => {
        const req = ControlRequest.decode(payload);
        const res: ControlResponse = {
          requestId: req.requestId,
          error: undefined,
          result: {
            $case: "ping",
            ping: {
              nonce: req.op?.$case === "ping" ? req.op.ping.nonce : "",
              agentMonotonicMs: "1",
              controlReplayTokens: [],
            },
          },
        };
        return { data: ControlResponse.encode(res).finish() };
      },
    }));
    const session = sessionWith(rpc);
    expect(await session.ping("42")).toBe(true);
  });

  test("a request bound to a replaced agent connection ends at once, never sent", async () => {
    const { NatsControlRpc, CONNECTION_REPLACED_DETAIL_KEY } = await import("../src/sandbox");
    let deliveries = 0;
    const rpc = new NatsControlRpc(async () => ({
      supportsHeaders: true,
      request: async () => {
        deliveries += 1;
        throw Object.assign(new Error("503 no responders"), { code: "503" });
      },
    }));
    let checks = 0;
    const startedAt = Date.now();
    const res = await rpc.request(
      "agent.x.y.rpc",
      {
        requestId: "r",
        epoch: 0,
        op: { $case: "ping", ping: { nonce: "1", controlReplayWindowMs: "0" } },
      } as ControlRequest,
      {
        timeoutMs: 50,
        // The agent restarted after the first delivery found no responder.
        connectionCurrent: async () => (checks += 1) < 2,
      },
    );
    expect(res.error?.code).toBe(ErrorCode.ERROR_CODE_AGENT_OFFLINE);
    expect(res.error?.message).toMatch(/was replaced before this request reached it/);
    expect(res.error?.detail[CONNECTION_REPLACED_DETAIL_KEY]).toBeDefined();
    // Well inside the transport's 120 s recovery allowance.
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(deliveries).toBe(2);
  });

  test("a Connected Machine read in flight when its agent restarts is read again from the new agent", async () => {
    const { NatsControlRpc } = await import("../src/sandbox");
    const NEW_INSTANCE = "33333333-3333-4333-8333-333333333333";
    const mock = new MockAgentResponder({ files: { "/home/user/project/a.txt": "kept" } });
    let live = CONNECTION_INSTANCE;
    const subjects: string[] = [];
    const rpc = new NatsControlRpc(async () => ({
      supportsHeaders: true,
      request: async (subject: string, payload: Uint8Array) => {
        subjects.push(subject);
        if (!subject.includes(live)) {
          throw Object.assign(new Error("503 no responders"), { code: "503" });
        }
        if (subject.includes(CONNECTION_INSTANCE)) {
          // The agent restarts: its old connection is gone, a new one is live.
          live = NEW_INSTANCE;
          throw Object.assign(new Error("503 no responders"), { code: "503" });
        }
        const base = subject.split(".replay.")[0]!;
        const answer = await mock.request(base, ControlRequest.decode(payload), {
          timeoutMs: 1_000,
        });
        return {
          data: ControlResponse.encode(answer).finish(),
          headers: { get: (name: string) => (name === "Opengeni-Control-Replay" ? "1" : "") },
        };
      },
    }));
    const session = sessionWith(rpc, 0, undefined, {
      resolveOperationAdmission: async () => ({
        connectionInstanceId: live,
        workspaceRoot: "/home/user/project",
        operationResourcePolicy: {
          memoryMaxBytes: null,
          memoryHighBytes: null,
          cpuMaxMillicores: null,
          revision: 0,
        },
        operationResourcePolicySupported: false,
        operationCpuQuotaSupported: false,
      }),
    });
    const startedAt = Date.now();
    const bytes = await session.readFile({ path: "/home/user/project/a.txt" });
    expect(new TextDecoder().decode(bytes)).toBe("kept");
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(subjects.some((subject) => subject.includes(NEW_INSTANCE))).toBe(true);
  });

  test("a request that still waits asks the shared check; a failed one asks for itself", async () => {
    const { NatsControlRpc } = await import("../src/sandbox");
    const NEW_INSTANCE = "33333333-3333-4333-8333-333333333333";
    const mock = new MockAgentResponder({ files: { "/home/user/project/a.txt": "kept" } });
    for (const answers of ["nothing", "no responders"] as const) {
      let live = CONNECTION_INSTANCE;
      const asked = { waiting: 0, direct: 0 };
      const rpc = new NatsControlRpc(async () => ({
        supportsHeaders: false,
        request: async (subject: string, payload: Uint8Array) => {
          if (subject.includes(CONNECTION_INSTANCE)) {
            live = NEW_INSTANCE;
            if (answers === "nothing") return await new Promise<never>(() => {});
            throw Object.assign(new Error("503 no responders"), { code: "503" });
          }
          const answer = await mock.request(subject, ControlRequest.decode(payload), {
            timeoutMs: 1_000,
          });
          return { data: ControlResponse.encode(answer).finish() };
        },
      }));
      const session = sessionWith(rpc, 0, undefined, {
        resolveOperationAdmission: async () => ({
          connectionInstanceId: live,
          workspaceRoot: "/home/user/project",
          operationResourcePolicy: {
            memoryMaxBytes: null,
            memoryHighBytes: null,
            cpuMaxMillicores: null,
            revision: 0,
          },
          operationResourcePolicySupported: false,
          operationCpuQuotaSupported: false,
        }),
        liveConnectionInstance: async () => {
          asked.direct++;
          return live;
        },
        waitingConnectionInstance: async () => {
          asked.waiting++;
          return live;
        },
      });
      const startedAt = Date.now();
      const bytes = await session.readFile({ path: "/home/user/project/a.txt" });
      expect(new TextDecoder().decode(bytes)).toBe("kept");
      expect(Date.now() - startedAt).toBeLessThan(4_000);
      expect(asked.waiting).toBe(answers === "nothing" ? 1 : 0);
      if (answers === "no responders") expect(asked.direct).toBeGreaterThan(0);
    }
  });

  test("no answer about the machine's connection does not end the wait", async () => {
    const { NatsControlRpc } = await import("../src/sandbox");
    const mock = new MockAgentResponder({ files: { "/home/user/project/a.txt": "kept" } });
    let asked = 0;
    let sent = 0;
    const rpc = new NatsControlRpc(async () => ({
      supportsHeaders: false,
      request: async (subject: string, payload: Uint8Array) => {
        sent++;
        await Bun.sleep(1_500);
        const answer = await mock.request(subject, ControlRequest.decode(payload), {
          timeoutMs: 1_000,
        });
        return { data: ControlResponse.encode(answer).finish() };
      },
    }));
    // For example an agent whose claim ran out for a moment, or an enrollment
    // this chat cannot see.
    const unknown = async () => {
      asked++;
      return null;
    };
    const session = sessionWith(rpc, 0, undefined, {
      liveConnectionInstance: unknown,
      waitingConnectionInstance: unknown,
    });
    const bytes = await session.readFile({ path: "/home/user/project/a.txt" });
    expect(new TextDecoder().decode(bytes)).toBe("kept");
    expect(asked).toBeGreaterThan(0);
    expect(sent).toBe(1);
  });
});

describe("SelfhostedSession — secret references (W1, CM-1/CM-2)", () => {
  const CANARY = "cm-canary 'q' \"d\" $HOME `id`\nline2";

  async function execWithSecret(
    root: string,
    cmd: string,
    args: { shell?: string } = {},
  ): Promise<{ mock: MockAgentResponder; error: unknown }> {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock, 0, undefined, {
      workspaceRoot: root,
      transientExecEnvironment: () => ({ OPENGENI_CODEMODE_TOKEN: "codemode-bearer" }),
    });
    const resolver = createStaticSecretResolver({ Canary: CANARY });
    const prepared = await prepareSecretExec(cmd, {
      resolver,
      dialect: null,
      use: { surface: "shell", toolName: "exec_command" },
    });
    expect(prepared?.carry).toBeTruthy();
    const error = await runWithSecretCarry(prepared!.carry, () =>
      session.exec({ cmd: prepared!.text, ...args }),
    ).then(
      () => null,
      (reason: unknown) => reason,
    );
    return { mock, error };
  }

  test("POSIX machine: forced /bin/sh, values only in ExecRequest.env", async () => {
    const { mock, error } = await execWithSecret(
      "/home/user/project",
      'printf %s "{{secret:Canary}}"',
    );
    expect(error).toBeNull();
    const exec = streamedExecRequest(mock);
    expect(exec.command).toEqual(["/bin/sh", "-c", 'printf %s "${OPENGENI_SECRET_0}"']);
    expect(exec.shell).toBe(false);
    expect(Object.keys(exec.env).sort()).toEqual(["OPENGENI_CODEMODE_TOKEN", "OPENGENI_SECRET_0"]);
    expect(exec.env.OPENGENI_SECRET_0).toBe(CANARY);
    expect(JSON.stringify(exec.command)).not.toContain("cm-canary");
  });

  test("an explicit supported shell is honoured", async () => {
    const { mock, error } = await execWithSecret("/home/user/project", "echo {{secret:Canary}}", {
      shell: "bash",
    });
    expect(error).toBeNull();
    expect(streamedExecRequest(mock).command).toEqual([
      "bash",
      "-c",
      'echo "${OPENGENI_SECRET_0}"',
    ]);
  });

  test("Windows machine: forced powershell -NoProfile -NonInteractive -Command", async () => {
    const { mock, error } = await execWithSecret(
      "C:/Users/user/project",
      "Write-Output '{{secret:Canary}}'",
    );
    expect(error).toBeNull();
    const exec = streamedExecRequest(mock);
    expect(exec.command).toEqual([
      "powershell",
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      'Write-Output "${env:OPENGENI_SECRET_0}"',
    ]);
    expect(exec.env.OPENGENI_SECRET_0).toBe(CANARY);
  });

  test.each(["cmd", "C:\\Windows\\System32\\cmd.exe", "fish"])(
    "%s is refused before dispatch with unsupported_shell",
    async (shell) => {
      const { mock, error } = await execWithSecret(
        "C:/Users/user/project",
        "echo {{secret:Canary}}",
        {
          shell,
        },
      );
      expect(isSecretReferenceError(error)).toBe(true);
      expect((error as SecretReferenceError).failures[0]?.code).toBe("unsupported_shell");
      expect(mock.requests.some((request) => request.req.op?.$case === "opStart")).toBe(false);
    },
  );

  test("Windows exec_command splices secrets for the PowerShell it runs", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock, 0, undefined, { workspaceRoot: "C:/Users/user/project" });
    const prepared = await prepareSecretExec("Write-Output '{{secret:Canary}}'", {
      resolver: createStaticSecretResolver({ Canary: CANARY }),
      dialect: null,
      use: { surface: "shell", toolName: "exec_command" },
    });
    await runWithSecretCarry(prepared!.carry, () => session.execCommand({ cmd: prepared!.text }));
    const exec = streamedExecRequest(mock);
    expect(exec.command).toEqual([
      "powershell.exe",
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      'Write-Output "${env:OPENGENI_SECRET_0}"',
    ]);
    expect(exec.env.OPENGENI_SECRET_0).toBe(CANARY);
  });

  test("commands without references are byte-identical (machine default shell)", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock);
    await session.exec({ cmd: "echo plain" });
    const exec = streamedExecRequest(mock);
    expect(exec.command).toEqual(["echo plain"]);
    expect(exec.shell).toBe(true);
    expect(exec.env).toEqual({});
  });

  test("the session never persists secret env (CM-4: no ambient env copy)", async () => {
    const { mock } = await execWithSecret("/home/user/project", "true {{secret:Canary}}");
    expect(mock.requests.length).toBeGreaterThan(0);
    const session = sessionWith(new MockAgentResponder());
    expect(session.state.environment).toEqual({});
    expect(session.state.manifest.environment).toEqual({});
  });

  test("attempt-end cleanup removes the machine's secretfile scope recursively", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock, 0, undefined, { workspaceRoot: "/home/user/project" });
    const prepared = await prepareSecretExec("cat {{secretfile:Canary}}", {
      resolver: createStaticSecretResolver({ Canary: CANARY }),
      dialect: null,
      use: { surface: "shell", toolName: "exec_command" },
    });
    await runWithSecretCarry(prepared!.carry, () => session.exec({ cmd: prepared!.text }));
    const write = mock.requests.find((entry) => entry.req.op?.$case === "fsWrite")?.req.op;
    if (write?.$case !== "fsWrite") throw new Error("expected the secretfile fsWrite");
    const scopeDir = `/tmp/opengeni-private/secrets/${prepared!.carry.scope}`;
    expect(write.fsWrite.path.startsWith(`${scopeDir}/`)).toBe(true);
    expect(write.fsWrite.mode).toBe(0o600);

    await session.clearSecretFilesForAttempt();
    const removes = mock.requests.filter((entry) => entry.req.op?.$case === "fsRemove");
    expect(removes.map((entry) => entry.req.op)).toEqual([
      { $case: "fsRemove", fsRemove: { path: scopeDir, recursive: true, runAs: "" } },
    ]);
    // Idempotent: the scope is forgotten once removed.
    await session.clearSecretFilesForAttempt();
    expect(mock.requests.filter((entry) => entry.req.op?.$case === "fsRemove")).toHaveLength(1);
  });

  test("an exec gives up at its deadline while a secret file is still being written", async () => {
    const events: string[] = [];
    class SlowWrites extends MockAgentResponder {
      override async request(
        subject: string,
        req: ControlRequest,
        opts: { timeoutMs: number },
      ): Promise<ControlResponse> {
        if (req.op?.$case === "fsWrite") {
          await Bun.sleep(150);
          events.push("write");
        }
        if (req.op?.$case === "fsRemove") events.push("remove");
        return await super.request(subject, req, opts);
      }
    }
    const mock = new SlowWrites();
    const session = sessionWith(mock, 0, undefined, {
      workspaceRoot: "/home/user/project",
      execTimeoutMs: 50,
    });
    const prepared = await prepareSecretExec("cat {{secretfile:Canary}} {{secretfile:Other}}", {
      resolver: createStaticSecretResolver({ Canary: CANARY, Other: "other" }),
      dialect: null,
      use: { surface: "shell", toolName: "exec_command" },
    });
    const startedAt = Date.now();
    const error = await runWithSecretCarry(prepared!.carry, () =>
      session.exec({ cmd: prepared!.text }),
    ).then(
      () => null,
      (reason: unknown) => reason,
    );
    // The exec gives up at its deadline, with the first write still in flight.
    expect(String(error)).toMatch(/did not respond in time/);
    expect(Date.now() - startedAt).toBeLessThan(140);
    expect(events).toEqual([]);
    expect(mock.requests.some((entry) => entry.req.op?.$case === "opStart")).toBe(false);
    // The preparation it left finishes on its own; nothing waits for it.
    await Bun.sleep(350);
  });
});

describe("SelfhostedSession.browserControlHttp", () => {
  const call = {
    scopeId: `${WS}:attached:device-1`,
    scopeGeneration: "connection-1",
    method: "GET" as const,
    path: "/v1/health",
    bearerToken: "a".repeat(32),
    timeoutMs: 1_000,
    maxResponseBytes: 64,
  };

  function nativeSession(
    answer: (request: ControlRequest) => ControlResponse["result"] | ControlResponse["error"],
    supported = true,
  ) {
    const ops: ControlRequest[] = [];
    const rpc: ControlRpc = {
      request: async (_subject, req) => {
        ops.push(req);
        const answered = answer(req);
        if (answered && "code" in answered) return { requestId: req.requestId, error: answered };
        return { requestId: req.requestId, result: answered };
      },
    };
    const session = new SelfhostedSession({
      workspaceId: WS,
      agentId: AGENT,
      connectionInstanceId: CONNECTION_INSTANCE,
      controlRpc: rpc,
      relay: RELAY,
      workspaceRoot: "/home/user/project",
      browserControlHttpSupported: supported,
    });
    return { session, ops };
  }

  test("an incapable runner is never asked", async () => {
    const { session, ops } = nativeSession(() => undefined, false);
    expect(await session.browserControlHttp(call)).toEqual({ kind: "unsupported" });
    expect(ops).toHaveLength(0);
  });

  test("an absent controller is reported as undelivered", async () => {
    const { session } = nativeSession(() => ({
      code: ErrorCode.ERROR_CODE_NOT_FOUND,
      message: "no controller",
      retryable: false,
    }));
    expect(await session.browserControlHttp(call)).toEqual({ kind: "controller_absent" });
  });

  test("a spooled body is drained in order without repeating the request", async () => {
    const full = new TextEncoder().encode("0123456789abcdefghij");
    const { session, ops } = nativeSession((req) => {
      const op = req.op;
      if (op?.$case === "browserControlHttp") {
        expect(op.browserControlHttp).toMatchObject({
          scopeId: call.scopeId,
          method: "GET",
          path: "/v1/health",
          hasBody: false,
          maxResponseBytes: "64",
        });
        return {
          $case: "browserControlHttp",
          browserControlHttp: {
            status: 200,
            headers: [{ name: "Content-Type", value: "application/json" }],
            body: full.slice(0, 8),
            totalBytes: String(full.byteLength),
            spoolId: "spool-1",
          },
        };
      }
      if (op?.$case === "browserControlHttpRead") {
        const offset = Number(op.browserControlHttpRead.offset);
        const data = full.slice(offset, offset + 8);
        return {
          $case: "browserControlHttpRead",
          browserControlHttpRead: { data, done: offset + data.byteLength >= full.byteLength },
        };
      }
      throw new Error(`unexpected op ${op?.$case}`);
    });
    const outcome = await session.browserControlHttp(call);
    expect(outcome.kind).toBe("response");
    if (outcome.kind !== "response") return;
    expect(outcome.status).toBe(200);
    expect(outcome.headers.get("content-type")).toBe("application/json");
    expect(new TextDecoder().decode(outcome.body)).toBe("0123456789abcdefghij");
    expect(ops.map((op) => op.op?.$case)).toEqual([
      "browserControlHttp",
      "browserControlHttpRead",
      "browserControlHttpRead",
    ]);
  });

  test("a response longer than the caller's bound is refused", async () => {
    const { session } = nativeSession(() => ({
      $case: "browserControlHttp",
      browserControlHttp: {
        status: 200,
        headers: [],
        body: new Uint8Array(4),
        totalBytes: "65",
        spoolId: "spool-1",
      },
    }));
    await expect(session.browserControlHttp(call)).rejects.toThrow(/length is invalid/);
  });
});

describe("SelfhostedSession — credential profiles (native env path)", () => {
  const TOKEN = "ghp_fakeNativeProfileToken";
  const reference = ["{", "{secret:Token}}"].join("");
  const credentials = () =>
    createCredentialEnvironment({
      resolver: createStaticSecretResolver({ Token: TOKEN, Canary: "native-canary" }),
      load: async () => ({
        entries: [{ name: "GH_TOKEN", reference, source: { scope: "workspace", sessionId: null } }],
        gitHelper: false,
      }),
    });

  async function execWithProfile(cmd: string, args: { shell?: string; login?: boolean } = {}) {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock, 0, undefined, {
      workspaceRoot: "/home/user/project",
      transientExecEnvironment: () => ({ OPENGENI_CODEMODE_TOKEN: "codemode-bearer" }),
    });
    const prepared = await prepareSecretExec(cmd, {
      resolver: createStaticSecretResolver({ Token: TOKEN, Canary: "native-canary" }),
      dialect: null,
      use: { surface: "shell", toolName: "exec_command" },
      credentials: credentials(),
    });
    await runWithSecretCarry(prepared?.carry ?? null, () =>
      session.exec({ cmd: prepared?.text ?? cmd, ...args }),
    );
    return streamedExecRequest(mock);
  }

  test("profile variables ride ExecRequest.env; the command and shell are unchanged", async () => {
    const exec = await execWithProfile("gh pr list", { login: true });
    const plainMock = new MockAgentResponder();
    await sessionWith(plainMock, 0, undefined, { workspaceRoot: "/home/user/project" }).exec({
      cmd: "gh pr list",
      login: true,
    });
    const plain = streamedExecRequest(plainMock);
    expect(exec.command).toEqual(plain.command);
    expect(exec.shell).toBe(plain.shell);
    expect(exec.env).toEqual({
      GH_TOKEN: TOKEN,
      OPENGENI_CODEMODE_TOKEN: "codemode-bearer",
      OPENGENI_CREDENTIAL_PROFILE_VARS: "GH_TOKEN",
    });
    expect(JSON.stringify(exec.command)).not.toContain(TOKEN);
  });

  test("with a reference too, both reach the process and only names are in the text", async () => {
    const canary = ["{", "{secret:Canary}}"].join("");
    const exec = await execWithProfile(`printf %s "${canary}"`);
    expect(exec.command).toEqual(["/bin/sh", "-c", 'printf %s "${OPENGENI_SECRET_0}"']);
    expect(exec.env).toEqual({
      GH_TOKEN: TOKEN,
      OPENGENI_CODEMODE_TOKEN: "codemode-bearer",
      OPENGENI_CREDENTIAL_PROFILE_VARS: "GH_TOKEN",
      OPENGENI_SECRET_0: "native-canary",
    });
  });
});

describe("SelfhostedSession — on-demand transient values", () => {
  test("exec awaits an async provider and sends its values", async () => {
    const mock = new MockAgentResponder();
    let calls = 0;
    const session = sessionWith(mock, 0, undefined, {
      transientExecEnvironment: async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { OPENGENI_PERSONAL_GIT_PASS_0: `pass-${calls}` };
      },
    });

    await session.exec({ cmd: "git push" });
    await session.exec({ cmd: "git push" });

    expect(streamedExecRequest(mock, 0).env).toEqual({ OPENGENI_PERSONAL_GIT_PASS_0: "pass-1" });
    expect(streamedExecRequest(mock, 1).env).toEqual({ OPENGENI_PERSONAL_GIT_PASS_0: "pass-2" });
    expect(JSON.stringify(await session.serializeSessionState())).not.toContain("pass-");
  });

  test("a failing provider never fails the command", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock, 0, undefined, {
      transientExecEnvironment: async () => {
        throw new Error("mint failed");
      },
    });
    await session.exec({ cmd: "true" });
    expect(streamedExecRequest(mock).env).toEqual({});
  });

  test("Git config from a credential profile and from Opengeni both reach the command", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock, 0, undefined, {
      workspaceRoot: "/home/user/project",
      transientExecEnvironment: async () => ({
        OPENGENI_PERSONAL_GIT_PASS_0: "broker-pass",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "url.https://api.example.test/v1/git/personal/route.insteadOf",
        GIT_CONFIG_VALUE_0: "https://github.com/octocat/private",
      }),
    });
    const prepared = await prepareSecretExec("git push", {
      resolver: createStaticSecretResolver({ Token: "ghp_profileToken" }),
      dialect: null,
      use: { surface: "shell", toolName: "exec_command" },
      credentials: createCredentialEnvironment({
        resolver: createStaticSecretResolver({ Token: "ghp_profileToken" }),
        load: async () => ({
          entries: [
            {
              name: "GH_TOKEN",
              reference: ["{", "{secret:Token}}"].join(""),
              source: { scope: "workspace", sessionId: null },
            },
          ],
          gitHelper: true,
        }),
      }),
    });
    await runWithSecretCarry(prepared?.carry ?? null, () =>
      session.exec({ cmd: prepared?.text ?? "git push" }),
    );
    const env = streamedExecRequest(mock).env;
    expect(env.GIT_CONFIG_COUNT).toBe("3");
    expect(env.GIT_CONFIG_KEY_0).toBe("credential.https://github.com.helper");
    expect(env.GIT_CONFIG_KEY_1).toBe("credential.https://github.com.helper");
    expect(env.GIT_CONFIG_KEY_2).toBe(
      "url.https://api.example.test/v1/git/personal/route.insteadOf",
    );
    expect(env.GIT_CONFIG_VALUE_2).toBe("https://github.com/octocat/private");
    expect(env.OPENGENI_PERSONAL_GIT_PASS_0).toBe("broker-pass");
  });

  test("a runner with the GitHub gateway proxy gets the request as a field, never as env", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock, 0, undefined, {
      githubGatewayProxySupported: true,
      transientExecEnvironment: async () => ({
        OPENGENI_PERSONAL_GIT_PASS_0: "broker-pass",
        ...githubGatewayRequestEnvironment({
          origin: "https://api.example.test",
          passEnv: "OPENGENI_PERSONAL_GIT_PASS_0",
        }),
      }),
    });
    await session.exec({ cmd: "gh api user" });
    const exec = streamedExecRequest(mock);
    expect(exec.env).toEqual({ OPENGENI_PERSONAL_GIT_PASS_0: "broker-pass" });
    expect(exec.githubGateway).toEqual({
      origin: "https://api.example.test",
      passEnv: "OPENGENI_PERSONAL_GIT_PASS_0",
      unavailableMessage: "",
      pass: "",
    });
  });

  test("an unavailable identity still gets a proxy, so gh never uses the machine's login", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock, 0, undefined, {
      githubGatewayProxySupported: true,
      transientExecEnvironment: async () =>
        githubGatewayRequestEnvironment({ unavailableMessage: "Reconnect Your GitHub." }),
    });
    await session.exec({ cmd: "gh api user" });
    const exec = streamedExecRequest(mock);
    expect(exec.env).toEqual({});
    expect(exec.githubGateway?.unavailableMessage).toBe("Reconnect Your GitHub.");
  });

  test("a runner that lost the proxy since the session began leaves gh nothing to use", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock, 0, undefined, {
      githubGatewayProxySupported: true,
      resolveOperationAdmission: async () => ({
        connectionInstanceId: CONNECTION_INSTANCE,
        githubGatewayProxySupported: false,
      }),
      transientExecEnvironment: async () => ({
        OPENGENI_PERSONAL_GIT_PASS_0: "broker-pass",
        ...githubGatewayRequestEnvironment({
          origin: "https://api.example.test",
          passEnv: "OPENGENI_PERSONAL_GIT_PASS_0",
        }),
      }),
    });
    await session.exec({ cmd: "gh api user" });
    const exec = streamedExecRequest(mock);
    expect(exec.githubGateway).toBeUndefined();
    expect(exec.env).toEqual({
      OPENGENI_PERSONAL_GIT_PASS_0: "broker-pass",
      GH_CONFIG_DIR: "/nonexistent/opengeni-gh-unavailable",
      GH_TOKEN: "opengeni-gateway",
      GH_HOST: "",
    });
  });

  test("an older runner receives exactly the environment it did before", async () => {
    const mock = new MockAgentResponder();
    const session = sessionWith(mock, 0, undefined, {
      transientExecEnvironment: async () => ({
        OPENGENI_PERSONAL_GIT_PASS_0: "broker-pass",
        ...githubGatewayRequestEnvironment({
          origin: "https://api.example.test",
          passEnv: "OPENGENI_PERSONAL_GIT_PASS_0",
        }),
      }),
    });
    await session.exec({ cmd: "gh api user" });
    const exec = streamedExecRequest(mock);
    expect(exec.env).toEqual({ OPENGENI_PERSONAL_GIT_PASS_0: "broker-pass" });
    expect(exec.githubGateway).toBeUndefined();
  });
});
