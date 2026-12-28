import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  type ControlRequest,
  type ControlResponse,
  ErrorCode,
  FsEntryKind,
} from "@opengeni/agent-proto";
import {
  type ControlRpc,
  MockAgentResponder,
  RoutingSandboxSession,
  SelfhostedSession,
  timeoutControlResponse,
} from "../src/sandbox";
import { SELFHOSTED_PLACED_FILE_MAX_BYTES } from "../src/sandbox/selfhosted/session/place-file";
import {
  materializeSandboxFileDownloads,
  sandboxFileDownloadFailureNote,
  type SandboxFileDownload,
} from "../src/sandbox-setup/file-downloads";

const WINDOWS_ROOT = "C:/Users/Test User/Prosjekt æøå";
const LINUX_ROOT = "/home/user/project";

function sessionOn(controlRpc: ControlRpc, workspaceRoot: string): SelfhostedSession {
  return new SelfhostedSession({
    workspaceId: "11111111-1111-1111-1111-111111111111",
    agentId: "agent-abc",
    connectionInstanceId: "22222222-2222-4222-8222-222222222222",
    relay: { host: "relay.test", port: 443, tls: true },
    controlRpc,
    workspaceRoot,
    retryClock: { sleep: async () => undefined, jitter: () => 0 },
  });
}

function attachment(content: Uint8Array, filename = "Tegning 1 æøå.pdf"): SandboxFileDownload {
  return {
    fileId: "file-1",
    mountPath: ".opengeni/files/file-1",
    filename,
    url: "https://storage.example/file?sig=secret",
    read: async () => content,
    sizeBytes: content.byteLength,
    sha256: createHash("sha256").update(content).digest("hex"),
  };
}

const operations = (mock: MockAgentResponder) => mock.requests.map(({ req }) => req.op!.$case);

/** Answers some requests itself and passes the rest to the machine. */
function intercept(
  mock: MockAgentResponder,
  answer: (req: ControlRequest) => Promise<ControlResponse | undefined>,
): ControlRpc {
  return {
    request: async (subject, req, options) =>
      (await answer(req)) ?? (await mock.request(subject, req, options)),
  };
}

describe("attachments on a Connected Machine", () => {
  test.each([WINDOWS_ROOT, LINUX_ROOT])(
    "a small file reaches %s through file operations, without a shell command",
    async (root) => {
      const mock = new MockAgentResponder();
      const content = new TextEncoder().encode("hello æøå");
      const events: any[] = [];
      const result = await materializeSandboxFileDownloads(
        sessionOn(mock, root) as any,
        [attachment(content)],
        { sandboxBackend: "selfhosted", onRuntimeEvent: (event) => events.push(event) },
      );

      const target = `${root}/.opengeni/files/file-1/Tegning 1 æøå.pdf`;
      expect(result.failures).toEqual([]);
      expect(mock.fileText(target)).toBe("hello æøå");
      expect(events.map((event) => event.type)).toEqual([
        "sandbox.operation.started",
        "sandbox.operation.completed",
      ]);
      expect(events[0].payload.path).toBe(target);
      expect(operations(mock).filter((op) => op !== "fsStat")).toEqual(["fsWrite", "fsMove"]);
      const write = mock.requests.find(({ req }) => req.op?.$case === "fsWrite")!.req.op!;
      if (write.$case !== "fsWrite") throw new Error("expected fsWrite");
      // Beside the target, so the rename stays on one volume.
      expect(write.fsWrite.path).toStartWith(`${root}/.opengeni/files/file-1/.opengeni-`);
      expect(write.fsWrite.mode).toBe(0o400);
    },
  );

  test("the largest small file is written; one byte more is not sent and leaves nothing", async () => {
    const mock = new MockAgentResponder();
    const session = sessionOn(mock, WINDOWS_ROOT);
    const largest = new Uint8Array(SELFHOSTED_PLACED_FILE_MAX_BYTES).fill(7);
    expect(
      (await materializeSandboxFileDownloads(session as any, [attachment(largest)])).failures,
    ).toEqual([]);

    mock.requests.length = 0;
    const over = attachment(new Uint8Array(SELFHOSTED_PLACED_FILE_MAX_BYTES + 1), "over.pdf");
    const { failures } = await materializeSandboxFileDownloads(session as any, [over]);
    expect(failures.map(({ reason }) => reason)).toEqual([
      "Only files up to 1000 KiB are copied to a Windows machine",
    ]);
    expect(mock.requests).toEqual([]);
  });

  test("a larger file on a POSIX machine keeps the verified download command", async () => {
    const commands: string[] = [];
    const session = Object.assign(sessionOn(new MockAgentResponder(), LINUX_ROOT), {
      exec: async ({ cmd }: { cmd: string }) => {
        commands.push(cmd);
        return { output: "", exitCode: 0 };
      },
    });
    const over = attachment(new Uint8Array(SELFHOSTED_PLACED_FILE_MAX_BYTES + 1), "over.pdf");
    expect((await materializeSandboxFileDownloads(session as any, [over])).failures).toEqual([]);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("curl --fail");
  });

  test("repeating a delivery leaves an identical file alone and repairs a changed one", async () => {
    const mock = new MockAgentResponder();
    const session = sessionOn(mock, WINDOWS_ROOT);
    const file = attachment(new TextEncoder().encode("right"));
    await materializeSandboxFileDownloads(session as any, [file]);
    mock.requests.length = 0;
    await materializeSandboxFileDownloads(session as any, [file]);
    expect(operations(mock)).not.toContain("fsWrite");

    const target = `${WINDOWS_ROOT}/.opengeni/files/file-1/${file.filename}`;
    await session.writeFile({ path: target, content: "wrong" });
    await materializeSandboxFileDownloads(session as any, [file]);
    expect(mock.fileText(target)).toBe("right");
  });

  test("a corrupt stored file is never written", async () => {
    const mock = new MockAgentResponder();
    const file = {
      ...attachment(new TextEncoder().encode("right")),
      read: async () => new TextEncoder().encode("wrong"),
    };
    const { failures } = await materializeSandboxFileDownloads(
      sessionOn(mock, WINDOWS_ROOT) as any,
      [file],
    );
    expect(failures[0]?.reason).toContain("failed size or SHA-256 verification");
    expect(operations(mock)).not.toContain("fsWrite");
  });

  test("a lost answer is recovered without a second file", async () => {
    const mock = new MockAgentResponder();
    let lost = 0;
    const rpc = intercept(mock, async (req) => {
      if (req.op?.$case !== "fsMove" || lost++ > 0) return undefined;
      await mock.request("agent.ws.agent.rpc", req, { timeoutMs: 1 });
      return timeoutControlResponse(req);
    });
    const file = attachment(new TextEncoder().encode("right"));
    const { failures } = await materializeSandboxFileDownloads(
      sessionOn(rpc, WINDOWS_ROOT) as any,
      [file],
    );
    expect(failures).toEqual([]);
    expect(mock.fileText(`${WINDOWS_ROOT}/.opengeni/files/file-1/${file.filename}`)).toBe("right");
    expect(operations(mock).filter((op) => op === "fsWrite")).toHaveLength(1);
  });

  test("a target another program holds open fails with the reason and no leftover", async () => {
    const mock = new MockAgentResponder();
    const rpc = intercept(mock, async (req) =>
      req.op?.$case === "fsMove"
        ? {
            ...timeoutControlResponse(req),
            error: {
              code: ErrorCode.ERROR_CODE_OS,
              message: "move: Access is denied. (os error 5)",
              retryable: false,
              detail: {},
            },
          }
        : undefined,
    );
    const { failures } = await materializeSandboxFileDownloads(
      sessionOn(rpc, WINDOWS_ROOT) as any,
      [attachment(new TextEncoder().encode("right"))],
    );
    expect(failures[0]?.reason).toContain("Access is denied");
    expect(operations(mock).slice(-2)).toEqual(["fsWrite", "fsRemove"]);
  });

  test("never writes through a linked directory", async () => {
    const mock = new MockAgentResponder();
    const rpc = intercept(mock, async (req) => {
      if (req.op?.$case !== "fsStat" || !req.op.fsStat.path.endsWith("/.opengeni")) return;
      const entry = {
        name: ".opengeni",
        path: req.op.fsStat.path,
        kind: FsEntryKind.FS_ENTRY_KIND_SYMLINK,
        size: "0",
        modifiedMs: "0",
        mode: 0,
      };
      return {
        requestId: req.requestId,
        error: undefined,
        result: { $case: "fsStat", fsStat: { exists: true, entry } },
      } as ControlResponse;
    });
    const { failures } = await materializeSandboxFileDownloads(
      sessionOn(rpc, WINDOWS_ROOT) as any,
      [attachment(new TextEncoder().encode("right"))],
    );
    expect(failures[0]?.reason).toContain("Refusing symlinked attachment directory");
    expect(operations(mock)).not.toContain("fsWrite");
  });

  test("a routed session writes on the active machine and leaves other backends to a command", async () => {
    const mock = new MockAgentResponder();
    const file = attachment(new TextEncoder().encode("right"));
    const routedTo = (session: unknown, kind: string) =>
      new RoutingSandboxSession({
        readPointer: async () => ({ activeSandboxId: "active", activeEpoch: 1 }),
        resolveActiveBackend: async () => ({ session: session as any, sandboxId: "active", kind }),
      });
    const machine = routedTo(sessionOn(mock, WINDOWS_ROOT), "selfhosted");
    expect(await machine.placeFile({ path: "a.txt", read: file.read! })).toBe(true);
    expect(mock.fileText(`${WINDOWS_ROOT}/a.txt`)).toBe("right");
    const managed = routedTo({}, "modal");
    expect(await managed.placeFile({ path: "a.txt", read: file.read! })).toBe(false);
  });

  test("the notice names the file, its id and another way to it", () => {
    expect(
      sandboxFileDownloadFailureNote([
        { fileId: "file-1", filename: "a.pdf", path: "x", reason: "too large" },
      ]),
    ).toBe(
      "These attached files could not be copied into the sandbox and are not in their mountDirectory:\n" +
        "- a.pdf (fileId=file-1): too large\n" +
        "If you need one, call files__files_get_download_url with its fileId and download it with the shell, or tell the user.",
    );
  });
});
