import { errorMessage } from "@opengeni/contracts/values";
import { z } from "zod";
import { creditBillingActive } from "../billing/credits";
import type { Settings } from "../settings/schema";

/**
 * Opengeni credit price for one deployment-funded transcription provider.
 * Rates are upstream list prices in integer USD micros; `marginBps` (500 =
 * +5%) is added on top, exactly like model pricing. `microsPerMinute` prices
 * provider-reported audio duration (Whisper, `usage.type: "duration"`) and is
 * a server-measured WAV duration when provider usage is absent. Token
 * rates price `usage.type: "tokens"` (gpt-4o-transcribe family); `input`
 * covers text input tokens and, unless `audioInput` is set, audio tokens.
 */
export type VoiceInputPricing = {
  microsPerMinute: number;
  inputMicrosPerMillionTokens?: number | undefined;
  audioInputMicrosPerMillionTokens?: number | undefined;
  outputMicrosPerMillionTokens?: number | undefined;
  marginBps?: number | undefined;
};

const VoiceInputPricingSchema = z
  .object({
    microsPerMinute: z.number().int().positive().max(100_000_000),
    inputMicrosPerMillionTokens: z.number().int().nonnegative().max(1_000_000_000).optional(),
    audioInputMicrosPerMillionTokens: z.number().int().nonnegative().max(1_000_000_000).optional(),
    outputMicrosPerMillionTokens: z.number().int().nonnegative().max(1_000_000_000).optional(),
    marginBps: z.number().int().min(0).max(100_000).optional(),
  })
  .strict()
  .superRefine((pricing, ctx) => {
    const input = pricing.inputMicrosPerMillionTokens !== undefined;
    const output = pricing.outputMicrosPerMillionTokens !== undefined;
    if (input !== output) {
      ctx.addIssue({
        code: "custom",
        message: "inputMicrosPerMillionTokens and outputMicrosPerMillionTokens are set together",
      });
    }
    if (pricing.audioInputMicrosPerMillionTokens !== undefined && !input) {
      ctx.addIssue({
        code: "custom",
        message: "audioInputMicrosPerMillionTokens requires the token input/output rates",
      });
    }
  });

/**
 * Built-in list prices (OpenAI API pricing, "Transcription models" table)
 * plus the default 5% Opengeni margin used for model pricing. Azure Global
 * Standard deployments use the same list prices; set the provider
 * PRICING_JSON when a deployment's contracted or regional price differs.
 */
export const defaultVoiceInputPricing: Readonly<Record<string, VoiceInputPricing>> = {
  // Audio tokens are listed separately from text tokens on the model pages;
  // set explicitly so the audio rate never silently follows a text-rate edit.
  "gpt-4o-transcribe": {
    microsPerMinute: 6_000,
    inputMicrosPerMillionTokens: 2_500_000,
    audioInputMicrosPerMillionTokens: 2_500_000,
    outputMicrosPerMillionTokens: 10_000_000,
    marginBps: 500,
  },
  "gpt-4o-transcribe-diarize": {
    microsPerMinute: 6_000,
    inputMicrosPerMillionTokens: 2_500_000,
    audioInputMicrosPerMillionTokens: 2_500_000,
    outputMicrosPerMillionTokens: 10_000_000,
    marginBps: 500,
  },
  "gpt-4o-mini-transcribe": {
    microsPerMinute: 3_000,
    inputMicrosPerMillionTokens: 1_250_000,
    audioInputMicrosPerMillionTokens: 1_250_000,
    outputMicrosPerMillionTokens: 5_000_000,
    marginBps: 500,
  },
  "gpt-transcribe": { microsPerMinute: 4_500, marginBps: 500 },
  whisper: { microsPerMinute: 6_000, marginBps: 500 },
  "whisper-1": { microsPerMinute: 6_000, marginBps: 500 },
};

/** Lowercased model with a dated snapshot suffix (`-2025-03-20`) removed. */
export function canonicalVoiceInputModel(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/-\d{4}-\d{2}-\d{2}$/, "");
}

/** Whisper reports its billed audio duration only in `verbose_json`. */
export function voiceInputModelReportsDurationOnly(model: string): boolean {
  return canonicalVoiceInputModel(model).startsWith("whisper");
}

/** Parse one provider pricing JSON. Throws a configuration error when malformed. */
export function parseVoiceInputPricingJson(
  raw: string | undefined,
  env = "voice-input pricing JSON",
): VoiceInputPricing | null {
  if (raw === undefined || raw.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${env} must be valid JSON`);
  }
  const result = VoiceInputPricingSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `${env} is invalid: ${result.error.issues.map((issue) => issue.message).join("; ")}`,
    );
  }
  return result.data;
}

/** Explicit provider pricing JSON wins; otherwise the built-in list price for the model. */
export function resolveVoiceInputPricing(
  raw: string | undefined,
  model: string,
): VoiceInputPricing | null {
  return (
    parseVoiceInputPricingJson(raw) ??
    defaultVoiceInputPricing[canonicalVoiceInputModel(model)] ??
    null
  );
}

/** Non-throwing {@link resolveVoiceInputPricing} for registry resolution. */
export function safeResolveVoiceInputPricing(
  raw: string | undefined,
  model: string,
  env?: string,
): { ok: true; pricing: VoiceInputPricing | null } | { ok: false; error: string } {
  let explicit: VoiceInputPricing | null;
  try {
    explicit = parseVoiceInputPricingJson(raw, env);
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
  return {
    ok: true,
    pricing: explicit ?? defaultVoiceInputPricing[canonicalVoiceInputModel(model)] ?? null,
  };
}

/** Same predicate as model/credit limits: credit balance and debits are enforced. */
export function voiceInputCreditBillingActive(
  settings: Pick<Settings, "billingMode" | "usageLimitsMode">,
): boolean {
  return creditBillingActive(settings);
}

/** Provider-reported transcription usage, normalized. Never client-reported. */
export type VoiceInputUsage =
  | {
      kind: "tokens";
      inputTokens: number;
      audioInputTokens: number;
      textInputTokens: number;
      outputTokens: number;
    }
  | { kind: "duration"; seconds: number };

export type VoiceInputCost = {
  /** Upstream list cost before margin, rounded up to whole micros. */
  providerCostMicros: number;
  /** Opengeni credit price after margin, rounded up to whole micros. */
  creditCostMicros: number;
};

/** True when token usage can be priced exactly. */
export function voiceInputPricingHasTokenRates(pricing: VoiceInputPricing): boolean {
  return (
    pricing.inputMicrosPerMillionTokens !== undefined &&
    pricing.outputMicrosPerMillionTokens !== undefined
  );
}

/** Resolve the deployment override without changing unset per-price behavior. */
export function effectiveCreditMarginBps(
  settings: Pick<Settings, "creditMarginBpsOverride">,
  configuredMarginBps: number | undefined,
): number {
  return settings.creditMarginBpsOverride ?? configuredMarginBps ?? 0;
}

/**
 * Exact integer credit math. Token usage needs token rates; duration usage
 * uses `microsPerMinute` at millisecond resolution. Both round up once, after
 * summing, so a positive use never becomes a free debit.
 */
export function calculateVoiceInputCost(
  pricing: VoiceInputPricing,
  usage: VoiceInputUsage,
  marginBpsOverride?: number,
): VoiceInputCost {
  let numerator: bigint;
  let denominator: bigint;
  if (usage.kind === "tokens") {
    if (
      pricing.inputMicrosPerMillionTokens === undefined ||
      pricing.outputMicrosPerMillionTokens === undefined
    ) {
      throw new Error("voice-input token usage requires token pricing");
    }
    for (const value of [
      usage.inputTokens,
      usage.audioInputTokens,
      usage.textInputTokens,
      usage.outputTokens,
    ]) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error("voice-input token usage must be non-negative integers");
      }
    }
    const audioRate =
      pricing.audioInputMicrosPerMillionTokens ?? pricing.inputMicrosPerMillionTokens;
    // Input tokens the provider did not attribute are priced as audio (never cheaper).
    const unattributed = Math.max(
      0,
      usage.inputTokens - usage.audioInputTokens - usage.textInputTokens,
    );
    numerator =
      BigInt(usage.audioInputTokens + unattributed) * BigInt(audioRate) +
      BigInt(usage.textInputTokens) * BigInt(pricing.inputMicrosPerMillionTokens) +
      BigInt(usage.outputTokens) * BigInt(pricing.outputMicrosPerMillionTokens);
    denominator = 1_000_000n;
  } else {
    if (!Number.isFinite(usage.seconds) || usage.seconds < 0) {
      throw new Error("voice-input duration must be a non-negative number of seconds");
    }
    numerator = BigInt(Math.ceil(usage.seconds * 1_000)) * BigInt(pricing.microsPerMinute);
    denominator = 60_000n;
  }
  const margin = BigInt(10_000 + (marginBpsOverride ?? pricing.marginBps ?? 0));
  const provider = (numerator + denominator - 1n) / denominator;
  const scaled = denominator * 10_000n;
  const credit = (numerator * margin + scaled - 1n) / scaled;
  if (credit > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("voice-input cost exceeds the supported billing range");
  }
  return {
    providerCostMicros: Number(provider),
    creditCostMicros: Number(credit),
  };
}
