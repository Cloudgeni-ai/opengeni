import type { DocumentServices } from "@opengeni/documents";
import {
  resolveDocumentIndexAuthority,
  rlsContextForWorkspace,
  withSessionRlsActorContext,
  withWorkspaceRls,
} from "@opengeni/db";
import { DOCUMENT_INDEX_READ_ATTEMPTS } from "@opengeni/core/workflow-activity-options";
import { withActivityLivenessHeartbeat } from "./activity-liveness";
import { currentActivityContext } from "./streaming";
import type { ControlActivityServices, IndexDocumentInput } from "./types";

export function createDocumentActivities(
  services: () => Promise<ControlActivityServices>,
  resolveDocumentServices?: () => Promise<DocumentServices>,
) {
  const activities = {
    indexDocument: async (input: IndexDocumentInput) => {
      const { db, objectStorage } = await services();
      if (!objectStorage) {
        throw new Error("object storage is not configured");
      }
      if (!resolveDocumentServices) {
        throw new Error("document services are not configured");
      }
      const attempt = currentActivityContext()?.info.attempt ?? 1;
      const [
        { failUnfinishedDocument, getDocumentForIndexing, indexDocumentNow },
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
      if (attempt > 1 && finished) return claimed;
      const access = { viewerSubjectId: authority.authoritySubjectId };
      // The download and the parse can take minutes: no transaction or lock is
      // held across them. The preparation's own lease keeps a second run of the
      // same document from storing twice.
      const document = await withSessionRlsActorContext(
        {
          subjectId: "service:document-preparation",
          privateFileOwnerSubjectId:
            authority.authorityKind === "personal" ? authority.authoritySubjectId : null,
        },
        async () =>
          attempt <= DOCUMENT_INDEX_READ_ATTEMPTS
            ? await indexDocumentNow(
                db,
                objectStorage,
                input.workspaceId,
                input.documentId,
                documentServices,
                access,
              )
            : await failUnfinishedDocument(
                db,
                input.workspaceId,
                input.documentId,
                "The file could not be read. Try again.",
                access,
              ),
      );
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
