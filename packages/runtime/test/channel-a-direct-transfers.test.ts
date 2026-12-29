import { describe, expect, test } from "bun:test";
import { SandboxChannelAService } from "../src/sandbox/channel-a";
import {
  type DirectTransferRequest,
  type DirectTransferState,
  MachineTransferPlaces,
} from "../src/sandbox/selfhosted/direct-transfer";

const ROOT = "C:/Users/user/Prosjekt æøå";
const SHA = "a".repeat(64);
const SIZE = 12_000_000;
const SECRET = "sig=secret";
const completed: DirectTransferState = {
  kind: "completed",
  sizeBytes: SIZE,
  sha256: SHA,
  outcome: 1,
};
const refused: DirectTransferState = {
  kind: "failed",
  code: "TRANSFER_ADDRESS_REFUSED",
  message: "storage answered with status 403",
  httpStatus: 403,
};
const failed = (code: string, message = "disk full"): DirectTransferState => ({
  kind: "failed",
  code,
  message,
  httpStatus: null,
});

/** A machine that remembers how each operation ended, as the agent does. */
function machine() {
  const jobs = new Map<string, DirectTransferState>();
  const starts: { opId: string; op: DirectTransferRequest }[] = [];
  const places = new MachineTransferPlaces();
  const state = {
    /** How the next started operations end; then `completed`. */
    outcomes: [] as DirectTransferState[],
    file: { size: SIZE, modifiedMs: 1 } as
      | { size: number; modifiedMs: number; isLink?: boolean }
      | undefined,
    /** What a command about the file behind a link prints. */
    linked: null as string | null,
    commands: 0,
    supported: true,
  };
  const see = (opId: string, answer: DirectTransferState) => {
    places.observe("machine", opId, answer);
    return answer;
  };
  const session = {
    exec: async ({ cmd }: { cmd: string }) => {
      state.commands += 1;
      if (state.linked === null) throw new Error("no command may run");
      const marker = /__OPENGENI_WORKSPACE_DIGEST_[0-9A-Za-z]+_OK__/u.exec(cmd)?.[0];
      const output = marker ? `${marker}\t${state.linked}\n` : `${state.linked}\r\n`;
      return { output, stdout: output, stderr: "", exitCode: state.linked ? 0 : 1 };
    },
    directFileTransfers: async () => ({ fetch: state.supported, send: state.supported }),
    claimDirectFileTransfer: async (opId: string) => places.claim("machine", opId),
    startDirectFileTransfer: async (opId: string, op: DirectTransferRequest) => {
      const known = jobs.get(opId);
      if (known) return see(opId, known);
      starts.push({ opId, op });
      const outcome = state.outcomes.shift() ?? completed;
      jobs.set(opId, outcome);
      return see(opId, outcome);
    },
    queryDirectFileTransfer: async (opId: string) =>
      see(opId, jobs.get(opId) ?? { kind: "unknown" }),
    cancelDirectFileTransfer: async (opId: string) => {
      const known = jobs.get(opId);
      if (known && known.kind !== "running") return see(opId, known);
      jobs.set(opId, { kind: "cancelled" });
      return see(opId, { kind: "cancelled" });
    },
    statFile: async () => ({
      exists: state.file !== undefined,
      ...(state.file ? { entry: state.file } : {}),
    }),
  };
  const service = (signal?: AbortSignal, workspaceRoot = ROOT) =>
    new SandboxChannelAService({
      session: session as never,
      workspaceRoot,
      ...(signal ? { signal } : {}),
    });
  const silence = () => {
    const never = new Promise<never>(() => {});
    session.queryDirectFileTransfer = async () => await never;
    session.cancelDirectFileTransfer = async () => await never;
  };
  return { state, jobs, starts, service, silence };
}

let signatures = 0;
const signed = async () => ({
  url: `https://storage.example/o?${SECRET}-${(signatures += 1)}`,
  requiredHeaders: { "x-amz-checksum-sha256": "abc=" },
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
});
const read = { transferKey: "publish-1", path: "ut/Tegning.pdf" };
const digestOf = async (service: SandboxChannelAService, stopSignal?: AbortSignal) => {
  const step = await service.beginWorkspaceFileDigest(read, { stopSignal });
  if (step.state !== "completed") throw new Error("still reading");
  return step.digest;
};
const upload = async (
  service: SandboxChannelAService,
  fingerprint: string,
  stopSignal?: AbortSignal,
) =>
  await service.beginWorkspaceFileExport(
    { ...read, sizeBytes: SIZE, sha256: SHA, fingerprint, upload: signed as never },
    { stopSignal },
  );
const download = (operationId: string, extra: Record<string, unknown> = {}) => ({
  operationId,
  destinationPath: "inn/Tegning.pdf",
  overwrite: false,
  mayReplaceExisting: false,
  createParents: true,
  sizeBytes: SIZE,
  sha256: SHA,
  source: {
    url: `https://storage.example/i?${SECRET}-first`,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  },
  ...extra,
});
const kinds = (starts: { op: DirectTransferRequest }[]) =>
  starts.map(({ op }) =>
    op.$case === "fileFetch" ? "fetch" : op.fileSend.upload ? "upload" : "digest",
  );

describe("files a machine uploads itself", () => {
  test("a repeat after a lost answer joins the same upload, on any server", async () => {
    const box = machine();
    const first = await digestOf(box.service());
    const again = await digestOf(box.service());
    expect(again).toEqual(first);
    const done = { state: "completed", digest: { path: read.path, sizeBytes: SIZE, sha256: SHA } };
    expect(await upload(box.service(), first.fingerprint)).toEqual(done as never);
    expect(await upload(box.service(), first.fingerprint)).toEqual(done as never);
    expect(kinds(box.starts)).toEqual(["digest", "upload"]);
    const op = box.starts[1]!.op;
    expect(op.$case === "fileSend" && op.fileSend).toMatchObject({
      path: `${ROOT}/ut/Tegning.pdf`,
      within: ROOT,
      upload: {
        size: String(SIZE),
        sha256: SHA,
        parts: [{ size: String(SIZE), headers: { "x-amz-checksum-sha256": "abc=" } }],
      },
    });
    expect(box.state.commands).toBe(0);
  });

  test("the next publication reads the file again, also when its size and time are the same", async () => {
    const box = machine();
    for (let round = 0; round < 6; round += 1) {
      const { fingerprint } = await digestOf(box.service());
      await upload(box.service(), fingerprint);
      await box.service().finishWorkspaceFileExport(read.transferKey, fingerprint);
    }
    expect(kinds(box.starts)).toHaveLength(12);
    expect(new Set(box.starts.map(({ opId }) => opId)).size).toBe(12);
  });

  test("a link is told apart by the file it leads to", async () => {
    for (const root of [ROOT, "/home/user/prosjekt"]) {
      const box = machine();
      const publish = async () => {
        const { fingerprint } = await digestOf(box.service(undefined, root));
        return (await upload(box.service(undefined, root), fingerprint)).state;
      };
      // The link's own size and time never change. Neither publication is
      // followed to its end, so the machine still knows how each one went.
      box.state.file = { size: 8, modifiedMs: 1, isLink: true };
      box.state.linked = "real.bin 12 one";
      expect(await publish()).toBe("completed");
      expect(await publish()).toBe("completed");
      expect(kinds(box.starts)).toEqual(["digest", "upload"]);
      box.state.linked = "real.bin 12 two";
      expect(await publish()).toBe("completed");
      expect(kinds(box.starts)).toEqual(["digest", "upload", "digest", "upload"]);
      // A file nothing could be learnt about is read every time.
      box.state.linked = "";
      await publish();
      await publish();
      expect(box.starts).toHaveLength(8);
    }
  });

  test("a silent machine does not hold up a stop", async () => {
    const box = machine();
    box.state.outcomes = [{ kind: "running", transferredBytes: 3 }];
    const stop = new AbortController();
    const reading = digestOf(box.service(), stop.signal).catch((error: Error) => error);
    await Bun.sleep(80);
    box.silence();
    await Bun.sleep(200);
    const stopped = Date.now();
    stop.abort(new Error("stopped"));
    expect(await reading).toMatchObject({ name: "TurnSandboxCommandCancelledError" });
    expect(Date.now() - stopped).toBeWithin(2_500, 4_900);
  });

  test("a file that changed is refused, and read again next time", async () => {
    const box = machine();
    const { fingerprint } = await digestOf(box.service());
    box.state.outcomes = [failed("TRANSFER_CHANGED")];
    await expect(upload(box.service(), fingerprint)).rejects.toThrow(/changed/u);
    expect((await digestOf(box.service())).fingerprint).not.toBe(fingerprint);
    expect(kinds(box.starts)).toEqual(["digest", "upload", "digest"]);
  });

  test("refused addresses are signed again, and none is ever in an error", async () => {
    const box = machine();
    const { fingerprint } = await digestOf(box.service());
    box.state.outcomes = [refused, refused, completed];
    expect((await upload(box.service(), fingerprint)).state).toBe("completed");
    const urls = box.starts
      .slice(1)
      .map(({ op }) => (op.$case === "fileSend" ? op.fileSend.upload!.parts[0]!.url : ""));
    expect(new Set(urls).size).toBe(3);

    const dead = machine();
    const digest = await digestOf(dead.service());
    dead.state.outcomes = Array.from({ length: 9 }, () => refused);
    const error = await upload(dead.service(), digest.fingerprint).catch((caught) => caught);
    expect(error.message).toBe("The file could not be uploaded: storage refused it (status 403)");
    expect(Bun.inspect(error)).not.toContain(SECRET);
    expect(kinds(dead.starts).filter((kind) => kind === "upload")).toHaveLength(4);

    const offline = machine();
    const { fingerprint: before } = await digestOf(offline.service());
    const unreachable = failed("TRANSFER_STORAGE_UNREACHABLE", "Broken pipe (os error 32)");
    offline.state.outcomes = [unreachable, unreachable];
    await expect(upload(offline.service(), before)).rejects.toThrow(
      "The file could not be uploaded: the machine could not reach storage. Try again.",
    );
    expect(kinds(offline.starts).filter((kind) => kind === "upload")).toHaveLength(2);
  });

  test("an agent that restarted uploads again under the same identity", async () => {
    const box = machine();
    const { fingerprint } = await digestOf(box.service());
    box.jobs.clear();
    expect((await upload(box.service(), fingerprint)).state).toBe("completed");
    expect(kinds(box.starts)).toEqual(["digest", "upload"]);
  });

  test("an agent that went back to an older version is told apart from a failure", async () => {
    const box = machine();
    const { fingerprint } = await digestOf(box.service());
    box.state.supported = false;
    await expect(upload(box.service(), fingerprint)).rejects.toMatchObject({
      name: "WorkspaceTransferGoneError",
    });
  });

  test("a stopped call ends its upload on the machine, and a repeat uploads again", async () => {
    const running: DirectTransferState = { kind: "running", transferredBytes: 3 };
    const stopped = { name: "TurnSandboxCommandCancelledError" };
    for (const during of ["digest", "upload"] as const) {
      const box = machine();
      const stop = new AbortController();
      const service = box.service();
      const work = async () => {
        if (during === "digest") {
          box.state.outcomes = [running];
          return await digestOf(service, stop.signal);
        }
        const { fingerprint } = await digestOf(service);
        box.state.outcomes = [running];
        return await upload(service, fingerprint, stop.signal);
      };
      const ended = expect(work()).rejects.toMatchObject(stopped);
      await Bun.sleep(80);
      expect(kinds(box.starts).at(-1)).toBe(during);
      stop.abort(new Error("stopped"));
      await ended;
      expect(box.jobs.get(box.starts.at(-1)!.opId)).toEqual({ kind: "cancelled" });

      const { fingerprint } = await digestOf(box.service());
      expect((await upload(box.service(), fingerprint)).state).toBe("completed");
    }
  });

  test("a request that only stops waiting leaves its upload running", async () => {
    const box = machine();
    const { fingerprint } = await digestOf(box.service());
    box.state.outcomes = [{ kind: "running", transferredBytes: 3 }];
    const step = await box
      .service(new AbortController().signal)
      .beginWorkspaceFileExport(
        { ...read, sizeBytes: SIZE, sha256: SHA, fingerprint, upload: signed as never },
        { waitMs: 60 },
      );
    expect(step).toMatchObject({ state: "running", transferredBytes: 3 });
    expect(box.jobs.get(box.starts.at(-1)!.opId)).toMatchObject({ kind: "running" });

    // A page that goes away is no stop either: the next request joins.
    const page = new AbortController();
    const gone = expect(upload(box.service(page.signal), fingerprint)).rejects.toMatchObject({
      name: "TurnSandboxCommandCancelledError",
    });
    await Bun.sleep(20);
    page.abort(new Error("page closed"));
    await gone;
    expect(box.jobs.get(box.starts.at(-1)!.opId)).toMatchObject({ kind: "running" });
    box.jobs.set(box.starts.at(-1)!.opId, completed);
    expect((await upload(box.service(), fingerprint)).state).toBe("completed");
    expect(kinds(box.starts)).toEqual(["digest", "upload"]);
  });

  test("a third file waits until one of the two before it is done", async () => {
    const box = machine();
    const running: DirectTransferState = { kind: "running", transferredBytes: 3 };
    box.state.outcomes = [running, running, completed];
    const begin = (transferKey: string) =>
      box
        .service()
        .beginWorkspaceFileDigest({ transferKey, path: `${transferKey}.pdf` }, { waitMs: 0 });
    expect(await begin("one")).toMatchObject({ state: "running", transferredBytes: 3 });
    expect(await begin("two")).toMatchObject({ state: "running" });
    expect(await begin("three")).toMatchObject({ state: "running", transferredBytes: 0 });
    expect(box.starts).toHaveLength(2);
    box.jobs.set(box.starts[0]!.opId, completed);
    expect(await begin("one")).toMatchObject({ state: "completed" });
    expect(await begin("three")).toMatchObject({ state: "completed" });
  });
});

describe("files a machine downloads itself into the workspace", () => {
  const OPERATION = "0b7c0d7e-5f0e-4a53-9f1c-6f1c5c1f0a01";

  test("a repeat after a lost answer gives the same file without a second download", async () => {
    const box = machine();
    const keep = { keepResult: true };
    const first = await box.service().beginWorkspaceFileImport(download(OPERATION), keep);
    const again = await box.service().beginWorkspaceFileImport(download(OPERATION), keep);
    expect(first).toMatchObject({ state: "completed", receipt: { sizeBytes: SIZE, sha256: SHA } });
    expect(again).toEqual(first);
    expect(kinds(box.starts)).toEqual(["fetch"]);
    const op = box.starts[0]!.op;
    expect(op.$case === "fileFetch" && op.fileFetch).toMatchObject({
      path: `${ROOT}/inn/Tegning.pdf`,
      within: ROOT,
      replace: false,
      createParents: true,
    });
    expect(box.state.commands).toBe(0);
    // Once the result is no longer needed, a repeat asks the machine about
    // the file that is there then.
    await box.service().finishWorkspaceFileImport(OPERATION);
    await box.service().finishWorkspaceFileImport(OPERATION);
    box.state.outcomes = [{ ...completed, outcome: 3 } as DirectTransferState];
    expect(await box.service().beginWorkspaceFileImport(download(OPERATION))).toMatchObject({
      state: "completed",
      receipt: { replayed: true },
    });
    expect(kinds(box.starts)).toEqual(["fetch", "fetch"]);
  });

  test("an expired address is signed again when the caller can", async () => {
    const box = machine();
    box.state.outcomes = [refused, completed];
    const source = {
      ...download(OPERATION).source,
      renew: signed,
    };
    expect(
      (await box.service().beginWorkspaceFileImport(download(OPERATION, { source }))).state,
    ).toBe("completed");
    expect(kinds(box.starts)).toEqual(["fetch", "fetch"]);
  });

  test("a failed download says why without its address, and can be tried again", async () => {
    const box = machine();
    box.state.outcomes = [failed("TRANSFER_DISK_FULL", "there is not enough space on the disk")];
    const error = await box
      .service()
      .beginWorkspaceFileImport(download(OPERATION))
      .catch((caught) => caught);
    expect(error.message).toBe(
      "The file could not be saved: there is not enough space on the disk",
    );
    expect(Bun.inspect(error)).not.toContain(SECRET);
    expect((await box.service().beginWorkspaceFileImport(download(OPERATION))).state).toBe(
      "completed",
    );
    expect(new Set(box.starts.map(({ opId }) => opId)).size).toBe(2);
  });

  test("another file already there is a conflict, never overwritten", async () => {
    const box = machine();
    box.state.outcomes = [failed("TRANSFER_EXISTS")];
    await expect(box.service().beginWorkspaceFileImport(download(OPERATION))).rejects.toMatchObject(
      { name: "ChannelAConflictError" },
    );
  });
});
