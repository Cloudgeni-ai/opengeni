import {
  type AccessGrant,
  type DocumentAuthorityKind,
  type Permission,
  WORKSPACE_OWNER_PERMISSIONS,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import {
  type Database,
  rawRows,
  setSubjectRlsContext,
  withRlsContext,
  withWorkspaceSubjectRls,
} from "../database";
import { nestedPostgresSqlState } from "../persistence-errors";
import { managedPersonalWorkspacePermissions } from "../personal-workspace-permissions";
import { resolveSessionAppActionAuthority } from "../session-admin-access";
import { namedSubjectPersonalWorkspaceId } from "../slack-routing-personal-workspace";
import {
  rlsSubjectIdOrEmpty,
  subjectHasLiveWorkspaceAuthorityInScope,
  subjectWorkspaceAuthorityInScope,
} from "../workspace-authority";
import { getWorkspaceGrant } from "./people";

export type DocumentIndexAuthority = {
  authorityKind: DocumentAuthorityKind;
  authorityWorkspaceId: string | null;
  authoritySubjectId: string | null;
};

/**
 * Read the immutable authority tuple used by document indexing compatibility.
 * The database capability returns no document content and independently
 * verifies that this transaction already carries the exact account/workspace
 * RLS context. It is intentionally subject-free so a historical three-field
 * Temporal payload can recover a personal document's frozen subject without
 * weakening ordinary document visibility.
 */
export async function resolveDocumentIndexAuthority(
  db: Database,
  input: { accountId: string; workspaceId: string; documentId: string },
): Promise<DocumentIndexAuthority | null> {
  const rows = await rawRows<{
    authority_kind: string;
    authority_workspace_id: string | null;
    authority_subject_id: string | null;
  }>(
    db,
    sql`
      select authority_kind, authority_workspace_id, authority_subject_id
      from opengeni_private.resolve_document_index_authority(
        ${input.accountId},
        ${input.workspaceId},
        ${input.documentId}
      )
    `,
  );
  const row = rows[0];
  if (!row) return null;
  if (
    row.authority_kind !== "organization" &&
    row.authority_kind !== "workspace" &&
    row.authority_kind !== "personal"
  ) {
    throw new Error(`Stored document authority kind is invalid: ${row.authority_kind}`);
  }
  return {
    authorityKind: row.authority_kind,
    authorityWorkspaceId: row.authority_workspace_id,
    authoritySubjectId: row.authority_subject_id,
  };
}

/** A Workspace owner's permissions; shared with the API key creator rule. */
export const allWorkspacePermissions: Permission[] = [...WORKSPACE_OWNER_PERMISSIONS];

/**
 * Resolve the synthetic personal-workspace grant for a subject whose human
 * identity was authenticated out of band (for example, in HMAC-signed OAuth
 * state). This is intentionally narrower than ordinary access resolution:
 * the requested workspace must still be the subject's current personal
 * workspace pointer and its organization membership must remain active.
 */
export async function resolveNamedManagedPersonalWorkspaceGrant(
  db: Database,
  input: { accountId: string; workspaceId: string; subjectId: string },
): Promise<AccessGrant | null> {
  const personalWorkspaceId = await namedSubjectPersonalWorkspaceId(db, {
    accountId: input.accountId,
    subjectId: input.subjectId,
  });
  if (personalWorkspaceId !== input.workspaceId) return null;

  const live = await namedSubjectHasLiveWorkspaceAuthority(db, input);
  if (!live) return null;

  return {
    workspaceId: input.workspaceId,
    accountId: input.accountId,
    subjectId: input.subjectId,
    permissions: managedPersonalWorkspacePermissions,
    principalKind: "human_session",
  };
}

/**
 * Whether this turn's app actions can change the workspace's settings right
 * now: the turn may make changes (full access, or each change confirmed by the
 * person who sent it), its access includes workspace:admin, and the person it
 * acts as still holds the grant the settings routes accept (workspace:admin
 * here, or ownership of this Personal workspace). The route still decides.
 */
export async function turnCanChangeWorkspaceSettings(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
): Promise<boolean> {
  return (await turnWorkspaceSettingsAccess(db, input)) !== null;
}

/**
 * How this turn's app actions can change the workspace's settings: "confirm"
 * when each change waits for the person's yes in the chat, "full_access" when
 * changes run straight away, or null when they can't change them.
 */
export async function turnWorkspaceSettingsAccess(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
): Promise<"confirm" | "full_access" | null> {
  const authority = await resolveSessionAppActionAuthority(db, input);
  if (authority.kind === "unavailable" || authority.kind === "read_only") return null;
  if (authority.kind === "confirm" && !authority.permissions.includes("workspace:admin")) {
    return null;
  }
  const { subjectId } = authority;
  const allowed = await withWorkspaceSubjectRls(db, input.workspaceId, subjectId, async (tx) => {
    const membership = await getWorkspaceGrant(tx, subjectId, input.workspaceId);
    if (membership?.accountId === input.accountId) {
      return membership.permissions.includes("workspace:admin");
    }
    return (
      subjectId.startsWith("user:") &&
      (await resolveNamedManagedPersonalWorkspaceGrant(tx, { ...input, subjectId })) !== null
    );
  });
  return allowed ? authority.kind : null;
}

/**
 * ORACLE, NOT AN AUTHORIZATION. It sets `opengeni.subject_id` from its own
 * argument, so `list_self_organization_memberships`' `42501` guard is satisfied
 * for whatever subject the caller NAMES: it answers for ANY subject and cannot
 * establish who the caller is. Passing it a request-derived subject is a
 * vulnerability. Call it only about a subject you are already entitled to ask
 * about — one authenticated out of band, or the frozen owner of a delegation
 * you already hold. The `named` prefix is the warning: you are naming a subject,
 * not proving you are one.
 *
 * When the subject IS the caller, use {@link subjectHasLiveWorkspaceAuthorityInScope}
 * instead: it refuses to set the subject GUC at all, so the oracle shape is
 * unrepresentable there. Both exist on purpose — some callers legitimately ask
 * about a non-caller subject, which the in-scope variant cannot express.
 *
 * The authority rule itself lives in that in-scope variant; this is a scope
 * wrapper over it, so there is one implementation.
 *
 * The prior `opengeni.subject_id` is restored before returning, so probing a
 * named subject cannot leak it into the rest of a caller's transaction.
 */
export async function namedSubjectHasLiveWorkspaceAuthority(
  db: Database,
  input: { accountId: string; workspaceId: string; subjectId: string },
): Promise<boolean> {
  return await asNamedSubject(db, input, (scopedDb) =>
    subjectHasLiveWorkspaceAuthorityInScope(scopedDb, input),
  );
}

/**
 * Whether this person provably no longer has access to the workspace: their
 * organization has a record of them that gives none. Someone it has no record
 * of (known only from a host's signed token) has not provably left. The same
 * oracle as {@link namedSubjectHasLiveWorkspaceAuthority}, with its warning.
 */
export async function namedSubjectLeftWorkspace(
  db: Database,
  input: { accountId: string; workspaceId: string; subjectId: string },
): Promise<boolean> {
  try {
    return (
      (await asNamedSubject(db, input, (scopedDb) =>
        subjectWorkspaceAuthorityInScope(scopedDb, input),
      )) === "ended"
    );
  } catch (error) {
    // An `external_user:` subject exists only through a provisioned identity
    // and membership; the database refuses to list the memberships of one that
    // is no longer active.
    if (input.subjectId.startsWith("external_user:") && nestedPostgresSqlState(error) === "42501")
      return true;
    throw error;
  }
}

/** Runs `read` scoped to the named subject, in its own savepoint. */
async function asNamedSubject<T>(
  db: Database,
  input: { accountId: string; subjectId: string },
  read: (scopedDb: Database) => Promise<T>,
): Promise<T> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: null },
    async (scopedDb) => {
      // `withRlsContext` restores account_id/workspace_id when it unwinds a
      // nested scope, but NOT subject_id — so without this the probed subject
      // would leak out of the savepoint and silently re-scope the caller's
      // remaining statements to whoever was probed. Restore it explicitly.
      // Empty string is the canonical "unset": `current_subject_id()` is
      // `nullif(current_setting(...), '')` (0239 precedent), so restoring "" on
      // a transaction that had no subject leaves it genuinely unset rather than
      // pinning it to a literal empty subject.
      const priorSubjectId = await rlsSubjectIdOrEmpty(scopedDb);
      let completed = false;
      try {
        await setSubjectRlsContext(scopedDb, input.subjectId);
        const result = await read(scopedDb);
        completed = true;
        return result;
      } finally {
        const restore = scopedDb.execute(
          sql`select set_config('opengeni.subject_id', ${priorSubjectId}, true)`,
        );
        if (completed) {
          await restore;
        } else {
          // A failed statement can leave a caller-owned transaction aborted.
          // Preserve the original diagnostic rather than replacing it with the
          // restore's `25P02`; that transaction is unwinding to rollback anyway.
          await restore.catch(() => undefined);
        }
      }
    },
  );
}

/**
 * The ONLY place a Slack request may reach a managed human's personal
 * workspace. Returns the grant a routed Slack target may act under, or null.
 *
 * A Slack webhook has no caller subject: `subjectId` is read out of band from a
 * durable `slack_bot_user_links` row, whose only writers sit behind a verified
 * managed-human cookie or a `members:manage` grant. That is why this uses
 * {@link namedSubjectHasLiveWorkspaceAuthority} rather than the in-scope
 * variant - the subject was authenticated elsewhere, and this seam is naming
 * it, not proving it. Callers must therefore never pass a subject taken from a
 * Slack payload; pass only `link.subjectId`.
 *
 * Ordinary membership first, then a derived-and-fenced pointer path (the same
 * shape as `requirePersonalGitHubCallbackGrant`):
 *
 * - `getWorkspaceGrant` is a bare `workspace_memberships` join and is NOT
 *   widened here, because `accessGrantAuthorization` calls it for every
 *   principal kind including API keys and delegated bearers; widening it would
 *   hand a bearer principal personal-workspace access.
 * - The pointer path accepts only the subject's OWN `personalWorkspaceId` from
 *   an ACTIVE membership in exactly `targetAccountId`, then re-checks live
 *   authority. The workspace id is never taken from a route row or a Slack
 *   payload - it must equal the pointer.
 * - No Slack branch is ever added to `canonicalManagedCookieContexts`: that
 *   `WeakSet` has exactly one writer, the Better Auth cookie branch of
 *   `resolveAccessContext`, and a Slack-signed webhook can never be in it.
 *
 * Slack sessions stay `workspace_shared`: this grant is passed as an ordinary
 * grant, and `createSessionForRequest` is still called WITHOUT its
 * `authorization` argument, so Slack privacy remains
 * `slack_interactions.visibility`.
 */
export async function resolveSlackTargetAuthority(
  db: Database,
  input: {
    subjectId: string;
    targetAccountId: string;
    targetWorkspaceId: string;
  },
): Promise<AccessGrant | null> {
  const grant = await getWorkspaceGrant(db, input.subjectId, input.targetWorkspaceId, {
    principalKind: "human_session",
  });
  const membershipGrant = grant && grant.accountId === input.targetAccountId ? grant : null;

  // Both arms answer to the same rule. `getWorkspaceGrant` is a bare membership
  // join: it cannot see that the organization membership behind that row was
  // suspended or offboarded, so returning it verbatim would keep serving a
  // person the organization has already removed. `namedSubjectHasLiveWorkspaceAuthority`
  // is the canonical implementation of "does this subject hold authority here",
  // and it covers both a persisted membership row and the personal-workspace
  // pointer, so it is applied before either grant shape is returned.
  const personalWorkspaceId = membershipGrant
    ? null
    : await namedSubjectPersonalWorkspaceId(db, {
        accountId: input.targetAccountId,
        subjectId: input.subjectId,
      });
  if (!membershipGrant && personalWorkspaceId !== input.targetWorkspaceId) return null;

  const live = await namedSubjectHasLiveWorkspaceAuthority(db, {
    accountId: input.targetAccountId,
    workspaceId: input.targetWorkspaceId,
    subjectId: input.subjectId,
  });
  if (!live) return null;
  if (membershipGrant) return membershipGrant;

  return {
    workspaceId: input.targetWorkspaceId,
    accountId: input.targetAccountId,
    subjectId: input.subjectId,
    permissions: managedPersonalWorkspacePermissions,
    principalKind: "human_session",
  };
}
