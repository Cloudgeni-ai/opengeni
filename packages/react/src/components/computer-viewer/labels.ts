import type {
  ComputerFrame,
  ComputerSession,
  InteractionIntervention,
} from "@opengeni/sdk/interaction";
import type { OpenGeniText } from "../../messages/runtime";

export function sameFrameFence(left: ComputerFrame, right: ComputerFrame): boolean {
  return left.frameId === right.frameId && sameComputerTarget(left, right);
}

export function sameComputerTarget(left: ComputerFrame, right: ComputerFrame): boolean {
  return (
    left.computerSessionId === right.computerSessionId &&
    left.controllerGeneration === right.controllerGeneration &&
    left.targetId === right.targetId &&
    left.targetGeneration === right.targetGeneration
  );
}

export function isLiveComputer(session: ComputerSession): boolean {
  return !["ending", "ended", "failed", "lost"].includes(session.lifecycle);
}

export function computerFailureMessage(t: OpenGeniText, session: ComputerSession): string | null {
  switch (session.failureCode) {
    case "machine_locked":
      return t("computerViewer.unlockTheConnectedMacThen");
    case "controller_heartbeat_expired":
    // The sandbox it ran in was lost or replaced.
    case "placement_instance_lost":
      return t("computerViewer.theDesktopConnectionWasLost");
    case "controller_transition_expired":
      return session.placement.kind === "attached_device"
        ? t("computerViewer.chromeReconnectedOpenAFresh2")
        : t("computerViewer.theDesktopConnectionExpiredOpen");
    case "idle_released":
      return t("computerViewer.theDesktopStoppedAfterIt");
    case null:
      return null;
    default:
      return t("computerViewer.theDesktopCouldNotBe");
  }
}

export function isAttachedChromeGenerationLoss(session: ComputerSession): boolean {
  return (
    session.lifecycle === "lost" &&
    session.failureCode === "controller_transition_expired" &&
    session.placement.kind === "attached_device"
  );
}

export function isAttachedChromeGenerationLossError(error: Error | null): boolean {
  if (!error) return false;
  return /placement instance changed|controller authority changed/i.test(error.message);
}

export function countInterventions(
  interventions: readonly InteractionIntervention[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const intervention of interventions) {
    counts.set(intervention.resourceId, (counts.get(intervention.resourceId) ?? 0) + 1);
  }
  return counts;
}

export function interventionTitle(t: OpenGeniText, intervention: InteractionIntervention): string {
  switch (intervention.kind) {
    case "manual_login":
      return t("computerViewer.signInNeeded");
    case "mfa":
      return t("computerViewer.verificationNeeded");
    case "external_action":
    case "confirmation":
      return t("computerViewer.actionNeeded");
    case "other":
      return t("computerViewer.desktopNeedsYourHelp");
  }
}

export function platformLabel(t: OpenGeniText, session: ComputerSession): string {
  switch (session.platform) {
    case "macos":
      return t("computerViewer.mac");
    case "linux":
      return t("computerViewer.linux");
    case "windows":
      return t("computerViewer.windows");
    default:
      return t("computerViewer.desktop");
  }
}

export function placementLabel(t: OpenGeniText, session: ComputerSession): string {
  switch (session.placement.kind) {
    case "sandbox_group":
      return t("computerViewer.agentSandbox");
    case "connected_machine":
      return t("computerViewer.connectedMachine");
    case "attached_device":
      return t("computerViewer.yourMachine");
    case "external_provider":
      return t("computerViewer.cloudDesktop");
  }
}

export function lifecycleLabel(t: OpenGeniText, lifecycle: ComputerSession["lifecycle"]): string {
  switch (lifecycle) {
    case "starting":
      return t("computerViewer.openingDesktop");
    case "suspending":
      return t("computerViewer.pausingDesktop");
    case "suspended":
      return t("computerViewer.desktopPaused");
    case "restoring":
      return t("computerViewer.restoringDesktop");
    case "ending":
      return t("computerViewer.closingDesktop");
    default:
      return t("computerViewer.connectingToDesktop");
  }
}

export function computerConnectionLabel(t: OpenGeniText, state: string): string {
  switch (state) {
    case "attaching":
      return t("computerViewer.openingDesktopView");
    case "connecting":
      return t("computerViewer.connecting");
    case "reconnecting":
      return t("computerViewer.reconnecting");
    case "error":
      return t("computerViewer.disconnected");
    default:
      return t("computerViewer.waitingForDesktop");
  }
}
