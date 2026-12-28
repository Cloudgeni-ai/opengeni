import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ArtifactOfficeSourceUnsupportedError,
  prepareArtifactOfficeImport,
} from "@opengeni/artifact-tool/office-import";
import { currentEditableArtifactCompatibility } from "@opengeni/contracts/editable-artifacts";
import { IsolatedProcessLimitError, IsolatedProcessStoppedError } from "@opengeni/documents";

import {
  officeImportPreparation,
  type PrepareOfficeImport,
} from "../src/editable-artifact-office-import-runner";

const TARGET = "linux-x64-gnu";
const KERNEL = "kernel/1";
const { modelSchemaVersion, snapshotVersion } = currentEditableArtifactCompatibility("document");

/**
 * Stands in for the verified runtime. The "file" is JSON that says what the
 * import does; the snapshot bytes are the id of the process that ran it.
 */
const FORMULA_VALUES = {
  saved: { cells: ["Budget!D2:D50"], more: 3 },
  empty: { cells: ["Budget!E2"], more: 0 },
};
const FACADE = `
import { writeFileSync } from "node:fs";
export const FileBlob = { fromBytes: (bytes) => JSON.parse(new TextDecoder().decode(bytes)) };
export const DocumentFile = {
  async importDocx(work) {
    if (work.pidFile) writeFileSync(work.pidFile, String(process.pid));
    if (work.busyMs) for (const end = Date.now() + work.busyMs; Date.now() < end; );
    if (work.refuse) throw Object.assign(new Error(work.refuse.message), { name: work.refuse.name });
    if (work.crash) process.kill(process.pid, "SIGKILL");
    if (work.fill) {
      const held = [];
      for (;;) held.push(new Uint8Array(16 * 1024 * 1024).fill(1)) && (await new Promise((next) => setTimeout(next, 10)));
    }
    return work;
  },
};
export const officeImportLeftOut = () => ["comments"];
export const officeImportFormulaValues = () => (${JSON.stringify(FORMULA_VALUES)});
export const disposeArtifact = () => {};
export const createArtifactSnapshot = (work) => {
  if (work.broken) throw new TypeError("snapshot broken");
  return {
    schemaVersion: 1,
    modality: "document",
    runtimeTarget: "${TARGET}",
    kernelVersion: "${KERNEL}",
    modelSchemaVersion: ${modelSchemaVersion},
    snapshotVersion: ${snapshotVersion},
    stateHash: "sha256:${"a".repeat(64)}",
    nativeRevision: 3,
    snapshotBytes: new TextEncoder().encode(work.text ?? String(process.pid)),
  };
};
`;

let directory: string;
let facadePath: string;
let prepare: PrepareOfficeImport;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "office-import-runner-"));
  facadePath = join(directory, "facade.mjs");
  await writeFile(facadePath, FACADE);
  prepare = officeImportPreparation(facadePath);
});
afterAll(async () => await rm(directory, { recursive: true, force: true }));

async function input(work: object, signal?: AbortSignal) {
  return {
    facade: await import(pathToFileURL(facadePath).href),
    modality: "document" as const,
    filename: "plan.docx",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" as const,
    bytes: new TextEncoder().encode(JSON.stringify(work)),
    expectedRuntimeTarget: TARGET,
    expectedKernelVersion: KERNEL,
    ...(signal ? { signal } : {}),
  };
}

const failure = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("Office import in its own process", () => {
  test("returns what the import in this process returns", async () => {
    // A line break in the snapshot must not end the header early.
    const same = await input({ text: "first\nsecond\n" });
    const expected = await prepareArtifactOfficeImport(same);
    const result = await prepare(same);
    expect(new Uint8Array(result.snapshot.bytes)).toEqual(expected.snapshot.bytes);
    expect({ ...result, snapshot: { ...result.snapshot, bytes: null } }).toEqual({
      ...expected,
      snapshot: { ...expected.snapshot, bytes: null },
    });
    expect(result.leftOut).toEqual(["comments"]);
    expect(result.formulaValues).toEqual(FORMULA_VALUES);
  });

  test("runs elsewhere, so this process keeps working meanwhile", async () => {
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 10);
    const result = await prepare(await input({ busyMs: 1_000 })).finally(() =>
      clearInterval(timer),
    );
    expect(new TextDecoder().decode(result.snapshot.bytes)).not.toBe(String(process.pid));
    expect(ticks).toBeGreaterThan(20);
  });

  test("keeps a refusal's name and text, and nothing refused about another error", async () => {
    const refuse = { name: "DocxImportError", message: "Tables are not supported" };
    const refused = (await failure(
      prepare(await input({ refuse })),
    )) as ArtifactOfficeSourceUnsupportedError;
    expect(refused).toBeInstanceOf(ArtifactOfficeSourceUnsupportedError);
    expect(refused.cause).toMatchObject(refuse);
    const broken = (await failure(prepare(await input({ broken: true })))) as Error;
    expect(broken).not.toBeInstanceOf(ArtifactOfficeSourceUnsupportedError);
    expect(broken.message).toBe("snapshot broken");
  });

  test("does not accept a snapshot of another kernel", async () => {
    const other = { ...(await input({})), expectedKernelVersion: "kernel/2" };
    await expect(prepare(other)).rejects.toThrow("verified native runtime boundary");
  });

  test("ends an import that takes too long, too much memory, or crashes", async () => {
    const quick = officeImportPreparation(facadePath, { limits: { milliseconds: 1_000 } });
    expect(await failure(quick(await input({ busyMs: 30_000 })))).toEqual(
      new IsolatedProcessLimitError("time"),
    );
    if (process.platform === "linux") {
      const small = officeImportPreparation(facadePath, {
        limits: { memoryBytes: 300 * 1024 * 1024 },
      });
      expect(await failure(small(await input({ fill: true })))).toEqual(
        new IsolatedProcessLimitError("memory"),
      );
    }
    expect(await failure(prepare(await input({ crash: true })))).toBeInstanceOf(
      IsolatedProcessStoppedError,
    );
  }, 30_000);

  test("ends with the request it belongs to", async () => {
    const pidFile = join(directory, "pid");
    const request = new AbortController();
    const importing = failure(prepare(await input({ pidFile, busyMs: 30_000 }, request.signal)));
    const deadline = Date.now() + 10_000;
    while (!existsSync(pidFile) && Date.now() < deadline) await Bun.sleep(10);
    const gone = new Error("the client left");
    request.abort(gone);
    expect(await importing).toBe(gone);
    const pid = Number(await readFile(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  }, 30_000);

  test("a host without the import process's file imports in its own process", () => {
    const entry = pathToFileURL(join(directory, "missing.js"));
    expect(officeImportPreparation(facadePath, { entry })).toBe(prepareArtifactOfficeImport);
    expect(prepare).not.toBe(prepareArtifactOfficeImport);
  });
});
