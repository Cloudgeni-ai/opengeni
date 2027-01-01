import type { Settings } from "@opengeni/config";

import { createHash } from "node:crypto";

import { acceptsPromptCacheKeyForTurn } from "./codex";

/**
 * GPT-5.6 and later model ids, including every GPT-6.x (an optional date or
 * other suffix after the variant is allowed). OpenAI's prompt-caching guide
 * says that on these models the key is not needed to optimize caching and
 * `prompt_cache_key` only separates cache accounting: requests under
 * different keys never share a cached prefix. Production data from the
 * registry azure-sol route, which sends no key, shows no cache loss up to 70
 * requests a minute. Earlier models use the key as a routing hint with a per-key
 * throughput limit, so they are deliberately excluded. Unrecognized ids (for
 * example an Azure deployment with a custom name) are excluded too, which
 * keeps their per-session key.
 */
export function promptCacheKeySeparatesAccountingOnly(modelId: string): boolean {
  const match = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/u.exec(modelId);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = match[2] === undefined ? 0 : Number(match[2]);
  return major > 5 || (major === 5 && minor >= 6);
}

/**
 * The workspace's prompt-cache key: a versioned, domain-separated SHA-256 of
 * the workspace id. Equal for every session of one workspace, different
 * between workspaces, and it never carries the raw id.
 */
export function workspacePromptCacheKey(workspaceId: string): string {
  return createHash("sha256")
    .update(JSON.stringify(["opengeni-prompt-cache-workspace-v1", workspaceId]))
    .digest("hex");
}

/**
 * The model id that identifies what the built-in route actually serves. On
 * built-in Azure without a base URL (legacy deployment mode), the client
 * calls `${endpoint}/openai/deployments/${azureOpenaiDeployment}` for every
 * catalog model, so that one deployment is the served model and its name is
 * what gets classified. Otherwise the turn's upstream model id is the served
 * model (the OpenAI model, or the Azure deployment on the `/openai/v1` base URL).
 */
export function builtinServedModelId(
  settings: Partial<
    Pick<Settings, "openaiProvider" | "azureOpenaiBaseUrl" | "azureOpenaiDeployment">
  >,
  upstreamModelId: string,
): string {
  if (settings.openaiProvider === "azure" && !settings.azureOpenaiBaseUrl) {
    return settings.azureOpenaiDeployment ?? "";
  }
  return upstreamModelId;
}

/**
 * The `prompt_cache_key` a turn sends, or undefined when its transport must
 * not carry one. Only the built-in OpenAI/Azure route (resolved, or the legacy
 * global fallback when `resolvedModel` is null) on a GPT-5.6+ model uses the
 * workspace key, unless `OPENGENI_OPENAI_PROMPT_CACHE_KEY_SCOPE=session`.
 * The model is the one the built-in route actually serves (see
 * `builtinServedModelId`). Every other accepted route keeps the session id:
 * Codex and Claude also read it as session identity.
 */
export function promptCacheKeyForTurn(input: {
  settings: Pick<Settings, "openaiPromptCacheKeyScope"> &
    Partial<
      Pick<
        Settings,
        | "openaiProvider"
        | "azureOpenaiBaseUrl"
        | "azureOpenaiDeployment"
        | "environment"
        | "productAccessMode"
      >
    >;
  resolvedModel: Parameters<typeof acceptsPromptCacheKeyForTurn>[0] &
    ({ provider: { id?: string; baseUrl?: string | undefined } } | null);
  upstreamModelId: string;
  workspaceId: string;
  sessionId: string;
}): string | undefined {
  // The local engine service needs separate identities even for two
  // sessions with byte-identical prompts. Never send it a raw session id.
  const provider = input.resolvedModel?.provider;
  if (
    provider?.kind === "cursor-subscription" ||
    (input.settings.environment === "local" &&
      input.settings.productAccessMode === "local" &&
      provider?.id === "local-engines" &&
      provider.builtin === false &&
      provider.kind === "api-key" &&
      provider.api === "chat" &&
      /^http:\/\/127\.0\.0\.1:\d+\/v1$/u.test(provider.baseUrl ?? ""))
  ) {
    return createHash("sha256")
      .update(JSON.stringify(["local-engine-v1", input.workspaceId, input.sessionId]))
      .digest("hex");
  }
  if (!acceptsPromptCacheKeyForTurn(input.resolvedModel)) return undefined;
  const builtin = input.resolvedModel === null || input.resolvedModel.provider.builtin === true;
  if (
    builtin &&
    input.settings.openaiPromptCacheKeyScope === "workspace" &&
    promptCacheKeySeparatesAccountingOnly(
      builtinServedModelId(input.settings, input.upstreamModelId),
    )
  ) {
    return workspacePromptCacheKey(input.workspaceId);
  }
  return input.sessionId;
}
