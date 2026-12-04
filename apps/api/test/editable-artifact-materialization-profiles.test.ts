import { describe, expect, test } from "bun:test";
import type { EditableArtifactNativeMaterializerCapabilities } from "@opengeni/artifact-tool/runtime/materializer";
import { EDITABLE_ARTIFACT_MATERIALIZATION_SOURCE_VERSIONS } from "@opengeni/contracts/editable-artifact-versions";
import { EDITABLE_ARTIFACT_EXPORT_MAX_DOWNLOAD_BYTES } from "@opengeni/core/editable-artifacts";

import { materializationProfiles } from "../src/editable-artifact-production";

const hash = (digit: string) => `sha256:${digit.repeat(64)}`;

function capabilities(
  override: Partial<EditableArtifactNativeMaterializerCapabilities> = {},
): EditableArtifactNativeMaterializerCapabilities {
  return {
    protocol: "OGAMC001",
    runtimeKind: "native",
    runtimeTarget: "test-native",
    kernelVersion: "kernel-1",
    codecVersions: {
      "opengeni.docx": "docx-v1@1",
      "opengeni.pptx": "pptx-v1@1",
      "opengeni.xlsx": "xlsx-v1@1",
    },
    fontRegistryHash: hash("1"),
    policyHash: hash("2"),
    maxOutputBytes: EDITABLE_ARTIFACT_EXPORT_MAX_DOWNLOAD_BYTES,
    supportedModelSchemaVersions: [2],
    supportedOperationProtocolVersions: [2],
    supportedSnapshotProtocolVersions: [2],
    modalityVersions: EDITABLE_ARTIFACT_MATERIALIZATION_SOURCE_VERSIONS,
    ...override,
  } as EditableArtifactNativeMaterializerCapabilities;
}

describe("editable artifact materialization profiles", () => {
  test("serves one Office format per artifact type the materializer supports", async () => {
    const profiles = materializationProfiles(capabilities());

    expect(profiles.supportedFormats).toEqual({
      spreadsheet: ["xlsx"],
      document: ["docx"],
      presentation: ["pptx"],
    });
    for (const [modality, format, codecId, codecVersion] of [
      ["spreadsheet", "xlsx", "opengeni.xlsx", "xlsx-v1@1"],
      ["document", "docx", "opengeni.docx", "docx-v1@1"],
      ["presentation", "pptx", "opengeni.pptx", "pptx-v1@1"],
    ] as const) {
      expect(await profiles.resolve({ modality, format, options: {} } as never)).toMatchObject({
        modality,
        format,
        codecId,
        codecVersion,
        kernelVersion: "kernel-1",
      });
    }
    // Never another type's format, PDF, or options it doesn't know.
    for (const request of [
      { modality: "document", format: "pptx", options: {} },
      { modality: "presentation", format: "pdf", options: {} },
      { modality: "spreadsheet", format: "xlsx", options: { pages: 1 } },
    ]) {
      expect(await profiles.resolve(request as never)).toBeNull();
    }
  });

  test("offers only spreadsheets for a materializer without document and presentation codecs", async () => {
    const profiles = materializationProfiles(
      capabilities({
        codecVersions: { "opengeni.xlsx": "xlsx-v1@1" },
        modalityVersions: {
          spreadsheet: EDITABLE_ARTIFACT_MATERIALIZATION_SOURCE_VERSIONS.spreadsheet,
        },
      }),
    );

    expect(profiles.supportedFormats).toEqual({
      spreadsheet: ["xlsx"],
      document: [],
      presentation: [],
    });
    expect(
      await profiles.resolve({ modality: "document", format: "docx", options: {} } as never),
    ).toBeNull();
  });

  test("withholds a type whose source versions differ from this server's", () => {
    const profiles = materializationProfiles(
      capabilities({
        modalityVersions: {
          ...EDITABLE_ARTIFACT_MATERIALIZATION_SOURCE_VERSIONS,
          presentation: {
            modelSchemaVersion: 99,
            operationProtocolVersion: null,
            snapshotProtocolVersion: null,
          },
        },
      }),
    );

    expect(profiles.supportedFormats?.presentation).toEqual([]);
    expect(profiles.supportedFormats?.document).toEqual(["docx"]);
  });
});
