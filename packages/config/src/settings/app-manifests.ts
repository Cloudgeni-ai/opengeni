import type { Settings } from "./schema";

/**
 * Whether this deployment offers its admins "Create Slack app": only when it
 * opted in and none of the Slack app's settings is configured yet, so a
 * configured app is never replaced from the browser.
 */
export function slackAppManifestSetupOpen(
  settings: Pick<
    Settings,
    "slackAppManifestSetupEnabled" | "slackClientId" | "slackClientSecret" | "slackSigningSecret"
  >,
): boolean {
  return (
    settings.slackAppManifestSetupEnabled === true &&
    !settings.slackClientId?.trim() &&
    !settings.slackClientSecret?.trim() &&
    !settings.slackSigningSecret?.trim()
  );
}

/**
 * The deployment settings the Opengeni Slack app still needs, in setup order.
 * The integrations state secret is not listed: startup already refuses
 * integrations without one, and the chart generates it.
 */
export function slackAppMissingSettings(
  settings: Pick<
    Settings,
    "slackClientId" | "slackClientSecret" | "slackSigningSecret" | "integrationsEnabled"
  >,
): string[] {
  return [
    ...(settings.slackClientId?.trim() ? [] : ["OPENGENI_SLACK_CLIENT_ID"]),
    ...(settings.slackClientSecret?.trim() ? [] : ["OPENGENI_SLACK_CLIENT_SECRET"]),
    ...(settings.slackSigningSecret?.trim() ? [] : ["OPENGENI_SLACK_SIGNING_SECRET"]),
    ...(settings.integrationsEnabled ? [] : ["OPENGENI_INTEGRATIONS_ENABLED"]),
  ];
}

/**
 * Whether a managed deployment lets its organization admins create its GitHub
 * App in the app: only when it opted in and no App is configured yet, so a
 * configured App can never be replaced from the browser.
 */
export function githubAppManifestSetupOpen(
  settings: Pick<Settings, "githubAppManifestSetupEnabled" | "githubAppId" | "githubAppPrivateKey">,
): boolean {
  return (
    settings.githubAppManifestSetupEnabled === true &&
    !settings.githubAppId?.trim() &&
    !settings.githubAppPrivateKey?.trim()
  );
}
