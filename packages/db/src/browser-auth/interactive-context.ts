import {
  type AuthRun as AuthRunValue,
  ExternalAuthInteractiveRequest,
  type ExternalAuthInteractiveRequest as ExternalAuthInteractiveRequestValue,
  type SiteAuthAuthority as SiteAuthAuthorityValue,
} from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { authRunFromRow, loadAuthRunRow } from "./auth-runs";
import {
  CONSISTENT_READ,
  type InteractionMutationScope,
  InteractionResourceConflictError,
  InteractionResourceNotFoundError,
  InteractionResourceStateError,
} from "./operations";
import { getSiteAuthConnectionRow, siteAuthConnectionFromRow } from "./site-connections";

export type ExternalAuthInteractiveContext = {
  run: AuthRunValue;
  authority: Extract<SiteAuthAuthorityValue, { kind: "external_provider" }>;
};

/** Resolve only the durable authority needed to reveal an external provider's
 * hosted login UI. The hosted URL itself is deliberately never persisted. */
export async function getExternalAuthInteractiveContext(
  db: Database,
  input: InteractionMutationScope & {
    authRunId: string;
  } & ExternalAuthInteractiveRequestValue,
): Promise<ExternalAuthInteractiveContext> {
  const request = ExternalAuthInteractiveRequest.parse({
    operationId: input.operationId,
    expectedVersion: input.expectedVersion,
  });
  return await withRlsContext(
    db,
    input,
    async (scopedDb) => {
      const run = await loadAuthRunRow(scopedDb, input.workspaceId, input.authRunId);
      if (!run) throw new InteractionResourceNotFoundError("Auth run not found");
      if (run.settledAt || run.version !== request.expectedVersion) {
        throw new InteractionResourceConflictError(
          "Auth run changed before its hosted login flow was opened",
        );
      }
      if (run.state !== "awaiting_external_action" || !run.externalAction || !run.interventionId) {
        throw new InteractionResourceStateError("Auth run is not waiting for a hosted login flow");
      }
      const [browser] = await scopedDb
        .select({
          lifecycle: schema.browserSessions.lifecycle,
          controllerGeneration: schema.browserSessions.controllerGeneration,
        })
        .from(schema.browserSessions)
        .where(
          and(
            eq(schema.browserSessions.workspaceId, input.workspaceId),
            eq(schema.browserSessions.id, run.browserSessionId),
          ),
        )
        .limit(1);
      if (
        !browser ||
        browser.lifecycle !== "active" ||
        browser.controllerGeneration !== run.controllerGeneration
      ) {
        throw new InteractionResourceConflictError(
          "Hosted login belongs to a stale browser controller",
        );
      }
      const connectionRow = await getSiteAuthConnectionRow(
        scopedDb,
        input.workspaceId,
        run.siteAuthConnectionId,
      );
      if (connectionRow.status !== "active") {
        throw new InteractionResourceStateError("Site auth connection is archived");
      }
      const connection = siteAuthConnectionFromRow(connectionRow);
      const authority = connection.authorities.find(
        (candidate) => candidate.id === run.authorityId,
      );
      if (!authority || authority.kind !== "external_provider") {
        throw new InteractionResourceStateError("Auth run has no external provider authority");
      }
      return { run: authRunFromRow(run), authority };
    },
    CONSISTENT_READ,
  );
}
