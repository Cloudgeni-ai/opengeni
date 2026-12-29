import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";
import type { SessionWorkflowClient } from "@opengeni/core";
import {
  MANAGED_AUTH_ACTOR_EPOCH_HEADER,
  MANAGED_AUTH_SESSION_SET_COOKIE,
  managedAuthSha256,
} from "@opengeni/core/managed-auth-session-sets";
import {
  MANAGED_AUTH_SESSION_SET_API_CONTRACT_HEADER,
  MANAGED_AUTH_SESSION_SET_API_CONTRACT_REVISION,
  type ManagedAuthSessionSetProjection,
} from "@opengeni/contracts/managed-auth-session-sets";
import { createDb, provisionRoles, type DbClient } from "@opengeni/db";
import {
  acquireManagedAuthActorMutationLease,
  releaseManagedAuthActorMutationLease,
} from "@opengeni/db/managed-auth-session-sets";
import { migrate } from "@opengeni/db/migrate";
import { OpenGeniClient } from "@opengeni/sdk";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { freePort } from "@opengeni/testing/compose";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import {
  chromium,
  firefox,
  webkit,
  type Browser,
  type BrowserContext,
  type BrowserType,
  type Locator,
  type Page,
  type Request as BrowserRequest,
  type Route,
} from "playwright";

import { createApp } from "../../apps/api/src/app";
import { settleDeferredManagedAuthEmails } from "../../apps/api/src/auth/managed-auth-deferred-email";
import { withAccountMenuAxeDiagnostics } from "./browser-account-axe-diagnostics";
import { createAccountReadDiagnostics } from "./browser-account-read-diagnostics";
import {
  createFiniteReviewReadDiagnostics,
  type FiniteReviewDiagnosticsWindow,
} from "./browser-account-finite-review-diagnostics";
import { observeReloadCapabilities } from "./browser-account-reload-barrier";
import {
  cancelledWithReplacedDocument,
  DocumentRequestLedger,
  isBrowserCancellation,
  observeChromiumNeutralSessionSetRequestAuthority,
} from "./browser-account-request-observation";
import {
  observeCapabilityResume,
  consumeCapabilityResumeRead,
  evaluateCapabilityResumeRead,
  type CapabilityResumeEvidence,
} from "./browser-account-capability-resume";
import {
  createCapabilityDiagnostics,
  capabilityMatcherDiagnostics,
} from "./browser-account-capability-diagnostics";
import {
  sanitizeRaceProjection,
  sanitizeRaceRequest,
  sanitizeRaceResult,
} from "./browser-account-race-diagnostics";
import { exactLogoutAllSessionListSearch } from "./logout-all-session-list-search";

// Signup first asks how to use Opengeni; these flows take the cloud path.
const USE_CASE_HEADING = "How will you use Opengeni?";
// Engineering then offers an optional first agent before the model step.
const FIRST_AGENT_HEADING = "What should your first agent do?";
// The model-access step leads with credits the organization already holds, or
// the included default model when the deployment provides one, otherwise it
// asks how to power chats.
const MODEL_ACCESS_HEADING =
  /^(Choose how to power your chats|Start chatting for free|You got \S+ in free credits|You got free Opengeni credits|You’re ready to chat)$/;
const MODEL_ACCESS_CONTINUE = /^(Skip for now|Start chatting( for free)?)$/;
const repoRoot = new URL("../..", import.meta.url).pathname;
const RUN_ID = crypto.randomUUID();
const PASSWORD = "Browser-accounts-password-1234";
const EVIDENCE_DIR =
  process.env.OPENGENI_ACCOUNT_EVIDENCE_DIR ?? "/tmp/opengeni-account-acceptance";
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const requestedEngine = process.env.OPENGENI_ACCOUNT_BROWSER_ENGINE ?? "chromium";

const ENGINES = {
  chromium,
  firefox,
  webkit,
} satisfies Record<string, BrowserType>;

type EngineName = keyof typeof ENGINES;

type AccountFixture = {
  displayName: string;
  email: string;
  organizationName: string;
  organizationId: string;
  workspaceId: string;
  sessionId: string;
};

type PendingFiniteRead = {
  actorEpoch: string | null;
  description: string;
  dispatchPhase: string;
  method: string;
  pathname: string;
  responseSeen: boolean;
  sessionSetAuthorityHashImmediate: string | null;
  sessionSetAuthorityHash: Promise<string | null>;
  startedAt: number;
  url: string;
};

type BrowserProblems = {
  capabilityDiagnostics: ReturnType<typeof createCapabilityDiagnostics>;
  crossTabReloadStartedAt?: number;
  /** Receipt times of top-level document commits (Playwright `framenavigated`). */
  mainFrameCommits: number[];
  acceptedRequestTerminals: Array<{
    observedAt: number;
    origin?: string | undefined;
    pathnameAndSearch: string;
    responsePhase: string;
    terminal: "failed" | "finished";
  }>;
  activeStreams: Map<object, string>;
  boundedHttp1StreamDispatches: number;
  boundedHttp1NativeSeams: number;
  actorDispatches: Array<{ actorEpoch: string; startedAt: number }>;
  actorFenceResponses: Array<{
    actorEpoch: string | null;
    dispatchPhase: string;
    endedAt: number;
    method: string;
    pathname: string;
    responsePhase: string;
    search: string;
    startedAt: number;
    status: number;
  }>;
  actorTransitionResponses: Array<{
    actorEpoch: string | null;
    dispatchPhase: string;
    endedAt: number;
    method: string;
    pathname: string;
    request: object;
    responsePhase: string;
    startedAt: number;
    status: number;
  }>;
  consoleErrors: string[];
  phase: string;
  pageErrorEvidence: Array<{
    message: string;
    observedAt: number;
    /**
     * The error arrived while a navigation was replacing the document, and names
     * a read Playwright never reported as a request.
     */
    unreportedReadOfReplacedDocument?: boolean;
  }>;
  pageErrors: string[];
  failedRequests: string[];
  pendingFiniteReads: Map<object, PendingFiniteRead>;
  pendingRequestFailureChecks: Set<Promise<void>>;
  retirementChecks: string[];
  retiredFiniteReads: string[];
  retiredFiniteReadTombstones: Map<object, string>;
};

type CompletionResponseLoss = {
  acceptedAt: number | null;
  attempts: number;
  dropped: boolean;
  exactBodies: boolean[];
  firstBody: string | null;
  path: string;
  statuses: number[];
};

const ACTOR_TRANSITION_PHASES = [
  "cross-tab-select-race",
  "late-old-epoch-setup-beta-to-alpha",
  "late-old-epoch-alpha-to-beta",
  "late-old-epoch-primary-settled-before-old-release",
  "cross-slot-deep-link",
  "slot-revocation-reauthentication",
  "logout-one",
  "csrf-fail-closed",
  "logout-all-response-loss-replay",
  "signed-out-settled",
] as const;

const DIRECT_RACE_ACTOR_RESPONSE_DISPATCH_PHASES = new Set([
  "primary-set-sign-in",
  "second-tab-bootstrap",
  "add-response-loss-replay",
  "cross-tab-select-race",
]);

const SCOPED_ACTOR_READ_CANCELLATION_DISPATCH_PHASES = new Map<string, ReadonlySet<string>>([
  ["add-response-loss-replay", new Set(["primary-set-sign-in", "add-response-loss-replay"])],
  ["cross-tab-select-race", DIRECT_RACE_ACTOR_RESPONSE_DISPATCH_PHASES],
  [
    "late-old-epoch-setup-beta-to-alpha",
    new Set(["cross-tab-select-race", "late-old-epoch-setup-beta-to-alpha"]),
  ],
  [
    "late-old-epoch-alpha-to-beta",
    new Set(["late-old-epoch-setup-beta-to-alpha", "late-old-epoch-alpha-to-beta"]),
  ],
  [
    "late-old-epoch-primary-settled-before-old-release",
    new Set(["late-old-epoch-alpha-to-beta", "late-old-epoch-primary-settled-before-old-release"]),
  ],
  [
    "cross-slot-deep-link",
    new Set([
      "late-old-epoch-alpha-to-beta",
      "late-old-epoch-primary-settled-before-old-release",
      "cross-slot-deep-link",
    ]),
  ],
  [
    "slot-revocation-reauthentication",
    new Set(["cross-slot-deep-link", "slot-revocation-reauthentication"]),
  ],
  ["logout-one", new Set(["slot-revocation-reauthentication", "logout-one"])],
  ["csrf-fail-closed", new Set(["logout-one", "csrf-fail-closed"])],
  [
    "logout-all-response-loss-replay",
    new Set([
      "slot-revocation-reauthentication",
      "logout-one",
      "csrf-fail-closed",
      "logout-all-response-loss-replay",
    ]),
  ],
  ["signed-out-settled", new Set(["logout-all-response-loss-replay", "signed-out-settled"])],
  [
    "independent-set-after-other-logout-all",
    new Set(["independent-set-sign-in", "independent-set-after-other-logout-all"]),
  ],
]);

const LOGOUT_ALL_FINITE_READ_RETIREMENT_DISPATCH_PHASES = new Set([
  "cross-slot-deep-link",
  "slot-revocation-reauthentication",
  "logout-one",
  "csrf-fail-closed",
  "logout-all-response-loss-replay",
]);

const DOCUMENT_BOOTSTRAP_CANCELLATION_PATHS = new Map<string, ReadonlySet<string>>([
  // These phases intentionally create or reload a whole document. React can
  // cancel only its configuration/session bootstrap reads while replacing
  // that document; keep endpoint and phase checks exact so other reads stay red.
  ["primary-set-sign-in", new Set(["/v1/config/client", "/v1/auth/get-session"])],
  ["add-response-loss-replay", new Set(["/v1/config/client", "/v1/auth/get-session"])],
  ["second-tab-bootstrap", new Set(["/v1/config/client", "/v1/auth/get-session"])],
  ["cross-tab-select-race", new Set(["/v1/config/client", "/v1/auth/get-session"])],
  ["late-old-epoch-setup-beta-to-alpha", new Set(["/v1/config/client", "/v1/auth/get-session"])],
  ["late-old-epoch-alpha-to-beta", new Set(["/v1/config/client", "/v1/auth/get-session"])],
  [
    "late-old-epoch-primary-settled-before-old-release",
    new Set(["/v1/config/client", "/v1/auth/get-session"]),
  ],
  ["cross-slot-deep-link", new Set(["/v1/config/client", "/v1/auth/get-session"])],
  ["slot-revocation-reauthentication", new Set(["/v1/config/client", "/v1/auth/get-session"])],
  ["logout-one", new Set(["/v1/config/client", "/v1/auth/get-session"])],
  ["logout-all-response-loss-replay", new Set(["/v1/config/client", "/v1/auth/get-session"])],
  ["signed-out-settled", new Set(["/v1/config/client", "/v1/auth/get-session"])],
  ["responsive-evidence-bootstrap", new Set(["/v1/config/client", "/v1/auth/get-session"])],
  ["independent-set-sign-in", new Set(["/v1/config/client", "/v1/auth/get-session"])],
  [
    "independent-set-after-other-logout-all",
    new Set(["/v1/config/client", "/v1/auth/get-session"]),
  ],
]);

const DOCUMENT_WORKSPACE_CATALOG_CANCELLATION_PHASES = new Set([
  "primary-set-sign-in",
  "add-response-loss-replay",
  "second-tab-bootstrap",
  "cross-tab-select-race",
  "late-old-epoch-setup-beta-to-alpha",
  "late-old-epoch-alpha-to-beta",
  "late-old-epoch-primary-settled-before-old-release",
  "cross-slot-deep-link",
  "slot-revocation-reauthentication",
  "logout-one",
  "logout-all-response-loss-replay",
  "signed-out-settled",
  "responsive-evidence-bootstrap",
  "independent-set-sign-in",
  "independent-set-after-other-logout-all",
]);

// Session-page hooks now own their native request lifetime just like the
// catalog hooks above. A deliberate route/document replacement may therefore
// cancel only the exact paged session-list GET dispatched by that same phase.
const DOCUMENT_SESSION_PAGE_CANCELLATION_PHASES = DOCUMENT_WORKSPACE_CATALOG_CANCELLATION_PHASES;

// The rail's review badge issues one bounded, read-only POST search when a
// workspace document mounts. A deliberate whole-document replacement can
// cancel only that exact same-phase read before headers, just like the catalog
// and paged-session hooks above. Resets and cross-phase actor transitions stay
// governed by the stricter ledgers below.
const DOCUMENT_KNOWLEDGE_REVIEW_CANCELLATION_PHASES =
  DOCUMENT_WORKSPACE_CATALOG_CANCELLATION_PHASES;

const DOCUMENT_BOOTSTRAP_CANCELLATION_DISPATCH_PHASES = new Map<string, ReadonlySet<string>>([
  ["late-old-epoch-primary-settled-before-old-release", new Set(["late-old-epoch-alpha-to-beta"])],
  ["slot-revocation-reauthentication", new Set(["cross-slot-deep-link"])],
]);

const EXPECTED_HTTP_CONSOLE_ERRORS: ReadonlyArray<{
  phases: ReadonlySet<string>;
  pattern: RegExp;
}> = [
  {
    phases: new Set([
      ...ACTOR_TRANSITION_PHASES,
      "responsive-evidence-bootstrap",
      "second-tab-bootstrap",
      "independent-set-after-other-logout-all",
    ]),
    pattern:
      /^Failed to load resource: the server responded with a status of 409 \(Conflict\) @ \/v1\/auth\/get-session$/u,
  },
  {
    phases: new Set(["cross-tab-select-race"]),
    pattern:
      /^Failed to load resource: the server responded with a status of 409 \(Conflict\) @ \/v1\/auth\/session-set\/select$/u,
  },
  {
    phases: new Set(["csrf-fail-closed"]),
    pattern:
      /^Failed to load resource: the server responded with a status of 403 \(Forbidden\) @ \/v1\/auth\/session-set\/logout-all$/u,
  },
  {
    phases: new Set([
      "primary-set-sign-in",
      "second-tab-bootstrap",
      "add-response-loss-replay",
      "responsive-accessibility-evidence",
      "responsive-evidence-bootstrap",
      "cross-tab-select-race",
      "late-old-epoch-setup-beta-to-alpha",
      "late-old-epoch-alpha-to-beta",
      "late-old-epoch-primary-settled-before-old-release",
      "cross-slot-deep-link",
      "slot-revocation-reauthentication",
      "logout-one",
      "csrf-fail-closed",
      "logout-all-response-loss-replay",
      "independent-set-sign-in",
      "independent-set-after-other-logout-all",
    ]),
    pattern:
      /^Failed to load resource: the server responded with a status of 404 \(Not Found\) @ \/v1\/workspaces\/[0-9a-f-]+\/machines$/u,
  },
];

type ActorMutationAcceptance = {
  acceptedAt: number;
  actorEpoch: string | null;
  path: string;
  sessionSetAuthorityHash: string | null;
};

type BrowserRequestFailureInput = {
  crossTabReloadStartedAt?: number | undefined;
  acceptedActorTransitions?: readonly ActorMutationAcceptance[];
  actorEpoch: string | null;
  dispatchPhase: string;
  engine?: EngineName;
  failedAt?: number;
  failure: string;
  method: string;
  responsePhase: string;
  sessionSetAuthorityHash: string | null;
  startedAt?: number;
  url: string;
};

type FiniteReadRetirementInput = {
  acceptedActorTransitions: readonly ActorMutationAcceptance[];
  actorDispatches: readonly { actorEpoch: string; startedAt: number }[];
  actorEpoch: string | null;
  confirmedActorEpoch: string;
  confirmedAt: number;
  currentSessionSetAuthorityHash: string | null;
  dispatchPhase: string;
  method: string;
  oldWorkspaceId: string;
  pathname: string;
  requestSessionSetAuthorityHash: string | null;
  responseSeen: boolean;
  startedAt: number;
};

type LogoutAllFiniteReadRetirementInput = {
  acceptedActorTransitions: readonly ActorMutationAcceptance[];
  actorEpoch: string | null;
  confirmedActorEpoch: string;
  confirmedAt: number;
  currentSessionSetAuthorityHash: string | null;
  dispatchPhase: string;
  logoutAllAcceptedAt: number;
  method: string;
  oldWorkspaceId: string;
  pathname: string;
  requestSessionSetAuthorityHash: string | null;
  responseSeen: boolean;
  startedAt: number;
};

const ACTOR_CHANGING_ACCEPTANCE_PATHS = new Set([
  "/v1/auth/session-set/logout-all",
  "/v1/auth/session-set/logout-one",
  "/v1/auth/session-set/select",
  "/v1/auth/session-set/transactions/email-password",
]);

function isExpectedHttpConsoleError(rendered: string, phase: string): boolean {
  return EXPECTED_HTTP_CONSOLE_ERRORS.some(
    (expected) => expected.phases.has(phase) && expected.pattern.test(rendered),
  );
}

function sessionSetAuthorityHash(cookieHeader: string | null): string | null {
  const authority = cookieHeader
    ?.split(";")
    .map((cookie) => cookie.trim().split("=", 2))
    .find(([name]) => name === MANAGED_AUTH_SESSION_SET_COOKIE)?.[1];
  return authority && /^[A-Za-z0-9_-]{43}$/u.test(authority) ? managedAuthSha256(authority) : null;
}

function requestFailureProblem(input: BrowserRequestFailureInput): string | null {
  const requestUrl = new URL(input.url);
  const pathname = requestUrl.pathname;
  const isConnectionReset = /NET_RESET|CONNECTION_RESET/iu.test(input.failure);
  const isCancellation =
    /ERR_ABORTED|NS_(?:BINDING_ABORTED|ERROR_ABORT)|NET_RESET|CONNECTION_RESET|cancelled|canceled/iu.test(
      input.failure,
    );
  const isActorOwnedRead =
    (input.method === "GET" &&
      (pathname === "/v1/auth/get-session" || pathname === "/v1/auth/session-set")) ||
    isActorFencedRead(input.method, requestUrl);
  const allowedDispatchPhases = SCOPED_ACTOR_READ_CANCELLATION_DISPATCH_PHASES.get(
    input.responsePhase,
  );
  const isExpectedScopedActorReadCancellation =
    isCancellation &&
    !isConnectionReset &&
    isActorOwnedRead &&
    input.actorEpoch !== null &&
    allowedDispatchPhases?.has(input.dispatchPhase) === true;
  const startedAt = input.startedAt;
  const failedAt = input.failedAt;
  const reloadStartedAt = input.crossTabReloadStartedAt;
  const isExactNeutralRaceAbort =
    /^(?:(?:net::)?ERR_ABORTED|NS_BINDING_ABORTED|NS_ERROR_ABORT)$/u.test(input.failure.trim()) ||
    (input.engine === "webkit" && input.failure.trim() === "Load request cancelled");
  const isExpectedNeutralRaceReloadCancellation =
    isExactNeutralRaceAbort &&
    input.method === "GET" &&
    pathname === "/v1/auth/session-set" &&
    input.actorEpoch === null &&
    input.sessionSetAuthorityHash !== null &&
    input.dispatchPhase === "cross-tab-select-race" &&
    input.responsePhase === "cross-tab-select-race" &&
    typeof startedAt === "number" &&
    typeof failedAt === "number" &&
    typeof reloadStartedAt === "number" &&
    Number.isFinite(startedAt) &&
    Number.isFinite(failedAt) &&
    Number.isFinite(reloadStartedAt) &&
    failedAt >= reloadStartedAt &&
    failedAt - reloadStartedAt <= 10_000 &&
    input.acceptedActorTransitions?.some(
      (transition) =>
        transition.path === "/v1/auth/session-set/select" &&
        transition.actorEpoch !== null &&
        transition.sessionSetAuthorityHash === input.sessionSetAuthorityHash &&
        startedAt <= transition.acceptedAt &&
        transition.acceptedAt <= reloadStartedAt,
    ) === true;
  const isAcceptedActorTransitionCancellation =
    isCancellation &&
    isActorOwnedRead &&
    input.actorEpoch !== null &&
    typeof startedAt === "number" &&
    Number.isFinite(startedAt) &&
    typeof failedAt === "number" &&
    Number.isFinite(failedAt) &&
    input.acceptedActorTransitions?.some(
      (transition) =>
        ACTOR_CHANGING_ACCEPTANCE_PATHS.has(transition.path) &&
        transition.actorEpoch !== null &&
        transition.actorEpoch !== input.actorEpoch &&
        transition.sessionSetAuthorityHash === input.sessionSetAuthorityHash &&
        transition.acceptedAt >= startedAt &&
        transition.acceptedAt <= failedAt,
    ) === true;
  const isExpectedLogoutAllBoundedStreamCancellation =
    isCancellation &&
    !isConnectionReset &&
    input.method === "GET" &&
    input.actorEpoch !== null &&
    input.dispatchPhase === "late-old-epoch-primary-settled-before-old-release" &&
    input.responsePhase === "logout-all-response-loss-replay" &&
    requestUrl.searchParams.get("transport") === "http1-bounded" &&
    /^\/v1\/workspaces\/[0-9a-f-]+\/live-events\/stream$/u.test(pathname) &&
    typeof startedAt === "number" &&
    Number.isFinite(startedAt) &&
    typeof failedAt === "number" &&
    Number.isFinite(failedAt) &&
    input.acceptedActorTransitions?.some(
      (transition) =>
        transition.path === "/v1/auth/session-set/logout-all" &&
        transition.actorEpoch !== null &&
        transition.actorEpoch !== input.actorEpoch &&
        transition.acceptedAt >= startedAt &&
        transition.acceptedAt <= failedAt,
    ) === true;
  const isExpectedEvidenceCatalogCancellation =
    isCancellation &&
    !isConnectionReset &&
    input.method === "GET" &&
    input.actorEpoch !== null &&
    input.dispatchPhase === input.responsePhase &&
    DOCUMENT_WORKSPACE_CATALOG_CANCELLATION_PHASES.has(input.responsePhase) &&
    /^\/v1\/workspaces\/[0-9a-f-]+\/(?:realtime-)?model-catalog$/u.test(pathname);
  const isExpectedDocumentSessionPageCancellation =
    isCancellation &&
    !isConnectionReset &&
    input.method === "GET" &&
    input.actorEpoch !== null &&
    input.dispatchPhase === input.responsePhase &&
    DOCUMENT_SESSION_PAGE_CANCELLATION_PHASES.has(input.responsePhase) &&
    /^\/v1\/workspaces\/[0-9a-f-]+\/sessions$/u.test(pathname) &&
    requestUrl.searchParams.get("view") === "page";
  const isExpectedDocumentKnowledgeReviewCancellation =
    isCancellation &&
    !isConnectionReset &&
    input.method === "POST" &&
    input.actorEpoch !== null &&
    input.dispatchPhase === input.responsePhase &&
    DOCUMENT_KNOWLEDGE_REVIEW_CANCELLATION_PHASES.has(input.responsePhase) &&
    /^\/v1\/workspaces\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/knowledge\/entries\/search$/iu.test(
      pathname,
    );
  const isExpectedDocumentBootstrapCancellation =
    isCancellation &&
    !isConnectionReset &&
    input.method === "GET" &&
    DOCUMENT_BOOTSTRAP_CANCELLATION_PATHS.get(input.responsePhase)?.has(pathname) === true &&
    (input.dispatchPhase === input.responsePhase ||
      DOCUMENT_BOOTSTRAP_CANCELLATION_DISPATCH_PHASES.get(input.responsePhase)?.has(
        input.dispatchPhase,
      ) === true);
  const isExpectedWebKitReauthenticationChunkCancellation =
    input.engine === "webkit" &&
    input.failure.trim() === "Load request cancelled" &&
    input.method === "GET" &&
    input.actorEpoch === null &&
    input.dispatchPhase === "slot-revocation-reauthentication" &&
    input.responsePhase === "slot-revocation-reauthentication" &&
    /^\/assets\/realtime-[A-Za-z0-9_-]+\.js$/u.test(pathname);
  if (
    isExpectedScopedActorReadCancellation ||
    isExpectedNeutralRaceReloadCancellation ||
    isAcceptedActorTransitionCancellation ||
    isExpectedLogoutAllBoundedStreamCancellation ||
    isExpectedEvidenceCatalogCancellation ||
    isExpectedDocumentSessionPageCancellation ||
    isExpectedDocumentKnowledgeReviewCancellation ||
    isExpectedDocumentBootstrapCancellation ||
    isExpectedWebKitReauthenticationChunkCancellation
  ) {
    return null;
  }
  return `[dispatch=${input.dispatchPhase}; actor=${input.actorEpoch ?? "missing"}; response=${input.responsePhase}] ${input.method} ${input.url}: ${input.failure}`;
}

function isExpectedBoundedHttp1NativeSeam(input: {
  failedAt: number;
  failure: string;
  method: string;
  startedAt?: number;
  url: string;
}): boolean {
  if (
    input.method !== "GET" ||
    typeof input.startedAt !== "number" ||
    !Number.isFinite(input.startedAt) ||
    !Number.isFinite(input.failedAt)
  ) {
    return false;
  }
  // Chromium and Firefox expose concrete abort codes; WebKit reports a bare
  // cancellation word. Exact matching prevents an abort-shaped prefix from
  // hiding a reset, timeout, DNS, or other transport failure.
  const isCancellation =
    /^(?:(?:net::)?ERR_ABORTED|NS_(?:BINDING_ABORTED|ERROR_ABORT)|(?:request (?:was )?)?(?:cancelled|canceled))$/iu.test(
      input.failure.trim(),
    );
  const elapsedMs = input.failedAt - input.startedAt;
  // The browser-owned body and pre-header seams fire at eleven seconds. Allow
  // only the request-start offset plus bounded scheduling jitter; the
  // four-second logical reconnect grace does not extend the native request's
  // cancellation deadline.
  return (
    isBoundedHttp1StreamRequest(input.method, input.url) &&
    isCancellation &&
    elapsedMs >= 10_000 &&
    elapsedMs <= 15_000
  );
}

function isBoundedHttp1StreamRequest(method: string, rawUrl: string): boolean {
  if (method !== "GET") return false;
  const url = new URL(rawUrl);
  return (
    (url.pathname.endsWith("/stream") || url.pathname.includes("/live-events/stream")) &&
    url.searchParams.get("transport") === "http1-bounded"
  );
}

function retiredFiniteReadTerminalProblem(
  description: string | undefined,
  terminal: { kind: "finished" } | { kind: "response"; status: number },
): string | null {
  if (description === undefined) return null;
  return terminal.kind === "response"
    ? `${description} [unexpected-late-response=${terminal.status}]`
    : `${description} [unexpected-late-finish]`;
}

function finiteReadMayRetireAfterActorTransition(input: FiniteReadRetirementInput): boolean {
  const exactOldWorkspacePrefix = `/v1/workspaces/${encodeURIComponent(input.oldWorkspaceId)}/`;
  // Chromium can omit the HttpOnly Cookie header from both synchronous and
  // asynchronous Playwright request inspection after an aborted document.
  // That absence is accepted only for the exact second-tab bootstrap/direct
  // select race: the request and positive new-actor dispatch belong to the
  // same Page and BrowserContext, the accepted select carries the context's
  // current authority hash, and no session-set replacement occurs in either
  // phase.
  const requestAuthorityMatches =
    input.requestSessionSetAuthorityHash === input.currentSessionSetAuthorityHash ||
    (input.requestSessionSetAuthorityHash === null &&
      new Set(["second-tab-bootstrap", "cross-tab-select-race"]).has(input.dispatchPhase));
  const oldWorkspaceActorRead =
    input.actorEpoch !== null &&
    input.actorEpoch !== input.confirmedActorEpoch &&
    input.pathname.startsWith(exactOldWorkspacePrefix);
  // During the direct select race Chromium can also leave the pre-selection
  // neutral session-set projection without any terminal event. It has no actor
  // epoch to compare, so bind it instead to the exact path, direct-race phase,
  // unchanged HttpOnly authority, pre-acceptance start, accepted select, and a
  // positive dispatch from the confirmed actor on this same page.
  const neutralPreSelectionRead =
    input.actorEpoch === null &&
    input.dispatchPhase === "cross-tab-select-race" &&
    input.pathname === "/v1/auth/session-set";
  const authorityMatchesScope = neutralPreSelectionRead
    ? input.requestSessionSetAuthorityHash === input.currentSessionSetAuthorityHash
    : requestAuthorityMatches;
  return (
    new Set(["GET", "HEAD"]).has(input.method) &&
    !input.responseSeen &&
    (oldWorkspaceActorRead || neutralPreSelectionRead) &&
    input.currentSessionSetAuthorityHash !== null &&
    authorityMatchesScope &&
    input.acceptedActorTransitions.some(
      (transition) =>
        transition.path === "/v1/auth/session-set/select" &&
        transition.actorEpoch === input.confirmedActorEpoch &&
        transition.sessionSetAuthorityHash === input.currentSessionSetAuthorityHash &&
        transition.acceptedAt <= input.confirmedAt &&
        (!neutralPreSelectionRead || input.startedAt <= transition.acceptedAt) &&
        input.actorDispatches.some(
          (dispatch) =>
            dispatch.actorEpoch === input.confirmedActorEpoch &&
            dispatch.startedAt >= transition.acceptedAt &&
            dispatch.startedAt >= input.startedAt &&
            dispatch.startedAt <= input.confirmedAt,
        ),
    )
  );
}

function finiteReadMayRetireAfterLogoutAllAuthorityReset(
  input: LogoutAllFiniteReadRetirementInput,
): boolean {
  // Chromium and Firefox can omit every Playwright terminal for a finite request
  // that was still queued when logout-all synchronously aborted the old actor.
  // Retire only a pre-acceptance read of the old workspace, or a poll of the old
  // person's inbox, whose old HttpOnly authority is bound to the exact accepted
  // reset and differs from the confirmed replacement set.
  const exactOldWorkspacePrefix = `/v1/workspaces/${encodeURIComponent(input.oldWorkspaceId)}/`;
  return (
    new Set(["GET", "HEAD"]).has(input.method) &&
    input.actorEpoch !== null &&
    input.actorEpoch !== input.confirmedActorEpoch &&
    !input.responseSeen &&
    (input.pathname.startsWith(exactOldWorkspacePrefix) || input.pathname === "/v1/inbox") &&
    LOGOUT_ALL_FINITE_READ_RETIREMENT_DISPATCH_PHASES.has(input.dispatchPhase) &&
    input.currentSessionSetAuthorityHash !== null &&
    input.requestSessionSetAuthorityHash !== null &&
    input.requestSessionSetAuthorityHash !== input.currentSessionSetAuthorityHash &&
    Number.isFinite(input.startedAt) &&
    Number.isFinite(input.logoutAllAcceptedAt) &&
    Number.isFinite(input.confirmedAt) &&
    input.startedAt <= input.logoutAllAcceptedAt &&
    input.logoutAllAcceptedAt <= input.confirmedAt &&
    input.acceptedActorTransitions.some(
      (transition) =>
        transition.path === "/v1/auth/session-set/logout-all" &&
        transition.acceptedAt === input.logoutAllAcceptedAt &&
        transition.actorEpoch !== null &&
        transition.actorEpoch !== input.actorEpoch &&
        transition.sessionSetAuthorityHash === input.requestSessionSetAuthorityHash,
    )
  );
}

function actorTransitionResponseDispatchPhaseMatches(input: {
  dispatchPhase: string;
  expectedPhase: string;
  permitsDirectRacePredecessors: boolean;
  responsePhase: string;
}): boolean {
  if (input.responsePhase !== input.expectedPhase) return false;
  return input.permitsDirectRacePredecessors
    ? input.expectedPhase === "cross-tab-select-race" &&
        DIRECT_RACE_ACTOR_RESPONSE_DISPATCH_PHASES.has(input.dispatchPhase)
    : input.dispatchPhase === input.expectedPhase;
}

function isActorTransitionRead(method: string, pathname: string): boolean {
  return (
    method === "GET" ||
    (method === "POST" && /^\/v1\/workspaces\/[^/]+\/knowledge\/entries\/search$/.test(pathname))
  );
}

// The person's own reads outside any workspace. Like workspace reads they carry
// the selected actor's epoch, so the actor fence rejects one still in flight
// when another tab moves the selection on. The inbox polls (and reads again on
// focus), so one can be in flight at any moment.
const PERSON_ACTOR_READ_PATHS = new Set([
  "/v1/workspaces",
  "/v1/organization-invitations",
  "/v1/inbox",
  "/v1/billing",
  "/v1/decision-cards",
]);

function isPersonActorRead(method: string, url: URL): boolean {
  return (
    method === "GET" &&
    PERSON_ACTOR_READ_PATHS.has(url.pathname) &&
    (url.pathname !== "/v1/billing" ||
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
        url.searchParams.get("accountId") ?? "",
      ))
  );
}

/** A read the actor fence rejects (409) once the selected actor has changed. */
function isActorFencedRead(method: string, url: URL): boolean {
  return (
    isPersonActorRead(method, url) ||
    (url.pathname.startsWith("/v1/workspaces/") && isActorTransitionRead(method, url.pathname))
  );
}

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let edge: ReturnType<typeof Bun.serve> | null = null;
let publicOrigin = "";
let edgeCookieSummary = "not-observed";
let completionResponseLoss: CompletionResponseLoss | null = null;
const actorMutationAcceptances: ActorMutationAcceptance[] = [];
const observedBrowserProblems = new WeakMap<Page, BrowserProblems>();
let companionReadDiagnostics: {
  page: Page;
  ledger: ReturnType<typeof createAccountReadDiagnostics>;
} | null = null;
let alpha: AccountFixture;
let beta: AccountFixture;

function workflowStub(): SessionWorkflowClient {
  const noop = async () => undefined;
  return {
    signalUserMessage: noop,
    wakeSessionWorkflow: noop,
    requestSessionWorkflowWakeDispatch: noop,
    signalApprovalDecision: noop,
    signalSessionControl: noop,
    syncScheduledTask: noop,
    deleteScheduledTaskSchedule: noop,
    triggerScheduledTask: noop,
  } as unknown as SessionWorkflowClient;
}

function appDatabaseUrl(fixture: OwnerMigratedTestDatabase): string {
  const value = new URL(fixture.ownerUrl);
  value.username = "opengeni_app";
  value.password = fixture.appPassword;
  return value.toString();
}

function sdk(cookie: string, actorEpoch: string): OpenGeniClient {
  return new OpenGeniClient({
    baseUrl: publicOrigin,
    headers: { cookie, [MANAGED_AUTH_ACTOR_EPOCH_HEADER]: actorEpoch },
  });
}

async function createActualUser(input: {
  displayName: string;
  email: string;
}): Promise<AccountFixture> {
  if (!owned) throw new Error("database fixture unavailable");
  const signUp = await fetch(`${publicOrigin}/v1/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: input.displayName,
      email: input.email,
      password: PASSWORD,
    }),
  });
  expect(signUp.status).toBeLessThan(300);
  // The account is created just after the answer.
  await settleDeferredManagedAuthEmails();
  await owned.admin`update auth_users set email_verified = true where email = ${input.email}`;
  return {
    displayName: input.displayName,
    email: input.email,
    organizationName: input.displayName,
    organizationId: "",
    workspaceId: "",
    sessionId: "",
  };
}

async function browserCookieHeader(context: BrowserContext): Promise<string> {
  return (await context.cookies(publicOrigin))
    .map(({ name, value }) => `${name}=${value}`)
    .join("; ");
}

async function authSessionCount(email: string): Promise<number> {
  if (!owned) throw new Error("database fixture unavailable");
  const [row] = await owned.admin<{ count: number }[]>`
    select count(*)::int as count
    from auth_sessions session
    inner join auth_users auth_user on auth_user.id = session.user_id
    where auth_user.email = ${email}`;
  if (!row) throw new Error("provider session count unavailable");
  return row.count;
}

function observeBrowser(page: Page): BrowserProblems {
  const problems: BrowserProblems = {
    capabilityDiagnostics: createCapabilityDiagnostics(),
    mainFrameCommits: [],
    acceptedRequestTerminals: [],
    activeStreams: new Map(),
    boundedHttp1StreamDispatches: 0,
    boundedHttp1NativeSeams: 0,
    actorDispatches: [],
    actorFenceResponses: [],
    actorTransitionResponses: [],
    consoleErrors: [],
    phase: "initialization",
    pageErrorEvidence: [],
    pageErrors: [],
    failedRequests: [],
    pendingFiniteReads: new Map(),
    pendingRequestFailureChecks: new Set(),
    retirementChecks: [],
    retiredFiniteReads: [],
    retiredFiniteReadTombstones: new Map(),
  };
  observedBrowserProblems.set(page, problems);
  // A reload or navigation takes down the old document's requests; Chromium
  // then reports no terminal for them at all, so the ledger closes them itself.
  const documents = new DocumentRequestLedger();
  const isMainFrameDocumentRequest = (request: BrowserRequest) =>
    request.isNavigationRequest() && request.frame() === page.mainFrame();
  const requestPhases = new WeakMap<
    object,
    {
      actorEpoch: string | null;
      phase: string;
      sessionSetAuthorityHash: Promise<string | null>;
      startedAt: number;
    }
  >();
  page.on("request", (request) => {
    documents.request(request, isMainFrameDocumentRequest(request) ? request.url() : null);
    const requestUrl = new URL(request.url());
    const pathname = requestUrl.pathname;
    if (companionReadDiagnostics?.page === page) {
      companionReadDiagnostics.ledger.start("browser", request, request.method(), pathname);
    }
    const actorEpoch = request.headers()[MANAGED_AUTH_ACTOR_EPOCH_HEADER] ?? null;
    const startedAt = performance.now();
    const requestSessionSetAuthorityHash = request
      .headerValue("cookie")
      .then(sessionSetAuthorityHash, () => null);
    problems.capabilityDiagnostics.request(
      request,
      problems.phase,
      request.url(),
      request.method(),
      actorEpoch,
    );
    void requestSessionSetAuthorityHash.then((authorityHash) => {
      problems.capabilityDiagnostics.authority(request, problems.phase, authorityHash);
    });
    if (actorEpoch !== null) problems.actorDispatches.push({ actorEpoch, startedAt });
    if (pathname.endsWith("/stream") || pathname.includes("/live-events/stream")) {
      if (requestUrl.searchParams.get("transport") === "http1-bounded") {
        problems.boundedHttp1StreamDispatches += 1;
      }
      problems.activeStreams.set(
        request,
        `[dispatch=${problems.phase}; actor=${actorEpoch ?? "missing"}] ${request.method()} ${request.url()}`,
      );
    }
    // Product mutation helpers are awaited explicitly and remain covered by
    // the strict failure ledger. This tracker prevents a full-document goto
    // from tearing down background finite reads from the just-selected actor.
    const isFiniteApiRead =
      (request.method() === "GET" ||
        (request.method() === "POST" &&
          /^\/v1\/workspaces\/[^/]+\/knowledge\/entries\/search$/.test(pathname))) &&
      pathname.startsWith("/v1/") &&
      !pathname.endsWith("/stream") &&
      !pathname.includes("/live-events/stream");
    if (isFiniteApiRead) {
      problems.pendingFiniteReads.set(request, {
        actorEpoch,
        description: `[dispatch=${problems.phase}; actor=${actorEpoch ?? "missing"}; start=${startedAt.toFixed(1)}] ${request.method()} ${request.url()}`,
        dispatchPhase: problems.phase,
        method: request.method(),
        pathname,
        responseSeen: false,
        sessionSetAuthorityHashImmediate: sessionSetAuthorityHash(
          request.headers()["cookie"] ?? null,
        ),
        sessionSetAuthorityHash: requestSessionSetAuthorityHash,
        startedAt,
        url: request.url(),
      });
    }
    requestPhases.set(request, {
      actorEpoch,
      phase: problems.phase,
      sessionSetAuthorityHash: requestSessionSetAuthorityHash,
      startedAt,
    });
  });
  page.on("response", (response) => {
    const request = response.request();
    documents.response(request);
    problems.capabilityDiagnostics.response(request, problems.phase, response.status());
    if (companionReadDiagnostics?.page === page) {
      companionReadDiagnostics.ledger.response("browser", request, response.status());
    }
    const pathname = new URL(response.url()).pathname;
    const retiredTerminalProblem = retiredFiniteReadTerminalProblem(
      problems.retiredFiniteReadTombstones.get(request),
      { kind: "response", status: response.status() },
    );
    if (retiredTerminalProblem !== null) {
      problems.failedRequests.push(retiredTerminalProblem);
      problems.retiredFiniteReadTombstones.delete(request);
    }
    const pendingFiniteRead = problems.pendingFiniteReads.get(request);
    if (pendingFiniteRead !== undefined) {
      pendingFiniteRead.description = `${pendingFiniteRead.description} [response=${response.status()}; end=${performance.now().toFixed(1)}]`;
      pendingFiniteRead.responseSeen = true;
    }
    if (response.status() === 401 && pathname.startsWith("/v1/workspaces/")) {
      const dispatch = requestPhases.get(request);
      const responseUrl = new URL(response.url());
      problems.actorFenceResponses.push({
        actorEpoch: dispatch?.actorEpoch ?? null,
        dispatchPhase: dispatch?.phase ?? "unknown",
        endedAt: performance.now(),
        method: request.method(),
        pathname,
        responsePhase: problems.phase,
        search: responseUrl.search,
        startedAt: dispatch?.startedAt ?? Number.NaN,
        status: response.status(),
      });
    }
    const recordsActorTransition =
      (response.status() === 403 &&
        pathname.endsWith("/attention") &&
        new Set(["logout-one", "logout-all-response-loss-replay"]).has(problems.phase)) ||
      (response.status() === 409 &&
        isActorFencedRead(request.method(), new URL(response.url())) &&
        problems.phase === "cross-tab-select-race");
    if (recordsActorTransition) {
      const dispatch = requestPhases.get(request);
      problems.actorTransitionResponses.push({
        actorEpoch: dispatch?.actorEpoch ?? null,
        dispatchPhase: dispatch?.phase ?? "unknown",
        endedAt: performance.now(),
        method: request.method(),
        pathname,
        request,
        responsePhase: problems.phase,
        startedAt: dispatch?.startedAt ?? Number.NaN,
        status: response.status(),
      });
    }
  });
  page.on("requestfinished", (request) => {
    problems.capabilityDiagnostics.terminal(request, problems.phase, "finished");
    if (companionReadDiagnostics?.page === page) {
      companionReadDiagnostics.ledger.finish("browser", request, "finished");
    }
    const finishedAt = performance.now();
    const finishedUrl = new URL(request.url());
    const finishedFiniteRead = problems.pendingFiniteReads.get(request);
    const finishedBoundedStream = isBoundedHttp1StreamRequest(request.method(), request.url());
    problems.activeStreams.delete(request);
    problems.pendingFiniteReads.delete(request);
    if (
      problems.phase === "slot-revocation-reauthentication" &&
      (finishedFiniteRead !== undefined || finishedBoundedStream)
    ) {
      // After its finite bytes are detached, WebKit may report the explicit
      // native-fetch retirement—or an old-document finite-read cancellation—
      // as a renderer access-control error while Playwright has already
      // classified the same request as finished. Keep exact terminal evidence
      // for the same bijective page-error fence used by requestfailed;
      // unrelated successful requests cannot authorize it.
      if (finishedBoundedStream) problems.boundedHttp1NativeSeams += 1;
      problems.acceptedRequestTerminals.push({
        observedAt: finishedAt,
        origin: finishedUrl.origin,
        pathnameAndSearch: `${finishedUrl.pathname}${finishedUrl.search}`,
        responsePhase: problems.phase,
        terminal: "finished",
      });
    }
    const retiredTerminalProblem = retiredFiniteReadTerminalProblem(
      problems.retiredFiniteReadTombstones.get(request),
      { kind: "finished" },
    );
    if (retiredTerminalProblem !== null) {
      problems.failedRequests.push(retiredTerminalProblem);
      problems.retiredFiniteReadTombstones.delete(request);
    }
  });
  page.on("console", (message) => {
    if (message.type() === "error") {
      const source = message.location().url;
      const rendered = source ? `${message.text()} @ ${new URL(source).pathname}` : message.text();
      // The journey deliberately proves fail-closed 403/409 requests, while a
      // disabled Connected Machines surface deliberately returns 404. Keep
      // every other browser error strict.
      if (!isExpectedHttpConsoleError(rendered, problems.phase)) {
        problems.consoleErrors.push(`[${problems.phase}] ${rendered}`);
        problems.capabilityDiagnostics.console(problems.phase, source, message.text());
      }
    }
  });
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) return;
    problems.mainFrameCommits.push(performance.now());
    if (!documents.mainFrameNavigated(frame.url())) return;
    for (const [request, pending] of problems.pendingFiniteReads) {
      if (!documents.replaced(request)) continue;
      problems.pendingFiniteReads.delete(request);
      problems.retiredFiniteReads.push(`${pending.description} [retired=document-replaced]`);
    }
    for (const request of problems.activeStreams.keys()) {
      if (documents.replaced(request)) problems.activeStreams.delete(request);
    }
  });
  page.on("pageerror", (error) => {
    const message = `[${problems.phase}] ${error.message}`;
    // WebKit cuts off a read the outgoing document starts once its replacing
    // navigation is under way before Playwright reports it as a request. Only
    // the page error remains, always before the new document commits.
    const readUrl = webKitAccessControlError(message)?.pathnameAndSearch;
    const unreportedReadOfReplacedDocument =
      readUrl !== undefined &&
      documents.replacingDocument() &&
      ![...problems.pendingFiniteReads.values()].some(({ url }) => url.endsWith(readUrl));
    problems.pageErrorEvidence.push({
      message,
      observedAt: performance.now(),
      ...(unreportedReadOfReplacedDocument ? { unreportedReadOfReplacedDocument } : {}),
    });
    problems.pageErrors.push(message);
  });
  page.on("requestfailed", (request) => {
    problems.capabilityDiagnostics.terminal(request, problems.phase, "failed");
    if (companionReadDiagnostics?.page === page) {
      companionReadDiagnostics.ledger.finish("browser", request, "failed");
    }
    const failedAt = performance.now();
    const dispatch = requestPhases.get(request);
    const failure = request.failure()?.errorText ?? "unknown";
    const responsePhase = problems.phase;
    const failedUrl = new URL(request.url());
    const wasRetiredFiniteRead = problems.retiredFiniteReadTombstones.has(request);
    problems.activeStreams.delete(request);
    problems.retiredFiniteReadTombstones.delete(request);
    // A failed finite read is terminal whether expected or not. Remove it from
    // quiescence tracking, but keep every non-transition failure in the strict
    // final ledger—including canceled product mutations.
    problems.pendingFiniteReads.delete(request);
    if (
      isExpectedBoundedHttp1NativeSeam({
        failedAt,
        failure,
        method: request.method(),
        startedAt: dispatch?.startedAt,
        url: request.url(),
      })
    ) {
      problems.boundedHttp1NativeSeams += 1;
      // WebKit can additionally surface the exact canceled request as a page
      // access-control error. Preserve the URL, phase, and timestamp so the
      // page-error gate can require the same strict one-to-one correlation as
      // actor-transition cancellations instead of broadly allowing CORS text.
      problems.acceptedRequestTerminals.push({
        observedAt: failedAt,
        origin: failedUrl.origin,
        pathnameAndSearch: `${failedUrl.pathname}${failedUrl.search}`,
        responsePhase,
        terminal: "failed",
      });
      return;
    }
    const documentReplacedBeforeFailure =
      documents.replaced(request) || documents.replacing(request);
    documents.failed(request);
    const check = (async () => {
      if (isBrowserCancellation(failure)) {
        // WebKit and Firefox can cancel a superseded document request, or the
        // outgoing document's in-flight reads, before they report the
        // navigation responsible; one protocol round trip delivers it.
        if (
          await cancelledWithReplacedDocument(
            documents,
            request,
            documentReplacedBeforeFailure,
            () => page.evaluate(() => undefined),
          )
        ) {
          // Taken down with its document by a reload or navigation: nothing it
          // could still deliver has a document to reach.
          problems.retirementChecks.push(
            JSON.stringify({
              dispatchPhase: dispatch?.phase ?? "unknown",
              failure,
              method: request.method(),
              pathname: failedUrl.pathname,
              responsePhase,
              result: "cancelled-with-replaced-document",
            }),
          );
          problems.acceptedRequestTerminals.push({
            observedAt: failedAt,
            origin: failedUrl.origin,
            pathnameAndSearch: `${failedUrl.pathname}${failedUrl.search}`,
            responsePhase,
            terminal: "failed",
          });
          return;
        }
      }
      const problem = requestFailureProblem({
        crossTabReloadStartedAt: problems.crossTabReloadStartedAt,
        acceptedActorTransitions: actorMutationAcceptances,
        actorEpoch: dispatch?.actorEpoch ?? null,
        dispatchPhase: dispatch?.phase ?? "unknown",
        engine: requestedEngine as EngineName,
        failedAt,
        failure,
        method: request.method(),
        responsePhase,
        sessionSetAuthorityHash: dispatch ? await dispatch.sessionSetAuthorityHash : null,
        startedAt: dispatch?.startedAt,
        url: request.url(),
      });
      if (problem !== null) {
        problems.failedRequests.push(problem);
      } else {
        if (wasRetiredFiniteRead) {
          // A late failed terminal proves the retired read produced no
          // response, but it still has to pass the complete cancellation
          // ledger above. Record that strict disposition instead of silently
          // treating the tombstone as a broad failure exemption.
          problems.retirementChecks.push(
            JSON.stringify({
              dispatchPhase: dispatch?.phase ?? "unknown",
              failure,
              method: request.method(),
              pathname: failedUrl.pathname,
              responsePhase,
              result: "retired-read-cancelled-with-strict-evidence",
            }),
          );
        }
        problems.acceptedRequestTerminals.push({
          observedAt: failedAt,
          origin: failedUrl.origin,
          pathnameAndSearch: `${failedUrl.pathname}${failedUrl.search}`,
          responsePhase,
          terminal: "failed",
        });
      }
    })();
    problems.pendingRequestFailureChecks.add(check);
    void check.finally(() => problems.pendingRequestFailureChecks.delete(check));
  });
  return problems;
}

function setBrowserPhase(problems: BrowserProblems, phase: string): void {
  problems.phase = phase;
  problems.capabilityDiagnostics.boundary(phase, "phase");
}

async function waitForFiniteReadQuiescence(
  problems: BrowserProblems,
  timeout = 30_000,
): Promise<void> {
  await waitForFiniteReadQuiescenceAcross([problems], timeout);
}

async function waitForFiniteReadQuiescenceAcross(
  ledgers: readonly BrowserProblems[],
  timeout = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  let quietSince: number | null = null;
  while (Date.now() < deadline) {
    if (ledgers.every((problems) => problems.pendingFiniteReads.size === 0)) {
      quietSince ??= Date.now();
      if (Date.now() - quietSince >= 250) return;
    } else {
      quietSince = null;
    }
    await Bun.sleep(25);
  }
  throw new Error(
    `finite browser reads did not settle: ${JSON.stringify(
      ledgers.map((problems) => ({
        pending: [...problems.pendingFiniteReads.values()]
          .map(({ description }) => description)
          .sort(),
        activeStreams: [...problems.activeStreams.values()].sort(),
        actorDispatches: problems.actorDispatches.slice(-20),
        retirementChecks: problems.retirementChecks.slice(-20),
        retiredFiniteReads: problems.retiredFiniteReads.slice(-20),
        edge: [...problems.pendingFiniteReads.values()].map((pending) => ({
          pending: pending.description,
          edgeMatches: edgeRequestLog.filter(
            (entry) =>
              entry.pathname === pending.pathname &&
              Math.abs(entry.startedAt - pending.startedAt) < 60_000,
          ),
        })),
        edgePending: [...pendingAccountApiRequests.values()],
      })),
    )}; acceptances=${JSON.stringify(actorMutationAcceptances.slice(-20))}`,
  );
}

async function waitForCompanionFiniteReadQuiescence(
  problems: BrowserProblems,
  intentionallyHeldRequest: object,
  timeout = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  let quietSince: number | null = null;
  while (Date.now() < deadline) {
    const companions = [...problems.pendingFiniteReads.keys()].filter(
      (request) => request !== intentionallyHeldRequest,
    );
    if (companions.length === 0) {
      quietSince ??= Date.now();
      if (Date.now() - quietSince >= 250) return;
    } else {
      quietSince = null;
    }
    await Bun.sleep(25);
  }
  throw new Error(
    `companion browser reads did not settle around the intentional hold: ${JSON.stringify(
      [...problems.pendingFiniteReads.entries()]
        .filter(([request]) => request !== intentionallyHeldRequest)
        .map(([, pending]) => ({
          pending: pending.description,
          edgeMatches: edgeRequestLog.filter(
            (entry) =>
              entry.pathname === pending.pathname &&
              Math.abs(entry.startedAt - pending.startedAt) < 60_000,
          ),
        }))
        .sort((left, right) => left.pending.localeCompare(right.pending)),
    )}`,
  );
}

async function retirePendingReadsAfterConfirmedActorTransition(
  page: Page,
  problems: BrowserProblems,
  input: {
    confirmedActorEpoch: string;
    confirmedAt: number;
    oldWorkspaceId: string;
  },
): Promise<void> {
  const currentSessionSetAuthorityHash = sessionSetAuthorityHash(
    await browserCookieHeader(page.context()),
  );
  for (const [request, pending] of [...problems.pendingFiniteReads.entries()]) {
    const requestSessionSetAuthorityHash =
      pending.sessionSetAuthorityHashImmediate ??
      (await Promise.race([pending.sessionSetAuthorityHash, Bun.sleep(1_000).then(() => null)]));
    const retirementInput = {
      acceptedActorTransitions: actorMutationAcceptances,
      actorDispatches: problems.actorDispatches,
      actorEpoch: pending.actorEpoch,
      confirmedActorEpoch: input.confirmedActorEpoch,
      confirmedAt: input.confirmedAt,
      currentSessionSetAuthorityHash,
      dispatchPhase: pending.dispatchPhase,
      method: pending.method,
      oldWorkspaceId: input.oldWorkspaceId,
      pathname: pending.pathname,
      requestSessionSetAuthorityHash,
      responseSeen: pending.responseSeen,
      startedAt: pending.startedAt,
    } satisfies FiniteReadRetirementInput;
    const mayRetire = finiteReadMayRetireAfterActorTransition(retirementInput);
    problems.retirementChecks.push(
      JSON.stringify({
        actorEpoch: pending.actorEpoch,
        confirmedActorEpoch: input.confirmedActorEpoch,
        currentSessionSetAuthorityPresent: currentSessionSetAuthorityHash !== null,
        dispatchPhase: pending.dispatchPhase,
        method: pending.method,
        pathname: pending.pathname,
        requestSessionSetAuthorityMatches:
          requestSessionSetAuthorityHash === currentSessionSetAuthorityHash,
        requestSessionSetAuthorityPresent: requestSessionSetAuthorityHash !== null,
        responseSeen: pending.responseSeen,
        result: mayRetire ? "retired" : "kept",
        startedAt: pending.startedAt,
      }),
    );
    if (!mayRetire) {
      continue;
    }
    problems.retiredFiniteReads.push(
      `${pending.description} [retired=confirmed-actor-${input.confirmedActorEpoch}]`,
    );
    problems.retiredFiniteReadTombstones.set(request, pending.description);
    problems.pendingFiniteReads.delete(request);
  }
}

async function retirePendingReadsAfterConfirmedLogoutAllAuthorityReset(
  page: Page,
  problems: BrowserProblems,
  input: {
    confirmedActorEpoch: string;
    confirmedAt: number;
    logoutAllAcceptedAt: number;
    oldWorkspaceId: string;
  },
): Promise<void> {
  const currentSessionSetAuthorityHash = sessionSetAuthorityHash(
    await browserCookieHeader(page.context()),
  );
  for (const [request, pending] of [...problems.pendingFiniteReads.entries()]) {
    const requestSessionSetAuthorityHash =
      pending.sessionSetAuthorityHashImmediate ??
      (await Promise.race([pending.sessionSetAuthorityHash, Bun.sleep(1_000).then(() => null)]));
    const mayRetire = finiteReadMayRetireAfterLogoutAllAuthorityReset({
      acceptedActorTransitions: actorMutationAcceptances,
      actorEpoch: pending.actorEpoch,
      confirmedActorEpoch: input.confirmedActorEpoch,
      confirmedAt: input.confirmedAt,
      currentSessionSetAuthorityHash,
      dispatchPhase: pending.dispatchPhase,
      logoutAllAcceptedAt: input.logoutAllAcceptedAt,
      method: pending.method,
      oldWorkspaceId: input.oldWorkspaceId,
      pathname: pending.pathname,
      requestSessionSetAuthorityHash,
      responseSeen: pending.responseSeen,
      startedAt: pending.startedAt,
    });
    problems.retirementChecks.push(
      JSON.stringify({
        actorEpoch: pending.actorEpoch,
        confirmedActorEpoch: input.confirmedActorEpoch,
        currentSessionSetAuthorityPresent: currentSessionSetAuthorityHash !== null,
        dispatchPhase: pending.dispatchPhase,
        logoutAllAcceptedAt: input.logoutAllAcceptedAt,
        method: pending.method,
        pathname: pending.pathname,
        requestSessionSetAuthorityChanged:
          requestSessionSetAuthorityHash !== null &&
          requestSessionSetAuthorityHash !== currentSessionSetAuthorityHash,
        requestSessionSetAuthorityPresent: requestSessionSetAuthorityHash !== null,
        responseSeen: pending.responseSeen,
        result: mayRetire ? "retired-after-logout-all" : "kept-after-logout-all",
        startedAt: pending.startedAt,
      }),
    );
    if (!mayRetire) continue;
    problems.retiredFiniteReads.push(
      `${pending.description} [retired=confirmed-logout-all-authority-reset]`,
    );
    problems.retiredFiniteReadTombstones.set(request, pending.description);
    problems.pendingFiniteReads.delete(request);
  }
}

async function settlePendingRequestFailureChecks(problems: BrowserProblems): Promise<void> {
  while (problems.pendingRequestFailureChecks.size > 0) {
    await Promise.all([...problems.pendingRequestFailureChecks]);
  }
}

async function expectNoBrowserProblems(problems: BrowserProblems): Promise<void> {
  // An idle page can start a routine read between the caller's own wait and
  // this snapshot. Let it finish: one that fails is still reported below, and
  // one that never finishes fails the wait.
  do {
    await waitForFiniteReadQuiescence(problems);
    await settlePendingRequestFailureChecks(problems);
  } while (problems.pendingFiniteReads.size > 0);
  expect({
    actorFenceResponses: problems.actorFenceResponses,
    actorTransitionResponses: problems.actorTransitionResponses,
    consoleErrors: problems.consoleErrors,
    failedRequests: problems.failedRequests,
    pageErrors: problems.pageErrors,
    pendingFiniteReads: [...problems.pendingFiniteReads.values()]
      .map(({ description }) => description)
      .sort(),
  }).toEqual({
    actorFenceResponses: [],
    actorTransitionResponses: [],
    consoleErrors: [],
    pageErrors: [],
    failedRequests: [],
    pendingFiniteReads: [],
  });
}

async function expectAndConsumeConsoleErrors(
  page: Page,
  problems: BrowserProblems,
  allowed: string[] | (() => Promise<string[]>),
  required?: string[],
): Promise<void> {
  // Console delivery trails the response event by a task. Consume only the
  // exact fail-closed requests intentionally induced by the current window;
  // every later or additional browser error remains subject to the final gate.
  const capabilityGateId = problems.capabilityDiagnostics.beginGate(problems.phase);
  await page.waitForTimeout(1_000);
  const allowedMessages = typeof allowed === "function" ? await allowed() : allowed;
  const counts = Object.fromEntries(
    [...new Set(problems.consoleErrors)].map((message) => [
      message,
      problems.consoleErrors.filter((candidate) => candidate === message).length,
    ]),
  );
  const allowedCounts = Object.fromEntries(
    [...new Set(allowedMessages)].map((message) => [
      message,
      allowedMessages.filter((candidate) => candidate === message).length,
    ]),
  );
  problems.capabilityDiagnostics.countedGate(problems.phase, capabilityGateId);
  expect({
    excess: Object.fromEntries(
      Object.entries(counts).filter(([message, count]) => count > (allowedCounts[message] ?? 0)),
    ),
    missing: (required ?? allowedMessages).filter(
      (message) => !problems.consoleErrors.includes(message),
    ),
  }).toEqual({ excess: {}, missing: [] });
  problems.consoleErrors.splice(0);
  problems.capabilityDiagnostics.clearedGate(problems.phase, capabilityGateId);
}

async function expectAndConsumePageErrors(
  page: Page,
  problems: BrowserProblems,
  allowed: string[] | (() => string[]),
  required: string[],
): Promise<void> {
  // A request terminal is delivered over Playwright independently from the
  // renderer task that reports the corresponding page error. Wait until the
  // evidence stream has been quiet across two renderer task boundaries before
  // matching it. The matcher retains a separate, bounded lifecycle window for
  // delayed WebKit callbacks; anything delivered after this checkpoint remains
  // in the final strict ledger.
  let latestEvidenceAt = Number.NEGATIVE_INFINITY;
  while (true) {
    await settlePendingRequestFailureChecks(problems);
    latestEvidenceAt = Math.max(
      latestEvidenceAt,
      ...problems.acceptedRequestTerminals.map(({ observedAt }) => observedAt),
      ...problems.pageErrorEvidence.map(({ observedAt }) => observedAt),
    );
    const remainingCorrelationWindow =
      latestEvidenceAt + WEBKIT_PAGE_ERROR_DELIVERY_QUIET_MS - performance.now();
    if (remainingCorrelationWindow > 0) await Bun.sleep(remainingCorrelationWindow);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(() => setTimeout(resolve, 0), 0);
        }),
    );
    await settlePendingRequestFailureChecks(problems);
    const nextLatestEvidenceAt = Math.max(
      Number.NEGATIVE_INFINITY,
      ...problems.acceptedRequestTerminals.map(({ observedAt }) => observedAt),
      ...problems.pageErrorEvidence.map(({ observedAt }) => observedAt),
    );
    if (
      nextLatestEvidenceAt <= latestEvidenceAt &&
      performance.now() >= nextLatestEvidenceAt + WEBKIT_PAGE_ERROR_DELIVERY_QUIET_MS
    ) {
      break;
    }
  }
  const allowedMessages = typeof allowed === "function" ? allowed() : allowed;
  const counts = Object.fromEntries(
    [...new Set(problems.pageErrors)].map((message) => [
      message,
      problems.pageErrors.filter((candidate) => candidate === message).length,
    ]),
  );
  const allowedCounts = Object.fromEntries(
    [...new Set(allowedMessages)].map((message) => [
      message,
      allowedMessages.filter((candidate) => candidate === message).length,
    ]),
  );
  expect({
    excess: Object.fromEntries(
      Object.entries(counts).filter(([message, count]) => count > (allowedCounts[message] ?? 0)),
    ),
    missing: required.filter((message) => !problems.pageErrors.includes(message)),
  }).toEqual({ excess: {}, missing: [] });
  problems.pageErrorEvidence.splice(0);
  problems.pageErrors.splice(0);
}

function optionalWebKitReauthenticationReloadError(
  problems: BrowserProblems,
  engine: EngineName,
): string[] {
  if (engine !== "webkit") return [];
  // WebKit can report the deliberately replaced document's canceled root
  // module import after the re-authenticated document has already won. Keep
  // the phase, message, hashed entry asset, and maximum count exact.
  return problems.consoleErrors
    .filter((message) =>
      /^\[slot-revocation-reauthentication\] TypeError: Importing a module script failed\. @ \/assets\/index-[A-Za-z0-9_-]+\.js$/u.test(
        message,
      ),
    )
    .slice(0, 1);
}

// One finite batch plus its reconnect grace establishes a quiet checkpoint for
// callbacks already queued by the replaced document.
const WEBKIT_PAGE_ERROR_DELIVERY_QUIET_MS = 4_000;
// WebKit can retain a deliberately replaced document's native-fetch error
// until well after Playwright has reported the exact request terminal. Keep
// matching bounded to the same lifecycle phase and exact URL, but allow the
// renderer's observed callback lag. A later checkpoint clears the phase
// evidence, so this cannot authorize an error from another lifecycle step.
const WEBKIT_PAGE_ERROR_TERMINAL_MATCH_WINDOW_MS = 30_000;

// Phases that deliberately replace a document whose finite reads WebKit can
// report twice: once as a request terminal and once as a renderer page error.
type WebKitReplacedDocumentPhase =
  | "slot-revocation-reauthentication"
  | "independent-set-after-other-logout-all";

/** The workspace read a WebKit "access control checks" page error names, and its phase. */
function webKitAccessControlError(
  message: string,
): { pathnameAndSearch: string; phase: string } | null {
  const groups =
    /^\[(?<phase>[a-z-]+)\] \/127\.0\.0\.1:\d+(?<pathnameAndSearch>\/v1\/workspaces\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[A-Za-z0-9_./?=&%-]+) due to access control checks\.$/u.exec(
      message,
    )?.groups;
  return groups ? { pathnameAndSearch: groups.pathnameAndSearch!, phase: groups.phase! } : null;
}

function correlatedWebKitAccessControlTerminalIndex(
  pageError: BrowserProblems["pageErrorEvidence"][number],
  acceptedRequestTerminals: BrowserProblems["acceptedRequestTerminals"],
  phase: WebKitReplacedDocumentPhase,
): number | null {
  const error = webKitAccessControlError(pageError.message);
  if (error?.phase !== phase) return null;
  const { pathnameAndSearch } = error;
  const matchingTerminalIndexes = acceptedRequestTerminals
    .flatMap((terminal, index) => {
      const distance = Math.abs(pageError.observedAt - terminal.observedAt);
      return terminal.responsePhase === phase &&
        terminal.pathnameAndSearch === pathnameAndSearch &&
        distance <= WEBKIT_PAGE_ERROR_TERMINAL_MATCH_WINDOW_MS
        ? [{ distance, index }]
        : [];
    })
    .sort((left, right) => left.distance - right.distance || left.index - right.index);
  const nearest = matchingTerminalIndexes[0];
  if (!nearest || matchingTerminalIndexes[1]?.distance === nearest.distance) return null;
  return nearest.index;
}

function optionalWebKitAccessControlPageErrors(
  problems: Pick<BrowserProblems, "acceptedRequestTerminals" | "pageErrorEvidence">,
  engine: EngineName,
  phase: WebKitReplacedDocumentPhase,
): string[] {
  if (engine !== "webkit") return [];
  // WebKit can surface reads from the deliberately replaced document as page
  // errors in addition to their request-cancellation events. Native-first
  // transport teardown can expose more than one of those errors, so require a
  // bijection: every page error must have exactly one same-phase, exact-URL
  // failed-or-finished terminal inside the bounded lifecycle window, and
  // no terminal may authorize a second error. Playwright delivers renderer
  // page errors and request terminals independently, so either can arrive first.
  // Duplicate, late, concurrent, or stale evidence keeps the strict ledger red.
  // The one error without a terminal is the one that can't have any: a read of
  // the replaced document that Playwright never reported as a request.
  const available = problems.acceptedRequestTerminals.map((terminal, originalIndex) => ({
    originalIndex,
    terminal,
  }));
  const candidates: Array<{ terminalIndex: number | null; message: string }> = [];
  for (const pageError of problems.pageErrorEvidence) {
    const availableIndex = correlatedWebKitAccessControlTerminalIndex(
      pageError,
      available.map(({ terminal }) => terminal),
      phase,
    );
    if (availableIndex === null) {
      const error = webKitAccessControlError(pageError.message);
      if (
        pageError.unreportedReadOfReplacedDocument !== true ||
        error?.phase !== phase ||
        available.some(({ terminal }) => terminal.pathnameAndSearch === error.pathnameAndSearch)
      ) {
        return [];
      }
      candidates.push({ terminalIndex: null, message: pageError.message });
      continue;
    }
    const [matched] = available.splice(availableIndex, 1);
    if (!matched) return [];
    candidates.push({ terminalIndex: matched.originalIndex, message: pageError.message });
  }
  const terminalIndexes = candidates.flatMap(({ terminalIndex }) => terminalIndex ?? []);
  for (const terminalIndex of [...terminalIndexes].sort((left, right) => right - left)) {
    problems.acceptedRequestTerminals.splice(terminalIndex, 1);
  }
  return candidates.map(({ message }) => message);
}

function logoutAllActorFenceResponseProblem(
  response: BrowserProblems["actorFenceResponses"][number],
  input: {
    acceptedAt: number;
    actorEpoch: string;
    settledAt: number;
    workspaceId: string;
  },
): string | null {
  const expectedWorkspacePrefix = `/v1/workspaces/${encodeURIComponent(input.workspaceId)}`;
  const isSessionList =
    response.pathname === `${expectedWorkspacePrefix}/sessions` &&
    exactLogoutAllSessionListSearch(response.search);
  const isBoundedLiveStream =
    response.pathname === `${expectedWorkspacePrefix}/live-events/stream` &&
    exactBoundedWorkspaceLiveStreamSearch(response.search);
  const exactShape =
    response.actorEpoch === input.actorEpoch &&
    response.dispatchPhase === "logout-all-response-loss-replay" &&
    response.responsePhase === "logout-all-response-loss-replay" &&
    response.method === "GET" &&
    (isSessionList || isBoundedLiveStream) &&
    response.status === 401;
  const exactTiming =
    Number.isFinite(response.startedAt) &&
    Number.isFinite(response.endedAt) &&
    response.startedAt <= input.settledAt &&
    response.endedAt >= input.acceptedAt &&
    response.endedAt <= input.settledAt;
  return exactShape && exactTiming
    ? null
    : `unexpected logout-all actor fence: ${JSON.stringify({ input, response })}`;
}

function exactBoundedWorkspaceLiveStreamSearch(search: string): boolean {
  const params = new URLSearchParams(search);
  const exactSingleton = (name: string, value: string): boolean => {
    const values = params.getAll(name);
    return values.length === 1 && values[0] === value;
  };
  const exactCursor = (name: string): boolean => {
    const values = params.getAll(name);
    if (values.length !== 1 || !/^(?:0|[1-9][0-9]*)$/u.test(values[0] ?? "")) return false;
    const value = Number(values[0]);
    return Number.isSafeInteger(value) && value >= 0;
  };
  return (
    [...params.keys()].length === 3 &&
    exactSingleton("transport", "http1-bounded") &&
    exactCursor("controlAfter") &&
    exactCursor("interactionAfter")
  );
}

async function expectAndConsumeLogoutAllActorFenceResponses(
  page: Page,
  problems: BrowserProblems,
  input: {
    acceptedAt: number;
    actorEpoch: string;
    settledAt: number;
    workspaceId: string;
  },
): Promise<void> {
  // A sibling tab can dispatch one of the rail's three finite session pages or
  // one bounded event poll immediately before the accepted logout rotates the
  // shared HttpOnly authority. The API must fence that exact old-actor request
  // with 401; a browser may deliver the response instead of a cancellation.
  // Keep the optional race strict by actor, phase, path/query, transport,
  // method, status, and acceptance window, and leave every other 401 in the
  // final ledger.
  await page.waitForTimeout(1_000);
  const validationInput = { ...input, settledAt: performance.now() };
  expect(problems.actorFenceResponses.length).toBeLessThanOrEqual(4);
  expect(
    new Set(problems.actorFenceResponses.map(({ pathname, search }) => `${pathname}${search}`))
      .size,
  ).toBe(problems.actorFenceResponses.length);
  for (const response of problems.actorFenceResponses) {
    expect(logoutAllActorFenceResponseProblem(response, validationInput)).toBeNull();
  }
  const exactConsoleErrors = problems.actorFenceResponses.map(
    ({ pathname }) =>
      `[logout-all-response-loss-replay] Failed to load resource: the server responded with a status of 401 (Unauthorized) @ ${pathname}`,
  );
  await expectAndConsumeConsoleErrors(page, problems, exactConsoleErrors, []);
  problems.actorFenceResponses.splice(0);
}

async function expectAndConsumeActorTransitionResponse(
  page: Page,
  problems: BrowserProblems,
  input: {
    acceptedAt: number;
    actorEpoch: string;
    method: string;
    pathname: string;
    phase: string;
    status: number;
    statusLabel: string;
    allowedConsoleErrors?: readonly string[];
    allowedPageErrors?: readonly string[] | (() => string[]);
    workspaceId?: string;
    timing?: { kind: "direct-race-fence"; settledAt: number };
  },
): Promise<void> {
  // Requests may already be in flight when authority accepts the actor
  // mutation. Consume only exact old-epoch fail-closed responses from the
  // prior workspace, with monotonic acceptance evidence; a new-workspace,
  // wrong-epoch, late, or third response stays red.
  await page.waitForTimeout(1_000);
  for (const response of problems.actorTransitionResponses) {
    const { request, ...responseEvidence } = response;
    expect(responseEvidence).toEqual(
      expect.objectContaining({
        actorEpoch: input.actorEpoch,
        responsePhase: input.phase,
        status: input.status,
      }),
    );
    expect(
      response.method === input.method ||
        (input.timing?.kind === "direct-race-fence" &&
          isActorTransitionRead(response.method, response.pathname)),
    ).toBe(true);
    const dispatchPhaseValid = actorTransitionResponseDispatchPhaseMatches({
      dispatchPhase: response.dispatchPhase,
      expectedPhase: input.phase,
      permitsDirectRacePredecessors: input.timing !== undefined,
      responsePhase: response.responsePhase,
    });
    if (!dispatchPhaseValid) {
      throw new Error(
        `actor transition response did not originate in its exact transition window: ${JSON.stringify({ input, response: responseEvidence })}`,
      );
    }
    const pathnameValid =
      response.pathname === input.pathname ||
      (input.timing?.kind === "direct-race-fence" &&
        ((input.workspaceId !== undefined &&
          response.pathname.startsWith(
            `/v1/workspaces/${encodeURIComponent(input.workspaceId)}/`,
          )) ||
          isPersonActorRead(response.method, new URL(request.url()))));
    if (!pathnameValid) {
      throw new Error(
        `actor transition response did not target its exact old workspace: ${JSON.stringify({ input, response: responseEvidence })}`,
      );
    }
    const responseSpansAcceptance =
      response.startedAt <= input.acceptedAt && response.endedAt >= input.acceptedAt;
    const responseIsBoundedAfterDirectAcceptance =
      input.timing !== undefined &&
      response.startedAt >= input.acceptedAt &&
      response.endedAt >= response.startedAt &&
      response.endedAt <= input.timing.settledAt;
    const timingValid = input.timing
      ? responseSpansAcceptance || responseIsBoundedAfterDirectAcceptance
      : responseSpansAcceptance;
    if (!timingValid) {
      throw new Error(
        `actor transition response did not satisfy its exact timing fence: ${JSON.stringify({ acceptances: actorMutationAcceptances.slice(-12), input, response: responseEvidence })}`,
      );
    }
    const pending = problems.pendingFiniteReads.get(request);
    if (pending) {
      problems.retiredFiniteReads.push(
        `${pending.description} [retired=validated-actor-transition-response]`,
      );
      problems.pendingFiniteReads.delete(request);
    }
  }
  // Each fenced read is one the old actor had in flight; the same resource
  // fenced twice would mean the page kept reading as the old actor.
  const fencedResources = problems.actorTransitionResponses.map(
    ({ method, pathname }) => `${method} ${pathname}`,
  );
  expect(fencedResources).toEqual([...new Set(fencedResources)]);
  const exactConsoleErrors = problems.actorTransitionResponses.map(
    (response) =>
      `[${input.phase}] Failed to load resource: the server responded with a status of ${input.status} (${input.statusLabel}) @ ${response.pathname}`,
  );
  await expectAndConsumeConsoleErrors(
    page,
    problems,
    [...exactConsoleErrors, ...(input.allowedConsoleErrors ?? [])],
    requestedEngine === "firefox" ? [] : exactConsoleErrors,
  );
  if (requestedEngine === "webkit" && input.allowedPageErrors !== undefined) {
    await expectAndConsumePageErrors(
      page,
      problems,
      () =>
        typeof input.allowedPageErrors === "function"
          ? input.allowedPageErrors()
          : [...(input.allowedPageErrors ?? [])],
      [],
    );
  } else {
    consumeAllowedPageErrors(problems, input.allowedPageErrors);
  }
  problems.actorTransitionResponses.splice(0);
}

function isFirefoxNativeAbortPageError(message: string, phase: string): boolean {
  // Firefox reports the native AbortError as a pageerror when the live-events
  // stream is torn down by a raced actor change. Chromium reports the same
  // expected abort as `net::ERR_CONNECTION_RESET` on that stream. Gecko's
  // DOMException message includes a trailing space in some versions.
  return (
    message === `[${phase}] The operation was aborted.` ||
    message === `[${phase}] The operation was aborted. `
  );
}

function consumeAllowedPageErrors(
  problems: Pick<BrowserProblems, "pageErrors" | "pageErrorEvidence">,
  allowed: readonly string[] | (() => string[]) | undefined,
): void {
  if (allowed === undefined) return;
  const allowedMessages = [...(typeof allowed === "function" ? allowed() : allowed)];
  if (allowedMessages.length === 0) return;
  // Identical abort strings are not a set: one allowlisted copy removes one
  // ledger entry from each array independently. A second same-phase abort
  // stays red unless the validated race produced a second expected count.
  const remainingPageErrors = [...allowedMessages];
  problems.pageErrors = problems.pageErrors.filter((message) => {
    const index = remainingPageErrors.indexOf(message);
    if (index === -1) return true;
    remainingPageErrors.splice(index, 1);
    return false;
  });
  const remainingEvidence = [...allowedMessages];
  problems.pageErrorEvidence = problems.pageErrorEvidence.filter((evidence) => {
    const index = remainingEvidence.indexOf(evidence.message);
    if (index === -1) return true;
    remainingEvidence.splice(index, 1);
    return false;
  });
}

function firefoxLiveEventsAbortPageErrorsForValidatedRace(
  problems: Pick<
    BrowserProblems,
    "acceptedRequestTerminals" | "actorTransitionResponses" | "pageErrorEvidence"
  >,
  input: {
    acceptedAt: number;
    pathname: string;
    phase: string;
    settledAt: number;
  },
): string[] {
  // Firefox's pageerror is the generic AbortError text with no URL. Correlate
  // by the validated old-workspace live-events stream race (exact pathname 409
  // or, if that 409 never landed, one same-phase request terminal) and consume
  // only that many matching pageerrors inside the acceptance window.
  const matchingResponses = problems.actorTransitionResponses.filter(
    (response) => response.pathname === input.pathname,
  );
  const matchingTerminals = problems.acceptedRequestTerminals.filter(
    (terminal) =>
      terminal.responsePhase === input.phase &&
      (terminal.pathnameAndSearch === input.pathname ||
        terminal.pathnameAndSearch.startsWith(`${input.pathname}?`)),
  );
  const expectedCount =
    matchingResponses.length > 0 ? matchingResponses.length : matchingTerminals.length > 0 ? 1 : 0;
  if (expectedCount === 0) return [];
  const windowStart = Math.min(
    ...[
      input.acceptedAt,
      ...matchingResponses.map((response) => response.startedAt),
      ...matchingTerminals.map((terminal) => terminal.observedAt),
    ].filter((value) => Number.isFinite(value)),
  );
  const windowEnd = input.settledAt + 1_000;
  return problems.pageErrorEvidence
    .filter(
      (evidence) =>
        isFirefoxNativeAbortPageError(evidence.message, input.phase) &&
        evidence.observedAt >= windowStart &&
        evidence.observedAt <= windowEnd,
    )
    .slice(0, expectedCount)
    .map((evidence) => evidence.message);
}

function minimumCostTerminalAssignment(
  costs: readonly ReadonlyMap<number, number>[],
  terminalCount: number,
  excluded?: { errorIndex: number; terminalIndex: number },
): { cost: number; terminalIndexes: number[] } | null {
  if (costs.length > terminalCount) return null;
  // Rectangular Hungarian assignment. Missing edges have infinite cost;
  // an unreachable augmenting path means the full ledger cannot correlate.
  const rowPotential = Array.from({ length: costs.length + 1 }, () => 0);
  const columnPotential = Array.from({ length: terminalCount + 1 }, () => 0);
  const rowByColumn = Array.from({ length: terminalCount + 1 }, () => 0);
  const previousColumn = Array.from({ length: terminalCount + 1 }, () => 0);
  for (let row = 1; row <= costs.length; row += 1) {
    rowByColumn[0] = row;
    let column = 0;
    const distances = Array.from({ length: terminalCount + 1 }, () => Number.POSITIVE_INFINITY);
    const visited = Array.from({ length: terminalCount + 1 }, () => false);
    do {
      visited[column] = true;
      const currentRow = rowByColumn[column] ?? 0;
      let delta = Number.POSITIVE_INFINITY;
      let nextColumn = 0;
      for (let candidateColumn = 1; candidateColumn <= terminalCount; candidateColumn += 1) {
        if (visited[candidateColumn]) continue;
        const forbidden =
          excluded?.errorIndex === currentRow - 1 && excluded.terminalIndex === candidateColumn - 1;
        const edgeCost = forbidden
          ? Number.POSITIVE_INFINITY
          : (costs[currentRow - 1]?.get(candidateColumn - 1) ?? Number.POSITIVE_INFINITY);
        const distance =
          edgeCost - (rowPotential[currentRow] ?? 0) - (columnPotential[candidateColumn] ?? 0);
        if (distance < (distances[candidateColumn] ?? Number.POSITIVE_INFINITY)) {
          distances[candidateColumn] = distance;
          previousColumn[candidateColumn] = column;
        }
        if ((distances[candidateColumn] ?? Number.POSITIVE_INFINITY) < delta) {
          delta = distances[candidateColumn] ?? Number.POSITIVE_INFINITY;
          nextColumn = candidateColumn;
        }
      }
      if (!Number.isFinite(delta)) return null;
      for (let candidateColumn = 0; candidateColumn <= terminalCount; candidateColumn += 1) {
        if (visited[candidateColumn]) {
          const assignedRow = rowByColumn[candidateColumn] ?? 0;
          rowPotential[assignedRow] = (rowPotential[assignedRow] ?? 0) + delta;
          columnPotential[candidateColumn] = (columnPotential[candidateColumn] ?? 0) - delta;
        } else {
          distances[candidateColumn] =
            (distances[candidateColumn] ?? Number.POSITIVE_INFINITY) - delta;
        }
      }
      column = nextColumn;
    } while (rowByColumn[column] !== 0);
    do {
      const predecessor = previousColumn[column] ?? 0;
      rowByColumn[column] = rowByColumn[predecessor] ?? 0;
      column = predecessor;
    } while (column !== 0);
  }
  const terminalIndexes = Array.from({ length: costs.length }, () => -1);
  for (let column = 1; column <= terminalCount; column += 1) {
    const row = rowByColumn[column] ?? 0;
    if (row > 0) terminalIndexes[row - 1] = column - 1;
  }
  let cost = 0;
  for (const [errorIndex, terminalIndex] of terminalIndexes.entries()) {
    const distance = costs[errorIndex]?.get(terminalIndex);
    if (distance === undefined || !Number.isFinite(distance)) return null;
    cost += distance;
  }
  return { cost, terminalIndexes };
}

// The SDK live stream never reopens sooner than its minimum jittered reconnect
// delay (500 ms base, 20% jitter). Two outgoing-document refusals closer than
// that cannot both be the single stream's sequential reconnect attempts.
const WEBKIT_OUTGOING_DOCUMENT_RECONNECT_MIN_SPACING_MS = 400;

function webKitLiveEventsPageErrorsForValidatedRace(
  problems: Pick<BrowserProblems, "acceptedRequestTerminals" | "pageErrorEvidence"> &
    Partial<Pick<BrowserProblems, "crossTabReloadStartedAt" | "mainFrameCommits">>,
  engine: EngineName,
  input: { acceptedAt: number; origin: string; pathname: string; settledAt: number },
): string[] {
  if (
    engine !== "webkit" ||
    !Number.isFinite(input.acceptedAt) ||
    !Number.isFinite(input.settledAt) ||
    input.settledAt < input.acceptedAt
  ) {
    return [];
  }
  // The explicit reload starts a navigation, and WebKit cancels the outgoing
  // alpha document's in-flight loads at that point but keeps the document
  // running until the replacement commits. The SDK live stream treats that
  // cancellation (or its ordinary finite-batch close) as a reason to reopen
  // after its backoff. When the reopen lands before the commit, WebKit refuses
  // the load locally: the request never reaches the network, Playwright emits
  // no request or terminal for it, and the console reports it as an
  // access-control error, which Playwright surfaces as a pageerror. Accept only
  // that exact shape: the old workspace's exact bounded live-events URL,
  // observed after this page's reload started and no later than this page's
  // first subsequent top-level commit, which itself precedes settlement, with
  // sequential-reconnect spacing. Such errors consume no request terminal.
  const reloadStartedAt = problems.crossTabReloadStartedAt;
  const outgoingDocumentCommitAt =
    reloadStartedAt === undefined
      ? undefined
      : problems.mainFrameCommits?.find((commitAt) => commitAt >= reloadStartedAt);
  const outgoingDocumentWindow =
    reloadStartedAt !== undefined &&
    outgoingDocumentCommitAt !== undefined &&
    Number.isFinite(reloadStartedAt) &&
    Number.isFinite(outgoingDocumentCommitAt) &&
    reloadStartedAt >= input.acceptedAt &&
    outgoingDocumentCommitAt <= input.settledAt
      ? { startedAt: reloadStartedAt, committedAt: outgoingDocumentCommitAt }
      : null;
  const outgoingDocumentRefusals: string[] = [];
  let previousOutgoingDocumentRefusalAt = Number.NEGATIVE_INFINITY;
  // WebKit may additionally report an accepted old-document cancellation as
  // an access-control pageerror. Never infer cancellation from that text: the direct-race
  // gate has already validated the actor transition, and every remaining
  // callback must consume a distinct, exact-URL failed terminal accepted by
  // the strict request-failure ledger within that race's acceptance/settlement
  // window.
  const candidates: Array<{
    pageError: BrowserProblems["pageErrorEvidence"][number];
    matches: Array<{ distance: number; index: number }>;
  }> = [];
  for (const pageError of problems.pageErrorEvidence) {
    const match =
      /^\[cross-tab-select-race\] \/(?<authority>127\.0\.0\.1:\d+)(?<pathnameAndSearch>\/v1\/auth\/session-set|\/v1\/workspaces\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/live-events\/stream\?controlAfter=\d+&interactionAfter=\d+&transport=http1-bounded) due to access control checks\.$/u.exec(
        pageError.message,
      );
    const pathnameAndSearch = match?.groups?.pathnameAndSearch;
    const url =
      pathnameAndSearch === undefined ? undefined : new URL(pathnameAndSearch, input.origin);
    // The neutral projection can be cancelled by this same reload. Unlike an
    // outgoing live-stream reconnect, it must consume a failed terminal that
    // already passed requestFailureProblem's authority/acceptance/reload fence.
    const neutralSessionSet = pathnameAndSearch === "/v1/auth/session-set";
    if (
      url === undefined ||
      `http://${match?.groups?.authority}` !== input.origin ||
      (!neutralSessionSet &&
        (url.pathname !== input.pathname || !exactBoundedWorkspaceLiveStreamSearch(url.search))) ||
      !Number.isFinite(pageError.observedAt) ||
      pageError.observedAt < input.acceptedAt
    ) {
      return [];
    }
    if (
      !neutralSessionSet &&
      outgoingDocumentWindow !== null &&
      pageError.observedAt >= outgoingDocumentWindow.startedAt &&
      pageError.observedAt <= outgoingDocumentWindow.committedAt
    ) {
      if (
        pageError.observedAt - previousOutgoingDocumentRefusalAt <
        WEBKIT_OUTGOING_DOCUMENT_RECONNECT_MIN_SPACING_MS
      ) {
        return [];
      }
      previousOutgoingDocumentRefusalAt = pageError.observedAt;
      outgoingDocumentRefusals.push(pageError.message);
      continue;
    }
    const matches = problems.acceptedRequestTerminals
      .flatMap((terminal, index) => {
        const distance = Math.abs(pageError.observedAt - terminal.observedAt);
        return terminal.terminal === "failed" &&
          terminal.origin === input.origin &&
          terminal.responsePhase === "cross-tab-select-race" &&
          terminal.pathnameAndSearch === pathnameAndSearch &&
          terminal.observedAt >= input.acceptedAt &&
          terminal.observedAt <= input.settledAt + 1_000 &&
          distance <= WEBKIT_PAGE_ERROR_TERMINAL_MATCH_WINDOW_MS
          ? [{ distance, index }]
          : [];
      })
      .sort((left, right) => left.distance - right.distance || left.index - right.index);
    const nearest = matches[0];
    if (!nearest || matches[1]?.distance === nearest.distance) return [];
    // Do not use an ambiguous fallback edge if an augmenting path later
    // needs to move the nearest match. Equal-distance evidence stays red.
    candidates.push({
      pageError,
      matches: matches.filter(
        (candidateMatch, index) =>
          matches[index - 1]?.distance !== candidateMatch.distance &&
          matches[index + 1]?.distance !== candidateMatch.distance,
      ),
    });
  }
  // Require a uniquely minimum-lag complete assignment, not a nearest-first
  // traversal that can steal a later callback's only eligible terminal.
  // Every different assignment excludes at least one selected edge, so
  // re-solving without each such edge detects all equal-cost alternatives.
  const costs = candidates.map(
    ({ matches }) => new Map(matches.map(({ index, distance }) => [index, distance])),
  );
  const best = minimumCostTerminalAssignment(costs, problems.acceptedRequestTerminals.length);
  if (best === null) return [];
  for (const [errorIndex, terminalIndex] of best.terminalIndexes.entries()) {
    const alternative = minimumCostTerminalAssignment(
      costs,
      problems.acceptedRequestTerminals.length,
      { errorIndex, terminalIndex },
    );
    // One nanosecond absorbs summation roundoff conservatively: nearly tied
    // evidence remains red, rather than manufacturing a unique correlation.
    if (alternative !== null && alternative.cost <= best.cost + 0.000_001) return [];
  }
  for (const index of [...best.terminalIndexes].sort((a, b) => b - a)) {
    problems.acceptedRequestTerminals.splice(index, 1);
  }
  return [...outgoingDocumentRefusals, ...candidates.map(({ pageError }) => pageError.message)];
}

async function expectNoAxeViolations(page: Page, include?: string): Promise<void> {
  const analyzer = new AxeBuilder({ page }).withTags([
    "wcag2a",
    "wcag2aa",
    "wcag21a",
    "wcag21aa",
    "wcag22aa",
  ]);
  if (include) analyzer.include(include);
  const report = await analyzer.analyze();
  expect(
    report.violations.map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      nodes: violation.nodes.map((node) => ({
        target: node.target,
        summary: node.failureSummary,
        checks: node.any.map(({ data, message }) => ({ data, message })),
      })),
    })),
  ).toEqual([]);
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const evidence = await page.evaluate(() => {
    const elements = [
      document.documentElement,
      document.body,
      ...document.querySelectorAll<HTMLElement>("body *"),
    ];
    const metrics = elements.map((element) => {
      const bounds = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        className: element.className.toString().slice(0, 160),
        left: Math.round(bounds.left),
        outerHtml: element.outerHTML.replace(/\s+/gu, " ").slice(0, 240),
        overflowX: style.overflowX,
        position: style.position,
        right: Math.round(bounds.right),
        role: element.getAttribute("role"),
        tag: element.tagName.toLowerCase(),
        visuallyHidden: style.clip !== "auto" || style.clipPath !== "none",
        width: Math.round(bounds.width),
      };
    });
    return {
      body: {
        clientWidth: document.body.clientWidth,
        scrollWidth: document.body.scrollWidth,
      },
      document: {
        clientWidth: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
      },
      viewportWidth: innerWidth,
      offenders: metrics
        .filter(
          ({ left, right, visuallyHidden, width }) =>
            !visuallyHidden && width > 0 && (left < -1 || right > innerWidth + 1),
        )
        .map(({ visuallyHidden: _visuallyHidden, ...metric }) => metric)
        .slice(0, 20),
    };
  });
  if (
    evidence.viewportWidth !== page.viewportSize()?.width ||
    evidence.document.scrollWidth > evidence.document.clientWidth ||
    evidence.body.scrollWidth > evidence.body.clientWidth
  ) {
    throw new Error(`horizontal document overflow: ${JSON.stringify(evidence, null, 2)}`);
  }
  expect({
    offenders: evidence.offenders,
  }).toEqual({
    offenders: [],
  });
}

async function signIn(page: Page, account: AccountFixture): Promise<void> {
  await page.goto(publicOrigin, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Sign in to Opengeni" }).waitFor();
  await page.evaluate(() => {
    const debugWindow = window as Window & {
      __accountAcceptanceMessages?: Array<{
        keys: string[];
        origin: string;
        type: string;
      }>;
    };
    debugWindow.__accountAcceptanceMessages = [];
    window.addEventListener("message", (event: MessageEvent<unknown>) => {
      const data = event.data;
      debugWindow.__accountAcceptanceMessages?.push({
        keys:
          data && typeof data === "object" && !Array.isArray(data) ? Object.keys(data).sort() : [],
        origin: event.origin,
        type:
          data && typeof data === "object" && !Array.isArray(data) && "type" in data
            ? String(data.type)
            : typeof data,
      });
    });
  });
  await sessionSet(page);
  const authorityCookie = (await page.context().cookies(publicOrigin)).find(
    ({ name }) => name === "opengeni.session_set",
  );
  expect(authorityCookie?.value).toHaveLength(43);
  let beginCookieSummary = "not-observed";
  await page.route("**/v1/auth/session-set/transactions", async (route) => {
    const headers = await route.request().allHeaders();
    beginCookieSummary = (headers.cookie ?? "")
      .split(";")
      .map((cookie) => {
        const [name, value = ""] = cookie.trim().split("=", 2);
        return `${name}:${value.length}`;
      })
      .join(",");
    await route.continue();
  });
  const [popup] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Continue with email" }).click(),
  ]);
  try {
    await completePopup(popup, account);
  } catch (error) {
    await page.waitForTimeout(300);
    throw new Error(
      `initial account popup closed before authentication: requestCookies=${beginCookieSummary} edgeCookies=${edgeCookieSummary} main=${JSON.stringify((await page.locator("body").innerText()).slice(0, 2_000))}`,
      { cause: error },
    );
  }
  if (!account.workspaceId) {
    try {
      const continueAsAccount = page.getByRole("button", {
        name: new RegExp(`^Continue as ${RegExp.escape(account.displayName)}$`),
      });
      await continueAsAccount.waitFor({ timeout: 30_000 });
      const unselected = await sessionSet(page);
      expect(unselected.selectedSlotId).toBeNull();
      expect(unselected.slots).toEqual([
        expect.objectContaining({
          displayName: account.displayName,
          state: "active",
        }),
      ]);
      await continueAsAccount.click();
      await page.getByRole("heading", { name: USE_CASE_HEADING }).waitFor({
        timeout: 30_000,
      });
    } catch (error) {
      const projection = await sessionSet(page);
      const messages = await page.evaluate(() => {
        const debugWindow = window as Window & {
          __accountAcceptanceMessages?: Array<{
            keys: string[];
            origin: string;
            type: string;
          }>;
        };
        return debugWindow.__accountAcceptanceMessages ?? [];
      });
      throw new Error(
        `account settled without reaching organization onboarding: url=${page.url()} projection=${JSON.stringify({ actorEpoch: projection.actorEpoch, generation: projection.generation, selected: projection.selectedSlotId !== null, slots: projection.slots.map(({ displayName, state }) => ({ displayName, state })) })} messages=${JSON.stringify(messages)} body=${JSON.stringify((await page.locator("body").innerText()).slice(0, 2_000))}`,
        { cause: error },
      );
    }
    await page.getByRole("button", { name: /^For engineering/ }).click();
    await page.getByRole("heading", { name: FIRST_AGENT_HEADING }).waitFor();
    await page.getByRole("button", { name: "Skip", exact: true }).click();
    await page.getByRole("heading", { name: MODEL_ACCESS_HEADING }).waitFor();
    expect(await page.getByLabel("Organization name").count()).toBe(0);
    await page
      .getByText(`Your organization is called ${account.organizationName}.`, {
        exact: false,
      })
      .waitFor();
    await page.getByRole("button", { name: MODEL_ACCESS_CONTINUE }).click();
    await page.waitForURL(
      /\/workspaces\/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:\/|$)/iu,
      { timeout: 30_000 },
    );
    const selected = await sessionSet(page);
    expect(selected.selectedSlotId).not.toBeNull();
    const accountClient = sdk(await browserCookieHeader(page.context()), selected.actorEpoch);
    const memberships = await accountClient.listOrganizationMemberships();
    expect(memberships.memberships).toHaveLength(1);
    const membership = memberships.memberships[0]!;
    account.organizationId = membership.organizationId;
    account.workspaceId = membership.personalWorkspaceId;
    const session = await accountClient.createSession(account.workspaceId, {
      initialMessage: `${account.displayName} account acceptance`,
      idempotencyKey: crypto.randomUUID(),
      sandboxBackend: "none",
    });
    account.sessionId = session.id;
    await owned.admin`
      insert into session_goals (account_id, workspace_id, session_id, text)
      select account_id, workspace_id, id, ${`${account.displayName} account acceptance`}
      from sessions
      where id = ${session.id}`;
  }
  try {
    await page.waitForURL(new RegExp(`/workspaces/${account.workspaceId}(?:/|$)`), {
      timeout: 30_000,
    });
  } catch (error) {
    const cookies = await page.context().cookies(publicOrigin);
    throw new Error(
      `sign in did not reach the account workspace: url=${page.url()} cookies=${JSON.stringify(cookies.map(({ name, path, secure }) => ({ name, path, secure })))} body=${JSON.stringify((await page.locator("body").innerText()).slice(0, 2_000))}`,
      { cause: error },
    );
  }
  await accountMenuTrigger(page, account.displayName).waitFor();
}

function accountMenuTrigger(page: Page, displayName: string) {
  return page.getByRole("button", {
    name: new RegExp(`^Account menu\\. ${RegExp.escape(displayName)} is active\\.$`),
  });
}

function accountMenuSurface(page: Page): Locator {
  return page
    .locator('[data-slot="dropdown-menu-content"][data-state="open"]')
    .filter({ hasText: "Browser accounts" })
    .last();
}

async function openAccountMenu(
  page: Page,
  displayName: string,
  prepareTrigger?: () => Promise<void>,
): Promise<Locator> {
  const trigger = accountMenuTrigger(page, displayName);
  const menu = accountMenuSurface(page);
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await menu.isVisible()) {
      try {
        await waitForStableAccountMenu(page, menu);
        return menu;
      } catch (error) {
        lastError = error;
        await page.keyboard.press("Escape").catch(() => undefined);
        await page.waitForTimeout(100);
      }
    }
    try {
      await prepareTrigger?.();
      await trigger.waitFor({ state: "visible", timeout: 3_000 });
      if ((await trigger.getAttribute("aria-expanded", { timeout: 1_000 })) === "true") {
        await page.keyboard.press("Escape");
      }
      await trigger.click({ timeout: 3_000 });
    } catch (error) {
      // Responsive navigation can finish a route transition after its account
      // trigger first becomes visible, remounting or closing the drawer between
      // two locator operations. Retry that bounded UI transition instead of
      // spending Playwright's full default timeout on the vanished element.
      lastError = error;
      await page.keyboard.press("Escape").catch(() => undefined);
      await page.waitForTimeout(100);
      continue;
    }
    try {
      await menu.waitFor({ timeout: 3_000 });
      await waitForStableAccountMenu(page, menu);
      return menu;
    } catch (error) {
      lastError = error;
      await page.keyboard.press("Escape").catch(() => undefined);
      await page.waitForTimeout(100);
    }
  }
  const projection = await sessionSet(page);
  const expanded = await trigger
    .getAttribute("aria-expanded", { timeout: 1_000 })
    .catch(() => null);
  throw new Error(
    `account menu did not open after three pointer gestures: url=${page.url()} expanded=${expanded} projection=${JSON.stringify({ actorEpoch: projection.actorEpoch, generation: projection.generation, selected: projection.selectedSlotId !== null, slots: projection.slots.map(({ displayName: slotDisplayName, state }) => ({ displayName: slotDisplayName, state })) })} body=${JSON.stringify((await page.locator("body").innerText()).slice(0, 2_000))}`,
    { cause: lastError },
  );
}

async function waitForStableAccountMenu(page: Page, menu: Locator): Promise<void> {
  const firstItem = menu.getByRole("menuitem").first();
  for (let sample = 0; sample < 3; sample += 1) {
    await firstItem.waitFor({ timeout: 1_000 });
    await page.waitForTimeout(100);
  }
  if (!(await menu.isVisible()) || !(await firstItem.isVisible())) {
    throw new Error("account menu did not remain ready for evidence");
  }
}

async function openResponsiveAccountMenu(
  page: Page,
  displayName: string,
  width: number,
): Promise<Locator> {
  const prepareTrigger =
    width < 1_024
      ? async () => {
          const trigger = accountMenuTrigger(page, displayName);
          if (await trigger.isVisible()) return;
          const workspaceTab = page.getByRole("tab", { name: "Workspace" });
          if (!(await workspaceTab.isVisible())) {
            await page.getByRole("button", { name: "Open navigation" }).click({ timeout: 3_000 });
          }
          await workspaceTab.click({ timeout: 3_000 });
          await trigger.waitFor({ state: "visible", timeout: 3_000 });
        }
      : undefined;
  const opened = await openAccountMenu(page, displayName, prepareTrigger);
  return opened;
}

async function closeResponsiveAccountMenu(
  page: Page,
  problems: BrowserProblems,
  width: number,
): Promise<void> {
  // The open menu reads the person's usage, and closing it cancels that read
  // on purpose. Let it finish first, so any aborted request is a real problem.
  await waitForFiniteReadQuiescence(problems);
  await page.keyboard.press("Escape");
  if (width < 1_024) {
    await page.getByRole("button", { name: "Close navigation" }).click();
  }
}

async function expectActiveAccountAnnouncement(page: Page, account: AccountFixture): Promise<void> {
  const liveRegions = page.locator('span[aria-live="polite"][aria-atomic="true"]');
  try {
    await liveRegions
      .filter({
        hasText: `Active account: ${account.displayName}, ${account.email}`,
      })
      .waitFor();
  } catch (error) {
    // The announcement is driven by the account provider's `ready` phase, while
    // the trigger label can fall back to the host auth session. Record which
    // account surface is actually rendered so a timeout distinguishes a
    // provider stuck in loading/error from a stale or missing selection.
    const evidence = await page
      .evaluate(() => ({
        url: location.pathname,
        liveRegions: [
          ...document.querySelectorAll('span[aria-live="polite"][aria-atomic="true"]'),
        ].map((element) => element.textContent ?? ""),
        accountTriggers: [...document.querySelectorAll('button[aria-label^="Account menu"]')].map(
          (element) => ({
            label: element.getAttribute("aria-label"),
            // The trigger renders a spinner while the provider is loading or committing.
            busy: element.querySelector(".animate-spin") !== null,
          }),
        ),
        headings: [...document.querySelectorAll("h1, h2, [role=alert]")]
          .map((element) => element.textContent?.trim() ?? "")
          .filter(Boolean)
          .slice(0, 8),
      }))
      .catch((evidenceError: unknown) => ({ unavailable: String(evidenceError) }));
    throw new Error(
      `active account announcement for ${account.displayName} did not appear: ${JSON.stringify(evidence)}`,
      { cause: error },
    );
  }
}

async function expectAccountMenuEvidenceVisible(page: Page, displayName: string): Promise<void> {
  const menu = accountMenuSurface(page);
  const bounds = await menu.boundingBox();
  const viewport = page.viewportSize();
  const expanded = await accountMenuTrigger(page, displayName).getAttribute("aria-expanded");
  const evidence = {
    bounds,
    boundsInsideViewport:
      bounds !== null &&
      viewport !== null &&
      bounds.x >= -1 &&
      bounds.y >= -1 &&
      bounds.x + bounds.width <= viewport.width + 1 &&
      bounds.y + bounds.height <= viewport.height + 1,
    expanded,
    visible: await menu.isVisible(),
    viewport,
  };
  expect(evidence).toEqual({
    bounds: evidence.bounds,
    boundsInsideViewport: true,
    expanded: "true",
    visible: true,
    viewport: evidence.viewport,
  });
}

async function addOrReauth(
  page: Page,
  selected: AccountFixture,
  target: AccountFixture,
  kind: "add" | "reauth",
): Promise<void> {
  const menu = await openAccountMenu(page, selected.displayName);
  if (kind === "add") {
    const [popup] = await Promise.all([
      page.waitForEvent("popup"),
      menu.getByRole("menuitem", { name: "Add another account" }).click(),
    ]);
    await completePopup(popup, target, { replayLostResponse: true });
  } else {
    const slot = menu.getByRole("menuitem", {
      name: new RegExp(target.displayName),
    });
    await slot.hover();
    const [popup] = await Promise.all([
      page.waitForEvent("popup"),
      page.getByRole("menuitem", { name: "Re-authenticate" }).click(),
    ]);
    await completePopup(popup, target);
  }
  await accountMenuTrigger(page, selected.displayName).waitFor();
}

async function completePopup(
  popup: Page,
  account: AccountFixture,
  options: { replayLostResponse?: boolean } = {},
): Promise<void> {
  await popup.getByRole("heading", { name: "Authenticate this account" }).waitFor();
  await popup.getByLabel("Email").fill(account.email);
  await popup.getByLabel("Password").fill(PASSWORD);
  if (options.replayLostResponse) {
    completionResponseLoss = {
      acceptedAt: null,
      attempts: 0,
      dropped: false,
      exactBodies: [],
      firstBody: null,
      path: "/v1/auth/session-set/transactions/email-password",
      statuses: [],
    };
    await popup.getByRole("button", { name: "Continue" }).click();
    await popup.getByRole("alert").waitFor();
    expect(completionResponseLoss.dropped).toBe(true);
    await popup.getByLabel("Password").fill(PASSWORD);
  }
  try {
    await Promise.all([
      popup.waitForEvent("close"),
      popup.getByRole("button", { name: "Continue" }).click(),
    ]);
    if (options.replayLostResponse) {
      const responseLossEvidence = completionResponseLoss
        ? {
            attempts: completionResponseLoss.attempts,
            bodyCaptured: completionResponseLoss.firstBody !== null,
            dropped: completionResponseLoss.dropped,
            exactBodies: completionResponseLoss.exactBodies,
            statuses: completionResponseLoss.statuses,
          }
        : null;
      expect(responseLossEvidence).toEqual({
        attempts: 2,
        bodyCaptured: true,
        dropped: true,
        exactBodies: [true, true],
        statuses: [200, 200],
      });
    }
  } catch (error) {
    const opener = await popup.opener();
    const projection = opener && !opener.isClosed() ? await sessionSet(opener) : null;
    throw new Error(
      `account popup did not complete: url=${popup.url()} responseLoss=${JSON.stringify(completionResponseLoss ? { attempts: completionResponseLoss.attempts, dropped: completionResponseLoss.dropped, exactBodies: completionResponseLoss.exactBodies, statuses: completionResponseLoss.statuses } : null)} projection=${JSON.stringify(projection ? { actorEpoch: projection.actorEpoch, generation: projection.generation, selected: projection.selectedSlotId !== null, slots: projection.slots.map(({ displayName, state }) => ({ displayName, state })) } : null)} body=${JSON.stringify((await popup.locator("body").innerText()).slice(0, 2_000))}`,
      { cause: error },
    );
  } finally {
    completionResponseLoss = null;
  }
}

async function selectAccount(
  page: Page,
  current: AccountFixture,
  target: AccountFixture,
): Promise<void> {
  const targetWorkspace = new RegExp(`/workspaces/${target.workspaceId}(?:/|$)`);
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const targetTriggerVisible = await accountMenuTrigger(page, target.displayName)
      .isVisible()
      .catch(() => false);
    if (targetTriggerVisible && targetWorkspace.test(page.url())) return;
    if (targetTriggerVisible) {
      try {
        await page.waitForURL(targetWorkspace, { timeout: 12_000 });
        return;
      } catch (error) {
        lastError = error;
        await page.keyboard.press("Escape").catch(() => undefined);
        await page.waitForTimeout(150);
        continue;
      }
    }
    let clicked = false;
    try {
      const menu = await openAccountMenu(page, current.displayName);
      const slot = menu.getByRole("menuitem", {
        name: new RegExp(target.displayName),
      });
      await slot.hover({ timeout: 5_000 });
      // Current-slot "Use this account" is disabled. Clicking `.last()` can
      // hit that inert item when WebKit keeps a previous submenu mounted.
      await page
        .getByRole("menuitem", { name: "Use this account", disabled: false })
        .click({ timeout: 5_000 });
      clicked = true;
    } catch (error) {
      lastError = error;
      await page.keyboard.press("Escape").catch(() => undefined);
      await page.waitForTimeout(100);
    }
    if (!clicked) continue;
    try {
      await Promise.all([
        accountMenuTrigger(page, target.displayName).waitFor({ timeout: 12_000 }),
        page.waitForURL(targetWorkspace, { timeout: 12_000 }),
      ]);
      return;
    } catch (error) {
      lastError = error;
      await page.keyboard.press("Escape").catch(() => undefined);
      await page.waitForTimeout(150);
    }
  }
  const projection = await sessionSet(page);
  throw new Error(
    `account selection did not reach ${target.displayName}: url=${page.url()} projection=${JSON.stringify({ actorEpoch: projection.actorEpoch, generation: projection.generation, selected: projection.slots.find((slot) => slot.id === projection.selectedSlotId)?.displayName ?? null, slots: projection.slots.map(({ displayName, state }) => ({ displayName, state })) })} body=${JSON.stringify((await page.locator("body").innerText()).slice(0, 2_000))}`,
    { cause: lastError },
  );
}

async function sessionSet(page: Page): Promise<ManagedAuthSessionSetProjection> {
  const acceptanceProbeId = crypto.randomUUID();
  const startedAt = performance.now();
  const projection = await page.evaluate(
    async ({ acceptanceProbeId: probeId, contractHeader, contractRevision }) => {
      const response = await fetch(
        `/v1/auth/session-set?acceptance_probe=${encodeURIComponent(probeId)}`,
        {
          credentials: "include",
          headers: { [contractHeader]: contractRevision },
        },
      );
      if (!response.ok) throw new Error(`session set read failed: ${response.status}`);
      return (await response.json()) as ManagedAuthSessionSetProjection;
    },
    {
      acceptanceProbeId,
      contractHeader: MANAGED_AUTH_SESSION_SET_API_CONTRACT_HEADER,
      contractRevision: MANAGED_AUTH_SESSION_SET_API_CONTRACT_REVISION,
    },
  );
  const completedAt = performance.now();
  const problems = observedBrowserProblems.get(page);
  if (problems) {
    const completedDirectProbes = [...problems.pendingFiniteReads.entries()].filter(
      ([, pending]) =>
        pending.actorEpoch === null &&
        pending.method === "GET" &&
        pending.pathname === "/v1/auth/session-set" &&
        new URL(pending.url).searchParams.get("acceptance_probe") === acceptanceProbeId &&
        pending.startedAt >= startedAt &&
        pending.startedAt <= completedAt,
    );
    if (completedDirectProbes.length > 1) {
      throw new Error("session-set acceptance probe overlapped another unowned session-set read");
    }
    for (const [request, pending] of completedDirectProbes) {
      problems.retiredFiniteReads.push(`${pending.description} [retired=awaited-json-probe]`);
      problems.pendingFiniteReads.delete(request);
    }
  }
  return projection;
}

async function raceSelect(page: Page, projection: ManagedAuthSessionSetProjection, slotId: string) {
  const result = await page.evaluate(
    async ({
      projection: acceptedProjection,
      slotId: selectedSlotId,
      operationId,
      contractHeader,
      contractRevision,
    }) => {
      const response = await fetch("/v1/auth/session-set/select", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          [contractHeader]: contractRevision,
          "x-opengeni-session-csrf": acceptedProjection.csrfToken,
          "x-opengeni-actor-epoch": acceptedProjection.actorEpoch,
        },
        body: JSON.stringify({
          operationId,
          expectedGeneration: acceptedProjection.generation,
          slotId: selectedSlotId,
        }),
      });
      const payload = await response.json().catch(() => null);
      const managedAuthCode = payload?.error?.details?.managedAuthCode;
      return {
        status: response.status,
        managedAuthCode:
          typeof managedAuthCode === "string" && /^[a-z_]{1,80}$/u.test(managedAuthCode)
            ? managedAuthCode
            : null,
        expectedGeneration: acceptedProjection.generation,
        expectedActorEpoch: acceptedProjection.actorEpoch,
        responseActorEpoch: response.headers.get("x-opengeni-actor-epoch"),
      };
    },
    {
      projection,
      slotId,
      operationId: crypto.randomUUID(),
      contractHeader: MANAGED_AUTH_SESSION_SET_API_CONTRACT_HEADER,
      contractRevision: MANAGED_AUTH_SESSION_SET_API_CONTRACT_REVISION,
    },
  );
  return sanitizeRaceResult(result);
}

// Observe admission overlap without introducing a wait or changing race semantics.
// Keep only allowlisted metadata; never retain headers, bodies, or query strings.
const pendingAccountApiRequests = new Map<
  Request,
  { method: string; pathname: string; actorEpoch: string | null; authorityHash: string | null }
>();
const edgeRequestLog: Array<{
  method: string;
  pathname: string;
  actorEpoch: string | null;
  startedAt: number;
  endedAt: number | null;
  status: number | null;
}> = [];
const selectAdmissionDiagnostics: Array<{
  authorityHash: string | null;
  pending: Array<{
    method: string;
    pathname: string;
    actorEpoch: string | null;
    authorityHash: string | null;
  }>;
}> = [];

type SelectionRaceSearchScope = {
  authorityHash: string;
  actorEpoch: string;
  pathname: string;
};
type SelectionRaceSearchBoundary = SelectionRaceSearchScope & {
  released: Promise<void>;
  release: () => void;
  deferred: Set<Promise<void>>;
};
let selectionRaceSearchBoundary: SelectionRaceSearchBoundary | null = null;

function isSelectionRaceSearch(request: Request, scope: SelectionRaceSearchScope): boolean {
  return (
    request.method === "POST" &&
    new URL(request.url).pathname === scope.pathname &&
    /^\/v1\/workspaces\/[^/]+\/knowledge\/entries\/search$/.test(scope.pathname) &&
    request.headers.get(MANAGED_AUTH_ACTOR_EPOCH_HEADER) === scope.actorEpoch &&
    sessionSetAuthorityHash(request.headers.get("cookie")) === scope.authorityHash
  );
}

async function withSelectionRaceSearchBoundary<T>(
  scope: SelectionRaceSearchScope,
  race: () => Promise<T>,
): Promise<T> {
  if (selectionRaceSearchBoundary) throw new Error("selection race boundary already active");
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const boundary: SelectionRaceSearchBoundary = {
    ...scope,
    released,
    release,
    deferred: new Set(),
  };
  selectionRaceSearchBoundary = boundary;
  try {
    // Browser request terminals do not prove the outer API handler released its
    // actor lease. Include already-admitted searches from responsive contexts,
    // and defer new exact-scope searches before they acquire a production lease.
    const deadline = Date.now() + 30_000;
    while (
      [...pendingAccountApiRequests.keys()].some((request) => isSelectionRaceSearch(request, scope))
    ) {
      if (Date.now() >= deadline) throw new Error("selection race companion search did not settle");
      await Bun.sleep(25);
    }
    return await race();
  } finally {
    selectionRaceSearchBoundary = null;
    boundary.release();
    // Forward every deferred request unchanged, including its original actor.
    // Its real stale-actor response remains subject to the strict browser ledger.
    await Promise.all(boundary.deferred);
  }
}

async function observeAccountApiRequest(
  request: Request,
  dispatch: () => Response | Promise<Response>,
) {
  const readDiagnostics = companionReadDiagnostics?.ledger;
  readDiagnostics?.start("server", request, request.method, new URL(request.url).pathname);
  const metadata = sanitizeRaceRequest({
    method: request.method,
    pathname: new URL(request.url).pathname,
    actorEpoch: request.headers.get(MANAGED_AUTH_ACTOR_EPOCH_HEADER),
    authorityHash: sessionSetAuthorityHash(request.headers.get("cookie")),
  });
  const boundary = selectionRaceSearchBoundary;
  const deferred =
    boundary && isSelectionRaceSearch(request, boundary) ? Promise.withResolvers<void>() : null;
  if (deferred) {
    boundary!.deferred.add(deferred.promise);
    await boundary!.released;
  }
  if (metadata.pathname === "/v1/auth/session-set/select") {
    selectAdmissionDiagnostics.push({
      authorityHash: metadata.authorityHash,
      pending: [...pendingAccountApiRequests.values()],
    });
  }
  pendingAccountApiRequests.set(request, metadata);
  const edgeEntry = {
    method: metadata.method,
    pathname: metadata.pathname,
    actorEpoch: metadata.actorEpoch,
    startedAt: performance.now(),
    endedAt: null as number | null,
    status: null as number | null,
  };
  edgeRequestLog.push(edgeEntry);
  if (edgeRequestLog.length > 400) edgeRequestLog.shift();
  try {
    const response = await dispatch();
    edgeEntry.endedAt = performance.now();
    edgeEntry.status = response.status;
    readDiagnostics?.response("server", request, response.status);
    readDiagnostics?.finish("server", request, "handler-resolved");
    return response;
  } catch (failure) {
    readDiagnostics?.finish("server", request, "handler-rejected");
    throw failure;
  } finally {
    pendingAccountApiRequests.delete(request);
    deferred?.resolve();
  }
}

async function launchAccountBrowser(engine: EngineName): Promise<Browser> {
  return await ENGINES[engine].launch(
    engine === "chromium" && process.env.OPENGENI_BROWSER_BIN
      ? { executablePath: process.env.OPENGENI_BROWSER_BIN }
      : undefined,
  );
}

async function captureResponsiveEvidence(
  context: BrowserContext,
  engine: EngineName,
): Promise<void> {
  const storageState = await context.storageState();
  // Keep responsive evidence out of the multi-tab journey's native connection
  // pool. The journey deliberately retains live transports in two pages while
  // these short-lived contexts exercise seven viewport/mode combinations; a
  // shared Chromium process can otherwise queue a bootstrap read behind those
  // unrelated transports and turn visual capture into a transport-liveness
  // test. The journey itself continues to prove the shared-tab behavior.
  const evidenceBrowser = await launchAccountBrowser(engine);
  try {
    await captureResponsiveEvidenceInBrowser(evidenceBrowser, storageState, engine);
  } finally {
    await evidenceBrowser.close();
  }
}

/**
 * Open the signed-in start page and wait until its own usage read is answered.
 * Startup has gaps longer than the quiet window, so quiescence alone can pass
 * before the page mounts. A menu opened then repeats the composer's usage read,
 * which the app cancels once the first answer says there is no limit.
 */
async function openEvidenceStartPage(page: Page): Promise<void> {
  const usageRead = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/v1/workspaces/${alpha.workspaceId}/usage/me`,
  );
  await Promise.all([
    usageRead,
    page.goto(`${publicOrigin}/workspaces/${alpha.workspaceId}`, {
      waitUntil: "domcontentloaded",
    }),
  ]);
}

async function captureResponsiveEvidenceInBrowser(
  browser: Browser,
  storageState: Awaited<ReturnType<BrowserContext["storageState"]>>,
  engine: EngineName,
): Promise<void> {
  const captures = [
    { width: 320, height: 780, scheme: "light" as const },
    { width: 768, height: 900, scheme: "dark" as const },
    { width: 1024, height: 820, scheme: "light" as const },
    { width: 1440, height: 960, scheme: "dark" as const },
  ];
  for (const capture of captures) {
    // Each artifact starts in its target viewport. Chromium can retain the old
    // root scrollable-overflow width when a fixed overlay survives a live
    // desktop-to-mobile resize, which made a nominal 320px full-page capture
    // 718px wide even though every visible element fit the viewport.
    const evidenceContext = await browser.newContext({
      colorScheme: capture.scheme,
      storageState,
      reducedMotion: "reduce",
      viewport: { width: capture.width, height: capture.height },
    });
    const evidencePage = await evidenceContext.newPage();
    const evidenceProblems = observeBrowser(evidencePage);
    setBrowserPhase(evidenceProblems, "responsive-evidence-bootstrap");
    try {
      await openEvidenceStartPage(evidencePage);
      await evidencePage.evaluate((theme) => {
        document.documentElement.setAttribute("data-og-theme", theme);
      }, capture.scheme);
      expect(
        await evidencePage.evaluate(() => ({
          attribute: document.documentElement.getAttribute("data-og-theme"),
          computed: getComputedStyle(document.documentElement).colorScheme,
        })),
      ).toEqual({ attribute: capture.scheme, computed: capture.scheme });
      await waitForFiniteReadQuiescence(evidenceProblems);
      await openResponsiveAccountMenu(evidencePage, alpha.displayName, capture.width);
      await expectNoHorizontalOverflow(evidencePage);
      await openResponsiveAccountMenu(evidencePage, alpha.displayName, capture.width);
      await expectNoAxeViolations(evidencePage, '[data-slot="dropdown-menu-content"]');
      await openResponsiveAccountMenu(evidencePage, alpha.displayName, capture.width);
      await expectAccountMenuEvidenceVisible(evidencePage, alpha.displayName);
      const screenshot = await evidencePage.screenshot({
        path: `${EVIDENCE_DIR}/${engine}-accounts-${capture.width}-${capture.scheme}.png`,
        fullPage: true,
      });
      expect(screenshot.readUInt32BE(16)).toBe(capture.width);
      await closeResponsiveAccountMenu(evidencePage, evidenceProblems, capture.width);
      // Menu open/close and accessibility inspection can trigger ordinary
      // routed refreshes after the initial bootstrap has already settled.
      // Close that second finite-read window before applying the strict final
      // ledger; an in-flight successful read is neither a browser fault nor
      // evidence that can be discarded by closing this short-lived context.
      await waitForFiniteReadQuiescence(evidenceProblems);
      await expectNoBrowserProblems(evidenceProblems);
    } finally {
      await evidenceContext.close();
    }
  }

  const forcedColors = await browser.newContext({
    colorScheme: "light",
    forcedColors: "active",
    reducedMotion: "reduce",
    storageState,
    viewport: { width: 768, height: 900 },
  });
  const forcedColorsPage = await forcedColors.newPage();
  const forcedColorsProblems = observeBrowser(forcedColorsPage);
  setBrowserPhase(forcedColorsProblems, "responsive-evidence-bootstrap");
  try {
    await openEvidenceStartPage(forcedColorsPage);
    await forcedColorsPage.evaluate(() => {
      document.documentElement.setAttribute("data-og-theme", "light");
    });
    const forcedColorsTheme = await forcedColorsPage.evaluate(() => ({
      attribute: document.documentElement.getAttribute("data-og-theme"),
      computed: getComputedStyle(document.documentElement).colorScheme,
    }));
    expect(forcedColorsTheme.attribute).toBe("light");
    expect(forcedColorsTheme.computed.split(/\s+/u)).toContain("light");
    await waitForFiniteReadQuiescence(forcedColorsProblems);
    await openResponsiveAccountMenu(forcedColorsPage, alpha.displayName, 768);
    await expectNoHorizontalOverflow(forcedColorsPage);
    await openResponsiveAccountMenu(forcedColorsPage, alpha.displayName, 768);
    await expectNoAxeViolations(forcedColorsPage, '[data-slot="dropdown-menu-content"]');
    await openResponsiveAccountMenu(forcedColorsPage, alpha.displayName, 768);
    await expectAccountMenuEvidenceVisible(forcedColorsPage, alpha.displayName);
    const forcedColorsScreenshot = await forcedColorsPage.screenshot({
      path: `${EVIDENCE_DIR}/${engine}-accounts-forced-colors.png`,
      fullPage: true,
    });
    expect(forcedColorsScreenshot.readUInt32BE(16)).toBe(768);
    await closeResponsiveAccountMenu(forcedColorsPage, forcedColorsProblems, 768);
    await waitForFiniteReadQuiescence(forcedColorsProblems);
    await expectNoBrowserProblems(forcedColorsProblems);
  } finally {
    await forcedColors.close();
  }

  const zoom = await browser.newContext({
    storageState,
    viewport: { width: 384, height: 450 },
    deviceScaleFactor: 2,
    reducedMotion: "reduce",
  });
  const zoomPage = await zoom.newPage();
  const zoomProblems = observeBrowser(zoomPage);
  setBrowserPhase(zoomProblems, "responsive-evidence-bootstrap");
  await openEvidenceStartPage(zoomPage);
  await waitForFiniteReadQuiescence(zoomProblems);
  await openResponsiveAccountMenu(zoomPage, alpha.displayName, 384);
  await expectNoHorizontalOverflow(zoomPage);
  await openResponsiveAccountMenu(zoomPage, alpha.displayName, 384);
  await expectNoAxeViolations(zoomPage, '[data-slot="dropdown-menu-content"]');
  await openResponsiveAccountMenu(zoomPage, alpha.displayName, 384);
  await expectAccountMenuEvidenceVisible(zoomPage, alpha.displayName);
  const zoomScreenshot = await zoomPage.screenshot({
    path: `${EVIDENCE_DIR}/${engine}-accounts-200-percent-zoom.png`,
    fullPage: true,
  });
  expect(zoomScreenshot.readUInt32BE(16)).toBe(768);
  await waitForFiniteReadQuiescence(zoomProblems);
  await expectNoBrowserProblems(zoomProblems);
  await zoom.close();

  const touch = await browser.newContext({
    storageState,
    viewport: { width: 320, height: 780 },
    hasTouch: true,
    isMobile: true,
  });
  const touchPage = await touch.newPage();
  const touchProblems = observeBrowser(touchPage);
  setBrowserPhase(touchProblems, "responsive-evidence-bootstrap");
  await openEvidenceStartPage(touchPage);
  await waitForFiniteReadQuiescence(touchProblems);
  const touchTrigger = accountMenuTrigger(touchPage, alpha.displayName);
  await touchPage.getByRole("button", { name: "Open navigation" }).tap();
  await touchPage.getByRole("tab", { name: "Workspace" }).tap();
  await touchTrigger.waitFor();
  const touchTarget = await touchTrigger.boundingBox();
  expect(touchTarget?.height ?? 0).toBeGreaterThanOrEqual(44);
  expect(touchTarget?.width ?? 0).toBeGreaterThanOrEqual(44);
  await touchTrigger.tap();
  await touchPage.getByRole("menu").waitFor();
  await expectNoHorizontalOverflow(touchPage);
  const menuTargetSizes = await touchPage.getByRole("menuitem").evaluateAll((items) =>
    items.map((item) => {
      const bounds = item.getBoundingClientRect();
      return { height: bounds.height, width: bounds.width };
    }),
  );
  expect(menuTargetSizes.length).toBeGreaterThan(0);
  expect(menuTargetSizes.every(({ height, width }) => height >= 44 && width >= 44)).toBe(true);
  await withAccountMenuAxeDiagnostics(touchPage, async () => {
    await openResponsiveAccountMenu(touchPage, alpha.displayName, 320);
    await expectNoAxeViolations(touchPage, '[data-slot="dropdown-menu-content"]');
  });
  await openResponsiveAccountMenu(touchPage, alpha.displayName, 320);
  await expectAccountMenuEvidenceVisible(touchPage, alpha.displayName);
  const touchScreenshot = await touchPage.screenshot({
    path: `${EVIDENCE_DIR}/${engine}-accounts-touch-320.png`,
    fullPage: true,
  });
  expect(touchScreenshot.readUInt32BE(16)).toBe(320);
  await waitForFiniteReadQuiescence(touchProblems);
  await expectNoBrowserProblems(touchProblems);
  await touch.close();
}

async function delayedWorkspaceResponse(page: Page, oldActorEpoch: string) {
  let release!: () => void;
  let observed!: (request: object) => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const intercepted = new Promise<object>((resolve) => {
    observed = resolve;
  });
  let delayed = false;
  const handler = async (route: Route) => {
    if (
      !delayed &&
      route.request().method() === "GET" &&
      route.request().headers()["x-opengeni-actor-epoch"] === oldActorEpoch
    ) {
      delayed = true;
      const response = await route.fetch();
      observed(route.request());
      await released;
      await route.fulfill({ response });
      return;
    }
    await route.continue();
  };
  // The list is read in pages, so the address carries query parameters.
  const workspaceList = (url: URL) => url.pathname === "/v1/workspaces";
  await page.route(workspaceList, handler);
  return {
    intercepted,
    release,
    dispose: () => page.unroute(workspaceList, handler),
  };
}

async function captureAccountConvergenceFailure(input: {
  page: Page;
  problems: BrowserProblems;
  engine: EngineName;
  reloadOutcome: string;
  failure: unknown;
}): Promise<void> {
  const { page, problems, engine } = input;
  const prefix = `${EVIDENCE_DIR}/${engine}-late-old-epoch-convergence-failure`;
  // Snapshot the existing ledger before any browser evaluation. Do not reread
  // session-set authority here: that probe can itself change the observation.
  const evidence = {
    runId: RUN_ID,
    engine,
    capturedAt: performance.now(),
    url: page.url(),
    closed: page.isClosed(),
    reloadOutcome: input.reloadOutcome,
    failure: String(input.failure),
    phase: problems.phase,
    pendingFiniteReads: [...problems.pendingFiniteReads.values()].map((read) => ({
      description: read.description,
      actorEpoch: read.actorEpoch,
      dispatchPhase: read.dispatchPhase,
      method: read.method,
      pathname: read.pathname,
      responseSeen: read.responseSeen,
      startedAt: read.startedAt,
    })),
    activeStreams: [...problems.activeStreams.values()],
    actorDispatches: problems.actorDispatches.slice(-20),
    actorFenceResponses: problems.actorFenceResponses.slice(-20),
    actorTransitionResponses: problems.actorTransitionResponses
      .slice(-20)
      .map(({ request: _request, ...response }) => response),
    acceptedRequestTerminals: problems.acceptedRequestTerminals.slice(-20),
    acceptedActorTransitions: actorMutationAcceptances.slice(-20),
    consoleErrors: problems.consoleErrors.slice(-20),
    pageErrors: problems.pageErrorEvidence.slice(-20),
    failedRequests: problems.failedRequests.slice(-20),
    retirementChecks: problems.retirementChecks.slice(-20),
    retiredFiniteReads: problems.retiredFiniteReads.slice(-20),
  };
  // Persist useful evidence even if the page has closed or evaluation fails.
  await writeFile(`${prefix}.json`, `${JSON.stringify(evidence, null, 2)}\n`);
  const surface = await page
    .evaluate(() => {
      const visible = (element: Element) => {
        const bounds = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return (
          bounds.width > 0 &&
          bounds.height > 0 &&
          style.visibility !== "hidden" &&
          style.display !== "none"
        );
      };
      return {
        url: location.href,
        readyState: document.readyState,
        accountTriggers: [...document.querySelectorAll('button[aria-label*="Account menu"]')].map(
          (element) => ({
            label: element.getAttribute("aria-label"),
            expanded: element.getAttribute("aria-expanded"),
            visible: visible(element),
          }),
        ),
        visibleStatus: [...document.querySelectorAll('[role="alert"], [role="status"], h1, h2')]
          .filter(visible)
          .map((element) => element.textContent?.slice(0, 1_000))
          .slice(0, 20),
        visibleText: document.body.innerText.slice(0, 4_000),
      };
    })
    .catch((error: unknown) => ({ captureError: String(error) }));
  await writeFile(`${prefix}.json`, `${JSON.stringify({ ...evidence, surface }, null, 2)}\n`);
  await page
    .screenshot({ path: `${prefix}.png`, fullPage: true, timeout: 5_000 })
    .catch((error: unknown) =>
      console.error("Account convergence screenshot unavailable:", String(error)),
    );
}

beforeAll(async () => {
  if (!(requestedEngine in ENGINES)) {
    throw new Error(`unsupported OPENGENI_ACCOUNT_BROWSER_ENGINE: ${requestedEngine}`);
  }
  owned = await acquireOwnerMigratedTestDatabase("browser-accounts-acceptance");
  if (!owned) {
    throw new Error(
      requireRealDatabase
        ? "Browser account acceptance requires PostgreSQL"
        : "Browser account acceptance is opt-in and never skips a missing PostgreSQL fixture",
    );
  }
  await migrate(owned.ownerUrl);
  await provisionRoles(owned.adminUrl, {
    appPassword: owned.appPassword,
    rlsStrategy: "force",
  });
  const databaseUrl = appDatabaseUrl(owned);
  client = createDb(databaseUrl, { max: 16, rlsStrategy: "force" });

  const witnessAccountId = crypto.randomUUID();
  await owned.admin`
    insert into managed_accounts (id, name)
    values (${witnessAccountId}, 'Browser account committed activation witness')`;
  await owned.admin`
    insert into session_tenancy_activations (
      account_id, activation_version, inventory_digest, parity_digest,
      activated_by, backfill_receipt_ids
    ) values (
      ${witnessAccountId}, 1, ${"2".repeat(64)}, ${"3".repeat(64)},
      'test:browser-account-committed-product-witness', array[]::uuid[]
    )`;

  publicOrigin = `http://127.0.0.1:${await freePort()}`;
  const settings = testSettings({
    environment: "test",
    productAccessMode: "managed",
    managedAuthSessionSetMode: "broker",
    databaseUrl,
    rlsStrategy: "force",
    runtimeDatabaseRole: "opengeni_app",
    publicBaseUrl: publicOrigin,
    betterAuthSecret: "browser-account-acceptance-secret-at-least-32-bytes",
    sandboxBackend: "none",
  });
  const api = createApp({
    settings,
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: workflowStub(),
  });

  const extensionBuild = Bun.spawn(["bun", "run", "build"], {
    cwd: `${repoRoot}/apps/browser-extension`,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "/tmp" },
    stdout: "pipe",
    stderr: "pipe",
  });
  if ((await extensionBuild.exited) !== 0) {
    throw new Error(
      `Browser extension build failed: ${await new Response(extensionBuild.stderr).text()}`,
    );
  }
  const build = Bun.spawn(["bun", "run", "vite", "build"], {
    cwd: `${repoRoot}/apps/web`,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      VITE_API_BASE_URL: "",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if ((await build.exited) !== 0) {
    throw new Error(`Browser account web build failed: ${await new Response(build.stderr).text()}`);
  }
  const webDist = `${repoRoot}/apps/web/dist`;
  edge = Bun.serve({
    hostname: "127.0.0.1",
    port: Number(new URL(publicOrigin).port),
    idleTimeout: 60,
    fetch: async (request) => {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/v1/") || url.pathname === "/healthz") {
        if (completionResponseLoss?.path === url.pathname) {
          const requestBody = await request.clone().text();
          const firstBody = completionResponseLoss.firstBody;
          completionResponseLoss.firstBody ??= requestBody;
          completionResponseLoss.attempts += 1;
          completionResponseLoss.exactBodies.push(firstBody === null || firstBody === requestBody);
          const response = await observeAccountApiRequest(request, () => api.fetch(request));
          completionResponseLoss.statuses.push(response.status);
          if (completionResponseLoss.acceptedAt === null && response.ok) {
            completionResponseLoss.acceptedAt = performance.now();
            actorMutationAcceptances.push({
              acceptedAt: completionResponseLoss.acceptedAt,
              actorEpoch: response.headers.get(MANAGED_AUTH_ACTOR_EPOCH_HEADER),
              path: url.pathname,
              sessionSetAuthorityHash: sessionSetAuthorityHash(request.headers.get("cookie")),
            });
          }
          if (!completionResponseLoss.dropped && response.ok) {
            completionResponseLoss.dropped = true;
            await response.body?.cancel();
            const headers = new Headers(response.headers);
            headers.delete("content-encoding");
            headers.delete("content-length");
            // Preserve an accepted response with an unreadable completion payload without
            // throwing from Bun's server-side stream controller after the test has settled.
            return new Response('{"projection":', {
              status: response.status,
              statusText: response.statusText,
              headers,
            });
          }
          return response;
        }
        if (url.pathname === "/v1/auth/session-set/transactions") {
          const lowerCookieHeader = request.headers.get("cookie") ?? "";
          const upperCookieHeader = request.headers.get("Cookie") ?? "";
          const cookieHeader = upperCookieHeader;
          edgeCookieSummary = cookieHeader
            .split(";")
            .map((cookie) => {
              const [name, value = ""] = cookie.trim().split("=", 2);
              return `${name}:${value.length}:${/^[A-Za-z0-9_-]{43}$/u.test(value)}`;
            })
            .join(",");
          edgeCookieSummary += `;caseEqual:${lowerCookieHeader === upperCookieHeader}`;
        }
        const response = await observeAccountApiRequest(request, () => api.fetch(request));
        if (
          response.ok &&
          (new Set([
            "/v1/auth/session-set/logout-one",
            "/v1/auth/session-set/select",
            "/v1/auth/session-set/transactions/email-password",
          ]).has(url.pathname) ||
            (request.method === "GET" && url.pathname === "/v1/auth/session-set"))
        ) {
          actorMutationAcceptances.push({
            acceptedAt: performance.now(),
            actorEpoch: response.headers.get(MANAGED_AUTH_ACTOR_EPOCH_HEADER),
            path: url.pathname,
            sessionSetAuthorityHash: sessionSetAuthorityHash(request.headers.get("cookie")),
          });
        }
        return response;
      }
      const safePath = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      const requested = safePath.includes("..") ? null : Bun.file(`${webDist}/${safePath}`);
      const asset =
        requested && (await requested.exists()) ? requested : Bun.file(`${webDist}/index.html`);
      return new Response(asset, { headers: { "content-type": asset.type } });
    },
  });
  await mkdir(EVIDENCE_DIR, { recursive: true });

  alpha = await createActualUser({
    displayName: "Account Alpha",
    email: `account-alpha-${RUN_ID}@example.test`,
  });
  beta = await createActualUser({
    displayName: "Account Beta",
    email: `account-beta-${RUN_ID}@example.test`,
  });
}, 900_000);

afterAll(async () => {
  edge?.stop(true);
  await client?.close().catch(() => undefined);
  await owned?.release();
}, 180_000);

describe("provider-neutral browser account acceptance", () => {
  test("selection race admission defers only the exact actor's knowledge search and forwards on failure", async () => {
    const authority = "a".repeat(43);
    const scope: SelectionRaceSearchScope = {
      authorityHash: managedAuthSha256(authority),
      actorEpoch: "2",
      pathname: "/v1/workspaces/workspace/knowledge/entries/search",
    };
    const request = (
      method = "POST",
      pathname = scope.pathname,
      actorEpoch = scope.actorEpoch,
      cookie = authority,
    ) =>
      new Request(`${publicOrigin}${pathname}`, {
        method,
        headers: {
          cookie: `${MANAGED_AUTH_SESSION_SET_COOKIE}=${cookie}`,
          [MANAGED_AUTH_ACTOR_EPOCH_HEADER]: actorEpoch,
        },
      });
    expect(isSelectionRaceSearch(request(), scope)).toBe(true);
    for (const other of [
      request("GET"),
      request("POST", "/v1/auth/session-set/select"),
      request("POST", `${scope.pathname}/other`),
      request("POST", scope.pathname.replace("workspace/", "other/")),
      request("POST", scope.pathname, "3"),
      request("POST", scope.pathname, "2", "b".repeat(43)),
      request("POST", scope.pathname, "2", ""),
    ])
      expect(isSelectionRaceSearch(other, scope)).toBe(false);

    const forwarded: string[] = [];
    const sentinel = new Error("race failed");
    let companion: Promise<Response> | undefined;
    await expect(
      withSelectionRaceSearchBoundary(scope, async () => {
        companion = observeAccountApiRequest(request(), () => {
          forwarded.push("companion");
          return new Response(null, { status: 409 });
        });
        await observeAccountApiRequest(request("POST", "/v1/auth/session-set/select"), () => {
          forwarded.push("select");
          return new Response(null, { status: 200 });
        });
        expect(forwarded).toEqual(["select"]);
        throw sentinel;
      }),
    ).rejects.toBe(sentinel);
    expect((await companion!).status).toBe(409);
    expect(forwarded).toEqual(["select", "companion"]);
    expect(selectionRaceSearchBoundary).toBeNull();
    expect(pendingAccountApiRequests.size).toBe(0);

    const admitted = Promise.withResolvers<Response>();
    const oldSearch = observeAccountApiRequest(request(), () => admitted.promise);
    let raceStarted = false;
    const race = withSelectionRaceSearchBoundary(scope, async () => {
      raceStarted = true;
      expect(pendingAccountApiRequests.size).toBe(0);
    });
    expect(raceStarted).toBe(false);
    admitted.resolve(new Response(null, { status: 200 }));
    expect((await oldSearch).status).toBe(200);
    await race;
    expect(raceStarted).toBe(true);
    expect(selectionRaceSearchBoundary).toBeNull();
  });

  test("actor transition reads include only the exact read-only POST search", () => {
    const path = "/v1/workspaces/workspace/knowledge/entries/search";
    expect(isActorTransitionRead("POST", path)).toBe(true);
    expect(isActorTransitionRead("GET", path)).toBe(true);
    for (const [method, pathname] of [
      ["DELETE", path],
      ["PATCH", path],
      ["POST", `${path}/other`],
      ["POST", "/v1/workspaces/workspace/knowledge/entries/review"],
      ["POST", "/v1/workspaces/workspace/sessions"],
    ]) {
      expect(isActorTransitionRead(method!, pathname!)).toBe(false);
    }
  });
  test("neutral race cancellations require the exact accepted select and explicit reload window", () => {
    const input: BrowserRequestFailureInput = {
      actorEpoch: null,
      dispatchPhase: "cross-tab-select-race",
      responsePhase: "cross-tab-select-race",
      failure: "NS_BINDING_ABORTED",
      method: "GET",
      url: `${publicOrigin}/v1/auth/session-set`,
      sessionSetAuthorityHash: "a".repeat(64),
      startedAt: 100,
      failedAt: 400,
      crossTabReloadStartedAt: 300,
      acceptedActorTransitions: [
        {
          path: "/v1/auth/session-set/select",
          actorEpoch: "new",
          sessionSetAuthorityHash: "a".repeat(64),
          acceptedAt: 200,
        },
      ],
    };
    expect(requestFailureProblem(input)).toBeNull();
    expect(
      requestFailureProblem({
        ...input,
        engine: "webkit",
        failure: "Load request cancelled",
      }),
    ).toBeNull();
    expect(
      requestFailureProblem({
        ...input,
        engine: "chromium",
        failure: "Load request cancelled",
      }),
    ).not.toBeNull();
    for (const changed of [
      { failure: "NS_ERROR_NET_RESET" },
      { method: "POST" },
      { sessionSetAuthorityHash: null },
      { crossTabReloadStartedAt: undefined },
      { crossTabReloadStartedAt: 500 },
      { startedAt: 250 },
      { failedAt: 20_000 },
      { acceptedActorTransitions: [] },
      { responsePhase: "settled" },
      { sessionSetAuthorityHash: "b".repeat(64) },
    ])
      expect(requestFailureProblem({ ...input, ...changed })).not.toBeNull();
  });

  test("the strict browser ledger only permits scoped old-actor read cancellations", () => {
    const oldActorRead = {
      actorEpoch: "old-actor-epoch",
      dispatchPhase: "late-old-epoch-alpha-to-beta",
      failure: "net::ERR_ABORTED",
      method: "GET",
      responsePhase: "late-old-epoch-primary-settled-before-old-release",
      sessionSetAuthorityHash: "a".repeat(64),
      url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/sessions`,
    } satisfies BrowserRequestFailureInput;
    expect(requestFailureProblem(oldActorRead)).toBeNull();
    const invitationRead = {
      ...oldActorRead,
      url: `${publicOrigin}/v1/organization-invitations?limit=100`,
    };
    expect(requestFailureProblem(invitationRead)).toBeNull();
    for (const changed of [
      { actorEpoch: null },
      { dispatchPhase: "initialization", responsePhase: "initialization" },
      { failure: "net::ERR_CONNECTION_RESET" },
      { method: "POST" },
      { url: `${publicOrigin}/v1/organization-invitations/invitation/accept` },
      { url: `${publicOrigin}/v1/organization-invitations-other` },
    ]) {
      expect(requestFailureProblem({ ...invitationRead, ...changed })).not.toBeNull();
    }
    const billingRead = {
      ...oldActorRead,
      url: `${publicOrigin}/v1/billing?accountId=00000000-0000-0000-0000-000000000001`,
    };
    expect(requestFailureProblem(billingRead)).toBeNull();
    expect(requestFailureProblem({ ...billingRead, method: "POST" })).toContain("POST");
    expect(requestFailureProblem({ ...billingRead, actorEpoch: null })).toContain("actor=missing");
    expect(requestFailureProblem({ ...billingRead, url: `${publicOrigin}/v1/billing` })).toContain(
      "/v1/billing",
    );
    expect(
      requestFailureProblem({
        ...billingRead,
        dispatchPhase: "initialization",
        responsePhase: "initialization",
      }),
    ).toContain("/v1/billing");
    expect(requestFailureProblem({ ...billingRead, failure: "NS_ERROR_NET_RESET" })).toContain(
      "/v1/billing",
    );
    expect(requestFailureProblem({ ...oldActorRead, failure: "NS_ERROR_ABORT" })).toBeNull();
    expect(requestFailureProblem({ ...oldActorRead, failure: "NS_ERROR_NET_RESET" })).toContain(
      "/sessions",
    );
    expect(
      requestFailureProblem({
        ...oldActorRead,
        dispatchPhase: "add-response-loss-replay",
        responsePhase: "cross-tab-select-race",
        url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/live-events/stream`,
      }),
    ).toBeNull();
    expect(
      requestFailureProblem({
        ...oldActorRead,
        actorEpoch: "primary-actor",
        dispatchPhase: "primary-set-sign-in",
        responsePhase: "primary-set-sign-in",
        url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/model-catalog`,
      }),
    ).toBeNull();
    expect(
      requestFailureProblem({
        ...oldActorRead,
        actorEpoch: "add-replay-actor",
        dispatchPhase: "add-response-loss-replay",
        responsePhase: "add-response-loss-replay",
        url: `${publicOrigin}/v1/config/client`,
      }),
    ).toBeNull();
    expect(
      requestFailureProblem({
        ...oldActorRead,
        dispatchPhase: "independent-set-sign-in",
        responsePhase: "independent-set-after-other-logout-all",
        url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/live-events/stream`,
      }),
    ).toBeNull();
    expect(
      requestFailureProblem({
        ...oldActorRead,
        dispatchPhase: "late-old-epoch-setup-beta-to-alpha",
        responsePhase: "late-old-epoch-alpha-to-beta",
        url: `${publicOrigin}/v1/workspaces`,
      }),
    ).toBeNull();
    expect(
      requestFailureProblem({
        ...oldActorRead,
        dispatchPhase: "responsive-accessibility-evidence",
      }),
    ).toContain("responsive-accessibility-evidence");
    expect(requestFailureProblem({ ...oldActorRead, method: "POST" })).toContain("POST");
    expect(requestFailureProblem({ ...oldActorRead, actorEpoch: null })).toContain("actor=missing");
    expect(
      requestFailureProblem({
        ...oldActorRead,
        actorEpoch: null,
        dispatchPhase: "independent-set-sign-in",
        responsePhase: "independent-set-sign-in",
        url: `${publicOrigin}/v1/auth/get-session`,
      }),
    ).toBeNull();
    expect(
      requestFailureProblem({
        ...oldActorRead,
        actorEpoch: "independent-actor",
        dispatchPhase: "independent-set-sign-in",
        responsePhase: "independent-set-sign-in",
        url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/realtime-model-catalog`,
      }),
    ).toBeNull();
    expect(
      requestFailureProblem({
        ...oldActorRead,
        actorEpoch: "independent-actor",
        dispatchPhase: "independent-set-sign-in",
        responsePhase: "independent-set-sign-in",
        url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/sessions`,
      }),
    ).toContain("/sessions");
    const longLivedOldActorStream = {
      ...oldActorRead,
      acceptedActorTransitions: [
        {
          acceptedAt: 200,
          actorEpoch: "new-actor-epoch",
          path: "/v1/auth/session-set/logout-all",
          sessionSetAuthorityHash: "a".repeat(64),
        },
      ],
      dispatchPhase: "late-old-epoch-primary-settled-before-old-release",
      failedAt: 300,
      responsePhase: "logout-all-response-loss-replay",
      startedAt: 100,
      url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/live-events/stream`,
    } satisfies BrowserRequestFailureInput;
    expect(requestFailureProblem(longLivedOldActorStream)).toBeNull();
    expect(
      requestFailureProblem({
        ...longLivedOldActorStream,
        failure: "NS_ERROR_NET_RESET",
      }),
    ).toBeNull();
    expect(
      requestFailureProblem({
        ...longLivedOldActorStream,
        acceptedActorTransitions: [],
        failure: "NS_ERROR_NET_RESET",
      }),
    ).toContain("/live-events/stream");
    expect(
      requestFailureProblem({
        ...longLivedOldActorStream,
        acceptedActorTransitions: [
          {
            acceptedAt: 200,
            actorEpoch: longLivedOldActorStream.actorEpoch,
            path: "/v1/auth/session-set/logout-all",
            sessionSetAuthorityHash: "a".repeat(64),
          },
        ],
      }),
    ).toContain("/live-events/stream");
    const signedOutOldActorBoundedStream = {
      ...longLivedOldActorStream,
      acceptedActorTransitions: [
        {
          acceptedAt: 200,
          actorEpoch: "signed-out-actor-epoch",
          path: "/v1/auth/session-set/logout-all",
          sessionSetAuthorityHash: "b".repeat(64),
        },
      ],
      url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/live-events/stream?after=12&transport=http1-bounded`,
    } satisfies BrowserRequestFailureInput;
    expect(requestFailureProblem(signedOutOldActorBoundedStream)).toBeNull();
    expect(
      requestFailureProblem({
        ...signedOutOldActorBoundedStream,
        acceptedActorTransitions: [],
      }),
    ).toContain("/live-events/stream");
    expect(
      requestFailureProblem({
        ...signedOutOldActorBoundedStream,
        failure: "NS_ERROR_NET_RESET",
      }),
    ).toContain("/live-events/stream");
    expect(
      requestFailureProblem({
        ...signedOutOldActorBoundedStream,
        url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/live-events/stream?transport=sse`,
      }),
    ).toContain("/live-events/stream");
    expect(
      requestFailureProblem({
        ...signedOutOldActorBoundedStream,
        url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/sessions?transport=http1-bounded`,
      }),
    ).toContain("/sessions");
    expect(
      requestFailureProblem({
        ...longLivedOldActorStream,
        acceptedActorTransitions: [
          {
            acceptedAt: 99,
            actorEpoch: "new-actor-epoch",
            path: "/v1/auth/session-set/logout-all",
            sessionSetAuthorityHash: "a".repeat(64),
          },
        ],
      }),
    ).toContain("/live-events/stream");
    expect(
      requestFailureProblem({
        ...longLivedOldActorStream,
        acceptedActorTransitions: [
          {
            acceptedAt: 200,
            actorEpoch: "new-actor-epoch",
            path: "/v1/auth/session-set/logout-all",
            sessionSetAuthorityHash: "b".repeat(64),
          },
        ],
      }),
    ).toContain("/live-events/stream");
    expect(
      requestFailureProblem({
        ...longLivedOldActorStream,
        acceptedActorTransitions: [],
        dispatchPhase: "primary-set-sign-in",
        responsePhase: "primary-set-sign-in",
        url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/model-catalog`,
      }),
    ).toBeNull();
    expect(
      requestFailureProblem({
        ...longLivedOldActorStream,
        acceptedActorTransitions: [],
        dispatchPhase: "primary-set-sign-in",
        failure: "NS_ERROR_NET_RESET",
        responsePhase: "primary-set-sign-in",
        url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/model-catalog`,
      }),
    ).toContain("/model-catalog");
    expect(
      requestFailureProblem({
        ...oldActorRead,
        url: `${publicOrigin}/assets/app.js`,
      }),
    ).toContain("/assets/app.js");
    const webKitReauthenticationChunk = {
      ...oldActorRead,
      actorEpoch: null,
      dispatchPhase: "slot-revocation-reauthentication",
      engine: "webkit",
      failure: "Load request cancelled",
      responsePhase: "slot-revocation-reauthentication",
      url: `${publicOrigin}/assets/realtime-CVOxTMJe.js`,
    } satisfies BrowserRequestFailureInput;
    expect(requestFailureProblem(webKitReauthenticationChunk)).toBeNull();
    expect(requestFailureProblem({ ...webKitReauthenticationChunk, engine: "chromium" })).toContain(
      "/assets/realtime-CVOxTMJe.js",
    );
    expect(
      requestFailureProblem({
        ...webKitReauthenticationChunk,
        failure: "Load request failed",
      }),
    ).toContain("Load request failed");
    expect(
      requestFailureProblem({
        ...webKitReauthenticationChunk,
        responsePhase: "logout-one",
      }),
    ).toContain("response=logout-one");
    expect(
      requestFailureProblem({
        ...webKitReauthenticationChunk,
        url: `${publicOrigin}/assets/index-CVOxTMJe.js`,
      }),
    ).toContain("/assets/index-CVOxTMJe.js");
    const evidenceCatalogRead = {
      ...oldActorRead,
      dispatchPhase: "responsive-evidence-bootstrap",
      responsePhase: "responsive-evidence-bootstrap",
      url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/model-catalog`,
    };
    expect(requestFailureProblem(evidenceCatalogRead)).toBeNull();
    expect(
      requestFailureProblem({
        ...evidenceCatalogRead,
        url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/sessions`,
      }),
    ).toContain("/sessions");
    const evidenceSessionPageRead = {
      ...evidenceCatalogRead,
      url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/sessions?view=page&limit=50&parentSessionId=null`,
    };
    expect(requestFailureProblem(evidenceSessionPageRead)).toBeNull();
    expect(
      requestFailureProblem({
        ...evidenceSessionPageRead,
        failure: "NS_ERROR_NET_RESET",
      }),
    ).toContain("/sessions");
    expect(
      requestFailureProblem({
        ...evidenceSessionPageRead,
        url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/sessions?view=array`,
      }),
    ).toContain("/sessions");
    const documentKnowledgeReviewRead = {
      ...oldActorRead,
      actorEpoch: "current-actor",
      dispatchPhase: "primary-set-sign-in",
      method: "POST",
      responsePhase: "primary-set-sign-in",
      url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/knowledge/entries/search`,
    } satisfies BrowserRequestFailureInput;
    expect(requestFailureProblem(documentKnowledgeReviewRead)).toBeNull();
    expect(
      requestFailureProblem({
        ...documentKnowledgeReviewRead,
        dispatchPhase: "second-tab-bootstrap",
        responsePhase: "second-tab-bootstrap",
      }),
    ).toBeNull();
    for (const changed of [
      { failure: "net::ERR_CONNECTION_RESET" },
      { method: "GET" },
      { actorEpoch: null },
      { responsePhase: "second-tab-bootstrap" },
      {
        dispatchPhase: "responsive-accessibility-evidence",
        responsePhase: "responsive-accessibility-evidence",
      },
      {
        url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/knowledge/entries/review`,
      },
    ]) {
      expect(requestFailureProblem({ ...documentKnowledgeReviewRead, ...changed })).not.toBeNull();
    }
    const crossTabBootstrapRead = {
      ...oldActorRead,
      actorEpoch: null,
      dispatchPhase: "cross-tab-select-race",
      responsePhase: "cross-tab-select-race",
      url: `${publicOrigin}/v1/config/client`,
    };
    expect(requestFailureProblem(crossTabBootstrapRead)).toBeNull();
    expect(
      requestFailureProblem({
        ...crossTabBootstrapRead,
        actorEpoch: "current-actor",
      }),
    ).toBeNull();
    expect(
      requestFailureProblem({
        ...crossTabBootstrapRead,
        responsePhase: "cross-slot-deep-link",
      }),
    ).toContain("/v1/config/client");
    expect(
      requestFailureProblem({
        ...crossTabBootstrapRead,
        dispatchPhase: "late-old-epoch-setup-beta-to-alpha",
        responsePhase: "late-old-epoch-setup-beta-to-alpha",
        url: `${publicOrigin}/v1/auth/get-session`,
      }),
    ).toBeNull();
    expect(
      requestFailureProblem({
        ...crossTabBootstrapRead,
        dispatchPhase: "second-tab-bootstrap",
        responsePhase: "second-tab-bootstrap",
        url: `${publicOrigin}/v1/auth/get-session`,
      }),
    ).toBeNull();
    const lateOldActorBootstrapRead = {
      ...crossTabBootstrapRead,
      actorEpoch: "old-actor-epoch",
      dispatchPhase: "late-old-epoch-alpha-to-beta",
      responsePhase: "late-old-epoch-primary-settled-before-old-release",
    };
    expect(requestFailureProblem(lateOldActorBootstrapRead)).toBeNull();
    expect(
      requestFailureProblem({
        ...lateOldActorBootstrapRead,
        url: `${publicOrigin}/v1/auth/get-session`,
      }),
    ).toBeNull();
    expect(
      requestFailureProblem({
        ...lateOldActorBootstrapRead,
        dispatchPhase: "late-old-epoch-setup-beta-to-alpha",
      }),
    ).toContain("/v1/config/client");
    expect(
      requestFailureProblem({
        ...lateOldActorBootstrapRead,
        responsePhase: "responsive-evidence-bootstrap",
      }),
    ).toContain("/v1/config/client");
    expect(
      requestFailureProblem({
        ...lateOldActorBootstrapRead,
        failure: "NS_ERROR_NET_RESET",
      }),
    ).toContain("/v1/config/client");
    expect(
      requestFailureProblem({
        ...lateOldActorBootstrapRead,
        method: "POST",
      }),
    ).toContain("POST");
    expect(
      requestFailureProblem({
        ...lateOldActorBootstrapRead,
        url: `${publicOrigin}/v1/config/other`,
      }),
    ).toContain("/v1/config/other");
    expect(
      requestFailureProblem({
        ...crossTabBootstrapRead,
        actorEpoch: "current-actor",
        dispatchPhase: "cross-slot-deep-link",
        responsePhase: "cross-slot-deep-link",
        url: `${publicOrigin}/v1/config/client`,
      }),
    ).toBeNull();
    const reauthenticationBootstrapRead = {
      ...crossTabBootstrapRead,
      actorEpoch: "current-actor",
      dispatchPhase: "slot-revocation-reauthentication",
      responsePhase: "slot-revocation-reauthentication",
    };
    expect(requestFailureProblem(reauthenticationBootstrapRead)).toBeNull();
    expect(
      requestFailureProblem({
        ...reauthenticationBootstrapRead,
        dispatchPhase: "cross-slot-deep-link",
      }),
    ).toBeNull();
    expect(
      requestFailureProblem({
        ...reauthenticationBootstrapRead,
        dispatchPhase: "late-old-epoch-alpha-to-beta",
      }),
    ).toContain("/v1/config/client");
    expect(
      requestFailureProblem({
        ...reauthenticationBootstrapRead,
        url: `${publicOrigin}/v1/config/other`,
      }),
    ).toContain("/v1/config/other");
    const correlateReauthenticationPageError = (
      pageError: Parameters<typeof correlatedWebKitAccessControlTerminalIndex>[0],
      terminals: Parameters<typeof correlatedWebKitAccessControlTerminalIndex>[1],
    ) =>
      correlatedWebKitAccessControlTerminalIndex(
        pageError,
        terminals,
        "slot-revocation-reauthentication",
      );
    const reauthenticationAccessControlPageErrors = (
      problems: Parameters<typeof optionalWebKitAccessControlPageErrors>[0],
      engine: EngineName,
    ) =>
      optionalWebKitAccessControlPageErrors(problems, engine, "slot-revocation-reauthentication");
    const acceptedWebKitCancellation = {
      observedAt: 100,
      pathnameAndSearch:
        "/v1/workspaces/f7acfc16-b1dc-4683-bd9b-317782ed74e2/sessions/45779fe5-3636-4d7e-b4af-0ba46f90ffc0/turns?latestStarted=1",
      responsePhase: "slot-revocation-reauthentication",
      terminal: "failed" as const,
    };
    const correlatedWebKitPageError = {
      message:
        "[slot-revocation-reauthentication] /127.0.0.1:20035/v1/workspaces/f7acfc16-b1dc-4683-bd9b-317782ed74e2/sessions/45779fe5-3636-4d7e-b4af-0ba46f90ffc0/turns?latestStarted=1 due to access control checks.",
      observedAt: 150,
    };
    expect(
      correlateReauthenticationPageError(correlatedWebKitPageError, [acceptedWebKitCancellation]),
    ).toBe(0);
    expect(correlateReauthenticationPageError(correlatedWebKitPageError, [])).toBeNull();
    expect(
      correlateReauthenticationPageError(
        {
          message:
            "[cross-slot-deep-link] /127.0.0.1:20035/v1/workspaces/f7acfc16-b1dc-4683-bd9b-317782ed74e2/sessions/45779fe5-3636-4d7e-b4af-0ba46f90ffc0/turns?latestStarted=1 due to access control checks.",
          observedAt: 150,
        },
        [acceptedWebKitCancellation],
      ),
    ).toBeNull();
    expect(
      correlateReauthenticationPageError(
        {
          message:
            "[slot-revocation-reauthentication] /127.0.0.1:20035/v1/workspaces/f7acfc16-b1dc-4683-bd9b-317782ed74e2/realtime-model-catalog due to access control checks.",
          observedAt: 150,
        },
        [
          {
            observedAt: 100,
            pathnameAndSearch:
              "/v1/workspaces/f7acfc16-b1dc-4683-bd9b-317782ed74e2/realtime-model-catalog",
            responsePhase: "slot-revocation-reauthentication",
            terminal: "failed",
          },
        ],
      ),
    ).toBe(0);
    expect(
      correlateReauthenticationPageError(correlatedWebKitPageError, [
        {
          ...acceptedWebKitCancellation,
          observedAt: 151,
          terminal: "finished",
        },
      ]),
    ).toBe(0);
    expect(
      correlateReauthenticationPageError(correlatedWebKitPageError, [
        {
          ...acceptedWebKitCancellation,
          observedAt: 150 + WEBKIT_PAGE_ERROR_TERMINAL_MATCH_WINDOW_MS + 1,
        },
      ]),
    ).toBeNull();
    expect(
      correlateReauthenticationPageError(correlatedWebKitPageError, [
        {
          ...acceptedWebKitCancellation,
          observedAt: 150 - WEBKIT_PAGE_ERROR_TERMINAL_MATCH_WINDOW_MS - 1,
        },
      ]),
    ).toBeNull();
    expect(
      correlateReauthenticationPageError(correlatedWebKitPageError, [
        { ...acceptedWebKitCancellation, observedAt: 100 },
        { ...acceptedWebKitCancellation, observedAt: 200, terminal: "finished" },
      ]),
    ).toBeNull();
    expect(
      correlateReauthenticationPageError(correlatedWebKitPageError, [
        acceptedWebKitCancellation,
        {
          ...acceptedWebKitCancellation,
          observedAt: 125,
          terminal: "finished",
        },
      ]),
    ).toBe(1);
    const consumableWebKitFailures = [acceptedWebKitCancellation];
    expect(
      reauthenticationAccessControlPageErrors(
        {
          acceptedRequestTerminals: consumableWebKitFailures,
          pageErrorEvidence: [correlatedWebKitPageError],
        },
        "webkit",
      ),
    ).toEqual([correlatedWebKitPageError.message]);
    expect(consumableWebKitFailures).toEqual([]);
    expect(
      reauthenticationAccessControlPageErrors(
        {
          acceptedRequestTerminals: [acceptedWebKitCancellation],
          pageErrorEvidence: [correlatedWebKitPageError, correlatedWebKitPageError],
        },
        "webkit",
      ),
    ).toEqual([]);
    const secondAcceptedWebKitCancellation = {
      ...acceptedWebKitCancellation,
      pathnameAndSearch:
        "/v1/workspaces/f7acfc16-b1dc-4683-bd9b-317782ed74e2/sessions/45779fe5-3636-4d7e-b4af-0ba46f90ffc0/queue",
    };
    const secondCorrelatedWebKitPageError = {
      message:
        "[slot-revocation-reauthentication] /127.0.0.1:20035/v1/workspaces/f7acfc16-b1dc-4683-bd9b-317782ed74e2/sessions/45779fe5-3636-4d7e-b4af-0ba46f90ffc0/queue due to access control checks.",
      observedAt: 175,
    };
    const bijectiveWebKitFailures = [acceptedWebKitCancellation, secondAcceptedWebKitCancellation];
    expect(
      reauthenticationAccessControlPageErrors(
        {
          acceptedRequestTerminals: bijectiveWebKitFailures,
          pageErrorEvidence: [correlatedWebKitPageError, secondCorrelatedWebKitPageError],
        },
        "webkit",
      ),
    ).toEqual([correlatedWebKitPageError.message, secondCorrelatedWebKitPageError.message]);
    expect(bijectiveWebKitFailures).toEqual([]);
    // The independent set's own reload after the other set's logout-all can
    // cancel its pinned-session read the same way. Its evidence authorizes
    // only that phase's error, never the re-authentication phase's.
    const independentReloadCancellation = {
      observedAt: 300,
      pathnameAndSearch:
        "/v1/workspaces/b5b5cb8f-1c47-4729-bdce-45a70fe50775/sessions?view=page&limit=1&projection=summary&pinsOnly=true&siteConversations=include",
      responsePhase: "independent-set-after-other-logout-all",
      terminal: "failed" as const,
    };
    const independentReloadPageError = {
      message:
        "[independent-set-after-other-logout-all] /127.0.0.1:26894/v1/workspaces/b5b5cb8f-1c47-4729-bdce-45a70fe50775/sessions?view=page&limit=1&projection=summary&pinsOnly=true&siteConversations=include due to access control checks.",
      observedAt: 320,
    };
    expect(
      correlateReauthenticationPageError(independentReloadPageError, [
        { ...independentReloadCancellation, responsePhase: "slot-revocation-reauthentication" },
      ]),
    ).toBeNull();
    expect(
      correlatedWebKitAccessControlTerminalIndex(
        independentReloadPageError,
        [{ ...independentReloadCancellation, responsePhase: "slot-revocation-reauthentication" }],
        "independent-set-after-other-logout-all",
      ),
    ).toBeNull();
    const independentReloadFailures = [independentReloadCancellation];
    expect(
      optionalWebKitAccessControlPageErrors(
        {
          acceptedRequestTerminals: independentReloadFailures,
          pageErrorEvidence: [independentReloadPageError],
        },
        "webkit",
        "independent-set-after-other-logout-all",
      ),
    ).toEqual([independentReloadPageError.message]);
    expect(independentReloadFailures).toEqual([]);
    expect(
      optionalWebKitAccessControlPageErrors(
        {
          acceptedRequestTerminals: [independentReloadCancellation],
          pageErrorEvidence: [independentReloadPageError],
        },
        "chromium",
        "independent-set-after-other-logout-all",
      ),
    ).toEqual([]);
    // A read the outgoing document started once its reload was under way was
    // never reported as a request, so it has no terminal. Only that evidence,
    // in that phase, stands in for one.
    const unreportedRead = {
      message:
        "[independent-set-after-other-logout-all] /127.0.0.1:29041/v1/workspaces/b5b5cb8f-1c47-4729-bdce-45a70fe50775/channels due to access control checks.",
      observedAt: 330,
      unreportedReadOfReplacedDocument: true,
    };
    const independentReloadErrors = (
      pageErrorEvidence: BrowserProblems["pageErrorEvidence"],
      acceptedRequestTerminals: BrowserProblems["acceptedRequestTerminals"] = [],
      phase: WebKitReplacedDocumentPhase = "independent-set-after-other-logout-all",
    ) =>
      optionalWebKitAccessControlPageErrors(
        { acceptedRequestTerminals, pageErrorEvidence },
        "webkit",
        phase,
      );
    expect(independentReloadErrors([unreportedRead])).toEqual([unreportedRead.message]);
    expect(
      independentReloadErrors(
        [independentReloadPageError, unreportedRead],
        [independentReloadCancellation],
      ),
    ).toEqual([independentReloadPageError.message, unreportedRead.message]);
    expect(
      independentReloadErrors([
        { message: unreportedRead.message, observedAt: unreportedRead.observedAt },
      ]),
    ).toEqual([]);
    expect(
      independentReloadErrors([unreportedRead], [], "slot-revocation-reauthentication"),
    ).toEqual([]);
    // A terminal for the same read, however stale, must explain it itself.
    expect(
      independentReloadErrors(
        [unreportedRead],
        [
          {
            ...independentReloadCancellation,
            observedAt: 330 + WEBKIT_PAGE_ERROR_TERMINAL_MATCH_WINDOW_MS + 1,
            pathnameAndSearch: "/v1/workspaces/b5b5cb8f-1c47-4729-bdce-45a70fe50775/channels",
          },
        ],
      ),
    ).toEqual([]);
    expect(
      requestFailureProblem({
        ...crossTabBootstrapRead,
        dispatchPhase: "cross-slot-deep-link",
        responsePhase: "cross-slot-deep-link",
        url: `${publicOrigin}/v1/auth/get-session`,
      }),
    ).toBeNull();
    expect(
      requestFailureProblem({
        ...crossTabBootstrapRead,
        dispatchPhase: "cross-slot-deep-link",
        responsePhase: "cross-slot-deep-link",
        url: `${publicOrigin}/v1/auth/session-set`,
      }),
    ).toContain("/v1/auth/session-set");
    expect(
      requestFailureProblem({
        ...crossTabBootstrapRead,
        dispatchPhase: "responsive-evidence-bootstrap",
        responsePhase: "responsive-evidence-bootstrap",
        url: `${publicOrigin}/v1/auth/get-session`,
      }),
    ).toBeNull();

    const retirement = {
      acceptedActorTransitions: [
        {
          acceptedAt: 200,
          actorEpoch: "new-actor-epoch",
          path: "/v1/auth/session-set/select",
          sessionSetAuthorityHash: "a".repeat(64),
        },
      ],
      actorDispatches: [{ actorEpoch: "new-actor-epoch", startedAt: 250 }],
      actorEpoch: "old-actor-epoch",
      confirmedActorEpoch: "new-actor-epoch",
      confirmedAt: 300,
      currentSessionSetAuthorityHash: "a".repeat(64),
      dispatchPhase: "second-tab-bootstrap",
      method: "GET",
      oldWorkspaceId: "00000000-0000-0000-0000-000000000001",
      pathname: "/v1/workspaces/00000000-0000-0000-0000-000000000001/sessions",
      requestSessionSetAuthorityHash: "a".repeat(64),
      responseSeen: false,
      startedAt: 100,
    } satisfies FiniteReadRetirementInput;
    expect(finiteReadMayRetireAfterActorTransition(retirement)).toBe(true);
    const retiredDescription = "GET /v1/workspaces/old-workspace/sessions";
    expect(
      retiredFiniteReadTerminalProblem(retiredDescription, {
        kind: "response",
        status: 200,
      }),
    ).toContain("unexpected-late-response=200");
    expect(
      retiredFiniteReadTerminalProblem(retiredDescription, {
        kind: "finished",
      }),
    ).toContain("unexpected-late-finish");
    expect(
      retiredFiniteReadTerminalProblem(undefined, {
        kind: "response",
        status: 200,
      }),
    ).toBeNull();
    expect(
      finiteReadMayRetireAfterActorTransition({
        ...retirement,
        requestSessionSetAuthorityHash: null,
      }),
    ).toBe(true);
    expect(
      finiteReadMayRetireAfterActorTransition({
        ...retirement,
        dispatchPhase: "cross-tab-select-race",
        requestSessionSetAuthorityHash: null,
      }),
    ).toBe(true);
    for (const invalid of [
      { ...retirement, method: "POST" },
      { ...retirement, actorEpoch: "new-actor-epoch" },
      { ...retirement, actorEpoch: null },
      { ...retirement, pathname: "/v1/workspaces/another-workspace/sessions" },
      { ...retirement, pathname: "/v1/workspaces" },
      { ...retirement, requestSessionSetAuthorityHash: "b".repeat(64) },
      {
        ...retirement,
        dispatchPhase: "late-old-epoch-setup-beta-to-alpha",
        requestSessionSetAuthorityHash: null,
      },
      {
        ...retirement,
        acceptedActorTransitions: [
          {
            acceptedAt: 200,
            actorEpoch: "new-actor-epoch",
            path: "/v1/auth/session-set/logout-all",
            sessionSetAuthorityHash: "a".repeat(64),
          },
        ],
        requestSessionSetAuthorityHash: null,
      },
      { ...retirement, responseSeen: true },
      { ...retirement, startedAt: 251 },
      { ...retirement, confirmedAt: 199 },
      { ...retirement, actorDispatches: [] },
      {
        ...retirement,
        actorDispatches: [{ actorEpoch: "new-actor-epoch", startedAt: 99 }],
      },
    ]) {
      expect(finiteReadMayRetireAfterActorTransition(invalid)).toBe(false);
    }
    expect(
      finiteReadMayRetireAfterActorTransition({
        ...retirement,
        startedAt: 225,
      }),
    ).toBe(true);
    const neutralPreSelectionRetirement = {
      ...retirement,
      actorEpoch: null,
      dispatchPhase: "cross-tab-select-race",
      pathname: "/v1/auth/session-set",
      startedAt: 100,
    } satisfies FiniteReadRetirementInput;
    expect(finiteReadMayRetireAfterActorTransition(neutralPreSelectionRetirement)).toBe(true);
    for (const invalid of [
      { ...neutralPreSelectionRetirement, method: "POST" },
      { ...neutralPreSelectionRetirement, actorEpoch: "old-actor-epoch" },
      {
        ...neutralPreSelectionRetirement,
        dispatchPhase: "late-old-epoch-setup-beta-to-alpha",
      },
      { ...neutralPreSelectionRetirement, pathname: "/v1/auth/session-set/select" },
      { ...neutralPreSelectionRetirement, requestSessionSetAuthorityHash: null },
      {
        ...neutralPreSelectionRetirement,
        requestSessionSetAuthorityHash: "b".repeat(64),
      },
      { ...neutralPreSelectionRetirement, responseSeen: true },
      { ...neutralPreSelectionRetirement, startedAt: 201 },
      { ...neutralPreSelectionRetirement, confirmedAt: 199 },
      { ...neutralPreSelectionRetirement, actorDispatches: [] },
      {
        ...neutralPreSelectionRetirement,
        actorDispatches: [{ actorEpoch: "new-actor-epoch", startedAt: 99 }],
      },
      {
        ...neutralPreSelectionRetirement,
        acceptedActorTransitions: [
          {
            acceptedAt: 200,
            actorEpoch: "new-actor-epoch",
            path: "/v1/auth/session-set/logout-all",
            sessionSetAuthorityHash: "a".repeat(64),
          },
        ],
      },
    ]) {
      expect(finiteReadMayRetireAfterActorTransition(invalid)).toBe(false);
    }

    const logoutAllRetirement = {
      acceptedActorTransitions: [
        {
          acceptedAt: 200,
          actorEpoch: "accepted-reset-epoch",
          path: "/v1/auth/session-set/logout-all",
          sessionSetAuthorityHash: "a".repeat(64),
        },
      ],
      actorEpoch: "old-actor-epoch",
      confirmedActorEpoch: "new-neutral-epoch",
      confirmedAt: 300,
      currentSessionSetAuthorityHash: "b".repeat(64),
      dispatchPhase: "slot-revocation-reauthentication",
      logoutAllAcceptedAt: 200,
      method: "GET",
      oldWorkspaceId: "00000000-0000-0000-0000-000000000001",
      pathname:
        "/v1/workspaces/00000000-0000-0000-0000-000000000001/sessions/00000000-0000-4000-8000-000000000002/queue",
      requestSessionSetAuthorityHash: "a".repeat(64),
      responseSeen: false,
      startedAt: 100,
    } satisfies LogoutAllFiniteReadRetirementInput;
    expect(finiteReadMayRetireAfterLogoutAllAuthorityReset(logoutAllRetirement)).toBe(true);
    expect(
      finiteReadMayRetireAfterLogoutAllAuthorityReset({
        ...logoutAllRetirement,
        dispatchPhase: "cross-slot-deep-link",
      }),
    ).toBe(true);
    // The inbox polls, so one can be on its way at the moment of signing out.
    const inboxPoll = { ...logoutAllRetirement, pathname: "/v1/inbox" };
    expect(finiteReadMayRetireAfterLogoutAllAuthorityReset(inboxPoll)).toBe(true);
    for (const invalid of [
      { ...inboxPoll, responseSeen: true },
      { ...inboxPoll, startedAt: 201 },
      { ...inboxPoll, requestSessionSetAuthorityHash: "c".repeat(64) },
      { ...inboxPoll, pathname: "/v1/inbox/settings" },
      { ...logoutAllRetirement, method: "POST" },
      { ...logoutAllRetirement, actorEpoch: null },
      { ...logoutAllRetirement, actorEpoch: "new-neutral-epoch" },
      { ...logoutAllRetirement, responseSeen: true },
      {
        ...logoutAllRetirement,
        dispatchPhase: "late-old-epoch-primary-settled-before-old-release",
      },
      {
        ...logoutAllRetirement,
        pathname: "/v1/workspaces/another-workspace/sessions",
      },
      { ...logoutAllRetirement, pathname: "/v1/workspaces" },
      { ...logoutAllRetirement, requestSessionSetAuthorityHash: null },
      {
        ...logoutAllRetirement,
        currentSessionSetAuthorityHash: "a".repeat(64),
      },
      { ...logoutAllRetirement, startedAt: 201 },
      { ...logoutAllRetirement, confirmedAt: 199 },
      { ...logoutAllRetirement, logoutAllAcceptedAt: 201 },
      { ...logoutAllRetirement, acceptedActorTransitions: [] },
      {
        ...logoutAllRetirement,
        acceptedActorTransitions: [
          {
            acceptedAt: 200,
            actorEpoch: "old-actor-epoch",
            path: "/v1/auth/session-set/logout-all",
            sessionSetAuthorityHash: "a".repeat(64),
          },
        ],
      },
      {
        ...logoutAllRetirement,
        acceptedActorTransitions: [
          {
            acceptedAt: 200,
            actorEpoch: "accepted-reset-epoch",
            path: "/v1/auth/session-set/select",
            sessionSetAuthorityHash: "a".repeat(64),
          },
        ],
      },
      {
        ...logoutAllRetirement,
        acceptedActorTransitions: [
          {
            acceptedAt: 200,
            actorEpoch: "accepted-reset-epoch",
            path: "/v1/auth/session-set/logout-all",
            sessionSetAuthorityHash: "c".repeat(64),
          },
        ],
      },
    ]) {
      expect(finiteReadMayRetireAfterLogoutAllAuthorityReset(invalid)).toBe(false);
    }

    expect(
      actorTransitionResponseDispatchPhaseMatches({
        dispatchPhase: "second-tab-bootstrap",
        expectedPhase: "cross-tab-select-race",
        permitsDirectRacePredecessors: true,
        responsePhase: "cross-tab-select-race",
      }),
    ).toBe(true);
    expect(
      actorTransitionResponseDispatchPhaseMatches({
        dispatchPhase: "second-tab-bootstrap",
        expectedPhase: "cross-tab-select-race",
        permitsDirectRacePredecessors: false,
        responsePhase: "cross-tab-select-race",
      }),
    ).toBe(false);
    expect(
      actorTransitionResponseDispatchPhaseMatches({
        dispatchPhase: "second-tab-bootstrap",
        expectedPhase: "cross-tab-select-race",
        permitsDirectRacePredecessors: true,
        responsePhase: "late-old-epoch-setup-beta-to-alpha",
      }),
    ).toBe(false);
    expect(
      actorTransitionResponseDispatchPhaseMatches({
        dispatchPhase: "logout-one",
        expectedPhase: "logout-one",
        permitsDirectRacePredecessors: true,
        responsePhase: "logout-one",
      }),
    ).toBe(false);

    const expectedRaceConsole =
      "Failed to load resource: the server responded with a status of 409 (Conflict) @ /v1/auth/session-set/select";
    expect(isExpectedHttpConsoleError(expectedRaceConsole, "cross-tab-select-race")).toBe(true);
    expect(
      isExpectedHttpConsoleError(expectedRaceConsole, "responsive-accessibility-evidence"),
    ).toBe(false);
    const expectedIndependentReloadConsole =
      "Failed to load resource: the server responded with a status of 409 (Conflict) @ /v1/auth/get-session";
    expect(
      isExpectedHttpConsoleError(
        expectedIndependentReloadConsole,
        "independent-set-after-other-logout-all",
      ),
    ).toBe(true);
    expect(isExpectedHttpConsoleError(expectedIndependentReloadConsole, "logout-one")).toBe(true);
    expect(
      isExpectedHttpConsoleError(expectedIndependentReloadConsole, "independent-set-sign-in"),
    ).toBe(false);
  });

  test("the strict browser ledger consumes Firefox's native live-events abort pageerror", () => {
    const phase = "cross-tab-select-race";
    const liveEventsPath = "/v1/workspaces/00000000-0000-0000-0000-000000000001/live-events/stream";
    const trailingAbort = `[${phase}] The operation was aborted. `;
    const canonicalAbort = `[${phase}] The operation was aborted.`;
    const unrelated = `[${phase}] TypeError: unexpected`;
    const laterPhaseAbort = `[late-old-epoch-setup-beta-to-alpha] The operation was aborted. `;
    expect(isFirefoxNativeAbortPageError(trailingAbort, phase)).toBe(true);
    expect(isFirefoxNativeAbortPageError(canonicalAbort, phase)).toBe(true);
    expect(isFirefoxNativeAbortPageError(unrelated, phase)).toBe(false);
    expect(isFirefoxNativeAbortPageError(laterPhaseAbort, phase)).toBe(false);

    const acceptedAt = 100;
    const settledAt = 200;
    const inWindow = 150;
    const outsideWindow = settledAt + 1_000 + 1;
    const matchingLiveEventsResponse = {
      actorEpoch: "epoch-a",
      dispatchPhase: phase,
      endedAt: 180,
      method: "GET",
      pathname: liveEventsPath,
      request: {},
      responsePhase: phase,
      startedAt: 90,
      status: 409,
    };
    const matchingSessionsResponse = {
      ...matchingLiveEventsResponse,
      pathname: "/v1/workspaces/00000000-0000-0000-0000-000000000001/sessions",
    };

    const problems = {
      acceptedRequestTerminals: [] as BrowserProblems["acceptedRequestTerminals"],
      actorTransitionResponses: [matchingLiveEventsResponse, matchingSessionsResponse],
      pageErrors: [trailingAbort, unrelated, canonicalAbort, laterPhaseAbort, trailingAbort],
      pageErrorEvidence: [
        { message: trailingAbort, observedAt: inWindow },
        { message: unrelated, observedAt: inWindow + 1 },
        { message: canonicalAbort, observedAt: inWindow + 2 },
        { message: laterPhaseAbort, observedAt: inWindow + 3 },
        { message: trailingAbort, observedAt: outsideWindow },
      ],
    };
    consumeAllowedPageErrors(problems, () =>
      firefoxLiveEventsAbortPageErrorsForValidatedRace(problems, {
        acceptedAt,
        pathname: liveEventsPath,
        phase,
        settledAt,
      }),
    );
    expect(problems.pageErrors).toEqual([
      unrelated,
      canonicalAbort,
      laterPhaseAbort,
      trailingAbort,
    ]);
    expect(problems.pageErrorEvidence).toEqual([
      { message: unrelated, observedAt: inWindow + 1 },
      { message: canonicalAbort, observedAt: inWindow + 2 },
      { message: laterPhaseAbort, observedAt: inWindow + 3 },
      { message: trailingAbort, observedAt: outsideWindow },
    ]);

    const noRace = {
      acceptedRequestTerminals: [] as BrowserProblems["acceptedRequestTerminals"],
      actorTransitionResponses: [matchingSessionsResponse],
      pageErrors: [trailingAbort],
      pageErrorEvidence: [{ message: trailingAbort, observedAt: inWindow }],
    };
    consumeAllowedPageErrors(noRace, () =>
      firefoxLiveEventsAbortPageErrorsForValidatedRace(noRace, {
        acceptedAt,
        pathname: liveEventsPath,
        phase,
        settledAt,
      }),
    );
    expect(noRace.pageErrors).toEqual([trailingAbort]);
    expect(noRace.pageErrorEvidence).toEqual([{ message: trailingAbort, observedAt: inWindow }]);

    const terminalOnly = {
      acceptedRequestTerminals: [
        {
          observedAt: inWindow,
          pathnameAndSearch: `${liveEventsPath}?transport=http1`,
          responsePhase: phase,
          terminal: "failed" as const,
        },
      ],
      actorTransitionResponses: [] as BrowserProblems["actorTransitionResponses"],
      pageErrors: [trailingAbort, canonicalAbort],
      pageErrorEvidence: [
        { message: trailingAbort, observedAt: inWindow },
        { message: canonicalAbort, observedAt: inWindow + 1 },
      ],
    };
    consumeAllowedPageErrors(terminalOnly, () =>
      firefoxLiveEventsAbortPageErrorsForValidatedRace(terminalOnly, {
        acceptedAt,
        pathname: liveEventsPath,
        phase,
        settledAt,
      }),
    );
    expect(terminalOnly.pageErrors).toEqual([canonicalAbort]);
    expect(terminalOnly.pageErrorEvidence).toEqual([
      { message: canonicalAbort, observedAt: inWindow + 1 },
    ]);

    const duplicate = {
      pageErrors: [trailingAbort, trailingAbort],
      pageErrorEvidence: [
        { message: trailingAbort, observedAt: inWindow },
        { message: trailingAbort, observedAt: inWindow + 1 },
      ],
    };
    consumeAllowedPageErrors(duplicate, [trailingAbort]);
    expect(duplicate.pageErrors).toEqual([trailingAbort]);
    expect(duplicate.pageErrorEvidence).toEqual([
      { message: trailingAbort, observedAt: inWindow + 1 },
    ]);
  });

  test("the strict browser ledger solves bounded minimum-lag assignments", () => {
    // Exhaust every two-error/three-terminal graph with missing or 0/1/2 ms
    // edges against an independent enumeration, including excluded edges.
    for (let encoding = 0; encoding < 4 ** 6; encoding += 1) {
      const costs = Array.from({ length: 2 }, (_, errorIndex) => {
        const row = new Map<number, number>();
        for (let terminalIndex = 0; terminalIndex < 3; terminalIndex += 1) {
          const digit = Math.floor(encoding / 4 ** (errorIndex * 3 + terminalIndex)) % 4;
          if (digit > 0) row.set(terminalIndex, digit - 1);
        }
        return row;
      });
      const oracle = (excluded?: { errorIndex: number; terminalIndex: number }) => {
        let best = Number.POSITIVE_INFINITY;
        for (let first = 0; first < 3; first += 1) {
          for (let second = 0; second < 3; second += 1) {
            if (
              first === second ||
              (excluded?.errorIndex === 0 && excluded.terminalIndex === first) ||
              (excluded?.errorIndex === 1 && excluded.terminalIndex === second)
            ) {
              continue;
            }
            best = Math.min(
              best,
              (costs[0]?.get(first) ?? Number.POSITIVE_INFINITY) +
                (costs[1]?.get(second) ?? Number.POSITIVE_INFINITY),
            );
          }
        }
        return Number.isFinite(best) ? best : null;
      };
      const best = minimumCostTerminalAssignment(costs, 3);
      expect(best?.cost ?? null).toBe(oracle());
      if (best !== null) {
        expect(new Set(best.terminalIndexes).size).toBe(2);
        for (const [errorIndex, terminalIndex] of best.terminalIndexes.entries()) {
          const excluded = { errorIndex, terminalIndex };
          expect(minimumCostTerminalAssignment(costs, 3, excluded)?.cost ?? null).toBe(
            oracle(excluded),
          );
        }
      }
    }
    expect(
      minimumCostTerminalAssignment(
        [
          new Map([
            [0, 1],
            [1, 2],
          ]),
          new Map([
            [1, 1],
            [2, 2],
          ]),
          new Map([[0, 2]]),
        ],
        3,
      ),
    ).toEqual({ cost: 6, terminalIndexes: [1, 2, 0] });
    expect(minimumCostTerminalAssignment([new Map(), new Map()], 1)).toBeNull();
  });

  test("WebKit neutral session-set race pageerrors require a unique validated failed terminal", () => {
    const origin = "http://127.0.0.1:23212";
    const pathname = "/v1/auth/session-set";
    const message = `[cross-tab-select-race] /127.0.0.1:23212${pathname} due to access control checks.`;
    const failure: BrowserRequestFailureInput = {
      engine: "webkit",
      actorEpoch: null,
      dispatchPhase: "cross-tab-select-race",
      responsePhase: "cross-tab-select-race",
      failure: "Load request cancelled",
      method: "GET",
      url: `${origin}${pathname}`,
      sessionSetAuthorityHash: "a".repeat(64),
      startedAt: 100,
      failedAt: 400,
      crossTabReloadStartedAt: 300,
      acceptedActorTransitions: [
        {
          path: "/v1/auth/session-set/select",
          actorEpoch: "new",
          sessionSetAuthorityHash: "a".repeat(64),
          acceptedAt: 200,
        },
      ],
    };
    // The request listener admits this terminal only after proving authority,
    // pre-acceptance dispatch, the exact reload window and native cancellation.
    expect(requestFailureProblem(failure)).toBeNull();
    const terminal = {
      observedAt: 400,
      origin,
      pathnameAndSearch: pathname,
      responsePhase: "cross-tab-select-race",
      terminal: "failed" as const,
    };
    const match = (
      terminals: BrowserProblems["acceptedRequestTerminals"],
      errors = [{ message, observedAt: 410 }],
    ) =>
      webKitLiveEventsPageErrorsForValidatedRace(
        {
          acceptedRequestTerminals: terminals,
          pageErrorEvidence: errors,
          crossTabReloadStartedAt: 300,
          mainFrameCommits: [450],
        },
        "webkit",
        {
          acceptedAt: 200,
          origin,
          settledAt: 500,
          pathname: "/v1/workspaces/00000000-0000-0000-0000-000000000001/live-events/stream",
        },
      );
    const accepted = [terminal];
    expect(match(accepted)).toEqual([message]);
    expect(accepted).toEqual([]);
    // Unlike the narrowly proven outgoing stream reconnect, a neutral read
    // never qualifies through the document-replacement window alone.
    expect(match([])).toEqual([]);
    for (const changed of [
      { terminal: "finished" as const },
      { pathnameAndSearch: `${pathname}/select` },
      { pathnameAndSearch: `${pathname}?unrelated=1` },
      { origin: "http://127.0.0.1:23213" },
      { responsePhase: "settled" },
      { observedAt: 199 },
      { observedAt: 1_501 },
    ]) {
      const rejected = [{ ...terminal, ...changed }];
      expect(match(rejected)).toEqual([]);
      expect(rejected).toHaveLength(1);
    }
    expect(match([terminal, terminal])).toEqual([]);
    expect(
      match(
        [terminal],
        [
          { message, observedAt: 410 },
          { message, observedAt: 411 },
        ],
      ),
    ).toEqual([]);
    for (const suffix of ["/select", "?unrelated=1"]) {
      expect(
        match(
          [{ ...terminal, pathnameAndSearch: `${pathname}${suffix}` }],
          [
            {
              message: message.replace(pathname, `${pathname}${suffix}`),
              observedAt: 410,
            },
          ],
        ),
      ).toEqual([]);
    }
  });

  test("the strict browser ledger correlates WebKit race pageerrors without broad CORS exemptions", () => {
    const pathname = "/v1/workspaces/00000000-0000-0000-0000-000000000001/live-events/stream";
    const pathnameAndSearch = `${pathname}?controlAfter=0&interactionAfter=0&transport=http1-bounded`;
    const message = `[cross-tab-select-race] /127.0.0.1:23212${pathnameAndSearch} due to access control checks.`;
    const input = { acceptedAt: 100, origin: "http://127.0.0.1:23212", pathname, settledAt: 200 };
    const terminal = {
      observedAt: 150,
      origin: input.origin,
      pathnameAndSearch,
      responsePhase: "cross-tab-select-race",
      terminal: "failed" as const,
    };
    const pageError = { message, observedAt: 175 };
    const match = (
      terminals: BrowserProblems["acceptedRequestTerminals"],
      errors = [pageError],
      engine: EngineName = "webkit",
      scope = input,
    ) =>
      webKitLiveEventsPageErrorsForValidatedRace(
        { acceptedRequestTerminals: terminals, pageErrorEvidence: errors },
        engine,
        scope,
      );
    const accepted = [terminal];
    expect(match(accepted)).toEqual([message]);
    expect(accepted).toEqual([]);
    for (const cursor of ["12", String(Number.MAX_SAFE_INTEGER)]) {
      const validSearch = pathnameAndSearch.replace("controlAfter=0", `controlAfter=${cursor}`);
      const validTerminal = { ...terminal, pathnameAndSearch: validSearch };
      const validError = { ...pageError, message: message.replace(pathnameAndSearch, validSearch) };
      const validTerminals = [validTerminal];
      expect(match(validTerminals, [validError])).toEqual([validError.message]);
      expect(validTerminals).toEqual([]);
    }
    for (const cursor of ["00", "01", "9007199254740992"]) {
      for (const name of ["controlAfter", "interactionAfter"]) {
        const invalidSearch = pathnameAndSearch.replace(`${name}=0`, `${name}=${cursor}`);
        const invalidTerminal = { ...terminal, pathnameAndSearch: invalidSearch };
        const invalidError = {
          ...pageError,
          message: message.replace(pathnameAndSearch, invalidSearch),
        };
        const rejected = [invalidTerminal];
        expect(match(rejected, [invalidError])).toEqual([]);
        expect(rejected).toEqual([invalidTerminal]);
      }
    }
    expect(match([], [pageError])).toEqual([]);
    expect(match([terminal], [pageError], "firefox")).toEqual([]);
    expect(match([terminal], [pageError], "chromium")).toEqual([]);
    for (const changed of [
      { responsePhase: "slot-revocation-reauthentication" },
      { origin: "http://127.0.0.1:23213" },
      { origin: undefined },
      {
        pathnameAndSearch: `${pathname}?controlAfter=1&interactionAfter=0&transport=http1-bounded`,
      },
      { terminal: "finished" as const },
      { observedAt: input.acceptedAt - 1 },
      { observedAt: input.settledAt + 1_001 },
      { observedAt: Number.NaN },
    ]) {
      const rejected = [{ ...terminal, ...changed }];
      expect(match(rejected)).toEqual([]);
      expect(rejected).toHaveLength(1);
    }
    for (const changed of [
      { message: message.replace("cross-tab-select-race", "logout-one") },
      { message: message.replace(":23212", ":23213") },
      { message: message.replace("000000000001", "000000000002") },
      { message: message.replace("http1-bounded", "http1") },
      { message: message.replace("live-events/stream", "sessions") },
      { message: message.replace("access control checks.", "access control checks. unexpected") },
      { observedAt: input.acceptedAt - 1 },
      { observedAt: terminal.observedAt + WEBKIT_PAGE_ERROR_TERMINAL_MATCH_WINDOW_MS + 1 },
      { observedAt: Number.NaN },
    ]) {
      expect(match([terminal], [{ ...pageError, ...changed }])).toEqual([]);
    }
    expect(match([terminal], [pageError], "webkit", { ...input, acceptedAt: Number.NaN })).toEqual(
      [],
    );
    expect(match([terminal], [pageError], "webkit", { ...input, settledAt: 99 })).toEqual([]);
    const duplicate = [terminal];
    expect(match(duplicate, [pageError, pageError])).toEqual([]);
    expect(duplicate).toEqual([terminal]);
    expect(match([terminal, terminal])).toEqual([]);
    const nearer = [terminal, { ...terminal, observedAt: 170 }];
    expect(match(nearer)).toEqual([message]);
    expect(nearer).toEqual([terminal]);
    expect(
      match([
        { ...terminal, observedAt: 150 },
        { ...terminal, observedAt: 200 },
      ]),
    ).toEqual([]);
    // A delayed callback uniquely needs the later terminal. The earlier
    // callback must not consume that terminal just because it is closer.
    const overlappingTerminals = [
      { ...terminal, observedAt: 1_000 },
      { ...terminal, observedAt: 1_900 },
    ];
    const overlappingErrors = [
      { ...pageError, observedAt: 2_000 },
      { ...pageError, observedAt: 31_500 },
    ];
    const overlappingScope = { ...input, acceptedAt: 1_000, settledAt: 2_000 };
    for (const errors of [overlappingErrors, [...overlappingErrors].reverse()]) {
      for (const terminals of [overlappingTerminals, [...overlappingTerminals].reverse()]) {
        const reorderedTerminals = [...terminals];
        expect(match(reorderedTerminals, errors, "webkit", overlappingScope)).toEqual([
          message,
          message,
        ]);
        expect(reorderedTerminals).toEqual([]);
      }
    }
    const incomplete = [...overlappingTerminals];
    expect(
      match(
        incomplete,
        [...overlappingErrors, { ...pageError, observedAt: 31_501 }],
        "webkit",
        overlappingScope,
      ),
    ).toEqual([]);
    expect(incomplete).toEqual(overlappingTerminals);
    // Both complete assignments have the same total lag (2,100 ms), even
    // though neither pageerror has a local nearest-distance tie.
    const equalLagErrors = [
      { ...pageError, observedAt: 2_000 },
      { ...pageError, observedAt: 3_000 },
    ];
    for (const errors of [equalLagErrors, [...equalLagErrors].reverse()]) {
      for (const terminals of [overlappingTerminals, [...overlappingTerminals].reverse()]) {
        const ambiguousTerminals = [...terminals];
        expect(match(ambiguousTerminals, errors, "webkit", overlappingScope)).toEqual([]);
        expect(ambiguousTerminals).toEqual(terminals);
      }
    }
    const ambiguousFallback = [...overlappingTerminals, { ...terminal, observedAt: 2_000 }];
    const ambiguousOriginal = [...ambiguousFallback];
    expect(
      match(
        ambiguousFallback,
        [
          { ...pageError, observedAt: 1_500 },
          { ...pageError, observedAt: 31_500 },
          { ...pageError, observedAt: 31_950 },
        ],
        "webkit",
        overlappingScope,
      ),
    ).toEqual([]);
    expect(ambiguousFallback).toEqual(ambiguousOriginal);
  });

  test("the strict browser ledger accepts WebKit's local refusal of an outgoing document's live-events reopen only before its commit", () => {
    const pathname = "/v1/workspaces/00000000-0000-0000-0000-000000000001/live-events/stream";
    const pathnameAndSearch = `${pathname}?controlAfter=0&interactionAfter=0&transport=http1-bounded`;
    const message = `[cross-tab-select-race] /127.0.0.1:23212${pathnameAndSearch} due to access control checks.`;
    const input = { acceptedAt: 100, origin: "http://127.0.0.1:23212", pathname, settledAt: 3_000 };
    const navigation = { crossTabReloadStartedAt: 110, mainFrameCommits: [50, 900] };
    const match = (
      errors: BrowserProblems["pageErrorEvidence"],
      overrides: Partial<
        Pick<BrowserProblems, "crossTabReloadStartedAt" | "mainFrameCommits">
      > = {},
      terminals: BrowserProblems["acceptedRequestTerminals"] = [],
      engine: EngineName = "webkit",
      scope = input,
    ) =>
      webKitLiveEventsPageErrorsForValidatedRace(
        {
          acceptedRequestTerminals: terminals,
          pageErrorEvidence: errors,
          ...navigation,
          ...overrides,
        },
        engine,
        scope,
      );
    // The never-dispatched reopen has no request terminal of its own and must
    // not consume an unrelated one.
    const unrelatedTerminal = {
      observedAt: 120,
      origin: input.origin,
      pathnameAndSearch,
      responsePhase: "cross-tab-select-race",
      terminal: "failed" as const,
    };
    const preserved = [unrelatedTerminal];
    expect(match([{ message, observedAt: 600 }], {}, preserved)).toEqual([message]);
    expect(preserved).toEqual([unrelatedTerminal]);
    expect(match([{ message, observedAt: 110 }])).toEqual([message]);
    expect(match([{ message, observedAt: 900 }])).toEqual([message]);
    // Sequential reconnect attempts are spaced by the SDK's minimum backoff.
    expect(
      match([
        { message, observedAt: 300 },
        { message, observedAt: 300 + WEBKIT_OUTGOING_DOCUMENT_RECONNECT_MIN_SPACING_MS },
      ]),
    ).toEqual([message, message]);
    expect(
      match([
        { message, observedAt: 300 },
        { message, observedAt: 300 + WEBKIT_OUTGOING_DOCUMENT_RECONNECT_MIN_SPACING_MS - 1 },
      ]),
    ).toEqual([]);
    // Before the reload, after the commit, without an observed commit, with a
    // commit after settlement, or with a reload preceding acceptance, the
    // error is not this outgoing-document shape and still needs a terminal.
    expect(match([{ message, observedAt: 109 }])).toEqual([]);
    expect(match([{ message, observedAt: 901 }])).toEqual([]);
    expect(match([{ message, observedAt: 600 }], { mainFrameCommits: [] })).toEqual([]);
    expect(match([{ message, observedAt: 600 }], { mainFrameCommits: [50] })).toEqual([]);
    expect(match([{ message, observedAt: 600 }], { crossTabReloadStartedAt: undefined })).toEqual(
      [],
    );
    expect(match([{ message, observedAt: 600 }], { crossTabReloadStartedAt: Number.NaN })).toEqual(
      [],
    );
    expect(match([{ message, observedAt: 600 }], { crossTabReloadStartedAt: 99 })).toEqual([]);
    expect(
      match([{ message, observedAt: 600 }], {}, [], "webkit", { ...input, settledAt: 899 }),
    ).toEqual([]);
    expect(match([{ message, observedAt: 600 }], {}, [], "chromium")).toEqual([]);
    expect(match([{ message, observedAt: 600 }], {}, [], "firefox")).toEqual([]);
    // URL, phase, origin, and cursor exactness are unchanged.
    for (const changed of [
      message.replace("cross-tab-select-race", "logout-one"),
      message.replace(":23212", ":23213"),
      message.replace("000000000001", "000000000002"),
      message.replace("http1-bounded", "http1"),
      message.replace("controlAfter=0", "controlAfter=00"),
      message.replace("live-events/stream", "sessions"),
      message.replace("access control checks.", "access control checks. unexpected"),
    ]) {
      expect(match([{ message: changed, observedAt: 600 }])).toEqual([]);
    }
    // An error outside the window still requires its own exact terminal, and
    // both shapes may settle together without sharing evidence.
    const lateTerminal = { ...unrelatedTerminal, observedAt: 950 };
    const mixed = [lateTerminal];
    expect(
      match(
        [
          { message, observedAt: 600 },
          { message, observedAt: 960 },
        ],
        {},
        mixed,
      ),
    ).toEqual([message, message]);
    expect(mixed).toEqual([]);
  });

  test("the strict browser ledger bounds native HTTP/1 stream seams by URL, cause, and time", () => {
    const boundedLiveUrl = `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/live-events/stream?transport=http1-bounded`;
    expect(isBoundedHttp1StreamRequest("GET", boundedLiveUrl)).toBe(true);
    expect(
      isBoundedHttp1StreamRequest(
        "GET",
        `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/sessions/00000000-0000-0000-0000-000000000002/events/stream?after=4&transport=http1-bounded`,
      ),
    ).toBe(true);
    expect(isBoundedHttp1StreamRequest("POST", boundedLiveUrl)).toBe(false);
    expect(isBoundedHttp1StreamRequest("GET", boundedLiveUrl.replace("http1-bounded", "h2"))).toBe(
      false,
    );
    expect(
      isBoundedHttp1StreamRequest(
        "GET",
        `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001?transport=http1-bounded`,
      ),
    ).toBe(false);
    const expected = {
      failedAt: 11_100,
      failure: "net::ERR_ABORTED",
      method: "GET",
      startedAt: 100,
      url: boundedLiveUrl,
    };
    expect(isExpectedBoundedHttp1NativeSeam(expected)).toBe(true);
    expect(isExpectedBoundedHttp1NativeSeam({ ...expected, failedAt: 10_099 })).toBe(false);
    expect(isExpectedBoundedHttp1NativeSeam({ ...expected, failedAt: 15_101 })).toBe(false);
    expect(
      isExpectedBoundedHttp1NativeSeam({
        ...expected,
        failure: "net::ERR_CONNECTION_RESET",
      }),
    ).toBe(false);
    expect(
      isExpectedBoundedHttp1NativeSeam({
        ...expected,
        failure: "cancelled: connection reset",
      }),
    ).toBe(false);
    expect(
      isExpectedBoundedHttp1NativeSeam({
        ...expected,
        failure: "canceled: transport failure",
      }),
    ).toBe(false);
    expect(
      isExpectedBoundedHttp1NativeSeam({
        ...expected,
        url: `${publicOrigin}/v1/workspaces?transport=http1-bounded`,
      }),
    ).toBe(false);
    expect(
      isExpectedBoundedHttp1NativeSeam({
        ...expected,
        url: `${publicOrigin}/v1/workspaces/00000000-0000-0000-0000-000000000001/live-events/stream`,
      }),
    ).toBe(false);

    const logoutAllFence = {
      actorEpoch: "old-actor",
      dispatchPhase: "logout-all-response-loss-replay",
      endedAt: 220,
      method: "GET",
      pathname: "/v1/workspaces/00000000-0000-0000-0000-000000000001/sessions",
      responsePhase: "logout-all-response-loss-replay",
      search: "",
      startedAt: 100,
      status: 401,
    } satisfies BrowserProblems["actorFenceResponses"][number];
    const logoutAllFenceInput = {
      acceptedAt: 200,
      actorEpoch: "old-actor",
      settledAt: 300,
      workspaceId: "00000000-0000-0000-0000-000000000001",
    };
    expect(logoutAllActorFenceResponseProblem(logoutAllFence, logoutAllFenceInput)).toBeNull();
    expect(
      logoutAllActorFenceResponseProblem(
        {
          ...logoutAllFence,
          pathname: "/v1/workspaces/00000000-0000-0000-0000-000000000001/live-events/stream",
          search: "?controlAfter=12&interactionAfter=34&transport=http1-bounded",
        },
        logoutAllFenceInput,
      ),
    ).toBeNull();
    for (const search of [
      "?view=page&limit=50&parentSessionId=null",
      "?view=page&limit=50&parentSessionId=null&archivedOnly=true",
      "?view=page&limit=1&pinsOnly=true",
      "?pinsOnly=true&limit=1&view=page",
    ]) {
      expect(
        logoutAllActorFenceResponseProblem({ ...logoutAllFence, search }, logoutAllFenceInput),
      ).toBeNull();
    }
    for (const invalid of [
      { ...logoutAllFence, actorEpoch: "new-actor" },
      { ...logoutAllFence, dispatchPhase: "signed-out-settled" },
      { ...logoutAllFence, responsePhase: "signed-out-settled" },
      { ...logoutAllFence, method: "POST" },
      { ...logoutAllFence, pathname: "/v1/workspaces" },
      { ...logoutAllFence, search: "?view=page" },
      { ...logoutAllFence, search: "?view=page&limit=25&parentSessionId=null" },
      {
        ...logoutAllFence,
        search: "?view=page&limit=50&parentSessionId=null&archivedOnly=false",
      },
      {
        ...logoutAllFence,
        search: "?view=page&limit=50&parentSessionId=null&cursor=opaque",
      },
      {
        ...logoutAllFence,
        search: "?view=page&limit=50&parentSessionId=null&search=tenant",
      },
      {
        ...logoutAllFence,
        search: "?view=page&view=page&limit=50&parentSessionId=null",
      },
      {
        ...logoutAllFence,
        pathname: "/v1/workspaces/00000000-0000-0000-0000-000000000001/live-events/stream",
        search: "?transport=h2",
      },
      {
        ...logoutAllFence,
        pathname: "/v1/workspaces/00000000-0000-0000-0000-000000000001/live-events/stream",
        search: "?controlAfter=12&interactionAfter=34&transport=http1-bounded&transport=h2",
      },
      {
        ...logoutAllFence,
        pathname: "/v1/workspaces/00000000-0000-0000-0000-000000000001/live-events/stream",
        search: "?controlAfter=12&interactionAfter=34&transport=http1-bounded&unexpected=1",
      },
      {
        ...logoutAllFence,
        pathname: "/v1/workspaces/00000000-0000-0000-0000-000000000001/live-events/stream",
        search: "?controlAfter=012&interactionAfter=34&transport=http1-bounded",
      },
      {
        ...logoutAllFence,
        pathname: "/v1/workspaces/00000000-0000-0000-0000-000000000002/live-events/stream",
        search: "?controlAfter=12&interactionAfter=34&transport=http1-bounded",
      },
      { ...logoutAllFence, status: 403 },
      { ...logoutAllFence, endedAt: 199 },
      { ...logoutAllFence, endedAt: 301 },
      { ...logoutAllFence, startedAt: 301, endedAt: 302 },
    ]) {
      expect(logoutAllActorFenceResponseProblem(invalid, logoutAllFenceInput)).toContain(
        "unexpected logout-all actor fence",
      );
    }
  });

  test("the strict browser ledger attributes reads a reload took down before reporting it, and nothing else", async () => {
    // WebKit always, and Firefox usually, reports that a reload cancelled the
    // outgoing document's in-flight read before Playwright delivers the
    // reload's document request. Chromium reports neither.
    const held: Array<() => void> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname.startsWith("/v1/held")) {
          const { promise, resolve } = Promise.withResolvers<Response>();
          held.push(() => resolve(new Response("late fixture response")));
          return promise;
        }
        return new Response("<!doctype html><title>Document ledger fixture</title>", {
          headers: { "content-type": "text/html" },
        });
      },
    });
    const origin = `http://127.0.0.1:${server.port}`;
    const engine = requestedEngine as EngineName;
    const browser = await launchAccountBrowser(engine);
    try {
      const reloaded = await browser.newPage();
      const reloadedProblems = observeBrowser(reloaded);
      setBrowserPhase(reloadedProblems, "document-ledger-fixture");
      await reloaded.goto(`${origin}/workspace`);
      const reloads = 5;
      for (let iteration = 0; iteration < reloads; iteration += 1) {
        const dispatched = held.length;
        await reloaded.evaluate(() => void fetch("/v1/held").catch(() => undefined));
        while (held.length === dispatched) await Bun.sleep(5);
        await reloaded.reload({ waitUntil: "domcontentloaded" });
      }
      await reloaded.evaluate(() => undefined);
      await expectNoBrowserProblems(reloadedProblems);
      const attributed = reloadedProblems.retirementChecks
        .map((check) => JSON.parse(check) as { pathname: string; result: string })
        .filter(({ pathname }) => pathname === "/v1/held");
      expect(attributed).toEqual(
        Array.from({ length: engine === "chromium" ? 0 : reloads }, () => ({
          dispatchPhase: "document-ledger-fixture",
          failure: expect.any(String),
          method: "GET",
          pathname: "/v1/held",
          responsePhase: "document-ledger-fixture",
          result: "cancelled-with-replaced-document",
        })),
      );

      // A cancellation no navigation explains remains a strict failure.
      const aborted = await browser.newPage();
      const abortedProblems = observeBrowser(aborted);
      setBrowserPhase(abortedProblems, "document-ledger-fixture");
      await aborted.goto(`${origin}/workspace`);
      const dispatched = held.length;
      await aborted.evaluate(() => {
        const controller = new AbortController();
        (window as { abortHeldRead?: () => void }).abortHeldRead = () => controller.abort();
        void fetch("/v1/held-aborted", { signal: controller.signal }).catch(() => undefined);
      });
      while (held.length === dispatched) await Bun.sleep(5);
      const failed = aborted.waitForEvent("requestfailed");
      await aborted.evaluate(() => (window as { abortHeldRead?: () => void }).abortHeldRead?.());
      await failed;
      await settlePendingRequestFailureChecks(abortedProblems);
      expect(abortedProblems.failedRequests).toEqual([
        expect.stringMatching(
          new RegExp(
            `^\\[dispatch=document-ledger-fixture; actor=missing; response=document-ledger-fixture\\] GET ${origin.replaceAll(".", "\\.")}/v1/held-aborted: `,
            "u",
          ),
        ),
      ]);
    } finally {
      for (const release of held) release();
      await browser.close();
      await server.stop(true);
    }
  }, 60_000);

  test("repeated finite review reads finish without native transport cancellation", async () => {
    const reviewAccount = await createActualUser({
      displayName: "Review Reader",
      email: `review-reader-${RUN_ID}@example.test`,
    });
    const browser = await launchAccountBrowser(requestedEngine as EngineName);
    let diagnostics: ReturnType<typeof createFiniteReviewReadDiagnostics> | undefined;
    try {
      const page = await browser.newPage();
      const problems = observeBrowser(page);
      diagnostics = createFiniteReviewReadDiagnostics(page);
      await diagnostics.install();
      diagnostics.mark(null, "sign-in");
      setBrowserPhase(problems, "primary-set-sign-in");
      await signIn(page, reviewAccount);
      await waitForFiniteReadQuiescence(problems);
      setBrowserPhase(problems, "stable-finite-review-reads");
      // Exercise repeated real SDK reads in a stable document. Each iteration
      // must reach a native terminal before another poll; no routing, fetch
      // replacement, navigation, or cancellation exemption is involved.
      for (let i = 0; i < 100; i++) {
        diagnostics.mark(i, "response-wait");
        const pending = page.waitForResponse((response) =>
          response.url().endsWith("/knowledge/entries/search"),
        );
        await page.evaluate((iteration) => {
          (
            window as FiniteReviewDiagnosticsWindow
          ).__opengeniFiniteReviewReadDiagnostics?.markIteration(iteration);
          return window.dispatchEvent(new Event("opengeni:knowledge-review-updated"));
        }, i);
        const response = await pending;
        diagnostics.mark(i, "response-assertion");
        expect(response.status()).toBe(200);
        diagnostics.mark(i, "quiescence");
        await waitForFiniteReadQuiescence(problems);
      }
      diagnostics.mark(null, "browser-assertion");
      await expectNoBrowserProblems(problems);
    } catch (error) {
      if (diagnostics) await diagnostics.rethrowFailure(error);
      throw error;
    } finally {
      await browser.close();
    }
  }, 180_000);

  test("real users add, race, switch, re-authenticate, deep-link, and revoke without stale tenant state", async () => {
    if (!owned) throw new Error("database fixture unavailable");
    const engine = requestedEngine as EngineName;
    const browser = await launchAccountBrowser(engine);
    const context = await browser.newContext({
      viewport: { width: 1440, height: 960 },
    });
    // Keep the independent account set out of the shared-tab journey's native
    // connection pool, as for responsive evidence. The two racing tabs still
    // share one context and browser; no request assertions are relaxed.
    const independentBrowser = await launchAccountBrowser(engine);
    const otherBrowserSet = await independentBrowser.newContext({
      viewport: { width: 1024, height: 768 },
    });
    const page = await context.newPage();
    const secondTab = await context.newPage();
    const otherPage = await otherBrowserSet.newPage();
    const pageProblems = observeBrowser(page);
    let capabilityResumeObserver: Awaited<ReturnType<typeof observeCapabilityResume>> | undefined;
    let reloadCapabilityObserver: ReturnType<typeof observeReloadCapabilities> | undefined;
    let capabilityResumeEvidence: CapabilityResumeEvidence | undefined;
    let capabilityMatcherEvidence: ReturnType<typeof capabilityMatcherDiagnostics> | undefined;
    const consumedCapabilityResumeRequests = new Set<string>();
    const draftRequests: Array<{ method: string; pathname: string }> = [];
    page.on("request", (request) => {
      const pathname = new URL(request.url()).pathname;
      if (pathname.endsWith("/new-session-draft")) {
        draftRequests.push({ method: request.method(), pathname });
      }
    });
    const secondTabProblems = observeBrowser(secondTab);
    const otherProblems = observeBrowser(otherPage);

    try {
      setBrowserPhase(otherProblems, "independent-set-sign-in");
      await signIn(otherPage, beta);
      // A sign-in is not settled merely because its account trigger mounted:
      // the routed tree can still be finishing actor-owned finite bootstrap
      // reads. Prove each sequential bootstrap independently before starting
      // the next browser set, without exempting any cancellation or failure.
      await waitForFiniteReadQuiescence(otherProblems);
      await expectNoBrowserProblems(otherProblems);
      setBrowserPhase(pageProblems, "primary-set-sign-in");
      await signIn(page, alpha);
      await waitForFiniteReadQuiescence(pageProblems);
      await expectNoBrowserProblems(pageProblems);
      await expectActiveAccountAnnouncement(page, alpha);
      setBrowserPhase(secondTabProblems, "second-tab-bootstrap");
      await secondTab.goto(`${publicOrigin}/workspaces/${alpha.workspaceId}`, {
        waitUntil: "domcontentloaded",
      });
      await accountMenuTrigger(secondTab, alpha.displayName).waitFor();
      // Loading a full document in the shared browser set is a distinct
      // bootstrap boundary. Both tabs must be finite-read quiescent and clean
      // before the deliberate cross-tab actor races begin below.
      await waitForFiniteReadQuiescenceAcross([pageProblems, secondTabProblems]);
      await expectNoBrowserProblems(pageProblems);
      await expectNoBrowserProblems(secondTabProblems);

      setBrowserPhase(pageProblems, "add-response-loss-replay");
      const betaProviderSessionsBeforeReplay = await authSessionCount(beta.email);
      await addOrReauth(page, alpha, beta, "add");
      let projection = await sessionSet(page);
      expect(projection.slots).toHaveLength(2);
      expect(
        projection.slots.find((slot) => slot.id === projection.selectedSlotId)?.displayName,
      ).toBe(alpha.displayName);
      expect(await authSessionCount(beta.email)).toBe(betaProviderSessionsBeforeReplay + 1);

      // Wait until the React projection has incorporated the added slot before
      // exercising focus ownership. The authoritative GET above can lead the
      // cross-tab projection broadcast by one task.
      await waitForFiniteReadQuiescence(pageProblems);
      const settledMenu = await openAccountMenu(page, alpha.displayName);
      await settledMenu.getByRole("menuitem", { name: new RegExp(beta.displayName) }).waitFor();
      const trigger = accountMenuTrigger(page, alpha.displayName);
      await page.keyboard.press("Escape");
      await settledMenu.waitFor({ state: "detached" });
      await trigger.focus();
      await page.waitForFunction(
        (label) => document.activeElement?.getAttribute("aria-label") === label,
        `Account menu. ${alpha.displayName} is active.`,
      );
      await page.keyboard.press("Enter");
      const keyboardMenu = page
        .locator('[data-slot="dropdown-menu-content"][data-state="open"]')
        .filter({ hasText: "Browser accounts" });
      await keyboardMenu.getByRole("menuitem").first().waitFor();
      expect(await keyboardMenu.getByRole("menuitem").count()).toBeGreaterThan(0);
      await page.waitForFunction(() =>
        [...document.querySelectorAll('[data-slot="dropdown-menu-content"]')].some(
          (menu) =>
            menu.textContent?.includes("Browser accounts") && menu.contains(document.activeElement),
        ),
      );
      await page.keyboard.press("ArrowDown");
      await page.waitForFunction(() =>
        [...document.querySelectorAll('[data-slot="dropdown-menu-content"]')].some(
          (menu) =>
            menu.textContent?.includes("Browser accounts") && menu.contains(document.activeElement),
        ),
      );
      expect(
        await page.evaluate(() => document.activeElement?.getAttribute("role") === "menuitem"),
      ).toBe(true);
      await page.keyboard.press("Escape");
      await page.waitForFunction(
        (label) => document.activeElement?.getAttribute("aria-label") === label,
        `Account menu. ${alpha.displayName} is active.`,
      );
      expect(await trigger.evaluate((element) => element === document.activeElement)).toBe(true);

      if (engine === "chromium") {
        setBrowserPhase(pageProblems, "responsive-accessibility-evidence");
        await captureResponsiveEvidence(context, engine);
      }

      // Responsive/focus work can let a background POST search start after the
      // earlier bootstrap checkpoint. POSTs retain actor mutation leases even
      // for read-only search, so that unrelated request can correctly reject
      // BOTH selects. Establish the intended two-mutation race precondition
      // again; keep both selects concurrent and the one-winner assertion exact.
      await waitForFiniteReadQuiescenceAcross([pageProblems, secondTabProblems]);

      const stopRaceAuthorityObservation = await Promise.all(
        [page, secondTab].map((observedPage) =>
          observeChromiumNeutralSessionSetRequestAuthority(observedPage, publicOrigin),
        ),
      );
      setBrowserPhase(pageProblems, "cross-tab-select-race");
      setBrowserPhase(secondTabProblems, "cross-tab-select-race");
      projection = await sessionSet(page);
      const betaSlot = projection.slots.find((slot) => slot.displayName === beta.displayName);
      if (!betaSlot) throw new Error("Beta slot missing after add");
      const authority = (await context.cookies(publicOrigin)).find(
        (cookie) => cookie.name === MANAGED_AUTH_SESSION_SET_COOKIE,
      )?.value;
      if (!authority || !client) throw new Error("selection race authority unavailable");
      const scope: SelectionRaceSearchScope = {
        authorityHash: managedAuthSha256(authority),
        actorEpoch: projection.actorEpoch,
        pathname: `/v1/workspaces/${alpha.workspaceId}/knowledge/entries/search`,
      };
      // The CI double-409 was truthful: a search held this exact actor's lease.
      // Reproduce that denial through canonical restricted-role lease routines;
      // failed selects must neither advance the actor nor change the selection.
      const companionRequestId = crypto.randomUUID();
      await acquireManagedAuthActorMutationLease(client.db, {
        authorityHash: scope.authorityHash,
        actorEpoch: scope.actorEpoch,
        requestId: companionRequestId,
        leaseSeconds: 30,
      });
      try {
        const blocked = await Promise.all([
          raceSelect(page, projection, betaSlot.id),
          raceSelect(secondTab, projection, betaSlot.id),
        ]);
        expect(blocked.map(({ status, managedAuthCode }) => ({ status, managedAuthCode }))).toEqual(
          [
            { status: 409, managedAuthCode: "actor_mutation_in_flight" },
            { status: 409, managedAuthCode: "actor_mutation_in_flight" },
          ],
        );
        expect(sanitizeRaceProjection(await sessionSet(page))).toEqual(
          sanitizeRaceProjection(projection),
        );
      } finally {
        expect(
          await releaseManagedAuthActorMutationLease(client.db, {
            authorityHash: scope.authorityHash,
            requestId: companionRequestId,
          }),
        ).toBe(true);
      }
      const { raced, pageProjection } = await withSelectionRaceSearchBoundary(scope, async () => {
        const [primaryProjection, companionProjection] = await Promise.all([
          sessionSet(page),
          sessionSet(secondTab),
        ]);
        expect(primaryProjection.actorEpoch).toBe(scope.actorEpoch);
        expect(companionProjection.actorEpoch).toBe(scope.actorEpoch);
        selectAdmissionDiagnostics.length = 0;
        const results = await Promise.all([
          raceSelect(page, primaryProjection, betaSlot.id),
          raceSelect(secondTab, companionProjection, betaSlot.id),
        ]);
        return { raced: results, pageProjection: primaryProjection };
      });
      const racedStatuses = raced.map(({ status }) => status).sort();
      if (racedStatuses[0] !== 200 || racedStatuses[1] !== 409) {
        const currentProjections = await Promise.all(
          [page, secondTab].map(async (observedPage) => {
            try {
              const current = await sessionSet(observedPage);
              return sanitizeRaceProjection(current);
            } catch {
              return { unavailable: true };
            }
          }),
        );
        console.error(
          "Account selection race diagnostics",
          JSON.stringify({ raced, admissions: selectAdmissionDiagnostics, currentProjections }),
        );
      }
      expect(racedStatuses).toEqual([200, 409]);
      pageProblems.crossTabReloadStartedAt = performance.now();
      secondTabProblems.crossTabReloadStartedAt = pageProblems.crossTabReloadStartedAt;
      await Promise.all([
        page.reload({ waitUntil: "domcontentloaded" }),
        secondTab.reload({ waitUntil: "domcontentloaded" }),
      ]);
      await Promise.all([
        accountMenuTrigger(page, beta.displayName).waitFor(),
        accountMenuTrigger(secondTab, beta.displayName).waitFor(),
      ]);
      await expectActiveAccountAnnouncement(page, beta);
      expect(page.url()).toContain(beta.workspaceId);
      expect(secondTab.url()).toContain(beta.workspaceId);
      const racedSelectionSettledAt = performance.now();
      const racedSelectAcceptedAt = actorMutationAcceptances
        .filter(({ path }) => path === "/v1/auth/session-set/select")
        .at(-1)?.acceptedAt;
      if (racedSelectAcceptedAt === undefined) {
        throw new Error(
          "successful raced select acceptance timestamp was not observed at the edge",
        );
      }
      for (const [observedPage, observedProblems] of [
        [page, pageProblems],
        [secondTab, secondTabProblems],
      ] as const) {
        await expectAndConsumeActorTransitionResponse(observedPage, observedProblems, {
          acceptedAt: racedSelectAcceptedAt,
          actorEpoch: pageProjection.actorEpoch,
          method: "GET",
          pathname: `/v1/workspaces/${alpha.workspaceId}/live-events/stream`,
          phase: "cross-tab-select-race",
          status: 409,
          statusLabel: "Conflict",
          workspaceId: alpha.workspaceId,
          timing: {
            kind: "direct-race-fence",
            settledAt: racedSelectionSettledAt,
          },
          allowedConsoleErrors:
            engine === "chromium"
              ? [
                  `[cross-tab-select-race] Failed to load resource: net::ERR_CONNECTION_RESET @ /v1/workspaces/${alpha.workspaceId}/live-events/stream`,
                ]
              : [],
          allowedPageErrors:
            engine === "firefox"
              ? () =>
                  firefoxLiveEventsAbortPageErrorsForValidatedRace(observedProblems, {
                    acceptedAt: racedSelectAcceptedAt,
                    pathname: `/v1/workspaces/${alpha.workspaceId}/live-events/stream`,
                    phase: "cross-tab-select-race",
                    settledAt: racedSelectionSettledAt,
                  })
              : engine === "webkit"
                ? () =>
                    webKitLiveEventsPageErrorsForValidatedRace(observedProblems, engine, {
                      acceptedAt: racedSelectAcceptedAt,
                      origin: publicOrigin,
                      pathname: `/v1/workspaces/${alpha.workspaceId}/live-events/stream`,
                      settledAt: racedSelectionSettledAt,
                    })
                : undefined,
        });
      }
      const racedSelectionAcceptance = actorMutationAcceptances
        .filter(({ path }) => path === "/v1/auth/session-set/select")
        .at(-1);
      if (!racedSelectionAcceptance?.actorEpoch) {
        throw new Error("raced selection did not expose its accepted actor epoch");
      }
      await Promise.all([
        retirePendingReadsAfterConfirmedActorTransition(page, pageProblems, {
          confirmedActorEpoch: racedSelectionAcceptance.actorEpoch,
          confirmedAt: racedSelectionSettledAt,
          oldWorkspaceId: alpha.workspaceId,
        }),
        retirePendingReadsAfterConfirmedActorTransition(secondTab, secondTabProblems, {
          confirmedActorEpoch: racedSelectionAcceptance.actorEpoch,
          confirmedAt: racedSelectionSettledAt,
          oldWorkspaceId: alpha.workspaceId,
        }),
      ]);
      await Promise.all(stopRaceAuthorityObservation.map((stop) => stop()));

      setBrowserPhase(pageProblems, "late-old-epoch-setup-beta-to-alpha");
      setBrowserPhase(secondTabProblems, "late-old-epoch-setup-beta-to-alpha");
      await selectAccount(page, beta, alpha);
      await accountMenuTrigger(secondTab, alpha.displayName).waitFor({
        timeout: 30_000,
      });
      const confirmedAlphaAt = performance.now();
      const alphaSelectionAcceptance = actorMutationAcceptances
        .filter(({ path }) => path === "/v1/auth/session-set/select")
        .at(-1);
      if (!alphaSelectionAcceptance?.actorEpoch) {
        throw new Error("alpha selection did not expose its accepted actor epoch");
      }
      await Promise.all([
        retirePendingReadsAfterConfirmedActorTransition(page, pageProblems, {
          confirmedActorEpoch: alphaSelectionAcceptance.actorEpoch,
          confirmedAt: confirmedAlphaAt,
          oldWorkspaceId: beta.workspaceId,
        }),
        retirePendingReadsAfterConfirmedActorTransition(secondTab, secondTabProblems, {
          confirmedActorEpoch: alphaSelectionAcceptance.actorEpoch,
          confirmedAt: confirmedAlphaAt,
          oldWorkspaceId: beta.workspaceId,
        }),
      ]);
      await waitForFiniteReadQuiescenceAcross([pageProblems, secondTabProblems]);
      const oldProjection = await sessionSet(secondTab);
      const delay = await delayedWorkspaceResponse(secondTab, oldProjection.actorEpoch);
      const companionDiagnostics = createAccountReadDiagnostics();
      companionReadDiagnostics = { page: secondTab, ledger: companionDiagnostics };
      let reloadOutcome = "pending";
      const reload = secondTab.reload({ waitUntil: "domcontentloaded" }).then(
        (response) => {
          reloadOutcome = `domcontentloaded (HTTP ${response?.status() ?? "no response"})`;
          return response;
        },
        (error: unknown) => {
          reloadOutcome = `rejected: ${String(error)}`;
          return null;
        },
      );
      try {
        const intentionallyHeldRequest = await delay.intercepted;
        companionDiagnostics.markHeld(intentionallyHeldRequest);
        await waitForCompanionFiniteReadQuiescence(secondTabProblems, intentionallyHeldRequest);
      } catch (cause) {
        throw new Error(
          `companion read lifecycle evidence: ${JSON.stringify(companionDiagnostics.snapshot())}`,
          { cause },
        );
      } finally {
        companionReadDiagnostics = null;
      }
      setBrowserPhase(pageProblems, "late-old-epoch-alpha-to-beta");
      setBrowserPhase(secondTabProblems, "late-old-epoch-alpha-to-beta");
      await selectAccount(page, alpha, beta);
      setBrowserPhase(pageProblems, "late-old-epoch-primary-settled-before-old-release");
      setBrowserPhase(secondTabProblems, "late-old-epoch-primary-settled-before-old-release");
      delay.release();
      await reload;
      await delay.dispose();
      try {
        await accountMenuTrigger(secondTab, beta.displayName).waitFor({
          timeout: 30_000,
        });
      } catch (failure) {
        await captureAccountConvergenceFailure({
          page: secondTab,
          problems: secondTabProblems,
          engine,
          reloadOutcome,
          failure,
        }).catch((error: unknown) =>
          console.error("Account convergence evidence unavailable:", String(error)),
        );
        throw failure;
      }
      const confirmedTabBetaAfterDelayAt = performance.now();
      const betaSelectionAcceptance = actorMutationAcceptances
        .filter(({ path }) => path === "/v1/auth/session-set/select")
        .at(-1);
      if (!betaSelectionAcceptance?.actorEpoch) {
        throw new Error("beta selection did not expose its accepted actor epoch");
      }
      await retirePendingReadsAfterConfirmedActorTransition(secondTab, secondTabProblems, {
        confirmedActorEpoch: betaSelectionAcceptance.actorEpoch,
        confirmedAt: confirmedTabBetaAfterDelayAt,
        oldWorkspaceId: alpha.workspaceId,
      });
      expect(secondTab.url()).toContain(beta.workspaceId);
      expect(secondTab.url()).not.toContain(alpha.workspaceId);

      setBrowserPhase(pageProblems, "cross-slot-deep-link");
      // Engineering onboarding lands on Get started. The draft visibility
      // race below needs the new-chat page mounted across the account switch.
      await waitForFiniteReadQuiescence(pageProblems);
      await page.goto(`${publicOrigin}/workspaces/${beta.workspaceId}/sessions`, {
        waitUntil: "domcontentloaded",
      });
      await accountMenuTrigger(page, beta.displayName).waitFor();
      await waitForFiniteReadQuiescence(pageProblems);
      const draftRequestStart = draftRequests.length;
      const targetDraftPath = `/v1/workspaces/${alpha.workspaceId}/new-session-draft`;
      const targetDraftRequests = () =>
        draftRequests
          .slice(draftRequestStart)
          .filter(({ pathname }) => pathname === targetDraftPath);
      const capabilityUrl = `**/v1/workspaces/${alpha.workspaceId}/session-tenancy/capabilities`;
      let releaseCapabilities!: () => void;
      const capabilitiesReleased = new Promise<void>((resolve) => {
        releaseCapabilities = resolve;
      });
      let capabilitiesIntercepted!: () => void;
      const capabilitiesPending = new Promise<void>((resolve) => {
        capabilitiesIntercepted = resolve;
      });
      const holdCapabilities = async (route: Route) => {
        capabilitiesIntercepted();
        await capabilitiesReleased;
        await route.continue();
      };
      await page.route(capabilityUrl, holdCapabilities);
      try {
        await selectAccount(page, beta, alpha);
        await capabilitiesPending;
        // Deliberately outlast the autosave debounce while visibility is unknown.
        // Hydrating early would acknowledge a temporary workspace-visible value,
        // then autosave the passive Personal projection as a user edit.
        await page.waitForTimeout(600);
        expect(targetDraftRequests()).toEqual([]);
        const hydrated = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === targetDraftPath &&
            response.request().method() === "GET" &&
            response.status() === 200,
        );
        releaseCapabilities();
        await hydrated;
      } finally {
        releaseCapabilities();
        await page.unroute(capabilityUrl, holdCapabilities);
      }
      await waitForFiniteReadQuiescence(pageProblems);
      await page.waitForTimeout(600);
      expect(targetDraftRequests().filter(({ method }) => method !== "GET")).toEqual([]);
      await page.goto(`${publicOrigin}/sessions/${beta.sessionId}`, {
        waitUntil: "domcontentloaded",
      });
      await page.getByRole("heading", { name: "Open with another account" }).waitFor();
      expect(await page.getByText(beta.displayName, { exact: false }).count()).toBeGreaterThan(0);
      expect(await page.getByText(beta.email, { exact: false }).count()).toBeGreaterThan(0);
      expect(await page.getByText("Account Beta Organization", { exact: false }).count()).toBe(0);
      await page.getByRole("button", { name: `Open as ${beta.displayName}` }).click();
      await accountMenuTrigger(page, beta.displayName).waitFor({
        timeout: 30_000,
      });
      const deepLinkSelectionSettledAt = performance.now();
      const deepLinkSelectionAcceptance = actorMutationAcceptances
        .filter(({ path }) => path === "/v1/auth/session-set/select")
        .at(-1);
      if (!deepLinkSelectionAcceptance?.actorEpoch) {
        throw new Error("deep-link selection did not expose its accepted actor epoch");
      }
      await retirePendingReadsAfterConfirmedActorTransition(page, pageProblems, {
        confirmedActorEpoch: deepLinkSelectionAcceptance.actorEpoch,
        confirmedAt: deepLinkSelectionSettledAt,
        oldWorkspaceId: alpha.workspaceId,
      });
      await waitForFiniteReadQuiescence(pageProblems);
      await expectAndConsumeConsoleErrors(
        page,
        pageProblems,
        [
          `[cross-slot-deep-link] Failed to load resource: the server responded with a status of 404 (Not Found) @ /v1/workspaces/${alpha.workspaceId}/sessions/${beta.sessionId}`,
          `[cross-slot-deep-link] Failed to load resource: the server responded with a status of 404 (Not Found) @ /v1/workspaces/${beta.workspaceId}/sessions/${beta.sessionId}/stream-capabilities`,
          `[cross-slot-deep-link] Failed to load resource: the server responded with a status of 503 (Service Unavailable) @ /v1/workspaces/${beta.workspaceId}/editable-artifacts`,
          // Only these exact post-selection fail-closed endpoints get a
          // second receipt budget during the account transition.
          `[cross-slot-deep-link] Failed to load resource: the server responded with a status of 404 (Not Found) @ /v1/workspaces/${beta.workspaceId}/sessions/${beta.sessionId}/stream-capabilities`,
          `[cross-slot-deep-link] Failed to load resource: the server responded with a status of 503 (Service Unavailable) @ /v1/workspaces/${beta.workspaceId}/editable-artifacts`,
          `[cross-slot-deep-link] Failed to load resource: the server responded with a status of 403 (Forbidden) @ /v1/workspaces/${beta.workspaceId}/sessions/${beta.sessionId}/attention`,
        ],
        engine === "chromium" || engine === "webkit"
          ? [
              `[cross-slot-deep-link] Failed to load resource: the server responded with a status of 404 (Not Found) @ /v1/workspaces/${alpha.workspaceId}/sessions/${beta.sessionId}`,
            ]
          : [],
      );

      setBrowserPhase(pageProblems, "slot-revocation-reauthentication");
      const projectionBeforeSlotRevocation = await sessionSet(page);
      const alphaSlot = projectionBeforeSlotRevocation.slots.find(
        (slot) => slot.displayName === alpha.displayName,
      );
      if (!alphaSlot) throw new Error("Alpha slot missing before re-authentication");
      await owned.admin`
        delete from auth_sessions where id = (
          select auth_session_id from managed_auth_login_slots where id = ${alphaSlot.id}
        )`;
      const resumeCapabilityUrl = `${publicOrigin}/v1/workspaces/${beta.workspaceId}/sessions/${beta.sessionId}/stream-capabilities`;
      // Firefox does not emit these native HTTP console errors. Preserve its
      // existing strict ledgers; this barrier joins Chromium/WebKit delivery.
      if (engine !== "firefox") {
        reloadCapabilityObserver = observeReloadCapabilities(page, {
          url: resumeCapabilityUrl,
          actorEpoch: projectionBeforeSlotRevocation.actorEpoch,
          actorEpochHeader: MANAGED_AUTH_ACTOR_EPOCH_HEADER,
          phase: () => pageProblems.phase,
        });
      }
      await page.reload({ waitUntil: "domcontentloaded" });
      await accountMenuTrigger(page, beta.displayName).waitFor();
      // A replacement document and a later re-authentication are separate
      // mounts. Consume the exact denied metadata reads from the reload now,
      // rather than accumulating both transitions in one allowance window.
      await expectAndConsumeConsoleErrors(
        page,
        pageProblems,
        async () => {
          await reloadCapabilityObserver?.wait();
          return [
            `[slot-revocation-reauthentication] Failed to load resource: the server responded with a status of 404 (Not Found) @ /v1/workspaces/${beta.workspaceId}/sessions/${beta.sessionId}/stream-capabilities`,
            `[slot-revocation-reauthentication] Failed to load resource: the server responded with a status of 503 (Service Unavailable) @ /v1/workspaces/${beta.workspaceId}/editable-artifacts`,
            `[slot-revocation-reauthentication] Failed to load resource: the server responded with a status of 503 (Service Unavailable) @ /v1/workspaces/${beta.workspaceId}/editable-artifacts`,
            `[slot-revocation-reauthentication] Failed to load resource: the server responded with a status of 403 (Forbidden) @ /v1/workspaces/${beta.workspaceId}/sessions/${beta.sessionId}/attention`,
          ];
        },
        [],
      );
      reloadCapabilityObserver?.dispose();
      pageProblems.capabilityDiagnostics.boundary(pageProblems.phase, "resume-arm-begin");
      capabilityResumeObserver = await observeCapabilityResume(page, {
        url: resumeCapabilityUrl,
        phase: () => pageProblems.phase,
        actorEpochHeader: MANAGED_AUTH_ACTOR_EPOCH_HEADER,
        hashAuthority: sessionSetAuthorityHash,
      });
      pageProblems.capabilityDiagnostics.boundary(pageProblems.phase, "resume-arm-end");
      const reauthMenu = await openAccountMenu(page, beta.displayName);
      const alphaReauthSlot = reauthMenu.getByRole("menuitem", {
        name: new RegExp(alpha.displayName),
      });
      expect(await alphaReauthSlot.innerText()).toContain("Re-authentication required");
      await page.keyboard.press("Escape");
      await addOrReauth(page, beta, alpha, "reauth");
      projection = await sessionSet(page);
      expect(projection.selectedSlotId).toBe(
        projection.slots.find((slot) => slot.displayName === beta.displayName)?.id,
      );
      expect(projection.slots.find((slot) => slot.displayName === alpha.displayName)?.state).toBe(
        "active",
      );
      await expectAndConsumeConsoleErrors(
        page,
        pageProblems,
        async () => {
          const authorityHash = sessionSetAuthorityHash(await browserCookieHeader(context));
          pageProblems.capabilityDiagnostics.boundary(pageProblems.phase, "resume-seal-begin");
          const evidence = await capabilityResumeObserver!.finish();
          pageProblems.capabilityDiagnostics.boundary(pageProblems.phase, "resume-seal-end");
          capabilityResumeEvidence = evidence;
          // A controlled resume reproduces this extra read in Chromium too.
          // Original CI causation remains unknown; only actual lifecycle and
          // authenticated request evidence can authorize this one extra error.
          const expectedResume = {
            url: resumeCapabilityUrl,
            actorEpoch: projection.actorEpoch,
            authorityHash,
            phase: pageProblems.phase,
          };
          capabilityMatcherEvidence = capabilityMatcherDiagnostics(
            expectedResume,
            evaluateCapabilityResumeRead(
              evidence,
              expectedResume,
              consumedCapabilityResumeRequests,
            ),
          );
          const resumedRequest = consumeCapabilityResumeRead(
            evidence,
            expectedResume,
            consumedCapabilityResumeRequests,
          );
          return [
            `[slot-revocation-reauthentication] Failed to load resource: the server responded with a status of 404 (Not Found) @ /v1/workspaces/${beta.workspaceId}/sessions/${beta.sessionId}/stream-capabilities`,
            `[slot-revocation-reauthentication] Failed to load resource: the server responded with a status of 404 (Not Found) @ /v1/workspaces/${beta.workspaceId}/sessions/${beta.sessionId}/stream-capabilities`,
            ...(resumedRequest !== null
              ? [
                  `[slot-revocation-reauthentication] Failed to load resource: the server responded with a status of 404 (Not Found) @ /v1/workspaces/${beta.workspaceId}/sessions/${beta.sessionId}/stream-capabilities`,
                ]
              : []),
            `[slot-revocation-reauthentication] Failed to load resource: the server responded with a status of 503 (Service Unavailable) @ /v1/workspaces/${beta.workspaceId}/editable-artifacts`,
            `[slot-revocation-reauthentication] Failed to load resource: the server responded with a status of 503 (Service Unavailable) @ /v1/workspaces/${beta.workspaceId}/editable-artifacts`,
            `[slot-revocation-reauthentication] Failed to load resource: the server responded with a status of 503 (Service Unavailable) @ /v1/workspaces/${beta.workspaceId}/editable-artifacts`,
            `[slot-revocation-reauthentication] Failed to load resource: the server responded with a status of 403 (Forbidden) @ /v1/workspaces/${beta.workspaceId}/sessions/${beta.sessionId}/attention`,
            `[slot-revocation-reauthentication] Failed to load resource: the server responded with a status of 403 (Forbidden) @ /v1/workspaces/${beta.workspaceId}/sessions/${beta.sessionId}/attention`,
            ...optionalWebKitReauthenticationReloadError(pageProblems, engine),
          ];
        },
        [],
      );
      await expectAndConsumePageErrors(
        page,
        pageProblems,
        () =>
          optionalWebKitAccessControlPageErrors(
            pageProblems,
            engine,
            "slot-revocation-reauthentication",
          ),
        [],
      );

      const projectionBeforeLogoutOne = projection;
      setBrowserPhase(pageProblems, "logout-one");
      await openAccountMenu(page, beta.displayName);
      await page.getByRole("menuitem", { name: new RegExp(alpha.displayName) }).hover();
      await page.getByRole("menuitem", { name: "Sign out this account" }).click();
      await page.getByRole("heading", { name: `Sign out ${alpha.displayName}?` }).waitFor();
      await page.getByRole("button", { name: "Sign out", exact: true }).click();
      await accountMenuTrigger(page, beta.displayName).waitFor();
      expect((await sessionSet(page)).slots.map((slot) => slot.displayName)).toEqual([
        beta.displayName,
      ]);
      const logoutOneAcceptedAt = actorMutationAcceptances
        .filter(({ path }) => path === "/v1/auth/session-set/logout-one")
        .at(-1)?.acceptedAt;
      if (logoutOneAcceptedAt === undefined) {
        throw new Error("logout-one acceptance timestamp was not observed at the edge");
      }
      await expectAndConsumeActorTransitionResponse(page, pageProblems, {
        acceptedAt: logoutOneAcceptedAt,
        actorEpoch: projectionBeforeLogoutOne.actorEpoch,
        method: "PUT",
        pathname: `/v1/workspaces/${beta.workspaceId}/sessions/${beta.sessionId}/attention`,
        phase: "logout-one",
        status: 403,
        statusLabel: "Forbidden",
      });

      setBrowserPhase(pageProblems, "csrf-fail-closed");
      const csrfFailure = await page.evaluate(
        async ({ contractHeader, contractRevision }) =>
          (
            await fetch("/v1/auth/session-set/logout-all", {
              method: "POST",
              credentials: "include",
              headers: {
                "content-type": "application/json",
                [contractHeader]: contractRevision,
              },
              body: JSON.stringify({
                operationId: crypto.randomUUID(),
                expectedGeneration: "1",
              }),
            })
          ).status,
        {
          contractHeader: MANAGED_AUTH_SESSION_SET_API_CONTRACT_HEADER,
          contractRevision: MANAGED_AUTH_SESSION_SET_API_CONTRACT_REVISION,
        },
      );
      expect(csrfFailure).toBe(403);

      const authorityBeforeLogoutAll = (await context.cookies(publicOrigin)).find(
        ({ name }) => name === "opengeni.session_set",
      )?.value;
      expect(authorityBeforeLogoutAll).toHaveLength(43);
      const projectionBeforeLogoutAll = await sessionSet(page);
      setBrowserPhase(pageProblems, "logout-all-response-loss-replay");
      setBrowserPhase(secondTabProblems, "logout-all-response-loss-replay");
      completionResponseLoss = {
        acceptedAt: null,
        attempts: 0,
        dropped: false,
        exactBodies: [],
        firstBody: null,
        path: "/v1/auth/session-set/logout-all",
        statuses: [],
      };
      await openAccountMenu(page, beta.displayName);
      await page.getByRole("menuitem", { name: "Sign out all browser accounts" }).click();
      await page.getByRole("heading", { name: "Sign out all browser accounts?" }).waitFor();
      await page.getByRole("button", { name: "Sign out all", exact: true }).click();
      try {
        await page.getByRole("heading", { name: "Sign in to Opengeni" }).waitFor({
          timeout: 30_000,
        });
      } catch (error) {
        const signedOutProjection = await sessionSet(page);
        throw new Error(
          `logout-all did not reach neutral sign-in: url=${page.url()} projection=${JSON.stringify({ actorEpoch: signedOutProjection.actorEpoch, generation: signedOutProjection.generation, selected: signedOutProjection.selectedSlotId !== null, slots: signedOutProjection.slots.map(({ displayName, state }) => ({ displayName, state })) })} body=${JSON.stringify((await page.locator("body").innerText()).slice(0, 2_000))}`,
          { cause: error },
        );
      }
      const logoutAllResponseLoss = completionResponseLoss
        ? {
            acceptedAt: completionResponseLoss.acceptedAt,
            attempts: completionResponseLoss.attempts,
            bodyCaptured: completionResponseLoss.firstBody !== null,
            dropped: completionResponseLoss.dropped,
            exactBodies: completionResponseLoss.exactBodies,
            statuses: completionResponseLoss.statuses,
          }
        : null;
      completionResponseLoss = null;
      expect(logoutAllResponseLoss).toEqual(
        expect.objectContaining({
          acceptedAt: expect.any(Number),
          attempts: 2,
          bodyCaptured: true,
          dropped: true,
          exactBodies: [true, true],
          statuses: [200, 200],
        }),
      );
      const terminalAttentionPath = `/v1/workspaces/${beta.workspaceId}/sessions/${beta.sessionId}/attention`;
      await expectAndConsumeActorTransitionResponse(page, pageProblems, {
        acceptedAt: logoutAllResponseLoss!.acceptedAt!,
        actorEpoch: projectionBeforeLogoutAll.actorEpoch,
        method: "PUT",
        pathname: terminalAttentionPath,
        phase: "logout-all-response-loss-replay",
        status: 403,
        statusLabel: "Forbidden",
      });
      const signedOutProjection = await sessionSet(page);
      expect(signedOutProjection).toEqual(
        expect.objectContaining({
          actorEpoch: "1",
          generation: "1",
          selectedSlotId: null,
          slots: [],
          state: "ready",
        }),
      );
      const authorityAfterLogoutAll = (await context.cookies(publicOrigin)).find(
        ({ name }) => name === "opengeni.session_set",
      )?.value;
      expect(authorityAfterLogoutAll).toHaveLength(43);
      expect(authorityAfterLogoutAll).not.toBe(authorityBeforeLogoutAll);
      await secondTab.getByRole("heading", { name: "Sign in to Opengeni" }).waitFor({
        timeout: 30_000,
      });
      const signedOutSecondTabProjection = await sessionSet(secondTab);
      expect(signedOutSecondTabProjection).toEqual(
        expect.objectContaining({
          actorEpoch: "1",
          generation: "1",
          selectedSlotId: null,
          slots: [],
          state: "ready",
        }),
      );
      const signedOutSecondTabUrl = new URL(secondTab.url());
      expect({
        hash: signedOutSecondTabUrl.hash,
        origin: signedOutSecondTabUrl.origin,
        pathname: signedOutSecondTabUrl.pathname,
        search: signedOutSecondTabUrl.search,
      }).toEqual({ hash: "", origin: publicOrigin, pathname: "/", search: "" });
      const signedOutSecondTabBody = await secondTab.locator("body").innerText();
      for (const tenantValue of [
        alpha.displayName,
        beta.displayName,
        alpha.email,
        beta.email,
        alpha.organizationName,
        beta.organizationName,
        alpha.workspaceId,
        beta.workspaceId,
        alpha.sessionId,
        beta.sessionId,
      ]) {
        expect(signedOutSecondTabBody).not.toContain(tenantValue);
      }
      await Promise.all([
        expectAndConsumeLogoutAllActorFenceResponses(page, pageProblems, {
          acceptedAt: logoutAllResponseLoss!.acceptedAt!,
          actorEpoch: projectionBeforeLogoutAll.actorEpoch,
          workspaceId: beta.workspaceId,
        }),
        expectAndConsumeLogoutAllActorFenceResponses(secondTab, secondTabProblems, {
          acceptedAt: logoutAllResponseLoss!.acceptedAt!,
          actorEpoch: projectionBeforeLogoutAll.actorEpoch,
          workspaceId: beta.workspaceId,
        }),
      ]);
      const logoutAllConfirmedAt = performance.now();
      await Promise.all([
        retirePendingReadsAfterConfirmedLogoutAllAuthorityReset(page, pageProblems, {
          confirmedActorEpoch: signedOutProjection.actorEpoch,
          confirmedAt: logoutAllConfirmedAt,
          logoutAllAcceptedAt: logoutAllResponseLoss!.acceptedAt!,
          oldWorkspaceId: beta.workspaceId,
        }),
        retirePendingReadsAfterConfirmedLogoutAllAuthorityReset(secondTab, secondTabProblems, {
          confirmedActorEpoch: signedOutSecondTabProjection.actorEpoch,
          confirmedAt: logoutAllConfirmedAt,
          logoutAllAcceptedAt: logoutAllResponseLoss!.acceptedAt!,
          oldWorkspaceId: beta.workspaceId,
        }),
      ]);
      setBrowserPhase(pageProblems, "signed-out-settled");
      setBrowserPhase(secondTabProblems, "signed-out-settled");
      // The independent set still polls while the other set signs out. Settle
      // its finite reads before reload can tear down their owning document.
      await waitForFiniteReadQuiescence(otherProblems);
      setBrowserPhase(otherProblems, "independent-set-after-other-logout-all");
      await otherPage.reload({ waitUntil: "domcontentloaded" });
      await accountMenuTrigger(otherPage, beta.displayName).waitFor();
      expect(otherPage.url()).toContain(beta.workspaceId);

      const [posture] = await owned.admin<
        Array<{
          superuser: boolean;
          bypassRls: boolean;
          setForced: boolean;
          slotForced: boolean;
          operationForced: boolean;
          setDml: boolean;
          slotDml: boolean;
          operationDml: boolean;
        }>
      >`
        select
          (select rolsuper from pg_roles where rolname = 'opengeni_app') as superuser,
          (select rolbypassrls from pg_roles where rolname = 'opengeni_app') as "bypassRls",
          (select relforcerowsecurity from pg_class where oid = 'managed_auth_session_sets'::regclass) as "setForced",
          (select relforcerowsecurity from pg_class where oid = 'managed_auth_login_slots'::regclass) as "slotForced",
          (select relforcerowsecurity from pg_class where oid = 'managed_auth_session_set_operations'::regclass) as "operationForced",
          has_table_privilege('opengeni_app', 'managed_auth_session_sets', 'INSERT,UPDATE,DELETE') as "setDml",
          has_table_privilege('opengeni_app', 'managed_auth_login_slots', 'INSERT,UPDATE,DELETE') as "slotDml",
          has_table_privilege('opengeni_app', 'managed_auth_session_set_operations', 'INSERT,UPDATE,DELETE') as "operationDml"`;
      expect(posture).toEqual({
        superuser: false,
        bypassRls: false,
        setForced: true,
        slotForced: true,
        operationForced: true,
        setDml: false,
        slotDml: false,
        operationDml: false,
      });
      const [secretShape] = await owned.admin<
        Array<{
          rawAuthorityColumns: number;
          rawCsrfColumns: number;
          providerTokenColumns: number;
        }>
      >`
        select
          count(*) filter (where column_name in ('authority', 'authority_token', 'authority_secret'))::int as "rawAuthorityColumns",
          count(*) filter (where column_name in ('csrf', 'csrf_token', 'csrf_secret'))::int as "rawCsrfColumns",
          count(*) filter (where column_name in ('provider_token', 'access_token', 'refresh_token'))::int as "providerTokenColumns"
        from information_schema.columns
        where table_schema = current_schema()
          and table_name like 'managed_auth_%'`;
      expect(secretShape).toEqual({
        rawAuthorityColumns: 0,
        rawCsrfColumns: 0,
        providerTokenColumns: 0,
      });

      await waitForFiniteReadQuiescenceAcross([pageProblems, secondTabProblems, otherProblems]);
      for (const problems of [pageProblems, secondTabProblems, otherProblems]) {
        expect(problems.boundedHttp1StreamDispatches).toBeGreaterThan(0);
      }
      // Reloading the independent set can cancel a read its outgoing document
      // had just started; WebKit may report that accepted cancellation again
      // as a page error. Consume only exact, one-to-one correlated ones.
      await expectAndConsumePageErrors(
        otherPage,
        otherProblems,
        () =>
          optionalWebKitAccessControlPageErrors(
            otherProblems,
            engine,
            "independent-set-after-other-logout-all",
          ),
        [],
      );
      await expectNoBrowserProblems(pageProblems);
      await expectNoBrowserProblems(secondTabProblems);
      await expectNoBrowserProblems(otherProblems);
      await writeFile(
        `${EVIDENCE_DIR}/${engine}-account-acceptance.json`,
        `${JSON.stringify(
          {
            runId: RUN_ID,
            engine,
            productionWebBuild: true,
            sameOrigin: true,
            ownerMigratedPostgres: true,
            restrictedRuntimeRole: "opengeni_app",
            actualBetterAuthUsers: 2,
            tabsInOneBrowserSet: 2,
            finiteReadRetirements: {
              primary: pageProblems.retiredFiniteReads.length,
              secondTab: secondTabProblems.retiredFiniteReads.length,
              independentSet: otherProblems.retiredFiniteReads.length,
            },
            boundedHttp1StreamDispatches: {
              primary: pageProblems.boundedHttp1StreamDispatches,
              secondTab: secondTabProblems.boundedHttp1StreamDispatches,
              independentSet: otherProblems.boundedHttp1StreamDispatches,
            },
            boundedHttp1NativeSeams: {
              primary: pageProblems.boundedHttp1NativeSeams,
              secondTab: secondTabProblems.boundedHttp1NativeSeams,
              independentSet: otherProblems.boundedHttp1NativeSeams,
            },
            sameSetSecondTabNeutralizedAfterLogoutAll: true,
            anotherBrowserSetSurvivedLogoutAll: true,
            screenshots:
              engine === "chromium"
                ? [
                    "chromium-accounts-320-light.png",
                    "chromium-accounts-768-dark.png",
                    "chromium-accounts-1024-light.png",
                    "chromium-accounts-1440-dark.png",
                    "chromium-accounts-forced-colors.png",
                    "chromium-accounts-200-percent-zoom.png",
                    "chromium-accounts-touch-320.png",
                  ]
                : [],
          },
          null,
          2,
        )}\n`,
      );
    } finally {
      const diagnosticWrites = [
        writeFile(
          `${EVIDENCE_DIR}/${engine}-capability-diagnostics.json`,
          `${JSON.stringify(
            {
              resumeSnapshot: capabilityResumeEvidence
                ? { status: "available", clock: "browser-unix-ms" }
                : { status: "unavailable", reason: "finish-not-reached" },
              matcher: capabilityMatcherEvidence ?? { status: "unavailable" },
              primary: pageProblems.capabilityDiagnostics.snapshot(),
              secondTab: secondTabProblems.capabilityDiagnostics.snapshot(),
              independent: otherProblems.capabilityDiagnostics.snapshot(),
            },
            null,
            2,
          )}\n`,
        ),
      ];
      if (capabilityResumeEvidence) {
        diagnosticWrites.push(
          writeFile(
            `${EVIDENCE_DIR}/${engine}-capability-resume.json`,
            `${JSON.stringify(capabilityResumeEvidence, null, 2)}\n`,
          ),
        );
      }
      // Diagnostic write failures must not replace the assertion failure or
      // prevent browser cleanup. No diagnostic I/O occurs before gate counting.
      if (
        (await Promise.allSettled(diagnosticWrites)).some((result) => result.status === "rejected")
      ) {
        console.warn("Capability diagnostic evidence could not be fully persisted.");
      }
      await capabilityResumeObserver?.dispose();
      reloadCapabilityObserver?.dispose();
      await context.close().catch(() => undefined);
      await otherBrowserSet.close().catch(() => undefined);
      await independentBrowser.close().catch(() => undefined);
      await browser.close().catch(() => undefined);
    }
  }, 600_000);
});
