import { describe, expect, test } from "bun:test";
import type { Settings } from "@opengeni/config";
import type { Database } from "@opengeni/db";
import { VaultProviderError } from "@opengeni/vaults";
import { cloudSecretStoreFactories } from "../src/domain/cloud-secret-stores";

describe("cloud secret store factories", () => {
  test("a personal connection never reads with the workspace's identity", async () => {
    const factories = cloudSecretStoreFactories({} as Database, {} as Settings);
    const error = await factories.azurekeyvault!({
      credentials: { provider: "azurekeyvault", vaults: ["contoso-kv"] },
      scope: { accountId: "account", workspaceId: "workspace", personal: true },
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VaultProviderError);
    expect((error as VaultProviderError).code).toBe("provider_permission_denied");
  });
});
