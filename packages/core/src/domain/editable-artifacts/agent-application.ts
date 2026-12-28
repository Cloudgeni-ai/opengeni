import { createHash } from "node:crypto";

import {
  DOCUMENT_ARTIFACT_COMMAND_VERSION,
  EDITABLE_ARTIFACT_INTENT_PROTOCOL_VERSION,
  EDITABLE_ARTIFACT_INTENT_VERSION,
  PRESENTATION_ARTIFACT_COMMAND_VERSION,
  SPREADSHEET_ARTIFACT_COMMAND_VERSION,
  currentEditableArtifactCompatibility,
  decodeEditableArtifactMutationIntent,
  decodeDocumentArtifactQueryResponse,
  decodePresentationArtifactQueryResponse,
  decodeSpreadsheetArtifactKernelProjection,
  encodeDocumentArtifactCommandBatch,
  encodeDocumentArtifactQuery,
  encodePresentationArtifactCommandBatch,
  encodePresentationArtifactQuery,
  encodeSpreadsheetArtifactCommandBatch,
  encodeSpreadsheetArtifactKernelQuery,
  hashEditableArtifactMutationIntent,
  type DocumentArtifactCommand,
  type DocumentArtifactQuery,
  type EditableArtifactImportFormulaValues,
  type PresentationArtifactCommand,
  type PresentationArtifactQuery,
  type SpreadsheetArtifactCommand,
  type SpreadsheetArtifactKernelQuery,
} from "@opengeni/contracts/editable-artifacts";

import {
  type EditableArtifactDurableExportService,
  type EditableArtifactMaterializationFormat,
  type EditableArtifactMaterializationJob,
} from "./durable-export";
import {
  EditableArtifactDomainError,
  EditableArtifactIdempotencyConflictError,
  EditableArtifactNotFoundError,
  EditableArtifactStaleBaseError,
} from "./errors";
import { EDITABLE_ARTIFACT_READ_BATCH_LIMIT, type EditableArtifactService } from "./service";
import {
  editableArtifactClientTransactionId,
  editableArtifactId,
  editableArtifactRequestHash,
  editableArtifactScope,
  editableArtifactStateHash,
  validateEditableArtifactActor,
  type EditableArtifact,
  type EditableArtifactActor,
  type EditableArtifactAudience,
  type EditableArtifactClientTransactionId,
  type EditableArtifactId,
  type EditableArtifactModality,
  type EditableArtifactOriginalImport,
  type EditableArtifactScope,
  type EditableArtifactReceipt,
  type ImportEditableArtifactRequest,
  type EditableArtifactStateHash,
} from "./types";
import type { EditableArtifactKernelState } from "./ports";
import {
  EDITABLE_ARTIFACT_PREVIEW_LIMITS,
  EDITABLE_ARTIFACT_PREVIEW_VERSION,
  documentPreviewSvg,
  presentationPreviewSvg,
  spreadsheetPreviewSvg,
} from "./preview-picture";
import type {
  DocumentArtifactProjection,
  PresentationArtifactQueryResponse,
  SpreadsheetArtifactKernelProjection,
} from "@opengeni/contracts/editable-artifacts";

export type EditableArtifactAgentCommandBatch =
  | Readonly<{ modality: "spreadsheet"; commands: readonly SpreadsheetArtifactCommand[] }>
  | Readonly<{ modality: "document"; commands: readonly DocumentArtifactCommand[] }>
  | Readonly<{ modality: "presentation"; commands: readonly PresentationArtifactCommand[] }>;

export type EditableArtifactAgentQuery =
  | Readonly<{ modality: "spreadsheet"; query: SpreadsheetArtifactKernelQuery }>
  | Readonly<{ modality: "document"; query: DocumentArtifactQuery }>
  | Readonly<{ modality: "presentation"; query: PresentationArtifactQuery }>;

export type EditableArtifactAgentContext = Readonly<{
  scope: EditableArtifactScope;
  actor: EditableArtifactActor;
  sessionId: string;
}>;

export type EditableArtifactAgentMetadata = Readonly<{
  id: string;
  artifactReference: string;
  modality: EditableArtifactModality;
  title: string;
  lifecycle: EditableArtifact["lifecycle"];
  headSequence: number;
  stateHash: string;
  createdAt: string;
  updatedAt: string;
}>;

export type EditableArtifactAgentImport = EditableArtifactAgentMetadata &
  Readonly<{
    /** Kinds of content the import left out; absent when none. */
    importLeftOut?: readonly string[];
    /** Cells whose formula the copy does not hold; absent when none. */
    importFormulaValues?: EditableArtifactImportFormulaValues;
  }>;

export type EditableArtifactAgentMutationReceipt = Readonly<{
  artifact: EditableArtifactAgentMetadata;
  transaction: Readonly<{
    id: string;
    clientTransactionId: string;
    sequenceStart: number;
    sequenceEnd: number;
    stateHash: string;
    committedAt: string;
    replayed: boolean;
  }>;
}>;

export type EditableArtifactAgentExportReceipt = Readonly<{
  fileId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  artifactId: string;
  versionId: string;
  materializationJobId: string;
  sourceHeadSequence: number;
  sourceStateHash: string;
}>;

export type PreparedEditableArtifactImport = Readonly<{
  originalImport: EditableArtifactOriginalImport;
  snapshot: ImportEditableArtifactRequest["snapshot"];
  /** The source file is Only me to its owner, so its copy starts Only me too. */
  sourcePrivate?: boolean;
}>;

/**
 * Decides who can open a new artifact, from where it is made and what it is
 * made from. Production resolves it from the chat and the person the turn
 * acts for; without one, artifacts are shared with the workspace.
 */
export type EditableArtifactAudienceResolver = (
  source: Readonly<{ modality: EditableArtifactModality; sourcePrivate: boolean }>,
) => Promise<EditableArtifactAudience>;

export type EditableArtifactOfficeImportErrorCode =
  | "invalid_source"
  | "source_changed"
  | "unsupported_content"
  /** Too many imports are waiting. This one never started. */
  | "busy"
  /** The import ended without an answer, which says nothing about the file. */
  | "interrupted";

export class EditableArtifactOfficeImportError extends Error {
  constructor(
    readonly code: EditableArtifactOfficeImportErrorCode,
    /** What was refused or happened, as one short line of plain text. It can quote the file. */
    readonly reason?: string,
  ) {
    super(reason ? `${code}: ${reason}` : code);
    this.name = "EditableArtifactOfficeImportError";
  }
}

export interface EditableArtifactAgentAssociationPort {
  listArtifactIds(input: {
    scope: EditableArtifactScope;
    sessionId: string;
    limit: number;
  }): Promise<readonly EditableArtifactId[]>;
  touch(input: {
    scope: EditableArtifactScope;
    sessionId: string;
    artifactId: EditableArtifactId;
  }): Promise<void>;
}

export interface EditableArtifactAgentInspectionKernelPort {
  query(input: { state: EditableArtifactKernelState; queryBytes: Uint8Array }): Promise<Uint8Array>;
}

export interface EditableArtifactOfficeImportPort {
  prepare(input: {
    scope: EditableArtifactScope;
    actor: EditableArtifactActor;
    fileId: string;
    modality: EditableArtifactModality;
    signal?: AbortSignal;
  }): Promise<PreparedEditableArtifactImport>;
}

export interface EditableArtifactAgentWorkspaceFilePort {
  ensureMaterializationFile(input: {
    scope: EditableArtifactScope;
    actor: EditableArtifactActor;
    artifact: EditableArtifact;
    versionId: string;
    jobId: string;
    filename: string;
    sourceHeadSequence: number;
    sourceStateHash: string;
    signal?: AbortSignal;
  }): Promise<EditableArtifactAgentExportReceipt>;
}

export type EditableArtifactAgentApplicationDependencies = Readonly<{
  domain: EditableArtifactService;
  exports: EditableArtifactDurableExportService;
  associations: EditableArtifactAgentAssociationPort;
  inspector: EditableArtifactAgentInspectionKernelPort;
  /** Production persists proof only after a successful native query. */
  recordInspection?: (
    input: EditableArtifactAgentContext & {
      artifact: EditableArtifactAgentMetadata;
      queryHash: string;
      queryKind: string;
    },
  ) => Promise<string>;
  officeImports: EditableArtifactOfficeImportPort;
  workspaceFiles: EditableArtifactAgentWorkspaceFilePort;
}>;

/*
 * A query too large for the picture's bounds draws nothing; anything else
 * fails. The kernel reports its bounds as `[ARTIFACT_LIMIT] …` (any error
 * class); the contract decoders as a TypeError or RangeError that "exceeds".
 */
function previewBeyondBounds(error: unknown): null {
  if (!(error instanceof Error)) throw error;
  const code = (error as Error & { code?: unknown }).code;
  if (code === "ARTIFACT_LIMIT" || /\[ARTIFACT_LIMIT\]/.test(error.message)) return null;
  if ((error instanceof RangeError || error instanceof TypeError) && /exceed/i.test(error.message))
    return null;
  throw error;
}

/**
 * Attempt-neutral use cases shared by direct model tools and Codemode. This is
 * not another artifact engine: every mutation terminates at EditableArtifactService.
 */
export class EditableArtifactAgentApplication {
  describeExportFormats(): string {
    return this.dependencies.exports.describeFormats();
  }
  constructor(private readonly dependencies: EditableArtifactAgentApplicationDependencies) {}

  async list(
    input: EditableArtifactAgentContext & Readonly<{ limit?: number }>,
  ): Promise<readonly EditableArtifactAgentMetadata[]> {
    const context = agentContext(input);
    const limit = boundedLimit(input.limit ?? 64);
    const ids = await this.dependencies.associations.listArtifactIds({
      scope: context.scope,
      sessionId: context.sessionId,
      limit,
    });
    const artifacts: EditableArtifactAgentMetadata[] = [];
    for (let offset = 0; offset < ids.length; offset += EDITABLE_ARTIFACT_READ_BATCH_LIMIT) {
      const outcomes = await this.dependencies.domain.getArtifacts({
        scope: context.scope,
        actor: context.actor,
        artifactIds: ids.slice(offset, offset + EDITABLE_ARTIFACT_READ_BATCH_LIMIT),
      });
      for (const outcome of outcomes) {
        if (outcome.status === "fulfilled") {
          artifacts.push(projectArtifact(outcome.value));
          continue;
        }
        const error = outcome.reason;
        if (
          error instanceof EditableArtifactNotFoundError ||
          (error instanceof EditableArtifactDomainError && error.code === "forbidden")
        ) {
          continue;
        }
        throw error;
      }
    }
    return Object.freeze(artifacts);
  }

  async create(
    input: EditableArtifactAgentContext &
      Readonly<{
        idempotencyKey: EditableArtifactClientTransactionId;
        modality: EditableArtifactModality;
        title: string;
        resolveAudience?: EditableArtifactAudienceResolver;
        signal?: AbortSignal;
      }>,
  ): Promise<EditableArtifactAgentMetadata> {
    const context = agentContext(input);
    const audience = await input.resolveAudience?.({
      modality: input.modality,
      sourcePrivate: false,
    });
    const result = await this.dependencies.domain.createArtifact({
      scope: context.scope,
      actor: context.actor,
      request: {
        idempotencyKey: editableArtifactClientTransactionId(input.idempotencyKey),
        modality: input.modality,
        title: input.title,
        ...(audience ? { audience } : {}),
      },
      ...(input.signal ? { signal: input.signal } : {}),
    });
    await this.touch(context, result.artifact.id);
    return projectArtifact(result.artifact);
  }

  async import(
    input: EditableArtifactAgentContext &
      Readonly<{
        idempotencyKey: EditableArtifactClientTransactionId;
        fileId: string;
        modality: EditableArtifactModality;
        title: string;
        resolveAudience?: EditableArtifactAudienceResolver;
        signal?: AbortSignal;
      }>,
  ): Promise<EditableArtifactAgentImport> {
    const context = agentContext(input);
    const prepared = await this.dependencies.officeImports.prepare({
      scope: context.scope,
      actor: context.actor,
      fileId: input.fileId,
      modality: input.modality,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const audience = await input.resolveAudience?.({
      modality: input.modality,
      sourcePrivate: prepared.sourcePrivate === true,
    });
    const result = await this.dependencies.domain.importArtifact({
      scope: context.scope,
      actor: context.actor,
      request: {
        idempotencyKey: editableArtifactClientTransactionId(input.idempotencyKey),
        modality: input.modality,
        title: input.title,
        originalImport: prepared.originalImport,
        snapshot: prepared.snapshot,
        ...(audience ? { audience } : {}),
      },
      ...(input.signal ? { signal: input.signal } : {}),
    });
    await this.touch(context, result.artifact.id);
    const { importLeftOut, importFormulaValues } = result.artifact;
    return Object.freeze({
      ...projectArtifact(result.artifact),
      ...(importLeftOut ? { importLeftOut } : {}),
      ...(importFormulaValues ? { importFormulaValues } : {}),
    });
  }

  async get(
    input: EditableArtifactAgentContext & Readonly<{ artifactId: EditableArtifactId }>,
  ): Promise<EditableArtifactAgentMetadata> {
    const context = agentContext(input);
    const artifact = requireActive(
      await this.dependencies.domain.getArtifact({
        scope: context.scope,
        actor: context.actor,
        artifactId: editableArtifactId(input.artifactId),
      }),
    );
    await this.touch(context, artifact.id);
    return projectArtifact(artifact);
  }

  async inspect(
    input: EditableArtifactAgentContext &
      Readonly<{ artifactId: EditableArtifactId; request: EditableArtifactAgentQuery }>,
  ): Promise<
    Readonly<{
      artifact: EditableArtifactAgentMetadata;
      projection: unknown;
      inspectionReceiptId?: string;
    }>
  > {
    const context = agentContext(input);
    const artifactId = editableArtifactId(input.artifactId);
    const state = await this.dependencies.domain.readCurrentKernelState({
      scope: context.scope,
      actor: context.actor,
      artifactId,
    });
    requireActive(state.artifact);
    if (state.modality !== input.request.modality)
      throw new TypeError("Artifact modality mismatch");
    const queryBytes = encodeQuery(input.request);
    const responseBytes = await this.dependencies.inspector.query({ state, queryBytes });
    const projection = decodeQueryResponse(input.request.modality, responseBytes);
    const inspectionReceiptId =
      state.modality === "document"
        ? await this.dependencies.recordInspection?.({
            ...context,
            artifact: projectArtifact(state.artifact),
            queryHash: createHash("sha256").update(queryBytes).digest("hex"),
            queryKind: input.request.query.kind,
          })
        : undefined;
    await this.touch(context, artifactId);
    return Object.freeze({
      artifact: projectArtifact(state.artifact),
      projection,
      ...(inspectionReceiptId ? { inspectionReceiptId } : {}),
    });
  }

  /**
   * A small picture of the current head for artifact cards: the first page,
   * slide or sheet as an SVG (`./preview-picture`). It reads like any viewer
   * (the actor's read permission), with bounded queries, and leaves nothing
   * behind: no session association, inspection proof or export.
   */
  async preview(
    input: Readonly<{
      scope: EditableArtifactScope;
      actor: EditableArtifactActor;
      artifactId: EditableArtifactId;
      /** The tag of a picture the caller already has; when still current, no picture is drawn. */
      knownTag?: string | undefined;
    }>,
  ): Promise<
    Readonly<{ artifact: EditableArtifactAgentMetadata; tag: string; svg: string | null }>
  > {
    const scope = editableArtifactScope(input.scope);
    validateEditableArtifactActor(input.actor);
    const artifactId = editableArtifactId(input.artifactId);
    const tagOf = (stateHash: string) => `${stateHash}.${EDITABLE_ARTIFACT_PREVIEW_VERSION}`;
    // A picture the caller has is checked against the head's metadata alone
    // (a read like any other), before anything is reconstructed.
    if (input.knownTag) {
      const artifact = await this.dependencies.domain.getArtifact({
        scope,
        actor: input.actor,
        artifactId,
      });
      requireActive(artifact);
      if (tagOf(artifact.stateHash) === input.knownTag)
        return Object.freeze({
          artifact: projectArtifact(artifact),
          tag: input.knownTag,
          svg: null,
        });
    }
    const state = await this.dependencies.domain.readCurrentKernelState({
      scope,
      actor: input.actor,
      artifactId,
    });
    requireActive(state.artifact);
    const query = async (request: EditableArtifactAgentQuery): Promise<unknown> =>
      decodeQueryResponse(
        request.modality,
        await this.dependencies.inspector.query({ state, queryBytes: encodeQuery(request) }),
      );
    const limits = EDITABLE_ARTIFACT_PREVIEW_LIMITS;
    let svg: string;
    if (state.modality === "document") {
      const summary = (await query({
        modality: "document",
        query: { kind: "summary" },
      })) as DocumentArtifactProjection;
      const body = (await query({
        modality: "document",
        query: {
          kind: "body",
          startBlock: 0,
          limits: {
            maxItems: limits.documentBlocks,
            maxTextUtf16: limits.documentTextUtf16,
            maxTableCells: limits.documentTableCells,
          },
        },
      })) as DocumentArtifactProjection;
      svg = documentPreviewSvg(summary, body);
    } else if (state.modality === "presentation") {
      const metadata = (await query({
        modality: "presentation",
        query: { kind: "metadata", maxBytes: limits.presentationResponseBytes },
      })) as Extract<PresentationArtifactQueryResponse, { kind: "metadata" }>;
      const catalog = (await query({
        modality: "presentation",
        query: {
          kind: "slide-catalog",
          startSlide: 0,
          maxSlides: 1,
          maxTextBytes: 1_024,
          maxBytes: limits.presentationResponseBytes,
        },
      })) as Extract<PresentationArtifactQueryResponse, { kind: "slide-catalog" }>;
      const first = catalog.slides[0];
      const slide = first
        ? ((await query({
            modality: "presentation",
            query: {
              kind: "editor-slide",
              slideId: first.id,
              maxNodes: limits.presentationNodes,
              maxTextBytes: limits.presentationTextBytes,
              maxBytes: limits.presentationResponseBytes,
            },
          })) as Extract<PresentationArtifactQueryResponse, { kind: "editor-slide" }>)
        : null;
      svg = presentationPreviewSvg(metadata.slideSize, slide);
    } else {
      // The catalog is never cut short: a workbook beyond the preview's
      // bounds draws as an empty grid rather than failing every time. Any
      // other failure (kernel or inspector down) still fails the request, so
      // an empty grid is never cached under the head's tag by mistake.
      const workbook = (await query({
        modality: "spreadsheet",
        query: {
          kind: "workbook-metadata",
          query: {
            maxSheets: limits.spreadsheetSheets,
            maxBytes: limits.spreadsheetMetadataBytes,
          },
        },
      }).catch(previewBeyondBounds)) as Extract<
        SpreadsheetArtifactKernelProjection,
        { kind: "workbook-metadata" }
      > | null;
      const sheet = workbook?.projection.sheets[0] ?? null;
      // Cells beyond the response bound (long text) draw as an empty grid too.
      const viewport = sheet
        ? ((
            (await query({
              modality: "spreadsheet",
              query: {
                kind: "viewport",
                query: {
                  sheetId: sheet.sheetId,
                  startRow: 0,
                  startColumn: 0,
                  rowCount: limits.spreadsheetRows,
                  columnCount: limits.spreadsheetColumns,
                  maxCells: limits.spreadsheetRows * limits.spreadsheetColumns,
                  maxBytes: limits.spreadsheetResponseBytes,
                },
              },
            }).catch(previewBeyondBounds)) as Extract<
              SpreadsheetArtifactKernelProjection,
              { kind: "viewport" }
            > | null
          )?.projection ?? null)
        : null;
      svg = spreadsheetPreviewSvg(sheet, viewport);
    }
    return Object.freeze({
      artifact: projectArtifact(state.artifact),
      tag: tagOf(state.artifact.stateHash),
      svg,
    });
  }

  async apply(
    input: EditableArtifactAgentContext &
      Readonly<{
        artifactId: EditableArtifactId;
        clientTransactionId: EditableArtifactClientTransactionId;
        expectedHeadSequence: number;
        expectedStateHash: string;
        batch: EditableArtifactAgentCommandBatch;
      }>,
  ): Promise<EditableArtifactAgentMutationReceipt> {
    const context = agentContext(input);
    const artifactId = editableArtifactId(input.artifactId);
    const commandBytes = encodeCommands(input.batch);
    const clientTransactionId = editableArtifactClientTransactionId(input.clientTransactionId);
    const expectedHeadSequence = boundedHeadSequence(input.expectedHeadSequence);
    const expectedStateHash = editableArtifactStateHash(input.expectedStateHash);
    const artifact = await this.dependencies.domain.getArtifact({
      scope: context.scope,
      actor: context.actor,
      artifactId,
    });
    if (artifact.modality !== input.batch.modality)
      throw new TypeError("Artifact modality mismatch");
    if (
      artifact.headSequence !== expectedHeadSequence ||
      artifact.stateHash !== expectedStateHash
    ) {
      const existing = await this.dependencies.domain.findTransactionReceipt({
        scope: context.scope,
        actor: context.actor,
        artifactId,
        clientTransactionId,
      });
      if (existing) {
        if (
          !receiptMatchesAgentMutation(
            existing,
            expectedHeadSequence,
            expectedStateHash,
            commandBytes,
          )
        ) {
          throw new EditableArtifactIdempotencyConflictError();
        }
        await this.touch(context, artifactId);
        return Object.freeze({
          artifact: projectArtifact(artifact),
          transaction: projectReceipt(existing, true),
        });
      }
      throw new EditableArtifactStaleBaseError();
    }
    const authored = hashEditableArtifactMutationIntent({
      envelopeVersion: EDITABLE_ARTIFACT_INTENT_VERSION,
      protocolVersion: EDITABLE_ARTIFACT_INTENT_PROTOCOL_VERSION,
      modelSchemaVersion: currentEditableArtifactCompatibility(input.batch.modality)
        .modelSchemaVersion,
      commandProtocolVersion: commandProtocolVersion(input.batch.modality),
      artifactId,
      clientTransactionId,
      replicaId: context.actor.replicaId,
      replicaCounter: 1,
      previousLocalTransactionId: null,
      observedHeadSequence: expectedHeadSequence,
      causalBase: artifact.modality === "spreadsheet" ? artifact.causalFrontier : [],
      selectiveUndoOperationIds: [],
      commandBytes,
    });
    let applied: Awaited<ReturnType<EditableArtifactService["applyTransaction"]>>;
    try {
      applied = await this.dependencies.domain.applyTransaction({
        scope: context.scope,
        actor: context.actor,
        artifactId,
        request: {
          intentBytes: authored.bytes,
          requestHash: editableArtifactRequestHash(authored.requestHash),
          expectedHead: Object.freeze({
            sequence: expectedHeadSequence,
            stateHash: expectedStateHash,
          }),
        },
      });
    } catch (error) {
      if (!(error instanceof EditableArtifactIdempotencyConflictError)) throw error;
      const receipt = await this.dependencies.domain.findTransactionReceipt({
        scope: context.scope,
        actor: context.actor,
        artifactId,
        clientTransactionId,
      });
      if (
        !receipt ||
        !receiptMatchesAgentMutation(receipt, expectedHeadSequence, expectedStateHash, commandBytes)
      ) {
        throw error;
      }
      applied = Object.freeze({ receipt, replayed: true });
    }
    const current = await this.dependencies.domain.getArtifact({
      scope: context.scope,
      actor: context.actor,
      artifactId,
    });
    await this.touch(context, artifactId);
    return Object.freeze({
      artifact: projectArtifact(current),
      transaction: projectReceipt(applied.receipt, applied.replayed),
    });
  }

  async startExport(
    input: EditableArtifactAgentContext &
      Readonly<{
        artifactId: EditableArtifactId;
        idempotencyKey: string;
        format: EditableArtifactMaterializationFormat;
        options?: Readonly<Record<string, unknown>>;
        signal?: AbortSignal;
      }>,
  ): Promise<
    Readonly<{
      artifact: EditableArtifactAgentMetadata;
      versionId: string;
      jobId: string;
      sourceHeadSequence: number;
      sourceStateHash: string;
      state: EditableArtifactMaterializationJob["state"];
    }>
  > {
    const context = agentContext(input);
    const artifactId = editableArtifactId(input.artifactId);
    const artifact = await this.dependencies.domain.getArtifact({
      scope: context.scope,
      actor: context.actor,
      artifactId,
    });
    requireActive(artifact);
    // Refuse before pinning a version: the agent learns what does exist.
    await this.dependencies.exports.preflight({
      modality: artifact.modality,
      format: input.format,
      ...(input.options ? { options: input.options } : {}),
    });
    const version = await this.dependencies.exports.pinVersion({
      scope: context.scope,
      actor: context.actor,
      artifactId,
      idempotencyKey: exportChildIdempotencyKey(input.idempotencyKey, "version"),
      name: `Export ${artifact.title}`,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const materialization = await this.dependencies.exports.enqueueMaterialization({
      scope: context.scope,
      actor: context.actor,
      artifactId,
      idempotencyKey: exportChildIdempotencyKey(input.idempotencyKey, "materialization"),
      versionId: version.version.id,
      format: input.format,
      ...(input.options ? { options: input.options } : {}),
    });
    const current = await this.dependencies.domain.getArtifact({
      scope: context.scope,
      actor: context.actor,
      artifactId,
    });
    await this.touch(context, artifactId);
    return Object.freeze({
      artifact: projectArtifact(current),
      versionId: version.version.id,
      jobId: materialization.job.id,
      sourceHeadSequence: materialization.job.targetHeadSequence,
      sourceStateHash: materialization.job.stateHash,
      state: materialization.job.state,
    });
  }

  async exportStatus(
    input: EditableArtifactAgentContext &
      Readonly<{
        artifactId: EditableArtifactId;
        versionId: string;
        jobId: string;
        signal?: AbortSignal;
      }>,
  ): Promise<
    Readonly<{
      artifact: EditableArtifactAgentMetadata;
      versionId: string;
      jobId: string;
      sourceHeadSequence: number;
      sourceStateHash: string;
      state: EditableArtifactMaterializationJob["state"];
      errorCode: string | null;
      file: EditableArtifactAgentExportReceipt | null;
    }>
  > {
    const context = agentContext(input);
    const artifactId = editableArtifactId(input.artifactId);
    // A deleted artifact's export never turns into a new workspace file.
    const artifact = requireActive(
      await this.dependencies.domain.getArtifact({
        scope: context.scope,
        actor: context.actor,
        artifactId,
      }),
    );
    const job = await this.dependencies.exports.getMaterialization({
      scope: context.scope,
      actor: context.actor,
      artifactId,
      jobId: input.jobId,
    });
    if (job.versionId !== input.versionId) throw new TypeError("Export version mismatch");
    const file =
      job.state === "succeeded" && job.result
        ? await this.dependencies.workspaceFiles.ensureMaterializationFile({
            scope: context.scope,
            actor: context.actor,
            artifact,
            versionId: job.versionId,
            jobId: job.id,
            filename: defaultExportFilename(artifact.title, job.format),
            sourceHeadSequence: job.targetHeadSequence,
            sourceStateHash: job.stateHash,
            ...(input.signal ? { signal: input.signal } : {}),
          })
        : null;
    await this.touch(context, artifactId);
    return Object.freeze({
      artifact: projectArtifact(artifact),
      versionId: job.versionId,
      jobId: job.id,
      sourceHeadSequence: job.targetHeadSequence,
      sourceStateHash: job.stateHash,
      state: job.state,
      errorCode: job.errorCode,
      file,
    });
  }

  private async touch(context: EditableArtifactAgentContext, artifactId: EditableArtifactId) {
    await this.dependencies.associations.touch({
      scope: context.scope,
      sessionId: context.sessionId,
      artifactId,
    });
  }
}

function agentContext(input: EditableArtifactAgentContext): EditableArtifactAgentContext {
  const scope = editableArtifactScope(input.scope);
  validateEditableArtifactActor(input.actor);
  if (input.actor.kind !== "agent" || input.actor.sessionId !== input.sessionId) {
    throw new TypeError("Artifact agent context is not bound to its attempt session");
  }
  return Object.freeze({
    scope,
    actor: Object.freeze({ ...input.actor }) as EditableArtifactActor,
    sessionId: boundedSessionId(input.sessionId),
  });
}

function encodeCommands(batch: EditableArtifactAgentCommandBatch): Uint8Array {
  if (batch.modality === "spreadsheet") {
    return encodeSpreadsheetArtifactCommandBatch({
      version: SPREADSHEET_ARTIFACT_COMMAND_VERSION,
      commands: batch.commands,
    });
  }
  if (batch.modality === "document") {
    return encodeDocumentArtifactCommandBatch({
      version: DOCUMENT_ARTIFACT_COMMAND_VERSION,
      commands: batch.commands,
    });
  }
  return encodePresentationArtifactCommandBatch({
    version: PRESENTATION_ARTIFACT_COMMAND_VERSION,
    commands: batch.commands,
  });
}

function encodeQuery(request: EditableArtifactAgentQuery): Uint8Array {
  if (request.modality === "spreadsheet") {
    return encodeSpreadsheetArtifactKernelQuery(request.query);
  }
  if (request.modality === "document") return encodeDocumentArtifactQuery(request.query);
  return encodePresentationArtifactQuery(request.query);
}

function decodeQueryResponse(modality: EditableArtifactModality, bytes: Uint8Array): unknown {
  if (modality === "spreadsheet") return decodeSpreadsheetArtifactKernelProjection(bytes);
  if (modality === "document") return decodeDocumentArtifactQueryResponse(bytes);
  return decodePresentationArtifactQueryResponse(bytes);
}

function commandProtocolVersion(modality: EditableArtifactModality): number {
  if (modality === "spreadsheet") return SPREADSHEET_ARTIFACT_COMMAND_VERSION;
  if (modality === "document") return DOCUMENT_ARTIFACT_COMMAND_VERSION;
  return PRESENTATION_ARTIFACT_COMMAND_VERSION;
}

function projectArtifact(artifact: EditableArtifact): EditableArtifactAgentMetadata {
  return Object.freeze({
    id: artifact.id,
    artifactReference: `[Open report](artifact:${artifact.id})`,
    modality: artifact.modality,
    title: artifact.title,
    lifecycle: artifact.lifecycle,
    headSequence: artifact.headSequence,
    stateHash: artifact.stateHash,
    createdAt: artifact.createdAt,
    updatedAt: artifact.updatedAt,
  });
}

function projectReceipt(
  receipt: EditableArtifactReceipt,
  replayed: boolean,
): EditableArtifactAgentMutationReceipt["transaction"] {
  return Object.freeze({
    id: receipt.serverTransactionId,
    clientTransactionId: receipt.clientTransactionId,
    sequenceStart: receipt.sequenceStart,
    sequenceEnd: receipt.sequenceEnd,
    stateHash: receipt.stateHash,
    committedAt: receipt.committedAt,
    replayed,
  });
}

function receiptMatchesAgentMutation(
  receipt: EditableArtifactReceipt,
  expectedHeadSequence: number,
  expectedStateHash: EditableArtifactStateHash,
  commandBytes: Uint8Array,
): boolean {
  const intent = decodeEditableArtifactMutationIntent(receipt.intentBytes);
  return (
    intent.observedHeadSequence === expectedHeadSequence &&
    receipt.priorStateHash === expectedStateHash &&
    sameBytes(commandBytes, intent.commandBytes)
  );
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function boundedSessionId(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)) {
    throw new TypeError("Artifact session id is invalid");
  }
  return value;
}

function boundedLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 64) {
    throw new TypeError("Artifact list limit must be between 1 and 64");
  }
  return value;
}

function boundedHeadSequence(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("Artifact expected head sequence must be a nonnegative safe integer");
  }
  return value;
}

function defaultExportFilename(title: string, format: string): string {
  const stem = title
    .normalize("NFKC")
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/gu, "-")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 180);
  return `${stem || "artifact"}.${format}`;
}

function exportChildIdempotencyKey(
  value: string,
  operation: "version" | "materialization",
): string {
  const digest = createHash("sha256")
    .update("opengeni:editable-artifact-export:v1\0", "utf8")
    .update(operation, "utf8")
    .update("\0", "utf8")
    .update(value, "utf8")
    .digest("hex");
  return `artifact-export:${operation}:${digest}`;
}

/** A deleted (archived) artifact no longer opens, for agents as for people. */
function requireActive<T extends { lifecycle: string }>(artifact: T): T {
  if (artifact.lifecycle !== "active")
    throw new EditableArtifactDomainError("not_found", "Editable artifact was deleted");
  return artifact;
}
