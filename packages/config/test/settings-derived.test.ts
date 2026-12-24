import { describe, expect, test } from "bun:test";
import {
  configuredModelListPricingSchedules,
  configuredModelPricingSchedules,
  configuredModels,
  getSettings,
  servedModelPricingSchedules,
  setBedrockDiscoveredModels,
  type Settings,
} from "../src/index";
import { derivedFromSettings } from "../src/settings-derived";

const tables = {
  configuredModels,
  configuredModelPricingSchedules,
  servedModelPricingSchedules,
  configuredModelListPricingSchedules,
};

describe("tables derived from settings", () => {
  for (const [name, table] of Object.entries(tables)) {
    test(`${name} is built once for the same settings`, () => {
      const settings = getSettings({});
      const first = table(settings);
      expect(table(settings)).toBe(first as never);
      expect(table({ ...settings })).toBe(first as never);
    });

    test(`${name} cannot be changed for the next caller`, () => {
      const built = table(getSettings({}));
      expect(Object.isFrozen(built)).toBe(true);
      for (const entry of Object.values(built)) expect(Object.isFrozen(entry)).toBe(true);
    });
  }

  test("another model or price is another settings object, so it is never served the old table", () => {
    const settings = getSettings({});
    const before = configuredModels(settings).map((model) => model.id);
    const changed = {
      ...settings,
      openaiModel: "gpt-5.5-other",
      openaiAllowedModels: "gpt-5.5-other",
      modelPricingJson: JSON.stringify({
        "gpt-5.5-other": {
          inputMicrosPerMillionTokens: 7_000_000,
          outputMicrosPerMillionTokens: 9_000_000,
        },
      }),
    };
    expect(configuredModels(changed)[0]!.id).toBe("gpt-5.5-other");
    expect(
      servedModelPricingSchedules(changed)["gpt-5.5-other"]!.default.inputMicrosPerMillionTokens,
    ).toBe(7_000_000);
    expect(configuredModels(settings).map((model) => model.id)).toEqual(before);
    expect(servedModelPricingSchedules(settings)["gpt-5.5-other"]).toBeUndefined();
  });

  test("a Bedrock model discovered at run time appears at once", () => {
    const settings: Settings = {
      ...getSettings({}),

      bedrockRegion: "eu-west-1",
    };
    const before = configuredModels(settings).length;
    try {
      setBedrockDiscoveredModels([{ upstreamModelId: "eu.anthropic.claude-opus-5-5" }]);
      expect(configuredModels(settings).length).toBeGreaterThan(before);
    } finally {
      setBedrockDiscoveredModels([]);
    }
    expect(configuredModels(settings)).toHaveLength(before);
  });
});

describe("derivedFromSettings", () => {
  const counted = (read: (settings: Settings) => object, revision?: () => unknown) => {
    let runs = 0;
    const table = derivedFromSettings((settings) => {
      runs += 1;
      return read(settings);
    }, revision);
    return { table, runs: () => runs };
  };
  const base = getSettings({});

  test("sees a setting changed in place, and ignores one it never read", () => {
    const { table, runs } = counted((settings) => ({ model: settings.openaiModel }));
    const settings = { ...base, openaiModel: "one" };
    expect(table(settings)).toEqual({ model: "one" });
    settings.webSearchEnabled = !settings.webSearchEnabled;
    table(settings);
    expect(runs()).toBe(1);
    settings.openaiModel = "two";
    expect(table(settings)).toEqual({ model: "two" });
    expect(runs()).toBe(2);
  });

  test("passes on what a table it is built from reads", () => {
    const inner = counted((settings) => ({ model: settings.openaiModel }));
    const outer = counted((settings) => ({ inner: inner.table(settings) }));
    outer.table({ ...base, openaiModel: "one" });
    inner.table({ ...base, openaiModel: "one" });
    expect(outer.table({ ...base, openaiModel: "two" })).toEqual({ inner: { model: "two" } });
    expect(outer.runs()).toBe(2);
  });

  test("does not keep a failure, or a result that depends on which settings exist", () => {
    let fail = true;
    const failing = counted((settings) => {
      if (fail) throw new Error(settings.openaiModel);
      return {};
    });
    expect(() => failing.table(base)).toThrow(base.openaiModel);
    fail = false;
    expect(failing.table(base)).toEqual({});
    const spreading = counted((settings) => ({ count: Object.keys(settings).length }));
    spreading.table(base);
    spreading.table(base);
    expect(spreading.runs()).toBe(2);
  });

  test("starts over with a new revision, and keeps a bounded number of results", () => {
    let revision = 1;
    const { table, runs } = counted(
      (settings) => ({ model: settings.openaiModel }),
      () => revision,
    );
    table(base);
    revision = 2;
    table(base);
    expect(runs()).toBe(2);
    for (let i = 0; i < 40; i += 1) table({ ...base, openaiModel: `model-${i}` });
    table(base);
    expect(runs()).toBe(43);
  });
});
