import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  BlobClient,
  BlobServiceClient,
  BlockBlobClient,
  generateBlobSASQueryParameters,
  SASProtocol,
  StorageSharedKeyCredential,
  type UserDelegationKey,
} from "@azure/storage-blob";
import { getSettings } from "@opengeni/config";
import { resetSharedAzureEntraAccessTokenSources } from "@opengeni/network/azure-entra";
import {
  AZURE_STORAGE_SCOPE,
  createAzureUserDelegationKeySource,
  USER_DELEGATION_KEY_LIFETIME_MS,
  USER_DELEGATION_KEY_MAX_LIFETIME_MS,
  USER_DELEGATION_KEY_REFRESH_MARGIN_MS,
} from "../src/azure-blob-identity";
import { createObjectStorage } from "../src/index";

const HOUR = 60 * 60_000;
const MINUTE = 60_000;
const KEY_VALUE = Buffer.from("synthetic-user-delegation-key-32b").toString("base64");

function delegationKey(startsOn: Date, expiresOn: Date, id = "key"): UserDelegationKey {
  return {
    signedObjectId: `object-${id}`,
    signedTenantId: "00000000-0000-0000-0000-000000000001",
    signedStartsOn: startsOn,
    signedExpiresOn: expiresOn,
    signedService: "b",
    signedVersion: "2025-01-05",
    value: KEY_VALUE,
  };
}

describe("user delegation key source", () => {
  function harness() {
    let clock = Date.UTC(2026, 11, 10, 12, 0, 0);
    const requests: Array<{ startsOn: Date; expiresOn: Date }> = [];
    let failure: Error | null = null;
    const source = createAzureUserDelegationKeySource(
      async (startsOn, expiresOn) => {
        requests.push({ startsOn, expiresOn });
        await Promise.resolve();
        if (failure) throw failure;
        return delegationKey(startsOn, expiresOn, String(requests.length));
      },
      { now: () => clock },
    );
    return {
      source,
      requests,
      now: () => clock,
      advance: (ms: number) => {
        clock += ms;
      },
      fail: (error: Error | null) => {
        failure = error;
      },
    };
  }

  test("one key serves concurrent and later URLs until an hour before it expires", async () => {
    const h = harness();
    const keys = await Promise.all(
      Array.from({ length: 5 }, () => h.source(new Date(h.now() + 15 * MINUTE))),
    );
    expect(h.requests).toHaveLength(1);
    expect(new Set(keys).size).toBe(1);
    expect(h.requests[0]!.startsOn.getTime()).toBe(h.now() - 5 * MINUTE);
    expect(h.requests[0]!.expiresOn.getTime()).toBe(h.now() + USER_DELEGATION_KEY_LIFETIME_MS);

    h.advance(USER_DELEGATION_KEY_LIFETIME_MS - USER_DELEGATION_KEY_REFRESH_MARGIN_MS - MINUTE);
    expect(await h.source(new Date(h.now() + 5 * MINUTE))).toBe(keys[0]!);
    expect(h.requests).toHaveLength(1);

    h.advance(2 * MINUTE);
    const renewed = await h.source(new Date(h.now() + 5 * MINUTE));
    expect(renewed).not.toBe(keys[0]!);
    expect(h.requests).toHaveLength(2);
  });

  test("a URL never outlives its key, and one longer than Azure allows is refused", async () => {
    const h = harness();
    await h.source(new Date(h.now() + 5 * MINUTE));
    const longUrl = new Date(h.now() + 3 * 24 * HOUR);
    const key = await h.source(longUrl);
    expect(h.requests).toHaveLength(2);
    expect(key.signedExpiresOn.getTime()).toBe(
      longUrl.getTime() + USER_DELEGATION_KEY_REFRESH_MARGIN_MS,
    );
    // The longer key now serves short URLs too.
    expect(await h.source(new Date(h.now() + 5 * MINUTE))).toBe(key);

    const nearLimit = new Date(h.now() + USER_DELEGATION_KEY_MAX_LIFETIME_MS - 10 * MINUTE);
    const capped = await h.source(nearLimit);
    expect(capped.signedExpiresOn.getTime()).toBeGreaterThanOrEqual(nearLimit.getTime());
    expect(capped.signedExpiresOn.getTime()).toBeLessThanOrEqual(
      h.now() + USER_DELEGATION_KEY_MAX_LIFETIME_MS,
    );

    const before = h.requests.length;
    await expect(h.source(new Date(h.now() + USER_DELEGATION_KEY_MAX_LIFETIME_MS))).rejects.toThrow(
      "at most 7 days",
    );
    await expect(h.source(new Date(h.now() - 1))).rejects.toThrow("expire in the future");
    expect(h.requests).toHaveLength(before);
  });

  test("a failed refresh keeps a key that still covers the URL and retries after a backoff", async () => {
    const h = harness();
    const first = await h.source(new Date(h.now() + 5 * MINUTE));
    h.advance(USER_DELEGATION_KEY_LIFETIME_MS - 30 * MINUTE);
    h.fail(new Error("delegation key refused"));

    expect(await h.source(new Date(h.now() + 5 * MINUTE))).toBe(first);
    expect(h.requests).toHaveLength(2);
    expect(await h.source(new Date(h.now() + 5 * MINUTE))).toBe(first);
    expect(h.requests).toHaveLength(2);

    // A URL the cached key cannot cover surfaces the failure.
    await expect(h.source(new Date(h.now() + HOUR))).rejects.toThrow("delegation key refused");

    h.advance(MINUTE);
    h.fail(null);
    const renewed = await h.source(new Date(h.now() + 5 * MINUTE));
    expect(renewed).not.toBe(first);
  });
});

describe("Azure Blob storage signed in as an identity", () => {
  const originalFetch = globalThis.fetch;
  const entraRequests: URLSearchParams[] = [];

  beforeEach(() => {
    resetSharedAzureEntraAccessTokenSources();
    entraRequests.length = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith("https://login.microsoftonline.com/")) {
        throw new Error(`unexpected request to ${url}`);
      }
      entraRequests.push(new URLSearchParams(String(init?.body)));
      return Response.json({ access_token: "synthetic-entra-token", expires_in: 3600 });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetSharedAzureEntraAccessTokenSources();
  });

  function identityStorage() {
    return createObjectStorage({
      ...getSettings(),
      objectStorageBackend: "azure-blob",
      objectStorageBucket: "opengeni-files",
      objectStorageAzureAuth: "deployment_identity",
      objectStorageAzureConnectionString: undefined,
      objectStorageAzureAccountName: "synthetic",
      objectStorageAzureAccountKey: undefined,
      objectStorageAzureEndpoint: undefined,
      azureTenantId: "00000000-0000-0000-0000-000000000001",
      azureClientId: "00000000-0000-0000-0000-000000000002",
      azureClientSecret: "synthetic-client-secret",
      azureFederatedTokenFile: undefined,
      azureAuthorityHost: undefined,
    })!;
  }

  test("signs URLs as user delegation SAS and calls Azure with an Entra token, never a key", async () => {
    const keyRequests: Array<{ startsOn: Date; expiresOn: Date }> = [];
    const credentials: unknown[] = [];
    const getUserDelegationKey = spyOn(
      BlobServiceClient.prototype,
      "getUserDelegationKey",
    ).mockImplementation(async function (this: BlobServiceClient, startsOn, expiresOn) {
      credentials.push(this.credential);
      keyRequests.push({ startsOn: startsOn as Date, expiresOn: expiresOn as Date });
      return delegationKey(startsOn as Date, expiresOn as Date) as never;
    });
    const getProperties = spyOn(BlobClient.prototype, "getProperties").mockImplementation(
      async function (this: BlobClient) {
        credentials.push(this.credential);
        return {} as never;
      },
    );
    const upload = spyOn(BlockBlobClient.prototype, "upload").mockImplementation(
      async function (this: BlockBlobClient) {
        credentials.push(this.credential);
        return {} as never;
      },
    );
    try {
      const storage = identityStorage();
      const put = await storage.createPutUrl({
        key: "files/file-id/original/report.pdf",
        contentType: "application/pdf",
      });
      const get = await storage.createGetUrl({
        key: "files/file-id/original/report.pdf",
        responseContentDisposition: "attachment",
      });
      expect(keyRequests).toHaveLength(1);

      for (const [signed, permissions] of [
        [put, "cw"],
        [get, "r"],
      ] as const) {
        const url = new URL(signed.url);
        expect(url.origin + url.pathname).toBe(
          "https://synthetic.blob.core.windows.net/opengeni-files/files/file-id/original/report.pdf",
        );
        const sas = url.searchParams;
        expect(sas.get("sp")).toBe(permissions);
        expect(sas.get("skoid")).toBe("object-key");
        expect(sas.get("sktid")).toBe("00000000-0000-0000-0000-000000000001");
        expect(new Date(sas.get("ske")!).getTime()).toBeGreaterThanOrEqual(
          new Date(sas.get("se")!).getTime(),
        );
        // The signature is the delegation key's, over exactly these values.
        const expected = generateBlobSASQueryParameters(
          {
            containerName: "opengeni-files",
            blobName: "files/file-id/original/report.pdf",
            permissions: { toString: () => permissions } as never,
            expiresOn: new Date(sas.get("se")!),
            ...(sas.get("rsct") ? { contentType: sas.get("rsct")! } : {}),
            ...(sas.get("rscd") ? { contentDisposition: sas.get("rscd")! } : {}),
            ...(sas.get("spr") ? { protocol: sas.get("spr") as SASProtocol } : {}),
          },
          delegationKey(keyRequests[0]!.startsOn, keyRequests[0]!.expiresOn),
          "synthetic",
        );
        expect(sas.get("sig")).toBe(expected.signature);
      }

      await storage.putObject({
        key: "recordings/r.webm",
        contentType: "video/webm",
        body: new Uint8Array([1, 2, 3]),
      });
      expect(
        await storage.fileExists({ objectKey: "recordings/r.webm" } as Parameters<
          typeof storage.fileExists
        >[0]),
      ).toBe(true);

      expect(credentials).toHaveLength(3);
      for (const credential of credentials) {
        expect(credential).not.toBeInstanceOf(StorageSharedKeyCredential);
        const token = await (
          credential as { getToken(scopes: string[]): Promise<{ token: string }> }
        ).getToken([AZURE_STORAGE_SCOPE]);
        expect(token.token).toBe("synthetic-entra-token");
      }
      expect(entraRequests).toHaveLength(1);
      expect(entraRequests[0]!.get("scope")).toBe(AZURE_STORAGE_SCOPE);
      expect(entraRequests[0]!.get("client_id")).toBe("00000000-0000-0000-0000-000000000002");
    } finally {
      getUserDelegationKey.mockRestore();
      getProperties.mockRestore();
      upload.mockRestore();
    }
  });

  test("keeps Shared Key signing when the key sign-in is configured", async () => {
    const getUserDelegationKey = spyOn(BlobServiceClient.prototype, "getUserDelegationKey");
    try {
      const storage = createObjectStorage({
        ...getSettings(),
        objectStorageBackend: "azure-blob",
        objectStorageBucket: "opengeni-files",
        objectStorageAzureAuth: "shared_key",
        objectStorageAzureConnectionString: undefined,
        objectStorageAzureAccountName: "synthetic",
        objectStorageAzureAccountKey: Buffer.from("synthetic-key").toString("base64"),
      })!;
      const url = new URL((await storage.createGetUrl({ key: "files/a.txt" })).url);
      expect(url.searchParams.get("skoid")).toBeNull();
      expect(url.searchParams.get("sig")).toBeTruthy();
      expect(getUserDelegationKey).not.toHaveBeenCalled();
      expect(entraRequests).toHaveLength(0);
    } finally {
      getUserDelegationKey.mockRestore();
    }
  });
});
