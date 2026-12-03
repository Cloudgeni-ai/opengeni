import { expect, spyOn, test } from "bun:test";
import * as config from "@opengeni/config";
import { metadataWithTurnExecutionPolicyV1 } from "@opengeni/contracts";
import * as core from "@opengeni/core";
import * as dbPorts from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import { claimTurnAttempt, type ClaimTurnDeps } from "../src/activities/agent-turn/claim";
import * as admission from "../src/activities/agent-turn/admission";
import * as servingClaim from "../src/activities/agent-turn/subscription-serving-claim";
import { TurnOperationCancelledError } from "../src/activities/agent-turn/sandbox-provision";
import { createTurnContext } from "../src/activities/agent-turn/turn-context";
import * as capabilities from "../src/activities/capabilities";

// Run admission and the provider inputs start on the reads they need, not on
// the session read; their outcomes are still taken where the claim always
// took them.

const baseSettings = testSettings({ sandboxBackend: "none" });
const policy = config.resolveTurnExecutionPolicyV1(baseSettings, {
  modelId: baseSettings.openaiModel,
  requestedModelId: null,
  modelSource: "continuation",
  reasoningEffort: "low",
  reasoningSource: "continuation",
  latencyMode: "standard",
  latencyModeSource: "continuation",
});

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

type FixtureOptions = {
  frozenPolicy?: boolean;
  admission?: (call: number) => Promise<number | undefined>;
  servingRevision?: boolean;
  servingFailure?: Error;
  failover?: boolean;
  trigger?: boolean;
  providerInputs?: Promise<unknown>;
  cancellationSignal?: AbortSignal;
};

function fixture(options: FixtureOptions = {}) {
  const settings = options.failover
    ? { ...baseSettings, subscriptionCrossProviderFailoverEnabled: true }
    : baseSettings;
  const context = createTurnContext({ settings, cancellationRequestedAt: null });
  const session = deferred();
  const capabilityRead = deferred<typeof settings>();
  const calls: string[] = [];
  const admissionArgs: unknown[][] = [];
  const providerCalls: Record<string, unknown>[] = [];
  const providerInputs = options.providerInputs ?? Promise.resolve({ marker: "provider inputs" });
  const verified = {
    policy,
    model: { label: "Model", providerLabel: "Provider", cost: "credits" },
    provider: { kind: "api" },
  };
  const servedPolicy = { ...policy, productModelId: "served-model" };
  const turn = {
    id: "turn",
    executionGeneration: 1,
    triggerEventId: "trigger",
    sandboxBackend: "none",
    source: "user",
    initiator: { kind: "service", subjectId: "internal" },
    initiatorContext: {},
    personalConnectionDelegations: [],
    metadata: options.frozenPolicy === false ? {} : metadataWithTurnExecutionPolicyV1({}, policy),
    model: policy.productModelId,
    reasoningEffort: policy.reasoningEffort,
    latencyMode: policy.latencyMode,
  };
  let admissionCalls = 0;
  const spies = [
    spyOn(core, "resolveCatalogSettings").mockResolvedValue({ settings } as Awaited<
      ReturnType<typeof core.resolveCatalogSettings>
    >),
    spyOn(dbPorts, "claimSessionWorkForAttempt").mockResolvedValue({
      action: "claimed",
      turn,
    } as unknown as Awaited<ReturnType<typeof dbPorts.claimSessionWorkForAttempt>>),
    spyOn(dbPorts, "requireSession").mockImplementation(async () => {
      calls.push("session");
      return (await session.promise) as Awaited<ReturnType<typeof dbPorts.requireSession>>;
    }),
    spyOn(dbPorts, "getSessionEvent").mockResolvedValue(
      (options.trigger === false
        ? null
        : { id: "trigger", type: "user.message", payload: {} }) as unknown as Awaited<
        ReturnType<typeof dbPorts.getSessionEvent>
      >,
    ),
    spyOn(dbPorts, "getHumanInputResumeForEvent").mockResolvedValue(null),
    spyOn(dbPorts, "getInteractionInterventionResumeForEvent").mockResolvedValue(null),
    spyOn(capabilities, "settingsWithEnabledCapabilityMcpServers").mockImplementation(async () => {
      calls.push("capabilities");
      return await capabilityRead.promise;
    }),
    spyOn(dbPorts, "loadModelProviderExecutionInputs").mockImplementation((() => {
      calls.push("provider_inputs");
      return providerInputs;
    }) as unknown as typeof dbPorts.loadModelProviderExecutionInputs),
    spyOn(core, "settingsWithModelProviderCredentials").mockImplementation(async (_db, input) => {
      calls.push("provider_settings");
      providerCalls.push(input as unknown as Record<string, unknown>);
      return input.settings;
    }),
    spyOn(dbPorts, "installOrReadTurnExecutionPolicyForAttempt").mockImplementation(async () => {
      calls.push("policy");
      return { accepted: true, policy } as unknown as Awaited<
        ReturnType<typeof dbPorts.installOrReadTurnExecutionPolicyForAttempt>
      >;
    }),
    spyOn(config, "resolveTurnExecutionPolicyV1").mockReturnValue(policy),
    spyOn(config, "settingsForAcceptedSubscriptionTurn").mockImplementation((current) => current),
    spyOn(config, "assertTurnExecutionPolicyMatchesConfigV1").mockReturnValue(
      verified as unknown as ReturnType<typeof config.assertTurnExecutionPolicyMatchesConfigV1>,
    ),
    spyOn(config, "assertTurnServingPolicyMatchesConfigV1").mockReturnValue({
      ...verified,
      policy: servedPolicy,
    } as unknown as ReturnType<typeof config.assertTurnServingPolicyMatchesConfigV1>),
    spyOn(core, "sessionNeedsPortableModelSwitch").mockReturnValue(false),
    spyOn(servingClaim, "claimServingAttempt").mockImplementation(async () => {
      calls.push("serving_attempt");
      if (options.servingFailure) throw options.servingFailure;
      return (options.servingRevision ? { revision: { id: "revision" } } : null) as Awaited<
        ReturnType<typeof servingClaim.claimServingAttempt>
      >;
    }),
    spyOn(admission, "turnExecutionPolicyBillingIdentity").mockReturnValue({
      externallyBilled: false,
      countsTowardTokenCap: true,
      codexSubscription: false,
      xaiSubscription: false,
    } as ReturnType<typeof admission.turnExecutionPolicyBillingIdentity>),
    spyOn(admission, "turnExecutionPolicyOwnFunding").mockReturnValue({
      isByokTurn: false,
      isOwnSubscriptionTurn: false,
    } as ReturnType<typeof admission.turnExecutionPolicyOwnFunding>),
    spyOn(admission, "ensureRunAllowed").mockImplementation(async (...args: unknown[]) => {
      admissionCalls++;
      calls.push("admission");
      admissionArgs.push(args);
      return await (options.admission?.(admissionCalls) ?? Promise.resolve(undefined));
    }),
  ];
  const stop = new Error("stopped after admission");
  const running = claimTurnAttempt({
    ...context,
    leases: { codex: { holderId: null } },
    observability: createObservability(settings, { component: "worker" }),
    cancellationSignal: options.cancellationSignal,
    runtime: {
      configure: () => {
        calls.push("configure");
      },
    },
    settings,
    catalogSourceSettings: settings,
    db: {},
    input: {
      accountId: "account",
      workspaceId: "workspace",
      sessionId: "session",
      attemptId: "attempt",
      workflowId: "workflow",
      workflowRunId: "run",
      trigger: { kind: "next" },
    },
    dispatchId: "dispatch",
  } as unknown as ClaimTurnDeps);
  const outcome = running.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  return {
    calls,
    session,
    capabilityRead,
    admissionArgs,
    admissionCalls: () => admissionCalls,
    providerCalls,
    providerInputs,
    settings,
    outcome,
    stop,
    async cleanup() {
      session.resolve({ id: "session", metadata: {} });
      capabilityRead.resolve(settings);
      await outcome;
      for (const spy of spies) spy.mockRestore();
    },
  };
}

test("a frozen policy starts run admission while the session read is still held", async () => {
  const stop = new Error("stopped after admission");
  const f = fixture({ admission: async () => Promise.reject(stop) });
  let settled = false;
  void f.outcome.then(() => (settled = true));
  try {
    f.capabilityRead.resolve(f.settings);
    await flush();
    expect(f.calls).toContain("admission");
    expect(f.calls).not.toContain("serving_attempt");
    // Its refusal waits for the session read and the steps before admission.
    expect(settled).toBe(false);
    f.session.resolve({ id: "session", metadata: {} });
    expect(await f.outcome).toEqual({ error: stop });
    expect(f.admissionCalls()).toBe(1);
    expect(f.calls.indexOf("serving_attempt")).toBeGreaterThan(f.calls.indexOf("admission"));
    expect(f.calls).toContain("configure");
    // Same arguments the claim always passed.
    expect(f.admissionArgs[0]!.slice(2, 5)).toEqual(["account", "workspace", false]);
    expect(f.admissionArgs[0]![9]).toBe(policy.productModelId);
    expect(f.admissionArgs[0]![10]).toBe("session");
  } finally {
    await f.cleanup();
  }
});

test("a failed session read still wins over an early refusal, after admission settles", async () => {
  const refusal = new admission.TurnAdmissionRefusedError("insufficient workspace credits", {
    stopsAsBudgetLimit: true,
  });
  const held = deferred<number | undefined>();
  const failure = new Error("session read failed");
  const f = fixture({ admission: () => held.promise });
  let settled = false;
  void f.outcome.then(() => (settled = true));
  try {
    f.capabilityRead.resolve(f.settings);
    await flush();
    expect(f.calls).toContain("admission");
    f.session.reject(failure);
    await flush();
    // Nothing the claim started outlives it.
    expect(settled).toBe(false);
    held.reject(refusal);
    expect(await f.outcome).toEqual({ error: failure });
    expect(f.calls).not.toContain("serving_attempt");
  } finally {
    held.resolve(undefined);
    await f.cleanup();
  }
});

test("a claim failing after the reads join waits for the early admission", async () => {
  const held = deferred<number | undefined>();
  const failure = new Error("serving attempt failed");
  const f = fixture({ admission: () => held.promise, servingFailure: failure });
  let settled = false;
  void f.outcome.then(() => (settled = true));
  try {
    f.capabilityRead.resolve(f.settings);
    f.session.resolve({ id: "session", metadata: {} });
    await flush();
    expect(f.calls).toContain("admission");
    expect(f.calls).not.toContain("serving_attempt");
    expect(settled).toBe(false);
    held.resolve(undefined);
    expect(await f.outcome).toEqual({ error: failure });
    expect(f.admissionCalls()).toBe(1);
  } finally {
    held.resolve(undefined);
    await f.cleanup();
  }
});

test("a failed claim waits for the provider inputs read ahead", async () => {
  const inputs = deferred();
  const failure = new Error("session read failed");
  const f = fixture({ providerInputs: inputs.promise });
  let settled = false;
  void f.outcome.then(() => (settled = true));
  try {
    f.session.reject(failure);
    f.capabilityRead.resolve(f.settings);
    await flush();
    expect(f.calls).toContain("provider_inputs");
    expect(settled).toBe(false);
    inputs.resolve({ marker: "provider inputs" });
    expect(await f.outcome).toEqual({ error: failure });
  } finally {
    inputs.resolve({});
    await f.cleanup();
  }
});

test("a stop during the early admission ends the claim without waiting for it", async () => {
  const held = deferred<number | undefined>();
  const stop = new AbortController();
  const f = fixture({ admission: () => held.promise, cancellationSignal: stop.signal });
  try {
    f.capabilityRead.resolve(f.settings);
    f.session.resolve({ id: "session", metadata: {} });
    await flush();
    expect(f.calls).toContain("admission");
    stop.abort(new Error("user stopped the turn"));
    const outcome = (await f.outcome) as { error: unknown };
    expect(outcome.error).toBeInstanceOf(TurnOperationCancelledError);
    // Raised at the usual admission place, with no second admission.
    expect(f.calls).toContain("serving_attempt");
    expect(f.admissionCalls()).toBe(1);
  } finally {
    held.resolve(undefined);
    await f.cleanup();
  }
});

test("a missing trigger starts no admission", async () => {
  const f = fixture({ trigger: false });
  try {
    f.capabilityRead.resolve(f.settings);
    f.session.resolve({ id: "session", metadata: {} });
    const outcome = await f.outcome;
    expect((outcome as { error: Error }).error.message).toContain("Trigger event not found");
    expect(f.admissionCalls()).toBe(0);
  } finally {
    await f.cleanup();
  }
});

test("a turn without a frozen policy admits at its usual place", async () => {
  const stop = new Error("stopped after admission");
  const f = fixture({ frozenPolicy: false, admission: async () => Promise.reject(stop) });
  try {
    f.capabilityRead.resolve(f.settings);
    await flush();
    expect(f.calls).not.toContain("admission");
    f.session.resolve({ id: "session", metadata: {} });
    expect(await f.outcome).toEqual({ error: stop });
    expect(f.admissionCalls()).toBe(1);
    expect(f.calls.indexOf("admission")).toBeGreaterThan(f.calls.indexOf("serving_attempt"));
  } finally {
    await f.cleanup();
  }
});

test("with failover on, a serving revision is admitted once at the usual place", async () => {
  const stop = new Error("stopped after admission");
  const f = fixture({
    failover: true,
    servingRevision: true,
    admission: async () => Promise.reject(stop),
  });
  try {
    f.capabilityRead.resolve(f.settings);
    await flush();
    expect(f.calls).not.toContain("admission");
    f.session.resolve({ id: "session", metadata: {} });
    expect(await f.outcome).toEqual({ error: stop });
    expect(f.admissionCalls()).toBe(1);
    expect(f.admissionArgs[0]![9]).toBe("served-model");
  } finally {
    await f.cleanup();
  }
});

test("provider inputs are read alongside the capability settings and handed to the overlay", async () => {
  const f = fixture({ admission: async () => Promise.reject(new Error("stop")) });
  try {
    await flush();
    expect(f.calls).toContain("provider_inputs");
    expect(f.calls).not.toContain("provider_settings");
    f.capabilityRead.resolve(f.settings);
    await flush();
    expect(f.providerCalls).toHaveLength(1);
    expect(f.providerCalls[0]!.preparedInputs).toBe(f.providerInputs);
  } finally {
    await f.cleanup();
  }
});
