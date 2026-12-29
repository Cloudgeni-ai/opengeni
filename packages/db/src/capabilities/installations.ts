import type {
  CapabilityInstallation,
  CapabilityInstallationStatus,
  CapabilityKind,
} from "@opengeni/contracts";
import { and, desc, eq } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext, withWorkspaceRls } from "../database";
import { IntegrationChangeRequiresAdminError } from "../integration-bindings";
import { encryptedHeadersConfig } from "./mcp-config";

export type EnableCapabilityInstallationInput = {
  accountId: string;
  workspaceId: string;
  capabilityId: string;
  kind: "mcp";
  /** Automatic setup must preserve every existing installation, including disabled ones. */
  onlyIfUninstalled?: boolean;
  config?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  /** The person turning it on or changing it; recorded as its installer. */
  installedBySubjectId?: string | null;
};

export async function enableCapabilityInstallation(
  db: Database,
  input: EnableCapabilityInstallationInput,
): Promise<CapabilityInstallation> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const now = new Date();
      // Read the raw row (not the generic projection) so an omitted config
      // preserves stored credential-header ciphertext.
      const [existing] = await scopedDb
        .select()
        .from(schema.capabilityInstallations)
        .where(
          and(
            eq(schema.capabilityInstallations.workspaceId, input.workspaceId),
            eq(schema.capabilityInstallations.capabilityId, input.capabilityId),
          ),
        )
        .limit(1);
      if (existing) {
        if (input.onlyIfUninstalled) return mapCapabilityInstallation(existing);
        const [row] = await scopedDb
          .update(schema.capabilityInstallations)
          .set({
            kind: input.kind,
            status: "active",
            config: input.config ?? existing.config,
            metadata: input.metadata ?? existing.metadata,
            enabledAt: now,
            updatedAt: now,
            // Changing an installation hands it to whoever changed it.
            installedBySubjectId: input.installedBySubjectId ?? null,
          })
          .where(
            and(
              eq(schema.capabilityInstallations.workspaceId, input.workspaceId),
              eq(schema.capabilityInstallations.capabilityId, input.capabilityId),
            ),
          )
          .returning();
        if (!row) {
          throw new Error(`Capability installation not found: ${input.capabilityId}`);
        }
        return mapCapabilityInstallation(row);
      }
      const insert = scopedDb.insert(schema.capabilityInstallations).values({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        capabilityId: input.capabilityId,
        kind: input.kind,
        status: "active",
        config: input.config ?? {},
        metadata: input.metadata ?? {},
        installedBySubjectId: input.installedBySubjectId ?? null,
      });
      const [row] = await (
        input.onlyIfUninstalled ? insert.onConflictDoNothing() : insert
      ).returning();
      if (!row && input.onlyIfUninstalled) {
        // A concurrent installation won. Never turn a create-only completion
        // into an update of its status, credentials, or restricted config.
        const current = await getCapabilityInstallation(
          scopedDb,
          input.workspaceId,
          input.capabilityId,
        );
        if (current) return current;
      }
      if (!row) {
        throw new Error("Failed to enable capability installation");
      }
      return mapCapabilityInstallation(row);
    },
  );
}

/** Who turned each MCP server on in a workspace, and whether it is on now. */
export async function listCapabilityInstallationInstallers(
  db: Database,
  workspaceId: string,
): Promise<Map<string, { status: string; installedBySubjectId: string | null }>> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        capabilityId: schema.capabilityInstallations.capabilityId,
        status: schema.capabilityInstallations.status,
        installedBySubjectId: schema.capabilityInstallations.installedBySubjectId,
      })
      .from(schema.capabilityInstallations)
      .where(eq(schema.capabilityInstallations.workspaceId, workspaceId));
    return new Map(
      rows.map((row) => [
        row.capabilityId,
        { status: row.status, installedBySubjectId: row.installedBySubjectId },
      ]),
    );
  });
}

/**
 * Removes an MCP server's installation from a workspace, so it is no longer
 * on and can be turned on again from scratch (whoever does so becomes its
 * installer). With `memberRemoval` the caller must be the recorded installer
 * of an installation that is on: one an admin or another person turned on,
 * one with no recorded installer, or one an admin turned off stays with
 * admins ({@link IntegrationChangeRequiresAdminError}). Decided on the locked
 * row, in the removal transaction. Null when nothing is installed.
 */
export async function removeCapabilityInstallation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    capabilityId: string;
    subjectId: string;
    memberRemoval?: boolean;
  },
): Promise<CapabilityInstallation | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const where = and(
        eq(schema.capabilityInstallations.workspaceId, input.workspaceId),
        eq(schema.capabilityInstallations.capabilityId, input.capabilityId),
      );
      const [existing] = await scopedDb
        .select()
        .from(schema.capabilityInstallations)
        .where(where)
        .limit(1)
        .for("update");
      if (!existing) return null;
      if (input.memberRemoval) {
        if (existing.installedBySubjectId !== input.subjectId)
          throw new IntegrationChangeRequiresAdminError(
            "Only an admin can remove a server someone else added",
          );
        if (existing.status !== "active")
          throw new IntegrationChangeRequiresAdminError(
            "An admin turned this server off. Only an admin can remove it.",
          );
      }
      await scopedDb.delete(schema.capabilityInstallations).where(where);
      return mapCapabilityInstallation(existing);
    },
  );
}

/**
 * Deletes a workspace's own catalog entry and its installation here, if any,
 * in one transaction: for example a custom MCP server whose first Connect
 * failed. Connections are separate and stay. Returns whether the entry
 * existed.
 */
export async function deleteWorkspaceCatalogItem(
  db: Database,
  input: { accountId: string; workspaceId: string; capabilityId: string },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await scopedDb
        .delete(schema.capabilityInstallations)
        .where(
          and(
            eq(schema.capabilityInstallations.workspaceId, input.workspaceId),
            eq(schema.capabilityInstallations.capabilityId, input.capabilityId),
          ),
        );
      const deleted = await scopedDb
        .delete(schema.capabilityCatalogItems)
        .where(
          and(
            eq(schema.capabilityCatalogItems.workspaceId, input.workspaceId),
            eq(schema.capabilityCatalogItems.id, input.capabilityId),
          ),
        )
        .returning({ id: schema.capabilityCatalogItems.id });
      return deleted.length > 0;
    },
  );
}

export async function disableCapabilityInstallation(
  db: Database,
  workspaceId: string,
  capabilityId: string,
): Promise<CapabilityInstallation> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .update(schema.capabilityInstallations)
      .set({
        status: "disabled",
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.capabilityInstallations.workspaceId, workspaceId),
          eq(schema.capabilityInstallations.capabilityId, capabilityId),
        ),
      )
      .returning();
    if (!row) {
      throw new Error(`Capability installation not found: ${capabilityId}`);
    }
    return mapCapabilityInstallation(row);
  });
}

export async function listCapabilityInstallations(
  db: Database,
  workspaceId: string,
): Promise<CapabilityInstallation[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.capabilityInstallations)
      .where(eq(schema.capabilityInstallations.workspaceId, workspaceId))
      .orderBy(desc(schema.capabilityInstallations.updatedAt));
    return rows.map(mapCapabilityInstallation);
  });
}

export async function getCapabilityInstallation(
  db: Database,
  workspaceId: string,
  capabilityId: string,
): Promise<CapabilityInstallation | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.capabilityInstallations)
      .where(
        and(
          eq(schema.capabilityInstallations.workspaceId, workspaceId),
          eq(schema.capabilityInstallations.capabilityId, capabilityId),
        ),
      )
      .limit(1);
    return row ? mapCapabilityInstallation(row) : null;
  });
}

function mapCapabilityInstallation(
  row: typeof schema.capabilityInstallations.$inferSelect,
): CapabilityInstallation {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    capabilityId: row.capabilityId,
    kind: row.kind as CapabilityKind,
    status: row.status as CapabilityInstallationStatus,
    config: projectInstallationConfig(row.config),
    metadata: row.metadata,
    enabledAt: row.enabledAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Stored credential-header ciphertext never leaves the database through the
 * generic installation mapping — callers see only the sorted header names.
 * The runtime reads ciphertext through listEnabledMcpCapabilityServers and
 * the enable flow through getStoredCapabilityHeaderCiphertext.
 */
export function projectInstallationConfig(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const headersEncrypted = encryptedHeadersConfig(config.headersEncrypted);
  if (!headersEncrypted) {
    return config;
  }
  const { headersEncrypted: _omitted, ...rest } = config;
  return { ...rest, headerNames: Object.keys(headersEncrypted).sort() };
}
