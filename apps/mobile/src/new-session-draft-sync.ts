import {
  useNewSessionDraft,
  type NewSessionDraftEditable,
} from "@opengeni/react/new-session-draft";
import type { ChatClient } from "@opengeni/sdk";
import type { NativeFileAttachmentsResult } from "@opengeni/react-native";
import type { LatencyMode, OpenGeniClient, ReasoningEffort, ResourceRef } from "@opengeni/sdk";
import { useMemo } from "react";
import { gitHubRepositoryResource, type NewSessionOptions } from "@/new-session-options";
import { runsOnFromDraftOptions, runsOnRequest } from "@/runs-on";

/**
 * The home composer's draft, saved to the server like web's new-session
 * draft: text, model, project, options and uploaded files follow the person
 * across leaving the screen, relaunching and other devices (and the web).
 */
export function useHomeDraftSync(input: {
  client: ChatClient<OpenGeniClient>;
  workspaceId: string | null;
  text: string;
  setText(text: string): void;
  model: string | null;
  effort: ReasoningEffort | null;
  latencyMode: LatencyMode;
  /** True when the person picked the model here, false while it follows the default. */
  modelProvided: boolean;
  applyModel(model: string, effort: ReasoningEffort, latencyMode: LatencyMode): void;
  options: NewSessionOptions;
  attachments: NativeFileAttachmentsResult;
  suspend: boolean;
}) {
  const { options, attachments } = input;
  const choices = options.choices;
  const repositoryResources = useMemo(
    () =>
      options.repositories
        .filter((repo) => choices.repositoryIds.includes(repo.id))
        .map(gitHubRepositoryResource),
    [choices.repositoryIds, options.repositories],
  );
  const value: NewSessionDraftEditable = {
    text: input.text,
    resources: [...repositoryResources, ...attachments.readyResources],
    tools: [],
    // Connectors turned off are the only tool choice here: the rest follow the workspace.
    toolsProvided: choices.excludedConnectorIds.length > 0,
    model: input.model ?? "",
    reasoningEffort: input.effort ?? "medium",
    latencyMode: input.latencyMode,
    modelProvided: input.modelProvided,
    selectedProjectChannelId: choices.channelId,
    options: {
      ...(options.ready && options.visibilityChosen ? { visibility: choices.visibility } : {}),
      // Only a place the person chose is saved; otherwise every device shows the default.
      ...runsOnRequest(choices.runsOn, options.sandboxBackend),
      ...(choices.excludedConnectorIds.length > 0
        ? { excludedMcpServerIds: choices.excludedConnectorIds }
        : {}),
    },
  };
  return useNewSessionDraft({
    workspaceId: input.workspaceId ?? "",
    client: input.client,
    value,
    // Read only once the lists a restored draft refers to are known.
    resourceHydrationReady: Boolean(input.workspaceId && input.model && options.ready),
    suspendAutosave: input.suspend || !input.model,
    onApplyRemote: (remote, _history, memberDefault) => {
      input.setText(remote.text);
      if (remote.modelProvided && remote.model) {
        input.applyModel(remote.model, remote.reasoningEffort, remote.latencyMode);
      }
      options.setMemberDefault(memberDefault ?? null);
      options.apply({
        ...(remote.options.visibility ? { visibility: remote.options.visibility } : {}),
        runsOn: runsOnFromDraftOptions(remote.options),
        channelId: remote.selectedProjectChannelId ?? null,
        excludedConnectorIds: remote.options.excludedMcpServerIds ?? [],
        repositoryIds: remote.resources.flatMap((resource: ResourceRef) =>
          resource.kind === "repository" && resource.githubRepositoryId
            ? [resource.githubRepositoryId]
            : [],
        ),
      });
    },
    restoreReadyFiles: (files) => attachments.restoreReady(files),
  });
}
