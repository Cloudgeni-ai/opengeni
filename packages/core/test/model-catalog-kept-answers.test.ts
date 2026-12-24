import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as config from "@opengeni/config";
import * as opengeniDb from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import {
  resolveCatalogSettings,
  resolveWorkspaceCatalogSettings,
  type ResolvedCatalogSettings,
} from "../src/model-catalog";
import { SettingsDerivation } from "../src/settings-derivation";

const db = { transaction: () => undefined } as unknown as opengeniDb.Database;
const workspace = {
  accountId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
};
type CatalogInputs = NonNullable<
  Parameters<typeof resolveWorkspaceCatalogSettings>[2]["catalogInputs"]
>;

function document(note: string) {
  return {
    schemaVersion: 1,
    defaultModel: "gpt-5.6-luna",
    builtInModels: ["gpt-5.6-luna"],
    modelNotes: { "gpt-5.6-luna": note },
  };
}

function inputs(customModels: readonly string[]): CatalogInputs {
  const none = { models: [] };
  return {
    workspaceConnections: [],
    workspaceCustomModels: {
      vercel_gateway: customModels.map((upstreamModelId) => ({ upstreamModelId, label: null })),
      openrouter: [],
      opper: [],
      anthropic: [],
      claude_subscription: [],
    },
    organizationProviders: {
      vercel_gateway: none,
      openrouter: none,
      opper: none,
      openai: none,
      azure_openai: none,
      anthropic: none,
      claude_subscription: none,
    },
    organizationCompatibleEndpoints: [],
  } as unknown as CatalogInputs;
}

const directConnection = {
  id: "33333333-3333-4333-8333-333333333333",
  version: 1,
  subjectId: null as string | null,
  kind: "api_key",
  status: "active",
  providerDomain: "api.openai.com",
  metadata: {
    credentialRole: "direct_openai",
    directModelProvider: { provider: "openai", model: "gpt-direct" },
  } as Record<string, unknown>,
  listPrice: null as unknown,
  lastUsedAt: new Date(0),
  updatedAt: new Date(0),
};
const chatConnection = {
  ...directConnection,
  id: "44444444-4444-4444-8444-444444444444",
  providerDomain: "slack.com",
  metadata: {},
};
const compatibleEndpoint = {
  id: "55555555-5555-4555-8555-555555555555",
  baseUrl: "https://models.example.com/v1",
  api: "chat",
  label: null,
  models: [{ upstreamModelId: "served", label: null }],
};

/** One model of every kind the overlay knows, with one of them changed. */
function everyKind(change: { at?: string; model?: string; connection?: object } = {}) {
  const models = (at: string) => {
    const upstreamModelId = change.at === at ? change.model! : "claude-opus-5-5";
    return [{ id: at, upstreamModelId, label: null, definition: null }];
  };
  const connection = { ...directConnection, ...change.connection };
  return {
    workspaceConnections: [connection, chatConnection],
    workspaceCustomModels: {
      vercel_gateway: models("workspace-gateway/"),
      openrouter: models("workspace-openrouter/"),
      opper: models("workspace-opper/"),
      anthropic: models("workspace-anthropic/"),
      claude_subscription: models("workspace-claude-subscription/"),
    },
    organizationProviders: {
      vercel_gateway: { models: models("organization-gateway/") },
      openrouter: { models: models("organization-openrouter/") },
      opper: { models: models("organization-opper/") },
      openai: { models: models("organization-openai/") },
      azure_openai: {
        endpoint: "https://fixture.openai.azure.com",
        models: models("organization-azure-openai/"),
      },
      anthropic: { models: models("organization-anthropic/") },
      claude_subscription: { models: models("organization-claude-subscription/") },
    },
    organizationCompatibleEndpoints: [
      { ...compatibleEndpoint, models: [{ ...models("compatible")[0], reasoning: null }] },
    ],
  } as unknown as CatalogInputs;
}

const modelIds = (resolved: ResolvedCatalogSettings) =>
  config.configuredModels(resolved.settings).map((model) => model.id);

describe("kept model catalog answers", () => {
  let row: Awaited<ReturnType<typeof opengeniDb.getDeploymentModelCatalog>>;
  let read: ReturnType<typeof spyOn>;
  let applied: ReturnType<typeof spyOn>;
  let overlaid: ReturnType<typeof spyOn>;

  beforeEach(() => {
    row = { document: document("first"), version: 1, updatedAt: new Date() } as never;
    read = spyOn(opengeniDb, "getDeploymentModelCatalog").mockImplementation(async () =>
      structuredClone(row),
    );
    applied = spyOn(config, "applyModelCatalogDocument");
    overlaid = spyOn(config, "withWorkspaceGatewayCatalogProvider");
  });
  afterEach(() => {
    for (const spy of [read, applied, overlaid]) spy.mockRestore();
  });

  test("equal rows are read again but worked through once", async () => {
    const env = testSettings({ modelCatalogSource: "database" });
    const first = await resolveWorkspaceCatalogSettings(db, env, {
      ...workspace,
      catalogInputs: inputs(["acme/one"]),
    });
    const second = await resolveWorkspaceCatalogSettings(db, env, {
      ...workspace,
      catalogInputs: inputs(["acme/one"]),
    });
    expect(second).toEqual(first);
    expect(read).toHaveBeenCalledTimes(2);
    expect(applied).toHaveBeenCalledTimes(1);
    expect(overlaid).toHaveBeenCalledTimes(1);
  });

  test("a changed row or setting takes effect on the next read", async () => {
    const env = testSettings({ modelCatalogSource: "database" });
    const resolve = async (customModels: readonly string[]) =>
      await resolveWorkspaceCatalogSettings(db, env, {
        ...workspace,
        catalogInputs: inputs(customModels),
      });
    const before = await resolve(["acme/one"]);
    expect(modelIds(before)).toContain("workspace-gateway/acme/one");

    const removed = await resolve([]);
    expect(modelIds(removed)).not.toContain("workspace-gateway/acme/one");

    // The same version number with other content still counts as a change.
    row = { ...row!, document: document("second") } as never;
    const edited = await resolve(["acme/one"]);
    expect(edited.modelNotes).toEqual({ "gpt-5.6-luna": "second" });
    expect(edited.settings.modelNotesJson).toContain("second");

    env.modelToolOutputTruncationTokens += 1;
    const reconfigured = await resolve(["acme/one"]);
    expect(reconfigured.settings.modelToolOutputTruncationTokens).toBe(
      edited.settings.modelToolOutputTruncationTokens + 1,
    );
    expect(
      config
        .configuredModels(reconfigured.settings)
        .find((model) => model.id === "workspace-gateway/acme/one")?.toolOutputTruncationTokens,
    ).toBe(env.modelToolOutputTruncationTokens);
  });

  test("a caller that changes its result changes nobody else's", async () => {
    for (const modelCatalogSource of ["database", "code"] as const) {
      const env = testSettings({
        modelCatalogSource,
        modelNotesJson: JSON.stringify({ "gpt-5.6-luna": "first" }),
      });
      const deployment = await resolveCatalogSettings(db, env);
      deployment.modelNotes["gpt-5.6-luna"] = "changed";
      if (modelCatalogSource === "database") deployment.settings.openaiModel = "changed";
      const input = { ...workspace, catalogInputs: inputs(["acme/one"]) };
      const first = await resolveWorkspaceCatalogSettings(db, env, input);
      const expected = structuredClone({ ids: modelIds(first), notes: first.modelNotes });
      expect(first.modelNotes).toEqual({ "gpt-5.6-luna": "first" });
      first.settings.modelProvidersJson = "[]";
      first.settings.openaiModel = "changed";
      const second = await resolveWorkspaceCatalogSettings(db, env, input);
      expect({ ids: modelIds(second), notes: second.modelNotes }).toEqual(expected);
      expect(second.settings.openaiModel).not.toBe("changed");
    }
  });

  test("an invalid catalog fails on every read and is served as soon as it is repaired", async () => {
    const env = testSettings({ modelCatalogSource: "database" });
    const good = row;
    row = { ...row!, document: { ...document("first"), schemaVersion: 2 } } as never;
    await expect(resolveCatalogSettings(db, env)).rejects.toThrow();
    await expect(resolveCatalogSettings(db, env)).rejects.toThrow();
    row = null;
    await expect(resolveCatalogSettings(db, env)).rejects.toThrow("singleton row is missing");
    row = good;
    expect((await resolveCatalogSettings(db, env)).modelNotes).toEqual({ "gpt-5.6-luna": "first" });
  });

  describe("every part of a workspace's catalog", () => {
    const env = () =>
      testSettings({ modelCatalogSource: "database", claudeSubscriptionEnabled: true });
    /** The answer to the changed rows, asked right after the unchanged ones. */
    async function answers(catalogInputs: CatalogInputs) {
      const settings = env();
      const before = await resolveWorkspaceCatalogSettings(db, settings, {
        ...workspace,
        catalogInputs: everyKind(),
      });
      const input = { ...workspace, catalogInputs };
      const after = await resolveWorkspaceCatalogSettings(db, settings, input);
      const keeping = spyOn(SettingsDerivation.prototype, "derive").mockImplementation(
        (_settings, _rows, compute) => compute(),
      );
      const fresh = await resolveWorkspaceCatalogSettings(db, settings, input);
      keeping.mockRestore();
      expect(after).toEqual(fresh);
      return { before, after };
    }

    test("lists each kind under its own name", async () => {
      const { before } = await answers(everyKind());
      const listed = modelIds(before).filter((id) => /^(workspace|organization)-|claude/.test(id));
      expect(listed.sort()).toMatchInlineSnapshot(`
        [
          "organization-anthropic/claude-opus-5-5",
          "organization-azure-openai/claude-opus-5-5",
          "organization-claude-subscription/claude-opus-5-5",
          "organization-compatible-55555555-5555-4555-8555-555555555555/claude-opus-5-5",
          "organization-gateway/claude-opus-5-5",
          "organization-openai/claude-opus-5-5",
          "organization-openrouter/claude-opus-5-5",
          "organization-opper/claude-opus-5-5",
          "workspace-anthropic/claude-opus-5-5",
          "workspace-claude-subscription/claude-opus-5-5",
          "workspace-gateway/claude-opus-5-5",
          "workspace-openai-33333333-3333-4333-8333-333333333333/1/gpt-direct",
          "workspace-openrouter/claude-opus-5-5",
          "workspace-opper/claude-opus-5-5",
        ]
      `);
    });

    test.each([
      "compatible",
      "workspace-gateway/",
      "workspace-openrouter/",
      "workspace-opper/",
      "workspace-anthropic/",
      "workspace-claude-subscription/",
      "organization-gateway/",
      "organization-openrouter/",
      "organization-opper/",
      "organization-openai/",
      "organization-azure-openai/",
      "organization-anthropic/",
      "organization-claude-subscription/",
    ])("a changed model of %s changes the answer", async (at) => {
      const { before, after } = await answers(everyKind({ at, model: "claude-changed" }));
      const added = modelIds(after).filter((id) => !modelIds(before).includes(id));
      expect(added).toHaveLength(1);
      expect(added[0]).toEndWith("claude-changed");
    });

    test.each([
      ["id", { id: "66666666-6666-4666-8666-666666666666" }],
      ["version", { version: 2 }],
      ["owner", { subjectId: "user:someone" }],
      ["kind", { kind: "oauth" }],
      ["status", { status: "revoked" }],
      ["domain", { providerDomain: "other.example.com" }],
      [
        "model",
        {
          metadata: {
            ...directConnection.metadata,
            directModelProvider: { provider: "openai", model: "gpt-other" },
          },
        },
      ],
      ["price", { listPrice: { basis: "model", modelId: "gpt-5.6-luna" } }],
    ])("a workspace model key with another %s changes the answer", async (_field, connection) => {
      const { before, after } = await answers(everyKind({ connection }));
      expect(after.settings.modelProvidersJson).not.toBe(before.settings.modelProvidersJson);
    });

    test("using a connection keeps the answer", async () => {
      const settings = env();
      const resolve = async (usedAt: Date) => {
        const catalogInputs = everyKind({ connection: { lastUsedAt: usedAt, updatedAt: usedAt } });
        const chat = { ...chatConnection, lastUsedAt: usedAt, updatedAt: usedAt };
        catalogInputs.workspaceConnections[1] = chat as never;
        return await resolveWorkspaceCatalogSettings(db, settings, { ...workspace, catalogInputs });
      };
      const first = await resolve(new Date(1));
      overlaid.mockClear();
      expect(await resolve(new Date(2))).toEqual(first);
      expect(overlaid).not.toHaveBeenCalled();
    });
  });

  test("a model Bedrock no longer offers is refused on the next read", async () => {
    const offered = { upstreamModelId: "eu.anthropic.claude-opus-5-5" };
    const note = { [`bedrock/${offered.upstreamModelId}`]: "offered" };
    const env = testSettings({
      modelCatalogSource: "code",
      bedrockRegion: "eu-west-1",
      modelNotesJson: JSON.stringify(note),
    });
    config.setBedrockDiscoveredModels([offered]);
    try {
      expect((await resolveCatalogSettings(db, env)).modelNotes).toEqual(note);
      config.setBedrockDiscoveredModels([]);
      await expect(resolveCatalogSettings(db, env)).rejects.toThrow("unknown catalog model");
      config.setBedrockDiscoveredModels([offered]);
      expect((await resolveCatalogSettings(db, env)).modelNotes).toEqual(note);
    } finally {
      config.setBedrockDiscoveredModels([]);
    }
  });

  test("settings the catalog can't run with are refused from either source", async () => {
    for (const modelCatalogSource of ["database", "code"] as const) {
      const env = testSettings({ modelCatalogSource, opperApiKey: "op-mak-management" });
      await expect(resolveCatalogSettings(db, env)).rejects.toThrow("OPENGENI_OPPER_API_KEY");
      await expect(resolveCatalogSettings(db, env)).rejects.toThrow("OPENGENI_OPPER_API_KEY");
    }
  });

  test("keeps a bounded number of answers, the most recently used ones", () => {
    const answers = new SettingsDerivation<number>();
    const settings = testSettings();
    let computed = 0;
    const derive = (rows: unknown) => answers.derive(settings, rows, () => (computed += 1));
    const first = derive({ row: 0 });
    for (let index = 1; index <= 100; index += 1) {
      derive({ row: index });
      expect(derive({ row: 0 })).toBe(first);
    }
    expect(computed).toBe(101);
    derive({ row: 1 });
    expect(computed).toBe(102);
  });
});
