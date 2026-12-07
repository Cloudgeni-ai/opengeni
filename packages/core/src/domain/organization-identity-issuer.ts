import type { Settings } from "@opengeni/config";
import {
  identityIssuerBaseUrl,
  markOrganizationIdentityNextKeyPublished,
  organizationIdentityIssuerDocuments,
  organizationIdentityJwksUrl,
  type AuthorizeOrganizationConnectorAdministration,
  type Database,
  type OrganizationIdentityIssuerKey,
} from "@opengeni/db";
import { createObjectStorage, type ObjectStorage } from "@opengeni/storage";

/** Whether the issuer documents reached the static location, and why not. */
export type IssuerPublication = { published: boolean; message: string | null };

const storages = new WeakMap<object, Pick<ObjectStorage, "putObject"> | null>();

/** The file store's backend and credentials, pointed at the issuer bucket. */
function issuerStorage(settings: Settings): Pick<ObjectStorage, "putObject"> | null {
  if (!storages.has(settings)) {
    storages.set(
      settings,
      createObjectStorage({ ...settings, objectStorageBucket: settings.identityIssuerBucket! }),
    );
  }
  return storages.get(settings)!;
}

const json = (value: unknown) => new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);

/**
 * Writes the organization's issuer documents (discovery and public keys) to
 * OPENGENI_IDENTITY_ISSUER_BUCKET, which is served at
 * OPENGENI_IDENTITY_ISSUER_URL, so clouds verify its tokens while this
 * deployment's own URL stays private. The signing key never leaves
 * Opengeni. Called on every key change; nothing to do without a bucket.
 */
export async function publishOrganizationIdentityIssuer(
  settings: Settings,
  key: OrganizationIdentityIssuerKey,
  storage?: Pick<ObjectStorage, "putObject"> | null,
): Promise<IssuerPublication> {
  const bucket = settings.identityIssuerBucket;
  if (!bucket) return { published: false, message: null };
  const base = identityIssuerBaseUrl(settings);
  if (!settings.identityIssuerUrl || !base) {
    return {
      published: false,
      message:
        "OPENGENI_IDENTITY_ISSUER_BUCKET is set without OPENGENI_IDENTITY_ISSUER_URL, the public URL clouds read the bucket at.",
    };
  }
  const target = storage === undefined ? issuerStorage(settings) : storage;
  if (!target) {
    return {
      published: false,
      message:
        "Opengeni's file storage is not configured, so it cannot write the issuer documents to OPENGENI_IDENTITY_ISSUER_BUCKET.",
    };
  }
  const { discovery, jwks } = organizationIdentityIssuerDocuments(base, key);
  const prefix = `v1/organizations/${key.accountId.toLowerCase()}/identity`;
  try {
    // The keys first: the discovery document points at them.
    await target.putObject({
      key: `${prefix}/jwks.json`,
      contentType: "application/json",
      body: json(jwks),
    });
    for (const name of ["openid-configuration", "oauth-authorization-server"]) {
      await target.putObject({
        key: `${prefix}/.well-known/${name}`,
        contentType: "application/json",
        body: json(discovery),
      });
    }
    return { published: true, message: null };
  } catch (error) {
    const said = error instanceof Error ? `${error.name}: ${error.message}` : "unknown error";
    return {
      published: false,
      message: `Opengeni could not write the issuer documents to ${bucket} (${said.slice(0, 300)}). Give Opengeni's storage identity write access to that bucket, then publish again.`,
    };
  }
}

/**
 * Whether this deployment serves the issuer itself, so a key is visible to
 * clouds the moment it exists. With OPENGENI_IDENTITY_ISSUER_URL, clouds
 * read a static copy that Opengeni or the operator writes.
 */
export function identityIssuerServedLive(settings: Settings): boolean {
  return !settings.identityIssuerUrl;
}

/**
 * Whether the public keys clouds read at the issuer URL list `keyId`: what a
 * cloud sees, through any cache in front of it. Null when they can't be read.
 */
export async function identityIssuerListsKey(
  settings: Settings,
  accountId: string,
  keyId: string,
): Promise<boolean | null> {
  const base = identityIssuerBaseUrl(settings);
  if (!base) return null;
  try {
    const response = await fetch(organizationIdentityJwksUrl(base, accountId), {
      signal: AbortSignal.timeout(10_000),
      redirect: "follow",
    });
    if (response.status === 403 || response.status === 404) return false;
    if (!response.ok) return null;
    const text = await response.text();
    if (text.length > 256_000) return null;
    const body = JSON.parse(text) as { keys?: { kid?: unknown }[] };
    return Array.isArray(body.keys) && body.keys.some((key) => key?.kid === keyId);
  } catch {
    return null;
  }
}

/**
 * Publishes, then records that the next key reached the static location, so
 * it may start signing a day later. Organization admins only.
 */
export async function publishOrganizationIdentityIssuerAndRecord(
  db: Database,
  settings: Settings,
  key: OrganizationIdentityIssuerKey,
  authorize: AuthorizeOrganizationConnectorAdministration,
): Promise<IssuerPublication> {
  const publication = await publishOrganizationIdentityIssuer(settings, key);
  if (publication.published && key.nextKeyId && !key.nextPublishedAt) {
    await markOrganizationIdentityNextKeyPublished(
      db,
      { accountId: key.accountId },
      key.nextKeyId,
      authorize,
    );
  }
  return publication;
}

/**
 * Publishes after a key is created or used for a new trust, without failing
 * the caller: the admin can publish again from the organization's issuer.
 */
export async function publishOrganizationIdentityIssuerQuietly(
  settings: Settings,
  key: OrganizationIdentityIssuerKey,
): Promise<void> {
  try {
    const result = await publishOrganizationIdentityIssuer(settings, key);
    if (result.message) {
      console.warn("[identity-issuer] issuer documents not published", {
        accountId: key.accountId,
        message: result.message,
      });
    }
  } catch (error) {
    console.warn("[identity-issuer] issuer documents not published", {
      accountId: key.accountId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
