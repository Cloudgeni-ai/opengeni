import {
  type CapabilityCatalogItem,
  type CapabilityKind,
  type CapabilitySource,
  capabilityCatalogItemIsTrustedForExposure,
} from "@opengeni/contracts";
import { microsoftDynamicsProductForMcpUrl } from "@opengeni/contracts/microsoft-dynamics";
import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext, withWorkspaceRls } from "../database";
import {
  connectionRefConfig,
  encryptedHeadersConfig,
  mcpConnectivityOk,
  PREVIOUS_ENDPOINT_URLS_KEY,
  shortHash,
} from "./mcp-config";

export type CreateCapabilityCatalogItemInput = {
  accountId: string;
  workspaceId: string;
  id: string;
  kind: "mcp";
  source: CapabilitySource;
  name: string;
  description?: string | null;
  category?: string;
  tags?: string[];
  homepageUrl?: string | null;
  endpointUrl?: string | null;
  installUrl?: string | null;
  authModel?: string | null;
  /** A known service's sign-in, when the address identifies it (e.g. Microsoft Dynamics). */
  authKind?: "oauth2" | null;
  mcpUrl?: string | null;
  providerDomain?: string | null;
  metadata?: Record<string, unknown>;
  /**
   * Insert only: an existing workspace row with this id is returned unchanged
   * instead of being rewritten (a member adding a server never edits one).
   */
  createOnly?: boolean;
};

export type ImportBatch = {
  id: string;
  source: string;
  snapshotDate: string;
  snapshotRef: string | null;
  attributionNote: string;
  importedCount: number;
  skippedCount: number;
  quarantinedCount: number;
  logoFailureCount: number;
  staleCount: number;
  details: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type CreateImportBatchInput = {
  source: string;
  snapshotDate: Date;
  snapshotRef?: string | null;
  attributionNote: string;
  importedCount?: number;
  skippedCount?: number;
  quarantinedCount?: number;
  logoFailureCount?: number;
  staleCount?: number;
  details?: Record<string, unknown>;
};

export type UpdateImportBatchCountsInput = {
  importedCount: number;
  skippedCount: number;
  quarantinedCount: number;
  logoFailureCount: number;
  staleCount: number;
  details?: Record<string, unknown>;
};

export type RegistryCapabilityCatalogItemInput = {
  id: string;
  providerDomain: string;
  name: string;
  description?: string | null;
  mcpUrl: string;
  transport: string;
  authKind: "oauth2" | "api_key" | "none" | "unknown";
  credentialFacts: Array<Record<string, unknown>>;
  tier: "verified" | "community";
  provenance: string;
  logoAssetPath?: string | null;
  /**
   * The row has no logo by policy (an overlay `logoSourceUrl: null`, or a
   * screened letter placeholder): clear any asset an earlier import stored.
   * Without it a null `logoAssetPath` keeps the existing asset, because a
   * skipped or failed fetch must not erase a good logo.
   */
  clearLogoAsset?: boolean;
  importBatchId: string;
  scopesHint?: string[];
  homepageUrl?: string | null;
  installUrl?: string | null;
  /** Curated catalog grouping. Defaults to the registry-wide "integrations". */
  category?: string | null;
  tags?: string[];
  metadata?: Record<string, unknown>;
};

export type RegistryCatalogSurfaceKey = {
  id: string;
  providerDomain: string;
  mcpUrl: string;
};

export const registryCapabilitySource = "registry" as CapabilitySource;

export async function createImportBatch(
  db: Database,
  input: CreateImportBatchInput,
): Promise<ImportBatch> {
  const [row] = await db
    .insert(schema.importBatches)
    .values({
      source: input.source,
      snapshotDate: input.snapshotDate,
      snapshotRef: input.snapshotRef ?? null,
      attributionNote: input.attributionNote,
      importedCount: input.importedCount ?? 0,
      skippedCount: input.skippedCount ?? 0,
      quarantinedCount: input.quarantinedCount ?? 0,
      logoFailureCount: input.logoFailureCount ?? 0,
      staleCount: input.staleCount ?? 0,
      details: input.details ?? {},
    })
    .returning();
  if (!row) {
    throw new Error("Failed to create import batch");
  }
  return mapImportBatch(row);
}

export async function findCompletedImportBatch(
  db: Database,
  input: { source: string; snapshotRef: string; importedCount: number },
): Promise<ImportBatch | null> {
  const [row] = await db
    .select()
    .from(schema.importBatches)
    .where(
      and(
        eq(schema.importBatches.source, input.source),
        eq(schema.importBatches.snapshotRef, input.snapshotRef),
        eq(schema.importBatches.importedCount, input.importedCount),
      ),
    )
    .orderBy(desc(schema.importBatches.updatedAt))
    .limit(1);
  return row ? mapImportBatch(row) : null;
}

export async function updateImportBatchCounts(
  db: Database,
  id: string,
  input: UpdateImportBatchCountsInput,
): Promise<ImportBatch> {
  const [row] = await db
    .update(schema.importBatches)
    .set({
      importedCount: input.importedCount,
      skippedCount: input.skippedCount,
      quarantinedCount: input.quarantinedCount,
      logoFailureCount: input.logoFailureCount,
      staleCount: input.staleCount,
      ...(input.details ? { details: input.details } : {}),
      updatedAt: new Date(),
    })
    .where(eq(schema.importBatches.id, id))
    .returning();
  if (!row) {
    throw new Error(`Import batch not found: ${id}`);
  }
  return mapImportBatch(row);
}

export async function upsertRegistryCapabilityCatalogItem(
  db: Database,
  input: RegistryCapabilityCatalogItemInput,
): Promise<CapabilityCatalogItem> {
  const now = new Date();
  const metadata = {
    registry: "integrations.sh",
    providerDomain: input.providerDomain,
    scopesHint: input.scopesHint ?? [],
    ...input.metadata,
  };
  const values = {
    id: input.id,
    accountId: null,
    workspaceId: null,
    kind: "mcp" as CapabilityKind,
    source: registryCapabilitySource,
    name: input.name,
    description: input.description ?? null,
    category: input.category ?? "integrations",
    tags: input.tags ?? ["mcp", "integration", input.tier],
    homepageUrl: input.homepageUrl ?? `https://${input.providerDomain}`,
    endpointUrl: input.mcpUrl,
    installUrl: input.installUrl ?? input.homepageUrl ?? `https://${input.providerDomain}`,
    authModel: input.authKind === "none" ? null : "credential_ref",
    providerDomain: input.providerDomain,
    surfaceType: "mcp",
    transport: input.transport,
    mcpUrl: input.mcpUrl,
    authKind: input.authKind,
    credentialFacts: input.credentialFacts,
    tier: input.tier,
    provenance: input.provenance,
    logoAssetPath: input.logoAssetPath ?? null,
    importBatchId: input.importBatchId,
    stale: false,
    staleAt: null,
    metadata,
    updatedAt: now,
  };
  const updateValues = {
    id: values.id,
    kind: values.kind,
    name: values.name,
    description: values.description,
    category: values.category,
    tags: values.tags,
    homepageUrl: values.homepageUrl,
    endpointUrl: values.endpointUrl,
    installUrl: values.installUrl,
    authModel: values.authModel,
    surfaceType: values.surfaceType,
    transport: values.transport,
    authKind: values.authKind,
    credentialFacts: values.credentialFacts,
    tier: values.tier,
    provenance: values.provenance,
    logoAssetPath: input.clearLogoAsset
      ? null
      : sql`coalesce(excluded.logo_asset_path, ${schema.capabilityCatalogItems.logoAssetPath})`,
    importBatchId: values.importBatchId,
    stale: false,
    staleAt: null,
    metadata: values.metadata,
    updatedAt: values.updatedAt,
  };
  const [row] = await db
    .insert(schema.capabilityCatalogItems)
    .values(values)
    .onConflictDoUpdate({
      target: [
        schema.capabilityCatalogItems.source,
        schema.capabilityCatalogItems.providerDomain,
        schema.capabilityCatalogItems.mcpUrl,
      ],
      set: updateValues,
    })
    .returning();
  if (!row) {
    throw new Error("Failed to upsert registry capability catalog item");
  }
  return mapCapabilityCatalogItem(row);
}

export async function listRegistryCatalogSurfaceKeys(
  db: Database,
): Promise<RegistryCatalogSurfaceKey[]> {
  const rows = await db
    .select({
      id: schema.capabilityCatalogItems.id,
      providerDomain: schema.capabilityCatalogItems.providerDomain,
      mcpUrl: schema.capabilityCatalogItems.mcpUrl,
    })
    .from(schema.capabilityCatalogItems)
    .where(eq(schema.capabilityCatalogItems.source, registryCapabilitySource));
  return rows.flatMap((row) =>
    row.providerDomain && row.mcpUrl
      ? [{ id: row.id, providerDomain: row.providerDomain, mcpUrl: row.mcpUrl }]
      : [],
  );
}

export async function markStaleRegistryCatalogItems(
  db: Database,
  activeKeys: Iterable<{ providerDomain: string; mcpUrl: string }>,
  importBatchId: string,
): Promise<number> {
  const active = new Set([...activeKeys].map((key) => `${key.providerDomain}\n${key.mcpUrl}`));
  const existing = await listRegistryCatalogSurfaceKeys(db);
  const stale = existing.filter((row) => !active.has(`${row.providerDomain}\n${row.mcpUrl}`));
  if (stale.length === 0) {
    return 0;
  }
  const now = new Date();
  const updated = await db
    .update(schema.capabilityCatalogItems)
    .set({
      stale: true,
      staleAt: now,
      importBatchId,
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.capabilityCatalogItems.source, registryCapabilitySource),
        inArray(
          schema.capabilityCatalogItems.id,
          stale.map((row) => row.id),
        ),
      ),
    )
    .returning({ id: schema.capabilityCatalogItems.id });
  return updated.length;
}

/** An edited catalog item's metadata: the caller's, with the stored record of previous addresses. */
function metadataKeepingPreviousEndpointUrls(values: {
  endpointUrl: string | null;
  metadata: Record<string, unknown>;
}) {
  const key = sql`${PREVIOUS_ENDPOINT_URLS_KEY}::text`;
  const stored = schema.capabilityCatalogItems.metadata;
  const leaving = schema.capabilityCatalogItems.endpointUrl;
  return sql<Record<string, unknown>>`(${JSON.stringify(values.metadata)}::jsonb - ${key})
    || case
      when ${leaving} <> ${values.endpointUrl}::text
        and not coalesce(${stored} -> ${key}, '[]'::jsonb) @> to_jsonb(${leaving})
        then jsonb_build_object(${key},
          coalesce(${stored} -> ${key}, '[]'::jsonb) || to_jsonb(${leaving}))
      when jsonb_exists(${stored}, ${key})
        then jsonb_build_object(${key}, ${stored} -> ${key})
      else '{}'::jsonb end`;
}

export async function upsertCapabilityCatalogItem(
  db: Database,
  input: CreateCapabilityCatalogItemInput,
): Promise<CapabilityCatalogItem> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const now = new Date();
      const values = {
        id: input.id,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        kind: input.kind,
        source: input.source,
        name: input.name,
        description: input.description ?? null,
        category: input.category ?? "custom",
        tags: input.tags ?? [],
        homepageUrl: input.homepageUrl ?? null,
        endpointUrl: input.endpointUrl ?? null,
        installUrl: input.installUrl ?? null,
        authModel: input.authModel ?? null,
        providerDomain: input.providerDomain ?? null,
        surfaceType: null,
        transport: null,
        mcpUrl: input.mcpUrl ?? null,
        authKind: input.authKind ?? null,
        credentialFacts: [],
        tier: null,
        provenance: null,
        logoAssetPath: null,
        importBatchId: null,
        stale: false,
        staleAt: null,
        metadata: input.metadata ?? {},
        updatedAt: now,
      };
      const updateValues = {
        kind: values.kind,
        source: values.source,
        name: values.name,
        description: values.description,
        category: values.category,
        tags: values.tags,
        homepageUrl: values.homepageUrl,
        endpointUrl: values.endpointUrl,
        installUrl: values.installUrl,
        authModel: values.authModel,
        providerDomain: values.providerDomain,
        surfaceType: values.surfaceType,
        transport: values.transport,
        mcpUrl: values.mcpUrl,
        authKind: values.authKind,
        credentialFacts: values.credentialFacts,
        tier: values.tier,
        provenance: values.provenance,
        // A workspace item's logo comes from its server's advertised icon
        // (setWorkspaceCapabilityCatalogItemLogo); editing the item keeps it.
        importBatchId: values.importBatchId,
        stale: values.stale,
        staleAt: values.staleAt,
        // Where the connector was before is the server's own record: an edit
        // keeps it, and records the address it leaves.
        metadata: metadataKeepingPreviousEndpointUrls(values),
        updatedAt: values.updatedAt,
      };
      const insert = scopedDb.insert(schema.capabilityCatalogItems).values(values);
      const target = [schema.capabilityCatalogItems.workspaceId, schema.capabilityCatalogItems.id];
      const [row] = input.createOnly
        ? await insert.onConflictDoNothing({ target }).returning()
        : await insert.onConflictDoUpdate({ target, set: updateValues }).returning();
      if (!row && input.createOnly) {
        const [existing] = await scopedDb
          .select()
          .from(schema.capabilityCatalogItems)
          .where(
            and(
              eq(schema.capabilityCatalogItems.workspaceId, input.workspaceId),
              eq(schema.capabilityCatalogItems.id, input.id),
            ),
          )
          .limit(1);
        if (existing) return mapCapabilityCatalogItem(existing);
      }
      if (!row) {
        throw new Error("Failed to upsert capability catalog item");
      }
      return mapCapabilityCatalogItem(row);
    },
  );
}

/**
 * Sets the logo of a workspace-owned catalog item (a custom MCP server) to a
 * stored `catalog-assets/...` key. Shared registry rows are never changed from a
 * workspace connection. Returns whether a row changed.
 */
export async function setWorkspaceCapabilityCatalogItemLogo(
  db: Database,
  input: { accountId: string; workspaceId: string; id: string; logoAssetPath: string },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .update(schema.capabilityCatalogItems)
        .set({ logoAssetPath: input.logoAssetPath, updatedAt: new Date() })
        .where(
          and(
            eq(schema.capabilityCatalogItems.workspaceId, input.workspaceId),
            eq(schema.capabilityCatalogItems.id, input.id),
            ne(schema.capabilityCatalogItems.source, registryCapabilitySource),
            or(
              isNull(schema.capabilityCatalogItems.logoAssetPath),
              ne(schema.capabilityCatalogItems.logoAssetPath, input.logoAssetPath),
            ),
          ),
        )
        .returning({ id: schema.capabilityCatalogItems.id });
      return rows.length > 0;
    },
  );
}

export async function listCapabilityCatalogItems(
  db: Database,
  workspaceId: string,
): Promise<CapabilityCatalogItem[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.capabilityCatalogItems)
      .where(
        or(
          eq(schema.capabilityCatalogItems.workspaceId, workspaceId),
          and(
            isNull(schema.capabilityCatalogItems.workspaceId),
            or(
              ne(schema.capabilityCatalogItems.source, registryCapabilitySource),
              eq(schema.capabilityCatalogItems.stale, false),
            ),
          ),
        ),
      )
      .orderBy(asc(schema.capabilityCatalogItems.kind), asc(schema.capabilityCatalogItems.name));
    const installations = await scopedDb
      .select()
      .from(schema.capabilityInstallations)
      .where(eq(schema.capabilityInstallations.workspaceId, workspaceId));
    const installationByCapabilityId = new Map(
      installations.map((installation) => [installation.capabilityId, installation]),
    );
    return rows.flatMap((row) => {
      const exposure = catalogExposureState(row, installationByCapabilityId.get(row.id) ?? null);
      return exposure === "blocked" ? [] : [mapCapabilityCatalogItem(row, exposure)];
    });
  });
}

/**
 * Declarative OAuth profile carried by a global (registry-imported) catalog
 * row for an exact MCP URL, or null when no row declares one. Only global
 * rows are consulted: a workspace-created row must not steer another
 * workspace's OAuth flow, and the OAuth client applies the profile as a
 * narrowing constraint over its defaults.
 *
 * A stale row's profile still applies deliberately: staleness hides the row
 * from the browse surface, but dropping its declared fences on staleness
 * would loosen an ownership or origin constraint. Non-stale rows win when a
 * duplicate `mcp_url` exists under two provider domains; the remaining id
 * tie-break is only for determinism. The value is returned raw (whatever the
 * row carries) so the caller's validation decides how a malformed profile
 * fails; absence of the key is the only null.
 */
export async function getGlobalCatalogOAuthProfile(
  db: Database,
  workspaceId: string,
  mcpUrl: string,
): Promise<unknown | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        metadata: schema.capabilityCatalogItems.metadata,
        stale: schema.capabilityCatalogItems.stale,
      })
      .from(schema.capabilityCatalogItems)
      .where(
        and(
          isNull(schema.capabilityCatalogItems.workspaceId),
          eq(schema.capabilityCatalogItems.mcpUrl, mcpUrl),
        ),
      )
      .orderBy(asc(schema.capabilityCatalogItems.stale), asc(schema.capabilityCatalogItems.id));
    const row = rows.find((candidate) => candidate.metadata.oauthProfile !== undefined);
    return row === undefined ? null : (row.metadata.oauthProfile ?? null);
  });
}

export async function getCapabilityCatalogItem(
  db: Database,
  workspaceId: string,
  capabilityId: string,
): Promise<CapabilityCatalogItem | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.capabilityCatalogItems)
      .where(
        and(
          eq(schema.capabilityCatalogItems.id, capabilityId),
          or(
            eq(schema.capabilityCatalogItems.workspaceId, workspaceId),
            isNull(schema.capabilityCatalogItems.workspaceId),
          ),
        ),
      )
      .orderBy(asc(sql`(${schema.capabilityCatalogItems.workspaceId} is null)`))
      .limit(1);
    if (!row) {
      return null;
    }
    const [installation] = await scopedDb
      .select()
      .from(schema.capabilityInstallations)
      .where(
        and(
          eq(schema.capabilityInstallations.workspaceId, workspaceId),
          eq(schema.capabilityInstallations.capabilityId, capabilityId),
        ),
      )
      .limit(1);
    const exposure = catalogExposureState(row, installation ?? null);
    return exposure === "blocked" ? null : mapCapabilityCatalogItem(row, exposure);
  });
}

export function mcpServerIdForCapability(
  capabilityId: string,
  metadata: Record<string, unknown> = {},
): string {
  const explicit = typeof metadata.mcpServerId === "string" ? metadata.mcpServerId.trim() : "";
  if (/^[A-Za-z0-9_-]+$/.test(explicit)) {
    return explicit;
  }
  const body =
    capabilityId
      .replace(/^[^:]+:/, "")
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 44) || "mcp";
  return `cap-${body}-${shortHash(capabilityId)}`;
}

function mapImportBatch(row: typeof schema.importBatches.$inferSelect): ImportBatch {
  return {
    id: row.id,
    source: row.source,
    snapshotDate: row.snapshotDate.toISOString(),
    snapshotRef: row.snapshotRef,
    attributionNote: row.attributionNote,
    importedCount: row.importedCount,
    skippedCount: row.skippedCount,
    quarantinedCount: row.quarantinedCount,
    logoFailureCount: row.logoFailureCount,
    staleCount: row.staleCount,
    details: row.details,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

type CatalogExposureState = "trusted" | "legacy_active" | "blocked";

export function catalogExposureState(
  item: typeof schema.capabilityCatalogItems.$inferSelect,
  installation: typeof schema.capabilityInstallations.$inferSelect | null,
): CatalogExposureState {
  if (
    capabilityCatalogItemIsTrustedForExposure({
      source: item.source as CapabilitySource,
      stale: item.stale,
      authKind: item.authKind as CapabilityCatalogItem["authKind"],
      metadata: item.metadata,
    })
  ) {
    return "trusted";
  }
  // Rolling compatibility for installations enabled before registry probe
  // provenance existed. This is deliberately narrower than the normal trust
  // gate: only an already-active, non-stale, known-auth row with enable-time
  // connectivity evidence can continue. A present-but-non-real probe is an
  // explicit negative verdict and can never be grandfathered.
  if (
    item.source !== registryCapabilitySource ||
    item.stale ||
    Object.prototype.hasOwnProperty.call(item.metadata, "mcpProbe") ||
    !item.authKind ||
    item.authKind === "unknown" ||
    installation?.status !== "active" ||
    !mcpConnectivityOk(installation.metadata)
  ) {
    return "blocked";
  }
  const hasCredentialBinding =
    !!encryptedHeadersConfig(installation.config.headersEncrypted) ||
    !!connectionRefConfig(installation.config.connectionRef);
  if (item.authModel && !hasCredentialBinding) {
    return "blocked";
  }
  return "legacy_active";
}

/**
 * A workspace's Microsoft Dynamics entry keeps its MCP address only in
 * `endpoint_url`: `mcp_url` takes part in the registry's cross-workspace
 * uniqueness, which two workspaces using one environment would break.
 */
function workspaceDynamicsMcpUrl(row: typeof schema.capabilityCatalogItems.$inferSelect) {
  return row.workspaceId &&
    row.kind === "mcp" &&
    row.endpointUrl &&
    microsoftDynamicsProductForMcpUrl(row.endpointUrl)
    ? row.endpointUrl
    : null;
}

export function mapCapabilityCatalogItem(
  row: typeof schema.capabilityCatalogItems.$inferSelect,
  exposure: "trusted" | "legacy_active" | "unverified" = capabilityCatalogItemIsTrustedForExposure({
    source: row.source as CapabilitySource,
    stale: row.stale,
    authKind: row.authKind as CapabilityCatalogItem["authKind"],
    metadata: row.metadata,
  })
    ? "trusted"
    : "unverified",
): CapabilityCatalogItem {
  const catalogTrust =
    exposure === "legacy_active"
      ? {
          state: "legacy_active" as const,
          reason: "active_installation_compatibility" as const,
        }
      : exposure === "trusted"
        ? {
            state: "trusted" as const,
            reason:
              row.source === registryCapabilitySource
                ? ("verified_probe" as const)
                : ("trusted_source" as const),
          }
        : {
            state: "unverified" as const,
            reason: "missing_verification" as const,
          };
  const runtime =
    row.kind === "mcp" && row.endpointUrl
      ? {
          available: true,
          mcpServerId: mcpServerIdForCapability(row.id, row.metadata),
          transport: row.transport ?? "streamable-http",
          notes: row.authModel
            ? "Requires credential headers supplied in the enable request."
            : null,
          catalogTrust,
        }
      : {
          available: false,
          notes:
            row.kind === "mcp"
              ? "Remote streamable HTTP endpoint is required for runtime use."
              : null,
          catalogTrust,
        };
  return {
    id: row.id,
    ...(row.accountId ? { accountId: row.accountId } : {}),
    ...(row.workspaceId ? { workspaceId: row.workspaceId } : {}),
    kind: row.kind as CapabilityKind,
    source: row.source as CapabilitySource,
    name: row.name,
    description: row.description,
    category: row.category,
    tags: row.tags,
    homepageUrl: row.homepageUrl,
    endpointUrl: row.endpointUrl,
    installUrl: row.installUrl,
    authModel: row.authModel,
    providerDomain: row.providerDomain,
    surfaceType: row.surfaceType,
    transport: row.transport,
    mcpUrl: row.mcpUrl ?? workspaceDynamicsMcpUrl(row),
    authKind: row.authKind as CapabilityCatalogItem["authKind"],
    credentialFacts: row.credentialFacts,
    tier: row.tier as CapabilityCatalogItem["tier"],
    provenance: row.provenance,
    logoAssetPath: row.logoAssetPath,
    importBatchId: row.importBatchId,
    stale: row.stale,
    staleAt: row.staleAt?.toISOString() ?? null,
    tools: [],
    runtime,
    // Lifecycle is projected with installation/connection truth by
    // @opengeni/core. A storage row on its own is only available for setup.
    lifecycle: {
      status: "available",
      readiness: runtime.available ? "setup_required" : "unavailable",
      detail: runtime.notes,
      managedBy: "workspace",
    },
    actions: [],
    enabled: false,
    enabledReason: null,
    // Overwritten by applyCapabilityEnablement in @opengeni/core, which knows
    // the installation; a freshly-read catalog row carries no connection.
    connectionRef: null,
    metadata: row.metadata,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
