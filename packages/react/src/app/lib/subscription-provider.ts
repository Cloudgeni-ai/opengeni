// A subscription provider's display name and billing class, kept in its own
// module so the chat page can name a provider (for example in the pinned
// account wait notice) without loading the account menu and usage code.
import type { ClientModel } from "@opengeni/sdk";
import { isClaudeSubscriptionModelId } from "@opengeni/contracts/claude-subscription-model-ids";
import { connectedSubscriptionProvider, type PickerBillingClass } from "../../model-policy";
import { isCodexProductModel } from "./session-model";

const PROVIDER: Record<string, { name: string; billingClass: PickerBillingClass }> = {
  codex: { name: "Codex", billingClass: "codex_subscription" },
  claude: { name: "Claude", billingClass: "claude_subscription" },
  xai: { name: "SuperGrok", billingClass: "supergrok_subscription" },
  antigravity: { name: "Google Antigravity (Gemini)", billingClass: "antigravity_subscription" },
  cursor: { name: "Cursor", billingClass: "cursor_subscription" },
};

export function subscriptionProviderPresentation(provider: string): {
  name: string;
  billingClass: PickerBillingClass;
} {
  return PROVIDER[provider] ?? { name: "Subscription", billingClass: "external" };
}

/**
 * The subscription whose accounts a chat's header offers, or null for a chat
 * that does not run on a subscription. Codex product models are Codex
 * subscriptions even before (or after) the catalog lists them, and so are
 * Claude subscription and SuperGrok model ids. The workspace catalog leaves
 * `credentialSource` out, so its public provider id and rail decide for the
 * rest.
 */
export function subscriptionAccountProvider(
  modelId: string,
  model: Pick<ClientModel, "id" | "provider" | "source" | "credentialSource"> | null | undefined,
): string | null {
  if (isCodexProductModel(modelId)) return "codex";
  if (isClaudeSubscriptionModelId(modelId)) return "claude";
  if (modelId.startsWith("supergrok/")) return "xai";
  if (modelId.startsWith("antigravity/")) return "antigravity";
  if (modelId.startsWith("cursor/")) return "cursor";
  return model ? connectedSubscriptionProvider(model) : null;
}
