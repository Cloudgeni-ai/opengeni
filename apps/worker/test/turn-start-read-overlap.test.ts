import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { EarlyRead, settledInOrder } from "../src/activities/agent-turn/early-reads";

// Execute the production start blocks with held I/O, not a second concurrency
// implementation; the placement checks pin where each read is joined.
const transpiler = new Bun.Transpiler({ loader: "ts" });

function slice(file: string, from: string, to: string) {
  const source = readFileSync(
    new URL(`../src/activities/agent-turn/${file}`, import.meta.url),
    "utf8",
  );
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`Missing start block in ${file}`);
  return { source, block: source.slice(start, end) };
}

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const governance = slice(
  "governance-model.ts",
  "  const personalResourcesResolved = startedEarly(",
  "  const agentHumanInputEnabled =",
);
const startedEarly = /^function startedEarly<T>[\s\S]*?^\}$/mu.exec(governance.source)?.[0];
if (!startedEarly) throw new Error("Missing startedEarly");

const governancePorts = [
  "resolveSessionAttemptPersonalResources",
  "loadTurnSearchRecords",
  "listSessionSystemUpdatesForTurn",
  "readPersonalInstructionsForPrompt",
  "materializeRigVersionForAttempt",
  "getWorkspace",
  "getOrCreateCompanyProfileSnapshot",
  "getOrCreateWorkspaceInstructionPolicySnapshot",
  "getOrCreateOrganizationInstructionPolicySnapshot",
  "getOrCreatePreferenceRegistrySnapshot",
  "getWorkspaceModelPolicy",
  "getOrganizationModelDefaults",
  "resolveCompanyBrainContextSelection",
  "resolveRigProviderImageForRun",
  "settingsWithSessionMcpServersForRun",
] as const;
type GovernancePort = (typeof governancePorts)[number];

/** The production block with every read held until the test answers it. */
function governanceStage(session: { rigId?: string; rigVersionId?: string } = {}) {
  const calls: GovernancePort[] = [];
  const args: Partial<Record<GovernancePort, unknown[]>> = {};
  const held = Object.fromEntries(governancePorts.map((name) => [name, deferred()])) as Record<
    GovernancePort,
    ReturnType<typeof deferred>
  >;
  const ports = Object.fromEntries(
    governancePorts.map((name) => [
      name,
      (...given: unknown[]) => {
        calls.push(name);
        args[name] = given;
        return held[name].promise;
      },
    ]),
  );
  const run = new Function(
    "ports",
    "session",
    `const { ${governancePorts.join(", ")}, settledInOrder } = ports;
    const measureTurnStartupPhase = (_observability, _labels, run) => run();
    const settingsWithWorkspaceSandboxImage = (settings) => settings;
    const preferenceSnapshotForTurn = (_turn, read) => read();
    ${transpiler.transformSync(startedEarly!)}
    const db = {}, observability = {}, capabilitySettings = {};
    const fileAuthoritySubjectId = "user:person";
    const deps = { privateSubject: "user:person" };
    const input = { accountId: "account", workspaceId: "workspace", sessionId: "session",
      attemptId: "attempt" };
    const turn = { id: "turn", sandboxBackend: "none", initiatingHumanSubjectId: "user:person" };
    const turnExecutionPolicy = { providerId: "azure", productModelId: "m", reasoningEffort: "low" };
    const workspaceRefs = {};
    return (async () => {
      ${transpiler.transformSync(governance.block)}
      return { workspace, rigVersion, contextSelectionRead, providerImageSelectionRead,
        runSettingsRead, searchRecordsRead, systemUpdatesRead, personalInstructionsRead };
    })();`,
  )({ ...ports, settledInOrder }, session) as Promise<Record<string, unknown>>;
  void run.catch(() => undefined);
  const answer = (names: readonly GovernancePort[]) => {
    for (const name of names) held[name].resolve(answers[name] ?? name);
  };
  return { calls, args, held, run, answer };
}
const answers: Partial<Record<GovernancePort, unknown>> = {
  getWorkspace: { settings: {} },
  materializeRigVersionForAttempt: { status: "accepted", version: "rig" },
  resolveRigProviderImageForRun: { settings: { image: "selected" } },
};
const firstGroup = governancePorts.slice(0, 12).filter((name) => !name.includes("RigVersion"));
const secondGroup = [
  "resolveCompanyBrainContextSelection",
  "resolveRigProviderImageForRun",
] as const;

test("runtime preparation starts its independent reads together", async () => {
  const stage = governanceStage();
  // Every read is in flight before any of them answers.
  expect(stage.calls).toEqual(firstGroup);
  // The three joined later hold nothing back.
  const joinedLater = [
    "loadTurnSearchRecords",
    "listSessionSystemUpdatesForTurn",
    "readPersonalInstructionsForPrompt",
  ];
  stage.answer(firstGroup.filter((name) => !joinedLater.includes(name)));
  await flush();
  expect(stage.calls.slice(firstGroup.length)).toEqual([...secondGroup]);
  stage.answer(["resolveRigProviderImageForRun"]);
  await flush();
  // Session MCP settings only wait for the provider image they build on.
  expect(stage.calls.at(-1)).toBe("settingsWithSessionMcpServersForRun");
  expect(stage.args.settingsWithSessionMcpServersForRun![4]).toEqual({
    image: "selected",
    openaiModel: "m",
    openaiReasoningEffort: "low",
    sandboxBackend: "none",
  });
  stage.answer(governancePorts);
  const started = await stage.run;
  expect(await started.contextSelectionRead).toBe("resolveCompanyBrainContextSelection");
  expect(await started.runSettingsRead).toBe("settingsWithSessionMcpServersForRun");
  expect(await started.searchRecordsRead).toBe("loadTurnSearchRecords");
  expect(await started.systemUpdatesRead).toBe("listSessionSystemUpdatesForTurn");
  expect(await started.personalInstructionsRead).toBe("readPersonalInstructionsForPrompt");
});

test("company-brain selection waits for every snapshot the turn freezes", async () => {
  for (const snapshot of firstGroup.filter((name) => name.endsWith("Snapshot"))) {
    const stage = governanceStage();
    stage.answer(firstGroup.filter((name) => name !== snapshot));
    await flush();
    expect(stage.calls).not.toContain("resolveCompanyBrainContextSelection");
    stage.answer([snapshot]);
    await flush();
    expect(stage.calls).toContain("resolveCompanyBrainContextSelection");
  }
});

test("a rig is read only once the personal-resource fence has passed, and its refusal is the one reported", async () => {
  const rig = { rigId: "rig", rigVersionId: "version" };
  const passed = governanceStage(rig);
  passed.answer(firstGroup.filter((name) => name !== "resolveSessionAttemptPersonalResources"));
  await flush();
  expect(passed.calls).not.toContain("materializeRigVersionForAttempt");
  passed.answer(["resolveSessionAttemptPersonalResources"]);
  await flush();
  expect(passed.calls).toContain("materializeRigVersionForAttempt");

  const refusal = new Error("personal resource refused");
  const refused = governanceStage(rig);
  // Another read fails first; the refusal still comes out, once nothing runs any more.
  refused.held.getWorkspace.reject(new Error("workspace"));
  refused.held.resolveSessionAttemptPersonalResources.reject(refusal);
  let outcome: unknown = "running";
  void refused.run.catch((error: unknown) => (outcome = error));
  await flush();
  expect(outcome).toBe("running");
  refused.answer(firstGroup);
  await expect(refused.run).rejects.toBe(refusal);
  expect(refused.calls).not.toContain("materializeRigVersionForAttempt");
});

test("an early read that fails before it is joined is not an unhandled rejection", async () => {
  const failure = new Error("search records failed");
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  try {
    const stage = governanceStage();
    stage.held.loadTurnSearchRecords.reject(failure);
    stage.answer(governancePorts);
    await flush();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(unhandled).toEqual([]);
    // The failure still surfaces where the read is joined.
    await expect((await stage.run).searchRecordsRead).rejects.toBe(failure);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("runtime preparation joins each read where it was awaited before", () => {
  const order = [
    "await contextSelectionRead",
    "await personalInstructionsRead",
    "await providerImageSelectionRead",
    "await runSettingsRead",
    "await searchRecordsRead",
    "await systemUpdatesRead",
  ].map((join) => governance.source.indexOf(join));
  expect(order.every((index) => index > 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
});

const history = slice(
  "stream-attempt/model-input.ts",
  "    let reads = startModelInputReads(run);",
  "    const prepared = await turnInput(",
);

const startModelInputReads = /^function startModelInputReads[\s\S]*?^\}$/mu.exec(
  history.source,
)?.[0];
if (!startModelInputReads) throw new Error("Missing startModelInputReads");

function historyStage(
  ports: Record<string, (...args: unknown[]) => unknown>,
  backend: string = "modal",
) {
  return new Function(
    "ports",
    "backend",
    `const { getSandboxRecoveryDiscontinuity, readSandboxReducedSave, readUnseenSandboxStop,
      reducedWorkspaceSaveNote, unseenSandboxStopNote, safeErrorDiagnostic,
      claimSandboxSizeFallbackNote, STANDARD_SIZE_SANDBOX_NOTE, largeSandboxGroupId } = ports;
    const { EarlyRead, listSessionSystemUpdatesForTurn, loadActiveHistoryForTurn,
      getSandboxSessionEnvelope, readToolFailureHistory, deliverPendingSandboxRestoreNotice } = ports;
    ${transpiler.transformSync(startModelInputReads!)}
    const db = {}, observability = { warn: ports.warn };
    const input = { accountId: "account", workspaceId: "workspace", sessionId: "session" };
    const run = { deps: { input, db }, activeTurnId: "turn" };
    const activeSandboxBackend = backend, groupBoxBackend = "none";
    const turn = { source: "user" };
    return (async () => {
      ${transpiler.transformSync(history.block)}
      return {
        workspaceRecoveryNote,
        workspaceSaveNote,
        sandboxStopNote,
        ...(sandboxSizeNote ? { sandboxSizeNote } : {}),
        ...(ports.inspectReads ? { reads } : {}),
      };
    })();`,
  )(ports, backend) as Promise<Record<string, unknown>>;
}

const historyReaders = [
  "getSandboxRecoveryDiscontinuity",
  "readSandboxReducedSave",
  "readUnseenSandboxStop",
];
/** The stored rows of the input, and no restore notice waiting. */
const storedRows = {
  EarlyRead: EarlyRead as never,
  listSessionSystemUpdatesForTurn: async () => [],
  loadActiveHistoryForTurn: async () => [],
  getSandboxSessionEnvelope: async () => null,
  readToolFailureHistory: async () => [],
  deliverPendingSandboxRestoreNotice: async () => false,
};
const notes = {
  ...storedRows,
  reducedWorkspaceSaveNote: (save: unknown) => `save:${String(save)}`,
  unseenSandboxStopNote: (stop: unknown) => `stop:${String(stop)}`,
  safeErrorDiagnostic: () => ({}),
  warn: () => undefined,
  STANDARD_SIZE_SANDBOX_NOTE: "size:standard",
  claimSandboxSizeFallbackNote: async () => {
    throw new Error("a chat that did not ask for a large sandbox reads no box size");
  },
};

test("a chat that asked for a large sandbox is told once when its box is standard, never on a Connected Machine", async () => {
  const quiet = {
    getSandboxRecoveryDiscontinuity: async () => null,
    readSandboxReducedSave: async () => null,
    readUnseenSandboxStop: async () => null,
  };
  const sizeNote = async (claimed: unknown, backend = "compute") => {
    const reads: unknown[] = [];
    const result = await historyStage(
      {
        ...notes,
        ...quiet,
        largeSandboxGroupId: "group" as never,
        claimSandboxSizeFallbackNote: async (_db: unknown, ids: unknown) => {
          reads.push(ids);
          if (claimed instanceof Error) throw claimed;
          return claimed;
        },
      },
      backend,
    );
    return { note: result.sandboxSizeNote, reads };
  };
  const told = await sizeNote(true);
  expect(told.note).toBe("size:standard");
  expect(told.reads).toEqual([
    { accountId: "account", workspaceId: "workspace", sandboxGroupId: "group" },
  ]);
  // Already told for this box, a large box, or no warm box yet: nothing to tell.
  expect((await sizeNote(false)).note).toBeUndefined();
  // Optional: a failed read never fails the turn.
  expect((await sizeNote(new Error("read"))).note).toBeUndefined();
  // On a Connected Machine the managed box's size is beside the point.
  const machine = await sizeNote(true, "selfhosted");
  expect(machine.note).toBeUndefined();
  expect(machine.reads).toEqual([]);
  // A chat that did not ask reads nothing (the default port throws).
  expect((await historyStage({ ...notes, ...quiet })).sandboxSizeNote).toBeUndefined();
});

test("history preparation starts its optional recovery reads together", async () => {
  const reads = historyReaders.map(() => deferred());
  const calls: string[] = [];
  const running = historyStage({
    ...notes,
    ...Object.fromEntries(
      historyReaders.map((name, i) => [
        name,
        () => {
          calls.push(name);
          return reads[i]!.promise;
        },
      ]),
    ),
  });
  await flush();
  expect(calls).toEqual(historyReaders);
  reads[0]!.resolve("recovery");
  reads[1]!.resolve("reduced");
  reads[2]!.resolve("stopped");
  expect(await running).toEqual({
    workspaceRecoveryNote: "recovery",
    workspaceSaveNote: "save:reduced",
    sandboxStopNote: "stop:stopped",
  });
});

test("optional notice reads never fail the turn; the recovery read still does", async () => {
  const recoveryFailure = new Error("recovery");
  const quiet = await historyStage({
    ...notes,
    getSandboxRecoveryDiscontinuity: async () => null,
    readSandboxReducedSave: async () => {
      throw new Error("reduced");
    },
    readUnseenSandboxStop: async () => {
      throw new Error("stop");
    },
  });
  expect(quiet).toEqual({
    workspaceRecoveryNote: null,
    workspaceSaveNote: undefined,
    sandboxStopNote: undefined,
  });
  await expect(
    historyStage({
      ...notes,
      getSandboxRecoveryDiscontinuity: async () => {
        throw recoveryFailure;
      },
      readSandboxReducedSave: async () => null,
      readUnseenSandboxStop: async () => null,
    }),
  ).rejects.toBe(recoveryFailure);
  // Self-hosted machines are not stopped by Opengeni: no stop read.
  const calls: string[] = [];
  await historyStage(
    {
      ...notes,
      getSandboxRecoveryDiscontinuity: async () => null,
      readSandboxReducedSave: async () => null,
      readUnseenSandboxStop: async () => {
        calls.push("stop");
        return null;
      },
    },
    "selfhosted",
  );
  expect(calls).toEqual([]);
});

test("stored rows are read beside the restore notice, and again after one was delivered", async () => {
  const readers = [
    "getSandboxRecoveryDiscontinuity",
    "listSessionSystemUpdatesForTurn",
    "loadActiveHistoryForTurn",
    "getSandboxSessionEnvelope",
    "readToolFailureHistory",
  ];
  for (const delivered of [false, true]) {
    const notice = deferred<boolean>();
    let version = "before";
    const calls: string[] = [];
    const running = historyStage({
      ...notes,
      inspectReads: true as never,
      readSandboxReducedSave: async () => null,
      readUnseenSandboxStop: async () => null,
      ...Object.fromEntries(
        readers.map((name) => [
          name,
          async () => {
            calls.push(name);
            return `${name}:${version}`;
          },
        ]),
      ),
      deliverPendingSandboxRestoreNotice: () => notice.promise,
    });
    await flush();
    // Nothing waits for the notice.
    expect(calls).toEqual(readers);
    version = "after";
    notice.resolve(delivered);
    const result = await running;
    const seen = delivered ? "after" : "before";
    expect(calls).toEqual(delivered ? [...readers, ...readers] : readers);
    expect(result.workspaceRecoveryNote).toBe(`${readers[0]}:${seen}`);
    const reads = result.reads as Record<string, EarlyRead<unknown>>;
    expect(await reads.systemUpdates!.take()).toBe(`${readers[1]}:${seen}`);
    expect(await reads.history!.take()).toBe(`${readers[2]}:${seen}`);
    expect(await reads.sandboxEnvelope!.take()).toBe(`${readers[3]}:${seen}`);
    expect(await reads.toolFailures!.take()).toBe(`${readers[4]}:${seen}`);
  }
});

test("a restore notice that cannot be delivered never fails the turn", async () => {
  const quiet = await historyStage({
    ...notes,
    getSandboxRecoveryDiscontinuity: async () => null,
    readSandboxReducedSave: async () => null,
    readUnseenSandboxStop: async () => null,
    deliverPendingSandboxRestoreNotice: async () => {
      throw new Error("notice");
    },
  });
  expect(quiet.workspaceRecoveryNote).toBeNull();
});
