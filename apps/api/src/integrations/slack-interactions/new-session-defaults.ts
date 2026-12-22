import type {
  AccessGrant,
  FirstPartyMcpToolName,
  RepositoryResourceRef,
  Session,
} from "@opengeni/contracts";
import { type ApiRouteDeps, getActorNewSessionStartChoices } from "@opengeni/core";
import { getSessionByCreateIdempotencyKey } from "@opengeni/db";
import { slackFormRepositoryResources } from "../slack-session-defaults";
import { SlackInteractionPermanentError } from "./errors";

type SlackNewSessionDefaults = {
  model?: string;
  reasoningEffort?: Session["reasoningEffort"];
  latencyMode?: Session["latencyMode"];
  resources: RepositoryResourceRef[];
  tools?: Session["tools"];
  excludedMcpServerIds?: string[] | undefined;
  firstPartyMcpTools?: FirstPartyMcpToolName[];
  firstPartyMcpPermissions?: NonNullable<Session["firstPartyMcpPermissions"]>;
  rigId?: string;
  sandboxBackend?: Session["sandboxBackend"];
  targetSandboxId?: string;
  workingDir?: string;
};

/**
 * What a new Slack task starts with.
 *
 * A Slack message is not the website composer, so the person's last composer
 * selection (an explicit connector list, a compute target) never narrows it.
 * Connectors, first-party tools, Sandbox Environment and compute are left to
 * session creation, which applies the workspace defaults and freezes the
 * person's own connections through the ordinary delegation snapshot.
 * Repositories are those in the person's new-chat form, as a new chat in the
 * app would start with, limited to what the workspace GitHub App offers them
 * and attached best effort. The model carries over only when explicitly
 * chosen, because choosing a model narrows nothing.
 *
 * A create can commit its reserved shell before initial-event acceptance. Keep
 * that shell's exact selections on retry instead of resolving defaults again.
 */
export async function slackNewSessionDefaults(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  interaction: { workspaceId: string; sessionReservationId: string; owningSubjectId: string },
  createKey: string,
  options: { open?: boolean } = {},
): Promise<SlackNewSessionDefaults> {
  const pending = await getSessionByCreateIdempotencyKey(
    deps.db,
    interaction.workspaceId,
    createKey,
  );
  if (!pending) {
    // An open chat is the agent's, not the asker's: no personal model choice
    // or form repositories; the workspace defaults apply.
    if (options.open) return { resources: [] };
    const { modelChoice, repositories } = await getActorNewSessionStartChoices(
      deps,
      grant,
      interaction.workspaceId,
    );
    const resources = await slackFormRepositoryResources(
      deps,
      grant,
      interaction.workspaceId,
      repositories,
    );
    return { ...modelChoice, resources };
  }
  if (
    pending.id !== interaction.sessionReservationId ||
    interaction.owningSubjectId !== grant.subjectId ||
    pending.createdBy.kind !== (options.open ? "service" : "subject") ||
    pending.createdBy.subjectId !== grant.subjectId
  ) {
    throw new SlackInteractionPermanentError("slack_session_create_identity_mismatch");
  }
  return {
    model: pending.model,
    reasoningEffort: pending.reasoningEffort,
    latencyMode: pending.latencyMode,
    resources: pending.resources.filter(
      (resource): resource is RepositoryResourceRef => resource.kind === "repository",
    ),
    ...(pending.toolPolicy.mode === "explicit"
      ? { tools: pending.tools }
      : {
          excludedMcpServerIds: pending.toolPolicy.excludedMcpServerIds,
        }),
    // A shell that follows the built-in defaults keeps following them; only
    // an exact selection is replayed as one.
    ...(pending.toolPolicy.firstPartyMode === "workspace_default"
      ? {}
      : { firstPartyMcpTools: pending.firstPartyMcpTools }),
    ...(pending.firstPartyMcpPermissions
      ? { firstPartyMcpPermissions: pending.firstPartyMcpPermissions }
      : {}),
    ...(pending.rigId ? { rigId: pending.rigId } : {}),
    sandboxBackend: pending.sandboxBackend,
    ...(pending.sandboxBackend === "selfhosted" && pending.activeSandboxId
      ? {
          targetSandboxId: pending.activeSandboxId,
          ...(pending.workingDir ? { workingDir: pending.workingDir } : {}),
        }
      : {}),
  };
}
