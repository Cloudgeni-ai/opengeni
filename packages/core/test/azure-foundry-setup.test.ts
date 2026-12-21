import { expect, test } from "bun:test";
import { join } from "node:path";
import { runTestFileInFreshProcess } from "@opengeni/testing/process";

import {
  discoverCompatibleModelReasoning,
  verifyDirectModelAccess,
} from "../src/domain/direct-model-provider";

const FOUNDRY = "https://contoso.services.ai.azure.com/models";

test("a Foundry inference endpoint is checked and read with its api-key header and api-version", async () => {
  const seen: { url: URL; headers: Headers }[] = [];
  const transport = (async (url: string, init: RequestInit) => {
    seen.push({ url: new URL(url), headers: new Headers(init.headers) });
    return new URL(url).pathname.endsWith("/chat/completions")
      ? Response.json({ model: "Mistral-Large-3", choices: [{ message: { content: "OK" } }] })
      : Response.json({ data: [] });
  }) as typeof fetch;
  const config = {
    provider: "openai_compatible" as const,
    baseUrl: FOUNDRY,
    model: "Mistral-Large-3",
    authHeader: "api_key_header" as const,
    apiVersion: "2024-05-01-preview",
  };
  await verifyDirectModelAccess(config, "fake-foundry-key", transport);
  await discoverCompatibleModelReasoning(config, "fake-foundry-key", transport);
  expect(seen.map(({ url }) => url.pathname)).toEqual([
    "/models/chat/completions",
    "/models/models/Mistral-Large-3",
    "/models/models",
  ]);
  for (const { url, headers } of seen) {
    expect(url.searchParams.get("api-version")).toBe("2024-05-01-preview");
    expect(headers.get("api-key")).toBe("fake-foundry-key");
    expect(headers.get("authorization")).toBeNull();
  }
});

test("the deployment identity's setup sign-in through the real managed identity client", async () => {
  // MSAL keeps process-wide state, so these tests run in a process of their own.
  const { passed, output } = await runTestFileInFreshProcess(
    join(import.meta.dir, "azure-foundry-setup-managed-identity.msal.ts"),
  );
  if (!passed) throw new Error(output);
}, 90_000);
