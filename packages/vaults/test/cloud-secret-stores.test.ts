import { describe, expect, test } from "bun:test";
import {
  createCloudSecretStoreProvider,
  type CloudSecretStoreRequest,
} from "../src/cloud-secret-stores";
import { createProviderCallBudget, VaultProviderError } from "../src/index";

const ctx = () => ({ connectionId: null, budget: createProviderCallBudget(50) });

function cloud(answer: (request: CloudSecretStoreRequest) => { status: number; body: unknown }) {
  const requests: CloudSecretStoreRequest[] = [];
  const send = async (request: CloudSecretStoreRequest) => {
    requests.push(request);
    const { status, body } = answer(request);
    return new Response(JSON.stringify(body), { status });
  };
  return { requests, send };
}

async function refused(promise: Promise<unknown>): Promise<VaultProviderError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(VaultProviderError);
    return error as VaultProviderError;
  }
  throw new Error("expected a refusal");
}

describe("AWS Secrets Manager", () => {
  test("lists across pages and reads a value, signed for the region", async () => {
    const { requests, send } = cloud((request) => {
      const target = request.headers["x-amz-target"];
      const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      if (target === "secretsmanager.ListSecrets") {
        return body.NextToken
          ? { status: 200, body: { SecretList: [{ Name: "db/password", LastChangedDate: 1.7e9 }] } }
          : { status: 200, body: { SecretList: [{ Name: "api-key" }], NextToken: "p2" } };
      }
      return { status: 200, body: { SecretString: `value of ${String(body.SecretId)}` } };
    });
    const provider = createCloudSecretStoreProvider({
      kind: "awssecretsmanager",
      vaults: ["eu-west-1"],
      send,
    });
    const items = await provider.listItems(ctx(), "eu-west-1");
    expect(items.map((item) => item.externalItemId)).toEqual(["api-key", "db/password"]);
    expect(items[0]!.fields).toEqual([
      { externalFieldId: "value", name: "value", kind: "concealed" },
    ]);
    const fields = await provider.readFields(ctx(), "eu-west-1", "db/password", ["value"]);
    expect(fields).toEqual([
      { externalFieldId: "value", material: { type: "text", value: "value of db/password" } },
    ]);
    expect(requests[0]!.url.hostname).toBe("secretsmanager.eu-west-1.amazonaws.com");
    expect(requests[0]!.aws).toEqual({ region: "eu-west-1", service: "secretsmanager" });
  });

  test("a denied read says the identity needs read access", async () => {
    const { send } = cloud(() => ({
      status: 400,
      body: {
        __type: "AccessDeniedException",
        Message: "User is not authorized to perform: secretsmanager:GetSecretValue",
      },
    }));
    const provider = createCloudSecretStoreProvider({
      kind: "awssecretsmanager",
      vaults: ["us-east-1"],
      send,
    });
    const error = await refused(provider.readFields(ctx(), "us-east-1", "other", ["value"]));
    expect(error.code).toBe("provider_permission_denied");
    expect(error.message).toContain("Grant the identity read access");
    expect(error.message).toContain("GetSecretValue");
  });

  test("throttling is a rate limit, and a binary secret stays base64", async () => {
    const binary = Buffer.from([0xff, 0x00, 0x10]).toString("base64");
    const { send } = cloud((request) => {
      const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      return body.SecretId === "busy"
        ? { status: 400, body: { __type: "ThrottlingException", Message: "Rate exceeded" } }
        : { status: 200, body: { SecretBinary: binary } };
    });
    const provider = createCloudSecretStoreProvider({
      kind: "awssecretsmanager",
      vaults: ["us-east-1"],
      send,
    });
    const error = await refused(provider.readFields(ctx(), "us-east-1", "busy", ["value"]));
    expect(error.code).toBe("provider_rate_limited");
    const fields = await provider.readFields(ctx(), "us-east-1", "cert", ["value"]);
    expect(fields).toEqual([
      { externalFieldId: "value", material: { type: "text", value: binary } },
    ]);
  });

  test("a broken answer body is the store being unavailable, not a crash", async () => {
    const provider = createCloudSecretStoreProvider({
      kind: "awssecretsmanager",
      vaults: ["us-east-1"],
      send: async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new TypeError("terminated"));
            },
          }),
          { status: 200 },
        ),
    });
    const error = await refused(provider.readFields(ctx(), "us-east-1", "x", ["value"]));
    expect(error.code).toBe("provider_unavailable");
  });

  test("a name longer than an item ID still mirrors and reads, without blocking the region", async () => {
    const long = `team/${"a".repeat(310)}/token`;
    const twin = `team/${"a".repeat(310)}/other`;
    const { requests, send } = cloud((request) => {
      const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      if (request.body?.includes("GetSecretValue") || body.SecretId) {
        return {
          status: 200,
          body: { SecretString: `value of ${String(body.SecretId).slice(-5)}` },
        };
      }
      return {
        status: 200,
        body: { SecretList: [{ Name: "short" }, { Name: twin }, { Name: long }] },
      };
    });
    const provider = createCloudSecretStoreProvider({
      kind: "awssecretsmanager",
      vaults: ["eu-north-1"],
      send,
    });
    const items = await provider.listItems(ctx(), "eu-north-1");
    expect(items).toHaveLength(3);
    const longId = items[2]!.externalItemId;
    expect(longId.length).toBeLessThanOrEqual(300);
    expect(longId).not.toBe(items[1]!.externalItemId);
    // Listed names read with one call.
    const listed = requests.length;
    const fields = await provider.readFields(ctx(), "eu-north-1", longId, ["value"]);
    expect(fields[0]!.material).toEqual({ type: "text", value: "value of token" });
    expect(requests.length - listed).toBe(1);
    expect(JSON.parse(requests.at(-1)!.body!)).toEqual({ SecretId: long });
  });

  test("a long name not listed in this process is found by its prefix, with its page", async () => {
    const prefix = `ops/${"b".repeat(320)}/`;
    const names = [`${prefix}one`, `${prefix}two`];
    const { requests, send } = cloud((request) => {
      const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      return body.SecretId
        ? { status: 200, body: { SecretString: `value of ${String(body.SecretId).slice(-3)}` } }
        : { status: 200, body: { SecretList: names.map((Name) => ({ Name })) } };
    });
    const provider = createCloudSecretStoreProvider({
      kind: "awssecretsmanager",
      vaults: ["eu-north-1"],
      send,
    });
    const { createHash } = await import("node:crypto");
    // The IDs a mirror made in another process.
    const id = (name: string) =>
      `${name.slice(0, 200)}#${createHash("sha256").update(name).digest("hex").slice(0, 32)}`;
    const first = await provider.readFields(ctx(), "eu-north-1", id(names[0]!), ["value"]);
    expect(first[0]!.material).toEqual({ type: "text", value: "value of one" });
    expect(JSON.parse(requests[0]!.body!).Filters).toEqual([
      { Key: "name", Values: [names[0]!.slice(0, 200)] },
    ]);
    // The lookup's page taught the second name: one call.
    const before = requests.length;
    const second = await provider.readFields(ctx(), "eu-north-1", id(names[1]!), ["value"]);
    expect(second[0]!.material).toEqual({ type: "text", value: "value of two" });
    expect(requests.length - before).toBe(1);
  });
});

describe("Azure Key Vault", () => {
  test("validation needs one reachable key vault; none reachable is the cloud's refusal", async () => {
    const denied = { status: 403, body: { error: { message: "Caller is not authorized" } } };
    const partly = cloud((request) =>
      request.url.hostname.startsWith("granted.") ? { status: 200, body: { value: [] } } : denied,
    );
    const provider = createCloudSecretStoreProvider({
      kind: "azurekeyvault",
      vaults: ["granted", "other-kv"],
      send: partly.send,
    });
    expect((await provider.validate(ctx())).accountName).toContain("granted, other-kv");
    const listing = await refused(provider.listItems(ctx(), "other-kv"));
    expect(listing.code).toBe("provider_permission_denied");

    const none = createCloudSecretStoreProvider({
      kind: "azurekeyvault",
      vaults: ["other-kv"],
      send: cloud(() => denied).send,
    });
    const error = await refused(none.validate(ctx()));
    expect(error.code).toBe("provider_permission_denied");
    expect(error.message).toContain("Caller is not authorized");
  });

  test("skips managed and disabled secrets and follows only the vault's own next link", async () => {
    const { send } = cloud((request) =>
      request.url.pathname === "/secrets"
        ? {
            status: 200,
            body: {
              value: [
                {
                  id: "https://kv-one.vault.azure.net/secrets/db-password",
                  attributes: { enabled: true },
                },
                {
                  id: "https://kv-one.vault.azure.net/secrets/off",
                  attributes: { enabled: false },
                },
                { id: "https://kv-one.vault.azure.net/secrets/cert", managed: true },
              ],
              nextLink: "https://attacker.example/secrets?x",
            },
          }
        : { status: 200, body: { value: "s3cret" } },
    );
    const provider = createCloudSecretStoreProvider({
      kind: "azurekeyvault",
      vaults: ["kv-one"],
      send,
    });
    const error = await refused(provider.listItems(ctx(), "kv-one"));
    expect(error.message).toContain("unexpected next page");
    const fields = await provider.readFields(ctx(), "kv-one", "db-password", ["value"]);
    expect(fields[0]!.material).toEqual({ type: "text", value: "s3cret" });
  });

  test("lists the secrets of one page", async () => {
    const { requests, send } = cloud(() => ({
      status: 200,
      body: {
        value: [
          {
            id: "https://kv-one.vault.azure.net/secrets/db-password",
            attributes: { updated: 1.7e9 },
          },
          { id: "https://kv-one.vault.azure.net/secrets/cert", managed: true },
        ],
      },
    }));
    const provider = createCloudSecretStoreProvider({
      kind: "azurekeyvault",
      vaults: ["kv-one"],
      send,
    });
    const items = await provider.listItems(ctx(), "kv-one");
    expect(items.map((item) => item.externalItemId)).toEqual(["db-password"]);
    expect(requests[0]!.url.hostname).toBe("kv-one.vault.azure.net");
  });

  test("a key vault is one vault whatever its capitalization", async () => {
    const { requests, send } = cloud(() => ({ status: 200, body: { value: "secret" } }));
    const provider = createCloudSecretStoreProvider({
      kind: "azurekeyvault",
      vaults: ["Contoso-Prod", "contoso-prod"],
      send,
    });
    expect((await provider.listVaults(ctx())).map((vault) => vault.externalVaultId)).toEqual([
      "contoso-prod",
    ]);
    await provider.readFields(ctx(), "CONTOSO-prod", "db", ["value"]);
    expect(requests[0]!.url.hostname).toBe("contoso-prod.vault.azure.net");
  });

  test("a forbidden answer names the HTTP status and the cloud's words", async () => {
    const { send } = cloud(() => ({
      status: 403,
      body: { error: { code: "Forbidden", message: "Caller is not authorized to perform action" } },
    }));
    const provider = createCloudSecretStoreProvider({
      kind: "azurekeyvault",
      vaults: ["kv-one"],
      send,
    });
    const error = await refused(provider.readFields(ctx(), "kv-one", "x", ["value"]));
    expect(error.code).toBe("provider_permission_denied");
    expect(error.message).toContain("HTTP 403");
    expect(error.message).toContain("Caller is not authorized");
  });
});

describe("Google Secret Manager", () => {
  test("lists names and reads the latest version", async () => {
    const { requests, send } = cloud((request) =>
      request.url.pathname.endsWith("/secrets")
        ? { status: 200, body: { secrets: [{ name: "projects/123/secrets/api-key" }] } }
        : { status: 200, body: { payload: { data: Buffer.from("gcp-value").toString("base64") } } },
    );
    const provider = createCloudSecretStoreProvider({
      kind: "gcpsecretmanager",
      vaults: ["my-project"],
      send,
    });
    const items = await provider.listItems(ctx(), "my-project");
    expect(items.map((item) => item.externalItemId)).toEqual(["api-key"]);
    const fields = await provider.readFields(ctx(), "my-project", "api-key", ["value"]);
    expect(fields[0]!.material).toEqual({ type: "text", value: "gcp-value" });
    expect(requests[1]!.url.pathname).toBe(
      "/v1/projects/my-project/secrets/api-key/versions/latest:access",
    );
  });

  test("a binary payload stays base64 rather than being altered", async () => {
    const binary = Buffer.from([0x30, 0x82, 0xff, 0xfe, 0x00, 0x01]).toString("base64");
    const provider = createCloudSecretStoreProvider({
      kind: "gcpsecretmanager",
      vaults: ["my-project"],
      send: cloud(() => ({ status: 200, body: { payload: { data: binary } } })).send,
    });
    const fields = await provider.readFields(ctx(), "my-project", "der-key", ["value"]);
    expect(fields[0]!.material).toEqual({ type: "text", value: binary });
    // Text keeps a leading byte-order mark.
    const bom = createCloudSecretStoreProvider({
      kind: "gcpsecretmanager",
      vaults: ["my-project"],
      send: cloud(() => ({
        status: 200,
        body: { payload: { data: Buffer.from("\uFEFFtext").toString("base64") } },
      })).send,
    });
    const text = await bom.readFields(ctx(), "my-project", "bom", ["value"]);
    expect(text[0]!.material).toEqual({ type: "text", value: "\uFEFFtext" });
  });

  test("a version without a payload is not found", async () => {
    const provider = createCloudSecretStoreProvider({
      kind: "gcpsecretmanager",
      vaults: ["my-project"],
      send: cloud(() => ({ status: 200, body: { payload: {} } })).send,
    });
    const error = await refused(provider.readFields(ctx(), "my-project", "empty", ["value"]));
    expect(error.code).toBe("provider_not_found");
  });
});

describe("every cloud secret store", () => {
  test("is read-only and never writes", async () => {
    const provider = createCloudSecretStoreProvider({
      kind: "gcpsecretmanager",
      vaults: ["my-project"],
      send: async () => {
        throw new Error("no request expected");
      },
    });
    expect(provider.capabilities().write).toBe(false);
    const error = await refused(provider.writeItem(ctx(), "my-project", {} as never));
    expect(error.code).toBe("provider_permission_denied");
    expect(error.message).toContain("read-only");
  });

  test("refuses a store outside the connection and names that would change a hostname", async () => {
    const provider = createCloudSecretStoreProvider({
      kind: "azurekeyvault",
      vaults: ["kv-one"],
      send: async () => new Response("{}"),
    });
    const outside = await refused(provider.listItems(ctx(), "kv-two"));
    expect(outside.code).toBe("provider_not_found");
    expect(() =>
      createCloudSecretStoreProvider({
        kind: "azurekeyvault",
        vaults: ["evil.example/x"],
        send: async () => new Response("{}"),
      }),
    ).toThrow("not a valid name");
    expect(() =>
      createCloudSecretStoreProvider({
        kind: "awssecretsmanager",
        vaults: ["attacker.example"],
        send: async () => new Response("{}"),
      }),
    ).toThrow("not a valid name");
  });
});
