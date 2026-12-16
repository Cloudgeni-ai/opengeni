// Settings > Cloud identities: `?section=cloud&cloud=aws|azure|gcp` opens one
// cloud's default identity; `&identity=<id>` another one, `&identity=new` adds
// one.
export type CloudIdentityCloud = "aws" | "azure" | "gcp";

export const CLOUD_IDENTITY_CLOUDS: readonly CloudIdentityCloud[] = ["aws", "azure", "gcp"];

export function parseCloudParam(value: unknown): CloudIdentityCloud | undefined {
  return CLOUD_IDENTITY_CLOUDS.includes(value as CloudIdentityCloud)
    ? (value as CloudIdentityCloud)
    : undefined;
}

/** `identity=new`: the page that adds an identity. */
export const NEW_CLOUD_IDENTITY = "new";

const IDENTITY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function parseCloudIdentityParam(value: unknown): string | undefined {
  if (value === NEW_CLOUD_IDENTITY) return NEW_CLOUD_IDENTITY;
  return typeof value === "string" && IDENTITY_ID.test(value) ? value.toLowerCase() : undefined;
}
