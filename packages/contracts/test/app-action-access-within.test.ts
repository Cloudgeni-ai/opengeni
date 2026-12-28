import { describe, expect, test } from "bun:test";

import {
  type AccessValueName,
  accessWithin,
  type ApprovalRules,
  givesAccess,
} from "../src/app-action-access-within";
import { allAgentCapabilities, noneAgentCapabilities } from "../src/agent-config/capabilities";
import { DEFAULT_FIRST_PARTY_MCP_PERMISSIONS } from "../src/tools/first-party-tools";

const [first, second] = DEFAULT_FIRST_PARTY_MCP_PERMISSIONS;
const within = (name: AccessValueName, wanted: unknown, held: unknown) =>
  accessWithin([[name, wanted]], { [name]: held });

/** A chat, and a schedule with an agent, that nothing asks for or blocks. */
const NO_RULES: ApprovalRules = {
  agentId: null,
  ruledAgentIds: [],
  setup: false,
  underSetup: false,
  approvals: false,
};
const SCHEDULE = {
  agentId: "a",
  agentHasRules: false,
  runMode: "new_session_per_run",
  targetSessionId: null,
  approvals: false,
  chat: null,
};

/** Each comparison: what gives no more than is held, and what gives more. */
const CASES: Record<AccessValueName, { held: unknown; same: unknown[]; more: unknown[] }[]> = {
  permissions: [
    {
      held: [first, "workspace:admin"],
      same: [[first], ["workspace:admin"], []],
      more: [[first, "account:admin"]],
    },
    // Without a list of its own a chat has the default.
    { held: null, same: [null, [first, second]], more: [["workspace:admin"]] },
    { held: [first], same: [[first]], more: [null] },
  ],
  vaults: [
    { held: null, same: [{ mode: "all" }, { mode: "selected", vaultIds: ["a"] }], more: [] },
    {
      held: { mode: "selected", vaultIds: ["a", "b"] },
      same: [{ mode: "selected", vaultIds: ["b"] }],
      more: [null, { mode: "all" }, { mode: "selected", vaultIds: ["a", "c"] }],
    },
  ],
  capabilities: [
    { held: { capabilities: allAgentCapabilities() }, same: ["all", "none"], more: [] },
    { held: { capabilities: noneAgentCapabilities() }, same: ["none"], more: ["all"] },
    // What this deployment doesn't offer, a new chat doesn't get either.
    {
      held: {
        capabilities: { ...allAgentCapabilities(), browser: false, secrets: false },
        unavailable: ["browser"],
      },
      same: [{ from: "all", secrets: false }],
      more: ["all"],
    },
    { held: null, same: [], more: ["all", "none"] },
  ],
  toolPolicy: [
    {
      held: {
        policy: { mode: "explicit" },
        permissions: [first],
        tools: [{ id: "mail", allowedTools: ["read"] }, { id: "docs" }],
        firstPartyMcpTools: ["a"],
      },
      same: [
        {
          mode: "explicit",
          tools: [{ id: "mail", allowedTools: ["read"] }],
          firstPartyMcpTools: ["a"],
          firstPartyMcpPermissions: [first],
        },
        {
          mode: "explicit",
          tools: [{ id: "docs", allowedTools: ["x"] }],
          firstPartyMcpPermissions: [],
        },
      ],
      more: [
        { mode: "workspace_default" },
        {
          mode: "explicit",
          tools: [{ id: "mail" }],
          firstPartyMcpPermissions: [first],
        },
        { mode: "explicit", tools: [{ id: "new" }], firstPartyMcpPermissions: [first] },
        {
          mode: "explicit",
          tools: [],
          firstPartyMcpTools: ["b"],
          firstPartyMcpPermissions: [first],
        },
        { mode: "explicit", tools: [], firstPartyMcpPermissions: ["workspace:admin"] },
      ],
    },
    {
      held: {
        policy: { mode: "workspace_default", excludedMcpServerIds: ["mail"] },
        permissions: null,
      },
      same: [{ mode: "workspace_default", excludedMcpServerIds: ["mail", "docs"] }],
      more: [{ mode: "workspace_default" }, { mode: "explicit", tools: [] }],
    },
    // Without exclusions the built-in tools become the defaults too.
    ...(["explicit", undefined] as const).map((firstPartyMode) => ({
      held: { policy: { mode: "workspace_default", firstPartyMode }, permissions: null },
      same: [{ mode: "workspace_default", excludedMcpServerIds: [] }],
      more: [{ mode: "workspace_default" }],
    })),
    {
      held: {
        policy: { mode: "workspace_default", firstPartyMode: "workspace_default" },
        permissions: null,
      },
      same: [{ mode: "workspace_default" }],
      more: [],
    },
  ],
  chatTools: [
    // Most chats: they follow every default.
    {
      held: {
        policy: { mode: "workspace_default", firstPartyMode: "workspace_default" },
        tools: [{ id: "mail" }],
        firstPartyMcpTools: ["a", "b"],
      },
      same: [
        { follows: {}, builtIn: null },
        { follows: { excludedMcpServerIds: ["mail"] }, builtIn: ["a"] },
        { tools: [{ id: "opengeni" }, { id: "mail", allowedTools: ["read"] }], builtIn: null },
        { tools: [], builtIn: [] },
      ],
      more: [
        { tools: [{ id: "docs" }], builtIn: null },
        { follows: {}, builtIn: ["c"] },
      ],
    },
    {
      held: {
        policy: {
          mode: "workspace_default",
          firstPartyMode: "workspace_default",
          excludedMcpServerIds: ["mail"],
        },
        tools: [{ id: "mail" }, { id: "docs" }],
        firstPartyMcpTools: ["a", "b"],
        workspaceFirstPartyMcpTools: ["a"],
      },
      same: [
        { follows: { excludedMcpServerIds: ["mail"] }, builtIn: ["a"] },
        { tools: [{ id: "docs" }], builtIn: null },
      ],
      more: [
        { follows: {}, builtIn: null },
        { tools: [{ id: "mail" }], builtIn: null },
        // The workspace's own list has lost it since.
        { tools: [], builtIn: ["b"] },
      ],
    },
    // A chat whose tools were chosen: leaving them out is more.
    {
      held: {
        policy: { mode: "explicit" },
        tools: [{ id: "mail", allowedTools: ["read"] }],
        firstPartyMcpTools: ["a"],
      },
      same: [
        { tools: [{ id: "mail", allowedTools: ["read"] }], builtIn: ["a"] },
        // A draft that names no built-in tools gives none.
        { tools: [] },
      ],
      more: [
        { follows: {}, builtIn: ["a"] },
        { tools: [], builtIn: null },
        { tools: [{ id: "mail" }], builtIn: ["a"] },
      ],
    },
    { held: null, same: [], more: [{ follows: {}, builtIn: null }] },
    // Opengeni's own server is in every chat, but its tools may be limited.
    {
      held: {
        policy: { mode: "explicit" },
        tools: [{ id: "opengeni", allowedTools: ["goal_set"] }],
        firstPartyMcpTools: ["goal_set", "session_get"],
      },
      same: [{ tools: [{ id: "opengeni", allowedTools: ["goal_set"] }], builtIn: ["goal_set"] }],
      more: [
        { tools: [], builtIn: ["goal_set"] },
        { tools: [{ id: "opengeni" }], builtIn: ["goal_set"] },
        {
          tools: [{ id: "opengeni", allowedTools: ["goal_set", "session_get"] }],
          builtIn: ["goal_set"],
        },
      ],
    },
  ],
  toolRules: [
    // A permission a later release added counts as one that asks.
    {
      held: [{ connector: "mail", tool: "send", permission: "later" }],
      same: [[{ connector: "mail", tool: "send", permission: "ask" }]],
      more: [[], [{ connector: "mail", tool: "send", permission: "allow" }]],
    },
    { held: [{ connector: "mail", tool: "send", permission: "allow" }], same: [[]], more: [] },
    {
      held: [{ connector: "mail", tool: "send", permission: "ask" }],
      same: [
        [{ connector: "mail", tool: "send", permission: "block" }],
        [
          { connector: "mail", tool: "send", permission: "ask" },
          { connector: "docs", tool: null, permission: "block" },
        ],
      ],
      more: [
        [],
        [{ connector: "mail", tool: "send", permission: "allow" }],
        [
          { connector: "mail", tool: "send", permission: "ask" },
          { connector: "docs", tool: null, permission: "allow" },
        ],
      ],
    },
  ],
  newChatRules: [
    { held: NO_RULES, same: [{ agentId: null }, { agentId: "a" }], more: [] },
    // Under an agent with rules, a new chat keeps them only with that agent.
    ...[
      { ...NO_RULES, agentId: "a", ruledAgentIds: ["a"] },
      { ...NO_RULES, agentId: null, ruledAgentIds: ["a"] },
    ].map((held) => ({
      held,
      same: [{ agentId: "a" }],
      more: [{ agentId: null }, { agentId: "b" }],
    })),
    {
      held: { ...NO_RULES, agentId: "a", ruledAgentIds: ["a", "b"] },
      same: [],
      more: [{ agentId: "a" }, { agentId: "b" }],
    },
    ...[{ ...NO_RULES, setup: true }, { ...NO_RULES, approvals: true }, null].map((held) => ({
      held,
      same: [],
      more: [{ agentId: null }, { agentId: "a" }],
    })),
  ],
  forkedRules: [
    ...[
      NO_RULES,
      { ...NO_RULES, agentId: "a", ruledAgentIds: ["a"] },
      { ...NO_RULES, setup: true, approvals: true },
    ].map((held) => ({ held, same: [true], more: [] })),
    ...[
      { ...NO_RULES, ruledAgentIds: ["a"] },
      { ...NO_RULES, agentId: "a", ruledAgentIds: ["a", "b"] },
      { ...NO_RULES, setup: true, underSetup: true },
      null,
    ].map((held) => ({ held, same: [], more: [true] })),
  ],
  scheduleRules: [
    {
      held: SCHEDULE,
      same: [
        { agentId: "a" },
        { agentId: null },
        { agentId: "b" },
        { runMode: "reusable_session" },
      ],
      more: [],
    },
    {
      held: { ...SCHEDULE, agentHasRules: true },
      same: [{ agentId: "a" }, { runMode: "existing_session", targetSessionId: "c" }],
      more: [{ agentId: null }, { agentId: "b" }],
    },
    // A chat with rules, or a configuration with its own, isn't left without a question.
    ...[
      { ...SCHEDULE, approvals: true },
      { ...SCHEDULE, chat: { ...NO_RULES, approvals: true } },
      { ...SCHEDULE, chat: { ...NO_RULES, agentId: "a", ruledAgentIds: ["a"] } },
    ].map((held) => ({
      held: { ...held, runMode: "existing_session", targetSessionId: "c" },
      same: [{ agentId: "b" }, { runMode: "existing_session", targetSessionId: "c" }],
      more: [
        { runMode: "new_session_per_run" },
        { targetSessionId: null },
        { runMode: "existing_session", targetSessionId: "d" },
      ],
    })),
    {
      held: {
        ...SCHEDULE,
        chat: NO_RULES,
        runMode: "existing_session",
        targetSessionId: "c",
      },
      same: [{ runMode: "new_session_per_run" }, { targetSessionId: "d" }],
      more: [],
    },
  ],
  identities: [
    { held: { aws: "a" }, same: [{ aws: "a" }, { aws: null }], more: [{ aws: "b" }, { gcp: "a" }] },
  ],
  repositories: [
    {
      held: [
        { githubInstallationId: 1, githubRepositoryId: 2 },
        { githubInstallationId: 1, githubRepositoryId: 3, enabled: false },
      ],
      same: [[], [{ githubInstallationId: 1, githubRepositoryId: 2 }]],
      more: [[{ githubInstallationId: 1, githubRepositoryId: 3 }]],
    },
  ],
  personalRepositories: [
    {
      held: [{ connectionType: "github_personal", repository: "a/b", ref: "main" }],
      same: [
        [{ connectionType: "github_personal", repository: "a/b" }],
        [{ connectionType: "github_app", repository: "x/y" }],
      ],
      more: [[{ connectionType: "github_personal", repository: "a/c" }]],
    },
  ],
  scheduleConfig: [
    {
      held: { vaultPolicy: { mode: "selected", vaultIds: ["a"] }, mcpServers: [{ id: "x" }] },
      same: [
        { prompt: "New words", tools: [], vaultPolicy: { mode: "selected", vaultIds: ["a"] } },
      ],
      // What is left out counts too: without a policy a run may use every vault.
      more: [
        { prompt: "New words", tools: [] },
        {
          tools: [],
          vaultPolicy: { mode: "selected", vaultIds: ["a"] },
          mcpServers: [{ id: "y" }],
        },
        {
          tools: [],
          vaultPolicy: { mode: "selected", vaultIds: ["a"] },
          incidentTelemetryPreflight: { a: 1 },
        },
      ],
    },
    // One with its own tools doesn't start to follow the workspace's.
    {
      held: { tools: [{ id: "mail", allowedTools: ["read"] }, { id: "docs" }] },
      same: [{ tools: [{ id: "mail", allowedTools: ["read"] }] }, { tools: [{ id: "docs" }] }],
      more: [
        {},
        { tools: [], toolPolicy: { mode: "workspace_default", excludedMcpServerIds: [] } },
        { tools: [{ id: "mail" }] },
        { tools: [{ id: "mail", allowedTools: ["read", "send"] }] },
        { tools: [{ id: "new" }] },
      ],
    },
    {
      held: {
        tools: [],
        toolPolicy: { mode: "workspace_default", excludedMcpServerIds: ["mail"] },
      },
      same: [
        {},
        { toolPolicy: { mode: "workspace_default", excludedMcpServerIds: ["mail", "docs"] } },
      ],
      more: [
        { toolPolicy: { mode: "workspace_default", excludedMcpServerIds: [] } },
        { tools: [{ id: "mail" }] },
      ],
    },
  ],
  sessionToolDefaults: [
    {
      held: { inheritConnectedMcpServers: true, tools: ["a", "b"] },
      same: [{ inheritConnectedMcpServers: false }, { tools: ["a"] }],
      more: [{ tools: ["c"] }, { other: true }],
    },
    {
      held: { inheritConnectedMcpServers: false },
      same: [],
      more: [{ inheritConnectedMcpServers: true }],
    },
  ],
  sessionAgentDefaults: [{ held: { a: 1 }, same: [{ a: 1 }], more: [{ a: 2 }] }],
  slackReactionSummon: [
    { held: { emoji: "eyes" }, same: [{ emoji: "eyes" }], more: [{ emoji: "x" }] },
  ],
  editAccess: [
    { held: "creator_and_admins", same: ["creator_and_admins"], more: ["workspace"] },
    { held: "workspace", same: ["creator_and_admins", "workspace"], more: [] },
  ],
  pinnedAccounts: [
    { held: [{ serverId: "a" }], same: [[{ serverId: "a" }]], more: [[], [{ serverId: "b" }]] },
  ],
};

describe("whether a change gives more than there is", () => {
  for (const [name, cases] of Object.entries(CASES) as [
    AccessValueName,
    (typeof CASES)[AccessValueName],
  ][])
    test(name, () => {
      for (const { held, same, more } of cases) {
        for (const wanted of same)
          expect([wanted, within(name, wanted, held)]).toEqual([wanted, true]);
        for (const wanted of more)
          expect([wanted, within(name, wanted, held)]).toEqual([wanted, false]);
      }
    });

  test("what wasn't read counts as more", () => {
    expect(accessWithin([["vaults", { mode: "all" }]], {})).toBe(false);
    expect(accessWithin([], {})).toBe(true);
  });

  test("the workspace's own repositories give nothing", () => {
    expect(givesAccess(["personalRepositories", [{ connectionType: "github_app" }]])).toBe(false);
    expect(givesAccess(["personalRepositories", [{ connectionType: "github_personal" }]])).toBe(
      true,
    );
    expect(givesAccess(["vaults", undefined])).toBe(false);
    expect(givesAccess(["vaults", null])).toBe(true);
  });
});
