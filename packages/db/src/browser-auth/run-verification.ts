import {
  AuthRunMutationResponse,
  type AuthRunMutationResponse as AuthRunMutationResponseValue,
  VerifyAuthRunRequest,
  type VerifyAuthRunRequest as VerifyAuthRunRequestValue,
} from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { advanceWorkspaceInteractionRevision } from "../interaction-revisions";
import { authRunFromRow, projectSettledAuthRunHealth } from "./auth-runs";
import {
  type InteractionMutationScope,
  InteractionResourceConflictError,
  InteractionResourceNotFoundError,
  InteractionResourceStateError,
  assertOperation,
  assertWorkspaceAccount,
  insertCompletedOperation,
  loadOperation,
  lockOperation,
  operationDigest,
} from "./operations";
import { getSiteAuthConnectionRow } from "./site-connections";

export async function verifyAuthRun(
  db: Database,
  input: InteractionMutationScope & {
    authRunId: string;
    controllerGeneration: string;
    targetId: string;
    targetGeneration: string;
    documentGeneration: string | null;
    url: string;
  } & VerifyAuthRunRequestValue,
): Promise<AuthRunMutationResponseValue> {
  const request = VerifyAuthRunRequest.parse({
    operationId: input.operationId,
    expectedVersion: input.expectedVersion,
  });
  const digest = operationDigest({
    version: 1,
    authRunId: input.authRunId,
    controllerGeneration: input.controllerGeneration,
    targetId: input.targetId,
    targetGeneration: input.targetGeneration,
    documentGeneration: input.documentGeneration,
    url: input.url,
    expectedVersion: request.expectedVersion,
    actorSubjectId: input.actorSubjectId,
  });
  return await withRlsContext(db, input, async (scopedDb) => {
    await assertWorkspaceAccount(scopedDb, input.accountId, input.workspaceId);
    await lockOperation(scopedDb, request.operationId);
    const existing = await loadOperation(scopedDb, input.workspaceId, request.operationId);
    if (existing) {
      assertOperation(existing, {
        resourceKind: "auth_run",
        resourceId: input.authRunId,
        kind: "verify",
        requestDigest: digest,
        actorSubjectId: input.actorSubjectId,
      });
      return {
        ...AuthRunMutationResponse.parse(existing.result),
        replayed: true,
      };
    }
    const [run] = await scopedDb
      .select()
      .from(schema.authRuns)
      .where(
        and(
          eq(schema.authRuns.workspaceId, input.workspaceId),
          eq(schema.authRuns.id, input.authRunId),
        ),
      )
      .for("update")
      .limit(1);
    if (!run) throw new InteractionResourceNotFoundError("Auth run not found");
    if (run.version !== request.expectedVersion) {
      throw new InteractionResourceConflictError("Auth run changed before verification");
    }
    if (
      run.controllerGeneration !== input.controllerGeneration ||
      run.targetId !== input.targetId ||
      run.targetGeneration !== input.targetGeneration
    ) {
      throw new InteractionResourceConflictError("Verification targets another browser tab");
    }
    const connection = await getSiteAuthConnectionRow(
      scopedDb,
      input.workspaceId,
      run.siteAuthConnectionId,
    );
    const verified = connection.verificationUrlPrefixes.some((prefix) =>
      input.url.startsWith(prefix),
    );
    let resultRun = run;
    if (verified) {
      if (run.settledAt && run.state !== "verified") {
        throw new InteractionResourceStateError("Auth run is already settled");
      }
      if (!run.settledAt) {
        const [updated] = await scopedDb
          .update(schema.authRuns)
          .set({
            state: "verified",
            choices: [],
            externalAction: null,
            interventionId: null,
            documentGeneration: input.documentGeneration,
            verifiedUrl: input.url,
            failureCode: null,
            version: run.version + 1,
            updatedAt: sql`now()`,
            settledAt: sql`now()`,
          })
          .where(
            and(
              eq(schema.authRuns.workspaceId, input.workspaceId),
              eq(schema.authRuns.id, input.authRunId),
              eq(schema.authRuns.version, request.expectedVersion),
            ),
          )
          .returning();
        if (!updated)
          throw new InteractionResourceConflictError("Auth verification lost its fence");
        resultRun = updated;
        await projectSettledAuthRunHealth(scopedDb, {
          run: updated,
          actorSubjectId: input.actorSubjectId,
        });
      }
    }
    const response = AuthRunMutationResponse.parse({
      run: authRunFromRow(resultRun),
      operationId: request.operationId,
      replayed: false,
    });
    await insertCompletedOperation(scopedDb, {
      operationId: request.operationId,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      resourceKind: "auth_run",
      resourceId: input.authRunId,
      kind: "verify",
      requestDigest: digest,
      resultVersion: resultRun.version,
      result: response,
      actorSubjectId: input.actorSubjectId,
    });
    if (verified && !run.settledAt) {
      await advanceWorkspaceInteractionRevision(scopedDb, input.accountId, input.workspaceId);
    }
    return response;
  });
}
