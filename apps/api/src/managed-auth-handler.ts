import { ManagedSignInProvider } from "@opengeni/contracts/managed-sign-in-methods";
import type { ApiRouteDeps, AppDependencies } from "@opengeni/core";
import {
  MANAGED_AUTH_SESSION_SET_COOKIE,
  adoptManagedAuthSession,
  managedAuthCsrfHash,
  managedAuthDerivedUuid,
  managedAuthSecretRequestDigest,
  managedAuthSha256,
} from "@opengeni/core/managed-auth-session-sets";
import { getManagedAuthSessionSetSnapshot } from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import type { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import {
  appleCallbackProviderRequest,
  managedSocialClientId,
  redirectAppleFormPost,
} from "./auth/apple-sign-in";
import {
  heedeoKeysConfigured,
  heedeoOAuthState,
  heedeoSignupRequestFrom,
  heedeoToken,
  heedeoTokenFromOAuthState,
  runWithHeedeoSignup,
} from "./auth/heedeo-signup";
import {
  type createManagedAuth,
  findManagedAuthOAuthState,
  isolatedManagedAuthOAuthCallbackRequest,
  managedAuthNewSignupsPausedResponse,
  managedAuthOAuthReturnMatches,
  managedAuthPublicOrigins,
  resolveManagedAuthOAuthAttempt,
} from "./auth/managed-auth";
import {
  currentManagedAuthCreatedSessionId,
  runManagedAuthAttempt,
  runManagedAuthDiscardedProviderSession,
  runManagedAuthProvider,
} from "./auth/managed-auth-attempt-context";
import type { createManagedAuthNewSignupsGate } from "./auth/new-signups-gate";
import {
  emailSignInChallengeRequired,
  oauthSignupChallengeVerified,
  runWithSignupChallenge,
  verifyEmailSignInChallenge,
  verifySignupChallenge,
  verifySocialSignupChallenge,
} from "./auth/signup-challenge";
import {
  requireManagedAuthProviderRouteAllowed,
  scrubManagedAuthProviderResponse,
} from "./routes/managed-auth-session-sets";
import { handleManagedSignInConnectCallback } from "./routes/managed-sign-in-methods";

export function registerManagedAuthHandler(
  deps: AppDependencies,
  app: Hono,
  routeDeps: ApiRouteDeps,
  observability: Observability,
  managedAuth: ReturnType<typeof createManagedAuth>,
  managedAuthNewSignupsGate: ReturnType<typeof createManagedAuthNewSignupsGate>,
  managedAuthSessionAdapter: ApiRouteDeps["managedAuthSessionAdapter"],
): void {
  if (managedAuth) {
    app.on(["GET", "POST"], "/v1/auth/*", async (c) => {
      const pathname = new URL(c.req.url).pathname;
      const oauthCallbackProvider = managedAuthOAuthCallbackProvider(pathname);
      if (oauthCallbackProvider === "apple" && c.req.method === "POST") {
        if (!managedSocialClientId(deps.settings, "apple")) return c.notFound();
        return redirectAppleFormPost(managedAuth, c.req.raw);
      }
      let signupChallengeVerified = false;
      // The browser's Heedeo token for this attempt (docs/signup-abuse-protection.md,
      // "Heedeo shadow scoring"); only the user-create hook sends it.
      let heedeoSignupToken: string | null = null;
      const heedeoConfigured = heedeoKeysConfigured(deps.settings);
      if ((deps.settings.signupChallengeEnabled || heedeoConfigured) && oauthCallbackProvider) {
        const state = new URL(c.req.url).searchParams.get("state");
        const stored = state ? await findManagedAuthOAuthState(managedAuth, state) : null;
        if (stored && new Date(stored.expiresAt).getTime() > Date.now()) {
          signupChallengeVerified =
            deps.settings.signupChallengeEnabled &&
            oauthSignupChallengeVerified(stored.value, oauthCallbackProvider);
          if (heedeoConfigured) {
            heedeoSignupToken = heedeoTokenFromOAuthState(stored.value, oauthCallbackProvider);
          }
        }
      }
      const runSignup = <T>(operation: () => T): T =>
        runWithHeedeoSignup(heedeoSignupRequestFrom(c.req.raw, heedeoSignupToken), () =>
          runWithSignupChallenge(signupChallengeVerified, operation),
        );
      if (
        pathname === "/v1/auth/sign-up/email" &&
        c.req.method === "POST" &&
        !(await managedAuthNewSignupsGate.signupsOpen())
      ) {
        // Launch-load safety switch: refuse before Better Auth hashes the
        // password or sends mail. Better Auth's own disableSignUp flags and
        // the user-create hook remain the backstop for every other path.
        return managedAuthNewSignupsPausedResponse();
      }
      if (
        deps.settings.signupChallengeEnabled &&
        pathname === "/v1/auth/sign-up/email" &&
        c.req.method === "POST"
      ) {
        const input = await c.req.raw
          .clone()
          .json()
          .catch(() => null);
        await verifySignupChallenge(deps.settings, input?.signupChallengeToken);
        signupChallengeVerified = true;
      }
      if (heedeoConfigured && pathname === "/v1/auth/sign-up/email" && c.req.method === "POST") {
        const input = await c.req.raw
          .clone()
          .json()
          .catch(() => null);
        heedeoSignupToken = heedeoToken(input?.heedeoToken);
      }
      if (
        emailSignInChallengeRequired(deps.settings) &&
        pathname === "/v1/auth/sign-in/email" &&
        c.req.method === "POST"
      ) {
        // Credential stuffing guesses passwords here; the sign-in form sends
        // the same challenge token as sign-up. A sign-in creates no account,
        // so it never grants the sign-up proof.
        const input = await c.req.raw
          .clone()
          .json()
          .catch(() => null);
        await verifyEmailSignInChallenge(deps.settings, input?.signupChallengeToken);
      }
      let signupProviderRequest =
        oauthCallbackProvider === "apple"
          ? await appleCallbackProviderRequest(managedAuth, c.req.raw)
          : c.req.raw;
      if (pathname === "/v1/auth/sign-in/social" && c.req.method === "POST") {
        const body = await c.req.raw
          .clone()
          .json()
          .catch(() => null);
        if (
          !body ||
          !ManagedSignInProvider.safeParse(body.provider).success ||
          Object.prototype.hasOwnProperty.call(body, "idToken")
        ) {
          return c.json(
            {
              code: "SIGN_IN_METHOD_OAUTH_REDIRECT_REQUIRED",
              message: "Use the browser OAuth sign-in redirect",
            },
            403,
          );
        }
      }
      if (pathname === "/v1/auth/sign-in/social" && c.req.method === "POST") {
        const body = await c.req.raw.clone().json();
        const verified = await verifySocialSignupChallenge(
          deps.settings,
          body.signupChallengeToken,
          {
            onUnverified: (managedAuthCode) =>
              observability.warn("Social sign-in started without signup challenge proof", {
                managedAuthCode,
                provider: body.provider,
              }),
          },
        );
        body.additionalData = {
          ...body.additionalData,
          opengeniSignupChallenge: verified
            ? { provider: body.provider, expiresAt: Date.now() + 600_000 }
            : null,
          // Server-owned: a browser-sent value is always replaced.
          opengeniHeedeo: heedeoConfigured
            ? (heedeoOAuthState(body.provider, body.heedeoToken) ?? null)
            : null,
        };
        delete body.signupChallengeToken;
        delete body.heedeoToken;
        signupProviderRequest = new Request(c.req.raw, { body: JSON.stringify(body) });
      }
      if (oauthCallbackProvider) {
        const connectResponse = await handleManagedSignInConnectCallback(
          c,
          routeDeps,
          oauthCallbackProvider,
          signupProviderRequest,
        );
        if (connectResponse) return connectResponse;
      }
      if (
        new Set([
          "link-social",
          "unlink-account",
          "list-accounts",
          "set-password",
          "change-password",
          "change-email",
          "update-user",
          "delete-user",
          "get-access-token",
          "refresh-token",
          "account-info",
        ]).has(pathname.slice("/v1/auth/".length))
      ) {
        return c.json(
          {
            code: "SIGN_IN_METHOD_PRODUCT_ROUTE_REQUIRED",
            message: "Use personal sign-in method settings",
          },
          403,
        );
      }
      if (deps.settings.managedAuthSessionSetMode === "legacy") {
        return oauthCallbackProvider
          ? await runManagedAuthProvider(
              oauthCallbackProvider,
              async () => await runSignup(() => managedAuth.handler(signupProviderRequest)),
            )
          : await runSignup(() => managedAuth.handler(signupProviderRequest));
      }
      requireManagedAuthProviderRouteAllowed(c.req.method, pathname);
      // Provider authentication/recovery is isolated from whichever actor the
      // browser currently renders. Selected-session capabilities are all
      // product-owned above this wildcard and generation/epoch fenced.
      const authority = getCookie(c, MANAGED_AUTH_SESSION_SET_COOKIE);
      let providerResponse: Response;
      let preserveCookieNames: readonly string[] | undefined;
      if (oauthCallbackProvider) {
        const attempt = await resolveManagedAuthOAuthAttempt(
          managedAuth,
          c.req.raw,
          oauthCallbackProvider,
          managedAuthPublicOrigins(deps.settings),
        );
        if (!attempt || !authority || attempt.authorityHash !== managedAuthSha256(authority)) {
          throw new HTTPException(409, { message: "provider_route_blocked" });
        }
        const isolated = await isolatedManagedAuthOAuthCallbackRequest(
          managedAuth,
          signupProviderRequest,
        );
        preserveCookieNames = [isolated.stateCookieName];
        const handled = await runManagedAuthAttempt(
          attempt.transactionId,
          oauthCallbackProvider,
          async () => {
            const response = await runSignup(() => managedAuth.handler(isolated.request));
            return {
              response,
              authSessionId: currentManagedAuthCreatedSessionId(),
            };
          },
        );
        providerResponse = handled.response;
        if (
          !handled.authSessionId &&
          managedAuthOAuthReturnMatches(
            providerResponse.headers.get("location") ?? "",
            attempt.returnOrigin,
            attempt.transactionId,
            "complete",
          )
        ) {
          const location = new URL("/account-auth", attempt.returnOrigin);
          location.searchParams.set("transaction", attempt.transactionId);
          location.searchParams.set("social", "error");
          providerResponse = Response.redirect(location, 302);
        } else if (handled.authSessionId) {
          try {
            await adoptManagedAuthSession({
              db: deps.db,
              adapter: managedAuthSessionAdapter!,
              authority,
              authorityHash: attempt.authorityHash,
              csrfHash: managedAuthCsrfHash(authority),
              operationId: managedAuthDerivedUuid(
                "opengeni:managed-auth:social-completion",
                `${attempt.transactionId}:${attempt.provider}`,
              ),
              requestDigest: managedAuthSecretRequestDigest(deps.settings.betterAuthSecret!, {
                operation: "social_completion",
                transactionId: attempt.transactionId,
                provider: attempt.provider,
                expectedGeneration: attempt.expectedGeneration,
                expectedActorEpoch: attempt.expectedActorEpoch,
              }),
              expectedGeneration: attempt.expectedGeneration,
              expectedActorEpoch: attempt.expectedActorEpoch,
              transactionId: attempt.transactionId,
              transactionSecretHash: attempt.transactionSecretHash,
              authSessionId: handled.authSessionId,
              mode: deps.settings.managedAuthSessionSetMode,
            });
          } catch {
            // adoptManagedAuthSession revokes only when durable reconciliation
            // proves that completion did not commit. An uncertain outcome may
            // already point the selected slot at this session, so the callback
            // must not independently revoke it.
            const location = new URL("/account-auth", attempt.returnOrigin);
            location.searchParams.set("transaction", attempt.transactionId);
            location.searchParams.set("social", "error");
            providerResponse = Response.redirect(location, 302);
          }
        }
      } else {
        const headers = new Headers(c.req.raw.headers);
        headers.delete("cookie");
        headers.delete("authorization");
        headers.delete("x-forwarded-user");
        const providerRequest = new Request(c.req.raw, { headers });
        const discardProviderSession =
          deps.settings.managedAuthSessionSetMode === "broker" || authority !== undefined;
        providerResponse = discardProviderSession
          ? await runManagedAuthDiscardedProviderSession(
              async () => await runSignup(() => managedAuth.handler(providerRequest)),
            )
          : await runSignup(() => managedAuth.handler(providerRequest));
      }
      let replacementCookies: readonly string[] | undefined;
      if (deps.settings.managedAuthSessionSetMode === "broker") {
        replacementCookies = await managedAuthSessionAdapter!.createLegacySelectedSessionCookies(
          null,
          c.req.header("cookie") ?? null,
        );
      } else {
        if (authority !== undefined) {
          const snapshot = await getManagedAuthSessionSetSnapshot(deps.db, {
            authorityHash: managedAuthSha256(authority),
            mode: "dual",
            includeInternal: true,
            readOnly: true,
          });
          if (snapshot) {
            replacementCookies =
              await managedAuthSessionAdapter!.createLegacySelectedSessionCookies(
                snapshot.selected,
                c.req.header("cookie") ?? null,
              );
          } else {
            replacementCookies =
              await managedAuthSessionAdapter!.createLegacySelectedSessionCookies(
                null,
                c.req.header("cookie") ?? null,
              );
          }
        }
      }
      return await scrubManagedAuthProviderResponse(providerResponse, {
        replacementCookies,
        preserveCookieNames,
      });
    });
  }
}

function managedAuthOAuthCallbackProvider(pathname: string): ManagedSignInProvider | null {
  const match = pathname.match(/^\/v1\/auth\/callback\/([a-z]+)$/u);
  return ManagedSignInProvider.safeParse(match?.[1]).data ?? null;
}
