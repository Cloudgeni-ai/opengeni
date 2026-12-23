import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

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
  "  const contextSelectionRead = startedEarly(",
  "  const agentHumanInputEnabled =",
);
const startedEarly = /^function startedEarly<T>[\s\S]*?^\}$/mu.exec(governance.source)?.[0];
if (!startedEarly) throw new Error("Missing startedEarly");

function governanceStage(ports: Record<string, (...args: unknown[]) => unknown>) {
  return new Function(
    "ports",
    `const { resolveCompanyBrainContextSelection, settingsWithWorkspaceSandboxImage,
      resolveRigProviderImageForRun, measureTurnStartupPhase, settingsWithSessionMcpServersForRun,
      loadTurnSearchRecords, listSessionSystemUpdatesForTurn,
      readPersonalInstructionsForPrompt } = ports;
    ${transpiler.transformSync(startedEarly!)}
    const db = {}, observability = {}, governanceClaims = {}, rigVersion = null;
    const capabilitySettings = {}, workspace = { settings: {} };
    const deps = { privateSubject: "user:person" };
    const input = { workspaceId: "workspace", sessionId: "session", attemptId: "attempt" };
    const turn = { id: "turn", sandboxBackend: "none", initiatingHumanSubjectId: "user:person" };
    const turnExecutionPolicy = { providerId: "azure", productModelId: "m", reasoningEffort: "low" };
    const baseRunSettingsFor = (settings) => ({ ...settings, base: true });
    ${transpiler.transformSync(governance.block)}
    return { contextSelectionRead, providerImageSelectionRead, runSettingsRead,
      searchRecordsRead, systemUpdatesRead, personalInstructionsRead };`,
  )(ports) as Record<string, Promise<unknown>>;
}

test("runtime preparation starts its independent reads together", async () => {
  const names = [
    "resolveCompanyBrainContextSelection",
    "resolveRigProviderImageForRun",
    "loadTurnSearchRecords",
    "listSessionSystemUpdatesForTurn",
    "readPersonalInstructionsForPrompt",
  ];
  const reads = names.map(() => deferred());
  const mcp = deferred();
  const calls: string[] = [];
  const ports: Record<string, (...args: unknown[]) => unknown> = {
    settingsWithWorkspaceSandboxImage: (settings) => settings,
    measureTurnStartupPhase: (_observability, _labels, run) => (run as () => unknown)(),
    settingsWithSessionMcpServersForRun: (...args) => {
      calls.push("settingsWithSessionMcpServersForRun");
      expect(args[4]).toEqual({ image: "selected", base: true });
      return mcp.promise;
    },
  };
  for (const [i, name] of names.entries())
    ports[name] = () => {
      calls.push(name);
      return reads[i]!.promise;
    };
  const started = governanceStage(ports);
  // Every read is in flight before any of them answers.
  expect(calls).toEqual(names);
  reads[1]!.resolve({ settings: { image: "selected" } });
  await flush();
  // Session MCP settings only wait for the provider image they build on.
  expect(calls.at(-1)).toBe("settingsWithSessionMcpServersForRun");
  for (const [i, read] of reads.entries()) if (i !== 1) read.resolve(names[i]);
  mcp.resolve("settings");
  expect(await started.contextSelectionRead).toBe(names[0]);
  expect(await started.runSettingsRead).toBe("settings");
  expect(await started.searchRecordsRead).toBe(names[2]);
  expect(await started.systemUpdatesRead).toBe(names[3]);
  expect(await started.personalInstructionsRead).toBe(names[4]);
});

test("an early read that fails before it is joined is not an unhandled rejection", async () => {
  const failure = new Error("search records failed");
  const ports: Record<string, (...args: unknown[]) => unknown> = {
    settingsWithWorkspaceSandboxImage: (settings) => settings,
    measureTurnStartupPhase: (_o, _l, run) => (run as () => unknown)(),
    settingsWithSessionMcpServersForRun: async () => "settings",
    resolveCompanyBrainContextSelection: async () => "selection",
    resolveRigProviderImageForRun: async () => ({ settings: {} }),
    loadTurnSearchRecords: async () => {
      throw failure;
    },
    listSessionSystemUpdatesForTurn: async () => [],
    readPersonalInstructionsForPrompt: async () => null,
  };
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  try {
    const started = governanceStage(ports);
    await flush();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(unhandled).toEqual([]);
    // The failure still surfaces where the read is joined.
    await expect(started.searchRecordsRead).rejects.toBe(failure);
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
  // Company-brain selection reads the snapshots the turn froze first.
  expect(governance.source.indexOf("getOrCreateWorkspaceInstructionPolicySnapshot(")).toBeLessThan(
    governance.source.indexOf("resolveCompanyBrainContextSelection(db"),
  );
});

const history = slice(
  "stream-attempt/model-input.ts",
  "    const workspaceRecoveryNoteRead = getSandboxRecoveryDiscontinuity(",
  "    const prepared = await turnInput(",
);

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
    const db = {}, observability = { warn: ports.warn };
    const input = { accountId: "account", workspaceId: "workspace", sessionId: "session" };
    const activeSandboxBackend = backend, groupBoxBackend = "none";
    const turn = { source: "user" };
    return (async () => {
      ${transpiler.transformSync(history.block)}
      return {
        workspaceRecoveryNote,
        workspaceSaveNote,
        sandboxStopNote,
        ...(sandboxSizeNote ? { sandboxSizeNote } : {}),
      };
    })();`,
  )(ports, backend) as Promise<Record<string, unknown>>;
}

const historyReaders = [
  "getSandboxRecoveryDiscontinuity",
  "readSandboxReducedSave",
  "readUnseenSandboxStop",
];
const notes = {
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
