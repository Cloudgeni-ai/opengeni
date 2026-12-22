import type { OpenAiLiveRegion } from "../realtime-model-capabilities";

export const VERCEL_AI_GATEWAY_BASE_URL = "https://ai-gateway.vercel.sh/v1" as const;

export const VERCEL_AI_GATEWAY_AI_SDK_BASE_URL = "https://ai-gateway.vercel.sh/v4/ai" as const;

export const VERCEL_AI_GATEWAY_CONNECTION_DOMAIN = "ai-gateway.vercel.sh" as const;

export const VERCEL_AI_GATEWAY_CONNECTION_ROLE = "vercel_ai_gateway" as const;

export const WORKSPACE_OPENROUTER_CONNECTION_DOMAIN = "openrouter.ai" as const;

export const WORKSPACE_OPENROUTER_CONNECTION_ROLE = "openrouter" as const;

export const WORKSPACE_OPPER_CONNECTION_DOMAIN = "api.opper.ai" as const;

export const WORKSPACE_OPPER_CONNECTION_ROLE = "opper" as const;

export const WORKSPACE_ELEVENLABS_CONNECTION_DOMAIN = "api.elevenlabs.io" as const;

export const WORKSPACE_ELEVENLABS_CONNECTION_ROLE = "elevenlabs" as const;

/**
 * A workspace's own OpenAI API key for GPT-Live voice. Its metadata `region`
 * (`us` or `eu`) picks the API host; an `eu` key must belong to a project
 * with EU data residency.
 */
export const WORKSPACE_OPENAI_LIVE_CONNECTION_DOMAIN = "api.openai.com" as const;

export const WORKSPACE_OPENAI_LIVE_CONNECTION_ROLE = "openai_live" as const;

/** The region a workspace GPT-Live connection's metadata names (`us` when unset). */
export function workspaceOpenAiLiveRegion(
  metadata: Record<string, unknown> | null | undefined,
): OpenAiLiveRegion {
  return metadata?.region === "eu" ? "eu" : "us";
}

/**
 * Opper issues separate management keys (`op-mak-…`) that its inference routes
 * refuse with 403 ("management API keys cannot be used on inference routes").
 * Reject them before they are stored so a connection never looks ready while
 * every turn fails. Returns a user-facing explanation, or null when usable.
 */
export function opperCredentialProblem(apiKey: string): string | null {
  const key = apiKey.trim();
  if (!key) return "Enter an Opper API key.";
  if (/^op-mak-/iu.test(key)) {
    return "This is an Opper management key, which Opper does not accept for model requests. Create an API key (not a management key) at platform.opper.ai and connect that instead.";
  }
  return null;
}
