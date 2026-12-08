import { resolveFirstPartyDelegationVerificationSecrets, type Settings } from "@opengeni/config";
import { verifyDelegatedAccessToken } from "@opengeni/contracts";
import { verifiedDelegatedHumanAuthorizationForRequest } from "@opengeni/core";
import type { Context, MiddlewareHandler } from "hono";
import { ANALYTICS_CONSENT_PATH } from "../routes/analytics-consent";
import { CLIENT_ERRORS_PATH } from "../routes/client-errors";
import { CONSOLE_CONTENT_SECURITY_PATH } from "./console-content-security";
import { isDesktopDistributionPath } from "../routes/desktop-distribution";
import { installExactPaths, isInstallRedirectPath } from "../routes/install";
import {
  isMcpOAuthPublicProtocolPath,
  isMcpOAuthResourcePath,
  mcpOAuthBearerToken,
} from "../mcp-oauth";
import { isOrganizationIdentityIssuerPublicPath } from "../mcp-auto-connect";

// The signed-out read of a chat share link (routes/session-share-links.ts).
const SHARED_SESSION_PUBLIC_PATH = /^\/v1\/shared-sessions\/[^/]+$/;
const githubConnectPathPattern = /^\/v1\/workspaces\/[^/]+\/github\/connect$/;
// The Connected Machine agent's own protocol. A machine never holds the
// deployment key; each route authenticates its own enroll token, device code,
// or signed install-key proof, and is rate limited by its route.
const connectedMachineProtocolPaths = new Set([
  "/v1/enrollments/token/exchange",
  "/v1/enrollments/device/start",
  "/v1/enrollments/device/poll",
  "/v1/enrollments/renew",
  "/v1/enrollments/remove",
]);
const githubInstallationLinkPathPattern = /^\/v1\/workspaces\/[^/]+\/github\/installations$/;

export function requireAccessKey(settings: Settings): MiddlewareHandler {
  return async (c, next) => {
    // §7.2 P1: requireAccessKey is the coarse NETWORK perimeter, not the
    // per-tenant identity gate (that is resolveAccessContext). When
    // `authRequired:false` it is a NO-OP — the embedded (Path 2) case where the
    // host's own auth is the sole human gate and Opengeni is mounted behind it.
    // Standalone/separate deployments set `authRequired:true` to keep this ON as
    // the shared-deployment-key perimeter.
    if (!settings.authRequired || isAuthExempt(c, settings)) {
      await next();
      return;
    }
    if (await isAuthorized(c, settings)) {
      await next();
      return;
    }
    return c.json({ error: "unauthorized" }, 401);
  };
}

function isAuthExempt(c: Context, settings: Settings): boolean {
  if (c.req.method === "OPTIONS") {
    return true;
  }
  // An organization MCP action dispatched in this process for a verified
  // person. Only server code can stamp the exact Request object.
  if (verifiedDelegatedHumanAuthorizationForRequest(c.req.raw)) {
    return true;
  }
  const path = new URL(c.req.url).pathname;
  if (settings.mcpOauthEnabled && isMcpOAuthPublicProtocolPath(path)) {
    return true;
  }
  // An organization's Opengeni issuer: its discovery document and public
  // signing keys, which outside apps read to check auto-connect ID-JAGs.
  if (c.req.method === "GET" && isOrganizationIdentityIssuerPublicPath(path)) {
    return true;
  }
  if (settings.mcpOauthEnabled && isMcpOAuthResourcePath(path) && mcpOAuthBearerToken(c.req.raw)) {
    return true;
  }
  if (path === "/v1/config/client") {
    return true;
  }
  // The console policy's external origins: public configuration the web
  // server reads before anyone signs in (they appear in the policy header).
  if (c.req.method === "GET" && path === CONSOLE_CONTENT_SECURITY_PATH) {
    return true;
  }
  // The Site gateway authenticates every site-runtime call with its own
  // signature, which the routes verify before anything else.
  if (path === "/v1/site-runtime" || path.startsWith("/v1/site-runtime/")) {
    return true;
  }
  // The web error beacon must count failures before sign-in. Its payload is a
  // closed, content-free report and the route bounds its own admission.
  if (c.req.method === "POST" && path === CLIENT_ERRORS_PATH) {
    return true;
  }
  // The analytics banner is answered before sign-in too. The report is one
  // closed decision and the route bounds its own admission.
  if (c.req.method === "POST" && path === ANALYTICS_CONSENT_PATH) {
    return true;
  }
  // A chat share link opens without signing in: the unguessable share id is
  // the whole credential, the route is rate limited, and a deployment turns
  // links off with OPENGENI_PRIVACY_CHAT_SHARE_LINKS_ALLOWED.
  if (c.req.method === "GET" && SHARED_SESSION_PUBLIC_PATH.test(path)) {
    return true;
  }
  if (path === "/v1/auth" || path.startsWith("/v1/auth/")) {
    return true;
  }
  if (path === "/v1/webhooks/stripe") {
    return true;
  }
  // Event source webhooks are authenticated by the sender's signature, which
  // the intake verifies over the raw body before reading anything.
  if (c.req.method === "POST" && path.startsWith("/v1/webhooks/events/")) {
    return true;
  }
  // App webhooks: the webhook's secret (bearer or signature), checked by the
  // intake over the raw body before reading anything.
  if (c.req.method === "POST" && path.startsWith("/v1/webhooks/apps/")) {
    return true;
  }
  // The GitHub App's webhooks: GitHub's signature with the App's webhook secret.
  if (c.req.method === "POST" && path === "/v1/webhooks/github") {
    return true;
  }
  if (
    path === "/v1/github/setup" ||
    path === "/v1/github/install/callback" ||
    path === "/v1/github/oauth/callback" ||
    path === "/v1/github/app-manifest/callback"
  ) {
    return true;
  }
  if (
    path === "/v1/integrations/oauth/callback" ||
    path === "/v1/integrations/provider-oauth/callback" ||
    path === "/v1/integrations/github-personal/oauth/callback" ||
    path === "/v1/integrations/oauth/client-metadata.json" ||
    // Nango Connect: signed state plus browser binding (integrations/nango-connect.ts).
    (c.req.method === "GET" && path === "/v1/integrations/nango/connect") ||
    (c.req.method === "POST" && path === "/v1/integrations/nango/connect/complete") ||
    // Nango's webhooks: HMAC over the raw body with the webhook signing key.
    (c.req.method === "POST" && path === "/v1/integrations/nango/webhook") ||
    // The sign-in popup's static last page; it reads nothing.
    (c.req.method === "GET" && path === "/v1/integrations/connect/finished") ||
    path === "/v1/integrations/slack/callback" ||
    path === "/v1/integrations/teams/messages" ||
    path === "/v1/integrations/slack/events" ||
    path === "/v1/integrations/slack/commands" ||
    path === "/v1/integrations/slack/interactions" ||
    // Fiken OAuth browser redirect: exact path only, protected by signed
    // single-use state plus a callback-time grant recheck.
    path === "/v1/integrations/fiken/callback"
  ) {
    return true;
  }
  // Social OAuth (X / Reddit) browser redirect: exact path only, protected by
  // signed single-use state plus a callback-time grant recheck.
  if (path === "/v1/social/oauth/callback") {
    return true;
  }
  // Catalog logos are rendered via bare <img> tags, which carry no credentials;
  // the images are public vendor logos, digest-keyed by content, and the route
  // itself enforces the catalog-assets/ prefix lock and extension whitelist.
  if (path.startsWith("/v1/catalog-assets/")) {
    return true;
  }
  // Asset files of multi-file app versions, loaded by opaque-origin app
  // frames that carry no credentials. The version's unguessable token in the
  // path is the only authority (routes/app-assets.ts).
  if ((c.req.method === "GET" || c.req.method === "HEAD") && path.startsWith("/v1/app-assets/")) {
    return true;
  }
  // A bot's avatar picture, fetched by Slack without credentials. The signed
  // path is its only authority (integrations/session-avatar-image.ts).
  if (c.req.method === "GET" && path.startsWith("/v1/public/session-avatars/")) {
    return true;
  }
  // The GitHub owner-consent entry remains public like the callbacks above; it
  // verifies fresh signed workspace-bound state before redirecting to GitHub.
  if (githubConnectPathPattern.test(path)) {
    return true;
  }
  // Compatibility endpoint for stale chooser submissions. It remains public
  // only so already-rendered forms can authenticate their signed account and
  // workspace state locally before terminating with 410; it does not parse a
  // ticket, resolve browser authority, or write an installation binding.
  if (c.req.method === "POST" && githubInstallationLinkPathPattern.test(path)) {
    return true;
  }
  // The get.<domain> install-serving routes (install.sh/.ps1/uninstall.sh/
  // minisign pub + the release-binary redirects) and the desktop app downloads.
  // Reached by a fresh machine with no credentials; the bodies carry no secrets.
  if (
    installExactPaths.has(path) ||
    isInstallRedirectPath(path) ||
    isDesktopDistributionPath(path)
  ) {
    return true;
  }
  // Without this a key-protected deployment could never enroll or renew a
  // machine. Human approval and lookup stay behind the key.
  if (c.req.method === "POST" && connectedMachineProtocolPaths.has(path)) {
    return true;
  }
  if (
    settings.authAllowHealth &&
    (path === "/healthz" || path === "/readyz" || path === "/traffic-readyz")
  ) {
    return true;
  }
  if (settings.authAllowMetrics && path === "/metrics") {
    return true;
  }
  return false;
}

async function isAuthorized(c: Context, settings: Settings): Promise<boolean> {
  const expected = settings.accessKey;
  const explicit = c.req.header("x-opengeni-access-key");
  if (expected && constantTimeEqual(explicit, expected)) {
    return true;
  }
  const authorization = c.req.header("authorization");
  const bearer = authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : undefined;
  if (expected && constantTimeEqual(bearer, expected)) {
    return true;
  }

  // This middleware is only the deployment perimeter. A valid first-party
  // delegated bearer is already authenticated with the deployment's separate
  // delegation authority, so admit it only to the product API's route-level
  // access resolver. Deployment-only surfaces such as /metrics still require
  // the static deployment key. The resolver enforces exact account, workspace,
  // principal, and permissions; attempt-bound surfaces add live-attempt fences.
  const delegationSecrets = resolveFirstPartyDelegationVerificationSecrets(settings);
  return Boolean(
    c.req.path.startsWith("/v1/") &&
    bearer &&
    delegationSecrets.length > 0 &&
    (await verifyDelegatedAccessToken(delegationSecrets, bearer)),
  );
}

/**
 * A request to a key-only (configured) deployment that presents the deployment
 * key itself, from the operator rather than an agent acting for someone. The
 * key travels in a request header that a page on another site can't add, so
 * browser same-origin checks have nothing to protect on such a request.
 */
export function isConfiguredDeploymentKeyRequest(c: Context, settings: Settings): boolean {
  const expected = settings.accessKey;
  if (settings.productAccessMode !== "configured" || !settings.authRequired || !expected) {
    return false;
  }
  if (verifiedDelegatedHumanAuthorizationForRequest(c.req.raw) !== null) return false;
  const authorization = c.req.header("authorization");
  const bearer = authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : undefined;
  return (
    constantTimeEqual(c.req.header("x-opengeni-access-key"), expected) ||
    constantTimeEqual(bearer, expected)
  );
}

function constantTimeEqual(actual: string | undefined, expected: string): boolean {
  if (typeof actual !== "string") {
    return false;
  }
  const actualBytes = new TextEncoder().encode(actual);
  const expectedBytes = new TextEncoder().encode(expected);
  if (actualBytes.length !== expectedBytes.length) {
    return false;
  }
  let diff = 0;
  for (let index = 0; index < actualBytes.length; index += 1) {
    diff |= actualBytes[index]! ^ expectedBytes[index]!;
  }
  return diff === 0;
}
