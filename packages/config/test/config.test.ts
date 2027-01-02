import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, spyOn, test } from "bun:test";
import {
  McpServerConnectionRef as ContractMcpServerConnectionRef,
  SandboxBackend,
} from "@opengeni/contracts";
import {
  DEFAULT_MODAL_IMAGE_REF,
  personalGitHubOAuthScopes,
  personalGitHubOffersWorkflowScope,
  DEFAULT_SANDBOX_PLAN_LIMITS,
  modalSandboxResourceBounds,
  sandboxPlanLimitForStanding,
  sandboxPlanLimitTier,
  parseSandboxPlanLimitsJson,
  sandboxResourceClassForPlanTier,
  sandboxPlanLimits,
  sandboxPlanTierUnpaid,
  settingsForSandboxPlanTier,
  FIRST_PARTY_MCP_CALL_TIMEOUT_MS,
  FIRST_PARTY_MCP_SETUP_TIMEOUT_MS,
  DEFAULT_GOAL_IDLE_BACKOFF_MAX_MS,
  DEFAULT_GOAL_IDLE_BACKOFF_MS,
  collectGitIdentityEnvironment,
  configuredEntitlements,
  collectSandboxEnvironment,
  effectiveSandboxDrainProviderSnapshotTimeoutMs,
  effectiveSandboxLifecycle,
  effectiveModalIdleTimeoutSeconds,
  configuredStaticUsageLimits,
  configuredAllowedModels,
  configuredAllowedReasoningEfforts,
  environmentsEncryptionKeyBytes,
  getSettings,
  managedEmailSenderAddress,
  resolveSmtpDeliverySettings,
  retiredDeploymentSwitchNames,
  RETIRED_OPENSANDBOX_BACKEND_MESSAGE,
  assertUpgradeWorkloadsSandboxBackendNotRetired,
  currentSandboxBackendFor,
  sandboxBackendServed,
  withCurrentSandboxBackend,
  interactionViewerOriginEntries,
  calculateVoiceInputCost,
  defaultVoiceInputPricing,
  parseStaticEntitlementsJson,
  parseStaticUsageLimitsJson,
  parseMcpServers,
  McpServerConnectionRefSchema,
  requiredSandboxEnvForBackend,
  computeGatewayConfigured,
  computeSettingsIssues,
  computeSandboxShape,
  computeSandboxFallbackShape,
  computeLargeSizeIssues,
  largeSandboxRequest,
  sandboxSizeOffered,
  sandboxShapeWarmRateFactor,
  sandboxSizeWarmRateFactor,
  settingsForSandboxSize,
  resolveStreamTokenSecret,
  retryStartupDependency,
  SANDBOX_REQUIRED_ENV,
  sandboxArchiveCaptureTimeoutMs,
  sandboxLifecycleTransitionWaitMs,
  sandboxEnvironmentVariableNames,
  sandboxLifecycleHookIds,
  stableSandboxEnvironmentForRun,
  startupRetryOptions,
  streamTokenDegraded,
  temporalConnectionOptions,
  trustedProxyCidrEntries,
} from "../src";

describe(".env.example", () => {
  test("shell-sources and validates with the stock example values", () => {
    const envPath = fileURLToPath(new URL("../../../.env.example", import.meta.url));
    const source = spawnSync("bash", ["-c", 'set -a; . "$1"; env -0', "bash", envPath], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    if (source.status !== 0) {
      throw new Error(`.env.example failed to source:\n${source.stderr}`);
    }

    const sourcedEnv: NodeJS.ProcessEnv = {};
    for (const entry of source.stdout.split("\0")) {
      if (!entry) {
        continue;
      }
      const equals = entry.indexOf("=");
      if (equals <= 0) {
        continue;
      }
      sourcedEnv[entry.slice(0, equals)] = entry.slice(equals + 1);
    }

    expect(() => withEnv(sourcedEnv, () => getSettings())).not.toThrow();
  });
});

test("interaction viewer origins use a separate exact-origin deployment setting", () => {
  expect(interactionViewerOriginEntries(undefined)).toEqual([]);
  const raw = "https://app.example.test, http://127.0.0.1:5173";
  const settings = withEnv({ OPENGENI_INTERACTION_VIEWER_ORIGINS: raw }, () => getSettings());
  expect(interactionViewerOriginEntries(settings.interactionViewerOrigins)).toEqual([
    "https://app.example.test",
    "http://127.0.0.1:5173",
  ]);
  expect(new RegExp(settings.corsAllowOriginRegex).test("https://app.example.test")).toBe(false);
  for (const invalid of ["null", "*", "https://*.example.test", "https://app.example.test/path"]) {
    expect(() => interactionViewerOriginEntries(invalid)).toThrow(
      "OPENGENI_INTERACTION_VIEWER_ORIGINS",
    );
  }
});

describe("outbound lookup settings", () => {
  test("both lookups stay on unless the operator turns them off", () => {
    const defaults = withEnv({}, () => getSettings());
    expect(defaults.mcpRegistryDiscoveryEnabled).toBe(true);
    expect(defaults.desktopReleaseLookupEnabled).toBe(true);

    const off = withEnv(
      {
        OPENGENI_MCP_REGISTRY_DISCOVERY_ENABLED: "false",
        OPENGENI_DESKTOP_RELEASE_LOOKUP_ENABLED: "false",
      },
      () => getSettings(),
    );
    expect(off.mcpRegistryDiscoveryEnabled).toBe(false);
    expect(off.desktopReleaseLookupEnabled).toBe(false);
  });

  test("a value that is not a boolean stops the boot", () => {
    for (const name of [
      "OPENGENI_MCP_REGISTRY_DISCOVERY_ENABLED",
      "OPENGENI_DESKTOP_RELEASE_LOOKUP_ENABLED",
    ]) {
      expect(() => withEnv({ [name]: "sometimes" }, () => getSettings())).toThrow();
    }
  });
});

describe("API use of connected subscriptions", () => {
  test("is off unless the operator sets OPENGENI_API_CONNECTED_SUBSCRIPTIONS_ENABLED", () => {
    expect(withEnv({}, () => getSettings()).apiConnectedSubscriptionsEnabled).toBe(false);
    expect(
      withEnv({ OPENGENI_API_CONNECTED_SUBSCRIPTIONS_ENABLED: "true" }, () => getSettings())
        .apiConnectedSubscriptionsEnabled,
    ).toBe(true);
    expect(
      withEnv({ OPENGENI_API_CONNECTED_SUBSCRIPTIONS_ENABLED: "false" }, () => getSettings())
        .apiConnectedSubscriptionsEnabled,
    ).toBe(false);
  });
});

describe("public Skill sources and remote image settings", () => {
  const NAMES = {
    OPENGENI_PUBLIC_SKILL_SOURCES_ENABLED: "publicSkillSourcesEnabled",
    OPENGENI_REMOTE_IMAGE_FETCH_ENABLED: "remoteImageFetchEnabled",
  } as const;

  test("both stay on unless the operator turns them off", () => {
    const defaults = withEnv({}, () => getSettings());
    for (const key of Object.values(NAMES)) expect(defaults[key]).toBe(true);
    for (const [name, key] of Object.entries(NAMES) as Array<
      [keyof typeof NAMES, (typeof NAMES)[keyof typeof NAMES]]
    >) {
      const off = withEnv({ [name]: "false" }, () => getSettings());
      expect(off[key]).toBe(false);
      // Each switch is independent of the other.
      for (const other of Object.values(NAMES)) if (other !== key) expect(off[other]).toBe(true);
    }
  });

  test("a value that is not a boolean stops the boot", () => {
    for (const name of Object.keys(NAMES)) {
      expect(() => withEnv({ [name]: "sometimes" }, () => getSettings())).toThrow();
    }
  });
});

describe("recording transcription settings", () => {
  const endpoint = "https://speech.example.cognitiveservices.azure.com";

  test("reads the deployment's Azure Speech account and its Entra identity", () => {
    const settings = withEnv(
      {
        OPENGENI_RECORDING_AZURE_SPEECH_ENDPOINT: endpoint,
        AZURE_TENANT_ID: "tenant",
        AZURE_CLIENT_ID: "client",
        AZURE_FEDERATED_TOKEN_FILE: "/var/run/secrets/azure/tokens/azure-identity-token",
        AZURE_AUTHORITY_HOST: "https://login.microsoftonline.com/",
      },
      () => getSettings(),
    );
    expect(settings.recordingAzureSpeechEndpoint).toBe(endpoint);
    expect(settings.azureTenantId).toBe("tenant");
    expect(settings.azureFederatedTokenFile).toBe(
      "/var/run/secrets/azure/tokens/azure-identity-token",
    );
  });

  test("refuses an account it can't sign in to, a path in the endpoint and an unknown default", () => {
    expect(() =>
      withEnv({ OPENGENI_RECORDING_AZURE_SPEECH_ENDPOINT: endpoint }, () => getSettings()),
    ).toThrow("OPENGENI_RECORDING_AZURE_SPEECH_API_KEY");
    expect(() =>
      withEnv(
        {
          OPENGENI_RECORDING_AZURE_SPEECH_ENDPOINT: `${endpoint}/speechtotext`,
          OPENGENI_RECORDING_AZURE_SPEECH_API_KEY: "key",
        },
        () => getSettings(),
      ),
    ).toThrow("HTTPS origin");
    expect(() =>
      withEnv(
        {
          OPENGENI_RECORDING_TRANSCRIPTION_DEFAULT: "azure-speech/MAI-Transcribe-2",
        },
        () => getSettings(),
      ),
    ).toThrow("OPENGENI_RECORDING_AZURE_SPEECH_ENDPOINT is not set");
    expect(() =>
      withEnv({ OPENGENI_RECORDING_TRANSCRIPTION_DEFAULT: "acme/model" }, () => getSettings()),
    ).toThrow("OPENGENI_RECORDING_TRANSCRIPTION_DEFAULT must name one of");
    expect(
      withEnv(
        {
          OPENGENI_RECORDING_AZURE_SPEECH_ENDPOINT: endpoint,
          OPENGENI_RECORDING_AZURE_SPEECH_API_KEY: "key",
          OPENGENI_RECORDING_TRANSCRIPTION_DEFAULT: "elevenlabs/scribe_v2",
        },
        () => getSettings(),
      ).recordingTranscriptionDefault,
    ).toBe("elevenlabs/scribe_v2");
  });

  test("turns Amazon Transcribe on with a region and checks its languages", () => {
    const settings = withEnv(
      {
        OPENGENI_AWS_TRANSCRIBE_REGION: "eu-west-1",
        OPENGENI_AWS_TRANSCRIBE_LANGUAGE_OPTIONS: "en-GB, no-NO",
        OPENGENI_SPEECH_TO_TEXT_PINNED: "aws-transcribe/transcribe",
      },
      () => getSettings(),
    );
    expect(settings.awsTranscribeRegion).toBe("eu-west-1");
    expect(settings.awsTranscribeLanguageOptions).toBe("en-GB, no-NO");
    expect(settings.speechToTextPinned).toBe("aws-transcribe/transcribe");
    expect(withEnv({}, () => getSettings()).awsTranscribeRegion).toBeUndefined();
    expect(() =>
      withEnv({ OPENGENI_AWS_TRANSCRIBE_REGION: "cn-north-1" }, () => getSettings()),
    ).toThrow("China regions are not supported");
    expect(() =>
      withEnv({ OPENGENI_AWS_TRANSCRIBE_REGION: "eu-west-1.evil.example" }, () => getSettings()),
    ).toThrow("must be an AWS region");
    for (const options of ["en-US", "en-US,en-GB", "english,german"]) {
      expect(() =>
        withEnv(
          {
            OPENGENI_AWS_TRANSCRIBE_REGION: "eu-west-1",
            OPENGENI_AWS_TRANSCRIBE_LANGUAGE_OPTIONS: options,
          },
          () => getSettings(),
        ),
      ).toThrow("OPENGENI_AWS_TRANSCRIBE_LANGUAGE_OPTIONS");
    }
    expect(() =>
      withEnv(
        { OPENGENI_RECORDING_LIVE_TRANSCRIPTION: "aws-transcribe/transcribe-streaming" },
        () => getSettings(),
      ),
    ).toThrow("OPENGENI_AWS_TRANSCRIBE_REGION is not set");
  });
});

describe("Knowledge indexing batch shape", () => {
  test("defaults keep one pass working under a chunk rate", () => {
    const settings = withEnv({}, () => getSettings());
    expect(settings.knowledgeIndexJobsPerRound).toBe(4);
    expect(settings.knowledgeIndexChunksPerRequest).toBe(32);
    expect(settings.knowledgeIndexPassBudgetMs).toBe(180_000);
    expect(settings.knowledgeIndexMaxChunksPerMinute).toBe(256);
  });

  test("accepts every bound, including the zero that turns a setting off", () => {
    const lowest = withEnv(
      {
        OPENGENI_KNOWLEDGE_INDEX_JOBS_PER_ROUND: "1",
        OPENGENI_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST: "1",
        OPENGENI_KNOWLEDGE_INDEX_PASS_BUDGET_MS: "0",
        OPENGENI_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE: "0",
      },
      () => getSettings(),
    );
    expect(lowest.knowledgeIndexJobsPerRound).toBe(1);
    expect(lowest.knowledgeIndexChunksPerRequest).toBe(1);
    expect(lowest.knowledgeIndexPassBudgetMs).toBe(0);
    expect(lowest.knowledgeIndexMaxChunksPerMinute).toBe(0);
    const highest = withEnv(
      {
        OPENGENI_KNOWLEDGE_INDEX_JOBS_PER_ROUND: "20",
        OPENGENI_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST: "64",
        OPENGENI_KNOWLEDGE_INDEX_PASS_BUDGET_MS: "240000",
        OPENGENI_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE: "1000000",
      },
      () => getSettings(),
    );
    expect(highest.knowledgeIndexJobsPerRound).toBe(20);
    expect(highest.knowledgeIndexChunksPerRequest).toBe(64);
    expect(highest.knowledgeIndexPassBudgetMs).toBe(240_000);
    expect(highest.knowledgeIndexMaxChunksPerMinute).toBe(1_000_000);
  });

  test("refuses a value the claim, the embedding request or the activity timeout cannot honor", () => {
    for (const [name, value, range] of [
      // The claim function takes at most 20 jobs.
      ["OPENGENI_KNOWLEDGE_INDEX_JOBS_PER_ROUND", "21", "1 to 20"],
      ["OPENGENI_KNOWLEDGE_INDEX_JOBS_PER_ROUND", "0", "1 to 20"],
      // One append stores at most 64 chunks.
      ["OPENGENI_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST", "65", "1 to 64"],
      ["OPENGENI_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST", "0", "1 to 64"],
      // The budget stays a minute inside the five-minute activity timeout.
      ["OPENGENI_KNOWLEDGE_INDEX_PASS_BUDGET_MS", "240001", "0 to 240000"],
      ["OPENGENI_KNOWLEDGE_INDEX_PASS_BUDGET_MS", "-1", "0 to 240000"],
      ["OPENGENI_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE", "1000001", "0 to 1000000"],
      ["OPENGENI_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE", "2.5", "0 to 1000000"],
      ["OPENGENI_KNOWLEDGE_INDEX_JOBS_PER_ROUND", "many", "1 to 20"],
    ] as const) {
      expect(() => withEnv({ [name]: value }, () => getSettings())).toThrow(
        `${name} must be a whole number from ${range}`,
      );
    }
  });
});

describe("optional resource credits and verified signup trial", () => {
  test("keeps every new charge and grant off by default", () => {
    const settings = withEnv({}, () => getSettings());
    expect(settings.verifiedSignupTrialCreditsEnabled).toBe(false);
    expect(settings.sandboxWarmBillingMode).toBe("usage_only");
    expect(settings.documentEmbeddingBillingMode).toBe("usage_only");
    expect(settings.documentEmbeddingRateMicrosPerMillionBytes).toBe(0);
  });

  test("requires an explicit positive commercial embedding tariff for paid OpenAI mode", () => {
    expect(() =>
      withEnv({ OPENGENI_DOCUMENT_EMBEDDING_BILLING_MODE: "credits" }, () => getSettings()),
    ).toThrow("OPENGENI_DOCUMENT_EMBEDDING_RATE_MICROS_PER_MILLION_BYTES");
    const settings = withEnv(
      {
        OPENGENI_DOCUMENT_EMBEDDING_BILLING_MODE: "credits",
        OPENGENI_DOCUMENT_EMBEDDING_RATE_MICROS_PER_MILLION_BYTES: "1200",
        OPENGENI_DOCUMENT_EMBEDDING_CREDITS_ACTIVATED_AT: "2026-09-23T00:00:00Z",
        OPENGENI_SANDBOX_WARM_BILLING_MODE: "shadow",
        OPENGENI_VERIFIED_SIGNUP_TRIAL_CREDITS_ENABLED: "true",
      },
      () => getSettings(),
    );
    expect(settings.documentEmbeddingRateMicrosPerMillionBytes).toBe(1200);
    expect(settings.documentEmbeddingCreditsActivatedAt).toBe("2026-09-23T00:00:00Z");
    expect(settings.sandboxWarmBillingMode).toBe("shadow");
    expect(settings.verifiedSignupTrialCreditsEnabled).toBe(true);
  });
  test("rejects paid embedding activation without a cutover timestamp", () => {
    expect(() =>
      withEnv(
        {
          OPENGENI_DOCUMENT_EMBEDDING_BILLING_MODE: "credits",
          OPENGENI_DOCUMENT_EMBEDDING_RATE_MICROS_PER_MILLION_BYTES: "1200",
        },
        () => getSettings(),
      ),
    ).toThrow("OPENGENI_DOCUMENT_EMBEDDING_CREDITS_ACTIVATED_AT");
  });
  test("rejects fractional warm tariffs only when customer debits are enabled", () => {
    const fractional = {
      OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON: '{"modal":0.5}',
    };
    expect(() =>
      withEnv({ ...fractional, OPENGENI_SANDBOX_WARM_BILLING_MODE: "shadow" }, () => getSettings()),
    ).not.toThrow();
    expect(() =>
      withEnv({ ...fractional, OPENGENI_SANDBOX_WARM_BILLING_MODE: "credits" }, () =>
        getSettings(),
      ),
    ).toThrow("paid rates must be safe integers");
  });
});

describe("deployment credit margin override", () => {
  test("is unset by default and accepts the inclusive basis-point range", () => {
    expect(withEnv({}, () => getSettings()).creditMarginBpsOverride).toBeUndefined();
    expect(
      withEnv({ OPENGENI_CREDIT_MARGIN_BPS_OVERRIDE: "0" }, () => getSettings())
        .creditMarginBpsOverride,
    ).toBe(0);
    expect(
      withEnv({ OPENGENI_CREDIT_MARGIN_BPS_OVERRIDE: "10000" }, () => getSettings())
        .creditMarginBpsOverride,
    ).toBe(10_000);
  });

  test("rejects non-integer and out-of-range margins", () => {
    for (const value of ["-1", "10001", "1.5", "not-a-number"]) {
      expect(() =>
        withEnv({ OPENGENI_CREDIT_MARGIN_BPS_OVERRIDE: value }, () => getSettings()),
      ).toThrow();
    }
  });

  test("overrides transcription list margins while preserving provider cost", () => {
    const pricing = defaultVoiceInputPricing["gpt-transcribe"]!;
    const usage = { kind: "duration" as const, seconds: 60 };
    const unset = withEnv({}, () => getSettings());
    const zero = withEnv({ OPENGENI_CREDIT_MARGIN_BPS_OVERRIDE: "0" }, () => getSettings());
    const nonDefault = withEnv({ OPENGENI_CREDIT_MARGIN_BPS_OVERRIDE: "1000" }, () =>
      getSettings(),
    );

    expect(calculateVoiceInputCost(pricing, usage)).toEqual({
      providerCostMicros: 4_500,
      creditCostMicros: 4_725,
    });
    expect(calculateVoiceInputCost(pricing, usage, zero.creditMarginBpsOverride)).toEqual({
      providerCostMicros: 4_500,
      creditCostMicros: 4_500,
    });
    expect(calculateVoiceInputCost(pricing, usage, nonDefault.creditMarginBpsOverride)).toEqual({
      providerCostMicros: 4_500,
      creditCostMicros: 4_950,
    });
    expect(unset.creditMarginBpsOverride).toBeUndefined();
  });
});

describe("usage allowance rolling activation", () => {
  test("defaults producers on in every environment", () => {
    // Every database this release runs on is past the 0977 baseline, which
    // includes the allowance migrations, so no older consumer can be running.
    for (const environment of ["local", "test", "production"]) {
      expect(
        withEnv({ OPENGENI_ENVIRONMENT: environment }, () => getSettings()).usageAllowancesEnabled,
      ).toBe(true);
    }
  });
  test("parses explicit activation and opt-out without boolean coercion", () => {
    for (const enabled of ["true", "1", "on"]) {
      expect(
        withEnv({ OPENGENI_USAGE_ALLOWANCES_ENABLED: enabled }, () => getSettings())
          .usageAllowancesEnabled,
      ).toBe(true);
    }
    for (const disabled of ["false", "0", "off"]) {
      expect(
        withEnv({ OPENGENI_USAGE_ALLOWANCES_ENABLED: disabled }, () => getSettings())
          .usageAllowancesEnabled,
      ).toBe(false);
    }
    expect(() =>
      withEnv({ OPENGENI_USAGE_ALLOWANCES_ENABLED: "invalid" }, () => getSettings()),
    ).toThrow();
  });
});

describe("API request source settings", () => {
  test("ignores forwarded client addresses unless proxy hops are explicit", () => {
    expect(withEnv({}, () => getSettings()).apiTrustedProxyHops).toBe(0);
  });

  test("bounds explicit trusted proxy hops", () => {
    expect(
      withEnv({ OPENGENI_API_TRUSTED_PROXY_HOPS: "2" }, () => getSettings()).apiTrustedProxyHops,
    ).toBe(2);
    for (const invalid of ["17", "-1", "1.5", "one"]) {
      expect(() =>
        withEnv({ OPENGENI_API_TRUSTED_PROXY_HOPS: invalid }, () => getSettings()),
      ).toThrow();
    }
  });

  test("parses trusted proxy ranges and rejects malformed entries", () => {
    expect(trustedProxyCidrEntries(" 10.224.0.0/16, 2001:db8::/32 ,192.0.2.1,")).toEqual([
      { address: "10.224.0.0", prefix: 16, family: "ipv4" },
      { address: "2001:db8::", prefix: 32, family: "ipv6" },
      { address: "192.0.2.1", prefix: 32, family: "ipv4" },
    ]);
    for (const invalid of [
      "10.0.0.0/33",
      "10.0.0.0/",
      "10.0.0/8",
      "::/129",
      "proxy.local",
      "10.0.0.0/8x",
    ]) {
      expect(() => trustedProxyCidrEntries(invalid)).toThrow("OPENGENI_API_TRUSTED_PROXY_CIDRS");
    }
  });

  test("refuses the retired MCP-only hop setting instead of ignoring it", () => {
    for (const value of ["1", "2", " 1 "]) {
      expect(() =>
        withEnv({ OPENGENI_MCP_OAUTH_TRUSTED_PROXY_HOPS: value }, () => getSettings()),
      ).toThrow("renamed to OPENGENI_API_TRUSTED_PROXY_HOPS");
      expect(() =>
        withEnv(
          {
            OPENGENI_MCP_OAUTH_TRUSTED_PROXY_HOPS: value,
            OPENGENI_API_TRUSTED_PROXY_HOPS: "1",
          },
          () => getSettings(),
        ),
      ).toThrow("renamed to OPENGENI_API_TRUSTED_PROXY_HOPS");
    }
    // A leftover "0" from an older .env.example already means the default.
    for (const value of ["0", ""]) {
      expect(
        withEnv({ OPENGENI_MCP_OAUTH_TRUSTED_PROXY_HOPS: value }, () => getSettings())
          .apiTrustedProxyHops,
      ).toBe(0);
    }
  });

  test("requires a proxy hop count before trusting proxy ranges", () => {
    expect(() =>
      withEnv({ OPENGENI_API_TRUSTED_PROXY_CIDRS: "10.224.0.0/16" }, () => getSettings()),
    ).toThrow("requires OPENGENI_API_TRUSTED_PROXY_HOPS");
    expect(() =>
      withEnv(
        {
          OPENGENI_API_TRUSTED_PROXY_HOPS: "1",
          OPENGENI_API_TRUSTED_PROXY_CIDRS: "10.224.0.0/33",
        },
        () => getSettings(),
      ),
    ).toThrow("OPENGENI_API_TRUSTED_PROXY_CIDRS");
    expect(
      withEnv(
        {
          OPENGENI_API_TRUSTED_PROXY_HOPS: "1",
          OPENGENI_API_TRUSTED_PROXY_CIDRS: "10.224.0.0/16",
        },
        () => getSettings(),
      ).apiTrustedProxyCidrs,
    ).toBe("10.224.0.0/16");
  });
});

describe("MCP OAuth settings", () => {
  test("defaults off and requires a credential-free public origin when enabled", () => {
    const defaults = withEnv({}, () => getSettings());
    expect(defaults.mcpOauthEnabled).toBe(false);
    expect(() => withEnv({ OPENGENI_MCP_OAUTH_ENABLED: "true" }, () => getSettings())).toThrow(
      "OPENGENI_PUBLIC_BASE_URL",
    );
    expect(
      withEnv(
        {
          OPENGENI_MCP_OAUTH_ENABLED: "true",
          OPENGENI_PUBLIC_BASE_URL: "https://api.example.test",
        },
        () => getSettings(),
      ).mcpOauthEnabled,
    ).toBe(true);
  });

  test("requires HTTPS outside local and test", () => {
    expect(() =>
      withEnv(
        {
          OPENGENI_ENVIRONMENT: "production",
          OPENGENI_MCP_OAUTH_ENABLED: "true",
          OPENGENI_PUBLIC_BASE_URL: "http://api.example.test",
        },
        () => getSettings(),
      ),
    ).toThrow("must use https");
  });

  test("requires a product mode with a canonical current-human session", () => {
    expect(() =>
      withEnv(
        {
          OPENGENI_PRODUCT_ACCESS_MODE: "configured",
          OPENGENI_MCP_OAUTH_ENABLED: "true",
          OPENGENI_PUBLIC_BASE_URL: "https://api.example.test",
        },
        () => getSettings(),
      ),
    ).toThrow("requires managed or local product access mode");
  });
});

describe("goal continuation pacing settings", () => {
  test("defaults to the input-aware idle backoff schedule and cap", () => {
    const settings = withEnv({}, () => getSettings());
    expect(settings.goalIdleBackoffMs).toEqual([...DEFAULT_GOAL_IDLE_BACKOFF_MS]);
    expect(settings.goalIdleBackoffMaxMs).toBe(DEFAULT_GOAL_IDLE_BACKOFF_MAX_MS);
    expect(settings.goalMaxAutoContinuations).toBeUndefined();
  });

  test("parses a comma-separated schedule and an explicit ceiling", () => {
    const settings = withEnv(
      {
        OPENGENI_GOAL_IDLE_BACKOFF_MS: " 0, 5000 ,60000",
        OPENGENI_GOAL_IDLE_BACKOFF_MAX_MS: "60000",
      },
      () => getSettings(),
    );
    expect(settings.goalIdleBackoffMs).toEqual([0, 5_000, 60_000]);
    expect(settings.goalIdleBackoffMaxMs).toBe(60_000);
  });

  test("rejects malformed schedules and entries above the ceiling at boot", () => {
    expect(() =>
      withEnv({ OPENGENI_GOAL_IDLE_BACKOFF_MS: "3000,abc" }, () => getSettings()),
    ).toThrow();
    expect(() =>
      withEnv({ OPENGENI_GOAL_IDLE_BACKOFF_MS: "3000,-1" }, () => getSettings()),
    ).toThrow();
    expect(() => withEnv({ OPENGENI_GOAL_IDLE_BACKOFF_MS: "1.5" }, () => getSettings())).toThrow();
    expect(() =>
      withEnv(
        {
          OPENGENI_GOAL_IDLE_BACKOFF_MS: "3000,900000",
          OPENGENI_GOAL_IDLE_BACKOFF_MAX_MS: "600000",
        },
        () => getSettings(),
      ),
    ).toThrow(/OPENGENI_GOAL_IDLE_BACKOFF_MS entries must not exceed/);
    expect(() =>
      withEnv({ OPENGENI_GOAL_IDLE_BACKOFF_MAX_MS: "0" }, () => getSettings()),
    ).toThrow();
  });
});

describe("browser analytics configuration", () => {
  test("is disabled and consent-gated by default", () => {
    const settings = withEnv({}, () => getSettings());
    expect(settings.analyticsEnabled).toBe(false);
    expect(settings.analyticsConsentRequired).toBe(true);
    expect(settings.analyticsReoClientId).toBeUndefined();
  });

  test("stored command output redaction defaults off and parses the rollout flag", () => {
    expect(withEnv({}, () => getSettings()).storedCommandOutputRedactionEnabled).toBe(false);
    expect(
      withEnv({ OPENGENI_STORED_COMMAND_OUTPUT_REDACTION_ENABLED: "true" }, () => getSettings())
        .storedCommandOutputRedactionEnabled,
    ).toBe(true);
  });

  test("child lifecycle notices default on and parse the rollout flag", () => {
    expect(withEnv({}, () => getSettings()).childLifecycleNoticesEnabled).toBe(true);
    expect(
      withEnv({ OPENGENI_CHILD_LIFECYCLE_NOTICES_ENABLED: "true" }, () => getSettings())
        .childLifecycleNoticesEnabled,
    ).toBe(true);
    expect(
      withEnv({ OPENGENI_CHILD_LIFECYCLE_NOTICES_ENABLED: "false" }, () => getSettings())
        .childLifecycleNoticesEnabled,
    ).toBe(false);
  });

  test("idle context compaction defaults on and parses the opt-out", () => {
    expect(withEnv({}, () => getSettings()).idleContextCompactionEnabled).toBe(true);
    expect(
      withEnv({ OPENGENI_IDLE_CONTEXT_COMPACTION_ENABLED: "false" }, () => getSettings())
        .idleContextCompactionEnabled,
    ).toBe(false);
  });

  test("session usage limits producer flag defaults off and parses", () => {
    expect(withEnv({}, () => getSettings()).sessionUsageLimitsEnabled).toBe(false);
    expect(
      withEnv({ OPENGENI_SESSION_USAGE_LIMITS_ENABLED: "true" }, () => getSettings())
        .sessionUsageLimitsEnabled,
    ).toBe(true);
  });

  test("configured host MCP refs are rejected", () => {
    const mcpServers = JSON.stringify([
      {
        id: "host-tools",
        url: "https://host.example.test/mcp",
        connectionRef: {
          authoritySource: "host",
          connectionId: "opaque-host-binding",
          providerDomain: "host.example.test",
        },
      },
    ]);
    expect(() => withEnv({ OPENGENI_MCP_SERVERS: mcpServers }, () => getSettings())).toThrow(
      /host-owned connection refs are no longer supported/,
    );
  });

  test("Slack workspace routing defaults on and parses the rollout flag", () => {
    expect(withEnv({}, () => getSettings()).slackWorkspaceRoutingEnabled).toBe(true);
    expect(
      withEnv({ OPENGENI_SLACK_WORKSPACE_ROUTING_ENABLED: "false" }, () => getSettings())
        .slackWorkspaceRoutingEnabled,
    ).toBe(false);
    expect(
      withEnv({ OPENGENI_SLACK_WORKSPACE_ROUTING_ENABLED: "true" }, () => getSettings())
        .slackWorkspaceRoutingEnabled,
    ).toBe(true);
  });

  test("parses public provider identifiers without treating them as credentials", () => {
    const settings = withEnv(
      {
        OPENGENI_ANALYTICS_ENABLED: "true",
        OPENGENI_ANALYTICS_CONSENT_REQUIRED: "true",
        OPENGENI_ANALYTICS_REO_CLIENT_ID: "reo_client-1",
        OPENGENI_ANALYTICS_POSTHOG_PROJECT_KEY: "phc_test",
        OPENGENI_ANALYTICS_POSTHOG_HOST: "https://eu.i.posthog.com",
        OPENGENI_ANALYTICS_GA4_MEASUREMENT_ID: "G-ABC123",
      },
      () => getSettings(),
    );

    expect(settings.analyticsEnabled).toBe(true);
    expect(settings.analyticsReoClientId).toBe("reo_client-1");
    expect(settings.analyticsPosthogHost).toBe("https://eu.i.posthog.com");
    expect(settings.analyticsGa4MeasurementId).toBe("G-ABC123");
  });

  test("bounds public provider identifiers before exposing them to browsers", () => {
    expect(() =>
      withEnv({ OPENGENI_ANALYTICS_REO_CLIENT_ID: "r".repeat(129) }, () => getSettings()),
    ).toThrow();
    expect(() =>
      withEnv({ OPENGENI_ANALYTICS_POSTHOG_PROJECT_KEY: "p".repeat(257) }, () => getSettings()),
    ).toThrow();
    expect(() =>
      withEnv({ OPENGENI_ANALYTICS_GA4_MEASUREMENT_ID: `G-${"A".repeat(31)}` }, () =>
        getSettings(),
      ),
    ).toThrow();
  });
});

describe("console documentation link configuration", () => {
  test("defaults to the public Opengeni docs", () => {
    expect(withEnv({}, () => getSettings()).documentationUrl).toBe("https://docs.opengeni.ai");
  });

  test("accepts an operator-owned http(s) documentation URL", () => {
    expect(
      withEnv({ OPENGENI_DOCUMENTATION_URL: " https://docs.example.test/opengeni " }, () =>
        getSettings(),
      ).documentationUrl,
    ).toBe("https://docs.example.test/opengeni");
  });

  test("hides the link when set to none", () => {
    expect(
      withEnv({ OPENGENI_DOCUMENTATION_URL: "none" }, () => getSettings()).documentationUrl,
    ).toBeNull();
    expect(
      withEnv({ OPENGENI_DOCUMENTATION_URL: " None " }, () => getSettings()).documentationUrl,
    ).toBeNull();
  });

  test("rejects values a browser link must not follow", () => {
    for (const value of ["javascript:alert(1)", "ftp://docs.example.test", "docs", "false"]) {
      expect(() => withEnv({ OPENGENI_DOCUMENTATION_URL: value }, () => getSettings())).toThrow(
        "must be an absolute http(s) URL or none",
      );
    }
  });
});

describe("legal document links", () => {
  test("stay unset by default so self-hosted consoles show no operator policies", () => {
    const settings = withEnv({}, () => getSettings());
    expect(settings.legalPrivacyPolicyUrl).toBeUndefined();
    expect(settings.legalTermsOfServiceUrl).toBeUndefined();
    expect(settings.supportEmail).toBeUndefined();
  });

  test("parse an operator support address and reject a value that is not one", () => {
    expect(
      withEnv({ OPENGENI_SUPPORT_EMAIL: " support@opengeni.ai " }, () => getSettings())
        .supportEmail,
    ).toBe("support@opengeni.ai");
    for (const value of ["mailto:support@opengeni.ai", "support", "javascript:alert(1)"]) {
      expect(() => withEnv({ OPENGENI_SUPPORT_EMAIL: value }, () => getSettings())).toThrow();
    }
  });

  test("parse the optional data hosting and subprocessor declarations", () => {
    const unset = withEnv({}, () => getSettings());
    expect(unset.dataHostingLocation).toBeUndefined();
    expect(unset.legalSubprocessorsUrl).toBeUndefined();
    const settings = withEnv(
      {
        OPENGENI_DATA_HOSTING_LOCATION: " Microsoft Azure, North Europe (Ireland) ",
        OPENGENI_LEGAL_SUBPROCESSORS_URL: "https://opengeni.ai/privacy#sharing",
      },
      () => getSettings(),
    );
    expect(settings.dataHostingLocation).toBe("Microsoft Azure, North Europe (Ireland)");
    expect(settings.legalSubprocessorsUrl).toBe("https://opengeni.ai/privacy#sharing");
    expect(() =>
      withEnv({ OPENGENI_LEGAL_SUBPROCESSORS_URL: "javascript:alert(1)" }, () => getSettings()),
    ).toThrow();
  });

  test("parse configured http(s) links and reject anything a browser should not follow", () => {
    const settings = withEnv(
      {
        OPENGENI_LEGAL_PRIVACY_POLICY_URL: "https://opengeni.ai/privacy",
        OPENGENI_LEGAL_TERMS_OF_SERVICE_URL: "https://opengeni.ai/terms",
      },
      () => getSettings(),
    );
    expect(settings.legalPrivacyPolicyUrl).toBe("https://opengeni.ai/privacy");
    expect(settings.legalTermsOfServiceUrl).toBe("https://opengeni.ai/terms");
    expect(() =>
      withEnv({ OPENGENI_LEGAL_PRIVACY_POLICY_URL: "javascript:alert(1)" }, () => getSettings()),
    ).toThrow();
    expect(() =>
      withEnv({ OPENGENI_LEGAL_TERMS_OF_SERVICE_URL: "/terms" }, () => getSettings()),
    ).toThrow();
  });
});

describe("remote browser placement configuration", () => {
  test("keeps provider credentials optional and parses bounded launch policy", () => {
    const defaults = withEnv({}, () => getSettings());
    expect(defaults.browserbaseApiKey).toBeUndefined();
    expect(defaults.kernelApiKey).toBeUndefined();
    expect(defaults.kernelBrowserTimeoutSeconds).toBe(3_600);
    expect(defaults.kernelBrowserStealth).toBe(false);

    const configured = withEnv(
      {
        OPENGENI_BROWSERBASE_API_KEY: "bb-secret",
        OPENGENI_KERNEL_API_KEY: "kernel-secret",
        OPENGENI_KERNEL_ENDPOINT: "https://kernel.example.test",
        OPENGENI_KERNEL_BROWSER_TIMEOUT_SECONDS: "7200",
        OPENGENI_KERNEL_BROWSER_STEALTH: "true",
      },
      () => getSettings(),
    );
    expect(configured.browserbaseApiKey).toBe("bb-secret");
    expect(configured.kernelApiKey).toBe("kernel-secret");
    expect(configured.kernelEndpoint).toBe("https://kernel.example.test");
    expect(configured.kernelBrowserTimeoutSeconds).toBe(7_200);
    expect(configured.kernelBrowserStealth).toBe(true);
  });
});

describe("Codex progressive tool disclosure", () => {
  test("is enabled by default and supports an explicit emergency opt-out", () => {
    expect(withEnv({}, () => getSettings()).codexToolSearchEnabled).toBe(true);
    expect(
      withEnv({ OPENGENI_CODEX_TOOL_SEARCH_ENABLED: "false" }, () => getSettings())
        .codexToolSearchEnabled,
    ).toBe(false);
  });
});

describe("provider-neutral progressive tool disclosure", () => {
  test("decision inference is opt-in through an explicit configured model ID", () => {
    expect(withEnv({}, () => getSettings()).decisionModelId).toBeUndefined();
    expect(
      withEnv({ OPENGENI_DECISION_MODEL_ID: "provider/decision" }, () => getSettings())
        .decisionModelId,
    ).toBe("provider/decision");
  });
  test("is enabled by default and has an independent emergency opt-out", () => {
    expect(withEnv({}, () => getSettings()).lazyToolSearchEnabled).toBe(true);
    const settings = withEnv(
      {
        OPENGENI_LAZY_TOOL_SEARCH_ENABLED: "false",
        OPENGENI_CODEX_TOOL_SEARCH_ENABLED: "true",
      },
      () => getSettings(),
    );
    expect(settings.lazyToolSearchEnabled).toBe(false);
    expect(settings.codexToolSearchEnabled).toBe(true);
  });
});

describe("Google Drive integration settings", () => {
  test("ignores the removed native Drive and Atlassian source settings", () => {
    const settings = withEnv(
      {
        OPENGENI_GOOGLE_DRIVE_CLIENT_ID: "client.apps.googleusercontent.com",
        OPENGENI_GOOGLE_DRIVE_SYNC_MAX_BYTES: "1000",
        OPENGENI_GOOGLE_DRIVE_SYNC_MAX_FILE_BYTES: "1001",
        OPENGENI_GOOGLE_DRIVE_PROVIDER_RETRY_INITIAL_DELAY_MS: "5001",
        OPENGENI_ATLASSIAN_CLIENT_ID: "fixture-client",
      },
      () => getSettings(),
    );
    for (const key of [
      "googleDriveClientId",
      "googleDriveSyncMaxBytes",
      "googleDriveProviderRetryInitialDelayMs",
      "atlassianClientId",
    ])
      expect(Object.hasOwn(settings, key)).toBe(false);
  });

  test("loads the split localhost browser and API origins", () => {
    const settings = withEnv(
      {
        OPENGENI_ENVIRONMENT: "local",
        OPENGENI_INTEGRATIONS_ENABLED: "true",
        OPENGENI_PUBLIC_BASE_URL: "http://127.0.0.1:8000",
        OPENGENI_WEB_BASE_URL: "http://127.0.0.1:3000",
        OPENGENI_INTEGRATIONS_STATE_SECRET: "state-secret",
      },
      () => getSettings(),
    );
    expect(settings.publicBaseUrl).toBe("http://127.0.0.1:8000");
    expect(settings.webBaseUrl).toBe("http://127.0.0.1:3000");
  });

  test("loads a webhook address separate from the public address", () => {
    const separate = withEnv(
      {
        OPENGENI_PUBLIC_BASE_URL: "https://console.example.test",
        OPENGENI_WEBHOOK_BASE_URL: "https://hooks.example.test:8443",
      },
      () => getSettings(),
    );
    expect(separate.publicBaseUrl).toBe("https://console.example.test");
    expect(separate.webhookBaseUrl).toBe("https://hooks.example.test:8443");
    const same = withEnv({ OPENGENI_PUBLIC_BASE_URL: "https://console.example.test" }, () =>
      getSettings(),
    );
    expect(same.webhookBaseUrl).toBeUndefined();
  });
});

describe("managed auth new account sign-up switch", () => {
  test("defaults open and accepts an explicit pause", () => {
    expect(withEnv({}, () => getSettings()).managedAuthNewSignupsEnabled).toBe(true);
    expect(
      withEnv({ OPENGENI_MANAGED_AUTH_NEW_SIGNUPS_ENABLED: "false" }, () => getSettings())
        .managedAuthNewSignupsEnabled,
    ).toBe(false);
    expect(
      withEnv({ OPENGENI_MANAGED_AUTH_NEW_SIGNUPS_ENABLED: "true" }, () => getSettings())
        .managedAuthNewSignupsEnabled,
    ).toBe(true);
    expect(() =>
      withEnv({ OPENGENI_MANAGED_AUTH_NEW_SIGNUPS_ENABLED: "paused" }, () => getSettings()),
    ).toThrow();
  });
});

describe("managed auth browser session-set rollout", () => {
  test("remains default-off and accepts only the rolling compatibility modes", () => {
    expect(withEnv({}, () => getSettings()).managedAuthSessionSetMode).toBe("legacy");
    expect(
      withEnv({ OPENGENI_MANAGED_AUTH_SESSION_SET_MODE: "dual" }, () => getSettings())
        .managedAuthSessionSetMode,
    ).toBe("dual");
    expect(() =>
      withEnv({ OPENGENI_MANAGED_AUTH_SESSION_SET_MODE: "enabled" }, () => getSettings()),
    ).toThrow();
  });

  test("requires an HTTPS public authority outside local/test", () => {
    expect(() =>
      withEnv(
        {
          OPENGENI_ENVIRONMENT: "production",
          OPENGENI_PRODUCT_ACCESS_MODE: "managed",
          OPENGENI_PUBLIC_BASE_URL: "http://managed.example.test",
          OPENGENI_BETTER_AUTH_SECRET: "managed-better-auth-secret",
          OPENGENI_DELEGATION_SECRET: "managed-delegation-secret",
          OPENGENI_RESEND_API_KEY: "re_test",
          OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
          OPENGENI_MANAGED_AUTH_SESSION_SET_MODE: "dual",
        },
        () => getSettings(),
      ),
    ).toThrow(/must use https when browser session sets are enabled/);
  });
});

describe("organization setup email token transport rollout", () => {
  test("defaults to fragment links and requires the explicit query edge-sanitization gate", () => {
    expect(withEnv({}, () => getSettings()).organizationUserSetupEmailTokenTransport).toBe(
      "fragment",
    );
    expect(
      withEnv({}, () => getSettings()).organizationUserSetupQueryEdgeSanitizationConfirmed,
    ).toBe(false);
    expect(() =>
      withEnv({ OPENGENI_ORGANIZATION_USER_SETUP_EMAIL_TOKEN_TRANSPORT: "query" }, () =>
        getSettings(),
      ),
    ).toThrow(/QUERY_EDGE_SANITIZATION_CONFIRMED=true/);
    expect(
      withEnv(
        {
          OPENGENI_ORGANIZATION_USER_SETUP_EMAIL_TOKEN_TRANSPORT: "query",
          OPENGENI_ORGANIZATION_USER_SETUP_QUERY_EDGE_SANITIZATION_CONFIRMED: "true",
        },
        () => getSettings(),
      ).organizationUserSetupEmailTokenTransport,
    ).toBe("query");
    expect(() =>
      withEnv({ OPENGENI_ORGANIZATION_USER_SETUP_EMAIL_TOKEN_TRANSPORT: "enabled" }, () =>
        getSettings(),
      ),
    ).toThrow();
  });
});

describe("managed auth social providers", () => {
  test("Apple requires the complete key configuration and managed mode", () => {
    const apple = {
      OPENGENI_MANAGED_AUTH_APPLE_CLIENT_ID: "apple-services-id",
      OPENGENI_MANAGED_AUTH_APPLE_TEAM_ID: "team-id",
      OPENGENI_MANAGED_AUTH_APPLE_KEY_ID: "key-id",
      OPENGENI_MANAGED_AUTH_APPLE_PRIVATE_KEY: "fixture-private-key",
      OPENGENI_MANAGED_AUTH_APPLE_APP_BUNDLE_IDENTIFIER: "ai.example.app",
    };
    const managed = {
      OPENGENI_ENVIRONMENT: "test",
      OPENGENI_PRODUCT_ACCESS_MODE: "managed",
      OPENGENI_PUBLIC_BASE_URL: "https://app.example.test",
      OPENGENI_BETTER_AUTH_SECRET: "better-auth-secret",
      OPENGENI_DELEGATION_SECRET: "delegation-secret",
    };
    expect(withEnv({ ...managed, ...apple }, () => getSettings())).toMatchObject({
      managedAuthAppleClientId: "apple-services-id",
      managedAuthAppleTeamId: "team-id",
      managedAuthAppleKeyId: "key-id",
      managedAuthApplePrivateKey: "fixture-private-key",
      managedAuthAppleAppBundleIdentifier: "ai.example.app",
    });
    expect(() =>
      withEnv({ ...managed, ...apple, OPENGENI_MANAGED_AUTH_APPLE_KEY_ID: undefined }, () =>
        getSettings(),
      ),
    ).toThrow(/MANAGED_AUTH_APPLE_.*must be configured together/);
    expect(() => withEnv(apple, () => getSettings())).toThrow(/PRODUCT_ACCESS_MODE=managed/);
  });
  test("Microsoft takes a certificate or a client secret, in managed mode", () => {
    const managed = {
      OPENGENI_ENVIRONMENT: "test",
      OPENGENI_PRODUCT_ACCESS_MODE: "managed",
      OPENGENI_PUBLIC_BASE_URL: "https://app.example.test",
      OPENGENI_BETTER_AUTH_SECRET: "better-auth-secret",
      OPENGENI_DELEGATION_SECRET: "delegation-secret",
    };
    const certificate = {
      OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_ID: "microsoft-client",
      OPENGENI_MANAGED_AUTH_MICROSOFT_PRIVATE_KEY: "fixture-private-key",
      OPENGENI_MANAGED_AUTH_MICROSOFT_CERTIFICATE_THUMBPRINT: "ab".repeat(32),
    };
    expect(withEnv({ ...managed, ...certificate }, () => getSettings())).toMatchObject({
      managedAuthMicrosoftClientId: "microsoft-client",
      managedAuthMicrosoftPrivateKey: "fixture-private-key",
      managedAuthMicrosoftCertificateThumbprint: "ab".repeat(32),
    });
    expect(
      withEnv(
        {
          ...managed,
          OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_ID: "microsoft-client",
          OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_SECRET: "microsoft-secret",
        },
        () => getSettings(),
      ),
    ).toMatchObject({ managedAuthMicrosoftClientSecret: "microsoft-secret" });
    for (const broken of [
      {
        ...certificate,
        OPENGENI_MANAGED_AUTH_MICROSOFT_CERTIFICATE_THUMBPRINT: undefined,
      },
      { ...certificate, OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_SECRET: "both" },
      { OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_ID: "microsoft-client" },
    ]) {
      expect(() => withEnv({ ...managed, ...broken }, () => getSettings())).toThrow(
        /MANAGED_AUTH_MICROSOFT_CLIENT_ID needs either/,
      );
    }
    expect(() => withEnv(certificate, () => getSettings())).toThrow(/PRODUCT_ACCESS_MODE=managed/);
  });
  test("Microsoft sign-in can be limited to one Entra tenant, and SSO offered to everyone", () => {
    const managed = {
      OPENGENI_ENVIRONMENT: "test",
      OPENGENI_PRODUCT_ACCESS_MODE: "managed",
      OPENGENI_PUBLIC_BASE_URL: "https://app.example.test",
      OPENGENI_BETTER_AUTH_SECRET: "better-auth-secret",
      OPENGENI_DELEGATION_SECRET: "delegation-secret",
      OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_ID: "microsoft-client",
      OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_SECRET: "microsoft-secret",
    };
    expect(withEnv(managed, () => getSettings())).toMatchObject({
      managedAuthMicrosoftTenantId: undefined,
      entraSsoForAllOrganizations: false,
    });
    expect(
      withEnv(
        {
          ...managed,
          OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID: " 017DCEE4-ABAB-4D45-9546-A26F65D15431 ",
          OPENGENI_ENTRA_SSO_FOR_ALL_ORGANIZATIONS: "true",
        },
        () => getSettings(),
      ),
    ).toMatchObject({
      managedAuthMicrosoftTenantId: "017dcee4-abab-4d45-9546-a26f65d15431",
      entraSsoForAllOrganizations: true,
    });
    expect(() =>
      withEnv(
        {
          ...managed,
          OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID: "contoso.com",
        },
        () => getSettings(),
      ),
    ).toThrow(/OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID must be the Entra tenant ID/);
  });
  test("the first-account setup code is optional and at least 16 characters", () => {
    const managed = {
      OPENGENI_ENVIRONMENT: "test",
      OPENGENI_PRODUCT_ACCESS_MODE: "managed",
      OPENGENI_PUBLIC_BASE_URL: "https://app.example.test",
      OPENGENI_BETTER_AUTH_SECRET: "better-auth-secret",
      OPENGENI_DELEGATION_SECRET: "delegation-secret",
    };
    expect(withEnv(managed, () => getSettings()).firstAccountSetupCode).toBeUndefined();
    expect(
      withEnv(
        {
          ...managed,
          OPENGENI_FIRST_ACCOUNT_SETUP_CODE: " 0123456789abcdef01234567 ",
        },
        () => getSettings(),
      ).firstAccountSetupCode,
    ).toBe("0123456789abcdef01234567");
    expect(() =>
      withEnv({ ...managed, OPENGENI_FIRST_ACCOUNT_SETUP_CODE: "short" }, () => getSettings()),
    ).toThrow(/OPENGENI_FIRST_ACCOUNT_SETUP_CODE must be at least 16 characters/);
  });
  test("loads independently configured Google and GitHub login clients", () => {
    expect(
      withEnv(
        {
          OPENGENI_ENVIRONMENT: "test",
          OPENGENI_PRODUCT_ACCESS_MODE: "managed",
          OPENGENI_PUBLIC_BASE_URL: "https://app.opengeni.test",
          OPENGENI_BETTER_AUTH_SECRET: "better-auth-secret",
          OPENGENI_DELEGATION_SECRET: "delegation-secret",
          OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_ID: "google-login.apps.googleusercontent.com",
          OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_SECRET: "google-login-secret",
          OPENGENI_MANAGED_AUTH_GITHUB_CLIENT_ID: "github-login-client",
          OPENGENI_MANAGED_AUTH_GITHUB_CLIENT_SECRET: "github-login-secret",
        },
        () => getSettings(),
      ),
    ).toMatchObject({
      managedAuthGoogleClientId: "google-login.apps.googleusercontent.com",
      managedAuthGoogleClientSecret: "google-login-secret",
      managedAuthGithubClientId: "github-login-client",
      managedAuthGithubClientSecret: "github-login-secret",
    });
  });

  test("rejects either provider when only one credential half is configured", () => {
    expect(() =>
      withEnv({ OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_ID: "google-login" }, () => getSettings()),
    ).toThrow(/MANAGED_AUTH_GOOGLE_CLIENT_ID.*MANAGED_AUTH_GOOGLE_CLIENT_SECRET/);
    expect(() =>
      withEnv({ OPENGENI_MANAGED_AUTH_GITHUB_CLIENT_SECRET: "github-secret" }, () => getSettings()),
    ).toThrow(/MANAGED_AUTH_GITHUB_CLIENT_ID.*MANAGED_AUTH_GITHUB_CLIENT_SECRET/);
  });

  test("requires managed mode and an exact environment origin", () => {
    const credentials = {
      OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_ID: "google-login.apps.googleusercontent.com",
      OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_SECRET: "google-login-secret",
    };
    expect(() => withEnv(credentials, () => getSettings())).toThrow(/PRODUCT_ACCESS_MODE=managed/);
    expect(() =>
      withEnv(
        {
          ...credentials,
          OPENGENI_ENVIRONMENT: "test",
          OPENGENI_PRODUCT_ACCESS_MODE: "managed",
          OPENGENI_PUBLIC_BASE_URL: "https://app.opengeni.test/a-path",
          OPENGENI_BETTER_AUTH_SECRET: "better-auth-secret",
          OPENGENI_DELEGATION_SECRET: "delegation-secret",
        },
        () => getSettings(),
      ),
    ).toThrow(/credential-free HTTP\(S\) origin/);
  });

  test("requires HTTPS for social login outside local and test", () => {
    expect(() =>
      withEnv(
        {
          OPENGENI_ENVIRONMENT: "production",
          OPENGENI_PRODUCT_ACCESS_MODE: "managed",
          OPENGENI_PUBLIC_BASE_URL: "http://app.opengeni.test",
          OPENGENI_BETTER_AUTH_SECRET: "better-auth-secret",
          OPENGENI_DELEGATION_SECRET: "delegation-secret",
          OPENGENI_RESEND_API_KEY: "re_test",
          OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
          OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_ID: "google-login.apps.googleusercontent.com",
          OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_SECRET: "google-login-secret",
        },
        () => getSettings(),
      ),
    ).toThrow(/must use https when managed social authentication is configured/);
  });
});

describe("personal GitHub OAuth settings", () => {
  const enabled = {
    OPENGENI_ENVIRONMENT: "test",
    OPENGENI_PRODUCT_ACCESS_MODE: "managed",
    OPENGENI_PUBLIC_BASE_URL: "https://api.staging.example.test",
    OPENGENI_BETTER_AUTH_SECRET: "better-auth-secret",
    OPENGENI_DELEGATION_SECRET: "delegation-secret",
    OPENGENI_INTEGRATIONS_ENABLED: "true",
    OPENGENI_INTEGRATIONS_STATE_SECRET: "oauth-state-secret",
    OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    OPENGENI_GITHUB_REST_MCP_ENABLED: "true",
    OPENGENI_GITHUB_PERSONAL_OAUTH_ENABLED: "true",
    OPENGENI_GITHUB_PERSONAL_OAUTH_CLIENT_ID: "personal-client-staging",
    OPENGENI_GITHUB_PERSONAL_OAUTH_CLIENT_SECRET: "personal-client-secret",
  };

  test("is disabled by default and loads a separate managed client when enabled", () => {
    expect(withEnv({}, () => getSettings()).githubRestMcpEnabled).toBe(false);
    expect(withEnv({}, () => getSettings()).githubPersonalOauthEnabled).toBe(false);
    expect(withEnv({}, () => getSettings()).githubPersonalAllRepositoriesEnabled).toBe(false);
    expect(
      withEnv(
        {
          ...enabled,
          OPENGENI_GITHUB_PERSONAL_ALL_REPOSITORIES_ENABLED: "true",
        },
        () => getSettings(),
      ).githubPersonalAllRepositoriesEnabled,
    ).toBe(true);
    expect(withEnv({}, () => getSettings()).githubPersonalPartialAccessEnabled).toBe(false);
    expect(
      withEnv({ ...enabled, OPENGENI_GITHUB_PERSONAL_PARTIAL_ACCESS_ENABLED: "true" }, () =>
        getSettings(),
      ).githubPersonalPartialAccessEnabled,
    ).toBe(true);
    expect(withEnv(enabled, () => getSettings())).toMatchObject({
      githubRestMcpEnabled: true,
      githubPersonalOauthEnabled: true,
      githubPersonalOauthClientId: "personal-client-staging",
      githubPersonalOauthClientSecret: "personal-client-secret",
    });
  });

  test("requires the personal client id and secret together", () => {
    expect(() =>
      withEnv({ OPENGENI_GITHUB_PERSONAL_OAUTH_CLIENT_ID: "personal-client" }, () => getSettings()),
    ).toThrow(/must be configured together/);
  });

  test("asks Your GitHub for repo and workflow by default, and allows only those", () => {
    const defaults = withEnv(enabled, () => getSettings());
    expect(defaults.githubPersonalOauthScopes).toBe("repo workflow");
    expect(personalGitHubOAuthScopes(defaults)).toEqual(["repo", "workflow"]);
    expect(
      personalGitHubOAuthScopes(
        withEnv({ ...enabled, OPENGENI_GITHUB_PERSONAL_OAUTH_SCOPES: "repo" }, () => getSettings()),
      ),
    ).toEqual(["repo"]);
    expect(
      personalGitHubOAuthScopes(
        withEnv(
          {
            ...enabled,
            OPENGENI_GITHUB_PERSONAL_OAUTH_SCOPES: "workflow,repo",
          },
          () => getSettings(),
        ),
      ),
    ).toEqual(["repo", "workflow"]);
    expect(personalGitHubOffersWorkflowScope(defaults)).toBe(true);
    // An invalid value doesn't stop the deployment; it asks for repo alone.
    for (const scopes of ["workflow", "repo admin:org", "public_repo"]) {
      const settings = withEnv({ ...enabled, OPENGENI_GITHUB_PERSONAL_OAUTH_SCOPES: scopes }, () =>
        getSettings(),
      );
      expect(personalGitHubOAuthScopes(settings)).toBeNull();
      expect(personalGitHubOffersWorkflowScope(settings)).toBe(false);
    }
  });

  test("supports local mode and requires integrations, signing, encryption, and a distinct client", () => {
    expect(
      withEnv({ ...enabled, OPENGENI_PRODUCT_ACCESS_MODE: "local" }, () => getSettings()),
    ).toMatchObject({
      productAccessMode: "local",
      githubPersonalOauthEnabled: true,
    });
    expect(() =>
      withEnv({ ...enabled, OPENGENI_INTEGRATIONS_ENABLED: "false" }, () => getSettings()),
    ).toThrow(/OPENGENI_INTEGRATIONS_ENABLED=true/);
    expect(() =>
      withEnv({ ...enabled, OPENGENI_INTEGRATIONS_STATE_SECRET: "" }, () => getSettings()),
    ).toThrow(/OPENGENI_INTEGRATIONS_STATE_SECRET/);
    expect(() =>
      withEnv({ ...enabled, OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY: "" }, () => getSettings()),
    ).toThrow(/OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY/);
    expect(() =>
      withEnv(
        {
          ...enabled,
          OPENGENI_GITHUB_CLIENT_ID: "personal-client-staging",
        },
        () => getSettings(),
      ),
    ).toThrow(/different OAuth App client/);
  });

  test("rejects non-origin and insecure production callback bases", () => {
    expect(() =>
      withEnv(
        {
          ...enabled,
          OPENGENI_PUBLIC_BASE_URL: "https://api.example.test/path",
        },
        () => getSettings(),
      ),
    ).toThrow(/credential-free origin/);
    expect(() =>
      withEnv(
        {
          ...enabled,
          OPENGENI_ENVIRONMENT: "production",
          OPENGENI_PUBLIC_BASE_URL: "http://api.example.test",
          OPENGENI_RESEND_API_KEY: "re_test",
        },
        () => getSettings(),
      ),
    ).toThrow(/must use https/);
  });
});

describe("Opengeni Slack interaction settings", () => {
  const slackEnv = {
    OPENGENI_ENVIRONMENT: "local",
    OPENGENI_PUBLIC_BASE_URL: "http://127.0.0.1:8000",
    OPENGENI_INTEGRATIONS_STATE_SECRET: "state-secret",
    OPENGENI_SLACK_CLIENT_ID: "slack-client-id",
    OPENGENI_SLACK_CLIENT_SECRET: "slack-client-secret",
    OPENGENI_SLACK_BOT_DISPLAY_NAME: "Opengeni Staging",
    OPENGENI_SLACK_COMMAND: "/opengeni-staging",
  };

  test("allows hosted Slack OAuth without enabling signed Slack interactions", () => {
    const settings = withEnv(slackEnv, () => getSettings());
    expect(settings.slackClientId).toBe("slack-client-id");
    expect(settings.slackClientSecret).toBe("slack-client-secret");
    expect(settings.slackSigningSecret).toBeUndefined();
    expect(settings.slackBotDisplayName).toBe("Opengeni Staging");
    expect(settings.slackCommand).toBe("/opengeni-staging");
  });

  test("loads the signing secret without projecting it into any public contract", () => {
    const settings = withEnv(
      { ...slackEnv, OPENGENI_SLACK_SIGNING_SECRET: "slack-signing-secret" },
      () => getSettings(),
    );
    expect(settings.slackSigningSecret).toBe("slack-signing-secret");
  });

  test("defaults and validates the signed Slack slash command", () => {
    expect(withEnv({}, () => getSettings()).slackBotDisplayName).toBe("Opengeni");
    expect(withEnv({}, () => getSettings()).slackCommand).toBe("/opengeni");
    expect(() =>
      withEnv({ OPENGENI_SLACK_BOT_DISPLAY_NAME: "Opengeni Preview" }, () => getSettings()),
    ).toThrow();
    expect(() => withEnv({ OPENGENI_SLACK_COMMAND: "/Opengeni" }, () => getSettings())).toThrow();
  });

  test("defaults the Teams app name and keeps it within Teams' short-name limit", () => {
    expect(withEnv({}, () => getSettings()).teamsAppName).toBe("Opengeni");
    expect(withEnv({ OPENGENI_TEAMS_APP_NAME: "" }, () => getSettings()).teamsAppName).toBe(
      "Opengeni",
    );
    expect(
      withEnv({ OPENGENI_TEAMS_APP_NAME: " Opengeni Assistant " }, () => getSettings())
        .teamsAppName,
    ).toBe("Opengeni Assistant");
    expect(() =>
      withEnv({ OPENGENI_TEAMS_APP_NAME: "x".repeat(31) }, () => getSettings()),
    ).toThrow();
  });
});

describe("Docker workspace materialization", () => {
  test("parses the optional shared workspace base directory", () => {
    expect(
      withEnv(
        {
          OPENGENI_DOCKER_WORKSPACE_BASE_DIR: "/var/lib/opengeni/docker-workspaces",
        },
        () => getSettings(),
      ).dockerWorkspaceBaseDir,
    ).toBe("/var/lib/opengeni/docker-workspaces");
  });
});

describe("agent stable release selection", () => {
  test("leaves the stable version to the build unless an operator pins an exact one", () => {
    // Unset, the API serves the agent release of its own source tree; a fixed
    // default here once kept every unconfigured deployment on an old release.
    expect(withEnv({}, () => getSettings()).agentStableVersion).toBeUndefined();
    expect(
      withEnv({ OPENGENI_AGENT_STABLE_VERSION: "1.4.2" }, () => getSettings()).agentStableVersion,
    ).toBe("1.4.2");
  });

  test("rejects moving labels, prereleases, and malformed versions", () => {
    for (const value of ["latest", "v1.2.3", "1.2", "1.2.3-rc.1", "01.2.3"]) {
      expect(() =>
        withEnv({ OPENGENI_AGENT_STABLE_VERSION: value }, () => getSettings()),
      ).toThrow();
    }
  });
});

describe("rig verification lease ownership rollout", () => {
  test("is default-off and parses explicit false and true without truthy-string coercion", () => {
    expect(withEnv({}, () => getSettings()).rigVerificationLeaseOwnershipEnabled).toBe(false);
    expect(
      withEnv({ OPENGENI_RIG_VERIFICATION_LEASE_OWNERSHIP_ENABLED: "false" }, () => getSettings())
        .rigVerificationLeaseOwnershipEnabled,
    ).toBe(false);
    expect(
      withEnv({ OPENGENI_RIG_VERIFICATION_LEASE_OWNERSHIP_ENABLED: "true" }, () => getSettings())
        .rigVerificationLeaseOwnershipEnabled,
    ).toBe(true);
  });
});

describe("retired deployment switches", () => {
  test.each([
    [
      "OPENGENI_ORGANIZATION_TENANCY_CANONICAL_ACTIVATION_ENABLED",
      "organizationTenancyCanonicalActivationEnabled",
    ],
    ["OPENGENI_INTEGRATIONS_OAUTH_SHORT_STATE_ENABLED", "integrationsOauthShortStateEnabled"],
    ["OPENGENI_AGENT_OP_STREAM_ENABLED", "agentOpStreamEnabled"],
    ["OPENGENI_VOICE_INPUT_RESUMABLE_ENABLED", "voiceInputResumableEnabled"],
    ["OPENGENI_WORK_DISCOVERY_ENABLED", "workDiscoveryEnabled"],
    ["OPENGENI_WORK_CLAIM_MUTATIONS_ENABLED", "workClaimMutationsEnabled"],
    ["OPENGENI_WORK_DISCOVERY_HUMAN_ADVISORIES_ENABLED", "workDiscoveryHumanAdvisoriesEnabled"],
    ["OPENGENI_WORK_DISCOVERY_AUTOMATIC_NUDGES_ENABLED", "workDiscoveryAutomaticNudgesEnabled"],
    ["OPENGENI_SUBSCRIPTION_CORE_SHADOW_ENABLED", "subscriptionCoreShadowEnabled"],
    ["OPENGENI_SUBSCRIPTION_CORE_SHADOW_TIMEOUT_MS", "subscriptionCoreShadowTimeoutMs"],
    ["OPENGENI_CODEX_FLEET_POLICY_SHADOW_ENABLED", "codexFleetPolicyShadowEnabled"],
    ["OPENGENI_VOICE_INPUT_CODEX_EXPERIMENTAL", "voiceInputCodexExperimentalEnabled"],
    ["OPENGENI_EXPERIMENT_SYSTEM_PROMPT_CACHE_SPLIT", "experimentSystemPromptCacheSplit"],
    ["OPENGENI_EXPERIMENT_CUT_POLLING", "experimentCutPolling"],
    ["OPENGENI_EXPERIMENT_OUTPUT_COST", "experimentOutputCost"],
    ["OPENGENI_EXPERIMENT_KNOWLEDGE_RETRIEVAL_GUIDANCE", "experimentKnowledgeRetrievalGuidance"],
    ["OPENGENI_GOOGLE_DRIVE_WORKSPACE_EVENTS_ENABLED", "googleDriveWorkspaceEventsEnabled"],
  ])(
    "%s is accepted and ignored for any value so existing deployments keep booting",
    (name, key) => {
      for (const value of [undefined, "false", "true", "0", "1", "not-a-boolean"]) {
        const settings = withEnv(value === undefined ? {} : { [name]: value }, () => getSettings());
        expect(settings).not.toHaveProperty(key);
      }
    },
  );

  test("each retired name warns exactly once; names past their notice period stay silent", () => {
    // A fresh process: the one-time warning state is per module instance.
    const names = retiredDeploymentSwitchNames();
    const expired = [
      "OPENGENI_ORGANIZATION_TENANCY_CANONICAL_ACTIVATION_ENABLED",
      "OPENGENI_INTEGRATIONS_OAUTH_SHORT_STATE_ENABLED",
    ];
    const script = [
      `const { getSettings } = await import(${JSON.stringify(fileURLToPath(new URL("../src/index.ts", import.meta.url)))});`,
      "const warnings = [];",
      "console.warn = (...args) => warnings.push(args.join(' '));",
      "getSettings();",
      "getSettings();",
      "process.stdout.write(JSON.stringify(warnings));",
    ].join("\n");
    const result = spawnSync(process.execPath, ["-e", script], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        ...Object.fromEntries([...names, ...expired].map((name) => [name, "true"])),
      },
    });
    expect(result.status).toBe(0);
    const warnings = (JSON.parse(result.stdout) as string[]).filter((line) =>
      line.includes("is retired and ignored"),
    );
    for (const name of names) {
      expect(warnings.filter((line) => line.includes(`${name} is retired`))).toHaveLength(1);
    }
    expect(warnings).toHaveLength(names.length);
    for (const name of expired) expect(result.stdout + result.stderr).not.toContain(name);
  });

  test("no retired name is still used in app, package or script source", () => {
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const listStart = "const RETIRED_DEPLOYMENT_SWITCHES";
    const names = retiredDeploymentSwitchNames();
    expect(new Set(names).size).toBe(names.length);
    const patterns = names.map((name) => ({
      name,
      pattern: new RegExp(`\\b${name}\\b`),
    }));
    const found: string[] = [];
    const sourceDirectories = ["apps", "packages"].flatMap((group) =>
      readdirSync(`${root}${group}`).map((project) => `${group}/${project}/src/`),
    );
    for (const directory of [...sourceDirectories, "scripts/"]) {
      const sourceDirectory = `${root}${directory}`;
      if (!existsSync(sourceDirectory)) continue;
      for (const file of readdirSync(sourceDirectory, { recursive: true })) {
        const path = String(file);
        if (!/\.(?:[cm]?[jt]sx?)$/.test(path) || path.includes("node_modules")) continue;
        let text = readFileSync(`${sourceDirectory}${path}`, "utf8");
        const start = text.indexOf(listStart);
        if (start >= 0) text = text.slice(0, start) + text.slice(text.indexOf("\n];\n", start));
        for (const { name, pattern } of patterns)
          if (pattern.test(text)) found.push(`${directory}${path}: ${name}`);
      }
    }
    expect(found).toEqual([]);
  });
});

describe("Temporal connection security", () => {
  test("keeps the local default plaintext and enables TLS for an API key", () => {
    expect(temporalConnectionOptions(withEnv({}, () => getSettings()))).toEqual({
      address: "127.0.0.1:7233",
    });

    expect(
      temporalConnectionOptions(
        withEnv({ OPENGENI_TEMPORAL_TLS_ENABLED: "true" }, () => getSettings()),
      ),
    ).toEqual({
      address: "127.0.0.1:7233",
      tls: true,
    });

    const secured = withEnv(
      {
        OPENGENI_TEMPORAL_HOST: "namespace.account.tmprl.cloud:7233",
        OPENGENI_TEMPORAL_API_KEY: "temporal-test-key",
      },
      () => getSettings(),
    );
    expect(temporalConnectionOptions(secured)).toEqual({
      address: "namespace.account.tmprl.cloud:7233",
      tls: true,
      apiKey: "temporal-test-key",
    });
  });

  test("supports server-auth TLS, custom roots, SNI override, and mTLS", () => {
    const rootCa = Buffer.from("root-ca".repeat(20));
    const clientCertificate = Buffer.from("client-certificate");
    const clientPrivateKey = Buffer.from("client-private-key");
    const settings = withEnv(
      {
        OPENGENI_TEMPORAL_TLS_ENABLED: "true",
        OPENGENI_TEMPORAL_TLS_SERVER_NAME: "temporal.internal",
        OPENGENI_TEMPORAL_TLS_ROOT_CA_CERTIFICATE_BASE64: rootCa
          .toString("base64")
          .match(/.{1,76}/g)
          ?.join("\n"),
        OPENGENI_TEMPORAL_TLS_CLIENT_CERTIFICATE_BASE64: clientCertificate.toString("base64"),
        OPENGENI_TEMPORAL_TLS_CLIENT_PRIVATE_KEY_BASE64: clientPrivateKey.toString("base64"),
      },
      () => getSettings(),
    );

    expect(temporalConnectionOptions(settings)).toEqual({
      address: "127.0.0.1:7233",
      tls: {
        serverNameOverride: "temporal.internal",
        serverRootCACertificate: new Uint8Array(rootCa),
        clientCertPair: {
          crt: new Uint8Array(clientCertificate),
          key: new Uint8Array(clientPrivateKey),
        },
      },
    });
  });

  test("rejects incomplete or malformed mTLS material without echoing it", () => {
    expect(() =>
      withEnv(
        {
          OPENGENI_TEMPORAL_TLS_CLIENT_CERTIFICATE_BASE64:
            Buffer.from("client-certificate").toString("base64"),
        },
        () => getSettings(),
      ),
    ).toThrow("must both be set or both omitted");

    const malformed = "not-a-secret!";
    expect(() =>
      withEnv({ OPENGENI_TEMPORAL_TLS_ROOT_CA_CERTIFICATE_BASE64: malformed }, () => getSettings()),
    ).toThrow("OPENGENI_TEMPORAL_TLS_ROOT_CA_CERTIFICATE_BASE64 must contain valid base64");
    try {
      withEnv({ OPENGENI_TEMPORAL_TLS_ROOT_CA_CERTIFICATE_BASE64: malformed }, () => getSettings());
    } catch (error) {
      expect(String(error)).not.toContain(malformed);
    }
  });
});

describe("turn worker concurrency", () => {
  test("keeps the ordinary deployment default fixed", () => {
    const settings = withEnv({}, () => getSettings());
    expect(settings.turnWorkerConcurrencyMode).toBe("fixed");
    expect(settings.turnWorkerMaxConcurrentTurns).toBe(16);
    expect(settings.turnWorkerTargetCpuUsage).toBe(0.8);
    expect(settings.turnWorkerTargetMemoryUsage).toBe(0.75);
    expect(settings.turnWorkerEmergencyMemoryUsage).toBe(0.9);
    expect(settings.turnWorkerMemoryGuardIntervalMs).toBe(5_000);
    expect(settings.turnWorkerMemoryGuardSustainMs).toBe(30_000);
    expect(settings.turnWorkerShutdownGraceMs).toBe(90_000);
    expect(settings.turnWorkerShutdownForceMs).toBe(105_000);
  });

  test("parses a bounded resource-based machine profile", () => {
    const settings = withEnv(
      {
        OPENGENI_TURN_WORKER_CONCURRENCY_MODE: "resource-based",
        OPENGENI_TURN_WORKER_MAX_CONCURRENT_TURNS: "256",
        OPENGENI_TURN_WORKER_TARGET_CPU_USAGE: "0.85",
        OPENGENI_TURN_WORKER_TARGET_MEMORY_USAGE: "0.8",
        OPENGENI_TURN_WORKER_EMERGENCY_MEMORY_USAGE: "0.94",
        OPENGENI_TURN_WORKER_MEMORY_GUARD_INTERVAL_MS: "2500",
        OPENGENI_TURN_WORKER_MEMORY_GUARD_SUSTAIN_MS: "15000",
      },
      () => getSettings(),
    );
    expect(settings.turnWorkerConcurrencyMode).toBe("resource-based");
    expect(settings.turnWorkerMaxConcurrentTurns).toBe(256);
    expect(settings.turnWorkerTargetCpuUsage).toBe(0.85);
    expect(settings.turnWorkerTargetMemoryUsage).toBe(0.8);
    expect(settings.turnWorkerEmergencyMemoryUsage).toBe(0.94);
    expect(settings.turnWorkerMemoryGuardIntervalMs).toBe(2_500);
    expect(settings.turnWorkerMemoryGuardSustainMs).toBe(15_000);
  });

  test("rejects invalid modes, ceilings, and resource targets", () => {
    for (const env of [
      { OPENGENI_TURN_WORKER_CONCURRENCY_MODE: "automatic" },
      { OPENGENI_TURN_WORKER_MAX_CONCURRENT_TURNS: "0" },
      { OPENGENI_TURN_WORKER_MAX_CONCURRENT_TURNS: "2001" },
      { OPENGENI_TURN_WORKER_TARGET_CPU_USAGE: "1.1" },
      { OPENGENI_TURN_WORKER_TARGET_MEMORY_USAGE: "0.81" },
      { OPENGENI_TURN_WORKER_EMERGENCY_MEMORY_USAGE: "0.84" },
      { OPENGENI_TURN_WORKER_EMERGENCY_MEMORY_USAGE: "0.96" },
      { OPENGENI_TURN_WORKER_MEMORY_GUARD_INTERVAL_MS: "999" },
      { OPENGENI_TURN_WORKER_MEMORY_GUARD_SUSTAIN_MS: "4999" },
      { OPENGENI_TURN_WORKER_SHUTDOWN_GRACE_MS: "-1" },
      { OPENGENI_TURN_WORKER_SHUTDOWN_GRACE_MS: "3600001" },
      { OPENGENI_TURN_WORKER_SHUTDOWN_FORCE_MS: "9999" },
      { OPENGENI_TURN_WORKER_SHUTDOWN_FORCE_MS: "3600001" },
      { OPENGENI_TURN_WORKER_SHUTDOWN_FORCE_MS: "105000.5" },
    ]) {
      expect(() => withEnv(env, () => getSettings())).toThrow();
    }
  });

  test("parses the turn-worker natural drain grace and force times", () => {
    const settings = withEnv(
      {
        OPENGENI_TURN_WORKER_SHUTDOWN_GRACE_MS: "0",
        OPENGENI_TURN_WORKER_SHUTDOWN_FORCE_MS: "40000",
      },
      () => getSettings(),
    );
    expect(settings.turnWorkerShutdownGraceMs).toBe(0);
    expect(settings.turnWorkerShutdownForceMs).toBe(40_000);
  });
});

describe("runtime database role posture", () => {
  test("defaults to the restricted standalone role and accepts an explicit role", () => {
    expect(withEnv({}, () => getSettings()).runtimeDatabaseRole).toBe("opengeni_app");
    expect(
      withEnv({ OPENGENI_RUNTIME_DATABASE_ROLE: "runtime_test" }, () => getSettings())
        .runtimeDatabaseRole,
    ).toBe("runtime_test");
  });
});

describe("sandbox preparation profiles", () => {
  test("defaults to no sandbox environment exposure or lifecycle hooks", () => {
    const settings = withEnv({}, () => getSettings());
    expect(settings.sandboxPreparationProfiles).toBe("none");
    expect(sandboxEnvironmentVariableNames(settings)).toEqual([]);
    expect(sandboxLifecycleHookIds(settings)).toEqual([]);
  });

  test("collects profile and allowlist environment values", () => {
    const settings = withEnv({}, () => getSettings());
    const env = {
      ARM_CLIENT_ID: "arm-client",
      GITHUB_TOKEN: "github-token",
      GIT_AUTHOR_NAME: "Local Author",
      CUSTOM_PROVIDER_TOKEN: "custom",
    };
    const names = sandboxEnvironmentVariableNames({
      ...settings,
      sandboxPreparationProfiles: "azure,github",
      sandboxEnvAllowlist: "CUSTOM_PROVIDER_TOKEN",
    });
    expect(names).toContain("ARM_CLIENT_ID");
    expect(names).toContain("GITHUB_TOKEN");
    expect(names).toContain("GIT_AUTHOR_NAME");
    expect(names).toContain("CUSTOM_PROVIDER_TOKEN");
    expect(
      sandboxLifecycleHookIds({
        ...settings,
        sandboxPreparationProfiles: "azure,github",
      }),
    ).toEqual(["azure-cli-login"]);
    expect(
      collectSandboxEnvironment(
        {
          ...settings,
          sandboxPreparationProfiles: "azure,github",
          sandboxEnvAllowlist: "CUSTOM_PROVIDER_TOKEN",
        },
        env,
      ),
    ).toEqual({
      ARM_CLIENT_ID: "arm-client",
      GITHUB_TOKEN: "github-token",
      GIT_AUTHOR_NAME: "Local Author",
      CUSTOM_PROVIDER_TOKEN: "custom",
    });
  });

  test("rejects combining none with other profiles", () => {
    const settings = withEnv({}, () => getSettings());
    expect(() =>
      sandboxEnvironmentVariableNames({
        ...settings,
        sandboxPreparationProfiles: "none,github",
      }),
    ).toThrow("cannot combine none");
  });

  test("ignores old sandbox env configuration names", () => {
    const settings = withEnv(
      {
        OPENGENI_SANDBOX_ENV_PROFILES: "azure,github",
        OPENGENI_SANDBOX_ENV_EXTRA_VARS: "CUSTOM_PROVIDER_TOKEN",
        OPENGENI_SANDBOX_ENV_VARS: "GH_TOKEN",
      },
      () => getSettings(),
    );
    expect(settings.sandboxPreparationProfiles).toBe("none");
    expect(sandboxEnvironmentVariableNames(settings)).toEqual([]);
    expect(sandboxLifecycleHookIds(settings)).toEqual([]);
  });

  test("offers GPT-5.6 max reasoning by default", () => {
    const settings = withEnv({}, () => getSettings());
    expect(configuredAllowedReasoningEfforts(settings)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });

  test("returns client model and reasoning options with current defaults included", () => {
    const settings = {
      ...withEnv({}, () => getSettings()),
      openaiModel: "custom-model",
      openaiAllowedModels: "gpt-5.6-sol",
      openaiReasoningEffort: "xhigh" as const,
      openaiAllowedReasoningEfforts: "low,medium,high",
    };
    expect(configuredAllowedModels(settings)).toEqual(["custom-model", "gpt-5.6-sol"]);
    expect(configuredAllowedReasoningEfforts(settings)).toEqual(["xhigh", "low", "medium", "high"]);
  });

  test("defaults managed transactional email to the verified mail subdomain sender", () => {
    const settings = withEnv({}, () => getSettings());

    expect(settings.emailFrom).toBe("Opengeni <auth@mail.opengeni.ai>");
  });

  test("parses startup dependency retry settings", () => {
    const settings = withEnv(
      {
        OPENGENI_STARTUP_DEPENDENCY_RETRY_ATTEMPTS: "5",
        OPENGENI_STARTUP_DEPENDENCY_RETRY_INITIAL_DELAY_MS: "10",
        OPENGENI_STARTUP_DEPENDENCY_RETRY_MAX_DELAY_MS: "50",
      },
      () => getSettings(),
    );
    expect(startupRetryOptions(settings)).toEqual({
      attempts: 5,
      initialDelayMs: 10,
      maxDelayMs: 50,
    });
  });

  test("rig setup timeout defaults to 10min and parses OPENGENI_RIG_SETUP_TIMEOUT_MS", () => {
    expect(withEnv({}, () => getSettings()).rigSetupTimeoutMs).toBe(600_000);
    expect(
      withEnv({ OPENGENI_RIG_SETUP_TIMEOUT_MS: "2000" }, () => getSettings()).rigSetupTimeoutMs,
    ).toBe(2_000);
  });

  test("the Sandbox Environment image snapshot has its own longer timeout", () => {
    const defaults = withEnv({}, () => getSettings());
    expect(defaults.rigProviderImageSnapshotTimeoutMs).toBe(300_000);
    expect(defaults.sandboxSnapshotTimeoutMs).toBe(60_000);
    const configured = withEnv(
      {
        OPENGENI_RIG_PROVIDER_IMAGE_SNAPSHOT_TIMEOUT_MS: "540000",
        OPENGENI_SANDBOX_SNAPSHOT_TIMEOUT_MS: "45000",
      },
      () => getSettings(),
    );
    expect(configured.rigProviderImageSnapshotTimeoutMs).toBe(540_000);
    expect(configured.sandboxSnapshotTimeoutMs).toBe(45_000);
    // It must leave room for setup and the cold boot check in the
    // 15-minute verification activity.
    expect(() =>
      withEnv({ OPENGENI_RIG_PROVIDER_IMAGE_SNAPSHOT_TIMEOUT_MS: "900000" }, () => getSettings()),
    ).toThrow();
  });

  test("selfhosted exec defaults to unbounded while control stays at 30s", () => {
    const defaults = withEnv({}, () => getSettings());
    expect(defaults.sandboxSelfhostedExecTimeoutMs).toBe(0);
    expect(defaults.sandboxSelfhostedControlTimeoutMs).toBe(30_000);
    const overridden = withEnv(
      {
        OPENGENI_SANDBOX_SELFHOSTED_EXEC_TIMEOUT_MS: "600000",
        OPENGENI_SANDBOX_SELFHOSTED_CONTROL_TIMEOUT_MS: "45000",
      },
      () => getSettings(),
    );
    expect(overridden.sandboxSelfhostedExecTimeoutMs).toBe(600_000);
    expect(overridden.sandboxSelfhostedControlTimeoutMs).toBe(45_000);
  });

  test("parses boolean environment values without treating false as true", () => {
    const settings = withEnv(
      {
        OPENGENI_OBSERVABILITY_STRUCTURED_LOGS: "false",
        OPENGENI_OBSERVABILITY_METRICS_ENABLED: "true",
        OPENGENI_DISABLE_OPENAI_TRACING: "false",
        OPENGENI_OBJECT_STORAGE_FORCE_PATH_STYLE: "0",
        OPENGENI_AUTH_REQUIRED: "true",
        OPENGENI_ACCESS_KEY: "test-access-key",
        OPENGENI_AUTH_ALLOW_HEALTH: "yes",
        OPENGENI_AUTH_ALLOW_METRICS: "no",
      },
      () => getSettings(),
    );

    expect(settings.observabilityStructuredLogs).toBe(false);
    expect(settings.observabilityMetricsEnabled).toBe(true);
    expect(settings.disableOpenaiTracing).toBe(false);
    expect(settings.objectStorageForcePathStyle).toBe(false);
    expect(settings.authRequired).toBe(true);
    expect(settings.accessKey).toBe("test-access-key");
    expect(settings.authAllowHealth).toBe(true);
    expect(settings.authAllowMetrics).toBe(false);
  });

  test("requires an access key when shared-key auth is enabled", () => {
    expect(() =>
      withEnv(
        {
          OPENGENI_AUTH_REQUIRED: "true",
        },
        () => getSettings(),
      ),
    ).toThrow("OPENGENI_ACCESS_KEY is required");
  });

  test("requires configured mode to have an auth boundary outside local and test", () => {
    expect(() =>
      withEnv(
        {
          OPENGENI_ENVIRONMENT: "production",
          OPENGENI_PRODUCT_ACCESS_MODE: "configured",
          OPENGENI_DELEGATION_SECRET: "",
          OPENGENI_AUTH_REQUIRED: "false",
        },
        () => getSettings(),
      ),
    ).toThrow(
      "OPENGENI_PRODUCT_ACCESS_MODE=configured requires OPENGENI_DELEGATION_SECRET or OPENGENI_AUTH_REQUIRED=true outside local/test",
    );

    expect(
      withEnv(
        {
          OPENGENI_ENVIRONMENT: "production",
          OPENGENI_PRODUCT_ACCESS_MODE: "configured",
          OPENGENI_DELEGATION_SECRET: "configured-delegation-secret",
        },
        () => getSettings(),
      ).productAccessMode,
    ).toBe("configured");

    expect(
      withEnv(
        {
          OPENGENI_ENVIRONMENT: "production",
          OPENGENI_PRODUCT_ACCESS_MODE: "configured",
          OPENGENI_DELEGATION_SECRET: "",
          OPENGENI_AUTH_REQUIRED: "true",
          OPENGENI_ACCESS_KEY: "configured-shared-key",
        },
        () => getSettings(),
      ).productAccessMode,
    ).toBe("configured");
  });

  test("stream-token secret resolves explicit first, then falls back to delegationSecret", () => {
    const explicit = withEnv(
      {
        OPENGENI_DELEGATION_SECRET: "delegation",
        OPENGENI_STREAM_TOKEN_SECRET: "stream-explicit",
      },
      () => getSettings(),
    );
    expect(resolveStreamTokenSecret(explicit)).toBe("stream-explicit");

    const fallback = withEnv(
      {
        OPENGENI_DELEGATION_SECRET: "delegation-only",
      },
      () => getSettings(),
    );
    expect(resolveStreamTokenSecret(fallback)).toBe("delegation-only");

    const neither = withEnv({}, () => getSettings());
    expect(resolveStreamTokenSecret(neither)).toBeUndefined();
  });

  test("desktop enabled WITHOUT a stream-token secret GRACEFULLY DEGRADES (boots + warns, no throw)", () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      // The whole point of stream-token availability contract: desktop on + no secret is NOT a boot-fail.
      // getSettings() returns settings (does not throw), emits a loud warning,
      // and streamTokenDegraded() flags the runtime degrade to transport:null.
      const settings = withEnv(
        {
          OPENGENI_SANDBOX_DESKTOP_ENABLED: "true",
          OPENGENI_DELEGATION_SECRET: "",
        },
        () => getSettings(),
      );
      expect(settings.sandboxDesktopEnabled).toBe(true);
      expect(streamTokenDegraded(settings)).toBe(true);
      expect(warnings.some((line) => line.includes("GRACEFULLY DEGRADE"))).toBe(true);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("desktop enabled WITH a stream-token secret does not degrade and does not warn", () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const settings = withEnv(
        {
          OPENGENI_SANDBOX_DESKTOP_ENABLED: "true",
          OPENGENI_STREAM_TOKEN_SECRET: "stream-secret",
        },
        () => getSettings(),
      );
      expect(streamTokenDegraded(settings)).toBe(false);
      expect(warnings.some((line) => line.includes("GRACEFULLY DEGRADE"))).toBe(false);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("streamControlEnabled defaults to false (the input plane is OFF in v1)", () => {
    expect(withEnv({}, () => getSettings()).streamControlEnabled).toBe(false);
    expect(
      withEnv({ OPENGENI_STREAM_CONTROL_ENABLED: "true" }, () => getSettings())
        .streamControlEnabled,
    ).toBe(true);
  });

  test("embedded app-action changes stay off unless a deployment turns them on", () => {
    expect(withEnv({}, () => getSettings()).delegatedSignInAppActionChangesEnabled).toBe(false);
    expect(
      withEnv({ OPENGENI_DELEGATED_SIGN_IN_APP_ACTION_CHANGES: "false" }, () => getSettings())
        .delegatedSignInAppActionChangesEnabled,
    ).toBe(false);
    expect(
      withEnv({ OPENGENI_DELEGATED_SIGN_IN_APP_ACTION_CHANGES: "true" }, () => getSettings())
        .delegatedSignInAppActionChangesEnabled,
    ).toBe(true);
  });

  test("retries startup dependency operations with bounded backoff", async () => {
    const retries: string[] = [];
    let calls = 0;
    const result = await retryStartupDependency(
      "NATS",
      async () => {
        calls += 1;
        if (calls < 3) {
          throw new Error(`not ready ${calls}`);
        }
        return "connected";
      },
      {
        attempts: 4,
        initialDelayMs: 0,
        maxDelayMs: 0,
        onRetry: (event) =>
          retries.push(`${event.label}:${event.attempt}/${event.attempts}:${event.delayMs}`),
      },
    );

    expect(result).toBe("connected");
    expect(calls).toBe(3);
    expect(retries).toEqual(["NATS:1/4:0", "NATS:2/4:0"]);
  });

  test("reports a startup dependency that neither answers nor fails", async () => {
    const waited: string[] = [];
    let answer: (value: string) => void = () => {};
    const connected = retryStartupDependency(
      "NATS",
      () => new Promise<string>((resolve) => (answer = resolve)),
      {
        waitingReportMs: 5,
        onWaiting: ({ label }) => {
          waited.push(label);
          if (waited.length === 2) answer("connected");
        },
      },
    );
    expect(await connected).toBe("connected");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(waited).toEqual(["NATS", "NATS"]);
  });

  test("throws the final startup dependency error after all attempts fail", async () => {
    let calls = 0;
    await expect(
      retryStartupDependency(
        "Temporal",
        async () => {
          calls += 1;
          throw new Error("still down");
        },
        {
          attempts: 2,
          initialDelayMs: 0,
          maxDelayMs: 0,
        },
      ),
    ).rejects.toThrow("still down");
    expect(calls).toBe(2);
  });

  test("collects git identity settings for sandbox pass-through", () => {
    const settings = withEnv(
      {
        OPENGENI_GIT_AUTHOR_NAME: "Opengeni Agent",
        OPENGENI_GIT_AUTHOR_EMAIL: "infra@example.com",
      },
      () => getSettings(),
    );
    expect(collectGitIdentityEnvironment(settings)).toEqual({
      GIT_AUTHOR_NAME: "Opengeni Agent",
      GIT_AUTHOR_EMAIL: "infra@example.com",
      GIT_COMMITTER_NAME: "Opengeni Agent",
      GIT_COMMITTER_EMAIL: "infra@example.com",
    });
  });

  test("does not collect ambient host git identity by default", () => {
    const settings = withEnv(
      {
        GIT_AUTHOR_NAME: "Host Author",
        GIT_AUTHOR_EMAIL: "host@example.com",
        GIT_COMMITTER_NAME: "Host Committer",
        GIT_COMMITTER_EMAIL: "committer@example.com",
      },
      () => getSettings(),
    );
    expect(collectGitIdentityEnvironment(settings)).toEqual({});
    expect(
      collectSandboxEnvironment(settings, {
        GIT_AUTHOR_NAME: "Host Author",
        GIT_AUTHOR_EMAIL: "host@example.com",
      }),
    ).toEqual({});
  });

  test("passes ambient git identity only through the github preparation profile", () => {
    const settings = withEnv({}, () => getSettings());
    expect(
      collectSandboxEnvironment(
        {
          ...settings,
          sandboxPreparationProfiles: "github",
        },
        {
          GIT_AUTHOR_NAME: "Host Author",
          GIT_AUTHOR_EMAIL: "host@example.com",
          GIT_COMMITTER_NAME: "Host Committer",
          GIT_COMMITTER_EMAIL: "committer@example.com",
        },
      ),
    ).toEqual({
      GIT_AUTHOR_NAME: "Host Author",
      GIT_AUTHOR_EMAIL: "host@example.com",
      GIT_COMMITTER_NAME: "Host Committer",
      GIT_COMMITTER_EMAIL: "committer@example.com",
    });
  });

  test("parses MCP server registry JSON", () => {
    const parsed = parseMcpServers(
      '[{"id":"docs","name":"Document Search","url":"http://127.0.0.1:8787/mcp","allowedTools":["search_documents"]}]',
    );
    const settings = {
      ...withEnv({}, () => getSettings()),
      mcpServers: parsed as ReturnType<typeof getSettings>["mcpServers"],
    };
    expect(settings.mcpServers[0]?.id).toBe("docs");
    expect(settings.mcpServers[0]?.allowedTools).toEqual(["search_documents"]);
  });

  test("keeps config and wire connection-ref schemas in lockstep", () => {
    const cases: unknown[] = [
      {
        connectionId: "cloud-connection:github:42",
        providerDomain: "github.com",
        provider: "github",
        kind: "app_install",
        scopes: ["repo"],
        selectedResources: [{ kind: "repository", id: "42" }],
        subjectScope: "subject",
      },
      {
        connectionId: "azure-one",
        providerDomain: "dev.azure.com",
        provider: "azure_devops",
        selectedResources: [
          { kind: "repository", id: "repo-1" },
          { kind: "repository", id: "repo-1" },
        ],
      },
      { providerDomain: "gitlab.example" },
      { connectionId: "opaque", providerDomain: "" },
      { providerDomain: "github.com", unexpected: true },
      null,
    ];
    for (const candidate of cases) {
      expect(McpServerConnectionRefSchema.safeParse(candidate).success).toBe(
        ContractMcpServerConnectionRef.safeParse(candidate).success,
      );
    }
  });

  test("registers built-in MCP profiles by default", () => {
    const settings = withEnv({}, () => getSettings());
    expect(settings.mcpServers.find((server) => server.id === "opengeni")).toMatchObject({
      name: "Opengeni",
      url: `http://127.0.0.1:${settings.apiPort}/v1/workspaces/{workspaceId}/mcp`,
      // The opengeni server's tools/list is permission-scoped (varies by the
      // caller's delegated grant). The Agents SDK caches tools/list in a
      // process-global map keyed by server name, so caching here would let one
      // session's grant dictate every later session's tool visibility. Must
      // stay uncached.
      cacheToolsList: false,
    });
    expect(settings.mcpServers.find((server) => server.id === "files")).toMatchObject({
      name: "Files",
      url: `http://127.0.0.1:${settings.apiPort}/v1/workspaces/{workspaceId}/mcp/files`,
      // Dedicated endpoint plus exact allowedTools keeps this surface
      // permission-invariant and prevents broad-server exposure.
      allowedTools: ["files_get_download_url"],
    });
    expect(settings.mcpServers.find((server) => server.id === "docs")).toMatchObject({
      name: "Knowledge",
      url: `http://127.0.0.1:${settings.apiPort}/v1/workspaces/{workspaceId}/mcp/docs`,
      allowedTools: ["knowledge_search", "knowledge_get", "knowledge_browse"],
      cacheToolsList: false,
    });
    // The built-in servers are this deployment's own API, which is briefly
    // slow while it restarts or is busy. Their setup must outlast the
    // client's 5-second default instead of failing the turn.
    for (const id of ["opengeni", "files", "docs"]) {
      expect(settings.mcpServers.find((server) => server.id === id)).toMatchObject({
        setupTimeoutMs: FIRST_PARTY_MCP_SETUP_TIMEOUT_MS,
      });
    }
    expect(FIRST_PARTY_MCP_SETUP_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
    // Opengeni's own tools may run for minutes (a large file publish); the
    // client must not give up on a call the API goes on to finish.
    expect(settings.mcpServers.find((server) => server.id === "opengeni")).toMatchObject({
      timeoutMs: FIRST_PARTY_MCP_CALL_TIMEOUT_MS,
    });
    expect(FIRST_PARTY_MCP_CALL_TIMEOUT_MS).toBeGreaterThan(60_000);
  });

  test("derives built-in document MCP URL from OPENGENI_MCP_URL", () => {
    const settings = withEnv(
      {
        OPENGENI_MCP_URL:
          "http://opengeni-api.opengeni.svc.cluster.local:8000/v1/workspaces/{workspaceId}/mcp",
      },
      () => getSettings(),
    );
    expect(settings.mcpServers.find((server) => server.id === "opengeni")?.url).toBe(
      "http://opengeni-api.opengeni.svc.cluster.local:8000/v1/workspaces/{workspaceId}/mcp",
    );
    expect(settings.mcpServers.find((server) => server.id === "docs")?.url).toBe(
      "http://opengeni-api.opengeni.svc.cluster.local:8000/v1/workspaces/{workspaceId}/mcp/docs",
    );
    expect(settings.mcpServers.find((server) => server.id === "files")?.url).toBe(
      "http://opengeni-api.opengeni.svc.cluster.local:8000/v1/workspaces/{workspaceId}/mcp/files",
    );
  });

  test("keeps worker-internal first-party MCP routing separate from sandbox routing", () => {
    const settings = withEnv(
      {
        OPENGENI_MCP_INTERNAL_URL:
          "http://opengeni-api.opengeni.svc.cluster.local:8000/v1/workspaces/{workspaceId}/mcp",
        OPENGENI_MCP_URL: "https://sandbox-edge.example/v1/workspaces/{workspaceId}/mcp",
      },
      () => getSettings(),
    );

    expect(settings.opengeniMcpInternalUrl).toBe(
      "http://opengeni-api.opengeni.svc.cluster.local:8000/v1/workspaces/{workspaceId}/mcp",
    );
    expect(settings.opengeniMcpUrl).toBe(
      "https://sandbox-edge.example/v1/workspaces/{workspaceId}/mcp",
    );
  });

  test("adds Codemode pointers whenever exact-attempt signing authority is available", () => {
    const local = withEnv({}, () => getSettings());
    expect(local.ogtoolPackageSpec).toBeUndefined();
    expect(stableSandboxEnvironmentForRun(local, { workspaceId: "ws-1" })).toMatchObject({
      OPENGENI_CODEMODE_TOKEN_FILE: "/tmp/opengeni-credentials/codemode-token",
      OPENGENI_CODEMODE_URL: "http://host.docker.internal:8000/v1/workspaces/ws-1/codemode",
    });

    const configured = withEnv(
      {
        OPENGENI_PRODUCT_ACCESS_MODE: "configured",
        OPENGENI_OGTOOL_PACKAGE_SPEC: "@opengeni/ogtool@0.1.0",
        OPENGENI_DELEGATION_SECRET: "delegation-secret",
      },
      () => getSettings(),
    );
    expect(configured.ogtoolPackageSpec).toBe("@opengeni/ogtool@0.1.0");
    expect(stableSandboxEnvironmentForRun(configured, { workspaceId: "ws-1" })).toMatchObject({
      OPENGENI_CODEMODE_TOKEN_FILE: "/tmp/opengeni-credentials/codemode-token",
      OPENGENI_CODEMODE_URL: "http://host.docker.internal:8000/v1/workspaces/ws-1/codemode",
      OPENGENI_OGTOOL_PACKAGE_SPEC: "@opengeni/ogtool@0.1.0",
    });

    const unavailable = withEnv({ OPENGENI_PRODUCT_ACCESS_MODE: "configured" }, () =>
      getSettings(),
    );
    expect(
      stableSandboxEnvironmentForRun(unavailable, { workspaceId: "ws-1" })
        .OPENGENI_CODEMODE_TOKEN_FILE,
    ).toBeUndefined();
  });

  test("rejects floating or malformed ogtool package specs", () => {
    for (const value of [
      "@opengeni/ogtool@latest",
      "@opengeni/ogtool@1",
      "@opengeni/ogtool@1.2.3-beta.1",
      "other-package@1.2.3",
    ]) {
      expect(() =>
        withEnv(
          {
            OPENGENI_OGTOOL_PACKAGE_SPEC: value,
          },
          () => getSettings(),
        ),
      ).toThrow();
    }
  });

  test("adds stable git credential pointers and provider CLI wrapper PATH for provisioned sandboxes", () => {
    const settings = withEnv({}, () => getSettings());
    const env = stableSandboxEnvironmentForRun(settings, {
      workspaceId: "ws-1",
    });

    expect(env.OPENGENI_GIT_CREDENTIALS_DIR).toBe("/tmp/opengeni-credentials/git-credentials");
    expect(env.OPENGENI_GIT_TOKEN_FILE).toBe("/tmp/opengeni-credentials/git-token");
    expect(env.OPENGENI_GIT_CLI_WRAPPER_DIR).toBe("/workspace/.opengeni/bin");
    expect(env.PATH?.split(":")[0]).toBe("/workspace/.opengeni/bin");
    expect(Object.values(env)).not.toContain("ghs_liveToken123");
  });

  test("does not add git credential pointers or wrapper PATH for selfhosted sandboxes", () => {
    const settings = withEnv({ OPENGENI_SANDBOX_BACKEND: "selfhosted" }, () => getSettings());
    const env = stableSandboxEnvironmentForRun(settings, {
      workspaceId: "ws-1",
    });

    expect(env).toEqual({});
    expect(env.OPENGENI_GIT_CREDENTIALS_DIR).toBeUndefined();
    expect(env.OPENGENI_GIT_TOKEN_FILE).toBeUndefined();
    expect(env.OPENGENI_GIT_CLI_WRAPPER_DIR).toBeUndefined();
    expect(env.PATH).toBeUndefined();
  });

  test("adds no Codemode pointers for selfhosted", () => {
    const settings = withEnv(
      {
        OPENGENI_SANDBOX_BACKEND: "selfhosted",
        OPENGENI_DELEGATION_SECRET: "delegation-secret",
      },
      () => getSettings(),
    );
    const env = stableSandboxEnvironmentForRun(settings, {
      workspaceId: "ws-1",
    });

    expect(env).toEqual({});
  });

  test("resolves first-party delegation from explicit, configured shared-key, or local mode", async () => {
    const { resolveFirstPartyDelegationSecret } = await import("../src/index");
    const local = withEnv({}, () => getSettings());
    const configured = withEnv(
      {
        OPENGENI_PRODUCT_ACCESS_MODE: "configured",
        OPENGENI_AUTH_REQUIRED: "true",
        OPENGENI_ACCESS_KEY: "configured-shared-key",
      },
      () => getSettings(),
    );
    const explicit = withEnv({ OPENGENI_DELEGATION_SECRET: "operator-secret" }, () =>
      getSettings(),
    );

    expect(resolveFirstPartyDelegationSecret(local)).toBeTruthy();
    expect(resolveFirstPartyDelegationSecret(configured)).toBe("configured-shared-key");
    expect(resolveFirstPartyDelegationSecret(explicit)).toBe("operator-secret");
  });

  test("never uses the built-in local delegation secret behind the shared-key perimeter", async () => {
    const { resolveFirstPartyDelegationSecret } = await import("../src/index");
    const builtIn = resolveFirstPartyDelegationSecret(withEnv({}, () => getSettings()));
    for (const environment of ["local", "test"]) {
      const perimeter = withEnv(
        {
          OPENGENI_ENVIRONMENT: environment,
          OPENGENI_AUTH_REQUIRED: "true",
          OPENGENI_ACCESS_KEY: "local-shared-key",
        },
        () => getSettings(),
      );
      expect(perimeter.productAccessMode).toBe("local");
      expect(resolveFirstPartyDelegationSecret(perimeter)).toBe("local-shared-key");
      expect(resolveFirstPartyDelegationSecret(perimeter)).not.toBe(builtIn);
      const explicit = withEnv(
        {
          OPENGENI_ENVIRONMENT: environment,
          OPENGENI_AUTH_REQUIRED: "true",
          OPENGENI_ACCESS_KEY: "local-shared-key",
          OPENGENI_DELEGATION_SECRET: "operator-secret",
        },
        () => getSettings(),
      );
      expect(resolveFirstPartyDelegationSecret(explicit)).toBe("operator-secret");
    }
  });

  test("a retired signing secret is accepted only beside a different current one", async () => {
    const {
      resolveBetterAuthVerificationSecrets,
      resolveFirstPartyDelegationSecret,
      resolveFirstPartyDelegationVerificationSecrets,
    } = await import("../src/index");
    const derivedRotation = {
      OPENGENI_ENROLLMENT_SIGNING_SECRET: "enrollment-secret",
      OPENGENI_STREAM_TOKEN_SECRET: "stream-secret",
    };
    const rotating = withEnv(
      {
        ...derivedRotation,
        OPENGENI_DELEGATION_SECRET: "new-delegation",
        OPENGENI_DELEGATION_SECRET_PREVIOUS: "old-delegation",
        OPENGENI_BETTER_AUTH_SECRET: "new-auth",
        OPENGENI_BETTER_AUTH_SECRET_PREVIOUS: "old-auth",
        OPENGENI_BETTER_AUTH_SECRET_VERSIONED: "true",
      },
      () => getSettings(),
    );
    // Signers keep exactly one secret; verifiers get the current one first.
    expect(resolveFirstPartyDelegationSecret(rotating)).toBe("new-delegation");
    expect(resolveFirstPartyDelegationVerificationSecrets(rotating)).toEqual([
      "new-delegation",
      "old-delegation",
    ]);
    expect(resolveBetterAuthVerificationSecrets(rotating)).toEqual(["new-auth", "old-auth"]);

    // Outside a rotation nothing changes.
    const steady = withEnv(
      {
        OPENGENI_DELEGATION_SECRET: "new-delegation",
        OPENGENI_BETTER_AUTH_SECRET: "new-auth",
      },
      () => getSettings(),
    );
    expect(resolveFirstPartyDelegationVerificationSecrets(steady)).toEqual(["new-delegation"]);
    expect(resolveBetterAuthVerificationSecrets(steady)).toEqual(["new-auth"]);

    for (const [env, message] of [
      [
        {
          ...derivedRotation,
          OPENGENI_DELEGATION_SECRET_PREVIOUS: "old-delegation",
        },
        "OPENGENI_DELEGATION_SECRET_PREVIOUS requires OPENGENI_DELEGATION_SECRET",
      ],
      [
        {
          OPENGENI_BETTER_AUTH_SECRET: "same",
          OPENGENI_BETTER_AUTH_SECRET_PREVIOUS: "same",
          OPENGENI_BETTER_AUTH_SECRET_VERSIONED: "true",
        },
        "OPENGENI_BETTER_AUTH_SECRET_PREVIOUS must differ from OPENGENI_BETTER_AUTH_SECRET",
      ],
      [
        {
          OPENGENI_BETTER_AUTH_SECRET: "new-auth",
          OPENGENI_BETTER_AUTH_SECRET_PREVIOUS: "old-auth",
        },
        "OPENGENI_BETTER_AUTH_SECRET_PREVIOUS requires OPENGENI_BETTER_AUTH_SECRET_VERSIONED=true",
      ],
      [
        { OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET_PREVIOUS: "old-state" },
        "OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET_PREVIOUS requires OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET",
      ],
      [
        {
          OPENGENI_DELEGATION_SECRET: "new-delegation",
          OPENGENI_DELEGATION_SECRET_PREVIOUS: "old-delegation",
          OPENGENI_STREAM_TOKEN_SECRET: "stream-secret",
        },
        "OPENGENI_ENROLLMENT_SIGNING_SECRET must be set to the delegation secret's value from before the rotation",
      ],
      [
        {
          OPENGENI_DELEGATION_SECRET: "new-delegation",
          OPENGENI_DELEGATION_SECRET_PREVIOUS: "old-delegation",
          OPENGENI_ENROLLMENT_SIGNING_SECRET: "enrollment-secret",
        },
        "OPENGENI_STREAM_TOKEN_SECRET must be set to the delegation secret's value from before the rotation",
      ],
    ] as const) {
      expect(() => withEnv(env, () => getSettings())).toThrow(message);
    }
  });

  test("parses deployment first-party tool defaults and allowed ceiling", async () => {
    const { resolveFirstPartyMcpToolPolicy } = await import("../src/index");
    const settings = withEnv(
      {
        OPENGENI_DEFAULT_FIRST_PARTY_MCP_TOOLS: "session_get,goal_update",
        OPENGENI_ALLOWED_FIRST_PARTY_MCP_TOOLS: '["session_get","goal_update","goal_pause"]',
      },
      () => getSettings(),
    );
    expect(resolveFirstPartyMcpToolPolicy(settings)).toEqual({
      default: ["session_get", "goal_update"],
      allowed: ["session_get", "goal_update", "goal_pause"],
    });
  });

  test("reports the PDF conversion step only when the deployment says it runs", () => {
    expect(withEnv({}, () => getSettings()).artifactPdfConversionDeployed).toBe(false);
    expect(
      withEnv({ OPENGENI_ARTIFACT_PDF_CONVERSION_DEPLOYED: "true" }, () => getSettings())
        .artifactPdfConversionDeployed,
    ).toBe(true);
  });

  test("offers editable-artifact export only when the materializer is deployed", async () => {
    const { resolveFirstPartyMcpToolPolicy, allowedFirstPartyMcpToolsForSession } =
      await import("../src/index");
    const exportTools = ["editable_artifact_export", "editable_artifact_export_status"];
    const absent = withEnv({}, () => getSettings());
    expect(absent.artifactMaterializerDeployed).toBe(false);
    const absentPolicy = resolveFirstPartyMcpToolPolicy(absent);
    for (const tool of exportTools) {
      expect(absentPolicy.allowed).not.toContain(tool);
      expect(absentPolicy.default).not.toContain(tool);
    }
    // Collaborative editing stays available.
    expect(absentPolicy.default).toContain("editable_artifact_apply");
    // A stored selection naming export loses it at execution.
    expect(
      allowedFirstPartyMcpToolsForSession(absent, [
        "editable_artifact_get",
        "editable_artifact_export",
      ]),
    ).toEqual(["editable_artifact_get"]);

    const deployed = withEnv({ OPENGENI_ARTIFACT_MATERIALIZER_DEPLOYED: "true" }, () =>
      getSettings(),
    );
    const deployedPolicy = resolveFirstPartyMcpToolPolicy(deployed);
    for (const tool of exportTools) {
      expect(deployedPolicy.allowed).toContain(tool);
      expect(deployedPolicy.default).toContain(tool);
    }
  });

  test("rejects defaults outside the deployment first-party tool ceiling", () => {
    expect(() =>
      withEnv(
        {
          OPENGENI_DEFAULT_FIRST_PARTY_MCP_TOOLS: "session_get,session_create",
          OPENGENI_ALLOWED_FIRST_PARTY_MCP_TOOLS: "session_get",
        },
        () => getSettings(),
      ),
    ).toThrow("must be a subset");
  });

  test("a former first-party tool name counts as its current name in the ceiling", () => {
    for (const [defaults, allowed] of [
      ["session_get,app_data_query", "session_get,site_data_query"],
      ["session_get,site_data_query", "session_get,app_data_query"],
    ])
      expect(() =>
        withEnv(
          {
            OPENGENI_DEFAULT_FIRST_PARTY_MCP_TOOLS: defaults,
            OPENGENI_ALLOWED_FIRST_PARTY_MCP_TOOLS: allowed,
          },
          () => getSettings(),
        ),
      ).not.toThrow();
  });

  test("does not duplicate a custom files MCP profile", () => {
    withEnv(
      {
        OPENGENI_MCP_SERVERS:
          '[{"id":"files","name":"Custom Files","url":"http://127.0.0.1:8787/mcp","allowedTools":["custom_download"]}]',
      },
      () => {
        const settings = getSettings();
        const ids = settings.mcpServers.map((server) => server.id);
        expect(ids.filter((id) => id === "files")).toHaveLength(1);
        expect(settings.mcpServers.find((server) => server.id === "files")).toMatchObject({
          name: "Custom Files",
          url: "http://127.0.0.1:8787/mcp",
          allowedTools: ["custom_download"],
        });
      },
    );
  });

  test("ignores pre-Opengeni environment variable names", () => {
    withEnv(
      {
        INFRA_AGENT_SERVICE_NAME: "legacy-service",
        INFRA_AGENT_DATABASE_URL: "postgres://legacy:legacy@127.0.0.1:5432/legacy",
        INFRA_AGENT_OBJECT_STORAGE_BUCKET: "legacy-files",
      },
      () => {
        const settings = getSettings();

        expect(settings.serviceName).toBe("opengeni");
        expect(settings.databaseUrl).toBe("postgres://opengeni:opengeni@127.0.0.1:5432/opengeni");
        expect(settings.objectStorageBucket).toBe("opengeni-files");
      },
    );
  });

  test("rejects non-array MCP server registry JSON", () => {
    expect(() => parseMcpServers('{"id":"docs"}')).toThrow("must be a JSON array");
  });

  test("parses object storage settings and rejects incomplete credentials", () => {
    withEnv(
      {
        OPENGENI_OBJECT_STORAGE_BACKEND: "s3-compatible",
        OPENGENI_OBJECT_STORAGE_ENDPOINT: "http://127.0.0.1:9000",
        OPENGENI_OBJECT_STORAGE_INTERNAL_ENDPOINT: "http://minio:9000",
        OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID: "minioadmin",
        OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY: "minioadmin",
      },
      () => {
        const settings = getSettings();
        expect(settings.objectStorageBackend).toBe("s3-compatible");
        expect(settings.objectStorageEndpoint).toBe("http://127.0.0.1:9000");
        expect(settings.objectStorageInternalEndpoint).toBe("http://minio:9000");
        expect(settings.objectStorageBucket).toBe("opengeni-files");
        expect(settings.objectStorageForcePathStyle).toBe(true);
      },
    );

    withEnv(
      {
        OPENGENI_OBJECT_STORAGE_ENDPOINT: "http://127.0.0.1:9000",
        OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID: "minioadmin",
      },
      () => {
        expect(() => getSettings()).toThrow("both be set or both omitted");
      },
    );
  });

  test("parses Azure Blob object storage settings", () => {
    withEnv(
      {
        OPENGENI_OBJECT_STORAGE_BACKEND: "azure-blob",
        OPENGENI_OBJECT_STORAGE_BUCKET: "opengeni-files",
        OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME: "opengeni",
        OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_KEY: "storage-key",
      },
      () => {
        const settings = getSettings();
        expect(settings.objectStorageBackend).toBe("azure-blob");
        expect(settings.objectStorageBucket).toBe("opengeni-files");
        expect(settings.objectStorageAzureAccountName).toBe("opengeni");
        expect(settings.objectStorageAzureAccountKey).toBe("storage-key");
      },
    );

    withEnv(
      {
        OPENGENI_OBJECT_STORAGE_BACKEND: "azure-blob",
      },
      () => {
        expect(() => getSettings()).toThrow("Azure Blob storage requires");
      },
    );

    withEnv(
      {
        OPENGENI_OBJECT_STORAGE_BACKEND: "azure-blob",
        OPENGENI_OBJECT_STORAGE_ENDPOINT: "http://127.0.0.1:9000",
        OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID: "minioadmin",
        OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY: "minioadmin",
        OPENGENI_OBJECT_STORAGE_AZURE_CONNECTION_STRING: "UseDevelopmentStorage=true",
      },
      () => {
        expect(() => getSettings()).toThrow(
          "Azure Blob storage uses OPENGENI_OBJECT_STORAGE_AZURE",
        );
      },
    );
  });

  test("chooses the Azure Blob sign-in explicitly and fails fast when it cannot work", () => {
    const base = {
      OPENGENI_OBJECT_STORAGE_BACKEND: "azure-blob",
      OPENGENI_OBJECT_STORAGE_BUCKET: "opengeni-files",
      OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME: "opengeni",
    };
    const workloadIdentity = {
      AZURE_TENANT_ID: "00000000-0000-0000-0000-000000000001",
      AZURE_CLIENT_ID: "00000000-0000-0000-0000-000000000002",
      AZURE_FEDERATED_TOKEN_FILE: "/var/run/secrets/azure/tokens/azure-identity-token",
    };

    // A key keeps the existing Shared Key sign-in; identity variables alone never switch it.
    withEnv({ ...base, OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_KEY: "storage-key" }, () => {
      expect(getSettings().objectStorageAzureAuth).toBe("shared_key");
    });
    withEnv({ ...base, ...workloadIdentity }, () => {
      expect(() => getSettings()).toThrow("OPENGENI_OBJECT_STORAGE_AZURE_AUTH=deployment_identity");
    });

    withEnv(
      {
        ...base,
        ...workloadIdentity,
        OPENGENI_OBJECT_STORAGE_AZURE_AUTH: "deployment_identity",
      },
      () => {
        const settings = getSettings();
        expect(settings.objectStorageAzureAuth).toBe("deployment_identity");
        expect(settings.objectStorageAzureAccountKey).toBeUndefined();
      },
    );
    withEnv({ ...base, OPENGENI_OBJECT_STORAGE_AZURE_AUTH: "managed_identity" }, () => {
      expect(getSettings().objectStorageAzureAuth).toBe("managed_identity");
    });

    withEnv({ ...base, OPENGENI_OBJECT_STORAGE_AZURE_AUTH: "deployment_identity" }, () => {
      expect(() => getSettings()).toThrow(
        "OPENGENI_OBJECT_STORAGE_AZURE_AUTH=deployment_identity needs AZURE_TENANT_ID",
      );
    });
    withEnv(
      {
        ...base,
        ...workloadIdentity,
        OPENGENI_OBJECT_STORAGE_AZURE_AUTH: "deployment_identity",
        OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_KEY: "storage-key",
      },
      () => {
        expect(() => getSettings()).toThrow("signs in without a key");
      },
    );
    withEnv(
      {
        OPENGENI_OBJECT_STORAGE_BACKEND: "azure-blob",
        OPENGENI_OBJECT_STORAGE_AZURE_AUTH: "managed_identity",
        OPENGENI_OBJECT_STORAGE_AZURE_CONNECTION_STRING:
          "DefaultEndpointsProtocol=https;AccountName=opengeni;AccountKey=a2V5;EndpointSuffix=core.windows.net",
      },
      () => {
        expect(() => getSettings()).toThrow("signs in without a key");
      },
    );
    withEnv(
      {
        OPENGENI_OBJECT_STORAGE_BACKEND: "azure-blob",
        OPENGENI_OBJECT_STORAGE_AZURE_AUTH: "managed_identity",
      },
      () => {
        expect(() => getSettings()).toThrow("needs OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME");
      },
    );
    withEnv({ ...base, OPENGENI_OBJECT_STORAGE_AZURE_AUTH: "account_key" }, () => {
      expect(() => getSettings()).toThrow();
    });
    withEnv(
      {
        OPENGENI_OBJECT_STORAGE_BACKEND: "aws-s3",
        OPENGENI_OBJECT_STORAGE_AZURE_AUTH: "managed_identity",
      },
      () => {
        expect(() => getSettings()).toThrow("not OPENGENI_OBJECT_STORAGE_AZURE_* settings");
      },
    );
  });

  test("parses native AWS S3 object storage without static key assumptions", () => {
    withEnv(
      {
        OPENGENI_OBJECT_STORAGE_BACKEND: "aws-s3",
        OPENGENI_OBJECT_STORAGE_BUCKET: "opengeni-files",
        OPENGENI_OBJECT_STORAGE_REGION: "us-east-1",
      },
      () => {
        const settings = getSettings();
        expect(settings.objectStorageBackend).toBe("aws-s3");
        expect(settings.objectStorageBucket).toBe("opengeni-files");
        expect(settings.objectStorageRegion).toBe("us-east-1");
        expect(settings.objectStorageAccessKeyId).toBeUndefined();
      },
    );
  });

  test("parses GCS object storage settings and validates inline credentials JSON", () => {
    withEnv(
      {
        OPENGENI_OBJECT_STORAGE_BACKEND: "gcs",
        OPENGENI_OBJECT_STORAGE_BUCKET: "opengeni-files",
        OPENGENI_OBJECT_STORAGE_GCS_PROJECT_ID: "opengeni-test",
      },
      () => {
        const settings = getSettings();
        expect(settings.objectStorageBackend).toBe("gcs");
        expect(settings.objectStorageBucket).toBe("opengeni-files");
        expect(settings.objectStorageGcsProjectId).toBe("opengeni-test");
      },
    );

    withEnv(
      {
        OPENGENI_OBJECT_STORAGE_BACKEND: "gcs",
        OPENGENI_OBJECT_STORAGE_GCS_CREDENTIALS_JSON: "not-json",
      },
      () => {
        expect(() => getSettings()).toThrow("GCS_CREDENTIALS_JSON must be valid JSON");
      },
    );

    withEnv(
      {
        OPENGENI_OBJECT_STORAGE_BACKEND: "gcs",
        OPENGENI_OBJECT_STORAGE_ENDPOINT: "http://127.0.0.1:9000",
      },
      () => {
        expect(() => getSettings()).toThrow("GCS object storage uses OPENGENI_OBJECT_STORAGE_GCS");
      },
    );
  });

  test("parses document indexing settings", () => {
    withEnv(
      {
        OPENGENI_DOCUMENT_OCR_LANGUAGES: "nor+eng",
        OPENGENI_DOCUMENT_CHUNK_SIZE: "2000",
        OPENGENI_DOCUMENT_CHUNK_OVERLAP: "200",
        OPENGENI_DOCUMENT_EMBEDDING_PROVIDER: "deterministic",
        OPENGENI_DOCUMENT_EMBEDDING_MODEL: "local-test",
        OPENGENI_DOCUMENT_EMBEDDING_DIMENSIONS: "3072",
      },
      () => {
        const settings = getSettings();
        expect(settings.documentParser).toBe("liteparse");
        expect(settings.documentOcrLanguages).toBe("nor+eng");
        expect(settings.documentChunkSize).toBe(2000);
        expect(settings.documentChunkOverlap).toBe(200);
        expect(settings.documentEmbeddingProvider).toBe("deterministic");
        expect(settings.documentEmbeddingModel).toBe("local-test");
        expect(settings.documentEmbeddingDimensions).toBe(3072);
      },
    );
  });

  test("rejects invalid document chunk overlap", () => {
    withEnv(
      {
        OPENGENI_DOCUMENT_CHUNK_SIZE: "100",
        OPENGENI_DOCUMENT_CHUNK_OVERLAP: "100",
      },
      () => {
        expect(() => getSettings()).toThrow("must be smaller");
      },
    );
  });

  test("parses static usage limits and rejects empty static mode", () => {
    const limits = parseStaticUsageLimitsJson(
      '{"maxWorkspacesPerAccount":2,"maxFileUploadBytes":1048576}',
    );
    expect(limits).toEqual({
      maxWorkspacesPerAccount: 2,
      maxFileUploadBytes: 1048576,
    });

    withEnv(
      {
        OPENGENI_USAGE_LIMITS_MODE: "static",
        OPENGENI_STATIC_USAGE_LIMITS_JSON: '{"maxApiKeysPerWorkspace":1}',
      },
      () => {
        expect(configuredStaticUsageLimits(getSettings())).toEqual({
          maxApiKeysPerWorkspace: 1,
        });
      },
    );

    withEnv({ OPENGENI_USAGE_LIMITS_MODE: "static" }, () => {
      expect(() => getSettings()).toThrow("STATIC_USAGE_LIMITS_JSON");
    });
  });

  test("parses static and managed entitlement overlays", () => {
    expect(parseStaticEntitlementsJson('{"github":true,"models":["gpt-5.6-sol"]}')).toEqual({
      github: true,
      models: ["gpt-5.6-sol"],
    });

    withEnv(
      {
        OPENGENI_ENTITLEMENTS_MODE: "static",
        OPENGENI_STATIC_ENTITLEMENTS_JSON: '{"github":true}',
      },
      () => {
        expect(configuredEntitlements(getSettings())).toEqual({ github: true });
      },
    );

    withEnv(
      {
        OPENGENI_ENTITLEMENTS_MODE: "managed",
        OPENGENI_STATIC_ENTITLEMENTS_JSON: '{"custom.feature":"enabled"}',
      },
      () => {
        expect(configuredEntitlements(getSettings())).toMatchObject({
          "managed.auth.email_password": true,
          "managed.api_keys": true,
          "custom.feature": "enabled",
        });
      },
    );

    withEnv({ OPENGENI_ENTITLEMENTS_MODE: "static" }, () => {
      expect(() => getSettings()).toThrow("STATIC_ENTITLEMENTS_JSON");
    });
  });
});

describe("workspace environments encryption key", () => {
  const validKey = Buffer.alloc(32, 7).toString("base64");

  test("decodes a base64 key of exactly 32 bytes", () => {
    const settings = withEnv({ OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY: validKey }, () =>
      getSettings(),
    );
    const key = environmentsEncryptionKeyBytes(settings);
    expect(key).not.toBeNull();
    expect(key!.length).toBe(32);
  });

  test("returns null when the key is unset", () => {
    const settings = withEnv({}, () => getSettings());
    expect(environmentsEncryptionKeyBytes(settings)).toBeNull();
  });

  test("rejects keys that do not decode to 32 bytes at boot", () => {
    expect(() =>
      withEnv(
        {
          OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY: Buffer.alloc(16, 1).toString("base64"),
        },
        () => getSettings(),
      ),
    ).toThrow("OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY must be base64 for exactly 32 bytes");
  });

  test("requires the key for managed mode outside local/test", () => {
    const managedEnv = {
      OPENGENI_ENVIRONMENT: "production",
      OPENGENI_PRODUCT_ACCESS_MODE: "managed",
      OPENGENI_PUBLIC_BASE_URL: "https://managed.example.test",
      OPENGENI_BETTER_AUTH_SECRET: "managed-better-auth-secret",
      OPENGENI_DELEGATION_SECRET: "managed-delegation-secret",
      OPENGENI_RESEND_API_KEY: "re_test",
    };
    expect(() => withEnv(managedEnv, () => getSettings())).toThrow(
      "OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY is required for managed mode outside local/test",
    );
    expect(
      withEnv(
        {
          ...managedEnv,
          OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY: validKey,
        },
        () => getSettings(),
      ).environmentsEncryptionKey,
    ).toBe(validKey);
    expect(
      withEnv(
        {
          OPENGENI_PRODUCT_ACCESS_MODE: "managed",
          OPENGENI_PUBLIC_BASE_URL: "https://managed.example.test",
          OPENGENI_BETTER_AUTH_SECRET: "managed-better-auth-secret",
          OPENGENI_DELEGATION_SECRET: "managed-delegation-secret",
        },
        () => getSettings(),
      ).environmentsEncryptionKey,
    ).toBeUndefined();
  });
});

describe("managed email delivery", () => {
  const managedEnv = {
    OPENGENI_ENVIRONMENT: "production",
    OPENGENI_PRODUCT_ACCESS_MODE: "managed",
    OPENGENI_PUBLIC_BASE_URL: "https://managed.example.test",
    OPENGENI_BETTER_AUTH_SECRET: "managed-better-auth-secret",
    OPENGENI_DELEGATION_SECRET: "managed-delegation-secret",
    OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  };

  test("defaults to Resend and requires its key outside local/test", () => {
    expect(() => withEnv(managedEnv, () => getSettings())).toThrow(
      "OPENGENI_RESEND_API_KEY is required for managed mode outside local/test",
    );
    const settings = withEnv({ ...managedEnv, OPENGENI_RESEND_API_KEY: "re_test" }, () =>
      getSettings(),
    );
    expect(settings.managedEmailDelivery).toBe("resend");
  });

  test("disabled delivery boots without a provider key and refuses one", () => {
    const settings = withEnv({ ...managedEnv, OPENGENI_MANAGED_EMAIL_DELIVERY: "disabled" }, () =>
      getSettings(),
    );
    expect(settings.managedEmailDelivery).toBe("disabled");
    expect(settings.resendApiKey).toBeUndefined();
    expect(() =>
      withEnv(
        {
          ...managedEnv,
          OPENGENI_MANAGED_EMAIL_DELIVERY: "disabled",
          OPENGENI_RESEND_API_KEY: "re_test",
        },
        () => getSettings(),
      ),
    ).toThrow(
      "OPENGENI_RESEND_API_KEY must be unset when OPENGENI_MANAGED_EMAIL_DELIVERY=disabled",
    );
  });

  test("Amazon SES delivery needs a region and a sender, and no Resend key", () => {
    const sesEnv = {
      ...managedEnv,
      OPENGENI_MANAGED_EMAIL_DELIVERY: "ses",
      OPENGENI_SES_REGION: "eu-west-1",
      OPENGENI_EMAIL_FROM: "Opengeni <opengeni@example.com>",
    };
    const settings = withEnv(sesEnv, () => getSettings());
    expect(settings.managedEmailDelivery).toBe("ses");
    expect(settings.sesRegion).toBe("eu-west-1");
    expect(() =>
      withEnv({ ...sesEnv, OPENGENI_SES_REGION: undefined }, () => getSettings()),
    ).toThrow("OPENGENI_SES_REGION is required when OPENGENI_MANAGED_EMAIL_DELIVERY=ses");
    expect(() =>
      withEnv({ ...sesEnv, OPENGENI_EMAIL_FROM: undefined }, () => getSettings()),
    ).toThrow("OPENGENI_EMAIL_FROM is required when OPENGENI_MANAGED_EMAIL_DELIVERY=ses");
    expect(() =>
      withEnv({ ...sesEnv, OPENGENI_RESEND_API_KEY: "re_test" }, () => getSettings()),
    ).toThrow("OPENGENI_RESEND_API_KEY must be unset when OPENGENI_MANAGED_EMAIL_DELIVERY=ses");
  });
});

describe("SMTP managed email delivery", () => {
  const managedEnv = {
    OPENGENI_ENVIRONMENT: "production",
    OPENGENI_PRODUCT_ACCESS_MODE: "managed",
    OPENGENI_PUBLIC_BASE_URL: "https://managed.example.test",
    OPENGENI_BETTER_AUTH_SECRET: "managed-better-auth-secret",
    OPENGENI_DELEGATION_SECRET: "managed-delegation-secret",
    OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  };
  const smtpEnv = {
    ...managedEnv,
    OPENGENI_MANAGED_EMAIL_DELIVERY: "smtp",
    OPENGENI_SMTP_HOST: "smtp.internal.example.test",
    OPENGENI_EMAIL_FROM: "Example <no-reply@example.test>",
  };
  const load = (env: NodeJS.ProcessEnv) => withEnv(env, () => getSettings());
  // A throwaway self-signed CA (public certificate only), so the bundle parses.
  const PEM = `-----BEGIN CERTIFICATE-----
MIIBmjCCAUGgAwIBAgIUB5SAC7Ts9ZGom11x1YmOoC8s4gUwCgYIKoZIzj0EAwIw
IjEgMB4GA1UEAwwXb3BlbmdlbmktY29uZmlnLXRlc3QtY2EwIBcNMjYxMjA4MTgz
MjM5WhgPMjEyNjExMTQxODMyMzlaMCIxIDAeBgNVBAMMF29wZW5nZW5pLWNvbmZp
Zy10ZXN0LWNhMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEa4nHzbaUXnNzXI+T
im6dHDzLzwVxioWLzBCN7i5Oxx+OzoWxF6+FPLwSDrWeQ9llF1g/Wg7Pj0ZsmLlv
xcic2qNTMFEwHQYDVR0OBBYEFIXdzj3Bg11bKbt6J3deCAn+Tlh1MB8GA1UdIwQY
MBaAFIXdzj3Bg11bKbt6J3deCAn+Tlh1MA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZI
zj0EAwIDRwAwRAIgBEP0OpCC+L59Hqe07aAtxV3ghsopseahF/o+RSoruX0CIHUb
xhN6skKKxqA3bvwONBabxE4+wSBv4piv4mPFt+IU
-----END CERTIFICATE-----
`;

  test("boots in production without a Resend key, with safe defaults", () => {
    const settings = load(smtpEnv);
    expect(settings.managedEmailDelivery).toBe("smtp");
    expect(resolveSmtpDeliverySettings(settings)).toEqual({
      host: "smtp.internal.example.test",
      port: 587,
      tlsMode: "starttls",
      tlsVerify: true,
      tlsCaPem: null,
      auth: null,
      envelopeFrom: "no-reply@example.test",
      connectTimeoutMs: 10_000,
      socketTimeoutMs: 30_000,
      sendTimeoutMs: 60_000,
    });
  });

  test("the default port follows the TLS mode and an explicit port wins", () => {
    const port = (env: NodeJS.ProcessEnv) =>
      resolveSmtpDeliverySettings(load({ ...smtpEnv, ...env })).port;
    expect(port({ OPENGENI_SMTP_TLS_MODE: "implicit" })).toBe(465);
    expect(port({ OPENGENI_SMTP_TLS_MODE: "starttls" })).toBe(587);
    expect(
      port({
        OPENGENI_SMTP_TLS_MODE: "none",
        OPENGENI_SMTP_ALLOW_PLAINTEXT: "true",
      }),
    ).toBe(25);
    expect(port({ OPENGENI_SMTP_TLS_MODE: "implicit", OPENGENI_SMTP_PORT: "2465" })).toBe(2465);
  });

  test("reads credentials, a private CA and timeouts", () => {
    const relay = resolveSmtpDeliverySettings(
      load({
        ...smtpEnv,
        OPENGENI_SMTP_USERNAME: "relay-user",
        OPENGENI_SMTP_PASSWORD: "relay-password",
        OPENGENI_SMTP_TLS_CA_CERTIFICATE_BASE64: Buffer.from(PEM).toString("base64"),
        OPENGENI_SMTP_CONNECT_TIMEOUT_MS: "5000",
        OPENGENI_SMTP_SOCKET_TIMEOUT_MS: "20000",
        OPENGENI_SMTP_SEND_TIMEOUT_MS: "45000",
      }),
    );
    expect(relay.auth).toEqual({
      username: "relay-user",
      password: "relay-password",
    });
    expect(relay.tlsCaPem).toBe(PEM);
    expect(relay).toMatchObject({
      connectTimeoutMs: 5_000,
      socketTimeoutMs: 20_000,
      sendTimeoutMs: 45_000,
    });
  });

  test("requires a host and a sender of the deployment's own", () => {
    expect(() => load({ ...smtpEnv, OPENGENI_SMTP_HOST: "" })).toThrow(
      "OPENGENI_SMTP_HOST is required when OPENGENI_MANAGED_EMAIL_DELIVERY=smtp",
    );
    expect(() => load({ ...smtpEnv, OPENGENI_EMAIL_FROM: "" })).toThrow(
      "OPENGENI_EMAIL_FROM must be set to a sender your SMTP relay accepts",
    );
    expect(() => load({ ...smtpEnv, OPENGENI_EMAIL_FROM: "not an address" })).toThrow(
      "OPENGENI_EMAIL_FROM must be `Name <local@domain>` or `local@domain`",
    );
    for (const host of ["smtp://relay.example.test", "relay.example.test:587", "relay example"]) {
      expect(() => load({ ...smtpEnv, OPENGENI_SMTP_HOST: host })).toThrow(
        "OPENGENI_SMTP_HOST must be a hostname or IP address",
      );
    }
    for (const host of ["10.0.0.25", "fd00::25", "smtp-relay.mail.svc.cluster.local"]) {
      expect(resolveSmtpDeliverySettings(load({ ...smtpEnv, OPENGENI_SMTP_HOST: host })).host).toBe(
        host,
      );
    }
  });

  test("plaintext needs an explicit opt-in and can never carry a password", () => {
    expect(() => load({ ...smtpEnv, OPENGENI_SMTP_TLS_MODE: "none" })).toThrow(
      "OPENGENI_SMTP_TLS_MODE=none sends email unencrypted and requires OPENGENI_SMTP_ALLOW_PLAINTEXT=true",
    );
    expect(() => load({ ...smtpEnv, OPENGENI_SMTP_ALLOW_PLAINTEXT: "true" })).toThrow(
      "OPENGENI_SMTP_ALLOW_PLAINTEXT=true applies only to OPENGENI_SMTP_TLS_MODE=none",
    );
    expect(() =>
      load({
        ...smtpEnv,
        OPENGENI_SMTP_TLS_MODE: "none",
        OPENGENI_SMTP_ALLOW_PLAINTEXT: "true",
        OPENGENI_SMTP_USERNAME: "relay-user",
        OPENGENI_SMTP_PASSWORD: "relay-password",
      }),
    ).toThrow("credentials are never sent unencrypted");
    expect(() => load({ ...smtpEnv, OPENGENI_SMTP_TLS_MODE: "opportunistic" })).toThrow(
      "OPENGENI_SMTP_TLS_MODE must be implicit, starttls or none",
    );
  });

  test("a username and a password come together, and no error repeats the password", () => {
    expect(() => load({ ...smtpEnv, OPENGENI_SMTP_USERNAME: "relay-user" })).toThrow(
      "OPENGENI_SMTP_USERNAME and OPENGENI_SMTP_PASSWORD must be set together",
    );
    for (const env of [
      { OPENGENI_SMTP_PASSWORD: "SECRET-relay-password" },
      {
        OPENGENI_SMTP_USERNAME: "relay-user",
        OPENGENI_SMTP_PASSWORD: "SECRET-relay-password\nINJECTED",
      },
      {
        OPENGENI_SMTP_USERNAME: "relay-user",
        OPENGENI_SMTP_PASSWORD: "SECRET-relay-password",
        OPENGENI_SMTP_TLS_MODE: "none",
        OPENGENI_SMTP_ALLOW_PLAINTEXT: "true",
      },
    ]) {
      let message = "";
      try {
        load({ ...smtpEnv, ...env });
      } catch (error) {
        message = String(error);
      }
      expect(message).toContain("OPENGENI_SMTP_PASSWORD");
      expect(message).not.toContain("SECRET-relay-password");
    }
  });

  test("certificate verification is on by default and its settings must agree", () => {
    expect(
      resolveSmtpDeliverySettings(load({ ...smtpEnv, OPENGENI_SMTP_TLS_VERIFY: "false" }))
        .tlsVerify,
    ).toBe(false);
    const ca = Buffer.from(PEM).toString("base64");
    expect(() =>
      load({
        ...smtpEnv,
        OPENGENI_SMTP_TLS_VERIFY: "false",
        OPENGENI_SMTP_TLS_CA_CERTIFICATE_BASE64: ca,
      }),
    ).toThrow("has no effect with OPENGENI_SMTP_TLS_VERIFY=false");
    expect(() =>
      load({
        ...smtpEnv,
        OPENGENI_SMTP_TLS_CA_CERTIFICATE_BASE64: "not-a-certificate",
      }),
    ).toThrow("must be the base64 of a PEM CA certificate");
    // Intact markers around contents that do not parse are refused at boot.
    const corrupt = Buffer.from(
      "-----BEGIN CERTIFICATE-----\nMIIBfixture\n-----END CERTIFICATE-----\n",
    ).toString("base64");
    expect(() => load({ ...smtpEnv, OPENGENI_SMTP_TLS_CA_CERTIFICATE_BASE64: corrupt })).toThrow(
      "must be the base64 of a PEM CA certificate",
    );
    // One bad certificate in an otherwise valid bundle is refused too.
    const mixed = Buffer.from(
      `${PEM}-----BEGIN CERTIFICATE-----\nMIIBfixture\n-----END CERTIFICATE-----\n`,
    ).toString("base64");
    expect(() => load({ ...smtpEnv, OPENGENI_SMTP_TLS_CA_CERTIFICATE_BASE64: mixed })).toThrow(
      "must be the base64 of a PEM CA certificate",
    );
  });

  test("ports and timeouts are bounded, and a send stays below the delivery claim", () => {
    expect(() => load({ ...smtpEnv, OPENGENI_SMTP_PORT: "70000" })).toThrow(
      "OPENGENI_SMTP_PORT must be a TCP port (1-65535)",
    );
    expect(() => load({ ...smtpEnv, OPENGENI_SMTP_SEND_TIMEOUT_MS: "120000" })).toThrow(
      "OPENGENI_SMTP_SEND_TIMEOUT_MS must be 5000-90000 (ms)",
    );
    expect(() => load({ ...smtpEnv, OPENGENI_SMTP_CONNECT_TIMEOUT_MS: "10" })).toThrow(
      "OPENGENI_SMTP_CONNECT_TIMEOUT_MS must be 1000-60000 (ms)",
    );
    expect(() =>
      load({
        ...smtpEnv,
        OPENGENI_SMTP_CONNECT_TIMEOUT_MS: "30000",
        OPENGENI_SMTP_SEND_TIMEOUT_MS: "5000",
      }),
    ).toThrow("OPENGENI_SMTP_CONNECT_TIMEOUT_MS must not exceed OPENGENI_SMTP_SEND_TIMEOUT_MS");
  });

  test("a Resend key is refused beside SMTP", () => {
    expect(() => load({ ...smtpEnv, OPENGENI_RESEND_API_KEY: "re_test" })).toThrow(
      "OPENGENI_RESEND_API_KEY must be unset when OPENGENI_MANAGED_EMAIL_DELIVERY=smtp",
    );
  });

  test("a configured relay that was not selected fails the boot instead of using Resend", () => {
    expect(() =>
      load({
        ...managedEnv,
        OPENGENI_RESEND_API_KEY: "re_test",
        OPENGENI_SMTP_HOST: "smtp.internal.example.test",
      }),
    ).toThrow(
      "OPENGENI_SMTP_HOST is set but OPENGENI_MANAGED_EMAIL_DELIVERY is resend; set OPENGENI_MANAGED_EMAIL_DELIVERY=smtp",
    );
    expect(() =>
      load({
        ...managedEnv,
        OPENGENI_MANAGED_EMAIL_DELIVERY: "disabled",
        OPENGENI_SMTP_PASSWORD: "SECRET-relay-password",
      }),
    ).toThrow("OPENGENI_SMTP_PASSWORD is set but OPENGENI_MANAGED_EMAIL_DELIVERY is disabled");
  });

  test("the sender address parser refuses anything but one address", () => {
    expect(managedEmailSenderAddress("Example <no-reply@example.test>")).toBe(
      "no-reply@example.test",
    );
    expect(managedEmailSenderAddress(" no-reply@example.test ")).toBe("no-reply@example.test");
    for (const sender of [
      "Example <no-reply@example.test>\r\nBcc: other@example.test",
      "a@example.test, b@example.test",
      "Example <no-reply@example.test> <other@example.test>",
      "Example",
      "",
    ]) {
      expect(managedEmailSenderAddress(sender)).toBeNull();
    }
  });
});

describe("provider item id policy", () => {
  test("defaults to stripping provider item ids with encrypted reasoning round-trip", () => {
    const settings = withEnv({}, () => getSettings());
    expect(settings.openaiProviderItemIds).toBe("strip");
    expect(settings.openaiReasoningEncryptedContent).toBe(true);
  });

  test("can preserve provider item ids and disable encrypted reasoning", () => {
    const settings = withEnv(
      {
        OPENGENI_OPENAI_PROVIDER_ITEM_IDS: "preserve",
        OPENGENI_OPENAI_REASONING_ENCRYPTED_CONTENT: "false",
      },
      () => getSettings(),
    );
    expect(settings.openaiProviderItemIds).toBe("preserve");
    expect(settings.openaiReasoningEncryptedContent).toBe(false);
  });

  test("rejects unknown provider item id policies", () => {
    expect(() =>
      withEnv({ OPENGENI_OPENAI_PROVIDER_ITEM_IDS: "sometimes" }, () => getSettings()),
    ).toThrow();
  });
});

describe("built-in prompt cache key scope", () => {
  test("defaults to the workspace scope", () => {
    expect(withEnv({}, () => getSettings()).openaiPromptCacheKeyScope).toBe("workspace");
  });

  test("the session switch restores per-session keys", () => {
    const settings = withEnv({ OPENGENI_OPENAI_PROMPT_CACHE_KEY_SCOPE: "session" }, () =>
      getSettings(),
    );
    expect(settings.openaiPromptCacheKeyScope).toBe("session");
  });

  test("rejects unknown scopes", () => {
    expect(() =>
      withEnv({ OPENGENI_OPENAI_PROMPT_CACHE_KEY_SCOPE: "account" }, () => getSettings()),
    ).toThrow();
  });
});

describe("backend-gated sandbox required-credential validation", () => {
  test("a backend's creds are NOT required when it is not the active backend", () => {
    // sandboxBackend defaults to docker (no creds). Modal/daytona/etc creds may
    // be entirely absent — only the active backend's creds gate boot.
    const settings = withEnv({}, () => getSettings());
    expect(settings.sandboxBackend).toBe("docker");
    expect(settings.modalTokenId).toBeUndefined();
  });

  test("docker/local/none require no sandbox credentials", () => {
    for (const backend of ["docker", "local", "none"]) {
      expect(() =>
        withEnv({ OPENGENI_SANDBOX_BACKEND: backend }, () => getSettings()),
      ).not.toThrow();
    }
  });

  test("modal requires the token only when sandboxBackend=modal", () => {
    // Backend=modal WITHOUT the token → fails (gated).
    expect(() => withEnv({ OPENGENI_SANDBOX_BACKEND: "modal" }, () => getSettings())).toThrow(
      "OPENGENI_MODAL_TOKEN_ID is required when OPENGENI_SANDBOX_BACKEND=modal",
    );
    // Backend=modal WITH the token (and app name defaulted) → passes.
    expect(() =>
      withEnv(
        {
          OPENGENI_SANDBOX_BACKEND: "modal",
          OPENGENI_MODAL_TOKEN_ID: "ak-test",
          OPENGENI_MODAL_TOKEN_SECRET: "as-test",
        },
        () => getSettings(),
      ),
    ).not.toThrow();
    // The SAME missing-token config but backend=docker → does NOT fail on modal.
    expect(() =>
      withEnv({ OPENGENI_SANDBOX_BACKEND: "docker" }, () => getSettings()),
    ).not.toThrow();
  });

  test("native command supervision is explicit opt-in and false stays disabled", () => {
    for (const [value, expected] of [
      [undefined, false],
      ["false", false],
      ["true", true],
    ] as const) {
      expect(
        withEnv({ OPENGENI_MODAL_COMMAND_SUPERVISION_ENABLED: value }, () => getSettings())
          .modalCommandSupervisionEnabled,
      ).toBe(expected);
    }
  });

  test("production modal+desktop defaults to a public pin and accepts an override", () => {
    const digestRef = `example.azurecr.io/opengeni-desktop@sha256:${"a".repeat(64)}`;
    expect(
      withEnv(
        {
          OPENGENI_ENVIRONMENT: "production",
          OPENGENI_SANDBOX_BACKEND: "modal",
          OPENGENI_SANDBOX_DESKTOP_ENABLED: "true",
          OPENGENI_MODAL_TOKEN_ID: "ak-test",
          OPENGENI_MODAL_TOKEN_SECRET: "as-test",
        },
        () => getSettings(),
      ).modalImageRef,
    ).toBe(DEFAULT_MODAL_IMAGE_REF);
    expect(
      withEnv(
        {
          OPENGENI_ENVIRONMENT: "production",
          OPENGENI_SANDBOX_BACKEND: "modal",
          OPENGENI_SANDBOX_DESKTOP_ENABLED: "true",
          OPENGENI_MODAL_IMAGE_REF: digestRef,
          OPENGENI_MODAL_TOKEN_ID: "ak-test",
          OPENGENI_MODAL_TOKEN_SECRET: "as-test",
        },
        () => getSettings(),
      ).modalImageRef,
    ).toBe(digestRef);
    expect(() =>
      withEnv(
        {
          OPENGENI_ENVIRONMENT: "local",
          OPENGENI_SANDBOX_BACKEND: "modal",
          OPENGENI_SANDBOX_DESKTOP_ENABLED: "true",
          OPENGENI_MODAL_TOKEN_ID: "ak-test",
          OPENGENI_MODAL_TOKEN_SECRET: "as-test",
        },
        () => getSettings(),
      ),
    ).not.toThrow();
  });

  test("parses and validates an immutable Modal image ID", () => {
    const imageId = "im-1234567890123456789012";
    expect(
      withEnv(
        {
          OPENGENI_MODAL_IMAGE_REF:
            "ghcr.io/example/sandbox@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          OPENGENI_MODAL_IMAGE_ID: imageId,
        },
        () => getSettings(),
      ).modalImageId,
    ).toBe(imageId);
    const snapshotImageId = "im-01KZWASVD6W1WEHC1PKN62PAF3";
    expect(
      withEnv({ OPENGENI_MODAL_IMAGE_ID: snapshotImageId }, () => getSettings()).modalImageId,
    ).toBe(snapshotImageId);
    expect(() =>
      withEnv({ OPENGENI_MODAL_IMAGE_ID: "im-not-a-valid-id" }, () => getSettings()),
    ).toThrow();
    expect(() =>
      withEnv({ OPENGENI_MODAL_IMAGE_ID: "im-valid/escape" }, () => getSettings()),
    ).toThrow();
  });

  test("layers new Modal workspaces with directory snapshots by default", () => {
    expect(withEnv({}, () => getSettings()).modalWorkspacePersistence).toBe("snapshot_directory");
    expect(
      withEnv({ OPENGENI_MODAL_WORKSPACE_PERSISTENCE: "snapshot_filesystem" }, () => getSettings())
        .modalWorkspacePersistence,
    ).toBe("snapshot_filesystem");
  });

  test("parses optional Modal CPU and memory reservations", () => {
    const defaults = withEnv({}, () => getSettings());
    expect(defaults.modalSandboxCpu).toBeUndefined();
    expect(defaults.modalSandboxMemoryMiB).toBeUndefined();

    const settings = withEnv(
      {
        OPENGENI_MODAL_SANDBOX_CPU: "1.5",
        OPENGENI_MODAL_SANDBOX_MEMORY_MIB: "2048",
      },
      () => getSettings(),
    );
    expect(settings.modalSandboxCpu).toBe(1.5);
    expect(settings.modalSandboxMemoryMiB).toBe(2048);

    expect(() => withEnv({ OPENGENI_MODAL_SANDBOX_CPU: "0" }, () => getSettings())).toThrow();
    expect(() =>
      withEnv({ OPENGENI_MODAL_SANDBOX_MEMORY_MIB: "2048.5" }, () => getSettings()),
    ).toThrow();
  });

  test("parses optional Modal region placement", () => {
    expect(withEnv({}, () => getSettings()).modalRegions).toBeUndefined();
    expect(withEnv({ OPENGENI_MODAL_REGIONS: "  " }, () => getSettings()).modalRegions).toBe(
      undefined,
    );
    expect(withEnv({ OPENGENI_MODAL_REGIONS: "eu" }, () => getSettings()).modalRegions).toEqual([
      "eu",
    ]);
    expect(
      withEnv({ OPENGENI_MODAL_REGIONS: " US-East-1 , us-west-2" }, () => getSettings())
        .modalRegions,
    ).toEqual(["us-east-1", "us-west-2"]);
    for (const invalid of ["eu,", "eu,eu", "eu west", "1eu"]) {
      expect(() => withEnv({ OPENGENI_MODAL_REGIONS: invalid }, () => getSettings())).toThrow();
    }
  });

  test("keeps sandbox artifact-runtime admission explicit and disabled by default", () => {
    expect(withEnv({}, () => getSettings()).sandboxArtifactRuntimeEnabled).toBe(false);
    expect(
      withEnv({ OPENGENI_SANDBOX_ARTIFACT_RUNTIME_ENABLED: "true" }, () => getSettings())
        .sandboxArtifactRuntimeEnabled,
    ).toBe(true);
  });

  test("daytona requires its api key only when active", () => {
    expect(() => withEnv({ OPENGENI_SANDBOX_BACKEND: "daytona" }, () => getSettings())).toThrow(
      "OPENGENI_DAYTONA_API_KEY is required when OPENGENI_SANDBOX_BACKEND=daytona",
    );
    expect(() =>
      withEnv(
        {
          OPENGENI_SANDBOX_BACKEND: "daytona",
          OPENGENI_DAYTONA_API_KEY: "dk-test",
        },
        () => getSettings(),
      ),
    ).not.toThrow();
    // daytona creds are irrelevant when modal is active (modal has its own gate).
    expect(() =>
      withEnv(
        {
          OPENGENI_SANDBOX_BACKEND: "modal",
          OPENGENI_MODAL_TOKEN_ID: "ak",
          OPENGENI_MODAL_TOKEN_SECRET: "as",
        },
        () => getSettings(),
      ),
    ).not.toThrow();
  });

  test("vercel requires BOTH the token and the project id when active", () => {
    expect(() =>
      withEnv({ OPENGENI_SANDBOX_BACKEND: "vercel", OPENGENI_VERCEL_TOKEN: "vt" }, () =>
        getSettings(),
      ),
    ).toThrow("OPENGENI_VERCEL_PROJECT_ID is required when OPENGENI_SANDBOX_BACKEND=vercel");
    expect(() =>
      withEnv(
        {
          OPENGENI_SANDBOX_BACKEND: "vercel",
          OPENGENI_VERCEL_TOKEN: "vt",
          OPENGENI_VERCEL_PROJECT_ID: "prj",
        },
        () => getSettings(),
      ),
    ).not.toThrow();
  });

  test("e2b connection: the domain is a host name, the addresses are URLs", () => {
    const base = {
      OPENGENI_SANDBOX_BACKEND: "e2b",
      OPENGENI_E2B_API_KEY: "ek",
    };
    const settings = withEnv(
      {
        ...base,
        OPENGENI_E2B_DOMAIN: "sandboxes.example.com:8443",
        OPENGENI_E2B_API_URL: "https://api.example.com",
        OPENGENI_E2B_SANDBOX_URL: "https://envd.example.com",
      },
      () => getSettings(),
    );
    expect(settings.e2bDomain).toBe("sandboxes.example.com:8443");
    expect(settings.e2bApiUrl).toBe("https://api.example.com");
    expect(settings.e2bSandboxUrl).toBe("https://envd.example.com");
    for (const domain of [
      "https://sandboxes.example.com",
      "sandboxes.example.com/x",
      ".example.com",
    ]) {
      expect(() => withEnv({ ...base, OPENGENI_E2B_DOMAIN: domain }, () => getSettings())).toThrow(
        "e2bDomain",
      );
    }
    expect(() =>
      withEnv({ ...base, OPENGENI_E2B_API_URL: "api.example.com" }, () => getSettings()),
    ).toThrow("e2bApiUrl");
  });

  test("runloop/e2b/blaxel/cloudflare each gate their own single credential", () => {
    const cases: Array<[string, string, string]> = [
      ["runloop", "OPENGENI_RUNLOOP_API_KEY", "rk"],
      ["e2b", "OPENGENI_E2B_API_KEY", "ek"],
      ["blaxel", "OPENGENI_BLAXEL_API_KEY", "bk"],
      ["cloudflare", "OPENGENI_CLOUDFLARE_WORKER_URL", "https://worker.example.com"],
    ];
    for (const [backend, envKey, value] of cases) {
      expect(() => withEnv({ OPENGENI_SANDBOX_BACKEND: backend }, () => getSettings())).toThrow(
        `${envKey} is required when OPENGENI_SANDBOX_BACKEND=${backend}`,
      );
      expect(() =>
        withEnv({ OPENGENI_SANDBOX_BACKEND: backend, [envKey]: value }, () => getSettings()),
      ).not.toThrow();
    }
  });

  test("the upgrade check refuses any enabled workload that would still get OpenSandbox", () => {
    const check = (env: Record<string, string>) => () =>
      assertUpgradeWorkloadsSandboxBackendNotRetired(env);
    // Other installers pass nothing: nothing to check.
    expect(check({})).not.toThrow();
    const base = {
      OPENGENI_UPGRADE_CHECK_WORKLOADS: "api,worker",
      OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_CONFIG: "opensandbox",
    };
    expect(check(base)).toThrow("The api would start with OPENGENI_SANDBOX_BACKEND=opensandbox");
    // The runtime Secret wins over the ConfigMap, a workload's own value over both.
    expect(
      check({
        ...base,
        OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_SECRET: "compute",
      }),
    ).not.toThrow();
    expect(
      check({
        ...base,
        OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_API: "compute",
        OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_WORKER: "compute",
      }),
    ).not.toThrow();
    expect(
      check({
        OPENGENI_UPGRADE_CHECK_WORKLOADS: "api,worker",
        OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_SECRET: "compute",
        OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_WORKER: " OpenSandbox ",
      }),
    ).toThrow(`The worker would start with ${RETIRED_OPENSANDBOX_BACKEND_MESSAGE}`);
    // Kubernetes expands $(NAME) in the workload's own pod, with variables the
    // check doesn't have, so such a value is refused rather than trusted.
    expect(
      check({
        OPENGENI_UPGRADE_CHECK_WORKLOADS: "api",
        OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_API: "$(RUNTIME_BACKEND)",
      }),
    ).toThrow("The api sets OPENGENI_SANDBOX_BACKEND through Kubernetes variable expansion");
  });

  test("a deployment that still selects the removed OpenSandbox backend stops with the switch instructions", () => {
    for (const value of ["opensandbox", " OpenSandbox "]) {
      expect(() => withEnv({ OPENGENI_SANDBOX_BACKEND: value }, () => getSettings())).toThrow(
        RETIRED_OPENSANDBOX_BACKEND_MESSAGE,
      );
    }
    expect(RETIRED_OPENSANDBOX_BACKEND_MESSAGE).toContain("OpenSandbox was removed");
    expect(RETIRED_OPENSANDBOX_BACKEND_MESSAGE).toContain("OPENGENI_SANDBOX_BACKEND=compute");
    expect(RETIRED_OPENSANDBOX_BACKEND_MESSAGE).toContain("/dev/kvm");
    expect(RETIRED_OPENSANDBOX_BACKEND_MESSAGE).toContain("OPENGENI_SANDBOX_BACKEND=selfhosted");
    // Its old settings alone are ignored with a warning, so a switched
    // deployment that still carries them keeps booting.
    expect(() =>
      withEnv(
        {
          OPENGENI_SANDBOX_BACKEND: "docker",
          OPENGENI_OPENSANDBOX_BASE_URL: "http://opensandbox-server.opensandbox.svc:8080",
          OPENGENI_OPENSANDBOX_API_KEY: "unused",
          OPENGENI_OPENSANDBOX_IMAGE: "registry.example.com/opengeni:latest",
        },
        () => getSettings(),
      ),
    ).not.toThrow();
    expect(retiredDeploymentSwitchNames()).toEqual(
      expect.arrayContaining([
        "OPENGENI_OPENSANDBOX_BASE_URL",
        "OPENGENI_OPENSANDBOX_API_KEY",
        "OPENGENI_OPENSANDBOX_IMAGE",
        "OPENGENI_OPENSANDBOX_KUBERNETES_INVENTORY_NAMESPACE",
      ]),
    );
  });

  test("a route stored on the removed OpenSandbox backend runs on the deployment's backend", () => {
    const settings = withEnv({ OPENGENI_SANDBOX_BACKEND: "docker" }, () => getSettings());
    expect(currentSandboxBackendFor(settings, "opensandbox")).toBe("docker");
    expect(currentSandboxBackendFor(settings, "modal")).toBe("modal");
    expect(currentSandboxBackendFor(settings, "selfhosted")).toBe("selfhosted");
    expect(sandboxBackendServed(settings, "opensandbox")).toBe(false);
    const stored = { id: "session-1", sandboxBackend: "opensandbox" as const };
    expect(withCurrentSandboxBackend(settings, stored)).toEqual({
      id: "session-1",
      sandboxBackend: "docker",
    });
    // Every other stored backend is returned as the same object.
    const current = { id: "session-2", sandboxBackend: "selfhosted" as const };
    expect(withCurrentSandboxBackend(settings, current)).toBe(current);
  });

  test("the modal token stays a both-or-neither pair regardless of the active backend", () => {
    // Half-configured Modal token while backend=docker: still a misconfig.
    expect(() =>
      withEnv(
        {
          OPENGENI_SANDBOX_BACKEND: "docker",
          OPENGENI_MODAL_TOKEN_ID: "only-id",
        },
        () => getSettings(),
      ),
    ).toThrow(
      "OPENGENI_MODAL_TOKEN_ID and OPENGENI_MODAL_TOKEN_SECRET must both be set or both omitted",
    );
  });

  test("compute is validated only when selected and needs the gateway and relay", () => {
    // Not selected: nothing compute-related is required.
    expect(() =>
      withEnv({ OPENGENI_SANDBOX_BACKEND: "docker" }, () => getSettings()),
    ).not.toThrow();
    expect(() => withEnv({ OPENGENI_SANDBOX_BACKEND: "compute" }, () => getSettings())).toThrow(
      "OPENGENI_COMPUTE_API_URL is required",
    );
    const ready = {
      OPENGENI_SANDBOX_BACKEND: "compute",
      OPENGENI_COMPUTE_API_URL: "http://compute.test:8080",
      OPENGENI_COMPUTE_API_KEY: "k",
      OPENGENI_COMPUTE_LINK_URL: "wss://opengeni.test/v1/compute/agent-link",
      OPENGENI_SELFHOSTED_RELAY_URL: "wss://relay.opengeni.test",
      OPENGENI_DELEGATION_SECRET: "delegation-secret",
    };
    const settings = withEnv(ready, () => getSettings());
    expect(computeSettingsIssues(settings)).toEqual([]);
    expect(computeGatewayConfigured(settings)).toBe(true);
    expect(settings.computeVcpus).toBe(2);
    expect(settings.computeMemoryMib).toBe(4096);
    expect(settings.computeDiskMib).toBeUndefined();
    expect(
      withEnv({ ...ready, OPENGENI_COMPUTE_DISK_MIB: "32768" }, () => getSettings()).computeDiskMib,
    ).toBe(32_768);
    expect(() =>
      withEnv({ ...ready, OPENGENI_COMPUTE_DISK_MIB: "0" }, () => getSettings()),
    ).toThrow();
    expect(() =>
      withEnv({ ...ready, OPENGENI_COMPUTE_LINK_URL: undefined }, () => getSettings()),
    ).toThrow("OPENGENI_COMPUTE_LINK_URL is required");
    expect(() =>
      withEnv({ ...ready, OPENGENI_SELFHOSTED_RELAY_URL: undefined }, () => getSettings()),
    ).toThrow("OPENGENI_SELFHOSTED_RELAY_URL and the relay token secret are required");
    expect(() =>
      withEnv({ ...ready, OPENGENI_COMPUTE_MEMORY_REQUEST_MIB: "8192" }, () => getSettings()),
    ).toThrow("OPENGENI_COMPUTE_MEMORY_REQUEST_MIB must not exceed");
    const production = {
      ...settings,
      environment: "production" as const,
      computeLinkUrl: "ws://opengeni.test/v1/compute/agent-link",
    };
    expect(
      computeSettingsIssues(production).some((issue) => issue.includes("must use https")),
    ).toBe(true);
    expect(computeSettingsIssues(production).some((issue) => issue.includes("wss:// URL"))).toBe(
      true,
    );
    // Modal stays the default and compute is never required by default.
    expect(computeGatewayConfigured(withEnv({}, () => getSettings()))).toBe(false);
  });

  test("the large compute size is offered only when configured and keeps the default unchanged", () => {
    const ready = {
      OPENGENI_SANDBOX_BACKEND: "compute",
      OPENGENI_COMPUTE_API_URL: "http://compute.test:8080",
      OPENGENI_COMPUTE_API_KEY: "k",
      OPENGENI_COMPUTE_LINK_URL: "wss://opengeni.test/v1/compute/agent-link",
      OPENGENI_SELFHOSTED_RELAY_URL: "wss://relay.opengeni.test",
      OPENGENI_DELEGATION_SECRET: "delegation-secret",
      OPENGENI_COMPUTE_VCPUS: "4",
      OPENGENI_COMPUTE_MEMORY_MIB: "8192",
      OPENGENI_COMPUTE_MEMORY_REQUEST_MIB: "4096",
      OPENGENI_COMPUTE_CPU_REQUEST_MILLIS: "64",
    };
    const plain = withEnv(ready, () => getSettings());
    expect(plain.sandboxSize).toBe("standard");
    expect(sandboxSizeOffered(plain, "compute", "large")).toBe(false);
    expect(sandboxSizeOffered(plain, "compute", "standard")).toBe(true);
    // Not configured: a large request gets the standard shape, unchanged.
    const standard = {
      size: "standard",
      vcpus: 4,
      memoryMib: 8192,
      memoryRequestMib: 4096,
      cpuRequestMillis: 64,
    };
    expect(computeSandboxShape(plain)).toEqual(standard);
    expect(computeSandboxShape(settingsForSandboxSize(plain, "large"))).toEqual(standard);
    expect(sandboxSizeWarmRateFactor(plain)).toBe(1);

    const offered = withEnv(
      {
        ...ready,
        OPENGENI_COMPUTE_LARGE_VCPUS: "8",
        OPENGENI_COMPUTE_LARGE_MEMORY_MIB: "16384",
        OPENGENI_COMPUTE_LARGE_MEMORY_REQUEST_MIB: "8192",
      },
      () => getSettings(),
    );
    expect(computeSettingsIssues(offered)).toEqual([]);
    expect(sandboxSizeOffered(offered, "compute", "large")).toBe(true);
    // Only compute has a large shape.
    expect(sandboxSizeOffered(offered, "modal", "large")).toBe(false);
    // The default stays the standard shape for every box that does not ask.
    expect(computeSandboxShape(offered)).toEqual(standard);
    expect(computeSandboxShape(settingsForSandboxSize(offered, null))).toEqual(standard);
    expect(computeSandboxShape(settingsForSandboxSize(offered, "large"))).toEqual({
      size: "large",
      vcpus: 8,
      memoryMib: 16_384,
      memoryRequestMib: 8192,
      // An unset request scales with the box: twice the processors, twice the CPU request.
      cpuRequestMillis: 128,
    });
    // A Free or unpaid organization's box is never large.
    expect(
      computeSandboxShape({
        ...settingsForSandboxSize(offered, "large"),
        sandboxResourceClass: "unpaid",
      }).size,
    ).toBe("standard");
    // Warm time is priced by the larger of the processor and memory ratios.
    expect(sandboxSizeWarmRateFactor(offered)).toBe(2);
    expect(
      sandboxSizeWarmRateFactor({
        ...offered,
        computeLargeVcpus: 16,
        computeLargeMemoryMib: 12_288,
      }),
    ).toBe(4);
    expect(settingsForSandboxSize(offered, "standard")).toBe(offered);

    // A large memory request above the large memory is a problem with the
    // large size alone: it is not offered, and the deployment still boots.
    const overRequest = withEnv(
      {
        ...ready,
        OPENGENI_COMPUTE_LARGE_MEMORY_MIB: "16384",
        OPENGENI_COMPUTE_LARGE_MEMORY_REQUEST_MIB: "32768",
      },
      () => getSettings(),
    );
    expect(computeLargeSizeIssues(overRequest)).toEqual([
      "OPENGENI_COMPUTE_LARGE_MEMORY_REQUEST_MIB must not exceed OPENGENI_COMPUTE_LARGE_MEMORY_MIB",
    ]);
    expect(sandboxSizeOffered(overRequest, "compute", "large")).toBe(false);
  });

  test("a large box books what it uses, falls back with its disk, and is priced from its own shape", () => {
    const ready = {
      OPENGENI_SANDBOX_BACKEND: "compute",
      OPENGENI_COMPUTE_API_URL: "http://compute.test:8080",
      OPENGENI_COMPUTE_API_KEY: "k",
      OPENGENI_COMPUTE_LINK_URL: "wss://opengeni.test/v1/compute/agent-link",
      OPENGENI_SELFHOSTED_RELAY_URL: "wss://relay.opengeni.test",
      OPENGENI_DELEGATION_SECRET: "delegation-secret",
      OPENGENI_COMPUTE_VCPUS: "4",
      OPENGENI_COMPUTE_MEMORY_MIB: "8192",
      OPENGENI_COMPUTE_MEMORY_REQUEST_MIB: "4096",
      OPENGENI_COMPUTE_CPU_REQUEST_MILLIS: "64",
    };
    // Only the large memory set: its requests scale by the memory and
    // processor ratios instead of booking the standard request.
    const memoryOnly = withEnv({ ...ready, OPENGENI_COMPUTE_LARGE_MEMORY_MIB: "16384" }, () =>
      getSettings(),
    );
    expect(memoryOnly.computeLargeMaxPerOrganization).toBe(3);
    expect(computeSandboxShape(memoryOnly, "large")).toEqual({
      size: "large",
      vcpus: 4,
      memoryMib: 16_384,
      memoryRequestMib: 8192,
      cpuRequestMillis: 64,
    });
    // The standard shape is untouched by any large setting.
    expect(computeSandboxShape(memoryOnly, "standard")).toEqual({
      size: "standard",
      vcpus: 4,
      memoryMib: 8192,
      memoryRequestMib: 4096,
      cpuRequestMillis: 64,
    });

    // A fallback keeps a longer large disk, so a workspace saved from a large
    // box still fits; otherwise it is exactly the standard shape.
    const disk = withEnv(
      {
        ...ready,
        OPENGENI_COMPUTE_DISK_MIB: "20480",
        OPENGENI_COMPUTE_LARGE_MEMORY_MIB: "16384",
        OPENGENI_COMPUTE_LARGE_DISK_MIB: "40960",
      },
      () => getSettings(),
    );
    expect(computeSandboxFallbackShape(disk)).toEqual({
      ...computeSandboxShape(disk, "standard"),
      diskMib: 40_960,
    });
    expect(computeSandboxFallbackShape(memoryOnly)).toEqual(
      computeSandboxShape(memoryOnly, "standard"),
    );

    // Priced from the box's own shape: switching the large size off while a
    // large box runs keeps its factor.
    expect(sandboxShapeWarmRateFactor(memoryOnly, { vcpus: 8, memoryMib: 16_384 })).toBe(2);
    const off = withEnv(ready, () => getSettings());
    expect(sandboxSizeWarmRateFactor(off)).toBe(1);
    expect(sandboxShapeWarmRateFactor(off, { vcpus: 8, memoryMib: 16_384 })).toBe(2);
    expect(sandboxShapeWarmRateFactor(off, { vcpus: 4, memoryMib: 8192 })).toBe(1);

    const large_ = { sandboxBackend: "compute", sandboxSize: "large" as const };
    // A large size that is not bigger than the standard one is not offered and
    // is logged; the deployment boots, compute stays ready and every box is
    // standard. Raising the standard size to the large one is the same case.
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      for (const large of [
        { OPENGENI_COMPUTE_LARGE_MEMORY_MIB: "8192" },
        {
          OPENGENI_COMPUTE_LARGE_MEMORY_MIB: "4096",
          OPENGENI_COMPUTE_LARGE_VCPUS: "8",
        },
        {
          OPENGENI_COMPUTE_LARGE_MEMORY_MIB: "16384",
          OPENGENI_COMPUTE_LARGE_VCPUS: "2",
        },
        {
          OPENGENI_COMPUTE_MEMORY_MIB: "16384",
          OPENGENI_COMPUTE_LARGE_MEMORY_MIB: "16384",
        },
        {
          OPENGENI_COMPUTE_LARGE_MEMORY_MIB: "16384",
          OPENGENI_COMPUTE_LARGE_CPU_REQUEST_MILLIS: "64000",
        },
      ]) {
        const settings = withEnv({ ...ready, ...large }, () => getSettings());
        expect(computeSettingsIssues(settings)).toEqual([]);
        expect(computeLargeSizeIssues(settings).length).toBe(1);
        expect(sandboxSizeOffered(settings, "compute", "large")).toBe(false);
        expect(largeSandboxRequest(settings, large_)).toEqual({});
        expect(computeSandboxShape(settings, "large").size).toBe("standard");
        expect(sandboxSizeWarmRateFactor(settings)).toBe(1);
      }
      expect(
        warn.mock.calls.some((call) =>
          String(call[0]).includes("large compute sandbox size is not offered"),
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
    expect(largeSandboxRequest(memoryOnly, large_)).toEqual({
      sandboxSize: { size: "large", maxPerOrganization: 3 },
    });
    expect(
      largeSandboxRequest(memoryOnly, {
        sandboxBackend: "compute",
        sandboxSize: null,
      }),
    ).toEqual({});
    expect(largeSandboxRequest(memoryOnly, { ...large_, sandboxBackend: "modal" })).toEqual({});
  });

  test("SANDBOX_REQUIRED_ENV + requiredSandboxEnvForBackend agree", () => {
    expect(requiredSandboxEnvForBackend("modal")).toEqual([
      "OPENGENI_MODAL_APP_NAME",
      "OPENGENI_MODAL_TOKEN_ID",
      "OPENGENI_MODAL_TOKEN_SECRET",
    ]);
    expect(requiredSandboxEnvForBackend("opensandbox")).toEqual([]);
    expect(requiredSandboxEnvForBackend("docker")).toEqual([]);
    // every backend in the table maps to a (possibly empty) env list.
    for (const backend of Object.keys(SANDBOX_REQUIRED_ENV)) {
      expect(
        Array.isArray(requiredSandboxEnvForBackend(backend as keyof typeof SANDBOX_REQUIRED_ENV)),
      ).toBe(true);
    }
  });
});

describe("sandbox lease cadence vs box idle timeout (sandbox-file-persistence)", () => {
  test("the durable capture gate outlives provider snapshot settlement but remains bounded", () => {
    expect(sandboxArchiveCaptureTimeoutMs({ sandboxSnapshotTimeoutMs: 10_000 })).toBe(20_000);
    expect(sandboxArchiveCaptureTimeoutMs({ sandboxSnapshotTimeoutMs: 40_000 })).toBe(50_000);
    expect(sandboxArchiveCaptureTimeoutMs({ sandboxSnapshotTimeoutMs: 3_590_000 })).toBe(3_600_000);
  });

  test("caller transition waiting covers dispatch plus one successor without charging dead-holder TTL", () => {
    expect(
      sandboxLifecycleTransitionWaitMs({
        sandboxSnapshotTimeoutMs: 60_000,
        sandboxLeaseReaperPeriodMs: 30_000,
      }),
    ).toBe(110_000);
    expect(
      sandboxLifecycleTransitionWaitMs({
        sandboxSnapshotTimeoutMs: 3_590_000,
        sandboxLeaseReaperPeriodMs: 30_000,
      }),
    ).toBe(60 * 60_000);
    expect(
      sandboxLifecycleTransitionWaitMs({
        sandboxSnapshotTimeoutMs: 60_000,
        sandboxDrainSnapshotTimeoutMs: 30 * 60_000,
        sandboxLeaseReaperPeriodMs: 30_000,
      }),
    ).toBe(30 * 60_000 + 50_000);
  });

  test("drain snapshots can use extended recovery headroom without changing ordinary snapshots", () => {
    const settings = withEnv(
      { OPENGENI_SANDBOX_DRAIN_SNAPSHOT_TIMEOUT_MS: String(30 * 60_000) },
      () => getSettings(),
    );
    expect(settings.sandboxSnapshotTimeoutMs).toBe(60_000);
    expect(settings.sandboxDrainSnapshotTimeoutMs).toBe(30 * 60_000);
  });

  test("a drain's provider snapshot timeout is separate from, and never below, its wait", () => {
    const defaults = getSettings();
    expect(defaults.sandboxDrainProviderSnapshotTimeoutMs).toBe(600_000);
    expect(effectiveSandboxDrainProviderSnapshotTimeoutMs(defaults, 60_000)).toBe(600_000);
    // Staging's 10-minute wait still leaves the provider room to finish late.
    expect(effectiveSandboxDrainProviderSnapshotTimeoutMs(defaults, 600_000)).toBe(1_200_000);
    expect(effectiveSandboxDrainProviderSnapshotTimeoutMs(defaults, 20 * 60_000)).toBe(40 * 60_000);
    expect(effectiveSandboxDrainProviderSnapshotTimeoutMs(defaults, 30 * 60_000)).toBe(
      60 * 60_000 - 10_000,
    );
    const configured = withEnv(
      {
        OPENGENI_SANDBOX_DRAIN_PROVIDER_SNAPSHOT_TIMEOUT_MS: String(20 * 60_000),
      },
      () => getSettings(),
    );
    expect(effectiveSandboxDrainProviderSnapshotTimeoutMs(configured, 60_000)).toBe(20 * 60_000);
    expect(() =>
      withEnv(
        {
          OPENGENI_SANDBOX_DRAIN_PROVIDER_SNAPSHOT_TIMEOUT_MS: String(60 * 60_000),
        },
        () => getSettings(),
      ),
    ).toThrow();
  });

  test("an explicit drain budget must fit dispatch, capture, and handoff inside the wait ceiling", () => {
    expect(() =>
      withEnv(
        {
          OPENGENI_SANDBOX_DRAIN_SNAPSHOT_TIMEOUT_MS: String(3_590_000),
          OPENGENI_SANDBOX_ROTATION_LEAD_MS: "4000000",
        },
        () => getSettings(),
      ),
    ).toThrow(/requires a sandbox lifecycle transition wait/i);
    const settings = withEnv(
      {
        OPENGENI_SANDBOX_DRAIN_SNAPSHOT_TIMEOUT_MS: String(3_550_000),
        OPENGENI_SANDBOX_ROTATION_LEAD_MS: "4000000",
      },
      () => getSettings(),
    );
    expect(sandboxLifecycleTransitionWaitMs(settings)).toBe(60 * 60_000);
  });

  test("snapshot configuration cannot consume the durable claim's settlement window", () => {
    expect(() =>
      withEnv({ OPENGENI_SANDBOX_SNAPSHOT_TIMEOUT_MS: String(60 * 60_000) }, () => getSettings()),
    ).toThrow();
    expect(
      withEnv(
        {
          OPENGENI_SANDBOX_SNAPSHOT_TIMEOUT_MS: String(59 * 60_000 + 30_000),
          // Preserve the independent rotation-safety invariant while probing
          // the exact schema ceiling.
          OPENGENI_SANDBOX_ROTATION_LEAD_MS: String(63 * 60_000),
        },
        () => getSettings(),
      ).sandboxSnapshotTimeoutMs,
    ).toBe(59 * 60_000 + 30_000);
    expect(() =>
      withEnv({ OPENGENI_SANDBOX_DRAIN_SNAPSHOT_TIMEOUT_MS: String(60 * 60_000) }, () =>
        getSettings(),
      ),
    ).toThrow();
  });

  test("idle timeout defaults to the hard lifetime and the default cadence passes boot", () => {
    const settings = withEnv({}, () => getSettings());
    // Default config: idleGrace 900s + reaper 30s = 930s warm window must fit under
    // the effective box idle timeout — which defaults to the hard lifetime (86400s).
    expect(effectiveModalIdleTimeoutSeconds(settings)).toBe(settings.modalTimeoutSeconds);
    expect(effectiveModalIdleTimeoutSeconds(settings)).toBe(86_400);
    expect(settings.sandboxRotationLeadMs).toBe(3_600_000);
    expect(settings.sandboxRotationBatchSize).toBe(32);
    expect(settings.sandboxLeaseReaperPeriodMs + settings.sandboxIdleGraceMs).toBeLessThan(
      effectiveModalIdleTimeoutSeconds(settings) * 1000,
    );
  });

  test("an explicit idle timeout overrides the default", () => {
    const settings = withEnv({ OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS: "1200" }, () => getSettings());
    expect(effectiveModalIdleTimeoutSeconds(settings)).toBe(1200);
  });

  test("rotation lead derives from a short provider lifetime when not explicitly pinned", () => {
    const settings = withEnv(
      {
        OPENGENI_SANDBOX_BACKEND: "modal",
        OPENGENI_MODAL_TOKEN_ID: "ak",
        OPENGENI_MODAL_TOKEN_SECRET: "as",
        OPENGENI_MODAL_TIMEOUT_SECONDS: "300",
      },
      () => getSettings(),
    );
    expect(settings.sandboxRotationLeadMs).toBe(250_001);
    expect(settings.sandboxIdleGraceMs).toBe(60_000);
  });

  test("default rotation lead reserves the larger ordinary capture when drain timeout is shorter", () => {
    const settings = withEnv(
      {
        OPENGENI_SANDBOX_BACKEND: "modal",
        OPENGENI_MODAL_TOKEN_ID: "ak",
        OPENGENI_MODAL_TOKEN_SECRET: "as",
        OPENGENI_MODAL_TIMEOUT_SECONDS: "300",
        OPENGENI_SANDBOX_SNAPSHOT_TIMEOUT_MS: "100000",
        OPENGENI_SANDBOX_DRAIN_SNAPSHOT_TIMEOUT_MS: "60000",
      },
      () => getSettings(),
    );
    expect(settings.sandboxRotationLeadMs).toBe(290_001);
  });

  test("viewer-only idle drain defaults to 30 minutes and 0 disables it", () => {
    const defaults = withEnv({}, () => getSettings());
    expect(defaults.sandboxViewerIdleDrainMs).toBe(1_800_000);
    const tuned = withEnv({ OPENGENI_SANDBOX_VIEWER_IDLE_DRAIN_MS: "600000" }, () => getSettings());
    expect(tuned.sandboxViewerIdleDrainMs).toBe(600_000);
    const off = withEnv({ OPENGENI_SANDBOX_VIEWER_IDLE_DRAIN_MS: "0" }, () => getSettings());
    expect(off.sandboxViewerIdleDrainMs).toBe(0);
  });

  test("host-provisioned organizations have an unbounded embedded plan tier", () => {
    expect(DEFAULT_SANDBOX_PLAN_LIMITS.embedded).toEqual({});
    expect(
      parseSandboxPlanLimitsJson('{"embedded":{"viewerOnlyBoxesPerOrganization":40}}').embedded,
    ).toEqual({ viewerOnlyBoxesPerOrganization: 40 });
  });

  test("young Free self-serve organizations have a new plan tier with one viewer-only box", () => {
    expect(DEFAULT_SANDBOX_PLAN_LIMITS.new).toEqual({
      organizationsYoungerThanMs: 259_200_000,
      viewerOnlyBoxesPerOrganization: 1,
      viewerOnlyBoxesPerMember: 1,
      ...unpaidBounds,
    });
    expect(
      parseSandboxPlanLimitsJson('{"new":{"organizationsYoungerThanMs":3600000}}').new,
    ).toEqual({ organizationsYoungerThanMs: 3_600_000 });
  });

  const unpaidBounds = {
    runningBoxesPerOrganization: 2,
    runningBoxesPerPerson: 2,
    boxSecondsPerOrganizationPerDay: 43_200,
    boxSecondsPerPersonPerDay: 43_200,
    idleDrainAllHolders: true,
    cardTrialBoxSeconds: 600,
  };

  test("unpaid tiers get 10 box-minutes for agent turns before the card gate asks for a card", () => {
    expect(DEFAULT_SANDBOX_PLAN_LIMITS.free?.cardTrialBoxSeconds).toBe(600);
    expect(DEFAULT_SANDBOX_PLAN_LIMITS.restricted?.cardTrialBoxSeconds).toBeUndefined();
    expect(DEFAULT_SANDBOX_PLAN_LIMITS.pro?.cardTrialBoxSeconds).toBeUndefined();
    expect(parseSandboxPlanLimitsJson('{"free":{"cardTrialBoxSeconds":0}}').free).toEqual({
      cardTrialBoxSeconds: 0,
    });
    expect(() => parseSandboxPlanLimitsJson('{"free":{"cardTrialBoxSeconds":-1}}')).toThrow(
      "non-negative integer",
    );
    // A paying customer has no card trial to spend.
    expect(
      sandboxPlanLimitForStanding(DEFAULT_SANDBOX_PLAN_LIMITS, {
        tier: "free",
        paidHistory: true,
      }).cardTrialBoxSeconds,
    ).toBe(undefined);
  });

  test("unpaid tiers share two running boxes, two per person and 12 box-hours a day", () => {
    expect(DEFAULT_SANDBOX_PLAN_LIMITS.free).toEqual({
      viewerOnlyBoxesPerOrganization: 2,
      viewerOnlyBoxesPerMember: 1,
      ...unpaidBounds,
    });
    // An organization with no plan row yet (a new signup before enrollment)
    // is bounded like Free, never unbounded and never closed.
    expect(DEFAULT_SANDBOX_PLAN_LIMITS.none).toEqual({
      viewerOnlyBoxesPerOrganization: 1,
      viewerOnlyBoxesPerMember: 1,
      ...unpaidBounds,
    });
  });

  test("a plan-less organization is unpaid and bounded like Free only with subscription plans on", () => {
    const plansOn = withEnv(
      {
        OPENGENI_SUBSCRIPTION_PLANS_ENABLED: "true",
        OPENGENI_SANDBOX_OWNERSHIP_ENABLED: "true",
      },
      () => getSettings(),
    );
    const plansOff = withEnv({}, () => getSettings());
    expect(plansOff.subscriptionPlansEnabled).toBe(false);
    // With plans on, a plan-less organization is waiting for Free enrollment.
    expect(sandboxPlanLimits(plansOn).none).toEqual(DEFAULT_SANDBOX_PLAN_LIMITS.none);
    expect(sandboxPlanTierUnpaid("none", { subscriptionPlansEnabled: true })).toBe(true);
    expect(sandboxPlanTierUnpaid("none")).toBe(true);
    expect(
      sandboxResourceClassForPlanTier("none", {
        subscriptionPlansEnabled: true,
      }),
    ).toBe("unpaid");
    expect(settingsForSandboxPlanTier(plansOn, "none").sandboxResourceClass).toBe("unpaid");
    // Without plans no organization ever gets a plan row: `none` is every
    // organization's ordinary tier, unbounded and on the standard ceilings.
    const withoutPlans = sandboxPlanLimits(plansOff);
    expect(Object.hasOwn(withoutPlans, "none")).toBe(false);
    expect(withoutPlans).toEqual(
      Object.fromEntries(
        Object.entries(DEFAULT_SANDBOX_PLAN_LIMITS).filter(([tier]) => tier !== "none"),
      ),
    );
    expect(sandboxPlanTierUnpaid("none", { subscriptionPlansEnabled: false })).toBe(false);
    expect(
      sandboxResourceClassForPlanTier("none", {
        subscriptionPlansEnabled: false,
      }),
    ).toBe("standard");
    expect(settingsForSandboxPlanTier(plansOff, "none")).toBe(plansOff);
    // Every other tier keeps its meaning either way, and an operator's own
    // table still applies.
    for (const subscriptionPlansEnabled of [true, false]) {
      for (const tier of ["free", "new", "restricted"]) {
        expect(sandboxPlanTierUnpaid(tier, { subscriptionPlansEnabled })).toBe(true);
      }
      for (const tier of ["pro", "max", "enterprise", "embedded", null]) {
        expect(sandboxPlanTierUnpaid(tier, { subscriptionPlansEnabled })).toBe(false);
      }
    }
    expect(
      sandboxPlanLimits({
        ...plansOff,
        sandboxPlanLimitsJson: '{"none":{"runningBoxesPerOrganization":4}}',
      }).none,
    ).toEqual({ runningBoxesPerOrganization: 4 });
  });

  test("a held or denied organization that has not paid gets no sandbox at all", () => {
    expect(DEFAULT_SANDBOX_PLAN_LIMITS.restricted).toMatchObject({
      viewerOnlyBoxesPerOrganization: 0,
      viewerOnlyBoxesPerMember: 0,
      runningBoxesPerOrganization: 0,
      runningBoxesPerPerson: 0,
      boxSecondsPerOrganizationPerDay: 0,
      boxSecondsPerPersonPerDay: 0,
      idleDrainAllHolders: true,
    });
  });

  test("paid and host-provisioned tiers get none of the unpaid bounds", () => {
    for (const tier of ["pro", "max", "enterprise", "embedded"]) {
      const limit = DEFAULT_SANDBOX_PLAN_LIMITS[tier] ?? {};
      expect(limit.runningBoxesPerPerson).toBeUndefined();
      expect(limit.boxSecondsPerOrganizationPerDay).toBeUndefined();
      expect(limit.boxSecondsPerPersonPerDay).toBeUndefined();
      expect(limit.idleDrainAllHolders).toBeUndefined();
    }
  });

  test("plan limits JSON parses the new counts and the idle-drain flag", () => {
    expect(
      parseSandboxPlanLimitsJson(
        '{"free":{"runningBoxesPerPerson":3,"boxSecondsPerOrganizationPerDay":3600,"boxSecondsPerPersonPerDay":7200,"idleDrainAllHolders":false}}',
      ).free,
    ).toEqual({
      runningBoxesPerPerson: 3,
      boxSecondsPerOrganizationPerDay: 3600,
      boxSecondsPerPersonPerDay: 7200,
      idleDrainAllHolders: false,
    });
    expect(() => parseSandboxPlanLimitsJson('{"free":{"idleDrainAllHolders":"yes"}}')).toThrow(
      "must be a boolean",
    );
    expect(() => parseSandboxPlanLimitsJson('{"free":{"runningBoxesPerPerson":-1}}')).toThrow();
  });

  test("every Modal box gets CPU and memory ceilings by its organization's resource class", () => {
    const settings = withEnv({}, () => getSettings());
    expect(settings.sandboxResourceClass).toBe("standard");
    expect(modalSandboxResourceBounds(settings)).toEqual({
      cpu: 0.125,
      cpuLimit: 16,
      memoryMiB: 128,
      memoryLimitMiB: 32_768,
    });
    for (const tier of ["free", "new", "none", "restricted"]) {
      expect(sandboxResourceClassForPlanTier(tier)).toBe("unpaid");
    }
    for (const tier of ["pro", "max", "enterprise", "embedded", null, undefined]) {
      expect(sandboxResourceClassForPlanTier(tier)).toBe("standard");
    }
    const unpaid = settingsForSandboxPlanTier(settings, "free");
    expect(modalSandboxResourceBounds(unpaid)).toEqual({
      cpu: 0.125,
      cpuLimit: 2,
      memoryMiB: 128,
      memoryLimitMiB: 4096,
    });
    expect(settingsForSandboxPlanTier(settings, "pro")).toBe(settings);
    // An unpaid-tier organization that bought credit or had a paid
    // subscription is a paying customer: the standard ceilings and a paid
    // plan's limits, not the unpaid bounds.
    expect(sandboxResourceClassForPlanTier("free", { paidHistory: true })).toBe("standard");
    expect(settingsForSandboxPlanTier(settings, "free", { paidHistory: true })).toBe(settings);
    for (const tier of ["free", "new", "none"]) {
      expect(
        sandboxPlanLimitTier(DEFAULT_SANDBOX_PLAN_LIMITS, {
          tier,
          paidHistory: true,
        }),
      ).toBe("pro");
      expect(
        sandboxPlanLimitForStanding(DEFAULT_SANDBOX_PLAN_LIMITS, {
          tier,
          paidHistory: true,
        }),
      ).toBe(DEFAULT_SANDBOX_PLAN_LIMITS.pro!);
      // One that never paid keeps its tier's bounds.
      expect(
        sandboxPlanLimitForStanding(DEFAULT_SANDBOX_PLAN_LIMITS, {
          tier,
          paidHistory: false,
        }),
      ).toBe(DEFAULT_SANDBOX_PLAN_LIMITS[tier]!);
      expect(sandboxPlanLimitForStanding(DEFAULT_SANDBOX_PLAN_LIMITS, { tier })).toBe(
        DEFAULT_SANDBOX_PLAN_LIMITS[tier]!,
      );
    }
    // Paid plans keep their own tier; restricted and unbounded tiers are
    // never raised to a paid plan's limits.
    for (const tier of ["pro", "max", "enterprise", "embedded", "restricted"]) {
      expect(
        sandboxPlanLimitTier(DEFAULT_SANDBOX_PLAN_LIMITS, {
          tier,
          paidHistory: true,
        }),
      ).toBe(tier);
    }
    const withoutPlans = parseSandboxPlanLimitsJson("", {
      subscriptionPlansEnabled: false,
    });
    expect(
      sandboxPlanLimitForStanding(withoutPlans, {
        tier: "none",
        paidHistory: true,
      }),
    ).toEqual({});
    // Without subscription plans `none` is every organization's ordinary
    // tier: an operator's caps on it hold for one that bought credit too.
    const noneCaps = parseSandboxPlanLimitsJson(
      '{"none":{"runningBoxesPerOrganization":1,"viewerOnlyBoxesPerOrganization":1}}',
      { subscriptionPlansEnabled: false },
    );
    const plansOff = { subscriptionPlansEnabled: false };
    expect(sandboxPlanLimitTier(noneCaps, { tier: "none", paidHistory: true }, plansOff)).toBe(
      "none",
    );
    expect(
      sandboxPlanLimitForStanding(noneCaps, { tier: "none", paidHistory: true }, plansOff),
    ).toEqual({
      runningBoxesPerOrganization: 1,
      viewerOnlyBoxesPerOrganization: 1,
    });
    // Free stays an unpaid tier there and is still raised.
    expect(
      sandboxPlanLimitTier(
        DEFAULT_SANDBOX_PLAN_LIMITS,
        { tier: "free", paidHistory: true },
        plansOff,
      ),
    ).toBe("pro");
    // An operator's paid-plan limits apply; a table without one leaves the
    // paying customer unbounded, as it leaves Pro.
    const operator = parseSandboxPlanLimitsJson(
      '{"free":{"runningBoxesPerOrganization":2},"pro":{"runningBoxesPerOrganization":7}}',
    );
    expect(
      sandboxPlanLimitForStanding(operator, {
        tier: "free",
        paidHistory: true,
      }),
    ).toEqual({
      runningBoxesPerOrganization: 7,
    });
    // Never the unpaid-only bounds, even ones an operator sets on Pro:
    // admission does not check them for an organization that has paid.
    const proBudget = parseSandboxPlanLimitsJson(
      '{"free":{"runningBoxesPerOrganization":2},"pro":{"runningBoxesPerOrganization":7,"boxSecondsPerOrganizationPerDay":60,"idleDrainAllHolders":true}}',
    );
    for (const tier of ["free", "pro"]) {
      expect(sandboxPlanLimitForStanding(proBudget, { tier, paidHistory: true })).toEqual({
        runningBoxesPerOrganization: 7,
      });
    }
    expect(
      sandboxPlanLimitForStanding(parseSandboxPlanLimitsJson('{"free":{}}'), {
        tier: "free",
        paidHistory: true,
      }),
    ).toEqual({});
    // A reservation never exceeds its ceiling.
    expect(
      modalSandboxResourceBounds({
        ...unpaid,
        modalSandboxCpu: 4,
        modalSandboxMemoryMiB: 8192,
      }),
    ).toMatchObject({ cpu: 2, memoryMiB: 4096 });
    expect(() => modalSandboxResourceBounds({ ...settings, modalSandboxCpuLimit: 0 })).toThrow(
      "ceilings must be set",
    );
    expect(() =>
      modalSandboxResourceBounds({
        ...unpaid,
        modalUnpaidSandboxMemoryLimitMiB: 0,
      }),
    ).toThrow("ceilings must be set");
  });

  test("unpaid outbound allowlists apply only to unpaid boxes and are off by default", () => {
    const settings = withEnv(
      {
        OPENGENI_MODAL_UNPAID_OUTBOUND_CIDR_ALLOWLIST: "10.0.0.0/8, 192.168.0.0/16",
        OPENGENI_MODAL_UNPAID_OUTBOUND_DOMAIN_ALLOWLIST: "github.com,registry.npmjs.org",
      },
      () => getSettings(),
    );
    expect(modalSandboxResourceBounds(settings).outboundCidrAllowlist).toBeUndefined();
    expect(modalSandboxResourceBounds(settingsForSandboxPlanTier(settings, "free"))).toMatchObject({
      outboundCidrAllowlist: ["10.0.0.0/8", "192.168.0.0/16"],
      outboundDomainAllowlist: ["github.com", "registry.npmjs.org"],
    });
    expect(() =>
      withEnv({ OPENGENI_MODAL_UNPAID_SANDBOX_CPU_LIMIT: "0" }, () => getSettings()),
    ).toThrow();
  });

  test("idle command containment defaults to 30 minutes between idle grace and rotation lead", () => {
    const settings = withEnv({}, () => getSettings());
    expect(settings.sandboxIdleCommandContainmentMs).toBe(1_800_000);
    expect(settings.sandboxIdleCommandContainmentMs).toBeGreaterThan(settings.sandboxIdleGraceMs);
    expect(settings.sandboxIdleCommandContainmentMs).toBeLessThan(settings.sandboxRotationLeadMs);
    const shortLived = withEnv(
      {
        OPENGENI_SANDBOX_BACKEND: "modal",
        OPENGENI_MODAL_TOKEN_ID: "ak",
        OPENGENI_MODAL_TOKEN_SECRET: "as",
        OPENGENI_MODAL_TIMEOUT_SECONDS: "300",
      },
      () => getSettings(),
    );
    // Derived strictly between the 60s idle grace and the 250.001s lead.
    expect(shortLived.sandboxIdleCommandContainmentMs).toBe(155_000);
  });

  test("explicit zero disables idle command containment without changing other lifecycle settings", () => {
    for (const environment of [
      {},
      {
        OPENGENI_SANDBOX_BACKEND: "modal",
        OPENGENI_MODAL_TOKEN_ID: "ak",
        OPENGENI_MODAL_TOKEN_SECRET: "as",
        OPENGENI_MODAL_TIMEOUT_SECONDS: "300",
      },
      {
        OPENGENI_SANDBOX_BACKEND: "modal",
        OPENGENI_MODAL_TOKEN_ID: "ak",
        OPENGENI_MODAL_TOKEN_SECRET: "as",
        OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS: "1500",
      },
    ]) {
      const baseline = withEnv(environment, () => getSettings());
      expect(baseline.sandboxIdleCommandContainmentMs).toBeGreaterThan(0);
      const disabled = withEnv(
        { ...environment, OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS: "0" },
        () => getSettings(),
      );
      expect(disabled.sandboxIdleCommandContainmentMs).toBeUndefined();
      expect(disabled).toEqual({
        ...baseline,
        sandboxIdleCommandContainmentMs: undefined,
      });
    }
  });

  test("idle command containment treats blank as unset and still rejects invalid windows", () => {
    expect(
      withEnv({ OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS: " " }, () => getSettings())
        .sandboxIdleCommandContainmentMs,
    ).toBe(1_800_000);
    for (const value of ["-1", "0.5", "not-a-number", "Infinity"]) {
      expect(() =>
        withEnv({ OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS: value }, () => getSettings()),
      ).toThrow();
    }
  });

  test("disabled idle command containment does not bypass provider capture or lifetime validation", () => {
    const base = {
      OPENGENI_SANDBOX_BACKEND: "modal",
      OPENGENI_MODAL_TOKEN_ID: "ak",
      OPENGENI_MODAL_TOKEN_SECRET: "as",
      OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS: "0",
    };
    expect(() =>
      withEnv({ ...base, OPENGENI_SANDBOX_ROTATION_LEAD_MS: "250000" }, () => getSettings()),
    ).toThrow(/must exceed the legacy command stop grace/i);
    expect(() =>
      withEnv({ ...base, OPENGENI_MODAL_TIMEOUT_SECONDS: "86401" }, () => getSettings()),
    ).toThrow(/<=86400/i);
  });

  test("an explicit idle command containment window must exceed idle grace and precede the deadline", () => {
    expect(
      withEnv({ OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS: "2400000" }, () => getSettings())
        .sandboxIdleCommandContainmentMs,
    ).toBe(2_400_000);
    expect(() =>
      withEnv({ OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS: "60000" }, () => getSettings()),
    ).toThrow(/IDLE_COMMAND_CONTAINMENT_MS \(60000\) must exceed OPENGENI_SANDBOX_IDLE_GRACE_MS/);
    expect(() =>
      withEnv({ OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS: "3600000" }, () => getSettings()),
    ).toThrow(/IDLE_COMMAND_CONTAINMENT_MS \(3600000\) must be strictly less than/);
  });

  test("idle command containment must fire before an explicit Modal idle timeout", () => {
    const modal = {
      OPENGENI_SANDBOX_BACKEND: "modal",
      OPENGENI_MODAL_TOKEN_ID: "ak",
      OPENGENI_MODAL_TOKEN_SECRET: "as",
      OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS: "1500",
    };
    // Default window derives below 1500s - reaper period - drain capture budget.
    const derived = withEnv(modal, () => getSettings());
    expect(derived.sandboxIdleCommandContainmentMs).toBeGreaterThan(derived.sandboxIdleGraceMs);
    expect(
      derived.sandboxLeaseReaperPeriodMs + derived.sandboxIdleCommandContainmentMs,
    ).toBeLessThan(1_500_000);
    expect(() =>
      withEnv({ ...modal, OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS: "1440000" }, () =>
        getSettings(),
      ),
    ).toThrow(/must be strictly less than OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS\*1000/);
    // A derived window that cannot fit disables idle containment instead of
    // failing boot: these idle timeouts boot exactly as before.
    // A long explicit idle grace leaves no room under these idle timeouts.
    for (const seconds of ["960", "1000"]) {
      expect(
        withEnv(
          {
            ...modal,
            OPENGENI_SANDBOX_IDLE_GRACE_MS: "900000",
            OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS: seconds,
          },
          () => getSettings(),
        ).sandboxIdleCommandContainmentMs,
      ).toBeUndefined();
    }
    // Without an explicit idle timeout the hard lifetime governs and 30m fits.
    expect(
      withEnv(
        {
          OPENGENI_SANDBOX_BACKEND: "modal",
          OPENGENI_MODAL_TOKEN_ID: "ak",
          OPENGENI_MODAL_TOKEN_SECRET: "as",
        },
        () => getSettings(),
      ).sandboxIdleCommandContainmentMs,
    ).toBe(1_800_000);
  });

  test("an explicit rotation lead overrides the provider-relative default", () => {
    const settings = withEnv(
      {
        OPENGENI_SANDBOX_BACKEND: "modal",
        OPENGENI_MODAL_TOKEN_ID: "ak",
        OPENGENI_MODAL_TOKEN_SECRET: "as",
        OPENGENI_MODAL_TIMEOUT_SECONDS: "900",
        OPENGENI_SANDBOX_ROTATION_LEAD_MS: "300000",
      },
      () => getSettings(),
    );
    expect(settings.sandboxRotationLeadMs).toBe(300_000);
  });

  test("the configured hard lifetime cannot exceed Modal's 24-hour maximum", () => {
    expect(() => withEnv({ OPENGENI_MODAL_TIMEOUT_SECONDS: "86401" }, () => getSettings())).toThrow(
      /<=86400/i,
    );
  });

  test("boot rejects a rotation window outside the finite provider lifetime", () => {
    expect(() =>
      withEnv(
        {
          OPENGENI_SANDBOX_BACKEND: "modal",
          OPENGENI_MODAL_TOKEN_ID: "ak",
          OPENGENI_MODAL_TOKEN_SECRET: "as",
          OPENGENI_MODAL_TIMEOUT_SECONDS: "3600",
          OPENGENI_SANDBOX_ROTATION_LEAD_MS: "3600000",
        },
        () => getSettings(),
      ),
    ).toThrow(/rotation_lead_ms.*strictly less/i);
  });

  test("boot reserves stop grace, capture, and two reaper ticks before rotation", () => {
    expect(() =>
      withEnv(
        {
          OPENGENI_SANDBOX_BACKEND: "modal",
          OPENGENI_MODAL_TOKEN_ID: "ak",
          OPENGENI_MODAL_TOKEN_SECRET: "as",
          OPENGENI_SANDBOX_ROTATION_LEAD_MS: "250000",
        },
        () => getSettings(),
      ),
    ).toThrow(/must exceed the legacy command stop grace/i);
    expect(
      withEnv(
        {
          OPENGENI_SANDBOX_BACKEND: "modal",
          OPENGENI_MODAL_TOKEN_ID: "ak",
          OPENGENI_MODAL_TOKEN_SECRET: "as",
          OPENGENI_SANDBOX_ROTATION_LEAD_MS: "250001",
        },
        () => getSettings(),
      ).sandboxRotationLeadMs,
    ).toBe(250_001);
  });

  test("boot reserves Modal rotation headroom for an extended drain capture", () => {
    const base = {
      OPENGENI_SANDBOX_BACKEND: "modal",
      OPENGENI_MODAL_TOKEN_ID: "ak",
      OPENGENI_MODAL_TOKEN_SECRET: "as",
      OPENGENI_SANDBOX_DRAIN_SNAPSHOT_TIMEOUT_MS: "120000",
    };
    expect(() =>
      withEnv({ ...base, OPENGENI_SANDBOX_ROTATION_LEAD_MS: "310000" }, () => getSettings()),
    ).toThrow(/largest durable snapshot or drain capture timeout/i);
    expect(
      withEnv({ ...base, OPENGENI_SANDBOX_ROTATION_LEAD_MS: "310001" }, () => getSettings())
        .sandboxRotationLeadMs,
    ).toBe(310_001);
  });

  test("boot preserves rotation headroom for historical Modal leases after a backend rollout", () => {
    const base = {
      OPENGENI_SANDBOX_BACKEND: "docker",
      OPENGENI_SANDBOX_DRAIN_SNAPSHOT_TIMEOUT_MS: "120000",
    };
    expect(() =>
      withEnv({ ...base, OPENGENI_SANDBOX_ROTATION_LEAD_MS: "310000" }, () => getSettings()),
    ).toThrow(/persisted Modal leases after a default-backend rollout/i);
    expect(
      withEnv({ ...base, OPENGENI_SANDBOX_ROTATION_LEAD_MS: "310001" }, () => getSettings())
        .sandboxRotationLeadMs,
    ).toBe(310_001);
  });

  test("the rotation batch is positive and bounded", () => {
    expect(
      withEnv({ OPENGENI_SANDBOX_ROTATION_BATCH_SIZE: "25" }, () => getSettings())
        .sandboxRotationBatchSize,
    ).toBe(25);
    expect(() =>
      withEnv({ OPENGENI_SANDBOX_ROTATION_BATCH_SIZE: "501" }, () => getSettings()),
    ).toThrow(/<=500/i);
  });

  test("boot fails when reaperPeriod + idleGrace would outlive the box idle timeout", () => {
    // Pin the idle timeout BELOW idleGrace so Modal's idle-reap would kill the box
    // before the reaper waits out the drain grace to snapshot it — the exact
    // failure mode (file lost across box churn). Boot must reject it.
    expect(() =>
      withEnv(
        {
          OPENGENI_SANDBOX_BACKEND: "modal",
          OPENGENI_MODAL_TOKEN_ID: "ak",
          OPENGENI_MODAL_TOKEN_SECRET: "as",
          OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS: "120",
          OPENGENI_SANDBOX_IDLE_GRACE_MS: "900000",
        },
        () => getSettings(),
      ),
    ).toThrow(/idle timeout/i);
  });

  test("boot fails when an explicit idle timeout exceeds the hard lifetime", () => {
    expect(() =>
      withEnv(
        {
          OPENGENI_SANDBOX_BACKEND: "modal",
          OPENGENI_MODAL_TOKEN_ID: "ak",
          OPENGENI_MODAL_TOKEN_SECRET: "as",
          OPENGENI_MODAL_TIMEOUT_SECONDS: "300",
          OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS: "600",
          OPENGENI_SANDBOX_ROTATION_LEAD_MS: "260000",
        },
        () => getSettings(),
      ),
    ).toThrow(/must not exceed the hard provider/i);
  });

  test("a box left on the removed OpenSandbox backend is bounded by its largest renewable TTL", () => {
    const settings = withEnv({ OPENGENI_SANDBOX_BACKEND: "local" }, () => getSettings());
    expect(effectiveSandboxLifecycle(settings, "opensandbox")).toEqual({
      hardLifetimeMs: null,
      renewableTtlSeconds: 86_400,
      providerIdleTimeoutMs: null,
      rotationLeadMs: null,
    });
  });

  test("every canonical sandbox backend resolves a lifecycle policy", () => {
    const settings = withEnv({ OPENGENI_SANDBOX_BACKEND: "local" }, () => getSettings());
    for (const backend of SandboxBackend.options) {
      expect(() => effectiveSandboxLifecycle(settings, backend)).not.toThrow();
    }
  });
});

describe("workspace control lock timeout", () => {
  test("defaults to 20 s and honors a positive integer override", () => {
    expect(withEnv({}, () => getSettings()).workspaceControlLockTimeoutMs).toBe(20_000);
    expect(
      withEnv({ OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS: "45000" }, () => getSettings())
        .workspaceControlLockTimeoutMs,
    ).toBe(45_000);
  });

  test("rejects non-positive and non-integer values at boot with a clear message", () => {
    for (const value of ["0", "-5", "1.5", "abc", "20s"]) {
      expect(() =>
        withEnv({ OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS: value }, () => getSettings()),
      ).toThrow(/OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS must be a positive integer/);
    }
  });
});

function withEnv<T>(env: NodeJS.ProcessEnv, fn: () => T): T {
  const original = process.env;
  process.env = { ...env };
  try {
    return fn();
  } finally {
    process.env = original;
  }
}

test("existing pause-enabled sessions gain resume without changing unrelated selections", async () => {
  const { allowedFirstPartyMcpToolsForSession } = await import("../src/index");
  expect(allowedFirstPartyMcpToolsForSession({}, ["goal_pause"])).toEqual([
    "goal_pause",
    "goal_resume",
  ]);
  expect(allowedFirstPartyMcpToolsForSession({}, ["session_get"])).toEqual(["session_get"]);
  expect(allowedFirstPartyMcpToolsForSession({}, ["goal_pause", "goal_resume"])).toEqual([
    "goal_pause",
    "goal_resume",
  ]);
});

test("a setup chat's own tool is never part of a selection or the picker", async () => {
  const {
    allowedFirstPartyMcpToolsForSession,
    resolveFirstPartyMcpToolPolicy,
    selectableFirstPartyMcpToolPolicy,
  } = await import("../src/index");
  const { FIRST_PARTY_MCP_TOOL_NAMES } = await import("@opengeni/contracts");
  // Still within the deployment's ceiling, which admits it in a setup chat.
  expect(resolveFirstPartyMcpToolPolicy({}).allowed).toContain("agent_setup_plan_save");
  expect(selectableFirstPartyMcpToolPolicy({}).allowed).not.toContain("agent_setup_plan_save");
  expect(allowedFirstPartyMcpToolsForSession({}, ["session_get", "agent_setup_plan_save"])).toEqual(
    ["session_get"],
  );
  expect(allowedFirstPartyMcpToolsForSession({}, [...FIRST_PARTY_MCP_TOOL_NAMES])).not.toContain(
    "agent_setup_plan_save",
  );
  expect(
    selectableFirstPartyMcpToolPolicy({
      defaultFirstPartyMcpTools: ["session_get", "agent_setup_plan_save"],
    }).default,
  ).toEqual(["session_get"]);
});

test("a chat has the tools of tasks where its workspace turned them on and it has goals", async () => {
  const {
    allowedFirstPartyMcpToolsForSession,
    selectableFirstPartyMcpToolPolicy,
    withAgentTaskTools,
  } = await import("../src/index");
  const { FIRST_PARTY_MCP_TOOL_NAMES } = await import("@opengeni/contracts");
  const on = { agentTasksEnabled: true };
  const [root, other] = [crypto.randomUUID(), crypto.randomUUID()];
  const both = ["task_set", "task_read"];
  // No selection holds them, also one that names them.
  expect(selectableFirstPartyMcpToolPolicy({}).allowed).not.toEqual(expect.arrayContaining(both));
  const everything = allowedFirstPartyMcpToolsForSession({}, [...FIRST_PARTY_MCP_TOOL_NAMES]);
  expect(everything.filter((tool) => both.includes(tool))).toEqual([]);
  expect(withAgentTaskTools({}, ["goal_set"], on, root)).toEqual([
    "goal_set",
    "task_set",
    "task_read",
  ]);
  for (const off of [{}, null, { agentTasksEnabled: false }]) {
    expect(withAgentTaskTools({}, everything, off, root)).toEqual(everything);
  }
  expect(withAgentTaskTools({}, ["session_get"], on, root)).toEqual(["session_get"]);
  // With a list, only those top-level chats and what is under them. None is every chat.
  const has = (agentTasksChats: string[] | null, enabled = true) =>
    withAgentTaskTools({}, ["goal_set"], { agentTasksEnabled: enabled, agentTasksChats }, root)
      .length > 1;
  expect([has(null), has([other, root.toUpperCase()]), has([other]), has([])]).toEqual([
    true,
    true,
    false,
    false,
  ]);
  expect(has([root], false)).toBe(false);
  // The deployment's own limit holds.
  const limited = { allowedFirstPartyMcpTools: ["goal_set" as const] };
  expect(withAgentTaskTools(limited, ["goal_set"], on, root)).toEqual(["goal_set"]);
});

describe("managed auth email verification switch", () => {
  test("keeps the environment default unless explicitly overridden", () => {
    expect(withEnv({}, () => getSettings()).managedAuthRequireEmailVerification).toBeUndefined();
    for (const [value, expected] of [
      ["true", true],
      ["false", false],
    ] as const) {
      expect(
        withEnv({ OPENGENI_MANAGED_AUTH_REQUIRE_EMAIL_VERIFICATION: value }, () => getSettings())
          .managedAuthRequireEmailVerification,
      ).toBe(expected);
    }
    expect(() =>
      withEnv({ OPENGENI_MANAGED_AUTH_REQUIRE_EMAIL_VERIFICATION: "invalid" }, () => getSettings()),
    ).toThrow();
  });
});
