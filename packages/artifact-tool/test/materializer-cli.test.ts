import { afterAll, beforeAll, describe, expect, test as bunTest } from "bun:test";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  EDITABLE_ARTIFACT_KERNEL_VERSION_MAX_BYTES,
  decodePresentationArtifactQueryResponse,
  decodeSpreadsheetMetadataKernelProjection,
  encodePresentationArtifactCommandBatch,
  encodePresentationArtifactQuery,
  editableArtifactStableId,
  encodeSpreadsheetMetadataKernelQuery,
  spreadsheetSheetId,
} from "@opengeni/contracts/editable-artifacts";

import packageJson from "../package.json" with { type: "json" };
import { inflateBoundedZipEntry, parseBoundedZip } from "../src/bounded-zip";
import {
  NativeDocumentSession,
  NativePresentationSession,
  NativeSpreadsheetSession,
} from "../src/native";
import {
  Document as ReferenceDocument,
  DocumentFile as ReferenceDocumentFile,
  DocumentTextRun,
} from "../src/document";
import { PresentationFile as ReferencePresentationFile } from "../src/presentation";
import {
  Document as ProductionDocument,
  Presentation as ProductionPresentation,
  Workbook as ProductionWorkbook,
  configureArtifactRuntime,
  disposeArtifact,
  getArtifactCompositeDiagnostics,
} from "../src/production";
import { canonicalArtifactRuntimeReleaseManifestBytes } from "../src/runtime-cli";
import {
  ARTIFACT_RUNTIME_ENVIRONMENT,
  ARTIFACT_RUNTIME_MATRIX,
  artifactRuntimeTarget,
  type ArtifactKernelPackageIdentity,
  type ArtifactKernelPackageManifest,
  type ArtifactRuntimeInstallationManifest,
  type ArtifactRuntimeTarget,
} from "../src/runtime";
import { SpreadsheetXlsxCodec } from "../src/spreadsheet-xlsx-codec";
import { Workbook, type SerializedWorkbook } from "../src/spreadsheet";
import {
  productionTestNativeAssetPath,
  productionTestRuntime,
  productionTestRuntimeAvailable,
} from "./production-runtime-fixture";

const MATERIALIZE = "--opengeni-materialize-v1";
const VERIFY = "--opengeni-verify-materialization-v1";
const IDENTITY = "--opengeni-materializer-identity-v1";
const INPUT_MAGIC = text("OGAMI001");
const VERIFY_INPUT_MAGIC = text("OGAVI001");
const OUTPUT_MAGIC = "OGAMO001";
const VERIFY_OUTPUT_MAGIC = "OGAVO001";
const ERROR_MAGIC = "OGAME001";
const integrity = `sha512-${"a".repeat(86)}==` as const;

type Fixture = Readonly<{
  root: string;
  executable: string;
  environment: Readonly<Record<string, string>>;
  snapshot: Uint8Array;
  stateHash: string;
  headSequence: number;
  capabilities: Capability;
}>;

type Capability = Readonly<{
  protocol: "OGAMC001";
  runtimeTarget: string;
  kernelVersion: string;
  codecVersions: Readonly<Record<string, string>>;
  fontRegistryHash: string;
  policyHash: string;
  modalityVersions?: Readonly<Record<string, unknown>>;
}>;

type ParsedFrame = Readonly<{
  magic: string;
  metadata: Record<string, unknown>;
  payload: Uint8Array;
}>;

let fixture: Fixture;
const nativeRuntimeAvailable = productionTestRuntimeAvailable();
const test = nativeRuntimeAvailable ? bunTest : bunTest.skip;

beforeAll(async () => {
  if (!nativeRuntimeAvailable) return;
  fixture = await createFixture();
}, 120_000);

afterAll(async () => {
  if (fixture?.root) await rm(fixture.root, { recursive: true, force: true });
});

describe("compiled native artifact materializer", () => {
  test("a runtime that cannot load stays kernel_incompatible and says why on stderr", async () => {
    const missing = join(fixture.root, "missing-runtime", "installation.json");
    const identity = await invoke(
      {
        executable: fixture.executable,
        environment: { ...fixture.environment, OPENGENI_ARTIFACT_RUNTIME_MANIFEST: missing },
      },
      IDENTITY,
    );
    expect(identity.exitCode).toBe(1);
    const lines = identity.stderr.trim().split("\n");
    expect(lines).toHaveLength(2);
    const diagnostic = JSON.parse(lines[0]!) as { runtimeLoadFailure: string };
    expect(diagnostic.runtimeLoadFailure.length).toBeGreaterThan(0);
    expect(diagnostic.runtimeLoadFailure.length).toBeLessThanOrEqual(1_024);
    expect(JSON.parse(lines[1]!)).toEqual({
      error: { code: "materializer_failed", message: "kernel_incompatible" },
    });
  });

  test("materializes a real canonical Rust snapshot and independently reimports its XLSX", async () => {
    expect(new TextEncoder().encode(fixture.capabilities.kernelVersion).byteLength).toBeGreaterThan(
      128,
    );
    expect(
      new TextEncoder().encode(fixture.capabilities.kernelVersion).byteLength,
    ).toBeLessThanOrEqual(EDITABLE_ARTIFACT_KERNEL_VERSION_MAX_BYTES);

    const materialized = await invoke(
      fixture,
      MATERIALIZE,
      framed(INPUT_MAGIC, manifest(), fixture.snapshot),
    );
    expect(materialized.exitCode).toBe(0);
    expect(materialized.stderr).toBe("");
    const output = parseFrame(materialized.stdout);
    expect(output.magic).toBe(OUTPUT_MAGIC);
    expect(output.metadata).toMatchObject({
      protocol: "OGAMR001",
      stateHash: fixture.stateHash,
      headSequence: fixture.headSequence,
      format: "xlsx",
      contentHash: sha256(output.payload),
    });
    expect(output.metadata.semanticHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(output.metadata.semanticHash).toBe(dimensionFreeSemanticHash());

    const imported = await SpreadsheetXlsxCodec.importXlsx(output.payload, {
      unsupportedContent: "error",
    });
    expect(imported.worksheets.getItem("Summary").getRange("A1:C3").values).toEqual([
      ["Month", "Revenue", "Double"],
      ["Jan", 120, 240],
      ["Feb", 140, 280],
    ]);

    // A distinct executable process performs the durable-output verification.
    const verified = await invoke(
      fixture,
      VERIFY,
      framed(
        VERIFY_INPUT_MAGIC,
        {
          codecId: "opengeni.xlsx",
          codecVersion: codecVersion(),
          expectedSemanticHash: output.metadata.semanticHash,
          format: "xlsx",
          protocol: "OGAVJ001",
        },
        output.payload,
      ),
    );
    expect(verified.exitCode).toBe(0);
    expect(parseFrame(verified.stdout)).toMatchObject({
      magic: VERIFY_OUTPUT_MAGIC,
      metadata: {
        protocol: "OGAVR001",
        semanticHash: output.metadata.semanticHash,
      },
      payload: new Uint8Array(0),
    });
  }, 60_000);

  test("materializes a never-edited spreadsheet at head sequence zero", async () => {
    // A newly created artifact has no durable operations yet, so its pinned
    // version targets head sequence 0. Exporting it must still produce XLSX.
    const empty = emptyFixture();
    const materialized = await invoke(
      fixture,
      MATERIALIZE,
      framed(INPUT_MAGIC, manifestFor(empty), empty.snapshot),
    );
    expect(materialized.stderr).toBe("");
    const output = parseFrame(materialized.stdout);
    expect(output.metadata).toMatchObject({
      protocol: "OGAMR001",
      stateHash: empty.stateHash,
      headSequence: 0,
      format: "xlsx",
      contentHash: sha256(output.payload),
    });
    expect(output.magic).toBe(OUTPUT_MAGIC);
    expect(materialized.exitCode).toBe(0);
    // XLSX cannot represent a sheetless workbook, so the export carries one
    // blank sheet that Office applications can open.
    const workbookXml = await zipEntryText(output.payload, "xl/workbook.xml");
    expect(workbookXml).toMatch(/<sheets><sheet [^>]*name="Sheet1"/);
    const imported = await SpreadsheetXlsxCodec.importXlsx(output.payload, {
      unsupportedContent: "error",
    });
    expect(imported.worksheets.items.map((sheet) => sheet.name)).toEqual(["Sheet1"]);
    expect([...imported.worksheets.getItem("Sheet1").cellEntries()]).toEqual([]);

    const verified = await invoke(
      fixture,
      VERIFY,
      framed(
        VERIFY_INPUT_MAGIC,
        {
          codecId: "opengeni.xlsx",
          codecVersion: codecVersion(),
          expectedSemanticHash: output.metadata.semanticHash,
          format: "xlsx",
          protocol: "OGAVJ001",
        },
        output.payload,
      ),
    );
    expect(verified.exitCode).toBe(0);
    expect(parseFrame(verified.stdout).magic).toBe(VERIFY_OUTPUT_MAGIC);
  }, 60_000);

  test("materializes a spreadsheet with a date cell", async () => {
    configureNativeFacade();
    const date = new Date("2026-03-04T00:00:00.000Z");
    const workbook = ProductionWorkbook.create();
    let source: Fixture;
    try {
      workbook.worksheets.add("Plan").getRange("A1:B1").values = [["Due", date]];
      source = nativeFixture(getArtifactCompositeDiagnostics(workbook), 1);
    } finally {
      disposeArtifact(workbook);
    }
    const materialized = await invoke(
      fixture,
      MATERIALIZE,
      framed(INPUT_MAGIC, manifestFor(source), source.snapshot),
    );
    const output = parseFrame(materialized.stdout);
    expect(output.metadata).toMatchObject({ format: "xlsx" });
    expect(output.magic).toBe(OUTPUT_MAGIC);
    const restored = await SpreadsheetXlsxCodec.importXlsx(output.payload.slice().buffer);
    expect(restored.worksheets.getItem("Plan").getRange("A1:B1").values).toEqual([["Due", date]]);
  }, 60_000);

  test("keeps every cell of irregular rows", async () => {
    const source = await productionFixture((workbook) => {
      const sheet = workbook.worksheets.add("Mixed");
      // Same columns in every row, then a gap, a wider row and a shifted one.
      sheet.getRange("A1:B5000").values = Array.from({ length: 5_000 }, (_, row) => [
        row,
        `r${row}`,
      ]);
      sheet.getRange("D1:D3000").values = Array.from({ length: 3_000 }, (_, row) => [
        row % 2 === 0,
      ]);
      sheet.getRange("A5002:C5002").values = [["wide", 1, 2]];
      sheet.getRange("B5003:C5003").values = [["shifted", new Date("2026-03-04T00:00:00.000Z")]];
      sheet.getRange("F1:F40").values = Array.from({ length: 40 }, () => ["x".repeat(30_000)]);
      sheet.getRange("H1:H3").formulas = [["=A2+1"], ["=A3+1"], ["=A4+1"]];
      // The same column after an empty row, and a wider row right below.
      sheet.getRange("J1:J3").values = [["one"], ["two"], ["three"]];
      sheet.getRange("J5:J6").values = [["five"], ["six"]];
      sheet.getRange("L1:L2").values = [["narrow"], ["narrow too"]];
      sheet.getRange("L3:M3").values = [["wider", "beside"]];
      workbook.worksheets.add("Wide").getRangeByIndexes(0, 0, 2, 5_000).values = Array.from(
        { length: 2 },
        (_, row) => Array.from({ length: 5_000 }, (_cell, column) => row * 5_000 + column),
      );
    });
    const output = await materializeXlsx(source.fixture);
    const restored = await SpreadsheetXlsxCodec.importXlsx(output.payload);
    expect(restored.toJSON().worksheets.map(({ cells }) => contents(cells))).toEqual(
      source.workbook.worksheets.map(({ cells }) => contents(cells)),
    );
  }, 60_000);

  test("exports a sheet that takes more XML than an upload may have", async () => {
    const source = await productionFixture((workbook) => {
      workbook.worksheets.add("Long").getRange("A1:A90000").values = Array.from(
        { length: 90_000 },
        (_, row) => [row],
      );
    });
    const output = await materializeXlsx(source.fixture);
    // The hash is made in parts, and must stay the hash of the whole JSON.
    const cells = Array.from({ length: 90_000 }, (_, row) => ({
      row,
      column: 0,
      formula: null,
      value: { kind: "number", value: row },
    }));
    expect(output.metadata.semanticHash).toBe(
      sha256(text(JSON.stringify({ version: 1, sheets: [{ name: "Long", cells }] }))),
    );
    await expect(SpreadsheetXlsxCodec.importXlsx(output.payload)).rejects.toMatchObject({
      code: "limit-exceeded",
    });
    const verified = await invoke(
      fixture,
      VERIFY,
      framed(
        VERIFY_INPUT_MAGIC,
        {
          codecId: "opengeni.xlsx",
          codecVersion: codecVersion(),
          expectedSemanticHash: output.metadata.semanticHash,
          format: "xlsx",
          protocol: "OGAVJ001",
        },
        output.payload,
      ),
    );
    expect(parseFrame(verified.stdout).magic).toBe(VERIFY_OUTPUT_MAGIC);
  }, 120_000);

  test("rejects a negative or fractional target head sequence", async () => {
    for (const targetHeadSequence of [-1, 0.5]) {
      const rejected = await invoke(
        fixture,
        MATERIALIZE,
        framed(INPUT_MAGIC, manifest({ targetHeadSequence }), fixture.snapshot),
      );
      expect(parseFrame(rejected.stdout)).toMatchObject({
        magic: ERROR_MAGIC,
        metadata: { code: "source_identity_mismatch", protocol: "OGAMERR1" },
      });
    }
  }, 60_000);

  test("materializes and independently verifies dimensions outside cell bounds", async () => {
    const resized = dimensionFixture(180);
    const output = parseFrame(
      (
        await invoke(
          fixture,
          MATERIALIZE,
          framed(INPUT_MAGIC, manifestFor(resized), resized.snapshot),
        )
      ).stdout,
    );
    expect(output.magic).toBe(OUTPUT_MAGIC);
    expect(output.metadata.semanticHash).not.toBe(dimensionFreeSemanticHash());
    const imported = await SpreadsheetXlsxCodec.importXlsx(output.payload, {
      unsupportedContent: "error",
    });
    const sheet = imported.worksheets.getItem("Summary");
    expect(sheet.columnWidth(8)).toBe(180);
    expect(sheet.rowHeight(20)).toBe(48);
    const verification = {
      codecId: "opengeni.xlsx",
      codecVersion: codecVersion(),
      expectedSemanticHash: output.metadata.semanticHash,
      format: "xlsx",
      protocol: "OGAVJ001",
    };
    expect(
      parseFrame(
        (await invoke(fixture, VERIFY, framed(VERIFY_INPUT_MAGIC, verification, output.payload)))
          .stdout,
      ).magic,
    ).toBe(VERIFY_OUTPUT_MAGIC);

    const withoutDimensions = Workbook.fromJSON({
      ...imported.toJSON(),
      worksheets: imported.toJSON().worksheets.map((value) => ({
        ...value,
        rowHeights: [],
        columnWidths: [],
      })),
    });
    const stripped = new Uint8Array(
      await (await SpreadsheetXlsxCodec.exportXlsx(withoutDimensions)).arrayBuffer(),
    );
    expect(
      parseFrame(
        (await invoke(fixture, VERIFY, framed(VERIFY_INPUT_MAGIC, verification, stripped))).stdout,
      ),
    ).toMatchObject({ magic: ERROR_MAGIC, metadata: { code: "output_verification_failed" } });
  }, 60_000);

  test("dimension resets retain the original dimension-free semantic hash", async () => {
    const reset = dimensionFixture(180, true);
    const output = parseFrame(
      (await invoke(fixture, MATERIALIZE, framed(INPUT_MAGIC, manifestFor(reset), reset.snapshot)))
        .stdout,
    );
    expect(output.magic).toBe(OUTPUT_MAGIC);
    expect(output.metadata.semanticHash).toBe(dimensionFreeSemanticHash());
    const imported = await SpreadsheetXlsxCodec.importXlsx(output.payload, {
      unsupportedContent: "error",
    });
    expect(imported.worksheets.getItem("Summary").columnWidth(8)).toBe(96);
    expect(imported.worksheets.getItem("Summary").rowHeight(20)).toBe(24);
  }, 60_000);

  test("fails closed when the Office codec cannot round-trip a tiny column width", async () => {
    const tiny = dimensionFixture(5);
    const output = parseFrame(
      (await invoke(fixture, MATERIALIZE, framed(INPUT_MAGIC, manifestFor(tiny), tiny.snapshot)))
        .stdout,
    );
    expect(output).toMatchObject({
      magic: ERROR_MAGIC,
      metadata: { code: "unsupported_semantics" },
    });
  }, 60_000);

  test("round-trips supported integer-pixel dimension boundaries", async () => {
    for (const [width, height] of [
      [6, 1],
      [4096, 4096],
    ] as const) {
      const resized = dimensionFixture(width, false, height);
      const output = parseFrame(
        (
          await invoke(
            fixture,
            MATERIALIZE,
            framed(INPUT_MAGIC, manifestFor(resized), resized.snapshot),
          )
        ).stdout,
      );
      expect(output.magic).toBe(OUTPUT_MAGIC);
      const imported = await SpreadsheetXlsxCodec.importXlsx(output.payload, {
        unsupportedContent: "error",
      });
      expect(imported.worksheets.getItem("Summary").columnWidth(8)).toBe(width);
      expect(imported.worksheets.getItem("Summary").rowHeight(20)).toBe(height);
    }
  }, 60_000);

  test("fails closed with typed build, fidelity, source-size, and output-corruption errors", async () => {
    const buildMismatch = parseFrame(
      (
        await invoke(
          fixture,
          MATERIALIZE,
          framed(INPUT_MAGIC, manifest({ kernelVersion: "wrong-build" }), fixture.snapshot),
        )
      ).stdout,
    );
    expect(buildMismatch).toMatchObject({
      magic: ERROR_MAGIC,
      metadata: { code: "kernel_incompatible", protocol: "OGAMERR1" },
    });

    const unsupported = parseFrame(
      (
        await invoke(
          fixture,
          MATERIALIZE,
          framed(INPUT_MAGIC, manifest({ modality: "document", format: "docx" }), fixture.snapshot),
        )
      ).stdout,
    );
    expect(unsupported).toMatchObject({
      magic: ERROR_MAGIC,
      metadata: { code: "unsupported_semantics", protocol: "OGAMERR1" },
    });

    const oversizedHeader = new Uint8Array(20);
    oversizedHeader.set(INPUT_MAGIC);
    const oversizedView = new DataView(oversizedHeader.buffer);
    oversizedView.setUint32(8, 2, true);
    oversizedView.setBigUint64(12, BigInt(512 * 1024 * 1024 + 1), true);
    const oversized = parseFrame((await invoke(fixture, MATERIALIZE, oversizedHeader)).stdout);
    expect(oversized).toMatchObject({
      magic: ERROR_MAGIC,
      metadata: { code: "unsupported_semantics", protocol: "OGAMERR1" },
    });

    const framingMismatch = parseFrame(
      (
        await invoke(
          fixture,
          MATERIALIZE,
          framed(
            INPUT_MAGIC,
            manifest({ sourceContentHash: sha256(text("different source")) }),
            fixture.snapshot,
          ),
        )
      ).stdout,
    );
    expect(framingMismatch).toMatchObject({
      magic: ERROR_MAGIC,
      metadata: {
        code: "source_identity_mismatch",
        protocol: "OGAMERR1",
        subcode: "input_framing",
      },
    });

    const invalidSnapshot = Uint8Array.from(fixture.snapshot);
    invalidSnapshot[0] = invalidSnapshot[0]! ^ 0xff;
    const snapshotOpen = parseFrame(
      (
        await invoke(
          fixture,
          MATERIALIZE,
          framed(
            INPUT_MAGIC,
            manifest({
              sourceContentHash: sha256(invalidSnapshot),
              sourceByteSize: invalidSnapshot.byteLength,
            }),
            invalidSnapshot,
          ),
        )
      ).stdout,
    );
    expect(snapshotOpen).toMatchObject({
      magic: ERROR_MAGIC,
      metadata: {
        code: "source_identity_mismatch",
        protocol: "OGAMERR1",
        subcode: "snapshot_open",
      },
    });

    const stateMismatch = parseFrame(
      (
        await invoke(
          fixture,
          MATERIALIZE,
          framed(
            INPUT_MAGIC,
            manifest({ stateHash: `sha256:${"0".repeat(64)}` }),
            fixture.snapshot,
          ),
        )
      ).stdout,
    );
    expect(stateMismatch).toMatchObject({
      magic: ERROR_MAGIC,
      metadata: {
        code: "source_identity_mismatch",
        protocol: "OGAMERR1",
        subcode: "state_mismatch",
      },
    });

    const valid = parseFrame(
      (await invoke(fixture, MATERIALIZE, framed(INPUT_MAGIC, manifest(), fixture.snapshot)))
        .stdout,
    );
    const corrupt = valid.payload.slice();
    corrupt[0] = corrupt[0]! ^ 0xff;
    const verification = parseFrame(
      (
        await invoke(
          fixture,
          VERIFY,
          framed(
            VERIFY_INPUT_MAGIC,
            {
              codecId: "opengeni.xlsx",
              codecVersion: codecVersion(),
              expectedSemanticHash: valid.metadata.semanticHash,
              format: "xlsx",
              protocol: "OGAVJ001",
            },
            corrupt,
          ),
        )
      ).stdout,
    );
    expect(verification).toMatchObject({
      magic: ERROR_MAGIC,
      metadata: { code: "output_verification_failed", protocol: "OGAMERR1" },
    });
  }, 60_000);
});

describe("compiled native artifact materializer: documents and presentations", () => {
  test("advertises one codec and the current versions for every artifact type", () => {
    expect(Object.keys(fixture.capabilities.codecVersions)).toEqual([
      "opengeni.docx",
      "opengeni.pptx",
      "opengeni.xlsx",
    ]);
    expect(fixture.capabilities.codecVersions).toEqual({
      "opengeni.xlsx": `xlsx-v1@${packageJson.version}`,
      "opengeni.docx": `docx-v1@${packageJson.version}`,
      "opengeni.pptx": `pptx-v1@${packageJson.version}`,
    });
    expect(fixture.capabilities.modalityVersions).toEqual({
      spreadsheet: {
        modelSchemaVersion: 2,
        operationProtocolVersion: 2,
        snapshotProtocolVersion: 2,
      },
      document: {
        modelSchemaVersion: 1,
        operationProtocolVersion: null,
        snapshotProtocolVersion: null,
      },
      presentation: {
        modelSchemaVersion: 1,
        operationProtocolVersion: null,
        snapshotProtocolVersion: null,
      },
    });
  });

  test("materializes a native document as DOCX and independently verifies it", async () => {
    const source = documentFixture();
    const materialized = await invoke(
      fixture,
      MATERIALIZE,
      framed(INPUT_MAGIC, modalityManifest(source, "document", "docx"), source.snapshot),
    );
    expect(materialized.stderr).toBe("");
    expect(materialized.exitCode).toBe(0);
    const output = parseFrame(materialized.stdout);
    expect(output.magic).toBe(OUTPUT_MAGIC);
    expect(output.metadata).toMatchObject({
      protocol: "OGAMR001",
      format: "docx",
      codecId: "opengeni.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      stateHash: source.stateHash,
      contentHash: sha256(output.payload),
      byteSize: output.payload.byteLength,
    });

    // The file opens in the reference DOCX reader with its content intact.
    const restored = await ReferenceDocumentFile.importDocx(output.payload.slice().buffer);
    const restoredJson = restored.toJSON();
    const paragraphs = restoredJson.blocks.flatMap((block) =>
      block.kind === "paragraph" ? [block.runs.map((run) => run.text).join("")] : [],
    );
    expect(paragraphs).toEqual(["Launch decision", "Recommendation: ship the engine.", "Verify"]);
    const table = restoredJson.blocks.find((block) => block.kind === "table");
    expect(
      table?.kind === "table" && table.rows.map((row) => row.map((cell) => cell[0]?.text)),
    ).toEqual([
      ["Area", "Result"],
      ["Comments", "Editable"],
    ]);
    expect(restoredJson.sections).toHaveLength(2);
    expect(restoredJson.sections[0]!.headers.default.blocks[0]).toMatchObject({
      runs: [{ text: "Opengeni brief" }],
    });
    expect(restoredJson.comments).toHaveLength(1);
    expect(restoredJson.changes).toHaveLength(1);
    const documentXml = await zipEntryText(output.payload, "word/document.xml");
    expect(documentXml).toContain("<w:b/>");

    const verified = await invoke(
      fixture,
      VERIFY,
      framed(
        VERIFY_INPUT_MAGIC,
        verifyManifest("docx", output.metadata.semanticHash),
        output.payload,
      ),
    );
    expect(verified.exitCode).toBe(0);
    expect(parseFrame(verified.stdout)).toMatchObject({
      magic: VERIFY_OUTPUT_MAGIC,
      metadata: { protocol: "OGAVR001", semanticHash: output.metadata.semanticHash },
    });

    // A different document's file never verifies as this one.
    const corrupt = await ReferenceDocumentFile.exportDocx(
      ReferenceDocument.fromJSON({ ...restoredJson, blocks: restoredJson.blocks.slice(1) }),
    );
    const rejected = await invoke(
      fixture,
      VERIFY,
      framed(
        VERIFY_INPUT_MAGIC,
        verifyManifest("docx", output.metadata.semanticHash),
        new Uint8Array(await corrupt.arrayBuffer()),
      ),
    );
    expect(parseFrame(rejected.stdout)).toMatchObject({
      magic: ERROR_MAGIC,
      metadata: { code: "output_verification_failed" },
    });
  }, 60_000);

  test("materializes documents whose first-page or even-page header is switched off", async () => {
    const source = nativeDocumentFixture((document) => {
      const section = document.sections.items[0]!;
      section.headers.first.addParagraph("Cover");
      section.headers.even.addParagraph("Even");
      section.setTitlePage(false);
      document.setEvenAndOddHeaders(false);
      const block = document.blocks.addParagraph("Pending change");
      document.changes.add({ block, start: 0, end: 7 }, "insert", "Author");
      document.setTrackRevisions(false);
    });
    const materialized = await invoke(
      fixture,
      MATERIALIZE,
      framed(INPUT_MAGIC, modalityManifest(source, "document", "docx"), source.snapshot),
    );
    const output = parseFrame(materialized.stdout);
    expect(output.metadata).toMatchObject({ format: "docx" });
    expect(output.magic).toBe(OUTPUT_MAGIC);
    const restored = await ReferenceDocumentFile.importDocx(output.payload.slice().buffer);
    expect(restored.sections.items[0]!.titlePage).toBe(false);
    expect(restored.evenAndOddHeaders).toBe(false);
    expect(restored.trackRevisions).toBe(false);
  }, 60_000);

  test("materializes documents whose header holds only an empty paragraph", async () => {
    const source = nativeDocumentFixture((document) => {
      const section = document.sections.items[0]!;
      section.headers.default.addParagraph("");
      section.footers.default.addParagraph([new DocumentTextRun("", { bold: true })]);
      document.blocks.addParagraph("Body");
    });
    const materialized = await invoke(
      fixture,
      MATERIALIZE,
      framed(INPUT_MAGIC, modalityManifest(source, "document", "docx"), source.snapshot),
    );
    const output = parseFrame(materialized.stdout);
    expect(output.metadata).toMatchObject({ format: "docx" });
    expect(output.magic).toBe(OUTPUT_MAGIC);
  }, 60_000);

  test("materializes a native presentation as PPTX and independently verifies it", async () => {
    const source = presentationFixture();
    const materialized = await invoke(
      fixture,
      MATERIALIZE,
      framed(INPUT_MAGIC, modalityManifest(source, "presentation", "pptx"), source.snapshot),
    );
    expect(materialized.stderr).toBe("");
    expect(materialized.exitCode).toBe(0);
    const output = parseFrame(materialized.stdout);
    expect(output.magic).toBe(OUTPUT_MAGIC);
    expect(output.metadata).toMatchObject({
      protocol: "OGAMR001",
      format: "pptx",
      codecId: "opengeni.pptx",
      mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      stateHash: source.stateHash,
      contentHash: sha256(output.payload),
    });

    const slide1 = await zipEntryText(output.payload, "ppt/slides/slide1.xml");
    expect(slide1).toContain("<a:t>Quarterly review &amp; plan</a:t>");
    // Rich text keeps per-run styling: one bold run, one plain run.
    expect(slide1).toMatch(/<a:rPr[^>]*b="1"[^>]*>.*?<a:t>Bold<\/a:t>/su);
    expect(slide1).toContain("<a:t> and plain</a:t>");
    expect(slide1).toContain("<a:t>Grouped</a:t>");
    // Image bytes are not in the snapshot: a neutral frame keeps its place.
    expect(slide1).toMatch(/name="Logo"[\s\S]*?<a:srgbClr val="E4E7EB"\/>/u);
    // Paragraph properties appear once, first in each paragraph.
    for (const paragraph of slide1.match(/<a:p>[\s\S]*?<\/a:p>/gu) ?? []) {
      expect(paragraph.match(/<a:pPr\b/gu)?.length ?? 0).toBeLessThanOrEqual(1);
      if (paragraph.includes("<a:pPr")) expect(paragraph.startsWith("<a:p><a:pPr")).toBe(true);
    }
    const slide2 = await zipEntryText(output.payload, "ppt/slides/slide2.xml");
    expect(slide2).toContain("<a:t>ARR</a:t>");
    expect(slide2).toContain("<c:chart ");
    const notes = await zipEntryText(output.payload, "ppt/notesSlides/notesSlide1.xml");
    expect(notes).toContain("<a:t>Speaker notes</a:t>");
    const restored = await ReferencePresentationFile.importPptx(output.payload.slice().buffer);
    expect(restored.slides.items).toHaveLength(2);

    const verified = await invoke(
      fixture,
      VERIFY,
      framed(
        VERIFY_INPUT_MAGIC,
        verifyManifest("pptx", output.metadata.semanticHash),
        output.payload,
      ),
    );
    expect(verified.exitCode).toBe(0);
    expect(parseFrame(verified.stdout)).toMatchObject({
      magic: VERIFY_OUTPUT_MAGIC,
      metadata: { protocol: "OGAVR001", semanticHash: output.metadata.semanticHash },
    });

    const corrupt = output.payload.slice();
    corrupt[corrupt.byteLength - 30] = corrupt[corrupt.byteLength - 30]! ^ 0xff;
    const rejected = await invoke(
      fixture,
      VERIFY,
      framed(VERIFY_INPUT_MAGIC, verifyManifest("pptx", output.metadata.semanticHash), corrupt),
    );
    expect(parseFrame(rejected.stdout)).toMatchObject({
      magic: ERROR_MAGIC,
      metadata: { code: "output_verification_failed" },
    });

    // Changed chart numbers are caught too.
    const { default: JSZip } = await import("jszip");
    const archive = await JSZip.loadAsync(output.payload);
    const chart = await archive.file("ppt/charts/chart1.xml")!.async("string");
    expect(chart).toContain('<c:pt idx="1"><c:v>2</c:v>');
    archive.file(
      "ppt/charts/chart1.xml",
      chart.replace('<c:pt idx="1"><c:v>2</c:v>', '<c:pt idx="1"><c:v>3</c:v>'),
    );
    const changedChart = await archive.generateAsync({ type: "uint8array" });
    const chartRejected = await invoke(
      fixture,
      VERIFY,
      framed(
        VERIFY_INPUT_MAGIC,
        verifyManifest("pptx", output.metadata.semanticHash),
        changedChart,
      ),
    );
    expect(parseFrame(chartRejected.stdout)).toMatchObject({
      magic: ERROR_MAGIC,
      metadata: { code: "output_verification_failed" },
    });
  }, 60_000);

  test("refuses charts and tables the PPTX writer would silently change", async () => {
    for (const source of unsupportedPresentationFixtures()) {
      const rejected = await invoke(
        fixture,
        MATERIALIZE,
        framed(INPUT_MAGIC, modalityManifest(source, "presentation", "pptx"), source.snapshot),
      );
      expect(parseFrame(rejected.stdout)).toMatchObject({
        magic: ERROR_MAGIC,
        metadata: { code: "unsupported_semantics" },
      });
    }
  }, 60_000);

  test("keeps markup in font names and bubble series names out of the PPTX", async () => {
    const injected = 'Arial"/><a:hlinkClick r:id="rId1"/><a:latin typeface="x';
    const source = hostilePresentationFixture(injected);
    const materialized = await invoke(
      fixture,
      MATERIALIZE,
      framed(INPUT_MAGIC, modalityManifest(source, "presentation", "pptx"), source.snapshot),
    );
    expect(materialized.stderr).toBe("");
    expect(materialized.exitCode).toBe(0);
    const output = parseFrame(materialized.stdout);
    expect(output.magic).toBe(OUTPUT_MAGIC);
    const slide = await zipEntryText(output.payload, "ppt/slides/slide1.xml");
    expect(slide).not.toContain("<a:hlinkClick");
    expect(slide).toContain('typeface="Arial&quot;/&gt;&lt;a:hlinkClick');
    const workbook = await zipEntryBytes(
      output.payload,
      "ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx",
    );
    const table = await zipEntryText(workbook, "xl/tables/table1.xml");
    expect(table).toContain('name="R＆D ＂＜x＞＂"');
    // The deck reads back with the font name intact.
    const restored = await ReferencePresentationFile.importPptx(output.payload.slice().buffer);
    expect(JSON.stringify(restored.slides.items[0]!.shapes.items[0]!.text.style)).toContain(
      JSON.stringify(injected).slice(1, -1),
    );
  }, 60_000);

  test("paints master, layout, then slide and turns grouped shapes with their group", async () => {
    const source = layeredPresentationFixture();
    const materialized = await invoke(
      fixture,
      MATERIALIZE,
      framed(INPUT_MAGIC, modalityManifest(source, "presentation", "pptx"), source.snapshot),
    );
    expect(materialized.stderr).toBe("");
    expect(materialized.exitCode).toBe(0);
    const output = parseFrame(materialized.stdout);
    expect(output.magic).toBe(OUTPUT_MAGIC);
    const slide = await zipEntryText(output.payload, "ppt/slides/slide1.xml");
    const position = (name: string) => {
      const index = slide.indexOf(`name="${name}"`);
      expect(index).toBeGreaterThan(-1);
      return index;
    };
    expect(position("Master backdrop")).toBeLessThan(position("Master corner"));
    expect(position("Master corner")).toBeLessThan(position("Layout band"));
    expect(position("Layout band")).toBeLessThan(position("Slide title"));
    expect(position("Slide title")).toBeLessThan(position("Turned"));
    // The group turns 90 degrees about its centre (500, 150 px): the child's
    // centre moves from (450, 150) to (500, 100) and the child turns with it.
    const turned = /<p:sp>(?:(?!<\/p:sp>)[\s\S])*name="Turned"[\s\S]*?<\/p:sp>/u.exec(slide)?.[0];
    expect(turned).toContain('rot="5400000"');
    expect(turned).toContain(`<a:off x="${450 * 9525}" y="${50 * 9525}"/>`);

    // Moving an element is caught by the independent check.
    const { default: JSZip } = await import("jszip");
    const archive = await JSZip.loadAsync(output.payload);
    archive.file(
      "ppt/slides/slide1.xml",
      slide.replace(`<a:off x="${450 * 9525}"`, `<a:off x="${451 * 9525}"`),
    );
    const moved = await archive.generateAsync({ type: "uint8array" });
    const rejected = await invoke(
      fixture,
      VERIFY,
      framed(VERIFY_INPUT_MAGIC, verifyManifest("pptx", output.metadata.semanticHash), moved),
    );
    expect(parseFrame(rejected.stdout)).toMatchObject({
      magic: ERROR_MAGIC,
      metadata: { code: "output_verification_failed" },
    });

    // So is a lost rotation.
    archive.file("ppt/slides/slide1.xml", slide.replace(' rot="5400000"', ""));
    const unturned = await archive.generateAsync({ type: "uint8array" });
    const unturnedRejected = await invoke(
      fixture,
      VERIFY,
      framed(VERIFY_INPUT_MAGIC, verifyManifest("pptx", output.metadata.semanticHash), unturned),
    );
    expect(parseFrame(unturnedRejected.stdout)).toMatchObject({
      magic: ERROR_MAGIC,
      metadata: { code: "output_verification_failed" },
    });
  }, 60_000);

  test("rejects a format or codec that does not belong to the artifact type", async () => {
    const source = documentFixture();
    for (const override of [
      { format: "pdf", codecId: "opengeni.docx" },
      { format: "xlsx", codecId: "opengeni.xlsx" },
      { format: "docx", codecId: "opengeni.pptx" },
    ]) {
      const rejected = await invoke(
        fixture,
        MATERIALIZE,
        framed(
          INPUT_MAGIC,
          { ...modalityManifest(source, "document", "docx"), ...override },
          source.snapshot,
        ),
      );
      expect(parseFrame(rejected.stdout)).toMatchObject({
        magic: ERROR_MAGIC,
        metadata: { code: "unsupported_semantics" },
      });
    }
    const wrongVersions = await invoke(
      fixture,
      MATERIALIZE,
      framed(
        INPUT_MAGIC,
        { ...modalityManifest(source, "document", "docx"), modelSchemaVersion: 2 },
        source.snapshot,
      ),
    );
    expect(parseFrame(wrongVersions.stdout)).toMatchObject({
      magic: ERROR_MAGIC,
      metadata: { code: "kernel_incompatible" },
    });
    const stateMismatch = await invoke(
      fixture,
      MATERIALIZE,
      framed(
        INPUT_MAGIC,
        { ...modalityManifest(source, "document", "docx"), stateHash: `sha256:${"0".repeat(64)}` },
        source.snapshot,
      ),
    );
    expect(parseFrame(stateMismatch.stdout)).toMatchObject({
      magic: ERROR_MAGIC,
      metadata: { code: "source_identity_mismatch", subcode: "state_mismatch" },
    });
  }, 60_000);

  test("materializes never-edited documents and presentations", async () => {
    for (const [source, modality, format] of [
      [emptyNativeFixture("document"), "document", "docx"],
      [emptyNativeFixture("presentation"), "presentation", "pptx"],
    ] as const) {
      const materialized = await invoke(
        fixture,
        MATERIALIZE,
        framed(INPUT_MAGIC, modalityManifest(source, modality, format), source.snapshot),
      );
      expect(materialized.stderr).toBe("");
      const output = parseFrame(materialized.stdout);
      expect(output.magic).toBe(OUTPUT_MAGIC);
      expect(output.metadata).toMatchObject({ format, headSequence: 0 });
    }
  }, 60_000);
});

function nativeDocumentFixture(author: (document: ProductionDocument) => void): Fixture {
  configureNativeFacade();
  const document = ProductionDocument.create();
  try {
    author(document);
    return nativeFixture(getArtifactCompositeDiagnostics(document), 1);
  } finally {
    disposeArtifact(document);
  }
}

function documentFixture(): Fixture {
  configureNativeFacade();
  const document = ProductionDocument.create({
    idNamespace: "0011223344556677",
    now: () => new Date("2026-01-02T03:04:05.000Z"),
  });
  try {
    const first = document.sections.items[0]!;
    first.headers.default.addParagraph("Opengeni brief");
    document.blocks.addHeading("Launch decision", 1);
    const recommendation = document.blocks.addParagraph([
      new DocumentTextRun("Recommendation: ", { bold: true }),
      new DocumentTextRun("ship the engine."),
    ]);
    document.blocks.addParagraph("Verify", { list: { kind: "number", level: 0 } });
    document.blocks.addTable(
      [
        ["Area", "Result"],
        ["Comments", "Editable"],
      ],
      { headerRows: 1 },
    );
    document.sections.add({ page: { widthPt: 792, heightPt: 612 } });
    document.blocks.addPageBreak();
    document.comments.setSelf({ displayName: "Reviewer" });
    document.comments.addThread({ block: recommendation, start: 0, end: 14 }, "Confirm.");
    document.changes.add({ block: recommendation, start: 16, end: 20 }, "insert", "Author");
    return nativeFixture(getArtifactCompositeDiagnostics(document), 7);
  } finally {
    disposeArtifact(document);
  }
}

function presentationFixture(): Fixture {
  configureNativeFacade();
  const deck = ProductionPresentation.create();
  try {
    const first = deck.slides.add();
    first.background.fill = "#f8fafc";
    first.shapes.add({
      geometry: "textbox",
      name: "Title",
      text: "Quarterly review & plan",
      position: { left: 40, top: 30, width: 800, height: 80 },
      textStyle: { fontSize: 40, bold: true },
    });
    first.shapes.add({
      geometry: "roundRect",
      name: "Card",
      text: "Card",
      fill: "#dbeafe",
      rotation: 5,
      position: { left: 40, top: 140, width: 300, height: 120 },
    });
    first.groups.add({
      name: "Group",
      position: { left: 400, top: 140, width: 200, height: 100 },
      childOffset: { left: 0, top: 0 },
      childExtent: { width: 400, height: 200 },
      children: [
        {
          kind: "shape",
          config: {
            geometry: "rect",
            name: "Child",
            text: "Grouped",
            position: { left: 0, top: 0, width: 400, height: 200 },
          },
        },
      ],
    });
    first.images.add({
      name: "Logo",
      alt: "Logo",
      dataUrl: ONE_PIXEL_PNG,
      position: { left: 700, top: 300, width: 64, height: 64 },
    });
    first.notes.set("Speaker notes");
    const second = deck.slides.add();
    second.tables.add({
      rows: [
        ["Metric", "Value"],
        ["ARR", "1.2M"],
      ],
      position: { left: 40, top: 40, width: 400, height: 120 },
    });
    second.charts.add("bar", {
      title: "Growth",
      categories: ["Q1", "Q2"],
      series: [{ name: "Revenue", values: [1, 2] }],
      position: { left: 480, top: 40, width: 400, height: 300 },
    });
    const diagnostics = getArtifactCompositeDiagnostics(deck);
    // Rich text with two differently styled runs is authored natively, as the
    // editor does; the skill facade only writes single-style text.
    const session = NativePresentationSession.open(
      productionTestRuntime(),
      diagnostics.nativeSnapshot,
    );
    try {
      const catalog = decodePresentationArtifactQueryResponse(
        session.query(
          encodePresentationArtifactQuery({
            kind: "slide-catalog",
            startSlide: 0,
            maxSlides: 10,
            maxTextBytes: 1_000_000,
            maxBytes: 4_000_000,
          }),
        ),
      );
      if (catalog.kind !== "slide-catalog") throw new Error("Fixture catalog missing");
      const scene = decodePresentationArtifactQueryResponse(
        session.query(
          encodePresentationArtifactQuery({
            kind: "editor-slide",
            slideId: catalog.slides[0]!.id,
            maxNodes: 1_000,
            maxTextBytes: 1_000_000,
            maxBytes: 4_000_000,
          }),
        ),
      );
      if (scene.kind !== "editor-slide") throw new Error("Fixture slide missing");
      const card = scene.nodes.find((node) => node.name === "Card");
      if (!card || card.content.kind !== "shape" || !card.content.text) {
        throw new Error("Fixture card missing");
      }
      const style = card.content.text.paragraphs[0]!.runs[0]!.style;
      session.applyCommands(
        encodePresentationArtifactCommandBatch({
          version: 1,
          commands: [
            {
              kind: "node.content.set",
              id: card.id,
              content: {
                ...card.content,
                text: {
                  verticalAlignment: "top",
                  paragraphs: [
                    {
                      alignment: "left",
                      runs: [
                        { text: "Bold", style: { ...style, bold: true } },
                        { text: " and plain", style },
                      ],
                    },
                  ],
                },
              },
            },
          ],
        }),
      );
      return {
        ...fixture,
        snapshot: session.snapshot(),
        stateHash: session.stateHash(),
        headSequence: 3,
      };
    } finally {
      session.dispose();
    }
  } finally {
    disposeArtifact(deck);
  }
}

function layeredPresentationFixture(): Fixture {
  configureNativeFacade();
  const deck = ProductionPresentation.create();
  try {
    const master = deck.masters.add({
      name: "Brand",
      elements: [
        {
          kind: "shape",
          config: {
            geometry: "rect",
            name: "Master backdrop",
            fill: "#0f172a",
            position: { left: 0, top: 0, width: 1280, height: 720 },
          },
        },
        {
          kind: "shape",
          config: {
            geometry: "rect",
            name: "Master corner",
            fill: "#1e293b",
            position: { left: 1180, top: 0, width: 100, height: 100 },
          },
        },
      ],
    });
    const layout = deck.layouts.add({
      name: "Banded",
      masterId: master.id,
      elements: [
        {
          kind: "shape",
          config: {
            geometry: "rect",
            name: "Layout band",
            text: "Band",
            position: { left: 0, top: 600, width: 1280, height: 120 },
          },
        },
      ],
    });
    const slide = deck.slides.add();
    slide.setLayout(layout);
    slide.shapes.add({
      geometry: "textbox",
      name: "Slide title",
      text: "Title",
      position: { left: 40, top: 30, width: 800, height: 80 },
    });
    slide.groups.add({
      name: "Turned group",
      position: { left: 400, top: 100, width: 200, height: 100 },
      childOffset: { left: 0, top: 0 },
      childExtent: { width: 200, height: 100 },
      rotation: 90,
      children: [
        {
          kind: "shape",
          config: {
            geometry: "rect",
            name: "Turned",
            text: "Turned",
            position: { left: 0, top: 0, width: 100, height: 100 },
          },
        },
      ],
    });
    return nativeFixture(getArtifactCompositeDiagnostics(deck), 3);
  } finally {
    disposeArtifact(deck);
  }
}

/**
 * Decks the PPTX writer cannot carry: per-series scatter X values (it writes
 * one shared X vector, and Y only where X is), bubbles without a positive size
 * (Office draws none), a pie with several series (it writes the first), a
 * chart with no series, and a table or chart turned or mirrored by its group
 * (it writes no transform on tables and charts).
 */
function unsupportedPresentationFixtures(): readonly Fixture[] {
  configureNativeFacade();
  const build = (fill: (slide: ReturnType<ProductionPresentation["slides"]["add"]>) => void) => {
    const deck = ProductionPresentation.create();
    try {
      fill(deck.slides.add());
      return nativeFixture(getArtifactCompositeDiagnostics(deck), 2);
    } finally {
      disposeArtifact(deck);
    }
  };
  return [
    ...[
      [
        { name: "Near", xValues: [1, 2], values: [3, 4] },
        { name: "Far", xValues: [100, 200], values: [5, 6] },
      ],
      [{ name: "Long", xValues: [1, 2], values: [3, 4, 5] }],
      [{ name: "No X", xValues: [], values: [3, 4] }],
    ].map((series) =>
      build((slide) => {
        slide.charts.add("scatter", {
          title: "Spread",
          series,
          position: { left: 40, top: 40, width: 400, height: 300 },
        });
      }),
    ),
    // Office draws no bubble without a positive size.
    ...[
      [{ name: "Sizeless", xValues: [1, 2], values: [3, 4] }],
      [{ name: "Zero", xValues: [1, 2], values: [3, 4], bubbleSizes: [5, 0] }],
    ].map((series) =>
      build((slide) => {
        slide.charts.add("bubble", {
          title: "Bubbles",
          series,
          position: { left: 40, top: 40, width: 400, height: 300 },
        });
      }),
    ),
    build((slide) => {
      slide.charts.add("pie", {
        title: "Split",
        categories: ["A", "B"],
        series: [
          { name: "This year", values: [1, 2] },
          { name: "Last year", values: [3, 4] },
        ],
        position: { left: 40, top: 40, width: 400, height: 300 },
      });
    }),
    build((slide) => {
      slide.charts.add("bar", {
        title: "Empty",
        series: [],
        position: { left: 40, top: 40, width: 400, height: 300 },
      });
    }),
    build((slide) => {
      slide.groups.add({
        position: { left: 400, top: 100, width: 200, height: 100 },
        childOffset: { left: 0, top: 0 },
        childExtent: { width: 200, height: 100 },
        rotation: 90,
        children: [
          {
            kind: "table",
            config: { rows: [["a", "b"]], position: { left: 0, top: 0, width: 200, height: 100 } },
          },
        ],
      });
    }),
    build((slide) => {
      slide.groups.add({
        position: { left: 400, top: 100, width: 200, height: 100 },
        childOffset: { left: 0, top: 0 },
        childExtent: { width: 200, height: 100 },
        flipHorizontal: true,
        children: [
          {
            kind: "chart",
            type: "bar",
            config: {
              categories: ["Q1"],
              series: [{ name: "Revenue", values: [1] }],
              position: { left: 0, top: 0, width: 200, height: 100 },
            },
          },
        ],
      });
    }),
  ];
}

function hostilePresentationFixture(fontFamily: string): Fixture {
  configureNativeFacade();
  const deck = ProductionPresentation.create();
  try {
    const slide = deck.slides.add();
    slide.shapes.add({
      geometry: "textbox",
      name: "Title",
      text: "Hostile",
      position: { left: 40, top: 30, width: 800, height: 80 },
      textStyle: { fontSize: 40, fontFamily },
    });
    slide.charts.add("bubble", {
      title: "Bubbles",
      series: [{ name: 'R&D "<x>"', xValues: [1, 2], values: [3, 4], bubbleSizes: [5, 6] }],
      position: { left: 40, top: 140, width: 400, height: 300 },
    });
    const diagnostics = getArtifactCompositeDiagnostics(deck);
    return nativeFixture(diagnostics, 2);
  } finally {
    disposeArtifact(deck);
  }
}

function emptyNativeFixture(modality: "document" | "presentation"): Fixture {
  const session =
    modality === "document"
      ? NativeDocumentSession.create(productionTestRuntime(), 0x0123456789abcdefn)
      : NativePresentationSession.create(productionTestRuntime(), 0x0123456789abcdefn);
  try {
    return {
      ...fixture,
      snapshot: session.snapshot(),
      stateHash: session.stateHash(),
      headSequence: 0,
    };
  } finally {
    session.dispose();
  }
}

function nativeFixture(
  diagnostics: ReturnType<typeof getArtifactCompositeDiagnostics>,
  headSequence: number,
): Fixture {
  return {
    ...fixture,
    snapshot: diagnostics.nativeSnapshot,
    stateHash: diagnostics.nativeStateHash,
    headSequence,
  };
}

async function productionFixture(
  author: (workbook: Workbook) => void,
): Promise<{ fixture: Fixture; workbook: SerializedWorkbook }> {
  configureNativeFacade();
  const workbook = ProductionWorkbook.create();
  try {
    workbook.batch(author);
    return {
      fixture: nativeFixture(getArtifactCompositeDiagnostics(workbook), 1),
      workbook: workbook.toJSON(),
    };
  } finally {
    disposeArtifact(workbook);
  }
}

async function materializeXlsx(source: Fixture): Promise<ParsedFrame> {
  const materialized = await invoke(
    fixture,
    MATERIALIZE,
    framed(INPUT_MAGIC, manifestFor(source), source.snapshot),
  );
  const output = parseFrame(materialized.stdout);
  expect(output.metadata).toMatchObject({ format: "xlsx" });
  expect(output.magic).toBe(OUTPUT_MAGIC);
  return output;
}

function contents(cells: SerializedWorkbook["worksheets"][number]["cells"]): unknown[] {
  return cells
    .map(({ row, col, value, formula }) => ({ row, col, value, formula: formula ?? null }))
    .sort((left, right) => left.row - right.row || left.col - right.col);
}

let facadeConfigured = false;
function configureNativeFacade(): void {
  if (facadeConfigured) return;
  configureArtifactRuntime(productionTestRuntime());
  facadeConfigured = true;
}

const ONE_PIXEL_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

function modalityManifest(
  source: Fixture,
  modality: "document" | "presentation",
  format: "docx" | "pptx",
): Readonly<Record<string, unknown>> {
  return manifest({
    modality,
    format,
    codecId: `opengeni.${format}`,
    codecVersion: fixture.capabilities.codecVersions[`opengeni.${format}`],
    modelSchemaVersion: 1,
    operationProtocolVersion: null,
    snapshotProtocolVersion: null,
    stateHash: source.stateHash,
    targetHeadSequence: source.headSequence,
    sourceByteSize: source.snapshot.byteLength,
    sourceContentHash: sha256(source.snapshot),
  });
}

function verifyManifest(format: "docx" | "pptx", expectedSemanticHash: unknown) {
  return {
    codecId: `opengeni.${format}`,
    codecVersion: fixture.capabilities.codecVersions[`opengeni.${format}`],
    expectedSemanticHash,
    format,
    protocol: "OGAVJ001",
  };
}

async function createFixture(): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "opengeni-real-materializer-")));
  const executable = join(root, "opengeni-artifact-materializer");
  const build = Bun.spawn(
    [
      process.execPath,
      "build",
      "--compile",
      join(import.meta.dir, "..", "src", "materializer-cli-entry.ts"),
      "--outfile",
      executable,
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  const buildError = new Response(build.stderr).text();
  if ((await build.exited) !== 0) throw new Error(await buildError);

  const runtime = productionTestRuntime();
  const source = NativeSpreadsheetSession.create(runtime, 0x0123456789abcdefn);
  const sheetId = spreadsheetSheetId("0123456789abcdef0000000000000002");
  try {
    source.authorCommands({
      intent: {
        artifactId: "11111111111111112222222222222222",
        clientTransactionId: "materializer.e2e.1",
        replicaId: "0123456789abcdef",
        replicaCounter: 1,
        previousLocalTransactionId: null,
        observedHeadSequence: 0,
        causalBase: [],
        selectiveUndoOperationIds: [],
      },
      commands: {
        version: 2,
        commands: [
          { kind: "sheet.create", sheetId, name: "Summary", after: null },
          {
            kind: "cells.set",
            sheet: { kind: "created-in-batch", sheetId, createCommandIndex: 0 },
            anchor: { row: 0, column: 0 },
            rows: 3,
            columns: 3,
            cells: [
              "Month",
              "Revenue",
              "Double",
              "Jan",
              120,
              { formula: "=B2*2" },
              "Feb",
              140,
              { formula: "=B3*2" },
            ],
          },
        ],
      },
      resolvedBaseBytes: source.frontier(),
    });
    const snapshot = source.snapshot();
    const stateHash = source.stateHash();
    // One native transaction contains two durable operations. Native revision
    // and durable operation sequence are intentionally different counters.
    if (source.revision() !== 1n) throw new Error("materializer fixture revision is invalid");
    const headSequence = 2;
    const environment = await installRuntime(root, runtime.target, runtime.buildIdentity);
    const identity = await invoke({ root, executable, environment } as Fixture, IDENTITY);
    if (identity.exitCode !== 0 || identity.stderr !== "") {
      throw new Error(`materializer identity failed: ${identity.stderr}`);
    }
    const capabilities = JSON.parse(new TextDecoder().decode(identity.stdout)) as Capability;
    return Object.freeze({
      root,
      executable,
      environment,
      snapshot,
      stateHash,
      headSequence,
      capabilities,
    });
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  } finally {
    source.dispose();
  }
}

async function installRuntime(
  root: string,
  target: ArtifactRuntimeTarget,
  buildIdentity: string,
): Promise<Readonly<Record<string, string>>> {
  const runtimeRoot = join(root, "runtime");
  const kernelRoot = join(runtimeRoot, "kernel");
  await mkdir(kernelRoot, { recursive: true });
  const assetPath = join(kernelRoot, "opengeni_artifact_kernel.node");
  await copyFile(productionTestNativeAssetPath(), assetPath);
  const assetBytes = new Uint8Array(await readFile(assetPath));
  const identity: ArtifactKernelPackageIdentity = {
    schemaVersion: 1,
    target,
    kind: "native",
    packageName: artifactRuntimeTarget(target).packageName,
    packageVersion: packageJson.version,
    artifactToolVersion: packageJson.version,
    buildIdentity,
  };
  const entrypointBytes = text(
    [
      'import { createRequire } from "node:module";',
      'import { fileURLToPath } from "node:url";',
      `export const artifactKernelPackageIdentity = Object.freeze(${JSON.stringify(identity)});`,
      "const require = createRequire(import.meta.url);",
      "let binding;",
      "export function loadArtifactKernelBinding() {",
      '  binding ??= require(fileURLToPath(new URL("./opengeni_artifact_kernel.node", import.meta.url)));',
      "  return binding;",
      "}",
      "",
    ].join("\n"),
  );
  const facadeBytes = text("export const artifactRuntimeFixture = true;\n");
  const entrypointPath = join(kernelRoot, "index.js");
  const facadePath = join(runtimeRoot, "skill-facade.js");
  await Promise.all([
    writeFile(entrypointPath, entrypointBytes),
    writeFile(facadePath, facadeBytes),
  ]);

  const selected = packageManifest(target, buildIdentity, entrypointBytes, assetBytes);
  const release = {
    schemaVersion: 1,
    artifactTool: {
      packageName: "@opengeni/artifact-tool" as const,
      packageVersion: packageJson.version,
      integrity,
    },
    targets: ARTIFACT_RUNTIME_MATRIX.map((entry, index) =>
      entry.target === target
        ? selected
        : packageManifest(
            entry.target,
            buildIdentity,
            text(`unused-entry-${index}`),
            text(`unused-asset-${index}`),
          ),
    ),
  } as const;
  const releaseBytes = canonicalArtifactRuntimeReleaseManifestBytes(release);
  await writeFile(join(runtimeRoot, "release-manifest.json"), releaseBytes);
  const installation: ArtifactRuntimeInstallationManifest = {
    schemaVersion: 1,
    target,
    releaseManifest: descriptor("release-manifest.json", releaseBytes),
    artifactTool: release.artifactTool,
    skillFacadeEntrypoint: descriptor("skill-facade.js", facadeBytes),
    kernelPackageRoot: "kernel",
    kernel: selected,
  };
  const manifestPath = join(runtimeRoot, "installation.json");
  await writeFile(manifestPath, `${JSON.stringify(installation, null, 2)}\n`);
  return Object.freeze({
    [ARTIFACT_RUNTIME_ENVIRONMENT.manifest]: manifestPath,
    [ARTIFACT_RUNTIME_ENVIRONMENT.toolEntrypoint]: facadePath,
  });
}

function packageManifest(
  target: ArtifactRuntimeTarget,
  buildIdentity: string,
  entrypointBytes: Uint8Array,
  assetBytes: Uint8Array,
): ArtifactKernelPackageManifest {
  const targetIdentity = artifactRuntimeTarget(target);
  return {
    schemaVersion: 1,
    target,
    kind: targetIdentity.kind,
    packageName: targetIdentity.packageName,
    packageVersion: packageJson.version,
    artifactToolVersion: packageJson.version,
    buildIdentity,
    entrypoint: descriptor("index.js", entrypointBytes),
    asset: descriptor(
      target === "wasm-web" ? "artifact_kernel_bg.wasm" : "opengeni_artifact_kernel.node",
      assetBytes,
    ),
    supportFiles: [],
  };
}

function dimensionFixture(width: number, reset = false, height = 48): Fixture {
  const source = NativeSpreadsheetSession.open(productionTestRuntime(), fixture.snapshot);
  try {
    const metadata = decodeSpreadsheetMetadataKernelProjection(
      source.query(encodeSpreadsheetMetadataKernelQuery({ maxSheets: 1, maxBytes: 4096 })),
    );
    const value = metadata.sheets[0]!;
    if (!value.generationId) throw new Error("Missing fixture generation");
    const sheet = {
      kind: "generation" as const,
      sheetId: spreadsheetSheetId(value.sheetId),
      creationOperationId: editableArtifactStableId(value.generationId),
    };
    for (let counter = 2; counter <= (reset ? 3 : 2); counter += 1) {
      source.authorCommands({
        intent: {
          artifactId: "11111111111111112222222222222222",
          clientTransactionId: `materializer.e2e.${counter}`,
          replicaId: "0123456789abcdef",
          replicaCounter: counter,
          previousLocalTransactionId: `materializer.e2e.${counter - 1}`,
          observedHeadSequence: (counter - 1) * 2,
          causalBase: [{ replicaId: "0123456789abcdef", counter: counter - 1 }],
          selectiveUndoOperationIds: [],
        },
        commands: {
          version: 2,
          commands: [
            { kind: "column.width.set", sheet, column: 8, width: counter === 3 ? null : width },
            { kind: "row.height.set", sheet, row: 20, height: counter === 3 ? null : height },
          ],
        },
        resolvedBaseBytes: source.frontier(),
      });
    }
    return {
      ...fixture,
      snapshot: source.snapshot(),
      stateHash: source.stateHash(),
      headSequence: reset ? 6 : 4,
    };
  } finally {
    source.dispose();
  }
}

function emptyFixture(): Fixture {
  const source = NativeSpreadsheetSession.create(productionTestRuntime(), 0x0123456789abcdefn);
  try {
    return {
      ...fixture,
      snapshot: source.snapshot(),
      stateHash: source.stateHash(),
      headSequence: 0,
    };
  } finally {
    source.dispose();
  }
}

function manifestFor(source: Fixture): Readonly<Record<string, unknown>> {
  return manifest({
    stateHash: source.stateHash,
    targetHeadSequence: source.headSequence,
    sourceByteSize: source.snapshot.byteLength,
    sourceContentHash: sha256(source.snapshot),
  });
}

function dimensionFreeSemanticHash(): string {
  const rows = [
    ["Month", "Revenue", "Double"],
    ["Jan", 120, 240],
    ["Feb", 140, 280],
  ];
  const cells = rows.flatMap((values, row) =>
    values.map((value, column) => ({
      row,
      column,
      formula: row > 0 && column === 2 ? `=B${row + 1}*2` : null,
      value: { kind: typeof value === "number" ? "number" : "text", value },
    })),
  );
  return sha256(text(JSON.stringify({ version: 1, sheets: [{ name: "Summary", cells }] })));
}

function manifest(
  override: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return {
    protocol: "OGAMJ001",
    artifactId: "11111111111111112222222222222222",
    jobId: "22222222222222223333333333333333",
    versionId: "33333333333333334444444444444444",
    modality: "spreadsheet",
    inputSnapshotId: "44444444444444445555555555555555",
    targetHeadSequence: fixture.headSequence,
    stateHash: fixture.stateHash,
    sourceByteSize: fixture.snapshot.byteLength,
    sourceContentHash: sha256(fixture.snapshot),
    modelSchemaVersion: 2,
    operationProtocolVersion: 2,
    snapshotProtocolVersion: 2,
    format: "xlsx",
    codecId: "opengeni.xlsx",
    normalizedOptions: {},
    optionsHash: sha256(text("{}")),
    codecVersion: codecVersion(),
    kernelVersion: fixture.capabilities.kernelVersion,
    fontRegistryHash: fixture.capabilities.fontRegistryHash,
    policyHash: fixture.capabilities.policyHash,
    ...override,
  };
}

function codecVersion(): string {
  return fixture.capabilities.codecVersions["opengeni.xlsx"]!;
}

function framed(magic: Uint8Array, metadata: unknown, payload: Uint8Array): Uint8Array {
  const metadataBytes = text(JSON.stringify(metadata));
  const output = new Uint8Array(20 + metadataBytes.byteLength + payload.byteLength);
  output.set(magic, 0);
  const view = new DataView(output.buffer);
  view.setUint32(8, metadataBytes.byteLength, true);
  view.setBigUint64(12, BigInt(payload.byteLength), true);
  output.set(metadataBytes, 20);
  output.set(payload, 20 + metadataBytes.byteLength);
  return output;
}

function parseFrame(value: Uint8Array): ParsedFrame {
  if (value.byteLength < 20) throw new Error("truncated materializer frame");
  const magic = new TextDecoder("utf-8", { fatal: true }).decode(value.subarray(0, 8));
  const view = new DataView(value.buffer, value.byteOffset, value.byteLength);
  const metadataLength = view.getUint32(8, true);
  const payloadLength = Number(view.getBigUint64(12, true));
  if (20 + metadataLength + payloadLength !== value.byteLength) {
    throw new Error("inconsistent materializer frame");
  }
  const metadata = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(value.subarray(20, 20 + metadataLength)),
  ) as Record<string, unknown>;
  return Object.freeze({
    magic,
    metadata,
    payload: value.slice(20 + metadataLength),
  });
}

async function invoke(
  target: Pick<Fixture, "executable" | "environment">,
  argument: string,
  input?: Uint8Array,
): Promise<Readonly<{ exitCode: number; stdout: Uint8Array; stderr: string }>> {
  const child = Bun.spawn([target.executable, argument], {
    env: { ...target.environment, LANG: "C", LC_ALL: "C", TZ: "UTC" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (input) await child.stdin.write(input);
  await child.stdin.end();
  const stdout = new Response(child.stdout).arrayBuffer();
  const stderr = new Response(child.stderr).text();
  const exitCode = await child.exited;
  return Object.freeze({
    exitCode,
    stdout: new Uint8Array(await stdout),
    stderr: await stderr,
  });
}

function descriptor(path: string, value: Uint8Array) {
  return {
    path,
    bytes: value.byteLength,
    sha256: sha256(value),
  } as const;
}

function sha256(value: Uint8Array): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

async function zipEntryText(archive: Uint8Array, name: string): Promise<string> {
  return new TextDecoder().decode(await zipEntryBytes(archive, name));
}

async function zipEntryBytes(archive: Uint8Array, name: string): Promise<Uint8Array> {
  const limits = {
    entries: 1_000,
    compressedEntryBytes: 16 * 1024 * 1024,
    expandedEntryBytes: 16 * 1024 * 1024,
    expandedBytes: 64 * 1024 * 1024,
    compressionRatio: 1_000,
  } as const;
  const fail = (_kind: string, message: string): never => {
    throw new Error(message);
  };
  const entry = parseBoundedZip(archive, limits, fail).find((item) => item.name === name);
  if (!entry) throw new Error(`XLSX part missing: ${name}`);
  return await inflateBoundedZipEntry(archive, entry, limits.expandedEntryBytes, fail);
}

function text(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}
