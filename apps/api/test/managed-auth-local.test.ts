import { describe, expect, test } from "bun:test";

import {
  managedAuthRequiresEmailVerification,
  isolatedManagedAuthOAuthCallbackRequest,
  managedAuthSignupEmailNotAllowed,
  managedAuthSignInEmailNotAllowed,
  managedAuthSignupRuleRefusal,
  managedAuthSocialSignupOptions,
  managedAuthUserCreateAdmission,
  managedAuthUserCreateOverride,
  managedGoogleEmailVerified,
  resolveManagedAuthOAuthAttempt,
} from "../src/auth/managed-auth";
import {
  currentManagedAuthAttemptId,
  currentManagedAuthCreatedSessionId,
  currentManagedAuthProviderId,
  recordCurrentManagedAuthSession,
  runManagedAuthAttempt,
} from "../src/auth/managed-auth-attempt-context";
import { validatedManagedAuthSocialAuthorizationUrl } from "../src/routes/managed-auth-session-sets";

describe("managed auth email verification posture", () => {
  test("lets local development exercise sign-up without an email provider", () => {
    expect(managedAuthRequiresEmailVerification({ environment: "local" })).toBe(false);
  });

  test("keeps email verification enabled outside local development", () => {
    expect(managedAuthRequiresEmailVerification({ environment: "test" })).toBe(true);
    expect(managedAuthRequiresEmailVerification({ environment: "production" })).toBe(true);
  });

  test("attests local sign-ups as verified before invitation binding and session creation", () => {
    expect(
      managedAuthUserCreateOverride(
        { environment: "local" },
        { id: "user-1", emailVerified: false },
      ),
    ).toEqual({
      data: { id: "user-1", emailVerified: true },
    });
    expect(
      managedAuthUserCreateOverride(
        { environment: "production" },
        { id: "user-1", emailVerified: false },
      ),
    ).toBeUndefined();
  });

  test("explicit overrides preserve admission boundaries", () => {
    const disabled = { environment: "production", managedAuthRequireEmailVerification: false };
    const user = { id: "user-1", email: "member@example.test", emailVerified: false };
    expect(managedAuthRequiresEmailVerification(disabled)).toBe(false);
    expect(
      managedAuthRequiresEmailVerification({
        environment: "local",
        managedAuthRequireEmailVerification: true,
      }),
    ).toBe(true);
    expect(managedAuthUserCreateAdmission(disabled, user, "credential")).toEqual({
      data: { ...user, emailVerified: true },
    });
    expect(managedAuthUserCreateAdmission(disabled, user, "google")).toBe(false);
    expect(
      managedAuthUserCreateAdmission(
        { ...disabled, managedAuthNewSignupsEnabled: false },
        user,
        "credential",
      ),
    ).toBe(false);
    expect(
      managedAuthUserCreateAdmission(
        { ...disabled, allowedUserEmails: ["other@example.test"] },
        user,
        "credential",
      ),
    ).toBe(false);
  });

  test("only passkey sign-up may create an account with a reserved .invalid address", () => {
    const settings = { environment: "production", managedAuthRequireEmailVerification: false };
    const placeholder = { id: "user-1", email: "user-1@passkey.invalid", emailVerified: true };
    expect(managedAuthUserCreateAdmission(settings, placeholder, "credential")).toBe(false);
    expect(
      managedAuthUserCreateAdmission(
        settings,
        { ...placeholder, email: "someone@Example.INVALID" },
        "credential",
      ),
    ).toBe(false);
    expect(managedAuthUserCreateAdmission(settings, placeholder, "google")).toBe(false);
    expect(managedAuthUserCreateAdmission(settings, placeholder, "passkey")).not.toBe(false);
  });

  test("rejects an unverified social identity before creating its managed user", () => {
    expect(
      managedAuthUserCreateAdmission(
        { environment: "production" },
        { id: "user-1", emailVerified: false },
        "github",
      ),
    ).toBe(false);
    expect(
      managedAuthUserCreateAdmission(
        { environment: "production" },
        { id: "user-1", emailVerified: true },
        "google",
      ),
    ).toBeUndefined();
    expect(
      managedAuthUserCreateAdmission(
        { environment: "production" },
        { id: "user-1", emailVerified: false },
        "credential",
      ),
    ).toBeUndefined();
  });
});

describe("managed auth OAuth transaction state", () => {
  test("keeps the provider binding and created session inside one callback attempt", async () => {
    const result = await runManagedAuthAttempt("transaction-1", "github", async () => {
      expect(currentManagedAuthAttemptId()).toBe("transaction-1");
      expect(currentManagedAuthProviderId()).toBe("github");
      recordCurrentManagedAuthSession("session-1");
      await Promise.resolve();
      return currentManagedAuthCreatedSessionId();
    });
    expect(result).toBe("session-1");
    expect(currentManagedAuthCreatedSessionId()).toBeNull();
    expect(currentManagedAuthProviderId()).toBe("credential");
  });

  test("accepts only the provider's exact authorization endpoint and callback", () => {
    const valid =
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=google-client&redirect_uri=" +
      encodeURIComponent("https://app.opengeni.test/v1/auth/callback/google") +
      "&state=opaque&scope=openid";
    expect(
      validatedManagedAuthSocialAuthorizationUrl({
        provider: "google",
        rawUrl: valid,
        expectedClientId: "google-client",
        expectedCallbackUrl: "https://app.opengeni.test/v1/auth/callback/google",
      }),
    ).toBe(valid);
    for (const rawUrl of [
      valid.replace("accounts.google.com", "accounts.google.com.attacker.test"),
      valid.replace("client_id=google-client", "client_id=attacker"),
      valid.replace(
        encodeURIComponent("https://app.opengeni.test/v1/auth/callback/google"),
        encodeURIComponent("https://attacker.test/callback"),
      ),
      `${valid}&state=second`,
    ]) {
      expect(() =>
        validatedManagedAuthSocialAuthorizationUrl({
          provider: "google",
          rawUrl,
          expectedClientId: "google-client",
          expectedCallbackUrl: "https://app.opengeni.test/v1/auth/callback/google",
        }),
      ).toThrow();
    }

    const github =
      "https://github.com/login/oauth/authorize?client_id=github-client&redirect_uri=" +
      encodeURIComponent("https://app.opengeni.test/v1/auth/callback/github") +
      "&state=opaque&scope=read%3Auser+user%3Aemail";
    expect(
      validatedManagedAuthSocialAuthorizationUrl({
        provider: "github",
        rawUrl: github,
        expectedClientId: "github-client",
        expectedCallbackUrl: "https://app.opengeni.test/v1/auth/callback/github",
      }),
    ).toBe(github);
  });

  test("accepts only the exact provider and isolated popup return", async () => {
    const transactionId = "00000000-0000-4000-8000-000000000001";
    const value = JSON.stringify({
      callbackURL: `https://app.opengeni.test/account-auth?transaction=${transactionId}&social=complete`,
      errorURL: `https://app.opengeni.test/account-auth?transaction=${transactionId}&social=error`,
      codeVerifier: "verifier",
      expiresAt: Date.now() + 60_000,
      opengeniManagedAuth: {
        version: 1,
        provider: "google",
        transactionId,
        authorityHash: "a".repeat(64),
        transactionSecretHash: "b".repeat(64),
        expectedGeneration: "4",
        expectedActorEpoch: "2",
      },
    });
    const auth = {
      $context: Promise.resolve({
        internalAdapter: { findVerificationValue: async () => ({ value }) },
      }),
    };
    const request = new Request("https://app.opengeni.test/v1/auth/callback/google?state=opaque");
    await expect(
      resolveManagedAuthOAuthAttempt(auth as never, request, "google", "https://app.opengeni.test"),
    ).resolves.toEqual({
      transactionId,
      provider: "google",
      authorityHash: "a".repeat(64),
      transactionSecretHash: "b".repeat(64),
      expectedGeneration: "4",
      expectedActorEpoch: "2",
      returnOrigin: "https://app.opengeni.test",
    });
    // Sign-in may start on any public origin (the app or Opengeni Console).
    await expect(
      resolveManagedAuthOAuthAttempt(auth as never, request, "google", [
        "https://console.opengeni.test",
        "https://app.opengeni.test",
      ]),
    ).resolves.toMatchObject({ returnOrigin: "https://app.opengeni.test" });
    await expect(
      resolveManagedAuthOAuthAttempt(auth as never, request, "github", "https://app.opengeni.test"),
    ).resolves.toBeNull();
    await expect(
      resolveManagedAuthOAuthAttempt(
        auth as never,
        request,
        "google",
        "https://other.opengeni.test",
      ),
    ).resolves.toBeNull();
    const wrongErrorReturn = {
      $context: Promise.resolve({
        internalAdapter: {
          findVerificationValue: async () => ({
            value: value.replace(
              "https://app.opengeni.test/account-auth?transaction=" +
                transactionId +
                "&social=error",
              "https://attacker.test/account-auth?transaction=" + transactionId + "&social=error",
            ),
          }),
        },
      }),
    };
    await expect(
      resolveManagedAuthOAuthAttempt(
        wrongErrorReturn as never,
        request,
        "google",
        "https://app.opengeni.test",
      ),
    ).resolves.toBeNull();
  });

  test("isolates the callback to the one Better Auth state cookie", async () => {
    const auth = {
      $context: Promise.resolve({
        createAuthCookie: () => ({ name: "better-auth.state" }),
      }),
    };
    const original = new Request("https://app.opengeni.test/v1/auth/callback/google?state=opaque", {
      headers: {
        authorization: "Bearer ambient-secret",
        cookie: "selected_session=ambient; better-auth.state=oauth-state; unrelated=private",
        "x-forwarded-user": "ambient-user",
      },
    });
    const isolated = await isolatedManagedAuthOAuthCallbackRequest(auth as never, original);
    expect(isolated.stateCookieName).toBe("better-auth.state");
    expect(isolated.request.headers.get("cookie")).toBe("better-auth.state=oauth-state");
    expect(isolated.request.headers.has("authorization")).toBe(false);
    expect(isolated.request.headers.has("x-forwarded-user")).toBe(false);
  });
});

describe("managed user allowlist", () => {
  for (const provider of ["credential", "google", "github"]) {
    test(`rejects unlisted ${provider} signup and admits listed signup`, () => {
      const settings = {
        environment: "production" as const,
        allowedUserEmails: ["staff@example.com"],
      };
      expect(
        managedAuthUserCreateAdmission(
          settings,
          { email: "outsider@example.com", emailVerified: true },
          provider,
        ),
      ).toBe(false);
      expect(
        managedAuthUserCreateAdmission(
          settings,
          { email: "STAFF@example.com", emailVerified: true },
          provider,
        ),
      ).toBeUndefined();
    });
  }

  test("names an unlisted address as the reason, but not while sign-ups are paused", () => {
    const settings = { allowedUserEmails: ["staff@example.com"] };
    expect(managedAuthSignupEmailNotAllowed(settings, "outsider@example.com")).toBe(true);
    expect(managedAuthSignupEmailNotAllowed(settings, " STAFF@example.com")).toBe(false);
    expect(
      managedAuthSignupEmailNotAllowed({ allowedUserEmails: undefined }, "anyone@x.test"),
    ).toBe(false);
    expect(
      managedAuthSignupEmailNotAllowed(
        { ...settings, managedAuthNewSignupsEnabled: false },
        "outsider@example.com",
      ),
    ).toBe(false);
  });
});

describe("company domain and Microsoft-only sign-up", () => {
  const domain = {
    environment: "production" as const,
    allowedUserEmails: ["admin@example.com"],
    allowedUserEmailDomains: ["example.com"],
  };
  const noEmail = { ...domain, managedAuthRequireEmailVerification: false };

  test("admits an exact domain match only for an address its provider verified", () => {
    for (const provider of ["microsoft", "google"]) {
      expect(
        managedAuthUserCreateAdmission(
          domain,
          { email: "Colleague@Example.com", emailVerified: true },
          provider,
        ),
      ).toBeUndefined();
      expect(
        managedAuthUserCreateAdmission(
          domain,
          { email: "colleague@example.com", emailVerified: false },
          provider,
        ),
      ).toBe(false);
    }
    for (const email of ["x@team.example.com", "x@example.com.evil.test", "x@notexample.com"]) {
      expect(
        managedAuthUserCreateAdmission(domain, { email, emailVerified: true }, "microsoft"),
      ).toBe(false);
      expect(managedAuthSignupEmailNotAllowed(domain, email)).toBe(true);
      expect(managedAuthSignInEmailNotAllowed(domain, email)).toBe(true);
    }
    expect(managedAuthSignInEmailNotAllowed(domain, "colleague@example.com")).toBe(false);
  });

  test("GitHub, Apple and passkey never admit an address by its domain", () => {
    const withMicrosoft = { ...noEmail, managedAuthMicrosoftClientId: "client" };
    for (const providerId of ["github", "apple", "passkey"]) {
      expect(
        managedAuthUserCreateAdmission(
          domain,
          { email: "colleague@example.com", emailVerified: true },
          providerId,
        ),
      ).toBe(false);
      const input = { email: "colleague@example.com", providerId, firstAccountSetup: false };
      expect(managedAuthSignupRuleRefusal(domain, input)).toBe("email_not_allowed");
      // Where Microsoft is set up, the refusal points there.
      expect(managedAuthSignupRuleRefusal(withMicrosoft, input)).toBe("microsoft_only");
      // A listed address is unaffected.
      expect(
        managedAuthSignupRuleRefusal(domain, { ...input, email: "admin@example.com" }),
      ).toBeUndefined();
    }
    // Microsoft or Google with an unverified address gets the typed refusal.
    expect(
      managedAuthSignupRuleRefusal(domain, {
        email: "colleague@example.com",
        providerId: "microsoft",
        firstAccountSetup: false,
        emailVerified: false,
      }),
    ).toBe("email_not_allowed");
  });

  test("Google admits a domain address only from a Workspace account", () => {
    const workspace = { email: "colleague@example.com", email_verified: true, hd: "Example.com" };
    expect(managedGoogleEmailVerified(domain, workspace)).toBe(true);
    // A consumer Google account made with the work address has no `hd`.
    const { hd: _hd, ...consumer } = workspace;
    expect(managedGoogleEmailVerified(domain, consumer)).toBe(false);
    // `hd` is the Workspace's primary domain, so a secondary-domain address is admitted.
    expect(managedGoogleEmailVerified(domain, { ...workspace, hd: "primary.example" })).toBe(true);
    expect(managedGoogleEmailVerified(domain, { ...workspace, hd: " " })).toBe(false);
    expect(managedGoogleEmailVerified(domain, { ...workspace, email_verified: false })).toBe(false);
    // A listed address, or a deployment without a list, keeps Google's own verification.
    expect(managedGoogleEmailVerified(domain, { ...consumer, email: "admin@example.com" })).toBe(
      true,
    );
    expect(managedGoogleEmailVerified({}, consumer)).toBe(true);
    // The refusal then answers email_not_allowed.
    expect(
      managedAuthSignupRuleRefusal(domain, {
        email: consumer.email,
        providerId: "google",
        firstAccountSetup: false,
        emailVerified: managedGoogleEmailVerified(domain, consumer),
      }),
    ).toBe("email_not_allowed");
  });

  test("email sign-up at the domain needs email verification", () => {
    const input = { email: "colleague@example.com", providerId: "credential" };
    expect(managedAuthSignupRuleRefusal(domain, { ...input, firstAccountSetup: false })).toBe(
      undefined,
    );
    expect(managedAuthSignupRuleRefusal(noEmail, { ...input, firstAccountSetup: false })).toBe(
      "email_not_allowed",
    );
    // With Microsoft set up, the person is told to use it.
    expect(
      managedAuthSignupRuleRefusal(
        { ...noEmail, managedAuthMicrosoftClientId: "client" },
        { ...input, firstAccountSetup: false },
      ),
    ).toBe("microsoft_only");
    expect(
      managedAuthUserCreateAdmission(
        noEmail,
        { email: "colleague@example.com", emailVerified: false },
        "credential",
      ),
    ).toBe(false);
    // A listed address keeps working without email, as before.
    expect(
      managedAuthSignupRuleRefusal(noEmail, {
        email: "admin@example.com",
        providerId: "credential",
        firstAccountSetup: false,
      }),
    ).toBeUndefined();
    // Passkey sign-up never proves an address.
    expect(
      managedAuthSignupRuleRefusal(domain, {
        email: "colleague@example.com",
        providerId: "passkey",
        firstAccountSetup: false,
      }),
    ).toBe("email_not_allowed");
  });

  test("only the setup code or a listed address creates the first account", () => {
    expect(
      managedAuthUserCreateAdmission(
        domain,
        { email: "colleague@example.com", emailVerified: true },
        "microsoft",
        true,
      ),
    ).toBe(false);
    expect(
      managedAuthUserCreateAdmission(
        domain,
        { email: "admin@example.com", emailVerified: true },
        "microsoft",
        true,
      ),
    ).toBeUndefined();
    expect(
      managedAuthSignupRuleRefusal(noEmail, {
        email: "colleague@example.com",
        providerId: "credential",
        firstAccountSetup: true,
      }),
    ).toBeUndefined();
  });

  test("Microsoft-only refuses every other way to create an account but the setup code", () => {
    const only = { ...noEmail, managedAuthSignUpMicrosoftOnly: true };
    for (const providerId of ["credential", "google", "github", "passkey"]) {
      expect(
        managedAuthSignupRuleRefusal(only, {
          email: "admin@example.com",
          providerId,
          firstAccountSetup: false,
        }),
      ).toBe("microsoft_only");
    }
    expect(
      managedAuthSignupRuleRefusal(only, {
        email: "admin@example.com",
        providerId: "credential",
        firstAccountSetup: true,
      }),
    ).toBeUndefined();
    expect(
      managedAuthUserCreateAdmission(
        only,
        { email: "colleague@example.com", emailVerified: true },
        "microsoft",
      ),
    ).not.toBe(false);
    // An address that isn't admitted at all names the address, not the method.
    expect(
      managedAuthSignupRuleRefusal(only, {
        email: "outsider@elsewhere.test",
        providerId: "google",
        firstAccountSetup: false,
      }),
    ).toBe("email_not_allowed");
    // Hosted and other installs: nothing changes without the settings.
    expect(
      managedAuthSignupRuleRefusal(
        { environment: "production", allowedUserEmails: undefined },
        { email: "anyone@x.test", providerId: "google", firstAccountSetup: false },
      ),
    ).toBeUndefined();
  });
});

describe("paused new account sign-ups", () => {
  for (const provider of ["credential", "google", "github"]) {
    test(`refuses every new ${provider} user while sign-ups are paused`, () => {
      expect(
        managedAuthUserCreateAdmission(
          { environment: "production", managedAuthNewSignupsEnabled: false },
          { email: "new@example.com", emailVerified: true },
          provider,
        ),
      ).toBe(false);
      expect(
        managedAuthUserCreateAdmission(
          { environment: "production", managedAuthNewSignupsEnabled: true },
          { email: "new@example.com", emailVerified: true },
          provider,
        ),
      ).toBeUndefined();
    });
  }

  test("uses the hard provider switch, not only the client-overridable implicit one", () => {
    expect(managedAuthSocialSignupOptions({ managedAuthNewSignupsEnabled: true })).toEqual({});
    expect(managedAuthSocialSignupOptions({ managedAuthNewSignupsEnabled: false })).toEqual({
      disableImplicitSignUp: true,
      disableSignUp: true,
    });
  });
});
