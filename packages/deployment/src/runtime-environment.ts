import { type DeploymentContract, temporalDisabled } from "./contract";
import {
  AGENT_CONFIG_PASSTHROUGH_ENV,
  API_CONNECTED_SUBSCRIPTIONS_PASSTHROUGH_ENV,
  BEDROCK_PASSTHROUGH_ENV,
  CHILD_LIFECYCLE_NOTICES_PASSTHROUGH_ENV,
  CLOUD_IDENTITY_PASSTHROUGH_ENV,
  CREDIT_MARGIN_BPS_PASSTHROUGH_ENV,
  EVENT_TRIGGERS_PASSTHROUGH_ENV,
  EXTERNAL_BROWSER_PROVIDER_PASSTHROUGH_ENV,
  JEV_CODE_SEARCH_PASSTHROUGH_ENV,
  OUTBOUND_FETCH_PASSTHROUGH_ENV,
  OUTBOUND_LOOKUP_PASSTHROUGH_ENV,
  PAID_HOSTED_TOOLS_PASSTHROUGH_ENV,
  SANDBOX_LIFECYCLE_PASSTHROUGH_ENV,
  SANDBOX_REQUIRED_ENV,
  SANDBOX_SURFACING_PASSTHROUGH_ENV,
  SELFHOSTED_CONTROL_PLANE_LEGACY_ENV,
  SELFHOSTED_CONTROL_PLANE_REQUIRED_ENV,
  SESSION_USAGE_LIMITS_PASSTHROUGH_ENV,
  SLACK_WORKSPACE_ROUTING_PASSTHROUGH_ENV,
  STORED_COMMAND_OUTPUT_REDACTION_PASSTHROUGH_ENV,
  WEB_SEARCH_PROVIDER_PASSTHROUGH_ENV,
  WORKSPACE_CONTROL_PASSTHROUGH_ENV,
} from "./environment-names";
import { assertMcpOauthDeploymentContract, mcpOauthDeploymentEnabled } from "./mcp-oauth";
import type { TerraformOutputs } from "./plan-types";
import { platformDependencyPlans, usesOfficialPlatformChart } from "./platform-dependencies";
import { openAiKeyRequired, runtimeDatabaseUrlRequired } from "./required-environment";
import {
  MANAGED_AUTH_APPLE_ENV,
  MANAGED_AUTH_MICROSOFT_ENV,
  MANAGED_EMAIL_SMTP_OPTIONAL_ENV,
  type RuntimeEnvEntry,
  azureOpenAIApiVersionRequired,
  compactBase64Env,
  dedupeRuntimeEnv,
  defaultAstraModel,
  defaultOpenAiAllowedModels,
  envOrRequiredRuntime,
  inferredOpenAiProvider,
  requiredEnv,
  valueEnv,
} from "./runtime-env-entries";
import { terraformOutputString } from "./terraform-outputs";

export function missingRuntimeEnvVars(
  contract: DeploymentContract,
  env: Record<string, string | undefined> = process.env,
): string[] {
  return runtimeEnvValues(contract, {}, env)
    .filter((entry) => entry.required && !entry.value)
    .map((entry) => entry.key);
}

export function runtimeEnvValues(
  contract: DeploymentContract,
  terraformOutputs: TerraformOutputs,
  env: Record<string, string | undefined>,
): RuntimeEnvEntry[] {
  assertMcpOauthDeploymentContract(contract, env);
  const publicBaseUrl = env.OPENGENI_PUBLIC_BASE_URL ?? contract.product.publicBaseUrl;
  const mcpOauthEnabled = mcpOauthDeploymentEnabled(env);
  const entries: RuntimeEnvEntry[] = [
    envOrRequiredRuntime(
      "OPENGENI_DATABASE_URL",
      env.OPENGENI_DATABASE_URL,
      runtimeDatabaseUrlRequired(contract),
    ),
    valueEnv("OPENGENI_AUTH_REQUIRED", String(contract.access.mode === "sharedKey")),
    ...(contract.access.mode === "sharedKey"
      ? [requiredEnv("OPENGENI_ACCESS_KEY", env.OPENGENI_ACCESS_KEY)]
      : []),
    valueEnv("OPENGENI_AUTH_ALLOW_HEALTH", String(contract.access.allowUnauthenticatedHealth)),
    valueEnv("OPENGENI_AUTH_ALLOW_METRICS", String(contract.access.allowUnauthenticatedMetrics)),
    valueEnv(
      "OPENGENI_DEPLOYMENT_REVISION",
      env.OPENGENI_DEPLOYMENT_REVISION ?? env.OPENGENI_IMAGE_TAG ?? "latest",
    ),
    valueEnv("OPENGENI_PRODUCT_ACCESS_MODE", contract.product.accessMode),
    valueEnv("OPENGENI_BILLING_MODE", contract.product.billingMode),
    valueEnv(
      "OPENGENI_VERIFIED_SIGNUP_TRIAL_CREDITS_ENABLED",
      env.OPENGENI_VERIFIED_SIGNUP_TRIAL_CREDITS_ENABLED ?? "false",
    ),
    valueEnv(
      "OPENGENI_SANDBOX_WARM_BILLING_MODE",
      env.OPENGENI_SANDBOX_WARM_BILLING_MODE ?? "usage_only",
    ),
    valueEnv(
      "OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON",
      env.OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON ?? "{}",
    ),
    valueEnv(
      "OPENGENI_DOCUMENT_EMBEDDING_BILLING_MODE",
      env.OPENGENI_DOCUMENT_EMBEDDING_BILLING_MODE ?? "usage_only",
    ),
    valueEnv(
      "OPENGENI_DOCUMENT_EMBEDDING_CREDITS_ACTIVATED_AT",
      env.OPENGENI_DOCUMENT_EMBEDDING_CREDITS_ACTIVATED_AT,
    ),
    valueEnv(
      "OPENGENI_DOCUMENT_EMBEDDING_RATE_MICROS_PER_MILLION_BYTES",
      env.OPENGENI_DOCUMENT_EMBEDDING_RATE_MICROS_PER_MILLION_BYTES ?? "0",
    ),
    valueEnv("OPENGENI_ENTITLEMENTS_MODE", contract.product.entitlementsMode),
    valueEnv("OPENGENI_USAGE_LIMITS_MODE", contract.product.usageLimitsMode),
    valueEnv("OPENGENI_ANALYTICS_ENABLED", env.OPENGENI_ANALYTICS_ENABLED),
    valueEnv("OPENGENI_ANALYTICS_CONSENT_REQUIRED", env.OPENGENI_ANALYTICS_CONSENT_REQUIRED),
    valueEnv("OPENGENI_ANALYTICS_REO_CLIENT_ID", env.OPENGENI_ANALYTICS_REO_CLIENT_ID),
    valueEnv("OPENGENI_ANALYTICS_POSTHOG_PROJECT_KEY", env.OPENGENI_ANALYTICS_POSTHOG_PROJECT_KEY),
    valueEnv("OPENGENI_ANALYTICS_POSTHOG_HOST", env.OPENGENI_ANALYTICS_POSTHOG_HOST),
    valueEnv("OPENGENI_ANALYTICS_GA4_MEASUREMENT_ID", env.OPENGENI_ANALYTICS_GA4_MEASUREMENT_ID),
    valueEnv("OPENGENI_DOCUMENTATION_URL", env.OPENGENI_DOCUMENTATION_URL),
    valueEnv("OPENGENI_LEGAL_PRIVACY_POLICY_URL", env.OPENGENI_LEGAL_PRIVACY_POLICY_URL),
    valueEnv("OPENGENI_LEGAL_TERMS_OF_SERVICE_URL", env.OPENGENI_LEGAL_TERMS_OF_SERVICE_URL),
    valueEnv("OPENGENI_SUPPORT_EMAIL", env.OPENGENI_SUPPORT_EMAIL),
    valueEnv("OPENGENI_DATA_HOSTING_LOCATION", env.OPENGENI_DATA_HOSTING_LOCATION),
    valueEnv("OPENGENI_LEGAL_SUBPROCESSORS_URL", env.OPENGENI_LEGAL_SUBPROCESSORS_URL),
    valueEnv("OPENGENI_INTEGRATIONS_ENABLED", env.OPENGENI_INTEGRATIONS_ENABLED),
    valueEnv("OPENGENI_INTEGRATIONS_STATE_SECRET", env.OPENGENI_INTEGRATIONS_STATE_SECRET),
    valueEnv("OPENGENI_MCP_OAUTH_ENABLED", env.OPENGENI_MCP_OAUTH_ENABLED),
    valueEnv("OPENGENI_API_TRUSTED_PROXY_HOPS", env.OPENGENI_API_TRUSTED_PROXY_HOPS),
    valueEnv("OPENGENI_API_TRUSTED_PROXY_CIDRS", env.OPENGENI_API_TRUSTED_PROXY_CIDRS),
    valueEnv("OPENGENI_SLACK_CLIENT_ID", env.OPENGENI_SLACK_CLIENT_ID),
    valueEnv("OPENGENI_SLACK_CLIENT_SECRET", env.OPENGENI_SLACK_CLIENT_SECRET),
    valueEnv("OPENGENI_SLACK_SIGNING_SECRET", env.OPENGENI_SLACK_SIGNING_SECRET),
    valueEnv("OPENGENI_SLACK_BOT_DISPLAY_NAME", env.OPENGENI_SLACK_BOT_DISPLAY_NAME),
    valueEnv("OPENGENI_SLACK_COMMAND", env.OPENGENI_SLACK_COMMAND),
    valueEnv(
      "OPENGENI_MICROSOFT_TEAMS_TOOLS_ENABLED",
      env.OPENGENI_MICROSOFT_TEAMS_TOOLS_ENABLED ?? "false",
    ),
    valueEnv(
      "OPENGENI_MICROSOFT_TEAMS_ALLOWED_WORKSPACE_IDS",
      env.OPENGENI_MICROSOFT_TEAMS_ALLOWED_WORKSPACE_IDS,
    ),
    valueEnv("OPENGENI_MICROSOFT_DYNAMICS_CLIENT_ID", env.OPENGENI_MICROSOFT_DYNAMICS_CLIENT_ID),
    valueEnv(
      "OPENGENI_MICROSOFT_DYNAMICS_CLIENT_SECRET",
      env.OPENGENI_MICROSOFT_DYNAMICS_CLIENT_SECRET,
    ),
    valueEnv("OPENGENI_TEAMS_BOT_ENABLED", env.OPENGENI_TEAMS_BOT_ENABLED ?? "false"),
    valueEnv("OPENGENI_TEAMS_BOT_ALLOWED_TENANT_IDS", env.OPENGENI_TEAMS_BOT_ALLOWED_TENANT_IDS),
    valueEnv("OPENGENI_TEAMS_BOT_SETUP_ADMIN_IDS", env.OPENGENI_TEAMS_BOT_SETUP_ADMIN_IDS),
    valueEnv(
      "OPENGENI_TEAMS_BOT_SELF_SERVE_SETUP_ENABLED",
      env.OPENGENI_TEAMS_BOT_SELF_SERVE_SETUP_ENABLED ?? "false",
    ),
    valueEnv(
      "OPENGENI_TEAMS_WORKSPACE_ROUTING_ENABLED",
      env.OPENGENI_TEAMS_WORKSPACE_ROUTING_ENABLED ?? "false",
    ),
    valueEnv(
      "OPENGENI_ORGANIZATION_INSTRUCTIONS_ENABLED",
      env.OPENGENI_ORGANIZATION_INSTRUCTIONS_ENABLED ?? "false",
    ),
    valueEnv("OPENGENI_TEAMS_BOT_ALLOWED_CHANNEL_IDS", env.OPENGENI_TEAMS_BOT_ALLOWED_CHANNEL_IDS),
    valueEnv(
      "OPENGENI_TEAMS_BOT_ALLOWED_GROUP_CHAT_IDS",
      env.OPENGENI_TEAMS_BOT_ALLOWED_GROUP_CHAT_IDS,
    ),
    valueEnv("OPENGENI_TEAMS_BOT_CLIENT_ID", env.OPENGENI_TEAMS_BOT_CLIENT_ID),
    valueEnv("OPENGENI_TEAMS_BOT_CLIENT_SECRET", env.OPENGENI_TEAMS_BOT_CLIENT_SECRET),
    valueEnv("OPENGENI_TEAMS_BOT_TENANT_ID", env.OPENGENI_TEAMS_BOT_TENANT_ID),
    valueEnv("OPENGENI_TEAMS_APP_NAME", env.OPENGENI_TEAMS_APP_NAME),
    ...(mcpOauthEnabled
      ? [requiredEnv("OPENGENI_PUBLIC_BASE_URL", publicBaseUrl)]
      : publicBaseUrl
        ? [valueEnv("OPENGENI_PUBLIC_BASE_URL", publicBaseUrl)]
        : []),
    ...(contract.product.accessMode === "managed" ||
    (contract.product.accessMode === "configured" && contract.access.mode !== "sharedKey")
      ? [
          requiredEnv("OPENGENI_DELEGATION_SECRET", env.OPENGENI_DELEGATION_SECRET),
          // Set only while the secret rotates (docs/deployment.md).
          valueEnv("OPENGENI_DELEGATION_SECRET_PREVIOUS", env.OPENGENI_DELEGATION_SECRET_PREVIOUS),
        ]
      : []),
    valueEnv("OPENGENI_DEFAULT_FIRST_PARTY_MCP_TOOLS", env.OPENGENI_DEFAULT_FIRST_PARTY_MCP_TOOLS),
    valueEnv("OPENGENI_ALLOWED_FIRST_PARTY_MCP_TOOLS", env.OPENGENI_ALLOWED_FIRST_PARTY_MCP_TOOLS),
    ...(contract.product.accessMode === "managed"
      ? [
          requiredEnv("OPENGENI_BETTER_AUTH_SECRET", env.OPENGENI_BETTER_AUTH_SECRET),
          valueEnv(
            "OPENGENI_BETTER_AUTH_SECRET_PREVIOUS",
            env.OPENGENI_BETTER_AUTH_SECRET_PREVIOUS,
          ),
          valueEnv(
            "OPENGENI_BETTER_AUTH_SECRET_VERSIONED",
            env.OPENGENI_BETTER_AUTH_SECRET_VERSIONED,
          ),
          valueEnv(
            "OPENGENI_SIGNUP_CHALLENGE_ENABLED",
            env.OPENGENI_SIGNUP_CHALLENGE_ENABLED ?? "false",
          ),
          valueEnv(
            "OPENGENI_SIGN_IN_CHALLENGE_ENABLED",
            env.OPENGENI_SIGN_IN_CHALLENGE_ENABLED ?? "false",
          ),
          ...[
            "OPENGENI_SIGNUP_CHALLENGE_SITE_KEY",
            "OPENGENI_SIGNUP_CHALLENGE_SECRET_KEY",
            "OPENGENI_SIGNUP_CHALLENGE_HOSTNAMES",
          ].map((key) =>
            env.OPENGENI_SIGNUP_CHALLENGE_ENABLED === "true"
              ? requiredEnv(key, env[key])
              : valueEnv(key, env[key]),
          ),
          // Heedeo signup scoring: optional; inert until the operator mode is
          // not off and both keys are set. The secret key goes to the runtime
          // env Secret like the signup challenge secret, never Helm values.
          ...[
            "OPENGENI_HEEDEO_PUBLISHABLE_KEY",
            "OPENGENI_HEEDEO_SECRET_KEY",
            "OPENGENI_HEEDEO_API_URL",
            "OPENGENI_HEEDEO_SCRIPT_URL",
            "OPENGENI_HEEDEO_TIMEOUT_MS",
          ].map((key) => valueEnv(key, env[key])),
          valueEnv(
            "OPENGENI_BETTER_AUTH_TRUSTED_ORIGINS",
            env.OPENGENI_BETTER_AUTH_TRUSTED_ORIGINS ?? publicBaseUrl ?? "",
          ),
          valueEnv("OPENGENI_BETTER_AUTH_ALLOWED_HOSTS", env.OPENGENI_BETTER_AUTH_ALLOWED_HOSTS),
          valueEnv("OPENGENI_BETTER_AUTH_COOKIE_DOMAIN", env.OPENGENI_BETTER_AUTH_COOKIE_DOMAIN),
          valueEnv("OPENGENI_BETTER_AUTH_COOKIE_PREFIX", env.OPENGENI_BETTER_AUTH_COOKIE_PREFIX),
          valueEnv(
            "OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_ID",
            env.OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_ID,
          ),
          valueEnv(
            "OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_SECRET",
            env.OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_SECRET,
          ),
          valueEnv(
            "OPENGENI_MANAGED_AUTH_GITHUB_CLIENT_ID",
            env.OPENGENI_MANAGED_AUTH_GITHUB_CLIENT_ID,
          ),
          valueEnv(
            "OPENGENI_MANAGED_AUTH_GITHUB_CLIENT_SECRET",
            env.OPENGENI_MANAGED_AUTH_GITHUB_CLIENT_SECRET,
          ),
          ...MANAGED_AUTH_APPLE_ENV.map((key) => valueEnv(key, env[key])),
          ...MANAGED_AUTH_MICROSOFT_ENV.map((key) => valueEnv(key, env[key])),
          requiredEnv(
            "OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY",
            env.OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY,
          ),
          // Set only while the key is replaced (docs/deployment.md).
          valueEnv(
            "OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY_PREVIOUS",
            env.OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY_PREVIOUS,
          ),
          ...(env.OPENGENI_MANAGED_EMAIL_DELIVERY === "disabled"
            ? [valueEnv("OPENGENI_MANAGED_EMAIL_DELIVERY", "disabled")]
            : env.OPENGENI_MANAGED_EMAIL_DELIVERY === "ses"
              ? [
                  // Amazon SES with the pod's AWS identity: no stored key.
                  valueEnv("OPENGENI_MANAGED_EMAIL_DELIVERY", "ses"),
                  requiredEnv("OPENGENI_SES_REGION", env.OPENGENI_SES_REGION),
                  requiredEnv("OPENGENI_EMAIL_FROM", env.OPENGENI_EMAIL_FROM),
                  valueEnv("OPENGENI_SES_ENDPOINT_URL", env.OPENGENI_SES_ENDPOINT_URL),
                  valueEnv("OPENGENI_SES_CONFIGURATION_SET", env.OPENGENI_SES_CONFIGURATION_SET),
                ]
              : env.OPENGENI_MANAGED_EMAIL_DELIVERY === "smtp"
                ? [
                    // The operator's own relay: no Resend key, and no built-in
                    // sender, because only the operator knows what it accepts.
                    valueEnv("OPENGENI_MANAGED_EMAIL_DELIVERY", "smtp"),
                    requiredEnv("OPENGENI_SMTP_HOST", env.OPENGENI_SMTP_HOST),
                    requiredEnv("OPENGENI_EMAIL_FROM", env.OPENGENI_EMAIL_FROM),
                    ...MANAGED_EMAIL_SMTP_OPTIONAL_ENV.map((key) => valueEnv(key, env[key])),
                  ]
                : [
                    requiredEnv("OPENGENI_RESEND_API_KEY", env.OPENGENI_RESEND_API_KEY),
                    valueEnv(
                      "OPENGENI_EMAIL_FROM",
                      env.OPENGENI_EMAIL_FROM ?? "Opengeni <auth@mail.opengeni.ai>",
                    ),
                  ]),
          valueEnv(
            "OPENGENI_GITHUB_APP_MANIFEST_BASE_URL",
            env.OPENGENI_GITHUB_APP_MANIFEST_BASE_URL ?? publicBaseUrl,
          ),
          requiredEnv(
            "OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET",
            env.OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET,
          ),
          valueEnv(
            "OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET_PREVIOUS",
            env.OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET_PREVIOUS,
          ),
          requiredEnv("OPENGENI_GITHUB_APP_ID", env.OPENGENI_GITHUB_APP_ID),
          requiredEnv("OPENGENI_GITHUB_CLIENT_ID", env.OPENGENI_GITHUB_CLIENT_ID),
          requiredEnv("OPENGENI_GITHUB_CLIENT_SECRET", env.OPENGENI_GITHUB_CLIENT_SECRET),
          requiredEnv("OPENGENI_GITHUB_APP_SLUG", env.OPENGENI_GITHUB_APP_SLUG),
          requiredEnv("OPENGENI_GITHUB_APP_PRIVATE_KEY", env.OPENGENI_GITHUB_APP_PRIVATE_KEY),
          valueEnv("OPENGENI_GITHUB_REST_MCP_ENABLED", env.OPENGENI_GITHUB_REST_MCP_ENABLED),
          valueEnv(
            "OPENGENI_GITHUB_PERSONAL_OAUTH_ENABLED",
            env.OPENGENI_GITHUB_PERSONAL_OAUTH_ENABLED,
          ),
          valueEnv(
            "OPENGENI_GITHUB_PERSONAL_ALL_REPOSITORIES_ENABLED",
            env.OPENGENI_GITHUB_PERSONAL_ALL_REPOSITORIES_ENABLED,
          ),
          valueEnv(
            "OPENGENI_GITHUB_PERSONAL_OAUTH_CLIENT_ID",
            env.OPENGENI_GITHUB_PERSONAL_OAUTH_CLIENT_ID,
          ),
          valueEnv(
            "OPENGENI_GITHUB_PERSONAL_OAUTH_CLIENT_SECRET",
            env.OPENGENI_GITHUB_PERSONAL_OAUTH_CLIENT_SECRET,
          ),
          valueEnv(
            "OPENGENI_GITHUB_PERSONAL_OAUTH_SCOPES",
            env.OPENGENI_GITHUB_PERSONAL_OAUTH_SCOPES,
          ),
        ]
      : []),
    ...(contract.product.billingMode === "stripe"
      ? [
          requiredEnv("OPENGENI_STRIPE_SECRET_KEY", env.OPENGENI_STRIPE_SECRET_KEY),
          requiredEnv("OPENGENI_STRIPE_PUBLISHABLE_KEY", env.OPENGENI_STRIPE_PUBLISHABLE_KEY),
          requiredEnv("OPENGENI_STRIPE_WEBHOOK_SECRET", env.OPENGENI_STRIPE_WEBHOOK_SECRET),
          requiredEnv("OPENGENI_STRIPE_CREDITS_PRODUCT_ID", env.OPENGENI_STRIPE_CREDITS_PRODUCT_ID),
          requiredEnv("OPENGENI_MODEL_PRICING_JSON", env.OPENGENI_MODEL_PRICING_JSON),
        ]
      : []),
    ...(contract.product.entitlementsMode === "static"
      ? [requiredEnv("OPENGENI_STATIC_ENTITLEMENTS_JSON", env.OPENGENI_STATIC_ENTITLEMENTS_JSON)]
      : []),
    ...(contract.product.usageLimitsMode === "static"
      ? [requiredEnv("OPENGENI_STATIC_USAGE_LIMITS_JSON", env.OPENGENI_STATIC_USAGE_LIMITS_JSON)]
      : []),
    // A Postgres-only plan (temporal.mode=disabled) carries no Temporal
    // settings; the orchestrator itself is set through Helm values.
    ...(temporalDisabled(contract)
      ? []
      : [
          envOrRequiredRuntime(
            "OPENGENI_TEMPORAL_HOST",
            terraformOutputString(terraformOutputs, "temporal_host") ??
              platformRuntimeEnv(contract, "OPENGENI_TEMPORAL_HOST") ??
              env.OPENGENI_TEMPORAL_HOST,
            contract.temporal.mode !== "inCluster" &&
              !usesOfficialPlatformChart(contract, "temporal"),
          ),
          valueEnv(
            "OPENGENI_TEMPORAL_NAMESPACE",
            terraformOutputString(terraformOutputs, "temporal_namespace") ??
              contract.temporal.namespace,
          ),
          valueEnv(
            "OPENGENI_TEMPORAL_TASK_QUEUE",
            terraformOutputString(terraformOutputs, "temporal_task_queue") ??
              contract.temporal.taskQueue,
          ),
          valueEnv("OPENGENI_TEMPORAL_TLS_ENABLED", env.OPENGENI_TEMPORAL_TLS_ENABLED ?? "false"),
          valueEnv("OPENGENI_TEMPORAL_API_KEY", env.OPENGENI_TEMPORAL_API_KEY),
          valueEnv("OPENGENI_TEMPORAL_TLS_SERVER_NAME", env.OPENGENI_TEMPORAL_TLS_SERVER_NAME),
          valueEnv(
            "OPENGENI_TEMPORAL_TLS_ROOT_CA_CERTIFICATE_BASE64",
            compactBase64Env(env.OPENGENI_TEMPORAL_TLS_ROOT_CA_CERTIFICATE_BASE64),
          ),
          valueEnv(
            "OPENGENI_TEMPORAL_TLS_CLIENT_CERTIFICATE_BASE64",
            compactBase64Env(env.OPENGENI_TEMPORAL_TLS_CLIENT_CERTIFICATE_BASE64),
          ),
          valueEnv(
            "OPENGENI_TEMPORAL_TLS_CLIENT_PRIVATE_KEY_BASE64",
            compactBase64Env(env.OPENGENI_TEMPORAL_TLS_CLIENT_PRIVATE_KEY_BASE64),
          ),
        ]),
    envOrRequiredRuntime(
      "OPENGENI_NATS_URL",
      platformRuntimeEnv(contract, "OPENGENI_NATS_URL") ?? env.OPENGENI_NATS_URL,
      contract.nats.mode !== "inCluster" && !usesOfficialPlatformChart(contract, "nats"),
    ),
    valueEnv("OPENGENI_API_HOST", "0.0.0.0"),
    valueEnv("OPENGENI_API_PORT", "8000"),
    valueEnv("OPENGENI_SANDBOX_BACKEND", contract.sandbox.backend),
    valueEnv(
      "OPENGENI_SANDBOX_ARTIFACT_RUNTIME_ENABLED",
      env.OPENGENI_SANDBOX_ARTIFACT_RUNTIME_ENABLED ?? "false",
    ),
    valueEnv("OPENGENI_OPENAI_PROVIDER", inferredOpenAiProvider(env)),
    valueEnv(
      "OPENGENI_OPENAI_MODEL",
      env.OPENGENI_OPENAI_MODEL ?? env.OPENGENI_AZURE_OPENAI_DEPLOYMENT ?? defaultAstraModel(env),
    ),
    valueEnv(
      "OPENGENI_OPENAI_ALLOWED_MODELS",
      env.OPENGENI_OPENAI_ALLOWED_MODELS ??
        env.OPENGENI_OPENAI_MODEL ??
        env.OPENGENI_AZURE_OPENAI_DEPLOYMENT ??
        defaultOpenAiAllowedModels(env),
    ),
    valueEnv("OPENGENI_OPENAI_REASONING_EFFORT", env.OPENGENI_OPENAI_REASONING_EFFORT ?? "low"),
    valueEnv(
      "OPENGENI_OPENAI_ALLOWED_REASONING_EFFORTS",
      env.OPENGENI_OPENAI_ALLOWED_REASONING_EFFORTS ?? "low,medium,high,xhigh,max",
    ),
    valueEnv("OPENGENI_MODEL_CATALOG_SOURCE", env.OPENGENI_MODEL_CATALOG_SOURCE),
    valueEnv("OPENGENI_MODEL_COST_POLICY_JSON", env.OPENGENI_MODEL_COST_POLICY_JSON),
    valueEnv("OPENGENI_MODEL_NOTES_JSON", env.OPENGENI_MODEL_NOTES_JSON),
    valueEnv("OPENGENI_MANAGED_MODELS_JSON", env.OPENGENI_MANAGED_MODELS_JSON),
    valueEnv("OPENGENI_CREDITS_DEFAULT_MODEL", env.OPENGENI_CREDITS_DEFAULT_MODEL),
    valueEnv(
      "OPENGENI_CREDITS_DEFAULT_REASONING_EFFORT",
      env.OPENGENI_CREDITS_DEFAULT_REASONING_EFFORT,
    ),
    ...(inferredOpenAiProvider(env) === "azure"
      ? [
          env.OPENGENI_AZURE_OPENAI_BASE_URL
            ? requiredEnv("OPENGENI_AZURE_OPENAI_BASE_URL", env.OPENGENI_AZURE_OPENAI_BASE_URL)
            : requiredEnv("OPENGENI_AZURE_OPENAI_ENDPOINT", env.OPENGENI_AZURE_OPENAI_ENDPOINT),
          ...(env.OPENGENI_AZURE_OPENAI_BASE_URL && env.OPENGENI_AZURE_OPENAI_ENDPOINT
            ? [valueEnv("OPENGENI_AZURE_OPENAI_ENDPOINT", env.OPENGENI_AZURE_OPENAI_ENDPOINT)]
            : []),
          requiredEnv("OPENGENI_AZURE_OPENAI_DEPLOYMENT", env.OPENGENI_AZURE_OPENAI_DEPLOYMENT),
          ...(azureOpenAIApiVersionRequired(env)
            ? [
                requiredEnv(
                  "OPENGENI_AZURE_OPENAI_API_VERSION",
                  env.OPENGENI_AZURE_OPENAI_API_VERSION,
                ),
              ]
            : []),
          requiredEnv("OPENGENI_AZURE_OPENAI_API_KEY", env.OPENGENI_AZURE_OPENAI_API_KEY),
        ]
      : openAiKeyRequired(env)
        ? [requiredEnv("OPENGENI_OPENAI_API_KEY", env.OPENGENI_OPENAI_API_KEY)]
        : []),
    ...(env.OPENGENI_VERCEL_AI_GATEWAY_API_KEY
      ? [requiredEnv("OPENGENI_VERCEL_AI_GATEWAY_API_KEY", env.OPENGENI_VERCEL_AI_GATEWAY_API_KEY)]
      : []),
    ...(env.OPENGENI_OPENROUTER_API_KEY
      ? [requiredEnv("OPENGENI_OPENROUTER_API_KEY", env.OPENGENI_OPENROUTER_API_KEY)]
      : []),
    ...(env.OPENGENI_OPPER_API_KEY
      ? [requiredEnv("OPENGENI_OPPER_API_KEY", env.OPENGENI_OPPER_API_KEY)]
      : []),
    ...(env.OPENGENI_SKILL_IMPORT_GITHUB_TOKEN
      ? [requiredEnv("OPENGENI_SKILL_IMPORT_GITHUB_TOKEN", env.OPENGENI_SKILL_IMPORT_GITHUB_TOKEN)]
      : []),
  ];

  if (contract.objectStorage.api === "azure-blob") {
    const output = terraformOutputs.object_storage_azure_connection_string;
    const connectionStringEntry: RuntimeEnvEntry = {
      key: "OPENGENI_OBJECT_STORAGE_AZURE_CONNECTION_STRING",
      value:
        env.OPENGENI_OBJECT_STORAGE_AZURE_CONNECTION_STRING ??
        terraformOutputString(terraformOutputs, "object_storage_azure_connection_string"),
      required: true,
    };
    if (output?.sensitive) {
      connectionStringEntry.fromSensitiveTerraformOutput = "object_storage_azure_connection_string";
    }
    entries.push(
      valueEnv("OPENGENI_OBJECT_STORAGE_BACKEND", "azure-blob"),
      valueEnv(
        "OPENGENI_OBJECT_STORAGE_BUCKET",
        terraformOutputString(terraformOutputs, "object_storage_bucket") ??
          contract.objectStorage.bucket,
      ),
      connectionStringEntry,
    );
  } else if (contract.objectStorage.api === "aws-s3") {
    entries.push(
      valueEnv("OPENGENI_OBJECT_STORAGE_BACKEND", "aws-s3"),
      valueEnv(
        "OPENGENI_OBJECT_STORAGE_BUCKET",
        terraformOutputString(terraformOutputs, "object_storage_bucket") ??
          contract.objectStorage.bucket,
      ),
      valueEnv(
        "OPENGENI_OBJECT_STORAGE_REGION",
        terraformOutputString(terraformOutputs, "region") ??
          contract.runtime.region ??
          env.AWS_REGION ??
          "us-east-1",
      ),
      valueEnv("OPENGENI_OBJECT_STORAGE_FORCE_PATH_STYLE", "false"),
    );
  } else if (contract.objectStorage.api === "gcs") {
    entries.push(
      valueEnv("OPENGENI_OBJECT_STORAGE_BACKEND", "gcs"),
      valueEnv(
        "OPENGENI_OBJECT_STORAGE_BUCKET",
        terraformOutputString(terraformOutputs, "object_storage_bucket") ??
          contract.objectStorage.bucket,
      ),
      valueEnv(
        "OPENGENI_OBJECT_STORAGE_GCS_PROJECT_ID",
        terraformOutputString(terraformOutputs, "project_id") ?? env.GOOGLE_CLOUD_PROJECT,
      ),
    );
  } else if (contract.objectStorage.mode === "inCluster") {
    entries.push(
      valueEnv("OPENGENI_OBJECT_STORAGE_BACKEND", "s3-compatible"),
      valueEnv(
        "OPENGENI_OBJECT_STORAGE_BUCKET",
        terraformOutputString(terraformOutputs, "object_storage_bucket") ??
          contract.objectStorage.bucket,
      ),
      valueEnv("OPENGENI_OBJECT_STORAGE_REGION", env.OPENGENI_OBJECT_STORAGE_REGION ?? "us-east-1"),
      valueEnv(
        "OPENGENI_OBJECT_STORAGE_S3_PROVIDER",
        env.OPENGENI_OBJECT_STORAGE_S3_PROVIDER ?? "S3Compatible",
      ),
    );
  } else {
    entries.push(
      valueEnv("OPENGENI_OBJECT_STORAGE_BACKEND", "s3-compatible"),
      valueEnv(
        "OPENGENI_OBJECT_STORAGE_BUCKET",
        terraformOutputString(terraformOutputs, "object_storage_bucket") ??
          contract.objectStorage.bucket,
      ),
      requiredEnv("OPENGENI_OBJECT_STORAGE_ENDPOINT", env.OPENGENI_OBJECT_STORAGE_ENDPOINT),
      requiredEnv(
        "OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID",
        env.OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID,
      ),
      requiredEnv(
        "OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY",
        env.OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY,
      ),
      valueEnv("OPENGENI_OBJECT_STORAGE_REGION", env.OPENGENI_OBJECT_STORAGE_REGION ?? "us-east-1"),
      valueEnv(
        "OPENGENI_OBJECT_STORAGE_S3_PROVIDER",
        env.OPENGENI_OBJECT_STORAGE_S3_PROVIDER ?? "S3Compatible",
      ),
    );
  }
  if (
    (contract.objectStorage.api === "s3-compatible" || contract.objectStorage.api === "aws-s3") &&
    env.OPENGENI_OBJECT_STORAGE_INTERNAL_ENDPOINT
  ) {
    entries.push(
      valueEnv(
        "OPENGENI_OBJECT_STORAGE_INTERNAL_ENDPOINT",
        env.OPENGENI_OBJECT_STORAGE_INTERNAL_ENDPOINT,
      ),
    );
  }

  // Backend-gated sandbox env render (table-driven; replaces the single
  // modal-if). The active backend's required creds become requiredEnv (a
  // missing one surfaces in missingEnvVars); its optional passthroughs become
  // valueEnv (emitted only when set). Inactive backends contribute nothing, so
  // a daytona deployment never demands Modal creds and vice versa.
  const sandboxEnv = SANDBOX_REQUIRED_ENV[contract.sandbox.backend];
  for (const key of sandboxEnv.required) {
    entries.push(requiredEnv(key, platformRuntimeEnv(contract, key) ?? env[key]));
  }
  for (const key of sandboxEnv.optional) {
    entries.push(valueEnv(key, env[key]));
  }
  if (contract.sandbox.backend === "selfhosted") {
    for (const key of SELFHOSTED_CONTROL_PLANE_REQUIRED_ENV) {
      entries.push(requiredEnv(key, env[key]));
    }
    for (const key of SELFHOSTED_CONTROL_PLANE_LEGACY_ENV) {
      entries.push(valueEnv(key, env[key]));
    }
  }

  // sandbox workspace passthroughs (the desktop/Channel-A feature rollout). These are
  // recognized runtime env vars so a surfacing-enabled deployment carries them
  // into runtime.env, but they are valueEnv passthroughs (emitted only when set,
  // never forced into missingEnvVars): OPENGENI_STREAM_TOKEN_SECRET gracefully
  // falls back to OPENGENI_DELEGATION_SECRET when unset (config's
  // resolveStreamTokenSecret), and the rollout flags default off in
  // @opengeni/config. Explicit rollout values are carried by the generated
  // runtime Secret, whose later envFrom position makes it authoritative over
  // any non-production example ConfigMap value.
  for (const key of SANDBOX_SURFACING_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }
  for (const key of SANDBOX_LIFECYCLE_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }
  for (const key of WORKSPACE_CONTROL_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }
  for (const key of CHILD_LIFECYCLE_NOTICES_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }
  for (const key of STORED_COMMAND_OUTPUT_REDACTION_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }
  for (const key of SESSION_USAGE_LIMITS_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }
  for (const key of EVENT_TRIGGERS_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }
  for (const key of CLOUD_IDENTITY_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }
  for (const key of AGENT_CONFIG_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }
  for (const key of SLACK_WORKSPACE_ROUTING_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }
  for (const key of EXTERNAL_BROWSER_PROVIDER_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }
  for (const key of JEV_CODE_SEARCH_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }
  for (const key of WEB_SEARCH_PROVIDER_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }
  for (const key of CREDIT_MARGIN_BPS_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }
  for (const key of PAID_HOSTED_TOOLS_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }
  for (const key of API_CONNECTED_SUBSCRIPTIONS_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }
  for (const key of OUTBOUND_LOOKUP_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }
  for (const key of BEDROCK_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }
  for (const key of OUTBOUND_FETCH_PASSTHROUGH_ENV) {
    entries.push(valueEnv(key, env[key]));
  }

  return dedupeRuntimeEnv(entries);
}

function platformRuntimeEnv(contract: DeploymentContract, key: string): string | undefined {
  for (const dependency of platformDependencyPlans(contract)) {
    const value = dependency.runtimeEnv[key];
    if (value) return value;
  }
  return undefined;
}
