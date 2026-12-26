import {
  ArtifactExportFormat as EditableArtifactExportFormat,
  type AccessGrant,
} from "@opengeni/contracts";
import {
  EDITABLE_ARTIFACT_IMPORT_FORMULA_CELL_MAX_CHARACTERS,
  EDITABLE_ARTIFACT_IMPORT_FORMULA_MAX_CELLS,
  EDITABLE_ARTIFACT_KERNEL_VERSION_MAX_BYTES,
} from "@opengeni/contracts/editable-artifacts";
import {
  EDITABLE_ARTIFACT_READ_BATCH_LIMIT,
  EditableArtifactCompatibilityError,
  EditableArtifactDurableExportError,
  EditableArtifactDomainError,
  EditableArtifactOfficeImportError,
  editableArtifactClientTransactionId,
  editableArtifactId,
  editableArtifactReplicaId,
  editableArtifactScope,
  hasPermission,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  externalActorContinuationForAuthorization,
  requirePermission,
  requireSessionAuthorization,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  type AccessDeps,
  type EditableArtifact,
  type EditableArtifactActor,
  type EditableArtifactApplicationPort,
  type EditableArtifactDurableExportService,
  type EditableArtifactMaterializationDownload,
  type EditableArtifactMaterializationJob,
  type EditableArtifactOfficeImportPort,
  type EditableArtifactPinnedVersion,
  type EditableArtifactModality,
} from "@opengeni/core";
import {
  archiveEditableArtifact,
  EditableArtifactArchiveForbiddenError,
  hasEditableArtifactSessionLink,
  listEditableArtifactIdsForSession,
} from "@opengeni/db";
import type { Context, Hono } from "hono";
import { z } from "zod";

import { ApiHttpError } from "../http/api-error";
import { USER_CONTENT_SECURITY_HEADERS } from "../http/user-content";
import { withAccessGrantSessionRlsContext } from "../access-grant-rls";
import {
  editableArtifactAudienceViewer,
  EditableArtifactAudienceRefusedError,
  postgresEditableArtifactAudiences,
  projectEditableArtifactAudience,
  type EditableArtifactAudiencePort,
} from "../editable-artifact-audience";
import {
  EditableArtifactAudienceOwnerRequiredError,
  EditableArtifactPersistenceError,
  type PersistedEditableArtifactAudience,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";

export const EDITABLE_ARTIFACT_HTTP_REQUEST_MAX_BYTES = 4 * 1024;
export const EDITABLE_ARTIFACT_EXPORT_REQUEST_MAX_BYTES = 260 * 1024;
export const EDITABLE_ARTIFACT_LIVE_TICKET_REQUEST_MAX_BYTES =
  EDITABLE_ARTIFACT_HTTP_REQUEST_MAX_BYTES;

const portableId = /^[0-9a-f]+$/;
const liveTicketToken = /^[A-Za-z0-9._~-]+$/;
/** The audience change only reads the artifact; it never writes as a replica. */
const AUDIENCE_READ_REPLICA_ID = "0000000000000001";

const ArtifactId = z
  .string()
  .length(32)
  .regex(portableId)
  .refine((value) => !/^0+$/.test(value));
const ReplicaId = z
  .string()
  .length(16)
  .regex(portableId)
  .refine((value) => !/^0+$/.test(value));
const BoundedIdentity = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value.trim() === value);
const PositiveProtocolVersion = z.number().int().positive().max(2_147_483_647);
const PositiveModelSchemaVersion = z.number().int().positive().max(65_535);
const VersionName = z
  .string()
  .min(1)
  .refine(
    (value) =>
      utf8ByteLength(value) <= EDITABLE_ARTIFACT_KERNEL_VERSION_MAX_BYTES &&
      value.trim() === value &&
      isWellFormedPersistedText(value),
  );
const AttemptId = z.string().uuid();
const SessionId = z.string().uuid();
const AttemptGeneration = z.number().int().positive().max(2_147_483_647);
/** Who can open it: only its owner ("private", Only me), or the workspace. */
const Visibility = z.enum(["private", "workspace"]);
const ListEditableArtifactsQuery = z
  .object({
    sourceSessionId: SessionId,
    replicaId: ReplicaId,
  })
  .strict();

const MintEditableArtifactLiveTicketRequest = z
  .object({
    sourceSessionId: SessionId.optional(),
    replicaId: ReplicaId,
    modality: z.enum(["document", "spreadsheet", "presentation"]),
    liveProtocolVersion: PositiveProtocolVersion,
    kernelVersion: VersionName,
    modelSchemaVersion: PositiveModelSchemaVersion,
    snapshotVersion: PositiveProtocolVersion,
    commandProtocolVersion: PositiveProtocolVersion,
    committedTransactionProtocolVersion: PositiveProtocolVersion,
  })
  .strict();

const CreateEditableArtifactRequest = z
  .object({
    replicaId: ReplicaId,
    idempotencyKey: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9._:-]+$/u),
    modality: z.enum(["document", "spreadsheet", "presentation"]),
    title: z.string().refine(isValidArtifactTitle),
    visibility: Visibility.optional(),
  })
  .strict();

const ImportEditableArtifactRequest = z
  .object({
    replicaId: ReplicaId,
    idempotencyKey: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9._:-]+$/u),
    modality: z.enum(["document", "spreadsheet", "presentation"]),
    title: z.string().refine(isValidArtifactTitle),
    sourceFileId: z
      .string()
      .uuid()
      .refine((value) => value === value.toLowerCase()),
    visibility: Visibility.optional(),
  })
  .strict();

const UpdateEditableArtifactVisibilityRequest = z.object({ visibility: Visibility }).strict();

const PinEditableArtifactVersionRequest = z
  .object({
    replicaId: ReplicaId,
    idempotencyKey: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9._:-]+$/u),
    name: z
      .string()
      .refine(
        (value) =>
          value.trim() === value &&
          !/[\u0000-\u001f\u007f]/u.test(value) &&
          utf8ByteLength(value) >= 1 &&
          utf8ByteLength(value) <= 256 &&
          isWellFormedPersistedText(value),
      ),
  })
  .strict();

const EnqueueEditableArtifactMaterializationRequest = z
  .object({
    replicaId: ReplicaId,
    idempotencyKey: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9._:-]+$/u),
    versionId: ArtifactId,
    format: z.enum(["xlsx", "pptx", "docx", "pdf", "png", "webp"]),
    options: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const MintEditableArtifactLiveTicketResult = z
  .object({
    artifactId: ArtifactId,
    modality: z.enum(["document", "spreadsheet", "presentation"]),
    replicaId: ReplicaId,
    token: z.string().min(1).max(4_096).regex(liveTicketToken),
    expiresAt: z.string().datetime({ offset: true }),
    protocolVersion: PositiveProtocolVersion,
  })
  .strict();

const ImportFormulaCells = z
  .object({
    cells: z
      .array(z.string().min(1).max(EDITABLE_ARTIFACT_IMPORT_FORMULA_CELL_MAX_CHARACTERS))
      .max(EDITABLE_ARTIFACT_IMPORT_FORMULA_MAX_CELLS)
      .readonly(),
    more: z.number().int().nonnegative(),
  })
  .strict();

const EditableArtifactResult = z
  .object({
    id: ArtifactId,
    modality: z.enum(["document", "spreadsheet", "presentation"]),
    title: z.string().min(1).max(512),
    lifecycle: z.enum(["active", "archived"]),
    headSequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    stateHash: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
    visibility: Visibility,
    /** The viewer owns it, so they can share it or limit it to themselves. */
    ownedByViewer: z.boolean(),
    /**
     * File formats a download of this artifact can produce on this
     * deployment. Empty when it can't be downloaded; absent from older servers.
     */
    exportFormats: z.array(EditableArtifactExportFormat).max(6).optional(),
    /** Kinds of content the Office import left out; absent when none. */
    importLeftOut: z.array(z.string().min(1).max(64)).min(1).max(32).optional(),
    /** Cells this copy holds differently from the file; absent when none. */
    importFormulaValues: z
      .object({
        saved: ImportFormulaCells,
        empty: ImportFormulaCells,
        dates: ImportFormulaCells.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const EditableArtifactListResult = z
  .object({ artifacts: z.array(EditableArtifactResult).max(64) })
  .strict();

const PinnedVersionResult = z
  .object({
    id: ArtifactId,
    artifactId: ArtifactId,
    modality: z.enum(["document", "spreadsheet", "presentation"]),
    snapshotId: ArtifactId,
    headSequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    causalFrontier: z
      .array(
        z
          .object({
            replicaId: ReplicaId,
            counter: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
          })
          .strict(),
      )
      .nullable(),
    nativeRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
    stateHash: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
    name: z.string().min(1),
    pinned: z.literal(true),
    createdAt: z.string().datetime({ offset: true }),
    replayed: z.boolean(),
  })
  .strict();

const MaterializationResult = z
  .object({
    id: ArtifactId,
    byteSize: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    contentHash: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
    mimeType: z.enum([
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/pdf",
      "image/png",
      "image/webp",
    ]),
    verifiedAt: z.string().datetime({ offset: true }),
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();

const MaterializationJobResult = z
  .object({
    id: ArtifactId,
    artifactId: ArtifactId,
    versionId: ArtifactId,
    inputSnapshotId: ArtifactId,
    targetHeadSequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    stateHash: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
    format: z.enum(["xlsx", "pptx", "docx", "pdf", "png", "webp"]),
    state: z.enum(["pending", "running", "succeeded", "failed"]),
    attemptCount: z.number().int().nonnegative().max(1_000),
    errorCode: z.string().min(1).max(256).nullable(),
    createdAt: z.string().datetime({ offset: true }),
    startedAt: z.string().datetime({ offset: true }).nullable(),
    completedAt: z.string().datetime({ offset: true }).nullable(),
    result: MaterializationResult.nullable(),
    replayed: z.boolean().optional(),
  })
  .strict();

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function isWellFormedPersistedText(value: string): boolean {
  if (value.includes("\0")) return false;
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!Number.isFinite(next) || next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function isValidArtifactTitle(value: string): boolean {
  const bytes = utf8ByteLength(value);
  return bytes >= 1 && bytes <= 512 && value.trim() === value && isWellFormedPersistedText(value);
}

export type EditableArtifactRouteScope = Readonly<{
  accountId: string;
  workspaceId: string;
}>;

export type EditableArtifactRouteActor = EditableArtifactActor;

export type MintEditableArtifactLiveTicketOutput = Readonly<{
  artifactId: string;
  modality: EditableArtifactModality;
  replicaId: string;
  token: string;
  expiresAt: string;
  protocolVersion: number;
}>;

export type EditableArtifactRouteDependencies = AccessDeps &
  Readonly<{
    editableArtifacts?: EditableArtifactApplicationPort;
    editableArtifactExports?: EditableArtifactDurableExportService;
    editableArtifactOfficeImports?: EditableArtifactOfficeImportPort;
    /** Test/embedding seam; returned ids are still authorized one by one. */
    editableArtifactSessionArtifactIds?: (
      scope: EditableArtifactRouteScope,
      sourceSessionId: string,
      limit: number,
    ) => Promise<readonly string[]>;
    /** Test/embedding seam for audiences; production reads and writes Postgres. */
    editableArtifactAudiences?: EditableArtifactAudiencePort;
    /** Draws an artifact card's picture (the native kernel's agent application in production). */
    editableArtifactAgent?: EditableArtifactPreviewPort;
  }>;

/** The first page, slide or sheet of an artifact's current head, as SVG. */
export type EditableArtifactPreviewPort = Readonly<{
  preview(
    input: Readonly<{
      scope: EditableArtifactRouteScope;
      actor: EditableArtifactRouteActor;
      artifactId: ReturnType<typeof editableArtifactId>;
      knownTag?: string | undefined;
    }>,
  ): Promise<Readonly<{ tag: string; svg: string | null }>>;
}>;

/** A card picture is a plain read: a caller that names no replica reads as this one. */
const EDITABLE_ARTIFACT_PREVIEW_REPLICA_ID = "0000000000000001";

/** The tags an `If-None-Match` header names (weak or strong), unquoted. */
function requestedPreviewTags(header: string | undefined): string[] {
  if (!header) return [];
  return header
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""))
    .filter((tag) => tag.length > 2 && tag.startsWith('"') && tag.endsWith('"'))
    .map((tag) => tag.slice(1, -1))
    .slice(0, 8);
}

/** The picture holds only shapes and text; as a document it may load and run nothing. */
const EDITABLE_ARTIFACT_PREVIEW_HEADERS = Object.freeze({
  ...USER_CONTENT_SECURITY_HEADERS,
  "Content-Security-Policy": "default-src 'none'; sandbox",
  // Kept, but revalidated on every use: an edit shows at once, and an
  // unchanged picture costs a 304.
  "cache-control": "private, no-cache",
  "content-type": "image/svg+xml; charset=utf-8",
  vary: "Authorization, Cookie",
});

export type EditableArtifactApplicationErrorCode =
  | "not_found"
  | "forbidden"
  | "conflict"
  | "unsupported_protocol"
  | "limit_exceeded"
  | "unavailable";

/** A bounded, deliberate failure emitted by the injected application boundary. */
export class EditableArtifactApplicationError extends Error {
  constructor(readonly code: EditableArtifactApplicationErrorCode) {
    super(code);
    this.name = "EditableArtifactApplicationError";
  }
}

export function registerEditableArtifactRoutes(
  app: Hono,
  deps: EditableArtifactRouteDependencies,
): void {
  const collection = "/v1/workspaces/:workspaceId/editable-artifacts";
  const item = `${collection}/:artifactId`;
  const audiences = deps.editableArtifactAudiences ?? postgresEditableArtifactAudiences(deps);
  /** Each artifact with who can open it, as this caller sees it. */
  const projectWithAudiences = async (
    grant: AccessGrant,
    scope: EditableArtifactRouteScope,
    artifacts: readonly EditableArtifact[],
  ): Promise<z.infer<typeof EditableArtifactResult>[]> => {
    const stored = await audiences.read(
      scope,
      artifacts.map((artifact) => artifact.id),
    );
    const viewer = editableArtifactAudienceViewer(grant);
    return artifacts.map((artifact) =>
      projectArtifact(
        artifact,
        scope,
        projectEditableArtifactAudience(stored.get(artifact.id), viewer),
        editableArtifactExportFormats(deps, artifact),
      ),
    );
  };

  app.get(collection, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:read");
    const query = ListEditableArtifactsQuery.safeParse({
      sourceSessionId: context.req.query("sourceSessionId"),
      replicaId: context.req.query("replicaId"),
    });
    if (!query.success) {
      throw new ApiHttpError(422, {
        code: "validation_failed",
        message: "Invalid editable artifact list query.",
      });
    }
    await authorizeSourceSession(deps, grant, query.data.sourceSessionId);
    const scope = editableArtifactScope({ accountId: grant.accountId, workspaceId });
    const actor = editableArtifactActorForGrant(grant, query.data.replicaId);
    const candidateIds = await (deps.editableArtifactSessionArtifactIds
      ? deps.editableArtifactSessionArtifactIds(scope, query.data.sourceSessionId, 64)
      : listEditableArtifactIdsForSession(deps.db, scope, query.data.sourceSessionId, 64));
    const artifactIds = normalizeArtifactIdList(candidateIds);
    const application = requireEditableArtifactApplication(deps);
    const readable: EditableArtifact[] = [];
    for (
      let offset = 0;
      offset < artifactIds.length;
      offset += EDITABLE_ARTIFACT_READ_BATCH_LIMIT
    ) {
      const batch = artifactIds.slice(offset, offset + EDITABLE_ARTIFACT_READ_BATCH_LIMIT);
      let outcomes: readonly PromiseSettledResult<EditableArtifact>[] | null = null;
      if (application.readArtifacts) {
        try {
          outcomes = await application.readArtifacts({
            scope,
            actor,
            artifactIds: batch.map(editableArtifactId),
          });
          if (outcomes.length !== batch.length) {
            throw new Error("Artifact application returned mismatched batch results");
          }
        } catch (error) {
          throw editableArtifactHttpError(error);
        }
      }
      for (const [index, artifactId] of batch.entries()) {
        try {
          const outcome = outcomes?.[index];
          if (outcome?.status === "rejected") throw outcome.reason;
          const artifact = outcome
            ? outcome.value
            : await application.readArtifact({
                scope,
                actor,
                artifactId: editableArtifactId(artifactId),
              });
          readable.push(artifact);
        } catch (error) {
          if (isInvisibleListCandidate(error)) continue;
          throw editableArtifactHttpError(error);
        }
      }
    }
    const result = EditableArtifactListResult.parse({
      artifacts: await projectWithAudiences(grant, scope, readable),
    });
    context.header("cache-control", "private, no-store");
    return context.json(result, 200);
  });

  app.post(collection, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:publish");
    const body = await parseBoundedCreateRequest(context);
    const application = requireEditableArtifactApplication(deps);
    const scope = editableArtifactScope({
      accountId: grant.accountId,
      workspaceId,
    });
    const actor = editableArtifactActorForGrant(grant, body.replicaId);
    let artifact: EditableArtifact;
    try {
      const audience = await audiences.resolveNew(grant, { requested: body.visibility })({
        modality: body.modality as EditableArtifactModality,
        sourcePrivate: false,
      });
      artifact = await application.createArtifact({
        scope,
        actor,
        idempotencyKey: editableArtifactClientTransactionId(body.idempotencyKey),
        modality: body.modality as EditableArtifactModality,
        title: body.title,
        audience,
        signal: context.req.raw.signal,
      });
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      throw editableArtifactHttpError(error);
    }
    const [result] = await projectWithAudiences(grant, scope, [artifact]);
    context.header("cache-control", "private, no-store");
    return context.json(result, 201);
  });

  app.post(`${collection}/imports`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:publish");
    if (!hasPermission(grant.permissions, "files:read")) {
      throw applicationHttpError("forbidden");
    }
    const body = await parseBoundedImportRequest(context);
    const scope = editableArtifactScope({ accountId: grant.accountId, workspaceId });
    const actor = editableArtifactActorForGrant(grant, body.replicaId);
    try {
      const prepared = await requireEditableArtifactOfficeImports(deps).prepare({
        scope,
        actor,
        fileId: body.sourceFileId,
        modality: body.modality,
        signal: context.req.raw.signal,
      });
      const audience = await audiences.resolveNew(grant, { requested: body.visibility })({
        modality: body.modality,
        sourcePrivate: prepared.sourcePrivate === true,
      });
      const artifact = await requireEditableArtifactApplication(deps).importArtifact({
        scope,
        actor,
        idempotencyKey: editableArtifactClientTransactionId(body.idempotencyKey),
        modality: body.modality,
        title: body.title,
        originalImport: prepared.originalImport,
        snapshot: prepared.snapshot,
        audience,
        signal: context.req.raw.signal,
      });
      context.header("cache-control", "private, no-store");
      const [result] = await projectWithAudiences(grant, scope, [artifact]);
      return context.json(result, 201);
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      if (error instanceof EditableArtifactOfficeImportError) {
        if (error.code === "busy" || error.code === "interrupted") {
          throw new ApiHttpError(503, {
            code: "upstream_unavailable",
            message: error.reason ?? "The file could not be imported right now. Try again.",
            retryable: true,
            outcomeUnknown: false,
            details: { retryAfterSeconds: 5 },
          });
        }
        throw new ApiHttpError(error.code === "source_changed" ? 409 : 422, {
          code: error.code === "source_changed" ? "conflict" : "validation_failed",
          message:
            error.code === "source_changed"
              ? "The workspace file changed during import."
              : `The workspace file cannot be imported as this artifact modality.${
                  error.reason ? ` Reason: ${error.reason}` : ""
                }`,
        });
      }
      throw editableArtifactHttpError(error);
    }
  });

  app.get(item, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:read");
    const artifactId = editableArtifactId(parseArtifactId(context.req.param("artifactId")));
    const actor = editableArtifactActorForGrant(grant, context.req.query("replicaId") ?? "");
    const scope = editableArtifactScope({
      accountId: grant.accountId,
      workspaceId,
    });
    let artifact: EditableArtifact;
    try {
      artifact = await requireEditableArtifactApplication(deps).readArtifact({
        scope,
        actor,
        artifactId,
      });
    } catch (error) {
      throw editableArtifactHttpError(error);
    }
    // A deleted (archived) artifact no longer opens.
    if (artifact.lifecycle !== "active") throw applicationHttpError("not_found");
    context.header("cache-control", "private, no-store");
    const [result] = await projectWithAudiences(grant, scope, [artifact]);
    return context.json(result, 200);
  });

  // The card picture: its first page, slide or sheet. A read like opening it,
  // revalidated by state: the ETag is the head's state hash and the drawing's
  // version, checked before anything is reconstructed.
  app.get(`${item}/preview`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:read");
    const artifactId = editableArtifactId(parseArtifactId(context.req.param("artifactId")));
    const actor = editableArtifactActorForGrant(
      grant,
      context.req.query("replicaId") || EDITABLE_ARTIFACT_PREVIEW_REPLICA_ID,
    );
    const scope = editableArtifactScope({ accountId: grant.accountId, workspaceId });
    if (!deps.editableArtifactAgent)
      throw editableArtifactHttpError(new EditableArtifactApplicationError("unavailable"));
    // One revalidation per request: the first tag named is the one checked.
    const knownTag = requestedPreviewTags(context.req.header("if-none-match"))[0];
    let preview: Awaited<ReturnType<EditableArtifactPreviewPort["preview"]>>;
    try {
      preview = await deps.editableArtifactAgent.preview({ scope, actor, artifactId, knownTag });
    } catch (error) {
      throw editableArtifactHttpError(error);
    }
    const headers = { ...EDITABLE_ARTIFACT_PREVIEW_HEADERS, etag: `"${preview.tag}"` };
    if (preview.svg === null) return new Response(null, { status: 304, headers });
    return new Response(preview.svg, { status: 200, headers });
  });

  // Who can open it: the whole workspace, or only its owner. Only the owner
  // changes it, from the app, like a chat's, a Site's or a file's audience.
  app.put(`${item}/visibility`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:publish");
    const artifactId = editableArtifactId(parseArtifactId(context.req.param("artifactId")));
    const body = UpdateEditableArtifactVisibilityRequest.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!body.success) {
      throw new ApiHttpError(422, {
        code: "validation_failed",
        message: "Choose who can open it: private or workspace.",
      });
    }
    const scope = editableArtifactScope({ accountId: grant.accountId, workspaceId });
    const application = requireEditableArtifactApplication(deps);
    const read = async () => {
      try {
        return await application.readArtifact({
          scope,
          actor: editableArtifactActorForGrant(grant, AUDIENCE_READ_REPLICA_ID),
          artifactId,
        });
      } catch (error) {
        // Someone else's Only me artifact reads exactly like a missing one.
        if (isInvisibleListCandidate(error)) throw applicationHttpError("not_found");
        throw editableArtifactHttpError(error);
      }
    };
    const artifact = await read();
    if (artifact.lifecycle !== "active") throw applicationHttpError("not_found");
    let changed: PersistedEditableArtifactAudience;
    try {
      changed = await audiences.change(grant, {
        artifactId,
        modality: artifact.modality,
        requested: body.data.visibility,
      });
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      if (
        error instanceof EditableArtifactAudienceOwnerRequiredError ||
        error instanceof EditableArtifactAudienceRefusedError
      ) {
        throw new ApiHttpError(403, { code: "forbidden", message: error.message });
      }
      if (error instanceof EditableArtifactPersistenceError && error.code === "not_found") {
        throw applicationHttpError("not_found");
      }
      if (error instanceof EditableArtifactPersistenceError && error.code === "conflict") {
        throw applicationHttpError("conflict");
      }
      throw error;
    }
    context.header("cache-control", "private, no-store");
    return context.json(
      projectArtifact(
        artifact,
        scope,
        projectEditableArtifactAudience(changed, editableArtifactAudienceViewer(grant)),
        editableArtifactExportFormats(deps, artifact),
      ),
      200,
    );
  });

  // Archive (the app's Delete): it leaves the Artifacts list and no longer
  // opens or takes edits. One-way; archiving again returns it unchanged.
  app.post(`${item}/archive`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:publish");
    const artifactId = editableArtifactId(parseArtifactId(context.req.param("artifactId")));
    const scope = editableArtifactScope({ accountId: grant.accountId, workspaceId });
    const actor = editableArtifactActorForGrant(grant, AUDIENCE_READ_REPLICA_ID);
    try {
      await archiveEditableArtifact(deps.db, scope, { artifactId, actor });
    } catch (error) {
      if (error instanceof EditableArtifactArchiveForbiddenError)
        throw new ApiHttpError(403, { code: "forbidden", message: error.message });
      if (error instanceof EditableArtifactPersistenceError && error.code === "not_found")
        throw applicationHttpError("not_found");
      throw error;
    }
    let artifact: EditableArtifact;
    try {
      artifact = await requireEditableArtifactApplication(deps).readArtifact({
        scope,
        actor,
        artifactId,
      });
    } catch (error) {
      throw editableArtifactHttpError(error);
    }
    context.header("cache-control", "private, no-store");
    const [result] = await projectWithAudiences(grant, scope, [artifact]);
    return context.json(result, 200);
  });

  app.post(`${item}/live-ticket`, async (context) => {
    const workspaceId = context.req.param("workspaceId");

    // Workspace authentication precedes path/body parsing. Exact artifact
    // permission is intentionally enforced inside the injected application.
    const authorization = await requireAccessGrantAuthorization(
      context,
      deps,
      workspaceId,
      "artifacts:read",
    );
    const grant = authorization.grant;
    const artifactId = editableArtifactId(parseArtifactId(context.req.param("artifactId")));
    const body = await parseBoundedTicketRequest(context);
    const actor = editableArtifactActorForGrant(grant, body.replicaId);
    const scope = editableArtifactScope({
      accountId: grant.accountId,
      workspaceId,
    });
    if (body.sourceSessionId) {
      requirePermission(grant, "sessions:read");
      await withAccessGrantSessionRlsContext(deps, grant, async () => {
        await authorizeSourceSession(deps, grant, body.sourceSessionId!);
        if (
          !(await hasEditableArtifactSessionLink(deps.db, scope, body.sourceSessionId!, artifactId))
        ) {
          throw applicationHttpError("not_found");
        }
      });
    }
    const externalContinuation = externalActorContinuationForAuthorization(authorization);

    let rawTicket: MintEditableArtifactLiveTicketOutput;
    try {
      rawTicket = await requireEditableArtifactApplication(deps).mintLiveTicket({
        scope,
        actor,
        artifactId,
        modality: body.modality,
        liveProtocolVersion: body.liveProtocolVersion,
        kernelVersion: body.kernelVersion,
        modelSchemaVersion: body.modelSchemaVersion,
        snapshotVersion: body.snapshotVersion,
        commandProtocolVersion: body.commandProtocolVersion,
        committedTransactionProtocolVersion: body.committedTransactionProtocolVersion,
        allowEdit: hasPermission(grant.permissions, "artifacts:publish"),
        ...(body.sourceSessionId
          ? {
              sourceSessionAuthority: {
                sessionId: body.sourceSessionId,
                grant: {
                  accountId: grant.accountId,
                  workspaceId: grant.workspaceId,
                  subjectId: grant.subjectId,
                  ...(grant.principalKind ? { principalKind: grant.principalKind } : {}),
                  ...(grant.metadata
                    ? {
                        metadata: Object.fromEntries(
                          Object.entries(grant.metadata).filter(([key]) =>
                            [
                              "externalActor",
                              "delegated",
                              "sessionId",
                              "turnId",
                              "attemptId",
                              "executionGeneration",
                            ].includes(key),
                          ),
                        ),
                      }
                    : {}),
                  // Bind only editor capabilities, not a broad delegated wildcard.
                  permissions: [
                    "sessions:read",
                    "artifacts:read",
                    ...(hasPermission(grant.permissions, "artifacts:publish")
                      ? ["artifacts:publish" as const]
                      : []),
                  ],
                },
                ...(externalContinuation ? { externalContinuation } : {}),
              },
            }
          : {}),
      });
    } catch (error) {
      throw editableArtifactHttpError(error);
    }

    const parsedTicket = MintEditableArtifactLiveTicketResult.safeParse(rawTicket);
    if (
      !parsedTicket.success ||
      parsedTicket.data.artifactId !== artifactId ||
      parsedTicket.data.replicaId !== actor.replicaId ||
      parsedTicket.data.protocolVersion !== body.liveProtocolVersion ||
      Date.parse(parsedTicket.data.expiresAt) <= Date.now()
    ) {
      throw new Error("Editable artifact application returned an invalid live ticket");
    }

    context.header("cache-control", "private, no-store");
    return context.json(parsedTicket.data, 201);
  });

  app.post(`${item}/versions`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:read");
    const artifactId = editableArtifactId(parseArtifactId(context.req.param("artifactId")));
    const body = await parseBoundedVersionRequest(context);
    const scope = editableArtifactScope({ accountId: grant.accountId, workspaceId });
    const actor = editableArtifactActorForGrant(grant, body.replicaId);
    await requireActiveArtifact(deps, { scope, actor, artifactId });
    try {
      const result = await requireEditableArtifactExports(deps).pinVersion({
        scope,
        actor,
        artifactId,
        idempotencyKey: body.idempotencyKey,
        name: body.name,
        signal: context.req.raw.signal,
      });
      context.header("cache-control", "private, no-store");
      return context.json(
        projectPinnedVersion(result.version, scope, artifactId, result.replayed),
        201,
      );
    } catch (error) {
      throw editableArtifactHttpError(error);
    }
  });

  app.post(`${item}/materializations`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:read");
    const artifactId = editableArtifactId(parseArtifactId(context.req.param("artifactId")));
    const body = await parseBoundedMaterializationRequest(context);
    const scope = editableArtifactScope({ accountId: grant.accountId, workspaceId });
    const actor = editableArtifactActorForGrant(grant, body.replicaId);
    await requireActiveArtifact(deps, { scope, actor, artifactId });
    // Without a materializer workload the job would stay queued forever.
    if (!deps.settings.artifactMaterializerDeployed) {
      throw new ApiHttpError(503, {
        code: "upstream_unavailable",
        message: "File export is not available on this deployment.",
        retryable: false,
      });
    }
    try {
      const result = await requireEditableArtifactExports(deps).enqueueMaterialization({
        scope,
        actor,
        artifactId,
        idempotencyKey: body.idempotencyKey,
        versionId: body.versionId,
        format: body.format,
        ...(body.options ? { options: body.options } : {}),
      });
      context.header("cache-control", "private, no-store");
      return context.json(
        projectMaterializationJob(result.job, scope, artifactId, result.replayed),
        201,
      );
    } catch (error) {
      throw editableArtifactHttpError(error);
    }
  });

  app.get(`${item}/materializations/:jobId`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:read");
    const artifactId = editableArtifactId(parseArtifactId(context.req.param("artifactId")));
    const jobId = parseArtifactId(context.req.param("jobId"));
    const actor = editableArtifactActorForGrant(grant, context.req.query("replicaId") ?? "");
    const scope = editableArtifactScope({ accountId: grant.accountId, workspaceId });
    await requireActiveArtifact(deps, { scope, actor, artifactId });
    try {
      const job = await requireEditableArtifactExports(deps).getMaterialization({
        scope,
        actor,
        artifactId,
        jobId,
      });
      context.header("cache-control", "private, no-store");
      return context.json(projectMaterializationJob(job, scope, artifactId), 200);
    } catch (error) {
      throw editableArtifactHttpError(error);
    }
  });

  app.get(`${item}/materializations/:jobId/download`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:read");
    const artifactId = editableArtifactId(parseArtifactId(context.req.param("artifactId")));
    const jobId = parseArtifactId(context.req.param("jobId"));
    const actor = editableArtifactActorForGrant(grant, context.req.query("replicaId") ?? "");
    const scope = editableArtifactScope({ accountId: grant.accountId, workspaceId });
    await requireActiveArtifact(deps, { scope, actor, artifactId });
    let download: EditableArtifactMaterializationDownload;
    try {
      download = await requireEditableArtifactExports(deps).openMaterializationDownload({
        scope,
        actor,
        artifactId,
        jobId,
        signal: context.req.raw.signal,
      });
    } catch (error) {
      throw editableArtifactHttpError(error);
    }
    const stream = materializationDownloadStream(download, context.req.raw.signal);
    return new Response(stream, {
      status: 200,
      headers: {
        "cache-control": "private, no-store",
        "content-disposition": `attachment; filename="artifact-${artifactId}.${download.format}"`,
        "content-length": String(download.byteSize),
        "content-type": download.mimeType,
        etag: `"${download.contentHash}"`,
        ...USER_CONTENT_SECURITY_HEADERS,
      },
    });
  });
}

async function authorizeSourceSession(
  deps: EditableArtifactRouteDependencies,
  grant: AccessGrant,
  sessionId: string,
): Promise<void> {
  try {
    await requireSessionAuthorization(deps, grant, {
      sessionId,
      operation: "session.read",
      surface: "http",
    });
  } catch (error) {
    if (error instanceof SessionAuthorizationDeniedError) {
      throw new ApiHttpError(404, {
        code: "not_found",
        message: "Session not found.",
      });
    }
    if (error instanceof SessionAuthorizationUnavailableError) {
      throw new ApiHttpError(503, {
        code: "upstream_unavailable",
        message: "Session authorization is temporarily unavailable.",
        retryable: true,
      });
    }
    throw error;
  }
}

function requireEditableArtifactApplication(
  deps: EditableArtifactRouteDependencies,
): EditableArtifactApplicationPort {
  if (!deps.editableArtifacts) {
    throw editableArtifactHttpError(new EditableArtifactApplicationError("unavailable"));
  }
  return deps.editableArtifacts;
}

// A deleted (archived) artifact reads as missing, so it can't be exported either.
async function requireActiveArtifact(
  deps: EditableArtifactRouteDependencies,
  input: Parameters<EditableArtifactApplicationPort["readArtifact"]>[0],
): Promise<void> {
  let artifact: EditableArtifact;
  try {
    artifact = await requireEditableArtifactApplication(deps).readArtifact(input);
  } catch (error) {
    throw editableArtifactHttpError(error);
  }
  if (artifact.lifecycle !== "active") throw applicationHttpError("not_found");
}

function requireEditableArtifactExports(
  deps: EditableArtifactRouteDependencies,
): EditableArtifactDurableExportService {
  if (!deps.editableArtifactExports) {
    throw editableArtifactHttpError(new EditableArtifactApplicationError("unavailable"));
  }
  return deps.editableArtifactExports;
}

/**
 * What a download of this artifact can produce here: nothing when this
 * deployment has no materializer or the artifact is archived, otherwise the
 * formats the verified materializer serves for its type. Undefined when a
 * custom export profile only decides per request.
 */
export function editableArtifactExportFormats(
  deps: EditableArtifactRouteDependencies,
  artifact: Pick<EditableArtifact, "modality" | "lifecycle">,
): readonly EditableArtifactExportFormat[] | undefined {
  if (
    artifact.lifecycle !== "active" ||
    !deps.settings.artifactMaterializerDeployed ||
    !deps.editableArtifactExports
  ) {
    return [];
  }
  return deps.editableArtifactExports.supportedFormats(artifact.modality);
}

function requireEditableArtifactOfficeImports(
  deps: EditableArtifactRouteDependencies,
): EditableArtifactOfficeImportPort {
  if (!deps.editableArtifactOfficeImports) {
    throw editableArtifactHttpError(new EditableArtifactApplicationError("unavailable"));
  }
  return deps.editableArtifactOfficeImports;
}

function projectArtifact(
  artifact: EditableArtifact,
  expectedScope: EditableArtifactRouteScope,
  audience: Readonly<{ visibility: "private" | "workspace"; ownedByViewer: boolean }>,
  exportFormats: readonly EditableArtifactExportFormat[] | undefined,
): z.infer<typeof EditableArtifactResult> {
  if (
    artifact.scope.accountId !== expectedScope.accountId ||
    artifact.scope.workspaceId !== expectedScope.workspaceId
  ) {
    throw new Error("Editable artifact application returned cross-tenant metadata");
  }
  const parsed = EditableArtifactResult.safeParse({
    id: artifact.id,
    modality: artifact.modality,
    title: artifact.title,
    lifecycle: artifact.lifecycle,
    headSequence: artifact.headSequence,
    stateHash: artifact.stateHash,
    createdAt: artifact.createdAt,
    updatedAt: artifact.updatedAt,
    visibility: audience.visibility,
    ownedByViewer: audience.ownedByViewer,
    ...(exportFormats ? { exportFormats: [...exportFormats] } : {}),
    ...(artifact.importLeftOut ? { importLeftOut: [...artifact.importLeftOut] } : {}),
    ...(artifact.importFormulaValues ? { importFormulaValues: artifact.importFormulaValues } : {}),
  });
  if (!parsed.success) throw new Error("Editable artifact application returned invalid metadata");
  return parsed.data;
}

function projectPinnedVersion(
  version: EditableArtifactPinnedVersion,
  expectedScope: EditableArtifactRouteScope,
  expectedArtifactId: string,
  replayed: boolean,
): z.infer<typeof PinnedVersionResult> {
  if (
    version.scope.accountId !== expectedScope.accountId ||
    version.scope.workspaceId !== expectedScope.workspaceId ||
    version.artifactId !== expectedArtifactId
  ) {
    throw new Error("Editable artifact export returned cross-tenant version metadata");
  }
  const parsed = PinnedVersionResult.safeParse({
    id: version.id,
    artifactId: version.artifactId,
    modality: version.modality,
    snapshotId: version.snapshotId,
    headSequence: version.headSequence,
    causalFrontier: version.causalFrontier,
    nativeRevision: version.nativeRevision,
    stateHash: version.stateHash,
    name: version.name,
    pinned: version.pinned,
    createdAt: version.createdAt,
    replayed,
  });
  if (!parsed.success)
    throw new Error("Editable artifact export returned invalid version metadata");
  return parsed.data;
}

function projectMaterializationJob(
  job: EditableArtifactMaterializationJob,
  expectedScope: EditableArtifactRouteScope,
  expectedArtifactId: string,
  replayed?: boolean,
): z.infer<typeof MaterializationJobResult> {
  if (
    job.scope.accountId !== expectedScope.accountId ||
    job.scope.workspaceId !== expectedScope.workspaceId ||
    job.artifactId !== expectedArtifactId
  ) {
    throw new Error("Editable artifact export returned cross-tenant job metadata");
  }
  const parsed = MaterializationJobResult.safeParse({
    id: job.id,
    artifactId: job.artifactId,
    versionId: job.versionId,
    inputSnapshotId: job.inputSnapshotId,
    targetHeadSequence: job.targetHeadSequence,
    stateHash: job.stateHash,
    format: job.format,
    state: job.state,
    attemptCount: job.attemptCount,
    errorCode: job.errorCode,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    result: job.result,
    ...(replayed === undefined ? {} : { replayed }),
  });
  if (!parsed.success) throw new Error("Editable artifact export returned invalid job metadata");
  return parsed.data;
}

function materializationDownloadStream(
  download: EditableArtifactMaterializationDownload,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  const iterator = download.chunks({ signal })[Symbol.asyncIterator]();
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await download.close();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (!next.done) {
          controller.enqueue(next.value);
          return;
        }
        await download.assertUnchanged(signal);
        await close();
        controller.close();
      } catch {
        await close();
        controller.error(new Error("Editable artifact materialization download failed"));
      }
    },
    async cancel() {
      try {
        await iterator.return?.();
      } finally {
        await close();
      }
    },
  });
}

export function editableArtifactActorForGrant(
  grant: AccessGrant,
  rawReplicaId: string,
): EditableArtifactRouteActor {
  const replicaId = editableArtifactReplicaId(parseReplicaId(rawReplicaId));
  const subject = BoundedIdentity.safeParse(grant.subjectId);
  if (!subject.success) throw invalidMachineAuthority("Invalid artifact actor subject");

  const attemptValues = {
    sessionId: grant.metadata?.["sessionId"],
    turnId: grant.metadata?.["turnId"],
    attemptId: grant.metadata?.["attemptId"],
    generation: grant.metadata?.["executionGeneration"],
  };
  const hasAnyAttemptClaim = Object.values(attemptValues).some((value) => value !== undefined);

  if (grant.principalKind === "human_session") {
    if (hasAnyAttemptClaim || grant.serviceInitiator || grant.serviceInitiatorContext) {
      throw invalidMachineAuthority("Human artifact authority contains machine claims");
    }
    return Object.freeze({ kind: "human", subjectId: subject.data, replicaId });
  }

  if (grant.principalKind === "agent_attempt") {
    if (grant.serviceInitiator || grant.serviceInitiatorContext) {
      throw invalidMachineAuthority("Agent artifact authority contains service claims");
    }
    const parsedAttempt = z
      .object({
        sessionId: AttemptId,
        turnId: AttemptId,
        attemptId: AttemptId,
        generation: AttemptGeneration,
      })
      .strict()
      .safeParse(attemptValues);
    if (!parsedAttempt.success) {
      throw invalidMachineAuthority("Agent artifact authority is incomplete");
    }
    return Object.freeze({
      kind: "agent",
      subjectId: subject.data,
      replicaId,
      ...parsedAttempt.data,
    });
  }

  if (grant.principalKind === "service") {
    if (hasAnyAttemptClaim || (grant.serviceInitiatorContext && !grant.serviceInitiator)) {
      throw invalidMachineAuthority("Service artifact authority contains invalid claims");
    }
    // Keep delegated service provenance distinct from database-backed API keys
    // and configured subjects with durable workspace memberships.
    return Object.freeze({
      kind: "service",
      subjectId: subject.data,
      replicaId,
      service: "delegated_service",
    });
  }

  if (grant.principalKind === "api_key" || grant.principalKind === "configured_key") {
    if (hasAnyAttemptClaim || grant.serviceInitiator || grant.serviceInitiatorContext) {
      throw invalidMachineAuthority("Key artifact authority contains machine claims");
    }
    return Object.freeze({
      kind: "service",
      subjectId: subject.data,
      replicaId,
      service: grant.principalKind,
    });
  }

  throw invalidMachineAuthority("Artifact authority has no trusted principal kind");
}

function parseArtifactId(value: string): string {
  const parsed = ArtifactId.safeParse(value);
  if (!parsed.success) {
    throw new ApiHttpError(422, {
      code: "validation_failed",
      message: "Invalid editable artifact id.",
    });
  }
  return parsed.data;
}

function normalizeArtifactIdList(value: readonly string[]): readonly string[] {
  if (!Array.isArray(value) || value.length > 64) {
    throw new Error("Editable artifact list adapter returned too many candidates");
  }
  const ids = value.map((candidate) => {
    const parsed = ArtifactId.safeParse(candidate);
    if (!parsed.success) {
      throw new Error("Editable artifact list adapter returned an invalid candidate");
    }
    return parsed.data;
  });
  if (new Set(ids).size !== ids.length) {
    throw new Error("Editable artifact list adapter returned duplicate candidates");
  }
  return ids;
}

export function isInvisibleListCandidate(error: unknown): boolean {
  return (
    (error instanceof EditableArtifactDomainError &&
      (error.code === "forbidden" || error.code === "not_found")) ||
    (error instanceof EditableArtifactApplicationError &&
      (error.code === "forbidden" || error.code === "not_found"))
  );
}

function parseReplicaId(value: string): string {
  const parsed = ReplicaId.safeParse(value);
  if (!parsed.success) {
    throw new ApiHttpError(422, {
      code: "validation_failed",
      message: "Invalid editable artifact replica id.",
    });
  }
  return parsed.data;
}

async function parseBoundedTicketRequest(
  context: Context,
): Promise<z.infer<typeof MintEditableArtifactLiveTicketRequest>> {
  const value = await readBoundedJson(
    context.req.raw,
    EDITABLE_ARTIFACT_LIVE_TICKET_REQUEST_MAX_BYTES,
  );
  const parsed = MintEditableArtifactLiveTicketRequest.safeParse(value);
  if (!parsed.success) {
    throw new ApiHttpError(422, {
      code: "validation_failed",
      message: "Invalid editable artifact live-ticket request.",
    });
  }
  return parsed.data;
}

async function parseBoundedCreateRequest(
  context: Context,
): Promise<z.infer<typeof CreateEditableArtifactRequest>> {
  const value = await readBoundedJson(context.req.raw, EDITABLE_ARTIFACT_HTTP_REQUEST_MAX_BYTES);
  const parsed = CreateEditableArtifactRequest.safeParse(value);
  if (!parsed.success) {
    throw new ApiHttpError(422, {
      code: "validation_failed",
      message: "Invalid editable artifact create request.",
    });
  }
  return parsed.data;
}

async function parseBoundedImportRequest(
  context: Context,
): Promise<z.infer<typeof ImportEditableArtifactRequest>> {
  const value = await readBoundedJson(context.req.raw, EDITABLE_ARTIFACT_HTTP_REQUEST_MAX_BYTES);
  const parsed = ImportEditableArtifactRequest.safeParse(value);
  if (!parsed.success) {
    throw new ApiHttpError(422, {
      code: "validation_failed",
      message: "Invalid editable artifact import request.",
    });
  }
  return parsed.data;
}

async function parseBoundedVersionRequest(
  context: Context,
): Promise<z.infer<typeof PinEditableArtifactVersionRequest>> {
  const value = await readBoundedJson(context.req.raw, EDITABLE_ARTIFACT_HTTP_REQUEST_MAX_BYTES);
  const parsed = PinEditableArtifactVersionRequest.safeParse(value);
  if (!parsed.success) {
    throw new ApiHttpError(422, {
      code: "validation_failed",
      message: "Invalid editable artifact version request.",
    });
  }
  return parsed.data;
}

async function parseBoundedMaterializationRequest(
  context: Context,
): Promise<z.infer<typeof EnqueueEditableArtifactMaterializationRequest>> {
  const value = await readBoundedJson(context.req.raw, EDITABLE_ARTIFACT_EXPORT_REQUEST_MAX_BYTES);
  const parsed = EnqueueEditableArtifactMaterializationRequest.safeParse(value);
  if (!parsed.success) {
    throw new ApiHttpError(422, {
      code: "validation_failed",
      message: "Invalid editable artifact materialization request.",
    });
  }
  return parsed.data;
}

async function readBoundedJson(request: Request, maxBytes: number): Promise<unknown> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null) {
    const parsedLength = Number(declaredLength);
    if (!Number.isSafeInteger(parsedLength) || parsedLength < 0) {
      throw invalidTicketBody();
    }
    if (parsedLength > maxBytes) throw ticketBodyTooLarge();
  }

  if (!request.body) throw invalidTicketBody();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  // Bun's server-request reader currently throws from releaseLock(). The
  // bounded reader is discarded after complete consumption or cancellation,
  // so application code does not retain the lock.
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw ticketBodyTooLarge();
    }
    chunks.push(value);
  }
  if (total === 0) throw invalidTicketBody();

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalidTicketBody();
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw invalidTicketBody();
  }
}

export function editableArtifactHttpError(error: unknown): unknown {
  if (error instanceof EditableArtifactDurableExportError) {
    switch (error.code) {
      case "invalid_request":
        return new ApiHttpError(422, {
          code: "validation_failed",
          message: "Invalid editable artifact export request.",
        });
      case "not_found":
        return applicationHttpError("not_found");
      case "forbidden":
        return applicationHttpError("forbidden");
      case "conflict":
        return applicationHttpError("conflict");
      case "unsupported_format":
        return new ApiHttpError(422, {
          code: "validation_failed",
          message: error.message,
        });
      case "not_ready":
        return new ApiHttpError(409, {
          code: "conflict",
          message: "Editable artifact materialization is not ready.",
          retryable: true,
        });
      case "unavailable":
        return applicationHttpError("unavailable");
    }
  }
  if (error instanceof EditableArtifactCompatibilityError) {
    return applicationHttpError(error.code);
  }
  if (error instanceof EditableArtifactDomainError) {
    switch (error.code) {
      case "not_found":
        return applicationHttpError("not_found");
      case "forbidden":
        return applicationHttpError("forbidden");
      case "idempotency_conflict":
      case "causal_future":
      case "causal_chain_conflict":
      case "retryable_conflict":
      case "snapshot_conflict":
      case "not_editable":
        return applicationHttpError("conflict");
      case "invalid_request":
      case "request_hash_mismatch":
      case "invalid_undo_target":
        return new ApiHttpError(422, {
          code: "validation_failed",
          message: "Invalid editable artifact request.",
        });
      case "kernel_contract_violation":
      case "outbox_lease_conflict":
        return applicationHttpError("unavailable");
    }
  }
  if (!(error instanceof EditableArtifactApplicationError)) return error;
  return applicationHttpError(error.code);
}

function applicationHttpError(code: EditableArtifactApplicationErrorCode): ApiHttpError {
  switch (code) {
    case "not_found":
      return new ApiHttpError(404, {
        code: "not_found",
        message: "Editable artifact not found.",
      });
    case "forbidden":
      return new ApiHttpError(403, {
        code: "forbidden",
        message: "Editable artifact access denied.",
      });
    case "conflict":
      return new ApiHttpError(409, {
        code: "conflict",
        message: "Editable artifact state changed. Retry from current state.",
      });
    case "unsupported_protocol":
      return new ApiHttpError(409, {
        code: "conflict",
        message: "Editable artifact protocol is not supported.",
      });
    case "limit_exceeded":
      return new ApiHttpError(429, {
        code: "limit_exceeded",
        message: "Editable artifact live-session limit exceeded.",
        retryable: true,
      });
    case "unavailable":
      return new ApiHttpError(503, {
        code: "upstream_unavailable",
        message: "Editable artifact live service is temporarily unavailable.",
        retryable: true,
      });
  }
}

function invalidMachineAuthority(message: string): ApiHttpError {
  return new ApiHttpError(403, { code: "forbidden", message });
}

function invalidTicketBody(): ApiHttpError {
  return new ApiHttpError(422, {
    code: "validation_failed",
    message: "Invalid editable artifact live-ticket request.",
  });
}

function ticketBodyTooLarge(): ApiHttpError {
  return new ApiHttpError(413, {
    code: "validation_failed",
    message: "Editable artifact live-ticket request is too large.",
  });
}
