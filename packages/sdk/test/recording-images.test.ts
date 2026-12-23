import { describe, expect, test } from "bun:test";
import type { CreateRecordingImageRequest, RecordingImage } from "@opengeni/contracts";
import { OpenGeniApiError } from "../src/errors";
import { addRecordingImage } from "../src/recordings";
import { sha256Hex } from "@opengeni/contracts/values";

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const RECORDING = "22222222-2222-4222-8222-222222222222";

function image(id: string): RecordingImage {
  return {
    id,
    positionMilliseconds: 61_000,
    capturedAt: "2026-12-08T09:00:00.000Z",
    source: "screenshot",
    mimeType: "image/png",
    byteLength: 3,
    width: 1440,
    height: 900,
    context: null,
    state: "uploaded",
    createdBy: "user:a",
    createdAt: "2026-12-08T09:00:00.000Z",
    url: "https://storage.example.test/get",
    urlExpiresAt: "2026-12-08T10:00:00.000Z",
  };
}

describe("addRecordingImage", () => {
  test("reserves the image, PUTs its bytes with the required headers, then confirms", async () => {
    const calls: string[] = [];
    let reserved: CreateRecordingImageRequest | null = null;
    const bytes = new Uint8Array([1, 2, 3]);
    const result = await addRecordingImage({
      client: {
        async createRecordingImage(workspaceId, recordingId, request) {
          calls.push(`reserve ${workspaceId} ${recordingId}`);
          reserved = request;
          return {
            image: { ...image(request.imageId), state: "pending", url: null, urlExpiresAt: null },
            upload: {
              uploaded: false,
              url: "https://storage.example.test/put",
              method: "PUT",
              headers: { "x-amz-checksum-sha256": "abc" },
              expiresAt: "2026-12-08T10:00:00.000Z",
            },
          };
        },
        async completeRecordingImage(_workspaceId, _recordingId, imageId) {
          calls.push(`complete ${imageId}`);
          return image(imageId);
        },
      },
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      image: new Blob([bytes], { type: "image/png" }),
      positionMilliseconds: 61_000.4,
      source: "screenshot",
      imageId: "33333333-3333-4333-8333-333333333333",
      width: 1440,
      height: 900,
      context: { app: "Browser", title: "Board" },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push(`${init?.method} ${String(url)} ${JSON.stringify(init?.headers)}`);
        return new Response(null, { status: 200 });
      }) as typeof fetch,
    });
    expect(calls).toEqual([
      `reserve ${WORKSPACE} ${RECORDING}`,
      'PUT https://storage.example.test/put {"x-amz-checksum-sha256":"abc"}',
      "complete 33333333-3333-4333-8333-333333333333",
    ]);
    expect(reserved).toMatchObject({
      imageId: "33333333-3333-4333-8333-333333333333",
      positionMilliseconds: 61_000,
      mimeType: "image/png",
      byteLength: 3,
      sha256: await sha256Hex(bytes),
      context: { app: "Browser", title: "Board" },
    });
    expect(result.state).toBe("uploaded");
  });

  test("skips the upload when the bytes are already stored, and reports a refused PUT", async () => {
    const puts: string[] = [];
    const client = {
      async createRecordingImage(_w: string, _r: string, request: CreateRecordingImageRequest) {
        return {
          image: image(request.imageId),
          upload: {
            uploaded: request.source === "camera",
            url: request.source === "camera" ? null : "https://storage.example.test/put",
            method: "PUT" as const,
            headers: {},
            expiresAt: null,
          },
        };
      },
      async completeRecordingImage(_w: string, _r: string, imageId: string) {
        return image(imageId);
      },
    };
    const fetchImpl = (async (url: string | URL | Request) => {
      puts.push(String(url));
      return new Response(null, { status: 403 });
    }) as typeof fetch;
    const base = {
      client,
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      image: new Blob([new Uint8Array([9])], { type: "image/jpeg" }),
      positionMilliseconds: 0,
      fetchImpl,
    };
    await addRecordingImage({ ...base, source: "camera" });
    expect(puts).toEqual([]);
    await expect(addRecordingImage({ ...base, source: "upload" })).rejects.toThrow("HTTP 403");
    await expect(
      addRecordingImage({ ...base, image: new Blob([], { type: "image/png" }), source: "upload" }),
    ).rejects.toThrow("needs an image");
  });

  test("takes raw bytes with their type and the caller's own hash, keeping a chosen image id", async () => {
    let reserved: CreateRecordingImageRequest | null = null;
    const hashed: number[][] = [];
    const client = {
      async createRecordingImage(_w: string, _r: string, request: CreateRecordingImageRequest) {
        reserved = request;
        return {
          image: image(request.imageId),
          upload: {
            uploaded: true,
            url: null,
            method: "PUT" as const,
            headers: {},
            expiresAt: null,
          },
        };
      },
      async completeRecordingImage(_w: string, _r: string, imageId: string) {
        return image(imageId);
      },
    };
    const base = {
      client,
      workspaceId: WORKSPACE,
      recordingId: RECORDING,
      image: new Uint8Array([4, 5]),
      positionMilliseconds: 1_500.4,
      source: "camera" as const,
    };
    const added = await addRecordingImage({
      ...base,
      mimeType: "image/jpeg",
      imageId: "33333333-3333-4333-8333-333333333333",
      sha256: async (bytes) => {
        hashed.push([...bytes]);
        return "ab".repeat(32);
      },
    });
    expect(added.id).toBe("33333333-3333-4333-8333-333333333333");
    expect(hashed).toEqual([[4, 5]]);
    expect(reserved).toMatchObject({
      imageId: "33333333-3333-4333-8333-333333333333",
      mimeType: "image/jpeg",
      byteLength: 2,
      sha256: "ab".repeat(32),
      positionMilliseconds: 1_500,
    });
    // Bytes say nothing about their type, so it must be given.
    await expect(addRecordingImage(base)).rejects.toThrow("needs the image's type");
  });

  test("confirms again while the server can't read the bytes yet, uploading them once more last", async () => {
    const notStoredYet = () =>
      new OpenGeniApiError(
        409,
        JSON.stringify({
          error: {
            code: "conflict",
            message: "The image's bytes are not stored yet. Upload them again.",
            retryable: true,
            details: { code: "image_not_uploaded" },
          },
        }),
      );
    const run = async (refusals: number, error: () => Error = notStoredYet) => {
      const calls: string[] = [];
      let refused = 0;
      const result = addRecordingImage({
        client: {
          async createRecordingImage(_w, _r, request) {
            return {
              image: { ...image(request.imageId), state: "pending", url: null, urlExpiresAt: null },
              upload: {
                uploaded: false,
                url: "https://storage.example.test/put",
                method: "PUT",
                headers: {},
                expiresAt: "2026-12-08T10:00:00.000Z",
              },
            };
          },
          async completeRecordingImage(_w, _r, imageId) {
            calls.push("complete");
            if (refused < refusals) {
              refused += 1;
              throw error();
            }
            return image(imageId);
          },
        },
        workspaceId: WORKSPACE,
        recordingId: RECORDING,
        image: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
        positionMilliseconds: 0,
        source: "screenshot",
        fetchImpl: (async () => {
          calls.push("put");
          return new Response(null, { status: 200 });
        }) as unknown as typeof fetch,
      });
      return { result, calls };
    };

    const late = await run(1);
    expect((await late.result).state).toBe("uploaded");
    expect(late.calls).toEqual(["put", "complete", "complete"]);

    const lost = await run(2);
    expect((await lost.result).state).toBe("uploaded");
    expect(lost.calls).toEqual(["put", "complete", "complete", "put", "complete"]);

    const gone = await run(3);
    await expect(gone.result).rejects.toThrow("not stored yet");
    expect(gone.calls).toEqual(["put", "complete", "complete", "put", "complete"]);

    // Any other failure is not retried.
    const other = await run(1, () => new OpenGeniApiError(404, '{"error":{"code":"not_found"}}'));
    await expect(other.result).rejects.toThrow();
    expect(other.calls).toEqual(["put", "complete"]);
  });
});
