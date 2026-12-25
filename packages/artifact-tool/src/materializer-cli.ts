#!/usr/bin/env node

import { createHash } from "node:crypto";
import { once } from "node:events";

import {
  SPREADSHEET_ARTIFACT_PROJECTION_MAX_BYTES,
  SPREADSHEET_ARTIFACT_VIEWPORT_MAX_CELLS,
  SPREADSHEET_DEFAULT_ROW_HEIGHT,
  SPREADSHEET_DEFAULT_COLUMN_WIDTH,
  SPREADSHEET_MAX_DIMENSION_PIXELS,
  decodeSpreadsheetMetadataKernelProjection,
  decodeSpreadsheetViewportKernelProjection,
  encodeSpreadsheetMetadataKernelQuery,
  encodeSpreadsheetViewportKernelQuery,
  type SpreadsheetArtifactProjectedCellValue,
  type SpreadsheetArtifactFormulaError,
} from "@opengeni/contracts/editable-artifacts";
import {
  COMMITTED_TRANSACTION_PROTOCOL_VERSION,
  EDITABLE_ARTIFACT_MATERIALIZATION_SOURCE_VERSIONS,
  SPREADSHEET_ARTIFACT_MODEL_SCHEMA_VERSION,
  SPREADSHEET_COLLABORATION_SNAPSHOT_VERSION,
  type EditableArtifactMaterializationSourceVersions,
} from "@opengeni/contracts/editable-artifact-versions";

import {
  DocumentMaterializationError,
  docxSemanticHash,
  exportProjectedDocumentDocx,
  projectNativeDocument,
} from "./materializer-document";
import {
  PresentationMaterializationError,
  exportProjectedPresentationPptx,
  pptxSemanticHash,
  projectNativePresentation,
} from "./materializer-presentation";
import { NativeSpreadsheetSession } from "./native";
import { importExportedXlsx, SpreadsheetXlsxCodec } from "./spreadsheet-xlsx-codec";
import { Workbook, type SerializedWorkbook } from "./spreadsheet";
import { serializeCellValue } from "./spreadsheet/cell-values";
import { loadConfiguredArtifactKernelRuntime } from "./runtime-development";
import type { ArtifactKernelRuntime } from "./runtime";

const IDENTITY_ARGUMENT = "--opengeni-materializer-identity-v1";
const MATERIALIZE_ARGUMENT = "--opengeni-materialize-v1";
const VERIFY_ARGUMENT = "--opengeni-verify-materialization-v1";
const INPUT_MAGIC = bytes("OGAMI001");
const VERIFY_INPUT_MAGIC = bytes("OGAVI001");
const OUTPUT_MAGIC = bytes("OGAMO001");
const VERIFY_OUTPUT_MAGIC = bytes("OGAVO001");
const ERROR_MAGIC = bytes("OGAME001");
const MAX_METADATA_BYTES = 256 * 1024;
const MAX_SOURCE_BYTES = 512 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 512 * 1024 * 1024;
const MAX_PROJECTED_RECTANGLE_CELLS = 1_000_000;
const VIEWPORT_EDGE = 128;
const XLSX_CODEC_ID = "opengeni.xlsx";
const DOCX_CODEC_ID = "opengeni.docx";
const PPTX_CODEC_ID = "opengeni.pptx";
const EMPTY_FONT_REGISTRY_HASH = sha256(bytes("opengeni:no-font-registry:v1"));
const POLICY_HASH = sha256(bytes("opengeni:materializer:xlsx-native-projection:v2:dimensions"));

export type EditableArtifactMaterializerModality = "spreadsheet" | "document" | "presentation";
export type EditableArtifactMaterializerFormat = "xlsx" | "docx" | "pptx";
export type EditableArtifactMaterializerCodecId =
  | typeof XLSX_CODEC_ID
  | typeof DOCX_CODEC_ID
  | typeof PPTX_CODEC_ID;

/**
 * The one export codec per artifact type. The API derives the formats it
 * offers from this table and the verified runtime's codec versions.
 */
export const EDITABLE_ARTIFACT_MATERIALIZER_CODECS = Object.freeze({
  spreadsheet: Object.freeze({ format: "xlsx", codecId: XLSX_CODEC_ID }),
  document: Object.freeze({ format: "docx", codecId: DOCX_CODEC_ID }),
  presentation: Object.freeze({ format: "pptx", codecId: PPTX_CODEC_ID }),
} as const satisfies Record<
  EditableArtifactMaterializerModality,
  Readonly<{
    format: EditableArtifactMaterializerFormat;
    codecId: EditableArtifactMaterializerCodecId;
  }>
>);

export type EditableArtifactMaterializerModalityVersions =
  EditableArtifactMaterializationSourceVersions;

/** Current durable versions each modality's materialization input must carry. */
export const EDITABLE_ARTIFACT_MATERIALIZER_MODALITY_VERSIONS =
  EDITABLE_ARTIFACT_MATERIALIZATION_SOURCE_VERSIONS;

export type EditableArtifactNativeMaterializerCapabilities = Readonly<{
  protocol: "OGAMC001";
  runtimeKind: "native";
  runtimeTarget: string;
  kernelVersion: string;
  codecVersions: Readonly<Partial<Record<EditableArtifactMaterializerCodecId, string>>>;
  fontRegistryHash: string;
  policyHash: string;
  maxOutputBytes: number;
  supportedModelSchemaVersions: readonly [typeof SPREADSHEET_ARTIFACT_MODEL_SCHEMA_VERSION];
  supportedOperationProtocolVersions: readonly [typeof COMMITTED_TRANSACTION_PROTOCOL_VERSION];
  supportedSnapshotProtocolVersions: readonly [typeof SPREADSHEET_COLLABORATION_SNAPSHOT_VERSION];
  /**
   * Additive per-modality versions. The three spreadsheet-only lists above
   * stay for older readers; a modality is materializable only when it is
   * listed here and its codec is in codecVersions.
   */
  modalityVersions: Readonly<
    Partial<
      Record<EditableArtifactMaterializerModality, EditableArtifactMaterializerModalityVersions>
    >
  >;
}>;

type MaterializationManifest = Readonly<{
  protocol: "OGAMJ001";
  artifactId: string;
  jobId: string;
  versionId: string;
  modality: "spreadsheet" | "document" | "presentation";
  inputSnapshotId: string;
  targetHeadSequence: number;
  stateHash: string;
  sourceByteSize: number;
  sourceContentHash: string;
  modelSchemaVersion: number;
  /** Null for documents and presentations, which have no CRDT protocol versions. */
  operationProtocolVersion: number | null;
  snapshotProtocolVersion: number | null;
  format: "xlsx" | "pptx" | "docx" | "pdf" | "png" | "webp";
  codecId: string;
  normalizedOptions: Readonly<Record<string, never>>;
  optionsHash: string;
  codecVersion: string;
  kernelVersion: string;
  fontRegistryHash: string;
  policyHash: string;
}>;

type SemanticCell = Readonly<{
  row: number;
  column: number;
  formula: string | null;
  value: SpreadsheetArtifactProjectedCellValue;
}>;

type SemanticSheet = Readonly<{
  name: string;
  cells: readonly SemanticCell[];
  /** Omitted together when empty, preserving dimension-free semantic hashes. */
  rowHeights?: readonly (readonly [number, number])[];
  columnWidths?: readonly (readonly [number, number])[];
}>;

type SemanticWorkbook = Readonly<{
  version: 1;
  sheets: readonly SemanticSheet[];
}>;

type ProjectedWorkbook = Readonly<{
  workbook: Workbook;
  semanticHash: string;
}>;

type NativeSourceDiagnosticSubcode = "input_framing" | "snapshot_open" | "state_mismatch";

export async function runArtifactMaterializerCli(
  args: readonly string[],
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<void> {
  if (args.length !== 1) throw new Error("unsupported materializer command");
  const command = args[0];
  if (command === IDENTITY_ARGUMENT) {
    const capabilities = await loadCapabilities(environment);
    process.stdout.write(JSON.stringify(capabilities));
    return;
  }
  if (command === MATERIALIZE_ARGUMENT) {
    try {
      await materialize(environment);
    } catch (error) {
      if (!(error instanceof MaterializerCliError)) throw error;
      await writeTypedError(error.code, error.diagnosticSubcode);
    }
    return;
  }
  if (command === VERIFY_ARGUMENT) {
    try {
      await verifyMaterialization(environment);
    } catch (error) {
      if (!(error instanceof MaterializerCliError)) throw error;
      await writeTypedError(error.code, error.diagnosticSubcode);
    }
    return;
  }
  throw new Error("unsupported materializer command");
}

async function loadCapabilities(
  environment: Readonly<Record<string, string | undefined>>,
): Promise<EditableArtifactNativeMaterializerCapabilities> {
  const loaded = await loadRuntime(environment);
  return editableArtifactMaterializerCapabilitiesForRuntime(
    loaded.runtime,
    loaded.location.artifactTool.packageVersion,
  );
}

async function materialize(
  environment: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  let manifest: MaterializationManifest;
  let source: Uint8Array;
  try {
    const reader = new InputReader(process.stdin);
    assertBytes(await reader.readExactly(INPUT_MAGIC.byteLength), INPUT_MAGIC, "input protocol");
    const header = await reader.readExactly(12);
    const headerView = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const metadataLength = headerView.getUint32(0, true);
    const sourceLength = safeU64(headerView, 4, "source length");
    if (metadataLength < 2 || metadataLength > MAX_METADATA_BYTES) throw invalidSource();
    if (sourceLength <= 0 || sourceLength > MAX_SOURCE_BYTES) throw unsupported();
    manifest = decodeManifest(await reader.readExactly(metadataLength));
    if (sourceLength !== manifest.sourceByteSize) throw invalidSource();
    source = await reader.readExactly(sourceLength);
    await reader.assertEof();
    if (sha256(source) !== manifest.sourceContentHash) throw invalidSource();
  } catch (error) {
    throw classifyInvalidSource(error, "input_framing");
  }

  const loaded = await loadRuntime(environment);
  const capabilities = editableArtifactMaterializerCapabilitiesForRuntime(
    loaded.runtime,
    loaded.location.artifactTool.packageVersion,
  );
  assertManifestCompatibility(manifest, capabilities);

  const { output, semanticHash } = await exportForManifest(loaded.runtime, source, manifest);

  const metadata = canonicalBytes({
    byteSize: output.byteLength,
    codecId: manifest.codecId,
    codecVersion: manifest.codecVersion,
    contentHash: sha256(output),
    fontRegistryHash: manifest.fontRegistryHash,
    format: manifest.format,
    headSequence: manifest.targetHeadSequence,
    kernelVersion: manifest.kernelVersion,
    mimeType: MIME_TYPES[manifest.format as EditableArtifactMaterializerFormat],
    policyHash: manifest.policyHash,
    protocol: "OGAMR001",
    semanticHash,
    stateHash: manifest.stateHash,
  });
  await writeFrame(OUTPUT_MAGIC, metadata, output);
}

async function verifyMaterialization(
  environment: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const reader = new InputReader(process.stdin);
  assertBytes(
    await reader.readExactly(VERIFY_INPUT_MAGIC.byteLength),
    VERIFY_INPUT_MAGIC,
    "verification protocol",
  );
  const header = await reader.readExactly(12);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const metadataLength = view.getUint32(0, true);
  const outputLength = safeU64(view, 4, "verification output length");
  if (metadataLength < 2 || metadataLength > MAX_METADATA_BYTES) throw invalidSource();
  if (outputLength <= 0 || outputLength > MAX_OUTPUT_BYTES) throw unsupported();
  const metadata = decodeVerificationManifest(await reader.readExactly(metadataLength));
  const output = await reader.readExactly(outputLength);
  await reader.assertEof();
  const loaded = await loadCapabilities(environment);
  const codec = Object.values(EDITABLE_ARTIFACT_MATERIALIZER_CODECS).find(
    (candidate) => candidate.format === metadata.format,
  );
  if (
    !codec ||
    metadata.codecId !== codec.codecId ||
    loaded.codecVersions[codec.codecId] !== metadata.codecVersion
  ) {
    throw unsupported();
  }
  let semanticHash: string;
  try {
    semanticHash = await semanticHashForOutput(codec.format, output);
  } catch (error) {
    if (isOutOfMemory(error)) throw error;
    throw invalidOutput();
  }
  if (semanticHash !== metadata.expectedSemanticHash) throw invalidOutput();
  await writeFrame(
    VERIFY_OUTPUT_MAGIC,
    canonicalBytes({ protocol: "OGAVR001", semanticHash }),
    new Uint8Array(0),
  );
}

const MIME_TYPES: Readonly<Record<EditableArtifactMaterializerFormat, string>> = Object.freeze({
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
});

/**
 * Projects the native snapshot, writes the one codec for its modality and
 * reads the output back. Export/import equivalence is checked here for early
 * failure and again by a distinct verifier process after publication.
 */
async function exportForManifest(
  runtime: ArtifactKernelRuntime,
  source: Uint8Array,
  manifest: MaterializationManifest,
): Promise<Readonly<{ output: Uint8Array; semanticHash: string }>> {
  let output: Uint8Array;
  let semanticHash: string;
  if (manifest.modality === "spreadsheet") {
    ({ output, semanticHash } = await exportSpreadsheet(runtime, source, manifest));
    // Reading a large workbook back takes about as much memory as writing it,
    // and the written one is no longer needed.
    await releaseMemory();
  } else if (manifest.modality === "document") {
    const projected = projectModality(() =>
      projectNativeDocument(runtime, source, manifest.stateHash),
    );
    output = await writeModality(() => exportProjectedDocumentDocx(projected));
    semanticHash = projected.semanticHash;
  } else if (manifest.modality === "presentation") {
    const projected = projectModality(() =>
      projectNativePresentation(runtime, source, manifest.stateHash),
    );
    output = await writeModality(() => exportProjectedPresentationPptx(projected));
    semanticHash = projected.semanticHash;
  } else {
    throw unsupported();
  }
  if (output.byteLength <= 0 || output.byteLength > MAX_OUTPUT_BYTES) throw unsupported();
  let reimported: string;
  try {
    reimported = await semanticHashForOutput(
      EDITABLE_ARTIFACT_MATERIALIZER_CODECS[manifest.modality].format,
      output,
    );
  } catch (error) {
    // Running out of memory says nothing about the content.
    if (isOutOfMemory(error)) throw error;
    throw unsupported();
  }
  if (reimported !== semanticHash) throw unsupported();
  return Object.freeze({ output, semanticHash });
}

async function exportSpreadsheet(
  runtime: ArtifactKernelRuntime,
  source: Uint8Array,
  manifest: MaterializationManifest,
): Promise<Readonly<{ output: Uint8Array; semanticHash: string }>> {
  const { workbook, semanticHash } = await projectSpreadsheet(runtime, source, manifest);
  await releaseMemory();
  const blob = await SpreadsheetXlsxCodec.exportXlsx(workbook, {
    unsupportedContent: "error",
    fileName: "workbook.xlsx",
  });
  return Object.freeze({ output: new Uint8Array(await blob.arrayBuffer()), semanticHash });
}

/**
 * This process has a fixed memory budget, and garbage left between the steps
 * of a large export counts towards it.
 */
async function releaseMemory(): Promise<void> {
  // Finished work is only let go once the current task has ended.
  await new Promise((resolve) => setImmediate(resolve));
  Bun.gc(true);
}

function isOutOfMemory(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof RangeError && /out of memory/i.test(error.message)) return true;
  // The codecs wrap the errors of their libraries.
  return isOutOfMemory(error.cause);
}

function projectModality<T>(project: () => T): T {
  try {
    return project();
  } catch (error) {
    throw classifyModalityError(error);
  }
}

/**
 * A writer library that throws a type error on content it was handed cannot
 * carry that content: the export fails as unsupported, not as a crash that
 * would be retried. Other errors (such as running out of memory) keep their
 * meaning.
 */
async function writeModality(write: () => Promise<Uint8Array>): Promise<Uint8Array> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof TypeError) {
      // stderr keeps why, so a bug in our own writer code stays diagnosable.
      process.stderr.write(`${JSON.stringify({ writerFailure: error.message.slice(0, 1_024) })}\n`);
      throw unsupported();
    }
    throw classifyModalityError(error);
  }
}

function classifyModalityError(error: unknown): unknown {
  if (
    error instanceof DocumentMaterializationError ||
    error instanceof PresentationMaterializationError
  ) {
    return error.code === "unsupported_semantics" ? unsupported() : invalidSource(error.code);
  }
  return error;
}

async function semanticHashForOutput(
  format: EditableArtifactMaterializerFormat,
  output: Uint8Array,
): Promise<string> {
  switch (format) {
    case "xlsx":
      return semanticHashForWorkbook(await importExportedXlsx(output));
    case "docx":
      return await docxSemanticHash(output);
    case "pptx":
      return await pptxSemanticHash(output);
  }
}

const EMPTY_WORKBOOK_SHEET_NAME = "Sheet1";

async function projectSpreadsheet(
  runtime: ArtifactKernelRuntime,
  source: Uint8Array,
  manifest: MaterializationManifest,
): Promise<ProjectedWorkbook> {
  const { serialized, semanticHash } = serializedSpreadsheet(runtime, source, manifest);
  await releaseMemory();
  const workbook = Workbook.fromJSON(serialized);
  // Recalculation through the host projection must agree with every native
  // formula result before the Office codec is allowed to run.
  if (semanticHashForWorkbook(workbook) !== semanticHash) throw unsupported();
  return Object.freeze({ workbook, semanticHash });
}

/** Only the serialized copy outlives this call, not the native session or the cells read from it. */
function serializedSpreadsheet(
  runtime: ArtifactKernelRuntime,
  source: Uint8Array,
  manifest: MaterializationManifest,
): Readonly<{ serialized: SerializedWorkbook; semanticHash: string }> {
  const semantic = readSemanticWorkbook(runtime, source, manifest);
  return Object.freeze({
    serialized: toSerializedWorkbook(semantic),
    semanticHash: hashSemanticSheets(semantic.sheets),
  });
}

function readSemanticWorkbook(
  runtime: ArtifactKernelRuntime,
  source: Uint8Array,
  manifest: MaterializationManifest,
): SemanticWorkbook {
  let session: NativeSpreadsheetSession;
  try {
    session = NativeSpreadsheetSession.open(runtime, source);
  } catch {
    throw invalidSource("snapshot_open");
  }
  try {
    if (session.stateHash() !== manifest.stateHash) throw invalidSource("state_mismatch");
    const metadataLimit = Math.min(
      session.capabilities.maxQueryResponseBytes,
      SPREADSHEET_ARTIFACT_PROJECTION_MAX_BYTES,
    );
    const metadata = decodeSpreadsheetMetadataKernelProjection(
      session.query(
        encodeSpreadsheetMetadataKernelQuery({
          maxSheets: Math.max(1, session.capabilities.maxMetadataSheets),
          maxBytes: metadataLimit,
        }),
      ),
      {
        maxSheets: Math.max(1, session.capabilities.maxMetadataSheets),
        maxBytes: metadataLimit,
      },
    );
    if (metadata.modeledFeatures.hidden !== false || metadata.modeledFeatures.merges !== false) {
      throw unsupported();
    }
    let projectedRectangleCells = 0;
    const semanticSheets: SemanticSheet[] = [];
    for (const sheet of metadata.sheets) {
      const cells: SemanticCell[] = [];
      if (sheet.usedBounds) {
        const rows = sheet.usedBounds.endRow - sheet.usedBounds.startRow + 1;
        const columns = sheet.usedBounds.endColumn - sheet.usedBounds.startColumn + 1;
        const area = rows * columns;
        if (!Number.isSafeInteger(area) || area <= 0) throw invalidSource();
        projectedRectangleCells += area;
        if (projectedRectangleCells > MAX_PROJECTED_RECTANGLE_CELLS) throw unsupported();
        for (
          let row = sheet.usedBounds.startRow;
          row <= sheet.usedBounds.endRow;
          row += VIEWPORT_EDGE
        ) {
          const rowCount = Math.min(VIEWPORT_EDGE, sheet.usedBounds.endRow - row + 1);
          for (
            let column = sheet.usedBounds.startColumn;
            column <= sheet.usedBounds.endColumn;
            column += VIEWPORT_EDGE
          ) {
            const columnCount = Math.min(VIEWPORT_EDGE, sheet.usedBounds.endColumn - column + 1);
            const maxCells = rowCount * columnCount;
            if (maxCells > SPREADSHEET_ARTIFACT_VIEWPORT_MAX_CELLS) throw unsupported();
            const query = {
              sheetId: sheet.sheetId,
              startRow: row,
              startColumn: column,
              rowCount,
              columnCount,
              maxCells,
              maxBytes: metadataLimit,
            } as const;
            const viewport = decodeSpreadsheetViewportKernelProjection(
              session.query(encodeSpreadsheetViewportKernelQuery(query)),
              query,
            );
            for (const cell of viewport.cells) {
              assertRepresentableValue(cell.value);
              cells.push({
                row: cell.row,
                column: cell.column,
                formula: cell.formula,
                value: cell.value,
              });
            }
          }
        }
      }
      cells.sort((left, right) => left.row - right.row || left.column - right.column);
      semanticSheets.push({
        name: sheet.name,
        cells,
        ...semanticDimensions(sheet.rowHeights ?? [], sheet.columnWidths ?? []),
      });
    }
    // OOXML requires at least one <sheet>, and Excel rejects a sheetless
    // workbook as corrupt. A never-edited spreadsheet has no sheets yet, so it
    // exports as the single blank sheet a new workbook opens with. The
    // semantic hash then treats "no sheets" and "one blank Sheet1" alike,
    // which is safe because only this process and its verifier compare it.
    if (semanticSheets.length === 0) {
      semanticSheets.push({
        name: EMPTY_WORKBOOK_SHEET_NAME,
        cells: [],
        ...semanticDimensions([], []),
      });
    }
    return Object.freeze({ version: 1, sheets: semanticSheets });
  } finally {
    session.dispose();
  }
}

function toSerializedWorkbook(semantic: SemanticWorkbook): SerializedWorkbook {
  return {
    version: 1,
    worksheets: semantic.sheets.map((sheet, index) => ({
      id: `ws/native-${index + 1}`,
      name: sheet.name,
      showGridLines: true,
      freezePanes: { rows: 0, columns: 0 },
      cells: sheet.cells.map((cell) => ({
        row: cell.row,
        col: cell.column,
        value: cell.formula ? null : serializeCellValue(hostValue(cell.value)),
        formula: cell.formula,
        format: {},
      })),
      merges: [],
      columnWidths: (sheet.columnWidths ?? []).map(([dimensionIndex, pixels]) => [
        dimensionIndex,
        pixels,
      ]),
      rowHeights: (sheet.rowHeights ?? []).map(([dimensionIndex, pixels]) => [
        dimensionIndex,
        pixels,
      ]),
      tables: [],
      charts: [],
      sparklines: [],
      dataValidations: [],
      conditionalFormattings: [],
      images: [],
    })),
    comments: [],
  } as SerializedWorkbook;
}

function semanticHashForWorkbook(workbook: Workbook): string {
  return hashSemanticSheets(semanticSheetsOf(workbook));
}

/** One sheet at a time, so a workbook's cells are never all copied at once. */
function* semanticSheetsOf(workbook: Workbook): Generator<SemanticSheet> {
  for (const sheet of workbook.worksheets.items) {
    const cells: SemanticCell[] = [];
    for (const { row, col, data } of sheet.cellEntries()) {
      const value = data.formula ? workbook.valueAt(sheet, { row, col }) : data.value;
      cells.push({
        row,
        column: col,
        formula: data.formula,
        value: semanticValue(value, data.formula !== null),
      });
    }
    cells.sort((left, right) => left.row - right.row || left.column - right.column);
    yield {
      name: sheet.name,
      cells,
      ...semanticDimensions([...sheet.rowHeightEntries()], [...sheet.columnWidthEntries()]),
    };
  }
}

const HASHED_CELLS_PER_PART = 4_096;

/**
 * The hash of the canonical JSON of a {@link SemanticWorkbook}, made in parts:
 * for a large sheet that JSON is tens of megabytes. The bytes must stay equal
 * to `canonicalBytes`, because an older or newer process may compare the hash.
 */
function hashSemanticSheets(sheets: Iterable<SemanticSheet>): string {
  const hash = createHash("sha256");
  hash.update('{"version":1,"sheets":[');
  let separator = "";
  for (const { name, cells, ...dimensions } of sheets) {
    hash.update(`${separator}{"name":${JSON.stringify(name)},"cells":[`);
    for (let start = 0; start < cells.length; start += HASHED_CELLS_PER_PART) {
      const part = JSON.stringify(cells.slice(start, start + HASHED_CELLS_PER_PART));
      hash.update(`${start === 0 ? "" : ","}${part.slice(1, -1)}`);
    }
    const rest = JSON.stringify(dimensions).slice(1, -1);
    hash.update(rest ? `],${rest}}` : "]}");
    separator = ",";
  }
  hash.update("]}");
  return `sha256:${hash.digest("hex")}`;
}

function semanticDimensions(
  rows: readonly (readonly [number, number])[],
  columns: readonly (readonly [number, number])[],
): Pick<SemanticSheet, "rowHeights" | "columnWidths"> {
  const canonical = (
    entries: readonly (readonly [number, number])[],
    defaultPixels: number,
    maximumIndex: number,
  ): readonly (readonly [number, number])[] => {
    const sorted = [...entries].sort(([left], [right]) => left - right);
    let previous = -1;
    const result: (readonly [number, number])[] = [];
    for (const [index, pixels] of sorted) {
      if (
        !Number.isInteger(index) ||
        index <= previous ||
        index > maximumIndex ||
        !Number.isInteger(pixels) ||
        pixels < 1 ||
        pixels > SPREADSHEET_MAX_DIMENSION_PIXELS
      )
        throw unsupported();
      previous = index;
      if (pixels !== defaultPixels) result.push([index, pixels]);
    }
    return result;
  };
  const rowHeights = canonical(rows, SPREADSHEET_DEFAULT_ROW_HEIGHT, 1_048_575);
  const columnWidths = canonical(columns, SPREADSHEET_DEFAULT_COLUMN_WIDTH, 16_383);
  if (columnWidths.some(([, pixels]) => pixels < 6)) throw unsupported();
  return rowHeights.length === 0 && columnWidths.length === 0 ? {} : { rowHeights, columnWidths };
}

function semanticValue(value: unknown, formula: boolean): SpreadsheetArtifactProjectedCellValue {
  if (value === null || value === undefined) return { kind: "empty" };
  if (typeof value === "boolean") return { kind: "boolean", value };
  if (typeof value === "number" && Number.isFinite(value)) return { kind: "number", value };
  if (value instanceof Date) {
    const milliseconds = Date.prototype.getTime.call(value);
    if (!Number.isSafeInteger(milliseconds)) throw unsupported();
    return { kind: "date", value: new Date(milliseconds).toISOString() };
  }
  if (typeof value === "string") {
    if (formula) {
      const error = FORMULA_ERROR_TO_NATIVE[value];
      if (error) return { kind: "error", value: error };
      if (value === "#CYCLE!") return { kind: "error", value: { custom: value } };
    }
    return { kind: "text", value };
  }
  throw unsupported();
}

function hostValue(
  value: SpreadsheetArtifactProjectedCellValue,
): string | number | boolean | Date | null {
  switch (value.kind) {
    case "empty":
      return null;
    case "boolean":
    case "number":
    case "text":
      return value.value;
    case "date":
      return new Date(value.value);
    case "error": {
      if (typeof value.value === "object") return value.value.custom;
      const projected = NATIVE_ERROR_TO_FORMULA[value.value];
      if (!projected) throw unsupported();
      return projected;
    }
  }
}

function assertRepresentableValue(value: SpreadsheetArtifactProjectedCellValue): void {
  hostValue(value);
}

const NATIVE_ERROR_TO_FORMULA: Readonly<Record<string, string>> = Object.freeze({
  divide_by_zero: "#DIV/0!",
  value: "#VALUE!",
  reference: "#REF!",
  name: "#NAME?",
  number: "#NUM!",
  not_available: "#N/A",
});
const FORMULA_ERROR_TO_NATIVE: Readonly<Record<string, SpreadsheetArtifactFormulaError>> =
  Object.freeze({
    "#DIV/0!": "divide_by_zero",
    "#VALUE!": "value",
    "#REF!": "reference",
    "#NAME?": "name",
    "#NUM!": "number",
    "#N/A": "not_available",
  });

/**
 * Exact producer profile derived from the same verified native runtime used by
 * the materializer child. The API uses this rather than accepting job identity
 * facts from clients.
 */
export function editableArtifactMaterializerCapabilitiesForRuntime(
  runtime: ArtifactKernelRuntime,
  packageVersion: string,
): EditableArtifactNativeMaterializerCapabilities {
  return Object.freeze({
    protocol: "OGAMC001",
    runtimeKind: "native",
    runtimeTarget: runtime.target,
    kernelVersion: runtime.buildIdentity,
    // Sorted by codec id: the worker accepts only a canonical registry.
    codecVersions: Object.freeze({
      [DOCX_CODEC_ID]: codecVersion("docx", packageVersion),
      [PPTX_CODEC_ID]: codecVersion("pptx", packageVersion),
      [XLSX_CODEC_ID]: codecVersion("xlsx", packageVersion),
    }),
    fontRegistryHash: EMPTY_FONT_REGISTRY_HASH,
    policyHash: POLICY_HASH,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    supportedModelSchemaVersions: Object.freeze([
      SPREADSHEET_ARTIFACT_MODEL_SCHEMA_VERSION,
    ] as const),
    supportedOperationProtocolVersions: Object.freeze([
      COMMITTED_TRANSACTION_PROTOCOL_VERSION,
    ] as const),
    supportedSnapshotProtocolVersions: Object.freeze([
      SPREADSHEET_COLLABORATION_SNAPSHOT_VERSION,
    ] as const),
    modalityVersions: EDITABLE_ARTIFACT_MATERIALIZER_MODALITY_VERSIONS,
  });
}

function assertManifestCompatibility(
  manifest: MaterializationManifest,
  capabilities: EditableArtifactNativeMaterializerCapabilities,
): void {
  const versions = (
    capabilities.modalityVersions as Readonly<
      Record<string, EditableArtifactMaterializerModalityVersions | undefined>
    >
  )[manifest.modality];
  const codec = (
    EDITABLE_ARTIFACT_MATERIALIZER_CODECS as Readonly<
      Record<
        string,
        Readonly<{ format: string; codecId: EditableArtifactMaterializerCodecId }> | undefined
      >
    >
  )[manifest.modality];
  if (
    !versions ||
    !codec ||
    codec.format !== manifest.format ||
    codec.codecId !== manifest.codecId
  ) {
    throw unsupported();
  }
  if (
    manifest.modelSchemaVersion !== versions.modelSchemaVersion ||
    manifest.operationProtocolVersion !== versions.operationProtocolVersion ||
    manifest.snapshotProtocolVersion !== versions.snapshotProtocolVersion ||
    manifest.kernelVersion !== capabilities.kernelVersion ||
    manifest.codecVersion !==
      (capabilities.codecVersions as Readonly<Record<string, string>>)[manifest.codecId] ||
    manifest.fontRegistryHash !== capabilities.fontRegistryHash ||
    manifest.policyHash !== capabilities.policyHash ||
    Object.keys(manifest.normalizedOptions).length !== 0
  ) {
    throw incompatible();
  }
}

function decodeManifest(value: Uint8Array): MaterializationManifest {
  const record = strictCanonicalRecord(value, [
    "artifactId",
    "codecId",
    "codecVersion",
    "fontRegistryHash",
    "format",
    "inputSnapshotId",
    "jobId",
    "kernelVersion",
    "modality",
    "modelSchemaVersion",
    "normalizedOptions",
    "operationProtocolVersion",
    "optionsHash",
    "policyHash",
    "protocol",
    "snapshotProtocolVersion",
    "sourceByteSize",
    "sourceContentHash",
    "stateHash",
    "targetHeadSequence",
    "versionId",
  ]);
  if (
    record.protocol !== "OGAMJ001" ||
    !positiveInteger(record.sourceByteSize) ||
    // A never-edited artifact is pinned at head sequence 0, so zero is valid.
    !nonNegativeInteger(record.targetHeadSequence) ||
    !isHash(record.sourceContentHash) ||
    !isHash(record.stateHash) ||
    !isHash(record.optionsHash) ||
    !isHash(record.fontRegistryHash) ||
    !isHash(record.policyHash) ||
    !plainRecord(record.normalizedOptions)
  ) {
    throw invalidSource();
  }
  return record as MaterializationManifest;
}

function decodeVerificationManifest(value: Uint8Array): Readonly<{
  protocol: "OGAVJ001";
  format: string;
  codecId: string;
  codecVersion: string;
  expectedSemanticHash: string;
}> {
  const record = strictCanonicalRecord(value, [
    "codecId",
    "codecVersion",
    "expectedSemanticHash",
    "format",
    "protocol",
  ]);
  if (record.protocol !== "OGAVJ001" || !isHash(record.expectedSemanticHash)) {
    throw invalidSource();
  }
  return record as never;
}

function strictCanonicalRecord(
  value: Uint8Array,
  keys: readonly string[],
): Record<string, unknown> {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(value);
  const parsed = JSON.parse(text) as unknown;
  if (!plainRecord(parsed) || JSON.stringify(parsed) !== text) throw invalidSource();
  if (Object.keys(parsed).sort().join("\0") !== [...keys].sort().join("\0")) throw invalidSource();
  return parsed;
}

async function writeTypedError(
  code: string,
  diagnosticSubcode?: NativeSourceDiagnosticSubcode,
): Promise<void> {
  await writeFrame(
    ERROR_MAGIC,
    canonicalBytes({
      code,
      protocol: "OGAMERR1",
      ...(diagnosticSubcode ? { subcode: diagnosticSubcode } : {}),
    }),
    new Uint8Array(0),
  );
}

async function writeFrame(
  magic: Uint8Array,
  metadata: Uint8Array,
  payload: Uint8Array,
): Promise<void> {
  const header = new Uint8Array(12);
  const view = new DataView(header.buffer);
  view.setUint32(0, metadata.byteLength, true);
  view.setBigUint64(4, BigInt(payload.byteLength), true);
  await writeStdout(magic);
  await writeStdout(header);
  await writeStdout(metadata);
  for (let offset = 0; offset < payload.byteLength; offset += 1024 * 1024) {
    await writeStdout(payload.subarray(offset, Math.min(payload.byteLength, offset + 1024 * 1024)));
  }
}

async function writeStdout(value: Uint8Array): Promise<void> {
  if (!process.stdout.write(value)) await once(process.stdout, "drain");
}

class InputReader {
  readonly #iterator: AsyncIterator<Buffer | string>;
  #buffer = new Uint8Array(0);
  #done = false;

  constructor(stream: NodeJS.ReadableStream & AsyncIterable<Buffer | string>) {
    this.#iterator = stream[Symbol.asyncIterator]();
  }

  async readExactly(length: number): Promise<Uint8Array> {
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_SOURCE_BYTES)
      throw invalidSource();
    const result = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      if (this.#buffer.byteLength === 0) await this.#fill();
      if (this.#buffer.byteLength === 0) throw invalidSource();
      const count = Math.min(length - offset, this.#buffer.byteLength);
      result.set(this.#buffer.subarray(0, count), offset);
      this.#buffer = this.#buffer.subarray(count);
      offset += count;
    }
    return result;
  }

  async assertEof(): Promise<void> {
    if (this.#buffer.byteLength > 0) throw invalidSource();
    if (!this.#done) await this.#fill();
    if (!this.#done || this.#buffer.byteLength > 0) throw invalidSource();
  }

  async #fill(): Promise<void> {
    const next = await this.#iterator.next();
    if (next.done) {
      this.#done = true;
      return;
    }
    if (typeof next.value === "string") throw invalidSource();
    this.#buffer = new Uint8Array(
      next.value.buffer,
      next.value.byteOffset,
      next.value.byteLength,
    ).slice();
  }
}

function codecVersion(format: EditableArtifactMaterializerFormat, packageVersion: string): string {
  return `${format}-v1@${packageVersion}`;
}

function canonicalBytes(value: unknown): Uint8Array {
  return bytes(JSON.stringify(value));
}

function bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function sha256(value: Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function safeU64(view: DataView, offset: number, label: string): number {
  const value = view.getBigUint64(offset, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${label} exceeds safe integer`);
  return Number(value);
}

function assertBytes(actual: Uint8Array, expected: Uint8Array, label: string): void {
  if (
    actual.byteLength !== expected.byteLength ||
    !actual.every((byte, index) => byte === expected[index])
  ) {
    throw new Error(`${label} is invalid`);
  }
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isHash(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value);
}

class MaterializerCliError extends Error {
  readonly code:
    | "unsupported_semantics"
    | "source_identity_mismatch"
    | "kernel_incompatible"
    | "output_verification_failed";

  constructor(
    code: MaterializerCliError["code"],
    readonly diagnosticSubcode?: NativeSourceDiagnosticSubcode,
  ) {
    super(code);
    this.name = "MaterializerCliError";
    this.code = code;
  }
}

function unsupported(): MaterializerCliError {
  return new MaterializerCliError("unsupported_semantics");
}
function invalidSource(diagnosticSubcode?: NativeSourceDiagnosticSubcode): MaterializerCliError {
  return new MaterializerCliError("source_identity_mismatch", diagnosticSubcode);
}
function incompatible(): MaterializerCliError {
  return new MaterializerCliError("kernel_incompatible");
}
function invalidOutput(): MaterializerCliError {
  return new MaterializerCliError("output_verification_failed");
}

function classifyInvalidSource(
  error: unknown,
  diagnosticSubcode: NativeSourceDiagnosticSubcode,
): unknown {
  return error instanceof MaterializerCliError && error.code === "source_identity_mismatch"
    ? invalidSource(error.diagnosticSubcode ?? diagnosticSubcode)
    : error;
}

async function loadRuntime(
  environment: Readonly<Record<string, string | undefined>>,
): Promise<Awaited<ReturnType<typeof loadConfiguredArtifactKernelRuntime>>> {
  try {
    return await loadConfiguredArtifactKernelRuntime(environment);
  } catch (cause) {
    // The typed result stays kernel_incompatible; stderr keeps why, so a
    // runtime that cannot load (for example an unmappable kernel) is diagnosable.
    process.stderr.write(
      `${JSON.stringify({ runtimeLoadFailure: String(cause instanceof Error ? cause.message : cause).slice(0, 1_024) })}\n`,
    );
    throw incompatible();
  }
}
