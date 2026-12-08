import type { AccessGrant } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  getWorkspaceGrant,
  SiteDataError,
  subjectHasLiveWorkspaceAuthorityInScope,
  withWorkspaceSubjectRls,
  type SiteDataAudience,
} from "@opengeni/db";

/**
 * Collection and database audiences (docs/app-server-code.md, "Data from
 * shared accounts"). An app declares who each collection and its SQL
 * database are for: `app` (everyone the app reaches) or `members` (only
 * signed-in, live members of the app's workspace). Data from the workspace's
 * shared accounts is written only into `members`, which the store checks in
 * the write's own transaction (`SiteDataCaller.sharedAccount`); reads of a
 * `members` target need a live member, checked here.
 */

type Scope = { accountId: string; workspaceId: string };

/** A person's own live grant in the workspace as a member; null when they aren't one. */
export async function liveMemberGrant(
  deps: Pick<ApiRouteDeps, "db">,
  scope: Scope,
  subjectId: string,
): Promise<AccessGrant | null> {
  return await withWorkspaceSubjectRls(deps.db, scope.workspaceId, subjectId, async (tx) => {
    if (!(await subjectHasLiveWorkspaceAuthorityInScope(tx, { ...scope, subjectId }))) return null;
    return await getWorkspaceGrant(tx, subjectId, scope.workspaceId, {
      principalKind: "human_session",
    });
  });
}

export const MEMBERS_AUDIENCE = "members_audience";

/**
 * Refuse a read of a `members` collection or database unless the reader is
 * a live member of the workspace. `system` readers are the app's own
 * automation (its syncs and webhook deliveries); server code passes its
 * run's verified viewer.
 */
export async function requireAudienceReader(
  deps: Pick<ApiRouteDeps, "db">,
  input: {
    scope: Scope;
    audience: SiteDataAudience;
    /** What is read, for the refusal: a collection's name or "This app's database". */
    name: string;
    reader: { subjectId: string | null } | "system";
  },
): Promise<void> {
  if (input.audience !== "members" || input.reader === "system") return;
  const member = input.reader.subjectId
    ? await liveMemberGrant(deps, input.scope, input.reader.subjectId)
    : null;
  if (!member)
    throw new SiteDataError(
      "forbidden",
      `${input.name} is only for members of this app's workspace, so only they can see it.`,
      { code: MEMBERS_AUDIENCE },
    );
}

/**
 * Accesses the app's own automation built server-side (its syncs and webhook
 * deliveries). Held by identity, so no caller can claim it through a
 * principal name.
 */
const automationAccesses = new WeakSet<object>();

/** Mark an access the API built for the app's own automation. */
export function asAppAutomation<T extends object>(access: T): T {
  automationAccesses.add(access);
  return access;
}

/** The reader of a Site Data access: the app's own automation, or the person (null for a guest). */
export function dataReaderOf(access: {
  subjectId: string | null;
}): { subjectId: string | null } | "system" {
  if (automationAccesses.has(access)) return "system";
  return { subjectId: access.subjectId };
}
