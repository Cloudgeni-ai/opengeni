import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ObjectStorage } from "../src/index";
import {
  downloadWorkspaceArchiveSpool,
  uploadWorkspaceArchiveSpool,
  verifyStoredWorkspaceArchiveObject,
  WorkspaceArchiveStorageError,
} from "../src/workspace-archive-spool";

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const payload = new Uint8Array(2 * 1024 * 1024 + 17).fill(37);
const expected = { bytes: payload.length, sha256: hash(payload) };
const key = "archives/deterministic-key.tar";

// Spools are looked for in the temporary directory, which other test processes
// on the machine share and spool archives to as well: this file has its own.
const sharedTmpdir = process.env.TMPDIR;
let ownTmpdir: string;
beforeAll(async () => {
  ownTmpdir = await mkdtemp(join(tmpdir(), "opengeni-archive-spool-test-"));
  process.env.TMPDIR = ownTmpdir;
});
afterAll(async () => {
  if (sharedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = sharedTmpdir;
  await rm(ownTmpdir, { recursive: true, force: true });
});

function fixture(bytes = payload) {
  const ranges: Parameters<NonNullable<ObjectStorage["getObjectRange"]>>[0][] = [];
  const storage = {
    headObject: async () => ({
      ContentLength: bytes.length,
      VersionToken: "v1",
      Metadata: { sha256: expected.sha256 },
    }),
    getObjectRange: async (input: Parameters<NonNullable<ObjectStorage["getObjectRange"]>>[0]) => {
      ranges.push(input);
      return { bytes: bytes.slice(input.start, input.endInclusive + 1), versionToken: "v1" };
    },
    putObjectStream: async ({ chunks }: { chunks: AsyncIterable<Uint8Array> }) => {
      for await (const _ of chunks) {
      }
    },
    putObjectStreamIfAbsent: async () => {
      throw new Error("create-only upload forbidden");
    },
    getObjectBytes: async () => {
      throw new Error("whole-body read forbidden");
    },
    putObject: async () => {
      throw new Error("whole-body write forbidden");
    },
  } as unknown as ObjectStorage;
  return { storage, ranges };
}

const source = () => ({
  path: "unused",
  byteSize: expected.bytes,
  sha256: expected.sha256,
  async *open() {
    yield payload.subarray(0, 100);
    yield payload.subarray(100);
  },
  async dispose() {
    throw new Error("upload must not dispose caller spool");
  },
});

describe("workspace archive spool storage", () => {
  test("an approved version must match before the first byte, even for identical contents", async () => {
    const { storage, ranges } = fixture();
    await expect(
      downloadWorkspaceArchiveSpool(storage, key, expected, {
        versionTokenSha256: hash(Buffer.from("other")),
      }),
    ).rejects.toThrow("approved version");
    expect(ranges).toHaveLength(0);
    const spool = await downloadWorkspaceArchiveSpool(storage, key, expected, {
      versionTokenSha256: hash(Buffer.from("v1")),
    });
    await spool.dispose();
    expect(ranges).toHaveLength(3);
  });
  test("downloads exact bounded pinned ranges to a private reopenable disposable file", async () => {
    const { storage, ranges } = fixture();
    const spool = await downloadWorkspaceArchiveSpool(storage, key, expected);
    const path = spool.path;
    try {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
      expect(spool.byteSize).toBe(expected.bytes);
      expect(spool.sha256).toBe(expected.sha256);
      for (let attempt = 0; attempt < 2; attempt++) {
        const digest = createHash("sha256");
        for await (const chunk of spool.open()) {
          expect(chunk.length).toBeLessThanOrEqual(1024 * 1024);
          digest.update(chunk);
        }
        expect(digest.digest("hex")).toBe(expected.sha256);
      }
      expect(ranges.length).toBe(3);
      expect(
        ranges.every((range) => range.key === key && range.expectedVersionToken === "v1"),
      ).toBe(true);
      expect(ranges.map((range) => [range.start, range.endInclusive])).toEqual([
        [0, 1048575],
        [1048576, 2097151],
        [2097152, 2097168],
      ]);
    } finally {
      await spool.dispose();
    }
    await spool.dispose();
    expect(await stat(dirname(path)).catch(() => null)).toBeNull();
    await expect(
      (async () => {
        for await (const _ of spool.open()) {
        }
      })(),
    ).rejects.toThrow("disposed");
  });

  test("streams new uploads at the supplied key without taking spool ownership", async () => {
    const { storage, ranges } = fixture();
    storage.putObjectStream = async (input) => {
      expect(input.key).toBe(key);
      expect(input.byteSize).toBe(expected.bytes);
      expect(input.sha256).toBe(expected.sha256);
      expect(input.contentType).toBe("application/x-tar");
      const digest = createHash("sha256");
      for await (const chunk of input.chunks) digest.update(chunk);
      expect(digest.digest("hex")).toBe(expected.sha256);
    };
    await uploadWorkspaceArchiveSpool(storage, key, source());
    expect(ranges.length).toBe(3);
  });

  test("always verifies successfully stored bytes, not forged SHA metadata", async () => {
    const { storage, ranges } = fixture();
    await uploadWorkspaceArchiveSpool(storage, key, source());
    expect(ranges.length).toBe(3);
    const corrupt = fixture(new Uint8Array(payload.length));
    await expect(uploadWorkspaceArchiveSpool(corrupt.storage, key, source())).rejects.toThrow(
      "digest",
    );
  });

  test("rejects a successful write that never becomes visible, after bounded readback retries", async () => {
    const { storage, ranges } = fixture();
    let heads = 0;
    storage.headObject = async () => {
      heads += 1;
      return null;
    };
    const slept: number[] = [];
    await expect(
      uploadWorkspaceArchiveSpool(storage, key, source(), {
        readbackRetryDelaysMs: [1, 2, 3],
        sleep: async (ms) => {
          slept.push(ms);
        },
      }),
    ).rejects.toMatchObject({ code: "archive_object_missing", retryable: false });
    expect(slept).toEqual([1, 2, 3]);
    expect(heads).toBe(4);
    expect(ranges).toEqual([]);
  });

  test("tolerates an object store without read-after-write consistency", async () => {
    const { storage, ranges } = fixture();
    const head = storage.headObject!;
    const range = storage.getObjectRange!;
    let heads = 0;
    let staleRange = true;
    // Not visible on the first HEAD; then visible but its first pinned range
    // read lands on a replica that has not caught up yet.
    storage.headObject = async (objectKey) => (++heads === 1 ? null : await head(objectKey));
    storage.getObjectRange = async (input) => {
      if (staleRange) {
        staleRange = false;
        return null;
      }
      return await range(input);
    };
    const slept: number[] = [];
    await uploadWorkspaceArchiveSpool(storage, key, source(), {
      readbackRetryDelaysMs: [5, 10, 20],
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    expect(slept).toEqual([5, 10]);
    expect(ranges.length).toBe(3);
  });

  test("does not retry a readback whose content is wrong", async () => {
    const corrupt = fixture(new Uint8Array(payload.length));
    const slept: number[] = [];
    await expect(
      uploadWorkspaceArchiveSpool(corrupt.storage, key, source(), {
        sleep: async (ms) => {
          slept.push(ms);
        },
      }),
    ).rejects.toMatchObject({ code: "archive_hash_mismatch" });
    expect(slept).toEqual([]);
  });

  for (const stage of ["upload", "readback"] as const) {
    test(`classifies ${stage} provider errors without full-body fallback`, async () => {
      const { storage, ranges } = fixture();
      const failure = new Error("synthetic provider error");
      if (stage === "upload")
        storage.putObjectStream = async () => {
          throw failure;
        };
      else
        storage.getObjectRange = async () => {
          throw failure;
        };
      await expect(uploadWorkspaceArchiveSpool(storage, key, source())).rejects.toMatchObject({
        code: "archive_hydration_failed",
        retryable: true,
        cause: failure,
      });
      expect(ranges).toEqual([]);
    });
  }

  for (const after of ["missing", "replaced", "same"] as const) {
    test(`rechecks HEAD after a null pinned range (${after})`, async () => {
      const { storage, ranges } = fixture();
      const head = storage.headObject!;
      let heads = 0;
      storage.headObject = async (objectKey) => {
        const result = await head(objectKey);
        if (++heads === 1) return result;
        return after === "missing"
          ? null
          : after === "replaced"
            ? { ...result, VersionToken: "v2" }
            : result;
      };
      storage.getObjectRange = async () => null;
      await expect(downloadWorkspaceArchiveSpool(storage, key, expected)).rejects.toMatchObject({
        code: after === "missing" ? "archive_object_missing" : "archive_hydration_failed",
        retryable: after !== "missing",
      });
      expect(heads).toBe(2);
      expect(ranges).toEqual([]);
    });
  }

  test("rejects a same-length disk spool alteration before fresh upload", async () => {
    const original = new Uint8Array([1, 2, 3]);
    const { storage } = fixture(original);
    const spool = await downloadWorkspaceArchiveSpool(storage, key, {
      bytes: original.length,
      sha256: hash(original),
    });
    try {
      await writeFile(spool.path, new Uint8Array([3, 2, 1]));
      storage.putObjectStream = async ({ chunks }) => {
        for await (const _ of chunks) {
        }
      };
      await expect(uploadWorkspaceArchiveSpool(storage, key, spool)).rejects.toMatchObject({
        code: "archive_hash_mismatch",
        retryable: false,
      });
    } finally {
      await spool.dispose();
    }
  });

  test("preserves producer integrity errors when a provider reports only its consequent abort", async () => {
    const { storage } = fixture();
    const spool = source();
    spool.open = async function* () {
      yield new Uint8Array(payload.length);
    };
    let producerFailure: unknown;
    storage.putObjectStream = async ({ chunks }) => {
      try {
        for await (const _ of chunks) {
        }
      } catch (error) {
        producerFailure = error;
        throw new DOMException("request aborted", "AbortError");
      }
    };
    const failure = await uploadWorkspaceArchiveSpool(storage, key, spool).catch(
      (error: unknown) => error,
    );
    expect(failure).toBe(producerFailure);
    expect(failure).toMatchObject({ code: "archive_hash_mismatch", retryable: false });
  });

  test("a provider may answer once it has every byte, before it asks for the end", async () => {
    const { storage, ranges } = fixture();
    storage.putObjectStream = async ({ chunks, byteSize }) => {
      const reader = chunks[Symbol.asyncIterator]();
      let received = 0;
      while (received < byteSize) received += (await reader.next()).value!.byteLength;
    };
    const written: number[] = [];
    await uploadWorkspaceArchiveSpool(storage, key, source(), {
      onTransfer: ({ kind, bytes }) => {
        if (kind === "write") written.push(bytes);
      },
    });
    expect(written).toEqual([100, payload.length - 100]);
    expect(ranges.length).toBeGreaterThan(0);
  });

  test("the last chunk is never sent from a source with other bytes", async () => {
    const { storage } = fixture();
    const spool = source();
    spool.open = async function* () {
      yield payload.subarray(0, 100);
      yield new Uint8Array(payload.length - 100);
    };
    let received = 0;
    storage.putObjectStream = async ({ chunks }) => {
      for await (const chunk of chunks) received += chunk.byteLength;
    };
    await expect(uploadWorkspaceArchiveSpool(storage, key, spool)).rejects.toMatchObject({
      code: "archive_hash_mismatch",
    });
    expect(received).toBe(100);
  });

  for (const consumption of ["none", "partial", "swallowed-mismatch", "short", "long"] as const) {
    test(`rejects fresh upload with ${consumption} stream consumption`, async () => {
      const { storage } = fixture();
      const spool = source();
      if (["swallowed-mismatch", "short", "long"].includes(consumption)) {
        spool.open = async function* () {
          yield new Uint8Array(
            consumption === "short"
              ? 1
              : consumption === "long"
                ? payload.length + 1
                : payload.length,
          );
        };
      }
      storage.putObjectStream = async ({ chunks }) => {
        if (consumption === "none") return;
        if (consumption === "partial") {
          for await (const _ of chunks) {
            break;
          }
          return;
        }
        try {
          for await (const _ of chunks) {
          }
        } catch {
          /* Simulate a provider swallowing producer failure. */
        }
      };
      await expect(uploadWorkspaceArchiveSpool(storage, key, spool)).rejects.toBeInstanceOf(
        WorkspaceArchiveStorageError,
      );
    });
  }

  test("snapshots expected download metadata before provider callbacks can mutate it", async () => {
    const original = new Uint8Array([1, 2, 3]);
    const corrupt = new Uint8Array([3, 2, 1]);
    const mutable = { bytes: original.length, sha256: hash(original) };
    const { storage } = fixture(corrupt);
    const head = storage.headObject!;
    storage.headObject = async (objectKey) => {
      mutable.sha256 = hash(corrupt);
      return head(objectKey);
    };
    const result = await downloadWorkspaceArchiveSpool(storage, key, mutable).catch(
      (error: unknown) => error,
    );
    if (result && typeof result === "object" && "dispose" in result)
      await (result as { dispose(): Promise<void> }).dispose();
    expect(result).toMatchObject({ code: "archive_hash_mismatch", retryable: false });
  });

  test("snapshots expected download metadata before its first await", async () => {
    const original = new Uint8Array([1, 2, 3]);
    const mutable = { bytes: original.length, sha256: hash(original) };
    const { storage } = fixture(original);
    const pending = downloadWorkspaceArchiveSpool(storage, key, mutable);
    mutable.bytes = 0;
    mutable.sha256 = hash(new Uint8Array());
    const spool = await pending;
    try {
      expect(spool.byteSize).toBe(original.length);
      expect(spool.sha256).toBe(hash(original));
    } finally {
      await spool.dispose();
    }
  });

  for (const failure of [
    "missing",
    "size",
    "truncated",
    "oversized",
    "drift",
    "final-drift",
    "final-missing",
    "final-size",
    "range-missing",
    "provider",
    "digest",
    "token",
  ] as const) {
    test(`rejects ${failure} and cleans partial spools`, async () => {
      const before = (await readdir(tmpdir())).filter((name) =>
        name.startsWith("opengeni-workspace-archive-"),
      );
      const { storage } = fixture();
      const head = storage.headObject!;
      const range = storage.getObjectRange!;
      let heads = 0;
      storage.headObject = async () => {
        const value = await head(key);
        if (failure === "missing") return null;
        if (failure === "range-missing" && ++heads > 1) return null;
        if (failure === "size") return { ...value, ContentLength: 1 };
        if (failure === "token") return { ...value, VersionToken: "" };
        if (failure === "final-drift" && ++heads > 1) return { ...value, VersionToken: "v2" };
        if (failure === "final-missing" && ++heads > 1) return null;
        if (failure === "final-size" && ++heads > 1) return { ...value, ContentLength: 1 };
        return value;
      };
      storage.getObjectRange = async (input) => {
        if (failure === "range-missing") return null;
        if (failure === "provider") throw new Error("provider failure");
        const value = (await range(input))!;
        if (failure === "truncated") value.bytes = value.bytes.slice(1);
        if (failure === "oversized") value.bytes = new Uint8Array(value.bytes.length + 1);
        if (failure === "drift") value.versionToken = "v2";
        if (failure === "digest") value.bytes[0] ^= 1;
        return value;
      };
      const error = await downloadWorkspaceArchiveSpool(storage, key, expected).catch(
        (failureCause: unknown) => failureCause,
      );
      expect(error).toBeInstanceOf(WorkspaceArchiveStorageError);
      const missing = ["missing", "range-missing", "final-missing"].includes(failure);
      const retryable = ["drift", "final-drift", "provider"].includes(failure);
      expect(error).toMatchObject({
        code: missing
          ? "archive_object_missing"
          : retryable || failure === "token"
            ? "archive_hydration_failed"
            : "archive_hash_mismatch",
        retryable,
      });
      expect(
        (await readdir(tmpdir())).filter((name) => name.startsWith("opengeni-workspace-archive-")),
      ).toEqual(before);
    });
  }

  test("supports empty objects and validates their digest", async () => {
    const { storage, ranges } = fixture(new Uint8Array());
    const spool = await downloadWorkspaceArchiveSpool(storage, key, {
      bytes: 0,
      sha256: hash(new Uint8Array()),
    });
    await spool.dispose();
    expect(ranges).toEqual([]);
    await expect(
      downloadWorkspaceArchiveSpool(storage, key, { bytes: 0, sha256: expected.sha256 }),
    ).rejects.toThrow("digest");
  });

  test("fails explicitly without bounded primitives, before uploading", async () => {
    for (const primitive of ["headObject", "getObjectRange", "putObjectStream"] as const) {
      const { storage } = fixture();
      delete storage[primitive];
      await expect(uploadWorkspaceArchiveSpool(storage, key, source())).rejects.toThrow(
        "unsupported",
      );
      await expect(uploadWorkspaceArchiveSpool(storage, key, source())).rejects.toMatchObject({
        code: "archive_hydration_failed",
        retryable: false,
      });
      if (primitive !== "putObjectStream") {
        await expect(downloadWorkspaceArchiveSpool(storage, key, expected)).rejects.toThrow(
          "unsupported",
        );
        await expect(downloadWorkspaceArchiveSpool(storage, key, expected)).rejects.toMatchObject({
          code: "archive_hydration_failed",
          retryable: false,
        });
      }
    }
  });

  test("invalid expected integrity metadata is nonretryable configuration failure", async () => {
    for (const invalid of [
      { bytes: -1, sha256: expected.sha256 },
      { bytes: 1, sha256: "invalid" },
    ]) {
      const { storage } = fixture();
      await expect(downloadWorkspaceArchiveSpool(storage, key, invalid)).rejects.toMatchObject({
        code: "archive_hydration_failed",
        retryable: false,
      });
    }
  });
});

describe("proving a stored workspace archive", () => {
  const v1 = hash(Buffer.from("v1"));
  test("an upload returns the version its readback proved and reports its bytes", async () => {
    const { storage, ranges } = fixture();
    const moved = { write: 0, readback: 0 };
    const verified = await uploadWorkspaceArchiveSpool(storage, key, source(), {
      onTransfer: ({ kind, bytes }) => {
        moved[kind] += bytes;
      },
    });
    expect(verified).toEqual({ versionTokenSha256: v1 });
    expect(moved).toEqual({ write: payload.length, readback: payload.length });
    expect(ranges).toHaveLength(3);
  });
  test("the proved version is one HEAD: no byte is read", async () => {
    const { storage, ranges } = fixture();
    const read: number[] = [];
    expect(
      await verifyStoredWorkspaceArchiveObject(storage, key, expected, {
        versionTokenSha256: v1,
        onTransfer: ({ bytes }) => read.push(bytes),
      }),
    ).toEqual({ versionTokenSha256: v1, readBytes: 0 });
    expect(ranges).toHaveLength(0);
    expect(read).toEqual([]);
  });
  test("no recorded version, or a different one, reads and hashes every byte once", async () => {
    for (const versionTokenSha256 of [undefined, hash(Buffer.from("v0"))]) {
      const { storage, ranges } = fixture();
      let read = 0;
      expect(
        await verifyStoredWorkspaceArchiveObject(storage, key, expected, {
          ...(versionTokenSha256 ? { versionTokenSha256 } : {}),
          onTransfer: ({ bytes }) => {
            read += bytes;
          },
        }),
      ).toEqual({ versionTokenSha256: v1, readBytes: payload.length });
      expect(ranges).toHaveLength(3);
      expect(read).toBe(payload.length);
    }
  });
  test("a missing, resized or corrupt object is never proved", async () => {
    const missing = fixture();
    (missing.storage as { headObject: () => Promise<null> }).headObject = async () => null;
    await expect(
      verifyStoredWorkspaceArchiveObject(missing.storage, key, expected, {
        versionTokenSha256: v1,
      }),
    ).rejects.toMatchObject({ code: "archive_object_missing" });
    const corrupt = payload.slice();
    corrupt[5] = 1;
    await expect(
      verifyStoredWorkspaceArchiveObject(fixture(corrupt).storage, key, expected),
    ).rejects.toMatchObject({ code: "archive_hash_mismatch" });
    // Same version, wrong size: not proved by HEAD, and the full read fails.
    await expect(
      verifyStoredWorkspaceArchiveObject(fixture(payload.subarray(1)).storage, key, expected, {
        versionTokenSha256: v1,
      }),
    ).rejects.toMatchObject({ code: "archive_hash_mismatch" });
  });
});
