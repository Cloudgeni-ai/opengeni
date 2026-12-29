import { describe, expect, test } from "bun:test";
import {
  CreateSessionRequest,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  DelegatedAccessTokenPayload,
  FIRST_PARTY_MCP_TOOL_ALIASES,
  FIRST_PARTY_MCP_TOOL_ALIAS_NAMES,
  FIRST_PARTY_MCP_TOOL_NAMES,
  RETIRED_AGENT_LEARNING_TOOL_NAMES,
  RETIRED_SECRET_TOOL_NAMES,
  RETIRED_SESSION_TOOL_NAMES,
  SESSION_APP_ACTION_TOOL_NAMES,
  currentAgentLearningToolSelection,
  currentFirstPartyToolIdentity,
  currentFirstPartyToolReference,
  firstPartyMcpToolAliasTarget,
  isUnselectableFirstPartyMcpTool,
  renamedFirstPartyMcpToolSuccessor,
} from "../src";

const EXPLICIT_ONLY_CONNECTOR_TOOLS = [
  "social_connections_list",
  "social_posts_recent",
  "social_daily_analysis_context",
  "social_search_live",
  "social_mentions_live",
  "social_thread_fetch",
  "social_posts_sync",
  "social_post_reply",
  "x_accounts_list",
  "x_search_live",
  "x_mentions_live",
  "x_thread_fetch",
  "x_posts_sync",
  "x_post_reply",
  "reddit_accounts_list",
  "reddit_search_live",
  "reddit_mentions_live",
  "reddit_thread_fetch",
  "reddit_posts_sync",
  "reddit_post_reply",
  "slack_bot_search",
  "slack_bot_channel_history",
  "slack_bot_thread_replies",
  "slack_bot_list_files",
  "slack_bot_file_info",
  "slack_bot_file_content",
  "slack_bot_upload_file",
  "slack_bot_post_message",
  "slack_bot_delete_message",
  "slack_agent_handoff",
  "slack_agent_suggest",
  "slack_agent_chats",
  "slack_agent_propose",
  "fiken_companies_list",
  "fiken_contacts_list",
  "fiken_contact_create",
  "fiken_products_list",
  "fiken_invoices_list",
  "fiken_invoice_get",
  "fiken_invoice_draft_create",
  "fiken_bank_accounts_list",
  "fiken_purchases_list",
  "fiken_sales_list",
  "atlassian_sources_list",
  "atlassian_search",
  "atlassian_get",
] as const;

describe("first-party MCP tool-name contract", () => {
  test("accepts exact known names and preserves explicit empty selection", () => {
    expect(
      CreateSessionRequest.parse({
        initialMessage: "work",
        firstPartyMcpTools: [],
      }).firstPartyMcpTools,
    ).toEqual([]);
    expect(
      CreateSessionRequest.safeParse({
        initialMessage: "work",
        firstPartyMcpTools: [...FIRST_PARTY_MCP_TOOL_NAMES],
      }).success,
    ).toBe(true);
    expect(
      CreateSessionRequest.parse({
        initialMessage: "preserve stored Slack selection",
        firstPartyMcpTools: ["slack_bot_post_message"],
      }).firstPartyMcpTools,
    ).toEqual(["slack_bot_post_message"]);
  });

  test("keeps connector-wide tools outside the ordinary default selection", () => {
    expect(DEFAULT_FIRST_PARTY_MCP_TOOLS).toEqual(
      expect.arrayContaining([
        "slack_bot_list_channels",
        "slack_bot_list_users",
        "slack_bot_prepare_message",
        "slack_bot_send_prepared_message",
      ]),
    );
    expect(
      FIRST_PARTY_MCP_TOOL_NAMES.filter(
        (name) =>
          !DEFAULT_FIRST_PARTY_MCP_TOOLS.includes(name) &&
          !(RETIRED_AGENT_LEARNING_TOOL_NAMES as readonly string[]).includes(name) &&
          !(RETIRED_SECRET_TOOL_NAMES as readonly string[]).includes(name) &&
          !(RETIRED_SESSION_TOOL_NAMES as readonly string[]).includes(name) &&
          firstPartyMcpToolAliasTarget(name) === undefined &&
          // Listed by the chat or its workspace alone, never selected.
          !isUnselectableFirstPartyMcpTool(name),
      ),
    ).toEqual([...EXPLICIT_ONLY_CONNECTOR_TOOLS]);
    expect(DEFAULT_FIRST_PARTY_MCP_TOOLS.filter(isUnselectableFirstPartyMcpTool)).toEqual([]);
  });

  test("every hidden alias (a former tool name) still resolves to its current tool", () => {
    expect(FIRST_PARTY_MCP_TOOL_ALIAS_NAMES.length).toBe(24);
    for (const alias of FIRST_PARTY_MCP_TOOL_ALIAS_NAMES) {
      const current = FIRST_PARTY_MCP_TOOL_ALIASES[alias];
      expect(alias.startsWith("site_")).toBe(true);
      expect(current).toBe(`app_${alias.slice("site_".length)}` as typeof current);
      // Accepted at the API and token boundaries, never listed or selected by default.
      expect(FIRST_PARTY_MCP_TOOL_NAMES).toContain(alias);
      expect(FIRST_PARTY_MCP_TOOL_NAMES).toContain(current);
      expect(DEFAULT_FIRST_PARTY_MCP_TOOLS).not.toContain(alias);
      expect(firstPartyMcpToolAliasTarget(alias)).toBe(current);
      expect(firstPartyMcpToolAliasTarget(current)).toBeUndefined();
      // A saved selection or allowlist naming the alias selects the current tool.
      expect(renamedFirstPartyMcpToolSuccessor(alias)).toBe(current);
      expect(currentAgentLearningToolSelection([alias])).toEqual([current]);
      // Saved references in every spelling reach the current tool.
      expect(currentFirstPartyToolReference(alias)).toBe(current);
      expect(currentFirstPartyToolReference(`opengeni__${alias}`)).toBe(`opengeni__${current}`);
      expect(currentFirstPartyToolReference(`opengeni.${alias}`)).toBe(`opengeni.${current}`);
      expect(
        currentFirstPartyToolIdentity<{ serverId: string; toolName: string }>({
          serverId: "opengeni",
          toolName: alias,
        }),
      ).toEqual({
        serverId: "opengeni",
        toolName: current,
      });
      expect(
        currentFirstPartyToolIdentity<{ serverId: string; toolName: string }>({
          serverId: "other",
          toolName: alias,
        }),
      ).toEqual({
        serverId: "other",
        toolName: alias,
      });
    }
    expect(currentFirstPartyToolReference("app_data_query")).toBeUndefined();
    expect(currentFirstPartyToolReference("site_unknown")).toBeUndefined();
  });

  test("maps a stored session_send_message selection to session_queue_message without keeping the old name", () => {
    expect(DEFAULT_FIRST_PARTY_MCP_TOOLS).toContain("session_queue_message");
    expect(DEFAULT_FIRST_PARTY_MCP_TOOLS).not.toContain("session_send_message");
    expect(currentAgentLearningToolSelection(["session_send_message", "session_steer"])).toEqual([
      "session_steer",
      "session_queue_message",
    ]);
  });

  test("selects the app-action tools by default, so every chat a person started has them", () => {
    for (const name of SESSION_APP_ACTION_TOOL_NAMES) {
      expect(FIRST_PARTY_MCP_TOOL_NAMES).toContain(name);
      expect(DEFAULT_FIRST_PARTY_MCP_TOOLS).toContain(name);
    }
  });

  test("selects structured Knowledge tools and excludes retired learning tools by default", () => {
    expect(DEFAULT_FIRST_PARTY_MCP_TOOLS).toEqual(
      expect.arrayContaining([
        "knowledge_search",
        "knowledge_get",
        "knowledge_browse",
        "knowledge_save",
        "knowledge_retain_file",
        "knowledge_retain_message",
        "instruction_policy_save",
      ]),
    );
    for (const name of RETIRED_AGENT_LEARNING_TOOL_NAMES) {
      expect(DEFAULT_FIRST_PARTY_MCP_TOOLS).not.toContain(name);
    }
  });

  test("resource attachment remains independent of model-visible first-party tools", () => {
    const resource = {
      kind: "repository" as const,
      uri: "https://github.com/acme/example.git",
      ref: "main",
    };
    expect(
      CreateSessionRequest.parse({
        initialMessage: "work",
        resources: [resource],
        firstPartyMcpTools: [],
      }),
    ).toMatchObject({ resources: [resource], firstPartyMcpTools: [] });
    expect(
      CreateSessionRequest.parse({
        initialMessage: "work",
        resources: [resource],
        firstPartyMcpTools: ["set_session_title"],
      }),
    ).toMatchObject({
      resources: [resource],
      firstPartyMcpTools: ["set_session_title"],
    });
  });

  test("rejects unknown names at both API and delegated-token boundaries", () => {
    expect(FIRST_PARTY_MCP_TOOL_NAMES).not.toContain("github_token");
    expect(
      CreateSessionRequest.safeParse({
        initialMessage: "work",
        firstPartyMcpTools: ["github_token"],
      }).success,
    ).toBe(false);
    expect(
      CreateSessionRequest.safeParse({
        initialMessage: "work",
        firstPartyMcpTools: ["future_unreviewed_tool"],
      }).success,
    ).toBe(false);
    expect(
      DelegatedAccessTokenPayload.safeParse({
        accountId: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
        subjectId: "worker:first-party-mcp",
        permissions: ["workspace:read"],
        sessionId: crypto.randomUUID(),
        firstPartyMcpTools: ["future_unreviewed_tool"],
        exp: Math.floor(Date.now() / 1000) + 60,
      }).success,
    ).toBe(false);
  });

  test("accepts paired agent-attempt depth claims and rejects partial or non-agent claims", () => {
    const base = {
      accountId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      subjectId: "worker:first-party-mcp",
      permissions: ["sessions:create" as const],
      principalKind: "agent_attempt" as const,
      sessionId: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
      exp: Math.floor(Date.now() / 1000) + 60,
    };
    expect(
      DelegatedAccessTokenPayload.safeParse({
        ...base,
        nestedAgentDepth: 2,
        effectiveMaxNestedAgentDepth: 3,
      }).success,
    ).toBe(true);
    expect(
      DelegatedAccessTokenPayload.safeParse({
        ...base,
        nestedAgentDepth: 2,
      }).success,
    ).toBe(false);
    expect(
      DelegatedAccessTokenPayload.safeParse({
        ...base,
        principalKind: "service",
        sessionId: undefined,
        turnId: undefined,
        attemptId: undefined,
        executionGeneration: undefined,
        nestedAgentDepth: 0,
        effectiveMaxNestedAgentDepth: 3,
      }).success,
    ).toBe(false);
  });

  test("preserves advanced public session-create compatibility outside the model surface", () => {
    const targetSandboxId = crypto.randomUUID();
    expect(
      CreateSessionRequest.parse({
        initialMessage: "advanced public caller",
        maxNestedAgentDepth: 0,
        sandbox: "shared",
        targetSandboxId,
        workingDir: "/srv/worktree",
      }),
    ).toMatchObject({
      maxNestedAgentDepth: 0,
      sandbox: "shared",
      targetSandboxId,
      workingDir: "/srv/worktree",
    });
  });
});
