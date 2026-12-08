/**
 * What "Create Slack app" tells an admin of a self-hosted install without a
 * Slack app: before, that Slack isn't set up; after, which settings take the
 * new app's values. `missingSettings` comes from the server, so only what
 * this deployment still lacks is named.
 */
export function slackAppSetupNotice(
  missingSettings: readonly string[],
  started: boolean,
): { tone: "muted" | "waiting"; title: string; description: string } {
  if (!started)
    return {
      tone: "muted",
      title: "Slack isn't set up on this server yet",
      description: "Create its Slack app first. Slack opens with this server's settings filled in.",
    };
  const slackSettings = missingSettings.filter((name) => name.startsWith("OPENGENI_SLACK_"));
  const steps = [
    slackSettings.length > 0
      ? `Copy the app's Client ID, Client Secret and Signing Secret (under Basic Information) into ${joinNames(slackSettings)}.`
      : null,
    missingSettings.includes("OPENGENI_INTEGRATIONS_ENABLED")
      ? 'Set OPENGENI_INTEGRATIONS_ENABLED to "true".'
      : null,
    "Restart Opengeni, then in Slack choose Retry next to the Request URL under Event Subscriptions.",
  ];
  return {
    tone: "waiting",
    title: "Finish setting up Slack",
    description: steps.filter((step) => step !== null).join(" "),
  };
}

function joinNames(names: readonly string[]): string {
  return names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}
