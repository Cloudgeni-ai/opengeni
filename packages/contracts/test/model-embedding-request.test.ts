import { describe, expect, test } from "bun:test";
import {
  CreateOrganizationProviderCustomModelRequest,
  EMBEDDING_INPUT_MAX_CHARACTERS,
  EMBEDDING_INPUTS_MAX,
  ModelEmbeddingRequest,
} from "../src";

const model = "organization-azure-openai/text-embedding-3-large";

describe("ModelEmbeddingRequest", () => {
  test("accepts the OpenAI request shape and keeps its fields", () => {
    const parsed = ModelEmbeddingRequest.parse({
      model,
      input: ["first", "second"],
      dimensions: 512,
      encoding_format: "float",
      tenantLabel: "customer-a",
    });
    expect(parsed).toEqual({
      model,
      input: ["first", "second"],
      dimensions: 512,
      encoding_format: "float",
      tenantLabel: "customer-a",
    });
    expect(ModelEmbeddingRequest.parse({ model, input: "one query" }).input).toBe("one query");
    expect(
      ModelEmbeddingRequest.parse({ model, input: "x", encoding_format: "base64" }).encoding_format,
    ).toBe("base64");
  });

  test("ignores other OpenAI fields instead of forwarding them", () => {
    expect(ModelEmbeddingRequest.parse({ model, input: "x", user: "someone" })).toEqual({
      model,
      input: "x",
    });
  });

  test.each([
    ["no model", { input: "x" }],
    ["empty input", { model, input: "" }],
    ["empty list", { model, input: [] }],
    ["empty entry", { model, input: ["a", ""] }],
    ["token arrays", { model, input: [[1, 2, 3]] }],
    ["zero dimensions", { model, input: "x", dimensions: 0 }],
    ["fractional dimensions", { model, input: "x", dimensions: 1.5 }],
    ["unknown encoding", { model, input: "x", encoding_format: "int8" }],
    ["empty tenant label", { model, input: "x", tenantLabel: "" }],
  ])("refuses %s", (_label, body) => {
    expect(ModelEmbeddingRequest.safeParse(body).success).toBe(false);
  });

  test("caps the number of inputs at the provider limit", () => {
    const inputs = Array.from({ length: EMBEDDING_INPUTS_MAX }, (_, index) => `text ${index}`);
    expect(ModelEmbeddingRequest.safeParse({ model, input: inputs }).success).toBe(true);
    const over = ModelEmbeddingRequest.safeParse({ model, input: [...inputs, "one more"] });
    expect(over.success).toBe(false);
    expect(over.error?.issues[0]?.path).toEqual(["input"]);
  });

  test("caps a request's total characters", () => {
    const half = "a".repeat(EMBEDDING_INPUT_MAX_CHARACTERS / 2);
    expect(ModelEmbeddingRequest.safeParse({ model, input: [half, half] }).success).toBe(true);
    const over = ModelEmbeddingRequest.safeParse({ model, input: [half, half, "a"] });
    expect(over.success).toBe(false);
    expect(over.error?.issues[0]).toMatchObject({ path: ["input"] });
    expect(over.error?.issues[0]?.message).toContain(`${EMBEDDING_INPUT_MAX_CHARACTERS}`);
  });

  test("fits a typical document batch: 64 inputs and 120,000 characters", () => {
    const inputs = Array.from({ length: 64 }, () => "b".repeat(1875));
    expect(ModelEmbeddingRequest.safeParse({ model, input: inputs, dimensions: 512 }).success).toBe(
      true,
    );
  });
});

describe("CreateOrganizationProviderCustomModelRequest kind", () => {
  const base = { operationId: "00000000-0000-4000-8000-000000000001", upstreamModelId: "emb" };
  test("defaults to a chat model and accepts an embedding model", () => {
    expect(CreateOrganizationProviderCustomModelRequest.parse(base).kind).toBeUndefined();
    expect(
      CreateOrganizationProviderCustomModelRequest.parse({ ...base, kind: "embedding" }).kind,
    ).toBe("embedding");
    expect(
      CreateOrganizationProviderCustomModelRequest.safeParse({ ...base, kind: "image" }).success,
    ).toBe(false);
  });
});
