import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { applyDiff } from "@openai/agents";
import {
  Manifest,
  SandboxPathResolutionError,
  SandboxProviderError,
  SandboxWorkspaceReadNotFoundError,
} from "@openai/agents/sandbox";
import { DockerSandboxSession, UnixLocalSandboxClient } from "@openai/agents/sandbox/local";
import { DaytonaSandboxSession } from "@openai/agents-extensions/sandbox/daytona";
import { ModalSandboxSession } from "@openai/agents-extensions/sandbox/modal";
import { ErrorCode } from "@opengeni/agent-proto";
import { testSettings } from "@opengeni/testing/settings";
import { FileNotFoundError, SandboxNotRunningError, TimeoutError } from "e2b";
import { SandboxFilesystemNotFoundError, SandboxFilesystemPermissionError } from "modal";
import { buildAgentCapabilities } from "../src/index";
import {
  MockAgentResponder,
  type RoutableBackendSession,
  RoutingSandboxSession,
  SelfhostedSession,
} from "../src/sandbox";
import { isCallerRequestRejection } from "../src/sandbox/operation-purpose";
import { installOpenGeniModalSnapshotPolicy } from "../src/sandbox/providers/modal/session-policy";
import { agentErrorToControlError } from "../src/sandbox/selfhosted/control-rpc";
import { setSelfhostedApplyDiff } from "../src/sandbox/selfhosted/session/apply-diff";

const HELD = "one\ntwo\n";
const BAD_CONTEXT = "Invalid Context 0:\nabsent";

type Editor = Record<
  "createFile" | "updateFile" | "deleteFile",
  (operation: { path: string; diff?: string }) => Promise<unknown>
>;

function routed(session: unknown, kind: string) {
  const outcomes: string[] = [];
  const proxy = new RoutingSandboxSession({
    readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
    resolveActiveBackend: async () => ({
      session: session as RoutableBackendSession,
      sandboxId: null,
      kind,
    }),
    onOperation: ({ op, outcome }) => outcomes.push(`${op}:${outcome}`),
  });
  return { proxy, outcomes };
}

async function messageOf(run: Promise<unknown>): Promise<string> {
  return await run.then(
    () => "applied",
    (error: unknown) => (error as Error).message,
  );
}

/** The three caller mistakes against a workspace that holds only `held.txt`. */
async function callerMistakes(session: unknown, kind: string, runAs?: string) {
  const { proxy, outcomes } = routed(session, kind);
  const editor = proxy.createEditor(runAs) as Editor;
  const messages = [
    await messageOf(editor.updateFile({ path: "held.txt", diff: "@@\n-absent\n+new" })),
    await messageOf(editor.updateFile({ path: "missing.txt", diff: "@@\n-one\n+new" })),
    await messageOf(editor.createFile({ path: "held.txt", diff: "+new" })),
  ];
  return { messages, outcomes };
}

const ALL_REJECTED = [
  "editor.updateFile:rejected",
  "editor.updateFile:rejected",
  "editor.createFile:rejected",
];

function connectedMachine(files: Record<string, string>, responder?: unknown) {
  return new SelfhostedSession({
    workspaceId: "11111111-1111-4111-8111-111111111111",
    agentId: "synthetic-agent",
    connectionInstanceId: "22222222-2222-4222-8222-222222222222",
    workspaceRoot: "/workspace",
    controlRpc: (responder ?? new MockAgentResponder({ files })) as never,
    relay: { host: "relay.test", port: 443, tls: true },
    epoch: 1,
  });
}

function modal(files: Map<string, string>) {
  const exited = (code: number) => ({
    stdout: new ReadableStream(),
    stderr: new ReadableStream({ start: (controller) => controller.close() }),
    wait: async () => code,
  });
  const session = new ModalSandboxSession({
    state: { workspacePersistence: "tar", manifest: { root: "/workspace", extraPathGrants: [] } },
    modal: { version: () => "0.9.0" },
    app: {},
    sandbox: {
      exec: async (argv: string[]) => {
        const probed = argv[0] === "test" ? argv[2] : /^test -e '([^']*)'/.exec(argv[2] ?? "")?.[1];
        return exited(files.has(probed ?? "") ? 0 : 1);
      },
      filesystem: {
        readBytes: async (path: string) => {
          const text = files.get(path);
          if (text === undefined) throw new SandboxFilesystemNotFoundError(`${path}: not found`);
          return new TextEncoder().encode(text);
        },
        writeBytes: async (bytes: Uint8Array, path: string) => {
          files.set(path, new TextDecoder().decode(bytes));
        },
      },
    },
  } as never);
  return installOpenGeniModalSnapshotPolicy(session);
}

beforeAll(() => setSelfhostedApplyDiff(applyDiff));

describe("an edit the caller got wrong counts as rejected, not failed", () => {
  test("connected machine", async () => {
    const { messages, outcomes } = await callerMistakes(
      connectedMachine({ "/workspace/held.txt": HELD }),
      "selfhosted",
    );
    expect(outcomes).toEqual(ALL_REJECTED);
    expect(messages[0]).toBe(BAD_CONTEXT);
    expect(messages[2]).toBe("selfhosted createFile: file already exists: held.txt");
  });

  test("Modal, with unchanged text for the model", async () => {
    const session = modal(new Map([["/workspace/held.txt", HELD]]));
    const { messages, outcomes } = await callerMistakes(session, "modal");
    expect(outcomes).toEqual(ALL_REJECTED);
    expect(messages).toEqual([
      BAD_CONTEXT,
      "/workspace/missing.txt: not found",
      "Cannot create file because it already exists: /workspace/held.txt",
    ]);

    const { proxy } = routed(session, "modal");
    const [filesystem] = buildAgentCapabilities(testSettings(), [], {
      structuredToolTransport: false,
      supportsImageInput: true,
    });
    const tool = (filesystem as any)
      .bind(proxy)
      .tools()
      .find((candidate: { name?: string }) => candidate.name === "apply_patch");
    const patch = [
      "*** Begin Patch",
      "*** Add File: held.txt",
      "+new",
      "*** Update File: missing.txt",
      "@@",
      "-one",
      "+new",
      "*** End Patch",
    ].join("\n");
    const output = String(
      await tool.invoke(undefined, JSON.stringify({ patch }), { toolCall: { callId: "patch" } }),
    );
    expect(output).toBe(
      [
        "Add held.txt failed: Cannot create file because it already exists: /workspace/held.txt",
        "Update missing.txt failed: /workspace/missing.txt: not found",
      ].join("\n"),
    );
  });

  describe("local", () => {
    let session: Awaited<ReturnType<UnixLocalSandboxClient["create"]>>;
    beforeAll(async () => {
      session = await new UnixLocalSandboxClient().create(new Manifest());
      const editor = session.createEditor();
      await editor.createFile({ type: "create_file", path: "held.txt", diff: "+one\n+two\n+" });
    });
    afterAll(async () => {
      await rm(session.state.workspaceRootPath, { recursive: true, force: true });
    });

    test("the three mistakes, and a delete of a missing file", async () => {
      const { outcomes, messages } = await callerMistakes(session, "local");
      expect(outcomes).toEqual(ALL_REJECTED);
      expect(messages[0]).toBe(BAD_CONTEXT);
      const deletion = routed(session, "local");
      await messageOf((deletion.proxy.createEditor() as Editor).deleteFile({ path: "gone.txt" }));
      expect(deletion.outcomes).toEqual(["editor.deleteFile:rejected"]);
    });

    test("a parent that is a file stays a failure", async () => {
      const { proxy, outcomes } = routed(session, "local");
      const editor = proxy.createEditor() as Editor;
      await messageOf(editor.createFile({ path: "held.txt/child.txt", diff: "+new" }));
      expect(outcomes).toEqual(["editor.createFile:failed"]);
    });
  });

  test("Docker's in-container editor", async () => {
    const session = Object.assign(Object.create(DockerSandboxSession.prototype), {
      resolveContainerFilesystemPath: (path: string) => `/workspace/${path}`,
      pathExists: async (path: string) => path === "held.txt",
      readDockerFileAs: async (path: string) => {
        if (path === "/workspace/held.txt") return Buffer.from(HELD);
        throw new SandboxWorkspaceReadNotFoundError(
          `DockerSandboxClient path does not exist: ${path}`,
          { path },
        );
      },
    });
    const { messages, outcomes } = await callerMistakes(session, "docker", "agent");
    expect(outcomes).toEqual(ALL_REJECTED);
    expect(messages).toEqual([
      BAD_CONTEXT,
      "DockerSandboxClient path does not exist: /workspace/missing.txt",
      "Cannot create file because it already exists: /workspace/held.txt",
    ]);
  });

  test("Daytona, whose in-box check answers for the file", async () => {
    const daytona = (answer: { exitCode: number; result: string }) => {
      const session = new DaytonaSandboxSession({
        state: { manifest: { root: "/workspace", extraPathGrants: [] }, environment: {} },
        sandbox: { process: { executeCommand: async () => answer } },
      } as never);
      return Object.assign(session, { remotePathResolver: async (path: string) => path });
    };
    const update = async (answer: { exitCode: number; result: string }) => {
      const { proxy, outcomes } = routed(daytona(answer), "daytona");
      const message = await messageOf(
        (proxy.createEditor() as Editor).updateFile({ path: "missing.txt", diff: "@@\n-a\n+b" }),
      );
      return { message, outcomes };
    };
    const result = "not a regular file: /workspace/missing.txt";
    expect(await update({ exitCode: 112, result })).toEqual({
      message: result,
      outcomes: ["editor.updateFile:rejected"],
    });
    // The same words with another exit are not the check's answer.
    expect((await update({ exitCode: 1, result })).outcomes).toEqual(["editor.updateFile:failed"]);
  });

  test("E2B's file API answer", () => {
    const error = new FileNotFoundError("path '/workspace/missing.txt' does not exist");
    expect(isCallerRequestRejection("editor.updateFile", error)).toBe(true);
  });
});

describe("a sandbox or connection fault during an edit stays a failure", () => {
  const controlError = (code: ErrorCode, message: string) =>
    agentErrorToControlError({ code, message, retryable: false, detail: {} } as never);
  const errno = (code: string, syscall: string) =>
    Object.assign(new Error(`${code}: no such file or directory, ${syscall}`), { code, syscall });

  test.each<[string, unknown]>([
    [
      "an offline machine",
      controlError(ErrorCode.ERROR_CODE_AGENT_OFFLINE, "machine not found: No such file"),
    ],
    ["a machine timeout", controlError(ErrorCode.ERROR_CODE_TIMEOUT, "file not found in time")],
    ["a machine permission error", controlError(ErrorCode.ERROR_CODE_OS, "Permission denied")],
    ["a machine 'not found' without the code", controlError(ErrorCode.ERROR_CODE_OS, "not found")],
    ["a local permission error", errno("EACCES", "open")],
    ["a missing provider program", errno("ENOENT", "spawn docker")],
    ["a missing provider socket", errno("ENOENT", "connect")],
    ["a Modal permission error", new SandboxFilesystemPermissionError("denied: not found")],
    ["a stopped E2B sandbox", new SandboxNotRunningError("sandbox was not found")],
    ["an E2B timeout", new TimeoutError("file not found before the deadline")],
    [
      "a vanished sandbox behind a generic 404",
      Object.assign(new SandboxProviderError("sandbox not found", {}), { status: 404 }),
    ],
    ...["blaxel", "cloudflare"].map((provider): [string, unknown] => [
      `a ${provider} 404 that may be the sandbox`,
      new SandboxWorkspaceReadNotFoundError("sandbox path not found", { provider }),
    ]),
    ["patch text without the code", new Error(BAD_CONTEXT)],
    ["a move whose cleanup failed", new Error("cleanup", { cause: errno("ENOENT", "open") })],
  ])("%s", async (_name, error) => {
    const session = {
      createEditor: () => ({
        createFile: () => Promise.reject(error),
        updateFile: () => Promise.reject(error),
        deleteFile: () => Promise.reject(error),
      }),
    };
    const { proxy, outcomes } = routed(session, "modal");
    const editor = proxy.createEditor() as Editor;
    for (const op of ["createFile", "updateFile", "deleteFile"] as const) {
      await expect(editor[op]({ path: "a.txt", diff: "" })).rejects.toBe(error as Error);
    }
    expect(outcomes).toEqual([
      "editor.createFile:failed",
      "editor.updateFile:failed",
      "editor.deleteFile:failed",
    ]);
  });

  test("a refused path is still rejected, and an edit code on another operation is not", () => {
    const refused = new SandboxPathResolutionError("workspace escape");
    expect(isCallerRequestRejection("editor.updateFile", refused)).toBe(true);
    const misfit = Object.assign(new Error(BAD_CONTEXT), { code: "patch_does_not_apply" });
    expect(isCallerRequestRejection("writeFile", misfit)).toBe(false);
    expect(isCallerRequestRejection("materializeEntry", misfit)).toBe(false);
  });

  test("only the applier's own refusals carry the code", () => {
    const thrown = (run: () => unknown): { code?: unknown } => {
      try {
        run();
      } catch (error) {
        return error as { code?: unknown };
      }
      throw new Error("expected a refusal");
    };
    for (const [diff, mode] of [
      ["@@\n-absent", "default"],
      ["@@\n-absent\n*** End of File", "default"],
      ["?bad", "default"],
      ["bad", "create"],
    ] as const) {
      expect(thrown(() => applyDiff(HELD, diff, mode)).code).toBe("patch_does_not_apply");
    }
    expect(thrown(() => applyDiff(undefined as never, "@@\n-a")).code).toBeUndefined();
  });
});
