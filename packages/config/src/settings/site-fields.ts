import { isClusterLocalServiceHostname } from "@opengeni/contracts/cluster-local";
import { z } from "zod";
import { EnvBoolean } from "./env-values";

export const siteFields = {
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
      if (!URL.canParse(value)) return false;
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
};
