import { sql } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "../database";
import { type SitePublicationStatusValue, SitePublishingError } from "./errors";
import { READ_ONLY, type SitePublishingScope, UUID, date, jsonValue, nullableDate } from "./rows";

export async function recordSitePublicationScan(
  db: Database,
  scope: SitePublishingScope,
  siteId: string,
  input: {
    versionId: string;
    status: "none" | "clean" | "flagged" | "error";
    findings: unknown[];
  },
): Promise<void> {
  await withRlsContext(db, scope, async (tx) => {
    await tx.execute(
      sql`update site_publications set scan_status = ${input.status},
          scan_findings = ${JSON.stringify(input.findings.slice(0, 100))}::jsonb,
          scanned_version_id = ${input.versionId}, scanned_at = now()
        where workspace_id = ${scope.workspaceId} and site_id = ${siteId}`,
    );
  });
}

export type SiteModerationQueueItem = {
  kind: "report" | "flagged_scan";
  accountId: string;
  workspaceId: string;
  siteId: string;
  label: string | null;
  status: SitePublicationStatusValue | null;
  /** Report category, or the scanner's finding count for a flagged scan. */
  detail: string;
  message: string | null;
  contactEmail: string | null;
  reportId: string | null;
  at: Date;
};

/** The database role operator tooling needs for cross-workspace reads. */
export const SITE_OPERATOR_ROLE_REQUIREMENT =
  "the database role that owns the Opengeni schema (the migrations credential, OPENGENI_MIGRATIONS_DATABASE_URL), or a superuser or BYPASSRLS role";

/**
 * Refuse cross-workspace operator reads unless this connection is the schema
 * owner (whose owner-only read policies show every row, migration 0782) or a
 * role that bypasses RLS. The application role is neither, so it gets an
 * error instead of a silently empty list.
 */
async function requireOperatorRole(tx: Database, what: string): Promise<void> {
  const [role] = await rawRows<{ allowed: boolean }>(
    tx,
    sql`select (r.rolsuper or r.rolbypassrls or current_user = pg_catalog.pg_get_userbyid(c.relowner))
        as allowed
      from pg_catalog.pg_roles r, pg_catalog.pg_class c
      where r.rolname = current_user and c.oid = 'site_publications'::regclass`,
  );
  if (!role?.allowed)
    throw new SitePublishingError("forbidden", `${what} needs ${SITE_OPERATOR_ROLE_REQUIREMENT}`);
}

/**
 * The platform's moderation queue across every workspace: open abuse reports
 * and publications whose last content scan was flagged, newest first. For
 * operator tooling only, in a read-only transaction: the schema owner reads
 * through owner-only policies (no BYPASSRLS needed); the application role is
 * refused.
 */
export async function listSiteModerationQueue(
  db: Database,
  input: { limit: number },
): Promise<SiteModerationQueueItem[]> {
  const limit = Math.max(1, Math.min(input.limit, 500));
  return await db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    await tx.execute(sql`set local statement_timeout = '10s'`);
    await requireOperatorRole(tx, "The moderation queue");
    const reports = await rawRows<{
      account_id: string;
      workspace_id: string;
      site_id: string;
      label: string | null;
      status: SitePublicationStatusValue | null;
      category: string;
      message: string;
      contact_email: string | null;
      id: string;
      created_at: unknown;
    }>(
      tx,
      sql`select r.account_id, r.workspace_id, r.site_id, p.label, p.status, r.category, r.message,
          r.contact_email, r.id, r.created_at
        from site_abuse_reports r
        left join site_publications p on p.workspace_id = r.workspace_id and p.site_id = r.site_id
        where r.status = 'open' order by r.created_at desc limit ${limit}`,
    );
    const flagged = await rawRows<{
      account_id: string;
      workspace_id: string;
      site_id: string;
      label: string;
      status: SitePublicationStatusValue;
      findings: unknown;
      scanned_at: unknown;
    }>(
      tx,
      sql`select account_id, workspace_id, site_id, label, status, scan_findings as findings,
          scanned_at
        from site_publications where scan_status = 'flagged'
        order by scanned_at desc limit ${limit}`,
    );
    const items: SiteModerationQueueItem[] = [
      ...reports.map((row) => ({
        kind: "report" as const,
        accountId: row.account_id,
        workspaceId: row.workspace_id,
        siteId: row.site_id,
        label: row.label,
        status: row.status,
        detail: row.category,
        message: row.message,
        contactEmail: row.contact_email,
        reportId: row.id,
        at: date(row.created_at),
      })),
      ...flagged.map((row) => {
        const findings = row.findings === null ? [] : jsonValue<unknown[]>(row.findings);
        return {
          kind: "flagged_scan" as const,
          accountId: row.account_id,
          workspaceId: row.workspace_id,
          siteId: row.site_id,
          label: row.label,
          status: row.status,
          detail: `${Array.isArray(findings) ? findings.length : 0} finding(s)`,
          message: null,
          contactEmail: null,
          reportId: null,
          at: nullableDate(row.scanned_at) ?? new Date(0),
        };
      }),
    ];
    return items.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, limit);
  }, READ_ONLY);
}

/**
 * Find a publication by Site id across every workspace (operator tooling,
 * same global-read rules as the moderation queue).
 */
export async function findSitePublicationGlobally(
  db: Database,
  siteId: string,
): Promise<{ accountId: string; workspaceId: string; label: string } | null> {
  if (!UUID.test(siteId)) return null;
  return await db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    await requireOperatorRole(tx, "Finding an app by id");
    const [row] = await rawRows<{ account_id: string; workspace_id: string; label: string }>(
      tx,
      sql`select account_id, workspace_id, label from site_publications where site_id = ${siteId}`,
    );
    return row
      ? { accountId: row.account_id, workspaceId: row.workspace_id, label: row.label }
      : null;
  }, READ_ONLY);
}

// --- abuse reports ----------------------------------------------------------------

export type SiteAbuseReportRecord = {
  id: string;
  siteId: string;
  hostname: string;
  category: string;
  message: string;
  contactEmail: string | null;
  status: "open" | "dismissed" | "actioned";
  createdAt: Date;
};

type ReportRow = {
  id: string;
  site_id: string;
  hostname: string;
  category: string;
  message: string;
  contact_email: string | null;
  status: SiteAbuseReportRecord["status"];
  created_at: unknown;
};

function toReport(row: ReportRow): SiteAbuseReportRecord {
  return {
    id: row.id,
    siteId: row.site_id,
    hostname: row.hostname,
    category: row.category,
    message: row.message,
    contactEmail: row.contact_email,
    status: row.status,
    createdAt: date(row.created_at),
  };
}

/** Resolved (dismissed or actioned) reports are kept this long after they were made. */
export const SITE_ABUSE_REPORT_RETENTION_DAYS = 180;

/**
 * Record an abuse report. The write also deletes up to 20 of the Site's
 * resolved reports older than the retention period (a bounded cleanup on the
 * write path); open reports stay until someone resolves them.
 */
export async function createSiteAbuseReport(
  db: Database,
  scope: SitePublishingScope,
  input: {
    siteId: string;
    hostname: string;
    category: string;
    message: string;
    contactEmail: string | null;
    reporterPrincipal: string;
  },
): Promise<SiteAbuseReportRecord> {
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<ReportRow>(
      tx,
      sql`insert into site_abuse_reports (account_id, workspace_id, site_id, hostname, category,
          message, contact_email, reporter_principal)
        values (${scope.accountId}, ${scope.workspaceId}, ${input.siteId}, ${input.hostname},
          ${input.category}, ${input.message.slice(0, 4000)}, ${input.contactEmail},
          ${input.reporterPrincipal.slice(0, 300)})
        returning id, site_id, hostname, category, message, contact_email, status, created_at`,
    );
    await tx.execute(
      sql`delete from site_abuse_reports where ctid = any(array(
          select ctid from site_abuse_reports
          where workspace_id = ${scope.workspaceId} and site_id = ${input.siteId}
            and status in ('dismissed', 'actioned')
            and created_at < now() - make_interval(days => ${SITE_ABUSE_REPORT_RETENTION_DAYS})
          limit 20))`,
    );
    return toReport(row!);
  });
}

export async function listSiteAbuseReports(
  db: Database,
  scope: SitePublishingScope,
  input: { siteId: string; status?: SiteAbuseReportRecord["status"]; limit: number },
): Promise<SiteAbuseReportRecord[]> {
  return await withRlsContext(db, scope, async (tx) =>
    (
      await rawRows<ReportRow>(
        tx,
        sql`select id, site_id, hostname, category, message, contact_email, status, created_at
          from site_abuse_reports
          where workspace_id = ${scope.workspaceId} and site_id = ${input.siteId}
            ${input.status ? sql`and status = ${input.status}` : sql``}
          order by created_at desc limit ${Math.max(1, Math.min(input.limit, 200))}`,
      )
    ).map(toReport),
  );
}

export async function countOpenSiteAbuseReports(
  db: Database,
  scope: SitePublishingScope,
  siteId: string,
): Promise<number> {
  return await withRlsContext(db, scope, async (tx) => {
    // Bounded: the console shows "100+" past this.
    const [row] = await rawRows<{ count: string | number }>(
      tx,
      sql`select count(*) as count from (select 1 from site_abuse_reports
        where workspace_id = ${scope.workspaceId} and site_id = ${siteId} and status = 'open'
        limit 101) open_reports`,
    );
    return Number(row?.count ?? 0);
  });
}

export async function updateSiteAbuseReportStatus(
  db: Database,
  scope: SitePublishingScope,
  input: {
    siteId: string;
    reportId: string;
    status: SiteAbuseReportRecord["status"];
    actor: string;
  },
): Promise<SiteAbuseReportRecord | null> {
  if (!UUID.test(input.reportId)) return null;
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<ReportRow>(
      tx,
      sql`update site_abuse_reports set status = ${input.status}, resolved_by = ${input.actor},
          updated_at = now()
        where workspace_id = ${scope.workspaceId} and site_id = ${input.siteId} and id = ${input.reportId}
        returning id, site_id, hostname, category, message, contact_email, status, created_at`,
    );
    return row ? toReport(row) : null;
  });
}

/** Mark every open report of a Site actioned (after a takedown). */
export async function actionOpenSiteAbuseReports(
  db: Database,
  scope: SitePublishingScope,
  input: { siteId: string; actor: string },
): Promise<void> {
  await withRlsContext(db, scope, async (tx) => {
    await tx.execute(
      sql`update site_abuse_reports set status = 'actioned', resolved_by = ${input.actor},
          updated_at = now()
        where workspace_id = ${scope.workspaceId} and site_id = ${input.siteId} and status = 'open'`,
    );
  });
}
