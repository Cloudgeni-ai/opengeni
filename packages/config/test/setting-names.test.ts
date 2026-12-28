import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { getSettings, settingNamesInError } from "../src/index";
import { SettingsSchema } from "../src/settings/schema";
import { settingFieldVariables } from "../src/settings/setting-names";

function namesFor(environment: Record<string, string>): string[] {
  try {
    getSettings({ ...environment });
  } catch (error) {
    return settingNamesInError(error);
  }
  throw new Error("expected these settings to be refused");
}

describe("settings named by a start-up error", () => {
  test("names the variable a schema refused", () => {
    expect(namesFor({ OPENGENI_NATS_CLUSTER_SIZE: "three" })).toContain(
      "OPENGENI_NATS_CLUSTER_SIZE",
    );
  });

  test("names the variable to edit where the field is called something else", () => {
    for (const [name, value] of [
      ["OPENGENI_ALLOWED_USER_EMAILS", "not an address"],
      ["OPENGENI_MCP_URL", "not a url"],
      ["OPENGENI_WORKSPACE_CAPTURE", "perhaps"],
      ["OPENGENI_OTEL_EXPORTER_OTLP_ENDPOINT", "not a url"],
      ["OTEL_EXPORTER_OTLP_ENDPOINT", "not a url"],
      ["OPENGENI_RECORDING_AZURE_SPEECH_ENDPOINT", "bad"],
      ["OPENGENI_SITES_GATEWAY_INTERNAL_ORIGIN", "bad"],
      ["OPENGENI_SANDBOX_PREPARATION_PROFILES", "nothing-like-it"],
      ["OPENGENI_SANDBOX_ENV_ALLOWLIST", "1bad"],
      ["OPENGENI_OPENAI_ALLOWED_REASONING_EFFORTS", "plenty"],
    ] as const) {
      expect(namesFor({ [name]: value })).toEqual([name]);
    }
    // This message names both variables, and the loader stops at the first one set.
    for (const name of ["OPENGENI_OPENAI_BASE_URL", "OPENAI_BASE_URL"]) {
      expect(namesFor({ [name]: "bad" })).toContain(name);
    }
  });

  test("names a JSON setting whose shape is wrong, and the storage backend that does not match", () => {
    for (const [name, value, expected = name] of [
      ["OPENGENI_STATIC_USAGE_LIMITS_JSON", "-1"],
      ["OPENGENI_STATIC_ENTITLEMENTS_JSON", `{"a":{"b":1}}`],
      ["OPENGENI_MODEL_PRICING_JSON", `{"a":1}`],
      ["OPENGENI_MODEL_COST_POLICY_JSON", `{"gpt":"zz"}`],
      ["OPENGENI_MODEL_NOTES_JSON", `{"gpt":5}`],
      ["OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME", "files", "OPENGENI_OBJECT_STORAGE_BACKEND"],
      ["OPENGENI_OBJECT_STORAGE_GCS_PROJECT_ID", "files", "OPENGENI_OBJECT_STORAGE_BACKEND"],
    ] as const) {
      expect(namesFor({ [name]: value })).toEqual([expected]);
    }
  });

  test("names a retired variable that must be removed, not only its replacement", () => {
    expect(
      namesFor({
        OPENGENI_MCP_OAUTH_TRUSTED_PROXY_HOPS: "1",
        OPENGENI_API_TRUSTED_PROXY_HOPS: "1",
      }),
    ).toEqual(["OPENGENI_MCP_OAUTH_TRUSTED_PROXY_HOPS", "OPENGENI_API_TRUSTED_PROXY_HOPS"]);
  });

  test("knows the variables the loader reads for every field", () => {
    const loader = readFileSync(new URL("../src/settings/load.ts", import.meta.url), "utf8");
    const start = loader.indexOf("  const raw = {\n");
    const raw = loader.slice(start, loader.indexOf("\n  };", start));
    const fields = [...raw.matchAll(/^ {4}(\w+):([\s\S]*?)(?=^ {4}(?:\w|\/\/)|(?![\s\S]))/gm)];
    expect(fields.length).toBeGreaterThan(500);
    const wrong = fields.flatMap(([, field, expression]) => {
      const read = [...expression!.matchAll(/optional\(\s*"([A-Z0-9_]+)"/g)].map(
        ([, name]) => name!,
      );
      // The address list also looks at the domain list to read an empty value.
      if (read.length === 0 || field === "allowedUserEmails") return [];
      if (!Object.hasOwn(SettingsSchema.shape, field!)) return [];
      return Bun.deepEquals([...settingFieldVariables(field!)], read)
        ? []
        : [`${field}: reads ${read.join(", ")}`];
    });
    expect(wrong).toEqual([]);
  });

  test("names a variable from the message of an error or its cause", () => {
    getSettingsOnce();
    const inner = new Error("OPENGENI_SANDBOX_BACKEND is not usable here");
    expect(settingNamesInError(inner)).toEqual(["OPENGENI_SANDBOX_BACKEND"]);
    expect(settingNamesInError(new Error("start failed", { cause: inner }))).toEqual([
      "OPENGENI_SANDBOX_BACKEND",
    ]);
  });

  test("never repeats text that is not a known setting name", () => {
    getSettingsOnce();
    expect(
      settingNamesInError(new Error("refused value OPENGENI_PRIVATE_CANARY and sk-secret")),
    ).toEqual([]);
    expect(settingNamesInError({ issues: [{ path: ["privateCanary"] }] })).toEqual([]);
    expect(
      settingNamesInError(
        Object.assign(new Error("x"), { issues: [{ path: ["privateCanary"] }, null] }),
      ),
    ).toEqual([]);
  });

  test("ends on a cause that points back at itself", () => {
    const error = new Error("loop");
    error.cause = error;
    expect(settingNamesInError(error)).toEqual([]);
  });
});

function getSettingsOnce(): void {
  try {
    getSettings({});
  } catch {
    // Only the names the loader reads matter here.
  }
}
