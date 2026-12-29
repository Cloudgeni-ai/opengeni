import { describe, expect, test } from "bun:test";
import { FileFetchOutcome } from "@opengeni/agent-proto";
import { createTurnToolCancellationController } from "../src/sandbox/turn-tool-cancellation";
import { SelfhostedControlError } from "../src/sandbox/selfhosted/control-rpc";
import type {
  DirectFileTransfers,
  DirectTransferRequest,
  DirectTransferState,
} from "../src/sandbox/selfhosted/direct-transfer";
import {
  materializeSandboxFileDownloads,
  type SandboxFileDownload,
} from "../src/sandbox-setup/file-downloads";

const ROOT = "C:/Users/user/Prosjekt æøå";
const SHA = "a".repeat(64);
const completed: DirectTransferState = {
  kind: "completed",
  sizeBytes: 12,
  sha256: SHA,
  outcome: FileFetchOutcome.FILE_FETCH_OUTCOME_CREATED,
};
const running: DirectTransferState = { kind: "running", transferredBytes: 5 };

function file(fileId: string, extra: Partial<SandboxFileDownload> = {}): SandboxFileDownload {
  return {
    fileId,
    mountPath: `.opengeni/files/${fileId}`,
    filename: "Tegning æøå.pdf",
    url: "https://storage.example/file?sig=secret-1",
    expiresAt: new Date(Date.now() + 60_000),
    sizeBytes: 12,
    sha256: SHA,
    ...extra,
  };
}

/** A machine whose transfers answer the given states in order, then the last. */
function machine(answers: (DirectTransferState | Error)[], supported = true) {
  const starts: { opId: string; url: string; request: DirectTransferRequest }[] = [];
  const cancelled: string[] = [];
  let active = 0;
  let mostActive = 0;
  const live = new Set<string>();
  const next = (opId: string): DirectTransferState => {
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (answer instanceof Error) throw answer;
    if (answer.kind !== "running" && live.delete(opId)) active -= 1;
    return answer;
  };
  const transfers: DirectFileTransfers = {
    directFileTransfers: async () => ({ fetch: supported, send: supported }),
    claimDirectFileTransfer: async () => true,
    startDirectFileTransfer: async (opId, request) => {
      if (request.$case !== "fileFetch") throw new Error("not a fetch");
      starts.push({ opId, url: request.fileFetch.url, request });
      if (!live.has(opId)) {
        live.add(opId);
        active += 1;
        mostActive = Math.max(mostActive, active);
      }
      return next(opId);
    },
    queryDirectFileTransfer: async (opId) => next(opId),
    cancelDirectFileTransfer: async (opId) => {
      cancelled.push(opId);
      return { kind: "cancelled" };
    },
  };
  const commands: unknown[] = [];
  const session = {
    state: { manifest: { root: ROOT } },
    exec: async (args: unknown) => {
      commands.push(args);
      return { output: "", exitCode: 0 };
    },
    withDirectFileFetches: async (work: (value: DirectFileTransfers) => Promise<unknown>) =>
      supported ? { result: await work(transfers) } : null,
  };
  return { session: session as never, starts, cancelled, commands, mostActive: () => mostActive };
}

const offline = () =>
  Object.assign(Object.create(SelfhostedControlError.prototype), {
    message: "offline",
    retryable: true,
  }) as SelfhostedControlError;

describe("files a machine downloads itself", () => {
  test("a Windows machine gets every file without a command, two at a time", async () => {
    const box = machine([running]);
    const files = ["a", "b", "c", "d", "e"].map((id) => file(id));
    let queries = 0;
    (box.session as { withDirectFileFetches: unknown }).withDirectFileFetches = async (
      work: (value: DirectFileTransfers) => Promise<unknown>,
    ) => {
      let active = 0;
      return {
        result: await work({
          directFileTransfers: async () => ({ fetch: true, send: true }),
          claimDirectFileTransfer: async () => true,
          startDirectFileTransfer: async (opId, request) => {
            active += 1;
            expect(active).toBeLessThanOrEqual(2);
            if (request.$case === "fileFetch")
              box.starts.push({ opId, url: request.fileFetch.url, request });
            return running;
          },
          queryDirectFileTransfer: async () => {
            queries += 1;
            active -= 1;
            return completed;
          },
          cancelDirectFileTransfer: async () => ({ kind: "cancelled" }),
        }),
      };
    };
    expect(await materializeSandboxFileDownloads(box.session, files)).toEqual({ failures: [] });
    expect(box.commands).toEqual([]);
    expect(queries).toBe(5);
    expect(box.starts[0]!.request).toEqual({
      $case: "fileFetch",
      fileFetch: {
        url: "https://storage.example/file?sig=secret-1",
        path: `${ROOT}/.opengeni/files/a/Tegning æøå.pdf`,
        size: "12",
        sha256: SHA,
        replace: true,
        createParents: true,
        within: ROOT,
        runAs: "",
      },
    });
  });

  test("a refused address is signed again, and no address reaches an event or failure", async () => {
    const refused: DirectTransferState = {
      kind: "failed",
      code: "TRANSFER_ADDRESS_REFUSED",
      message: "storage answered with status 403",
      httpStatus: 403,
    };
    const box = machine([refused, refused, completed]);
    const events: unknown[] = [];
    let signed = 1;
    const renewUrl = async () => ({
      url: `https://storage.example/file?sig=secret-${(signed += 1)}`,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const context = { onRuntimeEvent: (event: unknown) => void events.push(event) };
    expect(
      await materializeSandboxFileDownloads(box.session, [file("a", { renewUrl })], context),
    ).toEqual({ failures: [] });
    expect(box.starts.map(({ url }) => url.slice(-1))).toEqual(["1", "2", "3"]);
    expect(new Set(box.starts.map(({ opId }) => opId)).size).toBe(3);

    const dead = machine([refused]);
    const { failures } = await materializeSandboxFileDownloads(
      dead.session,
      [file("a", { renewUrl })],
      context,
    );
    expect(dead.starts).toHaveLength(4);
    expect(failures).toMatchObject([{ fileId: "a", reason: "storage answered with status 403" }]);
    expect(JSON.stringify([events, failures])).not.toContain("secret-");
  });

  test("unreachable storage gets a new address only once the old one has expired", async () => {
    const unreachable: DirectTransferState = {
      kind: "failed",
      code: "TRANSFER_STORAGE_UNREACHABLE",
      message: "connection reset",
      httpStatus: null,
    };
    for (const [expiresAt, starts] of [
      [new Date(Date.now() - 1), 2],
      [new Date(Date.now() + 60_000), 1],
    ] as const) {
      const box = machine([unreachable, completed]);
      const renewUrl = async () => ({ url: "https://storage.example/new", expiresAt: new Date() });
      await materializeSandboxFileDownloads(box.session, [file("a", { expiresAt, renewUrl })]);
      expect(box.starts).toHaveLength(starts);
    }
  });

  test("a lost connection and a restarted agent keep the same transfer", async () => {
    const box = machine([running, offline(), offline(), { kind: "unknown" }, running, completed]);
    expect(await materializeSandboxFileDownloads(box.session, [file("a")])).toEqual({
      failures: [],
    });
    expect(box.starts).toHaveLength(2);
    expect(new Set(box.starts.map(({ opId }) => opId)).size).toBe(1);
  });

  test("Stop ends the transfer on the machine and the batch", async () => {
    const box = machine([running]);
    const fence = createTurnToolCancellationController();
    const outcome = materializeSandboxFileDownloads(box.session, [file("a"), file("b")], {
      runCancellable: fence.runCancellable!.bind(fence),
    }).catch((error: unknown) => error);
    await Bun.sleep(150);
    fence.cancel("stopped");
    await fence.waitForQuiescence();
    expect(((await outcome) as Error).name).toBe("TurnSandboxCommandCancelledError");
    expect(new Set(box.cancelled)).toEqual(new Set(box.starts.map(({ opId }) => opId)));
    expect(box.cancelled).toHaveLength(2);
  });

  test("a file without a checksum, or an older agent, takes the way it took before", async () => {
    const plain = machine([completed]);
    const { sha256: _, ...unverified } = file("a");
    expect((await materializeSandboxFileDownloads(plain.session, [unverified])).failures).toEqual([
      expect.objectContaining({ reason: "Files can't be copied to a Windows machine yet" }),
    ]);
    expect(plain.starts).toEqual([]);
    const older = machine([completed], false);
    expect((await materializeSandboxFileDownloads(older.session, [file("a")])).failures).toEqual([
      expect.objectContaining({ reason: "Files can't be copied to a Windows machine yet" }),
    ]);
  });
});
