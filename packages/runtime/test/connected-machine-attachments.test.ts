import { describe, expect, test } from "bun:test";
import { MockAgentResponder, SelfhostedSession } from "../src/sandbox";
import {
  materializeSandboxFileDownloads,
  sandboxFileDownloadFailureNote,
  type SandboxFileDownload,
} from "../src/sandbox-setup/file-downloads";

const WINDOWS_ROOT = "C:/Users/user/Prosjekt æøå";
const LINUX_ROOT = "/home/user/project";

function machine(workspaceRoot: string) {
  const mock = new MockAgentResponder();
  const commands: { cmd: string; workdir?: string }[] = [];
  const session = Object.assign(
    new SelfhostedSession({
      workspaceId: "11111111-1111-1111-1111-111111111111",
      agentId: "agent-abc",
      connectionInstanceId: "22222222-2222-4222-8222-222222222222",
      relay: { host: "relay.test", port: 443, tls: true },
      controlRpc: mock,
      workspaceRoot,
    }),
    {
      exec: async (command: { cmd: string; workdir?: string }) => {
        commands.push(command);
        return { output: "", exitCode: 0 };
      },
    },
  );
  return { mock, commands, session: session as any };
}

function attachment(fileId: string, sizeBytes: number): SandboxFileDownload {
  return {
    fileId,
    mountPath: `.opengeni/files/${fileId}`,
    filename: "Tegning 1 æøå.pdf",
    url: "https://storage.example/file?sig=secret",
    sizeBytes,
    sha256: "a".repeat(64),
  };
}

const files = [attachment("small", 12), attachment("large", 40_000_000)];

describe("attachments on a Connected Machine", () => {
  test("Windows gets no command, and every file is reported at its Windows path", async () => {
    const { mock, commands, session } = machine(WINDOWS_ROOT);
    const events: any[] = [];
    const { failures } = await materializeSandboxFileDownloads(session, files, {
      sandboxBackend: "selfhosted",
      onRuntimeEvent: (event) => events.push(event),
    });

    const reason = "Files can't be copied to a Windows machine yet";
    expect(failures).toEqual(
      ["small", "large"].map((fileId) => ({
        fileId,
        filename: "Tegning 1 æøå.pdf",
        path: `${WINDOWS_ROOT}/.opengeni/files/${fileId}/Tegning 1 æøå.pdf`,
        reason,
      })),
    );
    expect(commands).toEqual([]);
    expect(mock.requests).toEqual([]);
    const failed = events.filter((event) => event.type === "sandbox.operation.failed");
    expect(failed.map(({ payload }) => [payload.path, payload.error])).toEqual(
      failures.map((failure) => [failure.path, reason]),
    );
  });

  test("a POSIX machine downloads files of every size with the verified command", async () => {
    const { commands, session } = machine(LINUX_ROOT);
    const { failures } = await materializeSandboxFileDownloads(session, files, {
      sandboxBackend: "selfhosted",
    });
    expect(failures).toEqual([]);
    expect(commands).toHaveLength(2);
    for (const { cmd, workdir } of commands) {
      expect(cmd).toContain("curl --fail");
      expect(cmd).toContain("a".repeat(64));
      expect(workdir).toBe(LINUX_ROOT);
    }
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
