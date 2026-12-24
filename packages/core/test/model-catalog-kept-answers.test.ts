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
