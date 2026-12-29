import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { GENERATED_IMAGE_COPY_FAILED_NOTICE } from "@opengeni/contracts";
import * as db from "@opengeni/db";
import * as runtime from "@opengeni/runtime";
import { createTurnMediaArtifacts } from "../src/activities/agent-turn/media-artifacts";
import {
  compactGeneratedImageHistory,
  projectGeneratedImageHistoryForModel,
  type GeneratedImageReceipt,
} from "../src/activities/generated-images";

const artifactId = "33333333-3333-4333-8333-333333333333";
const receipt: GeneratedImageReceipt = {
  type: "generated_image",
  artifact: {
    available: true,
    artifactId,
    kind: "generated_image",
    contentType: "image/png",
    originalBytes: 4,
    sha256: "c".repeat(64),
    retainedAt: "2026-08-08T00:00:00.000Z",
    dimensions: { width: 1, height: 1 },
    retention: { policy: "workspace_file", expiresAt: null },
    retrieval: {
      method: "GET",
      path: `/v1/workspaces/11111111-1111-4111-8111-111111111111/artifacts/${artifactId}/content`,
      acceptRanges: "bytes",
      maxRangeBytes: 1024 * 1024,
    },
  },
  sandboxPath: `/workspace/generated-images/generated-image-${artifactId}.png`,
};
const noticed = { ...receipt, notice: GENERATED_IMAGE_COPY_FAILED_NOTICE };
const nativeCall = (output: unknown) => ({
  type: "hosted_tool_call",
  id: "provider-item",
  name: "image_generation_call",
  status: "completed",
  output,
});

const spies: Array<{ mockRestore: () => void }> = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

function mediaWhoseCopy(failures: unknown[], sandboxBackend = "docker") {
  const file = { id: artifactId, objectKey: "image", safeFilename: "image.png", sizeBytes: 4 };
  const copy = spyOn(runtime, "materializeSandboxFileDownloads").mockResolvedValue({
    failures,
  } as never);
  spies.push(spyOn(db, "requireFile").mockResolvedValue(file as never), copy);
  const media = createTurnMediaArtifacts({
    objectStorage: {
      createGetUrl: async () => ({ url: "https://storage.invalid", expiresAt: "" }),
    },
    workspaceId: "workspace",
    observability: { warn: () => undefined },
    getModelRunSettings: () => ({ sandboxBackend }),
    getPublish: () => null,
    toolCancellationFenceRef: { current: null },
    getResolvedSandbox: () => null,
    getSetupBoxSession: () => null,
  } as unknown as Parameters<typeof createTurnMediaArtifacts>[0]);
  return { media, copy };
}

describe("what the agent reads about copying a generated image", () => {
  test("a copied image gives exactly the receipt it always gave", async () => {
    const { media, copy } = mediaWhoseCopy([]);
    media.sdkOwnedSandboxSession = {} as never;
    expect(await media.materializeGeneratedImage(receipt)).toBe(receipt);
    expect(copy).toHaveBeenCalledTimes(1);
  });

  test("a failed copy adds only the notice", async () => {
    const { media } = mediaWhoseCopy([{ reason: "curl exited with 7" }]);
    media.sdkOwnedSandboxSession = {} as never;
    const result = await media.materializeGeneratedImage(receipt);
    expect(result).toEqual(noticed);
    expect(JSON.stringify(result)).toBe(
      `${JSON.stringify(receipt).slice(0, -1)},"notice":${JSON.stringify(GENERATED_IMAGE_COPY_FAILED_NOTICE)}}`,
    );
    expect(receipt).not.toHaveProperty("notice");
  });

  test("a sandbox that has not started, or none at all, is not a failed copy", async () => {
    for (const backend of ["docker", "none"]) {
      const { media, copy } = mediaWhoseCopy([{ reason: "unused" }], backend);
      expect(await media.materializeGeneratedImage(receipt)).toBe(receipt);
      expect(copy).not.toHaveBeenCalled();
    }
  });

  test("the provider's own image tool says the same, and earlier facts keep their bytes", () => {
    const [earlier] = projectGeneratedImageHistoryForModel([nativeCall(receipt)]);
    expect(earlier!.content).toBe(
      [
        "Generated image artifact:",
        `Artifact ID: ${artifactId}`,
        `Sandbox path: generated-images/generated-image-${artifactId}.png`,
        "Format: image/png",
        "Dimensions: 1x1",
      ].join("\n"),
    );
    const [failed] = projectGeneratedImageHistoryForModel([nativeCall(noticed)]);
    expect(failed!.content).toBe(`${earlier!.content}\n${GENERATED_IMAGE_COPY_FAILED_NOTICE}`);
  });

  test("a stored result never changes, whatever a later copy of the image did", () => {
    for (const [stored, later] of [
      [receipt, noticed],
      [noticed, receipt],
    ] as const) {
      const history = [nativeCall(stored)];
      const rewritten = compactGeneratedImageHistory(history, new Map([["provider-item", later]]));
      expect(rewritten[0]).toBe(history[0]!);
    }
  });
});
