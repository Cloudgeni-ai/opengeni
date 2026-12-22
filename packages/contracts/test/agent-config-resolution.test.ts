import { describe, expect, test } from "bun:test";
import {
  AGENT_CAPABILITY_IDS,
  AgentCapabilities,
  AgentConfigError,
  AgentConfigRequest,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  CUA_DESKTOP_TOOLS,
  FIRST_PARTY_MCP_TOOL_CAPABILITIES,
  FIRST_PARTY_MCP_TOOL_NAMES,
  ResolvedAgentConfig,
  WorkspaceAgentDefaults,
  agentConfigAddedFirstPartyMcpTools,
  agentConfigDeploymentLimitsFromAllowlist,
  agentConfigFirstPartyMcpTools,
  agentConfigToolRefs,
  allAgentCapabilities,
  legacyEffectiveAgentCapabilities,
  noneAgentCapabilities,
  agentCapabilityEnabled,
  projectAgentEffectiveTools,
  resolveAgentConfig,
  resolveAgentToolFamilies,
  resolveAgentMediaToolSurface,
  resolveAgentConfigUpdate,
  resolveWorkspaceAgentDefaults,
  resolveWorkspaceDefaultAgentIdentity,
  type FirstPartyMcpToolName,
  type ResolveAgentConfigInput,
  type ToolRef,
} from "../src/index";

const deployment = {
  unavailable: {},
} satisfies ResolveAgentConfigInput["deployment"];
const workspace = { defaults: null, humanInputEnabled: true };

function resolve(overrides: Partial<ResolveAgentConfigInput> = {}) {
  return resolveAgentConfig({
    creator: "api",
    workspace,
    deployment,
    goal: false,
    ...overrides,
  });
}

function errorCode(fn: () => unknown): string | null {
  try {
    fn();
  } catch (error) {
    if (error instanceof AgentConfigError) return error.code;
    throw error;
  }
  return null;
}

describe("agent config schemas", () => {
  test("native CUA names obey the existing browser/computer family ceiling", () => {
    const off = resolveAgentToolFamilies(resolve({ request: { capabilities: "none" } }).config);
    const on = resolveAgentToolFamilies(resolve({ request: { capabilities: "all" } }).config);
    const unavailable = resolveAgentToolFamilies(null, { unavailable: ["browser"] });
    for (const tool of CUA_DESKTOP_TOOLS) {
      expect(off.allowsFunctionTool("interaction__cua_" + tool.name)).toBe(false);
      expect(on.allowsFunctionTool("interaction__cua_" + tool.name)).toBe(true);
      // Legacy configuration still respects runtime unavailability.
      expect(unavailable.allowsFunctionTool("interaction__cua_" + tool.name)).toBe(false);
    }
  });
  test("capability shapes", () => {
    expect(AgentCapabilities.parse("all")).toBe("all");
    expect(AgentCapabilities.parse({ from: "none", goals: true, skills: "manage" })).toEqual({
      from: "none",
      goals: true,
      skills: "manage",
    });
    expect(() => AgentCapabilities.parse({ from: "none", unknown: true })).toThrow();
    expect(() => AgentCapabilities.parse({ goals: true })).toThrow();
    expect(() => AgentConfigRequest.parse({ identity: "x".repeat(8001) })).toThrow();
    expect(AgentConfigRequest.parse({ identity: null })).toEqual({ identity: null });
    expect(() => AgentConfigRequest.parse({ renderer: "html" })).toThrow();
  });
});

describe("resolveAgentConfig", () => {
  test("omitted agent on a top-level session resolves all", () => {
    expect(resolve().config).toMatchObject({ source: "deployment_default", from: "all" });
    expect(resolve({ instructions: "be brief" }).instructions).toBe("be brief");
  });

  test("all and none starting points", () => {
    const all = resolve({ request: { capabilities: "all" } }).config!;
    expect(all.capabilities).toEqual(allAgentCapabilities());
    expect(all).toMatchObject({ version: 1, from: "all", source: "request", renderer: "opengeni" });
    const none = resolve({ request: { capabilities: "none" } }).config!;
    expect(none.capabilities).toEqual(noneAgentCapabilities());
    expect(none.capabilities.humanInput).toBe(true);
    expect(none.capabilities.skills).toBe("read");
  });

  test("toggle matrix over every capability and both starting points", () => {
    for (const from of ["all", "none"] as const) {
      for (const id of AGENT_CAPABILITY_IDS) {
        const on = id === "skills" ? "manage" : true;
        const off = false;
        const enabled = resolve({ request: { capabilities: { from, [id]: on } } }).config!;
        const disabled = resolve({ request: { capabilities: { from, [id]: off } } }).config!;
        expect(enabled.capabilities[id]).toBe(on);
        expect(disabled.capabilities[id]).toBe(off);
        const base = from === "all" ? allAgentCapabilities() : noneAgentCapabilities();
        for (const other of AGENT_CAPABILITY_IDS) {
          if (other === id) continue;
          expect(enabled.capabilities[other]).toBe(base[other]);
        }
      }
    }
  });

  test("deployment limits: from all reports off; explicit on is refused", () => {
    const limited = { ...deployment, unavailable: { webSearch: "hosted web search is off" } };
    const all = resolve({ request: { capabilities: "all" }, deployment: limited }).config!;
    expect(all.capabilities.webSearch).toBe(false);
    expect(all.unavailable).toEqual(["webSearch"]);
    expect(
      errorCode(() =>
        resolve({
          request: { capabilities: { from: "none", webSearch: true } },
          deployment: limited,
        }),
      ),
    ).toBe("agent_capability_unavailable");
    const none = resolve({ request: { capabilities: "none" }, deployment: limited }).config!;
    expect(none.unavailable).toEqual([]);
  });

  test("goal implies goals; explicit goals:false with a goal conflicts", () => {
    const implied = resolve({ request: { capabilities: "none" }, goal: true }).config!;
    expect(implied.capabilities.goals).toBe(true);
    expect(
      errorCode(() =>
        resolve({ request: { capabilities: { from: "all", goals: false } }, goal: true }),
      ),
    ).toBe("agent_config_conflict");
  });

  test("instructions alias", () => {
    expect(resolve({ request: { instructions: "a" } }).instructions).toBe("a");
    expect(resolve({ request: { instructions: "a" }, instructions: "a" }).instructions).toBe("a");
    expect(errorCode(() => resolve({ request: { instructions: "a" }, instructions: "b" }))).toBe(
      "agent_config_conflict",
    );
    // An instructions-only agent still creates a configuration.
    expect(resolve({ request: { instructions: "a" } }).config?.from).toBe("all");
  });

  test("renderer defaults per creator", () => {
    expect(resolve({ request: {}, creator: "api" }).config!.source).toBe("deployment_default");
    expect(resolve({ request: { capabilities: "all" }, creator: "slack" }).config!.renderer).toBe(
      "markdown",
    );
    expect(
      resolve({ request: { capabilities: "all" }, creator: "scheduled" }).config!.renderer,
    ).toBe("opengeni");
    expect(resolve({ request: { renderer: "markdown" }, creator: "api" }).config!.renderer).toBe(
      "markdown",
    );
  });

  test("workspace defaults and the deployment default", () => {
    const defaults = { capabilities: { from: "none" as const, goals: true }, identity: "Acme bot" };
    const fromWorkspace = resolve({ workspace: { defaults, humanInputEnabled: true } }).config!;
    // The workspace identity is retired: a stored value is ignored.
    expect(fromWorkspace).toMatchObject({ source: "workspace_default", identity: null });
    expect(fromWorkspace.capabilities.goals).toBe(true);
    expect(fromWorkspace.capabilities.knowledge).toBe(false);
    const deploymentDefault = resolve().config!;
    expect(deploymentDefault).toMatchObject({ source: "deployment_default", from: "all" });
    // Site-auth maintenance always stays legacy.
    expect(resolve({ creator: "site_auth_maintenance" }).config).toBeNull();
    // Request capabilities override the workspace default entirely; the
    // retired workspace identity never fills in.
    const request = resolve({
      workspace: { defaults, humanInputEnabled: true },
      request: { capabilities: "all" },
    }).config!;
    expect(request.capabilities.knowledge).toBe(true);
    expect(request.identity).toBeNull();
    // An identity the request names still applies.
    expect(
      resolve({
        workspace: { defaults, humanInputEnabled: true },
        request: { identity: "Request bot" },
      }).config!.identity,
    ).toBe("Request bot");
  });

  test("legacy agentHumanInputEnabled=false maps to humanInput off unless toggled", () => {
    const off = { defaults: null, humanInputEnabled: false };
    expect(
      resolve({ workspace: off, request: { capabilities: "all" } }).config!.capabilities.humanInput,
    ).toBe(false);
    expect(
      resolve({ workspace: off, request: { capabilities: { from: "all", humanInput: true } } })
        .config!.capabilities.humanInput,
    ).toBe(true);
    // Notifications come back with it, as before they were split out.
    expect(
      resolve({ workspace: off, request: { capabilities: { from: "all", humanInput: true } } })
        .config!.capabilities.notifications,
    ).toBe(true);
  });

  test('saved requests keep their meaning: "none" with notifications and privacy facts', () => {
    const created = resolve({ request: { capabilities: "none" } }).config!.capabilities;
    expect(created.notifications).toBe(false);
    expect(created.privacyFacts).toBe(false);
    // A workspace default, explicit or behind an explicit agent without capabilities.
    const defaults = { defaults: { capabilities: "none" as const }, humanInputEnabled: true };
    for (const config of [
      resolve({ workspace: defaults }).config!,
      resolve({ workspace: defaults, request: { renderer: "markdown" } }).config!,
    ]) {
      expect(config.capabilities.notifications).toBe(true);
      expect(config.capabilities.privacyFacts).toBe(true);
    }
    // A schedule's stored request.
    const scheduled = resolve({ creator: "scheduled", request: { capabilities: "none" } }).config!;
    expect(scheduled.capabilities.notifications).toBe(true);
    expect(scheduled.capabilities.privacyFacts).toBe(true);
    // Its toggles still apply, and human input off still takes notifications with it.
    const quiet = resolve({
      creator: "scheduled",
      request: { capabilities: { from: "none", humanInput: false, privacyFacts: false } },
    }).config!.capabilities;
    expect(quiet.notifications).toBe(false);
    expect(quiet.privacyFacts).toBe(false);
    // A workspace that switched human input off keeps notifications off too.
    const off = resolve({
      creator: "scheduled",
      workspace: { defaults: null, humanInputEnabled: false },
      request: { capabilities: "none" },
    }).config!.capabilities;
    expect(off.notifications).toBe(false);
    // Turning human input back on there brings notifications with it, as before.
    const askAgain = resolve({
      creator: "scheduled",
      workspace: { defaults: null, humanInputEnabled: false },
      request: { capabilities: { from: "none", humanInput: true } },
    }).config!.capabilities;
    expect(askAgain.humanInput).toBe(true);
    expect(askAgain.notifications).toBe(true);
    // A create request under "none" does not.
    const createdAsking = resolve({
      workspace: { defaults: null, humanInputEnabled: false },
      request: { capabilities: { from: "none", humanInput: true } },
    }).config!.capabilities;
    expect(createdAsking.notifications).toBe(false);
  });

  test("children inherit and may only narrow", () => {
    const parentConfig = resolve({
      request: { capabilities: { from: "all", knowledge: false }, identity: "P" },
    }).config!;
    const parent = { kind: "configured" as const, config: parentConfig };
    const inherited = resolve({ parent }).config!;
    expect(inherited).toEqual({ ...parentConfig, source: "inherited" });
    const narrowed = resolve({
      parent,
      request: { capabilities: { from: "all", goals: false } },
    }).config!;
    expect(narrowed.capabilities.goals).toBe(false);
    expect(narrowed.capabilities.knowledge).toBe(false);
    expect(narrowed.identity).toBe("P");
    expect(
      errorCode(() =>
        resolve({ parent, request: { capabilities: { from: "all", knowledge: true } } }),
      ),
    ).toBe("agent_config_widening");
    // none for a child keeps only essentials the parent also has.
    const skillsOffParent = {
      kind: "configured" as const,
      config: resolve({ request: { capabilities: { from: "none", skills: false } } }).config!,
    };
    expect(
      resolve({ parent: skillsOffParent, request: { capabilities: "none" } }).config!.capabilities
        .skills,
    ).toBe(false);
    // A child goal needs goals on the parent.
    const noGoalsParent = {
      kind: "configured" as const,
      config: resolve({ request: { capabilities: "none" } }).config!,
    };
    expect(errorCode(() => resolve({ parent: noGoalsParent, goal: true }))).toBe(
      "agent_config_widening",
    );
  });

  test("children of legacy parents stay legacy unless they ask", () => {
    const legacy = {
      kind: "legacy" as const,
      ceiling: { ...allAgentCapabilities(), schedules: false },
    };
    expect(resolve({ parent: legacy }).config).toBeNull();
    const child = resolve({
      parent: legacy,
      request: { capabilities: { from: "all", media: false } },
    }).config!;
    expect(child.capabilities.schedules).toBe(false);
    expect(child.capabilities.media).toBe(false);
    expect(
      errorCode(() =>
        resolve({ parent: legacy, request: { capabilities: { from: "none", schedules: true } } }),
      ),
    ).toBe("agent_config_widening");
  });

  test("resolved configs round-trip their schema", () => {
    const config = resolve({
      request: { capabilities: { from: "none", skills: "manage" } },
    }).config!;
    expect(ResolvedAgentConfig.parse(JSON.parse(JSON.stringify(config)))).toEqual(config);
  });
});

describe("write-through", () => {
  const all = resolve({ request: { capabilities: "all" } }).config!;
  const none = resolve({ request: { capabilities: "none" } }).config!;

  test('"all" reproduces the creator baseline exactly', () => {
    for (const baseline of [
      [...DEFAULT_FIRST_PARTY_MCP_TOOLS],
      [...FIRST_PARTY_MCP_TOOL_NAMES],
      ["goal_set", "slack_bot_search"] as const,
      [],
    ]) {
      expect(agentConfigFirstPartyMcpTools(all, baseline)).toEqual([...baseline]);
    }
    const tools: ToolRef[] = [
      { kind: "mcp", id: "opengeni" },
      { kind: "mcp", id: "files", optional: true },
      { kind: "mcp", id: "docs", optional: true },
      { kind: "mcp", id: "github", optional: true },
    ];
    const policy = { mode: "workspace_default" as const, inheritedFromSessionId: null };
    expect(
      agentConfigToolRefs({ config: all, tools, toolPolicy: policy, productServerIds: new Set() }),
    ).toEqual({ tools, toolPolicy: policy });
  });

  test('"none" keeps runtime mechanics; notifications are their own capability', () => {
    // "none" still lets the agent ask the person (request_human_input), but
    // phone notifications, calls and inbox tidying are switched on separately.
    // Derived tools stay in the stored selection; the turn gate decides them.
    expect(
      agentConfigFirstPartyMcpTools(none, DEFAULT_FIRST_PARTY_MCP_TOOLS).sort() as string[],
    ).toEqual(
      [
        "capability_authorization_request",
        "command_read",
        "command_wait",
        "set_session_title",
        "wait_for_input",
      ].sort(),
    );
  });

  test("each capability keeps exactly its tools", () => {
    for (const id of AGENT_CAPABILITY_IDS) {
      if (id === "skills") continue;
      const config = resolve({ request: { capabilities: { from: "none", [id]: true } } }).config!;
      const kept = agentConfigFirstPartyMcpTools(config, FIRST_PARTY_MCP_TOOL_NAMES);
      for (const tool of FIRST_PARTY_MCP_TOOL_NAMES) {
        const owner = FIRST_PARTY_MCP_TOOL_CAPABILITIES[tool];
        const expected =
          owner === "runtime" ||
          owner === "sandbox" ||
          owner === id ||
          agentCapabilityEnabled(noneAgentCapabilities(), owner);
        expect({ tool, kept: kept.includes(tool) }).toEqual({ tool, kept: expected });
      }
    }
  });

  test("explicit legacy selections must not contradict capabilities", () => {
    expect(errorCode(() => agentConfigFirstPartyMcpTools(none, ["goal_set"], ["goal_set"]))).toBe(
      "agent_config_conflict",
    );
    expect(agentConfigFirstPartyMcpTools(none, ["wait_for_input"], ["wait_for_input"])).toEqual([
      "wait_for_input",
    ]);
  });

  test("deployment-unavailable capabilities never rewrite the stored selection", () => {
    const limits = agentConfigDeploymentLimitsFromAllowlist(
      FIRST_PARTY_MCP_TOOL_NAMES.filter(
        (tool) =>
          !tool.startsWith("browser_") &&
          !tool.startsWith("computer_") &&
          !tool.startsWith("interaction_") &&
          !tool.startsWith("excel_"),
      ),
    );
    expect(Object.keys(limits.unavailable)).toEqual(["browser"]);
    const config = resolve({
      request: { capabilities: "all" },
      deployment: { ...deployment, ...limits },
    }).config!;
    expect(config.capabilities.browser).toBe(false);
    expect(agentConfigFirstPartyMcpTools(config, DEFAULT_FIRST_PARTY_MCP_TOOLS)).toEqual([
      ...DEFAULT_FIRST_PARTY_MCP_TOOLS,
    ]);
  });

  test("tool refs follow workspaceFiles, knowledge and workspaceConnectors", () => {
    const tools: ToolRef[] = [
      { kind: "mcp", id: "opengeni" },
      { kind: "mcp", id: "files", optional: true },
      { kind: "mcp", id: "docs", optional: true },
      { kind: "mcp", id: "github", optional: true },
      { kind: "mcp", id: "acme" },
    ];
    const workspaceDefault = { mode: "workspace_default" as const, inheritedFromSessionId: null };
    const filesOff = resolve({
      request: { capabilities: { from: "all", workspaceFiles: false, knowledge: false } },
    }).config!;
    expect(
      agentConfigToolRefs({
        config: filesOff,
        tools,
        toolPolicy: workspaceDefault,
        productServerIds: new Set(["acme"]),
      }),
    ).toEqual({
      tools: tools.filter((tool) => tool.id !== "files" && tool.id !== "docs"),
      toolPolicy: { ...workspaceDefault, excludedMcpServerIds: ["docs", "files"] },
    });
    expect(
      agentConfigToolRefs({
        config: none,
        tools,
        toolPolicy: workspaceDefault,
        productServerIds: new Set(["acme"]),
      }),
    ).toEqual({
      tools: [
        { kind: "mcp", id: "opengeni" },
        { kind: "mcp", id: "acme", eager: true },
      ],
      toolPolicy: { mode: "explicit", inheritedFromSessionId: null },
    });
    expect(
      errorCode(() =>
        agentConfigToolRefs({
          config: none,
          tools,
          toolPolicy: { mode: "explicit", inheritedFromSessionId: null },
          productServerIds: new Set(["acme"]),
          explicitServerIds: new Set(["files"]),
        }),
      ),
    ).toBe("agent_config_conflict");
  });

  test("none product tools default upfront without overriding explicit search visibility", () => {
    const refs: ToolRef[] = [
      { kind: "mcp", id: "acme" },
      { kind: "mcp", id: "explicit-search", eager: false },
    ];
    const input = {
      tools: refs,
      toolPolicy: { mode: "explicit" as const, inheritedFromSessionId: null },
      productServerIds: new Set(refs.map((ref) => ref.id)),
    };
    expect(agentConfigToolRefs({ ...input, config: none }).tools).toEqual([
      { kind: "mcp", id: "acme", eager: true },
      refs[1]!,
    ]);
    expect(agentConfigToolRefs({ ...input, config: all }).tools).toEqual(refs);
  });
});

describe("mid-session update", () => {
  const legacyCeiling = legacyEffectiveAgentCapabilities({
    firstPartyMcpTools: DEFAULT_FIRST_PARTY_MCP_TOOLS,
    tools: [{ kind: "mcp", id: "opengeni" }],
    toolPolicy: { mode: "explicit", inheritedFromSessionId: null },
    humanInputEnabled: true,
  });

  test("legacy sessions convert from their current effective state", () => {
    const converted = resolveAgentConfigUpdate({
      current: null,
      legacyCeiling,
      request: { identity: "Helper" },
      deployment,
      onlyNarrow: false,
      goal: false,
    });
    expect(converted.source).toBe("legacy_conversion");
    expect(converted.capabilities).toEqual(legacyCeiling);
    expect(converted.capabilities.workspaceFiles).toBe(false);
    expect(converted.identity).toBe("Helper");
  });

  test("agents may only narrow", () => {
    const current = resolve({ request: { capabilities: "none" } }).config!;
    expect(
      errorCode(() =>
        resolveAgentConfigUpdate({
          current,
          legacyCeiling,
          request: { capabilities: { from: "none", goals: true } },
          deployment,
          onlyNarrow: true,
          goal: false,
        }),
      ),
    ).toBe("agent_config_widening");
    // "all" by an agent clamps to what it already holds.
    const clamped = resolveAgentConfigUpdate({
      current,
      legacyCeiling,
      request: { capabilities: "all" },
      deployment,
      onlyNarrow: true,
      goal: false,
    });
    expect(clamped.capabilities).toEqual(current.capabilities);
    // A human may widen.
    const widened = resolveAgentConfigUpdate({
      current,
      legacyCeiling,
      request: { capabilities: { from: "none", goals: true } },
      deployment,
      onlyNarrow: false,
      goal: false,
    });
    expect(widened.capabilities.goals).toBe(true);
    expect(widened.source).toBe("request");
    expect(
      agentConfigAddedFirstPartyMcpTools(
        current.capabilities,
        widened,
        DEFAULT_FIRST_PARTY_MCP_TOOLS,
      ).sort(),
    ).toEqual(
      DEFAULT_FIRST_PARTY_MCP_TOOLS.filter(
        (tool) =>
          tool.startsWith("goal_") ||
          tool.startsWith("session_links_") ||
          tool === "set_waiting_on",
      ).sort(),
    );
  });

  test("omitted fields keep current values and admission is enforced", () => {
    const current = resolve({
      request: { capabilities: "none", identity: "A", renderer: "markdown" },
    }).config!;
    const next = resolveAgentConfigUpdate({
      current,
      legacyCeiling,
      request: { identity: "B" },
      deployment,
      onlyNarrow: false,
      goal: false,
    });
    expect(next).toMatchObject({
      identity: "B",
      renderer: "markdown",
      capabilities: current.capabilities,
    });
  });

  test("title instructions are set, kept when omitted, and cleared with null", () => {
    const current = resolve({
      request: { titleInstructions: "Write titles in Norwegian." },
    }).config!;
    const kept = resolveAgentConfigUpdate({
      current,
      legacyCeiling,
      request: { identity: "B" },
      deployment,
      onlyNarrow: false,
      goal: false,
    });
    expect(kept.titleInstructions).toBe("Write titles in Norwegian.");
    const changed = resolveAgentConfigUpdate({
      current,
      legacyCeiling,
      request: { titleInstructions: "Write titles in Swedish." },
      deployment,
      onlyNarrow: false,
      goal: false,
    });
    expect(changed.titleInstructions).toBe("Write titles in Swedish.");
    const cleared = resolveAgentConfigUpdate({
      current,
      legacyCeiling,
      request: { titleInstructions: null },
      deployment,
      onlyNarrow: false,
      goal: false,
    });
    expect("titleInstructions" in cleared).toBe(false);
  });
});

describe("title instructions", () => {
  test("a request sets them; without them the resolved config is unchanged", () => {
    const plain = resolve({ request: { identity: "Acme" } }).config!;
    expect("titleInstructions" in plain).toBe(false);
    const titled = resolve({
      request: AgentConfigRequest.parse({
        identity: "Acme",
        titleInstructions:
          "  If the messages have no clear language, write the title in Norwegian bokmål.  ",
      }),
    }).config!;
    expect(titled).toEqual({
      ...plain,
      titleInstructions:
        "If the messages have no clear language, write the title in Norwegian bokmål.",
    });
    expect(ResolvedAgentConfig.parse(titled)).toEqual(titled);
    // Otherwise it resolves like any agent request that names no capabilities.
    const onlyTitles = resolve({ request: { titleInstructions: "Short titles." } }).config!;
    const { titleInstructions, ...rest } = onlyTitles;
    expect(titleInstructions).toBe("Short titles.");
    expect(rest).toEqual(resolve({ request: { renderer: "opengeni" } }).config!);
  });

  test("children inherit them and may replace or clear them", () => {
    const parent = {
      kind: "configured" as const,
      config: resolve({ request: { titleInstructions: "Parent titles." } }).config!,
    };
    expect(resolve({ parent }).config!.titleInstructions).toBe("Parent titles.");
    expect(resolve({ parent, request: { capabilities: "none" } }).config!.titleInstructions).toBe(
      "Parent titles.",
    );
    expect(
      resolve({ parent, request: { titleInstructions: "Child titles." } }).config!
        .titleInstructions,
    ).toBe("Child titles.");
    expect(
      "titleInstructions" in resolve({ parent, request: { titleInstructions: null } }).config!,
    ).toBe(false);
  });

  test("the request field is bounded like an identity", () => {
    expect(AgentConfigRequest.parse({ titleInstructions: "x".repeat(8000) })).toEqual({
      titleInstructions: "x".repeat(8000),
    });
    expect(() => AgentConfigRequest.parse({ titleInstructions: "x".repeat(8001) })).toThrow();
    expect(() => AgentConfigRequest.parse({ titleInstructions: "  " })).toThrow();
  });
});

describe("readChats", () => {
  const chatApp = { capabilities: { from: "all", subagents: false } } as const;
  const SESSION_TOOLS = FIRST_PARTY_MCP_TOOL_NAMES.filter(
    (name) => FIRST_PARTY_MCP_TOOL_CAPABILITIES[name] === "subagents",
  );

  test("is off unless a request sets it, and never implied by all", () => {
    for (const request of [undefined, { capabilities: "all" as const }, chatApp])
      expect(resolve({ request }).config).not.toHaveProperty("readChats");
    const off = resolve({ request: { ...chatApp, readChats: false } }).config!;
    expect(off).toEqual(resolve({ request: chatApp }).config!);
    const on = resolve({ request: { ...chatApp, readChats: true } }).config!;
    expect(on).toEqual({ ...off, readChats: true });
    expect(ResolvedAgentConfig.parse(on)).toEqual(on);
    expect(() => WorkspaceAgentDefaults.parse({ readChats: true })).toThrow();
  });

  test("offers the two reading tools and no other session tool", () => {
    const off = resolve({ request: chatApp }).config!;
    const on = resolve({ request: { ...chatApp, readChats: true } }).config!;
    const select = (config: typeof on, explicit?: FirstPartyMcpToolName[]) =>
      agentConfigFirstPartyMcpTools(config, FIRST_PARTY_MCP_TOOL_NAMES, explicit);
    const readers: FirstPartyMcpToolName[] = ["session_events", "sessions_list"];
    expect(
      select(on)
        .filter((name) => !select(off).includes(name))
        .sort(),
    ).toEqual(readers);
    expect(select(off).filter((name) => !select(on).includes(name))).toEqual([]);
    for (const [config, expected] of [
      [off, []],
      [on, readers],
    ] as const) {
      const families = resolveAgentToolFamilies(config);
      expect(SESSION_TOOLS.filter((name) => families.allowsFirstPartyTool(name)).sort()).toEqual([
        ...expected,
      ]);
    }
    expect(select(on, ["sessions_list"])).toContain("sessions_list");
    expect(errorCode(() => select(off, ["sessions_list"]))).toBe("agent_config_conflict");
    expect(errorCode(() => select(on, ["session_get"]))).toBe("agent_config_conflict");
    // Turning it on for an existing session adds exactly those two.
    expect(
      agentConfigAddedFirstPartyMcpTools(off.capabilities, on, FIRST_PARTY_MCP_TOOL_NAMES).sort(),
    ).toEqual(readers);
  });

  test("is refused with the session tools, at creation and on updates either way", () => {
    expect(errorCode(() => resolve({ request: { capabilities: "all", readChats: true } }))).toBe(
      "agent_config_conflict",
    );
    const reader = resolve({ request: { ...chatApp, readChats: true } }).config!;
    const helper = resolve({ request: { capabilities: "all" } }).config!;
    const update = (current: typeof reader, request: AgentConfigRequest) =>
      resolveAgentConfigUpdate({
        current,
        legacyCeiling: current.capabilities,
        request,
        deployment,
        onlyNarrow: false,
        goal: false,
      });
    expect(errorCode(() => update(helper, { readChats: true }))).toBe("agent_config_conflict");
    expect(errorCode(() => update(reader, { capabilities: "all" }))).toBe("agent_config_conflict");
    expect(update(helper, { ...chatApp, readChats: true })).toEqual(reader);
    expect(update(reader, { capabilities: "all", readChats: false })).toEqual(helper);
  });

  test("children never have it", () => {
    const parent = (request: AgentConfigRequest) => ({
      kind: "configured" as const,
      config: resolve({ request }).config!,
    });
    const reader = parent({ ...chatApp, readChats: true });
    for (const request of [undefined, {}, { capabilities: "none" as const }])
      expect(resolve({ parent: reader, request }).config).not.toHaveProperty("readChats");
    for (const from of [reader, parent({ capabilities: "all" })])
      expect(
        errorCode(() => resolve({ parent: from, request: { ...chatApp, readChats: true } })),
      ).toBe("agent_config_widening");
  });

  test("a person may turn it on later; an agent may not, nor for a child", () => {
    const current = resolve({ request: chatApp }).config!;
    const update = (overrides: Partial<Parameters<typeof resolveAgentConfigUpdate>[0]>) =>
      resolveAgentConfigUpdate({
        current,
        legacyCeiling: current.capabilities,
        request: { readChats: true },
        deployment,
        onlyNarrow: false,
        goal: false,
        ...overrides,
      });
    const on = update({});
    expect(on).toEqual({ ...current, readChats: true });
    expect(update({ current: on, request: { identity: "Acme" } }).readChats).toBe(true);
    expect(update({ current: on, request: { readChats: false }, onlyNarrow: true })).toEqual(
      current,
    );
    expect(errorCode(() => update({ onlyNarrow: true }))).toBe("agent_config_widening");
    const parentCeiling = allAgentCapabilities();
    expect(errorCode(() => update({ parentCeiling }))).toBe("agent_config_widening");
  });
});

describe("workspace defaults helpers", () => {
  test("lenient read, legacy identity mapping", () => {
    expect(
      resolveWorkspaceAgentDefaults({ sessionAgentDefaults: { capabilities: "none" } }),
    ).toEqual({
      capabilities: "none",
    });
    // A value from a newer release is ignored rather than failing the bag.
    expect(resolveWorkspaceAgentDefaults({ sessionAgentDefaults: { future: 1 } })).toBeNull();
    expect(resolveWorkspaceDefaultAgentIdentity({}, "You are Acme. {{core}}")).toEqual({
      identity: "You are Acme.",
      source: "legacy_agent_instructions",
    });
    expect(
      resolveWorkspaceDefaultAgentIdentity(
        { sessionAgentDefaults: { identity: "Explicit" } },
        "Legacy",
      ),
    ).toEqual({ identity: "Explicit", source: "explicit" });
    expect(resolveWorkspaceDefaultAgentIdentity({}, null)).toEqual({
      identity: null,
      source: null,
    });
  });
});

describe("effective tools projection", () => {
  test("unresolved media never advertises guessed adapter names or claims unavailable", () => {
    const config = resolve({ request: { capabilities: { from: "none", media: true } } }).config!;
    const projection = projectAgentEffectiveTools({
      config,
      firstPartyMcpTools: [],
      mcpServerIds: [],
      productServerIds: new Set(),
      hostedToolNames: ["image_generation"],
      runtimeToolNames: ["generate_image", "generate_video"],
      environment: { media: true },
    });
    expect(projection.tools).toEqual([]);
    expect(projection.mediaToolsKnown).toBe(false);
    expect(projection.capabilities.media).toBe(true);
    expect(projection.unavailable).not.toContain("media");
    expect(resolveAgentMediaToolSurface(config, { image: null, video: false })).toEqual({
      toolsKnown: true,
      hosted: [],
      runtime: [],
    });
  });

  test("media snapshot cannot select both image transports or bypass the capability ceiling", () => {
    const enabled = resolve({ request: { capabilities: "all" } }).config!;
    const disabled = resolve({ request: { capabilities: "none" } }).config!;
    for (const image of ["native_hosted", "provider_adapter"] as const) {
      const projection = projectAgentEffectiveTools({
        config: enabled,
        firstPartyMcpTools: [],
        mcpServerIds: [],
        productServerIds: new Set(),
        mediaAttachment: { image, video: true },
        hostedToolNames: ["image_generation"],
        runtimeToolNames: ["generate_image", "generate_video", "get_video_generation_capabilities"],
      });
      const names = projection.tools.map((tool) => tool.name);
      expect(names.includes("image_generation")).toBe(image === "native_hosted");
      expect(names.includes("generate_image")).toBe(image === "provider_adapter");
      expect(names.filter((name) => name === "generate_video")).toHaveLength(1);
      expect(resolveAgentMediaToolSurface(disabled, { image, video: true })).toEqual({
        toolsKnown: true,
        hosted: [],
        runtime: [],
      });
    }
  });
  test("unknown workspace connectors cannot bypass none but explicit product tools survive", () => {
    const config = resolve({ request: { capabilities: "none" } }).config!;
    const families = resolveAgentToolFamilies(config, { productServerIds: new Set(["acme"]) });
    expect(families.allowsMcpServer("stale-workspace-connector")).toBe(false);
    expect(families.allowsMcpServer("acme")).toBe(true);
    expect(families.allowsMcpServer("files")).toBe(false);
    expect(resolveAgentToolFamilies(null).allowsMcpServer("stale-workspace-connector")).toBe(true);
    expect(families.firstPartyTools([])).toEqual([
      "wait_for_input",
      "command_read",
      "command_wait",
    ]);
  });
  test("background-command tools follow attached compute for every session", () => {
    const none = resolve({ request: { capabilities: "none" } }).config!;
    const all = resolve({ request: { capabilities: "all" } }).config!;
    const selection = ["wait_for_input", "command_read", "command_wait", "goal_set"] as const;
    for (const config of [none, all, null]) {
      const detached = resolveAgentToolFamilies(config, { sandboxAttached: false });
      const attached = resolveAgentToolFamilies(config, { sandboxAttached: true });
      expect(detached.firstPartyTools(selection)).not.toContain("command_read");
      expect(detached.firstPartyTools(selection)).not.toContain("command_wait");
      // Without compute, a "none" agent has nothing that could resume a wait.
      expect(detached.firstPartyTools(selection).includes("wait_for_input")).toBe(config !== none);
      expect(detached.allowsFirstPartyTool("command_wait")).toBe(false);
      expect(detached.allowsFirstPartyTool("wait_for_input")).toBe(config !== none);
      expect(attached.firstPartyTools(selection)).toContain("command_read");
      expect(attached.firstPartyTools(selection)).toContain("command_wait");
      expect(attached.allowsFirstPartyTool("command_read")).toBe(true);
    }
    // A "none" agent still gets them as mechanics once compute is attached.
    expect(resolveAgentToolFamilies(none, { sandboxAttached: true }).firstPartyTools([])).toEqual([
      "wait_for_input",
      "command_read",
      "command_wait",
    ]);
    expect(resolveAgentToolFamilies(none, { sandboxAttached: false }).firstPartyTools([])).toEqual(
      [],
    );
    const projection = projectAgentEffectiveTools({
      config: none,
      firstPartyMcpTools: ["wait_for_input", "command_read", "command_wait"],
      mcpServerIds: ["opengeni"],
      productServerIds: new Set(),
      environment: { sandboxAttached: false },
    });
    expect(projection.tools.map((tool) => tool.name)).toEqual([]);
    const withSandbox = projectAgentEffectiveTools({
      config: none,
      firstPartyMcpTools: ["wait_for_input", "command_read"],
      mcpServerIds: ["opengeni"],
      productServerIds: new Set(),
      environment: { sandboxAttached: true },
    });
    expect(withSandbox.tools.find((tool) => tool.name === "opengeni__command_read")).toMatchObject({
      capability: "sandbox",
      source: "first_party",
    });
  });
  test("goal_resume is offered with the other goal tools, whatever the session's goal", () => {
    const all = resolve({ request: { capabilities: "all" } }).config!;
    const selection = ["goal_set", "goal_update", "goal_resume", "goal_pause"] as const;
    // A session's first goal must not change the tool list or the system
    // prompt under earlier requests, so the tool never follows goal state.
    for (const config of [all, null]) {
      expect(
        resolveAgentToolFamilies(config, {})
          .firstPartyTools(selection)
          .filter((name) => name.startsWith("goal_")),
      ).toEqual([...selection]);
    }
  });
  test("lists capability tools and classifies servers", () => {
    const config = resolve({ request: { capabilities: { from: "none", media: true } } }).config!;
    const projection = projectAgentEffectiveTools({
      config,
      firstPartyMcpTools: ["wait_for_input"],
      mcpServerIds: ["opengeni", "acme", "github"],
      productServerIds: new Set(["acme"]),
      environment: { hasSkills: true },
      mediaAttachment: { image: "provider_adapter", video: true },
      runtimeToolNames: [
        "request_human_input",
        "skill_read",
        "generate_image",
        "generate_video",
        "get_video_generation_capabilities",
      ],
      upfrontToolNames: new Set(["request_human_input", "skill_read"]),
    });
    expect(projection.tools.map((tool) => tool.name)).toEqual([
      "opengeni__wait_for_input",
      "request_human_input",
      "skill_read",
      "generate_image",
      "generate_video",
      "get_video_generation_capabilities",
    ]);
    expect(projection.tools.find((tool) => tool.name === "skill_read")?.visibility).toBe("upfront");
    expect(projection.tools.find((tool) => tool.name === "generate_video")?.visibility).toBe(
      "search",
    );
    expect(projection.mcpServers).toEqual([
      { id: "acme", capability: "product", toolsKnown: false },
      { id: "opengeni", capability: "runtime", toolsKnown: true },
    ]);
  });
});
