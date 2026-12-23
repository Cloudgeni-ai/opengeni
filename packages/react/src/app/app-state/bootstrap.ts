import { resolveWorkspaceSessionDefaults } from "@opengeni/contracts";
import { useEffect, useRef } from "react";
import { claimHumanInputDraftOwner } from "../../human-input-draft-store";
import { deviceOnline } from "../../lib/use-calm-service-failure";
import { prepareRecordingsForSignOut } from "../../meetings/sign-out-recordings";
import { forgetSignedOutBrowserData } from "../../sign-out-browser-data";
import { observeSocialLoginResult } from "../lib/analytics-login";
import { bootstrapErrorPresentation, bootstrapWaitingPresentation } from "../lib/bootstrap-error";
import { readBootstrap } from "../lib/bootstrap-read";
import { startDeploymentRefresh } from "../lib/deployment-refresh";
import {
  loadCurrentManagedSelfContext,
  managedSelfContextIdentity,
} from "../lib/managed-self-context";
import { rememberRouteRecoveryNotice } from "../lib/route-recovery-notice";
import { initialReasoningEffort } from "../lib/session-tools";
import {
  isAuthorizedWorkspaceId,
  organizationWorkspacePreferenceStorageId,
  workspaceNavigationPreferenceStorageId,
  writeLastWorkspaceId,
  writeLastWorkspaceIdForOrganization,
} from "../lib/workspace-navigation-preference";
import { ownsPrincipalTransition } from "../lib/workspace-transition";
import type { AuthSession, ClientConfig } from "../types";
import { type AppAuth, PRINCIPAL_RECHECK_INTERVAL_MS } from "./auth";
import type { AppStateFields } from "./fields";
import type { WorkspaceReset } from "./workspace-reset";

/** How long a session read started beside the configuration may still answer for it. */
export const EARLY_SESSION_READ_MAX_AGE_MS = 10_000;

type EarlySessionRead = Readonly<{
  startedAt: number;
  /** The principal transition the read started under. */
  principal: AppStateFields["principalTransitionIdentity"]["current"];
  read: () => Promise<AuthSession | null>;
  session: Promise<AuthSession | null>;
}>;

/** Loading the configuration, the person's access and the workspace's repositories and tools. */
export function useAppBootstrap({
  fields,
  auth,
  reset,
  appStateOptions,
  checkDeploymentRevision,
  fetchAuthSession,
  fetchClientConfig,
  managedSignInExpected,
  subscribeSignInLost,
}: {
  fields: AppStateFields;
  auth: AppAuth;
  reset: WorkspaceReset;
  appStateOptions: Readonly<{ bootstrapSuspended: boolean }>;
  checkDeploymentRevision: ((signal: AbortSignal) => Promise<void>) | undefined;
  fetchAuthSession: () => Promise<AuthSession | null>;
  fetchClientConfig: (
    signal?: AbortSignal | undefined,
    workspaceId?: string | undefined,
  ) => Promise<ClientConfig>;
  managedSignInExpected: (() => boolean) | undefined;
  subscribeSignInLost:
    | ((listener: (reason?: "forbidden" | "signed_out" | undefined) => void) => () => void)
    | undefined;
}) {
  const {
    clientConfig,
    setClientConfig,
    clientConfigRead,
    setConfigError,
    configRequestVersion,
    authSession,
    setAuthSession,
    setManagedAuthBootstrapComplete,
    accessContext,
    setAccessContext,
    workspaces,
    setWorkspaces,
    workspaceChanges,
    setManagedSelfContext,
    setAccessLoading,
    setAccessError,
    setModel,
    setReasoningEffort,
    setLatencyMode,
    principalTransitionIdentity,
    authPrincipalIdRef,
    accessPrincipalIdRef,
    managedSelfContextIdentityRef,
    appliedWorkspaceSessionDefaultsKey,
    accessKeyVersion,
  } = fields;
  const { managedAuthRequired, browserAccountsConfigured, authReady, hostPage, pathname, client } =
    auth;
  const { invalidatePrincipalWorkspaceState } = reset;
  const earlySessionRead = useRef<EarlySessionRead | null>(null);

  useEffect(() => {
    if (appStateOptions.bootstrapSuspended) return;
    let cancelled = false;
    let stopDeploymentRefresh = () => {};
    let startedAt = 0;
    const controller = new AbortController();
    // Let synchronous effect cleanup (including StrictMode's discarded mount)
    // cancel before starting I/O. Active requests still abort on real cleanup.
    void Promise.resolve()
      .then(() => {
        if (!cancelled && managedSignInExpected?.()) {
          const session = fetchAuthSession();
          // Whoever takes the read handles its failure; an unused one is dropped.
          session.catch(() => undefined);
          earlySessionRead.current = {
            startedAt: Date.now(),
            principal: principalTransitionIdentity.current,
            read: fetchAuthSession,
            session,
          };
        }
        return readBootstrap({
          context: "client_configuration",
          request: () => {
            startedAt = Date.now();
            return fetchClientConfig(controller.signal);
          },
          signal: controller.signal,
          // An update parks the API for a while: say so calmly and continue
          // on our own as soon as it answers.
          waiting: {
            onWaiting: (error, elapsedMs) => {
              if (!cancelled) {
                setConfigError(
                  bootstrapWaitingPresentation(
                    error,
                    "client_configuration",
                    elapsedMs,
                    deviceOnline(),
                  ),
                );
              }
            },
          },
        });
      })
      .then((config) => {
        if (cancelled) {
          return;
        }
        clientConfigRead.current = { startedAt, readAt: Date.now() };
        setClientConfig(config);
        setConfigError(null);
        setModel(config.defaultModel);
        // Sync to the deployment default UNCONDITIONALLY: the full enum is now
        // representable, so a `none`/`minimal` default no longer gets clamped to
        // the "low" placeholder (which the server treated as an override beating
        // the deployer's configured default — a silent billing footgun).
        setReasoningEffort(initialReasoningEffort(config));
        setLatencyMode("standard");
        if (checkDeploymentRevision) {
          stopDeploymentRefresh = startDeploymentRefresh(checkDeploymentRevision);
        }
      })
      .catch((error) => {
        if (cancelled) {
          return;
        }
        const presentation = bootstrapErrorPresentation(error, "client_configuration");
        setConfigError(presentation);
      });
    return () => {
      cancelled = true;
      controller.abort();
      earlySessionRead.current = null;
      stopDeploymentRefresh();
    };
  }, [
    checkDeploymentRevision,
    configRequestVersion,
    fetchAuthSession,
    fetchClientConfig,
    managedSignInExpected,
    principalTransitionIdentity,
    appStateOptions.bootstrapSuspended,
    setConfigError,
    clientConfigRead,
    setClientConfig,
    setModel,
    setReasoningEffort,
    setLatencyMode,
  ]);

  useEffect(() => {
    // Taken once: anything that asks again reads the session afresh.
    const early = clientConfig ? earlySessionRead.current : null;
    if (clientConfig) earlySessionRead.current = null;
    if (!clientConfig) {
      setManagedAuthBootstrapComplete(false);
      return;
    }
    if (!managedAuthRequired) {
      if (authPrincipalIdRef.current !== null) {
        invalidatePrincipalWorkspaceState();
      }
      setAuthSession(null);
      setManagedAuthBootstrapComplete(true);
      return;
    }
    let cancelled = false;
    const acceptedPrincipal = principalTransitionIdentity.current;
    const controller = new AbortController();
    setManagedAuthBootstrapComplete(false);
    setAuthSession(undefined);
    let earlySession =
      early &&
      early.read === fetchAuthSession &&
      Date.now() - early.startedAt < EARLY_SESSION_READ_MAX_AGE_MS &&
      ownsPrincipalTransition(acceptedPrincipal, early.principal)
        ? early.session
        : null;
    const readSession = () => {
      const started = earlySession;
      earlySession = null;
      // A failure from before the configuration answered may be long over, and
      // a server error would read as signed out: ask again at once.
      return started ? started.catch(() => fetchAuthSession()) : fetchAuthSession();
    };
    // During an update the session read fails transiently. That is not
    // "signed out": keep waiting calmly and continue when the API answers.
    void readBootstrap({
      context: "client_configuration",
      request: readSession,
      signal: controller.signal,
      waiting: {
        onWaiting: (error, elapsedMs) => {
          if (!cancelled) {
            setConfigError(
              bootstrapWaitingPresentation(
                error,
                "client_configuration",
                elapsedMs,
                deviceOnline(),
              ),
            );
          }
        },
      },
    })
      .then((nextSession) => {
        if (
          cancelled ||
          !ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal)
        ) {
          return;
        }
        setConfigError((current) => (current?.recovering ? null : current));
        const nextPrincipalId = nextSession?.user.id ?? null;
        if (authPrincipalIdRef.current !== null && authPrincipalIdRef.current !== nextPrincipalId) {
          invalidatePrincipalWorkspaceState();
        }
        authPrincipalIdRef.current = nextPrincipalId;
        observeSocialLoginResult(nextSession);
        setAuthSession(nextSession);
        setManagedAuthBootstrapComplete(true);
      })
      .catch(() => {
        if (
          cancelled ||
          !ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal)
        ) {
          return;
        }
        setConfigError((current) => (current?.recovering ? null : current));
        setAuthSession(null);
        setManagedAuthBootstrapComplete(true);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    clientConfig,
    fetchAuthSession,
    managedAuthRequired,
    invalidatePrincipalWorkspaceState,
    setManagedAuthBootstrapComplete,
    authPrincipalIdRef,
    setAuthSession,
    principalTransitionIdentity,
    setConfigError,
  ]);

  // A request refused because the sign-in is gone (it expired, was revoked,
  // or its cookie lapsed) means every other background read fails the same
  // way. Confirm with the session read once, then leave the signed-in app at
  // once: its pages unmount, so their polling and streams stop, and the
  // sign-in surface shows (inside the desktop app it renews the window's
  // sign-in first). A refusal while the session is still live changes nothing.
  //
  // With one sign-in cookie per browser, another tab can sign in a different
  // person while this one still shows the first person's workspace: every
  // read is then refused with 403, not 401. A 403 or the tab coming back to
  // the front checks the session too (at most every few seconds). When
  // someone else is signed in, nothing this tab holds is theirs: it loads
  // their own workspace from scratch, which drops every in-memory cache, and
  // says why once it lands.
  useEffect(() => {
    if (!subscribeSignInLost || !managedAuthRequired || !authSession) return;
    const signedInUserId = authSession.user.id;
    const acceptedPrincipal = principalTransitionIdentity.current;
    const checksPrincipal = !browserAccountsConfigured;
    let cancelled = false;
    let checking = false;
    let lastPrincipalCheckAt = 0;
    const check = (reason: "signed_out" | "forbidden" | "visible") => {
      if (cancelled || checking) return;
      if (reason !== "signed_out") {
        if (!checksPrincipal) return;
        const now = Date.now();
        if (now - lastPrincipalCheckAt < PRINCIPAL_RECHECK_INTERVAL_MS) return;
        lastPrincipalCheckAt = now;
      }
      checking = true;
      void fetchAuthSession()
        .then((current) => {
          if (
            cancelled ||
            !ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal) ||
            current?.user.id === signedInUserId
          ) {
            return;
          }
          invalidatePrincipalWorkspaceState();
          authPrincipalIdRef.current = current?.user.id ?? null;
          if (current) {
            // Someone else is signed in: forget what this tab kept for the
            // previous person (unsent drafts in session storage, recordings
            // on this device), as a sign-out does, before loading afresh.
            cancelled = true;
            forgetSignedOutBrowserData();
            void prepareRecordingsForSignOut(null, { ask: false }).finally(() => {
              rememberRouteRecoveryNotice("account_changed");
              hostPage.assign("/", { replace: true });
            });
            return;
          }
          setAuthSession(current);
        })
        // Unreachable right now: the next refused request asks again.
        .catch(() => undefined)
        .finally(() => {
          checking = false;
        });
    };
    const unsubscribe = subscribeSignInLost((reason) => check(reason ?? "signed_out"));
    const onVisible = () => {
      if (document.visibilityState === "visible") check("visible");
    };
    const onFocus = () => check("visible");
    if (checksPrincipal && typeof window !== "undefined") {
      window.addEventListener("focus", onFocus);
      document.addEventListener("visibilitychange", onVisible);
    }
    return () => {
      cancelled = true;
      unsubscribe();
      if (checksPrincipal && typeof window !== "undefined") {
        window.removeEventListener("focus", onFocus);
        document.removeEventListener("visibilitychange", onVisible);
      }
    };
  }, [
    subscribeSignInLost,
    managedAuthRequired,
    authSession,
    fetchAuthSession,
    invalidatePrincipalWorkspaceState,
    browserAccountsConfigured,
    hostPage,
    principalTransitionIdentity,
    authPrincipalIdRef,
    setAuthSession,
  ]);

  useEffect(() => {
    if (!clientConfig || !authReady) {
      setAccessContext(null);
      setWorkspaces([]);
      managedSelfContextIdentityRef.current = null;
      setManagedSelfContext(null);
      setAccessLoading(false);
      setAccessError(null);
      return;
    }
    let cancelled = false;
    let acceptedPrincipal = principalTransitionIdentity.current;
    const acceptedManagedIdentity =
      managedAuthRequired && authSession
        ? managedSelfContextIdentity({
            credentialGeneration: accessKeyVersion,
            managedUserId: authSession.user.id,
          })
        : null;
    managedSelfContextIdentityRef.current = acceptedManagedIdentity;
    setManagedSelfContext(null);
    setAccessLoading(true);
    // A calm waiting state stays up while a retry runs.
    setAccessError((current) => (current?.recovering ? current : null));
    const controller = new AbortController();
    // These SDK reads do not accept a caller signal. Fence their late results
    // and every new attempt without changing the SDK's general retry policy.
    const readAccess = <T>(request: () => Promise<T>) =>
      readBootstrap({
        context: "workspace_access",
        request,
        signal: controller.signal,
        isCurrent: () =>
          ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal),
        waiting: {
          onWaiting: (error, elapsedMs) => {
            if (
              !cancelled &&
              ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal)
            ) {
              setAccessError(
                bootstrapWaitingPresentation(error, "workspace_access", elapsedMs, deviceOnline()),
              );
            }
          },
        },
      });
    const selfContextPromise = acceptedManagedIdentity
      ? loadCurrentManagedSelfContext({
          identity: acceptedManagedIdentity,
          currentIdentity: () => managedSelfContextIdentityRef.current,
          request: () => readAccess(() => client.listOrganizationMemberships()),
        })
      : Promise.resolve(null);
    const bootWorkspaceChangesBeforeRead = workspaceChanges.mark();
    void Promise.all([
      readAccess(() => client.getAccessContext()),
      readAccess(() => client.listWorkspaces()),
      selfContextPromise,
    ])
      .then(([context, nextWorkspaces, nextManagedSelfContext]) => {
        if (
          cancelled ||
          !ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal)
        ) {
          return;
        }
        // The API answered: any calm "reconnecting" state is over.
        setAccessError((current) => (current?.recovering ? null : current));
        if (acceptedManagedIdentity && nextManagedSelfContext === null) {
          return;
        }
        if (
          nextManagedSelfContext &&
          context.subjectId !== nextManagedSelfContext.identity.subjectId
        ) {
          throw new Error("managed self context did not match the authenticated subject");
        }
        if (
          accessPrincipalIdRef.current !== null &&
          accessPrincipalIdRef.current !== context.subjectId
        ) {
          invalidatePrincipalWorkspaceState();
          acceptedPrincipal = principalTransitionIdentity.current;
          // The newly returned access + membership tuple is already bound to
          // the accepted current cookie identity. Restore that identity after
          // clearing the prior principal's workspace state.
          managedSelfContextIdentityRef.current = acceptedManagedIdentity;
        }
        accessPrincipalIdRef.current = context.subjectId;
        // Unsent answers to agent questions belong to this tab's principal: a
        // different one forgets them before any session route can render.
        claimHumanInputDraftOwner(context.subjectId);
        setAccessContext(context);
        setWorkspaces(workspaceChanges.replay(nextWorkspaces, bootWorkspaceChangesBeforeRead));
        setManagedSelfContext(nextManagedSelfContext);
      })
      .catch((error) => {
        if (
          cancelled ||
          !ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal)
        ) {
          return;
        }
        const presentation = bootstrapErrorPresentation(error, "workspace_access");
        controller.abort();
        setAccessContext(null);
        setWorkspaces([]);
        setAccessError(presentation);
      })
      .finally(() => {
        if (
          !cancelled &&
          ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal)
        ) {
          setAccessLoading(false);
        }
      });
    return () => {
      cancelled = true;
      if (managedSelfContextIdentityRef.current === acceptedManagedIdentity) {
        managedSelfContextIdentityRef.current = null;
      }
      controller.abort();
    };
  }, [
    accessKeyVersion,
    authSession,
    clientConfig,
    authReady,
    client,
    managedAuthRequired,
    invalidatePrincipalWorkspaceState,
    workspaceChanges,
    setAccessContext,
    setWorkspaces,
    managedSelfContextIdentityRef,
    setManagedSelfContext,
    setAccessLoading,
    setAccessError,
    principalTransitionIdentity,
    accessPrincipalIdRef,
  ]);

  // The workspace URL remains authoritative. This browser-local preference is
  // only the landing target for a future visit to `/`, and is namespaced by the
  // current subject so browser-account transitions cannot inherit each other's
  // workspace selection.
  useEffect(() => {
    if (!accessContext) return;
    const workspaceId = /^\/workspaces\/([^/]+)/.exec(pathname)?.[1] ?? null;
    if (!isAuthorizedWorkspaceId(workspaceId, workspaces, accessContext)) return;
    writeLastWorkspaceId(
      workspaceNavigationPreferenceStorageId(accessContext.subjectId),
      workspaceId,
    );
    // Switching back to this organization returns to this workspace.
    const accountId = workspaces.find((workspace) => workspace.id === workspaceId)?.accountId;
    if (accountId) {
      writeLastWorkspaceIdForOrganization(
        organizationWorkspacePreferenceStorageId(accessContext.subjectId),
        accountId,
        workspaceId,
      );
    }
  }, [accessContext, pathname, workspaces]);

  // New-chat policy follows the active workspace. Explicit composer choices
  // remain local until the route moves to another workspace or its durable
  // default changes; unrelated workspace updates do not reset the picker.
  useEffect(() => {
    if (!clientConfig) return;
    const workspaceId = /^\/workspaces\/([^/]+)/.exec(pathname)?.[1] ?? null;
    if (!workspaceId) return;
    const workspace = workspaces.find((candidate) => candidate.id === workspaceId);
    if (!workspace) return;
    const configured = resolveWorkspaceSessionDefaults(workspace.settings);
    const nextModel = configured?.model ?? clientConfig.defaultModel;
    const nextEffort = configured?.reasoningEffort ?? initialReasoningEffort(clientConfig);
    const key = `${workspaceId}\u0000${nextModel}\u0000${nextEffort}`;
    if (appliedWorkspaceSessionDefaultsKey.current === key) return;
    appliedWorkspaceSessionDefaultsKey.current = key;
    setModel(nextModel);
    setReasoningEffort(nextEffort);
    setLatencyMode("standard");
  }, [
    clientConfig,
    pathname,
    workspaces,
    appliedWorkspaceSessionDefaultsKey,
    setModel,
    setReasoningEffort,
    setLatencyMode,
  ]);
}
