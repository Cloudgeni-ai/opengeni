import { expect, test, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import { parseSync } from "oxc-parser";
import * as core from "@opengeni/core";
import * as config from "@opengeni/config";
import * as dbPorts from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import { measureTurnStartupPhase } from "../src/observability-metrics/turn-startup";
import { claimTurnAttempt, type ClaimTurnDeps } from "../src/activities/agent-turn/claim";
import * as admission from "../src/activities/agent-turn/admission";
import * as servingClaim from "../src/activities/agent-turn/subscription-serving-claim";
import { createTurnContext } from "../src/activities/agent-turn/turn-context";
import * as capabilities from "../src/activities/capabilities";

function productionReads() {
  const source = readFileSync(
    new URL("../src/activities/agent-turn/claim.ts", import.meta.url),
    "utf8",
  );
  const parsed = parseSync("claim.ts", source);
  expect(parsed.errors).toEqual([]);
  const exported = parsed.program.body.find(
    (node) =>
      node.type === "ExportNamedDeclaration" &&
      node.declaration?.type === "FunctionDeclaration" &&
      node.declaration.id?.name === "claimTurnAttempt",
  );
  if (
    exported?.type !== "ExportNamedDeclaration" ||
    exported.declaration?.type !== "FunctionDeclaration"
  )
    throw new Error("Missing claimTurnAttempt");
  const declarations = exported.declaration.body!.body.filter(
    (node) =>
      node.type === "VariableDeclaration" &&
      node.declarations.some((d) => {
        const ids = d.id.type === "ArrayPattern" ? d.id.elements : [d.id];
        return ids.some(
          (id) =>
            id?.type === "Identifier" &&
            [
              "session",
              "capabilitySettings",
              "installedApiIntegrations",
              "credentialSubjectId",
              "fileAuthoritySubjectId",
            ].includes(id.name),
        );
      }),
  );
  const first = declarations[0]!;
  const last = declarations.at(-1)!;
  const code = new Bun.Transpiler({ loader: "ts" }).transformSync(
    source.slice(first.start, last.end),
  );
  return new Function(
    "ports",
    "db",
    "input",
    "turn",
    "deploymentCatalogSettings",
    `return (async () => {
    const observability = {};
    const claimedPolicy = ports.claimedPolicy ?? { kind: "absent" };
    const {
      requireSession,
      settingsWithEnabledCapabilityMcpServers,
      credentialSubjectIdForTurnInitiator,
      measureTurnStartupPhase,
      afterReads,
      getSessionEvent,
      installOrReadTurnExecutionPolicyForAttempt,
      settingsWithModelProviderCredentials = async (_db, { settings }) => settings,
      getHumanInputResumeForEvent = async () => null,
      getInteractionInterventionResumeForEvent = async () => null,
      loadModelProviderExecutionInputs = async () => ({}),
      readCodexCapacityRecovery = () => ({}),
      environmentsEncryptionKeyBytes = () => null,
      settingsForAcceptedSubscriptionTurn = (settings) => settings,
      assertTurnExecutionPolicyMatchesConfigV1 = (_settings, policy) => ({ policy }),
      turnFunding = () => ({}),
      ensureRunAllowed = async () => undefined,
      waitForTurnOperation = (operation) => operation,
      cancellationSignal,
      entitlements,
      settings,
      withCurrentSandboxBackend = (_settings, value) => value,
    } = ports;
    ${code}
    await afterReads();
    return { session, capabilitySettings, installedApiIntegrations, credentialSubjectId, fileAuthoritySubjectId };
  })();`,
  ) as (...args: unknown[]) => Promise<Record<string, unknown>>;
}
function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<unknown>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}
function fixture(subject: string | null) {
  const reads = [deferred(), deferred()];
  const calls: { name: string; args: unknown[] }[] = [];
  const db = {};
  const input = { workspaceId: "workspace", sessionId: "session" };
  const turn = {
    sandboxBackend: "none",
    initiatingHumanSubjectId: "file-owner",
    personalConnectionDelegations: [{ connectionId: "delegated" }],
  };
  const settings = { marker: "fresh deployment catalog" };
  const integrations = [{ marker: "resolved API" }];
  let continuations = 0;
  const ports = {
    measureTurnStartupPhase,
    credentialSubjectIdForTurnInitiator: () => subject,
    requireSession: (...args: unknown[]) => {
      calls.push({ name: "session", args });
      return reads[0]!.promise;
    },
    settingsWithEnabledCapabilityMcpServers: (...args: unknown[]) => {
      calls.push({ name: "capabilities", args });
      return reads[1]!.promise.then((value) => {
        (
          args[3] as { onResolvedApiIntegrations: (value: unknown[]) => void }
        ).onResolvedApiIntegrations(integrations);
        return value;
      });
    },
    afterReads: () => {
      continuations++;
    },
    getSessionEvent: async () => null,
  };
  const running = productionReads()(ports, db, input, turn, settings);
  void running.catch(() => undefined);
  return {
    reads,
    calls,
    db,
    input,
    turn,
    settings,
    integrations,
    running,
    continuations: () => continuations,
  };
}

for (const subject of ["human", null]) {
  for (const first of [0, 1]) {
    test(`both fresh reads start held; subject=${subject}, completion=${first}`, async () => {
      const f = fixture(subject);
      try {
        expect(f.calls.map(({ name }) => name)).toEqual(["session", "capabilities"]);
        expect(f.calls[0]!.args).toEqual([f.db, f.input.workspaceId, f.input.sessionId]);
        expect(f.calls[1]!.args.slice(0, 3)).toEqual([f.db, f.input.workspaceId, f.settings]);
        expect(f.calls[1]!.args[3]).toMatchObject(
          subject
            ? { subjectId: subject }
            : { personalConnectionDelegations: f.turn.personalConnectionDelegations },
        );
        expect(
          Object.hasOwn(
            f.calls[1]!.args[3] as object,
            subject ? "personalConnectionDelegations" : "subjectId",
          ),
        ).toBe(false);
        f.reads[first]!.resolve(`value-${first}`);
        await Promise.resolve();
        await Promise.resolve();
        expect(f.continuations()).toBe(0);
        f.reads[1 - first]!.resolve(`value-${1 - first}`);
        expect(await f.running).toEqual({
          session: "value-0",
          capabilitySettings: "value-1",
          installedApiIntegrations: f.integrations,
          credentialSubjectId: subject,
          fileAuthoritySubjectId: "file-owner",
        });
        expect(f.continuations()).toBe(1);
      } finally {
        for (const r of f.reads) r.resolve("cleanup");
        await f.running.catch(() => undefined);
      }
    });
  }
}

for (const failed of [0, 1]) {
  test(`read ${failed} rejection prevents later credential/policy continuation, including late sibling`, async () => {
    const f = fixture("human");
    const failure = new Error("scoped read failed");
    try {
      expect(f.calls).toHaveLength(2);
      f.reads[failed]!.reject(failure);
      expect(f.continuations()).toBe(0);
      f.reads[1 - failed]!.resolve("late");
      await expect(f.running).rejects.toBe(failure);
      await Promise.resolve();
      await Promise.resolve();
      expect(f.continuations()).toBe(0);
    } finally {
      for (const r of f.reads) r.resolve("cleanup");
      await f.running.catch(() => undefined);
    }
  });
}

test("actual unclaimed activity exits before either post-claim read", async () => {
  const settings = testSettings({ sandboxBackend: "none" });
  const catalog = spyOn(core, "resolveCatalogSettings").mockResolvedValue({ settings } as Awaited<
    ReturnType<typeof core.resolveCatalogSettings>
  >);
  const claim = spyOn(dbPorts, "claimSessionWorkForAttempt").mockResolvedValue({
    action: "unclaimed",
    reason: "no_work",
  } as Awaited<ReturnType<typeof dbPorts.claimSessionWorkForAttempt>>);
  const read = spyOn(dbPorts, "requireSession").mockImplementation(async () => {
    throw new Error("unclaimed read");
  });
  const capabilityRead = spyOn(
    capabilities,
    "settingsWithEnabledCapabilityMcpServers",
  ).mockImplementation(async () => {
    throw new Error("unclaimed capability read");
  });
  try {
    const result = await claimTurnAttempt({
      ...createTurnContext({ settings, cancellationRequestedAt: null }),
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
    } as ClaimTurnDeps);
    expect(result).toMatchObject({ exit: { status: "unclaimed", reason: "no_work" } });
    expect(read).not.toHaveBeenCalled();
    expect(capabilityRead).not.toHaveBeenCalled();
  } finally {
    catalog.mockRestore();
    claim.mockRestore();
    read.mockRestore();
    capabilityRead.mockRestore();
  }
});

function actualClaimFixture() {
  const settings = testSettings({ sandboxBackend: "none" });
  const context = createTurnContext({ settings, cancellationRequestedAt: null });
  const claimRead = deferred();
  const reads = [deferred(), deferred()];
  const calls: string[] = [];
  const stop = new Error("stopped at first credential gate");
  const turn = {
    id: "turn",
    executionGeneration: 1,
    sandboxBackend: "none",
    initiator: { kind: "service", subjectId: "internal" },
    personalConnectionDelegations: [],
    metadata: {},
  };
  const spies = [
    spyOn(core, "resolveCatalogSettings").mockResolvedValue({ settings } as Awaited<
      ReturnType<typeof core.resolveCatalogSettings>
    >),
    spyOn(dbPorts, "claimSessionWorkForAttempt").mockImplementation(
      async () =>
        (await claimRead.promise) as Awaited<ReturnType<typeof dbPorts.claimSessionWorkForAttempt>>,
    ),
    spyOn(dbPorts, "requireSession").mockImplementation(async () => {
      expect(context.attempt.turnId).toBe(turn.id);
      calls.push("session");
      return (await reads[0]!.promise) as Awaited<ReturnType<typeof dbPorts.requireSession>>;
    }),
    spyOn(dbPorts, "getSessionEvent").mockResolvedValue(null),
    spyOn(capabilities, "settingsWithEnabledCapabilityMcpServers").mockImplementation(async () => {
      expect(context.attempt.turnId).toBe(turn.id);
      calls.push("capabilities");
      return (await reads[1]!.promise) as typeof settings;
    }),
    spyOn(core, "settingsWithModelProviderCredentials").mockImplementation(async () => {
      calls.push("credential_gate");
      throw stop;
    }),
  ];
  const running = claimTurnAttempt({
    ...context,
    leases: { codex: { holderId: null } },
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
  } as ClaimTurnDeps);
  void running.catch(() => undefined);
  return {
    calls,
    reads,
    claimRead,
    running,
    turn,
    settings,
    stop,
    async cleanup() {
      claimRead.resolve({ action: "claimed", turn });
      reads[0]!.resolve({});
      reads[1]!.resolve(settings);
      await running.catch(() => undefined);
      for (const spy of spies) spy.mockRestore();
    },
  };
}
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

for (const first of [0, 1]) {
  test(`full claim holds ownership first, starts the credential gate on capabilities, joins both reads; completion=${first}`, async () => {
    const f = actualClaimFixture();
    let settled = false;
    void f.running.then(
      () => (settled = true),
      () => (settled = true),
    );
    try {
      await flush();
      expect(f.calls).toEqual([]);
      f.claimRead.resolve({ action: "claimed", turn: f.turn });
      await flush();
      expect(f.calls).toEqual(["session", "capabilities"]);
      f.reads[first]!.resolve(first ? f.settings : {});
      await flush();
      // Provider credentials need only the capability settings.
      expect(f.calls.includes("credential_gate")).toBe(first === 1);
      // The claim still waits for the session read before it fails.
      expect(settled).toBe(false);
      f.reads[1 - first]!.resolve(first ? {} : f.settings);
      await expect(f.running).rejects.toBe(f.stop);
      expect(f.calls).toEqual(["session", "capabilities", "credential_gate"]);
    } finally {
      await f.cleanup();
    }
  });
}

for (const failed of [0, 1]) {
  test(`full claim propagates read ${failed} failure with no late credential continuation`, async () => {
    const f = actualClaimFixture();
    const failure = new Error("fresh read failed");
    try {
      f.claimRead.resolve({ action: "claimed", turn: f.turn });
      await flush();
      expect(f.calls).toEqual(["session", "capabilities"]);
      f.reads[failed]!.reject(failure);
      f.reads[1 - failed]!.resolve(failed ? {} : f.settings);
      await expect(f.running).rejects.toBe(failure);
      await flush();
      expect(f.calls).not.toContain("credential_gate");
    } finally {
      await f.cleanup();
    }
  });
}

test("accepted-policy fence and trigger overlap both reads; every scope joins on failure", async () => {
  const reads = Array.from({ length: 4 }, deferred);
  const calls: string[] = [];
  const policy = { marker: "immutable accepted policy" };
  const turn = {
    id: "turn",
    executionGeneration: 4,
    triggerEventId: "trigger",
    sandboxBackend: "none",
  };
  const input = {
    accountId: "account",
    workspaceId: "workspace",
    sessionId: "session",
    attemptId: "attempt",
  };
  const db = {};
  let continued = false;
  let settled = false;
  const ports = {
    measureTurnStartupPhase,
    claimedPolicy: { kind: "valid", policy },
    credentialSubjectIdForTurnInitiator: () => "human",
    requireSession: () => {
      calls.push("session");
      return reads[0]!.promise;
    },
    settingsWithEnabledCapabilityMcpServers: () => {
      calls.push("capabilities");
      return reads[1]!.promise;
    },
    installOrReadTurnExecutionPolicyForAttempt: (actualDb: unknown, actual: unknown) => {
      expect(actualDb).toBe(db);
      expect(actual).toEqual({
        ...input,
        turnId: turn.id,
        executionGeneration: 4,
        policyForAbsent: policy,
      });
      calls.push("policy");
      return reads[2]!.promise;
    },
    getSessionEvent: (actualDb: unknown, workspaceId: string, eventId: string) => {
      expect([actualDb, workspaceId, eventId]).toEqual([db, input.workspaceId, "trigger"]);
      calls.push("trigger");
      return reads[3]!.promise;
    },
    afterReads: () => {
      continued = true;
    },
  };
  const failure = new Error("capability read failed");
  const running = productionReads()(ports, db, input, turn, {}).catch((error) => {
    settled = true;
    return error;
  });
  try {
    expect(calls).toEqual(["session", "capabilities", "policy", "trigger"]);
    reads[0]!.resolve({});
    reads[1]!.reject(failure);
    reads[3]!.resolve({});
    await flush();
    expect(settled).toBe(false);
    reads[2]!.resolve({ accepted: true, policy });
    expect(await running).toBe(failure);
    expect(continued).toBe(false);
  } finally {
    for (const read of reads) read.resolve({});
    await running;
  }
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("injected round-trip delays: provider credentials overlap the session read", async () => {
  // One round trip each. Joined first, the provider read added its own delay
  // after the slower session read (150 + 100 ms); started on the capability
  // settings, it finishes inside it (max(150, 50 + 100) ms).
  const events: string[] = [];
  const ports = {
    measureTurnStartupPhase,
    credentialSubjectIdForTurnInitiator: () => "human",
    requireSession: async () => {
      await sleep(150);
      events.push("session_done");
      return { id: "session" };
    },
    settingsWithEnabledCapabilityMcpServers: async () => {
      await sleep(50);
      return { marker: "capabilities", codexSubscriptionEnabled: false };
    },
    settingsWithModelProviderCredentials: async (_db: unknown, input: { settings: object }) => {
      events.push("provider_start");
      await sleep(100);
      return { ...input.settings, marker: "provider" };
    },
    getSessionEvent: async () => ({ id: "trigger", type: "user.message", payload: {} }),
    afterReads: () => undefined,
  };
  const result = await productionReads()(
    ports,
    {},
    { workspaceId: "w", sessionId: "s" },
    {
      sandboxBackend: "none",
      triggerEventId: "trigger",
    },
    {},
  );
  expect(result.capabilitySettings).toEqual({
    marker: "provider",
    codexSubscriptionEnabled: false,
  });
  // The ordering proves the overlap without a wall-clock bound.
  expect(events.indexOf("provider_start")).toBeLessThan(events.indexOf("session_done"));
});

test("resume reads start on the trigger; their failure waits for its original position", async () => {
  const session = deferred();
  const calls: string[] = [];
  const failure = new Error("resume read failed");
  const ports = {
    measureTurnStartupPhase,
    credentialSubjectIdForTurnInitiator: () => "human",
    requireSession: () => session.promise,
    settingsWithEnabledCapabilityMcpServers: async () => ({}),
    getSessionEvent: async () => ({
      id: "trigger",
      type: "user.humanInputResponse",
      payload: { requestId: "request" },
    }),
    getHumanInputResumeForEvent: async () => {
      calls.push("human_input_resume");
      throw failure;
    },
    getInteractionInterventionResumeForEvent: async () => {
      calls.push("intervention_resume");
      return null;
    },
    afterReads: () => undefined,
  };
  const running = productionReads()(
    ports,
    {},
    { workspaceId: "w", sessionId: "s" },
    {
      sandboxBackend: "none",
      triggerEventId: "trigger",
    },
    {},
  );
  await flush();
  expect(calls).toEqual(["human_input_resume"]);
  session.resolve({ id: "session" });
  // The joined reads succeed; the claim raises the resume failure only after
  // its policy, serving-attempt and trigger checks, where it always did.
  expect(await running).toMatchObject({ session: { id: "session" } });
});

// The full claim, read failures aside: a failed resume read is raised after the
// serving-attempt claim, so that claim's own failure still wins.
for (const serving of ["throws", "none"] as const) {
  test(`full claim raises a failed resume read after the serving-attempt claim; serving ${serving}`, async () => {
    const settings = testSettings({ sandboxBackend: "none" });
    const context = createTurnContext({ settings, cancellationRequestedAt: null });
    const calls: string[] = [];
    const resumeFailure = new Error("resume read failed");
    const servingFailure = new Error("serving attempt failed");
    const policy = { productModelId: "model", providerId: "provider" };
    const verified = {
      policy,
      model: { label: "Model", providerLabel: "Provider", cost: "credits" },
      provider: { kind: "api" },
    };
    const turn = {
      id: "turn",
      executionGeneration: 1,
      triggerEventId: "trigger",
      sandboxBackend: "none",
      source: "user",
      initiator: { kind: "service", subjectId: "internal" },
      initiatorContext: { credentialRestriction: "developer_setup" },
      personalConnectionDelegations: [],
      metadata: {},
    };
    const spies = [
      spyOn(core, "resolveCatalogSettings").mockResolvedValue({ settings } as Awaited<
        ReturnType<typeof core.resolveCatalogSettings>
      >),
      spyOn(dbPorts, "claimSessionWorkForAttempt").mockResolvedValue({
        action: "claimed",
        turn,
      } as unknown as Awaited<ReturnType<typeof dbPorts.claimSessionWorkForAttempt>>),
      spyOn(dbPorts, "requireSession").mockResolvedValue({
        id: "session",
        metadata: {},
      } as unknown as Awaited<ReturnType<typeof dbPorts.requireSession>>),
      spyOn(capabilities, "settingsWithEnabledCapabilityMcpServers").mockResolvedValue(settings),
      spyOn(core, "settingsWithModelProviderCredentials").mockResolvedValue(settings),
      spyOn(dbPorts, "getSessionEvent").mockResolvedValue({
        id: "trigger",
        type: "user.humanInputResponse",
        payload: { requestId: "request" },
      } as unknown as Awaited<ReturnType<typeof dbPorts.getSessionEvent>>),
      spyOn(dbPorts, "getHumanInputResumeForEvent").mockImplementation(async () => {
        calls.push("resume_read");
        throw resumeFailure;
      }),
      spyOn(dbPorts, "installOrReadTurnExecutionPolicyForAttempt").mockResolvedValue({
        accepted: true,
        policy,
      } as unknown as Awaited<
        ReturnType<typeof dbPorts.installOrReadTurnExecutionPolicyForAttempt>
      >),
      spyOn(config, "resolveTurnExecutionPolicyV1").mockReturnValue(
        policy as unknown as ReturnType<typeof config.resolveTurnExecutionPolicyV1>,
      ),
      spyOn(config, "settingsForAcceptedSubscriptionTurn").mockImplementation((current) => current),
      spyOn(config, "assertTurnExecutionPolicyMatchesConfigV1").mockReturnValue(
        verified as unknown as ReturnType<typeof config.assertTurnExecutionPolicyMatchesConfigV1>,
      ),
      spyOn(core, "sessionNeedsPortableModelSwitch").mockReturnValue(false),
      spyOn(servingClaim, "claimServingAttempt").mockImplementation(async () => {
        calls.push("serving_attempt");
        if (serving === "throws") throw servingFailure;
        return null;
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
    ];
    try {
      const error = await claimTurnAttempt({
        ...context,
        leases: { codex: { holderId: null } },
        runtime: { configure: () => calls.push("configure") },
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
      } as unknown as ClaimTurnDeps).catch((caught: unknown) => caught);
      expect(error).toBe(serving === "throws" ? servingFailure : resumeFailure);
      expect(calls).toEqual(
        serving === "throws"
          ? ["resume_read", "serving_attempt"]
          : ["resume_read", "serving_attempt", "configure"],
      );
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
}

test("provider credential failure keeps its precedence after the four joined reads", async () => {
  const sessionFailure = new Error("session read failed");
  const providerFailure = new Error("provider read failed");
  const base = {
    measureTurnStartupPhase,
    credentialSubjectIdForTurnInitiator: () => "human",
    settingsWithEnabledCapabilityMcpServers: async () => ({}),
    settingsWithModelProviderCredentials: async () => {
      throw providerFailure;
    },
    getSessionEvent: async () => null,
    afterReads: () => undefined,
  };
  const run = (ports: object) =>
    productionReads()(
      ports,
      {},
      { workspaceId: "w", sessionId: "s" },
      {
        sandboxBackend: "none",
        triggerEventId: "trigger",
      },
      {},
    ).catch((error: unknown) => error);
  expect(
    await run({
      ...base,
      requireSession: async () => {
        await sleep(20);
        throw sessionFailure;
      },
    }),
  ).toBe(sessionFailure);
  expect(await run({ ...base, requireSession: async () => ({}) })).toBe(providerFailure);
});
