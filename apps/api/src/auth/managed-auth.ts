import { betterAuthLogArguments, betterAuthLogText } from "./better-auth-log";
import {
  MANAGED_AUTH_NEW_PASSWORD_FIELDS,
  ManagedAuthPasswordCompromisedError,
  managedAuthBreachedPasswordCheckEnabled,
  managedAuthPasswordBreached,
  type PasswordBreachLookup,
} from "./password-breach";
import {
  heedeoSignupAdmission,
  heedeoSignupAdmissionBeforeAnswer,
  heedeoSignupContinuation,
  recordHeedeoSignupAfterCreate,
} from "./heedeo-signup";
import {
  currentSignupChallengeVerified,
  requireSignupChallenge,
  runWithSignupChallenge,
} from "./signup-challenge";
import {
  createDatabaseFirstAccountSetupGate,
  firstAccountSetupCodeMatches,
  ManagedAuthSetupCodeRequiredError,
  type FirstAccountSetupGate,
} from "./first-account-setup";
import {
  canonicalPublicOrigin,
  managedUserEmailAdmission,
  managedUserEmailAllowed,
  managedUserEmailDomainAllowed,
  type Settings,
  invalidConnectionSetting,
} from "@opengeni/config";
import {
  MANAGED_AUTH_NEW_SIGNUPS_PAUSED_CODE,
  MANAGED_AUTH_SIGN_IN_EMAIL_NOT_ALLOWED_CODE,
  MANAGED_AUTH_SIGNUP_EMAIL_NOT_ALLOWED_CODE,
  MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY_CODE,
} from "@opengeni/contracts";
import { ManagedSignInProvider } from "@opengeni/contracts/managed-sign-in-methods";
import { isConsoleHostname } from "@opengeni/contracts/console-sign-in";
import {
  configureManagedUserAdmission,
  configureManagedUserDomainAdmission,
  recordManagedAuthLoggedFailure,
  type ManagedAuth,
  type ManagedEmailDeliveryResult,
  type ManagedEmailMessage,
  type ManagedEmailTransport,
} from "@opengeni/core";
import type {
  Database,
  DatabaseCredentialEventListener,
  DatabasePasswordFiles,
  RotatingDatabasePassword,
} from "@opengeni/db";
import {
  databasePasswordFileOptions,
  ensureManagedAccessForUser,
  isEntraSsoDomain,
  logDatabaseCredentialEvent,
  observeDatabaseCredentialEvents,
  rotatingDatabasePasswordFor,
  tagDatabaseLoginAttempt,
  withDatabaseAuthenticationRetry,
} from "@opengeni/db";
import {
  ensureCanonicalHumanIdentityForAuthUser,
  getCanonicalHumanIdentityProjection,
  getCanonicalHumanExactLoginBindingForAuthUser,
  synchronizeCanonicalHumanLoginBindings,
} from "@opengeni/db/canonical-human-identities";
import type { Observability } from "@opengeni/observability";
import { BASE_ERROR_CODES, betterAuth } from "better-auth";
import { APIError, createEmailVerificationToken } from "better-auth/api";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { sql } from "drizzle-orm";
import { PostgresDialect } from "kysely";
import { Client, Pool, type ClientConfig, type PoolClient, type PoolConfig } from "pg";
import { parse as parseConnectionString } from "pg-connection-string";

import { TRUSTED_CLIENT_ADDRESS_HEADER } from "../http/request-source";
import { decideCanonicalHumanSessionAdmission } from "./canonical-human-session-admission";
import {
  MANAGED_EMAIL_PROVIDER_QUOTA_EXCEEDED,
  MANAGED_EMAIL_PROVIDER_THROTTLED,
  MANAGED_EMAIL_RECIPIENT_REFUSED,
} from "./managed-email";
import {
  createManagedAuthEmailThrottleHook,
  MANAGED_AUTH_BETTER_AUTH_RATE_LIMIT_RULES,
} from "./managed-auth-rate-limits";
import {
  deferSignedOutManagedAuthEmail,
  handleManagedAuthRequest,
  MANAGED_AUTH_DEFERRED_EMAIL_STAND_IN,
  managedAuthDeferredEmailStandInActive,
  managedAuthDeferredSignUpEmail,
} from "./managed-auth-deferred-email";
import { deliverManagedSignInNotification } from "./managed-sign-in-notifications";
import {
  endSessionsAfterPasswordReset,
  managedPasswordResetPlugin,
  runManagedPasswordReset,
} from "./managed-password-reset";
import { managedAuthSecretOptions } from "./managed-auth-secret-rotation";
import { managedAppleProviderOptions } from "./apple-sign-in";
import { managedMicrosoftProviderOptions } from "./microsoft-sign-in";
import {
  admitEntraSsoSession,
  admitMicrosoftLink,
  completeEntraSsoSignIn,
} from "./entra-sso-sign-in";
import {
  createManagedAuthNewSignupsGate,
  type ManagedAuthNewSignupsGate,
} from "./new-signups-gate";
import {
  currentManagedSignUpPasswordHash,
  invalidManagedVerificationLink,
  managedSignUpOfVerificationRequest,
  managedSignUpRequestFields,
  managedSignUpVerificationClaims,
  refuseChangeEmailVerificationLink,
  replaceManagedSignUpPassword,
  verifyManagedSignUpEmail,
} from "./managed-sign-up-verification";
import { createSignupFunnelMetrics, recordManagedAccountPlacement } from "./signup-funnel-metrics";
import { joinDefaultOrganization, placeNewManagedAccount } from "./default-organization";
import {
  currentManagedAuthProviderId,
  currentManagedAuthAttemptId,
  recordCurrentManagedAuthSession,
  shouldDiscardCurrentManagedAuthProviderSession,
  currentManagedSignInConnectIntent,
} from "./managed-auth-attempt-context";

// Only used when no Better Auth secret is configured (local development);
// the email throttle key is a content-free digest either way.
const MANAGED_AUTH_EMAIL_THROTTLE_FALLBACK_KEY = "opengeni:managed-auth:email-throttle:local";

// `ManagedAuth` (the Better Auth `Auth<any>` alias) is owned by @opengeni/core
// (`managed-auth-type.ts`) — `dependencies.ts`/`access` reference it as a
// type-only slot. We re-export it from this construction site so existing
// importers (`app.ts`) keep the same import path.
export type { ManagedAuth };

export function managedAuthRequiresEmailVerification(
  settings: Pick<Settings, "environment" | "managedAuthRequireEmailVerification">,
): boolean {
  return settings.managedAuthRequireEmailVerification ?? settings.environment !== "local";
}

export function managedAuthUserCreateOverride(
  settings: Pick<Settings, "environment" | "managedAuthRequireEmailVerification">,
  user: { emailVerified: boolean } & Record<string, unknown>,
): { data: typeof user } | undefined {
  if (managedAuthRequiresEmailVerification(settings)) return undefined;
  return { data: { ...user, emailVerified: true } };
}

export const MANAGED_AUTH_NEW_SIGNUPS_PAUSED_MESSAGE =
  "We're at capacity for new accounts right now. Please try again later.";

/**
 * Typed refusal for a new account while the deployment has paused sign-ups.
 * Existing accounts are unaffected; the body mirrors Better Auth's
 * `{ code, message }` error shape so browser and SDK callers parse it alike.
 */
export function managedAuthNewSignupsPausedResponse(): Response {
  return Response.json(
    {
      code: MANAGED_AUTH_NEW_SIGNUPS_PAUSED_CODE,
      message: MANAGED_AUTH_NEW_SIGNUPS_PAUSED_MESSAGE,
    },
    { status: 403, headers: { "cache-control": "no-store" } },
  );
}

/**
 * Thrown from the user-create hook while the runtime switch has paused new
 * sign-ups. Better Auth returns it as `403 { code: "NEW_SIGNUPS_PAUSED" }` on
 * email sign-up, and its OAuth callback turns the message into the
 * `error=signup_disabled` redirect it also uses for a static provider refusal.
 */
export class ManagedAuthNewSignupsPausedError extends APIError {
  constructor() {
    super("FORBIDDEN", { code: MANAGED_AUTH_NEW_SIGNUPS_PAUSED_CODE, message: "signup disabled" });
  }
}

/**
 * Thrown from the user-create hook when a deployment that restricts accounts to
 * `allowedUserEmails` is asked to create an account for an address that isn't on
 * the list. Better Auth returns it as `403 { code: "SIGNUP_EMAIL_NOT_ALLOWED" }` on
 * email and passkey sign-up, and its OAuth callback turns the message into
 * `error=signup_email_not_allowed`, so the sign-in page can say to ask whoever
 * runs the service to allow the address instead of offering a retry that can
 * never succeed. Allowed and refused addresses already got different
 * responses, so this reveals nothing new.
 */
export class ManagedAuthSignupEmailNotAllowedError extends APIError {
  constructor() {
    super("FORBIDDEN", {
      code: MANAGED_AUTH_SIGNUP_EMAIL_NOT_ALLOWED_CODE,
      message: "signup email not allowed",
    });
  }
}

/** True when the user-create hook refuses only because the address isn't on the allowed list. */
export function managedAuthSignupEmailNotAllowed(
  settings: Pick<Settings, "allowedUserEmails" | "allowedUserEmailDomains"> &
    Partial<Pick<Settings, "managedAuthNewSignupsEnabled">>,
  email: unknown,
): boolean {
  return (
    settings.managedAuthNewSignupsEnabled !== false &&
    managedUserEmailAdmission(settings, email) === false
  );
}

/**
 * Thrown when a deployment that creates new accounts only with Microsoft
 * sign-in (`OPENGENI_MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY`) is asked to create one
 * another way. Better Auth returns it as `403 { code: "SIGNUP_MICROSOFT_ONLY" }`;
 * an OAuth callback redirects with `error=signup_microsoft_only`.
 */
export class ManagedAuthSignupMicrosoftOnlyError extends APIError {
  constructor() {
    super("FORBIDDEN", {
      code: MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY_CODE,
      message: "signup microsoft only",
    });
  }
}

/**
 * The deployment's sign-up rules for one new account, beyond the address list.
 *
 * - The first account, made with the setup code (`firstAccountSetup` with
 *   email sign-up), is the person who installed it: the rules below don't
 *   apply to it.
 * - With Microsoft-only sign-up, any other method is refused.
 * - An address admitted only by its domain needs proof from the domain's own
 *   identity provider that whoever signs up owns it: Microsoft or Google with
 *   a verified email, or email sign-up with email verification on. GitHub,
 *   Apple and passkey never admit a domain match: an address verified there
 *   once stays verified after its owner leaves the company. Where Microsoft
 *   is set up, the refusal says to use it. While no account exists, only the
 *   setup code or a listed address can make the first one.
 */
export function managedAuthSignupRuleRefusal(
  settings: Pick<Settings, "allowedUserEmails" | "environment"> &
    Partial<
      Pick<
        Settings,
        | "allowedUserEmailDomains"
        | "managedAuthSignUpMicrosoftOnly"
        | "managedAuthRequireEmailVerification"
        | "managedAuthMicrosoftClientId"
      >
    >,
  input: {
    email: unknown;
    providerId: string;
    firstAccountSetup: boolean;
    emailVerified?: boolean;
  },
): "email_not_allowed" | "microsoft_only" | undefined {
  const admission = managedUserEmailAdmission(settings, input.email);
  if (admission === false) return "email_not_allowed";
  const setupCodeAccount = input.firstAccountSetup && input.providerId === "credential";
  if (setupCodeAccount) return undefined;
  if (settings.managedAuthSignUpMicrosoftOnly && input.providerId !== "microsoft") {
    return "microsoft_only";
  }
  if (admission !== "domain") return undefined;
  if (input.firstAccountSetup) return "email_not_allowed";
  if (input.providerId === "microsoft" || input.providerId === "google") {
    return input.emailVerified === false ? "email_not_allowed" : undefined;
  }
  if (input.providerId === "credential" && managedAuthRequiresEmailVerification(settings)) {
    return undefined;
  }
  return settings.managedAuthMicrosoftClientId ? "microsoft_only" : "email_not_allowed";
}

/**
 * Whether Google vouches for the address. One the deployment admits only by
 * its domain needs a Google Workspace account (`hd`, the Workspace's primary
 * domain, so it may differ for an address on a secondary domain; a Workspace
 * address is always on a domain its organization verified). A consumer Google
 * account made with a company address stays verified after its owner leaves.
 */
export function managedGoogleEmailVerified(
  settings: {
    allowedUserEmails?: readonly string[] | undefined;
    allowedUserEmailDomains?: readonly string[] | undefined;
  },
  profile: { email?: unknown; email_verified?: unknown; hd?: unknown },
): boolean {
  if (profile.email_verified !== true) return false;
  if (managedUserEmailAdmission(settings, profile.email) !== "domain") return true;
  return typeof profile.hd === "string" && profile.hd.trim() !== "";
}

/**
 * Thrown when a deployment that restricts accounts to `allowedUserEmails` is
 * asked to sign in an address that isn't on the list. Without it, the session
 * hook's refusal reached the person as Better Auth's generic
 * `401 FAILED_TO_CREATE_SESSION`, which reads like an outage. Better Auth
 * returns it as `403 { code: "SIGN_IN_EMAIL_NOT_ALLOWED" }`; an OAuth callback
 * redirects with `error=sign_in_email_not_allowed` (see
 * {@link managedAuthOAuthCallbackRefusal}).
 */
export class ManagedAuthSignInEmailNotAllowedError extends APIError {
  constructor() {
    super("FORBIDDEN", {
      code: MANAGED_AUTH_SIGN_IN_EMAIL_NOT_ALLOWED_CODE,
      message: "sign in email not allowed",
    });
  }
}

/**
 * True when email sign-in must be refused because the deployment restricts
 * accounts to listed addresses and this one isn't listed. Email sign-in checks
 * this before Better Auth verifies the password, so the same refusal comes
 * back whether the password was right, wrong, or the account doesn't exist.
 */
export function managedAuthSignInEmailNotAllowed(
  settings: Pick<Settings, "allowedUserEmails" | "allowedUserEmailDomains">,
  email: unknown,
): boolean {
  return (
    settings.allowedUserEmails !== undefined &&
    typeof email === "string" &&
    email.trim() !== "" &&
    managedUserEmailAdmission(settings, email) === false
  );
}

/**
 * A user-create refusal raised during an OAuth callback becomes the callback's
 * `error=` redirect value. Better Auth 1.7 redirects with the error's code;
 * the sign-in page and clients read the documented values (`signup_disabled`,
 * `signup_email_not_allowed`, `signup_challenge_required`,
 * `sign_in_email_not_allowed`), which are each refusal's message with spaces
 * as underscores, as Better Auth 1.6 built them. Refusals on every other path
 * keep their typed JSON code.
 */
export function managedAuthOAuthCallbackRefusal(error: unknown, path: string | undefined): unknown {
  if (!(error instanceof APIError) || !path?.startsWith("/callback/")) return error;
  const message = error.body?.message ?? error.message;
  if (!message) return error;
  return new APIError(error.status, { code: message.split(" ").join("_"), message });
}

/**
 * The Microsoft OAuth callback itself, where Microsoft has just signed the
 * person in. Console and app handoffs run under the original session's
 * provider but never on this path.
 */
export function isMicrosoftOAuthCallback(
  context: { path?: string | undefined; params?: unknown } | null | undefined,
): boolean {
  const params = context?.params as { id?: unknown } | undefined;
  return (
    currentManagedAuthProviderId() === "microsoft" &&
    Boolean(context?.path?.startsWith("/callback/")) &&
    params?.id === "microsoft"
  );
}

export function managedAuthUserCreateAdmission(
  settings: Pick<Settings, "environment" | "allowedUserEmails"> &
    Partial<
      Pick<
        Settings,
        | "managedAuthNewSignupsEnabled"
        | "managedAuthRequireEmailVerification"
        | "allowedUserEmailDomains"
        | "managedAuthSignUpMicrosoftOnly"
        | "managedAuthMicrosoftClientId"
      >
    >,
  user: { emailVerified: boolean } & Record<string, unknown>,
  providerId: string,
  firstAccountSetup = false,
): { data: typeof user } | false | undefined {
  // Backstop for every Better Auth user-create path. Invited-user account
  // setup does not create users through Better Auth, so it is unaffected.
  if (settings.managedAuthNewSignupsEnabled === false) return false;
  if (
    !managedUserEmailAllowed(settings.allowedUserEmails, user.email) &&
    !managedUserEmailDomainAllowed(settings.allowedUserEmailDomains, user.email)
  ) {
    return false;
  }
  if (
    managedAuthSignupRuleRefusal(settings, {
      email: user.email,
      providerId,
      firstAccountSetup,
      emailVerified: user.emailVerified,
    })
  ) {
    return false;
  }
  // `.invalid` addresses (RFC 2606) reach no one. Only passkey sign-up stores
  // one, as the placeholder of an account without an email address; an
  // account created any other way with such an address would pass for one.
  if (
    providerId !== "passkey" &&
    typeof user.email === "string" &&
    user.email.trim().toLowerCase().endsWith(".invalid")
  ) {
    return false;
  }
  if (
    (settings.environment !== "local" || managedAuthRequiresEmailVerification(settings)) &&
    providerId !== "credential" &&
    !user.emailVerified
  ) {
    return false;
  }
  return managedAuthUserCreateOverride(settings, user);
}

/**
 * Per-provider Better Auth options while sign-ups are paused. A social sign-in
 * for an existing human still signs in (and may link a verified provider);
 * an unknown human is redirected back with `error=signup_disabled`.
 * `disableSignUp` is the hard switch: `disableImplicitSignUp` alone can be
 * overridden by a client-supplied `requestSignUp`.
 */
export function managedAuthSocialSignupOptions(
  settings: Pick<Settings, "managedAuthNewSignupsEnabled">,
): { disableImplicitSignUp?: true; disableSignUp?: true } {
  return settings.managedAuthNewSignupsEnabled
    ? {}
    : { disableImplicitSignUp: true, disableSignUp: true };
}

/** Keep Better Auth password policy and storage format behind this boundary. */
export async function hashManagedAuthPassword(password: string): Promise<string> {
  return await hashPassword(password);
}

export async function verifyManagedAuthPassword(password: string, hash: string): Promise<boolean> {
  return await verifyPassword({ password, hash });
}

type ManagedAuthPoolObservability = Pick<Observability, "warn" | "incrementCounter">;
type ManagedAuthObservability = Pick<Observability, "warn" | "incrementCounter" | "info">;

/** Better Auth 1.7's warning when a password reset names no account. */
export const BETTER_AUTH_RESET_USER_NOT_FOUND = "Reset Password: User not found";

/** Password length limits (Better Auth's defaults, stated so hooks can read them). */
const MANAGED_AUTH_MIN_PASSWORD_LENGTH = 8;
const MANAGED_AUTH_MAX_PASSWORD_LENGTH = 128;

/**
 * Re-enters the email sign-up's own contexts (its signup challenge proof and
 * Heedeo request and verdict), which the user-create hook reads, for a replay
 * that runs outside the request.
 */
function managedSignUpContexts(): <T>(operation: () => Promise<T>) => Promise<T> {
  const challenge = currentSignupChallengeVerified();
  const heedeo = heedeoSignupContinuation();
  return <T>(operation: () => Promise<T>): Promise<T> => {
    const withHeedeo = heedeo ? () => heedeo(operation) : operation;
    return challenge === undefined ? withHeedeo() : runWithSignupChallenge(challenge, withHeedeo);
  };
}

/**
 * Better Auth's console output with every argument projected through
 * `betterAuthLogArguments`, so request bodies, tokens, links and addresses
 * never reach the log. The raw failures still go, in process only, to the
 * session-lookup boundary so a lost database connection behind its generic
 * INTERNAL_SERVER_ERROR stays recognizable (see `withManagedAuthSessionLookup`).
 */
export function logBetterAuthMessage(
  level: "debug" | "info" | "warn" | "error",
  message: string,
  ...args: unknown[]
): void {
  if (level === "error") recordManagedAuthLoggedFailure(args);
  // A deferred signed-out reset is answered for an address no account has
  // (managed-auth-deferred-email.ts); that lookup is not a missing account.
  if (
    level === "warn" &&
    message === BETTER_AUTH_RESET_USER_NOT_FOUND &&
    managedAuthDeferredEmailStandInActive()
  ) {
    return;
  }
  const line = `${new Date().toISOString()} ${level.toUpperCase()} [Better Auth]: ${betterAuthLogText(String(message))}`;
  const logged = betterAuthLogArguments(args);
  if (level === "error") console.error(line, ...logged);
  else if (level === "warn") console.warn(line, ...logged);
  else console.log(line, ...logged);
}

/**
 * Bounded pool settings for Better Auth's dedicated `pg` pool. A connection
 * attempt fails after 10 s instead of queueing requests indefinitely while the
 * database is unreachable, and connections close when idle and recycle within
 * 30 minutes so a pooler- or failover-replaced backend is not held forever.
 * This pool runs only Better Auth's few unnamed statements, so its backends stay
 * small; the application pools' OPENGENI_DATABASE_POOL_* settings do not apply.
 */
export const MANAGED_AUTH_DATABASE_POOL_OPTIONS = {
  max: 10,
  connectionTimeoutMillis: 10_000,
  idleTimeoutMillis: 30_000,
  maxLifetimeSeconds: 1_800,
  keepAlive: true,
} as const satisfies PoolConfig;

// libpq's encrypt-without-verifying modes, which plain `pg` reads as
// verify-full. Every other mode keeps `pg`'s reading: `verify-ca` without a URL
// CA would throw under libpq compatibility, and a URL CA keeps full
// verification as before.
const UNVERIFIED_LIBPQ_SSL_MODES = new Set(["prefer", "require"]);

/**
 * The connection fields of OPENGENI_DATABASE_URL for Better Auth's `pg` pool,
 * reading `sslmode=require` and `prefer` as libpq and the application's own
 * database pools do: encrypt without verifying the server certificate. Plain
 * `pg` would verify them, so a URL the rest of Opengeni connects with would
 * fail sign-in against a private CA such as Amazon RDS's. `verify-ca` and
 * `verify-full` still verify (trust a private CA with NODE_EXTRA_CA_CERTS). A
 * URL that sets `uselibpqcompat` or `sslrootcert`, or uses `pg`'s own
 * `sslmode=no-verify`, keeps `pg`'s reading.
 */
export function managedAuthConnectionConfig(databaseUrl: string): PoolConfig {
  let query: URLSearchParams | null = null;
  try {
    query = new URL(databaseUrl).searchParams;
  } catch {
    // Not a URL `pg-connection-string` reads with query parameters.
  }
  const libpq =
    query !== null &&
    !query.has("uselibpqcompat") &&
    !query.has("sslrootcert") &&
    UNVERIFIED_LIBPQ_SSL_MODES.has(query.get("sslmode") ?? "");
  try {
    return parseConnectionString(
      databaseUrl,
      libpq ? { useLibpqCompat: true } : undefined,
    ) as unknown as PoolConfig;
  } catch (error) {
    // The parser's own error repeats the URL, password included.
    if (!(error instanceof TypeError || error instanceof URIError)) throw error;
    throw invalidConnectionSetting(
      "OPENGENI_DATABASE_URL",
      "must be a postgres:// URL with a single host for sign-in",
    );
  }
}

/**
 * Better Auth's `pg` pool. When the server closes a connection (a restart,
 * failover, or maintenance window) `pg` emits `error`: on the pool for an idle
 * client, and on the client itself for one checked out by Better Auth's query
 * layer. Without listeners either becomes an uncaught exception and the API's
 * fatal process boundary exits. Both listeners record one content-free signal
 * and keep serving. The pool has already discarded a failed idle client and
 * opens a fresh connection for the next checkout; a checked-out client's
 * in-flight query already rejects to its caller, and the pool discards the
 * dead client on release. An idle client's error also reaches its own
 * listener, so that listener records only while the client is checked out,
 * and at most once per checkout.
 */
export function createManagedAuthDatabasePool(
  databaseUrl: string,
  observability?: ManagedAuthPoolObservability,
  passwordFiles?: DatabasePasswordFiles,
  onCredentialEvent: DatabaseCredentialEventListener = observability
    ? observeDatabaseCredentialEvents("managed-auth", observability)
    : logDatabaseCredentialEvent("managed-auth"),
): Pool {
  const credential = rotatingDatabasePasswordFor(databaseUrl, passwordFiles, onCredentialEvent);
  const pool = new Pool(
    credential
      ? {
          ...MANAGED_AUTH_DATABASE_POOL_OPTIONS,
          // `pg` lets a connectionString's password override a password
          // function, so pass the parsed fields instead, merged the way `pg`
          // merges them, with the file-backed password read on every new
          // connection.
          ...managedAuthConnectionConfig(databaseUrl),
          password: () => credential.password(),
          Client: rotatingPasswordClient(credential) as unknown as PoolConfig["Client"],
        }
      : { ...managedAuthConnectionConfig(databaseUrl), ...MANAGED_AUTH_DATABASE_POOL_OPTIONS },
  );
  if (credential) retryConnectAfterAuthenticationFailure(pool, credential);
  const checkedOut = new WeakSet<object>();
  pool.on("acquire", (client) => checkedOut.add(client));
  pool.on("release", (_error, client) => checkedOut.delete(client));
  pool.on("connect", (client) => {
    client.on("error", () => {
      // One lost connection can emit twice (the server's termination
      // message, then the socket end), so count it once.
      if (checkedOut.delete(client)) {
        recordManagedAuthPoolError(observability, "checked_out_connection_failed");
      }
    });
  });
  pool.on("error", () => recordManagedAuthPoolError(observability, "idle_connection_discarded"));
  return pool;
}

/**
 * A `pg` client class whose login records the file-backed password it used,
 * and whose connect error names that login, so a 28P01 is attributed to the
 * password this client actually tried rather than to whatever the pool
 * selects by the time the refusal arrives. Each `pg` client logs in once.
 * The login's identity is a private empty object, never the client: after a
 * refused login `pg` keeps the password it tried on the client.
 */
export function rotatingPasswordClient(credential: RotatingDatabasePassword): typeof Client {
  return class RotatingPasswordClient extends Client {
    readonly #login: object = {};

    constructor(config?: string | ClientConfig) {
      super(config);
      // `pg` asks `this.password()` once, while this client logs in.
      (this as unknown as { password: () => Promise<string> }).password = () =>
        credential.password(this.#login);
    }

    override connect(): Promise<Client>;
    override connect(callback: ((err: Error) => void) | ((err: null, c: Client) => void)): void;
    override connect(
      callback?: ((err: Error) => void) | ((err: null, c: Client) => void),
    ): Promise<Client> | void {
      if (!callback) {
        return super.connect().catch((error: unknown) => {
          tagDatabaseLoginAttempt(error, this.#login);
          throw error;
        });
      }
      super.connect(((error: Error | null, ...rest: unknown[]) => {
        if (error) tagDatabaseLoginAttempt(error, this.#login);
        (callback as (error: Error | null, ...rest: unknown[]) => void)(error, ...rest);
      }) as (err: Error) => void);
    }
  };
}

/**
 * Make the pool's checkouts (and so `pool.query`, which checks out through
 * `connect`) try again after a 28P01 on the password candidate the pool then
 * selects (see `withDatabaseAuthenticationRetry`). A 28P01 is raised only
 * while a new connection authenticates, before any statement runs, so
 * retrying a checkout cannot repeat work. A single password fails fast; the
 * last 28P01 surfaces unchanged.
 */
export function retryConnectAfterAuthenticationFailure(
  pool: Pool,
  credential: RotatingDatabasePassword,
): void {
  const connect = pool.connect.bind(pool) as () => Promise<PoolClient>;
  const connectWithRetry = () => withDatabaseAuthenticationRetry(credential, () => connect());
  type ConnectCallback = (
    error: Error | undefined,
    client: PoolClient | undefined,
    done: (release?: unknown) => void,
  ) => void;
  pool.connect = ((callback?: ConnectCallback) => {
    if (!callback) return connectWithRetry();
    // Call back outside the promise chain, as pg does (process.nextTick): an
    // exception thrown by the callback then surfaces as pg's would, instead of
    // becoming an unhandled rejection.
    connectWithRetry().then(
      (client) =>
        process.nextTick(() =>
          callback(undefined, client, (release) => client.release(release as Error)),
        ),
      (error: Error) => process.nextTick(() => callback(error, undefined, () => undefined)),
    );
    return undefined;
  }) as Pool["connect"];
}

export const MANAGED_AUTH_DATABASE_POOL_ERRORS_METRIC = {
  name: "opengeni_managed_auth_database_pool_errors_total",
  help: "Managed-auth database connections the server closed or lost, by pool state.",
} as const;

function recordManagedAuthPoolError(
  observability: ManagedAuthPoolObservability | undefined,
  outcome: "idle_connection_discarded" | "checked_out_connection_failed",
): void {
  try {
    observability?.incrementCounter({
      ...MANAGED_AUTH_DATABASE_POOL_ERRORS_METRIC,
      labels: { outcome },
    });
    observability?.warn("Managed auth database connection failed", {
      dependency: "managed_auth_database",
      outcome,
    });
  } catch {
    // An observer failure must not turn a recovered pool error into a crash.
  }
}

export function createManagedAuth(
  settings: Settings,
  db: Database,
  managedEmailTransport: ManagedEmailTransport,
  options: {
    observability?: ManagedAuthObservability;
    newSignupsGate?: ManagedAuthNewSignupsGate;
    firstAccountSetupGate?: FirstAccountSetupGate;
    /** Breached-password lookup; Have I Been Pwned unless a test replaces it. */
    passwordBreachLookup?: PasswordBreachLookup;
    /** Heedeo signup scoring's HTTP client; fetch unless a test replaces it. */
    heedeoFetcher?: typeof fetch;
  } = {},
): ManagedAuth | null {
  if (settings.productAccessMode !== "managed") {
    return null;
  }
  // Content-free sign-up funnel counters; recording never fails an auth flow.
  const funnel = options.observability
    ? createSignupFunnelMetrics(options.observability)
    : undefined;
  const requireEmailVerification = managedAuthRequiresEmailVerification(settings);
  // Same login as the application pool, so the same password files apply.
  const pool = createManagedAuthDatabasePool(
    settings.databaseUrl,
    options.observability,
    databasePasswordFileOptions(settings).passwordFiles,
  );
  // The deployment ceiling is static Better Auth configuration; the runtime
  // switch is checked per user create in the hook below.
  const newSignupsSocialProviderOptions = managedAuthSocialSignupOptions(settings);
  const apple = managedAppleProviderOptions(settings, newSignupsSocialProviderOptions);
  const microsoft = managedMicrosoftProviderOptions(settings, newSignupsSocialProviderOptions, {
    ssoDomain: (email) => isEntraSsoDomain(db, email),
    domainAdmissionOnly: (email) => managedUserEmailAdmission(settings, email) === "domain",
  });
  const newSignupsGate =
    options.newSignupsGate ??
    createManagedAuthNewSignupsGate({ db, settings, observability: options.observability });
  const firstAccountSetupGate =
    options.firstAccountSetupGate ?? createDatabaseFirstAccountSetupGate(db, settings);
  const auth = betterAuth({
    appName: "Opengeni",
    baseURL: betterAuthBaseUrl(settings),
    basePath: "/v1/auth",
    ...managedAuthSecretOptions(settings),
    database: {
      dialect: new PostgresDialect({ pool }),
      type: "postgres",
      // Given a bare pool, Better Auth 1.7 runs sign-up (user, account and
      // first session) and password changes inside one database transaction.
      // The session hook below creates the canonical identity through the
      // application database, a different connection, so it could neither see
      // the uncommitted user nor safely wait on that transaction's locks. Keep
      // Better Auth's writes non-transactional, as they were before 1.7. Only a
      // password reset is one transaction (managed-password-reset.ts).
      transaction: false,
    },
    plugins: [managedPasswordResetPlugin(pool)],
    trustedOrigins: betterAuthTrustedOrigins(settings),
    logger: { log: logBetterAuthMessage },
    hooks: {
      before: createManagedAuthEmailThrottleHook(
        db,
        settings.betterAuthSecret ?? MANAGED_AUTH_EMAIL_THROTTLE_FALLBACK_KEY,
        async (ctx) => {
          const { path, body, query } = ctx;
          // Signed-out reset and resend answer without the account
          // (managed-auth-deferred-email.ts); nothing else applies to them.
          if (path === "/request-password-reset" || path === "/send-verification-email") {
            return await deferSignedOutManagedAuthEmail(ctx);
          }
          if (path === "/verify-email") {
            refuseChangeEmailVerificationLink((query as { token?: unknown } | undefined)?.token);
            return;
          }
          // A new password found in a breach is refused before Better Auth
          // hashes it (sign-up, including a repeated unverified sign-up, and
          // password reset).
          const newPasswordField = Object.hasOwn(MANAGED_AUTH_NEW_PASSWORD_FIELDS, path)
            ? MANAGED_AUTH_NEW_PASSWORD_FIELDS[path]!
            : null;
          const newPassword = newPasswordField
            ? (body as Record<string, unknown> | undefined)?.[newPasswordField]
            : undefined;
          if (
            typeof newPassword === "string" &&
            (await managedAuthPasswordBreached(newPassword, {
              enabled: managedAuthBreachedPasswordCheckEnabled(settings),
              ...(options.passwordBreachLookup ? { lookup: options.passwordBreachLookup } : {}),
              onUnavailable: (reason) =>
                options.observability?.warn("Breached-password lookup unavailable", { reason }),
            }))
          ) {
            throw new ManagedAuthPasswordCompromisedError();
          }
          // An address the deployment doesn't allow can never get a session,
          // so email sign-in says so before the password is checked: the
          // answer is the same for a right or wrong password. The session
          // hook below refuses every other sign-in path the same way.
          if (path === "/sign-in/email") {
            const email = (body as { email?: unknown } | undefined)?.email;
            if (managedAuthSignInEmailNotAllowed(settings, email)) {
              throw new ManagedAuthSignInEmailNotAllowedError();
            }
            return;
          }
          // Email sign-up refusals are decided before the endpoint runs:
          // when email verification is required, Better Auth answers a 403
          // from the user-create hook with its generic "check your email"
          // success, which would hide these typed reasons. The user-create
          // hook below stays the backstop for every other path. A deployment
          // ceiling is left to Better Auth's own disableSignUp refusal.
          if (path !== "/sign-up/email" || settings.managedAuthNewSignupsEnabled === false) return;
          requireSignupChallenge(settings);
          const email = (body as { email?: unknown } | undefined)?.email;
          if (typeof email === "string" && managedAuthSignupEmailNotAllowed(settings, email)) {
            throw new ManagedAuthSignupEmailNotAllowedError();
          }
          const firstAccountSetup = await firstAccountSetupGate.required();
          if (
            firstAccountSetup &&
            !firstAccountSetupCodeMatches(settings, (body as { setupCode?: unknown })?.setupCode)
          ) {
            throw new ManagedAuthSetupCodeRequiredError();
          }
          const refusal = managedAuthSignupRuleRefusal(settings, {
            email,
            providerId: "credential",
            firstAccountSetup,
          });
          if (refusal === "microsoft_only") throw new ManagedAuthSignupMicrosoftOnlyError();
          if (refusal === "email_not_allowed") throw new ManagedAuthSignupEmailNotAllowedError();
          if (!(await newSignupsGate.signupsOpen())) throw new ManagedAuthNewSignupsPausedError();
          // Every refusal above is decided before the address is looked up.
          // What follows differs by account (managed-auth-deferred-email.ts),
          // so it runs after the answer. Without required verification a
          // sign-up signs the person in, and an existing address is refused
          // openly, so nothing is hidden there.
          if (requireEmailVerification) {
            const deferred = await deferSignedOutManagedAuthEmail(ctx, {
              runIn: managedSignUpContexts(),
            });
            // Heedeo scores a deferred sign-up here, before the answer and
            // whatever the address, so its refusal keeps its answer (the
            // generic one the user-create hook gives) without showing
            // whether the address has an account. The hook keeps this verdict.
            // A password the endpoint refuses is left to that refusal, as
            // before, without scoring.
            const password = (body as { password?: unknown } | undefined)?.password;
            if (
              deferred &&
              typeof email === "string" &&
              typeof password === "string" &&
              password.length >= MANAGED_AUTH_MIN_PASSWORD_LENGTH &&
              password.length <= MANAGED_AUTH_MAX_PASSWORD_LENGTH &&
              (await heedeoSignupAdmissionBeforeAnswer({
                settings,
                db,
                user: { email: email.toLowerCase(), emailVerified: false },
                providerId: "credential",
                ...(options.heedeoFetcher ? { fetcher: options.heedeoFetcher } : {}),
                warn: (message, attributes) => options.observability?.warn(message, attributes),
              })) === "refuse"
            ) {
              throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.FAILED_TO_CREATE_USER);
            }
            return deferred;
          }
        },
      ),
    },
    advanced: {
      // Better Auth reads client addresses only from request headers. The API
      // strips this header from every inbound request and re-stamps it on
      // managed-auth routes with the trusted source address (transport peer,
      // or the forwarded client when OPENGENI_API_TRUSTED_PROXY_HOPS declares
      // a proxy chain), so callers cannot choose their rate-limit bucket or
      // recorded session address.
      ipAddress: {
        ipAddressHeaders: [TRUSTED_CLIENT_ADDRESS_HEADER],
      },
      useSecureCookies: settings.publicBaseUrl?.startsWith("https://") ?? false,
      // A dynamic base URL (allowed hosts configured) reads the public host
      // from x-forwarded-host, which the bundled web server and ingress set;
      // the host must still match an allowed host. Better Auth 1.6 trusted
      // these headers by default for dynamic base URLs; 1.7 requires opting in.
      ...(splitCsv(settings.betterAuthAllowedHosts).length > 0
        ? { trustedProxyHeaders: true }
        : {}),
      // Unset keeps Better Auth's own cookie names, so existing sessions stay valid.
      ...(settings.betterAuthCookiePrefix ? { cookiePrefix: settings.betterAuthCookiePrefix } : {}),
      ...(settings.betterAuthCookieDomain
        ? {
            crossSubDomainCookies: {
              enabled: true,
              domain: settings.betterAuthCookieDomain,
            },
          }
        : {}),
      database: {
        generateId: () => crypto.randomUUID(),
        // Opengeni's migrations own the auth tables. Better Auth 1.7 otherwise
        // introspects the database before every auth API call, so an
        // unauthenticated request would depend on the database and a benign
        // schema difference would fail every sign-in. The same check runs
        // against the migrated schema in managed-auth-schema.integration.test.ts.
        validateSchema: false,
      },
    },
    rateLimit: {
      enabled: true,
      storage: "database",
      modelName: "auth_rate_limits",
      fields: {
        lastRequest: "last_request",
      },
      customRules: MANAGED_AUTH_BETTER_AUTH_RATE_LIMIT_RULES,
    },
    user: {
      modelName: "auth_users",
      fields: {
        emailVerified: "email_verified",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
    },
    session: {
      modelName: "auth_sessions",
      fields: {
        userId: "user_id",
        expiresAt: "expires_at",
        ipAddress: "ip_address",
        userAgent: "user_agent",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
      additionalFields: {
        nativeAppPlatform: {
          type: "string",
          fieldName: "native_app_platform",
          input: false,
          required: false,
        },
        identityId: {
          type: "string",
          fieldName: "identity_id",
          input: false,
          returned: false,
        },
        identityRevision: {
          type: "number",
          fieldName: "identity_revision",
          input: false,
          returned: false,
          bigint: true,
        },
        authRevision: {
          type: "number",
          fieldName: "auth_revision",
          input: false,
          returned: false,
          bigint: true,
        },
        loginBindingId: {
          type: "string",
          fieldName: "login_binding_id",
          input: false,
          returned: false,
        },
        loginBindingRevision: {
          type: "number",
          fieldName: "login_binding_revision",
          input: false,
          returned: false,
          bigint: true,
        },
        managedAuthLoginTransactionId: {
          type: "string",
          fieldName: "managed_auth_login_transaction_id",
          input: false,
          returned: false,
        },
        microsoftTenantId: {
          type: "string",
          fieldName: "microsoft_tenant_id",
          input: false,
          returned: false,
          required: false,
        },
      },
    },
    account: {
      modelName: "auth_identities",
      fields: {
        userId: "user_id",
        accountId: "account_id",
        providerId: "provider_id",
        accessToken: "access_token",
        refreshToken: "refresh_token",
        idToken: "id_token",
        accessTokenExpiresAt: "access_token_expires_at",
        refreshTokenExpiresAt: "refresh_token_expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
      accountLinking: {
        enabled: true,
        requireLocalEmailVerified: true,
        trustedProviders: [],
        allowDifferentEmails: false,
      },
      additionalFields: {
        managedLinkIntentId: {
          type: "string",
          fieldName: "managed_link_intent_id",
          input: false,
          returned: false,
        },
      },
      encryptOAuthTokens: true,
      storeStateStrategy: "database",
    },
    socialProviders: {
      ...(apple ? { apple } : {}),
      ...(microsoft ? { microsoft } : {}),
      ...(settings.managedAuthGoogleClientId && settings.managedAuthGoogleClientSecret
        ? {
            google: {
              clientId: settings.managedAuthGoogleClientId,
              clientSecret: settings.managedAuthGoogleClientSecret,
              prompt: "select_account" as const,
              mapProfileToUser: (profile: {
                email?: unknown;
                email_verified?: unknown;
                hd?: unknown;
              }) => ({ emailVerified: managedGoogleEmailVerified(settings, profile) }),
              ...newSignupsSocialProviderOptions,
            },
          }
        : {}),
      ...(settings.managedAuthGithubClientId && settings.managedAuthGithubClientSecret
        ? {
            github: {
              clientId: settings.managedAuthGithubClientId,
              clientSecret: settings.managedAuthGithubClientSecret,
              ...newSignupsSocialProviderOptions,
            },
          }
        : {}),
    },
    verification: {
      modelName: "auth_verifications",
      fields: {
        expiresAt: "expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
      storeIdentifier: "hashed",
    },
    emailAndPassword: {
      minPasswordLength: MANAGED_AUTH_MIN_PASSWORD_LENGTH,
      maxPasswordLength: MANAGED_AUTH_MAX_PASSWORD_LENGTH,
      enabled: true,
      // Sign-in, password reset, and verification stay enabled; only new
      // account creation is refused while sign-ups are paused.
      disableSignUp: !settings.managedAuthNewSignupsEnabled,
      // Local managed mode exists so the complete human/org tenancy flow can
      // be exercised without first configuring a transactional-email vendor.
      // Non-local deployments require verification unless explicitly overridden.
      requireEmailVerification,
      revokeSessionsOnPasswordReset: true,
      // Better Auth ends the sessions it can see before it stores the password.
      // An app code exchanged meanwhile adds one it misses, so end them again:
      // one added later finds its approving session gone and is refused.
      // Known limit: a sign-in that checked the old password before it changed
      // can still store its session after this. Closing that takes another read
      // on every sign-in, or a lock per account, which made sign-ins at the same
      // time fail. Another reset ends it.
      onPasswordReset: async ({ user }) => {
        await endSessionsAfterPasswordReset(pool, user.id, (message, attributes) =>
          options.observability?.warn(message, attributes),
        );
      },
      // A deferred sign-up is answered for the stand-in address; its answer
      // names the address the person signed up with, like every sign-up's.
      customSyntheticUser: ({ coreFields, additionalFields, id }) => {
        const email = managedAuthDeferredSignUpEmail();
        return { ...coreFields, ...(email ? { email } : {}), ...additionalFields, id };
      },
      onExistingUserSignUp: async ({ user }, request) => {
        if (requireEmailVerification && !user.emailVerified) {
          // The newest sign-up for an unverified address replaces its
          // password, and only its link verifies the address (see
          // managed-sign-up-verification.ts).
          const { password, callbackURL } = await managedSignUpRequestFields(request);
          const context = await auth.$context;
          const passwordHash =
            password === null
              ? await currentManagedSignUpPasswordHash(pool, user.id)
              : await replaceManagedSignUpPassword(pool, {
                  userId: user.id,
                  passwordHash: await context.password.hash(password),
                });
          // No password to activate: no link could verify this account.
          if (passwordHash === "verified" || passwordHash === null) return;
          const url = await verificationUrl(
            settings,
            request,
            user.email,
            managedSignUpVerificationClaims(context.secret, user.id, passwordHash),
            callbackURL ?? "/",
          );
          await sendManagedAuthEmail(
            managedEmailTransport,
            emailVerificationMessage(user.email, url),
          );
        }
      },
      sendResetPassword: async ({ user, url }) => {
        await sendManagedAuthEmail(managedEmailTransport, {
          kind: "password_reset",
          to: user.email,
          subject: "Reset your Opengeni password",
          text: `Reset your Opengeni password: ${url}`,
          html: `<p>Reset your Opengeni password:</p><p><a href="${escapeHtml(url)}">Reset password</a></p>`,
        });
      },
    },
    emailVerification: {
      sendOnSignUp: requireEmailVerification,
      // The first successful verification link click signs the user in (a
      // reused link creates no session). Only legacy mode: session-set modes
      // bind sign-in to an isolated browser transaction, and the provider
      // session this would create is discarded there by design.
      autoSignInAfterVerification: settings.managedAuthSessionSetMode === "legacy",
      // A link Better Auth builds (sign-up, resend) keeps its address and
      // callback, with a token bound to the password the account holds now,
      // like a repeated sign-up's.
      sendVerificationEmail: async ({ user, url: providerUrl }, request) => {
        const { secret } = await auth.$context;
        const passwordHash = await currentManagedSignUpPasswordHash(pool, user.id);
        // No password to activate: no link could verify this account.
        if (!passwordHash) return;
        const url = new URL(providerUrl);
        url.searchParams.set(
          "token",
          await createEmailVerificationToken(
            secret,
            user.email,
            undefined,
            undefined,
            managedSignUpVerificationClaims(secret, user.id, passwordHash),
          ),
        );
        try {
          await sendManagedAuthEmail(
            managedEmailTransport,
            emailVerificationMessage(user.email, url.toString()),
          );
        } catch (error) {
          // Signed out, this runs in the background replay of a request that
          // was already answered (managed-auth-deferred-email.ts), so an
          // undelivered email ends here; the transport has already logged
          // it. Better Auth would pass the error on, and should a signed-out
          // request ever reach this inside the request again, answering it
          // like an unknown address keeps the existence of the account
          // hidden. Signed in as this account, the person gets the coded
          // error.
          if (
            error instanceof ManagedAuthEmailUndeliveredError &&
            !(await managedAuthRequestSignedInAs(request, user.id, (headers) =>
              auth.api.getSession({ headers, query: { disableRefresh: true } }),
            ))
          ) {
            return;
          }
          throw error;
        }
      },
      // Only the newest sign-up's link verifies the address, keeping that
      // sign-up's password; an earlier link, or any link for an account
      // without a password, is refused like an invalid one.
      beforeEmailVerification: async (user, request) => {
        const outcome = await verifyManagedSignUpEmail(pool, {
          secret: (await auth.$context).secret,
          userId: user.id,
          signUp: managedSignUpOfVerificationRequest(request),
        });
        if (outcome === "refused") throw invalidManagedVerificationLink(request);
      },
      afterEmailVerification: async (user) => {
        funnel?.recordEmailVerified();
        await ensureManagedAccessForUser(db, {
          userId: user.id,
          email: user.email,
          name: user.name,
          emailVerified: true,
          provisionFallbackOrganization: false,
        });
      },
    },
    databaseHooks: {
      account: {
        create: {
          before: async (account, context) => {
            if (account.providerId === "microsoft" && typeof account.userId === "string") {
              try {
                await admitMicrosoftLink(db, {
                  authUserId: account.userId,
                  microsoftAccountId: String(account.accountId),
                });
              } catch (error) {
                throw managedAuthOAuthCallbackRefusal(error, context?.path);
              }
            }
            return {
              data: {
                ...account,
                ...(currentManagedSignInConnectIntent()
                  ? { managedLinkIntentId: currentManagedSignInConnectIntent() }
                  : {}),
              },
            };
          },
          after: async (account) => {
            if (
              !ManagedSignInProvider.safeParse(account.providerId).success ||
              currentManagedSignInConnectIntent()
            )
              return;
            await deliverManagedSignInNotification(db, managedEmailTransport, account.id);
          },
        },
      },
      session: {
        create: {
          before: async (created, context) => {
            // Only an app sign-in stores a platform. Any other session's label is
            // the browser's own header, so it may not read like an app's
            // (nativeAppPlatformOfSession trusts the stored label of old ones).
            const session =
              created.nativeAppPlatform == null &&
              /^opengeni app \(/iu.test(created.userAgent ?? "")
                ? { ...created, userAgent: null }
                : created;
            if (settings.allowedUserEmails !== undefined) {
              const result = await pool.query<{ email: string; email_verified: boolean }>(
                "select email, email_verified from auth_users where id = $1",
                [session.userId],
              );
              const user = result.rows[0];
              // opengeni-ops proves staging candidates by these exact checks
              // (release/staging-admission-source.ts); keep their wording.
              if (
                user &&
                !managedUserEmailAllowed(settings.allowedUserEmails, user.email) &&
                !managedUserEmailDomainAllowed(settings.allowedUserEmailDomains, user.email)
              ) {
                throw managedAuthOAuthCallbackRefusal(
                  new ManagedAuthSignInEmailNotAllowedError(),
                  context?.path,
                );
              }
              if (!user?.email_verified) return false;
            }
            const providerId = currentManagedAuthProviderId();
            // Entra SSO: Require SSO and a paused person (docs/entra-sso.md).
            // A discarded provider session never becomes a sign-in.
            let sso: { microsoftTenantId?: string } = {};
            if (!shouldDiscardCurrentManagedAuthProviderSession()) {
              try {
                const admitted = await admitEntraSsoSession(db, {
                  authUserId: session.userId,
                  providerId,
                  freshMicrosoftSignIn: isMicrosoftOAuthCallback(context),
                });
                if (admitted.microsoftTenantId) {
                  sso = { microsoftTenantId: admitted.microsoftTenantId };
                }
              } catch (error) {
                throw managedAuthOAuthCallbackRefusal(error, context?.path);
              }
            }
            await ensureCanonicalHumanIdentityForAuthUser(db, session.userId);
            const preflightProjection = await getCanonicalHumanIdentityProjection(
              db,
              session.userId,
            );
            const preflight = decideCanonicalHumanSessionAdmission({
              intent: "binding_synchronization",
              identity: preflightProjection.activeIdentity,
              binding: null,
            });
            if (!preflight.allowed) {
              const exactRecoveryBinding = await getCanonicalHumanExactLoginBindingForAuthUser(db, {
                authUserId: session.userId,
                providerId,
              });
              const recoveryBinding = preflightProjection.loginBindings.find(
                (binding) =>
                  binding.id === exactRecoveryBinding.id && binding.status === "recovery_pending",
              );
              const recoveryAdmission = decideCanonicalHumanSessionAdmission({
                intent: "recovery_completion",
                identity: preflightProjection.activeIdentity,
                binding: recoveryBinding
                  ? {
                      id: recoveryBinding.id,
                      identityId: preflightProjection.activeIdentity.id,
                      status: recoveryBinding.status,
                    }
                  : null,
              });
              if (!recoveryAdmission.allowed) {
                return false;
              }
              return {
                data: {
                  ...session,
                  ...(shouldDiscardCurrentManagedAuthProviderSession()
                    ? { expiresAt: new Date(0) }
                    : {}),
                  identityId: preflightProjection.activeIdentity.id,
                  identityRevision: preflightProjection.activeIdentity.identityRevision,
                  authRevision: preflightProjection.activeIdentity.authRevision,
                  loginBindingId: recoveryBinding!.id,
                  loginBindingRevision: recoveryBinding!.revision,
                  managedAuthLoginTransactionId: currentManagedAuthAttemptId(),
                  ...sso,
                },
              };
            }

            await synchronizeCanonicalHumanLoginBindings(db, session.userId);
            const projection = await getCanonicalHumanIdentityProjection(db, session.userId);
            const exactBinding = await getCanonicalHumanExactLoginBindingForAuthUser(db, {
              authUserId: session.userId,
              providerId,
            });
            const activeBinding = projection.loginBindings.find(
              (binding) => binding.id === exactBinding.id,
            );
            const admission = decideCanonicalHumanSessionAdmission({
              intent: "ordinary_session",
              identity: projection.activeIdentity,
              binding: activeBinding
                ? {
                    id: activeBinding.id,
                    identityId: projection.activeIdentity.id,
                    status: activeBinding.status,
                  }
                : null,
            });
            if (!admission.allowed) {
              return false;
            }

            return {
              data: {
                ...session,
                ...(shouldDiscardCurrentManagedAuthProviderSession()
                  ? { expiresAt: new Date(0) }
                  : {}),
                identityId: projection.activeIdentity.id,
                identityRevision: projection.activeIdentity.identityRevision,
                authRevision: projection.activeIdentity.authRevision,
                loginBindingId: exactBinding.id,
                loginBindingRevision: exactBinding.revision,
                managedAuthLoginTransactionId: currentManagedAuthAttemptId(),
                ...sso,
              },
            };
          },
          after: async (session, context) => {
            funnel?.recordSignIn();
            recordCurrentManagedAuthSession(session.id);
            // Every sign-in: an existing person who is not in the deployment's
            // default organization yet joins it (docs/deployment.md). A
            // discarded provider session is still a completed sign-in.
            await joinDefaultOrganization(
              db,
              settings,
              { authUserId: session.userId },
              options.observability,
            );
            if (!shouldDiscardCurrentManagedAuthProviderSession()) {
              if (isMicrosoftOAuthCallback(context)) {
                await completeEntraSsoSignIn(
                  db,
                  { authUserId: session.userId, name: null },
                  (message, attributes) => options.observability?.warn(message, attributes),
                  (organizationId) =>
                    recordManagedAccountPlacement(options.observability, {
                      event: "organization_joined",
                      authUserId: session.userId,
                      organizationId,
                      via: "entra_sso",
                    }),
                );
              }
              return;
            }
            await db.execute(sql`delete from auth_sessions where id = ${session.id}`);
          },
        },
      },
      user: {
        create: {
          before: async (user, context) => {
            // The stand-in of a deferred sign-up (managed-auth-deferred-email.ts)
            // never becomes an account: Better Auth answers this refusal
            // with its generic sign-up success, before any other check.
            if (
              user.email === MANAGED_AUTH_DEFERRED_EMAIL_STAND_IN &&
              managedAuthDeferredEmailStandInActive()
            ) {
              throw new APIError("FORBIDDEN", { code: "DEFERRED_SIGN_UP" });
            }
            try {
              const providerId = currentManagedAuthProviderId();
              const firstAccountSetup = await firstAccountSetupGate.required();
              const admission = managedAuthUserCreateAdmission(
                settings,
                user,
                providerId,
                firstAccountSetup,
              );
              if (admission === false) {
                if (settings.managedAuthNewSignupsEnabled !== false) {
                  const refusal = managedAuthSignupRuleRefusal(settings, {
                    email: user.email,
                    providerId,
                    firstAccountSetup,
                    emailVerified: user.emailVerified,
                  });
                  if (refusal === "email_not_allowed") {
                    throw new ManagedAuthSignupEmailNotAllowedError();
                  }
                  if (refusal === "microsoft_only") {
                    throw new ManagedAuthSignupMicrosoftOnlyError();
                  }
                }
                return false;
              }
              if (!(await newSignupsGate.signupsOpen())) {
                throw new ManagedAuthNewSignupsPausedError();
              }
              // After the refusals a retry can't fix, so a social click that
              // skipped the challenge while sign-ups are paused says so.
              requireSignupChallenge(settings);
              // Heedeo scoring last, just before the account exists. Fails
              // open; only enforce mode refuses, with the generic refusal.
              if (
                (await heedeoSignupAdmission({
                  settings,
                  db,
                  user,
                  providerId,
                  ...(options.heedeoFetcher ? { fetcher: options.heedeoFetcher } : {}),
                  warn: (message, attributes) => options.observability?.warn(message, attributes),
                })) === "refuse"
              ) {
                return false;
              }
              return admission;
            } catch (error) {
              throw managedAuthOAuthCallbackRefusal(error, context?.path);
            }
          },
          after: async (user, context) => {
            recordHeedeoSignupAfterCreate(db, user.id, (message, attributes) =>
              options.observability?.warn(message, attributes),
            );
            await funnel?.recordSignUp(context);
            if (user.emailVerified) {
              await ensureManagedAccessForUser(db, {
                userId: user.id,
                email: user.email,
                name: user.name,
                emailVerified: true,
                provisionFallbackOrganization: false,
              });
            }
            // The one account-creation log line, with where the account landed.
            await placeNewManagedAccount(
              db,
              settings,
              { authUserId: user.id, emailVerified: user.emailVerified === true },
              options.observability,
            );
          },
        },
      },
    },
  }) as ManagedAuth;
  configureManagedUserAdmission(auth, settings.allowedUserEmails);
  configureManagedUserDomainAdmission(auth, settings.allowedUserEmailDomains);
  // Every HTTP request reaches Better Auth here, so a signed-out reset or
  // resend can be answered first and replayed in the background.
  const betterAuthHandler = auth.handler;
  const handleRequest = (request: Request) =>
    runManagedPasswordReset(request, () => betterAuthHandler(request));
  auth.handler = (request) =>
    handleManagedAuthRequest(
      request,
      handleRequest,
      async (deferred) => {
        if (deferred.path === "/sign-up/email") {
          // The endpoint reads the request (the password and callback of a
          // repeated sign-up, the links' host); keep it as it arrived, as JSON.
          const headers = new Headers(deferred.headers);
          headers.set("content-type", "application/json");
          const body = deferred.body as { name: string; email: string; password: string };
          const signUp = () =>
            auth.api.signUpEmail({
              body,
              headers,
              ...(deferred.url
                ? {
                    request: new Request(deferred.url, {
                      method: "POST",
                      headers,
                      body: JSON.stringify(body),
                    }),
                  }
                : {}),
              asResponse: false,
            });
          try {
            return await signUp();
          } catch (error) {
            // Two sign-ups for one new address at once: the one whose account
            // creation lost the race goes again as a repeated sign-up, so the
            // newest password and link still win, as when it was told to retry.
            if (
              error instanceof APIError &&
              error.statusCode === 422 &&
              (error.body as { code?: unknown } | undefined)?.code ===
                BASE_ERROR_CODES.FAILED_TO_CREATE_USER.code
            ) {
              return await signUp();
            }
            throw error;
          }
        }
        if (deferred.path === "/request-password-reset") {
          return await auth.api.requestPasswordReset({
            body: deferred.body as { email: string; redirectTo?: string },
            headers: deferred.headers,
          });
        }
        // Signed out, Better Auth holds every resend to 500 ms. Nobody waits
        // for the replay, so an address with nothing to send ends here
        // instead of holding an in-flight place for that time.
        const context = await auth.$context;
        const found = await context.internalAdapter.findUserByEmail(
          (deferred.body as { email: string }).email,
        );
        if (!found || found.user.emailVerified) return;
        return await auth.api.sendVerificationEmail({
          body: deferred.body as { email: string; callbackURL?: string },
          headers: deferred.headers,
        });
      },
      options.observability,
    );
  return auth;
}

export type ManagedAuthOAuthAttempt = {
  transactionId: string;
  provider: ManagedSignInProvider;
  authorityHash: string;
  transactionSecretHash: string;
  expectedGeneration: string;
  expectedActorEpoch: string;
  /** The public origin sign-in started from and returns to (the app's or Console's). */
  returnOrigin: string;
};

/**
 * Better Auth's database-backed OAuth state record for a callback's `state`
 * value, or null. Better Auth keeps it in the verification table under
 * `auth-state:<state>` (since 1.7; it does not export that key builder).
 * Every Opengeni reader of OAuth state goes through here, so a future change
 * to the key is one edit, and the integration tests that drive real OAuth
 * callbacks fail loudly if it drifts.
 */
export async function findManagedAuthOAuthState(
  auth: ManagedAuth,
  state: string,
): Promise<{ value: string; expiresAt: Date } | null> {
  const verification = await (
    await auth.$context
  ).internalAdapter.findVerificationValue(`auth-state:${state}`);
  return verification ?? null;
}

/**
 * Resolve Opengeni's server-only login transaction proof from Better Auth's
 * database-backed OAuth state before the provider callback consumes it.
 */
export async function resolveManagedAuthOAuthAttempt(
  auth: ManagedAuth,
  request: Request,
  provider: ManagedSignInProvider,
  /** The public base URL, or every public origin sign-in may start from. */
  publicOrigins: string | readonly string[],
): Promise<ManagedAuthOAuthAttempt | null> {
  const expectedOrigins = new Set(
    (typeof publicOrigins === "string" ? [publicOrigins] : publicOrigins).flatMap(
      (candidate) => canonicalPublicOrigin(candidate) ?? [],
    ),
  );
  if (expectedOrigins.size === 0) return null;
  const state = new URL(request.url).searchParams.get("state");
  if (!state) return null;
  const verification = await findManagedAuthOAuthState(auth, state);
  if (!verification?.value) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(verification.value);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const stateData = parsed as Record<string, unknown>;
  const proof = stateData.opengeniManagedAuth;
  if (!proof || typeof proof !== "object") return null;
  const value = proof as Record<string, unknown>;
  if (
    value.version !== 1 ||
    value.provider !== provider ||
    typeof value.transactionId !== "string" ||
    typeof value.authorityHash !== "string" ||
    typeof value.transactionSecretHash !== "string" ||
    typeof value.expectedGeneration !== "string" ||
    typeof value.expectedActorEpoch !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      value.transactionId,
    ) ||
    !/^[0-9a-f]{64}$/u.test(value.authorityHash) ||
    !/^[0-9a-f]{64}$/u.test(value.transactionSecretHash) ||
    !/^[1-9][0-9]*$/u.test(value.expectedGeneration) ||
    !/^[1-9][0-9]*$/u.test(value.expectedActorEpoch)
  ) {
    return null;
  }
  const callbackURL = typeof stateData.callbackURL === "string" ? stateData.callbackURL : null;
  const errorURL = typeof stateData.errorURL === "string" ? stateData.errorURL : null;
  // Both returns go back to the one origin the sign-in started from.
  const expectedOrigin =
    callbackURL && URL.canParse(callbackURL) ? new URL(callbackURL).origin : "";
  if (
    !callbackURL ||
    !errorURL ||
    !expectedOrigins.has(expectedOrigin) ||
    !managedAuthOAuthReturnMatches(callbackURL, expectedOrigin, value.transactionId, "complete") ||
    !managedAuthOAuthReturnMatches(errorURL, expectedOrigin, value.transactionId, "error")
  ) {
    return null;
  }
  return {
    transactionId: value.transactionId,
    provider,
    authorityHash: value.authorityHash,
    transactionSecretHash: value.transactionSecretHash,
    expectedGeneration: value.expectedGeneration,
    expectedActorEpoch: value.expectedActorEpoch,
    returnOrigin: expectedOrigin,
  };
}

export async function isolatedManagedAuthOAuthCallbackRequest(
  auth: ManagedAuth,
  request: Request,
): Promise<{ request: Request; stateCookieName: string }> {
  const context = await auth.$context;
  const stateCookieName = context.createAuthCookie("state").name;
  const headers = new Headers(request.headers);
  const stateCookie = cookiePair(headers.get("cookie"), stateCookieName);
  if (stateCookie) headers.set("cookie", stateCookie);
  else headers.delete("cookie");
  headers.delete("authorization");
  headers.delete("x-forwarded-user");
  return { request: new Request(request, { headers }), stateCookieName };
}

export function managedAuthOAuthReturnMatches(
  raw: string,
  expectedOrigin: string,
  transactionId: string,
  outcome: "complete" | "error",
): boolean {
  try {
    const url = new URL(raw);
    return (
      url.origin === expectedOrigin &&
      url.pathname === "/account-auth" &&
      url.searchParams.size === 2 &&
      url.searchParams.get("transaction") === transactionId &&
      url.searchParams.get("social") === outcome &&
      !url.hash
    );
  } catch {
    return false;
  }
}

function cookiePair(header: string | null, name: string): string | null {
  for (const part of header?.split(";") ?? []) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    return `${name}=${part.slice(separator + 1).trim()}`;
  }
  return null;
}

function betterAuthBaseUrl(settings: Settings) {
  const allowedHosts = splitCsv(settings.betterAuthAllowedHosts);
  if (allowedHosts.length === 0) {
    return settings.publicBaseUrl;
  }
  return {
    allowedHosts,
    fallback: settings.publicBaseUrl,
    protocol: "auto" as const,
  };
}

/**
 * The public base URL a browser request reached: its forwarded host when that
 * host is one of OPENGENI_BETTER_AUTH_ALLOWED_HOSTS (the app's and Opengeni
 * Console's hosts), otherwise OPENGENI_PUBLIC_BASE_URL. Links in emails sent
 * for the request use it, so they open on the host the person used.
 */
export function managedAuthRequestBaseUrl(
  settings: Pick<Settings, "publicBaseUrl" | "betterAuthAllowedHosts">,
  request: Request | undefined,
): string {
  const fallback = settings.publicBaseUrl!;
  if (!request) return fallback;
  const allowed = new Set(splitCsv(settings.betterAuthAllowedHosts).map((h) => h.toLowerCase()));
  if (allowed.size === 0) return fallback;
  const forwarded =
    request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ??
    request.headers.get("host")?.trim();
  const host = forwarded?.toLowerCase();
  if (!host || !allowed.has(host)) return fallback;
  const protocol = new URL(fallback).protocol;
  return `${protocol}//${host}`;
}

/**
 * Every public base URL links may open on, the request's own first: the
 * request's allowed host, OPENGENI_PUBLIC_BASE_URL, then the other allowed hosts.
 */
export function managedAuthPublicBaseUrls(
  settings: Pick<Settings, "publicBaseUrl" | "betterAuthAllowedHosts">,
  request: Request | undefined,
): string[] {
  if (!settings.publicBaseUrl) return [];
  const protocol = new URL(settings.publicBaseUrl).protocol;
  return [
    ...new Set([
      managedAuthRequestBaseUrl(settings, request),
      settings.publicBaseUrl,
      ...splitCsv(settings.betterAuthAllowedHosts).map(
        (host) => `${protocol}//${host.toLowerCase()}`,
      ),
    ]),
  ];
}

/** Every browser origin the deployment's sign-in pages are served from. */
/**
 * Origins a sign-in may return to: the trusted origins and every allowed
 * public host (such as Opengeni Console's), so a Google or GitHub sign-in
 * started on the Console host comes back there.
 */
export function managedAuthPublicOrigins(settings: Settings): string[] {
  const origins = new Set(betterAuthTrustedOrigins(settings));
  for (const base of managedAuthPublicBaseUrls(settings, undefined)) {
    origins.add(new URL(base).origin);
  }
  return [...origins];
}

/**
 * Opengeni Console's own origins: every trusted origin and allowed public host
 * whose host is a Console host (`console.*` or `*.console.*`), never the app's
 * own origin. The Console sign-in handoff only ever returns to one of these.
 */
export function managedAuthConsoleOrigins(settings: Settings): string[] {
  if (!settings.publicBaseUrl) return [];
  const appOrigin = new URL(settings.publicBaseUrl).origin;
  const appIsHttps = new URL(settings.publicBaseUrl).protocol === "https:";
  const origins = new Set<string>();
  for (const candidate of managedAuthPublicOrigins(settings)) {
    let url: URL;
    try {
      url = new URL(candidate);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") continue;
    // Handoff codes never travel over plain http from an https deployment.
    if (appIsHttps && url.protocol !== "https:") continue;
    if (url.origin === appOrigin || !isConsoleHostname(url.hostname)) continue;
    origins.add(url.origin);
  }
  return [...origins];
}

function betterAuthTrustedOrigins(settings: Settings): string[] {
  const origins = new Set<string>();
  if (settings.publicBaseUrl) {
    origins.add(new URL(settings.publicBaseUrl).origin);
  }
  for (const origin of splitCsv(settings.betterAuthTrustedOrigins)) {
    origins.add(origin);
  }
  return [...origins];
}

export const MANAGED_AUTH_EMAIL_UNDELIVERABLE_CODE = "EMAIL_UNDELIVERABLE";
export const MANAGED_AUTH_EMAIL_DELIVERY_UNAVAILABLE_CODE = "EMAIL_DELIVERY_UNAVAILABLE";
export const MANAGED_AUTH_EMAIL_DELIVERY_FAILED_CODE = "EMAIL_DELIVERY_FAILED";
const MANAGED_AUTH_EMAIL_THROTTLED_RETRY_AFTER_SECONDS = 60;
const MANAGED_AUTH_EMAIL_FAILED_RETRY_AFTER_SECONDS = 30;

/**
 * A managed auth email the provider did not accept, as the answer a client
 * can act on:
 * - the provider refused the recipient: 422 EMAIL_UNDELIVERABLE, permanent;
 * - the provider throttled the send: 503 EMAIL_DELIVERY_UNAVAILABLE with
 *   Retry-After;
 * - the outcome is unknown (provider 5xx, lost connection): 502
 *   EMAIL_DELIVERY_FAILED with Retry-After;
 * - any other refusal (sender, configuration, delivery disabled, a used-up
 *   provider quota): 503 EMAIL_DELIVERY_UNAVAILABLE, which the operator must
 *   fix.
 * The message is content free: the transport has already logged the
 * provider's answer.
 */
export class ManagedAuthEmailUndeliveredError extends APIError {
  readonly deliveryStatus: Exclude<ManagedEmailDeliveryResult["status"], "sent">;
  readonly deliveryErrorClass: string;

  constructor(result: Exclude<ManagedEmailDeliveryResult, { status: "sent" }>) {
    const answer =
      result.status === "failed" && result.errorClass === MANAGED_EMAIL_RECIPIENT_REFUSED
        ? {
            status: "UNPROCESSABLE_ENTITY" as const,
            code: MANAGED_AUTH_EMAIL_UNDELIVERABLE_CODE,
            message: "email address cannot receive email",
            retryAfter: null,
          }
        : result.errorClass === MANAGED_EMAIL_PROVIDER_THROTTLED
          ? {
              status: "SERVICE_UNAVAILABLE" as const,
              code: MANAGED_AUTH_EMAIL_DELIVERY_UNAVAILABLE_CODE,
              message: "email delivery is busy, try again shortly",
              retryAfter: MANAGED_AUTH_EMAIL_THROTTLED_RETRY_AFTER_SECONDS,
            }
          : result.status === "outcome_unknown" &&
              !MANAGED_EMAIL_PROVIDER_QUOTA_EXCEEDED.has(result.errorClass)
            ? {
                status: "BAD_GATEWAY" as const,
                code: MANAGED_AUTH_EMAIL_DELIVERY_FAILED_CODE,
                message: "email delivery failed, try again",
                retryAfter: MANAGED_AUTH_EMAIL_FAILED_RETRY_AFTER_SECONDS,
              }
            : {
                status: "SERVICE_UNAVAILABLE" as const,
                code: MANAGED_AUTH_EMAIL_DELIVERY_UNAVAILABLE_CODE,
                message: "email delivery is unavailable",
                retryAfter: null,
              };
    super(
      answer.status,
      { code: answer.code, message: answer.message },
      answer.retryAfter === null ? {} : { "retry-after": String(answer.retryAfter) },
    );
    this.deliveryStatus = result.status;
    this.deliveryErrorClass = result.errorClass;
  }
}

export async function sendManagedAuthEmail(
  transport: ManagedEmailTransport,
  input: Omit<ManagedEmailMessage, "from">,
): Promise<void> {
  // Reserved `.invalid` addresses (RFC 2606), such as the placeholder of an
  // account created with only a passkey, can never receive mail. Network
  // transports also refuse the other reserved domains without sending.
  if (input.to.toLowerCase().endsWith(".invalid")) return;
  let result: ManagedEmailDeliveryResult;
  try {
    result = await transport.send({ ...input, from: transport.sender });
  } catch (error) {
    // Transports report provider answers as results, so a throw is a bug;
    // name its class only, never its message, which may hold the address.
    // The provider may have accepted the email before the transport failed.
    console.warn(
      `Managed ${input.kind} email transport threw ${error instanceof Error ? error.name : typeof error}`,
    );
    result = { status: "outcome_unknown", errorClass: "transport_threw" };
  }
  if (result.status !== "sent") throw new ManagedAuthEmailUndeliveredError(result);
}

/**
 * Whether `request` carries a valid Better Auth session for `userId`, as the
 * send-verification-email endpoint decided before calling the sender. Managed
 * auth carries sessions only in the session cookie (no bearer plugin), so a
 * request without one cannot have a session; session-set mode strips it from
 * provider requests, so only legacy mode looks the session up, and only after
 * a failed send.
 */
async function managedAuthRequestSignedInAs(
  request: Request | undefined,
  userId: string,
  getSession: (headers: Headers) => Promise<{ user: { id: string } } | null>,
): Promise<boolean> {
  if (!request?.headers.has("cookie")) return false;
  try {
    return (await getSession(request.headers))?.user.id === userId;
  } catch {
    return false;
  }
}

// Verification can sign the clicker in (autoSignInAfterVerification), so an
// unsolicited verification email must say plainly that it can be ignored.
function emailVerificationMessage(to: string, url: string): Omit<ManagedEmailMessage, "from"> {
  const ignore = "If you did not create an Opengeni account, ignore this email.";
  return {
    kind: "email_verification",
    to,
    subject: "Verify your Opengeni email",
    text: `Verify your Opengeni email: ${url}\n\n${ignore}`,
    html: `<p>Verify your Opengeni email:</p><p><a href="${escapeHtml(url)}">Verify email</a></p><p>${ignore}</p>`,
  };
}

async function verificationUrl(
  settings: Settings,
  request: Request | undefined,
  email: string,
  claims: Record<string, string>,
  callbackURL: string,
): Promise<string> {
  if (!settings.betterAuthSecret) {
    throw new Error(
      "OPENGENI_BETTER_AUTH_SECRET is required to send managed auth verification email",
    );
  }
  if (!settings.publicBaseUrl) {
    throw new Error("OPENGENI_PUBLIC_BASE_URL is required to send managed auth verification email");
  }
  const token = await createEmailVerificationToken(
    settings.betterAuthSecret,
    email,
    undefined,
    undefined,
    claims,
  );
  // The link opens on the allowed public host the sign-up came from (the app,
  // or Opengeni Console), so verifying lands where the person started.
  const url = new URL("/v1/auth/verify-email", managedAuthRequestBaseUrl(settings, request));
  url.searchParams.set("token", token);
  url.searchParams.set("callbackURL", callbackURL);
  return url.toString();
}

function splitCsv(raw: string): string[] {
  return raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
