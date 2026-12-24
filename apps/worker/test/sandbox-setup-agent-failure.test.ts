import { describe, expect, test } from "bun:test";
import { ToolCallError } from "@openai/agents";
import {
  buildManifest,
  buildOpenGeniAgent,
  RoutingMutationOutcomeUnknownError,
  runOwnedSandboxSetup,
} from "@opengeni/runtime";
import {
  agentErrorToControlError,
  connectionReplacedAgentError,
  offlineAgentError,
  SelfhostedControlError,
  timeoutAgentError,
} from "@opengeni/runtime/sandbox";
import { createObservability } from "@opengeni/observability";
import { ScriptedModel } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import { commandOutcomeUnknownAfterReplacementAgentError } from "../../../packages/runtime/src/sandbox/selfhosted/control-rpc";
import { FileTransferOutcomeError } from "../../../packages/runtime/src/sandbox/selfhosted/file-transfer";
import { agentRunFailurePayload } from "../src/activities/agent-turn/errors/failure-payload";
import {
  runEagerOwnedSandboxSetup,
  type EagerOwnedSandboxSetupDeps,
} from "../src/activities/agent-turn/owned-sandbox-setup";
import {
  createSandboxSetupReplayGuard,
  isSandboxAgentLivenessFailure,
  SandboxSetupAgentUnavailableError,
  sandboxSetupFailure,
} from "../src/activities/agent-turn/sandbox-setup-agent-failure";

function controlError(input: Partial<ConstructorParameters<typeof SelfhostedControlError>[0]>) {
  return new SelfhostedControlError({
    message: "control failure",
    code: 0 as never,
    reason: null,
    retryable: false,
    ...input,
  });
}

// The machine agent of a sandbox stopped answering while platform setup ran.
const liveness = {
  "agent replaced with the command's outcome unknown": () =>
    agentErrorToControlError(
      commandOutcomeUnknownAfterReplacementAgentError({
        startConfirmed: false,
        stopRequested: true,
      }),
    ),
  "agent replaced before the request reached it": () =>
    agentErrorToControlError(connectionReplacedAgentError(true)),
  "file delivery whose agent was replaced before its begin": () =>
    new FileTransferOutcomeError(
      "fsw-1",
      "begin",
      agentErrorToControlError(connectionReplacedAgentError(true)),
      agentErrorToControlError(connectionReplacedAgentError(true)),
    ),
  "compute agent did not answer in time": () =>
    controlError({
      message: "The agent of compute sandbox sbx-1 did not answer within 120s.",
      reason: "agent_offline",
      agentOffline: true,
    }),
  "agent did not respond in time": () => agentErrorToControlError(timeoutAgentError()),
  "agent offline": () => agentErrorToControlError(offlineAgentError()),
  "agent draining": () => controlError({ draining: true, retryable: true }),
};

// The agent answered: these are the setup's real outcome.
const answered = {
  "epoch fence": () => controlError({ fenced: true, retryable: true }),
  "consent required": () => controlError({ reason: "consent_required" }),
  "missing path": () => controlError({ osNotFound: true }),
  "oversized reply": () => controlError({ payloadTooLarge: true }),
  "failed command": () => controlError({ message: "exit status 1" }),
  "plain error": () => new Error("did not respond in time"),
};

/** The SDK wraps the first sandbox tool call's failure on `.error`. */
function inToolCall(error: unknown): Error {
  return new ToolCallError(`Failed to run function tools: ${String(error)}`, error as Error);
}

describe("machine-agent liveness failures during sandbox setup", () => {
  for (const [label, make] of Object.entries(liveness)) {
    test(`${label} is a liveness failure the same turn retries`, () => {
      const raw = make();
      expect(isSandboxAgentLivenessFailure(raw)).toBe(true);
      expect(isSandboxAgentLivenessFailure(new Error("setup failed", { cause: raw }))).toBe(true);
      expect(isSandboxAgentLivenessFailure(new AggregateError([new Error("x"), raw]))).toBe(true);
      const setup = sandboxSetupFailure(createSandboxSetupReplayGuard(), raw);
      expect(setup).toBeInstanceOf(SandboxSetupAgentUnavailableError);
      expect(agentRunFailurePayload(inToolCall(setup))).toMatchObject({
        code: "sandbox_command_start_unavailable",
        retryable: true,
      });
      expect(agentRunFailurePayload(inToolCall(setup)).error).toContain(
        "The same turn will retry after a short delay.",
      );
    });
  }

  for (const [label, make] of Object.entries(answered)) {
    test(`${label} is not a liveness failure and keeps its own classification`, () => {
      const raw = make();
      expect(isSandboxAgentLivenessFailure(raw)).toBe(false);
      expect(sandboxSetupFailure(createSandboxSetupReplayGuard(), raw)).toBe(raw);
    });
  }

  test("the same failure from a model's own command is never retried", () => {
    // Not raised by setup: the command may have run, so the turn must not replay.
    for (const make of Object.values(liveness)) {
      const failure = agentRunFailurePayload(inToolCall(make()));
      expect(failure.code).not.toBe("sandbox_command_start_unavailable");
      expect(failure.retryable).not.toBe(true);
    }
  });

  test("an uncertain workspace mutation in the same failure vetoes the retry", () => {
    const setup = sandboxSetupFailure(createSandboxSetupReplayGuard(), liveness["agent offline"]());
    const uncertain = new AggregateError([
      setup,
      new RoutingMutationOutcomeUnknownError("skillCheckout", "outcome unknown"),
    ]);
    const failure = agentRunFailurePayload(inToolCall(uncertain));
    expect(failure.code).not.toBe("sandbox_command_start_unavailable");
    expect(failure.retryable).not.toBe(true);
  });
});

// A rig whose setup script is too large to send inline: setup first asks the
// box whether the rig is already set up (a read-only marker probe), then
// stages the script and runs it in one marker-guarded command.
const settings = testSettings({ sandboxBackend: "modal", webSearchEnabled: false });
const environment = { HOME: "/workspace" };
const largeRigScript = `set -eu\n${"printf x >/dev/null\n".repeat(400)}`;

type SetupStep = "probe" | "script" | "other";

function setupStep(cmd: string): SetupStep {
  if (cmd.includes("__OG_RIG_LOCK")) return "script";
  if (cmd.includes("rig-setup-") && cmd.trimEnd().endsWith("exit 42")) return "probe";
  return "other";
}

/** A box whose agent fails one setup step with `failure`; every other
 * command succeeds. The rig is not set up yet. */
function boxFailing(step: SetupStep, failure: unknown) {
  const steps: SetupStep[] = [];
  const box = {
    state: { manifest: buildManifest(settings, [], environment) },
    exec: async (args: { cmd: string }) => {
      const current = setupStep(args.cmd);
      steps.push(current);
      if (current === step) throw failure;
      return { exitCode: current === "probe" ? 42 : 0, output: "" };
    },
  };
  return { box, steps };
}

function rigAgent() {
  return buildOpenGeniAgent(settings, [], {
    model: new ScriptedModel([]),
    sandboxEnvironment: environment,
    rigSetup: {
      rigId: "rig-1",
      rigName: "dev-machine",
      versionId: "ver-1",
      script: largeRigScript,
      timeoutMs: 60_000,
    },
  });
}

describe("which rig setup steps a liveness failure lets the turn retry", () => {
  const replaced = liveness["agent replaced with the command's outcome unknown"];

  // Staging, 2026-12-04: the box's agent was replaced while setup asked
  // whether the rig was already set up, and the turn failed as not retryable
  // although the rig's script never ran.
  test("the marker probe and staging are replayed, as the shared rig coordinator runs them", async () => {
    for (const step of ["probe", "other"] as const) {
      const guard = createSandboxSetupReplayGuard();
      const raw = replaced();
      const { box, steps } = boxFailing(step, raw);
      const failed = await runOwnedSandboxSetup(rigAgent(), box as never, box as never, {
        settings,
        environment,
        coordinateSharedRigSetup: async ({ execute }) => {
          await execute();
          return "executed";
        },
        runRigSetupScript: guard.runRigSetupScript,
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(steps).not.toContain("script");
      expect(guard.replaySafe()).toBe(true);
      const setup = sandboxSetupFailure(guard, failed);
      expect(setup).toBeInstanceOf(SandboxSetupAgentUnavailableError);
      expect(agentRunFailurePayload(inToolCall(setup))).toMatchObject({
        code: "sandbox_command_start_unavailable",
        retryable: true,
      });
    }
  });

  test("the rig's script command is never replayed once sent", async () => {
    const guard = createSandboxSetupReplayGuard();
    const raw = replaced();
    const { box, steps } = boxFailing("script", raw);
    const failed = await runOwnedSandboxSetup(rigAgent(), box as never, box as never, {
      settings,
      environment,
      runRigSetupScript: guard.runRigSetupScript,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(steps).toContain("script");
    expect(guard.replaySafe()).toBe(false);
    expect(sandboxSetupFailure(guard, failed)).toBe(failed);
  });

  test("a script command that provably reached no agent stays replay safe", async () => {
    const neverSent = controlError({
      message: "the agent did not answer for 180s",
      reason: "agent_offline",
      agentOffline: true,
      neverSent: true,
    });
    const guard = createSandboxSetupReplayGuard();
    const { box } = boxFailing("script", neverSent);
    const failed = await runOwnedSandboxSetup(rigAgent(), box as never, box as never, {
      settings,
      environment,
      runRigSetupScript: guard.runRigSetupScript,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(guard.replaySafe()).toBe(true);
    expect(sandboxSetupFailure(guard, failed)).toBeInstanceOf(SandboxSetupAgentUnavailableError);
    // One agent error in the graph that may have been delivered is enough.
    const mixed = createSandboxSetupReplayGuard();
    await mixed
      .runRigSetupScript(async () => {
        throw new Error("wrapped", {
          cause: new AggregateError([neverSent, liveness["agent did not respond in time"]()]),
        });
      })
      .catch(() => undefined);
    expect(mixed.replaySafe()).toBe(false);
  });

  test("a finished or reused rig setup keeps later setup steps replay safe", async () => {
    const guard = createSandboxSetupReplayGuard();
    expect(await guard.runRigSetupScript(async () => "done")).toBe("done");
    expect(guard.replaySafe()).toBe(true);
    const { box, steps } = boxFailing("probe", new Error("unused"));
    await runOwnedSandboxSetup(rigAgent(), box as never, box as never, {
      settings,
      environment,
      coordinateSharedRigSetup: async () => "reused",
      runRigSetupScript: guard.runRigSetupScript,
    });
    expect(steps).not.toContain("probe");
    expect(guard.replaySafe()).toBe(true);
    expect(sandboxSetupFailure(guard, liveness["agent offline"]())).toBeInstanceOf(
      SandboxSetupAgentUnavailableError,
    );
  });
});

/** The worker's eager setup of an owned box, without a shared rig
 * coordinator (no sandbox group): only what the guard needs is real. */
function eagerDeps(box: object): EagerOwnedSandboxSetupDeps {
  const established = { session: box, instanceId: "box-1" };
  return {
    input: { accountId: "acct", workspaceId: "ws", sessionId: "sess" },
    attempt: { turnId: "turn-1" },
    db: {},
    observability: createObservability(settings, { component: "worker-test" }),
    sandboxState: {
      resolvedSandbox: { leaseEpoch: 1, established },
      lazyOwnedSandbox: undefined,
    },
    eventing: {
      publish: async () => undefined,
      publishInBackground: () => undefined,
      toolCancellationFenceRef: { current: null },
    },
    leases: { renewServing: async () => undefined, servingLost: () => false },
    runWorkspaceMutationForSandbox: async (_box: unknown, _name: string, work: () => unknown) =>
      await work(),
    attachGitCredentialRenewal: async () => undefined,
    prepareCodemodeTokenSeed: async () => null,
    attachCodemodeTokenRenewal: async () => undefined,
    attachRunCredentialRenewal: async () => null,
    activeSandboxBackend: "modal",
    groupBoxBackend: "modal",
    turnExecutionPolicy: { providerId: "openai" },
    agent: rigAgent(),
    runSettings: settings,
    initialRunCredentialMaterial: undefined,
    initialGitCredentials: undefined,
    sandboxEnvironment: environment,
    fileResourceDownloads: [],
  } as unknown as EagerOwnedSandboxSetupDeps;
}

describe("the worker's eager setup after a liveness failure", () => {
  const replaced = liveness["agent replaced with the command's outcome unknown"];

  test("one in the rig's marker probe retries the same turn", async () => {
    const { box } = boxFailing("probe", replaced());
    const failed = await runEagerOwnedSandboxSetup(eagerDeps(box), {
      fileDownloadsMaterialized: true,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failed).toBeInstanceOf(SandboxSetupAgentUnavailableError);
    expect(agentRunFailurePayload(inToolCall(failed)).retryable).toBe(true);
  });

  test("one in the rig's script command is never replayed, with or without a shared coordinator", async () => {
    const raw = replaced();
    const { box } = boxFailing("script", raw);
    const failed = await runEagerOwnedSandboxSetup(eagerDeps(box), {
      fileDownloadsMaterialized: true,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failed).not.toBeInstanceOf(SandboxSetupAgentUnavailableError);
    expect(isSandboxAgentLivenessFailure(failed)).toBe(true);
    const payload = agentRunFailurePayload(inToolCall(failed));
    expect(payload.code).not.toBe("sandbox_command_start_unavailable");
    expect(payload.retryable).not.toBe(true);
  });
});
