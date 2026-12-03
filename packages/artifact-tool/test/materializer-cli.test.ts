import { afterAll, beforeAll, describe, expect, test as bunTest } from "bun:test";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  EDITABLE_ARTIFACT_KERNEL_VERSION_MAX_BYTES,
  decodeSpreadsheetMetadataKernelProjection,
  editableArtifactStableId,
  encodeSpreadsheetMetadataKernelQuery,
  spreadsheetSheetId,
} from "@opengeni/contracts/editable-artifacts";

import packageJson from "../package.json" with { type: "json" };
import { inflateBoundedZipEntry, parseBoundedZip } from "../src/bounded-zip";
import { NativeSpreadsheetSession } from "../src/native";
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
import { Workbook } from "../src/spreadsheet";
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
  return new TextDecoder().decode(
    await inflateBoundedZipEntry(archive, entry, limits.expandedEntryBytes, fail),
  );
}

function text(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}
