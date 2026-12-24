import { createHash } from "node:crypto";
import { VAULT_LIMITS } from "@opengeni/contracts";
import { cutText } from "./item-names";
import {
  VaultProviderError,
  type ProviderItemMeta,
  type ProviderVault,
  type VaultProvider,
  type VaultProviderCapabilities,
  type VaultProviderContext,
} from "./provider";

/* ----------------------------------------------------------------------------
   Cloud secret stores as read-only vault providers: AWS Secrets Manager,
   Azure Key Vault and Google Secret Manager. One Opengeni vault per region
   (AWS), key vault (Azure) or project (GCP) the connection names; one item
   per secret, with one concealed field `value`. Values are read live at
   execution time and never copied. Authentication is the caller's: `send`
   applies the workspace cloud identity's credentials to each request (SigV4
   for AWS, a bearer token for Azure and GCP), so these adapters hold no
   credential.
   -------------------------------------------------------------------------- */

export const CLOUD_SECRET_STORE_KINDS = [
  "awssecretsmanager",
  "azurekeyvault",
  "gcpsecretmanager",
] as const;
export type CloudSecretStoreKind = (typeof CLOUD_SECRET_STORE_KINDS)[number];

export function isCloudSecretStoreKind(value: unknown): value is CloudSecretStoreKind {
  return (CLOUD_SECRET_STORE_KINDS as readonly unknown[]).includes(value);
}

export const CLOUD_SECRET_STORE_LABELS: Record<CloudSecretStoreKind, string> = {
  awssecretsmanager: "AWS Secrets Manager",
  azurekeyvault: "Azure Key Vault",
  gcpsecretmanager: "Google Secret Manager",
};

export type CloudSecretStoreRequest = {
  method: "GET" | "POST";
  url: URL;
  headers: Record<string, string>;
  body?: string;
  /** AWS only: the region and service the request is signed for. */
  aws?: { region: string; service: string };
  signal?: AbortSignal;
};

export type CloudSecretStoreOptions = {
  kind: CloudSecretStoreKind;
  /** AWS regions, Azure key vault names, or GCP project IDs. */
  vaults: readonly string[];
  /** Sends one request with the workspace identity's credentials applied. */
  send: (request: CloudSecretStoreRequest) => Promise<Response>;
  /** Shown as the connection's account name. */
  accountName?: string | null;
  now?: () => number;
};

const VALUE_FIELD = "value";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
/** Mirrored item IDs are at most 300 characters; AWS secret names reach 512. */
const MAX_ITEM_ID_CHARS = 300;
const LONG_NAME_PREFIX_CHARS = 200;

/**
 * The item ID of a secret name. A longer AWS name becomes its first 200
 * characters, `#` (never part of an AWS name) and a digest of the whole name;
 * a read finds the full name again by listing that prefix.
 */
function itemIdOf(name: string): string {
  if (name.length <= MAX_ITEM_ID_CHARS) return name;
  return `${name.slice(0, LONG_NAME_PREFIX_CHARS)}#${digest(name)}`;
}

function digest(name: string): string {
  return createHash("sha256").update(name).digest("hex").slice(0, 32);
}

/**
 * Full AWS names behind shortened item IDs, as listed. An ID is derived from
 * its name alone, so the mapping is the same for every account; reads still
 * use the reading workspace's own identity.
 */
const longNames = new Map<string, string>();
const MAX_LONG_NAMES = 5_000;

function rememberLongName(name: string): void {
  if (name.length <= MAX_ITEM_ID_CHARS) return;
  const id = itemIdOf(name);
  longNames.delete(id);
  longNames.set(id, name);
  if (longNames.size > MAX_LONG_NAMES) longNames.delete(longNames.keys().next().value!);
}

/** Key vault names are DNS labels: one vault, whatever the capitalization. */
function canonicalVault(kind: CloudSecretStoreKind, vault: string): string {
  return kind === "azurekeyvault" ? vault.toLowerCase() : vault;
}

/** A region, key vault name or project ID: never anything that changes a hostname or path. */
export function isCloudSecretStoreVault(kind: CloudSecretStoreKind, vault: string): boolean {
  return kind === "awssecretsmanager"
    ? /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/u.test(vault)
    : kind === "azurekeyvault"
      ? /^[a-z][a-z0-9-]{1,22}[a-z0-9]$/iu.test(vault)
      : /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u.test(vault);
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  if (!response.body) return {};
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new VaultProviderError("provider_unavailable", "The cloud's answer was too large");
    }
    chunks.push(value);
  }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The cloud's own error words, bounded. Never contains a secret value. */
function cloudMessage(json: Record<string, unknown>): string | undefined {
  const nested =
    json.error && typeof json.error === "object" ? (json.error as Record<string, unknown>) : null;
  const said = str(nested?.message) ?? str(json.message) ?? str(json.Message);
  const line = said?.split(/\r?\n/u)[0];
  return line === undefined ? undefined : cutText(line, 400);
}

function refusal(
  label: string,
  what: string,
  status: number,
  json: Record<string, unknown>,
): VaultProviderError {
  const said = cloudMessage(json);
  const detail = said ? ` The cloud says: ${said}` : "";
  if (status === 401 || status === 403) {
    return new VaultProviderError(
      "provider_permission_denied",
      `${label} refused ${what} for the workspace's cloud identity (HTTP ${status}).${detail} Grant the identity read access to this secret store.`,
    );
  }
  if (status === 404) {
    return new VaultProviderError(
      "provider_not_found",
      `${label}: ${what} was not found.${detail}`,
    );
  }
  if (status === 429) {
    return new VaultProviderError(
      "provider_rate_limited",
      `${label} is throttling requests.${detail}`,
    );
  }
  // AWS answers 400 with a typed error for most refusals.
  const type = str(json.__type)?.split("#").pop();
  if (type === "ResourceNotFoundException") {
    return new VaultProviderError(
      "provider_not_found",
      `${label}: ${what} was not found.${detail}`,
    );
  }
  if (type === "ThrottlingException" || type === "TooManyRequestsException") {
    return new VaultProviderError(
      "provider_rate_limited",
      `${label} is throttling requests.${detail}`,
    );
  }
  if (type === "AccessDeniedException" || type === "UnrecognizedClientException") {
    return new VaultProviderError(
      "provider_permission_denied",
      `${label} refused ${what} for the workspace's cloud identity.${detail} Grant the identity read access to this secret store.`,
    );
  }
  return new VaultProviderError(
    "provider_unavailable",
    `${label} could not ${what} (HTTP ${status}${type ? `, ${type}` : ""}).${detail}`,
  );
}

export function createCloudSecretStoreProvider(options: CloudSecretStoreOptions): VaultProvider {
  const { kind } = options;
  const label = CLOUD_SECRET_STORE_LABELS[kind];
  const vaults = [...new Set(options.vaults.map((vault) => canonicalVault(kind, vault)))];
  const now = options.now ?? Date.now;
  for (const vault of vaults) {
    if (!isCloudSecretStoreVault(kind, vault)) {
      throw new VaultProviderError(
        "provider_auth_invalid",
        `${label}: "${vault.slice(0, 64)}" is not a valid name`,
      );
    }
  }
  const knownVault = (vault: string): string => {
    const canonical = canonicalVault(kind, vault);
    if (!vaults.includes(canonical)) {
      throw new VaultProviderError(
        "provider_not_found",
        `${label}: ${vault.slice(0, 64)} is not part of this connection`,
      );
    }
    return canonical;
  };
  const call = async (
    ctx: VaultProviderContext,
    op: "list" | "read",
    what: string,
    request: Omit<CloudSecretStoreRequest, "signal">,
  ): Promise<Record<string, unknown>> => {
    ctx.budget.take(op);
    const signal = ctx.signal
      ? AbortSignal.any([ctx.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
      : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let response: Response;
    let json: Record<string, unknown>;
    try {
      response = await options.send({ ...request, signal });
      json = await readJson(response);
    } catch (error) {
      if (error instanceof VaultProviderError) throw error;
      throw new VaultProviderError(
        "provider_unavailable",
        `${label} could not be reached to ${what} (${error instanceof Error ? error.name : "network error"}).`,
      );
    }
    if (!response.ok) throw refusal(label, what, response.status, json);
    return json;
  };
  const fresh = (ctx: VaultProviderContext) => {
    const at = new Date(now()).toISOString();
    ctx.onFreshness?.({
      state: "current",
      lastCheckedAt: at,
      sourceSyncedAt: at,
      source: "live",
      errorCode: null,
      retryAt: null,
    });
  };
  const item = (name: string, updatedAt: string | null): ProviderItemMeta => ({
    externalItemId: itemIdOf(name),
    name: cutText(name, VAULT_LIMITS.nameMaxChars),
    type: "api_key",
    websites: [],
    fields: [{ externalFieldId: VALUE_FIELD, name: VALUE_FIELD, kind: "concealed" }],
    version: updatedAt,
    updatedAt,
  });
  const iso = (value: unknown): string | null => {
    const date =
      typeof value === "number"
        ? new Date(value * 1000)
        : typeof value === "string"
          ? new Date(value)
          : null;
    return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
  };

  /** One page of secret names. */
  const listPage = async (
    ctx: VaultProviderContext,
    vault: string,
    cursor: string | undefined,
    namePrefix?: string,
  ): Promise<{ items: ProviderItemMeta[]; next: string | undefined }> => {
    if (kind === "awssecretsmanager") {
      const json = await call(ctx, "list", "list secrets", {
        method: "POST",
        url: new URL(
          `https://secretsmanager.${vault}.${vault.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com"}/`,
        ),
        headers: {
          "content-type": "application/x-amz-json-1.1",
          "x-amz-target": "secretsmanager.ListSecrets",
        },
        body: JSON.stringify({
          MaxResults: 100,
          ...(cursor ? { NextToken: cursor } : {}),
          ...(namePrefix ? { Filters: [{ Key: "name", Values: [namePrefix] }] } : {}),
        }),
        aws: { region: vault, service: "secretsmanager" },
      });
      const list = Array.isArray(json.SecretList)
        ? (json.SecretList as Record<string, unknown>[])
        : [];
      return {
        items: list.flatMap((secret) => {
          const name = str(secret.Name);
          if (!name) return [];
          rememberLongName(name);
          const meta = item(name, iso(secret.LastChangedDate) ?? iso(secret.CreatedDate));
          // A lookup by prefix needs the full name, to read a shortened item ID.
          return [namePrefix ? { ...meta, name } : meta];
        }),
        next: str(json.NextToken),
      };
    }
    if (kind === "azurekeyvault") {
      const url = cursor
        ? new URL(cursor)
        : new URL(`https://${vault}.vault.azure.net/secrets?api-version=7.4&maxresults=25`);
      // Only ever follow the vault's own next links.
      if (url.hostname !== `${vault.toLowerCase()}.vault.azure.net` || url.protocol !== "https:") {
        throw new VaultProviderError(
          "provider_unavailable",
          `${label} returned an unexpected next page`,
        );
      }
      const json = await call(ctx, "list", "list secrets", { method: "GET", url, headers: {} });
      const list = Array.isArray(json.value) ? (json.value as Record<string, unknown>[]) : [];
      return {
        items: list.flatMap((secret) => {
          const id = str(secret.id);
          const name = id?.split("/secrets/")[1]?.split("/")[0];
          const attributes = (secret.attributes ?? {}) as Record<string, unknown>;
          // Certificate-backed secrets and disabled secrets are not readable values.
          if (!name || secret.managed === true || attributes.enabled === false) return [];
          return [item(name, iso(attributes.updated))];
        }),
        next: str(json.nextLink),
      };
    }
    const url = new URL(`https://secretmanager.googleapis.com/v1/projects/${vault}/secrets`);
    url.searchParams.set("pageSize", "250");
    if (cursor) url.searchParams.set("pageToken", cursor);
    const json = await call(ctx, "list", "list secrets", { method: "GET", url, headers: {} });
    const list = Array.isArray(json.secrets) ? (json.secrets as Record<string, unknown>[]) : [];
    return {
      items: list.flatMap((secret) => {
        const name = str(secret.name)?.split("/secrets/")[1];
        return name ? [item(name, iso(secret.createTime))] : [];
      }),
      next: str(json.nextPageToken),
    };
  };

  /**
   * The full AWS name behind a shortened item ID: known from listing, or found
   * by listing its prefix, which also learns the other long names on that page.
   */
  const awsFullName = async (
    ctx: VaultProviderContext,
    vault: string,
    itemId: string,
  ): Promise<string> => {
    const known = longNames.get(itemId);
    if (known) return known;
    const [prefix, hash] = itemId.split("#");
    if (!prefix || !hash) return itemId;
    let cursor: string | undefined;
    do {
      const page = await listPage(ctx, vault, cursor, prefix);
      const match = page.items.find((each) => digest(each.name) === hash);
      if (match) return match.name;
      cursor = page.next;
    } while (cursor);
    throw new VaultProviderError(
      "provider_not_found",
      `${label}: secret ${prefix.slice(0, 120)}… was not found.`,
    );
  };

  const readValue = async (
    ctx: VaultProviderContext,
    vault: string,
    itemId: string,
  ): Promise<string> => {
    const name =
      kind === "awssecretsmanager" && itemId.includes("#")
        ? await awsFullName(ctx, vault, itemId)
        : itemId;
    const what = `read secret ${name.slice(0, 120)}`;
    if (kind === "awssecretsmanager") {
      const json = await call(ctx, "read", what, {
        method: "POST",
        url: new URL(
          `https://secretsmanager.${vault}.${vault.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com"}/`,
        ),
        headers: {
          "content-type": "application/x-amz-json-1.1",
          "x-amz-target": "secretsmanager.GetSecretValue",
        },
        body: JSON.stringify({ SecretId: name }),
        aws: { region: vault, service: "secretsmanager" },
      });
      const text = str(json.SecretString);
      if (text !== undefined) return text;
      // A binary secret stays base64, as AWS returns it: decoding could corrupt it.
      const binary = str(json.SecretBinary);
      if (binary !== undefined) return binary;
      throw new VaultProviderError(
        "provider_not_found",
        `${label}: secret ${name.slice(0, 120)} has no value`,
      );
    }
    if (kind === "azurekeyvault") {
      const json = await call(ctx, "read", what, {
        method: "GET",
        url: new URL(
          `https://${vault}.vault.azure.net/secrets/${encodeURIComponent(name)}?api-version=7.4`,
        ),
        headers: {},
      });
      const value = typeof json.value === "string" ? json.value : undefined;
      if (value === undefined) {
        throw new VaultProviderError(
          "provider_not_found",
          `${label}: secret ${name.slice(0, 120)} has no value`,
        );
      }
      return value;
    }
    const json = await call(ctx, "read", what, {
      method: "GET",
      url: new URL(
        `https://secretmanager.googleapis.com/v1/projects/${vault}/secrets/${encodeURIComponent(name)}/versions/latest:access`,
      ),
      headers: {},
    });
    const data = str((json.payload as Record<string, unknown> | undefined)?.data);
    if (data === undefined) {
      throw new VaultProviderError(
        "provider_not_found",
        `${label}: secret ${name.slice(0, 120)} has no value`,
      );
    }
    // Text when the bytes are UTF-8; a binary secret stays base64, as with AWS.
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        Buffer.from(data, "base64"),
      );
    } catch {
      return data;
    }
  };

  const readOnly = (): never => {
    throw new VaultProviderError(
      "provider_permission_denied",
      `${label} is connected read-only: Opengeni never writes to it. Change secrets in ${label} itself.`,
    );
  };

  return {
    id: kind,
    capabilities(): VaultProviderCapabilities {
      return {
        write: false,
        createVault: false,
        totp: false,
        files: false,
        groupGrants: false,
        passkeys: false,
        operations: {
          createItemTypes: [],
          updateItem: false,
          removeField: false,
          archiveItem: false,
          archiveKind: "none",
          deleteItem: false,
          restoreItem: false,
          readFiles: false,
          writeFiles: false,
          createTotp: false,
          updateTotp: false,
          createVault: false,
          restoreFieldHistory: false,
        },
      };
    },
    async validate(ctx) {
      // One reachable store is enough. A store the identity cannot read
      // fails on its own, with the cloud's message, when it is linked or read.
      let refused: unknown;
      let reached = false;
      for (const vault of vaults) {
        try {
          await listPage(ctx, vault, undefined);
          reached = true;
        } catch (error) {
          refused ??= error;
        }
      }
      if (!reached) throw refused;
      return { accountName: options.accountName ?? cutText(`${label}: ${vaults.join(", ")}`, 200) };
    },
    async listVaults(): Promise<ProviderVault[]> {
      return vaults.map((vault) => ({
        externalVaultId: vault,
        name: cutText(`${label} ${vault}`, VAULT_LIMITS.nameMaxChars),
        contentVersion: null,
        itemCount: null,
        writeAccess: "read_only" as const,
      }));
    },
    async listItems(ctx, vault) {
      const store = knownVault(vault);
      const items: ProviderItemMeta[] = [];
      let cursor: string | undefined;
      do {
        const page = await listPage(ctx, store, cursor);
        items.push(...page.items);
        cursor = page.next;
        if (items.length > VAULT_LIMITS.itemsPerVault) {
          throw new VaultProviderError(
            "provider_inventory_incomplete",
            `${label} ${vault} has more secrets than can be mirrored at once`,
          );
        }
      } while (cursor);
      fresh(ctx);
      return items;
    },
    async readFields(ctx, vault, itemId, fieldIds) {
      const store = knownVault(vault);
      for (const fieldId of fieldIds) {
        if (fieldId !== VALUE_FIELD) {
          throw new VaultProviderError(
            "provider_not_found",
            `${label} secrets have only a value field`,
          );
        }
      }
      if (fieldIds.length === 0) return [];
      const value = await readValue(ctx, store, itemId);
      return [{ externalFieldId: VALUE_FIELD, material: { type: "text", value } }];
    },
    async writeItem() {
      return readOnly();
    },
    async archiveItem() {
      return readOnly();
    },
  };
}
