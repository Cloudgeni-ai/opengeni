import { resolveWorkspaceSessionToolDefaults } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import { useEffect, useMemo, useRef } from "react";
import {
  buildResources,
  groupRepositories,
  mergeMcpServerOptions,
  selectableMcpServers,
} from "../lib/session-tools";
import { useCapabilityToolDefaults } from "../lib/use-capability-tool-defaults";
import { useManualRepositoryCatalogReconciliation } from "../lib/use-manual-repository-catalog-reconciliation";
import type { ResourceRef } from "../types";
import type { AppAuth } from "./auth";
import type { AppStateFields } from "./fields";

/** Repositories and tools offered for a new chat, with the workspace's defaults applied. */
export function useWorkspaceTools({ fields, auth }: { fields: AppStateFields; auth: AppAuth }) {
  const {
    clientConfig,
    workspaces,
    manualRepos,
    setManualRepos,
    selectedRepoIds,
    setSelectedRepoIds,
    selectedRepoRefs,
    setSelectedRepoRefs,
    githubRepos,
    githubCatalogReady,
    personalGitHubRepositories,
    personalGitHubSelection,
    selectedPersonalGitHubRepoIds,
    selectedPersonalGitHubRepoRefs,
    workspaceMcpServers,
    setSelectedCapabilityToolIds,
    principalTransitionIdentity,
    seenCapabilityToolIds,
    appliedWorkspaceToolDefaultsKey,
  } = fields;
  const { pathname } = auth;

  const repositoryGroups = useMemo(() => groupRepositories(githubRepos), [githubRepos]);
  const toolMcpServers = useMemo(
    () => mergeMcpServerOptions(selectableMcpServers(clientConfig), workspaceMcpServers),
    [clientConfig, workspaceMcpServers],
  );
  const routedWorkspaceId = /^\/workspaces\/([^/]+)/.exec(pathname)?.[1] ?? null;
  const routedWorkspace =
    workspaces.find((workspace) => workspace.id === routedWorkspaceId) ?? null;
  const configuredWorkspaceToolDefaults = useMemo(
    () => resolveWorkspaceSessionToolDefaults(routedWorkspace?.settings),
    [routedWorkspace?.settings],
  );
  const workspaceDefaultToolIds = useMemo(() => {
    const available = new Set(toolMcpServers.map((server) => server.id));
    const configured = configuredWorkspaceToolDefaults?.mcpServerIds;
    return configured
      ? [
          ...new Set([
            ...configured.filter((id) => available.has(id)),
            ...(configuredWorkspaceToolDefaults?.inheritConnectedMcpServers
              ? toolMcpServers
                  .filter((server) => !["opengeni", "files", "docs"].includes(server.id))
                  .map((server) => server.id)
              : []),
          ]),
        ]
      : toolMcpServers.map((server) => server.id);
  }, [configuredWorkspaceToolDefaults, toolMcpServers]);
  const lastValidResources = useRef<ResourceRef[]>([]);
  const repositoryBuild = useMemo(() => {
    try {
      return {
        resources: buildResources(
          manualRepos,
          githubRepos,
          selectedRepoIds,
          selectedRepoRefs,
          personalGitHubRepositories,
          selectedPersonalGitHubRepoIds,
          selectedPersonalGitHubRepoRefs,
          personalGitHubSelection?.credentialBindingId ?? null,
        ),
        error: null,
      };
    } catch (error) {
      return {
        resources: lastValidResources.current,
        error: errorMessage(error),
      };
    }
  }, [
    manualRepos,
    githubRepos,
    selectedRepoIds,
    selectedRepoRefs,
    personalGitHubRepositories,
    selectedPersonalGitHubRepoIds,
    selectedPersonalGitHubRepoRefs,
    personalGitHubSelection?.credentialBindingId,
  ]);
  useEffect(() => {
    if (!repositoryBuild.error) lastValidResources.current = repositoryBuild.resources;
  }, [repositoryBuild]);
  useManualRepositoryCatalogReconciliation({
    manualRepos,
    selectedRepoIds,
    selectedRepoRefs,
    repositories: githubRepos,
    catalogReady: githubCatalogReady,
    personalRepositories: personalGitHubRepositories,
    selectedPersonalRepoIds: selectedPersonalGitHubRepoIds,
    selectedPersonalRepoRefs: selectedPersonalGitHubRepoRefs,
    setManualRepos,
    setSelectedRepoIds,
    setSelectedRepoRefs,
  });
  const currentResources = repositoryBuild.resources;
  const repositoryValidationError = repositoryBuild.error;

  useCapabilityToolDefaults({
    principalKey: JSON.stringify(principalTransitionIdentity.current),
    ready: clientConfig !== null && !/^\/workspaces\/[^/]+\/sessions\/?$/.test(pathname),
    workspaceId: routedWorkspaceId,
    configuredIds: configuredWorkspaceToolDefaults?.mcpServerIds,
    availableIds: toolMcpServers.map((server) => server.id),
    defaultIds: workspaceDefaultToolIds,
    appliedKey: appliedWorkspaceToolDefaultsKey,
    seenIds: seenCapabilityToolIds,
    setSelected: setSelectedCapabilityToolIds,
  });

  return {
    repositoryGroups,
    toolMcpServers,
    routedWorkspace,
    workspaceDefaultToolIds,
    currentResources,
    repositoryValidationError,
  };
}

export type WorkspaceTools = ReturnType<typeof useWorkspaceTools>;
