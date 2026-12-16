import { describe, expect, test } from "bun:test";
import {
  executeImageGenerationOperation,
  ImageGenerationOutcomeUnknownError,
  ImageGenerationRetentionFailedError,
  imageGenerationOperationIdentity,
  imageProviderBindingHash,
  type ExecuteImageGenerationOperationInput,
  type ImageGenerationOperationPorts,
} from "../src/activities/image-generation-operation";
import { executeCodexImageGeneration } from "../src/activities/codex-image-generation";
import { isAuxiliaryProviderDispatch } from "../src/activities/auxiliary-provider-dispatch";
import { CodexIncludedUsageExhaustedError } from "../src/activities/agent-turn/codex-credit-policy";
import type { GeneratedImageReceipt } from "../src/activities/generated-images";
import { ImageGenerationCreditError } from "@opengeni/db";

const base = {
  workspaceId: "11111111-1111-4111-8111-111111111111",
  sessionId: "22222222-2222-4222-8222-222222222222",
  turnId: "33333333-3333-4333-8333-333333333333",
  toolCallId: "call_generate_1",
  providerId: "vercel-ai-gateway",
  providerBindingHash: "a".repeat(64),
  modelId: "openai/gpt-image-2",
  prompt: "A clean architectural sketch",
};

const receipt = {
  type: "generated_image",
  artifact: {
    available: true,
    artifactId: "55555555-5555-4555-8555-555555555555",
    kind: "generated_image",
    contentType: "image/png",
    originalBytes: 1,
    sha256: "c".repeat(64),
    retainedAt: "2026-08-08T00:00:00.000Z",
    dimensions: { width: 1, height: 1 },
    retention: { policy: "workspace_file", expiresAt: null },
    retrieval: {
      method: "GET",
      path: "/v1/workspaces/11111111-1111-4111-8111-111111111111/artifacts/55555555-5555-4555-8555-555555555555/content",
      acceptRanges: "bytes",
      maxRangeBytes: 1024 * 1024,
    },
  },
  sandboxPath:
    "/workspace/generated-images/generated-image-55555555-5555-4555-8555-555555555555.png",
} satisfies GeneratedImageReceipt;

function executionInput(generateCalls: { count: number }): ExecuteImageGenerationOperationInput {
  return {
    ...base,
    attemptId: "44444444-4444-4444-8444-444444444444",
    accountId: "66666666-6666-4666-8666-666666666666",
    db: {} as ExecuteImageGenerationOperationInput["db"],
    objectStorage: null,
    generate: async () => {
      generateCalls.count += 1;
      return {
        toolCallId: base.toolCallId,
        providerItemId: null,
        bytes: Uint8Array.of(1),
        declaredMediaType: "image/png",
      };
    },
  };
}

function operationPorts(
  overrides: Partial<ImageGenerationOperationPorts> = {},
): ImageGenerationOperationPorts {
  return {
    prepare: async () => ({
      operation: { status: "prepared" } as never,
      created: true,
    }),
    begin: async () => ({
      operation: { status: "provider_started" } as never,
      started: true,
    }),
    resetBeforeProviderDispatch: async () => ({ status: "prepared" }) as never,
    retain: async () => ({ receipt, artifact: {} as never }),
    complete: async () => ({ status: "completed" }) as never,
    markOutcomeUnknown: async () => ({ status: "outcome_unknown" }) as never,
    markRetentionFailed: async () => ({ status: "retention_failed" }) as never,
    recover: async () => null,
    ...overrides,
  };
}

describe("image generation operation identity", () => {
  test("is deterministic at the durable turn/tool boundary", () => {
    expect(imageGenerationOperationIdentity(base)).toEqual(imageGenerationOperationIdentity(base));
    expect(imageGenerationOperationIdentity(base)).toMatchObject({
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      operationKey: expect.stringMatching(/^[0-9a-f]{64}$/),
      requestDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      artifactId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  });

  test("separates execution identity from request integrity", () => {
    const original = imageGenerationOperationIdentity(base);
    const changedPrompt = imageGenerationOperationIdentity({
      ...base,
      prompt: "Different prompt",
    });
    expect(changedPrompt.operationKey).toBe(original.operationKey);
    expect(changedPrompt.operationId).toBe(original.operationId);
    expect(changedPrompt.artifactId).toBe(original.artifactId);
    expect(changedPrompt.requestDigest).not.toBe(original.requestDigest);

    const withReferences = imageGenerationOperationIdentity({
      ...base,
      referenceDigests: [
        { mediaType: "image/png", sha256: "a".repeat(64) },
        { mediaType: "image/jpeg", sha256: "b".repeat(64) },
      ],
    });
    const reversedReferences = imageGenerationOperationIdentity({
      ...base,
      referenceDigests: [
        { mediaType: "image/jpeg", sha256: "b".repeat(64) },
        { mediaType: "image/png", sha256: "a".repeat(64) },
      ],
    });
    expect(withReferences.operationKey).toBe(original.operationKey);
    expect(withReferences.requestDigest).not.toBe(original.requestDigest);
    expect(reversedReferences.requestDigest).not.toBe(withReferences.requestDigest);

    const changedCall = imageGenerationOperationIdentity({
      ...base,
      toolCallId: "call_generate_2",
    });
    expect(changedCall.operationKey).not.toBe(original.operationKey);
    expect(changedCall.artifactId).not.toBe(original.artifactId);
  });

  test("never exposes raw credential material in provider binding identity", () => {
    const secret = "sensitive-workspace-key";
    const binding = imageProviderBindingHash("vercel-ai-gateway", secret);
    expect(binding).toMatch(/^[0-9a-f]{64}$/);
    expect(binding).not.toContain(secret);
    expect(() => imageProviderBindingHash("", secret)).toThrow("empty");
  });
});

describe("image generation paid-operation fence", () => {
  test("runs the provider once only after durable admission, then retains before completion", async () => {
    const calls: string[] = [];
    const generateCalls = { count: 0 };
    const input = executionInput(generateCalls);
    const result = await executeImageGenerationOperation(
      {
        ...input,
        generate: async () => {
          calls.push("provider");
          return await input.generate();
        },
      },
      operationPorts({
        prepare: async () => {
          calls.push("prepare");
          return { operation: { status: "prepared" } as never, created: true };
        },
        begin: async () => {
          calls.push("begin");
          return {
            operation: { status: "provider_started" } as never,
            started: true,
          };
        },
        retain: async () => {
          calls.push("retain");
          return { receipt, artifact: {} as never };
        },
        complete: async () => {
          calls.push("complete");
          return { status: "completed" } as never;
        },
      }),
    );
    expect(result).toEqual(receipt);
    expect(generateCalls.count).toBe(1);
    expect(calls).toEqual(["prepare", "begin", "provider", "retain", "complete"]);
  });

  test("completion carries the image route's processing residency to its usage event", async () => {
    const completed: unknown[] = [];
    const processingResidency = {
      geography: "global" as const,
      deploymentType: "gateway" as const,
      regions: [],
    };
    await executeImageGenerationOperation(
      { ...executionInput({ count: 0 }), processingResidency },
      operationPorts({
        complete: async (_db, completeInput) => {
          completed.push(completeInput);
          return { status: "completed" } as never;
        },
      }),
    );
    expect(completed).toEqual([expect.objectContaining({ processingResidency })]);
  });

  test("Codex images record the subscription's code-owned region", async () => {
    const completed: unknown[] = [];
    await executeCodexImageGeneration(
      {
        ...executionInput({ count: 0 }),
        credentialId: "credential",
        codexContext: { clientVersion: "test", getToken: async () => "token" } as never,
        generateImage: async () => ({ bytes: Uint8Array.of(1), declaredMediaType: "image/png" }),
      },
      operationPorts({
        complete: async (_db, completeInput) => {
          completed.push(completeInput);
          return { status: "completed" } as never;
        },
      }),
    );
    expect(completed).toEqual([
      expect.objectContaining({
        processingResidency: { geography: "us", deploymentType: "subscription", regions: [] },
      }),
    ]);
  });

  test("freezes a credit price on the operation and never dispatches a refused image", async () => {
    const generateCalls = { count: 0 };
    const prepared: unknown[] = [];
    const refusal = new ImageGenerationCreditError();
    const marks: string[] = [];
    await expect(
      executeImageGenerationOperation(
        {
          ...executionInput(generateCalls),
          pricedCostMicros: 250_000,
          creditUsageModelId: "gpt-6-sol",
        },
        operationPorts({
          prepare: async (_db, value) => {
            prepared.push(value);
            return { operation: { status: "prepared" } as never, created: true };
          },
          begin: async () => {
            throw refusal;
          },
          markOutcomeUnknown: async () => {
            marks.push("outcome_unknown");
            return { status: "outcome_unknown" } as never;
          },
          markRetentionFailed: async () => {
            marks.push("retention_failed");
            return { status: "retention_failed" } as never;
          },
        }),
      ),
    ).rejects.toBe(refusal);
    expect(prepared).toEqual([
      expect.objectContaining({ pricedCostMicros: 250_000, creditUsageModelId: "gpt-6-sol" }),
    ]);
    expect(generateCalls.count).toBe(0);
    expect(marks).toEqual([]);
  });

  test("retention completes the operation as the image turns ready", async () => {
    const retained: Array<Record<string, unknown>> = [];
    const input = { ...executionInput({ count: 0 }), pricedCostMicros: 250_000 };
    await executeImageGenerationOperation(
      input,
      operationPorts({
        retain: async (value) => {
          retained.push(value);
          return { receipt, artifact: {} as never };
        },
      }),
    );
    const identity = imageGenerationOperationIdentity(input);
    expect(retained[0]).toMatchObject({
      operation: { operationId: identity.operationId, operationKey: identity.operationKey },
    });
  });

  test("lets a retry switch image models only for the same request, and dispatches its own model", async () => {
    const input = executionInput({ count: 0 });
    let digestForModel: ((modelId: string) => string) | undefined;
    const begun: Array<Record<string, unknown>> = [];
    await executeImageGenerationOperation(
      input,
      operationPorts({
        prepare: async (_db, _value, options) => {
          digestForModel = options?.requestDigestForModel;
          return { operation: { status: "prepared" } as never, created: true };
        },
        begin: async (_db, value) => {
          begun.push(value);
          return { operation: { status: "provider_started" } as never, started: true };
        },
      }),
    );
    const otherModel = "openai/gpt-image-2.6-sunburst";
    expect(digestForModel?.(otherModel)).toBe(
      imageGenerationOperationIdentity({ ...base, modelId: otherModel }).requestDigest,
    );
    expect(digestForModel?.(otherModel)).not.toBe(
      imageGenerationOperationIdentity({ ...base, modelId: otherModel, prompt: "Another prompt" })
        .requestDigest,
    );
    expect(begun).toEqual([expect.objectContaining({ modelId: base.modelId })]);
  });

  test("leaves an unpriced operation without a credit price", async () => {
    const prepared: Array<Record<string, unknown>> = [];
    await executeImageGenerationOperation(
      executionInput({ count: 0 }),
      operationPorts({
        prepare: async (_db, value) => {
          prepared.push(value);
          return { operation: { status: "prepared" } as never, created: true };
        },
      }),
    );
    expect(prepared[0]).not.toHaveProperty("pricedCostMicros");
    expect(prepared[0]).not.toHaveProperty("creditUsageModelId");
  });

  test("recovers a completed artifact without invoking the provider", async () => {
    const generateCalls = { count: 0 };
    let recoveries = 0;
    expect(
      await executeImageGenerationOperation(
        executionInput(generateCalls),
        operationPorts({
          prepare: async () => ({
            operation: { status: "provider_started" } as never,
            created: false,
          }),
          recover: async () => {
            recoveries += 1;
            return receipt;
          },
        }),
      ),
    ).toEqual(receipt);
    expect(generateCalls.count).toBe(0);
    expect(recoveries).toBe(1);
  });

  test("never replays a started operation whose outcome cannot be recovered", async () => {
    const generateCalls = { count: 0 };
    await expect(
      executeImageGenerationOperation(
        executionInput(generateCalls),
        operationPorts({
          prepare: async () => ({
            operation: { status: "outcome_unknown" } as never,
            created: false,
          }),
        }),
      ),
    ).rejects.toBeInstanceOf(ImageGenerationOutcomeUnknownError);
    expect(generateCalls.count).toBe(0);
  });

  test("fences an ambiguous provider failure without entering retention", async () => {
    const generateCalls = { count: 0 };
    let ambiguousFences = 0;
    let retentionFences = 0;
    await expect(
      executeImageGenerationOperation(
        {
          ...executionInput(generateCalls),
          generate: async () => {
            generateCalls.count += 1;
            throw new Error("provider failed ambiguously");
          },
        },
        operationPorts({
          markOutcomeUnknown: async () => {
            ambiguousFences += 1;
            return { status: "outcome_unknown" } as never;
          },
          markRetentionFailed: async () => {
            retentionFences += 1;
            return { status: "retention_failed" } as never;
          },
        }),
      ),
    ).rejects.toThrow("provider failed ambiguously");
    expect(generateCalls.count).toBe(1);
    expect(ambiguousFences).toBe(1);
    expect(retentionFences).toBe(0);
  });

  test("returns a rejected pre-dispatch lease to retryable prepared state", async () => {
    const generateCalls = { count: 0 };
    const fenceError = new Error("Codex credential lease is not usable for provider dispatch");
    let operationStatus: "prepared" | "provider_started" = "prepared";
    let rejectBeforeDispatch = true;
    let resetCalls = 0;
    const input = executionInput(generateCalls);
    const providerGenerate = input.generate;
    const ports = operationPorts({
      prepare: async () => ({
        operation: { status: operationStatus } as never,
        created: false,
      }),
      begin: async () => {
        operationStatus = "provider_started";
        return { operation: { status: operationStatus } as never, started: true };
      },
      resetBeforeProviderDispatch: async () => {
        resetCalls += 1;
        operationStatus = "prepared";
        return { status: operationStatus } as never;
      },
    });
    const retryableInput: ExecuteImageGenerationOperationInput = {
      ...input,
      generate: async () => {
        if (rejectBeforeDispatch) {
          rejectBeforeDispatch = false;
          throw fenceError;
        }
        return await providerGenerate();
      },
      isProviderDispatchRejected: (error) => error === fenceError,
    };

    await expect(executeImageGenerationOperation(retryableInput, ports)).rejects.toBe(fenceError);
    expect(generateCalls.count).toBe(0);
    expect(resetCalls).toBe(1);
    expect(operationStatus).toBe("prepared");

    await expect(executeImageGenerationOperation(retryableInput, ports)).resolves.toEqual(receipt);
    expect(generateCalls.count).toBe(1);
  });

  test("rebinds a stable operation from a rejected credential to the failover credential", async () => {
    const generateCalls = { count: 0 };
    const bindingA = "a".repeat(64);
    const bindingB = "b".repeat(64);
    const states = new Map<
      string,
      { providerBindingHash: string; expectedArtifactId: string; status: string }
    >();
    const inputA = executionInput(generateCalls);
    const operationA = imageGenerationOperationIdentity({
      ...base,
      providerBindingHash: bindingA,
    });
    const operationB = imageGenerationOperationIdentity({
      ...base,
      providerBindingHash: bindingB,
    });
    states.set(operationA.operationKey, {
      providerBindingHash: bindingA,
      expectedArtifactId: operationA.artifactId,
      status: "prepared",
    });
    let providerCalls = 0;
    const ports = operationPorts({
      prepare: async (_db, preparedInput) => {
        const existing = states.get(preparedInput.operationKey);
        if (!existing) {
          states.set(preparedInput.operationKey, {
            providerBindingHash: preparedInput.providerBindingHash,
            expectedArtifactId: preparedInput.expectedArtifactId,
            status: "prepared",
          });
          return { operation: { status: "prepared" } as never, created: true };
        }
        if (existing.status === "prepared") {
          existing.providerBindingHash = preparedInput.providerBindingHash;
          existing.expectedArtifactId = preparedInput.expectedArtifactId;
        }
        return { operation: { status: existing.status } as never, created: false };
      },
      begin: async (_db, begunInput) => {
        const existing = states.get(begunInput.operationKey)!;
        expect(existing.providerBindingHash).toBe(begunInput.providerBindingHash);
        expect(existing.expectedArtifactId).toBe(begunInput.expectedArtifactId);
        existing.status = "provider_started";
        return { operation: { status: existing.status } as never, started: true };
      },
      resetBeforeProviderDispatch: async (_db, resetInput) => {
        const existing = states.get(resetInput.operationKey)!;
        existing.status = "prepared";
        return { status: existing.status } as never;
      },
      complete: async (_db, completeInput) => {
        const existing = states.get(completeInput.operationKey)!;
        existing.status = "completed";
        return { status: existing.status } as never;
      },
    });

    const firstAttempt: ExecuteImageGenerationOperationInput = {
      ...inputA,
      providerBindingHash: bindingA,
      generate: async () => {
        providerCalls += 1;
        throw new Error("lease rejected before dispatch");
      },
      isProviderDispatchRejected: () => true,
    };
    await expect(executeImageGenerationOperation(firstAttempt, ports)).rejects.toThrow(
      "lease rejected before dispatch",
    );
    expect(providerCalls).toBe(1);

    const secondAttempt: ExecuteImageGenerationOperationInput = {
      ...inputA,
      providerBindingHash: bindingB,
      generate: async () => {
        providerCalls += 1;
        return {
          toolCallId: base.toolCallId,
          providerItemId: null,
          bytes: Uint8Array.of(1),
          declaredMediaType: "image/png",
        };
      },
    };
    await expect(executeImageGenerationOperation(secondAttempt, ports)).resolves.toEqual(receipt);
    expect(providerCalls).toBe(2);
    expect(operationB.operationKey).toBe(operationA.operationKey);
    expect(operationB.artifactId).not.toBe(operationA.artifactId);
    expect(states.get(operationA.operationKey)).toMatchObject({
      providerBindingHash: bindingB,
      expectedArtifactId: operationB.artifactId,
      status: "completed",
    });
  });

  test("records a known provider success separately when durable retention fails", async () => {
    const generateCalls = { count: 0 };
    let ambiguousFences = 0;
    let retentionFences = 0;
    await expect(
      executeImageGenerationOperation(
        executionInput(generateCalls),
        operationPorts({
          retain: async () => {
            throw new Error("retention failed");
          },
          markOutcomeUnknown: async () => {
            ambiguousFences += 1;
            return { status: "outcome_unknown" } as never;
          },
          markRetentionFailed: async () => {
            retentionFences += 1;
            return { status: "retention_failed" } as never;
          },
        }),
      ),
    ).rejects.toBeInstanceOf(ImageGenerationRetentionFailedError);
    expect(generateCalls.count).toBe(1);
    expect(ambiguousFences).toBe(0);
    expect(retentionFences).toBe(1);
  });

  test("never replays a known-success operation whose output could not be recovered", async () => {
    const generateCalls = { count: 0 };
    await expect(
      executeImageGenerationOperation(
        executionInput(generateCalls),
        operationPorts({
          prepare: async () => ({
            operation: { status: "retention_failed" } as never,
            created: false,
          }),
        }),
      ),
    ).rejects.toBeInstanceOf(ImageGenerationRetentionFailedError);
    expect(generateCalls.count).toBe(0);
  });
});

test("a Codex credit-policy refusal before image dispatch leaves the operation retryable", async () => {
  for (const failure of [new CodexIncludedUsageExhaustedError(60)]) {
    let resets = 0;
    let unknown = 0;
    const baseInput = executionInput({ count: 0 });
    await expect(
      executeCodexImageGeneration(
        {
          ...baseInput,
          credentialId: "77777777-7777-4777-8777-777777777777",
          codexContext: {
            clientVersion: "test",
            getToken: async () => {
              throw failure;
            },
            refresh: async () => {
              throw failure;
            },
          },
          generateImage: async ({ context }) => {
            await context.getToken();
            throw new Error("unreachable");
          },
        },
        operationPorts({
          resetBeforeProviderDispatch: async () => {
            resets++;
            return { status: "prepared" } as never;
          },
          markOutcomeUnknown: async () => {
            unknown++;
            return { status: "outcome_unknown" } as never;
          },
        }),
      ),
    ).rejects.toBe(failure);
    expect(resets).toBe(1);
    expect(unknown).toBe(0);
  }
});

test("an image request runs the turn's dispatch checks as an auxiliary dispatch", async () => {
  // The turn's checks also feed the main stream's call timing; an image is a
  // separate provider call and must not open the next main call's timing.
  const observed: boolean[] = [];
  const failure = new Error("stop after dispatch checks");
  const baseInput = executionInput({ count: 0 });
  await expect(
    executeCodexImageGeneration(
      {
        ...baseInput,
        credentialId: "77777777-7777-4777-8777-777777777777",
        codexContext: {
          clientVersion: "test",
          getToken: async () => ({
            accessToken: "token",
            chatgptAccountId: null,
            isFedramp: false,
          }),
          refresh: async () => {
            throw new Error("no refresh expected");
          },
          beforeProviderDispatch: async () => {
            observed.push(isAuxiliaryProviderDispatch());
            throw failure;
          },
        },
        generateImage: async ({ context }) => {
          await context.beforeProviderDispatch?.({ requestId: "image", transportAttempt: 1 });
          throw new Error("unreachable");
        },
      },
      operationPorts({
        resetBeforeProviderDispatch: async () => ({ status: "prepared" }) as never,
      }),
    ),
  ).rejects.toBe(failure);
  expect(observed).toEqual([true]);
  expect(isAuxiliaryProviderDispatch()).toBe(false);
});
