import { type DeploymentContract, temporalDisabled } from "./contract";
import {
  API_REQUEST_SOURCE_PASSTHROUGH_ENV,
  MCP_OAUTH_PASSTHROUGH_ENV,
  SANDBOX_REQUIRED_ENV,
  SELFHOSTED_CONTROL_PLANE_REQUIRED_ENV,
} from "./environment-names";
import { assertMcpOauthDeploymentContract, mcpOauthDeploymentEnabled } from "./mcp-oauth";
import {
  MANAGED_AUTH_APPLE_ENV,
  MANAGED_AUTH_MICROSOFT_ENV,
  azureOpenAIApiVersionRequired,
  inferredOpenAiProvider,
} from "./runtime-env-entries";

/** A Bedrock-only deployment needs no OpenAI key; one that sets it still passes it. */
export function openAiKeyRequired(env: Record<string, string | undefined>): boolean {
  if (env.OPENGENI_OPENAI_API_KEY || !env.OPENGENI_BEDROCK_REGION) return true;
  // Unset, the allowed list is the built-in OpenAI models.
  if (!env.OPENGENI_OPENAI_ALLOWED_MODELS) return true;
  // A Bedrock-only deployment: its default and every allowed model are on Bedrock.
  const models = [
    env.OPENGENI_OPENAI_MODEL ?? "",
    ...(env.OPENGENI_OPENAI_ALLOWED_MODELS ?? "").split(","),
  ]
    .map((model) => model.trim())
    .filter(Boolean);
  return !(
    (env.OPENGENI_OPENAI_MODEL ?? "").startsWith("bedrock/") &&
    models.every((model) => model.startsWith("bedrock/"))
  );
}

export function requiredRuntimeEnvVars(
  contract: DeploymentContract,
  env: Record<string, string | undefined> = process.env,
): string[] {
  assertMcpOauthDeploymentContract(contract, env);
  const vars = [
    "OPENGENI_PRODUCT_ACCESS_MODE",
    "OPENGENI_BILLING_MODE",
    "OPENGENI_ENTITLEMENTS_MODE",
    "OPENGENI_USAGE_LIMITS_MODE",
    ...(temporalDisabled(contract)
      ? []
      : ["OPENGENI_TEMPORAL_NAMESPACE", "OPENGENI_TEMPORAL_TASK_QUEUE"]),
    "OPENGENI_SANDBOX_BACKEND",
    "OPENGENI_OPENAI_PROVIDER",
    "OPENGENI_OPENAI_MODEL",
    "OPENGENI_OPENAI_ALLOWED_MODELS",
  ];
  if (inferredOpenAiProvider(env) === "azure") {
    vars.push(
      env.OPENGENI_AZURE_OPENAI_BASE_URL
        ? "OPENGENI_AZURE_OPENAI_BASE_URL"
        : "OPENGENI_AZURE_OPENAI_ENDPOINT",
      "OPENGENI_AZURE_OPENAI_DEPLOYMENT",
      "OPENGENI_AZURE_OPENAI_API_KEY",
    );
    if (azureOpenAIApiVersionRequired(env)) {
      vars.push("OPENGENI_AZURE_OPENAI_API_VERSION");
    }
  } else {
    if (openAiKeyRequired(env)) vars.push("OPENGENI_OPENAI_API_KEY");
  }
  if (env.OPENGENI_VERCEL_AI_GATEWAY_API_KEY) {
    vars.push("OPENGENI_VERCEL_AI_GATEWAY_API_KEY");
  }
  for (const key of [
    "OPENGENI_MODEL_CATALOG_SOURCE",
    "OPENGENI_MODEL_COST_POLICY_JSON",
    "OPENGENI_MODEL_NOTES_JSON",
    "OPENGENI_MANAGED_MODELS_JSON",
    "OPENGENI_CREDITS_DEFAULT_MODEL",
    "OPENGENI_CREDITS_DEFAULT_REASONING_EFFORT",
    "OPENGENI_OPENROUTER_API_KEY",
    "OPENGENI_OPPER_API_KEY",
    "OPENGENI_SKILL_IMPORT_GITHUB_TOKEN",
  ] as const) {
    if (env[key]) vars.push(key);
  }
  if (runtimeDatabaseUrlRequired(contract)) {
    vars.push("OPENGENI_DATABASE_URL");
  }
  if (contract.temporal.mode !== "inCluster" && !temporalDisabled(contract)) {
    vars.push("OPENGENI_TEMPORAL_HOST");
  }
  if (contract.nats.mode !== "inCluster") {
    vars.push("OPENGENI_NATS_URL");
  }
  if (contract.objectStorage.mode !== "inCluster") {
    vars.push("OPENGENI_OBJECT_STORAGE_BACKEND", "OPENGENI_OBJECT_STORAGE_BUCKET");
    if (contract.objectStorage.api === "s3-compatible") {
      vars.push(
        "OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID",
        "OPENGENI_OBJECT_STORAGE_ENDPOINT",
        "OPENGENI_OBJECT_STORAGE_REGION",
        "OPENGENI_OBJECT_STORAGE_S3_PROVIDER",
        "OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY",
      );
      if (env.OPENGENI_OBJECT_STORAGE_INTERNAL_ENDPOINT) {
        vars.push("OPENGENI_OBJECT_STORAGE_INTERNAL_ENDPOINT");
      }
    } else if (contract.objectStorage.api === "aws-s3") {
      vars.push("OPENGENI_OBJECT_STORAGE_REGION");
    } else if (contract.objectStorage.api === "azure-blob") {
      vars.push("OPENGENI_OBJECT_STORAGE_AZURE_CONNECTION_STRING");
    } else {
      vars.push("OPENGENI_OBJECT_STORAGE_GCS_PROJECT_ID");
    }
  }
  if (contract.runtime.platform === "kubernetes") {
    vars.push("OPENGENI_API_HOST", "OPENGENI_API_PORT");
  }
  if (contract.access.mode === "sharedKey") {
    vars.push("OPENGENI_AUTH_REQUIRED", "OPENGENI_ACCESS_KEY");
  }
  if (contract.product.accessMode === "managed") {
    vars.push(
      "OPENGENI_PUBLIC_BASE_URL",
      "OPENGENI_DELEGATION_SECRET",
      "OPENGENI_BETTER_AUTH_SECRET",
      "OPENGENI_BETTER_AUTH_TRUSTED_ORIGINS",
      "OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY",
      ...(env.OPENGENI_MANAGED_EMAIL_DELIVERY === "disabled"
        ? ["OPENGENI_MANAGED_EMAIL_DELIVERY"]
        : env.OPENGENI_MANAGED_EMAIL_DELIVERY === "ses"
          ? ["OPENGENI_MANAGED_EMAIL_DELIVERY", "OPENGENI_SES_REGION", "OPENGENI_EMAIL_FROM"]
          : env.OPENGENI_MANAGED_EMAIL_DELIVERY === "smtp"
            ? ["OPENGENI_MANAGED_EMAIL_DELIVERY", "OPENGENI_SMTP_HOST", "OPENGENI_EMAIL_FROM"]
            : ["OPENGENI_RESEND_API_KEY", "OPENGENI_EMAIL_FROM"]),
      "OPENGENI_GITHUB_APP_ID",
      "OPENGENI_GITHUB_CLIENT_ID",
      "OPENGENI_GITHUB_CLIENT_SECRET",
      "OPENGENI_GITHUB_REST_MCP_ENABLED",
      "OPENGENI_GITHUB_APP_SLUG",
      "OPENGENI_GITHUB_APP_PRIVATE_KEY",
      "OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET",
    );
    if (env.OPENGENI_SIGNUP_CHALLENGE_ENABLED === "true") {
      vars.push(
        "OPENGENI_SIGNUP_CHALLENGE_SITE_KEY",
        "OPENGENI_SIGNUP_CHALLENGE_SECRET_KEY",
        "OPENGENI_SIGNUP_CHALLENGE_HOSTNAMES",
      );
    }
    if (env.OPENGENI_GITHUB_PERSONAL_OAUTH_ENABLED === "true") {
      vars.push(
        "OPENGENI_INTEGRATIONS_ENABLED",
        "OPENGENI_INTEGRATIONS_STATE_SECRET",
        "OPENGENI_GITHUB_PERSONAL_OAUTH_ENABLED",
        "OPENGENI_GITHUB_PERSONAL_OAUTH_CLIENT_ID",
        "OPENGENI_GITHUB_PERSONAL_OAUTH_CLIENT_SECRET",
      );
      if (env.OPENGENI_GITHUB_PERSONAL_ALL_REPOSITORIES_ENABLED !== undefined) {
        vars.push("OPENGENI_GITHUB_PERSONAL_ALL_REPOSITORIES_ENABLED");
      }
      if (env.OPENGENI_GITHUB_PERSONAL_PARTIAL_ACCESS_ENABLED !== undefined) {
        vars.push("OPENGENI_GITHUB_PERSONAL_PARTIAL_ACCESS_ENABLED");
      }
      if (env.OPENGENI_GITHUB_PERSONAL_OAUTH_SCOPES !== undefined) {
        vars.push("OPENGENI_GITHUB_PERSONAL_OAUTH_SCOPES");
      }
    }
    for (const key of [
      "OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_ID",
      "OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_SECRET",
      "OPENGENI_MANAGED_AUTH_GITHUB_CLIENT_ID",
      "OPENGENI_MANAGED_AUTH_GITHUB_CLIENT_SECRET",
      ...MANAGED_AUTH_APPLE_ENV,
      ...MANAGED_AUTH_MICROSOFT_ENV,
    ] as const) {
      if (env[key]) vars.push(key);
    }
  } else if (contract.product.accessMode === "configured" && contract.access.mode !== "sharedKey") {
    vars.push("OPENGENI_DELEGATION_SECRET");
  }
  if (env.OPENGENI_DEFAULT_FIRST_PARTY_MCP_TOOLS) {
    vars.push("OPENGENI_DEFAULT_FIRST_PARTY_MCP_TOOLS");
  }
  if (env.OPENGENI_ALLOWED_FIRST_PARTY_MCP_TOOLS) {
    vars.push("OPENGENI_ALLOWED_FIRST_PARTY_MCP_TOOLS");
  }
  for (const key of [...MCP_OAUTH_PASSTHROUGH_ENV, ...API_REQUEST_SOURCE_PASSTHROUGH_ENV]) {
    if (env[key]) vars.push(key);
  }
  if (mcpOauthDeploymentEnabled(env)) {
    vars.push("OPENGENI_MCP_OAUTH_ENABLED", "OPENGENI_PUBLIC_BASE_URL");
  }
  if (contract.product.billingMode === "stripe") {
    vars.push(
      "OPENGENI_STRIPE_SECRET_KEY",
      "OPENGENI_STRIPE_PUBLISHABLE_KEY",
      "OPENGENI_STRIPE_WEBHOOK_SECRET",
      "OPENGENI_STRIPE_CREDITS_PRODUCT_ID",
      "OPENGENI_MODEL_PRICING_JSON",
    );
  }
  if (contract.product.entitlementsMode === "static") {
    vars.push("OPENGENI_STATIC_ENTITLEMENTS_JSON");
  }
  if (contract.product.usageLimitsMode === "static") {
    vars.push("OPENGENI_STATIC_USAGE_LIMITS_JSON");
  }
  // Backend-gated: only the active backend's required creds enter the manifest.
  vars.push(...SANDBOX_REQUIRED_ENV[contract.sandbox.backend].required);
  if (contract.sandbox.backend === "selfhosted") {
    vars.push(...SELFHOSTED_CONTROL_PLANE_REQUIRED_ENV);
  }
  return [...new Set(vars)].sort();
}

export function runtimeDatabaseUrlRequired(contract: DeploymentContract): boolean {
  return (
    contract.database.mode !== "inCluster" ||
    contract.profile === "single-node-kubernetes" ||
    contract.profile.startsWith("preview")
  );
}

export function profileRequiredSecretKeys(contract: DeploymentContract): string[] {
  if (contract.profile !== "single-node-kubernetes") {
    return [];
  }
  return [
    "opengeni-postgres/POSTGRES_PASSWORD",
    "opengeni-garage/GARAGE_ACCESS_KEY_ID",
    "opengeni-garage/GARAGE_SECRET_ACCESS_KEY",
    "opengeni-garage/GARAGE_RPC_SECRET",
    "opengeni-garage/garage.toml",
    "opengeni-runtime/OPENGENI_DATABASE_URL",
    "opengeni-runtime/OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY",
    "opengeni-migrations/OPENGENI_MIGRATIONS_DATABASE_URL",
    "opengeni-migrations/OPENGENI_APP_DATABASE_USER",
    "opengeni-migrations/OPENGENI_APP_DATABASE_PASSWORD",
  ];
}
