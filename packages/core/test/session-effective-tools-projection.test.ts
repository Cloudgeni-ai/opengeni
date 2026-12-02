import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { configuredModels, withXaiSubscriptionCatalogProvider } from "@opengeni/config";
import * as config from "@opengeni/config";
import {
  AgentEffectiveTools,
  CUA_DESKTOP_TOOLS,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  resolveAgentConfig,
  type AgentCapabilities,
  type Session,
} from "@opengeni/contracts";
import * as db from "@opengeni/db";
import * as catalog from "../src/model-catalog";
import { testSettings } from "@opengeni/testing/settings";
import {
  interactionEntryToolsPlacementCannotOpen,
  sessionEffectiveToolProjectionInput,
  sessionWithEffectiveToolPolicy,
  workspaceSessionEffectiveToolsContext,
  type SessionEffectiveToolsContext,
} from "../src/domain/session-tool-policy";

const settings = testSettings({ openaiModel: "gpt-6-astra", lazyToolSearchEnabled: true });

// The workspace's EU-only setting: off unless a test says otherwise.
let euOnly: ReturnType<typeof spyOn<typeof db, "isWorkspaceEuOnly">>;
// The sessions whose first-request tools revision searches for list_models and
// privacy_facts: none (every session existing before migration 1513) unless a
// test says otherwise.
let rarelyUsed: ReturnType<typeof spyOn<typeof db, "sessionsWithSearchableRarelyUsedTools">>;
beforeEach(() => {
  euOnly = spyOn(db, "isWorkspaceEuOnly").mockResolvedValue(false);
  rarelyUsed = spyOn(db, "sessionsWithSearchableRarelyUsedTools").mockResolvedValue(new Set());
});
afterEach(() => {
  euOnly.mockRestore();
  rarelyUsed.mockRestore();
});

function session(capabilities: AgentCapabilities = "all", overrides: Partial<Session> = {}) {
  const agent = resolveAgentConfig({
    creator: "api",
    request: { capabilities },
    deployment: { unavailable: {} },
    workspace: { defaults: null, humanInputEnabled: true },
    goal: false,
  }).config!;
  return {
    id: "11111111-1111-4111-8111-111111111111",
    accountId: "22222222-2222-4222-8222-222222222222",
    workspaceId: "33333333-3333-4333-8333-333333333333",
    agent,
    model: settings.openaiModel,
    sandboxBackend: "none",
    sandboxOs: "linux",
    codeSearchEnabled: false,
    activeSandboxId: null,
    firstPartyMcpTools: [...DEFAULT_FIRST_PARTY_MCP_TOOLS],
    tools: [],
    toolPolicy: { mode: "workspace_default", inheritedFromSessionId: null },
    skills: [],
    bundledSkillIds: [],
    resources: [],
    mcpServers: [],
    ...overrides,
  } as Session & { agent: NonNullable<Session["agent"]> };
}

function context(
  overrides: Partial<SessionEffectiveToolsContext> = {},
): SessionEffectiveToolsContext {
  return {
    settings,
    humanInputEnabled: true,
    hasWorkspaceSkills: false,
    objectStorageAvailable: false,
    ...overrides,
  };
}

function projected(row = session(), env = context()) {
  return sessionWithEffectiveToolPolicy(
    row,
    ["opengeni", "files", "connector"],
    ["files", "connector"],
    env,
  );
}

async function withPageContext(
  rows: readonly Session[],
  catalogSettings: typeof settings,
  run: (env: SessionEffectiveToolsContext) => void | Promise<void>,
) {
  const workspace = spyOn(db, "requireWorkspace").mockResolvedValue({
    settings: {},
  } as Awaited<ReturnType<typeof db.requireWorkspace>>);
  const models = spyOn(catalog, "resolveWorkspaceCatalogSettings").mockResolvedValue({
    settings: catalogSettings,
    source: "code",
    version: null,
    modelNotes: {},
  });
  const skills = spyOn(db, "hasWorkspaceManagedSkill").mockResolvedValue(false);
  const history = spyOn(db, "sessionsWithToolRouterHistory").mockResolvedValue(new Set());
  try {
    await run(
      await workspaceSessionEffectiveToolsContext(
        { db: {} as db.Database, settings },
        rows[0]!.workspaceId,
        "human",
        rows,
      ),
    );
    const configured = rows.filter((row) => row.agent != null);
    expect(skills).toHaveBeenCalledTimes(
      configured.some((row) => row.agent?.capabilities.skills === "read") ? 1 : 0,
    );
    if (configured.length) {
      expect(history).toHaveBeenCalledTimes(1);
      expect(history.mock.calls[0]?.[1]).toEqual({
        accountId: configured[0]!.accountId,
        workspaceId: rows[0]!.workspaceId,
        sessionIds: [...new Set(configured.map((row) => row.id))],
      });
    } else {
      expect(history).not.toHaveBeenCalled();
    }
  } finally {
    history.mockRestore();
    skills.mockRestore();
    models.mockRestore();
    workspace.mockRestore();
  }
}

describe("response-page model resolution", () => {
  test("resolves each distinct configured model once, including missing models", async () => {
    const rows = [session(), session(), session("all", { model: "missing-model" })];
    rows.push(rows[2]!);
    const resolve = spyOn(config, "resolveModelProviderForTurn");
    try {
      await withPageContext(rows, settings, (env) => {
        expect(resolve).toHaveBeenCalledTimes(2);
        expect(env.modelProviders?.has("missing-model")).toBe(true);
        for (const row of rows) projected(row, env);
        expect(resolve).toHaveBeenCalledTimes(2);
        // A caller can still project a row not present in the original page.
        projected(session("all", { model: "another-missing-model" }), env);
        expect(resolve).toHaveBeenCalledTimes(3);
      });
    } finally {
      resolve.mockRestore();
    }
  });

  test("mixed pages preserve exact serialized responses and legacy rows", async () => {
    const rows = [
      session(),
      session("none"),
      session("all", { model: "missing-model", sandboxBackend: "local" }),
      session("all", { model: "supergrok/grok-4.6", sandboxBackend: "local" }),
    ];
    const legacy = { ...session(), agent: null };
    await withPageContext([...rows, legacy], settings, (env) => {
      const uncached = { ...env, modelProviders: undefined };
      for (const row of rows) {
        expect(JSON.stringify(projected(row, env))).toBe(JSON.stringify(projected(row, uncached)));
      }
      expect(JSON.stringify(sessionWithEffectiveToolPolicy(legacy, ["opengeni"], [], env))).toBe(
        JSON.stringify(sessionWithEffectiveToolPolicy(legacy, ["opengeni"], [], uncached)),
      );
    });
  });

  test("registry aliases keep the same capabilities as uncached resolution", async () => {
    const pageSettings = {
      ...settings,
      modelProvidersJson: JSON.stringify([
        {
          id: "example",
          api: "chat",
          baseUrl: "https://provider.example/v1",
          apiKey: "test-key",
          models: [
            {
              id: "example/model",
              aliases: ["example/alias"],
              capabilities: configuredModels(settings)[0]!.capabilities,
            },
          ],
        },
      ]),
    };
    const rows = ["example/model", "example/alias"].map((model) => session("all", { model }));
    await withPageContext(rows, pageSettings, (env) => {
      for (const row of rows) {
        expect(JSON.stringify(projected(row, env))).toBe(
          JSON.stringify(projected(row, { ...env, modelProviders: undefined })),
        );
      }
      expect(projected(rows[0]!, env).effectiveTools).toEqual(
        projected(rows[1]!, env).effectiveTools,
      );
    });
  });

  test("a new page uses its own catalog settings rather than deployment or previous-page state", async () => {
    const row = session();
    let first: SessionEffectiveToolsContext | undefined;
    await withPageContext([row], { ...settings, webSearchEnabled: false }, (env) => {
      first = env;
      expect(projected(row, env)).toEqual(projected(row, { ...env, modelProviders: undefined }));
    });
    await withPageContext([row], { ...settings, webSearchEnabled: true }, (env) => {
      expect(env.modelProviders).not.toBe(first!.modelProviders);
      expect(projected(row, env)).toEqual(projected(row, { ...env, modelProviders: undefined }));
      expect(projected(row, env).effectiveTools).not.toEqual(projected(row, first!).effectiveTools);
    });
  });

  test("legacy-only pages do not resolve a model", async () => {
    const resolve = spyOn(config, "resolveModelProviderForTurn");
    try {
      await withPageContext([{ ...session(), agent: null }], settings, (env) => {
        expect(env.modelProviders).toBeUndefined();
        expect(resolve).not.toHaveBeenCalled();
      });
    } finally {
      resolve.mockRestore();
    }
  });

  test.skipIf(process.env.OPENGENI_BENCH_SESSION_PROJECTION !== "1")(
    "benchmarks exact response pages with repeated registry models",
    async () => {
      const capabilities = configuredModels(settings)[0]!.capabilities;
      const pageSettings = {
        ...settings,
        modelProvidersJson: JSON.stringify([
          {
            id: "example",
            api: "chat",
            baseUrl: "https://provider.example/v1",
            apiKey: "test-key",
            models: Array.from({ length: 32 }, (_, index) => ({
              id: `example/model-${index}`,
              upstreamModelId: `model-${index}`,
              aliases: [`example/alias-${index}`],
              capabilities,
            })),
          },
        ]),
      };
      for (const size of [1, 20, 100]) {
        const rows = Array.from({ length: size }, (_, index) =>
          session("all", { model: `example/${index % 2 ? "alias" : "model"}-${index % 4}` }),
        );
        await withPageContext(rows, pageSettings, (env) => {
          const before = { ...env, modelProviders: undefined };
          const expected = JSON.stringify(rows.map((row) => projected(row, before)));
          const samples: Record<string, Array<{ wallMs: number; cpuMs: number }>> = {
            before: [],
            after: [],
          };
          for (let round = 0; round < 9; round++) {
            for (const mode of round % 2 ? ["after", "before"] : ["before", "after"]) {
              const cpu = process.cpuUsage();
              const start = performance.now();
              // Charge the optimized path for constructing its per-page map.
              const active =
                mode === "before"
                  ? before
                  : {
                      ...env,
                      modelProviders: new Map(
                        [...new Set(rows.map((row) => row.model))].map(
                          (id) =>
                            [id, config.resolveModelProviderForTurn(pageSettings, id)] as const,
                        ),
                      ),
                    };
              const actual = JSON.stringify(rows.map((row) => projected(row, active)));
              const wallMs = performance.now() - start;
              const used = process.cpuUsage(cpu);
              expect(actual).toBe(expected);
              if (round > 1)
                samples[mode]!.push({ wallMs, cpuMs: (used.user + used.system) / 1000 });
            }
          }
          const median = (values: number[]) =>
            values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
          console.log(
            JSON.stringify({
              size,
              registryModels: 32,
              distinctModels: Math.min(size, 4),
              results: Object.fromEntries(
                Object.entries(samples).map(([mode, values]) => [
                  mode,
                  {
                    wallMs: median(values.map((value) => value.wallMs)),
                    cpuMs: median(values.map((value) => value.cpuMs)),
                  },
                ]),
              ),
              samples,
            }),
          );
        });
      }
    },
    120_000,
  );
});

describe("server effectiveTools environment projection", () => {
  test.each([true, false])("interaction entries stay upfront with lazy=%s", (lazy) => {
    const env = context({ settings: { ...settings, lazyToolSearchEnabled: lazy } });
    const row = session("all", {
      firstPartyMcpTools: ["browser_open", "browser_read", "computer_open", "computer_observe"],
      tools: [{ id: "opengeni", eager: true }],
      toolPolicy: { mode: "explicit", inheritedFromSessionId: null },
    });
    const tools = projected(row, env).effectiveTools!.tools;
    for (const name of ["browser_open", "computer_open"]) {
      expect(tools.find((tool) => tool.name === `interaction__${name}`)?.visibility).toBe(
        "upfront",
      );
    }
    for (const name of ["browser_read", "computer_observe"]) {
      expect(tools.find((tool) => tool.name === `interaction__${name}`)?.visibility).toBe(
        lazy ? "search" : "upfront",
      );
    }
    const restrictedRows: Array<typeof row> = [
      { ...row, firstPartyMcpTools: ["browser_read"] },
      { ...row, firstPartyMcpPermissions: ["sessions:read"] },
      { ...row, agent: session("none").agent },
    ];
    for (const restricted of restrictedRows) {
      expect(
        projected(restricted, env).effectiveTools!.tools.some(
          (tool) =>
            tool.name === "interaction__browser_open" || tool.name === "interaction__computer_open",
        ),
      ).toBe(false);
    }
  });

  test.each([true, false])(
    "entry tools the active machine cannot open are searchable with lazy=%s",
    (lazy) => {
      const sandboxId = "55555555-5555-4555-8555-555555555555";
      const env = context({
        settings: { ...settings, lazyToolSearchEnabled: lazy },
        activeSandboxBackends: new Map([[sandboxId, "selfhosted"]]),
        activeSandboxClosedEntryTools: new Map([[sandboxId, ["computer_open"]]]),
      });
      const row = session("all", {
        activeSandboxId: sandboxId,
        firstPartyMcpTools: ["browser_open", "computer_open"],
        tools: [{ id: "opengeni", eager: true }],
        toolPolicy: { mode: "explicit", inheritedFromSessionId: null },
      });
      const tools = projected(row, env).effectiveTools!.tools;
      const visibility = (name: string) =>
        tools.find((tool) => tool.name === `interaction__${name}`)?.visibility;
      expect(visibility("browser_open")).toBe("upfront");
      expect(visibility("computer_open")).toBe(lazy ? "search" : "upfront");
    },
  );

  test("entry tools a Connected Machine cannot open follow what it reported", () => {
    expect(interactionEntryToolsPlacementCannotOpen(null)).toEqual([]);
    expect(
      interactionEntryToolsPlacementCannotOpen({ hasDisplay: true, agentCapabilities: {} }),
    ).toEqual([]);
    expect(
      interactionEntryToolsPlacementCannotOpen({
        hasDisplay: false,
        agentCapabilities: { browserEngineMissing: true },
      }),
    ).toEqual(["browser_open", "computer_open"]);
    // An older agent never reports the browser engine: the browser stays.
    expect(interactionEntryToolsPlacementCannotOpen({ hasDisplay: false })).toEqual([
      "computer_open",
    ]);
  });

  test("native computer projection matches eager and deferred interaction tools", () => {
    for (const lazy of [true, false]) {
      const env = context({ settings: { ...settings, lazyToolSearchEnabled: lazy } });
      const row = session("all", {
        firstPartyMcpTools: ["computer_open", "computer_act"],
        tools: [{ id: "opengeni", eager: true }],
        toolPolicy: { mode: "explicit", inheritedFromSessionId: null },
      });
      const result = projected(row, env).effectiveTools!;
      const native = result.tools.filter((tool) => tool.name.startsWith("interaction__cua_"));
      expect(native).toEqual(
        CUA_DESKTOP_TOOLS.map((tool) => ({
          name: `interaction__cua_${tool.name}`,
          capability: "browser",
          source: "first_party",
          visibility: lazy ? "search" : "upfront",
        })),
      );
      expect(AgentEffectiveTools.safeParse(result).success).toBe(true);
      expect(result.tools.some((tool) => tool.name === "tool_search")).toBe(lazy);
    }
  });

  test("native computer projection follows current defaults only for opted-in sessions", () => {
    const row = session("all", {
      firstPartyMcpTools: [],
      toolPolicy: {
        mode: "workspace_default",
        inheritedFromSessionId: null,
        firstPartyMode: "workspace_default",
      },
    });
    const env = context({
      workspaceSettings: {
        sessionToolDefaults: { firstPartyMcpTools: ["computer_open", "computer_act"] },
      },
    });
    const nativeCount = (current: typeof row, currentEnv = env) =>
      projected(current, currentEnv).effectiveTools!.tools.filter((tool) =>
        tool.name.startsWith("interaction__cua_"),
      ).length;
    expect(nativeCount(row)).toBe(CUA_DESKTOP_TOOLS.length);
    expect(
      nativeCount({ ...row, toolPolicy: { ...row.toolPolicy, firstPartyMode: "explicit" } }),
    ).toBe(0);
    expect(
      nativeCount(
        { ...row, firstPartyMcpTools: ["computer_open", "computer_act"] },
        context({ workspaceSettings: { sessionToolDefaults: { firstPartyMcpTools: [] } } }),
      ),
    ).toBe(0);
  });

  test("native computer projection cannot restore missing selection or authority", () => {
    const row = session("all", { firstPartyMcpTools: ["computer_open", "computer_act"] });
    const noSecret = context({
      settings: {
        ...settings,
        productAccessMode: "managed",
        delegationSecret: undefined,
      },
    });
    const unavailable = { ...row, agent: { ...row.agent, unavailable: ["browser" as const] } };
    for (const [current, env] of [
      [{ ...row, firstPartyMcpTools: ["computer_open"] }, context()],
      [{ ...row, firstPartyMcpTools: ["computer_act"] }, context()],
      [{ ...row, firstPartyMcpPermissions: ["sessions:read"] }, context()],
      [{ ...row, firstPartyMcpPermissions: [] }, context()],
      [row, noSecret],
      [session({ from: "all", browser: false }), context()],
      [unavailable, context()],
      [row, context({ settings: { ...settings, allowedFirstPartyMcpTools: ["computer_open"] } })],
    ] as const) {
      expect(
        projected(current as typeof row, env).effectiveTools!.tools.some((tool) =>
          tool.name.startsWith("interaction__cua_"),
        ),
      ).toBe(false);
    }
  });
  test("browser downloads follow capability selection and both save permissions", () => {
    for (const permissions of [
      ["sessions:read"],
      ["sessions:read", "sessions:control"],
      ["sessions:read", "sessions:control", "files:upload"],
    ] as NonNullable<Session["firstPartyMcpPermissions"]>[]) {
      const row = session("all", {
        firstPartyMcpTools: ["browser_downloads", "browser_download_save"],
        firstPartyMcpPermissions: permissions,
      });
      const input = sessionEffectiveToolProjectionInput(row, [], context());
      expect(input.firstPartyMcpTools).toContain("browser_downloads");
      expect(input.firstPartyMcpTools.includes("browser_download_save")).toBe(
        permissions.includes("files:upload"),
      );
    }
    const disabled = session("none", {
      firstPartyMcpTools: ["browser_downloads", "browser_download_save"],
    });
    expect(sessionEffectiveToolProjectionInput(disabled, [], context()).firstPartyMcpTools).toEqual(
      [],
    );
  });
  test.each(["codex/gpt-5.6-sol", "supergrok/grok-4.6", "gpt-6-astra"])(
    "%s metadata does not infer media attachment from model or pool readiness",
    async (model) => {
      const row = session("all", { model });
      const envSettings = withXaiSubscriptionCatalogProvider(settings);
      const workspace = spyOn(db, "requireWorkspace").mockResolvedValue({
        settings: {},
      } as Awaited<ReturnType<typeof db.requireWorkspace>>);
      const models = spyOn(catalog, "resolveWorkspaceCatalogSettings").mockResolvedValue({
        settings: envSettings,
        source: "code",
        version: null,
        modelNotes: {},
      });
      const history = spyOn(db, "sessionsWithToolRouterHistory").mockResolvedValue(new Set());
      const codexPool = spyOn(db, "workspaceCodexSubscriptionActive").mockResolvedValue(true);
      // SuperGrok readiness is the core route's answer (its legacy pool is gone).
      const xaiPool = spyOn(db, "readSubscriptionCoreReadiness");
      const credentials = spyOn(db, "loadWorkspaceVercelAiGatewayApiKey");
      const policy = spyOn(db, "getWorkspaceVideoGenerationPolicy");
      const authority = spyOn(db, "getLatestStartedSessionTurn");
      try {
        const env = await workspaceSessionEffectiveToolsContext(
          {
            db: {} as db.Database,
            settings: envSettings,
            objectStorage: {},
          },
          row.workspaceId,
          "reader-not-turn-actor",
          [row],
        );
        const result = projected(row, env).effectiveTools!;
        expect(result.mediaToolsKnown).toBe(false);
        expect(result.tools.some((tool) => tool.capability === "media")).toBe(false);
        expect(result.unavailable).not.toContain("media");
        expect(AgentEffectiveTools.safeParse(result).success).toBe(true);
        for (const spy of [codexPool, xaiPool, credentials, policy, authority]) {
          expect(spy).not.toHaveBeenCalled();
        }
      } finally {
        for (const spy of [
          workspace,
          models,
          history,
          codexPool,
          xaiPool,
          credentials,
          policy,
          authority,
        ]) {
          spy.mockRestore();
        }
      }
    },
  );

  test("exact attachment snapshots do not leak across sessions and disabled media is known absent", () => {
    const row = session();
    const env = context({
      objectStorageAvailable: true,
      mediaAttachments: new Map([
        ["different-session", { image: "provider_adapter", video: true }],
      ]),
    });
    expect(projected(row, env).effectiveTools!.mediaToolsKnown).toBe(false);
    expect(
      projected(row, env).effectiveTools!.tools.some((tool) => tool.capability === "media"),
    ).toBe(false);
    const disabled = projected(session("none"), env).effectiveTools!;
    expect(disabled.mediaToolsKnown).toBe(true);
    expect(disabled.tools.some((tool) => tool.capability === "media")).toBe(false);
  });

  test("subscription adapters require an exact attachment snapshot for this session", () => {
    const row = session("all", { model: "supergrok/grok-4.6", sandboxBackend: "local" });
    const result = projected(
      row,
      context({
        objectStorageAvailable: true,
        mediaAttachments: new Map([[row.id, { image: "provider_adapter", video: true }]]),
      }),
    );
    const names = result.effectiveTools!.tools.map((tool) => tool.name);
    expect(names).toContain("generate_image");
    expect(names).toContain("generate_video");
    const absent = projected(
      { ...row, sandboxBackend: "none" },
      context({
        objectStorageAvailable: true,
        mediaAttachments: new Map([[row.id, { image: null, video: false }]]),
      }),
    );
    expect(absent.effectiveTools!.tools.map((tool) => tool.name)).not.toContain("generate_video");
  });
  test("EU-only: media tools without an EU route are never projected", () => {
    const row = session("all", { model: "supergrok/grok-4.6", sandboxBackend: "local" });
    const attached = context({
      objectStorageAvailable: true,
      mediaAttachments: new Map([[row.id, { image: "provider_adapter", video: true }]]),
    });
    const eu = { ...attached, settings: { ...attached.settings, requiredModelGeography: "eu" } };
    const names = projected(row, eu as SessionEffectiveToolsContext).effectiveTools!.tools.map(
      (tool) => tool.name,
    );
    expect(names).not.toContain("generate_image");
    expect(names).not.toContain("generate_video");
    expect(names).not.toContain("x_search");
  });

  test("EU-only: the context reads the workspace setting and narrows its settings", async () => {
    euOnly.mockResolvedValue(true);
    await withPageContext([session()], settings, (env) => {
      expect(env.settings.requiredModelGeography).toBe("eu");
    });
    euOnly.mockResolvedValue(false);
    await withPageContext([session()], settings, (env) => {
      expect(env.settings.requiredModelGeography).toBeUndefined();
    });
  });

  test("bundled artifact Skills cannot leak a reader from disabled legacy columns", () => {
    const result = projected(session("none", { bundledSkillIds: ["builtin:documents"] }));
    expect(result.effectiveTools!.tools.map((tool) => tool.name)).not.toContain("skill_read");
  });
  test("null config preserves the exact legacy projection and skips metadata reads", async () => {
    const row = { ...session(), agent: null };
    const legacy = sessionWithEffectiveToolPolicy(row, ["opengeni"], []);
    expect(Object.hasOwn(legacy, "effectiveTools")).toBe(false);
    expect(sessionWithEffectiveToolPolicy(row, ["opengeni"], [], context())).toEqual(legacy);
    const workspace = spyOn(db, "requireWorkspace");
    try {
      await workspaceSessionEffectiveToolsContext(
        { db: {} as db.Database, settings },
        row.workspaceId,
        "human",
        [row],
      );
      expect(workspace).not.toHaveBeenCalled();
    } finally {
      workspace.mockRestore();
    }
  });

  test("metadata context shares catalog, workspace settings, and scoped sandbox reads", async () => {
    const sandboxId = "44444444-4444-4444-8444-444444444444";
    const row = session("none", { activeSandboxId: sandboxId });
    const envSettings = { ...settings, sandboxSelfhostedEnabled: true };
    const workspace = spyOn(db, "requireWorkspace").mockResolvedValue({
      settings: { agentHumanInputEnabled: false },
    } as Awaited<ReturnType<typeof db.requireWorkspace>>);
    const models = spyOn(catalog, "resolveWorkspaceCatalogSettings").mockResolvedValue({
      settings: envSettings,
      source: "code",
      version: null,
      modelNotes: {},
    });
    const skills = spyOn(db, "hasWorkspaceManagedSkill").mockResolvedValue(true);
    const sandbox = spyOn(db, "getSandbox").mockResolvedValue({
      kind: "selfhosted",
      enrollmentId: "66666666-6666-4666-8666-666666666666",
    } as NonNullable<Awaited<ReturnType<typeof db.getSandbox>>>);
    const enrollment = spyOn(db, "listEnrollments").mockResolvedValue([
      {
        id: "66666666-6666-4666-8666-666666666666",
        hasDisplay: false,
        agentCapabilities: { browserEngineMissing: true },
      },
    ] as unknown as Awaited<ReturnType<typeof db.listEnrollments>>);
    const history = spyOn(db, "sessionsWithToolRouterHistory").mockResolvedValue(new Set([row.id]));
    try {
      const result = await workspaceSessionEffectiveToolsContext(
        { db: {} as db.Database, settings: envSettings, objectStorage: {} },
        row.workspaceId,
        "human",
        [row, row],
      );
      expect(result.humanInputEnabled).toBe(false);
      expect(result.hasWorkspaceSkills).toBe(true);
      expect(result.objectStorageAvailable).toBe(true);
      expect(result.activeSandboxBackends?.get(sandboxId)).toBe("selfhosted");
      expect(result.activeSandboxClosedEntryTools?.get(sandboxId)).toEqual([
        "browser_open",
        "computer_open",
      ]);
      expect(enrollment.mock.calls[0]?.slice(1)).toEqual([
        { accountId: row.accountId, workspaceId: row.workspaceId, subjectId: "human" },
      ]);
      expect(result.routerHistorySessionIds?.has(row.id)).toBe(true);
      expect(models).toHaveBeenCalledTimes(1);
      expect(skills).toHaveBeenCalledTimes(1);
      expect(skills.mock.calls[0]?.[1]).toEqual({
        accountId: row.accountId,
        workspaceId: row.workspaceId,
        subjectId: "human",
      });
      expect(sandbox).toHaveBeenCalledTimes(1);
      expect(history).toHaveBeenCalledTimes(1);
      expect(history.mock.calls[0]?.[1]).toEqual({
        accountId: row.accountId,
        workspaceId: row.workspaceId,
        sessionIds: [row.id],
      });
      expect(sandbox.mock.calls[0]?.[1]).toEqual({
        accountId: row.accountId,
        workspaceId: row.workspaceId,
        subjectId: "human",
      });
    } finally {
      history.mockRestore();
      enrollment.mockRestore();
      sandbox.mockRestore();
      skills.mockRestore();
      models.mockRestore();
      workspace.mockRestore();
    }
  });

  test("a machine enrolled in another workspace is read once, scoped to the subject", async () => {
    // An organization or personal machine is enrolled elsewhere: only the
    // subject-scoped read finds it, so its capabilities reach the projection.
    const [first, second] = [
      "44444444-4444-4444-8444-444444444444",
      "55555555-5555-4555-8555-555555555555",
    ];
    const rows = [
      session("none", { activeSandboxId: first }),
      session("none", { id: "77777777-7777-4777-8777-777777777777", activeSandboxId: second }),
    ];
    const envSettings = { ...settings, sandboxSelfhostedEnabled: true };
    const spies = [
      spyOn(db, "requireWorkspace").mockResolvedValue({
        settings: {},
      } as Awaited<ReturnType<typeof db.requireWorkspace>>),
      spyOn(catalog, "resolveWorkspaceCatalogSettings").mockResolvedValue({
        settings: envSettings,
        source: "code",
        version: null,
        modelNotes: {},
      }),
      spyOn(db, "getSandbox").mockResolvedValue({
        kind: "selfhosted",
        enrollmentId: "66666666-6666-4666-8666-666666666666",
      } as NonNullable<Awaited<ReturnType<typeof db.getSandbox>>>),
      spyOn(db, "sessionsWithToolRouterHistory").mockResolvedValue(new Set()),
      spyOn(db, "hasWorkspaceManagedSkill").mockResolvedValue(false),
    ];
    const enrollment = spyOn(db, "listEnrollments").mockImplementation(async (_db, access) =>
      typeof access === "string"
        ? []
        : ([
            {
              id: "66666666-6666-4666-8666-666666666666",
              hasDisplay: false,
              agentCapabilities: {},
            },
          ] as unknown as Awaited<ReturnType<typeof db.listEnrollments>>),
    );
    try {
      const result = await workspaceSessionEffectiveToolsContext(
        { db: {} as db.Database, settings: envSettings },
        rows[0]!.workspaceId,
        "human",
        rows,
      );
      expect(result.activeSandboxClosedEntryTools?.get(first)).toEqual(["computer_open"]);
      expect(result.activeSandboxClosedEntryTools?.get(second)).toEqual(["computer_open"]);
      expect(enrollment).toHaveBeenCalledTimes(1);
    } finally {
      enrollment.mockRestore();
      for (const spy of spies) spy.mockRestore();
    }
  });

  test("goal_resume is projected with the other goal tools, as the worker attaches it", () => {
    const names = projected(session(), context()).effectiveTools!.tools.map((tool) => tool.name);
    expect(names).toContain("opengeni__goal_set");
    expect(names).toContain("opengeni__goal_resume");
  });

  test("configured all reports availability without inventing media or sandbox tools", () => {
    const result = projected();
    const names = result.effectiveTools!.tools.map((tool) => tool.name);
    expect(names).not.toContain("generate_image");
    expect(names).not.toContain("generate_video");
    expect(names).not.toContain("image_generation");
    expect(names).not.toContain("exec_command");
    expect(names).toContain("skill_checkout");
    expect(names).toContain("skill_publish");
    expect(names).toContain("request_human_input");
    expect(names).toContain("skill_save");
    expect(names).toContain("tool_search");
    expect(names).toContain("tool_list");
    expect(AgentEffectiveTools.safeParse(result.effectiveTools).success).toBe(true);
  });

  test("missing environment never guesses hosted, Skill, sandbox or router tools", () => {
    const result = sessionWithEffectiveToolPolicy(session(), ["opengeni"], []);
    expect(result.effectiveTools!.tools).toEqual([]);
  });

  test("none/read has no reader without selected or managed Skills", () => {
    const row = session("none");
    const empty = projected(row);
    expect(empty.effectiveTools!.tools.map((tool) => tool.name)).not.toContain("skill_read");
    const managed = projected(row, context({ hasWorkspaceSkills: true }));
    expect(managed.effectiveTools!.tools.map((tool) => tool.name)).toContain("skill_read");
    expect(managed.effectiveTools!.tools.map((tool) => tool.name)).not.toContain("skill_search");
    const bundled = projected(session("none", { bundledSkillIds: ["builtin:opengeni-help"] }));
    expect(bundled.effectiveTools!.tools.map((tool) => tool.name)).toContain("skill_read");
  });

  test("explicit empty bundles differ from the worker's omitted bundled defaults", () => {
    const absent = sessionEffectiveToolProjectionInput(
      session("all", { bundledSkillIds: undefined }),
      [],
      context(),
    );
    const empty = sessionEffectiveToolProjectionInput(session("all"), [], context());
    expect(absent.environment.hasSkills).toBe(true);
    expect(empty.environment.hasSkills).toBe(false);
  });

  test('"none" without an explicit bundle list has no bundled guides', () => {
    const omitted = projected(session("none", { bundledSkillIds: undefined }));
    expect(omitted.effectiveTools!.tools.map((tool) => tool.name)).not.toContain("skill_read");
    expect(
      sessionEffectiveToolProjectionInput(
        session("none", { bundledSkillIds: undefined }),
        [],
        context(),
      ).environment.hasSkills,
    ).toBe(false);
    const listed = projected(session("none", { bundledSkillIds: ["builtin:opengeni-help"] }));
    expect(listed.effectiveTools!.tools.map((tool) => tool.name)).toContain("skill_read");
  });

  test("model flags and workspace human-input switch narrow the all config", () => {
    const result = projected(
      session(),
      context({
        settings: { ...settings, webSearchEnabled: false },
        humanInputEnabled: false,
      }),
    );
    const names = result.effectiveTools!.tools.map((tool) => tool.name);
    expect(names).not.toContain("web_search");
    expect(names).not.toContain("request_human_input");
    expect(result.effectiveTools!.capabilities.webSearch).toBe(false);
    expect(result.effectiveTools!.capabilities.humanInput).toBe(false);
  });

  test("sandbox tools survive none and managed/machine routing does not require media", () => {
    const row = session("none", { sandboxBackend: "local" });
    const input = sessionEffectiveToolProjectionInput(row, [], context());
    expect(input.sandboxToolNames).toEqual([
      "exec_command",
      "write_stdin",
      "apply_patch",
      "view_image",
    ]);
    const result = projected(row);
    const names = result.effectiveTools!.tools.map((tool) => tool.name);
    expect(names).toContain("exec_command");
    expect(names).toContain("view_image");
    const sandboxId = "44444444-4444-4444-8444-444444444444";
    const machine = sessionEffectiveToolProjectionInput(
      session("none", { activeSandboxId: sandboxId }),
      [],
      context({ activeSandboxBackends: new Map([[sandboxId, "selfhosted"]]) }),
    );
    expect(machine.sandboxToolNames).toEqual(input.sandboxToolNames);
  });

  test("unresolved provider never advertises hosted web search or image viewing", () => {
    const input = sessionEffectiveToolProjectionInput(
      session("all", { model: "removed-model", sandboxBackend: "local" }),
      [],
      context(),
    );
    expect(input.hostedToolNames).toEqual([]);
    expect(input.sandboxToolNames).not.toContain("view_image");
  });

  test("verified adapters expose only their exact names and remain capability gated", () => {
    const env = context({
      mediaAttachments: new Map([[session().id, { image: null, video: true }]]),
    });
    const all = projected(session(), env).effectiveTools!.tools.map((tool) => tool.name);
    expect(all).toContain("generate_video");
    expect(all).not.toContain("generate_image");
    const none = projected(session("none"), env).effectiveTools!.tools.map((tool) => tool.name);
    expect(none).not.toContain("generate_video");
  });

  test("first-party eager visibility and unknown MCPs use executable, not truncated ids", () => {
    const row = session("all", {
      tools: [
        { kind: "mcp", id: "opengeni", eager: true },
        { kind: "mcp", id: "retired" },
      ],
      toolPolicy: { mode: "explicit", inheritedFromSessionId: null },
      mcpServers: [],
    });
    const input = sessionEffectiveToolProjectionInput(row, row.tools.slice(0, 1), context());
    expect(input.upfrontToolNames.has("goal_set")).toBe(true);
    const result = projected(row);
    expect(result.effectiveTools!.mcpServers.map((server) => server.id)).not.toContain("retired");
    const many = Array.from({ length: 70 }, (_, index) => `connector-${index}`);
    const complete = sessionWithEffectiveToolPolicy(
      session(),
      ["opengeni", ...many],
      many,
      context(),
    );
    expect(complete.effectiveToolPolicy!.counts.configured).toBe(71);
    expect(complete.effectiveTools!.mcpServers).toHaveLength(71);
    expect(
      complete
        .effectiveTools!.mcpServers.filter((server) => server.id !== "opengeni")
        .every((server) => server.toolsKnown === false),
    ).toBe(true);
  });

  test("generic router advertises invocation while native transport does not", () => {
    const native = sessionEffectiveToolProjectionInput(
      session(),
      [{ kind: "mcp", id: "opengeni" }],
      context(),
    );
    expect(native.routerToolNames).toEqual(["tool_search", "tool_list"]);
    const generic = sessionEffectiveToolProjectionInput(
      session(),
      [{ kind: "mcp", id: "opengeni" }],
      context({ settings: { ...settings, openaiBaseUrl: "https://example.invalid/v1" } }),
    );
    expect(generic.routerToolNames).toEqual(["tool_search", "tool_list", "tool_invoke"]);
    const off = sessionEffectiveToolProjectionInput(
      session(),
      [{ kind: "mcp", id: "opengeni" }],
      context({ settings: { ...settings, lazyToolSearchEnabled: false } }),
    );
    expect(off.routerToolNames).toEqual([]);
    expect(off.upfrontToolNames.has("goal_set")).toBe(true);
  });

  test("model-facing names and visibility match progressive disclosure", () => {
    const tools = projected().effectiveTools!.tools;
    const named = (name: string) => tools.find((tool) => tool.name === name);
    // Harness control tools are in the first request on every path.
    expect(named("opengeni__goal_set")?.visibility).toBe("upfront");
    expect(named("opengeni__knowledge_search")?.visibility).toBe("search");
    expect(named("request_human_input")?.visibility).toBe("upfront");
    expect(named("skill_read")?.visibility).toBe("upfront");
    expect(named("skill_save")?.visibility).toBe("search");
    expect(named("tool_search")?.visibility).toBe("upfront");
    expect(named("opengeni__set_session_title")).toBeUndefined();
    const eager = projected(
      session("all", {
        tools: [{ kind: "mcp", id: "opengeni", eager: true }],
      }),
    ).effectiveTools!.tools;
    expect(eager.find((tool) => tool.name === "opengeni__goal_set")?.visibility).toBe("upfront");
  });

  test("list_models and privacy_facts follow the session's first-request tools revision", async () => {
    const row = session();
    const visibility = (env: SessionEffectiveToolsContext) => {
      const tools = projected(row, env).effectiveTools!.tools;
      return ["list_models", "privacy_facts"].map(
        (name) => tools.find((tool) => tool.name === name)?.visibility,
      );
    };
    // An existing session (revision 0) keeps them in every request.
    expect(visibility(context())).toEqual(["upfront", "upfront"]);
    // A new session finds them through search while the router is present.
    const searchable = new Set([row.id]);
    expect(visibility(context({ rarelyUsedToolsSearchableSessionIds: searchable }))).toEqual([
      "search",
      "search",
    ]);
    // Without the router they stay up front: they never bring it on their own.
    expect(
      visibility(
        context({
          settings: { ...settings, lazyToolSearchEnabled: false },
          rarelyUsedToolsSearchableSessionIds: searchable,
        }),
      ),
    ).toEqual(["upfront", "upfront"]);
    // The page context reads the revision for the page's configured sessions.
    rarelyUsed.mockResolvedValue(searchable);
    await withPageContext([row], settings, (env) => {
      expect(env.rarelyUsedToolsSearchableSessionIds).toEqual(searchable);
    });
    expect(rarelyUsed.mock.calls.at(-1)?.slice(1)).toEqual([row.workspaceId, [row.id]]);
  });

  test("no router for none without deferred enabled MCPs or retained router", () => {
    const row = session(
      { from: "none", humanInput: false, skills: false },
      {
        firstPartyMcpTools: [],
      },
    );
    const input = sessionEffectiveToolProjectionInput(
      row,
      [
        { kind: "mcp", id: "opengeni", eager: true },
        { kind: "mcp", id: "files" },
      ],
      context(),
    );
    expect(input.environment.hasDeferredTools).toBe(false);
    expect(input.routerToolNames).toEqual([]);
    expect(
      sessionEffectiveToolProjectionInput(row, [], context({ routerInHistory: true }))
        .routerToolNames,
    ).toEqual(["tool_search", "tool_list"]);
    const history = context({ routerHistorySessionIds: new Set([row.id]) });
    expect(sessionEffectiveToolProjectionInput(row, [], history).routerToolNames).toEqual([
      "tool_search",
      "tool_list",
    ]);
    expect(
      sessionEffectiveToolProjectionInput(
        { ...row, id: "55555555-5555-4555-8555-555555555555" },
        [],
        history,
      ).routerToolNames,
    ).toEqual([]);
  });

  test("media on predicts the router before any media provider is attached, as the worker does", () => {
    const row = session(
      { from: "none", humanInput: false, skills: false, media: true },
      { firstPartyMcpTools: [] },
    );
    const input = sessionEffectiveToolProjectionInput(
      row,
      [{ kind: "mcp", id: "opengeni", eager: true }],
      context(),
    );
    expect(input.environment.hasDeferredTools).toBe(true);
    expect(input.routerToolNames.length).toBeGreaterThan(0);
  });

  test("configured recovery tools exist even with no first-party selection", () => {
    const row = session("none", { firstPartyMcpTools: [], sandboxBackend: "local" });
    const names = projected(row).effectiveTools!.tools.map((tool) => tool.name);
    expect(names).toContain("opengeni__wait_for_input");
    expect(names).toContain("opengeni__command_read");
    expect(names).toContain("opengeni__command_wait");
    expect(names).not.toContain("opengeni__set_session_title");
  });

  test("background-command tools need a sandbox or Connected Machine", () => {
    for (const capabilities of ["none", "all"] as const) {
      const detached = projected(session(capabilities, { sandboxBackend: "none" }));
      const detachedNames = detached.effectiveTools!.tools.map((tool) => tool.name);
      // Without compute, a "none" agent has nothing that could resume a wait.
      expect(detachedNames.includes("opengeni__wait_for_input")).toBe(capabilities === "all");
      expect(detachedNames).not.toContain("opengeni__command_read");
      expect(detachedNames).not.toContain("opengeni__command_wait");

      const managed = projected(session(capabilities, { sandboxBackend: "local" }));
      expect(managed.effectiveTools!.tools).toContainEqual(
        expect.objectContaining({ name: "opengeni__command_read", capability: "sandbox" }),
      );
      expect(managed.effectiveTools!.tools.map((tool) => tool.name)).toContain(
        "opengeni__command_wait",
      );

      const sandboxId = "44444444-4444-4444-8444-444444444444";
      const machine = projected(
        session(capabilities, { sandboxBackend: "none", activeSandboxId: sandboxId }),
        context({ activeSandboxBackends: new Map([[sandboxId, "selfhosted"]]) }),
      );
      const machineNames = machine.effectiveTools!.tools.map((tool) => tool.name);
      expect(machineNames).toContain("opengeni__command_read");
      expect(machineNames).toContain("opengeni__command_wait");
    }
  });

  test("code search follows frozen session, deployment key, workspace off and sandbox", () => {
    const row = session("none", { sandboxBackend: "local", codeSearchEnabled: true });
    const env = context({
      settings: { ...settings, codeSearchMode: "opt_in", jevApiKey: "test-code-search" },
    });
    const input = sessionEffectiveToolProjectionInput(row, [], env);
    expect(input.sandboxToolNames).toContain("code_search");
    expect(input.upfrontToolNames.has("code_search")).toBe(true);
    for (const [current, disabled] of [
      [{ ...row, codeSearchEnabled: false }, env],
      [{ ...row, sandboxBackend: "none" as const }, env],
      [row, { ...env, workspaceSettings: { codeSearchEnabled: false } }],
      [row, { ...env, settings: { ...env.settings, jevApiKey: undefined } }],
    ] as const) {
      expect(
        sessionEffectiveToolProjectionInput(current, [], disabled).sandboxToolNames,
      ).not.toContain("code_search");
    }
  });

  test("SuperGrok hosted web and X search follow deployment flags", () => {
    const env = context({ settings: { ...settings, supergrokSubscriptionEnabled: true } });
    const model = configuredModels(withXaiSubscriptionCatalogProvider(env.settings)).find(
      (candidate) => candidate.id.startsWith("supergrok/"),
    )!;
    const row = session("all", { model: model.id });
    const input = sessionEffectiveToolProjectionInput(row, [], env);
    expect(input.hostedToolNames).toEqual(["web_search", "x_search"]);
    expect(
      sessionEffectiveToolProjectionInput(row, [], {
        ...env,
        settings: { ...env.settings, webSearchEnabled: false },
      }).hostedToolNames,
    ).toEqual([]);
  });
});

describe("provider web search projection", () => {
  const providerSettings = (overrides: Partial<typeof settings> = {}) => {
    const current = configuredModels(settings)[0]!.capabilities;
    return testSettings({
      ...settings,
      webSearchProvider: "tinyfish",
      webSearchApiKey: "tinyfish-key",
      modelProvidersJson: JSON.stringify([
        {
          id: "acme",
          api: "chat",
          baseUrl: "https://acme.example/v1",
          apiKey: "fake-test-key",
          models: [
            {
              id: "acme/no-search",
              upstreamModelId: "no-search",
              capabilities: {
                ...current,
                hostedTools: {
                  ...current.hostedTools,
                  webSearch: { upstream: "unknown", runnable: false },
                },
              },
            },
          ],
        },
      ]),
      ...overrides,
    });
  };
  const names = (row: ReturnType<typeof session>, env: SessionEffectiveToolsContext) =>
    projected(row, env)
      .effectiveTools!.tools.filter((tool) => tool.capability === "webSearch")
      .map((tool) => [tool.name, tool.source, tool.visibility]);

  test("a model without hosted search reports the provider tools upfront", () => {
    const env = context({ settings: providerSettings() });
    expect(names(session("all", { model: "acme/no-search" }), env)).toEqual([
      ["web_search", "runtime", "upfront"],
      ["web_fetch", "runtime", "upfront"],
    ]);
    const result = projected(session("all", { model: "acme/no-search" }), env).effectiveTools!;
    expect(result.capabilities.webSearch).toBe(true);
    expect(result.unavailable).not.toContain("webSearch");
  });

  test("hosted search is kept in fallback mode and replaced in replace mode", () => {
    expect(names(session(), context({ settings: providerSettings() }))).toEqual([
      ["web_search", "hosted", "upfront"],
    ]);
    expect(
      names(
        session(),
        context({ settings: providerSettings({ webSearchProviderMode: "replace" }) }),
      ),
    ).toEqual([
      ["web_search", "runtime", "upfront"],
      ["web_fetch", "runtime", "upfront"],
    ]);
  });

  test("a workspace with Opengeni credits off is not shown paid provider tools", () => {
    const row = session("all", { model: "acme/no-search" });
    // Tinyfish is free by default; an explicit price makes both tools billed.
    const paid = {
      billingMode: "stripe" as const,
      webSearchPricingJson: JSON.stringify({ searchMicros: 5_000, fetchMicros: 1_000 }),
    };
    const billed = providerSettings(paid);
    const creditsOff = { allowCreditModels: false };
    expect(names(row, context({ settings: billed, workspaceSettings: creditsOff }))).toEqual([]);
    // Replace mode falls back to the model's hosted search.
    expect(
      names(
        session(),
        context({
          settings: providerSettings({ ...paid, webSearchProviderMode: "replace" }),
          workspaceSettings: creditsOff,
        }),
      ),
    ).toEqual([["web_search", "hosted", "upfront"]]);
    expect(
      names(row, context({ settings: billed, workspaceSettings: { allowCreditModels: true } })),
    ).toEqual([
      ["web_search", "runtime", "upfront"],
      ["web_fetch", "runtime", "upfront"],
    ]);
  });

  test("unconfigured deployments and disabled web search offer nothing new", () => {
    const row = session("all", { model: "acme/no-search" });
    expect(
      names(row, context({ settings: providerSettings({ webSearchProvider: undefined }) })),
    ).toEqual([]);
    const disabled = session({ webSearch: false } as AgentCapabilities, {
      model: "acme/no-search",
    });
    expect(names(disabled, context({ settings: providerSettings() }))).toEqual([]);
  });

  test("a credit-billed model on a billed deployment is shown the billed tools, not hosted search", () => {
    // The default model is credit-billed and has hosted search.
    const billed = providerSettings({ billingMode: "stripe" });
    expect(names(session(), context({ settings: billed }))).toEqual([
      ["web_search", "runtime", "upfront"],
      ["web_fetch", "runtime", "upfront"],
    ]);
    expect(
      projected(session(), context({ settings: billed })).effectiveTools!.capabilities,
    ).toMatchObject({ webSearch: true });
    const hosted = [["web_search", "hosted", "upfront"]];
    // CloudGeni's host account (a legacy billing account) keeps hosted search.
    expect(
      names(
        session("all", { accountId: "25eacc5d-f383-4f79-910a-b3d11dbf1310" }),
        context({ settings: billed }),
      ),
    ).toEqual(hosted);
    // So does every account when the operator turned the charges off.
    expect(
      names(
        session(),
        context({
          settings: providerSettings({
            billingMode: "stripe",
            paidHostedToolsCreditBilling: false,
          }),
        }),
      ),
    ).toEqual(hosted);
  });
});
