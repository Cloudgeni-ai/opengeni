import {
  FIRST_PARTY_MCP_TOOL_NAMES,
  firstPartyMcpToolAliasTarget,
  normalizeSitesDomain,
} from "@opengeni/contracts";
import {
  configuredStaticUsageLimits,
  parseStaticEntitlementsJson,
  parseStaticUsageLimitsJson,
} from "../billing/limits";
import { deploymentAzureEntraCredential } from "../models/azure-identity";
import { registryProviderResidencyRouteProblems } from "../models/catalog-residency";
import { validateModelCatalogSettings } from "../models/catalog-validation";
import { parseModelCostPolicyJson } from "../models/cost-policy";
import { parseModelProvidersJson } from "../models/provider-registry-parsing";
import { builtinResidencyRouteProblems, parseBuiltinModelResidencyJson } from "../models/residency";
import { parseGptLiveResidencyJson } from "../realtime-model-capabilities";
import { SANDBOX_REQUIRED_ENV, assertSandboxBackendNotRetired } from "../sandbox/backends";
import { unownedSandboxCreateIssue } from "../sandbox/compute-policy";
import { computeLargeSizeConfigured } from "../sandbox/compute-shapes";
import { isDigestPinnedModalDesktopImage } from "../sandbox/images";
import {
  effectiveSandboxDrainSnapshotTimeoutMs,
  effectiveSandboxLifecycle,
  sandboxArchiveCaptureTimeoutMs,
} from "../sandbox/lifecycle";
import {
  SANDBOX_DEADLINE_COMMAND_STOP_GRACE_MS,
  SANDBOX_LIFECYCLE_RETRY_HANDOFF_GRACE_MS,
  SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS,
} from "../sandbox/lifecycle-bounds";
import {
  parseExposedPorts,
  sandboxEnvironmentVariableNames,
  sandboxLifecycleHookIds,
} from "../sandbox/manifest-environment";
import { parseSandboxPlanLimitsJson } from "../sandbox/plan-limits";
import { parseSandboxWarmRateJson } from "../sandbox/warm-rates";
import {
  parseSideFeatureResidencyJson,
  sideFeatureResidencyDeclarationWarnings,
} from "../side-feature-residency";
import { SPEECH_TO_TEXT_PROVIDER_IDS } from "../voice/input-providers";
import { computeSettingsIssues } from "./compute-gateway";
import { parseConnectResultPageTextJson } from "./connect-pages";
import { DEFAULT_MANAGED_EMAIL_FROM } from "./default-values";
import { SMTP_DELIVERY_ENV_NAMES, resolveSmtpDeliverySettings } from "./email";
import { environmentValue, optionalEnvironmentValue, splitCsv } from "./env-values";
import { environmentsEncryptionKeyBytes } from "./environment-access";
import { parseIntegrationsOauthClientsJson, parseSocialOauthClientsJson } from "./oauth-clients";
import { validateObjectStorageSettings } from "./object-storage";
import {
  interactionViewerOriginEntries,
  landingOriginEntries,
  localAllowedOriginEntries,
  trustedProxyCidrEntries,
} from "./origins";
import {
  canonicalPublicOrigin,
  personalGitHubOAuthCallbackUrl,
  personalGitHubOAuthScopes,
} from "./personal-github";
import { warnedSideFeatureResidency } from "./retired-switches";
import type { Settings } from "./schema";
import { resolveStreamTokenSecret, signingSecretRotationIssues } from "./signing-secrets";
import { temporalConnectionOptions } from "./temporal";

let warnedPersonalGitHubOAuthScopes = false;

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

export function validateSettings(
  settings: Settings,
  source: NodeJS.ProcessEnv = process.env,
): void {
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
  const retiredTrustedProxyHops = environmentValue(
    "OPENGENI_MCP_OAUTH_TRUSTED_PROXY_HOPS",
    source,
  )?.trim();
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
  if (settings.claudeCodeEngineEnabled) {
    if (
      !settings.claudeSubscriptionEnabled ||
      !settings.localEnginesUrl ||
      !settings.localEnginesKey
    )
      throw new Error(
        "Claude Code requires OPENGENI_CLAUDE_SUBSCRIPTION_ENABLED, OPENGENI_LOCAL_ENGINES_URL and OPENGENI_LOCAL_ENGINES_KEY",
      );
  }
  if (settings.cursorSubscriptionEnabled) {
    if (!settings.localEnginesUrl || !settings.localEnginesKey) {
      throw new Error(
        "Cursor subscriptions require OPENGENI_LOCAL_ENGINES_URL and OPENGENI_LOCAL_ENGINES_KEY",
      );
    }
    if (settings.productAccessMode !== "managed" || !settings.environmentsEncryptionKey) {
      throw new Error(
        "Cursor subscriptions require managed mode and OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY",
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
  // Only local access is limited to one organization: configured access takes a
  // host's signed tokens and organization keys, and managed access has sign-ups.
  if (
    settings.azureOpenaiDeploymentIdentityEnabled &&
    settings.productAccessMode !== "local" &&
    !settings.azureOpenaiDeploymentIdentityAllowedResources
  ) {
    throw new Error(
      "OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED=true needs OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES when more than one organization can connect " +
        `(OPENGENI_PRODUCT_ACCESS_MODE=${settings.productAccessMode}). Set it to the Azure OpenAI resource names organizations may use as this deployment's identity, separated by commas (contoso-ai for contoso-ai.openai.azure.com), ` +
        "or to * to let every organization use every resource the identity can reach",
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
