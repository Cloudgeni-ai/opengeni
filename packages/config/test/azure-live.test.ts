import { describe, expect, test } from "bun:test";
import { azureLiveAuth, azureLiveRoute, configuredAzureLiveModels, getSettings } from "../src";

const V1 = "opengeni-azure/gpt-live-1";
const V12 = "opengeni-azure/gpt-live-1.2";
const ENDPOINT = { OPENGENI_AZURE_LIVE_ENDPOINT: "https://voice.example.test" };
const KEY = { OPENGENI_AZURE_LIVE_API_KEY: "synthetic-key" };
const IDENTITY = {
  AZURE_TENANT_ID: "11111111-1111-4111-8111-111111111111",
  AZURE_CLIENT_ID: "22222222-2222-4222-8222-222222222222",
  AZURE_FEDERATED_TOKEN_FILE: "/var/run/secrets/azure/tokens/azure-identity-token",
};
const boot = (env: Record<string, string>) =>
  getSettings({ OPENGENI_OPENAI_API_KEY: "sk-test", ...env });

describe("Azure voice sign-in", () => {
  test("uses the key when there is one, also next to an identity", () => {
    expect(azureLiveAuth(boot({ ...ENDPOINT, ...KEY, ...IDENTITY }))).toEqual({
      kind: "api_key",
      apiKey: "synthetic-key",
    });
  });

  test("without a key signs in as the deployment's own Entra identity", () => {
    for (const env of [
      { ...ENDPOINT, ...IDENTITY },
      { ...ENDPOINT, ...IDENTITY, OPENGENI_AZURE_LIVE_API_KEY: "  " },
    ]) {
      const settings = boot(env);
      expect(azureLiveAuth(settings)).toEqual({
        kind: "entra",
        credential: {
          tenantId: IDENTITY.AZURE_TENANT_ID,
          clientId: IDENTITY.AZURE_CLIENT_ID,
          federatedTokenFile: IDENTITY.AZURE_FEDERATED_TOKEN_FILE,
        },
      });
      expect(configuredAzureLiveModels(settings)).toEqual([V1]);
    }
  });

  test("is not set up without an endpoint, or with neither a key nor a whole identity", () => {
    const partial = {
      AZURE_TENANT_ID: IDENTITY.AZURE_TENANT_ID,
      AZURE_CLIENT_ID: IDENTITY.AZURE_CLIENT_ID,
    };
    for (const env of [{ ...KEY, ...IDENTITY }, ENDPOINT, { ...ENDPOINT, ...partial }]) {
      const settings = boot({ ...env, OPENGENI_AZURE_LIVE_1_2_DEPLOYMENT: "live-12" });
      expect(azureLiveAuth(settings)).toBeNull();
      expect(configuredAzureLiveModels(settings)).toEqual([]);
    }
  });
});

describe("Azure voice models", () => {
  const cases = [
    { name: "nothing named: version 1 under its default name", env: {}, v1: "gpt-live-1" },
    { name: "only version 1 named", env: { OPENGENI_AZURE_LIVE_DEPLOYMENT: "one" }, v1: "one" },
    {
      name: "only 1.2 named: version 1 isn't offered under a guessed name",
      env: { OPENGENI_AZURE_LIVE_1_2_DEPLOYMENT: "two" },
      v12: "two",
    },
    {
      name: "both named",
      env: { OPENGENI_AZURE_LIVE_DEPLOYMENT: "one", OPENGENI_AZURE_LIVE_1_2_DEPLOYMENT: "two" },
      v1: "one",
      v12: "two",
    },
  ];
  test.each(cases)("$name", ({ env, v1, v12 }) => {
    const settings = boot({ ...ENDPOINT, ...KEY, ...env });
    expect(configuredAzureLiveModels(settings)).toEqual([
      ...(v1 ? [V1 as const] : []),
      ...(v12 ? [V12 as const] : []),
    ]);
    expect(azureLiveRoute(settings, V1)).toEqual({
      route: "realtime_voice.azure_live",
      endpoint: ENDPOINT.OPENGENI_AZURE_LIVE_ENDPOINT,
      deployment: v1 ?? null,
    });
    expect(azureLiveRoute(settings, V12)).toEqual({
      route: "realtime_voice.azure_live_1_2",
      endpoint: ENDPOINT.OPENGENI_AZURE_LIVE_ENDPOINT,
      deployment: v12 ?? null,
    });
  });
});
