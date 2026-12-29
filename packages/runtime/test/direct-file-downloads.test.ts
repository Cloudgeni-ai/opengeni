import { describe, expect, test } from "bun:test";
import { ControlResponse, ErrorCode, FileFetchOutcome, OpState } from "@opengeni/agent-proto";
import { createTurnToolCancellationController } from "../src/sandbox/turn-tool-cancellation";
import {
  agentErrorToControlError,
  type ControlRpc,
  connectionReplacedAgentError,
  offlineAgentError,
  timeoutAgentError,
} from "../src/sandbox/selfhosted/control-rpc";
import {
  type DirectFileTransfers,
  type DirectTransferRequest,
  type DirectTransferState,
  machineTransferPlaces,
} from "../src/sandbox/selfhosted/direct-transfer";
import { SelfhostedSession } from "../src/sandbox/selfhosted/session";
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

// What a session really throws while the machine's agent is away or restarts.
const offline = () => agentErrorToControlError(offlineAgentError());
const replaced = (neverSent: boolean) =>
  agentErrorToControlError(connectionReplacedAgentError(neverSent));
const silent = () => agentErrorToControlError(timeoutAgentError());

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
    expect(failures).toMatchObject([{ fileId: "a", reason: "storage refused it (status 403)" }]);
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
    for (const answers of [
      [running, offline(), replaced(true), { kind: "unknown" } as const, running, completed],
      // The answer to the first start itself was lost.
      [replaced(false), silent(), completed],
    ]) {
      const box = machine(answers);
      expect(await materializeSandboxFileDownloads(box.session, [file("a")])).toEqual({
        failures: [],
      });
      expect(box.cancelled).toEqual([]);
      expect(new Set(box.starts.map(({ opId }) => opId)).size).toBe(1);
    }
  });

  test("a machine that stays away is waited for once, not once for each file", async () => {
    const now = Date.now;
    let ahead = 0;
    Date.now = () => now() + ahead;
    try {
      const box = machine([offline()]);
      const outcome = materializeSandboxFileDownloads(
        box.session,
        ["a", "b", "c", "d"].map((id) => file(id)),
      );
      await Bun.sleep(150);
      expect(new Set(box.starts.map(({ opId }) => opId)).size).toBe(2);
      ahead = 121_000;
      const began = now();
      expect((await outcome).failures).toHaveLength(4);
      expect(now() - began).toBeLessThan(2_000);
    } finally {
      Date.now = now;
    }
  });

  test("a machine that stays away holds up six files for two minutes, not each pair in turn", async () => {
    // The real session and its count of places, with time running 50 times faster.
    const SPEED = 50;
    const [realNow, realTimeout] = [Date.now, globalThis.setTimeout];
    const began = realNow();
    const elapsed = () => (realNow() - began) * SPEED;
    Date.now = () => began + elapsed();
    globalThis.setTimeout = ((run: () => void, delay = 0) =>
      realTimeout(run, delay / SPEED)) as typeof setTimeout;
    try {
      for (const [away, back] of [
        ["off", Infinity],
        ["frozen", Infinity],
        ["frozen", 40_000],
      ] as const) {
        const agentId = crypto.randomUUID();
        const from = elapsed();
        const started = new Set<string>();
        const controlRpc: ControlRpc = {
          request: async (_subject, request) => {
            const op = request.op!;
            const id = op.$case === "opStart" ? request.requestId : "";
            if (id) started.add(id);
            if (elapsed() - from < back) {
              if (away === "off") throw offline();
              // A frozen connection: the control layer gives up after 150 s.
              await Bun.sleep(150_000 / SPEED);
              throw silent();
            }
            const status = {
              opId: id,
              state: OpState.OP_STATE_COMPLETE,
              exit: {
                totals: { content: "12" },
                digests: { sha256: SHA },
                fileFetchOutcome: FileFetchOutcome.FILE_FETCH_OUTCOME_CREATED,
              },
            };
            return ControlResponse.fromPartial({
              requestId: request.requestId,
              result: { $case: "opStart", opStart: { status } },
            });
          },
        };
        const session = new SelfhostedSession({
          workspaceId: "11111111-1111-4111-8111-111111111111",
          agentId,
          connectionInstanceId: "22222222-2222-4222-8222-222222222222",
          controlRpc,
          relay: { host: "relay.test", port: 443, tls: true },
          workspaceRoot: "/home/user/project",
          epoch: 0,
          fileFetchSupported: true,
        });
        const { failures } = await materializeSandboxFileDownloads(
          session as never,
          ["a", "b", "c", "d", "e", "f"].map((id) => file(id)),
        );
        if (back === Infinity) {
          expect(failures).toHaveLength(6);
          expect(new Set(failures.map(({ reason }) => reason)).size).toBe(1);
          expect(started.size).toBe(2);
          expect(elapsed() - from).toBeWithin(118_000, 140_000);
        } else {
          expect(failures).toEqual([]);
          expect(elapsed() - from).toBeLessThan(90_000);
        }
        // Files that were given up hold no place for the next ones.
        for (const next of ["x", "y"])
          expect(machineTransferPlaces.claim(agentId, next)).toBe(true);
      }
    } finally {
      Date.now = realNow;
      globalThis.setTimeout = realTimeout;
    }
  }, 30_000);

  test("a call the machine refused as expired is sent again, and every file arrives", async () => {
    for (const refused of ["opStart", "opQuery"] as const) {
      const requestIds: string[] = [];
      const controlRpc: ControlRpc = {
        request: async (_subject, request) => {
          const op = request.op!;
          if (op.$case !== "opStart" && op.$case !== "opQuery")
            throw new Error(`unexpected ${op.$case}`);
          if (op.$case === refused) requestIds.push(request.requestId);
          if (op.$case === refused && requestIds.length === 2)
            return ControlResponse.fromPartial({
              requestId: request.requestId,
              error: {
                code: ErrorCode.ERROR_CODE_PROTOCOL,
                message: "The machine's control delivery receipt expired or is unavailable.",
                retryable: false,
                detail: { failure_code: "control_delivery_expired", outcome_unknown: "true" },
              },
            });
          if (op.$case === "opStart") {
            const status = { opId: request.requestId, state: OpState.OP_STATE_RUNNING };
            return ControlResponse.fromPartial({
              requestId: request.requestId,
              result: { $case: "opStart", opStart: { status } },
            });
          }
          const opStatus = {
            opId: op.opQuery.opId,
            state: OpState.OP_STATE_COMPLETE,
            exit: {
              totals: { content: "12" },
              digests: { sha256: SHA },
              fileFetchOutcome: FileFetchOutcome.FILE_FETCH_OUTCOME_CREATED,
            },
          };
          return ControlResponse.fromPartial({
            requestId: request.requestId,
            result: { $case: "opStatus", opStatus },
          });
        },
      };
      const session = new SelfhostedSession({
        workspaceId: "11111111-1111-4111-8111-111111111111",
        agentId: crypto.randomUUID(),
        connectionInstanceId: "22222222-2222-4222-8222-222222222222",
        controlRpc,
        relay: { host: "relay.test", port: 443, tls: true },
        workspaceRoot: "/home/user/project",
        epoch: 0,
        fileFetchSupported: true,
      });
      const files = ["a", "b", "c", "d"].map((id) => file(id));
      expect(await materializeSandboxFileDownloads(session as never, files)).toEqual({
        failures: [],
      });
      // One call was repeated. A repeated start keeps its ID, so it joins.
      expect(requestIds).toHaveLength(5);
      if (refused === "opStart") expect(new Set(requestIds).size).toBe(4);
    }
  });

  test("a silent machine holds up neither Stop nor a worker that shuts down", async () => {
    for (const shutdown of [false, true]) {
      const box = machine([running]);
      const never = new Promise<never>(() => {});
      const cancelled: string[] = [];
      (box.session as { withDirectFileFetches: unknown }).withDirectFileFetches = async (
        work: (value: DirectFileTransfers) => Promise<unknown>,
      ) => ({
        result: await work({
          directFileTransfers: async () => ({ fetch: true, send: true }),
          claimDirectFileTransfer: async () => true,
          startDirectFileTransfer: async () => running,
          queryDirectFileTransfer: async () => await never,
          cancelDirectFileTransfer: async (opId) => {
            cancelled.push(opId);
            return await never;
          },
        }),
      });
      const fence = createTurnToolCancellationController();
      const outcome = materializeSandboxFileDownloads(box.session, [file("a")], {
        runCancellable: fence.runCancellable!.bind(fence),
      }).catch((error: unknown) => error);
      await Bun.sleep(150);
      const stopped = Date.now();
      if (shutdown) fence.handOffRemoteOperations!();
      fence.cancel("stopped");
      await fence.waitForQuiescence();
      const waited = Date.now() - stopped;
      expect(((await outcome) as Error).name).toBe("TurnSandboxCommandCancelledError");
      expect(((await outcome) as Error).message).toContain("stopped");
      expect(cancelled).toHaveLength(1);
      if (shutdown) expect(waited).toBeLessThan(1_000);
      else expect(waited).toBeWithin(2_500, 4_900);
    }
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
