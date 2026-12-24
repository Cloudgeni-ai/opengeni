import type { AccessContext } from "@opengeni/sdk";

import { workspaceSessionPath } from "./routes";

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Enough to answer in one round for almost everyone, without a burst for the rest. */
const PARALLEL_WORKSPACE_READS = 10;

export type SessionDeepLinkLocation = Pick<Location, "pathname" | "search" | "hash">;
export type SessionReadGrant = Pick<
  AccessContext["workspaceGrants"][number],
  "workspaceId" | "permissions"
>;

export type SessionDeepLinkResolution =
  | { status: "resolved"; workspaceId: string }
  | { status: "not-found" }
  | { status: "error"; error: unknown };

// Keep the resolver's dependency structural so it can reuse the SDK client
// without adding a second API surface or coupling this helper to the client
// implementation in tests.
export type AuthorizedSessionReader = {
  getSession: (workspaceId: string, sessionId: string) => Promise<unknown>;
};

export function isSessionId(value: string): boolean {
  return SESSION_ID_PATTERN.test(value);
}

export function sessionReadWorkspaceIds(grants: readonly SessionReadGrant[]): string[] {
  return [
    ...new Set(
      grants
        .filter(
          (grant) =>
            grant.permissions.includes("sessions:read") ||
            grant.permissions.includes("workspace:admin"),
        )
        .map((grant) => grant.workspaceId),
    ),
  ];
}

export function authorizedSessionReadWorkspaceIds(
  context: AccessContext,
  workspaces: readonly { id: string; accountId: string }[],
): string[] {
  return workspaces
    .filter((workspace) =>
      context.workspaceGrants.some(
        (grant) =>
          grant.workspaceId === workspace.id &&
          grant.accountId === workspace.accountId &&
          grant.subjectId === context.subjectId &&
          (grant.permissions.includes("sessions:read") ||
            grant.permissions.includes("workspace:admin")),
      ),
    )
    .map((workspace) => workspace.id);
}

/**
 * Resolve only through workspace-scoped session reads that the caller already
 * has permission to make. A 401/403/404 is intentionally indistinguishable
 * from a miss so foreign, inaccessible, and nonexistent sessions do not gain
 * a discovery oracle. Other failures remain a generic unavailable state for
 * the route to render safely.
 *
 * Workspaces are read several at a time, so a missing session is confirmed at
 * once instead of after one slow read per workspace. Grant order still decides.
 */
export async function resolveAuthorizedSessionWorkspace(
  client: AuthorizedSessionReader,
  grants: readonly SessionReadGrant[],
  sessionId: string,
  options?: {
    authorizedWorkspaceIds?: readonly string[] | undefined;
    excludeWorkspaceId?: string | undefined;
  },
): Promise<SessionDeepLinkResolution> {
  if (!isSessionId(sessionId)) {
    return { status: "not-found" };
  }

  let unavailableError: unknown = null;
  const listedWorkspaceIds = options?.authorizedWorkspaceIds
    ? new Set(options.authorizedWorkspaceIds)
    : null;
  const workspaceIds = sessionReadWorkspaceIds(grants).filter(
    (workspaceId) =>
      workspaceId !== options?.excludeWorkspaceId &&
      (!listedWorkspaceIds || listedWorkspaceIds.has(workspaceId)),
  );
  for (let start = 0; start < workspaceIds.length; start += PARALLEL_WORKSPACE_READS) {
    const reads = workspaceIds
      .slice(start, start + PARALLEL_WORKSPACE_READS)
      .map(async (workspaceId) => {
        try {
          await client.getSession(workspaceId, sessionId);
          return { found: workspaceId };
        } catch (error) {
          return { error };
        }
      });
    for (const read of reads) {
      const result = await read;
      if (result.found !== undefined) return { status: "resolved", workspaceId: result.found };
      if (!isAuthorizationOrNotFound(result.error)) unavailableError ??= result.error;
    }
  }

  return unavailableError ? { status: "error", error: unavailableError } : { status: "not-found" };
}

export function sessionDeepLinkReturnPath(location: SessionDeepLinkLocation): string {
  return `${location.pathname}${location.search}${location.hash}`;
}

export function canonicalSessionDeepLinkTarget(
  workspaceId: string,
  sessionId: string,
  location: SessionDeepLinkLocation,
): string {
  return `${workspaceSessionPath(workspaceId, sessionId)}${location.search}${location.hash}`;
}

export function shouldRedirectSessionDeepLink(
  pathname: string,
  canonicalPathname: string,
): boolean {
  return pathname !== canonicalPathname;
}

function isAuthorizationOrNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("status" in error)) {
    return false;
  }
  const status = (error as { status?: unknown }).status;
  return status === 401 || status === 403 || status === 404;
}
