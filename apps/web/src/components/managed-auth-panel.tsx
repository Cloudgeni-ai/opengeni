import { preloadHeedeo, type HeedeoClientConfig } from "@/lib/heedeo";
import { SignupChallenge, useSocialSignupChallenge } from "./signup-challenge";
import { CheckIcon, KeyRoundIcon, Loader2Icon, RefreshCwIcon, UserIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { AuthApiError, requestPasswordReset, sendVerificationEmail } from "@/api";
import { StableLabel } from "@opengeni/react/app/components/stable-label";
import { Button } from "@opengeni/react/ui/button";
import { Input } from "@opengeni/react/ui/input";
import { Label } from "@opengeni/react/ui/label";
import { Notice } from "@opengeni/react/ui/notice";
import {
  ManagedAuthDivider,
  ManagedSocialAuthButtons,
  SOCIAL_PROVIDER_LABELS,
  type ManagedSocialProvider,
} from "@/components/managed-social-auth-buttons";
import {
  managedAuthFailure,
  validateManagedAuthInput,
  type ManagedAuthField,
  type ManagedAuthFormErrors,
} from "@/lib/managed-auth-form";
import type { ManagedAuthMode } from "@opengeni/react/app/lib/managed-auth-transition";
import {
  clearVerificationLinkErrorFromLocation,
  managedAuthModeFromSearch,
  verificationLinkErrorFromSearch,
  type VerificationLinkError,
} from "@/lib/managed-auth-url";
import {
  MANAGED_AUTH_NEW_SIGNUPS_PAUSED_CODE,
  MANAGED_AUTH_SIGN_IN_EMAIL_NOT_ALLOWED_CODE,
  MANAGED_AUTH_SIGNUP_EMAIL_NOT_ALLOWED_CODE,
  MANAGED_AUTH_SETUP_CODE_REQUIRED_CODE,
  SIGN_IN_EMAIL_NOT_ALLOWED_MESSAGE,
  SIGNUP_EMAIL_NOT_ALLOWED_MESSAGE,
  SIGNUPS_PAUSED_MESSAGE,
  SSO_REQUIRED_CODE,
  SSO_REQUIRED_MESSAGE,
} from "@/lib/signups-paused";
import {
  browserSupportsPasskeys,
  passkeyAlreadyRegistered,
  passkeyPromptDismissed,
} from "@/lib/passkeys";

/** What to tell someone whose passkey sign-in or sign-up didn't finish. */
export function passkeyFailure(
  mode: "signin" | "signup",
  error: unknown,
): { message: string; switchTo: ManagedAuthMode | null } {
  if (passkeyPromptDismissed(error)) {
    return {
      message:
        mode === "signin"
          ? "No passkey was used. Try again, or sign in with your email and password."
          : "No passkey was created. Try again when you're ready.",
      switchTo: null,
    };
  }
  if (
    passkeyAlreadyRegistered(error) ||
    (error instanceof AuthApiError && error.code === "PASSKEY_ALREADY_REGISTERED")
  ) {
    return {
      message: "This passkey already belongs to an account here. Sign in with it instead.",
      switchTo: "signin",
    };
  }
  if (error instanceof AuthApiError && error.code === MANAGED_AUTH_SIGN_IN_EMAIL_NOT_ALLOWED_CODE) {
    return { message: SIGN_IN_EMAIL_NOT_ALLOWED_MESSAGE, switchTo: null };
  }
  if (error instanceof AuthApiError && error.code === SSO_REQUIRED_CODE) {
    return { message: SSO_REQUIRED_MESSAGE, switchTo: null };
  }
  if (error instanceof AuthApiError && error.code?.startsWith("PASSKEY_")) {
    return { message: error.message, switchTo: null };
  }
  return {
    message:
      mode === "signin"
        ? "Couldn't sign in with your passkey. Try again."
        : "Couldn't create your account with a passkey. Try again.",
    switchTo: null,
  };
}

/** Whether the whole field is inside the window right now. */
function onScreen(element: HTMLElement): boolean {
  const { top, bottom } = element.getBoundingClientRect();
  return top >= 0 && bottom <= window.innerHeight;
}

export function ManagedAuthPanel(props: {
  initialMode?: ManagedAuthMode;
  allowedModes?: readonly ManagedAuthMode[];
  emailVerificationRequired?: boolean;
  /**
   * False while the deployment has paused new account creation. The Sign up
   * view then explains it instead of offering a form or social buttons;
   * Sign in stays available.
   */
  newSignupsEnabled?: boolean;
  signupChallengeSiteKey?: string;
  /** Email sign-in also needs the challenge (the deployment's `signInChallengeRequired`). */
  signInChallengeRequired?: boolean;
  /** Email sign-up for the first account needs the install's setup code. */
  setupCodeRequired?: boolean;
  /** New accounts are created only with Microsoft; Sign up then offers just that. */
  signUpMicrosoftOnly?: boolean;
  /** Heedeo signup scoring's script, loaded on this page while scoring is on. */
  heedeo?: HeedeoClientConfig | undefined;
  /** An expired or invalid email-verification link returned the person here. */
  verificationLinkError?: VerificationLinkError | null;
  /**
   * The page query string. `?mode=signup` opens Sign up and a Better Auth
   * verification-link error opens the resend form, unless the explicit
   * `initialMode` / `verificationLinkError` props say otherwise.
   */
  search?: string;
  presentation?: "card" | "embedded";
  invitation?: { organizationName: string; targetEmail: string } | null;
  onDismissInvitation?: () => void;
  socialProviders?: readonly ManagedSocialProvider[];
  onSocialSubmit?: (
    provider: ManagedSocialProvider,
    signupChallengeToken?: string,
  ) => Promise<void>;
  /** The deployment offers passkey sign-in, and passkey-only accounts. */
  passkeySignIn?: boolean;
  passkeySignUp?: boolean;
  onPasskeySubmit?: (
    mode: "signin" | "signup",
    input?: { name: string; signupChallengeToken?: string },
  ) => Promise<void>;
  onSubmit: (
    mode: "signin" | "signup",
    input: {
      name: string;
      email: string;
      password: string;
      signupChallengeToken?: string;
      setupCode?: string;
    },
  ) => Promise<void>;
}) {
  const allowedModes = props.allowedModes ?? (["signin", "signup"] as const);
  const [verificationLinkError] = useState(
    () =>
      props.verificationLinkError ??
      (props.search === undefined ? null : verificationLinkErrorFromSearch(props.search)),
  );
  // A returning verification-link failure always starts from the Sign in side.
  const requestedInitialMode = verificationLinkError
    ? "signin"
    : (props.initialMode ??
      (props.search === undefined ? undefined : managedAuthModeFromSearch(props.search)) ??
      "signin");
  const [mode, setMode] = useState<ManagedAuthMode>(
    allowedModes.includes(requestedInitialMode)
      ? requestedInitialMode
      : (allowedModes[0] ?? "signin"),
  );
  const emailVerificationRequired = props.emailVerificationRequired ?? true;
  // An operator can pause sign-ups after this page loaded; the server's typed
  // refusal then switches this tab to the same paused view.
  const [signupsPausedByServer, setSignupsPausedByServer] = useState(false);
  const newSignupsEnabled = (props.newSignupsEnabled ?? true) && !signupsPausedByServer;
  const Heading = props.presentation === "embedded" ? "h2" : "h1";
  const [invitationDismissed, setInvitationDismissed] = useState(false);
  const invitation = invitationDismissed ? null : (props.invitation ?? null);
  const [name, setName] = useState("");
  const [email, setEmail] = useState(props.invitation?.targetEmail ?? "");
  const [password, setPassword] = useState("");
  const [resetMode, setResetMode] = useState(false);
  // Offer a fresh link right away when an old verification link brought the person back.
  const [linkResendMode, setLinkResendMode] = useState(
    () => emailVerificationRequired && Boolean(verificationLinkError),
  );
  // Creating an account with only a name and a passkey: no email or password.
  const [passkeySignupMode, setPasskeySignupMode] = useState(false);
  const emailOnlyMode = resetMode || linkResendMode;
  const signupsPausedView = mode === "signup" && !emailOnlyMode && !newSignupsEnabled;
  // This deployment only lets approved email addresses sign up, and this one
  // isn't approved. Retrying can't succeed, so the form gives way to who to
  // ask, like the paused view.
  const [notAllowedEmail, setNotAllowedEmail] = useState<string | null>(null);
  const notAllowedView =
    mode === "signup" && !emailOnlyMode && !signupsPausedView && notAllowedEmail !== null;
  const signupClosedView = signupsPausedView || notAllowedView;
  const [passkeysSupported] = useState(browserSupportsPasskeys);
  const passkeysOffered = Boolean(props.onPasskeySubmit) && passkeysSupported;
  const passkeySignupView = passkeySignupMode && mode === "signup" && !signupClosedView;
  // The first account on a new install needs its setup code. The server can
  // also ask for it when this page's config predates the install.
  const [setupCode, setSetupCode] = useState("");
  const [setupCodeAskedByServer, setSetupCodeAskedByServer] = useState(false);
  const setupCodeView =
    mode === "signup" &&
    !emailOnlyMode &&
    !signupClosedView &&
    !passkeySignupView &&
    (props.setupCodeRequired === true || setupCodeAskedByServer);
  // Microsoft-only sign-up offers just the Microsoft button. The first
  // account, made with the setup code, still uses the email form.
  const microsoftOnlySignupView =
    mode === "signup" &&
    !emailOnlyMode &&
    !signupClosedView &&
    props.signUpMicrosoftOnly === true &&
    props.setupCodeRequired !== true &&
    !setupCodeAskedByServer &&
    props.socialProviders?.includes("microsoft") === true;
  const offerPasskeySignIn =
    mode === "signin" && !emailOnlyMode && passkeysOffered && props.passkeySignIn === true;
  const offerPasskeySignUp =
    mode === "signup" &&
    !emailOnlyMode &&
    !signupClosedView &&
    !passkeySignupView &&
    !microsoftOnlySignupView &&
    !invitation &&
    passkeysOffered &&
    props.passkeySignUp === true;
  // Focus the first field only with a mouse/trackpad: on a phone, autofocus
  // opens the keyboard and scrolls the page past the heading on arrival.
  const autoFocusFirstField =
    typeof window !== "undefined" && window.matchMedia?.("(pointer: fine)").matches === true;
  // Focus without scrolling, so a narrow window keeps the page's heading in
  // view; typing still brings the field into view. Email takes focus only when
  // the form arrives on Sign in, never when someone switches tabs. A field
  // below the fold of a short window doesn't take focus: keystrokes would go
  // somewhere the person can't see.
  const focusOnArrival = useCallback((input: HTMLInputElement | null) => {
    if (input && onScreen(input)) input.focus({ preventScroll: true });
  }, []);
  const emailFocusPending = useRef(autoFocusFirstField && mode !== "signup");
  const focusEmailOnArrival = useCallback((input: HTMLInputElement | null) => {
    if (!input || !emailFocusPending.current) return;
    emailFocusPending.current = false;
    if (onScreen(input)) input.focus({ preventScroll: true });
  }, []);
  // When the page query brought the link error, this panel owns it from here.
  const [ownsLocationLinkError] = useState(
    () => linkResendMode && !props.verificationLinkError && props.search !== undefined,
  );
  useEffect(() => {
    if (ownsLocationLinkError) clearVerificationLinkErrorFromLocation(window);
  }, [ownsLocationLinkError]);
  const heedeoScript = props.heedeo?.scriptUrl;
  const heedeoKey = props.heedeo?.publishableKey;
  useEffect(() => {
    if (heedeoScript && heedeoKey)
      preloadHeedeo({ scriptUrl: heedeoScript, publishableKey: heedeoKey });
  }, [heedeoScript, heedeoKey]);
  const [signupChallengeToken, setSignupChallengeToken] = useState<string>();
  const [challengeReset, setChallengeReset] = useState(0);
  // Email sign-in carries the same challenge as sign-up while it is enabled.
  const challengeRequired =
    !emailOnlyMode &&
    Boolean(props.signupChallengeSiteKey) &&
    (mode === "signup" || props.signInChallengeRequired === true);
  // Google or GitHub may sign someone in or create their account, so a click
  // on either tab carries a challenge token while new accounts are open.
  const socialChallenge = useSocialSignupChallenge(
    newSignupsEnabled ? props.signupChallengeSiteKey : undefined,
  );
  const [busy, setBusy] = useState(false);
  const [socialBusy, setSocialBusy] = useState<ManagedSocialProvider | null>(null);
  const socialClick = useRef(0);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [resendBusy, setResendBusy] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<ManagedAuthFormErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [formActionMode, setFormActionMode] = useState<ManagedAuthMode | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [verificationEmail, setVerificationEmail] = useState<string | null>(null);

  /** Another action replaces a Google or GitHub click still waiting on its challenge. */
  function stopSocialChallenge() {
    socialChallenge.cancel();
    setSocialBusy(null);
  }

  function selectMode(nextMode: ManagedAuthMode) {
    stopSocialChallenge();
    setMode(nextMode);
    setResetMode(false);
    setLinkResendMode(false);
    setPasskeySignupMode(false);
    setNotAllowedEmail(null);
    setFieldErrors({});
    setFormError(null);
    setFormActionMode(null);
    setSuccessMessage(null);
    setVerificationEmail(null);
  }

  function dismissInvitation() {
    setInvitationDismissed(true);
    setEmail("");
    props.onDismissInvitation?.();
  }

  function updateField(field: ManagedAuthField, value: string) {
    if (field === "name") setName(value);
    if (field === "email") setEmail(value);
    if (field === "password") setPassword(value);
    if (field === "email") setVerificationEmail(null);
    setFieldErrors((current) => {
      if (!current[field]) return current;
      const next = { ...current };
      delete next[field];
      return next;
    });
    setFormError(null);
    setFormActionMode(null);
    setSuccessMessage(null);
  }

  async function submit() {
    stopSocialChallenge();
    if (passkeySignupView) {
      await submitPasskey("signup");
      return;
    }
    const input = { name: name.trim(), email: email.trim(), password };
    const validationErrors = validateManagedAuthInput(
      emailOnlyMode ? "signin" : mode,
      emailOnlyMode ? { ...input, password: "email-only-request" } : input,
    );
    setFieldErrors(validationErrors);
    setFormError(null);
    setFormActionMode(null);
    setSuccessMessage(null);
    setVerificationEmail(null);
    if (Object.keys(validationErrors).length > 0) return;
    // Block an empty code only once the server asked for it: a page loaded
    // before the first account existed may no longer need one.
    if (setupCodeAskedByServer && !setupCode.trim()) {
      setFormError("Enter your install's setup code.");
      return;
    }
    if (challengeRequired && !signupChallengeToken) {
      setFormError(
        mode === "signin"
          ? "Complete the verification to sign in."
          : "Complete the signup verification.",
      );
      return;
    }
    setBusy(true);
    try {
      if (linkResendMode) {
        await sendVerificationEmail({ email: input.email });
        setSuccessMessage(
          "If this email still needs verification, we sent a new link. Check your inbox and spam folder.",
        );
        return;
      }
      if (resetMode) {
        await requestPasswordReset(input.email);
        setSuccessMessage(
          "If this email has an account, we sent a password-reset link. Check your inbox and spam folder.",
        );
        return;
      }
      await props.onSubmit(mode, {
        ...input,
        name: input.name || input.email,
        ...(challengeRequired ? { signupChallengeToken } : {}),
        ...(setupCodeView && setupCode.trim() ? { setupCode: setupCode.trim() } : {}),
      });
      if (mode === "signup") {
        if (emailVerificationRequired) setVerificationEmail(input.email);
        setSuccessMessage(
          emailVerificationRequired
            ? `We sent a verification link to ${input.email}.`
            : "Account created. You can sign in now.",
        );
      }
    } catch (error) {
      if (linkResendMode) {
        setFormError("We couldn't send a verification email. Please try again.");
        return;
      }
      if (resetMode) {
        setFormError("We couldn't request a password reset. Please try again.");
        return;
      }
      if (
        mode === "signup" &&
        error instanceof AuthApiError &&
        error.code === MANAGED_AUTH_NEW_SIGNUPS_PAUSED_CODE
      ) {
        setSignupsPausedByServer(true);
        return;
      }
      if (
        mode === "signup" &&
        error instanceof AuthApiError &&
        error.code === MANAGED_AUTH_SIGNUP_EMAIL_NOT_ALLOWED_CODE
      ) {
        setNotAllowedEmail(input.email);
        return;
      }
      if (
        mode === "signup" &&
        error instanceof AuthApiError &&
        error.code === MANAGED_AUTH_SETUP_CODE_REQUIRED_CODE
      ) {
        setSetupCodeAskedByServer(true);
        setFormError(
          setupCodeView && setupCode.trim()
            ? "That setup code isn't right."
            : "Enter your install's setup code.",
        );
        return;
      }
      const failure = managedAuthFailure(mode, error);
      setFieldErrors(failure.fields);
      setFormError(failure.message);
      setFormActionMode(failure.switchTo);
      if (emailVerificationRequired && failure.canResendVerification) {
        setVerificationEmail(input.email);
      }
    } finally {
      setBusy(false);
      if (challengeRequired) {
        setSignupChallengeToken(undefined);
        setChallengeReset((value) => value + 1);
      }
    }
  }

  async function resendVerification() {
    const normalizedEmail = verificationEmail;
    if (!normalizedEmail) return;
    const validationErrors = validateManagedAuthInput("signin", {
      name: "",
      email: normalizedEmail,
      password: "verification-placeholder",
    });
    if (validationErrors.email) {
      setFieldErrors({ email: validationErrors.email });
      return;
    }
    setFieldErrors({});
    setFormError(null);
    setFormActionMode(null);
    setSuccessMessage(null);
    setResendBusy(true);
    try {
      await sendVerificationEmail({ email: normalizedEmail });
      // Signed out, the server answers alike whether or not the email could be
      // sent, so the account's existence stays private; don't promise delivery.
      setSuccessMessage(
        `If ${normalizedEmail} still needs verification, we sent a new link. Check your inbox and spam folder.`,
      );
    } catch {
      setFormError("We couldn't send a verification email. Please try again.");
      setFormActionMode(null);
    } finally {
      setResendBusy(false);
    }
  }

  async function submitSocial(provider: ManagedSocialProvider) {
    if (!props.onSocialSubmit) return;
    const click = ++socialClick.current;
    setSocialBusy(provider);
    setFieldErrors({});
    setFormError(null);
    setFormActionMode(null);
    setSuccessMessage(null);
    // The email form's visible widget may already hold a solved token; it is used up here.
    let token = challengeRequired ? signupChallengeToken : undefined;
    if (token) {
      setSignupChallengeToken(undefined);
      setChallengeReset((value) => value + 1);
    } else {
      const outcome = await socialChallenge.run();
      if (outcome.status === "cancelled") {
        // A newer click owns the busy state; otherwise nothing is pending now.
        if (socialClick.current === click) setSocialBusy(null);
        return;
      }
      if (outcome.status === "verified") token = outcome.token;
    }
    try {
      await props.onSocialSubmit(provider, token);
    } catch {
      setFormError(`Couldn't continue with ${SOCIAL_PROVIDER_LABELS[provider]}. Try again.`);
      setFormActionMode(null);
      setSocialBusy(null);
    }
  }

  async function submitPasskey(kind: "signin" | "signup") {
    if (!props.onPasskeySubmit) return;
    stopSocialChallenge();
    const trimmedName = name.trim();
    setFieldErrors({});
    setFormError(null);
    setFormActionMode(null);
    setSuccessMessage(null);
    setVerificationEmail(null);
    if (kind === "signup") {
      if (!trimmedName) {
        setFieldErrors({ name: "Enter your name." });
        return;
      }
      if (trimmedName.length > 80) {
        setFieldErrors({ name: "Use 80 characters or fewer." });
        return;
      }
      if (challengeRequired && !signupChallengeToken) {
        setFormError("Complete the signup verification.");
        return;
      }
    }
    setPasskeyBusy(true);
    try {
      await props.onPasskeySubmit(
        kind,
        kind === "signup"
          ? {
              name: trimmedName,
              ...(challengeRequired && signupChallengeToken ? { signupChallengeToken } : {}),
            }
          : undefined,
      );
    } catch (error) {
      if (
        kind === "signup" &&
        error instanceof AuthApiError &&
        error.code === MANAGED_AUTH_NEW_SIGNUPS_PAUSED_CODE
      ) {
        setSignupsPausedByServer(true);
        setPasskeySignupMode(false);
        return;
      }
      if (
        kind === "signup" &&
        error instanceof AuthApiError &&
        error.code === MANAGED_AUTH_SIGNUP_EMAIL_NOT_ALLOWED_CODE
      ) {
        setNotAllowedEmail("");
        setPasskeySignupMode(false);
        return;
      }
      const failure = passkeyFailure(kind, error);
      setFormError(failure.message);
      setFormActionMode(failure.switchTo);
    } finally {
      setPasskeyBusy(false);
      if (kind === "signup" && challengeRequired) {
        setSignupChallengeToken(undefined);
        setChallengeReset((value) => value + 1);
      }
    }
  }

  // While Cloudflare asks for interaction, the rest of the form stays usable:
  // another choice cancels the waiting Google or GitHub click.
  const socialLocked = socialBusy !== null && !socialChallenge.interactive;
  const formInteractionBusy = busy || resendBusy || socialLocked || passkeyBusy;
  const passkeyButton =
    offerPasskeySignIn || offerPasskeySignUp ? (
      <Button
        type="button"
        variant="outline"
        className="min-h-11 w-full justify-center"
        disabled={formInteractionBusy}
        onClick={() => {
          if (offerPasskeySignIn) {
            void submitPasskey("signin");
            return;
          }
          stopSocialChallenge();
          setPasskeySignupMode(true);
          setFieldErrors({});
          setFormError(null);
          setFormActionMode(null);
          setSuccessMessage(null);
          // The button that was pressed goes away; the name is the next step.
          requestAnimationFrame(() => document.getElementById("managed-auth-name")?.focus());
        }}
      >
        {passkeyBusy ? (
          <Loader2Icon className="size-4 animate-spin motion-reduce:animate-none" />
        ) : (
          <KeyRoundIcon className="size-4" />
        )}
        <StableLabel>
          {offerPasskeySignIn ? "Sign in with a passkey" : "Create account with a passkey"}
        </StableLabel>
      </Button>
    ) : null;
  const showSocial =
    !signupClosedView &&
    !emailOnlyMode &&
    !passkeySignupView &&
    (!invitation || microsoftOnlySignupView) &&
    Boolean(props.socialProviders?.length) &&
    Boolean(props.onSocialSubmit);
  const resendVerificationControl = verificationEmail ? (
    <div className="mt-2">
      <p className="text-xs text-fg-subtle">
        Look for “Verify your Opengeni email” in your inbox or spam folder. After verifying, return
        here to sign in.
      </p>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={resendBusy || busy || socialLocked}
        onClick={() => void resendVerification()}
      >
        {resendBusy ? (
          <Loader2Icon className="size-4 animate-spin" />
        ) : (
          <RefreshCwIcon className="size-4" />
        )}
        Resend verification email
      </Button>
    </div>
  ) : null;

  return (
    <section
      className={
        props.presentation === "embedded"
          ? "w-full"
          : "og-page-glow flex flex-1 items-center justify-center px-4"
      }
    >
      <form
        noValidate
        className={
          props.presentation === "embedded"
            ? "w-full"
            : "w-full max-w-sm rounded-xl border border-border bg-surface p-6"
        }
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="mb-4 flex items-center gap-3">
          <span className="flex size-9 items-center justify-center rounded-md bg-brand-strong/20 text-brand">
            <UserIcon className="size-4" />
          </span>
          <div>
            <Heading className="text-base font-semibold">
              {linkResendMode
                ? "Get a new verification link"
                : resetMode
                  ? "Reset password"
                  : passkeySignupView
                    ? "Create account with a passkey"
                    : mode === "signup"
                      ? "Create account"
                      : "Sign in"}
            </Heading>
            <p className="text-sm text-fg-subtle">
              {linkResendMode
                ? verificationLinkError === "expired"
                  ? "That verification link has expired. Enter your email and we'll send a new one."
                  : "That verification link is no longer valid. Enter your email and we'll send a new one."
                : resetMode
                  ? "Enter your email to receive a password-reset link."
                  : signupsPausedView
                    ? "Existing accounts can still sign in."
                    : notAllowedView
                      ? notAllowedEmail
                        ? `${notAllowedEmail} isn't on this service's list of approved email addresses.`
                        : "This email address isn't approved for this service yet."
                      : passkeySignupView
                        ? "No email or password. You'll sign in with this passkey."
                        : invitation
                          ? mode === "signup"
                            ? `Create an account for ${invitation.targetEmail} to continue joining ${invitation.organizationName}.`
                            : `Sign in as ${invitation.targetEmail} to continue joining ${invitation.organizationName}.`
                          : mode === "signup"
                            ? "It only takes a minute."
                            : "Welcome back."}
            </p>
          </div>
        </div>
        {invitation ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="mb-3 px-0"
            disabled={formInteractionBusy}
            onClick={dismissInvitation}
          >
            Use another account without this invitation
          </Button>
        ) : null}
        {allowedModes.length > 1 && !linkResendMode ? (
          <div className="mb-4 grid grid-cols-2 rounded-md border border-border bg-bg p-1">
            <Button
              type="button"
              size="sm"
              variant={mode === "signin" ? "secondary" : "ghost"}
              className={mode === "signin" ? "text-fg" : "text-fg-muted"}
              disabled={formInteractionBusy}
              onClick={() => selectMode("signin")}
            >
              Sign in
            </Button>
            <Button
              type="button"
              size="sm"
              variant={mode === "signup" ? "secondary" : "ghost"}
              className={mode === "signup" ? "text-fg" : "text-fg-muted"}
              disabled={formInteractionBusy}
              onClick={() => selectMode("signup")}
            >
              Sign up
            </Button>
          </div>
        ) : null}
        {signupsPausedView ? (
          <SignupsPausedNotice
            invitation={invitation}
            onSignIn={allowedModes.includes("signin") ? () => selectMode("signin") : undefined}
          />
        ) : null}
        {notAllowedView ? (
          <EmailNotAllowedNotice
            invitation={invitation}
            onUseDifferentEmail={
              invitation
                ? undefined
                : () => {
                    setNotAllowedEmail(null);
                    setEmail("");
                    requestAnimationFrame(() =>
                      document.getElementById("managed-auth-email")?.focus(),
                    );
                  }
            }
            onSignIn={allowedModes.includes("signin") ? () => selectMode("signin") : undefined}
          />
        ) : null}
        {challengeRequired && !signupClosedView ? (
          <SignupChallenge
            siteKey={props.signupChallengeSiteKey!}
            onToken={setSignupChallengeToken}
            resetKey={challengeReset}
          />
        ) : null}
        {showSocial || passkeyButton ? (
          <>
            <div className="grid gap-2">
              {passkeyButton}
              {showSocial ? (
                <ManagedSocialAuthButtons
                  providers={microsoftOnlySignupView ? ["microsoft"] : props.socialProviders!}
                  busyProvider={socialLocked ? socialBusy : null}
                  disabled={busy || resendBusy || passkeyBusy}
                  onSelect={(provider) => void submitSocial(provider)}
                />
              ) : null}
            </div>
            {showSocial ? socialChallenge.element : null}
            {microsoftOnlySignupView ? null : <ManagedAuthDivider />}
          </>
        ) : null}
        {mode === "signup" && !signupClosedView && !microsoftOnlySignupView ? (
          <div className="mb-3">
            <Label htmlFor="managed-auth-name">Name</Label>
            <Input
              id="managed-auth-name"
              value={name}
              disabled={formInteractionBusy}
              onChange={(event) => updateField("name", event.target.value)}
              autoComplete="name"
              className="mt-2"
              ref={autoFocusFirstField ? focusOnArrival : undefined}
              aria-invalid={Boolean(fieldErrors.name)}
              aria-describedby={fieldErrors.name ? "managed-auth-name-error" : undefined}
            />
            {fieldErrors.name ? (
              <p
                id="managed-auth-name-error"
                role="alert"
                className="mt-1.5 text-xs text-status-failed"
              >
                {fieldErrors.name}
              </p>
            ) : passkeySignupView ? (
              <p className="mt-1.5 text-xs text-fg-subtle">
                Shown in your workspaces instead of an email address.
              </p>
            ) : null}
          </div>
        ) : null}
        {signupClosedView || passkeySignupView || microsoftOnlySignupView ? null : (
          <div className="mb-3">
            <Label htmlFor="managed-auth-email">Email</Label>
            <Input
              id="managed-auth-email"
              type="email"
              value={email}
              disabled={formInteractionBusy}
              readOnly={invitation !== null}
              onChange={(event) => updateField("email", event.target.value)}
              autoComplete="email"
              className="mt-2"
              ref={focusEmailOnArrival}
              aria-invalid={Boolean(fieldErrors.email)}
              aria-describedby={fieldErrors.email ? "managed-auth-email-error" : undefined}
            />
            {fieldErrors.email ? (
              <p
                id="managed-auth-email-error"
                role="alert"
                className="mt-1.5 text-xs text-status-failed"
              >
                {fieldErrors.email}
              </p>
            ) : null}
          </div>
        )}
        {!emailOnlyMode && !signupClosedView && !passkeySignupView && !microsoftOnlySignupView ? (
          <div>
            <Label htmlFor="managed-auth-password">Password</Label>
            <Input
              id="managed-auth-password"
              type="password"
              value={password}
              disabled={formInteractionBusy}
              onChange={(event) => updateField("password", event.target.value)}
              autoComplete={mode === "signin" ? "current-password" : "new-password"}
              className="mt-2"
              aria-invalid={Boolean(fieldErrors.password)}
              aria-describedby={fieldErrors.password ? "managed-auth-password-error" : undefined}
            />
            {fieldErrors.password ? (
              <p
                id="managed-auth-password-error"
                role="alert"
                className="mt-1.5 text-xs text-status-failed"
              >
                {fieldErrors.password}
              </p>
            ) : mode === "signup" ? (
              <p className="mt-1.5 text-xs text-fg-subtle">Use at least 8 characters.</p>
            ) : null}
          </div>
        ) : null}
        {setupCodeView ? (
          <div className="mt-3">
            <Label htmlFor="managed-auth-setup-code">Setup code</Label>
            <Input
              id="managed-auth-setup-code"
              value={setupCode}
              disabled={formInteractionBusy}
              onChange={(event) => {
                setSetupCode(event.target.value);
                setFormError(null);
              }}
              autoComplete="off"
              spellCheck={false}
              className="mt-2"
            />
            <p className="mt-1.5 text-xs text-fg-subtle">
              Only for the first account. The install prints how to get it.
            </p>
          </div>
        ) : null}
        {mode === "signin" ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="mt-2 px-0"
            disabled={formInteractionBusy}
            onClick={() => {
              const enterReset = !emailOnlyMode;
              selectMode("signin");
              setResetMode(enterReset);
              setPassword("");
            }}
          >
            {emailOnlyMode ? "Back to sign in" : "Forgot password?"}
          </Button>
        ) : null}
        {formError ? (
          <Notice
            tone="failed"
            title={
              linkResendMode
                ? "Couldn't send a new link"
                : resetMode
                  ? "Couldn't request password reset"
                  : mode === "signup"
                    ? "Couldn't create account"
                    : "Couldn't sign in"
            }
            className="mt-4"
            action={
              formActionMode && formActionMode !== mode && allowedModes.includes(formActionMode) ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={formInteractionBusy}
                  onClick={() => selectMode(formActionMode)}
                >
                  {formActionMode === "signin" ? "Sign in" : "Sign up"}
                </Button>
              ) : undefined
            }
          >
            {formError}
            {resendVerificationControl}
          </Notice>
        ) : null}
        {successMessage ? (
          <Notice
            tone="success"
            title={
              emailOnlyMode || emailVerificationRequired ? "Check your email" : "Account created"
            }
            className="mt-4"
          >
            {successMessage}
            {resendVerificationControl}
          </Notice>
        ) : null}
        {signupClosedView || microsoftOnlySignupView ? null : (
          <Button type="submit" className="mt-4 w-full" disabled={formInteractionBusy}>
            {busy || (passkeySignupView && passkeyBusy) ? (
              <Loader2Icon className="size-4 animate-spin" />
            ) : passkeySignupView ? (
              <KeyRoundIcon className="size-4" />
            ) : (
              <CheckIcon className="size-4" />
            )}
            <StableLabel>
              {linkResendMode
                ? "Send new link"
                : resetMode
                  ? "Send reset link"
                  : passkeySignupView
                    ? "Create passkey"
                    : mode === "signup"
                      ? "Create account"
                      : "Sign in"}
            </StableLabel>
          </Button>
        )}
        {passkeySignupView ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="mt-2 w-full"
            disabled={formInteractionBusy}
            onClick={() => {
              setPasskeySignupMode(false);
              setFieldErrors({});
              setFormError(null);
              setFormActionMode(null);
            }}
          >
            Use email instead
          </Button>
        ) : null}
        {mode === "signin" && !emailOnlyMode && allowedModes.includes("signup") ? (
          <p className="mt-3 text-center text-sm text-fg-subtle">
            New here?{" "}
            <Button
              type="button"
              variant="link"
              size="sm"
              className="h-auto px-0 font-medium text-fg underline underline-offset-4"
              disabled={formInteractionBusy}
              onClick={() => selectMode("signup")}
            >
              Create an account
            </Button>
          </p>
        ) : null}
        {passkeySignupView ? (
          <p className="mt-2 text-center text-xs text-fg-subtle">
            Your browser or password manager keeps the passkey. Add a second one later under
            Security so you can't get locked out.
          </p>
        ) : microsoftOnlySignupView ? (
          <p className="mt-3 text-center text-xs text-fg-subtle">
            New accounts here are created with Microsoft.
          </p>
        ) : mode === "signup" && !signupClosedView ? (
          <p className="mt-2 text-center text-xs text-fg-subtle">
            {emailVerificationRequired
              ? "We'll email you a link before you can sign in."
              : "You're signed in right away; no verification email is sent."}
          </p>
        ) : null}
      </form>
    </section>
  );
}

function SignupsPausedNotice(props: {
  invitation: { organizationName: string; targetEmail: string } | null;
  onSignIn: (() => void) | undefined;
}) {
  return (
    <div data-testid="managed-auth-signups-paused">
      <Notice tone="info" title="New accounts are paused" live="polite">
        {SIGNUPS_PAUSED_MESSAGE}
        {props.invitation
          ? ` To join ${props.invitation.organizationName}, open the invitation link from your email to set up your account.`
          : null}
      </Notice>
      {props.onSignIn ? (
        <Button type="button" className="mt-4 w-full" onClick={props.onSignIn}>
          Sign in to an existing account
        </Button>
      ) : null}
    </div>
  );
}

function EmailNotAllowedNotice(props: {
  invitation: { organizationName: string; targetEmail: string } | null;
  onUseDifferentEmail: (() => void) | undefined;
  onSignIn: (() => void) | undefined;
}) {
  return (
    <div data-testid="managed-auth-signup-email-not-allowed">
      <Notice tone="info" title="Ask for your email to be allowed" live="polite">
        {props.invitation
          ? // A team invitation doesn't approve the address for the service, so
            // sending the person back to the link they just used can't help.
            `This email can't create an account here, and an invitation to ${props.invitation.organizationName} doesn't give ${props.invitation.targetEmail} access on its own. Ask the admin of this service to allow ${props.invitation.targetEmail}, then open your invitation link again.`
          : SIGNUP_EMAIL_NOT_ALLOWED_MESSAGE}
      </Notice>
      {props.onUseDifferentEmail ? (
        <Button type="button" className="mt-4 w-full" onClick={props.onUseDifferentEmail}>
          Use a different email
        </Button>
      ) : null}
      {props.onSignIn ? (
        <Button
          type="button"
          variant={props.onUseDifferentEmail ? "outline" : "default"}
          className={props.onUseDifferentEmail ? "mt-2 w-full" : "mt-4 w-full"}
          onClick={props.onSignIn}
        >
          Sign in to an existing account
        </Button>
      ) : null}
    </div>
  );
}
