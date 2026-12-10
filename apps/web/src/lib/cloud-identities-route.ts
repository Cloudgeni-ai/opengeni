// Settings > Cloud identities: `?section=cloud&cloud=aws|azure|gcp` opens one
// cloud's page.
export type CloudIdentityCloud = "aws" | "azure" | "gcp";

export const CLOUD_IDENTITY_CLOUDS: readonly CloudIdentityCloud[] = ["aws", "azure", "gcp"];

export function parseCloudParam(value: unknown): CloudIdentityCloud | undefined {
  return CLOUD_IDENTITY_CLOUDS.includes(value as CloudIdentityCloud)
    ? (value as CloudIdentityCloud)
    : undefined;
}
