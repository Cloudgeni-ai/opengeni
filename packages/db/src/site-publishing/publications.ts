import type { SiteAssetManifest } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "../database";
import {
  type SiteLimitProfileKindValue,
  type SitePublicationAccess,
  type SitePublicationStatusValue,
  SitePublishingError,
  type SiteSuspendedBy,
} from "./errors";
import {
  type SiteHostnameRecord,
  claimLabel,
  laneState,
  lockHostnameLabel,
  setHostnameLane,
} from "./hostnames";
import type { StoredSiteLimitProfile } from "./limit-profiles";
import {
  LABEL,
  type SiteHostnameHoldRecord,
  type SitePublishingScope,
  UUID,
  date,
  jsonValue,
  nullableDate,
  storedSiteLimitKind,
} from "./rows";

export type SitePublicationRecord = {
  siteId: string;
  accountId: string;
  workspaceId: string;
  label: string;
  access: SitePublicationAccess;
  status: SitePublicationStatusValue;
  noindex: boolean;
  agent: {
    enabled: boolean;
    model: string | null;
    instructions: string | null;
    tools: string[] | null;
    /** Anonymous guests' conversations get `tools` too (an admin's opt-in). */
    guestTools: boolean;
  };
  /** The Site's own profile; null inherits the workspace default. */
  limitProfile: StoredSiteLimitProfile | null;
  invitedEmails: string[];
  suspendedAt: Date | null;
  suspendedBy: SiteSuspendedBy | null;
  suspendedReason: string | null;
  suspendedBySubject: string | null;
  generation: number;
  edgeSyncedGeneration: number;
  scanStatus: "none" | "clean" | "flagged" | "error";
  scanFindings: unknown[] | null;
  scannedVersionId: string | null;
  scannedAt: Date | null;
  createdBy: string;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
};

/** The Site behind a publication, as published Sites need it. */
export type PublishedSiteRecord = {
  id: string;
  accountId: string;
  workspaceId: string;
  title: string;
  status: "active" | "archived";
  visibility: "workspace_shared" | "user_private";
  ownerSubjectId: string | null;
  createdBySubjectId: string;
  currentVersionId: string | null;
};

type PublicationRow = {
  site_id: string;
  account_id: string;
  workspace_id: string;
  label: string;
  access: SitePublicationAccess;
  status: SitePublicationStatusValue;
  noindex: boolean;
  agent_enabled: boolean;
  agent_model: string | null;
  agent_instructions: string | null;
  agent_tools: unknown;
  agent_guest_tools: boolean;
  limit_profile_kind: SiteLimitProfileKindValue | null;
  limit_overrides: unknown;
  invited_emails: unknown;
  suspended_at: unknown;
  suspended_by: SiteSuspendedBy | null;
  suspended_reason: string | null;
  suspended_by_subject: string | null;
  generation: string | number;
  edge_synced_generation: string | number;
  scan_status: SitePublicationRecord["scanStatus"];
  scan_findings: unknown;
  scanned_version_id: string | null;
  scanned_at: unknown;
  created_by: string;
  updated_by: string;
  created_at: unknown;
  updated_at: unknown;
};

function toPublication(row: PublicationRow): SitePublicationRecord {
  const tools = row.agent_tools === null ? null : jsonValue<string[]>(row.agent_tools);
  return {
    siteId: row.site_id,
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    label: row.label,
    access: row.access,
    status: row.status,
    noindex: row.noindex,
    agent: {
      enabled: row.agent_enabled,
      model: row.agent_model,
      instructions: row.agent_instructions,
      tools,
      guestTools: row.agent_guest_tools,
    },
    limitProfile: row.limit_profile_kind
      ? {
          kind: row.limit_profile_kind,
          overrides:
            row.limit_overrides === null
              ? null
              : jsonValue<Record<string, unknown>>(row.limit_overrides),
        }
      : null,
    invitedEmails: jsonValue<string[]>(row.invited_emails) ?? [],
    suspendedAt: nullableDate(row.suspended_at),
    suspendedBy: row.suspended_by,
    suspendedReason: row.suspended_reason,
    suspendedBySubject: row.suspended_by_subject,
    generation: Number(row.generation),
    edgeSyncedGeneration: Number(row.edge_synced_generation),
    scanStatus: row.scan_status,
    scanFindings: row.scan_findings === null ? null : jsonValue<unknown[]>(row.scan_findings),
    scannedVersionId: row.scanned_version_id,
    scannedAt: nullableDate(row.scanned_at),
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: date(row.created_at),
    updatedAt: date(row.updated_at),
  };
}

const PUBLICATION_COLUMNS = sql`site_id, account_id, workspace_id, label, access, status, noindex,
  agent_enabled, agent_model, agent_instructions, agent_tools, agent_guest_tools, limit_profile_kind,
  limit_overrides,
  invited_emails, suspended_at, suspended_by, suspended_reason, suspended_by_subject, generation,
  edge_synced_generation, scan_status, scan_findings, scanned_version_id, scanned_at, created_by,
  updated_by, created_at, updated_at`;

async function publicationRow(
  tx: Database,
  scope: SitePublishingScope,
  siteId: string,
  lock = false,
): Promise<SitePublicationRecord | null> {
  const [row] = await rawRows<PublicationRow>(
    tx,
    sql`select ${PUBLICATION_COLUMNS} from site_publications
      where workspace_id = ${scope.workspaceId} and site_id = ${siteId}
      ${lock ? sql`for update` : sql``}`,
  );
  return row ? toPublication(row) : null;
}

export async function getSitePublication(
  db: Database,
  scope: SitePublishingScope,
  siteId: string,
): Promise<SitePublicationRecord | null> {
  if (!UUID.test(siteId)) return null;
  return await withRlsContext(db, scope, (tx) => publicationRow(tx, scope, siteId));
}

/** A Site with its publication, both in one transaction (null when there is none). */
export async function getPublishedSiteWithPublication(
  db: Database,
  scope: SitePublishingScope,
  siteId: string,
): Promise<{ publication: SitePublicationRecord; site: PublishedSiteRecord } | null> {
  if (!UUID.test(siteId)) return null;
  return await withRlsContext(db, scope, async (tx) => {
    const [publication, site] = await Promise.all([
      publicationRow(tx, scope, siteId),
      siteRow(tx, scope, siteId),
    ]);
    return publication && site ? { publication, site } : null;
  });
}

/** The Site itself (any audience); callers decide whether it may be published or served. */
export async function getPublishedSite(
  db: Database,
  scope: SitePublishingScope,
  siteId: string,
): Promise<PublishedSiteRecord | null> {
  if (!UUID.test(siteId)) return null;
  return await withRlsContext(db, scope, (tx) => siteRow(tx, scope, siteId));
}

async function siteRow(
  tx: Database,
  scope: SitePublishingScope,
  siteId: string,
): Promise<PublishedSiteRecord | null> {
  {
    const [row] = await rawRows<{
      id: string;
      account_id: string;
      workspace_id: string;
      title: string;
      status: "active" | "archived";
      visibility: "workspace_shared" | "user_private";
      owner_subject_id: string | null;
      created_by_subject_id: string;
      current_version_id: string | null;
    }>(
      tx,
      sql`select id, account_id, workspace_id, title, status, visibility, owner_subject_id,
          created_by_subject_id, current_version_id
        from workspace_artifacts where workspace_id = ${scope.workspaceId} and id = ${siteId}`,
    );
    return row
      ? {
          id: row.id,
          accountId: row.account_id,
          workspaceId: row.workspace_id,
          title: row.title,
          status: row.status,
          visibility: row.visibility,
          ownerSubjectId: row.owner_subject_id,
          createdBySubjectId: row.created_by_subject_id,
          currentVersionId: row.current_version_id,
        }
      : null;
  }
}

/** A version of this Site (never another Site's), with its stored content key. */
export async function getPublishedSiteVersion(
  db: Database,
  scope: SitePublishingScope,
  siteId: string,
  versionId: string,
): Promise<{
  id: string;
  contentKey: string;
  contentSha256: string | null;
  sizeBytes: number;
  requestedTools: Array<{ serverId: string; toolName: string }>;
  assetManifest: SiteAssetManifest | null;
} | null> {
  if (!UUID.test(siteId) || !UUID.test(versionId)) return null;
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<{
      id: string;
      content_key: string;
      content_sha256: string | null;
      size_bytes: string | number;
      requested_tools: unknown;
      asset_manifest: SiteAssetManifest | null;
    }>(
      tx,
      sql`select id, content_key, content_sha256, size_bytes, requested_tools, asset_manifest
        from workspace_artifact_versions
        where workspace_id = ${scope.workspaceId} and artifact_id = ${siteId} and id = ${versionId}`,
    );
    return row
      ? {
          id: row.id,
          contentKey: row.content_key,
          contentSha256: row.content_sha256,
          sizeBytes: Number(row.size_bytes),
          requestedTools: Array.isArray(row.requested_tools)
            ? (row.requested_tools as Array<{ serverId: string; toolName: string }>)
            : [],
          assetManifest: row.asset_manifest ?? null,
        }
      : null;
  });
}

/**
 * A version a published Site may still serve: its current version, or one
 * that a publish or rollback replaced within `graceSeconds` (pages already
 * open keep loading their assets). Any other version, even of this Site, is
 * not served.
 */
export async function getServableSiteVersion(
  db: Database,
  scope: SitePublishingScope,
  input: { siteId: string; versionId: string; currentVersionId: string; graceSeconds: number },
): Promise<{
  id: string;
  contentKey: string;
  contentSha256: string | null;
  sizeBytes: number;
  requestedTools: Array<{ serverId: string; toolName: string }>;
  assetManifest: SiteAssetManifest | null;
} | null> {
  if (!UUID.test(input.siteId) || !UUID.test(input.versionId)) return null;
  if (input.versionId !== input.currentVersionId) {
    const replaced = await withRlsContext(db, scope, async (tx) =>
      rawRows<{ one: number }>(
        tx,
        sql`select 1 as one from workspace_artifact_events
          where workspace_id = ${scope.workspaceId} and artifact_id = ${input.siteId}
            and from_version_id = ${input.versionId}
            and type in ('published', 'rolled_back')
            and created_at > now() - make_interval(secs => ${Math.max(0, input.graceSeconds)})
          limit 1`,
      ),
    );
    if (replaced.length === 0) return null;
  }
  return await getPublishedSiteVersion(db, scope, input.siteId, input.versionId);
}

export type SitePublicationChanges = {
  label?: string;
  access?: SitePublicationAccess;
  status?: "active" | "unpublished";
  noindex?: boolean;
  agent?: Partial<SitePublicationRecord["agent"]>;
  /** undefined keeps the current profile; null inherits the workspace default. */
  limitProfile?: StoredSiteLimitProfile | null;
  invitedEmails?: string[];
};

export type UpsertSitePublicationResult = {
  publication: SitePublicationRecord;
  created: boolean;
  previousLabel: string | null;
};

/**
 * Create or change a Site's publication in one transaction: claim a new label
 * (globally unique, honouring the release hold), release the previous one,
 * and advance the generation. A suspended publication keeps its status; only
 * restore reactivates it.
 */
export async function upsertSitePublication(
  db: Database,
  scope: SitePublishingScope,
  input: {
    siteId: string;
    /** Used when the publication is new and no label is given. */
    defaultLabel: string;
    changes: SitePublicationChanges;
    actor: string;
    holdDays: number;
    /** Defaults for a new publication. */
    defaults: { access: SitePublicationAccess; noindex: boolean };
  },
): Promise<UpsertSitePublicationResult> {
  if (!UUID.test(input.siteId)) throw new SitePublishingError("not_found", "App not found");
  return await withRlsContext(db, scope, async (tx) => {
    const existing = await publicationRow(tx, scope, input.siteId, true);
    const { changes } = input;
    if (existing?.status === "suspended" && changes.status !== undefined)
      throw new SitePublishingError(
        "forbidden",
        "This app was taken down; restore it before publishing it again",
      );
    // A taken-down Site keeps its hostname: moving it would put the same Site
    // back online under a new name.
    if (
      existing?.status === "suspended" &&
      changes.label !== undefined &&
      changes.label !== existing.label
    )
      throw new SitePublishingError(
        "forbidden",
        "This app was taken down; its hostname cannot change until it is restored",
      );
    const label = changes.label ?? existing?.label ?? input.defaultLabel;
    const previousLabel = existing && existing.label !== label ? existing.label : null;
    // Both hostnames, in one global order (no deadlocks between two moves).
    for (const name of [label, previousLabel].filter((n): n is string => n !== null).sort())
      if (LABEL.test(name)) await lockHostnameLabel(tx, name);
    // Release the previous label first: a Site holds one active label at a
    // time. A refused claim rolls the release back with everything else.
    if (previousLabel)
      await tx.execute(
        sql`update site_hostnames set released_at = now()
          where workspace_id = ${scope.workspaceId} and label = ${previousLabel}
            and site_id = ${input.siteId} and released_at is null`,
      );
    if (!existing || previousLabel)
      await claimLabel(tx, scope, input.siteId, label, input.holdDays);
    const agent = {
      ...(existing?.agent ?? defaultAgent()),
      ...stripUndefined(changes.agent ?? {}),
    };
    const limitProfile =
      changes.limitProfile === undefined ? (existing?.limitProfile ?? null) : changes.limitProfile;
    const invited = changes.invitedEmails ?? existing?.invitedEmails ?? [];
    const access = changes.access ?? existing?.access ?? input.defaults.access;
    const noindex = changes.noindex ?? existing?.noindex ?? input.defaults.noindex;
    const status =
      existing?.status === "suspended"
        ? "suspended"
        : (changes.status ?? existing?.status ?? "active");
    const toolsJson = agent.tools === null ? null : JSON.stringify(agent.tools);
    const overridesJson =
      limitProfile?.overrides === null || limitProfile?.overrides === undefined
        ? null
        : JSON.stringify(
            changes.limitProfile === undefined
              ? limitProfile.overrides
              : { ...limitProfile.overrides, __siteLimitsVersion: 2 },
          );
    const [row] = existing
      ? await rawRows<PublicationRow>(
          tx,
          sql`update site_publications set label = ${label}, access = ${access}, status = ${status},
              noindex = ${noindex}, agent_enabled = ${agent.enabled}, agent_model = ${agent.model},
              agent_instructions = ${agent.instructions}, agent_tools = ${toolsJson}::jsonb,
              agent_guest_tools = ${agent.guestTools},
              limit_profile_kind = ${storedSiteLimitKind(limitProfile?.kind ?? null)},
              limit_overrides = ${overridesJson}::jsonb,
              invited_emails = ${JSON.stringify(invited)}::jsonb,
              generation = nextval('site_host_generation_seq'), updated_by = ${input.actor},
              updated_at = now()
            where workspace_id = ${scope.workspaceId} and site_id = ${input.siteId}
            returning ${PUBLICATION_COLUMNS}`,
        )
      : await rawRows<PublicationRow>(
          tx,
          sql`insert into site_publications (site_id, account_id, workspace_id, label, access, status,
              noindex, agent_enabled, agent_model, agent_instructions, agent_tools, agent_guest_tools,
              limit_profile_kind, limit_overrides, invited_emails, created_by, updated_by)
            values (${input.siteId}, ${scope.accountId}, ${scope.workspaceId}, ${label}, ${access},
              ${status}, ${noindex}, ${agent.enabled}, ${agent.model}, ${agent.instructions},
              ${toolsJson}::jsonb, ${agent.guestTools}, ${storedSiteLimitKind(limitProfile?.kind ?? null)},
              ${overridesJson}::jsonb,
              ${JSON.stringify(invited)}::jsonb, ${input.actor}, ${input.actor})
            returning ${PUBLICATION_COLUMNS}`,
        );
    return { publication: toPublication(row!), created: !existing, previousLabel };
  });
}

function defaultAgent(): SitePublicationRecord["agent"] {
  return { enabled: true, model: null, instructions: null, tools: null, guestTools: false };
}

function stripUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as Partial<T>;
}

/**
 * Take a Site down at once. A platform takedown is never replaced by an
 * owner's or admin's, and also places a platform hold on the label: no
 * workspace may claim it while the hold lasts, even after the Site or its
 * workspace is deleted.
 */
export async function suspendSitePublication(
  db: Database,
  scope: SitePublishingScope,
  siteId: string,
  input: { by: SiteSuspendedBy; reason: string; subject: string },
): Promise<SitePublicationRecord> {
  if (!UUID.test(siteId)) throw new SitePublishingError("not_found", "App not published");
  return await withRlsContext(db, scope, async (tx) => {
    const existing = await publicationRow(tx, scope, siteId, true);
    if (!existing) throw new SitePublishingError("not_found", "App not published");
    if (
      existing.status === "suspended" &&
      (existing.suspendedBy === "platform" ||
        (existing.suspendedBy === "admin" && input.by === "owner")) &&
      input.by !== "platform"
    )
      return existing;
    const [row] = await rawRows<PublicationRow>(
      tx,
      sql`update site_publications set status = 'suspended', suspended_at = now(),
          suspended_by = ${input.by}, suspended_reason = ${input.reason.slice(0, 2000)},
          suspended_by_subject = ${input.subject},
          generation = nextval('site_host_generation_seq'),
          updated_by = ${input.subject}, updated_at = now()
        where workspace_id = ${scope.workspaceId} and site_id = ${siteId}
        returning ${PUBLICATION_COLUMNS}`,
    );
    if (input.by === "platform") {
      await lockHostnameLabel(tx, existing.label);
      await setHostnameLane(tx, existing.label);
      await tx.execute(
        sql`insert into site_hostname_holds (label, site_id, workspace_id, reason, held_by, kind)
          values (${existing.label}, ${siteId}, ${scope.workspaceId},
            ${input.reason.trim().slice(0, 2000) || "Taken down"}, ${input.subject.slice(0, 300)},
            'platform')
          on conflict (label) do update set site_id = excluded.site_id,
            workspace_id = excluded.workspace_id, reason = excluded.reason,
            held_by = excluded.held_by, kind = 'platform', expires_at = null,
            created_at = now()`,
      );
      await setHostnameLane(tx, "");
    }
    return toPublication(row!);
  });
}

/**
 * Restore a taken-down Site. Only the platform restores a platform takedown
 * (and lifts its hostname hold); an owner cannot lift an admin's takedown.
 */
export async function restoreSitePublication(
  db: Database,
  scope: SitePublishingScope,
  siteId: string,
  input: { by: SiteSuspendedBy; subject: string },
): Promise<SitePublicationRecord> {
  if (!UUID.test(siteId)) throw new SitePublishingError("not_found", "App not published");
  return await withRlsContext(db, scope, async (tx) => {
    const existing = await publicationRow(tx, scope, siteId, true);
    if (!existing) throw new SitePublishingError("not_found", "App not published");
    if (existing.status !== "suspended")
      throw new SitePublishingError("conflict", "This app is not taken down");
    if (existing.suspendedBy === "platform" && input.by !== "platform")
      throw new SitePublishingError(
        "forbidden",
        "This app was taken down by the platform; contact support to restore it",
      );
    if (existing.suspendedBy === "admin" && input.by === "owner")
      throw new SitePublishingError(
        "forbidden",
        "A workspace admin took this app down; only a workspace admin can restore it",
      );
    const [row] = await rawRows<PublicationRow>(
      tx,
      sql`update site_publications set status = 'active', suspended_at = null, suspended_by = null,
          suspended_reason = null, suspended_by_subject = null,
          generation = nextval('site_host_generation_seq'),
          updated_by = ${input.subject}, updated_at = now()
        where workspace_id = ${scope.workspaceId} and site_id = ${siteId}
        returning ${PUBLICATION_COLUMNS}`,
    );
    if (input.by === "platform") {
      await lockHostnameLabel(tx, existing.label);
      await setHostnameLane(tx, existing.label);
      await tx.execute(sql`delete from site_hostname_holds where label = ${existing.label}`);
      await setHostnameLane(tx, "");
    }
    return toPublication(row!);
  });
}

/** Advance the generation (a new version became current, or the Site changed). */
export async function bumpSitePublicationGeneration(
  db: Database,
  scope: SitePublishingScope,
  siteId: string,
): Promise<SitePublicationRecord | null> {
  if (!UUID.test(siteId)) return null;
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<PublicationRow>(
      tx,
      sql`update site_publications set generation = nextval('site_host_generation_seq'),
          updated_at = now()
        where workspace_id = ${scope.workspaceId} and site_id = ${siteId}
        returning ${PUBLICATION_COLUMNS}`,
    );
    return row ? toPublication(row) : null;
  });
}

/** Record that the edge holds `generation` (never moves backwards). */
export async function markSitePublicationEdgeSynced(
  db: Database,
  scope: SitePublishingScope,
  siteId: string,
  generation: number,
): Promise<void> {
  await withRlsContext(db, scope, async (tx) => {
    await tx.execute(
      sql`update site_publications
        set edge_synced_generation = greatest(edge_synced_generation, ${generation})
        where workspace_id = ${scope.workspaceId} and site_id = ${siteId}`,
    );
  });
}

/** What the edge should hold for one hostname, read under that hostname's lock. */
export type SiteHostnameEdgeState = {
  label: string;
  /** The hostname row (live or released), or null when no row exists. */
  hostname: SiteHostnameRecord | null;
  hold: SiteHostnameHoldRecord | null;
  /** The live Site that owns this label, with its publication. */
  live: { publication: SitePublicationRecord; site: PublishedSiteRecord } | null;
  /** A fresh generation for a tombstone when no Site is live on the label. */
  tombstoneGeneration: number | null;
};

/**
 * Read the edge state of one hostname under that hostname's advisory lock,
 * allocate a fresh tombstone generation when no Site is live on it, and
 * commit. The caller writes the edge after this returns, outside any
 * transaction: the lock orders the reads (and generations) against claims,
 * releases and takedowns, and the edge writer never replaces a newer
 * generation. The live Site is read in the workspace that owns the label,
 * wherever it moved.
 */
export async function readSiteHostnameEdgeState(
  db: Database,
  label: string,
): Promise<SiteHostnameEdgeState> {
  if (!LABEL.test(label)) throw new SitePublishingError("validation", "Invalid hostname label");
  return await db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    await lockHostnameLabel(tx, label);
    await setHostnameLane(tx, label);
    const { hostname, hold } = await laneState(tx, label);
    await setHostnameLane(tx, "");
    let live: SiteHostnameEdgeState["live"] = null;
    if (hostname && hostname.releasedAt === null) {
      const scope = { accountId: hostname.accountId, workspaceId: hostname.workspaceId };
      live = await withRlsContext(
        tx,
        scope,
        async (scoped) => {
          const publication = await publicationRow(scoped, scope, hostname.siteId);
          const site = await siteRow(scoped, scope, hostname.siteId);
          return publication && site && publication.label === label ? { publication, site } : null;
        },
        undefined,
        "none",
      );
    }
    let tombstoneGeneration: number | null = null;
    if (!live) {
      const [next] = await rawRows<{ generation: string | number }>(
        tx,
        sql`select nextval('site_host_generation_seq') as generation`,
      );
      tombstoneGeneration = Number(next!.generation);
    }
    return { label, hostname, hold, live, tombstoneGeneration };
  });
}
