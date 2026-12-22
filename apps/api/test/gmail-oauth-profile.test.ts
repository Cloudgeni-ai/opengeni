import { describe, expect, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import { GMAIL_REST_MCP_TOOLS } from "@opengeni/runtime";
import { gmailOAuthClientConfigured } from "../src/integrations/oauth-client/client-registration";
import { missingRequiredScopes, stepUpScopesFor } from "../src/integrations/oauth-client/scopes";
import {
  OFFICIAL_GMAIL_MCP_SCOPES,
  OFFICIAL_GMAIL_MCP_URL,
  builtInOAuthProfileFor,
} from "../src/integrations/oauth-profiles";

const profile = builtInOAuthProfileFor({ mcpUrl: OFFICIAL_GMAIL_MCP_URL })!;

describe("Gmail REST OAuth profile", () => {
  test("only the exact reviewed identity uses pinned Google metadata and Gmail account verification", () => {
    expect(profile.providerOAuthDiscovery).toEqual({
      issuer: "https://accounts.google.com",
      metadataUrl: "https://accounts.google.com/.well-known/openid-configuration",
    });
    expect(profile.localToolVerification).toMatchObject({
      url: "https://gmail.googleapis.com/gmail/v1/users/me/profile",
      method: "GET",
      required: true,
    });
    expect(profile.sendResourceParameter).toBe(false);
    expect(profile.defaultOwnership).toBe("personal");
    expect(profile.requiredOwnership?.ownership).toBe("personal");
    expect(profile.reportedScopesRequired).toBe(true);
    expect(profile.freshRefreshTokenRequired).toBe(true);
    expect(profile.fullRequestedScopesRequired).toBe(true);
    expect(profile.confidentialClientRequired).toBe(true);
    for (const mcpUrl of [
      `${OFFICIAL_GMAIL_MCP_URL}?other=1`,
      `${OFFICIAL_GMAIL_MCP_URL}/`,
      "https://other.example.test/mcp",
    ]) {
      expect(
        builtInOAuthProfileFor({ mcpUrl, providerDomain: "gmailmcp.googleapis.com" }),
      ).toBeNull();
    }
  });

  test("account verification keeps only the authenticated Gmail profile label", () => {
    expect(
      profile.localToolVerification!.validateIdentity({
        emailAddress: "mailbox@example.test",
        historyId: "opaque",
        messagesTotal: 999,
      }),
    ).toEqual({ gmailEmail: "mailbox@example.test" });
    for (const payload of [{}, { emailAddress: "invalid" }, { emailAddress: "a b@example.test" }])
      expect(() => profile.localToolVerification!.validateIdentity(payload)).toThrow();
  });

  test("verified discovery is bounded by actual reported scopes and the existing reviewed tools", () => {
    const watchTopic = { gmailWatchTopicName: "projects/example/topics/gmail" };
    const tools = (scopes: readonly string[]) =>
      profile.localToolVerification!.toolsForScopes(scopes, watchTopic);
    expect(tools([])).toEqual([]);
    expect(tools(["https://www.googleapis.com/auth/drive.readonly"])).toEqual([]);
    expect(tools(OFFICIAL_GMAIL_MCP_SCOPES).map(({ name }) => name)).toEqual(
      GMAIL_REST_MCP_TOOLS.map(({ name }) => name),
    );
    expect(
      tools([OFFICIAL_GMAIL_MCP_SCOPES[0]])
        .map(({ name }) => name)
        .sort(),
    ).toEqual([
      "download_attachment",
      "download_message",
      "get_draft",
      "get_history",
      "get_label",
      "get_message",
      "get_profile",
      "get_settings",
      "get_thread",
      "list_drafts",
      "list_labels",
      "list_settings",
      "search_messages",
      "search_threads",
      "stop_watch",
      "watch_mailbox",
    ]);
    expect(
      tools([OFFICIAL_GMAIL_MCP_SCOPES[1]])
        .map(({ name }) => name)
        .sort(),
    ).toEqual([
      "create_draft",
      "delete_draft",
      "get_draft",
      "list_drafts",
      "send_draft",
      "send_message",
      "update_draft",
    ]);
    expect(tools([OFFICIAL_GMAIL_MCP_SCOPES[2]]).map(({ name }) => name)).toEqual(
      GMAIL_REST_MCP_TOOLS.map(({ name }) => name),
    );
  });

  test("watch_mailbox is not offered without a deployment Pub/Sub topic", () => {
    const names = profile
      .localToolVerification!.toolsForScopes(OFFICIAL_GMAIL_MCP_SCOPES, {})
      .map(({ name }) => name);
    expect(names).not.toContain("watch_mailbox");
    expect(names).toContain("stop_watch");
    expect(names).toEqual(
      GMAIL_REST_MCP_TOOLS.map(({ name }) => name).filter((name) => name !== "watch_mailbox"),
    );
  });

  test("readiness requires the registered Google client actually resolved by setup", () => {
    expect(gmailOAuthClientConfigured(testSettings())).toBe(false);
    expect(
      gmailOAuthClientConfigured(
        testSettings({
          integrationsOauthClientsJson: JSON.stringify({
            "https://accounts.google.com": {
              clientId: "public-client",
              tokenEndpointAuthMethod: "none",
            },
          }),
        }),
      ),
    ).toBe(false);
    expect(
      gmailOAuthClientConfigured(
        testSettings({
          integrationsOauthClientsJson: JSON.stringify({
            "https://accounts.google.com": {
              clientId: "normalized-web-client",
              clientSecret: "fixture-secret",
              tokenEndpointAuthMethod: "none",
            },
          }),
        }),
      ),
    ).toBe(true);
    expect(
      gmailOAuthClientConfigured(
        testSettings({
          integrationsOauthClientsJson: JSON.stringify({
            "https://other.example.test": { clientId: "other", tokenEndpointAuthMethod: "none" },
          }),
        }),
      ),
    ).toBe(false);
    expect(
      gmailOAuthClientConfigured(
        testSettings({
          integrationsOauthClientsJson: JSON.stringify({
            "https://accounts.google.com/": {
              clientId: "fixture-client",
              clientSecret: "fixture-secret",
              tokenEndpointAuthMethod: "client_secret_post",
            },
          }),
        }),
      ),
    ).toBe(true);
  });

  test("a step-up whose added access was unticked on Google's page is not a grant", () => {
    const read = "https://www.googleapis.com/auth/gmail.readonly";
    const modify = "https://www.googleapis.com/auth/gmail.modify";
    const compose = "https://www.googleapis.com/auth/gmail.compose";
    expect(missingRequiredScopes(profile, [read, modify], [read])).toEqual([modify]);
    expect(missingRequiredScopes(profile, [read, modify], [read, modify])).toEqual([]);
    // Added access this sign-in didn't ask for is not required.
    expect(missingRequiredScopes(profile, [read], [read])).toEqual([]);
    expect(missingRequiredScopes(profile, [read, compose], [])).toEqual([read, compose]);
  });

  test("only access a reconnect newly asks for must be granted", () => {
    const read = "https://www.googleapis.com/auth/gmail.readonly";
    const modify = "https://www.googleapis.com/auth/gmail.modify";
    const compose = "https://www.googleapis.com/auth/gmail.compose";
    const asked = [read, compose, modify];
    // A plain reconnect, or a first connection, asks for nothing added.
    expect(stepUpScopesFor(undefined, [read, compose], asked)).toEqual({});
    expect(stepUpScopesFor([modify], undefined, asked)).toEqual({});
    // Access the account already holds is not a step-up.
    expect(stepUpScopesFor([compose], [read, compose], asked)).toEqual({});
    expect(stepUpScopesFor([modify, compose], [read, compose], asked)).toEqual({
      stepUpScopes: [modify],
    });
    // Access that isn't actually requested from the provider is never required.
    expect(stepUpScopesFor(["https://mail.google.com/"], [read], asked)).toEqual({});
  });
});
