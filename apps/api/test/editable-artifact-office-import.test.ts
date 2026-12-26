import { createHash } from "node:crypto";
import { describe, expect, spyOn, test } from "bun:test";
import {
  ArtifactOfficeSourceUnsupportedError,
  type PreparedArtifactOfficeImport,
} from "@opengeni/artifact-tool/office-import";
import { EditableArtifactOfficeImportError } from "@opengeni/core/editable-artifacts";
import {
  FairTurns,
  IsolatedProcessLimitError,
  IsolatedProcessStoppedError,
} from "@opengeni/documents";
import type { BoundedImmutableObjectWritePort, ObjectStorage } from "@opengeni/storage";

import { apiDocumentParserOptions } from "../src/document-reading";
import { EditableArtifactOfficeImportAdapter } from "../src/editable-artifact-office-import";

const FILE_ID = "60000000-0000-4000-8000-000000000006";
const MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const sourceBytes = Uint8Array.of(1, 2, 3, 4);
const sourceHash = sha256(sourceBytes);
const snapshotBytes = Uint8Array.of(5, 6, 7);
const snapshotHash = sha256(snapshotBytes);

describe("editable artifact Office import adapter", () => {
  test("reads one immutable workspace generation and retains exact source and snapshot bytes", async () => {
    const sourceWrites: Uint8Array[] = [];
    const snapshotWrites: Uint8Array[] = [];
    let prepareCalls = 0;
    const adapter = new EditableArtifactOfficeImportAdapter({
      db: {} as never,
      objectStorage: storage(),
      runtime: runtime(),
      sourceObjects: writer("source-ref", sourceWrites),
      snapshotObjects: writer("snapshot-ref", snapshotWrites),
      readFiles: async () => [file()],
      prepareOffice: async (input) => {
        prepareCalls += 1;
        expect(input.bytes).toEqual(sourceBytes);
        expect(input.expectedRuntimeTarget).toBe("darwin-arm64");
        expect(input.expectedKernelVersion).toBe("kernel/1");
        return prepared();
      },
    });

    const result = await adapter.prepare(request());

    expect(prepareCalls).toBe(1);
    expect(concat(sourceWrites)).toEqual(sourceBytes);
    expect(concat(snapshotWrites)).toEqual(snapshotBytes);
    expect(result).toMatchObject({
      originalImport: {
        fileId: FILE_ID,
        blobReference: "source-ref",
        byteSize: sourceBytes.byteLength,
        contentHash: sourceHash,
      },
      snapshot: {
        blobReference: "snapshot-ref",
        coveredHeadSequence: 0,
        stateHash: `sha256:${"c".repeat(64)}`,
      },
    });
    expect(result.originalImport).not.toHaveProperty("leftOut");
    expect(result.originalImport).not.toHaveProperty("formulaValues");
  });

  test("passes on what the import left out", async () => {
    const formulaValues = {
      saved: { cells: ["Budget!D2:D50"], more: 3 },
      empty: { cells: [], more: 0 },
    };
    const adapter = new EditableArtifactOfficeImportAdapter({
      db: {} as never,
      objectStorage: storage(),
      runtime: runtime(),
      sourceObjects: writer("source-ref", []),
      snapshotObjects: writer("snapshot-ref", []),
      readFiles: async () => [file()],
      prepareOffice: async () => ({
        ...prepared(),
        leftOut: ["comments", "charts"],
        formulaValues,
      }),
    });
    expect((await adapter.prepare(request())).originalImport).toMatchObject({
      leftOut: ["comments", "charts"],
      formulaValues,
    });
  });

  test("fails before native import when the object generation changes", async () => {
    let heads = 0;
    const objectStorage = storage();
    objectStorage.headFile = async () => ({
      ContentLength: sourceBytes.byteLength,
      ContentType: MIME,
      Metadata: { sha256: sourceHash.slice("sha256:".length) },
      VersionToken: ++heads === 1 ? "generation-1" : "generation-2",
    });
    const adapter = new EditableArtifactOfficeImportAdapter({
      db: {} as never,
      objectStorage,
      runtime: runtime(),
      sourceObjects: writer("unused", []),
      snapshotObjects: writer("unused", []),
      readFiles: async () => [file()],
      prepareOffice: async () => {
        throw new Error("native import must not run");
      },
    });

    await expect(adapter.prepare(request())).rejects.toEqual(
      new EditableArtifactOfficeImportError("source_changed"),
    );
  });

  test("imports a file whose upload declared no checksum, and still checks its bytes", async () => {
    const undeclared = storage();
    undeclared.headFile = async () => ({
      ContentLength: sourceBytes.byteLength,
      ContentType: MIME,
      Metadata: {},
      VersionToken: "generation-1",
    });
    const imports = (objectStorage: ObjectStorage) =>
      new EditableArtifactOfficeImportAdapter({
        db: {} as never,
        objectStorage,
        runtime: runtime(),
        sourceObjects: writer("source", []),
        snapshotObjects: writer("snapshot", []),
        readFiles: async () => [file()],
        prepareOffice: async () => prepared(),
      }).prepare(request());
    await imports(undeclared);

    // The bytes still have to match the file's own checksum.
    undeclared.getFileRange = async (_file, range) =>
      new Uint8Array(range.end + 1 - range.start).fill(7);
    await expect(imports(undeclared)).rejects.toEqual(
      new EditableArtifactOfficeImportError("source_changed"),
    );
  });

  test("maps only a typed unsupported Office source to user input failure", async () => {
    const adapter = new EditableArtifactOfficeImportAdapter({
      db: {} as never,
      objectStorage: storage(),
      runtime: runtime(),
      sourceObjects: writer("unused", []),
      snapshotObjects: writer("unused", []),
      readFiles: async () => [file()],
      prepareOffice: async () => {
        throw new ArtifactOfficeSourceUnsupportedError(".xlsx", {
          cause: new Error("unsupported relationship"),
        });
      },
    });

    await expect(adapter.prepare(request())).rejects.toEqual(
      new EditableArtifactOfficeImportError("unsupported_content"),
    );
  });

  test("rejects contradictory Office metadata before reading object bytes", async () => {
    let storageReads = 0;
    const objectStorage = storage();
    objectStorage.headFile = async () => {
      storageReads += 1;
      throw new Error("must not read invalid source metadata");
    };
    const adapter = new EditableArtifactOfficeImportAdapter({
      db: {} as never,
      objectStorage,
      runtime: runtime(),
      sourceObjects: writer("unused", []),
      snapshotObjects: writer("unused", []),
      readFiles: async () => [{ ...file(), filename: "forecast.docx" }],
      prepareOffice: async () => {
        throw new Error("native import must not run");
      },
    });

    await expect(adapter.prepare(request())).rejects.toEqual(
      new EditableArtifactOfficeImportError("invalid_source"),
    );
    expect(storageReads).toBe(0);
  });

  test("gives the importer's own reason as one short line and no other error text", async () => {
    const refusal = async (name: string, message: string) => {
      const adapter = new EditableArtifactOfficeImportAdapter({
        db: {} as never,
        objectStorage: storage(),
        runtime: runtime(),
        sourceObjects: writer("unused", []),
        snapshotObjects: writer("unused", []),
        readFiles: async () => [file()],
        prepareOffice: async () => {
          throw new ArtifactOfficeSourceUnsupportedError(".xlsx", {
            cause: Object.assign(new Error(message), { name }),
          });
        },
      });
      return (await adapter.prepare(request()).then(
        () => undefined,
        (error: unknown) => error,
      )) as EditableArtifactOfficeImportError;
    };

    expect(
      await refusal(
        "SpreadsheetSecurityError",
        "Pictures\n\u202e are\u3164\ufe0f not\u0000 supported",
      ),
    ).toMatchObject({
      code: "unsupported_content",
      message: "unsupported_content: Pictures are not supported",
    });
    const long = await refusal("DocxImportError", "😀".repeat(5_000));
    expect(Array.from(long.reason!)).toHaveLength(300);
    expect(long.reason!.isWellFormed()).toBe(true);
    const internal = await refusal("TypeError", "undefined is not an object");
    expect(internal.message).toBe("unsupported_content");
    expect(internal.reason).toBeUndefined();
  });

  test("says when an import went over a limit or stopped", async () => {
    const importWith = (error: Error) =>
      new EditableArtifactOfficeImportAdapter({
        db: {} as never,
        objectStorage: storage(),
        runtime: runtime(),
        sourceObjects: writer("unused", []),
        snapshotObjects: writer("unused", []),
        readFiles: async () => [file()],
        prepareOffice: async () => {
          throw error;
        },
      }).prepare(request());
    await expect(importWith(new IsolatedProcessLimitError("memory"))).rejects.toMatchObject({
      code: "unsupported_content",
      reason: "The file is too large or complex. Split it into smaller files.",
    });
    const logged = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(importWith(new IsolatedProcessStoppedError())).rejects.toMatchObject({
        code: "interrupted",
        reason: "The import stopped unexpectedly. Try again.",
      });
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  for (const [failing, answer] of [
    ["import", "The import stopped unexpectedly. Try again."],
    ["file read", "The file could not be read. Try again."],
  ] as const) {
    test(`keeps the text of an unexpected ${failing} failure out of the answer`, async () => {
      const fail = async () => {
        throw new Error("connect ECONNREFUSED storage.internal");
      };
      const objectStorage = storage();
      if (failing === "file read") objectStorage.getFileRange = fail;
      const adapter = new EditableArtifactOfficeImportAdapter({
        db: {} as never,
        objectStorage,
        runtime: runtime(),
        sourceObjects: writer("unused", []),
        snapshotObjects: writer("unused", []),
        readFiles: async () => [file()],
        prepareOffice: fail,
      });
      const logged = spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await expect(adapter.prepare(request())).rejects.toEqual(
          new EditableArtifactOfficeImportError("interrupted", answer),
        );
        expect(JSON.stringify(logged.mock.calls[0]?.[1])).toContain("ECONNREFUSED");
      } finally {
        logged.mockRestore();
      }
    });
  }

  for (const ending of ["the time limit", "a cancelled request"]) {
    test(`a file read that never ends gives its turn back after ${ending}`, async () => {
      const logged = spyOn(console, "error").mockImplementation(() => undefined);
      const turns = new FairTurns(1);
      const reading = Promise.withResolvers<void>();
      const stalled = storage();
      stalled.getFileRange = () => {
        reading.resolve();
        return new Promise<never>(() => undefined);
      };
      const adapter = (objectStorage: ObjectStorage, sourceReadMs: number) =>
        new EditableArtifactOfficeImportAdapter({
          db: {} as never,
          objectStorage,
          runtime: runtime(),
          sourceObjects: writer("source-ref", []),
          snapshotObjects: writer("snapshot-ref", []),
          readFiles: async () => [file()],
          prepareOffice: async () => prepared(),
          turns,
          wait: { milliseconds: 2_000, inLine: 5, inLinePerKey: 5 },
          sourceReadMs,
        });
      const cancelled = ending === "a cancelled request";
      const request1 = new AbortController();
      const first = adapter(stalled, cancelled ? 60_000 : 50)
        .prepare({ ...request(), signal: request1.signal })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      await reading.promise;
      const second = adapter(storage(), 60_000).prepare({
        ...request(),
        scope: { accountId: "account", workspaceId: "other" } as never,
      });
      if (cancelled) request1.abort(new Error("cancelled"));
      expect((await second).originalImport.blobReference).toBe("source-ref");
      expect(await first).toEqual(
        cancelled
          ? new Error("cancelled")
          : new EditableArtifactOfficeImportError(
              "interrupted",
              "The file could not be read in time. Try again.",
            ),
      );
      expect(logged).toHaveBeenCalledTimes(cancelled ? 0 : 1);
      logged.mockRestore();
    });
  }

  test("a file that finds no free turn is refused before it is read", async () => {
    let reads = 0;
    const objectStorage = storage();
    const read = objectStorage.getFileRange;
    objectStorage.getFileRange = async (...args) => {
      reads += 1;
      return await read(...args);
    };
    const turns = new FairTurns(1);
    const adapter = new EditableArtifactOfficeImportAdapter({
      db: {} as never,
      objectStorage,
      runtime: runtime(),
      sourceObjects: writer("source-ref", []),
      snapshotObjects: writer("snapshot-ref", []),
      readFiles: async () => [file()],
      prepareOffice: async () => prepared(),
      turns,
      wait: { milliseconds: 20, inLine: 5, inLinePerKey: 5 },
    });
    const gate = Promise.withResolvers<void>();
    const other = turns.run("other", {}, () => gate.promise);
    await expect(adapter.prepare(request())).rejects.toMatchObject({
      code: "busy",
      reason: "Other files are being imported right now. Try again in a moment.",
    });
    expect(reads).toBe(0);
    gate.resolve();
    await other;
    await adapter.prepare(request());
    expect(reads).toBe(1);
  });

  test("takes turns with the documents this API reads", async () => {
    const importing = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const adapter = new EditableArtifactOfficeImportAdapter({
      db: {} as never,
      objectStorage: storage(),
      runtime: runtime(),
      sourceObjects: writer("source-ref", []),
      snapshotObjects: writer("snapshot-ref", []),
      readFiles: async () => [file()],
      prepareOffice: async () => {
        started.resolve();
        await importing.promise;
        return prepared();
      },
    });
    const imported = adapter.prepare(request());
    await started.promise;
    let reading = false;
    const { signal } = new AbortController();
    const turn = Promise.resolve(apiDocumentParserOptions().memory!.take(1, signal)).then(
      (done) => {
        reading = true;
        return done;
      },
    );
    await Bun.sleep(20);
    expect(reading).toBe(false);
    importing.resolve();
    await imported;
    (await turn)();
  });

  for (const condition of [
    "denied ACL evidence",
    "stale or expired ACL evidence",
    "disconnected Drive authority",
    "revoked Drive scope",
    "a denied Drive protector beside an ordinary mapping",
  ]) {
    test(`fails before reading Office bytes for ${condition}`, async () => {
      let storageReads = 0;
      const objectStorage = storage();
      objectStorage.headFile = async () => {
        storageReads += 1;
        throw new Error("unauthorized bytes must not be read");
      };
      const adapter = new EditableArtifactOfficeImportAdapter({
        db: {} as never,
        objectStorage,
        runtime: runtime(),
        sourceObjects: writer("unused", []),
        snapshotObjects: writer("unused", []),
        readFiles: async () => [],
      });

      await expect(adapter.prepare(request())).rejects.toEqual(
        new EditableArtifactOfficeImportError("invalid_source"),
      );
      expect(storageReads).toBe(0);
    });
  }

  test("uses the immutable initiating human for an agent Office import", async () => {
    let observedSubjectId: string | null | undefined;
    const adapter = new EditableArtifactOfficeImportAdapter({
      db: {} as never,
      objectStorage: storage(),
      runtime: runtime(),
      sourceObjects: writer("source-ref", []),
      snapshotObjects: writer("snapshot-ref", []),
      resolveFileAuthoritySubjectId: async () => "user:drive-owner",
      readFiles: async (_db, input) => {
        observedSubjectId = input.subjectId;
        return [file()];
      },
      prepareOffice: async () => prepared(),
    });

    await adapter.prepare({
      ...request(),
      actor: {
        kind: "agent",
        subjectId: "worker:first-party-mcp",
        replicaId: "1111111111111111",
        sessionId: "11111111-1111-4111-8111-111111111111",
        turnId: "22222222-2222-4222-8222-222222222222",
        attemptId: "33333333-3333-4333-8333-333333333333",
        generation: 1,
      } as never,
    });
    expect(observedSubjectId).toBe("user:drive-owner");
  });
});

function request() {
  return {
    scope: { accountId: "account", workspaceId: "workspace" } as never,
    actor: { kind: "human", subjectId: "user:test", replicaId: "1111111111111111" } as never,
    fileId: FILE_ID,
    modality: "spreadsheet" as const,
  };
}

function file() {
  return {
    id: FILE_ID,
    workspaceId: "workspace",
    status: "ready" as const,
    filename: "forecast.xlsx",
    safeFilename: "forecast.xlsx",
    contentType: MIME,
    sizeBytes: sourceBytes.byteLength,
    sha256: sourceHash.slice("sha256:".length),
    bucket: "files",
    objectKey: "workspace/source",
    createdAt: "2026-08-10T10:00:00.000Z",
    updatedAt: "2026-08-10T10:00:00.000Z",
  };
}

function storage(): ObjectStorage {
  return {
    headFile: async () => ({
      ContentLength: sourceBytes.byteLength,
      ContentType: MIME,
      Metadata: { sha256: sourceHash.slice("sha256:".length) },
      VersionToken: "generation-1",
    }),
    getFileRange: async (_file, range) => sourceBytes.slice(range.start, range.end + 1),
  } as ObjectStorage;
}

function writer(reference: string, writes: Uint8Array[]): BoundedImmutableObjectWritePort {
  return {
    async write(input) {
      for await (const chunk of input.chunks) writes.push(Uint8Array.from(chunk));
      return {
        opaqueReference: reference,
        byteSize: input.expectedByteSize!,
        contentHash: input.expectedContentHash!,
        contentType: input.contentType,
      };
    },
  };
}

function runtime() {
  return {
    facade: {},
    location: { target: "darwin-arm64" },
    runtime: { buildIdentity: "kernel/1" },
  } as never;
}

function prepared(): PreparedArtifactOfficeImport {
  return {
    source: {
      filename: "forecast.xlsx",
      byteSize: sourceBytes.byteLength,
      contentHash: sourceHash,
      mimeType: MIME,
    },
    snapshot: {
      modality: "spreadsheet",
      bytes: snapshotBytes,
      byteSize: snapshotBytes.byteLength,
      contentHash: snapshotHash,
      stateHash: `sha256:${"c".repeat(64)}`,
      modelSchemaVersion: 2,
      kernelVersion: "kernel/1",
      coveredCausalFrontier: [],
      operationProtocolVersion: 2,
      crdtStateVersion: 2,
    },
  };
}

function sha256(bytes: Uint8Array): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const output = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}
