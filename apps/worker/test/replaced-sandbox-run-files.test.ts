import { afterEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as realDb from "@opengeni/db";
import * as realBackgroundCommands from "@opengeni/db/session-background-commands";
import * as realRuntime from "@opengeni/runtime";
import { resolveTurnExecutionPolicyV1 } from "@opengeni/config";
import type { GitCredentialsRequest, ResourceRef } from "@opengeni/contracts";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import { hostShellSession } from "../../../packages/runtime/test/isolated-git-home-fixture";
import {
  prepareRunCredentials,
  type PrepareRunCredentialsDeps,
} from "../src/activities/agent-turn/run-credentials";
import {
  createSandboxTurnRuntime,
  type SandboxTurnRuntimeDeps,
} from "../src/activities/agent-turn/sandbox-runtime";
import { createTurnContext } from "../src/activities/agent-turn/turn-context";

// A sandbox replaced in the middle of a turn comes back from an image of the
// whole machine, with the files it held when that image was taken. The turn
// writes its own files there before anything else runs, and renews them there.

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const WORKSPACE = "22222222-2222-4222-8222-2222222222e5";
const TURN = "44444444-4444-4444-8444-44444444e777";
const ATTEMPT = "44444444-4444-4444-8444-44444444e888";
const IMAGE_ATTEMPT = "44444444-4444-4444-8444-44444444e111";
const GROUP = "66666666-6666-4666-8666-6666666666e5";
const GIT_BINDING = "gitlab/app";
const OLD_BINDING = "gitlab/old";
const ATTACHED_BINDING = "gitlab/attached";
const IMAGE_VALUE = "value-from-the-image";

const gitlabRepo: Extract<ResourceRef, { kind: "repository" }> = {
  kind: "repository",
  uri: "https://gitlab.com/acme/app.git",
  ref: "main",
  provider: "gitlab",
  credentialBindingId: GIT_BINDING,
};
const attachedRepo: typeof gitlabRepo = {
  ...gitlabRepo,
  uri: "https://gitlab.com/acme/attached.git",
  credentialBindingId: ATTACHED_BINDING,
};
const turnRow = {
  id: TURN,
  executionGeneration: 1,
  personalConnectionDelegations: [],
  mcpAccountBindings: [],
  initiator: { kind: "subject", subjectId: "user:first", label: "First" },
  initiatorContext: {},
};

type Mutation = { operation: string; expectedEpoch: number; expectedInstanceId: string };
const mutations: Mutation[] = [];
/** Set to refuse admissions, as the database does once an attempt is over. */
const admission: { refusal: (() => Error) | null } = { refusal: null };

// mock.module is process-wide: only this file's workspace gets the fixtures.
const realResources = realDb.getSessionResourcesForAuthority;
const realTurn = realDb.getSessionTurnForAttempt;
const realProjection = realDb.getSessionAuthorityProjection;
const realRootId = realDb.getSessionRootId;
const realProvider = realDb.resolveWorkspaceCredentialProvider;
const realAdvance = realDb.advanceWorkspaceGeneration;
const realVerify = realDb.verifyWorkspaceMutationSettlement;
const realClientHook = realRuntime.runManagedCodemodeClientHook;
const realRunningCommand = realBackgroundCommands.sessionHasRunningBackgroundCommandOnBox;
const ownSessions = new WeakSet<object>();
mock.module("@opengeni/db/session-background-commands", () => ({
  ...realBackgroundCommands,
  sessionHasRunningBackgroundCommandOnBox: async (
    ...args: Parameters<typeof realRunningCommand>
  ) => (args[1].workspaceId === WORKSPACE ? false : await realRunningCommand(...args)),
}));
mock.module("@opengeni/db", () => ({
  ...realDb,
  resolveWorkspaceCredentialProvider: async (...args: Parameters<typeof realProvider>) =>
    args[1].workspaceId === WORKSPACE ? null : await realProvider(...args),
  getSessionResourcesForAuthority: async (...args: Parameters<typeof realResources>) =>
    args[1] === WORKSPACE ? [gitlabRepo, attachedRepo] : await realResources(...args),
  getSessionTurnForAttempt: async (...args: Parameters<typeof realTurn>) =>
    args[1] === WORKSPACE ? turnRow : await realTurn(...args),
  getSessionAuthorityProjection: async (...args: Parameters<typeof realProjection>) =>
    args[1] === WORKSPACE ? { rootSessionId: args[2] } : await realProjection(...args),
  getSessionRootId: async (...args: Parameters<typeof realRootId>) =>
    args[1] === WORKSPACE ? args[2] : await realRootId(...args),
  advanceWorkspaceGeneration: async (...args: Parameters<typeof realAdvance>) => {
    if (args[1].workspaceId !== WORKSPACE) return await realAdvance(...args);
    const { operation, expectedEpoch, expectedInstanceId } = args[1] as unknown as Mutation;
    if (admission.refusal) throw admission.refusal();
    mutations.push({ operation, expectedEpoch, expectedInstanceId });
    return { id: crypto.randomUUID(), workspaceGeneration: mutations.length };
  },
  verifyWorkspaceMutationSettlement: async (...args: Parameters<typeof realVerify>) =>
    args[1].workspaceId === WORKSPACE ? undefined : await realVerify(...args),
}));
mock.module("@opengeni/runtime", () => ({
  ...realRuntime,
  runManagedCodemodeClientHook: async (...args: Parameters<typeof realClientHook>) =>
    ownSessions.has(args[0] as object) ? undefined : await realClientHook(...args),
}));

const settings = testSettings({ sandboxBackend: "modal", webSearchEnabled: false });
const policy = resolveTurnExecutionPolicyV1(settings, {
  modelId: settings.openaiModel,
  requestedModelId: null,
  modelSource: "session",
  reasoningEffort: "low",
  reasoningSource: "session",
});

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  admission.refusal = null;
  mutations.length = 0;
});

/** A box with a disk of its own: the sandbox's shared folders are mapped into it. */
function makeBox(instanceId: string) {
  const root = mkdtempSync(join(tmpdir(), "opengeni-replaced-box-"));
  closers.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const commands: string[] = [];
  const shell = hostShellSession(home, {
    rewriteCommand: (cmd) =>
      cmd
        .replaceAll("/tmp/opengeni-run-credentials", `${root}/run-credentials`)
        .replaceAll("/tmp/opengeni-credentials", `${root}/credentials`)
        .replaceAll("'/workspace/", `'${root}/workspace/`),
  });
  const failing: { when: ((cmd: string) => boolean) | null } = { when: null };
  /** Runs before each command; may hold it or change the turn meanwhile. */
  const before: { exec: (() => Promise<void> | void) | null } = { exec: null };
  const session = {
    exec: async (args: { cmd: string }) => {
      commands.push(args.cmd);
      await before.exec?.();
      if (failing.when?.(args.cmd)) throw new Error("the box did not answer");
      return await shell.exec(args);
    },
  };
  ownSessions.add(session);
  return {
    root,
    home,
    session,
    commands,
    failing,
    before,
    instanceId,
    file: (path: string) => path.replace("/tmp/opengeni-credentials", `${root}/credentials`),
    /** Every file on the box that holds `value`. */
    holding: async (value: string) =>
      (await shell.exec({ cmd: `grep -rlF -- '${value}' ${root} || true` })).stdout
        .split("\n")
        .filter(Boolean),
    established: (sessionState: Record<string, unknown>) =>
      ({ session, instanceId, backendId: "modal", client: {}, sessionState }) as never,
  };
}
type Box = ReturnType<typeof makeBox>;

const wholeMachine = { workspacePersistence: "snapshot_filesystem" };

const resolution = (sessionId: string, value: string, morePaths: string[] = []) => ({
  status: "ok" as const,
  accountId: ACCOUNT,
  workspaceId: WORKSPACE,
  sessionId,
  environment: { AWS_SECRET_ACCESS_KEY: value },
  files: ["aws/token", ...morePaths].map((path) => ({
    path,
    content: value,
    mode: "0400" as const,
  })),
  fileEnvironment: { AWS_WEB_IDENTITY_TOKEN_FILE: "aws/token" },
  expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
});

async function startTurn(
  box: Box,
  options: {
    runCredentials?: boolean;
    git?: boolean;
    gitExpiresInMs?: number;
    signal?: AbortSignal;
    rotation?: AbortController;
    sessionState?: Record<string, unknown>;
  } = {},
) {
  const sessionId = crypto.randomUUID();
  const source = {
    run: "run-value-1",
    git: "git-value-1",
    gitExpiresInMs: options.gitExpiresInMs ?? 60 * 60_000,
    /** Set once the turn may no longer have run credentials. */
    runWithdrawn: false,
    /** Awaited by each request for run credentials. */
    runReady: Promise.resolve(),
    /** Awaited by each request for a Git token. */
    gitReady: Promise.resolve(),
  };
  const repositories = options.git === false ? [] : [gitlabRepo];
  const context = createTurnContext({ settings, cancellationRequestedAt: null });
  context.attempt.turnId = TURN;
  context.attempt.executionGeneration = 1;
  const state = context.sandboxState;
  state.sandboxGroupId = GROUP;
  state.sandboxHolderId = "holder";
  state.resolvedSandbox = {
    established: box.established(options.sessionState ?? wholeMachine),
    leaseEpoch: 1,
  } as never;
  state.setupBoxSession = box.session as never;
  const input = {
    accountId: ACCOUNT,
    workspaceId: WORKSPACE,
    sessionId,
    turnId: TURN,
    attemptId: ATTEMPT,
    workflowId: "fixture-workflow",
    workflowRunId: "fixture-workflow-run",
    trigger: { kind: "next" },
  };
  const runtime = createSandboxTurnRuntime({
    ...context,
    input,
    settings,
    db: {},
    cancellationSignal: options.signal,
    sandboxRotationController: options.rotation ?? new AbortController(),
  } as unknown as SandboxTurnRuntimeDeps);
  const prepared = await prepareRunCredentials({
    ...context,
    cancellationSignal: options.signal,
    input,
    settings,
    db: {},
    observability: createObservability(settings, { component: "worker" }),
    connectionCredentials: {
      gitCredentials: async (request: GitCredentialsRequest) => {
        const token = source.git;
        await source.gitReady;
        return {
          token,
          expiresAt: new Date(Date.now() + source.gitExpiresInMs).toISOString(),
          workspaceId: request.workspaceId,
          credentialBindingId: request.credentialBindingId,
          provider: request.provider,
          providerHost: request.providerHost,
        };
      },
      ...(options.runCredentials === false
        ? {}
        : {
            runCredentials: async () => {
              const value = source.run;
              await source.runReady;
              if (source.runWithdrawn) {
                return {
                  status: "not_applicable" as const,
                  accountId: ACCOUNT,
                  workspaceId: WORKSPACE,
                  sessionId,
                };
              }
              return resolution(sessionId, value);
            },
          }),
    },
    turn: { ...turnRow, resources: repositories },
    session: { id: sessionId, rootSessionId: sessionId, mcpServers: [], metadata: {} },
    turnExecutionPolicy: policy,
    fileAuthoritySubjectId: null,
    personWhoLeft: async () => null,
    runSettings: settings,
    workspaceVariableSet: null,
    turnResources: repositories,
    turnTools: [],
    requiredGeneratedVideoFiles: [],
    machinePrimary: false,
    activeSandboxBackend: "modal",
    groupBoxBackend: "modal",
    sandboxCreationBackend: "modal",
    effectiveRunCredentialBackend: "modal",
    establishPolicy: "on-demand",
    connectionScope: { accountId: ACCOUNT, workspaceId: WORKSPACE },
    runWorkspaceMutationForSandbox: runtime.runWorkspaceMutationForSandbox,
  } as unknown as PrepareRunCredentialsDeps);
  closers.push(async () => {
    await Promise.all(context.renewals.gitCredentialRenewals.map((loop) => loop.stop()));
    await context.renewals.codemodeTokenRenewal?.stop();
    await context.renewals.runCredentialRenewal?.stop();
    prepared.runMcpCredentials.close();
  });
  const minted = await prepared.startRunGitCredentialsMint();
  await prepared.attachGitCredentialRenewal(box.session as never, minted, undefined);
  await prepared.attachCodemodeTokenRenewal(box.session as never);
  await prepared.attachRunCredentialRenewal(
    box.session as never,
    prepared.initialRunCredentialMaterial,
  );
  const gitFile = (target: Box, binding: string) =>
    join(
      target.home,
      ".opengeni/git-credentials/sessions",
      realRuntime.gitSessionKey(sessionId),
      `${realRuntime.gitCredentialBindingHash(binding)}-token`,
    );
  return {
    sessionId,
    source,
    context,
    state,
    prepared,
    runtime,
    gitFile,
    /** What a command of this chat sees in `target`. */
    commandSees: async (target: Box) =>
      (
        await realRuntime.withRunCredentialsSession(target.session, sessionId).exec({
          // The path travels encoded, so the fixture has not mapped it.
          cmd: `printf %s "$AWS_SECRET_ACCESS_KEY"; cat "${target.root}/\${AWS_WEB_IDENTITY_TOKEN_FILE#/tmp/opengeni-}"`,
        })
      ).stdout,
    renewAll: async () => {
      await Promise.all(context.renewals.gitCredentialRenewals.map((loop) => loop.refreshNow()));
      await context.renewals.codemodeTokenRenewal?.refreshNow();
      await context.renewals.runCredentialRenewal?.refreshNow();
    },
  };
}
type Turn = Awaited<ReturnType<typeof startTurn>>;

/** The replacement as its image left it: an earlier attempt's files. */
async function restoreImage(turn: Turn, box: Box) {
  await realRuntime.materializeRunCredentials(
    box.session as never,
    realRuntime.normalizeRunCredentialsResolution(
      resolution(turn.sessionId, IMAGE_VALUE, ["gcp/key.json"]),
      {
        accountId: ACCOUNT,
        workspaceId: WORKSPACE,
        sessionId: turn.sessionId,
      },
    ),
    { sessionId: turn.sessionId, attemptId: IMAGE_ATTEMPT, executionGeneration: 1 },
  );
  for (const binding of [GIT_BINDING, OLD_BINDING]) {
    const path = turn.gitFile(box, binding);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, IMAGE_VALUE, { mode: 0o600 });
  }
}

const replaceWith = async (turn: Turn, box: Box, leaseEpoch: number) =>
  await turn.runtime.onHomeSandboxRebound({
    established: box.established(wholeMachine),
    leaseEpoch,
  });

/** The turn's own files, and only those, are on `box`. */
async function expectTurnFiles(turn: Turn, box: Box, run: string, git: string) {
  expect(await turn.commandSees(box)).toBe(run + run);
  expect(readFileSync(turn.gitFile(box, GIT_BINDING), "utf8")).toBe(git);
  expect(existsSync(turn.gitFile(box, OLD_BINDING))).toBe(false);
  expect(await box.holding(IMAGE_VALUE)).toEqual([]);
}

function expectPublished(turn: Turn, box: Box, leaseEpoch: number) {
  expect(turn.state.setupBoxSession).toBe(box.session as never);
  expect(turn.state.resolvedSandbox).toMatchObject({
    leaseEpoch,
    established: { instanceId: box.instanceId },
  });
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

const operationIs = (operation: string) => mutations.at(-1)?.operation === operation;

const operationsNamed = (operation: string) =>
  mutations.filter((entry) => entry.operation === operation).length;

describe("a sandbox replaced from a whole-machine image during a turn", () => {
  test("holds this turn's files before the next command, and renewals follow it", async () => {
    const first = makeBox("box-1");
    const second = makeBox("box-2");
    const turn = await startTurn(first);
    expect(await turn.commandSees(first)).toBe("run-value-1run-value-1");
    await restoreImage(turn, second);
    expect(await turn.commandSees(second)).toBe(IMAGE_VALUE + IMAGE_VALUE);

    await turn.runtime.onHomeSandboxRebound({
      established: second.established(wholeMachine),
      leaseEpoch: 2,
    });

    expect(await turn.commandSees(second)).toBe("run-value-1run-value-1");
    expect(await second.holding(IMAGE_VALUE)).toEqual([]);
    expect(readFileSync(turn.gitFile(second, GIT_BINDING), "utf8")).toBe("git-value-1");
    expect(existsSync(turn.gitFile(second, OLD_BINDING))).toBe(false);
    const codemodeFile = second.file(turn.prepared.sandboxCodemodeTokenFile!);
    expect(readFileSync(codemodeFile, "utf8").trim()).toBe(turn.prepared.sandboxCodemodeToken!);

    first.commands.length = 0;
    mutations.length = 0;
    turn.source.run = "run-value-2";
    turn.source.git = "git-value-2";
    await turn.renewAll();
    expect(first.commands).toEqual([]);
    expect(await turn.commandSees(second)).toBe("run-value-2run-value-2");
    expect(readFileSync(turn.gitFile(second, GIT_BINDING), "utf8")).toBe("git-value-2");
    expect(mutations.map((entry) => entry.operation).sort()).toEqual([
      "codemodeTokenRenewal",
      "gitCredentialRenewal",
      "runCredentialMaterialization",
    ]);
    for (const entry of mutations) {
      expect(entry).toMatchObject({ expectedEpoch: 2, expectedInstanceId: "box-2" });
    }
  }, 60_000);

  test("gets the newest credentials the turn holds, not those it started with", async () => {
    const first = makeBox("box-1");
    const second = makeBox("box-2");
    const turn = await startTurn(first);
    turn.source.run = "run-value-2";
    turn.source.git = "git-value-2";
    await turn.renewAll();
    turn.source.run = "run-value-3";
    turn.source.git = "git-value-3";
    await restoreImage(turn, second);
    await replaceWith(turn, second, 2);
    await expectTurnFiles(turn, second, "run-value-2", "git-value-2");
    expectPublished(turn, second, 2);
  }, 60_000);

  test("waits for a renewal that is writing to the replaced sandbox", async () => {
    const first = makeBox("box-1");
    const second = makeBox("box-2");
    const turn = await startTurn(first);
    await restoreImage(turn, second);
    const writing = gate();
    const release = gate();
    first.before.exec = async () => {
      writing.open();
      await release.opened;
    };
    turn.source.run = "run-value-2";
    const renewal = turn.context.renewals.runCredentialRenewal!.refreshNow();
    await writing.opened;
    const replacement = replaceWith(turn, second, 2);
    await Bun.sleep(100);
    expect(turn.state.setupBoxSession).toBe(first.session as never);
    release.open();
    await Promise.all([renewal, replacement]);
    await expectTurnFiles(turn, second, "run-value-2", "git-value-1");
  }, 60_000);

  test("ignores credentials the replaced sandbox's renewal gets too late", async () => {
    const first = makeBox("box-1");
    const second = makeBox("box-2");
    const turn = await startTurn(first);
    await restoreImage(turn, second);
    const late = gate();
    turn.source.runReady = late.opened;
    turn.source.run = "run-value-late";
    const renewal = turn.context.renewals.runCredentialRenewal!.refreshNow();
    await replaceWith(turn, second, 2);
    late.open();
    await renewal;
    await expectTurnFiles(turn, second, "run-value-1", "git-value-1");
    expect(await first.holding("run-value-late")).toEqual([]);

    turn.source.run = "run-value-2";
    await turn.renewAll();
    await expectTurnFiles(turn, second, "run-value-2", "git-value-1");
  }, 60_000);

  test("ignores a Git token the replaced sandbox's renewal gets too late", async () => {
    const first = makeBox("box-1");
    const second = makeBox("box-2");
    const turn = await startTurn(first);
    await restoreImage(turn, second);
    const late = gate();
    turn.source.gitReady = late.opened;
    turn.source.git = "git-value-late";
    const renewal = turn.context.renewals.gitCredentialRenewals[0]!.refreshNow();
    second.before.exec = async () => {
      if (!operationIs("gitCredentialRenewal")) return;
      second.before.exec = null;
      late.open();
      await Bun.sleep(50);
    };
    await replaceWith(turn, second, 2);
    await renewal;
    expect(await first.holding("git-value-late")).toEqual([]);
    await expectTurnFiles(turn, second, "run-value-1", "git-value-1");
  }, 60_000);

  test("is replaced again, also while the first replacement is prepared", async () => {
    const boxes = ["box-1", "box-2", "box-3", "box-4"].map(makeBox);
    const [first, second, third, fourth] = boxes as [Box, Box, Box, Box];
    const turn = await startTurn(first);
    for (const box of [second, third, fourth]) await restoreImage(turn, box);
    await replaceWith(turn, second, 2);
    await Promise.all([replaceWith(turn, third, 3), replaceWith(turn, fourth, 4)]);
    expectPublished(turn, fourth, 4);
    await expectTurnFiles(turn, fourth, "run-value-1", "git-value-1");

    for (const box of boxes) box.commands.length = 0;
    turn.source.run = "run-value-2";
    turn.source.git = "git-value-2";
    await turn.renewAll();
    await expectTurnFiles(turn, fourth, "run-value-2", "git-value-2");
    for (const box of [first, second, third]) expect(box.commands).toEqual([]);
  }, 60_000);

  for (const operation of [
    "gitCredentialRenewal",
    "codemodeTokenRenewal",
    "runCredentialClear",
    "runCredentialMaterialization",
  ]) {
    test(`is not used when ${operation} fails there, and is tried again`, async () => {
      const first = makeBox("box-1");
      const second = makeBox("box-2");
      const turn = await startTurn(first);
      await restoreImage(turn, second);
      second.failing.when = () => operationIs(operation);
      await expect(replaceWith(turn, second, 2)).rejects.toThrow();
      expectPublished(turn, first, 1);
      expect(turn.context.renewals.runCredentialSession).toBe(first.session as never);
      second.commands.length = 0;
      await turn.renewAll();
      expect(second.commands).toEqual([]);

      second.failing.when = null;
      await replaceWith(turn, second, 2);
      expectPublished(turn, second, 2);
      await expectTurnFiles(turn, second, "run-value-1", "git-value-1");
      turn.source.run = "run-value-2";
      turn.source.git = "git-value-2";
      await turn.renewAll();
      await expectTurnFiles(turn, second, "run-value-2", "git-value-2");
    }, 60_000);
  }

  for (const end of ["cancelled", "fenced", "rotated", "finished"] as const) {
    test(`is not used by a turn ${end} meanwhile, which leaves no files there`, async () => {
      const first = makeBox("box-1");
      const second = makeBox("box-2");
      const cancel = new AbortController();
      const rotation = new AbortController();
      const turn = await startTurn(first, { signal: cancel.signal, rotation });
      await restoreImage(turn, second);
      let written = false;
      let clearedAtEnd: unknown;
      second.before.exec = () => {
        if (!operationIs("runCredentialMaterialization")) return;
        second.before.exec = null;
        written = true;
        // Finalization clears this one; the replacement is not the turn's yet.
        clearedAtEnd = turn.context.renewals.runCredentialSession;
        if (end === "cancelled") {
          cancel.abort(new Error("stopped by the person"));
          return;
        }
        if (end === "fenced") {
          admission.refusal = () =>
            new realDb.SandboxWorkspaceMutationFencedError("attempt_fenced", "the attempt is over");
        }
        if (end === "rotated") rotation.abort(new Error("the sandbox is being rotated"));
        const { renewals } = turn.context;
        renewals.gitCredentialRenewalClosed = true;
        renewals.codemodeTokenRenewalClosed = true;
        renewals.runCredentialRenewalClosed = true;
      };
      await expect(replaceWith(turn, second, 2)).rejects.toThrow();
      expect(written).toBe(true);
      expect(clearedAtEnd).toBe(first.session);
      expectPublished(turn, first, 1);
      expect(await turn.commandSees(second)).not.toContain("run-value-1");
      expect(await second.holding("run-value-1")).toEqual([]);
      expect(await second.holding(IMAGE_VALUE)).toEqual([]);
      expect(turn.context.renewals.gitCredentialRenewals).toEqual([]);
    }, 60_000);
  }

  test("holds none of the image's run credentials when the turn has none", async () => {
    const first = makeBox("box-1");
    const second = makeBox("box-2");
    const turn = await startTurn(first, { runCredentials: false });
    await restoreImage(turn, second);
    await replaceWith(turn, second, 2);
    expect(await second.holding(IMAGE_VALUE)).toEqual([]);
    expect(readFileSync(turn.gitFile(second, GIT_BINDING), "utf8")).toBe("git-value-1");
  }, 60_000);

  test("holds none of the image's Git tokens when the turn has none", async () => {
    const first = makeBox("box-1");
    const second = makeBox("box-2");
    const turn = await startTurn(first, { git: false });
    await restoreImage(turn, second);
    await replaceWith(turn, second, 2);
    expect(await second.holding(IMAGE_VALUE)).toEqual([]);
    expect(existsSync(turn.gitFile(second, GIT_BINDING))).toBe(false);
  }, 60_000);

  test("gets what a setup that began before the replacement writes after it", async () => {
    const first = makeBox("box-1");
    const second = makeBox("box-2");
    const turn = await startTurn(first);
    await restoreImage(turn, second);
    await replaceWith(turn, second, 2);
    first.commands.length = 0;
    turn.source.git = "git-value-2";
    const loops = turn.context.renewals.gitCredentialRenewals;
    await turn.prepared.attachGitCredentialRenewal(
      first.session as never,
      await turn.prepared.startRunGitCredentialsMint(),
      undefined,
      { refreshNow: true },
    );
    expect(turn.context.renewals.gitCredentialRenewals).toHaveLength(1);
    expect(turn.context.renewals.gitCredentialRenewals).not.toEqual(loops);
    await turn.prepared.attachRunCredentialRenewal(
      first.session as never,
      turn.prepared.initialRunCredentialMaterial,
    );
    await turn.renewAll();
    expect(first.commands).toEqual([]);
    expect(turn.context.renewals.runCredentialSession).toBe(second.session as never);
    await expectTurnFiles(turn, second, "run-value-1", "git-value-2");
  }, 60_000);

  for (const during of [
    "gitCredentialRenewal",
    "codemodeTokenRenewal",
    "runCredentialMaterialization",
  ]) {
    test(`holds credentials for a repository attached during its ${during}`, async () => {
      const first = makeBox("box-1");
      const second = makeBox("box-2");
      const turn = await startTurn(first);
      await turn.renewAll();
      await restoreImage(turn, second);
      const writing = gate();
      const release = gate();
      second.before.exec = async () => {
        if (!operationIs(during)) return;
        second.before.exec = null;
        writing.open();
        await release.opened;
      };
      const replacement = replaceWith(turn, second, 2);
      await writing.opened;
      // As same-turn-repository-attach.ts does when its clone fails.
      first.failing.when = () => true;
      turn.source.git = "git-value-attached";
      const minted = await turn.prepared.mintGitCredentialsForAttachedRepository(attachedRepo);
      expect(minted?.bindings).toHaveLength(2);
      const attached = turn.prepared.attachGitCredentialRenewal(
        first.session as never,
        minted,
        undefined,
        { refreshNow: true },
      );
      release.open();
      await Promise.all([replacement, attached]);
      expectPublished(turn, second, 2);
      await expectTurnFiles(turn, second, "run-value-1", "git-value-attached");
      expect(readFileSync(turn.gitFile(second, ATTACHED_BINDING), "utf8")).toBe(
        "git-value-attached",
      );

      // One loop for each binding, and both follow the replacement.
      expect(turn.context.renewals.gitCredentialRenewals).toHaveLength(2);
      turn.source.git = "git-value-2";
      await turn.renewAll();
      await expectTurnFiles(turn, second, "run-value-1", "git-value-2");
      expect(readFileSync(turn.gitFile(second, ATTACHED_BINDING), "utf8")).toBe("git-value-2");
    }, 60_000);
  }

  test("is not renewed when it fails after a repository was attached", async () => {
    const first = makeBox("box-1");
    const second = makeBox("box-2");
    const turn = await startTurn(first);
    await restoreImage(turn, second);
    second.before.exec = async () => {
      if (!operationIs("runCredentialMaterialization")) return;
      second.before.exec = null;
      await turn.prepared.mintGitCredentialsForAttachedRepository(attachedRepo);
      second.failing.when = () => operationIs("gitCredentialRenewal");
    };
    await expect(replaceWith(turn, second, 2)).rejects.toThrow();
    expectPublished(turn, first, 1);
    second.commands.length = 0;
    await turn.renewAll();
    expect(second.commands).toEqual([]);
  }, 60_000);

  test("gets a repository's new credentials before anything renewed them", async () => {
    const first = makeBox("box-1");
    const second = makeBox("box-2");
    const turn = await startTurn(first);
    turn.source.git = "git-value-2";
    await turn.renewAll();
    await restoreImage(turn, second);
    turn.source.git = "git-value-attached";
    await turn.prepared.mintGitCredentialsForAttachedRepository(attachedRepo);
    await replaceWith(turn, second, 2);
    await expectTurnFiles(turn, second, "run-value-1", "git-value-attached");
  }, 60_000);

  test("does not renew again what was renewed since a repository was attached", async () => {
    const first = makeBox("box-1");
    const second = makeBox("box-2");
    const turn = await startTurn(first);
    await restoreImage(turn, second);
    turn.source.gitExpiresInMs = 60_000;
    const minted = await turn.prepared.mintGitCredentialsForAttachedRepository(attachedRepo);
    turn.source.gitExpiresInMs = 60 * 60_000;
    turn.source.git = "git-value-2";
    await turn.prepared.attachGitCredentialRenewal(first.session as never, minted, undefined);
    await turn.renewAll();
    turn.source.git = "git-value-3";
    await replaceWith(turn, second, 2);
    await expectTurnFiles(turn, second, "run-value-1", "git-value-2");
  }, 60_000);

  test("leaves one renewal for each binding when two setups attach at once", async () => {
    const first = makeBox("box-1");
    const turn = await startTurn(first);
    const minted = await turn.prepared.startRunGitCredentialsMint();
    const ready = gate();
    turn.source.gitReady = ready.opened;
    mutations.length = 0;
    const attach = async () =>
      await turn.prepared.attachGitCredentialRenewal(first.session as never, minted, undefined, {
        refreshNow: true,
      });
    await Promise.all([attach(), attach()]);
    ready.open();
    await turn.renewAll();
    await Bun.sleep(50);
    expect(operationsNamed("gitCredentialRenewal")).toBe(1);
  }, 60_000);

  test("gets what renewals got but the replaced sandbox did not take", async () => {
    const first = makeBox("box-1");
    const second = makeBox("box-2");
    const turn = await startTurn(first);
    await restoreImage(turn, second);
    first.failing.when = () => true;
    turn.source.run = "run-value-2";
    turn.source.git = "git-value-2";
    await turn.renewAll();
    turn.source.run = "run-value-3";
    turn.source.git = "git-value-3";
    await replaceWith(turn, second, 2);
    await expectTurnFiles(turn, second, "run-value-2", "git-value-2");
  }, 60_000);

  for (const when of ["before", "during"] as const) {
    test(`holds no run credentials when they were withdrawn ${when} the replacement`, async () => {
      const first = makeBox("box-1");
      const second = makeBox("box-2");
      const turn = await startTurn(first);
      await restoreImage(turn, second);
      first.failing.when = () => true;
      turn.source.runWithdrawn = true;
      if (when === "before") {
        await turn.context.renewals.runCredentialRenewal!.refreshNow();
      } else {
        const resolved = gate();
        turn.source.runReady = resolved.opened;
        void turn.context.renewals.runCredentialRenewal!.refreshNow();
        second.before.exec = async () => {
          if (!operationIs("codemodeTokenRenewal")) return;
          second.before.exec = null;
          resolved.open();
          await Bun.sleep(50);
        };
      }
      await replaceWith(turn, second, 2);
      expectPublished(turn, second, 2);
      expect(await second.holding("run-value-1")).toEqual([]);
      expect(await second.holding(IMAGE_VALUE)).toEqual([]);
      expect(readFileSync(turn.gitFile(second, GIT_BINDING), "utf8")).toBe("git-value-1");
    }, 60_000);
  }

  for (const operation of ["gitCredentialRenewal", "codemodeTokenRenewal"]) {
    for (const withdrawn of [false, true]) {
      const what = withdrawn ? "a withdrawal" : "newer credentials";
      test(`keeps ${what} when ${operation} fails there first`, async () => {
        const first = makeBox("box-1");
        const second = makeBox("box-2");
        const turn = await startTurn(first);
        await restoreImage(turn, second);
        first.failing.when = () => true;
        turn.source.run = "run-value-2";
        turn.source.git = "git-value-2";
        turn.source.runWithdrawn = withdrawn;
        await turn.renewAll();
        turn.source.run = "run-value-3";
        turn.source.git = "git-value-3";
        second.failing.when = () => operationIs(operation);
        await expect(replaceWith(turn, second, 2)).rejects.toThrow();
        expectPublished(turn, first, 1);
        second.failing.when = null;
        await replaceWith(turn, second, 2);
        expectPublished(turn, second, 2);
        if (withdrawn) {
          expect(await second.holding("run-value-1")).toEqual([]);
          expect(await second.holding(IMAGE_VALUE)).toEqual([]);
          expect(readFileSync(turn.gitFile(second, GIT_BINDING), "utf8")).toBe("git-value-2");
        } else {
          await expectTurnFiles(turn, second, "run-value-2", "git-value-2");
        }
      }, 60_000);
    }
  }

  test("is used only once a Git token about to expire is renewed there", async () => {
    const first = makeBox("box-1");
    const second = makeBox("box-2");
    const turn = await startTurn(first, { gitExpiresInMs: 60_000 });
    await restoreImage(turn, second);
    turn.source.git = "git-value-2";
    turn.source.gitExpiresInMs = 60 * 60_000;
    await replaceWith(turn, second, 2);
    await expectTurnFiles(turn, second, "run-value-1", "git-value-2");
  }, 60_000);

  test("is followed when another session for the same sandbox came in between", async () => {
    const first = makeBox("box-1");
    const second = makeBox("box-2");
    const third = makeBox("box-3");
    const turn = await startTurn(first);
    for (const box of [second, third]) await restoreImage(turn, box);
    await replaceWith(turn, second, 2);
    const again = { ...second, session: { exec: second.session.exec } };
    await turn.runtime.onHomeSandboxRebound({
      established: {
        session: again.session,
        instanceId: "box-2",
        backendId: "modal",
        client: {},
        sessionState: wholeMachine,
      } as never,
      leaseEpoch: 2,
    });
    await replaceWith(turn, third, 3);
    second.commands.length = 0;
    await turn.prepared.attachRunCredentialRenewal(
      first.session as never,
      turn.prepared.initialRunCredentialMaterial,
    );
    expect(second.commands).toEqual([]);
    turn.source.run = "run-value-2";
    await turn.renewAll();
    await expectTurnFiles(turn, third, "run-value-2", "git-value-1");
  }, 60_000);

  test("returns to a sandbox the turn used before", async () => {
    const first = makeBox("box-1");
    const second = makeBox("box-2");
    const turn = await startTurn(first);
    await restoreImage(turn, second);
    await replaceWith(turn, second, 2);
    await replaceWith(turn, first, 3);
    second.commands.length = 0;
    turn.source.run = "run-value-2";
    turn.source.git = "git-value-2";
    await turn.renewAll();
    expect(second.commands).toEqual([]);
    expectPublished(turn, first, 3);
    await expectTurnFiles(turn, first, "run-value-2", "git-value-2");
  }, 60_000);

  test("leaves the files on the replaced sandbox to the commands still running there", async () => {
    const first = makeBox("box-1");
    const second = makeBox("box-2");
    const turn = await startTurn(first);
    await turn.renewAll();
    await restoreImage(turn, second);
    await replaceWith(turn, second, 2);
    expect(await turn.commandSees(first)).toBe("run-value-1run-value-1");
    expect(readFileSync(turn.gitFile(first, GIT_BINDING), "utf8")).toBe("git-value-1");
  }, 60_000);

  test("runs no extra command when the backend restores only the workspace", async () => {
    const first = makeBox("box-1");
    const second = makeBox("box-2");
    const turn = await startTurn(first, { sessionState: {} });
    mutations.length = 0;
    await turn.runtime.onHomeSandboxRebound({
      established: second.established({}),
      leaseEpoch: 2,
    });
    expectPublished(turn, second, 2);
    expect(second.commands).toEqual([]);
    expect(mutations.map((entry) => entry.operation)).toEqual(["homeSandboxClientPreparation"]);
  }, 60_000);
});
