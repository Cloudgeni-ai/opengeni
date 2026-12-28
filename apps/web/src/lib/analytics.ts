import type {
  AnalyticsEventName,
  AnalyticsProperties,
} from "@opengeni/react/app/lib/analytics-types";
export type {
  AnalyticsEventName,
  AnalyticsProperties,
  AnalyticsProperty,
} from "@opengeni/react/app/lib/analytics-types";
import { installAnalyticsObserver } from "@opengeni/react/app/lib/analytics-observer";
import { clearLoginAnalytics, takeSuccessfulLogin } from "@opengeni/react/app/lib/analytics-login";
import {
  beginIntegrationConnect,
  captureIntegrationConnectReturn,
  modelConnectionClass,
} from "@opengeni/react/app/lib/integration-connect-analytics";
import {
  ANALYTICS_COLLECTION_ENABLED_EVENT,
  analyticsHasProviders,
  storedAnalyticsConsent,
} from "@opengeni/react/app/lib/analytics-consent";
import type { AnalyticsConsent } from "@opengeni/react/app/lib/analytics-consent";
import type { ClientConfig } from "@opengeni/react/app/types";
import {
  journeyMilestone,
  journeyOperation,
  journeyOutcome,
  journeyPage,
  type JourneyMilestone,
} from "./analytics-journey";
import {
  isSignupAttributionValue,
  signupAttributionAnalyticsProperties,
  takePendingAuthReturn,
  type AuthReturnEvent,
} from "./signup-attribution";
import { bundleDeploymentRevision } from "../api";
import {
  clientRevision,
  hasObservedChunkLoadFailure,
  isChunkLoadError,
} from "./client-error-reporting";
import { installCaughtExceptionAnalytics } from "./caught-exception-analytics";
import { phoneAppContext } from "./phone-app-context-boot";
import {
  leadingException,
  scrubPosthogExceptionProperties,
  type ExceptionSource,
} from "./posthog-exception-scrubbing";

type AnalyticsConfig = ClientConfig["analytics"];
export type AnalyticsIdentity = Readonly<{
  userId: string;
  accountId: string | null;
  /**
   * False while the signed-in user's account is still loading. `app_opened`
   * and `login_completed` wait for it so they carry the `account` group.
   */
  accountResolved: boolean;
}>;
type PostHogClient = typeof import("posthog-js").default;
type ReoClient = {
  init: (config: { clientID: string; dnt: string[] }) => void;
  unload?: () => void;
};

const REO_SCRIPT_ID = "opengeni-analytics-reo";
const GA4_SCRIPT_ID = "opengeni-analytics-ga4";
const EXTERNAL_SCRIPT_TIMEOUT_MS = 10_000;

let activeConfig: AnalyticsConfig | null = null;
let initialization: Promise<void> | null = null;
let initializationGeneration = 0;
let providersReady = false;
let posthogClient: PostHogClient | null = null;
let ga4MeasurementId: string | null = null;
let ga4Active = false;
let reoActive = false;
let latestPathname: string | null = null;
let latestSearch = "";
/**
 * Pages whose address is itself private: a chat share link's address is the
 * key to the conversation, so it must never reach a provider that records
 * the ambient URL.
 */
const PRIVATE_ADDRESS_PATH = /^\/share(?:\/|$)/u;
/**
 * The Opengeni phone apps' own pages: their sign-in and in-app viewers.
 */
const NATIVE_APP_PATH = /^\/native-(?:sign-in|view)(?:\/|$)/u;
let lastPageViewKey: string | null = null;
let identityGeneration = 0;
let activeIdentity: AnalyticsIdentity | null = null;
let identifiedUserId: string | null = null;
let identifiedAccountId: string | null = null;
let openedUserId: string | null = null;
let suspended = false;
/** Sessions this page started, awaiting their first completed turn (bounded). */
const pendingFirstTurns = new Map<string, AnalyticsProperties>();
const PENDING_FIRST_TURN_LIMIT = 20;
/** Exceptions React boundaries caught: at most this many per window. */
const CAUGHT_EXCEPTION_LIMIT = 10;
const CAUGHT_EXCEPTION_WINDOW_MS = 10 * 60_000;
let caughtExceptionTimes: number[] = [];

declare global {
  interface Window {
    Reo?: ReoClient;
    dataLayer?: unknown[];
    gtag?: (...args: unknown[]) => void;
  }
}

/**
 * Whether the current address must stay away from GA4 and Reo: a route with
 * a query, or a page whose address is private (a chat share link). PostHog
 * still runs there, with every URL property removed before it is sent.
 */
function ambientAddressPrivate(): boolean {
  return Boolean(latestSearch) || PRIVATE_ADDRESS_PATH.test(latestPathname ?? "");
}

/**
 * Whether GA4 and Reo, the third-party providers, must stay off: on a private
 * address, on the phone apps' own pages, and for the whole tab once it was
 * entered from a phone app (the marker purchase prompts follow too), whose
 * privacy declarations say it does no tracking. Read at boot, before anything
 * loads, so later queryless pages and reloads in that tab stay covered.
 * PostHog keeps running as it does on private addresses.
 */
function thirdPartyTrackingExcluded(): boolean {
  return phoneAppContext || NATIVE_APP_PATH.test(latestPathname ?? "") || ambientAddressPrivate();
}

export function syncAnalytics(config: AnalyticsConfig, pathname: string, search = ""): void {
  suspended = false;
  activeConfig = config;
  latestPathname = pathname;
  latestSearch = search;
  // Reo observes the ambient URL itself. Keep it off query-bearing routes,
  // private addresses and the phone apps; PostHog and GA4 below receive only
  // our explicit content-free projection.
  if (thirdPartyTrackingExcluded()) {
    try {
      window.Reo?.unload?.();
    } catch {
      /* Optional provider cleanup. */
    }
    reoActive = false;
    ga4Active = false;
    window.gtag?.("consent", "update", { analytics_storage: "denied" });
  }
  if (!analyticsCollectionAllowed()) {
    return;
  }
  if (initialization) {
    if (providersReady) {
      if (!thirdPartyTrackingExcluded()) {
        if (config.providers.reo && !reoActive)
          void initializeReo(config.providers.reo.clientId).catch(() => {});
        if (config.providers.ga4 && !ga4Active)
          void initializeGa4(config.providers.ga4.measurementId).catch(() => {});
      }
      applyActiveIdentity();
      dispatchPageView(pathname);
    }
    return;
  }
  void initializeProviders(config);
}

export function suspendAnalytics(): void {
  suspended = true;
  stopProviders();
}

export function applyAnalyticsConsent(consent: AnalyticsConsent): void {
  if (consent === "granted" && activeConfig && !suspended) {
    void initializeProviders(activeConfig).catch(() => {});
    return;
  }
  if (consent === "denied") {
    clearLoginAnalytics();
    resetProviderIdentity(true);
    stopProviders();
  }
}

/**
 * Associates consented analytics with stable internal IDs only. Names, email
 * addresses, prompts, repository content, and other customer data stay out of
 * the analytics boundary. Calling this is harmless when analytics is disabled.
 */
export function syncAnalyticsIdentity(identity: AnalyticsIdentity | null): void {
  if (
    activeIdentity?.userId !== identity?.userId ||
    activeIdentity?.accountId !== identity?.accountId
  )
    identityGeneration += 1;
  activeIdentity = identity;
  if (!identity) {
    resetProviderIdentity();
    return;
  }
  runWhenProvidersReady(applyActiveIdentity);
}

export function captureAnalyticsEvent(
  name: AnalyticsEventName,
  properties: AnalyticsProperties = {},
): boolean {
  if (!analyticsCollectionAllowed()) return false;
  if (name === "session_started") rememberStartedSession(properties);
  const acceptedIdentity = identityGeneration;
  const acceptedGeneration = initializationGeneration;
  const context = latestPathname ? journeyPage(latestPathname, latestSearch) : {};
  const send = () => {
    if (acceptedIdentity !== identityGeneration || acceptedGeneration !== initializationGeneration)
      return;
    const facts = { ...context, ...properties };
    posthogClient?.capture(name, facts);
    if (ga4Active && !thirdPartyTrackingExcluded())
      window.gtag?.("event", name, {
        ...facts,
        page_location: window.location.origin,
        page_referrer: "",
        page_title: "Opengeni",
      });
  };
  if (providersReady && analyticsCollectionAllowed()) {
    try {
      send();
    } catch {
      /* Optional telemetry cannot fail product work. */
    }
  } else runWhenProvidersReady(send);
  return true;
}

async function initializeProviders(config: AnalyticsConfig): Promise<void> {
  if (initialization) {
    return await initialization;
  }
  const generation = initializationGeneration;
  initialization = Promise.allSettled([
    config.providers.reo ? initializeReo(config.providers.reo.clientId) : Promise.resolve(),
    config.providers.posthog
      ? initializePostHog(config.providers.posthog.projectKey, config.providers.posthog.host)
      : Promise.resolve(),
    config.providers.ga4 ? initializeGa4(config.providers.ga4.measurementId) : Promise.resolve(),
  ]).then(() => {
    if (generation === initializationGeneration && latestPathname && analyticsCollectionAllowed()) {
      providersReady = true;
      applyActiveIdentity();
      dispatchPageView(latestPathname);
      captureAuthReturn(takePendingAuthReturn());
      captureIntegrationConnectReturn();
      window.dispatchEvent?.(new Event(ANALYTICS_COLLECTION_ENABLED_EVENT));
    }
  });
  await initialization;
}

function runWhenProvidersReady(callback: () => void): void {
  if (!analyticsCollectionAllowed() || !activeConfig) {
    return;
  }
  void initializeProviders(activeConfig)
    .then(() => {
      if (analyticsCollectionAllowed()) {
        try {
          callback();
        } catch {
          /* Optional telemetry cannot fail product work. */
        }
      }
    })
    .catch(() => {});
}

function analyticsCollectionAllowed(): boolean {
  if (suspended || !activeConfig || !analyticsHasProviders(activeConfig)) {
    return false;
  }
  const consent = storedAnalyticsConsent();
  return consent === "granted" || (!activeConfig.consentRequired && consent !== "denied");
}

function dispatchPageView(pathname: string): void {
  const key = JSON.stringify([pathname, latestSearch]);
  if (key === lastPageViewKey) return;
  lastPageViewKey = key;
  const facts = journeyPage(pathname, latestSearch);
  posthogClient?.capture("$pageview", {
    $current_url: `${window.location.origin}${pathname}`,
    ...facts,
  });
  if (ga4MeasurementId && ga4Active && !thirdPartyTrackingExcluded()) {
    window.gtag?.("event", "page_view", {
      page_location: `${window.location.origin}${pathname}`,
      page_referrer: "",
      page_title: "Opengeni",
      send_to: ga4MeasurementId,
    });
  }
}

async function initializeReo(clientId: string): Promise<void> {
  if (!analyticsCollectionAllowed() || thirdPartyTrackingExcluded()) {
    return;
  }
  if (!window.Reo) {
    document.getElementById(REO_SCRIPT_ID)?.remove();
    const script = document.createElement("script");
    script.id = REO_SCRIPT_ID;
    script.async = true;
    script.src = `https://static.reo.dev/${encodeURIComponent(clientId)}/reo.js`;
    await appendExternalScript(script);
  }
  if (!analyticsCollectionAllowed() || thirdPartyTrackingExcluded() || !window.Reo) {
    return;
  }
  reoActive = true;
  window.Reo.init({
    clientID: clientId,
    // Reo's beacon otherwise observes clipboard/code-copy and supported AI-widget
    // interactions. Opengeni deliberately permits page intent only.
    dnt: ["copy", "ai"],
  });
}

async function initializePostHog(projectKey: string, host: string): Promise<void> {
  if (posthogClient) {
    posthogClient.opt_in_capturing();
    return;
  }
  // The SDK otherwise downloads its exception autocapture code from PostHog's
  // asset host, which the page's script policy refuses. It must be in place
  // before init so autocapture starts with it.
  const [{ default: posthog }] = await Promise.all([
    import("posthog-js"),
    import("posthog-js/dist/exception-autocapture"),
  ]);
  if (!analyticsCollectionAllowed()) {
    return;
  }
  posthog.init(projectKey, {
    api_host: host,
    autocapture: false,
    // Uncaught errors and unhandled rejections become `$exception` events,
    // scrubbed of message text and source context in `before_send`. Errors
    // React boundaries catch arrive through `captureCaughtException`. The
    // explicit setting overrides the project's autocapture setting.
    capture_exceptions: {
      capture_unhandled_errors: true,
      capture_unhandled_rejections: true,
      capture_console_errors: false,
    },
    // Exception steps are free-form breadcrumbs; Opengeni sends none.
    error_tracking: { exception_steps: { enabled: false } },
    // PostHog can derive GeoIP properties before its project-level IP discard runs.
    // Disable that enrichment at the event boundary as well.
    before_send: (event) => {
      if (!event) return null;
      try {
        // The SDK puts person properties (`$set`, and `$set_once` with the
        // initial landing URLs) beside `properties`, not inside them.
        const safe = { ...event, properties: safePosthogProperties(event.properties) };
        for (const key of ["$set", "$set_once"] as const) {
          const value: unknown = safe[key];
          if (value && typeof value === "object" && !Array.isArray(value))
            safe[key] = safePosthogProperties(value as Record<string, unknown>, true);
        }
        if (event.event !== "$exception") return safe;
        const scrubbed = safeExceptionProperties(safe.properties);
        return scrubbed ? { ...safe, properties: scrubbed } : null;
      } catch {
        // A projection that fails sends nothing.
        return null;
      }
    },
    // Consented visitors keep closed campaign tokens and the referring domain;
    // the outbound projection below still removes URLs and click identifiers.
    save_campaign_params: true,
    save_referrer: true,
    capture_pageview: false,
    capture_pageleave: false,
    disable_session_recording: true,
    person_profiles: "identified_only",
  });
  posthogClient = posthog;
  installCaughtExceptionAnalytics(captureCaughtException);
  // The landing URL may be gone after an in-app navigation; keep first-touch
  // campaign tokens captured in memory as first-wins super properties.
  const attribution = signupAttributionAnalyticsProperties();
  if (attribution) {
    try {
      posthog.register_once(attribution);
    } catch {
      /* Optional provider API. */
    }
  }
}

function applyActiveIdentity(): void {
  if (!activeIdentity || !analyticsCollectionAllowed()) {
    return;
  }
  if (identifiedUserId !== activeIdentity.userId) {
    if (identifiedUserId) {
      posthogClient?.reset();
    }
    posthogClient?.identify(activeIdentity.userId);
    identifiedUserId = activeIdentity.userId;
    identifiedAccountId = null;
    openedUserId = null;
  }
  if (activeIdentity.accountId && identifiedAccountId !== activeIdentity.accountId) {
    posthogClient?.group("account", activeIdentity.accountId);
    identifiedAccountId = activeIdentity.accountId;
  } else if (!activeIdentity.accountId && identifiedAccountId) {
    posthogClient?.resetGroups();
    identifiedAccountId = null;
  }
  // The group is applied above before these identity events, so they carry
  // it whenever the user has an account. A user without one yet (before
  // organization setup) still reports them once the lookup has finished.
  if (!activeIdentity.accountResolved) return;
  if (openedUserId !== activeIdentity.userId) {
    openedUserId = activeIdentity.userId;
    captureAnalyticsEvent("app_opened");
  }
  const login = takeSuccessfulLogin(activeIdentity.userId);
  if (login)
    captureAnalyticsEvent("login_completed", { method: login.method, $insert_id: login.eventId });
}

const CAMPAIGN_TOKEN_KEY = /^(\$initial_)?utm_(source|medium|campaign|content|term)$/;
const REFERRING_DOMAIN_KEY = /^\$(initial_)?referring_domain$/;
const REFERRING_DOMAIN_VALUE = /^(\$direct|[a-z0-9-]+(\.[a-z0-9-]+)*)$/i;
// PostHog's default campaign parameters beyond utm_*: ad/click identifiers.
const CLICK_IDENTIFIER_KEY =
  /(^|[_$])(gad_source|mc_cid|gclid|gclsrc|dclid|gbraid|wbraid|fbclid|msclkid|twclid|li_fat_id|igshid|ttclid|rdt_cid|epik|qclid|sccid|irclid|_kx|ph_keyword|search_engine)$/i;

/** A third-party sink projection only; never modifies application data. */
function safePosthogProperties(
  properties: Record<string, unknown>,
  personProperties = false,
): Record<string, unknown> {
  const safe: Record<string, unknown> = personProperties
    ? { ...properties }
    : { ...properties, $geoip_disable: true };
  for (const key of Object.keys(safe)) {
    // SDK-generated person properties can also contain initial URLs/campaigns.
    if (key === "$set" || key === "$set_once") {
      if (safe[key] && typeof safe[key] === "object" && !Array.isArray(safe[key])) {
        safe[key] = safePosthogProperties(safe[key] as Record<string, unknown>, true);
      }
    } else if (CAMPAIGN_TOKEN_KEY.test(key)) {
      if (!isSignupAttributionValue(safe[key])) delete safe[key];
    } else if (REFERRING_DOMAIN_KEY.test(key)) {
      if (typeof safe[key] !== "string" || !REFERRING_DOMAIN_VALUE.test(safe[key])) {
        delete safe[key];
      }
    } else if (/url|referr|pathname|title|utm_/i.test(key) || CLICK_IDENTIFIER_KEY.test(key)) {
      delete safe[key];
    }
  }
  // Product navigation is represented by page/section/UUID properties, never
  // by the ambient URL, page title, referrer URL, or click identifiers. The
  // only campaign facts kept are closed-charset utm tokens and the referring
  // domain, for visitors who consented.
  return safe;
}

/**
 * A `$exception` event's content-free projection, or null to drop it. Once a
 * lazy module failed to load the tab runs a replaced build, and the failure
 * and what follows it are counted by the first-party error beacon instead.
 */
function safeExceptionProperties(
  properties: Record<string, unknown>,
): Record<string, unknown> | null {
  if (hasObservedChunkLoadFailure()) return null;
  const leading = leadingException(properties);
  if (leading && isChunkLoadError(leading)) return null;
  const scrubbed = scrubPosthogExceptionProperties(properties, {
    revision: clientRevision(bundleDeploymentRevision || "dev"),
    pageOrigin: window.location.origin,
  });
  if (!scrubbed) return null;
  return { ...scrubbed, ...(latestPathname ? journeyPage(latestPathname, latestSearch) : {}) };
}

/**
 * Report an error a React boundary caught. The SDK rate-limits only
 * autocaptured exceptions, so a render loop is bounded here.
 */
function captureCaughtException(error: unknown, source: ExceptionSource): void {
  if (!posthogClient || !providersReady || !analyticsCollectionAllowed()) return;
  if (hasObservedChunkLoadFailure() || isChunkLoadError(error)) return;
  const now = Date.now();
  caughtExceptionTimes = caughtExceptionTimes.filter((at) => now - at < CAUGHT_EXCEPTION_WINDOW_MS);
  if (caughtExceptionTimes.length >= CAUGHT_EXCEPTION_LIMIT) return;
  caughtExceptionTimes.push(now);
  posthogClient.captureException(error, { exception_source: source });
}

/** Report a consumed Better Auth return marker once collection is active. */
function captureAuthReturn(marker: AuthReturnEvent | null): void {
  if (!marker) return;
  if (marker === "email_verified") {
    captureAnalyticsEvent("email_verified", { method: "email" });
    captureAnalyticsEvent("signup_completed", { method: "email", is_new_user: true });
    return;
  }
  const [method, outcome] = marker.split("_") as [
    "google" | "github" | "apple" | "microsoft",
    "signup" | "signin",
  ];
  captureAnalyticsEvent("signup_completed", { method, is_new_user: outcome === "signup" });
}

function rememberStartedSession(properties: AnalyticsProperties): void {
  const sessionId = properties.session_id;
  if (typeof sessionId !== "string") return;
  if (pendingFirstTurns.size >= PENDING_FIRST_TURN_LIMIT) {
    const oldest = pendingFirstTurns.keys().next().value;
    if (oldest !== undefined) pendingFirstTurns.delete(oldest);
  }
  const facts: AnalyticsProperties = { session_id: sessionId };
  for (const key of ["workspace_id", "account_id"] as const) {
    if (typeof properties[key] === "string") facts[key] = properties[key];
  }
  pendingFirstTurns.set(sessionId, facts);
}

/**
 * The first agent turn of a session this page started completed while its
 * view was open. Only the event type is inspected, never event content.
 */
export function observeSessionTurnEvents(
  sessionId: string,
  events: readonly { type: string }[],
): void {
  const facts = pendingFirstTurns.get(sessionId);
  if (!facts || !events.some((event) => event.type === "turn.completed")) return;
  pendingFirstTurns.delete(sessionId);
  captureAnalyticsEvent("first_turn_completed", {
    ...facts,
    $insert_id: `first_turn_completed:${sessionId}`,
  });
}

/** Request telemetry is observational: no request/response content or auth material. */
export function beginAnalyticsRequest(
  pathname: string,
  method: string,
): (status: number | null) => void {
  try {
    const milestone = journeyMilestone(pathname, method);
    if (milestone) return milestoneFinisher(milestone);
    const operation = journeyOperation(pathname, method);
    if (!operation || !analyticsCollectionAllowed()) return () => {};
    const generation = identityGeneration;
    const consentGeneration = initializationGeneration;
    const start = performance.now();
    const properties = { ...operation.properties, interaction_id: crypto.randomUUID() };
    captureAnalyticsEvent(`${operation.operation}_attempted`, properties);
    let finished = false;
    return (status) => {
      if (finished) return;
      finished = true;
      if (generation !== identityGeneration || consentGeneration !== initializationGeneration)
        return;
      captureAnalyticsEvent(`${operation.operation}_finished`, {
        ...properties,
        outcome: status === null ? "outcome_unknown" : journeyOutcome(status),
        ...(status !== null ? { http_status: status } : {}),
        duration_ms: Math.round(performance.now() - start),
      });
    };
  } catch {
    return () => {};
  }
}

/** A funnel milestone is reported only when its request was accepted. */
function milestoneFinisher({
  name,
  properties,
}: JourneyMilestone): (status: number | null) => void {
  if (!analyticsCollectionAllowed()) return () => {};
  const generation = identityGeneration;
  const consentGeneration = initializationGeneration;
  let finished = false;
  return (status) => {
    if (finished) return;
    finished = true;
    if (generation !== identityGeneration || consentGeneration !== initializationGeneration) return;
    if (status !== null && status >= 200 && status < 300) captureAnalyticsEvent(name, properties);
  };
}

/** Bind asynchronous provider results to the initiating identity and consent. */
export function trackModelConnection(
  provider: "codex" | "supergrok" | "ai-gateway" | "openrouter" | "opper",
  workspaceId: string,
): (outcome: "connected" | "expired" | "denied" | "outcome_unknown") => void {
  const generation = identityGeneration;
  const consentGeneration = initializationGeneration;
  const allowed = analyticsCollectionAllowed();
  // The same flow is also one step of the integration connect journey.
  const journey = beginIntegrationConnect(
    modelConnectionClass(provider) ?? "other",
    provider === "codex" || provider === "supergrok" ? "device_code" : "api_key",
  );
  let finished = false;
  return (outcome) => {
    journey.finish(outcome === "expired" ? "abandoned" : outcome);
    if (
      !allowed ||
      finished ||
      generation !== identityGeneration ||
      consentGeneration !== initializationGeneration
    )
      return;
    finished = true;
    captureAnalyticsEvent("model_connection_resolved", {
      provider,
      workspace_id: workspaceId,
      outcome,
    });
  };
}

function resetProviderIdentity(force = false): void {
  if (force || identifiedUserId) {
    posthogClient?.reset();
  }
  identifiedUserId = null;
  identifiedAccountId = null;
  openedUserId = null;
  pendingFirstTurns.clear();
}

async function initializeGa4(measurementId: string): Promise<void> {
  if (!analyticsCollectionAllowed() || thirdPartyTrackingExcluded()) {
    return;
  }
  window.dataLayer ??= [];
  window.gtag ??= (...args: unknown[]) => {
    window.dataLayer?.push(args);
  };
  window.gtag("consent", "update", {
    analytics_storage: "granted",
    ad_storage: "denied",
    ad_user_data: "denied",
    ad_personalization: "denied",
  });
  ga4MeasurementId = measurementId;
  ga4Active = true;
  if (document.getElementById(GA4_SCRIPT_ID)) {
    return;
  }
  window.gtag("js", new Date());
  window.gtag("config", measurementId, {
    allow_google_signals: false,
    page_location: window.location.origin,
    page_referrer: "",
    page_title: "Opengeni",
    send_page_view: false,
  });

  const script = document.createElement("script");
  script.id = GA4_SCRIPT_ID;
  script.async = true;
  script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(measurementId)}`;
  document.head.append(script);
}

function stopProviders(): void {
  lastPageViewKey = null;
  initializationGeneration += 1;
  initialization = null;
  providersReady = false;
  ga4Active = false;
  reoActive = false;
  try {
    window.Reo?.unload?.();
  } catch {
    // Third-party cleanup must never break the product UI.
  }
  posthogClient?.opt_out_capturing();
  window.gtag?.("consent", "update", {
    analytics_storage: "denied",
    ad_storage: "denied",
    ad_user_data: "denied",
    ad_personalization: "denied",
  });
}

function appendExternalScript(script: HTMLScriptElement): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      script.remove();
      reject(new Error("Analytics provider script timed out"));
    }, EXTERNAL_SCRIPT_TIMEOUT_MS);
    script.addEventListener(
      "load",
      () => {
        window.clearTimeout(timeout);
        resolve();
      },
      { once: true },
    );
    script.addEventListener(
      "error",
      () => {
        window.clearTimeout(timeout);
        script.remove();
        reject(new Error("Analytics provider script failed to load"));
      },
      { once: true },
    );
    document.head.append(script);
  });
}

installAnalyticsObserver({
  capture: captureAnalyticsEvent,
  request: beginAnalyticsRequest,
  connection: trackModelConnection,
  sessionEvents: observeSessionTurnEvents,
});
