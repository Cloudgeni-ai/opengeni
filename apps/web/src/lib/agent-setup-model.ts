import type { ReasoningEffort, WorkspaceModelCatalogResponse } from "@opengeni/sdk";

import type { AgentBrainPromptModelPreference } from "@/lib/agent-brain-prompt-model";

/** The credits model (and effort) an onboarding checkout returned a guided setup with. */
export type AgentSetupLaunchModel = { model?: string | undefined; effort?: string | undefined };

/**
 * What a guided setup's chat tries, in order, before the app's own model: the
 * model an onboarding checkout paid for, the person's own new-chat choice,
 * then the server's default for new chats here (an organization default the
 * workspace inherits). The caller takes the first the workspace can run.
 */
export function agentSetupModelPreferences({
  launch,
  chosen,
  defaultSelection,
}: {
  launch: AgentSetupLaunchModel;
  chosen: AgentBrainPromptModelPreference | null | undefined;
  defaultSelection: WorkspaceModelCatalogResponse["defaultSelection"] | null | undefined;
}): (AgentBrainPromptModelPreference | null)[] {
  return [
    launch.model
      ? {
          model: launch.model,
          // An effort the model doesn't offer falls back to its default.
          reasoningEffort: (launch.effort ?? "") as ReasoningEffort,
          latencyMode: "standard",
        }
      : null,
    chosen ?? null,
    defaultSelection
      ? {
          model: defaultSelection.model,
          reasoningEffort: defaultSelection.reasoningEffort,
          latencyMode: "standard",
        }
      : null,
  ];
}

/**
 * The setup's own URL for a sign-in that returns to it (Connect), keeping the
 * checkout's model and effort but none of its receipt keys.
 */
export function agentSetupReturnHref(setupHref: string, launch: AgentSetupLaunchModel): string {
  if (!launch.model) return setupHref;
  const url = new URL(setupHref, "https://setup.invalid");
  url.searchParams.set("model", launch.model);
  if (launch.effort) url.searchParams.set("effort", launch.effort);
  return `${url.pathname}${url.search}`;
}
