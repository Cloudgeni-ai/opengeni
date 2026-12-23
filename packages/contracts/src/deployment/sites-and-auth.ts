import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { defineModelContractSchema } from "../models/capabilities";

/** Published Sites facts the console needs to offer publishing (from OPENGENI_SITES_*). */
export const ClientSitesConfig = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Sites live at `<label>.<domain>`. */
      domain: primitives.nonEmptyString,
      /** `public` access may be chosen. */
      publicEnabled: primitives.boolean,
      /** Agents may run for signed-out guests of public Sites. */
      publicAgentsEnabled: primitives.boolean,
      /** `public` means any signed-in user; there are no guests. */
      loginOnly: primitives.boolean,
      /** Every Site is served with noindex. */
      forceNoindex: primitives.boolean,
    })
    .strict(),
);

export type ClientSitesConfig = z.infer<typeof ClientSitesConfig>;

export const ClientAuthConfig = /* @__PURE__ */ defineModelContractSchema(() =>
  z.discriminatedUnion("mode", [
    z.object({
      mode: z.literal("none"),
    }),
    z.object({
      mode: z.literal("deploymentKey"),
      headerName: z.literal("x-opengeni-access-key"),
    }),
    z.object({
      mode: z.literal("configuredToken"),
      headerName: z.literal("authorization"),
      scheme: z.literal("bearer"),
    }),
    z.object({
      mode: z.literal("managedSession"),
      session: z.literal("cookie"),
      emailVerificationRequired: primitives.boolean.default(true),
      socialProviders: z
        .array(z.enum(["google", "github", "apple", "microsoft"]))
        .max(4)
        .default([]),
      // False while the deployment has paused new account creation (launch-load
      // safety switch). Sign-in for existing accounts stays available.
      newSignupsEnabled: primitives.boolean.default(true),
      signupChallengeSiteKey: z.string().optional(),
      /** Email sign-in also needs the challenge (same site key); omitted means no. */
      signInChallengeRequired: primitives.boolean.optional(),
      /** Email sign-up for the first account needs the install's setup code; omitted means no. */
      setupCodeRequired: primitives.boolean.optional(),
      /** New accounts are created only with Microsoft sign-in; omitted means no. */
      signUpMicrosoftOnly: primitives.boolean.optional(),
      /** Heedeo signup scoring's browser script; present only while scoring is on. */
      heedeo: z
        .object({ publishableKey: z.string(), scriptUrl: z.string() })
        .optional()
        .catch(undefined),
      // Sign in with a passkey, and add passkeys to an account in Security.
      passkeySignIn: primitives.boolean.default(false),
      // Create an account with only a passkey: no email address or password.
      passkeySignUp: primitives.boolean.default(false),
    }),
  ]),
);

export type ClientAuthConfig = z.infer<typeof ClientAuthConfig>;

/**
 * Error code returned (HTTP 403, `{ code, message }`) when a managed deployment
 * has paused new account creation. OAuth sign-up refusals redirect with
 * Better Auth's `error=signup_disabled` instead.
 */
export const MANAGED_AUTH_NEW_SIGNUPS_PAUSED_CODE = "NEW_SIGNUPS_PAUSED" as const;

/**
 * Error code returned (HTTP 403, `{ code, message }`) when a deployment that
 * restricts accounts to listed email addresses (`allowedUserEmails`) refuses to
 * create an account for an address that isn't on the list.
 * OAuth sign-up refusals redirect with `error=signup_email_not_allowed` instead.
 */
export const MANAGED_AUTH_SIGNUP_EMAIL_NOT_ALLOWED_CODE = "SIGNUP_EMAIL_NOT_ALLOWED" as const;

/**
 * Error code returned (HTTP 403, `{ code, message }`) when a deployment that
 * creates new accounts only with Microsoft sign-in refuses another sign-up
 * method. OAuth sign-up refusals redirect with `error=signup_microsoft_only`.
 */
export const MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY_CODE = "SIGNUP_MICROSOFT_ONLY" as const;

/**
 * Error code returned (HTTP 403, `{ code, message }`) when a deployment that
 * restricts accounts to listed email addresses (`allowedUserEmails`) refuses to
 * sign in an address that isn't on the list. Email sign-in decides it before
 * the password is checked, so the refusal says nothing about the password.
 * OAuth sign-in refusals redirect with `error=sign_in_email_not_allowed` instead.
 */
export const MANAGED_AUTH_SIGN_IN_EMAIL_NOT_ALLOWED_CODE = "SIGN_IN_EMAIL_NOT_ALLOWED" as const;

/**
 * Error code returned (HTTP 403, `{ code, message }`) when email sign-up for a
 * deployment's first account comes without the install's setup code
 * (`OPENGENI_FIRST_ACCOUNT_SETUP_CODE`), or with a wrong one.
 */
export const MANAGED_AUTH_SETUP_CODE_REQUIRED_CODE = "SETUP_CODE_REQUIRED" as const;
