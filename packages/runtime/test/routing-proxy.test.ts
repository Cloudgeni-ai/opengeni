// M7 — the RoutingSandboxSession proxy (the hot-swap dispatch core).
//
// The load-bearing SDK finding: the SDK binds to ONE session
// object and calls its methods per tool call WITHOUT re-resolving. So the proxy
// must be ONE stable object that re-reads the active pointer per op and
// dispatches to the currently-active backend. These tests drive that contract
// with in-memory fake backends + a mutable pointer, plus the real selfhosted
// MockAgentResponder for the heterogeneous Modal<->selfhosted path.
//
// Proves:
//   (1) active-epoch fence: a swap mid-turn (bump active_epoch + repoint) makes
//       the NEXT op route to the new backend (per-call re-read + per-epoch cache).
//   (2) stale-epoch in-flight op: a backend that fences a stale epoch → the proxy
//       re-resolves and RETRIES against the new active sandbox (no lost op).
//   (3) heterogeneous swap (>=2 flips): Modal->selfhosted->modal->selfhosted, ops
//       land on the new active box each time.
//   (4) single-active invariant: exactly one backend is ever resolved per op;
//       never two active concurrently.

import { describe, expect, test } from "bun:test";
import {
  SandboxInvalidManifestPathError,
  SandboxPathResolutionError,
  SandboxWorkspaceReadNotFoundError,
  type SandboxSessionLike,
} from "@openai/agents/sandbox";
import { createObservability, sandboxOperationMetricObserver } from "@opengeni/observability";
import { SandboxFilesystemNotFoundError } from "modal";
import { discoverWorkspaceSkills } from "../src/workspace-skills";
import {
  runToolCallWithSandboxTiming,
  takeToolCallSandboxTiming,
} from "../src/sandbox/routing/tool-call-sandbox-timing";
import {
  ChannelANotFoundError,
  SandboxChannelAService,
  RoutingBackendRecoveryRequiredError,
  RoutingActiveRouteChangedError,
  RoutingMutationOutcomeUnknownError,
  RoutingMutationOutputRejectedError,
  RoutingRetainedProcessNotFoundError,
  RoutingSandboxSession,
  RoutingWorkspaceRootChangedError,
  makeActiveBackendResolver,
  ActiveBackendUnresolvableError,
  swapTargetEstablishability,
  createMockSelfhostedOpStream,
  MockAgentResponder,
  type ActivePointer,
  type RoutableBackendSession,
  type ResolvedActiveBackend,
  type RoutableSandbox,
  type RoutingSandboxSessionDeps,
} from "../src/sandbox";
import { synchronousNativeOutputFixture } from "./synchronous-output-fixture";
import { WorkspaceTransferJobs, workspaceTransferStep } from "./support/workspace-transfer-fake";

const WS = "11111111-1111-1111-1111-111111111111";
const RELAY = { host: "relay.test", port: 443, tls: true } as const;
const connectionInstanceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const resolveSelfhostedConnection = async () => ({
  connectionInstanceId,
  workspaceRoot: "/home/user/project",
  operationResourcePolicy: {
    memoryMaxBytes: null,
    memoryHighBytes: null,
    cpuMaxMillicores: null,
    revision: 0,
  },
  operationResourcePolicySupported: true,
  operationCpuQuotaSupported: true,
});

function mockSelfhostedRoute(responder: MockAgentResponder) {
  const stream = createMockSelfhostedOpStream({
    responder,
    workspaceId: WS,
    agentId: "enroll-1",
    connectionInstanceId,
  });
  return {
    controlRpcFactory: () => stream.controlRpc,
    resolveSelfhostedConnection: async () => ({
      ...(await resolveSelfhostedConnection()),
      opStream: stream.opStream,
    }),
    runner: stream.runner,
  };
}

/** A trivial in-memory backend whose exec echoes its `tag` so a test can assert
 *  which backend an op landed on. Optionally fences a configured epoch. */
class FakeBackend implements RoutableBackendSession {
  readonly tag: string;
  readonly calls: string[] = [];
  // When set, exec throws a fence error UNTIL the pointer's epoch moves past it.
  fenceUntilEpoch: number | null = null;
  private epochProvider: () => number;
  readonly state: { instanceId: string };

  constructor(tag: string, epochProvider: () => number = () => 0) {
    this.tag = tag;
    this.epochProvider = epochProvider;
    this.state = { instanceId: `box-${tag}` };
  }

  async exec(args: unknown): Promise<{ stdout: string; exitCode: number }> {
    if (this.fenceUntilEpoch !== null && this.epochProvider() <= this.fenceUntilEpoch) {
      const err = new Error("sandbox lease superseded; op fenced by a stale epoch") as Error & {
        fenced: boolean;
      };
      err.fenced = true;
      throw err;
    }
    this.calls.push(String((args as { cmd?: string }).cmd ?? ""));
    return { stdout: this.tag, exitCode: 0 };
  }

  async readFile(): Promise<Uint8Array> {
    if (this.fenceUntilEpoch !== null && this.epochProvider() <= this.fenceUntilEpoch) {
      const err = new Error("sandbox lease superseded; read fenced by a stale epoch") as Error & {
        fenced: boolean;
      };
      err.fenced = true;
      throw err;
    }
    return new TextEncoder().encode(this.tag);
  }
}

/** A mutable active pointer + a swap helper (mirrors setActiveSandbox's
 *  epoch-bump). */
function mutablePointer(initial: ActivePointer = { activeSandboxId: null, activeEpoch: 0 }) {
  let pointer = { ...initial };
  return {
    read: async (): Promise<ActivePointer> => ({ ...pointer }),
    swap: (targetSandboxId: string | null): ActivePointer => {
      pointer = { activeSandboxId: targetSandboxId, activeEpoch: pointer.activeEpoch + 1 };
      return { ...pointer };
    },
    current: (): ActivePointer => ({ ...pointer }),
  };
}

describe("RoutingSandboxSession — per-call re-read + per-epoch dispatch", () => {
  test("a move during connection authorization re-resolves before any dispatch", async () => {
    const pointer = mutablePointer({ activeSandboxId: "personal", activeEpoch: 1 });
    const home: RoutableBackendSession = { exec: async () => ({ stdout: "home", exitCode: 0 }) };
    const seen: Array<string | null> = [];
    const proxy = new RoutingSandboxSession({
      readPointer: pointer.read,
      resolveActiveBackend: async (route) => {
        seen.push(route.activeSandboxId);
        if (route.activeSandboxId === "personal") {
          pointer.swap(null);
          throw new Error("personal machine authority is no longer live");
        }
        return { session: home, sandboxId: null, kind: "modal" };
      },
    });
    expect(await proxy.exec({ cmd: "hostname" })).toMatchObject({ stdout: "home" });
    expect(seen).toEqual(["personal", null]);
  });

  test("an unchanged route never retries revoked machine authority", async () => {
    const pointer = mutablePointer({ activeSandboxId: "personal", activeEpoch: 1 });
    let resolutions = 0;
    const denied = new Error("personal machine authority is no longer live");
    const proxy = new RoutingSandboxSession({
      readPointer: pointer.read,
      resolveActiveBackend: async () => {
        resolutions += 1;
        throw denied;
      },
    });
    await expect(proxy.exec({ cmd: "hostname" })).rejects.toBe(denied);
    expect(resolutions).toBe(1);
  });

  test("tool-scoped finalization preserves reached backends for other durable results", async () => {
    const acknowledgments: Array<{ backend: string; callIds?: readonly string[] }> = [];
    const backend = (name: string): RoutableBackendSession => ({
      exec: async () => ({ stdout: name, exitCode: 0 }),
      finalizeOpStreamOps: async (callIds) => {
        acknowledgments.push({ backend: name, callIds });
      },
    });
    const first = backend("first");
    const second = backend("second");
    let pointer: ActivePointer = { activeSandboxId: "first", activeEpoch: 1 };
    const proxy = new RoutingSandboxSession({
      defaultResolved: { session: first, sandboxId: "first", kind: "selfhosted" },
      readPointer: async () => pointer,
      resolveActiveBackend: async () => ({
        session: pointer.activeSandboxId === "first" ? first : second,
        sandboxId: pointer.activeSandboxId,
        kind: "selfhosted",
      }),
    });
    await proxy.exec({ cmd: "first tool" });
    pointer = { activeSandboxId: "second", activeEpoch: 2 };
    await proxy.exec({ cmd: "parallel tool on successor route" });
    await proxy.finalizeOpStreamOps(["call_first"]);
    await proxy.finalizeOpStreamOps(["call_second"]);
    await proxy.finalizeOpStreamOps();
    expect(acknowledgments).toEqual([
      { backend: "first", callIds: ["call_first"] },
      { backend: "second", callIds: ["call_first"] },
      { backend: "first", callIds: ["call_second"] },
      { backend: "second", callIds: ["call_second"] },
      { backend: "first", callIds: undefined },
      { backend: "second", callIds: undefined },
    ]);
  });

  test("finalizes every machine backend reached across route epochs", async () => {
    const finalized: string[] = [];
    const first: RoutableBackendSession = {
      async exec() {
        return { stdout: "first", exitCode: 0 };
      },
      async finalizeOpStreamOps() {
        finalized.push("first");
      },
    };
    const second: RoutableBackendSession = {
      async exec() {
        return { stdout: "second", exitCode: 0 };
      },
      async finalizeOpStreamOps() {
        finalized.push("second");
      },
    };
    let pointer: ActivePointer = { activeSandboxId: "first", activeEpoch: 1 };
    const proxy = new RoutingSandboxSession({
      defaultResolved: { session: first, sandboxId: "first", kind: "selfhosted" },
      readPointer: async () => pointer,
      resolveActiveBackend: async () =>
        pointer.activeSandboxId === "first"
          ? { session: first, sandboxId: "first", kind: "selfhosted" }
          : { session: second, sandboxId: "second", kind: "selfhosted" },
    });

    await proxy.exec({ cmd: "one" });
    pointer = { activeSandboxId: "second", activeEpoch: 2 };
    await proxy.exec({ cmd: "two" });
    await proxy.finalizeOpStreamOps();

    expect(finalized).toEqual(["first", "second"]);
    await proxy.finalizeOpStreamOps();
    expect(finalized).toEqual(["first", "second"]);
  });

  test("observes each physical provider attempt without changing provider outcomes", async () => {
    const observations: Array<{
      backend: string;
      op: string;
      outcome: string;
      durationMs: number;
    }> = [];
    const success = new FakeBackend("success");
    const expected = new Error("provider rejected read");
    const failure: RoutableBackendSession = {
      async readFile() {
        throw expected;
      },
    };
    let selected: ResolvedActiveBackend = {
      session: success,
      sandboxId: null,
      kind: "modal",
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({
        activeSandboxId: selected.sandboxId,
        activeEpoch: 0,
      }),
      resolveActiveBackend: async () => selected,
      onOperation: (observation) => observations.push(observation),
    });

    await expect(proxy.exec({ cmd: "true" })).resolves.toEqual({ stdout: "success", exitCode: 0 });
    selected = { session: failure, sandboxId: "failed", kind: "docker" };
    // Force the per-epoch cache to resolve the selected failure backend.
    const failedProxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: "failed", activeEpoch: 1 }),
      resolveActiveBackend: async () => selected,
      onOperation: (observation) => observations.push(observation),
    });
    expect(await failedProxy.readFile({ path: "x" }).catch((error) => error)).toBe(expected);

    expect(observations.map(({ backend, op, outcome }) => ({ backend, op, outcome }))).toEqual([
      { backend: "modal", op: "exec", outcome: "ok" },
      { backend: "docker", op: "readFile", outcome: "failed" },
    ]);
    expect(observations.every(({ durationMs }) => durationMs >= 0)).toBe(true);
  });

  test("separates expected path misses from provider failures", async () => {
    const observations: Array<{ op: string; outcome: string }> = [];
    const missing = new ChannelANotFoundError("directory path not found: .agents/skills");
    const unavailable = new Error("provider unavailable");
    const backend: RoutableBackendSession = {
      async listDir() {
        throw missing;
      },
      async readFile() {
        throw unavailable;
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      onOperation: ({ op, outcome }) => observations.push({ op, outcome }),
    });

    expect(await proxy.listDir({ path: "/workspace/.agents/skills" }).catch((error) => error)).toBe(
      missing,
    );
    expect(await proxy.readFile({ path: "/workspace/a" }).catch((error) => error)).toBe(
      unavailable,
    );
    expect(observations).toEqual([
      { op: "listDir", outcome: "not_found" },
      { op: "readFile", outcome: "failed" },
    ]);
  });

  test("a caller path rejection is not counted as a provider failure", async () => {
    const observations: Array<{ backend: string; op: string; outcome: string }> = [];
    const firstOperations: Parameters<
      NonNullable<RoutingSandboxSessionDeps["onFirstOperation"]>
    >[0][] = [];
    // The pinned SDK's own refusals, as Modal's view_image raised them for
    // `/tmp/x-1.png` before the box could read it.
    const escapes = new SandboxInvalidManifestPathError(
      'Sandbox path "/tmp/x-1.png" escapes the workspace root.',
    );
    const remoteEscape = new SandboxPathResolutionError(
      'Sandbox path "link.png" failed remote validation: workspace escape: /etc/x.png',
    );
    const materialization = new SandboxInvalidManifestPathError("manifest entry escapes root");
    const backend: RoutableBackendSession = {
      async viewImage() {
        throw escapes;
      },
      async readFile() {
        throw remoteEscape;
      },
      async materializeEntry() {
        throw materialization;
      },
    };
    const observeMetric = (observation: { backend: string; op: string; outcome: string }) =>
      observations.push({
        backend: observation.backend,
        op: observation.op,
        outcome: observation.outcome,
      });
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      onFirstOperation: (observation) => firstOperations.push(observation),
      onOperation: observeMetric,
    });

    await expect(proxy.viewImage({ path: "/tmp/x-1.png" })).rejects.toBe(escapes);
    await expect(proxy.readFile({ path: "link.png" })).rejects.toBe(remoteEscape);
    await expect(
      proxy.materializeEntry({ path: "../outside", entry: { type: "dir" } } as never),
    ).rejects.toBe(materialization);

    expect(observations).toEqual([
      { backend: "modal", op: "viewImage", outcome: "rejected" },
      { backend: "modal", op: "readFile", outcome: "rejected" },
      // A platform-issued path is our bug, so it stays a failure.
      { backend: "modal", op: "materializeEntry", outcome: "failed" },
    ]);
    expect(firstOperations).toMatchObject([
      {
        op: "viewImage",
        outcome: "completed",
        phases: { providerOperation: { outcome: "completed" } },
      },
    ]);

    // Through the real Prometheus contract: the rejected operations stay out of
    // both the failure-ratio numerator and its ok|failed denominator.
    const obs = createObservability(
      {
        serviceName: "opengeni",
        environment: "test",
        deploymentRevision: "revision-test",
        observabilityStructuredLogs: false,
        observabilityMetricsEnabled: true,
        observabilityOtlpEndpoint: "",
        observabilityOtlpHeaders: "",
      },
      { component: "worker", now: () => 1 },
    );
    const metricProxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      onOperation: sandboxOperationMetricObserver(obs),
    });
    await expect(metricProxy.viewImage({ path: "/tmp/x-1.png" })).rejects.toBe(escapes);
    const metrics = await obs.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_sandbox_operations_total\{[^}]*backend="modal"[^}]*op="viewImage"[^}]*outcome="rejected"[^}]*\} 1\b/,
    );
    expect(metrics).not.toMatch(/opengeni_sandbox_operations_total\{[^}]*outcome="failed"/);
  });

  test("an observer failure cannot change a provider result", async () => {
    const backend = new FakeBackend("authoritative");
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      onOperation: () => {
        throw new Error("metrics registry failed");
      },
    });

    await expect(proxy.exec({ cmd: "go" })).resolves.toEqual({
      stdout: "authoritative",
      exitCode: 0,
    });
  });

  test("observes the first route once with exclusive phases and an actual snapshot wait", async () => {
    const backend = new FakeBackend("timed");
    const observations: Parameters<
      NonNullable<RoutingSandboxSessionDeps["onFirstOperation"]>
    >[0][] = [];
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async ({ onCaptureWait }) => {
        await Bun.sleep(8);
        onCaptureWait?.({ durationMs: 7, outcome: "completed" });
        return { admission: "exact" };
      },
      afterMutation: async () => undefined,
      onFirstOperation: (observation) => observations.push(observation),
    });

    await proxy.exec({ cmd: "first" });
    await proxy.exec({ cmd: "second" });

    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      op: "exec",
      outcome: "completed",
      phases: {
        resolution: { outcome: "completed" },
        mutationAdmission: { outcome: "completed" },
        providerOperation: { outcome: "completed" },
        mutationSettlement: { outcome: "completed" },
        snapshotWait: { durationMs: 7, outcome: "completed" },
      },
    });
    const phases = observations[0]!.phases;
    expect(phases.mutationAdmission!.durationMs).toBeLessThan(observations[0]!.durationMs);
    expect(
      Object.values(phases).reduce((total, phase) => total + phase.durationMs, 0),
    ).toBeLessThanOrEqual(observations[0]!.durationMs + 2);
  });

  test("observes every routed operation's phases and adds them to the running tool call", async () => {
    const backend = new FakeBackend("timed");
    const routed: Parameters<NonNullable<RoutingSandboxSessionDeps["onRoutedOperation"]>>[0][] = [];
    const first: Parameters<NonNullable<RoutingSandboxSessionDeps["onFirstOperation"]>>[0][] = [];
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async () => {
        await Bun.sleep(5);
        return { admission: "exact" };
      },
      afterMutation: async () => {
        await Bun.sleep(5);
        return undefined;
      },
      onFirstOperation: (observation) => first.push(observation),
      onRoutedOperation: (observation) => routed.push(observation),
    });

    const run = {};
    // Each operation's wall time as its caller sees it: the upper bound of its
    // busy time, measured by the same clock in the same run.
    let callerMs = 0;
    const exec = async (cmd: string) => {
      const startedAt = performance.now();
      await proxy.exec({ cmd });
      callerMs += performance.now() - startedAt;
    };
    await runToolCallWithSandboxTiming(run, "call-a", async () => {
      await exec("first");
      await Bun.sleep(20);
      await exec("second");
    });
    await proxy.exec({ cmd: "outside a call" });

    // Every operation, not only the first; the first one's phases are shared.
    expect(routed.map((observation) => observation.op)).toEqual(["exec", "exec", "exec"]);
    expect(first).toHaveLength(1);
    expect(first[0]!.phases).toBe(routed[0]!.phases);
    for (const observation of routed) {
      expect(observation).toMatchObject({
        outcome: "completed",
        backend: "modal",
        phases: {
          resolution: { outcome: "completed" },
          mutationAdmission: { outcome: "completed" },
          providerOperation: { outcome: "completed" },
          mutationSettlement: { outcome: "completed" },
        },
      });
      expect(observation.phases.mutationAdmission!.durationMs).toBeGreaterThanOrEqual(4);
      expect(observation.phases.mutationSettlement!.durationMs).toBeGreaterThanOrEqual(4);
    }

    const call = takeToolCallSandboxTiming(run, "call-a");
    expect(call?.operations).toBe(2);
    const operationsMs = routed[0]!.durationMs + routed[1]!.durationMs;
    // Sequential operations: busy time is their wall time, without the pause
    // between them.
    expect(call!.routedMs).toBeGreaterThanOrEqual(operationsMs);
    expect(call!.routedMs).toBeLessThanOrEqual(callerMs);
    expect(call!.phasesMs.admission).toBeGreaterThanOrEqual(8);
    expect(call!.phasesMs.settlement).toBeGreaterThanOrEqual(8);
    const named = Object.values(call!.phasesMs).reduce((total, ms) => total + (ms ?? 0), 0);
    expect(named).toBeCloseTo(operationsMs, 5);
    // Taken once; the operation outside any call was attributed to none.
    expect(takeToolCallSandboxTiming(run, "call-a")).toBeUndefined();
  });

  test("a tool call's routed time is busy time: overlapping operations count once and nested ones not at all", async () => {
    const routed: Parameters<NonNullable<RoutingSandboxSessionDeps["onRoutedOperation"]>>[0][] = [];
    let proxy!: RoutingSandboxSession;
    const backend: RoutableBackendSession = {
      state: { manifest: { root: "/workspace" } },
      exec: async (args: unknown) => {
        const cmd = (args as { cmd?: string }).cmd;
        // An operation that runs another routed operation as its own work.
        if (cmd === "outer") await proxy.exec({ cmd: "inner" });
        await Bun.sleep(40);
        return { stdout: "ran", exitCode: 0 };
      },
    };
    proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      onRoutedOperation: (observation) => routed.push(observation),
    });

    const run = {};
    const startedAt = performance.now();
    await runToolCallWithSandboxTiming(run, "parallel", async () => {
      await Promise.all([
        proxy.exec({ cmd: "a" }),
        proxy.exec({ cmd: "b" }),
        proxy.exec({ cmd: "c" }),
      ]);
    });
    const wallMs = performance.now() - startedAt;
    const parallel = takeToolCallSandboxTiming(run, "parallel")!;
    expect(parallel.operations).toBe(3);
    expect(parallel.routedMs).toBeGreaterThanOrEqual(39);
    expect(parallel.routedMs).toBeLessThanOrEqual(wallMs);
    // Phases stay per operation.
    expect(parallel.phasesMs.provider).toBeGreaterThanOrEqual(3 * 39);

    routed.length = 0;
    await runToolCallWithSandboxTiming(run, "nested", async () => {
      await proxy.exec({ cmd: "outer" });
    });
    const nested = takeToolCallSandboxTiming(run, "nested")!;
    expect(nested.operations).toBe(1);
    expect(nested.phasesMs.provider).toBeGreaterThanOrEqual(79);
    expect(nested.phasesMs.provider).toBeLessThan(2 * 79);
    // The routed-operation metric still sees both operations.
    expect(routed.map((observation) => observation.op)).toEqual(["exec", "exec"]);
  });

  test("retained-process stdin and reads are timed like every routed operation", async () => {
    const routed: Parameters<NonNullable<RoutingSandboxSessionDeps["onRoutedOperation"]>>[0][] = [];
    const backend: RoutableBackendSession = {
      async execCommand() {
        return "Process running with session ID 91\n\nOutput:\nstarted";
      },
      async writeStdin() {
        await Bun.sleep(10);
        return "Process running with session ID 91\n\nOutput:\nrunning";
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async () => "parent",
      afterMutation: async () => undefined,
      beforeProcessMutation: async () => {
        await Bun.sleep(5);
        return "stdin-admission";
      },
      afterProcessMutation: async () => {
        await Bun.sleep(5);
      },
      onRoutedOperation: (observation) => routed.push(observation),
    });

    await proxy.execCommand({ cmd: "start" });
    const run = {};
    await runToolCallWithSandboxTiming(run, "stdin", async () => {
      await proxy.writeStdin({ sessionId: 91, chars: "input" });
    });
    await runToolCallWithSandboxTiming(run, "poll", async () => {
      await proxy.writeStdinForProcessRead({ sessionId: 91, chars: "" });
    });

    expect(routed.map((observation) => [observation.op, observation.backend])).toEqual([
      ["execCommand", "modal"],
      ["writeStdin", "modal"],
      ["writeStdin", "modal"],
    ]);
    const stdin = routed[1]!;
    expect(stdin.outcome).toBe("completed");
    expect(stdin.phases.mutationAdmission!.durationMs).toBeGreaterThanOrEqual(4);
    expect(stdin.phases.providerOperation!.durationMs).toBeGreaterThanOrEqual(9);
    expect(stdin.phases.mutationSettlement!.durationMs).toBeGreaterThanOrEqual(4);
    expect(routed[2]!.phases.providerOperation!.durationMs).toBeGreaterThanOrEqual(9);
    expect(routed[2]!.phases.mutationAdmission).toBeUndefined();

    const stdinCall = takeToolCallSandboxTiming(run, "stdin")!;
    expect(stdinCall.operations).toBe(1);
    expect(stdinCall.phasesMs.admission).toBeGreaterThanOrEqual(4);
    expect(stdinCall.phasesMs.provider).toBeGreaterThanOrEqual(9);
    expect(stdinCall.phasesMs.settlement).toBeGreaterThanOrEqual(4);
    expect(takeToolCallSandboxTiming(run, "poll")?.phasesMs.provider).toBeGreaterThanOrEqual(9);
  });

  test("observes capture admission waits after startup without counting them as provider calls", async () => {
    const backend = new FakeBackend("capture-wait");
    const observations: Parameters<NonNullable<RoutingSandboxSessionDeps["onCaptureWait"]>>[0][] =
      [];
    let providerCalls = 0;
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async ({ onCaptureWait }) => {
        onCaptureWait?.({ durationMs: 54_600, outcome: "completed" });
        return "admitted";
      },
      afterMutation: async () => undefined,
      onCaptureWait: (observation) => observations.push(observation),
      onOperation: () => {
        providerCalls += 1;
      },
    });
    await proxy.exec({ cmd: "first" });
    await proxy.exec({ cmd: "second" });
    expect(observations.filter((o) => o.captureWaitStage === "admission")).toEqual([
      {
        backend: "modal",
        op: "exec",
        outcome: "ok",
        durationMs: 54_600,
        captureWaitStage: "admission",
      },
      {
        backend: "modal",
        op: "exec",
        outcome: "ok",
        durationMs: 54_600,
        captureWaitStage: "admission",
      },
    ]);
    expect(providerCalls).toBe(2);
  });

  test("failed capture wait and throwing observer preserve admission rejection", async () => {
    let called = false;
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({
        session: new FakeBackend("blocked"),
        sandboxId: null,
        kind: "modal",
      }),
      beforeMutation: async ({ onCaptureWait }) => {
        onCaptureWait?.({ durationMs: 100, outcome: "failed" });
        throw new Error("capture gate rejected");
      },
      onCaptureWait: (observation) => {
        called = true;
        expect(observation).toMatchObject({ captureWaitStage: "admission", outcome: "failed" });
        throw new Error("observer unavailable");
      },
    });
    await expect(proxy.exec({ cmd: "never-run" })).rejects.toThrow("capture gate rejected");
    expect(called).toBe(true);
  });

  test("a definite path miss from a read-only first probe is a completed operation", async () => {
    // Repository skill discovery lists `.agents/skills` first on almost every
    // turn; a workspace without that directory answers with a path miss, which
    // the caller treats as "no skills", not as a failed sandbox operation.
    const observations: Parameters<
      NonNullable<RoutingSandboxSessionDeps["onFirstOperation"]>
    >[0][] = [];
    const operations: Parameters<NonNullable<RoutingSandboxSessionDeps["onOperation"]>>[0][] = [];
    const backend: RoutableBackendSession = {
      async listDir() {
        throw new ChannelANotFoundError("directory path not found: .agents/skills");
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      onFirstOperation: (observation) => observations.push(observation),
      onOperation: (observation) => operations.push(observation),
    });

    await expect(proxy.listDir({ path: ".agents/skills" })).rejects.toBeInstanceOf(
      ChannelANotFoundError,
    );
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      op: "listDir",
      outcome: "completed",
      phases: {
        resolution: { outcome: "completed" },
        providerOperation: { outcome: "completed" },
      },
    });
    expect(operations).toMatchObject([{ op: "listDir", outcome: "not_found" }]);

    // The real first operation of a lazily provisioned turn: skill discovery
    // over a workspace with neither skill directory still reports completed.
    const discoveryObservations: typeof observations = [];
    const discoveryProxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      onFirstOperation: (observation) => discoveryObservations.push(observation),
    });
    await expect(
      discoverWorkspaceSkills(discoveryProxy as unknown as SandboxSessionLike, [
        { path: ".agents/skills", source: "workspace .agents/skills" },
        { path: ".claude/skills", source: "workspace .claude/skills" },
      ]),
    ).resolves.toEqual([]);
    expect(discoveryObservations).toMatchObject([{ op: "listDir", outcome: "completed" }]);
  });

  test("typed SDK path misses from a read-only first probe are completed operations", async () => {
    for (const miss of [
      new SandboxWorkspaceReadNotFoundError("path not found: .agents/skills"),
      new SandboxFilesystemNotFoundError("path not found: .agents/skills"),
    ]) {
      const observations: Parameters<
        NonNullable<RoutingSandboxSessionDeps["onFirstOperation"]>
      >[0][] = [];
      const operations: Parameters<NonNullable<RoutingSandboxSessionDeps["onOperation"]>>[0][] = [];
      const backend: RoutableBackendSession = {
        async readFile() {
          throw miss;
        },
      };
      const proxy = new RoutingSandboxSession({
        readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
        resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
        onFirstOperation: (observation) => observations.push(observation),
        onOperation: (observation) => operations.push(observation),
      });
      await expect(proxy.readFile({ path: ".agents/skills/x/SKILL.md" })).rejects.toBe(miss);
      expect(observations).toMatchObject([
        {
          op: "readFile",
          outcome: "completed",
          phases: { providerOperation: { outcome: "completed" } },
        },
      ]);
      expect(operations).toMatchObject([{ op: "readFile", outcome: "not_found" }]);
    }

    // Untyped "not found" text is not a definite path miss.
    const observations: Parameters<
      NonNullable<RoutingSandboxSessionDeps["onFirstOperation"]>
    >[0][] = [];
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({
        session: {
          async readFile() {
            throw Object.assign(new Error("404 not found"), { status: 404 });
          },
        },
        sandboxId: null,
        kind: "modal",
      }),
      onFirstOperation: (observation) => observations.push(observation),
    });
    await expect(proxy.readFile({ path: "missing.txt" })).rejects.toThrow("not found");
    expect(observations).toMatchObject([{ outcome: "failed" }]);
  });

  test("a first-operation provider failure that is not a path miss stays failed", async () => {
    const observations: Parameters<
      NonNullable<RoutingSandboxSessionDeps["onFirstOperation"]>
    >[0][] = [];
    const backend: RoutableBackendSession = {
      async listDir() {
        throw new Error("provider transport reset");
      },
      async writeFile() {
        throw new ChannelANotFoundError("destination parent not found: missing/file.txt");
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      onFirstOperation: (observation) => observations.push(observation),
    });
    await expect(proxy.listDir({ path: ".agents/skills" })).rejects.toThrow("transport reset");
    expect(observations[0]).toMatchObject({
      outcome: "failed",
      phases: { providerOperation: { outcome: "failed" } },
    });

    // A path miss is only an answer for a read-only probe, never for a write.
    const writeObservations: typeof observations = [];
    const writer = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      onFirstOperation: (observation) => writeObservations.push(observation),
    });
    await expect(writer.writeFile({ path: "missing/file.txt" })).rejects.toBeInstanceOf(
      ChannelANotFoundError,
    );
    expect(writeObservations[0]).toMatchObject({
      outcome: "failed",
      phases: { providerOperation: { outcome: "failed" } },
    });
  });

  test("omits first-operation phases that never ran after route resolution fails", async () => {
    const observations: Parameters<
      NonNullable<RoutingSandboxSessionDeps["onFirstOperation"]>
    >[0][] = [];
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => {
        throw new Error("resolution failed");
      },
      onFirstOperation: (observation) => observations.push(observation),
    });

    await expect(proxy.exec({ cmd: "never-ran" })).rejects.toThrow("resolution failed");
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({ outcome: "failed" });
    expect(Object.keys(observations[0]!.phases)).toEqual(["resolution"]);
    expect(observations[0]!.phases.resolution?.outcome).toBe("failed");
  });

  test("exec preserves structured output and PTY authority on an execCommand-only backend", async () => {
    const promotions: Array<number | null> = [];
    const backend: RoutableBackendSession = {
      async execCommand(args) {
        return (args as { tty?: boolean }).tty
          ? "Chunk ID: pty\nWall time: 0.25 seconds\nProcess running with session ID 81\nOutput:\nroot@box:/workspace# "
          : "Chunk ID: read\nWall time: 0.01 seconds\nProcess exited with code 7\nOutput:\nstructured output";
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async () => "admission",
      afterMutation: async ({ retainedProcess }) => {
        promotions.push(retainedProcess?.providerSessionId ?? null);
      },
    });

    await expect(proxy.exec({ cmd: "read" })).resolves.toEqual({
      output: "structured output",
      stdout: "structured output",
      stderr: "",
      wallTimeSeconds: 0,
      exitCode: 7,
    });
    await expect(proxy.exec({ cmd: "/bin/bash", tty: true })).resolves.toEqual({
      output: "root@box:/workspace# ",
      stdout: "root@box:/workspace# ",
      stderr: "",
      wallTimeSeconds: 0,
      sessionId: 81,
    });
    expect(promotions).toEqual([null, 81]);
    expect(proxy.retainedProcessIdentity(81)).toMatchObject({ providerSessionId: 81 });
  });

  test("a fenced read retry produces one observation per physical attempt", async () => {
    const pointer = mutablePointer({ activeSandboxId: "old", activeEpoch: 1 });
    const observations: Array<{ backend: string; outcome: string }> = [];
    const old: RoutableBackendSession = {
      async readFile() {
        pointer.swap("new");
        const error = Object.assign(new Error("stale route"), { fenced: true });
        throw error;
      },
    };
    const replacement: RoutableBackendSession = {
      async readFile() {
        return "new contents";
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: pointer.read,
      resolveActiveBackend: async (active) =>
        active.activeSandboxId === "old"
          ? { session: old, sandboxId: "old", kind: "modal" }
          : { session: replacement, sandboxId: "new", kind: "docker" },
      onOperation: ({ backend, outcome }) => observations.push({ backend, outcome }),
    });

    await expect(proxy.readFile({ path: "x" })).resolves.toBe("new contents");
    expect(observations).toEqual([
      { backend: "modal", outcome: "failed" },
      { backend: "docker", outcome: "ok" },
    ]);
  });

  test("materializeEntry verifies the destination from inside the provider", async () => {
    const calls: string[] = [];
    const backend: RoutableBackendSession = {
      async materializeEntry() {
        calls.push("materialize");
      },
      async execCommand(args) {
        calls.push("verify");
        return String((args as { cmd?: string }).cmd ?? "");
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({
        session: backend,
        sandboxId: null,
        kind: "docker",
        leaseEpoch: 1,
        providerInstanceId: "container-1",
      }),
    });

    await expect(
      proxy.materializeEntry({ path: ".agents/example", entry: {} }),
    ).resolves.toBeUndefined();
    expect(calls).toEqual(["materialize", "verify"]);
  });

  test("materializeEntry fails when the provider cannot see the written path", async () => {
    const backend: RoutableBackendSession = {
      async materializeEntry() {},
      async execCommand() {
        return "";
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({
        session: backend,
        sandboxId: null,
        kind: "docker",
        leaseEpoch: 1,
        providerInstanceId: "container-1",
      }),
    });

    await expect(proxy.materializeEntry({ path: ".agents/example", entry: {} })).rejects.toThrow(
      "visibility check returned no valid success confirmation",
    );
  });

  test("materializeEntry preserves the connected-machine no-op contract", async () => {
    const calls: string[] = [];
    const backend: RoutableBackendSession = {
      async materializeEntry() {
        calls.push("materialize");
      },
      async execCommand() {
        calls.push("verify");
        return "";
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: "machine", activeEpoch: 3 }),
      resolveActiveBackend: async () => ({
        session: backend,
        sandboxId: "machine",
        kind: "selfhosted",
        activeEpoch: 3,
        leaseEpoch: 7,
        providerInstanceId: "enrollment-1",
      }),
    });

    await expect(
      proxy.materializeEntry({ path: "files/example", entry: {} }),
    ).resolves.toBeUndefined();
    expect(calls).toEqual(["materialize"]);
  });

  test("mutation admission runs after exact route resolution and before the provider", async () => {
    const events: string[] = [];
    const backend: RoutableBackendSession = {
      async writeFile() {
        events.push("provider");
        return "written";
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 4 }),
      resolveActiveBackend: async () => {
        events.push("resolved");
        return {
          session: backend,
          sandboxId: null,
          kind: "modal",
          leaseEpoch: 12,
          providerInstanceId: "sb-current",
        };
      },
      beforeMutation: async ({ op, backend: resolved }) => {
        events.push("admitted");
        expect(op).toBe("writeFile");
        expect(resolved).toMatchObject({
          sandboxId: null,
          activeEpoch: 4,
          leaseEpoch: 12,
          providerInstanceId: "sb-current",
        });
        return 7;
      },
      afterMutation: async ({ admission, outcome }) => {
        events.push("settled");
        expect(admission).toBe(7);
        expect(outcome).toBe("resolved");
      },
    });

    expect(await proxy.writeFile({ path: "/workspace/a", content: "a" })).toBe("written");
    expect(events).toEqual(["resolved", "admitted", "provider", "settled"]);
  });

  test("placement-private staging is narrow control work, not a workspace mutation", async () => {
    const calls: string[] = [];
    const backend: RoutableBackendSession = {
      async writeFile(args) {
        calls.push(`write:${(args as { path: string }).path}`);
        return 7;
      },
      async exec(args) {
        calls.push(`exec:${(args as { cmd: string }).cmd}`);
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 2 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async ({ op }) => {
        calls.push(`admitted:${op}`);
      },
      afterMutation: async ({ outcome }) => {
        calls.push(`settled:${outcome}`);
      },
    });

    expect(
      await proxy.writePlacementPrivate({
        path: "/tmp/opengeni-private/workspace-imports/grant",
        content: "secret",
        createParents: true,
      }),
    ).toBe(7);
    await proxy.deletePlacementPrivate("/tmp/opengeni-private/workspace-imports/grant");
    expect(calls).toEqual([
      "write:/tmp/opengeni-private/workspace-imports/grant",
      "exec:rm -f '/tmp/opengeni-private/workspace-imports/grant'",
    ]);
    await expect(
      proxy.writePlacementPrivate({ path: "/workspace/not-private", content: "x" }),
    ).rejects.toThrow(/placement-private path/);
    expect(calls).toHaveLength(2);
  });

  test("streams placement-private bytes to the exact routed backend when it has no file API", async () => {
    const calls: Array<{ kind: string; value: unknown }> = [];
    const output = synchronousNativeOutputFixture();
    // Isolate routing and stdin staging behind the native collector's trusted
    // page contract; an SDK-formatted Output body alone is not that contract.
    const backend: RoutableBackendSession = {
      getSynchronousCommandOutput: output.getSynchronousCommandOutput,
      async exec(args) {
        calls.push({ kind: "exec", value: args });
        return output.record(
          { stdout: "", stderr: "", sessionId: 41, exitCode: null },
          "",
          "",
          null,
          41,
        );
      },
      async writeStdin(args) {
        calls.push({ kind: "stdin", value: args });
        return output.record(
          "Process exited with code 0\n\nOutput:\npresentation only",
          "__OPENGENI_PLACEMENT_PRIVATE_WRITE_OK__",
          "transfer diagnostic",
          0,
        );
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 2 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "docker" }),
      beforeMutation: async () => {
        throw new Error("private staging must not request workspace mutation admission");
      },
      afterMutation: async () => {
        throw new Error("private staging must not settle a workspace mutation");
      },
    });

    await proxy.writePlacementPrivate({
      path: "/tmp/opengeni-private/workspace-imports/grant",
      content: "signed-url-is-private",
      createParents: true,
    });
    expect(calls).toHaveLength(2);
    const firstCall = calls[0];
    if (!firstCall) throw new Error("expected placement-private exec call");
    const command = (firstCall.value as { cmd: string }).cmd;
    expect(command).not.toContain("signed-url-is-private");
    expect(command).not.toContain(Buffer.from("signed-url-is-private").toString("base64"));
    expect(calls[1]?.value).toMatchObject({
      sessionId: 41,
      chars: Buffer.from("signed-url-is-private").toString("base64"),
    });

    // Removing the trusted contract must not turn a status/marker banner into
    // complete separate output, nor replay the already-started private write.
    backend.getSynchronousCommandOutput = undefined;
    backend.writeStdin = async (args) => {
      calls.push({ kind: "stdin", value: args });
      return "Process exited with code 0\n\nOutput:\n__OPENGENI_PLACEMENT_PRIVATE_WRITE_OK__";
    };
    await expect(
      proxy.writePlacementPrivate({
        path: "/tmp/opengeni-private/workspace-imports/grant",
        content: "signed-url-is-private",
        createParents: true,
      }),
    ).rejects.toMatchObject({
      code: "synchronous_command_outcome_unknown",
      output: { stdout: "", stderr: "" },
    });
    expect(calls.map((call) => call.kind)).toEqual(["exec", "stdin", "exec", "stdin"]);
  });

  test("cleans private import authority on its admitted backend and rejects output after a swap", async () => {
    const pointer = mutablePointer();
    const events: string[] = [];
    const privateUrl = "https://files.example.test/download?signature=private";
    const jobs = new WorkspaceTransferJobs();
    const oldBackend: RoutableBackendSession = {
      async writePlacementPrivate(args) {
        const input = args as { content: string };
        expect(input.content).toContain(privateUrl);
        events.push("old:staged");
        pointer.swap("new-backend");
      },
      async exec(args) {
        const command = String((args as { cmd?: unknown }).cmd ?? "");
        expect(command).not.toContain(privateUrl);
        if (command.includes("__OPENGENI_FS_CONFINED_OK__")) {
          return { stdout: "__OPENGENI_FS_CONFINED_OK__", stderr: "", exitCode: 0 };
        }
        const step = workspaceTransferStep(command);
        if (step?.step === "launch") events.push("old:launched");
        const stdout = jobs.answer(command);
        if (stdout === null) throw new Error("expected a workspace transfer step");
        return { stdout, stderr: "", exitCode: 0 };
      },
      async deletePlacementPrivate() {
        events.push("old:cleaned");
      },
    };
    const newBackend: RoutableBackendSession = {
      async writePlacementPrivate() {
        events.push("new:staged");
      },
      async exec() {
        events.push("new:exec");
        return { stdout: "wrong-backend", stderr: "", exitCode: 0 };
      },
      async deletePlacementPrivate() {
        events.push("new:cleaned");
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: pointer.read,
      resolveActiveBackend: async (active) =>
        active.activeSandboxId === null
          ? { session: oldBackend, sandboxId: null, kind: "modal" }
          : { session: newBackend, sandboxId: active.activeSandboxId, kind: "selfhosted" },
      beforeMutation: async ({ op }) => {
        events.push(`admitted:${op}`);
        return "admission";
      },
      afterMutation: async ({ outcome }) => {
        events.push(`settled:${outcome}`);
      },
    });
    const channel = new SandboxChannelAService({
      session: proxy,
      workspaceRoot: "/workspace",
      emit: async (emitted) => {
        expect(JSON.stringify(emitted)).not.toContain(privateUrl);
        events.push("fs:emitted");
      },
    });

    await expect(
      channel.importWorkspaceFile({
        operationId: "11111111-1111-4111-8111-111111111111",
        destinationPath: ".opengeni/connector-attachments/example/digest/payload.bin",
        overwrite: false,
        mayReplaceExisting: false,
        sizeBytes: 6,
        sha256: "a".repeat(64),
        source: { url: privateUrl, expiresAt: "2030-01-02T03:04:05.000Z" },
      }),
    ).rejects.toBeInstanceOf(RoutingMutationOutcomeUnknownError);
    expect(events).toEqual([
      "admitted:importWorkspaceFile",
      "old:staged",
      "old:launched",
      "old:cleaned",
      "settled:resolved",
    ]);
  });

  test("pins a multi-file import batch to one backend and rejects the complete output after a swap", async () => {
    const pointer = mutablePointer();
    const events: string[] = [];
    let oldImports = 0;
    let newCalls = 0;
    const jobs = new WorkspaceTransferJobs();
    const oldBackend: RoutableBackendSession = {
      async writePlacementPrivate() {
        events.push("old:staged");
      },
      async exec(args) {
        const command = String((args as { cmd?: unknown }).cmd ?? "");
        if (command.includes("__OPENGENI_FS_CONFINED_OK__")) {
          return { stdout: "__OPENGENI_FS_CONFINED_OK__", stderr: "", exitCode: 0 };
        }
        const step = workspaceTransferStep(command);
        if (step?.step === "launch") {
          oldImports += 1;
          events.push(`old:launched:${oldImports}`);
          if (oldImports === 1) pointer.swap("new-backend");
        }
        const stdout = jobs.answer(command);
        if (stdout === null) throw new Error("expected a workspace transfer step");
        return { stdout, stderr: "", exitCode: 0 };
      },
      async deletePlacementPrivate() {
        events.push("old:cleaned");
      },
    };
    const newBackend: RoutableBackendSession = {
      async writePlacementPrivate() {
        newCalls += 1;
      },
      async exec() {
        newCalls += 1;
        return { stdout: "wrong-backend", stderr: "", exitCode: 0 };
      },
      async deletePlacementPrivate() {
        newCalls += 1;
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: pointer.read,
      resolveActiveBackend: async (active) =>
        active.activeSandboxId === null
          ? { session: oldBackend, sandboxId: null, kind: "modal" }
          : { session: newBackend, sandboxId: active.activeSandboxId, kind: "selfhosted" },
      beforeMutation: async ({ op }) => {
        events.push(`admitted:${op}`);
        return "admission";
      },
      afterMutation: async ({ outcome }) => {
        events.push(`settled:${outcome}`);
      },
    });
    const channel = new SandboxChannelAService({
      session: proxy,
      workspaceRoot: "/workspace",
      emit: async () => events.push("fs:emitted"),
    });
    const requests = ["one.bin", "two.bin"].map((fileName, index) => ({
      operationId: `11111111-1111-4111-8111-11111111111${index}`,
      destinationPath: `.opengeni/connector-attachments/example/digest-${index}/${fileName}`,
      overwrite: false,
      mayReplaceExisting: false,
      sizeBytes: 6,
      sha256: String(index + 1).repeat(64),
      source: {
        url: `https://files.example.test/${index}?signature=private`,
        expiresAt: "2030-01-02T03:04:05.000Z",
      },
    }));

    await expect(channel.importWorkspaceFiles(requests)).rejects.toBeInstanceOf(
      RoutingMutationOutcomeUnknownError,
    );
    expect(oldImports).toBe(2);
    expect(newCalls).toBe(0);
    expect(events).toEqual([
      "admitted:importWorkspaceFiles",
      "old:staged",
      "old:launched:1",
      "old:cleaned",
      "old:staged",
      "old:launched:2",
      "old:cleaned",
      "settled:resolved",
    ]);
  });

  test("inspects an exact replay on one backend without mutation admission or fs events", async () => {
    const events: string[] = [];
    const backend: RoutableBackendSession = {
      async exec(args) {
        const command = String((args as { cmd?: unknown }).cmd ?? "");
        const marker = command.match(/__OPENGENI_WORKSPACE_INSPECT_[0-9a-f]+_REPLAY__/u)?.[0];
        if (!marker) throw new Error("expected workspace inspection marker");
        events.push("provider:inspected");
        return { stdout: marker, stderr: "", exitCode: 0 };
      },
      async writePlacementPrivate() {
        throw new Error("replay must not stage private authority");
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async () => {
        events.push("unexpected:admitted");
      },
      afterMutation: async () => {
        events.push("unexpected:settled");
      },
    });
    const channel = new SandboxChannelAService({
      session: proxy,
      workspaceRoot: "/workspace",
      emit: async () => events.push("unexpected:fs"),
    });
    const request = {
      operationId: "11111111-1111-4111-8111-111111111111",
      destinationPath:
        ".opengeni/connector-attachments/example/0123456789abcdef0123456789abcdef/one.bin",
      overwrite: false,
      mayReplaceExisting: false,
      createParents: true,
      sizeBytes: 6,
      sha256: "a".repeat(64),
      source: {
        url: "https://files.example.test/one?signature=private",
        expiresAt: "2030-01-02T03:04:05.000Z",
      },
    };

    expect(await channel.inspectWorkspaceFiles([request])).toEqual([
      {
        destinationPath: request.destinationPath,
        sizeBytes: 6,
        sha256: "a".repeat(64),
        replayed: true,
        revision: 0,
      },
    ]);
    expect(channel.currentRevision()).toBe(0);
    expect(events).toEqual(["provider:inspected"]);
  });

  test("settles a partially applied import batch as resolved and forbids complete replay", async () => {
    const events: string[] = [];
    let imports = 0;
    const jobs = new WorkspaceTransferJobs();
    const backend: RoutableBackendSession = {
      async writePlacementPrivate() {
        events.push("provider:staged");
      },
      async exec(args) {
        const command = String((args as { cmd?: unknown }).cmd ?? "");
        if (command.includes("__OPENGENI_FS_CONFINED_OK__")) {
          return { stdout: "__OPENGENI_FS_CONFINED_OK__", stderr: "", exitCode: 0 };
        }
        const step = workspaceTransferStep(command);
        if (step?.step === "launch") {
          imports += 1;
          events.push(`provider:launched:${imports}`);
        }
        if (step?.step === "poll" && imports === 2) {
          // The second download fails its integrity check in the job.
          const frame = step.frame;
          return {
            stdout: `__OPENGENI_TRANSFER_${frame}_STATE__\tdone\t74\n__OPENGENI_WORKSPACE_IMPORT_${frame}_INTEGRITY__`,
            stderr: "",
            exitCode: 0,
          };
        }
        if (step?.step === "remove") events.push(`provider:removed:${imports}`);
        const stdout = jobs.answer(command);
        if (stdout === null) throw new Error("expected a workspace transfer step");
        return { stdout, stderr: "", exitCode: 0 };
      },
      async deletePlacementPrivate() {
        events.push("provider:cleaned");
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async ({ op }) => {
        events.push(`admitted:${op}`);
        return "admission";
      },
      afterMutation: async ({ outcome }) => {
        events.push(`settled:${outcome}`);
      },
    });
    const channel = new SandboxChannelAService({
      session: proxy,
      workspaceRoot: "/workspace",
      emit: async () => events.push("unexpected:fs"),
    });
    const requests = ["one.bin", "two.bin"].map((fileName, index) => ({
      operationId: `11111111-1111-4111-8111-11111111111${index}`,
      destinationPath: `.opengeni/connector-attachments/example/0123456789abcdef0123456789abcde${index}/${fileName}`,
      overwrite: false,
      mayReplaceExisting: false,
      createParents: true,
      sizeBytes: 6,
      sha256: String(index + 1).repeat(64),
      source: {
        url: `https://files.example.test/${index}?signature=private`,
        expiresAt: "2030-01-02T03:04:05.000Z",
      },
    }));

    const error = await channel.importWorkspaceFiles(requests).catch((caught) => caught);
    expect(error).toBeInstanceOf(RoutingMutationOutcomeUnknownError);
    expect((error as RoutingMutationOutcomeUnknownError).retryable).toBe(false);
    expect(imports).toBe(2);
    expect(events).toEqual([
      "admitted:importWorkspaceFiles",
      "provider:staged",
      "provider:launched:1",
      "provider:cleaned",
      // The first job put its file in place itself; its finished job is removed.
      "provider:removed:1",
      "provider:staged",
      "provider:launched:2",
      "provider:cleaned",
      // The failed job is stopped and removed.
      "provider:removed:2",
      "settled:resolved",
    ]);
  });

  test("a rejected provider promise physically settles before its original error propagates", async () => {
    const events: string[] = [];
    const rejected = new Error("provider rejected");
    const backend: RoutableBackendSession = {
      async writeFile() {
        events.push("provider");
        throw rejected;
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async () => {
        events.push("admitted");
        return 11;
      },
      afterMutation: async ({ admission, outcome }) => {
        events.push(`settled:${outcome}`);
        expect(admission).toBe(11);
      },
    });

    expect(await proxy.writeFile({ path: "/workspace/a" }).catch((error) => error)).toBe(rejected);
    expect(events).toEqual(["admitted", "provider", "settled:rejected"]);
  });

  test("a rejected provider promise with failed physical settlement is non-replayable unknown", async () => {
    let providerCalls = 0;
    const backend: RoutableBackendSession = {
      async writeFile() {
        providerCalls += 1;
        throw new Error("provider rejected");
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async () => 12,
      afterMutation: async ({ outcome }) => {
        expect(outcome).toBe("rejected");
        throw new Error("database unavailable");
      },
    });

    const error = await proxy.writeFile({ path: "/workspace/a" }).catch((caught) => caught);
    expect(error).toBeInstanceOf(RoutingMutationOutcomeUnknownError);
    expect((error as RoutingMutationOutcomeUnknownError).retryable).toBe(false);
    expect(providerCalls).toBe(1);
  });

  test("read-only operations never invoke mutation admission or settlement", async () => {
    let admissions = 0;
    let settlements = 0;
    const backend = new FakeBackend("read-only");
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async () => {
        admissions += 1;
      },
      afterMutation: async () => {
        settlements += 1;
      },
    });

    expect(new TextDecoder().decode(await proxy.readFile({ path: "/workspace/a" }))).toBe(
      "read-only",
    );
    expect(admissions).toBe(0);
    expect(settlements).toBe(0);
  });

  test("filesystem root follows the exact selected backend", async () => {
    let kind = "modal";
    let operations = 0;
    const modal: RoutableBackendSession = {
      state: { manifest: { root: "/workspace" } },
    };
    const machine: RoutableBackendSession = {
      state: { manifest: { root: "/workspace" } },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({
        activeSandboxId: kind === "modal" ? null : "machine",
        activeEpoch: kind === "modal" ? 0 : 1,
      }),
      resolveActiveBackend: async () => ({
        session: kind === "modal" ? modal : machine,
        sandboxId: kind === "modal" ? null : "machine",
        kind,
      }),
      onOperation: () => {
        operations += 1;
      },
    });

    expect(await proxy.fileSystemRoot()).toBe("/workspace");
    kind = "selfhosted";
    expect(await proxy.fileSystemRoot()).toBe("/workspace");
    expect(operations).toBe(0);
  });

  test("yielded process mutation, polling, and helpers stay on the exact backend after pointer movement", async () => {
    const ptr = mutablePointer();
    let pointerReads = 0;
    const oldExecs: string[] = [];
    const oldWrites: Array<Record<string, unknown>> = [];
    const newCalls: string[] = [];
    const processEvents: string[] = [];
    const operationEvents: string[] = [];
    let retainedId: string | null = null;
    const oldBackend: RoutableBackendSession = {
      async execCommand(args) {
        const cmd = String((args as { cmd?: unknown }).cmd ?? "");
        oldExecs.push(cmd);
        return cmd === "start"
          ? "Process running with session ID 73\n\nOutput:\nstarted"
          : "Process exited with code 0\n\nOutput:\nhelper";
      },
      async writeStdin(args) {
        oldWrites.push(args as Record<string, unknown>);
        return "Process running with session ID 73\n\nOutput:\nstill-running";
      },
    };
    const newBackend: RoutableBackendSession = {
      async execCommand() {
        newCalls.push("exec");
        return "Process exited with code 0\n\nOutput:\nwrong-backend";
      },
      async writeStdin() {
        newCalls.push("stdin");
        return "Process exited with code 0\n\nOutput:\nwrong-backend";
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => {
        pointerReads += 1;
        return await ptr.read();
      },
      resolveActiveBackend: async (pointer) =>
        pointer.activeSandboxId === null
          ? { session: oldBackend, sandboxId: null, kind: "modal" }
          : { session: newBackend, sandboxId: pointer.activeSandboxId, kind: "selfhosted" },
      beforeMutation: async () => "parent-admission",
      afterMutation: async ({ retainedProcess }) => {
        expect(retainedProcess?.providerSessionId).toBe(73);
        retainedId ??= retainedProcess!.id;
        expect(retainedProcess!.id).toBe(retainedId);
        processEvents.push("parent-promoted");
      },
      beforeProcessMutation: async ({ process }) => {
        expect(process.id).toBe(retainedId);
        processEvents.push("stdin-admitted");
        return "stdin-admission";
      },
      afterProcessMutation: async ({ admission, outcome }) => {
        expect(admission).toBe("stdin-admission");
        expect(outcome).toBe("resolved");
        processEvents.push("stdin-settled");
      },
      onOperation: ({ op, outcome }) => operationEvents.push(`${op}:${outcome}`),
    });

    expect(await proxy.execCommand({ cmd: "start" })).toContain("session ID 73");
    expect(proxy.hasRetainedProcess(73)).toBe(true);
    ptr.swap("sbx-new");

    expect(await proxy.writeStdinForProcessMutation({ sessionId: 73, chars: "input" })).toContain(
      "still-running",
    );
    expect(await proxy.writeStdinForProcessControl({ sessionId: 73, chars: "" })).toContain(
      "still-running",
    );
    expect(await proxy.execCommandForProcessControl(73, { cmd: "helper" })).toContain("helper");

    expect(pointerReads).toBe(1);
    expect(oldExecs).toEqual(["start", "helper"]);
    expect(oldWrites).toHaveLength(2);
    expect(newCalls).toEqual([]);
    expect(processEvents).toEqual(["parent-promoted", "stdin-admitted", "stdin-settled"]);
    expect(operationEvents).toEqual([
      "execCommand:ok",
      "writeStdin:ok",
      "writeStdin:ok",
      "execCommand:ok",
    ]);
  });

  test("a process-scoped stdin terminal result settles its mutation and parent exactly once", async () => {
    const events: string[] = [];
    let writes = 0;
    const backend: RoutableBackendSession = {
      async execCommand() {
        return "Process running with session ID 74\n\nOutput:\nstarted";
      },
      async writeStdin() {
        writes += 1;
        return "Process exited with code 23\n\nOutput:\ndone";
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async () => "parent",
      afterMutation: async () => {
        events.push("parent-promoted");
      },
      beforeProcessMutation: async () => {
        events.push("stdin-admitted");
        return "stdin";
      },
      afterProcessMutation: async ({ outcome }) => {
        events.push(`stdin-${outcome}`);
      },
      settleProcess: async ({ proof }) => {
        expect(proof).toEqual({
          outcome: "exited",
          exitCode: 23,
          reason: "provider_exit_banner",
        });
        events.push("parent-settled");
      },
    });

    await proxy.execCommand({ cmd: "start" });
    expect(await proxy.writeStdinForProcessMutation({ sessionId: 74, chars: "finish" })).toContain(
      "code 23",
    );
    expect(writes).toBe(1);
    expect(proxy.hasRetainedProcess(74)).toBe(false);
    expect(events).toEqual([
      "parent-promoted",
      "stdin-admitted",
      "stdin-resolved",
      "parent-settled",
    ]);
  });

  test("only model-visible terminal reads observe completion; control drains and running reads do not", async () => {
    for (const reader of [
      "writeStdinForProcessMutation",
      "writeStdinForProcessRead",
      "writeStdinForProcessControl",
    ] as const) {
      const events: string[] = [];
      let writes = 0;
      const proxy = new RoutingSandboxSession({
        readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
        resolveActiveBackend: async () => ({
          sandboxId: null,
          kind: "modal",
          session: {
            execCommand: async () => "Process running with session ID 174\n\nOutput:\nstart",
            writeStdin: async () =>
              ++writes === 1
                ? "Process running with session ID 174\n\nOutput:\nprogress"
                : "Process exited with code 0\n\nOutput:\ndone",
          },
        }),
        settleProcess: async () => {
          events.push("settled");
        },
        observeProcessTerminal: async () => {
          events.push("observed");
        },
      });
      await proxy.execCommand({ cmd: "work" });
      await proxy[reader]({ sessionId: 174, chars: "" });
      expect(events).toEqual([]);
      await proxy[reader]({ sessionId: 174, chars: "" });
      expect(events).toEqual(
        reader === "writeStdinForProcessControl" ? ["settled"] : ["settled", "observed"],
      );
    }
  });

  test("retained output includes initial and control-drained chunks without observing completion", async () => {
    const chunks: string[] = [];
    const ids: string[] = [];
    let observed = false;
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({
        sandboxId: null,
        kind: "modal",
        session: {
          execCommand: async () => "Process running with session ID 177\n\nOutput:\nstart",
          writeStdin: async () => "Process exited with code 0\n\nOutput:\nend",
        },
      }),
      captureProcessOutput: async ({ process, chunk }) => {
        ids.push(process.id);
        chunks.push(chunk);
      },
      observeProcessTerminal: async () => {
        observed = true;
      },
    });
    await proxy.execCommand({ cmd: "work" });
    await proxy.writeStdinForProcessControl({ sessionId: 177, chars: "" });
    expect(chunks).toEqual(["start", "end"]);
    expect(new Set(ids).size).toBe(1);
    expect(observed).toBe(false);
  });

  test("failed terminal-output capture retries the same chunk without replaying stdin", async () => {
    let writes = 0;
    let captureAttempts = 0;
    const chunkIds: string[] = [];
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({
        sandboxId: null,
        kind: "modal",
        session: {
          execCommand: async () => "Process running with session ID 178\n\nOutput:\n",
          writeStdin: async () => {
            writes += 1;
            return "Process exited with code 0\n\nOutput:\ndone";
          },
        },
      }),
      captureProcessOutput: async ({ chunkId }) => {
        chunkIds.push(chunkId);
        if (++captureAttempts === 1) throw new Error("storage unavailable");
      },
    });
    await proxy.execCommand({ cmd: "work" });
    await expect(
      proxy.writeStdinForProcessMutation({ sessionId: 178, chars: "finish" }),
    ).rejects.toThrow("output could not be retained");
    expect(proxy.hasRetainedProcess(178)).toBe(true);
    expect(await proxy.writeStdinForProcessRead({ sessionId: 178, chars: "" })).toContain("code 0");
    expect(writes).toBe(1);
    expect(chunkIds).toHaveLength(2);
    expect(new Set(chunkIds).size).toBe(1);
  });

  test("provider pages are acknowledged only after durable capture, including a failed capture retry", async () => {
    const events: string[] = [];
    let fail = true;
    const initial = "Command journal: 179:0:5\nProcess running with session ID 179\nOutput:\nstart";
    const terminal = "Command journal: 179:5:8\nProcess exited with code 7\nOutput:\nend";
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({
        sandboxId: null,
        kind: "modal",
        session: {
          execCommand: async () => initial,
          writeStdin: async () => terminal,
          getProviderCommandOutput: (result) =>
            result === initial || result === terminal
              ? {
                  command: {} as never,
                  chunks: [
                    {
                      stream: "stdout",
                      chunkId: result === initial ? "modal:179:0:5" : "modal:179:5:8",
                      text: result === initial ? "start" : "end",
                    },
                  ],
                  exitCode: result === initial ? null : 7,
                }
              : null,
          acknowledgeCommandOutput: async (result) => {
            events.push(result === initial ? "ack:start" : "ack:end");
          },
        },
      }),
      captureProcessOutput: async ({ chunk, chunkId }) => {
        events.push(`capture:${chunkId}`);
        if (chunk === "end" && fail) {
          fail = false;
          throw new Error("storage unavailable");
        }
      },
    });
    await proxy.execCommand({ cmd: "work" });
    expect(events).toEqual(["capture:modal:179:0:5", "ack:start"]);
    await expect(proxy.writeStdinForProcessRead({ sessionId: 179, chars: "" })).rejects.toThrow(
      "output could not be retained",
    );
    expect(events).not.toContain("ack:end");
    await proxy.writeStdinForProcessRead({ sessionId: 179, chars: "" });
    expect(events.filter((event) => event === "capture:modal:179:5:8")).toHaveLength(2);
    // A terminal retry can finish from the already-read, durably captured page;
    // it must never acknowledge before that capture succeeds.
    const acknowledgment = events.indexOf("ack:end");
    expect(acknowledgment).toBeGreaterThan(events.lastIndexOf("capture:modal:179:5:8"));
  });

  test("owner refresh allows terminal delivery without pointer lookup or observation", async () => {
    let pointerReads = 0;
    let observed = 0;
    let providerReads = 0;
    const chunks: string[] = [];
    const proxy = new RoutingSandboxSession({
      readPointer: async () => {
        pointerReads++;
        return { activeSandboxId: null, activeEpoch: 0 };
      },
      resolveActiveBackend: async () => ({
        sandboxId: null,
        kind: "modal",
        session: {
          execCommand: async () => "Process running with session ID 197\n\nOutput:\nstart",
          writeStdin: async (args) => {
            expect(args).toEqual({ sessionId: 197, chars: "", yieldTimeMs: 250 });
            providerReads++;
            return "Process exited with code 0\n\nOutput:\ntail";
          },
        },
      }),
      adoptProcessAsBackgroundCommand: async () => {},
      captureProcessOutput: async ({ chunk }) => {
        chunks.push(chunk);
      },
      observeProcessTerminal: async () => {
        observed++;
      },
    });
    await proxy.execCommand({ cmd: "work" });
    const id = proxy.retainedProcessIdentity(197)!.id;
    expect(await proxy.refreshOwnedCommand(id)).toBe(false);
    await proxy.adoptRetainedProcessAsBackgroundCommand(197);
    const priorPointerReads = pointerReads;
    expect(await proxy.refreshOwnedCommand("unowned")).toBe(false);
    await Promise.all([proxy.refreshOwnedCommand(id), proxy.refreshOwnedCommand(id)]);
    expect(pointerReads).toBe(priorPointerReads);
    expect(providerReads).toBe(1);
    expect(chunks).toEqual(["start", "tail"]);
    expect(observed).toBe(0);
  });

  test("retained process promotion and session background adoption are separate and idempotent", async () => {
    let parentPromotions = 0;
    let backgroundAdoptions = 0;
    const backend: RoutableBackendSession = {
      async execCommand() {
        return "Process running with session ID 175\n\nOutput:\nstarted";
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async () => "parent",
      afterMutation: async () => {
        parentPromotions += 1;
      },
      adoptProcessAsBackgroundCommand: async ({ process, command }) => {
        expect(process.providerSessionId).toBe(175);
        expect(command).toBe("bun run render --composition Intro");
        backgroundAdoptions += 1;
      },
    });

    await proxy.execCommand({ cmd: "long" });
    expect(parentPromotions).toBe(1);
    expect(backgroundAdoptions).toBe(0);

    await proxy.adoptRetainedProcessAsBackgroundCommand(175, "bun run render --composition Intro");
    await proxy.adoptRetainedProcessAsBackgroundCommand(175);
    expect(backgroundAdoptions).toBe(1);
  });

  test("process-local provider locators cannot become session background commands", async () => {
    // `unix_local` is the local backend's SDK client id, which is what the
    // worker routes by.
    for (const kind of ["local", "unix_local", "docker"] as const) {
      let backgroundAdoptions = 0;
      const backend: RoutableBackendSession = {
        async execCommand() {
          return "Process running with session ID 176\n\nOutput:\nstarted";
        },
      };
      const proxy = new RoutingSandboxSession({
        readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
        resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind }),
        beforeMutation: async () => "parent",
        afterMutation: async () => undefined,
        adoptProcessAsBackgroundCommand: async () => {
          backgroundAdoptions += 1;
        },
      });

      await proxy.execCommand({ cmd: "long" });
      expect(proxy.canAdoptRetainedProcessAsBackgroundCommand(176)).toBe(false);
      await expect(proxy.adoptRetainedProcessAsBackgroundCommand(176)).rejects.toThrow(
        "backgroundCommandAdoption",
      );
      expect(backgroundAdoptions).toBe(0);
    }
  });

  test("supervised Docker and local handles become session background commands", async () => {
    for (const kind of ["local", "unix_local", "docker"] as const) {
      let backgroundAdoptions = 0;
      const backend = {
        [Symbol.for("opengeni.durable-shell-process")]: true,
        isDurableProcessHandle: (id: number) => id >= 1_000_000,
        stopDurableProcess: async () => true,
        async execCommand() {
          return "Process running with session ID 1234567\n\nOutput:\nstarted";
        },
      } as RoutableBackendSession;
      const proxy = new RoutingSandboxSession({
        readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
        resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind }),
        beforeMutation: async () => "parent",
        afterMutation: async () => undefined,
        adoptProcessAsBackgroundCommand: async () => {
          backgroundAdoptions += 1;
        },
      });

      await proxy.execCommand({ cmd: "bash" });
      expect(proxy.canAdoptRetainedProcessAsBackgroundCommand(1_234_567)).toBe(true);
      await proxy.adoptRetainedProcessAsBackgroundCommand(1_234_567);
      expect(backgroundAdoptions).toBe(1);
    }
  });

  test("a later turn attaches a session background command by its handle", async () => {
    const writes: unknown[] = [];
    const lookups: number[] = [];
    const stops: number[] = [];
    const home = {
      [Symbol.for("opengeni.durable-shell-process")]: true,
      isDurableProcessHandle: (id: number) => id >= 1_000_000,
      stopDurableProcess: async (id: number) => {
        stops.push(id);
        return true;
      },
      async writeStdin(args: unknown) {
        writes.push(args);
        return "Process running with session ID 1234567\n\nOutput:\nhi";
      },
    } as RoutableBackendSession;
    const proxy = new RoutingSandboxSession({
      defaultResolved: {
        session: home,
        sandboxId: null,
        kind: "docker",
        leaseEpoch: 3,
        providerInstanceId: "container-1",
      },
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: home, sandboxId: null, kind: "docker" }),
      beforeMutation: async () => "parent",
      afterMutation: async () => undefined,
      adoptProcessAsBackgroundCommand: async () => {
        throw new Error("an attached command is already session-owned");
      },
      findSessionProcess: async (id) => {
        lookups.push(id);
        return id === 1_234_567
          ? {
              process: { id: "66666666-6666-4666-8666-666666666666", providerSessionId: id },
              backend: {
                sandboxId: null,
                leaseEpoch: 3,
                providerInstanceId: "container-1",
                activeEpoch: 0,
              },
            }
          : null;
      },
    });

    expect(await proxy.attachSessionProcess(7_654_321)).toBe(false);
    expect(proxy.hasRetainedProcess(7_654_321)).toBe(false);
    const output = await proxy.writeStdin({ sessionId: 1_234_567, chars: "echo hi\n" });
    expect(output).toContain("hi");
    expect(writes).toHaveLength(1);
    expect(proxy.hasRetainedProcess(1_234_567)).toBe(true);
    expect(proxy.retainedProcessIdentity(1_234_567)?.id).toBe(
      "66666666-6666-4666-8666-666666666666",
    );
    // Already session-owned: adoption is a no-op, never a second transfer.
    await proxy.adoptRetainedProcessAsBackgroundCommand(1_234_567);
    expect(await proxy.attachSessionProcess(1_234_567)).toBe(true);
    expect(lookups).toEqual([7_654_321, 1_234_567]);
    expect(await proxy.cancelSupervisedCommand(1_234_567, "explicit_stop")).toBe(true);
    expect(stops).toEqual([1_234_567]);
  });

  test("a supervised handle this session does not own is reported lost without a provider read", async () => {
    let writes = 0;
    const home = {
      [Symbol.for("opengeni.durable-shell-process")]: true,
      isDurableProcessHandle: (id: number) => id >= 1_000_000,
      stopDurableProcess: async () => true,
      async writeStdin() {
        writes += 1;
        return "Process running with session ID 2345678\n\nOutput:\nsettled bytes";
      },
    } as RoutableBackendSession;
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: home, sandboxId: null, kind: "local" }),
      beforeMutation: async () => "parent",
      afterMutation: async () => undefined,
      findSessionProcess: async () => null,
    });
    const output = await proxy.writeStdin({ sessionId: 2_345_678, chars: "" });
    expect(output).toContain("Process exited with code 1");
    expect(output).toContain("write_stdin failed: session not found: 2345678");
    expect(writes).toBe(0);
    // The SDK's own small in-memory handles keep their ordinary route.
    await proxy.writeStdin({ sessionId: 3, chars: "" });
    expect(writes).toBe(1);
  });

  test("failed durable terminal settlement makes a model retry reuse stored proof without another provider call", async () => {
    let writes = 0;
    let settlementAttempts = 0;
    const backend: RoutableBackendSession = {
      async execCommand() {
        return "Process running with session ID 75\n\nOutput:\nstarted";
      },
      async writeStdin() {
        writes += 1;
        return "write_stdin failed: session not found: 75";
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async () => "parent",
      afterMutation: async () => undefined,
      settleProcess: async ({ proof }) => {
        expect(proof).toEqual({
          outcome: "lost",
          exitCode: null,
          reason: "provider_session_lost_banner",
        });
        settlementAttempts += 1;
        if (settlementAttempts === 1) throw new Error("database unavailable");
      },
    });

    await proxy.execCommand({ cmd: "start" });
    await expect(
      proxy.writeStdinForProcessMutation({ sessionId: 75, chars: "finish" }),
    ).rejects.toBeInstanceOf(RoutingMutationOutcomeUnknownError);
    expect(proxy.hasRetainedProcess(75)).toBe(true);

    expect(await proxy.writeStdinForProcessMutation({ sessionId: 75, chars: "finish" })).toBe(
      "write_stdin failed: session not found: 75",
    );
    expect(writes).toBe(1);
    expect(settlementAttempts).toBe(2);
    expect(proxy.hasRetainedProcess(75)).toBe(false);
  });

  test("a concurrent matching durable terminal settlement unpins the original route", async () => {
    let writes = 0;
    let settlementAttempts = 0;
    const backend: RoutableBackendSession = {
      async execCommand() {
        return "Process running with session ID 78\n\nOutput:\nstarted";
      },
      async writeStdin() {
        writes += 1;
        return "write_stdin failed: session not found: 78";
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async () => "parent",
      afterMutation: async () => undefined,
      settleProcess: async () => {
        settlementAttempts += 1;
        throw Object.assign(new Error("retained process already settled by the lease reaper"), {
          name: "SandboxRetainedProcessTerminalError",
          code: "process_fenced",
          state: "lost",
          exitCode: null,
        });
      },
    });

    await proxy.execCommand({ cmd: "start" });
    expect(await proxy.writeStdinForProcessControl({ sessionId: 78, chars: "" })).toBe(
      "write_stdin failed: session not found: 78",
    );
    expect(writes).toBe(1);
    expect(settlementAttempts).toBe(1);
    expect(proxy.hasRetainedProcess(78)).toBe(false);
  });

  test("a contradictory durable terminal settlement remains outcome-unknown and pinned", async () => {
    let writes = 0;
    const backend: RoutableBackendSession = {
      async execCommand() {
        return "Process running with session ID 79\n\nOutput:\nstarted";
      },
      async writeStdin() {
        writes += 1;
        return "write_stdin failed: session not found: 79";
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async () => "parent",
      afterMutation: async () => undefined,
      settleProcess: async () => {
        throw Object.assign(new Error("retained process already exited elsewhere"), {
          name: "SandboxRetainedProcessTerminalError",
          code: "process_fenced",
          state: "exited",
          exitCode: 0,
        });
      },
    });

    await proxy.execCommand({ cmd: "start" });
    await expect(
      proxy.writeStdinForProcessControl({ sessionId: 79, chars: "" }),
    ).rejects.toBeInstanceOf(RoutingMutationOutcomeUnknownError);
    expect(writes).toBe(1);
    expect(proxy.hasRetainedProcess(79)).toBe(true);
  });

  test("a terminal admission race returns durable truth without another provider call", async () => {
    for (const terminal of [
      {
        sessionId: 80,
        state: "exited",
        exitCode: 17,
        expected: "Process exited with code 17\n\nOutput:\n",
      },
      {
        sessionId: 81,
        state: "lost",
        exitCode: null,
        expected: "write_stdin failed: session not found: 81",
      },
    ] as const) {
      let writes = 0;
      const backend: RoutableBackendSession = {
        async execCommand() {
          return `Process running with session ID ${terminal.sessionId}\n\nOutput:\nstarted`;
        },
        async writeStdin() {
          writes += 1;
          return "Process exited with code 0\n\nOutput:\nwrong";
        },
      };
      const proxy = new RoutingSandboxSession({
        readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
        resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
        beforeMutation: async () => "parent",
        afterMutation: async () => undefined,
        beforeProcessMutation: async () => {
          throw Object.assign(new Error("retained process is already terminal"), {
            name: "SandboxRetainedProcessTerminalError",
            code: "process_fenced",
            state: terminal.state,
            exitCode: terminal.exitCode,
          });
        },
      });

      await proxy.execCommand({ cmd: "start" });
      expect(
        await proxy.writeStdinForProcessMutation({
          sessionId: terminal.sessionId,
          chars: "status",
        }),
      ).toBe(terminal.expected);
      expect(writes).toBe(0);
      expect(proxy.hasRetainedProcess(terminal.sessionId)).toBe(false);
    }
  });

  test("a terminal settlement race after the provider resolved returns durable truth without replay", async () => {
    for (const terminal of [
      {
        sessionId: 82,
        state: "exited",
        exitCode: 1,
        expected: "Process exited with code 1\n\nOutput:\n",
      },
      {
        sessionId: 83,
        state: "lost",
        exitCode: null,
        expected: "write_stdin failed: session not found: 83",
      },
    ] as const) {
      let writes = 0;
      let admissions = 0;
      const settlements: string[] = [];
      const captured: string[] = [];
      const observed: number[] = [];
      const backend: RoutableBackendSession = {
        async execCommand() {
          return `Process running with session ID ${terminal.sessionId}\n\nOutput:\nstarted`;
        },
        async writeStdin() {
          writes += 1;
          return "Process exited with code 0\n\nOutput:\nrejected provider bytes";
        },
      };
      const proxy = new RoutingSandboxSession({
        readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
        resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
        beforeMutation: async () => "parent",
        afterMutation: async () => undefined,
        captureProcessOutput: async ({ chunk }) => {
          captured.push(chunk);
        },
        beforeProcessMutation: async () => {
          admissions += 1;
          return "stdin-admission";
        },
        afterProcessMutation: async ({ outcome }) => {
          settlements.push(outcome);
          // The admission committed physically settled, but the reaper had
          // already recorded the process terminal, so its output was rejected.
          throw Object.assign(new Error("retained process already settled by the reaper"), {
            name: "SandboxRetainedProcessTerminalError",
            code: "process_fenced",
            state: terminal.state,
            exitCode: terminal.exitCode,
          });
        },
        settleProcess: async () => {
          throw new Error("durable terminal truth must not be re-settled from rejected output");
        },
        observeProcessTerminal: async ({ process }) => {
          observed.push(process.providerSessionId);
        },
      });

      await proxy.execCommand({ cmd: "start" });
      captured.length = 0;
      expect(
        await proxy.writeStdinForProcessMutation({ sessionId: terminal.sessionId, chars: "" }),
      ).toBe(terminal.expected);
      expect(writes).toBe(1);
      expect(admissions).toBe(1);
      expect(settlements).toEqual(["resolved"]);
      expect(captured.join("")).not.toContain("rejected provider bytes");
      expect(observed).toEqual([terminal.sessionId]);
      expect(proxy.hasRetainedProcess(terminal.sessionId)).toBe(false);
      await expect(
        proxy.writeStdinForProcessMutation({ sessionId: terminal.sessionId, chars: "" }),
      ).rejects.toBeInstanceOf(RoutingRetainedProcessNotFoundError);
      expect(writes).toBe(1);
    }
  });

  test("a terminal race surfaced by a retried pending settlement returns durable truth without replay", async () => {
    let writes = 0;
    let settlementAttempts = 0;
    const backend: RoutableBackendSession = {
      async execCommand() {
        return "Process running with session ID 84\n\nOutput:\nstarted";
      },
      async writeStdin() {
        writes += 1;
        return "Process running with session ID 84\n\nOutput:\nrunning";
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async () => "parent",
      afterMutation: async () => undefined,
      beforeProcessMutation: async () => "stdin-admission",
      afterProcessMutation: async () => {
        settlementAttempts += 1;
        if (settlementAttempts === 1) throw new Error("settlement transport unavailable");
        throw Object.assign(new Error("retained process already settled by the reaper"), {
          name: "SandboxRetainedProcessTerminalError",
          code: "process_fenced",
          state: "exited",
          exitCode: 3,
        });
      },
    });

    await proxy.execCommand({ cmd: "start" });
    await expect(
      proxy.writeStdinForProcessMutation({ sessionId: 84, chars: "" }),
    ).rejects.toBeInstanceOf(RoutingMutationOutcomeUnknownError);
    expect(proxy.hasRetainedProcess(84)).toBe(true);
    expect(await proxy.writeStdinForProcessMutation({ sessionId: 84, chars: "" })).toBe(
      "Process exited with code 3\n\nOutput:\n",
    );
    expect(writes).toBe(1);
    expect(settlementAttempts).toBe(2);
    expect(proxy.hasRetainedProcess(84)).toBe(false);
  });

  test("a non-terminal output rejection after the provider resolved stays turn-fatal", async () => {
    let writes = 0;
    const backend: RoutableBackendSession = {
      async execCommand() {
        return "Process running with session ID 85\n\nOutput:\nstarted";
      },
      async writeStdin() {
        writes += 1;
        return "Process running with session ID 85\n\nOutput:\nrunning";
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async () => "parent",
      afterMutation: async () => undefined,
      beforeProcessMutation: async () => "stdin-admission",
      afterProcessMutation: async ({ op }) => {
        throw new RoutingMutationOutputRejectedError(op, "process_fenced");
      },
    });

    await proxy.execCommand({ cmd: "start" });
    await expect(
      proxy.writeStdinForProcessMutation({ sessionId: 85, chars: "" }),
    ).rejects.toBeInstanceOf(RoutingMutationOutputRejectedError);
    expect(writes).toBe(1);
  });

  test("ambiguous process promotion retries the same UUID and exact route before control proceeds", async () => {
    const ptr = mutablePointer();
    let promotions = 0;
    let oldWrites = 0;
    let newWrites = 0;
    const retainedIds: string[] = [];
    const captured: string[] = [];
    const oldBackend: RoutableBackendSession = {
      async execCommand() {
        return "Process running with session ID 76\n\nOutput:\nstarted";
      },
      async writeStdin() {
        oldWrites += 1;
        return "Process running with session ID 76\n\nOutput:\nrunning";
      },
    };
    const newBackend: RoutableBackendSession = {
      async writeStdin() {
        newWrites += 1;
        return "Process running with session ID 76\n\nOutput:\nwrong";
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: ptr.read,
      resolveActiveBackend: async (pointer) =>
        pointer.activeSandboxId === null
          ? { session: oldBackend, sandboxId: null, kind: "modal" }
          : { session: newBackend, sandboxId: pointer.activeSandboxId, kind: "selfhosted" },
      beforeMutation: async () => "parent",
      captureProcessOutput: async ({ chunk }) => {
        captured.push(chunk);
      },
      afterMutation: async ({ retainedProcess }) => {
        promotions += 1;
        retainedIds.push(retainedProcess!.id);
        if (promotions === 1) throw new Error("promotion outcome unknown");
      },
    });

    const error = await proxy.execCommand({ cmd: "start" }).catch((caught) => caught);
    expect(error).toBeInstanceOf(RoutingMutationOutcomeUnknownError);
    expect((error as RoutingMutationOutcomeUnknownError).retainedProcess).toEqual({
      id: expect.any(String),
      providerSessionId: 76,
    });
    expect(proxy.hasRetainedProcess(76)).toBe(true);
    ptr.swap("sbx-new");

    expect(await proxy.writeStdinForProcessControl({ sessionId: 76, chars: "" })).toContain(
      "running",
    );
    expect(promotions).toBe(2);
    expect(new Set(retainedIds).size).toBe(1);
    expect(oldWrites).toBe(1);
    expect(newWrites).toBe(0);
    expect(captured).toEqual(["started", "running"]);
  });

  test("durable stale-authority promotion rejects output but hands off the exact process without retry", async () => {
    let providerCalls = 0;
    let promotions = 0;
    let controlWrites = 0;
    const backend: RoutableBackendSession = {
      async execCommand() {
        providerCalls += 1;
        return "Process running with session ID 77\n\nOutput:\nstarted";
      },
      async writeStdin() {
        controlWrites += 1;
        return "Process exited with code 0\n\nOutput:\ndone";
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      beforeMutation: async () => "parent",
      afterMutation: async ({ retainedProcess }) => {
        promotions += 1;
        return {
          status: "retained_process_durable_output_rejected",
          retainedProcess: retainedProcess!,
        };
      },
    });

    const error = await proxy.execCommand({ cmd: "start" }).catch((caught) => caught);
    expect(error).toBeInstanceOf(RoutingMutationOutcomeUnknownError);
    expect((error as RoutingMutationOutcomeUnknownError).retainedProcess).toEqual({
      id: expect.any(String),
      providerSessionId: 77,
    });
    expect((error as RoutingMutationOutcomeUnknownError).retryable).toBe(false);
    expect(proxy.hasRetainedProcess(77)).toBe(true);

    expect(await proxy.writeStdinForProcessControl({ sessionId: 77, chars: "" })).toContain(
      "Process exited with code 0",
    );
    expect(proxy.hasRetainedProcess(77)).toBe(false);
    expect(providerCalls).toBe(1);
    expect(promotions).toBe(1);
    expect(controlWrites).toBe(1);
  });

  test("an adopted durable process stays on the exact default backend without reading a moved pointer", async () => {
    let pointerReads = 0;
    let oldWrites = 0;
    let newWrites = 0;
    let settled = 0;
    const home: RoutableBackendSession = {
      async writeStdin() {
        oldWrites += 1;
        return "Process exited with code 17\n\nOutput:\ndone";
      },
    };
    const rival: RoutableBackendSession = {
      async writeStdin() {
        newWrites += 1;
        return "Process exited with code 0\n\nOutput:\nwrong";
      },
    };
    const proxy = new RoutingSandboxSession({
      defaultResolved: {
        session: home,
        sandboxId: null,
        kind: "modal",
        leaseEpoch: 9,
        providerInstanceId: "box-home",
      },
      readPointer: async () => {
        pointerReads += 1;
        return { activeSandboxId: "22222222-2222-4222-8222-222222222222", activeEpoch: 12 };
      },
      resolveActiveBackend: async () => ({
        session: rival,
        sandboxId: "22222222-2222-4222-8222-222222222222",
        kind: "selfhosted",
      }),
      settleProcess: async ({ proof }) => {
        expect(proof).toEqual({
          outcome: "exited",
          exitCode: 17,
          reason: "provider_exit_banner",
        });
        settled += 1;
      },
    });

    proxy.adoptRetainedProcess({
      process: {
        id: "33333333-3333-4333-8333-333333333333",
        providerSessionId: 88,
      },
      backend: {
        sandboxId: null,
        leaseEpoch: 9,
        providerInstanceId: "box-home",
        activeEpoch: 4,
      },
    });
    expect(proxy.retainedProcessIdentity(88)).toEqual({
      id: "33333333-3333-4333-8333-333333333333",
      providerSessionId: 88,
    });
    expect(await proxy.writeStdinForProcessControl({ sessionId: 88, chars: "" })).toContain(
      "code 17",
    );
    expect(pointerReads).toBe(0);
    expect(oldWrites).toBe(1);
    expect(newWrites).toBe(0);
    expect(settled).toBe(1);
    expect(proxy.hasRetainedProcess(88)).toBe(false);
  });

  test("retained-process adoption rejects stale provider identity and conflicting duplicates", () => {
    const home: RoutableBackendSession = {
      async writeStdin() {
        return "";
      },
    };
    const proxy = new RoutingSandboxSession({
      defaultResolved: {
        session: home,
        sandboxId: null,
        kind: "modal",
        leaseEpoch: 5,
        providerInstanceId: "box-current",
      },
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: home, sandboxId: null, kind: "modal" }),
    });
    const process = {
      id: "44444444-4444-4444-8444-444444444444",
      providerSessionId: 91,
    };

    expect(() =>
      proxy.adoptRetainedProcess({
        process,
        backend: {
          sandboxId: null,
          leaseEpoch: 4,
          providerInstanceId: "box-old",
          activeEpoch: 3,
        },
      }),
    ).toThrow(RoutingMutationOutcomeUnknownError);

    proxy.adoptRetainedProcess({
      process,
      backend: {
        sandboxId: null,
        leaseEpoch: 5,
        providerInstanceId: "box-current",
        activeEpoch: 3,
      },
    });
    expect(() =>
      proxy.adoptRetainedProcess({
        process: { ...process, id: "55555555-5555-4555-8555-555555555555" },
        backend: {
          sandboxId: null,
          leaseEpoch: 5,
          providerInstanceId: "box-current",
          activeEpoch: 3,
        },
      }),
    ).toThrow(RoutingMutationOutcomeUnknownError);
  });

  test("the eager editor path cannot bypass route resolution or mutation admission", async () => {
    const events: string[] = [];
    const eagerEditor = {
      async createFile() {
        events.push("provider-editor");
        return { ok: true };
      },
    };
    const backend: RoutableBackendSession = {
      createEditor() {
        events.push("create-editor");
        return eagerEditor;
      },
    };
    const proxy = new RoutingSandboxSession({
      defaultResolved: { session: backend, sandboxId: null, kind: "modal" },
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 2 }),
      resolveActiveBackend: async () => {
        events.push("resolved");
        return { session: backend, sandboxId: null, kind: "modal" };
      },
      beforeMutation: async ({ op }) => {
        events.push(`admitted:${op}`);
      },
    });

    const editor = proxy.createEditor() as {
      createFile: (operation: unknown) => Promise<unknown>;
    };
    expect(editor).not.toBe(eagerEditor);
    await editor.createFile({ path: "/workspace/new.ts" });
    expect(events).toEqual([
      "resolved",
      "admitted:editor.createFile",
      "create-editor",
      "provider-editor",
    ]);
  });

  test("admission rejection reaches neither provider, provider-loss handling, nor route retry", async () => {
    const rejected = new Error("turn attempt fenced");
    let providerCalls = 0;
    let resolves = 0;
    let lossCallbacks = 0;
    const backend: RoutableBackendSession = {
      async writeFile() {
        providerCalls += 1;
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => {
        resolves += 1;
        return { session: backend, sandboxId: null, kind: "modal" };
      },
      beforeMutation: async () => {
        throw rejected;
      },
      onDefaultBackendError: async () => {
        lossCallbacks += 1;
        return null;
      },
    });

    expect(await proxy.writeFile({ path: "never" }).catch((error) => error)).toBe(rejected);
    expect(providerCalls).toBe(0);
    expect(resolves).toBe(1);
    expect(lossCallbacks).toBe(0);
  });

  test("provider disappearance fences an ambiguous mutation and never replays it", async () => {
    let writes = 0;
    let lossCallbacks = 0;
    const missing = Object.assign(new Error("provider sandbox missing"), { status: 404 });
    const backend: RoutableBackendSession = {
      async writeFile() {
        writes += 1;
        throw missing;
      },
    };
    const proxy = new RoutingSandboxSession({
      defaultResolved: { session: backend, sandboxId: null, kind: "modal" },
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
      onDefaultBackendError: async ({ error, op }) => {
        expect(error).toBe(missing);
        expect(op).toBe("writeFile");
        lossCallbacks += 1;
        return { leaseEpoch: 8, recovery: "pending" };
      },
    });

    const error = await proxy.writeFile({ path: "maybe-written" }).catch((caught) => caught);
    expect(error).toBeInstanceOf(RoutingBackendRecoveryRequiredError);
    expect((error as RoutingBackendRecoveryRequiredError).leaseEpoch).toBe(8);
    expect((error as RoutingBackendRecoveryRequiredError).retryable).toBe(true);
    expect(writes).toBe(1);
    expect(lossCallbacks).toBe(1);
  });

  test("(1) active-epoch fence: a swap mid-turn routes the NEXT op to the new backend", async () => {
    const modal = new FakeBackend("modal");
    const selfhosted = new FakeBackend("selfhosted");
    const ptr = mutablePointer();
    let resolves = 0;

    const proxy = new RoutingSandboxSession({
      readPointer: ptr.read,
      resolveActiveBackend: async (pointer): Promise<ResolvedActiveBackend> => {
        resolves += 1;
        return pointer.activeSandboxId === null
          ? { session: modal, sandboxId: null, kind: "modal" }
          : { session: selfhosted, sandboxId: pointer.activeSandboxId, kind: "selfhosted" };
      },
    });

    // Op 1 lands on the default (modal) backend.
    const r1 = (await proxy.exec({ cmd: "a" })) as { stdout: string };
    expect(r1.stdout).toBe("modal");

    // A second op at the SAME epoch reuses the cached backend (no re-resolve).
    await proxy.exec({ cmd: "b" });
    expect(resolves).toBe(1);

    // SWAP mid-turn: bump active_epoch + repoint to the selfhosted sandbox.
    ptr.swap("sbx-self");

    // The NEXT op re-reads the pointer, sees the new epoch, re-resolves, and lands
    // on the selfhosted backend.
    const r2 = (await proxy.exec({ cmd: "c" })) as { stdout: string };
    expect(r2.stdout).toBe("selfhosted");
    expect(resolves).toBe(2);

    // The ops landed on the right boxes: modal saw a+b, selfhosted saw c.
    expect(modal.calls).toEqual(["a", "b"]);
    expect(selfhosted.calls).toEqual(["c"]);
  });

  test("a mid-attempt route with a different workspace root stops before dispatch", async () => {
    const ptr = mutablePointer();
    const oldCalls: string[] = [];
    const newCalls: string[] = [];
    const oldBackend: RoutableBackendSession = {
      state: { manifest: { root: "/workspace" } },
      exec: async () => {
        oldCalls.push("exec");
        return { stdout: "old", exitCode: 0 };
      },
    };
    const newBackend: RoutableBackendSession = {
      state: { manifest: { root: "/home/user/project" } },
      exec: async () => {
        newCalls.push("exec");
        return { stdout: "new", exitCode: 0 };
      },
    };
    const proxy = new RoutingSandboxSession({
      defaultResolved: { session: oldBackend, sandboxId: null, kind: "modal" },
      readPointer: ptr.read,
      resolveActiveBackend: async (pointer) =>
        pointer.activeSandboxId === null
          ? { session: oldBackend, sandboxId: null, kind: "modal" }
          : { session: newBackend, sandboxId: pointer.activeSandboxId, kind: "selfhosted" },
    });

    await expect(proxy.exec({ cmd: "before" })).resolves.toMatchObject({ stdout: "old" });
    ptr.swap("machine");
    await expect(proxy.exec({ cmd: "after" })).rejects.toBeInstanceOf(
      RoutingWorkspaceRootChangedError,
    );
    expect(oldCalls).toEqual(["exec"]);
    expect(newCalls).toEqual([]);
  });

  test("an API-bound route adopts the active root once and rejects a later swap", async () => {
    const ptr = mutablePointer({ activeSandboxId: "machine", activeEpoch: 4 });
    const homeCalls: string[] = [];
    const machineCalls: string[] = [];
    const home: RoutableBackendSession = {
      state: { manifest: { root: "/workspace" } },
      async readFile() {
        homeCalls.push("read");
        return new TextEncoder().encode("home");
      },
    };
    const machine: RoutableBackendSession = {
      state: { manifest: { root: "C:/work/repo" } },
      async readFile() {
        machineCalls.push("read");
        return new TextEncoder().encode("machine");
      },
    };
    const proxy = new RoutingSandboxSession({
      bindActiveRouteOnFirstResolve: true,
      defaultResolved: { session: home, sandboxId: null, kind: "modal" },
      readPointer: ptr.read,
      resolveActiveBackend: async (pointer) =>
        pointer.activeSandboxId === null
          ? { session: home, sandboxId: null, kind: "modal" }
          : { session: machine, sandboxId: pointer.activeSandboxId, kind: "selfhosted" },
    });

    await expect(proxy.fileSystemAuthority()).resolves.toEqual({
      root: "C:/work/repo",
      activeEpoch: 4,
      backendKind: "selfhosted",
    });
    await expect(proxy.readFile({ path: "src/app.ts" })).resolves.toBeInstanceOf(Uint8Array);
    expect(machineCalls).toEqual(["read"]);

    ptr.swap(null);
    await expect(proxy.readFile({ path: "README.md" })).rejects.toBeInstanceOf(
      RoutingActiveRouteChangedError,
    );
    expect(homeCalls).toEqual([]);
  });

  test("(2) stale-epoch in-flight read: the backend fences a stale epoch -> the proxy retries against the new active sandbox", async () => {
    // The default (modal) box fences any op while the pointer is still at epoch 0
    // (simulating an in-flight op the active_epoch bumped under). After a swap to
    // selfhosted (epoch 1), the proxy must re-resolve and land the op on selfhosted.
    const ptr = mutablePointer();
    const modal = new FakeBackend("modal", () => ptr.current().activeEpoch);
    const selfhosted = new FakeBackend("selfhosted", () => ptr.current().activeEpoch);
    modal.fenceUntilEpoch = 0; // modal rejects while epoch <= 0

    let resolveCount = 0;
    const proxy = new RoutingSandboxSession({
      readPointer: ptr.read,
      resolveActiveBackend: async (pointer): Promise<ResolvedActiveBackend> => {
        resolveCount += 1;
        // On the retry the test bumps the pointer (a concurrent swap) so the
        // re-resolve produces the new active backend.
        if (pointer.activeSandboxId === null) {
          return { session: modal, sandboxId: null, kind: "modal" };
        }
        return { session: selfhosted, sandboxId: pointer.activeSandboxId, kind: "selfhosted" };
      },
      onTransition: (e) => {
        // When the first attempt fences, simulate the concurrent swap that
        // re-points the session to selfhosted (epoch 1) BEFORE the retry resolves.
        if (e.type === "fenced-retry" && ptr.current().activeEpoch === 0) {
          ptr.swap("sbx-self");
        }
      },
    });

    const r = await proxy.readFile({ path: "in-flight" });
    // The read safely retried and landed on the NEW active (selfhosted).
    expect(new TextDecoder().decode(r)).toBe("selfhosted");
    // Re-resolved at least twice (initial + post-fence).
    expect(resolveCount).toBeGreaterThanOrEqual(2);
  });

  test("a provider fence after mutation admission never replays the ambiguous write", async () => {
    let calls = 0;
    let resolves = 0;
    const fenced = Object.assign(new Error("provider fenced stale epoch"), { fenced: true });
    const backend: RoutableBackendSession = {
      async writeFile() {
        calls += 1;
        throw fenced;
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
      resolveActiveBackend: async () => {
        resolves += 1;
        return { session: backend, sandboxId: null, kind: "modal" };
      },
      beforeMutation: async () => 1,
    });

    const error = await proxy.writeFile({ path: "ambiguous" }).catch((caught) => caught);
    expect(error).toBeInstanceOf(RoutingMutationOutcomeUnknownError);
    expect((error as RoutingMutationOutcomeUnknownError).retryable).toBe(false);
    expect(calls).toBe(1);
    expect(resolves).toBe(1);
  });

  test("a route change before mutation output settlement rejects the old output without replay", async () => {
    const ptr = mutablePointer();
    let oldCalls = 0;
    let newCalls = 0;
    const oldBackend: RoutableBackendSession = {
      async writeFile() {
        oldCalls += 1;
        ptr.swap("sbx-new");
        return "stale-output";
      },
    };
    const newBackend: RoutableBackendSession = {
      async writeFile() {
        newCalls += 1;
        return "new-output";
      },
    };
    const proxy = new RoutingSandboxSession({
      readPointer: ptr.read,
      resolveActiveBackend: async (pointer) =>
        pointer.activeSandboxId === null
          ? { session: oldBackend, sandboxId: null, kind: "modal" }
          : { session: newBackend, sandboxId: pointer.activeSandboxId, kind: "selfhosted" },
      beforeMutation: async () => 1,
    });

    const error = await proxy.writeFile({ path: "ambiguous" }).catch((caught) => caught);
    expect(error).toBeInstanceOf(RoutingMutationOutcomeUnknownError);
    expect(oldCalls).toBe(1);
    expect(newCalls).toBe(0);
  });

  test("(3) heterogeneous swap (>=2 flips): ops land on the new active box each flip", async () => {
    const modal = new FakeBackend("modal");
    const selfA = new FakeBackend("self-A");
    const selfB = new FakeBackend("self-B");
    const ptr = mutablePointer();

    const byId: Record<string, FakeBackend> = { "sbx-A": selfA, "sbx-B": selfB };
    const proxy = new RoutingSandboxSession({
      readPointer: ptr.read,
      resolveActiveBackend: async (pointer): Promise<ResolvedActiveBackend> => {
        if (pointer.activeSandboxId === null) {
          return { session: modal, sandboxId: null, kind: "modal" };
        }
        return {
          session: byId[pointer.activeSandboxId]!,
          sandboxId: pointer.activeSandboxId,
          kind: "selfhosted",
        };
      },
    });

    // Flip 0: default modal.
    expect(((await proxy.exec({ cmd: "0" })) as { stdout: string }).stdout).toBe("modal");
    // Flip 1: -> self-A.
    ptr.swap("sbx-A");
    expect(((await proxy.exec({ cmd: "1" })) as { stdout: string }).stdout).toBe("self-A");
    // Flip 2: -> self-B.
    ptr.swap("sbx-B");
    expect(((await proxy.exec({ cmd: "2" })) as { stdout: string }).stdout).toBe("self-B");
    // Flip 3: back to modal (null).
    ptr.swap(null);
    expect(((await proxy.exec({ cmd: "3" })) as { stdout: string }).stdout).toBe("modal");
    // Flip 4: -> self-A again.
    ptr.swap("sbx-A");
    expect(((await proxy.exec({ cmd: "4" })) as { stdout: string }).stdout).toBe("self-A");

    expect(modal.calls).toEqual(["0", "3"]);
    expect(selfA.calls).toEqual(["1", "4"]);
    expect(selfB.calls).toEqual(["2"]);
  });

  test("(4) single-active invariant: exactly one backend resolves per op, never two", async () => {
    const modal = new FakeBackend("modal");
    const selfhosted = new FakeBackend("selfhosted");
    const ptr = mutablePointer();
    let concurrentResolves = 0;
    let maxConcurrent = 0;

    const proxy = new RoutingSandboxSession({
      readPointer: ptr.read,
      resolveActiveBackend: async (pointer): Promise<ResolvedActiveBackend> => {
        concurrentResolves += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrentResolves);
        await Promise.resolve();
        concurrentResolves -= 1;
        return pointer.activeSandboxId === null
          ? { session: modal, sandboxId: null, kind: "modal" }
          : { session: selfhosted, sandboxId: pointer.activeSandboxId, kind: "selfhosted" };
      },
    });

    await proxy.exec({ cmd: "x" });
    ptr.swap("sbx-self");
    await proxy.exec({ cmd: "y" });
    // Only ONE backend was ever resolved at a time (single active, not parallel).
    expect(maxConcurrent).toBe(1);
    // After the swap, the modal box is NOT touched again (single-active, the old
    // box is not concurrently driven).
    expect(modal.calls).toEqual(["x"]);
    expect(selfhosted.calls).toEqual(["y"]);
  });

  // REGRESSION (caught live on staging 2026-07-08): the lazy wiring returned the
  // proxy ITSELF as the resolved backend, so every op re-dispatched into resolve()
  // forever — a silent async infinite recursion that HUNG the turn (box created, exec
  // never returned). The guard must fail loud instead of looping.
  test("(5) re-entrancy guard: a resolver returning the proxy itself throws, never hangs", async () => {
    let proxy: RoutingSandboxSession;
    proxy = new RoutingSandboxSession({
      readPointer: async () => ({ activeSandboxId: null, activeEpoch: 1 }),
      resolveActiveBackend: async (): Promise<ResolvedActiveBackend> => ({
        session: proxy as unknown as RoutableBackendSession,
        sandboxId: null,
        kind: "unprovisioned",
      }),
    });
    await expect(proxy.exec({ cmd: "x" })).rejects.toThrow(/re-entrancy|proxy itself/i);
  });

  // REGRESSION (issue #341 §5.2 / invariant E): the per-op cache was keyed by
  // active_epoch ALONE, but a pointer can change its target id WITHOUT an epoch
  // bump — the `sessions.active_sandbox_id` FK is `ON DELETE SET NULL`, so a cascade
  // that deletes the pointed-at sandbox nulls the id at the SAME epoch. Keying on the
  // epoch alone kept serving the deleted backend for that epoch (a swap-free route to
  // the Shape-3 symptom: activeSandboxId:null in the list, ops still hitting the dead
  // box). The cache must key on the FULL tuple (activeEpoch, activeSandboxId) so a
  // same-epoch id change invalidates it and the next op re-resolves.
  test("(6) cache key (epoch, sandboxId): a same-epoch target-id change invalidates the cache and re-resolves the HOME", async () => {
    const group = new FakeBackend("group-modal");
    const sibling = new FakeBackend("stale-sibling");
    // A pointer whose id can change WITHOUT bumping the epoch (the FK SET NULL shape).
    let pointer: ActivePointer = { activeSandboxId: "sbx-sibling", activeEpoch: 4 };
    let resolves = 0;
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ ...pointer }),
      resolveActiveBackend: async (p): Promise<ResolvedActiveBackend> => {
        resolves += 1;
        return p.activeSandboxId === null
          ? { session: group, sandboxId: null, kind: "modal" }
          : { session: sibling, sandboxId: p.activeSandboxId, kind: "modal" };
      },
    });

    // Op 1 resolves the sibling target at epoch 4.
    expect(((await proxy.exec({ cmd: "a" })) as { stdout: string }).stdout).toBe("stale-sibling");
    expect(resolves).toBe(1);

    // The FK nulls the pointer id at the SAME epoch (no bump) — as an ON DELETE SET
    // NULL cascade would. The NEXT op must NOT keep serving the cached sibling.
    pointer = { activeSandboxId: null, activeEpoch: 4 };
    expect(((await proxy.exec({ cmd: "b" })) as { stdout: string }).stdout).toBe("group-modal");
    expect(resolves).toBe(2);

    // The stale sibling never saw the second op; the home box did.
    expect(sibling.calls).toEqual(["a"]);
    expect(group.calls).toEqual(["b"]);
  });
});

describe("makeActiveBackendResolver — heterogeneous default/modal/selfhosted dispatch", () => {
  const sandboxes: Record<string, RoutableSandbox> = {
    "sbx-self": { id: "sbx-self", kind: "selfhosted", name: "my-laptop", enrollmentId: "enroll-1" },
    "sbx-modal": { id: "sbx-modal", kind: "modal", name: "cloud-box", enrollmentId: null },
  };

  test("null pointer -> the default group backend (no re-establish)", async () => {
    const defaultBackend = new FakeBackend("group-modal");
    const resolve = makeActiveBackendResolver({
      workspaceId: WS,
      defaultBackend,
      defaultKind: "modal",
      getSandbox: async (id) => sandboxes[id] ?? null,
      resolveSelfhostedConnection,
      controlRpcFactory: () => new MockAgentResponder(),
      relay: RELAY,
    });
    const r = await resolve({ activeSandboxId: null, activeEpoch: 0 });
    expect(r.sandboxId).toBeNull();
    expect(r.kind).toBe("modal");
    expect(r.session).toBe(defaultBackend);
  });

  test("a machine shared from another workspace is addressed in its own workspace", async () => {
    const machineWorkspace = "22222222-2222-2222-2222-222222222222";
    const responder = new MockAgentResponder();
    const subjects: string[] = [];
    const resolve = makeActiveBackendResolver({
      workspaceId: WS,
      defaultBackend: new FakeBackend("group-modal"),
      defaultKind: "modal",
      getSandbox: async (id) => sandboxes[id] ?? null,
      resolveSelfhostedConnection: async () => ({
        ...(await resolveSelfhostedConnection()),
        workspaceId: machineWorkspace,
      }),
      controlRpcFactory: () => ({
        request: async (subject, request, options) => {
          subjects.push(subject);
          return await responder.request(subject, request, options);
        },
      }),
      relay: RELAY,
    });
    const r = await resolve({ activeSandboxId: "sbx-self", activeEpoch: 1 });
    await (r.session as SandboxSessionLike)
      .readFile({ path: "/home/user/project/x" })
      .catch(() => undefined);
    expect(subjects.length).toBeGreaterThan(0);
    for (const subject of subjects) {
      expect(subject.startsWith(`agent.${machineWorkspace}.`)).toBe(true);
    }
  });

  test("a request that waits on the routed machine asks its shared connection check", async () => {
    const responder = new MockAgentResponder();
    const asked: string[] = [];
    const answers: unknown[] = [];
    const resolve = makeActiveBackendResolver({
      workspaceId: WS,
      defaultBackend: new FakeBackend("group-modal"),
      defaultKind: "modal",
      getSandbox: async (id) => sandboxes[id] ?? null,
      resolveSelfhostedConnection,
      waitingSelfhostedConnectionInstance: async (sandbox) => {
        asked.push(sandbox.id);
        return "another-instance";
      },
      controlRpcFactory: () => ({
        request: async (subject, request, options) => {
          answers.push(await options.connectionCurrent?.({ waiting: true }));
          answers.push(await options.connectionCurrent?.());
          return await responder.request(subject, request, options);
        },
      }),
      relay: RELAY,
    });
    const r = await resolve({ activeSandboxId: "sbx-self", activeEpoch: 1 });
    asked.length = answers.length = 0;
    await (r.session as SandboxSessionLike)
      .readFile({ path: "/home/user/project/x" })
      .catch(() => undefined);
    // The waiting check saw a successor; the direct one still reads its own.
    expect(answers.slice(0, 2)).toEqual([false, true]);
    expect(asked.length).toBeGreaterThan(0);
    expect(new Set(asked)).toEqual(new Set(["sbx-self"]));
  });

  test("null pointer after a home repair uses the current durable backend, not the stale default handle", async () => {
    const original = new FakeBackend("group-before-repair");
    const replacement = new FakeBackend("group-after-repair");
    let reboundCalls = 0;
    const resolve = makeActiveBackendResolver({
      workspaceId: WS,
      defaultBackend: original,
      defaultKind: "modal",
      resolveDefaultBackend: async (pointer) => {
        reboundCalls += 1;
        if (pointer.activeEpoch === 0) {
          return { session: original, sandboxId: null, kind: "modal" };
        }
        expect(pointer).toEqual({ activeSandboxId: null, activeEpoch: 1 });
        return { session: replacement, sandboxId: null, kind: "modal" };
      },
      getSandbox: async () => null,
      resolveSelfhostedConnection,
      controlRpcFactory: () => new MockAgentResponder(),
      relay: RELAY,
    });
    const ptr = mutablePointer();
    const proxy = new RoutingSandboxSession({
      defaultResolved: { session: original, sandboxId: null, kind: "modal" },
      readPointer: ptr.read,
      resolveActiveBackend: resolve,
    });

    await proxy.exec({ cmd: "before" });
    ptr.swap(null); // same home target, but a repair advanced the route epoch
    const result = (await proxy.exec({ cmd: "after" })) as { stdout: string };

    expect(result.stdout).toBe("group-after-repair");
    expect(original.calls).toEqual(["before"]);
    expect(replacement.calls).toEqual(["after"]);
    expect(reboundCalls).toBe(2);
  });

  for (const preparationFails of [false, true]) {
    test(`home repair joins client preparation before publication (${preparationFails ? "failure" : "success"})`, async () => {
      const original = new FakeBackend("original");
      const replacement = new FakeBackend("prepared-replacement");
      const entered = Promise.withResolvers<void>();
      const preparation = Promise.withResolvers<void>();
      const ptr = mutablePointer();
      let preparations = 0;
      let fail = preparationFails;
      const failure = new Error("client preparation failed");
      const proxy = new RoutingSandboxSession({
        defaultResolved: { session: original, sandboxId: null, kind: "modal" },
        readPointer: ptr.read,
        resolveActiveBackend: async (pointer) => {
          if (pointer.activeEpoch === 0) {
            return { session: original, sandboxId: null, kind: "modal" };
          }
          preparations += 1;
          entered.resolve();
          await preparation.promise;
          if (fail) throw failure;
          return { session: replacement, sandboxId: null, kind: "modal" };
        },
      });
      await proxy.exec({ cmd: "before" });
      ptr.swap(null);
      const first = proxy.exec({ cmd: "first" });
      const second = proxy.exec({ cmd: "second" });
      const settled = Promise.allSettled([first, second]);
      await entered.promise;
      expect(preparations).toBe(1);
      expect(replacement.calls).toEqual([]);
      expect(proxy.state).toEqual(original.state);
      preparation.resolve();
      const results = await settled;
      expect(preparations).toBe(1);
      expect(original.calls).toEqual(["before"]);
      if (preparationFails) {
        expect(results).toEqual([
          { status: "rejected", reason: failure },
          { status: "rejected", reason: failure },
        ]);
        expect(replacement.calls).toEqual([]);
        expect(proxy.state).toEqual(original.state);
        // A failed resolution must not poison the epoch cache or leave a
        // rejected single-flight entry behind. A new independent op can retry.
        fail = false;
        await proxy.exec({ cmd: "retry" });
        expect(preparations).toBe(2);
        expect(replacement.calls).toEqual(["retry"]);
      } else {
        expect(results.every((result) => result.status === "fulfilled")).toBe(true);
        expect(replacement.calls).toEqual(["first", "second"]);
      }
      await proxy.exec({ cmd: "cached" });
      expect(preparations).toBe(preparationFails ? 2 : 1);
      expect(proxy.state).toEqual(replacement.state);
    });
  }

  test("selfhosted target -> a SelfhostedSession bound to the enrollment agentId, fenced under active_epoch", async () => {
    const mock = new MockAgentResponder({ hostname: "the-laptop" });
    const route = mockSelfhostedRoute(mock);
    const resolve = makeActiveBackendResolver({
      workspaceId: WS,
      defaultBackend: new FakeBackend("group-modal"),
      defaultKind: "modal",
      getSandbox: async (id) => sandboxes[id] ?? null,
      resolveSelfhostedConnection: route.resolveSelfhostedConnection,
      controlRpcFactory: route.controlRpcFactory,
      relay: RELAY,
    });
    const r = await resolve({ activeSandboxId: "sbx-self", activeEpoch: 7 });
    expect(r.kind).toBe("selfhosted");
    expect(r.sandboxId).toBe("sbx-self");
    // The session reaches the enrollment's agent subject.
    const exec = await (r.session as { exec: (a: unknown) => Promise<{ stdout: string }> }).exec({
      cmd: "echo $HOSTNAME",
    });
    expect(exec.stdout.trim()).toBe("the-laptop");
    // The op carried the swap's active_epoch as the fence.
    expect(mock.requests[0]?.req.epoch).toBe(7);
    // Addressed to the exact live process (the enrollment IS the agent id).
    expect(mock.requests[0]?.subject).toBe(
      `agent.${WS}.enroll-1.connection.${connectionInstanceId}.rpc`,
    );
  });

  test("the resolver threads the run environment into the selfhosted target's manifest (env-parity → no manifest-env delta throw)", async () => {
    // Regression for the pin-to-vm env-delta bug: a selfhosted swap target resolved
    // WITHOUT the run environment gets an empty manifest.environment, and the SDK's
    // per-turn provided-session manifest apply throws "Live sandbox sessions cannot
    // change manifest environment variables." The resolver must thread its
    // `environment` into the SelfhostedSession's manifest so it equals the turn's.
    const env = { GIT_AUTHOR_NAME: "Opengeni Bot", HOME: "/workspace", DEPLOY_TARGET: "vm2" };
    const resolve = makeActiveBackendResolver({
      workspaceId: WS,
      defaultBackend: new FakeBackend("group-modal"),
      defaultKind: "modal",
      getSandbox: async (id) => sandboxes[id] ?? null,
      resolveSelfhostedConnection,
      controlRpcFactory: () => new MockAgentResponder({ hostname: "the-laptop" }),
      relay: RELAY,
      environment: env,
    });
    const r = await resolve({ activeSandboxId: "sbx-self", activeEpoch: 7 });
    const manifest = (
      r.session as {
        state: {
          manifest: { resolveEnvironment(): Promise<Record<string, string>>; root: string };
        };
      }
    ).state.manifest;
    expect(await manifest.resolveEnvironment()).toEqual(env);
    expect(manifest.root).toBe("/home/user/project");
  });

  test("the resolver threads renewed transient values only into selfhosted exec", async () => {
    const mock = new MockAgentResponder();
    const route = mockSelfhostedRoute(mock);
    let token = "first";
    const resolve = makeActiveBackendResolver({
      workspaceId: WS,
      defaultBackend: new FakeBackend("group-modal"),
      defaultKind: "modal",
      getSandbox: async (id) => sandboxes[id] ?? null,
      resolveSelfhostedConnection: route.resolveSelfhostedConnection,
      controlRpcFactory: route.controlRpcFactory,
      relay: RELAY,
      transientExecEnvironment: () => ({ OPENGENI_CODEMODE_TOKEN: token }),
    });
    const resolved = await resolve({ activeSandboxId: "sbx-self", activeEpoch: 7 });
    const session = resolved.session as {
      exec(args: { cmd: string }): Promise<unknown>;
      serializeSessionState(): Promise<unknown>;
    };
    await session.exec({ cmd: "first" });
    token = "second";
    await session.exec({ cmd: "second" });

    expect(route.runner.starts[0]?.exec.env).toEqual({ OPENGENI_CODEMODE_TOKEN: "first" });
    expect(route.runner.starts[1]?.exec.env).toEqual({ OPENGENI_CODEMODE_TOKEN: "second" });
    expect(JSON.stringify(await session.serializeSessionState())).not.toContain("second");
  });

  test("pinnedSelfhosted (Stage D machine-primary): the machine pointer returns the SAME pinned instance; an epoch move builds fresh", async () => {
    // The instance-identity pin: a machine-primary turn pre-establishes ONE
    // SelfhostedSession and pins it for the steady-state machine pointer so the
    // turn-start manifest write (via the proxy's `state` getter) and the per-op reads
    // hit that SAME object — never a second, divergent SelfhostedSession.
    const pinnedInstance = new FakeBackend("pinned-machine");
    let freshBuilds = 0;
    const resolve = makeActiveBackendResolver({
      workspaceId: WS,
      defaultBackend: pinnedInstance,
      defaultKind: "selfhosted",
      getSandbox: async (id) => {
        freshBuilds += 1; // a fresh build always goes through getSandbox first
        return sandboxes[id] ?? null;
      },
      resolveSelfhostedConnection,
      controlRpcFactory: () => new MockAgentResponder({ hostname: "rebuilt" }),
      relay: RELAY,
      pinnedSelfhosted: { sandboxId: "sbx-self", epoch: 7, session: pinnedInstance },
    });

    // Steady state (sbx-self @ epoch 7) → the SAME pinned instance, twice, with NO
    // getSandbox/build (the pin short-circuits BEFORE getSandbox).
    const a = await resolve({ activeSandboxId: "sbx-self", activeEpoch: 7 });
    const b = await resolve({ activeSandboxId: "sbx-self", activeEpoch: 7 });
    expect(a.session).toBe(pinnedInstance);
    expect(b.session).toBe(pinnedInstance);
    expect(a.kind).toBe("selfhosted");
    expect(a.sandboxId).toBe("sbx-self");
    expect(freshBuilds).toBe(0);

    // A swap-back at a MOVED epoch (8) no longer matches the pin → a fresh
    // SelfhostedSession fenced under the new epoch (the stale pinned instance, fenced
    // at epoch 7, must NOT be reused).
    const c = await resolve({ activeSandboxId: "sbx-self", activeEpoch: 8 });
    expect(c.session).not.toBe(pinnedInstance);
    expect(c.kind).toBe("selfhosted");
    expect(freshBuilds).toBe(1);

    // The null (group) pointer still routes to the default backend unchanged.
    const d = await resolve({ activeSandboxId: null, activeEpoch: 7 });
    expect(d.session).toBe(pinnedInstance);
    expect(d.sandboxId).toBeNull();
  });

  test("modal swap target with no establisher -> unresolvable, typed unsupported_backend_context", async () => {
    const resolve = makeActiveBackendResolver({
      workspaceId: WS,
      defaultBackend: new FakeBackend("group-modal"),
      defaultKind: "modal",
      getSandbox: async (id) => sandboxes[id] ?? null,
      resolveSelfhostedConnection,
      controlRpcFactory: () => new MockAgentResponder(),
      relay: RELAY,
    });
    const err = await resolve({ activeSandboxId: "sbx-modal", activeEpoch: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(ActiveBackendUnresolvableError);
    expect((err as ActiveBackendUnresolvableError).code).toBe("unsupported_backend_context");
  });

  test("unknown sandbox id -> unresolvable, typed stale_pointer (issue #341 typed diagnostics)", async () => {
    const resolve = makeActiveBackendResolver({
      workspaceId: WS,
      defaultBackend: new FakeBackend("group-modal"),
      defaultKind: "modal",
      getSandbox: async () => null,
      resolveSelfhostedConnection,
      controlRpcFactory: () => new MockAgentResponder(),
      relay: RELAY,
    });
    const err = await resolve({ activeSandboxId: "ghost", activeEpoch: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(ActiveBackendUnresolvableError);
    expect((err as ActiveBackendUnresolvableError).code).toBe("stale_pointer");
    expect((err as Error).message).toMatch(/not found/);
  });

  test("selfhosted target missing an enrollment -> typed offline_enrollment", async () => {
    const resolve = makeActiveBackendResolver({
      workspaceId: WS,
      defaultBackend: new FakeBackend("group-modal"),
      defaultKind: "modal",
      getSandbox: async () => ({
        id: "sbx-orphan",
        kind: "selfhosted",
        name: "unpaired",
        enrollmentId: null,
      }),
      resolveSelfhostedConnection,
      controlRpcFactory: () => new MockAgentResponder(),
      relay: RELAY,
    });
    const err = await resolve({ activeSandboxId: "sbx-orphan", activeEpoch: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(ActiveBackendUnresolvableError);
    expect((err as ActiveBackendUnresolvableError).code).toBe("offline_enrollment");
  });

  test("end-to-end: proxy + real resolver, swap Modal->selfhosted lands the op on the laptop", async () => {
    const groupModal = new FakeBackend("group-modal");
    const laptop = new MockAgentResponder({ hostname: "laptop-99" });
    const route = mockSelfhostedRoute(laptop);
    const ptr = mutablePointer();
    const resolve = makeActiveBackendResolver({
      workspaceId: WS,
      defaultBackend: groupModal,
      defaultKind: "modal",
      getSandbox: async (id) => sandboxes[id] ?? null,
      resolveSelfhostedConnection: route.resolveSelfhostedConnection,
      controlRpcFactory: route.controlRpcFactory,
      relay: RELAY,
    });
    const proxy = new RoutingSandboxSession({
      readPointer: ptr.read,
      resolveActiveBackend: resolve,
    });

    // Before swap: the op runs on the group Modal box.
    expect(((await proxy.exec({ cmd: "uname" })) as { stdout: string }).stdout).toBe("group-modal");
    // Swap to the laptop.
    ptr.swap("sbx-self");
    // After swap: the exec reaches the laptop agent (echoes its hostname).
    const r = (await proxy.exec({ cmd: "echo $HOSTNAME" })) as { stdout: string };
    expect(r.stdout.trim()).toBe("laptop-99");
    expect(groupModal.calls).toEqual(["uname"]);
  });

  // REGRESSION (issue #341 Shape 3): a Modal-home turn that starts on its group box,
  // swaps to a Connected Machine, then clears BACK to the null/default pointer must
  // re-land the next op on the EXISTING group box — never keep serving the cached
  // SelfhostedSession the swap built. (The 2026-07-10 failure: activeSandboxId:null in
  // the list, but the exec hit a SelfhostedControlError from a stale machine session.)
  test("(Shape 3) swap Modal-home → machine → clear back to null re-lands on the EXISTING group box, never the cached machine session", async () => {
    const groupModal = new FakeBackend("group-modal");
    const laptop = new MockAgentResponder({ hostname: "laptop-1" });
    const route = mockSelfhostedRoute(laptop);
    const ptr = mutablePointer(); // null start == the established Modal group box (home)
    const resolve = makeActiveBackendResolver({
      workspaceId: WS,
      defaultBackend: groupModal,
      defaultKind: "modal",
      getSandbox: async (id) =>
        id === "sbx-self"
          ? { id, kind: "selfhosted", name: "laptop", enrollmentId: "enroll-1" }
          : null,
      resolveSelfhostedConnection: route.resolveSelfhostedConnection,
      controlRpcFactory: route.controlRpcFactory,
      relay: RELAY,
    });
    const proxy = new RoutingSandboxSession({
      defaultResolved: { session: groupModal, sandboxId: null, kind: "modal" },
      readPointer: ptr.read,
      resolveActiveBackend: resolve,
    });

    // Home op: the group Modal box (echoes its tag).
    expect(((await proxy.exec({ cmd: "0" })) as { stdout: string }).stdout).toBe("group-modal");
    // Swap to the machine: the op reaches the laptop agent (echoes its hostname).
    ptr.swap("sbx-self");
    expect(
      ((await proxy.exec({ cmd: "echo $HOSTNAME" })) as { stdout: string }).stdout.trim(),
    ).toBe("laptop-1");
    // Clear BACK to null: the op re-lands on the EXISTING group box, NOT the machine.
    ptr.swap(null);
    const back = await proxy.exec({ cmd: "2" });
    expect((back as { stdout: string }).stdout).toBe("group-modal");
    // The group box served both home ops; the machine served only its swapped-to op.
    expect(groupModal.calls).toEqual(["0", "2"]);
  });

  // A machine going offline WHILE IT IS NOT ACTIVE (pointer back on the group box)
  // must never surface on a home op — the null pointer resolves to the group box,
  // whose availability is independent of the (now offline) machine.
  test("(Shape 3) a machine offline while not active does not surface on the null/home op", async () => {
    const groupModal = new FakeBackend("group-modal");
    // The machine is offline → any op addressed to it would surface agent_offline.
    const offlineLaptop = new MockAgentResponder({ online: false });
    const ptr = mutablePointer();
    const resolve = makeActiveBackendResolver({
      workspaceId: WS,
      defaultBackend: groupModal,
      defaultKind: "modal",
      getSandbox: async (id) =>
        id === "sbx-self"
          ? { id, kind: "selfhosted", name: "laptop", enrollmentId: "enroll-1" }
          : null,
      resolveSelfhostedConnection,
      controlRpcFactory: () => offlineLaptop,
      relay: RELAY,
      selfhostedTimeoutMs: 200,
    });
    const proxy = new RoutingSandboxSession({
      defaultResolved: { session: groupModal, sandboxId: null, kind: "modal" },
      readPointer: ptr.read,
      resolveActiveBackend: resolve,
    });

    // The pointer is on the group box (null); the offline machine is irrelevant.
    expect(((await proxy.exec({ cmd: "home" })) as { stdout: string }).stdout).toBe("group-modal");
    expect(groupModal.calls).toEqual(["home"]);
  });
});

describe("swapTargetEstablishability — the shared admission/establishment predicate (issue #341 invariant A)", () => {
  test("the session's own group box is always establishable (it is the null/home target)", () => {
    expect(swapTargetEstablishability({ kind: "modal", isSessionGroup: true })).toEqual({
      ok: true,
    });
    expect(swapTargetEstablishability({ kind: "selfhosted", isSessionGroup: true })).toEqual({
      ok: true,
    });
  });

  test("a selfhosted machine target is establishable (liveness is admission's separate gate)", () => {
    expect(swapTargetEstablishability({ kind: "selfhosted", isSessionGroup: false })).toEqual({
      ok: true,
    });
  });

  test("a NON-group modal target is NOT establishable → unsupported_backend_context (Shape 1)", () => {
    const r = swapTargetEstablishability({ kind: "modal", isSessionGroup: false });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("unsupported_backend_context");
      expect(r.reason).toMatch(/Modal sandbox other than this session/i);
    }
  });

  test("an unknown backend kind is NOT establishable", () => {
    const r = swapTargetEstablishability({ kind: "daytona", isSessionGroup: false });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("unsupported_backend_context");
    }
  });
});

describe("defaultIsHome — a machine-pinned attempt's clear-to-null emits the home handoff signal", () => {
  const machineSandbox: RoutableSandbox = {
    id: "sbx-self",
    kind: "selfhosted",
    name: "laptop",
    enrollmentId: "enroll-1",
  };

  test("defaultIsHome:false — a clear-to-null on a machine-pinned turn throws typed home_unavailable_this_turn, never routes to the machine", async () => {
    // A Modal-HOME session pinned to a machine never established its group box this
    // attempt. A mid-turn clear-to-null must fail typed-and-specific — the detach is
    // accepted (its pointer commit stands for the recovery attempt) and this attempt
    // has no home box — rather than silently keep serving the pinned machine.
    const machine = new FakeBackend("pinned-machine");
    const resolve = makeActiveBackendResolver({
      workspaceId: WS,
      defaultBackend: machine,
      defaultKind: "selfhosted",
      getSandbox: async (id) => (id === "sbx-self" ? machineSandbox : null),
      resolveSelfhostedConnection,
      controlRpcFactory: () => new MockAgentResponder(),
      relay: RELAY,
      pinnedSelfhosted: { sandboxId: "sbx-self", epoch: 3, session: machine },
      defaultIsHome: false,
    });

    // The pinned machine pointer still resolves to the machine (normal machine ops).
    const pinned = await resolve({ activeSandboxId: "sbx-self", activeEpoch: 3 });
    expect(pinned.session).toBe(machine);

    // A clear-to-null has NO established home this turn → typed, specific error.
    const err = await resolve({ activeSandboxId: null, activeEpoch: 4 }).catch((e) => e);
    expect(err).toBeInstanceOf(ActiveBackendUnresolvableError);
    expect((err as ActiveBackendUnresolvableError).code).toBe("home_unavailable_this_turn");
    expect((err as Error).message).toMatch(/detach|next turn|no active home/i);
    // The machine was NOT returned as the null answer (no silent re-route).
    expect((err as Error).message).not.toMatch(/pinned-machine/);
  });

  test("defaultIsHome omitted (a turn established on its group box): null resolves to the home default as before", async () => {
    const home = new FakeBackend("home-box");
    const resolve = makeActiveBackendResolver({
      workspaceId: WS,
      defaultBackend: home,
      defaultKind: "selfhosted",
      getSandbox: async () => null,
      resolveSelfhostedConnection,
      controlRpcFactory: () => new MockAgentResponder(),
      relay: RELAY,
    });
    const r = await resolve({ activeSandboxId: null, activeEpoch: 0 });
    expect(r.session).toBe(home);
    expect(r.sandboxId).toBeNull();
  });

  test("the proxy surfaces the typed error to the op (never a silent machine landing)", async () => {
    const machine = new FakeBackend("pinned-machine");
    const ptr = mutablePointer({ activeSandboxId: "sbx-self", activeEpoch: 3 });
    const resolve = makeActiveBackendResolver({
      workspaceId: WS,
      defaultBackend: machine,
      defaultKind: "selfhosted",
      getSandbox: async (id) => (id === "sbx-self" ? machineSandbox : null),
      resolveSelfhostedConnection,
      controlRpcFactory: () => new MockAgentResponder(),
      relay: RELAY,
      pinnedSelfhosted: { sandboxId: "sbx-self", epoch: 3, session: machine },
      defaultIsHome: false,
    });
    const proxy = new RoutingSandboxSession({
      defaultResolved: { session: machine, sandboxId: "sbx-self", kind: "selfhosted" },
      readPointer: ptr.read,
      resolveActiveBackend: resolve,
    });

    // First op on the pinned machine works.
    expect(((await proxy.exec({ cmd: "0" })) as { stdout: string }).stdout).toBe("pinned-machine");
    // Clear to null (the detach) → the next op fails typed, does NOT land on the machine.
    ptr.swap(null);
    const err = await proxy.exec({ cmd: "1" }).catch((e) => e);
    expect(err).toBeInstanceOf(ActiveBackendUnresolvableError);
    expect((err as ActiveBackendUnresolvableError).code).toBe("home_unavailable_this_turn");
    // The machine only ever saw the pre-detach op.
    expect(machine.calls).toEqual(["0"]);
  });
});
