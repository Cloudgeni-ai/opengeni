import type { SandboxBackend } from "./contract";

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
  // Removed. Kept only so a stored contract still parses; parseDeploymentContract
  // refuses to plan it.
  opensandbox: { required: [], optional: [] },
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
  "OPENGENI_SANDBOX_ARCHIVE_RETIREMENT",
  "OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_MS",
  "OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_QUARANTINE_MS",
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
 * never reach a sandbox. Unset keeps the tools off. A test in
 * @opengeni/config checks that every variable it reads is listed here. */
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
export function outboundFetchHelmValueArgs(env: Record<string, string | undefined>): string {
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
export function assertNoRetiredTrustedProxyHops(env: Record<string, string | undefined>): void {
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
