import type { ReactNode } from "react";
import { useAppContext } from "../../app-context";
import {
  RepositoryContextMenuBody,
  type RepositoryContextPickerProps,
} from "../../components/repository-picker";
import { REPOSITORY_OPEN_REFRESH_COOLDOWN_MS } from "../../lib/github-access-return";
import { attachManualRepository } from "../../lib/manual-repositories";
import type { RepoDraft } from "../../lib/session-tools";
import type { useRepositoryCatalogRefresh } from "../../lib/use-follow-up-repositories";

/** When the new-chat repository menu last re-read each workspace's repositories. */
const repositoryMenuOpenReads = new Map<string, number>();

function workspaceRepositoryPickerProps(
  context: ReturnType<typeof useAppContext>,
  workspaceId: string,
  disabled: boolean,
  onConnectWorkspaceApp: () => void,
): RepositoryContextPickerProps {
  const githubSettingsUrl = `/workspaces/${encodeURIComponent(workspaceId)}/plugins?open=integration:github`;
  return {
    setupMode:
      context.githubStatus?.setupMode ??
      (context.clientConfig.productAccessMode === "managed" ? "platform" : "operator"),
    configured: context.githubStatus?.configured === true,
    status: context.githubStatus?.status ?? ("disabled" as const),
    installUrl: context.githubStatus?.installUrl ?? null,
    linkUrl: context.githubStatus?.linkUrl ?? null,
    installations: context.githubStatus?.installations ?? [],
    repositories: context.githubRepos,
    personalGitHubStatus: context.personalGitHubStatus,
    personalGitHubRepositories: context.personalGitHubRepositories,
    selectedPersonalGitHubRepoIds: context.selectedPersonalGitHubRepoIds,
    selectedPersonalGitHubRepoRefs: context.selectedPersonalGitHubRepoRefs,
    personalGitHubBusy: context.personalGitHubBusy,
    personalGitHubManageUrl: `${githubSettingsUrl}&github=personal`,
    githubSettingsUrl,
    groups: context.repositoryGroups,
    selectedRepoIds: context.selectedRepoIds,
    selectedRepoRefs: context.selectedRepoRefs,
    manualRepos: context.manualRepos,
    manualOpen: context.manualReposOpen,
    org: context.githubOrg,
    pending: context.busy || disabled,
    repoBusy: context.repoBusy,
    githubLoadFailed: context.githubStatusFailed && !context.githubCatalogReady,
    githubUpdateFailed: context.githubStatusFailed && context.githubCatalogReady,
    githubAppBusy: context.githubAppBusy,
    onRefresh: async () => {
      await Promise.all([
        context.refreshGitHub(workspaceId, undefined, { sync: true, userInitiated: true }),
        context.refreshPersonalGitHub(workspaceId, undefined, { userInitiated: true }),
      ]);
    },
    // Opening the menu re-reads the workspace's App repositories, which the
    // server keeps in line with GitHub (a repository just added there shows up).
    onOpenRefresh: async () => {
      if (context.repoBusy || context.githubStatus?.status !== "bound") return;
      const now = Date.now();
      if (
        now - (repositoryMenuOpenReads.get(workspaceId) ?? 0) <
        REPOSITORY_OPEN_REFRESH_COOLDOWN_MS
      )
        return;
      repositoryMenuOpenReads.set(workspaceId, now);
      await context.refreshGitHub(workspaceId);
    },
    onConnectPersonalGitHub: () => void context.connectPersonalGitHub(workspaceId),
    onTogglePersonalGitHubRepo: (repository) =>
      void context.togglePersonalGitHubRepository(workspaceId, repository),
    // Only All my repositories can use a repository found past the listed ones.
    ...(context.personalGitHubSelection?.allRepositoriesAccess &&
    context.personalGitHubStatus?.allRepositoriesAvailable !== false
      ? {
          onSearchPersonalGitHubRepositories: (query: string) =>
            context.searchPersonalGitHubRepositories(workspaceId, query),
        }
      : {}),
    onPersonalGitHubRefChange: (repositoryId: string, ref: string) =>
      context.setSelectedPersonalGitHubRepoRefs((current) => ({
        ...current,
        [repositoryId]: ref,
      })),
    onToggleRepo: context.toggleGitHubRepository,
    onRefChange: (repoId: number, ref: string) =>
      context.setSelectedRepoRefs((current) => ({ ...current, [repoId]: ref })),
    onLoadGitHubBranches: async (repository) => {
      const acceptedTransition = context.captureWorkspaceInvocation(workspaceId);
      if (!acceptedTransition) throw new Error("The workspace changed; refresh and try again.");
      const { listGitHubRepositoryBranches } = await import("@opengeni/sdk/github-repositories");
      const response = await listGitHubRepositoryBranches(
        context.client,
        workspaceId,
        repository.installationId,
        repository.id,
        { limit: 100 },
      );
      if (!context.ownsWorkspaceInvocation(workspaceId, acceptedTransition)) {
        throw new Error("The workspace changed; refresh and try again.");
      }
      return response.branches;
    },
    onLoadPersonalGitHubBranches: async (repository) => {
      const acceptedTransition = context.captureWorkspaceInvocation(workspaceId);
      if (!acceptedTransition) throw new Error("The workspace changed; refresh and try again.");
      const connectionId = context.personalGitHubStatus?.connection?.id;
      if (!connectionId) throw new Error("Connect your GitHub identity to load branches.");
      const { listPersonalGitHubRepositoryBranches } =
        await import("@opengeni/sdk/github-repositories");
      const response = await listPersonalGitHubRepositoryBranches(
        context.client,
        workspaceId,
        connectionId,
        repository.repositoryId,
        { limit: 100 },
      );
      if (!context.ownsWorkspaceInvocation(workspaceId, acceptedTransition)) {
        throw new Error("The workspace changed; refresh and try again.");
      }
      return response.branches;
    },
    onManualOpenChange: context.setManualReposOpen,
    onManualAdd: context.addManualRepository,
    onManualUpdate: (id: number, patch: Partial<RepoDraft>) =>
      context.setManualRepos((current) =>
        current.map((repo) => (repo.id === id ? { ...repo, ...patch } : repo)),
      ),
    onManualRemove: (id: number) =>
      context.setManualRepos((current) => current.filter((repo) => repo.id !== id)),
    onManualAttach: async (repository) => {
      const acceptedTransition = context.captureWorkspaceInvocation(workspaceId);
      if (!acceptedTransition) throw new Error("The workspace changed; try again.");
      const assertCurrent = () => {
        if (!context.ownsWorkspaceInvocation(workspaceId, acceptedTransition)) {
          throw new Error("The workspace changed; try again.");
        }
      };
      assertCurrent();
      return await attachManualRepository({
        repository,
        workspaceRepositories: context.githubRepos,
        personalRepositories: context.personalGitHubRepositories,
        selectWorkspaceRepository: (matched, ref) => {
          assertCurrent();
          context.setSelectedRepoIds((current) => {
            const next = new Set(current);
            next.add(matched.id);
            return next;
          });
          context.setSelectedRepoRefs((current) => ({
            ...current,
            [matched.id]: ref,
          }));
          context.setSelectedPersonalGitHubRepoIds(
            (current) =>
              new Set(
                [...current].filter(
                  (id) =>
                    context.personalGitHubRepositories
                      .find((candidate) => candidate.repositoryId === id)
                      ?.fullName.toLowerCase() !== matched.fullName.toLowerCase(),
                ),
              ),
          );
        },
        selectPersonalRepository: async (matched, ref) => {
          if (!(await context.ensurePersonalGitHubAuthority(workspaceId))) {
            throw new Error("Your GitHub identity could not be authorized for this workspace.");
          }
          assertCurrent();
          context.setSelectedRepoIds(
            (current) =>
              new Set(
                [...current].filter(
                  (id) =>
                    context.githubRepos
                      .find((candidate) => candidate.id === id)
                      ?.fullName.toLowerCase() !== matched.fullName.toLowerCase(),
                ),
              ),
          );
          context.setSelectedPersonalGitHubRepoIds((current) =>
            new Set(current).add(matched.repositoryId),
          );
          context.setSelectedPersonalGitHubRepoRefs((current) => ({
            ...current,
            [matched.repositoryId]: ref,
          }));
        },
        verifyPublicGitHubRepository: async (request) => {
          const { verifyPublicGitHubRepositoryRef } =
            await import("@opengeni/sdk/github-repositories");
          const verified = await verifyPublicGitHubRepositoryRef(
            context.client,
            workspaceId,
            request,
          );
          assertCurrent();
          return verified;
        },
        attach: (attached) => {
          assertCurrent();
          context.setManualRepos((current) =>
            current.map((candidate) => (candidate.id === attached.id ? attached : candidate)),
          );
        },
        remove: (id) => {
          assertCurrent();
          context.setManualRepos((current) => current.filter((candidate) => candidate.id !== id));
        },
      });
    },
    validationError: context.repositoryValidationError,
    onOrgChange: context.setGithubOrg,
    onStartGitHubApp: () => void context.startGitHubAppManifestFlow(workspaceId),
    onConnectWorkspaceApp,
  };
}

export function WorkspaceRepositoryMenuBody({
  workspaceId,
  disabled,
  leading,
  catalogRefresh,
  onConnectWorkspaceApp,
}: {
  workspaceId: string;
  disabled: boolean;
  leading?: ReactNode | undefined;
  catalogRefresh: ReturnType<typeof useRepositoryCatalogRefresh>;
  onConnectWorkspaceApp: () => void;
}) {
  const context = useAppContext();
  return (
    <RepositoryContextMenuBody
      {...workspaceRepositoryPickerProps(context, workspaceId, disabled, onConnectWorkspaceApp)}
      {...catalogRefresh}
      {...(leading ? { leading } : {})}
    />
  );
}
