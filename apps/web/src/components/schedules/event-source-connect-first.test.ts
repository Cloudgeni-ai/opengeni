import { expect, test } from "bun:test";

import {
  OPENGENI_SLACK_BOT_REQUIRED_SCOPES,
  OPENGENI_SLACK_MCP_USER_SCOPES,
} from "@opengeni/contracts/slack-bot-scopes";
import type { ConnectionMetadata } from "@opengeni/sdk";
import {
  connectGitHubHref,
  connectSlackHref,
  githubConnectedFromStatus,
  ownSlackAccountsOf,
  reconnectingSlackHelps,
} from "./event-source-connect-first";

test("a GitHub source asks to connect GitHub only when the workspace can and hasn't", () => {
  expect(githubConnectedFromStatus("bound")).toBe(true);
  expect(githubConnectedFromStatus("unbound")).toBe(false);
  // No GitHub App on this server: adding the source explains that instead.
  expect(githubConnectedFromStatus("disabled")).toBeNull();
});

test("Connect GitHub opens the workspace's GitHub connection", () => {
  expect(connectGitHubHref("ws 1")).toBe("/workspaces/ws%201/plugins?open=integration:github");
});

test("a person's direct messages need their own Slack account, with access to them", () => {
  const account = (over: Partial<ConnectionMetadata>) =>
    ({
      id: "connection-1",
      providerDomain: "slack.com",
      kind: "oauth2",
      subjectId: "user-1",
      status: "active",
      grantedScopes: [...OPENGENI_SLACK_MCP_USER_SCOPES],
      ...over,
    }) as ConnectionMetadata;
  const needs = (...connections: ConnectionMetadata[]) =>
    ownSlackAccountsOf(connections, "user-1").needs;
  expect(needs()).toBe("connect");
  // The workspace's bot, a colleague's account and one shared with the workspace aren't theirs.
  expect(
    needs(
      account({
        kind: "app_install",
        subjectId: null,
        grantedScopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES],
      }),
      account({ subjectId: "user-2" }),
      account({ subjectId: null }),
    ),
  ).toBe("connect");
  expect(needs(account({ status: "revoked" }))).toBe("connect");
  expect(needs(account({ status: "needs_reauth" }))).toBe("reconnect");
  expect(needs(account({ grantedScopes: ["channels:read", "users:read"] }))).toBe("reconnect");
  expect(ownSlackAccountsOf([account({})], "user-1")).toMatchObject({
    ready: [{ id: "connection-1" }],
    needs: null,
  });
  expect(connectSlackHref("ws 1")).toBe("/workspaces/ws%201/plugins?open=integration:slack");
});

test("a blocked direct message source offers Reconnect Slack only when that fixes it", () => {
  const blocked = (statusReasonCode: string) =>
    reconnectingSlackHelps({ kind: "slack_personal", status: "blocked", statusReasonCode });
  expect(["reconnect", "missing_permission", "account_changed"].every(blocked)).toBe(true);
  // Slack not answering, or no longer added to the workspace: signing in again changes nothing.
  expect(["not_answering", "connector_removed"].some(blocked)).toBe(false);
  expect(
    reconnectingSlackHelps({ kind: "gmail", status: "blocked", statusReasonCode: "reconnect" }),
  ).toBe(false);
});
