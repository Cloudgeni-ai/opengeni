import { mcpSetupConnectionError } from "@opengeni/contracts";
import { type SQL, and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { withConnectionSubjectRls } from "../connection-metadata";
import { type Database } from "../database";
import { PERSONAL_WORKSPACE_EXTERNAL_SOURCE } from "../personal-workspace-membership";
import { connectionExactSubject } from "./connections";

/** How long after the first refusal a second one stops the connection. */
export const CREDENTIAL_REFUSAL_CONFIRM_MS = 10 * 60_000;

/** Workspaces Opengeni itself makes for people. Any other source is a product's. */
const OWN_WORKSPACE_SOURCES = [PERSONAL_WORKSPACE_EXTERNAL_SOURCE, "better-auth:user"];

/**
 * Whether a signed-in person added the connection, and last saved it, in a
 * workspace that isn't an embedding product's. A product's connections, set up
 * with its own key or as one of its users, have nobody who could reconnect
 * them here. An unknown creator or a workspace that can't be read counts as no.
 */
export function connectionAddedByPerson(): SQL<boolean> {
  const { createdBySubjectId, updatedBySubjectId, workspaceId } = schema.connections;
  return sql<boolean>`(
    starts_with(coalesce(${createdBySubjectId}, ''), 'user:')
    and starts_with(coalesce(${updatedBySubjectId}, ${createdBySubjectId}), 'user:')
    and exists (
      select 1 from ${schema.workspaces} own_workspace
      where own_workspace.id = ${workspaceId}
        and (own_workspace.external_source is null
          or own_workspace.external_source in (${sql.join(
            OWN_WORKSPACE_SOURCES.map((source) => sql`${source}`),
            sql`, `,
          )}))
    )
  )`;
}

/**
 * The connector's server refused this connection's credential. One refusal can
 * be a passing fault, so the first is only saved as a diagnostic, with its
 * time. A second one at least `CREDENTIAL_REFUSAL_CONFIRM_MS` later, with no
 * successful setup in between (which clears the diagnostic), moves the
 * connection to `needs_reauth`. One statement on the locked row decides, so
 * among several turns refused at once exactly one makes the move. True only
 * for that one.
 */
export async function recordConnectionCredentialRefusal(
  db: Database,
  workspaceId: string,
  refusal: { status: number; reauthError: string; at: Date },
  guard: { id: string; version: number; subjectId?: string | null },
): Promise<boolean> {
  const { connections } = schema;
  // Any other last error, or none, means the saved time is from before.
  const waiting = sql`(${connections.credentialRefusedAt} is not null
    and coalesce(${connections.lastError}, '') in (${mcpSetupConnectionError(401)}, ${mcpSetupConnectionError(403)}))`;
  const confirmedBefore = new Date(refusal.at.getTime() - CREDENTIAL_REFUSAL_CONFIRM_MS);
  const confirmed = sql`(${waiting}
    and ${connections.credentialRefusedAt} <= ${confirmedBefore.toISOString()}::timestamptz)`;
  return await withConnectionSubjectRls(db, workspaceId, guard.subjectId, async (scopedDb) => {
    const [row] = await scopedDb
      .update(connections)
      .set({
        status: sql`case when ${confirmed} then 'needs_reauth' else ${connections.status} end`,
        lastError: sql`case when ${confirmed} then ${refusal.reauthError}
          else ${mcpSetupConnectionError(refusal.status)} end`,
        credentialRefusedAt: sql`case when ${confirmed} then null
          else ${refusal.at.toISOString()}::timestamptz end`,
        // As in setConnectionStatus: only the move changes the version.
        version: sql`case when ${confirmed} then ${connections.version} + 1
          else ${connections.version} end`,
        verifiedInstallVersion: sql`case
          when ${confirmed} and ${connections.verifiedInstallAt} is not null
            then ${connections.version} + 1
          else ${connections.verifiedInstallVersion}
        end`,
        updatedAt: sql`case when ${confirmed} then ${refusal.at.toISOString()}::timestamptz
          else ${connections.updatedAt} end`,
      })
      .where(
        and(
          eq(connections.workspaceId, workspaceId),
          eq(connections.id, guard.id),
          eq(connections.version, guard.version),
          eq(connections.status, "active"),
          connectionExactSubject(guard.subjectId),
          connectionAddedByPerson(),
          sql`(not ${waiting} or ${confirmed})`,
        ),
      )
      .returning({ status: connections.status });
    return row?.status === "needs_reauth";
  });
}
