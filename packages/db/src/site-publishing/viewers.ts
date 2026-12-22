import type { Permission } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { type Database, rawRows, setSubjectRlsContext, withRlsContext } from "../database";
import { rawMembershipOutsidePersonalWorkspace } from "../personal-workspace-membership";
import { managedPersonalWorkspacePermissions } from "../personal-workspace-permissions";
import {
  rlsSubjectIdOrEmpty,
  subjectHasLiveWorkspaceAuthorityInScope,
} from "../workspace-authority";
import { normalizeWorkspaceMembershipPermissions } from "../workspace-membership-permissions";
import type { SiteViewerKindValue } from "./errors";
import { type SitePublishingScope, UUID, date, jsonValue } from "./rows";

// --- viewer sign-in ------------------------------------------------------------

export type SiteViewerIdentity = {
  subjectId: string;
  kind: SiteViewerKindValue;
  email: string | null;
  displayName: string | null;
};

export async function createSiteAuthCode(
  db: Database,
  scope: SitePublishingScope,
  input: SiteViewerIdentity & {
    siteId: string;
    codeHash: string;
    hostname: string;
    codeChallenge: string;
    redirectUri: string;
    ttlSeconds: number;
  },
): Promise<void> {
  await withRlsContext(db, scope, async (tx) => {
    // Codes live seconds; old ones of this Site go as new ones arrive.
    await tx.execute(
      sql`delete from site_auth_codes where workspace_id = ${scope.workspaceId}
        and site_id = ${input.siteId} and expires_at < now() - interval '10 minutes'`,
    );
    await tx.execute(
      sql`insert into site_auth_codes (account_id, workspace_id, site_id, code_hash, hostname,
          code_challenge, redirect_uri, subject_id, viewer_kind, email, display_name, expires_at)
        values (${scope.accountId}, ${scope.workspaceId}, ${input.siteId}, ${input.codeHash},
          ${input.hostname}, ${input.codeChallenge}, ${input.redirectUri}, ${input.subjectId},
          ${input.kind}, ${input.email}, ${input.displayName},
          now() + make_interval(secs => ${input.ttlSeconds}))`,
    );
  });
}

/**
 * Consume a sign-in code exactly once. Returns the code's binding when it was
 * unused, unexpired and minted for this Site and host; null otherwise. A code
 * presented once is spent whatever the caller does next.
 */
export async function consumeSiteAuthCode(
  db: Database,
  scope: SitePublishingScope,
  input: { siteId: string; codeHash: string; hostname: string },
): Promise<(SiteViewerIdentity & { codeChallenge: string; redirectUri: string }) | null> {
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<{
      subject_id: string;
      viewer_kind: SiteViewerKindValue;
      email: string | null;
      display_name: string | null;
      code_challenge: string;
      redirect_uri: string;
      hostname: string;
      site_id: string;
      fresh: boolean;
    }>(
      tx,
      sql`update site_auth_codes set consumed_at = now()
        where workspace_id = ${scope.workspaceId} and code_hash = ${input.codeHash}
          and consumed_at is null
        returning subject_id, viewer_kind, email, display_name, code_challenge, redirect_uri,
          hostname, site_id, (expires_at > now()) as fresh`,
    );
    if (!row || !row.fresh || row.site_id !== input.siteId || row.hostname !== input.hostname)
      return null;
    return {
      subjectId: row.subject_id,
      kind: row.viewer_kind,
      email: row.email,
      displayName: row.display_name,
      codeChallenge: row.code_challenge,
      redirectUri: row.redirect_uri,
    };
  });
}

export type SiteViewerSessionRecord = SiteViewerIdentity & {
  id: string;
  siteId: string;
  expiresAt: Date;
  /** The role the owner previews the Site as ("View as visitor"); null when not previewing. */
  viewAs?: SiteViewAsValue | null;
};

export type SiteViewAsValue = "invited" | "public";

export async function createSiteViewerSession(
  db: Database,
  scope: SitePublishingScope,
  input: SiteViewerIdentity & { siteId: string; tokenHash: string; absoluteSeconds: number },
): Promise<SiteViewerSessionRecord> {
  return await withRlsContext(db, scope, async (tx) => {
    // Bounded cleanup on the write path: this Site's expired or long-revoked sessions.
    await tx.execute(
      sql`delete from site_viewer_sessions where ctid = any(array(
          select ctid from site_viewer_sessions
          where workspace_id = ${scope.workspaceId} and site_id = ${input.siteId}
            and (expires_at < now() or revoked_at < now() - interval '1 day')
          limit 100))`,
    );
    const [row] = await rawRows<{ id: string; expires_at: unknown }>(
      tx,
      sql`insert into site_viewer_sessions (account_id, workspace_id, site_id, token_hash, subject_id,
          viewer_kind, email, display_name, expires_at)
        values (${scope.accountId}, ${scope.workspaceId}, ${input.siteId}, ${input.tokenHash},
          ${input.subjectId}, ${input.kind}, ${input.email}, ${input.displayName},
          now() + make_interval(secs => ${input.absoluteSeconds}))
        returning id, expires_at`,
    );
    return {
      id: row!.id,
      siteId: input.siteId,
      subjectId: input.subjectId,
      kind: input.kind,
      email: input.email,
      displayName: input.displayName,
      expiresAt: date(row!.expires_at),
    };
  });
}

/**
 * A live site-session of this Site by token hash: not revoked, before its
 * absolute expiry and used within the idle window. Marks it used at most once
 * a minute, so steady traffic costs no writes.
 */
export async function findSiteViewerSession(
  db: Database,
  scope: SitePublishingScope,
  input: { siteId: string; tokenHash: string; idleSeconds: number },
): Promise<SiteViewerSessionRecord | null> {
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<{
      id: string;
      site_id: string;
      subject_id: string;
      viewer_kind: SiteViewerKindValue;
      email: string | null;
      display_name: string | null;
      expires_at: unknown;
      view_as: SiteViewAsValue | null;
      stale: boolean;
    }>(
      tx,
      sql`select id, site_id, subject_id, viewer_kind, email, display_name, expires_at, view_as,
          last_used_at < now() - interval '1 minute' as stale
        from site_viewer_sessions
        where workspace_id = ${scope.workspaceId} and token_hash = ${input.tokenHash}
          and site_id = ${input.siteId} and revoked_at is null and expires_at > now()
          and last_used_at > now() - make_interval(secs => ${input.idleSeconds})`,
    );
    if (!row) return null;
    if (row.stale)
      await tx.execute(
        sql`update site_viewer_sessions set last_used_at = now()
          where workspace_id = ${scope.workspaceId} and id = ${row.id}`,
      );
    return {
      id: row.id,
      siteId: row.site_id,
      subjectId: row.subject_id,
      kind: row.viewer_kind,
      email: row.email,
      displayName: row.display_name,
      expiresAt: date(row.expires_at),
      viewAs: row.view_as ?? null,
    };
  });
}

/**
 * Start (`invited`, `public`) or end (null) previewing a Site as another
 * role on one live viewer session. The API applies it only while the
 * session's person is a workspace member, and only to see less.
 */
export async function setSiteViewerSessionViewAs(
  db: Database,
  scope: SitePublishingScope,
  input: { siteId: string; sessionId: string; viewAs: SiteViewAsValue | null },
): Promise<boolean> {
  if (!UUID.test(input.siteId) || !UUID.test(input.sessionId)) return false;
  return await withRlsContext(db, scope, async (tx) => {
    const rows = await rawRows<{ id: string }>(
      tx,
      sql`update site_viewer_sessions set view_as = ${input.viewAs}
        where workspace_id = ${scope.workspaceId} and site_id = ${input.siteId}
          and id = ${input.sessionId} and revoked_at is null
        returning id`,
    );
    return rows.length > 0;
  });
}

export async function revokeSiteViewerSession(
  db: Database,
  scope: SitePublishingScope,
  input: { siteId: string; tokenHash: string },
): Promise<boolean> {
  return await withRlsContext(db, scope, async (tx) => {
    const rows = await rawRows<{ id: string }>(
      tx,
      sql`update site_viewer_sessions set revoked_at = now()
        where workspace_id = ${scope.workspaceId} and site_id = ${input.siteId}
          and token_hash = ${input.tokenHash} and revoked_at is null
        returning id`,
    );
    return rows.length > 0;
  });
}

/** Revoke every live site-session of a Site (takedown, unpublish, narrower access). */
export async function revokeSiteViewerSessions(
  db: Database,
  scope: SitePublishingScope,
  siteId: string,
): Promise<number> {
  if (!UUID.test(siteId)) return 0;
  return await withRlsContext(db, scope, async (tx) => {
    const rows = await rawRows<{ id: string }>(
      tx,
      sql`update site_viewer_sessions set revoked_at = now()
        where workspace_id = ${scope.workspaceId} and site_id = ${siteId}
          and revoked_at is null and expires_at > now()
        returning id`,
    );
    return rows.length;
  });
}

/** Whether the subject holds live authority in this workspace (re-checked on every runtime call). */
export async function isSiteWorkspaceMember(
  db: Database,
  scope: SitePublishingScope,
  subjectId: string,
): Promise<boolean> {
  return (await getSiteWorkspaceMemberPermissions(db, scope, subjectId)) !== null;
}

/**
 * The subject's workspace permissions (normalized), or null when they hold no
 * live workspace authority. A Site conversation of a member gets only the
 * Site's tools that member may use themselves.
 *
 * For a managed person (`user:`) live authority is the canonical rule
 * (`subjectHasLiveWorkspaceAuthorityInScope`): a membership row whose
 * organization membership is active, or the person's own personal workspace,
 * which has no membership row and carries the managed personal workspace
 * permissions. The subject was verified by Site sign-in (a managed cookie at
 * /v1/site-auth/authorize) and is named here from the Site viewer session,
 * never taken from the page. Other subjects (configured external actors)
 * keep the plain membership answer.
 *
 * Precondition: callers pass only a subject the API has already proven (a
 * Site viewer session or site-auth code); this answers for that subject, it
 * does not authenticate it. The probed subject and the organization
 * tenancy lifecycle that `list_self_organization_memberships` sets are both
 * restored before returning, so a caller's transaction never keeps them.
 */
export async function getSiteWorkspaceMemberPermissions(
  db: Database,
  scope: SitePublishingScope,
  subjectId: string,
): Promise<Permission[] | null> {
  return await withRlsContext(db, scope, async (tx) => {
    const membership = async () => {
      const [row] = await rawRows<{ permissions: unknown }>(
        tx,
        sql`select permissions from workspace_memberships
          where workspace_id = ${scope.workspaceId} and subject_id = ${subjectId}
            and ${rawMembershipOutsidePersonalWorkspace("workspace_memberships")} limit 1`,
      );
      return row
        ? normalizeWorkspaceMembershipPermissions(jsonValue<unknown>(row.permissions))
        : null;
    };
    if (!subjectId.startsWith("user:")) return await membership();
    const priorSubjectId = await rlsSubjectIdOrEmpty(tx);
    const [priorLifecycle] = await rawRows<{ value: string | null }>(
      tx,
      sql`select current_setting('opengeni.organization_tenancy_lifecycle', true) as value`,
    );
    let completed = false;
    try {
      await setSubjectRlsContext(tx, subjectId);
      const live = await subjectHasLiveWorkspaceAuthorityInScope(tx, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        subjectId,
      });
      const permissions = live ? await membership() : null;
      completed = true;
      if (!live) return null;
      return permissions ?? [...managedPersonalWorkspacePermissions];
    } finally {
      // Never leave the probed subject, or the lifecycle that opens every
      // organization's memberships, applied to the caller's transaction.
      const restore = tx.execute(
        sql`select set_config('opengeni.subject_id', ${priorSubjectId}, true),
          set_config('opengeni.organization_tenancy_lifecycle', ${priorLifecycle?.value ?? ""}, true)`,
      );
      if (completed) await restore;
      else await restore.catch(() => undefined);
    }
  });
}
