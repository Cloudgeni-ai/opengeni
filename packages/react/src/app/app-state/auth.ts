import type { ChatClient } from "@opengeni/sdk";
import { type Dispatch, type SetStateAction, useCallback, useEffect, useMemo } from "react";
import { noteClientCreated, rememberClientConfigRead } from "../../lib/client-config-read";
import type { AnalyticsEventName, AnalyticsProperties } from "../lib/analytics-types";
import { useNavigate, usePage, useRouterState } from "../lib/navigation";
import { sameSessionForContext } from "../lib/session-context";
import { useConsoleSharedQueries } from "../lib/shared-query";
import type { AuthSession, ClientConfig, Session, SlackUserLinkAccessRequest } from "../types";
import type { AppStateFields } from "./fields";
import type { SlackLinkPreparePhase } from "./slack-link";

/**
 * The least time between two "who is signed in?" checks caused by a refused
 * request or the tab coming back to the front. A 401 still checks at once.
 */
export const PRINCIPAL_RECHECK_INTERVAL_MS = 5_000;

/** Which sign-in this deployment asks for, whether it is done, and the client that uses it. */
export function useAppAuth({
  fields,
  host,
  configureManagedActorEpoch,
  createOpenGeniClient,
  signInPasskey,
  signUpPasskey,
}: {
  fields: AppStateFields;
  host: Readonly<{
    authority: "app" | "host";
    createOpenGeniClient: (beginSharedRead?: (() => number) | undefined) => ChatClient;
    fetchClientConfig: (
      signal?: AbortSignal | undefined,
      workspaceId?: string | undefined,
    ) => Promise<ClientConfig>;
    captureProductEvent: (
      name: AnalyticsEventName,
      properties?: AnalyticsProperties | undefined,
    ) => void;
    checkDeploymentRevision?: ((signal: AbortSignal) => Promise<void>) | undefined;
    fetchAuthSession: () => Promise<AuthSession | null>;
    signInEmail: (input: {
      email: string;
      password: string;
      rememberMe?: boolean;
      signupChallengeToken?: string;
    }) => Promise<unknown>;
    signUpEmail: (input: {
      name: string;
      email: string;
      password: string;
      signupChallengeToken?: string;
      setupCode?: string;
    }) => Promise<unknown>;
    signOutManaged: () => Promise<unknown>;
    startManagedSocialSignIn: (
      provider: "apple" | "github" | "google" | "microsoft",
      signupChallengeToken?: string | undefined,
    ) => Promise<void>;
    signInPasskey?: () => Promise<unknown>;
    signUpPasskey?: (input: { name: string; signupChallengeToken?: string }) => Promise<unknown>;
    subscribeSignInLost?:
      | ((listener: (reason?: "forbidden" | "signed_out" | undefined) => void) => () => void)
      | undefined;
    configureManagedActorEpoch: (epoch: string | null) => void;
    getStoredAccessKey: () => string | null;
    setStoredAccessKey: (value: string) => void;
    clearStoredAccessKey: () => void;
    slackLink: {
      workspaceId: () => string | null;
      phase: () => SlackLinkPreparePhase;
      prepare: (
        requestedWorkspaceId: string,
        exchange: (token: string) => Promise<SlackUserLinkAccessRequest>,
      ) => Promise<SlackUserLinkAccessRequest | null>;
      clear: () => void;
    };
    initialInvalidSlackLinkQueryWorkspaceId: string | null;
  }>;
  configureManagedActorEpoch: (epoch: string | null) => void;
  createOpenGeniClient: (beginSharedRead?: (() => number) | undefined) => ChatClient;
  signInPasskey: (() => Promise<unknown>) | undefined;
  signUpPasskey:
    | ((input: { name: string; signupChallengeToken?: string }) => Promise<unknown>)
    | undefined;
}) {
  const {
    setSessionState,
    sessionChannelProjectionAuthority,
    clientConfig,
    clientConfigRead,
    authSession,
    managedAuthBootstrapComplete,
    accessContext,
    workspaces,
    invalidSlackLinkQueryWorkspaceId,
    setInvalidSlackLinkQueryWorkspaceId,
    hasAccessKey,
    accessKeyVersion,
  } = fields;

  const keyAuthRequired =
    host.authority === "app" &&
    (clientConfig?.auth.mode === "deploymentKey" || clientConfig?.auth.mode === "configuredToken");
  const managedAuthRequired =
    host.authority === "app" && clientConfig?.auth.mode === "managedSession";
  const browserAccountsConfigured =
    managedAuthRequired && clientConfig?.managedAuthSessionSetMode !== "legacy";
  const browserAccountsEnabled = browserAccountsConfigured && managedAuthBootstrapComplete;
  const managedEmailVerificationRequired =
    clientConfig?.auth.mode === "managedSession"
      ? (clientConfig.auth.emailVerificationRequired ?? true)
      : true;
  const managedSocialProviders =
    clientConfig?.auth.mode === "managedSession" ? (clientConfig.auth.socialProviders ?? []) : [];
  const managedPasskeySignIn =
    clientConfig?.auth.mode === "managedSession" &&
    clientConfig.auth.passkeySignIn === true &&
    signInPasskey !== undefined;
  const managedPasskeySignUp =
    managedPasskeySignIn &&
    clientConfig?.auth.mode === "managedSession" &&
    clientConfig.auth.passkeySignUp === true &&
    signUpPasskey !== undefined;
  // An older API omits the field; only an explicit false pauses account creation.
  const managedNewSignupsEnabled =
    clientConfig?.auth.mode === "managedSession"
      ? clientConfig.auth.newSignupsEnabled !== false
      : true;
  const keyAuthReady = !keyAuthRequired || hasAccessKey;
  const managedAuthReady = !managedAuthRequired || Boolean(authSession);
  const authReady = keyAuthReady && managedAuthReady;
  const defaultWorkspaceId =
    accessContext?.defaultWorkspaceId ??
    workspaces[0]?.id ??
    accessContext?.workspaceGrants[0]?.workspaceId ??
    null;
  const navigate = useNavigate();
  const hostPage = usePage();

  // Public routes render ahead of every auth/config gate: a user completing a
  // password reset is signed out by definition, so `/reset-password` must never
  // be intercepted by the sign-in panel or workspace-access loading.
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  useEffect(() => {
    if (!browserAccountsConfigured) configureManagedActorEpoch(null);
    return () => configureManagedActorEpoch(null);
  }, [browserAccountsConfigured, configureManagedActorEpoch]);
  useEffect(() => {
    if (
      invalidSlackLinkQueryWorkspaceId &&
      pathname !==
        `/workspaces/${encodeURIComponent(invalidSlackLinkQueryWorkspaceId)}/capabilities`
    ) {
      setInvalidSlackLinkQueryWorkspaceId(null);
    }
  }, [invalidSlackLinkQueryWorkspaceId, pathname, setInvalidSlackLinkQueryWorkspaceId]);
  // The @opengeni/sdk client behind every console API call and hook. Auth
  // headers are read per request; a new identity per key version makes the
  // hooks re-fetch and the event streams reconnect with the new credentials.
  const client = useMemo(() => {
    // The version is an explicit identity fence: credentials are read lazily,
    // but consumers need a new client object to reconnect hooks and streams.
    void accessKeyVersion;
    const created = createOpenGeniClient(sessionChannelProjectionAuthority.beginRead);
    noteClientCreated(created);
    return created;
  }, [accessKeyVersion, createOpenGeniClient, sessionChannelProjectionAuthority]);
  // Account lists and usage limits read through this client stay across
  // navigation and are cleared with it when an identity change replaces it;
  // "Available in" changes re-read them.
  useConsoleSharedQueries(client);
  // The bootstrap's config read also serves the API client's first contract
  // check and capability flags, which would otherwise read it again moments
  // later. Only a read started after this client was created is taken, briefly.
  useEffect(() => {
    if (clientConfig) rememberClientConfigRead(client, clientConfig, clientConfigRead.current);
  }, [client, clientConfig, clientConfigRead]);
  const setSession = useCallback<Dispatch<SetStateAction<Session | null>>>(
    (value) => {
      setSessionState((current) => {
        const next =
          typeof value === "function"
            ? (value as (previous: Session | null) => Session | null)(current)
            : value;
        return sameSessionForContext(current, next) ? current : next;
      });
    },
    [setSessionState],
  );

  return {
    keyAuthRequired,
    managedAuthRequired,
    browserAccountsConfigured,
    browserAccountsEnabled,
    managedEmailVerificationRequired,
    managedSocialProviders,
    managedPasskeySignIn,
    managedPasskeySignUp,
    managedNewSignupsEnabled,
    authReady,
    defaultWorkspaceId,
    navigate,
    hostPage,
    pathname,
    client,
    setSession,
  };
}

export type AppAuth = ReturnType<typeof useAppAuth>;
