import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ArtifactOfficeSourceUnsupportedError,
  prepareArtifactOfficeImport,
  type PreparedArtifactOfficeImport,
} from "@opengeni/artifact-tool/office-import";
import {
  EDITABLE_ARTIFACT_ORIGINAL_IMPORT_MAX_BYTES,
  MAX_EDITABLE_ARTIFACT_SNAPSHOT_BYTES,
} from "@opengeni/core/editable-artifacts";
import {
  type IsolatedProcessLimits,
  IsolatedProcessStoppedError,
  isolatedProcessAvailable,
  runIsolatedProcess,
} from "@opengeni/documents";
import { documentReadingBytes } from "./document-reading";
import {
  OFFICE_SOURCE_FILE,
  type OfficeImportProcessArgs,
  type OfficeImportProcessHeader,
} from "./editable-artifact-office-import-process";

const MIB = 1024 * 1024;

export type PrepareOfficeImport = (
  input: Parameters<typeof prepareArtifactOfficeImport>[0] & Readonly<{ signal?: AbortSignal }>,
) => Promise<PreparedArtifactOfficeImport>;

/**
 * Imports an Office file in its own process, so a large file neither holds up
 * the API's other requests nor takes their memory. A host known not to have one
 * (compiled, or bundled without the entrypoint) imports in this process.
 */
export function officeImportPreparation(
  facadeEntrypoint: string,
  options: Readonly<{ limits?: Partial<IsolatedProcessLimits>; entry?: URL }> = {},
): PrepareOfficeImport {
  const entry = options.entry ?? defaultProcessUrl();
  if (!canRun(entry)) {
    console.warn(
      "[office-import] no separate import process on this host; a large Office file will hold up other requests while it is imported",
    );
    return prepareArtifactOfficeImport;
  }
  return async ({ facade: _loadedAgainByTheProcess, bytes, signal, ...input }) => {
    const args: OfficeImportProcessArgs = { facade: pathToFileURL(facadeEntrypoint).href, input };
    const result = await runIsolatedProcess({
      script: SCRIPT,
      args: { entry: entry.href, args },
      files: { [OFFICE_SOURCE_FILE]: bytes },
      limits: {
        // With the wait for a turn, still inside the server's idle timeout.
        milliseconds: 150_000,
        memoryBytes: documentReadingBytes(),
        directoryBytes:
          EDITABLE_ARTIFACT_ORIGINAL_IMPORT_MAX_BYTES +
          MAX_EDITABLE_ARTIFACT_SNAPSHOT_BYTES +
          64 * MIB,
        resultBytes: MAX_EDITABLE_ARTIFACT_SNAPSHOT_BYTES + MIB,
        ...options.limits,
      },
      signal,
    });
    return readResult(result, input);
  };
}

const SCRIPT = `
export default async ({ args: { entry, args }, write }) => {
  const { runOfficeImportProcess } = await import(entry);
  await runOfficeImportProcess(args, write);
};
`;

const EXTENSIONS = { spreadsheet: ".xlsx", document: ".docx", presentation: ".pptx" } as const;

function readResult(
  result: Uint8Array,
  expected: OfficeImportProcessArgs["input"],
): PreparedArtifactOfficeImport {
  const end = result.indexOf(10);
  if (end < 0) throw new IsolatedProcessStoppedError();
  const header = JSON.parse(
    new TextDecoder().decode(result.subarray(0, end)),
  ) as OfficeImportProcessHeader;
  if ("refused" in header) {
    const { cause } = header.refused;
    throw new ArtifactOfficeSourceUnsupportedError(EXTENSIONS[expected.modality], {
      cause: cause && Object.assign(new Error(cause.message), { name: cause.name }),
    });
  }
  const { snapshot } = header.prepared;
  const bytes = result.subarray(end + 1);
  if (
    snapshot.modality !== expected.modality ||
    snapshot.kernelVersion !== expected.expectedKernelVersion ||
    snapshot.byteSize !== bytes.byteLength
  ) {
    throw new TypeError("The Office import process returned a different snapshot");
  }
  return { ...header.prepared, snapshot: { ...snapshot, bytes } };
}

function defaultProcessUrl(): URL {
  // As for the kernel threads: TypeScript from source, a sibling JavaScript
  // file in the API bundle.
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  return new URL(`./editable-artifact-office-import-process.${extension}`, import.meta.url);
}

function canRun(entry: URL): boolean {
  return (
    isolatedProcessAvailable() &&
    entry.protocol === "file:" &&
    existsSync(fileURLToPath(entry)) &&
    // Node runs only the built file.
    (!entry.pathname.endsWith(".ts") || process.versions.bun !== undefined)
  );
}
