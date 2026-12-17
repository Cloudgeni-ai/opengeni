import { expect, test } from "bun:test";
import {
  COMPUTE_CONTROL_RESPONSE_MAX_BYTES,
  ComputeControlClient,
  ComputeControlError,
} from "../src/sandbox/compute/control";

/** A sandbox list streamed in 64 KiB chunks without a declared length, as a
 * chunked answer arrives. Counts the chunks the client pulled. */
function streamedList(totalBytes: number, declareLength = false) {
  const row = JSON.stringify({ id: "sbx", image: "i", config: {}, metadata: {}, host: null });
  const rows = Math.max(1, Math.floor(totalBytes / (row.length + 1)));
  const body = new TextEncoder().encode(`[${Array.from({ length: rows }, () => row).join(",")}]`);
  const state = { pulled: 0, requests: 0, bytes: body.byteLength, rows };
  const fetchImpl = (async () => {
    state.requests += 1;
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= body.byteLength) return controller.close();
        state.pulled += 1;
        controller.enqueue(body.subarray(offset, offset + 64 * 1024));
        offset += 64 * 1024;
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "application/json",
        ...(declareLength ? { "content-length": String(body.byteLength) } : {}),
      },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, state };
}

test("cold placement gets its own deadline without extending reads or explicit wake bounds", async () => {
  const client = new ComputeControlClient({
    baseUrl: "http://control.test",
    apiKey: "test",
    maxAttempts: 1,
    requestTimeoutMs: 5,
    placementTimeoutMs: 1000,
    fetch: (async (_url, init) => {
      await Bun.sleep(30);
      init?.signal?.throwIfAborted();
      return Response.json({ host: "host-1", generation: 1, waited_us: 0 });
    }) as typeof fetch,
  });
  expect((await client.wake("box")).host).toBe("host-1");
  await expect(client.wake("box", { timeoutMs: 5 })).rejects.toThrow();
  await expect(client.get("box")).rejects.toThrow();
});

test("the compute control answer bound is a few times today's largest sandbox list", () => {
  expect(COMPUTE_CONTROL_RESPONSE_MAX_BYTES).toBe(64 * 1024 * 1024);
});

test("a sandbox list within the bound is read whole", async () => {
  const { fetchImpl, state } = streamedList(512 * 1024);
  const client = new ComputeControlClient({
    baseUrl: "http://control.test",
    apiKey: "k",
    fetch: fetchImpl,
    responseMaxBytes: 1024 * 1024,
  });
  expect(await client.list()).toHaveLength(state.rows);
});

test("a sandbox list larger than the bound fails clearly, stops reading, and is not retried", async () => {
  const { fetchImpl, state } = streamedList(8 * 1024 * 1024);
  const client = new ComputeControlClient({
    baseUrl: "http://control.test",
    apiKey: "k",
    fetch: fetchImpl,
    sleep: async () => {},
    responseMaxBytes: 1024 * 1024,
  });
  const error = await client.list().catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ComputeControlError);
  expect(error).toMatchObject({ kind: "response_too_large", retryable: false });
  expect((error as Error).message).toContain("GET /v1/sandboxes answered more than 1048576 bytes");
  expect(state.requests).toBe(1);
  // Reading stopped at the bound, not at the end of the 8 MiB body.
  expect(state.pulled).toBeLessThanOrEqual((1024 * 1024) / (64 * 1024) + 2);
});

test("a declared length over the bound fails before the body is read", async () => {
  const { fetchImpl, state } = streamedList(8 * 1024 * 1024, true);
  const client = new ComputeControlClient({
    baseUrl: "http://control.test",
    apiKey: "k",
    fetch: fetchImpl,
    responseMaxBytes: 1024 * 1024,
  });
  await expect(client.list()).rejects.toMatchObject({ kind: "response_too_large" });
  expect(state.pulled).toBeLessThanOrEqual(1);
});

test("a failed answer reads only a small error body", async () => {
  let pulled = 0;
  const fetchImpl = (async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 256) return controller.close();
        controller.enqueue(new Uint8Array(64 * 1024).fill(120));
      },
    });
    return new Response(stream, { status: 400 });
  }) as unknown as typeof fetch;
  const client = new ComputeControlClient({
    baseUrl: "http://control.test",
    apiKey: "k",
    fetch: fetchImpl,
    sleep: async () => {},
  });
  const error = await client.list().catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ComputeControlError);
  expect((error as Error).message).toBe("compute control service GET /v1/sandboxes: HTTP 400");
  // Stopped after 64 KiB, not at the end of the 16 MiB body.
  expect(pulled).toBeLessThanOrEqual(3);
});
