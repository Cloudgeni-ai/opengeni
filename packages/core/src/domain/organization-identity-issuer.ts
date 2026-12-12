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

/** A publication, and what clouds were seen to read around it. */
export type RecordedIssuerPublication = IssuerPublication & {
  /** When the next key counts as published after this call; null until clouds can be shown to see it. */
  nextPublishedAt: Date | null;
  /**
   * Whether the public `jwks.json` listed the next key before and after the
   * write: false when it did not, null when it could not be read, true when
   * it did or no check was needed.
   */
  listed: { before: boolean | null; after: boolean | null };
};

/**
 * Publishes, then records that the next key is published, so it may start
 * signing a day later. Every write to the bucket goes through here. A write
 * that may restore a lost next key first forgets when it was published, and
 * the day starts only once the public `jwks.json` is seen to list the key
 * after a complete write: a partial write, or a copy clouds can't read yet,
 * leaves it unpublished. Organization admins only.
 */
export async function publishOrganizationIdentityIssuerAndRecord(
  db: Database,
  settings: Settings,
  key: OrganizationIdentityIssuerKey,
  authorize: AuthorizeOrganizationConnectorAdministration,
): Promise<RecordedIssuerPublication> {
  const nextKeyId = key.nextKeyId;
  let listedBefore: boolean | null = true;
  if (settings.identityIssuerBucket && nextKeyId && key.nextPublishedAt) {
    listedBefore = await identityIssuerListsKey(settings, key.accountId, nextKeyId);
    if (listedBefore !== true) {
      await markOrganizationIdentityNextKeyPublished(
        db,
        { accountId: key.accountId },
        nextKeyId,
        authorize,
        { clear: true },
      );
    }
  }
  const unrecorded = !key.nextPublishedAt || listedBefore !== true;
  const publication = await publishOrganizationIdentityIssuer(settings, key);
  let nextPublishedAt = unrecorded ? null : key.nextPublishedAt;
  let listedAfter: boolean | null = true;
  if (publication.published && nextKeyId && unrecorded) {
    listedAfter = await identityIssuerListsKey(settings, key.accountId, nextKeyId);
    if (listedAfter === true) {
      const recorded = await markOrganizationIdentityNextKeyPublished(
        db,
        { accountId: key.accountId },
        nextKeyId,
        authorize,
      );
      nextPublishedAt = recorded?.nextPublishedAt ?? null;
    }
  }
  return { ...publication, nextPublishedAt, listed: { before: listedBefore, after: listedAfter } };
}

/**
 * Publishes after a key is created or used for a new trust, without failing
 * the caller. An organization admin's write records like their publish.
 * Anyone else's only writes when it can't restore a lost next key under an
 * old record, and records nothing: an admin's publish or rotate does.
 */
export async function publishOrganizationIdentityIssuerQuietly(
  db: Database,
  settings: Settings,
  key: OrganizationIdentityIssuerKey,
  authorize: AuthorizeOrganizationConnectorAdministration,
): Promise<void> {
  if (!settings.identityIssuerBucket) return;
  const warn = (message: string) =>
    console.warn("[identity-issuer] issuer documents not published", {
      accountId: key.accountId,
      message,
    });
  try {
    const admin = await authorize().then(
      () => true,
      () => false,
    );
    if (admin) {
      const result = await publishOrganizationIdentityIssuerAndRecord(db, settings, key, authorize);
      if (result.message) warn(result.message);
      return;
    }
    if (
      key.nextKeyId &&
      key.nextPublishedAt &&
      (await identityIssuerListsKey(settings, key.accountId, key.nextKeyId)) !== true
    ) {
      warn(
        "The public copy does not list the next key; an organization owner or admin publishes the issuer again.",
      );
      return;
    }
    const result = await publishOrganizationIdentityIssuer(settings, key);
    if (result.message) warn(result.message);
  } catch (error) {
    warn(error instanceof Error ? error.message : String(error));
  }
}
