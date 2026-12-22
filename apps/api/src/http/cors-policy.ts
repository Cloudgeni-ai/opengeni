import { landingOriginEntries } from "@opengeni/config";
import { OPENGENI_BROWSER_RESPONSE_HEADERS } from "@opengeni/contracts/browser-response-headers";
import type { AppDependencies } from "@opengeni/core";
import type { Context, Hono } from "hono";
import { cors } from "hono/cors";
import { DISPLAY_IDENTITY_PATH } from "../routes/managed-auth-session-sets";
import { allowedCorsOrigin } from "./cors";
import {
  type createLocalBrowserBoundary,
  createLocalCorsOriginPolicy,
  localBrowserRequestHost,
} from "./local-browser-boundary";

export function installCors(
  deps: AppDependencies,
  app: Hono,
  localBrowserBoundary: ReturnType<typeof createLocalBrowserBoundary>,
): void {
  const corsHeaders = {
    allowHeaders: [
      "Accept",
      "Authorization",
      "Content-Type",
      "Range",
      "X-OpenGeni-Access-Key",
      "X-OpenGeni-Api-Contract",
      "X-OpenGeni-Sdk-Version",
      "X-OpenGeni-Actor-Epoch",
      // Resumable voice-input chunk integrity/timing (cross-origin embeds).
      "X-OpenGeni-Chunk-Duration-Milliseconds",
      "X-OpenGeni-Chunk-Sha256",
      "X-OpenGeni-Chunk-Start-Milliseconds",
      "X-OpenGeni-Correlation-Id",
      // Set by the console inside a desktop app; only changes where a finished
      // browser sign-in returns.
      "X-OpenGeni-Desktop-App",
      "X-OpenGeni-Session-Csrf",
      // Session scope for a session proxy; the API itself ignores it.
      "X-OpenGeni-Session-Id",
      // Set by Site bridges on every bridged request (Site Data frame clamp).
      "X-OpenGeni-Site-Frame",
      "X-OpenGeni-Site-Frame-Id",
      "X-OpenGeni-Site-Id",
      "X-OpenGeni-Site-Version",
      "X-OpenGeni-Subject",
      "X-OpenGeni-User-Activity",
    ],
    exposeHeaders: [...OPENGENI_BROWSER_RESPONSE_HEADERS],
  };

  const publicApiCors = cors({
    ...corsHeaders,
    credentials: false,
    origin: "*",
  });

  const credentialedCors = cors({
    ...corsHeaders,
    credentials: true,
    origin: (origin) =>
      allowedCorsOrigin(deps.settings.corsAllowOriginRegex, origin) ? origin : null,
  });

  // The marketing site may read only the display identity, with cookies, and
  // only from its exact configured origins. This never widens the regex above.
  const landingOrigins = new Set(landingOriginEntries(deps.settings.landingOrigins));

  const displayIdentityCors = cors({
    allowHeaders: ["Accept"],
    allowMethods: ["GET"],
    credentials: true,
    origin: (origin) => origin,
  });

  const localCorsOriginAllowed = createLocalCorsOriginPolicy(deps.settings, localBrowserBoundary);

  const localCors = localCorsOriginAllowed
    ? cors({
        ...corsHeaders,
        credentials: true,
        origin: (origin, c) =>
          localCorsOriginAllowed(origin, localBrowserRequestHost(c.req.raw)) ? origin : null,
      })
    : null;

  app.use("*", (c, next) => {
    const origin = c.req.header("origin");
    if (localCors) {
      // Local mode never answers with wildcard CORS, in any environment: a
      // request without credentials acts as the local user, so any site could
      // otherwise read its responses. Origins outside the local policy get no
      // CORS grant (in local development the boundary above refused them).
      return origin ? localCors(c, next) : withVaryOrigin(c, next);
    }
    if (!origin) {
      // No Origin header means no cross-origin browser read: servers, CLIs,
      // same-origin GETs and no-cors subresources. They need no CORS grant, so
      // none is sent. The answer still varies by Origin, so a cache never
      // hands this grant-less response to a later cross-origin request.
      return withVaryOrigin(c, next);
    }
    if (landingOrigins.has(origin) && c.req.path === DISPLAY_IDENTITY_PATH) {
      return displayIdentityCors(c, next);
    }
    // Allowlisted console origins get credentialed CORS. Every other browser
    // origin gets the wildcard: customer pages call the public API directly
    // with a bearer API key, which needs no cookie. The wildcard never carries
    // credentials (browsers refuse `*` with credentials, and none is sent), so
    // a non-allowlisted origin can never read a cookie-authenticated answer.
    const middleware = allowedCorsOrigin(deps.settings.corsAllowOriginRegex, origin)
      ? credentialedCors
      : publicApiCors;
    if (middleware === credentialedCors) return middleware(c, next);
    // The wildcard answer differs from the grant-less no-Origin answer, so it
    // varies by Origin too: a shared cache must never hand one to the other
    // (the credentialed middleware adds Vary: Origin itself).
    return middleware(c, () => withVaryOrigin(c, next));
  });
}

export function appendVary(current: string | null, value: string): string {
  const values = (current ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!values.some((entry) => entry.toLowerCase() === value.toLowerCase())) {
    values.push(value);
  }
  return values.join(", ");
}

/** Runs the rest of the chain, then marks the response as varying by `Origin`. */
async function withVaryOrigin(c: Context, next: () => Promise<void>): Promise<void> {
  await next();
  c.header("vary", appendVary(c.res.headers.get("vary"), "Origin"));
}
