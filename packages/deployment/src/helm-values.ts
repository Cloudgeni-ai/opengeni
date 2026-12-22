import { type DeploymentContract, temporalDisabled } from "./contract";
import { assertMcpOauthDeploymentContract } from "./mcp-oauth";
import { runtimeDatabaseUrlRequired } from "./required-environment";
import {
  defaultAstraModel,
  defaultOpenAiAllowedModels,
  inferredOpenAiProvider,
} from "./runtime-env-entries";

export function addGeneratedImageValues(
  values: Record<string, string>,
  tag: string,
  env: Record<string, string | undefined>,
): void {
  const digests: Record<string, string | undefined> = {
    api: env.OPENGENI_API_IMAGE_DIGEST,
    worker: env.OPENGENI_WORKER_IMAGE_DIGEST,
    web: env.OPENGENI_WEB_IMAGE_DIGEST,
    migrations: env.OPENGENI_MIGRATIONS_IMAGE_DIGEST ?? env.OPENGENI_API_IMAGE_DIGEST,
  };
  for (const component of ["api", "worker", "web", "migrations"]) {
    values[`${component}.image.tag`] = tag;
    values[`${component}.image.digest`] = digests[component] ?? "";
  }
}

export function addRuntimeConfigHelmValues(
  values: Record<string, string>,
  contract: DeploymentContract,
  env: Record<string, string | undefined>,
): void {
  assertMcpOauthDeploymentContract(contract, env);
  const publicBaseUrl = env.OPENGENI_PUBLIC_BASE_URL ?? contract.product.publicBaseUrl;
  values["config.OPENGENI_AUTH_REQUIRED"] = String(contract.access.mode === "sharedKey");
  values["config.OPENGENI_AUTH_ALLOW_HEALTH"] = String(contract.access.allowUnauthenticatedHealth);
  values["config.OPENGENI_AUTH_ALLOW_METRICS"] = String(
    contract.access.allowUnauthenticatedMetrics,
  );
  values["config.OPENGENI_ENVIRONMENT"] = env.OPENGENI_ENVIRONMENT ?? contract.profile;
  values["config.OPENGENI_DEPLOYMENT_REVISION"] =
    env.OPENGENI_DEPLOYMENT_REVISION ?? env.OPENGENI_IMAGE_TAG ?? "latest";
  values["config.OPENGENI_PRODUCT_ACCESS_MODE"] = contract.product.accessMode;
  values["config.OPENGENI_BILLING_MODE"] = contract.product.billingMode;
  values["config.OPENGENI_VERIFIED_SIGNUP_TRIAL_CREDITS_ENABLED"] =
    env.OPENGENI_VERIFIED_SIGNUP_TRIAL_CREDITS_ENABLED ?? "false";
  values["config.OPENGENI_SANDBOX_WARM_BILLING_MODE"] =
    env.OPENGENI_SANDBOX_WARM_BILLING_MODE ?? "usage_only";
  values["config.OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON"] =
    env.OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON ?? "{}";
  values["config.OPENGENI_DOCUMENT_EMBEDDING_BILLING_MODE"] =
    env.OPENGENI_DOCUMENT_EMBEDDING_BILLING_MODE ?? "usage_only";
  values["config.OPENGENI_DOCUMENT_EMBEDDING_CREDITS_ACTIVATED_AT"] =
    env.OPENGENI_DOCUMENT_EMBEDDING_CREDITS_ACTIVATED_AT ?? "";
  values["config.OPENGENI_DOCUMENT_EMBEDDING_RATE_MICROS_PER_MILLION_BYTES"] =
    env.OPENGENI_DOCUMENT_EMBEDDING_RATE_MICROS_PER_MILLION_BYTES ?? "0";
  values["config.OPENGENI_ENTITLEMENTS_MODE"] = contract.product.entitlementsMode;
  values["config.OPENGENI_USAGE_LIMITS_MODE"] = contract.product.usageLimitsMode;
  values["config.OPENGENI_API_HOST"] = "0.0.0.0";
  values["config.OPENGENI_API_PORT"] = "8000";
  if (temporalDisabled(contract)) {
    // Terraform omits Temporal values for temporal.mode=none; drop them for an
    // environment-selected Postgres-only plan too.
    for (const key of Object.keys(values)) {
      if (key.startsWith("config.OPENGENI_TEMPORAL_")) {
        delete values[key];
      }
    }
  } else {
    values["config.OPENGENI_TEMPORAL_NAMESPACE"] = contract.temporal.namespace;
    values["config.OPENGENI_TEMPORAL_TASK_QUEUE"] = contract.temporal.taskQueue;
  }
  if (contract.orchestrator) {
    // Written only when the environment selected a non-default orchestrator,
    // so default generated values are unchanged. Overrides Terraform's value.
    values["orchestrator.backend"] = contract.orchestrator.backend;
    values["orchestrator.drain"] = contract.orchestrator.drain;
  }
  values["config.OPENGENI_SANDBOX_BACKEND"] = contract.sandbox.backend;
  values["config.OPENGENI_SANDBOX_ARTIFACT_RUNTIME_ENABLED"] =
    env.OPENGENI_SANDBOX_ARTIFACT_RUNTIME_ENABLED ?? "false";
  values["config.OPENGENI_OPENAI_PROVIDER"] = inferredOpenAiProvider(env);
  values["config.OPENGENI_OPENAI_MODEL"] =
    env.OPENGENI_OPENAI_MODEL ?? env.OPENGENI_AZURE_OPENAI_DEPLOYMENT ?? defaultAstraModel(env);
  values["config.OPENGENI_OPENAI_ALLOWED_MODELS"] =
    env.OPENGENI_OPENAI_ALLOWED_MODELS ??
    env.OPENGENI_OPENAI_MODEL ??
    env.OPENGENI_AZURE_OPENAI_DEPLOYMENT ??
    defaultOpenAiAllowedModels(env);
  values["config.OPENGENI_OPENAI_REASONING_EFFORT"] = env.OPENGENI_OPENAI_REASONING_EFFORT ?? "low";
  values["config.OPENGENI_OPENAI_ALLOWED_REASONING_EFFORTS"] =
    env.OPENGENI_OPENAI_ALLOWED_REASONING_EFFORTS ?? "low,medium,high,xhigh,max";
  for (const key of [
    "OPENGENI_ANALYTICS_ENABLED",
    "OPENGENI_ANALYTICS_CONSENT_REQUIRED",
    "OPENGENI_ANALYTICS_REO_CLIENT_ID",
    "OPENGENI_ANALYTICS_POSTHOG_PROJECT_KEY",
    "OPENGENI_ANALYTICS_POSTHOG_HOST",
    "OPENGENI_ANALYTICS_GA4_MEASUREMENT_ID",
    "OPENGENI_DOCUMENTATION_URL",
    "OPENGENI_LEGAL_PRIVACY_POLICY_URL",
    "OPENGENI_LEGAL_TERMS_OF_SERVICE_URL",
    "OPENGENI_SUPPORT_EMAIL",
    "OPENGENI_DATA_HOSTING_LOCATION",
    "OPENGENI_LEGAL_SUBPROCESSORS_URL",
    "OPENGENI_DEFAULT_FIRST_PARTY_MCP_TOOLS",
    "OPENGENI_ALLOWED_FIRST_PARTY_MCP_TOOLS",
    "OPENGENI_MCP_OAUTH_ENABLED",
    "OPENGENI_API_TRUSTED_PROXY_HOPS",
    "OPENGENI_API_TRUSTED_PROXY_CIDRS",
  ] as const) {
    const value = env[key];
    if (value) {
      values[`config.${key}`] = value;
    }
  }
  if (publicBaseUrl) {
    values["config.OPENGENI_PUBLIC_BASE_URL"] = publicBaseUrl;
    values["config.OPENGENI_WEB_ALLOWED_HOSTS"] =
      env.OPENGENI_WEB_ALLOWED_HOSTS ?? hostnameForUrl(publicBaseUrl) ?? "";
  }
  if (
    contract.profile.startsWith("preview") &&
    contract.objectStorage.mode === "inCluster" &&
    publicBaseUrl
  ) {
    values["minio.publicEndpoint"] = publicBaseUrl;
  }
  if (runtimeDatabaseUrlRequired(contract)) {
    values["migrations.secret.existingSecret"] =
      env.OPENGENI_MIGRATIONS_SECRET_NAME ?? "opengeni-migrations";
  }
  if (contract.database.mode === "inCluster" && runtimeDatabaseUrlRequired(contract)) {
    values["postgres.runtime.existingSecret"] = "opengeni-runtime";
    values["postgres.runtime.databaseUrlKey"] = "OPENGENI_DATABASE_URL";
  }
}

function hostnameForUrl(value: string): string | undefined {
  try {
    return new URL(value).hostname;
  } catch {
    return undefined;
  }
}

export function nestedObjectFromHelmSetValues(
  values: Record<string, string>,
): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(values)) {
    setNestedValue(root, splitHelmSetPath(path), value);
  }
  return root;
}

function splitHelmSetPath(path: string): string[] {
  const out: string[] = [];
  let current = "";
  for (let index = 0; index < path.length; index += 1) {
    const char = path[index];
    if (char === "\\" && path[index + 1] === ".") {
      current += ".";
      index += 1;
      continue;
    }
    if (char === ".") {
      out.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  out.push(current);
  return out.filter((part) => part.length > 0);
}

function setNestedValue(root: Record<string, unknown>, path: string[], value: string): void {
  let cursor = root;
  for (let index = 0; index < path.length; index += 1) {
    const key = path[index];
    if (!key) {
      continue;
    }
    if (index === path.length - 1) {
      cursor[key] = value;
      return;
    }
    const next = cursor[key];
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, unknown>;
  }
}

export function renderYaml(value: unknown, indent = 0): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return `${" ".repeat(indent)}${yamlValue(value)}\n`;
  }
  const lines: string[] = [];
  for (const [key, item] of Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      lines.push(`${" ".repeat(indent)}${key}:\n${renderYaml(item, indent + 2)}`);
    } else {
      lines.push(`${" ".repeat(indent)}${key}: ${yamlValue(item)}\n`);
    }
  }
  return lines.join("");
}

function yamlValue(value: unknown): string {
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (typeof value !== "string") return "null";
  return JSON.stringify(value);
}
