import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { GeneratedImageReceiptSchema } from "@opengeni/contracts";
import * as db from "@opengeni/db";
import * as runtime from "@opengeni/runtime";
import { parseGeneratedImageReceipt } from "@opengeni/sdk";
import { completedToolCallFromSdkEvent } from "../src/activities/agent-turn/history";
import { createTurnMediaArtifacts } from "../src/activities/agent-turn/media-artifacts";
import type { StreamEventRecord } from "../src/activities/agent-turn/stream-attempt/events";
import { recordToolResult } from "../src/activities/agent-turn/stream-attempt/tool-results";
import {
  collectGeneratedImageReceipts,
  compactGeneratedImageHistory,
  compactGeneratedImageSdkEvent,
  GENERATED_IMAGE_COPY_FAILED_NOTICE,
  generatedImageReceiptFromUnknown,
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
/** The item as history stores it, read back from the database. */
const storedCall = (retained: GeneratedImageReceipt) =>
  JSON.parse(
    JSON.stringify(
      compactGeneratedImageHistory(
        [nativeCall("bytes")],
        new Map([["provider-item", retained]]),
      )[0],
    ),
  ) as ReturnType<typeof nativeCall>;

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
    const [failed] = projectGeneratedImageHistoryForModel([storedCall(noticed)]);
    expect(failed).toEqual({
      type: "message",
      role: "assistant",
      content: `${earlier!.content}\n${GENERATED_IMAGE_COPY_FAILED_NOTICE}`,
    });
  });

  test("the provider's own image tool stores the notice beside today's closed receipt", () => {
    const stored = storedCall(noticed);
    // A worker without the notice validates `output` with this schema alone,
    // and stops the turn when it doesn't match.
    expect(GeneratedImageReceiptSchema.safeParse(stored.output).success).toBe(true);
    expect(GeneratedImageReceiptSchema.safeParse(noticed).success).toBe(false);
    expect(stored).toEqual({ ...nativeCall(receipt), notice: GENERATED_IMAGE_COPY_FAILED_NOTICE });
    expect(storedCall(receipt)).toEqual(nativeCall(receipt));
    // A later turn still knows the copy failed.
    expect(collectGeneratedImageReceipts([stored]).get("provider-item")).toEqual(noticed);
  });

  test("a stored result never changes, whatever a later copy of the image did", () => {
    for (const [stored, later] of [
      [receipt, noticed],
      [noticed, receipt],
    ] as const) {
      const history = [storedCall(stored)];
      const rewritten = compactGeneratedImageHistory(history, new Map([["provider-item", later]]));
      expect(rewritten[0]).toBe(history[0]!);
    }
  });
});

describe("what apps get about the same image", () => {
  /** The tool's result as the timeline event and as the agent's history. */
  async function settled(output: unknown, appended?: string) {
    const event = {
      type: "run_item_stream_event",
      name: "tool_output",
      item: {
        type: "tool_call_output_item",
        output,
        rawItem: {
          type: "function_call_result",
          name: "generate_image",
          callId: "call-1",
          status: "completed",
          output: {
            type: "text",
            text: typeof output === "string" ? output : JSON.stringify(output),
          },
        },
      },
    };
    const record = {
      modelStream: {
        run: {
          activeTurnId: "turn",
          deps: {
            input: {},
            attempt: {},
            eventing: {
              secretOutputRedaction: null,
              commandCompletionNotices: appended ? new Set([appended]) : undefined,
            },
            media: {
              retainedScreenshotReceiptsByCallId: new Map(),
              retainedSessionImageCallIds: new Set(),
            },
          },
        },
        currentToolBatchCallIds: new Set(),
      },
    } as unknown as StreamEventRecord;
    const completed = completedToolCallFromSdkEvent(event)!;
    await recordToolResult(record, event, completed);
    const [timeline] = record.normalizedSdkEvents!;
    return {
      event: (timeline!.payload as { output: unknown }).output,
      history: completed.resultItem.output as { text: string },
    };
  }

  test("a failed copy gives them today's receipt, while the agent reads the notice", async () => {
    const failed = await settled(noticed);
    expect(failed.event).toEqual(receipt);
    expect(parseGeneratedImageReceipt(failed.event)).toEqual(receipt);
    expect(failed.history.text).toBe(JSON.stringify(noticed));
    // A later turn still finds the image in history.
    expect(generatedImageReceiptFromUnknown(failed.history)).toEqual(noticed);
    expect((await settled(receipt)).event).toBe(receipt);
  });

  test("also when a finished command was reported after the result", async () => {
    const failed = await settled(
      `${JSON.stringify(noticed)}\n\nA command ended.`,
      "A command ended.",
    );
    expect(failed.event).toBe(JSON.stringify(receipt));
    expect(failed.history.text).toContain(GENERATED_IMAGE_COPY_FAILED_NOTICE);
  });

  test("the provider's own tool gives them today's receipt too", () => {
    const event = { item: { type: "tool_call_item", rawItem: nativeCall("bytes") } };
    const compacted = compactGeneratedImageSdkEvent(event, noticed) as typeof event;
    expect(compacted.item.rawItem.output).toEqual(receipt);
    expect(parseGeneratedImageReceipt(compacted.item.rawItem.output)).toEqual(receipt);
  });

  test("other tool results are left alone", async () => {
    for (const output of ["text", { notice: "x" }, { ...receipt, extra: 1, notice: "x" }]) {
      expect((await settled(output)).event).toBe(output);
    }
  });
});
