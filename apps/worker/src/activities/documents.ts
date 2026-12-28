import { createHash, randomUUID } from "node:crypto";
import type { Document } from "@opengeni/contracts";
import type { DocumentServices } from "@opengeni/documents";
import {
  resolveDocumentIndexAuthority,
  rlsContextForWorkspace,
  withSessionRlsActorContext,
  withWorkspaceRls,
} from "@opengeni/db";
import { DOCUMENT_INDEX_READ_ATTEMPTS } from "@opengeni/core/workflow-activity-options";
import {
  DOCUMENT_INDEX_LAST_ROUND,
  documentIndexDelayMs,
  documentIndexRoundWorkflowId,
  FIRST_DOCUMENT_INDEX_WAIT,
} from "../document-index-contract";
import { withActivityLivenessHeartbeat } from "./activity-liveness";
import { currentActivityContext } from "./streaming";
import type { ControlActivityServices, IndexDocumentInput } from "./types";

/**
 * How long an attempt waits for other files. The line is short enough that
 * waiting files never take most of a worker's places from other work.
 */
const DOCUMENT_READ_WAIT = {
  milliseconds: 5 * 60_000,
  inLine: 16,
  inLinePerWorkspace: 12,
};

/** Between tries of starting a document's next round; then the attempt fails. */
const ROUND_START_RETRIES_MS = [1_000, 5_000, 15_000];

/**
 * The same id for the same attempt of one request's round, so the round's last
 * attempt can tell its own reads from those of a newer request. Each round has
 * its own workflow id. The previous release derives the same id, so either one
 * recognizes the other's reads. Version 8, never the version 4 of a random id.
 */
function documentIndexRunId(
  request: { workflowId: string; runId: string },
  attempt: number,
): string {
  const hex = createHash("sha256")
    .update(JSON.stringify([request.workflowId, request.runId, attempt]))
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Written when a round puts its document back in line. The "b" sets it apart
 * from the id of a read, so a queued document tells who will read it next. A
 * random id can have that "b" too, but never the 8 of version 8.
 */
function documentInLineRunId(workflowId: string): string {
  const hex = createHash("sha256")
    .update(JSON.stringify([workflowId, "in line"]))
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-b${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function isInLineRunId(runId: string | null | undefined): boolean {
  return runId?.[14] === "8" && runId[19] === "b";
}

export function createDocumentActivities(
  services: () => Promise<ControlActivityServices>,
  resolveDocumentServices?: () => Promise<DocumentServices>,
  readWait: typeof DOCUMENT_READ_WAIT = DOCUMENT_READ_WAIT,
  roundStartRetriesMs: readonly number[] = ROUND_START_RETRIES_MS,
) {
  const activities = {
    indexDocument: async (input: IndexDocumentInput): Promise<Document> => {
      const { db, objectStorage, startDocumentIndexRound } = await services();
      if (!objectStorage) {
        throw new Error("object storage is not configured");
      }
      if (!resolveDocumentServices) {
        throw new Error("document services are not configured");
      }
      const activityContext = currentActivityContext();
      const activity = activityContext?.info;
      const attempt = activity?.attempt ?? 1;
      const request = activity?.workflowExecution;
      const startRound = request && startDocumentIndexRound;
      const wait = startRound ? (input.wait ?? FIRST_DOCUMENT_INDEX_WAIT) : undefined;
      const round = wait?.round ?? 0;
      const lostReads = (wait?.reads ?? 0) + attempt - 1;
      const runIdOf = (number: number) =>
        request ? documentIndexRunId(request, number) : randomUUID();
      const inLineRunId = request && documentInLineRunId(request.workflowId);
      // The round before this one left the document in line for this one.
      const inLineForThisRound =
        request && round > 0
          ? documentInLineRunId(documentIndexRoundWorkflowId(request.workflowId, round - 1))
          : undefined;
      const [
        {
          DocumentReadWaitingError,
          documentIndexingState,
          failUnfinishedDocument,
          getDocumentForIndexing,
          indexDocumentNow,
        },
        documentServices,
      ] = await Promise.all([import("@opengeni/documents"), resolveDocumentServices()]);
      const context = await rlsContextForWorkspace(db, input.workspaceId);
      if (context.accountId !== input.accountId) {
        throw new Error("document account/workspace authority mismatch");
      }
      const { authority, claimed } = await withWorkspaceRls(
        db,
        input.workspaceId,
        async (scopedDb) => {
          const storedAuthority = await resolveDocumentIndexAuthority(scopedDb, input);
          if (!storedAuthority) {
            throw new Error("document authority was not found before indexing");
          }
          const suppliedAuthorityFields = [
            "authorityKind",
            "authorityWorkspaceId",
            "authoritySubjectId",
          ] as const;
          const suppliedCount = suppliedAuthorityFields.filter((field) =>
            Object.prototype.hasOwnProperty.call(input, field),
          ).length;
          const suppliedMismatch =
            (Object.prototype.hasOwnProperty.call(input, "authorityKind") &&
              input.authorityKind !== storedAuthority.authorityKind) ||
            (Object.prototype.hasOwnProperty.call(input, "authorityWorkspaceId") &&
              input.authorityWorkspaceId !== storedAuthority.authorityWorkspaceId) ||
            (Object.prototype.hasOwnProperty.call(input, "authoritySubjectId") &&
              input.authoritySubjectId !== storedAuthority.authoritySubjectId);
          if (suppliedMismatch) {
            throw new Error("document authority changed before indexing");
          }
          if (suppliedCount !== 0 && suppliedCount !== suppliedAuthorityFields.length) {
            throw new Error("document authority tuple is partial");
          }
          const claimedDocument = await getDocumentForIndexing(
            scopedDb,
            input.workspaceId,
            input.documentId,
          );
          if (
            !claimedDocument ||
            claimedDocument.authorityKind !== storedAuthority.authorityKind ||
            claimedDocument.authorityWorkspaceId !== storedAuthority.authorityWorkspaceId ||
            claimedDocument.authoritySubjectId !== storedAuthority.authoritySubjectId
          ) {
            throw new Error("document authority changed before indexing");
          }
          return { authority: storedAuthority, claimed: claimedDocument };
        },
      );
      // An earlier attempt finished the document, and only its answer was lost.
      const finished =
        claimed.status === "failed" ||
        (claimed.status === "ready" && claimed.curationStatus !== "pending");
      if ((attempt > 1 || round > 0) && finished) return claimed;
      const access = { viewerSubjectId: authority.authoritySubjectId };
      const withDocumentActor = async <T>(run: () => Promise<T>) =>
        await withSessionRlsActorContext(
          {
            subjectId: "service:document-preparation",
            privateFileOwnerSubjectId:
              authority.authorityKind === "personal" ? authority.authoritySubjectId : null,
          },
          run,
        );
      const lastTry = round >= DOCUMENT_INDEX_LAST_ROUND;
      const failUnfinished = async () =>
        await failUnfinishedDocument(
          db,
          input.workspaceId,
          input.documentId,
          "The file could not be read. Try again.",
          {
            readRunIds: Array.from({ length: DOCUMENT_INDEX_READ_ATTEMPTS }, (_, index) =>
              runIdOf(index + 1),
            ),
            inLineRunIds: [inLineRunId, inLineForThisRound].filter((id) => id !== undefined),
            runId: runIdOf(attempt),
          },
          access,
        );
      /** The document is queued again: start its next round, or throw. */
      const startNextRound = async (reads: number, large: boolean): Promise<void> => {
        const next = {
          workspaceId: input.workspaceId,
          workflowId: documentIndexRoundWorkflowId(request!.workflowId, round + 1),
          delayMs: documentIndexDelayMs(round, Math.random()),
          input: { ...input, wait: { round: round + 1, reads, large } },
        };
        for (const delayMs of [...roundStartRetriesMs, null]) {
          try {
            // One that is already there was started by an attempt whose answer was lost.
            await startRound!(next);
            return;
          } catch (error) {
            if (delayMs === null || activityContext?.cancellationSignal.aborted) throw error;
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
        }
      };
      if (wait && attempt > 1) {
        const state = await documentIndexingState(db, input.workspaceId, input.documentId);
        // An earlier attempt put the document back in line. Its next round may
        // not have started; reading here instead could overtake it if it has.
        if (!lastTry && state?.status === "queued" && state.runId === inLineRunId) {
          const reads = Math.min(wait.reads + attempt - 2, DOCUMENT_INDEX_READ_ATTEMPTS - 1);
          try {
            await startNextRound(reads, wait.large);
          } catch (error) {
            if (attempt <= DOCUMENT_INDEX_READ_ATTEMPTS) throw error;
            // Nothing else would read it: say so rather than leave it queued.
            return await withDocumentActor(failUnfinished);
          }
          return claimed;
        }
        // A later round, or a newer request, put it in line and will read it.
        if (
          state?.status === "queued" &&
          isInLineRunId(state.runId) &&
          state.runId !== inLineRunId &&
          state.runId !== inLineForThisRound
        )
          return claimed;
        // The next round, or a newer request, is reading it.
        const ownRead = Array.from({ length: attempt - 1 }, (_, index) => runIdOf(index + 1));
        if (
          state?.status === "indexing" &&
          state.runId?.[14] === "8" &&
          !ownRead.includes(state.runId)
        )
          return claimed;
      }
      // The download and the parse can take minutes: no transaction or lock is
      // held across them. The preparation's own lease keeps a second run of the
      // same document from storing twice.
      const read = await withDocumentActor(async () => {
        if (lostReads >= DOCUMENT_INDEX_READ_ATTEMPTS) return await failUnfinished();
        try {
          return await indexDocumentNow(
            db,
            objectStorage,
            input.workspaceId,
            input.documentId,
            documentServices,
            access,
            runIdOf(attempt),
            {
              signal: activityContext?.cancellationSignal,
              wait: wait && readWait,
              large: wait?.large,
              lastTry,
              inLineRunId,
              // The process may have been ended for the host's sake, so the file
              // gets its other reads. The last one says what happened.
              retryStopped: wait && lostReads + 1 < DOCUMENT_INDEX_READ_ATTEMPTS,
            },
          );
        } catch (error) {
          if (!wait || lastTry || !(error instanceof DocumentReadWaitingError)) throw error;
          return { waiting: { large: wait.large || error.large } };
        }
      });
      if ("waiting" in read) {
        await startNextRound(lostReads, read.waiting.large);
        return { ...claimed, status: "queued" };
      }
      const document = read;
      if (
        document.authorityKind !== authority.authorityKind ||
        document.authorityWorkspaceId !== authority.authorityWorkspaceId ||
        document.authoritySubjectId !== authority.authoritySubjectId
      ) {
        throw new Error("document authority changed before indexing");
      }
      return document;
    },
  };
  return {
    /** Heartbeats throughout, so an attempt whose worker is lost is retried within minutes. */
    indexDocument: async (input: IndexDocumentInput) =>
      await withActivityLivenessHeartbeat(
        () => ({ documentId: input.documentId }),
        () => activities.indexDocument(input),
      ),
  };
}
