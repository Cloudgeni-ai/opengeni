import { and, eq } from "drizzle-orm";
import { type Database, withRlsContext } from "./database";
import * as schema from "./schema";
import { anyOf } from "./sql-arrays";

export type InteractionResourceRef = {
  resourceKind: "browser_session" | "computer_session";
  resourceId: string;
};

/**
 * The chat that created each browser or computer session, whose access decides
 * who may see what happens in it. A resource without exactly one creating chat
 * is left out: nobody can be shown to have access to it.
 */
export async function interactionSourceSessions(
  db: Database,
  scope: { accountId: string; workspaceId: string },
  resources: readonly InteractionResourceRef[],
): Promise<(resource: InteractionResourceRef) => string | null> {
  const idsOf = (kind: InteractionResourceRef["resourceKind"]) => [
    ...new Set(
      resources.filter((entry) => entry.resourceKind === kind).map((entry) => entry.resourceId),
    ),
  ];
  const browserIds = idsOf("browser_session");
  const computerIds = idsOf("computer_session");
  const sources = new Map<string, string | null>();
  const add = (key: string, sessionId: string) =>
    sources.set(key, sources.has(key) ? null : sessionId);
  if (browserIds.length > 0 || computerIds.length > 0) {
    await withRlsContext(db, scope, async (scopedDb) => {
      if (browserIds.length > 0) {
        const table = schema.browserSessionAssociations;
        for (const row of await scopedDb
          .select({ id: table.browserSessionId, sessionId: table.sessionId })
          .from(table)
          .where(
            and(
              eq(table.workspaceId, scope.workspaceId),
              eq(table.relationship, "created"),
              anyOf(table.browserSessionId, browserIds),
            ),
          ))
          add(`browser_session:${row.id}`, row.sessionId);
      }
      if (computerIds.length > 0) {
        const table = schema.computerSessionAssociations;
        for (const row of await scopedDb
          .select({ id: table.computerSessionId, sessionId: table.sessionId })
          .from(table)
          .where(
            and(
              eq(table.workspaceId, scope.workspaceId),
              eq(table.relationship, "created"),
              anyOf(table.computerSessionId, computerIds),
            ),
          ))
          add(`computer_session:${row.id}`, row.sessionId);
      }
    });
  }
  return (resource) => sources.get(`${resource.resourceKind}:${resource.resourceId}`) ?? null;
}
