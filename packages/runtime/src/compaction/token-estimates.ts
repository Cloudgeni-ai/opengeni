import { toJsonSafeValue } from "@opengeni/contracts/json-safe";
import { projectNativeImages } from "./image-tokens";
import {
  type CompactionItem,
  isModelGeneratedItem,
  itemsAfterLastModelGeneratedItem,
} from "./items";
import { estimateTextTokens, jsonSerializedTokenEstimate } from "./json-size";

export type ModelInputTokenBreakdown = {
  totalTokens: number;
  textTokens: number;
  imageTokens: number;
  imageCount: number;
  imageFallbackCount: number;
};

/**
 * Codex CLI `estimate_reasoning_length`: opaque encrypted payloads are not
 * model-visible as raw JSON/base64. Visible bytes ≈ `len * 3/4 - 650`.
 */
export function estimateOpaqueEncryptedModelVisibleBytes(encodedLen: number): number {
  const length = Math.max(0, Math.floor(encodedLen));
  return Math.max(0, Math.floor((length * 3) / 4) - 650);
}

/** Codex CLI bytes→tokens for opaque encrypted content (`ceil(bytes / 4)`). */
export function estimateOpaqueEncryptedTokens(encodedLen: number): number {
  const bytes = estimateOpaqueEncryptedModelVisibleBytes(encodedLen);
  return bytes === 0 ? 0 : Math.ceil(bytes / 4);
}

/**
 * Length of opaque encrypted content that must use the Codex encrypted
 * estimator instead of JSON.stringify (compaction blobs and reasoning).
 */
export function opaqueEncryptedContentLength(item: unknown): number | null {
  if (!item || typeof item !== "object") return null;
  const record = item as Record<string, unknown>;
  const type = typeof record.type === "string" ? record.type : "";
  if (
    (type === "compaction" || type === "context_compaction" || type === "reasoning") &&
    typeof record.encrypted_content === "string" &&
    record.encrypted_content.length > 0
  ) {
    return record.encrypted_content.length;
  }
  if (type === "reasoning") {
    const providerData =
      record.providerData && typeof record.providerData === "object"
        ? (record.providerData as Record<string, unknown>)
        : null;
    const nested =
      providerData && typeof providerData.encrypted_content === "string"
        ? providerData.encrypted_content
        : providerData && typeof providerData.encryptedContent === "string"
          ? providerData.encryptedContent
          : null;
    if (nested && nested.length > 0) return nested.length;
  }
  return null;
}

/** Native-image-aware item estimate for pre-call accounting and retained budgets. */
export function estimateItemTokenBreakdown(item: CompactionItem): ModelInputTokenBreakdown {
  const opaqueLen = opaqueEncryptedContentLength(item);
  if (opaqueLen !== null) {
    // Match Codex: Compaction / encrypted reasoning use the opaque byte
    // heuristic only — never JSON-stringify the ciphertext into the budget.
    const textTokens = estimateOpaqueEncryptedTokens(opaqueLen);
    return {
      totalTokens: textTokens,
      textTokens,
      imageTokens: 0,
      imageCount: 0,
      imageFallbackCount: 0,
    };
  }
  const projected = projectNativeImages(item, new WeakSet<object>());
  let text: string;
  try {
    text = JSON.stringify(projected.value);
  } catch {
    text = String(projected.value);
  }
  const textTokens = estimateTextTokens(text);
  return {
    totalTokens: textTokens + projected.imageTokens,
    textTokens,
    imageTokens: projected.imageTokens,
    imageCount: projected.imageCount,
    imageFallbackCount: projected.imageFallbackCount,
  };
}

export function estimateItemTokens(item: CompactionItem): number {
  return estimateItemTokenBreakdown(item).totalTokens;
}

export function estimateTokens(items: readonly CompactionItem[]): number {
  let total = 0;
  for (const item of items) {
    total += estimateItemTokens(item);
  }
  return total;
}

export function estimateTokensBreakdown(
  items: readonly CompactionItem[],
): ModelInputTokenBreakdown {
  const total: ModelInputTokenBreakdown = {
    totalTokens: 0,
    textTokens: 0,
    imageTokens: 0,
    imageCount: 0,
    imageFallbackCount: 0,
  };
  for (const item of items) {
    const estimate = estimateItemTokenBreakdown(item);
    total.totalTokens += estimate.totalTokens;
    total.textTokens += estimate.textTokens;
    total.imageTokens += estimate.imageTokens;
    total.imageCount += estimate.imageCount;
    total.imageFallbackCount += estimate.imageFallbackCount;
  }
  return total;
}

export function estimateSerializedValueTokens(value: unknown): number {
  if (typeof value === "string") {
    return estimateTextTokens(value);
  }
  try {
    return jsonSerializedTokenEstimate(value);
  } catch {
    return estimateTextTokens(materializedJson(value));
  }
}

function materializedJson(value: unknown): string {
  // A token estimate must never fail a turn: a value the native serializer
  // refuses (bigint, cycle, throwing toJSON) is estimated from its converted
  // JSON-safe form instead.
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = JSON.stringify(toJsonSafeValue(value, { copy: true }));
  }
  return serialized ?? "null";
}

export type CompleteModelInputFootprint = {
  input: readonly CompactionItem[];
  instructionsTokens: number;
  toolSchemaTokens: number;
};

export type ProviderContextTokenSignal = {
  /** Monotonic within one sampled run; advances after every model response. */
  revision: number;
  /** Provider total tokens after that response (input + generated output). */
  totalTokens: number;
};

export type PreviousModelRequestAccounting = {
  instructionsTokens: number;
  toolSchemaTokens: number;
};

export type CompleteModelInputEstimate = {
  tokens: number;
  source: "provider_plus_local";
  inputTokens: number;
  inputTextTokens: number;
  inputImageTokens: number;
  inputImageCount: number;
  inputImageFallbackCount: number;
  instructionsTokens: number;
  toolSchemaTokens: number;
  appendedAfterModelTokens: number;
};

/**
 * Match Codex history accounting after one provider response: start from its
 * authoritative TOTAL token count and add only local items placed after the
 * newest model-generated item. System instructions and tool schemas are
 * compared with the exact request footprint that produced the provider count;
 * positive growth is added. Callers must bind both values to the immediately
 * preceding request; there is deliberately no whole-request fallback.
 */
export function estimateCompleteModelInput(input: {
  current: CompleteModelInputFootprint;
  provider: ProviderContextTokenSignal;
  providerRequestFootprint: CompleteModelInputFootprint;
}): CompleteModelInputEstimate {
  const inputEstimate = estimateTokensBreakdown(input.current.input);
  const inputTokens = inputEstimate.totalTokens;
  const instructionsTokens = input.current.instructionsTokens;
  const toolSchemaTokens = input.current.toolSchemaTokens;
  const appended = itemsAfterLastModelGeneratedItem(input.current.input);
  const appendedAfterModelTokens = estimateTokens(appended);
  const instructionGrowth = Math.max(
    0,
    instructionsTokens - input.providerRequestFootprint.instructionsTokens,
  );
  const toolSchemaGrowth = Math.max(
    0,
    toolSchemaTokens - input.providerRequestFootprint.toolSchemaTokens,
  );
  return {
    tokens:
      input.provider.totalTokens + appendedAfterModelTokens + instructionGrowth + toolSchemaGrowth,
    source: "provider_plus_local",
    inputTokens,
    inputTextTokens: inputEstimate.textTokens,
    inputImageTokens: inputEstimate.imageTokens,
    inputImageCount: inputEstimate.imageCount,
    inputImageFallbackCount: inputEstimate.imageFallbackCount,
    instructionsTokens,
    toolSchemaTokens,
    appendedAfterModelTokens,
  };
}

/**
 * Hot-path compaction decision. The provider already counted the preceding
 * complete request, so only the suffix added after its newest model item plus
 * positive instructions/tool growth can change the next decision. Unlike the
 * diagnostic estimator above, this never scans or serializes the full history
 * and never retains the preceding input graph.
 */
export function estimateCompleteModelInputTokens(input: {
  currentInput: readonly CompactionItem[];
  currentInstructionsTokens: number;
  currentToolSchemaTokens: number;
  provider: ProviderContextTokenSignal;
  previousRequest: PreviousModelRequestAccounting;
}): number | null {
  let lastModelGeneratedIndex = -1;
  for (let index = input.currentInput.length - 1; index >= 0; index -= 1) {
    if (isModelGeneratedItem(input.currentInput[index])) {
      lastModelGeneratedIndex = index;
      break;
    }
  }
  if (lastModelGeneratedIndex === -1) return null;
  const appendedAfterModelTokens = estimateTokens(
    input.currentInput.slice(lastModelGeneratedIndex + 1),
  );
  const instructionGrowth = Math.max(
    0,
    input.currentInstructionsTokens - input.previousRequest.instructionsTokens,
  );
  const toolSchemaGrowth = Math.max(
    0,
    input.currentToolSchemaTokens - input.previousRequest.toolSchemaTokens,
  );
  return (
    input.provider.totalTokens + appendedAfterModelTokens + instructionGrowth + toolSchemaGrowth
  );
}
