import { personalGitHubAllRepositoriesEffectiveAccess } from "@opengeni/contracts/personal-github";
import type {
  McpConnectionAccountSelection,
  PersonalGitHubRepositoryAccess,
  PersonalGitHubRepositorySelectionInput,
} from "@opengeni/sdk";
import { OpenGeniApiError } from "@opengeni/sdk/browser";
import { useCallback, useInsertionEffect } from "react";
import { isTransientServiceFailure } from "../../lib/transient-retry";
import { userErrorText } from "../../ui/api-error";
import { type GitHubRefreshOptions, useLatestCallback } from "../app-context";
import { markIntegrationConnectRedirect } from "../lib/integration-connect-redirect";
import type { PageHost } from "../lib/navigation";
import {
  hasWorkspacePermission,
  isWorkspacePermissionDenied,
  lacksWorkspacePermission,
} from "../lib/permissions";
import { reusablePersonalGitHubAuthority } from "../lib/personal-github-authority";
import { isAbortError } from "../lib/session-tools";
import { toast } from "../lib/toast";
import { ownsWorkspaceTransition } from "../lib/workspace-transition";
import type {
  PersonalGitHubConnectionStatusResponse,
  PersonalGitHubRepositoryCatalogItem,
  PersonalGitHubRepositorySelectionState,
} from "../types";
import type { AppAuth } from "./auth";
import type { AppStateFields } from "./fields";
import {
  GITHUB_STATUS_TOAST_ID,
  PERSONAL_GITHUB_STATUS_TOAST_ID,
  announcePersonalGitHubReconnect,
  clearPersonalGitHubReconnectToast,
  personalGitHubNeedsReconnect,
} from "./personal-github-toast";

/** The GitHub app's repositories and the person's own GitHub account. */
export function useGitHubAccount({ fields, auth }: { fields: AppStateFields; auth: AppAuth }) {
  const {
    accessContextRef,
    setSelectedRepoIds,
    githubRepos,
    setGithubRepos,
    setGithubStatus,
    setGithubStatusFailed,
    setGithubCatalogReady,
    personalGitHubStatus,
    setPersonalGitHubStatus,
    setPersonalGitHubRepositories,
    personalGitHubSelection,
    setPersonalGitHubSelection,
    setPersonalGitHubCatalogReady,
    setPersonalGitHubBusy,
    selectedPersonalGitHubRepoIds,
    setSelectedPersonalGitHubRepoIds,
    setSelectedPersonalGitHubRepoRefs,
    setPersonalGitHubAuthorityCache,
    workspaceTransitionIdentity,
    githubRefreshId,
    personalGitHubRefreshId,
    githubQuietRetry,
    personalGitHubQuietRetry,
    refreshGitHubRef,
    refreshPersonalGitHubRef,
    personalGitHubReconnectToast,
    setRepoBusy,
  } = fields;
  const { hostPage, client } = auth;

  // The toast reconnects the exact connection it was shown for.
  const reconnectPersonalGitHubFromToast = useLatestCallback(
    (workspaceId: string, connectionId: string) =>
      void beginPersonalGitHubOAuth(workspaceId, true, connectionId),
  );
  const refreshGitHub = useCallback(
    async (workspaceId: string, signal?: AbortSignal, options?: GitHubRefreshOptions) => {
      const acceptedTransition = workspaceTransitionIdentity.current;
      if (!ownsWorkspaceTransition(acceptedTransition, acceptedTransition, workspaceId)) {
        return;
      }
      const ownsRefresh = () =>
        ownsWorkspaceTransition(
          workspaceTransitionIdentity.current,
          acceptedTransition,
          workspaceId,
        );
      const refreshId = githubRefreshId.current + 1;
      githubRefreshId.current = refreshId;
      // This read replaces any quiet retry still waiting.
      githubQuietRetry.current.cancel();
      // A member whose loaded grant lacks GitHub has no GitHub state to read.
      if (lacksWorkspacePermission(accessContextRef.current, workspaceId, "github:use")) {
        githubQuietRetry.current.reset();
        setGithubStatus(null);
        setGithubStatusFailed(false);
        setGithubRepos([]);
        setGithubCatalogReady(true);
        setRepoBusy(false);
        return;
      }
      setRepoBusy(true);
      try {
        const status = await client.getGitHubApp(workspaceId);
        if (signal?.aborted || githubRefreshId.current !== refreshId || !ownsRefresh()) {
          return;
        }
        setGithubStatus(status);
        setGithubStatusFailed(false);
        if (status.status === "bound") {
          // Explicit refreshes re-sync from GitHub (POST /github/repositories/sync)
          // so installations changed after connect show up; passive loads may
          // get the API's briefly cached GitHub list.
          const { repositories } = options?.sync
            ? await client.syncGitHubRepositories(workspaceId)
            : await client.listGitHubRepositories(workspaceId);
          if (signal?.aborted || githubRefreshId.current !== refreshId || !ownsRefresh()) {
            return;
          }
          setGithubRepos(repositories);
          setGithubCatalogReady(true);
        } else {
          setGithubRepos([]);
          setGithubCatalogReady(true);
        }
        githubQuietRetry.current.reset();
      } catch (error) {
        if (
          isAbortError(error) ||
          signal?.aborted ||
          githubRefreshId.current !== refreshId ||
          !ownsRefresh()
        ) {
          return;
        }
        // A failed status/catalog request is unavailable/unknown, not proof
        // that the last-known installation or repository identities vanished.
        // Keep the last successful snapshot and leave readiness unchanged: a
        // first-load failure must not look like an empty catalog, or draft
        // hydration would drop GitHub-identity repos and autosave that loss.
        setGithubStatusFailed(true);
        // Opengeni briefly unreachable (a deploy, a network drop): read again
        // by itself, with a growing pause, until it answers.
        if (isTransientServiceFailure(error)) {
          githubQuietRetry.current.schedule(() => {
            if (!ownsRefresh() || githubRefreshId.current !== refreshId) return;
            void refreshGitHubRef.current(workspaceId);
          }, workspaceId);
        }
        // Load and focus refreshes run in the background: a failure there is
        // shown where GitHub is used (the repository picker, the GitHub card and
        // the GitHub integration), not as a toast for something the person
        // didn't do. Someone without GitHub access has nothing to fix.
        if (!options?.userInitiated || isWorkspacePermissionDenied(error)) return;
        // One toast for the GitHub status, replaced rather than stacked when
        // refreshes fail again.
        toast.error("GitHub status unavailable", {
          id: GITHUB_STATUS_TOAST_ID,
          description: userErrorText(error),
        });
      } finally {
        if (githubRefreshId.current === refreshId && ownsRefresh()) {
          setRepoBusy(false);
        }
      }
    },
    [
      client,
      workspaceTransitionIdentity,
      githubRefreshId,
      githubQuietRetry,
      accessContextRef,
      setGithubStatus,
      setGithubStatusFailed,
      setGithubRepos,
      setGithubCatalogReady,
      setRepoBusy,
      refreshGitHubRef,
    ],
  );

  useInsertionEffect(() => {
    refreshGitHubRef.current = refreshGitHub;
  }, [refreshGitHub, refreshGitHubRef]);

  const refreshPersonalGitHub = useCallback(
    async (
      workspaceId: string,
      signal?: AbortSignal,
      options?: Pick<GitHubRefreshOptions, "userInitiated">,
    ): Promise<void> => {
      const acceptedTransition = workspaceTransitionIdentity.current;
      if (!ownsWorkspaceTransition(acceptedTransition, acceptedTransition, workspaceId)) return;
      const refreshId = personalGitHubRefreshId.current + 1;
      personalGitHubRefreshId.current = refreshId;
      personalGitHubQuietRetry.current.cancel();
      const ownsRefresh = () =>
        ownsWorkspaceTransition(
          workspaceTransitionIdentity.current,
          acceptedTransition,
          workspaceId,
        ) && personalGitHubRefreshId.current === refreshId;
      if (!hasWorkspacePermission(accessContextRef.current, workspaceId, "connections:read")) {
        setPersonalGitHubStatus(null);
        setPersonalGitHubRepositories([]);
        setPersonalGitHubSelection(null);
        setPersonalGitHubAuthorityCache(null);
        setSelectedPersonalGitHubRepoIds(new Set());
        setSelectedPersonalGitHubRepoRefs({});
        setPersonalGitHubCatalogReady(true);
        setPersonalGitHubBusy(false);
        personalGitHubQuietRetry.current.reset();
        clearPersonalGitHubReconnectToast(personalGitHubReconnectToast.current);
        return;
      }
      setPersonalGitHubBusy(true);
      const clearPersonalCatalog = () => {
        setPersonalGitHubRepositories([]);
        setPersonalGitHubSelection(null);
        setSelectedPersonalGitHubRepoIds(new Set());
        setSelectedPersonalGitHubRepoRefs({});
        setPersonalGitHubCatalogReady(true);
        personalGitHubQuietRetry.current.reset();
      };
      const showReconnectState = (status: PersonalGitHubConnectionStatusResponse): boolean => {
        const connection = status.connection;
        if (!status.enabled || !personalGitHubNeedsReconnect(connection)) {
          // Reconnected, disconnected or turned off: nothing left to act on.
          clearPersonalGitHubReconnectToast(personalGitHubReconnectToast.current);
          return false;
        }
        announcePersonalGitHubReconnect(personalGitHubReconnectToast.current, connection, () =>
          reconnectPersonalGitHubFromToast(workspaceId, connection.id),
        );
        return true;
      };
      try {
        const status = await client.personalGitHubStatus(workspaceId);
        if (signal?.aborted || !ownsRefresh()) return;
        const connection = status.connection;
        setPersonalGitHubStatus(status);
        setPersonalGitHubAuthorityCache((current) =>
          connection &&
          reusablePersonalGitHubAuthority(current, {
            connectionId: connection.id,
            connectionVersion: connection.version,
          })
            ? current
            : null,
        );
        showReconnectState(status);
        if (!status.enabled || connection?.status !== "active") {
          clearPersonalCatalog();
          return;
        }
        const repositories: PersonalGitHubRepositoryCatalogItem[] = [];
        let cursor: number | undefined;
        let selection: PersonalGitHubRepositorySelectionState | null = null;
        do {
          const page = await client.listPersonalGitHubRepositories(workspaceId, connection.id, {
            ...(cursor ? { cursor } : {}),
            limit: 100,
          });
          repositories.push(...page.repositories.map(usablePersonalGitHubRepository));
          selection = page.selection;
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined && repositories.length < 1_000);
        if (signal?.aborted || !ownsRefresh()) return;
        setPersonalGitHubRepositories((current) => {
          // In All my repositories, repositories found by search past the
          // listed pages stay available.
          const allRepositoriesAccess =
            status.allRepositoriesAvailable === false ? null : selection?.allRepositoriesAccess;
          if (!allRepositoriesAccess) return repositories;
          const listed = new Set(repositories.map((repository) => repository.repositoryId));
          // Their access follows the mode as it is now, not as it was found.
          const found = current.flatMap((repository) => {
            if (listed.has(repository.repositoryId)) return [];
            const access = personalGitHubAllRepositoriesEffectiveAccess(
              allRepositoriesAccess,
              repository,
            );
            return access
              ? [{ ...repository, selectedAccess: access, effectiveAccess: access }]
              : [];
          });
          return [...repositories, ...found];
        });
        setPersonalGitHubSelection(selection);
        setPersonalGitHubAuthorityCache((current) =>
          selection &&
          reusablePersonalGitHubAuthority(current, {
            connectionId: connection.id,
            connectionVersion: connection.version,
          })
            ? current
            : null,
        );
        setSelectedPersonalGitHubRepoIds(
          (current) =>
            new Set(
              [...current].filter((id) =>
                repositories.some((repo) => repo.repositoryId === id && repo.selectedAccess),
              ),
            ),
        );
        setPersonalGitHubCatalogReady(true);
        // Only a whole read counts: a status that answers while the repository
        // listing keeps failing (a GitHub rate limit) must keep backing off.
        personalGitHubQuietRetry.current.reset();
      } catch (error) {
        if (signal?.aborted || !ownsRefresh() || isAbortError(error)) return;
        setPersonalGitHubCatalogReady(true);
        if (isTransientServiceFailure(error)) {
          // Opengeni is briefly unreachable: read again by itself, quietly,
          // unless the person asked for this refresh.
          personalGitHubQuietRetry.current.schedule(() => {
            if (!ownsRefresh()) return;
            void refreshPersonalGitHubRef.current(workspaceId);
          }, workspaceId);
          if (!options?.userInitiated) return;
        } else {
          // GitHub may have just refused the stored grant, which turns the
          // connection into needs-reconnect. Read it again so the page shows
          // Reconnect in place (never "Connected · 0 repos") with one lasting
          // toast, instead of a passing error.
          const current = await client.personalGitHubStatus(workspaceId).catch(() => null);
          if (signal?.aborted || !ownsRefresh()) return;
          if (current) {
            setPersonalGitHubStatus(current);
            if (showReconnectState(current)) {
              clearPersonalCatalog();
              return;
            }
          }
          // Nothing for the person to do: a background read stays quiet, and
          // the next read tries again.
          if (!options?.userInitiated) return;
        }
        toast.error("Your GitHub account is unavailable", {
          id: PERSONAL_GITHUB_STATUS_TOAST_ID,
          description: userErrorText(error),
        });
      } finally {
        if (ownsRefresh()) setPersonalGitHubBusy(false);
      }
    },
    [
      client,
      reconnectPersonalGitHubFromToast,
      workspaceTransitionIdentity,
      personalGitHubRefreshId,
      personalGitHubQuietRetry,
      accessContextRef,
      setPersonalGitHubStatus,
      setPersonalGitHubRepositories,
      setPersonalGitHubSelection,
      setPersonalGitHubAuthorityCache,
      setSelectedPersonalGitHubRepoIds,
      setSelectedPersonalGitHubRepoRefs,
      setPersonalGitHubCatalogReady,
      setPersonalGitHubBusy,
      personalGitHubReconnectToast,
      refreshPersonalGitHubRef,
    ],
  );

  useInsertionEffect(() => {
    refreshPersonalGitHubRef.current = refreshPersonalGitHub;
  }, [refreshPersonalGitHub, refreshPersonalGitHubRef]);

  async function beginPersonalGitHubOAuth(
    workspaceId: string,
    reconnect: boolean,
    connectionId?: string,
    page: PageHost = hostPage,
  ): Promise<void> {
    const reconnectAccountId = connectionId ?? personalGitHubStatus?.connection?.id;
    try {
      const attempt = await client.beginConnect(workspaceId, {
        providerId: "github-personal",
        ownership: "personal",
        returnUrl: page.href(),
        idempotencyKey: crypto.randomUUID(),
        ...(reconnect && reconnectAccountId ? { reconnectAccountId } : {}),
      });
      if (attempt.nextAction.type !== "authorize")
        throw new Error("GitHub did not return an authorization link");
      // The exact-return Connect redirect carries no outcome parameters.
      await markIntegrationConnectRedirect("github", "oauth", { returnsWithOutcome: false });
      page.assign(attempt.nextAction.url);
    } catch (error) {
      toast.error("Couldn't open GitHub sign-in", {
        description: userErrorText(error),
      });
    }
  }

  async function disconnectPersonalGitHub(workspaceId: string): Promise<boolean> {
    const connection = personalGitHubStatus?.connection;
    if (!connection) return true;
    setPersonalGitHubBusy(true);
    try {
      const disconnect = (target: { id: string; version: number }) =>
        client.disconnectPersonalGitHub(workspaceId, target.id, {
          expectedVersion: target.version,
          idempotencyKey: crypto.randomUUID(),
        });
      try {
        await disconnect(connection);
      } catch (error) {
        if (!(error instanceof OpenGeniApiError && error.status === 409)) throw error;
        // The connection moved on while the page held it (a reconnect or a
        // token refresh finished meanwhile). Removing your own GitHub is still
        // what was asked: read the current connection and remove that one.
        const current = (await client.personalGitHubStatus(workspaceId)).connection;
        if (current && current.status !== "revoked") await disconnect(current);
      }
      await refreshPersonalGitHub(workspaceId, undefined, { userInitiated: true });
      toast.success("Your GitHub account was disconnected");
      return true;
    } catch (error) {
      toast.error("Couldn't disconnect your GitHub account", {
        description: userErrorText(error),
      });
      return false;
    } finally {
      setPersonalGitHubBusy(false);
    }
  }

  /** Find more of the person's repositories on GitHub and add them to the catalog. */
  async function searchPersonalGitHubRepositories(
    workspaceId: string,
    query: string,
  ): Promise<void> {
    const connection = personalGitHubStatus?.connection;
    const trimmed = query.trim();
    if (!connection || connection.status !== "active" || trimmed.length < 2) return;
    const page = await client.listPersonalGitHubRepositories(workspaceId, connection.id, {
      query: trimmed,
      limit: 50,
    });
    if (page.repositories.length === 0) return;
    setPersonalGitHubRepositories((current) => {
      const known = new Set(current.map((repository) => repository.repositoryId));
      const added = page.repositories
        .filter((repository) => !known.has(repository.repositoryId))
        .map(usablePersonalGitHubRepository);
      return added.length > 0 ? [...current, ...added] : current;
    });
  }

  async function savePersonalGitHubRepositories(
    workspaceId: string,
    repositories: PersonalGitHubRepositorySelectionInput[],
    allRepositoriesAccess?: PersonalGitHubRepositoryAccess | null,
  ): Promise<boolean> {
    const connection = personalGitHubStatus?.connection;
    const selection = personalGitHubSelection;
    if (!connection || !selection) return false;
    setPersonalGitHubBusy(true);
    try {
      await client.replacePersonalGitHubRepositorySelections(workspaceId, connection.id, {
        expectedConnectionAuthorityGeneration: selection.connectionAuthorityGeneration,
        expectedSelectionGeneration: selection.selectionGeneration,
        idempotencyKey: crypto.randomUUID(),
        repositories,
        ...(allRepositoriesAccess !== undefined ? { allRepositoriesAccess } : {}),
      });
      await refreshPersonalGitHub(workspaceId, undefined, { userInitiated: true });
      toast.success("GitHub repository access updated");
      return true;
    } catch (error) {
      toast.error("Couldn't update GitHub repository access", {
        description: userErrorText(error),
      });
      return false;
    } finally {
      setPersonalGitHubBusy(false);
    }
  }

  async function ensurePersonalGitHubAuthority(
    _workspaceId: string,
  ): Promise<McpConnectionAccountSelection | null> {
    const connection = personalGitHubStatus?.connection;
    if (!connection?.authorityId || connection.status !== "active") {
      toast.error("Connect your GitHub account before selecting its repositories");
      return null;
    }
    const authority = { serverId: "github:personal", connectionId: connection.id };
    setPersonalGitHubAuthorityCache({ authority, connectionVersion: connection.version });
    return authority;
  }

  async function togglePersonalGitHubRepository(
    workspaceId: string,
    repository: PersonalGitHubRepositoryCatalogItem,
  ): Promise<void> {
    if (selectedPersonalGitHubRepoIds.has(repository.repositoryId)) {
      setSelectedPersonalGitHubRepoIds((current) => {
        const next = new Set(current);
        next.delete(repository.repositoryId);
        return next;
      });
      return;
    }
    if (!repository.selectedAccess) return;
    if (!(await ensurePersonalGitHubAuthority(workspaceId))) return;
    setSelectedRepoIds(
      (current) =>
        new Set(
          [...current].filter(
            (id) =>
              githubRepos.find((candidate) => candidate.id === id)?.fullName.toLowerCase() !==
              repository.fullName.toLowerCase(),
          ),
        ),
    );
    setSelectedPersonalGitHubRepoIds((current) => new Set(current).add(repository.repositoryId));
    setSelectedPersonalGitHubRepoRefs((current) => ({
      ...current,
      [repository.repositoryId]: current[repository.repositoryId] ?? repository.defaultBranch,
    }));
  }

  return {
    refreshGitHub,
    refreshPersonalGitHub,
    beginPersonalGitHubOAuth,
    disconnectPersonalGitHub,
    searchPersonalGitHubRepositories,
    savePersonalGitHubRepositories,
    ensurePersonalGitHubAuthority,
    togglePersonalGitHubRepository,
  };
}

export type GitHubAccount = ReturnType<typeof useGitHubAccount>;

/** Posts the GitHub App manifest; an embedded app opens it beside the host page. */
export function submitGitHubManifest(
  actionUrl: string,
  manifest: Record<string, unknown>,
  newTab: boolean,
): void {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = actionUrl;
  if (newTab) form.target = "_blank";
  form.style.display = "none";
  form.acceptCharset = "utf-8";

  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "manifest";
  input.value = JSON.stringify(manifest);

  form.append(input);
  document.body.append(form);
  form.submit();
  // A same-tab post leaves the page anyway; a new-tab post must not leave the
  // manifest behind in the host page.
  if (newTab) form.remove();
}

/**
 * The console's catalog keeps the access Opengeni may use now in
 * `selectedAccess`, which is what the pickers read. The saved choice is the
 * selection state's `repositories`.
 */
function usablePersonalGitHubRepository(
  repository: PersonalGitHubRepositoryCatalogItem,
): PersonalGitHubRepositoryCatalogItem {
  if (repository.effectiveAccess === undefined) return repository;
  return repository.effectiveAccess === repository.selectedAccess
    ? repository
    : { ...repository, selectedAccess: repository.effectiveAccess };
}
