import type { CapabilityInstallation } from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext, withWorkspaceRls } from "../database";
import type { OrganizationConnectorRow } from "../organization-connectors";
import { getCapabilityInstallation, projectInstallationConfig } from "./installations";

/** Marks the turned-off installation that switches an organization connector off in one workspace. */
export const ORGANIZATION_CONNECTOR_OVERRIDE_METADATA_KEY = "organizationOverride";

export function isOrganizationConnectorOverride(
  installation: Pick<CapabilityInstallation, "status" | "metadata">,
): boolean {
  return (
    installation.status === "disabled" &&
    installation.metadata[ORGANIZATION_CONNECTOR_OVERRIDE_METADATA_KEY] === true
  );
}

/**
 * Turns the organization's connector off in this workspace: a turned-off
 * installation of the same capability, which wins over the organization's
 * setup. An existing installation is returned unchanged.
 */
export async function turnOffOrganizationConnectorInWorkspace(
  db: Database,
  input: { accountId: string; workspaceId: string; capabilityId: string },
): Promise<CapabilityInstallation> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await scopedDb
        .insert(schema.capabilityInstallations)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          capabilityId: input.capabilityId,
          kind: "mcp",
          status: "disabled",
          config: {},
          metadata: { [ORGANIZATION_CONNECTOR_OVERRIDE_METADATA_KEY]: true },
        })
        .onConflictDoNothing();
      const current = await getCapabilityInstallation(
        scopedDb,
        input.workspaceId,
        input.capabilityId,
      );
      if (!current) throw new Error("Failed to turn the organization connector off");
      return current;
    },
  );
}

/**
 * Removes this workspace's turned-off override, so the organization's
 * connector applies again. Any other installation is left alone (false).
 */
export async function restoreOrganizationConnectorInWorkspace(
  db: Database,
  workspaceId: string,
  capabilityId: string,
): Promise<boolean> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const deleted = await scopedDb
      .delete(schema.capabilityInstallations)
      .where(
        and(
          eq(schema.capabilityInstallations.workspaceId, workspaceId),
          eq(schema.capabilityInstallations.capabilityId, capabilityId),
          eq(schema.capabilityInstallations.status, "disabled"),
          sql`${schema.capabilityInstallations.metadata} -> ${ORGANIZATION_CONNECTOR_OVERRIDE_METADATA_KEY} = 'true'::jsonb`,
        ),
      )
      .returning({ id: schema.capabilityInstallations.id });
    return deleted.length > 0;
  });
}

/**
 * An organization connector reaching this workspace, shaped as the
 * installation a workspace setup of it would be (header names only).
 */
export function organizationConnectorAsInstallation(
  connector: OrganizationConnectorRow,
  workspaceId: string,
): CapabilityInstallation {
  return {
    id: connector.id,
    accountId: connector.accountId,
    workspaceId,
    capabilityId: connector.capabilityId,
    kind: "mcp",
    status: "active",
    config: projectInstallationConfig(connector.config),
    metadata: { ...connector.metadata, organizationConnectorId: connector.id },
    enabledAt: connector.updatedAt.toISOString(),
    updatedAt: connector.updatedAt.toISOString(),
  };
}
