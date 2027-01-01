import { z } from "zod";

/**
 * Wire API a provider speaks. The built-in OpenAI/Azure provider always uses
 * "responses" (the OpenAI Responses API). Extra registry providers default to
 * "chat" (the broadly compatible /v1/chat/completions surface); Fireworks is
 * wired as "chat" because its beta Responses endpoint echoes input back and
 * silently no-ops hosted tools (see docs/model-providers.md).
 */
export const ModelProviderApi = z.enum(["responses", "chat", "anthropic-messages"]);

export type ModelProviderApi = z.infer<typeof ModelProviderApi>;

/**
 * Provider-specific request semantics that are independent of the endpoint's
 * OpenAI-compatible wire API. Secondary Azure resources still speak the
 * Responses API, but need Azure's stricter computer-call normalization.
 */
export const ModelProviderWireProfile = z.enum(["openai", "azure-openai"]);

export type ModelProviderWireProfile = z.infer<typeof ModelProviderWireProfile>;

/**
 * Registry provider kind. "api-key" providers carry their own static key/headers;
 * "anonymous" providers intentionally send no credential and are externally
 * metered; connected-subscription providers resolve a workspace account token
 * at call time and never carry a static key in the registry definition.
 */
export const RegistryProviderKind = z.enum([
  "api-key",
  "anonymous",
  "codex-subscription",
  "xai-subscription",
  "antigravity-subscription",
  "cursor-subscription",
  "vercel-gateway-managed",
  "vercel-gateway-workspace",
  "vercel-gateway-organization",
  "direct-openai-workspace",
  "direct-azure-workspace",
  "direct-compatible-workspace",
  "direct-openai-organization",
  "direct-azure-organization",
  "direct-compatible-organization",
  "openrouter-workspace",
  "openrouter-organization",
  "opper-workspace",
  "opper-organization",
  "anthropic-organization",
  "claude-subscription-organization",
  "anthropic-workspace",
  "claude-subscription-workspace",
  // The one Claude subscription provider (`claude/<upstream>` model ids).
  // The two scoped kinds above are its legacy forms; every form is served by
  // the same subscription core and the same connections.
  "claude-subscription",
]);

export type RegistryProviderKind = z.infer<typeof RegistryProviderKind>;
