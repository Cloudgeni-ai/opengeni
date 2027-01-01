import { describe, expect, mock, test } from "bun:test";
import {
  AUTOMATIC_SESSION_TITLE_FALLBACK,
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  resolveAgentConfig,
} from "@opengeni/contracts";
import {
  claudeProviderId,
  DEFAULT_OPENROUTER_MODEL_ID,
  OPENGENI_OPENROUTER_MODELS,
  ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX,
  WORKSPACE_OPENROUTER_MODEL_ID_PREFIX,
  withClaudeConnectionCatalog,
  withClaudeConnectionCredential,
  withCodexCatalogProvider,
  withOrganizationOpenRouterCredential,
  withWorkspaceOpenRouterCredential,
} from "@opengeni/config";
import { resolveTurnModel } from "@opengeni/runtime";
import { testSettings } from "@opengeni/testing/settings";

import {
  CLAUDE_SESSION_TITLE_UPSTREAM_MODEL_ID,
  CODEX_SESSION_TITLE_MODEL_ID,
  createSessionTitleAttemptToolDefinition,
  routeAllowsSessionTitleRequests,
  SESSION_TITLE_MODEL_TOOL_NAME,
  sessionTitleGenerationOptions,
  sessionTitleReasoningEffort,
  sessionTitleRoute,
  sessionTitleToolPlan,
  sessionTitlePromptFor,
  shouldRequestMissingSessionTitle,
  startParallelSessionTitleGeneration,
  sessionTitleTimeoutMs,
} from "../src/activities/agent-turn/session-title";

const minimalAgentConfig = resolveAgentConfig({
  creator: "api",
  request: { capabilities: { from: "none" } },
  deployment: { unavailable: {} },
  workspace: { defaults: null, humanInputEnabled: true },
  goal: false,
}).config!;

describe("sessionTitlePromptFor", () => {
  test("the first turn titles from the first message, as before", () => {
    expect(
      sessionTitlePromptFor("Fix the login bug", { source: "user", prompt: "Fix the login bug" }),
    ).toBe("Fix the login bug");
    // A first turn whose message wraps the first message adds nothing.
    expect(
      sessionTitlePromptFor("Fix the login bug", {
        source: "user",
        prompt: "[Attached: log.txt]\nFix the login bug",
      }),
    ).toBe("Fix the login bug");
  });

  test("a later turn of an untitled session adds its own message after the first", () => {
    for (const source of ["user", "api"] as const) {
      expect(
        sessionTitlePromptFor("hei hei", {
          source,
          prompt: "Kan du lage et tilbud på et nytt bad?",
        }),
      ).toBe("hei hei\n\nKan du lage et tilbud på et nytt bad?");
    }
  });

  test("a session without a first message titles from the turn's message", () => {
    expect(
      sessionTitlePromptFor("", { source: "user", prompt: "Summarize the quarterly report" }),
    ).toBe("Summarize the quarterly report");
    expect(sessionTitlePromptFor("Plan the release", { source: "user", prompt: "  " })).toBe(
      "Plan the release",
    );
  });

  test("a turn started by a session update or a goal adds nothing", () => {
    const prompt = "Process the delivered internal session updates.";
    for (const source of ["system", "goal"] as const) {
      expect(sessionTitlePromptFor("hei hei", { source, prompt })).toBe("hei hei");
      expect(sessionTitlePromptFor("Check the backups", { source, prompt })).toBe(
        "Check the backups",
      );
      expect(sessionTitlePromptFor("", { source, prompt })).toBe("");
    }
  });
});

describe("shouldRequestMissingSessionTitle", () => {
  test("configured sessions title without opting into the first-party title tool", () => {
    expect(
      shouldRequestMissingSessionTitle({
        title: AUTOMATIC_SESSION_TITLE_FALLBACK,
        titleSource: "agent",
        agentConfig: minimalAgentConfig,
        firstPartyMcpTools: [],
        firstPartyMcpPermissions: null,
      }),
    ).toBe(true);
    for (const firstPartyMcpPermissions of [[], ["sessions:read"]] as const) {
      expect(
        shouldRequestMissingSessionTitle({
          title: null,
          titleSource: null,
          agentConfig: minimalAgentConfig,
          firstPartyMcpTools: [],
          firstPartyMcpPermissions,
        }),
      ).toBe(false);
    }
    for (const [title, titleSource] of [
      ["Human title", "user"],
      [AUTOMATIC_SESSION_TITLE_FALLBACK, "user"],
      ["Semantic agent title", "agent"],
    ] as const) {
      expect(
        shouldRequestMissingSessionTitle({
          title,
          titleSource,
          agentConfig: minimalAgentConfig,
          firstPartyMcpTools: [],
          firstPartyMcpPermissions: null,
        }),
      ).toBe(false);
    }
  });

  test("explicit null config preserves the legacy selected-tool admission exactly", () => {
    for (const firstPartyMcpTools of [[], ["set_session_title"]] as const) {
      const input = {
        title: null,
        titleSource: null,
        firstPartyMcpTools,
        firstPartyMcpPermissions: null,
      };
      expect(shouldRequestMissingSessionTitle({ ...input, agentConfig: null })).toBe(
        shouldRequestMissingSessionTitle(input),
      );
    }
  });

  test("an empty linked permission ceiling cannot promote or generate a title", () => {
    const shouldRequestTitle = shouldRequestMissingSessionTitle({
      title: null,
      titleSource: null,
      firstPartyMcpTools: ["set_session_title"],
      firstPartyMcpPermissions: [],
    });
    expect(shouldRequestTitle).toBe(false);
    for (const parallelGenerationAvailable of [true, false]) {
      expect(
        sessionTitleToolPlan({
          tools: [{ kind: "mcp", id: "opengeni" }],
          selectedFirstPartyMcpTools: ["set_session_title"],
          shouldRequestTitle,
          parallelGenerationAvailable,
          routeAllowsTitleRequests: true,
        }),
      ).toMatchObject({ promoteTitleTool: false, generateTitleInParallel: false });
    }
  });
  test("requests semantic titling while the durable title is absent or still the fallback", () => {
    expect(
      shouldRequestMissingSessionTitle({
        title: null,
        titleSource: null,
        firstPartyMcpTools: ["set_session_title"],
        firstPartyMcpPermissions: [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS],
      }),
    ).toBe(true);
    expect(
      shouldRequestMissingSessionTitle({
        title: AUTOMATIC_SESSION_TITLE_FALLBACK,
        titleSource: "agent",
        firstPartyMcpTools: ["set_session_title"],
        firstPartyMcpPermissions: [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS],
      }),
    ).toBe(true);
  });

  test("does not advertise an unavailable, unauthorized, or human-locked title tool", () => {
    expect(
      shouldRequestMissingSessionTitle({
        title: null,
        titleSource: null,
        firstPartyMcpTools: [],
        firstPartyMcpPermissions: [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS],
      }),
    ).toBe(false);
    expect(
      shouldRequestMissingSessionTitle({
        title: null,
        titleSource: null,
        firstPartyMcpTools: ["set_session_title"],
        firstPartyMcpPermissions: ["sessions:read"],
      }),
    ).toBe(false);
    expect(
      shouldRequestMissingSessionTitle({
        title: "Human title",
        titleSource: "user",
        firstPartyMcpTools: ["set_session_title"],
        firstPartyMcpPermissions: [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS],
      }),
    ).toBe(false);
    expect(
      shouldRequestMissingSessionTitle({
        title: AUTOMATIC_SESSION_TITLE_FALLBACK,
        titleSource: "user",
        firstPartyMcpTools: ["set_session_title"],
        firstPartyMcpPermissions: [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS],
      }),
    ).toBe(false);
    expect(
      shouldRequestMissingSessionTitle({
        title: "Semantic agent title",
        titleSource: "agent",
        firstPartyMcpTools: ["set_session_title"],
        firstPartyMcpPermissions: [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS],
      }),
    ).toBe(false);
  });
});

describe("sessionTitleToolPlan", () => {
  test("configured titling is runtime-owned without a selected tool or MCP carrier", () => {
    for (const parallelGenerationAvailable of [true, false]) {
      expect(
        sessionTitleToolPlan({
          tools: [],
          agentConfig: minimalAgentConfig,
          selectedFirstPartyMcpTools: [],
          shouldRequestTitle: true,
          parallelGenerationAvailable,
          routeAllowsTitleRequests: true,
        }),
      ).toEqual({
        promoteTitleTool: !parallelGenerationAvailable,
        generateTitleInParallel: parallelGenerationAvailable,
        remoteFirstPartyMcpTools: [],
        preparationIndependentToolNames: parallelGenerationAvailable
          ? []
          : [SESSION_TITLE_MODEL_TOOL_NAME],
      });
    }
  });

  test("configured titling still respects the provider route and missing-title decision", () => {
    for (const [shouldRequestTitle, routeAllowsTitleRequests] of [
      [true, false],
      [false, true],
    ] as const) {
      expect(
        sessionTitleToolPlan({
          tools: [],
          agentConfig: minimalAgentConfig,
          selectedFirstPartyMcpTools: [],
          shouldRequestTitle,
          parallelGenerationAvailable: true,
          routeAllowsTitleRequests,
        }),
      ).toMatchObject({
        promoteTitleTool: false,
        generateTitleInParallel: false,
        remoteFirstPartyMcpTools: [],
        preparationIndependentToolNames: [],
      });
    }
  });

  test("explicit null config preserves the legacy carrier and disclosure plan exactly", () => {
    for (const tools of [[], [{ kind: "mcp", id: "opengeni" }]] as const) {
      for (const parallelGenerationAvailable of [true, false]) {
        const input = {
          tools,
          selectedFirstPartyMcpTools: ["set_session_title", "goal_set"] as const,
          shouldRequestTitle: true,
          parallelGenerationAvailable,
          routeAllowsTitleRequests: true,
        };
        expect(sessionTitleToolPlan({ ...input, agentConfig: null })).toEqual(
          sessionTitleToolPlan(input),
        );
      }
    }
  });

  test("removes automatic titling from the agent loop when parallel generation is available", () => {
    const tools = [
      { kind: "mcp" as const, id: "opengeni" },
      { kind: "mcp" as const, id: "connector", optional: true },
    ];
    expect(
      sessionTitleToolPlan({
        tools,
        selectedFirstPartyMcpTools: ["set_session_title", "goal_set"],
        shouldRequestTitle: true,
        parallelGenerationAvailable: true,
        routeAllowsTitleRequests: true,
      }),
    ).toEqual({
      promoteTitleTool: false,
      generateTitleInParallel: true,
      remoteFirstPartyMcpTools: ["goal_set"],
      preparationIndependentToolNames: [],
    });
    expect(tools).toEqual([
      { kind: "mcp", id: "opengeni" },
      { kind: "mcp", id: "connector", optional: true },
    ]);
  });

  test("retains the serialized local-tool fallback for custom runtimes", () => {
    expect(
      sessionTitleToolPlan({
        tools: [{ kind: "mcp", id: "opengeni" }],
        selectedFirstPartyMcpTools: ["set_session_title", "goal_set"],
        shouldRequestTitle: true,
        parallelGenerationAvailable: false,
        routeAllowsTitleRequests: true,
      }),
    ).toEqual({
      promoteTitleTool: true,
      generateTitleInParallel: false,
      remoteFirstPartyMcpTools: ["goal_set"],
      preparationIndependentToolNames: [SESSION_TITLE_MODEL_TOOL_NAME],
    });
  });

  test("does not grant a missing carrier or change titled-session disclosure", () => {
    expect(
      sessionTitleToolPlan({
        tools: [{ kind: "mcp", id: "connector" }],
        selectedFirstPartyMcpTools: ["set_session_title", "goal_set"],
        shouldRequestTitle: true,
        parallelGenerationAvailable: true,
        routeAllowsTitleRequests: true,
      }),
    ).toEqual({
      promoteTitleTool: false,
      generateTitleInParallel: false,
      remoteFirstPartyMcpTools: ["set_session_title", "goal_set"],
      preparationIndependentToolNames: [],
    });

    expect(
      sessionTitleToolPlan({
        tools: [{ kind: "mcp", id: "opengeni" }],
        selectedFirstPartyMcpTools: ["set_session_title", "goal_set"],
        shouldRequestTitle: false,
        parallelGenerationAvailable: true,
        routeAllowsTitleRequests: true,
      }),
    ).toEqual({
      promoteTitleTool: false,
      generateTitleInParallel: false,
      remoteFirstPartyMcpTools: ["set_session_title", "goal_set"],
      preparationIndependentToolNames: [],
    });
  });
});

describe("managed OpenRouter free route", () => {
  const freeUpstreamModelId = DEFAULT_OPENROUTER_MODEL_ID.slice("openrouter/".length);
  const settings = testSettings({
    sandboxBackend: "none",
    openrouterApiKey: "deployment-openrouter-key",
    modelProvidersJson: "[]",
    resolvedOpenRouterModelsJson: JSON.stringify(OPENGENI_OPENROUTER_MODELS),
  });

  test("skips title requests only on the deployment-funded free route", () => {
    const managedFree = resolveTurnModel(settings, DEFAULT_OPENROUTER_MODEL_ID)!;
    expect(managedFree.provider.kind).toBe("openrouter-managed");
    expect(managedFree.configured.credentialSource.kind).toBe("deployment");
    expect(routeAllowsSessionTitleRequests(managedFree)).toBe(false);

    const workspaceFree = resolveTurnModel(
      withWorkspaceOpenRouterCredential(settings, "workspace-openrouter-key"),
      `${WORKSPACE_OPENROUTER_MODEL_ID_PREFIX}${freeUpstreamModelId}`,
    )!;
    expect(workspaceFree.configured.upstreamModelId).toBe(freeUpstreamModelId);
    expect(workspaceFree.provider.kind).toBe("openrouter-workspace");
    expect(routeAllowsSessionTitleRequests(workspaceFree)).toBe(true);

    const organizationFree = resolveTurnModel(
      withOrganizationOpenRouterCredential(settings, "organization-openrouter-key", [
        { upstreamModelId: freeUpstreamModelId },
      ]),
      `${ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX}${freeUpstreamModelId}`,
    )!;
    expect(organizationFree.configured.upstreamModelId).toBe(freeUpstreamModelId);
    expect(organizationFree.provider.kind).toBe("openrouter-organization");
    expect(routeAllowsSessionTitleRequests(organizationFree)).toBe(true);

    expect(routeAllowsSessionTitleRequests(resolveTurnModel(settings, "gpt-5.6-sol")!)).toBe(true);
    expect(routeAllowsSessionTitleRequests(null)).toBe(true);
  });

  test("an untitled session gets no title sidecar and no title tool", () => {
    const plan = sessionTitleToolPlan({
      tools: [{ kind: "mcp", id: "opengeni" }],
      selectedFirstPartyMcpTools: ["set_session_title", "goal_set"],
      shouldRequestTitle: true,
      parallelGenerationAvailable: true,
      routeAllowsTitleRequests: routeAllowsSessionTitleRequests(
        resolveTurnModel(settings, DEFAULT_OPENROUTER_MODEL_ID),
      ),
    });
    expect(plan).toEqual({
      promoteTitleTool: false,
      generateTitleInParallel: false,
      remoteFirstPartyMcpTools: ["goal_set"],
      preparationIndependentToolNames: [],
    });

    expect(
      sessionTitleToolPlan({
        tools: [{ kind: "mcp", id: "opengeni" }],
        selectedFirstPartyMcpTools: ["set_session_title", "goal_set"],
        shouldRequestTitle: true,
        parallelGenerationAvailable: false,
        routeAllowsTitleRequests: false,
      }),
    ).toEqual(plan);
  });

  test("a titled session keeps ordinary title-tool disclosure", () => {
    expect(
      sessionTitleToolPlan({
        tools: [{ kind: "mcp", id: "opengeni" }],
        selectedFirstPartyMcpTools: ["set_session_title", "goal_set"],
        shouldRequestTitle: false,
        parallelGenerationAvailable: true,
        routeAllowsTitleRequests: false,
      }),
    ).toEqual({
      promoteTitleTool: false,
      generateTitleInParallel: false,
      remoteFirstPartyMcpTools: ["set_session_title", "goal_set"],
      preparationIndependentToolNames: [],
    });
  });
});

describe("startParallelSessionTitleGeneration", () => {
  test("starts immediately and returns a completed title without blocking the caller", async () => {
    let started = false;
    const task = startParallelSessionTitleGeneration({
      generate: async () => {
        started = true;
        return { title: "Parallel session titles", usage: null };
      },
    });

    await Promise.resolve();
    expect(started).toBe(true);
    expect(await task.finish()).toEqual({
      title: "Parallel session titles",
      usage: null,
    });
  });

  test("finish waits for a title request that is still pending", async () => {
    let observedSignal: AbortSignal | null = null;
    let completeGeneration!: (value: { title: string; usage: null }) => void;
    const task = startParallelSessionTitleGeneration({
      generate: async (signal) => {
        observedSignal = signal;
        return await new Promise<{ title: string; usage: null }>((resolve) => {
          completeGeneration = resolve;
        });
      },
    });

    await Promise.resolve();
    const finished = task.finish();
    expect(observedSignal?.aborted).toBe(false);
    completeGeneration({ title: "Quick response title", usage: null });
    expect(await finished).toEqual({ title: "Quick response title", usage: null });
    expect(observedSignal?.aborted).toBe(false);
  });

  test("cancel aborts and joins a title request that is still pending", async () => {
    let observedSignal: AbortSignal | null = null;
    const onFinish = mock(async () => {});
    const task = startParallelSessionTitleGeneration({
      onFinish,
      generate: async (signal) => {
        observedSignal = signal;
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
        return { title: "Too late", usage: null };
      },
    });

    await Promise.resolve();
    await task.cancel();
    expect(observedSignal?.aborted).toBe(true);
    expect(onFinish).toHaveBeenCalledWith(null);
  });

  test("cancel preserves a resolved title whose completion handler is still queued", async () => {
    const result = {
      title: "Already resolved title",
      usage: { responseId: "title-response", usage: { inputTokens: 20, outputTokens: 5 } },
    };
    let resolveGeneration!: (value: typeof result) => void;
    const generation = new Promise<typeof result>((resolve) => {
      resolveGeneration = resolve;
    });
    const onFinish = mock(async () => {});
    const task = startParallelSessionTitleGeneration({ generate: () => generation, onFinish });

    resolveGeneration(result);
    // No yield: cancellation races the already-queued completion handler.
    await task.cancel();
    expect(await task.finish()).toBe(result);
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(onFinish).toHaveBeenCalledWith(result);
  });

  test("a timed-out request discards a late title and still joins settlement", async () => {
    const onFinish = mock(async () => {});
    const task = startParallelSessionTitleGeneration({
      timeoutMs: 1,
      generate: async (signal) => {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
        return { title: "Too late", usage: null };
      },
      onFinish,
    });

    expect(await task.finish()).toBeNull();
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(onFinish).toHaveBeenCalledWith(null);
  });

  test("finish and cancellation join one awaited settlement of a completed result", async () => {
    let releaseSettlement!: () => void;
    const settlement = new Promise<void>((resolve) => {
      releaseSettlement = resolve;
    });
    const onFinish = mock(async () => settlement);
    const result = { title: "Completed title", usage: null };
    const task = startParallelSessionTitleGeneration({
      generate: async () => result,
      onFinish,
    });
    const finished = task.finish();
    await Promise.resolve();
    const cancelled = task.cancel();
    let returned = false;
    void cancelled.then(() => {
      returned = true;
    });
    await Promise.resolve();
    expect(returned).toBe(false);
    releaseSettlement();
    expect(await finished).toEqual(result);
    await cancelled;
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(onFinish).toHaveBeenCalledWith(result);
  });
});

describe("createSessionTitleAttemptToolDefinition", () => {
  test("exposes the canonical identity and returns the durable normalized result", async () => {
    const updates: string[] = [];
    const definition = createSessionTitleAttemptToolDefinition({
      updateTitle: async (title) => {
        updates.push(title);
        return { updated: true, title: "Normalized topic" };
      },
    });

    expect(definition.identity).toEqual({
      serverId: "opengeni",
      toolName: "set_session_title",
    });
    expect(definition.modelName).toBe(SESSION_TITLE_MODEL_TOOL_NAME);
    expect(definition.approval).toBe("none");

    const result = await definition.execute(
      { title: "  Normalized topic  " },
      {
        operationId: "00000000-0000-4000-8000-000000000001",
        caller: { kind: "model", subjectId: "worker:first-party-mcp" },
      },
    );

    expect(updates).toEqual(["  Normalized topic  "]);
    expect(result.structuredContent).toEqual({
      ok: true,
      updated: true,
      title: "Normalized topic",
    });
  });
});

describe("sessionTitleReasoningEffort", () => {
  const reasoning = (
    runnable: boolean,
    efforts: Array<"none" | "minimal" | "low" | "medium" | "high" | "xhigh">,
  ) => ({
    reasoning: {
      upstream: "supported" as const,
      runnable,
      efforts,
      defaultEffort: efforts.at(-1) ?? null,
      required: false,
    },
  });

  test("uses the lowest runnable effort regardless of declaration order", () => {
    expect(sessionTitleReasoningEffort(reasoning(true, ["medium", "low"]))).toBe("low");
    expect(sessionTitleReasoningEffort(reasoning(true, ["high", "minimal", "low"]))).toBe(
      "minimal",
    );
    expect(sessionTitleReasoningEffort(reasoning(true, ["xhigh", "none", "medium"]))).toBe("none");
  });

  test("sends no reasoning parameter without a runnable reasoning control", () => {
    expect(sessionTitleReasoningEffort(undefined)).toBeUndefined();
    expect(sessionTitleReasoningEffort(reasoning(false, ["low", "medium"]))).toBeUndefined();
    expect(sessionTitleReasoningEffort(reasoning(true, []))).toBeUndefined();
  });
});

describe("sessionTitleGenerationOptions", () => {
  const resolvedModel = resolveTurnModel(testSettings({ sandboxBackend: "none" }), "gpt-5.6-sol")!;
  const signal = new AbortController().signal;

  test("binds the resolved provider and the model's lowest runnable effort, not the turn's", () => {
    expect(resolvedModel.configured.capabilities?.reasoning).toMatchObject({
      runnable: true,
      defaultEffort: "high",
    });

    const options = sessionTitleGenerationOptions({
      resolvedModel,
      modelName: "gpt-5.6-sol",
      serviceTier: "priority",
      signal,
    });

    expect(options.client).toBe(resolvedModel.client);
    expect(options.provider).toBe(resolvedModel.provider);
    expect(options.model).toBe(resolvedModel.model);
    expect(options.modelName).toBe("gpt-5.6-sol");
    expect(options.serviceTier).toBe("priority");
    expect(options.reasoningEffort).toBe(
      sessionTitleReasoningEffort(resolvedModel.configured.capabilities)!,
    );
    expect(options.reasoningEffort).toBe("low");
    expect(options.signal).toBe(signal);
  });

  test("omits reasoning effort without a runnable reasoning control or a resolved model", () => {
    const capabilities = resolvedModel.configured.capabilities!;
    const withoutRunnableReasoning = sessionTitleGenerationOptions({
      resolvedModel: {
        ...resolvedModel,
        configured: {
          ...resolvedModel.configured,
          capabilities: {
            ...capabilities,
            reasoning: { ...capabilities.reasoning, runnable: false },
          },
        },
      },
      modelName: "gpt-5.6-sol",
      serviceTier: undefined,
      signal,
    });
    expect("reasoningEffort" in withoutRunnableReasoning).toBe(false);
    expect("serviceTier" in withoutRunnableReasoning).toBe(false);

    const unresolved = sessionTitleGenerationOptions({
      resolvedModel: null,
      modelName: "scripted-model",
      serviceTier: null,
      signal,
    });
    expect(unresolved).toEqual({ modelName: "scripted-model", signal });
  });

  test("carries the host's title instructions only when set", () => {
    expect(
      sessionTitleGenerationOptions({
        resolvedModel: null,
        modelName: "scripted-model",
        serviceTier: null,
        titleInstructions: "Write titles in Norwegian bokmål.",
        signal,
      }),
    ).toEqual({
      modelName: "scripted-model",
      titleInstructions: "Write titles in Norwegian bokmål.",
      signal,
    });
    expect(
      sessionTitleGenerationOptions({
        resolvedModel: null,
        modelName: "scripted-model",
        serviceTier: null,
        titleInstructions: undefined,
        signal,
      }),
    ).toEqual({ modelName: "scripted-model", signal });
  });
});

describe("sessionTitleRoute", () => {
  const codexSettings = withCodexCatalogProvider(
    testSettings({ sandboxBackend: "none", codexSubscriptionEnabled: true }),
  );
  const claudeSettings = withClaudeConnectionCredential(
    withClaudeConnectionCatalog(
      testSettings({ sandboxBackend: "none", claudeSubscriptionEnabled: true }),
      { claude_subscription: { models: [{ upstreamModelId: "claude-opus-5-5" }] } },
      "workspace",
    ),
    "claude_subscription",
    "subscription-token",
    "workspace",
  );

  test("Codex subscription turns title on Luna through the turn's account", () => {
    const turn = resolveTurnModel(codexSettings, "codex/gpt-6-sol")!;
    const route = sessionTitleRoute({
      resolvedModel: turn,
      modelName: turn.configured.upstreamModelId,
      resolveTurnModel: (id) => resolveTurnModel(codexSettings, id),
    });
    expect(route.modelName).toBe("gpt-6-luna");
    expect(route.usageModelId).toBe(CODEX_SESSION_TITLE_MODEL_ID);
    expect(route.resolvedModel?.client).toBe(turn.client);
    expect(route.resolvedModel?.provider).toBe(turn.provider);
    expect(route.resolvedModel?.configured.id).toBe(CODEX_SESSION_TITLE_MODEL_ID);
  });

  test("a Luna turn and a catalog without Luna keep the turn's model", () => {
    const luna = resolveTurnModel(codexSettings, CODEX_SESSION_TITLE_MODEL_ID)!;
    expect(
      sessionTitleRoute({
        resolvedModel: luna,
        modelName: "gpt-6-luna",
        resolveTurnModel: (id) => resolveTurnModel(codexSettings, id),
      }),
    ).toEqual({ resolvedModel: luna, modelName: "gpt-6-luna", usageModelId: null });
    const sol = resolveTurnModel(codexSettings, "codex/gpt-6-sol")!;
    expect(
      sessionTitleRoute({
        resolvedModel: sol,
        modelName: "gpt-6-sol",
        resolveTurnModel: () => null,
      }),
    ).toEqual({ resolvedModel: sol, modelName: "gpt-6-sol", usageModelId: null });
  });

  test("Claude subscription turns title on Haiku on the same provider", () => {
    const turnId = `${claudeProviderId("claude_subscription", "workspace")}/claude-opus-5-5`;
    const turn = resolveTurnModel(claudeSettings, turnId)!;
    expect(turn.provider.kind).toBe("claude-subscription-workspace");
    const route = sessionTitleRoute({
      resolvedModel: turn,
      modelName: "claude-opus-5-5",
      resolveTurnModel: (id) => resolveTurnModel(claudeSettings, id),
    });
    expect(route.modelName).toBe(CLAUDE_SESSION_TITLE_UPSTREAM_MODEL_ID);
    expect(route.usageModelId).toBe(
      `${claudeProviderId("claude_subscription", "workspace")}/claude-haiku-5-5`,
    );
    expect(route.resolvedModel?.provider).toBe(turn.provider);
    expect(route.resolvedModel?.client).toBe(turn.client);
    const options = sessionTitleGenerationOptions({
      resolvedModel: route.resolvedModel,
      modelName: route.modelName,
      serviceTier: undefined,
      signal: new AbortController().signal,
    });
    expect(options.modelName).toBe("claude-haiku-5-5");
    expect(options.reasoningEffort).toBe("low");
  });

  test("other turns title on their own model", () => {
    const settings = testSettings({ sandboxBackend: "none" });
    const turn = resolveTurnModel(settings, "gpt-5.6-sol")!;
    expect(
      sessionTitleRoute({
        resolvedModel: turn,
        modelName: "gpt-5.6-sol",
        resolveTurnModel: (id) => resolveTurnModel(settings, id),
      }),
    ).toEqual({ resolvedModel: turn, modelName: "gpt-5.6-sol", usageModelId: null });
    expect(
      sessionTitleRoute({ resolvedModel: null, modelName: "m", resolveTurnModel: () => null }),
    ).toEqual({ resolvedModel: null, modelName: "m", usageModelId: null });
  });
});

test("a Cursor title gets time to start its local agent; other providers keep the short limit", () => {
  expect(sessionTitleTimeoutMs("cursor-subscription")).toBe(45_000);
  expect(sessionTitleTimeoutMs("openai")).toBe(15_000);
});
