import * as schema from "@opengeni/db/schema";
import type { DocumentAuthorityKind, DocumentVisibility } from "@opengeni/contracts";
import {
  type Database,
  rlsContextForWorkspace,
  setSubjectRlsContext,
  withRlsContext,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
} from "@opengeni/db";
import { type SQL, and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { DOCUMENT_AUTHORITY_SUBJECT_MAX_BYTES } from "./limits";
import type {
  AgentDocumentAuthorityContext,
  DocumentAccessFilter,
  DocumentAuthority,
} from "./types";
import { cleanString } from "./values";

export function canonicalEffectiveDocumentSubject(value: string): string {
  const subjectId = cleanString(value);
  if (!subjectId || subjectId !== value) {
    throw new Error("effective document retrieval requires an initiating subject");
  }
  if (new TextEncoder().encode(subjectId).byteLength > DOCUMENT_AUTHORITY_SUBJECT_MAX_BYTES) {
    throw new Error(
      `effective document initiating subject exceeds ${DOCUMENT_AUTHORITY_SUBJECT_MAX_BYTES} UTF-8 bytes`,
    );
  }
  return subjectId;
}

export function resolveDocumentAuthority(input: {
  kind?: DocumentAuthorityKind | undefined;
  legacyVisibility?: DocumentVisibility | undefined;
  workspaceId: string;
  initiatingSubjectId?: string | null | undefined;
}): DocumentAuthority {
  const legacyKind = input.legacyVisibility === "private" ? "personal" : "workspace";
  const kind = input.kind ?? legacyKind;
  if (
    input.kind &&
    input.legacyVisibility &&
    (input.legacyVisibility === "private") !== (input.kind === "personal")
  ) {
    throw new Error("document authorityKind conflicts with legacy visibility");
  }
  if (kind === "organization") {
    return { kind, workspaceId: null, subjectId: null };
  }
  if (kind === "workspace") {
    return { kind, workspaceId: input.workspaceId, subjectId: null };
  }
  const subjectId = cleanString(input.initiatingSubjectId ?? null);
  if (!subjectId) throw new Error("personal documents require an initiating subject");
  if (new TextEncoder().encode(subjectId).byteLength > DOCUMENT_AUTHORITY_SUBJECT_MAX_BYTES) {
    throw new Error(
      `personal document initiating subject exceeds ${DOCUMENT_AUTHORITY_SUBJECT_MAX_BYTES} UTF-8 bytes`,
    );
  }
  return { kind, workspaceId: input.workspaceId, subjectId };
}

export async function withDocumentRls<T>(
  db: Database,
  workspaceId: string,
  access: DocumentAccessFilter | undefined,
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  const subjectId = cleanString(access?.viewerSubjectId ?? null);
  return subjectId
    ? await withWorkspaceSubjectRls(db, workspaceId, subjectId, fn)
    : await withWorkspaceRls(db, workspaceId, fn);
}

export async function withDocumentAccountRls<T>(
  db: Database,
  accountId: string,
  workspaceId: string,
  access: DocumentAccessFilter | undefined,
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  const context = await assertDocumentAccountWorkspace(db, accountId, workspaceId);
  const subjectId = cleanString(access?.viewerSubjectId ?? null);
  return await withRlsContext(db, context, async (scopedDb) => {
    if (subjectId) await setSubjectRlsContext(scopedDb, subjectId);
    return await fn(scopedDb);
  });
}

export async function assertDocumentAccountWorkspace(
  db: Database,
  accountId: string,
  workspaceId: string,
) {
  const context = await rlsContextForWorkspace(db, workspaceId);
  if (context.accountId !== accountId) {
    throw new Error("document account/workspace authority mismatch");
  }
  return context;
}

export async function resolveEffectiveDocumentAccess(
  _db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    initiatingSubjectId: string;
    surface: "human" | "agent";
    agentAuthority?: AgentDocumentAuthorityContext | undefined;
  },
): Promise<DocumentAccessFilter> {
  if (input.surface === "human") {
    return { viewerSubjectId: input.initiatingSubjectId };
  }
  return {
    agentOnly: true,
    viewerSubjectId: input.initiatingSubjectId,
    authorizedPersonalAttempt: input.agentAuthority
      ? {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.agentAuthority.sessionId,
          attemptId: input.agentAuthority.attemptId,
        }
      : undefined,
  };
}

/**
 * Visibility/agent scoping shared by every document read path. Fail-closed:
 * with no filter supplied, private documents are invisible.
 */
export function documentAccessConditions(
  workspaceId: string,
  access: DocumentAccessFilter | undefined,
): SQL[] {
  const organization = eq(schema.documents.authorityKind, "organization");
  const workspace = and(
    eq(schema.documents.authorityKind, "workspace"),
    eq(schema.documents.authorityWorkspaceId, workspaceId),
  );
  const viewer = cleanString(access?.viewerSubjectId ?? null);
  const personalAttempt = access?.authorizedPersonalAttempt;
  const authorizedPersonal = personalAttempt
    ? sql`${schema.documents.id} IN (
        SELECT resolve_session_attempt_personal_document_reads(
          ${personalAttempt.accountId}::uuid,
          ${personalAttempt.workspaceId}::uuid,
          ${personalAttempt.sessionId}::uuid,
          ${personalAttempt.attemptId}::uuid
        )
      )`
    : sql`false`;
  const personal = viewer
    ? and(
        eq(schema.documents.authorityKind, "personal"),
        eq(schema.documents.authoritySubjectId, viewer),
        access?.agentOnly
          ? (or(
              and(
                isNull(schema.documents.authorityId),
                eq(schema.documents.authorityWorkspaceId, workspaceId),
              ),
              and(isNotNull(schema.documents.authorityId), authorizedPersonal),
            ) ?? authorizedPersonal)
          : (or(
              eq(schema.documents.authorityWorkspaceId, workspaceId),
              isNull(schema.documents.authorityWorkspaceId),
            ) ?? eq(schema.documents.authorityWorkspaceId, workspaceId)),
      )
    : undefined;
  const authority = viewer
    ? (or(organization, workspace, personal) ?? organization)
    : (or(organization, workspace) ?? organization);
  const viewerSql = viewer ? sql`${viewer}` : sql`NULL::text`;
  const providerAuthorization = sql`google_drive_file_authorized(
    ${schema.documents.accountId},
    ${workspaceId}::uuid,
    ${viewerSql},
    ${schema.documents.fileId}
  )`;
  if (access?.agentOnly) {
    return [eq(schema.documents.agentAccess, true), authority, providerAuthorization];
  }
  return [authority, providerAuthorization];
}

export function documentMatchesAccess(
  document: Pick<
    DocumentAccessRecord,
    | "id"
    | "authorityId"
    | "authorityKind"
    | "authorityWorkspaceId"
    | "authoritySubjectId"
    | "agentAccess"
  >,
  workspaceId: string,
  access: DocumentAccessFilter | undefined,
): boolean {
  if (access?.agentOnly) {
    return (
      document.agentAccess &&
      (document.authorityKind !== "personal" || document.authorityId === null) &&
      canViewDocument(document, access.viewerSubjectId, workspaceId)
    );
  }
  return canViewDocument(document, access?.viewerSubjectId, workspaceId);
}

function canonicalDocumentAuthoritySubject(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const subjectId = cleanString(value);
  if (!subjectId || subjectId !== value) return undefined;
  if (new TextEncoder().encode(subjectId).byteLength > DOCUMENT_AUTHORITY_SUBJECT_MAX_BYTES) {
    return undefined;
  }
  return subjectId;
}

/**
 * Whether a single already-fetched document is readable in this workspace.
 *
 * Keep this compatibility predicate as strict as SQL/RLS: legacy personal
 * authority remains origin-workspace anchored while activated personal
 * authority has a null workspace and follows the exact owner within the org.
 */
export function canViewDocument(
  document: Pick<DocumentAccessRecord, "authorityKind" | "authoritySubjectId"> & {
    authorityWorkspaceId?: string | null | undefined;
  },
  viewerSubjectId: string | null | undefined,
  workspaceId?: string | null | undefined,
): boolean {
  if (document.authorityKind === "organization") {
    return document.authorityWorkspaceId === null && document.authoritySubjectId === null;
  }
  const normalizedWorkspaceId = cleanString(workspaceId ?? null);
  if (!normalizedWorkspaceId) {
    return false;
  }
  if (document.authorityKind === "workspace") {
    return (
      document.authorityWorkspaceId === normalizedWorkspaceId &&
      document.authoritySubjectId === null
    );
  }
  if (document.authorityKind === "personal") {
    const authoritySubjectId = canonicalDocumentAuthoritySubject(document.authoritySubjectId);
    const viewer = canonicalDocumentAuthoritySubject(viewerSubjectId);
    return (
      !!authoritySubjectId &&
      authoritySubjectId === viewer &&
      (document.authorityWorkspaceId === null ||
        document.authorityWorkspaceId === normalizedWorkspaceId)
    );
  }
  return false;
}

type DocumentAccessRecord = {
  id: string;
  authorityId: string | null;
  authorityKind: string;
  authorityWorkspaceId: string | null;
  authoritySubjectId: string | null;
  agentAccess: boolean;
};
