import type { ChatClient } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import type { AppContextValue } from "../app-context";
import type { useAppState } from "../app-state";
import type { AnalyticsEventName, AnalyticsProperties } from "../lib/analytics-types";
import type { AuthSession, ClientConfig, SlackUserLinkAccessRequest } from "../types";
import type { SlackLinkPrepareController } from "./slack-link";

/**
 * Transport and sign-in functions the app state calls. Pass one stable object
 * (a module constant): its functions are read once per render.
 */
export type AppStateHost = Readonly<{
  /**
   * "app": the app owns sign-in (deployment key, configured token or managed
   * session, as the server's client configuration says). "host": the
   * embedding page already authenticated `createOpenGeniClient`'s client, so
   * no sign-in step or access-key gate runs.
   */
  authority: "app" | "host";
  createOpenGeniClient: (beginSharedRead?: () => number) => ChatClient<OpenGeniBrowserClient>;
  fetchClientConfig: (signal?: AbortSignal, workspaceId?: string) => Promise<ClientConfig>;
  /** Product analytics for sign-in and sign-up outcomes. */
  captureProductEvent: (name: AnalyticsEventName, properties?: AnalyticsProperties) => void;
  /** Re-checks the deployed revision on focus and on an interval; absent: never. */
  checkDeploymentRevision?: ((signal: AbortSignal) => Promise<void>) | undefined;
  // Sign-in for `authority: "app"`; hosts with `authority: "host"` never reach them.
  fetchAuthSession: () => Promise<AuthSession | null>;
  /**
   * True when the deployment is expected to use managed sign-in, for example
   * because it did on this browser's last visit. The session is then read
   * beside the client configuration instead of after it. Absent or false: after it.
   */
  managedSignInExpected?: (() => boolean) | undefined;
  signInEmail: (input: {
    email: string;
    password: string;
    rememberMe?: boolean;
    /** The sign-in form's challenge token when the deployment requires one. */
    signupChallengeToken?: string;
  }) => Promise<unknown>;
  signUpEmail: (input: {
    name: string;
    email: string;
    password: string;
    signupChallengeToken?: string;
    /** The install's first-account setup code, while the deployment asks for it. */
    setupCode?: string;
  }) => Promise<unknown>;
  signOutManaged: () => Promise<unknown>;
  startManagedSocialSignIn: (
    provider: "google" | "github" | "apple" | "microsoft",
    signupChallengeToken?: string,
  ) => Promise<void>;
  /**
   * Passkey sign-in and passkey-only sign-up. Both run the browser's WebAuthn
   * ceremony and leave the managed session cookie set; absent: the app offers
   * no passkeys even where the server would.
   */
  signInPasskey?: () => Promise<unknown>;
  signUpPasskey?: (input: { name: string; signupChallengeToken?: string }) => Promise<unknown>;
  /**
   * Calls the listener when an API request is refused because the page's
   * sign-in is gone (a 401 that says the sign-in was missing or expired);
   * `"forbidden"` for a 403, which may mean another tab signed in someone
   * else. Absent: the app only learns of a lapsed sign-in when it next loads.
   */
  subscribeSignInLost?:
    | ((listener: (reason?: "signed_out" | "forbidden") => void) => () => void)
    | undefined;
  configureManagedActorEpoch: (epoch: string | null) => void;
  getStoredAccessKey: () => string | null;
  setStoredAccessKey: (value: string) => void;
  clearStoredAccessKey: () => void;
  /** A signed Slack link the page opened with, exchanged once after sign-in. */
  slackLink: SlackLinkPrepareController<SlackUserLinkAccessRequest>;
  initialInvalidSlackLinkQueryWorkspaceId: string | null;
}>;

export type AppStateOptions = Readonly<{
  /** Skip the client-configuration bootstrap (public pages that need no session). */
  bootstrapSuspended: boolean;
}>;

export type AppState = ReturnType<typeof useAppState>;

export type StartSessionOptions = Parameters<AppContextValue["startSession"]>[2];
