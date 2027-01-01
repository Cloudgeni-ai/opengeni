import { CURSOR_SUBSCRIPTION_PROVIDER_ID } from "./cursor-subscription-ids";
import { ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID } from "@opengeni/antigravity-subscription/constants";
import { CODEX_PROVIDER_ID } from "@opengeni/codex/constants";
import { CLAUDE_SUBSCRIPTION_PROVIDER_ID } from "@opengeni/contracts/claude-subscription-model-ids";
import { XAI_SUBSCRIPTION_PROVIDER_ID } from "@opengeni/xai-subscription";

export const OPENGENI_GATEWAY_PROVIDER_ID = "opengeni-gateway" as const;

export const WORKSPACE_GATEWAY_PROVIDER_ID = "workspace-gateway" as const;

export const WORKSPACE_GATEWAY_MODEL_ID_PREFIX = "workspace-gateway/" as const;

export const ORGANIZATION_GATEWAY_PROVIDER_ID = "organization-gateway" as const;

export const ORGANIZATION_GATEWAY_MODEL_ID_PREFIX = "organization-gateway/" as const;

export const OPENROUTER_PROVIDER_ID = "openrouter" as const;

export const OPENROUTER_MODEL_ID_PREFIX = "openrouter/" as const;

export const WORKSPACE_OPENROUTER_PROVIDER_ID = "workspace-openrouter" as const;

export const WORKSPACE_OPENROUTER_MODEL_ID_PREFIX = "workspace-openrouter/" as const;

export const ORGANIZATION_OPENROUTER_PROVIDER_ID = "organization-openrouter" as const;

export const ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX = "organization-openrouter/" as const;

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1" as const;

export const OPPER_PROVIDER_ID = "opper" as const;

export const OPPER_MODEL_ID_PREFIX = "opper/" as const;

export const WORKSPACE_OPPER_PROVIDER_ID = "workspace-opper" as const;

export const WORKSPACE_OPPER_MODEL_ID_PREFIX = "workspace-opper/" as const;

export const ORGANIZATION_OPPER_PROVIDER_ID = "organization-opper" as const;

export const ORGANIZATION_OPPER_MODEL_ID_PREFIX = "organization-opper/" as const;

/**
 * Organization-owned OpenAI and Azure OpenAI: one connection each (an API key,
 * plus a resource endpoint for Azure) whose curated models (Azure deployments)
 * inherit into shared workspaces.
 */
export const ORGANIZATION_OPENAI_PROVIDER_ID = "organization-openai" as const;

export const ORGANIZATION_OPENAI_MODEL_ID_PREFIX = "organization-openai/" as const;

export const ORGANIZATION_AZURE_OPENAI_PROVIDER_ID = "organization-azure-openai" as const;

export const ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX = "organization-azure-openai/" as const;

/**
 * Organization-owned OpenAI-compatible endpoints: several per organization,
 * each its own provider `organization-compatible-<connection id>` whose models
 * are `organization-compatible-<connection id>/<model id>`.
 */
export const ORGANIZATION_COMPATIBLE_PROVIDER_ID_PREFIX = "organization-compatible-" as const;

/** Opper's OpenAI-compatible Chat Completions surface (Bearer key). */
export const OPPER_BASE_URL = "https://api.opper.ai/v3/compat" as const;

export const RESERVED_MODEL_PROVIDER_IDS = new Set<string>([
  "openai",
  "azure",
  CODEX_PROVIDER_ID,
  XAI_SUBSCRIPTION_PROVIDER_ID,
  OPENGENI_GATEWAY_PROVIDER_ID,
  ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID,
  CURSOR_SUBSCRIPTION_PROVIDER_ID,
  WORKSPACE_GATEWAY_PROVIDER_ID,
  ORGANIZATION_GATEWAY_PROVIDER_ID,
  OPENROUTER_PROVIDER_ID,
  WORKSPACE_OPENROUTER_PROVIDER_ID,
  ORGANIZATION_OPENROUTER_PROVIDER_ID,
  OPPER_PROVIDER_ID,
  WORKSPACE_OPPER_PROVIDER_ID,
  ORGANIZATION_OPPER_PROVIDER_ID,
  ORGANIZATION_OPENAI_PROVIDER_ID,
  ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
  "organization-anthropic",
  "organization-claude-subscription",
  "workspace-anthropic",
  "workspace-claude-subscription",
  CLAUDE_SUBSCRIPTION_PROVIDER_ID,
]);
