import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as codex from "@opengeni/codex";
import {
  applyModelCatalogDocument,
  configuredModels,
  DEFAULT_OPENROUTER_MODEL_ID,
  OPENGENI_OPENROUTER_MODELS,
  withCodexCatalogProvider,
  type Settings,
} from "@opengeni/config";
import type { AccessGrant, WorkspaceModelPolicyContract } from "@opengeni/contracts";
import {
  applyCreditDebitAfterUse,
  applyCreditLedgerEntry,
  connectSubscriptionCoreXaiConnection,
  createDb,
  encryptEnvironmentValue,
  saveNewSessionDraftInTransaction,
  withWorkspaceSubjectRls,
  type Database,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import type { ApiRouteDeps, SessionWorkflowClient } from "../src";
import {
  getActorNewSessionModelChoice,
  getActorNewSessionDraft,
  saveActorNewSessionDraft,
} from "../src/application/new-session-drafts";
import {
  assertReasoningEffortOffered,
  clampReasoningEffortForConfiguredModel,
  creditsDefaultSessionModel,
  fitInheritedReasoningEffort,
  fitSavedReasoningEffort,
  loadWorkspaceClaudeSubscriptionReadiness,
  resolveDefaultSessionModel,
  resolveDefaultSessionModelForSelections,
  selectAgentSessionModel,
  withAgentReasoningEffort,
  selectDefaultSessionModel,
} from "../src/default-session-model";
import { createSessionForRequest } from "../src/domain/sessions/create";
import { resolveWorkspaceModelSelection } from "../src/model-catalog";

test("scoped grants choose a funded credit model without overriding saved choices", () => {
  const settings = hostedSettings();
  const creditBalance = {
    accountId: crypto.randomUUID(),
    balanceMicros: 10_000_000,
    generalBalanceMicros: 0,
    currency: "usd" as const,
    updatedAt: new Date().toISOString(),
    promotionalCredits: [
      {
        grantId: crypto.randomUUID(),
        label: "Welcome credits",
        remainingMicros: 10_000_000,
        eligibleModelIds: ["gpt-6-sol"],
      },
    ],
  };
  const input = {
    settings,
    selections: selections(settings),
    workspaceDefaults: null,
    creditsAvailable: true,
    creditBalance,
  };
  expect(selectDefaultSessionModel(input).model).toBe("gpt-6-sol");
  expect(
    selectDefaultSessionModel({
      ...input,
      workspaceDefaults: {
        model: "gpt-6-astra",
        reasoningEffort: "high",
      },
    }).model,
  ).toBe("gpt-6-astra");
});

test("an already-read catalog balance needs no second ledger read, including an empty balance", async () => {
  const settings = hostedSettings();
  const accountId = crypto.randomUUID();
  const balance = {
    accountId,
    balanceMicros: 10_000_000,
    generalBalanceMicros: 0,
    currency: "usd" as const,
    updatedAt: new Date().toISOString(),
    promotionalCredits: [
      {
        grantId: crypto.randomUUID(),
        label: "Scoped credits",
        remainingMicros: 10_000_000,
        eligibleModelIds: ["gpt-6-sol"],
      },
    ],
  };
  // A read on this object fails: the resolver must consume the supplied
  // request snapshot rather than fetch a potentially different ledger state.
  const noDatabase = {} as Database;
  const input = {
    settings,
    accountId,
    workspaceSettings: {},
    selections: selections(settings),
    organizationDefaults: null,
  };
  expect(
    await resolveDefaultSessionModelForSelections(noDatabase, {
      ...input,
      creditBalance: balance,
    }),
  ).toMatchObject({ model: "gpt-6-sol", source: "credits" });
  expect(
    await resolveDefaultSessionModelForSelections(noDatabase, {
      ...input,
      creditBalance: { ...balance, balanceMicros: 0, promotionalCredits: [] },
    }),
  ).toMatchObject({ model: DEFAULT_OPENROUTER_MODEL_ID, source: "deployment" });
  expect(
    await resolveDefaultSessionModelForSelections(noDatabase, {
      ...input,
      workspaceSettings: { sessionDefaults: { model: "gpt-6-astra", reasoningEffort: "high" } },
      creditBalance: balance,
    }),
  ).toMatchObject({ model: "gpt-6-astra", source: "workspace" });
});

// A deployment shaped like the hosted one: a free OpenRouter default, the
// Opengeni credits catalog, and both connected-subscription rails enabled.
function hostedSettings(overrides: Partial<Settings> = {}): Settings {
  return testSettings({
    openrouterApiKey: "openrouter-test-key",
    resolvedOpenRouterModelsJson: JSON.stringify(OPENGENI_OPENROUTER_MODELS),
    openaiModel: DEFAULT_OPENROUTER_MODEL_ID,
    openaiAllowedModels: "gpt-6-astra,gpt-6-sol,gpt-6-luna",
    billingMode: "stripe",
    codexSubscriptionEnabled: true,
    supergrokSubscriptionEnabled: true,
    environmentsEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    ...overrides,
  });
}

function selections(
  settings: Settings,
  state: {
    codex?: boolean;
    supergrok?: boolean;
    policy?: WorkspaceModelPolicyContract | null;
  } = {},
) {
  return resolveWorkspaceModelSelection({
    settings,
    policy: state.policy ?? null,
    codexSubscriptionActive: state.codex === true,
    xaiSubscriptionActive: state.supergrok === true,
  });
}

function decide(
  settings: Settings,
  state: Parameters<typeof selections>[1] & {
    credits?: boolean;
    workspaceDefaults?: { model: string; reasoningEffort: "low" | "medium" | "high" | "xhigh" };
    organizationDefaults?: {
      model: string;
      reasoningEffort: "low" | "medium" | "high" | "xhigh";
    };
  } = {},
) {
  return selectDefaultSessionModel({
    settings,
    selections: selections(settings, state),
    workspaceDefaults: state.workspaceDefaults ?? null,
    organizationDefaults: state.organizationDefaults ?? null,
    creditsAvailable: state.credits === true,
  });
}

describe("lists that include newer versions keep their derived default", () => {
  // A catalog whose newer Codex versions supersede older ones, in either order:
  // a newer version listed first must not become the derived default.
  function newerCatalog(order: "newer-first" | "older-first") {
    const base = hostedSettings();
    const capabilities = configuredModels(withCodexCatalogProvider(base))[0]!.capabilities;
    const codexModel = (slug: string, supersedes?: string) => ({
      id: `codex/${slug}`,
      upstreamModelId: slug,
      label: slug,
      capabilities,
      ...(supersedes ? { supersedes: `codex/${supersedes}` } : {}),
    });
    const models = [
      codexModel("gpt-6.2-astra", "gpt-6-astra"),
      codexModel("gpt-6.1-sol"),
      codexModel("gpt-6-astra"),
    ];
    return applyModelCatalogDocument(base, {
      schemaVersion: 1,
      builtInModels: ["gpt-6-sol"],
      codexModels: order === "newer-first" ? models : models.toReversed(),
    });
  }
  const astraOnly = (includeNewerModels: boolean): WorkspaceModelPolicyContract => ({
    allowedProviders: null,
    allowedModels: ["codex/gpt-6-astra"],
    includeNewerModels,
  });

  for (const order of ["newer-first", "older-first"] as const) {
    test(`the listed model stays the default (${order})`, () => {
      const settings = newerCatalog(order);
      const exact = decide(settings, { codex: true, policy: astraOnly(false) });
      const newer = decide(settings, { codex: true, policy: astraOnly(true) });
      expect(exact).toMatchObject({ model: "codex/gpt-6-astra", source: "subscription" });
      expect(newer).toEqual(exact);
      // The newer version is allowed and marked, so pickers still offer it.
      const astra62 = selections(settings, { codex: true, policy: astraOnly(true) }).find(
        (selection) => selection.model.id === "codex/gpt-6.2-astra",
      );
      expect(astra62).toMatchObject({
        policyAllowed: true,
        allowedOnlyAsNewerVersion: true,
        newerVersionOf: ["codex/gpt-6-astra"],
      });
    });
  }

  test("a newer version becomes the default only when nothing listed can run", () => {
    const settings = newerCatalog("newer-first");
    const catalog = selections(settings, { codex: true, policy: astraOnly(true) }).map(
      (selection) =>
        selection.model.id === "codex/gpt-6-astra"
          ? {
              ...selection,
              credentialReadiness: {
                ...selection.credentialReadiness,
                status: "not_ready" as const,
              },
              availability: {
                status: "unavailable" as const,
                selectable: false as const,
                reason: "credential_not_ready" as const,
                checkedAt: null,
              },
            }
          : selection,
    );
    expect(
      selectDefaultSessionModel({
        settings,
        selections: catalog,
        workspaceDefaults: null,
        creditsAvailable: false,
      }),
    ).toMatchObject({ model: "codex/gpt-6.2-astra", source: "subscription" });
  });
});

describe("an agent's own model", () => {
  const settings = testSettings({});
  const choose = (agent: { model: string | null; reasoningEffort: string | null } | null) =>
    selectAgentSessionModel({ settings, selections: selections(settings), agent });

  test("comes with its reasoning level, or the model's own default", () => {
    expect(choose({ model: "gpt-5.6-sol", reasoningEffort: "low" })).toEqual({
      model: "gpt-5.6-sol",
      reasoningEffort: "low",
      source: "agent",
    });
    expect(choose({ model: "gpt-5.6-sol", reasoningEffort: null })?.reasoningEffort).toBe("high");
    // A level the model doesn't offer comes down to one it does; a stored
    // value that is no level at all reads as none.
    expect(choose({ model: "gpt-5.6-sol", reasoningEffort: "minimal" })?.reasoningEffort).toBe(
      "high",
    );
    expect(choose({ model: "gpt-5.6-sol", reasoningEffort: "loud" })?.reasoningEffort).toBe("high");
  });

  test("its reasoning level alone goes with the workspace default model", () => {
    const resolved = {
      model: "scripted-model",
      reasoningEffort: "high",
      source: "deployment",
    } as const;
    const withLevel = (agent: { reasoningEffort: string | null } | null) =>
      withAgentReasoningEffort(resolved, { settings, selections: selections(settings), agent });
    expect(withLevel({ reasoningEffort: "low" })).toEqual({ ...resolved, reasoningEffort: "low" });
    // A level above what the model offers comes down to its highest.
    const medium = selections(settings).map((selection) => ({
      ...selection,
      model: {
        ...selection.model,
        capabilities: {
          ...selection.model.capabilities,
          reasoning: {
            ...selection.model.capabilities.reasoning,
            efforts: ["low" as const, "medium" as const],
          },
        },
      },
    }));
    expect(
      withAgentReasoningEffort(resolved, {
        settings,
        selections: medium,
        agent: { reasoningEffort: "xhigh" },
      }).reasoningEffort,
    ).toBe("medium");
    // A level below everything the model offers keeps the level the work
    // would have had: the workspace's, not the model's own default (high).
    const workspaceLow = { ...resolved, reasoningEffort: "low" } as const;
    expect(
      withAgentReasoningEffort(workspaceLow, {
        settings,
        selections: selections(settings),
        agent: { reasoningEffort: "minimal" },
      }),
    ).toBe(workspaceLow);
    // No agent, no level, or a stored value that is no level: unchanged.
    expect(withLevel(null)).toBe(resolved);
    expect(withLevel({ reasoningEffort: null })).toBe(resolved);
    expect(withLevel({ reasoningEffort: "loud" })).toBe(resolved);
    // A default model the catalog doesn't list is left alone.
    const unlisted = { ...resolved, model: "no-such-model" };
    expect(
      withAgentReasoningEffort(unlisted, {
        settings,
        selections: selections(settings),
        agent: { reasoningEffort: "low" },
      }),
    ).toBe(unlisted);
  });

  test("is skipped when there is none or the workspace can't select it", () => {
    expect(choose(null)).toBeNull();
    expect(choose({ model: null, reasoningEffort: "low" })).toBeNull();
    expect(choose({ model: "no-such-model", reasoningEffort: null })).toBeNull();
    // A subscription model nobody connected.
    const codexSettings = testSettings({ codexSubscriptionEnabled: true });
    const codexModel = selections(codexSettings).find(
      (selection) => !selection.availability.selectable,
    );
    if (codexModel) {
      expect(
        selectAgentSessionModel({
          settings: codexSettings,
          selections: selections(codexSettings),
          agent: { model: codexModel.model.id, reasoningEffort: null },
        }),
      ).toBeNull();
    }
  });
});

describe("default model precedence", () => {
  test("neither a subscription nor credits keeps the free deployment default", () => {
    const settings = hostedSettings();
    // The deployment effort (high) fitted to what the free model offers.
    expect(decide(settings)).toEqual({
      model: DEFAULT_OPENROUTER_MODEL_ID,
      reasoningEffort: "medium",
      source: "deployment",
    });
  });

  test("a stably blocked deployment default falls back with the model's own effort", () => {
    const settings = hostedSettings({
      openaiModel: "codex/gpt-6-sol",
      openaiAllowedModels: "gpt-6-luna",
      openaiReasoningEffort: "low",
    });
    const catalog = selections(settings).map((selection) => ({
      ...selection,
      model: {
        ...selection.model,
        capabilities: {
          ...selection.model.capabilities,
          reasoning: { ...selection.model.capabilities.reasoning, defaultEffort: "high" as const },
        },
      },
    }));
    const result = selectDefaultSessionModel({
      settings,
      selections: catalog,
      workspaceDefaults: null,
      creditsAvailable: false,
    });
    expect(result).toEqual({
      model: "gpt-6-luna",
      reasoningEffort: "high",
      source: "deployment",
    });
    expect(result.reasoningEffort).not.toBe(settings.openaiReasoningEffort);
  });

  test("provider health and resolver uncertainty preserve the stably admissible default", () => {
    const settings = hostedSettings({
      openaiProvider: "azure",
      openaiModel: "gpt-6-luna",
      azureOpenaiBaseUrl: "https://fixture.openai.azure.com/openai/v1",
      azureOpenaiApiKey: undefined,
      azureOpenaiAdToken: undefined,
      openaiReasoningEffort: "low",
    });
    expect(decide(settings)).toEqual({
      model: "gpt-6-luna",
      reasoningEffort: "low",
      source: "deployment",
    });
  });

  test("a connected ChatGPT/Codex subscription makes its default model the default", () => {
    expect(decide(hostedSettings(), { codex: true })).toEqual({
      model: "codex/gpt-6.3-astra",
      reasoningEffort: "high",
      source: "subscription",
    });
  });

  test("the deployment effort is fitted to a deployment default model that cannot run it", () => {
    // Sonnet 4.6 offers low to max; the deployment-wide default is xhigh.
    const settings = testSettings({
      bedrockRegion: "eu-north-1",
      openaiModel: "bedrock/eu.anthropic.claude-sonnet-4-6",
      openaiAllowedModels: "bedrock/eu.anthropic.claude-sonnet-4-6",
      openaiReasoningEffort: "xhigh",
    });
    expect(decide(settings)).toEqual({
      model: "bedrock/eu.anthropic.claude-sonnet-4-6",
      reasoningEffort: "high",
      source: "deployment",
    });
    // Sessions and schedules that name the model but no effort fit it the same way.
    expect(
      fitInheritedReasoningEffort(settings, "bedrock/eu.anthropic.claude-sonnet-4-6", "xhigh"),
    ).toBe("high");
    expect(
      fitInheritedReasoningEffort(settings, "bedrock/eu.anthropic.claude-sonnet-4-6", "max"),
    ).toBe("max");
    // A model the catalog cannot resolve keeps the effort; admission refuses it.
    expect(fitInheritedReasoningEffort(settings, "not-configured", "xhigh")).toBe("xhigh");
    // Efforts below what the model offers are kept: raising them would switch thinking on.
    for (const low of ["none", "minimal"] as const) {
      expect(
        fitInheritedReasoningEffort(settings, "bedrock/eu.anthropic.claude-sonnet-4-6", low),
      ).toBe(low);
      expect(decide({ ...settings, openaiReasoningEffort: low })).toEqual({
        model: "bedrock/eu.anthropic.claude-sonnet-4-6",
        reasoningEffort: low,
        source: "deployment",
      });
    }
  });

  test("a chosen effort the model does not offer is refused, and a saved one is fitted", () => {
    const settings = testSettings({
      bedrockRegion: "eu-north-1",
      openaiAllowedModels: "bedrock/eu.anthropic.claude-sonnet-4-6",
      supergrokSubscriptionEnabled: true,
    });
    const sonnet = "bedrock/eu.anthropic.claude-sonnet-4-6";
    expect(() => assertReasoningEffortOffered(settings, sonnet, "xhigh")).toThrow(
      `model "${sonnet}" does not offer reasoning effort "xhigh" (it offers: low, medium, high, max)`,
    );
    expect(() => assertReasoningEffortOffered(settings, "supergrok/grok-4.7", "max")).toThrow(
      "it offers: low, medium, high, xhigh",
    );
    expect(fitSavedReasoningEffort(settings, sonnet, "xhigh")).toBe("high");
    expect(fitSavedReasoningEffort(settings, "supergrok/grok-4.7", "max")).toBe("xhigh");
    // What runs today without being offered is still accepted, and unchanged.
    for (const effort of ["none", "minimal", "low", "max"] as const) {
      expect(() => assertReasoningEffortOffered(settings, sonnet, effort)).not.toThrow();
      expect(fitSavedReasoningEffort(settings, sonnet, effort)).toBe(effort);
    }
    expect(() => assertReasoningEffortOffered(settings, sonnet, undefined)).not.toThrow();
    expect(() => assertReasoningEffortOffered(settings, "not-configured", "max")).not.toThrow();
  });

  test("a connected SuperGrok subscription is used when it is the only one", () => {
    expect(decide(hostedSettings(), { supergrok: true })).toEqual({
      model: "supergrok/grok-4.7",
      reasoningEffort: "high",
      source: "subscription",
    });
  });

  test("a subscription wins over an Opengeni credit balance", () => {
    expect(decide(hostedSettings(), { codex: true, credits: true }).source).toBe("subscription");
  });

  test("an Opengeni credit balance selects GPT-6 Luna at extra high reasoning", () => {
    expect(decide(hostedSettings(), { credits: true })).toEqual({
      model: "gpt-6-luna",
      reasoningEffort: "xhigh",
      source: "credits",
    });
  });

  test("the credits default model and effort are deployment-configurable", () => {
    expect(
      decide(
        hostedSettings({
          creditsDefaultModel: "gpt-6-sol",
          creditsDefaultReasoningEffort: "medium",
        }),
        { credits: true },
      ),
    ).toEqual({ model: "gpt-6-sol", reasoningEffort: "medium", source: "credits" });
  });

  test("the credits effort is clamped to the highest one the model supports", () => {
    expect(
      decide(hostedSettings({ openaiAllowedReasoningEfforts: "low,medium,high" }), {
        credits: true,
      }),
    ).toEqual({ model: "gpt-6-luna", reasoningEffort: "high", source: "credits" });
  });

  test("an unselectable credits default falls back to the first selectable credits model", () => {
    const settings = hostedSettings();
    expect(
      decide(settings, {
        credits: true,
        policy: {
          allowedProviders: null,
          allowedModels: [DEFAULT_OPENROUTER_MODEL_ID, "gpt-6-sol"],
        },
      }),
    ).toEqual({ model: "gpt-6-sol", reasoningEffort: "high", source: "credits" });
  });

  test("credits never replace a deployment default that is already credits-billed", () => {
    const settings = hostedSettings({ openaiModel: "gpt-6-astra" });
    expect(decide(settings, { credits: true })).toEqual({
      model: "gpt-6-astra",
      reasoningEffort: settings.openaiReasoningEffort,
      source: "deployment",
    });
  });

  test("a credits-billed deployment default that is the credits default model takes the credits effort", () => {
    const settings = hostedSettings({ openaiModel: "gpt-6-luna", openaiReasoningEffort: "low" });
    // Credit holders (for example the verified-signup trial) get the credits
    // default effort on the unchanged deployment default model.
    expect(decide(settings, { credits: true })).toEqual({
      model: "gpt-6-luna",
      reasoningEffort: "xhigh",
      source: "credits",
    });
    // Without credits the deployment default keeps the deployment effort.
    expect(decide(settings)).toEqual({
      model: "gpt-6-luna",
      reasoningEffort: "low",
      source: "deployment",
    });
    expect(
      creditsDefaultSessionModel({
        settings,
        selections: selections(settings),
        workspaceSettings: {},
      }),
    ).toEqual({ model: "gpt-6-luna", reasoningEffort: "xhigh", source: "credits" });
    // A subscription still wins.
    expect(decide(settings, { codex: true, credits: true }).source).toBe("subscription");
  });

  test("a saved workspace default is an explicit choice that beats subscriptions and credits", () => {
    expect(
      decide(hostedSettings(), {
        codex: true,
        credits: true,
        workspaceDefaults: { model: DEFAULT_OPENROUTER_MODEL_ID, reasoningEffort: "medium" },
      }),
    ).toEqual({
      model: DEFAULT_OPENROUTER_MODEL_ID,
      reasoningEffort: "medium",
      source: "workspace",
    });
  });

  test("a saved workspace effort the model no longer supports is clamped", () => {
    expect(
      decide(hostedSettings({ openaiAllowedReasoningEfforts: "low,medium,high" }), {
        workspaceDefaults: { model: "gpt-6-sol", reasoningEffort: "xhigh" },
      }),
    ).toEqual({ model: "gpt-6-sol", reasoningEffort: "high", source: "workspace" });
  });

  test("a workspace without its own default follows the organization's", () => {
    expect(
      decide(hostedSettings(), {
        codex: true,
        credits: true,
        organizationDefaults: { model: DEFAULT_OPENROUTER_MODEL_ID, reasoningEffort: "low" },
      }),
    ).toEqual({
      model: DEFAULT_OPENROUTER_MODEL_ID,
      reasoningEffort: "low",
      source: "organization",
    });
    // The workspace's own default wins over the organization's.
    expect(
      decide(hostedSettings(), {
        workspaceDefaults: { model: "gpt-6-sol", reasoningEffort: "high" },
        organizationDefaults: { model: DEFAULT_OPENROUTER_MODEL_ID, reasoningEffort: "low" },
      }),
    ).toEqual({ model: "gpt-6-sol", reasoningEffort: "high", source: "workspace" });
    // An organization default this workspace can't run falls through, like its own would.
    expect(
      decide(hostedSettings(), {
        credits: true,
        organizationDefaults: { model: "codex/gpt-6-sol", reasoningEffort: "high" },
      }),
    ).toEqual({ model: "gpt-6-luna", reasoningEffort: "xhigh", source: "credits" });
  });

  test("an unselectable saved workspace default falls through to the next rule", () => {
    expect(
      decide(hostedSettings(), {
        credits: true,
        workspaceDefaults: { model: "codex/gpt-6-sol", reasoningEffort: "high" },
      }),
    ).toEqual({ model: "gpt-6-luna", reasoningEffort: "xhigh", source: "credits" });
  });

  test("the credits selection is published only where credits are billed", () => {
    const stripe = hostedSettings();
    expect(
      creditsDefaultSessionModel({
        settings: stripe,
        selections: selections(stripe),
        workspaceSettings: {},
      }),
    ).toEqual({ model: "gpt-6-luna", reasoningEffort: "xhigh", source: "credits" });
    expect(
      creditsDefaultSessionModel({
        settings: stripe,
        selections: selections(stripe, { codex: true }),
        workspaceSettings: {},
      })?.source,
    ).toBe("subscription");
    const disabled = hostedSettings({ billingMode: "disabled" });
    expect(
      creditsDefaultSessionModel({
        settings: disabled,
        selections: selections(disabled),
        workspaceSettings: {},
      }),
    ).toBeNull();
  });

  test("a model without reasoning levels starts with the one every picker accepts", () => {
    const settings = hostedSettings({
      cursorSubscriptionEnabled: true,
      localEnginesUrl: "http://engines.example.test/v1",
      openaiReasoningEffort: "xhigh",
    });
    const input = {
      settings,
      selections: resolveWorkspaceModelSelection({
        settings,
        policy: null,
        codexSubscriptionActive: false,
        cursorModelIds: ["cursor/composer-2", "cursor/composer-2.5"],
      }),
      creditsAvailable: false,
    };
    expect(selectDefaultSessionModel({ ...input, workspaceDefaults: null })).toEqual({
      model: "cursor/composer-2.5",
      reasoningEffort: "low",
      source: "subscription",
    });
    expect(
      selectDefaultSessionModel({
        ...input,
        workspaceDefaults: { model: "cursor/composer-2", reasoningEffort: "high" },
      }),
    ).toEqual({ model: "cursor/composer-2", reasoningEffort: "low", source: "workspace" });
  });

  test("effort clamping stays within the model's supported efforts", () => {
    const settings = hostedSettings();
    const free = selections(settings).find(
      (selection) => selection.model.id === DEFAULT_OPENROUTER_MODEL_ID,
    )!.model;
    expect(clampReasoningEffortForConfiguredModel(free, "xhigh", "low")).toBe("medium");
    expect(clampReasoningEffortForConfiguredModel(free, "low", "medium")).toBe("low");
  });
});

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let db: Database;

let restoreModelsProbe = () => {};
beforeAll(async () => {
  const modelsProbe = spyOn(codex, "fetchCodexModels").mockResolvedValue({
    ok: true,
    status: 200,
    slugs: ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-sol", "gpt-6-luna"],
  });
  restoreModelsProbe = () => modelsProbe.mockRestore();
  shared = await acquireSharedTestDatabase("core-default-session-model");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error("Default model integration tests require real PostgreSQL");
    }
    available = false;
    return;
  }
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  restoreModelsProbe();
  await client?.close();
  await shared?.release();
}, 180_000);

async function workspaceFixture(): Promise<AccessGrant & { workspaceId: string }> {
  const subjectId = `user:default-model-${crypto.randomUUID()}`;
  const suffix = crypto.randomUUID();
  const [account] = await shared!.admin<{ id: string }[]>`
    insert into managed_accounts (name) values (${`default model account ${suffix}`}) returning id`;
  const [workspace] = await shared!.admin<{ id: string }[]>`
    insert into workspaces (account_id, name)
    values (${account!.id}, ${`default model workspace ${suffix}`}) returning id`;
  await shared!.admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  await shared!.admin`
    insert into workspace_memberships (workspace_id, account_id, subject_id, role)
    values (${workspace!.id}, ${account!.id}, ${subjectId}, 'owner')`;
  return {
    accountId: account!.id,
    workspaceId: workspace!.id,
    subjectId,
    permissions: ["sessions:read", "sessions:create"],
  };
}

async function addCredits(grant: AccessGrant & { workspaceId: string }) {
  await applyCreditLedgerEntry(db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    type: "test_credit",
    amountMicros: 5_000_000,
    sourceType: "test",
    sourceId: grant.workspaceId,
    idempotencyKey: `test:default-model-credit:${grant.workspaceId}`,
  });
}

async function connectCodex(settings: Settings, grant: AccessGrant & { workspaceId: string }) {
  // Migration 0680 seeds every organization enabled on the shared
  // subscription core, so a connected Codex subscription is a core
  // connection: the legacy credential tables are frozen and never read.
  const key = Buffer.from(settings.environmentsEncryptionKey!, "base64");
  const credential = encryptEnvironmentValue(
    key,
    JSON.stringify({ access_token: "test", refresh_token: "test", id_token: "test" }),
  );
  await shared!.admin`
    insert into subscription_connections (
      account_id, provider, kind, credential_encrypted, ownership, scope_kind,
      provider_account_id, plan_type, provider_state, expires_at, last_refresh_at
    ) values (
      ${grant.accountId}::uuid, 'codex', 'subscription', ${credential}, 'shared',
      'organization', ${`default-model-${grant.workspaceId}`}, 'pro',
      ${shared!.admin.json({ isFedramp: false })}::jsonb,
      ${new Date(Date.now() + 3_600_000).toISOString()}::timestamptz, now()
    )`;
}

async function spendCredits(grant: AccessGrant & { workspaceId: string }, amountMicros: number) {
  await applyCreditDebitAfterUse(db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    type: "model_usage",
    amountMicros,
    sourceType: "test_usage",
    sourceId: crypto.randomUUID(),
    idempotencyKey: `test:default-model-spend:${crypto.randomUUID()}`,
  });
}

async function addTrialCredit(grant: AccessGrant & { workspaceId: string }) {
  await applyCreditLedgerEntry(db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    type: "grant",
    amountMicros: 10_000_000,
    // Ledger source type of the one-time verified-signup trial grant (migration 0509).
    sourceType: "verified_signup_trial",
    sourceId: grant.subjectId,
    idempotencyKey: `test:default-model-trial:${grant.workspaceId}`,
  });
}

/** Give a subject an active organization membership with its own Personal workspace. */
async function organizationMember(accountId: string, subjectId: string): Promise<string> {
  const [personal] = await shared!.admin<{ id: string }[]>`
    insert into workspaces (account_id, name)
    values (${accountId}, ${`personal ${subjectId}`}) returning id`;
  await shared!.admin`
    insert into organization_memberships (account_id, subject_id, status, personal_workspace_id)
    values (${accountId}, ${subjectId}, 'active', ${personal!.id})`;
  await shared!.admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${personal!.id}, ${accountId})`;
  await shared!.admin`
    insert into workspace_memberships (workspace_id, account_id, subject_id, role)
    values (${personal!.id}, ${accountId}, ${subjectId}, 'owner')`;
  return personal!.id;
}

/**
 * Connect a personal SuperGrok account on the shared core, the way the
 * SuperGrok connect route does: only in the person's own Personal workspace.
 */
async function connectPersonalSupergrok(
  settings: Settings,
  grant: AccessGrant & { workspaceId: string },
  personalWorkspaceId: string,
) {
  return await connectSubscriptionCoreXaiConnection(db, {
    accountId: grant.accountId,
    workspaceId: personalWorkspaceId,
    subjectId: grant.subjectId,
    personal: true,
    encryptionKey: Buffer.from(settings.environmentsEncryptionKey!, "base64"),
    tokens: { accessToken: `default-model-${crypto.randomUUID()}`, refreshToken: "refresh" },
    identitySubject: `default-model-${crypto.randomUUID()}`,
    accountEmail: null,
    label: "personal SuperGrok",
    expiresAt: new Date(Date.now() + 86_400_000),
    connectedBySubjectId: grant.subjectId,
  });
}

function routeDeps(settings: Settings): ApiRouteDeps {
  const noop = async () => undefined;
  return {
    settings,
    db,
    bus: new MemoryEventBus(),
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      requestSessionWorkflowWakeDispatch: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
      syncScheduledTask: noop,
      deleteScheduledTaskSchedule: noop,
      triggerScheduledTask: noop,
    } as unknown as SessionWorkflowClient,
    objectStorage: null,
    githubStateSecret: "test",
    documentIndexer: { indexDocument: noop },
    getDocumentServices: () => ({}) as never,
  } as unknown as ApiRouteDeps;
}

describe("Claude pool readiness on the shared core", () => {
  test("the shared core answers readiness; an organization without a Claude pool is not ready", async () => {
    if (!available) return;
    const settings = hostedSettings({ claudeSubscriptionEnabled: true });
    const grant = await workspaceFixture();
    await organizationMember(grant.accountId, grant.subjectId);
    expect(await loadWorkspaceClaudeSubscriptionReadiness(db, settings, grant)).toEqual({
      workspace: false,
      organization: false,
    });
  }, 180_000);

  test("disabled Claude subscriptions short-circuit before any authority or metadata read", async () => {
    const unreadableDb = new Proxy({} as Database, {
      get() {
        throw new Error("Disabled Claude readiness must not access the database");
      },
    });
    const context = {
      accountId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      subjectId: "user:disabled-claude",
    };
    expect(
      await loadWorkspaceClaudeSubscriptionReadiness(
        unreadableDb,
        hostedSettings({ claudeSubscriptionEnabled: false }),
        context,
      ),
    ).toEqual({ workspace: false, organization: false });
  });
});

describe("server-side default model resolution", () => {
  test("automatic defaults skip a configured Codex model absent from the live account catalog", async () => {
    if (!available) return;
    const base = hostedSettings();
    const capabilities = configuredModels(withCodexCatalogProvider(base))[0]!.capabilities;
    const settings = applyModelCatalogDocument(base, {
      schemaVersion: 1,
      builtInModels: ["gpt-6-sol"],
      codexModels: [
        {
          id: "codex/gpt-6.1-sol",
          upstreamModelId: "gpt-6.1-sol",
          label: "GPT-6.1 Sol",
          capabilities,
        },
        { id: "codex/gpt-6-sol", upstreamModelId: "gpt-6-sol", label: "GPT-6 Sol", capabilities },
      ],
    });
    const grant = await workspaceFixture();
    await connectCodex(settings, grant);
    expect(
      await resolveDefaultSessionModel(db, settings, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId: grant.subjectId,
        workspaceSettings: {
          sessionDefaults: { model: "codex/gpt-6.1-sol", reasoningEffort: "high" },
        },
      }),
    ).toMatchObject({ model: "codex/gpt-6-sol", source: "subscription" });
  }, 180_000);

  test("resolves deployment, credits, and subscription defaults from workspace state", async () => {
    if (!available) return;
    const settings = hostedSettings();
    const grant = await workspaceFixture();
    const context = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
    };
    expect(await resolveDefaultSessionModel(db, settings, context)).toMatchObject({
      model: DEFAULT_OPENROUTER_MODEL_ID,
      source: "deployment",
    });
    await addCredits(grant);
    expect(await resolveDefaultSessionModel(db, settings, context)).toEqual({
      model: "gpt-6-luna",
      reasoningEffort: "xhigh",
      source: "credits",
    });
    await connectCodex(settings, grant);
    expect(await resolveDefaultSessionModel(db, settings, context)).toEqual({
      model: "codex/gpt-6.3-astra",
      reasoningEffort: "high",
      source: "subscription",
    });
    expect(
      await resolveDefaultSessionModel(db, settings, {
        ...context,
        workspaceSettings: {
          sessionDefaults: { model: DEFAULT_OPENROUTER_MODEL_ID, reasoningEffort: "medium" },
        },
      }),
    ).toEqual({
      model: DEFAULT_OPENROUTER_MODEL_ID,
      reasoningEffort: "medium",
      source: "workspace",
    });
  }, 180_000);

  test("an API create defaults to credits and refuses explicit subscriptions; an explicit credit model wins", async () => {
    if (!available) return;
    const settings = hostedSettings();
    const grant = await workspaceFixture();
    const deps = routeDeps(settings);
    const create = async (model?: string) =>
      await createSessionForRequest(deps, grant, grant.workspaceId, {
        initialMessage: "daily report",
        visibility: "workspace",
        resources: [],
        tools: [],
        ...(model ? { model } : {}),
        idempotencyKey: crypto.randomUUID(),
      });

    const free = await create();
    expect(free.model).toBe(DEFAULT_OPENROUTER_MODEL_ID);

    await addCredits(grant);
    const withCredits = await create();
    expect(withCredits.model).toBe("gpt-6-luna");
    expect(withCredits.reasoningEffort).toBe("xhigh");

    const explicit = await create(DEFAULT_OPENROUTER_MODEL_ID);
    expect(explicit.model).toBe(DEFAULT_OPENROUTER_MODEL_ID);

    await connectCodex(settings, grant);
    const withSubscription = await create();
    expect(withSubscription.model).toBe("gpt-6-luna");
    await expect(create("codex/gpt-6.2-astra")).rejects.toMatchObject({
      status: 403,
      cause: {
        allowed: false,
        code: "subscription_api_unavailable",
      },
    });

    // A subscription saved in the app must not become an API default either.
    await shared!.admin`
      update workspaces
      set settings = settings || ${shared!.admin.json({
        sessionDefaults: { model: "codex/gpt-6.2-astra", reasoningEffort: "high" },
      })}
      where id = ${grant.workspaceId}`;
    expect((await create()).model).toBe("gpt-6-luna");

    // A saved workspace default is read from the workspace row and wins.
    await shared!.admin`
      update workspaces
      set settings = settings || ${shared!.admin.json({
        sessionDefaults: { model: "gpt-6-sol", reasoningEffort: "medium" },
      })}
      where id = ${grant.workspaceId}`;
    const saved = await create();
    expect(saved.model).toBe("gpt-6-sol");
    expect(saved.reasoningEffort).toBe("medium");
  }, 180_000);

  test("new-chat drafts follow the default until the person picks a model", async () => {
    if (!available) return;
    const settings = hostedSettings();
    const grant = await workspaceFixture();
    const draftDeps = { db, settings, objectStorage: null };

    const empty = await getActorNewSessionDraft(draftDeps, grant, grant.workspaceId);
    expect(empty).toMatchObject({
      revision: 0,
      model: DEFAULT_OPENROUTER_MODEL_ID,
      modelProvided: false,
    });

    // An untouched composer saves the free default while following it.
    const following = await saveActorNewSessionDraft(draftDeps, grant, grant.workspaceId, {
      expectedRevision: 0,
      text: "hello",
      resources: [],
      tools: [],
      toolsProvided: false,
      model: empty.model,
      reasoningEffort: empty.reasoningEffort,
      latencyMode: "standard",
      modelProvided: false,
      options: {},
    });
    await addCredits(grant);
    const upgraded = await getActorNewSessionDraft(draftDeps, grant, grant.workspaceId);
    expect(upgraded).toMatchObject({
      revision: following.revision,
      text: "hello",
      model: "gpt-6-luna",
      reasoningEffort: "xhigh",
      modelProvided: false,
    });
    // Slack and other draft-reusing creates leave a followed model to the server.
    expect(
      await getActorNewSessionModelChoice(draftDeps, grant, grant.workspaceId),
    ).not.toHaveProperty("model");

    // A chosen model is never replaced.
    await saveActorNewSessionDraft(draftDeps, grant, grant.workspaceId, {
      expectedRevision: following.revision,
      text: "hello",
      resources: [],
      tools: [],
      toolsProvided: false,
      model: DEFAULT_OPENROUTER_MODEL_ID,
      reasoningEffort: "medium",
      latencyMode: "standard",
      modelProvided: true,
      options: {},
    });
    const chosen = await getActorNewSessionDraft(draftDeps, grant, grant.workspaceId);
    expect(chosen).toMatchObject({
      model: DEFAULT_OPENROUTER_MODEL_ID,
      reasoningEffort: "medium",
      modelProvided: true,
    });
    expect(await getActorNewSessionModelChoice(draftDeps, grant, grant.workspaceId)).toMatchObject({
      model: DEFAULT_OPENROUTER_MODEL_ID,
      reasoningEffort: "medium",
    });
  }, 180_000);

  test("a pre-marker draft holding the untouched default policy is upgraded", async () => {
    if (!available) return;
    const settings = hostedSettings();
    const grant = await workspaceFixture();
    await addCredits(grant);
    const saveLegacy = async (
      expectedRevision: number,
      reasoningEffort: "low" | "medium" | "high",
    ) =>
      await withWorkspaceSubjectRls(db, grant.workspaceId, grant.subjectId, (scoped) =>
        saveNewSessionDraftInTransaction(scoped, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: grant.subjectId,
          expectedRevision,
          text: "",
          resources: [],
          tools: [],
          toolsProvided: false,
          model: DEFAULT_OPENROUTER_MODEL_ID,
          reasoningEffort,
          latencyMode: "standard",
          options: {},
        }),
      );
    expect(settings.openaiReasoningEffort).toBe("high");
    const untouched = await saveLegacy(0, "high");
    expect(await getActorNewSessionDraft({ db, settings }, grant, grant.workspaceId)).toMatchObject(
      { model: "gpt-6-luna", reasoningEffort: "xhigh", modelProvided: false },
    );

    // A pre-marker draft that changed anything about the policy was a choice.
    await saveLegacy(untouched.revision, "medium");
    expect(await getActorNewSessionDraft({ db, settings }, grant, grant.workspaceId)).toMatchObject(
      {
        model: DEFAULT_OPENROUTER_MODEL_ID,
        reasoningEffort: "medium",
        modelProvided: true,
      },
    );
  }, 180_000);

  test("the verified-signup trial credit alone selects the credits default", async () => {
    if (!available) return;
    const settings = hostedSettings();
    const grant = await workspaceFixture();
    const context = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
    };
    await addTrialCredit(grant);
    expect(await resolveDefaultSessionModel(db, settings, context)).toEqual({
      model: "gpt-6-luna",
      reasoningEffort: "xhigh",
      source: "credits",
    });
    // A new chat that follows the default opens on the credits model too.
    expect(await getActorNewSessionDraft({ db, settings }, grant, grant.workspaceId)).toMatchObject(
      { model: "gpt-6-luna", reasoningEffort: "xhigh", modelProvided: false },
    );
    // A connected subscription still wins over the trial.
    await connectCodex(settings, grant);
    expect(await resolveDefaultSessionModel(db, settings, context)).toMatchObject({
      model: "codex/gpt-6.3-astra",
      source: "subscription",
    });
  }, 180_000);

  test("a scoped signup grant replaces an unfunded paid deployment default", async () => {
    if (!available) return;
    const settings = { ...hostedSettings(), openaiModel: "gpt-6-astra" };
    const grant = await workspaceFixture();
    await applyCreditLedgerEntry(db, {
      accountId: grant.accountId,
      amountMicros: 10_000_000,
      type: "grant",
      eligibleModelIds: ["gpt-6-sol"],
      idempotencyKey: crypto.randomUUID(),
    });
    const context = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
    };
    expect(await resolveDefaultSessionModel(db, settings, context)).toMatchObject({
      model: "gpt-6-sol",
      source: "credits",
    });
    expect(await getActorNewSessionDraft({ db, settings }, grant, grant.workspaceId)).toMatchObject(
      { model: "gpt-6-sol", modelProvided: false },
    );
  }, 180_000);

  test("a zero or negative balance falls back to the free default", async () => {
    if (!available) return;
    const settings = hostedSettings();
    const grant = await workspaceFixture();
    const context = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
    };
    await addTrialCredit(grant);
    expect(await resolveDefaultSessionModel(db, settings, context)).toMatchObject({
      source: "credits",
    });

    // Spending the whole trial leaves a zero balance: back to the free default.
    await spendCredits(grant, 10_000_000);
    expect(await resolveDefaultSessionModel(db, settings, context)).toEqual({
      model: DEFAULT_OPENROUTER_MODEL_ID,
      reasoningEffort: "medium",
      source: "deployment",
    });
    // Usage that settles after the balance ran out leaves it negative.
    await spendCredits(grant, 2_000_000);
    expect(await resolveDefaultSessionModel(db, settings, context)).toMatchObject({
      model: DEFAULT_OPENROUTER_MODEL_ID,
      source: "deployment",
    });
    // A top-up that only brings the balance back to zero is still not credits.
    await applyCreditLedgerEntry(db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      type: "test_credit",
      amountMicros: 2_000_000,
      sourceType: "test",
      sourceId: grant.workspaceId,
      idempotencyKey: `test:default-model-clear:${grant.workspaceId}`,
    });
    expect(await resolveDefaultSessionModel(db, settings, context)).toMatchObject({
      source: "deployment",
    });
    // A positive balance selects the credits default again.
    await addCredits(grant);
    expect(await resolveDefaultSessionModel(db, settings, context)).toEqual({
      model: "gpt-6-luna",
      reasoningEffort: "xhigh",
      source: "credits",
    });
  }, 180_000);

  test("one member's personal SuperGrok is never another member's default", async () => {
    if (!available) return;
    const settings = hostedSettings();
    const owner = await workspaceFixture();
    const other = { ...owner, subjectId: `user:default-model-${crypto.randomUUID()}` };
    await shared!.admin`
      insert into workspace_memberships (workspace_id, account_id, subject_id, role)
      values (${owner.workspaceId}, ${owner.accountId}, ${other.subjectId}, 'member')`;
    const ownerPersonal = await organizationMember(owner.accountId, owner.subjectId);
    await organizationMember(owner.accountId, other.subjectId);
    await connectPersonalSupergrok(settings, owner, ownerPersonal);
    const contextFor = (grant: typeof owner, workspaceId = grant.workspaceId) => ({
      accountId: grant.accountId,
      workspaceId,
      subjectId: grant.subjectId,
    });

    // The core projects a personal connection only in its owner's Personal
    // workspace: never in a shared workspace, and never for another member.
    expect(
      await resolveDefaultSessionModel(db, settings, contextFor(owner, ownerPersonal)),
    ).toMatchObject({ model: "supergrok/grok-4.7", source: "subscription" });
    for (const grant of [owner, other]) {
      expect(await resolveDefaultSessionModel(db, settings, contextFor(grant))).toMatchObject({
        model: DEFAULT_OPENROUTER_MODEL_ID,
        source: "deployment",
      });
    }
    await addCredits(owner);
    expect(await resolveDefaultSessionModel(db, settings, contextFor(other))).toMatchObject({
      model: "gpt-6-luna",
      source: "credits",
    });

    // Direct creates and draft projections use the caller's own authority.
    const draftDeps = { db, settings, objectStorage: null };
    expect(await getActorNewSessionDraft(draftDeps, other, other.workspaceId)).toMatchObject({
      model: "gpt-6-luna",
      modelProvided: false,
    });
    const created = await createSessionForRequest(routeDeps(settings), other, other.workspaceId, {
      initialMessage: "daily report",
      visibility: "workspace",
      resources: [],
      tools: [],
      idempotencyKey: crypto.randomUUID(),
    });
    expect(created.model).toBe("gpt-6-luna");
  }, 180_000);

  test("a keyed retry of an uninitialized shell keeps the shell's model", async () => {
    if (!available) return;
    const settings = hostedSettings();
    const grant = await workspaceFixture();
    const deps = routeDeps(settings);
    const idempotencyKey = crypto.randomUUID();
    const request = {
      initialMessage: "daily report",
      visibility: "workspace" as const,
      resources: [],
      tools: [],
      idempotencyKey,
    };
    const trigger = `fail_default_model_${crypto.randomUUID().replaceAll("-", "")}`;
    // Fail initial-event acceptance after the separately committed shell.
    await shared!.admin.unsafe(
      `CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.workspace_id = '${grant.workspaceId}'::uuid AND NEW.type = 'user.message' THEN RAISE EXCEPTION 'injected initialization failure'; END IF; RETURN NEW; END $$`,
    );
    await shared!.admin.unsafe(
      `CREATE TRIGGER ${trigger} BEFORE INSERT ON session_events FOR EACH ROW EXECUTE FUNCTION ${trigger}()`,
    );
    try {
      await expect(
        createSessionForRequest(deps, grant, grant.workspaceId, request),
      ).rejects.toThrow();
    } finally {
      await shared!.admin.unsafe(`DROP TRIGGER ${trigger} ON session_events`);
      await shared!.admin.unsafe(`DROP FUNCTION ${trigger}()`);
    }
    const shells = await shared!.admin<{ model: string }[]>`
      select model from sessions where workspace_id = ${grant.workspaceId}`;
    expect(shells).toEqual([{ model: DEFAULT_OPENROUTER_MODEL_ID }]);

    // Credits arrive before the retry; the shell's resolved default still wins.
    await addCredits(grant);
    const retried = await createSessionForRequest(deps, grant, grant.workspaceId, request);
    expect(retried.model).toBe(DEFAULT_OPENROUTER_MODEL_ID);
    // The deployment effort fitted to the free model.
    expect(retried.reasoningEffort).toBe("medium");
    // A fresh create without a key resolves again.
    const fresh = await createSessionForRequest(deps, grant, grant.workspaceId, {
      ...request,
      idempotencyKey: crypto.randomUUID(),
    });
    expect(fresh.model).toBe("gpt-6-luna");
  }, 180_000);

  test("a draft following the credits default moves to a later subscription", async () => {
    if (!available) return;
    const settings = hostedSettings();
    const grant = await workspaceFixture();
    const draftDeps = { db, settings, objectStorage: null };
    await addCredits(grant);
    // A credit-purchase return saves the credits default while following it.
    const saved = await saveActorNewSessionDraft(draftDeps, grant, grant.workspaceId, {
      expectedRevision: 0,
      text: "",
      resources: [],
      tools: [],
      toolsProvided: false,
      model: "gpt-6-luna",
      reasoningEffort: "xhigh",
      latencyMode: "standard",
      modelProvided: false,
      options: {},
    });
    expect(saved).toMatchObject({ model: "gpt-6-luna", modelProvided: false });
    await connectCodex(settings, grant);
    expect(await getActorNewSessionDraft(draftDeps, grant, grant.workspaceId)).toMatchObject({
      revision: saved.revision,
      model: "codex/gpt-6.3-astra",
      reasoningEffort: "high",
      modelProvided: false,
    });
  }, 180_000);

  test("the save response reports the same model marker as the next read", async () => {
    if (!available) return;
    const settings = hostedSettings();
    const grant = await workspaceFixture();
    const draftDeps = { db, settings, objectStorage: null };
    // An older client sends no marker; a non-default policy is a choice.
    const saved = await saveActorNewSessionDraft(draftDeps, grant, grant.workspaceId, {
      expectedRevision: 0,
      text: "report",
      resources: [],
      tools: [],
      toolsProvided: false,
      model: "gpt-6-sol",
      reasoningEffort: "xhigh",
      latencyMode: "standard",
      options: {},
    });
    expect(saved.modelProvided).toBe(true);
    expect(await getActorNewSessionDraft(draftDeps, grant, grant.workspaceId)).toEqual(saved);
  }, 180_000);
});
