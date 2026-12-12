import { z } from "zod";

export const DeploymentProfileId = z.enum([
  "local-compose",
  "local-kubernetes",
  "single-node-kubernetes",
  "kubernetes-external",
  "azure-managed",
  "azure-existing-services",
  "aws-managed",
  "aws-existing-services",
  "gcp-managed",
  "gcp-existing-services",
  "preview-pr",
  "preview-branch",
  "self-contained-kubernetes",
]);
export type DeploymentProfileId = z.infer<typeof DeploymentProfileId>;

export const ProductOverlayId = z.enum(["none", "managed-saas-staging", "managed-saas-production"]);
export type ProductOverlayId = z.infer<typeof ProductOverlayId>;

export const CloudProvider = z.enum(["local", "generic", "azure", "aws", "gcp"]);
export type CloudProvider = z.infer<typeof CloudProvider>;

export const RuntimePlatform = z.enum(["docker-compose", "kubernetes"]);
export type RuntimePlatform = z.infer<typeof RuntimePlatform>;

export const DependencyMode = z.enum(["managed", "external", "inCluster", "disabled"]);
export type DependencyMode = z.infer<typeof DependencyMode>;

export const StorageApi = z.enum(["s3-compatible", "aws-s3", "azure-blob", "gcs"]);
export type StorageApi = z.infer<typeof StorageApi>;

// Mirror of `@opengeni/contracts` SandboxBackend (13 values; every member is
// additive at the end). 3-way enum parity is pinned by the SDK contract-parity
// test.
export const SandboxBackend = z.enum([
  "docker",
  "modal",
  "local",
  "none",
  "daytona",
  "runloop",
  "e2b",
  "blaxel",
  "cloudflare",
  "vercel",
  "selfhosted",
  "opensandbox",
  "compute",
]);
export type SandboxBackend = z.infer<typeof SandboxBackend>;

// Backend-gated sandbox env table — the deployment mirror of @opengeni/config's
// SANDBOX_REQUIRED_ENV. Each backend declares ONLY its own env vars: `required`
// vars are emitted as requiredEnv (and surface in requiredRuntimeEnvVars), and
// `optional` vars (operator-tunable passthroughs that may be unset) are emitted
// as valueEnv. This replaces the single hardcoded modal-if at both the
// required-env-manifest site and the runtime-env-render site (one table, two
// consumers — kept in lockstep with config's required-cred set; the parity of
// `required` here vs config's SANDBOX_REQUIRED_ENV is asserted in the tests).
export type SandboxEnvBackendSpec = {
  required: readonly string[];
  optional: readonly string[];
};

export const SANDBOX_REQUIRED_ENV: Record<SandboxBackend, SandboxEnvBackendSpec> = {
  docker: { required: [], optional: [] },
  local: { required: [], optional: [] },
  none: { required: [], optional: [] },
  modal: {
    required: [
      "OPENGENI_MODAL_APP_NAME",
      "OPENGENI_MODAL_TOKEN_ID",
      "OPENGENI_MODAL_TOKEN_SECRET",
      "OPENGENI_MODAL_TIMEOUT_SECONDS",
    ],
    optional: [
      "OPENGENI_MODAL_ENVIRONMENT",
      "OPENGENI_MODAL_IMAGE_REF",
      "OPENGENI_MODAL_IMAGE_REGISTRY_SECRET",
      "OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS",
      "OPENGENI_MODAL_SANDBOX_CPU",
      "OPENGENI_MODAL_SANDBOX_MEMORY_MIB",
      "OPENGENI_MODAL_SANDBOX_CPU_LIMIT",
      "OPENGENI_MODAL_SANDBOX_MEMORY_LIMIT_MIB",
      "OPENGENI_MODAL_UNPAID_SANDBOX_CPU_LIMIT",
      "OPENGENI_MODAL_UNPAID_SANDBOX_MEMORY_LIMIT_MIB",
      "OPENGENI_MODAL_UNPAID_OUTBOUND_CIDR_ALLOWLIST",
      "OPENGENI_MODAL_UNPAID_OUTBOUND_DOMAIN_ALLOWLIST",
      "OPENGENI_MODAL_REGIONS",
      "OPENGENI_MODAL_WORKSPACE_PERSISTENCE",
      "OPENGENI_SANDBOX_ROTATION_BATCH_SIZE",
      "OPENGENI_SANDBOX_ROTATION_LEAD_MS",
    ],
  },
  daytona: {
    required: ["OPENGENI_DAYTONA_API_KEY"],
    optional: [
      "OPENGENI_DAYTONA_API_URL",
      "OPENGENI_DAYTONA_TARGET",
      "OPENGENI_DAYTONA_IMAGE",
      "OPENGENI_DAYTONA_SNAPSHOT_NAME",
    ],
  },
  runloop: {
    required: ["OPENGENI_RUNLOOP_API_KEY"],
    optional: [
      "OPENGENI_RUNLOOP_BASE_URL",
      "OPENGENI_RUNLOOP_BLUEPRINT_NAME",
      "OPENGENI_RUNLOOP_BLUEPRINT_ID",
    ],
  },
  e2b: {
    required: ["OPENGENI_E2B_API_KEY"],
    optional: [
      "OPENGENI_E2B_DOMAIN",
      "OPENGENI_E2B_API_URL",
      "OPENGENI_E2B_SANDBOX_URL",
      "OPENGENI_E2B_TEMPLATE",
    ],
  },
  blaxel: {
    required: ["OPENGENI_BLAXEL_API_KEY"],
    optional: ["OPENGENI_BLAXEL_IMAGE", "OPENGENI_BLAXEL_REGION"],
  },
  cloudflare: {
    required: ["OPENGENI_CLOUDFLARE_WORKER_URL"],
    optional: ["OPENGENI_CLOUDFLARE_API_KEY"],
  },
  vercel: {
    required: ["OPENGENI_VERCEL_TOKEN", "OPENGENI_VERCEL_PROJECT_ID"],
    optional: ["OPENGENI_VERCEL_TEAM_ID", "OPENGENI_VERCEL_RUNTIME"],
  },
  opensandbox: {
    required: [
      "OPENGENI_OPENSANDBOX_BASE_URL",
      "OPENGENI_OPENSANDBOX_API_KEY",
      "OPENGENI_OPENSANDBOX_IMAGE",
    ],
    optional: [
      "OPENGENI_OPENSANDBOX_TTL_SECONDS",
      "OPENGENI_OPENSANDBOX_USE_SERVER_PROXY",
      "OPENGENI_OPENSANDBOX_SIGNED_ENDPOINTS",
      "OPENGENI_OPENSANDBOX_SIGNED_ENDPOINT_TTL_SECONDS",
      "OPENGENI_OPENSANDBOX_CHANNEL_B_PUBLIC_BASE_URL",
      "OPENGENI_OPENSANDBOX_INTERACTION_FRAME_PROXY",
      "OPENGENI_OPENSANDBOX_POOL_REF",
    ],
  },
  // selfhosted carries NO per-backend creds — the user's own machine is reached
  // over the agent's enrollment; the enrollment-signing + relay-token secrets are
  // deployment-level (a runtime secret), not per-active-backend required creds.
  selfhosted: { required: [], optional: [] },
  // compute also relies on the deployment-level Connected Machine plane.
  compute: {
    required: ["OPENGENI_COMPUTE_API_URL", "OPENGENI_COMPUTE_API_KEY"],
    optional: [
      "OPENGENI_COMPUTE_IMAGE",
      "OPENGENI_COMPUTE_DESKTOP_IMAGE",
      "OPENGENI_COMPUTE_VCPUS",
      "OPENGENI_COMPUTE_MEMORY_MIB",
      "OPENGENI_COMPUTE_MEMORY_REQUEST_MIB",
      "OPENGENI_COMPUTE_CPU_REQUEST_MILLIS",
      "OPENGENI_COMPUTE_DISK_MIB",
      "OPENGENI_COMPUTE_LINK_URL",
      "OPENGENI_COMPUTE_AGENT_READY_TIMEOUT_MS",
    ],
  },
};

// sandbox workspace runtime env (the desktop/Channel-A feature rollout). These are
// recognized by the runtime-artifacts generator so a surfacing-enabled
// deployment (e.g. preview) carries them into the opengeni-runtime secret, but
// they are all passthroughs (emitted only when set) — none are required, so
// they never enter missingEnvVars:
//   - OPENGENI_STREAM_TOKEN_SECRET: HMAC secret minting scoped desktop stream
//     tokens; falls back to OPENGENI_DELEGATION_SECRET when unset.
//   - rollout flags default off in @opengeni/config. Generated deployment
//     artifacts carry explicit operator values in the runtime Secret; the
//     Secret is the authoritative managed-production source because it is the
//     final envFrom source for API and worker workloads.
//   - OPENGENI_MODAL_IMAGE_REF is also a modal-backend optional passthrough; Helm
//     desktop.imageRef is the digest pin that overwrites it for Modal Computer/Browser.
export const SANDBOX_SURFACING_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_STREAM_TOKEN_SECRET",
  "OPENGENI_STREAM_CONTROL_ENABLED",
  "OPENGENI_SANDBOX_OWNERSHIP_ENABLED",
  "OPENGENI_SANDBOX_LAZY_PROVISION",
  "OPENGENI_RIG_VERIFICATION_LEASE_OWNERSHIP_ENABLED",
  "OPENGENI_SANDBOX_DESKTOP_ENABLED",
];

/** Provider-neutral lease/snapshot lifecycle knobs. These must render for every
 * backend rather than being accidentally gated behind the Modal credential
 * table. */
export const SANDBOX_LIFECYCLE_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_SANDBOX_IDLE_GRACE_MS",
  "OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS",
  "OPENGENI_SANDBOX_VIEWER_IDLE_DRAIN_MS",
  "OPENGENI_SANDBOX_LEASE_REAPER_PERIOD_MS",
  "OPENGENI_SANDBOX_LEASE_TTL_MS",
  "OPENGENI_SANDBOX_LEASE_WARMING_TTL_MS",
  "OPENGENI_SANDBOX_SNAPSHOT_INTERVAL_MS",
  "OPENGENI_SANDBOX_SNAPSHOT_TIMEOUT_MS",
  "OPENGENI_SANDBOX_DRAIN_SNAPSHOT_TIMEOUT_MS",
  "OPENGENI_SANDBOX_DRAIN_PROVIDER_SNAPSHOT_TIMEOUT_MS",
  "OPENGENI_SANDBOX_VIEWER_HOLDER_TTL_MS",
  "OPENGENI_SANDBOX_INTERACTION_HOLDER_TTL_MS",
  "OPENGENI_SANDBOX_WARMING_TIMEOUT_MS",
  "OPENGENI_SANDBOX_DIRECT_OPERATION_DEADLINE_MS",
  "OPENGENI_SANDBOX_DIRECT_OPERATION_FAILURE_WINDOW_MS",
];

/** Optional request-admission tuning for the API. The workspace control-prefix
 * budget bounds how long one HTTP-originated session/workspace mutation waits
 * to enter `workspace_inference_controls` before the retryable 503; it is
 * validated at boot by @opengeni/config (positive integer ms, default 20000)
 * and is a valueEnv passthrough, emitted only when set. */
export const WORKSPACE_CONTROL_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS",
];

/** Child lifecycle notices rollout flag (API + both workers). Default off in
 * @opengeni/config; a valueEnv passthrough emitted only when set. Enable only
 * once the whole fleet runs an image that understands the new
 * `session_system_updates` kinds (an old worker throws on an unknown kind). */
export const CHILD_LIFECYCLE_NOTICES_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_CHILD_LIFECYCLE_NOTICES_ENABLED",
];

/** Stored command output redaction (API + both workers). Default off in
 * @opengeni/config; a valueEnv passthrough emitted only when set. Enable only
 * once no image from before secret output redaction can run or be rolled
 * back to (it rejects a replayed frame a newer image stored redacted). */
export const STORED_COMMAND_OUTPUT_REDACTION_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_STORED_COMMAND_OUTPUT_REDACTION_ENABLED",
];

/** Per-task usage limit producer flag (API + both workers). Default
 * off in @opengeni/config; a valueEnv passthrough emitted only when set.
 * Persisted limits are enforced regardless; enable only after every consumer
 * (API, workers, web, SDK/React, embedded hosts) understands the new stop. */
export const SESSION_USAGE_LIMITS_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_SESSION_USAGE_LIMITS_ENABLED",
];

/** Event triggers for automations (API + both workers). Default off in
 * @opengeni/config; a valueEnv passthrough emitted only when set. Enable only
 * after every API and worker image understands the `event` run trigger.
 * OPENGENI_WEBHOOK_BASE_URL is the public address webhooks are sent to when it
 * is not OPENGENI_PUBLIC_BASE_URL.
 * OPENGENI_AUTOMATION_MAX_CHAIN_DEPTH caps chains of automations waking each
 * other (default 3). */
export const EVENT_TRIGGERS_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_EVENT_TRIGGERS_ENABLED",
  "OPENGENI_WEBHOOK_BASE_URL",
  "OPENGENI_AUTOMATION_MAX_CHAIN_DEPTH",
];

/** Workspace cloud identities (docs/credentials.md#cloud-identities), on the
 * API and workers; valueEnv passthroughs emitted only when set. The external-ID
 * AWS role opt-in, and a private install's public issuer location. */
export const CLOUD_IDENTITY_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED",
  "OPENGENI_IDENTITY_ISSUER_URL",
  "OPENGENI_IDENTITY_ISSUER_BUCKET",
];

/** Agent configuration rollout switches (sessions.agent_config, migration
 * 0559). Both default off in @opengeni/config; valueEnv passthroughs emitted
 * only when set. Enable admission only after every worker runs a 0559-aware
 * image; the default-for-new-sessions switch then turns omitted-`agent` new
 * sessions into `{ capabilities: "all" }`. */
export const AGENT_CONFIG_PASSTHROUGH_ENV: readonly string[] = [];

/** Per-channel and per-DM Slack workspace routing. Default ON in
 * @opengeni/config; a valueEnv passthrough emitted only when set, so an unset
 * key leaves that default alone rather than forcing it off. Turning it OFF is
 * now the deployment decision: with `false` the routing resolver
 * short-circuits to the installation's own workspace before any routing
 * read. */
export const SLACK_WORKSPACE_ROUTING_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_SLACK_WORKSPACE_ROUTING_ENABLED",
];

/** Optional remote-browser authorities and launch policy. These remain API
 * runtime secrets/settings; browserd receives only a per-session private
 * transport envelope over its placement-local control channel. */
export const EXTERNAL_BROWSER_PROVIDER_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_BROWSERBASE_API_KEY",
  "OPENGENI_KERNEL_API_KEY",
  "OPENGENI_KERNEL_ENDPOINT",
  "OPENGENI_KERNEL_BROWSER_TIMEOUT_SECONDS",
  "OPENGENI_KERNEL_BROWSER_STEALTH",
];

/** Shared decision settings plus legacy Jev code-search compatibility. Keys are
 * server runtime secrets, never sandbox environment. Keep the historical export
 * name for deployment consumers; the same allowlist serves both callers. */
export const JEV_CODE_SEARCH_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_DECISION_MODEL_PROVIDER",
  "OPENGENI_DECISION_MODEL_ID",
  "OPENGENI_DECISION_MODEL_API_KEY",
  "OPENGENI_DECISION_MODEL_BASE_URL",
  "OPENGENI_DECISION_MODEL_ENDPOINT",
  "OPENGENI_DECISION_MODEL_AUTH",
  "OPENGENI_TOOL_SEARCH_LOAD_THRESHOLD",
  "OPENGENI_JEV_API_KEY",
  "OPENGENI_JEV_BASE_URL",
  "OPENGENI_JEV_MODEL",
  "OPENGENI_JEV_REQUEST_TIMEOUT_MS",
  "OPENGENI_CODE_SEARCH_MODE",
];

/** Provider-agnostic web search (`web_search` / `web_fetch` agent tools).
 * Keys are server runtime secrets: the worker calls the provider and the keys
 * never reach a sandbox. Unset keeps the tools off. Mirrors
 * `webSearchEnvironmentVariables()` in @opengeni/config. */
export const WEB_SEARCH_PROVIDER_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_WEB_SEARCH_PROVIDER",
  "OPENGENI_WEB_FETCH_PROVIDER",
  "OPENGENI_WEB_SEARCH_PREFER",
  "OPENGENI_WEB_SEARCH_PRICING_JSON",
  "OPENGENI_WEB_SEARCH_REQUEST_TIMEOUT_MS",
  "OPENGENI_WEB_TINYFISH_API_KEY",
  "OPENGENI_WEB_TINYFISH_BASE_URL",
  "OPENGENI_WEB_PARALLEL_API_KEY",
  "OPENGENI_WEB_PARALLEL_BASE_URL",
  "OPENGENI_WEB_PERPLEXITY_API_KEY",
  "OPENGENI_WEB_PERPLEXITY_BASE_URL",
  "OPENGENI_WEB_EXA_API_KEY",
  "OPENGENI_WEB_EXA_BASE_URL",
  "OPENGENI_WEB_TAVILY_API_KEY",
  "OPENGENI_WEB_TAVILY_BASE_URL",
  "OPENGENI_WEB_FIRECRAWL_API_KEY",
  "OPENGENI_WEB_FIRECRAWL_BASE_URL",
  "OPENGENI_WEB_BRAVE_API_KEY",
  "OPENGENI_WEB_BRAVE_BASE_URL",
  "OPENGENI_WEB_JINA_API_KEY",
  "OPENGENI_WEB_JINA_BASE_URL",
  "OPENGENI_WEB_SEARXNG_API_KEY",
  "OPENGENI_WEB_SEARXNG_BASE_URL",
  "OPENGENI_WEB_SEARCH_API_KEY",
  "OPENGENI_WEB_SEARCH_BASE_URL",
  "OPENGENI_WEB_FETCH_API_KEY",
  "OPENGENI_WEB_FETCH_BASE_URL",
  "OPENGENI_WEB_SEARCH_PROVIDER_MODE",
];

/** Optional deployment-wide margin for provider-rate credit charges. */
export const CREDIT_MARGIN_BPS_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_CREDIT_MARGIN_BPS_OVERRIDE",
];

/** Optional switch for credit billing of provider-hosted tools (default on). */
export const PAID_HOSTED_TOOLS_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_PAID_HOSTED_TOOLS_CREDIT_BILLING",
];

/** Operator opt-in for API-origin use of connected subscriptions (default off). */
export const API_CONNECTED_SUBSCRIPTIONS_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_API_CONNECTED_SUBSCRIPTIONS_ENABLED",
];

/** Operator switches for the API's two public lookups (both default on in
 * @opengeni/config): the public MCP registry search and the desktop release
 * lookup on the release host. valueEnv passthroughs emitted only when set, so
 * an unset deploy env leaves the defaults. See docs/deployment.md "Outbound
 * lookups". */
export const OUTBOUND_LOOKUP_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_MCP_REGISTRY_DISCOVERY_ENABLED",
  "OPENGENI_DESKTOP_RELEASE_LOOKUP_ENABLED",
];

/** Amazon Bedrock (docs/amazon-bedrock.md). None is a secret: AWS credentials
 * come from the pod's identity (IRSA, EKS Pod Identity), never from this env. */
export const BEDROCK_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_BEDROCK_REGION",
  "OPENGENI_BEDROCK_ENDPOINT_URL",
  "OPENGENI_BEDROCK_MODELS",
  "OPENGENI_BEDROCK_MODEL_DISCOVERY",
  "OPENGENI_BEDROCK_ATTRIBUTION_ROLE_ARN",
];

/** Operator switches for outbound requests to hosts the operator did not
 * configure (both default on in @opengeni/config): public Skill search and
 * import (skills.sh, api.github.com), read by the API and the workers, and the
 * API's image fetches for the console (image proxy, sidebar link icons, custom
 * MCP server icons). valueEnv passthroughs emitted only when set, so an unset
 * deploy env leaves the defaults. See docs/deployment.md "Outbound lookups". */
export const OUTBOUND_FETCH_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_PUBLIC_SKILL_SOURCES_ENABLED",
  "OPENGENI_REMOTE_IMAGE_FETCH_ENABLED",
];

/** Profiles without Terraform deploy reviewed Helm values files and never
 * render runtime.env, so they forward a set outbound-fetch or outbound-lookup
 * switch as a Helm `config.` value instead. The value is normalized to
 * `true`/`false` (the
 * spellings @opengeni/config accepts) so the generated command stays a plain
 * literal; anything else stops the plan instead of reaching the boot check. */
function outboundFetchHelmValueArgs(env: Record<string, string | undefined>): string {
  let args = "";
  for (const key of [...OUTBOUND_FETCH_PASSTHROUGH_ENV, ...OUTBOUND_LOOKUP_PASSTHROUGH_ENV]) {
    const raw = env[key];
    if (raw === undefined || raw.trim() === "") continue;
    const normalized = raw.trim().toLowerCase();
    let value: "true" | "false";
    if (["true", "1", "yes", "y", "on"].includes(normalized)) value = "true";
    else if (["false", "0", "no", "n", "off"].includes(normalized)) value = "false";
    else throw new Error(`${key} must be true or false, got ${JSON.stringify(raw)}`);
    args += ` --set-string config.${key}=${value}`;
  }
  return args;
}

/** A Bedrock-only deployment needs no OpenAI key; one that sets it still passes it. */
function openAiKeyRequired(env: Record<string, string | undefined>): boolean {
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

/** Public workspace MCP OAuth rollout settings. The enable switch is
 * deployment-sensitive because OAuth needs a canonical managed/local human
 * session and one stable public issuer origin. */
export const MCP_OAUTH_PASSTHROUGH_ENV: readonly string[] = ["OPENGENI_MCP_OAUTH_ENABLED"];

/** Request-source trust for every API rate limit and auth session record.
 * Unset means forwarded client addresses are ignored; a deployment behind a
 * fixed, direct-access-blocked proxy chain declares its exact hop count. */
export const API_REQUEST_SOURCE_PASSTHROUGH_ENV: readonly string[] = [
  "OPENGENI_API_TRUSTED_PROXY_HOPS",
  "OPENGENI_API_TRUSTED_PROXY_CIDRS",
];

/** Generation would drop the retired MCP-only name without a trace, and the
 * runtime would then key every client on the proxy peer. "0" already means
 * the default, so only a value that asked for forwarded-address trust fails. */
function assertNoRetiredTrustedProxyHops(env: Record<string, string | undefined>): void {
  const retired = env.OPENGENI_MCP_OAUTH_TRUSTED_PROXY_HOPS?.trim();
  if (retired && retired !== "0") {
    throw new Error(
      "OPENGENI_MCP_OAUTH_TRUSTED_PROXY_HOPS was renamed to OPENGENI_API_TRUSTED_PROXY_HOPS, which now sets the client address for every API rate limit and auth session; rename the variable",
    );
  }
}

/** Control-plane secrets needed for a complete Connected Machine deployment.
 * The config layer permits graceful degradation when these are absent; a
 * deployment whose primary backend is selfhosted cannot. Each NATS component
 * (API, workers, artifact outbox dispatcher) has its own login, the auth
 * callout seals its traffic with an xkey, and the API and workers sign the RPCs
 * they send to machine agents. */
export const SELFHOSTED_CONTROL_PLANE_REQUIRED_ENV: readonly string[] = [
  "OPENGENI_ENROLLMENT_SIGNING_SECRET",
  "OPENGENI_STREAM_TOKEN_SECRET",
  "OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED",
  "OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY",
  "OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD",
  "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED",
  "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY",
  "OPENGENI_NATS_API_PASSWORD",
  "OPENGENI_NATS_WORKER_PASSWORD",
  "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD",
  "OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY",
];

/** The shared control login that predates per-component NATS users. It is
 * passed through while a deployment migrates and can be removed afterwards. */
export const SELFHOSTED_CONTROL_PLANE_LEGACY_ENV: readonly string[] = [
  "OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD",
];

export const SecretDeliveryMode = z.enum([
  "envFile",
  "kubernetesSecret",
  "externalSecrets",
  "vault",
  "azureKeyVault",
  "awsSecretsManager",
  "gcpSecretManager",
]);
export type SecretDeliveryMode = z.infer<typeof SecretDeliveryMode>;

export const ObservabilityBackend = z.enum([
  "none",
  "otel",
  "grafanaLgtm",
  "azureMonitor",
  "awsManaged",
  "gcpManaged",
  "prometheusGrafana",
  "datadog",
  "honeycomb",
  "customerProvided",
]);
export type ObservabilityBackend = z.infer<typeof ObservabilityBackend>;

export const AccessMode = z.enum(["disabled", "sharedKey", "externalGateway"]);
export type AccessMode = z.infer<typeof AccessMode>;

export const ProductAccessMode = z.enum(["local", "configured", "managed"]);
export type ProductAccessMode = z.infer<typeof ProductAccessMode>;

export const ProductBillingMode = z.enum(["disabled", "stripe"]);
export type ProductBillingMode = z.infer<typeof ProductBillingMode>;

export const ProductEntitlementsMode = z.enum(["none", "static", "managed"]);
export type ProductEntitlementsMode = z.infer<typeof ProductEntitlementsMode>;

export const ProductUsageLimitsMode = z.enum(["none", "static", "managed"]);
export type ProductUsageLimitsMode = z.infer<typeof ProductUsageLimitsMode>;

export const SecretRef = z.object({
  name: z.string().min(1),
  key: z.string().min(1).optional(),
});
export type SecretRef = z.infer<typeof SecretRef>;

export const ExternalServiceRef = z.object({
  endpoint: z.string().min(1).optional(),
  secretRef: SecretRef.optional(),
  tlsSecretRef: SecretRef.optional(),
  notes: z.string().min(1).optional(),
});
export type ExternalServiceRef = z.infer<typeof ExternalServiceRef>;

export const ManagedServiceRef = z.object({
  provider: CloudProvider.exclude(["local"]),
  resourceGroup: z.string().min(1).optional(),
  resourceName: z.string().min(1).optional(),
  sku: z.string().min(1).optional(),
  notes: z.string().min(1).optional(),
});
export type ManagedServiceRef = z.infer<typeof ManagedServiceRef>;

export const RuntimeSpec = z.object({
  platform: RuntimePlatform,
  cloud: CloudProvider,
  namespace: z.string().min(1).optional(),
  region: z.string().min(1).optional(),
  imageRegistry: z.string().min(1).optional(),
  releaseName: z.string().min(1).default("opengeni"),
});
export type RuntimeSpec = z.infer<typeof RuntimeSpec>;

export const DatabaseSpec = z.object({
  mode: DependencyMode.exclude(["disabled"]),
  engine: z.literal("postgres"),
  pgvectorRequired: z.boolean().default(true),
  external: ExternalServiceRef.optional(),
  managed: ManagedServiceRef.optional(),
});
export type DatabaseSpec = z.infer<typeof DatabaseSpec>;

export const TemporalSpec = z.object({
  // "disabled" is valid only with orchestrator.backend=postgres (a Postgres-only
  // install); the contract refinement enforces that.
  mode: DependencyMode,
  namespace: z.string().min(1).default("default"),
  taskQueue: z.string().min(1).default("opengeni-runs-ts"),
  external: ExternalServiceRef.optional(),
  managed: ManagedServiceRef.optional(),
});
export type TemporalSpec = z.infer<typeof TemporalSpec>;

export const OrchestratorBackend = z.enum(["temporal", "postgres"]);
export type OrchestratorBackend = z.infer<typeof OrchestratorBackend>;

export const OrchestratorDrain = z.enum(["auto", "true", "false"]);
export type OrchestratorDrain = z.infer<typeof OrchestratorDrain>;

// OPENGENI_ORCHESTRATOR / OPENGENI_ORCHESTRATOR_DRAIN (docs/postgres-orchestrator.md).
// Absent means the Temporal orchestrator with drain auto, exactly as before.
export const OrchestratorSpec = z.object({
  backend: OrchestratorBackend.default("temporal"),
  drain: OrchestratorDrain.default("auto"),
});
export type OrchestratorSpec = z.infer<typeof OrchestratorSpec>;

export const NatsSpec = z.object({
  mode: DependencyMode.exclude(["managed", "disabled"]),
  external: ExternalServiceRef.optional(),
});
export type NatsSpec = z.infer<typeof NatsSpec>;

export const ObjectStorageSpec = z.object({
  mode: DependencyMode.exclude(["disabled"]),
  api: StorageApi,
  bucket: z.string().min(1),
  external: ExternalServiceRef.optional(),
  managed: ManagedServiceRef.optional(),
});
export type ObjectStorageSpec = z.infer<typeof ObjectStorageSpec>;

export const SecretsSpec = z.object({
  mode: SecretDeliveryMode,
  external: ExternalServiceRef.optional(),
});
export type SecretsSpec = z.infer<typeof SecretsSpec>;

export const IngressSpec = z.object({
  enabled: z.boolean().default(true),
  tls: z.boolean().default(true),
  sseTimeoutSeconds: z.number().int().positive().default(3600),
  external: ExternalServiceRef.optional(),
});
export type IngressSpec = z.infer<typeof IngressSpec>;

export const ObservabilitySpec = z.object({
  backend: ObservabilityBackend,
  requireTraces: z.boolean().default(true),
  requireMetrics: z.boolean().default(true),
  requireStructuredLogs: z.boolean().default(true),
  external: ExternalServiceRef.optional(),
});
export type ObservabilitySpec = z.infer<typeof ObservabilitySpec>;

export const AccessSpec = z.object({
  mode: AccessMode,
  allowUnauthenticatedHealth: z.boolean().default(true),
  allowUnauthenticatedMetrics: z.boolean().default(false),
  external: ExternalServiceRef.optional(),
});
export type AccessSpec = z.infer<typeof AccessSpec>;

export const ProductPostureSpec = z.object({
  accessMode: ProductAccessMode,
  billingMode: ProductBillingMode.default("disabled"),
  entitlementsMode: ProductEntitlementsMode.default("none"),
  usageLimitsMode: ProductUsageLimitsMode.default("none"),
  publicBaseUrl: z.string().url().optional(),
});
export type ProductPostureSpec = z.infer<typeof ProductPostureSpec>;

export const SandboxSpec = z.object({
  backend: SandboxBackend,
  preparationProfiles: z.array(z.enum(["none", "azure", "github"])).default(["none"]),
  envAllowlist: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).default([]),
});
export type SandboxSpec = z.infer<typeof SandboxSpec>;

export const BackupSpec = z.object({
  postgresRequired: z.boolean().default(true),
  objectStorageRequired: z.boolean().default(true),
  restoreDrillRequired: z.boolean().default(true),
});
export type BackupSpec = z.infer<typeof BackupSpec>;

export const DeploymentContract = z
  .object({
    profile: DeploymentProfileId,
    runtime: RuntimeSpec,
    database: DatabaseSpec,
    temporal: TemporalSpec,
    orchestrator: OrchestratorSpec.optional(),
    nats: NatsSpec,
    objectStorage: ObjectStorageSpec,
    secrets: SecretsSpec,
    ingress: IngressSpec,
    access: AccessSpec,
    product: ProductPostureSpec,
    observability: ObservabilitySpec,
    sandbox: SandboxSpec,
    backups: BackupSpec.default({
      postgresRequired: true,
      objectStorageRequired: true,
      restoreDrillRequired: true,
    }),
  })
  .superRefine((contract, ctx) => {
    if (contract.runtime.platform === "kubernetes" && !contract.runtime.namespace) {
      ctx.addIssue({
        code: "custom",
        path: ["runtime", "namespace"],
        message: "Kubernetes deployments require runtime.namespace",
      });
    }
    if (contract.runtime.platform === "docker-compose" && contract.runtime.cloud !== "local") {
      ctx.addIssue({
        code: "custom",
        path: ["runtime", "cloud"],
        message: "docker-compose deployments must use the local cloud target",
      });
    }
    if (contract.profile.startsWith("azure") && contract.runtime.cloud !== "azure") {
      ctx.addIssue({
        code: "custom",
        path: ["runtime", "cloud"],
        message: "Azure profiles require runtime.cloud=azure",
      });
    }
    if (contract.profile.startsWith("aws") && contract.runtime.cloud !== "aws") {
      ctx.addIssue({
        code: "custom",
        path: ["runtime", "cloud"],
        message: "AWS profiles require runtime.cloud=aws",
      });
    }
    if (contract.profile.startsWith("gcp") && contract.runtime.cloud !== "gcp") {
      ctx.addIssue({
        code: "custom",
        path: ["runtime", "cloud"],
        message: "GCP profiles require runtime.cloud=gcp",
      });
    }
    if (contract.profile.startsWith("preview") && contract.runtime.platform !== "kubernetes") {
      ctx.addIssue({
        code: "custom",
        path: ["runtime", "platform"],
        message: "Preview profiles require Kubernetes runtime",
      });
    }
    if (contract.ingress.enabled && contract.access.mode === "disabled") {
      ctx.addIssue({
        code: "custom",
        path: ["access", "mode"],
        message: "ingress-enabled deployments require shared-key auth or an external gateway",
      });
    }
    if (contract.product.billingMode === "stripe" && contract.product.accessMode !== "managed") {
      ctx.addIssue({
        code: "custom",
        path: ["product", "billingMode"],
        message: "Stripe billing requires product.accessMode=managed",
      });
    }
    if (contract.product.accessMode === "managed" && !contract.product.publicBaseUrl) {
      ctx.addIssue({
        code: "custom",
        path: ["product", "publicBaseUrl"],
        message: "managed product access requires product.publicBaseUrl",
      });
    }
    requireModeReference(
      ctx,
      ["database"],
      contract.database.mode,
      contract.database.external,
      contract.database.managed,
    );
    requireModeReference(
      ctx,
      ["temporal"],
      contract.temporal.mode,
      contract.temporal.external,
      contract.temporal.managed,
    );
    if (contract.temporal.mode === "disabled" && contract.orchestrator?.backend !== "postgres") {
      ctx.addIssue({
        code: "custom",
        path: ["temporal", "mode"],
        message:
          "temporal.mode=disabled requires orchestrator.backend=postgres; the Temporal orchestrator needs a Temporal endpoint",
      });
    }
    requireModeReference(
      ctx,
      ["objectStorage"],
      contract.objectStorage.mode,
      contract.objectStorage.external,
      contract.objectStorage.managed,
    );
    if (contract.nats.mode === "external" && !contract.nats.external) {
      ctx.addIssue({
        code: "custom",
        path: ["nats", "external"],
        message: "external NATS requires an external service reference",
      });
    }
    if (
      contract.objectStorage.api === "azure-blob" &&
      contract.objectStorage.mode !== "managed" &&
      contract.runtime.cloud !== "azure"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["objectStorage", "api"],
        message: "azure-blob storage is only valid for Azure managed/reference deployments",
      });
    }
    if (
      contract.objectStorage.api === "aws-s3" &&
      !["aws", "generic"].includes(contract.runtime.cloud)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["objectStorage", "api"],
        message: "aws-s3 storage is only valid for AWS or generic Kubernetes deployments",
      });
    }
    if (
      contract.objectStorage.api === "gcs" &&
      !["gcp", "generic"].includes(contract.runtime.cloud)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["objectStorage", "api"],
        message: "gcs storage is only valid for GCP or generic Kubernetes deployments",
      });
    }
  });
export type DeploymentContract = z.infer<typeof DeploymentContract>;

export function contractForProfile(
  profile: DeploymentProfileId,
  overlay: ProductOverlayId = "none",
  env: Record<string, string | undefined> = process.env,
): DeploymentContract {
  return applyOrchestratorEnv(applyProductOverlay(deploymentProfiles[profile], overlay, env), env);
}

/**
 * Applies OPENGENI_ORCHESTRATOR and OPENGENI_ORCHESTRATOR_DRAIN to a contract.
 * Unset (or temporal with drain auto) returns the contract unchanged. With the
 * Postgres orchestrator, Temporal stays in the plan only while the processes
 * would still run it to drain old work: drain true, or drain auto with
 * OPENGENI_TEMPORAL_HOST set (the same rule the runtime applies). Otherwise
 * the plan has no Temporal dependency, checks or settings.
 */
export function applyOrchestratorEnv(
  contract: DeploymentContract,
  env: Record<string, string | undefined> = process.env,
): DeploymentContract {
  const backendInput = env.OPENGENI_ORCHESTRATOR?.trim() || undefined;
  const drainInput = env.OPENGENI_ORCHESTRATOR_DRAIN?.trim().toLowerCase() || undefined;
  if (!backendInput && !drainInput) return contract;
  const backend = OrchestratorBackend.safeParse(backendInput ?? "temporal");
  if (!backend.success) {
    throw new Error(
      `OPENGENI_ORCHESTRATOR must be temporal or postgres, got ${JSON.stringify(backendInput)}`,
    );
  }
  const drain = OrchestratorDrain.safeParse(drainInput ?? "auto");
  if (!drain.success) {
    throw new Error(
      `OPENGENI_ORCHESTRATOR_DRAIN must be auto, true or false, got ${JSON.stringify(drainInput)}`,
    );
  }
  if (backend.data === "temporal" && drain.data === "auto") return contract;
  const keepsTemporal =
    backend.data === "temporal" ||
    drain.data === "true" ||
    (drain.data === "auto" && Boolean(env.OPENGENI_TEMPORAL_HOST?.trim()));
  return parseDeploymentContract({
    ...contract,
    orchestrator: { backend: backend.data, drain: drain.data },
    temporal: keepsTemporal
      ? contract.temporal
      : {
          mode: "disabled",
          namespace: contract.temporal.namespace,
          taskQueue: contract.temporal.taskQueue,
        },
  });
}

/**
 * Fills OPENGENI_ORCHESTRATOR, OPENGENI_ORCHESTRATOR_DRAIN and
 * OPENGENI_TEMPORAL_HOST from Terraform outputs when the environment does not
 * set them, so runtime artifacts follow the orchestrator chosen in tfvars.
 */
export function deploymentEnvWithTerraformOrchestrator(
  env: Record<string, string | undefined>,
  terraformOutputs: TerraformOutputs,
): Record<string, string | undefined> {
  const helmSetValues = terraformOutputObject(terraformOutputs, "helm_set_values");
  const out = { ...env };
  const defaults: Record<string, string | undefined> = {
    OPENGENI_ORCHESTRATOR: helmSetValues["orchestrator.backend"],
    OPENGENI_ORCHESTRATOR_DRAIN: helmSetValues["orchestrator.drain"],
    OPENGENI_TEMPORAL_HOST: terraformOutputString(terraformOutputs, "temporal_host"),
  };
  for (const [key, value] of Object.entries(defaults)) {
    if (!out[key]?.trim() && value) out[key] = value;
  }
  return out;
}

function temporalDisabled(contract: DeploymentContract): boolean {
  return contract.temporal.mode === "disabled";
}

function postgresOrchestratorValuesFile(contract: DeploymentContract): string | null {
  if (!temporalDisabled(contract) || contract.runtime.platform !== "kubernetes") return null;
  return contract.profile === "single-node-kubernetes"
    ? "deploy/helm/opengeni/values.postgres-orchestrator.single-node.example.yaml"
    : "deploy/helm/opengeni/values.postgres-orchestrator.multi-node.example.yaml";
}

export function applyProductOverlay(
  contract: DeploymentContract,
  overlay: ProductOverlayId,
  env: Record<string, string | undefined> = process.env,
): DeploymentContract {
  if (overlay === "none") {
    return parseDeploymentContract(contract);
  }
  const publicBaseUrl =
    overlay === "managed-saas-staging"
      ? (firstNonEmpty(
          env.OPENGENI_STAGING_PUBLIC_BASE_URL,
          env.OPENGENI_STAGING_FINAL_BASE_URL,
          env.OPENGENI_PUBLIC_BASE_URL,
        ) ?? "https://staging.app.opengeni.ai")
      : (firstNonEmpty(env.OPENGENI_PRODUCTION_FINAL_BASE_URL, env.OPENGENI_PUBLIC_BASE_URL) ??
        "https://app.opengeni.ai");
  return parseDeploymentContract({
    ...contract,
    access: {
      mode: "externalGateway",
      allowUnauthenticatedHealth: true,
      allowUnauthenticatedMetrics: false,
    },
    product: {
      accessMode: "managed",
      billingMode: "stripe",
      entitlementsMode: "managed",
      usageLimitsMode: "managed",
      publicBaseUrl,
    },
    sandbox: { backend: "modal", preparationProfiles: ["none"], envAllowlist: [] },
  });
}

export type PreflightCheckId =
  | "kubernetes-context"
  | "container-registry"
  | "postgres-connectivity"
  | "postgres-pgvector"
  | "postgres-migrations"
  | "temporal-connectivity"
  | "temporal-worker-task-queue"
  | "nats-pubsub"
  | "object-storage-read-write"
  | "secret-delivery"
  | "access-boundary"
  | "product-access-resolver"
  | "managed-auth-email"
  | "billing-stripe-webhook"
  | "usage-limits"
  | "ingress-sse"
  | "otel-export"
  | "sandbox-readiness"
  | "backup-policy"
  | "conformance-session";

export interface PreflightCheck {
  id: PreflightCheckId;
  required: boolean;
  description: string;
}

export interface DeploymentStackPlan {
  profile: DeploymentProfileId;
  terraformRoot: string | null;
  helmValuesFile: string | null;
  platformDependencies: PlatformDependencyPlan[];
  creates: string[];
  externalDependencies: string[];
  requiredSecretKeys: string[];
  deployCommands: string[];
  verifyCommands: string[];
  destroyCommands: string[];
  notes: string[];
}

export interface PlatformDependencyPlan {
  id: "nats" | "temporal" | "opensandbox";
  lifecycle: "officialChart" | "external";
  namespace: string;
  releaseName: string;
  chartRepoName: string | null;
  chartRepoUrl: string | null;
  chartName: string | null;
  valuesFile: string | null;
  runtimeEnv: Record<string, string>;
  requiredEnvVars: string[];
  requiredSecretKeys: string[];
  installCommands: string[];
  verifyCommands: string[];
  destroyCommands: string[];
  notes: string[];
}

export interface TerraformOutputValue {
  sensitive?: boolean;
  type?: unknown;
  value: unknown;
}

export type TerraformOutputs = Record<string, TerraformOutputValue>;

export interface DeploymentRuntimeArtifacts {
  profile: DeploymentProfileId;
  helmValuesYaml: string;
  runtimeEnv: string;
  requiredEnvVars: string[];
  missingEnvVars: string[];
  sensitiveTerraformOutputsUsed: string[];
  summary: {
    helmValueKeys: string[];
    runtimeEnvKeys: string[];
    secretNames: string[];
  };
}

export const deploymentProfiles: Record<DeploymentProfileId, DeploymentContract> = {
  "local-compose": parseDeploymentContract({
    profile: "local-compose",
    runtime: { platform: "docker-compose", cloud: "local", releaseName: "opengeni" },
    database: { mode: "inCluster", engine: "postgres", pgvectorRequired: true },
    temporal: { mode: "inCluster", namespace: "default", taskQueue: "opengeni-runs-ts" },
    nats: { mode: "inCluster" },
    objectStorage: { mode: "inCluster", api: "s3-compatible", bucket: "opengeni-files" },
    secrets: { mode: "envFile" },
    ingress: { enabled: false, tls: false, sseTimeoutSeconds: 3600 },
    access: {
      mode: "disabled",
      allowUnauthenticatedHealth: true,
      allowUnauthenticatedMetrics: true,
    },
    product: {
      accessMode: "local",
      billingMode: "disabled",
      entitlementsMode: "none",
      usageLimitsMode: "none",
    },
    observability: {
      backend: "none",
      requireTraces: false,
      requireMetrics: false,
      requireStructuredLogs: true,
    },
    sandbox: { backend: "docker", preparationProfiles: ["none"], envAllowlist: [] },
  }),
  "local-kubernetes": parseDeploymentContract({
    profile: "local-kubernetes",
    runtime: {
      platform: "kubernetes",
      cloud: "local",
      namespace: "opengeni-local",
      releaseName: "opengeni-local",
    },
    database: { mode: "inCluster", engine: "postgres", pgvectorRequired: true },
    temporal: { mode: "inCluster", namespace: "default", taskQueue: "opengeni-runs-ts" },
    nats: { mode: "inCluster" },
    objectStorage: { mode: "inCluster", api: "s3-compatible", bucket: "opengeni-files" },
    secrets: { mode: "kubernetesSecret" },
    ingress: { enabled: false, tls: false, sseTimeoutSeconds: 3600 },
    access: {
      mode: "sharedKey",
      allowUnauthenticatedHealth: true,
      allowUnauthenticatedMetrics: false,
    },
    product: {
      accessMode: "local",
      billingMode: "disabled",
      entitlementsMode: "none",
      usageLimitsMode: "none",
    },
    observability: {
      backend: "none",
      requireTraces: false,
      requireMetrics: false,
      requireStructuredLogs: true,
    },
    sandbox: { backend: "none", preparationProfiles: ["none"], envAllowlist: [] },
  }),
  "single-node-kubernetes": parseDeploymentContract({
    profile: "single-node-kubernetes",
    runtime: {
      platform: "kubernetes",
      cloud: "generic",
      namespace: "opengeni",
      releaseName: "opengeni",
    },
    database: { mode: "inCluster", engine: "postgres", pgvectorRequired: true },
    temporal: { mode: "inCluster", namespace: "default", taskQueue: "opengeni-runs-ts" },
    nats: { mode: "inCluster" },
    objectStorage: { mode: "inCluster", api: "s3-compatible", bucket: "opengeni-files" },
    secrets: { mode: "kubernetesSecret" },
    ingress: { enabled: false, tls: false, sseTimeoutSeconds: 3600 },
    access: {
      mode: "disabled",
      allowUnauthenticatedHealth: true,
      allowUnauthenticatedMetrics: false,
    },
    product: {
      accessMode: "local",
      billingMode: "disabled",
      entitlementsMode: "none",
      usageLimitsMode: "none",
    },
    observability: {
      backend: "none",
      requireTraces: false,
      requireMetrics: false,
      requireStructuredLogs: true,
    },
    sandbox: { backend: "selfhosted", preparationProfiles: ["none"], envAllowlist: [] },
  }),
  "kubernetes-external": parseDeploymentContract({
    profile: "kubernetes-external",
    runtime: {
      platform: "kubernetes",
      cloud: "generic",
      namespace: "opengeni",
      releaseName: "opengeni",
    },
    database: {
      mode: "external",
      engine: "postgres",
      pgvectorRequired: true,
      external: { secretRef: { name: "opengeni-database", key: "OPENGENI_DATABASE_URL" } },
    },
    temporal: {
      mode: "external",
      namespace: "default",
      taskQueue: "opengeni-runs-ts",
      external: { secretRef: { name: "opengeni-temporal" } },
    },
    nats: {
      mode: "external",
      external: { secretRef: { name: "opengeni-nats", key: "OPENGENI_NATS_URL" } },
    },
    objectStorage: {
      mode: "external",
      api: "s3-compatible",
      bucket: "opengeni-files",
      external: { secretRef: { name: "opengeni-object-storage" } },
    },
    secrets: { mode: "externalSecrets" },
    ingress: { enabled: true, tls: true, sseTimeoutSeconds: 3600 },
    access: {
      mode: "sharedKey",
      allowUnauthenticatedHealth: true,
      allowUnauthenticatedMetrics: false,
    },
    product: {
      accessMode: "configured",
      billingMode: "disabled",
      entitlementsMode: "none",
      usageLimitsMode: "none",
    },
    observability: {
      backend: "otel",
      requireTraces: true,
      requireMetrics: true,
      requireStructuredLogs: true,
    },
    sandbox: { backend: "none", preparationProfiles: ["none"], envAllowlist: [] },
  }),
  "azure-managed": parseDeploymentContract({
    profile: "azure-managed",
    runtime: {
      platform: "kubernetes",
      cloud: "azure",
      namespace: "opengeni",
      releaseName: "opengeni",
    },
    database: {
      mode: "managed",
      engine: "postgres",
      pgvectorRequired: true,
      managed: {
        provider: "azure",
        notes: "Azure Database for PostgreSQL Flexible Server with pgvector enabled.",
      },
    },
    temporal: {
      mode: "external",
      namespace: "default",
      taskQueue: "opengeni-runs-ts",
      external: {
        secretRef: { name: "opengeni-temporal", key: "OPENGENI_TEMPORAL_HOST" },
        notes:
          "Temporal Cloud, customer-provided Temporal, or the official Temporal chart managed outside the Opengeni chart.",
      },
    },
    nats: {
      mode: "external",
      external: {
        secretRef: { name: "opengeni-nats", key: "OPENGENI_NATS_URL" },
        notes:
          "Customer-provided NATS or the official NATS chart managed outside the Opengeni chart.",
      },
    },
    objectStorage: {
      mode: "managed",
      api: "azure-blob",
      bucket: "opengeni-files",
      managed: {
        provider: "azure",
        notes: "Azure Storage account Blob container for production file storage.",
      },
    },
    secrets: { mode: "azureKeyVault" },
    ingress: { enabled: true, tls: true, sseTimeoutSeconds: 3600 },
    access: {
      mode: "sharedKey",
      allowUnauthenticatedHealth: true,
      allowUnauthenticatedMetrics: false,
    },
    product: {
      accessMode: "configured",
      billingMode: "disabled",
      entitlementsMode: "none",
      usageLimitsMode: "none",
    },
    observability: {
      backend: "azureMonitor",
      requireTraces: true,
      requireMetrics: true,
      requireStructuredLogs: true,
    },
    sandbox: { backend: "none", preparationProfiles: ["none"], envAllowlist: [] },
  }),
  "azure-existing-services": parseDeploymentContract({
    profile: "azure-existing-services",
    runtime: {
      platform: "kubernetes",
      cloud: "azure",
      namespace: "opengeni",
      releaseName: "opengeni",
    },
    database: {
      mode: "external",
      engine: "postgres",
      pgvectorRequired: true,
      external: { secretRef: { name: "opengeni-database", key: "OPENGENI_DATABASE_URL" } },
    },
    temporal: {
      mode: "external",
      namespace: "default",
      taskQueue: "opengeni-runs-ts",
      external: { secretRef: { name: "opengeni-temporal" } },
    },
    nats: {
      mode: "external",
      external: { secretRef: { name: "opengeni-nats", key: "OPENGENI_NATS_URL" } },
    },
    objectStorage: {
      mode: "external",
      api: "azure-blob",
      bucket: "opengeni-files",
      external: { secretRef: { name: "opengeni-object-storage" } },
    },
    secrets: { mode: "azureKeyVault" },
    ingress: { enabled: true, tls: true, sseTimeoutSeconds: 3600 },
    access: {
      mode: "sharedKey",
      allowUnauthenticatedHealth: true,
      allowUnauthenticatedMetrics: false,
    },
    product: {
      accessMode: "configured",
      billingMode: "disabled",
      entitlementsMode: "none",
      usageLimitsMode: "none",
    },
    observability: {
      backend: "azureMonitor",
      requireTraces: true,
      requireMetrics: true,
      requireStructuredLogs: true,
    },
    sandbox: { backend: "none", preparationProfiles: ["none"], envAllowlist: [] },
  }),
  "aws-managed": parseDeploymentContract({
    profile: "aws-managed",
    runtime: {
      platform: "kubernetes",
      cloud: "aws",
      namespace: "opengeni",
      releaseName: "opengeni",
    },
    database: {
      mode: "managed",
      engine: "postgres",
      pgvectorRequired: true,
      managed: {
        provider: "aws",
        notes: "Amazon RDS PostgreSQL with pgvector compatibility verified.",
      },
    },
    temporal: {
      mode: "external",
      namespace: "default",
      taskQueue: "opengeni-runs-ts",
      external: {
        secretRef: { name: "opengeni-temporal", key: "OPENGENI_TEMPORAL_HOST" },
        notes:
          "Temporal Cloud, customer-provided Temporal, or the official Temporal chart managed outside the Opengeni chart.",
      },
    },
    nats: {
      mode: "external",
      external: {
        secretRef: { name: "opengeni-nats", key: "OPENGENI_NATS_URL" },
        notes:
          "Customer-provided NATS or the official NATS chart managed outside the Opengeni chart.",
      },
    },
    objectStorage: {
      mode: "managed",
      api: "aws-s3",
      bucket: "opengeni-files",
      managed: { provider: "aws", notes: "Amazon S3 bucket for production file storage." },
    },
    secrets: { mode: "awsSecretsManager" },
    ingress: { enabled: true, tls: true, sseTimeoutSeconds: 3600 },
    access: {
      mode: "sharedKey",
      allowUnauthenticatedHealth: true,
      allowUnauthenticatedMetrics: false,
    },
    product: {
      accessMode: "configured",
      billingMode: "disabled",
      entitlementsMode: "none",
      usageLimitsMode: "none",
    },
    observability: {
      backend: "awsManaged",
      requireTraces: true,
      requireMetrics: true,
      requireStructuredLogs: true,
    },
    sandbox: { backend: "none", preparationProfiles: ["none"], envAllowlist: [] },
  }),
  "aws-existing-services": parseDeploymentContract({
    profile: "aws-existing-services",
    runtime: {
      platform: "kubernetes",
      cloud: "aws",
      namespace: "opengeni",
      releaseName: "opengeni",
    },
    database: {
      mode: "external",
      engine: "postgres",
      pgvectorRequired: true,
      external: { secretRef: { name: "opengeni-database", key: "OPENGENI_DATABASE_URL" } },
    },
    temporal: {
      mode: "external",
      namespace: "default",
      taskQueue: "opengeni-runs-ts",
      external: { secretRef: { name: "opengeni-temporal" } },
    },
    nats: {
      mode: "external",
      external: { secretRef: { name: "opengeni-nats", key: "OPENGENI_NATS_URL" } },
    },
    objectStorage: {
      mode: "external",
      api: "aws-s3",
      bucket: "opengeni-files",
      external: { secretRef: { name: "opengeni-object-storage" } },
    },
    secrets: { mode: "awsSecretsManager" },
    ingress: { enabled: true, tls: true, sseTimeoutSeconds: 3600 },
    access: {
      mode: "sharedKey",
      allowUnauthenticatedHealth: true,
      allowUnauthenticatedMetrics: false,
    },
    product: {
      accessMode: "configured",
      billingMode: "disabled",
      entitlementsMode: "none",
      usageLimitsMode: "none",
    },
    observability: {
      backend: "awsManaged",
      requireTraces: true,
      requireMetrics: true,
      requireStructuredLogs: true,
    },
    sandbox: { backend: "none", preparationProfiles: ["none"], envAllowlist: [] },
  }),
  "gcp-managed": parseDeploymentContract({
    profile: "gcp-managed",
    runtime: {
      platform: "kubernetes",
      cloud: "gcp",
      namespace: "opengeni",
      releaseName: "opengeni",
    },
    database: {
      mode: "managed",
      engine: "postgres",
      pgvectorRequired: true,
      managed: {
        provider: "gcp",
        notes: "Cloud SQL for PostgreSQL with pgvector compatibility verified.",
      },
    },
    temporal: {
      mode: "external",
      namespace: "default",
      taskQueue: "opengeni-runs-ts",
      external: {
        secretRef: { name: "opengeni-temporal", key: "OPENGENI_TEMPORAL_HOST" },
        notes:
          "Temporal Cloud, customer-provided Temporal, or the official Temporal chart managed outside the Opengeni chart.",
      },
    },
    nats: {
      mode: "external",
      external: {
        secretRef: { name: "opengeni-nats", key: "OPENGENI_NATS_URL" },
        notes:
          "Customer-provided NATS or the official NATS chart managed outside the Opengeni chart.",
      },
    },
    objectStorage: {
      mode: "managed",
      api: "gcs",
      bucket: "opengeni-files",
      managed: {
        provider: "gcp",
        notes: "Google Cloud Storage bucket for production file storage.",
      },
    },
    secrets: { mode: "gcpSecretManager" },
    ingress: { enabled: true, tls: true, sseTimeoutSeconds: 3600 },
    access: {
      mode: "sharedKey",
      allowUnauthenticatedHealth: true,
      allowUnauthenticatedMetrics: false,
    },
    product: {
      accessMode: "configured",
      billingMode: "disabled",
      entitlementsMode: "none",
      usageLimitsMode: "none",
    },
    observability: {
      backend: "gcpManaged",
      requireTraces: true,
      requireMetrics: true,
      requireStructuredLogs: true,
    },
    sandbox: { backend: "none", preparationProfiles: ["none"], envAllowlist: [] },
  }),
  "gcp-existing-services": parseDeploymentContract({
    profile: "gcp-existing-services",
    runtime: {
      platform: "kubernetes",
      cloud: "gcp",
      namespace: "opengeni",
      releaseName: "opengeni",
    },
    database: {
      mode: "external",
      engine: "postgres",
      pgvectorRequired: true,
      external: { secretRef: { name: "opengeni-database", key: "OPENGENI_DATABASE_URL" } },
    },
    temporal: {
      mode: "external",
      namespace: "default",
      taskQueue: "opengeni-runs-ts",
      external: { secretRef: { name: "opengeni-temporal" } },
    },
    nats: {
      mode: "external",
      external: { secretRef: { name: "opengeni-nats", key: "OPENGENI_NATS_URL" } },
    },
    objectStorage: {
      mode: "external",
      api: "gcs",
      bucket: "opengeni-files",
      external: { secretRef: { name: "opengeni-object-storage" } },
    },
    secrets: { mode: "gcpSecretManager" },
    ingress: { enabled: true, tls: true, sseTimeoutSeconds: 3600 },
    access: {
      mode: "sharedKey",
      allowUnauthenticatedHealth: true,
      allowUnauthenticatedMetrics: false,
    },
    product: {
      accessMode: "configured",
      billingMode: "disabled",
      entitlementsMode: "none",
      usageLimitsMode: "none",
    },
    observability: {
      backend: "gcpManaged",
      requireTraces: true,
      requireMetrics: true,
      requireStructuredLogs: true,
    },
    sandbox: { backend: "none", preparationProfiles: ["none"], envAllowlist: [] },
  }),
  "preview-pr": parseDeploymentContract({
    profile: "preview-pr",
    runtime: {
      platform: "kubernetes",
      cloud: "generic",
      namespace: "opengeni-preview-pr",
      releaseName: "opengeni-preview",
    },
    database: { mode: "inCluster", engine: "postgres", pgvectorRequired: true },
    temporal: { mode: "inCluster", namespace: "default", taskQueue: "opengeni-runs-ts" },
    nats: { mode: "inCluster" },
    objectStorage: { mode: "inCluster", api: "s3-compatible", bucket: "opengeni-files" },
    secrets: { mode: "externalSecrets" },
    ingress: { enabled: true, tls: true, sseTimeoutSeconds: 3600 },
    access: {
      mode: "externalGateway",
      allowUnauthenticatedHealth: true,
      allowUnauthenticatedMetrics: false,
    },
    product: {
      accessMode: "managed",
      billingMode: "stripe",
      entitlementsMode: "managed",
      usageLimitsMode: "managed",
      publicBaseUrl: "https://preview.opengeni.example.com",
    },
    observability: {
      backend: "otel",
      requireTraces: true,
      requireMetrics: true,
      requireStructuredLogs: true,
    },
    sandbox: { backend: "modal", preparationProfiles: ["none"], envAllowlist: [] },
  }),
  "preview-branch": parseDeploymentContract({
    profile: "preview-branch",
    runtime: {
      platform: "kubernetes",
      cloud: "generic",
      namespace: "opengeni-preview-branch",
      releaseName: "opengeni-preview",
    },
    database: { mode: "inCluster", engine: "postgres", pgvectorRequired: true },
    temporal: { mode: "inCluster", namespace: "default", taskQueue: "opengeni-runs-ts" },
    nats: { mode: "inCluster" },
    objectStorage: { mode: "inCluster", api: "s3-compatible", bucket: "opengeni-files" },
    secrets: { mode: "externalSecrets" },
    ingress: { enabled: true, tls: true, sseTimeoutSeconds: 3600 },
    access: {
      mode: "externalGateway",
      allowUnauthenticatedHealth: true,
      allowUnauthenticatedMetrics: false,
    },
    product: {
      accessMode: "managed",
      billingMode: "stripe",
      entitlementsMode: "managed",
      usageLimitsMode: "managed",
      publicBaseUrl: "https://preview.opengeni.example.com",
    },
    observability: {
      backend: "otel",
      requireTraces: true,
      requireMetrics: true,
      requireStructuredLogs: true,
    },
    sandbox: { backend: "modal", preparationProfiles: ["none"], envAllowlist: [] },
  }),
  "self-contained-kubernetes": parseDeploymentContract({
    profile: "self-contained-kubernetes",
    runtime: {
      platform: "kubernetes",
      cloud: "generic",
      namespace: "opengeni",
      releaseName: "opengeni",
    },
    database: { mode: "inCluster", engine: "postgres", pgvectorRequired: true },
    temporal: { mode: "inCluster", namespace: "default", taskQueue: "opengeni-runs-ts" },
    nats: { mode: "inCluster" },
    objectStorage: { mode: "inCluster", api: "s3-compatible", bucket: "opengeni-files" },
    secrets: { mode: "kubernetesSecret" },
    ingress: { enabled: true, tls: true, sseTimeoutSeconds: 3600 },
    access: {
      mode: "sharedKey",
      allowUnauthenticatedHealth: true,
      allowUnauthenticatedMetrics: false,
    },
    product: {
      accessMode: "configured",
      billingMode: "disabled",
      entitlementsMode: "none",
      usageLimitsMode: "none",
    },
    observability: {
      backend: "otel",
      requireTraces: true,
      requireMetrics: true,
      requireStructuredLogs: true,
    },
    sandbox: { backend: "none", preparationProfiles: ["none"], envAllowlist: [] },
  }),
};

export function parseDeploymentContract(input: unknown): DeploymentContract {
  return DeploymentContract.parse(input);
}

export function preflightChecksFor(contract: DeploymentContract): PreflightCheck[] {
  const checks: PreflightCheck[] = [];
  if (contract.runtime.platform === "kubernetes") {
    checks.push(
      check(
        "kubernetes-context",
        true,
        "Verify Kubernetes context, namespace, service accounts, and API access.",
      ),
    );
    checks.push(
      check(
        "container-registry",
        true,
        "Verify immutable Opengeni images can be pulled by the workload plane.",
      ),
    );
  }
  checks.push(
    check("postgres-connectivity", true, "Verify API and migration jobs can connect to Postgres."),
  );
  if (contract.database.pgvectorRequired) {
    checks.push(
      check(
        "postgres-pgvector",
        true,
        "Verify the pgvector extension is installed or can be enabled.",
      ),
    );
  }
  checks.push(
    check("postgres-migrations", true, "Verify migrations can run safely and idempotently."),
  );
  if (!temporalDisabled(contract)) {
    checks.push(
      check(
        "temporal-connectivity",
        true,
        "Verify API and workers can reach the configured Temporal endpoint.",
      ),
    );
    checks.push(
      check(
        "temporal-worker-task-queue",
        true,
        "Verify workers can poll the configured namespace and task queue.",
      ),
    );
  }
  checks.push(
    check("nats-pubsub", true, "Verify API and workers can publish and subscribe through NATS."),
  );
  checks.push(
    check(
      "object-storage-read-write",
      true,
      "Verify object storage write, read, and URL or mount behavior.",
    ),
  );
  checks.push(
    check(
      "secret-delivery",
      true,
      "Verify required runtime secrets are delivered without leaking unintended values.",
    ),
  );
  checks.push(
    check(
      "access-boundary",
      contract.access.mode !== "disabled",
      "Verify user-facing API, MCP, files, sessions, schedules, and SSE are behind the configured access boundary.",
    ),
  );
  checks.push(
    check(
      "product-access-resolver",
      true,
      `Verify product access mode ${contract.product.accessMode} resolves account/workspace grants.`,
    ),
  );
  if (contract.product.accessMode === "managed") {
    checks.push(
      check(
        "managed-auth-email",
        true,
        "Verify Better Auth email/password signup, email delivery, verification, session cookies, and API-key creation.",
      ),
    );
  }
  if (contract.product.billingMode === "stripe") {
    checks.push(
      check(
        "billing-stripe-webhook",
        true,
        "Verify Stripe Checkout test-mode top-up, webhook signature handling, duplicate handling, local credit grant, refund/dispute adjustment, and low-balance blocking.",
      ),
    );
  }
  if (contract.product.usageLimitsMode !== "none") {
    checks.push(
      check(
        "usage-limits",
        true,
        "Verify the selected usage limit provider blocks capped costly writes and records usage.",
      ),
    );
  }
  if (contract.ingress.enabled) {
    checks.push(
      check(
        "ingress-sse",
        true,
        "Verify ingress supports long-lived SSE streams and reconnect replay.",
      ),
    );
  }
  if (contract.observability.backend !== "none") {
    checks.push(
      check(
        "otel-export",
        true,
        "Verify logs, metrics, and traces reach the configured observability path.",
      ),
    );
  }
  checks.push(
    check(
      "sandbox-readiness",
      contract.sandbox.backend !== "none",
      "Verify the selected sandbox backend can start and run a command.",
    ),
  );
  checks.push(
    check(
      "backup-policy",
      true,
      "Verify backup, retention, and restore drill expectations for durable data.",
    ),
  );
  checks.push(
    check(
      "conformance-session",
      true,
      "Verify a scripted Opengeni session can create, stream, replay, run, and complete.",
    ),
  );
  return checks;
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

export function missingRuntimeEnvVars(
  contract: DeploymentContract,
  env: Record<string, string | undefined> = process.env,
): string[] {
  return runtimeEnvValues(contract, {}, env)
    .filter((entry) => entry.required && !entry.value)
    .map((entry) => entry.key);
}

export function stackPlanFor(
  contract: DeploymentContract,
  productOverlay: ProductOverlayId = "none",
  env: Record<string, string | undefined> = process.env,
): DeploymentStackPlan {
  const terraformRoot = terraformRootFor(contract);
  const helmValuesFile = helmValuesFileFor(contract);
  // Only Terraform-backed stacks generate runtime.env and Helm config from
  // these inputs. Other Kubernetes profiles intentionally deploy reviewed
  // values files. Refuse an apparent paid activation that their plan would
  // otherwise silently drop and leave at the free chart defaults.
  if (
    !terraformRoot &&
    contract.runtime.platform === "kubernetes" &&
    ((env.OPENGENI_SANDBOX_WARM_BILLING_MODE !== undefined &&
      env.OPENGENI_SANDBOX_WARM_BILLING_MODE !== "usage_only") ||
      (env.OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON !== undefined &&
        env.OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON !== "{}"))
  ) {
    throw new Error(
      "Non-Terraform Kubernetes stack plans do not render sandbox warm billing environment settings; set and review both config.OPENGENI_SANDBOX_WARM_BILLING_MODE and config.OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON in the Helm values file",
    );
  }
  const platformDependencies = platformDependencyPlans(contract, env);
  const requiredSecretKeys = [
    ...requiredRuntimeEnvVars(contract, env).filter((name) => secretLikeRuntimeEnv(name)),
    ...platformDependencies.flatMap((dependency) => dependency.requiredSecretKeys),
    ...profileRequiredSecretKeys(contract),
  ];
  return {
    profile: contract.profile,
    terraformRoot,
    helmValuesFile,
    platformDependencies,
    creates: createdResourceClasses(contract),
    externalDependencies: externalDependencies(contract),
    requiredSecretKeys,
    deployCommands: deployCommands(
      contract,
      terraformRoot,
      helmValuesFile,
      platformDependencies,
      productOverlay,
      env,
    ),
    verifyCommands: verifyCommands(contract, platformDependencies, productOverlay),
    destroyCommands: destroyCommands(contract, terraformRoot, platformDependencies),
    notes: planNotes(contract, env),
  };
}

export function generateRuntimeArtifacts(
  contract: DeploymentContract,
  terraformOutputs: TerraformOutputs,
  env: Record<string, string | undefined> = process.env,
): DeploymentRuntimeArtifacts {
  assertNoRetiredTrustedProxyHops(env);
  const helmSetValues = terraformOutputObject(terraformOutputs, "helm_set_values");
  addGeneratedImageValues(helmSetValues, env.OPENGENI_IMAGE_TAG ?? "latest", env);
  addRuntimeConfigHelmValues(helmSetValues, contract, env);
  const helmValues = nestedObjectFromHelmSetValues(helmSetValues);
  const runtimeValues = runtimeEnvValues(contract, terraformOutputs, env);
  const immutableImageDigestInputs =
    contract.runtime.platform === "kubernetes" && contract.runtime.cloud !== "local"
      ? [
          "OPENGENI_API_IMAGE_DIGEST",
          "OPENGENI_WORKER_IMAGE_DIGEST",
          "OPENGENI_WEB_IMAGE_DIGEST",
          "OPENGENI_MIGRATIONS_IMAGE_DIGEST",
        ]
      : [];
  const exactSha256Digest = /^sha256:[a-f0-9]{64}$/u;
  const missingEnvVars = [
    ...runtimeValues.filter((entry) => entry.required && !entry.value).map((entry) => entry.key),
    ...immutableImageDigestInputs.filter((name) => !exactSha256Digest.test(env[name] ?? "")),
  ];
  const requiredEnvVars = [
    ...runtimeValues.filter((entry) => entry.required).map((entry) => entry.key),
    ...immutableImageDigestInputs,
  ];
  const emittedRuntimeValues = runtimeValues.filter(
    (entry) => entry.required || entry.value !== undefined,
  );
  const envLines = emittedRuntimeValues.map(
    (entry) => `${entry.key}=${runtimeEnvFileValue(entry.value)}`,
  );
  const sensitiveTerraformOutputsUsed = runtimeValues
    .filter((entry) => entry.fromSensitiveTerraformOutput)
    .map((entry) => entry.fromSensitiveTerraformOutput as string);

  return {
    profile: contract.profile,
    helmValuesYaml: [
      "# Generated by Opengeni deployment runtime artifacts. Do not commit generated copies.",
      renderYaml(helmValues).trimEnd(),
      "",
    ].join("\n"),
    runtimeEnv: [
      "# Generated by Opengeni deployment runtime artifacts. Do not commit generated copies.",
      "# Values in this file are intended for a private Kubernetes Secret.",
      ...envLines,
      "",
    ].join("\n"),
    requiredEnvVars,
    missingEnvVars,
    sensitiveTerraformOutputsUsed,
    summary: {
      helmValueKeys: Object.keys(helmSetValues).sort(),
      runtimeEnvKeys: emittedRuntimeValues.map((entry) => entry.key),
      secretNames: ["opengeni-runtime"],
    },
  };
}

function terraformRootFor(contract: DeploymentContract): string | null {
  if (
    contract.profile.endsWith("existing-services") ||
    !["azure", "aws", "gcp"].includes(contract.runtime.cloud)
  ) {
    return null;
  }
  return `deploy/terraform/${contract.runtime.cloud}`;
}

function helmValuesFileFor(contract: DeploymentContract): string | null {
  if (contract.profile === "local-kubernetes")
    return "deploy/helm/opengeni/values.local-kubernetes.example.yaml";
  if (contract.profile === "single-node-kubernetes")
    return "deploy/helm/opengeni/values.single-node.example.yaml";
  if (contract.profile === "preview-pr" || contract.profile === "preview-branch")
    return "deploy/helm/opengeni/values.preview-managed.example.yaml";
  if (contract.profile === "azure-managed")
    return "deploy/helm/opengeni/values.azure-managed.example.yaml";
  if (contract.profile === "azure-existing-services")
    return "deploy/helm/opengeni/values.azure-existing-services.example.yaml";
  if (contract.profile === "aws-managed")
    return "deploy/helm/opengeni/values.aws-managed.example.yaml";
  if (contract.profile === "gcp-managed")
    return "deploy/helm/opengeni/values.gcp-managed.example.yaml";
  return null;
}

function createdResourceClasses(contract: DeploymentContract): string[] {
  const out = [
    "Opengeni Kubernetes namespace",
    "Opengeni Helm release",
    "runtime secret or external secret reference",
  ];
  if (contract.runtime.cloud === "azure" && contract.profile === "azure-managed") {
    out.unshift(
      "Azure resource group",
      "AKS cluster",
      "Azure Container Registry",
      "Azure Key Vault",
      "Azure Blob container",
      "optional Azure Database for PostgreSQL",
      "optional virtual network, private endpoints, and private DNS zones",
    );
  } else if (contract.runtime.cloud === "aws" && contract.profile === "aws-managed") {
    out.unshift(
      "EKS cluster",
      "ECR repositories",
      "S3 bucket",
      "AWS Secrets Manager secret",
      "IAM roles and policies",
      "optional RDS PostgreSQL",
    );
  } else if (contract.runtime.cloud === "gcp" && contract.profile === "gcp-managed") {
    out.unshift(
      "GKE cluster",
      "Artifact Registry repository",
      "GCS bucket",
      "Secret Manager secret",
      "IAM service accounts and bindings",
      "optional Cloud SQL PostgreSQL",
    );
  } else if (contract.profile === "single-node-kubernetes") {
    out.push(
      temporalDisabled(contract)
        ? "persistent single-node Postgres/NATS/Garage services and local volumes"
        : "persistent single-node Postgres/Temporal/NATS/Garage services and local volumes",
    );
  } else if (
    contract.database.mode === "inCluster" ||
    contract.temporal.mode === "inCluster" ||
    contract.nats.mode === "inCluster" ||
    contract.objectStorage.mode === "inCluster"
  ) {
    out.push(
      temporalDisabled(contract)
        ? "disposable in-cluster Postgres/NATS/Garage fixtures"
        : "disposable in-cluster Postgres/Temporal/NATS/Garage fixtures",
    );
  }
  if (usesOfficialPlatformChart(contract, "nats")) {
    out.push("official NATS Helm release in opengeni-platform namespace");
  }
  if (usesOfficialPlatformChart(contract, "temporal")) {
    out.push("official Temporal Helm release in opengeni-platform namespace");
  }
  return out;
}

function externalDependencies(contract: DeploymentContract): string[] {
  const out: string[] = [];
  if (contract.database.mode === "external")
    out.push("Postgres with pgvector reachable through OPENGENI_DATABASE_URL");
  if (contract.temporal.mode === "external" && !usesOfficialPlatformChart(contract, "temporal")) {
    out.push("Temporal Cloud, existing Temporal, or official Temporal Helm chart endpoint");
  }
  if (contract.nats.mode === "external" && !usesOfficialPlatformChart(contract, "nats")) {
    out.push("Existing NATS endpoint or official NATS Helm chart endpoint");
  }
  if (contract.objectStorage.mode === "external")
    out.push(`${contract.objectStorage.api} object storage credentials and bucket/container`);
  if (contract.ingress.enabled)
    out.push("Ingress/TLS stack with SSE buffering disabled and 3600s timeouts");
  if (contract.access.mode === "externalGateway")
    out.push("Gateway-managed authentication and authorization");
  return out;
}

const HELM_APPLICATION_DRAIN_ARGS = [
  "--set api.enabled=false",
  "--set worker.enabled=false",
  "--set web.enabled=false",
  "--set relay.enabled=false",
  "--set artifactMaterializer.enabled=false",
  "--set artifactOutboxDispatcher.enabled=false",
  "--set terraformMcp.enabled=false",
  "--set migrations.enabled=false",
].join(" ");

function helmApplicationDrainWaitCommand(namespace: string, release: string): string {
  const selector =
    `app.kubernetes.io/instance=${release},` +
    "app.kubernetes.io/component in (api,worker-control,worker-turns,artifact-materializer,artifact-outbox-dispatcher,relay,web,terraform-mcp)";
  return `if kubectl -n ${namespace} get pods -l '${selector}' -o name | grep -q .; then kubectl -n ${namespace} wait --for=delete pod -l '${selector}' --timeout=10m; fi`;
}

function helmApplicationDrainCommands(input: {
  contract: DeploymentContract;
  namespace: string;
  release: string;
  drainUpgradeCommand: string;
  env: Record<string, string | undefined>;
}): string[] {
  const wait = helmApplicationDrainWaitCommand(input.namespace, input.release);
  // Every first install gets a revision without the application. The schema
  // Job is post-install (it needs the chart's ServiceAccount and, with
  // in-cluster dependencies, a running Postgres), so a first `helm install
  // --wait` of the full application waits for API/workers that cannot become
  // ready before that Job runs. The second command is then an upgrade whose
  // pre-upgrade Job migrates before the application starts. Later deploys skip
  // this: the release already exists. Only a successful, empty release listing
  // proves that; `helm status` also fails on timeouts and expired credentials,
  // and draining a live release on such an error would be an outage. A failed
  // listing stops the plan instead.
  return [
    `existing_release="$(helm list --namespace ${input.namespace} --all --short --filter '^${input.release}$')" && if [ -z "$existing_release" ]; then ${input.drainUpgradeCommand} && ${wait}; fi`,
  ];
}

function deployCommands(
  contract: DeploymentContract,
  terraformRoot: string | null,
  helmValuesFile: string | null,
  platformDependencies: PlatformDependencyPlan[],
  productOverlay: ProductOverlayId,
  env: Record<string, string | undefined>,
): string[] {
  if (contract.profile === "local-compose") {
    return ["bun run dev"];
  }
  // A Postgres-only plan layers the orchestrator values file after the
  // profile's values; every other plan renders exactly as before.
  const orchestratorValuesFile = postgresOrchestratorValuesFile(contract);
  const orchestratorValuesArg = orchestratorValuesFile ? ` --values ${orchestratorValuesFile}` : "";
  if (contract.profile === "single-node-kubernetes") {
    const namespace = contract.runtime.namespace ?? "opengeni";
    const release = contract.runtime.releaseName;
    const values = `${helmValuesFile ?? "deploy/helm/opengeni/values.single-node.example.yaml"}${orchestratorValuesArg}`;
    const opensandbox = platformDependencies.find((dependency) => dependency.id === "opensandbox");
    // kubectl refuses to mix --from-env-file with --from-file or
    // --from-literal, so the generated kustomization builds the Secrets and
    // OpenSandbox's keys are merged into the runtime Secret afterwards
    // (kubectl encodes them, so any character in a value is safe); an unset
    // variable stops the command instead of saving an empty key.
    const sandboxSecretCommands = opensandbox
      ? [
          `kubectl -n ${namespace} create secret generic opengeni-runtime --from-literal=OPENGENI_OPENSANDBOX_API_KEY="\${OPENGENI_OPENSANDBOX_API_KEY:?}" --from-literal=OPENGENI_OPENSANDBOX_IMAGE="\${OPENGENI_OPENSANDBOX_IMAGE:?}" --dry-run=client -o yaml | kubectl -n ${namespace} patch secret opengeni-runtime --type merge --patch-file /dev/stdin`,
        ]
      : [];
    const sandboxValueArgs = opensandbox
      ? " --set-string config.OPENGENI_SANDBOX_BACKEND=opensandbox --set-string config.OPENGENI_OPENSANDBOX_BASE_URL=http://opensandbox-server.opensandbox-system.svc.cluster.local"
      : "";
    const outboundValueArgs = outboundFetchHelmValueArgs(env);
    const drainUpgradeCommand =
      `helm upgrade --install ${release} deploy/helm/opengeni --namespace ${namespace} --values ${values} ` +
      `${HELM_APPLICATION_DRAIN_ARGS} --wait --timeout 10m`;
    return [
      `kubectl create namespace ${namespace} --dry-run=client -o yaml | kubectl apply -f -`,
      "bun run deployment:single-node-secrets -- --out-dir .agent/generated/single-node/secrets",
      `kubectl -n ${namespace} apply -k .agent/generated/single-node/secrets`,
      ...sandboxSecretCommands,
      ...platformDependencies.flatMap((dependency) => dependency.installCommands),
      ...helmApplicationDrainCommands({
        contract,
        namespace,
        release,
        drainUpgradeCommand,
        env,
      }),
      `helm upgrade --install ${release} deploy/helm/opengeni --namespace ${namespace} --values ${values}${sandboxValueArgs}${outboundValueArgs} --wait --timeout 15m`,
    ];
  }
  if (contract.profile === "local-kubernetes") {
    const opensandbox = platformDependencies.find((dependency) => dependency.id === "opensandbox");
    const sandboxSecretArgs = opensandbox
      ? ' --from-literal=OPENGENI_OPENSANDBOX_API_KEY="$OPENGENI_OPENSANDBOX_API_KEY" --from-literal=OPENGENI_OPENSANDBOX_IMAGE="$OPENGENI_OPENSANDBOX_IMAGE"'
      : "";
    const sandboxValueArgs = opensandbox
      ? " --set-string config.OPENGENI_SANDBOX_BACKEND=opensandbox --set-string config.OPENGENI_OPENSANDBOX_BASE_URL=http://opensandbox-server.opensandbox-system.svc.cluster.local"
      : "";
    const outboundValueArgs = outboundFetchHelmValueArgs(env);
    const namespace = contract.runtime.namespace ?? "opengeni-local";
    const release = contract.runtime.releaseName;
    const values = `${helmValuesFile ?? "deploy/helm/opengeni/values.local-kubernetes.example.yaml"}${orchestratorValuesArg}`;
    const drainUpgradeCommand =
      `helm upgrade --install ${release} deploy/helm/opengeni --namespace ${namespace} --values ${values}${sandboxValueArgs} ` +
      `${HELM_APPLICATION_DRAIN_ARGS} --wait --timeout 10m`;
    const localImageCommands = [
      "docker build --platform linux/amd64 -f docker/opengeni.Dockerfile --target api -t opengeni-api:local-k8s .",
      "docker build --platform linux/amd64 -f docker/opengeni.Dockerfile --target worker -t opengeni-worker:local-k8s .",
      "OPENGENI_DEPLOYMENT_REVISION=${OPENGENI_DEPLOYMENT_REVISION:-local-k8s} docker build --platform linux/amd64 -f docker/opengeni.Dockerfile --target web --build-arg OPENGENI_DEPLOYMENT_REVISION -t opengeni-web:local-k8s .",
      "kind load docker-image opengeni-api:local-k8s opengeni-worker:local-k8s opengeni-web:local-k8s --name ${KIND_CLUSTER_NAME:-opengeni-local}",
    ];
    return [
      ...localImageCommands,
      `kubectl create namespace ${namespace} --dry-run=client -o yaml | kubectl apply -f -`,
      `kubectl -n ${namespace} create secret generic opengeni-runtime-local-k8s --from-literal=OPENGENI_ACCESS_KEY="$OPENGENI_ACCESS_KEY" --from-literal=OPENGENI_DATABASE_URL="postgres://opengeni_app:opengeni_app@opengeni-local-postgres:5432/opengeni" --from-literal=OPENGENI_MIGRATIONS_DATABASE_URL="postgres://opengeni:opengeni@opengeni-local-postgres:5432/opengeni" --from-literal=OPENGENI_APP_DATABASE_USER=opengeni_app --from-literal=OPENGENI_APP_DATABASE_PASSWORD=opengeni_app${sandboxSecretArgs} --dry-run=client -o yaml | kubectl apply -f -`,
      ...platformDependencies.flatMap((dependency) => dependency.installCommands),
      ...helmApplicationDrainCommands({
        contract,
        namespace,
        release,
        drainUpgradeCommand,
        env,
      }),
      `helm upgrade --install ${release} deploy/helm/opengeni --namespace ${namespace} --values ${values}${sandboxValueArgs}${outboundValueArgs} --wait --timeout 15m`,
    ];
  }
  const commands: string[] = [
    `kubectl create namespace ${contract.runtime.namespace ?? "opengeni"} --dry-run=client -o yaml | kubectl apply -f -`,
  ];
  if (terraformRoot) {
    const overlayArg = productOverlay === "none" ? "" : ` --product-overlay ${productOverlay}`;
    const runtimeImageEnvPrefix = `set -a && . .agent/generated/${contract.profile}/image-digests.env && set +a && `;
    commands.unshift(
      `terraform -chdir=${terraformRoot} init -backend=false`,
      `terraform -chdir=${terraformRoot} plan -var-file=terraform.tfvars`,
      `terraform -chdir=${terraformRoot} apply -var-file=terraform.tfvars`,
    );
    commands.push(
      `mkdir -p .agent/generated/${contract.profile}`,
      `terraform -chdir=${terraformRoot} output -json > .agent/generated/${contract.profile}/terraform-output.json`,
      ...imageBuildPushCommands(contract, terraformRoot),
      imageDigestResolutionCommand(contract, terraformRoot),
      `${runtimeImageEnvPrefix}OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" bun run deployment:runtime-artifacts -- --profile ${contract.profile}${overlayArg} --terraform-output .agent/generated/${contract.profile}/terraform-output.json --out-dir .agent/generated/${contract.profile}`,
      `kubectl -n ${contract.runtime.namespace ?? "opengeni"} create secret generic opengeni-runtime --from-env-file=.agent/generated/${contract.profile}/runtime.env --dry-run=client -o yaml | kubectl apply -f -`,
    );
  }
  for (const dependency of platformDependencies) {
    commands.push(...dependency.installCommands);
  }
  const generatedValuesArg = terraformRoot
    ? ` --values .agent/generated/${contract.profile}/helm-values.generated.yaml`
    : "";
  const valuesArg = `${helmValuesFile ? ` --values ${helmValuesFile}` : ""}${orchestratorValuesArg}${generatedValuesArg}`;
  const release = contract.runtime.releaseName;
  const namespace = contract.runtime.namespace ?? "opengeni";
  const drainUpgradeCommand =
    `helm upgrade --install ${release} deploy/helm/opengeni --namespace ${namespace}${valuesArg} ` +
    `${HELM_APPLICATION_DRAIN_ARGS} --wait --timeout 15m`;
  commands.push(
    ...helmApplicationDrainCommands({
      contract,
      namespace,
      release,
      drainUpgradeCommand,
      env,
    }),
    `helm upgrade --install ${release} deploy/helm/opengeni --namespace ${namespace}${valuesArg} --wait --timeout 15m`,
  );
  return commands;
}

function verifyCommands(
  contract: DeploymentContract,
  platformDependencies: PlatformDependencyPlan[],
  productOverlay: ProductOverlayId,
): string[] {
  const baseUrl = contract.ingress.enabled
    ? (contract.product.publicBaseUrl ?? "https://opengeni.example.com")
    : "http://127.0.0.1:18080";
  const conformance = `bun run deployment:conformance -- --base-url ${baseUrl}`;
  const overlayArg = productOverlay === "none" ? "" : ` --product-overlay ${productOverlay}`;
  return [
    ...platformDependencies.flatMap((dependency) => dependency.verifyCommands),
    `bun run deployment:preflight -- --profile ${contract.profile}${overlayArg} --check-env`,
    contract.access.mode === "sharedKey"
      ? `OPENGENI_CONFORMANCE_DEPLOYMENT_ACCESS_KEY="$OPENGENI_ACCESS_KEY" ${conformance}`
      : contract.product.accessMode === "managed"
        ? `OPENGENI_CONFORMANCE_PRODUCT_TOKEN="$OPENGENI_TEST_WORKSPACE_API_KEY" ${conformance}`
        : conformance,
  ];
}

function imageBuildPushCommands(contract: DeploymentContract, terraformRoot: string): string[] {
  if (contract.runtime.cloud === "azure") {
    return [
      `ACR_LOGIN_SERVER="$(terraform -chdir=${terraformRoot} output -raw acr_login_server)" && ACR_ACCESS_TOKEN="$(az acr login --name "\${ACR_LOGIN_SERVER%%.*}" --expose-token --query accessToken -o tsv)" && printf '%s' "$ACR_ACCESS_TOKEN" | docker login "$ACR_LOGIN_SERVER" --username 00000000-0000-0000-0000-000000000000 --password-stdin`,
      `ACR_LOGIN_SERVER="$(terraform -chdir=${terraformRoot} output -raw acr_login_server)" OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" docker build --platform \${OPENGENI_IMAGE_PLATFORM:-linux/amd64} -f docker/opengeni.Dockerfile --target api -t "$ACR_LOGIN_SERVER/opengeni-api:$OPENGENI_IMAGE_TAG" . && docker push "$ACR_LOGIN_SERVER/opengeni-api:$OPENGENI_IMAGE_TAG"`,
      `ACR_LOGIN_SERVER="$(terraform -chdir=${terraformRoot} output -raw acr_login_server)" OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" docker build --platform \${OPENGENI_IMAGE_PLATFORM:-linux/amd64} -f docker/opengeni.Dockerfile --target worker -t "$ACR_LOGIN_SERVER/opengeni-worker:$OPENGENI_IMAGE_TAG" . && docker push "$ACR_LOGIN_SERVER/opengeni-worker:$OPENGENI_IMAGE_TAG"`,
      `ACR_LOGIN_SERVER="$(terraform -chdir=${terraformRoot} output -raw acr_login_server)" OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" OPENGENI_DEPLOYMENT_REVISION="\${OPENGENI_DEPLOYMENT_REVISION:-$OPENGENI_IMAGE_TAG}" docker build --platform \${OPENGENI_IMAGE_PLATFORM:-linux/amd64} -f docker/opengeni.Dockerfile --target web --build-arg OPENGENI_DEPLOYMENT_REVISION -t "$ACR_LOGIN_SERVER/opengeni-web:$OPENGENI_IMAGE_TAG" . && docker push "$ACR_LOGIN_SERVER/opengeni-web:$OPENGENI_IMAGE_TAG"`,
    ];
  }
  if (contract.runtime.cloud === "aws") {
    return [
      `AWS_REGION="$(terraform -chdir=${terraformRoot} output -raw region)" && AWS_ACCOUNT_ID="$(terraform -chdir=${terraformRoot} output -raw account_id)" && aws ecr get-login-password --region "$AWS_REGION" | docker login --username AWS --password-stdin "$AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com"`,
      `API_IMAGE="$(terraform -chdir=${terraformRoot} output -json ecr_repository_urls | jq -r .api)" OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" docker build --platform \${OPENGENI_IMAGE_PLATFORM:-linux/amd64} -f docker/opengeni.Dockerfile --target api -t "$API_IMAGE:$OPENGENI_IMAGE_TAG" . && docker push "$API_IMAGE:$OPENGENI_IMAGE_TAG"`,
      `WORKER_IMAGE="$(terraform -chdir=${terraformRoot} output -json ecr_repository_urls | jq -r .worker)" OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" docker build --platform \${OPENGENI_IMAGE_PLATFORM:-linux/amd64} -f docker/opengeni.Dockerfile --target worker -t "$WORKER_IMAGE:$OPENGENI_IMAGE_TAG" . && docker push "$WORKER_IMAGE:$OPENGENI_IMAGE_TAG"`,
      `WEB_IMAGE="$(terraform -chdir=${terraformRoot} output -json ecr_repository_urls | jq -r .web)" OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" OPENGENI_DEPLOYMENT_REVISION="\${OPENGENI_DEPLOYMENT_REVISION:-$OPENGENI_IMAGE_TAG}" docker build --platform \${OPENGENI_IMAGE_PLATFORM:-linux/amd64} -f docker/opengeni.Dockerfile --target web --build-arg OPENGENI_DEPLOYMENT_REVISION -t "$WEB_IMAGE:$OPENGENI_IMAGE_TAG" . && docker push "$WEB_IMAGE:$OPENGENI_IMAGE_TAG"`,
    ];
  }
  if (contract.runtime.cloud === "gcp") {
    return [
      `GCP_IMAGE_REGISTRY="$(terraform -chdir=${terraformRoot} output -json helm_set_values | jq -r '."global.imageRegistry"')" && gcloud auth configure-docker "\${GCP_IMAGE_REGISTRY%%/*}" --quiet`,
      `GCP_IMAGE_REGISTRY="$(terraform -chdir=${terraformRoot} output -json helm_set_values | jq -r '."global.imageRegistry"')" OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" docker build --platform \${OPENGENI_IMAGE_PLATFORM:-linux/amd64} -f docker/opengeni.Dockerfile --target api -t "$GCP_IMAGE_REGISTRY/opengeni-api:$OPENGENI_IMAGE_TAG" . && docker push "$GCP_IMAGE_REGISTRY/opengeni-api:$OPENGENI_IMAGE_TAG"`,
      `GCP_IMAGE_REGISTRY="$(terraform -chdir=${terraformRoot} output -json helm_set_values | jq -r '."global.imageRegistry"')" OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" docker build --platform \${OPENGENI_IMAGE_PLATFORM:-linux/amd64} -f docker/opengeni.Dockerfile --target worker -t "$GCP_IMAGE_REGISTRY/opengeni-worker:$OPENGENI_IMAGE_TAG" . && docker push "$GCP_IMAGE_REGISTRY/opengeni-worker:$OPENGENI_IMAGE_TAG"`,
      `GCP_IMAGE_REGISTRY="$(terraform -chdir=${terraformRoot} output -json helm_set_values | jq -r '."global.imageRegistry"')" OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" OPENGENI_DEPLOYMENT_REVISION="\${OPENGENI_DEPLOYMENT_REVISION:-$OPENGENI_IMAGE_TAG}" docker build --platform \${OPENGENI_IMAGE_PLATFORM:-linux/amd64} -f docker/opengeni.Dockerfile --target web --build-arg OPENGENI_DEPLOYMENT_REVISION -t "$GCP_IMAGE_REGISTRY/opengeni-web:$OPENGENI_IMAGE_TAG" . && docker push "$GCP_IMAGE_REGISTRY/opengeni-web:$OPENGENI_IMAGE_TAG"`,
    ];
  }
  return [];
}

function imageDigestResolutionCommand(contract: DeploymentContract, terraformRoot: string): string {
  const output = `.agent/generated/${contract.profile}/image-digests.env`;
  const writeEnv =
    `umask 077 && { printf 'OPENGENI_API_IMAGE_DIGEST=%s\\n' "$OPENGENI_API_IMAGE_DIGEST"; ` +
    `printf 'OPENGENI_WORKER_IMAGE_DIGEST=%s\\n' "$OPENGENI_WORKER_IMAGE_DIGEST"; ` +
    `printf 'OPENGENI_WEB_IMAGE_DIGEST=%s\\n' "$OPENGENI_WEB_IMAGE_DIGEST"; ` +
    `printf 'OPENGENI_MIGRATIONS_IMAGE_DIGEST=%s\\n' "$OPENGENI_API_IMAGE_DIGEST"; } > ${output}`;
  if (contract.runtime.cloud === "azure") {
    return (
      `ACR_LOGIN_SERVER="$(terraform -chdir=${terraformRoot} output -raw acr_login_server)" && ` +
      `ACR_NAME="\${ACR_LOGIN_SERVER%%.*}" && OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" && ` +
      `OPENGENI_API_IMAGE_DIGEST="$(az acr repository show --name "$ACR_NAME" --image "opengeni-api:$OPENGENI_IMAGE_TAG" --query digest -o tsv)" && ` +
      `OPENGENI_WORKER_IMAGE_DIGEST="$(az acr repository show --name "$ACR_NAME" --image "opengeni-worker:$OPENGENI_IMAGE_TAG" --query digest -o tsv)" && ` +
      `OPENGENI_WEB_IMAGE_DIGEST="$(az acr repository show --name "$ACR_NAME" --image "opengeni-web:$OPENGENI_IMAGE_TAG" --query digest -o tsv)" && ${writeEnv}`
    );
  }
  if (contract.runtime.cloud === "aws") {
    return (
      `AWS_REGION="$(terraform -chdir=${terraformRoot} output -raw region)" && ` +
      `API_IMAGE="$(terraform -chdir=${terraformRoot} output -json ecr_repository_urls | jq -r .api)" && ` +
      `WORKER_IMAGE="$(terraform -chdir=${terraformRoot} output -json ecr_repository_urls | jq -r .worker)" && ` +
      `WEB_IMAGE="$(terraform -chdir=${terraformRoot} output -json ecr_repository_urls | jq -r .web)" && ` +
      `OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" && ` +
      `OPENGENI_API_IMAGE_DIGEST="$(aws ecr describe-images --region "$AWS_REGION" --repository-name "\${API_IMAGE#*/}" --image-ids imageTag="$OPENGENI_IMAGE_TAG" --query 'imageDetails[0].imageDigest' --output text)" && ` +
      `OPENGENI_WORKER_IMAGE_DIGEST="$(aws ecr describe-images --region "$AWS_REGION" --repository-name "\${WORKER_IMAGE#*/}" --image-ids imageTag="$OPENGENI_IMAGE_TAG" --query 'imageDetails[0].imageDigest' --output text)" && ` +
      `OPENGENI_WEB_IMAGE_DIGEST="$(aws ecr describe-images --region "$AWS_REGION" --repository-name "\${WEB_IMAGE#*/}" --image-ids imageTag="$OPENGENI_IMAGE_TAG" --query 'imageDetails[0].imageDigest' --output text)" && ${writeEnv}`
    );
  }
  if (contract.runtime.cloud === "gcp") {
    return (
      `GCP_IMAGE_REGISTRY="$(terraform -chdir=${terraformRoot} output -json helm_set_values | jq -r '."global.imageRegistry"')" && ` +
      `OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" && ` +
      `OPENGENI_API_IMAGE_DIGEST="$(gcloud artifacts docker images describe "$GCP_IMAGE_REGISTRY/opengeni-api:$OPENGENI_IMAGE_TAG" --format='value(image_summary.digest)')" && ` +
      `OPENGENI_WORKER_IMAGE_DIGEST="$(gcloud artifacts docker images describe "$GCP_IMAGE_REGISTRY/opengeni-worker:$OPENGENI_IMAGE_TAG" --format='value(image_summary.digest)')" && ` +
      `OPENGENI_WEB_IMAGE_DIGEST="$(gcloud artifacts docker images describe "$GCP_IMAGE_REGISTRY/opengeni-web:$OPENGENI_IMAGE_TAG" --format='value(image_summary.digest)')" && ${writeEnv}`
    );
  }
  throw new Error(`immutable image digest resolution is unsupported for ${contract.runtime.cloud}`);
}

function destroyCommands(
  contract: DeploymentContract,
  terraformRoot: string | null,
  platformDependencies: PlatformDependencyPlan[],
): string[] {
  if (contract.profile === "local-compose") {
    return ["docker compose down --remove-orphans"];
  }
  const commands = [
    `helm uninstall ${contract.runtime.releaseName} --namespace ${contract.runtime.namespace ?? "opengeni"} --ignore-not-found`,
    `kubectl delete namespace ${contract.runtime.namespace ?? "opengeni"} --ignore-not-found`,
  ];
  for (const dependency of [...platformDependencies].reverse()) {
    commands.push(...dependency.destroyCommands);
  }
  if (platformDependencies.some((dependency) => dependency.namespace === "opengeni-platform")) {
    commands.push("kubectl delete namespace opengeni-platform --ignore-not-found");
  }
  if (terraformRoot) {
    commands.push(`terraform -chdir=${terraformRoot} destroy -var-file=terraform.tfvars`);
  }
  return commands;
}

/** The NetworkPolicy in
 * deploy/stacks/opensandbox-sandbox-egress-networkpolicy.yaml. */
export const OPENSANDBOX_SANDBOX_EGRESS_POLICY_NAME = "opengeni-sandbox-egress";

/** The NetworkPolicy in
 * deploy/stacks/opensandbox-sandbox-ingress-networkpolicy.yaml. */
export const OPENSANDBOX_SANDBOX_INGRESS_POLICY_NAME = "opengeni-sandbox-ingress";

/** A typo must not silently drop a default boundary, so an opt-out variable
 * accepts only enabled (or unset) and disabled. */
function opensandboxPolicySwitch(
  env: Record<string, string | undefined>,
  name: string,
  purpose: string,
): boolean {
  const value = env[name]?.trim();
  if (value === undefined || value === "" || value === "enabled") return true;
  if (value === "disabled") return false;
  throw new Error(`${name} must be enabled or disabled; unset keeps ${purpose}`);
}

/** Sandbox Pods are denied the cloud metadata endpoints unless the operator
 * sets OPENGENI_OPENSANDBOX_METADATA_EGRESS_POLICY=disabled, which is also how
 * the default is replaced by a stricter allowlist. NetworkPolicy allows add
 * up, so the default has to go before a narrower one can take effect. */
function opensandboxMetadataEgressPolicyEnabled(env: Record<string, string | undefined>): boolean {
  return opensandboxPolicySwitch(
    env,
    "OPENGENI_OPENSANDBOX_METADATA_EGRESS_POLICY",
    "the default sandbox egress policy that blocks the cloud metadata endpoints",
  );
}

/** Sandbox Pods accept connections only from the OpenSandbox server, ingress
 * gateway and controller unless the operator sets
 * OPENGENI_OPENSANDBOX_SANDBOX_INGRESS_POLICY=disabled. Another source is
 * allowed by adding a policy next to the default, so the opt-out is for an
 * operator who replaces the default with their own. */
function opensandboxSandboxIngressPolicyEnabled(env: Record<string, string | undefined>): boolean {
  return opensandboxPolicySwitch(
    env,
    "OPENGENI_OPENSANDBOX_SANDBOX_INGRESS_POLICY",
    "the default sandbox ingress policy that keeps sandboxes from connecting to each other",
  );
}

function platformDependencyPlans(
  contract: DeploymentContract,
  env: Record<string, string | undefined> = {},
): PlatformDependencyPlan[] {
  if (contract.runtime.platform !== "kubernetes") {
    return [];
  }
  const managesOfficialCoreDependencies = [
    "azure-managed",
    "aws-managed",
    "gcp-managed",
    "self-contained-kubernetes",
  ].includes(contract.profile);
  const namespace = "opengeni-platform";
  const out: PlatformDependencyPlan[] = [];
  if (managesOfficialCoreDependencies && contract.nats.mode === "external") {
    out.push({
      id: "nats",
      lifecycle: "officialChart",
      namespace,
      releaseName: "opengeni-nats",
      chartRepoName: "nats",
      chartRepoUrl: "https://nats-io.github.io/k8s/helm/charts",
      chartName: "nats/nats",
      valuesFile: "deploy/stacks/official-nats.values.yaml",
      runtimeEnv: {
        OPENGENI_NATS_URL: "nats://opengeni-nats.opengeni-platform.svc.cluster.local:4222",
      },
      requiredEnvVars: [],
      requiredSecretKeys: [],
      installCommands: [
        "helm repo add nats https://nats-io.github.io/k8s/helm/charts",
        "helm repo update nats",
        "kubectl create namespace opengeni-platform --dry-run=client -o yaml | kubectl apply -f -",
        "helm upgrade --install opengeni-nats nats/nats --version 2.14.0 --namespace opengeni-platform --values deploy/stacks/official-nats.values.yaml",
        "kubectl apply -f deploy/stacks/opengeni-platform-networkpolicies.yaml",
      ],
      verifyCommands: [
        "kubectl -n opengeni-platform rollout status statefulset/opengeni-nats --timeout=180s",
        "kubectl -n opengeni-platform get svc opengeni-nats",
        "helm test opengeni-nats --namespace opengeni-platform --timeout 180s",
      ],
      destroyCommands: [
        "helm uninstall opengeni-nats --namespace opengeni-platform --ignore-not-found",
      ],
      notes: [
        "The official NATS chart is lifecycle-managed by the stack wrapper, not by the Opengeni app chart.",
        "The service is ClusterIP-only; do not expose NATS with LoadBalancer or public ingress for the default stack.",
      ],
    });
  }
  if (managesOfficialCoreDependencies && contract.temporal.mode === "external") {
    const temporalTlsEnv =
      contract.runtime.cloud === "aws"
        ? `TEMPORAL_POSTGRES_TLS_ENABLED="\${TEMPORAL_POSTGRES_TLS_ENABLED:-true}" TEMPORAL_POSTGRES_TLS_CA_FILE="\${TEMPORAL_POSTGRES_TLS_CA_FILE:-/etc/opengeni/postgres-ca/ca.pem}" TEMPORAL_POSTGRES_TLS_CA_CONFIG_MAP_NAME="\${TEMPORAL_POSTGRES_TLS_CA_CONFIG_MAP_NAME:-opengeni-postgres-ca}"`
        : ["azure", "gcp"].includes(contract.runtime.cloud)
          ? `TEMPORAL_POSTGRES_TLS_ENABLED="\${TEMPORAL_POSTGRES_TLS_ENABLED:-true}"`
          : "";
    const temporalValuesCommand = `${temporalTlsEnv ? `${temporalTlsEnv} ` : ""}bun run deployment:temporal-values -- --out .agent/generated/${contract.profile}/official-temporal-postgres.values.yaml`;
    const temporalTlsPrepCommands =
      contract.runtime.cloud === "aws"
        ? [
            `curl -fsSL https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem -o .agent/generated/${contract.profile}/rds-global-bundle.pem`,
            `kubectl -n opengeni-platform create configmap opengeni-postgres-ca --from-file=ca.pem=.agent/generated/${contract.profile}/rds-global-bundle.pem --dry-run=client -o yaml | kubectl apply -f -`,
          ]
        : [];
    out.push({
      id: "temporal",
      lifecycle: "officialChart",
      namespace,
      releaseName: "opengeni-temporal",
      chartRepoName: "temporal",
      chartRepoUrl: "https://go.temporal.io/helm-charts",
      chartName: "temporal/temporal",
      valuesFile: "deploy/stacks/official-temporal-postgres.values.example.yaml",
      runtimeEnv: {
        OPENGENI_TEMPORAL_HOST:
          "opengeni-temporal-frontend.opengeni-platform.svc.cluster.local:7233",
      },
      requiredEnvVars: ["TEMPORAL_POSTGRES_HOST", "TEMPORAL_POSTGRES_PASSWORD"],
      requiredSecretKeys: ["opengeni-temporal-postgres/password"],
      installCommands: [
        "helm repo add temporal https://go.temporal.io/helm-charts",
        "helm repo update temporal",
        "kubectl create namespace opengeni-platform --dry-run=client -o yaml | kubectl apply -f -",
        `mkdir -p .agent/generated/${contract.profile}`,
        ...temporalTlsPrepCommands,
        temporalValuesCommand,
        'kubectl -n opengeni-platform create secret generic opengeni-temporal-postgres --from-literal=password="$TEMPORAL_POSTGRES_PASSWORD" --dry-run=client -o yaml | kubectl apply -f -',
        `helm upgrade --install opengeni-temporal temporal/temporal --version 1.2.0 --namespace opengeni-platform --values .agent/generated/${contract.profile}/official-temporal-postgres.values.yaml`,
        "kubectl -n opengeni-platform delete job opengeni-temporal-register-default-namespace --ignore-not-found",
        "kubectl apply -f deploy/stacks/official-temporal-namespace-job.yaml",
        "kubectl -n opengeni-platform wait --for=condition=complete job/opengeni-temporal-register-default-namespace --timeout=180s",
        "kubectl apply -f deploy/stacks/opengeni-platform-networkpolicies.yaml",
      ],
      verifyCommands: [
        "kubectl -n opengeni-platform rollout status deployment/opengeni-temporal-frontend --timeout=300s",
        "kubectl -n opengeni-platform exec deploy/opengeni-temporal-admintools -- temporal operator namespace describe default --address opengeni-temporal-frontend:7233",
        "kubectl -n opengeni-platform get svc opengeni-temporal-frontend",
        "helm test opengeni-temporal --namespace opengeni-platform --timeout 300s",
      ],
      destroyCommands: [
        "helm uninstall opengeni-temporal --namespace opengeni-platform --ignore-not-found",
      ],
      notes: [
        "The official Temporal chart is lifecycle-managed by the stack wrapper, not by the Opengeni app chart.",
        "The example values require an existing Postgres database/schema pair for Temporal persistence; use managed cloud Postgres or a customer database, not the Opengeni chart's disposable Postgres fixture.",
      ],
    });
  }
  if (contract.sandbox.backend === "opensandbox") {
    const opensandboxNamespace = "opensandbox-system";
    const dataplaneNamespace = "opensandbox";
    const generatedDir = `.agent/generated/${contract.profile}/opensandbox`;
    const chartArchive = `${generatedDir}/opensandbox-0.2.0.tgz`;
    const batchSandboxTemplate =
      contract.runtime.cloud === "azure"
        ? "deploy/stacks/opensandbox-batchsandbox-template.azure.yaml"
        : "deploy/stacks/opensandbox-batchsandbox-template.yaml";
    const metadataEgressPolicy = opensandboxMetadataEgressPolicyEnabled(env);
    const sandboxIngressPolicy = opensandboxSandboxIngressPolicyEnabled(env);
    out.push({
      id: "opensandbox",
      lifecycle: "officialChart",
      namespace: opensandboxNamespace,
      releaseName: "opensandbox",
      chartRepoName: null,
      chartRepoUrl: null,
      chartName: "opensandbox-group/OpenSandbox@88004c989e334ffd7811acbe193cddcd9014f14e",
      valuesFile: "deploy/stacks/official-opensandbox.values.yaml",
      runtimeEnv: {
        OPENGENI_OPENSANDBOX_BASE_URL:
          "http://opensandbox-server.opensandbox-system.svc.cluster.local",
      },
      requiredEnvVars: ["OPENGENI_OPENSANDBOX_API_KEY", "OPENGENI_OPENSANDBOX_IMAGE"],
      requiredSecretKeys: ["opensandbox-api-key/api-key"],
      installCommands: [
        `mkdir -p ${generatedDir}`,
        `scripts/operator/prepare-opensandbox-chart.sh ${generatedDir}`,
        `kubectl create namespace ${opensandboxNamespace} --dry-run=client -o yaml | kubectl apply -f -`,
        `kubectl create namespace ${dataplaneNamespace} --dry-run=client -o yaml | kubectl apply -f -`,
        // Before the chart, so no sandbox Pod ever starts without it.
        metadataEgressPolicy
          ? "kubectl apply -f deploy/stacks/opensandbox-sandbox-egress-networkpolicy.yaml"
          : `kubectl -n ${dataplaneNamespace} delete networkpolicy ${OPENSANDBOX_SANDBOX_EGRESS_POLICY_NAME} --ignore-not-found`,
        sandboxIngressPolicy
          ? "kubectl apply -f deploy/stacks/opensandbox-sandbox-ingress-networkpolicy.yaml"
          : `kubectl -n ${dataplaneNamespace} delete networkpolicy ${OPENSANDBOX_SANDBOX_INGRESS_POLICY_NAME} --ignore-not-found`,
        `kubectl -n ${opensandboxNamespace} create secret generic opensandbox-api-key --from-literal=api-key="$OPENGENI_OPENSANDBOX_API_KEY" --dry-run=client -o yaml | kubectl apply -f -`,
        `scripts/operator/ensure-opensandbox-secure-access-secret.sh ${opensandboxNamespace} opensandbox-secure-access`,
        `kubectl -n ${opensandboxNamespace} create configmap opensandbox-secure-access-runtime-config --from-file=materialize-secure-access-config.py=scripts/operator/opensandbox-materialize-secure-access-config.py --dry-run=client -o yaml | kubectl apply -f -`,
        `kubectl apply -f ${batchSandboxTemplate}`,
        "kubectl apply -f deploy/stacks/opensandbox-controller-metrics-service.yaml",
        `helm upgrade --install opensandbox ${chartArchive} --namespace ${opensandboxNamespace} --values deploy/stacks/official-opensandbox.values.yaml --post-renderer scripts/operator/opensandbox-image-post-renderer.sh --wait --timeout 15m`,
      ],
      verifyCommands: [
        `helm lint ${chartArchive} --values deploy/stacks/official-opensandbox.values.yaml`,
        `kubectl -n ${opensandboxNamespace} rollout status deployment/opensandbox-controller-manager --timeout=300s`,
        `kubectl -n ${opensandboxNamespace} rollout status deployment/opensandbox-server --timeout=300s`,
        `kubectl -n ${opensandboxNamespace} get svc opensandbox-server -o jsonpath='{.spec.type}' | grep -qx ClusterIP`,
        `kubectl -n ${opensandboxNamespace} get svc opensandbox-ingress-gateway -o jsonpath='{.spec.type}' | grep -qx ClusterIP`,
        `kubectl -n ${opensandboxNamespace} rollout status deployment/opensandbox-ingress-gateway --timeout=300s`,
        `kubectl -n ${opensandboxNamespace} get secret opensandbox-secure-access -o jsonpath='{.data.active-key}' | grep -q .`,
        `kubectl -n ${opensandboxNamespace} get configmap opensandbox-secure-access-runtime-config -o go-template='{{index .data "materialize-secure-access-config.py"}}' | grep -q materialize`,
        `kubectl -n ${opensandboxNamespace} get svc opensandbox-controller-metrics -o jsonpath='{.spec.type}' | grep -qx ClusterIP`,
        `kubectl -n ${opensandboxNamespace} get secret opensandbox-api-key -o jsonpath='{.data.api-key}' | grep -q .`,
        `kubectl get crd batchsandboxes.sandbox.opensandbox.io pools.sandbox.opensandbox.io sandboxsnapshots.sandbox.opensandbox.io`,
        ...(metadataEgressPolicy
          ? [
              `kubectl -n ${dataplaneNamespace} get networkpolicy ${OPENSANDBOX_SANDBOX_EGRESS_POLICY_NAME}`,
            ]
          : []),
        ...(sandboxIngressPolicy
          ? [
              `kubectl -n ${dataplaneNamespace} get networkpolicy ${OPENSANDBOX_SANDBOX_INGRESS_POLICY_NAME}`,
            ]
          : []),
      ],
      destroyCommands: [
        `kubectl -n ${dataplaneNamespace} delete batchsandboxes.sandbox.opensandbox.io,pools.sandbox.opensandbox.io --all --ignore-not-found --wait=true --timeout=15m`,
        `helm uninstall opensandbox --namespace ${opensandboxNamespace} --ignore-not-found`,
        `kubectl delete namespace ${dataplaneNamespace} ${opensandboxNamespace} --ignore-not-found --wait=true --timeout=15m`,
        "kubectl delete crd batchsandboxes.sandbox.opensandbox.io pools.sandbox.opensandbox.io sandboxsnapshots.sandbox.opensandbox.io --ignore-not-found",
      ],
      notes: [
        "OpenSandbox is lifecycle-managed from the exact upstream source commit and checksums in deploy/stacks/opensandbox-source.lock; its templates are not copied into the Opengeni app chart.",
        "The lifecycle service is ClusterIP-only and its lifecycle routes are API-key authenticated. Exec and files stay on that private server-proxy. Channel B (browserd, noVNC, ttyd) uses the ClusterIP ingress gateway in URI mode with OSEP-0011 signed endpoints; put a TLS terminator in front of that ClusterIP in production rather than forking the upstream Service to LoadBalancer.",
        "Official server v0.2.2 ignores OPENSANDBOX_SECURE_ACCESS_* env. The image post-renderer adds an initContainer that materializes [ingress.secure_access] into a writable runtime TOML from Secret opensandbox-secure-access so keys never enter git or the server ConfigMap. Helm 4 cannot pass a script to --post-renderer; use helm template | scripts/operator/opensandbox-image-post-renderer.sh | kubectl apply -f -.",
        contract.runtime.cloud === "azure"
          ? "The Azure BatchSandbox template requires the optional Terraform sandbox node pool label and taint contract."
          : "The generic BatchSandbox template has no cloud-specific node selector and works on ordinary Kubernetes or k3s nodes.",
        "Native OpenSandbox snapshots remain disabled; Opengeni portable workspace archives in object storage are authoritative in v1.",
        metadataEgressPolicy
          ? `deploy/stacks/opensandbox-sandbox-egress-networkpolicy.yaml denies every Pod in the ${dataplaneNamespace} namespace egress to the cloud instance metadata endpoints and allows everything else. It protects nothing unless the cluster enforces Kubernetes NetworkPolicy, and the object existing does not prove that: run the probe in docs/deployment.md ("Sandbox egress and the cloud metadata endpoints") against the live cluster.`
          : `OPENGENI_OPENSANDBOX_METADATA_EGRESS_POLICY=disabled: this plan removes the default sandbox egress policy, so Pods in the ${dataplaneNamespace} namespace can reach the cloud instance metadata endpoints unless your own policy or the cloud's own controls block them.`,
        sandboxIngressPolicy
          ? `deploy/stacks/opensandbox-sandbox-ingress-networkpolicy.yaml lets Pods in the ${dataplaneNamespace} namespace accept connections only from the OpenSandbox server, ingress gateway and controller, so code in one sandbox cannot reach another sandbox's execd by Pod IP. Like the egress policy it needs a cluster that enforces Kubernetes NetworkPolicy; run the probe in docs/deployment.md ("Sandbox ingress isolation") against the live cluster.`
          : `OPENGENI_OPENSANDBOX_SANDBOX_INGRESS_POLICY=disabled: this plan removes the default sandbox ingress policy, so code in one sandbox can reach another sandbox's execd, which runs commands without authentication, unless your own policy blocks it.`,
      ],
    });
  }
  return out;
}

function usesOfficialPlatformChart(
  contract: DeploymentContract,
  id: PlatformDependencyPlan["id"],
): boolean {
  return platformDependencyPlans(contract).some(
    (dependency) => dependency.id === id && dependency.lifecycle === "officialChart",
  );
}

/** What the operator has to know about NetworkPolicy enforcement on the
 * cluster this plan targets: which shipped Terraform root leaves it without a
 * policy engine, or that the plan cannot tell for a cluster it does not
 * create. */
function sandboxEgressPolicyEngineNote(contract: DeploymentContract): string {
  switch (terraformRootFor(contract)) {
    case "deploy/terraform/azure":
      return "The Azure Terraform root installs no network policy engine unless aks.network_policy is set, and AKS without one ignores NetworkPolicy. Set it when creating the cluster; on an existing cluster AKS reimages every node pool at once to install it, so plan that as maintenance.";
    case "deploy/terraform/aws":
      return "The AWS Terraform root does not turn on network policy in the Amazon VPC CNI, and EKS without it ignores NetworkPolicy. Enable it on the vpc-cni add-on in strict mode (NETWORK_POLICY_ENFORCING_MODE=strict, after adding policies for everything else the cluster runs, CoreDNS included), or install another policy engine that enforces from Pod startup: in the default standard mode a new sandbox Pod allows all traffic until its rules are programmed. See https://docs.aws.amazon.com/eks/latest/userguide/cni-network-policy-configure.html.";
    case "deploy/terraform/gcp":
      return "The Google Cloud Terraform root creates the GKE cluster without network policy enforcement or Dataplane V2, and GKE without either ignores NetworkPolicy. Enable one of them.";
    default:
      return "This plan does not create the cluster, so confirm its network plugin enforces NetworkPolicy.";
  }
}

function planNotes(
  contract: DeploymentContract,
  env: Record<string, string | undefined> = {},
): string[] {
  const notes = [
    "Keep provider resource names, generated credentials, kubeconfigs, Terraform state, and filled tfvars in private operator-controlled storage outside the repository.",
    "Use the generated destroy commands as the baseline cleanup path for environments created from this plan.",
  ];
  if (contract.access.mode === "sharedKey") {
    notes.push(
      "Generate OPENGENI_ACCESS_KEY outside source control and provide it through the runtime secret path.",
    );
  }
  if (contract.nats.mode === "external") {
    notes.push(
      "NATS is intentionally outside the Opengeni app chart; use an existing endpoint or the official NATS Helm chart.",
    );
  }
  if (contract.temporal.mode === "external") {
    notes.push(
      "Temporal is intentionally outside the Opengeni app chart; use Temporal Cloud, an existing endpoint, or the official Temporal Helm chart.",
    );
  }
  if (temporalDisabled(contract)) {
    notes.push(
      "The Postgres orchestrator runs without Temporal: the plan installs no Temporal server and sets no Temporal settings. Moving an existing release off Temporal follows the Postgres orchestrator section of docs/deployment.md.",
    );
  } else if (contract.orchestrator?.backend === "postgres") {
    notes.push(
      "The Postgres orchestrator starts new work while the processes keep running Temporal to drain the work it still owns. Remove Temporal only after it owns nothing (docs/deployment.md).",
    );
  }
  if (contract.sandbox.backend === "opensandbox") {
    notes.push(
      "OpenSandbox is optional and planned only because this deployment explicitly selects sandbox.backend=opensandbox; the default Modal and other backend plans are unchanged.",
    );
    if (contract.runtime.platform === "kubernetes") {
      const metadataEgress = opensandboxMetadataEgressPolicyEnabled(env);
      const sandboxIngress = opensandboxSandboxIngressPolicyEnabled(env);
      const enforced = (subject: string, probes: string) =>
        `${subject}, which only a cluster with a policy engine enforces. ${sandboxEgressPolicyEngineNote(contract)} Prove it on the live cluster with ${probes} in docs/deployment.md.`;
      if (metadataEgress && sandboxIngress) {
        notes.push(
          enforced(
            "Sandbox Pods are denied the cloud instance metadata endpoints, and connections from other sandboxes, by NetworkPolicies",
            'the probes in "Sandbox egress and the cloud metadata endpoints" and "Sandbox ingress isolation"',
          ),
        );
      } else if (metadataEgress) {
        notes.push(
          enforced(
            "Sandbox Pods are denied the cloud instance metadata endpoints by a NetworkPolicy",
            'the probe in "Sandbox egress and the cloud metadata endpoints"',
          ),
        );
      } else if (sandboxIngress) {
        notes.push(
          enforced(
            "Sandbox Pods are denied connections from other sandboxes by a NetworkPolicy",
            'the probe in "Sandbox ingress isolation"',
          ),
        );
      }
      if (!metadataEgress) {
        notes.push(
          "OPENGENI_OPENSANDBOX_METADATA_EGRESS_POLICY=disabled removes the default sandbox egress policy: sandbox Pods can reach the cloud instance metadata endpoints unless your own policy or the cloud's own controls block them.",
        );
      }
      if (!sandboxIngress) {
        notes.push(
          "OPENGENI_OPENSANDBOX_SANDBOX_INGRESS_POLICY=disabled removes the default sandbox ingress policy: code in one sandbox can reach another sandbox's execd, which runs commands without authentication, unless your own policy blocks it.",
        );
      }
    }
  }
  if (contract.profile === "single-node-kubernetes") {
    notes.push(
      "This profile is one persistent machine with no service redundancy; Kubernetes owns restart, volume, and upgrade sequencing only.",
      "Bind NodePorts to loopback and expose only the documented edge ports through the private network boundary.",
      "Create the runtime, migration, Postgres, and Garage Secrets (env keys plus garage.toml) before the two-phase Helm bootstrap.",
    );
  }
  return notes;
}

function secretLikeRuntimeEnv(name: string): boolean {
  return (
    name.includes("KEY") ||
    name.includes("SECRET") ||
    name.includes("TOKEN") ||
    name.includes("PASSWORD") ||
    name.includes("SEED") ||
    name.includes("CONNECTION_STRING") ||
    name === "OPENGENI_DATABASE_URL"
  );
}

function runtimeDatabaseUrlRequired(contract: DeploymentContract): boolean {
  return (
    contract.database.mode !== "inCluster" ||
    contract.profile === "single-node-kubernetes" ||
    contract.profile.startsWith("preview")
  );
}

function profileRequiredSecretKeys(contract: DeploymentContract): string[] {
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

function runtimeEnvFileValue(value: string | undefined): string {
  return (value ?? "").replace(/\r\n/g, "\\n").replace(/\n/g, "\\n").replace(/\r/g, "\\n");
}

function compactBase64Env(value: string | undefined): string | undefined {
  return value?.replace(/\s/g, "");
}

function check(id: PreflightCheckId, required: boolean, description: string): PreflightCheck {
  return { id, required, description };
}

function requireModeReference(
  ctx: z.RefinementCtx,
  path: Array<string | number>,
  mode: DependencyMode,
  external: ExternalServiceRef | undefined,
  managed: ManagedServiceRef | undefined,
): void {
  if (mode === "external" && !external) {
    ctx.addIssue({
      code: "custom",
      path: [...path, "external"],
      message: "external mode requires an external service reference",
    });
  }
  if (mode === "managed" && !managed) {
    ctx.addIssue({
      code: "custom",
      path: [...path, "managed"],
      message: "managed mode requires a managed service reference",
    });
  }
}

interface RuntimeEnvEntry {
  key: string;
  value: string | undefined;
  required: boolean;
  fromSensitiveTerraformOutput?: string;
}

function runtimeEnvValues(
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

function inferredOpenAiProvider(env: Record<string, string | undefined>): "openai" | "azure" {
  if (env.OPENGENI_OPENAI_PROVIDER === "openai" || env.OPENGENI_OPENAI_PROVIDER === "azure") {
    return env.OPENGENI_OPENAI_PROVIDER;
  }
  if (
    env.OPENGENI_AZURE_OPENAI_API_KEY ||
    env.OPENGENI_AZURE_OPENAI_BASE_URL ||
    env.OPENGENI_AZURE_OPENAI_ENDPOINT
  ) {
    return "azure";
  }
  return "openai";
}

function defaultAstraModel(env: Record<string, string | undefined>): string {
  return inferredOpenAiProvider(env) === "azure" ? "gpt-6.2-astra" : "gpt-6.3-astra";
}

function defaultOpenAiAllowedModels(env: Record<string, string | undefined>): string {
  const previous = "gpt-6.2-astra,gpt-6.2-sol,gpt-6-sol,gpt-6-luna";
  return inferredOpenAiProvider(env) === "azure" ? previous : `gpt-6.3-astra,${previous}`;
}

function azureOpenAIApiVersionRequired(env: Record<string, string | undefined>): boolean {
  const baseUrl = env.OPENGENI_AZURE_OPENAI_BASE_URL?.replace(/\/+$/, "").toLowerCase();
  return !baseUrl || !baseUrl.endsWith("/openai/v1");
}

function platformRuntimeEnv(contract: DeploymentContract, key: string): string | undefined {
  for (const dependency of platformDependencyPlans(contract)) {
    const value = dependency.runtimeEnv[key];
    if (value) return value;
  }
  return undefined;
}

function requiredEnv(key: string, value: string | undefined): RuntimeEnvEntry {
  return { key, value: nonEmpty(value), required: true };
}

/** Everything about the SMTP relay except its required host. */
const MANAGED_EMAIL_SMTP_OPTIONAL_ENV = [
  "OPENGENI_SMTP_PORT",
  "OPENGENI_SMTP_TLS_MODE",
  "OPENGENI_SMTP_ALLOW_PLAINTEXT",
  "OPENGENI_SMTP_TLS_VERIFY",
  "OPENGENI_SMTP_TLS_CA_CERTIFICATE_BASE64",
  "OPENGENI_SMTP_USERNAME",
  "OPENGENI_SMTP_PASSWORD",
  "OPENGENI_SMTP_CONNECT_TIMEOUT_MS",
  "OPENGENI_SMTP_SOCKET_TIMEOUT_MS",
  "OPENGENI_SMTP_SEND_TIMEOUT_MS",
] as const;

const MANAGED_AUTH_APPLE_ENV = [
  "OPENGENI_MANAGED_AUTH_APPLE_CLIENT_ID",
  "OPENGENI_MANAGED_AUTH_APPLE_TEAM_ID",
  "OPENGENI_MANAGED_AUTH_APPLE_KEY_ID",
  "OPENGENI_MANAGED_AUTH_APPLE_PRIVATE_KEY",
  "OPENGENI_MANAGED_AUTH_APPLE_APP_BUNDLE_IDENTIFIER",
] as const;

const MANAGED_AUTH_MICROSOFT_ENV = [
  "OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_ID",
  "OPENGENI_MANAGED_AUTH_MICROSOFT_PRIVATE_KEY",
  "OPENGENI_MANAGED_AUTH_MICROSOFT_CERTIFICATE_THUMBPRINT",
  "OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_SECRET",
] as const;

function valueEnv(key: string, value: string | undefined): RuntimeEnvEntry {
  return { key, value: nonEmpty(value), required: false };
}

function envOrRequiredRuntime(
  key: string,
  value: string | undefined,
  required: boolean,
): RuntimeEnvEntry {
  return required ? requiredEnv(key, value) : valueEnv(key, value);
}

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const resolved = nonEmpty(value);
    if (resolved) {
      return resolved;
    }
  }
  return undefined;
}

function dedupeRuntimeEnv(entries: RuntimeEnvEntry[]): RuntimeEnvEntry[] {
  const byKey = new Map<string, RuntimeEnvEntry>();
  for (const entry of entries) {
    const existing = byKey.get(entry.key);
    if (!existing) {
      byKey.set(entry.key, entry);
      continue;
    }
    byKey.set(entry.key, {
      ...existing,
      value: existing.value || entry.value,
      required: existing.required || entry.required,
      ...(existing.fromSensitiveTerraformOutput || entry.fromSensitiveTerraformOutput
        ? {
            fromSensitiveTerraformOutput:
              existing.fromSensitiveTerraformOutput ?? entry.fromSensitiveTerraformOutput,
          }
        : {}),
    });
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function terraformOutputString(outputs: TerraformOutputs, name: string): string | undefined {
  const value = outputs[name]?.value;
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function terraformOutputObject(outputs: TerraformOutputs, name: string): Record<string, string> {
  const value = outputs[name]?.value;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string" && item.trim().length > 0) {
      out[key] = item;
    }
  }
  return out;
}

function addGeneratedImageValues(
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

function addRuntimeConfigHelmValues(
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

function mcpOauthDeploymentEnabled(env: Record<string, string | undefined>): boolean {
  const normalized = env.OPENGENI_MCP_OAUTH_ENABLED?.trim().toLowerCase();
  return normalized !== undefined && ["true", "1", "yes", "y", "on"].includes(normalized);
}

function assertMcpOauthDeploymentContract(
  contract: DeploymentContract,
  env: Record<string, string | undefined>,
): void {
  if (!mcpOauthDeploymentEnabled(env)) return;
  if (contract.product.accessMode === "configured") {
    throw new Error(
      "OPENGENI_MCP_OAUTH_ENABLED=true requires managed or local product access mode",
    );
  }
}

function hostnameForUrl(value: string): string | undefined {
  try {
    return new URL(value).hostname;
  } catch {
    return undefined;
  }
}

function nestedObjectFromHelmSetValues(values: Record<string, string>): Record<string, unknown> {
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

function renderYaml(value: unknown, indent = 0): string {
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
