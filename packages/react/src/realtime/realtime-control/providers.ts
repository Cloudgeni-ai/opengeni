import { regionRestrictedText } from "../../inference-region";
import type { OpenGeniText } from "../../messages/runtime";
import type { PickerBillingClass as BillingClass } from "../../model-policy";

/** Short status label for a credit/availability refusal (shared with the model menu). */
export function realtimeRefusalLabel(
  t: OpenGeniText,
  code: string | null | undefined,
  showPurchasePrompts: boolean,
): string | null {
  switch (code) {
    case "insufficient_credits":
      return t(
        showPurchasePrompts
          ? "realtime.realtimeControl.creditsNeeded"
          : "realtime.realtimeControl.voiceUnavailable",
      );
    case "allowance_exhausted":
    case "monthly_model_cost_limit":
      return t("realtime.realtimeControl.usageLimitReached");
    case "realtime_voice_unavailable":
      return t("realtime.realtimeControl.voiceUnavailable");
    case "credits_disabled":
      return t("realtime.realtimeControl.creditsOff");
    default:
      return regionRestrictedText(t, code);
  }
}

// Wire identifiers of the realtime catalog provider field; display names come from REALTIME_PROVIDER_META.
export const REALTIME_MODEL_PROVIDERS = [
  "OpenGeni",
  "Connected Codex",
  "Connected SuperGrok",
  "Your Gateway",
  "Your ElevenLabs",
  "Your OpenAI",
] as const;

export type RealtimeModelProvider = (typeof REALTIME_MODEL_PROVIDERS)[number];

export const REALTIME_PROVIDER_META = (
  t: OpenGeniText,
): Record<
  RealtimeModelProvider,
  // `key` is unique per provider; several providers can share a billing class.
  { key: string; billingClass: BillingClass; label: string; hint: string }
> => ({
  // The wire value keeps its historical spelling; the product name is Opengeni.
  OpenGeni: {
    key: "opengeni",
    billingClass: "opengeni_credits",
    label: t("realtime.realtimeControl.opengeni"),
    hint: t("realtime.realtimeControl.usesOpengeniCredits"),
  },
  "Connected Codex": {
    key: "codex",
    billingClass: "codex_subscription",
    label: t("realtime.realtimeControl.connectedCodex"),
    hint: t("realtime.realtimeControl.chatgptCodexPlan"),
  },
  "Connected SuperGrok": {
    key: "supergrok",
    billingClass: "supergrok_subscription",
    label: t("realtime.realtimeControl.connectedSupergrok"),
    hint: t("realtime.realtimeControl.supergrokXaiPlan"),
  },
  "Your Gateway": {
    key: "gateway",
    billingClass: "byok",
    label: t("realtime.realtimeControl.yourGateway"),
    hint: t("realtime.realtimeControl.billedToYourAiGateway"),
  },
  "Your ElevenLabs": {
    key: "elevenlabs",
    billingClass: "byok",
    label: t("realtime.realtimeControl.yourElevenlabs"),
    hint: t("realtime.realtimeControl.billedToYourElevenlabs"),
  },
  "Your OpenAI": {
    key: "openai",
    billingClass: "byok",
    label: t("realtime.realtimeControl.yourOpenai"),
    hint: t("realtime.realtimeControl.billedToYourOpenai"),
  },
});

/** Display name; the catalog's `provider` value stays the wire identifier. */
export function realtimeProviderLabel(t: OpenGeniText, provider: RealtimeModelProvider): string {
  return REALTIME_PROVIDER_META(t)[provider].label;
}
