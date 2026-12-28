import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, mock, spyOn, test } from "bun:test";
import { ToolCallError } from "@openai/agents-core";
import { Manifest, type SandboxSessionLike } from "@openai/agents/sandbox";
import { testSettings } from "@opengeni/testing/settings";
import { ModalClient } from "modal";
import { OpenGeniModalSandboxClient, modalProvider } from "../src/sandbox/providers/modal";
import { installOpenGeniModalSnapshotPolicy } from "../src/sandbox/providers/modal/session-policy";
import {
  isModalExecAlreadyCompletedError,
  isModalTaskExecStartPreDispatchUnavailableError,
} from "../src/sandbox/providers/modal/exec-errors";
import { discoverWorkspaceSkills } from "../src/workspace-skills";
import { SandboxChannelAService } from "../src/sandbox/channel-a";
import { ModalProcessObservationUnavailableError } from "../src/sandbox/errors";
import { ModalCommandStartPreDispatchUnavailableError } from "../src/sandbox/providers/modal-command-router-wire";
import { RoutingMutationOutcomeUnknownError } from "../src/sandbox/routing/routing-session/errors";
import { executeSynchronousCommand } from "../src/sandbox/synchronous-command";

type Persistence = "tar" | "snapshot_filesystem" | "snapshot_directory";
const SNAPSHOT_REQUEST_ID = "11111111-1111-4111-8111-111111111111";
const MODAL_TASK_EXEC_START_PATH = "/modal.task_command_router.TaskCommandRouter/TaskExecStart";
const MODAL_TASK_EXEC_START_DNS_DETAILS =
  "Name resolution failed for target dns:task-72zioucmtnmt4av4osz7bk19t.w.modal.host:443";
const MODAL_TASK_EXEC_START_DNS_DETAILS_NO_PORT =
  "Name resolution failed for target dns:task-72zioucmtnmt4av4osz7bk19t.w.modal.host";

function modalTaskExecStartDnsError(overrides: Record<string, unknown> = {}) {
  return Object.assign(
    new Error(`${MODAL_TASK_EXEC_START_PATH} UNAVAILABLE: ${MODAL_TASK_EXEC_START_DNS_DETAILS}`),
    {
      name: "ClientError",
      path: MODAL_TASK_EXEC_START_PATH,
      code: 14,
      details: MODAL_TASK_EXEC_START_DNS_DETAILS,
    },
    overrides,
  );
}

async function preDispatchFailure(): Promise<ModalCommandStartPreDispatchUnavailableError> {
  return ModalCommandStartPreDispatchUnavailableError.ensureReady({
    waitForReady: (_deadline: number, callback: (error: Error) => void) =>
      callback(new Error("not ready")),
  } as never).catch((error) => error);
}

function fakeSession(
  persistence: Persistence,
  sandbox?: Record<string, unknown>,
  sdkVersion = "0.9.0",
) {
  const state = {
    workspacePersistence: persistence,
    snapshotFilesystemTimeoutMs: 120_000,
  };
  const session = {
    modal: { version: () => sdkVersion },
    sandbox,
    state,
    persistWorkspace: mock(async (_options?: { requestId: string }) => {
      if (state.workspacePersistence === "snapshot_filesystem") {
        await (
          session.sandbox?.snapshotFilesystem as
            | ((timeoutMs?: number) => Promise<unknown>)
            | undefined
        )?.(state.snapshotFilesystemTimeoutMs);
      } else if (state.workspacePersistence === "snapshot_directory") {
        await (
          session.sandbox?.snapshotDirectory as ((path: string) => Promise<unknown>) | undefined
        )?.("/workspace");
      }
      return new Uint8Array([1]);
    }),
  };
  return session;
}

function modalExecResponse(output: string, exitCode: number): string {
  return [
    "Chunk ID: modal-test",
    "Wall time: 0.0001 seconds",
    `Process exited with code ${exitCode}`,
    "Output:",
    output,
  ].join("\n");
}

function fakeModalFilesystemSession(root: string) {
  const pages = new Map<
    string,
    import("../src/sandbox/synchronous-command").SynchronousCommandPage
  >();
  const read = async ({ path, maxBytes }: { path: string; maxBytes?: number }) => {
    const bytes = new Uint8Array(await readFile(path.startsWith("/") ? path : join(root, path)));
    return typeof maxBytes === "number" ? bytes.subarray(0, maxBytes) : bytes;
  };
  const session = Object.assign(fakeSession("tar"), {
    state: {
      ...fakeSession("tar").state,
      manifest: new Manifest({ root }),
    },
    readFile: read,
    getSynchronousCommandOutput: (result: unknown) =>
      typeof result === "string" ? (pages.get(result) ?? null) : null,
    execCommand: async ({ cmd }: { cmd: string }) => {
      const child = Bun.spawn(["/bin/bash", "--noprofile", "--norc", "-c", cmd], {
        cwd: root,
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const receipt = modalExecResponse(`${stdout}${stderr}`, exitCode);
      // This host-process facade knows its actual separated streams. It is
      // compatibility fixture evidence, not proof of a shipped SDK transport.
      pages.set(receipt, { stdout, stderr, exitCode, wallTimeSeconds: 0 });
      return receipt;
    },
  });
  return { session, read, pages };
}

describe("Opengeni Modal 0.9 snapshot policy", () => {
  test("the pinned Modal patch binds both native snapshot operations to caller UUIDs", async () => {
    // This is deliberately a distribution-level assertion. The takeover
    // contract depends on the request UUID reaching Modal's protobuf, beneath
    // the adapter mock exercised by the tests below.
    const source = await readFile(fileURLToPath(import.meta.resolve("modal")), "utf8");
    const callerOwnedSnapshotIds = source.match(/params\?\.snapshotId \?\? uuidv4\w*\(\)/g) ?? [];
    expect(callerOwnedSnapshotIds).toHaveLength(2);
  });

  test("the pinned Modal patch replaces a rotated command-router transport in place", async () => {
    // ContainerProcess and Agents' active-process table retain this client
    // object. Replacing only the outer Sandbox wrapper would strand yielded
    // exec/PTY processes, so the patch must swap this object's channel + stub.
    const source = await readFile(fileURLToPath(import.meta.resolve("modal")), "utf8");
    expect(source).toContain("createTransport(routerUrl)");
    expect(source).toContain("const attemptedJwt = this.jwt;");
    expect(source).toContain("if (this.jwt !== failedJwt)");
    expect(source).toContain(
      "const replacement = routerChanged ? this.createTransport(resp.url) : null;",
    );
    expect(source).toContain("this.channel = replacement.channel;");
    expect(source).toContain("this.stub = replacement.stub;");
    expect(source).toContain("previousChannel?.close();");
    expect(source).toContain("Task router URL changed during session; transport replaced");
    expect(source).not.toContain('this.logger.warn("Task router URL changed during session");');
  });

  test("the runtime resolves the exact supported Modal SDK", () => {
    const modal = new ModalClient({
      tokenId: "test-token-id",
      tokenSecret: "test-token-secret",
    });
    try {
      expect(modal.version()).toBe("0.9.0");
    } finally {
      modal.close();
    }
  });

  test("never accepts SDK DNS text as proof of non-dispatch", () => {
    expect(isModalTaskExecStartPreDispatchUnavailableError(modalTaskExecStartDnsError())).toBe(
      false,
    );
    expect(
      isModalTaskExecStartPreDispatchUnavailableError(
        modalTaskExecStartDnsError({ code: "UNAVAILABLE" }),
      ),
    ).toBe(false);
    expect(
      isModalTaskExecStartPreDispatchUnavailableError(
        modalTaskExecStartDnsError({ details: MODAL_TASK_EXEC_START_DNS_DETAILS_NO_PORT }),
      ),
    ).toBe(false);
  });

  test("traverses SDK wrappers only around authentic pre-dispatch proof", async () => {
    const proven = await preDispatchFailure();
    const toolWrapped = new ToolCallError("Failed to run function tools", proven);
    const causeWrapped = new Error("outer", { cause: toolWrapped });
    const aggregate = new AggregateError(
      [causeWrapped, new ToolCallError("second tool failed", await preDispatchFailure())],
      "parallel tools failed",
    );

    expect(isModalTaskExecStartPreDispatchUnavailableError(toolWrapped)).toBe(true);
    expect(isModalTaskExecStartPreDispatchUnavailableError(causeWrapped)).toBe(true);
    expect(isModalTaskExecStartPreDispatchUnavailableError(aggregate)).toBe(true);
    const retained = new RoutingMutationOutcomeUnknownError(
      "execCommand",
      "exact process retained",
      {
        cause: proven,
        retainedProcess: { id: crypto.randomUUID(), providerSessionId: 17 },
      },
    );
    expect(isModalTaskExecStartPreDispatchUnavailableError(retained)).toBe(false);
    expect(
      isModalTaskExecStartPreDispatchUnavailableError(new Error("outer", { cause: retained })),
    ).toBe(false);
    expect(
      isModalTaskExecStartPreDispatchUnavailableError(new AggregateError([proven, retained])),
    ).toBe(false);
  });

  test("rejects every near match and any HTTP status metadata", () => {
    for (const nearMatch of [
      modalTaskExecStartDnsError({ name: "Error" }),
      modalTaskExecStartDnsError({ path: "/other.TaskCommandRouter/TaskExecStart" }),
      modalTaskExecStartDnsError({ code: 13 }),
      modalTaskExecStartDnsError({ code: "14" }),
      modalTaskExecStartDnsError({ code: "unavailable" }),
      modalTaskExecStartDnsError({
        details:
          "Name resolution failed for target task-72zioucmtnmt4av4osz7bk19t.w.modal.host:443",
      }),
      modalTaskExecStartDnsError({
        details:
          "Name resolution failed for target dns:task-72zioucmtnmt4av4osz7bk19T.w.modal.host:443",
      }),
      modalTaskExecStartDnsError({
        details:
          "Name resolution failed for target dns:task-72zioucmtnmt4av4osz7-bk19t.w.modal.host:443",
      }),
      modalTaskExecStartDnsError({
        details:
          "Name resolution failed for target dns:task-72zioucmtnmt4av4osz7bk19t.w.modal.host:80",
      }),
      modalTaskExecStartDnsError({ details: `${MODAL_TASK_EXEC_START_DNS_DETAILS}.` }),
      modalTaskExecStartDnsError({ status: 400 }),
      modalTaskExecStartDnsError({ status: 503 }),
      modalTaskExecStartDnsError({ statusCode: "404" }),
      modalTaskExecStartDnsError({ response: { status: 422 } }),
    ]) {
      expect(isModalTaskExecStartPreDispatchUnavailableError(nearMatch)).toBe(false);
    }
  });

  test("rejects mixed siblings, message-only lookalikes, shutdown, and over-deep wrappers", () => {
    const mixedAggregate = new AggregateError(
      [modalTaskExecStartDnsError(), new Error("another tool may have started")],
      "parallel tools failed",
    );
    const mixedLinks = Object.assign(new Error("wrapper", { cause: new Error("sibling") }), {
      error: modalTaskExecStartDnsError(),
    });
    const messageOnly = new Error(
      `${MODAL_TASK_EXEC_START_PATH} UNAVAILABLE: ${MODAL_TASK_EXEC_START_DNS_DETAILS}`,
    );
    const shutdown = modalTaskExecStartDnsError({
      code: 9,
      details: "Modal Sandbox is shutting down",
    });
    let overDeep: unknown = modalTaskExecStartDnsError();
    for (let depth = 0; depth < 80; depth += 1) {
      overDeep = new Error("wrapper", { cause: overDeep });
    }

    expect(isModalTaskExecStartPreDispatchUnavailableError(mixedAggregate)).toBe(false);
    expect(isModalTaskExecStartPreDispatchUnavailableError(mixedLinks)).toBe(false);
    expect(isModalTaskExecStartPreDispatchUnavailableError(messageOnly)).toBe(false);
    expect(isModalTaskExecStartPreDispatchUnavailableError(shutdown)).toBe(false);
    expect(isModalTaskExecStartPreDispatchUnavailableError(overDeep)).toBe(false);
  });

  test("translates snapshot_filesystem timeout and disables provider expiry", async () => {
    const snapshotFilesystem = mock(async (_params?: unknown) => ({ imageId: "im-fs" }));
    const session = fakeSession("snapshot_filesystem", { snapshotFilesystem });

    installOpenGeniModalSnapshotPolicy(session);
    await session.persistWorkspace({ requestId: SNAPSHOT_REQUEST_ID });

    expect(snapshotFilesystem).toHaveBeenCalledTimes(1);
    expect(snapshotFilesystem.mock.calls[0]?.[0]).toEqual({
      timeoutMs: 120_000,
      ttlMs: null,
      snapshotId: SNAPSHOT_REQUEST_ID,
    });
  });

  test("refuses an unreceipted indefinite native snapshot", async () => {
    const snapshotFilesystem = mock(async (_params?: unknown) => ({ imageId: "im-fs" }));
    const session = fakeSession("snapshot_filesystem", { snapshotFilesystem });

    installOpenGeniModalSnapshotPolicy(session);

    await expect(session.persistWorkspace()).rejects.toThrow("requires a valid UUID request id");
    expect(snapshotFilesystem).not.toHaveBeenCalled();
  });

  test("current configuration replaces a legacy resume-envelope snapshot timeout", async () => {
    const resumed = fakeSession("snapshot_filesystem", {
      snapshotFilesystem: async () => ({ imageId: "im-resumed" }),
    });
    const resume = spyOn(
      OpenGeniModalSandboxClient.prototype,
      "resumeOnSharedClient",
    ).mockResolvedValue(resumed as never);
    const settings = testSettings({
      sandboxBackend: "modal",
      modalAppName: "opengeni-test",
      modalTokenId: "test-token-id",
      modalTokenSecret: "test-token-secret",
      sandboxSnapshotTimeoutMs: 600_000,
    });
    const client = modalProvider.build({
      settings,
      environment: {},
      exposedPorts: [],
    }) as OpenGeniModalSandboxClient;
    const legacyState = {
      snapshotFilesystemTimeoutMs: 60_000,
      durableIdentity: "preserve-me",
    };

    try {
      await client.resume(legacyState as never);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(resume.mock.calls[0]?.[0]).toEqual({
        snapshotFilesystemTimeoutMs: 600_000,
        durableIdentity: "preserve-me",
      });
      expect(legacyState.snapshotFilesystemTimeoutMs).toBe(60_000);
    } finally {
      resume.mockRestore();
    }
  });

  test("passes snapshot_directory timeout, disables expiry, and reuses its durable id", async () => {
    const snapshotDirectory = mock(async (_path: string, _params?: unknown) => ({
      imageId: "im-dir",
    }));
    const session = fakeSession("snapshot_directory", { snapshotDirectory });

    installOpenGeniModalSnapshotPolicy(session);
    await session.persistWorkspace({ requestId: SNAPSHOT_REQUEST_ID });

    expect(snapshotDirectory).toHaveBeenCalledTimes(1);
    expect(snapshotDirectory.mock.calls[0]?.[0]).toBe("/workspace");
    expect(snapshotDirectory.mock.calls[0]?.[1]).toEqual({
      timeoutMs: 120_000,
      ttlMs: null,
      snapshotId: SNAPSHOT_REQUEST_ID,
    });
    expect(session.state.snapshotFilesystemTimeoutMs).toBe(120_000);
  });

  // Regression (DC-G2): a zero-holder drain waited 60 s and Modal's own hard
  // snapshot deadline was the same 60 s, so a workspace whose snapshot needed
  // longer could never finish. The drain now passes its own provider budget
  // with the capture; the caller's wait stays separate.
  test.each(["snapshot_directory", "snapshot_filesystem"] as const)(
    "a drain's provider timeout replaces the session's wait-sized Modal deadline (%s)",
    async (persistence) => {
      const snapshot = mock(async (..._args: unknown[]) => ({ imageId: "im-drain" }));
      const session = fakeSession(
        persistence,
        persistence === "snapshot_directory"
          ? { snapshotDirectory: snapshot }
          : { snapshotFilesystem: snapshot },
      );
      session.state.snapshotFilesystemTimeoutMs = 60_000;

      installOpenGeniModalSnapshotPolicy(session);
      await session.persistWorkspace({
        requestId: SNAPSHOT_REQUEST_ID,
        providerTimeoutMs: 600_000,
      } as never);
      const params = snapshot.mock.calls[0]?.[persistence === "snapshot_directory" ? 1 : 0];
      expect(params).toEqual({ timeoutMs: 600_000, ttlMs: null, snapshotId: SNAPSHOT_REQUEST_ID });
      // The serialized session keeps its configured value for ordinary captures.
      expect(session.state.snapshotFilesystemTimeoutMs).toBe(60_000);

      await session.persistWorkspace({ requestId: SNAPSHOT_REQUEST_ID });
      const ordinary = snapshot.mock.calls[1]?.[persistence === "snapshot_directory" ? 1 : 0];
      expect(ordinary).toEqual({ timeoutMs: 60_000, ttlMs: null, snapshotId: SNAPSHOT_REQUEST_ID });
    },
  );

  test("restores an explicitly present undefined directory timeout exactly", async () => {
    const snapshotDirectory = mock(async (_path: string, _params?: unknown) => ({
      imageId: "im-dir",
    }));
    const session = fakeSession("snapshot_directory", { snapshotDirectory });
    session.state.snapshotFilesystemTimeoutMs = undefined as never;

    installOpenGeniModalSnapshotPolicy(session);
    await session.persistWorkspace({ requestId: SNAPSHOT_REQUEST_ID });

    expect(Object.hasOwn(session.state, "snapshotFilesystemTimeoutMs")).toBe(true);
    expect(session.state.snapshotFilesystemTimeoutMs).toBeUndefined();
    expect(snapshotDirectory.mock.calls[0]?.[1]).toEqual({
      timeoutMs: undefined,
      ttlMs: null,
      snapshotId: SNAPSHOT_REQUEST_ID,
    });
  });

  test("rebinds the policy after filesystem hydration replaces the sandbox", async () => {
    const firstSnapshot = mock(async (_params?: unknown) => ({ imageId: "im-first" }));
    const secondSnapshot = mock(async (_params?: unknown) => ({ imageId: "im-second" }));
    const session = fakeSession("snapshot_filesystem", {
      snapshotFilesystem: firstSnapshot,
    });

    installOpenGeniModalSnapshotPolicy(session);
    await session.persistWorkspace({ requestId: SNAPSHOT_REQUEST_ID });
    session.sandbox = { snapshotFilesystem: secondSnapshot };
    await session.persistWorkspace({ requestId: SNAPSHOT_REQUEST_ID });

    expect(firstSnapshot.mock.calls[0]?.[0]).toEqual({
      timeoutMs: 120_000,
      ttlMs: null,
      snapshotId: SNAPSHOT_REQUEST_ID,
    });
    expect(secondSnapshot.mock.calls[0]?.[0]).toEqual({
      timeoutMs: 120_000,
      ttlMs: null,
      snapshotId: SNAPSHOT_REQUEST_ID,
    });
  });

  describe("a tar session restoring a directory snapshot", () => {
    const directorySnapshot = new TextEncoder().encode(
      'MODAL_SANDBOX_DIR_SNAPSHOT_V1\n{"snapshot_id":"im-dir","workspace_persistence":"snapshot_directory"}',
    );
    const hydrating = (persistence: Persistence, fail = false) => {
      const session = fakeSession(persistence, {
        snapshotDirectory: async () => ({ imageId: "im-next" }),
      });
      const modes: string[] = [];
      return {
        modes,
        session: Object.assign(session, {
          hydrateWorkspace: async (_data: Uint8Array) => {
            modes.push(session.state.workspacePersistence);
            if (fail) throw new Error("mount failed");
          },
        }),
      };
    };

    test("mounts it in the snapshot's mode and saves tars afterwards", async () => {
      const { session, modes } = hydrating("tar");
      installOpenGeniModalSnapshotPolicy(session);

      await session.hydrateWorkspace(directorySnapshot);

      expect(modes).toEqual(["snapshot_directory"]);
      expect(session.state.workspacePersistence).toBe("tar");
    });

    test("stays a tar session when the mount fails", async () => {
      const { session } = hydrating("tar", true);
      installOpenGeniModalSnapshotPolicy(session);

      await expect(session.hydrateWorkspace(directorySnapshot)).rejects.toThrow("mount failed");

      expect(session.state.workspacePersistence).toBe("tar");
    });

    test("hydrates a tar archive as a tar session", async () => {
      const { session, modes } = hydrating("tar");
      installOpenGeniModalSnapshotPolicy(session);

      await session.hydrateWorkspace(new TextEncoder().encode("a tar archive"));

      expect(modes).toEqual(["tar"]);
    });

    test("leaves a directory session as it is", async () => {
      const { session, modes } = hydrating("snapshot_directory");
      installOpenGeniModalSnapshotPolicy(session);

      await session.hydrateWorkspace(directorySnapshot);

      expect(modes).toEqual(["snapshot_directory"]);
      expect(session.state.workspacePersistence).toBe("snapshot_directory");
    });
  });

  test("leaves tar persistence unchanged", async () => {
    const session = fakeSession("tar");
    const originalPersistWorkspace = session.persistWorkspace;

    installOpenGeniModalSnapshotPolicy(session);
    installOpenGeniModalSnapshotPolicy(session);
    await session.persistWorkspace();

    expect(originalPersistWorkspace).toHaveBeenCalledTimes(1);
  });

  test("adds the missing directory capability required by workspace skill discovery", async () => {
    const root = await mkdtemp(join(tmpdir(), "opengeni-modal-skills-"));
    try {
      const { session, read } = fakeModalFilesystemSession(root);
      const searchPaths = [{ path: ".agents/skills", source: ".agents/skills" }];

      await expect(
        discoverWorkspaceSkills(session as unknown as SandboxSessionLike, searchPaths),
      ).rejects.toThrow(
        "Workspace skill discovery requires sandbox listDir() and readFile() support",
      );

      installOpenGeniModalSnapshotPolicy(session);
      expect(session.readFile).toBe(read);
      expect(typeof (session as unknown as SandboxSessionLike).listDir).toBe("function");
      await mkdir(join(root, ".agents/skills"), { recursive: true });
      const listDir = (session as unknown as Required<Pick<SandboxSessionLike, "listDir">>).listDir;
      await expect(listDir({ path: join(root, ".agents/skills") })).resolves.toEqual([]);
      await expect(listDir({ path: join(tmpdir(), "outside-workspace") })).rejects.toThrow(
        "outside the workspace root",
      );
      await expect(
        discoverWorkspaceSkills(session as unknown as SandboxSessionLike, searchPaths),
      ).resolves.toEqual([]);

      await mkdir(join(root, ".agents/skills/release"), { recursive: true });
      await writeFile(
        join(root, ".agents/skills/release/SKILL.md"),
        "---\nname: release\ndescription: Prepare a safe release.\n---\n",
      );
      await expect(
        discoverWorkspaceSkills(session as unknown as SandboxSessionLike, searchPaths),
      ).resolves.toEqual([
        expect.objectContaining({
          name: "release",
          description: "Prepare a safe release.",
          path: ".agents/skills/release/SKILL.md",
        }),
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("preserves a provider-native listDir implementation", () => {
    const listDir = mock(async () => []);
    const session = Object.assign(fakeSession("tar"), { listDir });

    installOpenGeniModalSnapshotPolicy(session);

    expect(session.listDir).toBe(listDir);
  });

  test("compatibility listing observes delayed commands through the original bound stdin and injected runner", async () => {
    const root = await mkdtemp(join(tmpdir(), "opengeni-modal-list-pages-"));
    try {
      const { session, pages } = fakeModalFilesystemSession(root);
      const originalExec = session.execCommand.bind(session);
      let starts = 0;
      let reads = 0;
      let runners = 0;
      let terminal = "";
      const activeProcesses = new Map<number, unknown>();
      session.execCommand = async (args) => {
        terminal = await originalExec(args);
        starts++;
        const receipt = "Process running with session ID 900\n\nOutput:\n";
        pages.set(receipt, {
          stdout: "",
          stderr: "",
          exitCode: null,
          sessionId: 900,
          wallTimeSeconds: 0,
        });
        activeProcesses.set(900, {});
        return receipt;
      };
      const withStdin = Object.assign(session, {
        activeProcesses,
        writeStdin: async ({ sessionId, chars }: { sessionId: number; chars?: string }) => {
          expect(sessionId).toBe(900);
          expect(chars).toBe("");
          reads++;
          activeProcesses.delete(sessionId);
          return terminal;
        },
      });
      installOpenGeniModalSnapshotPolicy(withStdin);
      // Later command decoration must not replace the captured matching pair.
      withStdin.writeStdin = async () => {
        throw new Error("decorated stdin must not observe SDK setup aliases");
      };
      await mkdir(join(root, "skills"));
      const listDir = (
        withStdin as unknown as import("../src/sandbox/channel-a/types").ChannelASession
      ).listDir!;
      await expect(
        listDir({ path: join(root, "skills") }, async (original, args) => {
          runners++;
          return await executeSynchronousCommand(original, args);
        }),
      ).resolves.toEqual([]);
      expect(starts).toBeGreaterThanOrEqual(1);
      expect(reads).toBe(starts);
      expect(runners).toBe(starts);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("turns Modal's exact completed-exec stdin race into an ordinary terminal poll", async () => {
    const terminal = [
      "Chunk ID: terminal",
      "Wall time: 0.001 seconds",
      "Process exited with code 0",
      "Output:",
      "done",
    ].join("\n");
    const writeStdin = mock(async (args: { sessionId: number; chars?: string }) => {
      if (args.chars) {
        throw Object.assign(new Error("typed Modal completion"), {
          name: "ClientError",
          path: "/modal.task_command_router.TaskCommandRouter/TaskExecStdinWrite",
          code: 9,
          details:
            "Exec has already completed; stdin is no longer accepting writes (Error code: 55IXOOXA)",
        });
      }
      return terminal;
    });
    const session = Object.assign(fakeSession("tar"), {
      writeStdin,
      activeProcesses: new Map([[7, {}]]),
    });

    installOpenGeniModalSnapshotPolicy(session);

    await expect(session.writeStdin({ sessionId: 7, chars: "input" })).resolves.toBe(terminal);
    expect(writeStdin.mock.calls).toEqual([
      [{ sessionId: 7, chars: "input" }],
      [{ sessionId: 7, chars: "" }],
    ]);
  });

  test("rotates only the stuck turn exec-start transport", async () => {
    const originalDetach = mock(() => {});
    let rejectExec!: (error: Error) => void;
    let markExecStarted!: () => void;
    const execStarted = new Promise<void>((resolve) => {
      markExecStarted = resolve;
    });
    const execResult = new Promise<string>((_resolve, reject) => {
      rejectExec = reject;
    });
    const execCommand = mock(async () => {
      markExecStarted();
      return await execResult;
    });
    const dedicatedDetach = mock(() => {
      rejectExec(new Error("command-router closed"));
    });
    const dedicated = { detach: dedicatedDetach };
    const replacementDetach = mock(() => {});
    const replacement = { detach: replacementDetach };
    let attaches = 0;
    const fromId = mock(async (_sandboxId: string) => {
      attaches += 1;
      return attaches === 1 ? dedicated : replacement;
    });
    const session = Object.assign(fakeSession("tar", { detach: originalDetach }), {
      modal: {
        version: () => "0.9.0",
        sandboxes: { fromId },
      },
      state: {
        ...fakeSession("tar").state,
        sandboxId: "sb-exact",
      },
      execCommand,
    });

    installOpenGeniModalSnapshotPolicy(session);
    const invocation = session
      .execCommand({ cmd: "sleep 60 # /tmp/opengeni-turn-shell/exact-token" })
      .catch((error) => error);
    await execStarted;
    const cancelPending = (
      session as typeof session & {
        cancelPendingExecCommand(): Promise<void>;
      }
    ).cancelPendingExecCommand;
    const first = cancelPending();
    const second = cancelPending();
    await Promise.all([first, second]);

    expect(await invocation).toBeInstanceOf(Error);
    expect(fromId).toHaveBeenCalledTimes(2);
    expect(fromId.mock.calls).toEqual([["sb-exact"], ["sb-exact"]]);
    expect(originalDetach).not.toHaveBeenCalled();
    expect(dedicatedDetach).toHaveBeenCalledTimes(1);
    expect(session.sandbox).toBe(replacement);
    expect(replacementDetach).not.toHaveBeenCalled();
  });

  test("preserves unknown terminal observation after typed completion cleanup fails", async () => {
    let call = 0;
    const writeStdin = mock(async () => {
      call += 1;
      if (call === 1) {
        throw Object.assign(new Error("typed Modal completion"), {
          name: "ClientError",
          path: "/modal.task_command_router.TaskCommandRouter/TaskExecStdinWrite",
          code: 9,
          details: "Exec has already completed; stdin is no longer accepting writes",
        });
      }
      throw new Error("cleanup transport failed");
    });
    const session = Object.assign(fakeSession("tar"), {
      writeStdin,
      activeProcesses: new Map([[11, {}]]),
    });

    installOpenGeniModalSnapshotPolicy(session);

    await expect(session.writeStdin({ sessionId: 11, chars: "input" })).rejects.toThrow(
      "observation unavailable",
    );
    call = 0;
    await expect(
      new SandboxChannelAService({ session }).ptyWrite(
        { ptyId: "uncertain-pty", data: "input" },
        11,
        "input",
      ),
    ).rejects.toBeInstanceOf(ModalProcessObservationUnavailableError);
    const terminal = new SandboxChannelAService({ session });
    call = 0;
    await expect(
      terminal.ptyResize({ ptyId: "uncertain-pty", cols: 80, rows: 24 }, 11),
    ).rejects.toBeInstanceOf(ModalProcessObservationUnavailableError);
    call = 0;
    await expect(terminal.ptyClose({ ptyId: "uncertain-pty" }, 11)).rejects.toBeInstanceOf(
      ModalProcessObservationUnavailableError,
    );
  });

  test("does not reinterpret other Modal or untyped stdin failures as terminal proof", async () => {
    const exact = {
      name: "ClientError",
      path: "/modal.task_command_router.TaskCommandRouter/TaskExecStdinWrite",
      code: 9,
      details: "Exec has already completed; stdin is no longer accepting writes",
    };
    expect(isModalExecAlreadyCompletedError(exact)).toBe(true);
    expect(isModalExecAlreadyCompletedError({ ...exact, code: 14 })).toBe(false);
    expect(isModalExecAlreadyCompletedError({ ...exact, path: "/other/TaskExecStdinWrite" })).toBe(
      false,
    );
    expect(isModalExecAlreadyCompletedError({ ...exact, details: "Sandbox is paused" })).toBe(
      false,
    );
    expect(isModalExecAlreadyCompletedError(new Error(exact.details))).toBe(false);

    const failure = Object.assign(new Error("wrong Modal precondition"), {
      ...exact,
      details: "The exec does not expose stdin",
    });
    const writeStdin = mock(async () => {
      throw failure;
    });
    const session = Object.assign(fakeSession("tar"), {
      writeStdin,
      activeProcesses: new Map([[13, {}]]),
    });
    installOpenGeniModalSnapshotPolicy(session);

    await expect(session.writeStdin({ sessionId: 13, chars: "input" })).rejects.toBe(failure);
    expect(writeStdin).toHaveBeenCalledTimes(1);
  });

  test("fails closed on an unsupported SDK or native session shape", () => {
    expect(() =>
      installOpenGeniModalSnapshotPolicy(
        fakeSession("snapshot_filesystem", { snapshotFilesystem: async () => undefined }, "0.7.6"),
      ),
    ).toThrow("requires modal@0.9.0");
    expect(() =>
      installOpenGeniModalSnapshotPolicy(fakeSession("snapshot_filesystem", {})),
    ).toThrow("snapshot_filesystem persistence is unavailable");
  });
});
