import {
  type ModelCallUsageInput,
  estimateSerializedValueTokens,
  preemptedResponseCutOffText,
} from "@opengeni/runtime";

export type ModelResponseEventState = {
  responseCount: number;
  contextSignal: { revision: number; totalTokens: number } | null;
  claimedSourceKeys: Set<string>;
  /** Calibration for calls the provider bills without reporting usage. */
  unreportedUsage: UnreportedUsageCalibration;
};

/**
 * What the latest call with provider-reported usage tells about the next
 * one: its input tokens, and their ratio to the local estimate of the same
 * request's context parts.
 */
export type UnreportedUsageCalibration = {
  lastInputTokens: number | null;
  partsScale: number | null;
};

function contextPartsTotal(parts: readonly number[] | null | undefined): number {
  let total = 0;
  for (const part of parts ?? []) {
    if (Number.isSafeInteger(part) && part > 0) total += part;
  }
  return total;
}

/** Learn from a call whose usage the provider reported. */
export function calibrateUnreportedUsage(
  calibration: UnreportedUsageCalibration,
  reportedInputTokens: number | null,
  contextParts: readonly number[] | null | undefined,
): void {
  if (reportedInputTokens === null || reportedInputTokens <= 0) return;
  calibration.lastInputTokens = reportedInputTokens;
  const estimated = contextPartsTotal(contextParts);
  if (estimated > 0) calibration.partsScale = reportedInputTokens / estimated;
}

/**
 * Usage of a call the provider billed but reported none for (an interrupted
 * response): its request's local context estimate, scaled by the latest
 * reported call of the same run, else that call's input; the earlier
 * request's input as cached (each request extends the previous one, whose
 * prefix the provider cached); and the streamed output text. Reasoning
 * the provider never streamed is not counted. Null when nothing is known
 * about the request.
 */
export function estimateUnreportedModelCallUsage(input: {
  calibration: UnreportedUsageCalibration;
  contextParts: readonly number[] | null | undefined;
  outputText: string;
}): ModelCallUsageInput | null {
  const estimated = contextPartsTotal(input.contextParts);
  const { lastInputTokens, partsScale } = input.calibration;
  const inputTokens =
    estimated > 0 ? Math.max(1, Math.round(estimated * (partsScale ?? 1))) : lastInputTokens;
  if (!inputTokens) return null;
  const cachedTokens = Math.min(lastInputTokens ?? 0, inputTokens);
  const outputTokens = input.outputText ? estimateSerializedValueTokens(input.outputText) : 0;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    inputTokensDetails: { cached_tokens: cachedTokens },
  };
}

/**
 * Usage of an interrupted response whose provider had reported part of it
 * (Claude reports a request's input when it starts): that usage plus the
 * streamed output it does not count, on the request that was interrupted.
 */
export function addStreamedOutputEstimate(
  usage: ModelCallUsageInput,
  streamedText: string,
): ModelCallUsageInput {
  const added = streamedText ? estimateSerializedValueTokens(streamedText) : 0;
  if (added === 0) return usage;
  const add = (count: unknown) => (typeof count === "number" ? count : 0) + added;
  const entries = usage.requestUsageEntries;
  const last = entries?.at(-1);
  return {
    ...usage,
    outputTokens: add(usage.outputTokens),
    totalTokens: add(usage.totalTokens),
    ...(entries && last
      ? {
          requestUsageEntries: [
            ...entries.slice(0, -1),
            {
              ...last,
              outputTokens: add(last.outputTokens),
              totalTokens: add(last.totalTokens),
            },
          ],
        }
      : {}),
  };
}

/** Text a preempted response streamed: what it kept and what was cut off. */
export function preemptedResponseStreamedText(event: unknown): string {
  const output = (event as { response?: { output?: unknown } }).response?.output;
  let text = "";
  for (const item of Array.isArray(output) ? output : []) {
    const content = (item as { content?: unknown }).content;
    for (const part of Array.isArray(content) ? content : []) {
      const value = (part as { text?: unknown }).text;
      if (typeof value === "string") text += value;
    }
  }
  return text + preemptedResponseCutOffText(event);
}
