import {
  WEB_SEARCH_PROVIDER_IDS,
  webSearchProviderApiKeyEnv,
  webSearchProviderBaseUrlEnv,
} from "../web-search";
import { SettingsSchema } from "./schema";
import { environmentVariablesRead } from "./env-values";

const MAX_ERRORS = 4;
const MAX_NAMES = 10;

/**
 * Schema fields whose variable is not `OPENGENI_` plus the field in upper snake
 * case, or that have a second variable, in the order the loader tries them.
 * A test compares this with the loader.
 */
const FIELD_VARIABLES: Readonly<Record<string, readonly string[]>> = {
  deploymentRevision: ["OPENGENI_DEPLOYMENT_REVISION", "SOURCE_VERSION", "GITHUB_SHA"],
  temporalHostConfigured: ["OPENGENI_TEMPORAL_HOST"],
  observabilityOtlpEndpoint: [
    "OPENGENI_OTEL_EXPORTER_OTLP_ENDPOINT",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
  ],
  observabilityOtlpHeaders: ["OPENGENI_OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_HEADERS"],
  creditPromotionPolicy: ["OPENGENI_CREDIT_PROMOTION_POLICY_JSON"],
  onePasswordFakeTokens: ["OPENGENI_ONEPASSWORD_FAKE_TOKENS"],
  fikenClientId: ["OPENGENI_FIKEN_OAUTH_CLIENT_ID"],
  fikenClientSecret: ["OPENGENI_FIKEN_OAUTH_CLIENT_SECRET"],
  contextCompactionThresholdRatio: ["OPENGENI_COMPACTION_THRESHOLD_RATIO"],
  opengeniMcpInternalUrl: ["OPENGENI_MCP_INTERNAL_URL"],
  opengeniMcpUrl: ["OPENGENI_MCP_URL"],
  openaiApiKey: ["OPENGENI_OPENAI_API_KEY", "OPENAI_API_KEY"],
  openaiBaseUrl: ["OPENGENI_OPENAI_BASE_URL", "OPENAI_BASE_URL"],
  videoGenerationCredit480pMicrosPerSecond: [
    "OPENGENI_VIDEO_GENERATION_CREDIT_480P_MICROS_PER_SECOND",
  ],
  videoGenerationCredit720pMicrosPerSecond: [
    "OPENGENI_VIDEO_GENERATION_CREDIT_720P_MICROS_PER_SECOND",
  ],
  antigravityOAuthClientId: ["OPENGENI_ANTIGRAVITY_OAUTH_CLIENT_ID"],
  antigravityOAuthClientSecret: ["OPENGENI_ANTIGRAVITY_OAUTH_CLIENT_SECRET"],
  antigravityOAuthRedirectUri: ["OPENGENI_ANTIGRAVITY_OAUTH_REDIRECT_URI"],
  codexResponsesWebSocketEnabled: ["OPENGENI_CODEX_RESPONSES_WEBSOCKET_ENABLED"],
  openaiResponsesWebSocketEnabled: ["OPENGENI_OPENAI_RESPONSES_WEBSOCKET_ENABLED"],
  reasoningSummaries: ["OPENGENI_REASONING_SUMMARY_JSON"],
  azureTenantId: ["AZURE_TENANT_ID"],
  azureClientId: ["AZURE_CLIENT_ID"],
  azureFederatedTokenFile: ["AZURE_FEDERATED_TOKEN_FILE"],
  azureClientSecret: ["AZURE_CLIENT_SECRET"],
  azureAuthorityHost: ["AZURE_AUTHORITY_HOST"],
  azureLive12Deployment: ["OPENGENI_AZURE_LIVE_1_2_DEPLOYMENT"],
  modalSandboxMemoryMiB: ["OPENGENI_MODAL_SANDBOX_MEMORY_MIB"],
  modalSandboxMemoryLimitMiB: ["OPENGENI_MODAL_SANDBOX_MEMORY_LIMIT_MIB"],
  modalUnpaidSandboxMemoryLimitMiB: ["OPENGENI_MODAL_UNPAID_SANDBOX_MEMORY_LIMIT_MIB"],
  workspaceCaptureEnabled: ["OPENGENI_WORKSPACE_CAPTURE"],
  sandboxLazyProvisionEnabled: ["OPENGENI_SANDBOX_LAZY_PROVISION"],
  delegatedSignInAppActionChangesEnabled: ["OPENGENI_DELEGATED_SIGN_IN_APP_ACTION_CHANGES"],
  managedAuthSignUpMicrosoftOnly: ["OPENGENI_MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY"],
  managedAuthPasskeySignUpEnabled: ["OPENGENI_MANAGED_AUTH_PASSKEY_SIGNUP_ENABLED"],
};

/** The variables the loader reads for a schema field, first choice first. */
export function settingFieldVariables(field: string): readonly string[] {
  if (Object.hasOwn(FIELD_VARIABLES, field)) return FIELD_VARIABLES[field]!;
  return [`OPENGENI_${field.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase()}`];
}

/** The variable behind a schema issue, or the field when no variable sets it. */
function issueSetting(path: readonly unknown[] | undefined): string | undefined {
  const [field, provider, key] = path ?? [];
  if (typeof field !== "string" || !Object.hasOwn(SettingsSchema.shape, field)) return undefined;
  if (field === "webSearchProviderCredentials") {
    const id = WEB_SEARCH_PROVIDER_IDS.find((candidate) => candidate === provider);
    if (!id) return field;
    return key === "baseUrl" ? webSearchProviderBaseUrlEnv(id) : webSearchProviderApiKeyEnv(id);
  }
  const read = environmentVariablesRead();
  const variables = settingFieldVariables(field);
  // With a fallback variable, name the one that was set.
  return (
    variables.find((name) => read.get(name)) ?? variables.find((name) => read.has(name)) ?? field
  );
}

/**
 * The settings an error is about, for a log line that may not carry the error's
 * own text: a rejected value can be a secret. Every name returned is one the
 * settings loader itself read or a field of its schema, never text from a value.
 */
export function settingNamesInError(error: unknown): string[] {
  const read = environmentVariablesRead();
  const names = new Set<string>();
  let current = error;
  for (let depth = 0; depth < MAX_ERRORS && current instanceof Error; depth++) {
    const issues = (current as { issues?: unknown }).issues;
    if (Array.isArray(issues)) {
      for (const issue of issues) {
        const name = issueSetting((issue as { path?: unknown[] } | null)?.path);
        if (name) names.add(name);
      }
    } else {
      for (const [name] of current.message.matchAll(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+/g)) {
        if (read.has(name)) names.add(name);
      }
    }
    current = current.cause;
  }
  return [...names].slice(0, MAX_NAMES);
}
