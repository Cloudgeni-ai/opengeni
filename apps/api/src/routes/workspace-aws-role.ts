import { randomBytes } from "node:crypto";
import { WorkspaceAwsRole } from "@opengeni/contracts";
import type { WorkspaceAwsRoleRow } from "@opengeni/db";

export function awsRoleProjection(row: WorkspaceAwsRoleRow): WorkspaceAwsRole {
  return WorkspaceAwsRole.parse({
    workspaceId: row.workspaceId,
    roleArn: row.roleArn,
    externalId: row.externalId,
    region: row.region,
    durationSeconds: row.durationSeconds,
    enabled: row.enabled,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

/** Unique per workspace and chosen by Opengeni, never by a tenant (confused deputy). */
export function newAwsExternalId(): string {
  return `opengeni-${randomBytes(16).toString("hex")}`;
}
