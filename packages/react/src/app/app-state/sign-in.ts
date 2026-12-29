import { useCallback } from "react";
import { flushSync } from "react-dom";
import type { BrowserAccountTransition } from "../../accounts";
import { claimHumanInputDraftOwner } from "../../human-input-draft-store";
import { prepareRecordingsForSignOut, recordingOwnerKey } from "../../meetings/sign-out-recordings";
import { forgetSignedOutBrowserData } from "../../sign-out-browser-data";
import { useLatestCallback } from "../app-context";
import { beginSocialLoginAnalytics, noteSuccessfulLogin } from "../lib/analytics-login";
import type { AnalyticsEventName, AnalyticsProperties } from "../lib/analytics-types";
import {
  ManagedAuthSessionUnavailableError,
  signOutWithAuthoritativeReconciliation,
} from "../lib/managed-auth-transition";
import {
  loadCurrentManagedSelfContext,
  managedSelfContextIdentity,
} from "../lib/managed-self-context";
import { toast } from "../lib/toast";
import {
  ownsPrincipalTransition,
  runCurrentTransitionInvocation,
} from "../lib/workspace-transition";
import type { AuthSession, SlackUserLinkAccessRequest } from "../types";
import type { AppAuth } from "./auth";
import type { AppStateFields } from "./fields";
import type { RepositoryActions } from "./repository-actions";
import { type SlackLinkPreparePhase, preserveSlackLinkForManagedAuth } from "./slack-link";
import type { WorkspaceReset } from "./workspace-reset";

/** Signing in and out, and switching to another person or organization. */
export function useSignInActions({
  fields,
  auth,
  reset,
  repositoryActions,
  captureProductEvent,
  clearStoredAccessKey,
  configureManagedActorEpoch,
  fetchAuthSession,
  setStoredAccessKey,
  signInEmail,
  signOutManaged,
  signUpEmail,
  startManagedSocialSignIn,
  signInPasskey,
  signUpPasskey,
  slackLink,
}: {
  fields: AppStateFields;
  auth: AppAuth;
  reset: WorkspaceReset;
  repositoryActions: RepositoryActions;
  captureProductEvent: (
    name: AnalyticsEventName,
    properties?: AnalyticsProperties | undefined,
  ) => void;
  clearStoredAccessKey: () => void;
  configureManagedActorEpoch: (epoch: string | null) => void;
  fetchAuthSession: () => Promise<AuthSession | null>;
  setStoredAccessKey: (value: string) => void;
  signInEmail: (input: {
    email: string;
    password: string;
    rememberMe?: boolean;
    signupChallengeToken?: string;
  }) => Promise<unknown>;
  signOutManaged: () => Promise<unknown>;
  signUpEmail: (input: {
    name: string;
    email: string;
    password: string;
    signupChallengeToken?: string;
    setupCode?: string;
  }) => Promise<unknown>;
  startManagedSocialSignIn: (
    provider: "apple" | "github" | "google" | "microsoft",
    signupChallengeToken?: string | undefined,
  ) => Promise<void>;
  signInPasskey: (() => Promise<unknown>) | undefined;
  signUpPasskey:
    | ((input: { name: string; signupChallengeToken?: string }) => Promise<unknown>)
    | undefined;
  slackLink: {
    workspaceId: () => string | null;
    phase: () => SlackLinkPreparePhase;
    prepare: (
      requestedWorkspaceId: string,
      exchange: (token: string) => Promise<SlackUserLinkAccessRequest>,
    ) => Promise<SlackUserLinkAccessRequest | null>;
    clear: () => void;
  };
}) {
  const {
    clientConfig,
    authSession,
    setAuthSession,
    setAccessContext,
    setWorkspaces,
    workspaceChanges,
    setManagedSelfContext,
    setAccessError,
    principalTransitionIdentity,
    authPrincipalIdRef,
    accessPrincipalIdRef,
    managedSelfContextIdentityRef,
    startPrincipalRefresh,
    setHasAccessKey,
    accessKeyDraft,
    setAccessKeyDraft,
    accessKeyVersion,
    setAccessKeyVersion,
  } = fields;
  const { managedEmailVerificationRequired, authReady, navigate, client, setSession } = auth;
  const { invalidatePrincipalWorkspaceState } = reset;
  const { addManualRepository } = repositoryActions;

  function saveAccessKey() {
    const key = accessKeyDraft.trim();
    if (!key) {
      toast.error("Enter an access key");
      return;
    }
    invalidatePrincipalWorkspaceState();
    setStoredAccessKey(key);
    setHasAccessKey(true);
    setAccessKeyDraft("");
    setAccessError(null);
    setAccessKeyVersion((version) => version + 1);
  }

  function forgetAccessKey() {
    invalidatePrincipalWorkspaceState();
    clearStoredAccessKey();
    setHasAccessKey(false);
    setSession(null);
    setAccessContext(null);
    setWorkspaces([]);
    setAccessError(null);
    setAccessKeyVersion((version) => version + 1);
  }

  async function handleManagedAuth(
    mode: "signin" | "signup",
    input: {
      name: string;
      email: string;
      password: string;
      signupChallengeToken?: string;
      setupCode?: string;
    },
  ) {
    invalidatePrincipalWorkspaceState({
      preservePendingSlackLink: preserveSlackLinkForManagedAuth(mode, slackLink.phase()),
    });
    const acceptedPrincipal = principalTransitionIdentity.current;
    const ownsInvocation = () =>
      ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal);
    if (mode === "signup") {
      const signup = await runCurrentTransitionInvocation({
        isCurrent: ownsInvocation,
        request: async () => await signUpEmail(input),
      });
      if (signup.status === "stale") return;
      captureProductEvent("signup_submitted", {
        method: "email",
        verification_required: managedEmailVerificationRequired,
      });
    } else {
      const signin = await runCurrentTransitionInvocation({
        isCurrent: ownsInvocation,
        request: async () =>
          await signInEmail({
            email: input.email,
            password: input.password,
            rememberMe: true,
            ...(input.signupChallengeToken
              ? { signupChallengeToken: input.signupChallengeToken }
              : {}),
          }),
      });
      if (signin.status === "stale") return;
    }
    const sessionRead = await runCurrentTransitionInvocation({
      isCurrent: ownsInvocation,
      request: fetchAuthSession,
    });
    if (sessionRead.status === "stale") return;
    const nextSession = sessionRead.value;
    if (!nextSession && !(mode === "signup" && managedEmailVerificationRequired)) {
      throw new ManagedAuthSessionUnavailableError(mode);
    }
    authPrincipalIdRef.current = nextSession?.user.id ?? null;
    if (mode === "signin" && nextSession) noteSuccessfulLogin(nextSession.user.id, "email");
    setAuthSession(nextSession);
    setAccessKeyVersion((version) => version + 1);
  }

  async function handleManagedSessionSetSignup(input: {
    signupChallengeToken?: string;
    setupCode?: string;
    name: string;
    email: string;
    password: string;
  }) {
    invalidatePrincipalWorkspaceState();
    const acceptedPrincipal = principalTransitionIdentity.current;
    const signup = await runCurrentTransitionInvocation({
      isCurrent: () =>
        ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal),
      request: async () => await signUpEmail(input),
    });
    if (signup.status === "stale") return;
    captureProductEvent("signup_submitted", {
      method: "email",
      verification_required: managedEmailVerificationRequired,
    });
  }

  async function handleManagedSocialAuth(
    provider: "google" | "github" | "apple" | "microsoft",
    signupChallengeToken?: string,
  ) {
    invalidatePrincipalWorkspaceState({
      preservePendingSlackLink: preserveSlackLinkForManagedAuth("signin", slackLink.phase()),
    });
    beginSocialLoginAnalytics(provider);
    await startManagedSocialSignIn(provider, signupChallengeToken);
  }

  async function handleManagedPasskeyAuth(
    mode: "signin" | "signup",
    input?: { name: string; signupChallengeToken?: string },
  ) {
    if (!signInPasskey || (mode === "signup" && (!signUpPasskey || !input))) {
      throw new Error("Passkeys aren't available here");
    }
    invalidatePrincipalWorkspaceState({
      preservePendingSlackLink: preserveSlackLinkForManagedAuth(mode, slackLink.phase()),
    });
    const acceptedPrincipal = principalTransitionIdentity.current;
    const ownsInvocation = () =>
      ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal);
    const ceremony = await runCurrentTransitionInvocation({
      isCurrent: ownsInvocation,
      request: async () =>
        mode === "signup" ? await signUpPasskey!(input!) : await signInPasskey(),
    });
    if (ceremony.status === "stale") return;
    if (mode === "signup") {
      captureProductEvent("signup_submitted", { method: "passkey", verification_required: false });
    }
    const sessionRead = await runCurrentTransitionInvocation({
      isCurrent: ownsInvocation,
      request: fetchAuthSession,
    });
    if (sessionRead.status === "stale") return;
    const nextSession = sessionRead.value;
    if (!nextSession) throw new ManagedAuthSessionUnavailableError(mode);
    authPrincipalIdRef.current = nextSession.user.id;
    if (mode === "signin") noteSuccessfulLogin(nextSession.user.id, "passkey");
    else captureProductEvent("signup_completed", { method: "passkey", is_new_user: true });
    setAuthSession(nextSession);
    setAccessKeyVersion((version) => version + 1);
  }

  /**
   * Sign out and go home. `stayOnPage` keeps the address instead: sign-in shows
   * on whatever path is open, so a page that waits for someone to sign in (a
   * phone app's request) continues there with whoever signs in next.
   */
  async function handleManagedSignOut({ stayOnPage = false }: { stayOnPage?: boolean } = {}) {
    // Recordings still uploading from this device: the person waits for
    // them (and stays signed in) or discards them first.
    const owner = recordingOwnerKey(authSession?.user.email);
    if (!(await prepareRecordingsForSignOut(owner))) return;
    // Unmount authenticated readers before sign-out can invalidate their
    // cookie. Keep the neutral surface until an ambiguous response is
    // reconciled against the authoritative session.
    flushSync(() => {
      invalidatePrincipalWorkspaceState();
      setAuthSession(undefined);
      setAccessContext(null);
      setWorkspaces([]);
      setAccessError(null);
    });
    // The next person in this tab never sees this person's unsent answers,
    // messages or other per-person session storage.
    forgetSignedOutBrowserData();
    const acceptedPrincipal = principalTransitionIdentity.current;
    const ownsInvocation = () =>
      ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal);
    const reconciliation = await runCurrentTransitionInvocation({
      isCurrent: ownsInvocation,
      request: async () =>
        await signOutWithAuthoritativeReconciliation<AuthSession>({
          signOut: signOutManaged,
          readSession: fetchAuthSession,
        }),
    });
    if (reconciliation.status === "stale") return;
    const result = reconciliation.value;
    authPrincipalIdRef.current = result.session?.user.id ?? null;
    setAuthSession(result.session);
    // A definitive failure may restore the same user id. Rotate the client
    // identity anyway so access is loaded from the reconciled cookie result.
    setAccessKeyVersion((version) => version + 1);
    if (result.status === "reconciled_failure") {
      throw result.error;
    }
    setSession(null);
    if (!stayOnPage) await navigate({ to: "/", replace: true });
  }

  async function handleBrowserActorTransition(transition: BrowserAccountTransition) {
    // Commit the neutral auth/access surface before rotating transport
    // provenance. Aborting old requests while their routed tree is still
    // mounted lets rejection handlers/effects dispatch fresh work under the
    // next epoch. The synchronous commit removes those consumers first; the
    // immediately following rotation then aborts every remaining old request.
    flushSync(() => {
      invalidatePrincipalWorkspaceState();
      setAuthSession(undefined);
      setAccessContext(null);
      setWorkspaces([]);
      setAccessError(null);
    });
    configureManagedActorEpoch(transition.to?.actorEpoch ?? null);
    // Create the next client only after the old actor's transport and client
    // generation have been invalidated. This also reconnects streams for two
    // login bindings that resolve to the same canonical human but carry
    // distinct actor epochs.
    flushSync(() => {
      setAccessKeyVersion((version) => version + 1);
    });
    // A cross-tab/server hint first requests only the neutral fence. Do not
    // install or load any principal until the controller has reread authority
    // and invokes us again with the accepted projection.
    if (transition.to === null) return;
    if (transition.to.selectedSlotId === null || transition.to.state !== "ready") {
      // The authority reread has now proved that no tenant actor is selected.
      // Remove the revoked workspace/session deep link from browser history;
      // the earlier null transition is only a precommit hold and must not
      // navigate because its initiating mutation can still fail.
      // An app's approval page names no workspace, and is still the page to
      // return to after signing in, so its address stays.
      // Nobody is signed in any more, so forget what this tab kept for them.
      forgetSignedOutBrowserData();
      // Nobody here could be asked about recordings still on this device.
      void prepareRecordingsForSignOut(null, { ask: false });
      authPrincipalIdRef.current = null;
      setAuthSession(null);
      setSession(null);
      if (!/^\/native-sign-in\/?$/.test(window.location.pathname)) {
        await navigate({ to: "/", replace: true });
      }
      return;
    }
    const acceptedPrincipal = principalTransitionIdentity.current;
    const ownsInvocation = () =>
      !transition.signal.aborted &&
      ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal);
    try {
      const sessionRead = await runCurrentTransitionInvocation({
        isCurrent: ownsInvocation,
        request: fetchAuthSession,
      });
      if (sessionRead.status === "stale") return;
      const nextSession = sessionRead.value;
      authPrincipalIdRef.current = nextSession?.user.id ?? null;
      setAuthSession(nextSession);
    } catch (error) {
      if (ownsInvocation()) setAuthSession(null);
      throw error;
    }
  }

  // Context actions keep one identity while reading the newest committed state
  // through the callback ref. This prevents unrelated provider renders
  // (for example, an access-key draft keystroke) from invalidating the entire
  // routed application tree.
  const contextAddManualRepository = useLatestCallback(addManualRepository);
  const contextForgetAccessKey = useLatestCallback(forgetAccessKey);
  const contextHandleManagedSignOut = useLatestCallback(handleManagedSignOut);
  const contextHandleBrowserActorTransition = useLatestCallback(handleBrowserActorTransition);
  const revalidatePrincipalAccess = useCallback(
    () => setAccessKeyVersion((version) => version + 1),
    [setAccessKeyVersion],
  );
  // Onboarding may finish somewhere other than home (developer setup opens
  // its workspace's new chat); go there while access revalidates, so the app
  // opens on it. Resolves once the destination is the current location.
  const completeOrganizationOnboarding = useCallback(
    async (destination?: { workspaceId: string; sessionId?: string; agentSetup?: string }) => {
      const arrived = destination?.sessionId
        ? navigate({
            to: "/workspaces/$workspaceId/sessions/$sessionId",
            params: { workspaceId: destination.workspaceId, sessionId: destination.sessionId },
          })
        : destination?.agentSetup
          ? navigate({
              // The ready-made agent's guided setup, as the Agents page opens it.
              href: `/workspaces/${encodeURIComponent(destination.workspaceId)}/agents/setup?template=${encodeURIComponent(destination.agentSetup)}`,
            })
          : destination
            ? navigate({
                to: "/workspaces/$workspaceId/sessions",
                params: { workspaceId: destination.workspaceId },
              })
            : null;
      revalidatePrincipalAccess();
      await arrived;
    },
    [navigate, revalidatePrincipalAccess],
  );
  function refreshPrincipalAccess(): Promise<boolean> {
    return startPrincipalRefresh(loadPrincipalAccess);
  }
  async function loadPrincipalAccess(newer: () => Promise<boolean> | null): Promise<boolean> {
    if (!clientConfig || !authReady) return false;
    let acceptedPrincipal = principalTransitionIdentity.current;
    const acceptedManagedIdentity =
      clientConfig.auth.mode === "managedSession" && authSession
        ? managedSelfContextIdentity({
            credentialGeneration: accessKeyVersion,
            managedUserId: authSession.user.id,
          })
        : null;
    managedSelfContextIdentityRef.current = acceptedManagedIdentity;
    const selfContextPromise = acceptedManagedIdentity
      ? loadCurrentManagedSelfContext({
          identity: acceptedManagedIdentity,
          currentIdentity: () => managedSelfContextIdentityRef.current,
          request: () => client.listOrganizationMemberships(),
        })
      : Promise.resolve(null);
    const workspaceChangesBeforeRead = workspaceChanges.mark();
    const [nextAccessContext, nextWorkspaces, nextManagedSelfContext] = await Promise.all([
      client.getAccessContext(),
      client.listWorkspaces(),
      selfContextPromise,
    ]);
    // A newer refresh started after this one read: it has the later state.
    const handOver = newer();
    if (handOver) return await handOver;
    if (!ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal)) {
      return false;
    }
    if (acceptedManagedIdentity && nextManagedSelfContext === null) return false;
    if (
      nextManagedSelfContext &&
      nextAccessContext.subjectId !== nextManagedSelfContext.identity.subjectId
    ) {
      throw new Error("managed self context did not match the authenticated subject");
    }
    if (
      accessPrincipalIdRef.current !== null &&
      accessPrincipalIdRef.current !== nextAccessContext.subjectId
    ) {
      invalidatePrincipalWorkspaceState();
      acceptedPrincipal = principalTransitionIdentity.current;
      managedSelfContextIdentityRef.current = acceptedManagedIdentity;
    }
    if (!ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal)) {
      return false;
    }
    accessPrincipalIdRef.current = nextAccessContext.subjectId;
    claimHumanInputDraftOwner(nextAccessContext.subjectId);
    setAccessContext(nextAccessContext);
    setWorkspaces(workspaceChanges.replay(nextWorkspaces, workspaceChangesBeforeRead));
    setManagedSelfContext(nextManagedSelfContext);
    return true;
  }

  return {
    saveAccessKey,
    handleManagedAuth,
    handleManagedSessionSetSignup,
    handleManagedSocialAuth,
    handleManagedPasskeyAuth,
    contextAddManualRepository,
    contextForgetAccessKey,
    contextHandleManagedSignOut,
    contextHandleBrowserActorTransition,
    revalidatePrincipalAccess,
    completeOrganizationOnboarding,
    refreshPrincipalAccess,
  };
}
