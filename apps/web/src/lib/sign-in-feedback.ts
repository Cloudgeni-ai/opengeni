import {
  SIGN_IN_EMAIL_NOT_ALLOWED_MESSAGE,
  SIGNUP_EMAIL_NOT_ALLOWED_MESSAGE,
  SIGNUP_MICROSOFT_ONLY_MESSAGE,
  SIGNUPS_PAUSED_MESSAGE,
  SSO_REQUIRED_MESSAGE,
} from "@/lib/signups-paused";

const VERIFICATION_LINK_CALLBACK_ERROR =
  "This email verification link has expired or is no longer valid. Request a new verification email to finish setting up your account.";

/** The expired/invalid email-verification link message, which the signed-out auth panel can own. */
export function isVerificationLinkCallbackError(message: string | null): boolean {
  return message === VERIFICATION_LINK_CALLBACK_ERROR;
}

/** Callback query strings are untrusted hints, never evidence of a linked account. */
export function signInCallbackError(code: string | null | undefined): string | null {
  if (!code) return null;
  switch (code.toLowerCase()) {
    case "access_denied":
    case "user_cancelled":
      return "Sign-in was cancelled. No account connection has been confirmed. Please try again when you're ready.";
    case "email_not_verified":
    case "email_verification_required":
      return "Verify your email before using this sign-in method. Use your existing sign-in method to access your account.";
    case "signup_challenge_required":
      // Only a client that skipped the challenge, or whose token failed, gets here.
      return "Verification didn't complete, so no account was created. Try again.";
    case "signup_disabled":
      return `${SIGNUPS_PAUSED_MESSAGE} If you already have an account, sign in with the method you used before.`;
    case "signup_email_not_allowed":
      return `${SIGNUP_EMAIL_NOT_ALLOWED_MESSAGE} If you already have an account, sign in with the method you used before.`;
    case "signup_microsoft_only":
      return `${SIGNUP_MICROSOFT_ONLY_MESSAGE} If you already have an account, sign in with the method you used before.`;
    case "sign_in_email_not_allowed":
      return SIGN_IN_EMAIL_NOT_ALLOWED_MESSAGE;
    case "sso_required":
      return SSO_REQUIRED_MESSAGE;
    case "account_not_linked":
    case "account_linking_disabled":
      return "This sign-in method isn't connected. Sign in with an existing method, then connect it in Personal settings → Security.";
    case "account_already_linked":
    case "identity_conflict":
      return "This provider account is already connected to another Opengeni account. Use a different provider account; accounts are not merged.";
    case "token_expired":
    case "invalid_token":
      return VERIFICATION_LINK_CALLBACK_ERROR;
    case "state_mismatch":
    case "state_not_found":
    case "invalid_state":
    case "session_expired":
      return "This sign-in request expired or no longer matches this browser. Start sign-in again from Opengeni.";
    default:
      return "Sign-in couldn't be completed. Try again, or use an existing sign-in method. No account connection has been confirmed.";
  }
}

export type SignInChangeFeedback = {
  userId: string;
  email: string;
  message: string;
  expiresAt: number;
};
const feedbackKey = "opengeni:sign-in-change-feedback";
export const signInFeedbackEvent = "opengeni:sign-in-change-feedback";

/** Non-secret UI receipt, never an authorization or a reason to replay a mutation. */
export function retainSignInChangeFeedback(
  feedback: Omit<SignInChangeFeedback, "expiresAt">,
): void {
  try {
    sessionStorage.setItem(
      feedbackKey,
      JSON.stringify({ ...feedback, expiresAt: Date.now() + 15 * 60_000 }),
    );
  } catch {
    /* In-memory UI still shows the result. */
  }
  window.dispatchEvent(new Event(signInFeedbackEvent));
}
export function readSignInChangeFeedback(): SignInChangeFeedback | null {
  try {
    const value = JSON.parse(
      sessionStorage.getItem(feedbackKey) ?? "null",
    ) as SignInChangeFeedback | null;
    return value &&
      typeof value.userId === "string" &&
      typeof value.email === "string" &&
      typeof value.message === "string" &&
      value.expiresAt > Date.now()
      ? value
      : null;
  } catch {
    return null;
  }
}
export function clearSignInChangeFeedback(): void {
  try {
    sessionStorage.removeItem(feedbackKey);
  } catch {
    /* Optional UX storage. */
  }
  window.dispatchEvent(new Event(signInFeedbackEvent));
}

const STALE_SIGN_IN_REQUEST_ERRORS = new Set([
  "state_mismatch",
  "state_not_found",
  "invalid_state",
  "session_expired",
]);

/**
 * A stale-request code (a duplicate or late provider callback, or a leftover
 * `error` from an earlier attempt). It describes an old sign-in request, so it
 * is noise once the browser holds a valid session.
 */
export function isStaleSignInRequestCallbackError(search: string): boolean {
  const errors = new URLSearchParams(search).getAll("error");
  return errors.length === 1 && STALE_SIGN_IN_REQUEST_ERRORS.has(errors[0]!);
}

export function readSignInCallbackError(search: string): string | null {
  const params = new URLSearchParams(search);
  const errors = params.getAll("error");
  // Never render provider error descriptions or arbitrary callback text.
  return errors.length ? signInCallbackError(errors.length === 1 ? errors[0] : "unknown") : null;
}

/** Fixed local destination only; never carry a caller-supplied return URL or provider text. */
export function securityReauthenticationPath(search: string): string {
  const params = new URLSearchParams(search);
  const outcomes = params.getAll("signInMethod");
  const outcome = outcomes.length === 1 ? outcomes[0] : null;
  return outcome === "connected" || outcome === "error"
    ? `/settings/security?signInMethod=${outcome}`
    : "/settings/security";
}

const ORGANIZATION_PAGE = /^\/workspaces\/([0-9a-f-]{36})\/organization$/i;

/**
 * Organization settings > Security & data, when sign-in starts there (signing
 * in again to turn EU-only inference off), so it returns to the same page.
 * Fixed shape only: the workspace id and `section=security`, nothing else.
 */
export function organizationSecurityReturnPath(pathname: string, search: string): string | null {
  const workspaceId = ORGANIZATION_PAGE.exec(pathname)?.[1];
  if (!workspaceId || new URLSearchParams(search).get("section") !== "security") return null;
  return `/workspaces/${workspaceId.toLowerCase()}/organization?section=security`;
}
