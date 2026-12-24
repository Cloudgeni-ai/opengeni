import type { BrowserSession, InteractionIntervention } from "@opengeni/sdk/interaction";
import type { ReactNode } from "react";
import type { OpenGeniText } from "../../messages/runtime";

export function BrowserNotice(props: { icon: ReactNode; text: string }) {
  return (
    <div role="status" className="flex items-center gap-2 text-og-control text-og-fg-muted">
      {props.icon}
      {props.text}
    </div>
  );
}

export function attachedChromeGenerationLoss(
  sessions: readonly BrowserSession[],
): { deviceId: string } | null {
  const lost = sessions.find(
    (session) =>
      session.lifecycle === "lost" &&
      session.failureCode === "controller_transition_expired" &&
      session.placement.kind === "attached_device",
  );
  return lost?.placement.kind === "attached_device" ? { deviceId: lost.placement.deviceId } : null;
}

export function interventionTitle(t: OpenGeniText, intervention: InteractionIntervention): string {
  switch (intervention.kind) {
    case "manual_login":
      return t("browserViewer.signInNeeded");
    case "mfa":
      return t("browserViewer.verificationNeeded");
    case "external_action":
    case "confirmation":
      return t("browserViewer.actionNeeded");
    case "other":
      return t("browserViewer.browserNeedsYourHelp");
  }
}

export function placementLabel(t: OpenGeniText, session: BrowserSession | undefined): string {
  if (!session) return "";
  switch (session.placement.kind) {
    case "sandbox_group":
      return t("browserViewer.agentSandbox");
    case "connected_machine":
      return t("browserViewer.connectedMachine");
    case "attached_device":
      return t("browserViewer.yourBrowser");
    case "external_provider":
      return t("browserViewer.cloudBrowser");
  }
}

export function browserConnectionLabel(t: OpenGeniText, state: string): string {
  switch (state) {
    case "attaching":
      return t("browserViewer.openingBrowser");
    case "connecting":
      return t("browserViewer.connecting");
    case "reconnecting":
      return t("browserViewer.reconnecting");
    case "error":
      return t("browserViewer.disconnected");
    case "semantic":
      return t("browserViewer.semantic");
    default:
      return t("browserViewer.waitingForBrowser");
  }
}

export function shortUrl(value: string): string {
  try {
    return new URL(value).hostname || value;
  } catch {
    return value;
  }
}
