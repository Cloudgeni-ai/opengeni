import { describe, expect, test } from "bun:test";
import { getSettings, slackAppManifestSetupOpen, slackAppMissingSettings } from "../src";

// "Create Slack app" is a self-hosted opt-in that only applies while the
// deployment has no Slack app, so a configured app is never replaced.
describe("Slack app manifest setup", () => {
  test("is off unless the deployment opts in", () => {
    expect(getSettings({}).slackAppManifestSetupEnabled).toBe(false);
    expect(slackAppManifestSetupOpen(getSettings({}))).toBe(false);
    const optedIn = getSettings({ OPENGENI_SLACK_APP_MANIFEST_SETUP_ENABLED: "true" });
    expect(optedIn.slackAppManifestSetupEnabled).toBe(true);
    expect(slackAppManifestSetupOpen(optedIn)).toBe(true);
  });

  test("closes once any of the Slack app's settings is set", () => {
    for (const configured of [
      { slackClientId: "1.2" },
      { slackClientSecret: "secret" },
      { slackSigningSecret: "signing" },
    ]) {
      expect(slackAppManifestSetupOpen({ slackAppManifestSetupEnabled: true, ...configured })).toBe(
        false,
      );
    }
    expect(
      slackAppManifestSetupOpen({ slackAppManifestSetupEnabled: true, slackClientId: "  " }),
    ).toBe(true);
  });

  test("names only the settings still missing", () => {
    expect(slackAppMissingSettings({ integrationsEnabled: false })).toEqual([
      "OPENGENI_SLACK_CLIENT_ID",
      "OPENGENI_SLACK_CLIENT_SECRET",
      "OPENGENI_SLACK_SIGNING_SECRET",
      "OPENGENI_INTEGRATIONS_ENABLED",
    ]);
    expect(
      slackAppMissingSettings({
        integrationsEnabled: true,
        slackClientId: "1.2",
        slackClientSecret: "secret",
      }),
    ).toEqual(["OPENGENI_SLACK_SIGNING_SECRET"]);
  });
});
