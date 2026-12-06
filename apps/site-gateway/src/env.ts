import { isClusterLocalServiceHostname, normalizeSitesDomain } from "@opengeni/contracts";

/** The slice of the Workers KV API the gateway uses (host map). */
export type KVNamespaceLike = {
  get(key: string, options: { type: "text"; cacheTtl?: number }): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
};

/** The Workers rate-limit binding (`[[ratelimits]]`). */
export type RateLimiterLike = {
  limit(options: { key: string }): Promise<{ success: boolean }>;
};

/** A service binding (`fetch` only), such as the self-hosted app server runner. */
export type FetcherLike = {
  fetch(input: string, init?: RequestInit): Promise<Response>;
};

/**
 * Bindings, vars and secrets. Every domain and origin is configuration; the
 * code never names a concrete one. See README.md for the full list.
 */
export interface GatewayEnv {
  SITES_DOMAIN?: string;
  API_ORIGIN?: string;
  APP_ORIGIN?: string;
  GATEWAY_SECRET?: string;
  /**
   * The previous gateway secret during rotation. Accepted only when verifying
   * the API's signed internal Site database requests; the gateway always
   * signs with GATEWAY_SECRET.
   */
  GATEWAY_SECRET_PREVIOUS?: string;
  /**
   * `production`, `staging`, `development`, `test`, or `self-hosted`: the
   * gateway running on workerd in a customer's Kubernetes cluster (the Helm
   * chart's `appRuntime`, docs/self-hosted-app-runtime.md). Self-hosted, the
   * API may reach it over plain HTTP on a cluster-local Service name, and
   * Site databases use the emulated location names local runs use.
   */
  ENVIRONMENT?: string;
  /**
   * The request header carrying the client's IP address. Default
   * `cf-connecting-ip` (Cloudflare); a self-hosted gateway behind an ingress
   * controller reads `x-real-ip`.
   */
  CLIENT_IP_HEADER?: string;
  FORCE_NOINDEX?: string;
  LOGIN_ONLY?: string;
  ABUSE_EMAIL?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string;
  /**
   * Seconds between platform request-count reports to the API (1 to 25,
   * default 10). Counts wait in the isolate for at most this long.
   */
  PLATFORM_REPORT_INTERVAL_SECONDS?: string;
  HOST_MAP?: KVNamespaceLike;
  RATE_LIMITER?: RateLimiterLike;
  /**
   * Optional per-Site Cloudflare storage: the `SiteDatabase` SQLite Durable
   * Object namespace. Databases live in its EU jurisdiction
   * (`src/site-db-location.ts`). Without it the internal Site database route
   * answers 404; see `src/site-db.ts`.
   */
  SITE_DB?: unknown;
  /**
   * Optional live change hints: the `SiteLive` Durable Object namespace
   * (`idFromName(siteId)`). Without it `/_og/live` and the internal notice
   * route answer 404 and pages keep their fallback checks; see
   * `src/site-live.ts`.
   */
  SITE_LIVE?: unknown;
  /**
   * Optional app server code: the Worker Loader binding (`worker_loaders`)
   * that loads each app version's server code into its own Dynamic Worker
   * isolate. Without it the internal app server route answers 404; see
   * `src/app-server.ts`.
   */
  LOADER?: unknown;
  /**
   * Self-hosted app server code: a service binding to the separate app
   * server runner (`src/runner.ts`), which loads the code instead of this
   * Worker. Used only when `LOADER` is absent; see `src/app-server.ts`.
   */
  APP_SERVER_RUNNER?: FetcherLike;
  /**
   * Self-hosted: the token the runner requires on each run (the `appRuntime`
   * chart Secret), so nothing else in the cluster can run code there.
   */
  APP_SERVER_RUNNER_TOKEN?: string;
}

export type WaitUntil = { waitUntil(promise: Promise<unknown>): void };

export type GatewayConfig = {
  sitesDomain: string;
  apiOrigin: string;
  appOrigin: string;
  secret: string;
  /** The previous secret (rotation), accepted only for internal Site database requests. */
  previousSecret: string | null;
  environment: string;
  /** Local development: Site origins may be plain HTTP on loopback names. */
  development: boolean;
  /** Running in a customer's own cluster (`ENVIRONMENT=self-hosted`). */
  selfHosted: boolean;
  /** The lower-case request header carrying the client's IP address. */
  clientIpHeader: string;
  forceNoindex: boolean;
  loginOnly: boolean;
  abuseEmail: string;
  turnstile: { siteKey: string; secret: string } | null;
  /** How long served-request counts wait before they are reported (platform usage). */
  platformReportIntervalMs: number;
  hostMap: KVNamespaceLike | null;
  rateLimiter: RateLimiterLike | null;
};

export class GatewayConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayConfigError";
  }
}

const configs = new WeakMap<GatewayEnv, GatewayConfig>();

/** Parse and cache the configuration for one env object (one per isolate in production). */
export function gatewayConfig(env: GatewayEnv): GatewayConfig {
  const cached = configs.get(env);
  if (cached) return cached;
  const environment = (env.ENVIRONMENT ?? "production").trim() || "production";
  const development = environment === "development" || environment === "test";
  const selfHosted = environment === "self-hosted";
  const clientIpHeader = (env.CLIENT_IP_HEADER?.trim() || "cf-connecting-ip").toLowerCase();
  if (!/^[a-z0-9-]+$/u.test(clientIpHeader))
    throw new GatewayConfigError("CLIENT_IP_HEADER must be a header name");
  let sitesDomain: string;
  try {
    sitesDomain = normalizeSitesDomain(env.SITES_DOMAIN ?? "");
  } catch {
    throw new GatewayConfigError("SITES_DOMAIN must be a hostname");
  }
  const secret = env.GATEWAY_SECRET ?? "";
  if (secret.length < 32)
    throw new GatewayConfigError("GATEWAY_SECRET must be at least 32 characters");
  const previousSecret = env.GATEWAY_SECRET_PREVIOUS ?? "";
  if (previousSecret && previousSecret.length < 32)
    throw new GatewayConfigError("GATEWAY_SECRET_PREVIOUS must be at least 32 characters");
  const turnstileSiteKey = env.TURNSTILE_SITE_KEY?.trim() ?? "";
  const turnstileSecret = env.TURNSTILE_SECRET?.trim() ?? "";
  const intervalText = env.PLATFORM_REPORT_INTERVAL_SECONDS?.trim() ?? "";
  const intervalSeconds = intervalText ? Number(intervalText) : 10;
  // Workers keep `waitUntil` work for 30 seconds after the response.
  if (!Number.isInteger(intervalSeconds) || intervalSeconds < 1 || intervalSeconds > 25)
    throw new GatewayConfigError(
      "PLATFORM_REPORT_INTERVAL_SECONDS must be a whole number from 1 to 25",
    );
  const config: GatewayConfig = {
    sitesDomain,
    apiOrigin: origin(env.API_ORIGIN, "API_ORIGIN", selfHosted),
    appOrigin: origin(env.APP_ORIGIN, "APP_ORIGIN", false),
    secret,
    previousSecret: previousSecret || null,
    environment,
    development,
    selfHosted,
    clientIpHeader,
    forceNoindex: flag(env.FORCE_NOINDEX),
    loginOnly: flag(env.LOGIN_ONLY),
    abuseEmail: env.ABUSE_EMAIL?.trim() || `abuse@${sitesDomain}`,
    turnstile:
      turnstileSiteKey && turnstileSecret
        ? { siteKey: turnstileSiteKey, secret: turnstileSecret }
        : null,
    platformReportIntervalMs: intervalSeconds * 1000,
    hostMap: env.HOST_MAP ?? null,
    rateLimiter: env.RATE_LIMITER ?? null,
  };
  configs.set(env, config);
  return config;
}

function flag(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/iu.test(value?.trim() ?? "");
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * An origin (scheme, host, port; no path). HTTPS only, except plain HTTP on
 * loopback, and, when `clusterLocal` is allowed (self-hosted API_ORIGIN), on
 * a Kubernetes Service name inside the cluster.
 */
function origin(value: string | undefined, name: string, clusterLocal: boolean): string {
  let url: URL;
  try {
    url = new URL(value ?? "");
  } catch {
    throw new GatewayConfigError(`${name} must be an absolute URL`);
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname) || url.hostname.endsWith(".localhost");
  const plainAllowed = loopback || (clusterLocal && isClusterLocalServiceHostname(url.hostname));
  if (url.protocol !== "https:" && !(url.protocol === "http:" && plainAllowed))
    throw new GatewayConfigError(`${name} must use https`);
  if (url.username || url.password || (url.pathname !== "/" && url.pathname !== "") || url.search)
    throw new GatewayConfigError(`${name} must be an origin without a path`);
  return url.origin;
}

/**
 * Whether the API's signed internal routes may be served on this request's
 * transport: HTTPS, local development, or self-hosted plain HTTP addressed
 * to the gateway's cluster-local Service name (never through the ingress).
 */
export function internalTransportAllowed(config: GatewayConfig, url: URL): boolean {
  if (config.development || url.protocol === "https:") return true;
  return (
    config.selfHosted && url.protocol === "http:" && isClusterLocalServiceHostname(url.hostname)
  );
}
