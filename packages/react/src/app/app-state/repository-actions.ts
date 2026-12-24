import { userErrorText } from "../../ui/api-error";
import { unlinkGitHubInstallationWithReconciliation } from "../lib/github-installation-unlink";
import { toast } from "../lib/toast";
import {
  beginWorkspaceOperation,
  ownsWorkspaceOperation,
  runCurrentWorkspaceOperation,
  settleWorkspaceOperation,
} from "../lib/workspace-transition";
import type { GitHubRepository } from "../types";
import type { AppAuth } from "./auth";
import type { AppStateFields } from "./fields";
import { type GitHubAccount, submitGitHubManifest } from "./github-account";
import type { WorkspaceReset } from "./workspace-reset";

/** Installing and removing the GitHub app, and choosing repositories. */
export function useRepositoryActions({
  fields,
  auth,
  reset,
  githubAccount,
  embedded,
}: {
  fields: AppStateFields;
  auth: AppAuth;
  reset: WorkspaceReset;
  githubAccount: GitHubAccount;
  embedded: boolean;
}) {
  const {
    setManualRepos,
    setManualReposOpen,
    nextRepoId,
    setNextRepoId,
    selectedRepoIds,
    setSelectedRepoIds,
    selectedRepoRefs,
    setSelectedRepoRefs,
    githubRepos,
    setGithubRepos,
    githubStatus,
    setGithubStatus,
    personalGitHubRepositories,
    setSelectedPersonalGitHubRepoIds,
    githubOrg,
    workspaceTransitionIdentity,
    githubManifestOperationSequence,
    activeGitHubManifestOperation,
    githubDisconnectOperationSequence,
    activeGitHubDisconnectOperation,
    setGithubAppBusy,
  } = fields;
  const { client } = auth;
  const { captureWorkspaceInvocation } = reset;
  const { refreshGitHub } = githubAccount;

  async function startGitHubAppManifestFlow(workspaceId: string) {
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return;
    const started = beginWorkspaceOperation(
      githubManifestOperationSequence.current,
      acceptedTransition,
    );
    githubManifestOperationSequence.current = started.sequence;
    const operation = started.operation;
    activeGitHubManifestOperation.current = operation;
    setGithubAppBusy(true);
    try {
      const result = await runCurrentWorkspaceOperation({
        activeOperation: () => activeGitHubManifestOperation.current,
        currentTransition: () => workspaceTransitionIdentity.current,
        operation,
        workspaceId,
        request: async () =>
          await client.createGitHubAppManifest(workspaceId, {
            ...(githubOrg.trim() ? { organization: githubOrg.trim() } : {}),
            public: false,
            includeCiPermissions: true,
          }),
      });
      if (
        result.status === "stale" ||
        !ownsWorkspaceOperation(
          activeGitHubManifestOperation.current,
          workspaceTransitionIdentity.current,
          operation,
          workspaceId,
        )
      ) {
        return;
      }
      submitGitHubManifest(result.value.actionUrl, result.value.manifest, embedded);
    } catch (error) {
      if (
        ownsWorkspaceOperation(
          activeGitHubManifestOperation.current,
          workspaceTransitionIdentity.current,
          operation,
          workspaceId,
        )
      ) {
        toast.error("GitHub App setup failed", {
          description: userErrorText(error),
        });
      }
    } finally {
      const settlement = settleWorkspaceOperation(activeGitHubManifestOperation.current, operation);
      activeGitHubManifestOperation.current = settlement.active;
      if (settlement.settledCurrent) {
        setGithubAppBusy(false);
      }
    }
  }

  async function disconnectGitHubInstallation(
    workspaceId: string,
    installationId: number,
  ): Promise<boolean> {
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return false;
    const started = beginWorkspaceOperation(
      githubDisconnectOperationSequence.current,
      acceptedTransition,
    );
    githubDisconnectOperationSequence.current = started.sequence;
    const operation = started.operation;
    activeGitHubDisconnectOperation.current = operation;
    const previousStatus = githubStatus;
    const previousRepositories = githubRepos;
    const previousSelectedIds = selectedRepoIds;
    const previousSelectedRefs = selectedRepoRefs;
    const removedRepositoryIds = new Set(
      githubRepos
        .filter((repository) => repository.installationId === installationId)
        .map((repository) => repository.id),
    );
    setGithubRepos((current) =>
      current.filter((repository) => repository.installationId !== installationId),
    );
    setGithubStatus((current) =>
      current
        ? {
            ...current,
            installations: current.installations.filter(
              (installation) => installation.installationId !== installationId,
            ),
          }
        : current,
    );
    setSelectedRepoIds(
      (current) =>
        new Set([...current].filter((repositoryId) => !removedRepositoryIds.has(repositoryId))),
    );
    setSelectedRepoRefs((current) =>
      Object.fromEntries(
        Object.entries(current).filter(
          ([repositoryId]) => !removedRepositoryIds.has(Number(repositoryId)),
        ),
      ),
    );
    try {
      const unlink = await runCurrentWorkspaceOperation({
        activeOperation: () => activeGitHubDisconnectOperation.current,
        currentTransition: () => workspaceTransitionIdentity.current,
        operation,
        workspaceId,
        request: async () =>
          await unlinkGitHubInstallationWithReconciliation({
            installationId,
            unlink: async () => await client.unlinkGitHubInstallation(workspaceId, installationId),
            readStatus: async () => await client.getGitHubApp(workspaceId),
          }),
      });
      if (
        unlink.status === "stale" ||
        !ownsWorkspaceOperation(
          activeGitHubDisconnectOperation.current,
          workspaceTransitionIdentity.current,
          operation,
          workspaceId,
        )
      ) {
        return false;
      }
      await refreshGitHub(workspaceId, undefined, { sync: true, userInitiated: true });
      if (
        !ownsWorkspaceOperation(
          activeGitHubDisconnectOperation.current,
          workspaceTransitionIdentity.current,
          operation,
          workspaceId,
        )
      ) {
        return false;
      }
      toast.success("GitHub installation unlinked from this workspace");
      return true;
    } catch (error) {
      if (
        ownsWorkspaceOperation(
          activeGitHubDisconnectOperation.current,
          workspaceTransitionIdentity.current,
          operation,
          workspaceId,
        )
      ) {
        setGithubStatus(previousStatus);
        setGithubRepos(previousRepositories);
        setSelectedRepoIds(previousSelectedIds);
        setSelectedRepoRefs(previousSelectedRefs);
        toast.error("Failed to unlink GitHub installation", {
          description: userErrorText(error),
        });
      }
      return false;
    } finally {
      const settlement = settleWorkspaceOperation(
        activeGitHubDisconnectOperation.current,
        operation,
      );
      activeGitHubDisconnectOperation.current = settlement.active;
    }
  }

  function toggleGitHubRepository(repo: GitHubRepository) {
    setSelectedRepoIds((current) => {
      const next = new Set(current);
      if (next.has(repo.id)) {
        next.delete(repo.id);
      } else {
        next.add(repo.id);
      }
      return next;
    });
    if (!selectedRepoIds.has(repo.id)) {
      const personal = personalGitHubRepositories.find(
        (candidate) => candidate.fullName.toLowerCase() === repo.fullName.toLowerCase(),
      );
      if (personal) {
        setSelectedPersonalGitHubRepoIds((current) => {
          const next = new Set(current);
          next.delete(personal.repositoryId);
          return next;
        });
      }
    }
    setSelectedRepoRefs((current) => ({
      ...current,
      [repo.id]: current[repo.id] ?? repo.defaultBranch,
    }));
  }

  function addManualRepository() {
    setManualRepos((current) => [
      ...current,
      { id: nextRepoId, url: "", ref: "main", attached: false },
    ]);
    setNextRepoId((value) => value + 1);
    setManualReposOpen(true);
  }

  return {
    startGitHubAppManifestFlow,
    disconnectGitHubInstallation,
    toggleGitHubRepository,
    addManualRepository,
  };
}

export type RepositoryActions = ReturnType<typeof useRepositoryActions>;
