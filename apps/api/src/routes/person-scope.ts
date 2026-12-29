// What a signed-in person reaches across their workspaces, for the routes that
// show them one list of everything: the inbox and their decision cards.
import type { AccessContext, AccessGrant } from "@opengeni/contracts";
import { type ApiRouteDeps, inboxSubjectForContext, requireAccessGrant } from "@opengeni/core";
import { listWorkspacesForSubject } from "@opengeni/db";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";

/**
 * Only a person has an inbox: a signed-in person, or the one human of a local
 * install. Keys, services and agents act through sessions.
 */
export function requirePerson(context: AccessContext, what = "an inbox"): string {
  const subjectId = inboxSubjectForContext(context);
  if (!subjectId) {
    throw new HTTPException(403, { message: `Only a signed-in person has ${what}` });
  }
  return subjectId;
}

/** Every organization the person belongs to. */
export async function personAccounts(
  deps: ApiRouteDeps,
  context: AccessContext,
): Promise<string[]> {
  const accounts = new Set<string>([
    ...context.accountGrants.map((grant) => grant.accountId),
    ...context.workspaceGrants.map((grant) => grant.accountId),
  ]);
  if (accounts.size === 0) {
    for (const workspace of await listWorkspacesForSubject(deps.db, context.subjectId)) {
      accounts.add(workspace.accountId);
    }
  }
  return [...accounts];
}

/** Workspaces the person can still read sessions in; access can change after an item opened. */
export async function readableWorkspaces(
  c: Context,
  deps: ApiRouteDeps,
  workspaceIds: Iterable<string>,
): Promise<Map<string, AccessGrant>> {
  const readable = new Map<string, AccessGrant>();
  await Promise.all(
    [...new Set(workspaceIds)].map(async (workspaceId) => {
      try {
        readable.set(workspaceId, await requireAccessGrant(c, deps, workspaceId, "sessions:read"));
      } catch {
        // No longer reachable: its items stay hidden until access returns.
      }
    }),
  );
  return readable;
}
