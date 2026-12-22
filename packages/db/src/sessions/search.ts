import {
  type SessionAuthorizationListScope,
  SessionMessageSearchRequest,
  type SessionMessageSearchResponse,
} from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  withDatabaseStatementTimeout,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
} from "../database";
import { membershipOutsidePersonalWorkspace } from "../personal-workspace-membership";
import { listWorkspaceBackgroundCommandsInScope } from "../session-background-commands/commands";
import { scanSessionMessages } from "../session-message-search";
import {
  accountIdInRlsScope,
  subjectHasLiveWorkspaceAuthorityInScope,
} from "../workspace-authority";
import { sessionFilters } from "./list-filters";
import {
  type ListSessionsForSubjectOptions,
  SessionListAccessError,
  lockSessionPersonalStateShared,
} from "./personal-state";

/** Cursor-binding identity for a resolved list scope. A host may return the
 * same semantic scope with ids in any order across pages; sorting makes the
 * binding canonical so only a real scope change invalidates a continuation.
 * Applied ONLY to the binding hash input — the authorization filter itself
 * always uses the live resolved scope.
 */
function canonicalSearchScopeIdentity(
  scope: SessionAuthorizationListScope | undefined,
): SessionAuthorizationListScope | null {
  if (!scope) return null;
  if (scope.kind === "all") return scope;
  return {
    ...scope,
    rootSessionIds: [...new Set(scope.rootSessionIds)].sort(),
    sessionIds: [...new Set(scope.sessionIds)].sort(),
  };
}

/** Bounded full-history message search. The caller must authorize a live grant
 * and its complete host/agent list scope before entering this RLS projection.
 */
export async function searchSessionMessagesForSubject(
  db: Database,
  workspaceId: string,
  request: SessionMessageSearchRequest,
  authority: Pick<
    ListSessionsForSubjectOptions,
    "subjectId" | "authorizationScope" | "personalWorkspaceOwnerException"
  >,
  options: { signal?: AbortSignal | undefined } = {},
): Promise<SessionMessageSearchResponse> {
  const parsed = SessionMessageSearchRequest.parse(request);
  options.signal?.throwIfAborted();
  // Same session-tenancy, subject RLS and member-removal fence as session lists.
  // The API must resolve its live grant and complete host/agent list scope first.
  return withDatabaseStatementTimeout(db, 5_000, (boundedDb) =>
    withWorkspaceSubjectRls(boundedDb, workspaceId, authority.subjectId, async (tx) => {
      await lockSessionPersonalStateShared(tx, workspaceId, authority.subjectId);
      const [membership] = await tx
        .select({ id: schema.workspaceMemberships.id })
        .from(schema.workspaceMemberships)
        .where(
          and(
            eq(schema.workspaceMemberships.workspaceId, workspaceId),
            eq(schema.workspaceMemberships.subjectId, authority.subjectId),
            membershipOutsidePersonalWorkspace(),
          ),
        )
        .limit(1);
      if (
        !membership &&
        authority.subjectId.startsWith("user:") &&
        !(
          authority.personalWorkspaceOwnerException === true &&
          (await subjectHasLiveWorkspaceAuthorityInScope(tx, {
            accountId: await accountIdInRlsScope(tx),
            workspaceId,
            subjectId: authority.subjectId,
          }))
        )
      )
        throw new SessionListAccessError();
      return scanSessionMessages(
        tx,
        workspaceId,
        parsed,
        sessionFilters({ ...authority, archiveStatus: parsed.archiveStatus }),
        [authority.subjectId, canonicalSearchScopeIdentity(authority.authorizationScope)],
        options.signal,
      );
    }),
  );
}

/** Find inside one session for a caller that has already authorized reading
 * its events (the agent session_events tool): the same reader, under the same
 * workspace row security as that event read, and no wider. Each matching
 * message is returned once, at its first occurrence. */
export async function searchSessionMessagesInReadableSession(
  db: Database,
  workspaceId: string,
  sessionId: string,
  request: Pick<SessionMessageSearchRequest, "query" | "order" | "limit" | "cursor">,
  options: { signal?: AbortSignal | undefined } = {},
): Promise<SessionMessageSearchResponse> {
  const parsed = SessionMessageSearchRequest.parse({
    query: request.query,
    sessionId,
    archiveStatus: "all",
    ...(request.order ? { order: request.order } : {}),
    ...(request.limit ? { limit: request.limit } : {}),
    ...(request.cursor ? { cursor: request.cursor } : {}),
  });
  options.signal?.throwIfAborted();
  return withDatabaseStatementTimeout(db, 5_000, (boundedDb) =>
    withWorkspaceRls(boundedDb, workspaceId, (tx) =>
      scanSessionMessages(tx, workspaceId, parsed, [], ["readable-session"], options.signal, {
        firstHitPerMessage: true,
      }),
    ),
  );
}

/** Console projection over live commands, with the same membership and audience
 * boundary as ordinary chat discovery. Archived chats may still own live work. */
export async function listWorkspaceBackgroundCommandsForSubject(
  db: Database,
  workspaceId: string,
  authority: Pick<
    ListSessionsForSubjectOptions,
    "subjectId" | "authorizationScope" | "personalWorkspaceOwnerException"
  >,
  afterId?: string,
) {
  return withWorkspaceSubjectRls(db, workspaceId, authority.subjectId, async (tx) => {
    await lockSessionPersonalStateShared(tx, workspaceId, authority.subjectId);
    const [membership] = await tx
      .select({ id: schema.workspaceMemberships.id })
      .from(schema.workspaceMemberships)
      .where(
        and(
          eq(schema.workspaceMemberships.workspaceId, workspaceId),
          eq(schema.workspaceMemberships.subjectId, authority.subjectId),
          membershipOutsidePersonalWorkspace(),
        ),
      )
      .limit(1);
    if (
      !membership &&
      authority.subjectId.startsWith("user:") &&
      !(
        authority.personalWorkspaceOwnerException === true &&
        (await subjectHasLiveWorkspaceAuthorityInScope(tx, {
          accountId: await accountIdInRlsScope(tx),
          workspaceId,
          subjectId: authority.subjectId,
        }))
      )
    )
      throw new SessionListAccessError();
    return listWorkspaceBackgroundCommandsInScope(
      tx,
      workspaceId,
      sessionFilters({ ...authority, archiveStatus: "all" }),
      afterId,
    );
  });
}
