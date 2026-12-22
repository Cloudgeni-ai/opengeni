import {
  DEFAULT_OPENROUTER_MODEL_ID,
  DEFAULT_MODEL_COST_POLICY_JSON,
  DEFAULT_GOAL_IDLE_BACKOFF_MS,
  DEFAULT_GOAL_IDLE_BACKOFF_MAX_MS,
  DEFAULT_AGENT_INSTRUCTIONS,
  DEFAULT_TURN_WORKER_SHUTDOWN_GRACE_MS,
  DEFAULT_TURN_WORKER_SHUTDOWN_FORCE_MS,
  DEFAULT_BILLING_LEGACY_ACCOUNT_IDS,
  DEFAULT_REASONING_SUMMARIES,
  DEFAULT_KNOWLEDGE_INDEX_JOBS_PER_ROUND,
  MAX_KNOWLEDGE_INDEX_JOBS_PER_ROUND,
  DEFAULT_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST,
  MAX_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST,
  DEFAULT_KNOWLEDGE_INDEX_PASS_BUDGET_MS,
  MAX_KNOWLEDGE_INDEX_PASS_BUDGET_MS,
  DEFAULT_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE,
  MAX_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE,
} from "./defaults";
export {
  DEFAULT_OPENROUTER_MODEL_ID,
  DEFAULT_MODEL_COST_POLICY_JSON,
  DEFAULT_GOAL_IDLE_BACKOFF_MS,
  DEFAULT_GOAL_IDLE_BACKOFF_MAX_MS,
  AGENT_INSTRUCTIONS_CORE_PLACEHOLDER,
  DEFAULT_AGENT_INSTRUCTIONS,
  DEFAULT_TURN_WORKER_SHUTDOWN_GRACE_MS,
  DEFAULT_TURN_WORKER_SHUTDOWN_FORCE_MS,
  DEFAULT_BILLING_LEGACY_ACCOUNT_IDS,
  DEFAULT_REASONING_SUMMARIES,
  DEFAULT_KNOWLEDGE_INDEX_JOBS_PER_ROUND,
  MAX_KNOWLEDGE_INDEX_JOBS_PER_ROUND,
  DEFAULT_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST,
  MAX_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST,
  DEFAULT_KNOWLEDGE_INDEX_PASS_BUDGET_MS,
  MAX_KNOWLEDGE_INDEX_PASS_BUDGET_MS,
  DEFAULT_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE,
  MAX_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE,
} from "./defaults";
export {
  managedUserEmailDomainAllowed,
  managedUserEmailAdmission,
  managedUserEmailAllowed,
} from "./managed-user-admission";
export * from "./realtime-voice-pricing";
export * from "./realtime-model-capabilities";
export * from "./web-search";
export * from "./side-feature-residency";
export * from "./bedrock";
import {
  BEDROCK_CHAT_PROVIDER_ID,
  BEDROCK_MODEL_ID_PREFIX,
  BEDROCK_PROVIDER_ID,
  bedrockApplicationProfileBase,
  bedrockChatModelProfile,
  bedrockClaudeBaseModelId,
  bedrockDiscoveredModels,
  bedrockModelsRevision,
  bedrockPriceMultiplier,
  bedrockProductModelId,
  bedrockProfileGeo,
  bedrockRouteScope,
  setBedrockConfiguredApplicationProfiles,
} from "./bedrock";
import {
  parseSideFeatureResidencyJson,
  sideFeatureResidencyDeclarationWarnings,
  sideFeatureRouteAllowed,
  type SideFeatureResidencySettings,
  type SideFeatureTarget,
} from "./side-feature-residency";
import { AZURE_LIVE_REALTIME_MODEL_ID } from "./realtime-voice-pricing";
import {
  GPT_LIVE_UPSTREAM_CAPABILITIES,
  parseGptLiveResidencyJson,
  resolveOpenAiLiveModel,
  VOICE_ONLY_REALTIME_CAPABILITIES,
  type OpenAiLiveRegion,
  type RealtimeModelCapabilities,
} from "./realtime-model-capabilities";
import {
  WebSearchProviderCredentialsSchema,
  webSearchProviderCredentialsFromEnv,
  webSearchCreditBillingActive,
  type WebSearchSettings,
} from "./web-search";
import { EnvCreditPromotionPolicy } from "./credit-promotions";
export {
  CreditPromotionPolicy,
  signupCreditModelIds,
  promotionalCreditScope,
} from "./credit-promotions";
import { isRetiredNativeAtlassianTool } from "@opengeni/contracts/atlassian-native-retirement";
import { isClusterLocalServiceHostname } from "@opengeni/contracts/cluster-local";
import { modelLogoUrl } from "@opengeni/contracts/model-display";
import {
  normalizePersonalGitHubScopes,
  personalGitHubTokenScopesAccepted,
} from "@opengeni/contracts/personal-github";
import {
  compatibleModelDefaultQuery,
  CompatibleModelAuthHeader,
  directModelConnectionSpec,
  vertexAiEndpointOf,
  isDirectModelProviderId,
  BillingMode,
  CAPABILITY_DESCRIPTORS,
  agentConfigDeploymentLimitsFromAllowlist,
  agentConfigFirstPartyMcpTools,
  type AgentConfigDeploymentLimits,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  DEFAULT_OPENGENI_DOCUMENTATION_URL,
  currentAgentLearningToolSelection,
  resolveWorkspaceSessionToolDefaults,
  workspaceModelCompactionThreshold,
  organizationModelCompactionThreshold,
  type OrganizationModelDefaults,
  type ModelCompactionPolicy,
  Entitlements,
  EntitlementsMode,
  LatencyMode,
  MAX_NESTED_AGENT_DEPTH,
  McpServerConnectionRef as PublicMcpServerConnectionRef,
  ProductAccessMode,
  ReasoningEffort,
  type CompatibleModelReasoning,
  FIRST_PARTY_MCP_TOOL_NAMES,
  FirstPartyMcpToolName,
  firstPartyMcpToolAliasTarget,
  isSetupChatFirstPartyMcpTool,
  normalizeSitesDomain,
  OpenGeniSlackBotDisplayName,
  SandboxBackend,
  isRetiredSandboxBackend,
  SessionMcpApprovalPolicy,
  SEEDANCE_2_5_MODEL_ID,
  StaticUsageLimits,
  TurnExecutionPolicyV1,
  TurnServingPolicyV1,
  UsageLimitsMode,
  type TurnExecutionLatencyModeSourceV1,
  type TurnExecutionModelSourceV1,
  type TurnExecutionReasoningSourceV1,
  type VideoGenerationResolution,
  type FirstPartyMcpToolName as FirstPartyMcpToolNameType,
  type Session,
  ModelResidencyDeclaration,
  CONNECTED_MODEL_AZURE_DEPLOYMENTS,
  type ConnectedModelAzureDeployment,
  ModelResidencyV1,
  EU_AWS_REGIONS,
  UNKNOWN_MODEL_RESIDENCY,
  isEuResidency,
  modelResidencyClaim,
  modelResidencyRouteProblems,
} from "@opengeni/contracts";
import {
  CLAUDE_SUBSCRIPTION_MODEL_ID_PREFIX,
  CLAUDE_SUBSCRIPTION_PROVIDER_ID,
  LEGACY_ORGANIZATION_CLAUDE_SUBSCRIPTION_PROVIDER_ID,
  LEGACY_WORKSPACE_CLAUDE_SUBSCRIPTION_PROVIDER_ID,
  claudeSubscriptionModelIdForms,
  claudeSubscriptionUpstreamModelId,
  isClaudeSubscriptionModelId,
  isClaudeSubscriptionProviderId,
  sameModelId,
} from "@opengeni/contracts/claude-subscription-model-ids";
import type { CodeSearchDeploymentPolicy } from "@opengeni/contracts/code-search";
import { CODEX_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS } from "@opengeni/codex";
import {
  ANTIGRAVITY_BASE_URL,
  ANTIGRAVITY_GEMINI_SLUG,
  ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX,
  ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID,
} from "@opengeni/antigravity-subscription/constants";
import {
  antigravityAllowedSlugs,
  antigravityModelFamilies,
  antigravityModelIdForms,
  antigravityProductModelId,
  antigravityProductModelIds,
} from "@opengeni/antigravity-subscription/models";
export {
  ANTIGRAVITY_BASE_URL,
  ANTIGRAVITY_GEMINI_SLUG,
  ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX,
  ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID,
  antigravityAllowedSlugs,
  antigravityModelFamilies,
  antigravityModelIdForms,
  antigravityProductModelId,
  antigravityProductModelIds,
};
import {
  CODEX_FALLBACK_MODEL_SLUGS,
  CODEX_MODEL_AUTO_COMPACT_TOKEN_LIMIT,
  CODEX_MODEL_CONTEXT_WINDOW_TOKENS,
  CODEX_MODEL_EFFECTIVE_CONTEXT_WINDOW_TOKENS,
  CODEX_MODEL_ID_PREFIX,
  CODEX_PROVIDER_BASE_URL,
  CODEX_PROVIDER_ID,
} from "@opengeni/codex/constants";
import {
  XAI_SUBSCRIPTION_MODEL_SLUGS,
  XAI_SUBSCRIPTION_MODEL_AUTO_COMPACT_TOKEN_LIMIT,
  XAI_SUBSCRIPTION_MODEL_CONTEXT_WINDOW_TOKENS,
  XAI_SUBSCRIPTION_MODEL_EFFECTIVE_CONTEXT_WINDOW_TOKENS,
  XAI_SUBSCRIPTION_MODEL_ID_PREFIX,
  XAI_SUBSCRIPTION_PROVIDER_ID,
  XAI_SUBSCRIPTION_PROXY_BASE_URL,
  XAI_RESPONSE_STREAM_IDLE_TIMEOUT_MS,
} from "@opengeni/xai-subscription";
export { XAI_SUBSCRIPTION_MODEL_ID_PREFIX } from "@opengeni/xai-subscription";
import { createHash, X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { errorMessage, SCHEDULED_TASK_START_MAX_DELAY_LIMIT_MS } from "@opengeni/contracts/values";
import { derivedFromSettings } from "./settings-derived";

/** Parsed settings JSON per parser, keyed by raw text (see memoizedSettingsJson). */
const settingsJsonParseCaches = new Map<(raw: string) => unknown, Map<string, unknown>>();
/** Distinct deployment and workspace catalog texts a process keeps parsed, per parser. */
const SETTINGS_JSON_PARSE_CACHE_ENTRIES = 64;

/**
 * Default maximum provider silence on a generic OpenAI-compatible model stream
 * while the worker is waiting for the next chunk. Matches the Codex transport
 * and SuperGrok idle defaults (5 minutes): long enough for a reasoning model's
 * silent thinking gaps, short enough that a wedged stream recovers the same
 * turn instead of hanging until a worker roll.
 */
export const DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS = 300_000;
/**
 * Default maximum wait across keepalive-only traffic (SSE comments, `ping` /
 * `keepalive` events, repeated `response.in_progress`) for the next
 * model-progress event on a generic model stream. A provider can keep a
 * connection alive while its generation is wedged; this bounds that case.
 * Ten minutes leaves room for a reasoning model's longest silent thinking
 * window (reasoning summaries stream as progress).
 */
export const DEFAULT_MODEL_STREAM_PROGRESS_TIMEOUT_MS = 600_000;

/**
 * Managed email sender used when OPENGENI_EMAIL_FROM is unset. Its domain is
 * verified only on the hosted Opengeni service's Resend account; a deployment
 * with its own OPENGENI_RESEND_API_KEY must set a sender on a domain verified
 * in that account, or Resend refuses every send (the API warns at startup).
 */
export const DEFAULT_MANAGED_EMAIL_FROM = "Opengeni <auth@mail.opengeni.ai>";
/**
 * The speaker models the release workflows publish (docs/recordings.md),
 * pinned by manifest digest. A test keeps it equal to the worker's
 * SPEAKER_MODELS_ARTIFACT_REFERENCE, the Helm values and `.env.example`.
 */
export const DEFAULT_RECORDING_SPEAKER_MODELS_ARTIFACT =
  "ghcr.io/cloudgeni-ai/opengeni-speaker-models@sha256:0287043cbcf213230746edea7400052d68a2568f8c73eb065e1ba43c5b284134";

/** Every environment variable that configures the SMTP relay. */
export const SMTP_DELIVERY_ENV_NAMES = [
  "OPENGENI_SMTP_HOST",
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

export type SmtpTlsMode = "implicit" | "starttls" | "none";

/** The effective, validated SMTP relay of OPENGENI_MANAGED_EMAIL_DELIVERY=smtp. */
export type SmtpDeliverySettings = {
  host: string;
  port: number;
  tlsMode: SmtpTlsMode;
  /** Verify the relay's certificate. Meaningless for `none`. */
  tlsVerify: boolean;
  /** PEM of a private CA: when set, the only authority trusted for the relay. */
  tlsCaPem: string | null;
  auth: { username: string; password: string } | null;
  /** Bare address of OPENGENI_EMAIL_FROM, sent as the SMTP envelope sender. */
  envelopeFrom: string;
  connectTimeoutMs: number;
  socketTimeoutMs: number;
  sendTimeoutMs: number;
};

const SMTP_DEFAULT_PORT: Record<SmtpTlsMode, number> = {
  implicit: 465,
  starttls: 587,
  none: 25,
};
const SMTP_HOSTNAME_PATTERN =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62})(?:\.[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}))*\.?$/;
const SMTP_IPV6_PATTERN = /^[0-9A-Fa-f:.]{2,45}$/;
const EMAIL_ADDRESS_PATTERN = /^[^\s<>@"(),:;[\]\\]{1,64}@[A-Za-z0-9.-]{1,253}$/;

/**
 * The bare address of a `Name <local@domain>` or `local@domain` sender, or
 * null when it is neither. Line breaks and a second address are refused, so
 * the value is safe as an SMTP envelope sender.
 */
export function managedEmailSenderAddress(sender: string): string | null {
  if (/[\r\n\0]/.test(sender)) return null;
  const trimmed = sender.trim();
  const bracketed = /^[^<>]*<([^<>]+)>$/.exec(trimmed);
  const address = bracketed ? bracketed[1]! : trimmed;
  return EMAIL_ADDRESS_PATTERN.test(address) ? address : null;
}

function parsesAsX509Certificate(pem: string): boolean {
  try {
    return new X509Certificate(pem).raw.length > 0;
  } catch {
    return false;
  }
}

/**
 * Resolve and validate the SMTP relay settings. Throws a message naming the
 * offending variable; the password is never part of any message.
 */
export function resolveSmtpDeliverySettings(
  settings: Pick<
    Settings,
    | "emailFrom"
    | "smtpHost"
    | "smtpPort"
    | "smtpTlsMode"
    | "smtpAllowPlaintext"
    | "smtpTlsVerify"
    | "smtpTlsCaCertificateBase64"
    | "smtpUsername"
    | "smtpPassword"
    | "smtpConnectTimeoutMs"
    | "smtpSocketTimeoutMs"
    | "smtpSendTimeoutMs"
  >,
): SmtpDeliverySettings {
  const host = settings.smtpHost?.trim() ?? "";
  if (!host) {
    throw new Error("OPENGENI_SMTP_HOST is required when OPENGENI_MANAGED_EMAIL_DELIVERY=smtp");
  }
  if (!SMTP_HOSTNAME_PATTERN.test(host) && !(host.includes(":") && SMTP_IPV6_PATTERN.test(host))) {
    throw new Error(
      "OPENGENI_SMTP_HOST must be a hostname or IP address, without a scheme, port or brackets",
    );
  }
  const tlsMode: SmtpTlsMode = settings.smtpTlsMode ?? "starttls";
  if (tlsMode === "none" && !settings.smtpAllowPlaintext) {
    throw new Error(
      "OPENGENI_SMTP_TLS_MODE=none sends email unencrypted and requires OPENGENI_SMTP_ALLOW_PLAINTEXT=true",
    );
  }
  if (tlsMode !== "none" && settings.smtpAllowPlaintext) {
    throw new Error(
      "OPENGENI_SMTP_ALLOW_PLAINTEXT=true applies only to OPENGENI_SMTP_TLS_MODE=none; unset it",
    );
  }
  let tlsCaPem: string | null = null;
  if (settings.smtpTlsCaCertificateBase64) {
    if (tlsMode === "none") {
      throw new Error(
        "OPENGENI_SMTP_TLS_CA_CERTIFICATE_BASE64 has no effect with OPENGENI_SMTP_TLS_MODE=none; unset it",
      );
    }
    if (!settings.smtpTlsVerify) {
      throw new Error(
        "OPENGENI_SMTP_TLS_CA_CERTIFICATE_BASE64 has no effect with OPENGENI_SMTP_TLS_VERIFY=false; unset one of them",
      );
    }
    const compact = settings.smtpTlsCaCertificateBase64.replace(/\s+/g, "");
    const decoded = /^[A-Za-z0-9+/]+={0,2}$/.test(compact)
      ? Buffer.from(compact, "base64").toString("utf8")
      : "";
    // Every certificate in the bundle must parse: a truncated or corrupted PEM
    // that keeps its markers would otherwise boot and then fail every send.
    const certificates =
      decoded.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
    if (certificates.length === 0 || !certificates.every(parsesAsX509Certificate)) {
      throw new Error(
        "OPENGENI_SMTP_TLS_CA_CERTIFICATE_BASE64 must be the base64 of a PEM CA certificate (base64 -w0 ca.pem)",
      );
    }
    tlsCaPem = decoded;
  }
  const username = settings.smtpUsername ?? "";
  const password = settings.smtpPassword ?? "";
  if (Boolean(username) !== Boolean(password)) {
    throw new Error("OPENGENI_SMTP_USERNAME and OPENGENI_SMTP_PASSWORD must be set together");
  }
  if (password && tlsMode === "none") {
    throw new Error(
      "OPENGENI_SMTP_PASSWORD cannot be used with OPENGENI_SMTP_TLS_MODE=none: credentials are never sent unencrypted",
    );
  }
  if (/[\r\n\0]/.test(username) || /[\r\n\0]/.test(password)) {
    throw new Error(
      "OPENGENI_SMTP_USERNAME and OPENGENI_SMTP_PASSWORD must not contain line breaks",
    );
  }
  if (settings.emailFrom === DEFAULT_MANAGED_EMAIL_FROM) {
    throw new Error(
      "OPENGENI_EMAIL_FROM must be set to a sender your SMTP relay accepts when OPENGENI_MANAGED_EMAIL_DELIVERY=smtp",
    );
  }
  const envelopeFrom = managedEmailSenderAddress(settings.emailFrom);
  if (!envelopeFrom) {
    throw new Error(
      "OPENGENI_EMAIL_FROM must be `Name <local@domain>` or `local@domain` when OPENGENI_MANAGED_EMAIL_DELIVERY=smtp",
    );
  }
  if (settings.smtpConnectTimeoutMs > settings.smtpSendTimeoutMs) {
    throw new Error(
      "OPENGENI_SMTP_CONNECT_TIMEOUT_MS must not exceed OPENGENI_SMTP_SEND_TIMEOUT_MS",
    );
  }
  return {
    host,
    port: settings.smtpPort ?? SMTP_DEFAULT_PORT[tlsMode],
    tlsMode,
    tlsVerify: settings.smtpTlsVerify,
    tlsCaPem,
    auth: username ? { username, password } : null,
    envelopeFrom,
    connectTimeoutMs: settings.smtpConnectTimeoutMs,
    socketTimeoutMs: settings.smtpSocketTimeoutMs,
    sendTimeoutMs: settings.smtpSendTimeoutMs,
  };
}

const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const registryId = /^[A-Za-z0-9_-]+$/;

// Archive capture claims are also the admission/teardown fence around a
// provider snapshot. Keep a real settlement window after the provider request;
// a configured request timeout may never consume the entire durable claim.
export const SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS = 60 * 60_000;
export const SANDBOX_ARCHIVE_CAPTURE_SETTLEMENT_GRACE_MS = 10_000;
// Deadline rotation gives retained legacy commands a bounded stop window
// before capturing the still-running sandbox's current files.
export const SANDBOX_DEADLINE_COMMAND_STOP_GRACE_MS = 120_000;
export const SANDBOX_SNAPSHOT_MAX_TIMEOUT_MS =
  SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS - SANDBOX_ARCHIVE_CAPTURE_SETTLEMENT_GRACE_MS;
// Admission waits are observational: successful capture/teardown returns as
// soon as the DB fence clears. This ceiling only covers the unhealthy path. It
// allows one scheduled inventory and one complete successor claim without
// turning a recoverable lifecycle transition into a visible caller error. A
// dead holder's TTL is deliberately NOT included: admission cannot accelerate
// that proof, and the turn moves to durable recovery if holder quiescence takes
// longer than this observational wait. The outer cap remains an explicit
// request-resource boundary; successful transitions return immediately.
export const SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS = 60 * 60_000;
export const SANDBOX_LIFECYCLE_RETRY_HANDOFF_GRACE_MS = 10_000;
// Workspace archive retirement (docs/workspace-archive-storage.md, "Retiring
// unreferenced archives"). An uploaded archive candidate can be published only
// while its capture claim is live (at most SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS
// after the claim that uploaded it started) or, after the box was lost
// mid-capture, within the late publication window that follows the late
// capture receipt (the database's LATE_CAPTURE_PUBLICATION_WINDOW_MS, defined
// as SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS), plus the five minutes of clock
// skew the late decision delay allows for. No candidate older than this can
// still become a published locator.
export const SANDBOX_ARCHIVE_UNPUBLISHED_CANDIDATE_MAX_AGE_MS =
  SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS + SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS + 5 * 60_000;
// The retirement sweep never considers an object younger than its minimum age,
// and the minimum age can never be set below this floor: at least twice the
// longest upload-to-publication window above (the database applies the same
// floor). The default is a day.
export const SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_FLOOR_MS = 6 * 60 * 60_000;
export const SANDBOX_ARCHIVE_RETIREMENT_DEFAULT_MIN_AGE_MS = 24 * 60 * 60_000;
// An unreferenced archive is deleted only after it stayed unreferenced this
// long (default a week, never under a day), which covers a database restored
// to an earlier point and gives operators a preview window.
export const SANDBOX_ARCHIVE_RETIREMENT_QUARANTINE_FLOOR_MS = 24 * 60 * 60_000;
export const SANDBOX_ARCHIVE_RETIREMENT_DEFAULT_QUARANTINE_MS = 7 * 24 * 60 * 60_000;
export const sandboxArchiveRetirementModes = ["off", "preview", "enforce"] as const;
export type SandboxArchiveRetirementMode = (typeof sandboxArchiveRetirementModes)[number];
const EnvBoolean = z.preprocess((value) => {
  if (typeof value !== "string") {
    return value;
  }
  const normalized = value.trim().toLowerCase();
  if (["true", "1", "yes", "y", "on"].includes(normalized)) {
    return true;
  }
  if (["false", "0", "no", "n", "off"].includes(normalized)) {
    return false;
  }
  return value;
}, z.boolean());

/** An absolute http(s) URL that is safe to render as a browser link. */
const PublicHttpUrl = z
  .string()
  .url()
  .max(2_048)
  .refine((value) => /^https?:\/\//iu.test(value), "must be an http(s) URL");

const EnvGoalIdleBackoffMs = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  const source = value.trim();
  if (!source) return undefined;
  return source.split(",").map((entry) => {
    const trimmed = entry.trim();
    return trimmed === "" ? Number.NaN : Number(trimmed);
  });
}, z.array(z.number().int().nonnegative()).min(1, "OPENGENI_GOAL_IDLE_BACKOFF_MS must list at least one delay in milliseconds").readonly());

/**
 * Comma-separated Azure OpenAI resource names (the NAME in
 * `NAME.openai.azure.com`). Blank or unset leaves the list unset.
 */
const EnvAzureOpenAIResourceNames = z.preprocess(
  (value) => {
    if (typeof value !== "string") return value;
    const source = value.trim();
    if (!source) return undefined;
    return source.split(",").map((entry) => entry.trim().toLowerCase());
  },
  z
    .array(
      z
        .string()
        .regex(
          /^[a-z0-9][a-z0-9-]{0,62}$/u,
          "Azure OpenAI resource names are letters, digits and dashes, like contoso-ai",
        ),
    )
    .min(1)
    .readonly()
    .optional(),
);

/** Comma-separated Modal region selectors (for example `eu` or
 * `us-east-1,us-west-2`). Blank or unset keeps Modal's own placement. */
const EnvModalRegions = z.preprocess(
  (value) => {
    if (typeof value !== "string") return value;
    const source = value.trim();
    if (!source) return undefined;
    return source.split(",").map((entry) => entry.trim().toLowerCase());
  },
  z
    .array(
      z
        .string()
        .regex(
          /^[a-z][a-z0-9-]{0,62}$/u,
          "OPENGENI_MODAL_REGIONS entries must be Modal region names such as eu or us-east-1",
        ),
    )
    .min(1)
    .refine((regions) => new Set(regions).size === regions.length, {
      message: "OPENGENI_MODAL_REGIONS must not repeat a region",
    })
    .readonly()
    .optional(),
);

/** `{"<workspace id>": bytes}`: per-workspace retained-image limits. */
const EnvRetainedImageWorkspaceQuotaOverrides = z.preprocess(
  (value) => {
    if (typeof value !== "string") return value;
    const source = value.trim();
    if (!source) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch {
      return value;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed;
    return Object.fromEntries(
      Object.entries(parsed).map(([workspaceId, bytes]) => [workspaceId.toLowerCase(), bytes]),
    );
  },
  z
    .record(z.string().uuid(), z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER))
    .default({}),
);

/** The retained-image byte limit for one workspace: its override, else the deployment default. */
export function retainedImageWorkspaceQuotaBytes(
  settings: Pick<
    Settings,
    "retainedImageWorkspaceQuotaBytes" | "retainedImageWorkspaceQuotaOverrides"
  >,
  workspaceId: string,
): number {
  return (
    settings.retainedImageWorkspaceQuotaOverrides[workspaceId.toLowerCase()] ??
    settings.retainedImageWorkspaceQuotaBytes
  );
}

/**
 * The Responses `reasoning.summary` Opengeni requests on a route it has
 * verified. `none` omits the field, so the provider writes no summary.
 */
export const ReasoningSummaryRequest = z.enum(["auto", "detailed", "none"]);
export type ReasoningSummaryRequest = z.infer<typeof ReasoningSummaryRequest>;

/**
 * Routes whose summary Opengeni chooses: the Codex subscription for every model,
 * and direct OpenAI and the Azure OpenAI wire for GPT-5 and later reasoning models.
 * Every other route and model keeps the runtime default (`detailed`).
 */
export type ReasoningSummaryRoute = "codex" | "openai" | "azure";
export type ReasoningSummaries = Record<
  ReasoningSummaryRoute,
  Record<LatencyMode, ReasoningSummaryRequest>
>;

function reasoningSummaryTiers(defaults: Record<LatencyMode, ReasoningSummaryRequest>) {
  return z
    .object({
      standard: ReasoningSummaryRequest.default(defaults.standard),
      priority: ReasoningSummaryRequest.default(defaults.priority),
      fast: ReasoningSummaryRequest.default(defaults.fast),
      ultrafast: ReasoningSummaryRequest.default(defaults.ultrafast),
    })
    .strict()
    .prefault({});
}

/**
 * OPENGENI_REASONING_SUMMARY_JSON: `{"<route>": {"<latency mode>": "auto" |
 * "detailed" | "none"}}`. Each given cell replaces its default; unknown routes
 * or modes are rejected.
 */
const EnvReasoningSummaries = z.preprocess(
  (value) => {
    if (typeof value !== "string") return value;
    const source = value.trim();
    if (!source) return undefined;
    try {
      return JSON.parse(source);
    } catch {
      return value;
    }
  },
  z
    .object({
      codex: reasoningSummaryTiers(DEFAULT_REASONING_SUMMARIES.codex),
      openai: reasoningSummaryTiers(DEFAULT_REASONING_SUMMARIES.openai),
      azure: reasoningSummaryTiers(DEFAULT_REASONING_SUMMARIES.azure),
    })
    .strict()
    .prefault({}),
);

const EnvFirstPartyMcpTools = z.preprocess(
  (value) => {
    if (typeof value !== "string") return value;
    const source = value.trim();
    if (!source) return undefined;
    if (source.startsWith("[")) {
      try {
        return JSON.parse(source);
      } catch {
        return value;
      }
    }
    return source.split(",").map((entry) => entry.trim());
  },
  z
    .array(FirstPartyMcpToolName)
    .superRefine((tools, context) => {
      const seen = new Set<FirstPartyMcpToolNameType>();
      for (const [index, tool] of tools.entries()) {
        if (seen.has(tool)) {
          context.addIssue({
            code: "custom",
            message: "first-party MCP tool lists must not contain duplicates",
            path: [index],
          });
        }
        seen.add(tool);
      }
    })
    .optional(),
);

export const sandboxPreparationProfiles: Record<string, { env: string[]; hooks: string[] }> = {
  none: {
    env: [],
    hooks: [],
  },
  azure: {
    env: [
      "ARM_CLIENT_ID",
      "ARM_CLIENT_SECRET",
      "ARM_TENANT_ID",
      "ARM_SUBSCRIPTION_ID",
      "AZURE_CLIENT_ID",
      "AZURE_CLIENT_SECRET",
      "AZURE_TENANT_ID",
      "AZURE_SUBSCRIPTION_ID",
      "AZURE_AUTHORITY_HOST",
    ],
    hooks: ["azure-cli-login"],
  },
  github: {
    env: [
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "GIT_AUTHOR_NAME",
      "GIT_AUTHOR_EMAIL",
      "GIT_COMMITTER_NAME",
      "GIT_COMMITTER_EMAIL",
    ],
    hooks: [],
  },
};

// Configuration and public session attachments share one authority contract.
export const McpServerConnectionRefSchema = PublicMcpServerConnectionRef;
export type McpServerConnectionRef = z.infer<typeof McpServerConnectionRefSchema>;

/** Operator-owned protocol binding. Tool annotations cannot establish recovery. */
export const McpOperationRecoverySchema = z
  .record(
    z.string().min(1).max(512).regex(/^\S+$/u),
    z.object({ observerTool: z.string().min(1).max(512).regex(/^\S+$/u) }).strict(),
  )
  .superRefine((bindings, context) => {
    for (const [originalTool, binding] of Object.entries(bindings)) {
      if (originalTool === binding.observerTool) {
        context.addIssue({
          code: "custom",
          path: [originalTool, "observerTool"],
          message: "MCP recovery observer must differ from the original tool",
        });
      }
    }
  });

/** Public, digest-pinned desktop image used by Modal unless the operator overrides it. */
export const DEFAULT_MODAL_IMAGE_REF =
  "opengenipublicneuacr.azurecr.io/opengeni-desktop@sha256:fca875a68cdce099fabaf2ffd97b99fac77578efd6ad0b422425aa2a174e973f";

/**
 * Whether Console agents (organization agents, docs/agents.md) are on for this
 * organization. Off for every organization unless its id is listed in
 * OPENGENI_ORG_AGENTS_ACCOUNT_IDS, or the list holds `*` (every organization).
 */
export function orgAgentsEnabledForAccount(
  settings: Partial<Pick<Settings, "orgAgentsAccountIds">>,
  accountId: string | null | undefined,
): boolean {
  if (typeof accountId !== "string") return false;
  const ids = settings.orgAgentsAccountIds ?? [];
  return ids.includes("*") || ids.includes(accountId.toLowerCase());
}

/**
 * Whether this account keeps the billing terms from before the app/API split:
 * any credit pays any use, no own-key platform fee, no newly metered tools.
 */
export function isLegacyBillingAccount(
  settings: Pick<Settings, "billingLegacyAccountIds">,
  accountId: string | null | undefined,
): boolean {
  return (
    typeof accountId === "string" &&
    (settings.billingLegacyAccountIds ?? DEFAULT_BILLING_LEGACY_ACCOUNT_IDS).includes(
      accountId.toLowerCase(),
    )
  );
}

/**
 * THE single check point where the paid-hosted-tool charges start. True
 * when the model of a response or turn is billed in Opengeni credits (cost
 * class `credits`), credit billing is active and the account is not a legacy
 * billing account. Every new charge depends on it: Opengeni's billed
 * `web_search`/`web_fetch` replacing hosted search, the list-price charge for
 * hosted searches a response reports, and the priced Gateway image tool
 * replacing OpenAI hosted image generation on the deployment key. Turns on
 * the user's own keys or subscriptions, free models, billing-off deployments
 * and legacy accounts (CloudGeni's host account) are false and keep today's
 * free hosted tools, as is every turn when the operator turned the charges
 * off (`OPENGENI_PAID_HOSTED_TOOLS_CREDIT_BILLING=false`).
 */
export function paidHostedToolsChargeCredits(
  settings: Pick<WebSearchSettings, "billingMode" | "usageLimitsMode"> &
    Partial<Pick<Settings, "billingLegacyAccountIds" | "paidHostedToolsCreditBilling">>,
  input: { accountId: string; chargesOpenGeniCredits: boolean },
): boolean {
  if (settings.paidHostedToolsCreditBilling === false) return false;
  const billingLegacyAccountIds = settings.billingLegacyAccountIds ?? [
    ...DEFAULT_BILLING_LEGACY_ACCOUNT_IDS,
  ];
  if (isLegacyBillingAccount({ billingLegacyAccountIds }, input.accountId)) return false;
  return input.chargesOpenGeniCredits && webSearchCreditBillingActive(settings);
}

/** A whole number inside the bounds the Knowledge indexing pass can honor. */
function knowledgeIndexSetting(env: string, min: number, max: number) {
  const message = `${env} must be a whole number from ${min} to ${max}`;
  return z.coerce.number({ message }).int(message).min(min, message).max(max, message);
}

/** Every object storage backend a deployment can configure. */
export const OBJECT_STORAGE_BACKENDS = ["s3-compatible", "aws-s3", "azure-blob", "gcs"] as const;

const SettingsSchema = z.object({
  serviceName: z.string().default("opengeni"),
  environment: z.string().default("local"),
  deploymentRevision: z.string().default("dev"),
  // The release-train version baked into official images (OPENGENI_SERVER_VERSION).
  // Absent on dev/source builds — consumers must treat it as optional.
  serverVersion: z.string().optional(),
  databaseUrl: z.string().default("postgres://opengeni:opengeni@127.0.0.1:5432/opengeni"),
  // Optional files holding the runtime login's password (the user in
  // databaseUrl), read on every new connection so the password can be rotated
  // without a restart. Unset → the URL password, exactly as before. A missing
  // or empty current file also falls back to the URL password; a missing or
  // empty previous file means no previous candidate. During a rotation the
  // pools try previous first and switch to current after one rejected login.
  // See docs/deployment.md ("Rotating the runtime database password").
  databasePasswordFile: z.string().optional(),
  databasePreviousPasswordFile: z.string().optional(),
  // LISTEN needs a session-pinned connection. Direct deployments reuse the
  // ordinary URL; transaction poolers supply this separate direct endpoint.
  databaseNotificationUrl: z.string().optional(),
  // API application pool only. Managed auth owns its separate pool; readiness
  // reuses the application handle. Keep the historical default for existing
  // deployments and let operators budget this per process with replica counts.
  apiDatabasePoolMax: z.coerce.number().int().positive().default(32),
  // Named prepared statements for the application database pools. Unset → on
  // for direct connections and off when the URL targets port 6432 (PgBouncer's
  // port, including Azure Flexible Server's built-in pooler). Set false for any
  // other transaction-pooling proxy; set true to force them on.
  databasePreparedStatements: EnvBoolean.optional(),
  // Application pool connection recycling, in seconds. Unset → the pool
  // defaults in @opengeni/db: idle connections close after 30 s and each
  // connection lives at most 600 s (jittered down by up to a quarter), because
  // every PostgreSQL backend keeps its catalog cache and prepared plans until
  // it closes. 0 disables the timer. The ceiling is the longest timer the
  // runtime can arm (2^31 - 1 ms); a longer one would fire after 1 ms.
  databasePoolIdleTimeoutSeconds: z.coerce.number().int().nonnegative().max(2_147_483).optional(),
  databasePoolMaxLifetimeSeconds: z.coerce.number().int().nonnegative().max(2_147_483).optional(),
  // Worker main pool connections kept open between turns (pinged before the
  // idle timeout). Unset → 4 for the turn worker, 0 for the control worker.
  workerDatabaseWarmConnections: z.coerce.number().int().nonnegative().max(100).optional(),
  // Scheduled-run start pacing per organization (docs/scheduled-task-
  // access.md, "Start pacing"). Unset → 2000 ms spacing, 60000 ms cap; a
  // spacing of 0 turns pacing off. The cap may not exceed the workflow's own
  // clamp, SCHEDULED_TASK_START_MAX_DELAY_LIMIT_MS (120000 ms).
  scheduledTaskStartSpacingMs: z.coerce.number().int().nonnegative().max(60_000).optional(),
  scheduledTaskStartMaxDelayMs: z.coerce
    .number()
    .int()
    .nonnegative()
    .max(SCHEDULED_TASK_START_MAX_DELAY_LIMIT_MS)
    .optional(),
  // Step I (§7.8 runtime half). Dedicated Postgres schema for the EMBEDDED
  // topology. Default "" → standalone: no search_path scoping, server default
  // (`public`). When set (e.g. "opengeni"), the db handle + the managed-auth
  // pool send `search_path = "<dbSchema>","opengeni_private","public"` so every
  // query resolves into the dedicated schema with NO query rewrite (schema-isolation contract F1).
  dbSchema: z.string().default(""),
  // Step I (§7.7). RLS posture. "force" (default) = today's FORCE-RLS via the
  // non-owner `opengeni_app` role. "scoped" = the embedded owner-role path (the
  // GUC is still emitted defensively, so the query path is identical).
  rlsStrategy: z.enum(["force", "scoped"]).default("force"),
  // Exact PostgreSQL login identity required by the standalone FORCE-RLS
  // startup/readiness assertion. Embedded `scoped` hosts own their role model
  // and are deliberately not constrained to this name.
  runtimeDatabaseRole: z.string().min(1).default("opengeni_app"),
  natsUrl: z.string().default("nats://127.0.0.1:4222"),
  // Servers in the NATS cluster (deploy/stacks/official-nats.ha.values.yaml
  // runs 3). Lets every process notice missing routes between servers, even
  // one that started while they were missing. Unset for a single server.
  natsClusterSize: z.coerce.number().int().positive().optional(),
  temporalHost: z.string().default("127.0.0.1:7233"),
  temporalNamespace: z.string().default("default"),
  temporalTaskQueue: z.string().default("opengeni-runs-ts"),
  temporalTlsEnabled: EnvBoolean.default(false),
  temporalApiKey: z.string().optional(),
  temporalTlsServerName: z.string().optional(),
  temporalTlsRootCaCertificateBase64: z.string().optional(),
  temporalTlsClientCertificateBase64: z.string().optional(),
  temporalTlsClientPrivateKeyBase64: z.string().optional(),
  // Which engine coordinates session loops, turn dispatch, background jobs and
  // user schedules. `temporal` (the default) keeps today's behaviour exactly.
  // `postgres` runs the Postgres-native coordinator, turn dispatch, pg-boss jobs
  // and next_fire_at schedules; Temporal is then optional (docs/postgres-orchestrator.md).
  orchestrator: z.enum(["temporal", "postgres"]).default("temporal"),
  // Whether this process also runs the other engine so work it still owns can
  // finish (cutover and rollback). `auto`: with `postgres`, drain Temporal when
  // OPENGENI_TEMPORAL_HOST is set; with `temporal`, drain Postgres only once the
  // Postgres engine has been used on this database (a durable marker row).
  orchestratorDrain: z.enum(["auto", "true", "false"]).default("auto"),
  // Postgres engine: a running turn whose worker did not renew its lease for
  // this long is declared lost and recovered (Temporal's heartbeatTimeout
  // analogue). Runners renew every 10 s; the sweeper also waits until it has
  // had healthy database access this long, so a database outage does not
  // declare live turns lost.
  orchestratorTurnLeaseMs: z.coerce.number().int().min(15_000).max(600_000).default(60_000),
  // Postgres engine: session loops one control process runs at once. A loop
  // whose turn runs gives its slot back until the turn settles, so this caps
  // sessions being decided, not running turns.
  orchestratorMaxSessionLoops: z.coerce.number().int().min(1).max(10_000).default(512),
  // Postgres engine: connections of its own pool in a control worker and in a
  // turn worker (claims, lease renewals, dispatch, sweeps, hint flushes;
  // pg-boss and activities keep the shared pool), opened on demand. Each
  // counts against max_connections. A control worker's session loops need
  // about 10 (docs/postgres-orchestrator.md, "Benchmark").
  orchestratorControlPoolMax: z.coerce.number().int().min(1).max(100).default(10),
  orchestratorTurnPoolMax: z.coerce.number().int().min(1).max(100).default(3),
  // True when OPENGENI_TEMPORAL_HOST was set explicitly (not the built-in default).
  temporalHostConfigured: EnvBoolean.default(false),
  startupDependencyRetryAttempts: z.coerce.number().int().positive().default(30),
  startupDependencyRetryInitialDelayMs: z.coerce.number().int().positive().default(1000),
  startupDependencyRetryMaxDelayMs: z.coerce.number().int().positive().default(5000),
  turnWorkerConcurrencyMode: z.enum(["fixed", "resource-based"]).default("fixed"),
  turnWorkerMaxConcurrentTurns: z.coerce.number().int().positive().max(2_000).default(16),
  turnWorkerTargetCpuUsage: z.coerce.number().positive().max(1).default(0.8),
  turnWorkerTargetMemoryUsage: z.coerce.number().positive().max(0.8).default(0.75),
  // Admission and emergency recovery are deliberately separate control loops.
  // The Temporal tuner stops polling at the lower target; only genuine danger
  // may invoke the disruptive graceful-drain fallback.
  turnWorkerEmergencyMemoryUsage: z.coerce.number().min(0.85).max(0.95).default(0.9),
  turnWorkerMemoryGuardIntervalMs: z.coerce.number().int().min(1_000).max(60_000).default(5_000),
  turnWorkerMemoryGuardSustainMs: z.coerce.number().int().min(5_000).max(300_000).default(30_000),
  // Graceful turn-worker shutdown (rolling deploy, scale-down, memory guard).
  // After the worker stops polling, in-flight turns may finish naturally for
  // the grace; the rest are cancelled with WORKER_SHUTDOWN (recoverable
  // checkpoint) and the SDK force-stops at the force time. Keep the force time
  // inside the pod's termination grace; the standalone process exits at most
  // ten seconds after it. The worker keeps at least a ten-second checkpoint
  // window between grace and force, shortening the grace when needed.
  turnWorkerShutdownGraceMs: z.coerce
    .number()
    .int()
    .min(0)
    .max(3_600_000)
    .default(DEFAULT_TURN_WORKER_SHUTDOWN_GRACE_MS),
  turnWorkerShutdownForceMs: z.coerce
    .number()
    .int()
    .min(10_000)
    .max(3_600_000)
    .default(DEFAULT_TURN_WORKER_SHUTDOWN_FORCE_MS),
  observabilityStructuredLogs: EnvBoolean.default(false),
  observabilityMetricsEnabled: EnvBoolean.default(true),
  observabilityOtlpEndpoint: z.string().url().optional(),
  observabilityOtlpHeaders: z.string().default(""),
  /**
   * Continue a request's incoming W3C `traceparent` as the parent of the API's
   * request span. Off by default: the request span then starts its own trace
   * and links to the caller's context. Turn it on only when every caller that
   * can reach the API is trusted (behind an embedding backend or trusted edge).
   */
  observabilityTrustIncomingTraceContext: EnvBoolean.default(false),
  observabilityDiagnosticsEndpoint: z.string().url().optional(),
  observabilityDiagnosticsHeaders: z.string().default(""),
  analyticsEnabled: EnvBoolean.default(false),
  analyticsConsentRequired: EnvBoolean.default(true),
  analyticsReoClientId: z
    .string()
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/u)
    .optional(),
  analyticsPosthogProjectKey: z.string().min(1).max(256).optional(),
  analyticsPosthogHost: z.string().url().max(2_048).optional(),
  analyticsGa4MeasurementId: z
    .string()
    .max(32)
    .regex(/^G-[A-Z0-9]+$/u)
    .optional(),
  // Optional operator-owned legal documents linked from the signed-out console.
  // Unset by default, so a self-hosted deployment never shows another operator's
  // policies; the managed service points these at its own published pages.
  legalPrivacyPolicyUrl: PublicHttpUrl.optional(),
  legalTermsOfServiceUrl: PublicHttpUrl.optional(),
  // Optional operator support address, shown as a "Contact support" mailto link
  // on the signed-out page and in the Help menu. Unset by default for the same
  // reason as the legal links.
  supportEmail: z.string().trim().email().max(254).optional(),
  // Optional operator statements the agent's privacy_facts tool reports: where
  // the app's data (database, files, backups) is hosted, in plain words, and a
  // published subprocessor list. Unset by default, so a self-hosted deployment
  // claims nothing and the tool says unknown.
  dataHostingLocation: z.string().trim().min(1).max(200).optional(),
  legalSubprocessorsUrl: PublicHttpUrl.optional(),
  publicBaseUrl: z.string().url().optional(),
  // Where other services send webhooks (event sources, the GitHub App's event
  // webhook, MCP Events webhook delivery), when that is a different public
  // address than publicBaseUrl: for example a console reachable only on a
  // private network, with just the signed webhook paths published. Absent
  // means publicBaseUrl.
  webhookBaseUrl: z.string().url().optional(),
  // Where clouds fetch the organizations' identity issuer documents
  // (discovery and public keys) when this deployment's own URL is private:
  // the public URL of an S3 bucket, Azure Blob container or GCS bucket.
  // Workspace and auto-connect tokens then name it as their issuer. Absent
  // means publicBaseUrl.
  identityIssuerUrl: PublicHttpUrl.optional(),
  // The bucket (or container) at identityIssuerUrl that Opengeni writes those
  // documents to, with the file store's backend and credentials. Absent: the
  // operator copies them there.
  identityIssuerBucket: z.string().trim().min(1).max(222).optional(),
  // Product documentation the web console links from its Help menu. Absent
  // means the public Opengeni docs; `none` hides the link for deployments that
  // publish no documentation of their own.
  documentationUrl: z.preprocess(
    (value) =>
      typeof value === "string"
        ? value.trim().toLowerCase() === "none"
          ? null
          : value.trim()
        : value,
    z
      .url({
        protocol: /^https?$/u,
        error: "must be an absolute http(s) URL or none",
      })
      .nullable()
      .default(DEFAULT_OPENGENI_DOCUMENTATION_URL),
  ),
  // Standards-based OAuth authorization server for external workspace MCP
  // clients. Opt-in because it creates a new public authentication surface.
  mcpOauthEnabled: EnvBoolean.default(false),
  // Client source address for every API rate limit, abuse quota, and auth
  // session record (Better Auth, MCP OAuth registration, enrollment, account
  // setup, login transactions). Forwarded client addresses are ignored by
  // default so a caller cannot choose its own bucket. Operators may trust an
  // exact number of proxy hops only when direct access to the API is blocked.
  apiTrustedProxyHops: z.coerce.number().int().min(0).max(16).default(0),
  // Optional comma-separated CIDRs (or single addresses) of the proxy that
  // connects to the API. When set, forwarded client addresses are honored
  // only for requests whose transport peer is inside one of them.
  apiTrustedProxyCidrs: z.string().default(""),
  // Browser origin when the web app and API use separate origins in local
  // development. Production normally leaves this unset and uses publicBaseUrl.
  webBaseUrl: z.string().url().optional(),
  // The Excel add-in people connect workbooks with, as agents name it to them
  // ("open the <name> add-in"), and the page that shows how to add it. A
  // product that ships its own branded add-in sets both; otherwise agents name
  // Opengeni's and link this deployment's web app page.
  officeAddinName: z.string().trim().min(1).max(80).default("Opengeni"),
  officeAddinInstallUrl: z.string().url().optional(),
  // The Chrome extension that connects people's own Chrome to their connected
  // computer, as agents and the chat name it, and where it is installed (its
  // Chrome Web Store page). A product that ships its own branded build of the
  // extension sets both; otherwise they name and link Opengeni Browser.
  browserExtensionName: z.string().trim().min(1).max(80).default("Opengeni Browser"),
  browserExtensionInstallUrl: z.string().url().startsWith("https://").optional(),
  // Base URL for the bring-your-own-compute agent release assets the get.<domain>
  // install routes redirect to. Defaults to this repo's GitHub Releases. The route
  // appends `/download/agent-v<ver>/<asset>`.
  agentReleasesBaseUrl: z
    .string()
    .url()
    .default("https://github.com/Cloudgeni-ai/opengeni/releases"),
  // Optional operator promotion pointer for `/agent/latest/*` and the stable
  // update channel. Versioned agent releases are immutable; setting this pins,
  // promotes or rolls back the stable channel without moving or deleting a
  // provider tag. Unset, the API serves the agent release of its own source
  // tree (agent/Cargo.toml), so the stable agent advances with the control
  // plane instead of staying at whatever version a default once named.
  agentStableVersion: z
    .string()
    .regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u)
    .optional(),
  // Optional pin for the desktop app served by /desktop/latest/*. When unset,
  // the newest desktop-v release on the agent release repository is served.
  desktopStableVersion: z
    .string()
    .regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u)
    .optional(),
  // Whether the API may ask the release host (GitHub by default) which desktop
  // release is newest. Off, the API never makes that request: with
  // desktopStableVersion set, /desktop/* serves that release; without it, the
  // /desktop/* routes answer 404.
  desktopReleaseLookupEnabled: EnvBoolean.default(true),
  // Whether Capabilities may search the public MCP registry
  // (registry.modelcontextprotocol.io) when a person asks for it. Off, the
  // search answers with no results and the API never contacts the registry;
  // the stored catalog and configured connections are unaffected.
  mcpRegistryDiscoveryEnabled: EnvBoolean.default(true),
  // Keep remote MCP servers' tool lists across turns in each worker, keyed by
  // workspace, person, server configuration and the exact credential used, for
  // at most ten minutes (refreshed in the background after one). Off, every
  // turn lists every remote server live, as before.
  mcpToolListCacheEnabled: EnvBoolean.default(true),
  // Optional independent beta-channel pointer. When unset, the beta update
  // manifest route is unavailable rather than silently serving stable.
  agentBetaVersion: z
    .string()
    .regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u)
    .optional(),
  // Bring every live Connected Machine to its channel's promoted build without
  // a click. The agent applies an update only at an idle point, so this never
  // interrupts accepted work; a busy machine is retried until it can apply.
  agentAutoUpdate: EnvBoolean.default(true),
  productAccessMode: ProductAccessMode.default("local"),
  billingMode: BillingMode.default("disabled"),
  // Explicit launch gate for the one-time $10 verified self-service signup grant.
  // A migration or deployment alone must not start issuing live credits.
  // Legacy pre-0845 money switch; current signup eligibility is unconditional
  // and zero-valued. Kept for compatibility with existing deployment config.
  verifiedSignupTrialCreditsEnabled: EnvBoolean.default(false),
  creditPromotionPolicy: EnvCreditPromotionPolicy,
  entitlementsMode: EntitlementsMode.default("none"),
  usageLimitsMode: UsageLimitsMode.default("none"),
  // New allowance policies (workspace budgets, member and per-person limits).
  // On by default: this release only runs on a database past the 0977
  // migration baseline, so every API and worker beside it already enforces
  // them. `false` is an operator opt-out of new policies only; persisted ones
  // stay enforced and can still be cleared.
  usageAllowancesEnabled: EnvBoolean.default(true),
  staticEntitlementsJson: z.string().default("{}"),
  staticUsageLimitsJson: z.string().default("{}"),
  delegationSecret: z.string().optional(),
  /** The delegation secret being retired: still accepted wherever a delegated
   * token, calling-workspace proof, frame grant or cursor is verified, never
   * used to sign. Unset outside a rotation. */
  delegationSecretPrevious: z.string().optional(),
  defaultFirstPartyMcpTools: EnvFirstPartyMcpTools,
  allowedFirstPartyMcpTools: EnvFirstPartyMcpTools,
  // Deployment fact: the isolated artifact materializer workload runs and
  // drains export jobs. Without it an export is queued forever, so the export
  // tools leave the first-party ceiling. Helm sets this from
  // artifactMaterializer.enabled.
  artifactMaterializerDeployed: EnvBoolean.default(false),
  // Deployment fact: control workers convert the materializer's DOCX/PPTX
  // exports to PDF (they need its database login and LibreOffice). PDF export
  // is offered only with this and artifactMaterializerDeployed. Helm sets it
  // from artifactMaterializer.enabled and worker.enabled.
  artifactPdfConversionDeployed: EnvBoolean.default(false),
  // sandbox workspace scoped stream-token HMAC secret (sandbox contract §C.3 / stream-token availability contract).
  // When unset, the API falls back to `delegationSecret` (the same HMAC envelope
  // family, `ogs_` vs `ogd_` prefix). REQUIRED-WHEN-DESKTOP, but the absence of
  // BOTH while sandboxDesktopEnabled=true is a GRACEFUL DEGRADE (DesktopStream
  // transport:null + a loud boot warning), NOT a hard boot-fail (stream-token availability contract).
  streamTokenSecret: z.string().optional(),
  // The desktop input plane (raw stream:control writes) is OFF in v1: even a
  // holder of stream:control gets 403 until this flips. Keeps stream:control a
  // declared-but-inert permission so later hardening is a flag flip.
  streamControlEnabled: EnvBoolean.default(false),
  // Optional release-coherent bootstrap hint for custom rigs/connected machines
  // that do not carry the stock-image ogtool binary. Exact stable versions only:
  // the agent must never guess a tag or silently install `latest`.
  ogtoolPackageSpec: z
    .string()
    .regex(/^@opengeni\/ogtool@(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u)
    .optional(),
  environmentsEncryptionKey: z.string().optional(),
  // Dev/seed only: accept the `ops_fake_healthy` / `ops_fake_sync_error`
  // 1Password tokens, backed by the in-memory fake provider. The managed
  // product posture refuses to start with it set (OP-7).
  onePasswordFakeTokens: EnvBoolean.default(false),
  // Operator-installed official pass-cli; never auto-download or resolve an
  // agent-controlled executable from PATH. The adapter verifies its version.
  protonPassCliPath: z
    .string()
    .trim()
    .min(1)
    .max(1_024)
    .refine(
      (value) => value.startsWith("/") || /^[a-z]:[\\/]/i.test(value),
      "Proton Pass CLI path must be absolute",
    )
    .optional(),
  integrationsEnabled: EnvBoolean.default(false),
  // Operator gate for unverified Gmail/Drive OAuth acquisition; sign-in and refresh are independent.
  googleConnectorSetupEnabled: EnvBoolean.default(true),
  googleDriveMcpEnabled: EnvBoolean.default(false),
  // Google Calendar shares the Gmail OAuth client; enable once its consent screen lists the Calendar scopes.
  googleCalendarEnabled: EnvBoolean.default(false),
  microsoftTeamsToolsEnabled: EnvBoolean.default(false),
  // Pre-registered multi-tenant Microsoft Entra app for Microsoft Dynamics MCP
  // environments (Dataverse/Dynamics 365 Sales, and Finance & Operations).
  // Microsoft offers no dynamic client registration for these servers.
  microsoftDynamicsClientId: z.string().optional(),
  microsoftDynamicsClientSecret: z.string().optional(),
  microsoftTeamsAllowedWorkspaceIds: z.preprocess(
    (value) =>
      typeof value === "string"
        ? value
            .split(",")
            .map((id) => id.trim())
            .filter(Boolean)
        : value,
    z.array(z.string().uuid()).default([]),
  ),
  teamsBotEnabled: EnvBoolean.default(false),
  teamsBotAllowedTenantIds: z.preprocess(
    (value) =>
      typeof value === "string"
        ? value
            .split(",")
            .map((id) => id.trim())
            .filter(Boolean)
        : value,
    z.array(z.string().uuid()).default([]),
  ),
  teamsBotAllowedChannelIds: z.preprocess(
    (value) =>
      typeof value === "string"
        ? value
            .split(",")
            .map((id) => id.trim())
            .filter(Boolean)
        : value,
    z
      .array(
        z
          .string()
          .max(550)
          .refine(
            (value) =>
              value[36] === ":" &&
              z.string().uuid().safeParse(value.slice(0, 36)).success &&
              value.slice(37).length > 0,
          ),
      )
      .default([]),
  ),
  teamsBotAllowedGroupChatIds: z.preprocess(
    (value) =>
      typeof value === "string"
        ? value
            .split(",")
            .map((id) => id.trim())
            .filter(Boolean)
        : value,
    z
      .array(
        z
          .string()
          .max(550)
          .refine(
            (value) =>
              value[36] === ":" &&
              z.string().uuid().safeParse(value.slice(0, 36)).success &&
              value.slice(37).length > 0,
          ),
      )
      .default([]),
  ),
  teamsBotSetupAdminIds: z.preprocess(
    (value) =>
      typeof value === "string"
        ? value
            .split(",")
            .map((id) => id.trim().toLowerCase())
            .filter(Boolean)
        : value,
    z
      .array(
        z
          .string()
          .regex(/^[0-9a-f-]{36}:[0-9a-f-]{36}$/)
          .refine((value) =>
            value.split(":").every((id) => z.string().uuid().safeParse(id).success),
          ),
      )
      .default([]),
  ),
  // Lets a Microsoft 365 Global or Teams Administrator of an admitted tenant
  // connect it from Teams without an operator allowlist entry.
  teamsBotSelfServeSetupEnabled: EnvBoolean.default(false),
  // Teams 1:1 chats reach every workspace of the connected organization the
  // linked person can start work in (switch, "in <Workspace>: …", agents by
  // name), as Slack routing does, within the organization admin's "Available
  // in Opengeni" setting, and any active full member of that organization may
  // link. Off keeps the installation's workspace and the person's Personal
  // workspace. Turn on only once no previous-release replica serves traffic.
  // Env: OPENGENI_TEAMS_WORKSPACE_ROUTING_ENABLED.
  teamsWorkspaceRoutingEnabled: EnvBoolean.default(false),
  // Lets organization owners and admins save and roll back organization
  // instructions (docs/workspace-instruction-policies.md). Turn workers from
  // before organization instructions never compose them, so a saved rule
  // would be silently ignored by any turn such a worker runs. Turn on only
  // once every turn worker (and every image a rollback could restore) runs a
  // release that composes organization instructions. Reading stays available.
  // Env: OPENGENI_ORGANIZATION_INSTRUCTIONS_ENABLED.
  organizationInstructionsEnabled: EnvBoolean.default(false),
  teamsBotClientId: z.string().uuid().optional(),
  teamsBotClientSecret: z.string().min(1).optional(),
  teamsBotTenantId: z.string().uuid().optional(),
  // The app name the Teams bot uses for itself (welcome, help). Keep it the
  // same as the package's name.short (OPENGENI_TEAMS_APP_NAME there too).
  teamsAppName: z.string().trim().min(1).max(30).default("Opengeni"),
  integrationsStateSecret: z.string().optional(),
  integrationsAllowPrivateNetworkTargets: EnvBoolean.default(false),
  // OpenAI-compatible model endpoints only: http and private, LAN and
  // localhost base URLs (a model server on the same computer or network).
  // The local deployment profiles turn it on; hosted deployments leave it off.
  modelEndpointsAllowPrivateNetworkTargets: EnvBoolean.default(false),
  // Where a localhost model endpoint is reached when Opengeni runs in a
  // container: the computer the container runs on. The Kubernetes local
  // profiles set the node's IP; Docker uses host.docker.internal by itself.
  // A hostname or IP address only (no port, scheme or path).
  modelEndpointsLocalhostAddress: z
    .string()
    .trim()
    .min(1)
    .refine(
      (value) =>
        isIP(value.replace(/^\[|\]$/g, "")) !== 0 ||
        /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(value),
      "OPENGENI_MODEL_ENDPOINTS_LOCALHOST_ADDRESS must be a hostname or IP address, without a port",
    )
    .optional(),
  integrationsPrivateNetworkAllowedHosts: z.preprocess(
    (value) =>
      typeof value === "string"
        ? value
            .split(",")
            .map((host) => host.trim())
            .filter(Boolean)
        : value,
    z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .regex(
            /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?(?::[0-9]{1,5})?$/,
            "Expected an exact hostname, optionally followed by :port",
          )
          .refine((entry) => {
            const [hostname, port] = entry.split(":");
            return (
              hostname!.length <= 253 &&
              (port === undefined || (Number(port) > 0 && Number(port) <= 65535))
            );
          }, "Invalid hostname or port"),
      )
      .default([]),
  ),
  // Privacy limits a deployment (for example a product that embeds Opengeni)
  // sets for every organization. They only narrow what organizations choose:
  // Only me chats and schedules off in shared workspaces, new chats and
  // schedules always starting as Workspace, and admins always seeing that
  // other people's Only me schedules exist.
  privacyOnlyMeAllowed: EnvBoolean.default(true),
  privacyWorkspaceDefaultRequired: EnvBoolean.default(false),
  privacyAdminScheduleSummariesRequired: EnvBoolean.default(false),
  // Read-only chat share links: a person can create a link to a chat that
  // anyone holding it can read without signing in. Off, nobody can create
  // one and existing links stop opening.
  privacyChatShareLinksAllowed: EnvBoolean.default(true),
  integrationsOauthClientsJson: z.string().default("{}"),
  // The deployment's own words, in its own language, for the small pages the
  // API shows outside any app: where a sign-in popup ends, and where an
  // administrator lands after approving the app. See
  // parseConnectResultPageTextJson.
  connectResultPageTextJson: z.string().optional(),
  gmailWatchTopicName: z
    .string()
    .regex(/^projects\/[^/]+\/topics\/[^/]+$/u)
    .optional(),
  slackClientId: z.string().optional(),
  slackClientSecret: z.string().optional(),
  slackSigningSecret: z.string().optional(),
  // Unlisted apps share Slack’s restricted history/replies quota across all tokens.
  slackAccessMode: z.enum(["limited", "full"]).default("limited"),
  slackBotDisplayName: OpenGeniSlackBotDisplayName.default("Opengeni"),
  slackCommand: z
    .string()
    .trim()
    .regex(/^\/[a-z0-9_-]{1,31}$/u)
    .default("/opengeni"),
  // Lets a workspace admin create this deployment's Slack app from the app
  // (Slack's create-from-manifest page) while none is configured.
  // Self-hosted installs set it; the hosted service configures its app.
  slackAppManifestSetupEnabled: EnvBoolean.default(false),
  fikenClientId: z.string().optional(),
  fikenClientSecret: z.string().optional(),
  googleDriveWorkspaceEventsEnabled: EnvBoolean.optional(),
  // Undefined is meaningful: the migration boundary persists the product
  // default of 3 when no deployment override is supplied.
  maxNestedAgentDepth: z.coerce.number().int().nonnegative().max(MAX_NESTED_AGENT_DEPTH).optional(),
  // Operator OAuth apps for first-party social connectors, keyed by provider
  // id ("x", "reddit"): {"x":{"clientId":"...","clientSecret":"..."}}.
  socialOauthClientsJson: z.string().default("{}"),
  // Nango-backed integrations (docs/nango.md). Nango stays completely off
  // unless the environment secret key is configured; the per-integration
  // backend switch in the database is the allowlist below this ceiling.
  nangoSecretKey: z.string().trim().min(1).optional(),
  nangoApiBaseUrl: z.string().url().default("https://api.nango.dev"),
  // Environment Settings > Webhooks > Signing key; required to accept webhooks.
  nangoWebhookSigningKey: z.string().trim().min(1).optional(),
  // Session goal guard rails. Goals are designed for runs that legitimately
  // span days, so length is bounded by explicit completion/pause and budget
  // exhaustion, never by count. goalMaxAutoContinuations is therefore UNSET
  // by default (no cap); deployments may configure one, and it then acts as a
  // hard ceiling that per-goal overrides can only lower.
  goalMaxAutoContinuations: z.coerce.number().int().positive().optional(),
  // Idle backoff between CONSECUTIVE no-input goal continuations. This is
  // pacing, not a cap: the first continuation after a turn that consumed any
  // external input is immediate, the n-th consecutive no-input continuation
  // waits schedule[min(n - 1, last)] ms after the previous one finished, and
  // any new input (machine input, human/API prompt, Steer) wakes the session
  // immediately. The delay never exceeds goalIdleBackoffMaxMs.
  goalIdleBackoffMs: EnvGoalIdleBackoffMs.default(DEFAULT_GOAL_IDLE_BACKOFF_MS),
  goalIdleBackoffMaxMs: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULT_GOAL_IDLE_BACKOFF_MAX_MS),
  // Child lifecycle notices: a child session's requires_action freeze, its
  // resolution, a direct Pause, a provider-capacity wait, and goal progress
  // become typed `session_system_updates` rows for the parent (in addition to
  // `child_terminal_result`). Rolling hazard: a pre-notice worker throws on an
  // unknown update kind, so enable only once the whole fleet runs an image
  // that understands the new kinds. Once the flag has produced rows, a
  // pre-notice image must never restart while any new-kind row is still
  // pending (session_system_updates or session_system_update_outbox); turning
  // the flag back off stops production but does not drain already committed
  // rows. Default on since every supported image understands these kinds
  // (they shipped in August 2026); set it to false to stop producing them. The
  // API and both workers install the validated value into @opengeni/db once
  // at boot.
  // Env: OPENGENI_CHILD_LIFECYCLE_NOTICES_ENABLED.
  childLifecycleNoticesEnabled: EnvBoolean.default(true),
  // Saved secret values in stored command output (docs/secrets.md, "Secret
  // values in tool output"): when on, `sandbox.command.output.delta` events
  // are stored with saved secret values replaced. Tool results the model and
  // the timeline receive are redacted either way. Off by default for one
  // release: an image from before redaction rejects a replayed frame that a
  // newer image stored redacted ("retry changed the captured chunk"), so
  // enable it only once no such image can run or be rolled back to. The API
  // and both workers install the value into @opengeni/db once at boot.
  // Env: OPENGENI_STORED_COMMAND_OUTPUT_REDACTION_ENABLED.
  storedCommandOutputRedactionEnabled: EnvBoolean.default(false),
  // Per-task (root session) API-equivalent usage limits: producer
  // flag only. Off (default) rejects NEW non-null limits on create and on the
  // usage-limit route and hides the editor; limits already persisted are still
  // metered and enforced, and clearing stays allowed. Metering and enforcement
  // never depend on this flag. Enable only after every API, worker, web, SDK
  // and embedded host consumer runs an image that understands the
  // `session_usage_limit` stop and goal reason.
  // Env: OPENGENI_SESSION_USAGE_LIMITS_ENABLED.
  sessionUsageLimitsEnabled: EnvBoolean.default(false),
  // Per-channel and per-DM Slack workspace routing. Default ON. A channel does
  // not count a personal workspace as a candidate, so an organization with one
  // shared workspace resolves it as the sole candidate and never asks; the
  // visible change is confined to organizations that genuinely have more than
  // one - plus one case worth knowing before an upgrade: a person who has lost
  // live authority now receives a posted refusal where the pre-routing code
  // failed silently. Set the env var to `false` to restore the short-circuit
  // to the installation's own workspace.
  // Env: OPENGENI_SLACK_WORKSPACE_ROUTING_ENABLED.
  slackWorkspaceRoutingEnabled: EnvBoolean.default(true),
  // Event triggers for automations: event sources (webhook endpoints, apps,
  // MCP servers), the public webhook intake and event runs. Off (default)
  // refuses new sources and event triggers, answers the intake with 404 and
  // pauses event dispatch; stored sources, triggers and events are kept.
  // Env: OPENGENI_EVENT_TRIGGERS_ENABLED.
  eventTriggersEnabled: EnvBoolean.default(false),
  // The deepest chain of automations waking each other through Opengeni's own
  // events: a run is one level deeper than the deepest event it carries, and
  // events that would start a deeper run are left out. It stops accidental
  // loops; it is not meant to be tuned.
  // Env: OPENGENI_AUTOMATION_MAX_CHAIN_DEPTH.
  automationMaxChainDepth: z.coerce.number().int().min(1).max(100).default(3),
  // Per-segment ceiling on agent loop turns (model calls) within a single
  // session turn. Effectively unbounded by default for the same reason as
  // above; the graceful max-turns valve (idle + goal continuation, never a
  // session failure) remains as inert safety should a deployment set a cap.
  agentMaxModelCallsPerTurn: z.coerce.number().int().positive().default(1_000_000),
  // Deployment fallback for models that do not declare their own window.
  // Built-in billed GPT-5.6 Sol/Terra/Luna pin Codex's 272k catalog instead.
  // Opengeni always performs one durable, portable plaintext compaction
  // transition; there is no provider/server/off mode ladder.
  contextWindowTokens: z.coerce.number().int().positive().default(1_050_000),
  // Optional model-catalog effective input ceiling. Codex and billed GPT-5.6
  // models expose this as raw context_window * effective_context_window_percent;
  // when absent, retain the deployment-level window-minus-reserved-output
  // behavior.
  contextEffectiveWindowTokens: z.coerce.number().int().positive().optional(),
  // Env: OPENGENI_IDLE_CONTEXT_COMPACTION_ENABLED. When a human/API turn in a
  // root session ends at its automatic compaction threshold, request the
  // checkpoint right away (labeled proactive) so it runs while the person is
  // away instead of in front of their next message. Off restores compaction
  // only at the next model boundary.
  idleContextCompactionEnabled: EnvBoolean.default(true),
  // Proactive compaction threshold as a ratio of the model context window.
  // Defaults to 90%: compact as late as possible — retained context beats early
  // headroom now that per-model windows are declared honestly (input-effective,
  // empirically measured), and the fail-closed reactive compact-on-reject path
  // absorbs any overshoot as one retried call rather than a dead session.
  // Clamped to [0.3, 0.9] so deployments can tune the trigger without
  // accidentally disabling compaction.
  contextCompactionThresholdRatio: z.coerce
    .number()
    .default(0.9)
    .transform((value) => {
      if (!Number.isFinite(value)) {
        return 0.9;
      }
      return Math.min(0.9, Math.max(0.3, value));
    }),
  // Tokens reserved for model output; subtracted from the window to get the
  // usable input budget B = contextWindowTokens - contextReservedOutputTokens.
  contextReservedOutputTokens: z.coerce.number().int().nonnegative().default(128_000),
  // Model-catalog auto-compact limit. When present it is clamped to
  // 90% of the raw window, matching Codex core's auto_compact_token_limit().
  contextAutoCompactThresholdTokens: z.coerce.number().int().positive().optional(),
  // Provider-neutral fallback for how much tool-result text one result shows
  // inline: 25k approximate tokens, 100,000 UTF-8 bytes (Claude Code's default
  // MCP output limit). A larger result is stored whole and the model reads the
  // rest by offset. The request-time safety truncation adds Codex's 1.2x
  // serialization allowance on top, so it never cuts a result within this.
  modelToolOutputTruncationTokens: z.coerce.number().int().positive().default(25_000),
  authRequired: EnvBoolean.default(false),
  accessKey: z.string().optional(),
  authAllowHealth: EnvBoolean.default(true),
  authAllowMetrics: EnvBoolean.default(false),
  apiHost: z.string().default("0.0.0.0"),
  apiPort: z.coerce.number().int().positive().default(8000),
  // When set, GET /metrics is served only on this dedicated internal listener
  // and never on the public API port that an ingress forwards to.
  apiMetricsPort: z.coerce.number().int().positive().optional(),
  // Time the API process has between SIGTERM and being killed: the pod's
  // termination grace minus its preStop drain (the Helm chart renders it).
  // In-flight requests drain for this less a ten-second exit margin, then the
  // process closes its clients and exits within it.
  apiShutdownGraceMs: z.coerce.number().int().min(0).max(3_600_000).default(30_000),
  workerHttpPort: z.coerce.number().int().positive().default(8001),
  // Worker-side first-party MCP traffic stays on the deployment's internal
  // network. OPENGENI_MCP_URL remains the sandbox/external route used by
  // Codemode and remote placements.
  opengeniMcpInternalUrl: z.string().url().optional(),
  opengeniMcpUrl: z.string().url().optional(),
  // Origins allowed to send browser cookies cross-origin. Other origins may
  // call the public API with bearer credentials, but never receive credentialed
  // CORS responses.
  corsAllowOriginRegex: z.string().default(String.raw`^https?://(localhost|127\.0\.0\.1)(:\d+)?$`),
  // Exact product origins allowed for authenticated server-side interaction attachments.
  interactionViewerOrigins: z.string().optional(),
  // `local` access mode only: extra exact browser origins, comma-separated,
  // that may call the unauthenticated API besides this stack's own web and
  // public origins. Local access mode ignores `corsAllowOriginRegex`.
  localAllowedOrigins: z.string().optional(),
  // Exact marketing-site origins, comma-separated, that may read the signed-in
  // visitor's display name and avatar from `GET /v1/auth/display-identity` with
  // cookies. Grants credentialed CORS on that one read-only path only; empty
  // (the default) disables it. Never widens `corsAllowOriginRegex`.
  landingOrigins: z.string().optional(),
  openaiProvider: z.enum(["openai", "azure"]).default("openai"),
  openaiApiKey: z.string().optional(),
  openaiBaseUrl: z.string().optional(),
  openaiModel: z.string().default("gpt-6.3-astra"),
  openaiAllowedModels: z
    .string()
    .default("gpt-6.3-astra,gpt-6.2-astra,gpt-6.2-sol,gpt-6-sol,gpt-6-luna"),
  // Opengeni-managed Vercel AI Gateway. When configured, the two reviewed
  // Gateway models below are added to the managed-credit catalog. Workspace
  // Gateway keys use the encrypted connection broker and never this secret.
  vercelAiGatewayApiKey: z.string().optional(),
  /** Image adapter route; native hosted providers ignore this model. */
  imageGenerationModel: z.string().trim().min(1).max(256).default("openai/gpt-image-2.6-sunburst"),
  // Offer image generation on Opengeni credits through the deployment's
  // Gateway key when no turn-native, subscription or workspace route applies.
  // On by default once the Gateway key and a price exist; false turns it off.
  imageGenerationOpengeniCreditsEnabled: EnvBoolean.default(true),
  // Opengeni's customer price for one credit-funded generated image. Unset uses
  // the reviewed price of `imageGenerationModel`; a model without one is never
  // offered on Opengeni credits. The operation freezes the price before dispatch.
  imageGenerationCreditMicrosPerImage: z.coerce
    .number()
    .int()
    .positive()
    .max(10_000_000)
    .optional(),
  /** Durable video generation uses the workspace-owned Gateway credential. */
  videoGenerationPollIntervalMs: z.coerce.number().int().min(1_000).max(60_000).default(5_000),
  videoGenerationRecoveryDeadlineMs: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(24 * 60 * 60_000)
    .default(2 * 60 * 60_000),
  videoGenerationReferenceUrlTtlSeconds: z.coerce
    .number()
    .int()
    .min(300)
    .max(6 * 60 * 60)
    .default(60 * 60),
  videoGenerationMaxConcurrentPerWorkspace: z.coerce.number().int().min(1).max(16).default(2),
  videoGenerationWorkspaceQuotaBytes: z.coerce
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .default(20 * 1024 * 1024 * 1024),
  // Bytes of retained session images (screenshots, viewed images) a workspace
  // keeps. When a new image does not fit, the workspace's oldest images are
  // evicted to make room; a new image is only refused when it is larger than
  // the whole limit. The overrides map a workspace id to its own limit.
  retainedImageWorkspaceQuotaBytes: z.coerce
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .default(5 * 1024 * 1024 * 1024),
  retainedImageWorkspaceQuotaOverrides: EnvRetainedImageWorkspaceQuotaOverrides,
  videoGenerationTempDirectory: z.string().trim().min(1).max(1_024).default("/tmp/opengeni-video"),
  videoGenerationFfprobePath: z.string().trim().min(1).max(1_024).default("ffprobe"),
  // Opengeni's customer price, not a claim about the provider's delayed cost report.
  // The durable operation freezes the exact resulting price before provider submit.
  videoGenerationCredit480pMicrosPerSecond: z.coerce
    .number()
    .int()
    .positive()
    .max(10_000_000)
    .default(155_000),
  videoGenerationCredit720pMicrosPerSecond: z.coerce
    .number()
    .int()
    .positive()
    .max(10_000_000)
    .default(350_000),
  // Native composer voice input (browser MediaRecorder → API transcription).
  // Provider credentials stay server-side; ClientConfig only projects availability
  // and hard ceilings. Selection happens once before audio is sent — never retry
  // the same clip across vendors after an upstream request may have started.
  voiceInputMaxDurationSeconds: z.coerce.number().int().positive().max(600).default(60),
  voiceInputMaxSizeBytes: z.coerce
    .number()
    .int()
    .positive()
    .max(25 * 1024 * 1024)
    .default(25 * 1024 * 1024),
  // Durable long-form capture uploads bounded chunks to object storage, then
  // normalizes them into provider-safe segments. It is advertised only when
  // object storage and the configured ffmpeg executable are both available.
  voiceInputResumableMaxDurationSeconds: z.coerce
    .number()
    .int()
    .positive()
    .max(8 * 60 * 60)
    .default(2 * 60 * 60),
  voiceInputResumableMaxSizeBytes: z.coerce
    .number()
    .int()
    .positive()
    .max(512 * 1024 * 1024)
    .default(512 * 1024 * 1024),
  voiceInputResumableMaxChunkSizeBytes: z.coerce
    .number()
    .int()
    .positive()
    .max(25 * 1024 * 1024)
    .default(8 * 1024 * 1024),
  /**
   * Move idle sessions' bulky content to object storage (docs/session-storage-lifecycle.md).
   * On by default; without object storage the worker skips archiving.
   */
  sessionArchiveEnabled: EnvBoolean.default(true),
  /** Days without a new turn before a session becomes eligible for the archive. */
  sessionArchiveIdleDays: z.coerce.number().int().min(1).max(3650).default(30),
  voiceInputFfmpegPath: z.string().trim().min(1).max(1024).default("ffmpeg"),
  /**
   * Our own CPU speaker models for meeting recordings (apps/worker/speakers):
   * the `opengeni-speakers` executable and the directory holding its
   * `sortformer.onnx` and `embedding.onnx`. Without both, transcripts use
   * the transcription model's own diarization only.
   */
  recordingSpeakersBinaryPath: z.string().trim().min(1).max(1024).optional(),
  recordingSpeakerModelsDir: z.string().trim().min(1).max(1024).optional(),
  /**
   * The pinned speaker models as an OCI artifact, by digest. A control
   * worker whose models directory lacks them fetches this in the background,
   * checks every file against its pinned sha256 and uses the copy once
   * complete; the image's baked copy is preferred. `none` turns fetching off;
   * the worker skips, and warns once about, a value that is not a digest
   * reference (kept lenient so a typo never stops other services booting).
   * Defaults to the artifact the release workflows publish; equal to
   * SPEAKER_MODELS_ARTIFACT_REFERENCE in apps/worker/src/speaker-models/artifact.ts.
   */
  recordingSpeakerModelsArtifact: z
    .string()
    .trim()
    .max(512)
    .default(DEFAULT_RECORDING_SPEAKER_MODELS_ARTIFACT),
  /** Where fetched copies are kept; defaults to `<tmpdir>/opengeni-speaker-models`. */
  recordingSpeakerModelsCacheDir: z.string().trim().min(1).max(1024).optional(),
  /**
   * Place a text-only model's words on the audio ourselves (forced alignment
   * with `alignment.onnx` from the speaker models directory), so models
   * that return only text can serve meetings. The API and the worker both
   * read it; the worker also needs the model.
   */
  recordingWordAlignment: EnvBoolean.default(false),
  /**
   * The deployment's own Azure Speech account for meeting transcripts
   * (MAI-Transcribe), as its HTTPS origin. Audio is processed in the
   * account's region. It authenticates with the account key when one is set,
   * otherwise with Microsoft Entra ID through the standard AZURE_TENANT_ID and
   * AZURE_CLIENT_ID plus AZURE_FEDERATED_TOKEN_FILE (a workload identity) or
   * AZURE_CLIENT_SECRET.
   */
  recordingAzureSpeechEndpoint: z
    .string()
    .trim()
    .url()
    .refine((value) => {
      const url = new URL(value);
      return url.protocol === "https:" && (url.pathname === "/" || url.pathname === "");
    }, "OPENGENI_RECORDING_AZURE_SPEECH_ENDPOINT must be the HTTPS origin of an Azure Speech account")
    .optional(),
  recordingAzureSpeechApiKey: z.string().trim().min(1).optional(),
  /**
   * Amazon Transcribe in the deployment's own AWS account
   * (docs/amazon-transcribe.md): setting the region turns it on, for
   * meetings, dictation and the live transcript. Requests are signed with
   * the AWS SDK default credential chain (IRSA, EKS Pod Identity, instance
   * role), as Amazon Bedrock's are, never with keys from settings.
   */
  awsTranscribeRegion: z
    .string()
    .trim()
    .regex(
      /^(?!cn-)[a-z]{2}(-[a-z]+)+-\d+$/u,
      "must be an AWS region such as eu-west-1 (China regions are not supported)",
    )
    .optional(),
  /**
   * The languages Amazon Transcribe chooses between when a recording names
   * none, as comma-separated Amazon Transcribe locales, one per language,
   * such as en-GB,no-NO. Unset means en-US, es-US, fr-FR, de-DE and it-IT.
   */
  awsTranscribeLanguageOptions: z
    .string()
    .trim()
    .refine((value) => {
      const locales = value.split(",").map((part) => part.trim());
      const bases = locales.map((locale) => locale.split("-")[0]);
      return (
        locales.length >= 2 &&
        locales.every((locale) => /^[a-z]{2,3}-[A-Z]{2}$/u.test(locale)) &&
        new Set(bases).size === bases.length
      );
    }, "OPENGENI_AWS_TRANSCRIBE_LANGUAGE_OPTIONS must list two or more locales such as en-US,de-DE, one per language")
    .optional(),
  /**
   * The transcription model recordings use unless a workspace or request
   * picks one, as `provider/model`. Defaults to Azure Speech when its
   * account is configured, else Amazon Transcribe when its region offers it, else
   * ElevenLabs Scribe v2.
   */
  recordingTranscriptionDefault: z
    .string()
    .trim()
    .regex(/^[a-z0-9-]+\/[A-Za-z0-9._-]+$/u, "Use provider/model, such as elevenlabs/scribe_v2")
    .optional(),
  /**
   * The model a recorder streams to for the live transcript, as
   * `provider/model`. Defaults to Amazon Transcribe streaming when its
   * region offers it, else ElevenLabs Scribe v2 Realtime. With
   * OPENGENI_SPEECH_TO_TEXT_PINNED, the live transcript goes only to the
   * pinned provider or this model.
   */
  recordingLiveTranscription: z
    .string()
    .trim()
    .regex(
      /^[a-z0-9-]+\/[A-Za-z0-9._-]+$/u,
      "Use provider/model, such as azure-openai/gpt-4o-transcribe",
    )
    .optional(),
  /**
   * One speech-to-text model for every use (meetings, dictation), as
   * `provider/model`. Workspaces then cannot pick another, and nothing else
   * hears the audio. Unset lets each workspace choose.
   */
  speechToTextPinned: z
    .string()
    .trim()
    .regex(
      /^[a-z0-9-]+\/[A-Za-z0-9._-]+$/u,
      "Use provider/model, such as azure-speech/MAI-Transcribe-2",
    )
    .optional(),
  // Preferred provider order (comma-separated ids). First configured+ready wins.
  // Connected subscription STT is preferred by default; operators can put
  // openai/azure-openai first explicitly.
  // Supported: supergrok-subscription, codex-subscription, openai, azure-openai,
  // azure-speech (also azure-mai), aws-transcribe and elevenlabs.
  // Speech-to-text providers not named here follow in the deployment's own
  // order.
  voiceInputProviderOrder: z
    .string()
    .default("supergrok-subscription,codex-subscription,openai,azure-openai"),
  // OpenAI public /v1/audio/transcriptions path. Reuses OPENGENI_OPENAI_API_KEY
  // when voiceInputOpenaiApiKey is unset. Default model is gpt-transcribe.
  voiceInputOpenaiEnabled: EnvBoolean.default(true),
  voiceInputOpenaiApiKey: z.string().optional(),
  voiceInputOpenaiBaseUrl: z.string().optional(),
  voiceInputOpenaiModel: z.string().default("gpt-transcribe"),
  // Azure OpenAI deployment-scoped audio transcriptions. Reuses the turn-model
  // Azure endpoint/key/AD token when voice-specific overrides are unset.
  voiceInputAzureEnabled: EnvBoolean.default(true),
  voiceInputAzureEndpoint: z.string().optional(),
  voiceInputAzureDeployment: z.string().optional(),
  voiceInputAzureApiVersion: z.string().optional(),
  voiceInputAzureApiKey: z.string().optional(),
  voiceInputAzureAdToken: z.string().optional(),
  // Hosted realtime voice is configured independently of dictation.
  azureLiveEndpoint: z.string().url().optional(),
  azureLiveApiKey: z.string().optional(),
  azureLiveDeployment: z.string().default("gpt-live-1"),
  azureLiveVoice: z.string().default("marin"),
  // Credit price of deployment-funded live voice (RealtimeVoicePricing JSON).
  // Required while credit billing is active, otherwise the model is withheld.
  azureLivePricingJson: z.string().optional(),
  // GPT-Live on the OpenAI API with the deployment's own key, billed in
  // credits. `eu` sends to OpenAI's EU data residency host, which needs a key
  // from a project with EU data residency.
  openaiLiveApiKey: z.string().optional(),
  openaiLiveRegion: z.enum(["us", "eu"]).default("us"),
  // Credit prices keyed by GPT-Live model id (RealtimeVoicePricing JSON per
  // model). Required while credit billing is active; a model with video also
  // needs `videoMicrosPerMinute` before the caller can share video.
  openaiLivePricingJson: z.string().optional(),
  // Opt-in standby for GPT-Live on the OpenAI API: after this many quiet
  // seconds (5-60) the provider pauses inference at its lower rate and wakes
  // only on the caller's speech. Off by default: while paused, results from
  // the session agent wait until the caller speaks, and the call cannot open
  // by speaking first. Credits still bill paused time at the active rate.
  openaiLiveStandbyIdleSeconds: z.coerce.number().int().min(5).max(60).optional(),
  // Managed AI Gateway live voice prices keyed by upstream model id.
  aiGatewayRealtimePricingJson: z.string().optional(),
  // Azure Speech credentials are explicit: a different resource can host MAI.
  voiceInputMaiEndpoint: z.string().url().optional(),
  voiceInputMaiApiKey: z.string().optional(),
  voiceInputMaiApiVersion: z.string().default("2025-10-15"),
  voiceInputMaiPricingJson: z.string().optional(),
  voiceInputMaiModel: z.string().default("MAI-Transcribe-2"),
  // Underlying model of the Azure deployment (for example gpt-4o-transcribe or
  // whisper). Azure routes by deployment name, so this only selects built-in
  // pricing and the provider-reported usage shape (Whisper requests
  // verbose_json so Azure reports the billed audio duration). Defaults to the
  // deployment name.
  voiceInputAzureModel: z.string().trim().min(1).max(256).optional(),
  // Opengeni credit pricing for deployment-funded voice input (`openai`,
  // `azure-openai`). JSON VoiceInputPricing; overrides the built-in list price
  // for the configured model. Validated at boot. When credit billing is active
  // (OPENGENI_BILLING_MODE=stripe or OPENGENI_USAGE_LIMITS_MODE=managed) a
  // deployment-funded provider without any pricing is not offered at all.
  voiceInputOpenaiPricingJson: z.string().optional(),
  voiceInputAzurePricingJson: z.string().optional(),
  /** Deployment-wide override for every credit price calculated from a provider rate. */
  creditMarginBpsOverride: z.coerce.number().int().min(0).max(10_000).optional(),
  modelPricingJson: z.string().default("{}"),
  // Supported-model membership source. Database mode is resolved by the async
  // core overlay; getSettings remains synchronous and env-only.
  modelCatalogSource: z.enum(["code", "database"]).default("code"),
  // Deployment-owned workspace-facing price policy. This is deliberately
  // separate from catalog membership and upstream credential ownership.
  // Shape: { "product/model-id": "free" | "credits" }.
  modelCostPolicyJson: z.string().default("{}"),
  // Optional per-product agent guidance. Database mode replaces this with the
  // singleton document's validated modelNotes map.
  modelNotesJson: z.string().default("{}"),
  // Managed OpenRouter credential. The curated model table is injected in
  // code/catalog-document resolution and never read from host provider JSON.
  openrouterApiKey: z.string().optional(),
  // Managed Opper credential. Like OpenRouter, the reviewed Opper model table
  // is injected by code/catalog-document resolution, never host provider JSON.
  opperApiKey: z.string().optional(),
  // Code-mode host override for the managed provider model lists
  // (OPENGENI_MANAGED_MODELS_JSON): a partial catalog document carrying any of
  // `gatewayModels`, `openrouterModels`, `opperModels`, each validated by the
  // exact database catalog document entry schema. A present key replaces that
  // provider's reviewed code table; an omitted key keeps it. Read only when
  // modelCatalogSource is "code": database mode ignores it so the singleton
  // document stays the sole membership authority.
  managedModelsJson: z.string().optional(),
  // Internal, secret-free catalog overlays populated only by
  // applyModelCatalogDocument. They intentionally have no OPENGENI_* env
  // binding so database mode cannot be bypassed with a second source.
  resolvedGatewayModelsJson: z.string().optional(),
  resolvedOpenRouterModelsJson: z.string().optional(),
  resolvedOpperModelsJson: z.string().optional(),
  resolvedCodexModelsJson: z.string().optional(),
  // The catalog document's `modelDefinitions` (database mode), or the code
  // mode OPENGENI_MANAGED_MODELS_JSON `modelDefinitions`. Internal like the
  // other resolved overlays.
  resolvedModelDefinitionsJson: z.string().optional(),
  // Extra (non-built-in) model providers, declared by the host as a JSON
  // provider registry. Each entry carries its own base URL, API key, wire API
  // ("responses" | "chat") and the models it exposes. The models a client may
  // use are the UNION of the built-in provider's allowed models and every
  // registry provider's models. validateSettings parses this at boot so a
  // malformed registry / unresolvable key / id collision fails fast.
  modelProvidersJson: z.string().default("[]"),
  // Amazon Bedrock (docs/amazon-bedrock.md). A region turns it on. AWS
  // credentials come from the AWS SDK default chain, never from settings.
  bedrockRegion: z
    .string()
    .regex(
      /^(?!cn-)[a-z]{2}(-[a-z]+)+-\d+$/u,
      "must be an AWS region such as eu-west-1 (China regions are not supported)",
    )
    .optional(),
  // Bedrock runtime endpoint override, such as a VPC interface endpoint URL.
  bedrockEndpointUrl: z
    .string()
    .url()
    .refine((value) => value.startsWith("https://"), "must be an https:// URL")
    .optional(),
  // Comma-separated inference profile ids, model ids or inference-profile ARNs;
  // `<application profile ARN>=<profile id>` names the model an application
  // profile copies when discovery cannot read it.
  bedrockModels: z.string().optional(),
  // List the Claude models the account can use (ListInferenceProfiles/
  // ListFoundationModels). On unless set to false.
  bedrockModelDiscovery: EnvBoolean.optional(),
  // Opt-in per-user cost attribution: each person's requests assume this role
  // with their own session name, which AWS CUR 2.0 records per request.
  bedrockAttributionRoleArn: z
    .string()
    .regex(/^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]+$/u, "must be an IAM role ARN")
    .optional(),
  // Where each built-in OpenAI/Azure model processes data: a JSON object from
  // model id to residency declaration. An undeclared model uses a built-in
  // rule: Azure is unknown, never EU.
  builtinModelResidencyJson: z.string().optional(),
  // Where operator-run side-feature routes (self-hosted search, the
  // deployment's Azure voice, speech and embedding resources, an
  // OpenAI-compatible decision model) process data: route id to residency
  // declaration. Other side-feature routes use code-owned rules.
  sideFeatureResidencyJson: z.string().optional(),
  // Which data residency regions OpenAI lists each GPT-Live model on
  // (model id to ["us"|"eu"]), replacing the code default for the models it
  // names, so a newly listed model counts as EU without a release.
  gptLiveResidencyJson: z.string().optional(),
  // Per-run only, never read from the environment: set by the execution
  // overlay when the workspace is EU-only. Every model route the run resolves
  // must then have an EU residency record. See docs/eu-only-inference.md.
  requiredModelGeography: z.enum(["eu"]).optional(),
  // Per-run only, never read from the environment: an organization's list
  // prices for models the deployment configures but leaves unpriced (product
  // model id to price), set by the execution overlay. Usage estimates only,
  // never debit authority or part of a model's definition; see
  // `configuredModelListPricingSchedules`.
  organizationDeploymentModelListPrices: z
    .record(
      z.string(),
      z.custom<WorkspaceModelKeyListPrice>(
        (value) => typeof value === "object" && value !== null && "basis" in value,
      ),
    )
    .optional(),
  // Codex (ChatGPT) subscription: when enabled, a per-workspace connected
  // subscription is injected as a synthetic "codex-subscription" registry
  // provider whose models route through the ChatGPT backend (@opengeni/codex).
  codexSubscriptionEnabled: EnvBoolean.default(false), // OPENGENI_CODEX_SUBSCRIPTION_ENABLED
  // The function `apply_patch` package (on by default; set false to restore the
  // plain tool): an optional `then` command run once after the patch applies,
  // through exec_command, with its result in the same tool output; one prompt
  // sentence suggesting it; and per-section application (an empty Add File
  // creates an empty file, an Invalid Context failure shows the closest region
  // of the file, out-of-order hunks are retried in file order).
  experimentApplyPatchThen: EnvBoolean.default(true), // OPENGENI_EXPERIMENT_APPLY_PATCH_THEN
  // Explicit operator opt-in for active turns to continue using provider extra credits.
  // Default: re-admit each model request against included subscription usage.
  // SuperGrok/xAI connected subscription. This is a workspace-scoped OAuth
  // account pool and a distinct rail from the existing xai/* API-key provider.
  supergrokSubscriptionEnabled: EnvBoolean.default(false), // OPENGENI_SUPERGROK_SUBSCRIPTION_ENABLED
  antigravitySubscriptionEnabled: EnvBoolean.default(false),
  antigravityOAuthClientId: z.string().trim().min(1).optional(),
  antigravityOAuthClientSecret: z.string().trim().min(1).optional(),
  antigravityOAuthRedirectUri: z.url().optional(),
  /** The CLI release this deployment presents itself as (for example 1.2.3) and its build number. */
  antigravityClientVersion: z.string().trim().min(1).optional(),
  antigravityClientBuild: z.string().trim().min(1).optional(),
  antigravitySubscriptionModels: z.array(z.string().regex(ANTIGRAVITY_GEMINI_SLUG)).default([]),
  claudeSubscriptionEnabled: EnvBoolean.default(false), // OPENGENI_CLAUDE_SUBSCRIPTION_ENABLED
  // Offers "Claude Code (API key)" in Connect provider: the Anthropic API key
  // connection, explained for people whose Claude plan includes monthly API
  // credits. Display only; it is independent of the Claude subscription.
  claudeCodeApiKeyEnabled: EnvBoolean.default(false), // OPENGENI_CLAUDE_CODE_API_KEY_ENABLED
  // Maximum silence between complete, valid SuperGrok SSE data events. This is
  // not a request/run duration cap; every valid event resets the timer.
  supergrokResponseStreamIdleTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .max(24 * 60 * 60_000)
    .default(XAI_RESPONSE_STREAM_IDLE_TIMEOUT_MS),
  // Maximum silence between response bytes on a generic OpenAI-compatible
  // model stream (built-in OpenAI/Azure and registry chat/responses providers).
  // Not a request/run duration cap: every received byte resets the timer, and
  // it measures only time spent waiting on the provider for the next chunk. A
  // stalled stream fails as a retryable provider failure so finite same-turn
  // recovery replaces it. A registry provider may override it with
  // `streamIdleTimeoutMs`. Codex, SuperGrok, and Anthropic Messages own their
  // transport-specific idle timers.
  modelStreamIdleTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .max(24 * 60 * 60_000)
    .default(DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS),
  // Maximum wait across keepalive-only stream traffic for the next
  // model-progress event (registry override: `streamProgressTimeoutMs`).
  // Never shorter than modelStreamIdleTimeoutMs.
  modelStreamProgressTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .max(24 * 60 * 60_000)
    .default(DEFAULT_MODEL_STREAM_PROGRESS_TIMEOUT_MS),
  // Expose the connected apps attached to a Codex subscription through the
  // synthetic codex_apps MCP server. Independent from subscription routing so
  // operators can use Codex models without exposing ChatGPT connectors.
  codexConnectedAppsEnabled: EnvBoolean.default(false), // OPENGENI_CODEX_CONNECTED_APPS_ENABLED
  codexProductSku: z.string().optional(), // OPENGENI_CODEX_PRODUCT_SKU (X-OpenAI-Product-Sku, apps only)
  // Progressive MCP disclosure (Codex-CLI-style tool_search): on a codex turn,
  // flag non-eager selected MCP tools `defer_loading:true` (dropping their
  // schemas from model context) and add one client-executed tool_search tool
  // that BM25-discloses bounded matches. Only an exact session tool ref with
  // `eager:true` stays on the startup path; mandatory selection alone does not
  // imply eagerness. Default ON so selected connector catalogues do not consume
  // every Codex turn's context. Operators may explicitly disable it for
  // emergency compatibility diagnosis.
  // OPENGENI_CODEX_TOOL_SEARCH_ENABLED
  codexToolSearchEnabled: EnvBoolean.default(true),
  // Carry Codex subscription model requests over the backend's Responses
  // WebSocket (one warm connection per conversation) instead of a new HTTP
  // request per step. Requests the socket cannot carry fall back to HTTP.
  // OPENGENI_CODEX_RESPONSES_WEBSOCKET_ENABLED
  codexResponsesWebSocketEnabled: EnvBoolean.default(true),
  // The same transport for the OpenAI API (/v1/responses) and Azure OpenAI's
  // v1 API (/openai/v1/responses): one connection per conversation, each step
  // continuing the previous response with only its new input. Other
  // OpenAI-compatible hosts always use HTTP.
  // OPENGENI_OPENAI_RESPONSES_WEBSOCKET_ENABLED
  openaiResponsesWebSocketEnabled: EnvBoolean.default(true),
  // Model provider HTTP calls share one warm, multiplexed HTTP/2 connection
  // per provider origin, kept open across quiet spells shorter than 15
  // minutes. Origins that do not negotiate HTTP/2 use pooled HTTP/1.1 either
  // way; false sends every provider call over pooled HTTP/1.1.
  // OPENGENI_MODEL_PROVIDER_HTTP2_ENABLED
  modelProviderHttp2Enabled: EnvBoolean.default(true),
  // Provider-neutral progressive disclosure for direct OpenAI/Azure native
  // client search and ordinary-function generic dispatch. Kept separate from
  // the Codex rollout so an emergency Codex opt-out cannot disable every model.
  // OPENGENI_LAZY_TOOL_SEARCH_ENABLED
  lazyToolSearchEnabled: EnvBoolean.default(true),
  // Typed decision-model category, separate from conversational models. Explicit
  // configuration is shared by tool discovery and code search; no account fallback.
  decisionModelProvider: z.enum(["jev", "openai", "openrouter"]).optional(),
  decisionModelId: z.string().trim().min(1).optional(),
  decisionModelApiKey: z.string().optional(),
  decisionModelBaseUrl: z.string().url().optional(),
  // The exact URL an openai or openrouter decision model posts to, for a host
  // that serves the same API at another path (Azure AI Foundry serves the
  // openrouter-shaped API at <resource>/providers/microsoft/v1/systemone).
  // When set it replaces the base URL and the provider's /decisions path.
  // OPENGENI_DECISION_MODEL_ENDPOINT
  decisionModelEndpoint: z.string().url().optional(),
  // How an explicit decision model signs in. `deployment_identity` is for an
  // Azure resource (provider openai or openrouter with the resource's base URL
  // or endpoint): a Microsoft Entra token for the deployment's own identity,
  // the standard AZURE_TENANT_ID and AZURE_CLIENT_ID with
  // AZURE_FEDERATED_TOKEN_FILE or AZURE_CLIENT_SECRET, instead of a static key.
  // OPENGENI_DECISION_MODEL_AUTH
  decisionModelAuth: z.enum(["api_key", "deployment_identity"]).default("api_key"),
  // The probability above which tool search loads a candidate the decision
  // model judged. Decision models are calibrated differently, so a deployment
  // can tune it for its model. Unset keeps the built-in 0.5.
  // OPENGENI_TOOL_SEARCH_LOAD_THRESHOLD
  toolSearchLoadThreshold: z.coerce.number().gt(0).lt(1).optional(),
  // Optional complete override for stateless public /decisions calls only.
  // Unset preserves the shared decision category; never mix credentials between categories.
  publicDecisionModelProvider: z.enum(["jev", "openai", "openrouter"]).optional(),
  publicDecisionModelId: z.string().trim().min(1).optional(),
  publicDecisionModelApiKey: z.string().optional(),
  publicDecisionModelBaseUrl: z.string().url().optional(),
  publicDecisionModelEndpoint: z.string().url().optional(),
  publicDecisionModelAuth: z.enum(["api_key", "deployment_identity"]).optional(),
  // D-43: dormant until the failover hooks and serving-model notice ship.
  subscriptionCrossProviderFailoverEnabled: EnvBoolean.default(false),
  // Multi-account P3 (auto-rotation): an account is "near exhaustion" — ineligible to be
  // rotated TO — when EITHER usage window (5h/weekly) is at/over this percent. Default 90 to
  // match the UI danger flip (UsageBar danger at pct >= 90). OPENGENI_CODEX_ROTATION_NEAR_EXHAUSTION_PCT.
  codexRotationNearExhaustionPct: z.coerce.number().int().min(1).max(100).default(90),
  reasoningConfigurationUpdatesEnabled: EnvBoolean.default(false),
  openaiReasoningEffort: ReasoningEffort.default("low"),
  // Responses reasoning summary per route and latency mode
  // (OPENGENI_REASONING_SUMMARY_JSON, see EnvReasoningSummaries). Like
  // reasoning effort it is fixed for a turn.
  reasoningSummaries: EnvReasoningSummaries,
  openaiAllowedReasoningEfforts: z.string().default("low,medium,high,xhigh,max"),
  // Default for new chats and scheduled tasks when the workspace has an
  // Opengeni credit balance, no saved workspace default, and no usable
  // connected subscription, and the deployment default is not already a
  // credits-billed model. Selected only when this model is selectable in the
  // workspace catalog; otherwise the first selectable credits model is used.
  // OPENGENI_CREDITS_DEFAULT_MODEL / OPENGENI_CREDITS_DEFAULT_REASONING_EFFORT.
  creditsDefaultModel: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .refine((value) => !/[\u000A\u000D|]/u.test(value), {
      message: "credits default model must not contain newlines or the | field separator",
    })
    .default("gpt-6-luna"),
  // Preferred effort for the credits default. Clamped to the highest effort
  // the selected model supports at or below this value. Medium, the model's
  // own default: most first chats are everyday questions that should answer
  // quickly; anyone can raise it per chat or save a higher workspace default.
  creditsDefaultReasoningEffort: ReasoningEffort.default("medium"),
  openaiResponsesTransport: z.enum(["http", "websocket"]).default("http"),
  // Provider-assigned item ids (rs_/msg_/fc_…) in Responses API input are
  // resolved against the provider's server-side response store. That store is
  // not durable enough to anchor long runs on: a response that streamed fine
  // can be missing from the store on the very next model call, which then
  // fails with 400 "Item with id ... not found". "strip" removes the ids from
  // every model-call input so requests are self-contained — conversation
  // truth already lives client-side in session_history_items. "preserve"
  // keeps the SDK's pass-through behavior.
  openaiProviderItemIds: z.enum(["strip", "preserve"]).default("strip"),
  // With ids stripped the provider cannot resolve prior reasoning server-side,
  // so request reasoning.encrypted_content and send it back with each call:
  // reasoning continuity without depending on provider-side storage.
  openaiReasoningEncryptedContent: EnvBoolean.default(true),
  // prompt_cache_key scope on the built-in OpenAI/Azure route for GPT-5.6 and
  // later models. OpenAI's guide says the key is not needed to optimize
  // caching on those models and only separates cache accounting, so a
  // per-session key keeps every new session from reading a prefix the
  // workspace's other sessions already cached. "workspace" sends a one-way
  // hash of the workspace id; "session"
  // restores the session id. Older models, registry, Codex and Claude routes
  // always keep their existing keys.
  openaiPromptCacheKeyScope: z.enum(["workspace", "session"]).default("workspace"),
  // Model-call retry budget for transient provider failures (429s and friends).
  // The openai client default of 2 retries is too small for sustained TPM
  // backpressure during long autonomous runs.
  openaiMaxRetries: z.coerce.number().int().nonnegative().default(5),
  // Native hosted web search. The live Azure Responses path executes the
  // hosted web_search tool, so this is provider-unconditional: ON by default
  // on every provider, exposed only so operators can disable it. When true,
  // buildOpenGeniAgent attaches webSearchTool() to the agent's tools — it is
  // merged with the MCP-server tools (getAllTools = [...mcpTools, ...tools])
  // and the sandbox capability tools, never replacing them.
  webSearchEnabled: EnvBoolean.default(true),
  // Provider-agnostic web search (`web_search` / `web_fetch` agent tools,
  // see ./web-search.ts). Inert until a provider and its key are set; validated
  // lazily so a misconfiguration withholds the tools instead of failing boot.
  webSearchProvider: z.string().optional(),
  webFetchProvider: z.string().optional(),
  webSearchPrefer: z.string().optional(),
  webSearchProviderCredentials: WebSearchProviderCredentialsSchema,
  // Earlier single-provider settings, applied to the first provider of a slot.
  webSearchApiKey: z.string().optional(),
  webSearchBaseUrl: z.string().optional(),
  webFetchApiKey: z.string().optional(),
  webFetchBaseUrl: z.string().optional(),
  webSearchProviderMode: z.string().optional(),
  webSearchPricingJson: z.string().optional(),
  webSearchRequestTimeoutMs: z.coerce.number().int().positive().max(120_000).default(20_000),
  // Jev (TypeSafe's fast judge model) for worker-side agent tools. Without a
  // usable key every Jev-backed feature is off. The key stays on the server
  // (API and worker) and never reaches a sandbox or Connected Machine.
  jevApiKey: z.string().optional(),
  jevBaseUrl: z.string().url().default("https://api.typesafe.ai"),
  jevModel: z.string().trim().min(1).max(128).default("jev-latest"),
  jevRequestTimeoutMs: z.coerce.number().int().positive().max(120_000).default(10_000),
  // Jev-backed `code_search` agent tool. `off` never offers it, `opt_in` offers
  // it only where workspace settings enable it, `default_on` offers it
  // everywhere except workspaces that disable it, and `experiment` gives it to
  // a fixed half of sessions in workspaces without their own setting, for
  // comparison. It also needs jevApiKey.
  codeSearchMode: z.enum(["off", "opt_in", "default_on", "experiment"]).default("off"),
  // Deployment-default agent persona template (the white-label surface). The
  // runtime resolves the effective template per turn as
  // per-session-override > per-workspace override > this default, substitutes
  // the non-bypassable CORE at AGENT_INSTRUCTIONS_CORE_PLACEHOLDER (or appends
  // it when the template omits the marker), and uses the result as the agent's
  // instructions. Defaulting to DEFAULT_AGENT_INSTRUCTIONS keeps the composed
  // default pinned by runtime tests.
  agentInstructionsTemplate: z.string().default(DEFAULT_AGENT_INSTRUCTIONS),
  deploymentAgentInstructions: z.string().optional(),
  azureOpenaiBaseUrl: z.string().optional(),
  azureOpenaiEndpoint: z.string().optional(),
  azureOpenaiDeployment: z.string().optional(),
  azureOpenaiApiVersion: z.string().optional(),
  azureOpenaiApiKey: z.string().optional(),
  azureOpenaiAdToken: z.string().optional(),
  azureOpenaiAuthMode: z
    .enum(["static", "deployment_identity", "workload_identity", "managed_identity"])
    .default("static"),
  /**
   * Let organization admins connect Azure OpenAI as this deployment's own
   * Microsoft Entra identity instead of a key or their own app. Off by
   * default: on a shared deployment every organization would sign in as the
   * same identity, so only an operator whose identity may serve all of them
   * turns it on. The identity is the standard AZURE_TENANT_ID and
   * AZURE_CLIENT_ID, with AZURE_FEDERATED_TOKEN_FILE (a workload identity) or
   * AZURE_CLIENT_SECRET.
   */
  azureOpenaiDeploymentIdentityEnabled: EnvBoolean.default(false), // OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED
  /**
   * Which identity serves organizations that connect Azure OpenAI as this
   * deployment's own identity: `deployment_identity` (the default) is the
   * Microsoft Entra app above, with a federated token file or client secret;
   * `managed_identity` is the host's Azure managed identity (an Azure VM, VM
   * scale set, App Service or AKS node), user-assigned when AZURE_CLIENT_ID is
   * set and system-assigned otherwise. One is chosen explicitly; a failure of
   * one never falls back to the other.
   */
  azureOpenaiDeploymentIdentityAuth: z
    .enum(["deployment_identity", "managed_identity"])
    .default("deployment_identity"), // OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH
  /**
   * The Azure OpenAI resources organizations may connect as this
   * deployment's own identity, by resource name. Unset allows any resource
   * the identity can reach. Checked when an organization saves the
   * connection and again on every model request.
   */
  azureOpenaiDeploymentIdentityAllowedResources: EnvAzureOpenAIResourceNames, // OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES
  /** Microsoft Entra ID application identity, as the Azure SDKs read it. */
  azureTenantId: z.string().trim().min(1).optional(),
  azureClientId: z.string().trim().min(1).optional(),
  azureFederatedTokenFile: z.string().trim().min(1).optional(),
  azureClientSecret: z.string().trim().min(1).optional(),
  azureAuthorityHost: z.string().trim().url().optional(),
  disableOpenaiTracing: EnvBoolean.default(false),
  sandboxBackend: SandboxBackend.default("docker"),
  /**
   * The deployment's configured default backend (`OPENGENI_SANDBOX_BACKEND`),
   * fixed once by getSettings. Per-session code rebinds `sandboxBackend` to a
   * session's stored backend (`{...settings, sandboxBackend}`); this field
   * survives that spread, so the host-backend rule can still tell what the
   * deployment chose. Read it through `deploymentSandboxBackend(settings)`;
   * hand-built settings without it fall back to `sandboxBackend`.
   */
  deploymentSandboxBackend: SandboxBackend.optional(),
  dockerImage: z.string().default("opengeni-sandbox:local"),
  // Explicit deployment contract: the configured base sandbox image contains
  // the verified, self-contained native artifact runtime at its fixed image
  // paths. Disabled by default so arbitrary/custom provider images never make
  // document/spreadsheet/presentation skills appear when their runtime is

  // when this base-image contract is enabled.
  sandboxArtifactRuntimeEnabled: EnvBoolean.default(false),
  dockerExposedPorts: z.string().default(""),
  dockerNetwork: z.string().optional(),
  // When the worker itself runs in a container and talks to a host Docker daemon,
  // this directory must be bind-mounted at the exact same absolute path on both
  // sides. The Agents SDK materializes the workspace here before bind-mounting it
  // into the sandbox container.
  dockerWorkspaceBaseDir: z.string().min(1).optional(),
  modalAppName: z.string().default("opengeni-sandbox"),
  modalImageRef: z.string().optional(),
  // Activate only after descriptor-aware readers, DB fences and the exact
  // native image have passed the supervised-command rollout canary.
  modalCommandSupervisionEnabled: EnvBoolean.default(false),
  // Provider-native immutable Modal image ID for the exact logical
  // `modalImageRef`. When set, the runtime uses ModalImageSelector.fromId and
  // never asks Modal to parse or import the registry ref. The logical ref is
  // still persisted on the sandbox lease for provenance and conflict fencing;
  // the Modal session envelope persists the actual image ID.
  modalImageId: z
    .string()
    // Modal image IDs are provider-opaque. Older builds use a 22-character
    // random suffix while current filesystem snapshots use a 26-character
    // ULID suffix. Validate the stable namespace/safe alphabet and let Modal
    // remain authoritative over current/future suffix lengths.
    .min(4)
    .max(128)
    .regex(/^im-[A-Za-z0-9]+$/)
    .optional(),
  // Name of a Modal Secret (containing REGISTRY_USERNAME + REGISTRY_PASSWORD) used
  // to authenticate the pull of `modalImageRef` from a PRIVATE registry. When UNSET
  // (the default), the sandbox image is pulled UNAUTHENTICATED — i.e. it must be a
  // PUBLIC registry tag, which is the only shape the Agents-extension Modal backend
  // supports out of the box (`Image.fromRegistry(tag)` with no secret). Set this to
  // run a private image (e.g. a cloud-hosted ACR/ECR/GCR digest): the runtime resolves
  // the named Secret and builds the image via `fromRegistry(tag, secret)` before the
  // first sandbox is created. Knob: OPENGENI_MODAL_IMAGE_REGISTRY_SECRET.
  modalImageRegistrySecret: z.string().optional(),
  // Modal's hard sandbox lifetime (timeoutMs = this * 1000), counted from box
  // creation. A resume-by-id does NOT reset that provider clock. It is the
  // BACKSTOP that reclaims a box if the reaper/worker is down, NOT the warm-window
  // controller (that's sandboxIdleGraceMs). It must comfortably exceed
  // reaperPeriod + idleGrace so the reaper terminates a genuinely-idle box FIRST;
  // the boot invariant below enforces that. Default 24h, Modal's documented
  // maximum, to reduce premature active-box loss and leave headroom for the
  // deadline-aware snapshot/rematerialization transition. The transition—not a
  // larger timeout—is what lets a session outlive one finite provider box.
  // Knob: OPENGENI_MODAL_TIMEOUT_SECONDS.
  modalTimeoutSeconds: z.coerce.number().int().positive().max(86_400).default(86_400),
  // Optional provider reservations for every new Modal sandbox. CPU is measured
  // in physical cores and may be fractional; memory is measured in MiB. Leave
  // both unset to preserve Modal's provider defaults. The Agents adapter stores
  // the resolved values in its session state so snapshot replacement and exact
  // resume cannot silently change the reservation.
  modalSandboxCpu: z.coerce.number().positive().optional(),
  modalSandboxMemoryMiB: z.coerce.number().int().positive().optional(),
  // Hard CPU (physical cores, may be fractional) and memory (MiB) ceilings
  // sent on every new Modal sandbox. Modal applies no ceiling when a create
  // omits them, so one box could use a whole host. Required and positive:
  // the Modal provider refuses to create a box without both. Paid,
  // Enterprise and host-provisioned organizations get these; a Free or
  // unpaid organization's box gets the lower unpaid ceilings below.
  // Knobs: OPENGENI_MODAL_SANDBOX_CPU_LIMIT, OPENGENI_MODAL_SANDBOX_MEMORY_LIMIT_MIB.
  modalSandboxCpuLimit: z.coerce.number().positive().max(128).default(16),
  modalSandboxMemoryLimitMiB: z.coerce.number().int().positive().max(1_048_576).default(32_768),
  // The same ceilings for a box of a Free, new, plan-less or restricted
  // organization (sandboxResourceClass "unpaid"). A reservation above the
  // ceiling is lowered to it. Knobs: OPENGENI_MODAL_UNPAID_SANDBOX_CPU_LIMIT,
  // OPENGENI_MODAL_UNPAID_SANDBOX_MEMORY_LIMIT_MIB.
  modalUnpaidSandboxCpuLimit: z.coerce.number().positive().max(128).default(2),
  modalUnpaidSandboxMemoryLimitMiB: z.coerce.number().int().positive().max(1_048_576).default(4096),
  // Optional outbound allowlists for an unpaid organization's Modal box.
  // Modal can only allow destinations (CIDRs or domains); it has no deny rule
  // and no port rule, so outbound SMTP cannot be blocked by port on Modal.
  // Empty (the default) leaves egress open; setting either list confines an
  // unpaid box to the listed destinations. Comma-separated. Knobs:
  // OPENGENI_MODAL_UNPAID_OUTBOUND_CIDR_ALLOWLIST,
  // OPENGENI_MODAL_UNPAID_OUTBOUND_DOMAIN_ALLOWLIST.
  modalUnpaidOutboundCidrAllowlist: z.string().default(""),
  modalUnpaidOutboundDomainAllowlist: z.string().default(""),
  // Which resource ceilings a box gets. Not an environment setting: the
  // caller that creates a box rebinds it from the organization's plan tier
  // (sandboxResourceClassForPlanTier). "standard" is the paid ceiling.
  sandboxResourceClass: z.enum(["standard", "unpaid"]).default("standard"),
  // The size a box is created at. Not an environment setting: the caller that
  // creates a box rebinds it from the session's request
  // (settingsForSandboxSize). Only compute has a large shape
  // (OPENGENI_COMPUTE_LARGE_*); elsewhere every box is standard.
  sandboxSize: z.enum(["standard", "large"]).default("standard"),
  // Optional Modal placement for every new physical box (fresh create and
  // snapshot restore alike). Every setup step and tool call is a round trip from
  // the worker to the box, so placing boxes near the workers cuts per-command
  // latency; Modal bills region selection as a compute multiplier. Existing
  // boxes keep their placement on resume. Knob: OPENGENI_MODAL_REGIONS.
  modalRegions: EnvModalRegions,
  modalTokenId: z.string().optional(),
  modalTokenSecret: z.string().optional(),
  modalEnvironment: z.string().optional(),
  // modal gap-fill: idleTimeoutMs + workspacePersistence were unmapped (module 03 §4.1).
  //
  // CRITICAL (sandbox-file-persistence): when this is UNSET the Modal SDK sends
  // idleTimeoutSecs=undefined, so Modal applies its OWN short server-default idle
  // timeout (~minutes) — and a box between turns sits with NO active connection,
  // so that idle clock runs and Modal idle-reaps the box LONG before Opengeni's
  // own reaper waits out sandboxIdleGraceMs to resume+persist+terminate
  // it. The observed failure: every drain logs "drainable box already gone
  // (NotFound on resume)", persistWorkspace() never fires, /workspace is lost.
  // Modal's idle-reap is a SECOND reaper racing Opengeni's — and it wins. The fix:
  // Opengeni OWNS box lifecycle via its reaper + the hard modalTimeoutSeconds
  // backstop, so the Modal idle-reap must NOT fire first. We default the effective
  // idle timeout to the hard lifetime (effectiveModalIdleTimeoutSeconds), making
  // the box survive its full warm window so the reaper can snapshot it. Set this
  // explicitly (OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS) only to deliberately idle-reap
  // SOONER than the hard lifetime; the boot invariant forbids a value that would
  // reap before reaperPeriod + idleGrace elapses.
  modalIdleTimeoutSeconds: z.coerce.number().int().positive().optional(),
  // /workspace FILE PERSISTENCE across warm/cold cycles. Directory snapshots
  // preserve only the durable user workspace, so provider recovery does not
  // restore an entire machine image or replace the selected rig/base image.
  // Cold restore derives the mode from its verified native artifact, so existing
  // serialized sessions remain recoverable; this default governs archive-free
  // Modal creations only.
  // `snapshot_filesystem` remains available for explicit compatibility and
  // immutable rig-image materialization. `tar` is the portable fallback.
  modalWorkspacePersistence: z
    .enum(["tar", "snapshot_filesystem", "snapshot_directory"])
    .default("snapshot_directory"),
  // Shared desktop toggle: this module reads it for the 6080 port-merge; the
  // owner module (P4.x) acts on it to launch the display stack.
  sandboxDesktopEnabled: EnvBoolean.default(false),
  // Human sandbox input policy. Canonical ComputerSession attachments reflect
  // it and /actions enforces it independently of the client. The legacy
  // DesktopStream adapter also reports read-only when disabled. Agent tools
  // retain their separate session-control authority.
  sandboxDesktopInteractive: EnvBoolean.default(true),
  // REAL PTY terminal toggle (P5.t): gates the ttyd pty-ws plane (7681) the API
  // mints over the SAME tunnel as the desktop. Defaults ON — the interactive
  // terminal is a baseline structured-service surface (unlike the heavier desktop
  // pixel plane); a deployment can turn it off to fall back to the read-only
  // sse-events command firehose. The 7681 port-merge tracks sandboxDesktopEnabled
  // (a desktop-capable image is the one that bakes ttyd).
  sandboxTerminalEnabled: EnvBoolean.default(true),
  // The desktop framebuffer geometry the pixel plane advertises + launches the
  // display stack with (P4.2). v1 has no live RANDR resize; a change is a full
  // down→up restart. Defaults match the proven spike geometry (1280x800).
  streamResolutionWidth: z.coerce.number().int().positive().default(1280),
  streamResolutionHeight: z.coerce.number().int().positive().default(800),
  // Recording loop: ffmpeg x11grab of :0 → mp4/webm → @opengeni/storage.
  // recordingMaxBytes caps the in-memory finalize buffer (≤ storage single-PUT);
  // recordingMaxSeconds is the ffmpeg -t hard ceiling (bounds a multi-day turn).
  recordingEnabled: EnvBoolean.default(true),
  recordingDefaultCodec: z.enum(["h264-mp4", "vp9-webm"]).default("h264-mp4"),
  // Workbench v2 turn-end workspace capture. When on, the turn
  // activity probes the box's changed files off the live box at turn end and
  // persists a capture revision (blobs in @opengeni/storage) so the workbench
  // paints cold/offline sessions with zero machine round-trips. Best-effort and
  // fully behind this flag: off ⇒ capture is skipped and reads fall back to the
  // live/wake path (status-quo behavior). Default on; explicit per environment.
  workspaceCaptureEnabled: EnvBoolean.default(true),
  recordingFramerate: z.coerce.number().int().positive().default(15),
  recordingMaxSeconds: z.coerce.number().int().positive().default(600),
  recordingMaxBytes: z.coerce.number().int().positive().default(268_435_456), // 256 MB
  // --- daytona ---
  daytonaApiKey: z.string().optional(),
  daytonaApiUrl: z.string().url().optional(),
  daytonaTarget: z.string().optional(),
  daytonaImage: z.string().optional(),
  daytonaSnapshotName: z.string().optional(),
  daytonaAutoStopInterval: z.coerce.number().int().nonnegative().optional(), // 0 disables idle-kill
  daytonaTimeoutSeconds: z.coerce.number().int().positive().optional(),
  daytonaExposedPortUrlTtlSeconds: z.coerce.number().int().positive().optional(),
  // --- runloop ---
  runloopApiKey: z.string().optional(),
  runloopBaseUrl: z.string().url().optional(),
  runloopBlueprintName: z.string().optional(),
  runloopBlueprintId: z.string().optional(),
  runloopTunnel: EnvBoolean.default(true),
  runloopKeepAliveSeconds: z.coerce.number().int().positive().optional(),
  // --- e2b: E2B's cloud or any E2B-compatible API ---
  // The key, domain and addresses are handed to the SDK explicitly on every
  // create and resume; unset ones keep the SDK's defaults (E2B's cloud).
  e2bApiKey: z.string().optional(),
  // Sandboxes are reached as `<port>-<sandbox id>.<domain>`; the API is
  // `https://api.<domain>` unless e2bApiUrl is set.
  e2bDomain: z
    .string()
    .regex(/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/, {
      message: "must be a host name such as sandboxes.example.com, without a scheme or path",
    })
    .optional(),
  e2bApiUrl: z.string().url().optional(),
  // One address for all envd traffic, routed by the E2b-Sandbox-Id and
  // E2b-Sandbox-Port headers, instead of a name per sandbox.
  e2bSandboxUrl: z.string().url().optional(),
  e2bTemplate: z.string().optional(),
  e2bTimeoutSeconds: z.coerce.number().int().positive().optional(),
  e2bTimeoutAction: z.enum(["pause", "kill"]).optional(),
  e2bAllowInternetAccess: EnvBoolean.optional(),
  e2bAutoResume: EnvBoolean.optional(),
  e2bWorkspacePersistence: z.enum(["tar", "snapshot"]).optional(),
  // --- blaxel ---
  blaxelApiKey: z.string().optional(),
  blaxelImage: z.string().optional(),
  blaxelRegion: z.string().optional(),
  blaxelExposedPortPublic: EnvBoolean.optional(), // public vs bl_preview_token
  blaxelExposedPortUrlTtlSeconds: z.coerce.number().int().positive().optional(),
  blaxelMemoryMb: z.coerce.number().int().positive().optional(),
  blaxelTtl: z.string().optional(),
  // --- cloudflare (headless) ---
  cloudflareWorkerUrl: z.string().url().optional(),
  cloudflareApiKey: z.string().optional(),
  experimentalBrowserContextPoolEnabled: EnvBoolean.default(false),
  // --- remote browser placements ---
  // Provider credentials are injected only into the placement-resident
  // browserd launch. They never enter session contracts, journals, or sandboxes.
  browserbaseApiKey: z.string().min(1).max(8192).optional(),
  kernelApiKey: z.string().min(1).max(8192).optional(),
  kernelEndpoint: z.string().url().optional(),
  kernelBrowserTimeoutSeconds: z.coerce.number().int().positive().max(86_400).default(3_600),
  kernelBrowserStealth: EnvBoolean.default(false),
  // --- vercel (headless) ---
  vercelToken: z.string().optional(),
  vercelProjectId: z.string().optional(),
  vercelTeamId: z.string().optional(),
  vercelRuntime: z.string().optional(),
  // --- Opengeni compute (optional; Opengeni's own microVM sandboxes) ---
  // Every compute sandbox runs the Connected Machine agent, reached through
  // its host's link to this API's agent gateway, so this backend also needs
  // the relay and the agent op-stream. Nothing here is read unless a session
  // or the deployment selects `compute`, or the gateway URL is set.
  computeApiUrl: z.string().url().optional(),
  computeApiKey: z.string().min(1).max(8192).optional(),
  // Compute image refs. Omitted, the control service's default image. The desktop image is
  // used when OPENGENI_SANDBOX_DESKTOP_ENABLED=true and carries the display stack.
  computeImage: z.string().min(1).max(2048).optional(),
  computeDesktopImage: z.string().min(1).max(2048).optional(),
  // A team template (id) new compute sandboxes boot from instead of the
  // image: a verified Sandbox Environment's prebuilt disk. Never configured
  // from the environment; a turn sets it only for fresh creates once that
  // exact environment content was captured and cold-boot validated.
  computeTemplate: z.string().min(1).max(128).optional(),
  computeVcpus: z.coerce.number().int().min(1).max(64).default(2),
  computeMemoryMib: z.coerce.number().int().min(512).max(262_144).default(4096),
  // Guaranteed shares below the ceilings above; omitted, the whole ceiling.
  computeMemoryRequestMib: z.coerce.number().int().min(128).max(262_144).optional(),
  computeCpuRequestMillis: z.coerce.number().int().min(10).max(64_000).optional(),
  // How long each new sandbox's disk is, in MiB; omitted, its image's own
  // length. Its host books the whole length while it runs, and a disk at rest
  // holds only what its files use. The control service accepts up to 1 TiB.
  computeDiskMib: z.coerce.number().int().min(1).max(1_048_576).optional(),
  // The large size a session may ask for (`sandboxSize: "large"`), for heavy
  // work such as a full typecheck or database test suites. Offered only when
  // OPENGENI_COMPUTE_LARGE_MEMORY_MIB is set; an unset vCPU count or disk
  // keeps its standard value, and an unset request scales the standard one by
  // how much larger the box is (computeSandboxShape). Only sessions that ask
  // get it, and their warm time counts as that many standard boxes
  // (sandboxShapeWarmRateFactor).
  computeLargeVcpus: z.coerce.number().int().min(1).max(64).optional(),
  computeLargeMemoryMib: z.coerce.number().int().min(512).max(262_144).optional(),
  computeLargeMemoryRequestMib: z.coerce.number().int().min(128).max(262_144).optional(),
  computeLargeCpuRequestMillis: z.coerce.number().int().min(10).max(64_000).optional(),
  computeLargeDiskMib: z.coerce.number().int().min(1).max(1_048_576).optional(),
  // How many large boxes one organization may run at once; a large request
  // past it gets the standard size. 0 gives no organization a large box.
  computeLargeMaxPerOrganization: z.coerce.number().int().min(0).max(1_000).default(3),
  // The longest a compute sandbox's disk grows to on demand, in MiB. A
  // running sandbox whose agent reports less than 2 GiB free has its disk made
  // 8 GiB longer where it runs, up to this. 0 turns growth off. New sandboxes
  // still start with the disk above.
  computeDiskGrowthMaxMib: z.coerce.number().int().min(0).max(1_048_576).default(32_768),
  // The agent gateway's public WebSocket URL (wss://). Compute hosts dial it,
  // and it is the exact audience of their host tokens and sandbox tickets, so
  // it must equal the URL the control service is configured with for Opengeni's team.
  // This API serves the gateway at its path.
  computeLinkUrl: z.string().url().optional(),
  // How long a create waits for the sandbox's agent to connect, and how long
  // a request to an unreachable sandbox keeps waking and retrying it.
  computeAgentReadyTimeoutMs: z.coerce.number().int().min(1_000).max(900_000).default(120_000),
  // --- sandbox ownership inversion (P1.2 rollout flag, default OFF) ---
  // The keystone flag for the stateless resume-by-id model. When FALSE the
  // agent-turn path is BYTE-FOR-BYTE today's build-and-discard behavior (no
  // lease acquire, no resume-by-id, no non-owned injection). When TRUE the turn
  // activity acquires the group lease, resumes the one box by id from the lease
  // envelope, injects it as a NON-OWNED RunConfig session (the SDK never reaps
  // it — the proven keystone), and releases the holder in finally. Uses
  // EnvBoolean (NOT z.coerce.boolean(), which would coerce "false" -> true and
  // turn the flag ON the moment anyone set the env var to disable it).
  sandboxOwnershipEnabled: EnvBoolean.default(false),
  // --- standalone rig-verifier ownership rollout flag, default OFF ---
  // Rig verification creates a throwaway provider sandbox outside the normal
  // session-turn path. When enabled, that sandbox must first acquire the same
  // durable lease lifecycle used by session boxes so the global orphan sweep
  // recognizes its exact provider instance. Keep this separate from the general
  // sandboxOwnershipEnabled rollout: every reaper worker must understand verifier
  // leases before dispatch is enabled. When false the verifier fails closed before
  // provider create; it never falls back to the legacy unowned path.
  rigVerificationLeaseOwnershipEnabled: EnvBoolean.default(false),
  // --- lazy sandbox provisioning rollout flag, default OFF ---
  // Only effective when sandboxOwnershipEnabled is ALSO on (lazy provisioning is a
  // property of the owned path — the SDK never creates/resumes an injected session,
  // so we control when the box is established). When TRUE, a turn does NOT provision
  // its box at turn start: the lease acquire + resume-by-id + hooks + downloads +
  // heartbeat + recording are deferred to an in-process single-flight provisioner
  // that runs the FIRST time a sandbox op is dispatched (via the routing proxy's
  // resolveActiveBackend). A turn whose model never calls a sandbox-backed tool ends
  // with NO lease row and ZERO warm-seconds. When FALSE (or ownership off) the turn
  // provisions eagerly exactly as today — byte-for-byte. EnvBoolean (NOT
  // z.coerce.boolean(), which coerces "false" -> true and would turn the flag ON the
  // moment anyone set the env var to disable it).
  sandboxLazyProvisionEnabled: EnvBoolean.default(false),
  // --- bring-your-own-compute (selfhosted 11th backend) rollout flag, default OFF ---
  // The keystone flag for the whole selfhosted feature (the enrollment device-flow,
  // the NATS control plane, the relay stream tier). When FALSE the enrollment routes
  // 404 (invisible — the surface does not exist for this deployment) and the
  // selfhosted backend is inert; boot is unaffected. EnvBoolean (NOT
  // z.coerce.boolean(), which coerces "false" -> true). Flipped per-environment via
  // the deploy-staging IaC secret/configmap pattern.
  sandboxSelfhostedEnabled: EnvBoolean.default(false),
  // Workspace AWS role run credentials (docs/credentials.md#aws-iam-roles):
  // the worker assumes a workspace admin's configured IAM role with its own
  // AWS identity and gives agent commands short-lived credentials. Off unless
  // the operator opts in, because the worker's identity then signs AssumeRole
  // for any role an admin names.
  awsRoleCredentialsEnabled: EnvBoolean.default(false),
  // In-chat app actions (admin_action_call without full access): a change
  // waits for the person's confirmation in the chat, but only when they sent
  // the message signed in to this app itself (its managed or local sign-in).
  // Every other accepted person sign-in is delegated: an embed's host-issued
  // token, an external user, or any other integration's person token. There
  // someone else vouches for who the person is, so the route only reads.
  // Turning this on lets every delegated sign-in confirm changes too (not only
  // embeds); do it only when every issuer of such tokens maps each user to the
  // right member. EnvBoolean (NOT z.coerce.boolean(), which coerces "false"
  // -> true).
  delegatedSignInAppActionChangesEnabled: EnvBoolean.default(false),
  // The HMAC secret the control plane signs the enrollment bearer credential with
  // (the `oge_` envelope the agent presents back to the control plane). Optional:
  // when ABSENT and sandboxSelfhostedEnabled is on, the poll route reports the
  // credential plane disabled (graceful degrade, mirrors streamTokenSecret). NEVER
  // logged. Lives in the opengeni-runtime secret (Helm-clobbered configmap avoided).
  enrollmentSigningSecret: z.string().optional(),
  // Connect-info the EnrollmentCredentials hand the agent: the NATS server URL(s)
  // the agent dials for the control plane, and the relay edge base URL for streams.
  // The per-workspace NATS Account creds binding is infra-deferred (M4/relay
  // milestone) — the poll returns these endpoints + a placeholder creds field.
  selfhostedNatsUrl: z.string().optional(),
  selfhostedRelayUrl: z.string().optional(),
  // The HMAC secret the control plane signs the agent's relay PRODUCER token with
  // (the `ogr_` envelope threaded into EnrollmentCredentials.relayToken; M8b/design
  // §10.5). The relay verifies the producer token with the SAME secret. Optional:
  // when ABSENT the poll returns an empty relayToken (graceful degrade — the stream
  // plane is simply unavailable until configured). Falls back to streamTokenSecret /
  // delegationSecret (same HMAC family) so a deployment with a stream-token secret
  // needs no second one. NEVER logged. Lives in the opengeni-runtime secret.
  selfhostedRelayTokenSecret: z.string().optional(),
  // The minisign PUBLIC key the agent pins for self-update verification (handed to
  // the agent in EnrollmentCredentials; the SECRET key lives only in CI).
  agentUpdatePublicKey: z.string().optional(),
  // --- NATS auth-callout tenancy boundary (bring-your-own-compute M-AUTH; design
  //     §10.1 NATS Accounts per workspace + §17 the isolation smoke) -------------
  // nats-server is configured with AUTH CALLOUT: an external agent connects
  // presenting its `oge_` enrollment bearer as the connect auth-token; the server
  // issues an authorization request on $SYS.REQ.USER.AUTH to our responder, which
  // validates the bearer, claims one daemon generation, and returns a SIGNED NATS
  // user JWT scoped to that exact process subtree, answering requests only through
  // a one-reply response permission. The exact scope
  // provides both workspace isolation and single-daemon routing authority. These
  // are deployment-level secrets in the opengeni-runtime secret
  // (Helm-clobbered configmap avoided), all OPTIONAL: when the callout plane is not
  // configured the responder simply does not start (selfhosted agents cannot
  // connect — graceful, never a boot-fail).
  //
  // The callout account SIGNING SEED (`SA...`). Both the user JWT and the
  // authorization-response JWT are signed by this account key; its public key
  // (`A...`) is the `auth_callout.issuer` in the server config. NEVER logged.
  selfhostedNatsCalloutAccountSeed: z.string().optional(),
  // The TARGET ACCOUNT NAME the minted user is placed into (the server-config-mode
  // `auth_callout.account`, e.g. "APP"). The responder writes it as the minted user
  // JWT `aud` so nats-server binds the agent to this account — the SAME account the
  // API and workers connect into, so exact process request/reply
  // routes. Optional; resolveNatsCalloutConfig defaults it to "APP".
  selfhostedNatsCalloutAccountName: z.string().optional(),
  // The callout RESPONDER's own NATS login (one of the `auth_callout.auth_users`
  // in the AUTH account) — the responder connects with this to subscribe
  // $SYS.REQ.USER.AUTH. Username/password.
  selfhostedNatsCalloutUser: z.string().optional(),
  selfhostedNatsCalloutPassword: z.string().optional(),
  // The responder's curve seed (`SX...`) when nats-server runs auth callout with
  // an `xkey`: authorization requests (which carry agent bearers) and responses
  // are sealed to it. Its public key (`X...`) is the server's `auth_callout.xkey`.
  // Optional: without it the responder answers only unencrypted requests. NEVER logged.
  selfhostedNatsCalloutXkeySeed: z.string().optional(),
  // The shared control-plane login of releases before per-component NATS users.
  // Still read as the fallback for any component whose own login below is unset,
  // so a deployment keeps working until it adds the per-component logins.
  selfhostedNatsControlUser: z.string().optional(),
  selfhostedNatsControlPassword: z.string().optional(),
  // Per-component NATS logins (packages/events/src/nats-permissions.ts lists what
  // each may publish and subscribe). The API and the workers each sign in as their
  // own user; the artifact outbox dispatcher reads its own in getArtifactOutboxSettings.
  natsApiUser: z.string().optional(),
  natsApiPassword: z.string().optional(),
  natsWorkerUser: z.string().optional(),
  natsWorkerPassword: z.string().optional(),
  // The Ed25519 private key (PKCS#8 PEM, or its base64 body) the API and workers sign Connected
  // Machine control requests with. Agents verify the signature once
  // selfhostedControlSignaturesEnforced hands them the verification key. NEVER logged.
  selfhostedControlSigningKey: z.string().optional(),
  // Hand agents the control verification key at enrollment and credential
  // renewal, so they refuse unsigned control requests. Turn on only once every
  // API and worker process signs (it holds the signing key above).
  selfhostedControlSignaturesEnforced: EnvBoolean.default(false),
  // --- selfhosted (Connected Machine) control/exec op deadlines ---------------
  // CONTROL ops (ping / fs / git / desktop / pty) keep a short request timeout so
  // liveness failures surface promptly. EXEC duration is a different concern: by
  // default it is unbounded (0), exactly like a command launched by an unrestricted
  // local agent. The op-stream transport keeps control liveness, replay, and explicit
  // cancellation independent of command duration. A deployment may opt into a hard
  // process deadline by setting a positive value; 0 never schedules a process kill.
  // Knobs: OPENGENI_SANDBOX_SELFHOSTED_EXEC_TIMEOUT_MS (default 0 = none) and
  // OPENGENI_SANDBOX_SELFHOSTED_CONTROL_TIMEOUT_MS (default 30s).
  sandboxSelfhostedExecTimeoutMs: z.coerce.number().int().nonnegative().default(0),
  sandboxSelfhostedControlTimeoutMs: z.coerce.number().int().positive().default(30_000),
  // --- sandbox lease cadences (cadence invariant validated at boot below) ---
  // reaperPeriod < viewerHolderTTL, and reaperPeriod + idleGrace < the EFFECTIVE
  // box idle timeout (effectiveModalIdleTimeoutSeconds, which defaults to the hard
  // modalTimeoutSeconds). No keep-alive loop: between turns the box survives on its
  // idle timeout — which we pin high enough (via the idle-timeout default) that
  // Opengeni's reaper, not Modal's idle-reap, governs teardown so /workspace is
  // snapshotted before the box dies (sandbox-file-persistence).
  sandboxLeaseReaperPeriodMs: z.coerce.number().int().positive().default(30_000),
  // Retirement of workspace archive tars nothing references any more
  // (docs/workspace-archive-storage.md, "Retiring unreferenced archives"). The
  // reaper pass lists the archive prefix: `off` (default) does nothing,
  // `preview` records unreferenced archives in the quarantine ledger and never
  // deletes, `enforce` also deletes the ones unreferenced for the whole
  // quarantine. The minimum age keeps the sweep away from objects that could
  // still be published.
  sandboxArchiveRetirement: z.enum(sandboxArchiveRetirementModes).default("off"),
  sandboxArchiveRetirementMinAgeMs: z.coerce
    .number()
    .int()
    .min(SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_FLOOR_MS)
    .default(SANDBOX_ARCHIVE_RETIREMENT_DEFAULT_MIN_AGE_MS),
  sandboxArchiveRetirementQuarantineMs: z.coerce
    .number()
    .int()
    .min(SANDBOX_ARCHIVE_RETIREMENT_QUARANTINE_FLOOR_MS)
    .default(SANDBOX_ARCHIVE_RETIREMENT_DEFAULT_QUARANTINE_MS),
  sandboxViewerHolderTtlMs: z.coerce.number().int().positive().default(90_000),
  // Viewer-only idle drain. A viewer holder (an open session page heartbeating
  // the desktop/terminal/files planes) keeps its box warm for as long as
  // heartbeats arrive. When every holder of a warm box is a viewer, no session
  // of its sandbox group has an open turn, and for this long there was no
  // reported viewer interaction, viewer attach, message or turn, the reaper
  // releases those viewers and drains the box through the ordinary drain
  // (workspace saved, box stopped). A viewer that comes back re-attaches and
  // the box resumes. Clients that do not report interaction fall back to the
  // attach time and session activity. Host-provisioned (`embedded`) and
  // `enterprise` organizations are exempt. Default 30min; 0 disables.
  // Knob: OPENGENI_SANDBOX_VIEWER_IDLE_DRAIN_MS.
  sandboxViewerIdleDrainMs: z.coerce.number().int().nonnegative().default(1_800_000),
  // A BrowserSession controller refreshes its durable resource and exact
  // interaction lease holder together. This longer crash horizon tolerates API
  // replacement while still releasing a placement whose controller died.
  sandboxInteractionHolderTtlMs: z.coerce.number().int().positive().default(180_000),
  // The DRAIN grace: how long a refcount-0 (draining) lease stays WARM before the
  // reaper resume-by-ids the box and terminates it. This is the cost-vs-snappiness
  // dial — when the user navigates away the box keeps refcount 0, but it survives
  // this whole window so a "glanced away then came back" re-arms the SAME warm box
  // (acquireLease re-arms draining->warm; the reaper's BEFORE-terminate re-read
  // skips a re-armed box). Default 1min: a box restores from its workspace
  // snapshot when the next turn comes later, so a long warm tail mostly bills an
  // idle box. Raise it to trade warm cost for warm resumes after longer pauses.
  // getSettings caps the default at half a shorter configured Modal lifetime so
  // the entire reaper window always fits. Knob: OPENGENI_SANDBOX_IDLE_GRACE_MS.
  sandboxIdleGraceMs: z.coerce.number().int().positive().default(60_000),
  // Idle command containment. A legacy retained background command (a dev
  // server, a command whose output is still draining, a stopped command the
  // provider no longer answers for) keeps its box warm through a non-expiring
  // process holder, so the zero-holder drain never runs and the box would stay
  // up until the provider deadline kills it uncaptured. Once every session of
  // the sandbox group has been unused this long - no open turn or pending
  // request, no held wait_for_input, no other holder or writer, measured from
  // durable turn/holder/admission facts - the reaper checkpoints the workspace,
  // stops the box and settles those commands `lost` with reason
  // `idle_containment`. Default 30min: well above the idle
  // grace, so a lease that is only waiting for a "glanced away" user is
  // never contained earlier than an idle lease would drain, and well inside
  // the 1h provider-deadline rotation lead, so an idle box is saved long before
  // the deadline path has to act. Set 0 to disable new idle enrollments without
  // disabling provider-deadline containment or cancelling an enrolled drain.
  // A positive window must exceed OPENGENI_SANDBOX_IDLE_GRACE_MS;
  // an explicit positive value must also stay below OPENGENI_SANDBOX_ROTATION_LEAD_MS,
  // and with an explicit OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS the reaper period
  // plus this window plus the drain capture budget must fit before it.
  // getSettings derives the unset default between those two for short-lived
  // provider lifetimes. Knob: OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS.
  sandboxIdleCommandContainmentMs: z.coerce
    .number()
    .int()
    .nonnegative()
    .optional()
    .transform((value) => (value === 0 ? undefined : value)),
  // MID-SESSION /workspace snapshot cadence (sandbox-file-persistence). The
  // reaper's drain-persist only protects boxes the reaper itself kills; a box
  // that dies any other way (Modal's hard creation-time timeout on a session
  // busy past it, provider OOM/infra death) loses everything since the last
  // clean drain. While a turn holds the box, the turn heartbeat and turn-end
  // both take a snapshot when at least this interval has passed since the last
  // one (same epoch-fenced fold-onto-lease seam as the drain), bounding the
  // worst-case loss of ANY unclean box death to this window. 0 disables.
  // Knob: OPENGENI_SANDBOX_SNAPSHOT_INTERVAL_MS. Default 15min.
  sandboxSnapshotIntervalMs: z.coerce.number().int().min(0).default(900_000),
  // Maximum time a best-effort /workspace snapshot capture may hold turn/reaper
  // cleanup. A hung provider snapshot must never pin a lease holder, block
  // graceful shutdown, or become permission to GC an older archive. Timeout is
  // treated exactly like a failed best-effort snapshot. Knob:
  // OPENGENI_SANDBOX_SNAPSHOT_TIMEOUT_MS. Default 60s.
  sandboxSnapshotTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .max(SANDBOX_SNAPSHOT_MAX_TIMEOUT_MS)
    .default(60_000),
  // A zero-holder drain may need substantially longer than a best-effort
  // mid-turn/turn-end snapshot for a very large workspace. Keep that provider
  // budget independent so increasing drain recovery headroom cannot pin an
  // ordinary turn finalizer for the same duration. Unset preserves the legacy
  // single-budget behavior. Knob:
  // OPENGENI_SANDBOX_DRAIN_SNAPSHOT_TIMEOUT_MS.
  sandboxDrainSnapshotTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .max(SANDBOX_SNAPSHOT_MAX_TIMEOUT_MS)
    .optional(),
  // Hard provider-side timeout of a zero-holder drain snapshot. It is separate
  // from the drain WAIT above: the wait only bounds how long one reaper attempt
  // waits before retrying, while the snapshot itself keeps running and
  // publishes late under its claim. When both were the same value, a
  // workspace whose snapshot needed longer than the wait could never finish
  // and the box stayed draining until the provider deadline. The effective
  // value is never below the drain wait. Knob:
  // OPENGENI_SANDBOX_DRAIN_PROVIDER_SNAPSHOT_TIMEOUT_MS. Default 10min.
  sandboxDrainProviderSnapshotTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .max(SANDBOX_SNAPSHOT_MAX_TIMEOUT_MS)
    .default(600_000),
  // Begin a controlled snapshot/quiesce/drain/rematerialize transition this far
  // ahead of a finite provider deadline. Modal's 24h creation clock cannot be
  // extended; the logical sandbox outlives it by moving to one successor box.
  // getSettings derives the actual default as min(1h, half the configured
  // provider lifetime) so short-lived test/canary boxes remain bootable without
  // an extra coupled environment override. An explicit value may be larger when
  // an operator deliberately wants more rotation headroom; the boot invariant
  // still requires it to remain below the provider lifetime.
  sandboxRotationLeadMs: z.coerce.number().int().positive().default(3_600_000),
  // Bound provider-deadline rotation admission independently of execution.
  // Every admitted box receives its own durable drain child; the control worker
  // limits provider I/O to 32 concurrent activities. Matching that bound avoids
  // both the old one-box-per-tick deadline backlog and an unbounded provider/API
  // burst. Operators may tune this for a differently-sized worker pool.
  sandboxRotationBatchSize: z.coerce.number().int().positive().max(500).default(32),
  // expires_at refresh window for a held lease (>> the turn 10s heartbeat so a
  // single missed heartbeat never TTL-reaps a live turn). The warming TTL is the
  // window a cold->warming spawner has to commit warm before a reaper resets it.
  sandboxLeaseTtlMs: z.coerce.number().int().positive().default(90_000),
  sandboxLeaseWarmingTtlMs: z.coerce.number().int().positive().default(120_000),
  // Overall user-facing budget for warming a sandbox lease. Unlike the lease TTL
  // (a liveness/reaper cadence), this bounds how long one turn waits for capacity
  // or provider creation before surfacing a clear turn.failed error.
  sandboxWarmingTimeoutMs: z.coerce.number().int().positive().default(600_000),
  // Hard limit on one API-direct sandbox operation (Files, Git, Terminal,
  // Browser, Computer), counted from when it starts its provider work. Past it
  // the request answers 503 and gives up its lease holder, so a provider that
  // stops answering can never hold a sandbox indefinitely. Above the bounded
  // steps a direct operation runs (terminal exec at most 120 s; Browser and
  // Computer actions at most 20 minutes). File transfers and browser state
  // transfers extend it to their own limits. At most 2^31-1 ms (the timer
  // limit).
  sandboxDirectOperationDeadlineMs: z.coerce
    .number()
    .int()
    .positive()
    .max(2_147_483_647)
    .default(1_800_000),
  // How long consecutive provider failures must last before an API-direct
  // operation stops on them (once there are at least 10). A shorter outage,
  // which a terminal command's own wait is built to ride out, never stops it.
  sandboxDirectOperationFailureWindowMs: z.coerce
    .number()
    .int()
    .nonnegative()
    .max(2_147_483_647)
    .default(120_000),
  // Request-scoped workspace control-prefix budget: how long one HTTP-originated
  // session/workspace mutation (Send, Steer, Pause/Resume/Cancel, queue
  // move/edit/delete, composer draft, settings narrowing, quiescent tree
  // deletion) may wait to enter the fair `workspace_inference_controls` prefix
  // before failing with the retryable 503 `WORKSPACE_CONTROL_BUSY`. Worker
  // settlement and claims never use it. The API installs the validated value
  // into @opengeni/db once at app construction; nothing reads the env per
  // request. Env: OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS. Default 20 s.
  workspaceControlLockTimeoutMs: z.coerce
    .number({
      message: "OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS must be a positive integer (ms)",
    })
    .int("OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS must be a positive integer (ms)")
    .positive("OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS must be a positive integer (ms)")
    .default(20_000),
  // Rig setup-script budget (M3): the wall-clock timeout the rig-setup lifecycle
  // hook runs its script under, distinct from the 120s per-command lifecycle
  // default (a rig may compile/install heavy tooling on first cold create).
  // Env: OPENGENI_RIG_SETUP_TIMEOUT_MS. Default 10min.
  rigSetupTimeoutMs: z.coerce.number().int().positive().default(600_000),
  // Provider budget for the one filesystem snapshot that turns a verified
  // Sandbox Environment into its prebuilt image. A whole set-up filesystem
  // takes much longer to snapshot than a turn's best-effort workspace save, so
  // it does not share OPENGENI_SANDBOX_SNAPSHOT_TIMEOUT_MS. Keep it well inside
  // the 15-minute verification activity (setup, the snapshot and the cold
  // boot check share it), so it is capped at 10 minutes. Env:
  // OPENGENI_RIG_PROVIDER_IMAGE_SNAPSHOT_TIMEOUT_MS. Default 5min.
  rigProviderImageSnapshotTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .max(600_000)
    .default(300_000),
  // --- sandbox warm-time billing (P2.1) ---
  // Per-backend warm rate (usd_micros/sec), like modelPricingJson: an empty {}
  // means warm-cost is not debited (warm-seconds are still metered for audit).
  // Shape: { "modal": 5, "runloop": 4, ... }. Backends absent here meter
  // warm-seconds but accrue NO warm_cost / debit (rate 0).
  sandboxWarmRateMicrosPerSecondJson: z.string().default("{}"),
  sandboxWarmBillingMode: z.enum(["usage_only", "shadow", "credits"]).default("usage_only"),
  // Per-workspace warm cap (cumulative warm-seconds since the start of the UTC
  // month, summed over sandbox.warm_seconds). 0 = unbounded. A workspace over the
  // cap force-drains its VIEWER-ONLY boxes (guarded AND turn_holders=0 — a paying
  // turn is never killed); the reaper then stop()s at refcount 0.
  sandboxMaxWarmSecondsPerWorkspace: z.coerce.number().int().nonnegative().default(0),
  // Most sandboxes one workspace may keep warm with only a viewer attached (no
  // turn holder). Opening a desktop, terminal or file editor starts a box and a
  // heartbeating viewer keeps it running indefinitely; this bounds that free
  // compute per workspace. Boxes a turn holds never count. 0 = unbounded.
  sandboxMaxViewerOnlyBoxesPerWorkspace: z.coerce.number().int().nonnegative().default(3),
  // Organization-wide sandbox limits by subscription plan (see
  // parseSandboxPlanLimitsJson). Empty = DEFAULT_SANDBOX_PLAN_LIMITS (without
  // subscription plans, DEFAULT_SANDBOX_PLAN_LIMITS_WITHOUT_SUBSCRIPTION_PLANS);
  // "{}" = none.
  sandboxPlanLimitsJson: z.string().default(""),
  // Fleet-wide bounds on unpaid sandbox compute (see
  // parseSandboxFleetLimitsJson). Empty = DEFAULT_SANDBOX_FLEET_LIMITS.
  sandboxFleetLimitsJson: z.string().default(""),
  sandboxPreparationProfiles: z.string().default("none"),
  sandboxEnvAllowlist: z.string().default(""),
  // Comma-separated image references a workspace may select as its default
  // sandbox image. Empty keeps every workspace on the deployment image.
  sandboxImageAllowlist: z.string().default(""),
  objectStorageEndpoint: z.string().url().optional(),
  objectStorageInternalEndpoint: z.string().url().optional(),
  objectStorageSandboxEndpoint: z.string().url().optional(),
  objectStorageBackend: z.enum(OBJECT_STORAGE_BACKENDS).default("s3-compatible"),
  objectStorageBucket: z.string().min(1).default("opengeni-files"),
  objectStorageRegion: z.string().min(1).default("us-east-1"),
  objectStorageS3Provider: z.string().min(1).default("Minio"),
  objectStorageAccessKeyId: z.string().optional(),
  objectStorageSecretAccessKey: z.string().optional(),
  objectStorageForcePathStyle: EnvBoolean.default(true),
  objectStorageAzureConnectionString: z.string().optional(),
  objectStorageAzureAccountName: z.string().optional(),
  objectStorageAzureAccountKey: z.string().optional(),
  objectStorageAzureEndpoint: z.string().url().optional(),
  // How the Azure Blob backend signs in (OPENGENI_OBJECT_STORAGE_AZURE_AUTH).
  // `shared_key` uses the connection string or account key and signs URLs
  // with it. `deployment_identity` (AZURE_TENANT_ID and AZURE_CLIENT_ID with
  // AZURE_FEDERATED_TOKEN_FILE or AZURE_CLIENT_SECRET) and `managed_identity`
  // (the host's managed identity; AZURE_CLIENT_ID picks a user-assigned one)
  // sign in with a Microsoft Entra token and sign URLs as user delegation SAS,
  // so the storage account can turn Shared Key access off.
  objectStorageAzureAuth: z
    .enum(["shared_key", "deployment_identity", "managed_identity"])
    .default("shared_key"),
  objectStorageGcsProjectId: z.string().optional(),
  objectStorageGcsCredentialsJson: z.string().optional(),
  objectStorageGcsKeyFilename: z.string().optional(),
  objectStorageGcsApiEndpoint: z.string().url().optional(),
  documentParser: z.string().min(1).default("liteparse"),
  documentChunkSize: z.coerce.number().int().positive().default(1200),
  documentChunkOverlap: z.coerce.number().int().nonnegative().default(160),
  documentEmbeddingProvider: z.enum(["openai", "deterministic"]).default("openai"),
  documentEmbeddingModel: z.string().min(1).default("text-embedding-3-large"),
  documentEmbeddingDimensions: z.coerce.number().int().positive().default(3072),
  documentEmbeddingApiKey: z.string().optional(),
  documentEmbeddingBaseUrl: z.string().url().optional(),
  // How OpenAI-compatible document embeddings sign in. `deployment_identity`
  // is for an Azure OpenAI v1 resource (OPENGENI_DOCUMENT_EMBEDDING_BASE_URL
  // set to its /openai/v1 URL, the deployment name as the model): a Microsoft
  // Entra token for the deployment's own identity, the standard
  // AZURE_TENANT_ID and AZURE_CLIENT_ID with AZURE_FEDERATED_TOKEN_FILE or
  // AZURE_CLIENT_SECRET, instead of a static key.
  // OPENGENI_DOCUMENT_EMBEDDING_AUTH
  documentEmbeddingAuth: z.enum(["api_key", "deployment_identity"]).default("api_key"),
  documentEmbeddingBillingMode: z.enum(["usage_only", "shadow", "credits"]).default("usage_only"),
  // Knowledge vector indexing throughput (the control worker's indexKnowledge
  // pass, docs/knowledge.md). A pass claims a round of jobs, embeds one
  // request per job and repeats until nothing is due or its budget is spent.
  // Jobs claimed per round. Env: OPENGENI_KNOWLEDGE_INDEX_JOBS_PER_ROUND.
  knowledgeIndexJobsPerRound: knowledgeIndexSetting(
    "OPENGENI_KNOWLEDGE_INDEX_JOBS_PER_ROUND",
    1,
    MAX_KNOWLEDGE_INDEX_JOBS_PER_ROUND,
  ).default(DEFAULT_KNOWLEDGE_INDEX_JOBS_PER_ROUND),
  // Chunks sent in one embedding request and stored in one transaction.
  // Env: OPENGENI_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST.
  knowledgeIndexChunksPerRequest: knowledgeIndexSetting(
    "OPENGENI_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST",
    1,
    MAX_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST,
  ).default(DEFAULT_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST),
  // How long one pass keeps claiming new rounds. 0 runs one round per pass,
  // which is the cadence before this setting existed (the round still waits
  // for the chunk rate below). Env: OPENGENI_KNOWLEDGE_INDEX_PASS_BUDGET_MS.
  knowledgeIndexPassBudgetMs: knowledgeIndexSetting(
    "OPENGENI_KNOWLEDGE_INDEX_PASS_BUDGET_MS",
    0,
    MAX_KNOWLEDGE_INDEX_PASS_BUDGET_MS,
  ).default(DEFAULT_KNOWLEDGE_INDEX_PASS_BUDGET_MS),
  // The long-run cap on chunks Knowledge indexing sends to a remote embedder
  // per minute (any 60 seconds hold at most this plus one round). Each request
  // waits until the cap allows its own chunks, and a cap below the configured
  // round shrinks its requests. 0 removes the limit, leaving one request at a
  // time as the only bound.
  // Env: OPENGENI_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE.
  knowledgeIndexMaxChunksPerMinute: knowledgeIndexSetting(
    "OPENGENI_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE",
    0,
    MAX_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE,
  ).default(DEFAULT_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE),
  // Site SQL: optional per-Site Cloudflare storage (one SQLite Durable Object
  // per Site, docs/site-data.md). Off unless enabled here, the gateway's
  // internal origin is set and the published Sites gateway secret is
  // configured; the API signs its calls to the gateway with that secret.
  // Usage is recorded in the usage ledger only. Free-profile defaults are strict.
  sitesCloudflareStorageEnabled: EnvBoolean.default(false),
  // Live data and version hints for open Site pages (docs/site-data.md,
  // "Change events"). Turn on once the gateway has its SITE_LIVE binding; it
  // also needs the gateway's internal origin and secret.
  sitesLiveEnabled: EnvBoolean.default(false),
  // App server code (docs/app-server-code.md): run an app version's server
  // code in a Cloudflare Dynamic Worker the gateway loads (its LOADER
  // binding), or self-hosted on the app runtime's runner. Also needs the
  // gateway's internal origin and secret.
  sitesServerCodeEnabled: EnvBoolean.default(false),
  sitesGatewayInternalOrigin: z
    .string()
    .url()
    .refine((value) => {
      const url = new URL(value);
      if (url.pathname !== "/" || url.search || url.hash || url.username || url.password)
        return false;
      if (url.protocol === "https:") return true;
      // Plain HTTP on loopback, or on the self-hosted app runtime's
      // cluster-local Service name (docs/self-hosted-app-runtime.md).
      return (
        url.protocol === "http:" &&
        (["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
          isClusterLocalServiceHostname(url.hostname))
      );
    }, "must be an https origin (http only on loopback or a cluster-local <service>.<namespace>.svc name)")
    .optional(),
  // Site SQL storage per Site; defaults to the 5 GiB hard ceiling.
  sitesSqlFreeStorageBytes: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 1024 * 1024 * 1024),
  // Optional per-Site monthly row quotas; unset means none (the platform
  // meters rows per workspace instead; rate and per-call caps still apply).
  sitesSqlFreeRowsReadPerMonth: z.coerce.number().int().positive().optional(),
  sitesSqlFreeRowsWrittenPerMonth: z.coerce.number().int().positive().optional(),
  sitesSqlFreeCallsPerMinutePerViewer: z.coerce.number().int().positive().default(60),
  sitesSqlFreeCallsPerMinutePerSite: z.coerce.number().int().positive().default(600),
  sitesSqlMaxRowsPerCall: z.coerce.number().int().min(1).max(5_000).default(1_000),
  sitesSqlMaxResponseBytes: z.coerce
    .number()
    .int()
    .min(1024)
    .max(4 * 1024 * 1024)
    .default(1024 * 1024),
  sitesSqlTimeoutMs: z.coerce.number().int().min(1_000).max(60_000).default(15_000),
  // Site Data quotas and write rate limits. Usage is recorded in the
  // usage ledger only; shadow and paid modes are a later rollout step.
  siteDataRecordBytesPerSite: z.coerce
    .number()
    .int()
    .positive()
    .default(100 * 1024 * 1024),
  siteDataMaxRecordBytes: z.coerce
    .number()
    .int()
    .positive()
    .default(256 * 1024),
  siteDataMaxCollectionsPerSite: z.coerce.number().int().positive().default(50),
  siteDataFileBytesPerSite: z.coerce
    .number()
    .int()
    .positive()
    .default(1024 * 1024 * 1024),
  siteDataMaxFileBytes: z.coerce
    .number()
    .int()
    .positive()
    .default(10 * 1024 * 1024),
  siteDataWorkspaceBytes: z.coerce
    .number()
    .int()
    .positive()
    .default(1024 * 1024 * 1024),
  siteDataViewerWritesPerMinute: z.coerce.number().int().positive().default(120),
  siteDataSiteWritesPerMinute: z.coerce.number().int().positive().default(600),
  siteDataViewerReadsPerMinute: z.coerce.number().int().positive().default(600),
  siteDataManagerWritesPerMinute: z.coerce.number().int().positive().default(6_000),
  // Schema-validation time one Site may spend per minute.
  siteDataSiteValidationMsPerMinute: z.coerce.number().int().positive().default(5_000),
  // Schema-validation time all of a workspace's Sites may spend per minute.
  siteDataWorkspaceValidationMsPerMinute: z.coerce.number().int().positive().default(20_000),
  siteDataMaxRecordsPerCollection: z.coerce.number().int().positive().default(100_000),
  // Published Sites (docs/design/published-sites-2026-10-14.md). Publishing is
  // off unless sitesDomain names the Sites domain; the site-runtime API also
  // needs the gateway secret. Defaults are strict.
  sitesDomain: z.string().trim().min(3).max(200).optional(),
  sitesGatewaySecret: z.string().min(32).optional(),
  // Accepted during rotation only; remove once the gateway signs with the new secret.
  sitesGatewaySecretPrevious: z.string().min(32).optional(),
  sitesPublicEnabled: EnvBoolean.default(true),
  sitesPublicAgentsEnabled: EnvBoolean.default(true),
  // Login-only deployments (staging): public means any signed-in user; no guests.
  sitesLoginOnly: EnvBoolean.default(false),
  sitesForceNoindex: EnvBoolean.default(false),
  // Defaults to abuse@<sites domain>.
  sitesAbuseEmail: z.string().email().optional(),
  // Guests start embedded agents only after the gateway verified a bot challenge.
  sitesGuestAgentHumanCheck: EnvBoolean.default(false),
  // Rate brakes of every Site limit profile (all access modes).
  sitesFreeRequestsPerMinutePerVisitor: z.coerce.number().int().positive().default(120),
  sitesFreeGuestWritesPerMinute: z.coerce.number().int().nonnegative().default(30),
  // Deprecated (the former free profile): fallbacks for the public and guest
  // settings below when those are unset.
  sitesFreeConversationsPerVisitorPerDay: z.coerce.number().int().nonnegative().optional(),
  sitesFreeConversationsPerSitePerDay: z.coerce.number().int().nonnegative().optional(),
  sitesFreeTurnsPerConversation: z.coerce.number().int().nonnegative().optional(),
  sitesFreeAgentMicrosPerConversation: z.coerce.number().int().nonnegative().optional(),
  sitesFreeAgentMicrosPerVisitorPerDay: z.coerce.number().int().nonnegative().optional(),
  sitesFreeAgentMicrosPerSitePerMonth: z.coerce.number().int().nonnegative().optional(),
  // Standard model-spend limits (micro-USD) for people outside the workspace
  // (invited and public alike). Members are never limited by Site limits:
  // they use the workspace's normal session limits. Unset: the deprecated
  // free setting, else $10 per Site per month and no per-person limit.
  sitesAgentMicrosPerSitePerMonth: z.coerce.number().int().nonnegative().optional(),
  sitesAgentMicrosPerPersonPerDay: z.coerce.number().int().nonnegative().optional(),
  // Internal guards for anonymous public visitors (not shown to Site owners). Unset:
  // the deprecated free setting, else 20, 500, 50 and $1.
  sitesGuestConversationsPerVisitorPerDay: z.coerce.number().int().nonnegative().optional(),
  sitesGuestConversationsPerSitePerDay: z.coerce.number().int().nonnegative().optional(),
  sitesGuestTurnsPerConversation: z.coerce.number().int().nonnegative().optional(),
  sitesGuestAgentMicrosPerConversation: z.coerce.number().int().nonnegative().optional(),
  // What each agent turn of someone outside the workspace holds against the
  // Site's spend limits while it runs (micro-USD; actual spend replaces it
  // when settled), capped by the conversation's own cap and what is left.
  sitesAgentReservationMicrosPerTurn: z.coerce.number().int().min(1_000).default(250_000),
  // The credits profile multiplies the standard spend caps and guest guards.
  sitesCreditsLimitMultiplier: z.coerce.number().int().min(1).max(1_000).default(10),
  // Site platform usage (gateway requests, Site SQL rows and storage, Site
  // Data storage), metered apart from model spend. usage_only records it;
  // shadow computes the charge without charging; credits charges usage above
  // the per-workspace monthly allowance.
  sitesPlatformBillingMode: z.enum(["usage_only", "shadow", "credits"]).default("usage_only"),
  // Credits mode: false refuses usage past the allowance instead of charging it.
  sitesPlatformOverageEnabled: EnvBoolean.default(true),
  sitesPlatformAllowanceRequests: z.coerce.number().int().nonnegative().default(1_000_000),
  sitesPlatformAllowanceSqlRowsRead: z.coerce.number().int().nonnegative().default(10_000_000),
  sitesPlatformAllowanceSqlRowsWritten: z.coerce.number().int().nonnegative().default(100_000),
  sitesPlatformAllowanceStorageBytes: z.coerce.number().int().nonnegative().default(1_000_000_000),
  // Unit prices in micro-USD: twice the Cloudflare list price (Workers
  // requests, Durable Object SQLite rows and storage), covering host lookups,
  // Durable Object requests and duration, and API work.
  sitesPlatformPriceMicrosPerMillionRequests: z.coerce
    .number()
    .int()
    .nonnegative()
    .default(600_000),
  sitesPlatformPriceMicrosPerMillionSqlRowsRead: z.coerce
    .number()
    .int()
    .nonnegative()
    .default(2_000),
  sitesPlatformPriceMicrosPerMillionSqlRowsWritten: z.coerce
    .number()
    .int()
    .nonnegative()
    .default(2_000_000),
  sitesPlatformPriceMicrosPerGbMonth: z.coerce.number().int().nonnegative().default(400_000),
  // The Opengeni-wide monthly brake: estimated USD cost of all workspaces'
  // platform usage at the prices above. 0 turns the brake off.
  sitesPlatformMonthlyLimitUsd: z.coerce.number().nonnegative().max(100_000_000).default(1_000),
  sitesPlatformAlertPercent: z.coerce.number().int().min(1).max(100).default(80),
  sitesReportsPerMinutePerVisitor: z.coerce.number().int().positive().default(5),
  sitesViewerSessionIdleSeconds: z.coerce
    .number()
    .int()
    .min(60)
    .default(12 * 60 * 60),
  sitesViewerSessionAbsoluteSeconds: z.coerce
    .number()
    .int()
    .min(60)
    .max(30 * 24 * 60 * 60)
    .default(7 * 24 * 60 * 60),
  // A released hostname stays held for its workspace at least this long.
  sitesHostnameHoldDays: z.coerce.number().int().min(30).default(30),
  // Optional Cloudflare edge sync: KV host map and cache purge. All unset: no-op.
  sitesCloudflareApiToken: z.string().min(1).optional(),
  sitesCloudflareAccountId: z.string().min(1).optional(),
  sitesCloudflareKvNamespaceId: z.string().min(1).optional(),
  sitesCloudflareZoneId: z.string().min(1).optional(),
  // KV expiry of host-map entries; bounds staleness if a sync write is missed.
  sitesHostMapTtlSeconds: z.coerce.number().int().min(60).max(86_400).default(300),
  // Google Web Risk scanning of URLs in Site HTML on publish; off without a key.
  sitesWebRiskApiKey: z.string().min(1).optional(),
  // Explicit commercial cutover. Existing queued revisions remain unpriced;
  // only jobs created at or after this instant may enter the paid rail.
  documentEmbeddingCreditsActivatedAt: z.iso.datetime().optional(),
  // Customer tariff for the exact UTF-8 bytes sent to the embedder. Zero leaves
  // the paid mode unavailable; no commercial rate is selected by this PR.
  documentEmbeddingRateMicrosPerMillionBytes: z.coerce.number().int().nonnegative().default(0),
  documentCurationProvider: z.enum(["openai", "heuristic", "none"]).default("openai"),
  documentCurationModel: z.string().min(1).default("gpt-4o-mini"),
  documentCurationApiKey: z.string().optional(),
  documentCurationBaseUrl: z.string().url().optional(),
  gitAuthorName: z.string().optional(),
  gitAuthorEmail: z.string().optional(),
  gitCommitterName: z.string().optional(),
  gitCommitterEmail: z.string().optional(),
  githubAppManifestBaseUrl: z.string().optional(),
  // Lets an organization admin create this deployment's GitHub App from the
  // app (GitHub's manifest flow) in managed mode while none is configured.
  // Self-hosted installs set it; the hosted service configures its App.
  githubAppManifestSetupEnabled: EnvBoolean.default(false),
  githubAppManifestStateSecret: z.string().optional(),
  /** The browser-state secret being retired: still accepted when reading a
   * signed state, never used to sign. Unset outside a rotation. */
  githubAppManifestStateSecretPrevious: z.string().optional(),
  githubAppId: z.string().optional(),
  githubClientId: z.string().optional(),
  githubClientSecret: z.string().optional(),
  /** Default-off rollout for the in-process GitHub repository API tool surface. */
  githubRestMcpEnabled: EnvBoolean.default(false),
  githubPersonalOauthEnabled: EnvBoolean.default(false),
  /**
   * Lets people choose "All my repositories" for Your GitHub. Default off
   * until every API and worker runs a release that reads that delegation
   * shape; turning it on is a rollout step, not a permission.
   */
  githubPersonalAllRepositoriesEnabled: EnvBoolean.default(false),
  githubPersonalOauthClientId: z.string().optional(),
  githubPersonalOauthClientSecret: z.string().optional(),
  /**
   * The scopes every Your GitHub connect asks for, space- or comma-separated:
   * `repo`, plus `workflow` so pushes as the person may change
   * `.github/workflows`. Only those two are allowed (`personalGitHubOAuthScopes`).
   */
  githubPersonalOauthScopes: z.string().default("repo workflow"),
  githubAppSlug: z.string().optional(),
  githubWebhookSecret: z.string().optional(),
  githubAppPrivateKey: z.string().optional(),
  /**
   * Optional token for Skill source reads against GitHub (preview and install).
   * Without it those reads are unauthenticated, and GitHub budgets unauthenticated
   * callers per IP — one shared 60-requests/hour pool for the whole deployment.
   * Use a fine-grained token with public-repository read access only; reads with
   * it are still refused for any repository that isn't public.
   */
  skillImportGithubToken: z.string().min(1).optional(),
  // Whether people and agents may search and import public Skills: the
  // skills.sh search, and Skill preview, install and repository sync, which
  // read skills.sh and api.github.com. Off, the API and worker never contact
  // either host and those requests are refused; Skills uploaded directly and
  // the built-in library are unaffected.
  publicSkillSourcesEnabled: EnvBoolean.default(true),
  // Whether the API may fetch images from hosts outside the deployment for the
  // console: the image proxy (pictures a chat links to, logos, site icons),
  // the icon of a link in the sidebar, and the icon a custom MCP server
  // advertises. Off, the API never makes those requests and the console shows
  // its own fallback; the browser still loads images only from the origins
  // its Content-Security-Policy lists.
  remoteImageFetchEnabled: EnvBoolean.default(true),
  signupChallengeEnabled: EnvBoolean.default(false),
  /**
   * Email sign-in also requires the signup challenge (credential stuffing).
   * Takes effect only while `signupChallengeEnabled` is on.
   */
  signInChallengeEnabled: EnvBoolean.default(false),
  signupChallengeSiteKey: z.string().optional(),
  signupChallengeSecretKey: z.string().optional(),
  signupChallengeHostnames: z.string().default(""),
  /**
   * Heedeo signup scoring (docs/signup-abuse-protection.md, "Heedeo shadow
   * scoring"). Active only when the operator mode (heedeoSignupMode) is not
   * off and both keys are set. The secret key stays on the server.
   */
  heedeoPublishableKey: z.string().trim().min(1).optional().catch(undefined),
  heedeoSecretKey: z.string().trim().min(1).optional().catch(undefined),
  heedeoApiUrl: z.string().url().default("https://app.heedeo.com").catch("https://app.heedeo.com"),
  heedeoScriptUrl: z
    .string()
    .url()
    .default("https://heedeo.dev/i.js")
    .catch("https://heedeo.dev/i.js"),
  /** Total budget for one signup evaluation, retry included; out-of-range values are clamped. */
  heedeoTimeoutMs: z.coerce
    .number()
    .catch(1_500)
    .transform((value) =>
      Number.isFinite(value) ? Math.min(5_000, Math.max(100, Math.round(value))) : 1_500,
    )
    .default(1_500),
  /**
   * More disposable-inbox mail domains or MX hosts (comma separated) for
   * signup checks, added to the built-in list. A domain matches itself and
   * its subdomains.
   */
  signupDisposableMailDomains: z.string().default(""),
  /**
   * Bound for the owner's mail domain MX lookup at organization setup, in
   * milliseconds; 0 turns the lookup off. A slow or failed lookup checks the
   * domain alone.
   */
  signupMailMxLookupTimeoutMs: z.coerce.number().int().nonnegative().max(10_000).default(1_500),
  betterAuthSecret: z.string().optional(),
  /** The Better Auth secret being retired: still verifies session cookies and
   * decrypts stored sign-in tokens, never signs or encrypts. Unset outside a
   * rotation. */
  betterAuthSecretPrevious: z.string().optional(),
  /** Keep Better Auth on versioned secrets. Set from the first Better Auth
   * rotation on and never unset: stored sign-in tokens written since then
   * carry a secret version that the single-secret configuration can't read. */
  betterAuthSecretVersioned: EnvBoolean.default(false),
  betterAuthAllowedHosts: z.string().default(""),
  betterAuthCookieDomain: z.string().optional(),
  /** Better Auth cookie name prefix; unset keeps Better Auth's default ("better-auth"). */
  betterAuthCookiePrefix: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u, "letters, digits, - and _ only")
    .optional(),
  betterAuthTrustedOrigins: z.string().default(""),
  managedAuthGoogleClientId: z.string().optional(),
  managedAuthGoogleClientSecret: z.string().optional(),
  managedAuthGithubClientId: z.string().optional(),
  managedAuthGithubClientSecret: z.string().optional(),
  managedAuthAppleClientId: z.string().optional(),
  managedAuthAppleTeamId: z.string().optional(),
  managedAuthAppleKeyId: z.string().optional(),
  managedAuthApplePrivateKey: z.string().optional(),
  managedAuthAppleAppBundleIdentifier: z.string().optional(),
  managedAuthMicrosoftClientId: z.string().optional(),
  managedAuthMicrosoftPrivateKey: z.string().optional(),
  managedAuthMicrosoftCertificateThumbprint: z.string().optional(),
  managedAuthMicrosoftClientSecret: z.string().optional(),
  // Microsoft sign-in through a single-tenant app registration: the Entra
  // tenant ID it is registered in. Unset signs in through `common`
  // (multi-tenant app with personal accounts).
  managedAuthMicrosoftTenantId: z
    .string()
    .trim()
    .toLowerCase()
    .regex(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
      "OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID must be the Entra tenant ID (a GUID, shown as Directory (tenant) ID on the app registration)",
    )
    .optional(),
  // Offer Entra ID single sign-on to every organization instead of only
  // those on the operator-only `enterprise` plan (self-hosted installs).
  entraSsoForAllOrganizations: EnvBoolean.default(false),
  // Rolling browser login-slot compatibility. Repository/deployment default is
  // deliberately legacy; changing to broker is an operator-authorized rollout.
  allowedUserEmails: z
    .array(z.email().transform((email) => email.toLowerCase()))
    .min(1)
    .optional(),
  // Addresses at these domains may also sign up, once the address is proven:
  // a verified email, or Microsoft vouching for it. An exact match, so
  // `example.com` does not admit `team.example.com`.
  allowedUserEmailDomains: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .regex(
          /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u,
          "OPENGENI_ALLOWED_USER_EMAIL_DOMAINS lists domains such as example.com, separated by commas (no @ and no wildcards)",
        ),
    )
    .min(1)
    .optional(),
  // Single-organization self-hosted deployments (docs/deployment.md, "One
  // organization for everyone who signs in"): every person who signs in with a
  // verified email (in the listed domains, when set) joins this organization
  // as a member instead of creating their own. Unset keeps ordinary
  // organization onboarding.
  defaultOrganizationId: z
    .string()
    .trim()
    .toLowerCase()
    .regex(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
      "OPENGENI_DEFAULT_ORGANIZATION_ID must be an organization id (a UUID)",
    )
    .optional(),
  defaultOrganizationEmailDomains: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .regex(
          /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u,
          "OPENGENI_DEFAULT_ORGANIZATION_EMAIL_DOMAINS entries must be email domains such as example.com",
        ),
    )
    .min(1)
    .optional(),
  // New accounts may be created only with Microsoft sign-in (the first
  // account, made with the setup code, excepted). Existing accounts keep
  // signing in as before. Needs Microsoft sign-in configured.
  managedAuthSignUpMicrosoftOnly: EnvBoolean.default(false),
  // While no account exists yet, email sign-up needs this code, so nobody who
  // learns an allowed address and the URL can create that account first. The
  // Helm self-host profile generates it. Unset asks for no code.
  firstAccountSetupCode: z
    .string()
    .trim()
    .min(16, "OPENGENI_FIRST_ACCOUNT_SETUP_CODE must be at least 16 characters")
    .optional(),
  managedAuthSessionSetMode: z.enum(["legacy", "dual", "broker"]).default("legacy"),
  // Owners and admins confirm admin changes in a browser session confirmed
  // with a passkey (CASA 3.3.1). Off by default; production sets required.
  // Applies only where passkey sign-in is offered.
  adminPasskeyStepUp: z.enum(["off", "required"]).default("off"),
  aiProcessingConsentProviders: z.array(z.string().trim().min(1)).default([]),
  aiProcessingConsentPrivacyUrl: z.url({ protocol: /^https$/u }).optional(),
  // URL schemes the native app may receive its sign-in code on
  // (`<scheme>://auth/callback`). A host shipping its own build of the app
  // adds its scheme here.
  nativeAppSchemes: z
    .array(z.string().regex(/^[a-z][a-z0-9+.-]{1,63}$/u))
    .min(1)
    .default(["opengeni"]),
  // Bundle identifiers / package names of native app builds allowed to
  // register for push, and the provider credentials that push to them. Push
  // stays off for a platform until its credentials are set.
  nativeAppIds: z
    .array(z.string().regex(/^[A-Za-z0-9._-]{1,255}$/u))
    .min(1)
    .default(["ai.opengeni.app"]),
  apnsKeyId: z
    .string()
    .regex(/^[A-Z0-9]{10}$/u)
    .optional(),
  apnsTeamId: z
    .string()
    .regex(/^[A-Z0-9]{10}$/u)
    .optional(),
  // The APNs auth key (.p8 PEM). Literal "\n" sequences are accepted.
  apnsPrivateKey: z.string().min(1).optional(),
  // A Firebase service account JSON with the Cloud Messaging API role.
  fcmServiceAccountJson: z.string().min(1).optional(),
  // Deployment ceiling for new managed accounts. When false, managed auth
  // refuses every new Better Auth account (email/password sign-up and implicit
  // Google/GitHub sign-up) while existing sign-in, sessions, password reset,
  // email verification, and invitation-bound account setup keep working. Read
  // at startup; the 0585 runtime switch pauses sign-ups without a restart.
  managedAuthNewSignupsEnabled: EnvBoolean.default(true),
  // Lets a person create a managed account with only a passkey: no email
  // address and no password. Off by default, because such an account has no
  // email to verify, invite, notify or recover through; the deployment's
  // sign-up switches, signup challenge and email allowlist still apply (an
  // allowlist refuses passkey-only accounts). Passkey sign-in, and adding a
  // passkey to an existing account, need no setting.
  managedAuthPasskeySignUpEnabled: EnvBoolean.default(false),
  // Unset retains environment-based verification (required outside local).
  managedAuthRequireEmailVerification: EnvBoolean.optional(),
  // Refuse new passwords found in the Have I Been Pwned breached-password
  // corpus (k-anonymity lookup; only a 5-character SHA-1 prefix leaves the
  // API). Unset checks outside local and test. An unreachable lookup never
  // blocks sign-up or a password change.
  managedAuthBreachedPasswordCheck: EnvBoolean.optional(),
  // Query transport is an explicit second-stage rollout. A pre-compatibility
  // web image understands only fragment bearers, so API replicas must keep
  // generating fragment links until the compatible web fleet has converged.
  organizationUserSetupEmailTokenTransport: z.enum(["fragment", "query"]).default("fragment"),
  // Query-bearing setup links may appear in controller/edge error logs even
  // when access logs and request tracing are disabled. This explicit operator
  // confirmation keeps query transport fail closed until that separate sink is
  // proven sanitized.
  organizationUserSetupQueryEdgeSanitizationConfirmed: EnvBoolean.default(false),
  // Managed mode sends sign-up verification, organization user setup and sign-in
  // method notices by email. "disabled" is an explicit operator choice for
  // deployments that provision accounts another way: nothing is ever sent, and
  // those deliveries settle as failed with errorClass "delivery_disabled".
  // "ses" sends through Amazon SES with the AWS SDK default credential chain
  // (instance role, IRSA, Pod Identity), so no email key is stored.
  // "smtp" sends the same emails through the operator's own SMTP relay (the
  // OPENGENI_SMTP_* settings below) instead of Resend, so no message leaves for
  // a third-party email service.
  managedEmailDelivery: z.enum(["resend", "ses", "smtp", "disabled"]).default("resend"),
  resendApiKey: z.string().optional(),
  // Amazon SES region for managed email ("ses" delivery only).
  sesRegion: z
    .string()
    .regex(/^[a-z]{2}(-[a-z]+)+-\d+$/u, "must be an AWS region such as eu-west-1")
    .optional(),
  // SES endpoint override, such as a VPC interface endpoint URL.
  sesEndpointUrl: z
    .string()
    .url()
    .refine((value) => value.startsWith("https://"), "must be an https:// URL")
    .optional(),
  // Optional SES configuration set applied to every managed email.
  sesConfigurationSet: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/u, "must be an SES configuration set name")
    .optional(),
  emailFrom: z.string().default(DEFAULT_MANAGED_EMAIL_FROM),
  // SMTP relay for OPENGENI_MANAGED_EMAIL_DELIVERY=smtp. Every OPENGENI_SMTP_*
  // value is rejected at boot unless that mode is selected, so a relay that was
  // configured but not selected can never silently fall back to Resend.
  smtpHost: z.string().optional(),
  // Default by TLS mode: 465 (implicit), 587 (starttls), 25 (none).
  smtpPort: z.coerce
    .number({ message: "OPENGENI_SMTP_PORT must be a TCP port (1-65535)" })
    .int("OPENGENI_SMTP_PORT must be a TCP port (1-65535)")
    .min(1, "OPENGENI_SMTP_PORT must be a TCP port (1-65535)")
    .max(65_535, "OPENGENI_SMTP_PORT must be a TCP port (1-65535)")
    .optional(),
  // implicit: TLS from the first byte. starttls: the session must upgrade with
  // STARTTLS before anything else is sent, and a server that does not offer it
  // is refused. none: never encrypted; needs OPENGENI_SMTP_ALLOW_PLAINTEXT=true
  // and cannot carry a password.
  smtpTlsMode: z
    .enum(["implicit", "starttls", "none"], {
      message: "OPENGENI_SMTP_TLS_MODE must be implicit, starttls or none",
    })
    .optional(),
  smtpAllowPlaintext: EnvBoolean.default(false),
  // The relay's certificate is verified against the process trust store.
  // false accepts any certificate and is logged as a warning at startup.
  smtpTlsVerify: EnvBoolean.default(true),
  // Base64 of a PEM CA certificate (or bundle) the relay's certificate chains
  // to, for a relay behind a private CA. When set it is the only CA trusted
  // for the SMTP connection (the system roots are not), and it applies to that
  // connection only.
  smtpTlsCaCertificateBase64: z.string().optional(),
  smtpUsername: z.string().optional(),
  smtpPassword: z.string().optional(),
  // Connecting covers DNS, TCP, the greeting and the TLS upgrade; the socket
  // timeout is the longest silence tolerated afterwards; the send timeout
  // bounds one whole delivery and stays below the two-minute invitation
  // delivery claim, so a send can never outlive the claim that settles it.
  smtpConnectTimeoutMs: z.coerce
    .number({
      message: "OPENGENI_SMTP_CONNECT_TIMEOUT_MS must be 1000-60000 (ms)",
    })
    .int("OPENGENI_SMTP_CONNECT_TIMEOUT_MS must be 1000-60000 (ms)")
    .min(1_000, "OPENGENI_SMTP_CONNECT_TIMEOUT_MS must be 1000-60000 (ms)")
    .max(60_000, "OPENGENI_SMTP_CONNECT_TIMEOUT_MS must be 1000-60000 (ms)")
    .default(10_000),
  smtpSocketTimeoutMs: z.coerce
    .number({
      message: "OPENGENI_SMTP_SOCKET_TIMEOUT_MS must be 1000-60000 (ms)",
    })
    .int("OPENGENI_SMTP_SOCKET_TIMEOUT_MS must be 1000-60000 (ms)")
    .min(1_000, "OPENGENI_SMTP_SOCKET_TIMEOUT_MS must be 1000-60000 (ms)")
    .max(60_000, "OPENGENI_SMTP_SOCKET_TIMEOUT_MS must be 1000-60000 (ms)")
    .default(30_000),
  smtpSendTimeoutMs: z.coerce
    .number({
      message: "OPENGENI_SMTP_SEND_TIMEOUT_MS must be 5000-90000 (ms)",
    })
    .int("OPENGENI_SMTP_SEND_TIMEOUT_MS must be 5000-90000 (ms)")
    .min(5_000, "OPENGENI_SMTP_SEND_TIMEOUT_MS must be 5000-90000 (ms)")
    .max(90_000, "OPENGENI_SMTP_SEND_TIMEOUT_MS must be 5000-90000 (ms)")
    .default(60_000),
  stripeSecretKey: z.string().optional(),
  stripeAccountDeletionOtherModeSecretKey: z.string().optional(),
  billingAutoTopUpEnabled: EnvBoolean.default(false),
  stripePublishableKey: z.string().optional(),
  stripeWebhookSecret: z.string().optional(),
  stripeCreditsProductId: z.string().optional(),
  // Enables subscription service paths only; top-up billing remains independent.
  subscriptionPlansEnabled: EnvBoolean.default(false),
  // Internal accounts billed on the terms from before the app/API split
  // (docs/billing-origin.md#internal-accounts-cloudgeni-and-our-team): any
  // credit pays any use, no own-key platform fee, no newly metered tool
  // charges. Defaults to DEFAULT_BILLING_LEGACY_ACCOUNT_IDS (CloudGeni's host
  // account and our own team's organizations); "none" lists no account.
  // Organizations with Console agents (organization agents, docs/agents.md
  // "Console agents") turned on: comma-separated account ids, or `*` for every
  // organization. Empty (the default) turns them off everywhere.
  orgAgentsAccountIds: z.preprocess(
    (value) =>
      typeof value === "string"
        ? value
            .split(",")
            .map((id) => id.trim().toLowerCase())
            .filter(Boolean)
        : value,
    z.array(z.union([z.literal("*"), z.string().uuid()])).default([]),
  ),
  billingLegacyAccountIds: z.preprocess(
    (value) =>
      typeof value === "string"
        ? value.trim().toLowerCase() === "none"
          ? []
          : value
              .split(",")
              .map((id) => id.trim().toLowerCase())
              .filter(Boolean)
        : value,
    z.array(z.string().uuid()).default([...DEFAULT_BILLING_LEGACY_ACCOUNT_IDS]),
  ),
  /**
   * Platform fee on bring-your-own-key use (own API keys; connected
   * subscriptions pay no fee and need a paid plan of at least $20/month
   * instead), in basis points of each call's list-price equivalent.
   * Charged only while credit billing is active, and payable only from paid
   * credit. 0 turns the fee off.
   */
  byokPlatformFeeBps: z.coerce.number().int().min(0).max(10_000).default(500),
  /**
   * Operator opt-in for API-origin work (organization access keys, embedded
   * products) to use the organization's own connected subscriptions (Claude,
   * Codex, SuperGrok). Off by default: connected subscriptions are only for
   * app work. A self-hosted operator that owns the subscriptions it connects
   * may turn it on; they are responsible for their provider's terms. Paid-plan
   * requirements still apply where credit billing is active.
   */
  apiConnectedSubscriptionsEnabled: EnvBoolean.default(false),
  // On turns whose model Opengeni pays for while credit billing is active,
  // paid tools the model provider hosts cost credit: Opengeni's billed web
  // tools replace hosted search (or reported hosted searches are charged) and
  // the priced Gateway image tool replaces OpenAI hosted image generation on
  // the deployment key. False restores free hosted search and images.
  paidHostedToolsCreditBilling: EnvBoolean.default(true),
  mcpServers: z
    .array(
      z.object({
        id: z.string().min(1).regex(registryId),
        name: z.string().min(1).optional(),
        url: z.string().url(),
        allowedTools: z.array(z.string().min(1)).optional(),
        timeoutMs: z.number().int().positive().optional(),
        /**
         * Bound for session setup requests only (initialize and tools/list),
         * when it should be longer than the client's default. Tool calls keep
         * `timeoutMs` (or the client default) unchanged.
         */
        setupTimeoutMs: z.number().int().positive().optional(),
        cacheToolsList: z.boolean().default(false),
        /** Runtime approval policy, overlaid from an attempt-frozen session snapshot. */
        requireApproval: SessionMcpApprovalPolicy.optional(),
        /**
         * Extra request headers sent to this MCP server (credential injection
         * for workspace-enabled capability MCPs). Populated at runtime from
         * encrypted capability-installation credentials; do not put secrets in
         * OPENGENI_MCP_SERVERS.
         */
        headers: z.record(z.string(), z.string()).optional(),
        connectionRef: McpServerConnectionRefSchema.optional(),
        operationRecovery: McpOperationRecoverySchema.optional(),
        /**
         * Set where a server the customer attached (a session's API
         * `mcpServers`, a workspace, organization or plugin connector) enters
         * the run's settings. Attribution only: its metrics and failed turns
         * count as the customer's, not Opengeni's, unless it is reached
         * through our connection broker (`connectionRef`), which stays ours.
         * Never an access decision; absent means a server Opengeni runs.
         */
        origin: z.literal("customer").optional(),
      }),
    )
    .default([]),
});

export type Settings = z.infer<typeof SettingsSchema>;

// Independently supervised artifact services are not API/agent runtimes. Parse
// only their actual capabilities, using the same field schemas as getSettings.
const ArtifactServiceSettingsSchema = SettingsSchema.pick({
  serviceName: true,
  environment: true,
  deploymentRevision: true,
  dbSchema: true,
  rlsStrategy: true,
  databasePreparedStatements: true,
  databasePoolIdleTimeoutSeconds: true,
  databasePoolMaxLifetimeSeconds: true,
  observabilityStructuredLogs: true,
  observabilityMetricsEnabled: true,
  observabilityOtlpEndpoint: true,
  observabilityOtlpHeaders: true,
});
const ArtifactOutboxSettingsSchema = ArtifactServiceSettingsSchema.extend({
  natsUrl: SettingsSchema.shape.natsUrl,
  selfhostedNatsControlUser: SettingsSchema.shape.selfhostedNatsControlUser,
  selfhostedNatsControlPassword: SettingsSchema.shape.selfhostedNatsControlPassword,
  natsArtifactOutboxUser: z.string().optional(),
  natsArtifactOutboxPassword: z.string().optional(),
});
const ObjectStorageSettingsSchema = SettingsSchema.pick({
  objectStorageBackend: true,
  objectStorageEndpoint: true,
  objectStorageInternalEndpoint: true,
  objectStorageSandboxEndpoint: true,
  objectStorageBucket: true,
  objectStorageRegion: true,
  objectStorageAccessKeyId: true,
  objectStorageSecretAccessKey: true,
  objectStorageForcePathStyle: true,
  objectStorageAzureConnectionString: true,
  objectStorageAzureAccountName: true,
  objectStorageAzureAccountKey: true,
  objectStorageAzureEndpoint: true,
  objectStorageAzureAuth: true,
  azureTenantId: true,
  azureClientId: true,
  azureFederatedTokenFile: true,
  azureClientSecret: true,
  azureAuthorityHost: true,
  objectStorageGcsProjectId: true,
  objectStorageGcsCredentialsJson: true,
  objectStorageGcsKeyFilename: true,
  objectStorageGcsApiEndpoint: true,
});
const ArtifactMaterializerSettingsSchema = ArtifactServiceSettingsSchema.extend(
  ObjectStorageSettingsSchema.shape,
);
export type ArtifactOutboxSettings = z.infer<typeof ArtifactOutboxSettingsSchema>;
export type ObjectStorageSettings = z.infer<typeof ObjectStorageSettingsSchema>;
export type ArtifactMaterializerSettings = z.infer<typeof ArtifactMaterializerSettingsSchema>;

function artifactServiceEnvironment(source: NodeJS.ProcessEnv) {
  const optional = (name: string) => optionalEnvironmentValue(name, source);
  return {
    serviceName: optional("OPENGENI_SERVICE_NAME"),
    environment: optional("OPENGENI_ENVIRONMENT"),
    deploymentRevision:
      optional("OPENGENI_DEPLOYMENT_REVISION") ??
      optional("SOURCE_VERSION") ??
      optional("GITHUB_SHA"),
    dbSchema: optional("OPENGENI_DB_SCHEMA"),
    rlsStrategy: optional("OPENGENI_RLS_STRATEGY"),
    databasePreparedStatements: optional("OPENGENI_DATABASE_PREPARED_STATEMENTS"),
    databasePoolIdleTimeoutSeconds: optional("OPENGENI_DATABASE_POOL_IDLE_TIMEOUT_SECONDS"),
    databasePoolMaxLifetimeSeconds: optional("OPENGENI_DATABASE_POOL_MAX_LIFETIME_SECONDS"),
    observabilityStructuredLogs: optional("OPENGENI_OBSERVABILITY_STRUCTURED_LOGS"),
    observabilityMetricsEnabled: optional("OPENGENI_OBSERVABILITY_METRICS_ENABLED"),
    observabilityOtlpEndpoint:
      optional("OPENGENI_OTEL_EXPORTER_OTLP_ENDPOINT") ?? optional("OTEL_EXPORTER_OTLP_ENDPOINT"),
    observabilityOtlpHeaders:
      optional("OPENGENI_OTEL_EXPORTER_OTLP_HEADERS") ?? optional("OTEL_EXPORTER_OTLP_HEADERS"),
  };
}

export function getArtifactOutboxSettings(
  source: NodeJS.ProcessEnv = process.env,
): ArtifactOutboxSettings {
  const settings = ArtifactOutboxSettingsSchema.parse({
    ...artifactServiceEnvironment(source),
    natsUrl: optionalEnvironmentValue("OPENGENI_NATS_URL", source),
    selfhostedNatsControlUser: optionalEnvironmentValue(
      "OPENGENI_SELFHOSTED_NATS_CONTROL_USER",
      source,
    ),
    selfhostedNatsControlPassword: optionalEnvironmentValue(
      "OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD",
      source,
    ),
    natsArtifactOutboxUser: optionalEnvironmentValue("OPENGENI_NATS_ARTIFACT_OUTBOX_USER", source),
    natsArtifactOutboxPassword: optionalEnvironmentValue(
      "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD",
      source,
    ),
  });
  dbSearchPath(settings);
  if (
    Boolean(settings.selfhostedNatsControlUser) !== Boolean(settings.selfhostedNatsControlPassword)
  ) {
    throw new Error("Artifact outbox NATS control user and password must be configured together");
  }
  if (Boolean(settings.natsArtifactOutboxUser) !== Boolean(settings.natsArtifactOutboxPassword)) {
    throw new Error(
      "OPENGENI_NATS_ARTIFACT_OUTBOX_USER and OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD must be configured together",
    );
  }
  return settings;
}

export function getArtifactMaterializerSettings(
  source: NodeJS.ProcessEnv = process.env,
): ArtifactMaterializerSettings {
  const optional = (name: string) => optionalEnvironmentValue(name, source);
  const settings = ArtifactMaterializerSettingsSchema.parse({
    ...artifactServiceEnvironment(source),
    objectStorageEndpoint: optional("OPENGENI_OBJECT_STORAGE_ENDPOINT"),
    objectStorageInternalEndpoint: optional("OPENGENI_OBJECT_STORAGE_INTERNAL_ENDPOINT"),
    objectStorageSandboxEndpoint: optional("OPENGENI_OBJECT_STORAGE_SANDBOX_ENDPOINT"),
    objectStorageBackend: optional("OPENGENI_OBJECT_STORAGE_BACKEND"),
    objectStorageBucket: optional("OPENGENI_OBJECT_STORAGE_BUCKET"),
    objectStorageRegion: optional("OPENGENI_OBJECT_STORAGE_REGION"),
    objectStorageAccessKeyId: optional("OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID"),
    objectStorageSecretAccessKey: optional("OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY"),
    objectStorageForcePathStyle: optional("OPENGENI_OBJECT_STORAGE_FORCE_PATH_STYLE"),
    objectStorageAzureConnectionString: optional("OPENGENI_OBJECT_STORAGE_AZURE_CONNECTION_STRING"),
    objectStorageAzureAccountName: optional("OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME"),
    objectStorageAzureAccountKey: optional("OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_KEY"),
    objectStorageAzureEndpoint: optional("OPENGENI_OBJECT_STORAGE_AZURE_ENDPOINT"),
    objectStorageAzureAuth: optional("OPENGENI_OBJECT_STORAGE_AZURE_AUTH"),
    azureTenantId: optional("AZURE_TENANT_ID"),
    azureClientId: optional("AZURE_CLIENT_ID"),
    azureFederatedTokenFile: optional("AZURE_FEDERATED_TOKEN_FILE"),
    azureClientSecret: optional("AZURE_CLIENT_SECRET"),
    azureAuthorityHost: optional("AZURE_AUTHORITY_HOST"),
    objectStorageGcsProjectId: optional("OPENGENI_OBJECT_STORAGE_GCS_PROJECT_ID"),
    objectStorageGcsCredentialsJson: optional("OPENGENI_OBJECT_STORAGE_GCS_CREDENTIALS_JSON"),
    objectStorageGcsKeyFilename: optional("OPENGENI_OBJECT_STORAGE_GCS_KEY_FILENAME"),
    objectStorageGcsApiEndpoint: optional("OPENGENI_OBJECT_STORAGE_GCS_API_ENDPOINT"),
  });
  dbSearchPath(settings);
  validateObjectStorageSettings(settings);
  return settings;
}

export type McpServerConfig = Settings["mcpServers"][number];

/** Return only a credential-free HTTP(S) origin. Reject path, user-info, query,
 * and fragment input instead of reflecting it into callbacks or evidence. */
export function canonicalPublicOrigin(publicBaseUrl: string | undefined): string | null {
  if (!publicBaseUrl) return null;
  let parsed: URL;
  try {
    parsed = new URL(publicBaseUrl);
  } catch {
    return null;
  }
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== "" && parsed.pathname !== "/")
  ) {
    return null;
  }
  return parsed.origin;
}

/** Exact callback registered on the environment-specific personal GitHub OAuth App. */
export function personalGitHubOAuthCallbackUrl(publicBaseUrl: string | undefined): string | null {
  const origin = canonicalPublicOrigin(publicBaseUrl);
  return origin ? `${origin}/v1/integrations/github-personal/oauth/callback` : null;
}

/**
 * The scopes a Your GitHub connect asks for by default, sorted
 * (`OPENGENI_GITHUB_PERSONAL_OAUTH_SCOPES`, default `repo workflow`). Null
 * when the setting names anything but `repo` and the opt-in scopes, or
 * leaves out `repo`.
 */
export function personalGitHubOAuthScopes(
  settings: Pick<Settings, "githubPersonalOauthScopes">,
): string[] | null {
  const scopes = normalizePersonalGitHubScopes([settings.githubPersonalOauthScopes ?? ""]);
  return personalGitHubTokenScopesAccepted(scopes) ? scopes : null;
}

/**
 * Whether this deployment asks for, and so offers, `workflow`: the setting is
 * the ceiling for the reconnect link and push hint.
 */
export function personalGitHubOffersWorkflowScope(
  settings: Pick<Settings, "githubPersonalOauthScopes">,
): boolean {
  return personalGitHubOAuthScopes(settings)?.includes("workflow") ?? false;
}

let warnedPersonalGitHubOAuthScopes = false;

/** Declarative voice-input transcription provider ids. */
export type VoiceInputProviderId =
  | "openai"
  | "azure-openai"
  | "azure-mai"
  | "codex-subscription"
  | "supergrok-subscription";

/** Every speech-to-text provider a deployment can offer, for any use. */
export const SPEECH_TO_TEXT_PROVIDER_IDS: readonly string[] = [
  "openai",
  "azure-openai",
  "azure-speech",
  "aws-transcribe",
  "codex-subscription",
  "supergrok-subscription",
  "elevenlabs",
];

export type VoiceInputProviderConfig =
  | {
      id: "azure-mai";
      kind: "azure-mai";
      pricing: VoiceInputPricing | null;
      endpoint: string;
      apiKey: string;
      apiVersion: string;
      model: string;
    }
  | {
      id: "openai";
      kind: "openai";
      apiKey: string;
      baseUrl: string;
      model: string;
      /** Deployment-funded: Opengeni pays upstream and charges credits. */
      pricing: VoiceInputPricing | null;
    }
  | {
      id: "azure-openai";
      kind: "azure-openai";
      endpoint: string;
      deployment: string;
      apiVersion: string;
      apiKey: string | null;
      adToken: string | null;
      /** Underlying model (pricing + response shape); defaults to the deployment name. */
      model: string;
      /** Deployment-funded: Opengeni pays upstream and charges credits. */
      pricing: VoiceInputPricing | null;
    }
  | {
      id: "codex-subscription";
      kind: "codex-subscription";
      experimental: true;
    }
  | {
      id: "supergrok-subscription";
      kind: "supergrok-subscription";
      experimental: true;
    };

function usableDeploymentSecret(value: string | null | undefined): string | undefined {
  return isUsableVoiceInputSecret(value) ? value : undefined;
}

/** The deployment's Jev key, or undefined when it is missing or a placeholder. */
export function usableJevApiKey(settings: Pick<Settings, "jevApiKey">): string | undefined {
  return usableDeploymentSecret(settings.jevApiKey);
}

export type DecisionModelSettings = Pick<
  Settings,
  "decisionModelProvider" | "decisionModelId" | "decisionModelApiKey" | "decisionModelBaseUrl"
> &
  Partial<
    Pick<
      Settings,
      | "decisionModelEndpoint"
      | "decisionModelAuth"
      | "azureTenantId"
      | "azureClientId"
      | "azureFederatedTokenFile"
      | "azureClientSecret"
      | "azureAuthorityHost"
    >
  > &
  SideFeatureResidencySettings;

/**
 * A configured decision model. It signs in with a static key, or with a
 * Microsoft Entra token for the deployment's own identity (an Azure resource
 * serving the openai or openrouter decisions API). `endpoint` is the exact URL
 * an openai or openrouter model posts to; without it the model posts to its
 * base URL plus `/decisions`, or to the provider's official endpoint.
 */
export type DecisionModelConfiguration =
  | {
      provider: "jev" | "openai" | "openrouter";
      model: string;
      apiKey: string;
      baseUrl?: string;
      endpoint?: string;
    }
  | {
      provider: "openai" | "openrouter";
      model: string;
      baseUrl?: string;
      endpoint?: string;
      azureEntra: NonNullable<ReturnType<typeof deploymentAzureEntraCredential>>;
    };

/** Select public-call settings without mutating the agent's decision configuration. */
export function publicDecisionModelSettings(settings: Settings): Settings {
  const explicit =
    settings.publicDecisionModelProvider !== undefined ||
    settings.publicDecisionModelId !== undefined ||
    settings.publicDecisionModelApiKey !== undefined ||
    settings.publicDecisionModelBaseUrl !== undefined ||
    settings.publicDecisionModelEndpoint !== undefined ||
    settings.publicDecisionModelAuth !== undefined;
  if (!explicit) return settings;
  return {
    ...settings,
    decisionModelProvider: settings.publicDecisionModelProvider,
    decisionModelId: settings.publicDecisionModelId,
    decisionModelApiKey: settings.publicDecisionModelApiKey,
    decisionModelBaseUrl: settings.publicDecisionModelBaseUrl,
    decisionModelEndpoint: settings.publicDecisionModelEndpoint,
    decisionModelAuth: settings.publicDecisionModelAuth ?? "api_key",
  };
}

/**
 * Explicit deployment credentials only. Compatibility is code-search-only.
 * Under EU-only inference a decision model whose route is not EU is not
 * configured at all, so code search and model tool routing are off.
 */
export function decisionModelConfiguration(
  settings: DecisionModelSettings &
    Partial<Pick<Settings, "jevApiKey" | "jevModel" | "jevBaseUrl">>,
  allowLegacyCodeSearch = false,
): DecisionModelConfiguration | undefined {
  const config = unrestrictedDecisionModelConfiguration(settings, allowLegacyCodeSearch);
  return config && sideFeatureRouteAllowed(settings, decisionModelTarget(config))
    ? config
    : undefined;
}

/**
 * The route a decision model sends over. An openai or openrouter model is
 * resolved with the endpoint it calls (the provider's official host without
 * an endpoint or base URL), so a declaration covers only the endpoint it names.
 */
export function decisionModelTarget(config: {
  provider: "jev" | "openai" | "openrouter";
  baseUrl?: string | undefined;
  endpoint?: string | undefined;
}): SideFeatureTarget {
  if (config.provider === "jev") return "decision_model.jev";
  return {
    route: `decision_model.${config.provider}`,
    endpoint:
      config.endpoint ??
      config.baseUrl ??
      (config.provider === "openai"
        ? "https://api.openai.com/v1"
        : "https://openrouter.ai/api/alpha"),
  };
}

/**
 * The side-feature route (with its endpoint) the configured decision model
 * sends over, whether or not it may run under the residency requirement.
 */
export function decisionModelRoute(
  settings: DecisionModelSettings &
    Partial<Pick<Settings, "jevApiKey" | "jevModel" | "jevBaseUrl">>,
  allowLegacyCodeSearch = false,
): SideFeatureTarget | null {
  const config = unrestrictedDecisionModelConfiguration(settings, allowLegacyCodeSearch);
  return config ? decisionModelTarget(config) : null;
}

/**
 * The Azure service that serves a decision model, from the endpoint it posts
 * to: an Azure OpenAI resource (`*.openai.azure.com`,
 * `*.cognitiveservices.azure.com`) or Azure AI Foundry
 * (`*.services.ai.azure.com`). Null elsewhere, where the provider is the
 * API's own. Recorded usage names this; the provider still picks the API.
 */
export function decisionModelAzureService(config: {
  provider: "jev" | "openai" | "openrouter";
  baseUrl?: string | undefined;
  endpoint?: string | undefined;
}): "azure-openai" | "azure-ai-foundry" | null {
  const target = decisionModelTarget(config);
  if (typeof target === "string" || !target.endpoint) return null;
  let host: string;
  try {
    host = new URL(target.endpoint).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host.endsWith(".openai.azure.com") || host.endsWith(".cognitiveservices.azure.com"))
    return "azure-openai";
  if (host.endsWith(".services.ai.azure.com")) return "azure-ai-foundry";
  return null;
}

function unrestrictedDecisionModelConfiguration(
  settings: DecisionModelSettings &
    Partial<Pick<Settings, "jevApiKey" | "jevModel" | "jevBaseUrl">>,
  allowLegacyCodeSearch: boolean,
): DecisionModelConfiguration | undefined {
  const provider = settings.decisionModelProvider;
  // An explicit endpoint is for the HTTP decisions APIs; the Jev client posts
  // to its own path under its base URL.
  if (settings.decisionModelEndpoint !== undefined && provider === "jev") return undefined;
  const location = {
    ...(settings.decisionModelBaseUrl ? { baseUrl: settings.decisionModelBaseUrl } : {}),
    ...(settings.decisionModelEndpoint ? { endpoint: settings.decisionModelEndpoint } : {}),
  };
  if (settings.decisionModelAuth === "deployment_identity") {
    // An Azure resource only: it needs the resource's base URL or endpoint and
    // the deployment identity.
    const azureEntra = deploymentAzureEntraCredential(settings);
    if (
      (provider !== "openai" && provider !== "openrouter") ||
      !settings.decisionModelId ||
      !(location.baseUrl || location.endpoint) ||
      !azureEntra
    )
      return undefined;
    return {
      provider,
      model: settings.decisionModelId,
      ...location,
      azureEntra,
    };
  }
  const explicit =
    provider !== undefined ||
    settings.decisionModelId !== undefined ||
    settings.decisionModelApiKey !== undefined ||
    settings.decisionModelBaseUrl !== undefined ||
    settings.decisionModelEndpoint !== undefined;
  if (explicit) {
    const apiKey = usableDeploymentSecret(settings.decisionModelApiKey);
    if (!provider || !settings.decisionModelId || !apiKey) return undefined;
    return { provider, model: settings.decisionModelId, apiKey, ...location };
  }
  const apiKey = allowLegacyCodeSearch ? usableJevApiKey(settings) : undefined;
  return apiKey
    ? {
        provider: "jev",
        model: settings.jevModel ?? "jev-latest",
        apiKey,
        ...(settings.jevBaseUrl ? { baseUrl: settings.jevBaseUrl } : {}),
      }
    : undefined;
}

/** Deployment half of agent configuration: hard capability limits. */
export function agentConfigDeploymentPolicy(
  settings: FirstPartyMcpToolPolicySettings & Pick<Settings, "webSearchEnabled">,
): AgentConfigDeploymentLimits {
  return agentConfigDeploymentLimitsFromAllowlist(
    resolveFirstPartyMcpToolPolicy(settings).allowed,
    settings.webSearchEnabled ? {} : { webSearch: "web search is turned off on this server" },
  );
}

/**
 * Deployment half of the `code_search` decision. `available` is false when
 * the mode is off or no usable decision model is configured; workspaces then cannot
 * turn it on. `workspaceDefault` applies to workspaces without their own
 * setting.
 */
export function codeSearchDeploymentPolicy(
  settings: Pick<Settings, "codeSearchMode" | "jevApiKey"> & DecisionModelSettings,
): CodeSearchDeploymentPolicy {
  const available =
    settings.codeSearchMode !== "off" && decisionModelConfiguration(settings, true) !== undefined;
  if (!available) return { available: false, workspaceDefault: "off" };
  const workspaceDefault =
    settings.codeSearchMode === "default_on"
      ? "on"
      : settings.codeSearchMode === "experiment"
        ? "split"
        : "off";
  return { available, workspaceDefault };
}

/**
 * Reject empty / template secrets so `.env.example` placeholders like
 * `your-key` cannot advertise voice input as available and then 401 upstream.
 */
export function isUsableVoiceInputSecret(value: string | null | undefined): value is string {
  if (value == null) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  const normalized = trimmed.toLowerCase();
  if (
    normalized === "your-key" ||
    normalized === "your_key" ||
    normalized === "changeme" ||
    normalized === "replace-me" ||
    normalized === "xxx" ||
    normalized.startsWith("your-") ||
    normalized.startsWith("your_")
  ) {
    return false;
  }
  return true;
}

/**
 * Resolve the configured voice-input provider registry in selection order.
 * Credentials stay in this server-side structure; ClientConfig only projects
 * whether at least one non-experimental (or probed experimental) provider exists.
 */
export function resolveVoiceInputProviderRegistry(settings: Settings): VoiceInputProviderConfig[] {
  return voiceInputProviderRegistryWithIssues(settings).providers;
}

/** Why a credentialed deployment-funded voice provider is withheld. */
export type VoiceInputPricingIssue = {
  providerId: "openai" | "azure-openai" | "azure-mai";
  env: string;
  reason: "malformed" | "unpriced";
  message: string;
  /**
   * True when no voice setting of this provider is set and it only inherited
   * the turn model's deployment: voice input was never configured, which is
   * not an operator error.
   */
  inherited: boolean;
};

/**
 * Pricing problems that withhold a credentialed deployment-funded provider.
 * A malformed PRICING_JSON never fails boot (workers share this config and
 * must not crash-loop over a voice-only setting); the API logs each issue
 * once at startup and the provider stays unavailable.
 */
export function voiceInputPricingIssues(settings: Settings): VoiceInputPricingIssue[] {
  return voiceInputProviderRegistryWithIssues(settings).issues;
}

function voiceInputProviderPricing(
  settings: Settings,
  issues: VoiceInputPricingIssue[],
  providerId: VoiceInputPricingIssue["providerId"],
  env: string,
  raw: string | undefined,
  model: string,
  inherited = false,
): { usable: true; pricing: VoiceInputPricing | null } | { usable: false } {
  const resolved = safeResolveVoiceInputPricing(raw, model, env);
  if (!resolved.ok) {
    issues.push({
      providerId,
      env,
      reason: "malformed",
      message: resolved.error,
      inherited,
    });
    return { usable: false };
  }
  if (!resolved.pricing && voiceInputCreditBillingActive(settings)) {
    // Never serve unpriced deployment-paid audio on a credit-billed deployment.
    issues.push({
      providerId,
      env,
      reason: "unpriced",
      message: `${env} is required: credit billing is active and model "${model}" has no built-in voice price`,
      inherited,
    });
    return { usable: false };
  }
  return { usable: true, pricing: resolved.pricing };
}

function voiceInputProviderRegistryWithIssues(settings: Settings): {
  providers: VoiceInputProviderConfig[];
  issues: VoiceInputPricingIssue[];
} {
  const issues: VoiceInputPricingIssue[] = [];
  const order = settings.voiceInputProviderOrder
    .split(",")
    .map((part) => part.trim())
    // azure-speech is the shared name of the MAI provider.
    .map((part) => (part === "azure-speech" ? "azure-mai" : part))
    .filter(
      (part): part is VoiceInputProviderId =>
        part === "openai" ||
        part === "azure-openai" ||
        part === "azure-mai" ||
        part === "codex-subscription" ||
        part === "supergrok-subscription",
    );
  const seen = new Set<VoiceInputProviderId>();
  const providers: VoiceInputProviderConfig[] = [];
  for (const id of order) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (id === "azure-mai") {
      if (
        !settings.voiceInputMaiEndpoint ||
        !isUsableVoiceInputSecret(settings.voiceInputMaiApiKey)
      )
        continue;
      const priced = voiceInputProviderPricing(
        settings,
        issues,
        "azure-mai",
        "OPENGENI_VOICE_INPUT_MAI_PRICING_JSON",
        settings.voiceInputMaiPricingJson,
        settings.voiceInputMaiModel,
      );
      if (!priced.usable) continue;
      providers.push({
        id,
        kind: "azure-mai",
        pricing: priced.pricing,
        endpoint: settings.voiceInputMaiEndpoint.replace(/\/+$/, ""),
        apiKey: settings.voiceInputMaiApiKey,
        apiVersion: settings.voiceInputMaiApiVersion,
        model: settings.voiceInputMaiModel,
      });
      continue;
    }
    if (id === "openai") {
      if (!settings.voiceInputOpenaiEnabled) continue;
      const apiKey = settings.voiceInputOpenaiApiKey ?? settings.openaiApiKey;
      if (!isUsableVoiceInputSecret(apiKey)) continue;
      // When the turn provider is Azure-only and no voice-specific OpenAI key/URL
      // was set, do not silently reuse a leftover OPENAI_API_KEY for voice.
      if (
        settings.openaiProvider === "azure" &&
        !settings.voiceInputOpenaiApiKey &&
        !settings.voiceInputOpenaiBaseUrl
      ) {
        continue;
      }
      const priced = voiceInputProviderPricing(
        settings,
        issues,
        "openai",
        "OPENGENI_VOICE_INPUT_OPENAI_PRICING_JSON",
        settings.voiceInputOpenaiPricingJson,
        settings.voiceInputOpenaiModel,
      );
      if (!priced.usable) continue;
      providers.push({
        id: "openai",
        kind: "openai",
        pricing: priced.pricing,
        apiKey,
        baseUrl: (
          settings.voiceInputOpenaiBaseUrl ??
          settings.openaiBaseUrl ??
          "https://api.openai.com/v1"
        ).replace(/\/+$/, ""),
        model: settings.voiceInputOpenaiModel,
      });
      continue;
    }
    if (id === "azure-openai") {
      if (!settings.voiceInputAzureEnabled) continue;
      const endpoint = (
        settings.voiceInputAzureEndpoint ??
        settings.azureOpenaiEndpoint ??
        ""
      ).replace(/\/+$/, "");
      const deployment = settings.voiceInputAzureDeployment ?? settings.azureOpenaiDeployment ?? "";
      const apiVersion =
        settings.voiceInputAzureApiVersion ??
        settings.azureOpenaiApiVersion ??
        "2025-04-01-preview";
      const apiKey = settings.voiceInputAzureApiKey ?? settings.azureOpenaiApiKey ?? null;
      const adToken = settings.voiceInputAzureAdToken ?? settings.azureOpenaiAdToken ?? null;
      // No voice-specific Azure connection: endpoint, deployment and sign-in
      // all come from the turn model's Azure settings.
      const noVoiceAzureConnection =
        !settings.voiceInputAzureEndpoint &&
        !settings.voiceInputAzureDeployment &&
        !settings.voiceInputAzureApiKey &&
        !settings.voiceInputAzureAdToken;
      // Without a key or a fixed token, the deployment's own Microsoft Entra
      // identity signs in to a speech deployment named for voice input, as it
      // does for the recordings' Speech account.
      const signsInAsDeployment =
        Boolean(settings.voiceInputAzureEndpoint || settings.voiceInputAzureDeployment) &&
        deploymentAzureEntraCredential(settings) !== null;
      if (
        !endpoint ||
        !deployment ||
        (!isUsableVoiceInputSecret(apiKey) &&
          !isUsableVoiceInputSecret(adToken) &&
          !signsInAsDeployment)
      ) {
        continue;
      }
      // When turn provider is OpenAI-only and no voice-specific Azure settings
      // were provided, skip ambient Azure leftovers.
      if (settings.openaiProvider !== "azure" && noVoiceAzureConnection) {
        continue;
      }
      const model = settings.voiceInputAzureModel ?? deployment;
      const priced = voiceInputProviderPricing(
        settings,
        issues,
        "azure-openai",
        "OPENGENI_VOICE_INPUT_AZURE_PRICING_JSON",
        settings.voiceInputAzurePricingJson,
        model,
        // Only the turn model's Azure settings: voice was never set up here.
        noVoiceAzureConnection &&
          !settings.voiceInputAzureModel &&
          !settings.voiceInputAzurePricingJson,
      );
      if (!priced.usable) continue;
      const pricing = priced.pricing;
      providers.push({
        id: "azure-openai",
        kind: "azure-openai",
        endpoint,
        deployment,
        apiVersion,
        apiKey: isUsableVoiceInputSecret(apiKey) ? apiKey : null,
        adToken: isUsableVoiceInputSecret(adToken) ? adToken : null,
        model,
        pricing,
      });
      continue;
    }
    if (id === "codex-subscription") {
      // Prefer Codex STT whenever subscription model routing is enabled.
      // Operators who want OpenAI/Azure first should set PROVIDER_ORDER; omit
      // `codex-subscription` from the order to disable Codex voice while keeping
      // subscription turns. VOICE_INPUT_CODEX_EXPERIMENTAL is retained for
      // back-compat docs/env but no longer gates inclusion.
      if (!settings.codexSubscriptionEnabled) continue;
      providers.push({
        id: "codex-subscription",
        kind: "codex-subscription",
        experimental: true,
      });
      continue;
    }
    if (id === "supergrok-subscription") {
      if (!settings.supergrokSubscriptionEnabled) continue;
      providers.push({
        id: "supergrok-subscription",
        kind: "supergrok-subscription",
        experimental: true,
      });
    }
  }
  return { providers, issues };
}

/**
 * Opengeni credit price for one deployment-funded transcription provider.
 * Rates are upstream list prices in integer USD micros; `marginBps` (500 =
 * +5%) is added on top, exactly like model pricing. `microsPerMinute` prices
 * provider-reported audio duration (Whisper, `usage.type: "duration"`) and is
 * a server-measured WAV duration when provider usage is absent. Token
 * rates price `usage.type: "tokens"` (gpt-4o-transcribe family); `input`
 * covers text input tokens and, unless `audioInput` is set, audio tokens.
 */
export type VoiceInputPricing = {
  microsPerMinute: number;
  inputMicrosPerMillionTokens?: number | undefined;
  audioInputMicrosPerMillionTokens?: number | undefined;
  outputMicrosPerMillionTokens?: number | undefined;
  marginBps?: number | undefined;
};

const VoiceInputPricingSchema = z
  .object({
    microsPerMinute: z.number().int().positive().max(100_000_000),
    inputMicrosPerMillionTokens: z.number().int().nonnegative().max(1_000_000_000).optional(),
    audioInputMicrosPerMillionTokens: z.number().int().nonnegative().max(1_000_000_000).optional(),
    outputMicrosPerMillionTokens: z.number().int().nonnegative().max(1_000_000_000).optional(),
    marginBps: z.number().int().min(0).max(100_000).optional(),
  })
  .strict()
  .superRefine((pricing, ctx) => {
    const input = pricing.inputMicrosPerMillionTokens !== undefined;
    const output = pricing.outputMicrosPerMillionTokens !== undefined;
    if (input !== output) {
      ctx.addIssue({
        code: "custom",
        message: "inputMicrosPerMillionTokens and outputMicrosPerMillionTokens are set together",
      });
    }
    if (pricing.audioInputMicrosPerMillionTokens !== undefined && !input) {
      ctx.addIssue({
        code: "custom",
        message: "audioInputMicrosPerMillionTokens requires the token input/output rates",
      });
    }
  });

/**
 * Built-in list prices (OpenAI API pricing, "Transcription models" table)
 * plus the default 5% Opengeni margin used for model pricing. Azure Global
 * Standard deployments use the same list prices; set the provider
 * PRICING_JSON when a deployment's contracted or regional price differs.
 */
export const defaultVoiceInputPricing: Readonly<Record<string, VoiceInputPricing>> = {
  // Audio tokens are listed separately from text tokens on the model pages;
  // set explicitly so the audio rate never silently follows a text-rate edit.
  "gpt-4o-transcribe": {
    microsPerMinute: 6_000,
    inputMicrosPerMillionTokens: 2_500_000,
    audioInputMicrosPerMillionTokens: 2_500_000,
    outputMicrosPerMillionTokens: 10_000_000,
    marginBps: 500,
  },
  "gpt-4o-transcribe-diarize": {
    microsPerMinute: 6_000,
    inputMicrosPerMillionTokens: 2_500_000,
    audioInputMicrosPerMillionTokens: 2_500_000,
    outputMicrosPerMillionTokens: 10_000_000,
    marginBps: 500,
  },
  "gpt-4o-mini-transcribe": {
    microsPerMinute: 3_000,
    inputMicrosPerMillionTokens: 1_250_000,
    audioInputMicrosPerMillionTokens: 1_250_000,
    outputMicrosPerMillionTokens: 5_000_000,
    marginBps: 500,
  },
  "gpt-transcribe": { microsPerMinute: 4_500, marginBps: 500 },
  whisper: { microsPerMinute: 6_000, marginBps: 500 },
  "whisper-1": { microsPerMinute: 6_000, marginBps: 500 },
};

/** Lowercased model with a dated snapshot suffix (`-2025-03-20`) removed. */
export function canonicalVoiceInputModel(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/-\d{4}-\d{2}-\d{2}$/, "");
}

/** Whisper reports its billed audio duration only in `verbose_json`. */
export function voiceInputModelReportsDurationOnly(model: string): boolean {
  return canonicalVoiceInputModel(model).startsWith("whisper");
}

/** Parse one provider pricing JSON. Throws a configuration error when malformed. */
export function parseVoiceInputPricingJson(
  raw: string | undefined,
  env = "voice-input pricing JSON",
): VoiceInputPricing | null {
  if (raw === undefined || raw.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${env} must be valid JSON`);
  }
  const result = VoiceInputPricingSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `${env} is invalid: ${result.error.issues.map((issue) => issue.message).join("; ")}`,
    );
  }
  return result.data;
}

/** Explicit provider pricing JSON wins; otherwise the built-in list price for the model. */
export function resolveVoiceInputPricing(
  raw: string | undefined,
  model: string,
): VoiceInputPricing | null {
  return (
    parseVoiceInputPricingJson(raw) ??
    defaultVoiceInputPricing[canonicalVoiceInputModel(model)] ??
    null
  );
}

/** Non-throwing {@link resolveVoiceInputPricing} for registry resolution. */
export function safeResolveVoiceInputPricing(
  raw: string | undefined,
  model: string,
  env?: string,
): { ok: true; pricing: VoiceInputPricing | null } | { ok: false; error: string } {
  let explicit: VoiceInputPricing | null;
  try {
    explicit = parseVoiceInputPricingJson(raw, env);
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
  return {
    ok: true,
    pricing: explicit ?? defaultVoiceInputPricing[canonicalVoiceInputModel(model)] ?? null,
  };
}

/** Same predicate as model/credit limits: credit balance and debits are enforced. */
export function voiceInputCreditBillingActive(
  settings: Pick<Settings, "billingMode" | "usageLimitsMode">,
): boolean {
  return creditBillingActive(settings);
}

/**
 * Whether this deployment keeps Opengeni credit balances and debits them
 * (Stripe billing or managed usage limits). Without it nothing spends
 * credits, so a workspace's credit switch blocks nothing.
 */
export function creditBillingActive(
  settings: Pick<Settings, "billingMode" | "usageLimitsMode">,
): boolean {
  return settings.billingMode === "stripe" || settings.usageLimitsMode === "managed";
}

/**
 * Whether a workspace's "Use Opengeni credits" switch lets work spend credits:
 * a saved `allowCreditModels: false` blocks only where credits are billed.
 * Every credit-funded path (models, images, video, web search) reads this one
 * value, so a switch the settings page hides never blocks anything.
 */
export function workspaceCreditSwitchAllows(
  settings: Pick<Settings, "billingMode" | "usageLimitsMode">,
  allowCreditModels: boolean | null | undefined,
): boolean {
  return allowCreditModels !== false || !creditBillingActive(settings);
}

/**
 * Whether new work on this configured model spends Opengeni credits here:
 * the `chargesCredits` the workspace credit switch evaluates. A model the
 * deployment pays for keeps its `credits` cost class (payer labels, App
 * agents for outsiders), but spends nothing where credits are not billed.
 */
export function modelSpendsCredits(
  settings: Pick<Settings, "billingMode" | "usageLimitsMode">,
  model: Pick<ConfiguredModel, "cost">,
): boolean {
  return model.cost === "credits" && creditBillingActive(settings);
}

/** Provider-reported transcription usage, normalized. Never client-reported. */
export type VoiceInputUsage =
  | {
      kind: "tokens";
      inputTokens: number;
      audioInputTokens: number;
      textInputTokens: number;
      outputTokens: number;
    }
  | { kind: "duration"; seconds: number };

export type VoiceInputCost = {
  /** Upstream list cost before margin, rounded up to whole micros. */
  providerCostMicros: number;
  /** Opengeni credit price after margin, rounded up to whole micros. */
  creditCostMicros: number;
};

/** True when token usage can be priced exactly. */
export function voiceInputPricingHasTokenRates(pricing: VoiceInputPricing): boolean {
  return (
    pricing.inputMicrosPerMillionTokens !== undefined &&
    pricing.outputMicrosPerMillionTokens !== undefined
  );
}

/** Resolve the deployment override without changing unset per-price behavior. */
function effectiveCreditMarginBps(
  settings: Pick<Settings, "creditMarginBpsOverride">,
  configuredMarginBps: number | undefined,
): number {
  return settings.creditMarginBpsOverride ?? configuredMarginBps ?? 0;
}

/**
 * Exact integer credit math. Token usage needs token rates; duration usage
 * uses `microsPerMinute` at millisecond resolution. Both round up once, after
 * summing, so a positive use never becomes a free debit.
 */
export function calculateVoiceInputCost(
  pricing: VoiceInputPricing,
  usage: VoiceInputUsage,
  marginBpsOverride?: number,
): VoiceInputCost {
  let numerator: bigint;
  let denominator: bigint;
  if (usage.kind === "tokens") {
    if (
      pricing.inputMicrosPerMillionTokens === undefined ||
      pricing.outputMicrosPerMillionTokens === undefined
    ) {
      throw new Error("voice-input token usage requires token pricing");
    }
    for (const value of [
      usage.inputTokens,
      usage.audioInputTokens,
      usage.textInputTokens,
      usage.outputTokens,
    ]) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error("voice-input token usage must be non-negative integers");
      }
    }
    const audioRate =
      pricing.audioInputMicrosPerMillionTokens ?? pricing.inputMicrosPerMillionTokens;
    // Input tokens the provider did not attribute are priced as audio (never cheaper).
    const unattributed = Math.max(
      0,
      usage.inputTokens - usage.audioInputTokens - usage.textInputTokens,
    );
    numerator =
      BigInt(usage.audioInputTokens + unattributed) * BigInt(audioRate) +
      BigInt(usage.textInputTokens) * BigInt(pricing.inputMicrosPerMillionTokens) +
      BigInt(usage.outputTokens) * BigInt(pricing.outputMicrosPerMillionTokens);
    denominator = 1_000_000n;
  } else {
    if (!Number.isFinite(usage.seconds) || usage.seconds < 0) {
      throw new Error("voice-input duration must be a non-negative number of seconds");
    }
    numerator = BigInt(Math.ceil(usage.seconds * 1_000)) * BigInt(pricing.microsPerMinute);
    denominator = 60_000n;
  }
  const margin = BigInt(10_000 + (marginBpsOverride ?? pricing.marginBps ?? 0));
  const provider = (numerator + denominator - 1n) / denominator;
  const scaled = denominator * 10_000n;
  const credit = (numerator * margin + scaled - 1n) / scaled;
  if (credit > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("voice-input cost exceeds the supported billing range");
  }
  return {
    providerCostMicros: Number(provider),
    creditCostMicros: Number(credit),
  };
}

/**
 * Deployment-funded providers that have credentials but are withheld because
 * credit billing is active and no price is known. The API logs these (and
 * malformed pricing, see {@link voiceInputPricingIssues}) once at startup so
 * an operator sees why voice input stayed unavailable.
 */
export function unpricedVoiceInputProviders(settings: Settings): VoiceInputProviderId[] {
  return voiceInputPricingIssues(settings).flatMap((issue) =>
    issue.reason === "unpriced" ? [issue.providerId] : [],
  );
}

/** True when the deployment has at least one supported (non-experimental) provider. */
export function voiceInputDeploymentConfigured(settings: Settings): boolean {
  return resolveVoiceInputProviderRegistry(settings).some(
    (provider) =>
      provider.kind !== "codex-subscription" && provider.kind !== "supergrok-subscription",
  );
}

export type TemporalTlsConnectionConfig = {
  serverNameOverride?: string;
  serverRootCACertificate?: Uint8Array;
  clientCertPair?: {
    crt: Uint8Array;
    key: Uint8Array;
  };
};
export type TemporalConnectionOptions = {
  address: string;
  tls?: true | TemporalTlsConnectionConfig;
  apiKey?: string;
};
export type ModelPricing = {
  inputMicrosPerMillionTokens: number;
  cachedInputMicrosPerMillionTokens?: number | undefined;
  cacheWriteMicrosPerMillionTokens?: number | undefined;
  outputMicrosPerMillionTokens: number;
  marginBps?: number | undefined;
};
export type ModelPricingScheduleV1 = {
  default: ModelPricing;
  inputTokenTiers?:
    | Array<{
        minimumInputTokens: number;
        pricing: ModelPricing;
      }>
    | undefined;
};
export type ModelUsageInput = {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  totalTokens?: number | undefined;
  inputTokensDetails?: Record<string, number> | Array<Record<string, number>> | undefined;
  requestUsageEntries?: ModelUsageInput[] | undefined;
};

export type ModelUsageCostBreakdown = {
  /** Provider-rate cost basis for the exact usage, before Opengeni margin. */
  providerCostMicros: number;
  /** Opengeni credit price after configured margin and latency-mode multiplier. */
  creditCostMicros: number;
};

export type ModelListCostClassesMicros = {
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
};

export type ModelListUsageCostSnapshot = ModelUsageCostBreakdown & {
  /** Captured upstream list costs, summing to providerCostMicros, never debits. */
  listByClassMicros: ModelListCostClassesMicros | null;
  /** True only when a returned class split includes latency rounding allocation. */
  listByClassApprox: boolean;
};

export type ModelRecordedListCostAllocation = {
  /** Approximate attribution of a stored upstream total, never a new price. */
  listByClassMicros: ModelListCostClassesMicros | null;
  /** True for every eligible historical allocation, including known zero. */
  listByClassApprox: boolean;
};

export type StaticUsageLimitsConfig = StaticUsageLimits;
export type EntitlementsConfig = Entitlements;

const ModelPricingSchema = z.object({
  inputMicrosPerMillionTokens: z.number().int().nonnegative(),
  cachedInputMicrosPerMillionTokens: z.number().int().nonnegative().optional(),
  cacheWriteMicrosPerMillionTokens: z.number().int().nonnegative().optional(),
  outputMicrosPerMillionTokens: z.number().int().nonnegative(),
  marginBps: z.number().int().min(0).max(100_000).optional(),
});

const ModelPricingScheduleSchema = z
  .object({
    default: ModelPricingSchema,
    inputTokenTiers: z
      .array(
        z.object({
          minimumInputTokens: z.number().int().nonnegative(),
          pricing: ModelPricingSchema,
        }),
      )
      .optional(),
  })
  .superRefine((schedule, ctx) => {
    let previous = -1;
    for (const [index, tier] of (schedule.inputTokenTiers ?? []).entries()) {
      if (tier.minimumInputTokens <= previous) {
        ctx.addIssue({
          code: "custom",
          path: ["inputTokenTiers", index, "minimumInputTokens"],
          message: "input-token tier thresholds must be strictly increasing",
        });
      }
      previous = tier.minimumInputTokens;
    }
  });

export const CapabilitySupportV1 = z.enum(["supported", "unsupported", "unknown"]);
export type CapabilitySupportV1 = z.infer<typeof CapabilitySupportV1>;

export const CapabilityStateV1Schema = z
  .object({
    upstream: CapabilitySupportV1,
    runnable: z.boolean(),
  })
  .superRefine((state, ctx) => {
    if (state.upstream === "unsupported" && state.runnable) {
      ctx.addIssue({
        code: "custom",
        path: ["runnable"],
        message: "an upstream-unsupported capability cannot be runnable",
      });
    }
  });
export type CapabilityStateV1 = z.infer<typeof CapabilityStateV1Schema>;

const ModelModalityV1 = z.enum(["text", "image", "audio"]);
const ModelLatencyModeV1 = z.enum(["standard", "priority", "fast", "ultrafast"]);

export const ModelCapabilitiesV1Schema = z
  .object({
    reasoning: CapabilityStateV1Schema.extend({
      efforts: z.array(ReasoningEffort),
      defaultEffort: ReasoningEffort.nullable(),
      required: z.boolean(),
    }),
    functionCalling: CapabilityStateV1Schema,
    structuredOutput: CapabilityStateV1Schema,
    hostedTools: z.object({
      webSearch: CapabilityStateV1Schema,
      xSearch: CapabilityStateV1Schema,
      codeExecution: CapabilityStateV1Schema,
      imageGeneration: CapabilityStateV1Schema.default({
        upstream: "unknown",
        runnable: false,
      }),
    }),
    inputModalities: z.array(ModelModalityV1).min(1),
    /** Exact MIME types accepted as typed `input_file`; `text/*` is allowed. */
    inputFileMediaTypes: z.array(z.string()).default([]),
    outputModalities: z.array(ModelModalityV1).min(1),
    transports: z.object({
      sse: CapabilityStateV1Schema,
      responsesWebSocket: CapabilityStateV1Schema,
      realtimeAudio: CapabilityStateV1Schema,
    }),
    promptCaching: CapabilityStateV1Schema.extend({
      mode: z.enum(["implicit", "automatic", "none"]),
    }).optional(),
    latencyModes: z
      .array(
        z.object({
          id: ModelLatencyModeV1,
          upstream: CapabilitySupportV1,
          runnable: z.boolean(),
          billingMultiplierBps: z.number().int().positive().optional(),
        }),
      )
      .min(1),
  })
  .superRefine((capabilities, ctx) => {
    const efforts = new Set(capabilities.reasoning.efforts);
    if (efforts.size !== capabilities.reasoning.efforts.length) {
      ctx.addIssue({
        code: "custom",
        path: ["reasoning", "efforts"],
        message: "reasoning efforts must be unique",
      });
    }
    if (
      capabilities.reasoning.defaultEffort !== null &&
      !efforts.has(capabilities.reasoning.defaultEffort)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["reasoning", "defaultEffort"],
        message: "the default reasoning effort must be one of the supported efforts",
      });
    }
    if (capabilities.reasoning.runnable && capabilities.reasoning.efforts.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["reasoning", "efforts"],
        message: "a runnable reasoning capability must declare at least one effort",
      });
    }
    for (const field of ["inputModalities", "outputModalities"] as const) {
      if (new Set(capabilities[field]).size !== capabilities[field].length) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `${field} must be unique`,
        });
      }
    }
    const latencyIds = new Set<string>();
    for (const [index, mode] of capabilities.latencyModes.entries()) {
      if (latencyIds.has(mode.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["latencyModes", index, "id"],
          message: "latency mode ids must be unique",
        });
      }
      latencyIds.add(mode.id);
      if (mode.upstream === "unsupported" && mode.runnable) {
        ctx.addIssue({
          code: "custom",
          path: ["latencyModes", index, "runnable"],
          message: "an upstream-unsupported latency mode cannot be runnable",
        });
      }
    }
  });
export type ModelCapabilitiesV1 = z.infer<typeof ModelCapabilitiesV1Schema>;

export type ModelDeploymentV1 = {
  upstreamModelId: string;
  wireApi: ModelProviderApi;
};

export type ModelExecutionLimitsV1 = {
  contextWindowTokens: number | null;
  effectiveContextWindowTokens: number | null;
  autoCompactTokenLimit: number | null;
  toolOutputTruncationTokens: number | null;
};

export type CredentialSourceV1 =
  | {
      kind: "deployment";
      mechanism: "api_key" | "azure_ad_bearer" | "aws_iam" | "none";
    }
  | { kind: "connected_subscription"; provider: "codex" | "xai" | "claude" | "antigravity" }
  | { kind: "workspace_connection"; mechanism: "api_key" }
  | { kind: "organization_connection"; mechanism: "api_key" };

export type BillingAttributionV1 = {
  upstreamPayer: "deployment" | "workspace" | "organization" | "connected_subscription";
  metering: "opengeni_credits" | "external";
};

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

/**
 * Kinds only a tenant's own connection adds (a workspace's or an
 * organization's), never a deployment catalog. Their models are ids under the
 * overlay's reserved provider namespace.
 */
const TENANT_OVERLAY_PROVIDER_KINDS: ReadonlySet<string> = new Set<RegistryProviderKind>([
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
]);

/** A single model exposed by a registry provider. */
const ModelLogoUrlSchema = z
  .string()
  .refine(
    (value) => modelLogoUrl({ id: "", logoUrl: value }) !== null,
    "model logoUrl must be an HTTPS URL without embedded credentials, at most 2048 characters",
  );

// The model this one replaces on the same provider: its id, an alias, or its
// exact upstream model id. Lenient on purpose: a reference that names no model
// on the provider is ignored, never a catalog error.
const ModelSupersedesSchema = z.string().min(1).max(256);

/**
 * Claude Messages wire features one model supports. Each is an existing
 * runtime behaviour a model opts into; a wire feature the runtime has never
 * implemented still needs code. See docs/model-providers.md, "Live model
 * definitions".
 */
export const ClaudeModelProtocolSchema = z
  .object({
    /** Signed thinking is bound to the exact earlier prefix (`drop_block`, replay scope). */
    prefixBoundThinking: z.boolean().optional(),
    /** The model may write its notes between tool calls as progress-update thinking. */
    progressUpdates: z.boolean().optional(),
    /** The model accepts `role: "system"` messages inside `messages`. */
    conversationSystemMessages: z.boolean().optional(),
  })
  .strict();
export type ClaudeModelProtocol = z.infer<typeof ClaudeModelProtocolSchema>;

const ModelDefinitionTokenCount = z.number().int().positive().max(100_000_000);

type ModelDefinitionLimits = {
  contextWindowTokens?: number | undefined;
  effectiveContextWindowTokens?: number | undefined;
  autoCompactTokenLimit?: number | undefined;
  maxOutputTokens?: number | undefined;
  reasoningEfforts?: readonly string[] | undefined;
  defaultReasoningEffort?: string | null | undefined;
};

/** Consistency problems of one definition or of a resolved model, as path + message. */
function modelDefinitionShapeProblems(
  definition: ModelDefinitionLimits,
): Array<{ path: string; message: string }> {
  const problems: Array<{ path: string; message: string }> = [];
  const window = definition.contextWindowTokens;
  if (window !== undefined) {
    if (
      definition.effectiveContextWindowTokens !== undefined &&
      definition.effectiveContextWindowTokens > window
    )
      problems.push({
        path: "effectiveContextWindowTokens",
        message: "the effective context window cannot exceed the context window",
      });
    if (
      definition.autoCompactTokenLimit !== undefined &&
      definition.autoCompactTokenLimit >= window
    )
      problems.push({
        path: "autoCompactTokenLimit",
        message: "the automatic compaction limit must be below the context window",
      });
    if (definition.maxOutputTokens !== undefined && definition.maxOutputTokens >= window)
      problems.push({
        path: "maxOutputTokens",
        message: "the output limit must be below the context window",
      });
  }
  const efforts = definition.reasoningEfforts;
  if (efforts && new Set(efforts).size !== efforts.length)
    problems.push({
      path: "reasoningEfforts",
      message: "reasoning efforts must be unique",
    });
  if (
    efforts &&
    definition.defaultReasoningEffort !== undefined &&
    definition.defaultReasoningEffort !== null &&
    !efforts.includes(definition.defaultReasoningEffort)
  )
    problems.push({
      path: "defaultReasoningEffort",
      message: "the default reasoning effort must be one of reasoningEfforts",
    });
  return problems;
}

const ModelDefinitionFieldsShape = {
  label: z.string().min(1).max(256).optional(),
  shortLabel: z.string().min(1).max(64).optional(),
  logoUrl: ModelLogoUrlSchema.optional(),
  contextWindowTokens: ModelDefinitionTokenCount.optional(),
  effectiveContextWindowTokens: ModelDefinitionTokenCount.optional(),
  autoCompactTokenLimit: ModelDefinitionTokenCount.optional(),
  toolOutputTruncationTokens: ModelDefinitionTokenCount.optional(),
  /** Claude Messages only: the model's own output limit (`max_tokens` cap). */
  maxOutputTokens: ModelDefinitionTokenCount.optional(),
  /** A complete V1 capability declaration that replaces the model's own. */
  capabilities: ModelCapabilitiesV1Schema.optional(),
  /** Patch on `capabilities.reasoning`: the efforts the model accepts ([] = none). */
  reasoningEfforts: z.array(ReasoningEffort).max(16).optional(),
  /** Patch on `capabilities.reasoning.defaultEffort`. */
  defaultReasoningEffort: ReasoningEffort.nullable().optional(),
  /** Claude Messages only: wire features this model supports. */
  claude: ClaudeModelProtocolSchema.optional(),
};

function refineModelDefinition(definition: ModelDefinitionLimits, ctx: z.RefinementCtx): void {
  for (const problem of modelDefinitionShapeProblems(definition))
    ctx.addIssue({
      code: "custom",
      path: [problem.path],
      message: problem.message,
    });
}

/**
 * A live model definition an organization or workspace stores on its own
 * custom model. Every field is optional and wins over the deployment catalog
 * and the compiled profile of the same model. Prices are never set here.
 */
export const ModelDefinitionSchema = z
  .object(ModelDefinitionFieldsShape)
  .strict()
  .superRefine(refineModelDefinition);
export type ModelDefinition = z.infer<typeof ModelDefinitionSchema>;

/**
 * A live model definition in the deployment catalog (`modelDefinitions`).
 * Operators may also set the model's price, with the authority of
 * OPENGENI_MODEL_PRICING_JSON.
 */
export const CatalogModelDefinitionSchema = z
  .object({
    ...ModelDefinitionFieldsShape,
    pricing: z.union([ModelPricingSchema, ModelPricingScheduleSchema]).optional(),
  })
  .strict()
  .superRefine(refineModelDefinition);
export type CatalogModelDefinition = z.infer<typeof CatalogModelDefinitionSchema>;

/** The `claude/<upstream id>` key that defines a Claude model on every Claude route. */
export const CLAUDE_MODEL_DEFINITION_KEY_PREFIX = "claude/" as const;

/**
 * `modelDefinitions`: product model id (or `claude/<upstream id>`) to its
 * live definition.
 */
export const ModelDefinitionsMapSchema = z
  .record(
    z
      .string()
      .min(1)
      .max(512)
      .regex(
        /^[^\u0000-\u001f|]+$/u,
        "model definition keys must not contain control characters or |",
      ),
    CatalogModelDefinitionSchema,
  )
  .superRefine((map, ctx) => {
    if (Object.keys(map).length > 1_000)
      ctx.addIssue({
        code: "custom",
        message: "at most 1000 model definitions",
      });
  });
export type ModelDefinitionsMap = z.infer<typeof ModelDefinitionsMapSchema>;

const RegistryModelSchema = z
  .object({
    id: z.string().min(1), // canonical Opengeni product id
    upstreamModelId: z.string().min(1).optional(), // exact provider slug; defaults to id
    aliases: z.array(z.string().min(1)).optional(), // accepted input only; never sent upstream
    label: z.string().min(1).optional(), // display name; defaults to id
    shortLabel: z.string().min(1).max(64).optional(), // compact UI label; optional
    logoUrl: ModelLogoUrlSchema.optional(),
    contextWindowTokens: z.number().int().positive().optional(),
    effectiveContextWindowTokens: z.number().int().positive().optional(),
    autoCompactTokenLimit: z.number().int().positive().optional(),
    // Canonical model-facing function/tool-result policy. The runtime applies
    // the same 1.2x serialization allowance as Codex when materializing output.
    toolOutputTruncationTokens: z.number().int().positive().optional(),
    reasoningEffort: z.boolean().optional(), // legacy compatibility input/projection
    hostedWebSearch: z.boolean().optional(), // legacy compatibility input/projection
    hostedWebSearchContextSize: z.enum(["low", "medium", "high"]).optional(),
    capabilities: ModelCapabilitiesV1Schema.optional(),
    pricing: z.union([ModelPricingSchema, ModelPricingScheduleSchema]).optional(),
    // Claude Messages only: the model's output limit and wire features. Absent
    // keeps the compiled profile of the upstream model (CLAUDE_NATIVE_MODEL_PROFILES).
    maxOutputTokens: ModelDefinitionTokenCount.optional(),
    claude: ClaudeModelProtocolSchema.optional(),
    // A tenant's own live definition of this model (an organization's or a
    // workspace's custom model), applied over everything else. Set only by
    // Opengeni's connection overlays; catalog documents refuse it.
    definition: ModelDefinitionSchema.optional(),
    // Reference price of a model whose provider reports no cost (an Azure
    // deployment, an OpenAI-compatible endpoint): the catalogue model whose
    // list rate it shares, such as a deployment's base model, or its own
    // explicit rate, which wins. Usage estimates, spend limits and Insights
    // only: never debit authority or executable identity, so it is outside
    // the definition digest and changing it never strands an accepted turn.
    listPricingModelId: z.string().min(1).max(256).optional(),
    listPricing: ModelPricingSchema.optional(),
    // An Azure OpenAI deployment priced from `listPricingModelId`: how it is
    // deployed, which sets its rate (see `azureDeploymentPriceBps`). It wins
    // over the deployment type of the route's residency declaration; absent,
    // that declaration decides, and without one the deployment is priced as
    // Global Standard.
    listPricingAzureDeployment: z.enum(CONNECTED_MODEL_AZURE_DEPLOYMENTS).optional(),
    // Where this route processes data, overriding the provider's declaration.
    // Only operator registry providers may declare it; see docs/eu-only-inference.md.
    residency: ModelResidencyDeclaration.optional(),
    // The model on the same provider this one replaces (its id, alias or
    // upstream id): a model policy that includes newer models and allows that
    // model allows this one too. Policy metadata only, outside the definition
    // digest; see `policyPredecessorIdsForModel` for the boundaries it never
    // crosses.
    supersedes: ModelSupersedesSchema.optional(),
    // Reserved normalized contracts are derived by Opengeni in V1. Generic
    // registry JSON must not opt itself into workspace BYOK or reattribute cost.
    credentialSource: z.never().optional(),
    billing: z.never().optional(),
  })
  .superRefine((model, ctx) => {
    if (
      model.capabilities &&
      model.reasoningEffort !== undefined &&
      model.reasoningEffort !== model.capabilities.reasoning.runnable
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["reasoningEffort"],
        message: "legacy reasoningEffort must agree with capabilities.reasoning.runnable",
      });
    }
    if (
      model.capabilities &&
      model.hostedWebSearch !== undefined &&
      model.hostedWebSearch !== model.capabilities.hostedTools.webSearch.runnable
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["hostedWebSearch"],
        message:
          "legacy hostedWebSearch must agree with capabilities.hostedTools.webSearch.runnable",
      });
    }
  });

/** A non-built-in provider declared by the host via OPENGENI_MODEL_PROVIDERS_JSON. */
export const ClaudeSubscriptionIdentity = z
  .object({
    accountUuid: z.union([z.string().uuid(), z.literal("")]),
    deviceId: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type ClaudeSubscriptionIdentity = z.infer<typeof ClaudeSubscriptionIdentity>;
export const ClaudeSubscriptionCredential = z
  .object({
    version: z.literal(1),
    token: z.string().regex(/^sk-ant-oat[0-9]+-\S+$/),
    identity: ClaudeSubscriptionIdentity,
    oauth: z
      .object({
        refreshToken: z.string().min(1).max(16384),
        expiresAt: z.string().datetime(),
        scopes: z.array(z.string().min(1).max(256)).min(1).max(32),
      })
      .strict()
      .optional(),
  })
  .strict();
const AnthropicProviderOptions = z.object({
  identity: ClaudeSubscriptionIdentity.optional(),
  // Native connection provenance only; never included in Anthropic request bodies.
  credentialBinding: z
    .object({
      connectionId: z.string().uuid(),
      credentialVersion: z.number().int().positive(),
    })
    .strict()
    .optional(),
  auth: z.enum(["api-key", "oauth"]).default("api-key"),
  cacheTtl: z.enum(["5m", "1h", "off"]).default("5m"),
  maxOutputTokens: z.number().int().positive().default(32000),
  streamIdleTimeoutMs: z.number().int().positive().default(600000),
  /**
   * An organization's several Anthropic API keys, for its Anthropic API
   * connection only: the keys that still have credits, the connection's own
   * key first. Each session keeps one of them (`anthropicApiKeyOrder`).
   * Absent when the organization has one key, which is then `apiKey` alone.
   * The ids are non-secret member ids.
   */
  apiKeys: z
    .array(z.object({ id: z.string().min(1).max(64), apiKey: z.string().min(1) }).strict())
    .max(64)
    .optional(),
});

/**
 * How an organization Azure OpenAI route signs in with Microsoft Entra ID
 * instead of an `api-key`: the organization's own app registration and its
 * client secret, or this deployment's identity (only when the operator
 * enabled it). The runtime turns it into a bearer token per request.
 */
export const AzureEntraProviderCredential = z.discriminatedUnion("source", [
  z
    .object({
      source: z.literal("client_secret"),
      tenantId: z.string().min(1),
      clientId: z.string().min(1),
      clientSecret: z.string().min(1),
    })
    .strict(),
  z.object({ source: z.literal("deployment_identity") }).strict(),
]);
export type AzureEntraProviderCredential = z.infer<typeof AzureEntraProviderCredential>;

/** An Amazon Bedrock route: SigV4 with the AWS SDK default credential chain. */
const BedrockProviderOptions = z
  .object({
    region: z.string().min(1),
    attributionRoleArn: z.string().min(1).optional(),
  })
  .strict();

const RegistryProviderSchema = z
  .object({
    kind: RegistryProviderKind.default("api-key"),
    id: z.string().min(1).regex(registryId), // stable provider id, e.g. "fireworks"
    label: z.string().min(1).optional(),
    api: ModelProviderApi.default("chat"),
    anthropic: AnthropicProviderOptions.optional(),
    // Native Claude Messages on Amazon Bedrock; set only by OPENGENI_BEDROCK_*.
    bedrock: BedrockProviderOptions.optional(),
    // Generic OpenAI-compatible stream silence bound; overrides the deployment
    // `modelStreamIdleTimeoutMs` for this provider only.
    streamIdleTimeoutMs: z
      .number()
      .int()
      .positive()
      .max(24 * 60 * 60_000)
      .optional(),
    streamProgressTimeoutMs: z
      .number()
      .int()
      .positive()
      .max(24 * 60 * 60_000)
      .optional(),
    wireProfile: ModelProviderWireProfile.default("openai"),
    baseUrl: z.string().url(),
    apiKey: z.string().optional(), // inline key (pragmatic) ...
    apiKeyEnv: z.string().optional(), // ... OR name of the env var holding the key (preferred)
    // Organization Azure OpenAI only: Microsoft Entra ID instead of a key.
    azureEntra: AzureEntraProviderCredential.optional(),
    // A workspace's or organization's own OpenAI-compatible endpoint only:
    // the header that carries `apiKey`. Omitted means `Authorization: Bearer`.
    compatibleAuthHeader: CompatibleModelAuthHeader.optional(),
    defaultQuery: z.record(z.string(), z.string()).optional(),
    defaultHeaders: z.record(z.string(), z.string()).optional(),
    publicDefaultQueryNames: z.array(z.string().min(1)).optional(),
    publicDefaultHeaderNames: z.array(z.string().min(1)).optional(),
    // Where this provider's models process data unless a model overrides it.
    residency: ModelResidencyDeclaration.optional(),
    // V1 derives these from provider kind. Workspace BYOK is deliberately not a
    // registry switch and requires a separately reviewed encrypted broker.
    credentialSource: z.never().optional(),
    billing: z.never().optional(),
    models: z.array(RegistryModelSchema).min(1),
  })
  .superRefine((provider, ctx) => {
    provider.models.forEach((model, index) => {
      if (model.hostedWebSearchContextSize === undefined) return;
      const hostedSearchEnabled =
        model.capabilities?.hostedTools.webSearch.runnable ?? model.hostedWebSearch ?? false;
      if (provider.api !== "responses" || !hostedSearchEnabled) {
        ctx.addIssue({
          code: "custom",
          path: ["models", index, "hostedWebSearchContextSize"],
          message:
            "hostedWebSearchContextSize requires a Responses route with hosted web search enabled",
        });
      }
    });
    if (!operatorDeclaresResidency(provider.kind)) {
      if (provider.residency !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["residency"],
          message: `${provider.kind} providers use a reviewed built-in residency rule and cannot declare their own`,
        });
      }
      provider.models.forEach((model, index) => {
        if (model.residency !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["models", index, "residency"],
            message: `${provider.kind} providers use a reviewed built-in residency rule and cannot declare their own`,
          });
        }
      });
    }
    if (
      provider.compatibleAuthHeader !== undefined &&
      provider.kind !== "direct-compatible-workspace" &&
      provider.kind !== "direct-compatible-organization"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["compatibleAuthHeader"],
        message: "only a workspace's or organization's own OpenAI-compatible endpoint sets this",
      });
    }
    if (provider.azureEntra !== undefined) {
      if (provider.kind !== "direct-azure-organization") {
        ctx.addIssue({
          code: "custom",
          path: ["azureEntra"],
          message: "only organization Azure OpenAI providers sign in with Microsoft Entra ID",
        });
      }
      if (provider.apiKey !== undefined || provider.apiKeyEnv !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["azureEntra"],
          message: "a provider signs in with Microsoft Entra ID or a key, not both",
        });
      }
    }
    if (provider.kind !== "anonymous") {
      return;
    }
    if (provider.apiKey !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["apiKey"],
        message: "anonymous providers must not declare apiKey",
      });
    }
    if (provider.apiKeyEnv !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["apiKeyEnv"],
        message: "anonymous providers must not declare apiKeyEnv",
      });
    }
    if (provider.defaultHeaders !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["defaultHeaders"],
        message: "anonymous providers must not declare defaultHeaders",
      });
    }
    if (provider.defaultQuery !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["defaultQuery"],
        message: "anonymous providers must not declare defaultQuery",
      });
    }
    if (provider.publicDefaultHeaderNames !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["publicDefaultHeaderNames"],
        message: "anonymous providers must not declare publicDefaultHeaderNames",
      });
    }
    if (provider.publicDefaultQueryNames !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["publicDefaultQueryNames"],
        message: "anonymous providers must not declare publicDefaultQueryNames",
      });
    }
  });
export type RegistryProvider = z.infer<typeof RegistryProviderSchema>;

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

const RESERVED_MODEL_PROVIDER_IDS = new Set<string>([
  "openai",
  "azure",
  CODEX_PROVIDER_ID,
  XAI_SUBSCRIPTION_PROVIDER_ID,
  OPENGENI_GATEWAY_PROVIDER_ID,
  ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID,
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

export const ModelCostClass = z.enum(["free", "credits"]);
export type ModelCostClass = z.infer<typeof ModelCostClass>;

export const ConfiguredModelCostClass = z.enum([
  "free",
  "credits",
  "subscription",
  "workspace",
  "organization",
]);
export type ConfiguredModelCostClass = z.infer<typeof ConfiguredModelCostClass>;

const ModelNote = z
  .string()
  .max(500)
  .refine((value) => !/[\r\n|]/u.test(value), {
    message: "model notes must not contain newlines or the | field separator",
  });

/**
 * Parse settings JSON (model providers, pricing, cost policy) once per raw
 * text. These are re-read on every model call and their schema validation is
 * the expensive part. Each call still gets its own deep copy, so a caller
 * that changes its result cannot affect another caller. A failure is never
 * cached: invalid text throws afresh, with the parser's own error, every time.
 * Only plain data is kept (what JSON text parses to); anything else is parsed
 * on every call as before.
 */
function memoizedSettingsJson<T>(parse: (raw: string) => T, raw: string): T {
  if (typeof raw !== "string") return parse(raw);
  let parsed = settingsJsonParseCaches.get(parse) as Map<string, T> | undefined;
  if (!parsed) {
    parsed = new Map<string, T>();
    settingsJsonParseCaches.set(parse, parsed);
  }
  const known = parsed.get(raw);
  if (known !== undefined) {
    // Refresh recency; the least recently used text is evicted first.
    parsed.delete(raw);
    parsed.set(raw, known);
    return copyPlainData(known, new Map(), false) as T;
  }
  const value = parse(raw);
  const retained = copyPlainData(value, new Map(), true);
  if (retained === NOT_PLAIN_DATA) return value;
  parsed.set(raw, retained as T);
  if (parsed.size > SETTINGS_JSON_PARSE_CACHE_ENTRIES) {
    parsed.delete(parsed.keys().next().value!);
  }
  return value;
}

const NOT_PLAIN_DATA: unique symbol = Symbol("not plain data");

/**
 * Deep copy of ordinary objects with writable, configurable, enumerable data
 * properties, dense arrays and primitives, keeping shared references shared.
 * When `check` is set, returns NOT_PLAIN_DATA for anything else (a class
 * instance, accessor, function, symbol, sparse array); a value that passed
 * the check once and was never handed out is copied without it.
 */
function copyPlainData(value: unknown, copies: Map<object, unknown>, check: boolean): unknown {
  if (typeof value === "function" || typeof value === "symbol") return NOT_PLAIN_DATA;
  if (typeof value !== "object" || value === null) return value;
  const known = copies.get(value);
  if (known !== undefined) return known;
  if (Array.isArray(value)) {
    if (check && Object.getPrototypeOf(value) !== Array.prototype) return NOT_PLAIN_DATA;
    const out: unknown[] = new Array(value.length);
    copies.set(value, out);
    for (let index = 0; index < value.length; index += 1) {
      if (check && !Object.hasOwn(value, index)) return NOT_PLAIN_DATA;
      const entry = copyPlainData(value[index], copies, check);
      if (entry === NOT_PLAIN_DATA) return NOT_PLAIN_DATA;
      out[index] = entry;
    }
    if (check && Reflect.ownKeys(value).length !== value.length + 1) return NOT_PLAIN_DATA;
    return out;
  }
  if (check && Object.getPrototypeOf(value) !== Object.prototype) return NOT_PLAIN_DATA;
  const out: Record<string, unknown> = {};
  copies.set(value, out);
  const keys = check ? Reflect.ownKeys(value) : Object.keys(value);
  for (const key of keys) {
    if (check) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (
        typeof key !== "string" ||
        !("value" in descriptor) ||
        !descriptor.enumerable ||
        !descriptor.writable ||
        !descriptor.configurable
      )
        return NOT_PLAIN_DATA;
    }
    const entry = copyPlainData((value as Record<string, unknown>)[key as string], copies, check);
    if (entry === NOT_PLAIN_DATA) return NOT_PLAIN_DATA;
    if (key === "__proto__")
      Object.defineProperty(out, key, {
        value: entry,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    else out[key as string] = entry;
  }
  return out;
}

export function parseModelCostPolicyJson(raw: string): Record<string, ModelCostClass> {
  return memoizedSettingsJson(parseModelCostPolicyJsonOnce, raw);
}

function parseModelCostPolicyJsonOnce(raw: string): Record<string, ModelCostClass> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`OPENGENI_MODEL_COST_POLICY_JSON must be valid JSON: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  return z.record(z.string().min(1), ModelCostClass).parse(parsed);
}

export function parseModelNotesJson(raw: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`OPENGENI_MODEL_NOTES_JSON must be valid JSON: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  return z.record(z.string().min(1), ModelNote).parse(parsed);
}

/** Alias → canonical id per effective OpenRouter catalog, keyed by its source text. */
const openRouterAliasRenames = new Map<string, Map<string, string>>();

function openRouterAliasRenamesFor(settings: Settings): Map<string, string> {
  const sourceKey =
    settings.resolvedOpenRouterModelsJson !== undefined
      ? `resolved:${settings.resolvedOpenRouterModelsJson}`
      : `managed:${settings.modelCatalogSource === "code" ? (settings.managedModelsJson ?? "") : ""}`;
  const known = openRouterAliasRenames.get(sourceKey);
  if (known) return known;
  const models = configuredOpenRouterCatalogModels(settings);
  const canonical = new Set(
    models.flatMap((model) => [
      `${OPENROUTER_MODEL_ID_PREFIX}${model.upstreamModelId}`,
      workspaceOpenRouterProductId(model.upstreamModelId),
    ]),
  );
  const renames = new Map<string, string>();
  for (const model of models) {
    for (const alias of model.aliases) {
      const pairs = [
        [alias, `${OPENROUTER_MODEL_ID_PREFIX}${model.upstreamModelId}`],
        [workspaceOpenRouterProductId(alias), workspaceOpenRouterProductId(model.upstreamModelId)],
      ] as const;
      // An id the catalog still lists as a model of its own keeps its entries.
      for (const [from, to] of pairs) if (!canonical.has(from)) renames.set(from, to);
    }
  }
  if (openRouterAliasRenames.size >= 16) openRouterAliasRenames.clear();
  openRouterAliasRenames.set(sourceKey, renames);
  return renames;
}

/**
 * Saved per-model settings keep working when the catalog replaces a model: an
 * entry under an alias of a model in the effective OpenRouter catalog applies
 * to that model, and an entry under the model's own id wins.
 */
function withCatalogAliasesResolved<T>(
  settings: Settings,
  entries: Record<string, T>,
): Record<string, T> {
  if (!Object.keys(entries).some((key) => key.includes(OPENROUTER_MODEL_ID_PREFIX))) {
    return entries;
  }
  const renamed = openRouterAliasRenamesFor(settings);
  if (!Object.keys(entries).some((key) => renamed.has(key))) return entries;
  const out: Record<string, T> = Object.create(null);
  for (const [key, value] of Object.entries(entries)) if (!renamed.has(key)) out[key] = value;
  for (const [key, value] of Object.entries(entries)) {
    const successor = renamed.get(key);
    if (successor && !Object.hasOwn(out, successor)) out[successor] = value;
  }
  return { ...out };
}

/** The deployment's cost policy, with entries under catalog aliases moved to their model. */
export function configuredModelCostPolicy(settings: Settings): Record<string, ModelCostClass> {
  return withCatalogAliasesResolved(
    settings,
    parseModelCostPolicyJson(settings.modelCostPolicyJson),
  );
}

/**
 * The deployment's model notes. Given the full settings, entries under
 * catalog aliases move to their model; given only `modelNotesJson`, they are
 * returned as saved.
 */
export function configuredModelNotes(
  settings: Pick<Settings, "modelNotesJson"> | Settings,
): Record<string, string> {
  const notes = parseModelNotesJson(settings.modelNotesJson);
  return "modelCatalogSource" in settings ? withCatalogAliasesResolved(settings, notes) : notes;
}

export const GatewayCatalogModel = z
  .object({
    productId: z.string().min(1),
    workspaceProductId: z.string().min(1).startsWith(WORKSPACE_GATEWAY_MODEL_ID_PREFIX),
    upstreamModelId: z.string().min(1),
    label: z.string().min(1),
    shortLabel: z.string().min(1).max(64).optional(),
    logoUrl: ModelLogoUrlSchema.optional(),
    providers: z.array(z.string().min(1)).min(1),
    /** The `upstreamModelId` of the curated model this one replaces (see `RegistryModelSchema`). */
    supersedes: ModelSupersedesSchema.optional(),
    implicitCaching: z.boolean().default(false),
    vision: z.boolean().default(false),
    inputFileMediaTypes: z.array(z.string().min(1)).default([]),
    contextWindowTokens: z.number().int().positive().default(1_000_000),
    effectiveContextWindowTokens: z.number().int().positive().default(900_000),
    autoCompactTokenLimit: z.number().int().positive().default(850_000),
    pricing: z.union([ModelPricingSchema, ModelPricingScheduleSchema]).optional(),
    credentialSource: z.never().optional(),
    billing: z.never().optional(),
    apiKey: z.never().optional(),
  })
  .strict();
export type GatewayCatalogModel = z.infer<typeof GatewayCatalogModel>;

export const OpenRouterCatalogModel = z
  .object({
    upstreamModelId: z.string().min(1).endsWith(":free"),
    label: z.string().min(1),
    shortLabel: z.string().min(1).max(64).optional(),
    logoUrl: ModelLogoUrlSchema.optional(),
    aliases: z.array(z.string().min(1)).default([]),
    /** The `upstreamModelId` of the curated model this one replaces (see `RegistryModelSchema`). */
    supersedes: ModelSupersedesSchema.optional(),
    capabilities: ModelCapabilitiesV1Schema,
    contextWindowTokens: z.number().int().positive().optional(),
    effectiveContextWindowTokens: z.number().int().positive().optional(),
    autoCompactTokenLimit: z.number().int().positive().optional(),
    toolOutputTruncationTokens: z.number().int().positive().optional(),
    credentialSource: z.never().optional(),
    billing: z.never().optional(),
    pricing: z.never().optional(),
    apiKey: z.never().optional(),
  })
  .strict();
export type OpenRouterCatalogModel = z.infer<typeof OpenRouterCatalogModel>;

/**
 * One reviewed Opper route. `upstreamModelId` is Opper's exact catalogue id:
 * a bare upstream name is a pool (Opper picks the serving provider), while a
 * `provider/model` id pins one route and region. Curated entries pin a route.
 * Code-defined entries may carry a reviewed price; database documents may not.
 */
export const OpperCatalogModel = z
  .object({
    upstreamModelId: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:-]*)*$/u),
    label: z.string().min(1),
    shortLabel: z.string().min(1).max(64).optional(),
    logoUrl: ModelLogoUrlSchema.optional(),
    aliases: z.array(z.string().min(1)).default([]),
    /** The `upstreamModelId` of the curated model this one replaces (see `RegistryModelSchema`). */
    supersedes: ModelSupersedesSchema.optional(),
    capabilities: ModelCapabilitiesV1Schema,
    contextWindowTokens: z.number().int().positive().optional(),
    effectiveContextWindowTokens: z.number().int().positive().optional(),
    autoCompactTokenLimit: z.number().int().positive().optional(),
    toolOutputTruncationTokens: z.number().int().positive().optional(),
    /** Opper's advertised `max_output_tokens` for this route. Sent as
     * `max_tokens` on every Chat request that does not set its own, because
     * Opper otherwise caps output at 4,096 tokens, which hidden reasoning can
     * exhaust before any answer. Must not exceed the route's real limit:
     * Opper rejects (400), it does not clamp. */
    maxOutputTokens: z.number().int().positive().optional(),
    pricing: z.union([ModelPricingSchema, ModelPricingScheduleSchema]).optional(),
    credentialSource: z.never().optional(),
    billing: z.never().optional(),
    apiKey: z.never().optional(),
  })
  .strict();
export type OpperCatalogModel = z.infer<typeof OpperCatalogModel>;

const DeploymentRegistryBaseUrl = z
  .string()
  .url()
  .superRefine((value, context) => {
    const url = new URL(value);
    if (url.username || url.password) {
      context.addIssue({
        code: "custom",
        message: "database catalog provider baseUrl must not contain userinfo",
      });
    }
    if (url.search) {
      context.addIssue({
        code: "custom",
        message: "database catalog provider baseUrl must not contain a query",
      });
    }
    if (url.hash) {
      context.addIssue({
        code: "custom",
        message: "database catalog provider baseUrl must not contain a fragment",
      });
    }
  });

const DeploymentRegistryProviderKind = z.enum(["api-key", "anonymous"]);

const DeploymentRegistryModelSchema = RegistryModelSchema.safeExtend({
  pricing: z.never().optional(),
  listPricingModelId: z.never().optional(),
  listPricing: z.never().optional(),
  listPricingAzureDeployment: z.never().optional(),
  definition: z.never().optional(),
}).strict();

const DeploymentRegistryProviderSchema = RegistryProviderSchema.safeExtend({
  kind: DeploymentRegistryProviderKind.default("api-key"),
  baseUrl: DeploymentRegistryBaseUrl,
  models: z.array(DeploymentRegistryModelSchema).min(1),
  apiKey: z.never().optional(),
  apiKeyEnv: z.never().optional(),
  defaultHeaders: z.never().optional(),
  defaultQuery: z.never().optional(),
  publicDefaultHeaderNames: z.never().optional(),
  publicDefaultQueryNames: z.never().optional(),
}).strict();

const DeploymentGatewayCatalogModelSchema = GatewayCatalogModel.safeExtend({
  pricing: z.never().optional(),
}).strict();

const DeploymentOpperCatalogModelSchema = OpperCatalogModel.safeExtend({
  pricing: z.never().optional(),
}).strict();

const CodexCatalogModelSchema = RegistryModelSchema.safeExtend({
  retired: z.boolean().optional(),
  id: z.string().regex(/^codex\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
  upstreamModelId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
  capabilities: ModelCapabilitiesV1Schema,
  pricing: z.never().optional(),
  residency: z.never().optional(),
  definition: z.never().optional(),
  maxOutputTokens: z.never().optional(),
  claude: z.never().optional(),
})
  .strict()
  .superRefine((model, context) => {
    if (model.id !== `${CODEX_MODEL_ID_PREFIX}${model.upstreamModelId}`) {
      context.addIssue({
        code: "custom",
        path: ["id"],
        message: "Codex product id must match its upstream model slug",
      });
    }
  })
  .transform((model) => ({
    ...model,
    capabilities: reviewedCodexCatalogCapabilities(model.upstreamModelId, model.capabilities),
  }));

export const ModelCatalogDocument = z
  .object({
    schemaVersion: z.literal(1),
    /** Canonical deployment default. Omission preserves the V1 first-built-in
     * fallback for existing documents; operators should set this explicitly
     * when cutting over a registry or connected-subscription default. */
    defaultModel: z.string().min(1).optional(),
    builtInModels: z.array(z.string().min(1)),
    registryProviders: z.array(DeploymentRegistryProviderSchema).default([]),
    codexModels: z.array(CodexCatalogModelSchema).optional(),
    gatewayModels: z.array(DeploymentGatewayCatalogModelSchema).default([]),
    openrouterModels: z.array(OpenRouterCatalogModel).default([]),
    /** Reviewed paid Opper routes. Membership only: price comes from Opper's
     * per-response reported cost, with the reviewed code snapshot (or
     * OPENGENI_MODEL_PRICING_JSON) as fallback/validation, never here. */
    opperModels: z.array(DeploymentOpperCatalogModelSchema).default([]),
    /**
     * Live definitions of models any provider offers, by product id or
     * `claude/<upstream id>`: limits, efforts, capabilities, Claude wire
     * features, labels and price. Each wins over the compiled profile.
     * Definitions add no membership; a key no model uses is inert.
     */
    modelDefinitions: ModelDefinitionsMapSchema.default({}),
    modelNotes: z.record(z.string().min(1), ModelNote).default({}),
    billing: z.never().optional(),
    enabled: z.never().optional(),
    apiKey: z.never().optional(),
    bands: z.never().optional(),
  })
  .strict()
  .superRefine((document, context) => {
    if (document.builtInModels.length === 0 && !document.defaultModel) {
      context.addIssue({
        code: "custom",
        path: ["defaultModel"],
        message: "catalogs without built-in models require an explicit default model",
      });
    }
    const productIds = new Set<string>();
    const providerIds = new Set<string>();
    const gatewayUpstreamIds = new Set<string>();
    const add = (id: string, path: Array<string | number>): void => {
      if (/[\u000A\u000D|]/u.test(id)) {
        context.addIssue({
          code: "custom",
          path,
          message: "catalog product ids must not contain newlines or the | field separator",
        });
      }
      if (productIds.has(id)) {
        context.addIssue({
          code: "custom",
          path,
          message: `duplicate product id ${id}`,
        });
      }
      productIds.add(id);
    };
    document.builtInModels.forEach((id, index) => add(id, ["builtInModels", index]));
    document.codexModels?.forEach((model, index) => add(model.id, ["codexModels", index, "id"]));
    if (
      document.codexModels?.some((model) => model.retired && model.id === document.defaultModel)
    ) {
      context.addIssue({
        code: "custom",
        path: ["defaultModel"],
        message: "a retired model cannot be the deployment default",
      });
    }
    document.registryProviders.forEach((provider, providerIndex) => {
      if (
        RESERVED_MODEL_PROVIDER_IDS.has(provider.id) ||
        isDirectModelProviderId(provider.id) ||
        provider.id.startsWith(ORGANIZATION_COMPATIBLE_PROVIDER_ID_PREFIX)
      ) {
        context.addIssue({
          code: "custom",
          path: ["registryProviders", providerIndex, "id"],
          message: `provider id ${provider.id} is reserved for a reviewed Opengeni provider`,
        });
      }
      if (providerIds.has(provider.id)) {
        context.addIssue({
          code: "custom",
          path: ["registryProviders", providerIndex, "id"],
          message: `duplicate provider id ${provider.id}`,
        });
      }
      providerIds.add(provider.id);
      provider.models.forEach((model, modelIndex) =>
        add(model.id, ["registryProviders", providerIndex, "models", modelIndex, "id"]),
      );
    });
    document.gatewayModels.forEach((model, index) => {
      if (gatewayUpstreamIds.has(model.upstreamModelId)) {
        context.addIssue({
          code: "custom",
          path: ["gatewayModels", index, "upstreamModelId"],
          message: `duplicate Gateway upstream model id ${model.upstreamModelId}`,
        });
      }
      gatewayUpstreamIds.add(model.upstreamModelId);
      add(model.productId, ["gatewayModels", index, "productId"]);
      add(model.workspaceProductId, ["gatewayModels", index, "workspaceProductId"]);
    });
    document.openrouterModels.forEach((model, index) =>
      add(`${OPENROUTER_MODEL_ID_PREFIX}${model.upstreamModelId}`, [
        "openrouterModels",
        index,
        "upstreamModelId",
      ]),
    );
    document.opperModels.forEach((model, index) =>
      add(`${OPPER_MODEL_ID_PREFIX}${model.upstreamModelId}`, [
        "opperModels",
        index,
        "upstreamModelId",
      ]),
    );
    if (document.defaultModel && /[\u000A\u000D|]/u.test(document.defaultModel)) {
      context.addIssue({
        code: "custom",
        path: ["defaultModel"],
        message: "catalog default model must not contain newlines or the | field separator",
      });
    }
    if (
      document.defaultModel &&
      !productIds.has(document.defaultModel) &&
      !(
        document.codexModels === undefined &&
        document.defaultModel.startsWith(CODEX_MODEL_ID_PREFIX)
      ) &&
      !document.defaultModel.startsWith(XAI_SUBSCRIPTION_MODEL_ID_PREFIX) &&
      !document.defaultModel.startsWith(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX)
    ) {
      context.addIssue({
        code: "custom",
        path: ["defaultModel"],
        message:
          "catalog default model must reference deployment catalog membership or a connected-subscription product",
      });
    }
    for (const productId of Object.keys(document.modelNotes)) {
      if (!productIds.has(productId)) {
        context.addIssue({
          code: "custom",
          path: ["modelNotes", productId],
          message: "model note references a product id outside the deployment catalog",
        });
      }
    }
  });
export type ModelCatalogDocument = z.infer<typeof ModelCatalogDocument>;

export function parseModelCatalogDocument(value: unknown): ModelCatalogDocument {
  return ModelCatalogDocument.parse(value);
}

/**
 * The catalog document as the upsert stores it. Releases before live model
 * definitions parse the stored document strictly and fail closed, readiness
 * included, on a key they don't know. So an empty `modelDefinitions` is left
 * out: a catalog that uses no live definition (no `modelDefinitions` entry
 * and no registry-model `maxOutputTokens` or `claude`) stays readable by them
 * during a mixed-version rollout or after a rollback, and re-storing a
 * catalog they wrote leaves it unchanged. Readers default the absent map to
 * `{}`. Give any later defaulted key the same treatment.
 */
export function modelCatalogStorageDocument(
  document: ModelCatalogDocument,
): Omit<ModelCatalogDocument, "modelDefinitions"> &
  Partial<Pick<ModelCatalogDocument, "modelDefinitions">> {
  if (Object.keys(document.modelDefinitions).length > 0) return document;
  const { modelDefinitions: _empty, ...stored } = document;
  return stored;
}

type ResidencyDeclaringProvider = {
  id: string;
  kind: RegistryProviderKind | InternalRegistryProvider["kind"];
  baseUrl?: string | undefined;
  residency?: z.output<typeof ModelResidencyDeclaration> | undefined;
  models: readonly {
    id: string;
    upstreamModelId?: string | undefined;
    residency?: z.output<typeof ModelResidencyDeclaration> | undefined;
  }[];
};

/**
 * EU claims an operator provider's own routes contradict (see
 * `modelResidencyRouteProblems`), one message per model. Strict for the host
 * environment and the catalog upsert; a stored database document is never
 * refused for it, its routes become unknown instead.
 */
export function registryProviderResidencyRouteProblems(
  provider: ResidencyDeclaringProvider,
): string[] {
  if (!operatorDeclaresResidency(provider.kind)) return [];
  return provider.models.flatMap((model) => {
    const declared = model.residency ?? provider.residency;
    if (!declared) return [];
    return modelResidencyRouteProblems(declared, {
      upstreamModelId: model.upstreamModelId ?? model.id,
      baseUrl: provider.baseUrl,
    }).map((problem) => `${provider.id} model ${model.id}: ${problem.message}`);
  });
}

function residencyClaimKey(
  declaration: z.output<typeof ModelResidencyDeclaration> | undefined,
): string | null {
  return declaration ? canonicalJson(modelResidencyClaim(declaration)) : null;
}

/** Whether a database provider makes the same residency claim as its host transport, per model. */
function databaseResidencyAgreesWithHost(
  provider: ResidencyDeclaringProvider,
  host: ResidencyDeclaringProvider,
): boolean {
  const hostModels = new Map(host.models.map((model) => [model.id, model]));
  return provider.models.every(
    (model) =>
      residencyClaimKey(model.residency ?? provider.residency) ===
      residencyClaimKey(hostModels.get(model.id)?.residency ?? host.residency),
  );
}

function withoutResidency<T extends ResidencyDeclaringProvider>(provider: T): T {
  const { residency: _residency, ...rest } = provider;
  return {
    ...rest,
    models: provider.models.map(({ residency: _modelResidency, ...model }) => model),
  } as unknown as T;
}

const warnedCatalogResidency = new Set<string>();

function warnCatalogResidencyOnce(key: string, message: string): void {
  if (warnedCatalogResidency.has(key)) return;
  warnedCatalogResidency.add(key);
  console.warn(message);
}

/**
 * Residency problems the catalog upsert refuses: a database provider whose
 * claim differs from its host transport, and EU claims the route contradicts.
 * At runtime the same problems only make the affected routes unknown.
 */
export function modelCatalogResidencyProblems(settings: Settings, rawDocument: unknown): string[] {
  const document = parseModelCatalogDocument(rawDocument);
  const hostProviders = new Map(
    parseModelProvidersJson(settings.modelProvidersJson).map((provider) => [provider.id, provider]),
  );
  return document.registryProviders.flatMap((provider) => {
    const problems = registryProviderResidencyRouteProblems(provider);
    const host = hostProviders.get(provider.id);
    if (provider.kind === "api-key" && host && !databaseResidencyAgreesWithHost(provider, host)) {
      problems.push(
        `${provider.id}: the residency claim differs from its host-authorized transport (OPENGENI_MODEL_PROVIDERS_JSON)`,
      );
    }
    return problems;
  });
}

function deploymentRegistryProvidersWithHostCredentials(
  settings: Settings,
  providers: readonly z.infer<typeof DeploymentRegistryProviderSchema>[],
): RegistryProvider[] {
  const hostProviders = new Map(
    parseModelProvidersJson(settings.modelProvidersJson).map((provider) => [provider.id, provider]),
  );
  return providers.map((provider) => {
    if (provider.kind !== "api-key") {
      // An anonymous database provider owns its endpoint and residency; an
      // EU claim its route contradicts makes its routes unknown.
      const problems = registryProviderResidencyRouteProblems(provider);
      if (problems.length === 0) return provider;
      warnCatalogResidencyOnce(
        `route:${provider.id}:${canonicalJson(problems)}`,
        `database model catalog provider ${provider.id} has residency claims its route contradicts; its routes are treated as unknown: ${problems.join("; ")}`,
      );
      return withoutResidency(provider);
    }
    const host = hostProviders.get(provider.id);
    if (!host || host.kind !== "api-key") {
      throw new Error(
        `database model catalog provider ${provider.id} has no matching host-authorized api-key transport`,
      );
    }
    const transportIdentity = (candidate: typeof provider | RegistryProvider) => ({
      kind: candidate.kind,
      baseUrl: candidate.baseUrl,
      api: candidate.api,
      wireProfile: candidate.wireProfile,
    });
    if (canonicalJson(transportIdentity(provider)) !== canonicalJson(transportIdentity(host))) {
      throw new Error(
        `database model catalog provider ${provider.id} does not match its host-authorized transport`,
      );
    }
    // Where the transport processes data is part of the transport, so the
    // host configuration that owns the endpoint supplies it. The database
    // document must make the same claim (geography, deployment type and
    // regions) for every listed model; evidence and dates come from the host.
    // A one-sided or different claim makes this provider's routes unknown, so
    // never EU, without failing the rest of the catalog.
    const hostModels = new Map(host.models.map((model) => [model.id, model]));
    const residencyAgrees = databaseResidencyAgreesWithHost(provider, host);
    if (!residencyAgrees) {
      warnCatalogResidencyOnce(
        `claim:${provider.id}:${canonicalJson(
          provider.models.map((model) => residencyClaimKey(model.residency ?? provider.residency)),
        )}`,
        `database model catalog provider ${provider.id} does not make the same residency claim as its host-authorized transport; its routes are treated as unknown`,
      );
    }
    const { residency: _databaseResidency, ...providerWithoutResidency } = provider;
    return {
      ...providerWithoutResidency,
      ...(residencyAgrees && host.residency !== undefined ? { residency: host.residency } : {}),
      models: provider.models.map(({ residency: _modelResidency, ...model }) => {
        const hostResidency = hostModels.get(model.id)?.residency;
        return residencyAgrees && hostResidency !== undefined
          ? { ...model, residency: hostResidency }
          : model;
      }),
      ...(host.defaultHeaders === undefined ? {} : { defaultHeaders: host.defaultHeaders }),
      ...(host.defaultQuery === undefined ? {} : { defaultQuery: host.defaultQuery }),
      ...(host.publicDefaultHeaderNames === undefined
        ? {}
        : { publicDefaultHeaderNames: host.publicDefaultHeaderNames }),
      ...(host.publicDefaultQueryNames === undefined
        ? {}
        : { publicDefaultQueryNames: host.publicDefaultQueryNames }),
      ...(host.apiKey === undefined ? {} : { apiKey: host.apiKey }),
      ...(host.apiKeyEnv === undefined ? {} : { apiKeyEnv: host.apiKeyEnv }),
    };
  });
}

/** Pure secret-free database catalog overlay. getSettings remains env-only. */
/**
 * OPENGENI_MANAGED_MODELS_JSON: the managed-provider slice of a catalog
 * document for code catalog mode. Each present array uses the database
 * document's exact strict entry schema (so no entry may carry `pricing`,
 * credentials, or billing) and replaces that provider's reviewed code table;
 * an omitted array keeps it. Price authority stays with provider-reported
 * cost (Gateway/Opper), the reviewed code snapshot, and
 * OPENGENI_MODEL_PRICING_JSON, which boot validation requires for every
 * credits-billed product without a reviewed price.
 *
 * `modelDefinitions` carries the deployment's live model definitions (see
 * CatalogModelDefinitionSchema). A definition's `pricing` is operator
 * authority like OPENGENI_MODEL_PRICING_JSON: it prices the model it names.
 */
export const ManagedModelsOverride = z
  .object({
    gatewayModels: z.array(DeploymentGatewayCatalogModelSchema).optional(),
    openrouterModels: z.array(OpenRouterCatalogModel).optional(),
    opperModels: z.array(DeploymentOpperCatalogModelSchema).optional(),
    modelDefinitions: ModelDefinitionsMapSchema.optional(),
  })
  .strict()
  .superRefine((override, context) => {
    const unique = (
      key: "gatewayModels" | "openrouterModels" | "opperModels",
      ids: (model: { upstreamModelId: string }) => string[],
    ) => {
      const seen = new Set<string>();
      (override[key] ?? []).forEach((model, index) => {
        for (const id of ids(model)) {
          if (seen.has(id)) {
            context.addIssue({
              code: "custom",
              path: [key, index, "upstreamModelId"],
              message: `duplicate ${key} model id ${id}`,
            });
          }
          seen.add(id);
        }
      });
    };
    unique("gatewayModels", (model) => {
      const gateway = model as GatewayCatalogModel;
      return [gateway.upstreamModelId, gateway.productId, gateway.workspaceProductId];
    });
    unique("openrouterModels", (model) => [
      model.upstreamModelId,
      ...(model as OpenRouterCatalogModel).aliases,
    ]);
    unique("opperModels", (model) => [
      model.upstreamModelId,
      ...(model as OpperCatalogModel).aliases,
    ]);
  });
export type ManagedModelsOverride = z.infer<typeof ManagedModelsOverride>;

const parsedManagedModelsJson = new Map<string, ManagedModelsOverride>();

/** Parse and validate OPENGENI_MANAGED_MODELS_JSON (memoized per raw value). */
export function parseManagedModelsJson(raw: string): ManagedModelsOverride {
  const cached = parsedManagedModelsJson.get(raw);
  if (cached) return cached;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new Error("OPENGENI_MANAGED_MODELS_JSON must be valid JSON", {
      cause: error,
    });
  }
  const result = ManagedModelsOverride.safeParse(json);
  if (!result.success) {
    throw new Error(
      `OPENGENI_MANAGED_MODELS_JSON is invalid: ${result.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  if (parsedManagedModelsJson.size > 16) parsedManagedModelsJson.clear();
  parsedManagedModelsJson.set(raw, result.data);
  return result.data;
}

/** The code-mode managed model override; always empty in database mode. */
function codeModeManagedModels(settings: Settings): ManagedModelsOverride {
  if (settings.modelCatalogSource !== "code" || !settings.managedModelsJson?.trim()) return {};
  return parseManagedModelsJson(settings.managedModelsJson);
}

export function applyModelCatalogDocument(settings: Settings, rawDocument: unknown): Settings {
  const document = parseModelCatalogDocument(rawDocument);
  const defaultModel = document.defaultModel ?? document.builtInModels[0]!;
  const resolved = {
    ...settings,
    openaiModel: defaultModel,
    // Keep the complete built-in membership, including the default. The worker
    // replaces openaiModel with the exact turn model; the run-scoped router
    // needs one stable built-in id in this allow-list so a bare provider model
    // is not temporarily claimed by OpenAI/Azure during name re-resolution.
    openaiAllowedModels: document.builtInModels.join(","),
    modelProvidersJson: JSON.stringify(
      deploymentRegistryProvidersWithHostCredentials(settings, document.registryProviders),
    ),
    resolvedGatewayModelsJson: JSON.stringify(document.gatewayModels),
    resolvedOpenRouterModelsJson: JSON.stringify(document.openrouterModels),
    resolvedOpperModelsJson: JSON.stringify(document.opperModels),
    resolvedCodexModelsJson:
      document.codexModels === undefined ? undefined : JSON.stringify(document.codexModels),
    resolvedModelDefinitionsJson: JSON.stringify(document.modelDefinitions),
    modelNotesJson: JSON.stringify(document.modelNotes),
  };
  return resolved;
}

export const IntegrationOAuthClientConfigSchema = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1).optional(),
  tokenEndpointAuthMethod: z
    .enum(["none", "client_secret_post", "client_secret_basic"])
    .default("none"),
  /**
   * False stops sign-ins through this client from sending the RFC 8707
   * `resource` parameter (and refreshes from sending it again). Microsoft
   * identity platform v2 rejects or mishandles `resource` alongside
   * `api://.../.default`-style scopes. Omitted keeps the profile's default.
   */
  sendResourceParameter: z.boolean().optional(),
});
export type IntegrationOAuthClientConfig = z.infer<typeof IntegrationOAuthClientConfigSchema>;

const resultPageLine = z.string().trim().min(1).max(500);
/**
 * Wording for the API's own result pages, which no app renders and so no
 * app's message catalog reaches: the page a sign-in popup ends on and the
 * page an administrator sees after the organization approval link. Every
 * field is optional; what is left out stays in English. `lang` names the
 * language of the given words (a BCP 47 tag such as `nb`).
 */
export const ConnectResultPageTextSchema = z
  .object({
    lang: z
      .string()
      .regex(/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u)
      .optional(),
    signInFinishedTitle: resultPageLine.optional(),
    signInFinishedBody: resultPageLine.optional(),
    adminApprovedTitle: resultPageLine.optional(),
    adminApprovedBody: resultPageLine.optional(),
    adminNotApprovedTitle: resultPageLine.optional(),
    adminNotApprovedBody: resultPageLine.optional(),
    closeWindow: resultPageLine.optional(),
  })
  .strict();
export type ConnectResultPageText = z.infer<typeof ConnectResultPageTextSchema>;

/** The deployment's wording for the API's result pages (empty: English). */
export function parseConnectResultPageTextJson(raw: string | undefined): ConnectResultPageText {
  if (!raw?.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `OPENGENI_CONNECT_RESULT_PAGE_TEXT_JSON must be valid JSON: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  const result = ConnectResultPageTextSchema.safeParse(parsed);
  if (!result.success)
    throw new Error(`OPENGENI_CONNECT_RESULT_PAGE_TEXT_JSON is invalid: ${result.error.message}`);
  return result.data;
}

/**
 * Runtime-resolved provider (built-in or registry), client-construction-ready.
 * The built-in OpenAI/Azure provider is always present and always "responses";
 * registry providers carry their own base URL / key / wire API. Compaction is
 * not a provider capability: all providers use the same durable plaintext
 * replacement.
 */
export interface ResolvedModelProvider {
  anthropic?: z.infer<typeof AnthropicProviderOptions> | undefined;
  /** Amazon Bedrock route: requests are SigV4-signed instead of carrying `apiKey`. */
  bedrock?: z.infer<typeof BedrockProviderOptions> | undefined;
  id: string; // "openai" | "azure" | registry id
  label: string;
  kind: RegistryProviderKind | "openrouter-managed" | "opper-managed";
  api: ModelProviderApi;
  wireProfile: ModelProviderWireProfile;
  builtin: boolean;
  baseUrl?: string | undefined;
  apiKey?: string | undefined;
  /** Organization Azure OpenAI signed in with Microsoft Entra ID instead of `apiKey`. */
  azureEntra?: AzureEntraProviderCredential | undefined;
  /** An own OpenAI-compatible endpoint: the header that carries `apiKey` (default a bearer). */
  compatibleAuthHeader?: CompatibleModelAuthHeader | undefined;
  defaultQuery?: Record<string, string> | undefined;
  defaultHeaders?: Record<string, string> | undefined;
  publicDefaultQueryNames?: string[] | undefined;
  publicDefaultHeaderNames?: string[] | undefined;
  /** Generic OpenAI-compatible stream silence bound override (ms). */
  streamIdleTimeoutMs?: number | undefined;
  /** Generic OpenAI-compatible keepalive-only progress bound override (ms). */
  streamProgressTimeoutMs?: number | undefined;
  credentialSource: CredentialSourceV1;
  billing: BillingAttributionV1;
}

type InternalRegistryProvider = Omit<RegistryProvider, "kind"> & {
  kind: RegistryProviderKind | "openrouter-managed" | "opper-managed";
};

/** A single exposed model + the provider that serves it. */
export interface ConfiguredModel {
  schemaVersion: 1;
  id: string;
  aliases: string[];
  label: string;
  /** Optional curated compact label for dense UI (e.g. mobile composer). */
  shortLabel?: string | undefined;
  /** Optional HTTPS maker logo; display metadata does not change execution identity. */
  logoUrl?: string | undefined;
  providerId: string;
  providerLabel: string;
  api: ModelProviderApi;
  upstreamModelId: string;
  deployment: ModelDeploymentV1;
  executionLimits: ModelExecutionLimitsV1;
  credentialSource: CredentialSourceV1;
  billing: BillingAttributionV1;
  /** Workspace-facing funding policy, independent of upstream settlement. */
  cost: ConfiguredModelCostClass;
  capabilities: ModelCapabilitiesV1;
  requestPolicy?: {
    gateway: {
      only: [string, ...string[]];
      caching: "auto" | "none";
    };
  };
  pricing?: ModelPricingScheduleV1 | undefined;
  definitionVersion: string;
  /** Where this route processes data, and the evidence. Unknown is never EU. */
  residency: ModelResidencyV1;
  contextWindowTokens?: number | undefined;
  effectiveContextWindowTokens?: number | undefined;
  autoCompactTokenLimit?: number | undefined;
  toolOutputTruncationTokens?: number | undefined;
  reasoningEffort: boolean;
  hostedWebSearch: boolean;
  /** Operator route setting; absent preserves the hosted-search SDK default. */
  hostedWebSearchContextSize?: "low" | "medium" | "high" | undefined;
  /**
   * The complete Claude Messages profile of a Claude model that a live
   * definition names (`liveModelDefinitionFor`). The runtime sends requests
   * by it. Absent: the compiled profile of the upstream model
   * (`claudeNativeModelProfile`), exactly as before live definitions.
   */
  claudeProfile?: ClaudeNativeModelProfile | undefined;
}

/**
 * Whether a resolved route is the deployment-funded OpenRouter free tier: the
 * managed OpenRouter provider, which sends every workspace's requests with the
 * deployment's one OpenRouter key, serving an upstream `:free` variant (the
 * curated catalog admits nothing else). OpenRouter limits free-variant
 * requests per account per minute and per day, so each request on this route
 * spends quota that every turn on the deployment shares. A workspace or
 * organization OpenRouter connection uses its own account and is not this
 * route.
 */
export function isManagedOpenRouterFreeRoute(route: {
  provider: Pick<ResolvedModelProvider, "kind">;
  configured: Pick<ConfiguredModel, "upstreamModelId">;
}): boolean {
  return (
    route.provider.kind === "openrouter-managed" &&
    route.configured.upstreamModelId.endsWith(":free")
  );
}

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

export const CODEX_REALTIME_MODEL_ID = "gpt-live-1-boulder-alpha" as const;
export const SUPERGROK_REALTIME_MODEL_ID = "supergrok/grok-voice-think-fast-2.0" as const;
export const OPENGENI_REALTIME_MODEL_ID_PREFIX = "opengeni-gateway/" as const;
export const WORKSPACE_REALTIME_MODEL_ID_PREFIX = "workspace-gateway/" as const;

/** Curated voice models exposed through AI Gateway's normalized realtime API. */
export const AI_GATEWAY_REALTIME_MODELS = {
  openaiRealtime21: {
    upstreamModelId: "openai/gpt-realtime-2.1",
    managedModelId: `${OPENGENI_REALTIME_MODEL_ID_PREFIX}openai/gpt-realtime-2.1`,
    workspaceModelId: `${WORKSPACE_REALTIME_MODEL_ID_PREFIX}openai/gpt-realtime-2.1`,
    label: "GPT Realtime 2.1",
    description: "Best overall voice intelligence",
  },
  openaiRealtimeMini: {
    upstreamModelId: "openai/gpt-realtime-mini",
    managedModelId: `${OPENGENI_REALTIME_MODEL_ID_PREFIX}openai/gpt-realtime-mini`,
    workspaceModelId: `${WORKSPACE_REALTIME_MODEL_ID_PREFIX}openai/gpt-realtime-mini`,
    label: "GPT Realtime Mini",
    description: "Faster, lighter live voice",
  },
  grokVoiceThinkFast20: {
    upstreamModelId: "xai/grok-voice-think-fast-2.0",
    managedModelId: `${OPENGENI_REALTIME_MODEL_ID_PREFIX}xai/grok-voice-think-fast-2.0`,
    workspaceModelId: `${WORKSPACE_REALTIME_MODEL_ID_PREFIX}xai/grok-voice-think-fast-2.0`,
    label: "Grok Voice Think Fast 2.0",
    description: "Fast, natural xAI voice",
  },
} as const;

export const ELEVENLABS_REALTIME_MODEL_ID_PREFIX = "workspace-elevenlabs/" as const;

/**
 * Eleven Realtime speech-to-speech models, reached with the workspace's own
 * ElevenLabs key. v1 max comes first: it is far more reliable at handing work
 * to the session agent.
 */
export const ELEVENLABS_REALTIME_MODELS = {
  v1Max: {
    upstreamModelId: "eleven_realtime_v1_max",
    modelId: `${ELEVENLABS_REALTIME_MODEL_ID_PREFIX}eleven_realtime_v1_max`,
    label: "Eleven Realtime v1 max",
    description: "Reasons before replying; best at handing off work",
  },
  v1Mini: {
    upstreamModelId: "eleven_realtime_v1_mini",
    modelId: `${ELEVENLABS_REALTIME_MODEL_ID_PREFIX}eleven_realtime_v1_mini`,
    label: "Eleven Realtime v1 mini",
    description: "Lowest latency and cost",
  },
} as const;

/** The ElevenLabs upstream model of a realtime model id, or null for other providers. */
export function resolveElevenLabsRealtimeModel(modelId: string): string | null {
  for (const model of Object.values(ELEVENLABS_REALTIME_MODELS)) {
    if (model.modelId === modelId) return model.upstreamModelId;
  }
  return null;
}

/**
 * Conversation languages Eleven Realtime accepts (both models). ElevenLabs does
 * not detect the spoken language: the session's language sets what it hears and
 * the language it replies in, and an unlisted code fails the session.
 */
export const ELEVENLABS_REALTIME_LANGUAGES = [
  "af",
  "am",
  "ar",
  "as",
  "ast",
  "az",
  "be",
  "bg",
  "bn",
  "bs",
  "ca",
  "cs",
  "cy",
  "da",
  "de",
  "el",
  "en",
  "es",
  "et",
  "fa",
  "fi",
  "fil",
  "fr",
  "ga",
  "gl",
  "gu",
  "ha",
  "he",
  "hi",
  "hr",
  "hu",
  "hy",
  "id",
  "is",
  "it",
  "ja",
  "jv",
  "ka",
  "kk",
  "kn",
  "ko",
  "ky",
  "lb",
  "lg",
  "lo",
  "lt",
  "lv",
  "mi",
  "mk",
  "ml",
  "mn",
  "mr",
  "ms",
  "mt",
  "my",
  "ne",
  "nl",
  "no",
  "oc",
  "or",
  "pa",
  "pl",
  "ps",
  "pt",
  "pt-br",
  "ro",
  "ru",
  "sd",
  "sk",
  "sl",
  "sn",
  "so",
  "sr",
  "sv",
  "sw",
  "ta",
  "te",
  "tg",
  "th",
  "tl",
  "tr",
  "uk",
  "ur",
  "uz",
  "vi",
  "wo",
  "yo",
  "yue",
  "zh",
  "zu",
] as const;

// Tags whose language ElevenLabs lists under another code: Norwegian Bokmål and
// Nynorsk are Norwegian, and the legacy Hebrew, Indonesian and Javanese codes.
const ELEVENLABS_REALTIME_LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  nb: "no",
  nn: "no",
  iw: "he",
  in: "id",
  jw: "jv",
};

/**
 * The Eleven Realtime language for a BCP 47 tag such as `nb-NO` or `pt-BR`, or
 * null when ElevenLabs does not support it.
 */
export function resolveElevenLabsRealtimeLanguage(tag: string): string | null {
  const normalized = tag.trim().toLowerCase().replaceAll("_", "-");
  const supported: readonly string[] = ELEVENLABS_REALTIME_LANGUAGES;
  if (supported.includes(normalized)) return normalized;
  const base = normalized.split("-")[0] ?? "";
  const language = ELEVENLABS_REALTIME_LANGUAGE_ALIASES[base] ?? base;
  return supported.includes(language) ? language : null;
}

export type AiGatewayRealtimeModel =
  (typeof AI_GATEWAY_REALTIME_MODELS)[keyof typeof AI_GATEWAY_REALTIME_MODELS];

export function resolveAiGatewayRealtimeModel(
  modelId: string,
): { source: "managed" | "workspace"; upstreamModelId: string } | null {
  for (const model of Object.values(AI_GATEWAY_REALTIME_MODELS)) {
    if (model.managedModelId === modelId) {
      return { source: "managed", upstreamModelId: model.upstreamModelId };
    }
    if (model.workspaceModelId === modelId) {
      return { source: "workspace", upstreamModelId: model.upstreamModelId };
    }
  }
  return null;
}

const CODEX_REALTIME_CAPABILITIES: RealtimeModelCapabilities = Object.freeze({
  ...VOICE_ONLY_REALTIME_CAPABILITIES,
  // The subscription's own WebRTC transport: no video, standby or eagerness
  // fields are part of it, and neither Instant Connect nor a pre-negotiated
  // data channel is known to work on its call endpoint.
  transport: "webrtc",
});

const AZURE_LIVE_REALTIME_CAPABILITIES: RealtimeModelCapabilities = Object.freeze({
  ...VOICE_ONLY_REALTIME_CAPABILITIES,
  // The same /live/sessions wire as OpenAI, serving gpt-live-1 by deployment.
  // Nothing beyond voice is verified on Azure (no Instant Connect or
  // pre-negotiated data channel either), so nothing beyond voice is sent.
  transport: "webrtc",
});

const ELEVENLABS_REALTIME_CAPABILITIES: RealtimeModelCapabilities = Object.freeze({
  ...VOICE_ONLY_REALTIME_CAPABILITIES,
  speechEagerness: true,
});

/**
 * What a realtime voice model can do. Every voice model Opengeni offers is
 * declared here; an unknown id has nothing beyond voice.
 */
export function realtimeModelCapabilities(model: string): RealtimeModelCapabilities {
  const openAiLive = resolveOpenAiLiveModel(model);
  if (openAiLive) return GPT_LIVE_UPSTREAM_CAPABILITIES[openAiLive.upstreamModelId];
  if (model === AZURE_LIVE_REALTIME_MODEL_ID) return AZURE_LIVE_REALTIME_CAPABILITIES;
  if (model === CODEX_REALTIME_MODEL_ID) return CODEX_REALTIME_CAPABILITIES;
  if (resolveElevenLabsRealtimeModel(model) !== null) return ELEVENLABS_REALTIME_CAPABILITIES;
  return VOICE_ONLY_REALTIME_CAPABILITIES;
}

export const OPENGENI_GATEWAY_MODELS = {
  deepseek: {
    productId: "deepseek-v4-flash-0731",
    workspaceProductId: `${WORKSPACE_GATEWAY_MODEL_ID_PREFIX}deepseek-v4-flash-0731`,
    upstreamModelId: "deepseek/deepseek-v4-flash-0731",
    label: "DeepSeek V4 Flash 0731",
    shortLabel: "DeepSeek V4 Flash",
    providers: ["baseten", "novita", "deepinfra"],
    implicitCaching: true,
  },
  kimi: {
    productId: "kimi-k3",
    workspaceProductId: `${WORKSPACE_GATEWAY_MODEL_ID_PREFIX}kimi-k3`,
    upstreamModelId: "moonshotai/kimi-k3",
    label: "Kimi K3",
    shortLabel: "Kimi K3",
    providers: ["baseten", "fireworks"],
    implicitCaching: true,
  },
} as const;

export const OPENGENI_OPENROUTER_MODELS: readonly OpenRouterCatalogModel[] = [
  OpenRouterCatalogModel.parse({
    upstreamModelId: "nvidia/nemotron-3-ultra-550b-a55b:free",
    label: "Nemotron 3 Ultra",
    shortLabel: "Nemotron 3 Ultra",
    // OpenRouter retired the free Nemotron 3 Super (it answers 404), so chats
    // and defaults that still name it run on its successor.
    aliases: ["openrouter/nvidia/nemotron-3-super-120b-a12b:free"],
    capabilities: {
      reasoning: {
        upstream: "supported",
        // OpenRouter /api/v1/models advertises low and medium for this route.
        runnable: true,
        efforts: ["low", "medium"],
        defaultEffort: "medium",
        required: false,
      },
      functionCalling: { upstream: "supported", runnable: true },
      structuredOutput: { upstream: "supported", runnable: true },
      hostedTools: {
        webSearch: { upstream: "unknown", runnable: false },
        xSearch: { upstream: "unknown", runnable: false },
        codeExecution: { upstream: "unknown", runnable: false },
        imageGeneration: { upstream: "unknown", runnable: false },
      },
      inputModalities: ["text"],
      inputFileMediaTypes: [],
      outputModalities: ["text"],
      transports: {
        sse: { upstream: "supported", runnable: true },
        responsesWebSocket: { upstream: "unknown", runnable: false },
        realtimeAudio: { upstream: "unsupported", runnable: false },
      },
      latencyModes: [{ id: "standard", upstream: "unknown", runnable: true }],
    },
    contextWindowTokens: 262_144,
    effectiveContextWindowTokens: 235_929,
    autoCompactTokenLimit: 220_000,
  }),
];

/** Shared Opper Chat capability envelope. Opper accepts every
 * `reasoning_effort` value on every probed route (it ignores values a route
 * does not support rather than failing), so the declared vocabulary is a
 * product choice, never a request-validity guarantee. */
function opperCapabilities(input: {
  reasoning: Pick<
    ModelCapabilitiesV1["reasoning"],
    "upstream" | "runnable" | "efforts" | "defaultEffort"
  >;
  structuredOutput: CapabilitySupportV1;
  image: boolean;
  inputFileMediaTypes: string[];
}): ModelCapabilitiesV1 {
  return ModelCapabilitiesV1Schema.parse({
    reasoning: { ...input.reasoning, required: false },
    // Opengeni sends ordinary OpenAI-compatible Chat function tools.
    functionCalling: { upstream: "supported", runnable: true },
    structuredOutput: {
      upstream: input.structuredOutput,
      runnable: input.structuredOutput === "supported",
    },
    hostedTools: {
      webSearch: { upstream: "unknown", runnable: false },
      xSearch: { upstream: "unknown", runnable: false },
      codeExecution: { upstream: "unknown", runnable: false },
      imageGeneration: { upstream: "unknown", runnable: false },
    },
    inputModalities: input.image ? ["text", "image"] : ["text"],
    inputFileMediaTypes: input.inputFileMediaTypes,
    outputModalities: ["text"],
    transports: {
      sse: { upstream: "supported", runnable: true },
      responsesWebSocket: { upstream: "unsupported", runnable: false },
      realtimeAudio: { upstream: "unsupported", runnable: false },
    },
    promptCaching: { upstream: "unknown", runnable: false, mode: "none" },
    latencyModes: [{ id: "standard", upstream: "supported", runnable: true }],
  });
}

/**
 * Reviewed Opper starter route. Snapshot of Opper's catalogue
 * (`GET https://api.opper.ai/v3/compat/models`) reviewed 2026-10-05 and probed
 * live end to end. The route is provider-pinned (`provider/model`) to AWS
 * Bedrock eu-north-1 (Stockholm) with no provider logging, so Opper never
 * pools it onto a non-EU provider. `pricing` is Opper's listed supplier rate
 * (USD per 1M tokens); turns debit Opper's exact reported cost +5% and use
 * this rate only when cost metadata is absent. Hosts replace this list with
 * OPENGENI_OPPER_MODELS_JSON (code mode) or the catalog document's
 * `opperModels` (database mode).
 */
/**
 * Default automatic-compaction threshold for Claude Opus 5.5 on every route,
 * also used for Claude Opus 5.6 and Claude Fable 5.2. Workspaces can still choose another
 * threshold per model.
 */
export const OPUS_5_5_AUTO_COMPACT_TOKEN_LIMIT = 300_000;

export const OPENGENI_OPPER_MODELS: readonly OpperCatalogModel[] = [
  OpperCatalogModel.parse({
    upstreamModelId: "aws/claude-opus-5-5",
    label: "Claude Opus 5.5",
    shortLabel: "Opus 5.5",
    aliases: [],
    capabilities: opperCapabilities({
      // Opper lists `reasoning.supported` low..max with no default for this
      // route; `reasoning_effort` measurably changes hidden thinking length.
      // Default medium matches the native Claude Opus 5.5 profile.
      reasoning: {
        upstream: "supported",
        runnable: true,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
      },
      // The route lists text/vision/tools/pdf/reasoning, not structured_output.
      structuredOutput: "unknown",
      image: true,
      inputFileMediaTypes: ["application/pdf"],
    }),
    contextWindowTokens: 1_000_000,
    // 1,000,000 minus Opper's 128,000 max output tokens.
    effectiveContextWindowTokens: 872_000,
    // Same product default as the native Claude Opus 5.5 profile.
    autoCompactTokenLimit: OPUS_5_5_AUTO_COMPACT_TOKEN_LIMIT,
    maxOutputTokens: 128_000,
    pricing: {
      // Opper list: $4.40 input / $0.22 cached input / $5.50 5-minute cache
      // write / $22.00 output per 1M (Bedrock EU regional rate).
      inputMicrosPerMillionTokens: 4_400_000,
      cachedInputMicrosPerMillionTokens: 220_000,
      cacheWriteMicrosPerMillionTokens: 5_500_000,
      outputMicrosPerMillionTokens: 22_000_000,
      marginBps: 500,
    },
  }),
];

/**
 * Reviewed Opper list prices for routes a host may add through
 * OPENGENI_OPPER_MODELS_JSON or the catalog document without its own
 * OPENGENI_MODEL_PRICING_JSON entry. Price only: membership, labels,
 * capabilities and limits always come from configuration.
 */
const REVIEWED_OPPER_MODEL_PRICING: Readonly<
  Record<string, ModelPricing | ModelPricingScheduleV1>
> = {
  ...Object.fromEntries(
    OPENGENI_OPPER_MODELS.flatMap((model) =>
      model.pricing ? [[model.upstreamModelId, model.pricing] as const] : [],
    ),
  ),
  // Reviewed 2026-10-05: $0.825 input / $0.0825 cached input / $4.125 output.
  "vertexai/gemini-3.8-flash-eu": {
    inputMicrosPerMillionTokens: 825_000,
    cachedInputMicrosPerMillionTokens: 82_500,
    outputMicrosPerMillionTokens: 4_125_000,
    marginBps: 500,
  },
  // Reviewed 2026-10-05: $3.30 input / $0.33 cached / $4.125 cache write / $16.50 output.
  "aws/claude-sonnet-4-6-eu": {
    inputMicrosPerMillionTokens: 3_300_000,
    cachedInputMicrosPerMillionTokens: 330_000,
    cacheWriteMicrosPerMillionTokens: 4_125_000,
    outputMicrosPerMillionTokens: 16_500_000,
    marginBps: 500,
  },
};

/** Keepalive-only progress bound for Opper streams: room for a full 128,000-
 * token hidden-reasoning response at roughly 35 tokens per second. */
export const OPPER_STREAM_PROGRESS_TIMEOUT_MS = 60 * 60_000;

/** Opper's smallest advertised `max_output_tokens` across every Claude route
 * in its 2026-10-05 catalogue (all 70 routes are 64,000 or more). */
const OPPER_CLAUDE_FAMILY_MAX_OUTPUT_TOKENS = 64_000;

function isOpperClaudeFamilyModel(upstreamModelId: string): boolean {
  return /(?:^|[/.])claude-/iu.test(upstreamModelId);
}

function isOpperGeminiFamilyModel(upstreamModelId: string): boolean {
  return /(?:^|[/.])gemini-/iu.test(upstreamModelId);
}

/**
 * Capability envelope for a workspace/organization custom Opper id that is not
 * in the configured deployment list. Deterministic and offline (the API and
 * worker must derive the same frozen definition, so no live `GET /models`):
 * - reasoning is runnable with low/medium/high, because Opper accepts any
 *   effort on every probed route and ignores one a route does not support;
 * - image input is on for the Claude and Gemini families, where every route
 *   in Opper's catalogue lists vision; other families stay text-only;
 * - typed file input stays off (Opengeni sends documents to the sandbox).
 */
function opperCustomModelCapabilities(upstreamModelId: string): ModelCapabilitiesV1 {
  return opperCapabilities({
    reasoning: {
      upstream: "unknown",
      runnable: true,
      efforts: ["low", "medium", "high"],
      defaultEffort: "medium",
    },
    structuredOutput: "unknown",
    image: isOpperClaudeFamilyModel(upstreamModelId) || isOpperGeminiFamilyModel(upstreamModelId),
    inputFileMediaTypes: [],
  });
}

/**
 * `max_tokens` the Opper Chat adapter sends when a request sets none. Opper's
 * own default is 4,096 output tokens, which hidden reasoning can exhaust before
 * any answer, and Opper rejects (does not clamp) a value above the route's
 * limit. A configured entry's `maxOutputTokens` wins; a Claude-family custom id
 * gets the smallest Claude limit in Opper's catalogue; other ids keep Opper's
 * default.
 */
export function opperMaxOutputTokens(
  settings: Settings,
  upstreamModelId: string,
): number | undefined {
  const configured = configuredOpperCatalogModels(settings).find(
    (model) => model.upstreamModelId === upstreamModelId,
  );
  if (configured?.maxOutputTokens !== undefined) return configured.maxOutputTokens;
  return isOpperClaudeFamilyModel(upstreamModelId)
    ? OPPER_CLAUDE_FAMILY_MAX_OUTPUT_TOKENS
    : undefined;
}

function defaultGatewayCatalogModels(): GatewayCatalogModel[] {
  return [
    {
      ...OPENGENI_GATEWAY_MODELS.deepseek,
      vision: false,
      inputFileMediaTypes: [],
      contextWindowTokens: 1_000_000,
      effectiveContextWindowTokens: 900_000,
      autoCompactTokenLimit: 850_000,
    },
    {
      ...OPENGENI_GATEWAY_MODELS.kimi,
      vision: true,
      inputFileMediaTypes: ["application/pdf"],
      contextWindowTokens: 1_000_000,
      effectiveContextWindowTokens: 900_000,
      autoCompactTokenLimit: 850_000,
    },
  ].map((model) => GatewayCatalogModel.parse(model));
}

function parseGatewayCatalogModels(raw: string): GatewayCatalogModel[] {
  return z.array(GatewayCatalogModel).parse(JSON.parse(raw));
}

function configuredGatewayCatalogModels(settings: Settings): GatewayCatalogModel[] {
  if (settings.resolvedGatewayModelsJson !== undefined) {
    return memoizedSettingsJson(parseGatewayCatalogModels, settings.resolvedGatewayModelsJson);
  }
  const override = codeModeManagedModels(settings).gatewayModels;
  if (override) return override.map((model) => GatewayCatalogModel.parse(model));
  return defaultGatewayCatalogModels();
}

export function configuredGatewayUpstreamModelIds(settings: Settings): string[] {
  return configuredGatewayCatalogModels(settings).map((model) => model.upstreamModelId);
}

export function configuredGatewayWorkspaceProductModelIds(settings: Settings): string[] {
  return configuredGatewayCatalogModels(settings).map((model) => model.workspaceProductId);
}

export function configuredGatewayOrganizationProductModelIds(settings: Settings): string[] {
  void settings;
  return [];
}

export function configuredModelInputIdentities(settings: Settings): string[] {
  return configuredModels(settings).flatMap((model) => [model.id, ...model.aliases]);
}

function parseOpenRouterCatalogModels(raw: string): OpenRouterCatalogModel[] {
  return z.array(OpenRouterCatalogModel).parse(JSON.parse(raw));
}

function configuredOpenRouterCatalogModels(settings: Settings): OpenRouterCatalogModel[] {
  if (settings.resolvedOpenRouterModelsJson !== undefined) {
    return memoizedSettingsJson(
      parseOpenRouterCatalogModels,
      settings.resolvedOpenRouterModelsJson,
    );
  }
  const override = codeModeManagedModels(settings).openrouterModels;
  if (override) return override.map((model) => OpenRouterCatalogModel.parse(model));
  return [...OPENGENI_OPENROUTER_MODELS];
}

export function configuredOpenRouterUpstreamModelIds(settings: Settings): string[] {
  return configuredOpenRouterCatalogModels(settings).map((model) => model.upstreamModelId);
}

function workspaceOpenRouterProductId(modelId: string): string {
  return `${WORKSPACE_OPENROUTER_MODEL_ID_PREFIX}${
    modelId.startsWith(OPENROUTER_MODEL_ID_PREFIX)
      ? modelId.slice(OPENROUTER_MODEL_ID_PREFIX.length)
      : modelId
  }`;
}

export function configuredOpenRouterWorkspaceProductModelIds(settings: Settings): string[] {
  return configuredOpenRouterCatalogModels(settings).flatMap((model) =>
    [model.upstreamModelId, ...model.aliases].map(workspaceOpenRouterProductId),
  );
}

export function configuredOpenRouterOrganizationProductModelIds(settings: Settings): string[] {
  void settings;
  return [];
}

function parseOpperCatalogModels(raw: string): OpperCatalogModel[] {
  return z.array(OpperCatalogModel).parse(JSON.parse(raw));
}

/**
 * Deployment Opper membership. A resolved database catalog document is the
 * sole authority in database mode; OPENGENI_MANAGED_MODELS_JSON `opperModels`
 * is read only in code mode, so it can never bypass the database document;
 * otherwise the reviewed code starter table applies.
 */
function configuredOpperCatalogModels(settings: Settings): OpperCatalogModel[] {
  if (settings.resolvedOpperModelsJson !== undefined) {
    return memoizedSettingsJson(parseOpperCatalogModels, settings.resolvedOpperModelsJson);
  }
  const override = codeModeManagedModels(settings).opperModels;
  if (override) return override.map((model) => OpperCatalogModel.parse(model));
  return [...OPENGENI_OPPER_MODELS];
}

/** Reviewed code price for one Opper upstream id, if any. */
function reviewedOpperModelPricing(upstreamModelId: string): ModelPricingScheduleV1 | undefined {
  const pricing = Object.hasOwn(REVIEWED_OPPER_MODEL_PRICING, upstreamModelId)
    ? REVIEWED_OPPER_MODEL_PRICING[upstreamModelId]
    : undefined;
  return pricing === undefined ? undefined : normalizeModelPricingSchedule(pricing);
}

export function configuredOpperUpstreamModelIds(settings: Settings): string[] {
  return configuredOpperCatalogModels(settings).map((model) => model.upstreamModelId);
}

function workspaceOpperProductId(modelId: string): string {
  return `${WORKSPACE_OPPER_MODEL_ID_PREFIX}${
    modelId.startsWith(OPPER_MODEL_ID_PREFIX)
      ? modelId.slice(OPPER_MODEL_ID_PREFIX.length)
      : modelId
  }`;
}

export function configuredOpperWorkspaceProductModelIds(settings: Settings): string[] {
  return configuredOpperCatalogModels(settings).flatMap((model) =>
    [model.upstreamModelId, ...model.aliases].map(workspaceOpperProductId),
  );
}

export function configuredOpperOrganizationProductModelIds(settings: Settings): string[] {
  void settings;
  return [];
}

/**
 * Built-in Opengeni credit pricing schedules.
 *
 * Rates are provider list prices in USD micros per 1M tokens. Debit applies
 * `marginBps` (500 = +5%) on top. Long-context tiers follow OpenAI's
 * ">272K input tokens" rule (threshold exclusive of 272_000).
 *
 * GPT-5.4 and older families are intentionally omitted — they are no longer
 * offered. Codex / connected-subscription turns use `metering: external`, so
 * this map never debits them, but it does provide their equivalent Opengeni
 * credit price when a matching product model is configured.
 *
 * When adding or changing a billed model, run `bun run check:model-pricing`
 * (see docs/model-providers.md § Price audit). That compares this map to
 * llm-prices.com as a ground-truth canary; it does not generate this table.
 */
export const defaultModelPricing: Record<string, ModelPricingScheduleV1> = {
  // OpenAI Standard, reviewed 2026-12-11 against
  // https://developers.openai.com/api/docs/models/gpt-6.3-astra and /api/docs/pricing.
  // The built-in schedule uses 30-minute cache writes. Above 272K input
  // tokens, the long-context rates apply to the entire request.
  "gpt-6.3-astra": {
    default: {
      inputMicrosPerMillionTokens: 8_000_000,
      cachedInputMicrosPerMillionTokens: 400_000,
      cacheWriteMicrosPerMillionTokens: 10_000_000,
      outputMicrosPerMillionTokens: 40_000_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 16_000_000,
          cachedInputMicrosPerMillionTokens: 800_000,
          cacheWriteMicrosPerMillionTokens: 20_000_000,
          outputMicrosPerMillionTokens: 60_000_000,
          marginBps: 500,
        },
      },
    ],
  },
  // Reviewed 2026-11-18 against https://developers.openai.com/api/docs/pricing
  // and https://developers.openai.com/api/docs/models/gpt-6.2-astra. Cached
  // input is 5% of input; the cache write is the 30-minute rate (1.25x input).
  // Requests with more than 272K input tokens double input and cache rates and
  // pay 1.5x output for the whole request.
  "gpt-6.2-astra": {
    default: {
      // OpenAI list price: $8 / $0.40 cached / $10 cache write / $40 output.
      inputMicrosPerMillionTokens: 8_000_000,
      cachedInputMicrosPerMillionTokens: 400_000,
      cacheWriteMicrosPerMillionTokens: 10_000_000,
      outputMicrosPerMillionTokens: 40_000_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 16_000_000,
          cachedInputMicrosPerMillionTokens: 800_000,
          cacheWriteMicrosPerMillionTokens: 20_000_000,
          outputMicrosPerMillionTokens: 60_000_000,
          marginBps: 500,
        },
      },
    ],
  },
  // Reviewed 2026-11-18 against https://developers.openai.com/api/docs/pricing
  // and https://developers.openai.com/api/docs/models/gpt-6.2-sol. Same rates
  // as GPT-6.1 Sol, with the same >272K whole-request schedule.
  "gpt-6.2-sol": {
    default: {
      // OpenAI list price: $2 / $0.10 cached / $2.50 cache write / $10 output.
      inputMicrosPerMillionTokens: 2_000_000,
      cachedInputMicrosPerMillionTokens: 100_000,
      cacheWriteMicrosPerMillionTokens: 2_500_000,
      outputMicrosPerMillionTokens: 10_000_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 4_000_000,
          cachedInputMicrosPerMillionTokens: 200_000,
          cacheWriteMicrosPerMillionTokens: 5_000_000,
          outputMicrosPerMillionTokens: 15_000_000,
          marginBps: 500,
        },
      },
    ],
  },
  // No longer a default or Codex model (GPT-6.2 Astra replaced it), but still
  // priced: deployments that name it, Azure deployments of it, retained
  // definitions of accepted turns and recorded usage keep a known rate.
  "gpt-6-astra": {
    default: {
      // OpenAI list price: $10 / $1 cached / $12.50 cache write / $50 output.
      inputMicrosPerMillionTokens: 10_000_000,
      cachedInputMicrosPerMillionTokens: 1_000_000,
      cacheWriteMicrosPerMillionTokens: 12_500_000,
      outputMicrosPerMillionTokens: 50_000_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        // Prompts with more than 272K input tokens use 2x input and 1.5x output.
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 20_000_000,
          cachedInputMicrosPerMillionTokens: 2_000_000,
          cacheWriteMicrosPerMillionTokens: 25_000_000,
          outputMicrosPerMillionTokens: 75_000_000,
          marginBps: 500,
        },
      },
    ],
  },
  "gpt-6-sol": {
    default: {
      // OpenAI list price: $2 / $0.20 cached / $2.50 cache write / $10 output.
      inputMicrosPerMillionTokens: 2_000_000,
      cachedInputMicrosPerMillionTokens: 200_000,
      cacheWriteMicrosPerMillionTokens: 2_500_000,
      outputMicrosPerMillionTokens: 10_000_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 4_000_000,
          cachedInputMicrosPerMillionTokens: 400_000,
          cacheWriteMicrosPerMillionTokens: 5_000_000,
          outputMicrosPerMillionTokens: 15_000_000,
          marginBps: 500,
        },
      },
    ],
  },
  "gpt-6-luna": {
    default: {
      // OpenAI list price: $0.10 / $0.01 cached / $0.125 cache write / $0.50 output.
      inputMicrosPerMillionTokens: 100_000,
      cachedInputMicrosPerMillionTokens: 10_000,
      cacheWriteMicrosPerMillionTokens: 125_000,
      outputMicrosPerMillionTokens: 500_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 200_000,
          cachedInputMicrosPerMillionTokens: 20_000,
          cacheWriteMicrosPerMillionTokens: 250_000,
          outputMicrosPerMillionTokens: 750_000,
          marginBps: 500,
        },
      },
    ],
  },
  "gpt-5.6-sol": {
    default: {
      // Promotional OpenAI pricing, guaranteed through at least 2026-11-21.
      inputMicrosPerMillionTokens: 4_000_000,
      cachedInputMicrosPerMillionTokens: 400_000,
      cacheWriteMicrosPerMillionTokens: 5_000_000,
      outputMicrosPerMillionTokens: 20_000_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        // OpenAI: prompts with >272K input tokens use the long-context rate.
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 8_000_000,
          cachedInputMicrosPerMillionTokens: 800_000,
          cacheWriteMicrosPerMillionTokens: 10_000_000,
          outputMicrosPerMillionTokens: 30_000_000,
          marginBps: 500,
        },
      },
    ],
  },
  "gpt-5.6-terra": {
    default: {
      inputMicrosPerMillionTokens: 2_000_000,
      cachedInputMicrosPerMillionTokens: 200_000,
      cacheWriteMicrosPerMillionTokens: 2_500_000,
      outputMicrosPerMillionTokens: 12_000_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 4_000_000,
          cachedInputMicrosPerMillionTokens: 400_000,
          cacheWriteMicrosPerMillionTokens: 5_000_000,
          outputMicrosPerMillionTokens: 18_000_000,
          marginBps: 500,
        },
      },
    ],
  },
  "gpt-5.6-luna": {
    default: {
      inputMicrosPerMillionTokens: 200_000,
      cachedInputMicrosPerMillionTokens: 20_000,
      cacheWriteMicrosPerMillionTokens: 250_000,
      outputMicrosPerMillionTokens: 1_200_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 400_000,
          cachedInputMicrosPerMillionTokens: 40_000,
          cacheWriteMicrosPerMillionTokens: 500_000,
          outputMicrosPerMillionTokens: 1_800_000,
          marginBps: 500,
        },
      },
    ],
  },
  // Conservative Vercel AI Gateway fallback prices. Normal managed Gateway
  // billing uses the exact response Gateway `cost` / `inferenceCost` and applies
  // the same margin. These token rates are used only if that
  // metadata is absent. DeepSeek therefore carries the highest approved route
  // (Novita); both approved Kimi routes have the same list price.
  [OPENGENI_GATEWAY_MODELS.deepseek.productId]: {
    default: {
      inputMicrosPerMillionTokens: 140_000,
      cachedInputMicrosPerMillionTokens: 28_000,
      outputMicrosPerMillionTokens: 280_000,
      marginBps: 500,
    },
  },
  [OPENGENI_GATEWAY_MODELS.kimi.productId]: {
    default: {
      inputMicrosPerMillionTokens: 3_000_000,
      cachedInputMicrosPerMillionTokens: 300_000,
      outputMicrosPerMillionTokens: 15_000_000,
      marginBps: 500,
    },
  },
  // Fireworks AI / GLM 5.2 — the first shipped non-OpenAI registry model. A
  // built-in default pricing entry makes managed billing work out of the box
  // for hosts that expose this model via OPENGENI_MODEL_PROVIDERS_JSON without
  // also setting OPENGENI_MODEL_PRICING_JSON.
  "accounts/fireworks/models/glm-5p2": {
    default: {
      inputMicrosPerMillionTokens: 1_400_000,
      cachedInputMicrosPerMillionTokens: 140_000,
      outputMicrosPerMillionTokens: 4_400_000,
      marginBps: 500,
    },
  },
};

/** Reviewed comparison rates only; never debit or execution-definition defaults. */
export const reviewedModelListPricing: Record<string, ModelPricingScheduleV1> = {
  // Reviewed 2026-11-29 against
  // https://developers.openai.com/api/docs/models/text-embedding-3-large and
  // https://developers.openai.com/api/docs/models/text-embedding-3-small.
  // Embeddings bill input tokens only; there is no cache discount or output.
  "text-embedding-3-large": {
    default: {
      inputMicrosPerMillionTokens: 130_000,
      cachedInputMicrosPerMillionTokens: 130_000,
      outputMicrosPerMillionTokens: 0,
      marginBps: 500,
    },
  },
  "text-embedding-3-small": {
    default: {
      inputMicrosPerMillionTokens: 20_000,
      cachedInputMicrosPerMillionTokens: 20_000,
      outputMicrosPerMillionTokens: 0,
      marginBps: 500,
    },
  },
  // Reviewed 2026-10-03 against https://developers.openai.com/api/docs/pricing
  // and https://ai-gateway.vercel.sh/v1/models. GPT-6.1 Sol's cache-read rate
  // is 5% of input, not GPT-6 Sol's 10%. The long-context boundary is >272K.
  "gpt-6.1-sol": {
    default: {
      inputMicrosPerMillionTokens: 2_000_000,
      cachedInputMicrosPerMillionTokens: 100_000,
      cacheWriteMicrosPerMillionTokens: 2_500_000,
      outputMicrosPerMillionTokens: 10_000_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 4_000_000,
          cachedInputMicrosPerMillionTokens: 200_000,
          cacheWriteMicrosPerMillionTokens: 5_000_000,
          outputMicrosPerMillionTokens: 15_000_000,
          marginBps: 500,
        },
      },
    ],
  },
  // Reviewed 2026-10-27 against https://developers.openai.com/api/docs/pricing
  // and https://openai.com/index/introducing-gpt-6-1-terra/. GPT-6.1 Terra is
  // half of GPT-6.1 Sol: 5% cache reads, 30-minute cache writes at 1.25x
  // input, and the same whole-request >272K schedule (2x input/cache, 1.5x
  // output). OpenAI serves no Ultrafast tier for it.
  "gpt-6.1-terra": {
    default: {
      inputMicrosPerMillionTokens: 1_000_000,
      cachedInputMicrosPerMillionTokens: 50_000,
      cacheWriteMicrosPerMillionTokens: 1_250_000,
      outputMicrosPerMillionTokens: 5_000_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 2_000_000,
          cachedInputMicrosPerMillionTokens: 100_000,
          cacheWriteMicrosPerMillionTokens: 2_500_000,
          outputMicrosPerMillionTokens: 7_500_000,
          marginBps: 500,
        },
      },
    ],
  },
  // xAI Standard API list rates, reviewed 2026-10-03:
  // https://docs.x.ai/developers/models/grok-4.5 (and grok-4.6 / grok-4.7).
  // Preserve the native API's established >=200K boundary. Gateway's separately
  // configured >200K schedule is not interchangeable with this native schedule.
  // xAI's automatic caching has no separate cache-write surcharge.
  ...Object.fromEntries(
    (
      [
        ["grok-4.5", 300_000],
        ["grok-4.6", 500_000],
        ["grok-4.7", 500_000],
      ] as const
    ).map(([model, cachedInput]) => [
      model,
      {
        default: {
          inputMicrosPerMillionTokens: 2_000_000,
          cachedInputMicrosPerMillionTokens: cachedInput,
          outputMicrosPerMillionTokens: 6_000_000,
          marginBps: 500,
        },
        inputTokenTiers: [
          {
            minimumInputTokens: 200_000,
            pricing: {
              inputMicrosPerMillionTokens: 4_000_000,
              cachedInputMicrosPerMillionTokens: cachedInput * 2,
              outputMicrosPerMillionTokens: 12_000_000,
              marginBps: 500,
            },
          },
        ],
      },
    ]),
  ),
  // Gemini API Standard paid tier, reviewed 2026-12-17 against
  // https://ai.google.dev/gemini-api/docs/pricing. Output includes thinking
  // tokens; the rate is flat across the whole context window. Gemini 4 only
  // has implicit caching, so there is no cache-write charge.
  "gemini-4-neon": {
    default: {
      inputMicrosPerMillionTokens: 3_000_000,
      cachedInputMicrosPerMillionTokens: 150_000,
      outputMicrosPerMillionTokens: 15_000_000,
      marginBps: 500,
    },
  },
  // Every reviewed native Claude profile. Standard/global prices include
  // 5-minute cache writes; 1-hour native routes are projected separately.
  // https://platform.claude.com/docs/en/about-claude/pricing (2026-10-08).
  // Opus/Sonnet 5.6 and 5.5 cache reads are 5%, unlike the older models' 10%; none of these
  // models has a long-context premium.
  // Fable 5.2: https://platform.claude.com/docs/en/models/fable-5-2/overview
  // (2026-11-09); its cache reads are 2.5% of input.
  ...Object.fromEntries(
    (
      [
        ["claude-fable-5-2", 8_000_000, 200_000, 10_000_000, 40_000_000],
        ["claude-opus-5-6", 4_000_000, 200_000, 5_000_000, 20_000_000],
        ["claude-sonnet-5-6", 2_000_000, 100_000, 2_500_000, 10_000_000],
        ["claude-opus-5-5", 4_000_000, 200_000, 5_000_000, 20_000_000],
        ["claude-sonnet-5-5", 2_000_000, 100_000, 2_500_000, 10_000_000],
        ["claude-opus-5", 5_000_000, 500_000, 6_250_000, 25_000_000],
        ["claude-sonnet-5", 2_000_000, 200_000, 2_500_000, 10_000_000],
        ["claude-opus-4-8", 5_000_000, 500_000, 6_250_000, 25_000_000],
        ["claude-opus-4-7", 5_000_000, 500_000, 6_250_000, 25_000_000],
        ["claude-opus-4-6", 5_000_000, 500_000, 6_250_000, 25_000_000],
        ["claude-sonnet-4-6", 3_000_000, 300_000, 3_750_000, 15_000_000],
        ["claude-haiku-4-5-20251001", 1_000_000, 100_000, 1_250_000, 5_000_000],
      ] as const
    ).map(([model, input, cachedInput, cacheWrite, output]) => [
      model,
      {
        default: {
          inputMicrosPerMillionTokens: input,
          cachedInputMicrosPerMillionTokens: cachedInput,
          cacheWriteMicrosPerMillionTokens: cacheWrite,
          outputMicrosPerMillionTokens: output,
          marginBps: 500,
        },
      },
    ]),
  ),
  // https://platform.claude.com/docs/en/models/haiku-5-5/overview (2026-10-08).
  // The higher rate applies to the WHOLE request strictly above 100,000 input
  // tokens, including cached input. These are comparison prices, not a quota.
  "claude-haiku-5-5": {
    default: {
      inputMicrosPerMillionTokens: 100_000,
      cachedInputMicrosPerMillionTokens: 10_000,
      cacheWriteMicrosPerMillionTokens: 125_000,
      outputMicrosPerMillionTokens: 500_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 100_001,
        pricing: {
          inputMicrosPerMillionTokens: 500_000,
          cachedInputMicrosPerMillionTokens: 50_000,
          cacheWriteMicrosPerMillionTokens: 625_000,
          outputMicrosPerMillionTokens: 2_500_000,
          marginBps: 500,
        },
      },
    ],
  },
};

// Explicitly priced free variant, not an unknown rate. List-only metadata
// preserves previously accepted free-route execution definitions.
// https://openrouter.ai/api/v1/models, verified 2026-10-03.
const reviewedFreeOpenRouterListPricing: ModelPricingScheduleV1 = {
  default: {
    inputMicrosPerMillionTokens: 0,
    cachedInputMicrosPerMillionTokens: 0,
    cacheWriteMicrosPerMillionTokens: 0,
    outputMicrosPerMillionTokens: 0,
    marginBps: 500,
  },
};

// --- backend-gated required-credential table (the single source of truth) ---
// Each sandbox backend declares ONLY its own required credentials: a deployment
// configured for `sandboxBackend=modal` must carry the Modal token, but a
// daytona/e2b/local/none deployment must NOT be forced to set Modal creds (and
// vice versa). validateSettings() iterates this table for the *active* backend
// only — so the cred a backend doesn't use is never a boot blocker — and the
// deployment package mirrors the same table to drive its env-render + the
// required-env manifest (one table, two consumers).
//
// `field` is the parsed Settings key (boot validation reads the typed value);
// `env` is the OPENGENI_* variable name (deployment renders/requires it). The
// modal token is a both-or-neither pair handled by an extra refine in
// validateSettings — this table holds the hard "must be present when active"
// requirements.
export type SandboxRequiredEnv = {
  field: keyof Settings;
  env: string;
};

export const SANDBOX_REQUIRED_ENV: Record<
  z.infer<typeof SandboxBackend>,
  readonly SandboxRequiredEnv[]
> = {
  // docker/local/none need no credentials (local dev container / in-process / off).
  docker: [],
  local: [],
  none: [],
  modal: [
    { field: "modalAppName", env: "OPENGENI_MODAL_APP_NAME" },
    { field: "modalTokenId", env: "OPENGENI_MODAL_TOKEN_ID" },
    { field: "modalTokenSecret", env: "OPENGENI_MODAL_TOKEN_SECRET" },
  ],
  daytona: [{ field: "daytonaApiKey", env: "OPENGENI_DAYTONA_API_KEY" }],
  runloop: [{ field: "runloopApiKey", env: "OPENGENI_RUNLOOP_API_KEY" }],
  e2b: [{ field: "e2bApiKey", env: "OPENGENI_E2B_API_KEY" }],
  blaxel: [{ field: "blaxelApiKey", env: "OPENGENI_BLAXEL_API_KEY" }],
  cloudflare: [{ field: "cloudflareWorkerUrl", env: "OPENGENI_CLOUDFLARE_WORKER_URL" }],
  vercel: [
    { field: "vercelToken", env: "OPENGENI_VERCEL_TOKEN" },
    { field: "vercelProjectId", env: "OPENGENI_VERCEL_PROJECT_ID" },
  ],
  // Retired: no deployment runs it, so nothing is required and it is never served.
  opensandbox: [],
  // compute also needs the gateway and relay; computeSettingsIssues checks them.
  compute: [
    { field: "computeApiUrl", env: "OPENGENI_COMPUTE_API_URL" },
    { field: "computeApiKey", env: "OPENGENI_COMPUTE_API_KEY" },
  ],
  // selfhosted needs NO per-box credentials: it is the user's own machine reached
  // over the agent's own enrollment. The enrollment-signing + relay-token secrets
  // are deployment-level (a single runtime secret, not per-active-backend creds),
  // wired in the connectivity/enrollment milestones (M4/M5), not here.
  selfhosted: [],
};

/** The required OPENGENI_* env var names for a backend (for the deployment manifest). */
export function requiredSandboxEnvForBackend(backend: z.infer<typeof SandboxBackend>): string[] {
  return (SANDBOX_REQUIRED_ENV[backend] ?? []).map((entry) => entry.env);
}

// Backends whose boxes run directly on the worker or API host (in-process
// processes, or the host's Docker daemon). They carry no credentials, so the
// credential table cannot tell whether an operator chose them: only the
// configured default backend may select one.
const HOST_SANDBOX_BACKENDS: ReadonlySet<z.infer<typeof SandboxBackend>> = new Set([
  "local",
  "docker",
]);

/**
 * Whether boxes on `backend` run directly on the worker or API host (as host
 * processes, or in the host's Docker daemon) rather than on a remote provider.
 * Such a backend is served only as the deployment default.
 */
export function isHostSandboxBackend(backend: z.infer<typeof SandboxBackend>): boolean {
  return HOST_SANDBOX_BACKENDS.has(backend);
}

/**
 * The deployment's configured default backend, even when `settings` has been
 * rebound to a session's stored backend for one session's work.
 */
export function deploymentSandboxBackend(
  settings: Pick<Settings, "sandboxBackend" | "deploymentSandboxBackend">,
): z.infer<typeof SandboxBackend> {
  return settings.deploymentSandboxBackend ?? settings.sandboxBackend;
}

/**
 * The startup error for a deployment that still selects a removed backend. The
 * Helm chart refuses the same configuration before an upgrade changes
 * anything; this covers installs that set the environment directly.
 */
export const RETIRED_OPENSANDBOX_BACKEND_MESSAGE =
  "OPENGENI_SANDBOX_BACKEND=opensandbox: OpenSandbox was removed in this version of Opengeni. " +
  "Set OPENGENI_SANDBOX_BACKEND=compute (Opengeni compute; its hosts need /dev/kvm), or " +
  "OPENGENI_SANDBOX_BACKEND=selfhosted to use Connected Machines. See the release notes for " +
  "the switch and for removing the leftover OpenSandbox components.";

/** Throw the actionable startup error when `backend` names a removed backend. */
export function assertSandboxBackendNotRetired(backend: unknown): void {
  const value = typeof backend === "string" ? backend.trim().toLowerCase() : backend;
  if (isRetiredSandboxBackend(value)) throw new Error(RETIRED_OPENSANDBOX_BACKEND_MESSAGE);
}

/**
 * The upgrade check the Helm chart's pre-upgrade migration Job runs before it
 * changes the database: the sandbox backend each enabled workload will get, as
 * the chart passes it (`OPENGENI_UPGRADE_CHECK_*`, see
 * deploy/helm/opengeni/templates/_retired-sandbox-backend.tpl). A workload's
 * own `extraEnv` value wins over the runtime Secret, which wins over the
 * ConfigMap, as in its pods. Throws the startup error, naming the workload,
 * when any of them still selects a removed backend, and refuses a value that
 * uses Kubernetes `$(NAME)` expansion, which only the workload's own pod can
 * resolve. Without the chart's variables (other installers) it checks nothing.
 * The chart's standalone check Job applies the same rule with the image's own
 * Bun (deploy/helm/opengeni/files/retired-sandbox-backend-check.js).
 */
export function assertUpgradeWorkloadsSandboxBackendNotRetired(
  env: Record<string, string | undefined>,
): void {
  const workloads = (env.OPENGENI_UPGRADE_CHECK_WORKLOADS ?? "")
    .split(",")
    .map((workload) => workload.trim())
    .filter(Boolean);
  const base =
    env.OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_SECRET ??
    env.OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_CONFIG;
  for (const workload of workloads) {
    // The catalog import Job has no override of its own, and the migration Job
    // only its separate migration Secret; otherwise they get `base`.
    const value = env[`OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_${workload.toUpperCase()}`] ?? base;
    const label =
      workload === "catalog-import"
        ? "catalog import Job"
        : workload === "migrations"
          ? "migration Job"
          : workload;
    if (value?.includes("$(")) {
      throw new Error(
        `The ${label} sets OPENGENI_SANDBOX_BACKEND through Kubernetes variable expansion, ` +
          "which this check cannot resolve. Set it to a literal value, or read it with valueFrom " +
          "from a ConfigMap or Secret key, then upgrade again.",
      );
    }
    try {
      assertSandboxBackendNotRetired(value);
    } catch (error) {
      throw new Error(`The ${label} would start with ${(error as Error).message}`, {
        cause: error,
      });
    }
  }
}

/**
 * The backend a stored route runs on now. A session, turn or schedule stored
 * before its backend was removed names that backend; it continues on the
 * deployment's backend. Every other stored backend is kept as it is.
 */
export function currentSandboxBackendFor(
  settings: Pick<Settings, "sandboxBackend" | "deploymentSandboxBackend">,
  stored: z.infer<typeof SandboxBackend>,
): z.infer<typeof SandboxBackend> {
  return isRetiredSandboxBackend(stored) ? deploymentSandboxBackend(settings) : stored;
}

/**
 * A stored session or turn with its backend replaced by the one it runs on now
 * (`currentSandboxBackendFor`). Returns the same object when nothing changes.
 */
export function withCurrentSandboxBackend<
  T extends { sandboxBackend: z.infer<typeof SandboxBackend> },
>(settings: Pick<Settings, "sandboxBackend" | "deploymentSandboxBackend">, stored: T): T {
  const current = currentSandboxBackendFor(settings, stored.sandboxBackend);
  return current === stored.sandboxBackend ? stored : { ...stored, sandboxBackend: current };
}

/**
 * Whether a box on `backend` must not be built here: it is a host backend
 * (`local`, `docker`) that this deployment does not serve, judged by
 * `sandboxBackendServed` against the deployment's own default rather than a
 * session's rebound `sandboxBackend`. Remote providers are never refused here;
 * they keep their own credential validation.
 */
export function hostSandboxBackendRefused(
  settings: Settings,
  backend: z.infer<typeof SandboxBackend>,
): boolean {
  if (!HOST_SANDBOX_BACKENDS.has(backend)) return false;
  const deploymentBackend = deploymentSandboxBackend(settings);
  return !sandboxBackendServed({ ...settings, sandboxBackend: deploymentBackend }, backend);
}

/** The user-facing reason a session on a refused host backend gets no box. */
export const UNSERVED_HOST_SANDBOX_BACKEND_MESSAGE =
  "This chat is set up to run its sandbox directly on the server, which this deployment " +
  "does not allow, so no sandbox was started and nothing ran. Start a new chat to use " +
  "this deployment's sandbox.";

/**
 * Whether this deployment serves NEW sessions on `backend`. The single source
 * of truth for every session-creation path (REST/SDK, `session_create`,
 * scheduled and event-triggered runs):
 *
 * - the configured default (`OPENGENI_SANDBOX_BACKEND`) is always served;
 * - `none` (a boxless session) is always served, it executes nothing;
 * - `selfhosted` is served when Connected Machines are enabled;
 * - a provider backend is served when the operator configured its credentials
 *   (every `SANDBOX_REQUIRED_ENV` entry is set), the same table that boot
 *   validation requires for the default backend;
 * - a host backend (`local`, `docker`) is served only as the default.
 *
 * Existing sessions and shared-box children keep their stored backend; this
 * gate only decides what a create request may newly select.
 */
export function sandboxBackendServed(
  settings: Settings,
  backend: z.infer<typeof SandboxBackend>,
): boolean {
  if (isRetiredSandboxBackend(backend)) return false;
  if (backend === settings.sandboxBackend || backend === "none") return true;
  if (backend === "selfhosted") return settings.sandboxSelfhostedEnabled === true;
  if (HOST_SANDBOX_BACKENDS.has(backend)) return false;
  const required = SANDBOX_REQUIRED_ENV[backend];
  if (!required || required.length === 0) return false;
  return required.every((entry) => {
    const value = settings[entry.field];
    return typeof value === "string"
      ? value.trim().length > 0
      : value !== undefined && value !== null;
  });
}

/** Every backend this deployment serves for new sessions, in enum order. */
export function servedSandboxBackends(settings: Settings): z.infer<typeof SandboxBackend>[] {
  return SandboxBackend.options.filter((backend) => sandboxBackendServed(settings, backend));
}

/**
 * Whether this deployment offers its admins "Create Slack app": only when it
 * opted in and none of the Slack app's settings is configured yet, so a
 * configured app is never replaced from the browser.
 */
export function slackAppManifestSetupOpen(
  settings: Pick<
    Settings,
    "slackAppManifestSetupEnabled" | "slackClientId" | "slackClientSecret" | "slackSigningSecret"
  >,
): boolean {
  return (
    settings.slackAppManifestSetupEnabled === true &&
    !settings.slackClientId?.trim() &&
    !settings.slackClientSecret?.trim() &&
    !settings.slackSigningSecret?.trim()
  );
}

/**
 * The deployment settings the Opengeni Slack app still needs, in setup order.
 * The integrations state secret is not listed: startup already refuses
 * integrations without one, and the chart generates it.
 */
export function slackAppMissingSettings(
  settings: Pick<
    Settings,
    "slackClientId" | "slackClientSecret" | "slackSigningSecret" | "integrationsEnabled"
  >,
): string[] {
  return [
    ...(settings.slackClientId?.trim() ? [] : ["OPENGENI_SLACK_CLIENT_ID"]),
    ...(settings.slackClientSecret?.trim() ? [] : ["OPENGENI_SLACK_CLIENT_SECRET"]),
    ...(settings.slackSigningSecret?.trim() ? [] : ["OPENGENI_SLACK_SIGNING_SECRET"]),
    ...(settings.integrationsEnabled ? [] : ["OPENGENI_INTEGRATIONS_ENABLED"]),
  ];
}

/**
 * Whether a managed deployment lets its organization admins create its GitHub
 * App in the app: only when it opted in and no App is configured yet, so a
 * configured App can never be replaced from the browser.
 */
export function githubAppManifestSetupOpen(
  settings: Pick<Settings, "githubAppManifestSetupEnabled" | "githubAppId" | "githubAppPrivateKey">,
): boolean {
  return (
    settings.githubAppManifestSetupEnabled === true &&
    !settings.githubAppId?.trim() &&
    !settings.githubAppPrivateKey?.trim()
  );
}

/** The actionable create-time error for a backend this deployment does not serve. */
export function unservedSandboxBackendMessage(
  settings: Settings,
  backend: z.infer<typeof SandboxBackend>,
): string {
  if (isRetiredSandboxBackend(backend)) {
    return (
      `sandboxBackend "${backend}" was removed from Opengeni. ` +
      `Omit sandboxBackend to use the deployment default ("${deploymentSandboxBackend(settings)}").`
    );
  }
  return (
    `sandboxBackend "${backend}" is not available in this deployment. ` +
    `Available: ${servedSandboxBackends(settings).join(", ")}. ` +
    `Omit sandboxBackend to use the deployment default ("${settings.sandboxBackend}").`
  );
}

function optionalEnvironmentValue(name: string, source: NodeJS.ProcessEnv): string | undefined {
  const value = source[name];
  return value && value.trim().length > 0 ? value : undefined;
}

// getSettings runs per request in some processes; say this once per process.
let idleCommandContainmentDisabledWarned = false;

export function getSettings(source: NodeJS.ProcessEnv = process.env): Settings {
  const optional = (name: string): string | undefined => optionalEnvironmentValue(name, source);
  const modelCatalogSource = optional("OPENGENI_MODEL_CATALOG_SOURCE");
  const openaiProvider = optional("OPENGENI_OPENAI_PROVIDER");
  const openaiBaseUrl = optional("OPENGENI_OPENAI_BASE_URL") ?? optional("OPENAI_BASE_URL");
  const publicOpenAi = openaiProvider !== "azure" && isDirectOpenAiApiBaseUrl(openaiBaseUrl);
  const modelCostPolicyJson =
    optional("OPENGENI_MODEL_COST_POLICY_JSON") ??
    (modelCatalogSource === "database" ? "{}" : DEFAULT_MODEL_COST_POLICY_JSON);
  const raw = {
    serviceName: optional("OPENGENI_SERVICE_NAME"),
    environment: optional("OPENGENI_ENVIRONMENT"),
    deploymentRevision:
      optional("OPENGENI_DEPLOYMENT_REVISION") ??
      optional("SOURCE_VERSION") ??
      optional("GITHUB_SHA"),
    serverVersion: optional("OPENGENI_SERVER_VERSION"),
    databaseUrl: optional("OPENGENI_DATABASE_URL"),
    databasePasswordFile: optional("OPENGENI_DATABASE_PASSWORD_FILE"),
    databasePreviousPasswordFile: optional("OPENGENI_DATABASE_PREVIOUS_PASSWORD_FILE"),
    databaseNotificationUrl: optional("OPENGENI_DATABASE_NOTIFICATION_URL"),
    apiDatabasePoolMax: optional("OPENGENI_API_DATABASE_POOL_MAX"),
    databasePreparedStatements: optional("OPENGENI_DATABASE_PREPARED_STATEMENTS"),
    databasePoolIdleTimeoutSeconds: optional("OPENGENI_DATABASE_POOL_IDLE_TIMEOUT_SECONDS"),
    databasePoolMaxLifetimeSeconds: optional("OPENGENI_DATABASE_POOL_MAX_LIFETIME_SECONDS"),
    workerDatabaseWarmConnections: optional("OPENGENI_WORKER_DATABASE_WARM_CONNECTIONS"),
    scheduledTaskStartSpacingMs: optional("OPENGENI_SCHEDULED_TASK_START_SPACING_MS"),
    scheduledTaskStartMaxDelayMs: optional("OPENGENI_SCHEDULED_TASK_START_MAX_DELAY_MS"),
    dbSchema: optional("OPENGENI_DB_SCHEMA"),
    rlsStrategy: optional("OPENGENI_RLS_STRATEGY"),
    runtimeDatabaseRole: optional("OPENGENI_RUNTIME_DATABASE_ROLE"),
    natsUrl: optional("OPENGENI_NATS_URL"),
    natsClusterSize: optional("OPENGENI_NATS_CLUSTER_SIZE"),
    temporalHost: optional("OPENGENI_TEMPORAL_HOST"),
    temporalNamespace: optional("OPENGENI_TEMPORAL_NAMESPACE"),
    temporalTaskQueue: optional("OPENGENI_TEMPORAL_TASK_QUEUE"),
    temporalTlsEnabled: optional("OPENGENI_TEMPORAL_TLS_ENABLED"),
    temporalApiKey: optional("OPENGENI_TEMPORAL_API_KEY"),
    temporalTlsServerName: optional("OPENGENI_TEMPORAL_TLS_SERVER_NAME"),
    temporalTlsRootCaCertificateBase64: optional(
      "OPENGENI_TEMPORAL_TLS_ROOT_CA_CERTIFICATE_BASE64",
    ),
    temporalTlsClientCertificateBase64: optional("OPENGENI_TEMPORAL_TLS_CLIENT_CERTIFICATE_BASE64"),
    temporalTlsClientPrivateKeyBase64: optional("OPENGENI_TEMPORAL_TLS_CLIENT_PRIVATE_KEY_BASE64"),
    orchestrator: optional("OPENGENI_ORCHESTRATOR"),
    orchestratorDrain: optional("OPENGENI_ORCHESTRATOR_DRAIN"),
    orchestratorTurnLeaseMs: optional("OPENGENI_ORCHESTRATOR_TURN_LEASE_MS"),
    orchestratorMaxSessionLoops: optional("OPENGENI_ORCHESTRATOR_MAX_SESSION_LOOPS"),
    orchestratorControlPoolMax: optional("OPENGENI_ORCHESTRATOR_CONTROL_POOL_MAX"),
    orchestratorTurnPoolMax: optional("OPENGENI_ORCHESTRATOR_TURN_POOL_MAX"),
    temporalHostConfigured: optional("OPENGENI_TEMPORAL_HOST") ? "true" : undefined,
    startupDependencyRetryAttempts: optional("OPENGENI_STARTUP_DEPENDENCY_RETRY_ATTEMPTS"),
    startupDependencyRetryInitialDelayMs: optional(
      "OPENGENI_STARTUP_DEPENDENCY_RETRY_INITIAL_DELAY_MS",
    ),
    startupDependencyRetryMaxDelayMs: optional("OPENGENI_STARTUP_DEPENDENCY_RETRY_MAX_DELAY_MS"),
    turnWorkerConcurrencyMode: optional("OPENGENI_TURN_WORKER_CONCURRENCY_MODE"),
    turnWorkerMaxConcurrentTurns: optional("OPENGENI_TURN_WORKER_MAX_CONCURRENT_TURNS"),
    turnWorkerTargetCpuUsage: optional("OPENGENI_TURN_WORKER_TARGET_CPU_USAGE"),
    turnWorkerTargetMemoryUsage: optional("OPENGENI_TURN_WORKER_TARGET_MEMORY_USAGE"),
    turnWorkerEmergencyMemoryUsage: optional("OPENGENI_TURN_WORKER_EMERGENCY_MEMORY_USAGE"),
    turnWorkerMemoryGuardIntervalMs: optional("OPENGENI_TURN_WORKER_MEMORY_GUARD_INTERVAL_MS"),
    turnWorkerMemoryGuardSustainMs: optional("OPENGENI_TURN_WORKER_MEMORY_GUARD_SUSTAIN_MS"),
    turnWorkerShutdownGraceMs: optional("OPENGENI_TURN_WORKER_SHUTDOWN_GRACE_MS"),
    turnWorkerShutdownForceMs: optional("OPENGENI_TURN_WORKER_SHUTDOWN_FORCE_MS"),
    observabilityStructuredLogs: optional("OPENGENI_OBSERVABILITY_STRUCTURED_LOGS"),
    observabilityMetricsEnabled: optional("OPENGENI_OBSERVABILITY_METRICS_ENABLED"),
    observabilityOtlpEndpoint:
      optional("OPENGENI_OTEL_EXPORTER_OTLP_ENDPOINT") ?? optional("OTEL_EXPORTER_OTLP_ENDPOINT"),
    observabilityOtlpHeaders:
      optional("OPENGENI_OTEL_EXPORTER_OTLP_HEADERS") ?? optional("OTEL_EXPORTER_OTLP_HEADERS"),
    observabilityDiagnosticsEndpoint: optional("OPENGENI_OBSERVABILITY_DIAGNOSTICS_ENDPOINT"),
    observabilityTrustIncomingTraceContext: optional(
      "OPENGENI_OBSERVABILITY_TRUST_INCOMING_TRACE_CONTEXT",
    ),
    observabilityDiagnosticsHeaders: optional("OPENGENI_OBSERVABILITY_DIAGNOSTICS_HEADERS"),
    analyticsEnabled: optional("OPENGENI_ANALYTICS_ENABLED"),
    analyticsConsentRequired: optional("OPENGENI_ANALYTICS_CONSENT_REQUIRED"),
    analyticsReoClientId: optional("OPENGENI_ANALYTICS_REO_CLIENT_ID"),
    analyticsPosthogProjectKey: optional("OPENGENI_ANALYTICS_POSTHOG_PROJECT_KEY"),
    analyticsPosthogHost: optional("OPENGENI_ANALYTICS_POSTHOG_HOST"),
    analyticsGa4MeasurementId: optional("OPENGENI_ANALYTICS_GA4_MEASUREMENT_ID"),
    legalPrivacyPolicyUrl: optional("OPENGENI_LEGAL_PRIVACY_POLICY_URL"),
    legalTermsOfServiceUrl: optional("OPENGENI_LEGAL_TERMS_OF_SERVICE_URL"),
    supportEmail: optional("OPENGENI_SUPPORT_EMAIL"),
    dataHostingLocation: optional("OPENGENI_DATA_HOSTING_LOCATION"),
    legalSubprocessorsUrl: optional("OPENGENI_LEGAL_SUBPROCESSORS_URL"),
    publicBaseUrl: optional("OPENGENI_PUBLIC_BASE_URL"),
    webhookBaseUrl: optional("OPENGENI_WEBHOOK_BASE_URL"),
    identityIssuerUrl: optional("OPENGENI_IDENTITY_ISSUER_URL"),
    identityIssuerBucket: optional("OPENGENI_IDENTITY_ISSUER_BUCKET"),
    documentationUrl: optional("OPENGENI_DOCUMENTATION_URL"),
    mcpOauthEnabled: optional("OPENGENI_MCP_OAUTH_ENABLED"),
    apiTrustedProxyHops: optional("OPENGENI_API_TRUSTED_PROXY_HOPS"),
    apiTrustedProxyCidrs: optional("OPENGENI_API_TRUSTED_PROXY_CIDRS"),
    webBaseUrl: optional("OPENGENI_WEB_BASE_URL"),
    officeAddinName: optional("OPENGENI_OFFICE_ADDIN_NAME"),
    officeAddinInstallUrl: optional("OPENGENI_OFFICE_ADDIN_INSTALL_URL"),
    browserExtensionName: optional("OPENGENI_BROWSER_EXTENSION_NAME"),
    browserExtensionInstallUrl: optional("OPENGENI_BROWSER_EXTENSION_INSTALL_URL"),
    agentReleasesBaseUrl: optional("OPENGENI_AGENT_RELEASES_BASE_URL"),
    agentStableVersion: optional("OPENGENI_AGENT_STABLE_VERSION"),
    agentBetaVersion: optional("OPENGENI_AGENT_BETA_VERSION"),
    desktopStableVersion: optional("OPENGENI_DESKTOP_STABLE_VERSION"),
    desktopReleaseLookupEnabled: optional("OPENGENI_DESKTOP_RELEASE_LOOKUP_ENABLED"),
    mcpRegistryDiscoveryEnabled: optional("OPENGENI_MCP_REGISTRY_DISCOVERY_ENABLED"),
    mcpToolListCacheEnabled: optional("OPENGENI_MCP_TOOL_LIST_CACHE_ENABLED"),
    agentAutoUpdate: optional("OPENGENI_AGENT_AUTO_UPDATE"),
    productAccessMode: optional("OPENGENI_PRODUCT_ACCESS_MODE"),
    billingMode: optional("OPENGENI_BILLING_MODE"),
    verifiedSignupTrialCreditsEnabled: optional("OPENGENI_VERIFIED_SIGNUP_TRIAL_CREDITS_ENABLED"),
    creditPromotionPolicy: optional("OPENGENI_CREDIT_PROMOTION_POLICY_JSON"),
    entitlementsMode: optional("OPENGENI_ENTITLEMENTS_MODE"),
    usageLimitsMode: optional("OPENGENI_USAGE_LIMITS_MODE"),
    usageAllowancesEnabled: optional("OPENGENI_USAGE_ALLOWANCES_ENABLED"),
    staticEntitlementsJson: optional("OPENGENI_STATIC_ENTITLEMENTS_JSON"),
    staticUsageLimitsJson: optional("OPENGENI_STATIC_USAGE_LIMITS_JSON"),
    delegationSecret: optional("OPENGENI_DELEGATION_SECRET"),
    delegationSecretPrevious: optional("OPENGENI_DELEGATION_SECRET_PREVIOUS"),
    defaultFirstPartyMcpTools: optional("OPENGENI_DEFAULT_FIRST_PARTY_MCP_TOOLS"),
    allowedFirstPartyMcpTools: optional("OPENGENI_ALLOWED_FIRST_PARTY_MCP_TOOLS"),
    artifactMaterializerDeployed: optional("OPENGENI_ARTIFACT_MATERIALIZER_DEPLOYED"),
    artifactPdfConversionDeployed: optional("OPENGENI_ARTIFACT_PDF_CONVERSION_DEPLOYED"),
    streamTokenSecret: optional("OPENGENI_STREAM_TOKEN_SECRET"),
    streamControlEnabled: optional("OPENGENI_STREAM_CONTROL_ENABLED"),
    ogtoolPackageSpec: optional("OPENGENI_OGTOOL_PACKAGE_SPEC"),
    environmentsEncryptionKey: optional("OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY"),
    onePasswordFakeTokens: optional("OPENGENI_ONEPASSWORD_FAKE_TOKENS"),
    protonPassCliPath: optional("OPENGENI_PROTON_PASS_CLI_PATH"),
    integrationsEnabled: optional("OPENGENI_INTEGRATIONS_ENABLED"),
    googleConnectorSetupEnabled: optional("OPENGENI_GOOGLE_CONNECTOR_SETUP_ENABLED"),
    googleDriveMcpEnabled: optional("OPENGENI_GOOGLE_DRIVE_MCP_ENABLED"),
    googleCalendarEnabled: optional("OPENGENI_GOOGLE_CALENDAR_ENABLED"),
    microsoftTeamsToolsEnabled: optional("OPENGENI_MICROSOFT_TEAMS_TOOLS_ENABLED"),
    microsoftDynamicsClientId: optional("OPENGENI_MICROSOFT_DYNAMICS_CLIENT_ID"),
    microsoftDynamicsClientSecret: optional("OPENGENI_MICROSOFT_DYNAMICS_CLIENT_SECRET"),
    microsoftTeamsAllowedWorkspaceIds: optional("OPENGENI_MICROSOFT_TEAMS_ALLOWED_WORKSPACE_IDS"),
    teamsBotEnabled: optional("OPENGENI_TEAMS_BOT_ENABLED"),
    teamsBotAllowedTenantIds: optional("OPENGENI_TEAMS_BOT_ALLOWED_TENANT_IDS"),
    teamsBotAllowedChannelIds: optional("OPENGENI_TEAMS_BOT_ALLOWED_CHANNEL_IDS"),
    teamsBotAllowedGroupChatIds: optional("OPENGENI_TEAMS_BOT_ALLOWED_GROUP_CHAT_IDS"),
    teamsBotSetupAdminIds: optional("OPENGENI_TEAMS_BOT_SETUP_ADMIN_IDS"),
    teamsBotSelfServeSetupEnabled: optional("OPENGENI_TEAMS_BOT_SELF_SERVE_SETUP_ENABLED"),
    teamsWorkspaceRoutingEnabled: optional("OPENGENI_TEAMS_WORKSPACE_ROUTING_ENABLED"),
    organizationInstructionsEnabled: optional("OPENGENI_ORGANIZATION_INSTRUCTIONS_ENABLED"),
    teamsBotClientId: optional("OPENGENI_TEAMS_BOT_CLIENT_ID"),
    teamsBotClientSecret: optional("OPENGENI_TEAMS_BOT_CLIENT_SECRET"),
    teamsBotTenantId: optional("OPENGENI_TEAMS_BOT_TENANT_ID"),
    teamsAppName: optional("OPENGENI_TEAMS_APP_NAME"),
    integrationsStateSecret: optional("OPENGENI_INTEGRATIONS_STATE_SECRET"),
    integrationsAllowPrivateNetworkTargets: optional(
      "OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS",
    ),
    modelEndpointsAllowPrivateNetworkTargets: optional(
      "OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS",
    ),
    modelEndpointsLocalhostAddress: optional("OPENGENI_MODEL_ENDPOINTS_LOCALHOST_ADDRESS"),
    integrationsPrivateNetworkAllowedHosts: optional(
      "OPENGENI_INTEGRATIONS_PRIVATE_NETWORK_ALLOWED_HOSTS",
    ),
    privacyOnlyMeAllowed: optional("OPENGENI_PRIVACY_ONLY_ME_ALLOWED"),
    privacyWorkspaceDefaultRequired: optional("OPENGENI_PRIVACY_WORKSPACE_DEFAULT_REQUIRED"),
    privacyAdminScheduleSummariesRequired: optional(
      "OPENGENI_PRIVACY_ADMIN_SCHEDULE_SUMMARIES_REQUIRED",
    ),
    privacyChatShareLinksAllowed: optional("OPENGENI_PRIVACY_CHAT_SHARE_LINKS_ALLOWED"),
    integrationsOauthClientsJson: optional("OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON"),
    connectResultPageTextJson: optional("OPENGENI_CONNECT_RESULT_PAGE_TEXT_JSON"),
    gmailWatchTopicName: optional("OPENGENI_GMAIL_WATCH_TOPIC_NAME"),
    slackClientId: optional("OPENGENI_SLACK_CLIENT_ID"),
    slackClientSecret: optional("OPENGENI_SLACK_CLIENT_SECRET"),
    slackSigningSecret: optional("OPENGENI_SLACK_SIGNING_SECRET"),
    slackAccessMode: optional("OPENGENI_SLACK_ACCESS_MODE"),
    slackBotDisplayName: optional("OPENGENI_SLACK_BOT_DISPLAY_NAME"),
    slackCommand: optional("OPENGENI_SLACK_COMMAND"),
    slackAppManifestSetupEnabled: optional("OPENGENI_SLACK_APP_MANIFEST_SETUP_ENABLED"),
    fikenClientId: optional("OPENGENI_FIKEN_OAUTH_CLIENT_ID"),
    fikenClientSecret: optional("OPENGENI_FIKEN_OAUTH_CLIENT_SECRET"),
    googleDriveWorkspaceEventsEnabled: optional("OPENGENI_GOOGLE_DRIVE_WORKSPACE_EVENTS_ENABLED"),
    maxNestedAgentDepth: optional("OPENGENI_MAX_NESTED_AGENT_DEPTH"),
    socialOauthClientsJson: optional("OPENGENI_SOCIAL_OAUTH_CLIENTS_JSON"),
    nangoSecretKey: optional("OPENGENI_NANGO_SECRET_KEY"),
    nangoApiBaseUrl: optional("OPENGENI_NANGO_API_BASE_URL"),
    nangoWebhookSigningKey: optional("OPENGENI_NANGO_WEBHOOK_SIGNING_KEY"),
    goalMaxAutoContinuations: optional("OPENGENI_GOAL_MAX_AUTO_CONTINUATIONS"),
    goalIdleBackoffMs: optional("OPENGENI_GOAL_IDLE_BACKOFF_MS"),
    goalIdleBackoffMaxMs: optional("OPENGENI_GOAL_IDLE_BACKOFF_MAX_MS"),
    childLifecycleNoticesEnabled: optional("OPENGENI_CHILD_LIFECYCLE_NOTICES_ENABLED"),
    storedCommandOutputRedactionEnabled: optional(
      "OPENGENI_STORED_COMMAND_OUTPUT_REDACTION_ENABLED",
    ),
    sessionUsageLimitsEnabled: optional("OPENGENI_SESSION_USAGE_LIMITS_ENABLED"),
    slackWorkspaceRoutingEnabled: optional("OPENGENI_SLACK_WORKSPACE_ROUTING_ENABLED"),
    eventTriggersEnabled: optional("OPENGENI_EVENT_TRIGGERS_ENABLED"),
    automationMaxChainDepth: optional("OPENGENI_AUTOMATION_MAX_CHAIN_DEPTH"),
    agentMaxModelCallsPerTurn: optional("OPENGENI_AGENT_MAX_MODEL_CALLS_PER_TURN"),
    contextWindowTokens: optional("OPENGENI_CONTEXT_WINDOW_TOKENS"),
    contextEffectiveWindowTokens: optional("OPENGENI_CONTEXT_EFFECTIVE_WINDOW_TOKENS"),
    idleContextCompactionEnabled: optional("OPENGENI_IDLE_CONTEXT_COMPACTION_ENABLED"),
    contextCompactionThresholdRatio: optional("OPENGENI_COMPACTION_THRESHOLD_RATIO"),
    contextReservedOutputTokens: optional("OPENGENI_CONTEXT_RESERVED_OUTPUT_TOKENS"),
    contextAutoCompactThresholdTokens: optional("OPENGENI_CONTEXT_AUTO_COMPACT_THRESHOLD_TOKENS"),
    modelToolOutputTruncationTokens: optional("OPENGENI_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS"),
    authRequired: optional("OPENGENI_AUTH_REQUIRED"),
    accessKey: optional("OPENGENI_ACCESS_KEY"),
    authAllowHealth: optional("OPENGENI_AUTH_ALLOW_HEALTH"),
    authAllowMetrics: optional("OPENGENI_AUTH_ALLOW_METRICS"),
    apiHost: optional("OPENGENI_API_HOST"),
    apiPort: optional("OPENGENI_API_PORT"),
    apiMetricsPort: optional("OPENGENI_API_METRICS_PORT"),
    apiShutdownGraceMs: optional("OPENGENI_API_SHUTDOWN_GRACE_MS"),
    workerHttpPort: optional("OPENGENI_WORKER_HTTP_PORT"),
    opengeniMcpInternalUrl: optional("OPENGENI_MCP_INTERNAL_URL"),
    opengeniMcpUrl: optional("OPENGENI_MCP_URL"),
    corsAllowOriginRegex: optional("OPENGENI_CORS_ALLOW_ORIGIN_REGEX"),
    interactionViewerOrigins: optional("OPENGENI_INTERACTION_VIEWER_ORIGINS"),
    localAllowedOrigins: optional("OPENGENI_LOCAL_ALLOWED_ORIGINS"),
    landingOrigins: optional("OPENGENI_LANDING_ORIGINS"),
    openaiProvider,
    openaiApiKey: optional("OPENGENI_OPENAI_API_KEY") ?? optional("OPENAI_API_KEY"),
    openaiBaseUrl,
    openaiModel: optional("OPENGENI_OPENAI_MODEL") ?? (publicOpenAi ? undefined : "gpt-6.2-astra"),
    openaiAllowedModels:
      optional("OPENGENI_OPENAI_ALLOWED_MODELS") ??
      (publicOpenAi ? undefined : "gpt-6.2-astra,gpt-6.2-sol,gpt-6-sol,gpt-6-luna"),
    vercelAiGatewayApiKey: optional("OPENGENI_VERCEL_AI_GATEWAY_API_KEY"),
    imageGenerationModel: optional("OPENGENI_IMAGE_GENERATION_MODEL"),
    imageGenerationOpengeniCreditsEnabled: optional(
      "OPENGENI_IMAGE_GENERATION_OPENGENI_CREDITS_ENABLED",
    ),
    imageGenerationCreditMicrosPerImage: optional(
      "OPENGENI_IMAGE_GENERATION_CREDIT_MICROS_PER_IMAGE",
    ),
    videoGenerationPollIntervalMs: optional("OPENGENI_VIDEO_GENERATION_POLL_INTERVAL_MS"),
    videoGenerationRecoveryDeadlineMs: optional("OPENGENI_VIDEO_GENERATION_RECOVERY_DEADLINE_MS"),
    videoGenerationReferenceUrlTtlSeconds: optional(
      "OPENGENI_VIDEO_GENERATION_REFERENCE_URL_TTL_SECONDS",
    ),
    videoGenerationMaxConcurrentPerWorkspace: optional(
      "OPENGENI_VIDEO_GENERATION_MAX_CONCURRENT_PER_WORKSPACE",
    ),
    videoGenerationWorkspaceQuotaBytes: optional("OPENGENI_VIDEO_GENERATION_WORKSPACE_QUOTA_BYTES"),
    retainedImageWorkspaceQuotaBytes: optional("OPENGENI_RETAINED_IMAGE_WORKSPACE_QUOTA_BYTES"),
    retainedImageWorkspaceQuotaOverrides: optional(
      "OPENGENI_RETAINED_IMAGE_WORKSPACE_QUOTA_OVERRIDES",
    ),
    videoGenerationTempDirectory: optional("OPENGENI_VIDEO_GENERATION_TEMP_DIRECTORY"),
    videoGenerationFfprobePath: optional("OPENGENI_VIDEO_GENERATION_FFPROBE_PATH"),
    videoGenerationCredit480pMicrosPerSecond: optional(
      "OPENGENI_VIDEO_GENERATION_CREDIT_480P_MICROS_PER_SECOND",
    ),
    videoGenerationCredit720pMicrosPerSecond: optional(
      "OPENGENI_VIDEO_GENERATION_CREDIT_720P_MICROS_PER_SECOND",
    ),
    voiceInputMaxDurationSeconds: optional("OPENGENI_VOICE_INPUT_MAX_DURATION_SECONDS"),
    voiceInputMaxSizeBytes: optional("OPENGENI_VOICE_INPUT_MAX_SIZE_BYTES"),
    voiceInputResumableMaxDurationSeconds: optional(
      "OPENGENI_VOICE_INPUT_RESUMABLE_MAX_DURATION_SECONDS",
    ),
    voiceInputResumableMaxSizeBytes: optional("OPENGENI_VOICE_INPUT_RESUMABLE_MAX_SIZE_BYTES"),
    voiceInputResumableMaxChunkSizeBytes: optional(
      "OPENGENI_VOICE_INPUT_RESUMABLE_MAX_CHUNK_SIZE_BYTES",
    ),
    sessionArchiveEnabled: optional("OPENGENI_SESSION_ARCHIVE_ENABLED"),
    sessionArchiveIdleDays: optional("OPENGENI_SESSION_ARCHIVE_IDLE_DAYS"),
    voiceInputFfmpegPath: optional("OPENGENI_VOICE_INPUT_FFMPEG_PATH"),
    recordingSpeakersBinaryPath: optional("OPENGENI_RECORDING_SPEAKERS_BINARY_PATH"),
    recordingSpeakerModelsDir: optional("OPENGENI_RECORDING_SPEAKER_MODELS_DIR"),
    recordingSpeakerModelsArtifact: optional("OPENGENI_RECORDING_SPEAKER_MODELS_ARTIFACT"),
    recordingSpeakerModelsCacheDir: optional("OPENGENI_RECORDING_SPEAKER_MODELS_CACHE_DIR"),
    recordingWordAlignment: optional("OPENGENI_RECORDING_WORD_ALIGNMENT"),
    recordingAzureSpeechEndpoint: optional("OPENGENI_RECORDING_AZURE_SPEECH_ENDPOINT"),
    recordingAzureSpeechApiKey: optional("OPENGENI_RECORDING_AZURE_SPEECH_API_KEY"),
    awsTranscribeRegion: optional("OPENGENI_AWS_TRANSCRIBE_REGION"),
    awsTranscribeLanguageOptions: optional("OPENGENI_AWS_TRANSCRIBE_LANGUAGE_OPTIONS"),
    recordingTranscriptionDefault: optional("OPENGENI_RECORDING_TRANSCRIPTION_DEFAULT"),
    recordingLiveTranscription: optional("OPENGENI_RECORDING_LIVE_TRANSCRIPTION"),
    speechToTextPinned: optional("OPENGENI_SPEECH_TO_TEXT_PINNED"),
    voiceInputProviderOrder: optional("OPENGENI_VOICE_INPUT_PROVIDER_ORDER"),
    voiceInputOpenaiEnabled: optional("OPENGENI_VOICE_INPUT_OPENAI_ENABLED"),
    voiceInputOpenaiApiKey: optional("OPENGENI_VOICE_INPUT_OPENAI_API_KEY"),
    voiceInputOpenaiBaseUrl: optional("OPENGENI_VOICE_INPUT_OPENAI_BASE_URL"),
    voiceInputOpenaiModel: optional("OPENGENI_VOICE_INPUT_OPENAI_MODEL"),
    voiceInputAzureEnabled: optional("OPENGENI_VOICE_INPUT_AZURE_ENABLED"),
    voiceInputAzureEndpoint: optional("OPENGENI_VOICE_INPUT_AZURE_ENDPOINT"),
    voiceInputAzureDeployment: optional("OPENGENI_VOICE_INPUT_AZURE_DEPLOYMENT"),
    voiceInputAzureApiVersion: optional("OPENGENI_VOICE_INPUT_AZURE_API_VERSION"),
    voiceInputAzureApiKey: optional("OPENGENI_VOICE_INPUT_AZURE_API_KEY"),
    voiceInputAzureAdToken: optional("OPENGENI_VOICE_INPUT_AZURE_AD_TOKEN"),
    azureLiveEndpoint: optional("OPENGENI_AZURE_LIVE_ENDPOINT"),
    azureLiveApiKey: optional("OPENGENI_AZURE_LIVE_API_KEY"),
    azureLiveDeployment: optional("OPENGENI_AZURE_LIVE_DEPLOYMENT"),
    azureLiveVoice: optional("OPENGENI_AZURE_LIVE_VOICE"),
    azureLivePricingJson: optional("OPENGENI_AZURE_LIVE_PRICING_JSON"),
    openaiLiveApiKey: optional("OPENGENI_OPENAI_LIVE_API_KEY"),
    openaiLiveRegion: optional("OPENGENI_OPENAI_LIVE_REGION"),
    openaiLivePricingJson: optional("OPENGENI_OPENAI_LIVE_PRICING_JSON"),
    openaiLiveStandbyIdleSeconds: optional("OPENGENI_OPENAI_LIVE_STANDBY_IDLE_SECONDS"),
    aiGatewayRealtimePricingJson: optional("OPENGENI_AI_GATEWAY_REALTIME_PRICING_JSON"),
    voiceInputMaiEndpoint: optional("OPENGENI_VOICE_INPUT_MAI_ENDPOINT"),
    voiceInputMaiApiKey: optional("OPENGENI_VOICE_INPUT_MAI_API_KEY"),
    voiceInputMaiApiVersion: optional("OPENGENI_VOICE_INPUT_MAI_API_VERSION"),
    voiceInputMaiPricingJson: optional("OPENGENI_VOICE_INPUT_MAI_PRICING_JSON"),
    voiceInputMaiModel: optional("OPENGENI_VOICE_INPUT_MAI_MODEL"),
    voiceInputAzureModel: optional("OPENGENI_VOICE_INPUT_AZURE_MODEL"),
    voiceInputOpenaiPricingJson: optional("OPENGENI_VOICE_INPUT_OPENAI_PRICING_JSON"),
    voiceInputAzurePricingJson: optional("OPENGENI_VOICE_INPUT_AZURE_PRICING_JSON"),
    creditMarginBpsOverride: optional("OPENGENI_CREDIT_MARGIN_BPS_OVERRIDE"),
    modelPricingJson: optional("OPENGENI_MODEL_PRICING_JSON"),
    modelCatalogSource,
    modelCostPolicyJson,
    modelNotesJson: optional("OPENGENI_MODEL_NOTES_JSON"),
    openrouterApiKey: optional("OPENGENI_OPENROUTER_API_KEY"),
    opperApiKey: optional("OPENGENI_OPPER_API_KEY"),
    managedModelsJson: optional("OPENGENI_MANAGED_MODELS_JSON"),
    modelProvidersJson: optional("OPENGENI_MODEL_PROVIDERS_JSON"),
    bedrockRegion: optional("OPENGENI_BEDROCK_REGION"),
    bedrockEndpointUrl: optional("OPENGENI_BEDROCK_ENDPOINT_URL"),
    bedrockModels: optional("OPENGENI_BEDROCK_MODELS"),
    bedrockModelDiscovery: optional("OPENGENI_BEDROCK_MODEL_DISCOVERY"),
    bedrockAttributionRoleArn: optional("OPENGENI_BEDROCK_ATTRIBUTION_ROLE_ARN"),
    builtinModelResidencyJson: optional("OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON"),
    sideFeatureResidencyJson: optional("OPENGENI_SIDE_FEATURE_RESIDENCY_JSON"),
    gptLiveResidencyJson: optional("OPENGENI_GPT_LIVE_RESIDENCY_JSON"),
    codexSubscriptionEnabled: optional("OPENGENI_CODEX_SUBSCRIPTION_ENABLED"),
    experimentApplyPatchThen: optional("OPENGENI_EXPERIMENT_APPLY_PATCH_THEN"),
    supergrokSubscriptionEnabled: optional("OPENGENI_SUPERGROK_SUBSCRIPTION_ENABLED"),
    antigravitySubscriptionEnabled: optional("OPENGENI_ANTIGRAVITY_SUBSCRIPTION_ENABLED"),
    antigravityOAuthClientId: optional("OPENGENI_ANTIGRAVITY_OAUTH_CLIENT_ID"),
    antigravityOAuthClientSecret: optional("OPENGENI_ANTIGRAVITY_OAUTH_CLIENT_SECRET"),
    antigravityOAuthRedirectUri: optional("OPENGENI_ANTIGRAVITY_OAUTH_REDIRECT_URI"),
    antigravityClientVersion: optional("OPENGENI_ANTIGRAVITY_CLIENT_VERSION"),
    antigravityClientBuild: optional("OPENGENI_ANTIGRAVITY_CLIENT_BUILD"),
    antigravitySubscriptionModels: [
      ...new Set(splitCsv(optional("OPENGENI_ANTIGRAVITY_SUBSCRIPTION_MODELS") ?? "")),
    ],
    claudeSubscriptionEnabled: optional("OPENGENI_CLAUDE_SUBSCRIPTION_ENABLED"),
    claudeCodeApiKeyEnabled: optional("OPENGENI_CLAUDE_CODE_API_KEY_ENABLED"),
    supergrokResponseStreamIdleTimeoutMs: optional(
      "OPENGENI_SUPERGROK_RESPONSE_STREAM_IDLE_TIMEOUT_MS",
    ),
    modelStreamIdleTimeoutMs: optional("OPENGENI_MODEL_STREAM_IDLE_TIMEOUT_MS"),
    modelStreamProgressTimeoutMs: optional("OPENGENI_MODEL_STREAM_PROGRESS_TIMEOUT_MS"),
    codexConnectedAppsEnabled: optional("OPENGENI_CODEX_CONNECTED_APPS_ENABLED"),
    codexToolSearchEnabled: optional("OPENGENI_CODEX_TOOL_SEARCH_ENABLED"),
    codexResponsesWebSocketEnabled: optional("OPENGENI_CODEX_RESPONSES_WEBSOCKET_ENABLED"),
    openaiResponsesWebSocketEnabled: optional("OPENGENI_OPENAI_RESPONSES_WEBSOCKET_ENABLED"),
    modelProviderHttp2Enabled: optional("OPENGENI_MODEL_PROVIDER_HTTP2_ENABLED"),
    lazyToolSearchEnabled: optional("OPENGENI_LAZY_TOOL_SEARCH_ENABLED"),
    decisionModelProvider: optional("OPENGENI_DECISION_MODEL_PROVIDER"),
    decisionModelId: optional("OPENGENI_DECISION_MODEL_ID"),
    decisionModelApiKey: optional("OPENGENI_DECISION_MODEL_API_KEY"),
    decisionModelBaseUrl: optional("OPENGENI_DECISION_MODEL_BASE_URL"),
    decisionModelEndpoint: optional("OPENGENI_DECISION_MODEL_ENDPOINT"),
    decisionModelAuth: optional("OPENGENI_DECISION_MODEL_AUTH"),
    toolSearchLoadThreshold: optional("OPENGENI_TOOL_SEARCH_LOAD_THRESHOLD"),
    publicDecisionModelProvider: optional("OPENGENI_PUBLIC_DECISION_MODEL_PROVIDER"),
    publicDecisionModelId: optional("OPENGENI_PUBLIC_DECISION_MODEL_ID"),
    publicDecisionModelApiKey: optional("OPENGENI_PUBLIC_DECISION_MODEL_API_KEY"),
    publicDecisionModelBaseUrl: optional("OPENGENI_PUBLIC_DECISION_MODEL_BASE_URL"),
    publicDecisionModelEndpoint: optional("OPENGENI_PUBLIC_DECISION_MODEL_ENDPOINT"),
    publicDecisionModelAuth: optional("OPENGENI_PUBLIC_DECISION_MODEL_AUTH"),
    subscriptionCrossProviderFailoverEnabled: optional(
      "OPENGENI_SUBSCRIPTION_CROSS_PROVIDER_FAILOVER_ENABLED",
    ),
    codexProductSku: optional("OPENGENI_CODEX_PRODUCT_SKU"),
    reasoningConfigurationUpdatesEnabled: optional(
      "OPENGENI_REASONING_CONFIGURATION_UPDATES_ENABLED",
    ),
    openaiReasoningEffort: optional("OPENGENI_OPENAI_REASONING_EFFORT"),
    reasoningSummaries: optional("OPENGENI_REASONING_SUMMARY_JSON"),
    openaiAllowedReasoningEfforts: optional("OPENGENI_OPENAI_ALLOWED_REASONING_EFFORTS"),
    creditsDefaultModel: optional("OPENGENI_CREDITS_DEFAULT_MODEL"),
    creditsDefaultReasoningEffort: optional("OPENGENI_CREDITS_DEFAULT_REASONING_EFFORT"),
    openaiResponsesTransport: optional("OPENGENI_OPENAI_RESPONSES_TRANSPORT"),
    openaiProviderItemIds: optional("OPENGENI_OPENAI_PROVIDER_ITEM_IDS"),
    openaiReasoningEncryptedContent: optional("OPENGENI_OPENAI_REASONING_ENCRYPTED_CONTENT"),
    openaiPromptCacheKeyScope: optional("OPENGENI_OPENAI_PROMPT_CACHE_KEY_SCOPE"),
    openaiMaxRetries: optional("OPENGENI_OPENAI_MAX_RETRIES"),
    webSearchEnabled: optional("OPENGENI_WEB_SEARCH_ENABLED"),
    webSearchProvider: optional("OPENGENI_WEB_SEARCH_PROVIDER"),
    webSearchPrefer: optional("OPENGENI_WEB_SEARCH_PREFER"),
    webSearchProviderCredentials: webSearchProviderCredentialsFromEnv(source),
    webSearchApiKey: optional("OPENGENI_WEB_SEARCH_API_KEY"),
    webSearchBaseUrl: optional("OPENGENI_WEB_SEARCH_BASE_URL"),
    webFetchProvider: optional("OPENGENI_WEB_FETCH_PROVIDER"),
    webFetchApiKey: optional("OPENGENI_WEB_FETCH_API_KEY"),
    webFetchBaseUrl: optional("OPENGENI_WEB_FETCH_BASE_URL"),
    webSearchProviderMode: optional("OPENGENI_WEB_SEARCH_PROVIDER_MODE"),
    webSearchPricingJson: optional("OPENGENI_WEB_SEARCH_PRICING_JSON"),
    webSearchRequestTimeoutMs: optional("OPENGENI_WEB_SEARCH_REQUEST_TIMEOUT_MS"),
    jevApiKey: optional("OPENGENI_JEV_API_KEY"),
    jevBaseUrl: optional("OPENGENI_JEV_BASE_URL"),
    jevModel: optional("OPENGENI_JEV_MODEL"),
    jevRequestTimeoutMs: optional("OPENGENI_JEV_REQUEST_TIMEOUT_MS"),
    codeSearchMode: optional("OPENGENI_CODE_SEARCH_MODE"),
    agentInstructionsTemplate: optional("OPENGENI_AGENT_INSTRUCTIONS_TEMPLATE"),
    deploymentAgentInstructions: optional("OPENGENI_DEPLOYMENT_AGENT_INSTRUCTIONS"),
    azureOpenaiBaseUrl: optional("OPENGENI_AZURE_OPENAI_BASE_URL"),
    azureOpenaiEndpoint: optional("OPENGENI_AZURE_OPENAI_ENDPOINT"),
    azureOpenaiDeployment: optional("OPENGENI_AZURE_OPENAI_DEPLOYMENT"),
    azureOpenaiApiVersion: optional("OPENGENI_AZURE_OPENAI_API_VERSION"),
    azureOpenaiApiKey: optional("OPENGENI_AZURE_OPENAI_API_KEY"),
    azureOpenaiAdToken: optional("OPENGENI_AZURE_OPENAI_AD_TOKEN"),
    azureOpenaiAuthMode: optional("OPENGENI_AZURE_OPENAI_AUTH_MODE"),
    azureOpenaiDeploymentIdentityEnabled: optional(
      "OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED",
    ),
    azureOpenaiDeploymentIdentityAuth: optional("OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH"),
    azureOpenaiDeploymentIdentityAllowedResources: optional(
      "OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES",
    ),
    azureTenantId: optional("AZURE_TENANT_ID"),
    azureClientId: optional("AZURE_CLIENT_ID"),
    azureFederatedTokenFile: optional("AZURE_FEDERATED_TOKEN_FILE"),
    azureClientSecret: optional("AZURE_CLIENT_SECRET"),
    azureAuthorityHost: optional("AZURE_AUTHORITY_HOST"),
    disableOpenaiTracing: optional("OPENGENI_DISABLE_OPENAI_TRACING"),
    sandboxBackend: optional("OPENGENI_SANDBOX_BACKEND"),
    dockerImage: optional("OPENGENI_DOCKER_IMAGE"),
    sandboxArtifactRuntimeEnabled: optional("OPENGENI_SANDBOX_ARTIFACT_RUNTIME_ENABLED"),
    dockerExposedPorts: optional("OPENGENI_DOCKER_EXPOSED_PORTS"),
    dockerNetwork: optional("OPENGENI_DOCKER_NETWORK"),
    dockerWorkspaceBaseDir: optional("OPENGENI_DOCKER_WORKSPACE_BASE_DIR"),
    modalAppName: optional("OPENGENI_MODAL_APP_NAME"),
    modalImageRef: optional("OPENGENI_MODAL_IMAGE_REF") ?? DEFAULT_MODAL_IMAGE_REF,
    modalCommandSupervisionEnabled: optional("OPENGENI_MODAL_COMMAND_SUPERVISION_ENABLED"),
    modalImageId: optional("OPENGENI_MODAL_IMAGE_ID"),
    modalImageRegistrySecret: optional("OPENGENI_MODAL_IMAGE_REGISTRY_SECRET"),
    modalTimeoutSeconds: optional("OPENGENI_MODAL_TIMEOUT_SECONDS"),
    modalSandboxCpu: optional("OPENGENI_MODAL_SANDBOX_CPU"),
    modalSandboxMemoryMiB: optional("OPENGENI_MODAL_SANDBOX_MEMORY_MIB"),
    modalSandboxCpuLimit: optional("OPENGENI_MODAL_SANDBOX_CPU_LIMIT"),
    modalSandboxMemoryLimitMiB: optional("OPENGENI_MODAL_SANDBOX_MEMORY_LIMIT_MIB"),
    modalUnpaidSandboxCpuLimit: optional("OPENGENI_MODAL_UNPAID_SANDBOX_CPU_LIMIT"),
    modalUnpaidSandboxMemoryLimitMiB: optional("OPENGENI_MODAL_UNPAID_SANDBOX_MEMORY_LIMIT_MIB"),
    modalUnpaidOutboundCidrAllowlist: optional("OPENGENI_MODAL_UNPAID_OUTBOUND_CIDR_ALLOWLIST"),
    modalUnpaidOutboundDomainAllowlist: optional("OPENGENI_MODAL_UNPAID_OUTBOUND_DOMAIN_ALLOWLIST"),
    modalRegions: optional("OPENGENI_MODAL_REGIONS"),
    modalTokenId: optional("OPENGENI_MODAL_TOKEN_ID"),
    modalTokenSecret: optional("OPENGENI_MODAL_TOKEN_SECRET"),
    modalEnvironment: optional("OPENGENI_MODAL_ENVIRONMENT"),
    modalIdleTimeoutSeconds: optional("OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS"),
    modalWorkspacePersistence: optional("OPENGENI_MODAL_WORKSPACE_PERSISTENCE"),
    sandboxDesktopEnabled: optional("OPENGENI_SANDBOX_DESKTOP_ENABLED"),
    sandboxDesktopInteractive: optional("OPENGENI_SANDBOX_DESKTOP_INTERACTIVE"),
    sandboxTerminalEnabled: optional("OPENGENI_SANDBOX_TERMINAL_ENABLED"),
    streamResolutionWidth: optional("OPENGENI_STREAM_RESOLUTION_WIDTH"),
    streamResolutionHeight: optional("OPENGENI_STREAM_RESOLUTION_HEIGHT"),
    recordingEnabled: optional("OPENGENI_RECORDING_ENABLED"),
    workspaceCaptureEnabled: optional("OPENGENI_WORKSPACE_CAPTURE"),
    recordingDefaultCodec: optional("OPENGENI_RECORDING_DEFAULT_CODEC"),
    recordingFramerate: optional("OPENGENI_RECORDING_FRAMERATE"),
    recordingMaxSeconds: optional("OPENGENI_RECORDING_MAX_SECONDS"),
    recordingMaxBytes: optional("OPENGENI_RECORDING_MAX_BYTES"),
    daytonaApiKey: optional("OPENGENI_DAYTONA_API_KEY"),
    daytonaApiUrl: optional("OPENGENI_DAYTONA_API_URL"),
    daytonaTarget: optional("OPENGENI_DAYTONA_TARGET"),
    daytonaImage: optional("OPENGENI_DAYTONA_IMAGE"),
    daytonaSnapshotName: optional("OPENGENI_DAYTONA_SNAPSHOT_NAME"),
    daytonaAutoStopInterval: optional("OPENGENI_DAYTONA_AUTO_STOP_INTERVAL"),
    daytonaTimeoutSeconds: optional("OPENGENI_DAYTONA_TIMEOUT_SECONDS"),
    daytonaExposedPortUrlTtlSeconds: optional("OPENGENI_DAYTONA_EXPOSED_PORT_URL_TTL_SECONDS"),
    runloopApiKey: optional("OPENGENI_RUNLOOP_API_KEY"),
    runloopBaseUrl: optional("OPENGENI_RUNLOOP_BASE_URL"),
    runloopBlueprintName: optional("OPENGENI_RUNLOOP_BLUEPRINT_NAME"),
    runloopBlueprintId: optional("OPENGENI_RUNLOOP_BLUEPRINT_ID"),
    runloopTunnel: optional("OPENGENI_RUNLOOP_TUNNEL"),
    runloopKeepAliveSeconds: optional("OPENGENI_RUNLOOP_KEEP_ALIVE_SECONDS"),
    e2bApiKey: optional("OPENGENI_E2B_API_KEY"),
    e2bDomain: optional("OPENGENI_E2B_DOMAIN"),
    e2bApiUrl: optional("OPENGENI_E2B_API_URL"),
    e2bSandboxUrl: optional("OPENGENI_E2B_SANDBOX_URL"),
    e2bTemplate: optional("OPENGENI_E2B_TEMPLATE"),
    e2bTimeoutSeconds: optional("OPENGENI_E2B_TIMEOUT_SECONDS"),
    e2bTimeoutAction: optional("OPENGENI_E2B_TIMEOUT_ACTION"),
    e2bAllowInternetAccess: optional("OPENGENI_E2B_ALLOW_INTERNET_ACCESS"),
    e2bAutoResume: optional("OPENGENI_E2B_AUTO_RESUME"),
    e2bWorkspacePersistence: optional("OPENGENI_E2B_WORKSPACE_PERSISTENCE"),
    blaxelApiKey: optional("OPENGENI_BLAXEL_API_KEY"),
    blaxelImage: optional("OPENGENI_BLAXEL_IMAGE"),
    blaxelRegion: optional("OPENGENI_BLAXEL_REGION"),
    blaxelExposedPortPublic: optional("OPENGENI_BLAXEL_EXPOSED_PORT_PUBLIC"),
    blaxelExposedPortUrlTtlSeconds: optional("OPENGENI_BLAXEL_EXPOSED_PORT_URL_TTL_SECONDS"),
    blaxelMemoryMb: optional("OPENGENI_BLAXEL_MEMORY_MB"),
    blaxelTtl: optional("OPENGENI_BLAXEL_TTL"),
    cloudflareWorkerUrl: optional("OPENGENI_CLOUDFLARE_WORKER_URL"),
    cloudflareApiKey: optional("OPENGENI_CLOUDFLARE_API_KEY"),
    experimentalBrowserContextPoolEnabled: optional(
      "OPENGENI_EXPERIMENTAL_BROWSER_CONTEXT_POOL_ENABLED",
    ),
    browserbaseApiKey: optional("OPENGENI_BROWSERBASE_API_KEY"),
    kernelApiKey: optional("OPENGENI_KERNEL_API_KEY"),
    kernelEndpoint: optional("OPENGENI_KERNEL_ENDPOINT"),
    kernelBrowserTimeoutSeconds: optional("OPENGENI_KERNEL_BROWSER_TIMEOUT_SECONDS"),
    kernelBrowserStealth: optional("OPENGENI_KERNEL_BROWSER_STEALTH"),
    vercelToken: optional("OPENGENI_VERCEL_TOKEN"),
    vercelProjectId: optional("OPENGENI_VERCEL_PROJECT_ID"),
    vercelTeamId: optional("OPENGENI_VERCEL_TEAM_ID"),
    vercelRuntime: optional("OPENGENI_VERCEL_RUNTIME"),
    computeApiUrl: optional("OPENGENI_COMPUTE_API_URL"),
    computeApiKey: optional("OPENGENI_COMPUTE_API_KEY"),
    computeImage: optional("OPENGENI_COMPUTE_IMAGE"),
    computeDesktopImage: optional("OPENGENI_COMPUTE_DESKTOP_IMAGE"),
    computeVcpus: optional("OPENGENI_COMPUTE_VCPUS"),
    computeMemoryMib: optional("OPENGENI_COMPUTE_MEMORY_MIB"),
    computeMemoryRequestMib: optional("OPENGENI_COMPUTE_MEMORY_REQUEST_MIB"),
    computeCpuRequestMillis: optional("OPENGENI_COMPUTE_CPU_REQUEST_MILLIS"),
    computeDiskMib: optional("OPENGENI_COMPUTE_DISK_MIB"),
    computeLargeVcpus: optional("OPENGENI_COMPUTE_LARGE_VCPUS"),
    computeLargeMemoryMib: optional("OPENGENI_COMPUTE_LARGE_MEMORY_MIB"),
    computeLargeMemoryRequestMib: optional("OPENGENI_COMPUTE_LARGE_MEMORY_REQUEST_MIB"),
    computeLargeCpuRequestMillis: optional("OPENGENI_COMPUTE_LARGE_CPU_REQUEST_MILLIS"),
    computeLargeDiskMib: optional("OPENGENI_COMPUTE_LARGE_DISK_MIB"),
    computeLargeMaxPerOrganization: optional("OPENGENI_COMPUTE_LARGE_MAX_PER_ORGANIZATION"),
    computeDiskGrowthMaxMib: optional("OPENGENI_COMPUTE_DISK_GROWTH_MAX_MIB"),
    computeLinkUrl: optional("OPENGENI_COMPUTE_LINK_URL"),
    computeAgentReadyTimeoutMs: optional("OPENGENI_COMPUTE_AGENT_READY_TIMEOUT_MS"),
    sandboxOwnershipEnabled: optional("OPENGENI_SANDBOX_OWNERSHIP_ENABLED"),
    rigVerificationLeaseOwnershipEnabled: optional(
      "OPENGENI_RIG_VERIFICATION_LEASE_OWNERSHIP_ENABLED",
    ),
    sandboxLazyProvisionEnabled: optional("OPENGENI_SANDBOX_LAZY_PROVISION"),
    sandboxSelfhostedEnabled: optional("OPENGENI_SANDBOX_SELFHOSTED_ENABLED"),
    awsRoleCredentialsEnabled: optional("OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED"),
    delegatedSignInAppActionChangesEnabled: optional(
      "OPENGENI_DELEGATED_SIGN_IN_APP_ACTION_CHANGES",
    ),
    enrollmentSigningSecret: optional("OPENGENI_ENROLLMENT_SIGNING_SECRET"),
    selfhostedNatsUrl: optional("OPENGENI_SELFHOSTED_NATS_URL"),
    selfhostedRelayUrl: optional("OPENGENI_SELFHOSTED_RELAY_URL"),
    selfhostedRelayTokenSecret: optional("OPENGENI_SELFHOSTED_RELAY_TOKEN_SECRET"),
    agentUpdatePublicKey: optional("OPENGENI_AGENT_UPDATE_PUBLIC_KEY"),
    selfhostedNatsCalloutAccountSeed: optional("OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED"),
    selfhostedNatsCalloutAccountName: optional("OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_NAME"),
    selfhostedNatsCalloutUser: optional("OPENGENI_SELFHOSTED_NATS_CALLOUT_USER"),
    selfhostedNatsCalloutPassword: optional("OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD"),
    selfhostedNatsControlUser: optional("OPENGENI_SELFHOSTED_NATS_CONTROL_USER"),
    selfhostedNatsControlPassword: optional("OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD"),
    selfhostedNatsCalloutXkeySeed: optional("OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED"),
    natsApiUser: optional("OPENGENI_NATS_API_USER"),
    natsApiPassword: optional("OPENGENI_NATS_API_PASSWORD"),
    natsWorkerUser: optional("OPENGENI_NATS_WORKER_USER"),
    natsWorkerPassword: optional("OPENGENI_NATS_WORKER_PASSWORD"),
    selfhostedControlSigningKey: optional("OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY"),
    selfhostedControlSignaturesEnforced: optional(
      "OPENGENI_SELFHOSTED_CONTROL_SIGNATURES_ENFORCED",
    ),
    sandboxSelfhostedExecTimeoutMs: optional("OPENGENI_SANDBOX_SELFHOSTED_EXEC_TIMEOUT_MS"),
    sandboxSelfhostedControlTimeoutMs: optional("OPENGENI_SANDBOX_SELFHOSTED_CONTROL_TIMEOUT_MS"),
    sandboxLeaseReaperPeriodMs: optional("OPENGENI_SANDBOX_LEASE_REAPER_PERIOD_MS"),
    sandboxArchiveRetirement: optional("OPENGENI_SANDBOX_ARCHIVE_RETIREMENT"),
    sandboxArchiveRetirementMinAgeMs: optional("OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_MS"),
    sandboxArchiveRetirementQuarantineMs: optional(
      "OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_QUARANTINE_MS",
    ),
    sandboxViewerHolderTtlMs: optional("OPENGENI_SANDBOX_VIEWER_HOLDER_TTL_MS"),
    sandboxViewerIdleDrainMs: optional("OPENGENI_SANDBOX_VIEWER_IDLE_DRAIN_MS"),
    sandboxInteractionHolderTtlMs: optional("OPENGENI_SANDBOX_INTERACTION_HOLDER_TTL_MS"),
    sandboxIdleGraceMs: optional("OPENGENI_SANDBOX_IDLE_GRACE_MS"),
    sandboxIdleCommandContainmentMs: optional("OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS"),
    sandboxSnapshotIntervalMs: optional("OPENGENI_SANDBOX_SNAPSHOT_INTERVAL_MS"),
    sandboxSnapshotTimeoutMs: optional("OPENGENI_SANDBOX_SNAPSHOT_TIMEOUT_MS"),
    sandboxDrainSnapshotTimeoutMs: optional("OPENGENI_SANDBOX_DRAIN_SNAPSHOT_TIMEOUT_MS"),
    sandboxDrainProviderSnapshotTimeoutMs: optional(
      "OPENGENI_SANDBOX_DRAIN_PROVIDER_SNAPSHOT_TIMEOUT_MS",
    ),
    sandboxRotationLeadMs: optional("OPENGENI_SANDBOX_ROTATION_LEAD_MS"),
    sandboxRotationBatchSize: optional("OPENGENI_SANDBOX_ROTATION_BATCH_SIZE"),
    sandboxLeaseTtlMs: optional("OPENGENI_SANDBOX_LEASE_TTL_MS"),
    sandboxLeaseWarmingTtlMs: optional("OPENGENI_SANDBOX_LEASE_WARMING_TTL_MS"),
    sandboxWarmingTimeoutMs: optional("OPENGENI_SANDBOX_WARMING_TIMEOUT_MS"),
    sandboxDirectOperationDeadlineMs: optional("OPENGENI_SANDBOX_DIRECT_OPERATION_DEADLINE_MS"),
    sandboxDirectOperationFailureWindowMs: optional(
      "OPENGENI_SANDBOX_DIRECT_OPERATION_FAILURE_WINDOW_MS",
    ),
    workspaceControlLockTimeoutMs: optional("OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS"),
    rigSetupTimeoutMs: optional("OPENGENI_RIG_SETUP_TIMEOUT_MS"),
    rigProviderImageSnapshotTimeoutMs: optional("OPENGENI_RIG_PROVIDER_IMAGE_SNAPSHOT_TIMEOUT_MS"),
    sandboxWarmRateMicrosPerSecondJson: optional(
      "OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON",
    ),
    sandboxWarmBillingMode: optional("OPENGENI_SANDBOX_WARM_BILLING_MODE"),
    sandboxMaxWarmSecondsPerWorkspace: optional("OPENGENI_SANDBOX_MAX_WARM_SECONDS_PER_WORKSPACE"),
    sandboxMaxViewerOnlyBoxesPerWorkspace: optional(
      "OPENGENI_SANDBOX_MAX_VIEWER_ONLY_BOXES_PER_WORKSPACE",
    ),
    sandboxPlanLimitsJson: optional("OPENGENI_SANDBOX_PLAN_LIMITS_JSON"),
    sandboxFleetLimitsJson: optional("OPENGENI_SANDBOX_FLEET_LIMITS_JSON"),
    sandboxPreparationProfiles: optional("OPENGENI_SANDBOX_PREPARATION_PROFILES"),
    sandboxEnvAllowlist: optional("OPENGENI_SANDBOX_ENV_ALLOWLIST"),
    sandboxImageAllowlist: optional("OPENGENI_SANDBOX_IMAGE_ALLOWLIST"),
    objectStorageEndpoint: optional("OPENGENI_OBJECT_STORAGE_ENDPOINT"),
    objectStorageInternalEndpoint: optional("OPENGENI_OBJECT_STORAGE_INTERNAL_ENDPOINT"),
    objectStorageSandboxEndpoint: optional("OPENGENI_OBJECT_STORAGE_SANDBOX_ENDPOINT"),
    objectStorageBackend: optional("OPENGENI_OBJECT_STORAGE_BACKEND"),
    objectStorageBucket: optional("OPENGENI_OBJECT_STORAGE_BUCKET"),
    objectStorageRegion: optional("OPENGENI_OBJECT_STORAGE_REGION"),
    objectStorageS3Provider: optional("OPENGENI_OBJECT_STORAGE_S3_PROVIDER"),
    objectStorageAccessKeyId: optional("OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID"),
    objectStorageSecretAccessKey: optional("OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY"),
    objectStorageForcePathStyle: optional("OPENGENI_OBJECT_STORAGE_FORCE_PATH_STYLE"),
    objectStorageAzureConnectionString: optional("OPENGENI_OBJECT_STORAGE_AZURE_CONNECTION_STRING"),
    objectStorageAzureAccountName: optional("OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME"),
    objectStorageAzureAccountKey: optional("OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_KEY"),
    objectStorageAzureEndpoint: optional("OPENGENI_OBJECT_STORAGE_AZURE_ENDPOINT"),
    objectStorageAzureAuth: optional("OPENGENI_OBJECT_STORAGE_AZURE_AUTH"),
    objectStorageGcsProjectId: optional("OPENGENI_OBJECT_STORAGE_GCS_PROJECT_ID"),
    objectStorageGcsCredentialsJson: optional("OPENGENI_OBJECT_STORAGE_GCS_CREDENTIALS_JSON"),
    objectStorageGcsKeyFilename: optional("OPENGENI_OBJECT_STORAGE_GCS_KEY_FILENAME"),
    objectStorageGcsApiEndpoint: optional("OPENGENI_OBJECT_STORAGE_GCS_API_ENDPOINT"),
    documentParser: optional("OPENGENI_DOCUMENT_PARSER"),
    documentChunkSize: optional("OPENGENI_DOCUMENT_CHUNK_SIZE"),
    documentChunkOverlap: optional("OPENGENI_DOCUMENT_CHUNK_OVERLAP"),
    documentEmbeddingProvider: optional("OPENGENI_DOCUMENT_EMBEDDING_PROVIDER"),
    documentEmbeddingModel: optional("OPENGENI_DOCUMENT_EMBEDDING_MODEL"),
    documentEmbeddingDimensions: optional("OPENGENI_DOCUMENT_EMBEDDING_DIMENSIONS"),
    documentEmbeddingApiKey: optional("OPENGENI_DOCUMENT_EMBEDDING_API_KEY"),
    documentEmbeddingBaseUrl: optional("OPENGENI_DOCUMENT_EMBEDDING_BASE_URL"),
    documentEmbeddingAuth: optional("OPENGENI_DOCUMENT_EMBEDDING_AUTH"),
    documentEmbeddingBillingMode: optional("OPENGENI_DOCUMENT_EMBEDDING_BILLING_MODE"),
    knowledgeIndexJobsPerRound: optional("OPENGENI_KNOWLEDGE_INDEX_JOBS_PER_ROUND"),
    knowledgeIndexChunksPerRequest: optional("OPENGENI_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST"),
    knowledgeIndexPassBudgetMs: optional("OPENGENI_KNOWLEDGE_INDEX_PASS_BUDGET_MS"),
    knowledgeIndexMaxChunksPerMinute: optional("OPENGENI_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE"),
    sitesCloudflareStorageEnabled: optional("OPENGENI_SITES_CLOUDFLARE_STORAGE_ENABLED"),
    sitesLiveEnabled: optional("OPENGENI_SITES_LIVE_ENABLED"),
    sitesServerCodeEnabled: optional("OPENGENI_SITES_SERVER_CODE_ENABLED"),
    sitesGatewayInternalOrigin: optional("OPENGENI_SITES_GATEWAY_INTERNAL_ORIGIN"),
    sitesSqlFreeStorageBytes: optional("OPENGENI_SITES_SQL_FREE_STORAGE_BYTES"),
    sitesSqlFreeRowsReadPerMonth: optional("OPENGENI_SITES_SQL_FREE_ROWS_READ_PER_MONTH"),
    sitesSqlFreeRowsWrittenPerMonth: optional("OPENGENI_SITES_SQL_FREE_ROWS_WRITTEN_PER_MONTH"),
    sitesSqlFreeCallsPerMinutePerViewer: optional(
      "OPENGENI_SITES_SQL_FREE_CALLS_PER_MINUTE_PER_VIEWER",
    ),
    sitesSqlFreeCallsPerMinutePerSite: optional(
      "OPENGENI_SITES_SQL_FREE_CALLS_PER_MINUTE_PER_SITE",
    ),
    sitesSqlMaxRowsPerCall: optional("OPENGENI_SITES_SQL_MAX_ROWS_PER_CALL"),
    sitesSqlMaxResponseBytes: optional("OPENGENI_SITES_SQL_MAX_RESPONSE_BYTES"),
    sitesSqlTimeoutMs: optional("OPENGENI_SITES_SQL_TIMEOUT_MS"),
    siteDataRecordBytesPerSite: optional("OPENGENI_SITE_DATA_RECORD_BYTES_PER_SITE"),
    siteDataMaxRecordBytes: optional("OPENGENI_SITE_DATA_MAX_RECORD_BYTES"),
    siteDataMaxCollectionsPerSite: optional("OPENGENI_SITE_DATA_MAX_COLLECTIONS_PER_SITE"),
    siteDataFileBytesPerSite: optional("OPENGENI_SITE_DATA_FILE_BYTES_PER_SITE"),
    siteDataMaxFileBytes: optional("OPENGENI_SITE_DATA_MAX_FILE_BYTES"),
    siteDataWorkspaceBytes: optional("OPENGENI_SITE_DATA_WORKSPACE_BYTES"),
    siteDataViewerWritesPerMinute: optional("OPENGENI_SITE_DATA_VIEWER_WRITES_PER_MINUTE"),
    siteDataSiteWritesPerMinute: optional("OPENGENI_SITE_DATA_SITE_WRITES_PER_MINUTE"),
    siteDataViewerReadsPerMinute: optional("OPENGENI_SITE_DATA_VIEWER_READS_PER_MINUTE"),
    siteDataManagerWritesPerMinute: optional("OPENGENI_SITE_DATA_MANAGER_WRITES_PER_MINUTE"),
    siteDataSiteValidationMsPerMinute: optional("OPENGENI_SITE_DATA_SITE_VALIDATION_MS_PER_MINUTE"),
    siteDataWorkspaceValidationMsPerMinute: optional(
      "OPENGENI_SITE_DATA_WORKSPACE_VALIDATION_MS_PER_MINUTE",
    ),
    siteDataMaxRecordsPerCollection: optional("OPENGENI_SITE_DATA_MAX_RECORDS_PER_COLLECTION"),
    sitesDomain: optional("OPENGENI_SITES_DOMAIN"),
    sitesGatewaySecret: optional("OPENGENI_SITES_GATEWAY_SECRET"),
    sitesGatewaySecretPrevious: optional("OPENGENI_SITES_GATEWAY_SECRET_PREVIOUS"),
    sitesPublicEnabled: optional("OPENGENI_SITES_PUBLIC_ENABLED"),
    sitesPublicAgentsEnabled: optional("OPENGENI_SITES_PUBLIC_AGENTS_ENABLED"),
    sitesLoginOnly: optional("OPENGENI_SITES_LOGIN_ONLY"),
    sitesForceNoindex: optional("OPENGENI_SITES_FORCE_NOINDEX"),
    sitesAbuseEmail: optional("OPENGENI_SITES_ABUSE_EMAIL"),
    sitesGuestAgentHumanCheck: optional("OPENGENI_SITES_GUEST_AGENT_HUMAN_CHECK"),
    sitesFreeRequestsPerMinutePerVisitor: optional(
      "OPENGENI_SITES_FREE_REQUESTS_PER_MINUTE_PER_VISITOR",
    ),
    sitesFreeGuestWritesPerMinute: optional("OPENGENI_SITES_FREE_GUEST_WRITES_PER_MINUTE"),
    sitesFreeConversationsPerVisitorPerDay: optional(
      "OPENGENI_SITES_FREE_CONVERSATIONS_PER_VISITOR_PER_DAY",
    ),
    sitesFreeConversationsPerSitePerDay: optional(
      "OPENGENI_SITES_FREE_CONVERSATIONS_PER_SITE_PER_DAY",
    ),
    sitesFreeTurnsPerConversation: optional("OPENGENI_SITES_FREE_TURNS_PER_CONVERSATION"),
    sitesFreeAgentMicrosPerConversation: optional(
      "OPENGENI_SITES_FREE_AGENT_MICROS_PER_CONVERSATION",
    ),
    sitesFreeAgentMicrosPerVisitorPerDay: optional(
      "OPENGENI_SITES_FREE_AGENT_MICROS_PER_VISITOR_PER_DAY",
    ),
    sitesFreeAgentMicrosPerSitePerMonth: optional(
      "OPENGENI_SITES_FREE_AGENT_MICROS_PER_SITE_PER_MONTH",
    ),
    sitesCreditsLimitMultiplier: optional("OPENGENI_SITES_CREDITS_LIMIT_MULTIPLIER"),
    sitesAgentReservationMicrosPerTurn: optional(
      "OPENGENI_SITES_AGENT_RESERVATION_MICROS_PER_TURN",
    ),
    sitesAgentMicrosPerSitePerMonth: optional("OPENGENI_SITES_AGENT_MICROS_PER_SITE_PER_MONTH"),
    sitesAgentMicrosPerPersonPerDay: optional("OPENGENI_SITES_AGENT_MICROS_PER_PERSON_PER_DAY"),
    sitesGuestConversationsPerVisitorPerDay: optional(
      "OPENGENI_SITES_GUEST_CONVERSATIONS_PER_VISITOR_PER_DAY",
    ),
    sitesGuestConversationsPerSitePerDay: optional(
      "OPENGENI_SITES_GUEST_CONVERSATIONS_PER_SITE_PER_DAY",
    ),
    sitesGuestTurnsPerConversation: optional("OPENGENI_SITES_GUEST_TURNS_PER_CONVERSATION"),
    sitesGuestAgentMicrosPerConversation: optional(
      "OPENGENI_SITES_GUEST_AGENT_MICROS_PER_CONVERSATION",
    ),
    sitesPlatformBillingMode: optional("OPENGENI_SITES_PLATFORM_BILLING_MODE"),
    sitesPlatformOverageEnabled: optional("OPENGENI_SITES_PLATFORM_OVERAGE_ENABLED"),
    sitesPlatformAllowanceRequests: optional("OPENGENI_SITES_PLATFORM_ALLOWANCE_REQUESTS"),
    sitesPlatformAllowanceSqlRowsRead: optional("OPENGENI_SITES_PLATFORM_ALLOWANCE_SQL_ROWS_READ"),
    sitesPlatformAllowanceSqlRowsWritten: optional(
      "OPENGENI_SITES_PLATFORM_ALLOWANCE_SQL_ROWS_WRITTEN",
    ),
    sitesPlatformAllowanceStorageBytes: optional("OPENGENI_SITES_PLATFORM_ALLOWANCE_STORAGE_BYTES"),
    sitesPlatformPriceMicrosPerMillionRequests: optional(
      "OPENGENI_SITES_PLATFORM_PRICE_MICROS_PER_MILLION_REQUESTS",
    ),
    sitesPlatformPriceMicrosPerMillionSqlRowsRead: optional(
      "OPENGENI_SITES_PLATFORM_PRICE_MICROS_PER_MILLION_SQL_ROWS_READ",
    ),
    sitesPlatformPriceMicrosPerMillionSqlRowsWritten: optional(
      "OPENGENI_SITES_PLATFORM_PRICE_MICROS_PER_MILLION_SQL_ROWS_WRITTEN",
    ),
    sitesPlatformPriceMicrosPerGbMonth: optional(
      "OPENGENI_SITES_PLATFORM_PRICE_MICROS_PER_GB_MONTH",
    ),
    sitesPlatformMonthlyLimitUsd: optional("OPENGENI_SITES_PLATFORM_MONTHLY_LIMIT_USD"),
    sitesPlatformAlertPercent: optional("OPENGENI_SITES_PLATFORM_ALERT_PERCENT"),
    sitesReportsPerMinutePerVisitor: optional("OPENGENI_SITES_REPORTS_PER_MINUTE_PER_VISITOR"),
    sitesViewerSessionIdleSeconds: optional("OPENGENI_SITES_VIEWER_SESSION_IDLE_SECONDS"),
    sitesViewerSessionAbsoluteSeconds: optional("OPENGENI_SITES_VIEWER_SESSION_ABSOLUTE_SECONDS"),
    sitesHostnameHoldDays: optional("OPENGENI_SITES_HOSTNAME_HOLD_DAYS"),
    sitesCloudflareApiToken: optional("OPENGENI_SITES_CLOUDFLARE_API_TOKEN"),
    sitesCloudflareAccountId: optional("OPENGENI_SITES_CLOUDFLARE_ACCOUNT_ID"),
    sitesCloudflareKvNamespaceId: optional("OPENGENI_SITES_CLOUDFLARE_KV_NAMESPACE_ID"),
    sitesCloudflareZoneId: optional("OPENGENI_SITES_CLOUDFLARE_ZONE_ID"),
    sitesHostMapTtlSeconds: optional("OPENGENI_SITES_HOST_MAP_TTL_SECONDS"),
    sitesWebRiskApiKey: optional("OPENGENI_SITES_WEB_RISK_API_KEY"),
    documentEmbeddingCreditsActivatedAt: optional(
      "OPENGENI_DOCUMENT_EMBEDDING_CREDITS_ACTIVATED_AT",
    ),
    documentEmbeddingRateMicrosPerMillionBytes: optional(
      "OPENGENI_DOCUMENT_EMBEDDING_RATE_MICROS_PER_MILLION_BYTES",
    ),
    documentCurationProvider: optional("OPENGENI_DOCUMENT_CURATION_PROVIDER"),
    documentCurationModel: optional("OPENGENI_DOCUMENT_CURATION_MODEL"),
    documentCurationApiKey: optional("OPENGENI_DOCUMENT_CURATION_API_KEY"),
    documentCurationBaseUrl: optional("OPENGENI_DOCUMENT_CURATION_BASE_URL"),
    gitAuthorName: optional("OPENGENI_GIT_AUTHOR_NAME"),
    gitAuthorEmail: optional("OPENGENI_GIT_AUTHOR_EMAIL"),
    gitCommitterName: optional("OPENGENI_GIT_COMMITTER_NAME"),
    gitCommitterEmail: optional("OPENGENI_GIT_COMMITTER_EMAIL"),
    githubAppManifestBaseUrl: optional("OPENGENI_GITHUB_APP_MANIFEST_BASE_URL"),
    githubAppManifestSetupEnabled: optional("OPENGENI_GITHUB_APP_MANIFEST_SETUP_ENABLED"),
    githubAppManifestStateSecret: optional("OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET"),
    githubAppManifestStateSecretPrevious: optional(
      "OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET_PREVIOUS",
    ),
    githubAppId: optional("OPENGENI_GITHUB_APP_ID"),
    githubClientId: optional("OPENGENI_GITHUB_CLIENT_ID"),
    githubClientSecret: optional("OPENGENI_GITHUB_CLIENT_SECRET"),
    githubRestMcpEnabled: optional("OPENGENI_GITHUB_REST_MCP_ENABLED"),
    githubPersonalOauthEnabled: optional("OPENGENI_GITHUB_PERSONAL_OAUTH_ENABLED"),
    githubPersonalAllRepositoriesEnabled: optional(
      "OPENGENI_GITHUB_PERSONAL_ALL_REPOSITORIES_ENABLED",
    ),
    githubPersonalOauthClientId: optional("OPENGENI_GITHUB_PERSONAL_OAUTH_CLIENT_ID"),
    githubPersonalOauthClientSecret: optional("OPENGENI_GITHUB_PERSONAL_OAUTH_CLIENT_SECRET"),
    githubPersonalOauthScopes: optional("OPENGENI_GITHUB_PERSONAL_OAUTH_SCOPES"),
    githubAppSlug: optional("OPENGENI_GITHUB_APP_SLUG"),
    githubWebhookSecret: optional("OPENGENI_GITHUB_WEBHOOK_SECRET"),
    githubAppPrivateKey: optional("OPENGENI_GITHUB_APP_PRIVATE_KEY"),
    skillImportGithubToken: optional("OPENGENI_SKILL_IMPORT_GITHUB_TOKEN"),
    publicSkillSourcesEnabled: optional("OPENGENI_PUBLIC_SKILL_SOURCES_ENABLED"),
    remoteImageFetchEnabled: optional("OPENGENI_REMOTE_IMAGE_FETCH_ENABLED"),
    signupChallengeEnabled: optional("OPENGENI_SIGNUP_CHALLENGE_ENABLED"),
    signInChallengeEnabled: optional("OPENGENI_SIGN_IN_CHALLENGE_ENABLED"),
    signupChallengeSiteKey: optional("OPENGENI_SIGNUP_CHALLENGE_SITE_KEY"),
    signupChallengeSecretKey: optional("OPENGENI_SIGNUP_CHALLENGE_SECRET_KEY"),
    signupChallengeHostnames: optional("OPENGENI_SIGNUP_CHALLENGE_HOSTNAMES"),
    heedeoPublishableKey: optional("OPENGENI_HEEDEO_PUBLISHABLE_KEY"),
    heedeoSecretKey: optional("OPENGENI_HEEDEO_SECRET_KEY"),
    heedeoApiUrl: optional("OPENGENI_HEEDEO_API_URL"),
    heedeoScriptUrl: optional("OPENGENI_HEEDEO_SCRIPT_URL"),
    heedeoTimeoutMs: optional("OPENGENI_HEEDEO_TIMEOUT_MS"),
    signupDisposableMailDomains: optional("OPENGENI_SIGNUP_DISPOSABLE_MAIL_DOMAINS"),
    signupMailMxLookupTimeoutMs: optional("OPENGENI_SIGNUP_MAIL_MX_LOOKUP_TIMEOUT_MS"),
    betterAuthSecret: optional("OPENGENI_BETTER_AUTH_SECRET"),
    betterAuthSecretPrevious: optional("OPENGENI_BETTER_AUTH_SECRET_PREVIOUS"),
    betterAuthSecretVersioned: optional("OPENGENI_BETTER_AUTH_SECRET_VERSIONED"),
    betterAuthAllowedHosts: optional("OPENGENI_BETTER_AUTH_ALLOWED_HOSTS"),
    betterAuthCookieDomain: optional("OPENGENI_BETTER_AUTH_COOKIE_DOMAIN"),
    betterAuthCookiePrefix: optional("OPENGENI_BETTER_AUTH_COOKIE_PREFIX"),
    betterAuthTrustedOrigins: optional("OPENGENI_BETTER_AUTH_TRUSTED_ORIGINS"),
    managedAuthGoogleClientId: optional("OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_ID"),
    managedAuthGoogleClientSecret: optional("OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_SECRET"),
    managedAuthGithubClientId: optional("OPENGENI_MANAGED_AUTH_GITHUB_CLIENT_ID"),
    managedAuthGithubClientSecret: optional("OPENGENI_MANAGED_AUTH_GITHUB_CLIENT_SECRET"),
    managedAuthAppleClientId: optional("OPENGENI_MANAGED_AUTH_APPLE_CLIENT_ID"),
    managedAuthAppleTeamId: optional("OPENGENI_MANAGED_AUTH_APPLE_TEAM_ID"),
    managedAuthAppleKeyId: optional("OPENGENI_MANAGED_AUTH_APPLE_KEY_ID"),
    managedAuthApplePrivateKey: optional("OPENGENI_MANAGED_AUTH_APPLE_PRIVATE_KEY"),
    managedAuthAppleAppBundleIdentifier: optional(
      "OPENGENI_MANAGED_AUTH_APPLE_APP_BUNDLE_IDENTIFIER",
    ),
    managedAuthMicrosoftClientId: optional("OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_ID"),
    managedAuthMicrosoftPrivateKey: optional("OPENGENI_MANAGED_AUTH_MICROSOFT_PRIVATE_KEY"),
    managedAuthMicrosoftCertificateThumbprint: optional(
      "OPENGENI_MANAGED_AUTH_MICROSOFT_CERTIFICATE_THUMBPRINT",
    ),
    managedAuthMicrosoftClientSecret: optional("OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_SECRET"),
    managedAuthMicrosoftTenantId: optional("OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID"),
    entraSsoForAllOrganizations: optional("OPENGENI_ENTRA_SSO_FOR_ALL_ORGANIZATIONS"),
    allowedUserEmails:
      source.OPENGENI_ALLOWED_USER_EMAILS === undefined ||
      (!source.OPENGENI_ALLOWED_USER_EMAILS.trim() &&
        optional("OPENGENI_ALLOWED_USER_EMAIL_DOMAINS") !== undefined)
        ? undefined
        : source.OPENGENI_ALLOWED_USER_EMAILS.split(",").map((email) => email.trim()),
    allowedUserEmailDomains: optional("OPENGENI_ALLOWED_USER_EMAIL_DOMAINS")
      ?.split(",")
      .map((domain) => domain.trim())
      .filter(Boolean),
    managedAuthSignUpMicrosoftOnly: optional("OPENGENI_MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY"),
    firstAccountSetupCode: optional("OPENGENI_FIRST_ACCOUNT_SETUP_CODE"),
    defaultOrganizationId: optional("OPENGENI_DEFAULT_ORGANIZATION_ID"),
    // Set but empty is refused rather than read as "every domain".
    defaultOrganizationEmailDomains:
      source.OPENGENI_DEFAULT_ORGANIZATION_EMAIL_DOMAINS === undefined
        ? undefined
        : source.OPENGENI_DEFAULT_ORGANIZATION_EMAIL_DOMAINS.split(",").map((domain) =>
            domain.trim(),
          ),
    managedAuthSessionSetMode: optional("OPENGENI_MANAGED_AUTH_SESSION_SET_MODE"),
    adminPasskeyStepUp: optional("OPENGENI_ADMIN_PASSKEY_STEP_UP"),
    aiProcessingConsentProviders: optional("OPENGENI_AI_PROCESSING_CONSENT_PROVIDERS")
      ?.split(",")
      .map((provider) => provider.trim())
      .filter(Boolean),
    aiProcessingConsentPrivacyUrl: optional("OPENGENI_AI_PROCESSING_CONSENT_PRIVACY_URL"),
    nativeAppSchemes:
      source.OPENGENI_NATIVE_APP_SCHEMES === undefined
        ? undefined
        : source.OPENGENI_NATIVE_APP_SCHEMES.split(",")
            .map((scheme) => scheme.trim())
            .filter(Boolean),
    nativeAppIds:
      source.OPENGENI_NATIVE_APP_IDS === undefined
        ? undefined
        : source.OPENGENI_NATIVE_APP_IDS.split(",")
            .map((id) => id.trim())
            .filter(Boolean),
    apnsKeyId: optional("OPENGENI_APNS_KEY_ID"),
    apnsTeamId: optional("OPENGENI_APNS_TEAM_ID"),
    apnsPrivateKey: optional("OPENGENI_APNS_PRIVATE_KEY"),
    fcmServiceAccountJson: optional("OPENGENI_FCM_SERVICE_ACCOUNT_JSON"),
    managedAuthNewSignupsEnabled: optional("OPENGENI_MANAGED_AUTH_NEW_SIGNUPS_ENABLED"),
    managedAuthPasskeySignUpEnabled: optional("OPENGENI_MANAGED_AUTH_PASSKEY_SIGNUP_ENABLED"),
    managedAuthRequireEmailVerification: optional(
      "OPENGENI_MANAGED_AUTH_REQUIRE_EMAIL_VERIFICATION",
    ),
    managedAuthBreachedPasswordCheck: optional("OPENGENI_MANAGED_AUTH_BREACHED_PASSWORD_CHECK"),
    organizationUserSetupEmailTokenTransport: optional(
      "OPENGENI_ORGANIZATION_USER_SETUP_EMAIL_TOKEN_TRANSPORT",
    ),
    organizationUserSetupQueryEdgeSanitizationConfirmed: optional(
      "OPENGENI_ORGANIZATION_USER_SETUP_QUERY_EDGE_SANITIZATION_CONFIRMED",
    ),
    managedEmailDelivery: optional("OPENGENI_MANAGED_EMAIL_DELIVERY"),
    resendApiKey: optional("OPENGENI_RESEND_API_KEY"),
    sesRegion: optional("OPENGENI_SES_REGION"),
    sesEndpointUrl: optional("OPENGENI_SES_ENDPOINT_URL"),
    sesConfigurationSet: optional("OPENGENI_SES_CONFIGURATION_SET"),
    emailFrom: optional("OPENGENI_EMAIL_FROM"),
    smtpHost: optional("OPENGENI_SMTP_HOST"),
    smtpPort: optional("OPENGENI_SMTP_PORT"),
    smtpTlsMode: optional("OPENGENI_SMTP_TLS_MODE"),
    smtpAllowPlaintext: optional("OPENGENI_SMTP_ALLOW_PLAINTEXT"),
    smtpTlsVerify: optional("OPENGENI_SMTP_TLS_VERIFY"),
    smtpTlsCaCertificateBase64: optional("OPENGENI_SMTP_TLS_CA_CERTIFICATE_BASE64"),
    smtpUsername: optional("OPENGENI_SMTP_USERNAME"),
    smtpPassword: optional("OPENGENI_SMTP_PASSWORD"),
    smtpConnectTimeoutMs: optional("OPENGENI_SMTP_CONNECT_TIMEOUT_MS"),
    smtpSocketTimeoutMs: optional("OPENGENI_SMTP_SOCKET_TIMEOUT_MS"),
    smtpSendTimeoutMs: optional("OPENGENI_SMTP_SEND_TIMEOUT_MS"),
    stripeSecretKey: optional("OPENGENI_STRIPE_SECRET_KEY"),
    stripeAccountDeletionOtherModeSecretKey: optional(
      "OPENGENI_STRIPE_ACCOUNT_DELETION_OTHER_MODE_SECRET_KEY",
    ),
    billingAutoTopUpEnabled: optional("OPENGENI_BILLING_AUTO_TOP_UP_ENABLED"),
    stripePublishableKey: optional("OPENGENI_STRIPE_PUBLISHABLE_KEY"),
    stripeWebhookSecret: optional("OPENGENI_STRIPE_WEBHOOK_SECRET"),
    stripeCreditsProductId: optional("OPENGENI_STRIPE_CREDITS_PRODUCT_ID"),
    subscriptionPlansEnabled: optional("OPENGENI_SUBSCRIPTION_PLANS_ENABLED"),
    billingLegacyAccountIds: optional("OPENGENI_BILLING_LEGACY_ACCOUNT_IDS"),
    orgAgentsAccountIds: optional("OPENGENI_ORG_AGENTS_ACCOUNT_IDS"),
    byokPlatformFeeBps: optional("OPENGENI_BYOK_PLATFORM_FEE_BPS"),
    apiConnectedSubscriptionsEnabled: optional("OPENGENI_API_CONNECTED_SUBSCRIPTIONS_ENABLED"),
    paidHostedToolsCreditBilling: optional("OPENGENI_PAID_HOSTED_TOOLS_CREDIT_BILLING"),
    mcpServers: parseMcpServers(optional("OPENGENI_MCP_SERVERS")),
  };
  // Stop before parsing anything else: a deployment that still selects a
  // removed backend gets one actionable message, not a schema error.
  assertSandboxBackendNotRetired(raw.sandboxBackend);
  const parsed = SettingsSchema.parse(raw);
  const settings = {
    ...parsed,
    // Listed domains restrict accounts like listed addresses do, so every
    // "is the address list set" check also covers a domain-only list.
    allowedUserEmails:
      parsed.allowedUserEmails ?? (parsed.allowedUserEmailDomains === undefined ? undefined : []),
    deploymentSandboxBackend: parsed.sandboxBackend,
    sandboxIdleGraceMs:
      raw.sandboxIdleGraceMs === undefined && parsed.sandboxBackend === "modal"
        ? Math.min(60_000, Math.floor((parsed.modalTimeoutSeconds * 1000) / 2))
        : parsed.sandboxIdleGraceMs,
    sandboxRotationLeadMs:
      raw.sandboxRotationLeadMs === undefined && parsed.sandboxBackend === "modal"
        ? Math.min(
            3_600_000,
            Math.max(
              Math.floor((parsed.modalTimeoutSeconds * 1000) / 2),
              SANDBOX_DEADLINE_COMMAND_STOP_GRACE_MS +
                sandboxArchiveCaptureTimeoutMs({
                  sandboxSnapshotTimeoutMs: Math.max(
                    parsed.sandboxSnapshotTimeoutMs,
                    parsed.sandboxDrainSnapshotTimeoutMs ?? parsed.sandboxSnapshotTimeoutMs,
                  ),
                }) +
                2 * parsed.sandboxLeaseReaperPeriodMs +
                1,
            ),
          )
        : parsed.sandboxRotationLeadMs,
    mcpServers: ensureBuiltInMcpServers(parsed),
  };
  if (raw.sandboxIdleCommandContainmentMs === undefined) {
    // Strictly between the idle grace and the rotation lead whenever that
    // interval exists (short test/canary lifetimes), never above 30 minutes,
    // and early enough that an explicit Modal idle timeout cannot fire first.
    const modalIdleCeilingMs =
      settings.sandboxBackend === "modal" && settings.modalIdleTimeoutSeconds !== undefined
        ? settings.modalIdleTimeoutSeconds * 1000 -
          settings.sandboxLeaseReaperPeriodMs -
          sandboxArchiveCaptureTimeoutMs({
            sandboxSnapshotTimeoutMs: effectiveSandboxDrainSnapshotTimeoutMs(settings),
          }) -
          1
        : Number.POSITIVE_INFINITY;
    const derived = Math.min(
      1_800_000,
      Math.floor((settings.sandboxIdleGraceMs + settings.sandboxRotationLeadMs) / 2),
      modalIdleCeilingMs,
    );
    // A derived value never fails validation: with no room above the idle
    // grace, idle containment stays off and only the deadline rule applies.
    if (derived > settings.sandboxIdleGraceMs) {
      settings.sandboxIdleCommandContainmentMs = derived;
    } else {
      settings.sandboxIdleCommandContainmentMs = undefined;
      if (!idleCommandContainmentDisabledWarned) {
        idleCommandContainmentDisabledWarned = true;
        console.warn(
          "[config] idle command containment disabled: no window fits between " +
            `OPENGENI_SANDBOX_IDLE_GRACE_MS (${settings.sandboxIdleGraceMs}) and the Modal idle ` +
            "timeout / rotation lead ceiling; set OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS to override.",
        );
      }
    }
  }
  warnRetiredDeploymentSwitches(source);
  validateSettings(settings, source);
  return settings;
}

/**
 * Former deployment switches that are now accepted and ignored. Deployments
 * that still set one keep booting; a one-time warning tells the operator to
 * delete it. `retiredIn` is the date the switch stopped being read.
 */
// Remove an entry once it has shipped in two minor releases after `retiredIn`.
const RETIRED_DEPLOYMENT_SWITCHES: ReadonlyArray<{
  name: string;
  retiredIn: string;
  reason: string;
}> = [
  {
    name: "OPENGENI_ORGANIZATION_TENANCY_CANONICAL_ACTIVATION_ENABLED",
    retiredIn: "2026-10-04",
    reason: "every organization is session-tenancy activated (migration 0611)",
  },
  {
    name: "OPENGENI_INTEGRATIONS_OAUTH_SHORT_STATE_ENABLED",
    retiredIn: "2026-10-14",
    reason: "MCP OAuth always sends the short reference state (migration 0507)",
  },
  {
    name: "OPENGENI_AGENT_OP_STREAM_ENABLED",
    retiredIn: "2026-12-01",
    reason: "Connected Machine exec always uses op-stream when the runner advertises it",
  },
  {
    name: "OPENGENI_VOICE_INPUT_RESUMABLE_ENABLED",
    retiredIn: "2026-12-01",
    reason: "resumable voice capture is offered whenever object storage and ffmpeg are available",
  },
  {
    name: "OPENGENI_WORK_DISCOVERY_ENABLED",
    retiredIn: "2026-12-01",
    reason: "work discovery is always on",
  },
  {
    name: "OPENGENI_WORK_CLAIM_MUTATIONS_ENABLED",
    retiredIn: "2026-12-01",
    reason: "the work claim tools are always registered",
  },
  {
    name: "OPENGENI_WORK_DISCOVERY_HUMAN_ADVISORIES_ENABLED",
    retiredIn: "2026-12-01",
    reason: "work discovery advisories are always shown",
  },
  {
    name: "OPENGENI_WORK_DISCOVERY_AUTOMATIC_NUDGES_ENABLED",
    retiredIn: "2026-12-01",
    reason: "no automatic nudge producer exists",
  },
  {
    name: "OPENGENI_SUBSCRIPTION_CORE_SHADOW_ENABLED",
    retiredIn: "2026-12-01",
    reason: "the subscription core shadow was removed when the core took over selection",
  },
  {
    name: "OPENGENI_SUBSCRIPTION_CORE_SHADOW_TIMEOUT_MS",
    retiredIn: "2026-12-01",
    reason: "the subscription core shadow was removed when the core took over selection",
  },
  {
    name: "OPENGENI_CODEX_FLEET_POLICY_SHADOW_ENABLED",
    retiredIn: "2026-12-01",
    reason: "the Codex fleet policy shadow was removed",
  },
  {
    name: "OPENGENI_VOICE_INPUT_CODEX_EXPERIMENTAL",
    retiredIn: "2026-12-01",
    reason: "Codex voice input follows OPENGENI_CODEX_SUBSCRIPTION_ENABLED",
  },
  {
    name: "OPENGENI_EXPERIMENT_SYSTEM_PROMPT_CACHE_SPLIT",
    retiredIn: "2026-12-01",
    reason: "the session-independent system-prompt prefix is always cached separately",
  },
  {
    name: "OPENGENI_EXPERIMENT_CUT_POLLING",
    retiredIn: "2026-12-01",
    reason: "long model-requested shell waits are always honored",
  },
  {
    name: "OPENGENI_EXPERIMENT_KNOWLEDGE_RETRIEVAL_GUIDANCE",
    retiredIn: "2026-12-02",
    reason: "the Knowledge retrieval, correction and standing-preference guidance is always on",
  },
  {
    name: "OPENGENI_EXPERIMENT_OUTPUT_COST",
    retiredIn: "2026-12-01",
    reason: "exec_command always uses the lean schema",
  },
  ...[
    "OPENGENI_OPENSANDBOX_BASE_URL",
    "OPENGENI_OPENSANDBOX_API_KEY",
    "OPENGENI_OPENSANDBOX_IMAGE",
    "OPENGENI_OPENSANDBOX_TTL_SECONDS",
    "OPENGENI_OPENSANDBOX_USE_SERVER_PROXY",
    "OPENGENI_OPENSANDBOX_SIGNED_ENDPOINTS",
    "OPENGENI_OPENSANDBOX_SIGNED_ENDPOINT_TTL_SECONDS",
    "OPENGENI_OPENSANDBOX_CHANNEL_B_PUBLIC_BASE_URL",
    "OPENGENI_OPENSANDBOX_INTERACTION_FRAME_PROXY",
    "OPENGENI_OPENSANDBOX_POOL_REF",
    "OPENGENI_OPENSANDBOX_KUBERNETES_INVENTORY_NAMESPACE",
  ].map((name) => ({
    name,
    retiredIn: "2026-12-14",
    reason: "the OpenSandbox sandbox backend was removed",
  })),
];

/** Env names that are accepted and ignored with a one-time warning. */
export function retiredDeploymentSwitchNames(): string[] {
  return RETIRED_DEPLOYMENT_SWITCHES.map(({ name }) => name);
}

const warnedRetiredDeploymentSwitches = new Set<string>();

const warnedSideFeatureResidency = new Set<string>();

function warnRetiredDeploymentSwitches(source: NodeJS.ProcessEnv): void {
  for (const { name, reason } of RETIRED_DEPLOYMENT_SWITCHES) {
    if (source[name] === undefined || warnedRetiredDeploymentSwitches.has(name)) continue;
    warnedRetiredDeploymentSwitches.add(name);
    console.warn(
      `[config] ${name} is retired and ignored: ${reason}. Remove it from the deployment.`,
    );
  }
}

const LOCAL_FIRST_PARTY_DELEGATION_SECRET = "opengeni-local-first-party-delegation-secret-v1";

/**
 * First-party session tools need a shared HMAC identity even in the unauthenticated
 * local product mode. A fixed local-only value is no broader than that mode's
 * existing access boundary, so it is used only when there is no shared-key
 * perimeter: once `authRequired` is on, a delegated bearer passes that perimeter,
 * so its signing secret must be one the deployment keeps private (an explicit
 * secret, otherwise the deployment access key). Managed deployments continue to
 * require an operator-provided secret.
 */
export function resolveFirstPartyDelegationSecret(settings: Settings): string | undefined {
  const explicit = settings.delegationSecret?.trim();
  if (explicit) return explicit;
  if (settings.authRequired) {
    const accessKey = settings.accessKey?.trim();
    return settings.productAccessMode !== "managed" && accessKey ? accessKey : undefined;
  }
  return settings.productAccessMode === "local" &&
    (settings.environment === "local" || settings.environment === "test")
    ? LOCAL_FIRST_PARTY_DELEGATION_SECRET
    : undefined;
}

/**
 * Every secret a delegated token, calling-workspace proof, frame grant or
 * cursor may verify under: the signing secret first, then the explicit
 * secret being retired (`OPENGENI_DELEGATION_SECRET_PREVIOUS`). Signers always
 * use {@link resolveFirstPartyDelegationSecret}. Empty when nothing can verify.
 */
export function resolveFirstPartyDelegationVerificationSecrets(settings: Settings): string[] {
  const current = resolveFirstPartyDelegationSecret(settings);
  if (!current) return [];
  const previous = settings.delegationSecret?.trim()
    ? settings.delegationSecretPrevious?.trim()
    : undefined;
  return previous && previous !== current ? [current, previous] : [current];
}

/**
 * Every Better Auth secret a session cookie, session-set CSRF token or stored
 * sign-in token may verify or decrypt under: the current secret first, then
 * the one being retired (`OPENGENI_BETTER_AUTH_SECRET_PREVIOUS`). Only the
 * current secret signs or encrypts. Empty without a current secret.
 */
export function resolveBetterAuthVerificationSecrets(
  settings: Pick<Settings, "betterAuthSecret" | "betterAuthSecretPrevious">,
): string[] {
  const current = settings.betterAuthSecret;
  if (!current?.trim()) return [];
  const previous = settings.betterAuthSecretPrevious;
  return previous?.trim() && previous.trim() !== current.trim() ? [current, previous] : [current];
}

/** Rotation settings that can't work as configured, as human-readable problems. */
export function signingSecretRotationIssues(settings: Settings): string[] {
  const issues: string[] = [];
  const pairs: Array<[string, string | undefined, string | undefined]> = [
    ["OPENGENI_DELEGATION_SECRET", settings.delegationSecret, settings.delegationSecretPrevious],
    ["OPENGENI_BETTER_AUTH_SECRET", settings.betterAuthSecret, settings.betterAuthSecretPrevious],
    [
      "OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET",
      settings.githubAppManifestStateSecret,
      settings.githubAppManifestStateSecretPrevious,
    ],
  ];
  for (const [name, current, previous] of pairs) {
    if (!previous?.trim()) continue;
    if (!current?.trim()) issues.push(`${name}_PREVIOUS requires ${name}`);
    else if (previous.trim() === current.trim())
      issues.push(`${name}_PREVIOUS must differ from ${name}`);
  }
  // Tokens Better Auth stores during a rotation carry a secret version; the
  // single-secret configuration can't read them once the rotation ends.
  if (settings.betterAuthSecretPrevious?.trim() && !settings.betterAuthSecretVersioned)
    issues.push(
      "OPENGENI_BETTER_AUTH_SECRET_PREVIOUS requires OPENGENI_BETTER_AUTH_SECRET_VERSIONED=true (keep it set after the rotation)",
    );
  // These fall back to the delegation secret when unset, so rotating it would
  // silently invalidate every enrollment, stream and relay credential too.
  if (settings.delegationSecretPrevious?.trim()) {
    if (!settings.enrollmentSigningSecret?.trim())
      issues.push(
        "OPENGENI_ENROLLMENT_SIGNING_SECRET must be set to the delegation secret's value from before the rotation (a new value would invalidate every Connected Machine enrollment)",
      );
    if (!settings.streamTokenSecret?.trim())
      issues.push(
        "OPENGENI_STREAM_TOKEN_SECRET must be set to the delegation secret's value from before the rotation (a new value would invalidate every stream and relay credential)",
      );
  }
  return issues;
}

export type FirstPartyMcpToolPolicy = {
  default: FirstPartyMcpToolNameType[];
  allowed: FirstPartyMcpToolNameType[];
};

export type FirstPartyMcpToolPolicySettings = Pick<
  Settings,
  | "defaultFirstPartyMcpTools"
  | "allowedFirstPartyMcpTools"
  | "artifactMaterializerDeployed"
  | "eventTriggersEnabled"
>;

const EDITABLE_ARTIFACT_EXPORT_TOOLS: readonly FirstPartyMcpToolNameType[] = [
  "editable_artifact_export",
  "editable_artifact_export_status",
];

/** Tools for event sources and events; they exist only where event triggers run. */
const EVENT_TRIGGER_TOOLS: readonly FirstPartyMcpToolNameType[] = [
  "event_sources_list",
  "events_get",
  "event_sources_create_webhook",
  "event_sources_update",
  "event_sources_delete",
];

/**
 * First-party tools whose backing workload this deployment does not run. They
 * are absent from the ceiling (never offered) and an explicit request for one
 * is dropped rather than rejected: it is a deployment fact, not a caller error.
 */
export function deploymentUnavailableFirstPartyMcpTools(
  settings: Pick<Settings, "artifactMaterializerDeployed" | "eventTriggersEnabled">,
): ReadonlySet<FirstPartyMcpToolNameType> {
  return new Set([
    ...(settings.artifactMaterializerDeployed ? [] : EDITABLE_ARTIFACT_EXPORT_TOOLS),
    ...(settings.eventTriggersEnabled ? [] : EVENT_TRIGGER_TOOLS),
  ]);
}

/** Resolve the deployment's session-tool defaults and hard execution ceiling. */
export function resolveFirstPartyMcpToolPolicy(
  settings: FirstPartyMcpToolPolicySettings,
): FirstPartyMcpToolPolicy {
  const unavailable = deploymentUnavailableFirstPartyMcpTools(settings);
  const allowed = currentAgentLearningToolSelection(
    settings.allowedFirstPartyMcpTools ?? [...FIRST_PARTY_MCP_TOOL_NAMES],
  ).filter((tool) => !isRetiredNativeAtlassianTool(tool) && !unavailable.has(tool));
  const allowedSet = new Set(allowed);
  const defaults = currentAgentLearningToolSelection(
    settings.defaultFirstPartyMcpTools ?? [...DEFAULT_FIRST_PARTY_MCP_TOOLS],
  );
  return {
    default: defaults.filter((tool) => allowedSet.has(tool)),
    allowed: [...allowed],
  };
}

/**
 * The deployment's tool policy as a client may select from it: without the
 * tools only a ready-made agent's setup chat lists, which no selection holds.
 */
export function selectableFirstPartyMcpToolPolicy(
  settings: FirstPartyMcpToolPolicySettings,
): FirstPartyMcpToolPolicy {
  const policy = resolveFirstPartyMcpToolPolicy(settings);
  return {
    default: policy.default.filter((tool) => !isSetupChatFirstPartyMcpTool(tool)),
    allowed: policy.allowed.filter((tool) => !isSetupChatFirstPartyMcpTool(tool)),
  };
}

/**
 * Apply the deployment ceiling to an existing durable session selection. A
 * setup chat's own tools are never selected: that chat lists them itself.
 */
export function allowedFirstPartyMcpToolsForSession(
  settings: FirstPartyMcpToolPolicySettings,
  selected: readonly FirstPartyMcpToolNameType[] | null | undefined,
): FirstPartyMcpToolNameType[] {
  const policy = resolveFirstPartyMcpToolPolicy(settings);
  const allowed = new Set(policy.allowed);
  const tools = new Set(currentAgentLearningToolSelection(selected ?? policy.default));
  // Existing sessions with pause authority also receive its resume counterpart.
  if (tools.has("goal_pause")) tools.add("goal_resume");
  return [...tools].filter((tool) => allowed.has(tool) && !isSetupChatFirstPartyMcpTool(tool));
}

/** Resolve durable selection intent before freezing a new attempt's catalog. */
export function resolveSessionFirstPartyMcpTools(
  settings: FirstPartyMcpToolPolicySettings,
  session: Pick<Session, "firstPartyMcpTools" | "toolPolicy"> & Partial<Pick<Session, "agent">>,
  workspaceSettings: unknown,
): FirstPartyMcpToolNameType[] {
  let selected: readonly FirstPartyMcpToolNameType[] | null | undefined =
    session.firstPartyMcpTools;
  if (session.toolPolicy.firstPartyMode === "workspace_default") {
    // Follow today's defaults, plus any tools the creator guaranteed on top.
    const defaults = resolveWorkspaceSessionToolDefaults(workspaceSettings)?.firstPartyMcpTools;
    const additions = session.toolPolicy.firstPartyAdditions ?? [];
    selected = additions.length
      ? [
          ...new Set([
            ...(defaults ?? resolveFirstPartyMcpToolPolicy(settings).default),
            ...additions,
          ]),
        ]
      : defaults;
  }
  const allowed = allowedFirstPartyMcpToolsForSession(settings, selected);
  return session.agent ? agentConfigFirstPartyMcpTools(session.agent, allowed) : allowed;
}

/**
 * The Modal sandbox idle timeout (seconds) the provider actually passes as
 * idleTimeoutMs (sandbox-file-persistence). When the operator did not pin
 * OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS we DEFAULT it to the hard lifetime
 * (modalTimeoutSeconds): Opengeni's reaper owns box lifecycle, so Modal's
 * built-in idle-reap (which would otherwise fire on its short server default and
 * kill the box BEFORE the reaper can snapshot /workspace) is pushed out to the
 * hard backstop. An explicit smaller value is honoured (the boot invariant keeps
 * it above reaperPeriod + idleGrace so a drained box still survives long enough
 * to be persisted).
 */
export function effectiveModalIdleTimeoutSeconds(settings: Settings): number {
  return settings.modalIdleTimeoutSeconds ?? settings.modalTimeoutSeconds;
}

export type EffectiveSandboxLifecycle = {
  hardLifetimeMs: number | null;
  renewableTtlSeconds: number | null;
  providerIdleTimeoutMs: number | null;
  rotationLeadMs: number | null;
};

/**
 * The longest an OpenSandbox box could outlive the last renewal of its TTL: the
 * largest box TTL Opengeni's OpenSandbox setting ever allowed. Nothing
 * renews a box once its backend is removed, so after this a box left behind
 * by an older version can no longer be running.
 */
export const RETIRED_OPENSANDBOX_MAX_TTL_SECONDS = 86_400;

/** Resolve provider lifecycle clocks without teaching generic callers Modal
 * field names. Modal's returned values are exactly the pre-existing
 * hard/idle/rotation values; a retired OpenSandbox box exposes only the
 * renewable TTL it could still have left. */
export function effectiveSandboxLifecycle(
  settings: Settings,
  backend: z.infer<typeof SandboxBackend> = settings.sandboxBackend,
): EffectiveSandboxLifecycle {
  if (backend === "modal") {
    return {
      hardLifetimeMs: settings.modalTimeoutSeconds * 1000,
      renewableTtlSeconds: null,
      providerIdleTimeoutMs: effectiveModalIdleTimeoutSeconds(settings) * 1000,
      rotationLeadMs: settings.sandboxRotationLeadMs,
    };
  }
  if (isRetiredSandboxBackend(backend)) {
    return {
      hardLifetimeMs: null,
      renewableTtlSeconds: RETIRED_OPENSANDBOX_MAX_TTL_SECONDS,
      providerIdleTimeoutMs: null,
      rotationLeadMs: null,
    };
  }
  return {
    hardLifetimeMs: CAPABILITY_DESCRIPTORS[backend].lifetime.hardLifetimeMs ?? null,
    renewableTtlSeconds: null,
    providerIdleTimeoutMs: null,
    rotationLeadMs: null,
  };
}

/** How long a box reported missing could still be running anywhere: its hard
 * lifetime, or the renewable TTL nobody renews once the box is lost. Null when
 * the backend has no such bound (its loss needs other proof). */
export function sandboxProviderMaxRemainingLifetimeMs(
  settings: Settings,
  backend: z.infer<typeof SandboxBackend>,
): number | null {
  const lifecycle = effectiveSandboxLifecycle(settings, backend);
  if (lifecycle.hardLifetimeMs !== null) return lifecycle.hardLifetimeMs;
  return lifecycle.renewableTtlSeconds !== null ? lifecycle.renewableTtlSeconds * 1000 : null;
}

/**
 * One shared upper bound for the durable provider-capture claim and for command
 * admission waiting behind it. The SDK request itself is bounded by
 * sandboxSnapshotTimeoutMs (a warm host-backed spool capture is stopped there);
 * the extra window lets a non-cancellable provider response settle and release
 * its exact claim without turning a normal checkpoint into a visible command
 * failure. Database validation caps both consumers at one hour.
 */
export function sandboxArchiveCaptureTimeoutMs(
  settings: Pick<Settings, "sandboxSnapshotTimeoutMs">,
): number {
  return Math.min(
    SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS,
    settings.sandboxSnapshotTimeoutMs + SANDBOX_ARCHIVE_CAPTURE_SETTLEMENT_GRACE_MS,
  );
}

/** Provider operation budget used only by zero-holder drain/rotation capture.
 * Unset preserves the historical shared snapshot budget exactly. */
export function effectiveSandboxDrainSnapshotTimeoutMs(
  settings: Pick<Settings, "sandboxSnapshotTimeoutMs" | "sandboxDrainSnapshotTimeoutMs">,
): number {
  return settings.sandboxDrainSnapshotTimeoutMs ?? settings.sandboxSnapshotTimeoutMs;
}

/** Hard provider-side timeout for one zero-holder drain snapshot: the
 * configured budget, and at least twice the drain wait, so the wait (not the
 * provider) is what ends an attempt and a slow but finite snapshot keeps
 * running and publishes late under its claim. Only a wait at the maximum
 * snapshot timeout leaves the two equal. `drainWaitMs` is the wait the durable
 * drain child froze. */
export function effectiveSandboxDrainProviderSnapshotTimeoutMs(
  settings: Pick<Settings, "sandboxDrainProviderSnapshotTimeoutMs">,
  drainWaitMs: number,
): number {
  return Math.min(
    SANDBOX_SNAPSHOT_MAX_TIMEOUT_MS,
    Math.max(settings.sandboxDrainProviderSnapshotTimeoutMs, 2 * drainWaitMs),
  );
}

/**
 * How long before a finite provider deadline the deadline save stops waiting
 * for an orderly shutdown and becomes mandatory. Past this point the
 * reaper captures and terminates the box around anything that cannot finish in
 * time (pending owner quiescence, sibling attempts that do not hold the box,
 * in-flight requests whose holders are gone, commands that ignored their stop
 * request) instead of letting the provider kill it uncaptured. It leaves the
 * legacy command stop grace, the full provider-side drain snapshot budget (a
 * slow snapshot keeps running past one attempt's wait and publishes late, so
 * the wait alone is not how long a save may need), its settlement grace and
 * two reaper periods before the deadline, and never exceeds the rotation lead.
 */
export function sandboxDeadlineMandatoryCaptureLeadMs(
  settings: Pick<
    Settings,
    | "sandboxRotationLeadMs"
    | "sandboxSnapshotTimeoutMs"
    | "sandboxDrainSnapshotTimeoutMs"
    | "sandboxDrainProviderSnapshotTimeoutMs"
    | "sandboxLeaseReaperPeriodMs"
  >,
): number {
  return Math.min(
    settings.sandboxRotationLeadMs,
    SANDBOX_DEADLINE_COMMAND_STOP_GRACE_MS +
      Math.max(
        sandboxArchiveCaptureTimeoutMs({
          sandboxSnapshotTimeoutMs: effectiveSandboxDrainSnapshotTimeoutMs(settings),
        }),
        effectiveSandboxDrainProviderSnapshotTimeoutMs(
          settings,
          settings.sandboxSnapshotTimeoutMs,
        ) + SANDBOX_ARCHIVE_CAPTURE_SETTLEMENT_GRACE_MS,
      ) +
      2 * settings.sandboxLeaseReaperPeriodMs,
  );
}

export function sandboxLifecycleTransitionWaitMs(
  settings: Pick<
    Settings,
    "sandboxSnapshotTimeoutMs" | "sandboxDrainSnapshotTimeoutMs" | "sandboxLeaseReaperPeriodMs"
  >,
): number {
  const captureTimeoutMs = sandboxArchiveCaptureTimeoutMs({
    sandboxSnapshotTimeoutMs: effectiveSandboxDrainSnapshotTimeoutMs(settings),
  });
  return Math.min(
    SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS,
    settings.sandboxLeaseReaperPeriodMs +
      captureTimeoutMs +
      SANDBOX_LIFECYCLE_RETRY_HANDOFF_GRACE_MS,
  );
}

export function collectSandboxEnvironment(
  settings: Settings,
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of sandboxEnvironmentVariableNames(settings)) {
    const value = source[name];
    if (value) {
      out[name] = value;
    }
  }
  return out;
}

/**
 * Resolved API key for a registry provider: the inline `apiKey` when present,
 * else the value of the env var named by `apiKeyEnv`. The preferred form is
 * `apiKeyEnv` (the secret stays out of OPENGENI_MODEL_PROVIDERS_JSON). Reads
 * from `source` (defaults to process.env) so callers can resolve against an
 * explicit environment in tests.
 */
export function resolveProviderApiKey(
  provider: Pick<RegistryProvider, "apiKey" | "apiKeyEnv">,
  source: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (provider.apiKey) {
    return provider.apiKey;
  }
  if (provider.apiKeyEnv) {
    const value = source[provider.apiKeyEnv];
    return value && value.trim().length > 0 ? value : undefined;
  }
  return undefined;
}

const HTTP_FIELD_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CREDENTIAL_LIKE_NAME_PARTS = new Set([
  "apikey",
  "auth",
  "authorization",
  "bearer",
  "credential",
  "cookie",
  "key",
  "password",
  "secret",
  "session",
  "signature",
  "token",
]);
const REASONING_EFFORT_ORDER = new Map(
  ReasoningEffort.options.map((effort, index) => [effort, index]),
);
const MODALITY_ORDER = new Map(["text", "image", "audio"].map((value, index) => [value, index]));
const LATENCY_MODE_ORDER = new Map(
  ["standard", "priority", "fast", "ultrafast"].map((value, index) => [value, index]),
);

function normalizeRegistryBaseUrl(value: string, providerId: string): string {
  const url = new URL(value);
  if (url.username || url.password) {
    throw new Error(`provider ${providerId} baseUrl must not contain userinfo`);
  }
  if (url.search) {
    throw new Error(
      `provider ${providerId} baseUrl must not contain a query; move query entries to defaultQuery`,
    );
  }
  if (url.hash) {
    throw new Error(`provider ${providerId} baseUrl must not contain a fragment`);
  }
  return url.toString();
}

function isCredentialLikeMetadataName(name: string): boolean {
  return name
    .toLowerCase()
    .split(/[-_.]/u)
    .some((part) => CREDENTIAL_LIKE_NAME_PARTS.has(part));
}

function normalizeHeaderMap(
  providerId: string,
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) {
    return undefined;
  }
  const normalized: Record<string, string> = {};
  const rawByNormalized = new Map<string, string>();
  for (const [rawName, value] of Object.entries(headers)) {
    if (!HTTP_FIELD_NAME.test(rawName)) {
      throw new Error(
        `provider ${providerId} defaultHeaders contains invalid HTTP field name ${JSON.stringify(rawName)}`,
      );
    }
    const name = rawName.toLowerCase();
    const previous = rawByNormalized.get(name);
    if (previous !== undefined) {
      throw new Error(
        `provider ${providerId} defaultHeaders names ${JSON.stringify(previous)} and ${JSON.stringify(rawName)} collide after lowercase normalization`,
      );
    }
    if (name === "authorization") {
      throw new Error(
        `provider ${providerId} defaultHeaders must not override SDK-managed Authorization`,
      );
    }
    rawByNormalized.set(name, rawName);
    normalized[name] = value;
  }
  return normalized;
}

function normalizePublicHeaderNames(
  providerId: string,
  names: string[] | undefined,
  headers: Record<string, string> | undefined,
): string[] | undefined {
  if (!names) {
    return undefined;
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const rawName of names) {
    if (!HTTP_FIELD_NAME.test(rawName)) {
      throw new Error(
        `provider ${providerId} publicDefaultHeaderNames contains invalid HTTP field name ${JSON.stringify(rawName)}`,
      );
    }
    const name = rawName.toLowerCase();
    if (seen.has(name)) {
      throw new Error(
        `provider ${providerId} publicDefaultHeaderNames contains duplicate normalized name ${JSON.stringify(name)}`,
      );
    }
    if (!(name in (headers ?? {}))) {
      throw new Error(
        `provider ${providerId} publicDefaultHeaderNames declares absent defaultHeaders entry ${JSON.stringify(name)}`,
      );
    }
    if (isCredentialLikeMetadataName(name)) {
      throw new Error(
        `provider ${providerId} publicDefaultHeaderNames cannot classify credential-like name ${JSON.stringify(name)} as public`,
      );
    }
    seen.add(name);
    normalized.push(name);
  }
  return normalized;
}

function normalizeQueryMap(
  providerId: string,
  query: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!query) {
    return undefined;
  }
  for (const name of Object.keys(query)) {
    if (!name) {
      throw new Error(`provider ${providerId} defaultQuery contains an empty name`);
    }
  }
  return { ...query };
}

function normalizePublicQueryNames(
  providerId: string,
  names: string[] | undefined,
  query: Record<string, string> | undefined,
): string[] | undefined {
  if (!names) {
    return undefined;
  }
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) {
      throw new Error(
        `provider ${providerId} publicDefaultQueryNames contains duplicate name ${JSON.stringify(name)}`,
      );
    }
    if (!(name in (query ?? {}))) {
      throw new Error(
        `provider ${providerId} publicDefaultQueryNames declares absent defaultQuery entry ${JSON.stringify(name)}`,
      );
    }
    if (isCredentialLikeMetadataName(name)) {
      throw new Error(
        `provider ${providerId} publicDefaultQueryNames cannot classify credential-like name ${JSON.stringify(name)} as public`,
      );
    }
    seen.add(name);
  }
  return [...names];
}

function normalizeRegistryProvider(provider: RegistryProvider): RegistryProvider {
  const defaultHeaders = normalizeHeaderMap(provider.id, provider.defaultHeaders);
  const defaultQuery = normalizeQueryMap(provider.id, provider.defaultQuery);
  return {
    ...provider,
    baseUrl: normalizeRegistryBaseUrl(provider.baseUrl, provider.id),
    ...(defaultHeaders === undefined ? {} : { defaultHeaders }),
    ...(defaultQuery === undefined ? {} : { defaultQuery }),
    ...(provider.publicDefaultHeaderNames === undefined
      ? {}
      : {
          publicDefaultHeaderNames: normalizePublicHeaderNames(
            provider.id,
            provider.publicDefaultHeaderNames,
            defaultHeaders,
          ),
        }),
    ...(provider.publicDefaultQueryNames === undefined
      ? {}
      : {
          publicDefaultQueryNames: normalizePublicQueryNames(
            provider.id,
            provider.publicDefaultQueryNames,
            defaultQuery,
          ),
        }),
  };
}

function normalizeModelPricingSchedule(
  pricing: ModelPricing | ModelPricingScheduleV1,
): ModelPricingScheduleV1 {
  return "default" in pricing ? pricing : { default: pricing };
}

function normalizeCapabilities(capabilities: ModelCapabilitiesV1): ModelCapabilitiesV1 {
  const parsed = ModelCapabilitiesV1Schema.parse(capabilities);
  return {
    ...parsed,
    reasoning: {
      ...parsed.reasoning,
      efforts: [...parsed.reasoning.efforts].sort(
        (left, right) =>
          (REASONING_EFFORT_ORDER.get(left) ?? 0) - (REASONING_EFFORT_ORDER.get(right) ?? 0),
      ),
    },
    inputModalities: [...parsed.inputModalities].sort(
      (left, right) => (MODALITY_ORDER.get(left) ?? 0) - (MODALITY_ORDER.get(right) ?? 0),
    ),
    inputFileMediaTypes: [...new Set(parsed.inputFileMediaTypes)].sort(),
    outputModalities: [...parsed.outputModalities].sort(
      (left, right) => (MODALITY_ORDER.get(left) ?? 0) - (MODALITY_ORDER.get(right) ?? 0),
    ),
    latencyModes: [...parsed.latencyModes].sort(
      (left, right) =>
        (LATENCY_MODE_ORDER.get(left.id) ?? 0) - (LATENCY_MODE_ORDER.get(right.id) ?? 0),
    ),
  };
}

function legacyModelCapabilities(
  settings: Settings,
  input: {
    reasoningEffort: boolean;
    hostedWebSearch: boolean;
    hostedImageGeneration?: boolean;
    vision?: boolean;
  },
): ModelCapabilitiesV1 {
  const reasoningEfforts = input.reasoningEffort ? configuredAllowedReasoningEfforts(settings) : [];
  return normalizeCapabilities({
    reasoning: {
      upstream: input.reasoningEffort ? "supported" : "unknown",
      runnable: input.reasoningEffort,
      efforts: reasoningEfforts,
      defaultEffort: input.reasoningEffort ? settings.openaiReasoningEffort : null,
      required: false,
    },
    functionCalling: { upstream: "unknown", runnable: true },
    structuredOutput: { upstream: "unknown", runnable: false },
    hostedTools: {
      webSearch: {
        upstream: input.hostedWebSearch ? "supported" : "unknown",
        runnable: input.hostedWebSearch,
      },
      xSearch: { upstream: "unknown", runnable: false },
      codeExecution: { upstream: "unknown", runnable: false },
      imageGeneration: {
        upstream: input.hostedImageGeneration ? "supported" : "unknown",
        runnable: input.hostedImageGeneration ?? false,
      },
    },
    inputModalities: input.vision ? ["text", "image"] : ["text"],
    inputFileMediaTypes: [
      "application/json",
      "application/pdf",
      "application/x-yaml",
      "application/yaml",
      "text/*",
    ],
    outputModalities: ["text"],
    transports: {
      sse: { upstream: "unknown", runnable: true },
      responsesWebSocket: { upstream: "unknown", runnable: false },
      realtimeAudio: { upstream: "unknown", runnable: false },
    },
    latencyModes: [{ id: "standard", upstream: "unknown", runnable: true }],
  });
}

/**
 * A model on a customer's own OpenAI or Azure OpenAI route. Its model or
 * deployment name is arbitrary, so nothing is inferred from it: the model
 * takes the reviewed capabilities of the catalogue model it is priced as
 * (an Azure deployment's base model). A reviewed GPT model brings image
 * input, JSON-schema output and reasoning-effort control, which the Responses
 * wire sends natively as `input_image`, `text.format` and `reasoning.effort`,
 * as for the deployment's own GPT models. Without a basis, with an explicit
 * rate instead, or with a basis outside the reviewed families, the
 * conservative text-only declaration stays (reasoning control only where the
 * route declares it, as an organization Azure deployment does).
 */
function directOpenAIModelCapabilities(
  settings: Settings,
  input: {
    reasoningEffort: boolean;
    price: ConnectedModelListPrice;
    /** The OpenAI API serves this model's audio input (see `directOpenAIAudioInput`). */
    audioInput?: boolean;
  },
): ModelCapabilitiesV1 {
  const basis = connectedModelListPriceFields(input.price).listPricingModelId;
  const reviewed = Boolean(basis && isReviewedGptVisionModel(basis));
  const capabilities = legacyModelCapabilities(settings, {
    reasoningEffort: input.reasoningEffort || reviewed,
    hostedWebSearch: false,
  });
  if (!reviewed) return capabilities;
  return normalizeCapabilities({
    ...capabilities,
    inputModalities: input.audioInput ? ["text", "image", "audio"] : ["text", "image"],
    structuredOutput: { upstream: "supported", runnable: true },
  });
}

/**
 * Measured on the OpenAI API Responses route: gpt-6.3-astra accepts audio
 * input in a message and inside a function call output. Azure deployments
 * are not yet measured. Only recording excerpt tools use this declaration.
 */
function directOpenAIAudioInput(provider: string, upstreamModelId: string): boolean {
  return provider === "openai" && upstreamModelId === GPT63_ASTRA_SLUG;
}

export function gatewayRequestPolicyForUpstreamModel(
  upstreamModelId: string,
  models: readonly GatewayCatalogModel[] = defaultGatewayCatalogModels(),
): ConfiguredModel["requestPolicy"] {
  const model = models.find((candidate) => candidate.upstreamModelId === upstreamModelId);
  if (!model) {
    return undefined;
  }
  return {
    gateway: {
      only: [...model.providers] as [string, ...string[]],
      caching: model.implicitCaching ? "auto" : "none",
    },
  };
}

function gatewayModelCapabilities(
  settings: Settings,
  input: {
    implicitCaching: boolean;
    vision: boolean;
    inputFileMediaTypes?: string[];
  },
): ModelCapabilitiesV1 {
  const legacy = legacyModelCapabilities(settings, {
    reasoningEffort: true,
    hostedWebSearch: false,
  });
  return normalizeCapabilities({
    ...legacy,
    functionCalling: { upstream: "supported", runnable: true },
    inputModalities: input.vision ? ["text", "image"] : ["text"],
    inputFileMediaTypes: input.inputFileMediaTypes ?? [],
    transports: {
      ...legacy.transports,
      sse: { upstream: "supported", runnable: true },
    },
    promptCaching: input.implicitCaching
      ? { upstream: "supported", runnable: true, mode: "implicit" }
      : { upstream: "unsupported", runnable: false, mode: "none" },
    // Both Gateway products expose one reviewed route policy and no separately
    // billed latency mode.
    latencyModes: [{ id: "standard", upstream: "supported", runnable: true }],
  });
}

/**
 * A model on a workspace's or organization's own OpenAI-compatible endpoint:
 * text in and out with function calling over SSE, the capabilities every
 * such API shares, plus the reasoning levels it declares (read from the
 * endpoint's model listing or set by whoever connected it). Without a
 * declaration it offers no reasoning choice and requests carry no
 * `reasoning_effort`.
 */
export function compatibleModelCapabilities(
  settings: Settings,
  reasoning: CompatibleModelReasoning | null | undefined,
  route?: { baseUrl: string; upstreamModelId: string },
): ModelCapabilitiesV1 {
  const conservative = openRouterCustomModelCapabilities(settings);
  // Gemini on Google's own Vertex AI endpoint is a known model on a known
  // host, unlike an arbitrary server: every Gemini model reads images, and
  // Vertex AI caches a repeated prompt prefix by itself.
  const base =
    route && isVertexAiGeminiRoute(route)
      ? normalizeCapabilities({
          ...conservative,
          inputModalities: ["text", "image"],
          promptCaching: {
            upstream: "supported",
            runnable: true,
            mode: "implicit",
          },
        })
      : conservative;
  if (!reasoning) return base;
  return normalizeCapabilities({
    ...base,
    reasoning: {
      upstream: "supported",
      runnable: true,
      efforts: [...reasoning.efforts],
      defaultEffort: reasoning.defaultEffort,
      required: false,
    },
  });
}

/**
 * The reasoning levels a Gemini model on Vertex AI starts with when the person
 * connecting it gives none. Vertex AI lists no levels, but every Gemini model
 * takes these three as `reasoning_effort`; `minimal` and `xhigh` are refused
 * by some. `medium` is the default Opengeni gives other routes whose levels it
 * cannot read.
 */
export function vertexAiGeminiReasoning(): CompatibleModelReasoning {
  return { efforts: ["low", "medium", "high"], defaultEffort: "medium" };
}

/** Whether a compatible endpoint's model is one of Google's Gemini models on Vertex AI. */
export function isVertexAiGeminiRoute(route: {
  baseUrl: string;
  upstreamModelId: string;
}): boolean {
  return (
    vertexAiEndpointOf(route.baseUrl) !== null && /^google\/gemini-/iu.test(route.upstreamModelId)
  );
}

function openRouterCustomModelCapabilities(settings: Settings): ModelCapabilitiesV1 {
  const legacy = legacyModelCapabilities(settings, {
    reasoningEffort: false,
    hostedWebSearch: false,
  });
  return normalizeCapabilities({
    ...legacy,
    functionCalling: { upstream: "supported", runnable: true },
    inputModalities: ["text"],
    inputFileMediaTypes: [],
    transports: {
      ...legacy.transports,
      sse: { upstream: "supported", runnable: true },
    },
    promptCaching: { upstream: "unsupported", runnable: false, mode: "none" },
    latencyModes: [{ id: "standard", upstream: "supported", runnable: true }],
  });
}

function gatewayRegistryProvider(
  settings: Settings,
  input:
    | { kind: "vercel-gateway-managed"; apiKey: string }
    | {
        kind: "vercel-gateway-workspace" | "vercel-gateway-organization";
        apiKey?: string;
        customModels?: readonly {
          upstreamModelId: string;
          label?: string | null;
          definition?: unknown;
        }[];
      },
): InternalRegistryProvider {
  const workspace = input.kind === "vercel-gateway-workspace";
  const organization = input.kind === "vercel-gateway-organization";
  const scoped = workspace || organization;
  const curated = organization ? [] : configuredGatewayCatalogModels(settings);
  const upstreamIds = new Set(curated.map((model) => model.upstreamModelId));
  const productIds = new Set(
    parseModelProvidersJson(settings.modelProvidersJson)
      .filter(
        (provider) =>
          provider.id !== WORKSPACE_GATEWAY_PROVIDER_ID &&
          provider.id !== ORGANIZATION_GATEWAY_PROVIDER_ID,
      )
      .flatMap((provider) =>
        provider.models.flatMap((model) => [model.id, ...(model.aliases ?? [])]),
      ),
  );
  const models = curated.map((model) => {
    const id = workspace
      ? model.workspaceProductId
      : organization
        ? `${ORGANIZATION_GATEWAY_MODEL_ID_PREFIX}${model.upstreamModelId}`
        : model.productId;
    productIds.add(id);
    return {
      id,
      upstreamModelId: model.upstreamModelId,
      label: model.label,
      ...(model.shortLabel ? { shortLabel: model.shortLabel } : {}),
      ...(model.logoUrl ? { logoUrl: model.logoUrl } : {}),
      ...(model.supersedes ? { supersedes: model.supersedes } : {}),
      capabilities: gatewayModelCapabilities(settings, {
        implicitCaching: model.implicitCaching,
        vision: model.vision,
        inputFileMediaTypes: model.inputFileMediaTypes,
      }),
      contextWindowTokens: model.contextWindowTokens,
      effectiveContextWindowTokens: model.effectiveContextWindowTokens,
      autoCompactTokenLimit: model.autoCompactTokenLimit,
      toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
      ...(model.pricing === undefined ? {} : { pricing: model.pricing }),
    };
  });
  if (scoped) {
    // An organization custom id that names a configured deployment route
    // inherits that reviewed definition (capabilities and limits), as an
    // organization Opper id does; the workspace rail already lists those
    // routes as curated products. Any other id keeps the conservative
    // declaration.
    const configuredByUpstream = new Map(
      configuredGatewayCatalogModels(settings).map((model) => [model.upstreamModelId, model]),
    );
    for (const custom of input.customModels ?? []) {
      const productId = `${workspace ? WORKSPACE_GATEWAY_MODEL_ID_PREFIX : ORGANIZATION_GATEWAY_MODEL_ID_PREFIX}${custom.upstreamModelId}`;
      // Deployment membership wins over an older or concurrently-created
      // workspace row with the same upstream identity or generated product id.
      // This keeps runtime routing deterministic and prevents a legacy/admin
      // row from making the entire workspace catalog fail uniqueness checks.
      if (upstreamIds.has(custom.upstreamModelId) || productIds.has(productId)) continue;
      upstreamIds.add(custom.upstreamModelId);
      productIds.add(productId);
      const reviewed = configuredByUpstream.get(custom.upstreamModelId);
      const definition = storedModelDefinition(custom.definition, productId);
      models.push({
        id: productId,
        upstreamModelId: custom.upstreamModelId,
        ...(definition ? { definition } : {}),
        label: custom.label?.trim() || reviewed?.label || custom.upstreamModelId,
        ...(reviewed?.shortLabel && !custom.label?.trim()
          ? { shortLabel: reviewed.shortLabel }
          : {}),
        ...(reviewed?.logoUrl ? { logoUrl: reviewed.logoUrl } : {}),
        capabilities: gatewayModelCapabilities(settings, {
          implicitCaching: reviewed?.implicitCaching ?? false,
          vision: reviewed?.vision ?? false,
          inputFileMediaTypes: reviewed?.inputFileMediaTypes ?? [],
        }),
        contextWindowTokens: reviewed?.contextWindowTokens ?? 1_000_000,
        effectiveContextWindowTokens: reviewed?.effectiveContextWindowTokens ?? 900_000,
        autoCompactTokenLimit: reviewed?.autoCompactTokenLimit ?? 850_000,
        toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
      });
    }
  }
  return {
    kind: input.kind,
    id: workspace
      ? WORKSPACE_GATEWAY_PROVIDER_ID
      : organization
        ? ORGANIZATION_GATEWAY_PROVIDER_ID
        : OPENGENI_GATEWAY_PROVIDER_ID,
    label: workspace ? "Your Gateway" : organization ? "Organization Gateway" : "Opengeni",
    // Responses preserves vision, reasoning items, and provider-native usage.
    // Model-specific compatibility stays at the reviewed request fence rather
    // than downgrading the whole provider wire.
    api: "responses",
    wireProfile: "openai",
    baseUrl: VERCEL_AI_GATEWAY_BASE_URL,
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    models,
  };
}

function openRouterRegistryProvider(
  settings: Settings,
  input:
    | { kind: "openrouter-managed"; apiKey: string }
    | {
        kind: "openrouter-workspace" | "openrouter-organization";
        apiKey?: string;
        customModels?: readonly {
          upstreamModelId: string;
          label?: string | null;
          definition?: unknown;
        }[];
      },
): InternalRegistryProvider | null {
  const workspace = input.kind === "openrouter-workspace";
  const organization = input.kind === "openrouter-organization";
  const scoped = workspace || organization;
  const curated = organization ? [] : configuredOpenRouterCatalogModels(settings);
  const upstreamIds = new Set(curated.map((model) => model.upstreamModelId));
  const productIds = new Set(
    parseModelProvidersJson(settings.modelProvidersJson)
      .filter(
        (provider) =>
          provider.id !== WORKSPACE_OPENROUTER_PROVIDER_ID &&
          provider.id !== ORGANIZATION_OPENROUTER_PROVIDER_ID,
      )
      .flatMap((provider) =>
        provider.models.flatMap((model) => [model.id, ...(model.aliases ?? [])]),
      ),
  );
  const models: RegistryProvider["models"] = curated.map((model) => {
    const id = workspace
      ? workspaceOpenRouterProductId(model.upstreamModelId)
      : organization
        ? `${ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX}${model.upstreamModelId}`
        : `${OPENROUTER_MODEL_ID_PREFIX}${model.upstreamModelId}`;
    const aliases = workspace
      ? model.aliases.map(workspaceOpenRouterProductId)
      : organization
        ? model.aliases.map((alias) => `${ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX}${alias}`)
        : model.aliases;
    productIds.add(id);
    for (const alias of aliases) productIds.add(alias);
    return {
      id,
      upstreamModelId: model.upstreamModelId,
      aliases,
      label: model.label,
      ...(model.shortLabel ? { shortLabel: model.shortLabel } : {}),
      ...(model.logoUrl ? { logoUrl: model.logoUrl } : {}),
      ...(model.supersedes ? { supersedes: model.supersedes } : {}),
      capabilities: model.capabilities,
      ...(model.contextWindowTokens === undefined
        ? {}
        : { contextWindowTokens: model.contextWindowTokens }),
      ...(model.effectiveContextWindowTokens === undefined
        ? {}
        : { effectiveContextWindowTokens: model.effectiveContextWindowTokens }),
      ...(model.autoCompactTokenLimit === undefined
        ? {}
        : { autoCompactTokenLimit: model.autoCompactTokenLimit }),
      toolOutputTruncationTokens:
        model.toolOutputTruncationTokens ?? settings.modelToolOutputTruncationTokens,
    };
  });
  if (scoped) {
    // As for AI Gateway above: an organization custom id that names a
    // configured route inherits that reviewed definition.
    const configuredByUpstream = new Map(
      configuredOpenRouterCatalogModels(settings).map((model) => [model.upstreamModelId, model]),
    );
    for (const custom of input.customModels ?? []) {
      const productId = `${workspace ? WORKSPACE_OPENROUTER_MODEL_ID_PREFIX : ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX}${custom.upstreamModelId}`;
      if (upstreamIds.has(custom.upstreamModelId) || productIds.has(productId)) continue;
      upstreamIds.add(custom.upstreamModelId);
      productIds.add(productId);
      const reviewed = configuredByUpstream.get(custom.upstreamModelId);
      const definition = storedModelDefinition(custom.definition, productId);
      models.push({
        id: productId,
        upstreamModelId: custom.upstreamModelId,
        ...(definition ? { definition } : {}),
        aliases: [],
        label: custom.label?.trim() || reviewed?.label || custom.upstreamModelId,
        ...(reviewed?.shortLabel && !custom.label?.trim()
          ? { shortLabel: reviewed.shortLabel }
          : {}),
        ...(reviewed?.logoUrl ? { logoUrl: reviewed.logoUrl } : {}),
        capabilities: reviewed?.capabilities ?? openRouterCustomModelCapabilities(settings),
        ...(reviewed?.contextWindowTokens === undefined
          ? {}
          : { contextWindowTokens: reviewed.contextWindowTokens }),
        ...(reviewed?.effectiveContextWindowTokens === undefined
          ? {}
          : {
              effectiveContextWindowTokens: reviewed.effectiveContextWindowTokens,
            }),
        ...(reviewed?.autoCompactTokenLimit === undefined
          ? {}
          : { autoCompactTokenLimit: reviewed.autoCompactTokenLimit }),
        toolOutputTruncationTokens:
          reviewed?.toolOutputTruncationTokens ?? settings.modelToolOutputTruncationTokens,
      });
    }
  }
  if (models.length === 0) return null;
  const defaultHeaders: Record<string, string> = {
    "x-title": "Opengeni",
    ...(settings.publicBaseUrl ? { "http-referer": settings.publicBaseUrl } : {}),
  };
  return {
    kind: input.kind,
    id: workspace
      ? WORKSPACE_OPENROUTER_PROVIDER_ID
      : organization
        ? ORGANIZATION_OPENROUTER_PROVIDER_ID
        : OPENROUTER_PROVIDER_ID,
    label: workspace ? "Your OpenRouter" : organization ? "Organization OpenRouter" : "OpenRouter",
    api: "chat",
    wireProfile: "openai",
    baseUrl: OPENROUTER_BASE_URL,
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    defaultHeaders,
    publicDefaultHeaderNames: Object.keys(defaultHeaders),
    models,
  };
}

function opperRegistryProvider(
  settings: Settings,
  input:
    | { kind: "opper-managed"; apiKey: string }
    | {
        kind: "opper-workspace" | "opper-organization";
        apiKey?: string;
        customModels?: readonly {
          upstreamModelId: string;
          label?: string | null;
          definition?: unknown;
        }[];
      },
): InternalRegistryProvider | null {
  const workspace = input.kind === "opper-workspace";
  const organization = input.kind === "opper-organization";
  const scoped = workspace || organization;
  const curated = organization ? [] : configuredOpperCatalogModels(settings);
  const upstreamIds = new Set(curated.map((model) => model.upstreamModelId));
  const productIds = new Set(
    parseModelProvidersJson(settings.modelProvidersJson)
      .filter(
        (provider) =>
          provider.id !== WORKSPACE_OPPER_PROVIDER_ID &&
          provider.id !== ORGANIZATION_OPPER_PROVIDER_ID,
      )
      .flatMap((provider) =>
        provider.models.flatMap((model) => [model.id, ...(model.aliases ?? [])]),
      ),
  );
  const models: RegistryProvider["models"] = curated.map((model) => {
    const id = workspace
      ? workspaceOpperProductId(model.upstreamModelId)
      : `${OPPER_MODEL_ID_PREFIX}${model.upstreamModelId}`;
    const aliases = workspace ? model.aliases.map(workspaceOpperProductId) : model.aliases;
    productIds.add(id);
    for (const alias of aliases) productIds.add(alias);
    return {
      id,
      upstreamModelId: model.upstreamModelId,
      aliases,
      label: model.label,
      ...(model.shortLabel ? { shortLabel: model.shortLabel } : {}),
      ...(model.logoUrl ? { logoUrl: model.logoUrl } : {}),
      ...(model.supersedes ? { supersedes: model.supersedes } : {}),
      capabilities: model.capabilities,
      ...(model.contextWindowTokens === undefined
        ? {}
        : { contextWindowTokens: model.contextWindowTokens }),
      ...(model.effectiveContextWindowTokens === undefined
        ? {}
        : { effectiveContextWindowTokens: model.effectiveContextWindowTokens }),
      ...(model.autoCompactTokenLimit === undefined
        ? {}
        : { autoCompactTokenLimit: model.autoCompactTokenLimit }),
      toolOutputTruncationTokens:
        model.toolOutputTruncationTokens ?? settings.modelToolOutputTruncationTokens,
      // Price authority is the reviewed code snapshot (or a code-defined
      // entry's own reviewed rate), never a database catalog document.
      ...(() => {
        const pricing = model.pricing ?? reviewedOpperModelPricing(model.upstreamModelId);
        return pricing === undefined ? {} : { pricing };
      })(),
    };
  });
  if (scoped) {
    // An organization custom id that names a configured deployment route
    // inherits that reviewed definition (capabilities and limits); the
    // workspace rail already lists those routes as curated products.
    const configuredByUpstream = new Map(
      configuredOpperCatalogModels(settings).map((model) => [model.upstreamModelId, model]),
    );
    for (const custom of input.customModels ?? []) {
      const productId = `${workspace ? WORKSPACE_OPPER_MODEL_ID_PREFIX : ORGANIZATION_OPPER_MODEL_ID_PREFIX}${custom.upstreamModelId}`;
      // Deployment membership wins over a workspace row with the same identity.
      if (upstreamIds.has(custom.upstreamModelId) || productIds.has(productId)) continue;
      upstreamIds.add(custom.upstreamModelId);
      productIds.add(productId);
      const reviewed = configuredByUpstream.get(custom.upstreamModelId);
      const definition = storedModelDefinition(custom.definition, productId);
      models.push({
        id: productId,
        upstreamModelId: custom.upstreamModelId,
        ...(definition ? { definition } : {}),
        aliases: [],
        label: custom.label?.trim() || reviewed?.label || custom.upstreamModelId,
        ...(reviewed?.shortLabel && !custom.label?.trim()
          ? { shortLabel: reviewed.shortLabel }
          : {}),
        capabilities:
          reviewed?.capabilities ?? opperCustomModelCapabilities(custom.upstreamModelId),
        ...(reviewed?.contextWindowTokens === undefined
          ? {}
          : { contextWindowTokens: reviewed.contextWindowTokens }),
        ...(reviewed?.effectiveContextWindowTokens === undefined
          ? {}
          : {
              effectiveContextWindowTokens: reviewed.effectiveContextWindowTokens,
            }),
        ...(reviewed?.autoCompactTokenLimit === undefined
          ? {}
          : { autoCompactTokenLimit: reviewed.autoCompactTokenLimit }),
        toolOutputTruncationTokens:
          reviewed?.toolOutputTruncationTokens ?? settings.modelToolOutputTruncationTokens,
      });
    }
  }
  if (models.length === 0) return null;
  return {
    kind: input.kind,
    id: workspace
      ? WORKSPACE_OPPER_PROVIDER_ID
      : organization
        ? ORGANIZATION_OPPER_PROVIDER_ID
        : OPPER_PROVIDER_ID,
    label: workspace ? "Your Opper" : organization ? "Organization Opper" : "Opper",
    api: "chat",
    wireProfile: "openai",
    baseUrl: OPPER_BASE_URL,
    // Opper streams only SSE keepalives while a route thinks with hidden
    // reasoning (Claude via Bedrock returns no reasoning deltas). A live
    // `max`-effort Opus 5.5 request sent keepalives and no model progress for
    // more than 10 minutes, so the deployment 10-minute progress bound would
    // abort and replay legitimate thinking. The byte-silence bound still
    // catches a dead connection.
    streamProgressTimeoutMs: OPPER_STREAM_PROGRESS_TIMEOUT_MS,
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    models,
  };
}

function configuredRegistryProviders(settings: Settings): InternalRegistryProvider[] {
  // Bedrock signing is only for the provider OPENGENI_BEDROCK_* configures.
  const providers = parseModelProvidersJson(settings.modelProvidersJson).map(
    ({ bedrock: _bedrock, ...provider }) => provider as InternalRegistryProvider,
  );
  const injected: InternalRegistryProvider[] = providers.filter(
    (provider) =>
      settings.claudeSubscriptionEnabled ||
      !(provider.api === "anthropic-messages" && provider.anthropic?.auth === "oauth"),
  );
  if (settings.vercelAiGatewayApiKey && configuredGatewayCatalogModels(settings).length > 0) {
    injected.push(
      gatewayRegistryProvider(settings, {
        kind: "vercel-gateway-managed",
        apiKey: settings.vercelAiGatewayApiKey,
      }),
    );
  }
  const openrouter = settings.openrouterApiKey
    ? openRouterRegistryProvider(settings, {
        kind: "openrouter-managed",
        apiKey: settings.openrouterApiKey,
      })
    : null;
  if (openrouter) injected.push(openrouter);
  const opper = settings.opperApiKey
    ? opperRegistryProvider(settings, {
        kind: "opper-managed",
        apiKey: settings.opperApiKey,
      })
    : null;
  if (opper) injected.push(opper);
  injected.push(...bedrockRegistryProviders(settings));
  return yieldToTenantOverlays(injected);
}

/**
 * A tenant overlay owns the ids in its provider namespace. Catalog validation
 * reserves only provider ids, so a valid catalog may still name such an id as
 * one of its own models or aliases; while the tenant's connection is present,
 * that catalog model or alias yields to it (for routing and pricing alike)
 * instead of colliding. Registries without an overlay are returned unchanged.
 */
function yieldToTenantOverlays(providers: InternalRegistryProvider[]): InternalRegistryProvider[] {
  const overlayIds = new Set(
    providers
      .filter((provider) => TENANT_OVERLAY_PROVIDER_KINDS.has(provider.kind))
      .flatMap((provider) => provider.models.map((model) => model.id)),
  );
  if (overlayIds.size === 0) return providers;
  return providers.map((provider) =>
    TENANT_OVERLAY_PROVIDER_KINDS.has(provider.kind)
      ? provider
      : {
          ...provider,
          models: provider.models
            .filter((model) => !overlayIds.has(model.id))
            .map((model) =>
              model.aliases?.some((alias) => overlayIds.has(alias))
                ? {
                    ...model,
                    aliases: model.aliases.filter((alias) => !overlayIds.has(alias)),
                  }
                : model,
            ),
        },
  );
}

const BEDROCK_GEO_LABELS: Record<string, string> = {
  eu: "EU",
  us: "US",
  "us-gov": "US GovCloud",
  apac: "APAC",
  au: "Australia",
  jp: "Japan",
  ca: "Canada",
};

/** Where a Bedrock route processes data, from AWS's documented profile scopes. */
function bedrockModelResidency(
  upstreamModelId: string,
  region: string,
): z.output<typeof ModelResidencyDeclaration> | undefined {
  const base = bedrockApplicationProfileBase(upstreamModelId) ?? upstreamModelId;
  const scope = bedrockRouteScope(base);
  const evidence = {
    source: "provider_documentation" as const,
    reference: "https://docs.aws.amazon.com/bedrock/latest/userguide/cross-region-inference.html",
    verifiedAt: "2026-11-22",
  };
  if (scope === "global")
    return {
      geography: "global",
      deploymentType: "bedrock_global_profile",
      regions: [],
      evidence,
    };
  // An application profile is identified by an ARN, so EU rules that read the
  // profile prefix cannot confirm it: it stays unknown unless it is global.
  if (base !== upstreamModelId) return undefined;
  if (scope === "geo") {
    const geo = bedrockProfileGeo(base);
    return {
      geography: geo === "eu" ? "eu" : geo === "us" || geo === "us-gov" ? "us" : "other",
      deploymentType: "bedrock_geo_profile",
      // The EU profile routes among AWS's EU regions only.
      regions: geo === "eu" ? [...EU_AWS_REGIONS] : [],
      evidence,
    };
  }
  if (scope === "regional")
    return {
      geography: region.startsWith("eu-") ? "eu" : region.startsWith("us-") ? "us" : "other",
      deploymentType: "bedrock_regional",
      regions: [region],
      evidence,
    };
  return undefined;
}

function scaledPricing(price: ModelPricing, factor: number): ModelPricing {
  const scale = (value: number | undefined) =>
    value === undefined ? undefined : Math.round(value * factor);
  return {
    ...price,
    inputMicrosPerMillionTokens: scale(price.inputMicrosPerMillionTokens)!,
    outputMicrosPerMillionTokens: scale(price.outputMicrosPerMillionTokens)!,
    ...(price.cachedInputMicrosPerMillionTokens === undefined
      ? {}
      : {
          cachedInputMicrosPerMillionTokens: scale(price.cachedInputMicrosPerMillionTokens),
        }),
    ...(price.cacheWriteMicrosPerMillionTokens === undefined
      ? {}
      : {
          cacheWriteMicrosPerMillionTokens: scale(price.cacheWriteMicrosPerMillionTokens),
        }),
  };
}

/**
 * Bedrock's price for a route: for Claude, Anthropic's list price at the
 * route's multiplier; for a Chat Completions model, its model card price at
 * the same multiplier.
 */
export function bedrockModelPricing(
  upstreamModelId: string,
  /** The deployment's live definitions: a `claude/<base>` price replaces the compiled one. */
  definitions: ModelDefinitionsMap = {},
): ModelPricingScheduleV1 | undefined {
  const chat = bedrockChatModelProfile(upstreamModelId);
  if (chat) {
    const micros = (usd: number) => Math.round(usd * 1_000_000);
    return {
      default: scaledPricing(
        {
          inputMicrosPerMillionTokens: micros(chat.price.input),
          cachedInputMicrosPerMillionTokens: micros(chat.price.cacheRead),
          cacheWriteMicrosPerMillionTokens: micros(chat.price.cacheWrite),
          outputMicrosPerMillionTokens: micros(chat.price.output),
          marginBps: 500,
        },
        bedrockPriceMultiplier(upstreamModelId) ?? 1,
      ),
    };
  }
  const base = bedrockClaudeBaseModelId(upstreamModelId);
  const factor = bedrockPriceMultiplier(upstreamModelId);
  const claudeKey = base === undefined ? undefined : `${CLAUDE_MODEL_DEFINITION_KEY_PREFIX}${base}`;
  const livePricing =
    claudeKey !== undefined && Object.hasOwn(definitions, claudeKey)
      ? definitions[claudeKey]?.pricing
      : undefined;
  const schedule = livePricing
    ? normalizeModelPricingSchedule(livePricing)
    : base === undefined
      ? undefined
      : reviewedModelListPricing[base];
  if (!schedule || factor === undefined) return undefined;
  return {
    ...schedule,
    default: scaledPricing(schedule.default, factor),
    ...(schedule.inputTokenTiers
      ? {
          inputTokenTiers: schedule.inputTokenTiers.map((tier) => ({
            ...tier,
            pricing: scaledPricing(tier.pricing, factor),
          })),
        }
      : {}),
  };
}

/**
 * The Amazon Bedrock providers (docs/amazon-bedrock.md), signed with the
 * deployment's AWS identity: native Claude Messages, and OpenAI Chat
 * Completions for the other reviewed models (`BEDROCK_CHAT_MODELS`). Their
 * models are the configured ids, the ids the account offers (discovery) and
 * a `bedrock/` default model, each priced and placed from its profile.
 * When OPENGENI_OPENAI_ALLOWED_MODELS names a `bedrock/` model, it bounds
 * what discovery adds: only discovered models it names are offered, and
 * discovery otherwise only supplies application profile names and bases.
 */
function bedrockRegistryProviders(settings: Settings): InternalRegistryProvider[] {
  const region = settings.bedrockRegion;
  if (!region) return [];
  const endpoint = (
    settings.bedrockEndpointUrl ?? `https://bedrock-runtime.${region}.amazonaws.com`
  ).replace(/\/+$/u, "");
  const names = new Map<string, string | undefined>();
  const configuredBases = new Map<string, string>();
  for (const entry of splitCsv(settings.bedrockModels ?? "")) {
    const [rawId, base] = entry.split("=", 2).map((part) => part.trim());
    const id = rawId!.startsWith(BEDROCK_MODEL_ID_PREFIX)
      ? rawId!.slice(BEDROCK_MODEL_ID_PREFIX.length)
      : rawId!;
    if (base) configuredBases.set(id, base);
    names.set(id, undefined);
  }
  setBedrockConfiguredApplicationProfiles(configuredBases);
  const allowed = splitCsv(settings.openaiAllowedModels);
  const allowedBedrock = new Set(
    [settings.openaiModel, ...allowed].filter((id) => id.startsWith(BEDROCK_MODEL_ID_PREFIX)),
  );
  const discoveryBounded = allowed.some((id) => id.startsWith(BEDROCK_MODEL_ID_PREFIX));
  for (const model of bedrockDiscoveredModels()) {
    if (
      discoveryBounded &&
      !names.has(model.upstreamModelId) &&
      !allowedBedrock.has(bedrockProductModelId(model.upstreamModelId))
    )
      continue;
    if (!names.get(model.upstreamModelId)) names.set(model.upstreamModelId, model.name);
  }
  // A default or allowed `bedrock/<profile id>` model works without listing it.
  for (const id of allowedBedrock) {
    const upstream = id.startsWith(BEDROCK_MODEL_ID_PREFIX)
      ? id.slice(BEDROCK_MODEL_ID_PREFIX.length)
      : "";
    if (upstream && !upstream.includes("/") && !names.has(upstream)) names.set(upstream, undefined);
  }
  const models: RegistryProvider["models"] = [];
  const chatModels: RegistryProvider["models"] = [];
  for (const [upstreamModelId, name] of names) {
    const chat = bedrockChatModelProfile(upstreamModelId);
    if (chat) {
      const geo = bedrockProfileGeo(upstreamModelId);
      const pricing = bedrockModelPricing(upstreamModelId);
      const residency = bedrockModelResidency(upstreamModelId, region);
      chatModels.push({
        ...bedrockChatModelDefinition(settings, chat),
        id: bedrockProductModelId(upstreamModelId),
        upstreamModelId,
        label: `${chat.label} (${geo ? (BEDROCK_GEO_LABELS[geo] ?? geo) : "Global"})`,
        ...(pricing ? { pricing } : {}),
        ...(residency ? { residency } : {}),
      });
      continue;
    }
    const base = bedrockClaudeBaseModelId(upstreamModelId);
    // Claude runs on the Messages route. An application profile is offered
    // once its base model is known, so it is priced and placed.
    if (base === undefined) continue;
    const scope = bedrockRouteScope(upstreamModelId);
    // `claude-opus-4-6` → "Claude Opus 4.6"; a trailing date is left out.
    const baseLabel = base
      ? base
          .replace(/-\d{8}$/u, "")
          .replace(/^claude-([a-z]+)-(\d+)(?:-(\d+))?$/u, (_, family: string, major, minor) =>
            [
              "Claude",
              family[0]!.toUpperCase() + family.slice(1),
              minor ? `${major}.${minor}` : major,
            ].join(" "),
          )
      : "Claude";
    const geo = bedrockProfileGeo(upstreamModelId);
    const label =
      scope === "application"
        ? name
          ? `${name} (${baseLabel})`
          : `${baseLabel} (application profile)`
        : scope === "global"
          ? `${baseLabel} (Global)`
          : scope === "geo"
            ? `${baseLabel} (${(geo && BEDROCK_GEO_LABELS[geo]) ?? geo})`
            : `${baseLabel} (${region})`;
    const pricing = bedrockModelPricing(upstreamModelId, configuredModelDefinitions(settings));
    const residency = bedrockModelResidency(upstreamModelId, region);
    models.push({
      ...nativeClaudeModelDefinition(settings, {
        id: bedrockProductModelId(upstreamModelId),
        upstreamModelId,
        label,
        // Anthropic's server-side web search is not available on Bedrock;
        // Opengeni's own web search tool still is.
        hostedWebSearch: false,
      }),
      ...(pricing ? { pricing } : {}),
      ...(residency ? { residency } : {}),
    });
  }
  const bedrock = {
    region,
    ...(settings.bedrockAttributionRoleArn
      ? { attributionRoleArn: settings.bedrockAttributionRoleArn }
      : {}),
  };
  const providers: InternalRegistryProvider[] = [];
  if (models.length)
    providers.push({
      id: BEDROCK_PROVIDER_ID,
      label: "Amazon Bedrock",
      kind: "api-key",
      api: "anthropic-messages",
      wireProfile: "openai",
      baseUrl: `${endpoint}/anthropic/v1`,
      anthropic: {
        auth: "api-key",
        cacheTtl: "5m",
        maxOutputTokens: 128000,
        streamIdleTimeoutMs: 600000,
      },
      bedrock,
      models,
    } as InternalRegistryProvider);
  // The other reviewed models: the same signing and identity, Chat Completions.
  if (chatModels.length)
    providers.push({
      id: BEDROCK_CHAT_PROVIDER_ID,
      label: "Amazon Bedrock",
      kind: "api-key",
      api: "chat",
      wireProfile: "openai",
      baseUrl: `${endpoint}/openai/v1`,
      bedrock,
      models: chatModels,
    } as InternalRegistryProvider);
  return providers;
}

/** A Bedrock Chat Completions model: limits, reasoning and caching from its model card. */
function bedrockChatModelDefinition(
  settings: Settings,
  profile: NonNullable<ReturnType<typeof bedrockChatModelProfile>>,
): Omit<RegistryProvider["models"][number], "id" | "upstreamModelId" | "label"> {
  const reasoning = profile.efforts.length > 0;
  return {
    contextWindowTokens: profile.contextWindowTokens,
    effectiveContextWindowTokens: profile.contextWindowTokens - profile.maxOutputTokens,
    autoCompactTokenLimit:
      profile.contextWindowTokens >= 1_000_000
        ? 800_000
        : Math.min(150_000, profile.contextWindowTokens - profile.maxOutputTokens - 18_000),
    reasoningEffort: reasoning,
    hostedWebSearch: false,
    toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
    capabilities: ModelCapabilitiesV1Schema.parse({
      reasoning: {
        upstream: reasoning ? "supported" : "unknown",
        runnable: reasoning,
        efforts: [...profile.efforts],
        defaultEffort: profile.defaultEffort,
        required: profile.reasoningRequired,
      },
      functionCalling: { upstream: "supported", runnable: true },
      structuredOutput: {
        upstream: profile.structuredOutput ? "supported" : "unknown",
        runnable: profile.structuredOutput,
      },
      hostedTools: {
        webSearch: { upstream: "unsupported", runnable: false },
        xSearch: { upstream: "unsupported", runnable: false },
        codeExecution: { upstream: "unsupported", runnable: false },
        imageGeneration: { upstream: "unsupported", runnable: false },
      },
      inputModalities: ["text"],
      inputFileMediaTypes: [],
      outputModalities: ["text"],
      transports: {
        sse: { upstream: "supported", runnable: true },
        responsesWebSocket: { upstream: "unsupported", runnable: false },
        realtimeAudio: { upstream: "unsupported", runnable: false },
      },
      // Opengeni marks the stable prefix with explicit cache breakpoints.
      promptCaching: {
        upstream: "supported",
        runnable: true,
        mode: "automatic",
      },
      latencyModes: [{ id: "standard", upstream: "supported", runnable: true }],
    }),
  };
}

/**
 * The registry fields of an own OpenAI-compatible endpoint's request options:
 * the `api-key` header in place of a bearer, and a public `api-version`
 * query parameter on every request. Nothing for an endpoint that set neither.
 */
function compatibleEndpointRequestOptions(options: {
  authHeader?: CompatibleModelAuthHeader | null | undefined;
  apiVersion?: string | null | undefined;
}): Pick<RegistryProvider, "compatibleAuthHeader" | "defaultQuery" | "publicDefaultQueryNames"> {
  const defaultQuery = compatibleModelDefaultQuery(options.apiVersion);
  return {
    ...(options.authHeader === "api_key_header" ? { compatibleAuthHeader: "api_key_header" } : {}),
    ...(defaultQuery ? { defaultQuery, publicDefaultQueryNames: ["api-version"] } : {}),
  };
}

/**
 * Customer-owned OpenAI, Azure OpenAI and OpenAI-compatible routes, each bound
 * to one immutable workspace connection identity.
 */
export function withDirectModelProviders(
  settings: Settings,
  connections: readonly {
    id: string;
    version: number;
    subjectId: string | null;
    kind: string;
    status: string;
    providerDomain: string;
    metadata: Record<string, unknown>;
    /** What the key's model costs (see `ConnectedModelListPrice`); null when unknown. */
    listPrice?: WorkspaceModelKeyListPrice | null | undefined;
    apiKey?: string;
  }[],
): Settings {
  const providers = parseModelProvidersJson(settings.modelProvidersJson).filter(
    (provider) => !isDirectModelProviderId(provider.id),
  );
  for (const connection of connections) {
    const spec = directModelConnectionSpec(connection);
    if (!spec) continue;
    if (spec.provider === "openai_compatible") {
      // A workspace's own OpenAI-compatible server (see
      // compatibleModelCapabilities). Its requests are DNS-pinned to public
      // addresses by the runtime, unless the deployment allows private
      // network targets.
      providers.push({
        kind: "direct-compatible-workspace",
        id: spec.providerId,
        label: spec.label ?? new URL(spec.baseUrl).hostname,
        api: spec.api ?? "chat",
        wireProfile: "openai",
        baseUrl: spec.baseUrl,
        ...compatibleEndpointRequestOptions(spec),
        ...(connection.apiKey ? { apiKey: connection.apiKey } : {}),
        models: [
          {
            id: spec.modelId,
            upstreamModelId: spec.model,
            label: spec.model,
            capabilities: compatibleModelCapabilities(settings, spec.reasoning, {
              baseUrl: spec.baseUrl,
              upstreamModelId: spec.model,
            }),
            toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
            ...connectedModelListPriceFields(
              workspaceModelKeyListPriceFields(connection.listPrice),
            ),
          },
        ],
      });
      continue;
    }
    providers.push({
      kind: spec.provider === "openai" ? "direct-openai-workspace" : "direct-azure-workspace",
      id: spec.providerId,
      label: spec.provider === "openai" ? "Your OpenAI" : "Your Azure OpenAI",
      api: "responses",
      wireProfile: spec.provider === "openai" ? "openai" : "azure-openai",
      baseUrl: spec.baseUrl,
      ...(connection.apiKey ? { apiKey: connection.apiKey } : {}),
      models: [
        {
          id: spec.modelId,
          upstreamModelId: spec.model,
          label: spec.model,
          capabilities: directOpenAIModelCapabilities(settings, {
            reasoningEffort: false,
            price: workspaceModelKeyListPriceFields(connection.listPrice),
            audioInput: directOpenAIAudioInput(spec.provider, spec.model),
          }),
          toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
          ...connectedModelListPriceFields(workspaceModelKeyListPriceFields(connection.listPrice)),
        },
      ],
    });
  }
  return { ...settings, modelProvidersJson: JSON.stringify(providers) };
}

/** Static catalog overlay; it contains no concrete workspace credential. */
export function withWorkspaceGatewayCatalogProvider(
  settings: Settings,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  const providers = parseModelProvidersJson(settings.modelProvidersJson);
  const withoutWorkspace = providers.filter(
    (provider) => provider.id !== WORKSPACE_GATEWAY_PROVIDER_ID,
  );
  const curatedCount = configuredGatewayCatalogModels(settings).length;
  if (curatedCount === 0 && customModels.length === 0) return settings;
  return {
    ...settings,
    modelProvidersJson: JSON.stringify([
      ...withoutWorkspace,
      gatewayRegistryProvider(settings, {
        kind: "vercel-gateway-workspace",
        customModels,
      }),
    ]),
  };
}

/** Runtime overlay after the worker resolves the workspace's encrypted key. */
export function withWorkspaceGatewayCredential(
  settings: Settings,
  apiKey: string,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  if (!apiKey.trim()) {
    throw new Error("workspace AI Gateway credential is empty");
  }
  const catalogSettings = withWorkspaceGatewayCatalogProvider(settings, customModels);
  const providers = parseModelProvidersJson(catalogSettings.modelProvidersJson).map((provider) =>
    provider.id === WORKSPACE_GATEWAY_PROVIDER_ID ? { ...provider, apiKey } : provider,
  );
  return { ...catalogSettings, modelProvidersJson: JSON.stringify(providers) };
}

/** Static OpenRouter catalog overlay; it contains no concrete workspace credential. */
export function withWorkspaceOpenRouterCatalogProvider(
  settings: Settings,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  const providers = parseModelProvidersJson(settings.modelProvidersJson);
  const withoutWorkspace = providers.filter(
    (provider) => provider.id !== WORKSPACE_OPENROUTER_PROVIDER_ID,
  );
  const provider = openRouterRegistryProvider(settings, {
    kind: "openrouter-workspace",
    customModels,
  });
  if (!provider) return settings;
  return {
    ...settings,
    modelProvidersJson: JSON.stringify([...withoutWorkspace, provider]),
  };
}

/** Runtime overlay after the worker resolves the workspace's encrypted OpenRouter key. */
export function withWorkspaceOpenRouterCredential(
  settings: Settings,
  apiKey: string,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  if (!apiKey.trim()) {
    throw new Error("workspace OpenRouter credential is empty");
  }
  const catalogSettings = withWorkspaceOpenRouterCatalogProvider(settings, customModels);
  const providers = parseModelProvidersJson(catalogSettings.modelProvidersJson).map((provider) =>
    provider.id === WORKSPACE_OPENROUTER_PROVIDER_ID ? { ...provider, apiKey } : provider,
  );
  return { ...catalogSettings, modelProvidersJson: JSON.stringify(providers) };
}

/** Static Opper catalog overlay; it contains no concrete workspace credential. */
export function withWorkspaceOpperCatalogProvider(
  settings: Settings,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  const providers = parseModelProvidersJson(settings.modelProvidersJson);
  const withoutWorkspace = providers.filter(
    (provider) => provider.id !== WORKSPACE_OPPER_PROVIDER_ID,
  );
  const provider = opperRegistryProvider(settings, {
    kind: "opper-workspace",
    customModels,
  });
  if (!provider) return settings;
  return {
    ...settings,
    modelProvidersJson: JSON.stringify([...withoutWorkspace, provider]),
  };
}

/** Runtime overlay after the worker resolves the workspace's encrypted Opper key. */
export function withWorkspaceOpperCredential(
  settings: Settings,
  apiKey: string,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  if (!apiKey.trim()) {
    throw new Error("workspace Opper credential is empty");
  }
  const catalogSettings = withWorkspaceOpperCatalogProvider(settings, customModels);
  const providers = parseModelProvidersJson(catalogSettings.modelProvidersJson).map((provider) =>
    provider.id === WORKSPACE_OPPER_PROVIDER_ID ? { ...provider, apiKey } : provider,
  );
  return { ...catalogSettings, modelProvidersJson: JSON.stringify(providers) };
}

/** Secret-free organization Opper catalog overlay. */
export function withOrganizationOpperCatalogProvider(
  settings: Settings,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  const providers = parseModelProvidersJson(settings.modelProvidersJson).filter(
    (provider) => provider.id !== ORGANIZATION_OPPER_PROVIDER_ID,
  );
  const provider = opperRegistryProvider(settings, {
    kind: "opper-organization",
    customModels,
  });
  return provider
    ? {
        ...settings,
        modelProvidersJson: JSON.stringify([...providers, provider]),
      }
    : settings;
}

export function withOrganizationOpperCredential(
  settings: Settings,
  apiKey: string,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  if (!apiKey.trim()) throw new Error("organization Opper credential is empty");
  const catalog = withOrganizationOpperCatalogProvider(settings, customModels);
  const providers = parseModelProvidersJson(catalog.modelProvidersJson).map((provider) =>
    provider.id === ORGANIZATION_OPPER_PROVIDER_ID ? { ...provider, apiKey } : provider,
  );
  return { ...catalog, modelProvidersJson: JSON.stringify(providers) };
}

/** The organization's own OpenAI or Azure OpenAI key (a direct, non-gateway route). */
export type OrganizationDirectModelProvider = "openai" | "azure_openai";

const ORGANIZATION_DIRECT_ROUTES = {
  openai: {
    kind: "direct-openai-organization",
    id: ORGANIZATION_OPENAI_PROVIDER_ID,
    prefix: ORGANIZATION_OPENAI_MODEL_ID_PREFIX,
    label: "Organization OpenAI",
    wireProfile: "openai",
  },
  azure_openai: {
    kind: "direct-azure-organization",
    id: ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
    prefix: ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX,
    label: "Organization Azure OpenAI",
    wireProfile: "azure-openai",
  },
} as const;

/** The organization direct route a product model id belongs to, if any. */
export function organizationDirectModelProviderOf(
  modelId: string | null | undefined,
): OrganizationDirectModelProvider | null {
  if (modelId?.startsWith(ORGANIZATION_OPENAI_MODEL_ID_PREFIX)) return "openai";
  if (modelId?.startsWith(ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX)) return "azure_openai";
  return null;
}

export function organizationDirectModelIdPrefix(provider: OrganizationDirectModelProvider): string {
  return ORGANIZATION_DIRECT_ROUTES[provider].prefix;
}

/**
 * One organization-owned OpenAI or Azure OpenAI route with its curated models.
 * A custom model's `upstreamModelId` is the exact OpenAI model or Azure
 * deployment name. Capabilities match the workspace direct routes (see
 * `directOpenAIModelCapabilities`): Responses with ordinary function tools,
 * image input and structured output only from a reviewed price basis, and no
 * hosted web search inferred for an arbitrary model or deployment name.
 */
function organizationDirectRegistryProvider(
  settings: Settings,
  provider: OrganizationDirectModelProvider,
  input: {
    endpoint?: string | null | undefined;
    models: readonly ({
      upstreamModelId: string;
      label?: string | null;
      kind?: OrganizationCustomModelKind;
      definition?: unknown;
    } & ConnectedModelListPrice)[];
    apiKey?: string;
    azureEntra?: AzureEntraProviderCredential;
    /**
     * The kind of model the route serves: chat models (the default) for
     * agents and chat completions, or `embedding` models for the embeddings
     * endpoint only.
     */
    purpose?: OrganizationCustomModelKind;
  },
): InternalRegistryProvider | null {
  const route = ORGANIZATION_DIRECT_ROUTES[provider];
  const baseUrl =
    provider === "openai"
      ? "https://api.openai.com/v1"
      : input.endpoint
        ? organizationAzureOpenAIBaseUrl(input.endpoint)
        : null;
  if (!baseUrl) return null;
  const seen = new Set<string>();
  const models: RegistryProvider["models"] = [];
  const purpose = input.purpose ?? "chat";
  for (const model of input.models) {
    if ((model.kind ?? "chat") !== purpose) continue;
    if (seen.has(model.upstreamModelId)) continue;
    seen.add(model.upstreamModelId);
    const definition = storedModelDefinition(
      model.definition,
      `${route.prefix}${model.upstreamModelId}`,
    );
    models.push({
      id: `${route.prefix}${model.upstreamModelId}`,
      upstreamModelId: model.upstreamModelId,
      ...(definition ? { definition } : {}),
      aliases: [],
      label: model.label?.trim() || model.upstreamModelId,
      capabilities: directOpenAIModelCapabilities(settings, {
        reasoningEffort: provider === "azure_openai",
        price: model,
        audioInput: directOpenAIAudioInput(provider, model.upstreamModelId),
      }),
      toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
      ...connectedModelListPriceFields(model),
    });
  }
  if (models.length === 0) return null;
  return {
    kind: route.kind,
    id: route.id,
    label: route.label,
    api: "responses",
    wireProfile: route.wireProfile,
    baseUrl,
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    ...(input.azureEntra && provider === "azure_openai" ? { azureEntra: input.azureEntra } : {}),
    models,
  };
}

/**
 * The official `https://<resource>.openai.azure.com/openai/v1` base for a
 * stored organization endpoint, or null for anything else. The API validates
 * the endpoint on write; this keeps a malformed persisted value from routing.
 */
function organizationAzureOpenAIBaseUrl(endpoint: string): string | null {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash ||
    !/^[a-z0-9-]+\.openai\.azure\.com$/i.test(url.hostname) ||
    !["", "/", "/openai/v1", "/openai/v1/"].includes(url.pathname)
  )
    return null;
  return `${url.origin}/openai/v1`;
}

function withOrganizationDirectProvider(
  settings: Settings,
  provider: OrganizationDirectModelProvider,
  overlay: InternalRegistryProvider | null,
): Settings {
  if (!overlay) return settings;
  const providers = parseModelProvidersJson(settings.modelProvidersJson).filter(
    (candidate) => candidate.id !== ORGANIZATION_DIRECT_ROUTES[provider].id,
  );
  return {
    ...settings,
    modelProvidersJson: JSON.stringify([...providers, overlay]),
  };
}

/** What an organization custom model serves: chat (agents, chat completions) or embeddings. */
export type OrganizationCustomModelKind = "chat" | "embedding";

/**
 * Runtime overlay for the embeddings endpoint: the organization OpenAI or
 * Azure OpenAI route with only its embedding models, signed in with the
 * organization's key or Azure's Microsoft Entra ID sign-in. Pricing and
 * funding come from the same configured-model fields as its chat models. A
 * route without a usable credential keeps none and fails closed at the call.
 */
export function withOrganizationDirectEmbeddingProvider(
  settings: Settings,
  provider: OrganizationDirectModelProvider,
  input: {
    endpoint?: string | null | undefined;
    models: readonly ({
      upstreamModelId: string;
      label?: string | null;
      kind?: OrganizationCustomModelKind;
      definition?: unknown;
    } & ConnectedModelListPrice)[];
    apiKey?: string;
    azureEntra?: AzureEntraProviderCredential;
  },
): Settings {
  const azureEntra =
    input.azureEntra && provider === "azure_openai"
      ? AzureEntraProviderCredential.parse(input.azureEntra)
      : undefined;
  return withOrganizationDirectProvider(
    settings,
    provider,
    organizationDirectRegistryProvider(settings, provider, {
      endpoint: input.endpoint,
      models: input.models,
      purpose: "embedding",
      ...(input.apiKey?.trim() ? { apiKey: input.apiKey } : {}),
      ...(azureEntra &&
      (azureEntra.source === "client_secret" || azureOpenAIDeploymentIdentityAvailable(settings))
        ? { azureEntra }
        : {}),
    }),
  );
}

/** Secret-free organization OpenAI or Azure OpenAI catalog overlay (models, and Azure's endpoint). */
export function withOrganizationDirectCatalogProvider(
  settings: Settings,
  provider: OrganizationDirectModelProvider,
  input: {
    endpoint?: string | null | undefined;
    models: readonly { upstreamModelId: string; label?: string | null; definition?: unknown }[];
  },
): Settings {
  return withOrganizationDirectProvider(
    settings,
    provider,
    organizationDirectRegistryProvider(settings, provider, input),
  );
}

/** Runtime overlay after the worker resolves the organization's encrypted key. */
export function withOrganizationDirectCredential(
  settings: Settings,
  provider: OrganizationDirectModelProvider,
  apiKey: string,
  input: {
    endpoint?: string | null | undefined;
    models: readonly { upstreamModelId: string; label?: string | null; definition?: unknown }[];
  },
): Settings {
  if (!apiKey.trim()) throw new Error(`organization ${provider} credential is empty`);
  return withOrganizationDirectProvider(
    settings,
    provider,
    organizationDirectRegistryProvider(settings, provider, {
      ...input,
      apiKey,
    }),
  );
}

/** Secret-free organization Azure OpenAI catalog overlay (endpoint + deployments). */
export function withOrganizationAzureOpenAICatalogProvider(
  settings: Settings,
  input: {
    endpoint: string | null | undefined;
    models: readonly { upstreamModelId: string; label?: string | null; definition?: unknown }[];
  },
): Settings {
  return withOrganizationDirectCatalogProvider(settings, "azure_openai", input);
}

/** Runtime overlay after the worker resolves the organization's encrypted Azure key. */
export function withOrganizationAzureOpenAICredential(
  settings: Settings,
  apiKey: string,
  input: {
    endpoint: string | null | undefined;
    models: readonly { upstreamModelId: string; label?: string | null; definition?: unknown }[];
  },
): Settings {
  return withOrganizationDirectCredential(settings, "azure_openai", apiKey, input);
}

/**
 * Runtime overlay for an organization Azure OpenAI connection that signs in
 * with Microsoft Entra ID. Deployment identity is installed only when the
 * operator enabled it and configured the identity; otherwise the route keeps
 * no credential and fails closed like a revoked connection.
 */
export function withOrganizationAzureOpenAIEntraCredential(
  settings: Settings,
  azureEntra: AzureEntraProviderCredential,
  input: {
    endpoint: string | null | undefined;
    models: readonly { upstreamModelId: string; label?: string | null; definition?: unknown }[];
  },
): Settings {
  const credential = AzureEntraProviderCredential.parse(azureEntra);
  return withOrganizationDirectProvider(
    settings,
    "azure_openai",
    organizationDirectRegistryProvider(settings, "azure_openai", {
      ...input,
      ...(credential.source === "client_secret" || azureOpenAIDeploymentIdentityAvailable(settings)
        ? { azureEntra: credential }
        : {}),
    }),
  );
}

const ORGANIZATION_COMPATIBLE_ID =
  /^organization-compatible-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/;

/** The registry provider id of one organization OpenAI-compatible endpoint. */
export function organizationCompatibleProviderId(connectionId: string): string {
  return `${ORGANIZATION_COMPATIBLE_PROVIDER_ID_PREFIX}${connectionId}`;
}

/** The product model id of a model served by one organization OpenAI-compatible endpoint. */
export function organizationCompatibleModelId(
  connectionId: string,
  upstreamModelId: string,
): string {
  return `${organizationCompatibleProviderId(connectionId)}/${upstreamModelId}`;
}

/**
 * The endpoint connection a product model id or provider id names, when it
 * belongs to an organization OpenAI-compatible endpoint.
 */
export function organizationCompatibleConnectionIdOf(id: string | null | undefined): string | null {
  return (id && ORGANIZATION_COMPATIBLE_ID.exec(id)?.[1]) || null;
}

/** One organization OpenAI-compatible endpoint, as the catalog and runtime overlay it. */
export type OrganizationCompatibleEndpointOverlay = {
  id: string;
  baseUrl: string;
  api: "chat" | "responses";
  label?: string | null;
  models: readonly ({
    upstreamModelId: string;
    label?: string | null;
    reasoning?: CompatibleModelReasoning | null;
  } & ConnectedModelListPrice)[];
  /** How requests carry the key; omitted means a bearer. */
  authHeader?: CompatibleModelAuthHeader | null;
  /** The `api-version` query parameter every request carries. */
  apiVersion?: string | null;
  /** Present only at execution, after the worker decrypts the endpoint's key. */
  apiKey?: string;
};

/**
 * The organization's own OpenAI-compatible endpoints a workspace can use,
 * replacing any earlier overlay of them, with the capabilities of
 * {@link compatibleModelCapabilities}; the runtime DNS-pins their requests to
 * public addresses. An endpoint without models adds nothing.
 */
export function withOrganizationCompatibleProviders(
  settings: Settings,
  endpoints: readonly OrganizationCompatibleEndpointOverlay[],
): Settings {
  const existing = parseModelProvidersJson(settings.modelProvidersJson);
  const providers = existing.filter(
    (provider) => !provider.id.startsWith(ORGANIZATION_COMPATIBLE_PROVIDER_ID_PREFIX),
  );
  if (providers.length === existing.length && endpoints.length === 0) return settings;
  for (const endpoint of endpoints) {
    const seen = new Set<string>();
    const models: RegistryProvider["models"] = [];
    for (const model of endpoint.models) {
      if (seen.has(model.upstreamModelId)) continue;
      seen.add(model.upstreamModelId);
      models.push({
        id: organizationCompatibleModelId(endpoint.id, model.upstreamModelId),
        upstreamModelId: model.upstreamModelId,
        aliases: [],
        label: model.label?.trim() || model.upstreamModelId,
        capabilities: compatibleModelCapabilities(settings, model.reasoning, {
          baseUrl: endpoint.baseUrl,
          upstreamModelId: model.upstreamModelId,
        }),
        toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
        ...connectedModelListPriceFields(model),
      });
    }
    if (models.length === 0) continue;
    let hostname: string;
    try {
      hostname = new URL(endpoint.baseUrl).hostname;
    } catch {
      continue;
    }
    providers.push({
      kind: "direct-compatible-organization",
      id: organizationCompatibleProviderId(endpoint.id),
      label: endpoint.label?.trim() || hostname,
      api: endpoint.api,
      wireProfile: "openai",
      baseUrl: endpoint.baseUrl,
      ...compatibleEndpointRequestOptions(endpoint),
      ...(endpoint.apiKey ? { apiKey: endpoint.apiKey } : {}),
      models,
    });
  }
  return { ...settings, modelProvidersJson: JSON.stringify(providers) };
}

/** The deployment's own Microsoft Entra identity, from the standard Azure SDK variables. */
export function deploymentAzureEntraCredential(
  settings: Pick<
    Settings,
    | "azureTenantId"
    | "azureClientId"
    | "azureFederatedTokenFile"
    | "azureClientSecret"
    | "azureAuthorityHost"
  >,
): {
  tenantId: string;
  clientId: string;
  federatedTokenFile?: string;
  clientSecret?: string;
  authorityHost?: string;
} | null {
  if (
    !settings.azureTenantId ||
    !settings.azureClientId ||
    !(settings.azureFederatedTokenFile || settings.azureClientSecret)
  )
    return null;
  return {
    tenantId: settings.azureTenantId,
    clientId: settings.azureClientId,
    ...(settings.azureFederatedTokenFile
      ? { federatedTokenFile: settings.azureFederatedTokenFile }
      : { clientSecret: settings.azureClientSecret! }),
    ...(settings.azureAuthorityHost ? { authorityHost: settings.azureAuthorityHost } : {}),
  };
}

/** The identity organization Azure OpenAI connections sign in as when they use the deployment's. */
export type DeploymentAzureOpenAIIdentity =
  | NonNullable<ReturnType<typeof deploymentAzureEntraCredential>>
  | { source: "managed_identity"; clientId?: string };

type DeploymentAzureOpenAIIdentitySettings = Pick<
  Settings,
  | "azureOpenaiDeploymentIdentityEnabled"
  | "azureOpenaiDeploymentIdentityAuth"
  | "azureTenantId"
  | "azureClientId"
  | "azureFederatedTokenFile"
  | "azureClientSecret"
  | "azureAuthorityHost"
>;

/**
 * The identity organizations connected with `entra_deployment_identity`
 * sign in as, or null while the operator doesn't offer one (turned off, or
 * the chosen identity isn't configured). It is the host's managed identity
 * when the operator chose `managed_identity`, otherwise the deployment's
 * Microsoft Entra app; never one in place of the other.
 */
export function deploymentAzureOpenAIIdentityCredential(
  settings: DeploymentAzureOpenAIIdentitySettings,
): DeploymentAzureOpenAIIdentity | null {
  if (settings.azureOpenaiDeploymentIdentityEnabled !== true) return null;
  if (settings.azureOpenaiDeploymentIdentityAuth === "managed_identity")
    return {
      source: "managed_identity",
      ...(settings.azureClientId ? { clientId: settings.azureClientId } : {}),
    };
  return deploymentAzureEntraCredential(settings);
}

/**
 * Whether the deployment's own identity may serve this organization Azure
 * OpenAI endpoint: true unless the operator listed the resources it may
 * serve and this endpoint's resource is not one of them. An endpoint that
 * names no Azure OpenAI resource is refused while a list is set.
 */
export function deploymentAzureOpenAIIdentityAllowsEndpoint(
  settings: Pick<Settings, "azureOpenaiDeploymentIdentityAllowedResources">,
  endpoint: string | null | undefined,
): boolean {
  const allowed = settings.azureOpenaiDeploymentIdentityAllowedResources;
  if (!allowed) return true;
  let host: string;
  try {
    host = new URL(endpoint ?? "").hostname.toLowerCase();
  } catch {
    return false;
  }
  const resource = /^([a-z0-9][a-z0-9-]*)\.openai\.azure\.com$/u.exec(host)?.[1];
  return resource !== undefined && allowed.includes(resource);
}

/**
 * Whether organizations may connect Azure OpenAI as this deployment's own
 * identity: the operator turned it on and the identity is configured.
 */
export function azureOpenAIDeploymentIdentityAvailable(
  settings: DeploymentAzureOpenAIIdentitySettings,
): boolean {
  return deploymentAzureOpenAIIdentityCredential(settings) !== null;
}

/** Secret-free organization Vercel AI Gateway catalog overlay. */
export function withOrganizationGatewayCatalogProvider(
  settings: Settings,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  if (customModels.length === 0) return settings;
  const providers = parseModelProvidersJson(settings.modelProvidersJson).filter(
    (provider) => provider.id !== ORGANIZATION_GATEWAY_PROVIDER_ID,
  );
  const provider = gatewayRegistryProvider(settings, {
    kind: "vercel-gateway-organization",
    customModels,
  });
  return {
    ...settings,
    modelProvidersJson: JSON.stringify([...providers, provider]),
  };
}

export function withOrganizationGatewayCredential(
  settings: Settings,
  apiKey: string,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  if (!apiKey.trim()) throw new Error("organization AI Gateway credential is empty");
  const catalog = withOrganizationGatewayCatalogProvider(settings, customModels);
  const providers = parseModelProvidersJson(catalog.modelProvidersJson).map((provider) =>
    provider.id === ORGANIZATION_GATEWAY_PROVIDER_ID ? { ...provider, apiKey } : provider,
  );
  return { ...catalog, modelProvidersJson: JSON.stringify(providers) };
}

/** Secret-free organization OpenRouter catalog overlay. */
export function withOrganizationOpenRouterCatalogProvider(
  settings: Settings,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  const providers = parseModelProvidersJson(settings.modelProvidersJson).filter(
    (provider) => provider.id !== ORGANIZATION_OPENROUTER_PROVIDER_ID,
  );
  const provider = openRouterRegistryProvider(settings, {
    kind: "openrouter-organization",
    customModels,
  });
  return provider
    ? {
        ...settings,
        modelProvidersJson: JSON.stringify([...providers, provider]),
      }
    : settings;
}

export function withOrganizationOpenRouterCredential(
  settings: Settings,
  apiKey: string,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  if (!apiKey.trim()) throw new Error("organization OpenRouter credential is empty");
  const catalog = withOrganizationOpenRouterCatalogProvider(settings, customModels);
  const providers = parseModelProvidersJson(catalog.modelProvidersJson).map((provider) =>
    provider.id === ORGANIZATION_OPENROUTER_PROVIDER_ID ? { ...provider, apiKey } : provider,
  );
  return { ...catalog, modelProvidersJson: JSON.stringify(providers) };
}

/** OpenAI GPT-5.6 Fast mode is 2× Standard list rates (service_tier fast/priority). */
const GPT56_FAST_BILLING_MULTIPLIER_BPS = 20_000;
/**
 * OpenAI Ultrafast is 6× Standard list rates (service_tier ultrafast). Codex
 * subscriptions count it against included limits at 8×; those limits are
 * observed from the provider's own usage readings, not priced here.
 */
const ULTRAFAST_BILLING_MULTIPLIER_BPS = 60_000;
/**
 * OpenAI's GPT-6.2 launch rate: Ultrafast is 3× Standard through 2027-02-28
 * (Pacific time) and 6× from 2027-03-01
 * (https://developers.openai.com/api/docs/pricing). The multiplier is part of
 * the reviewed definition, so it moves to ULTRAFAST_BILLING_MULTIPLIER_BPS in a
 * release before that date, not at runtime.
 */
const GPT62_LAUNCH_ULTRAFAST_BILLING_MULTIPLIER_BPS = 30_000;
/** Upstream slugs OpenAI serves at the Ultrafast tier, with their price multiplier. */
const ULTRAFAST_UPSTREAM_SLUGS: ReadonlyMap<string, number> = new Map([
  ["gpt-6-astra", ULTRAFAST_BILLING_MULTIPLIER_BPS],
  ["gpt-6.1-sol", ULTRAFAST_BILLING_MULTIPLIER_BPS],
  ["gpt-6.2-astra", GPT62_LAUNCH_ULTRAFAST_BILLING_MULTIPLIER_BPS],
  ["gpt-6.2-sol", GPT62_LAUNCH_ULTRAFAST_BILLING_MULTIPLIER_BPS],
]);

/**
 * Ultrafast for a model id (`gpt-6.2-astra` or `codex/gpt-6.2-astra`), when OpenAI
 * serves its slug at that tier. Codex accounts must still advertise the tier:
 * placement serves an Ultrafast turn only from an account whose live model
 * list includes it for that model.
 */
function ultrafastLatencyModeForModel(modelId: string):
  | {
      id: "ultrafast";
      upstream: "supported";
      runnable: true;
      billingMultiplierBps: number;
    }
  | undefined {
  const slug = modelId.startsWith(CODEX_MODEL_ID_PREFIX)
    ? modelId.slice(CODEX_MODEL_ID_PREFIX.length)
    : modelId;
  const billingMultiplierBps = ULTRAFAST_UPSTREAM_SLUGS.get(slug);
  return billingMultiplierBps !== undefined
    ? {
        id: "ultrafast",
        upstream: "supported",
        runnable: true,
        billingMultiplierBps,
      }
    : undefined;
}

/**
 * Product display label for catalog/picker UI.
 * Same string for OpenAI and Codex copies of a slug (`gpt-5.6-luna` and
 * `codex/gpt-5.6-luna` → `GPT-5.6 Luna`). Curated Grok slugs receive the same
 * product casing; other ids pass through unchanged.
 */
export function productLabelForModelId(modelId: string): string {
  const slug = modelId.startsWith(CODEX_MODEL_ID_PREFIX)
    ? modelId.slice(CODEX_MODEL_ID_PREFIX.length)
    : modelId;
  const grokMatch = /^grok-(\d+(?:\.\d+)?)$/i.exec(slug);
  if (grokMatch) {
    return `Grok ${grokMatch[1]}`;
  }
  const match = /^(gpt-\d+(?:\.\d+)?)(?:-(.+))?$/i.exec(slug);
  if (!match) {
    return slug;
  }
  const family = match[1]!.replace(/^gpt/i, "GPT");
  const rest = match[2];
  if (!rest) {
    return family;
  }
  const suffix = rest
    .split("-")
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
  return suffix.length > 0 ? `${family} ${suffix}` : family;
}

/**
 * Compact product labels without the model family ("6 Luna").
 *
 * @deprecated The catalog no longer derives short labels: a chip showing only
 * "6 Luna" doesn't say which model it is, so model chips fall back to the
 * full `label`. Kept for existing importers of the published package.
 */
export function productShortLabelForModelId(modelId: string): string | null {
  const slug = modelId.startsWith(CODEX_MODEL_ID_PREFIX)
    ? modelId.slice(CODEX_MODEL_ID_PREFIX.length)
    : modelId;
  switch (slug) {
    case "grok-4.7":
      return "4.7";
    case "gpt-5.6-sol":
      return "5.6 Sol";
    case "gpt-5.6-terra":
      return "5.6 Terra";
    case "gpt-5.6-luna":
      return "5.6 Luna";
    case "gpt-6-astra":
      return "6 Astra";
    case "gpt-6-sol":
      return "6 Sol";
    case "gpt-6-luna":
      return "6 Luna";
    case "gpt-6.1-sol":
      return "6.1 Sol";
    case "gpt-6.1-terra":
      return "6.1 Terra";
    case "gpt-6.2-astra":
      return "6.2 Astra";
    case "gpt-6.3-astra":
      return "6.3 Astra";
    case "gpt-6.2-sol":
      return "6.2 Sol";
    default:
      return null;
  }
}

const BUILTIN_GPT56_MODEL_IDS = ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"] as const;
const GPT63_ASTRA_SLUG = "gpt-6.3-astra";
const GPT63_ASTRA_PREDECESSOR = "gpt-6.2-astra";

/** Fixed reasoning only; the Codex delegation and Persistent options are not wired here. */
function gpt63AstraReasoning(
  reasoning: ModelCapabilitiesV1["reasoning"],
): ModelCapabilitiesV1["reasoning"] {
  if (!reasoning.runnable) return reasoning;
  const efforts = reasoning.efforts.filter((effort) => effort !== "none" && effort !== "minimal");
  return {
    ...reasoning,
    efforts: efforts.length ? efforts : ["low"],
    defaultEffort:
      reasoning.defaultEffort && efforts.some((effort) => effort === reasoning.defaultEffort)
        ? reasoning.defaultEffort
        : (efforts[0] ?? "low"),
  };
}

function isBuiltinGpt56ModelId(modelId: string): boolean {
  return (BUILTIN_GPT56_MODEL_IDS as readonly string[]).includes(modelId);
}

// Only these direct OpenAI Astra models have a reviewed 272K standard tier.
// An operator's billing table is not a declaration of a model's input limits.
function usesAstraContextCap(settings: Settings, modelId: string): boolean {
  return (
    (modelId === GPT63_ASTRA_SLUG ||
      modelId === GPT63_ASTRA_PREDECESSOR ||
      modelId === "gpt-6-astra") &&
    isBuiltinDirectOpenAi(settings) &&
    settings.contextWindowTokens > CODEX_MODEL_CONTEXT_WINDOW_TOKENS
  );
}

function builtinContextLimitsForModel(
  settings: Settings,
  modelId: string,
): Pick<
  ConfiguredModel,
  "contextWindowTokens" | "effectiveContextWindowTokens" | "autoCompactTokenLimit"
> {
  const limits = uncappedBuiltinContextLimits(settings, modelId);
  if (!usesAstraContextCap(settings, modelId)) return limits;
  const effectiveContextWindowTokens = Math.min(
    limits.effectiveContextWindowTokens ?? contextInputBudgetTokens(settings),
    CODEX_MODEL_EFFECTIVE_CONTEXT_WINDOW_TOKENS,
  );
  // Do not turn an exhausted operator budget into a positive input allowance.
  if (effectiveContextWindowTokens === 0) return limits;
  return {
    contextWindowTokens: CODEX_MODEL_CONTEXT_WINDOW_TOKENS,
    effectiveContextWindowTokens,
    autoCompactTokenLimit: Math.min(
      effectiveContextWindowTokens,
      CODEX_MODEL_AUTO_COMPACT_TOKEN_LIMIT,
      settings.contextAutoCompactThresholdTokens ??
        Math.floor(CODEX_MODEL_CONTEXT_WINDOW_TOKENS * settings.contextCompactionThresholdRatio),
    ),
  };
}

function uncappedBuiltinContextLimits(
  settings: Settings,
  modelId: string,
): Pick<
  ConfiguredModel,
  "contextWindowTokens" | "effectiveContextWindowTokens" | "autoCompactTokenLimit"
> {
  if (isBuiltinGpt56ModelId(modelId)) {
    return {
      contextWindowTokens: CODEX_MODEL_CONTEXT_WINDOW_TOKENS,
      effectiveContextWindowTokens: CODEX_MODEL_EFFECTIVE_CONTEXT_WINDOW_TOKENS,
      autoCompactTokenLimit: CODEX_MODEL_AUTO_COMPACT_TOKEN_LIMIT,
    };
  }
  if (modelId === GPT63_ASTRA_SLUG && isBuiltinDirectOpenAi(settings)) {
    const contextWindowTokens = Math.min(settings.contextWindowTokens, 1_050_000);
    // Model docs: 922K input plus 128K output. Do not raise a lower operator limit.
    return {
      contextWindowTokens,
      effectiveContextWindowTokens: Math.min(
        settings.contextEffectiveWindowTokens ?? Infinity,
        contextWindowTokens,
        922_000,
      ),
    };
  }
  return { contextWindowTokens: settings.contextWindowTokens };
}

/** Whether the built-in provider is the public OpenAI API, not Azure or a proxy. */
function isBuiltinDirectOpenAi(
  settings: Pick<Settings, "openaiProvider" | "openaiBaseUrl">,
): boolean {
  return settings.openaiProvider === "openai" && isDirectOpenAiApiBaseUrl(settings.openaiBaseUrl);
}

function builtinLatencyModesForModel(
  modelId: string,
  options: { ultrafast: boolean } = { ultrafast: true },
): Array<{
  id: z.infer<typeof ModelLatencyModeV1>;
  upstream: "supported" | "unsupported" | "unknown";
  runnable: boolean;
  billingMultiplierBps?: number;
}> {
  if (
    isBuiltinGpt56ModelId(modelId) ||
    /^gpt-6(?:\.\d+)?-/u.test(modelId) ||
    modelId.startsWith("codex/gpt-5.6-") ||
    /^codex\/gpt-6(?:\.\d+)?-/u.test(modelId)
  ) {
    const ultrafast = options.ultrafast ? ultrafastLatencyModeForModel(modelId) : undefined;
    return [
      { id: "standard", upstream: "supported", runnable: true },
      {
        id: "fast",
        upstream: "supported",
        runnable: true,
        billingMultiplierBps: GPT56_FAST_BILLING_MULTIPLIER_BPS,
      },
      ...(ultrafast ? [ultrafast] : []),
    ];
  }
  return [{ id: "standard", upstream: "unknown", runnable: true }];
}

function isReviewedGptVisionModel(slug: string): boolean {
  return slug.startsWith("gpt-5.6-") || /^gpt-6(?:\.\d+)?-/u.test(slug);
}

/** Repair missing reviewed capabilities in live/stored Codex definitions.
 * GPT-6 models accept image input and JSON-schema output (`text.format`, as the
 * Codex CLI's `--output-schema` sends it; verified live). GPT-6.3 Astra also
 * takes audio in messages and tool results. Explicit latency and
 * structured-output restrictions and every unrelated catalog field remain
 * authoritative.
 */
function reviewedCodexCatalogCapabilities(
  slug: string,
  capabilities: ModelCapabilitiesV1,
): ModelCapabilitiesV1 {
  if (!/^gpt-6(?:\.\d+)?-/u.test(slug)) return capabilities;
  const builtin = builtinLatencyModesForModel(`${CODEX_MODEL_ID_PREFIX}${slug}`);
  const added = builtin.filter(
    (mode) =>
      (mode.id === "fast" || mode.id === "ultrafast") &&
      !capabilities.latencyModes.some((existing) => existing.id === mode.id),
  );
  return normalizeCapabilities({
    ...capabilities,
    ...(slug === GPT63_ASTRA_SLUG
      ? { reasoning: gpt63AstraReasoning(capabilities.reasoning) }
      : {}),
    inputModalities: [
      ...new Set([
        ...capabilities.inputModalities,
        "image" as const,
        ...(slug === GPT63_ASTRA_SLUG ? (["audio"] as const) : []),
      ]),
    ],
    structuredOutput:
      capabilities.structuredOutput.upstream === "unknown"
        ? { upstream: "supported", runnable: true }
        : capabilities.structuredOutput,
    latencyModes: [...capabilities.latencyModes, ...added].filter(
      (mode) => slug !== GPT63_ASTRA_SLUG || mode.id !== "ultrafast" || !mode.runnable,
    ),
  });
}

function builtinPromptCachingForModel(
  modelId: string,
): NonNullable<ModelCapabilitiesV1["promptCaching"]> | undefined {
  const slug = modelId.startsWith(CODEX_MODEL_ID_PREFIX)
    ? modelId.slice(CODEX_MODEL_ID_PREFIX.length)
    : modelId;
  return slug.startsWith("gpt-5.6-") || isBuiltinGpt6CapabilitySlug(slug)
    ? { upstream: "supported", runnable: true, mode: "implicit" }
    : undefined;
}

/**
 * GPT-6, GPT-6.2 and 6.3 Astra slugs that get the built-in prompt-caching and hosted image
 * declarations. GPT-6.1 is deliberately absent: its built-in definitions never
 * carried them, and adding them would change their accepted definitions.
 */
function isBuiltinGpt6CapabilitySlug(slug: string): boolean {
  return slug.startsWith("gpt-6-") || slug.startsWith("gpt-6.2-") || slug === GPT63_ASTRA_SLUG;
}

/** Reviewed direct-OpenAI text models that accept the hosted image tool. */
function builtinHostedImageGenerationForModel(settings: Settings, modelId: string): boolean {
  return (
    settings.openaiProvider === "openai" &&
    isDirectOpenAiApiBaseUrl(settings.openaiBaseUrl) &&
    (isBuiltinGpt56ModelId(modelId) || isBuiltinGpt6CapabilitySlug(modelId))
  );
}

/** Undefined and the exact public OpenAI v1 endpoint are the same direct route. */
export function isDirectOpenAiApiBaseUrl(baseUrl: string | undefined): boolean {
  if (baseUrl === undefined) return true;
  try {
    const parsed = new URL(baseUrl);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname === "api.openai.com" &&
      parsed.port === "" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.search === "" &&
      parsed.hash === "" &&
      parsed.pathname.replace(/\/+$/, "") === "/v1"
    );
  } catch {
    return false;
  }
}

/**
 * Map Opengeni latency mode to the provider `service_tier` wire value.
 * Azure, Codex ChatGPT, and xAI accept `priority`; OpenAI API accepts `fast`.
 * Ultrafast is `ultrafast` wherever a model declares it (OpenAI API and Codex).
 * Standard omits the field.
 */
export function serviceTierForLatencyMode(
  providerId: string,
  latencyMode: LatencyMode,
): "fast" | "priority" | "ultrafast" | undefined {
  if (latencyMode === "standard") {
    return undefined;
  }
  if (latencyMode === "ultrafast") {
    return "ultrafast";
  }
  if (
    providerId === "azure" ||
    providerId === CODEX_PROVIDER_ID ||
    providerId === XAI_SUBSCRIPTION_PROVIDER_ID
  ) {
    return "priority";
  }
  return "fast";
}

/** True when the response tier fulfills a non-standard Fast/priority request. */
export function responseSatisfiesLatencyMode(
  requested: LatencyMode,
  responseServiceTier: string | null | undefined,
): boolean {
  if (requested === "standard") {
    return true;
  }
  if (requested === "ultrafast") {
    return responseServiceTier === "ultrafast";
  }
  return responseServiceTier === "priority" || responseServiceTier === "fast";
}

export function runnableLatencyModesForModel(settings: Settings, modelId: string): LatencyMode[] {
  const resolved = resolveModelProvider(
    settingsForTurnExecutionPolicy(settings, modelId),
    canonicalizeConfiguredModelId(settings, modelId),
  );
  if (!resolved) {
    return ["standard"];
  }
  return resolved.model.capabilities.latencyModes
    .filter((mode) => mode.runnable)
    .map((mode) => LatencyMode.parse(mode.id));
}

function assertLatencyModeRunnable(
  settings: Settings,
  modelId: string,
  latencyMode: LatencyMode,
): void {
  const runnable = runnableLatencyModesForModel(settings, modelId);
  if (!runnable.includes(latencyMode)) {
    throw new UnsupportedLatencyModeError(modelId, latencyMode, runnable);
  }
}

export class UnsupportedLatencyModeError extends Error {
  readonly code = "UNSUPPORTED_LATENCY_MODE";

  constructor(
    readonly modelId: string,
    readonly latencyMode: LatencyMode,
    readonly allowedLatencyModes: readonly LatencyMode[],
  ) {
    super(
      `latency mode ${latencyMode} is not runnable for model ${modelId} (allowed: ${allowedLatencyModes.join(", ")})`,
    );
    this.name = "UnsupportedLatencyModeError";
  }
}

function registryCredentialSource(provider: InternalRegistryProvider): CredentialSourceV1 {
  switch (provider.kind) {
    case "anonymous":
      return { kind: "deployment", mechanism: "none" };
    case "codex-subscription":
      return { kind: "connected_subscription", provider: "codex" };
    case "xai-subscription":
      return { kind: "connected_subscription", provider: "xai" };
    case "antigravity-subscription":
      return { kind: "connected_subscription", provider: "antigravity" };
    case "claude-subscription-workspace":
    case "claude-subscription-organization":
    case "claude-subscription":
      return { kind: "connected_subscription", provider: "claude" };
    case "vercel-gateway-workspace":
    case "direct-openai-workspace":
    case "direct-azure-workspace":
    case "direct-compatible-workspace":
    case "openrouter-workspace":
    case "opper-workspace":
    case "anthropic-workspace":
      return { kind: "workspace_connection", mechanism: "api_key" };
    case "vercel-gateway-organization":
    case "anthropic-organization":
    case "openrouter-organization":
    case "opper-organization":
    case "direct-openai-organization":
    case "direct-azure-organization":
    case "direct-compatible-organization":
      return { kind: "organization_connection", mechanism: "api_key" };
    case "api-key":
      // Amazon Bedrock signs with the deployment's AWS identity, never a key.
      return provider.bedrock
        ? { kind: "deployment", mechanism: "aws_iam" }
        : { kind: "deployment", mechanism: "api_key" };
    case "vercel-gateway-managed":
    case "openrouter-managed":
    case "opper-managed":
      return { kind: "deployment", mechanism: "api_key" };
    default: {
      const _exhaustive: never = provider.kind;
      return _exhaustive;
    }
  }
}

function registryBilling(provider: InternalRegistryProvider): BillingAttributionV1 {
  switch (provider.kind) {
    case "anonymous":
    case "openrouter-managed":
      return { upstreamPayer: "deployment", metering: "external" };
    case "codex-subscription":
    case "xai-subscription":
    case "antigravity-subscription":
    case "claude-subscription-workspace":
    case "claude-subscription-organization":
    case "claude-subscription":
      return { upstreamPayer: "connected_subscription", metering: "external" };
    case "vercel-gateway-workspace":
    case "direct-openai-workspace":
    case "direct-azure-workspace":
    case "direct-compatible-workspace":
    case "openrouter-workspace":
    case "opper-workspace":
    case "anthropic-workspace":
      return { upstreamPayer: "workspace", metering: "external" };
    case "vercel-gateway-organization":
    case "anthropic-organization":
    case "openrouter-organization":
    case "opper-organization":
    case "direct-openai-organization":
    case "direct-azure-organization":
    case "direct-compatible-organization":
      return { upstreamPayer: "organization", metering: "external" };
    case "api-key":
    case "vercel-gateway-managed":
    // Paid deployment Opper routes settle through the deployment's Opper
    // account and debit Opengeni credits, like managed AI Gateway.
    case "opper-managed":
      return { upstreamPayer: "deployment", metering: "opengeni_credits" };
    default: {
      const _exhaustive: never = provider.kind;
      return _exhaustive;
    }
  }
}

function configuredCostForModel(
  settings: Settings,
  productModelId: string,
  credentialSource: CredentialSourceV1,
): ConfiguredModelCostClass {
  if (credentialSource.kind === "workspace_connection") return "workspace";
  if (credentialSource.kind === "organization_connection") return "organization";
  if (credentialSource.kind === "connected_subscription") return "subscription";
  return configuredModelCostPolicy(settings)[productModelId] ?? "credits";
}

function builtinCredentialSource(settings: Settings): CredentialSourceV1 {
  if (settings.openaiProvider === "azure" && !settings.azureOpenaiApiKey) {
    return { kind: "deployment", mechanism: "azure_ad_bearer" };
  }
  return { kind: "deployment", mechanism: "api_key" };
}

/** Only operator-declared providers (deployment registry) may declare residency. */
export function operatorDeclaresResidency(
  kind: RegistryProviderKind | InternalRegistryProvider["kind"],
): boolean {
  return kind === "api-key" || kind === "anonymous";
}

function residencyIsDeclared(
  residency: ModelResidencyV1 | undefined,
): residency is ModelResidencyV1 {
  return (
    residency !== undefined &&
    residency.evidence.source !== "built_in_rule" &&
    residency.evidence.source !== "none"
  );
}

const RESIDENCY_RULES_REVIEWED_AT = "2026-10-26";

function builtInResidencyRule(
  geography: ModelResidencyV1["geography"],
  deploymentType: ModelResidencyV1["deploymentType"],
  reference: string,
): ModelResidencyV1 {
  return {
    geography,
    deploymentType,
    regions: [],
    evidence: {
      source: "built_in_rule",
      reference,
      verifiedAt: RESIDENCY_RULES_REVIEWED_AT,
    },
  };
}

function normalizedResidencyDeclaration(
  declaration: z.output<typeof ModelResidencyDeclaration>,
): ModelResidencyV1 {
  return ModelResidencyV1.parse({
    geography: declaration.geography,
    deploymentType: declaration.deploymentType,
    // Sorted and deduplicated, so the same claim always has the same digest.
    regions: [...new Set(declaration.regions)].sort(),
    evidence: {
      source: declaration.evidence.source,
      reference: declaration.evidence.reference,
      verifiedAt: declaration.evidence.verifiedAt,
    },
  });
}

/**
 * Where a registry route processes data. Operator providers use their reviewed
 * declaration (model over provider); every other provider kind uses a
 * code-owned rule. Undeclared is unknown, and unknown is never EU.
 */
export function registryModelResidency(
  provider: Pick<InternalRegistryProvider, "kind"> & {
    baseUrl?: string | undefined;
    residency?: z.output<typeof ModelResidencyDeclaration> | undefined;
  },
  model: {
    residency?: z.output<typeof ModelResidencyDeclaration> | undefined;
    upstreamModelId?: string | undefined;
  } = {},
): ModelResidencyV1 {
  switch (provider.kind) {
    case "api-key":
    case "anonymous": {
      const declared = model.residency ?? provider.residency;
      if (!declared) return UNKNOWN_MODEL_RESIDENCY;
      const residency = normalizedResidencyDeclaration(declared);
      // An EU claim that its own route contradicts (a non-EU Bedrock profile,
      // a known global host) counts as unknown. Boot validation reports it.
      if (
        modelResidencyRouteProblems(residency, {
          upstreamModelId: model.upstreamModelId,
          baseUrl: provider.baseUrl,
        }).length > 0
      ) {
        return UNKNOWN_MODEL_RESIDENCY;
      }
      return residency;
    }
    case "codex-subscription":
      return builtInResidencyRule(
        "us",
        "subscription",
        "ChatGPT Codex subscription (chatgpt.com/backend-api/codex) offers no regional processing control.",
      );
    case "xai-subscription":
      return builtInResidencyRule(
        "us",
        "subscription",
        "SuperGrok subscription (api.x.ai) offers no EU processing option.",
      );
    case "antigravity-subscription":
      return builtInResidencyRule(
        "global",
        "subscription",
        "Google Antigravity subscriptions do not expose a regional endpoint.",
      );
    case "claude-subscription-workspace":
    case "claude-subscription-organization":
    case "claude-subscription":
      return builtInResidencyRule(
        "global",
        "subscription",
        "Claude subscription on api.anthropic.com; inference_geo accepts only us or global. https://docs.anthropic.com/en/docs/build-with-claude/data-residency",
      );
    case "anthropic-workspace":
    case "anthropic-organization":
      return builtInResidencyRule(
        "global",
        "provider_default",
        "Anthropic API (api.anthropic.com); inference_geo accepts only us or global. https://docs.anthropic.com/en/docs/build-with-claude/data-residency",
      );
    case "vercel-gateway-managed":
    case "vercel-gateway-workspace":
    case "vercel-gateway-organization":
      return builtInResidencyRule(
        "global",
        "gateway",
        "Vercel AI Gateway routes to any provider region unless an inference region is requested; Opengeni requests none.",
      );
    case "openrouter-managed":
    case "openrouter-workspace":
    case "openrouter-organization":
      return builtInResidencyRule(
        "global",
        "gateway",
        "OpenRouter routes to providers worldwide; EU routing (eu.openrouter.ai) is enterprise-only and not used.",
      );
    case "opper-managed":
    case "opper-workspace":
    case "opper-organization":
      return builtInResidencyRule(
        "unknown",
        "gateway",
        "Opper's processing location depends on the route and is not verified per request.",
      );
    case "direct-openai-workspace":
    case "direct-openai-organization":
      return builtInResidencyRule(
        "us",
        "provider_default",
        "api.openai.com processes in the US by default; EU data residency projects use eu.api.openai.com, which this connection does not target.",
      );
    case "direct-azure-workspace":
    case "direct-azure-organization":
      return builtInResidencyRule(
        "unknown",
        "unknown",
        "The connection does not record the Azure deployment type, which can be GlobalStandard.",
      );
    case "direct-compatible-workspace":
      return builtInResidencyRule(
        "unknown",
        "unknown",
        "A workspace's own OpenAI-compatible endpoint; where it processes data is not recorded.",
      );
    case "direct-compatible-organization":
      return builtInResidencyRule(
        "unknown",
        "unknown",
        "An organization's own OpenAI-compatible endpoint; where it processes data is not recorded.",
      );
    default: {
      const _exhaustive: never = provider.kind;
      return _exhaustive;
    }
  }
}

const builtinResidencyCache = new WeakMap<Settings, ReadonlyMap<string, ModelResidencyV1>>();

function builtinResidencyDeclarations(settings: Settings): ReadonlyMap<string, ModelResidencyV1> {
  const cached = builtinResidencyCache.get(settings);
  if (cached) return cached;
  const declarations = new Map<string, ModelResidencyV1>(
    settings.builtinModelResidencyJson === undefined
      ? []
      : Object.entries(parseBuiltinModelResidencyJson(settings.builtinModelResidencyJson)).map(
          ([modelId, declaration]) => [modelId, normalizedResidencyDeclaration(declaration)],
        ),
  );
  builtinResidencyCache.set(settings, declarations);
  return declarations;
}

/**
 * The built-in provider's endpoint, for the residency route check. Without a
 * base URL, Azure calls `azureOpenaiDeployment` through its deployment path
 * for every model, so only that model can be EU there.
 */
function builtinResidencyBaseUrl(settings: Settings): string | undefined {
  if (settings.openaiProvider === "azure") {
    if (settings.azureOpenaiBaseUrl) return settings.azureOpenaiBaseUrl;
    const endpoint = settings.azureOpenaiEndpoint?.replace(/\/+$/u, "");
    return endpoint && settings.azureOpenaiDeployment
      ? `${endpoint}/openai/deployments/${settings.azureOpenaiDeployment}`
      : endpoint;
  }
  return settings.openaiBaseUrl ?? "https://api.openai.com/v1";
}

function builtinResidencyRouteProblems(
  settings: Settings,
  modelId: string,
  declared: Pick<ModelResidencyV1, "geography" | "deploymentType">,
): string[] {
  return modelResidencyRouteProblems(declared, {
    upstreamModelId: modelId,
    baseUrl: builtinResidencyBaseUrl(settings),
  }).map((problem) => `${modelId}: ${problem.message}`);
}

/**
 * Where one built-in OpenAI or Azure model processes data. Each built-in model
 * is its own deployment (on Azure, with its own SKU), so the operator declares
 * each one in `OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON`, keyed by model id. An
 * undeclared model uses a rule: Azure and custom base URLs are unknown,
 * because GlobalStandard deployments may process in any Azure region.
 */
export function builtinModelResidency(settings: Settings, modelId: string): ModelResidencyV1 {
  const declared = builtinResidencyDeclarations(settings).get(modelId);
  if (declared) {
    // The same route check as registry providers: an EU claim on
    // api.openai.com, for example, is wrong and counts as unknown.
    return builtinResidencyRouteProblems(settings, modelId, declared).length > 0
      ? UNKNOWN_MODEL_RESIDENCY
      : declared;
  }
  if (settings.openaiProvider === "azure") {
    return builtInResidencyRule(
      "unknown",
      "unknown",
      "No OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON declaration for this model; Azure GlobalStandard deployments may process in any Azure region.",
    );
  }
  if (settings.openaiBaseUrl) {
    return builtInResidencyRule(
      "unknown",
      "unknown",
      "Custom OpenAI-compatible base URL without an OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON declaration for this model.",
    );
  }
  return builtInResidencyRule(
    "us",
    "provider_default",
    "api.openai.com processes in the US by default.",
  );
}

const BuiltinModelResidencyDeclarations = z.record(
  z.string().trim().min(1),
  ModelResidencyDeclaration,
);

/**
 * Whether a route with this residency may run under the settings' residency
 * requirement. Without a requirement every route may run; under `eu` only a
 * route whose live record is EU may.
 */
export function modelRouteMeetsResidencyRequirement(
  settings: Pick<Settings, "requiredModelGeography">,
  residency: unknown,
): boolean {
  return settings.requiredModelGeography !== "eu" || isEuResidency(residency);
}

// Settings objects are immutable snapshots; every client build and request
// check for one run reads the same routes.
const euModelRoutesCache = new WeakMap<Settings, ReadonlyMap<string, ReadonlySet<string>>>();

/**
 * The routes that may carry requests under an EU requirement: provider id to
 * the upstream model ids whose every configured route is EU. An upstream id
 * listed by any non-EU route of the same provider is excluded.
 */
export function euModelRoutes(settings: Settings): ReadonlyMap<string, ReadonlySet<string>> {
  const cached = euModelRoutesCache.get(settings);
  if (cached) return cached;
  const verdicts = new Map<string, Map<string, boolean>>();
  for (const model of configuredModels(settings)) {
    const provider = verdicts.get(model.providerId) ?? new Map<string, boolean>();
    provider.set(
      model.upstreamModelId,
      (provider.get(model.upstreamModelId) ?? true) && isEuResidency(model.residency),
    );
    verdicts.set(model.providerId, provider);
  }
  const routes: ReadonlyMap<string, ReadonlySet<string>> = new Map(
    [...verdicts].map(([providerId, models]) => [
      providerId,
      new Set([...models].filter(([, eu]) => eu).map(([upstreamModelId]) => upstreamModelId)),
    ]),
  );
  euModelRoutesCache.set(settings, routes);
  return routes;
}

/** `OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON`: model id to residency declaration. */
export function parseBuiltinModelResidencyJson(
  value: string,
): Record<string, z.output<typeof ModelResidencyDeclaration>> {
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    throw new Error("OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON must be a JSON object");
  }
  const parsed = BuiltinModelResidencyDeclarations.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON is invalid: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  return parsed.data;
}

function staticRequestMetadataForDigest(provider: ResolvedModelProvider): {
  anthropic?: ResolvedModelProvider["anthropic"];
  headers: Array<{
    name: string;
    classification: "public" | "secret";
    value?: string;
  }>;
  query: Array<{
    name: string;
    classification: "public" | "secret";
    value?: string;
  }>;
} {
  const publicHeaders = new Set(provider.publicDefaultHeaderNames ?? []);
  const publicQuery = new Set(provider.publicDefaultQueryNames ?? []);
  return {
    ...(provider.anthropic
      ? {
          // An organization's several API keys are credential material like
          // its single key: which keys it holds, and which still have
          // credits, change while its turns run.
          anthropic: (({
            identity: _identity,
            credentialBinding: _binding,
            apiKeys: _apiKeys,
            ...options
          }) => options)(provider.anthropic),
        }
      : {}),
    headers: Object.entries(provider.defaultHeaders ?? {})
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, value]) =>
        publicHeaders.has(name)
          ? { name, classification: "public" as const, value }
          : { name, classification: "secret" as const },
      ),
    query: Object.entries(provider.defaultQuery ?? {})
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, value]) =>
        publicQuery.has(name)
          ? { name, classification: "public" as const, value }
          : { name, classification: "secret" as const },
      ),
  };
}

function canonicalJson(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) {
      return input.map((entry) => normalize(entry));
    }
    if (input && typeof input === "object") {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(input).sort()) {
        const child = (input as Record<string, unknown>)[key];
        if (child !== undefined) {
          out[key] = normalize(child);
        }
      }
      return out;
    }
    return input;
  };
  return JSON.stringify(normalize(value));
}

function definitionVersionFor(
  model: Omit<ConfiguredModel, "definitionVersion">,
  provider: ResolvedModelProvider,
  options: {
    includeWireProfile?: boolean;
    includeAutoCompactTokenLimit?: boolean;
  } = {},
): string {
  const requestMetadata = staticRequestMetadataForDigest(provider);
  const includeWireProfile = options.includeWireProfile ?? true;
  // The automatic-compaction trigger is a context-management default, not
  // executable identity: workspace and organization compaction preferences
  // already replace it live on every attempt of an accepted turn. Freezing
  // it made a changed default strand every in-flight turn of that model.
  // Only the pre-exclusion compatibility digests below still include it.
  const { autoCompactTokenLimit, ...executableLimits } = model.executionLimits;
  const executionLimits = options.includeAutoCompactTokenLimit
    ? { ...executableLimits, autoCompactTokenLimit }
    : executableLimits;
  const digestInput = canonicalJson({
    schemaVersion: model.schemaVersion,
    id: model.id,
    providerId: model.providerId,
    deployment: model.deployment,
    provider: {
      adapterKind: provider.kind,
      wireApi: provider.api,
      ...(includeWireProfile ? { wireProfile: provider.wireProfile } : {}),
      baseUrl: provider.baseUrl ?? null,
      defaultHeaders: requestMetadata.headers,
      defaultQuery: requestMetadata.query,
      ...(requestMetadata.anthropic ? { anthropic: requestMetadata.anthropic } : {}),
    },
    credentialSource: model.credentialSource,
    billing: model.billing,
    executionLimits,
    capabilities: model.capabilities,
    // Workspace-facing free/credits classification is a separate live
    // deployment policy. Operators must drain/fence accepted turns before
    // changing it; it is intentionally not a second executable-definition
    // freeze inside TurnExecutionPolicyV1.
    ...(model.requestPolicy ? { requestPolicy: model.requestPolicy } : {}),
    ...(model.hostedWebSearchContextSize === undefined
      ? {}
      : { hostedWebSearchContextSize: model.hostedWebSearchContextSize }),
    pricing: model.pricing ?? null,
    // A live Claude profile is executable identity: it changes the request.
    // Only a model a live definition names carries one, so every compiled
    // model keeps its digest. Its compaction trigger stays outside, like the
    // model's own `autoCompactTokenLimit` above.
    ...(model.claudeProfile
      ? { claudeProfile: claudeProfileDigestInput(model.claudeProfile) }
      : {}),
    // Where an operator declares a route processes data is executable
    // identity: moving it fails accepted turns instead of silently moving them.
    // Only what moves processing is hashed, so re-verifying evidence keeps the
    // digest. Built-in rules and unknown records carry no operator claim and
    // stay out, so existing digests are unchanged. Enforcement still checks the
    // live record on every call rather than relying on this digest.
    ...(residencyIsDeclared(model.residency)
      ? {
          residency: {
            geography: model.residency.geography,
            deploymentType: model.residency.deploymentType,
            regions: model.residency.regions,
          },
        }
      : {}),
  });
  return `sha256:${createHash("sha256")
    .update("opengeni:model-definition:v1\n", "utf8")
    .update(digestInput, "utf8")
    .digest("hex")}`;
}

/**
 * The digest a turn accepted before the compaction trigger left the
 * definition carries. It reproduces only the current trigger value, so an
 * accepted turn stays runnable across the release that drops the field, and
 * every other executable field must still match exactly.
 */
function legacyFrozenAutoCompactDefinitionVersionFor(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
): string {
  const { definitionVersion: _definitionVersion, ...modelWithoutVersion } = model;
  return definitionVersionFor(modelWithoutVersion, provider, {
    includeAutoCompactTokenLimit: true,
  });
}

function legacyImplicitOpenAiDefinitionVersionFor(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
): string | null {
  if (provider.wireProfile !== "openai") return null;
  const { definitionVersion: _definitionVersion, ...modelWithoutVersion } = model;
  return definitionVersionFor(modelWithoutVersion, provider, {
    includeWireProfile: false,
    includeAutoCompactTokenLimit: true,
  });
}

function legacyCodexAstraImplicitCachingDefinitionVersionFor(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
): string | null {
  // The GPT-6 rollout only made the already-implicit Codex cache discoverable.
  // Bound this compatibility to that product/transport and exact declaration;
  // never normalize explicit caching, another capability, or another model.
  if (
    model.id !== "codex/gpt-6-astra" ||
    model.upstreamModelId !== "gpt-6-astra" ||
    provider.id !== CODEX_PROVIDER_ID ||
    provider.kind !== "codex-subscription" ||
    provider.api !== "responses" ||
    provider.wireProfile !== "openai" ||
    canonicalJson(model.capabilities.promptCaching) !==
      canonicalJson({ upstream: "supported", runnable: true, mode: "implicit" })
  ) {
    return null;
  }
  const { definitionVersion: _definitionVersion, ...modelWithoutVersion } = model;
  const { promptCaching: _promptCaching, ...capabilities } = model.capabilities;
  // Recompute, rather than allowlisting an incident hash: all other current
  // fields must still reproduce the accepted digest. Do not compose this with
  // the older wire-profile compatibility or rewrite the accepted policy.
  // Ultrafast was declared later; that historical declaration never had it.
  return definitionVersionFor(
    {
      ...modelWithoutVersion,
      capabilities: {
        ...capabilities,
        latencyModes: capabilities.latencyModes.filter((mode) => mode.id !== "ultrafast"),
      },
    },
    provider,
    { includeAutoCompactTokenLimit: true },
  );
}

function matchesAdditiveCapabilityDefinitionVersion(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
  policy: TurnExecutionPolicyV1,
): boolean {
  const { definitionVersion: _definitionVersion, ...modelWithoutVersion } = model;
  const { latencyModes, inputModalities } = model.capabilities;
  // V1 has four unique latency ids and three unique input modalities:
  // at most 15 * 7 subset digests retaining the frozen mode. Reconstruct an
  // exact historical declaration; never ignore the digest or alter existing
  // mode support, runnable state, billing multiplier, or request-tier routing.
  // Every other executable field remains in the digest. Do not compose this
  // with the pre-wire-profile or implicit-caching migration exceptions.
  for (let latencyMask = 1; latencyMask < 1 << latencyModes.length; latencyMask += 1) {
    const retainedModes = latencyModes.filter((_mode, index) => latencyMask & (1 << index));
    if (!retainedModes.some((mode) => mode.id === policy.latencyMode && mode.runnable)) {
      continue;
    }
    for (let inputMask = 1; inputMask < 1 << inputModalities.length; inputMask += 1) {
      const retainedInputs = inputModalities.filter((_modality, index) => inputMask & (1 << index));
      if (
        retainedModes.length === latencyModes.length &&
        retainedInputs.length === inputModalities.length
      ) {
        continue;
      }
      const capabilities = {
        ...model.capabilities,
        latencyModes: retainedModes,
        inputModalities: retainedInputs,
      };
      if (
        matchesCurrentOrPreCompactionExclusionDigest(
          policy,
          { ...modelWithoutVersion, capabilities },
          provider,
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * The model as accepted before runnable structured output was declared, or
 * null when it is not declared. Agent turns never request structured output
 * (only stateless single calls do), so enabling it from the exact unknown/off
 * declaration cannot change an accepted turn's execution. Every definition
 * compatibility check also runs against this one historical declaration;
 * every other field still has to reproduce the frozen digest.
 */
function structuredOutputPreEnablementModel(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
): ConfiguredModel | null {
  if (!model.capabilities.structuredOutput.runnable) return null;
  const { definitionVersion: _definitionVersion, ...modelWithoutVersion } = model;
  const historical = {
    ...modelWithoutVersion,
    capabilities: {
      ...model.capabilities,
      structuredOutput: { upstream: "unknown" as const, runnable: false },
    },
  };
  return {
    ...historical,
    definitionVersion: definitionVersionFor(historical, provider),
  };
}

/** Whether a frozen digest matches this model definition or one tolerated historical form of it. */
function acceptedDefinitionVersionMatches(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
  policy: TurnExecutionPolicyV1,
): boolean {
  if (matchesDefinitionForm(model, provider, policy)) return true;
  const historical = structuredOutputPreEnablementModel(model, provider);
  return historical !== null && matchesDefinitionForm(historical, provider, policy);
}

function matchesDefinitionForm(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
  policy: TurnExecutionPolicyV1,
): boolean {
  return (
    policy.definitionVersion === model.definitionVersion ||
    policy.definitionVersion === legacyFrozenAutoCompactDefinitionVersionFor(model, provider) ||
    policy.definitionVersion === legacyImplicitOpenAiDefinitionVersionFor(model, provider) ||
    policy.definitionVersion ===
      legacyCodexAstraImplicitCachingDefinitionVersionFor(model, provider) ||
    matchesAdditiveCapabilityDefinitionVersion(model, provider, policy) ||
    matchesWebSearchEnablementDefinitionVersion(model, provider, policy) ||
    matchesBuiltinUltrafastRetractionDefinitionVersion(model, provider, policy)
  );
}

/** Reproduce the previous default for digest checks only. The larger inline
 * budget cannot change tool results already bounded and persisted by the old
 * worker. Keep the live limit for new results and require all other fields to
 * match a definition that the previous worker would have accepted. */
function preLosslessToolOutputDefinition(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
): ConfiguredModel | null {
  // Pin both rollout values; a future default is a separate decision.
  if (model.executionLimits?.toolOutputTruncationTokens !== 25_000) {
    return null;
  }
  const historical = {
    ...model,
    executionLimits: {
      ...model.executionLimits,
      toolOutputTruncationTokens: 10_000,
    },
  };
  return {
    ...historical,
    definitionVersion: definitionVersionFor(historical, provider),
  };
}

/**
 * Only the exact pre-cap Astra digest can resume with the new limits, in the
 * current declaration or in one that lacked capabilities added since (an
 * input modality or latency mode, exactly as matchesAdditiveCapabilityDefinitionVersion
 * reconstructs them), so a capability added after the cap keeps such a turn
 * runnable as it does a capped one.
 */
function matchesUncappedAstraDefinition(
  settings: Settings,
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
  policy: TurnExecutionPolicyV1,
): boolean {
  if (
    !provider.builtin ||
    provider.id !== builtinProviderId(settings) ||
    model.id !== model.upstreamModelId ||
    !usesAstraContextCap(settings, model.id)
  ) {
    return false;
  }
  const executionLimits = resolvedExecutionLimits(settings, {
    ...uncappedBuiltinContextLimits(settings, model.id),
    toolOutputTruncationTokens: model.executionLimits.toolOutputTruncationTokens ?? undefined,
  });
  const uncapped = { ...model, executionLimits };
  return (
    policy.definitionVersion === definitionVersionFor(uncapped, provider) ||
    matchesAdditiveCapabilityDefinitionVersion(uncapped, provider, policy)
  );
}

/**
 * Built-in models on Azure OpenAI or another base URL declared Ultrafast until
 * it was limited to the direct OpenAI API. A non-Ultrafast turn accepted under
 * that one declaration (the current one plus the Ultrafast mode) keeps
 * running; an Ultrafast turn stays refused, since that route cannot serve it.
 */
function matchesBuiltinUltrafastRetractionDefinitionVersion(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
  policy: TurnExecutionPolicyV1,
): boolean {
  if (!provider.builtin || policy.latencyMode === "ultrafast") return false;
  if (model.capabilities.latencyModes.some((mode) => mode.id === "ultrafast")) return false;
  const ultrafast = ultrafastLatencyModeForModel(model.id);
  if (!ultrafast) return false;
  const { definitionVersion: _definitionVersion, ...modelWithoutVersion } = model;
  return matchesCurrentOrPreCompactionExclusionDigest(
    policy,
    {
      ...modelWithoutVersion,
      // Ultrafast was the last declared mode, after Standard and Fast.
      capabilities: {
        ...model.capabilities,
        latencyModes: [...model.capabilities.latencyModes, ultrafast],
      },
    },
    provider,
  );
}

/**
 * Operator-change compatibility (an added capability or enabled web search)
 * also applies to a turn accepted before the compaction trigger left the
 * digest. This is the same single historical declaration in either digest
 * form, never an additional tolerated change.
 */
function matchesCurrentOrPreCompactionExclusionDigest(
  policy: TurnExecutionPolicyV1,
  model: Omit<ConfiguredModel, "definitionVersion">,
  provider: ResolvedModelProvider,
): boolean {
  return (
    policy.definitionVersion === definitionVersionFor(model, provider) ||
    policy.definitionVersion ===
      definitionVersionFor(model, provider, {
        includeAutoCompactTokenLimit: true,
      })
  );
}

/** The one pre-enablement hosted web-search declaration an operator may upgrade from. */
function webSearchPreEnablementState(): CapabilityStateV1 {
  return { upstream: "unknown", runnable: false };
}

function matchesWebSearchEnablementDefinitionVersion(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
  policy: TurnExecutionPolicyV1,
): boolean {
  // An operator turning on hosted web search for an existing model changes
  // only capabilities.hostedTools.webSearch from the exact unknown/off
  // declaration to a runnable one. Reconstruct that single historical
  // declaration and require every other current field to reproduce the frozen
  // digest; never ignore the digest. Turning web search off, or changing any
  // other capability, still fails closed. Do not compose this with the
  // latency/input-modality subsets or the wire-profile, implicit-caching, or
  // Claude-accounting migration exceptions.
  if (!model.capabilities.hostedTools.webSearch.runnable) return false;
  const { definitionVersion: _definitionVersion, ...modelWithoutVersion } = model;
  const capabilities = {
    ...model.capabilities,
    hostedTools: {
      ...model.capabilities.hostedTools,
      webSearch: webSearchPreEnablementState(),
    },
  };
  return matchesCurrentOrPreCompactionExclusionDigest(
    policy,
    { ...modelWithoutVersion, capabilities },
    provider,
  );
}

/**
 * The executable model an accepted turn runs: the current definition, except
 * that a turn frozen before hosted web search or subscription recording audio
 * was enabled keeps its frozen tool set on every recovery attempt. Only the
 * next accepted logical turn resolves the new tool. Call only with a policy that
 * already passed assertTurnExecutionPolicyMatchesConfigV1.
 */
export function configuredModelForAcceptedTurnExecutionPolicy(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
  policy: TurnExecutionPolicyV1,
): ConfiguredModel {
  if (policy.definitionVersion === model.definitionVersion) return model;
  // Audio enables a tool, not just a new input format. A worker recovering
  // a pre-upgrade Codex turn must not emit clips an older worker would omit.
  if (
    provider.kind === "codex-subscription" &&
    model.upstreamModelId === GPT63_ASTRA_SLUG &&
    model.capabilities?.inputModalities?.includes("audio")
  ) {
    const capabilities = {
      ...model.capabilities,
      inputModalities: model.capabilities.inputModalities.filter((input) => input !== "audio"),
    };
    // Reuse admission's historical forms: an older turn may also predate
    // Fast, structured output or the larger inline tool-output limit.
    const withoutAudio = {
      ...model,
      capabilities,
      definitionVersion: definitionVersionFor({ ...model, capabilities }, provider),
    };
    const matches = (candidate: ConfiguredModel | null) =>
      candidate !== null && acceptedDefinitionVersionMatches(candidate, provider, policy);
    if (matches(withoutAudio) || matches(preLosslessToolOutputDefinition(withoutAudio, provider))) {
      return { ...withoutAudio, definitionVersion: policy.definitionVersion };
    }
  }
  if (model.capabilities?.hostedTools?.webSearch?.runnable !== true) return model;
  if (!matchesWebSearchEnablementDefinitionVersion(model, provider, policy)) {
    const historical = preLosslessToolOutputDefinition(model, provider);
    if (!historical || !matchesWebSearchEnablementDefinitionVersion(historical, provider, policy)) {
      return model;
    }
  }
  return {
    ...model,
    capabilities: {
      ...model.capabilities,
      hostedTools: {
        ...model.capabilities.hostedTools,
        webSearch: webSearchPreEnablementState(),
      },
    },
    hostedWebSearch: false,
    definitionVersion: policy.definitionVersion,
  };
}

/**
 * The built-in provider's stable id: "openai" on the OpenAI platform, "azure"
 * on Azure. Exported because the workspace model-policy gate must attribute
 * the legacy resolveTurnModel-null fallback (which routes to this built-in
 * client) to the SAME identity the router uses — otherwise a policy blocking
 * the built-in could be bypassed through the null-resolution path.
 */
export function builtinProviderId(settings: Pick<Settings, "openaiProvider">): string {
  return settings.openaiProvider === "azure" ? "azure" : "openai";
}

function builtinProviderLabel(settings: Pick<Settings, "openaiProvider">): string {
  return settings.openaiProvider === "azure" ? "Azure OpenAI" : "OpenAI";
}

/**
 * Every provider a client may route to: the built-in OpenAI/Azure provider
 * first (id "openai"/"azure", always "responses"), then each registry provider
 * in declaration order. Client-construction inputs are filled from
 * the existing flat openai/azure settings for the built-in, and from the
 * registry entry for the rest. Registry ids may not collide with the built-in
 * id — validateSettings rejects that at boot.
 */
export function configuredProviders(
  settings: Settings,
  source: NodeJS.ProcessEnv = process.env,
): ResolvedModelProvider[] {
  const credentialSource = builtinCredentialSource(settings);
  const builtin: ResolvedModelProvider = {
    id: builtinProviderId(settings),
    label: builtinProviderLabel(settings),
    kind: "api-key",
    api: "responses",
    wireProfile: settings.openaiProvider === "azure" ? "azure-openai" : "openai",
    builtin: true,
    credentialSource,
    billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
  };
  if (settings.openaiProvider === "azure") {
    const baseUrl = settings.azureOpenaiBaseUrl ?? settings.azureOpenaiEndpoint;
    builtin.baseUrl = baseUrl ? normalizeRegistryBaseUrl(baseUrl, builtin.id) : undefined;
    builtin.apiKey =
      usableDeploymentSecret(settings.azureOpenaiApiKey) ?? settings.azureOpenaiAdToken;
  } else {
    builtin.baseUrl = settings.openaiBaseUrl
      ? normalizeRegistryBaseUrl(settings.openaiBaseUrl, builtin.id)
      : undefined;
    builtin.apiKey = usableDeploymentSecret(settings.openaiApiKey);
  }
  const registry = configuredRegistryProviders(settings).map((provider): ResolvedModelProvider => ({
    id: provider.id,
    label: provider.label ?? provider.id,
    kind: provider.kind,
    api: provider.api,
    anthropic: provider.anthropic,
    ...(provider.bedrock ? { bedrock: provider.bedrock } : {}),
    wireProfile: provider.wireProfile,
    builtin: false,
    baseUrl: provider.baseUrl,
    apiKey: resolveProviderApiKey(provider, source),
    ...(provider.azureEntra ? { azureEntra: provider.azureEntra } : {}),
    ...(provider.compatibleAuthHeader
      ? { compatibleAuthHeader: provider.compatibleAuthHeader }
      : {}),
    defaultQuery: provider.defaultQuery,
    defaultHeaders: provider.defaultHeaders,
    publicDefaultQueryNames: provider.publicDefaultQueryNames,
    publicDefaultHeaderNames: provider.publicDefaultHeaderNames,
    ...(provider.streamIdleTimeoutMs !== undefined
      ? { streamIdleTimeoutMs: provider.streamIdleTimeoutMs }
      : {}),
    ...(provider.streamProgressTimeoutMs !== undefined
      ? { streamProgressTimeoutMs: provider.streamProgressTimeoutMs }
      : {}),
    credentialSource: registryCredentialSource(provider),
    billing: registryBilling(provider),
  }));
  return [builtin, ...registry];
}

function parseCodexCatalogModels(raw: string): z.infer<typeof CodexCatalogModelSchema>[] {
  return z.array(CodexCatalogModelSchema).parse(JSON.parse(raw));
}

/**
 * Pure catalog overlay for a workspace whose existing Codex connection seam
 * reports ready. This describes product/provider identity only; it does not
 * select, lease, refresh, or expose a concrete credential; those runtime
 * operations remain owned by the credential allocator.
 */
/** Exact upstream slugs of the active Codex catalog (or the built-in fallback list). */
export function codexUpstreamModelSlugs(settings: Settings): string[] {
  if (settings.resolvedCodexModelsJson === undefined) return [...CODEX_FALLBACK_MODEL_SLUGS];
  return memoizedSettingsJson(parseCodexCatalogModels, settings.resolvedCodexModelsJson)
    .filter((model) => !model.retired)
    .map((model) => model.upstreamModelId);
}

export function withCodexCatalogProvider(settings: Settings): Settings {
  const providers = parseModelProvidersJson(settings.modelProvidersJson);
  if (providers.some((provider) => provider.id === CODEX_PROVIDER_ID)) {
    return settings;
  }
  const catalogModels =
    settings.resolvedCodexModelsJson === undefined
      ? undefined
      : memoizedSettingsJson(parseCodexCatalogModels, settings.resolvedCodexModelsJson)
          .filter((model) => !model.retired)
          .map(({ retired: _retired, ...model }) => model);
  if (catalogModels?.length === 0) return settings;
  const provider: RegistryProvider = {
    kind: "codex-subscription",
    id: CODEX_PROVIDER_ID,
    label: "Codex (ChatGPT subscription)",
    api: "responses",
    wireProfile: "openai",
    baseUrl: CODEX_PROVIDER_BASE_URL,
    models:
      catalogModels ??
      CODEX_FALLBACK_MODEL_SLUGS.map((slug) => {
        const capabilities = reviewedCodexCatalogCapabilities(slug, {
          ...legacyModelCapabilities(settings, {
            reasoningEffort: true,
            hostedWebSearch: true,
            vision: isReviewedGptVisionModel(slug),
          }),
          ...(builtinPromptCachingForModel(`${CODEX_MODEL_ID_PREFIX}${slug}`)
            ? {
                promptCaching: builtinPromptCachingForModel(`${CODEX_MODEL_ID_PREFIX}${slug}`)!,
              }
            : {}),
          latencyModes: builtinLatencyModesForModel(`${CODEX_MODEL_ID_PREFIX}${slug}`),
        });
        return {
          id: `${CODEX_MODEL_ID_PREFIX}${slug}`,
          upstreamModelId: slug,
          label: productLabelForModelId(slug),
          ...(slug === GPT63_ASTRA_SLUG
            ? {
                supersedes: `${CODEX_MODEL_ID_PREFIX}${GPT63_ASTRA_PREDECESSOR}`,
              }
            : {}),
          reasoningEffort: true,
          // The ChatGPT/Codex Responses backend accepts the native web_search
          // hosted tool (unlike hosted apply_patch/computer transports). Declaring
          // this here makes provider resolution truthful; the worker still applies
          // the durable session/turn policy gate before attaching it.
          hostedWebSearch: true,
          capabilities,
          contextWindowTokens: CODEX_MODEL_CONTEXT_WINDOW_TOKENS,
          effectiveContextWindowTokens: CODEX_MODEL_EFFECTIVE_CONTEXT_WINDOW_TOKENS,
          autoCompactTokenLimit: CODEX_MODEL_AUTO_COMPACT_TOKEN_LIMIT,
          // Codex models show tool output inline up to the deployment policy
          // like every other model; larger results are stored and read by
          // offset. Never below the 10k-token policy their history was
          // bounded under, so replayed items are never cut further.
          toolOutputTruncationTokens: Math.max(
            settings.modelToolOutputTruncationTokens,
            CODEX_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS,
          ),
        };
      }),
  };
  return {
    ...settings,
    modelProvidersJson: JSON.stringify([...providers, provider]),
  };
}

/**
 * Static SuperGrok product catalogue, matching the Codex subscription seam.
 * The overlay never contains a concrete account id or bearer; selection and
 * per-turn credential freeze remain worker/DB responsibilities.
 */
export function withXaiSubscriptionCatalogProvider(settings: Settings): Settings {
  const providers = parseModelProvidersJson(settings.modelProvidersJson);
  if (providers.some((provider) => provider.id === XAI_SUBSCRIPTION_PROVIDER_ID)) {
    return settings;
  }
  const provider: RegistryProvider = {
    kind: "xai-subscription",
    id: XAI_SUBSCRIPTION_PROVIDER_ID,
    label: "SuperGrok (xAI subscription)",
    api: "responses",
    wireProfile: "openai",
    baseUrl: XAI_SUBSCRIPTION_PROXY_BASE_URL,
    models: XAI_SUBSCRIPTION_MODEL_SLUGS.map((slug) => {
      const capabilities = legacyModelCapabilities(settings, {
        reasoningEffort: true,
        hostedWebSearch: true,
        vision: true,
      });
      capabilities.reasoning.efforts = ["low", "medium", "high", "xhigh"];
      capabilities.reasoning.defaultEffort = "high";
      capabilities.latencyModes = [
        { id: "standard", upstream: "supported", runnable: true },
        { id: "fast", upstream: "supported", runnable: true },
      ];
      capabilities.hostedTools.xSearch = {
        upstream: "supported",
        runnable: true,
      };
      capabilities.hostedTools.imageGeneration = {
        upstream: "supported",
        runnable: true,
      };
      return {
        id: `${XAI_SUBSCRIPTION_MODEL_ID_PREFIX}${slug}`,
        upstreamModelId: slug,
        label: productLabelForModelId(slug),
        reasoningEffort: true,
        hostedWebSearch: true,
        capabilities,
        contextWindowTokens: XAI_SUBSCRIPTION_MODEL_CONTEXT_WINDOW_TOKENS,
        effectiveContextWindowTokens: XAI_SUBSCRIPTION_MODEL_EFFECTIVE_CONTEXT_WINDOW_TOKENS,
        autoCompactTokenLimit: XAI_SUBSCRIPTION_MODEL_AUTO_COMPACT_TOKEN_LIMIT,
        toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
      };
    }),
  };
  return {
    ...settings,
    modelProvidersJson: JSON.stringify([...providers, provider]),
  };
}

/**
 * Whether a model id names a model this deployment offers through Google
 * Antigravity: a family's product id, or one level's id as earlier releases
 * stored it (an alias of its family).
 */
export function antigravitySubscriptionOffersModel(
  settings: Pick<Settings, "antigravitySubscriptionEnabled" | "antigravitySubscriptionModels">,
  modelId: string,
): boolean {
  if (!settings.antigravitySubscriptionEnabled) return false;
  const slugs = settings.antigravitySubscriptionModels;
  return (
    slugs.some((slug) => `${ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX}${slug}` === modelId) ||
    antigravityProductModelIds(slugs).includes(modelId)
  );
}

/**
 * Overlay only reviewed product IDs. The caller further restricts these to the
 * signed-in account's models. Each Gemini family the configured CLI slugs name
 * is one model whose levels are its reasoning efforts (`gemini-4-neon-low` …
 * `-xhigh` is `antigravity/gemini-4-neon` at low … xhigh), as the CLI's own
 * `--model`/`--effort` pair; the per-level ids earlier releases stored stay
 * accepted as its aliases.
 */
export function withAntigravitySubscriptionCatalogProvider(
  settings: Settings,
  modelIds?: readonly string[],
): Settings {
  if (!settings.antigravitySubscriptionEnabled) return settings;
  const slugs =
    modelIds === undefined
      ? settings.antigravitySubscriptionModels
      : antigravityAllowedSlugs(settings.antigravitySubscriptionModels, modelIds);
  const families = antigravityModelFamilies(slugs);
  const providers = parseModelProvidersJson(settings.modelProvidersJson).filter(
    (p) => p.id !== ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID,
  );
  if (families.length !== 0) {
    const provider: RegistryProvider = {
      id: ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID,
      kind: "antigravity-subscription",
      label: "Google Antigravity",
      api: "chat",
      wireProfile: "openai",
      baseUrl: ANTIGRAVITY_BASE_URL,
      models: families.map(({ family, levels, defaultLevel }) => {
        const leveled = levels.length > 0;
        const capabilities = legacyModelCapabilities(settings, {
          reasoningEffort: leveled,
          hostedWebSearch: false,
          vision: true,
        });
        if (leveled) {
          capabilities.reasoning.efforts = levels;
          capabilities.reasoning.defaultEffort = defaultLevel;
        }
        const id = `${ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX}${family}`;
        return {
          id,
          upstreamModelId: family,
          label: productLabelForModelId(family),
          ...(leveled ? { aliases: levels.map((level) => `${id}-${level}`) } : {}),
          reasoningEffort: leveled,
          hostedWebSearch: false,
          capabilities,
          // Discovery supplies model ids, not reviewed context budgets. Use
          // the normal deployment limits rather than guessing from the slug.
          toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
        };
      }),
    };
    providers.push(provider);
  }
  return {
    ...settings,
    antigravitySubscriptionModels: slugs,
    modelProvidersJson: JSON.stringify(providers),
  };
}

/**
 * The provider identity a model id resolves to, for workspace model-policy
 * evaluation — MUST agree with the real router (resolveTurnModel /
 * MultiProviderModelProvider) on every case:
 *   - `codex/<slug>` → the codex-subscription provider id, ALWAYS. With no
 *     active subscription the router fails loud (CodexSubscriptionUnavailableError),
 *     never the built-in — so attributing by prefix is exact even against BASE
 *     settings where the overlay provider is not injected.
 *   - a configured model id → its configuredModels providerId (registry or built-in).
 *   - anything else → the built-in id: an unknown id is the legacy
 *     resolveTurnModel-null fallback, which the built-in OpenAI/Azure client
 *     serves. A policy blocking the built-in must block this path too.
 */
export function policyProviderIdForModel(settings: Settings, modelId: string): string {
  const canonicalModelId = canonicalizeConfiguredModelId(settings, modelId);
  if (canonicalModelId.startsWith(CODEX_MODEL_ID_PREFIX)) {
    return CODEX_PROVIDER_ID;
  }
  if (canonicalModelId.startsWith(XAI_SUBSCRIPTION_MODEL_ID_PREFIX)) {
    return XAI_SUBSCRIPTION_PROVIDER_ID;
  }
  if (canonicalModelId.startsWith(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX))
    return ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID;
  // A `claude/` id the catalog does not resolve still names a Claude
  // subscription model, never the built-in fallback.
  if (canonicalModelId.startsWith(CLAUDE_SUBSCRIPTION_MODEL_ID_PREFIX)) {
    return CLAUDE_SUBSCRIPTION_PROVIDER_ID;
  }
  if (canonicalModelId.startsWith(WORKSPACE_GATEWAY_MODEL_ID_PREFIX)) {
    return WORKSPACE_GATEWAY_PROVIDER_ID;
  }
  if (canonicalModelId.startsWith(WORKSPACE_OPENROUTER_MODEL_ID_PREFIX)) {
    return WORKSPACE_OPENROUTER_PROVIDER_ID;
  }
  if (canonicalModelId.startsWith(WORKSPACE_OPPER_MODEL_ID_PREFIX)) {
    return WORKSPACE_OPPER_PROVIDER_ID;
  }
  const configured = configuredModels(settings).find((model) => model.id === canonicalModelId);
  return configured?.providerId ?? builtinProviderId(settings);
}

/**
 * Provider ids whose models are never paid with Opengeni credits: connected
 * subscriptions and workspace/organization-owned API keys. A model id under
 * one of these prefixes is attributed to its own payer even against BASE
 * settings, where the per-workspace overlay that defines it is not injected.
 */
const NON_CREDIT_POLICY_PROVIDER_IDS = new Set<string>([
  ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID,
  CODEX_PROVIDER_ID,
  XAI_SUBSCRIPTION_PROVIDER_ID,
  WORKSPACE_GATEWAY_PROVIDER_ID,
  ORGANIZATION_GATEWAY_PROVIDER_ID,
  WORKSPACE_OPENROUTER_PROVIDER_ID,
  ORGANIZATION_OPENROUTER_PROVIDER_ID,
  WORKSPACE_OPPER_PROVIDER_ID,
  ORGANIZATION_OPPER_PROVIDER_ID,
  ORGANIZATION_OPENAI_PROVIDER_ID,
  ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
  "workspace-anthropic",
  "organization-anthropic",
  "workspace-claude-subscription",
  "organization-claude-subscription",
  CLAUDE_SUBSCRIPTION_PROVIDER_ID,
]);

/**
 * Whether a model id spends Opengeni credits, for the workspace model
 * policy's credit switch. Never where the deployment bills no credits
 * (`creditBillingActive`). Otherwise it MUST agree with the cost the worker
 * bills (`ConfiguredModel.cost === "credits"`):
 *   - a configured model → its own cost class;
 *   - `codex/…`, `xai…/`, and workspace/organization connection ids → never;
 *   - anything else → the legacy built-in fallback, which the deployment pays
 *     and bills in credits unless the cost policy marks that exact id free.
 *     Failing closed here keeps an unknown id from slipping past a workspace
 *     that turned credits off.
 */
export function policyChargesCreditsForModel(settings: Settings, modelId: string): boolean {
  if (!creditBillingActive(settings)) return false;
  const canonicalModelId = canonicalizeConfiguredModelId(settings, modelId);
  const configured = configuredModels(settings).find((model) => model.id === canonicalModelId);
  if (configured) return configured.cost === "credits";
  if (canonicalModelId.startsWith(CODEX_MODEL_ID_PREFIX)) return false;
  if (canonicalModelId.startsWith(XAI_SUBSCRIPTION_MODEL_ID_PREFIX)) return false;
  if (canonicalModelId.startsWith(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX)) return false;
  if (isClaudeSubscriptionModelId(canonicalModelId)) return false;
  const slash = canonicalModelId.indexOf("/");
  const providerPrefix = slash > 0 ? canonicalModelId.slice(0, slash) : "";
  if (
    NON_CREDIT_POLICY_PROVIDER_IDS.has(providerPrefix) ||
    // A workspace's own direct model connections (`workspace-openai-<id>/…`)
    // and an organization's own OpenAI-compatible endpoints.
    isDirectModelProviderId(providerPrefix) ||
    providerPrefix.startsWith(ORGANIZATION_COMPATIBLE_PROVIDER_ID_PREFIX)
  ) {
    return false;
  }
  return (configuredModelCostPolicy(settings)[canonicalModelId] ?? "credits") === "credits";
}

/**
 * What a model may never cross to inherit an allowance from the model it
 * replaces: its provider route, who supplies the credential, who pays and
 * how, its cost class, and where it processes data (geography, deployment
 * type and regions).
 */
function policySuccessionBoundary(model: ConfiguredModel): string {
  return canonicalJson({
    providerId: model.providerId,
    credentialSource: model.credentialSource,
    billing: model.billing,
    cost: model.cost,
    geography: model.residency.geography,
    deploymentType: model.residency.deploymentType,
    regions: [...model.residency.regions].sort(),
  });
}

const POLICY_SUCCESSION_MAX_DEPTH = 64;
type PolicyPredecessorGraph = ReadonlyMap<string, readonly string[]>;
const policyPredecessorGraphs = new WeakMap<Settings, PolicyPredecessorGraph>();
// Requests resolve a new Settings object for the same catalog, so graphs are
// also kept by the content they were built from (a few recent catalogs).
const POLICY_PREDECESSOR_GRAPHS_BY_CONTENT_MAX = 8;
const policyPredecessorGraphsByContent = new Map<string, PolicyPredecessorGraph>();

function policyPredecessorGraph(settings: Settings): PolicyPredecessorGraph {
  const cached = policyPredecessorGraphs.get(settings);
  if (cached) return cached;
  let key: string | undefined;
  try {
    key = createHash("sha256").update(JSON.stringify(settings)).digest("hex");
  } catch {
    key = undefined;
  }
  let graph = key === undefined ? undefined : policyPredecessorGraphsByContent.get(key);
  if (!graph) {
    try {
      graph = buildPolicyPredecessorGraph(settings);
    } catch {
      graph = new Map();
    }
  }
  if (key !== undefined) {
    policyPredecessorGraphsByContent.delete(key);
    policyPredecessorGraphsByContent.set(key, graph);
    if (policyPredecessorGraphsByContent.size > POLICY_PREDECESSOR_GRAPHS_BY_CONTENT_MAX) {
      policyPredecessorGraphsByContent.delete(
        policyPredecessorGraphsByContent.keys().next().value!,
      );
    }
  }
  policyPredecessorGraphs.set(settings, graph);
  return graph;
}

/**
 * The catalog with every Codex model, retired ones included, so a chain from a
 * current model still reaches the older model a policy lists after that model
 * retires from new selection.
 */
function policySuccessionSettings(settings: Settings): Settings {
  if (settings.resolvedCodexModelsJson === undefined) return withCodexCatalogProvider(settings);
  const codexModels = memoizedSettingsJson(
    parseCodexCatalogModels,
    settings.resolvedCodexModelsJson,
  ).map((model) => ({ ...model, retired: false }));
  return withCodexCatalogProvider({
    ...settings,
    modelProvidersJson: JSON.stringify(
      parseModelProvidersJson(settings.modelProvidersJson).filter(
        (provider) => provider.id !== CODEX_PROVIDER_ID,
      ),
    ),
    resolvedCodexModelsJson: JSON.stringify(codexModels),
  });
}

function buildPolicyPredecessorGraph(settings: Settings): ReadonlyMap<string, readonly string[]> {
  const graphSettings = policySuccessionSettings(settings);
  const models = configuredModels(graphSettings);
  const byProvider = new Map<string, ConfiguredModel[]>();
  for (const model of models) {
    const group = byProvider.get(model.providerId);
    if (group) group.push(model);
    else byProvider.set(model.providerId, [model]);
  }
  // A reference names the model on the same provider by id, then alias, then
  // a unique upstream id. Anything else is ignored.
  const resolve = (providerId: string, reference: string): ConfiguredModel | undefined => {
    const candidates = byProvider.get(providerId) ?? [];
    const upstream = candidates.filter((model) => model.upstreamModelId === reference);
    return (
      candidates.find((model) => model.id === reference) ??
      candidates.find((model) => model.aliases.includes(reference)) ??
      (upstream.length === 1 ? upstream[0] : undefined)
    );
  };
  const direct = new Map<string, ConfiguredModel>();
  const addEdge = (providerId: string, id: string, supersedes: string) => {
    const model = resolve(providerId, id);
    const predecessor = resolve(providerId, supersedes);
    if (!model || !predecessor) return;
    if (policySuccessionBoundary(predecessor) !== policySuccessionBoundary(model)) return;
    direct.set(model.id, predecessor);
  };
  // The built-in public API declares this exact edge, not a family-wide rule.
  if (isBuiltinDirectOpenAi(settings)) {
    addEdge(builtinProviderId(settings), GPT63_ASTRA_SLUG, GPT63_ASTRA_PREDECESSOR);
  }
  for (const provider of configuredRegistryProviders(graphSettings)) {
    for (const declared of provider.models) {
      if (!declared.supersedes) continue;
      // A self-edge is kept: it is a cycle, so any chain reaching it allows nothing.
      addEdge(provider.id, declared.id, declared.supersedes);
    }
  }
  const graph = new Map<string, readonly string[]>();
  for (const modelId of direct.keys()) {
    const chain: string[] = [];
    const seen = new Set([modelId]);
    let next = direct.get(modelId);
    for (; next && !seen.has(next.id) && chain.length < POLICY_SUCCESSION_MAX_DEPTH;) {
      seen.add(next.id);
      chain.push(next.id);
      next = direct.get(next.id);
    }
    // A chain that reaches a cycle declares no real order, so it allows nothing.
    graph.set(modelId, next && seen.has(next.id) ? [] : chain);
  }
  return graph;
}

/**
 * The older models a model is a newer version of, nearest first, for a model
 * policy that includes newer models (`modelAllowlistAllows`). From explicit
 * built-in or catalog declarations, never guessed from ids. Each step
 * stays on the same provider route with the same credential source, billing,
 * cost class and residency (`policySuccessionBoundary`), so a policy never
 * widens to another provider, payer or region through it. Empty when the
 * catalog declares nothing, or when the catalog can't be read, so a policy
 * then matches exact ids only, as before.
 */
export function policyPredecessorIdsForModel(
  settings: Settings,
  modelId: string,
): readonly string[] {
  const graph = policyPredecessorGraph(settings);
  if (graph.size === 0) return [];
  const direct = graph.get(modelId);
  if (direct) return direct;
  try {
    return graph.get(canonicalizeConfiguredModelId(settings, modelId)) ?? [];
  } catch {
    return [];
  }
}

function resolvedExecutionLimits(
  settings: Settings,
  model: {
    contextWindowTokens?: number | undefined;
    effectiveContextWindowTokens?: number | undefined;
    autoCompactTokenLimit?: number | undefined;
    toolOutputTruncationTokens?: number | undefined;
  },
): ModelExecutionLimitsV1 {
  return {
    contextWindowTokens: model.contextWindowTokens ?? settings.contextWindowTokens,
    effectiveContextWindowTokens:
      model.effectiveContextWindowTokens ?? settings.contextEffectiveWindowTokens ?? null,
    autoCompactTokenLimit:
      model.autoCompactTokenLimit ?? settings.contextAutoCompactThresholdTokens ?? null,
    toolOutputTruncationTokens:
      model.toolOutputTruncationTokens ?? settings.modelToolOutputTruncationTokens ?? null,
  };
}

function finalizeConfiguredModel(
  settings: Settings,
  provider: ResolvedModelProvider,
  input: Omit<ConfiguredModel, "schemaVersion" | "definitionVersion" | "executionLimits" | "cost">,
): ConfiguredModel {
  const requestPolicy =
    provider.kind === "vercel-gateway-managed" ||
    provider.kind === "vercel-gateway-workspace" ||
    provider.kind === "vercel-gateway-organization"
      ? gatewayRequestPolicyForUpstreamModel(
          input.upstreamModelId,
          configuredGatewayCatalogModels(settings),
        )
      : undefined;
  const modelWithoutVersion: Omit<ConfiguredModel, "definitionVersion"> = {
    schemaVersion: 1,
    ...input,
    cost: configuredCostForModel(settings, input.id, input.credentialSource),
    ...(requestPolicy ? { requestPolicy } : {}),
    executionLimits: resolvedExecutionLimits(settings, input),
  };
  return {
    ...modelWithoutVersion,
    definitionVersion: definitionVersionFor(modelWithoutVersion, provider),
  };
}

function assertUniqueModelIdentities(models: ConfiguredModel[]): void {
  const canonicalOwners = new Map<string, string>();
  for (const model of models) {
    const previous = canonicalOwners.get(model.id);
    if (previous !== undefined) {
      throw new Error(
        `OPENGENI_MODEL_PROVIDERS_JSON model id ${JSON.stringify(model.id)} is declared by both ${previous} and ${model.providerId}`,
      );
    }
    canonicalOwners.set(model.id, model.providerId);
  }

  const acceptedInputs = new Map(canonicalOwners);
  for (const model of models) {
    const ownAliases = new Set<string>();
    for (const alias of model.aliases) {
      if (ownAliases.has(alias)) {
        throw new Error(
          `OPENGENI_MODEL_PROVIDERS_JSON model ${JSON.stringify(model.id)} contains duplicate alias ${JSON.stringify(alias)}`,
        );
      }
      ownAliases.add(alias);
      const previous = acceptedInputs.get(alias);
      if (previous !== undefined) {
        throw new Error(
          `OPENGENI_MODEL_PROVIDERS_JSON alias ${JSON.stringify(alias)} for model ${JSON.stringify(model.id)} collides with model/provider ${previous}`,
        );
      }
      acceptedInputs.set(alias, model.id);
    }
  }
}

/**
 * Every model a client may use, the built-in provider's models first
 * (configuredAllowedModels-from-openai, mapped to "responses" with
 * hostedWebSearch/contextWindow/reasoningEffort from the flat settings), then
 * each registry provider's models (label→id, hostedWebSearch/reasoningEffort
 * default false), with the default model moved first. An id declared by two
 * providers is an error (assertUniqueModelIdentities), never a silent choice.
 */
export const configuredModels: (settings: Settings) => readonly ConfiguredModel[] =
  derivedFromSettings(deriveConfiguredModels, bedrockModelsRevision);

function deriveConfiguredModels(settings: Settings): ConfiguredModel[] {
  const builtinId = builtinProviderId(settings);
  const builtinLabel = builtinProviderLabel(settings);
  const providers = configuredProviders(settings);
  const providerById = new Map(providers.map((provider) => [provider.id, provider]));
  const pricingSchedules = configuredModelPricingSchedules(settings);
  // The built-in (OpenAI/Azure) provider must NEVER claim a registry-namespaced
  // model id. The worker overwrites settings.openaiModel with the turn's model
  // (apps/worker agent-turn runSettings) — including a `codex/<slug>` id, or a
  // registry id like "accounts/fireworks/models/glm-5p2" — so without this
  // filter the built-in allow-list would emit a `{ id, providerId: <azure> }`
  // entry for it. When the registry or codex-subscription provider also
  // declares the id, that duplicate makes assertUniqueModelIdentities below
  // fail with "declared by both"; when no other provider declares it, the
  // built-in entry would ship the id to Azure as a deployment name (opaque
  // DeploymentNotFound 404). A `<provider>/<model>`-namespaced id (it
  // contains "/") that a registry actually owns is never a valid Azure/OpenAI
  // deployment name, and a `codex/`-prefixed id never is either — exclude both
  // from the built-in list. A BARE id a registry redeclares (e.g. "gpt-5.6-sol")
  // is left in place, and assertUniqueModelIdentities below then fails loud
  // ("declared by both") instead of silently choosing an owner. When
  // a codex/ id has NO codex provider injected (no active subscription) it then
  // resolves to nothing and getModel fails loud with
  // CodexSubscriptionUnavailableError instead of mis-routing to Azure.
  const parsedRegistry = configuredRegistryProviders(settings);
  const registryOwnedIds = new Set(
    parsedRegistry.flatMap((provider) => provider.models.map((model) => model.id)),
  );
  const registryAliases = new Set(
    parsedRegistry.flatMap((provider) => provider.models.flatMap((model) => model.aliases ?? [])),
  );
  const isRegistryNamespaced = (id: string): boolean =>
    id.startsWith(CODEX_MODEL_ID_PREFIX) ||
    id.startsWith(XAI_SUBSCRIPTION_MODEL_ID_PREFIX) ||
    id.startsWith(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX) ||
    // `bedrock/` ids belong to Bedrock (or a registry provider that lists
    // them); the built-in OpenAI provider never claims one.
    id.startsWith(BEDROCK_MODEL_ID_PREFIX) ||
    registryAliases.has(id) ||
    (id.includes("/") && registryOwnedIds.has(id));
  const builtinProvider = providerById.get(builtinId);
  if (!builtinProvider) {
    throw new Error(`Built-in model provider ${builtinId} is not configured`);
  }
  const out: ConfiguredModel[] = uniqueValues([
    settings.openaiModel,
    ...splitCsv(settings.openaiAllowedModels),
  ])
    .filter((id) => !isRegistryNamespaced(id))
    .map((id) => {
      const capabilities = {
        ...legacyModelCapabilities(settings, {
          reasoningEffort: true,
          hostedWebSearch: settings.webSearchEnabled,
          hostedImageGeneration: builtinHostedImageGenerationForModel(settings, id),
          vision: isReviewedGptVisionModel(id),
        }),
        ...(builtinPromptCachingForModel(id)
          ? { promptCaching: builtinPromptCachingForModel(id)! }
          : {}),
        latencyModes: builtinLatencyModesForModel(id, {
          ultrafast: isBuiltinDirectOpenAi(settings),
        }),
      };
      if (id === GPT63_ASTRA_SLUG && isBuiltinDirectOpenAi(settings)) {
        capabilities.reasoning = gpt63AstraReasoning(capabilities.reasoning);
        capabilities.structuredOutput = {
          upstream: "supported",
          runnable: true,
        };
        // Measured on the OpenAI API Responses route: audio input is accepted
        // in a message and inside a function call output. Only recording
        // excerpt tools use this declaration.
        capabilities.inputModalities = normalizeCapabilities({
          ...capabilities,
          inputModalities: [...capabilities.inputModalities, "audio"],
        }).inputModalities;
      }
      return finalizeConfiguredModel(
        settings,
        builtinProvider,
        applyLiveModelDefinition(
          settings,
          {
            id,
            aliases: [],
            label: productLabelForModelId(id),
            providerId: builtinId,
            providerLabel: builtinLabel,
            api: "responses" as const,
            upstreamModelId: id,
            deployment: { upstreamModelId: id, wireApi: "responses" },
            credentialSource: builtinProvider.credentialSource,
            billing: builtinProvider.billing,
            residency: builtinModelResidency(settings, id),
            capabilities,
            ...(pricingSchedules[id] === undefined ? {} : { pricing: pricingSchedules[id] }),
            ...builtinContextLimitsForModel(settings, id),
            toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
            reasoningEffort: capabilities.reasoning.runnable,
            hostedWebSearch: capabilities.hostedTools.webSearch.runnable,
          },
          {},
        ),
      );
    });
  for (const provider of parsedRegistry) {
    const providerLabel = provider.label ?? provider.id;
    const resolvedProvider = providerById.get(provider.id);
    if (!resolvedProvider) {
      throw new Error(`Registry model provider ${provider.id} is not configured`);
    }
    for (const model of provider.models) {
      const capabilities = model.capabilities
        ? normalizeCapabilities(model.capabilities)
        : legacyModelCapabilities(settings, {
            reasoningEffort: model.reasoningEffort ?? false,
            hostedWebSearch: model.hostedWebSearch ?? false,
          });
      const upstreamModelId = model.upstreamModelId ?? model.id;
      out.push(
        finalizeConfiguredModel(
          settings,
          resolvedProvider,
          applyLiveModelDefinition(
            settings,
            {
              id: model.id,
              aliases: [...(model.aliases ?? [])],
              label: model.label ?? productLabelForModelId(model.id),
              ...(model.logoUrl ? { logoUrl: model.logoUrl } : {}),
              ...(model.shortLabel ? { shortLabel: model.shortLabel } : {}),
              providerId: provider.id,
              providerLabel,
              api: provider.api,
              upstreamModelId,
              deployment: { upstreamModelId, wireApi: provider.api },
              credentialSource: resolvedProvider.credentialSource,
              billing: resolvedProvider.billing,
              residency: registryModelResidency(provider, {
                ...model,
                upstreamModelId,
              }),
              capabilities,
              ...(pricingSchedules[model.id] === undefined
                ? {}
                : { pricing: pricingSchedules[model.id] }),
              ...(model.contextWindowTokens === undefined
                ? {}
                : { contextWindowTokens: model.contextWindowTokens }),
              ...(model.effectiveContextWindowTokens === undefined
                ? {}
                : {
                    effectiveContextWindowTokens: model.effectiveContextWindowTokens,
                  }),
              ...(model.autoCompactTokenLimit === undefined
                ? {}
                : { autoCompactTokenLimit: model.autoCompactTokenLimit }),
              ...(model.toolOutputTruncationTokens === undefined
                ? {}
                : {
                    toolOutputTruncationTokens: model.toolOutputTruncationTokens,
                  }),
              reasoningEffort: capabilities.reasoning.runnable,
              hostedWebSearch: capabilities.hostedTools.webSearch.runnable,
              ...(model.hostedWebSearchContextSize === undefined
                ? {}
                : {
                    hostedWebSearchContextSize: model.hostedWebSearchContextSize,
                  }),
            },
            {
              maxOutputTokens: model.maxOutputTokens,
              claude: model.claude,
              definition: model.definition,
            },
          ),
        ),
      );
    }
  }
  assertUniqueModelIdentities(out);
  const defaultIndex = out.findIndex(
    (model) => model.id === settings.openaiModel || model.aliases.includes(settings.openaiModel),
  );
  return defaultIndex > 0
    ? [out[defaultIndex]!, ...out.slice(0, defaultIndex), ...out.slice(defaultIndex + 1)]
    : out;
}

/** Resolve a known canonical id or alias. Unknown strings are returned unchanged. */
export function canonicalizeConfiguredModelId(settings: Settings, modelId: string): string {
  const models = configuredModels(settings);
  const canonical = models.find((model) => model.id === modelId);
  if (canonical) {
    return canonical.id;
  }
  return models.find((model) => model.aliases.includes(modelId))?.id ?? modelId;
}

/**
 * Allowed model ids in selection order. Reimplemented on top of
 * configuredModels so it is the union of the built-in allow-list and every
 * registry provider's ids, de-duplicated. INVARIANT (existing callers + tests
 * depend on it): settings.openaiModel is always first, then the rest of the
 * openai allow-list, then registry ids.
 */
export function configuredAllowedModels(settings: Settings): string[] {
  return configuredModels(settings)
    .filter((model) => isModelAvailableForNewSelection(settings, model.id))
    .map((model) => model.id);
}

/** Retirement is selection metadata, never provider authority or executable identity. */
export function isModelAvailableForNewSelection(settings: Settings, modelId: string): boolean {
  if (!modelId.startsWith(CODEX_MODEL_ID_PREFIX) || settings.resolvedCodexModelsJson === undefined)
    return true;
  const models = memoizedSettingsJson(parseCodexCatalogModels, settings.resolvedCodexModelsJson);
  // A redirected id is an alias of its successor, so it follows that model.
  const model =
    models.find((candidate) => candidate.id === modelId) ??
    models.find((candidate) => candidate.aliases?.includes(modelId));
  return model !== undefined && !model.retired;
}

/** Called only with the durable policy installed for a claimed accepted attempt. */
export function settingsForAcceptedSubscriptionTurn(
  settings: Settings,
  policy: TurnExecutionPolicyV1,
  expected: {
    modelId: string;
    reasoningEffort: Settings["openaiReasoningEffort"];
    latencyMode?: LatencyMode;
  },
): Settings {
  const parsed = TurnExecutionPolicyV1.parse(policy);
  if (!parsed.productModelId.startsWith(CODEX_MODEL_ID_PREFIX)) return settings;
  if (!settings.codexSubscriptionEnabled) throw new Error("Codex subscription is disabled");
  const models =
    settings.resolvedCodexModelsJson === undefined
      ? []
      : memoizedSettingsJson(parseCodexCatalogModels, settings.resolvedCodexModelsJson);
  const retained = models.find((model) => model.id === parsed.productModelId && model.retired);
  if (!retained) {
    assertTurnExecutionPolicyMatchesConfigV1(settings, parsed, expected);
    return settings;
  }
  const { retired: _retired, ...model } = retained;
  // Use the existing fixed broker transport. Only this exact definition is added;
  // selection metadata remains retired in the original catalog JSON.
  const withoutCodex = {
    ...settings,
    modelProvidersJson: JSON.stringify(
      parseModelProvidersJson(settings.modelProvidersJson).filter(
        (provider) => provider.id !== CODEX_PROVIDER_ID,
      ),
    ),
  };
  const providerSettings = withCodexCatalogProvider({
    ...withoutCodex,
    resolvedCodexModelsJson: JSON.stringify([model]),
  });
  const retainedProvider = parseModelProvidersJson(providerSettings.modelProvidersJson).find(
    (provider) => provider.id === CODEX_PROVIDER_ID,
  )!;
  const providers = parseModelProvidersJson(settings.modelProvidersJson);
  const current = providers.find((provider) => provider.id === CODEX_PROVIDER_ID);
  const restored = {
    ...settings,
    modelProvidersJson: JSON.stringify([
      ...providers.filter((provider) => provider.id !== CODEX_PROVIDER_ID),
      {
        ...retainedProvider,
        models: [
          ...(current?.models ?? []).filter((candidate) => candidate.id !== model.id),
          model,
        ],
      },
    ]),
  };
  assertTurnExecutionPolicyMatchesConfigV1(restored, parsed, expected);
  return restored;
}

/**
 * Resolve a model string to the provider that serves it and its configured
 * shape. Returns undefined when the id is not exposed (built-in allow-list nor
 * any registry provider), so the runtime can fall back to the legacy global
 * client path.
 */
export function resolveModelProvider(
  settings: Settings,
  modelId: string,
): { provider: ResolvedModelProvider; model: ConfiguredModel } | undefined {
  // Canonical ids take precedence over aliases.
  const models = configuredModels(settings);
  const model =
    models.find((candidate) => candidate.id === modelId) ??
    models.find((candidate) => candidate.aliases.includes(modelId));
  if (!model) {
    return undefined;
  }
  const provider = configuredProviders(settings).find(
    (candidate) => candidate.id === model.providerId,
  );
  if (!provider) {
    return undefined;
  }
  // The catalog is shared; the caller gets a model of its own.
  return { provider, model: copyPlainData(model, new Map(), false) as ConfiguredModel };
}

export type ResolveTurnExecutionPolicyV1Input = {
  /** Effective persisted turn model. Aliases are accepted and canonicalized. */
  modelId: string;
  /** Exact caller-supplied input before canonicalization, only for explicit switches. */
  requestedModelId: string | null;
  modelSource: TurnExecutionModelSourceV1;
  reasoningEffort: Settings["openaiReasoningEffort"];
  reasoningSource: TurnExecutionReasoningSourceV1;
  latencyMode?: LatencyMode;
  latencyModeSource?: TurnExecutionLatencyModeSourceV1;
};

function settingsForTurnExecutionPolicy(settings: Settings, modelId: string): Settings {
  if (
    settings.antigravitySubscriptionEnabled &&
    modelId.startsWith(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX)
  ) {
    return configuredProviders(settings).some(
      (provider) => provider.kind === "antigravity-subscription",
    )
      ? settings
      : withAntigravitySubscriptionCatalogProvider(settings);
  }
  if (settings.codexSubscriptionEnabled && modelId.startsWith(CODEX_MODEL_ID_PREFIX)) {
    return withCodexCatalogProvider(settings);
  }
  if (
    settings.supergrokSubscriptionEnabled &&
    modelId.startsWith(XAI_SUBSCRIPTION_MODEL_ID_PREFIX)
  ) {
    return withXaiSubscriptionCatalogProvider(settings);
  }
  if (modelId.startsWith(WORKSPACE_GATEWAY_MODEL_ID_PREFIX)) {
    // API/worker workspace boundaries may already have overlaid durable custom
    // rows and, at execution time, the decrypted workspace key. Re-applying an
    // empty static overlay would silently discard both. Only synthesize the
    // curated fallback when this exact model is not already executable.
    if (resolveModelProvider(settings, modelId)) {
      return settings;
    }
    return withWorkspaceGatewayCatalogProvider(settings);
  }
  if (modelId.startsWith(WORKSPACE_OPENROUTER_MODEL_ID_PREFIX)) {
    if (resolveModelProvider(settings, modelId)) {
      return settings;
    }
    return withWorkspaceOpenRouterCatalogProvider(settings);
  }
  if (modelId.startsWith(ORGANIZATION_GATEWAY_MODEL_ID_PREFIX)) {
    return resolveModelProvider(settings, modelId)
      ? settings
      : withOrganizationGatewayCatalogProvider(settings);
  }
  if (modelId.startsWith(ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX)) {
    return resolveModelProvider(settings, modelId)
      ? settings
      : withOrganizationOpenRouterCatalogProvider(settings);
  }
  if (modelId.startsWith(WORKSPACE_OPPER_MODEL_ID_PREFIX)) {
    return resolveModelProvider(settings, modelId)
      ? settings
      : withWorkspaceOpperCatalogProvider(settings);
  }
  if (modelId.startsWith(ORGANIZATION_OPPER_MODEL_ID_PREFIX)) {
    return resolveModelProvider(settings, modelId)
      ? settings
      : withOrganizationOpperCatalogProvider(settings);
  }
  // Organization OpenAI and Azure OpenAI have no secret-free fallback: each
  // provider exists only with the organization's own curated models, which
  // the workspace boundary overlays. Without them the model stays unresolved.
  return settings;
}

/**
 * Resolve the static catalog identity used by an accepted turn. Subscription
 * overlays contain no account or bearer and do not prove connection readiness;
 * callers must keep their live credential/readiness gate authoritative.
 */
export function resolveModelProviderForTurn(
  settings: Settings,
  modelId: string,
): ReturnType<typeof resolveModelProvider> {
  const catalogSettings = settingsForTurnExecutionPolicy(settings, modelId);
  return resolveModelProvider(
    catalogSettings,
    canonicalizeConfiguredModelId(catalogSettings, modelId),
  );
}

/**
 * The requested model cannot start new work: it is retired from new selection
 * or absent from the configured catalog. Callers that own a durable refusal
 * (for example a scheduled occurrence) record it instead of failing blindly.
 * `code` is the stable `turn.failed` code for a turn refused this way; the
 * message text is unchanged, as clients still recognise it.
 */
export class TurnExecutionPolicyModelUnavailableError extends Error {
  readonly code = "model_unavailable";

  constructor(
    message: string,
    /** The refused model, for attribution only (never shown). */
    readonly modelId?: string,
  ) {
    super(message);
    this.name = "TurnExecutionPolicyModelUnavailableError";
  }
}

/**
 * Build a trusted, secret-safe execution policy from the normalized catalog.
 * The Codex overlay here contains static product/provider identity only; it
 * neither proves readiness nor chooses, decrypts, leases, or exposes an account.
 */
export function resolveTurnExecutionPolicyV1(
  settings: Settings,
  input: ResolveTurnExecutionPolicyV1Input,
): TurnExecutionPolicyV1 {
  const catalogSettings = settingsForTurnExecutionPolicy(settings, input.modelId);
  const productModelId = canonicalizeConfiguredModelId(catalogSettings, input.modelId);
  if (!isModelAvailableForNewSelection(catalogSettings, productModelId)) {
    throw new TurnExecutionPolicyModelUnavailableError(
      "Turn execution policy model is retired from new selection",
      input.modelId,
    );
  }
  const resolved = resolveModelProvider(catalogSettings, productModelId);
  if (!resolved) {
    throw new TurnExecutionPolicyModelUnavailableError(
      "Turn execution policy model is not present in the configured catalog",
      input.modelId,
    );
  }
  if (
    input.requestedModelId !== null &&
    canonicalizeConfiguredModelId(catalogSettings, input.requestedModelId) !== productModelId
  ) {
    throw new Error("Turn execution policy requested model does not canonicalize to its product");
  }
  const latencyMode = LatencyMode.parse(input.latencyMode ?? "standard");
  const latencyModeSource = input.latencyModeSource ?? "deployment";
  assertLatencyModeRunnable(catalogSettings, productModelId, latencyMode);
  return TurnExecutionPolicyV1.parse({
    schemaVersion: 1,
    productModelId,
    requestedModelId: input.requestedModelId,
    modelSource: input.modelSource,
    reasoningEffort: input.reasoningEffort,
    reasoningSource: input.reasoningSource,
    latencyMode,
    latencyModeSource,
    providerId: resolved.provider.id,
    upstreamModelId: resolved.model.upstreamModelId,
    wireApi: resolved.model.api,
    credentialSource: resolved.model.credentialSource,
    billing: resolved.model.billing,
    definitionVersion: resolved.model.definitionVersion,
  });
}

/** Explicit accepted execution identity matches, but its definition digest differs. */
export class TurnExecutionPolicyDefinitionMismatchError extends Error {
  readonly code = "turn_execution_policy_definition_mismatch";

  constructor() {
    super("Turn execution policy does not match the current provider definition");
    this.name = "TurnExecutionPolicyDefinitionMismatchError";
  }
}

/**
 * Parse-time validation lives in @opengeni/contracts; this verifier binds a
 * serving snapshot to its executable definition and mapped reasoning. This
 * does not activate placement or replace the immutable accepted-turn policy.
 */
export function assertTurnServingPolicyMatchesConfigV1(
  settings: Settings,
  revision: TurnServingPolicyV1,
  acceptedPolicy: TurnExecutionPolicyV1,
): ReturnType<typeof assertTurnExecutionPolicyMatchesConfigV1> {
  if (!settings.subscriptionCrossProviderFailoverEnabled)
    throw new Error("Subscription model failover is disabled");
  if (TurnExecutionPolicyV1.parse(acceptedPolicy).credentialRestriction !== undefined) {
    throw new Error("Restricted accepted policies cannot switch");
  }
  const { policy } = TurnServingPolicyV1.parse(revision);
  // Verify the SERVING definition and mapped level, never compare with the
  // accepted model or mutate that immutable admission/authority snapshot.
  try {
    return assertTurnExecutionPolicyMatchesConfigV1(settings, policy, {
      modelId: policy.productModelId,
      reasoningEffort: policy.reasoningEffort,
      latencyMode: policy.latencyMode,
    });
  } catch (error) {
    // A missing failover model is not the chat's model leaving the catalog:
    // keep it the plain error, not a `model_unavailable` refusal.
    if (error instanceof TurnExecutionPolicyModelUnavailableError) {
      throw new Error(error.message, { cause: error });
    }
    throw error;
  }
}

/** Bind an accepted snapshot to the current definition and exact turn row.
 * Non-additive executable drift fails before a provider or compaction call.
 */
export function assertTurnExecutionPolicyMatchesConfigV1(
  settings: Settings,
  policy: TurnExecutionPolicyV1,
  expected: {
    modelId: string;
    reasoningEffort: Settings["openaiReasoningEffort"];
    latencyMode?: LatencyMode;
  },
): {
  policy: TurnExecutionPolicyV1;
  provider: ResolvedModelProvider;
  model: ConfiguredModel;
} {
  const parsed = TurnExecutionPolicyV1.parse(policy);
  const catalogSettings = settingsForTurnExecutionPolicy(settings, parsed.productModelId);
  const canonicalExpectedModel = canonicalizeConfiguredModelId(catalogSettings, expected.modelId);
  const expectedLatencyMode = expected.latencyMode ?? parsed.latencyMode;
  // A Claude subscription policy may name its model in any id form (an older
  // or newer release accepted it); every form is the same model.
  const claudeForms =
    isClaudeSubscriptionProviderId(parsed.providerId) &&
    isClaudeSubscriptionModelId(parsed.productModelId);
  const isAcceptedProductModel = (modelId: string) =>
    modelId === parsed.productModelId ||
    (claudeForms && sameModelId(modelId, parsed.productModelId));
  if (
    !isAcceptedProductModel(canonicalExpectedModel) ||
    parsed.reasoningEffort !== expected.reasoningEffort ||
    parsed.latencyMode !== expectedLatencyMode
  ) {
    throw new Error(
      "Turn execution policy does not match the accepted turn model/reasoning/latency",
    );
  }
  const executable = resolveModelProvider(catalogSettings, parsed.productModelId);
  if (!executable) {
    throw new TurnExecutionPolicyModelUnavailableError(
      "Turn execution policy model is no longer configured",
      parsed.productModelId,
    );
  }
  // After the model check: a removed model runs only the standard mode, which
  // would otherwise misreport its removal as an unrunnable latency mode.
  assertLatencyModeRunnable(catalogSettings, parsed.productModelId, parsed.latencyMode);
  if (
    parsed.requestedModelId !== null &&
    !isAcceptedProductModel(canonicalizeConfiguredModelId(catalogSettings, parsed.requestedModelId))
  ) {
    throw new Error("Turn execution policy requested model does not match its product model");
  }
  // The definition the policy froze, in the policy's own id form.
  const resolved = claudeForms
    ? claudeSubscriptionPolicyForm(executable, parsed.productModelId, parsed.providerId)
    : executable;
  // The individual-account cutover corrects subscription accounting labels.
  // Preserve an already accepted legacy policy only if its complete original
  // executable digest matches, accounting for the inline output default rollout.
  const legacyClaudeScope =
    resolved.provider.kind === "claude-subscription-workspace"
      ? "workspace"
      : resolved.provider.kind === "claude-subscription-organization"
        ? "organization"
        : null;
  let legacyOutputDefinition: ConfiguredModel | null | undefined;
  const matchesBeforeOutputLimitRollout = (match: (model: ConfiguredModel) => boolean) => {
    if (legacyOutputDefinition === undefined) {
      legacyOutputDefinition = preLosslessToolOutputDefinition(resolved.model, resolved.provider);
    }
    return legacyOutputDefinition !== null && match(legacyOutputDefinition);
  };
  const matchesLegacyClaudeAccountingDigest = (model: ConfiguredModel) =>
    parsed.definitionVersion ===
    definitionVersionFor(
      {
        ...model,
        credentialSource: parsed.credentialSource,
        billing: parsed.billing,
      },
      resolved.provider,
      { includeAutoCompactTokenLimit: true },
    );
  const legacyClaudeAccountingMatches =
    legacyClaudeScope !== null &&
    parsed.providerId === resolved.provider.id &&
    parsed.upstreamModelId === resolved.model.upstreamModelId &&
    parsed.wireApi === resolved.model.api &&
    canonicalJson(parsed.credentialSource) ===
      canonicalJson({
        kind: `${legacyClaudeScope}_connection`,
        mechanism: "api_key",
      }) &&
    canonicalJson(parsed.billing) ===
      canonicalJson({
        upstreamPayer: legacyClaudeScope,
        metering: "external",
      }) &&
    (matchesLegacyClaudeAccountingDigest(resolved.model) ||
      matchesBeforeOutputLimitRollout(matchesLegacyClaudeAccountingDigest));
  // wireProfile was added to the definition digest after policies already
  // existed in durable in-flight turns. An omitted profile meant exactly
  // "openai", so accept that one legacy digest only; Azure and every other
  // executable-definition change remain fail-closed. A model whose structured
  // output was enabled after acceptance is also checked in its one
  // pre-enablement form.
  const matchesDefinition = (model: ConfiguredModel) =>
    acceptedDefinitionVersionMatches(model, resolved.provider, parsed);
  const definitionVersionMatches =
    matchesDefinition(resolved.model) ||
    matchesUncappedAstraDefinition(catalogSettings, resolved.model, resolved.provider, parsed) ||
    matchesBeforeOutputLimitRollout(matchesDefinition);
  const identityMismatched =
    parsed.providerId !== resolved.provider.id ||
    parsed.upstreamModelId !== resolved.model.upstreamModelId ||
    parsed.wireApi !== resolved.model.api ||
    canonicalJson(parsed.credentialSource) !== canonicalJson(resolved.model.credentialSource) ||
    canonicalJson(parsed.billing) !== canonicalJson(resolved.model.billing);
  // Identity/source changes must never enter a rollout-retry classification,
  // even when their definition digest also differs.
  if (identityMismatched && !legacyClaudeAccountingMatches) {
    throw new Error("Turn execution policy does not match the current provider definition");
  }
  if (!definitionVersionMatches && !legacyClaudeAccountingMatches) {
    throw new TurnExecutionPolicyDefinitionMismatchError();
  }
  const accepted = configuredModelForAcceptedTurnExecutionPolicy(
    resolved.model,
    resolved.provider,
    parsed,
  );
  return {
    policy: parsed,
    provider: executable.provider,
    model:
      resolved === executable
        ? accepted
        : {
            ...accepted,
            id: executable.model.id,
            aliases: executable.model.aliases,
            providerId: executable.model.providerId,
            providerLabel: executable.model.providerLabel,
          },
  };
}

/** The registry kind of each Claude subscription provider id form. */
function claudeSubscriptionProviderKind(providerId: string): RegistryProviderKind {
  return providerId === LEGACY_WORKSPACE_CLAUDE_SUBSCRIPTION_PROVIDER_ID
    ? "claude-subscription-workspace"
    : providerId === LEGACY_ORGANIZATION_CLAUDE_SUBSCRIPTION_PROVIDER_ID
      ? "claude-subscription-organization"
      : "claude-subscription";
}

/**
 * A configured Claude subscription model restated in another id form (the
 * model id, provider id and registry kind an accepted policy names). Every
 * form shares the same executable definition, so a policy accepted under
 * one form verifies against the model configured under another; nothing
 * else of the definition changes.
 */
function claudeSubscriptionPolicyForm(
  resolved: { provider: ResolvedModelProvider; model: ConfiguredModel },
  modelId: string,
  providerId: string,
): { provider: ResolvedModelProvider; model: ConfiguredModel } {
  if (
    !isClaudeSubscriptionProviderId(resolved.provider.id) ||
    (resolved.model.id === modelId && resolved.provider.id === providerId)
  ) {
    return resolved;
  }
  const provider = {
    ...resolved.provider,
    id: providerId,
    kind: claudeSubscriptionProviderKind(providerId),
  };
  const { definitionVersion: _definitionVersion, ...model } = resolved.model;
  const restated = { ...model, id: modelId, providerId, aliases: [] };
  return {
    provider,
    model: {
      ...restated,
      definitionVersion: definitionVersionFor(restated, provider),
    },
  };
}

/**
 * Azure list prices of the Standard deployment types, relative to Global
 * Standard, in basis points, by base model and data zone. Global Standard is
 * the catalogue rate for every model listed here (the same rate as the
 * OpenAI API list price), so a Global deployment is priced at the catalogue
 * rate unchanged.
 *
 * Reviewed 2026-12-09 against the Azure Retail Prices API
 * (https://prices.azure.com/api/retail/prices, serviceName 'Foundry Models',
 * products "Azure OpenAI GPT6", "Azure OpenAI GPT5" and "Azure OpenAI
 * Embedding"; the same meters as
 * https://azure.microsoft.com/pricing/details/cognitive-services/openai-service/).
 * Every Standard "DZ" meter is its "Gl" meter times the factor below, for
 * input, cached input, cache writes and output alike, in both the short and
 * long context tiers. The US data zone is +10% for every model. The EU data
 * zone is +20% for the GPT-6 family and +10% for GPT-5.6 and the embedding
 * models.
 *
 * Not listed means not verified, and an unverified price stays unknown
 * rather than borrowing another one:
 * - Regional Standard: Azure publishes no Regional meter for these chat
 *   models, and the embedding models' Regional price differs by region.
 * - Data zones other than the US and the EU (the residency record has no
 *   finer geography than `other`).
 */
const AZURE_GPT6_DATA_ZONE_BPS = Object.freeze({ us: 11_000, eu: 12_000 });
const AZURE_DATA_ZONE_TEN_PERCENT_BPS = Object.freeze({
  us: 11_000,
  eu: 11_000,
});
export const reviewedAzureDataZonePriceBps: Readonly<
  Record<string, Readonly<Partial<Record<"us" | "eu", number>>>>
> = Object.freeze({
  "gpt-6-astra": AZURE_GPT6_DATA_ZONE_BPS,
  "gpt-6-luna": AZURE_GPT6_DATA_ZONE_BPS,
  "gpt-6-sol": AZURE_GPT6_DATA_ZONE_BPS,
  "gpt-6.1-sol": AZURE_GPT6_DATA_ZONE_BPS,
  "gpt-6.1-terra": AZURE_GPT6_DATA_ZONE_BPS,
  "gpt-6.2-astra": AZURE_GPT6_DATA_ZONE_BPS,
  "gpt-6.2-sol": AZURE_GPT6_DATA_ZONE_BPS,
  "gpt-5.6-luna": AZURE_DATA_ZONE_TEN_PERCENT_BPS,
  "gpt-5.6-sol": AZURE_DATA_ZONE_TEN_PERCENT_BPS,
  "gpt-5.6-terra": AZURE_DATA_ZONE_TEN_PERCENT_BPS,
  "text-embedding-3-large": AZURE_DATA_ZONE_TEN_PERCENT_BPS,
  "text-embedding-3-small": AZURE_DATA_ZONE_TEN_PERCENT_BPS,
});

/**
 * The price of an Azure deployment of `baseModelId` relative to its Global
 * Standard catalogue rate, in basis points, from the deployment type its
 * residency record declares; null when that price is not verified.
 *
 * The default is explicit: an Azure deployment that declares no deployment
 * type (`unknown`) is priced as Global Standard, the deployment type Azure
 * creates by default and its lowest Standard rate. Declare the type
 * (`OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON` for built-in models, the
 * provider's or model's `residency` for registry providers) to price a Data
 * Zone or Regional deployment by its own rate.
 */
export function azureDeploymentPriceBps(
  baseModelId: string,
  residency: Pick<ModelResidencyV1, "deploymentType" | "geography">,
): number | null {
  // The public OpenAI rate is verified, but no Microsoft SKU rate is reviewed.
  // Do not assume even Global Standard matches; an explicit price still wins.
  if (baseModelId === GPT63_ASTRA_SLUG) return null;
  switch (residency.deploymentType) {
    case "azure_global":
    case "unknown":
      return 10_000;
    case "azure_data_zone": {
      const zone =
        residency.geography === "us" || residency.geography === "eu" ? residency.geography : null;
      return zone ? (reviewedAzureDataZonePriceBps[baseModelId]?.[zone] ?? null) : null;
    }
    default:
      // Regional Standard, and any non-Azure type on an Azure route.
      return null;
  }
}

function scaledModelPricing(pricing: ModelPricing, bps: number): ModelPricing {
  const scale = (micros: number) => Math.round((micros * bps) / 10_000);
  return {
    ...pricing,
    inputMicrosPerMillionTokens: scale(pricing.inputMicrosPerMillionTokens),
    ...(pricing.cachedInputMicrosPerMillionTokens === undefined
      ? {}
      : {
          cachedInputMicrosPerMillionTokens: scale(pricing.cachedInputMicrosPerMillionTokens),
        }),
    ...(pricing.cacheWriteMicrosPerMillionTokens === undefined
      ? {}
      : {
          cacheWriteMicrosPerMillionTokens: scale(pricing.cacheWriteMicrosPerMillionTokens),
        }),
    outputMicrosPerMillionTokens: scale(pricing.outputMicrosPerMillionTokens),
  };
}

/** A connected deployment's declared type, in the residency record's terms. */
function connectedAzureDeploymentType(
  deployment: ConnectedModelAzureDeployment,
): Pick<ModelResidencyV1, "deploymentType" | "geography"> {
  switch (deployment) {
    case "global":
      return { deploymentType: "azure_global", geography: "global" };
    case "data_zone_us":
      return { deploymentType: "azure_data_zone", geography: "us" };
    case "data_zone_eu":
      return { deploymentType: "azure_data_zone", geography: "eu" };
    case "regional":
      return { deploymentType: "azure_regional", geography: "unknown" };
  }
}

/**
 * Whether an Azure deployment priced from `modelId` under `deployment` has a
 * known rate: the operator's own explicit rate for that model, or a reviewed
 * Azure price for that deployment type.
 */
export function connectedAzureDeploymentPriceKnown(
  settings: Settings,
  modelId: string,
  deployment: ConnectedModelAzureDeployment,
): boolean {
  if (parseModelPricingJson(settings.modelPricingJson)[modelId] !== undefined) return true;
  return azureDeploymentPriceBps(modelId, connectedAzureDeploymentType(deployment)) !== null;
}

type AzureCatalogueBasis = {
  /** The catalogue model whose Global Standard rate the model's rate is. */
  modelId: string;
  /** A connected deployment's own declared type, which wins over residency. */
  azureDeployment?: ConnectedModelAzureDeployment | null | undefined;
};

function scaledModelPricingSchedule(
  schedule: ModelPricingScheduleV1,
  bps: number,
): ModelPricingScheduleV1 {
  if (bps === 10_000) return schedule;
  return {
    ...schedule,
    default: scaledModelPricing(schedule.default, bps),
    ...(schedule.inputTokenTiers
      ? {
          inputTokenTiers: schedule.inputTokenTiers.map((tier) => ({
            ...tier,
            pricing: scaledModelPricing(tier.pricing, bps),
          })),
        }
      : {}),
  };
}

/** Prices by model id, shared by every caller of the same settings. */
type ModelPricingSchedules = Readonly<Record<string, ModelPricingScheduleV1>>;

/**
 * Re-prices the Azure-served models of `schedules` whose rate is a catalogue
 * model's Global Standard rate at the rate of the deployment type that serves
 * them. `catalogueBasis` names the catalogue model a model's rate came from,
 * or null when the rate is the operator's or admin's own (an explicit rate
 * already is that deployment's price and is never changed). A model whose
 * deployment-type price is not verified loses its rate: its usage has no
 * estimate instead of the wrong one.
 *
 * Pricing only. A built-in model's definition keeps its catalogue schedule;
 * the deployment type that changes the price is already part of a declared
 * model's definition version, so accepted turns keep running unchanged.
 */
function withAzureDeploymentPricing(
  settings: Settings,
  schedules: ModelPricingSchedules,
  catalogueBasis: (model: ConfiguredModel) => AzureCatalogueBasis | null,
): Record<string, ModelPricingScheduleV1> {
  const azureProviders = new Set(
    configuredProviders(settings)
      .filter((provider) => provider.wireProfile === "azure-openai")
      .map((provider) => provider.id),
  );
  if (azureProviders.size === 0) return { ...schedules };
  const served = { ...schedules };
  for (const model of configuredModels(settings)) {
    if (!azureProviders.has(model.providerId)) continue;
    const schedule = served[model.id];
    const basis = schedule ? catalogueBasis(model) : null;
    if (!schedule || basis === null) continue;
    const bps = azureDeploymentPriceBps(
      basis.modelId,
      basis.azureDeployment ? connectedAzureDeploymentType(basis.azureDeployment) : model.residency,
    );
    if (bps === null) delete served[model.id];
    else served[model.id] = scaledModelPricingSchedule(schedule, bps);
  }
  return served;
}

function registryModelsById(
  settings: Settings,
): Map<string, InternalRegistryProvider["models"][number]> {
  return new Map(
    configuredRegistryProviders(settings).flatMap((provider) =>
      provider.models.map((model) => [model.id, model] as const),
    ),
  );
}

/**
 * The pricing schedules usage is charged and estimated with: the configured
 * schedules, with every Azure deployment priced by its deployment type (see
 * `azureDeploymentPriceBps`). `configuredModelPricingSchedules` stays the
 * catalogue/definition view.
 */
export const servedModelPricingSchedules: (settings: Settings) => ModelPricingSchedules =
  derivedFromSettings(deriveServedModelPricingSchedules, bedrockModelsRevision);

function deriveServedModelPricingSchedules(
  settings: Settings,
): Record<string, ModelPricingScheduleV1> {
  const schedules = configuredModelPricingSchedules(settings);
  const explicit = parseModelPricingJson(settings.modelPricingJson);
  const registry = registryModelsById(settings);
  return withAzureDeploymentPricing(settings, schedules, (model) => {
    if (explicit[model.id] !== undefined || registry.get(model.id)?.pricing) return null;
    return defaultModelPricing[model.id] !== undefined ? { modelId: model.id } : null;
  });
}

/**
 * Effective per-model pricing schedules. Merge order (later wins): built-in
 * flat defaults → registry model flat/scheduled pricing → explicit
 * OPENGENI_MODEL_PRICING_JSON. Explicit entries may be legacy flat prices or a
 * complete schedule, and always replace the lower-precedence schedule.
 */
export const configuredModelPricingSchedules: (settings: Settings) => ModelPricingSchedules =
  derivedFromSettings(deriveConfiguredModelPricingSchedules, bedrockModelsRevision);

function deriveConfiguredModelPricingSchedules(
  settings: Settings,
): Record<string, ModelPricingScheduleV1> {
  const defaults = Object.fromEntries(
    Object.entries(defaultModelPricing).map(([model, pricing]) => [
      model,
      normalizeModelPricingSchedule(pricing),
    ]),
  );
  const registry: Record<string, ModelPricingScheduleV1> = {};
  // A live catalog definition's price wins over every other source.
  const live: Record<string, ModelPricingScheduleV1> = {};
  const definitions = configuredModelDefinitions(settings);
  const hasDefinitions = Object.keys(definitions).length > 0;
  for (const provider of configuredRegistryProviders(settings)) {
    for (const model of provider.models) {
      if (model.pricing) {
        registry[model.id] = normalizeModelPricingSchedule(model.pricing);
      }
      // A product-id definition prices that model; a `claude/<upstream>`
      // definition's price is the model's list price on every Claude route
      // (reviewedProviderModelPricing), as a compiled Claude price is.
      const pricing =
        hasDefinitions && Object.hasOwn(definitions, model.id)
          ? definitions[model.id]?.pricing
          : undefined;
      if (pricing) live[model.id] = normalizeModelPricingSchedule(pricing);
    }
  }
  if (hasDefinitions)
    for (const id of uniqueValues([
      settings.openaiModel,
      ...splitCsv(settings.openaiAllowedModels),
    ])) {
      const pricing = Object.hasOwn(definitions, id) ? definitions[id]?.pricing : undefined;
      if (pricing && live[id] === undefined) live[id] = normalizeModelPricingSchedule(pricing);
    }
  const configured = Object.fromEntries(
    Object.entries(parseModelPricingJson(settings.modelPricingJson)).map(([model, pricing]) => [
      model,
      normalizeModelPricingSchedule(pricing),
    ]),
  );
  return {
    ...defaults,
    ...registry,
    ...configured,
    ...live,
  };
}

/**
 * Insights list-price metadata, including reviewed namespaced provider routes.
 * Kept separate from debit/catalog pricing: adding a comparison must not change
 * an accepted turn's frozen execution-definition hash or payer classification.
 * Inline registry and explicit product-ID prices always win over projections.
 */
export const configuredModelListPricingSchedules: (settings: Settings) => ModelPricingSchedules =
  derivedFromSettings(deriveConfiguredModelListPricingSchedules, bedrockModelsRevision);

function deriveConfiguredModelListPricingSchedules(
  settings: Settings,
): Record<string, ModelPricingScheduleV1> {
  const prices = { ...configuredModelPricingSchedules(settings) };
  const configured = Object.fromEntries(
    Object.entries(parseModelPricingJson(settings.modelPricingJson)).map(([model, pricing]) => [
      model,
      normalizeModelPricingSchedule(pricing),
    ]),
  );
  // Bare new IDs need the actual configured public OpenAI route, not merely a
  // familiar model name. Azure/custom endpoints do not inherit these API rates.
  if (
    settings.openaiProvider === "openai" &&
    isDirectOpenAiApiBaseUrl(settings.openaiBaseUrl ?? "https://api.openai.com/v1")
  ) {
    for (const model of configuredModels(settings)) {
      if (
        model.providerId !== builtinProviderId(settings) ||
        !model.upstreamModelId.startsWith("gpt-") ||
        prices[model.id] !== undefined
      )
        continue;
      const reviewed = reviewedModelListPricing[model.upstreamModelId];
      if (reviewed) prices[model.id] = reviewed;
    }
  }
  for (const provider of configuredRegistryProviders(settings)) {
    for (const model of provider.models) {
      if (prices[model.id] !== undefined) continue;
      const reviewed = reviewedProviderModelPricing(settings, provider, model, configured);
      if (reviewed) prices[model.id] = reviewed;
    }
  }
  // An Azure deployment priced from a catalogue model (a built-in model's
  // default rate, or a connected deployment's base model) is priced by its
  // deployment type. Explicit rates are that deployment's own price.
  const registry = registryModelsById(settings);
  const builtinId = builtinProviderId(settings);
  const served = withAzureDeploymentPricing(settings, prices, (model) => {
    const entry = registry.get(model.id);
    if (configured[model.id] !== undefined || entry?.pricing) return null;
    if (model.providerId !== builtinId) {
      if (!entry || entry.listPricing || !entry.listPricingModelId) return null;
      return configured[entry.listPricingModelId] === undefined
        ? {
            modelId: entry.listPricingModelId,
            azureDeployment: entry.listPricingAzureDeployment,
          }
        : null;
    }
    return defaultModelPricing[model.id] !== undefined ||
      reviewedModelListPricing[model.id] !== undefined
      ? { modelId: model.id }
      : null;
  });
  return withOrganizationDeploymentModelListPrices(settings, served, configured);
}

/** Whether a model is the deployment's own: its built-in route or a deployment registry provider. */
function deploymentConfiguredModel(
  providers: ReadonlyMap<string, ResolvedModelProvider>,
  model: ConfiguredModel,
): ResolvedModelProvider | null {
  const provider = providers.get(model.providerId);
  return provider &&
    (provider.builtin || provider.kind === "api-key" || provider.kind === "anonymous")
    ? provider
    : null;
}

/**
 * An organization's price for the deployment's own models
 * (`organizationDeploymentModelListPrices`) fills only what the deployment
 * leaves unpriced: an operator `OPENGENI_MODEL_PRICING_JSON` entry, a
 * registry rate and a catalogue rate always come first. A base model is
 * priced as for a connected model, an Azure route's at its deployment type;
 * the organization's own rate is never scaled.
 */
function withOrganizationDeploymentModelListPrices(
  settings: Settings,
  schedules: Record<string, ModelPricingScheduleV1>,
  configured: Record<string, ModelPricingScheduleV1>,
): Record<string, ModelPricingScheduleV1> {
  const prices = settings.organizationDeploymentModelListPrices;
  // A Stripe-billed deployment refuses these routes, so a price saved before
  // Stripe was enabled could no longer be removed: it must not apply either.
  if (settings.billingMode === "stripe" || !prices || Object.keys(prices).length === 0)
    return schedules;
  const providers = new Map(
    configuredProviders(settings).map((provider) => [provider.id, provider] as const),
  );
  // A model the deployment charges for (a served, debit price) keeps the
  // provider-cost estimate that price gives it, even without a list rate.
  const charged = servedModelPricingSchedules(settings);
  const result = { ...schedules };
  for (const model of configuredModels(settings)) {
    const price = Object.hasOwn(prices, model.id) ? prices[model.id] : undefined;
    if (!price || result[model.id] !== undefined || charged[model.id] !== undefined) continue;
    const provider = deploymentConfiguredModel(providers, model);
    if (!provider) continue;
    if (price.basis === "custom") {
      result[model.id] = normalizeModelPricingSchedule(price.pricing);
      continue;
    }
    const base = connectedModelBasePricing(price.modelId, configured);
    if (!base) continue;
    // An operator's explicit base rate is a deployment's own price already.
    if (provider.wireProfile !== "azure-openai" || configured[price.modelId] !== undefined) {
      result[model.id] = base;
      continue;
    }
    const bps = azureDeploymentPriceBps(
      price.modelId,
      price.azureDeployment ? connectedAzureDeploymentType(price.azureDeployment) : model.residency,
    );
    if (bps !== null) result[model.id] = scaledModelPricingSchedule(base, bps);
  }
  return result;
}

/** The deployment's own model an organization may price, as its administrators see it. */
export type DeploymentModelListPriceTarget = {
  id: string;
  label: string;
  upstreamModelId: string;
  /** Served by Azure OpenAI, so a base-model price may name a deployment type. */
  azureOpenAI: boolean;
  /**
   * The deployment prices it (an operator entry, registry or catalogue
   * rate, as a list or a served price), so an organization's price is never
   * used.
   */
  deploymentPriced: boolean;
};

/**
 * The deployment's own models (its built-in route and deployment registry
 * providers), each with whether the deployment prices it. `settings` is the
 * deployment catalog before any organization or workspace overlay.
 */
export function deploymentModelListPriceTargets(
  settings: Settings,
): DeploymentModelListPriceTarget[] {
  const unpriced = {
    ...settings,
    organizationDeploymentModelListPrices: undefined,
  };
  const schedules = configuredModelListPricingSchedules(unpriced);
  const charged = servedModelPricingSchedules(unpriced);
  const providers = new Map(
    configuredProviders(unpriced).map((provider) => [provider.id, provider] as const),
  );
  const targets: DeploymentModelListPriceTarget[] = [];
  for (const model of configuredModels(unpriced)) {
    const provider = deploymentConfiguredModel(providers, model);
    if (!provider) continue;
    targets.push({
      id: model.id,
      label: model.label,
      upstreamModelId: model.upstreamModelId,
      azureOpenAI: provider.wireProfile === "azure-openai",
      deploymentPriced: schedules[model.id] !== undefined || charged[model.id] !== undefined,
    });
  }
  return targets;
}

/** Whether a deployment model's usage is priced once the organization's `price` applies. */
export function deploymentModelListPriceKnown(
  settings: Settings,
  modelId: string,
  price: WorkspaceModelKeyListPrice | null,
): boolean {
  return deploymentModelListPricesKnown(settings, price ? { [modelId]: price } : {}).has(modelId);
}

/**
 * The models whose usage is priced once all of the organization's `prices`
 * apply, from one pass over the catalog. Each price fills only its own
 * model, so this answers the same as asking model by model.
 */
export function deploymentModelListPricesKnown(
  settings: Settings,
  prices: Readonly<Record<string, WorkspaceModelKeyListPrice>>,
): ReadonlySet<string> {
  const schedules = configuredModelListPricingSchedules({
    ...settings,
    organizationDeploymentModelListPrices:
      Object.keys(prices).length > 0 ? { ...prices } : undefined,
  });
  return new Set(Object.keys(schedules));
}

/**
 * A connected model's stored reference price (see the registry model's
 * `listPricing`): an explicit rate, or the catalogue model it is priced
 * from, such as an Azure deployment's base model.
 */
export type ConnectedModelListPrice = {
  listPricingModelId?: string | null | undefined;
  listPricing?: ModelPricing | null | undefined;
  /** Azure OpenAI only, with `listPricingModelId`: how the deployment is deployed. */
  listPricingAzureDeployment?: ConnectedModelAzureDeployment | null | undefined;
};

function connectedModelListPriceFields(model: ConnectedModelListPrice): {
  listPricingModelId?: string;
  listPricing?: ModelPricing;
  listPricingAzureDeployment?: ConnectedModelAzureDeployment;
} {
  if (model.listPricing) return { listPricing: model.listPricing };
  if (model.listPricingModelId)
    return {
      listPricingModelId: model.listPricingModelId,
      ...(model.listPricingAzureDeployment
        ? { listPricingAzureDeployment: model.listPricingAzureDeployment }
        : {}),
    };
  return {};
}

/** A workspace model key's stored price, in the shape its connection carries. */
export type WorkspaceModelKeyListPrice =
  | {
      basis: "model";
      modelId: string;
      azureDeployment?: ConnectedModelAzureDeployment | undefined;
    }
  | { basis: "custom"; pricing: ModelPricing };

function workspaceModelKeyListPriceFields(
  price: WorkspaceModelKeyListPrice | null | undefined,
): ConnectedModelListPrice {
  if (price?.basis === "custom") return { listPricing: price.pricing };
  if (price?.basis === "model")
    return {
      listPricingModelId: price.modelId,
      listPricingAzureDeployment: price.azureDeployment ?? null,
    };
  return {};
}

/**
 * Whether a workspace's own model key's usage gets a list-price estimate,
 * under the same rules as its calls; undefined for any other connection.
 */
export function workspaceModelKeyListPriceKnown(
  settings: Settings,
  connection: Parameters<typeof withDirectModelProviders>[1][number],
): boolean | undefined {
  const spec = directModelConnectionSpec(connection);
  if (!spec) return undefined;
  return modelListPriceKnown(withDirectModelProviders(settings, [connection]), spec.modelId);
}

function connectedModelBasePricing(
  modelId: string,
  configured: Record<string, ModelPricingScheduleV1>,
): ModelPricingScheduleV1 | undefined {
  return configured[modelId] ?? reviewedModelListPricing[modelId] ?? defaultModelPricing[modelId];
}

/**
 * Catalogue models with a known list rate that a connected model can be
 * priced from: the reviewed and built-in rates plus the operator's explicit
 * `OPENGENI_MODEL_PRICING_JSON` entries.
 */
export function connectedModelPriceBasisModelIds(settings: Settings): string[] {
  return [
    ...new Set([
      ...Object.keys(reviewedModelListPricing),
      ...Object.keys(defaultModelPricing),
      ...Object.keys(parseModelPricingJson(settings.modelPricingJson)),
    ]),
  ].sort();
}

/**
 * The priceable catalogue model a provider reported serving, or null. Azure
 * OpenAI answers with a deployment's base model, often with its
 * `-YYYY-MM-DD` snapshot suffix; only that exact form or the exact id
 * matches, never a prefix, label or fuzzy match.
 */
export function connectedModelPriceBasisFromReportedModel(
  settings: Settings,
  reportedModel: unknown,
): string | null {
  if (typeof reportedModel !== "string") return null;
  const ids = new Set(connectedModelPriceBasisModelIds(settings));
  if (ids.has(reportedModel)) return reportedModel;
  const snapshot = /^(.+)-\d{4}-\d{2}-\d{2}$/u.exec(reportedModel);
  return snapshot?.[1] && ids.has(snapshot[1]) ? snapshot[1] : null;
}

/** Whether usage of this configured product model gets a list-price estimate. */
export function modelListPriceKnown(settings: Settings, productModelId: string): boolean {
  return configuredModelListPricingSchedules(settings)[productModelId] !== undefined;
}

/**
 * How an organization's OpenAI model, Azure deployment or OpenAI-compatible
 * endpoint model is priced, for its administrators: the stored price and
 * whether its usage gets an estimate under the same rules as its calls.
 * The route's endpoint does not affect pricing, so a fixed one stands in.
 */
export function organizationConnectedModelListPrice(
  settings: Settings,
  kind: "openai" | "azure_openai" | "openai_compatible",
  model: { upstreamModelId: string } & ConnectedModelListPrice,
): {
  listPrice:
    | {
        basis: "model";
        modelId: string;
        azureDeployment?: ConnectedModelAzureDeployment;
      }
    | { basis: "custom"; pricing: ModelPricing }
    | null;
  listPriceKnown: boolean;
} {
  const stored = connectedModelListPriceFields(model);
  const listPrice = stored.listPricing
    ? { basis: "custom" as const, pricing: stored.listPricing }
    : stored.listPricingModelId
      ? {
          basis: "model" as const,
          modelId: stored.listPricingModelId,
          ...(stored.listPricingAzureDeployment
            ? { azureDeployment: stored.listPricingAzureDeployment }
            : {}),
        }
      : null;
  const entry = { upstreamModelId: model.upstreamModelId, ...stored };
  const endpointId = "00000000-0000-4000-8000-000000000000";
  const overlay =
    kind === "openai_compatible"
      ? withOrganizationCompatibleProviders(settings, [
          {
            id: endpointId,
            baseUrl: "https://endpoint.invalid/v1",
            api: "chat",
            models: [entry],
          },
        ])
      : withOrganizationDirectCatalogProvider(settings, kind, {
          endpoint: "https://resource.openai.azure.com/openai/v1",
          models: [entry],
        });
  const productModelId =
    kind === "openai_compatible"
      ? organizationCompatibleModelId(endpointId, model.upstreamModelId)
      : `${organizationDirectModelIdPrefix(kind)}${model.upstreamModelId}`;
  return {
    listPrice,
    listPriceKnown: modelListPriceKnown(overlay, productModelId),
  };
}

/**
 * A reviewed upstream list rate may also describe a namespaced product route.
 * Never infer a rate by stripping arbitrary prefixes, matching labels, or
 * treating every OpenAI-compatible endpoint as the original provider.
 * This is pricing metadata only: credential selection and payer/metering are
 * still derived exclusively from the accepted execution policy.
 */
function reviewedProviderModelPricing(
  settings: Settings,
  provider: InternalRegistryProvider,
  model: RegistryProvider["models"][number],
  configured: Record<string, ModelPricingScheduleV1>,
): ModelPricingScheduleV1 | undefined {
  // A connected model's own declared price comes first: its explicit rate,
  // else its base model's catalogue rate. Without either it stays unknown
  // unless a reviewed route rule below applies.
  if (model.listPricing) return normalizeModelPricingSchedule(model.listPricing);
  const based = model.listPricingModelId
    ? connectedModelBasePricing(model.listPricingModelId, configured)
    : undefined;
  if (based) return based;
  const upstream = model.upstreamModelId ?? model.id;
  let priceId: string | undefined;
  let nativeClaude = false;
  switch (provider.kind) {
    case "anonymous":
      if (
        provider.baseUrl.replace(/\/$/u, "") === OPENROUTER_BASE_URL &&
        upstream === DEFAULT_OPENROUTER_MODEL_ID.slice(OPENROUTER_MODEL_ID_PREFIX.length)
      ) {
        priceId = DEFAULT_OPENROUTER_MODEL_ID;
      }
      break;
    case "codex-subscription":
      if (upstream.startsWith("gpt-")) priceId = upstream;
      break;
    case "xai-subscription":
      if (upstream.startsWith("grok-")) priceId = upstream;
      break;
    case "antigravity-subscription":
      // Each Gemini family is one model whose levels are reasoning efforts;
      // the API bills every level at the family's rate. Only reviewed
      // families are priced; the others stay unknown.
      if (upstream === "gemini-4-neon") priceId = upstream;
      break;
    case "anthropic-workspace":
    case "anthropic-organization":
    case "claude-subscription-workspace":
    case "claude-subscription-organization":
    case "claude-subscription":
      if (claudeModelIsDefined(settings, upstream)) {
        priceId = upstream;
        nativeClaude = true;
      }
      break;
    case "direct-openai-workspace":
    case "direct-openai-organization":
      if (isDirectOpenAiApiBaseUrl(provider.baseUrl) && upstream.startsWith("gpt-")) {
        priceId = upstream;
      }
      break;
    case "vercel-gateway-managed":
    case "vercel-gateway-workspace":
    case "vercel-gateway-organization":
      // Only curated, provider-pinned routes use the conservative fallback.
      // Arbitrary Gateway custom models still require exact reported cost or
      // an explicit operator rate, even if their slugs resemble a known model.
      priceId = configuredGatewayCatalogModels(settings).find(
        (candidate) =>
          candidate.upstreamModelId === upstream &&
          Object.values(OPENGENI_GATEWAY_MODELS).some(
            (reviewed) => reviewed.upstreamModelId === candidate.upstreamModelId,
          ),
      )?.productId;
      break;
    case "openrouter-workspace":
    case "openrouter-organization":
    case "openrouter-managed":
      if (upstream === DEFAULT_OPENROUTER_MODEL_ID.slice(OPENROUTER_MODEL_ID_PREFIX.length)) {
        priceId = DEFAULT_OPENROUTER_MODEL_ID;
      }
      break;
    case "opper-managed":
    case "opper-workspace":
    case "opper-organization": {
      // Only reviewed, provider-pinned curated routes carry a static rate.
      // Custom slugs and pools need an explicit operator rate.
      if (!configuredOpperUpstreamModelIds(settings).includes(upstream)) return undefined;
      return reviewedOpperModelPricing(upstream);
    }
    case "api-key":
      // Explicit deployments of the official APIs may use their own product
      // IDs. Custom gateways/proxies and Azure SKUs do not inherit API rates.
      if (isDirectOpenAiApiBaseUrl(provider.baseUrl) && upstream.startsWith("gpt-")) {
        priceId = upstream;
      } else if (provider.baseUrl.replace(/\/$/u, "") === "https://api.x.ai/v1") {
        if (upstream.startsWith("grok-")) priceId = upstream;
      } else if (
        provider.api === "anthropic-messages" &&
        provider.baseUrl.replace(/\/$/u, "") === "https://api.anthropic.com/v1" &&
        claudeModelIsDefined(settings, upstream)
      ) {
        priceId = upstream;
        nativeClaude = true;
      }
      break;
    default:
      return undefined;
  }
  if (!priceId) return undefined;
  // A live `claude/<upstream>` definition's price is that Claude model's list price.
  const definitions = nativeClaude ? configuredModelDefinitions(settings) : {};
  const claudeKey = nativeClaude ? claudeModelDefinitionKey(upstream) : "";
  const livePricing = Object.hasOwn(definitions, claudeKey)
    ? definitions[claudeKey]?.pricing
    : undefined;
  // Explicit upstream overrides retain the existing Codex comparison behavior;
  // a product-ID override or inline registry rate still has higher precedence.
  if (!livePricing && configured[priceId]) return configured[priceId];
  const schedule =
    (livePricing ? normalizeModelPricingSchedule(livePricing) : undefined) ??
    reviewedModelListPricing[priceId] ??
    defaultModelPricing[priceId] ??
    (priceId === DEFAULT_OPENROUTER_MODEL_ID ? reviewedFreeOpenRouterListPricing : undefined);
  if (!schedule) return undefined;
  if (!nativeClaude || provider.anthropic?.cacheTtl !== "1h") return schedule;
  // Anthropic's 1-hour cache writes are 2x base input, rather than 5m's 1.25x.
  const hourCacheWrite = (price: ModelPricing) => ({
    ...price,
    cacheWriteMicrosPerMillionTokens: price.inputMicrosPerMillionTokens * 2,
  });
  return {
    ...schedule,
    default: hourCacheWrite(schedule.default),
    ...(schedule.inputTokenTiers
      ? {
          inputTokenTiers: schedule.inputTokenTiers.map((tier) => ({
            ...tier,
            pricing: hourCacheWrite(tier.pricing),
          })),
        }
      : {}),
  };
}

/** Legacy flat projection: returns the default/below-threshold price. */
export function configuredModelPricing(settings: Settings): Record<string, ModelPricing> {
  return Object.fromEntries(
    Object.entries(configuredModelPricingSchedules(settings)).map(([model, schedule]) => [
      model,
      schedule.default,
    ]),
  );
}

/** Select the per-provider-request price at an exact input-token threshold. */
export function selectModelPricing(
  schedule: ModelPricingScheduleV1,
  inputTokens: number,
): ModelPricing {
  const normalizedInputTokens = Math.max(0, Math.floor(inputTokens));
  let selected = schedule.default;
  for (const tier of schedule.inputTokenTiers ?? []) {
    if (normalizedInputTokens < tier.minimumInputTokens) {
      break;
    }
    selected = tier.pricing;
  }
  return selected;
}

/**
 * Usable input-token budget: an explicit model-catalog effective window when
 * available, otherwise the deployment window minus its output reserve.
 */
export function contextInputBudgetTokens(
  settings: Pick<
    Settings,
    "contextWindowTokens" | "contextEffectiveWindowTokens" | "contextReservedOutputTokens"
  >,
): number {
  if (settings.contextEffectiveWindowTokens !== undefined) {
    return Math.min(settings.contextWindowTokens, settings.contextEffectiveWindowTokens);
  }
  return Math.max(0, settings.contextWindowTokens - settings.contextReservedOutputTokens);
}

/**
 * Apply the resolved provider/model's context policy to one turn. Registry
 * metadata is authoritative when present; deployment defaults remain the
 * fallback for models that do not declare their own limits.
 */
export function settingsWithResolvedModelContext(
  settings: Settings,
  model: Pick<
    ConfiguredModel,
    | "contextWindowTokens"
    | "effectiveContextWindowTokens"
    | "autoCompactTokenLimit"
    | "toolOutputTruncationTokens"
  > & { id?: string },
  workspaceSettings?: unknown,
  organizationDefaults?: Pick<OrganizationModelDefaults, "modelCompactionThresholds"> | null,
): Settings {
  const contextWindowTokens = model.contextWindowTokens ?? settings.contextWindowTokens;
  const resolved = {
    ...settings,
    contextWindowTokens,
    ...(model.effectiveContextWindowTokens === undefined
      ? {}
      : {
          contextEffectiveWindowTokens: Math.min(
            contextWindowTokens,
            model.effectiveContextWindowTokens,
          ),
        }),
    ...(model.autoCompactTokenLimit === undefined
      ? {}
      : { contextAutoCompactThresholdTokens: model.autoCompactTokenLimit }),
    ...(model.toolOutputTruncationTokens === undefined
      ? {}
      : { modelToolOutputTruncationTokens: model.toolOutputTruncationTokens }),
  };
  if (workspaceSettings === undefined || !model.id) return resolved;
  return {
    ...resolved,
    contextAutoCompactThresholdTokens: workspaceModelCompactionPolicy(
      settings,
      { ...model, id: model.id },
      workspaceSettings,
      organizationDefaults,
    ).effectiveTokens,
  };
}

/**
 * One policy projection for settings UI and all model-facing worker paths.
 * The workspace's own preference wins, then the organization's default for
 * the model, then the model's own default.
 */
export function workspaceModelCompactionPolicy(
  settings: Settings,
  model: Pick<
    ConfiguredModel,
    "id" | "contextWindowTokens" | "effectiveContextWindowTokens" | "autoCompactTokenLimit"
  >,
  workspaceSettings: unknown,
  organizationDefaults?: Pick<OrganizationModelDefaults, "modelCompactionThresholds"> | null,
): ModelCompactionPolicy {
  const resolved = settingsWithResolvedModelContext(settings, model);
  const maximumTokens = Math.max(
    0,
    Math.floor(Math.min(resolved.contextWindowTokens * 0.9, contextInputBudgetTokens(resolved))),
  );
  const minimumTokens = Math.min(16_000, maximumTokens);
  // Preserve deployment defaults below the UI's custom minimum. A new
  // preference must not silently raise an existing operator-set trigger.
  const clamp = (value: number) => Math.max(0, Math.min(maximumTokens, Math.floor(value)));
  const defaultTokens = clamp(
    resolved.contextAutoCompactThresholdTokens ??
      resolved.contextWindowTokens *
        Math.max(0.3, Math.min(0.9, resolved.contextCompactionThresholdRatio)),
  );
  const overrideTokens = workspaceModelCompactionThreshold(workspaceSettings, model.id);
  const organizationTokens = organizationModelCompactionThreshold(organizationDefaults, model.id);
  return {
    defaultTokens,
    overrideTokens,
    organizationTokens,
    effectiveTokens: clamp(overrideTokens ?? organizationTokens ?? defaultTokens),
    minimumTokens,
    maximumTokens,
  };
}

export function configuredStaticUsageLimits(settings: Settings): StaticUsageLimitsConfig {
  return parseStaticUsageLimitsJson(settings.staticUsageLimitsJson);
}

export function configuredEntitlements(settings: Settings): EntitlementsConfig {
  if (settings.entitlementsMode === "none") {
    return {};
  }
  const configured = parseStaticEntitlementsJson(settings.staticEntitlementsJson);
  if (settings.entitlementsMode === "static") {
    return configured;
  }
  return {
    "managed.auth.email_password": true,
    "managed.billing.prepaid_credits": settings.billingMode === "stripe",
    "managed.api_keys": true,
    "managed.workspaces": true,
    "managed.github_app": Boolean(settings.githubAppId && settings.githubAppPrivateKey),
    ...configured,
  };
}

export function calculateModelUsageCostMicros(
  settings: Settings,
  model: string,
  usage: ModelUsageInput,
  options?: { latencyMode?: LatencyMode },
): number {
  return calculateModelUsageCostBreakdown(settings, model, usage, options).creditCostMicros;
}

export function calculateModelUsageCostBreakdown(
  settings: Settings,
  model: string,
  usage: ModelUsageInput,
  options?: { latencyMode?: LatencyMode },
): ModelUsageCostBreakdown {
  const schedule = servedModelPricingSchedules(settings)[model];
  return calculateUsageCostBreakdown(settings, model, usage, schedule, options);
}

/** Provider-list/equivalent-credit comparison only; never debit authority. */
export function calculateModelListUsageCostBreakdown(
  settings: Settings,
  model: string,
  usage: ModelUsageInput,
  options?: { latencyMode?: LatencyMode },
): ModelUsageCostBreakdown {
  const schedule = configuredModelListPricingSchedules(settings)[model];
  return calculateUsageCostBreakdown(settings, model, usage, schedule, options);
}

/**
 * Forward-only list comparison snapshot for the model-call fact writer.
 * Callers must establish request price provenance (including geography/service
 * tier) and retain per-request counters. Unknown counters/TTL/modifiers yield
 * no class split, not invented zeros. Historical facts must not use this helper.
 * Native Claude details preserve cache_write_tokens_5m and cache_write_tokens_1h.
 */
export function calculateModelListUsageCostSnapshot(
  settings: Settings,
  model: string,
  usage: ModelUsageInput,
  options?: { latencyMode?: LatencyMode; priceContextKnown?: boolean },
): ModelListUsageCostSnapshot {
  const schedule = configuredModelListPricingSchedules(settings)[model];
  const fallback = calculateUsageCostBreakdown(settings, model, usage, schedule, options);
  const unknown = {
    ...fallback,
    listByClassMicros: null,
    listByClassApprox: false,
  };
  if (!schedule || !options?.priceContextKnown) return unknown;
  const entries = usage.requestUsageEntries?.length ? usage.requestUsageEntries : [usage];
  const classes: ModelListCostClassesMicros = {
    uncachedInput: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
  };
  const rawCostByPricing = new Map<ModelPricing, number>();
  const native = nativeClaudeListWriteContext(settings, model);
  for (const entry of entries) {
    if (!knownTokenCounter(entry.inputTokens) || !knownTokenCounter(entry.outputTokens))
      return unknown;
    const cached = knownDetailTokenCounter(entry, [
      "cached_tokens",
      "cachedInputTokens",
      "cached_input_tokens",
    ]);
    const writes = knownDetailTokenCounter(entry, ["cache_write_tokens", "cacheWriteTokens"], true);
    if (cached === undefined || writes === undefined || cached + writes > entry.inputTokens)
      return unknown;
    const pricing = selectModelPricing(schedule, entry.inputTokens);
    if (cached > 0 && pricing.cachedInputMicrosPerMillionTokens === undefined) return unknown;
    if (writes > 0 && pricing.cacheWriteMicrosPerMillionTokens === undefined) return unknown;
    const costs: ModelListCostClassesMicros = {
      uncachedInput: Math.ceil(
        ((entry.inputTokens - cached - writes) * pricing.inputMicrosPerMillionTokens) / 1_000_000,
      ),
      cacheRead: Math.ceil((cached * (pricing.cachedInputMicrosPerMillionTokens ?? 0)) / 1_000_000),
      cacheWrite: Math.ceil((writes * (pricing.cacheWriteMicrosPerMillionTokens ?? 0)) / 1_000_000),
      output: Math.ceil((entry.outputTokens * pricing.outputMicrosPerMillionTokens) / 1_000_000),
    };
    if (native && writes > 0) {
      const fiveMinute = knownDetailTokenCounter(entry, ["cache_write_tokens_5m"]);
      const oneHour = knownDetailTokenCounter(entry, ["cache_write_tokens_1h"]);
      if (fiveMinute === undefined || oneHour === undefined || fiveMinute + oneHour !== writes)
        return unknown;
      if (native.publishedRates) {
        costs.cacheWrite =
          Math.ceil((fiveMinute * native.publishedRates.fiveMinute) / 1_000_000) +
          Math.ceil((oneHour * native.publishedRates.oneHour) / 1_000_000);
      } else if (
        !(
          (native.declaredTtl === "5m" && oneHour === 0) ||
          (native.declaredTtl === "1h" && fiveMinute === 0)
        )
      ) {
        // A single explicit override cannot establish two different TTL prices.
        return unknown;
      }
    }
    const raw = sumListCostClasses(costs);
    rawCostByPricing.set(pricing, (rawCostByPricing.get(pricing) ?? 0) + raw);
    for (const key of MODEL_LIST_COST_CLASS_KEYS) classes[key] += costs[key];
  }
  let providerCostMicros = sumListCostClasses(classes);
  let creditCostMicros = 0;
  for (const [pricing, raw] of rawCostByPricing) {
    const marginBps = effectiveCreditMarginBps(settings, pricing.marginBps);
    creditCostMicros += Math.ceil((raw * (10_000 + marginBps)) / 10_000);
  }
  let listByClassApprox = false;
  const latencyMode = options.latencyMode ?? "standard";
  if (latencyMode !== "standard") {
    const catalogSettings = settingsForTurnExecutionPolicy(settings, model);
    const resolved = resolveModelProvider(
      catalogSettings,
      canonicalizeConfiguredModelId(catalogSettings, model),
    );
    const multiplier = resolved?.model.capabilities.latencyModes.find(
      (mode) => mode.id === latencyMode && mode.runnable,
    )?.billingMultiplierBps;
    if (multiplier === undefined || multiplier <= 0) return unknown;
    providerCostMicros = Math.ceil((providerCostMicros * multiplier) / 10_000);
    creditCostMicros = Math.ceil((creditCostMicros * multiplier) / 10_000);
    const scaled = allocateLatencyListCostClasses(classes, multiplier, providerCostMicros);
    if (!scaled) return unknown;
    Object.assign(classes, scaled.classes);
    listByClassApprox = scaled.approximate;
  }
  if (![providerCostMicros, creditCostMicros, ...Object.values(classes)].every(knownTokenCounter))
    return unknown;
  return {
    providerCostMicros,
    creditCostMicros,
    listByClassMicros: classes,
    listByClassApprox,
  };
}

/**
 * Approximate class attribution of a previously recorded upstream list total.
 * Current reviewed rates are weights only: this never recomputes that total,
 * credits, or charges. Missing class counters/rates remain unknown. Historical
 * cache writes use the schedule's single TTL rate, not an exact TTL assertion.
 * Reasoning is already included in outputTokens and is never added again.
 */
export function allocateRecordedModelListCostByClass(
  settings: Settings,
  model: string,
  usage: ModelUsageInput,
  recordedProviderCostMicros: number | null | undefined,
): ModelRecordedListCostAllocation {
  const unknown: ModelRecordedListCostAllocation = {
    listByClassMicros: null,
    listByClassApprox: false,
  };
  if (!knownTokenCounter(recordedProviderCostMicros)) return unknown;
  const schedule = configuredModelListPricingSchedules(settings)[model];
  if (!schedule) return unknown;
  const weights = {
    uncachedInput: 0n,
    cacheRead: 0n,
    cacheWrite: 0n,
    output: 0n,
  };
  const entries = usage.requestUsageEntries?.length ? usage.requestUsageEntries : [usage];
  for (const entry of entries) {
    if (!knownTokenCounter(entry.inputTokens) || !knownTokenCounter(entry.outputTokens))
      return unknown;
    const cached = knownDetailTokenCounter(entry, [
      "cached_tokens",
      "cachedInputTokens",
      "cached_input_tokens",
    ]);
    const writes = knownDetailTokenCounter(entry, ["cache_write_tokens", "cacheWriteTokens"], true);
    if (cached === undefined || writes === undefined || cached + writes > entry.inputTokens)
      return unknown;
    const pricing = selectModelPricing(schedule, entry.inputTokens);
    const counters = {
      uncachedInput: entry.inputTokens - cached - writes,
      cacheRead: cached,
      cacheWrite: writes,
      output: entry.outputTokens,
    };
    const rates = {
      uncachedInput: pricing.inputMicrosPerMillionTokens,
      cacheRead: pricing.cachedInputMicrosPerMillionTokens,
      cacheWrite: pricing.cacheWriteMicrosPerMillionTokens,
      output: pricing.outputMicrosPerMillionTokens,
    };
    for (const key of MODEL_LIST_COST_CLASS_KEYS) {
      if (counters[key] === 0) continue;
      const rate = rates[key];
      if (!knownTokenCounter(rate)) return unknown;
      // Do not round or convert weights to Number: both can distort ratios.
      weights[key] += BigInt(counters[key]) * BigInt(rate);
    }
  }
  const classes = allocateRecordedListCostWeights(weights, recordedProviderCostMicros);
  return classes ? { listByClassMicros: classes, listByClassApprox: true } : unknown;
}

const MODEL_LIST_COST_CLASS_KEYS = ["uncachedInput", "cacheRead", "cacheWrite", "output"] as const;

function sumListCostClasses(costs: ModelListCostClassesMicros): number {
  return MODEL_LIST_COST_CLASS_KEYS.reduce((total, key) => total + costs[key], 0);
}

/** Integer-only largest remainder, preserving the supplied historical total. */
function allocateRecordedListCostWeights(
  weights: Record<(typeof MODEL_LIST_COST_CLASS_KEYS)[number], bigint>,
  target: number,
): ModelListCostClassesMicros | undefined {
  const denominator = MODEL_LIST_COST_CLASS_KEYS.reduce((total, key) => total + weights[key], 0n);
  if (denominator === 0n) {
    return target === 0 ? { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 } : undefined;
  }
  const rows = MODEL_LIST_COST_CLASS_KEYS.map((key, index) => {
    const numerator = BigInt(target) * weights[key];
    return {
      key,
      index,
      value: numerator / denominator,
      remainder: numerator % denominator,
    };
  });
  const remaining = BigInt(target) - rows.reduce((total, row) => total + row.value, 0n);
  const ranked = [...rows].sort((a, b) =>
    a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1,
  );
  for (let index = 0; index < Number(remaining); index++) ranked[index]!.value += 1n;
  return Object.fromEntries(
    rows.map((row) => [row.key, Number(row.value)]),
  ) as ModelListCostClassesMicros;
}

function knownTokenCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function knownDetailTokenCounter(
  entry: ModelUsageInput,
  keys: readonly string[],
  firstOnly = false,
): number | undefined {
  const details = Array.isArray(entry.inputTokensDetails)
    ? entry.inputTokensDetails
    : entry.inputTokensDetails
      ? [entry.inputTokensDetails]
      : [];
  if (details.length === 0) return undefined;
  let total = 0;
  for (const detail of details) {
    const present = keys.filter((key) => detail[key] !== undefined);
    if (present.length === 0) return undefined;
    for (const key of firstOnly ? present.slice(0, 1) : present) {
      if (!knownTokenCounter(detail[key])) return undefined;
      total += detail[key]!;
    }
  }
  return knownTokenCounter(total) ? total : undefined;
}

function nativeClaudeListWriteContext(
  settings: Settings,
  modelId: string,
):
  | {
      declaredTtl: "off" | "5m" | "1h" | undefined;
      publishedRates?: { fiveMinute: number; oneHour: number };
    }
  | undefined {
  for (const provider of configuredRegistryProviders(settings)) {
    const model = provider.models.find((candidate) => candidate.id === modelId);
    if (!model || provider.api !== "anthropic-messages") continue;
    const result = { declaredTtl: provider.anthropic?.cacheTtl };
    const upstream = model.upstreamModelId ?? model.id;
    const overrides = parseModelPricingJson(settings.modelPricingJson);
    const official =
      provider.kind === "anthropic-workspace" ||
      provider.kind === "anthropic-organization" ||
      provider.kind === "claude-subscription-workspace" ||
      provider.kind === "claude-subscription-organization" ||
      provider.kind === "claude-subscription" ||
      (provider.kind === "api-key" &&
        provider.baseUrl.replace(/\/$/u, "") === "https://api.anthropic.com/v1");
    const published = reviewedModelListPricing[upstream]?.default;
    if (
      !official ||
      !claudeModelIsDefined(settings, upstream) ||
      !published?.cacheWriteMicrosPerMillionTokens ||
      model.pricing ||
      overrides[modelId] !== undefined ||
      overrides[upstream] !== undefined
    )
      return result;
    return {
      ...result,
      publishedRates: {
        fiveMinute: published.cacheWriteMicrosPerMillionTokens,
        oneHour: published.inputMicrosPerMillionTokens * 2,
      },
    };
  }
  return undefined;
}

/** Deterministic largest-remainder allocation; disclose any fractional scaling. */
function allocateLatencyListCostClasses(
  classes: ModelListCostClassesMicros,
  multiplier: number,
  target: number,
): { classes: ModelListCostClassesMicros; approximate: boolean } | undefined {
  if (
    !knownTokenCounter(multiplier) ||
    !knownTokenCounter(target) ||
    !Object.values(classes).every(knownTokenCounter)
  )
    return undefined;
  const rows = MODEL_LIST_COST_CLASS_KEYS.map((key, index) => {
    const numerator = BigInt(classes[key]) * BigInt(multiplier);
    return {
      key,
      index,
      value: Number(numerator / 10_000n),
      remainder: numerator % 10_000n,
    };
  });
  const remaining = target - rows.reduce((total, row) => total + row.value, 0);
  if (remaining < 0 || remaining > rows.length) return undefined;
  const ranked = [...rows].sort((a, b) =>
    a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1,
  );
  for (let index = 0; index < remaining; index++) ranked[index]!.value += 1;
  return {
    classes: Object.fromEntries(
      rows.map((row) => [row.key, row.value]),
    ) as ModelListCostClassesMicros,
    approximate: rows.some((row) => row.remainder !== 0n),
  };
}

function calculateUsageCostBreakdown(
  settings: Settings,
  model: string,
  usage: ModelUsageInput,
  schedule: ModelPricingScheduleV1 | undefined,
  options?: { latencyMode?: LatencyMode },
): ModelUsageCostBreakdown {
  if (!schedule) {
    throw new Error(`Missing model pricing for ${model}`);
  }
  const entries =
    usage.requestUsageEntries && usage.requestUsageEntries.length > 0
      ? usage.requestUsageEntries
      : [usage];
  const rawCostByPricing = new Map<ModelPricing, number>();
  for (const entry of entries) {
    const pricing = selectModelPricing(schedule, positiveInt(entry.inputTokens));
    rawCostByPricing.set(
      pricing,
      (rawCostByPricing.get(pricing) ?? 0) + calculateEntryCostMicros(pricing, entry),
    );
  }
  let providerCostMicros = 0;
  let creditCostMicros = 0;
  for (const [pricing, rawCost] of rawCostByPricing) {
    const marginBps = effectiveCreditMarginBps(settings, pricing.marginBps);
    providerCostMicros += rawCost;
    creditCostMicros += Math.ceil((rawCost * (10_000 + marginBps)) / 10_000);
  }
  const latencyMode = options?.latencyMode ?? "standard";
  if (latencyMode !== "standard") {
    const catalogSettings = settingsForTurnExecutionPolicy(settings, model);
    const resolved = resolveModelProvider(
      catalogSettings,
      canonicalizeConfiguredModelId(catalogSettings, model),
    );
    const multiplierBps = resolved?.model.capabilities.latencyModes.find(
      (mode) => mode.id === latencyMode && mode.runnable,
    )?.billingMultiplierBps;
    if (multiplierBps && multiplierBps > 0) {
      providerCostMicros = Math.ceil((providerCostMicros * multiplierBps) / 10_000);
      creditCostMicros = Math.ceil((creditCostMicros * multiplierBps) / 10_000);
    }
  }
  return { providerCostMicros, creditCostMicros };
}

/**
 * Convert AI Gateway's exact USD inference cost to Opengeni credit micros and
 * apply the configured model margin. Decimal arithmetic is integer-only so a
 * sub-micro provider charge cannot be lost to floating-point rounding.
 */
export function calculateGatewayReportedCostMicros(
  settings: Settings,
  model: string,
  inferenceCostUsd: string,
  options?: { inputTokens?: number },
): number {
  return calculateGatewayReportedCostBreakdown(settings, model, inferenceCostUsd, options)
    .creditCostMicros;
}

type GatewayReportedCostDecimal = {
  providerNumerator: bigint;
  decimalScale: bigint;
  providerCostMicros: number;
};

function parseGatewayReportedCostDecimal(inferenceCostUsd: string): GatewayReportedCostDecimal {
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,18}))?$/.exec(inferenceCostUsd);
  if (!match) {
    throw new Error("Invalid AI Gateway inference cost");
  }
  const fraction = match[2] ?? "";
  const decimalDigits = BigInt(`${match[1]}${fraction}`);
  const decimalScale = 10n ** BigInt(fraction.length);
  const providerNumerator = decimalDigits * 1_000_000n;
  const providerCostMicros = (providerNumerator + decimalScale - 1n) / decimalScale;
  if (providerCostMicros > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("AI Gateway inference cost exceeds the supported billing range");
  }
  return {
    providerNumerator,
    decimalScale,
    providerCostMicros: Number(providerCostMicros),
  };
}

/** Exact provider-reported Gateway cost without requiring an Opengeni price schedule. */
export function calculateGatewayReportedProviderCostMicros(inferenceCostUsd: string): number {
  return parseGatewayReportedCostDecimal(inferenceCostUsd).providerCostMicros;
}

export function calculateGatewayReportedCostBreakdown(
  settings: Settings,
  model: string,
  inferenceCostUsd: string,
  options?: { inputTokens?: number },
): ModelUsageCostBreakdown {
  const schedule = configuredModelPricingSchedules(settings)[model];
  if (!schedule) {
    throw new Error(`Missing model pricing for ${model}`);
  }
  const pricing = selectModelPricing(schedule, positiveInt(options?.inputTokens));
  const { providerNumerator, decimalScale, providerCostMicros } =
    parseGatewayReportedCostDecimal(inferenceCostUsd);
  const marginBps = BigInt(10_000 + effectiveCreditMarginBps(settings, pricing.marginBps));
  const numerator = providerNumerator * marginBps;
  const denominator = decimalScale * 10_000n;
  const creditMicros = (numerator + denominator - 1n) / denominator;
  if (creditMicros > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("AI Gateway inference cost exceeds the supported billing range");
  }
  return {
    providerCostMicros,
    creditCostMicros: Number(creditMicros),
  };
}

/**
 * Exact Opengeni product price frozen before a managed video request starts.
 * Gateway reporting is delayed for asynchronous video, so this deliberately
 * does not masquerade as provider-reported cost.
 */
export function calculateVideoGenerationCreditCostMicros(
  settings: Settings,
  input: {
    modelId: string;
    resolution: VideoGenerationResolution;
    durationSeconds: number;
  },
): number {
  if (input.modelId !== SEEDANCE_2_5_MODEL_ID) {
    throw new Error(`Missing video generation credit pricing for ${input.modelId}`);
  }
  if (!Number.isSafeInteger(input.durationSeconds) || input.durationSeconds < 1) {
    throw new Error("Video generation duration is invalid for credit pricing");
  }
  const rate =
    input.resolution === "480p"
      ? settings.videoGenerationCredit480pMicrosPerSecond
      : settings.videoGenerationCredit720pMicrosPerSecond;
  const cost = rate * input.durationSeconds;
  if (!Number.isSafeInteger(cost) || cost <= 0 || cost > 1_000_000_000) {
    throw new Error("Video generation credit price exceeds the supported range");
  }
  return cost;
}

/**
 * Reviewed Opengeni customer prices (USD micros per generated image) for
 * Gateway image models. GPT Image 2 and GPT-Image-2.6 Sunburst are token-billed
 * by their provider at the same rates; this covers a high-quality 1024x1024
 * output plus its prompt and a few references. Earlier models keep their price
 * so a deployment that pins one stays priced.
 */
export const IMAGE_GENERATION_CREDIT_MICROS_PER_IMAGE: Readonly<Record<string, number>> =
  Object.freeze({
    "openai/gpt-image-2": 250_000,
    "openai/gpt-image-2.6-sunburst": 250_000,
  });

/**
 * Exact Opengeni product price of one credit-funded image from the configured
 * image model, frozen before the provider request starts. Null means the model
 * has no price, so it must not be offered on Opengeni credits.
 */
export function imageGenerationCreditCostMicros(
  settings: Pick<Settings, "imageGenerationModel" | "imageGenerationCreditMicrosPerImage">,
): number | null {
  if (settings.imageGenerationCreditMicrosPerImage !== undefined) {
    return settings.imageGenerationCreditMicrosPerImage;
  }
  return Object.hasOwn(IMAGE_GENERATION_CREDIT_MICROS_PER_IMAGE, settings.imageGenerationModel)
    ? IMAGE_GENERATION_CREDIT_MICROS_PER_IMAGE[settings.imageGenerationModel]!
    : null;
}

export function configuredAllowedReasoningEfforts(
  settings: Settings,
): Array<z.infer<typeof ReasoningEffort>> {
  return uniqueValues([
    settings.openaiReasoningEffort,
    ...splitCsv(settings.openaiAllowedReasoningEfforts),
  ]).map((value) => ReasoningEffort.parse(value));
}

/**
 * Decodes OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY (base64, exactly 32 bytes) for
 * AES-256-GCM workspace environment value encryption. Returns null when unset.
 * Throws naming only the env var, never echoing its value.
 */
export function environmentsEncryptionKeyBytes(settings: Settings): Uint8Array | null {
  if (!settings.environmentsEncryptionKey) {
    return null;
  }
  const decoded = Buffer.from(settings.environmentsEncryptionKey, "base64");
  if (decoded.length !== 32) {
    throw new Error(
      "OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY must be base64 for exactly 32 bytes (generate with: openssl rand -base64 32)",
    );
  }
  return new Uint8Array(decoded);
}

export type OrchestratorBackend = "temporal" | "postgres";

/**
 * Which orchestration engines one process runs. `primary` receives all new
 * work that has no recorded owner and is the migration target. The other
 * engine runs only to drain work it still owns. `postgresDrainNeedsMarker`
 * means the Postgres engine starts only once the durable cutover marker
 * exists (it was used on this database before). Opengeni's worker and API
 * read it at startup and every 30 s while it is absent, and start the
 * Postgres engine in place when it appears. Until then behaviour is exactly
 * the pre-orchestrator code path.
 */
export type OrchestratorEngines = {
  primary: OrchestratorBackend;
  temporal: boolean;
  postgres: boolean;
  postgresDrainNeedsMarker: boolean;
};

export function resolveOrchestratorEngines(
  settings: Pick<Settings, "orchestrator" | "orchestratorDrain" | "temporalHostConfigured">,
): OrchestratorEngines {
  if (settings.orchestrator === "postgres") {
    const temporal =
      settings.orchestratorDrain === "true" ||
      (settings.orchestratorDrain === "auto" && settings.temporalHostConfigured);
    return {
      primary: "postgres",
      temporal,
      postgres: true,
      postgresDrainNeedsMarker: false,
    };
  }
  return {
    primary: "temporal",
    temporal: true,
    postgres: settings.orchestratorDrain === "true",
    postgresDrainNeedsMarker: settings.orchestratorDrain === "auto",
  };
}

/**
 * Build one structurally compatible connection policy for both
 * `@temporalio/client` and `@temporalio/worker`. An API key or any custom TLS
 * material enables TLS automatically; the explicit flag covers server-auth TLS
 * without credentials. Secret values are never included in validation errors.
 */
export function temporalConnectionOptions(settings: Settings): TemporalConnectionOptions {
  const apiKey = settings.temporalApiKey?.trim() || undefined;
  const serverNameOverride = settings.temporalTlsServerName?.trim() || undefined;
  const rootCa = decodeTemporalTlsMaterial(
    settings.temporalTlsRootCaCertificateBase64,
    "OPENGENI_TEMPORAL_TLS_ROOT_CA_CERTIFICATE_BASE64",
  );
  const clientCertificate = decodeTemporalTlsMaterial(
    settings.temporalTlsClientCertificateBase64,
    "OPENGENI_TEMPORAL_TLS_CLIENT_CERTIFICATE_BASE64",
  );
  const clientPrivateKey = decodeTemporalTlsMaterial(
    settings.temporalTlsClientPrivateKeyBase64,
    "OPENGENI_TEMPORAL_TLS_CLIENT_PRIVATE_KEY_BASE64",
  );

  if (Boolean(clientCertificate) !== Boolean(clientPrivateKey)) {
    throw new Error(
      "OPENGENI_TEMPORAL_TLS_CLIENT_CERTIFICATE_BASE64 and " +
        "OPENGENI_TEMPORAL_TLS_CLIENT_PRIVATE_KEY_BASE64 must both be set or both omitted",
    );
  }

  const tls: TemporalTlsConnectionConfig = {};
  if (serverNameOverride) {
    tls.serverNameOverride = serverNameOverride;
  }
  if (rootCa) {
    tls.serverRootCACertificate = rootCa;
  }
  if (clientCertificate && clientPrivateKey) {
    tls.clientCertPair = { crt: clientCertificate, key: clientPrivateKey };
  }
  const hasCustomTls = Object.keys(tls).length > 0;
  const tlsEnabled = settings.temporalTlsEnabled || Boolean(apiKey) || hasCustomTls;

  return {
    address: settings.temporalHost,
    ...(tlsEnabled ? { tls: hasCustomTls ? tls : true } : {}),
    ...(apiKey ? { apiKey } : {}),
  };
}

function decodeTemporalTlsMaterial(
  value: string | undefined,
  settingName: string,
): Uint8Array | undefined {
  // RFC 2045 base64 commonly arrives wrapped at 76 columns. Kubernetes
  // stringData and external secret stores preserve those line breaks, so
  // normalize whitespace before applying the strict alphabet/canonical check.
  const encoded = value?.replace(/\s/g, "");
  if (!encoded) {
    return undefined;
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 === 1) {
    throw new Error(`${settingName} must contain valid base64`);
  }
  const decoded = Buffer.from(encoded, "base64");
  const canonical = decoded.toString("base64").replace(/=+$/, "");
  if (decoded.length === 0 || canonical !== encoded.replace(/=+$/, "")) {
    throw new Error(`${settingName} must contain valid base64`);
  }
  return new Uint8Array(decoded);
}

/**
 * The connection `search_path` for Opengeni's db handles + the managed-auth pool
 * (Step I, §7.8 runtime half). Returns `undefined` when `dbSchema` is unset
 * (standalone) so no `search_path` startup parameter is sent and the server
 * default (`public`) applies — byte-for-byte today's behavior. When `dbSchema`
 * is set (embedded), returns `"<schema>,opengeni_private,public"` — `public`
 * stays LAST so `gen_random_uuid()` (pgcrypto) and the `vector` type still
 * resolve (the schema-isolation contract live footgun). `opengeni_private` is on the path so the
 * RLS GUC-reader helpers resolve when referenced unqualified.
 */
export function dbSearchPath(settings: Pick<Settings, "dbSchema">): string | undefined {
  const schema = settings.dbSchema?.trim();
  if (!schema) {
    return undefined;
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema)) {
    throw new Error(`OPENGENI_DB_SCHEMA is not a valid Postgres identifier: ${schema}`);
  }
  return `${schema},opengeni_private,public`;
}

export function collectGitIdentityEnvironment(settings: Settings): Record<string, string> {
  return Object.fromEntries(
    Object.entries({
      GIT_AUTHOR_NAME: settings.gitAuthorName,
      GIT_AUTHOR_EMAIL: settings.gitAuthorEmail,
      GIT_COMMITTER_NAME: settings.gitCommitterName ?? settings.gitAuthorName,
      GIT_COMMITTER_EMAIL: settings.gitCommitterEmail ?? settings.gitAuthorEmail,
    }).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === "string" && entry[1].trim().length > 0,
    ),
  );
}

const DEFAULT_SANDBOX_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** Platform-owned manifest env names that are not `OPENGENI_*` pointers. */
const PLATFORM_SANDBOX_ENVIRONMENT_NAMES = new Set([
  "HOME",
  "PATH",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_ASKPASS",
  "GIT_TERMINAL_PROMPT",
]);

/**
 * The manifest-env constants predicate (W1 secrets delivery, RM-3). A sandbox
 * manifest may carry only deployment constants: HOME, PATH, git identity and
 * askpass pointers, `OPENGENI_*` pointers, and the deployment allowlist
 * (`sandboxEnvironmentVariableNames`). User secrets never qualify: they are
 * resolved per command from `{{secret:…}}` references. Used by `buildManifest`
 * and the persisted-envelope strip as a defensive filter.
 */
export function sandboxManifestEnvironmentNamePredicate(
  settings: Settings,
): (name: string) => boolean {
  const deployment = new Set(sandboxEnvironmentVariableNames(settings));
  return (name) =>
    PLATFORM_SANDBOX_ENVIRONMENT_NAMES.has(name) ||
    name.startsWith("OPENGENI_") ||
    deployment.has(name);
}

/**
 * Where a managed sandbox keeps the credential files the platform writes: Git
 * provider tokens, per-binding Git tokens and broker passes, and the Codemode
 * bearer. A managed sandbox's HOME is its workspace, which workspace archives
 * and snapshots save and later boxes restore, so these files live on the box's
 * own disk instead, in a directory private to the user that writes them (mode
 * 0700, created by the runtime's setup commands, refused when it is a link or
 * belongs to another user). A box that replaces this one starts without them,
 * and the next turn's setup writes them again. See docs/credentials.md
 * ("Platform credential files in sandboxes").
 */
export const SANDBOX_PLATFORM_CREDENTIALS_DIR = "/tmp/opengeni-credentials";
export const SANDBOX_GIT_CREDENTIALS_DIR = `${SANDBOX_PLATFORM_CREDENTIALS_DIR}/git-credentials`;
export const SANDBOX_GIT_TOKEN_FILE = `${SANDBOX_PLATFORM_CREDENTIALS_DIR}/git-token`;
export const SANDBOX_CODEMODE_TOKEN_FILE = `${SANDBOX_PLATFORM_CREDENTIALS_DIR}/codemode-token`;

function prependPathEntry(pathValue: string | undefined, entry: string): string {
  const parts = (pathValue ?? DEFAULT_SANDBOX_PATH).split(":").filter(Boolean);
  return [entry, ...parts.filter((part) => part !== entry)].join(":");
}

/**
 * The STABLE run-scoped sandbox environment: the subset of a run's box-manifest
 * environment that is IDENTICAL whether the box is first warmed by the worker
 * TURN or by an API-direct ATTACH (viewer / Channel-A / desktop / terminal). It
 * is the layered base every cold box must be created with so the box carries the
 * environment a later turn's manifest declares: a live box keeps the environment
 * it was created with (the SDK no longer refuses a run over a difference; it
 * keeps the box's), so a key missing here would be missing for the box's life.
 *
 * Precedence (lowest → highest): deployment allowlist (`collectSandboxEnvironment`)
 * < git identity (`collectGitIdentityEnvironment`) < the backend-aware HOME default.
 * The manifest holds deployment constants only: user secrets never ride it.
 * They are resolved per command from `{{secret:…}}` references (W1 delivery).
 *
 * DELIBERATELY EXCLUDES the per-run, ROTATING git provider token VALUES that
 * `sandboxEnvironmentForRun` mints when a repository resource is
 * attached: that token is minted FRESH per call, so it is not a stable, attach-
 * reproducible value and must not be part of the shared base. Under the token-
 * broker (B1) token VALUES never ride the manifest at all — they are seeded to
 * FILES inside the box and git/provider CLI auth reads those files. What IS stable
 * and lives here for provisioned boxes are the token directory / GitHub alias
 * FILE PATH and wrapper PATH entries: constants derived from HOME, so they
 * appear IDENTICALLY on BOTH the turn AND every attach manifest (the manifest
 * environment stays the same even as tokens rotate). These
 * helper pointers are deliberately not added for selfhosted/local/none because
 * the platform never mints or seeds git provider tokens there. The attach
 * surfaces have only the `Session` (no repo resources) and so never seed a token,
 * but unwritten files simply yield no auth; the BLOCKING attach-vs-turn error
 * this helper fixes is for the common (no-repo) provisioned-box case.
 */
export function stableSandboxEnvironmentForRun(
  settings: Settings,
  options: { workspaceId?: string } = {},
): Record<string, string> {
  const environment: Record<string, string> = {
    ...collectSandboxEnvironment(settings),
    ...collectGitIdentityEnvironment(settings),
  };
  // Backend-aware HOME: a provisioned box (docker + every cloud provider) runs the
  // agent under the descriptor's workspaceRoot. `local` runs in-process as the host
  // unix user (keep its real $HOME); `selfhosted` runs on a user's machine and must
  // likewise preserve that machine's real HOME; `none` has no box.
  const descriptor = CAPABILITY_DESCRIPTORS[settings.sandboxBackend];
  if (
    settings.sandboxBackend !== "none" &&
    settings.sandboxBackend !== "local" &&
    settings.sandboxBackend !== "selfhosted"
  ) {
    environment.HOME ??= descriptor.workspaceRoot;
  }
  // TOKEN-BROKER (B1): the STABLE credential FILE PATHS and CLI wrapper PATH for
  // provisioned boxes only. Constants derived from the resolved HOME (falling
  // back to the descriptor workspaceRoot), so they are parity-safe — they join
  // the shared base and therefore appear IDENTICALLY on BOTH the worker-turn
  // manifest AND every API-direct attach manifest. Only PATHS are stable; token
  // VALUES live exclusively in files that runtime seeds off-manifest.
  const provisionedGitHelperBackend =
    settings.sandboxBackend !== "none" &&
    settings.sandboxBackend !== "local" &&
    settings.sandboxBackend !== "selfhosted";
  if (provisionedGitHelperBackend) {
    const home = environment.HOME ?? descriptor.workspaceRoot;
    // Credential files live outside the workspace (SANDBOX_PLATFORM_CREDENTIALS_DIR);
    // the wrappers on PATH hold none and stay under HOME.
    environment.OPENGENI_GIT_CREDENTIALS_DIR ??= SANDBOX_GIT_CREDENTIALS_DIR;
    environment.OPENGENI_GIT_TOKEN_FILE ??= SANDBOX_GIT_TOKEN_FILE;
    environment.OPENGENI_GIT_CLI_WRAPPER_DIR ??= `${home}/.opengeni/bin`;
    environment.PATH = prependPathEntry(environment.PATH, environment.OPENGENI_GIT_CLI_WRAPPER_DIR);
  }
  if (settings.sandboxBackend !== "selfhosted" && resolveFirstPartyDelegationSecret(settings)) {
    environment.OPENGENI_CODEMODE_TOKEN_FILE ??= SANDBOX_CODEMODE_TOKEN_FILE;
    if (settings.ogtoolPackageSpec) {
      environment.OPENGENI_OGTOOL_PACKAGE_SPEC ??= settings.ogtoolPackageSpec;
    }
    if (options.workspaceId) {
      environment.OPENGENI_CODEMODE_URL ??= codemodeWorkspaceUrl(settings, options.workspaceId);
    }
  }
  return environment;
}

/**
 * Whether a resource set carries a GitHub-App-connected repository (installation
 * + repository ids present) — the SAME predicate the worker turn uses to decide
 * whether it declares the stable git-auth pointers. Attach surfaces call this so
 * an attach-warmed cold box carries the IDENTICAL manifest env a later repo turn
 * declares (env parity — see applyGitAuthPointerEnvironment).
 */
export function hasGitHubRepositorySelection(
  resources: ReadonlyArray<{
    kind: string;
    provider?: unknown;
    installationId?: unknown;
    repositoryId?: unknown;
    githubInstallationId?: unknown;
    githubRepositoryId?: unknown;
  }>,
): boolean {
  const positive = (value: unknown): boolean =>
    (typeof value === "number" && Number.isInteger(value) && value > 0) ||
    (typeof value === "string" && /^\d+$/.test(value) && Number(value) > 0);
  return resources.some(
    (resource) =>
      resource.kind === "repository" &&
      ((positive(resource.githubInstallationId) && positive(resource.githubRepositoryId)) ||
        (resource.provider === "github" &&
          positive(resource.installationId) &&
          positive(resource.repositoryId))),
  );
}

export function hasGitCredentialRepositorySelection(
  resources: ReadonlyArray<{
    kind: string;
    provider?: unknown;
    githubInstallationId?: unknown;
    githubRepositoryId?: unknown;
  }>,
): boolean {
  return resources.some(
    (resource) =>
      resource.kind === "repository" &&
      (resource.provider === "github" ||
        resource.provider === "gitlab" ||
        resource.provider === "azure_devops" ||
        hasGitHubRepositorySelection([resource])),
  );
}

/**
 * TOKEN-BROKER (B1) parity: the STABLE git-auth POINTER environment a
 * repo-attached run declares — GIT_ASKPASS (a fixed path under HOME; the script
 * itself is provisioned at box setup) and GIT_TERMINAL_PROMPT. NO rotating value
 * rides here (the token lives in the file behind the askpass), so the layer is
 * attach-reproducible and MUST be applied identically by the worker turn
 * (sandboxEnvironmentForRun) AND every API-direct attach surface that can
 * cold-create the box (viewer attach, channel-A ops). A box cold-created
 * WITHOUT this layer lacks keys the next repo turn's manifest declares, for the
 * box's whole life (observed live: an open session page's viewer attach won the
 * cold-create race against the first turn).
 *
 * Commit identity is deliberately NOT part of this layer. One session can mix
 * repositories that commit as different identities (the GitHub App bot and the
 * person's own GitHub account), and a live box keeps its creation-time manifest
 * env for its whole life, so a box-wide GIT_AUTHOR_* value would be both wrong
 * for mixed sessions and frozen to whichever surface cold-created the box. The
 * repository-clone hook writes each repository's identity into that
 * repository's local Git config instead. Only a deployment-configured identity
 * (`collectGitIdentityEnvironment`, part of the stable base) remains box-wide,
 * as the default for repositories without their own identity.
 *
 * Mutates and returns `environment`.
 */
export function applyGitAuthPointerEnvironment(
  environment: Record<string, string>,
  /** @deprecated Ignored: commit identity is per repository, written by the clone hook. */
  _identity?: { name: string; email: string } | null,
): Record<string, string> {
  environment.GIT_ASKPASS = `${environment.HOME ?? "/workspace"}/.opengeni/askpass`;
  environment.GIT_TERMINAL_PROMPT = "0";
  return environment;
}

export type StartupRetryOptions = {
  shouldRetry?: (error: unknown) => boolean;
  attempts?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  onRetry?: (event: {
    label: string;
    attempt: number;
    attempts: number;
    delayMs: number;
    error: unknown;
  }) => void;
};

export function startupRetryOptions(
  settings: Settings,
): Required<Omit<StartupRetryOptions, "onRetry" | "shouldRetry">> {
  return {
    attempts: settings.startupDependencyRetryAttempts,
    initialDelayMs: settings.startupDependencyRetryInitialDelayMs,
    maxDelayMs: settings.startupDependencyRetryMaxDelayMs,
  };
}

export async function retryStartupDependency<T>(
  label: string,
  operation: () => Promise<T>,
  options: StartupRetryOptions = {},
): Promise<T> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? 30));
  const initialDelayMs = Math.max(0, Math.floor(options.initialDelayMs ?? 1000));
  const maxDelayMs = Math.max(initialDelayMs, Math.floor(options.maxDelayMs ?? 5000));
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= attempts || options.shouldRetry?.(error) === false) {
        throw error;
      }
      const delayMs = Math.min(maxDelayMs, initialDelayMs * 2 ** (attempt - 1));
      options.onRetry?.({ label, attempt, attempts, delayMs, error });
      await delay(delayMs);
    }
  }
  throw new Error(`unreachable startup retry state for ${label}`);
}

export function sandboxEnvironmentVariableNames(settings: Settings): string[] {
  const profiles = sandboxPreparationProfileNames(settings);
  const names: string[] = [];
  for (const profile of profiles) {
    names.push(...sandboxPreparationProfiles[profile]!.env);
  }
  names.push(...splitCsv(settings.sandboxEnvAllowlist));
  return uniqueEnvNames(names, "sandbox env");
}

export function sandboxLifecycleHookIds(settings: Settings): string[] {
  const ids: string[] = [];
  for (const profile of sandboxPreparationProfileNames(settings)) {
    ids.push(...sandboxPreparationProfiles[profile]!.hooks);
  }
  return uniqueValues(ids);
}

function sandboxPreparationProfileNames(settings: Settings): string[] {
  const profiles = splitCsv(settings.sandboxPreparationProfiles).map((value) =>
    value.toLowerCase(),
  );
  if (profiles.includes("none")) {
    if (profiles.length > 1) {
      throw new Error(
        "OPENGENI_SANDBOX_PREPARATION_PROFILES cannot combine none with other profiles",
      );
    }
    return ["none"];
  }
  for (const profile of profiles) {
    if (!sandboxPreparationProfiles[profile]) {
      throw new Error(`Unknown sandbox preparation profile ${profile}`);
    }
  }
  return profiles;
}

export function parseExposedPorts(raw: string): number[] {
  return splitCsv(raw).map((value) => {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("OPENGENI_DOCKER_EXPOSED_PORTS must contain TCP port numbers");
    }
    return port;
  });
}

export function parseMcpServers(raw: string | undefined): unknown[] | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error("value must be a JSON array");
    }
    return parsed;
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`OPENGENI_MCP_SERVERS must be a JSON array: ${message}`, {
      cause: error,
    });
  }
}

export function parseModelPricingJson(
  raw: string,
): Record<string, ModelPricing | ModelPricingScheduleV1> {
  return memoizedSettingsJson(parseModelPricingJsonOnce, raw);
}

function parseModelPricingJsonOnce(
  raw: string,
): Record<string, ModelPricing | ModelPricingScheduleV1> {
  if (!raw.trim() || raw.trim() === "{}") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`OPENGENI_MODEL_PRICING_JSON must be valid JSON: ${message}`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("OPENGENI_MODEL_PRICING_JSON must be a JSON object keyed by model name");
  }
  const out: Record<string, ModelPricing | ModelPricingScheduleV1> = {};
  for (const [model, value] of Object.entries(parsed)) {
    if (!model.trim()) {
      throw new Error("OPENGENI_MODEL_PRICING_JSON contains an empty model name");
    }
    out[model] = z.union([ModelPricingSchema, ModelPricingScheduleSchema]).parse(value);
  }
  return out;
}

// --- sandbox warm-rate table (P2.1) ---
// Per-backend usd_micros/sec, parsed from sandboxWarmRateMicrosPerSecondJson the
// same way model pricing is. An empty {} (the default) means no warm-cost is
// debited — warm-seconds are still metered for audit, just at rate 0.
export function parseSandboxWarmRateJson(raw: string): Record<string, number> {
  if (!raw.trim() || raw.trim() === "{}") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(
      `OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON must be valid JSON: ${message}`,
      { cause: error },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      "OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON must be a JSON object keyed by backend name",
    );
  }
  const out: Record<string, number> = {};
  for (const [backend, value] of Object.entries(parsed)) {
    if (!backend.trim()) {
      throw new Error(
        "OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON contains an empty backend name",
      );
    }
    const rate = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(rate) || rate < 0) {
      throw new Error(
        `OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON rate for ${backend} must be a non-negative number`,
      );
    }
    out[backend] = rate;
  }
  return out;
}

/**
 * Organization-wide sandbox limits for one plan tier. An omitted field is
 * unbounded; 0 refuses every such box.
 *
 * - `viewerOnlyBoxesPerOrganization`: boxes kept warm by a viewer with no
 *   turn holder, across all of the organization's workspaces.
 * - `viewerOnlyBoxesPerMember`: the same, kept warm by one person's viewer.
 * - `runningBoxesPerOrganization`: every running managed box (warming, warm or
 *   draining; Connected Machines never count), including boxes agent turns
 *   hold. A new box beyond it waits for a slot instead of starting. It is one
 *   budget for every kind of holder (turn, terminal, process, browser or
 *   desktop session, viewer). 0 closes the tier: no box starts, an already
 *   running box is not kept warm for anything but an in-flight turn, and a
 *   turn that needs a new box fails with a clear message instead of waiting.
 * - `runningBoxesPerPerson`: the same count across every limited
 *   organization the acting person owns or administers (paid, Enterprise and
 *   host-provisioned organizations never count).
 * - `boxSecondsPerOrganizationPerDay` / `boxSecondsPerPersonPerDay`: metered
 *   box time since the start of the UTC day, for the organization and across
 *   the acting person's limited organizations. Beyond it no new box starts
 *   and the reaper drains running boxes no turn holds; an in-flight turn
 *   finishes.
 * - `idleDrainAllHolders`: the reaper drains a box no turn holds after the
 *   viewer idle window (OPENGENI_SANDBOX_VIEWER_IDLE_DRAIN_MS) without
 *   activity, whatever holds it (terminal, process, browser or desktop
 *   session, viewer), not only a viewer-only box.
 * - `organizationsYoungerThanMs`: only for the `new` tier, which applies to a
 *   Free self-serve organization created less than this long
 *   ago. Omitted or 0 turns the `new` tier off.
 * - `cardTrialBoxSeconds`: while the card verification gate is on, the
 *   metered box time an unpaid organization without a verified card gets for
 *   agent turns before it must add one, over its whole life (not per day).
 *   One such box runs at a time; terminals, processes, desktops and viewers
 *   still need the card to start a box. Once it is used the reaper drains
 *   boxes no turn holds. Omitted or 0: no box without a card.
 */
export type SandboxPlanLimit = {
  viewerOnlyBoxesPerOrganization?: number;
  viewerOnlyBoxesPerMember?: number;
  runningBoxesPerOrganization?: number;
  runningBoxesPerPerson?: number;
  boxSecondsPerOrganizationPerDay?: number;
  boxSecondsPerPersonPerDay?: number;
  idleDrainAllHolders?: boolean;
  organizationsYoungerThanMs?: number;
  cardTrialBoxSeconds?: number;
};

/**
 * Limits by tier. Tiers are subscription plan keys (`free`, `pro`, `max`,
 * `enterprise`, or any operator-defined key), plus `none` for an organization
 * with no plan row, `restricted` for a Free or plan-less
 * organization whose promotion decision is `held` or `denied` while promotion
 * enforcement is on (or whose acting person holds such an organization), and
 * that has neither bought credit nor an active paid plan, `new` for a Free
 * self-serve organization
 * younger than the `new` tier's `organizationsYoungerThanMs`, and `embedded`
 * for an organization a host provisioned (its own external source is not a
 * signup one). A tier absent from the table is unbounded. A Free, young Free
 * or plan-less organization that bought credit or had a paid subscription is
 * bounded by the `pro` entry instead of its own (sandboxPlanLimitTier).
 *
 * What `none` means depends on OPENGENI_SUBSCRIPTION_PLANS_ENABLED. With
 * subscription plans on, subscription maintenance enrolls every organization
 * in Free, so a plan-less organization is an unpaid one not yet enrolled and
 * is bounded like Free. Without them no organization ever gets a plan row, so
 * `none` is every organization's ordinary tier: it is not unpaid
 * (sandboxPlanTierUnpaid) and the defaults leave it unbounded
 * (DEFAULT_SANDBOX_PLAN_LIMITS_WITHOUT_SUBSCRIPTION_PLANS).
 */
export type SandboxPlanLimits = Readonly<Record<string, SandboxPlanLimit>>;

const SANDBOX_PLAN_LIMIT_COUNT_FIELDS = [
  "viewerOnlyBoxesPerOrganization",
  "viewerOnlyBoxesPerMember",
  "runningBoxesPerOrganization",
  "runningBoxesPerPerson",
  "boxSecondsPerOrganizationPerDay",
  "boxSecondsPerPersonPerDay",
  "organizationsYoungerThanMs",
  "cardTrialBoxSeconds",
] as const;

/** 12 box-hours: the daily box-time budget of an unpaid organization and person. */
const UNPAID_BOX_SECONDS_PER_DAY = 12 * 60 * 60;

/** 10 box-minutes: what an unpaid organization's agent gets before a card is
 * required, while the card verification gate is on. */
const UNPAID_CARD_TRIAL_BOX_SECONDS = 10 * 60;

/** The running, per-person, daily, idle and card-trial bounds every unpaid
 * tier shares. */
const UNPAID_SANDBOX_BOUNDS = {
  runningBoxesPerOrganization: 2,
  runningBoxesPerPerson: 2,
  boxSecondsPerOrganizationPerDay: UNPAID_BOX_SECONDS_PER_DAY,
  boxSecondsPerPersonPerDay: UNPAID_BOX_SECONDS_PER_DAY,
  idleDrainAllHolders: true,
  cardTrialBoxSeconds: UNPAID_CARD_TRIAL_BOX_SECONDS,
} as const satisfies SandboxPlanLimit;

export const DEFAULT_SANDBOX_PLAN_LIMITS: SandboxPlanLimits = {
  free: {
    viewerOnlyBoxesPerOrganization: 2,
    viewerOnlyBoxesPerMember: 1,
    ...UNPAID_SANDBOX_BOUNDS,
  },
  // A Free self-serve organization in its first three days.
  new: {
    organizationsYoungerThanMs: 3 * 24 * 60 * 60 * 1000,
    viewerOnlyBoxesPerOrganization: 1,
    viewerOnlyBoxesPerMember: 1,
    ...UNPAID_SANDBOX_BOUNDS,
  },
  // Held or denied, with no bought credit and no paid plan: no sandbox of
  // any kind.
  restricted: {
    viewerOnlyBoxesPerOrganization: 0,
    viewerOnlyBoxesPerMember: 0,
    runningBoxesPerOrganization: 0,
    runningBoxesPerPerson: 0,
    boxSecondsPerOrganizationPerDay: 0,
    boxSecondsPerPersonPerDay: 0,
    idleDrainAllHolders: true,
  },
  // No plan row yet, with subscription plans on. A new self-serve
  // organization has none until subscription maintenance enrolls it in Free
  // (and one with an unexpired credit period but no plan row is not
  // enrolled), so `none` is bounded like Free rather than closed: closing it
  // would refuse a brand-new person's first sandbox. Without subscription
  // plans this entry is absent (see SandboxPlanLimits).
  none: {
    viewerOnlyBoxesPerOrganization: 1,
    viewerOnlyBoxesPerMember: 1,
    ...UNPAID_SANDBOX_BOUNDS,
  },
  // Also an unpaid-tier organization that has paid (sandboxPlanLimitTier).
  pro: {
    viewerOnlyBoxesPerOrganization: 10,
    viewerOnlyBoxesPerMember: 3,
    runningBoxesPerOrganization: 20,
  },
  max: {
    viewerOnlyBoxesPerOrganization: 30,
    viewerOnlyBoxesPerMember: 5,
    runningBoxesPerOrganization: 50,
  },
  // An organization a host provisioned (a configured deployment, an
  // embedding host or the SDK bootstrap): unbounded unless an operator sets
  // limits.
  embedded: {},
};

/** The defaults on a deployment without subscription plans: no organization
 * has a plan row, so `none` is every organization's tier and is unbounded. */
export const DEFAULT_SANDBOX_PLAN_LIMITS_WITHOUT_SUBSCRIPTION_PLANS: SandboxPlanLimits =
  Object.fromEntries(
    Object.entries(DEFAULT_SANDBOX_PLAN_LIMITS).filter(([tier]) => tier !== "none"),
  );

/** Parse OPENGENI_SANDBOX_PLAN_LIMITS_JSON; blank keeps the defaults for
 * whether subscription plans are on (default: on). */
export function parseSandboxPlanLimitsJson(
  raw: string,
  options: { subscriptionPlansEnabled?: boolean } = {},
): SandboxPlanLimits {
  if (!raw.trim()) {
    return options.subscriptionPlansEnabled === false
      ? DEFAULT_SANDBOX_PLAN_LIMITS_WITHOUT_SUBSCRIPTION_PLANS
      : DEFAULT_SANDBOX_PLAN_LIMITS;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `OPENGENI_SANDBOX_PLAN_LIMITS_JSON must be valid JSON: ${errorMessage(error)}`,
      {
        cause: error,
      },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("OPENGENI_SANDBOX_PLAN_LIMITS_JSON must be a JSON object keyed by plan tier");
  }
  const out: Record<string, SandboxPlanLimit> = {};
  for (const [tier, value] of Object.entries(parsed)) {
    if (!tier.trim()) {
      throw new Error("OPENGENI_SANDBOX_PLAN_LIMITS_JSON contains an empty plan tier");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`OPENGENI_SANDBOX_PLAN_LIMITS_JSON tier ${tier} must be an object`);
    }
    const limit: SandboxPlanLimit = {};
    for (const [field, amount] of Object.entries(value)) {
      if (field === "idleDrainAllHolders") {
        if (amount === null) continue;
        if (typeof amount !== "boolean") {
          throw new Error(
            `OPENGENI_SANDBOX_PLAN_LIMITS_JSON ${tier}.${field} must be a boolean or null`,
          );
        }
        limit.idleDrainAllHolders = amount;
        continue;
      }
      if (!(SANDBOX_PLAN_LIMIT_COUNT_FIELDS as readonly string[]).includes(field)) {
        throw new Error(
          `OPENGENI_SANDBOX_PLAN_LIMITS_JSON tier ${tier} has unknown field ${field}`,
        );
      }
      if (amount === null) continue;
      if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0) {
        throw new Error(
          `OPENGENI_SANDBOX_PLAN_LIMITS_JSON ${tier}.${field} must be a non-negative integer or null`,
        );
      }
      limit[field as (typeof SANDBOX_PLAN_LIMIT_COUNT_FIELDS)[number]] = amount;
    }
    out[tier] = limit;
  }
  return out;
}

export function sandboxPlanLimits(
  settings: Pick<Settings, "sandboxPlanLimitsJson" | "subscriptionPlansEnabled">,
): SandboxPlanLimits {
  return parseSandboxPlanLimitsJson(settings.sandboxPlanLimitsJson, {
    subscriptionPlansEnabled: settings.subscriptionPlansEnabled,
  });
}

/**
 * Fleet-wide bounds on the sandbox compute of unpaid organizations (tiers
 * `free`, `new`, `none` and `restricted` with no bought credit and no paid
 * subscription), on top of the per-organization and per-person plan limits.
 * Paid plans, `enterprise` and `embedded` are never counted or limited. An
 * absent field is unbounded.
 *
 * - `unpaidRunningBoxes`: the most boxes all unpaid organizations together
 *   keep running (warming or warm). A new unpaid box past it is refused
 *   (`sandbox_capacity_unpaid_busy`); joining a running box is not.
 * - `unpaidBoxSecondsPerDay`: metered box seconds of all unpaid organizations
 *   since 00:00 UTC. Past it no unpaid box starts until the next UTC day.
 * - `youngOrganizationAgeMs` / `youngOrganizationRunningBoxes` /
 *   `youngOrganizationBoxSeconds`: an unpaid organization younger than the
 *   age runs at most that many boxes, and once it has used that many metered
 *   box seconds since it was created it gets no box until it is older (like
 *   a spent daily budget).
 * - `youngTurnlessBoxSeconds` / `youngTurnlessIdleMs`: such a young
 *   organization in which no turn was ever started gets that many metered
 *   box seconds (a desktop, browser, terminal or viewer with no chat). Past
 *   it, the reaper drains a box no turn holds once nothing on it (requests,
 *   reported viewer interaction, processes, Browser/ComputerSessions) was
 *   active for `youngTurnlessIdleMs`; running commands are never cut off.
 *   Holders other than a turn may still join a running box, but a box that
 *   is not running is not started again for them. Starting a chat always
 *   works and lifts the bound.
 * - `pressureEngageWarmBoxes` / `pressureReleaseWarmBoxes` /
 *   `pressureReleaseAfterMs` / `pressureUnpaidRunningBoxes`: when more than
 *   `pressureEngageWarmBoxes` boxes of every plan on a managed provider are
 *   warm (self-hosted boxes are exempt and never count), the unpaid cap drops
 *   to `pressureUnpaidRunningBoxes` (0: no new unpaid box) until the warm
 *   count has stayed below `pressureReleaseWarmBoxes` for
 *   `pressureReleaseAfterMs`.
 */
export type SandboxFleetLimits = {
  unpaidRunningBoxes?: number;
  unpaidBoxSecondsPerDay?: number;
  youngOrganizationAgeMs?: number;
  youngOrganizationRunningBoxes?: number;
  youngOrganizationBoxSeconds?: number;
  youngTurnlessBoxSeconds?: number;
  youngTurnlessIdleMs?: number;
  pressureEngageWarmBoxes?: number;
  pressureReleaseWarmBoxes?: number;
  pressureReleaseAfterMs?: number;
  pressureUnpaidRunningBoxes?: number;
};

const SANDBOX_FLEET_LIMIT_FIELDS = [
  "unpaidRunningBoxes",
  "unpaidBoxSecondsPerDay",
  "youngOrganizationAgeMs",
  "youngOrganizationRunningBoxes",
  "youngOrganizationBoxSeconds",
  "youngTurnlessBoxSeconds",
  "youngTurnlessIdleMs",
  "pressureEngageWarmBoxes",
  "pressureReleaseWarmBoxes",
  "pressureReleaseAfterMs",
  "pressureUnpaidRunningBoxes",
] as const satisfies readonly (keyof SandboxFleetLimits)[];

/** Sized from hosted production's unpaid traffic: legitimate Free use peaked
 * at 15 concurrent boxes and 112 box-hours a day, and new organizations'
 * first day at a p90 of under two box-hours. 95% of new people start their
 * first turn within 15 minutes of their first session. Pressure engages at
 * the same 50 warm boxes as the warm-fleet page. */
export const DEFAULT_SANDBOX_FLEET_LIMITS: SandboxFleetLimits = {
  unpaidRunningBoxes: 40,
  unpaidBoxSecondsPerDay: 300 * 60 * 60,
  youngOrganizationAgeMs: 24 * 60 * 60 * 1000,
  youngOrganizationRunningBoxes: 1,
  youngOrganizationBoxSeconds: 6 * 60 * 60,
  youngTurnlessBoxSeconds: 15 * 60,
  youngTurnlessIdleMs: 5 * 60 * 1000,
  pressureEngageWarmBoxes: 50,
  pressureReleaseWarmBoxes: 40,
  pressureReleaseAfterMs: 15 * 60 * 1000,
  pressureUnpaidRunningBoxes: 15,
};

/**
 * Parse OPENGENI_SANDBOX_FLEET_LIMITS_JSON over DEFAULT_SANDBOX_FLEET_LIMITS:
 * blank keeps the defaults, a field set to null removes that bound. It never
 * throws, so a typo cannot stop a deployment: unknown fields (for example
 * ones a newer release added) are ignored, and malformed JSON or a malformed
 * value keeps the default, each reported in `issues`.
 */
export function parseSandboxFleetLimitsJson(raw: string): {
  limits: SandboxFleetLimits;
  issues: string[];
} {
  const limits: SandboxFleetLimits = { ...DEFAULT_SANDBOX_FLEET_LIMITS };
  const issues: string[] = [];
  if (!raw.trim()) return { limits, issues };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    issues.push(`OPENGENI_SANDBOX_FLEET_LIMITS_JSON is not valid JSON: ${errorMessage(error)}`);
    return { limits, issues };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    issues.push("OPENGENI_SANDBOX_FLEET_LIMITS_JSON must be a JSON object");
    return { limits, issues };
  }
  for (const [field, amount] of Object.entries(parsed)) {
    if (!(SANDBOX_FLEET_LIMIT_FIELDS as readonly string[]).includes(field)) {
      issues.push(`OPENGENI_SANDBOX_FLEET_LIMITS_JSON field ${field} is not known and is ignored`);
      continue;
    }
    const key = field as (typeof SANDBOX_FLEET_LIMIT_FIELDS)[number];
    if (amount === null) {
      delete limits[key];
      continue;
    }
    if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0) {
      issues.push(
        `OPENGENI_SANDBOX_FLEET_LIMITS_JSON ${field} must be a non-negative integer or null; the default applies`,
      );
      continue;
    }
    limits[key] = amount;
  }
  return { limits, issues };
}

let reportedSandboxFleetLimitIssues: string | null = null;

/** The fleet limits of `settings`; parse issues are logged once per value. */
export function sandboxFleetLimits(settings: Pick<Settings, "sandboxFleetLimitsJson">) {
  const { limits, issues } = parseSandboxFleetLimitsJson(settings.sandboxFleetLimitsJson);
  if (issues.length > 0 && reportedSandboxFleetLimitIssues !== settings.sandboxFleetLimitsJson) {
    reportedSandboxFleetLimitIssues = settings.sandboxFleetLimitsJson;
    console.warn("sandbox fleet limits: configuration issues", { issues });
  }
  return limits;
}

/**
 * The compute bounds one sandbox admission applies, built once per request
 * from the deployment's settings (sandboxComputePolicy). Every field is
 * required: an omitted limit can never silently mean "no limit".
 */
export interface SandboxComputePolicy {
  /** Organization-wide limits by plan tier (OPENGENI_SANDBOX_PLAN_LIMITS_JSON). */
  readonly planLimits: SandboxPlanLimits;
  /** Whether this deployment has subscription plans. Without them a plan-less
   * organization (`none`) is not unpaid (sandboxPlanTierUnpaid). */
  readonly subscriptionPlansEnabled: boolean;
  /** Fleet-wide bounds on unpaid compute (OPENGENI_SANDBOX_FLEET_LIMITS_JSON). */
  readonly fleetLimits: SandboxFleetLimits;
  /** How many standard boxes a large compute box counts as in the
   * organization's running-box limit (sandboxSizeWarmRateFactor). Present
   * only where the large size is offered; omitted, every box counts as one. */
  readonly largeBoxFactor?: number;
}

export type SandboxComputePolicySettings = Pick<
  Settings,
  "sandboxPlanLimitsJson" | "subscriptionPlansEnabled" | "sandboxFleetLimitsJson"
>;

/** The deployment's compute policy for one sandbox admission. */
export function sandboxComputePolicy(
  settings: SandboxComputePolicySettings & ComputeShapeSettings,
): SandboxComputePolicy {
  const largeBoxFactor = sandboxSizeWarmRateFactor(settings);
  return {
    planLimits: sandboxPlanLimits(settings),
    subscriptionPlansEnabled: settings.subscriptionPlansEnabled,
    fleetLimits: sandboxFleetLimits(settings),
    ...(largeBoxFactor > 1 ? { largeBoxFactor } : {}),
  };
}

/**
 * Whether the deployment configures any compute bound: subscription plans, a
 * plan-limit table or fleet limits. Without them every organization is on the
 * plan-less tier `none`, which the default table leaves unbounded and which is
 * not unpaid, so no plan or fleet bound can apply to it.
 */
export function sandboxComputePolicyConfigured(settings: SandboxComputePolicySettings): boolean {
  return (
    settings.subscriptionPlansEnabled ||
    settings.sandboxPlanLimitsJson.trim().length > 0 ||
    settings.sandboxFleetLimitsJson.trim().length > 0
  );
}

/**
 * Why this deployment must not create a box outside a lease, or null. With
 * sandbox ownership off a turn's box is created by the agent SDK per run, with
 * no lease and therefore no admission: no plan, standing or fleet bound can
 * apply to it. Configured bounds therefore require ownership.
 */
export function unownedSandboxCreateIssue(
  settings: SandboxComputePolicySettings &
    Pick<Settings, "sandboxOwnershipEnabled" | "sandboxBackend">,
): string | null {
  if (settings.sandboxOwnershipEnabled || settings.sandboxBackend === "none") return null;
  if (!sandboxComputePolicyConfigured(settings)) return null;
  return "OPENGENI_SANDBOX_OWNERSHIP_ENABLED must be true when OPENGENI_SUBSCRIPTION_PLANS_ENABLED, OPENGENI_SANDBOX_PLAN_LIMITS_JSON or OPENGENI_SANDBOX_FLEET_LIMITS_JSON is set: without ownership a sandbox is created outside any lease, so no compute limit applies to it";
}

declare const sandboxCreateAdmissionBrand: unique symbol;

/**
 * Permission to create one provider box: issued only by lease admission
 * (acquireLease in @opengeni/db) to the holder that won the cold->warming
 * transition, after the compute policy admitted it. A provider create requires
 * one (establishSandboxSessionFromEnvelope), so no box can be created without
 * passing admission. The brand is type-only; construct it only through
 * admitSandboxCreate, which the architecture check restricts to lease
 * admission and tests.
 */
export interface SandboxCreateAdmission {
  readonly [sandboxCreateAdmissionBrand]: true;
  readonly accountId: string;
  readonly workspaceId: string;
  readonly sandboxGroupId: string;
  readonly leaseId: string;
  readonly leaseEpoch: number;
  /** Whether a compute policy bounded this admission (false only for the
   * named test-fixture opt-out). */
  readonly bounded: boolean;
}

/** Issue a SandboxCreateAdmission. Lease admission and tests only. */
export function admitSandboxCreate(admission: {
  accountId: string;
  workspaceId: string;
  sandboxGroupId: string;
  leaseId: string;
  leaseEpoch: number;
  bounded: boolean;
}): SandboxCreateAdmission {
  return Object.freeze({ ...admission }) as SandboxCreateAdmission;
}

/** Plan tiers whose organization has not paid: Free, a young Free, no plan
 * row yet, or restricted. Their boxes get the unpaid resource ceilings and
 * egress allowlists. Paid plans, `enterprise` and `embedded` never do, nor
 * does `none` without subscription plans (sandboxPlanTierUnpaid). */
export const UNPAID_SANDBOX_PLAN_TIERS: readonly string[] = ["free", "new", "none", "restricted"];

/**
 * Whether an organization on `tier` is unpaid: its boxes get the unpaid
 * ceilings and egress allowlists, the unpaid-only plan-limit fields and the
 * fleet limits. `none` is unpaid only with subscription plans on (default:
 * on), where it is an organization not yet enrolled in Free; without them it
 * is every organization's ordinary tier.
 */
export function sandboxPlanTierUnpaid(
  tier: string | null | undefined,
  options: { subscriptionPlansEnabled?: boolean | undefined } = {},
): boolean {
  if (!tier || !UNPAID_SANDBOX_PLAN_TIERS.includes(tier)) return false;
  return tier !== "none" || options.subscriptionPlansEnabled !== false;
}

/** The plan tier whose sandbox limits a paying customer on an unpaid tier
 * gets (see sandboxPlanLimitTier). */
export const SANDBOX_PAID_HISTORY_PLAN_TIER = "pro";

/** The unpaid tiers a paying customer can be on. `restricted` is not one:
 * paid history lifts the restriction itself (resolveSandboxPlanStanding). */
const SANDBOX_PAID_HISTORY_RAISED_TIERS: readonly string[] = ["free", "new", "none"];

/**
 * The tier whose plan limits bound an organization with this standing: its
 * own tier, except that an organization on a bounded unpaid tier (Free, a
 * young Free or no plan row yet) that bought credit or had a paid
 * subscription (`paidHistory`) is a paying customer and gets the limits of a
 * paid plan (SANDBOX_PAID_HISTORY_PLAN_TIER) instead of the unpaid bounds.
 * A tier the table leaves unbounded (for example `none` without subscription
 * plans) stays unbounded, and `none` on a deployment without subscription
 * plans keeps its own limits: there it is every organization's ordinary
 * tier, not an unpaid one (sandboxPlanTierUnpaid). Its plan tier itself is
 * unchanged.
 */
export function sandboxPlanLimitTier(
  limits: SandboxPlanLimits,
  standing: { tier: string; paidHistory?: boolean | undefined },
  options: { subscriptionPlansEnabled?: boolean | undefined } = {},
): string {
  return standing.paidHistory === true &&
    SANDBOX_PAID_HISTORY_RAISED_TIERS.includes(standing.tier) &&
    sandboxPlanTierUnpaid(standing.tier, options) &&
    Object.hasOwn(limits, standing.tier)
    ? SANDBOX_PAID_HISTORY_PLAN_TIER
    : standing.tier;
}

/** The plan limits that bound an organization with this standing (see
 * sandboxPlanLimitTier). A tier absent from the table is unbounded. An
 * organization that has paid never gets the unpaid-only fields
 * (paidSandboxPlanLimit), even from a paid plan an operator gave them: lease
 * admission does not meter or check those for it, so the reaper must not
 * enforce them either. */
export function sandboxPlanLimitForStanding(
  limits: SandboxPlanLimits,
  standing: { tier: string; paidHistory?: boolean | undefined },
  options: { subscriptionPlansEnabled?: boolean | undefined } = {},
): SandboxPlanLimit {
  const tier = sandboxPlanLimitTier(limits, standing, options);
  const limit = Object.hasOwn(limits, tier) ? (limits[tier] ?? {}) : {};
  return standing.paidHistory === true ? paidSandboxPlanLimit(limit) : limit;
}

/** Plan-limit fields that bound only an organization that has not paid:
 * one that has gets none of them, whatever its plan's limits say
 * (sandboxPlanLimitForStanding). */
export const UNPAID_ONLY_SANDBOX_PLAN_LIMIT_FIELDS = [
  "runningBoxesPerPerson",
  "boxSecondsPerOrganizationPerDay",
  "boxSecondsPerPersonPerDay",
  "idleDrainAllHolders",
  "cardTrialBoxSeconds",
] as const satisfies readonly (keyof SandboxPlanLimit)[];

/** `limit` without UNPAID_ONLY_SANDBOX_PLAN_LIMIT_FIELDS. */
export function paidSandboxPlanLimit(limit: SandboxPlanLimit): SandboxPlanLimit {
  if (!UNPAID_ONLY_SANDBOX_PLAN_LIMIT_FIELDS.some((field) => limit[field] !== undefined)) {
    return limit;
  }
  const paid: SandboxPlanLimit = { ...limit };
  for (const field of UNPAID_ONLY_SANDBOX_PLAN_LIMIT_FIELDS) delete paid[field];
  return paid;
}

/** The resource class for a box of an organization on `tier`; an unknown
 * tier (null) and an organization that has paid keep the standard ceilings. */
export function sandboxResourceClassForPlanTier(
  tier: string | null | undefined,
  options: {
    paidHistory?: boolean | undefined;
    subscriptionPlansEnabled?: boolean | undefined;
  } = {},
): Settings["sandboxResourceClass"] {
  return sandboxPlanTierUnpaid(tier, options) && options.paidHistory !== true
    ? "unpaid"
    : "standard";
}

/** `settings` rebound to the resource class of the creating organization. */
export function settingsForSandboxPlanTier<
  T extends Pick<Settings, "sandboxResourceClass" | "subscriptionPlansEnabled">,
>(
  settings: T,
  tier: string | null | undefined,
  options: { paidHistory?: boolean | undefined } = {},
): T {
  const resourceClass = sandboxResourceClassForPlanTier(tier, {
    ...options,
    subscriptionPlansEnabled: settings.subscriptionPlansEnabled,
  });
  return settings.sandboxResourceClass === resourceClass
    ? settings
    : { ...settings, sandboxResourceClass: resourceClass };
}

/** Modal's documented default reservation for a container that sets none. */
const MODAL_DEFAULT_CPU_RESERVATION = 0.125;
const MODAL_DEFAULT_MEMORY_RESERVATION_MIB = 128;

/** Hard ceilings and egress allowlists for one new Modal box. Throws when a
 * ceiling is missing or not positive, so no box is created without one. */
export function modalSandboxResourceBounds(
  settings: Pick<
    Settings,
    | "sandboxResourceClass"
    | "modalSandboxCpu"
    | "modalSandboxMemoryMiB"
    | "modalSandboxCpuLimit"
    | "modalSandboxMemoryLimitMiB"
    | "modalUnpaidSandboxCpuLimit"
    | "modalUnpaidSandboxMemoryLimitMiB"
    | "modalUnpaidOutboundCidrAllowlist"
    | "modalUnpaidOutboundDomainAllowlist"
  >,
): {
  cpu: number;
  cpuLimit: number;
  memoryMiB: number;
  memoryLimitMiB: number;
  outboundCidrAllowlist?: string[];
  outboundDomainAllowlist?: string[];
} {
  const unpaid = settings.sandboxResourceClass === "unpaid";
  const cpuLimit = unpaid ? settings.modalUnpaidSandboxCpuLimit : settings.modalSandboxCpuLimit;
  const memoryLimitMiB = unpaid
    ? settings.modalUnpaidSandboxMemoryLimitMiB
    : settings.modalSandboxMemoryLimitMiB;
  if (
    typeof cpuLimit !== "number" ||
    !Number.isFinite(cpuLimit) ||
    Math.trunc(cpuLimit * 1000) < 1 ||
    typeof memoryLimitMiB !== "number" ||
    !Number.isSafeInteger(memoryLimitMiB) ||
    memoryLimitMiB < 1
  ) {
    throw new Error("Modal sandbox CPU and memory ceilings must be set and positive");
  }
  // A reservation never exceeds its ceiling. Without a configured
  // reservation, Modal's own default reservation (0.125 cores, 128 MiB) is
  // sent explicitly: Modal needs a reservation with a ceiling, and a larger
  // one would raise what every idle box is billed.
  const cpu = Math.min(settings.modalSandboxCpu ?? MODAL_DEFAULT_CPU_RESERVATION, cpuLimit);
  const memoryMiB = Math.min(
    settings.modalSandboxMemoryMiB ?? MODAL_DEFAULT_MEMORY_RESERVATION_MIB,
    memoryLimitMiB,
  );
  const list = (raw: string) =>
    raw
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
  const cidrs = unpaid ? list(settings.modalUnpaidOutboundCidrAllowlist) : [];
  const domains = unpaid ? list(settings.modalUnpaidOutboundDomainAllowlist) : [];
  return {
    cpu,
    cpuLimit,
    memoryMiB,
    memoryLimitMiB,
    ...(cidrs.length > 0 || domains.length > 0
      ? { outboundCidrAllowlist: cidrs, outboundDomainAllowlist: domains }
      : {}),
  };
}

// Resolve the warm rate (usd_micros/sec) for a backend; 0 when the backend has no
// configured rate (the box is metered in seconds but not cost-debited).
export function sandboxWarmRateMicrosPerSecond(settings: Settings, backend: string): number {
  const table = parseSandboxWarmRateJson(settings.sandboxWarmRateMicrosPerSecondJson);
  return table[backend] ?? 0;
}

type ComputeShapeSettings = Pick<
  Settings,
  | "sandboxSize"
  | "sandboxResourceClass"
  | "computeVcpus"
  | "computeMemoryMib"
  | "computeMemoryRequestMib"
  | "computeCpuRequestMillis"
  | "computeDiskMib"
  | "computeLargeVcpus"
  | "computeLargeMemoryMib"
  | "computeLargeMemoryRequestMib"
  | "computeLargeCpuRequestMillis"
  | "computeLargeDiskMib"
>;

/** What a compute create asks the control service for. */
export type ComputeSandboxShape = {
  size: Settings["sandboxSize"];
  vcpus: number;
  memoryMib: number;
  memoryRequestMib?: number;
  cpuRequestMillis?: number;
  diskMib?: number;
};

/** Whether a session on `backend` asking for `size` can have it here. Only
 * compute has a large shape, and only once OPENGENI_COMPUTE_LARGE_MEMORY_MIB
 * is set to a valid large size (computeLargeSizeConfigured). */
export function sandboxSizeOffered(
  settings: LargeShapeSettings,
  backend: string,
  size: Settings["sandboxSize"],
): boolean {
  return size === "standard" || (backend === "compute" && computeLargeSizeConfigured(settings));
}

/** The acquireLease request for a session's box: `sandboxSize` is present
 * only when the session asked for the large size and it is offered for its
 * backend. The admission counts the organization's large boxes under its
 * organization lock and admits a new box large only below
 * OPENGENI_COMPUTE_LARGE_MAX_PER_ORGANIZATION. */
export function largeSandboxRequest(
  settings: LargeShapeSettings & Pick<Settings, "computeLargeMaxPerOrganization">,
  session: {
    sandboxBackend: string;
    sandboxSize?: Settings["sandboxSize"] | null | undefined;
  },
): { sandboxSize?: { size: "large"; maxPerOrganization: number } } {
  return session.sandboxSize === "large" &&
    sandboxSizeOffered(settings, session.sandboxBackend, "large")
    ? {
        sandboxSize: {
          size: "large",
          maxPerOrganization: settings.computeLargeMaxPerOrganization,
        },
      }
    : {};
}

type LargeShapeSettings = Pick<
  Settings,
  | "computeVcpus"
  | "computeMemoryMib"
  | "computeLargeVcpus"
  | "computeLargeMemoryMib"
  | "computeLargeMemoryRequestMib"
  | "computeLargeCpuRequestMillis"
>;

/** Problems with the configured large size, as human-readable text; empty
 * when it is valid or not configured. A large size with problems is not
 * offered (computeLargeSizeConfigured): it never stops the deployment. */
export function computeLargeSizeIssues(settings: LargeShapeSettings): string[] {
  const issues: string[] = [];
  if (settings.computeLargeMemoryMib === undefined) return issues;
  const largeVcpus = settings.computeLargeVcpus ?? settings.computeVcpus;
  if (
    settings.computeLargeMemoryRequestMib !== undefined &&
    settings.computeLargeMemoryRequestMib > settings.computeLargeMemoryMib
  ) {
    issues.push(
      "OPENGENI_COMPUTE_LARGE_MEMORY_REQUEST_MIB must not exceed OPENGENI_COMPUTE_LARGE_MEMORY_MIB",
    );
  }
  if (
    settings.computeLargeCpuRequestMillis !== undefined &&
    settings.computeLargeCpuRequestMillis > largeVcpus * 1000
  ) {
    issues.push(
      "OPENGENI_COMPUTE_LARGE_CPU_REQUEST_MILLIS must not exceed OPENGENI_COMPUTE_LARGE_VCPUS * 1000",
    );
  }
  if (
    settings.computeLargeMemoryMib < settings.computeMemoryMib ||
    largeVcpus < settings.computeVcpus ||
    (settings.computeLargeMemoryMib === settings.computeMemoryMib &&
      largeVcpus === settings.computeVcpus)
  ) {
    issues.push(
      "the large size (OPENGENI_COMPUTE_LARGE_MEMORY_MIB, OPENGENI_COMPUTE_LARGE_VCPUS) must be bigger than the standard one",
    );
  }
  return issues;
}

let reportedComputeLargeSizeIssues: string | null = null;

/** Whether the large compute size is configured and valid. An invalid one is
 * not offered, and its problems are logged once per value; the deployment and
 * every standard box are unaffected. */
export function computeLargeSizeConfigured(settings: LargeShapeSettings): boolean {
  if (settings.computeLargeMemoryMib === undefined) return false;
  const issues = computeLargeSizeIssues(settings);
  if (issues.length === 0) return true;
  const key = issues.join("; ");
  if (reportedComputeLargeSizeIssues !== key) {
    reportedComputeLargeSizeIssues = key;
    console.warn("[opengeni] the large compute sandbox size is not offered", {
      issues,
    });
  }
  return false;
}

/** The compute shape for `size` (default: the settings' own). The large shape
 * takes an unset vCPU count or disk from the standard one, and scales an unset
 * request by how much larger it is (memory by the memory ratio, CPU by the
 * vCPU ratio), so a large box books what it uses; never a request above its
 * ceiling. A Free or unpaid organization's box, and any box where the large
 * size is not offered, gets the standard shape. */
export function computeSandboxShape(
  settings: ComputeShapeSettings,
  size: Settings["sandboxSize"] = settings.sandboxSize,
): ComputeSandboxShape {
  const large =
    size === "large" &&
    computeLargeSizeConfigured(settings) &&
    settings.sandboxResourceClass !== "unpaid";
  const vcpus = large
    ? (settings.computeLargeVcpus ?? settings.computeVcpus)
    : settings.computeVcpus;
  const memoryMib = large ? settings.computeLargeMemoryMib! : settings.computeMemoryMib;
  const scaled = (request: number | undefined, ratio: number) =>
    request === undefined ? undefined : Math.round(request * ratio);
  const memoryRequestMib = large
    ? (settings.computeLargeMemoryRequestMib ??
      scaled(settings.computeMemoryRequestMib, memoryMib / settings.computeMemoryMib))
    : settings.computeMemoryRequestMib;
  const cpuRequestMillis = large
    ? (settings.computeLargeCpuRequestMillis ??
      scaled(settings.computeCpuRequestMillis, vcpus / settings.computeVcpus))
    : settings.computeCpuRequestMillis;
  const diskMib = large
    ? (settings.computeLargeDiskMib ?? settings.computeDiskMib)
    : settings.computeDiskMib;
  return {
    size: large ? "large" : "standard",
    vcpus,
    memoryMib,
    ...(memoryRequestMib !== undefined
      ? { memoryRequestMib: Math.min(memoryRequestMib, memoryMib) }
      : {}),
    ...(cpuRequestMillis !== undefined
      ? { cpuRequestMillis: Math.min(cpuRequestMillis, vcpus * 1000) }
      : {}),
    ...(diskMib !== undefined ? { diskMib } : {}),
  };
}

/** `settings` rebound to the size a session asked for (null: standard). */
export function settingsForSandboxSize<T extends Pick<Settings, "sandboxSize">>(
  settings: T,
  size: Settings["sandboxSize"] | null | undefined,
): T {
  const sandboxSize = size === "large" ? "large" : "standard";
  return settings.sandboxSize === sandboxSize ? settings : { ...settings, sandboxSize };
}

/** The standard shape a large create falls back to when the control service
 * refuses or cannot place the large one. It keeps the large disk when that is
 * longer, so a workspace saved from a large box still fits. */
export function computeSandboxFallbackShape(settings: ComputeShapeSettings): ComputeSandboxShape {
  const standard = computeSandboxShape(settings, "standard");
  const large = computeSandboxShape(settings, "large");
  return large.diskMib !== undefined &&
    (standard.diskMib === undefined || large.diskMib > standard.diskMib)
    ? { ...standard, diskMib: large.diskMib }
    : standard;
}

/** How many standard boxes a compute box of `shape` counts as: the larger of
 * its processor and memory ratios to the standard shape, never below 1. A
 * box's warm time is metered and priced as that many standard boxes. */
export function sandboxShapeWarmRateFactor(
  settings: ComputeShapeSettings,
  shape: { vcpus: number; memoryMib: number },
): number {
  const standard = computeSandboxShape(settings, "standard");
  const factor = Math.max(1, shape.vcpus / standard.vcpus, shape.memoryMib / standard.memoryMib);
  return Number.isFinite(factor) ? factor : 1;
}

/** sandboxShapeWarmRateFactor of the configured large shape (1 when the large
 * size is not offered). */
export function sandboxSizeWarmRateFactor(settings: ComputeShapeSettings): number {
  const large = computeSandboxShape({ ...settings, sandboxResourceClass: "standard" }, "large");
  return large.size === "large" ? sandboxShapeWarmRateFactor(settings, large) : 1;
}

/**
 * Parse + validate the extra-provider registry JSON. `[]` (or empty/whitespace)
 * yields an empty list. Surfaces JSON and zod errors prefixed with the env-var
 * name so a malformed registry fails fast at boot (validateSettings calls this).
 */
export function parseModelProvidersJson(raw: string): RegistryProvider[] {
  return memoizedSettingsJson(parseModelProvidersJsonOnce, raw);
}

function parseModelProvidersJsonOnce(raw: string): RegistryProvider[] {
  if (!raw.trim() || raw.trim() === "[]") {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`OPENGENI_MODEL_PROVIDERS_JSON must be valid JSON: ${message}`, {
      cause: error,
    });
  }
  if (!Array.isArray(parsed)) {
    throw new Error("OPENGENI_MODEL_PROVIDERS_JSON must be a JSON array of providers");
  }
  return parsed.map((entry, index) => {
    const result = RegistryProviderSchema.safeParse(entry);
    if (!result.success) {
      throw new Error(
        `OPENGENI_MODEL_PROVIDERS_JSON provider[${index}] is invalid: ${result.error.message}`,
      );
    }
    try {
      return normalizeRegistryProvider(result.data);
    } catch (error) {
      const message = errorMessage(error);
      throw new Error(`OPENGENI_MODEL_PROVIDERS_JSON provider[${index}] is invalid: ${message}`, {
        cause: error,
      });
    }
  });
}

export function parseIntegrationsOauthClientsJson(
  raw: string | undefined,
): Record<string, IntegrationOAuthClientConfig> {
  if (!raw?.trim() || raw.trim() === "{}") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON must be valid JSON: ${message}`, {
      cause: error,
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      "OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON must be a JSON object keyed by authorization-server issuer or URL",
    );
  }
  const out: Record<string, IntegrationOAuthClientConfig> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!key.trim()) {
      throw new Error("OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON contains an empty issuer key");
    }
    const result = IntegrationOAuthClientConfigSchema.safeParse(value);
    if (!result.success) {
      throw new Error(
        `OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON client for ${key} is invalid: ${result.error.message}`,
      );
    }
    out[key] = result.data;
  }
  return out;
}

/**
 * The operator-registered client for one authorization server, matched by
 * exact issuer/URL key first and then trailing-slash-insensitively. The OAuth
 * start flow and the connector catalog's connectability projection share this
 * so a catalog row is offered exactly when a start would find a client.
 */
export function findIntegrationsOauthClient(
  configured: Readonly<Record<string, IntegrationOAuthClientConfig>>,
  candidates: readonly string[],
): IntegrationOAuthClientConfig | null {
  return findIntegrationsOauthClientEntry(configured, candidates)?.entry ?? null;
}

/** `findIntegrationsOauthClient`, with the configured key it matched. */
export function findIntegrationsOauthClientEntry(
  configured: Readonly<Record<string, IntegrationOAuthClientConfig>>,
  candidates: readonly string[],
): { key: string; entry: IntegrationOAuthClientConfig } | null {
  const normalize = (value: string) => value.replace(/\/+$/, "");
  for (const key of new Set(candidates.flatMap((candidate) => [candidate, normalize(candidate)]))) {
    const entry = configured[key];
    if (entry) return { key, entry };
  }
  const normalizedCandidates = new Set(candidates.map(normalize));
  for (const [key, entry] of Object.entries(configured)) {
    if (normalizedCandidates.has(normalize(key))) return { key, entry };
  }
  return null;
}

export const SocialOAuthClientConfigSchema = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1).optional(),
});
export type SocialOAuthClientConfig = z.infer<typeof SocialOAuthClientConfigSchema>;

const SOCIAL_OAUTH_PROVIDER_IDS = ["x", "reddit"] as const;

export function parseSocialOauthClientsJson(
  raw: string | undefined,
): Partial<Record<(typeof SOCIAL_OAUTH_PROVIDER_IDS)[number], SocialOAuthClientConfig>> {
  if (!raw?.trim() || raw.trim() === "{}") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`OPENGENI_SOCIAL_OAUTH_CLIENTS_JSON must be valid JSON: ${message}`, {
      cause: error,
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      "OPENGENI_SOCIAL_OAUTH_CLIENTS_JSON must be a JSON object keyed by social provider id",
    );
  }
  const out: Partial<Record<(typeof SOCIAL_OAUTH_PROVIDER_IDS)[number], SocialOAuthClientConfig>> =
    {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!SOCIAL_OAUTH_PROVIDER_IDS.includes(key as (typeof SOCIAL_OAUTH_PROVIDER_IDS)[number])) {
      throw new Error(
        `OPENGENI_SOCIAL_OAUTH_CLIENTS_JSON provider ${key} is not supported (expected: ${SOCIAL_OAUTH_PROVIDER_IDS.join(", ")})`,
      );
    }
    const result = SocialOAuthClientConfigSchema.safeParse(value);
    if (!result.success) {
      throw new Error(
        `OPENGENI_SOCIAL_OAUTH_CLIENTS_JSON client for ${key} is invalid: ${result.error.message}`,
      );
    }
    out[key as (typeof SOCIAL_OAUTH_PROVIDER_IDS)[number]] = result.data;
  }
  return out;
}

export function parseStaticUsageLimitsJson(raw: string): StaticUsageLimitsConfig {
  if (!raw.trim() || raw.trim() === "{}") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`OPENGENI_STATIC_USAGE_LIMITS_JSON must be valid JSON: ${message}`, {
      cause: error,
    });
  }
  return StaticUsageLimits.parse(parsed);
}

export function parseStaticEntitlementsJson(raw: string): EntitlementsConfig {
  if (!raw.trim() || raw.trim() === "{}") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`OPENGENI_STATIC_ENTITLEMENTS_JSON must be valid JSON: ${message}`, {
      cause: error,
    });
  }
  return Entitlements.parse(parsed);
}

function calculateEntryCostMicros(pricing: ModelPricing, entry: ModelUsageInput): number {
  const inputTokens = positiveInt(entry.inputTokens);
  const outputTokens = positiveInt(entry.outputTokens);
  const cachedTokens = Math.min(inputTokens, cachedInputTokens(entry));
  const cacheWriteTokens = Math.min(
    Math.max(0, inputTokens - cachedTokens),
    cacheWriteInputTokens(entry),
  );
  const uncachedInputTokens = Math.max(0, inputTokens - cachedTokens - cacheWriteTokens);
  const cachedInputRate =
    pricing.cachedInputMicrosPerMillionTokens ?? pricing.inputMicrosPerMillionTokens;
  const cacheWriteRate =
    pricing.cacheWriteMicrosPerMillionTokens ?? pricing.inputMicrosPerMillionTokens;
  return (
    Math.ceil((uncachedInputTokens * pricing.inputMicrosPerMillionTokens) / 1_000_000) +
    Math.ceil((cachedTokens * cachedInputRate) / 1_000_000) +
    Math.ceil((cacheWriteTokens * cacheWriteRate) / 1_000_000) +
    Math.ceil((outputTokens * pricing.outputMicrosPerMillionTokens) / 1_000_000)
  );
}

function cachedInputTokens(entry: ModelUsageInput): number {
  const details = Array.isArray(entry.inputTokensDetails)
    ? entry.inputTokensDetails
    : entry.inputTokensDetails
      ? [entry.inputTokensDetails]
      : [];
  let total = 0;
  for (const detail of details) {
    total +=
      positiveInt(detail.cached_tokens) +
      positiveInt(detail.cachedInputTokens) +
      positiveInt(detail.cached_input_tokens);
  }
  return total;
}

function cacheWriteInputTokens(entry: ModelUsageInput): number {
  const details = Array.isArray(entry.inputTokensDetails)
    ? entry.inputTokensDetails
    : entry.inputTokensDetails
      ? [entry.inputTokensDetails]
      : [];
  let total = 0;
  for (const detail of details) {
    total += positiveInt(detail.cache_write_tokens ?? detail.cacheWriteTokens);
  }
  return total;
}

function positiveInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * Setup bound for Opengeni's own MCP servers. They are the deployment's API,
 * which is briefly slow while it restarts or is under load; the client's
 * 5-second default turned that into failed turns. Tool calls are unaffected.
 */
export const FIRST_PARTY_MCP_SETUP_TIMEOUT_MS = 30_000;

/**
 * Call bound for Opengeni's own tools. The API bounds each of them itself;
 * some, like publishing a large file, rightly take minutes. The client's
 * 60-second default gave up on those while the API went on to finish them,
 * leaving the agent an ambiguous timeout for work that succeeded. Four
 * minutes stays inside the API server's 255-second idle timeout, which ends a
 * response that sends nothing for longer. A cancelled turn still aborts a
 * call at once.
 */
export const FIRST_PARTY_MCP_CALL_TIMEOUT_MS = 4 * 60_000;

function ensureBuiltInMcpServers(settings: Settings): Settings["mcpServers"] {
  const existing = settings.mcpServers.filter((server) => server.id !== "opengeni");
  const firstPartyMcpUrl = firstPartyMcpServerUrl(settings);
  const firstPartyFilesMcpUrl = firstPartyFilesMcpServerUrl(firstPartyMcpUrl);
  const firstPartyDocsMcpUrl = firstPartyDocumentsMcpServerUrl(firstPartyMcpUrl);
  const hasFiles = existing.some((server) => server.id === "files");
  const hasDocs = existing.some((server) => server.id === "docs");
  return [
    {
      id: "opengeni",
      name: "Opengeni",
      url: firstPartyMcpUrl,
      // The opengeni server's tools/list response is permission-scoped: it
      // varies by the calling session's delegated grant (e.g. a manager
      // session sees sessions_*/environment_* tools that a worker session
      // does not). The OpenAI Agents SDK caches tools/list in a process-global
      // map keyed only by the MCP server name, which is identical for every
      // session in the worker process. Caching here would let the first
      // session to warm the cache dictate what every later session sees,
      // regardless of permissions. tools/list is a cheap per-turn call, so we
      // never cache it. (The files server pins allowedTools to a single
      // permission-invariant tool and docs is already uncached, so both stay
      // safe to cache / leave as-is.)
      cacheToolsList: false,
      timeoutMs: FIRST_PARTY_MCP_CALL_TIMEOUT_MS,
      setupTimeoutMs: FIRST_PARTY_MCP_SETUP_TIMEOUT_MS,
      // App actions act as a person. The worker decides per call whether one
      // waits for the person's confirmation in the chat (a change without full
      // access) or runs at once (a read, or full access); the API enforces it.
      // A bot send follows the person's own Slack send permission in an
      // interactive chat; the worker decides it per call the same way.
      // An agent's request to attach a repository always waits for a person,
      // and the API attaches only a call a person approved.
      requireApproval: [
        "admin_action_call",
        "slack_bot_send_prepared_message",
        "github_repository_attach",
      ],
    },
    ...(hasFiles
      ? []
      : [
          {
            id: "files",
            name: "Files",
            url: firstPartyFilesMcpUrl,
            allowedTools: ["files_get_download_url"],
            cacheToolsList: true,
            setupTimeoutMs: FIRST_PARTY_MCP_SETUP_TIMEOUT_MS,
          },
        ]),
    ...(hasDocs
      ? []
      : [
          {
            id: "docs",
            name: "Knowledge",
            url: firstPartyDocsMcpUrl,
            allowedTools: ["knowledge_search", "knowledge_get", "knowledge_browse"],
            cacheToolsList: false,
            setupTimeoutMs: FIRST_PARTY_MCP_SETUP_TIMEOUT_MS,
          },
        ]),
    ...existing,
  ];
}

/**
 * The sandbox/external base URL of Opengeni's first-party MCP endpoint, as a
 * `{workspaceId}` template. Codemode and remote placements use this route.
 *
 * BINDING CONTRACT (`opengeniMcpUrl`):
 *   - STANDALONE (unset): falls back to the loopback default.
 *   - EMBEDDED / MOUNTED (must set): when Opengeni's API is mounted as a host
 *     sub-app under a prefix (e.g. `https://host/og/v1/...`), the loopback
 *     default is WRONG — the worker runs in the host process and `127.0.0.1:
 *     ${apiPort}` is not where the mounted, sandbox-routable MCP lives. The host
 *     MUST set `OPENGENI_MCP_URL` to the externally/sandbox-routable base (a
 *     `{workspaceId}` template, or a concrete base that gets re-scoped). This is
 *     the one binding a mounted embed cannot leave unset.
 */
export function firstPartyMcpBaseUrl(settings: Settings): string {
  return (
    settings.opengeniMcpUrl ??
    `http://127.0.0.1:${settings.apiPort}/v1/workspaces/{workspaceId}/mcp`
  );
}

/**
 * Worker-side first-party MCP base. It never inherits the public/tunnel URL:
 * an operator may intentionally expose that route to Modal or a Connected
 * Machine, while the worker should still use loopback or cluster service DNS.
 */
export function firstPartyMcpInternalBaseUrl(settings: Settings): string {
  return (
    settings.opengeniMcpInternalUrl ??
    `http://127.0.0.1:${settings.apiPort}/v1/workspaces/{workspaceId}/mcp`
  );
}

function scopedFirstPartyMcpUrl(raw: string, workspaceId: string): string {
  if (raw.includes("{workspaceId}")) {
    return raw.replaceAll("{workspaceId}", workspaceId);
  }
  const url = new URL(raw);
  url.pathname = `/v1/workspaces/${workspaceId}/mcp`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function firstPartyMcpWorkspaceUrl(settings: Settings, workspaceId: string): string {
  return scopedFirstPartyMcpUrl(firstPartyMcpBaseUrl(settings), workspaceId);
}

export function firstPartyMcpInternalWorkspaceUrl(settings: Settings, workspaceId: string): string {
  return scopedFirstPartyMcpUrl(firstPartyMcpInternalBaseUrl(settings), workspaceId);
}

export function codemodeWorkspaceUrl(settings: Settings, workspaceId: string): string {
  if (settings.opengeniMcpUrl) {
    const url = new URL(firstPartyMcpWorkspaceUrl(settings, workspaceId));
    if (!url.pathname.endsWith("/mcp")) {
      throw new Error("First-party MCP URL cannot be projected to the Codemode endpoint");
    }
    url.pathname = `${url.pathname.slice(0, -4)}/codemode`;
    return url.toString();
  }

  // Codemode executes inside the selected placement, not beside the worker.
  // Local Docker reaches the host through Docker's canonical host alias; an
  // in-process local sandbox uses loopback; remote managed providers use the
  // deployment's public origin. `OPENGENI_MCP_URL` above remains the explicit
  // escape hatch for mounted deployments and local remote-provider tunnels.
  const executionOrigin =
    settings.sandboxBackend === "docker"
      ? `http://host.docker.internal:${settings.apiPort}`
      : settings.sandboxBackend === "local"
        ? `http://127.0.0.1:${settings.apiPort}`
        : (settings.publicBaseUrl ?? `http://127.0.0.1:${settings.apiPort}`);
  const url = new URL(executionOrigin);
  url.pathname = `${url.pathname.replace(/\/+$/u, "")}/v1/workspaces/${workspaceId}/codemode`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function firstPartyMcpServerUrl(settings: Settings): string {
  return firstPartyMcpBaseUrl(settings);
}

function firstPartyDocumentsMcpServerUrl(mcpUrl: string): string {
  return `${mcpUrl.replace(/\/+$/, "")}/docs`;
}

function firstPartyFilesMcpServerUrl(mcpUrl: string): string {
  return `${mcpUrl.replace(/\/+$/, "")}/files`;
}

const MODAL_DESKTOP_IMAGE_DIGEST_REF = /@sha256:[0-9a-f]{64}$/i;

function isDigestPinnedModalDesktopImage(settings: Settings): boolean {
  if (settings.modalImageId) return true;
  return (
    typeof settings.modalImageRef === "string" &&
    MODAL_DESKTOP_IMAGE_DIGEST_REF.test(settings.modalImageRef)
  );
}

export type TrustedProxyCidr = {
  address: string;
  prefix: number;
  family: "ipv4" | "ipv6";
};

/**
 * Parse `OPENGENI_API_TRUSTED_PROXY_CIDRS`: comma-separated IPv4/IPv6 CIDRs or
 * single addresses. Throws on any malformed entry so a typo can never widen or
 * silently disable the trusted proxy set.
 */
export function trustedProxyCidrEntries(raw: string): TrustedProxyCidr[] {
  const entries: TrustedProxyCidr[] = [];
  for (const entry of raw.split(",")) {
    const value = entry.trim();
    if (!value) continue;
    const slash = value.indexOf("/");
    const address = slash < 0 ? value : value.slice(0, slash);
    const version = isIP(address);
    const family = version === 4 ? "ipv4" : version === 6 ? "ipv6" : null;
    const maxPrefix = family === "ipv4" ? 32 : 128;
    const prefixText = slash < 0 ? String(maxPrefix) : value.slice(slash + 1);
    const prefix = /^\d{1,3}$/u.test(prefixText) ? Number(prefixText) : Number.NaN;
    if (!family || !Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
      throw new Error(
        `OPENGENI_API_TRUSTED_PROXY_CIDRS entry "${value.slice(0, 64)}" is not an IP address or CIDR range`,
      );
    }
    entries.push({ address, prefix, family });
  }
  return entries;
}

/**
 * Parse `OPENGENI_LOCAL_ALLOWED_ORIGINS`: comma-separated exact browser origins
 * (`http(s)://host[:port]`, no path, query, credentials, or wildcard). Throws on
 * any malformed entry so a typo can never widen or silently disable the local
 * browser boundary.
 */
export function localAllowedOriginEntries(raw: string | undefined): string[] {
  return exactOriginEntries(raw, "OPENGENI_LOCAL_ALLOWED_ORIGINS", "http://127.0.0.1:5173");
}

/** Exact viewer origins, separate from the API's browser/CORS policy. */
export function interactionViewerOriginEntries(raw: string | undefined): string[] {
  return exactOriginEntries(raw, "OPENGENI_INTERACTION_VIEWER_ORIGINS", "https://app.example.com");
}

/**
 * Parse `OPENGENI_LANDING_ORIGINS`: comma-separated exact marketing-site origins
 * allowed to read `GET /v1/auth/display-identity` with cookies. Same strict
 * exact-origin rules as {@link localAllowedOriginEntries}.
 */
export function landingOriginEntries(raw: string | undefined): string[] {
  return exactOriginEntries(raw, "OPENGENI_LANDING_ORIGINS", "https://www.example.com");
}

function exactOriginEntries(raw: string | undefined, variable: string, example: string): string[] {
  const origins: string[] = [];
  for (const entry of (raw ?? "").split(",")) {
    const value = entry.trim();
    if (!value) continue;
    let url: URL | null = null;
    try {
      url = new URL(value);
    } catch {
      url = null;
    }
    if (
      !url ||
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password ||
      url.hostname.includes("*") ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      value.endsWith("?") ||
      value.endsWith("#")
    ) {
      throw new Error(
        `${variable} entry "${value.slice(0, 64)}" is not an exact http(s) origin such as ${example}`,
      );
    }
    origins.push(url.origin);
  }
  return origins;
}

const LOCAL_SANDBOX_API_ROUTES: readonly RegExp[] = [
  // Codemode calls, journal reads, catalog, and the Site/SDK proxy.
  /^\/v1\/workspaces\/[^/]+\/codemode(?:\/|$)/u,
  // First-party MCP, including its /docs and /files servers.
  /^\/v1\/workspaces\/[^/]+\/mcp(?:\/|$)/u,
  // The personal GitHub HTTPS smart-Git broker.
  /^\/v1\/git\/personal\/[A-Za-z0-9_-]{43}\/(?:info\/refs|git-upload-pack|git-receive-pack)$/u,
  // The personal GitHub gateway `gh` uses as the person.
  /^\/v1\/github\/personal\/gateway\/(?:api|uploads|git)(?:\/|$)/u,
];

/**
 * Local development only: whether a normalized API path is one a sandbox calls
 * (Codemode, first-party MCP, the personal Git broker and GitHub gateway). The Linux Docker
 * sandbox route relays only these, and the local API serves only these on the
 * addresses that only sandboxes use (see `apps/api/src/http/local-browser-boundary.ts`).
 */
export function localSandboxApiRouteAllowed(pathname: string): boolean {
  return LOCAL_SANDBOX_API_ROUTES.some((route) => route.test(pathname));
}

/**
 * Published Sites serve untrusted HTML, so their domain must not hold or sit
 * inside the console or API hosts: a Site could otherwise read or set their
 * cookies. A separate registrable domain is required (see
 * docs/published-sites.md); this catches the nesting a host check can see.
 */
export function validateSitesDomain(
  settings: Pick<Settings, "sitesDomain" | "publicBaseUrl" | "webBaseUrl">,
): void {
  if (settings.sitesDomain === undefined) return;
  let domain: string;
  try {
    domain = normalizeSitesDomain(settings.sitesDomain);
  } catch {
    throw new Error("OPENGENI_SITES_DOMAIN must be a domain name such as sites.example.com");
  }
  const hosts: Array<[string, string | undefined]> = [
    ["OPENGENI_PUBLIC_BASE_URL", settings.publicBaseUrl],
    ["OPENGENI_WEB_BASE_URL", settings.webBaseUrl],
  ];
  for (const [name, url] of hosts) {
    if (!url) continue;
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/u, "");
    if (host === domain || host.endsWith(`.${domain}`) || domain.endsWith(`.${host}`))
      throw new Error(
        `OPENGENI_SITES_DOMAIN (${domain}) must be a separate domain from the console and API: ${name} uses ${host}`,
      );
  }
}

/** A deployment's own transcription account must be usable, and the default must exist. */
function validateRecordingTranscriptionSettings(settings: Settings): void {
  if (
    settings.recordingAzureSpeechEndpoint &&
    !settings.recordingAzureSpeechApiKey &&
    !deploymentAzureEntraCredential(settings)
  ) {
    throw new Error(
      "OPENGENI_RECORDING_AZURE_SPEECH_ENDPOINT needs OPENGENI_RECORDING_AZURE_SPEECH_API_KEY, or AZURE_TENANT_ID and AZURE_CLIENT_ID with AZURE_FEDERATED_TOKEN_FILE or AZURE_CLIENT_SECRET",
    );
  }
  for (const [env, value] of [
    ["OPENGENI_RECORDING_TRANSCRIPTION_DEFAULT", settings.recordingTranscriptionDefault],
    ["OPENGENI_RECORDING_LIVE_TRANSCRIPTION", settings.recordingLiveTranscription],
    ["OPENGENI_SPEECH_TO_TEXT_PINNED", settings.speechToTextPinned],
  ] as const) {
    const provider = value?.split("/")[0];
    if (!provider) continue;
    if (!SPEECH_TO_TEXT_PROVIDER_IDS.includes(provider)) {
      throw new Error(`${env} must name one of ${SPEECH_TO_TEXT_PROVIDER_IDS.join(", ")}`);
    }
    if (
      provider === "azure-speech" &&
      !settings.recordingAzureSpeechEndpoint &&
      !settings.voiceInputMaiEndpoint
    ) {
      throw new Error(
        `${env} names azure-speech but OPENGENI_RECORDING_AZURE_SPEECH_ENDPOINT is not set`,
      );
    }
    if (provider === "aws-transcribe" && !settings.awsTranscribeRegion) {
      throw new Error(`${env} names aws-transcribe but OPENGENI_AWS_TRANSCRIBE_REGION is not set`);
    }
  }
}

function validateSettings(settings: Settings, source: NodeJS.ProcessEnv = process.env): void {
  assertSandboxBackendNotRetired(settings.sandboxBackend);
  assertSandboxBackendNotRetired(settings.deploymentSandboxBackend);
  temporalConnectionOptions(settings);
  const rotationIssues = signingSecretRotationIssues(settings);
  if (rotationIssues.length > 0) throw new Error(rotationIssues.join("; "));
  localAllowedOriginEntries(settings.localAllowedOrigins);
  interactionViewerOriginEntries(settings.interactionViewerOrigins);
  landingOriginEntries(settings.landingOrigins);
  validateSitesDomain(settings);
  if (settings.managedEmailDelivery === "smtp") {
    resolveSmtpDeliverySettings(settings);
    if (settings.resendApiKey) {
      throw new Error(
        "OPENGENI_RESEND_API_KEY must be unset when OPENGENI_MANAGED_EMAIL_DELIVERY=smtp",
      );
    }
  } else {
    // A relay that is configured but not selected must never fall back to
    // another provider without the operator noticing.
    const stray = SMTP_DELIVERY_ENV_NAMES.find(
      (name) => optionalEnvironmentValue(name, source) !== undefined,
    );
    if (stray) {
      throw new Error(
        `${stray} is set but OPENGENI_MANAGED_EMAIL_DELIVERY is ${settings.managedEmailDelivery}; set OPENGENI_MANAGED_EMAIL_DELIVERY=smtp to send through the SMTP relay, or unset the OPENGENI_SMTP_* settings`,
      );
    }
  }
  if (
    settings.organizationUserSetupEmailTokenTransport === "query" &&
    !settings.organizationUserSetupQueryEdgeSanitizationConfirmed
  ) {
    throw new Error(
      "OPENGENI_ORGANIZATION_USER_SETUP_QUERY_EDGE_SANITIZATION_CONFIRMED=true is required when OPENGENI_ORGANIZATION_USER_SETUP_EMAIL_TOKEN_TRANSPORT=query",
    );
  }
  if (settings.goalIdleBackoffMs.some((delayMs) => delayMs > settings.goalIdleBackoffMaxMs)) {
    throw new Error(
      `OPENGENI_GOAL_IDLE_BACKOFF_MS entries must not exceed OPENGENI_GOAL_IDLE_BACKOFF_MAX_MS (${settings.goalIdleBackoffMaxMs})`,
    );
  }
  if (settings.defaultOrganizationEmailDomains && !settings.defaultOrganizationId) {
    throw new Error(
      "OPENGENI_DEFAULT_ORGANIZATION_EMAIL_DOMAINS requires OPENGENI_DEFAULT_ORGANIZATION_ID",
    );
  }
  if (settings.defaultOrganizationId && settings.productAccessMode !== "managed") {
    throw new Error(
      "OPENGENI_DEFAULT_ORGANIZATION_ID requires OPENGENI_PRODUCT_ACCESS_MODE=managed",
    );
  }
  validateRecordingTranscriptionSettings(settings);
  // A former first-party name (site_*) is the same tool as its successor (app_*).
  const currentToolName = (tool: string) => firstPartyMcpToolAliasTarget(tool) ?? tool;
  const allowedFirstPartyMcpTools = new Set(
    (settings.allowedFirstPartyMcpTools ?? FIRST_PARTY_MCP_TOOL_NAMES).map(currentToolName),
  );
  const disallowedDefaults = (settings.defaultFirstPartyMcpTools ?? []).filter(
    (tool) => !allowedFirstPartyMcpTools.has(currentToolName(tool)),
  );
  if (disallowedDefaults.length > 0) {
    throw new Error(
      `OPENGENI_DEFAULT_FIRST_PARTY_MCP_TOOLS must be a subset of OPENGENI_ALLOWED_FIRST_PARTY_MCP_TOOLS: ${disallowedDefaults.join(", ")}`,
    );
  }
  if (settings.productAccessMode === "managed") {
    if (settings.onePasswordFakeTokens && !["local", "test"].includes(settings.environment)) {
      throw new Error(
        "OPENGENI_ONEPASSWORD_FAKE_TOKENS is a local development switch and is refused by the managed runtime",
      );
    }
    if (!settings.publicBaseUrl) {
      throw new Error(
        "OPENGENI_PUBLIC_BASE_URL is required when OPENGENI_PRODUCT_ACCESS_MODE=managed",
      );
    }
    if (settings.signupChallengeEnabled) {
      if (
        !settings.signupChallengeSiteKey ||
        !settings.signupChallengeSecretKey ||
        !settings.signupChallengeHostnames.trim()
      ) {
        throw new Error(
          "Signup challenge requires site key, secret key, and explicit allowed hostnames",
        );
      }
      if (
        !["local", "test"].includes(settings.environment) &&
        [settings.signupChallengeSiteKey, settings.signupChallengeSecretKey].some((key) =>
          /^(1x|2x|3x)0+/.test(key),
        )
      ) {
        throw new Error("Turnstile test keys are forbidden outside local/test");
      }
    }
    if (!settings.betterAuthSecret) {
      throw new Error(
        "OPENGENI_BETTER_AUTH_SECRET is required when OPENGENI_PRODUCT_ACCESS_MODE=managed",
      );
    }
    if (!settings.delegationSecret) {
      throw new Error(
        "OPENGENI_DELEGATION_SECRET is required when OPENGENI_PRODUCT_ACCESS_MODE=managed",
      );
    }
    if (
      settings.managedAuthSessionSetMode !== "legacy" &&
      !["local", "test"].includes(settings.environment) &&
      !settings.publicBaseUrl.startsWith("https://")
    ) {
      throw new Error(
        "OPENGENI_PUBLIC_BASE_URL must use https when browser session sets are enabled outside local/test",
      );
    }
    if (
      settings.managedEmailDelivery === "resend" &&
      !["local", "test"].includes(settings.environment) &&
      !settings.resendApiKey
    ) {
      throw new Error("OPENGENI_RESEND_API_KEY is required for managed mode outside local/test");
    }
    if (settings.managedEmailDelivery === "disabled" && settings.resendApiKey) {
      throw new Error(
        "OPENGENI_RESEND_API_KEY must be unset when OPENGENI_MANAGED_EMAIL_DELIVERY=disabled",
      );
    }
    if (settings.managedEmailDelivery === "ses") {
      if (settings.resendApiKey) {
        throw new Error(
          "OPENGENI_RESEND_API_KEY must be unset when OPENGENI_MANAGED_EMAIL_DELIVERY=ses",
        );
      }
      if (!settings.sesRegion) {
        throw new Error(
          "OPENGENI_SES_REGION is required when OPENGENI_MANAGED_EMAIL_DELIVERY=ses; set it to the AWS region where your sender identity is verified, for example eu-west-1",
        );
      }
      if (
        settings.emailFrom === DEFAULT_MANAGED_EMAIL_FROM &&
        !["local", "test"].includes(settings.environment)
      ) {
        throw new Error(
          'OPENGENI_EMAIL_FROM is required when OPENGENI_MANAGED_EMAIL_DELIVERY=ses; set it to a sender on an identity verified in Amazon SES, for example "Opengeni <opengeni@example.com>"',
        );
      }
    }
    if (!["local", "test"].includes(settings.environment) && !settings.environmentsEncryptionKey) {
      throw new Error(
        "OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY is required for managed mode outside local/test",
      );
    }
  }
  if (
    Boolean(settings.managedAuthGoogleClientId) !== Boolean(settings.managedAuthGoogleClientSecret)
  ) {
    throw new Error(
      "OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_ID and OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_SECRET must be configured together",
    );
  }
  if (
    Boolean(settings.managedAuthGithubClientId) !== Boolean(settings.managedAuthGithubClientSecret)
  ) {
    throw new Error(
      "OPENGENI_MANAGED_AUTH_GITHUB_CLIENT_ID and OPENGENI_MANAGED_AUTH_GITHUB_CLIENT_SECRET must be configured together",
    );
  }
  const appleRequired = [
    settings.managedAuthAppleClientId,
    settings.managedAuthAppleTeamId,
    settings.managedAuthAppleKeyId,
    settings.managedAuthApplePrivateKey,
  ];
  const appleConfigured = appleRequired.every(Boolean);
  if (
    !appleConfigured &&
    (appleRequired.some(Boolean) || settings.managedAuthAppleAppBundleIdentifier)
  ) {
    throw new Error(
      "OPENGENI_MANAGED_AUTH_APPLE_CLIENT_ID, OPENGENI_MANAGED_AUTH_APPLE_TEAM_ID, OPENGENI_MANAGED_AUTH_APPLE_KEY_ID, and OPENGENI_MANAGED_AUTH_APPLE_PRIVATE_KEY must be configured together",
    );
  }
  const microsoftCertificate = Boolean(
    settings.managedAuthMicrosoftPrivateKey || settings.managedAuthMicrosoftCertificateThumbprint,
  );
  const microsoftConfigured =
    Boolean(settings.managedAuthMicrosoftClientId) &&
    (microsoftCertificate
      ? Boolean(
          settings.managedAuthMicrosoftPrivateKey &&
          settings.managedAuthMicrosoftCertificateThumbprint &&
          !settings.managedAuthMicrosoftClientSecret,
        )
      : Boolean(settings.managedAuthMicrosoftClientSecret));
  if (
    !microsoftConfigured &&
    (settings.managedAuthMicrosoftClientId ||
      microsoftCertificate ||
      settings.managedAuthMicrosoftClientSecret)
  ) {
    throw new Error(
      "OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_ID needs either OPENGENI_MANAGED_AUTH_MICROSOFT_PRIVATE_KEY with OPENGENI_MANAGED_AUTH_MICROSOFT_CERTIFICATE_THUMBPRINT, or OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_SECRET (not both)",
    );
  }
  if (settings.managedAuthSignUpMicrosoftOnly && !microsoftConfigured) {
    throw new Error(
      "OPENGENI_MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY needs Microsoft sign-in: set OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_ID and its client secret or certificate",
    );
  }
  if (settings.allowedUserEmailDomains !== undefined && settings.allowedUserEmails === undefined) {
    throw new Error("allowedUserEmailDomains needs allowedUserEmails (an empty list lists none)");
  }
  const managedSocialAuthConfigured = Boolean(
    settings.managedAuthGoogleClientId ||
    settings.managedAuthGithubClientId ||
    appleConfigured ||
    microsoftConfigured,
  );
  if (managedSocialAuthConfigured) {
    if (settings.productAccessMode !== "managed") {
      throw new Error(
        "Managed social authentication requires OPENGENI_PRODUCT_ACCESS_MODE=managed",
      );
    }
    const publicOrigin = canonicalPublicOrigin(settings.publicBaseUrl);
    if (!publicOrigin) {
      throw new Error(
        "OPENGENI_PUBLIC_BASE_URL must be a credential-free HTTP(S) origin when managed social authentication is configured",
      );
    }
    if (!publicOrigin.startsWith("https://") && !["local", "test"].includes(settings.environment)) {
      throw new Error(
        "OPENGENI_PUBLIC_BASE_URL must use https when managed social authentication is configured outside local/test",
      );
    }
  }
  // The retired MCP-only name must never be ignored silently: a deployment
  // that trusted forwarded addresses would fall back to the transport peer.
  // "0" (the old .env.example value) means the same as the new default.
  const retiredTrustedProxyHops = source.OPENGENI_MCP_OAUTH_TRUSTED_PROXY_HOPS?.trim();
  if (retiredTrustedProxyHops && retiredTrustedProxyHops !== "0") {
    throw new Error(
      "OPENGENI_MCP_OAUTH_TRUSTED_PROXY_HOPS was renamed to OPENGENI_API_TRUSTED_PROXY_HOPS, which now sets the client address for every API rate limit and auth session; rename the variable",
    );
  }
  if (
    settings.orchestrator === "postgres" &&
    settings.orchestratorDrain === "true" &&
    !settings.temporalHostConfigured
  ) {
    // The drain would otherwise connect to the built-in 127.0.0.1:7233.
    throw new Error(
      "OPENGENI_ORCHESTRATOR_DRAIN=true needs OPENGENI_TEMPORAL_HOST: set it to the Temporal server being drained, or use OPENGENI_ORCHESTRATOR_DRAIN=auto (drains only when the host is set)",
    );
  }
  const trustedProxyCidrs = trustedProxyCidrEntries(settings.apiTrustedProxyCidrs);
  if (trustedProxyCidrs.length > 0 && settings.apiTrustedProxyHops === 0) {
    throw new Error(
      "OPENGENI_API_TRUSTED_PROXY_CIDRS requires OPENGENI_API_TRUSTED_PROXY_HOPS greater than 0",
    );
  }
  if (settings.mcpOauthEnabled) {
    if (settings.productAccessMode === "configured") {
      throw new Error(
        "OPENGENI_MCP_OAUTH_ENABLED=true requires managed or local product access mode",
      );
    }
    const publicOrigin = canonicalPublicOrigin(settings.publicBaseUrl);
    if (!publicOrigin) {
      throw new Error(
        "OPENGENI_PUBLIC_BASE_URL must be a credential-free HTTP(S) origin when OPENGENI_MCP_OAUTH_ENABLED=true",
      );
    }
    if (!publicOrigin.startsWith("https://") && !["local", "test"].includes(settings.environment)) {
      throw new Error(
        "OPENGENI_PUBLIC_BASE_URL must use https when OPENGENI_MCP_OAUTH_ENABLED=true outside local/test",
      );
    }
  }
  environmentsEncryptionKeyBytes(settings);
  if (settings.integrationsEnabled) {
    if (settings.productAccessMode === "managed" && !settings.publicBaseUrl) {
      throw new Error(
        "OPENGENI_PUBLIC_BASE_URL is required when OPENGENI_INTEGRATIONS_ENABLED=true and OPENGENI_PRODUCT_ACCESS_MODE=managed",
      );
    }
    if (
      settings.publicBaseUrl &&
      !settings.publicBaseUrl.startsWith("https://") &&
      !["local", "test"].includes(settings.environment)
    ) {
      throw new Error(
        "OPENGENI_PUBLIC_BASE_URL must use https when OPENGENI_INTEGRATIONS_ENABLED=true outside local/test",
      );
    }
    if (!settings.integrationsStateSecret && !["local", "test"].includes(settings.environment)) {
      throw new Error(
        "OPENGENI_INTEGRATIONS_STATE_SECRET is required when OPENGENI_INTEGRATIONS_ENABLED=true outside local/test",
      );
    }
  }
  if (
    Boolean(settings.microsoftDynamicsClientId?.trim()) !==
    Boolean(settings.microsoftDynamicsClientSecret?.trim())
  ) {
    throw new Error(
      "OPENGENI_MICROSOFT_DYNAMICS_CLIENT_ID and OPENGENI_MICROSOFT_DYNAMICS_CLIENT_SECRET must be configured together",
    );
  }
  if (Boolean(settings.slackClientId) !== Boolean(settings.slackClientSecret)) {
    throw new Error(
      "OPENGENI_SLACK_CLIENT_ID and OPENGENI_SLACK_CLIENT_SECRET must be configured together",
    );
  }
  if (settings.slackClientId) {
    if (!settings.publicBaseUrl) {
      throw new Error(
        "OPENGENI_PUBLIC_BASE_URL is required when the Opengeni Slack app is configured",
      );
    }
    if (
      !settings.publicBaseUrl.startsWith("https://") &&
      !["local", "test"].includes(settings.environment)
    ) {
      throw new Error(
        "OPENGENI_PUBLIC_BASE_URL must use https when the Opengeni Slack app is configured outside local/test",
      );
    }
    if (!settings.integrationsStateSecret) {
      throw new Error(
        "OPENGENI_INTEGRATIONS_STATE_SECRET is required when the Opengeni Slack app is configured",
      );
    }
  }
  if (settings.antigravitySubscriptionEnabled) {
    if (
      !settings.antigravityOAuthClientId ||
      !settings.antigravityOAuthClientSecret ||
      !settings.antigravityOAuthRedirectUri ||
      !settings.antigravityClientVersion ||
      !settings.antigravityClientBuild ||
      settings.antigravitySubscriptionModels.length === 0
    ) {
      throw new Error(
        "Google Antigravity requires OPENGENI_ANTIGRAVITY_OAUTH_CLIENT_ID, OPENGENI_ANTIGRAVITY_OAUTH_CLIENT_SECRET, OPENGENI_ANTIGRAVITY_OAUTH_REDIRECT_URI, OPENGENI_ANTIGRAVITY_CLIENT_VERSION, OPENGENI_ANTIGRAVITY_CLIENT_BUILD and OPENGENI_ANTIGRAVITY_SUBSCRIPTION_MODELS",
      );
    }
    if (
      !/^\d+\.\d+\.\d+$/u.test(settings.antigravityClientVersion) ||
      !/^\d{1,20}$/u.test(settings.antigravityClientBuild)
    ) {
      throw new Error(
        "OPENGENI_ANTIGRAVITY_CLIENT_VERSION must look like 1.2.3 and OPENGENI_ANTIGRAVITY_CLIENT_BUILD must be a number",
      );
    }
    if (settings.productAccessMode !== "managed" || !settings.environmentsEncryptionKey) {
      throw new Error(
        "Google Antigravity requires managed mode and OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY",
      );
    }
    // The sign-in page of the OAuth client shows the code to paste, so the redirect is
    // whatever page the client is registered with, not an Opengeni route.
    const callback = new URL(settings.antigravityOAuthRedirectUri);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(callback.hostname);
    if (
      (callback.protocol !== "https:" && !(callback.protocol === "http:" && loopback)) ||
      callback.username ||
      callback.password ||
      callback.hash
    ) {
      throw new Error(
        "OPENGENI_ANTIGRAVITY_OAUTH_REDIRECT_URI must be an HTTPS URL (or a loopback HTTP URL) without credentials or fragment",
      );
    }
  }
  if (
    Boolean(settings.githubPersonalOauthClientId) !==
    Boolean(settings.githubPersonalOauthClientSecret)
  ) {
    throw new Error(
      "OPENGENI_GITHUB_PERSONAL_OAUTH_CLIENT_ID and OPENGENI_GITHUB_PERSONAL_OAUTH_CLIENT_SECRET must be configured together",
    );
  }
  if (settings.githubPersonalOauthEnabled) {
    if (!settings.integrationsEnabled) {
      throw new Error(
        "OPENGENI_INTEGRATIONS_ENABLED=true is required when personal GitHub OAuth is enabled",
      );
    }
    if (!settings.githubPersonalOauthClientId || !settings.githubPersonalOauthClientSecret) {
      throw new Error(
        "personal GitHub OAuth requires OPENGENI_GITHUB_PERSONAL_OAUTH_CLIENT_ID and OPENGENI_GITHUB_PERSONAL_OAUTH_CLIENT_SECRET",
      );
    }
    if (settings.githubPersonalOauthClientId === settings.githubClientId) {
      throw new Error(
        "personal GitHub OAuth must use a different OAuth App client from the Opengeni GitHub App",
      );
    }
    if (!personalGitHubOAuthCallbackUrl(settings.publicBaseUrl)) {
      throw new Error(
        "OPENGENI_PUBLIC_BASE_URL must be a credential-free origin without a path, query, or fragment when personal GitHub OAuth is enabled",
      );
    }
    // Lenient: an invalid value falls back to `repo` alone at use.
    if (!personalGitHubOAuthScopes(settings) && !warnedPersonalGitHubOAuthScopes) {
      warnedPersonalGitHubOAuthScopes = true;
      console.warn(
        "OPENGENI_GITHUB_PERSONAL_OAUTH_SCOPES must include repo and may add only workflow; Your GitHub asks for repo alone",
      );
    }
    if (
      !settings.publicBaseUrl?.startsWith("https://") &&
      !["local", "test"].includes(settings.environment)
    ) {
      throw new Error(
        "OPENGENI_PUBLIC_BASE_URL must use https when personal GitHub OAuth is enabled outside local/test",
      );
    }
    if (!settings.integrationsStateSecret) {
      throw new Error(
        "OPENGENI_INTEGRATIONS_STATE_SECRET is required when personal GitHub OAuth is enabled",
      );
    }
    if (!settings.environmentsEncryptionKey) {
      throw new Error(
        "OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY is required when personal GitHub OAuth is enabled",
      );
    }
  }
  if (Boolean(settings.fikenClientId) !== Boolean(settings.fikenClientSecret)) {
    throw new Error(
      "OPENGENI_FIKEN_OAUTH_CLIENT_ID and OPENGENI_FIKEN_OAUTH_CLIENT_SECRET must be configured together",
    );
  }
  if (settings.fikenClientId) {
    if (!settings.publicBaseUrl) {
      throw new Error(
        "OPENGENI_PUBLIC_BASE_URL is required when the Fiken OAuth integration is configured",
      );
    }
    if (
      !settings.publicBaseUrl.startsWith("https://") &&
      !["local", "test"].includes(settings.environment)
    ) {
      throw new Error(
        "OPENGENI_PUBLIC_BASE_URL must use https when the Fiken OAuth integration is configured outside local/test",
      );
    }
    if (!settings.integrationsStateSecret) {
      throw new Error(
        "OPENGENI_INTEGRATIONS_STATE_SECRET is required when the Fiken OAuth integration is configured",
      );
    }
  }
  parseIntegrationsOauthClientsJson(settings.integrationsOauthClientsJson);
  parseConnectResultPageTextJson(settings.connectResultPageTextJson);
  parseSocialOauthClientsJson(settings.socialOauthClientsJson);
  if (settings.nangoSecretKey) {
    const nangoBase = new URL(settings.nangoApiBaseUrl);
    if (nangoBase.protocol !== "https:" && !["local", "test"].includes(settings.environment)) {
      throw new Error("OPENGENI_NANGO_API_BASE_URL must use https outside local/test");
    }
    if (nangoBase.search || nangoBase.hash || nangoBase.username || nangoBase.password) {
      throw new Error("OPENGENI_NANGO_API_BASE_URL must be a plain base URL");
    }
  }
  // Only the operator's own environment is strict here. Settings resolved
  // from a stored catalog document re-parse providers without this check;
  // a contradicted claim there is unknown (registryModelResidency).
  const providerResidencyProblems = parseModelProvidersJson(settings.modelProvidersJson).flatMap(
    (provider) => registryProviderResidencyRouteProblems(provider),
  );
  if (providerResidencyProblems.length > 0) {
    throw new Error(
      `OPENGENI_MODEL_PROVIDERS_JSON is invalid: ${providerResidencyProblems.join("; ")}`,
    );
  }
  if (settings.builtinModelResidencyJson !== undefined) {
    const declared = parseBuiltinModelResidencyJson(settings.builtinModelResidencyJson);
    const routeProblems = Object.entries(declared).flatMap(([modelId, declaration]) =>
      builtinResidencyRouteProblems(settings, modelId, declaration),
    );
    if (routeProblems.length > 0) {
      throw new Error(
        `OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON is invalid: ${routeProblems.join("; ")}`,
      );
    }
    // A misspelled key would leave the intended model unknown without a sign.
    // In database catalog mode the document lists the built-in models, so the
    // environment's list proves nothing.
    const builtinIds = new Set([settings.openaiModel, ...splitCsv(settings.openaiAllowedModels)]);
    const unmatched =
      settings.modelCatalogSource === "database"
        ? []
        : Object.keys(declared).filter((modelId) => !builtinIds.has(modelId));
    if (unmatched.length > 0) {
      console.warn(
        `OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON declares models that are not configured built-in models: ${unmatched.join(", ")}`,
      );
    }
  }
  if (settings.gptLiveResidencyJson?.trim()) {
    parseGptLiveResidencyJson(settings.gptLiveResidencyJson);
  }
  if (settings.sideFeatureResidencyJson?.trim()) {
    parseSideFeatureResidencyJson(settings.sideFeatureResidencyJson);
    // Logged once per process: settings are read many times.
    for (const warning of sideFeatureResidencyDeclarationWarnings(
      settings.sideFeatureResidencyJson,
    )) {
      if (warnedSideFeatureResidency.has(warning)) continue;
      warnedSideFeatureResidency.add(warning);
      console.warn(`[config] OPENGENI_SIDE_FEATURE_RESIDENCY_JSON: ${warning}`);
    }
  }
  if (
    settings.productAccessMode === "configured" &&
    !["local", "test"].includes(settings.environment) &&
    !settings.delegationSecret &&
    !settings.authRequired
  ) {
    throw new Error(
      "OPENGENI_PRODUCT_ACCESS_MODE=configured requires OPENGENI_DELEGATION_SECRET or OPENGENI_AUTH_REQUIRED=true outside local/test",
    );
  }
  if (settings.billingMode === "stripe") {
    if (!settings.stripeSecretKey || !settings.stripeWebhookSecret) {
      throw new Error(
        "OPENGENI_STRIPE_SECRET_KEY and OPENGENI_STRIPE_WEBHOOK_SECRET are required when OPENGENI_BILLING_MODE=stripe",
      );
    }
  }
  if (settings.productAccessMode !== "managed" && settings.billingMode === "stripe") {
    throw new Error("OPENGENI_BILLING_MODE=stripe requires OPENGENI_PRODUCT_ACCESS_MODE=managed");
  }
  if (settings.usageLimitsMode === "static") {
    const limits = configuredStaticUsageLimits(settings);
    if (Object.keys(limits).length === 0) {
      throw new Error(
        "OPENGENI_STATIC_USAGE_LIMITS_JSON must define at least one cap when OPENGENI_USAGE_LIMITS_MODE=static",
      );
    }
  } else {
    parseStaticUsageLimitsJson(settings.staticUsageLimitsJson);
  }
  if (settings.entitlementsMode === "static") {
    const entitlements = parseStaticEntitlementsJson(settings.staticEntitlementsJson);
    if (Object.keys(entitlements).length === 0) {
      throw new Error(
        "OPENGENI_STATIC_ENTITLEMENTS_JSON must define at least one feature when OPENGENI_ENTITLEMENTS_MODE=static",
      );
    }
  } else {
    parseStaticEntitlementsJson(settings.staticEntitlementsJson);
  }
  if (settings.authRequired && !settings.accessKey) {
    throw new Error("OPENGENI_ACCESS_KEY is required when OPENGENI_AUTH_REQUIRED=true");
  }
  if (settings.openaiProvider === "azure") {
    if (!settings.azureOpenaiBaseUrl && !settings.azureOpenaiEndpoint) {
      throw new Error(
        "Azure OpenAI requires OPENGENI_AZURE_OPENAI_BASE_URL or OPENGENI_AZURE_OPENAI_ENDPOINT",
      );
    }
    if (!settings.azureOpenaiBaseUrl && !settings.azureOpenaiDeployment) {
      throw new Error("Azure OpenAI endpoint mode requires OPENGENI_AZURE_OPENAI_DEPLOYMENT");
    }
    if (!settings.azureOpenaiBaseUrl && !settings.azureOpenaiApiVersion) {
      throw new Error("Azure OpenAI endpoint mode requires OPENGENI_AZURE_OPENAI_API_VERSION");
    }
    if (
      settings.azureOpenaiAuthMode === "static" &&
      !settings.azureOpenaiApiKey &&
      !settings.azureOpenaiAdToken
    ) {
      throw new Error("Azure OpenAI requires an API key or AD token");
    }
  }
  if (settings.azureOpenaiAuthMode !== "static") {
    if (settings.azureOpenaiApiKey || settings.azureOpenaiAdToken) {
      throw new Error(
        "Azure OpenAI identity authentication cannot be combined with an API key or AD token",
      );
    }
    if (
      settings.azureOpenaiAuthMode === "deployment_identity" &&
      !deploymentAzureEntraCredential(settings)
    ) {
      throw new Error(
        "Azure OpenAI deployment_identity needs AZURE_TENANT_ID and AZURE_CLIENT_ID with AZURE_FEDERATED_TOKEN_FILE or AZURE_CLIENT_SECRET",
      );
    }
    if (
      settings.azureOpenaiAuthMode === "workload_identity" &&
      !(settings.azureTenantId && settings.azureClientId && settings.azureFederatedTokenFile)
    ) {
      throw new Error(
        "Azure OpenAI workload_identity needs AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_FEDERATED_TOKEN_FILE",
      );
    }
  }
  if (
    settings.azureOpenaiDeploymentIdentityEnabled &&
    settings.azureOpenaiDeploymentIdentityAuth !== "managed_identity" &&
    !deploymentAzureEntraCredential(settings)
  ) {
    throw new Error(
      "OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED needs AZURE_TENANT_ID and AZURE_CLIENT_ID with AZURE_FEDERATED_TOKEN_FILE or AZURE_CLIENT_SECRET, or OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH=managed_identity to sign in as the host's managed identity",
    );
  }
  if (
    settings.azureOpenaiDeploymentIdentityAuth === "managed_identity" &&
    !settings.azureOpenaiDeploymentIdentityEnabled
  ) {
    throw new Error(
      "OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH=managed_identity has no effect without OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED=true",
    );
  }
  if (
    settings.azureOpenaiDeploymentIdentityAllowedResources &&
    !settings.azureOpenaiDeploymentIdentityEnabled
  ) {
    throw new Error(
      "OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES has no effect without OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED=true",
    );
  }
  // The Modal token is a both-or-neither pair regardless of the active backend
  // (a half-configured token is always a misconfiguration). This is orthogonal
  // to the backend-gated required-cred sweep below.
  if (Boolean(settings.modalTokenId) !== Boolean(settings.modalTokenSecret)) {
    throw new Error(
      "OPENGENI_MODAL_TOKEN_ID and OPENGENI_MODAL_TOKEN_SECRET must both be set or both omitted",
    );
  }
  // Backend-gated required credentials: only the *active* backend's creds are
  // required. A modal deployment must carry the Modal token; a daytona/e2b/none
  // deployment must NOT be forced to (and is not). Drives off the single
  // SANDBOX_REQUIRED_ENV table that the deployment package also mirrors.
  for (const required of SANDBOX_REQUIRED_ENV[settings.sandboxBackend] ?? []) {
    const value = settings[required.field];
    if (
      value === undefined ||
      value === null ||
      (typeof value === "string" && value.trim().length === 0)
    ) {
      throw new Error(
        `${required.env} is required when OPENGENI_SANDBOX_BACKEND=${settings.sandboxBackend}`,
      );
    }
  }
  validateObjectStorageSettings(settings);
  // No box may be created outside lease admission while compute bounds are
  // configured (the unowned per-run path admits nothing).
  const unownedCreateIssue = unownedSandboxCreateIssue(settings);
  if (unownedCreateIssue) throw new Error(unownedCreateIssue);
  if (settings.documentChunkOverlap >= settings.documentChunkSize) {
    throw new Error(
      "OPENGENI_DOCUMENT_CHUNK_OVERLAP must be smaller than OPENGENI_DOCUMENT_CHUNK_SIZE",
    );
  }
  parseExposedPorts(settings.dockerExposedPorts);
  // Malformed voice-input pricing deliberately does not fail boot: every
  // process shares this config, and a voice-only typo must not crash-loop
  // workers. The provider is withheld and the API logs voiceInputPricingIssues.
  sandboxEnvironmentVariableNames(settings);
  sandboxLifecycleHookIds(settings);
  // Fail fast on a malformed plan-limit table.
  parseSandboxPlanLimitsJson(settings.sandboxPlanLimitsJson);
  // Fail fast on a malformed warm-rate table (P2.1).
  const warmRates = parseSandboxWarmRateJson(settings.sandboxWarmRateMicrosPerSecondJson);
  // The meter rounds each settled interval to whole USD micros. Fractional
  // micros/second would make the total depend on heartbeat frequency; only
  // integer rates have interval-independent settlement at the same elapsed time.
  if (
    settings.sandboxWarmBillingMode === "credits" &&
    Object.values(warmRates).some((rate) => !Number.isSafeInteger(rate))
  ) {
    throw new Error(
      "OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON paid rates must be safe integers",
    );
  }
  if (
    settings.documentEmbeddingBillingMode === "credits" &&
    settings.documentEmbeddingProvider === "openai" &&
    settings.documentEmbeddingRateMicrosPerMillionBytes <= 0
  ) {
    throw new Error(
      "OPENGENI_DOCUMENT_EMBEDDING_RATE_MICROS_PER_MILLION_BYTES must be positive when paid OpenAI embedding billing is enabled",
    );
  }
  if (
    settings.documentEmbeddingBillingMode === "credits" &&
    settings.documentEmbeddingProvider === "openai" &&
    !settings.documentEmbeddingCreditsActivatedAt
  ) {
    throw new Error(
      "OPENGENI_DOCUMENT_EMBEDDING_CREDITS_ACTIVATED_AT is required for paid OpenAI embeddings",
    );
  }
  if (settings.sandboxBackend === "compute") {
    const issues = computeSettingsIssues(settings);
    if (issues.length > 0) {
      throw new Error(`OPENGENI_SANDBOX_BACKEND=compute: ${issues.join("; ")}`);
    }
  }
  // An invalid large size is logged here and not offered; never a boot failure.
  computeLargeSizeConfigured(settings);
  const serverIds = new Set<string>();
  for (const server of settings.mcpServers) {
    if (serverIds.has(server.id)) {
      throw new Error(`OPENGENI_MCP_SERVERS contains duplicate id ${server.id}`);
    }
    serverIds.add(server.id);
    if (server.connectionRef?.authoritySource === "host") {
      throw new Error(
        "OPENGENI_MCP_SERVERS host-owned connection refs are no longer supported; select ordinary native connections",
      );
    }
  }
  // --- sandbox lease cadence invariant (fail fast at boot) ---
  // Holder TTLs are provider-neutral. Modal's finite hard/idle clocks and
  // deadline rotation are validated only when Modal is active.
  {
    const reaperPeriod = settings.sandboxLeaseReaperPeriodMs;
    const viewerTtl = settings.sandboxViewerHolderTtlMs;
    const interactionTtl = settings.sandboxInteractionHolderTtlMs;
    if (!(reaperPeriod < viewerTtl)) {
      throw new Error(
        `OPENGENI_SANDBOX_LEASE_REAPER_PERIOD_MS (${reaperPeriod}) must be strictly less than ` +
          `OPENGENI_SANDBOX_VIEWER_HOLDER_TTL_MS (${viewerTtl}): the reaper must run more often ` +
          `than the TTL it polices, or stale viewer holders outlive a full reaper period.`,
      );
    }
    if (!(reaperPeriod < interactionTtl)) {
      throw new Error(
        `OPENGENI_SANDBOX_LEASE_REAPER_PERIOD_MS (${reaperPeriod}) must be strictly less than ` +
          `OPENGENI_SANDBOX_INTERACTION_HOLDER_TTL_MS (${interactionTtl}): the reaper must run ` +
          `more often than the controller-heartbeat horizon.`,
      );
    }
    if (settings.sandboxDrainSnapshotTimeoutMs !== undefined) {
      const drainCaptureTimeoutMs = sandboxArchiveCaptureTimeoutMs({
        sandboxSnapshotTimeoutMs: effectiveSandboxDrainSnapshotTimeoutMs(settings),
      });
      const requiredTransitionWaitMs =
        reaperPeriod + drainCaptureTimeoutMs + SANDBOX_LIFECYCLE_RETRY_HANDOFF_GRACE_MS;
      if (requiredTransitionWaitMs > SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS) {
        throw new Error(
          `OPENGENI_SANDBOX_DRAIN_SNAPSHOT_TIMEOUT_MS (${settings.sandboxDrainSnapshotTimeoutMs}) ` +
            `requires a sandbox lifecycle transition wait of ${requiredTransitionWaitMs}ms after ` +
            `one reaper period and provider settlement, exceeding the ` +
            `${SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS}ms limit. Lower the drain snapshot timeout ` +
            `or OPENGENI_SANDBOX_LEASE_REAPER_PERIOD_MS.`,
        );
      }
    }
    // A backend rollout does not rewrite or synchronously drain existing
    // leases. Preserve enough deadline-rotation headroom for historical Modal
    // leases even when the deployment default has moved to another backend.
    const rotationLeadMs = settings.sandboxRotationLeadMs;
    const ordinaryCaptureTimeoutMs = sandboxArchiveCaptureTimeoutMs(settings);
    const drainCaptureTimeoutMs = sandboxArchiveCaptureTimeoutMs({
      sandboxSnapshotTimeoutMs: effectiveSandboxDrainSnapshotTimeoutMs(settings),
    });
    const providerDeadlineCaptureTimeoutMs = Math.max(
      ordinaryCaptureTimeoutMs,
      drainCaptureTimeoutMs,
    );
    const requiredRotationLeadMs =
      SANDBOX_DEADLINE_COMMAND_STOP_GRACE_MS + providerDeadlineCaptureTimeoutMs + 2 * reaperPeriod;
    if (!(rotationLeadMs > requiredRotationLeadMs)) {
      throw new Error(
        `OPENGENI_SANDBOX_ROTATION_LEAD_MS (${rotationLeadMs}) must exceed the ` +
          `legacy command stop grace, largest durable snapshot or drain capture timeout, and two reaper periods ` +
          `(${requiredRotationLeadMs}), including for persisted Modal ` +
          `leases after a default-backend rollout.`,
      );
    }
    const containmentMs = settings.sandboxIdleCommandContainmentMs;
    if (containmentMs !== undefined && !(containmentMs > settings.sandboxIdleGraceMs)) {
      throw new Error(
        `OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS (${containmentMs}) must exceed ` +
          `OPENGENI_SANDBOX_IDLE_GRACE_MS (${settings.sandboxIdleGraceMs}): a box kept warm only by ` +
          `retained commands must stay available at least as long as an idle box awaiting drain.`,
      );
    }
    if (
      containmentMs !== undefined &&
      optionalEnvironmentValue("OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS", source) !==
        undefined &&
      !(containmentMs < rotationLeadMs)
    ) {
      throw new Error(
        `OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS (${containmentMs}) must be strictly less than ` +
          `OPENGENI_SANDBOX_ROTATION_LEAD_MS (${rotationLeadMs}): an idle box must be checkpointed ` +
          `and stopped well before its provider deadline.`,
      );
    }
    if (settings.sandboxBackend === "modal") {
      const idleGraceMs = settings.sandboxIdleGraceMs;
      const lifecycle = effectiveSandboxLifecycle(settings, "modal");
      const providerLifetimeMs = lifecycle.hardLifetimeMs!;
      const idleTimeoutMs = lifecycle.providerIdleTimeoutMs!;
      if (!(idleTimeoutMs <= providerLifetimeMs)) {
        throw new Error(
          `OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS*1000 (${idleTimeoutMs}) must not exceed the hard provider ` +
            `lifetime (OPENGENI_MODAL_TIMEOUT_SECONDS*1000 = ${providerLifetimeMs}): the idle timeout is a ` +
            `floor under the hard lifetime, not above it.`,
        );
      }
      if (!(rotationLeadMs < providerLifetimeMs)) {
        throw new Error(
          `OPENGENI_SANDBOX_ROTATION_LEAD_MS (${rotationLeadMs}) must be strictly less than ` +
            `OPENGENI_MODAL_TIMEOUT_SECONDS*1000 (${providerLifetimeMs}).`,
        );
      }
      if (!(viewerTtl < idleTimeoutMs)) {
        throw new Error(
          `OPENGENI_SANDBOX_VIEWER_HOLDER_TTL_MS (${viewerTtl}) must be strictly less than the effective box ` +
            `idle timeout (${idleTimeoutMs}): a viewer holder must be reapable before the box idles out from ` +
            `under it (the provider idle-timeout is the backstop).`,
        );
      }
      if (!(interactionTtl < idleTimeoutMs)) {
        throw new Error(
          `OPENGENI_SANDBOX_INTERACTION_HOLDER_TTL_MS (${interactionTtl}) must be strictly less than ` +
            `the effective box idle timeout (${idleTimeoutMs}): a dead browser controller must be ` +
            `reapable before the provider reclaims its placement.`,
        );
      }
      if (!(reaperPeriod + idleGraceMs < idleTimeoutMs)) {
        throw new Error(
          `OPENGENI_SANDBOX_LEASE_REAPER_PERIOD_MS + OPENGENI_SANDBOX_IDLE_GRACE_MS ` +
            `(${reaperPeriod} + ${idleGraceMs} = ${reaperPeriod + idleGraceMs}) must be strictly less than the ` +
            `effective box idle timeout (${idleTimeoutMs}): a drained box must SURVIVE its full warm window so ` +
            `the reaper can resume + snapshot /workspace + terminate it on the sweep AFTER the drain grace ` +
            `elapses — Modal's idle-reap must NOT fire first (or /workspace is lost). Raise ` +
            `OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS (defaults to OPENGENI_MODAL_TIMEOUT_SECONDS) or lower ` +
            `OPENGENI_SANDBOX_IDLE_GRACE_MS.`,
        );
      }
      if (
        settings.modalIdleTimeoutSeconds !== undefined &&
        containmentMs !== undefined &&
        !(reaperPeriod + containmentMs + drainCaptureTimeoutMs < idleTimeoutMs)
      ) {
        throw new Error(
          `OPENGENI_SANDBOX_LEASE_REAPER_PERIOD_MS + OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS + ` +
            `drain capture timeout (${reaperPeriod} + ${containmentMs} + ${drainCaptureTimeoutMs}) ` +
            `must be strictly less than OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS*1000 (${idleTimeoutMs}): ` +
            `idle command containment must checkpoint a box before Modal's own idle reaper stops it. ` +
            `Lower OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS or raise the Modal idle timeout.`,
        );
      }
    }
  }
  // --- stream-token secret: required-when-desktop, but GRACEFULLY DEGRADE (stream-token availability contract) ---
  // The desktop pixel plane needs an HMAC secret to mint scoped stream tokens.
  // It is REQUIRED when desktop is enabled — but per OD-8 a missing secret is NOT
  // a hard boot-fail: we emit a LOUD warning and the deployment ships with
  // DesktopStream.transport:null (resolveStreamTokenSecret returns undefined ->
  // negotiateCapabilities degrades the desktop cell). This keeps a desktop-
  // configured deployment bootable (headless + Channel-A still work) instead of
  // crashing the whole API on a missing secret.
  if (
    settings.sandboxDesktopEnabled &&
    settings.sandboxBackend === "modal" &&
    !["local", "test"].includes(settings.environment)
  ) {
    if (!isDigestPinnedModalDesktopImage(settings)) {
      throw new Error(
        "OPENGENI_MODAL_IMAGE_REF must be digest-pinned (registry/name@sha256:…) when " +
          "OPENGENI_SANDBOX_BACKEND=modal and OPENGENI_SANDBOX_DESKTOP_ENABLED=true. " +
          "Computer/Browser need docker/desktop.Dockerfile, not the official headless " +
          "opengeni-sandbox image. Helm desktop.imageRef writes this pin.",
      );
    }
  }
  if (settings.sandboxDesktopEnabled && resolveStreamTokenSecret(settings) === undefined) {
    console.warn(
      "[opengeni] OPENGENI_SANDBOX_DESKTOP_ENABLED=true but neither OPENGENI_STREAM_TOKEN_SECRET nor " +
        "OPENGENI_DELEGATION_SECRET is set: the desktop pixel plane will GRACEFULLY DEGRADE " +
        "(DesktopStream.transport=null — no scoped stream tokens can be minted). Set " +
        "OPENGENI_STREAM_TOKEN_SECRET to enable the live desktop stream.",
    );
  }
  if (settings.modelCatalogSource === "code") {
    validateModelCatalogSettings(settings, source);
  } else {
    // Database mode resolves membership asynchronously. Only the independent
    // deployment funding JSON is parsed here; env catalog and note inputs are
    // intentionally ignored until resolveCatalogSettings applies the singleton.
    parseModelCostPolicyJson(settings.modelCostPolicyJson);
    if (settings.managedModelsJson?.trim()) {
      console.warn(
        "[opengeni] OPENGENI_MANAGED_MODELS_JSON is ignored because OPENGENI_MODEL_CATALOG_SOURCE=database; " +
          "set gatewayModels/openrouterModels/opperModels in the deployment catalog document instead.",
      );
    }
  }
}

/** Validate one fully resolved, secret-bearing executable catalog. */
export function validateModelCatalogSettings(
  settings: Settings,
  source: NodeJS.ProcessEnv = process.env,
  options: {
    /**
     * Refuse a catalog whose live model definitions have problems. Catalog
     * writes (`model-catalog:upsert`) set it. It defaults to true in code
     * mode, whose definitions come from this deploy's environment, and to
     * false in database mode, so a stored definition that a later release
     * stops accepting is skipped with a warning instead of stopping boot.
     */
    refuseInvalidModelDefinitions?: boolean;
  } = {},
): readonly ConfiguredModel[] {
  const costPolicy = configuredModelCostPolicy(settings);
  const notes = configuredModelNotes(settings);
  const registryProviders = parseModelProvidersJson(settings.modelProvidersJson);
  const builtinId = builtinProviderId(settings);
  // A Bedrock application profile chosen as a default or allowed model must
  // name its base, so it is offered even before (or without) discovery.
  const chosen = new Set([settings.openaiModel, ...splitCsv(settings.openaiAllowedModels)]);
  for (const entry of splitCsv(settings.bedrockModels ?? "")) {
    const id = entry.startsWith(BEDROCK_MODEL_ID_PREFIX)
      ? entry.slice(BEDROCK_MODEL_ID_PREFIX.length)
      : entry;
    if (
      settings.bedrockRegion &&
      !id.includes("=") &&
      bedrockRouteScope(id) === "application" &&
      chosen.has(bedrockProductModelId(id))
    )
      throw new Error(
        `OPENGENI_BEDROCK_MODELS: ${id} is a default or allowed model; name the model it copies as ${id}=<profile id> (docs/amazon-bedrock.md)`,
      );
  }
  const opperKeyProblem =
    settings.opperApiKey === undefined ? null : opperCredentialProblem(settings.opperApiKey);
  if (opperKeyProblem) {
    throw new Error(`OPENGENI_OPPER_API_KEY: ${opperKeyProblem}`);
  }
  const providerIds = new Set<string>();
  for (const provider of registryProviders) {
    if (
      TENANT_OVERLAY_PROVIDER_KINDS.has(provider.kind) ||
      provider.kind === "vercel-gateway-managed" ||
      provider.kind === "claude-subscription" ||
      provider.kind === "xai-subscription" ||
      provider.kind === "antigravity-subscription"
    ) {
      throw new Error(
        `OPENGENI_MODEL_PROVIDERS_JSON provider kind ${provider.kind} is reserved for a reviewed Opengeni credential broker`,
      );
    }
    if (
      provider.models.some((model) =>
        [model.id, ...(model.aliases ?? [])].some((id) =>
          id.startsWith(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX),
        ),
      )
    ) {
      throw new Error(
        "The antigravity/ model prefix is reserved for Google Antigravity subscriptions",
      );
    }
    if (RESERVED_MODEL_PROVIDER_IDS.has(provider.id)) {
      throw new Error(
        `OPENGENI_MODEL_PROVIDERS_JSON provider id ${provider.id} is reserved for a reviewed Opengeni provider`,
      );
    }
    if (
      (provider.id === BEDROCK_PROVIDER_ID || provider.id === BEDROCK_CHAT_PROVIDER_ID) &&
      settings.bedrockRegion
    ) {
      throw new Error(
        `OPENGENI_MODEL_PROVIDERS_JSON provider id ${provider.id} is used by Amazon Bedrock while OPENGENI_BEDROCK_REGION is set`,
      );
    }
    if (provider.bedrock) {
      throw new Error(
        `OPENGENI_MODEL_PROVIDERS_JSON provider ${provider.id}: Amazon Bedrock is configured with OPENGENI_BEDROCK_* (docs/amazon-bedrock.md)`,
      );
    }
    if (provider.id === builtinId) {
      throw new Error(
        `OPENGENI_MODEL_PROVIDERS_JSON provider id ${provider.id} collides with the built-in provider id`,
      );
    }
    if (providerIds.has(provider.id)) {
      throw new Error(
        `OPENGENI_MODEL_PROVIDERS_JSON contains duplicate provider id ${provider.id}`,
      );
    }
    providerIds.add(provider.id);
    if (
      provider.kind !== "codex-subscription" &&
      provider.kind !== "anonymous" &&
      !resolveProviderApiKey(provider, source)
    ) {
      throw new Error(
        `OPENGENI_MODEL_PROVIDERS_JSON provider ${provider.id} requires a resolvable API key (set apiKey or apiKeyEnv)`,
      );
    }
  }
  // Materialize the normalized catalog at boot so canonical product ids,
  // aliases, definition digests, and capability/pricing normalization are
  // validated even when managed billing is disabled.
  const models = configuredModels(settings);
  // Reading skips an invalid live definition with a warning (the compiled
  // one stays). A catalog write that carries one is refused, and so is
  // OPENGENI_MANAGED_MODELS_JSON in code mode: the operator wrote it for
  // this deploy. A stored database catalog only warns at boot.
  const refuseInvalidModelDefinitions =
    options.refuseInvalidModelDefinitions ?? settings.modelCatalogSource === "code";
  const definedLive =
    Object.keys(configuredModelDefinitions(settings)).length > 0 ||
    registryProviders.some((provider) =>
      provider.models.some(
        (model) => model.maxOutputTokens !== undefined || model.claude !== undefined,
      ),
    );
  if (refuseInvalidModelDefinitions && definedLive) {
    const definitionProblems = modelDefinitionProblems(settings);
    if (definitionProblems.length > 0)
      throw new Error(`Invalid live model definitions: ${definitionProblems.join("; ")}`);
  }
  const defaultCatalogSettings = settingsForTurnExecutionPolicy(settings, settings.openaiModel);
  const policy = settings.creditPromotionPolicy;
  const promotionalModelIds = new Set([
    ...(policy.defaultModelIds ?? []),
    ...(policy.signupModelIds ?? []),
    ...Object.values(policy.offers).flatMap((offer) => offer.eligibleModelIds ?? []),
  ]);
  for (const modelId of promotionalModelIds) {
    if (!models.some((model) => model.id === modelId && model.cost === "credits")) {
      throw new Error(
        `Promotional credit model ${modelId} must be a canonical credits-billed model in the catalog`,
      );
    }
  }
  const defaultCatalogModels =
    defaultCatalogSettings === settings ? models : configuredModels(defaultCatalogSettings);
  if (models.length === 0 && defaultCatalogModels.length === 0) {
    throw new Error("The resolved model catalog contains no executable models");
  }
  const defaultModelId = canonicalizeConfiguredModelId(
    defaultCatalogSettings,
    settings.openaiModel,
  );
  if (!defaultCatalogModels.some((model) => model.id === defaultModelId)) {
    throw new Error(
      `The default model ${settings.openaiModel} is not executable in the resolved model catalog`,
    );
  }
  // An operator-set credits default must name a credits-billed model in the
  // env catalog; a typo would otherwise fall back silently to the first
  // selectable credits model. Only an explicit value in code catalog mode is
  // checked: the built-in gpt-6-luna may be absent from a custom catalog, and
  // a database catalog is edited independently of this env value, so both keep
  // the documented fallback (docs/model-providers.md) instead of failing
  // every catalog read.
  const explicitCreditsDefault = source.OPENGENI_CREDITS_DEFAULT_MODEL?.trim();
  if (
    explicitCreditsDefault &&
    settings.modelCatalogSource === "code" &&
    settings.billingMode === "stripe"
  ) {
    const creditsDefaultId = canonicalizeConfiguredModelId(settings, settings.creditsDefaultModel);
    const creditsDefault = models.find((model) => model.id === creditsDefaultId);
    if (creditsDefault?.cost !== "credits") {
      throw new Error(
        `OPENGENI_CREDITS_DEFAULT_MODEL ${settings.creditsDefaultModel} is not a credits-billed model in the resolved model catalog`,
      );
    }
  }

  const deploymentProductIds = new Set(
    models.filter((model) => model.credentialSource.kind === "deployment").map((model) => model.id),
  );
  const noteProductIds = new Set(models.map((model) => model.id));
  if (settings.resolvedCodexModelsJson !== undefined) {
    for (const model of memoizedSettingsJson(
      parseCodexCatalogModels,
      settings.resolvedCodexModelsJson,
    )) {
      noteProductIds.add(model.id);
    }
  }
  for (const model of configuredGatewayCatalogModels(settings)) {
    deploymentProductIds.add(model.productId);
    noteProductIds.add(model.productId);
    noteProductIds.add(model.workspaceProductId);
  }
  for (const model of configuredOpenRouterCatalogModels(settings)) {
    const productId = `${OPENROUTER_MODEL_ID_PREFIX}${model.upstreamModelId}`;
    deploymentProductIds.add(productId);
    noteProductIds.add(productId);
    noteProductIds.add(`${WORKSPACE_OPENROUTER_MODEL_ID_PREFIX}${model.upstreamModelId}`);
  }
  for (const model of configuredOpperCatalogModels(settings)) {
    const productId = `${OPPER_MODEL_ID_PREFIX}${model.upstreamModelId}`;
    deploymentProductIds.add(productId);
    noteProductIds.add(productId);
    noteProductIds.add(`${WORKSPACE_OPPER_MODEL_ID_PREFIX}${model.upstreamModelId}`);
  }
  if (settings.modelCatalogSource === "code") {
    for (const productId of Object.keys(costPolicy)) {
      if (!deploymentProductIds.has(productId)) {
        throw new Error(
          `OPENGENI_MODEL_COST_POLICY_JSON references unknown deployment model ${productId}`,
        );
      }
    }
  }
  for (const productId of Object.keys(notes)) {
    if (!noteProductIds.has(productId)) {
      throw new Error(`OPENGENI_MODEL_NOTES_JSON references unknown catalog model ${productId}`);
    }
  }

  if (settings.billingMode === "stripe" || settings.usageLimitsMode === "managed") {
    // Charged at the served price: an Azure deployment whose deployment-type
    // price is not verified needs an explicit rate rather than a guessed one.
    const pricing = servedModelPricingSchedules(settings);
    const missing = models
      .filter((model) => model.cost === "credits" && !pricing[model.id])
      .map((model) => model.id);
    if (missing.length > 0) {
      throw new Error(
        `Missing model pricing for managed billing model(s): ${missing.join(", ")}. Set OPENGENI_MODEL_PRICING_JSON (an Azure Regional, or Data Zone outside the US and EU, deployment has no reviewed rate).`,
      );
    }
  }
  return models;
}

/**
 * Resolve the secret used to sign/verify scoped stream tokens (sandbox contract
 * §C.3). Falls back to `delegationSecret` (the same HMAC envelope family —
 * `ogs_` vs `ogd_` prefix) so a deployment that already carries a delegation
 * secret does not need a second one. Returns undefined when neither is set,
 * which drives the graceful-degrade (DesktopStream.transport:null).
 */
export function resolveStreamTokenSecret(settings: Settings): string | undefined {
  const explicit = settings.streamTokenSecret?.trim();
  if (explicit) {
    return explicit;
  }
  const delegation = settings.delegationSecret?.trim();
  return delegation ? delegation : undefined;
}

/**
 * True iff the desktop pixel plane must GRACEFULLY DEGRADE because desktop is
 * enabled but no stream-token secret is resolvable (stream-token availability contract). When true,
 * negotiateCapabilities forces DesktopStream.transport:null.
 */
export function streamTokenDegraded(settings: Settings): boolean {
  return settings.sandboxDesktopEnabled && resolveStreamTokenSecret(settings) === undefined;
}

/** Whether this deployment serves the compute agent gateway: the control service API
 * it reads link keys from and the gateway's own URL are both configured. */
export function computeGatewayConfigured(settings: Settings): boolean {
  return Boolean(settings.computeApiUrl && settings.computeApiKey && settings.computeLinkUrl);
}

/** Everything a deployment must configure before a compute sandbox can work,
 * as human-readable problems; empty when it is ready. Checked at boot when
 * compute is the deployment backend, and whenever a compute client is built,
 * so a session that selects compute fails clearly instead of half-creating. */
export function computeSettingsIssues(settings: Settings): string[] {
  const issues: string[] = [];
  if (!settings.computeApiUrl) issues.push("OPENGENI_COMPUTE_API_URL is required");
  if (!settings.computeApiKey) issues.push("OPENGENI_COMPUTE_API_KEY is required");
  if (
    settings.computeApiUrl &&
    !["local", "test"].includes(settings.environment) &&
    !settings.computeApiUrl.startsWith("https://")
  ) {
    issues.push("OPENGENI_COMPUTE_API_URL must use https outside local/test");
  }
  const linkUrl = settings.computeLinkUrl;
  if (!linkUrl) {
    issues.push("OPENGENI_COMPUTE_LINK_URL is required");
  } else if (
    !linkUrl.startsWith("wss://") &&
    !(["local", "test"].includes(settings.environment) && linkUrl.startsWith("ws://"))
  ) {
    issues.push("OPENGENI_COMPUTE_LINK_URL must be a wss:// URL (ws:// only in local/test)");
  }
  if (!settings.selfhostedRelayUrl || !resolveRelayTokenSecret(settings)) {
    issues.push(
      "OPENGENI_SELFHOSTED_RELAY_URL and the relay token secret are required (terminal, desktop and ports)",
    );
  }
  if (
    settings.computeMemoryRequestMib !== undefined &&
    settings.computeMemoryRequestMib > settings.computeMemoryMib
  ) {
    issues.push("OPENGENI_COMPUTE_MEMORY_REQUEST_MIB must not exceed OPENGENI_COMPUTE_MEMORY_MIB");
  }
  if (
    settings.computeCpuRequestMillis !== undefined &&
    settings.computeCpuRequestMillis > settings.computeVcpus * 1000
  ) {
    issues.push(
      "OPENGENI_COMPUTE_CPU_REQUEST_MILLIS must not exceed OPENGENI_COMPUTE_VCPUS * 1000",
    );
  }
  return issues;
}

/**
 * Resolve the secret the control plane signs the enrollment bearer credential
 * with (the `oge_` envelope the agent presents back — M5). Falls
 * back to `delegationSecret` (the same HMAC envelope family) so a deployment that
 * already carries a delegation secret needs no second one. Returns undefined when
 * neither is set; when selfhosted is enabled but this is undefined, the poll route
 * reports the credential plane disabled (graceful degrade, never a 500). NEVER log
 * the returned value.
 */
export function resolveEnrollmentSigningSecret(settings: Settings): string | undefined {
  const explicit = settings.enrollmentSigningSecret?.trim();
  if (explicit) {
    return explicit;
  }
  const delegation = settings.delegationSecret?.trim();
  return delegation ? delegation : undefined;
}

/**
 * Resolve the HMAC secret the control plane signs the agent's relay PRODUCER token
 * with (the `ogr_` envelope; M8b). The RELAY verifies the producer
 * token with the SAME secret (injected into the relay via env). Prefers an explicit
 * `selfhostedRelayTokenSecret`, then the `streamTokenSecret` (the relay already
 * needs that one to verify the viewer's `ogs_` token, so a single secret can back
 * both planes), then `delegationSecret` (same HMAC family). Returns undefined when
 * none is set — the enrollment poll then returns an empty relayToken (graceful
 * degrade; the stream plane is unavailable until configured). NEVER log the value.
 */
export function resolveRelayTokenSecret(settings: Settings): string | undefined {
  const explicit = settings.selfhostedRelayTokenSecret?.trim();
  if (explicit) {
    return explicit;
  }
  const stream = settings.streamTokenSecret?.trim();
  if (stream) {
    return stream;
  }
  const delegation = settings.delegationSecret?.trim();
  return delegation ? delegation : undefined;
}

/**
 * The resolved NATS auth-callout responder config (M-AUTH). Present only when the
 * callout plane is FULLY configured: the account signing seed + the responder's own
 * login. When any piece is missing this returns null and the responder does not
 * start (selfhosted agents cannot connect — a graceful disabled state, never a boot
 * crash). The returned `accountSeed` is a secret; NEVER log it.
 */
export interface NatsCalloutConfig {
  /** The callout account SIGNING seed (`SA...`) — signs the user + response JWTs. */
  accountSeed: string;
  /** The target account NAME the user is placed into (the response `aud`). */
  accountName: string;
  /** The responder's NATS login (an `auth_callout.auth_users` user). */
  user: string;
  password: string;
  /** The responder's curve seed (`SX...`) when the server seals requests to it. */
  xkeySeed?: string;
}

export function resolveNatsCalloutConfig(settings: Settings): NatsCalloutConfig | null {
  const accountSeed = settings.selfhostedNatsCalloutAccountSeed?.trim();
  const accountName = settings.selfhostedNatsCalloutAccountName?.trim() || "APP";
  const user = settings.selfhostedNatsCalloutUser?.trim();
  const password = settings.selfhostedNatsCalloutPassword?.trim();
  const xkeySeed = settings.selfhostedNatsCalloutXkeySeed?.trim();
  if (!accountSeed || !user || !password) {
    return null;
  }
  return {
    accountSeed,
    accountName,
    user,
    password,
    ...(xkeySeed ? { xkeySeed } : {}),
  };
}

function validateObjectStorageSettings(settings: ObjectStorageSettings): void {
  if (
    settings.objectStorageBackend === "s3-compatible" ||
    settings.objectStorageBackend === "aws-s3"
  ) {
    if (
      Boolean(settings.objectStorageAccessKeyId) !== Boolean(settings.objectStorageSecretAccessKey)
    ) {
      throw new Error(
        "OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID and OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY must both be set or both omitted",
      );
    }
    if (
      settings.objectStorageBackend === "s3-compatible" &&
      (settings.objectStorageEndpoint ||
        settings.objectStorageInternalEndpoint ||
        settings.objectStorageSandboxEndpoint) &&
      (!settings.objectStorageAccessKeyId || !settings.objectStorageSecretAccessKey)
    ) {
      throw new Error(
        "S3-compatible object storage endpoints require OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID and OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY",
      );
    }
    if (
      settings.objectStorageAzureConnectionString ||
      settings.objectStorageAzureAccountName ||
      settings.objectStorageAzureAccountKey ||
      settings.objectStorageAzureEndpoint ||
      settings.objectStorageAzureAuth !== "shared_key"
    ) {
      throw new Error(
        "S3 object storage uses OPENGENI_OBJECT_STORAGE_* S3 settings, not OPENGENI_OBJECT_STORAGE_AZURE_* settings",
      );
    }
    if (
      settings.objectStorageGcsProjectId ||
      settings.objectStorageGcsCredentialsJson ||
      settings.objectStorageGcsKeyFilename ||
      settings.objectStorageGcsApiEndpoint
    ) {
      throw new Error(
        "S3 object storage uses OPENGENI_OBJECT_STORAGE_* S3 settings, not OPENGENI_OBJECT_STORAGE_GCS_* settings",
      );
    }
  } else if (settings.objectStorageBackend === "azure-blob") {
    if (
      settings.objectStorageEndpoint ||
      settings.objectStorageInternalEndpoint ||
      settings.objectStorageSandboxEndpoint ||
      settings.objectStorageAccessKeyId ||
      settings.objectStorageSecretAccessKey
    ) {
      throw new Error(
        "Azure Blob storage uses OPENGENI_OBJECT_STORAGE_AZURE_* settings, not S3-compatible object storage settings",
      );
    }
    if (
      settings.objectStorageGcsProjectId ||
      settings.objectStorageGcsCredentialsJson ||
      settings.objectStorageGcsKeyFilename ||
      settings.objectStorageGcsApiEndpoint
    ) {
      throw new Error(
        "Azure Blob storage uses OPENGENI_OBJECT_STORAGE_AZURE_* settings, not OPENGENI_OBJECT_STORAGE_GCS_* settings",
      );
    }
    validateAzureBlobSignIn(settings);
  } else {
    if (
      settings.objectStorageEndpoint ||
      settings.objectStorageInternalEndpoint ||
      settings.objectStorageSandboxEndpoint ||
      settings.objectStorageAccessKeyId ||
      settings.objectStorageSecretAccessKey
    ) {
      throw new Error(
        "GCS object storage uses OPENGENI_OBJECT_STORAGE_GCS_* settings, not S3-compatible object storage settings",
      );
    }
    if (
      settings.objectStorageAzureConnectionString ||
      settings.objectStorageAzureAccountName ||
      settings.objectStorageAzureAccountKey ||
      settings.objectStorageAzureEndpoint ||
      settings.objectStorageAzureAuth !== "shared_key"
    ) {
      throw new Error(
        "GCS object storage uses OPENGENI_OBJECT_STORAGE_GCS_* settings, not OPENGENI_OBJECT_STORAGE_AZURE_* settings",
      );
    }
    if (settings.objectStorageGcsCredentialsJson) {
      parseGcsCredentialsJson(settings.objectStorageGcsCredentialsJson);
    }
  }
}

/**
 * The Azure Blob sign-in is chosen explicitly. A key never silently replaces
 * an identity or the other way round: a deployment that turned Shared Key off
 * must not start signing with a leftover key, and one that still relies on
 * its key must not start depending on an identity it was never given.
 */
function validateAzureBlobSignIn(settings: ObjectStorageSettings): void {
  const auth = settings.objectStorageAzureAuth;
  if (auth === "shared_key") {
    const hasConnectionString = Boolean(settings.objectStorageAzureConnectionString);
    const hasSharedKey =
      Boolean(settings.objectStorageAzureAccountName) &&
      Boolean(settings.objectStorageAzureAccountKey);
    if (!hasConnectionString && !hasSharedKey) {
      throw new Error(
        "Azure Blob storage requires OPENGENI_OBJECT_STORAGE_AZURE_CONNECTION_STRING or OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME plus OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_KEY, or OPENGENI_OBJECT_STORAGE_AZURE_AUTH=deployment_identity or managed_identity with OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME to sign in without a key",
      );
    }
    return;
  }
  if (settings.objectStorageAzureConnectionString || settings.objectStorageAzureAccountKey) {
    throw new Error(
      `OPENGENI_OBJECT_STORAGE_AZURE_AUTH=${auth} signs in without a key; remove OPENGENI_OBJECT_STORAGE_AZURE_CONNECTION_STRING and OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_KEY`,
    );
  }
  if (!settings.objectStorageAzureAccountName) {
    throw new Error(
      `OPENGENI_OBJECT_STORAGE_AZURE_AUTH=${auth} needs OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME, the storage account that signs user delegation SAS`,
    );
  }
  if (auth === "deployment_identity" && !deploymentAzureEntraCredential(settings)) {
    throw new Error(
      "OPENGENI_OBJECT_STORAGE_AZURE_AUTH=deployment_identity needs AZURE_TENANT_ID and AZURE_CLIENT_ID with AZURE_FEDERATED_TOKEN_FILE or AZURE_CLIENT_SECRET",
    );
  }
}

/**
 * A static NATS login. Present only when BOTH a user and password are set;
 * otherwise null and the connection is anonymous (local dev / a NATS without
 * auth_callout).
 */
export interface NatsControlPlaneAuth {
  user: string;
  password: string;
}

/** The shared login of releases before per-component users; see resolveNatsComponentAuth. */
export function resolveNatsControlPlaneAuth(
  settings: Pick<Settings, "selfhostedNatsControlUser" | "selfhostedNatsControlPassword">,
): NatsControlPlaneAuth | null {
  const user = settings.selfhostedNatsControlUser?.trim();
  const password = settings.selfhostedNatsControlPassword?.trim();
  if (!user || !password) {
    return null;
  }
  return { user, password };
}

function natsLogin(
  user: string | undefined,
  password: string | undefined,
): NatsControlPlaneAuth | null {
  const name = user?.trim();
  const secret = password?.trim();
  return name && secret ? { user: name, password: secret } : null;
}

/**
 * The NATS login a component signs in with: its own user (limited to its own
 * subjects, packages/events/src/nats-permissions.ts) when configured, otherwise
 * the shared login of earlier releases, otherwise none (anonymous).
 */
export function resolveNatsComponentAuth(
  settings: Pick<
    Settings,
    | "selfhostedNatsControlUser"
    | "selfhostedNatsControlPassword"
    | "natsApiUser"
    | "natsApiPassword"
    | "natsWorkerUser"
    | "natsWorkerPassword"
  >,
  component: "api" | "worker",
): NatsControlPlaneAuth | null {
  const own =
    component === "api"
      ? natsLogin(settings.natsApiUser, settings.natsApiPassword)
      : natsLogin(settings.natsWorkerUser, settings.natsWorkerPassword);
  return own ?? resolveNatsControlPlaneAuth(settings);
}

/** The artifact outbox dispatcher's NATS login, with the same fallback. */
export function resolveArtifactOutboxNatsAuth(
  settings: Pick<
    ArtifactOutboxSettings,
    | "selfhostedNatsControlUser"
    | "selfhostedNatsControlPassword"
    | "natsArtifactOutboxUser"
    | "natsArtifactOutboxPassword"
  >,
): NatsControlPlaneAuth | null {
  return (
    natsLogin(settings.natsArtifactOutboxUser, settings.natsArtifactOutboxPassword) ??
    resolveNatsControlPlaneAuth(settings)
  );
}

/**
 * The Connected Machine control signing configuration: the PEM private key the
 * API and workers sign with, and whether agents are handed its verification key.
 */
export function resolveControlSigning(
  settings: Pick<Settings, "selfhostedControlSigningKey" | "selfhostedControlSignaturesEnforced">,
): { privateKeyPem: string; enforced: boolean } | null {
  const raw = settings.selfhostedControlSigningKey?.trim();
  if (!raw) return null;
  // Env files and secret stores often carry a PEM on one line with literal \n,
  // or only its base64 body (shell-sourced .env files cannot hold spaces).
  const privateKeyPem = raw.startsWith("-----BEGIN")
    ? raw.replaceAll("\\n", "\n")
    : `-----BEGIN PRIVATE KEY-----\n${raw}\n-----END PRIVATE KEY-----\n`;
  return {
    privateKeyPem,
    enforced: settings.selfhostedControlSignaturesEnforced,
  };
}

function splitCsv(raw: string): string[] {
  return raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

/** Image references a workspace may select as its default sandbox image. */
export function sandboxImageAllowlist(settings: Pick<Settings, "sandboxImageAllowlist">): string[] {
  return [...new Set(splitCsv(settings.sandboxImageAllowlist ?? ""))];
}

function uniqueEnvNames(raw: string[], fieldName: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of raw) {
    if (!envName.test(name)) {
      throw new Error(`${fieldName} contains invalid variable name ${name}`);
    }
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

function uniqueValues(raw: string[]): string[] {
  return [...new Set(raw.filter(Boolean))];
}

function parseGcsCredentialsJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`OPENGENI_OBJECT_STORAGE_GCS_CREDENTIALS_JSON must be valid JSON: ${message}`, {
      cause: error,
    });
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Native Claude connections reuse the encrypted workspace and organization boundaries. */
export const CLAUDE_CONNECTION_KINDS = ["anthropic", "claude_subscription"] as const;
export type ClaudeConnectionKind = (typeof CLAUDE_CONNECTION_KINDS)[number];
// Per-model native Messages controls. Unknown IDs never inherit adaptive
// thinking merely because they share a provider with a supported model.
/** A Claude model's native Messages controls: efforts, limits and wire features. */
export type ClaudeNativeModelProfile = Readonly<{
  efforts: readonly ReasoningEffort[];
  defaultEffort: ReasoningEffort | null;
  contextWindowTokens: number;
  maxOutputTokens: number;
  autoCompactTokenLimit?: number;
  prefixBoundThinking?: boolean;
  /**
   * The model may write its notes for the person between tool calls as
   * progress-update `thinking` blocks instead of `text` blocks. Requests
   * ask for summarized thinking, so such a note comes back only as a
   * summary; its signature tells it apart from reasoning.
   */
  progressUpdates?: boolean;
  /**
   * The model accepts `role: "system"` messages inside `messages`
   * (mid-conversation system messages). Others, and models without a
   * profile, refuse them with HTTP 400 on every platform.
   * https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages
   */
  conversationSystemMessages?: boolean;
}>;
const CLAUDE_NATIVE_MODEL_PROFILES: Readonly<Record<string, ClaudeNativeModelProfile>> =
  Object.fromEntries([
    ...[
      ["claude-fable-5-2", "high"],
      ["claude-opus-5-6", "medium"],
      ["claude-sonnet-5-6", "medium"],
      ["claude-opus-5-5", "medium"],
      ["claude-sonnet-5-5", "medium"],
      ["claude-haiku-5-5", "medium"],
      ["claude-opus-5", "high"],
      ["claude-sonnet-5", "high"],
      ["claude-opus-4-8", "high"],
      ["claude-opus-4-7", "xhigh"],
    ].map(([id, defaultEffort]) => [
      id,
      {
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort,
        contextWindowTokens: 1_000_000,
        maxOutputTokens: 128_000,
        // Fable 5.2 binds its thinking to the exact earlier prefix on every
        // account and writes progress updates between tool calls.
        // https://platform.claude.com/docs/en/models/fable-5-2/migration-guide
        // Opus and Sonnet 5.6 keep Opus 5.5's thinking, progress-update and
        // system-message behaviour.
        // https://platform.claude.com/docs/en/models/opus-5-6/migration-guide
        prefixBoundThinking:
          id === "claude-fable-5-2" ||
          id === "claude-opus-5-6" ||
          id === "claude-sonnet-5-6" ||
          id === "claude-opus-5-5" ||
          id === "claude-sonnet-5-5" ||
          id === "claude-haiku-5-5",
        ...(id === "claude-fable-5-2" ||
        id === "claude-opus-5-6" ||
        id === "claude-sonnet-5-6" ||
        id === "claude-opus-5-5" ||
        id === "claude-sonnet-5-5"
          ? { progressUpdates: true }
          : {}),
        // Every model in this group except Sonnet 5 and Opus 4.7.
        ...(id === "claude-sonnet-5" || id === "claude-opus-4-7"
          ? {}
          : { conversationSystemMessages: true }),
        ...(id === "claude-haiku-5-5"
          ? { autoCompactTokenLimit: 95_000 }
          : id === "claude-opus-5-6" || id === "claude-opus-5-5" || id === "claude-fable-5-2"
            ? { autoCompactTokenLimit: OPUS_5_5_AUTO_COMPACT_TOKEN_LIMIT }
            : {}),
      },
    ]),
    ...["claude-opus-4-6", "claude-sonnet-4-6"].map((id) => [
      id,
      {
        efforts: ["low", "medium", "high", "max"],
        defaultEffort: "high",
        contextWindowTokens: 1_000_000,
        maxOutputTokens: 128_000,
      },
    ]),
    [
      "claude-haiku-4-5-20251001",
      {
        efforts: [],
        defaultEffort: null,
        contextWindowTokens: 200_000,
        maxOutputTokens: 64_000,
      },
    ],
  ]);
export function claudeNativeModelProfile(upstreamModelId: string) {
  if (Object.hasOwn(CLAUDE_NATIVE_MODEL_PROFILES, upstreamModelId))
    return CLAUDE_NATIVE_MODEL_PROFILES[upstreamModelId];
  // A Bedrock profile id, model id or ARN serves the same Claude model.
  const bedrock = bedrockClaudeBaseModelId(upstreamModelId);
  return bedrock !== undefined && Object.hasOwn(CLAUDE_NATIVE_MODEL_PROFILES, bedrock)
    ? CLAUDE_NATIVE_MODEL_PROFILES[bedrock]
    : undefined;
}

const CLAUDE_MODEL_LABELS: Readonly<Record<string, string>> = {
  "claude-fable-5-2": "Claude Fable 5.2",
  "claude-opus-5-6": "Claude Opus 5.6",
  "claude-sonnet-5-6": "Claude Sonnet 5.6",
  "claude-opus-5-5": "Claude Opus 5.5",
  "claude-sonnet-5-5": "Claude Sonnet 5.5",
  "claude-haiku-5-5": "Claude Haiku 5.5",
};
function claudeModelLabel(upstreamModelId: string): string {
  return Object.hasOwn(CLAUDE_MODEL_LABELS, upstreamModelId)
    ? CLAUDE_MODEL_LABELS[upstreamModelId]!
    : upstreamModelId;
}

/**
 * What a Claude model without a compiled profile runs with when a live
 * definition names it: no thinking, a 200K window and a 32K output limit,
 * until the definition says otherwise.
 */
const GENERIC_CLAUDE_MODEL_PROFILE: ClaudeNativeModelProfile = {
  efforts: [],
  defaultEffort: null,
  contextWindowTokens: 200_000,
  maxOutputTokens: 32_000,
};

/** Whether two Claude profiles produce the same requests (the compaction trigger aside). */
function sameClaudeRequestProfile(
  left: ClaudeNativeModelProfile,
  right: ClaudeNativeModelProfile,
): boolean {
  return (
    left.efforts.length === right.efforts.length &&
    left.efforts.every((effort, index) => effort === right.efforts[index]) &&
    left.defaultEffort === right.defaultEffort &&
    left.contextWindowTokens === right.contextWindowTokens &&
    left.maxOutputTokens === right.maxOutputTokens &&
    (left.prefixBoundThinking ?? false) === (right.prefixBoundThinking ?? false) &&
    (left.progressUpdates ?? false) === (right.progressUpdates ?? false) &&
    (left.conversationSystemMessages ?? false) === (right.conversationSystemMessages ?? false)
  );
}

/** Whether a definition sets anything that shapes a Claude model's requests. */
function definesClaudeRequest(live: CatalogModelDefinition): boolean {
  return (
    live.reasoningEfforts !== undefined ||
    live.defaultReasoningEffort !== undefined ||
    live.capabilities !== undefined ||
    live.contextWindowTokens !== undefined ||
    live.maxOutputTokens !== undefined ||
    Object.values(live.claude ?? {}).some((value) => value !== undefined)
  );
}

/** A live Claude profile as the definition digest hashes it: without the compaction trigger. */
function claudeProfileDigestInput(
  profile: ClaudeNativeModelProfile,
): Omit<ClaudeNativeModelProfile, "autoCompactTokenLimit"> {
  const { autoCompactTokenLimit: _trigger, ...executable } = profile;
  return executable;
}

/** The automatic compaction limit of a Claude model that sets none. */
function claudeAutoCompactDefault(contextWindowTokens: number, maxOutputTokens: number): number {
  return contextWindowTokens >= 1_000_000
    ? Math.floor(contextWindowTokens * 0.8)
    : Math.min(150_000, contextWindowTokens - maxOutputTokens - 18_000);
}

/** The `modelDefinitions` key that defines a Claude upstream model on every Claude route. */
export function claudeModelDefinitionKey(upstreamModelId: string): string {
  return `${CLAUDE_MODEL_DEFINITION_KEY_PREFIX}${bedrockClaudeBaseModelId(upstreamModelId) ?? upstreamModelId}`;
}

const parsedModelDefinitions = new Map<string, ModelDefinitionsMap>();

/**
 * The deployment's live model definitions: the catalog document's
 * `modelDefinitions` in database mode, else OPENGENI_MANAGED_MODELS_JSON's in
 * code mode. Empty when neither sets any.
 */
export function configuredModelDefinitions(
  settings: Pick<
    Settings,
    "resolvedModelDefinitionsJson" | "modelCatalogSource" | "managedModelsJson"
  >,
): ModelDefinitionsMap {
  const raw = settings.resolvedModelDefinitionsJson;
  if (raw === undefined) {
    if (settings.modelCatalogSource !== "code" || !settings.managedModelsJson?.trim()) return {};
    return parseManagedModelsJson(settings.managedModelsJson).modelDefinitions ?? {};
  }
  const cached = parsedModelDefinitions.get(raw);
  if (cached) return cached;
  const parsed = ModelDefinitionsMapSchema.parse(JSON.parse(raw));
  if (parsedModelDefinitions.size > 16) parsedModelDefinitions.clear();
  parsedModelDefinitions.set(raw, parsed);
  return parsed;
}

/**
 * Later definitions win field by field; `claude` features merge one level
 * deep. A later complete `capabilities` declaration also replaces earlier
 * `reasoningEfforts`/`defaultReasoningEffort` patches: a patch applies to the
 * capabilities declared at its own level or below, never over a more
 * specific declaration.
 */
function mergeModelDefinitions(
  definitions: ReadonlyArray<CatalogModelDefinition | undefined>,
): CatalogModelDefinition | undefined {
  let merged: CatalogModelDefinition | undefined;
  for (const definition of definitions) {
    if (!definition || Object.keys(definition).length === 0) continue;
    let earlier = merged;
    if (definition.capabilities !== undefined && earlier) {
      const {
        reasoningEfforts: _replacedEfforts,
        defaultReasoningEffort: _replacedDefault,
        ...rest
      } = earlier;
      earlier = rest;
    }
    const claude =
      earlier?.claude || definition.claude
        ? { ...earlier?.claude, ...definition.claude }
        : undefined;
    merged = { ...earlier, ...definition, ...(claude ? { claude } : {}) };
  }
  return merged;
}

/**
 * The live definition of one configured model, most specific last: its
 * registry entry's own Claude fields, the deployment's `claude/<upstream>`
 * entry (Claude routes only), the deployment's product-id entry, and the
 * tenant's own custom-model definition. Undefined when nothing live names
 * the model, which keeps it exactly as its compiled definition.
 */
export function liveModelDefinitionFor(
  settings: Settings,
  model: {
    api: ModelProviderApi;
    id: string;
    upstreamModelId: string;
    maxOutputTokens?: number | undefined;
    claude?: ClaudeModelProtocol | undefined;
    definition?: ModelDefinition | undefined;
  },
): CatalogModelDefinition | undefined {
  const definitions = configuredModelDefinitions(settings);
  const entry = (key: string) => (Object.hasOwn(definitions, key) ? definitions[key] : undefined);
  const claudeKey =
    model.api === "anthropic-messages" ? claudeModelDefinitionKey(model.upstreamModelId) : null;
  return mergeModelDefinitions([
    model.maxOutputTokens !== undefined || model.claude !== undefined
      ? {
          ...(model.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: model.maxOutputTokens }),
          ...(model.claude === undefined ? {} : { claude: model.claude }),
        }
      : undefined,
    claudeKey === null ? undefined : entry(claudeKey),
    claudeKey === model.id ? undefined : entry(model.id),
    model.definition,
  ]);
}

/** Whether a Claude upstream model has a compiled profile or a deployment definition. */
export function claudeModelIsDefined(
  settings: Pick<
    Settings,
    "resolvedModelDefinitionsJson" | "modelCatalogSource" | "managedModelsJson"
  >,
  upstreamModelId: string,
): boolean {
  if (claudeNativeModelProfile(upstreamModelId)) return true;
  return Object.hasOwn(
    configuredModelDefinitions(settings),
    claudeModelDefinitionKey(upstreamModelId),
  );
}

type ConfiguredModelInput = Omit<
  ConfiguredModel,
  "schemaVersion" | "definitionVersion" | "executionLimits" | "cost"
>;

/**
 * A configured model with its live definition applied, and the definition's
 * problems. A Claude Messages model gets its complete resolved profile
 * (`claudeProfile`): the live fields over its compiled profile (or the
 * generic one), and its limits and reasoning capability derived from that
 * profile as for a compiled model. Any other model takes the fields as given.
 */
type LiveDefinableModel = Pick<
  ConfiguredModelInput,
  | "id"
  | "api"
  | "upstreamModelId"
  | "label"
  | "capabilities"
  | "contextWindowTokens"
  | "effectiveContextWindowTokens"
  | "autoCompactTokenLimit"
  | "reasoningEffort"
  | "hostedWebSearch"
>;

function withLiveModelDefinition<Model extends LiveDefinableModel>(
  model: Model,
  live: CatalogModelDefinition,
): {
  model: Model & { claudeProfile?: ClaudeNativeModelProfile };
  problems: string[];
} {
  const problems: string[] = [];
  const claude = model.api === "anthropic-messages";
  if (!claude && (live.maxOutputTokens !== undefined || live.claude !== undefined))
    problems.push("maxOutputTokens and claude apply only to Claude Messages models");
  let capabilities = live.capabilities ?? model.capabilities;
  const reasoningPatched =
    live.reasoningEfforts !== undefined || live.defaultReasoningEffort !== undefined;
  let limits: Pick<
    LiveDefinableModel,
    "contextWindowTokens" | "effectiveContextWindowTokens" | "autoCompactTokenLimit"
  > = {
    contextWindowTokens: live.contextWindowTokens ?? model.contextWindowTokens,
    effectiveContextWindowTokens:
      live.effectiveContextWindowTokens ?? model.effectiveContextWindowTokens,
    autoCompactTokenLimit: live.autoCompactTokenLimit ?? model.autoCompactTokenLimit,
  };
  let claudeProfile: ClaudeNativeModelProfile | undefined;
  if (claude) {
    const compiled = claudeNativeModelProfile(model.upstreamModelId);
    const base = compiled ?? GENERIC_CLAUDE_MODEL_PROFILE;
    const efforts =
      live.reasoningEfforts ??
      (live.capabilities
        ? live.capabilities.reasoning.runnable
          ? live.capabilities.reasoning.efforts
          : []
        : base.efforts);
    const baseDefault = live.capabilities
      ? live.capabilities.reasoning.defaultEffort
      : base.defaultEffort;
    const defaultEffort =
      live.defaultReasoningEffort !== undefined
        ? live.defaultReasoningEffort
        : baseDefault !== null && efforts.includes(baseDefault)
          ? baseDefault
          : null;
    const contextWindowTokens = live.contextWindowTokens ?? base.contextWindowTokens;
    const maxOutputTokens = live.maxOutputTokens ?? base.maxOutputTokens;
    // The compiled trigger holds while the window is the compiled one and
    // the trigger still fits below the window minus the output limit; a
    // changed output limit alone doesn't move it to the generic default.
    const autoCompactTokenLimit =
      live.autoCompactTokenLimit ??
      (contextWindowTokens === base.contextWindowTokens &&
      base.autoCompactTokenLimit !== undefined &&
      base.autoCompactTokenLimit < contextWindowTokens - maxOutputTokens
        ? base.autoCompactTokenLimit
        : claudeAutoCompactDefault(contextWindowTokens, maxOutputTokens));
    const resolved: ClaudeNativeModelProfile = {
      efforts: [...efforts],
      defaultEffort,
      contextWindowTokens,
      maxOutputTokens,
      autoCompactTokenLimit,
      prefixBoundThinking: live.claude?.prefixBoundThinking ?? base.prefixBoundThinking ?? false,
      progressUpdates: live.claude?.progressUpdates ?? base.progressUpdates ?? false,
      conversationSystemMessages:
        live.claude?.conversationSystemMessages ?? base.conversationSystemMessages ?? false,
    };
    // Only a profile that changes the request becomes the model's own. A
    // definition that relabels a compiled model or moves its compaction
    // trigger keeps the compiled profile, its request bytes and its digest;
    // one that sets nothing executable on a model without a compiled profile
    // keeps it as it was.
    const changesRequest = compiled
      ? !sameClaudeRequestProfile(resolved, compiled)
      : definesClaudeRequest(live);
    if (changesRequest) {
      claudeProfile = resolved;
      capabilities = {
        ...capabilities,
        reasoning: {
          ...capabilities.reasoning,
          upstream: efforts.length > 0 ? "supported" : "unknown",
          runnable: efforts.length > 0,
          efforts: [...efforts],
          defaultEffort,
          required: capabilities.reasoning.required && efforts.length > 0,
        },
      };
      limits = {
        contextWindowTokens,
        effectiveContextWindowTokens:
          live.effectiveContextWindowTokens ?? contextWindowTokens - maxOutputTokens,
        autoCompactTokenLimit,
      };
    }
  } else if (reasoningPatched) {
    const efforts = live.reasoningEfforts ?? capabilities.reasoning.efforts;
    const current = capabilities.reasoning.defaultEffort;
    const defaultEffort =
      live.defaultReasoningEffort !== undefined
        ? live.defaultReasoningEffort
        : current !== null && efforts.includes(current)
          ? current
          : null;
    capabilities = {
      ...capabilities,
      reasoning: {
        ...capabilities.reasoning,
        upstream: efforts.length > 0 ? "supported" : capabilities.reasoning.upstream,
        runnable: efforts.length > 0,
        efforts: [...efforts],
        defaultEffort,
        required: capabilities.reasoning.required && efforts.length > 0,
      },
    };
  }
  try {
    capabilities = normalizeCapabilities(capabilities);
  } catch (error) {
    problems.push(`capabilities are invalid: ${errorMessage(error)}`);
  }
  for (const problem of modelDefinitionShapeProblems({
    ...limits,
    ...(claudeProfile ? { maxOutputTokens: claudeProfile.maxOutputTokens } : {}),
  }))
    problems.push(`${problem.path}: ${problem.message}`);
  if (limits.autoCompactTokenLimit !== undefined && limits.autoCompactTokenLimit < 1)
    problems.push(
      "autoCompactTokenLimit: the window leaves no room for automatic compaction; set autoCompactTokenLimit",
    );
  if (limits.effectiveContextWindowTokens !== undefined && limits.effectiveContextWindowTokens < 1)
    problems.push("effectiveContextWindowTokens: the output limit leaves no input window");
  return {
    model: {
      ...model,
      ...(live.label === undefined ? {} : { label: live.label }),
      ...(live.shortLabel === undefined ? {} : { shortLabel: live.shortLabel }),
      ...(live.logoUrl === undefined ? {} : { logoUrl: live.logoUrl }),
      capabilities,
      ...limits,
      ...(live.toolOutputTruncationTokens === undefined
        ? {}
        : { toolOutputTruncationTokens: live.toolOutputTruncationTokens }),
      reasoningEffort: capabilities.reasoning.runnable,
      hostedWebSearch: capabilities.hostedTools.webSearch.runnable,
      ...(claudeProfile ? { claudeProfile } : {}),
    },
    problems,
  };
}

const warnedModelDefinitions = new Set<string>();

/**
 * Apply a model's live definition, if any. A definition with problems is
 * left out (the compiled definition stays) and logged once: a stored
 * definition must never break the catalog or a turn. Writes refuse such
 * definitions before they are stored (`modelDefinitionProblems`).
 */
function applyLiveModelDefinition(
  settings: Settings,
  model: ConfiguredModelInput,
  sources: {
    maxOutputTokens?: number | undefined;
    claude?: ClaudeModelProtocol | undefined;
    definition?: ModelDefinition | undefined;
  },
): ConfiguredModelInput {
  const live = liveModelDefinitionFor(settings, { ...model, ...sources });
  if (!live) return model;
  const applied = withLiveModelDefinition(model, live);
  if (applied.problems.length === 0)
    return sources.definition?.capabilities
      ? withinOperatorHostedTools(
          settings,
          model,
          { maxOutputTokens: sources.maxOutputTokens, claude: sources.claude },
          applied.model,
        )
      : applied.model;
  if (liveDefinitionProblemSink) {
    liveDefinitionProblemSink.push(...applied.problems.map((problem) => `${model.id}: ${problem}`));
    return model;
  }
  const message = `live definition of model ${model.id} is ignored: ${applied.problems.join("; ")}`;
  if (!warnedModelDefinitions.has(message)) {
    if (warnedModelDefinitions.size > 256) warnedModelDefinitions.clear();
    warnedModelDefinitions.add(message);
    console.warn(message);
  }
  return model;
}

/**
 * A tenant's own capability declaration never makes a hosted tool (web or X
 * search, code execution, image generation) runnable where the deployment's
 * definition of the same model does not: those follow deployment switches
 * such as OPENGENI_WEB_SEARCH_ENABLED. It may only turn them off.
 */
function withinOperatorHostedTools(
  settings: Settings,
  model: ConfiguredModelInput,
  sources: {
    maxOutputTokens?: number | undefined;
    claude?: ClaudeModelProtocol | undefined;
  },
  applied: ConfiguredModelInput,
): ConfiguredModelInput {
  const operatorLive = liveModelDefinitionFor(settings, { ...model, ...sources });
  const operator = operatorLive ? withLiveModelDefinition(model, operatorLive) : undefined;
  const ceiling = (operator && operator.problems.length === 0 ? operator.model : model).capabilities
    .hostedTools;
  const within = <State extends { runnable: boolean }>(state: State, allowed: boolean): State =>
    state.runnable && !allowed ? { ...state, runnable: false } : state;
  const hostedTools = applied.capabilities.hostedTools;
  const capabilities = {
    ...applied.capabilities,
    hostedTools: {
      ...hostedTools,
      webSearch: within(hostedTools.webSearch, ceiling.webSearch.runnable),
      xSearch: within(hostedTools.xSearch, ceiling.xSearch.runnable),
      codeExecution: within(hostedTools.codeExecution, ceiling.codeExecution.runnable),
      imageGeneration: within(hostedTools.imageGeneration, ceiling.imageGeneration.runnable),
    },
  };
  return {
    ...applied,
    capabilities,
    hostedWebSearch: capabilities.hostedTools.webSearch.runnable,
  };
}

/** While set, `applyLiveModelDefinition` collects problems here instead of logging them. */
let liveDefinitionProblemSink: string[] | null = null;

/**
 * Every problem of the deployment's live definitions, as `<model id>:
 * <problem>`: each definition that applies to a model of the configured
 * catalog, and each `claude/<upstream id>` definition on its own (a Claude
 * connection may add that model later). Catalog upserts and boot refuse a
 * catalog with any.
 */
export function modelDefinitionProblems(settings: Settings): string[] {
  const problems: string[] = [];
  const previous = liveDefinitionProblemSink;
  liveDefinitionProblemSink = problems;
  try {
    // Not the shared catalog: only building it reports what it leaves out.
    deriveConfiguredModels(settings);
  } finally {
    liveDefinitionProblemSink = previous;
  }
  for (const key of Object.keys(configuredModelDefinitions(settings))) {
    if (!key.startsWith(CLAUDE_MODEL_DEFINITION_KEY_PREFIX)) continue;
    const upstreamModelId = key.slice(CLAUDE_MODEL_DEFINITION_KEY_PREFIX.length);
    problems.push(
      ...catalogRouteDefinitionProblems(settings, {
        scope: "organization",
        providerKind: "anthropic",
        upstreamModelId,
      }).map((problem) => `${key}: ${problem}`),
    );
  }
  return [...new Set(problems)];
}

/** Custom-model providers whose models take a live definition. */
export type DefinableCustomModelProviderKind =
  | "anthropic"
  | "claude_subscription"
  | "vercel_gateway"
  | "openrouter"
  | "opper"
  | "openai"
  | "azure_openai";

/** The catalog a scope's custom models of one provider produce, as tenant overlays build it. */
function withCustomModelRows(
  settings: Settings,
  scope: "workspace" | "organization",
  providerKind: DefinableCustomModelProviderKind,
  rows: readonly { upstreamModelId: string; definition?: unknown }[],
): Settings {
  switch (providerKind) {
    case "anthropic":
    case "claude_subscription":
      return withClaudeConnectionCatalog(
        settings,
        { [providerKind]: { active: true, models: rows } },
        scope,
      );
    case "vercel_gateway":
      return scope === "workspace"
        ? withWorkspaceGatewayCatalogProvider(settings, rows)
        : withOrganizationGatewayCatalogProvider(settings, rows);
    case "openrouter":
      return scope === "workspace"
        ? withWorkspaceOpenRouterCatalogProvider(settings, rows)
        : withOrganizationOpenRouterCatalogProvider(settings, rows);
    case "opper":
      return scope === "workspace"
        ? withWorkspaceOpperCatalogProvider(settings, rows)
        : withOrganizationOpperCatalogProvider(settings, rows);
    case "openai":
    case "azure_openai":
      // Organization-only. The Azure resource doesn't change a model's
      // definition; any valid resource builds the same route.
      return scope === "organization"
        ? withOrganizationDirectCatalogProvider(settings, providerKind, {
            endpoint:
              providerKind === "azure_openai" ? "https://definition-check.openai.azure.com" : null,
            models: rows,
          })
        : settings;
  }
}

/**
 * The problems a custom model's definition adds, found exactly as reading
 * the catalog would: the model is added to its scope's catalog with the
 * definition, under the deployment's definitions of the same product and
 * upstream model, with its real product id, wire API and base model.
 * Problems the deployment's own definitions already have without it (which
 * boot reports as warnings) are not the tenant's and are left out. Empty
 * when it adds none, or when the catalog wouldn't serve the model (a
 * deployment model with the same identity wins). Custom-model writes refuse
 * a definition with any problem.
 */
export function customModelDefinitionProblems(
  settings: Settings,
  model: {
    scope: "workspace" | "organization";
    providerKind: DefinableCustomModelProviderKind;
    upstreamModelId: string;
    definition?: ModelDefinition | undefined;
  },
): string[] {
  const problems = catalogRouteDefinitionProblems(settings, model);
  if (problems.length === 0 || model.definition === undefined) return problems;
  const operatorOnly = new Set(
    catalogRouteDefinitionProblems(settings, { ...model, definition: undefined }),
  );
  return problems.filter((problem) => !operatorOnly.has(problem));
}

/**
 * Every problem of a model's merged definition on its scope's catalog
 * route: the deployment's definitions of that model with `definition`, if
 * any, over them.
 */
function catalogRouteDefinitionProblems(
  settings: Settings,
  model: {
    scope: "workspace" | "organization";
    providerKind: DefinableCustomModelProviderKind;
    upstreamModelId: string;
    definition?: ModelDefinition | undefined;
  },
): string[] {
  if (model.definition !== undefined) {
    const parsed = ModelDefinitionSchema.safeParse(model.definition);
    if (!parsed.success) {
      return parsed.error.issues.map(
        (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
      );
    }
  }
  const existing = new Set(
    configuredModels(withCustomModelRows(settings, model.scope, model.providerKind, [])).map(
      (configured) => configured.id,
    ),
  );
  const candidate = withCustomModelRows(settings, model.scope, model.providerKind, [
    {
      upstreamModelId: model.upstreamModelId,
      ...(model.definition ? { definition: model.definition } : {}),
    },
  ]);
  const problems: string[] = [];
  const previous = liveDefinitionProblemSink;
  liveDefinitionProblemSink = problems;
  let added: string[];
  try {
    // Built here for the same reason as in modelDefinitionProblems.
    added = deriveConfiguredModels(candidate)
      .map((configured) => configured.id)
      .filter((id) => !existing.has(id));
  } finally {
    liveDefinitionProblemSink = previous;
  }
  return problems.flatMap((problem) => {
    const id = added.find((candidateId) => problem.startsWith(`${candidateId}: `));
    return id === undefined ? [] : [problem.slice(id.length + 2)];
  });
}

/**
 * A custom model's stored definition, or undefined. A stored value that no
 * longer parses is left out with a warning instead of failing the catalog;
 * writes validate definitions before they are stored.
 */
export function storedModelDefinition(
  value: unknown,
  modelId: string,
): ModelDefinition | undefined {
  if (value === null || value === undefined) return undefined;
  const parsed = ModelDefinitionSchema.safeParse(value);
  if (parsed.success) return Object.keys(parsed.data).length > 0 ? parsed.data : undefined;
  const message = `stored definition of model ${modelId} is ignored: ${parsed.error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ")}`;
  if (!warnedModelDefinitions.has(message)) {
    if (warnedModelDefinitions.size > 256) warnedModelDefinitions.clear();
    warnedModelDefinitions.add(message);
    console.warn(message);
  }
  return undefined;
}

/** A native Claude Messages model: limits, thinking and caching from its profile. */
function nativeClaudeModelDefinition(
  settings: Settings,
  input: {
    id: string;
    upstreamModelId: string;
    label: string;
    hostedWebSearch: boolean;
    definition?: ModelDefinition | null | undefined;
  },
): RegistryProvider["models"][number] {
  const profile = claudeNativeModelProfile(input.upstreamModelId);
  const adaptiveThinking = Boolean(profile?.efforts.length);
  const contextWindowTokens = profile?.contextWindowTokens ?? 200_000;
  const outputReserve = profile?.maxOutputTokens ?? 32_000;
  return {
    contextWindowTokens,
    effectiveContextWindowTokens: contextWindowTokens - outputReserve,
    autoCompactTokenLimit:
      profile?.autoCompactTokenLimit ??
      claudeAutoCompactDefault(contextWindowTokens, outputReserve),
    id: input.id,
    upstreamModelId: input.upstreamModelId,
    label: input.label,
    reasoningEffort: adaptiveThinking,
    hostedWebSearch: input.hostedWebSearch,
    ...(input.definition ? { definition: input.definition } : {}),
    capabilities: {
      ...legacyModelCapabilities(settings, {
        reasoningEffort: adaptiveThinking,
        hostedWebSearch: input.hostedWebSearch,
        vision: true,
      }),
      inputFileMediaTypes: [],
      reasoning: {
        upstream: adaptiveThinking ? "supported" : "unknown",
        runnable: adaptiveThinking,
        efforts: [...(profile?.efforts ?? [])],
        defaultEffort: profile?.defaultEffort ?? null,
        required: false,
      },
      functionCalling: { upstream: "supported", runnable: true },
      promptCaching: {
        upstream: "supported",
        runnable: true,
        mode: "automatic",
      },
    },
  };
}
/**
 * Models a new Claude connection offers without anyone adding them. Seeded
 * once per scope and connection kind, only when that scope never configured
 * Claude models; a removed model stays removed.
 */
export const CLAUDE_DEFAULT_CONNECTION_MODEL_IDS = [
  "claude-opus-5-6",
  "claude-sonnet-5-6",
  "claude-haiku-5-5",
] as const;
export function claudeProviderId(
  kind: ClaudeConnectionKind,
  scope: "workspace" | "organization" = "organization",
): string {
  return `${scope}-${kind === "anthropic" ? "anthropic" : "claude-subscription"}`;
}
export type ClaudeConnectionCatalog = Partial<
  Record<
    ClaudeConnectionKind,
    {
      active?: boolean;
      models: readonly {
        upstreamModelId: string;
        label?: string | null;
        /** The custom model's own live definition (`ModelDefinitionSchema`). */
        definition?: unknown;
      }[];
    }
  >
>;
export function withClaudeConnectionCatalog(
  settings: Settings,
  connections: ClaudeConnectionCatalog,
  scope: "workspace" | "organization" = "organization",
): Settings {
  let providers = parseModelProvidersJson(settings.modelProvidersJson);
  for (const kind of CLAUDE_CONNECTION_KINDS) {
    if (kind === "claude_subscription" && !settings.claudeSubscriptionEnabled) {
      providers = providers.filter((provider) => provider.id !== claudeProviderId(kind, scope));
      continue;
    }
    const connection = connections[kind];
    if (!connection) continue;
    const id = claudeProviderId(kind, scope);
    providers = providers.filter((provider) => provider.id !== id);
    if (!connection.models.length) continue;
    providers.push({
      id,
      label: kind === "anthropic" ? "Anthropic API" : "Claude subscription",
      kind: kind === "anthropic" ? `anthropic-${scope}` : `claude-subscription-${scope}`,
      api: "anthropic-messages",
      wireProfile: "openai",
      baseUrl: "https://api.anthropic.com/v1",
      anthropic: {
        auth: kind === "anthropic" ? "api-key" : "oauth",
        cacheTtl: "5m",
        maxOutputTokens: 128000,
        streamIdleTimeoutMs: 600000,
      },
      models: connection.models.map((model) =>
        nativeClaudeModelDefinition(settings, {
          id: id + "/" + model.upstreamModelId,
          upstreamModelId: model.upstreamModelId,
          label: model.label ?? claudeModelLabel(model.upstreamModelId),
          // Claude's server-side web search runs on every Claude route (API
          // key and subscription) under the deployment's web search switch.
          hostedWebSearch: settings.webSearchEnabled,
          definition: storedModelDefinition(model.definition, id + "/" + model.upstreamModelId),
        }),
      ),
    });
  }
  return {
    ...settings,
    modelProvidersJson: JSON.stringify(withClaudeSubscriptionModelAliases(providers)),
  };
}

/**
 * Every id form of one Claude subscription model names one configured model
 * (docs/design/subscription-model-ids-without-pools.md): the workspace
 * list's model when the workspace list defines that upstream model, else the
 * organization list's. That model accepts the canonical `claude/<upstream>`
 * id and any legacy form no configured model owns, so a stored id in any
 * form resolves wherever the model is offered. Recomputed whenever a Claude
 * list changes, so the result does not depend on overlay order.
 */
function withClaudeSubscriptionModelAliases<
  Provider extends {
    id: string;
    models: Array<{ id: string; aliases?: string[] | undefined }>;
  },
>(providers: Provider[]): Provider[] {
  const claudeProviders = providers.filter((provider) =>
    isClaudeSubscriptionProviderId(provider.id),
  );
  if (claudeProviders.length === 0) return providers;
  const ownedIds = new Set(
    claudeProviders.flatMap((provider) => provider.models.map((model) => model.id)),
  );
  const workspaceUpstreams = new Set(
    claudeProviders
      .filter((provider) => provider.id === LEGACY_WORKSPACE_CLAUDE_SUBSCRIPTION_PROVIDER_ID)
      .flatMap((provider) =>
        provider.models.map((model) => claudeSubscriptionUpstreamModelId(model.id)),
      ),
  );
  return providers.map((provider) =>
    isClaudeSubscriptionProviderId(provider.id)
      ? {
          ...provider,
          models: provider.models.map((model) => {
            const upstream = claudeSubscriptionUpstreamModelId(model.id);
            const own =
              upstream !== null &&
              (provider.id !== LEGACY_ORGANIZATION_CLAUDE_SUBSCRIPTION_PROVIDER_ID ||
                !workspaceUpstreams.has(upstream));
            return {
              ...model,
              aliases: own
                ? claudeSubscriptionModelIdForms(model.id).filter((id) => !ownedIds.has(id))
                : [],
            };
          }),
        }
      : provider,
  );
}
export function withClaudeConnectionCredential(
  settings: Settings,
  kind: ClaudeConnectionKind,
  credential: string,
  scope: "workspace" | "organization" = "organization",
  credentialBinding?: { connectionId: string; credentialVersion: number },
): Settings {
  if (kind === "claude_subscription" && !settings.claudeSubscriptionEnabled)
    throw new Error("Claude subscriptions are not enabled on this deployment");
  if (!credential.trim()) throw new Error("Claude credential is empty");
  const bundle =
    kind === "claude_subscription" && credential.trim().startsWith("{")
      ? ClaudeSubscriptionCredential.parse(JSON.parse(credential))
      : null;
  return {
    ...settings,
    modelProvidersJson: JSON.stringify(
      parseModelProvidersJson(settings.modelProvidersJson).map((provider) =>
        provider.id === claudeProviderId(kind, scope)
          ? {
              ...provider,
              apiKey: bundle?.token ?? credential,
              ...(kind === "claude_subscription" && provider.anthropic
                ? {
                    anthropic: {
                      ...provider.anthropic,
                      identity: bundle?.identity,
                      credentialBinding: credentialBinding
                        ? {
                            connectionId: credentialBinding.connectionId,
                            credentialVersion: credentialBinding.credentialVersion,
                          }
                        : undefined,
                    },
                  }
                : {}),
            }
          : provider,
      ),
    ),
  };
}
export * from "./claude-subscription-usage";
export * from "./claude-subscription-oauth";
/**
 * Give the organization's Anthropic API provider (`organization-anthropic`)
 * its several API keys: the keys that still have credits, its own key
 * first. Only that provider ever gets them, never a Claude subscription
 * provider. An empty list means every key is out of credits, and its
 * requests then fail without sending.
 */
export function withOrganizationAnthropicApiKeys(
  settings: Settings,
  keys: readonly { id: string; apiKey: string }[],
): Settings {
  const providerId = claudeProviderId("anthropic", "organization");
  return {
    ...settings,
    modelProvidersJson: JSON.stringify(
      parseModelProvidersJson(settings.modelProvidersJson).map((provider) =>
        provider.id === providerId && provider.anthropic
          ? {
              ...provider,
              anthropic: {
                ...provider.anthropic,
                apiKeys: keys.map((key) => ({
                  id: key.id,
                  apiKey: key.apiKey,
                })),
              },
            }
          : provider,
      ),
    ),
  };
}
export * from "./subscription-account-selection";
export * from "./claude-subscription-capacity";
