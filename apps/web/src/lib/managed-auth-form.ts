import { AuthApiError } from "@/api";
import {
  MANAGED_AUTH_NEW_SIGNUPS_PAUSED_CODE,
  MANAGED_AUTH_SIGN_IN_EMAIL_NOT_ALLOWED_CODE,
  MANAGED_AUTH_SIGNUP_EMAIL_NOT_ALLOWED_CODE,
  MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY_CODE,
  SIGN_IN_EMAIL_NOT_ALLOWED_MESSAGE,
  SIGNUP_EMAIL_NOT_ALLOWED_MESSAGE,
  SIGNUP_MICROSOFT_ONLY_MESSAGE,
  SIGNUPS_PAUSED_MESSAGE,
  SSO_REQUIRED_CODE,
  SSO_REQUIRED_MESSAGE,
} from "@/lib/signups-paused";

import {
  ManagedAuthSessionUnavailableError,
  type ManagedAuthMode,
} from "@opengeni/react/app/lib/managed-auth-transition";

export type ManagedAuthField = "name" | "email" | "password";

export type ManagedAuthFormErrors = Partial<Record<ManagedAuthField, string>>;

export type ManagedAuthFailure = {
  fields: ManagedAuthFormErrors;
  message: string | null;
  switchTo: ManagedAuthMode | null;
  canResendVerification: boolean;
};

export function validManagedAuthEmail(value: string): boolean {
  const email = value.trim();
  return email.length <= 320 && email.includes("@") && /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email);
}

export function validateManagedAuthInput(
  mode: ManagedAuthMode,
  input: { name: string; email: string; password: string },
): ManagedAuthFormErrors {
  const errors: ManagedAuthFormErrors = {};
  if (mode === "signup" && !input.name.trim()) {
    errors.name = "Enter your name.";
  }
  if (!input.email.trim()) {
    errors.email = "Enter your email address.";
  } else if (!validManagedAuthEmail(input.email)) {
    errors.email = "Enter a valid email address.";
  }
  if (!input.password) {
    errors.password = "Enter your password.";
  } else if (mode === "signup" && input.password.length < 8) {
    errors.password = "Choose a password with at least 8 characters.";
  }
  return errors;
}

export function managedAuthFailure(mode: ManagedAuthMode, error: unknown): ManagedAuthFailure {
  if (error instanceof ManagedAuthSessionUnavailableError) {
    return {
      fields: {},
      message:
        error.mode === "signup"
          ? "Your account was created, but we couldn't start your session. Switch to sign in and use the password you just chose."
          : "Your details were accepted, but we couldn't start your session. Please try again.",
      switchTo: error.mode === "signup" ? "signin" : null,
      canResendVerification: false,
    };
  }

  if (error instanceof AuthApiError) {
    if (error.code?.startsWith("SIGNUP_CHALLENGE_")) {
      return { fields: {}, message: error.message, switchTo: null, canResendVerification: false };
    }
    if (error.code === MANAGED_AUTH_NEW_SIGNUPS_PAUSED_CODE) {
      return {
        fields: {},
        message: `${SIGNUPS_PAUSED_MESSAGE} If you already have an account, sign in instead.`,
        switchTo: "signin",
        canResendVerification: false,
      };
    }
    if (error.code === MANAGED_AUTH_SIGNUP_EMAIL_NOT_ALLOWED_CODE) {
      return {
        fields: {},
        message: `${SIGNUP_EMAIL_NOT_ALLOWED_MESSAGE} If you already have an account, sign in instead.`,
        switchTo: "signin",
        canResendVerification: false,
      };
    }
    if (error.code === MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY_CODE) {
      return {
        fields: {},
        message: SIGNUP_MICROSOFT_ONLY_MESSAGE,
        switchTo: null,
        canResendVerification: false,
      };
    }
    if (error.code === MANAGED_AUTH_SIGN_IN_EMAIL_NOT_ALLOWED_CODE) {
      return {
        fields: {},
        message: SIGN_IN_EMAIL_NOT_ALLOWED_MESSAGE,
        switchTo: null,
        canResendVerification: false,
      };
    }
    if (error.code === SSO_REQUIRED_CODE) {
      return {
        fields: {},
        message: SSO_REQUIRED_MESSAGE,
        switchTo: null,
        canResendVerification: false,
      };
    }
    if (error.code === "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL") {
      return {
        fields: { email: "An account already exists for this email." },
        message: "Sign in with this email instead, or use a different email address.",
        switchTo: "signin",
        canResendVerification: false,
      };
    }
    if (error.code === "INVALID_EMAIL_OR_PASSWORD") {
      return {
        fields: {},
        message: "Email or password is incorrect.",
        switchTo: null,
        canResendVerification: false,
      };
    }
    if (error.code === "EMAIL_NOT_VERIFIED") {
      return {
        fields: {},
        message: "Verify your email before signing in.",
        switchTo: null,
        canResendVerification: true,
      };
    }
    if (
      error.code === "VALIDATION_ERROR" &&
      (error.field === "email" || /email/i.test(error.message))
    ) {
      return {
        fields: { email: "Enter a valid email address." },
        message: null,
        switchTo: null,
        canResendVerification: false,
      };
    }
    if (
      error.code === "VALIDATION_ERROR" &&
      (error.field === "password" || /password/i.test(error.message))
    ) {
      return {
        fields: {
          password:
            mode === "signup"
              ? "Choose a password with at least 8 characters."
              : "Enter a valid password.",
        },
        message: null,
        switchTo: null,
        canResendVerification: false,
      };
    }
    if (error.status === 429) {
      return {
        fields: {},
        message: "Too many attempts. Wait a moment and try again.",
        switchTo: null,
        canResendVerification: false,
      };
    }
  }

  return {
    fields: {},
    message:
      mode === "signup"
        ? "We couldn't create your account. Please try again."
        : "We couldn't sign you in. Please try again.",
    switchTo: null,
    canResendVerification: false,
  };
}
