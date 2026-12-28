import type { OpenGeniText } from "../messages/runtime";
import type { MachineInputMember } from "./types";

/**
 * What a chat could not take in, in one plain sentence. `agentName` is the
 * title of the chat that sent it, when known.
 */
export function refusedUpdateText(
  t: OpenGeniText,
  update: Pick<MachineInputMember, "kind" | "automation">,
  agentName: string | null = null,
): string {
  switch (update.kind) {
    case "child_terminal_result":
      return agentName
        ? t("timeline.refusedUpdate.resultFromName", { name: agentName })
        : t("timeline.refusedUpdate.agentResult");
    case "agent_message":
    case "agent_steer_instruction":
      return agentName
        ? t("timeline.refusedUpdate.messageFromName", { name: agentName })
        : t("timeline.refusedUpdate.agentMessage");
    case "child_requires_action":
    case "child_requires_action_resolved":
    case "child_paused":
    case "child_waiting_capacity":
    case "child_progress":
      return agentName
        ? t("timeline.refusedUpdate.updateFromName", { name: agentName })
        : t("timeline.refusedUpdate.agentUpdate");
    case "scheduled_occurrence":
      return update.automation?.name
        ? t("timeline.refusedUpdate.automationName", { name: update.automation.name })
        : t("timeline.refusedUpdate.automation");
    case "background_command_result":
      return t("timeline.refusedUpdate.commandResult");
    case "goal_continuation":
      return t("timeline.refusedUpdate.goal");
    case "session_wait_timeout":
      return t("timeline.refusedUpdate.waitEnd");
    case "media_generation_result":
      return t("timeline.refusedUpdate.video");
    case "secret_use_approval_decided":
      return t("timeline.refusedUpdate.secretUse");
    case "capability_setup_completed":
      return t("timeline.refusedUpdate.setup");
  }
}
