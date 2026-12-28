import { z } from "zod";
import { EnvBoolean } from "./env-values";

export const signInFields = {
  signupChallengeEnabled: EnvBoolean.default(false),
  /**
   * Email sign-in also requires the signup challenge (credential stuffing).
   * Takes effect only while `signupChallengeEnabled` is on.
   */
  signInChallengeEnabled: EnvBoolean.default(false),
  signupChallengeSiteKey: z.string().optional(),
  signupChallengeSecretKey: z.string().optional(),
  signupChallengeHostnames: z.string().default(""),
  /**
   * Heedeo signup scoring (docs/signup-abuse-protection.md, "Heedeo shadow
   * scoring"). Active only when the operator mode (heedeoSignupMode) is not
   * off and both keys are set. The secret key stays on the server.
   */
  heedeoPublishableKey: z.string().trim().min(1).optional().catch(undefined),
  heedeoSecretKey: z.string().trim().min(1).optional().catch(undefined),
  heedeoApiUrl: z.string().url().default("https://app.heedeo.com").catch("https://app.heedeo.com"),
  heedeoScriptUrl: z
    .string()
    .url()
    .default("https://heedeo.dev/i.js")
    .catch("https://heedeo.dev/i.js"),
  /** Total budget for one signup evaluation, retry included; out-of-range values are clamped. */
  heedeoTimeoutMs: z.coerce
    .number()
    .catch(1_500)
    .transform((value) =>
      Number.isFinite(value) ? Math.min(5_000, Math.max(100, Math.round(value))) : 1_500,
    )
    .default(1_500),
  /**
   * More disposable-inbox mail domains or MX hosts (comma separated) for
   * signup checks, added to the built-in list. A domain matches itself and
   * its subdomains.
   */
  signupDisposableMailDomains: z.string().default(""),
  /**
   * Bound for the owner's mail domain MX lookup at organization setup, in
   * milliseconds; 0 turns the lookup off. A slow or failed lookup checks the
   * domain alone.
   */
  signupMailMxLookupTimeoutMs: z.coerce.number().int().nonnegative().max(10_000).default(1_500),
  betterAuthSecret: z.string().optional(),
  /** The Better Auth secret being retired: still verifies session cookies and
   * decrypts stored sign-in tokens, never signs or encrypts. Unset outside a
   * rotation. */
  betterAuthSecretPrevious: z.string().optional(),
  /** Keep Better Auth on versioned secrets. Set from the first Better Auth
   * rotation on and never unset: stored sign-in tokens written since then
   * carry a secret version that the single-secret configuration can't read. */
  betterAuthSecretVersioned: EnvBoolean.default(false),
  betterAuthAllowedHosts: z.string().default(""),
  betterAuthCookieDomain: z.string().optional(),
  /** Better Auth cookie name prefix; unset keeps Better Auth's default ("better-auth"). */
  betterAuthCookiePrefix: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u, "letters, digits, - and _ only")
    .optional(),
  betterAuthTrustedOrigins: z.string().default(""),
  managedAuthGoogleClientId: z.string().optional(),
  managedAuthGoogleClientSecret: z.string().optional(),
  managedAuthGithubClientId: z.string().optional(),
  managedAuthGithubClientSecret: z.string().optional(),
  managedAuthAppleClientId: z.string().optional(),
  managedAuthAppleTeamId: z.string().optional(),
  managedAuthAppleKeyId: z.string().optional(),
  managedAuthApplePrivateKey: z.string().optional(),
  managedAuthAppleAppBundleIdentifier: z.string().optional(),
  managedAuthMicrosoftClientId: z.string().optional(),
  managedAuthMicrosoftPrivateKey: z.string().optional(),
  managedAuthMicrosoftCertificateThumbprint: z.string().optional(),
  managedAuthMicrosoftClientSecret: z.string().optional(),
  // Microsoft sign-in through a single-tenant app registration: the Entra
  // tenant ID it is registered in. Unset signs in through `common`
  // (multi-tenant app with personal accounts).
  managedAuthMicrosoftTenantId: z
    .string()
    .trim()
    .toLowerCase()
    .regex(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
      "OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID must be the Entra tenant ID (a GUID, shown as Directory (tenant) ID on the app registration)",
    )
    .optional(),
  // Offer Entra ID single sign-on to every organization instead of only
  // those on the operator-only `enterprise` plan (self-hosted installs).
  entraSsoForAllOrganizations: EnvBoolean.default(false),
  // Rolling browser login-slot compatibility. Repository/deployment default is
  // deliberately legacy; changing to broker is an operator-authorized rollout.
  allowedUserEmails: z
    .array(z.email().transform((email) => email.toLowerCase()))
    .min(1)
    .optional(),
  // Addresses at these domains may also sign up, once the address is proven:
  // a verified email, or Microsoft vouching for it. An exact match, so
  // `example.com` does not admit `team.example.com`.
  allowedUserEmailDomains: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .regex(
          /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u,
          "OPENGENI_ALLOWED_USER_EMAIL_DOMAINS lists domains such as example.com, separated by commas (no @ and no wildcards)",
        ),
    )
    .min(1)
    .optional(),
  // Single-organization self-hosted deployments (docs/deployment.md, "One
  // organization for everyone who signs in"): every person who signs in with a
  // verified email (in the listed domains, when set) joins this organization
  // as a member instead of creating their own. Unset keeps ordinary
  // organization onboarding.
  defaultOrganizationId: z
    .string()
    .trim()
    .toLowerCase()
    .regex(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
      "OPENGENI_DEFAULT_ORGANIZATION_ID must be an organization id (a UUID)",
    )
    .optional(),
  defaultOrganizationEmailDomains: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .regex(
          /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u,
          "OPENGENI_DEFAULT_ORGANIZATION_EMAIL_DOMAINS entries must be email domains such as example.com",
        ),
    )
    .min(1)
    .optional(),
  // New accounts may be created only with Microsoft sign-in (the first
  // account, made with the setup code, excepted). Existing accounts keep
  // signing in as before. Needs Microsoft sign-in configured.
  managedAuthSignUpMicrosoftOnly: EnvBoolean.default(false),
  // While no account exists yet, email sign-up needs this code, so nobody who
  // learns an allowed address and the URL can create that account first. The
  // Helm self-host profile generates it. Unset asks for no code.
  firstAccountSetupCode: z
    .string()
    .trim()
    .min(16, "OPENGENI_FIRST_ACCOUNT_SETUP_CODE must be at least 16 characters")
    .optional(),
  managedAuthSessionSetMode: z.enum(["legacy", "dual", "broker"]).default("legacy"),
  // Owners and admins confirm admin changes in a browser session confirmed
  // with a passkey (CASA 3.3.1). Off by default; production sets required.
  // Applies only where passkey sign-in is offered.
  adminPasskeyStepUp: z.enum(["off", "required"]).default("off"),
  aiProcessingConsentProviders: z.array(z.string().trim().min(1)).default([]),
  aiProcessingConsentPrivacyUrl: z.url({ protocol: /^https$/u }).optional(),
  // URL schemes the native app may receive its sign-in code on
  // (`<scheme>://auth/callback`). A host shipping its own build of the app
  // adds its scheme here.
  nativeAppSchemes: z
    .array(z.string().regex(/^[a-z][a-z0-9+.-]{1,63}$/u))
    .min(1)
    .default(["opengeni"]),
  // Bundle identifiers / package names of native app builds allowed to
  // register for push, and the provider credentials that push to them. Push
  // stays off for a platform until its credentials are set.
  nativeAppIds: z
    .array(z.string().regex(/^[A-Za-z0-9._-]{1,255}$/u))
    .min(1)
    .default(["ai.opengeni.app"]),
  apnsKeyId: z
    .string()
    .regex(/^[A-Z0-9]{10}$/u)
    .optional(),
  apnsTeamId: z
    .string()
    .regex(/^[A-Z0-9]{10}$/u)
    .optional(),
  // The APNs auth key (.p8 PEM). Literal "\n" sequences are accepted.
  apnsPrivateKey: z.string().min(1).optional(),
  // A Firebase service account JSON with the Cloud Messaging API role.
  fcmServiceAccountJson: z.string().min(1).optional(),
  // Deployment ceiling for new managed accounts. When false, managed auth
  // refuses every new Better Auth account (email/password sign-up and implicit
  // Google/GitHub sign-up) while existing sign-in, sessions, password reset,
  // email verification, and invitation-bound account setup keep working. Read
  // at startup; the 0585 runtime switch pauses sign-ups without a restart.
  managedAuthNewSignupsEnabled: EnvBoolean.default(true),
  // Lets a person create a managed account with only a passkey: no email
  // address and no password. Off by default, because such an account has no
  // email to verify, invite, notify or recover through; the deployment's
  // sign-up switches, signup challenge and email allowlist still apply (an
  // allowlist refuses passkey-only accounts). Passkey sign-in, and adding a
  // passkey to an existing account, need no setting.
  managedAuthPasskeySignUpEnabled: EnvBoolean.default(false),
  // Unset retains environment-based verification (required outside local).
  managedAuthRequireEmailVerification: EnvBoolean.optional(),
  // Refuse new passwords found in the Have I Been Pwned breached-password
  // corpus (k-anonymity lookup; only a 5-character SHA-1 prefix leaves the
  // API). Unset checks outside local and test. An unreachable lookup never
  // blocks sign-up or a password change.
  managedAuthBreachedPasswordCheck: EnvBoolean.optional(),
  // Query transport is an explicit second-stage rollout. A pre-compatibility
  // web image understands only fragment bearers, so API replicas must keep
  // generating fragment links until the compatible web fleet has converged.
  organizationUserSetupEmailTokenTransport: z.enum(["fragment", "query"]).default("fragment"),
  // Query-bearing setup links may appear in controller/edge error logs even
  // when access logs and request tracing are disabled. This explicit operator
  // confirmation keeps query transport fail closed until that separate sink is
  // proven sanitized.
  organizationUserSetupQueryEdgeSanitizationConfirmed: EnvBoolean.default(false),
};
