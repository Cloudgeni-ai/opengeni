import { expect, test } from "bun:test";
import {
  OpenAIEmbeddingProvider,
  withEmbeddingUsageSink,
  type EmbeddingRequestUsage,
} from "../src/index";

// Every provider embeddings request is billed, so the caller that knows who
// the work is for must hear about each one, with what the provider reported.
// The client asks for base64 vectors and decodes them.
const VECTOR = Buffer.from(new Float32Array([1, 0, 0]).buffer).toString("base64");
function provider(usage: (inputs: number) => unknown) {
  const requests: string[][] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { input: string[] };
      requests.push(body.input);
      return Response.json({
        object: "list",
        data: body.input.map((_text, index) => ({
          object: "embedding",
          index,
          embedding: VECTOR,
        })),
        model: "embedding-deployment",
        usage: usage(body.input.length),
      });
    },
  });
  const embedder = new OpenAIEmbeddingProvider({
    apiKey: "test-key",
    baseURL: `http://127.0.0.1:${server.port}/openai/v1`,
    model: "embedding-deployment",
    dimensions: 3,
  });
  return { embedder, requests, server };
}

test("each provider request is reported once, with its reported tokens", async () => {
  const { embedder, requests, server } = provider((inputs) => ({
    prompt_tokens: inputs * 7,
    total_tokens: inputs * 7,
  }));
  try {
    const seen: EmbeddingRequestUsage[] = [];
    const texts = Array.from({ length: 65 }, (_value, index) => `text ${index}`);
    const vectors = await withEmbeddingUsageSink(
      (usage) => seen.push(usage),
      () => embedder.embedMany(texts),
    );
    expect(vectors).toHaveLength(65);
    // Split into requests of at most 64: two billed requests, two reports.
    expect(requests.map((batch) => batch.length)).toEqual([64, 1]);
    expect(seen).toEqual([
      {
        model: "embedding-deployment",
        endpoint: embedder.endpoint,
        inputs: 64,
        inputTokens: 448,
        totalTokens: 448,
      },
      {
        model: "embedding-deployment",
        endpoint: embedder.endpoint,
        inputs: 1,
        inputTokens: 7,
        totalTokens: 7,
      },
    ]);
    // A query is a request too.
    await withEmbeddingUsageSink(
      (usage) => seen.push(usage),
      () => embedder.embedQuery("query"),
    );
    expect(seen).toHaveLength(3);
    // Outside a sink nothing is reported, and nothing fails.
    await embedder.embedQuery("unrecorded");
    expect(seen).toHaveLength(3);
  } finally {
    server.stop(true);
  }
});

test("a response without a usage report is still reported, with unknown tokens", async () => {
  const { embedder, server } = provider(() => undefined);
  try {
    const seen: EmbeddingRequestUsage[] = [];
    await withEmbeddingUsageSink(
      (usage) => seen.push(usage),
      () => embedder.embedMany(["hello"]),
    );
    expect(seen).toMatchObject([{ inputs: 1, inputTokens: null, totalTokens: null }]);
  } finally {
    server.stop(true);
  }
});

test("a sink that throws never fails the embedding", async () => {
  const { embedder, server } = provider(() => ({ prompt_tokens: 1, total_tokens: 1 }));
  try {
    const vectors = await withEmbeddingUsageSink(
      () => {
        throw new Error("sink failed");
      },
      () => embedder.embedMany(["hello"]),
    );
    expect(vectors).toEqual([[1, 0, 0]]);
  } finally {
    server.stop(true);
  }
});
